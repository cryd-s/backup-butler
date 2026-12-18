import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { emergencyFile } from '../../emergency-file.ts';
import { testLimits, uploadLimitKib } from '../../limits.ts';
import { RcloneError, type RcloneClient } from '../../rclone/client.ts';
import { parseConfig } from '../../rclone/config.ts';
import { ResticError, ResticRetryError, type ConfigReadOptions, type RepoAccess, type ResticClient } from '../../restic/client.ts';
import { SecretStore } from '../../secrets/store.ts';
import { TargetSecrets } from '../../secrets/targets.ts';
import { openDatabase } from '../../store/db.ts';
import { TargetStore, type S3Settings, type Target } from '../../store/targets.ts';
import { compareRunOrder, isInternetKind } from '../kinds.ts';
import { handlerOf, type KindContext } from '../kind-handler.ts';
import { TargetService, type TargetServiceDeps } from '../service.ts';
import { sourceConfig } from '../two-targets.ts';
import { s3Handler } from './s3.ts';

// The handler of an S3 store (design of 4.12.2026, section 2 with its „Nachtrag", S10) with stand-ins for rclone and
// restic, through the real TargetService and its stores: rclone is asked first whether the storage area is there, then
// restic; what it stores; and that neither the access key nor a text of rclone or restic goes anywhere.

const KEY_ID = 'UBTESTKENNUNG0000001';
const SECRET = 'ub-test-s3-geheim-0123456789abcdefghijklmnop';
const REPO_ID = 'a'.repeat(64);
/** In every text of rclone and restic below: none of it may go anywhere. */
const TEXT_MARK = 'ub-text-des-anbieters';
const BODY = {
  kind: 's3', name: 'S3', provider: 'other', endpoint: 's3.example.test', bucket: 'ub-test-bucket',
  accessKeyId: KEY_ID, secretAccessKey: SECRET, path: 'unraid-backup', uploadLimitMbit: 20,
};
const HETZNER_BODY = { ...BODY, provider: 'hetzner', location: 'fsn1', endpoint: undefined, name: undefined };
const OTHER: S3Settings = {
  provider: 'other', endpoint: 's3.example.test', region: 'us-east-1', bucket: 'ub-test-bucket', path: 'unraid-backup', bucketLookup: 'auto',
};
const HETZNER: S3Settings = {
  provider: 'hetzner', endpoint: 'fsn1.your-objectstorage.com', region: 'fsn1', bucket: 'ub-test-bucket', path: 'unraid-backup', bucketLookup: 'dns',
};

/** restic's lines of a retry, as P1 and P3 saw them; each ends in a text of the provider. */
const retryLine = (text: string): string => `Stat(<config/>) returned error, retrying after 552.330144ms: Stat: ${text} ${TEXT_MARK}`;
const SIGNATURE = 'The request signature we calculated does not match the signature you provided. Check your key and signing method.';
const NO_BUCKET = 'The specified bucket does not exist';
const REFUSED_NET = 'dial tcp 192.168.178.30:9000: connect: connection refused';
/** A passing fault of the provider or of the network (review I1), as Go's net/http and the provider print it. */
const PASSING = ['503 Service Unavailable', 'read: connection reset by peer', 'net/http: TLS handshake timeout'];
/** rclone's lines of a refusal (the probe of S10). */
const rcloneText = (text: string): string =>
  `2026/12/04 12:02:00 ERROR : : error listing: operation error S3: ListObjectsV2, https response error StatusCode: 403, ${text} ${TEXT_MARK}`;

const missingRepo = (): ResticError => new ResticError('cat config', 'repo_missing', 10, `Fatal: repository does not exist: unable to open config file: Stat: The specified key does not exist. ${TEXT_MARK}`);
const accessDenied = (): ResticError => new ResticError('cat config', 'other', 1, `Fatal: unable to open config file: Stat(<config/>) failed: Stat: Access Denied. ${TEXT_MARK}`);

let tmp: string;
let configDir: string;
let db: DatabaseSync;
let targets: TargetStore;
let secrets: SecretStore;
let targetSecrets: TargetSecrets;
let lines: string[];
let service: TargetService;
let rclone: { lsjson: Mock<RcloneClient['lsjson']>; programPath: () => string };
let restic: { repositoryId: Mock<ResticClient['repositoryId']>; init: Mock<ResticClient['init']>; addKey: Mock<ResticClient['addKey']> };
/** The question to rclone, as it was while rclone was asked: its file's bytes, and the modes of file and folder. */
let asked: { file: string; content: string; fileMode: number; dirMode: number }[];

function serviceWith(opts: Partial<TargetServiceDeps> = {}): TargetService {
  return new TargetService({
    targets, secrets, restic: restic as unknown as ResticClient, dataRoot: path.join(tmp, 'mnt'), configDir,
    rclone: rclone as unknown as RcloneClient, targetSecrets,
    scanHostKeys: async () => {
      throw new Error('no ssh-keyscan for S3');
    },
    log: (line) => lines.push(line),
    ...opts,
  });
}

function remember(conf: string): void {
  asked.push({
    file: conf, content: fs.readFileSync(conf, 'utf8'), fileMode: fs.statSync(conf).mode & 0o777, dirMode: fs.statSync(path.dirname(conf)).mode & 0o777,
  });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-s3-'));
  configDir = path.join(tmp, 'config');
  fs.mkdirSync(path.join(tmp, 'mnt'));
  db = openDatabase(configDir);
  targets = new TargetStore(db);
  secrets = new SecretStore(configDir);
  secrets.emergencyKey();
  secrets.setBackupPassword('mein-backup-passwort');
  targetSecrets = new TargetSecrets(configDir);
  lines = [];
  asked = [];
  rclone = {
    lsjson: vi.fn<RcloneClient['lsjson']>(async (conf) => {
      remember(conf);
      return [];
    }),
    programPath: () => '/usr/local/bin/rclone',
  };
  restic = {
    // Nothing at the place yet: cat config ends with exit code 10.
    repositoryId: vi.fn<ResticClient['repositoryId']>(async () => {
      throw missingRepo();
    }),
    init: vi.fn<ResticClient['init']>(async () => REPO_ID),
    addKey: vi.fn<ResticClient['addKey']>(async () => undefined),
  };
  service = serviceWith();
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** An S3 target in the store, as the handler stores one, with its s3.json (or `key` written as it is). */
function storedS3(settings: S3Settings = OTHER, opts: { name?: string; repoId?: string; uploadLimitMbit?: number | null; key?: string } = {}): Target {
  const target = targets.add({
    name: opts.name ?? 'S3', kind: 's3', repoId: opts.repoId ?? REPO_ID, settings, uploadLimitMbit: opts.uploadLimitMbit ?? null,
  });
  targetSecrets.write(target.id, 's3.json', opts.key ?? JSON.stringify({ accessKeyId: KEY_ID, secretAccessKey: SECRET }));
  return target;
}

function tmpFolders(): string[] {
  const dir = path.join(configDir, 'secrets', 'tmp');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

/** restic's cat config that meets `line` as a retry: ended there when endAtRetry says so, else it ends at its signal. */
function retrying(line: string) {
  return async (_repo: RepoAccess, signal?: AbortSignal, opts?: ConfigReadOptions): Promise<string> => {
    if (opts?.endAtRetry?.(line) === true) throw new ResticRetryError(line);
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new ResticError('cat config', 'timed_out', null, '', 50)), { once: true });
    });
  };
}

/** The ten lines of the section [quelle] of the design, section 3, with the key of the tests. */
function tenLines(endpoint: string, region: string, forcePathStyle: 'true' | 'false'): string {
  return [
    '[quelle]', 'type = s3', 'provider = Other', 'env_auth = false', `access_key_id = ${KEY_ID}`, `secret_access_key = ${SECRET}`,
    `endpoint = ${endpoint}`, `region = ${region}`, `force_path_style = ${forcePathStyle}`, 'no_check_bucket = true', '',
  ].join('\n');
}

describe('the handler of an S3 store', () => {
  it('is offered, and S3 is a target over the internet', () => {
    expect(handlerOf('s3')).toBe(s3Handler);
    expect(s3Handler).toMatchObject({ kind: 's3', offered: true });
    expect(isInternetKind('s3')).toBe(true);
    const nas = { kind: 'nas' as const, createdAt: '2026-12-01T00:00:00.000Z', id: 'b' };
    const s3 = { kind: 's3' as const, createdAt: '2026-01-01T00:00:00.000Z', id: 'a' };
    expect([s3, nas].sort(compareRunOrder)).toEqual([nas, s3]);
  });
});

describe('access', () => {
  it('access: location, AWS_* from s3.json, region and the dns option only at hetzner, the upload limit', () => {
    const other = storedS3(OTHER, { name: 'Anderer' });
    expect(service.access(other)).toEqual({
      location: 's3:https://s3.example.test/ub-test-bucket/unraid-backup',
      passwordFile: secrets.backupPasswordFile(),
      env: { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET, AWS_DEFAULT_REGION: 'us-east-1' },
    });
    const hetzner = storedS3(HETZNER, { name: 'Hetzner', uploadLimitMbit: 20, repoId: 'c'.repeat(64) });
    expect(service.access(hetzner)).toEqual({
      location: 's3:https://fsn1.your-objectstorage.com/ub-test-bucket/unraid-backup',
      passwordFile: secrets.backupPasswordFile(),
      env: { AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET, AWS_DEFAULT_REGION: 'fsn1' },
      options: ['s3.bucket-lookup=dns'],
      limitUploadKib: uploadLimitKib(20),
    });
    // s3.json is read at every call: a new key is taken at once.
    targetSecrets.write(other.id, 's3.json', JSON.stringify({ accessKeyId: 'UBTESTNEU0000000002', secretAccessKey: 'ub-test-neu' }));
    expect(service.access(other).env).toEqual({ AWS_ACCESS_KEY_ID: 'UBTESTNEU0000000002', AWS_SECRET_ACCESS_KEY: 'ub-test-neu', AWS_DEFAULT_REGION: 'us-east-1' });
  });

  it('access with s3Http writes http://, without it https://', () => {
    const target = storedS3({ ...OTHER, endpoint: '127.0.0.1:9000' });
    expect(serviceWith({ s3Http: true }).access(target).location).toBe('s3:http://127.0.0.1:9000/ub-test-bucket/unraid-backup');
    expect(serviceWith({ s3Http: false }).access(target).location).toBe('s3:https://127.0.0.1:9000/ub-test-bucket/unraid-backup');
    expect(serviceWith().access(target).location).toBe('s3:https://127.0.0.1:9000/ub-test-bucket/unraid-backup');
  });

  it('access without s3.json or with another shape throws a TypeError that names no value', () => {
    const target = storedS3();
    const shapes = [
      null,
      `{"accessKeyId":"${KEY_ID}","secretAccessKey":"${SECRET}"`,
      JSON.stringify({ accessKeyId: KEY_ID }),
      JSON.stringify({ accessKeyId: KEY_ID, secretAccessKey: SECRET, extra: 'x' }),
      JSON.stringify({ accessKeyId: KEY_ID, secretAccessKey: 7 }),
      JSON.stringify({ accessKeyId: `${KEY_ID}\n`, secretAccessKey: SECRET }),
      JSON.stringify([KEY_ID, SECRET]),
      `${SECRET}`,
    ];
    for (const shape of shapes) {
      if (shape === null) fs.rmSync(targetSecrets.file(target.id, 's3.json'));
      else targetSecrets.write(target.id, 's3.json', shape);
      let error: unknown;
      try {
        service.access(target);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).not.toContain(KEY_ID);
      expect(String((error as Error).message)).not.toContain(SECRET);
      expect(String((error as Error).message)).not.toContain('ub-test');
    }
    // Settings that are not those of an S3 store: the same.
    targetSecrets.write(target.id, 's3.json', JSON.stringify({ accessKeyId: KEY_ID, secretAccessKey: SECRET }));
    expect(() => service.access({ ...target, settings: { ...OTHER, bucket: '' } })).toThrow(TypeError);
    expect(() => service.access({ ...target, settings: { host: 'x', port: 1, user: 'u', path: 'p', auth: 'key' } } as unknown as Target)).toThrow(TypeError);
  });
});

describe('Verbindung testen', () => {
  it('test: rclone is asked first; then exit 10 new, an id target, a wrong password target_wrong_password, a retry its code', async () => {
    const order: string[] = [];
    rclone.lsjson.mockImplementation(async (conf) => {
      remember(conf);
      order.push('rclone');
      return [];
    });
    restic.repositoryId.mockImplementation(async () => {
      order.push('restic');
      throw missingRepo();
    });
    expect(await service.testKind('s3', BODY)).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });
    expect(order).toEqual(['rclone', 'restic']);
    // rclone lists the top of the storage area with one try, through the section of the input.
    const [conf, where, , options] = rclone.lsjson.mock.calls[0]!;
    expect(where).toBe('ub-test-bucket');
    expect(options).toEqual({ quick: true });
    expect(path.relative(path.join(configDir, 'secrets', 'tmp'), conf).split(path.sep)).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), 'rclone.conf']);
    // restic reads the config at the target's place, ending at the first retry.
    const [repo, , opts] = restic.repositoryId.mock.calls[0]!;
    expect(repo).toMatchObject({ location: 's3:https://s3.example.test/ub-test-bucket/unraid-backup', env: { AWS_DEFAULT_REGION: 'us-east-1' } });
    expect(opts!.endAtRetry!(retryLine(REFUSED_NET))).toBe(true);
    expect(opts!.endAtRetry!(retryLine(SIGNATURE))).toBe(true);

    restic.repositoryId.mockResolvedValueOnce(REPO_ID);
    expect(await service.testKind('s3', BODY)).toEqual({ ok: true, folder: 'target', freeBytes: null, totalBytes: null });
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'wrong_password', 12, `Fatal: wrong password ${TEXT_MARK}`));
    expect(await service.testKind('s3', BODY)).toEqual({ ok: false, code: 'target_wrong_password' });
    for (const [text, code] of [[SIGNATURE, 's3_key_refused'], [NO_BUCKET, 's3_bucket_missing'], [REFUSED_NET, 's3_unreachable'], ['Something new', 's3_refused']] as const) {
      restic.repositoryId.mockImplementationOnce(retrying(retryLine(text)));
      expect(await service.testKind('s3', BODY)).toEqual({ ok: false, code });
    }
    // Nothing made at the store, nothing left under secrets.
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.addKey).not.toHaveBeenCalled();
    expect(tmpFolders()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
    expect(targets.list()).toEqual([]);
  });

  it('test and add still end at the first retry; a passing fault of the provider is s3_unreachable, not s3_refused', async () => {
    for (const text of PASSING) {
      restic.repositoryId.mockImplementationOnce(retrying(retryLine(text)));
      expect(await service.testKind('s3', BODY), text).toEqual({ ok: false, code: 's3_unreachable' });
      restic.repositoryId.mockImplementationOnce(retrying(retryLine(text)));
      await expect(service.addKind('s3', BODY), text).rejects.toMatchObject({ name: 'TargetError', code: 's3_unreachable' });
      // rclone's answer of the same fault (its first and only try) as well.
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, rcloneText(text)));
      expect(await service.testKind('s3', BODY), text).toEqual({ ok: false, code: 's3_unreachable' });
    }
    expect(restic.init).not.toHaveBeenCalled();
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
  });

  it("rclone's exit 3 is s3_bucket_missing and restic is never called", async () => {
    rclone.lsjson.mockImplementation(async (conf) => {
      remember(conf);
      return null;
    });
    expect(await service.testKind('s3', BODY)).toEqual({ ok: false, code: 's3_bucket_missing' });
    await expect(service.addKind('s3', BODY)).rejects.toMatchObject({ name: 'TargetError', code: 's3_bucket_missing' });
    expect(rclone.lsjson).toHaveBeenCalledTimes(2);
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(restic.init).not.toHaveBeenCalled();
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
    expect(tmpFolders()).toEqual([]);
  });

  it('a refusal of rclone gets its code from its text, and the text goes nowhere', async () => {
    const cases = [
      ['api error SignatureDoesNotMatch: The request signature we calculated does not match', 's3_key_refused'],
      ['api error InvalidAccessKeyId: The AWS Access Key Id you provided does not exist in our records.', 's3_key_refused'],
      ['dial tcp 127.0.0.1:9: connectex: No connection could be made because the target machine actively refused it.', 's3_unreachable'],
      ['api error AccessDenied: Access Denied.', 's3_refused'],
    ] as const;
    for (const [text, code] of cases) {
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, rcloneText(text)));
      expect(await service.testKind('s3', BODY)).toEqual({ ok: false, code });
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, rcloneText(text)));
      const error = await service.addKind('s3', BODY).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'TargetError', code });
      expect(JSON.stringify(error)).not.toContain(TEXT_MARK);
      expect((error as Error).message).not.toContain(TEXT_MARK);
    }
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain(TEXT_MARK);
    expect(targetSecrets.ids()).toEqual([]);

    // A limit and a cancel stay what they are, without rclone's text; a missing rclone as well.
    for (const kind of ['timed_out', 'cancelled', 'not_installed'] as const) {
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', kind, null, rcloneText('x'), kind === 'timed_out' ? 120_000 : null));
      const error = await service.testKind('s3', BODY).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'RcloneError', kind, detail: '' });
    }
    expect(tmpFolders()).toEqual([]);
  });

  it('the file of the question to rclone holds the key, is private and is gone after success, a refusal, a throw and an abort', async () => {
    const outcomes: (() => Promise<never | []>)[] = [
      async () => [],
      async () => {
        throw new RcloneError('rclone lsjson', 'other', 1, rcloneText('api error SignatureDoesNotMatch'));
      },
      async () => {
        throw new Error('kaputt');
      },
      async () => {
        throw new RcloneError('rclone lsjson', 'cancelled', null, '');
      },
    ];
    for (const outcome of outcomes) {
      rclone.lsjson.mockImplementationOnce(async (conf) => {
        remember(conf);
        return outcome();
      });
      await service.testKind('s3', BODY).catch(() => undefined);
      expect(tmpFolders()).toEqual([]);
      rclone.lsjson.mockImplementationOnce(async (conf) => {
        remember(conf);
        return outcome();
      });
      await service.addKind('s3', { ...BODY, name: `S3 ${asked.length}` }).catch(() => undefined);
      expect(tmpFolders()).toEqual([]);
    }
    expect(asked).toHaveLength(8);
    for (const { file, content, fileMode, dirMode } of asked) {
      // The same lines as rcloneSource, the storage area's address over https; the section rclone reads as its remote.
      expect(parseConfig(content).ziel).toEqual(parseConfig(tenLines('https://s3.example.test', 'us-east-1', 'true')).quelle);
      expect(content).toContain(SECRET);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(path.dirname(file))).toBe(false);
      if (process.platform !== 'win32') expect({ fileMode, dirMode }).toEqual({ fileMode: 0o600, dirMode: 0o700 });
    }
  });
});

describe('a final failure of restic', () => {
  it('a final failure of restic without a retry gets its code from its text, and the text goes nowhere', async () => {
    // With a region restic does not retry a refused key: it ends at once (exit 1, „Access Denied.").
    restic.repositoryId.mockRejectedValueOnce(accessDenied());
    expect(await service.testKind('s3', BODY)).toEqual({ ok: false, code: 's3_refused' });
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, `Fatal: Stat: ${SIGNATURE} ${TEXT_MARK}`));
    expect(await service.testKind('s3', BODY)).toEqual({ ok: false, code: 's3_key_refused' });

    restic.repositoryId.mockRejectedValueOnce(accessDenied());
    const error = await service.addKind('s3', BODY).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'TargetError', code: 's3_refused' });
    expect(restic.init).not.toHaveBeenCalled();
    expect(targetSecrets.ids()).toEqual([]);

    const target = storedS3();
    restic.repositoryId.mockRejectedValueOnce(accessDenied());
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 's3_refused' });
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, `Fatal: ${REFUSED_NET} ${TEXT_MARK}`));
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });

    expect(lines.join('\n')).not.toContain(TEXT_MARK);
    expect(JSON.stringify(error)).not.toContain(TEXT_MARK);
  });

  it('a limit, a cancel and a missing restic are thrown on without their text', async () => {
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'timed_out', null, `x ${TEXT_MARK}`, 120_000));
    expect(await service.testKind('s3', BODY).catch((e: unknown) => e)).toMatchObject({ name: 'ResticError', kind: 'timed_out', detail: '' });
    restic.repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'not_installed', null, `spawn restic ENOENT ${TEXT_MARK}`));
    expect(await service.addKind('s3', BODY).catch((e: unknown) => e)).toMatchObject({ name: 'ResticError', kind: 'not_installed', detail: '' });
    expect(targetSecrets.ids()).toEqual([]);
  });
});

describe('Ziel anlegen', () => {
  it('add calls init only after rclone saw the storage area and cat config ended with exit 10', async () => {
    const order: string[] = [];
    rclone.lsjson.mockImplementation(async (conf) => {
      remember(conf);
      order.push('rclone lsjson');
      return [];
    });
    restic.repositoryId.mockImplementation(async () => {
      order.push('restic cat config');
      throw missingRepo();
    });
    restic.init.mockImplementation(async () => {
      order.push('restic init');
      return REPO_ID;
    });
    restic.addKey.mockImplementation(async () => {
      order.push('restic key add');
    });

    const target = await service.addKind('s3', HETZNER_BODY);
    expect(order).toEqual(['rclone lsjson', 'restic cat config', 'restic init', 'restic key add']);
    expect(target).toMatchObject({
      name: 'Hetzner Object Storage', kind: 's3', repoId: REPO_ID, chunkerFrom: null, uploadLimitMbit: 20, settings: HETZNER,
    });
    // s3.json holds exactly the two parts of the key; the settings never.
    expect(JSON.parse(targetSecrets.read(target.id, 's3.json')!)).toEqual({ accessKeyId: KEY_ID, secretAccessKey: SECRET });
    if (process.platform !== 'win32') expect(fs.statSync(targetSecrets.file(target.id, 's3.json')).mode & 0o777).toBe(0o600);
    const [repo] = restic.init.mock.calls[0]!;
    expect(repo).toEqual(service.access(target));
    expect(restic.addKey).toHaveBeenCalledWith(repo, secrets.emergencyKeyFile(), expect.any(AbortSignal));
    // At Hetzner rclone addresses the bucket in the host name, as restic's dns does.
    expect(parseConfig(asked[0]!.content).ziel).toMatchObject({ endpoint: 'https://fsn1.your-objectstorage.com', region: 'fsn1', force_path_style: 'false' });

    // A storage area that holds a target of this app is taken over, without init.
    order.length = 0;
    restic.repositoryId.mockReset();
    restic.repositoryId.mockResolvedValue('b'.repeat(64));
    const taken = await service.addKind('s3', { ...BODY, name: 'Zweites' });
    expect(order).toEqual(['rclone lsjson']);
    expect(taken).toMatchObject({ repoId: 'b'.repeat(64), chunkerFrom: null, settings: OTHER });
    expect(restic.init).toHaveBeenCalledOnce();
  });

  it('add with a refusal of the key removes secrets/targets/<id>/ and stores nothing', async () => {
    // At rclone, at restic's cat config, at restic's init.
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, rcloneText('api error SignatureDoesNotMatch')));
    await expect(service.addKind('s3', BODY)).rejects.toMatchObject({ code: 's3_key_refused' });
    restic.repositoryId.mockImplementationOnce(retrying(retryLine(SIGNATURE)));
    await expect(service.addKind('s3', BODY)).rejects.toMatchObject({ code: 's3_key_refused' });
    restic.init.mockRejectedValueOnce(new ResticError('init', 'other', 1, `Fatal: create repository failed: Access Denied. ${TEXT_MARK}`));
    const error = await service.addKind('s3', BODY).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ResticError', detail: '' });
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
    expect(tmpFolders()).toEqual([]);
  });

  it('refuses before anything is asked: no backup password, a name taken, a field that does not fit', async () => {
    storedS3(OTHER, { name: 's3' });
    await expect(service.addKind('s3', BODY)).rejects.toMatchObject({ code: 'name_taken' });
    await expect(service.addKind('s3', { ...BODY, name: 'Neu', bucket: 'a' })).rejects.toMatchObject({ code: 'invalid_input', field: 'bucket' });
    const without = serviceWith({ secrets: new SecretStore(path.join(tmp, 'leer')) });
    await expect(without.addKind('s3', { ...BODY, name: 'Anderes' })).rejects.toMatchObject({ code: 'backup_password_required' });
    expect(rclone.lsjson).not.toHaveBeenCalled();
    expect(targetSecrets.ids()).toEqual([targets.list()[0]!.id]);
  });
});

describe('check', () => {
  it('check: same id reachable without space; key refused or refused with problem s3_refused; bucket missing, network, other id without problem', async () => {
    const target = storedS3();
    restic.repositoryId.mockResolvedValueOnce(REPO_ID);
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: null, totalBytes: null });
    // rclone is not asked at a check.
    expect(rclone.lsjson).not.toHaveBeenCalled();
    const [repo, , opts] = restic.repositoryId.mock.calls[0]!;
    expect(repo).toEqual(service.access(target));
    expect(typeof opts!.endAtRetry).toBe('function');

    const NOT_REACHABLE = { reachable: false, freeBytes: null, totalBytes: null };
    const cases: [ResticClient['repositoryId'], typeof NOT_REACHABLE & { problem?: 's3_refused' }][] = [
      [retrying(retryLine(SIGNATURE)), { ...NOT_REACHABLE, problem: 's3_refused' }],
      [retrying(retryLine('Something new')), { ...NOT_REACHABLE, problem: 's3_refused' }],
      [async () => { throw accessDenied(); }, { ...NOT_REACHABLE, problem: 's3_refused' }],
      [retrying(retryLine(NO_BUCKET)), NOT_REACHABLE],
      [retrying(retryLine(REFUSED_NET)), NOT_REACHABLE],
      [async () => { throw missingRepo(); }, NOT_REACHABLE],
      [async () => 'b'.repeat(64), NOT_REACHABLE],
      [async () => { throw new ResticError('cat config', 'wrong_password', 12, ''); }, NOT_REACHABLE],
    ];
    for (const [answer, health] of cases) {
      restic.repositoryId.mockImplementationOnce(answer);
      expect(await service.check(target.id)).toEqual(health);
    }
    // A check writes nothing: no space stored, nothing under secrets/tmp.
    expect(targets.get(target.id)!.checkedAt).toBeNull();
    expect(tmpFolders()).toEqual([]);
  });

  it('check ends at every retry; runCheck ends only at the key or the storage area and waits out every other retry', async () => {
    const target = storedS3();
    const given: ConfigReadOptions[] = [];
    restic.repositoryId.mockImplementation(async (repo, signal, opts) => {
      given.push(opts!);
      return retrying(retryLine(REFUSED_NET))(repo, signal, opts);
    });
    const quick = serviceWith({ limits: testLimits({ of: () => 50 }) });
    expect(await quick.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    // At the start of a run a lost answer is waited out to the limit.
    expect(await quick.check(target.id, undefined, { limit: 'runCheck' })).toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    const [atCheck, atRunCheck] = given as [ConfigReadOptions, ConfigReadOptions];
    for (const text of [SIGNATURE, NO_BUCKET, REFUSED_NET, 'Something new', ...PASSING]) expect(atCheck.endAtRetry!(retryLine(text))).toBe(true);
    // Review I1: only a line clearly about the key or the storage area ends restic at the start of a run.
    for (const text of [SIGNATURE, NO_BUCKET, 'InvalidAccessKeyId', 'NoSuchBucket', 'SignatureDoesNotMatch']) {
      expect(atRunCheck.endAtRetry!(retryLine(text)), text).toBe(true);
    }
    // Every other retry is waited out: the network, a passing fault of the provider, a text not known, „Access Denied."
    for (const text of [REFUSED_NET, ...PASSING, 'Something new', 'Access Denied.']) expect(atRunCheck.endAtRetry!(retryLine(text)), text).toBe(false);

    restic.repositoryId.mockImplementation(retrying(retryLine(SIGNATURE)));
    expect(await quick.check(target.id, undefined, { limit: 'runCheck' })).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 's3_refused' });
    restic.repositoryId.mockImplementation(retrying(retryLine('InvalidAccessKeyId')));
    expect(await quick.check(target.id, undefined, { limit: 'runCheck' })).toEqual({ reachable: false, freeBytes: null, totalBytes: null, problem: 's3_refused' });
    restic.repositoryId.mockImplementation(retrying(retryLine('NoSuchBucket')));
    expect(await quick.check(target.id, undefined, { limit: 'runCheck' })).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
  });

  it('runCheck: a passing fault that lasts to the limit is a timeout, never s3_refused; one that ends within it lets the run go ahead', async () => {
    const target = storedS3();
    const quick = serviceWith({ limits: testLimits({ of: () => 50 }) });
    for (const text of PASSING) {
      restic.repositoryId.mockImplementation(retrying(retryLine(text)));
      expect(await quick.check(target.id, undefined, { limit: 'runCheck' }), text)
        .toEqual({ reachable: false, freeBytes: null, totalBytes: null, timedOutAfterMs: 50 });
    }
    // The provider answers again after a retry: restic was not ended at the retry, and the run goes ahead.
    for (const text of PASSING) {
      restic.repositoryId.mockImplementationOnce(async (_repo, _signal, opts) => {
        if (opts?.endAtRetry?.(retryLine(text)) === true) throw new ResticRetryError(retryLine(text));
        return REPO_ID;
      });
      expect(await service.check(target.id, undefined, { limit: 'runCheck' }), text).toEqual({ reachable: true, freeBytes: null, totalBytes: null });
    }
  });

  it('is not reachable without s3.json or with settings that are not those of S3', async () => {
    const target = storedS3();
    fs.rmSync(targetSecrets.file(target.id, 's3.json'));
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(restic.repositoryId).not.toHaveBeenCalled();
    // A stored folder is checked again by the rule of the input (review M2): # ? % are refused there too.
    for (const [i, folder] of ['backup#2', 'a?b', 'a%41', 'a%zz', 'a/../b'].entries()) {
      const odd = storedS3({ ...OTHER, path: folder }, { name: `Ungültig ${i}`, repoId: String(i).repeat(64) });
      expect(() => service.access(odd), folder).toThrow(TypeError);
      expect(await service.check(odd.id), folder).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    }
    expect(restic.repositoryId).not.toHaveBeenCalled();
  });
});

describe('place, emergency and the source of a call with two targets', () => {
  it('place and emergency never hold the key', async () => {
    const target = storedS3(HETZNER, { name: 'Hetzner' });
    expect(s3Handler.place(target)).toBe('fsn1.your-objectstorage.com/ub-test-bucket/unraid-backup');
    expect(s3Handler.emergency(target)).toEqual({
      file: {
        name: 'Hetzner', kind: 's3', repoId: REPO_ID, path: 'unraid-backup', host: 'fsn1.your-objectstorage.com', bucket: 'ub-test-bucket',
        region: 'fsn1', bucketLookup: 'dns',
      },
      page: { name: 'Hetzner', kind: 's3', host: 'fsn1.your-objectstorage.com', bucket: 'ub-test-bucket', path: 'unraid-backup' },
    });
    const file = await emergencyFile([target], () => [], '1.0.0', new Date('2026-12-04T10:00:00.000Z'));
    expect(file.targets).toEqual([s3Handler.emergency(target).file]);
    for (const text of [JSON.stringify(file), s3Handler.place(target), JSON.stringify(s3Handler.emergency(target))]) {
      expect(text).not.toContain(KEY_ID);
      expect(text).not.toContain(SECRET);
    }
    // Settings that do not fit: the place as stored.
    const odd = { ...target, settings: { host: 'x' } } as unknown as Target;
    expect(s3Handler.place(odd)).toBe(target.location);
  });

  it('the entry of the emergency file stays readable for the released program 1.2.0', () => {
    // The host pattern of the released program 1.2.0, copied from the tag: `git show programm-v1.2.0:web/src/program/emergency.ts`
    // (HOST). 1.2.0 refuses the WHOLE emergency file, and with it every other target, at a known field that does not fit
    // its pattern (host, port, user, knownHosts, and clientId/clientSecret of gdrive). A new field in this entry, or a
    // new form of a field 1.2.0 knows, needs a look at the released program first.
    const HOST_1_2_0 = /^(?!-)[A-Za-z0-9._:[\]-]{1,1024}$/;
    const stored = [
      storedS3(HETZNER, { name: 'Hetzner' }),
      storedS3(OTHER, { name: 'Anderer', repoId: 'b'.repeat(64) }),
      storedS3({ ...OTHER, provider: 'b2', endpoint: 's3.eu-central-003.backblazeb2.com', region: 'eu-central-003' }, { name: 'B2', repoId: 'c'.repeat(64) }),
      storedS3({ ...OTHER, provider: 'wasabi', endpoint: 's3.wasabisys.com' }, { name: 'Wasabi', repoId: 'd'.repeat(64) }),
      storedS3({ ...OTHER, endpoint: '192.168.178.30:9000' }, { name: 'Eigener', repoId: 'e'.repeat(64) }),
    ];
    for (const target of stored) {
      const { file } = s3Handler.emergency(target);
      // Exactly the keys of kinds/s3.ts today; none that 1.2.0 checks besides host.
      expect(Object.keys(file).sort(), target.name).toEqual(['bucket', 'bucketLookup', 'host', 'kind', 'name', 'path', 'region', 'repoId']);
      expect(file.host, target.name).toMatch(HOST_1_2_0);
    }
  });

  it('rcloneSource gives the ten lines in order, force_path_style false only at hetzner', () => {
    const other = storedS3(OTHER, { name: 'Anderer' });
    const hetzner = storedS3(HETZNER, { name: 'Hetzner', repoId: 'c'.repeat(64) });
    const ctx = (service as unknown as { ctx: Parameters<NonNullable<typeof s3Handler.rcloneSource>>[1] }).ctx;
    const ofOther = s3Handler.rcloneSource!(other, ctx);
    expect(ofOther.folder).toBe('ub-test-bucket/unraid-backup');
    expect(sourceConfig(ofOther.section)).toBe(tenLines('https://s3.example.test', 'us-east-1', 'true'));
    expect(sourceConfig(s3Handler.rcloneSource!(hetzner, ctx).section)).toBe(tenLines('https://fsn1.your-objectstorage.com', 'fsn1', 'false'));
    const httpCtx = { ...ctx, s3Http: true };
    expect(sourceConfig(s3Handler.rcloneSource!(other, httpCtx).section)).toBe(tenLines('http://s3.example.test', 'us-east-1', 'true'));
    fs.rmSync(targetSecrets.file(other.id, 's3.json'));
    expect(() => s3Handler.rcloneSource!(other, ctx)).toThrow(TypeError);
  });
});

describe('stageAccess (Etappe 8, „Zugang ändern")', () => {
  const NEW_ID = 'UBTESTKENNUNG0000002';
  const NEW_SECRET = 'test-schluessel-abc-0123456789abcdefghijklmn';
  const ctx = (): KindContext => (service as unknown as { ctx: KindContext }).ctx;
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(tmp, 'stage-'));
  });

  it('only s3.json in the folder of the call; rclone asked once with the new key for the storage area; restic reaches it with that key', async () => {
    const target = storedS3(OTHER, { uploadLimitMbit: 20 });
    const before = targetSecrets.read(target.id, 's3.json');
    const staged = await s3Handler.stageAccess!(target, { accessKeyId: NEW_ID, secretAccessKey: NEW_SECRET }, dir, AbortSignal.timeout(5000), ctx());
    expect(staged.files).toEqual(['s3.json']);
    expect(fs.readdirSync(dir)).toEqual(['s3.json']);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 's3.json'), 'utf8'))).toEqual({ accessKeyId: NEW_ID, secretAccessKey: NEW_SECRET });
    expect(staged.endAtRetry).toBe(true);
    // The one question to rclone, with the new key and the stored place.
    expect(rclone.lsjson).toHaveBeenCalledOnce();
    expect(rclone.lsjson).toHaveBeenCalledWith(expect.any(String), 'ub-test-bucket', expect.any(AbortSignal), { quick: true });
    expect(parseConfig(asked[0]!.content).ziel).toMatchObject({ access_key_id: NEW_ID, secret_access_key: NEW_SECRET, endpoint: 'https://s3.example.test' });
    expect(staged.access).toEqual({
      ...s3Handler.access(target, ctx()),
      env: { AWS_ACCESS_KEY_ID: NEW_ID, AWS_SECRET_ACCESS_KEY: NEW_SECRET, AWS_DEFAULT_REGION: 'us-east-1' },
    });
    // The question's own file is gone; the target keeps its key; restic is the caller's.
    expect(fs.existsSync(asked[0]!.file)).toBe(false);
    expect(targetSecrets.read(target.id, 's3.json')).toBe(before);
    expect(restic.repositoryId).not.toHaveBeenCalled();
  });

  it('a refusal of rclone answers its code and writes no s3.json; the text goes nowhere', async () => {
    const target = storedS3();
    const stage = () => s3Handler.stageAccess!(target, { accessKeyId: NEW_ID, secretAccessKey: NEW_SECRET }, dir, AbortSignal.timeout(5000), ctx());
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, rcloneText(SIGNATURE)));
    const refused = await stage().catch((e: unknown) => e);
    expect(refused).toMatchObject({ name: 'TargetError', code: 's3_key_refused' });
    rclone.lsjson.mockResolvedValueOnce(null);
    await expect(stage()).rejects.toMatchObject({ code: 's3_bucket_missing' });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(JSON.stringify(refused)).not.toContain(TEXT_MARK);
    expect(lines.join('\n')).not.toContain(TEXT_MARK);
  });
});

describe('the key', () => {
  it('the key is in no argument, log line, error, answer, database row or emergency entry', async () => {
    const answers: unknown[] = [];
    const errors: unknown[] = [];
    const keep = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        answers.push(await work());
      } catch (err) {
        errors.push(err);
      }
    };
    await keep(() => service.testKind('s3', BODY));
    const made = await service.addKind('s3', BODY);
    answers.push(made);
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, rcloneText('api error SignatureDoesNotMatch')));
    await keep(() => service.testKind('s3', BODY));
    restic.repositoryId.mockRejectedValueOnce(accessDenied());
    await keep(() => service.addKind('s3', { ...BODY, name: 'Zweites' }));
    rclone.lsjson.mockRejectedValueOnce(new Error('kaputt'));
    await keep(() => service.addKind('s3', { ...BODY, name: 'Drittes' }));
    await keep(() => service.addKind('s3', { ...BODY, name: 'Viertes', secretAccessKey: `${SECRET} ` }));
    restic.repositoryId.mockResolvedValueOnce(REPO_ID);
    await keep(() => service.check(made.id));
    await keep(() => service.check(made.id));
    answers.push(s3Handler.place(made), s3Handler.emergency(made), await emergencyFile([made], () => [], '1.0.0', new Date()));
    expect(errors.length).toBeGreaterThanOrEqual(3);

    // The arguments: what restic and rclone were given, but the environment of restic's access (AWS_*, its one place).
    const calls = [...restic.repositoryId.mock.calls, ...restic.init.mock.calls, ...restic.addKey.mock.calls, ...rclone.lsjson.mock.calls];
    const withoutEnv = JSON.stringify(calls, (key, value: unknown) => (key === 'env' ? undefined : value));
    const rows = JSON.stringify(db.prepare('select * from targets').all());
    const texts = [
      withoutEnv, rows, lines.join('\n'), JSON.stringify(answers), ...errors.map((e) => `${String(e)} ${JSON.stringify(e)} ${(e as Error).stack ?? ''}`),
    ];
    for (const text of texts) {
      expect(text).not.toContain(KEY_ID);
      expect(text).not.toContain(SECRET);
    }
    // The key is where it belongs: s3.json and the environment of restic.
    expect(targetSecrets.read(made.id, 's3.json')).toContain(SECRET);
    expect(restic.init.mock.calls[0]![0].env).toMatchObject({ AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET });
  });
});
