import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testResticBinary } from '../restic/test-binary.ts';
import { ensurePrivateDir, writePrivateFile } from '../store/private-files.ts';
import { RcloneClient, RcloneError, refusedClientName } from './client.ts';
import { parseConfig, REMOTE, renderConfig } from './config.ts';
import { driveFailureKind, findDrive, OneDriveDriveError } from './onedrive-drive.ts';
import { testRcloneBinary } from './test-binary.ts';
import { expiredOneDriveConfig, type FakeMicrosoft, type FakeMicrosoftOptions, startFakeMicrosoft } from './test-microsoft.test-helper.ts';

// The real rclone 1.76.0 (and restic 0.20.0 with its own rclone) against the stand-in for Microsoft on 127.0.0.1:
// where rclone writes a renewed access, which refresh token it presents next, and how it reports a refused sign-in.
// Runs wherever rclone lies, CI and the Windows PC alike. What it cannot show: that the real Microsoft answers like
// the stand-in (acceptance, points 3, 6 and 8).

const HOOK_TIMEOUT = 60_000;

describe('rclone against the stand-in for Microsoft', { timeout: 30_000 }, () => {
  let binary: string;
  let resticBinary: string;
  let tmp: string;
  /** The folder of the target's secrets (0700), with nothing but its rclone.conf. */
  let secrets: string;
  let configFile: string;
  let client: RcloneClient;
  /** What the client hands to its log. */
  let lines: string[];
  let fakes: FakeMicrosoft[];
  /** Every call of a test ends with it at the latest: afterEach aborts and waits, so no rclone outlives a test. */
  let controller: AbortController;
  let pending: Promise<unknown>[];
  let children: ChildProcess[];
  /** Listeners of a test besides the stand-ins, closed in afterEach. */
  let servers: net.Server[];

  beforeAll(() => {
    binary = testRcloneBinary();
    resticBinary = testResticBinary();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-onedrive-'));
    secrets = path.join(tmp, 'secrets');
    ensurePrivateDir(secrets);
    configFile = path.join(secrets, 'rclone.conf');
    lines = [];
    client = new RcloneClient({ binary, cacheDir: path.join(tmp, 'cache'), log: (line) => lines.push(line) });
    fakes = [];
    controller = new AbortController();
    pending = [];
    children = [];
    servers = [];
  });

  afterEach(async () => {
    controller.abort();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.allSettled([
      ...pending,
      ...children.map((child) => (child.exitCode !== null || child.signalCode !== null ? null : new Promise((resolve) => child.once('close', resolve)))),
    ]);
    for (const fake of fakes) await fake.close();
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }, HOOK_TIMEOUT);

  async function microsoft(options?: FakeMicrosoftOptions): Promise<FakeMicrosoft> {
    const fake = await startFakeMicrosoft(options);
    fakes.push(fake);
    return fake;
  }

  /** A call of the client, ended by afterEach at the latest. */
  function track<T>(call: Promise<T>): Promise<T> {
    pending.push(call.catch(() => undefined));
    return call;
  }

  function about(file = configFile): ReturnType<RcloneClient['about']> {
    return track(client.about(file, controller.signal));
  }

  async function failure(call: Promise<unknown>): Promise<RcloneError> {
    const error = await call.then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(RcloneError);
    return error as RcloneError;
  }

  /** The token in the section [ziel] of `file`. */
  function tokenIn(file = configFile): { access_token: string; refresh_token: string; expiry: string } {
    return JSON.parse(parseConfig(fs.readFileSync(file, 'utf8'))[REMOTE]!.token!) as { access_token: string; refresh_token: string; expiry: string };
  }

  /** restic with this environment only, started without waiting synchronously: the stand-in lives in this process. */
  function restic(args: string[], env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(resticBinary, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.push(child);
      let stderr = '';
      child.stdout.resume();
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
  }

  /**
   * A port on 127.0.0.1 that answers nothing: every connection is destroyed at once. It stays taken until afterEach,
   * so no other listener of the test can get it.
   */
  async function deadPort(): Promise<number> {
    const server = net.createServer((socket) => socket.destroy());
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as net.AddressInfo).port;
  }

  it('writes the renewed token into the file it read', async () => {
    const fake = await microsoft();
    writePrivateFile(configFile, expiredOneDriveConfig(fake));
    const before = parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]!;

    expect(await about()).toEqual({ totalBytes: 5_368_709_120, usedBytes: 1_048_576, freeBytes: 5_367_660_544 });

    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R1' });
    expect(new Date(tokenIn().expiry).getTime()).toBeGreaterThan(Date.now());
    const after = parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]!;
    expect({ ...after, token: '' }).toEqual({ ...before, token: '' });
    // rclone renamed its new file into place: nothing of it is left beside the file.
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
    expect(fake.tokenRequests).toEqual([{ grant: 'refresh_token', refreshToken: 'R0', code: null }]);
    // First the renewal, then Graph with the new access: the root of the drive, then the drive with its quota.
    expect(fake.requests).toEqual(['POST /token', 'GET /_api/v2.0/drives/abc123/root', 'GET /_api/v2.0/drives/abc123']);
    expect(lines).toEqual([]);
  });

  it('uses the renewed refresh token at the next call, not the first one', async () => {
    // An access valid for one second is expired for rclone at once: it renews before each request to Graph.
    const fake = await microsoft({ expiresIn: 1 });
    writePrivateFile(configFile, expiredOneDriveConfig(fake));

    await about();
    const firstCall = fake.tokenRequests.length;
    const written = tokenIn();
    await about();

    expect(fake.tokenRequests[1]!.refreshToken).toBe('R1');
    expect(fake.tokenRequests.filter((request) => request.refreshToken === 'R0')).toHaveLength(1);
    // Each renewal presents the refresh token handed out just before it, across both processes.
    expect(fake.tokenRequests.map((request) => request.refreshToken)).toEqual(fake.tokenRequests.map((_, i) => `R${i}`));
    // The second rclone began with what the first one wrote into the file.
    expect(fake.tokenRequests.length).toBeGreaterThan(firstCall);
    expect(fake.tokenRequests[firstCall]!.refreshToken).toBe(written.refresh_token);
    expect(tokenIn().refresh_token).toBe(`R${fake.tokenRequests.length}`);
  });

  it('lets two calls at once renew without losing the access', async () => {
    // Both rclone read the expired access, both renew with R0 at the same time (probe O2, "two").
    const fake = await microsoft({ delayMs: 800 });
    writePrivateFile(configFile, expiredOneDriveConfig(fake));

    const [first, second] = await Promise.all([about(), about()]);
    expect(first.freeBytes).toBe(5_367_660_544);
    expect(second.freeBytes).toBe(5_367_660_544);
    expect(await about()).toMatchObject({ totalBytes: 5_368_709_120 });

    // The file carries one access the service gave out, with the refresh token given out with it.
    const handedOut = fake.tokenRequests.length;
    const { access_token: access, refresh_token: refresh } = tokenIn();
    const number = Number(/^A(\d+)$/.exec(access)?.[1]);
    expect(number).toBeGreaterThanOrEqual(1);
    expect(number).toBeLessThanOrEqual(handedOut);
    expect(refresh).toBe(`R${number}`);
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
  });

  it("lets restic's own rclone write the renewed token into the target's file", async () => {
    const fake = await microsoft();
    writePrivateFile(configFile, expiredOneDriveConfig(fake));
    const passwordFile = path.join(tmp, 'password');
    fs.writeFileSync(passwordFile, 'Backup-Passwort-42', { mode: 0o600 });

    const result = await restic(
      [
        'cat', 'config', `--repo=rclone:${REMOTE}:unraid-backup`,
        `--option=rclone.program=${client.programPath()}`, '--option=rclone.args=serve restic --stdio --b2-hard-delete',
      ],
      {
        PATH: process.env.PATH ?? '', RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache'),
        RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(tmp, 'restic-cache'),
      },
    );

    // 10: there is no target in that folder yet; rclone reached OneDrive with the renewed access.
    expect(result.code, result.stderr).toBe(10);
    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R1' });
    expect(fake.tokenRequests).toEqual([{ grant: 'refresh_token', refreshToken: 'R0', code: null }]);
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
  });

  it('tells a refused sign-in from a refused client, a busy service and no network', async () => {
    // No network itself has a test of its own (below): rclone needs about 50 s for it.
    const cases = [
      ['invalid_grant', 'signin_expired', null],
      ['interaction_required', 'signin_expired', null],
      ['invalid_client', 'other', 'invalid_client'],
      ['unauthorized_client', 'other', 'unauthorized_client'],
      ['temporarily_unavailable', 'other', 'temporarily_unavailable'],
    ] as const;
    for (const [refuse, kind, name] of cases) {
      const fake = await microsoft({ refuse });
      const file = path.join(secrets, `${refuse}.conf`);
      writePrivateFile(file, expiredOneDriveConfig(fake));
      const before = fs.readFileSync(file);
      const error = await failure(about(file));
      expect(error.kind, refuse).toBe(kind);
      expect(error.message).toBe(`rclone about: ${kind} (exit code 1)`);
      expect(refusedClientName(error.detail)).toBe(name);
      // rclone asked for a new access and got none: the file is the same, byte for byte.
      expect(fake.tokenRequests.length, refuse).toBeGreaterThan(0);
      expect(fake.tokenRequests.every((request) => request.refreshToken === 'R0')).toBe(true);
      expect(fs.readFileSync(file).equals(before), refuse).toBe(true);
    }

    // Revoked before it expired (F6): rclone does not renew; Graph refuses the access.
    const revoked = await microsoft({ revoked: true });
    const revokedFile = path.join(secrets, 'revoked.conf');
    writePrivateFile(revokedFile, expiredOneDriveConfig(revoked, { expired: false }));
    const revokedBefore = fs.readFileSync(revokedFile);
    const error = await failure(about(revokedFile));
    expect(error.kind).toBe('signin_expired');
    expect(refusedClientName(error.detail)).toBeNull();
    expect(revoked.tokenRequests).toEqual([]);
    expect(revoked.requests).toEqual(['GET /_api/v2.0/drives/abc123/root']);
    expect(fs.readFileSync(revokedFile).equals(revokedBefore)).toBe(true);
    expect(lines).toEqual([]);
  });

  it('takes no network for an unreachable service, not for a refused sign-in', { timeout: 120_000 }, async () => {
    // No network at the renewal: rclone tries the token 5 times a second apart, and that 10 times (its low-level
    // retries): about 50 s on the Windows PC (02.12.2026), sleeps on every system.
    const port = await deadPort();
    const unreachable = await microsoft();
    const token = JSON.stringify({ access_token: 'A0', token_type: 'Bearer', refresh_token: 'R0', expiry: '2020-01-01T00:00:00Z' });
    writePrivateFile(configFile, renderConfig({
      [REMOTE]: {
        type: 'onedrive', token, driveId: 'abc123', driveType: 'personal',
        endpoints: { ...unreachable.endpoints, tokenUrl: `http://127.0.0.1:${port}/token` },
      },
    }));
    const before = fs.readFileSync(configFile);

    const error = await failure(about());

    expect(error.kind).toBe('other');
    expect(error.message).toBe('rclone about: other (exit code 1)');
    expect(refusedClientName(error.detail)).toBeNull();
    expect(fs.readFileSync(configFile).equals(before)).toBe(true);
    expect(unreachable.requests).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('finds a folder in OneDrive by both forms of its path', async () => {
    const fake = await microsoft({ folders: { 'Unraid-Backup': [] } });
    writePrivateFile(configFile, expiredOneDriveConfig(fake));

    expect(await track(client.lsjson(configFile, 'Unraid-Backup', controller.signal))).toEqual([]);
    expect(await track(client.lsjson(configFile, 'Fehlt', controller.signal))).toBeNull();
    expect(fake.requests.some((request) => request.includes('/root:/') || request.includes('/items/ROOTID:/'))).toBe(true);

    // A folder made by rclone is there for the next call.
    await track(client.mkdir(configFile, 'Unraid-Backup/Neu', controller.signal));
    expect(fake.requests.filter((request) => request.startsWith('POST ') && request.endsWith('/children'))).toHaveLength(1);
    expect(await track(client.lsjson(configFile, 'Unraid-Backup', controller.signal))).toEqual([{ name: 'Neu', isDir: true }]);
  });

  it("finds the one drive of an account with rclone's own questions", async () => {
    const fake = await microsoft();
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));
    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).not.toHaveProperty('drive_id');

    expect(await track(findDrive(client, configFile, controller.signal))).toEqual({ driveId: 'abc123', driveType: 'personal' });

    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).toMatchObject({ drive_id: 'abc123', drive_type: 'personal' });
    expect(fake.requests).toContain('GET /_api/v2.0/me/drives');
    expect(fake.requests).toContain('GET /_api/v2.0/drives/abc123/root');
    // The access stood only in the file; rclone renewed it there.
    expect(tokenIn()).toMatchObject({ access_token: 'A1', refresh_token: 'R1' });
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
    expect(lines).toEqual([]);
    // rclone reaches OneDrive with what the questions wrote.
    expect(await about()).toMatchObject({ totalBytes: 5_368_709_120 });
  });

  it('refuses an account with two drives of its own kind', async () => {
    const fake = await microsoft({
      drives: [{ id: 'abc123', driveType: 'personal', name: 'OneDrive' }, { id: 'def456', driveType: 'personal', name: 'OneDrive' }],
    });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    const error = await track(findDrive(client, configFile, controller.signal)).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OneDriveDriveError);
    expect(error).toMatchObject({
      code: 'onedrive_no_drive', message: 'onedrive_no_drive', seen: { all: 2, own: 2, main: 2, hidden: 0 },
    });
    // It stopped at the first question: no drive was chosen, none stands in the file.
    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).not.toHaveProperty('drive_id');
    expect(fake.requests.filter((request) => /\/drives\/[^/]+\/root$/.test(request))).toEqual([]);
  });

  it('takes the one personal drive beside a document library', async () => {
    // The library first, so that its place in the list cannot decide.
    const fake = await microsoft({
      drives: [{ id: 'lib456', driveType: 'documentLibrary', name: 'Dokumente' }, { id: 'abc123', driveType: 'personal', name: 'OneDrive' }],
    });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    expect(await track(findDrive(client, configFile, controller.signal))).toEqual({ driveId: 'abc123', driveType: 'personal' });

    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).toMatchObject({ drive_id: 'abc123', drive_type: 'personal' });
    expect(fake.requests).toContain('GET /_api/v2.0/drives/abc123/root');
    expect(fake.requests).not.toContain('GET /_api/v2.0/drives/lib456/root');
  });

  it("takes the drive called OneDrive of a private account beside Microsoft's two hidden stores", async () => {
    // What Microsoft lists for a private account today: two stores of its own the person never sees, of the same
    // kind as the real drive, and before it in the list.
    const fake = await microsoft({
      drives: [
        { id: 'bund789', driveType: 'personal', name: 'Bundles_b896e2bb7ca3447691823a44c4ad6ad7' },
        { id: 'odc456', driveType: 'personal', name: 'ODCMetadataArchive' },
        { id: 'abc123', driveType: 'personal', name: 'OneDrive' },
      ],
    });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    expect(await track(findDrive(client, configFile, controller.signal))).toEqual({ driveId: 'abc123', driveType: 'personal' });

    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).toMatchObject({ drive_id: 'abc123', drive_type: 'personal' });
    expect(fake.requests).toContain('GET /_api/v2.0/drives/abc123/root');
    expect(fake.requests).not.toContain('GET /_api/v2.0/drives/bund789/root');
    expect(fake.requests).not.toContain('GET /_api/v2.0/drives/odc456/root');
    expect(lines).toEqual([]);
  });

  it("takes the one drive that is none of Microsoft's hidden stores when none is called OneDrive", async () => {
    const fake = await microsoft({
      drives: [
        { id: 'pcl321', driveType: 'personal', name: 'PersonalCacheLibrary' },
        { id: 'abc123', driveType: 'personal', name: 'Dateien' },
        { id: 'bund789', driveType: 'personal', name: 'Bundles_b896e2bb7ca3447691823a44c4ad6ad7' },
      ],
    });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    expect(await track(findDrive(client, configFile, controller.signal))).toEqual({ driveId: 'abc123', driveType: 'personal' });
    expect(fake.requests).not.toContain('GET /_api/v2.0/drives/pcl321/root');
    expect(fake.requests).not.toContain('GET /_api/v2.0/drives/bund789/root');
  });

  it('refuses an account with two drives of its own kind that are no hidden stores and not called OneDrive', async () => {
    const fake = await microsoft({
      drives: [
        { id: 'abc123', driveType: 'business', name: 'Dateien' },
        { id: 'def456', driveType: 'business', name: 'Archiv' },
        { id: 'odc456', driveType: 'business', name: 'ODCMetadataArchive' },
      ],
    });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    const error = await track(findDrive(client, configFile, controller.signal)).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OneDriveDriveError);
    // Numbers for the log line, and no name.
    expect(error).toMatchObject({ seen: { all: 3, own: 3, main: 0, hidden: 1 } });
    expect(driveFailureKind(error as OneDriveDriveError)).toBe('onedrive_no_drive (drives 3, own 3, onedrive 0, hidden 1)');
    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).not.toHaveProperty('drive_id');
    expect(fake.requests.filter((request) => /\/drives\/[^/]+\/root$/.test(request))).toEqual([]);
  });

  it('refuses an account without a drive', async () => {
    // A business account without a OneDrive: rclone answers {"State":"choose_type","Option":null,"Error":"No drives found"}.
    const fake = await microsoft({ drives: [] });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    const error = await track(findDrive(client, configFile, controller.signal)).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OneDriveDriveError);
    expect(error).toMatchObject({ code: 'onedrive_no_drive', seen: null });
    expect(driveFailureKind(error as OneDriveDriveError)).toBe('onedrive_no_drive');
    expect(fake.requests).toContain('GET /_api/v2.0/me/drives');
    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).not.toHaveProperty('drive_id');
  });

  it('refuses a drive whose id the app cannot hand to rclone', async () => {
    const fake = await microsoft({ drives: [{ id: 'abc#123', driveType: 'personal', name: 'OneDrive' }] });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    const error = await track(findDrive(client, configFile, controller.signal)).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OneDriveDriveError);
    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).not.toHaveProperty('drive_id');
  });

  it("stops at an error in rclone's questions, without rclone's words", async () => {
    // rclone puts a refused renewal into the answer's Error (with exit code 0), not into its exit code.
    const fake = await microsoft({ refuse: 'invalid_grant' });
    writePrivateFile(configFile, expiredOneDriveConfig(fake, { drive: null }));

    const error = await track(findDrive(client, configFile, controller.signal)).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RcloneError);
    expect(error).toMatchObject({ kind: 'other', exitCode: 0, detail: '', message: 'rclone config: other (exit code 0)' });
    expect(parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]).not.toHaveProperty('drive_id');
  });

  it.skipIf(process.platform === 'win32')('keeps the mode 0600 of the config file after a renewal (Linux)', async () => {
    const fake = await microsoft();
    writePrivateFile(configFile, expiredOneDriveConfig(fake));
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);

    await about();

    expect(tokenIn().refresh_token).toBe('R1');
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(secrets).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(secrets)).toEqual(['rclone.conf']);
  });
});
