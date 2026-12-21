import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writeSkipMarker } from '../fs/paths.ts';
import {
  escapeExclude,
  RESTIC_VERSION,
  ResticClient,
  ResticError,
  type BackupProgress,
  type BackupRequest,
  type RepoAccess,
} from './client.ts';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { leaveExclusiveLock, runResticForTest, testResticBinary, waitForLock } from './test-binary.ts';

const posix = process.platform !== 'win32';

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

function manyFiles(dir: string, count: number): void {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dir, `datei-${i}.txt`), `inhalt ${i}`);
}

const MIB = 1024 * 1024;

/** Bytes of all files below `dir`. */
function folderSize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? folderSize(full) : fs.statSync(full).size;
  }
  return total;
}

/** `mib` files of 1 MiB random data: restic can neither compress nor deduplicate them. */
function randomFiles(dir: string, mib: number): void {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < mib; i++) fs.writeFileSync(path.join(dir, `zufall-${i}.bin`), crypto.randomBytes(MIB));
}

/**
 * Every change that fs.watch reports in `dir` while `action` runs, so a file
 * that appears and disappears again is seen too. Waits a moment for late events.
 */
async function changesIn(dir: string, action: () => Promise<unknown>): Promise<string[]> {
  const changes: string[] = [];
  const watcher = fs.watch(dir, (type, name) => changes.push(`${type} ${name}`));
  watcher.on('error', (err) => changes.push(`error ${err.message}`));
  try {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    watcher.close();
  }
  return changes;
}

/**
 * Windows only: waits until no process with `pid` can be opened. restic for
 * Windows counts a lock as held as long as Go's os.FindProcess, an OpenProcess
 * with STANDARD_RIGHTS_READ | PROCESS_QUERY_INFORMATION | SYNCHRONIZE, succeeds
 * on the lock's PID. After a hard kill that stays true for a while: until Node
 * closes its handle at the end of the event loop turn, and on this PC another
 * program sometimes keeps the ended process open for about a second (seen on
 * 28.11.2026 in 8 of about 250 tries; no running process had that PID then).
 */
async function waitUntilNoProcess(pid: number): Promise<void> {
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -Namespace UbTest -Name Kernel32 -MemberDefinition @"',
    '[DllImport("kernel32.dll")] public static extern System.IntPtr OpenProcess(uint access, bool inherit, uint pid);',
    '[DllImport("kernel32.dll")] public static extern bool CloseHandle(System.IntPtr handle);',
    '"@',
    '$deadline = (Get-Date).AddSeconds(20)',
    'while ((Get-Date) -lt $deadline) {',
    `  $h = [UbTest.Kernel32]::OpenProcess(0x00120400, $false, ${pid})`,
    '  if ($h -eq [System.IntPtr]::Zero) { exit 0 }',
    '  [void][UbTest.Kernel32]::CloseHandle($h)',
    '  Start-Sleep -Milliseconds 50',
    '}',
    'exit 1',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  ps.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const code = await new Promise<number | null>((resolve) => ps.on('close', resolve));
  if (code !== 0) throw new Error(`Prozess ${pid} lässt sich nach 20 s noch öffnen (exit ${code}): ${stderr}`);
}

describe('escapeExclude', () => {
  it('writes star, question mark and opening bracket as character classes', () => {
    const sep = path.sep;
    expect(escapeExclude(`${sep}a${sep}Fotos [alt]*?`)).toBe(`${sep}a${sep}Fotos [[]alt][*][?]`);
    expect(escapeExclude(`${sep}a${sep}50% neu]`)).toBe(`${sep}a${sep}50% neu]`);
  });

  it.runIf(posix)('doubles a backslash outside Windows', () => {
    expect(escapeExclude('/a/alt\\neu')).toBe('/a/alt\\\\neu');
  });

  it.runIf(!posix)('leaves the backslash alone on Windows, where it separates folders', () => {
    expect(escapeExclude('C:\\a\\Fotos [alt]')).toBe('C:\\a\\Fotos [[]alt]');
  });
});

describe('ResticClient', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let cacheDir: string;
  let src: string;
  let docs: string;
  let repo: RepoAccess;
  let wrongFile: string;
  let secondFile: string;
  let client: ResticClient;

  function request(paths: string[], change: Partial<BackupRequest> = {}): BackupRequest {
    return { paths, excludes: [], tags: [], host: 'homeserver', ...change };
  }

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restic-'));
    cacheDir = path.join(tmp, 'cache');
    src = path.join(tmp, 'src');
    docs = path.join(src, 'Dokumente');
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    wrongFile = path.join(tmp, 'falsch');
    fs.writeFileSync(wrongFile, 'falsches-passwort-9\n', { mode: 0o600 });
    secondFile = path.join(tmp, 'zweites');
    fs.writeFileSync(secondFile, 'zweites-passwort-2\n', { mode: 0o600 });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
    client = new ResticClient({ binary, cacheDir });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reports the pinned version', async () => {
    expect(await client.version()).toBe(RESTIC_VERSION);
  });

  it('creates a target and reads its id', async () => {
    const id = await client.init(repo);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(await client.repositoryId(repo)).toBe(id);
  });

  it('tells a missing target from a wrong password', async () => {
    await expect(client.repositoryId(repo)).rejects.toMatchObject({ kind: 'repo_missing', exitCode: 10 });
    await client.init(repo);
    await expect(client.repositoryId({ ...repo, passwordFile: wrongFile })).rejects.toMatchObject({
      kind: 'wrong_password',
      exitCode: 12,
    });
  });

  it('backs up a folder and leaves out the excluded subfolder', async () => {
    writeFiles(docs, { 'a.txt': 'a', 'Steuer/b.txt': 'b', 'Downloads/c.txt': 'c' });
    await client.init(repo);
    const out = await client.backup(repo, {
      paths: [docs],
      excludes: [escapeExclude(path.join(docs, 'Downloads'))],
      tags: ['kind-folder', 'item-1'],
      host: 'homeserver',
    });
    expect(out).toMatchObject({ complete: true, files: 2, unreadable: [] });
    expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isInteger(out.durationSeconds)).toBe(true);
    expect(out.durationSeconds).toBeGreaterThanOrEqual(1);
    const [snap] = await client.snapshots(repo, ['item-1']);
    expect(snap).toMatchObject({ id: out.snapshotId, host: 'homeserver', tags: ['kind-folder', 'item-1'] });
  });

  it('stores almost nothing new on a second run', async () => {
    writeFiles(docs, { 'a.txt': 'a'.repeat(50_000), 'Steuer/b.txt': 'b'.repeat(50_000) });
    await client.init(repo);
    const first = await client.backup(repo, request([docs]));
    const second = await client.backup(repo, request([docs]));
    expect(second.files).toBe(first.files);
    expect(second.newBytes).toBeLessThan(first.newBytes);
  });

  // restic for Windows cannot open a folder whose name ends with a space (it
  // drops the space and finds nothing, also with \\?\; seen on 28.11.2026), so
  // Windows runs that case with the leading space only.
  const names = ['Fotos [alt]', 'Größe', ' Leerzeichen ', '-strich', 'a&b', "it's"].map((n) => (posix ? n : n.trimEnd()));
  it.each(names)(
    'backs up the folder name %j',
    async (name) => {
      const dir = path.join(src, name);
      writeFiles(dir, { 'datei.txt': name });
      await client.init(repo);
      const out = await client.backup(repo, request([dir]));
      expect(out.files).toBe(1);
    },
  );

  it('excludes only the exact subfolder when its name has pattern characters', async () => {
    for (const name of ['Fotos [alt]', 'Fotos a', 'Fotos l', 'Fotos t']) writeFiles(path.join(docs, name), { 'bild.jpg': name });
    await client.init(repo);
    const out = await client.backup(repo, request([docs], { excludes: [escapeExclude(path.join(docs, 'Fotos [alt]'))] }));
    expect(out.files).toBe(3);
  });

  it.runIf(posix)('excludes a subfolder named with star and percent', async () => {
    writeFiles(path.join(docs, '50% *neu*'), { 'a.txt': 'a' });
    writeFiles(path.join(docs, '50% xneux'), { 'b.txt': 'b' });
    await client.init(repo);
    const out = await client.backup(repo, request([docs], { excludes: [escapeExclude(path.join(docs, '50% *neu*'))] }));
    expect(out.files).toBe(1);
  });

  it.runIf(posix)('excludes a subfolder whose name holds a backslash', async () => {
    // Unescaped, restic would read "\n" as a plain "n" and leave out "altneu" instead.
    writeFiles(path.join(docs, 'alt\\neu'), { 'a.txt': 'a' });
    writeFiles(path.join(docs, 'altneu'), { 'b.txt': 'b' });
    await client.init(repo);
    const out = await client.backup(repo, request([docs], { excludes: [escapeExclude(path.join(docs, 'alt\\neu'))] }));
    expect(out.files).toBe(1);
  });

  it('leaves out the content of a folder that carries the marker, without any exclude', async () => {
    writeFiles(docs, { 'a.txt': 'a', 'Steuer/b.txt': 'b', 'ziel/x.bin': 'x', 'ziel/tief/y.bin': 'y' });
    writeSkipMarker(path.join(docs, 'ziel'));
    await client.init(repo);
    const out = await client.backup(repo, request([docs]));
    expect(out.files).toBe(3); // a.txt, b.txt und die Markierungsdatei selbst
  });

  it('opens the target with a second key', async () => {
    const id = await client.init(repo);
    await client.addKey(repo, secondFile);
    await expect(client.repositoryId({ ...repo, passwordFile: secondFile })).resolves.toBe(id);
  });

  it('measures what the target holds', async () => {
    writeFiles(docs, { 'a.txt': 'a'.repeat(10_000) });
    await client.init(repo);
    await client.backup(repo, request([docs]));
    expect(await client.usedBytes(repo)).toBeGreaterThan(0);
  });

  it('reports progress and ends at one', async () => {
    manyFiles(docs, 300);
    await client.init(repo);
    const seen: BackupProgress[] = [];
    const out = await client.backup(repo, request([docs]), (p) => seen.push(p));
    for (const p of seen) {
      if (p.percent !== null) expect(p.percent).toBeGreaterThanOrEqual(0);
      if (p.percent !== null) expect(p.percent).toBeLessThanOrEqual(1);
    }
    expect(seen.at(-1)).toEqual({ percent: 1, filesDone: out.files, bytesDone: out.totalBytes, totalBytes: out.totalBytes });
  });

  it('with countAdded the progress says what really went to the target, and a second run of the same folder adds less', async () => {
    manyFiles(docs, 300);
    await client.init(repo);
    const first: BackupProgress[] = [];
    const out = await client.backup(repo, request([docs], { countAdded: true }), (p) => first.push(p));
    const added = first.at(-1)!.addedBytes!;
    expect(added).toBeGreaterThan(0);
    // What the files read and what went to the target are two numbers: the progress keeps both.
    expect(first.at(-1)).toMatchObject({ percent: 1, bytesDone: out.totalBytes, totalBytes: out.totalBytes });
    const second: BackupProgress[] = [];
    await client.backup(repo, request([docs], { countAdded: true }), (p) => second.push(p));
    expect(second.at(-1)!.addedBytes!).toBeLessThan(added);
    // Asked without it, the progress carries no such number.
    const plain: BackupProgress[] = [];
    await client.backup(repo, request([docs]), (p) => plain.push(p));
    expect(plain.at(-1)).not.toHaveProperty('addedBytes');
  });

  it('lists only the stored states that carry all given tags', async () => {
    writeFiles(docs, { 'a.txt': 'a' });
    await client.init(repo);
    const one = await client.backup(repo, request([docs], { tags: ['kind-folder', 'item-1'] }));
    const two = await client.backup(repo, request([docs], { tags: ['kind-folder', 'item-2'] }));
    const ids = async (tags?: string[]) => (await client.snapshots(repo, tags)).map((s) => s.id);
    expect(await ids(['kind-folder', 'item-2'])).toEqual([two.snapshotId]);
    expect(await ids(['item-1'])).toEqual([one.snapshotId]);
    expect(await ids(['item-1', 'item-2'])).toEqual([]);
    expect(await ids(['kind-folder'])).toEqual([one.snapshotId, two.snapshotId]);
    expect(await ids()).toEqual([one.snapshotId, two.snapshotId]);
  });

  it('does not start when already cancelled', async () => {
    writeFiles(docs, { 'a.txt': 'a' });
    await client.init(repo);
    await expect(client.backup(repo, request([docs]), undefined, AbortSignal.abort())).rejects.toMatchObject({
      kind: 'cancelled',
    });
    expect(await client.snapshots(repo)).toEqual([]);
  });

  it('stops a running backup', async () => {
    // The abort must come while restic still reads files. After a cancel restic
    // stores no state; only a cancel that arrives after the state is stored finds
    // one (exit 130 with a summary), because a limited upload does
    // not stop for it (restic 0.20.0, internal/backend/limiter). restic keeps two
    // packs of 16 MiB open and uploads two at a time, so with 96 MiB of random
    // data at 8 MiB/s reading stalls at about 70 MiB for some three seconds,
    // whatever the machine; the first status line comes after half a second
    // (seen on 28.11.2026: stalled from 1.2 s to 4.2 s). After the cancel the two
    // packs already on their way take at most those three seconds.
    randomFiles(docs, 96);
    await client.init(repo);
    const controller = new AbortController();
    const running = client.backup({ ...repo, limitUploadKib: 8192 }, request([docs]), () => controller.abort(), controller.signal);
    const err = await running.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResticError);
    expect(err).toMatchObject({ kind: 'cancelled' });
    // Outside Windows the client asks restic to stop, and restic reports the
    // documented 130. Windows has no such request; the process is ended.
    if (posix) expect((err as ResticError).exitCode).toBe(130);
    expect(await client.snapshots(repo)).toEqual([]);
  });

  it('stops a real backup that is silent for its limit and leaves the target usable', async () => {
    writeFiles(docs, { 'a.txt': 'a' });
    await client.init(repo);
    await expect(client.backup(repo, request([docs]), undefined, undefined, 1)).rejects.toMatchObject({
      name: 'ResticError',
      kind: 'stalled',
      limitMs: 1,
    });
    // On Windows the PID of the ended process lingers for a moment, and until it
    // is gone restic does not call its lock stale: try again until it does.
    const locks = path.join(repo.location, 'locks');
    const deadline = Date.now() + 20_000;
    for (;;) {
      await client.unlock(repo);
      if (fs.readdirSync(locks).length === 0 || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(fs.readdirSync(locks)).toEqual([]);
    expect(await client.snapshots(repo)).toEqual([]);
  });

  it('removes a stale lock', async () => {
    randomFiles(docs, 4);
    await client.init(repo);
    // Leave a lock behind: start restic directly, held back by --limit-upload,
    // and end it hard as soon as its lock is on disk.
    const child = spawn(binary, ['backup', '--json', `--repo=${repo.location}`, '--limit-upload=256', '--', docs], {
      env: { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: cacheDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.resume();
    child.stderr.resume();
    const closed = new Promise<NodeJS.Signals | null>((resolve) => child.on('close', (_code, sig) => resolve(sig)));
    let signal: NodeJS.Signals | null = null;
    try {
      await waitForLock(path.join(repo.location, 'locks'), 30_000);
    } finally {
      child.kill('SIGKILL');
      signal = await closed;
    }
    expect(signal).toBe('SIGKILL');
    // Outside Windows restic checks the PID with a signal, which fails at once
    // for a reaped process. On Windows wait until restic can see it is gone.
    if (!posix && child.pid !== undefined) await waitUntilNoProcess(child.pid);
    expect(fs.readdirSync(path.join(repo.location, 'locks')).length).toBeGreaterThan(0);
    await client.unlock(repo);
    expect(fs.readdirSync(path.join(repo.location, 'locks'))).toEqual([]);
  });

  it('reads the id without writing to the locks folder', async () => {
    const id = await client.init(repo);
    const locks = path.join(repo.location, 'locks');
    const before = fs.readdirSync(locks);
    const changes = await changesIn(locks, async () => {
      await expect(client.repositoryId(repo)).resolves.toBe(id);
    });
    expect(changes).toEqual([]);
    expect(fs.readdirSync(locks)).toEqual(before);
  });

  it('reads the id while an exclusive lock of a killed process lies in the target', async () => {
    const id = await client.init(repo);
    await leaveExclusiveLock(binary, repo.location, repo.passwordFile, cacheDir);
    const locks = path.join(repo.location, 'locks');
    const before = fs.readdirSync(locks);
    expect(before).toHaveLength(1);
    await expect(client.repositoryId(repo)).resolves.toBe(id);
    expect(fs.readdirSync(locks)).toEqual(before);
  });

  it('does not complain when there is no lock', async () => {
    await client.init(repo);
    await expect(client.unlock(repo)).resolves.toBeUndefined();
  });

  it('says when the program is missing', async () => {
    const none = new ResticClient({ binary: path.join(tmp, 'gibt-es-nicht'), cacheDir });
    await expect(none.version()).rejects.toMatchObject({ kind: 'not_installed', exitCode: null });
  });

  it('says the program is missing also when the run is aborted right after the start', async () => {
    // Nothing may be thrown outside the promise (an abort listener that throws
    // ends the process); a missing program is reported, not hidden by the abort.
    const none = new ResticClient({ binary: path.join(tmp, 'gibt-es-nicht'), cacheDir });
    const controller = new AbortController();
    const running = none.backup(repo, request([docs]), undefined, controller.signal);
    expect(() => controller.abort()).not.toThrow();
    await expect(running).rejects.toMatchObject({ kind: 'not_installed', exitCode: null });
  });

  it('keeps backing up when reporting progress fails, and says so once', async () => {
    // 1 MiB at 256 KiB/s: at least three seconds (restic lets one second's worth
    // through at once), so status lines, every half second, come before the summary.
    randomFiles(docs, 1);
    await client.init(repo);
    const logged: string[] = [];
    const withLog = new ResticClient({ binary, cacheDir, log: (line) => logged.push(line) });
    let calls = 0;
    const out = await withLog.backup({ ...repo, limitUploadKib: 256 }, request([docs]), () => {
      calls++;
      throw new TypeError('Anzeige kaputt');
    });
    expect(out).toMatchObject({ complete: true, files: 1 });
    expect(calls).toBe(1);
    expect(logged).toEqual(['Fortschrittsmeldung fehlgeschlagen: TypeError']);
    expect(await client.snapshots(repo)).toHaveLength(1);
  });

  it('returns the stored state when the last progress report fails', async () => {
    // Empty files: restic knows no total, so only the client's final report has a percent.
    writeFiles(docs, { 'a.txt': '', 'b.txt': '', 'c.txt': '' });
    await client.init(repo);
    const logged: string[] = [];
    const withLog = new ResticClient({ binary, cacheDir, log: (line) => logged.push(line) });
    const seen: BackupProgress[] = [];
    const out = await withLog.backup(repo, request([docs]), (p) => {
      seen.push(p);
      if (p.percent === 1) throw new Error('Anzeige kaputt');
    });
    expect(out).toMatchObject({ complete: true, files: 3 });
    expect(seen.at(-1)).toEqual({ percent: 1, filesDone: 3, bytesDone: 0, totalBytes: 0 });
    expect(seen.filter((p) => p.percent !== null)).toHaveLength(1);
    expect(logged).toEqual(['Fortschrittsmeldung fehlgeschlagen: Error']);
  });

  it('holds the upload back to limitUploadKib', async () => {
    randomFiles(docs, 1);
    await client.init(repo);
    const out = await client.backup({ ...repo, limitUploadKib: 256 }, request([docs]));
    // restic lets one second's worth through at once, so 1 MiB at 256 KiB/s
    // takes at least three seconds; without the limit well under one (reported as 1).
    expect(out.durationSeconds).toBeGreaterThanOrEqual(2);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses limitUploadKib %s', async (limitUploadKib) => {
    await expect(client.init({ ...repo, limitUploadKib })).rejects.toBeInstanceOf(TypeError);
    expect(fs.existsSync(repo.location)).toBe(false);
  });

  it.runIf(posix)('stamps a stored state in the time zone given by TZ', async () => {
    writeFiles(docs, { 'a.txt': 'a' });
    await client.init(repo);
    const before = process.env.TZ;
    process.env.TZ = 'Asia/Kolkata';
    try {
      await client.backup(repo, request([docs]));
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
    const [snap] = await client.snapshots(repo);
    expect(snap?.time).toMatch(/\+05:30$/);
  });

  it('never puts the password into an error', async () => {
    await client.init(repo);
    const err = await client.repositoryId({ ...repo, passwordFile: wrongFile }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResticError);
    const { message, detail } = err as ResticError;
    expect(detail).toContain('wrong password');
    expect(`${message} ${detail}`).not.toContain('falsches-passwort-9');
    expect(`${message} ${detail}`).not.toContain('probe-passwort-1');
  });

  it.runIf(posix && process.getuid?.() !== 0)('reports an unreadable file and still makes the backup', async () => {
    writeFiles(docs, { 'a.txt': 'a', 'gesperrt.txt': 'geheim' });
    const locked = path.join(docs, 'gesperrt.txt');
    fs.chmodSync(locked, 0o000);
    try {
      await client.init(repo);
      const out = await client.backup(repo, request([docs]));
      expect(out.complete).toBe(false);
      expect(out.unreadable).toHaveLength(1);
      expect(out.unreadable[0]).toMatch(/gesperrt\.txt$/);
      expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
      expect((await client.snapshots(repo)).map((s) => s.id)).toEqual([out.snapshotId]);
    } finally {
      fs.chmodSync(locked, 0o600);
    }
  });

  const refused: [string, Partial<BackupRequest>][] = [
    ['no paths', { paths: [] }],
    ['a relative path', { paths: ['Dokumente'] }],
    ['an empty host', { host: '' }],
    ['a host that begins with a dash', { host: '-x' }],
    ['a host with a space', { host: 'home server' }],
    ['a tag with a comma', { tags: ['kind-folder,item-1'] }],
    ['a tag that begins with a dash', { tags: ['--tag'] }],
  ];
  it.each(refused)('refuses %s before starting anything', async (_what, change) => {
    // A missing program shows that nothing was started: starting would fail with not_installed.
    const none = new ResticClient({ binary: path.join(tmp, 'gibt-es-nicht'), cacheDir });
    const err = await none.backup(repo, request([docs], change)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err).not.toBeInstanceOf(ResticError);
  });

  it('refuses a tag filter that restic would read differently', async () => {
    const none = new ResticClient({ binary: path.join(tmp, 'gibt-es-nicht'), cacheDir });
    await expect(none.snapshots(repo, ['kind-folder,item-1'])).rejects.toBeInstanceOf(TypeError);
  });

  describe('forget', () => {
    const one = ['kind-folder', 'item-1'];
    const two = ['kind-folder', 'item-2'];
    const keep = { daily: 1, weekly: 0, monthly: 0 };

    it('keeps the newest state of a day and leaves other entries alone', async () => {
      writeFiles(docs, { 'a.txt': 'a' });
      await client.init(repo);
      await client.backup(repo, request([docs], { tags: one }));
      await client.backup(repo, request([docs], { tags: one }));
      const last = await client.backup(repo, request([docs], { tags: one }));
      await client.backup(repo, request([docs], { tags: two }));
      expect(await client.forget(repo, { tags: one, keep })).toEqual({ removed: 2, kept: 1 });
      expect((await client.snapshots(repo, one)).map((s) => s.id)).toEqual([last.snapshotId]);
      expect(await client.forget(repo, { tags: one, keep })).toEqual({ removed: 0, kept: 1 });
      expect(await client.forget(repo, { tags: ['kind-folder', 'item-9'], keep })).toEqual({ removed: 0, kept: 0 });
      expect(await client.forgetAll(repo, one)).toEqual({ removed: 1, kept: 0 });
      expect(await client.snapshots(repo, two)).toHaveLength(1);
    });

    it('does not free space at the target', async () => {
      randomFiles(docs, 2);
      await client.init(repo);
      await client.backup(repo, request([docs], { tags: one }));
      const before = folderSize(path.join(repo.location, 'data'));
      expect(before).toBeGreaterThan(MIB);
      await client.forgetAll(repo, one);
      expect(await client.snapshots(repo, one)).toEqual([]);
      expect(folderSize(path.join(repo.location, 'data'))).toBe(before);
    });

    it('refuses while the target is locked', async () => {
      writeFiles(docs, { 'a.txt': 'a' });
      await client.init(repo);
      await client.backup(repo, request([docs], { tags: one }));
      await client.backup(repo, request([docs], { tags: one }));
      await leaveExclusiveLock(binary, repo.location, repo.passwordFile, cacheDir);
      await expect(client.forget(repo, { tags: one, keep })).rejects.toMatchObject({ kind: 'locked' });
      await client.unlock(repo, { all: true });
      expect(fs.readdirSync(path.join(repo.location, 'locks'))).toEqual([]);
      expect(await client.forget(repo, { tags: one, keep })).toEqual({ removed: 1, kept: 1 });
    });

    it('works after a plain unlock once the killed process is gone', async () => {
      writeFiles(docs, { 'a.txt': 'a' });
      await client.init(repo);
      await client.backup(repo, request([docs], { tags: one }));
      await client.backup(repo, request([docs], { tags: one }));
      await leaveExclusiveLock(binary, repo.location, repo.passwordFile, cacheDir);
      const locks = path.join(repo.location, 'locks');
      // On Windows the PID of the killed process lingers for a moment, and until
      // it is gone restic does not call the lock stale: try again until it does.
      const deadline = Date.now() + 20_000;
      for (;;) {
        await client.unlock(repo);
        if (fs.readdirSync(locks).length === 0 || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(fs.readdirSync(locks)).toEqual([]);
      expect(await client.forget(repo, { tags: one, keep })).toEqual({ removed: 1, kept: 1 });
    });

    it('says when the target is missing', async () => {
      await expect(client.forget(repo, { tags: one, keep })).rejects.toMatchObject({ kind: 'repo_missing' });
    });

    it('does not start when already cancelled', async () => {
      writeFiles(docs, { 'a.txt': 'a' });
      await client.init(repo);
      await client.backup(repo, request([docs], { tags: one }));
      await expect(client.forgetAll(repo, one, AbortSignal.abort())).rejects.toMatchObject({ kind: 'cancelled' });
      expect(await client.snapshots(repo, one)).toHaveLength(1);
    });
  });

  describe('prune', () => {
    const one = ['kind-folder', 'item-1'];
    const two = ['kind-folder', 'item-2'];

    /** Removes stale locks until none is left; on Windows the PID of a killed restic lingers for a moment. */
    async function unlockUntilFree(target: RepoAccess): Promise<void> {
      const locks = path.join(target.location, 'locks');
      const deadline = Date.now() + 20_000;
      for (;;) {
        await client.unlock(target);
        if (fs.readdirSync(locks).length === 0 || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(fs.readdirSync(locks)).toEqual([]);
    }

    /** Every file below `dir`, as paths relative to it. */
    function filesBelow(dir: string): string[] {
      return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
    }

    it('frees the space of deleted states and says how much', async () => {
      fs.mkdirSync(docs, { recursive: true });
      fs.writeFileSync(path.join(docs, 'gross.bin'), crypto.randomBytes(3_000_000));
      await client.init(repo);
      await client.backup(repo, request([docs], { tags: one }));
      fs.rmSync(path.join(docs, 'gross.bin'));
      fs.writeFileSync(path.join(docs, 'klein.txt'), 'k');
      await client.backup(repo, request([docs], { tags: two }));
      await client.forgetAll(repo, one);
      const before = folderSize(repo.location);
      const { freedBytes } = await client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 });
      expect(freedBytes).toBeGreaterThan(2_900_000);
      expect(folderSize(repo.location)).toBeLessThan(before - 2_900_000);
      expect(await client.snapshots(repo, two)).toHaveLength(1);
      expect(await client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 })).toEqual({ freedBytes: 0 });
    });

    it('leaves the target usable when a clean-up is ended', async () => {
      // The summary line comes before the work, so an abort at the first line of
      // stdout ends restic while it repacks. A small target may be done before
      // the abort arrives; then the attempt is repeated with a fresh target.
      let target: RepoAccess | null = null;
      let before = 0;
      let ended: unknown = null;
      for (let attempt = 1; attempt <= 3 && ended === null; attempt++) {
        target = { location: path.join(tmp, `ziel-${attempt}`), passwordFile: repo.passwordFile };
        const dir = path.join(src, `Versuch-${attempt}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'gross.bin'), crypto.randomBytes(3_000_000));
        fs.writeFileSync(path.join(dir, 'gross2.bin'), crypto.randomBytes(3_000_000));
        await client.init(target);
        await client.backup(target, request([dir], { tags: one }));
        fs.rmSync(path.join(dir, 'gross.bin'));
        fs.truncateSync(path.join(dir, 'gross2.bin'), 1_500_000);
        fs.writeFileSync(path.join(dir, 'klein.txt'), 'k');
        await client.backup(target, request([dir], { tags: two }));
        await client.forgetAll(target, one);
        before = folderSize(target.location);

        const controller = new AbortController();
        const spawnProcess = ((command: string, args: string[], options: object) => {
          const child = spawn(command, args, options);
          child.stdout?.once('data', () => controller.abort());
          return child;
        }) as unknown as typeof spawn;
        const watched = new ResticClient({ binary, cacheDir, spawnProcess });
        // null: restic was done before the abort arrived.
        ended = await watched.prune(target, { maxRepackMiB: 51_200, maxUnusedPercent: 5 }, controller.signal).then(
          () => null,
          (e: unknown) => e,
        );
      }
      if (ended === null || target === null) throw new Error('prune war dreimal vor dem Abbruch fertig');
      expect(ended).toBeInstanceOf(ResticError);
      expect(ended).toMatchObject({ kind: 'cancelled' });
      if (posix) {
        // Outside Windows restic stops on SIGTERM and cleans up after itself.
        expect(fs.readdirSync(path.join(target.location, 'locks'))).toEqual([]);
        expect(filesBelow(path.join(target.location, 'data')).filter((name) => name.includes('-tmp-'))).toEqual([]);
      }
      await unlockUntilFree(target);
      expect(await client.snapshots(target, two)).toHaveLength(1);
      await client.prune(target, { maxRepackMiB: 51_200, maxUnusedPercent: 5 });
      expect(folderSize(target.location)).toBeLessThan(before - 2_900_000);
      expect(await client.prune(target, { maxRepackMiB: 51_200, maxUnusedPercent: 5 })).toEqual({ freedBytes: 0 });
    });

    it('refuses while a lock lies in the target and works after an unlock', async () => {
      randomFiles(docs, 4);
      await client.init(repo);
      // Leave a lock behind as in "removes a stale lock": a backup held back by
      // --limit-upload, ended hard as soon as its lock is on disk.
      const child = spawn(binary, ['backup', '--json', `--repo=${repo.location}`, '--limit-upload=256', '--', docs], {
        env: { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: cacheDir },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.stdout.resume();
      child.stderr.resume();
      const closed = new Promise<NodeJS.Signals | null>((resolve) => child.on('close', (_code, sig) => resolve(sig)));
      try {
        await waitForLock(path.join(repo.location, 'locks'), 30_000);
      } finally {
        child.kill('SIGKILL');
        await closed;
      }
      if (!posix && child.pid !== undefined) await waitUntilNoProcess(child.pid);
      await expect(client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 })).rejects.toMatchObject({ kind: 'locked' });
      await client.unlock(repo);
      expect(fs.readdirSync(path.join(repo.location, 'locks'))).toEqual([]);
      const { freedBytes } = await client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 });
      expect(freedBytes).toBeGreaterThanOrEqual(0);
      fs.renameSync(repo.location, path.join(tmp, 'ziel-umbenannt'));
      await expect(client.prune(repo, { maxRepackMiB: 0, maxUnusedPercent: 5 })).rejects.toMatchObject({ kind: 'repo_missing' });
    });
  });
});

describe('ResticClient over rclone', { timeout: 60_000 }, () => {
  let binary: string;
  let rclone: string;
  let tmp: string;
  let cacheDir: string;
  let docs: string;
  let passwordFile: string;
  let configFile: string;
  let client: ResticClient;

  /** A target over rclone's `local` in `name` below the temp folder. */
  function overRclone(name: string, change: Partial<RepoAccess> = {}): RepoAccess {
    return {
      location: `rclone:ziel:${path.join(tmp, name).replaceAll('\\', '/')}`,
      passwordFile,
      env: { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
      options: [
        `rclone.program=${new RcloneClient({ binary: rclone, cacheDir }).programPath()}`,
        'rclone.args=serve restic --stdio --b2-hard-delete',
        'rclone.connections=4',
      ],
      ...change,
    };
  }

  function request(paths: string[]): BackupRequest {
    return { paths, excludes: [], tags: ['kind-folder', 'item-1'], host: 'homeserver' };
  }

  /** `restic cat config` without the client, in the environment the client would give restic. */
  function chunkerOf(repo: RepoAccess): unknown {
    const args = [
      ...(repo.options ?? []).map((option) => `--option=${option}`),
      'cat', 'config', '--json', '--no-lock', `--repo=${repo.location}`,
    ];
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: cacheDir, ...repo.env,
    };
    const result = runResticForTest(binary, args, env);
    expect(result.status, result.stderr).toBe(0);
    return (JSON.parse(result.stdout) as { chunker_polynomial: unknown }).chunker_polynomial;
  }

  beforeAll(() => {
    binary = testResticBinary();
    rclone = testRcloneBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restic-rclone-'));
    cacheDir = path.join(tmp, 'cache');
    docs = path.join(tmp, 'src', 'Dokumente');
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    configFile = path.join(tmp, 'rclone.conf');
    fs.writeFileSync(configFile, '[ziel]\ntype = local\n', { mode: 0o600 });
    client = new ResticClient({ binary, cacheDir });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('backs up over rclone to a local folder and lists the state', async () => {
    writeFiles(docs, { 'a.txt': 'a', 'b.txt': 'b' });
    const repo = overRclone('ziel');
    const id = await client.init(repo);
    expect(fs.readdirSync(path.join(tmp, 'ziel')).sort()).toEqual(['config', 'data', 'index', 'keys', 'locks', 'snapshots']);
    expect(await client.repositoryId(repo)).toBe(id);
    const out = await client.backup(repo, request([docs]));
    expect(out).toMatchObject({ complete: true, files: 2 });
    const states = await client.snapshots(repo);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ id: out.snapshotId, tags: ['kind-folder', 'item-1'] });
    expect(await client.usedBytes(repo)).toBeGreaterThan(0);
  });

  it('keeps a throttled backup over rclone no faster than its limit', { timeout: 90_000 }, async () => {
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'zufall.bin'), crypto.randomBytes(20_000_000));
    const repo = overRclone('ziel', { limitUploadKib: 976 });
    await client.init(repo);
    const started = performance.now();
    const out = await client.backup(repo, request([docs]));
    const ms = performance.now() - started;
    expect(out).toMatchObject({ complete: true, files: 1 });
    // 976 KiB/s are 999 424 B/s.
    expect(ms).toBeGreaterThanOrEqual(19_011);
  });

  it('inits a second target with the chunker of the first', async () => {
    const first = overRclone('erstes');
    await client.init(first);
    // The new target on a path gets rclone's options from the first, which lies over rclone.
    const second: RepoAccess = { location: path.join(tmp, 'zweites'), passwordFile };
    await client.init(second, undefined, { chunkerFrom: first });
    const polynomial = chunkerOf(first);
    expect(typeof polynomial).toBe('string');
    expect(chunkerOf(second)).toBe(polynomial);
    // Without it, a new target gets a chunker of its own.
    const third: RepoAccess = { location: path.join(tmp, 'drittes'), passwordFile };
    await client.init(third);
    expect(chunkerOf(third)).not.toBe(polynomial);
  });

  describe('with RCLONE_VERSION=1.76.0 in the environment of the app', () => {
    let before: string | undefined;

    beforeEach(() => {
      before = process.env.RCLONE_VERSION;
      process.env.RCLONE_VERSION = '1.76.0';
    });

    afterEach(() => {
      if (before === undefined) delete process.env.RCLONE_VERSION;
      else process.env.RCLONE_VERSION = before;
    });

    it("works with RCLONE_VERSION=1.76.0 in the parent's environment", async () => {
      writeFiles(docs, { 'a.txt': 'a' });
      const repo = overRclone('ziel');
      const result = await (async () => {
        await client.init(repo);
        return client.backup(repo, request([docs]));
      })().catch((e: unknown) => e);
      expect(result instanceof ResticError ? result.detail : '').not.toContain('Invalid value when setting --version');
      expect(result).toMatchObject({ complete: true, files: 1 });
    });
  });
});
