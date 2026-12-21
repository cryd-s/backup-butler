import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  RunStep, RunSummary, StateView, VmWholeCheck, VmWholeRequest, WholePathCheck, WholeRestoreCheck, WholeRestoreRequest,
} from '../api-types.ts';
import { writeSkipMarker } from '../fs/paths.ts';
import { PREVIEW_VALID_MS } from '../limits.ts';
import { ResticClient, ResticError, type DumpCall } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import type { Lease } from '../restore/gate.ts';
import { newFolderName } from '../restore/paths.ts';
import { PreviewStore } from '../restore/previews.ts';
import { tarCorrupt, tarOf } from '../restore/tar-tools.test-helper.ts';
import { CHANGED_NAMES_FILE, WindowsZipError } from '../restore/windows-zip.ts';
import { zipEntries } from '../restore/zip-tools.test-helper.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import type { StoredRunSummary } from '../store/runs.ts';
import type { Target } from '../store/targets.ts';
import type { TargetHealth } from '../targets/service.ts';
import { contentDisposition } from './restore-routes.ts';
import { type TestApp, type TestAppOptions, del, get, makeApp, post, signedIn } from './test-helpers.ts';

// The cap of the files in another version that a preview keeps, small enough for a test (F1): a preview with two such
// files lies over it.
vi.mock('../restore/caps.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../restore/caps.ts')>();
  return { ...actual, PREVIEW_UPDATED_MAX: 1 };
});

const ACCOUNT_PASSWORD = 'langes-passwort-1';
const BACKUP_PASSWORD = 'mein-backup-passwort';
const V = 'Vertr\u00e4ge';
/** Chrome on Windows (Spec E2: the word Windows asks for Windows names). */
const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** What the folder holds at the first state; the second adds neu.txt. */
const FILES: Record<string, string> = {
  'liesmich.txt': 'Lies mich.\n',
  [`${V}/Miete.pdf`]: 'miete',
  [`${V}/2024/Strom.pdf`]: 'strom',
  'Steuer/beleg.txt': 'beleg',
};

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** The files below `dir` with their content (relative, with /). */
function contents(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    result[path.relative(dir, full).replaceAll('\\', '/')] = fs.readFileSync(full, 'utf8');
  }
  return result;
}

/** An app, signed in, whose folder has two states in a local target, made over the routes. */
interface Staged {
  t: TestApp;
  app: FastifyInstance;
  cookie: string;
  targetId: string;
  itemId: string;
  docs: string;
  /** `/api/restore/targets/<target>/folders/<item>`. */
  base: string;
  newest: StateView;
  old: StateView;
}

/** Every app a test opened; each is closed after the test. */
const opened: TestApp[] = [];
/** Target checks a test holds; let go before the apps close, so that stopping the queue never waits for them. */
const held: PromiseWithResolvers<TargetHealth>[] = [];

/** A target check that answers once the test lets it go (or the test ends: then as not reachable). */
function holdCheck(): PromiseWithResolvers<TargetHealth> {
  const check = Promise.withResolvers<TargetHealth>();
  held.push(check);
  return check;
}

afterEach(async () => {
  for (const check of held.splice(0)) check.resolve({ reachable: false, freeBytes: null, totalBytes: null });
  vi.restoreAllMocks();
  for (const t of opened.splice(0)) await t.close();
});

/** One run of every folder, waited for; it must end ok. */
async function backUp(s: Pick<Staged, 't' | 'app' | 'cookie'>): Promise<void> {
  const res = await post(s.app, '/api/runs', { scope: { kind: 'all' } }, s.cookie);
  expect(res.statusCode).toBe(202);
  await s.t.queue.idle();
  expect(s.t.runs.get(res.json().runId)!.result).toBe('ok');
}

/**
 * Account, backup password, the target `Lokale Platte`, the folder `name` with FILES, two runs (the second with neu.txt
 * besides), all over the routes. `keep`: the app is not closed after the test (the shared one).
 */
async function stage(options: TestAppOptions = {}, name = 'Dokumente', keep = false): Promise<Staged> {
  const t = makeApp({ restic: true, ...options });
  if (!keep) opened.push(t);
  const app = t.app;
  const cookie = await signedIn(app);
  expect((await post(app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).statusCode).toBe(201);
  const location = path.join(t.dataRoot, 'disk1', 'backup');
  fs.mkdirSync(location, { recursive: true });
  const target = await post(app, '/api/targets', { name: 'Lokale Platte', location }, cookie);
  expect(target.statusCode).toBe(201);
  const docs = path.join(t.sharesRoot, name);
  writeFiles(docs, FILES);
  const item = await post(app, '/api/items/folders', { path: docs, excluded: [] }, cookie);
  expect(item.statusCode).toBe(201);
  await backUp({ t, app, cookie });
  fs.writeFileSync(path.join(docs, 'neu.txt'), 'neu');
  await backUp({ t, app, cookie });
  const targetId: string = target.json().id;
  const itemId: string = item.json().id;
  const base = `/api/restore/targets/${targetId}/folders/${itemId}`;
  const states = await get(app, `${base}/states`, cookie);
  expect(states.statusCode).toBe(200);
  const [newest, old] = states.json().states as StateView[];
  expect(states.json().states).toHaveLength(2);
  return { t, app, cookie, targetId, itemId, docs, base, newest: newest!, old: old! };
}

/** An app without restic, signed in, with a target and a folder of the app that has a pair row there: no state anywhere. */
async function lite(options: TestAppOptions = {}): Promise<Staged & { target: Target }> {
  const t = makeApp(options);
  opened.push(t);
  const app = t.app;
  const cookie = await signedIn(app);
  const location = path.join(t.dataRoot, 'disk1', 'backup');
  fs.mkdirSync(location, { recursive: true });
  const target = t.targets.add({ name: 'Lokale Platte', kind: 'local', location, repoId: 'a'.repeat(64) });
  const docs = path.join(t.sharesRoot, 'Dokumente');
  writeFiles(docs, { 'liesmich.txt': 'x' });
  const item = t.items.addFolder(docs, [], [target.id]);
  t.pairs.ensure(item.id, target.id);
  const state = (id: string): StateView => ({
    id, time: '2026-11-28T03:12:00.000Z', sizeBytes: null, addedBytes: null, files: null, newest: false, leavesSoon: false,
  });
  return {
    t, app, cookie, target, targetId: target.id, itemId: item.id, docs,
    base: `/api/restore/targets/${target.id}/folders/${item.id}`, newest: state('cd'.repeat(32)), old: state('ab'.repeat(32)),
  };
}

/** The runs of a kind, newest first. */
function runsOf(t: TestApp, kind: RunSummary['kind']): StoredRunSummary[] {
  return t.runs.list(100).filter((run) => run.kind === kind);
}

/** What came after the head of a raw answer. */
function bodyOf(text: string): string {
  return text.slice(text.indexOf('\r\n\r\n') + 4);
}

function stepsOf(t: TestApp, runId: string): RunStep[] {
  return t.runs.get(runId)!.steps;
}

/** A download as restic gives it: `bytes` at once, then the end `end` decides (restic's order: the stream ends first). */
function fakeDump(bytes: Buffer, end: Promise<'ok' | Error>): DumpCall {
  const stream = new PassThrough();
  stream.write(bytes);
  const done = end.then((how) => {
    if (how !== 'ok') throw how;
    stream.end();
  });
  done.catch(() => stream.destroy());
  return { stream, done };
}

/** Wraps the leases of the gate, so that a test sees each one left. */
function watchLeases(t: TestApp): ReturnType<typeof vi.fn>[] {
  const leaves: ReturnType<typeof vi.fn>[] = [];
  const enter = t.gate.enter.bind(t.gate);
  vi.spyOn(t.gate, 'enter').mockImplementation(async (targetId, signal) => {
    const lease: Lease = await enter(targetId, signal);
    const leave = vi.fn(() => lease.leave());
    leaves.push(leave);
    return { signal: lease.signal, leave };
  });
  return leaves;
}

/**
 * A GET over a real socket, read until the server closes it, whatever way: the whole answer as text (latin1, byte for
 * byte), and a promise for its first bytes. Without `headers` the request carries no User-Agent.
 */
async function rawGet(
  app: FastifyInstance, url: string, cookie: string, headers: Record<string, string> = {},
): Promise<{ first: Promise<void>; closed: Promise<string>; soFar: () => string }> {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const socket = net.connect(port, '127.0.0.1');
  const first = Promise.withResolvers<void>();
  let data = '';
  socket.setEncoding('latin1');
  socket.on('data', (chunk: string) => {
    data += chunk;
    first.resolve();
  });
  // A reset counts as a close: the test reads what came before it.
  socket.on('error', () => {});
  const closed = new Promise<string>((resolve) => socket.on('close', () => resolve(data)));
  const more = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  socket.write(`GET ${url} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\ncookie: ${cookie}\r\n${more}\r\n`);
  // soFar: what has arrived until now, for a test that acts once certain bytes are there.
  return { first: first.promise, closed, soFar: () => data };
}

const busyBody = { error: { code: 'target_busy', targetName: 'Lokale Platte' } };
const stateGone = { error: { code: 'state_not_found' } };

describe('contentDisposition', () => {
  it('names the download safely for any file name', () => {
    const header = contentDisposition('a"b\nc \u00e4.txt');
    expect(header).not.toMatch(/[\r\n]/);
    const ascii = /filename="([^"]*)"/.exec(header)![1]!;
    expect(ascii).toBe('a_b_c _.txt');
    expect(header).toContain("filename*=UTF-8''a%22b%0Ac%20%C3%A4.txt");
    expect(header.startsWith('attachment; ')).toBe(true);
    // The characters encodeURIComponent leaves are encoded too, the plain ones stay.
    expect(contentDisposition("x'(y)*.txt")).toBe(`attachment; filename="x__y__.txt"; filename*=UTF-8''x%27%28y%29%2A.txt`);
    expect(contentDisposition('Dokumente.zip')).toBe(`attachment; filename="Dokumente.zip"; filename*=UTF-8''Dokumente.zip`);
  });
});

// One target with two states for every test here: those that only read, and those that restore without changing what
// the others read (a new folder; the old place with nothing to replace; the over-cap test puts its files back).
describe('the routes of a folder with two states', { timeout: 120_000 }, () => {
  let s: Staged;
  /** The clock of the previews: it moves only when a test moves it. */
  let clock = Date.now();

  beforeAll(async () => {
    s = await stage({ previews: new PreviewStore(PREVIEW_VALID_MS, () => clock) }, 'Dokumente', true);
  }, 60_000);

  afterAll(async () => {
    await s?.t.close();
  });

  it('lists the folders with their targets and the states newest first', async () => {
    const folders = await get(s.app, '/api/restore/folders', s.cookie);
    expect(folders.statusCode).toBe(200);
    expect(folders.json()).toEqual([{
      itemId: s.itemId, name: 'Dokumente', path: s.docs, enabled: true,
      targets: [{ id: s.targetId, name: 'Lokale Platte', kind: 'local', ticked: true }],
    }]);
    expect(s.newest).toMatchObject({ newest: true, files: 5 });
    expect(s.old).toMatchObject({ newest: false, files: 4 });
    expect((await get(s.app, `/api/restore/targets/${s.targetId}/former`, s.cookie)).json()).toEqual([]);
  });

  it('refuses a malformed id and answers an unknown target or folder with not_found', async () => {
    const malformed = [
      `/api/restore/targets/${s.targetId}/folders/a.b/states`,
      `/api/restore/targets/${s.targetId}/folders/${'x'.repeat(65)}/states`,
      `${s.base}/states/${s.newest.id.slice(1)}/entries?path=%2F`,
      `${s.base}/states/${s.newest.id.toUpperCase()}/entries?path=%2F`,
    ];
    for (const url of malformed) {
      const res = await get(s.app, url, s.cookie);
      expect(res.statusCode, url).toBe(400);
      expect(res.json(), url).toEqual({ error: { code: 'invalid_input' } });
    }
    for (const url of [
      `/api/restore/targets/unbekannt/former`, `/api/restore/targets/unbekannt/folders/${s.itemId}/states`,
      // A removed folder without a state of this server (F-m7).
      `/api/restore/targets/${s.targetId}/folders/gibt-es-nicht/states`,
    ]) {
      const res = await get(s.app, url, s.cookie);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: { code: 'not_found' } });
    }
  });

  it('lists a folder of a state, pages it and refuses a path that leaves it', async () => {
    const root = await get(s.app, `${s.base}/states/${s.newest.id}/entries?path=%2F`, s.cookie);
    expect(root.statusCode).toBe(200);
    expect(root.json()).toMatchObject({ path: '/', total: 4, truncated: false });
    expect(root.json().entries.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining([V, 'liesmich.txt', 'neu.txt']));
    const inside = await get(s.app, `${s.base}/states/${s.newest.id}/entries?path=${encodeURIComponent(`/${V}`)}&offset=1`, s.cookie);
    expect(inside.statusCode).toBe(200);
    expect(inside.json()).toMatchObject({ path: `/${V}`, total: 2 });
    expect(inside.json().entries).toHaveLength(1);
    const missing = await get(s.app, `${s.base}/states/${s.newest.id}/entries?path=%2Fgibt-es-nicht`, s.cookie);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: { code: 'state_path_not_found' } });
    for (const [query, field] of [
      ['path=..', 'path'], ['path=%2F..%2Fx', 'path'], ['path=x', 'path'], ['', 'path'], ['path=%2F&offset=-1', 'offset'],
      ['path=%2F&offset=1.5', 'offset'], ['path=%2F&offset=x', 'offset'],
    ] as const) {
      const res = await get(s.app, `${s.base}/states/${s.newest.id}/entries?${query}`, s.cookie);
      expect(res.statusCode, query).toBe(400);
      expect(res.json(), query).toEqual({ error: { code: 'invalid_input', field } });
    }
  });

  it('searches a state and refuses a query that is too short', async () => {
    const found = await get(s.app, `${s.base}/states/${s.newest.id}/search?q=MIETE`, s.cookie);
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual({ matches: [expect.objectContaining({ path: `/${V}/Miete.pdf`, type: 'file' })], truncated: false });
    for (const q of ['be', '%20%20be%20', '']) {
      const res = await get(s.app, `${s.base}/states/${s.newest.id}/search?q=${q}`, s.cookie);
      expect(res.statusCode, q).toBe(400);
      expect(res.json(), q).toEqual({ error: { code: 'search_too_short' } });
    }
    expect((await get(s.app, `${s.base}/states/${s.newest.id}/search`, s.cookie)).json()).toEqual({ error: { code: 'search_too_short' } });
  });

  it('previews a restore to the old place, which holds every file as it is', async () => {
    const res = await post(s.app, `${s.base}/states/${s.newest.id}/preview`, { paths: [] }, s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      previewId: expect.any(String), restored: 0, updated: 0, unchanged: 5, placeMissing: false, previewFailed: false,
      replaceOffered: true, place: s.docs, skipped: [],
    });
  });

  it('streams a file and a folder as zip and logs a download', async () => {
    const before = runsOf(s.t, 'download').length;
    const file = await get(s.app, `${s.base}/states/${s.newest.id}/download?path=${encodeURIComponent('/liesmich.txt')}`, s.cookie);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('application/octet-stream');
    expect(file.headers['content-disposition']).toBe(`attachment; filename="liesmich.txt"; filename*=UTF-8''liesmich.txt`);
    expect(file.headers['cache-control']).toBe('no-store');
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    expect(file.body).toBe(FILES['liesmich.txt']);

    const folder = await get(s.app, `${s.base}/states/${s.newest.id}/download?path=${encodeURIComponent(`/${V}`)}`, s.cookie);
    expect(folder.statusCode).toBe(200);
    expect(folder.headers['content-type']).toBe('application/zip');
    expect(folder.headers['content-disposition']).toBe(`attachment; filename="Vertr_ge.zip"; filename*=UTF-8''Vertr%C3%A4ge.zip`);
    expect(folder.rawPayload.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(folder.rawPayload.includes(Buffer.from(`${V}/Miete.pdf`))).toBe(true);
    expect(folder.rawPayload.includes(Buffer.from('miete'))).toBe(true);

    const whole = await get(s.app, `${s.base}/states/${s.newest.id}/download?path=%2F`, s.cookie);
    expect(whole.statusCode).toBe(200);
    expect(whole.headers['content-disposition']).toBe(`attachment; filename="Dokumente.zip"; filename*=UTF-8''Dokumente.zip`);
    expect(whole.rawPayload.includes(Buffer.from('Dokumente/liesmich.txt'))).toBe(true);

    const downloads = runsOf(s.t, 'download');
    expect(downloads).toHaveLength(before + 3);
    const [, , first] = downloads;
    expect(first).toMatchObject({ trigger: 'manual', scope: { kind: 'item', itemId: s.itemId }, result: 'ok', itemCount: 1 });
    expect(first!.startedAt).not.toBeNull();
    expect(stepsOf(s.t, first!.id)).toEqual([expect.objectContaining({
      itemName: 'Dokumente', level: 'info', code: 'downloaded',
      data: { path: '/liesmich.txt', bytes: Buffer.byteLength(FILES['liesmich.txt']!), targetName: 'Lokale Platte' },
    })]);
    // The list of the log names the folder.
    const listed = (await get(s.app, '/api/runs', s.cookie)).json() as RunSummary[];
    expect(listed.find((run) => run.id === first!.id)!.scopeName).toBe('Dokumente');

    const missing = await get(s.app, `${s.base}/states/${s.newest.id}/download?path=%2Fgibt-es-nicht.txt`, s.cookie);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: { code: 'state_path_not_found' } });
    expect(runsOf(s.t, 'download')).toHaveLength(before + 3);
    for (const query of ['', 'path=x', 'path=%2F..']) {
      const res = await get(s.app, `${s.base}/states/${s.newest.id}/download?${query}`, s.cookie);
      expect(res.json(), query).toEqual({ error: { code: 'invalid_input', field: 'path' } });
    }
  });

  it('logs a running download as begun', async () => {
    const end = Promise.withResolvers<'ok' | Error>();
    vi.spyOn(ResticClient.prototype, 'dump').mockImplementation(() => fakeDump(Buffer.from('12345'), end.promise));
    const leaves = watchLeases(s.t);
    const download = await rawGet(s.app, `${s.base}/states/${s.newest.id}/download?path=%2Fliesmich.txt`, s.cookie);
    await download.first;
    const [running] = (await get(s.app, '/api/runs?limit=1', s.cookie)).json() as RunSummary[];
    expect(running).toMatchObject({ kind: 'download', result: null, finishedAt: null });
    // Begun, not waiting (F-m13).
    expect(running!.startedAt).not.toBeNull();
    end.resolve('ok');
    const text = await download.closed;
    expect(text).toMatch(/^HTTP\/1\.1 200/);
    expect(bodyOf(text)).toBe('5\r\n12345\r\n0\r\n\r\n');
    expect(s.t.runs.get(running!.id)).toMatchObject({ result: 'ok' });
    expect(stepsOf(s.t, running!.id)[0]).toMatchObject({ code: 'downloaded', data: { bytes: 5 } });
    expect(leaves.length).toBeGreaterThan(0);
    for (const leave of leaves) expect(leave).toHaveBeenCalled();
  });

  // M9 (final review): the lease leaves with restic even when something in sending the download throws.
  it('lets the lease of a download leave with restic even when sending its head throws', async () => {
    vi.spyOn(ResticClient.prototype, 'dump').mockImplementation(() => fakeDump(Buffer.from('12345'), Promise.resolve('ok')));
    const leaves = watchLeases(s.t);
    vi.spyOn(http.ServerResponse.prototype, 'writeHead').mockImplementationOnce(() => {
      throw new Error('kaputt');
    });
    if (!s.app.server.listening) await s.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = s.app.server.address() as AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    try {
      socket.write(`GET ${s.base}/states/${s.newest.id}/download?path=%2Fliesmich.txt HTTP/1.1\r\nhost: 127.0.0.1\r\ncookie: ${s.cookie}\r\n\r\n`);
      // Only the dump is stood in: whatever the route asks restic before it runs for real, and 5 s were too short
      // for that on a machine that runs other suites. The wait ends as soon as the leases have left.
      await vi.waitFor(() => {
        expect(leaves.length).toBeGreaterThan(0);
        for (const leave of leaves) expect(leave).toHaveBeenCalled();
      }, { timeout: 60_000 });
    } finally {
      // Nothing ends the answer whose head failed: the browser goes, so that the app can close.
      socket.destroy();
    }
  });

  it('destroys the connection when a download fails after the headers', async () => {
    // The test ends restic itself, once the bytes have arrived: a timer would race with the head of the answer on a
    // slow machine (the answer was then destroyed before anything went out).
    const end = Promise.withResolvers<'ok' | Error>();
    vi.spyOn(ResticClient.prototype, 'dump').mockImplementation(() => fakeDump(Buffer.from('0123456789'), end.promise));
    const leaves = watchLeases(s.t);
    const download = await rawGet(s.app, `${s.base}/states/${s.newest.id}/download?path=%2Fliesmich.txt`, s.cookie);
    await vi.waitFor(() => expect(download.soFar()).toContain('0123456789'), { timeout: 20_000, interval: 20 });
    end.resolve(new ResticError('dump', 'other', 1, 'kaputt'));
    const text = await download.closed;
    expect(text).toMatch(/^HTTP\/1\.1 200/);
    expect(text).toMatch(/transfer-encoding: chunked/i);
    // No closing chunk: the browser reports a failed download and keeps no cut-off file as complete.
    expect(bodyOf(text)).toBe('a\r\n0123456789\r\n');
    const [failed] = runsOf(s.t, 'download');
    expect(failed).toMatchObject({ result: 'error' });
    expect(stepsOf(s.t, failed!.id)).toEqual([expect.objectContaining({
      code: 'download_failed', level: 'error',
      data: { path: '/liesmich.txt', reason: 'other', targetName: 'Lokale Platte' }, detail: 'kaputt',
    })]);
    expect(s.t.lines).toContain(`Herunterladen ${failed!.id} gescheitert: ResticError (other)`);
    // The lease at the gate is free.
    expect(leaves.length).toBeGreaterThan(0);
    for (const leave of leaves) expect(leave).toHaveBeenCalled();
  });

  it('logs a download whose answer cannot be destroyed after a failure as ended unexpectedly', async () => {
    // The test ends restic itself, once `destroy` is watched: a timer would race with that on a slow machine.
    const end = Promise.withResolvers<'ok' | Error>();
    vi.spyOn(ResticClient.prototype, 'dump').mockImplementation(() => fakeDump(Buffer.from('0123456789'), end.promise));
    const leaves = watchLeases(s.t);
    const download = await rawGet(s.app, `${s.base}/states/${s.newest.id}/download?path=%2Fliesmich.txt`, s.cookie);
    await download.first;
    const destroy = vi.spyOn(http.ServerResponse.prototype, 'destroy').mockImplementationOnce(() => {
      throw new Error('kaputt');
    });
    end.resolve(new ResticError('dump', 'other', 1, 'kaputt'));
    await download.closed;
    expect(destroy).toHaveBeenCalled();
    const [failed] = runsOf(s.t, 'download');
    await vi.waitFor(() => expect(s.t.lines).toContain(`Herunterladen ${failed!.id} unerwartet beendet: Error`));
    expect(s.t.lines.some((line) => line.includes(`Herunterladen ${failed!.id} gescheitert`))).toBe(false);
    for (const leave of leaves) expect(leave).toHaveBeenCalled();
  });

  it('answers target_busy for entries and download while the gate is closed', async () => {
    const downloads = runsOf(s.t, 'download').length;
    const check = vi.spyOn(s.t.targetService, 'checkShared');
    await s.t.gate.close(s.targetId);
    try {
      const at = `${s.base}/states/${s.newest.id}`;
      for (const url of [
        `${at}/entries?path=%2F`, `${at}/download?path=%2Fliesmich.txt`, `${s.base}/states`, `${at}/search?q=miete`,
        `/api/restore/targets/${s.targetId}/former`,
      ]) {
        const res = await get(s.app, url, s.cookie);
        expect(res.statusCode, url).toBe(409);
        expect(res.json(), url).toEqual(busyBody);
      }
      for (const [url, body] of [[`${at}/preview`, { paths: [] }], [`${s.base}/states/check-delete`, { stateIds: [s.old.id] }]] as const) {
        const res = await post(s.app, url, body, s.cookie);
        expect(res.statusCode, url).toBe(409);
        expect(res.json(), url).toEqual(busyBody);
      }
    } finally {
      s.t.gate.open(s.targetId);
    }
    expect(check).not.toHaveBeenCalled();
    expect(runsOf(s.t, 'download')).toHaveLength(downloads);
    expect((await get(s.app, `${s.base}/states/${s.newest.id}/entries?path=%2F`, s.cookie)).statusCode).toBe(200);
  });

  it('refuses paths that leave the folder and too many', async () => {
    const restores = runsOf(s.t, 'restore').length;
    const many = Array.from({ length: 1001 }, (_, i) => `/f${i}`);
    for (const paths of [
      ['/../x'], ['x'], ['/a/'], [`/${'a'.repeat(4096)}`], many, ['/a', '/a'], ['/'], ['/a\u0000'], '/a', [1], null,
    ]) {
      const label = JSON.stringify(paths).slice(0, 40);
      const preview = await post(s.app, `${s.base}/states/${s.newest.id}/preview`, { paths }, s.cookie);
      expect(preview.statusCode, label).toBe(400);
      expect(preview.json(), label).toEqual({ error: { code: 'invalid_input', field: 'paths' } });
      const restore = await post(
        s.app, `${s.base}/states/${s.newest.id}/restore`, { paths, to: { kind: 'original', replace: false } }, s.cookie,
      );
      expect(restore.statusCode, label).toBe(400);
      expect(restore.json(), label).toEqual({ error: { code: 'invalid_input', field: 'paths' } });
    }
    // 1000 is the most.
    const most = await post(s.app, `${s.base}/states/${s.newest.id}/preview`, { paths: many.slice(0, 1000) }, s.cookie);
    expect(most.statusCode).toBe(200);
    for (const to of [
      undefined, null, 'original', { kind: 'original' }, { kind: 'original', replace: 'ja' }, { kind: 'original', replace: true, previewId: 7 },
      { kind: 'folder' }, { kind: 'folder', path: 7 }, { kind: 'folder', path: `/${'a'.repeat(4096)}` }, { kind: 'anders', path: '/' },
    ]) {
      const res = await post(s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], to }, s.cookie);
      expect(res.statusCode, JSON.stringify(to)).toBe(400);
      expect(res.json(), JSON.stringify(to)).toEqual({ error: { code: 'invalid_input', field: 'to' } });
    }
    expect(runsOf(s.t, 'restore')).toHaveLength(restores);
  });

  it('refuses a new folder by the rules of \u201eNeuer Ordner\u201c', async () => {
    const restores = runsOf(s.t, 'restore').length;
    const marked = path.join(s.t.sharesRoot, 'Markiert');
    fs.mkdirSync(marked, { recursive: true });
    writeSkipMarker(marked);
    for (const [dir, status, code] of [
      [s.t.dataRoot, 400, 'folder_not_here'], [s.t.sharesRoot, 400, 'folder_not_here'], ['/', 400, 'path_not_allowed'],
      [marked, 400, 'folder_in_target'], [path.join(s.t.sharesRoot, 'fehlt'), 404, 'path_not_found'],
    ] as const) {
      const res = await post(s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], to: { kind: 'folder', path: dir } }, s.cookie);
      expect(res.statusCode, dir).toBe(status);
      expect(res.json(), dir).toEqual({ error: { code } });
    }
    expect(fs.readdirSync(marked)).toEqual(['.unraid-backup-nicht-sichern']);
    expect(runsOf(s.t, 'restore')).toHaveLength(restores);
  });

  it('ends restic and logs a cancel when the browser leaves mid-download', async () => {
    let given: AbortSignal | undefined;
    vi.spyOn(ResticClient.prototype, 'dump').mockImplementation((_repo, _id, _path, _silence, signal) => {
      given = signal;
      // As restic: the bytes come, then nothing until the end; an abort ends it as cancelled.
      const stream = new PassThrough();
      stream.write(Buffer.from('0123456789'));
      const done = new Promise<void>((_resolve, reject) => {
        const cancel = (): void => reject(new ResticError('dump', 'cancelled', null, ''));
        if (signal?.aborted === true) cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        stream.on('close', cancel);
      });
      done.catch(() => stream.destroy());
      return { stream, done };
    });
    const leaves = watchLeases(s.t);
    const logged = s.t.lines.length;
    if (!s.app.server.listening) await s.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = s.app.server.address() as AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    const firstBytes = new Promise<void>((resolve) => socket.once('data', () => resolve()));
    socket.write(
      `GET ${s.base}/states/${s.newest.id}/download?path=%2Fliesmich.txt HTTP/1.1\r\nhost: 127.0.0.1\r\ncookie: ${s.cookie}\r\n\r\n`,
    );
    await firstBytes;
    // The browser goes.
    socket.destroy();
    await vi.waitFor(() => expect(runsOf(s.t, 'download')[0]!.result).toBe('cancelled'), { timeout: 5000 });
    const [cancelled] = runsOf(s.t, 'download');
    expect(stepsOf(s.t, cancelled!.id)).toEqual([expect.objectContaining({ code: 'cancelled', level: 'warning', data: {} })]);
    // restic was ended, and every lease at the gate has left.
    expect(given?.aborted).toBe(true);
    expect(leaves.length).toBeGreaterThan(0);
    for (const leave of leaves) expect(leave).toHaveBeenCalled();
    // A cancel is no failure: no line of one.
    expect(s.t.lines.slice(logged).some((line) => line.includes('gescheitert'))).toBe(false);
  });

  describe('a ZIP for Windows (Spec E2)', () => {
    const folderUrl = (): string => `${s.base}/states/${s.newest.id}/download?path=${encodeURIComponent(`/${V}`)}`;

    /** The bytes of one file in restic's tar (a PAX header for the name beyond ASCII, then the header and the body), without the tar's end. */
    function tarEntry(name: string, content: string): Buffer {
      return tarOf([{ name: `${V}/${name}`, kind: 'file', content: Buffer.from(content) }]).subarray(0, -1024);
    }

    /** A GET over a real socket that goes once the first bytes came; resolves when it has gone. */
    async function leaveAfterFirstBytes(url: string): Promise<void> {
      if (!s.app.server.listening) await s.app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = s.app.server.address() as AddressInfo;
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      const firstBytes = new Promise<void>((resolve) => socket.once('data', () => resolve()));
      socket.write(`GET ${url} HTTP/1.1\r\nhost: 127.0.0.1\r\ncookie: ${s.cookie}\r\nuser-agent: ${WINDOWS_UA}\r\n\r\n`);
      await firstBytes;
      // The browser stops reading, then goes.
      socket.pause();
      socket.destroy();
    }

    it('asks the reader for Windows names when the browser says Windows', async () => {
      const open = vi.spyOn(s.t.restore, 'openDownload');
      const url = `${s.base}/states/${s.newest.id}/download?path=%2Fliesmich.txt`;
      const windows = await (await rawGet(s.app, url, s.cookie, { 'user-agent': WINDOWS_UA })).closed;
      expect(windows).toMatch(/^HTTP\/1\.1 200/);
      // No User-Agent at all.
      const other = await (await rawGet(s.app, url, s.cookie)).closed;
      expect(other).toMatch(/^HTTP\/1\.1 200/);
      expect(open.mock.calls.map((call) => call[4])).toEqual(['windows', 'as-is']);
    });

    it('sends a ZIP for Windows from a real state', async () => {
      const before = runsOf(s.t, 'download').length;
      const tar = vi.spyOn(ResticClient.prototype, 'dumpTar');
      const zip = vi.spyOn(ResticClient.prototype, 'dumpZip');
      const windows = await s.app.inject({ method: 'GET', url: folderUrl(), headers: { cookie: s.cookie, 'user-agent': WINDOWS_UA } });
      expect(windows.statusCode).toBe(200);
      expect(windows.headers['content-type']).toBe('application/zip');
      expect(windows.headers['content-disposition']).toBe(`attachment; filename="Vertr_ge.zip"; filename*=UTF-8''Vertr%C3%A4ge.zip`);
      expect([tar.mock.calls.length, zip.mock.calls.length]).toEqual([1, 0]);
      // restic's ZIP of the same folder (inject's own User-Agent names no Windows).
      const restics = await get(s.app, folderUrl(), s.cookie);
      expect(restics.statusCode).toBe(200);
      expect([tar.mock.calls.length, zip.mock.calls.length]).toEqual([1, 1]);

      const ours = zipEntries(windows.rawPayload);
      const theirs = zipEntries(restics.rawPayload);
      // No name needs a change: the same names as restic's, and no list.
      expect(ours.map((entry) => entry.name)).toEqual(theirs.map((entry) => entry.name));
      expect(ours.map((entry) => entry.name)).toEqual(expect.arrayContaining([`${V}/Miete.pdf`, `${V}/2024/Strom.pdf`]));
      expect(ours.map((entry) => entry.name)).not.toContain(CHANGED_NAMES_FILE);
      expect(ours.map((entry) => entry.content.toString('base64'))).toEqual(theirs.map((entry) => entry.content.toString('base64')));

      const downloads = runsOf(s.t, 'download');
      expect(downloads).toHaveLength(before + 2);
      const sent = downloads[1]!;
      expect(sent.result).toBe('ok');
      expect(stepsOf(s.t, sent.id)).toEqual([expect.objectContaining({
        code: 'downloaded', data: { path: `/${V}`, bytes: windows.rawPayload.length, targetName: 'Lokale Platte' },
      })]);
    });

    // B6: a folder whose names need a change, through the real route with the real restic. Windows makes CON.txt only
    // through a path that skips its rules, and the twins only in a folder set to tell case apart (fsutil); a name with
    // ':' and '?' only Linux can make on its disk.
    it('sends a ZIP for Windows with changed names and their list from a real state', async (ctx) => {
      const n = await stage({}, 'Namen');
      const stuff = path.join(n.docs, 'Zeug');
      const pictures = path.join(stuff, 'Bilder');
      fs.mkdirSync(pictures, { recursive: true });
      const files: Record<string, string> = { 'Zeug/CON_.txt': 'con\n' };
      const changes: [string, string][] = [['Zeug\\CON_.txt', 'CON.txt']];
      let twins = true;
      if (process.platform === 'win32') {
        fs.writeFileSync(`\\\\?\\${path.join(stuff, 'CON.txt')}`, 'con\n');
        const fsutil = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', pictures, 'enable'], { encoding: 'utf8', windowsHide: true });
        twins = fsutil.status === 0;
      } else {
        fs.writeFileSync(path.join(stuff, 'CON.txt'), 'con\n');
        fs.mkdirSync(path.join(stuff, 'Fotos: 2024'));
        fs.writeFileSync(path.join(stuff, 'Fotos: 2024', 'Bericht: 2026?.txt'), 'bericht\n');
        files['Zeug/Fotos_ 2024/Bericht_ 2026_.txt'] = 'bericht\n';
        changes.push(['Zeug\\Fotos_ 2024', 'Fotos: 2024'], ['Zeug\\Fotos_ 2024\\Bericht_ 2026_.txt', 'Bericht: 2026?.txt']);
      }
      if (twins) {
        fs.writeFileSync(path.join(pictures, 'Foto.jpg'), 'gross\n');
        fs.writeFileSync(path.join(pictures, 'foto.jpg'), 'klein\n');
        expect(fs.readdirSync(pictures).sort()).toEqual(['Foto.jpg', 'foto.jpg']);
        files['Zeug/Bilder/Foto.jpg'] = 'gross\n';
        files['Zeug/Bilder/foto (2).jpg'] = 'klein\n';
        changes.push(['Zeug\\Bilder\\foto (2).jpg', 'foto.jpg']);
      }
      await backUp(n);
      const newest = (await get(n.app, `${n.base}/states`, n.cookie)).json().states[0] as StateView;
      const before = runsOf(n.t, 'download').length;
      const answer = await n.app.inject({
        method: 'GET', url: `${n.base}/states/${newest.id}/download?path=${encodeURIComponent('/Zeug')}`,
        headers: { cookie: n.cookie, 'user-agent': WINDOWS_UA },
      });
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['content-type']).toBe('application/zip');
      const entries = zipEntries(answer.rawPayload);
      // Every name as the rule makes it, the list last and at the top.
      expect(entries.at(-1)!.name).toBe(CHANGED_NAMES_FILE);
      const got = Object.fromEntries(entries.filter((e) => !e.name.endsWith('/') && e.name !== CHANGED_NAMES_FILE)
        .map((e) => [e.name, e.content.toString('utf8')]));
      expect(got).toEqual(files);
      const dirs = entries.filter((e) => e.name.endsWith('/')).map((e) => e.name).sort();
      expect(dirs).toEqual(['Zeug/Bilder/', ...(process.platform === 'win32' ? [] : ['Zeug/Fotos_ 2024/'])]);
      // The list names exactly the changed names, each with its name in the state.
      const lines = entries.at(-1)!.content.toString('utf8').replace(/^\ufeff/u, '').split('\r\n').slice(8, -1);
      const pairs: [string, string][] = [];
      for (let i = 0; i < lines.length; i += 2) pairs.push([lines[i]!, lines[i + 1]!.replace(/^ {4}im Stand: /u, '')]);
      expect(pairs.sort()).toEqual([...changes].sort());
      const downloads = runsOf(n.t, 'download');
      expect(downloads).toHaveLength(before + 1);
      expect(downloads[0]!.result).toBe('ok');
      expect(stepsOf(n.t, downloads[0]!.id)).toEqual([expect.objectContaining({
        code: 'downloaded', data: { path: '/Zeug', bytes: answer.rawPayload.length, targetName: 'Lokale Platte' },
      })]);
      if (!twins) ctx.annotate('fsutil setCaseSensitiveInfo gelang nicht: ohne die Zwillinge Foto.jpg/foto.jpg');
    });

    it('destroys the connection when a ZIP for Windows fails after the headers', async () => {
      // The first entry whole, then the first block of the second: restic fails before the rest.
      // The test ends restic itself, once the first entry has arrived: a timer would race with the head of the answer
      // on a slow machine (the answer was then destroyed before anything went out; so in the run on d4f8475).
      const end = Promise.withResolvers<'ok' | Error>();
      const tar = vi.spyOn(ResticClient.prototype, 'dumpTar').mockImplementation(() => fakeDump(
        Buffer.concat([tarEntry('a.txt', 'a'), tarEntry('b.txt', 'b').subarray(0, 512)]), end.promise,
      ));
      const zip = vi.spyOn(ResticClient.prototype, 'dumpZip');
      const leaves = watchLeases(s.t);
      const download = await rawGet(s.app, folderUrl(), s.cookie, { 'user-agent': WINDOWS_UA });
      await vi.waitFor(
        () => expect(download.soFar()).toContain(Buffer.from(`${V}/a.txt`).toString('latin1')), { timeout: 20_000, interval: 20 },
      );
      end.resolve(new ResticError('dump', 'other', 1, 'kaputt'));
      const text = await download.closed;
      expect(text).toMatch(/^HTTP\/1\.1 200/);
      expect(text).toMatch(/transfer-encoding: chunked/i);
      // The first entry went out, and no closing chunk: the browser keeps no cut-off ZIP as complete.
      expect(bodyOf(text)).toContain(`PK\u0003\u0004`);
      expect(bodyOf(text)).toContain(`${Buffer.from(`${V}/a.txt`).toString('latin1')}`);
      expect(bodyOf(text).endsWith('0\r\n\r\n')).toBe(false);
      expect([tar.mock.calls.length, zip.mock.calls.length]).toEqual([1, 0]);
      const [failed] = runsOf(s.t, 'download');
      await vi.waitFor(() => expect(s.t.runs.get(failed!.id)!.result).toBe('error'));
      expect(stepsOf(s.t, failed!.id)).toEqual([expect.objectContaining({
        code: 'download_failed', level: 'error', data: { path: `/${V}`, reason: 'other', targetName: 'Lokale Platte' }, detail: 'kaputt',
      })]);
      expect(s.t.lines).toContain(`Herunterladen ${failed!.id} gescheitert: ResticError (other)`);
      expect(leaves.length).toBeGreaterThan(0);
      for (const leave of leaves) expect(leave).toHaveBeenCalled();
    });

    it('logs a ZIP for Windows that is too large as download_failed with why zip_too_large', async () => {
      vi.spyOn(s.t.restore, 'openDownload').mockImplementation(async (_ref, _stateId, _rel, signal) => {
        const lease = await s.t.gate.enter(s.targetId, signal);
        const stream = new PassThrough();
        stream.write('PK');
        // As windowsZip: the ZIP is destroyed at once, `done` rejects only once restic has ended, after the answer closed.
        const done = new Promise<void>((_resolve, reject) => {
          setTimeout(() => stream.destroy(), 50);
          setTimeout(() => reject(new WindowsZipError('too_large')), 300);
        });
        return { name: `${V}.zip`, zip: true, call: { stream, done }, lease };
      });
      const text = await (await rawGet(s.app, folderUrl(), s.cookie, { 'user-agent': WINDOWS_UA })).closed;
      expect(bodyOf(text)).toBe('2\r\nPK\r\n');
      const [failed] = runsOf(s.t, 'download');
      await vi.waitFor(() => expect(s.t.runs.get(failed!.id)!.result).toBe('error'));
      expect(stepsOf(s.t, failed!.id)).toEqual([expect.objectContaining({
        code: 'download_failed', level: 'error',
        data: { path: `/${V}`, reason: 'other', targetName: 'Lokale Platte', why: 'zip_too_large', limit: 2_000_000 },
        detail: 'WindowsZipError: zip: too_large',
      })]);
      // The name of the error, and nothing else.
      expect(s.t.lines).toContain(`Herunterladen ${failed!.id} gescheitert: WindowsZipError (too_large)`);
    });

    it('logs a tar of restic that the ZIP for Windows cannot read as download_failed, never as a cancel', async () => {
      // The first entry whole, then a header with a wrong checksum; restic still runs after its stream was ended, until
      // the test ends it (no timer: the order is decided by the test, not by the machine's speed).
      const broken = Buffer.concat([tarEntry('a.txt', 'a'), tarCorrupt(tarEntry('b.txt', 'b'), 148, 0x31)]);
      let resticEnded = false;
      let endRestic = (): void => {};
      vi.spyOn(ResticClient.prototype, 'dumpTar').mockImplementation(() => {
        const stream = new PassThrough();
        stream.write(broken);
        const done = new Promise<void>((_resolve, reject) => {
          endRestic = () => {
            resticEnded = true;
            reject(new ResticError('dump', 'cancelled', null, ''));
          };
        });
        done.catch(() => {});
        return { stream, done };
      });
      const leaves = watchLeases(s.t);
      const text = await (await rawGet(s.app, folderUrl(), s.cookie, { 'user-agent': WINDOWS_UA })).closed;
      expect(bodyOf(text).endsWith('0\r\n\r\n')).toBe(false);
      // The answer is closed, restic still runs: the download's lease (the last one taken) is still held, and it leaves
      // only once restic has ended (Spec E9).
      const download = leaves.at(-1)!;
      expect(resticEnded).toBe(false);
      expect(download).not.toHaveBeenCalled();
      const leave = download.getMockImplementation() as () => void;
      let leftAfterEnd: boolean | null = null;
      download.mockImplementation(() => {
        leftAfterEnd = resticEnded;
        leave();
      });
      // Still held a while later; then restic ends.
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(download).not.toHaveBeenCalled();
      endRestic();
      const [failed] = runsOf(s.t, 'download');
      await vi.waitFor(() => expect(s.t.runs.get(failed!.id)!.result).toBe('error'));
      expect(stepsOf(s.t, failed!.id)).toEqual([expect.objectContaining({
        code: 'download_failed', level: 'error', data: { path: `/${V}`, reason: 'other', targetName: 'Lokale Platte' },
        detail: 'WindowsZipError: zip: tar_format',
      })]);
      expect(s.t.lines).toContain(`Herunterladen ${failed!.id} gescheitert: WindowsZipError (tar_format)`);
      for (const leave of leaves) expect(leave).toHaveBeenCalled();
      expect(leftAfterEnd).toBe(true);
    });

    it('ends restic and logs a cancel when a Windows browser leaves mid-download', async () => {
      let given: AbortSignal | undefined;
      let tarStream: PassThrough | undefined;
      const tar = vi.spyOn(ResticClient.prototype, 'dumpTar').mockImplementation((_repo, _id, _root, _rel, _silence, signal) => {
        given = signal;
        // As restic: the first entry comes, then nothing until the end; an abort or a closed stream ends it as cancelled.
        const stream = new PassThrough();
        tarStream = stream;
        stream.write(tarEntry('a.txt', 'a'));
        const done = new Promise<void>((_resolve, reject) => {
          const cancel = (): void => reject(new ResticError('dump', 'cancelled', null, ''));
          if (signal?.aborted === true) cancel();
          signal?.addEventListener('abort', cancel, { once: true });
          stream.on('close', cancel);
        });
        done.catch(() => stream.destroy());
        return { stream, done };
      });
      const zip = vi.spyOn(ResticClient.prototype, 'dumpZip');
      const leaves = watchLeases(s.t);
      const logged = s.t.lines.length;
      await leaveAfterFirstBytes(folderUrl());
      await vi.waitFor(() => expect(runsOf(s.t, 'download')[0]!.result).toBe('cancelled'), { timeout: 5000 });
      const [cancelled] = runsOf(s.t, 'download');
      expect(stepsOf(s.t, cancelled!.id)).toEqual([expect.objectContaining({ code: 'cancelled', level: 'warning', data: {} })]);
      // restic's stream was ended, and every lease at the gate has left.
      expect(tarStream?.destroyed).toBe(true);
      expect(given?.aborted).toBe(true);
      expect([tar.mock.calls.length, zip.mock.calls.length]).toEqual([1, 0]);
      expect(leaves.length).toBeGreaterThan(0);
      for (const leave of leaves) expect(leave).toHaveBeenCalled();
      expect(s.t.lines.slice(logged).some((line) => line.includes('gescheitert'))).toBe(false);
    });

    // F5: restic ended with 0; what lay in its pipe goes into the ZIP without waiting for the browser. The browser goes
    // while that is handed over: reader_gone, a cancel.
    it('logs a cancel when a Windows browser leaves after restic ended, before it had the whole ZIP', async () => {
      let tarStream: PassThrough | undefined;
      vi.spyOn(ResticClient.prototype, 'dumpTar').mockImplementation(() => {
        // restic has ended with 0. The first entry came out of its pipe; the rest is still on the way when the browser
        // goes (the stand-in holds it back, so the order is decided: the real pipe hands it over chunk by chunk, and a
        // closed connection can come between two of them). It never comes: the ZIP's close ends restic's stream.
        const stream = new PassThrough();
        stream.write(tarEntry('a.txt', 'a'));
        tarStream = stream;
        return { stream, done: Promise.resolve() };
      });
      const open = vi.spyOn(s.t.restore, 'openDownload');
      const leaves = watchLeases(s.t);
      const logged = s.t.lines.length;
      await leaveAfterFirstBytes(folderUrl());
      await vi.waitFor(() => expect(runsOf(s.t, 'download')[0]!.result).toBe('cancelled'), { timeout: 5000 });
      // restic had ended, the ZIP was not whole: the ZIP says its reader went.
      const opened = await (open.mock.results[0]!.value as ReturnType<typeof s.t.restore.openDownload>);
      expect(await opened.call.done.then(() => null, (err: unknown) => err)).toMatchObject({ kind: 'reader_gone' });
      expect(tarStream!.destroyed).toBe(true);
      expect(tarStream!.readableEnded).toBe(false);
      const [cancelled] = runsOf(s.t, 'download');
      expect(stepsOf(s.t, cancelled!.id)).toEqual([expect.objectContaining({ code: 'cancelled', level: 'warning', data: {} })]);
      for (const leave of leaves) expect(leave).toHaveBeenCalled();
      expect(s.t.lines.slice(logged).some((line) => line.includes('gescheitert') || line.includes('unerwartet'))).toBe(false);
    });
  });

  // I2 (final review): a read the browser has left (a search the page replaced, a dialog closed) gives up its place at
  // the gate at once, and its restic ends.
  describe('ends restic and frees the place at the gate when the browser leaves a read', () => {
    /** restic's `method`, held until the signal it got aborts; then ended as restic ends on a cancel. */
    function hang(method: 'listStates' | 'listDir' | 'walkTree' | 'restorePreview'): { signal: () => AbortSignal | undefined; called: Promise<void> } {
      let given: AbortSignal | undefined;
      const called = Promise.withResolvers<void>();
      vi.spyOn(ResticClient.prototype, method).mockImplementation(((...args: unknown[]) => {
        given = args.findLast((arg): arg is AbortSignal => arg instanceof AbortSignal);
        called.resolve();
        return new Promise((_resolve, reject) => {
          const cancel = (): void => reject(new ResticError(method === 'restorePreview' ? 'restore' : method === 'listStates' ? 'snapshots' : 'ls', 'cancelled', null, ''));
          if (given === undefined) return;
          if (given.aborted) cancel();
          given.addEventListener('abort', cancel, { once: true });
        });
      }) as never);
      return { signal: () => given, called: called.promise };
    }

    /** Sends `head` (and `body`) over a real socket, waits until restic is called, and goes. */
    async function leaveWhile(called: Promise<void>, method: 'GET' | 'POST', url: string, body?: object): Promise<void> {
      if (!s.app.server.listening) await s.app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = s.app.server.address() as AddressInfo;
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      const payload = body === undefined ? '' : JSON.stringify(body);
      const extra = body === undefined
        ? ''
        : `x-ub-request: 1\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(payload)}\r\n`;
      socket.write(`${method} ${url} HTTP/1.1\r\nhost: 127.0.0.1\r\ncookie: ${s.cookie}\r\n${extra}\r\n${payload}`);
      await called;
      // The browser goes.
      socket.destroy();
    }

    const cases: [string, 'listStates' | 'listDir' | 'walkTree' | 'restorePreview', 'GET' | 'POST', () => string, object?][] = [
      ['the states', 'listStates', 'GET', () => `${s.base}/states`],
      ['the entries', 'listDir', 'GET', () => `${s.base}/states/${s.newest.id}/entries?path=${encodeURIComponent('/gibt-es-noch-nicht')}`],
      ['a search', 'walkTree', 'GET', () => `${s.base}/states/${s.newest.id}/search?q=miete`],
      ['a preview', 'restorePreview', 'POST', () => `${s.base}/states/${s.newest.id}/preview`, { paths: [] }],
    ];
    it.each(cases)('%s', async (_what, method, verb, url, body) => {
      // The list of states is read anew, not from memory.
      if (method === 'listStates') s.t.events.emit({ type: 'changed', what: 'runs' });
      const leaves = watchLeases(s.t);
      const restic = hang(method);
      await leaveWhile(restic.called, verb, url(), body);
      await vi.waitFor(() => expect(restic.signal()?.aborted).toBe(true), { timeout: 5000 });
      await vi.waitFor(() => {
        expect(leaves.length).toBeGreaterThan(0);
        for (const leave of leaves) expect(leave).toHaveBeenCalled();
      }, { timeout: 5000 });
    });
  });

  it('answers an old place the disk cannot tell about as a folder that is not there', async () => {
    const restores = runsOf(s.t, 'restore').length;
    const lstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'lstat').mockImplementation(async (where, ...rest) => {
      if (path.resolve(String(where)) === path.resolve(s.docs)) {
        throw Object.assign(new Error(`EACCES: permission denied, lstat '${String(where)}'`), { code: 'EACCES', syscall: 'lstat' });
      }
      return lstat(where, ...rest);
    });
    const res = await post(
      s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], to: { kind: 'original', replace: false } }, s.cookie,
    );
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    // The code of the error only: never the message, which names the path.
    expect(s.t.lines.at(-1)).toBe('Ordner lie\u00df sich nicht lesen: EACCES');
    expect(s.t.lines.join('\n')).not.toContain(s.docs);
    expect(runsOf(s.t, 'restore')).toHaveLength(restores);
  });

  it('answers the preview of an old place the disk cannot tell about as a folder that is not there', async () => {
    const lstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'lstat').mockImplementation(async (where, ...rest) => {
      if (path.resolve(String(where)) === path.resolve(s.docs)) {
        throw Object.assign(new Error(`EIO: i/o error, lstat '${String(where)}'`), { code: 'EIO', syscall: 'lstat' });
      }
      return lstat(where, ...rest);
    });
    const logged = s.t.lines.length;
    const res = await post(s.app, `${s.base}/states/${s.newest.id}/preview`, { paths: [] }, s.cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'path_not_found' } });
    // The code of the error only: never the message, which names the path.
    expect(s.t.lines.slice(logged)).toEqual(['Ordner lie\u00df sich nicht lesen: EIO']);
  });

  it('queues a restore and runs it in its turn', async () => {
    const fotos = path.join(s.t.sharesRoot, 'Fotos');
    fs.mkdirSync(fotos);
    // A run that works holds the line: the restore waits for its turn behind it.
    const release = holdCheck();
    const check = vi.spyOn(s.t.targetService, 'check').mockReturnValueOnce(release.promise);
    const backup = await post(s.app, '/api/runs', { scope: { kind: 'all' } }, s.cookie);
    expect(backup.statusCode).toBe(202);
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    const res = await post(
      s.app, `${s.base}/states/${s.old.id}/restore`, { paths: [`/${V}`, '/liesmich.txt'], to: { kind: 'folder', path: fotos } }, s.cookie,
    );
    expect(res.statusCode).toBe(202);
    const { runId } = res.json();
    expect(s.t.runs.get(runId)).toMatchObject({ kind: 'restore', startedAt: null, result: null });
    expect(fs.readdirSync(fotos)).toEqual([]);
    // The run ends without a backup (and without a new state); the restore comes next.
    release.resolve({ reachable: false, freeBytes: null, totalBytes: null });
    await s.t.queue.idle();
    expect(s.t.runs.get(backup.json().runId)).toMatchObject({ result: 'error' });
    expect(s.t.runs.get(runId)).toMatchObject({ kind: 'restore', result: 'ok', scope: { kind: 'item', itemId: s.itemId } });
    const made = path.join(fotos, newFolderName('Dokumente', s.old.time, 1));
    expect(fs.readdirSync(fotos)).toEqual([path.basename(made)]);
    const { 'Steuer/beleg.txt': _left, ...chosen } = FILES;
    expect(contents(made)).toEqual(chosen);
    // The folder it came from is as it was.
    expect(contents(s.docs)).toEqual({ ...FILES, 'neu.txt': 'neu' });
  });

  it('refuses replace without a valid previewId for the same target, state and paths', async () => {
    const restores = runsOf(s.t, 'restore').length;
    const restoreUrl = (stateId: string) => `${s.base}/states/${stateId}/restore`;
    const preview = async (stateId: string, paths: string[]): Promise<string> => {
      const res = await post(s.app, `${s.base}/states/${stateId}/preview`, { paths }, s.cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json().replaceOffered).toBe(true);
      return res.json().previewId;
    };
    const replace = (previewId?: string) => ({ kind: 'original', replace: true, ...(previewId === undefined ? {} : { previewId }) });

    const fresh = await preview(s.newest.id, []);
    const refused: [string, object][] = [
      ['ohne', { paths: [], to: replace() }],
      ['fremd', { paths: [], to: replace(randomUUID()) }],
      ['andere Pfade', { paths: ['/liesmich.txt'], to: replace(fresh) }],
    ];
    for (const [label, body] of refused) {
      const res = await post(s.app, restoreUrl(s.newest.id), body, s.cookie);
      expect(res.statusCode, label).toBe(409);
      expect(res.json(), label).toEqual({ error: { code: 'preview_expired' } });
    }
    const otherState = await post(s.app, restoreUrl(s.old.id), { paths: [], to: replace(fresh) }, s.cookie);
    expect(otherState.json()).toEqual({ error: { code: 'preview_expired' } });
    // Expired by the clock of the store.
    clock += PREVIEW_VALID_MS;
    const expired = await post(s.app, restoreUrl(s.newest.id), { paths: [], to: replace(fresh) }, s.cookie);
    expect(expired.statusCode).toBe(409);
    expect(expired.json()).toEqual({ error: { code: 'preview_expired' } });
    expect(runsOf(s.t, 'restore')).toHaveLength(restores);

    const again = await preview(s.newest.id, []);
    const accepted = await post(s.app, restoreUrl(s.newest.id), { paths: [], to: replace(again) }, s.cookie);
    expect(accepted.statusCode).toBe(202);
    // The run did not ask for a preview of its own in the store: the dialog's is still there.
    await s.t.queue.idle();
    expect(s.t.previews.get(again, { targetId: s.targetId, stateId: s.newest.id, paths: [], place: s.docs })).not.toBeNull();
    const keep = await post(s.app, restoreUrl(s.newest.id), { paths: [], to: { kind: 'original', replace: false } }, s.cookie);
    expect(keep.statusCode).toBe(202);
    await s.t.queue.idle();
    const ran = runsOf(s.t, 'restore');
    expect(ran).toHaveLength(restores + 2);
    expect(ran.slice(0, 2).map((run) => run.result)).toEqual(['ok', 'ok']);
    expect(contents(s.docs)).toEqual({ ...FILES, 'neu.txt': 'neu' });
  });

  // Last here: it changes two files of the old place for a while (and puts them back, with their times).
  it('refuses replace with a preview over the cap', async () => {
    const restores = runsOf(s.t, 'restore').length;
    const changed = ['liesmich.txt', `${V}/Miete.pdf`];
    const before = changed.map((name) => fs.statSync(path.join(s.docs, name)));
    try {
      // Two files in another version than in the state: more than the cap of one (vi.mock above).
      writeFiles(s.docs, { 'liesmich.txt': 'hier ge\u00e4ndert', [`${V}/Miete.pdf`]: 'auch ge\u00e4ndert' });
      const res = await post(s.app, `${s.base}/states/${s.newest.id}/preview`, { paths: [] }, s.cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ previewId: expect.any(String), updated: 2, replaceOffered: false });
      const { previewId } = res.json();
      const replace = await post(
        s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], to: { kind: 'original', replace: true, previewId } }, s.cookie,
      );
      expect(replace.statusCode).toBe(400);
      expect(replace.json()).toEqual({ error: { code: 'invalid_input', field: 'to' } });
      expect(runsOf(s.t, 'restore')).toHaveLength(restores);
      const keep = await post(
        s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], to: { kind: 'original', replace: false, previewId } }, s.cookie,
      );
      expect(keep.statusCode).toBe(202);
      await s.t.queue.idle();
      // Kept: nothing was replaced.
      expect(contents(s.docs)['liesmich.txt']).toBe('hier ge\u00e4ndert');
    } finally {
      writeFiles(s.docs, { 'liesmich.txt': FILES['liesmich.txt']!, [`${V}/Miete.pdf`]: FILES[`${V}/Miete.pdf`]! });
      changed.forEach((name, i) => fs.utimesSync(path.join(s.docs, name), before[i]!.atime, before[i]!.mtime));
    }
  });
});

describe('deleting states', { timeout: 120_000 }, () => {
  it("counts a wrong password when deleting in the login's throttle", async () => {
    const { app, cookie, base, old: { id: old }, t } = await lite();
    const lines = t.lines;
    for (let i = 0; i < 5; i++) {
      const res = await post(app, `${base}/states/delete`, { stateIds: [old], name: 'Dokumente', password: 'falsch-falsch-1', emptyConfirmed: false }, cookie);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'bad_credentials' } });
    }
    const login = await post(app, '/api/login', { username: 'chef', password: 'langes-passwort-1' });
    expect(login.statusCode).toBe(429);                      // dieselbe Bremse
    expect(lines.join('\n')).toContain('Fehlgeschlagene Best\u00e4tigung beim L\u00f6schen von St\u00e4nden von');
    expect(lines.join('\n')).not.toContain('falsch-falsch-1');
    expect(t.runs.list(10)).toEqual([]);
  });

  it('refuses a throttled attempt before any call at the target', async () => {
    const { app, cookie, base, old: { id: old }, t } = await lite();
    const checkSpy = vi.spyOn(t.targetService, 'check');
    const forgetSpy = vi.spyOn(ResticClient.prototype, 'forgetStates');
    for (let i = 0; i < 5; i++) await post(app, '/api/login', { username: 'chef', password: 'falsch-falsch-1' });
    const throttled = await post(app, `${base}/states/delete`, { stateIds: [old], name: 'Dokumente', password: 'langes-passwort-1', emptyConfirmed: false }, cookie);
    expect(throttled.statusCode).toBe(429);
    expect(throttled.json()).toMatchObject({ error: { code: 'too_many_attempts' } });
    expect(checkSpy).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it('checks form, then name, then password, each without work at the target', async () => {
    const { app, cookie, base, old: { id: old }, newest: { id: newest }, t } = await lite();
    const check = vi.spyOn(t.targetService, 'check');
    const forget = vi.spyOn(ResticClient.prototype, 'forgetStates');
    const exclusive = vi.spyOn(t.queue, 'exclusive');
    const send = (body: object) => post(app, `${base}/states/delete`, body, cookie);
    const wrongAll = { name: 'Fotos', password: 'falsch-falsch-1', emptyConfirmed: false };
    // Form first: whatever else is wrong.
    for (const stateIds of [
      [], [old.slice(1)], [old.toUpperCase()], [`${old}0`], [old, old], Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0')),
      old, null, [7],
    ]) {
      const res = await send({ ...wrongAll, stateIds });
      expect(res.statusCode, JSON.stringify(stateIds).slice(0, 40)).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'stateIds' } });
    }
    for (const emptyConfirmed of [undefined, 'true', 1, null]) {
      const res = await send({ ...wrongAll, stateIds: [old], emptyConfirmed });
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'emptyConfirmed' } });
    }
    // 100 are the most.
    const hundred = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(64, '0'));
    expect((await send({ ...wrongAll, stateIds: hundred })).json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    // Then the name: a typo costs no attempt.
    for (const name of ['Fotos', 'dokumente', 'Dokumente ', '', undefined, 7]) {
      for (let i = 0; i < 5; i++) {
        const res = await send({ ...wrongAll, name, stateIds: [old, newest] });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
      }
    }
    expect(t.ipThrottle.check('ip:127.0.0.1')).toEqual({ allowed: true });
    expect(t.globalThrottle.check('all')).toEqual({ allowed: true });
    // Then the password.
    const wrong = await send({ ...wrongAll, name: 'Dokumente', stateIds: [old] });
    expect(wrong.statusCode).toBe(401);
    for (const password of [undefined, 7, '']) {
      expect((await send({ ...wrongAll, name: 'Dokumente', password, stateIds: [old] })).statusCode).toBe(401);
    }
    expect(check).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(exclusive).not.toHaveBeenCalled();
    expect(t.runs.list(10)).toEqual([]);
  });

  // M11 (final review): a state of another server (or of this one under a former name) is never deleted; the answer says
  // so with a code of its own, so the dialog does not send the owner into reloading the list.
  it('answers states_other_host from check-delete and from the deletion when a ticked state is of another server', async () => {
    const { app, cookie, base, old: { id: old }, newest: { id: newest }, t, itemId } = await lite();
    for (const how of ['check', 'checkShared'] as const) {
      vi.spyOn(t.targetService, how).mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    }
    const tags = ['kind-folder', `item-${itemId}`, 'name-dokumente'];
    const ours = { id: newest, time: '2026-11-29T03:00:00Z', tags, paths: ['/mnt/user/Dokumente'], host: t.restore.hostName(), summary: null };
    const theirs = { ...ours, id: old, time: '2026-11-22T03:00:00Z', host: 'anderer-server' };
    vi.spyOn(ResticClient.prototype, 'listStates').mockResolvedValue([ours, theirs]);
    vi.spyOn(ResticClient.prototype, 'unlock').mockResolvedValue(undefined as never);
    const forget = vi.spyOn(ResticClient.prototype, 'forgetStates');

    const checked = await post(app, `${base}/states/check-delete`, { stateIds: [old] }, cookie);
    expect(checked.statusCode).toBe(409);
    expect(checked.json()).toEqual({ error: { code: 'states_other_host' } });
    const deleted = await post(app, `${base}/states/delete`, { stateIds: [old], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false }, cookie);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json()).toEqual({ error: { code: 'states_other_host' } });
    expect(forget).not.toHaveBeenCalled();
    // A state that is simply gone is still states_changed.
    const gone = await post(app, `${base}/states/check-delete`, { stateIds: ['0'.repeat(64)] }, cookie);
    expect(gone.json()).toEqual({ error: { code: 'states_changed' } });
  });

  it('answers busy beside a run and upload_yielding when a first upload does not make room', async () => {
    const s = await lite();
    expect((await post(s.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, s.cookie)).statusCode).toBe(201);
    const release = holdCheck();
    const check = vi.spyOn(s.t.targetService, 'check').mockReturnValueOnce(release.promise);
    const forget = vi.spyOn(ResticClient.prototype, 'forgetStates');
    const run = await post(s.app, '/api/runs', { scope: { kind: 'all' } }, s.cookie);
    expect(run.statusCode).toBe(202);
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    const body = { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false };
    const busy = await post(s.app, `${s.base}/states/delete`, body, s.cookie);
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: { code: 'busy' } });
    const checking = await post(s.app, `${s.base}/states/check-delete`, { stateIds: [s.old.id] }, s.cookie);
    expect(checking.statusCode).toBe(409);
    expect(checking.json()).toEqual({ error: { code: 'busy' } });
    expect(check).toHaveBeenCalledTimes(1);
    release.resolve({ reachable: false, freeBytes: null, totalBytes: null });
    await s.t.queue.idle();

    vi.spyOn(s.t.queue, 'exclusive').mockImplementation(() => Promise.reject(new YieldTimeoutError()));
    const yielding = await post(s.app, `${s.base}/states/delete`, body, s.cookie);
    expect(yielding.statusCode).toBe(409);
    expect(yielding.json()).toEqual({ error: { code: 'upload_yielding' } });
    expect(forget).not.toHaveBeenCalled();
    expect(runsOf(s.t, 'delete_states')).toEqual([]);
  });

  // A2 Minor 1: a check that makes room is no upload.
  it('answers check_yielding when a check that makes room does not end in time', async () => {
    const s = await lite();
    const forget = vi.spyOn(ResticClient.prototype, 'forgetStates');
    vi.spyOn(s.t.queue, 'exclusive').mockImplementation(() => Promise.reject(new YieldTimeoutError('check')));
    const body = { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false };
    const res = await post(s.app, `${s.base}/states/delete`, body, s.cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'check_yielding' } });
    expect(forget).not.toHaveBeenCalled();
  });

  it('check-delete says uploadWillYield only while a first upload makes room, never while a check does', async () => {
    const { app, cookie, base, old: { id: old }, newest: { id: newest }, t, itemId } = await lite();
    for (const how of ['check', 'checkShared'] as const) {
      vi.spyOn(t.targetService, how).mockResolvedValue({ reachable: true, freeBytes: null, totalBytes: null });
    }
    const tags = ['kind-folder', `item-${itemId}`, 'name-dokumente'];
    const ours = { id: newest, time: '2026-11-29T03:00:00Z', tags, paths: ['/mnt/user/Dokumente'], host: t.restore.hostName(), summary: null };
    vi.spyOn(ResticClient.prototype, 'listStates').mockResolvedValue([ours, { ...ours, id: old, time: '2026-11-22T03:00:00Z' }]);
    vi.spyOn(ResticClient.prototype, 'unlock').mockResolvedValue(undefined as never);
    const state = vi.spyOn(t.queue, 'exclusiveState');
    const asked = async (): Promise<unknown> => {
      const res = await post(app, `${base}/states/check-delete`, { stateIds: [old] }, cookie);
      expect(res.json()).toMatchObject({ remaining: 1 });
      expect(res.statusCode).toBe(200);
      return res.json().uploadWillYield;
    };
    state.mockReturnValue('after_check');
    expect(await asked()).toBe(false);
    state.mockReturnValue('after_yield');
    expect(await asked()).toBe(true);
    state.mockReturnValue('free');
    expect(await asked()).toBe(false);
  });

  // B1 C1, A1 Minor 5: another server writes into a taken-over target under the same entry ids and host; this server
  // deletes no state there. Listing and restoring stay.
  it('refuses check-delete and the deletion with target_taken_over at a taken-over target, and still lists and restores', async () => {
    const s = await stage();
    s.t.targets.takenOver(s.targetId, '2026-12-09T02:00:00.000Z', 'andere-installation');
    const forget = vi.spyOn(ResticClient.prototype, 'forgetStates');
    const exclusive = vi.spyOn(s.t.queue, 'exclusive');
    const checked = await post(s.app, `${s.base}/states/check-delete`, { stateIds: [s.old.id] }, s.cookie);
    expect(checked.statusCode).toBe(409);
    expect(checked.json()).toEqual({ error: { code: 'target_taken_over' } });
    const body = { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false };
    const deleted = await post(s.app, `${s.base}/states/delete`, body, s.cookie);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json()).toEqual({ error: { code: 'target_taken_over' } });
    expect(exclusive).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(runsOf(s.t, 'delete_states')).toEqual([]);
    // Both states are still there, and listed.
    const states = await get(s.app, `${s.base}/states`, s.cookie);
    expect(states.statusCode).toBe(200);
    expect((states.json().states as StateView[]).map((one) => one.id)).toEqual([s.newest.id, s.old.id]);
    // A restore stays allowed.
    const fotos = path.join(s.t.sharesRoot, 'Fotos');
    fs.mkdirSync(fotos);
    const restored = await post(s.app, `${s.base}/states/${s.old.id}/restore`, { paths: ['/liesmich.txt'], to: { kind: 'folder', path: fotos } }, s.cookie);
    expect(restored.statusCode).toBe(202);
    await s.t.queue.idle();
    expect(s.t.runs.get(restored.json().runId)).toMatchObject({ kind: 'restore', result: 'ok' });
  });

  it('refuses the deletion when the target was taken over while the work waited for room', async () => {
    const s = await lite();
    const original = s.t.queue.exclusive.bind(s.t.queue);
    // The run that made room found the target taken over when it saved the settings there, before the work began.
    vi.spyOn(s.t.queue, 'exclusive').mockImplementation((work, options) => {
      s.t.targets.takenOver(s.targetId, '2026-12-09T02:00:00.000Z', 'andere-installation');
      return original(work, options);
    });
    const check = vi.spyOn(s.t.targetService, 'check');
    const forget = vi.spyOn(ResticClient.prototype, 'forgetStates');
    const body = { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false };
    const res = await post(s.app, `${s.base}/states/delete`, body, s.cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'target_taken_over' } });
    expect(check).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(runsOf(s.t, 'delete_states')).toEqual([]);
  });

  it('deletes a state with the right name and password and answers what remains', async () => {
    const s = await stage();
    const checked = await post(s.app, `${s.base}/states/check-delete`, { stateIds: [s.old.id] }, s.cookie);
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toEqual({
      remaining: 1, emptiesTarget: false, uploadWillYield: false, others: [], noneLeftAnywhere: false,
      times: [new Date(s.old.time).toISOString()],
    });
    const all = await post(s.app, `${s.base}/states/check-delete`, { stateIds: [s.newest.id, s.old.id] }, s.cookie);
    expect(all.json()).toMatchObject({ remaining: 0, emptiesTarget: true, noneLeftAnywhere: true });
    expect((await post(s.app, `${s.base}/states/check-delete`, { stateIds: ['0'.repeat(64)] }, s.cookie)).json())
      .toEqual({ error: { code: 'states_changed' } });
    // check-delete changes nothing.
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states).toHaveLength(2);
    expect(s.t.restore.cachedCount(s.targetId, s.itemId)).toBe(2);

    const res = await post(
      s.app, `${s.base}/states/delete`,
      { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false }, s.cookie,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    // The list as cached before is gone: the deletion told the service.
    expect(s.t.restore.cachedCount(s.targetId, s.itemId)).toBeNull();
    const states = (await get(s.app, `${s.base}/states`, s.cookie)).json().states as StateView[];
    expect(states.map((state) => state.id)).toEqual([s.newest.id]);
    // The password is nowhere: not in the log, the answer or a step.
    const [deletion] = runsOf(s.t, 'delete_states');
    expect(deletion).toMatchObject({ result: 'ok' });
    const steps = JSON.stringify(stepsOf(s.t, deletion!.id));
    expect(steps).toContain('state_deleted');
    for (const text of [steps, s.t.lines.join('\n'), res.body]) expect(text).not.toContain(ACCOUNT_PASSWORD);
    // The last state only with emptyConfirmed.
    const last = await post(
      s.app, `${s.base}/states/delete`,
      { stateIds: [s.newest.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false }, s.cookie,
    );
    expect(last.statusCode).toBe(409);
    expect(last.json()).toEqual({ error: { code: 'last_state_unconfirmed' } });
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states).toHaveLength(1);
  });

  it('answers state_not_found everywhere once the state is gone', async () => {
    const s = await stage();
    const at = `${s.base}/states/${s.old.id}`;
    // The first window has opened the old state.
    expect((await get(s.app, `${at}/entries?path=%2F`, s.cookie)).statusCode).toBe(200);
    // The second window deletes it.
    const deleted = await post(
      s.app, `${s.base}/states/delete`,
      { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false }, s.cookie,
    );
    expect(deleted.statusCode).toBe(200);
    const downloads = runsOf(s.t, 'download').length;
    for (const url of [`${at}/entries?path=%2F`, `${at}/search?q=miete`, `${at}/download?path=%2Fliesmich.txt`]) {
      const res = await get(s.app, url, s.cookie);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual(stateGone);
    }
    const preview = await post(s.app, `${at}/preview`, { paths: [] }, s.cookie);
    expect(preview.statusCode).toBe(404);
    expect(preview.json()).toEqual(stateGone);
    const fotos = path.join(s.t.sharesRoot, 'Fotos');
    fs.mkdirSync(fotos);
    for (const to of [{ kind: 'original', replace: false }, { kind: 'folder', path: fotos }]) {
      const restore = await post(s.app, `${at}/restore`, { paths: [], to }, s.cookie);
      expect(restore.statusCode).toBe(404);
      expect(restore.json()).toEqual(stateGone);
    }
    const again = await post(
      s.app, `${s.base}/states/delete`,
      { stateIds: [s.old.id], name: 'Dokumente', password: ACCOUNT_PASSWORD, emptyConfirmed: false }, s.cookie,
    );
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: { code: 'states_changed' } });
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states).toHaveLength(1);
    expect(runsOf(s.t, 'restore')).toEqual([]);
    expect(runsOf(s.t, 'download')).toHaveLength(downloads);
    expect(fs.readdirSync(fotos)).toEqual([]);
  });

  it("keeps restic's text of a target over the internet out of a failed download", async () => {
    const s = await lite();
    const box = s.t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64) });
    s.t.pairs.ensure(s.itemId, box.id);
    vi.spyOn(s.t.restore, 'openDownload').mockImplementation(async (_ref, _stateId, _rel, signal) => {
      const lease = await s.t.gate.enter(box.id, signal);
      const call = fakeDump(Buffer.from('0123456789'), new Promise((resolve) => setTimeout(
        () => resolve(new ResticError('dump', 'other', 1, 'sftp://u1:geheim@host')), 100,
      )));
      return { name: 'Miete.pdf', zip: false, call, lease };
    });
    const url = `/api/restore/targets/${box.id}/folders/${s.itemId}/states/${s.old.id}/download?path=${encodeURIComponent(`/${V}/Miete.pdf`)}`;
    const text = await (await rawGet(s.app, url, s.cookie)).closed;
    expect(text).toMatch(/^HTTP\/1\.1 200/);
    expect(bodyOf(text)).toBe('a\r\n0123456789\r\n');
    const [failed] = runsOf(s.t, 'download');
    expect(failed).toMatchObject({ result: 'error' });
    expect(stepsOf(s.t, failed!.id)).toEqual([expect.objectContaining({
      code: 'download_failed', data: { path: `/${V}/Miete.pdf`, reason: 'other', targetName: 'Storage Box' }, detail: null,
    })]);
    const logged = s.t.lines.join('\n');
    expect(logged).toContain('gescheitert: ResticError (other)');
    expect(logged).not.toContain('geheim');
    expect(logged).not.toContain('host');
    expect(JSON.stringify(s.t.runs.get(failed!.id))).not.toContain('geheim');
  });

  it('keeps the ZIP\'s own words for a target over the internet, and names its kind in the log', async () => {
    // B5: the message of a WindowsZipError is `zip: <kind>` and holds no word of restic, so the step keeps it for every
    // target; the line of the log names the kind.
    const s = await lite();
    const box = s.t.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64) });
    s.t.pairs.ensure(s.itemId, box.id);
    vi.spyOn(s.t.restore, 'openDownload').mockImplementation(async (_ref, _stateId, _rel, signal) => {
      const lease = await s.t.gate.enter(box.id, signal);
      const stream = new PassThrough();
      stream.write('PK');
      // As windowsZip: the ZIP is destroyed at once, `done` rejects once restic has ended.
      const done = new Promise<void>((_resolve, reject) => {
        setTimeout(() => stream.destroy(), 50);
        setTimeout(() => reject(new WindowsZipError('tar_format', { cause: new ResticError('dump', 'other', 1, 'sftp://u1:geheim@host') })), 300);
      });
      return { name: `${V}.zip`, zip: true, call: { stream, done }, lease };
    });
    const url = `/api/restore/targets/${box.id}/folders/${s.itemId}/states/${s.old.id}/download?path=${encodeURIComponent(`/${V}`)}`;
    const text = await (await rawGet(s.app, url, s.cookie, { 'user-agent': WINDOWS_UA })).closed;
    expect(bodyOf(text)).toBe('2\r\nPK\r\n');
    const [failed] = runsOf(s.t, 'download');
    await vi.waitFor(() => expect(s.t.runs.get(failed!.id)!.result).toBe('error'));
    expect(stepsOf(s.t, failed!.id)).toEqual([expect.objectContaining({
      code: 'download_failed', data: { path: `/${V}`, reason: 'other', targetName: 'Storage Box' }, detail: 'WindowsZipError: zip: tar_format',
    })]);
    expect(s.t.lines).toContain(`Herunterladen ${failed!.id} gescheitert: WindowsZipError (tar_format)`);
    const logged = s.t.lines.join('\n');
    expect(logged).not.toContain('geheim');
    expect(JSON.stringify(s.t.runs.get(failed!.id))).not.toContain('geheim');
  });
});

// One folder `ub-test` with two states, removed from the app with \u201eBackups behalten": every test here works on its
// states by the id of its tag. Each restores into a parent of its own; the deletions come last.
describe('a removed folder', { timeout: 120_000 }, () => {
  let s: Staged;

  beforeAll(async () => {
    s = await stage({}, 'ub-test', true);
    expect((await del(s.app, `/api/items/${s.itemId}`, s.cookie)).statusCode).toBe(204);
  }, 60_000);

  afterAll(async () => {
    await s?.t.close();
  });

  it('titles the run of a removed folder with its derived name', async () => {
    const back = path.join(s.t.sharesRoot, 'Zur\u00fcck 1');
    fs.mkdirSync(back);
    const restore = await post(s.app, `${s.base}/states/${s.old.id}/restore`, { paths: [], to: { kind: 'folder', path: back } }, s.cookie);
    expect(restore.statusCode).toBe(202);
    await s.t.queue.idle();
    const download = await get(s.app, `${s.base}/states/${s.old.id}/download?path=%2Fliesmich.txt`, s.cookie);
    expect(download.statusCode).toBe(200);
    const listed = (await get(s.app, '/api/runs', s.cookie)).json() as RunSummary[];
    // First in its describe: exactly these two, the newest first.
    expect(listed.filter((run) => run.kind === 'restore' || run.kind === 'download').map((run) => [run.kind, run.result, run.scopeName]))
      .toEqual([['download', 'ok', 'ub-test'], ['restore', 'ok', 'ub-test']]);
    const [downloaded] = runsOf(s.t, 'download');
    const named = [downloaded!.id, restore.json().runId].map((id) => listed.find((run) => run.id === id)!);
    expect(named.map((run) => [run.kind, run.result, run.scopeName])).toEqual([['download', 'ok', 'ub-test'], ['restore', 'ok', 'ub-test']]);
    expect(contents(path.join(back, newFolderName('ub-test', s.old.time, 1)))).toEqual(FILES);
    // A backup of a folder the app no longer knows stays without a name.
    expect(listed.filter((run) => run.kind === 'backup').every((run) => run.scopeName === null)).toBe(true);
  });

  it('lets a removed folder be listed, restored and deleted with its derived name', async () => {
    const former = await get(s.app, `/api/restore/targets/${s.targetId}/former`, s.cookie);
    expect(former.statusCode).toBe(200);
    expect(former.json()).toEqual([{ itemId: s.itemId, name: 'ub-test', path: s.docs, states: 2 }]);
    // The same routes, by the id of its tag.
    const states = (await get(s.app, `${s.base}/states`, s.cookie)).json().states as StateView[];
    expect(states.map((state) => state.id)).toEqual([s.newest.id, s.old.id]);
    expect(states.every((state) => !state.leavesSoon)).toBe(true);
    const back = path.join(s.t.sharesRoot, 'Zur\u00fcck 2');
    fs.mkdirSync(back);
    const restore = await post(s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: ['/neu.txt'], to: { kind: 'folder', path: back } }, s.cookie);
    expect(restore.statusCode).toBe(202);
    await s.t.queue.idle();
    expect(s.t.runs.get(restore.json().runId)).toMatchObject({ result: 'ok' });
    expect(contents(path.join(back, newFolderName('ub-test', s.newest.time, 1)))).toEqual({ 'neu.txt': 'neu' });

    const body = { stateIds: [s.old.id], password: ACCOUNT_PASSWORD, emptyConfirmed: false };
    const other = await post(s.app, `${s.base}/states/delete`, { ...body, name: 'Fotos' }, s.cookie);
    expect(other.statusCode).toBe(400);
    expect(other.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states).toHaveLength(2);
    const empty = await post(s.app, `${s.base}/states/delete`, { ...body, name: '' }, s.cookie);
    expect(empty.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    const deleted = await post(s.app, `${s.base}/states/delete`, { ...body, name: 'ub-test' }, s.cookie);
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states.map((state: StateView) => state.id)).toEqual([s.newest.id]);
  });

  it('checks the states fresh before a deletion, not from the list read before', async () => {
    // The list as the page read it: cached by the service.
    const listed = (await get(s.app, `${s.base}/states`, s.cookie)).json().states as StateView[];
    const [first] = listed;
    expect(s.t.restore.cachedCount(s.targetId, s.itemId)).toBe(listed.length);
    // Behind the app's back the state goes from the target.
    const target = s.t.targets.get(s.targetId)!;
    const repo = s.t.targetService.access(target);
    const forgot = runResticForTest(testResticBinary(), ['forget', '--no-cache', `--repo=${repo.location}`, first!.id], {
      PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile,
    });
    expect(forgot.status).toBe(0);
    // The cache still lists it: only a fresh read can tell.
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states.map((state: StateView) => state.id)).toContain(first!.id);
    const checked = await post(s.app, `${s.base}/states/check-delete`, { stateIds: [first!.id] }, s.cookie);
    expect(checked.statusCode).toBe(409);
    expect(checked.json()).toEqual({ error: { code: 'states_changed' } });
  });
});

describe('a container and a folder named nextcloud in one target', { timeout: 180_000 }, () => {
  let s: Staged;
  let cid: string;
  let cbase: string;
  let appDir: string;
  let confFile: string;
  let containerStates: StateView[];

  beforeAll(async () => {
    s = await stage({}, 'nextcloud', true);
    const { t } = s;
    // The container: an item made as a folder, turned into one of kind docker, with two states of two paths.
    const dummy = path.join(t.sharesRoot, 'dummy');
    fs.mkdirSync(dummy);
    const made = t.items.addFolder(dummy, [], [s.targetId]);
    cid = made.id;
    (t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'docker', ref = 'nextcloud', name = 'nextcloud' where id = ?").run(cid);
    t.pairs.ensure(cid, s.targetId);
    cbase = `/api/restore/targets/${s.targetId}/folders/${cid}`;
    appDir = path.join(t.dataRoot, 'disk2', 'appdata', 'nextcloud');
    confFile = path.join(t.dataRoot, 'disk2', 'appdata', 'nextcloud.conf');
    const client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
    const repo = t.targetService.access(t.targets.get(s.targetId)!);
    for (const round of ['eins', 'zwei']) {
      writeFiles(appDir, { 'a.txt': round, 'daten/b.txt': 'bbb' });
      fs.writeFileSync(confFile, `conf-${round}`);
      await client.backup(repo, { paths: [appDir, confFile], excludes: [], tags: ['kind-docker', `item-${cid}`, 'name-x'], host: t.restore.hostName() });
    }
    const states = await get(s.app, `${cbase}/states`, s.cookie);
    expect(states.statusCode).toBe(200);
    containerStates = states.json().states;
  }, 120_000);

  afterAll(async () => {
    await s?.t.close();
  });

  it('lists the container after the folders, and each sees only its own states', async () => {
    const list = (await get(s.app, '/api/restore/folders', s.cookie)).json() as { itemId: string; name: string; container?: true; path: string }[];
    expect(list.map((row) => [row.itemId, row.container ?? false, row.path === ''])).toEqual([[s.itemId, false, false], [cid, true, true]]);
    expect(containerStates).toHaveLength(2);
    const folderStates = (await get(s.app, `${s.base}/states`, s.cookie)).json().states as StateView[];
    expect(folderStates).toHaveLength(2);
    expect(folderStates.map((state) => state.id).filter((id) => containerStates.some((one) => one.id === id))).toEqual([]);
  });

  it('roots lists each saved path with kind and type', async () => {
    const res = await get(s.app, `/api/restore/folders/${cid}/states/${containerStates[0]!.id}/roots?targetId=${s.targetId}`, s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ roots: [{ path: appDir, kind: 'path', type: 'dir' }, { path: confFile, kind: 'path', type: 'file' }] });
    // A folder has no roots; an unknown target or entry is not found.
    expect((await get(s.app, `/api/restore/folders/${s.itemId}/states/${s.newest.id}/roots?targetId=${s.targetId}`, s.cookie)).statusCode).toBe(404);
    expect((await get(s.app, `/api/restore/folders/${cid}/states/${containerStates[0]!.id}/roots?targetId=nie`, s.cookie)).statusCode).toBe(404);
    expect((await get(s.app, `/api/restore/folders/${cid}/states/${containerStates[0]!.id}/roots`, s.cookie)).statusCode).toBe(400);
  });

  it('reads under a root, and refuses a missing, a foreign or (for a folder) any root', async () => {
    const id = containerStates[0]!.id;
    const ok = await get(s.app, `${cbase}/states/${id}/entries?path=%2F&root=${encodeURIComponent(appDir)}`, s.cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().entries.map((entry: { name: string }) => entry.name).sort()).toEqual(['a.txt', 'daten']);
    const found = await get(s.app, `${cbase}/states/${id}/search?q=b.txt&root=${encodeURIComponent(appDir)}`, s.cookie);
    expect(found.json().matches.map((m: { path: string }) => m.path)).toEqual(['/daten/b.txt']);
    const invalid = { error: { code: 'invalid_input', field: 'root' } };
    for (const url of [
      `${cbase}/states/${id}/entries?path=%2F`,
      `${cbase}/states/${id}/entries?path=%2F&root=${encodeURIComponent(path.join(s.t.dataRoot, 'anderswo'))}`,
      `${cbase}/states/${id}/search?q=b.txt`,
      `${s.base}/states/${s.newest.id}/entries?path=%2F&root=${encodeURIComponent(s.docs)}`,
      `${s.base}/states/${s.newest.id}/download?path=%2F&root=${encodeURIComponent(s.docs)}`,
    ]) {
      const res = await get(s.app, url, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, invalid]);
    }
    const preview = await post(s.app, `${s.base}/states/${s.newest.id}/preview`, { paths: [], root: s.docs }, s.cookie);
    expect([preview.statusCode, preview.json()]).toEqual([400, invalid]);
    const noRoot = await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], to: { kind: 'original', replace: false } }, s.cookie);
    expect([noRoot.statusCode, noRoot.json()]).toEqual([400, invalid]);
  });

  it('downloads a root at "/": the folder as a ZIP named after it, a file as itself', async () => {
    const id = containerStates[0]!.id;
    const zip = await get(s.app, `${cbase}/states/${id}/download?path=%2F&root=${encodeURIComponent(appDir)}`, s.cookie);
    expect(zip.statusCode).toBe(200);
    expect(String(zip.headers['content-disposition'])).toContain('nextcloud.zip');
    const file = await get(s.app, `${cbase}/states/${id}/download?path=%2F&root=${encodeURIComponent(confFile)}`, s.cookie);
    expect(file.statusCode).toBe(200);
    expect(file.body).toBe('conf-zwei');
    expect(String(file.headers['content-disposition'])).toContain('nextcloud.conf');
    expect(runsOf(s.t, 'download')[0]).toBeDefined();
    expect(s.t.runs.get(runsOf(s.t, 'download')[0]!.id)).toMatchObject({ areas: ['docker'] });
  });

  it('refuses a file root to the old place, and hold only for a container at the old place', async () => {
    const id = containerStates[0]!.id;
    const toOriginal = { kind: 'original', replace: false };
    const file = await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], root: confFile, to: toOriginal }, s.cookie);
    expect([file.statusCode, file.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'to' } }]);
    const filePreview = await post(s.app, `${cbase}/states/${id}/preview`, { paths: [], root: confFile }, s.cookie);
    expect(filePreview.statusCode).toBe(400);
    const toFolder = { kind: 'folder', path: s.t.sharesRoot };
    const wrong = [
      await post(s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], stopContainer: true, to: { kind: 'original', replace: false } }, s.cookie),
      await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], root: appDir, stopContainer: true, to: toFolder }, s.cookie),
      await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], root: appDir, stopContainer: 'ja', to: toFolder }, s.cookie),
    ];
    expect(wrong.map((res) => [res.statusCode, res.json()])).toEqual(Array(3).fill([400, { error: { code: 'invalid_input', field: 'stopContainer' } }]));
  });

  it('restores the single file of a container into another folder; with paths it is invalid_input paths', async () => {
    const id = containerStates[0]!.id;
    const back = path.join(s.t.sharesRoot, 'Zurück datei');
    fs.mkdirSync(back);
    const withPaths = await post(s.app, `${cbase}/states/${id}/restore`, { paths: ['/nextcloud.conf'], root: confFile, to: { kind: 'folder', path: back } }, s.cookie);
    expect([withPaths.statusCode, withPaths.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'paths' } }]);
    const res = await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], root: confFile, to: { kind: 'folder', path: back } }, s.cookie);
    expect(res.statusCode).toBe(202);
    await s.t.queue.idle();
    expect(s.t.runs.get(res.json().runId)).toMatchObject({ kind: 'restore', result: 'ok', areas: ['docker'] });
    expect(Object.values(contents(back))).toEqual(['conf-zwei']);
  });

  it('puts hold into the queued request, for the old place under dataRoot', async () => {
    const id = containerStates[0]!.id;
    const enqueue = vi.spyOn(s.t.queue, 'enqueueRestore').mockReturnValue('lauf-1');
    const res = await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], root: appDir, stopContainer: true, to: { kind: 'original', replace: false } }, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([202, { runId: 'lauf-1' }]);
    expect(enqueue.mock.calls[0]![0]).toMatchObject({
      itemId: cid, itemName: 'nextcloud', treeRoot: treePathOf(appDir), area: 'docker', hold: { itemId: cid, name: 'nextcloud' },
      to: { kind: 'original', place: appDir, replace: false },
    });
    enqueue.mockClear();
    await post(s.app, `${cbase}/states/${id}/restore`, { paths: [], root: appDir, to: { kind: 'original', replace: false } }, s.cookie);
    expect(enqueue.mock.calls[0]![0]).not.toHaveProperty('hold');
    // The old place of a folder stays under the shares: /disk2 is no place for it (the container's path is, under dataRoot).
    enqueue.mockClear();
    expect((await post(s.app, `${s.base}/states/${s.newest.id}/restore`, { paths: [], to: { kind: 'original', replace: false } }, s.cookie)).statusCode).toBe(202);
    expect(enqueue.mock.calls[0]![0]).toMatchObject({ area: 'folders' });
  });

  it('a container restore run has areas [docker]', async () => {
    const back = path.join(s.t.sharesRoot, 'Zur\u00fcck c');
    fs.mkdirSync(back);
    const res = await post(s.app, `${cbase}/states/${containerStates[0]!.id}/restore`, { paths: ['/a.txt'], root: appDir, to: { kind: 'folder', path: back } }, s.cookie);
    expect(res.statusCode).toBe(202);
    await s.t.queue.idle();
    expect(s.t.runs.get(res.json().runId)).toMatchObject({ kind: 'restore', result: 'ok', areas: ['docker'] });
    expect(contents(path.join(back, newFolderName('nextcloud', containerStates[0]!.time, 1)))).toEqual({ 'a.txt': 'zwei' });
  });

  it('deleting a state of the container leaves the states of the folder of the same name', async () => {
    const body = { stateIds: [containerStates[1]!.id], password: ACCOUNT_PASSWORD, emptyConfirmed: false, name: 'nextcloud' };
    const check = await post(s.app, `${cbase}/states/check-delete`, { stateIds: [containerStates[1]!.id] }, s.cookie);
    expect(check.statusCode).toBe(200);
    expect(check.json()).toMatchObject({ remaining: 1 });
    // A state of the folder is no state of the container.
    const foreign = await post(s.app, `${cbase}/states/check-delete`, { stateIds: [s.old.id] }, s.cookie);
    expect(foreign.statusCode).toBe(409);
    const deleted = await post(s.app, `${cbase}/states/delete`, body, s.cookie);
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: 1, remaining: 1, spaceFreedBy: 'next_run' });
    expect((await get(s.app, `${cbase}/states`, s.cookie)).json().states.map((state: StateView) => state.id)).toEqual([containerStates[0]!.id]);
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states.map((state: StateView) => state.id)).toEqual([s.newest.id, s.old.id]);
    const run = s.t.runs.list(100).find((one) => one.kind === 'delete_states');
    expect(s.t.runs.get(run!.id)).toMatchObject({ areas: ['docker'] });
  });
});

// „Ganzen Container zurückspielen“ (4d, P47–P52): the routes check what the browser sent against the server's own check
// (stood in for here: the check itself is the service's, tested there) and queue the paths of that check, never the body's.
describe('the whole container (4d)', () => {
  const STATE = 'cd'.repeat(32);
  let s: Staged & { target: Target };
  let url: string;
  let appDir: string;
  let confFile: string;

  async function wholeStage(): Promise<void> {
    s = await lite();
    (s.t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'docker', ref = 'nextcloud', name = 'nextcloud' where id = ?").run(s.itemId);
    expect((await post(s.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, s.cookie)).statusCode).toBe(201);
    url = `${s.base}/states/${STATE}/whole`;
    appDir = path.join(s.t.dataRoot, 'user', 'appdata', 'nextcloud');
    confFile = path.join(s.t.dataRoot, 'user', 'appdata', 'nextcloud.conf');
  }

  /** What the server's check found: a folder there today with enough space, a file not there. */
  function checked(over: Partial<WholeRestoreCheck> = {}): WholeRestoreCheck {
    return {
      name: 'nextcloud', stateTime: '2026-11-28T03:12:00.000Z', container: 'running', group: ['mariadb'], image: 'nextcloud:28',
      templateMissing: false, refusal: null,
      paths: [
        { path: appDir, type: 'dir', now: 'dir', sizeBytes: 100, aside: `${appDir}.alt-2026-12-03-1200`, freeBytes: 1000, space: 'enough' },
        { path: confFile, type: 'file', now: 'missing', sizeBytes: 5, aside: null, freeBytes: 1000, space: 'enough' },
      ],
      ...over,
    };
  }
  const shownOf = (check: WholeRestoreCheck): WholeRestoreRequest['expect'] => check.paths.map((one) => ({ path: one.path, now: one.now }));
  /** The first path short of space. */
  const short = (check: WholeRestoreCheck, now: WholePathCheck['now'] = 'dir'): WholeRestoreCheck => ({
    ...check, paths: check.paths.map((one, i) => (i === 0 ? { ...one, now, space: 'short' as const } : one)),
  });

  function stub(check: WholeRestoreCheck) {
    const whole = vi.spyOn(s.t.restore, 'wholeCheck').mockResolvedValue(check);
    const enqueue = vi.spyOn(s.t.queue, 'enqueueRestore').mockReturnValue('lauf-1');
    return { whole, enqueue };
  }

  it('GET answers the check of a container of the app; anything else is not_found', async () => {
    await wholeStage();
    const { whole } = stub(checked());
    const res = await get(s.app, url, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([200, checked()]);
    expect(whole.mock.calls[0]!.slice(0, 2)).toEqual([expect.objectContaining({ kind: 'app' }), STATE]);
    // A folder is no container.
    (s.t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'folders' where id = ?").run(s.itemId);
    expect((await get(s.app, url, s.cookie)).statusCode).toBe(404);
    expect(whole).toHaveBeenCalledTimes(1);
  });

  it('POST with a wrong name is invalid_input and queues nothing', async () => {
    await wholeStage();
    const { whole, enqueue } = stub(checked());
    for (const confirmName of ['Nextcloud', 'nextcloud ', '', 7, undefined]) {
      const res = await post(s.app, url, { confirmName, expect: shownOf(checked()) }, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'confirmName' } }]);
    }
    // The same name in another Unicode form is the same name.
    const nfd = await post(s.app, url, { confirmName: 'nextcloud'.normalize('NFD'), expect: shownOf(checked()) }, s.cookie);
    expect(nfd.statusCode).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(whole).toHaveBeenCalledTimes(1);
  });

  it('POST noCopy without confirmedLoss is invalid_input', async () => {
    await wholeStage();
    const { enqueue } = stub(short(checked()));
    for (const noCopy of [{}, { confirmedLoss: false }, { confirmedLoss: 'true' }, true, null]) {
      const res = await post(s.app, url, { confirmName: 'nextcloud', noCopy, expect: shownOf(checked()) }, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'noCopy' } }]);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('POST noCopy when space is enough is invalid_input', async () => {
    await wholeStage();
    const { enqueue } = stub(checked());
    const body = { confirmName: 'nextcloud', noCopy: { confirmedLoss: true }, expect: shownOf(checked()) };
    const res = await post(s.app, url, body, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'noCopy' } }]);
    // Short only where nothing lies today: there is nothing to delete, so no loss to confirm.
    vi.mocked(s.t.restore.wholeCheck).mockResolvedValue({
      ...checked(), paths: checked().paths.map((one) => (one.now === 'missing' ? { ...one, space: 'short' as const } : one)),
    });
    expect((await post(s.app, url, body, s.cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'noCopy' } });
    // Unknown space is no short space either.
    vi.mocked(s.t.restore.wholeCheck).mockResolvedValue({ ...checked(), paths: checked().paths.map((one) => ({ ...one, space: 'unknown' as const })) });
    expect((await post(s.app, url, body, s.cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'noCopy' } });
    expect(enqueue).not.toHaveBeenCalled();
    // A path there today and short: the loss is what it is confirmed for.
    vi.mocked(s.t.restore.wholeCheck).mockResolvedValue(short(checked()));
    expect((await post(s.app, url, body, s.cookie)).statusCode).toBe(202);
    expect(enqueue.mock.calls[0]![0]).toMatchObject({ whole: true, noCopy: true });
  });

  // M7 of the review of task 15: no deletion is known to free room for a path missing today.
  it('POST noCopy while a path missing today is short is invalid_input, even with a short path there today', async () => {
    await wholeStage();
    const both: WholeRestoreCheck = { ...checked(), paths: checked().paths.map((one) => ({ ...one, space: 'short' as const })) };
    const { enqueue } = stub(both);
    const res = await post(s.app, url, { confirmName: 'nextcloud', noCopy: { confirmedLoss: true }, expect: shownOf(both) }, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'noCopy' } }]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('POST without noCopy while a path is short is invalid_input', async () => {
    await wholeStage();
    const { enqueue } = stub(short(checked()));
    const res = await post(s.app, url, { confirmName: 'nextcloud', expect: shownOf(checked()) }, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'noCopy' } }]);
    // Also where nothing lies today: restic would run out of space.
    vi.mocked(s.t.restore.wholeCheck).mockResolvedValue(short(checked(), 'missing'));
    const missing = await post(s.app, url, { confirmName: 'nextcloud', expect: [{ path: appDir, now: 'missing' }, { path: confFile, now: 'missing' }] }, s.cookie);
    expect([missing.statusCode, missing.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'noCopy' } }]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('POST with a changed place is whole_restore_changed', async () => {
    await wholeStage();
    const { enqueue } = stub(checked());
    const changed = { error: { code: 'whole_restore_changed' } };
    for (const shown of [
      [{ path: appDir, now: 'missing' }, { path: confFile, now: 'missing' }],
      [{ path: appDir, now: 'dir' }],
      [{ path: appDir, now: 'dir' }, { path: confFile, now: 'missing' }, { path: path.join(s.t.dataRoot, 'user', 'x'), now: 'missing' }],
      [{ path: appDir, now: 'dir' }, { path: path.join(s.t.dataRoot, 'user', 'appdata', 'anders'), now: 'missing' }],
      [{ path: appDir, now: 'dir' }, { path: appDir, now: 'dir' }],
    ]) {
      const res = await post(s.app, url, { confirmName: 'nextcloud', expect: shown }, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([409, changed]);
    }
    // The order of the paths does not matter; a malformed expect is the field's fault.
    expect((await post(s.app, url, { confirmName: 'nextcloud', expect: [...shownOf(checked())].reverse() }, s.cookie)).statusCode).toBe(202);
    for (const shown of [undefined, 'x', [{ path: appDir, now: 'link' }], [{ path: 5, now: 'dir' }], [null]]) {
      const res = await post(s.app, url, { confirmName: 'nextcloud', expect: shown }, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'expect' } }]);
    }
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('POST answers a refusal of the check with its code and queues nothing', async () => {
    await wholeStage();
    const { enqueue } = stub(checked());
    const cases: [WholeRestoreCheck['refusal'], number, object][] = [
      [{ reason: 'docker' }, 409, { error: { code: 'docker_unreachable' } }],
      // Paused since the dialog's check: something changed (decided before the review of task 15).
      [{ reason: 'paused', by: 'nextcloud' }, 409, { error: { code: 'whole_restore_changed' } }],
      [{ reason: 'place', path: appDir }, 409, { error: { code: 'restore_place_not_allowed' } }],
      [{ reason: 'no_paths' }, 400, { error: { code: 'invalid_input' } }],
    ];
    for (const [refusal, status, body] of cases) {
      vi.mocked(s.t.restore.wholeCheck).mockResolvedValue(checked({ refusal, paths: [] }));
      const res = await post(s.app, url, { confirmName: 'nextcloud', expect: shownOf(checked()) }, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([status, body]);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('POST takes the paths from the state, a path field in the body is ignored', async () => {
    await wholeStage();
    const { enqueue } = stub(checked());
    const elsewhere = path.join(s.t.dataRoot, 'user', 'Dokumente');
    const res = await post(s.app, url, {
      confirmName: 'nextcloud', expect: shownOf(checked()),
      paths: [{ path: elsewhere, type: 'dir' }], path: elsewhere, root: elsewhere, itemName: 'anders', stateTime: '1999-01-01T00:00:00.000Z',
    }, s.cookie);
    expect(res.statusCode).toBe(202);
    const queued = enqueue.mock.calls[0]![0];
    expect(queued).toMatchObject({ paths: [{ path: appDir, type: 'dir' }, { path: confFile, type: 'file' }], itemName: 'nextcloud', stateTime: checked().stateTime });
    expect(JSON.stringify(queued)).not.toContain('Dokumente');
  });

  it('POST queues a whole run with the checked paths', async () => {
    await wholeStage();
    const { whole, enqueue } = stub(checked());
    const res = await post(s.app, url, { confirmName: 'nextcloud', expect: shownOf(checked()) }, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([202, { runId: 'lauf-1' }]);
    expect(whole).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls).toEqual([[{
      whole: true, targetId: s.targetId, itemId: s.itemId, itemName: 'nextcloud', stateId: STATE, stateTime: '2026-11-28T03:12:00.000Z',
      paths: [{ path: appDir, type: 'dir' }, { path: confFile, type: 'file' }],
      expect: [{ path: appDir, now: 'dir' }, { path: confFile, now: 'missing' }], noCopy: false,
    }]]);
    // Without the backup password nothing is queued.
    vi.spyOn(s.t.secrets, 'hasBackupPassword').mockReturnValue(false);
    const locked = await post(s.app, url, { confirmName: 'nextcloud', expect: shownOf(checked()) }, s.cookie);
    expect([locked.statusCode, locked.json()]).toEqual([409, { error: { code: 'backup_password_required' } }]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  describe('only the template („nur Docker“, 21.12.2026)', () => {
    const TIME = '2026-11-28T03:12:00.000Z';
    const stateView = { id: STATE, time: TIME, sizeBytes: null, addedBytes: null, files: null, newest: true, leavesSoon: false };
    let templateUrl: string;

    async function templateStage() {
      await wholeStage();
      templateUrl = `${s.base}/states/${STATE}/template`;
      const states = vi.spyOn(s.t.restore, 'states').mockResolvedValue([stateView]);
      const whole = vi.spyOn(s.t.restore, 'wholeCheck');
      const enqueue = vi.spyOn(s.t.queue, 'enqueueRestore').mockReturnValue('lauf-2');
      return { states, whole, enqueue };
    }

    it('POST queues a run that only puts the template back: no path, no check of the places', async () => {
      const { whole, enqueue } = await templateStage();
      const res = await post(s.app, templateUrl, {}, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([202, { runId: 'lauf-2' }]);
      expect(enqueue.mock.calls).toEqual([[{
        whole: true, only: 'template', targetId: s.targetId, itemId: s.itemId, itemName: 'nextcloud', stateId: STATE, stateTime: TIME,
        paths: [], expect: [], noCopy: false,
      }]]);
      expect(whole).not.toHaveBeenCalled();
    });

    it('POST reads nothing of the body: no path, no name and no time of the browser reaches the run', async () => {
      const { enqueue } = await templateStage();
      const elsewhere = path.join(s.t.dataRoot, 'user', 'Dokumente');
      const res = await post(s.app, templateUrl, {
        paths: [{ path: elsewhere, type: 'dir' }], expect: [{ path: elsewhere, now: 'dir' }], noCopy: { confirmedLoss: true },
        itemName: 'anders', stateTime: '1999-01-01T00:00:00.000Z', only: 'everything',
      }, s.cookie);
      expect(res.statusCode).toBe(202);
      const queued = enqueue.mock.calls[0]![0];
      expect(queued).toMatchObject({ only: 'template', paths: [], expect: [], noCopy: false, itemName: 'nextcloud', stateTime: TIME });
      expect(JSON.stringify(queued)).not.toContain('Dokumente');
    });

    it('POST for a state the target no longer has is state_not_found and queues nothing', async () => {
      const { states, enqueue } = await templateStage();
      states.mockResolvedValue([{ ...stateView, id: 'ab'.repeat(32) }]);
      const res = await post(s.app, templateUrl, {}, s.cookie);
      expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'state_not_found' } }]);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('POST for a folder is not_found, and without the backup password nothing is queued', async () => {
      const { states, enqueue } = await templateStage();
      vi.spyOn(s.t.secrets, 'hasBackupPassword').mockReturnValue(false);
      const locked = await post(s.app, templateUrl, {}, s.cookie);
      expect([locked.statusCode, locked.json()]).toEqual([409, { error: { code: 'backup_password_required' } }]);
      vi.mocked(s.t.secrets.hasBackupPassword).mockReturnValue(true);
      (s.t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'folders' where id = ?").run(s.itemId);
      const folder = await post(s.app, templateUrl, {}, s.cookie);
      expect([folder.statusCode, folder.json()]).toEqual([404, { error: { code: 'not_found' } }]);
      expect(states).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('POST without a session is refused like every other call', async () => {
      const { enqueue } = await templateStage();
      expect((await post(s.app, templateUrl, {})).statusCode).toBe(401);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });
});

// „Ganze VM zurückspielen" (task 24): the routes with the server's check stubbed; the check itself is service.test.ts's.
describe('the whole VM (Etappe 5)', () => {
  const STATE = 'cd'.repeat(32);
  const UUID = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
  let s: Staged & { target: Target };
  let url: string;
  let disk: string;

  async function vmStage(): Promise<void> {
    s = await lite();
    (s.t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'vms', ref = ?, name = 'Windows 11' where id = ?").run(UUID, s.itemId);
    expect((await post(s.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, s.cookie)).statusCode).toBe(201);
    url = `${s.base}/states/${STATE}/whole`;
    disk = path.join(s.t.dataRoot, 'user', 'domains', 'Windows 11', 'vdisk1.img');
  }

  /** What the server's check found: the VM running, one disk file there today, room beside it. */
  function checked(over: Partial<VmWholeCheck> = {}): VmWholeCheck {
    return {
      name: 'Windows 11', uuid: UUID, stateTime: '2026-11-28T03:12:00.000Z', vm: 'running', managedSave: false, shutdownWaitSeconds: 300,
      files: [{ path: disk, realPath: disk, existsNow: true, sizeBytes: 100, allocatedBytes: 100 }],
      nvram: true, tpm: true, description: 'kept', missingIsos: [], way: 'beside', freeBytes: 1000, neededBytes: 100, refusal: null,
      ...over,
    };
  }
  const shownOf = (check: VmWholeCheck): VmWholeRequest['expect'] => ({
    vm: check.vm, way: check.way!, files: check.files.map((one) => one.path),
    present: check.files.filter((one) => one.existsNow).map((one) => one.path), description: check.description,
  });
  const order = (check: VmWholeCheck = checked(), over: Record<string, unknown> = {}) => ({
    confirmName: 'Windows 11', startAfter: true, expect: shownOf(check), ...over,
  });

  function stub(check: VmWholeCheck, busy = false) {
    const whole = vi.spyOn(s.t.restore, 'vmWholeCheck').mockResolvedValue(check);
    const enqueue = vi.spyOn(s.t.queue, 'enqueueRestore').mockReturnValue('lauf-1');
    const waiting = vi.spyOn(s.t.queue, 'hasVmRestore').mockReturnValue(busy);
    return { whole, enqueue, waiting };
  }

  it('GET answers the check of a VM; a second order of the same VM waiting makes it busy without files', async () => {
    await vmStage();
    const { whole, waiting } = stub(checked());
    const res = await get(s.app, url, s.cookie);
    expect([res.statusCode, res.json()]).toEqual([200, checked()]);
    expect(whole.mock.calls[0]!.slice(0, 2)).toEqual([expect.objectContaining({ kind: 'app' }), STATE]);
    waiting.mockReturnValue(true);
    const busy = await get(s.app, url, s.cookie);
    expect(busy.json()).toEqual({ ...checked(), files: [], way: null, freeBytes: null, neededBytes: 0, refusal: { reason: 'busy' } });
    expect(waiting).toHaveBeenLastCalledWith(UUID);
    // F24-2: the check gets the question „waits or works an order of this VM?" to ask before it begins.
    const ask = whole.mock.calls[1]![3]!;
    waiting.mockClear();
    expect(ask('3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c02')).toBe(true);
    expect(waiting).toHaveBeenCalledExactlyOnceWith('3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c02');
  });

  it('POST with a wrong name is invalid_input and queues nothing', async () => {
    await vmStage();
    const { enqueue } = stub(checked());
    // The name is the VM's name in the state (the check's), case and spaces included.
    for (const confirmName of ['windows 11', 'Windows 11 ', 'Windows', '', 7, undefined]) {
      const res = await post(s.app, url, order(checked(), { confirmName }), s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'confirmName' } }]);
    }
    // The row may carry another name than the state: the state's counts.
    vi.mocked(s.t.restore.vmWholeCheck).mockResolvedValue(checked({ name: 'Win11 alt' }));
    expect((await post(s.app, url, order(checked({ name: 'Win11 alt' })), s.cookie)).json())
      .toEqual({ error: { code: 'invalid_input', field: 'confirmName' } });
    expect((await post(s.app, url, order(checked({ name: 'Win11 alt' }), { confirmName: 'Win11 alt' }), s.cookie)).statusCode).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('POST checks the form before the check: startAfter, expect, deleteFirst', async () => {
    await vmStage();
    const { whole, enqueue } = stub(checked());
    for (const [over, field] of [
      [{ startAfter: undefined }, 'startAfter'], [{ startAfter: 'ja' }, 'startAfter'],
      [{ expect: undefined }, 'expect'], [{ expect: { vm: 'running', way: 'beside' } }, 'expect'],
      [{ expect: { vm: 'paused', way: 'beside', files: [] } }, 'expect'], [{ expect: { vm: 'off', way: 'anders', files: [] } }, 'expect'],
      [{ expect: { vm: 'off', way: 'beside', files: ['a\u0000b'] } }, 'expect'], [{ expect: { vm: 'off', way: 'beside', files: [5] } }, 'expect'],
      // B9: the files there today (among the files, bounded as they) and the description, both required.
      [{ expect: { vm: 'off', way: 'beside', files: [disk], description: 'kept' } }, 'expect'],
      [{ expect: { vm: 'off', way: 'beside', files: [disk], present: [disk] } }, 'expect'],
      [{ expect: { vm: 'off', way: 'beside', files: [disk], present: [disk], description: 'neu' } }, 'expect'],
      [{ expect: { vm: 'off', way: 'beside', files: [disk], present: ['/mnt/user/anderswo.img'], description: 'kept' } }, 'expect'],
      [{ expect: { vm: 'off', way: 'beside', files: [disk], present: [7], description: 'kept' } }, 'expect'],
      [{ expect: { vm: 'off', way: 'beside', files: [disk], present: ['x'.repeat(5000)], description: 'kept' } }, 'expect'],
    ] as [Record<string, unknown>, string][]) {
      const res = await post(s.app, url, order(checked(), over), s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field } }]);
    }
    expect(whole).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a refusal is 409 vm_restore_refused with the refusal, and nothing is queued', async () => {
    await vmStage();
    const { enqueue } = stub(checked());
    const refusals: VmWholeCheck['refusal'][] = [
      { reason: 'libvirt', access: 'no_socket' }, { reason: 'has_snapshots' }, { reason: 'name_taken', otherName: 'Andere' },
      { reason: 'no_space', neededBytes: 100, freeBytes: 10 }, { reason: 'paused' }, { reason: 'no_manifest' },
    ];
    for (const refusal of refusals) {
      vi.mocked(s.t.restore.vmWholeCheck).mockResolvedValue(checked({ refusal, files: [], way: null }));
      const res = await post(s.app, url, order(), s.cookie);
      expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'vm_restore_refused', refusal } }]);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('F24-1: a refusal is answered before the typed name is compared', async () => {
    await vmStage();
    const { enqueue } = stub(checked());
    // GET had a plan (the manifest's name); now the check refuses and names the row (or the folder of a removed VM).
    const refusal: VmWholeCheck['refusal'] = { reason: 'libvirt', access: 'unreachable' };
    vi.mocked(s.t.restore.vmWholeCheck).mockResolvedValue(checked({ name: 'win11-ordner', refusal, files: [], way: null }));
    const res = await post(s.app, url, order(), s.cookie);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'vm_restore_refused', refusal } }]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a changed expect is whole_restore_changed', async () => {
    await vmStage();
    const { enqueue } = stub(checked());
    const other = path.join(s.t.dataRoot, 'user', 'domains', 'Windows 11', 'vdisk2.img');
    const as = { present: [disk], description: 'kept' };
    for (const shown of [
      { vm: 'off', way: 'beside', files: [disk], ...as },
      { vm: 'running', way: 'delete_first', files: [disk], ...as },
      { vm: 'running', way: 'beside', files: [], present: [], description: 'kept' },
      { vm: 'running', way: 'beside', files: [disk, other], ...as },
      { vm: 'running', way: 'beside', files: [other], present: [other], description: 'kept' },
      { vm: 'running', way: 'beside', files: [disk, disk], ...as },
      // B9 / F24-5: the file is there now, the dialog showed it missing (no tick „ersetzt" was asked); the description.
      { vm: 'running', way: 'beside', files: [disk], present: [], description: 'kept' },
      { vm: 'running', way: 'beside', files: [disk], present: [disk], description: 'restored' },
    ]) {
      const res = await post(s.app, url, order(checked(), { expect: shown }), s.cookie);
      expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'whole_restore_changed' } }]);
    }
    // The other way round: the dialog showed the file there, it is gone now.
    vi.mocked(s.t.restore.vmWholeCheck).mockResolvedValue(checked({ files: [{ ...checked().files[0]!, existsNow: false }] }));
    const gone = await post(s.app, url, order(checked()), s.cookie);
    expect([gone.statusCode, gone.json()]).toEqual([409, { error: { code: 'whole_restore_changed' } }]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('delete_first without confirmedLoss is invalid_input; deleteFirst while beside is invalid_input', async () => {
    await vmStage();
    const first = checked({ way: 'delete_first', freeBytes: 10 });
    const { enqueue } = stub(first);
    for (const deleteFirst of [{}, { confirmedLoss: false }, { confirmedLoss: 'true' }, true, null]) {
      const res = await post(s.app, url, order(first, { deleteFirst }), s.cookie);
      expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'deleteFirst' } }]);
    }
    const missing = await post(s.app, url, order(first), s.cookie);
    expect([missing.statusCode, missing.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'deleteFirst' } }]);
    // Room beside: there is no loss to confirm.
    vi.mocked(s.t.restore.vmWholeCheck).mockResolvedValue(checked());
    const beside = await post(s.app, url, order(checked(), { deleteFirst: { confirmedLoss: true } }), s.cookie);
    expect([beside.statusCode, beside.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'deleteFirst' } }]);
    expect(enqueue).not.toHaveBeenCalled();
    // With the loss confirmed and the check saying so: queued, the way in expect.
    vi.mocked(s.t.restore.vmWholeCheck).mockResolvedValue(first);
    expect((await post(s.app, url, order(first, { deleteFirst: { confirmedLoss: true } }), s.cookie)).statusCode).toBe(202);
    expect(enqueue.mock.calls[0]![0]).toMatchObject({ wholeVm: true, expect: { way: 'delete_first' } });
  });

  it('F24-2: a second order while one waits is 409 vm_restore_refused busy; the check is asked first', async () => {
    await vmStage();
    const { whole, enqueue, waiting } = stub(checked(), true);
    const res = await post(s.app, url, order(), s.cookie);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'vm_restore_refused', refusal: { reason: 'busy' } } }]);
    expect(enqueue).not.toHaveBeenCalled();
    // The check got the question to ask before it begins (the service answers busy then, see service.test.ts).
    const ask = whole.mock.calls[0]![3]!;
    waiting.mockClear();
    expect(ask(UUID)).toBe(true);
    expect(waiting).toHaveBeenCalledExactlyOnceWith(UUID);
    // The check itself answers busy: the same 409, before the name is compared.
    whole.mockResolvedValue(checked({ name: 'anders', refusal: { reason: 'busy' }, files: [], way: null }));
    waiting.mockReturnValue(false);
    const early = await post(s.app, url, order(), s.cookie);
    expect([early.statusCode, early.json()]).toEqual([409, { error: { code: 'vm_restore_refused', refusal: { reason: 'busy' } } }]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('POST takes the files from the server\'s check, a files field in the body is ignored', async () => {
    await vmStage();
    const { enqueue } = stub(checked());
    const elsewhere = path.join(s.t.dataRoot, 'user', 'Dokumente', 'fremd.img');
    const res = await post(s.app, url, order(checked(), {
      files: [elsewhere], paths: [{ path: elsewhere, type: 'file' }], uuid: '00000000-0000-4000-8000-000000000000', itemName: 'anders',
      stateTime: '1999-01-01T00:00:00.000Z', wholeVm: false,
    }), s.cookie);
    expect(res.statusCode).toBe(202);
    const queued = enqueue.mock.calls[0]![0];
    expect(queued).toMatchObject({
      uuid: UUID, itemName: 'Windows 11', stateTime: checked().stateTime, expect: { files: [disk], present: [disk], description: 'kept' },
    });
    expect(JSON.stringify(queued)).not.toContain('Dokumente');
    expect(JSON.stringify(queued)).not.toContain('anders');
  });

  it('POST queues a VmWholeRunRequest; without the backup password nothing', async () => {
    await vmStage();
    const { whole, enqueue } = stub(checked({ vm: 'off' }));
    const res = await post(s.app, url, order(checked({ vm: 'off' }), { startAfter: false }), s.cookie);
    expect([res.statusCode, res.json()]).toEqual([202, { runId: 'lauf-1' }]);
    expect(whole).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls).toEqual([[{
      wholeVm: true, targetId: s.targetId, itemId: s.itemId, itemName: 'Windows 11', uuid: UUID, stateId: STATE,
      stateTime: '2026-11-28T03:12:00.000Z', startAfter: false,
      expect: { vm: 'off', way: 'beside', files: [disk], present: [disk], description: 'kept' },
    }]]);
    vi.spyOn(s.t.secrets, 'hasBackupPassword').mockReturnValue(false);
    const locked = await post(s.app, url, order(checked({ vm: 'off' })), s.cookie);
    expect([locked.statusCode, locked.json()]).toEqual([409, { error: { code: 'backup_password_required' } }]);
    expect(whole).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('a folder is no VM: the order of a folder never reaches the check of a VM', async () => {
    await vmStage();
    const { whole } = stub(checked());
    (s.t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'folders' where id = ?").run(s.itemId);
    expect((await get(s.app, url, s.cookie)).statusCode).toBe(404);
    expect((await post(s.app, url, order(), s.cookie)).statusCode).toBe(404);
    expect(whole).not.toHaveBeenCalled();
  });
});

// A container whose row was removed with „Backups behalten“ (P46): listed with the removed folders, its states found by
// kind-docker (area=docker), its files fetched into another folder, downloaded and its states deleted; never back to its
// old place (P45).
describe('a removed container and a removed folder in one target', { timeout: 180_000 }, () => {
  let s: Staged;
  let cid: string;
  let cbase: string;
  let appDir: string;
  let containerStates: StateView[];

  beforeAll(async () => {
    s = await stage({}, 'ub-test', true);
    const { t } = s;
    const dummy = path.join(t.sharesRoot, 'dummy');
    fs.mkdirSync(dummy);
    cid = t.items.addFolder(dummy, [], [s.targetId]).id;
    (t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'docker', ref = 'nextcloud', name = 'nextcloud' where id = ?").run(cid);
    t.pairs.ensure(cid, s.targetId);
    cbase = `/api/restore/targets/${s.targetId}/folders/${cid}`;
    appDir = path.join(t.dataRoot, 'disk2', 'appdata', 'nextcloud');
    const metaDir = path.join(t.dataRoot, 'shm', 'container', 'nextcloud');
    const client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
    const repo = t.targetService.access(t.targets.get(s.targetId)!);
    for (const round of ['eins', 'zwei']) {
      writeFiles(appDir, { 'a.txt': round, 'daten/b.txt': 'bbb' });
      writeFiles(metaDir, { 'container.json': '{}' });
      await client.backup(repo, { paths: [appDir, metaDir], excludes: [], tags: ['kind-docker', `item-${cid}`, 'name-x'], host: t.restore.hostName() });
    }
    containerStates = (await get(s.app, `${cbase}/states`, s.cookie)).json().states;
    expect(containerStates).toHaveLength(2);
    // Both rows go, their backups stay.
    t.items.remove(cid);
    t.events.emit({ type: 'changed', what: 'overview' });
    expect((await del(s.app, `/api/items/${s.itemId}`, s.cookie)).statusCode).toBe(204);
  }, 120_000);

  afterAll(async () => {
    await s?.t.close();
  });

  const withArea = (url: string): string => `${url}${url.includes('?') ? '&' : '?'}area=docker`;

  it('lists removed folders and removed containers by name, containers marked', async () => {
    const former = await get(s.app, `/api/restore/targets/${s.targetId}/former`, s.cookie);
    expect(former.statusCode).toBe(200);
    expect(former.json()).toEqual([
      { itemId: cid, name: 'nextcloud', path: '', states: 2, container: true },
      { itemId: s.itemId, name: 'ub-test', path: s.docs, states: 2 },
    ]);
  });

  it('finds the states of a removed container with area=docker and not without', async () => {
    const found = await get(s.app, withArea(`${cbase}/states`), s.cookie);
    expect(found.statusCode).toBe(200);
    expect((found.json().states as StateView[]).map((state) => state.id)).toEqual(containerStates.map((state) => state.id));
    const without = await get(s.app, `${cbase}/states`, s.cookie);
    expect([without.statusCode, without.json()]).toEqual([404, { error: { code: 'not_found' } }]);
    // The folder's states are not found under area=docker either.
    expect((await get(s.app, withArea(`${s.base}/states`), s.cookie)).statusCode).toBe(404);
    expect((await get(s.app, `${s.base}/states`, s.cookie)).statusCode).toBe(200);
  });

  it('takes only docker or nothing as area, from the query and from the body', async () => {
    const other = await get(s.app, `${cbase}/states?area=other`, s.cookie);
    expect([other.statusCode, other.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'area' } }]);
    expect((await get(s.app, `${cbase}/states?area=folders`, s.cookie)).statusCode).toBe(400);
    const post1 = await post(s.app, `${cbase}/states/check-delete`, { stateIds: [containerStates[0]!.id], area: 'other' }, s.cookie);
    expect([post1.statusCode, post1.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'area' } }]);
  });

  it('reads a removed container under a root, and refuses the old place and a preview', async () => {
    const id = containerStates[0]!.id;
    const entries = await get(s.app, withArea(`${cbase}/states/${id}/entries?path=%2F&root=${encodeURIComponent(appDir)}`), s.cookie);
    expect(entries.statusCode).toBe(200);
    expect(entries.json().entries.map((entry: { name: string }) => entry.name).sort()).toEqual(['a.txt', 'daten']);
    const noRoot = await get(s.app, withArea(`${cbase}/states/${id}/entries?path=%2F`), s.cookie);
    expect(noRoot.json()).toEqual({ error: { code: 'invalid_input', field: 'root' } });
    const toOriginal = await post(s.app, `${cbase}/states/${id}/restore`, { area: 'docker', paths: [], root: appDir, to: { kind: 'original', replace: false } }, s.cookie);
    expect([toOriginal.statusCode, toOriginal.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'to' } }]);
    const stop = await post(s.app, `${cbase}/states/${id}/restore`, { area: 'docker', paths: [], root: appDir, stopContainer: true, to: { kind: 'original', replace: false } }, s.cookie);
    expect(stop.statusCode).toBe(400);
    const preview = await post(s.app, `${cbase}/states/${id}/preview`, { area: 'docker', paths: [], root: appDir }, s.cookie);
    expect(preview.statusCode).toBe(400);
  });

  it('restores a file of a removed container to another folder: a run with areas [docker]', async () => {
    const back = path.join(s.t.sharesRoot, 'Zurück r');
    fs.mkdirSync(back);
    const res = await post(s.app, `${cbase}/states/${containerStates[0]!.id}/restore`, {
      area: 'docker', paths: ['/a.txt'], root: appDir, to: { kind: 'folder', path: back },
    }, s.cookie);
    expect(res.statusCode).toBe(202);
    await s.t.queue.idle();
    expect(s.t.runs.get(res.json().runId)).toMatchObject({ kind: 'restore', result: 'ok', areas: ['docker'] });
    expect(contents(path.join(back, newFolderName('nextcloud', containerStates[0]!.time, 1)))).toEqual({ 'a.txt': 'zwei' });
    // Without area the same request finds no state.
    const wrong = await post(s.app, `${cbase}/states/${containerStates[0]!.id}/restore`, { paths: [], to: { kind: 'folder', path: back } }, s.cookie);
    expect(wrong.statusCode).toBe(404);
  });

  it('deletes a state of a removed container by kind-docker, with its derived name', async () => {
    const stateIds = [containerStates[1]!.id];
    const check = await post(s.app, `${cbase}/states/check-delete`, { stateIds, area: 'docker' }, s.cookie);
    expect(check.statusCode).toBe(200);
    expect(check.json()).toMatchObject({ remaining: 1 });
    const body = { stateIds, area: 'docker', password: ACCOUNT_PASSWORD, emptyConfirmed: false };
    const wrongName = await post(s.app, `${cbase}/states/delete`, { ...body, name: 'meta' }, s.cookie);
    expect(wrongName.json()).toEqual({ error: { code: 'invalid_input', field: 'name' } });
    const deleted = await post(s.app, `${cbase}/states/delete`, { ...body, name: 'nextcloud' }, s.cookie);
    expect([deleted.statusCode, deleted.json()]).toEqual([200, { deleted: 1, remaining: 1, spaceFreedBy: 'next_run' }]);
    expect(s.t.runs.get(s.t.runs.list(100).find((one) => one.kind === 'delete_states')!.id)).toMatchObject({ areas: ['docker'] });
    expect((await get(s.app, `${s.base}/states`, s.cookie)).json().states).toHaveLength(2);
  });
});

// A VM (Etappe 5, Design 9): the top level shows disk files and three small files; a disk file goes only into another
// folder, thin (--sparse), and is neither downloaded nor fetched by itself to the old place; the small files may be
// downloaded; a removed VM is found with area=vms and its states are deleted by kind-vm.
describe('a VM on „Wiederherstellen“', { timeout: 180_000 }, () => {
  const UUID = '5a8b3c1e-0f7d-4b2a-9c61-7e2d4f8a1b30';
  let s: Staged;
  let vid: string;
  let vbase: string;
  let disk: string;
  let meta: string;
  let vmStates: StateView[];

  beforeAll(async () => {
    s = await stage({}, 'ub-test', true);
    const { t } = s;
    const dummy = path.join(t.sharesRoot, 'dummy');
    fs.mkdirSync(dummy);
    vid = t.items.addFolder(dummy, [], [s.targetId]).id;
    (t.items as unknown as { db: DatabaseSync }).db.prepare("update items set kind = 'vms', ref = ?, name = 'Windows 11' where id = ?").run(UUID, vid);
    t.pairs.ensure(vid, s.targetId);
    vbase = `/api/restore/targets/${s.targetId}/folders/${vid}`;
    disk = path.join(t.sharesRoot, 'domains', 'Windows 11', 'vdisk1.img');
    const prefix = path.join(t.dataRoot, 'shm', 'vm') + path.sep;
    meta = path.join(prefix, UUID);
    // The routes of the harness know the folder in memory of the demo; here it lies below the test's data root.
    (t.restore as unknown as { deps: { vmMetaPrefix?: string } }).deps.vmMetaPrefix = prefix;
    const client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(t.configDir, 'cache') });
    const repo = t.targetService.access(t.targets.get(s.targetId)!);
    writeFiles(path.dirname(disk), { 'vdisk1.img': 'DISK-1' });
    writeFiles(meta, { 'vm.xml': '<domain>ub-test-geheim-1</domain>', 'manifest.json': '{}' });
    await client.backup(repo, { paths: [disk, meta], excludes: [], tags: ['kind-vm', `item-${vid}`, 'name-windows-11'], host: t.restore.hostName() });
    vmStates = (await get(s.app, `${vbase}/states`, s.cookie)).json().states;
    expect(vmStates).toHaveLength(1);
  }, 120_000);

  afterAll(async () => {
    await s?.t.close();
  });

  const rootsOf = async (): Promise<{ path: string; kind: string }[]> =>
    (await get(s.app, `/api/restore/folders/${vid}/states/${vmStates[0]!.id}/roots?targetId=${s.targetId}`, s.cookie)).json().roots;

  it('lists the VM among the folders with vm true', async () => {
    const rows = (await get(s.app, '/api/restore/folders', s.cookie)).json() as { itemId: string; vm?: true; path: string }[];
    expect(rows.find((row) => row.itemId === vid)).toMatchObject({ vm: true, path: '' });
  });

  it('roots: the disk file, then the description; no manifest', async () => {
    expect((await rootsOf()).map((root) => [root.path, root.kind])).toEqual([[disk, 'vm_disk'], [`${meta}/vm.xml`, 'vm_description']]);
  });

  it('a disk file to the old place is invalid_input to, and a preview of a VM is refused', async () => {
    const id = vmStates[0]!.id;
    const original = await post(s.app, `${vbase}/states/${id}/restore`, { paths: [], root: disk, to: { kind: 'original', replace: false } }, s.cookie);
    expect([original.statusCode, original.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'to' } }]);
    const small = await post(s.app, `${vbase}/states/${id}/restore`, { paths: [], root: `${meta}/vm.xml`, to: { kind: 'original', replace: false } }, s.cookie);
    expect(small.json()).toEqual({ error: { code: 'invalid_input', field: 'to' } });
    const preview = await post(s.app, `${vbase}/states/${id}/preview`, { paths: [], root: disk }, s.cookie);
    expect(preview.statusCode).toBe(400);
  });

  it('download of a disk file is invalid_input path; download of vm.xml works', async () => {
    const id = vmStates[0]!.id;
    const refused = await get(s.app, `${vbase}/states/${id}/download?path=%2F&root=${encodeURIComponent(disk)}`, s.cookie);
    expect([refused.statusCode, refused.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'path' } }]);
    const manifest = await get(s.app, `${vbase}/states/${id}/download?path=%2F&root=${encodeURIComponent(`${meta}/manifest.json`)}`, s.cookie);
    expect([manifest.statusCode, manifest.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'root' } }]);
    const xml = await get(s.app, `${vbase}/states/${id}/download?path=%2F&root=${encodeURIComponent(`${meta}/vm.xml`)}`, s.cookie);
    expect(xml.statusCode).toBe(200);
    expect(xml.body).toBe('<domain>ub-test-geheim-1</domain>');
  });

  it('a removed VM: former, states with area=vms, restore of a disk file to another folder, delete by kind-vm', async () => {
    s.t.items.remove(vid);
    s.t.events.emit({ type: 'changed', what: 'overview' });
    const former = (await get(s.app, `/api/restore/targets/${s.targetId}/former`, s.cookie)).json() as { itemId: string; name: string; vm?: true }[];
    expect(former.find((one) => one.itemId === vid)).toEqual({ itemId: vid, name: 'Windows 11', path: '', states: 1, vm: true });
    const id = vmStates[0]!.id;
    expect((await get(s.app, `${vbase}/states`, s.cookie)).statusCode).toBe(404);
    expect((await get(s.app, `${vbase}/states?area=vms`, s.cookie)).statusCode).toBe(200);
    expect((await get(s.app, `${vbase}/states?area=x`, s.cookie)).json()).toEqual({ error: { code: 'invalid_input', field: 'area' } });
    const original = await post(s.app, `${vbase}/states/${id}/restore`, { area: 'vms', paths: [], root: disk, to: { kind: 'original', replace: false } }, s.cookie);
    expect(original.json()).toEqual({ error: { code: 'invalid_input', field: 'to' } });
    const back = path.join(s.t.sharesRoot, 'Zurück vm');
    fs.mkdirSync(back);
    const res = await post(s.app, `${vbase}/states/${id}/restore`, { area: 'vms', paths: [], root: disk, to: { kind: 'folder', path: back } }, s.cookie);
    expect(res.statusCode).toBe(202);
    await s.t.queue.idle();
    expect(s.t.runs.get(res.json().runId)).toMatchObject({ kind: 'restore', result: 'ok', areas: ['vms'] });
    expect(Object.values(contents(back))).toEqual(['DISK-1']);
    const stateIds = [id];
    const check = await post(s.app, `${vbase}/states/check-delete`, { stateIds, area: 'vms' }, s.cookie);
    expect(check.statusCode).toBe(200);
    const deleted = await post(s.app, `${vbase}/states/delete`, { stateIds, area: 'vms', password: ACCOUNT_PASSWORD, emptyConfirmed: true, name: 'Windows 11' }, s.cookie);
    expect(deleted.statusCode).toBe(200);
    expect(s.t.runs.get(s.t.runs.list(100).find((one) => one.kind === 'delete_states')!.id)).toMatchObject({ areas: ['vms'] });
  });
});
