import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunDetail } from '../../server/src/api-types.ts';
import type { RcloneClient } from '../../server/src/rclone/client.ts';
import {
  ResticError, RestoreVerifyError, type DumpCall, type RepoAccess, type RestoreOutcome, type SnapshotInfo,
} from '../../server/src/restic/client.ts';
import { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { runResticForTest, testResticBinary } from '../../server/src/restic/test-binary.ts';
import { RESTORE_PATHS_MAX } from '../../server/src/restore/caps.ts';
import { newFolderName } from '../../server/src/restore/paths.ts';
import { tarCorrupt, tarOf } from '../../server/src/restore/tar-tools.test-helper.ts';
import { zipEntries, type ZipEntryInfo } from '../../server/src/restore/zip-tools.test-helper.ts';
import { includeChars } from './case-names.ts';
import { INCLUDE_CHARS_MAX_WIN32, PROGRAM_CHECK_FRESH_MS } from './caps.ts';
import { ProgramCore } from './core.ts';
import { ProgramEvents } from './events.ts';
import { startProgramServer, type ProgramServer } from './server.ts';
import { SessionDir } from './session-dir.ts';
import { textsFor } from './texts.ts';

// The program's own lines in German: no test depends on the language of the machine.
const texts = textsFor('de');

// The program's routes for reading and restoring, through its real server: with the real restic 0.20.0 on a target in
// a folder of this PC, and with a stand-in for restic where a test needs a restic that waits, fails or sees another
// target. Every test ends with the target exactly as it was (each file's hash and time).

const PASSWORD = 'backup-passwort-1';
const OTHER_REPO_ID = 'e'.repeat(64);
const KNOWN_HOST = '[box.example]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';
const GATE = { drainMs: 200, waitMs: 300, abortWaitMs: 200 };

let binary: string;
/** Made once: the sources, the target and its states. */
let template: string;
let targetDir: string;
let repoId: string;
let fotos: string;
/** The states of each folder as restic lists them, newest first. */
let made: Record<'f1' | 'f2', { ids: string[]; path: string }>;
let targetBefore: Record<string, string>;

/** Per test. */
let work: string;
let programs: Program[];

/** Each file below `dir` (relative path with /) with its hash, size and time of change; folders with their names. */
function fingerprint(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      found[rel] = 'dir';
      continue;
    }
    const stat = fs.statSync(full);
    found[rel] = `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.size} ${stat.mtimeMs}`;
  }
  return found;
}

/** Each file below `dir` with its content (base64); folders with their names. */
function contents(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, full).split(path.sep).join('/');
    found[rel] = entry.isDirectory() ? 'dir' : fs.readFileSync(full).toString('base64');
  }
  return found;
}

function restic(args: string[]): string {
  const env = {
    PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: path.join(template, 'passwort'), RESTIC_CACHE_DIR: path.join(template, 'cache'),
  };
  const result = runResticForTest(binary, [...args, `--repo=${targetDir}`], env);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function backup(source: string, tags: string[], host: string): void {
  restic(['backup', '--json', `--host=${host}`, ...tags.map((tag) => `--tag=${tag}`), source]);
}

beforeAll(() => {
  binary = testResticBinary();
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-routes-'));
  fs.writeFileSync(path.join(template, 'passwort'), PASSWORD);
  targetDir = path.join(template, 'Ziel');
  fotos = path.join(template, 'quelle 1', 'Fotos');
  fs.mkdirSync(path.join(fotos, 'Urlaub'), { recursive: true });
  fs.mkdirSync(path.join(fotos, 'Vertr\u00e4ge'));
  fs.writeFileSync(path.join(fotos, 'a.txt'), 'erste Fassung');
  fs.writeFileSync(path.join(fotos, 'Urlaub', 'strand.jpg'), Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  fs.writeFileSync(path.join(fotos, 'Urlaub', 'Meer und Sand.txt'), 'Meer');
  fs.writeFileSync(path.join(fotos, 'Vertr\u00e4ge', 'miete.pdf'), '%PDF-1.4 miete');
  const otherFotos = path.join(template, 'quelle 2', 'Fotos');
  fs.mkdirSync(otherFotos, { recursive: true });
  fs.writeFileSync(path.join(otherFotos, 'b.txt'), 'anderes Fotos');
  const documents = path.join(template, 'quelle 1', 'Dokumente');
  fs.mkdirSync(documents);
  fs.writeFileSync(path.join(documents, 'd.txt'), 'ohne Kennzeichen');

  restic(['init', '--json']);
  backup(fotos, ['kind-folder', 'item-f1'], 'rechner-a');
  fs.writeFileSync(path.join(fotos, 'a.txt'), 'zweite Fassung');
  // Another computer wrote the newest state (F17: the program shows the states of every computer).
  backup(fotos, ['kind-folder', 'item-f1'], 'rechner-b');
  backup(otherFotos, ['kind-folder', 'item-f2'], 'rechner-a');
  // A state without the marks of the app: not shown.
  backup(documents, ['anderes'], 'rechner-a');
  repoId = (JSON.parse(restic(['cat', 'config', '--json', '--no-lock'])) as { id: string }).id;
  const states = (JSON.parse(restic(['snapshots', '--json', '--no-lock'])) as { id: string; time: string; tags: string[]; paths: string[] }[])
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const of = (itemId: string): { ids: string[]; path: string } => {
    const own = states.filter((state) => state.tags.includes(`item-${itemId}`));
    return { ids: own.map((state) => state.id), path: own[0]!.paths[0]! };
  };
  made = { f1: of('f1'), f2: of('f2') };
  expect(made.f1.ids).toHaveLength(2);
  expect(made.f2.ids).toHaveLength(1);
  targetBefore = fingerprint(targetDir);
}, 60_000);

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-routes-work-'));
  programs = [];
});

afterEach(async () => {
  try {
    // Each program on its own: one that fails to close leaves the others to be closed.
    for (const program of programs) {
      try {
        await program.core.stop();
      } finally {
        try {
          await program.server.close();
        } finally {
          program.session.removeSync();
        }
      }
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    // The program never writes into a target.
    expect(fingerprint(targetDir)).toEqual(targetBefore);
  }
}, 60_000);

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer; complete: boolean }

function json(answer: Answer): unknown {
  return JSON.parse(answer.body.toString('utf8'));
}

/** A request to 127.0.0.1:<port>; resolves when the answer has ended or broke off (complete false). */
function send(port: number, method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, method, path: url, headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', () => {});
        response.on('close', () => resolve({
          status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks), complete: response.complete,
        }));
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(JSON.stringify(body));
    request.end();
  });
}

interface Program {
  core: ProgramCore;
  server: ProgramServer;
  session: SessionDir;
  lines: string[];
  cookie: string;
  get(url: string): Promise<Answer>;
  post(url: string, body?: unknown): Promise<Answer>;
}

function realRestic(): ReadOnlyRestic {
  return new ReadOnlyRestic({ binary, cacheDir: path.join(work, 'cache', 'restic') });
}

/** As main.ts starts it, with the gate's times small (F32); rclone as a stand-in that serves any SFTP target. */
async function startProgram(
  opts: {
    restic?: ReadOnlyRestic; platform?: NodeJS.Platform; gate?: typeof GATE;
    metaPrefixes?: { container: string; vm: string }; statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }>;
    /** The clock of the core, for a test that lets the read that opened the destination grow old. */
    now?: () => number;
  } = {},
): Promise<Program> {
  const sessionBase = fs.mkdtempSync(path.join(work, 'sitzung-'));
  const session = SessionDir.create(sessionBase, process.pid);
  const webDir = fs.mkdtempSync(path.join(work, 'seite-'));
  fs.writeFileSync(path.join(webDir, 'program.html'), '<!doctype html><title>Programm</title>');
  const lines: string[] = [];
  const rclone = { obscure: async () => 'verschleiert', lsjson: async () => [] };
  const core = new ProgramCore({
    restic: opts.restic ?? realRestic(), rclone: rclone as unknown as RcloneClient, session, cacheDir: path.join(work, 'cache'),
    version: '1.2.3', log: (line) => lines.push(line), events: new ProgramEvents(), gate: opts.gate ?? GATE,
    ...(opts.platform === undefined ? {} : { platform: opts.platform }),
    ...(opts.metaPrefixes === undefined ? {} : { metaPrefixes: opts.metaPrefixes }),
    ...(opts.statfs === undefined ? {} : { statfs: opts.statfs }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  const key = randomBytes(32).toString('base64url');
  const server = await startProgramServer(core, { key, webDir, log: (line) => lines.push(line), onQuit: () => {}, onConnected: () => {} });
  const login = await send(server.port, 'GET', `/?k=${key}`, {});
  expect(login.status).toBe(303);
  const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
  const program: Program = {
    core, server, session, lines, cookie,
    get: (url) => send(server.port, 'GET', url, { cookie }),
    post: (url, body) => send(server.port, 'POST', url, { cookie, 'x-ub-request': '1', 'content-type': 'application/json' }, body ?? {}),
  };
  programs.push(program);
  return program;
}

/** Opens the target in the folder (by default the one of the template) and returns its id. */
async function openFolder(program: Program, dir = targetDir): Promise<string> {
  const answer = await program.post('/api/program/open', { kind: 'folder', name: null, path: dir, secret: PASSWORD, repoId: null });
  expect(answer.status, answer.body.toString()).toBe(200);
  return (json(answer) as { targetId: string }).targetId;
}

/** Opens a target over SFTP: with the host key of the emergency file, rclone and restic as stand-ins. */
async function openSftp(program: Program): Promise<string> {
  const answer = await program.post('/api/program/open', {
    kind: 'sftp', name: 'SFTP', host: 'box.example', port: 23, user: 'u1', path: '/backup', password: 'unterkonto', secret: PASSWORD,
    knownHosts: [KNOWN_HOST], repoId: null,
  });
  expect(answer.status, answer.body.toString()).toBe(200);
  return (json(answer) as { targetId: string }).targetId;
}

function folderUrl(targetId: string, itemId = 'f1'): string {
  return `/api/restore/targets/${targetId}/folders/${itemId}`;
}

function stateUrl(targetId: string, stateId = made.f1.ids[0]!, itemId = 'f1'): string {
  return `${folderUrl(targetId, itemId)}/states/${stateId}`;
}

/** The run once it has ended. */
async function runEnd(program: Program, runId: string): Promise<RunDetail> {
  for (let i = 0; i < 1000; i++) {
    const answer = await program.get(`/api/runs/${runId}`);
    expect(answer.status).toBe(200);
    const run = json(answer) as RunDetail;
    if (run.result !== null) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the restore did not end');
}

/** A place on the PC for restores. */
function parentFolder(name = 'Zur\u00fcckgeholt'): string {
  const dir = path.join(work, name);
  fs.mkdirSync(dir);
  return dir;
}

/** Released by hand: a promise and the function that resolves it. */
function gate(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

type Over = Partial<Record<keyof ReadOnlyRestic, unknown>>;

/** The real restic with some of its calls replaced. */
function resticWith(over: Over): ReadOnlyRestic {
  const real = realRestic();
  const methods = ['version', 'repositoryId', 'listStates', 'listDir', 'walkTree', 'walkState', 'restore', 'dump', 'dumpZip', 'dumpTar'] as const;
  const wrapped: Record<string, unknown> = {};
  for (const name of methods) wrapped[name] = over[name] ?? ((...args: unknown[]) => (real[name] as (...a: unknown[]) => unknown).apply(real, args));
  return wrapped as unknown as ReadOnlyRestic;
}

const STAND_IN_STATE: SnapshotInfo = {
  id: 'd'.repeat(64), time: '2026-11-30T09:15:00.000Z', tags: ['kind-folder', 'item-f1'], paths: ['/srv/Fotos'], host: 'rechner-a',
  summary: null,
};

/** restic as a stand-in for a target that is not a folder of this PC: one state, one file. */
function standInRestic(over: Over = {}): ReadOnlyRestic {
  return {
    version: async () => '0.20.0',
    repositoryId: async () => 'f'.repeat(64),
    listStates: async () => [STAND_IN_STATE],
    listDir: async () => ({ found: true, entries: [{ name: 'a.txt', type: 'file', size: 1, mtime: null }], truncated: false }),
    walkTree: async () => ({ stopped: false }),
    restore: async (): Promise<RestoreOutcome> => ({ restored: 0, kept: 0, bytes: 0, failed: [], failedCount: 0 }),
    dump: () => {
      const stream = new PassThrough();
      stream.end('a');
      return { stream, done: Promise.resolve() };
    },
    dumpZip: () => {
      throw new Error('not used');
    },
    ...over,
  } as unknown as ReadOnlyRestic;
}

/** A restore that waits until `release` is opened, then writes one file; ends as restic does when it is aborted. */
function waitingRestore(release: Promise<void>): unknown {
  return async (
    _repo: RepoAccess, _id: string, _root: string, _includes: string[], into: string, _overwrite: string, _opts: unknown, signal: AbortSignal,
  ): Promise<RestoreOutcome> => {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
      void release.then(resolve);
    });
    fs.writeFileSync(path.join(into, 'a.txt'), 'a');
    return { restored: 1, kept: 0, bytes: 1, failed: [], failedCount: 0 };
  };
}

/** A download that sends its first bytes and then waits until `release` is opened; ends as restic does when it is aborted. */
function waitingDump(release: Promise<void>): unknown {
  return (_repo: RepoAccess, _id: string, _path: string, _silenceMs: number, signal: AbortSignal): DumpCall => {
    const stream = new PassThrough();
    stream.write('erste Bytes');
    const done = new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => {
        stream.destroy();
        reject(new ResticError('dump', 'cancelled', null, ''));
      }, { once: true });
      void release.then(() => {
        stream.end();
        resolve();
      });
    });
    return { stream, done };
  };
}

/** A GET whose answer stays open: resolves once its head is there. */
function openDownload(program: Program, url: string): Promise<{ status: number; finished: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: program.server.port, method: 'GET', path: url, headers: { host: `127.0.0.1:${program.server.port}`, cookie: program.cookie }, agent: false },
      (response) => {
        response.resume();
        response.on('error', () => {});
        const finished = new Promise<void>((done) => response.on('close', () => done()));
        resolve({ status: response.statusCode ?? 0, finished });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('the routes of reading and restoring in the program', () => {
  it('lists folders, states, entries and a search as the app answers them', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);

    const folders = await program.get('/api/restore/folders');
    expect(folders.status).toBe(200);
    const target = { id: targetId, name: 'Ziel', kind: 'local', ticked: true };
    expect(json(folders)).toEqual([
      { itemId: 'f1', name: 'Fotos', path: made.f1.path, enabled: false, targets: [target] },
      { itemId: 'f2', name: 'Fotos', path: made.f2.path, enabled: false, targets: [target] },
    ]);

    const states = await program.get(`${folderUrl(targetId)}/states`);
    expect(states.status).toBe(200);
    const shown = (json(states) as { states: Record<string, unknown>[] }).states;
    expect(shown.map((state) => state.id)).toEqual(made.f1.ids);
    expect(shown.map((state) => [state.newest, state.leavesSoon])).toEqual([[true, false], [false, false]]);
    expect(Object.keys(shown[0]!).sort()).toEqual(['addedBytes', 'files', 'id', 'leavesSoon', 'newest', 'sizeBytes', 'time']);

    const top = await program.get(`${stateUrl(targetId)}/entries?path=%2F`);
    expect(top.status).toBe(200);
    const listing = json(top) as { path: string; entries: { name: string; type: string; size: number | null }[]; total: number; truncated: boolean };
    expect([listing.path, listing.total, listing.truncated]).toEqual(['/', 3, false]);
    expect(listing.entries.map((entry) => [entry.name, entry.type])).toEqual([['Urlaub', 'dir'], ['Vertr\u00e4ge', 'dir'], ['a.txt', 'file']]);
    const holiday = json(await program.get(`${stateUrl(targetId)}/entries?path=%2FUrlaub`)) as typeof listing;
    expect(holiday.entries.map((entry) => [entry.name, entry.size])).toEqual([['Meer und Sand.txt', 4], ['strand.jpg', 256]]);
    // The older state still has the first version.
    const older = json(await program.get(`${stateUrl(targetId, made.f1.ids[1])}/entries?path=%2F`)) as typeof listing;
    expect(older.entries.find((entry) => entry.name === 'a.txt')?.size).toBe('erste Fassung'.length);

    const search = await program.get(`${stateUrl(targetId)}/search?q=strand`);
    expect(search.status).toBe(200);
    expect(json(search)).toMatchObject({ matches: [{ path: '/Urlaub/strand.jpg', type: 'file', size: 256 }], truncated: false });
    expect(json(await program.get(`${stateUrl(targetId)}/search?q=st`))).toEqual({ error: { code: 'search_too_short' } });
    expect(json(await program.get(`${stateUrl(targetId)}/entries?path=a`))).toEqual({ error: { code: 'invalid_input', field: 'path' } });
    expect(json(await program.get(`${stateUrl(targetId)}/entries?path=%2Ffehlt`))).toEqual({ error: { code: 'state_path_not_found' } });
  }, 60_000);

  it('browses the PC and downloads a file, a folder and the whole folder as a ZIP', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);

    const top = json(await program.get('/api/program/browse')) as { root: string; path: string; parent: null; entries: { path: string }[] };
    expect([top.root, top.path, top.parent]).toEqual(['pc', '', null]);
    expect(top.entries[0]!.path).toBe(os.homedir());
    fs.mkdirSync(path.join(work, 'Meine Bilder 2024'));
    const inside = await program.get(`/api/program/browse?path=${encodeURIComponent(work)}`);
    expect(inside.status).toBe(200);
    expect((json(inside) as { entries: { name: string }[] }).entries.map((entry) => entry.name)).toContain('Meine Bilder 2024');
    expect(json(await program.get('/api/program/browse?path=relativ'))).toEqual({ error: { code: 'path_not_allowed' } });
    expect((await program.get(`/api/program/browse?path=${encodeURIComponent(path.join(work, 'fehlt'))}`)).status).toBe(404);

    const file = await program.get(`${stateUrl(targetId)}/download?path=%2Fa.txt`);
    expect([file.status, file.complete, file.body.toString('utf8')]).toEqual([200, true, 'zweite Fassung']);
    expect(file.headers['content-type']).toBe('application/octet-stream');
    expect(file.headers['content-disposition']).toContain('filename="a.txt"');
    const folder = await program.get(`${stateUrl(targetId)}/download?path=%2FUrlaub`);
    expect([folder.status, folder.headers['content-type']]).toEqual([200, 'application/zip']);
    expect(folder.headers['content-disposition']).toContain('filename="Urlaub.zip"');
    expect(folder.body.subarray(0, 4).toString('latin1')).toBe('PK\u0003\u0004');
    expect(folder.body.includes(Buffer.from('Urlaub/strand.jpg'))).toBe(true);
    // The whole folder, named after the folder.
    const whole = await program.get(`${stateUrl(targetId)}/download?path=%2F`);
    expect([whole.status, whole.headers['content-disposition']?.includes('filename="Fotos.zip"')]).toEqual([200, true]);
    expect(whole.body.includes(Buffer.from('Fotos/a.txt'))).toBe(true);
    // A download leaves no run behind.
    expect(json(await program.get('/api/program/state'))).toMatchObject({ restoring: null });
  }, 60_000);

  it('downloads a folder as a ZIP with Windows names only when it runs on Windows', async () => {
    const zips: Partial<Record<NodeJS.Platform, ZipEntryInfo[]>> = {};
    for (const platform of ['win32', 'linux'] as const) {
      const program = await startProgram({ platform });
      const targetId = await openFolder(program);
      const answer = await program.get(`${stateUrl(targetId)}/download?path=%2FUrlaub`);
      expect([answer.status, answer.complete, answer.headers['content-type']], platform).toEqual([200, true, 'application/zip']);
      zips[platform] = zipEntries(answer.body);
    }
    const windows = zips.win32!;
    const restics = zips.linux!;
    // The same names (none needs a change, so no list) and the same contents.
    expect(windows.map((entry) => entry.name)).toEqual(['Urlaub/Meer und Sand.txt', 'Urlaub/strand.jpg']);
    expect(restics.map((entry) => entry.name)).toEqual(['Urlaub/Meer und Sand.txt', 'Urlaub/strand.jpg']);
    expect(windows.map((entry) => entry.content.toString('base64'))).toEqual(restics.map((entry) => entry.content.toString('base64')));
    // The program's own ZIP writes a small file with its sizes in the local header; restic's ZIP every file with a
    // data descriptor (bit 3, Z1).
    expect(windows.map((entry) => entry.flags & 0x8)).toEqual([0, 0]);
    expect(restics.map((entry) => entry.flags & 0x8)).toEqual([0x8, 0x8]);
  }, 60_000);

  it('shows two folders of the same name apart', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);
    const folders = json(await program.get('/api/restore/folders')) as { itemId: string; name: string; path: string }[];
    expect(folders.map((folder) => folder.name)).toEqual(['Fotos', 'Fotos']);
    expect(folders[0]!.path).not.toBe(folders[1]!.path);
    const second = json(await program.get(`${folderUrl(targetId, 'f2')}/states`)) as { states: { id: string }[] };
    expect(second.states.map((state) => state.id)).toEqual(made.f2.ids);
  }, 60_000);

  it('reads the states of a chosen folder from the list of all states, without asking restic again', async () => {
    const real = realRestic();
    const asked: string[][] = [];
    const program = await startProgram({
      restic: resticWith({
        listStates: (repo: RepoAccess, tags: string[], signal?: AbortSignal) => {
          asked.push(tags);
          return real.listStates(repo, tags, signal);
        },
      }),
    });
    const targetId = await openFolder(program);
    expect((await program.get('/api/restore/folders')).status).toBe(200);
    expect(asked).toEqual([[]]);
    for (const [itemId, ids] of [['f1', made.f1.ids], ['f2', made.f2.ids]] as const) {
      const answer = json(await program.get(`${folderUrl(targetId, itemId)}/states`)) as { states: { id: string }[] };
      expect(answer.states.map((state) => state.id), itemId).toEqual(ids);
    }
    expect(asked).toEqual([[]]);
  }, 60_000);

  it('answers not_found for removed folders, the preview and deleting', async () => {
    const program = await startProgram();
    // Nothing open yet.
    expect([(await program.get('/api/restore/folders')).status, json(await program.get('/api/restore/folders'))])
      .toEqual([409, { error: { code: 'program_not_open' } }]);
    const targetId = await openFolder(program);
    const notFound = { error: { code: 'not_found' } };
    for (const answer of [
      await program.get(`/api/restore/targets/${targetId}/former`),
      await program.post(`${stateUrl(targetId)}/preview`, { paths: [] }),
      await program.post(`${folderUrl(targetId)}/states/check-delete`, { stateIds: [made.f1.ids[0]] }),
      await program.post(`${folderUrl(targetId)}/states/delete`, { stateIds: [made.f1.ids[0]], emptyConfirmed: false, name: 'Fotos', password: 'x' }),
      // A folder without a state in the target, and another target than the open one.
      await program.get(`${folderUrl(targetId, 'f9')}/states`),
      await program.get(`${folderUrl('0123456789abcdef')}/states`),
      await program.get(`/api/runs/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`),
      await program.post(`/api/runs/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}/cancel`),
    ]) {
      expect([answer.status, json(answer)]).toEqual([404, notFound]);
    }
    expect(json(await program.get(`${stateUrl(targetId, 'a'.repeat(64))}/entries?path=%2F`))).toEqual({ error: { code: 'state_not_found' } });
    expect(json(await program.get(`${folderUrl(targetId, 'f_1')}/states`))).toEqual({ error: { code: 'invalid_input' } });
    expect(json(await program.get(`${stateUrl(targetId, 'abc')}/entries?path=%2F`))).toEqual({ error: { code: 'invalid_input' } });
  }, 60_000);

  it('refuses the new routes without the cookie, and changing ones without the request header', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);
    const port = program.server.port;
    for (const url of [
      '/api/restore/folders', `${folderUrl(targetId)}/states`, `${stateUrl(targetId)}/entries?path=%2F`, `${stateUrl(targetId)}/search?q=strand`,
      `${stateUrl(targetId)}/download?path=%2Fa.txt`, `/api/runs/x`, '/api/program/browse',
    ]) {
      const answer = await send(port, 'GET', url, {});
      expect([answer.status, json(answer)], url).toEqual([401, { error: { code: 'not_logged_in' } }]);
    }
    for (const url of [`${stateUrl(targetId)}/restore`, '/api/runs/x/cancel']) {
      const noCookie = await send(port, 'POST', url, { 'x-ub-request': '1', 'content-type': 'application/json' }, {});
      expect([noCookie.status, json(noCookie)], url).toEqual([401, { error: { code: 'not_logged_in' } }]);
      const noHeader = await send(port, 'POST', url, { cookie: program.cookie, 'content-type': 'application/json' }, {});
      expect([noHeader.status, json(noHeader)], url).toEqual([403, { error: { code: 'missing_request_header' } }]);
    }
  }, 60_000);

  it('destroys the connection when a download fails after the headers', async () => {
    const program = await startProgram({
      restic: resticWith({
        dump: (): DumpCall => {
          const stream = new PassThrough();
          stream.write('erste Bytes');
          const done = new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new ResticError('dump', 'other', 1, 'Text von restic mit /geheimem/Pfad')), 50);
          });
          return { stream, done };
        },
      }),
    });
    const targetId = await openFolder(program);
    const answer = await program.get(`${stateUrl(targetId)}/download?path=%2Fa.txt`);
    // The head was out (200); the connection broke off, so the browser keeps no cut-off file as complete.
    expect(answer.status).toBe(200);
    expect(answer.complete).toBe(false);
    expect(program.lines.join('\n')).not.toContain('geheim');
    // The place at the gate is free again: the next read answers.
    expect((await program.get(`${stateUrl(targetId)}/entries?path=%2F`)).status).toBe(200);
  }, 60_000);

  it('says in the text window why a ZIP for Windows stopped, and what to do when it is too large', async () => {
    // B5: restic as a stand-in that writes a tar the ZIP for Windows refuses after its first entry; restic still runs,
    // and ends as cancelled once the ZIP has ended its stream (as the real client does).
    const first = tarOf([{ name: 'Urlaub/a.txt', kind: 'file', content: Buffer.from('a') }]).subarray(0, -1024);
    const deep = Array.from({ length: 300 }, (_, i) => `z${String(i).padStart(3, '0')}${'x'.repeat(246)}`).join('/');
    const cases: [string, Buffer, string][] = [
      ['tar_format', Buffer.concat([first, tarCorrupt(tarOf([{ name: 'Urlaub/b.txt', kind: 'file', content: Buffer.from('b') }]), 148, 0x31)]),
        'Herunterladen gescheitert: WindowsZipError (tar_format)'],
      ['tar_order', Buffer.concat([first, tarOf([{ name: 'Urlaub/0.txt', kind: 'file', content: Buffer.from('0') }])]),
        'Herunterladen gescheitert: WindowsZipError (tar_order)'],
      ['too_large', Buffer.concat([first, tarOf([{ name: `Urlaub/${deep}`, kind: 'file', content: Buffer.from('tief') }])]),
        'Herunterladen gescheitert: F\u00fcr ein ZIP f\u00fcr Windows hat der Ordner zu viele Eintr\u00e4ge oder zu lange Wege. '
          + 'Lade Unterordner einzeln herunter, oder hol sie einzeln zur\u00fcck.'],
    ];
    for (const [kind, tar, line] of cases) {
      const program = await startProgram({
        platform: 'win32',
        restic: resticWith({
          dumpTar: (): DumpCall => {
            const stream = new PassThrough();
            stream.write(tar);
            const done = new Promise<void>((_resolve, reject) => {
              stream.once('close', () => setTimeout(() => reject(new ResticError('dump', 'cancelled', null, '')), 50));
            });
            done.catch(() => {});
            return { stream, done };
          },
        }),
      });
      const targetId = await openFolder(program);
      const answer = await program.get(`${stateUrl(targetId)}/download?path=%2FUrlaub`);
      // The head and the first entry were out; the connection broke off.
      expect([answer.status, answer.complete], kind).toEqual([200, false]);
      expect(answer.body.subarray(0, 4).toString('latin1'), kind).toBe('PK\u0003\u0004');
      await vi.waitFor(() => expect(program.lines.filter((l) => l.startsWith('Herunterladen')), kind).toEqual([line]));
      // The place at the gate is free again once restic has ended: the next read answers.
      expect((await program.get(`${stateUrl(targetId)}/entries?path=%2F`)).status, kind).toBe(200);
    }
  }, 60_000);

  it('prints nothing for a ZIP for Windows the browser leaves', async () => {
    // A cancel is no failure: the program's text window stays quiet (as for restic's ZIP).
    let resticEnded = false;
    const program = await startProgram({
      platform: 'win32',
      restic: resticWith({
        dumpTar: (_repo: RepoAccess, _id: string, _root: string, _relative: string, _silenceMs: number, signal: AbortSignal): DumpCall => {
          const stream = new PassThrough();
          stream.write(tarOf([{ name: 'Urlaub/a.txt', kind: 'file', content: Buffer.from('a') }]).subarray(0, -1024));
          const done = new Promise<void>((_resolve, reject) => {
            const cancel = (): void => {
              stream.destroy();
              resticEnded = true;
              reject(new ResticError('dump', 'cancelled', null, ''));
            };
            signal.addEventListener('abort', cancel, { once: true });
            stream.once('close', cancel);
          });
          done.catch(() => {});
          return { stream, done };
        },
      }),
    });
    const targetId = await openFolder(program);
    const download = await new Promise<http.ClientRequest>((resolve) => {
      const request = http.request({
        host: '127.0.0.1', port: program.server.port, method: 'GET', path: `${stateUrl(targetId)}/download?path=%2FUrlaub`,
        headers: { host: `127.0.0.1:${program.server.port}`, cookie: program.cookie }, agent: false,
      }, (response) => {
        response.once('data', () => resolve(request));
        response.on('error', () => {});
      });
      request.on('error', () => {});
      request.end();
    });
    // The browser goes after the first bytes; restic ends as cancelled.
    download.destroy();
    await vi.waitFor(() => expect(resticEnded).toBe(true));
    // The next read answers once the download has ended; by then its end has been seen.
    expect((await program.get(`${stateUrl(targetId)}/entries?path=%2F`)).status).toBe(200);
    expect(program.lines.filter((l) => l.startsWith('Herunterladen'))).toEqual([]);
  }, 60_000);

  it('restores into a new folder on the PC and never writes into one that exists', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);
    const parent = parentFolder();
    const time = (json(await program.get(`${folderUrl(targetId)}/states`)) as { states: { time: string }[] }).states[0]!.time;

    const first = await program.post(`${stateUrl(targetId)}/restore`, { paths: [], to: { kind: 'folder', path: parent } });
    expect(first.status).toBe(202);
    const firstRun = await runEnd(program, (json(first) as { runId: string }).runId);
    expect(firstRun).toMatchObject({ kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: 'f1' }, scopeName: 'Fotos', result: 'ok' });
    const firstName = newFolderName('Fotos', time, 1);
    expect(fs.readdirSync(parent)).toEqual([firstName]);
    expect(contents(path.join(parent, firstName))).toEqual(contents(fotos));
    expect(firstRun.steps.at(-1)).toMatchObject({ code: 'restore_done', data: { destination: path.join(fs.realpathSync(parent), firstName) } });

    const before = fingerprint(path.join(parent, firstName));
    const second = await program.post(`${stateUrl(targetId)}/restore`, { paths: ['/Urlaub'], to: { kind: 'folder', path: parent } });
    expect(second.status).toBe(202);
    expect((await runEnd(program, (json(second) as { runId: string }).runId)).result).toBe('ok');
    const secondName = newFolderName('Fotos', time, 2);
    expect(fs.readdirSync(parent).sort()).toEqual([firstName, secondName].sort());
    expect(contents(path.join(parent, secondName))).toEqual({
      Urlaub: 'dir', 'Urlaub/Meer und Sand.txt': Buffer.from('Meer').toString('base64'),
      'Urlaub/strand.jpg': fs.readFileSync(path.join(fotos, 'Urlaub', 'strand.jpg')).toString('base64'),
    });
    expect(fingerprint(path.join(parent, firstName))).toEqual(before);
  }, 60_000);

  it('restores into a folder on the PC whose path has a space and an umlaut', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);
    const parent = parentFolder('Zur\u00fcck geholt \u00e4');
    const answer = await program.post(`${stateUrl(targetId, made.f1.ids[1])}/restore`, { paths: [], to: { kind: 'folder', path: parent } });
    expect(answer.status).toBe(202);
    const run = await runEnd(program, (json(answer) as { runId: string }).runId);
    expect(run.result).toBe('ok');
    const [name] = fs.readdirSync(parent);
    expect(name).toMatch(/^Fotos \(Stand /);
    const restored = contents(path.join(parent, name!));
    // The older state: the first version of a.txt.
    expect(restored).toEqual({ ...contents(fotos), 'a.txt': Buffer.from('erste Fassung').toString('base64') });
  }, 60_000);

  it('refuses the old place and a path with ..', async () => {
    const program = await startProgram();
    const targetId = await openFolder(program);
    const parent = parentFolder();
    const url = `${stateUrl(targetId)}/restore`;
    const refused = async (body: unknown): Promise<unknown> => {
      const answer = await program.post(url, body);
      return [answer.status, json(answer)];
    };
    expect(await refused({ paths: [], to: { kind: 'original', replace: false } })).toEqual([400, { error: { code: 'invalid_input', field: 'to' } }]);
    expect(await refused({ paths: ['/Urlaub/../a.txt'], to: { kind: 'folder', path: parent } }))
      .toEqual([400, { error: { code: 'invalid_input', field: 'paths' } }]);
    expect(await refused({ paths: ['/a.txt', '/a.txt'], to: { kind: 'folder', path: parent } }))
      .toEqual([400, { error: { code: 'invalid_input', field: 'paths' } }]);
    expect(await refused({ paths: [], to: { kind: 'folder' } })).toEqual([400, { error: { code: 'invalid_input', field: 'to' } }]);
    expect(await refused({ paths: [], to: { kind: 'folder', path: 'relativ' } })).toEqual([400, { error: { code: 'path_not_allowed' } }]);
    expect(await refused({ paths: [], to: { kind: 'folder', path: path.join(work, 'fehlt') } })).toEqual([404, { error: { code: 'path_not_found' } }]);
    // Into the opened target, also by a way through `..`.
    const intoTarget = `${parent}${path.sep}..${path.sep}..${path.sep}${path.relative(path.dirname(work), targetDir)}`;
    expect(await refused({ paths: [], to: { kind: 'folder', path: targetDir } })).toEqual([400, { error: { code: 'folder_in_target' } }]);
    expect(await refused({ paths: [], to: { kind: 'folder', path: path.join(targetDir, 'data') } })).toEqual([400, { error: { code: 'folder_in_target' } }]);
    expect(await refused({ paths: [], to: { kind: 'folder', path: intoTarget } })).toEqual([400, { error: { code: 'folder_in_target' } }]);
    // A state the folder does not have.
    expect(await program.post(`${stateUrl(targetId, made.f2.ids[0])}/restore`, { paths: [], to: { kind: 'folder', path: parent } })
      .then((answer) => [answer.status, json(answer)])).toEqual([404, { error: { code: 'state_not_found' } }]);
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(json(await program.get('/api/program/state'))).toMatchObject({ restoring: null });
  }, 60_000);

  describe.skipIf(process.platform !== 'win32')('nur Windows liest \\ als Trenner', () => {
    it('refuses a pick with a backslash in a name on Windows', async () => {
      const program = await startProgram();
      const targetId = await openFolder(program);
      const parent = parentFolder();
      for (const pick of ['/Urlaub\\strand.jpg', '/a\\..\\..\\b']) {
        const answer = await program.post(`${stateUrl(targetId)}/restore`, { paths: [pick], to: { kind: 'folder', path: parent } });
        expect([answer.status, json(answer)], pick).toEqual([400, { error: { code: 'invalid_input', field: 'paths' } }]);
      }
      expect(fs.readdirSync(parent)).toEqual([]);
    }, 60_000);
  });

  it('refuses picks whose includes exceed the command line of Windows', async () => {
    const program = await startProgram({ platform: 'win32' });
    const targetId = await openFolder(program);
    const parent = parentFolder();
    const picks = Array.from({ length: 400 }, (_, i) => `/${String(i).padStart(79, 'x')}`);
    // The pick is within what a restore takes, and beyond what the command line of Windows holds.
    expect(picks.length).toBeLessThanOrEqual(RESTORE_PATHS_MAX);
    expect(includeChars(picks, 'include')).toBeGreaterThan(INCLUDE_CHARS_MAX_WIN32);
    const answer = await program.post(`${stateUrl(targetId)}/restore`, { paths: picks, to: { kind: 'folder', path: parent } });
    expect([answer.status, json(answer)]).toEqual([400, { error: { code: 'invalid_input', field: 'paths' } }]);
    expect(fs.readdirSync(parent)).toEqual([]);
  }, 60_000);

  it('runs one restore at a time and refuses a second with program_busy', async () => {
    const release = gate();
    const program = await startProgram({ restic: resticWith({ restore: waitingRestore(release.wait) }) });
    const targetId = await openFolder(program);
    const parent = parentFolder();
    const body = { paths: [], to: { kind: 'folder', path: parent } };

    const first = await program.post(`${stateUrl(targetId)}/restore`, body);
    expect(first.status).toBe(202);
    const runId = (json(first) as { runId: string }).runId;
    expect(json(await program.get('/api/program/state'))).toMatchObject({ restoring: runId });
    const busy = { error: { code: 'program_busy' } };
    const second = await program.post(`${stateUrl(targetId)}/restore`, body);
    expect([second.status, json(second)]).toEqual([409, busy]);
    // Neither quitting nor opening another target while it runs.
    const quit = await program.post('/api/program/quit');
    expect([quit.status, json(quit)]).toEqual([409, busy]);
    const open = await program.post('/api/program/open', { kind: 'folder', name: null, path: targetDir, secret: PASSWORD, repoId: null });
    expect([open.status, json(open)]).toEqual([409, busy]);

    release.open();
    expect((await runEnd(program, runId)).result).toBe('ok');
    expect(json(await program.get('/api/program/state'))).toMatchObject({ restoring: null });
    const third = await program.post(`${stateUrl(targetId)}/restore`, body);
    expect(third.status).toBe(202);
    expect((await runEnd(program, (json(third) as { runId: string }).runId)).result).toBe('ok');
    expect(fs.readdirSync(parent)).toHaveLength(2);
  }, 60_000);

  it('cancels a restore with POST /api/runs/:id/cancel', async () => {
    const started = gate();
    const program = await startProgram({
      restic: resticWith({
        restore: (_repo: RepoAccess, _id: string, _root: string, _includes: string[], _into: string, _overwrite: string, _opts: unknown,
          signal: AbortSignal) => new Promise((_resolve, reject) => {
          started.open();
          signal.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
        }),
      }),
    });
    const targetId = await openFolder(program);
    const parent = parentFolder();
    const answer = await program.post(`${stateUrl(targetId)}/restore`, { paths: [], to: { kind: 'folder', path: parent } });
    const runId = (json(answer) as { runId: string }).runId;
    await started.wait;
    const cancel = await program.post(`/api/runs/${runId}/cancel`);
    expect(cancel.status).toBe(204);
    const run = await runEnd(program, runId);
    expect(run.result).toBe('cancelled');
    expect(run.steps.at(-1)).toMatchObject({ level: 'warning', code: 'cancelled' });
    // A run that has ended: nothing to cancel, and still no error.
    expect((await program.post(`/api/runs/${runId}/cancel`)).status).toBe(204);
  }, 60_000);

  it('reports a non-zero exit after writing as an error, never as done', async () => {
    const program = await startProgram({
      restic: resticWith({
        restore: async (_repo: RepoAccess, _id: string, _root: string, _includes: string[], into: string) => {
          fs.writeFileSync(path.join(into, 'a.txt'), 'halb');
          throw new RestoreVerifyError(1);
        },
      }),
    });
    const targetId = await openFolder(program);
    const parent = parentFolder();
    const answer = await program.post(`${stateUrl(targetId)}/restore`, { paths: [], to: { kind: 'folder', path: parent } });
    const run = await runEnd(program, (json(answer) as { runId: string }).runId);
    expect(run.result).toBe('error');
    const codes = run.steps.map((step) => step.code);
    expect(codes).toContain('restore_verify_failed');
    expect(codes).not.toContain('restore_done');
    // The text window names the error, nothing of restic's words.
    expect(program.lines).toContain('Zur\u00fcckholen gescheitert: RestoreVerifyError');
  }, 60_000);

  it('uses the access of the opened target', async () => {
    const seen: { call: string; repo: RepoAccess }[] = [];
    const real = realRestic();
    const spy = (call: keyof ReadOnlyRestic) => (repo: RepoAccess, ...rest: unknown[]) => {
      seen.push({ call, repo });
      return (real[call] as (...a: unknown[]) => unknown).call(real, repo, ...rest);
    };
    const program = await startProgram({
      restic: resticWith({
        repositoryId: spy('repositoryId'), listStates: spy('listStates'), listDir: spy('listDir'), walkTree: spy('walkTree'),
        restore: spy('restore'), dump: spy('dump'),
      }),
    });
    const targetId = await openFolder(program);
    const access = program.core.opened()!.access;
    expect(access.location).toBe(fs.realpathSync(targetDir));
    expect(path.dirname(access.passwordFile)).toBe(path.join(program.session.path, targetId));

    await program.get(`${stateUrl(targetId)}/entries?path=%2F`);
    await program.get(`${stateUrl(targetId)}/download?path=%2Fa.txt`);
    const answer = await program.post(`${stateUrl(targetId)}/restore`, { paths: ['/a.txt'], to: { kind: 'folder', path: parentFolder() } });
    expect((await runEnd(program, (json(answer) as { runId: string }).runId)).result).toBe('ok');
    expect(seen.map((one) => one.call)).toEqual(expect.arrayContaining(['repositoryId', 'listStates', 'listDir', 'dump', 'restore']));
    for (const one of seen) expect(one.repo, one.call).toEqual(access);
  }, 60_000);

  it('answers program_other_target when another target appears under the opened one', async () => {
    let other = false;
    let ahead = 0;
    const program = await startProgram({
      restic: resticWith({
        repositoryId: async () => (other ? OTHER_REPO_ID : repoId),
      }),
      now: () => Date.now() + ahead,
    });
    const parent = parentFolder();
    let targetId = await openFolder(program);
    other = true;
    // Opening read the id of the target: for PROGRAM_CHECK_FRESH_MS that read is trusted like any check that answered
    // (below). Here it has grown old, so every request compares the id again.
    ahead += PROGRAM_CHECK_FRESH_MS;
    const swapped = { error: { code: 'program_other_target' } };
    for (const answer of [
      await program.get('/api/restore/folders'),
      await program.get(`${folderUrl(targetId)}/states`),
      await program.get(`${stateUrl(targetId)}/entries?path=%2F`),
      await program.get(`${stateUrl(targetId)}/download?path=%2Fa.txt`),
    ]) {
      expect([answer.status, json(answer)]).toEqual([409, swapped]);
    }
    // Within PROGRAM_CHECK_FRESH_MS a list and a check of the target that answered once are served without comparing
    // the repository id again (as the brief allows), and the read that opened the target counts as such a check: the
    // request's own check is such a kept one and answers 202. The run's own check is never kept and finds the swapped
    // target before anything is made.
    other = false;
    targetId = await openFolder(program);
    other = true;
    expect((await program.get(`${folderUrl(targetId)}/states`)).status).toBe(200);
    const answer = await program.post(`${stateUrl(targetId)}/restore`, { paths: [], to: { kind: 'folder', path: parent } });
    expect(answer.status).toBe(202);
    const run = await runEnd(program, (json(answer) as { runId: string }).runId);
    expect(run.result).toBe('error');
    expect(run.steps.at(-1)).toMatchObject({
      level: 'error', code: 'target_unreachable', data: { targetName: 'Ziel', targetKind: 'local', otherTarget: 1 },
    });
    // Nothing was made.
    expect(fs.readdirSync(parent)).toEqual([]);
  }, 60_000);

  it('checks a folder target again after a read failed, instead of answering internal_error for a minute, also one typed as a network path', async () => {
    // A folder typed as \\… or //… is a folder target of the kind nas (open-target.ts), as \\<server>\backup is: here
    // the same folder as \\?\<path> on Windows and as //<path> elsewhere (both resolve to the folder itself).
    const asNetwork = process.platform === 'win32' ? `\\\\?\\${targetDir}` : `/${targetDir}`;
    for (const [dir, kind] of [[targetDir, 'local'], [asNetwork, 'nas']] as const) {
      // The disk with the opened target is pulled after a check succeeded: restic fails on every call from then on.
      let pulled = false;
      const gone = (command: string) => async () => {
        throw new ResticError(command, 'other', 1, 'Fatal: unable to open config file: no such file or directory');
      };
      const real = realRestic();
      const program = await startProgram({
        restic: resticWith({
          repositoryId: (...args: unknown[]) => (pulled ? gone('cat')() : (real.repositoryId as (...a: unknown[]) => unknown).apply(real, args)),
          listDir: (...args: unknown[]) => (pulled ? gone('ls')() : (real.listDir as (...a: unknown[]) => unknown).apply(real, args)),
          // No walk of a state ends here: a state the program holds whole in memory would answer without the disk, and
          // the read below must reach restic to find the disk gone.
          walkState: gone('ls'),
        }),
      });
      const opened = await program.post('/api/program/open', { kind: 'folder', name: null, path: dir, secret: PASSWORD, repoId: null });
      const answer = json(opened) as { targetId: string; kind: string };
      expect([opened.status, answer.kind], opened.body.toString()).toEqual([200, kind]);
      const targetId = answer.targetId;
      expect((await program.get(`${stateUrl(targetId)}/entries?path=%2F`)).status).toBe(200);
      pulled = true;
      // The read that finds it gone asks the target itself at once (the reader's recheck, Etappe 18), whatever check the
      // program still trusts: so the first answer is already target_unreachable, never internal_error.
      const first = await program.get(`${stateUrl(targetId)}/entries?path=${encodeURIComponent('/eins')}`);
      expect([first.status, (json(first) as { error: { code: string } }).error.code]).toEqual([409, 'target_unreachable']);
      const next = await program.get(`${stateUrl(targetId)}/entries?path=${encodeURIComponent('/zwei')}`);
      expect([kind, next.status, (json(next) as { error: { code: string } }).error.code]).toEqual([kind, 409, 'target_unreachable']);
    }
  }, 60_000);

  it('allows one read over the internet and two from a folder, then target_busy', async () => {
    for (const kind of ['sftp', 'local'] as const) {
      const release = gate();
      /** Told each time a read is in restic, so in its place at the gate. */
      let inRestic: () => void = () => {};
      const program = await startProgram({
        restic: standInRestic({ listStates: async (_repo: RepoAccess, _tags: string[], signal: AbortSignal) => {
          inRestic();
          await new Promise<void>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new ResticError('snapshots', 'cancelled', null, '')), { once: true });
            void release.wait.then(resolve);
          });
          return [STAND_IN_STATE];
        } }),
      });
      const targetId = kind === 'sftp' ? await openSftp(program) : await openFolder(program, parentFolder(`Ziel ${kind}`));
      const reads: Promise<Answer>[] = [];
      for (const url of kind === 'sftp' ? ['/api/restore/folders'] : ['/api/restore/folders', `${folderUrl(targetId, 'f1')}/states`]) {
        const entered = new Promise<void>((resolve) => {
          inRestic = resolve;
        });
        reads.push(program.get(url));
        await entered;
      }
      // Every place is taken: one more read waits for the gate's time, then target_busy with the target's name.
      const busy = await program.get(`${folderUrl(targetId, 'f2')}/states`);
      expect([busy.status, json(busy)], kind).toEqual([409, { error: { code: 'target_busy', targetName: kind === 'sftp' ? 'SFTP' : `Ziel ${kind}` } }]);
      release.open();
      for (const read of await Promise.all(reads)) expect(read.status, kind).toBe(200);
    }
  }, 60_000);

  it('takes turns with reads while restoring from a target over the internet', async () => {
    for (const kind of ['sftp', 'local'] as const) {
      const restoring = gate();
      const downloading = gate();
      const program = await startProgram({
        restic: standInRestic({ restore: waitingRestore(restoring.wait), dump: waitingDump(downloading.wait) }),
      });
      const targetId = kind === 'sftp' ? await openSftp(program) : await openFolder(program, parentFolder(`Ziel ${kind}`));
      const parent = parentFolder(`Zur\u00fcck ${kind}`);
      const state = stateUrl(targetId, STAND_IN_STATE.id);
      const body = { paths: [], to: { kind: 'folder', path: parent } };

      const started = await program.post(`${state}/restore`, body);
      expect(started.status, kind).toBe(202);
      const entries = await program.get(`${state}/entries?path=%2F`);
      if (kind === 'sftp') {
        expect([entries.status, json(entries)]).toEqual([409, { error: { code: 'target_busy', targetName: 'SFTP' } }]);
      } else {
        expect(entries.status).toBe(200);
      }
      // A second restore is refused as one at a time, without waiting for the place its first one holds.
      const second = await program.post(`${state}/restore`, body);
      expect([second.status, json(second)], kind).toEqual([409, { error: { code: 'program_busy' } }]);
      restoring.open();
      expect((await runEnd(program, (json(started) as { runId: string }).runId)).result, kind).toBe('ok');

      const download = await openDownload(program, `${state}/download?path=%2Fa.txt`);
      expect(download.status).toBe(200);
      const during = await program.post(`${state}/restore`, body);
      if (kind === 'sftp') {
        expect([during.status, json(during)]).toEqual([409, { error: { code: 'target_busy', targetName: 'SFTP' } }]);
      } else {
        expect(during.status).toBe(202);
        expect((await runEnd(program, (json(during) as { runId: string }).runId)).result).toBe('ok');
      }
      downloading.open();
      await download.finished;
      // Once the download has ended, the restore is let in.
      if (kind === 'sftp') {
        const after = await program.post(`${state}/restore`, body);
        expect(after.status).toBe(202);
        expect((await runEnd(program, (json(after) as { runId: string }).runId)).result).toBe('ok');
      }
    }
  }, 60_000);

  it('answers reads at once with target_busy while a restore from a target over the internet runs', async () => {
    for (const kind of ['sftp', 'local'] as const) {
      const restoring = gate();
      // The gate's wait is long: an answer that waited for it could not come within the test's time.
      const program = await startProgram({
        restic: standInRestic({ restore: waitingRestore(restoring.wait) }), gate: { ...GATE, waitMs: 60_000 },
      });
      const targetId = kind === 'sftp' ? await openSftp(program) : await openFolder(program, parentFolder(`Ziel ${kind}`));
      const state = stateUrl(targetId, STAND_IN_STATE.id);
      const started = await program.post(`${state}/restore`, { paths: [], to: { kind: 'folder', path: parentFolder(`Zur\u00fcck ${kind}`) } });
      expect(started.status, kind).toBe(202);
      const reads = [
        `${folderUrl(targetId)}/states`, `${state}/entries?path=%2F`, `${state}/search?q=a.txt`, `${state}/download?path=%2Fa.txt`,
        '/api/restore/folders',
      ];
      for (const url of reads) {
        const at = Date.now();
        const answer = await program.get(url);
        if (kind === 'sftp') {
          expect([answer.status, json(answer)], url).toEqual([409, { error: { code: 'target_busy', targetName: 'SFTP' } }]);
        } else {
          expect(answer.status, url).toBe(200);
        }
        expect(Date.now() - at, url).toBeLessThan(5000);
      }
      // The run, its cancel and the folder choice on the PC answer as before.
      const runId = (json(started) as { runId: string }).runId;
      expect((await program.get(`/api/runs/${runId}`)).status).toBe(200);
      expect((await program.get('/api/program/browse')).status).toBe(200);
      restoring.open();
      expect((await runEnd(program, runId)).result, kind).toBe('ok');
      expect((await program.get(`${state}/entries?path=%2F`)).status, kind).toBe(200);
    }
  }, 60_000);

  it('gives the place at the gate back after a cancelled and a failed restore from a target over the internet', async () => {
    let fail = false;
    const program = await startProgram({
      restic: standInRestic({
        restore: (_repo: RepoAccess, _id: string, _root: string, _includes: string[], _into: string, _overwrite: string, _opts: unknown,
          signal: AbortSignal) => new Promise((_resolve, reject) => {
          if (fail) reject(new ResticError('restore', 'other', 1, 'Text von restic'));
          signal.addEventListener('abort', () => reject(new ResticError('restore', 'cancelled', null, '')), { once: true });
        }),
      }),
    });
    const targetId = await openSftp(program);
    const state = stateUrl(targetId, STAND_IN_STATE.id);
    const body = { paths: [], to: { kind: 'folder', path: parentFolder() } };

    const cancelled = (json(await program.post(`${state}/restore`, body)) as { runId: string }).runId;
    expect((await program.post(`/api/runs/${cancelled}/cancel`)).status).toBe(204);
    expect((await runEnd(program, cancelled)).result).toBe('cancelled');
    expect((await program.get(`${state}/entries?path=%2F`)).status).toBe(200);

    fail = true;
    const failed = (json(await program.post(`${state}/restore`, body)) as { runId: string }).runId;
    expect((await runEnd(program, failed)).result).toBe('error');
    expect((await program.get(`${state}/entries?path=%2F`)).status).toBe(200);
    fail = false;
    const again = await program.post(`${state}/restore`, body);
    expect(again.status).toBe(202);
    expect((await program.post(`/api/runs/${(json(again) as { runId: string }).runId}/cancel`)).status).toBe(204);
  }, 60_000);

  it('starts no restore when another target was opened while the request was checked', async () => {
    let calls = 0;
    let ahead = 0;
    const checking = gate();
    let inCheck!: () => void;
    const entered = new Promise<void>((resolve) => {
      inCheck = resolve;
    });
    const program = await startProgram({
      restic: standInRestic({
        repositoryId: async () => {
          calls++;
          // The second call is the request's check of the first target.
          if (calls === 2) {
            inCheck();
            await checking.wait;
          }
          return 'f'.repeat(64);
        },
      }),
      now: () => Date.now() + ahead,
    });
    const first = await openFolder(program, parentFolder('Ziel 1'));
    // The read that opened the target has grown old: the request checks the target itself.
    ahead += PROGRAM_CHECK_FRESH_MS;
    const parent = parentFolder();
    const request = program.post(`${stateUrl(first, STAND_IN_STATE.id)}/restore`, { paths: [], to: { kind: 'folder', path: parent } });
    await entered;
    // Another tab opens another target meanwhile.
    const second = await openFolder(program, parentFolder('Ziel 2'));
    expect(second).not.toBe(first);
    checking.open();
    const answer = await request;
    // Since Etappe 18 opening the second target closes the gate of the first: the request's next step at that gate is
    // turned away (target_busy) before its late look at the opened target (program_not_open). Either way it is a refusal.
    expect([answer.status, (json(answer) as { error: { code: string } }).error.code]).toEqual([409, 'target_busy']);
    expect(json(await program.get('/api/program/state'))).toMatchObject({ restoring: null });
    expect(fs.readdirSync(parent)).toEqual([]);
    // Quitting is not held up by a restore nobody sees.
    expect((await program.post('/api/program/quit')).status).toBe(204);
  }, 60_000);
});

// Etappe 8 (Design 5): a target with the states of a folder, a container and a VM, made by the real restic as the app
// makes them. The description of the container and the folder of the VM lie in memory while the app backs them up; here
// they lie below the test's own folder, which the program is given as its places in memory.
describe('containers and VMs in the program', () => {
  const UUID = '5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';
  /** The disk file: 16 MiB, written at its start and in its middle, empty between. */
  const DISK_BYTES = 16 * 1024 * 1024;
  let units: string;
  let unitsTarget: string;
  let unitsBefore: Record<string, string>;
  let prefixes: { container: string; vm: string };
  let notes: string;
  let appdata: string;
  let conf: string;
  let containerMeta: string;
  let disk: string;
  let vmMeta: string;
  /** The one state of each entry. */
  let ids: Record<'n1' | 'c1' | 'v1', string>;

  function resticUnits(args: string[]): string {
    const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: path.join(units, 'passwort'), RESTIC_CACHE_DIR: path.join(units, 'cache') };
    // The repository before `--`: after it everything is a path.
    const result = runResticForTest(binary, [args[0]!, `--repo=${unitsTarget}`, ...args.slice(1)], env);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  function write(file: string, content: string | Buffer): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  beforeAll(() => {
    units = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-units-'));
    fs.writeFileSync(path.join(units, 'passwort'), PASSWORD);
    unitsTarget = path.join(units, 'Ziel');
    prefixes = { container: path.join(units, 'shm', 'container') + path.sep, vm: path.join(units, 'shm', 'vm') + path.sep };
    notes = path.join(units, 'mnt', 'user', 'Notizen');
    write(path.join(notes, 'liste.txt'), 'Milch\nBrot\n');
    // A container: its data folder, one file of its own, and its description with the template in memory.
    appdata = path.join(units, 'mnt', 'user', 'appdata', 'nextcloud');
    write(path.join(appdata, 'config', 'config.php'), '<?php $CONFIG = [];');
    write(path.join(appdata, 'data', 'notiz.txt'), 'eine Notiz');
    conf = path.join(units, 'mnt', 'cache', 'nextcloud.conf');
    write(conf, 'port=443\n');
    containerMeta = path.join(prefixes.container, 'nextcloud');
    write(path.join(containerMeta, 'meta.json'), '{"Config":{"Image":"nextcloud:latest"}}');
    write(path.join(containerMeta, 'template.xml'), '<Container><Name>nextcloud</Name></Container>');
    // A VM: a disk file with an empty middle, and its folder in memory (with the files nobody fetches).
    disk = path.join(units, 'mnt', 'user', 'domains', 'Windows 11', 'vdisk1.img');
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    const fd = fs.openSync(disk, 'w');
    try {
      fs.writeSync(fd, Buffer.from('Anfang der Platte'), 0, undefined, 0);
      fs.writeSync(fd, Buffer.from('Mitte der Platte'), 0, undefined, DISK_BYTES / 2);
      fs.ftruncateSync(fd, DISK_BYTES);
    } finally {
      fs.closeSync(fd);
    }
    vmMeta = path.join(prefixes.vm, UUID);
    write(path.join(vmMeta, 'vm.xml'), '<domain><name>Windows 11</name></domain>');
    write(path.join(vmMeta, 'nvram.fd'), Buffer.from([1, 2, 3, 4]));
    write(path.join(vmMeta, 'tpm', 'tpm2-00.permall'), 'tpm');
    write(path.join(vmMeta, 'manifest.json'), '{}');
    // The settings of the app: never listed.
    write(path.join(units, 'einstellungen', 'einstellungen.json'), '{}');

    resticUnits(['init', '--json']);
    const host = '--host=unraid-backup-srv';
    resticUnits(['backup', '--json', host, '--tag=kind-folder', '--tag=item-n1', '--', notes]);
    resticUnits(['backup', '--json', host, '--tag=kind-docker', '--tag=item-c1', '--', containerMeta, appdata, conf]);
    resticUnits(['backup', '--json', host, '--tag=kind-vm', '--tag=item-v1', '--', disk, vmMeta]);
    resticUnits(['backup', '--json', host, '--tag=kind-app', '--tag=item-a1', '--', path.join(units, 'einstellungen')]);
    const states = JSON.parse(resticUnits(['snapshots', '--json', '--no-lock'])) as { id: string; tags: string[]; paths: string[] }[];
    const idOf = (itemId: string): string => states.find((state) => state.tags.includes(`item-${itemId}`))!.id;
    ids = { n1: idOf('n1'), c1: idOf('c1'), v1: idOf('v1') };
    // The paths of the states are the paths given to restic.
    expect(states.find((state) => state.id === ids.c1)!.paths.sort()).toEqual([appdata, conf, containerMeta].sort());
    unitsBefore = fingerprint(unitsTarget);
  }, 120_000);

  afterAll(() => {
    fs.rmSync(units, { recursive: true, force: true });
  });

  afterEach(() => {
    // The program never writes into a target.
    expect(fingerprint(unitsTarget)).toEqual(unitsBefore);
  });

  function startUnits(opts: { restic?: ReadOnlyRestic; statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }> } = {}): Promise<Program> {
    return startProgram({ metaPrefixes: prefixes, ...opts });
  }

  const unitState = (targetId: string, itemId: 'n1' | 'c1' | 'v1', stateId = ids[itemId]): string => `${folderUrl(targetId, itemId)}/states/${stateId}`;
  const q = (value: string): string => encodeURIComponent(value);
  const answerOf = (answer: Answer): [number, unknown] => [answer.status, json(answer)];
  const UNSUPPORTED: [number, unknown] = [409, { error: { code: 'state_unsupported' } }];
  const ROOT_REFUSED: [number, unknown] = [400, { error: { code: 'invalid_input', field: 'root' } }];

  it('GET folders lists the folder, the container and the VM', async () => {
    const program = await startUnits();
    const targetId = await openFolder(program, unitsTarget);
    const listed = { id: targetId, name: 'Ziel', kind: 'local', ticked: true };
    const folders = await program.get('/api/restore/folders');
    expect(answerOf(folders)).toEqual([200, [
      { itemId: 'n1', name: 'Notizen', path: notes, enabled: false, targets: [listed] },
      { itemId: 'c1', name: 'nextcloud', path: '', enabled: false, targets: [listed], container: true },
      { itemId: 'v1', name: 'Windows 11', path: '', enabled: false, targets: [listed], vm: true },
    ]]);
    // Each with its own states; the settings of the app are no entry.
    for (const itemId of ['n1', 'c1', 'v1'] as const) {
      const states = json(await program.get(`${folderUrl(targetId, itemId)}/states`)) as { states: { id: string }[] };
      expect(states.states.map((one) => one.id), itemId).toEqual([ids[itemId]]);
    }
    expect(answerOf(await program.get(`${folderUrl(targetId, 'a1')}/states`))).toEqual([404, { error: { code: 'not_found' } }]);
  }, 60_000);

  it('gives a folder, a container and a VM exactly their own states from the one list, asked once', async () => {
    const real = realRestic();
    let asked = 0;
    const program = await startUnits({
      restic: resticWith({
        listStates: (repo: RepoAccess, tags: string[], signal?: AbortSignal) => {
          asked++;
          return real.listStates(repo, tags, signal);
        },
      }),
    });
    const targetId = await openFolder(program, unitsTarget);
    expect((await program.get('/api/restore/folders')).status).toBe(200);
    for (const itemId of ['v1', 'n1', 'c1'] as const) {
      const states = json(await program.get(`${folderUrl(targetId, itemId)}/states`)) as { states: { id: string }[] };
      expect(states.states.map((one) => one.id), itemId).toEqual([ids[itemId]]);
    }
    expect(asked).toBe(1);
  }, 60_000);

  it('roots of a container and of a VM', async () => {
    const program = await startUnits();
    const targetId = await openFolder(program, unitsTarget);
    // The saved paths in the order of the state (restic sorts them: …/mnt/cache before …/mnt/user), then the description.
    expect(answerOf(await program.get(`${unitState(targetId, 'c1')}/roots`))).toEqual([200, { roots: [
      { path: conf, kind: 'path', type: 'file' },
      { path: appdata, kind: 'path', type: 'dir' },
      { path: containerMeta, kind: 'meta', type: 'dir' },
    ] }]);
    // A disk file with its size in the state; of the folder in memory only the three small files.
    expect(answerOf(await program.get(`${unitState(targetId, 'v1')}/roots`))).toEqual([200, { roots: [
      { path: disk, kind: 'vm_disk', type: 'file', sizeBytes: DISK_BYTES },
      { path: `${vmMeta}/vm.xml`, kind: 'vm_description', type: 'file' },
      { path: `${vmMeta}/nvram.fd`, kind: 'vm_nvram', type: 'file' },
      { path: `${vmMeta}/tpm`, kind: 'vm_tpm', type: 'dir' },
    ] }]);
    // A folder has no top level; a state the entry does not have is not found.
    expect(answerOf(await program.get(`${unitState(targetId, 'n1')}/roots`))).toEqual(UNSUPPORTED);
    expect(answerOf(await program.get(`${unitState(targetId, 'c1', ids.v1)}/roots`))).toEqual([404, { error: { code: 'state_not_found' } }]);
    expect(answerOf(await program.get(`${unitState(targetId, 'c1', 'abc')}/roots`))).toEqual([400, { error: { code: 'invalid_input' } }]);
  }, 60_000);

  it('root is required for a container and a VM and forbidden for a folder', async () => {
    const program = await startUnits();
    const targetId = await openFolder(program, unitsTarget);
    const parent = parentFolder();
    const into = { kind: 'folder', path: parent };
    // A folder: as before, and never with a root.
    expect((await program.get(`${unitState(targetId, 'n1')}/entries?path=%2F`)).status).toBe(200);
    for (const answer of [
      await program.get(`${unitState(targetId, 'n1')}/entries?path=%2F&root=${q(notes)}`),
      await program.get(`${unitState(targetId, 'n1')}/search?q=liste&root=${q(notes)}`),
      await program.get(`${unitState(targetId, 'n1')}/download?path=%2Fliste.txt&root=${q(notes)}`),
      await program.post(`${unitState(targetId, 'n1')}/restore`, { paths: [], to: into, root: notes }),
    ]) {
      expect(answerOf(answer)).toEqual(ROOT_REFUSED);
    }
    // A container and a VM: never without one.
    for (const itemId of ['c1', 'v1'] as const) {
      for (const answer of [
        await program.get(`${unitState(targetId, itemId)}/entries?path=%2F`),
        await program.get(`${unitState(targetId, itemId)}/search?q=config`),
        await program.get(`${unitState(targetId, itemId)}/download?path=%2F`),
        await program.post(`${unitState(targetId, itemId)}/restore`, { paths: [], to: into }),
      ]) {
        expect(answerOf(answer), itemId).toEqual(UNSUPPORTED);
      }
      // A root that is no path at all.
      expect(answerOf(await program.post(`${unitState(targetId, itemId)}/restore`, { paths: [], to: into, root: 7 })), itemId).toEqual(ROOT_REFUSED);
    }
    // With one: the tree below it, as the app reads it.
    const top = json(await program.get(`${unitState(targetId, 'c1')}/entries?path=%2F&root=${q(appdata)}`)) as { entries: { name: string }[] };
    expect(top.entries.map((entry) => entry.name)).toEqual(['config', 'data']);
    const found = json(await program.get(`${unitState(targetId, 'c1')}/search?q=notiz&root=${q(appdata)}`)) as { matches: { path: string }[] };
    expect(found.matches.map((match) => match.path)).toEqual(['/data/notiz.txt']);
    const meta = await program.get(`${unitState(targetId, 'c1')}/download?path=%2Fmeta.json&root=${q(containerMeta)}`);
    expect([meta.status, meta.body.toString('utf8')]).toEqual([200, '{"Config":{"Image":"nextcloud:latest"}}']);
    // A saved path that is one file comes as that file.
    const file = await program.get(`${unitState(targetId, 'c1')}/download?path=%2F&root=${q(conf)}`);
    expect([file.status, file.headers['content-disposition']?.includes('filename="nextcloud.conf"'), file.body.toString('utf8')])
      .toEqual([200, true, 'port=443\n']);
    const tpm = json(await program.get(`${unitState(targetId, 'v1')}/entries?path=%2F&root=${q(`${vmMeta}/tpm`)}`)) as { entries: { name: string }[] };
    expect(tpm.entries.map((entry) => entry.name)).toEqual(['tpm2-00.permall']);
    const description = await program.get(`${unitState(targetId, 'v1')}/download?path=%2F&root=${q(`${vmMeta}/vm.xml`)}`);
    expect([description.status, description.body.toString('utf8')]).toEqual([200, '<domain><name>Windows 11</name></domain>']);
    expect(fs.readdirSync(parent)).toEqual([]);
  }, 60_000);

  it('a root not in the state is state_unsupported', async () => {
    const program = await startUnits();
    const targetId = await openFolder(program, unitsTarget);
    const parent = parentFolder();
    const cases: ['c1' | 'v1', string][] = [
      ['c1', path.join(units, 'mnt', 'user', 'appdata')], ['c1', `${appdata}${path.sep}config`], ['c1', vmMeta], ['c1', disk],
      ['v1', vmMeta], ['v1', `${vmMeta}/manifest.json`], ['v1', `${vmMeta}/snapshots`], ['v1', appdata],
    ];
    for (const [itemId, root] of cases) {
      for (const answer of [
        await program.get(`${unitState(targetId, itemId)}/entries?path=%2F&root=${q(root)}`),
        await program.get(`${unitState(targetId, itemId)}/search?q=config&root=${q(root)}`),
        await program.get(`${unitState(targetId, itemId)}/download?path=%2F&root=${q(root)}`),
        await program.post(`${unitState(targetId, itemId)}/restore`, { paths: [], to: { kind: 'folder', path: parent }, root }),
      ]) {
        expect(answerOf(answer), `${itemId} ${root}`).toEqual(UNSUPPORTED);
      }
    }
    expect(fs.readdirSync(parent)).toEqual([]);
  }, 60_000);

  it('a disk file cannot be browsed or downloaded but goes into a new folder with sparse', async () => {
    const real = realRestic();
    const restoreOpts: unknown[] = [];
    const program = await startUnits({
      restic: resticWith({
        restore: (...args: Parameters<ReadOnlyRestic['restore']>) => {
          restoreOpts.push(args[6]);
          return real.restore(...args);
        },
      }),
    });
    const targetId = await openFolder(program, unitsTarget);
    const state = unitState(targetId, 'v1');
    for (const answer of [
      await program.get(`${state}/entries?path=%2F&root=${q(disk)}`),
      await program.get(`${state}/search?q=vdisk&root=${q(disk)}`),
      await program.get(`${state}/download?path=%2F&root=${q(disk)}`),
    ]) {
      expect(answerOf(answer)).toEqual(UNSUPPORTED);
    }
    const parent = parentFolder();
    // Only the whole file: nothing below it can be picked.
    expect(answerOf(await program.post(`${state}/restore`, { paths: ['/vdisk1.img'], to: { kind: 'folder', path: parent }, root: disk })))
      .toEqual([400, { error: { code: 'invalid_input', field: 'paths' } }]);
    const started = await program.post(`${state}/restore`, { paths: [], to: { kind: 'folder', path: parent }, root: disk });
    expect(started.status, started.body.toString()).toBe(202);
    const run = await runEnd(program, (json(started) as { runId: string }).runId);
    expect(run).toMatchObject({ result: 'ok', scopeName: 'Windows 11', areas: ['vms'] });
    expect(restoreOpts).toEqual([expect.objectContaining({ sparse: true })]);
    const [made] = fs.readdirSync(parent);
    expect(made).toMatch(/^Windows 11 \(Stand /);
    expect(fs.readdirSync(path.join(parent, made!))).toEqual(['vdisk1.img']);
    const restored = path.join(parent, made!, 'vdisk1.img');
    expect(fs.statSync(restored).size).toBe(DISK_BYTES);
    expect(fs.readFileSync(restored).equals(fs.readFileSync(disk))).toBe(true);
  }, 120_000);

  it('a container path and a disk file go into a new folder only; program_space_short makes nothing', async () => {
    const asked: string[] = [];
    let free = 10 * 1024 * 1024;
    const program = await startUnits({
      statfs: async (dir) => {
        asked.push(dir);
        return { bavail: free / 4096, bsize: 4096 };
      },
    });
    const targetId = await openFolder(program, unitsTarget);
    const parent = parentFolder();
    const into = { kind: 'folder', path: parent };

    // Never to the old place.
    for (const [itemId, root] of [['c1', appdata], ['v1', disk], ['v1', `${vmMeta}/vm.xml`]] as const) {
      expect(answerOf(await program.post(`${unitState(targetId, itemId)}/restore`, { paths: [], to: { kind: 'original', replace: false }, root })))
        .toEqual([400, { error: { code: 'invalid_input', field: 'to' } }]);
    }

    // A disk file larger than the free space: refused with both sizes, before anything is made.
    const short = await program.post(`${unitState(targetId, 'v1')}/restore`, { paths: [], to: into, root: disk });
    expect(answerOf(short)).toEqual([409, { error: { code: 'program_space_short', neededBytes: DISK_BYTES, freeBytes: free } }]);
    expect(asked).toEqual([fs.realpathSync(parent)]);
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(json(await program.get('/api/program/state'))).toMatchObject({ restoring: null, lastRun: null });

    // A path of the container: its folder, then the file of its own; the free space is asked only for a disk file.
    const folder = await program.post(`${unitState(targetId, 'c1')}/restore`, { paths: ['/config'], to: into, root: appdata });
    expect(folder.status, folder.body.toString()).toBe(202);
    expect(await runEnd(program, (json(folder) as { runId: string }).runId)).toMatchObject({ result: 'ok', scopeName: 'nextcloud', areas: ['docker'] });
    const single = await program.post(`${unitState(targetId, 'c1')}/restore`, { paths: [], to: into, root: conf });
    expect(single.status, single.body.toString()).toBe(202);
    expect((await runEnd(program, (json(single) as { runId: string }).runId)).result).toBe('ok');
    const made = fs.readdirSync(parent).sort();
    expect(made).toHaveLength(2);
    expect(made.every((name) => name.startsWith('nextcloud (Stand '))).toBe(true);
    expect(made.map((name) => contents(path.join(parent, name)))).toEqual(expect.arrayContaining([
      { config: 'dir', 'config/config.php': Buffer.from('<?php $CONFIG = [];').toString('base64') },
      { 'nextcloud.conf': Buffer.from('port=443\n').toString('base64') },
    ]));
    expect(asked).toHaveLength(1);

    // Enough space: the disk file comes.
    free = 64 * 1024 * 1024;
    const disked = await program.post(`${unitState(targetId, 'v1')}/restore`, { paths: [], to: into, root: disk });
    expect(disked.status, disked.body.toString()).toBe(202);
    expect((await runEnd(program, (json(disked) as { runId: string }).runId)).result).toBe('ok');
    expect(fs.readdirSync(parent)).toHaveLength(3);
  }, 120_000);

  it('a disk file whose drive does not tell its free space comes without the check, and the text window says so once', async () => {
    const parent = parentFolder();
    const program = await startUnits({
      statfs: async (dir) => {
        throw Object.assign(new Error(`statfs failed for ${dir}`), { code: 'ENOSYS' });
      },
    });
    const targetId = await openFolder(program, unitsTarget);
    const started = await program.post(`${unitState(targetId, 'v1')}/restore`, { paths: [], to: { kind: 'folder', path: parent }, root: disk });
    expect(started.status, started.body.toString()).toBe(202);
    expect((await runEnd(program, (json(started) as { runId: string }).runId)).result).toBe('ok');
    expect(fs.readdirSync(parent)).toHaveLength(1);
    // One line with the error's code; no path, no name.
    expect(program.lines.filter((line) => line.startsWith('Platzprüfung'))).toEqual([texts.spaceCheckSkipped('ENOSYS')]);
    expect(program.lines.join('\n')).not.toContain(parent);
    expect(program.lines.join('\n')).not.toContain('vdisk1');
  }, 120_000);

  // U5: Linux tells the blocks a file takes (the run at GitHub proves it); Node's stat on Windows does not.
  it.skipIf(process.platform === 'win32')(
    'a disk file restored with sparse takes fewer blocks than its size',
    async () => {
      const program = await startUnits();
      const targetId = await openFolder(program, unitsTarget);
      const parent = parentFolder();
      const started = await program.post(`${unitState(targetId, 'v1')}/restore`, { paths: [], to: { kind: 'folder', path: parent }, root: disk });
      expect(started.status, started.body.toString()).toBe(202);
      expect((await runEnd(program, (json(started) as { runId: string }).runId)).result).toBe('ok');
      const [made] = fs.readdirSync(parent);
      const stats = fs.statSync(path.join(parent, made!, 'vdisk1.img'));
      expect(stats.size).toBe(DISK_BYTES);
      // The empty middle takes no blocks.
      expect(stats.blocks * 512).toBeLessThan(stats.size);
    },
    120_000,
  );
});
