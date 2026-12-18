import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emergencyFile } from '../../emergency-file.ts';
import { SKIP_MARKER } from '../../fs/paths.ts';
import { NAS_REFUSED_PAUSE_MS } from '../../limits.ts';
import { RcloneError, type RcloneClient, type RemoteEntry } from '../../rclone/client.ts';
import { parseConfig } from '../../rclone/config.ts';
import { ResticError, type RepoAccess, type ResticClient } from '../../restic/client.ts';
import { SecretStore } from '../../secrets/store.ts';
import { TargetSecrets } from '../../secrets/targets.ts';
import { openDatabase } from '../../store/db.ts';
import { TargetStore, type Target } from '../../store/targets.ts';
import { compareRunOrder, isInternetKind } from '../kinds.ts';
import { handlerOf, type KindContext } from '../kind-handler.ts';
import { TargetService } from '../service.ts';
import { forgetRefusal, nasHandler } from './nas.ts';

// The handler of a NAS or PC in the home network (Design 3) with stand-ins for rclone and restic, through the real
// TargetService and its stores: what it asks rclone and restic, what it stores, and that no text of theirs and never the
// password goes anywhere. The texts are those the probe of the slice saw against Samba (smb-errors.test.ts).

const PASSWORD = 'ein-langes-erfundenes-Passwort für das NAS #1 = "x"';
const OBSCURED = 'b2JzY3VyZWQtdm9uLXJjbG9uZQ';
const REPO_ID = 'a'.repeat(64);
const BODY = {
  kind: 'nas', name: 'NAS', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'unraid-backup',
};

const LOGON = 'couldn\'t connect SMB: response error: The attempted logon is invalid. This is either due to a bad username or authentication information.';
const SHARE = 'couldn\'t initialize SMB: response error: {Network Name Not Found} The specified share name cannot be found on the remote server.';
const DENIED = 'NOTICE: Failed to mkdir: mkdir unraid-backup: permission denied';
const REFUSED = 'couldn\'t connect SMB: dial tcp 192.168.178.20:445: connect: connection refused';
/** Every text rclone gives quotes the device, the share, the user: none of it may go anywhere. */
const quoting = (text: string): string => `CRITICAL: Failed to create file system for "ziel:backup/unraid-backup" at smb://unraid-app@nas.fritz.box: ${text}`;

let tmp: string;
let configDir: string;
let db: DatabaseSync;
let targets: TargetStore;
let secrets: SecretStore;
let targetSecrets: TargetSecrets;
let lines: string[];
let service: TargetService;
let rclone: {
  obscure: ReturnType<typeof vi.fn>; lsjson: ReturnType<typeof vi.fn>; mkdir: ReturnType<typeof vi.fn>; about: ReturnType<typeof vi.fn>;
  programPath: () => string;
};
let restic: { repositoryId: ReturnType<typeof vi.fn>; init: ReturnType<typeof vi.fn>; addKey: ReturnType<typeof vi.fn> };
/** The bytes of the config file as they were while rclone was asked, by its path. */
let seenConfigs: Map<string, string>;

function remember(conf: string): void {
  seenConfigs.set(conf, fs.readFileSync(conf, 'utf8'));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-nas-'));
  configDir = path.join(tmp, 'config');
  fs.mkdirSync(path.join(tmp, 'mnt'));
  db = openDatabase(configDir);
  targets = new TargetStore(db);
  secrets = new SecretStore(configDir);
  secrets.emergencyKey();
  secrets.setBackupPassword('mein-backup-passwort');
  targetSecrets = new TargetSecrets(configDir);
  lines = [];
  seenConfigs = new Map();
  rclone = {
    obscure: vi.fn(async () => OBSCURED),
    lsjson: vi.fn(async (conf: string) => {
      remember(conf);
      return null;
    }),
    mkdir: vi.fn(async (conf: string) => remember(conf)),
    about: vi.fn(async (conf: string) => {
      remember(conf);
      return { totalBytes: 4_000_000_000_000, usedBytes: 2_800_000_000_000, freeBytes: 1_200_000_000_000 };
    }),
    programPath: () => '/usr/local/bin/rclone',
  };
  restic = {
    repositoryId: vi.fn(async () => REPO_ID),
    init: vi.fn(async () => REPO_ID),
    addKey: vi.fn(async () => undefined),
  };
  service = new TargetService({
    targets, secrets, restic: restic as unknown as ResticClient, dataRoot: path.join(tmp, 'mnt'), configDir,
    rclone: rclone as unknown as RcloneClient, targetSecrets,
    scanHostKeys: async () => {
      throw new Error('no ssh-keyscan for a NAS');
    },
    log: (line) => lines.push(line),
  });
});

afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A NAS target in the store, as the handler stores one, with its config file. */
function storedNas(name = 'NAS', share = 'backup', repoId = REPO_ID): Target {
  const target = targets.add({
    name, kind: 'nas', repoId, settings: { host: 'nas.fritz.box', port: 445, share, user: 'unraid-app', path: 'unraid-backup' },
  });
  targetSecrets.write(target.id, 'rclone.conf', `[ziel]\ntype = smb\nhost = nas.fritz.box\nuser = unraid-app\npass = ${OBSCURED}\nport = 445\n`);
  return target;
}

function tmpFolders(): string[] {
  const dir = path.join(configDir, 'secrets', 'tmp');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

const FIVE_LINES = ['[ziel]', 'type = smb', 'host = nas.fritz.box', 'user = unraid-app', `pass = ${OBSCURED}`, 'port = 445', ''].join('\n');

describe('the handler of a NAS', () => {
  it('is offered, and a NAS is a target in the house', () => {
    expect(handlerOf('nas')).toBe(nasHandler);
    expect(nasHandler).toMatchObject({ kind: 'nas', offered: true });
    expect(isInternetKind('nas')).toBe(false);
    // Before every target over the internet in a run, whatever their age.
    const box = { kind: 'storagebox' as const, createdAt: '2026-01-01T00:00:00.000Z', id: 'a' };
    const nas = { kind: 'nas' as const, createdAt: '2026-12-01T00:00:00.000Z', id: 'b' };
    expect(compareRunOrder(nas, box)).toBeLessThan(0);
    expect([box, nas].sort(compareRunOrder)).toEqual([nas, box]);
  });
});

describe('Verbindung testen', () => {
  it('writes the config file of five lines under secrets/tmp, lists the folder with one try of the login, asks the space of the share, and removes the file', async () => {
    const result = await service.testKind('nas', BODY);
    expect(result).toEqual({ ok: true, folder: 'new', freeBytes: 1_200_000_000_000, totalBytes: 4_000_000_000_000 });
    expect(rclone.obscure).toHaveBeenCalledExactlyOnceWith(PASSWORD, expect.any(AbortSignal));
    const [conf, folder, , options] = rclone.lsjson.mock.calls[0]!;
    expect(conf).toBe(path.join(configDir, 'secrets', 'tmp', path.basename(path.dirname(conf)), 'rclone.conf'));
    expect(folder).toBe('backup/unraid-backup');
    expect(options).toEqual({ quick: true });
    expect(seenConfigs.get(conf)).toBe(FIVE_LINES);
    expect(rclone.about).toHaveBeenCalledExactlyOnceWith(conf, expect.any(AbortSignal), { path: 'backup' });
    // Nothing written at the device, restic not asked, nothing left in secrets/tmp.
    expect(rclone.mkdir).not.toHaveBeenCalled();
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(tmpFolders()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
  });

  it.each([
    [[] as RemoteEntry[], 'empty'],
    [[{ name: SKIP_MARKER, isDir: false }], 'empty'],
    [[{ name: 'config', isDir: false }, { name: 'keys', isDir: true }, { name: 'data', isDir: true }], 'target'],
  ] as const)('tells what the folder holds: %j is %s', async (entries, folder) => {
    rclone.lsjson.mockResolvedValueOnce(entries);
    expect(await service.testKind('nas', BODY)).toMatchObject({ ok: true, folder });
  });

  it('refuses a folder with anything else in it', async () => {
    rclone.lsjson.mockResolvedValueOnce([{ name: 'Fotos', isDir: true }]);
    expect(await service.testKind('nas', BODY)).toEqual({ ok: false, code: 'target_not_empty' });
    expect(rclone.about).not.toHaveBeenCalled();
  });

  it('tells no space when the share does not', async () => {
    rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, quoting('about call failed')));
    expect(await service.testKind('nas', BODY)).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });
    rclone.about.mockResolvedValueOnce({ totalBytes: null, usedBytes: null, freeBytes: null });
    expect(await service.testKind('nas', BODY)).toEqual({ ok: true, folder: 'new', freeBytes: null, totalBytes: null });
  });

  it.each([
    [LOGON, 'nas_logon_refused'],
    [SHARE, 'nas_share_missing'],
    [REFUSED, 'nas_unreachable'],
    ['couldn\'t connect SMB: dial tcp: lookup nas.fritz.box on 127.0.0.53:53: no such host', 'nas_unreachable'],
    ['couldn\'t initialize SMB: permission denied', 'nas_not_writable'],
  ] as const)('answers rclone\'s %j as %s, after the first refusal nothing more', async (text, code) => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(text)));
    expect(await service.testKind('nas', BODY)).toEqual({ ok: false, code });
    expect(rclone.lsjson).toHaveBeenCalledOnce();
    expect(rclone.about).not.toHaveBeenCalled();
    expect(tmpFolders()).toEqual([]);
    expect(lines.join('\n')).not.toContain('nas.fritz.box');
  });

  it('answers an unknown text as nas_unreachable and logs only the kind and the command', async () => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(`etwas Neues mit ${PASSWORD}`)));
    expect(await service.testKind('nas', BODY)).toEqual({ ok: false, code: 'nas_unreachable' });
    expect(lines).toEqual(['NAS oder PC: unbekannte Antwort des Geräts (rclone lsjson: other (exit code 1)), gilt als nicht erreichbar']);
  });

  it('answers a device that did not answer within the limit as nas_unreachable', async () => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'timed_out', null, '', 120_000));
    expect(await service.testKind('nas', BODY)).toEqual({ ok: false, code: 'nas_unreachable' });
  });

  it('throws a missing rclone on without its text', async () => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'not_installed', null, `spawn rclone ENOENT ${PASSWORD}`));
    const error = await service.testKind('nas', BODY).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'RcloneError', kind: 'not_installed', detail: '' });
    expect(tmpFolders()).toEqual([]);
  });

  it('takes the body as parseNasInput does, before anything is called', async () => {
    await expect(service.testKind('nas', { ...BODY, share: 'a/b' })).rejects.toMatchObject({ code: 'invalid_input', field: 'share' });
    expect(rclone.obscure).not.toHaveBeenCalled();
  });
});

describe('Ziel anlegen', () => {
  it('makes the folder, a new target in it with the emergency key, and stores it with its config file of five lines', async () => {
    const target = await service.addKind('nas', BODY);
    expect(target).toMatchObject({
      name: 'NAS', kind: 'nas', repoId: REPO_ID, chunkerFrom: null, uploadLimitMbit: null,
      settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    expect(JSON.stringify(target.settings)).not.toContain(PASSWORD);
    const conf = targetSecrets.file(target.id, 'rclone.conf');
    expect(fs.readFileSync(conf, 'utf8')).toBe(FIVE_LINES);
    // The first login with one try, then the folder, both with the file at its place.
    expect(rclone.lsjson).toHaveBeenCalledExactlyOnceWith(conf, 'backup/unraid-backup', expect.any(AbortSignal), { quick: true });
    expect(rclone.mkdir).toHaveBeenCalledExactlyOnceWith(conf, 'backup/unraid-backup', expect.any(AbortSignal));
    const repo = restic.init.mock.calls[0]![0] as RepoAccess;
    expect(repo).toMatchObject({ location: 'rclone:ziel:backup/unraid-backup', env: { RCLONE_CONFIG: conf } });
    expect(repo).not.toHaveProperty('limitUploadKib');
    expect(restic.addKey).toHaveBeenCalledWith(repo, secrets.emergencyKeyFile(), expect.any(AbortSignal));
  });

  it('makes no folder in an empty one', async () => {
    rclone.lsjson.mockResolvedValueOnce([]);
    await service.addKind('nas', BODY);
    expect(rclone.mkdir).not.toHaveBeenCalled();
    expect(restic.init).toHaveBeenCalledOnce();
  });

  it('takes over a target of this app in the folder, with the emergency key when it does not open it yet', async () => {
    rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
    // The backup password opens it; the emergency key not yet.
    restic.repositoryId.mockResolvedValueOnce(REPO_ID).mockRejectedValueOnce(new ResticError('restic cat', 'wrong_password', 12, ''));
    const target = await service.addKind('nas', BODY);
    expect(target).toMatchObject({ repoId: REPO_ID, chunkerFrom: null });
    expect(restic.init).not.toHaveBeenCalled();
    expect(restic.addKey).toHaveBeenCalledOnce();
    expect(rclone.mkdir).not.toHaveBeenCalled();
  });

  it('refuses a target the app has already, and one it cannot open, and stores nothing', async () => {
    storedNas('Altes NAS');
    rclone.lsjson.mockResolvedValue([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
    await expect(service.addKind('nas', BODY)).rejects.toMatchObject({ code: 'already_added' });
    restic.repositoryId.mockRejectedValueOnce(new ResticError('restic cat', 'wrong_password', 12, ''));
    await expect(service.addKind('nas', { ...BODY, name: 'NAS 2' })).rejects.toMatchObject({ code: 'target_wrong_password' });
    expect(targets.list().map((t) => t.name)).toEqual(['Altes NAS']);
    expect(targetSecrets.ids()).toEqual([targets.list()[0]!.id]);
  });

  it.each([
    ['lsjson', LOGON, 'nas_logon_refused'],
    ['lsjson', SHARE, 'nas_share_missing'],
    ['lsjson', REFUSED, 'nas_unreachable'],
    ['mkdir', DENIED, 'nas_not_writable'],
  ] as const)('answers rclone\'s text at %s as %s, stores nothing and removes the file', async (call, text, code) => {
    rclone[call].mockRejectedValueOnce(new RcloneError(`rclone ${call}`, 'other', 1, quoting(text)));
    await expect(service.addKind('nas', BODY)).rejects.toMatchObject({ name: 'TargetError', code });
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
    expect(restic.init).not.toHaveBeenCalled();
  });

  it('answers a share in which restic may not write as nas_not_writable, any other failure of restic without its text', async () => {
    rclone.lsjson.mockResolvedValue([]);
    restic.init.mockRejectedValueOnce(new ResticError('restic init', 'other', 1, `rclone: ERROR : Create repo failed to Mkdir: mkdir unraid-backup: permission denied\n${PASSWORD}`));
    await expect(service.addKind('nas', BODY)).rejects.toMatchObject({ name: 'TargetError', code: 'nas_not_writable' });
    restic.init.mockRejectedValueOnce(new ResticError('restic init', 'other', 1, `Fatal: something else at smb://nas.fritz.box ${PASSWORD}`));
    const error = await service.addKind('nas', BODY).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ResticError', kind: 'other', detail: '' });
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
  });

  it('refuses before the device is asked: no backup password, a name taken', async () => {
    storedNas('nas');
    await expect(service.addKind('nas', BODY)).rejects.toMatchObject({ code: 'name_taken' });
    expect(rclone.obscure).not.toHaveBeenCalled();
    const fresh = new SecretStore(path.join(tmp, 'leer'));
    const without = new TargetService({
      targets, secrets: fresh, restic: restic as unknown as ResticClient, dataRoot: path.join(tmp, 'mnt'), configDir,
      rclone: rclone as unknown as RcloneClient, targetSecrets, scanHostKeys: async () => '',
    });
    await expect(without.addKind('nas', { ...BODY, name: 'Anderes' })).rejects.toMatchObject({ code: 'backup_password_required' });
    expect(rclone.obscure).not.toHaveBeenCalled();
  });
});

describe('how restic reaches a NAS, its check, its place and its emergency entries', () => {
  it('reaches the folder in the share over rclone with the file of the target, without an upload limit', () => {
    const target = storedNas();
    const access = service.access(target);
    expect(access).toMatchObject({
      location: 'rclone:ziel:backup/unraid-backup',
      env: { RCLONE_CONFIG: targetSecrets.file(target.id, 'rclone.conf') },
    });
    expect(access).not.toHaveProperty('limitUploadKib');
    expect(() => service.access({ ...target, settings: { host: 'nas', port: 445, user: 'u', path: 'p' } } as unknown as Target)).toThrow(TypeError);
  });

  it('asks the space of the share with one try of the login first, then the id, and stores the space', async () => {
    const target = storedNas();
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: 1_200_000_000_000, totalBytes: 4_000_000_000_000 });
    expect(rclone.about).toHaveBeenCalledExactlyOnceWith(targetSecrets.file(target.id, 'rclone.conf'), expect.any(AbortSignal), { path: 'backup', quick: true });
    expect(restic.repositoryId).toHaveBeenCalledOnce();
    const row = db.prepare('select free_bytes, total_bytes, checked_at from targets where id = ?').get(target.id) as Record<string, unknown>;
    expect(row).toMatchObject({ free_bytes: 1_200_000_000_000, total_bytes: 4_000_000_000_000 });
    expect(targets.get(target.id)!.checkedAt).toEqual(expect.any(String));
  });

  it('is not reachable after one refused login, and restic is not asked', async () => {
    const target = storedNas();
    rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, quoting(LOGON)));
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(restic.repositoryId).not.toHaveBeenCalled();
    expect(rclone.about).toHaveBeenCalledOnce();
  });

  describe('after a refused login', () => {
    const NOT_REACHABLE = { reachable: false, freeBytes: null, totalBytes: null };
    const START = new Date('2026-12-03T10:00:00.000Z').getTime();
    const deviceAsked = (): number => rclone.about.mock.calls.length + rclone.lsjson.mock.calls.length + restic.repositoryId.mock.calls.length;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(START);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A target whose device has just refused the login once, at a check of the list. */
    async function refusedOnce(): Promise<Target> {
      const target = storedNas();
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, quoting(LOGON)));
      expect(await service.check(target.id)).toEqual(NOT_REACHABLE);
      expect(deviceAsked()).toBe(1);
      return target;
    }

    it('answers a check of the list within the pause as not reachable without asking the device', async () => {
      const target = await refusedOnce();
      vi.setSystemTime(START + NAS_REFUSED_PAUSE_MS - 1);
      expect(await service.check(target.id)).toEqual(NOT_REACHABLE);
      expect(await service.checkShared(target.id)).toEqual(NOT_REACHABLE);
      expect(deviceAsked()).toBe(1);
    });

    it('asks the device at the check of a run within the pause', async () => {
      const target = await refusedOnce();
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, quoting(LOGON)));
      expect(await service.check(target.id, undefined, { limit: 'runCheck' })).toEqual(NOT_REACHABLE);
      expect(rclone.about).toHaveBeenCalledTimes(2);
    });

    it('asks the device again once the pause is over', async () => {
      const target = await refusedOnce();
      vi.setSystemTime(START + NAS_REFUSED_PAUSE_MS);
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
      expect(rclone.about).toHaveBeenCalledTimes(2);
    });

    it('forgets the refusal at the first check whose login gets through', async () => {
      const target = await refusedOnce();
      expect(await service.check(target.id, undefined, { limit: 'runCheck' })).toMatchObject({ reachable: true });
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
      expect(rclone.about).toHaveBeenCalledTimes(3);
    });

    it('is forgotten by forgetRefusal: a check of the list within the pause asks the device again (Etappe 8)', async () => {
      const target = await refusedOnce();
      forgetRefusal(target.id);
      vi.setSystemTime(START + 1);
      expect(await service.check(target.id)).toMatchObject({ reachable: true });
      expect(rclone.about).toHaveBeenCalledTimes(2);
      // A target that was never refused: nothing to forget, nothing thrown.
      expect(() => forgetRefusal('00000000-0000-4000-8000-000000000000')).not.toThrow();
    });

    it('knows nothing of it at another target', async () => {
      await refusedOnce();
      const other = storedNas('Anderes NAS', 'daten', 'b'.repeat(64));
      restic.repositoryId.mockResolvedValueOnce('b'.repeat(64));
      expect(await service.check(other.id)).toMatchObject({ reachable: true });
      expect(rclone.about).toHaveBeenCalledTimes(2);
      expect(rclone.about.mock.calls[1]![0]).toBe(targetSecrets.file(other.id, 'rclone.conf'));
    });
  });

  it('leaves any other failure of the first look to restic, and asks the space again after it', async () => {
    const target = storedNas();
    rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, quoting(REFUSED)));
    expect(await service.check(target.id)).toMatchObject({ reachable: true, freeBytes: 1_200_000_000_000 });
    expect(rclone.about).toHaveBeenCalledTimes(2);
    expect(rclone.about.mock.calls[1]![2]).toEqual({ path: 'backup' });
  });

  it('is not reachable when restic fails or finds another target, with no problem of its own', async () => {
    const target = storedNas();
    restic.repositoryId.mockRejectedValueOnce(new ResticError('restic cat', 'other', 1, quoting(SHARE)));
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    restic.repositoryId.mockResolvedValueOnce('b'.repeat(64));
    expect(await service.check(target.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(lines.join('\n')).not.toContain('nas.fritz.box');
  });

  it('is not reachable with settings that are not those of a NAS', async () => {
    const odd = targets.add({ name: 'Alt', kind: 'nas', repoId: 'c'.repeat(64), settings: { host: 'nas', port: 445, user: 'u', path: 'p', auth: 'password' } });
    expect(await service.check(odd.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
    expect(nasHandler.place(odd)).toBe(odd.location);
  });

  it('shows its place as the Explorer writes it', () => {
    const target = storedNas();
    expect(nasHandler.place({ ...target, settings: { ...target.settings, path: 'Backups/Unraid' } } as Target)).toBe('\\\\nas.fritz.box\\backup\\Backups\\Unraid');
    expect(nasHandler.place(target)).toBe('\\\\nas.fritz.box\\backup\\unraid-backup');
  });

  describe('stageAccess (Etappe 8, „Zugang ändern")', () => {
    const NEW_PASSWORD = 'test-passwort-123 neu #2 = "y"';
    const ctx = (): KindContext => (service as unknown as { ctx: KindContext }).ctx;
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(tmp, 'stage-'));
    });

    it('writes the five lines with the new user in the folder of the call, logs in once with one try, and reaches restic with that file', async () => {
      const target = storedNas();
      const before = targetSecrets.read(target.id, 'rclone.conf');
      rclone.lsjson.mockImplementationOnce(async (conf: string) => {
        remember(conf);
        return [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }] satisfies RemoteEntry[];
      });
      const staged = await nasHandler.stageAccess!(target, { user: 'neuer-benutzer', password: NEW_PASSWORD }, dir, AbortSignal.timeout(5000), ctx());
      const conf = path.join(dir, 'rclone.conf');
      expect(staged.files).toEqual(['rclone.conf']);
      expect(fs.readFileSync(conf, 'utf8')).toBe(FIVE_LINES.replace('user = unraid-app', 'user = neuer-benutzer'));
      expect(rclone.obscure).toHaveBeenCalledWith(NEW_PASSWORD, expect.any(AbortSignal));
      // Exactly one login, with one try, of the folder in the share.
      expect(rclone.lsjson).toHaveBeenCalledOnce();
      expect(rclone.lsjson).toHaveBeenCalledWith(conf, 'backup/unraid-backup', expect.any(AbortSignal), { quick: true });
      expect(rclone.about).not.toHaveBeenCalled();
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(staged.access).toEqual({
        ...nasHandler.access(target, ctx()), env: { ...nasHandler.access(target, ctx()).env, RCLONE_CONFIG: conf },
      });
      // The target's own file is untouched, and restic is the caller's.
      expect(targetSecrets.read(target.id, 'rclone.conf')).toBe(before);
      expect(restic.repositoryId).not.toHaveBeenCalled();
      expect(JSON.stringify(staged)).not.toContain(NEW_PASSWORD);
    });

    it('answers a refused login as nas_logon_refused, a folder without a target as access_other_target, never with the text', async () => {
      const target = storedNas();
      const stage = () => nasHandler.stageAccess!(target, { user: 'u2', password: NEW_PASSWORD }, dir, AbortSignal.timeout(5000), ctx());
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(LOGON)));
      await expect(stage()).rejects.toMatchObject({ name: 'TargetError', code: 'nas_logon_refused' });
      expect(rclone.lsjson).toHaveBeenCalledOnce();
      // Missing, empty, or something else there: no backup of this app.
      for (const entries of [null, [], [{ name: 'Fotos', isDir: true }]] as (RemoteEntry[] | null)[]) {
        rclone.lsjson.mockResolvedValueOnce(entries);
        await expect(stage()).rejects.toMatchObject({ name: 'TargetError', code: 'access_other_target' });
      }
      expect(rclone.mkdir).not.toHaveBeenCalled();
      expect(lines.join('\n')).not.toContain('nas.fritz.box');
    });
  });

  it('writes share and folder, address and user into the emergency file and its page, never the password', async () => {
    const target = storedNas();
    const file = await emergencyFile([target], () => [], '1.0.0', new Date('2026-12-03T10:00:00.000Z'));
    expect(file.targets).toEqual([
      { name: 'NAS', kind: 'nas', repoId: REPO_ID, path: 'backup/unraid-backup', host: 'nas.fritz.box', user: 'unraid-app' },
    ]);
    expect(nasHandler.emergency(target).page).toEqual({ name: 'NAS', kind: 'nas', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', path: 'unraid-backup' });
    expect(JSON.stringify(file)).not.toContain(OBSCURED);
  });
});

// Etappe 10 (Design 1.2 to 1.4, 1.7): a share without login, rclone's user `guest` with no pass line.
describe('a share without login (Etappe 10)', () => {
  const { user: _user, password: _password, ...WITHOUT_LOGIN } = BODY;
  const GUEST_BODY = { ...WITHOUT_LOGIN, guest: true };
  const GUEST_LINES = ['[ziel]', 'type = smb', 'host = nas.fritz.box', 'user = guest', 'port = 445', ''].join('\n');
  const GUEST_SETTINGS = { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'guest', path: 'unraid-backup', guest: true };
  const NOT_REACHABLE = { reachable: false, freeBytes: null, totalBytes: null };

  /** A guest target in the store, as the handler stores one, with its config file of four lines. */
  function storedGuest(): Target {
    const target = targets.add({ name: 'Offenes NAS', kind: 'nas', repoId: REPO_ID, settings: GUEST_SETTINGS });
    targetSecrets.write(target.id, 'rclone.conf', GUEST_LINES);
    return target;
  }

  it('tests the connection without obscuring anything, with the user guest and no pass line', async () => {
    expect(await service.testKind('nas', GUEST_BODY)).toEqual({ ok: true, folder: 'new', freeBytes: 1_200_000_000_000, totalBytes: 4_000_000_000_000 });
    expect(rclone.obscure).not.toHaveBeenCalled();
    const [conf, folder, , options] = rclone.lsjson.mock.calls[0]!;
    expect([folder, options]).toEqual(['backup/unraid-backup', { quick: true }]);
    expect(seenConfigs.get(conf)).toBe(GUEST_LINES);
    expect(tmpFolders()).toEqual([]);
  });

  it('sets up a guest target: no obscure, a config without pass, the settings with user guest and guest: true', async () => {
    const target = await service.addKind('nas', GUEST_BODY);
    expect(rclone.obscure).not.toHaveBeenCalled();
    expect(target.settings).toEqual(GUEST_SETTINGS);
    expect(targets.get(target.id)!.settings).toEqual(GUEST_SETTINGS);
    const conf = targetSecrets.read(target.id, 'rclone.conf')!;
    expect(conf).toBe(GUEST_LINES);
    expect(conf.split('\n').some((line) => line.startsWith('pass'))).toBe(false);
    expect(rclone.mkdir).toHaveBeenCalledOnce();
    expect(restic.init).toHaveBeenCalledOnce();
  });

  it('reads neither the user nor the password of a request with guest: true', async () => {
    const target = await service.addKind('nas', { ...BODY, guest: true });
    expect(await service.testKind('nas', { ...BODY, guest: true })).toMatchObject({ ok: true });
    expect(rclone.obscure).not.toHaveBeenCalled();
    expect(target.settings).toEqual(GUEST_SETTINGS);
    expect(targetSecrets.read(target.id, 'rclone.conf')).toBe(GUEST_LINES);
    for (const seen of seenConfigs.values()) expect(seen).not.toMatch(/^pass/m);
    expect(JSON.stringify(target)).not.toContain(PASSWORD);
    expect(lines.join('\n')).not.toContain(PASSWORD);
  });

  it('stores no key guest for a target with a login', async () => {
    const target = await service.addKind('nas', { ...BODY, guest: false });
    expect(target.settings).toEqual({ host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' });
    expect(Object.hasOwn(targets.get(target.id)!.settings, 'guest')).toBe(false);
    expect(targetSecrets.read(target.id, 'rclone.conf')).toBe(FIVE_LINES);
  });

  it.each([
    [LOGON, 'nas_guest_refused'],
    ['couldn\'t initialize SMB: permission denied', 'nas_guest_not_writable'],
    [SHARE, 'nas_share_missing'],
    [REFUSED, 'nas_unreachable'],
  ] as const)('answers rclone\'s %j at the look of a guest as %s', async (text, code) => {
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(text)));
    expect(await service.testKind('nas', GUEST_BODY)).toEqual({ ok: false, code });
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(text)));
    await expect(service.addKind('nas', GUEST_BODY)).rejects.toMatchObject({ name: 'TargetError', code });
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
  });

  it('answers a guest that may not write as nas_guest_not_writable: rclone at mkdir, restic at the set-up', async () => {
    rclone.mkdir.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, quoting(DENIED)));
    await expect(service.addKind('nas', GUEST_BODY)).rejects.toMatchObject({ name: 'TargetError', code: 'nas_guest_not_writable' });
    restic.init.mockRejectedValueOnce(new ResticError('restic init', 'other', 1, 'rclone: ERROR : Create repo failed to Mkdir: mkdir repo: permission denied'));
    await expect(service.addKind('nas', GUEST_BODY)).rejects.toMatchObject({ name: 'TargetError', code: 'nas_guest_not_writable' });
    restic.init.mockRejectedValueOnce(new ResticError('restic init', 'other', 1, `rclone: ${quoting(LOGON)}`));
    await expect(service.addKind('nas', GUEST_BODY)).rejects.toMatchObject({ name: 'TargetError', code: 'nas_guest_refused' });
    expect(targets.list()).toEqual([]);
    expect(targetSecrets.ids()).toEqual([]);
  });

  it('keeps the codes of a login for a target with a login', async () => {
    rclone.mkdir.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, quoting(DENIED)));
    await expect(service.addKind('nas', BODY)).rejects.toMatchObject({ code: 'nas_not_writable' });
    rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(LOGON)));
    await expect(service.addKind('nas', BODY)).rejects.toMatchObject({ code: 'nas_logon_refused' });
  });

  it('reaches, checks and shows a guest target as any NAS', async () => {
    const target = storedGuest();
    expect(service.access(target)).toMatchObject({ location: 'rclone:ziel:backup/unraid-backup' });
    expect(await service.check(target.id)).toEqual({ reachable: true, freeBytes: 1_200_000_000_000, totalBytes: 4_000_000_000_000 });
    expect(nasHandler.place(target)).toBe('\\\\nas.fritz.box\\backup\\unraid-backup');
  });

  it('writes no user into the emergency file and its page of a guest target, and marks the page guest', async () => {
    const target = storedGuest();
    const file = await emergencyFile([target], () => [], '1.0.0', new Date('2026-12-03T10:00:00.000Z'));
    expect(file.targets).toEqual([{ name: 'Offenes NAS', kind: 'nas', repoId: REPO_ID, path: 'backup/unraid-backup', host: 'nas.fritz.box' }]);
    expect(nasHandler.emergency(target)).toEqual({
      file: { name: 'Offenes NAS', kind: 'nas', repoId: REPO_ID, path: 'backup/unraid-backup', host: 'nas.fritz.box' },
      page: { name: 'Offenes NAS', kind: 'nas', host: 'nas.fritz.box', share: 'backup', path: 'unraid-backup', guest: true },
    });
  });

  it('takes a stored NAS target of today, whose settings have no key guest, as a target with a login', async () => {
    const target = storedNas();
    expect(Object.hasOwn(target.settings, 'guest')).toBe(false);
    expect(await service.check(target.id)).toMatchObject({ reachable: true });
    expect(nasHandler.place(target)).toBe('\\\\nas.fritz.box\\backup\\unraid-backup');
    const { page, file } = nasHandler.emergency(target);
    expect(page).toEqual({ name: 'NAS', kind: 'nas', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', path: 'unraid-backup' });
    expect(file.user).toBe('unraid-app');
    // „Zugang ändern" with a user: the five lines, the password obscured.
    rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
    const dir = fs.mkdtempSync(path.join(tmp, 'stage-'));
    const ctx = (service as unknown as { ctx: KindContext }).ctx;
    await nasHandler.stageAccess!(target, { user: 'unraid-app', password: PASSWORD }, dir, AbortSignal.timeout(5000), ctx);
    expect(fs.readFileSync(path.join(dir, 'rclone.conf'), 'utf8')).toBe(FIVE_LINES);
    expect(rclone.obscure).toHaveBeenCalledOnce();
  });

  describe('stageAccess to a guest', () => {
    const ctx = (): KindContext => (service as unknown as { ctx: KindContext }).ctx;
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(tmp, 'stage-'));
    });

    it('writes the four lines of a guest without obscuring, and logs in once with one try', async () => {
      const target = storedNas();
      rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
      const staged = await nasHandler.stageAccess!(target, { user: 'guest', password: '', guest: true }, dir, AbortSignal.timeout(5000), ctx());
      expect(staged.files).toEqual(['rclone.conf']);
      expect(fs.readFileSync(path.join(dir, 'rclone.conf'), 'utf8')).toBe(GUEST_LINES);
      expect(rclone.obscure).not.toHaveBeenCalled();
      expect(rclone.lsjson).toHaveBeenCalledExactlyOnceWith(path.join(dir, 'rclone.conf'), 'backup/unraid-backup', expect.any(AbortSignal), { quick: true });
    });

    it('answers a guest the device refuses as nas_guest_refused, one that may not enter as nas_guest_not_writable', async () => {
      const target = storedNas();
      const stage = () => nasHandler.stageAccess!(target, { user: 'guest', password: '', guest: true }, dir, AbortSignal.timeout(5000), ctx());
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting(LOGON)));
      await expect(stage()).rejects.toMatchObject({ name: 'TargetError', code: 'nas_guest_refused' });
      rclone.lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, quoting('couldn\'t initialize SMB: permission denied')));
      await expect(stage()).rejects.toMatchObject({ name: 'TargetError', code: 'nas_guest_not_writable' });
    });

    it('takes a guest target back to a login: the five lines, the password obscured', async () => {
      const target = storedGuest();
      rclone.lsjson.mockResolvedValueOnce([{ name: 'config', isDir: false }, { name: 'keys', isDir: true }]);
      await nasHandler.stageAccess!(target, { user: 'unraid-app', password: PASSWORD }, dir, AbortSignal.timeout(5000), ctx());
      expect(fs.readFileSync(path.join(dir, 'rclone.conf'), 'utf8')).toBe(FIVE_LINES);
      expect(rclone.obscure).toHaveBeenCalledExactlyOnceWith(PASSWORD, expect.any(AbortSignal));
    });
  });

  describe('after a refused guest login', () => {
    const START = new Date('2026-12-03T10:00:00.000Z').getTime();
    const deviceAsked = (): number => rclone.about.mock.calls.length + rclone.lsjson.mock.calls.length + restic.repositoryId.mock.calls.length;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(START);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('answers a check of the list within the pause as not reachable without asking the device', async () => {
      const target = storedGuest();
      rclone.about.mockRejectedValueOnce(new RcloneError('rclone about', 'other', 1, quoting(LOGON)));
      expect(await service.check(target.id)).toEqual(NOT_REACHABLE);
      expect(deviceAsked()).toBe(1);
      vi.setSystemTime(START + NAS_REFUSED_PAUSE_MS - 1);
      expect(await service.check(target.id)).toEqual(NOT_REACHABLE);
      expect(deviceAsked()).toBe(1);
    });
  });
});
