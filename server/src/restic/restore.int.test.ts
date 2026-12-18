import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { ResticClient, type DumpCall, type PreviewItem, type RepoAccess } from './client.ts';
import { parseRestoreLine } from './parse.ts';
import { runResticForTest, testResticBinary } from './test-binary.ts';
import { treePathOf } from './tree-path.ts';

// The calls of stage 3a against the real restic 0.20.0: on a path everywhere, over rclone's `local` too.

const windows = process.platform === 'win32';
const TAGS = ['kind-folder', 'item-i1', 'name-dokumente'];
const HOST = 'homeserver';
const verifyMs = (): number => 60_000;
const restoreOpts = { silenceMs: 60_000, verifyMs };

/** Whether this machine lets a test create symbolic links (Windows only with the right to, else EPERM). */
const canLink = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-link-'));
  try {
    fs.writeFileSync(path.join(dir, 'f'), 'f');
    fs.symlinkSync(path.join(dir, 'f'), path.join(dir, 'l'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

/** Creates `files` (relative path -> content) below `dir`, with their folders. */
function writeFiles(dir: string, files: Record<string, string | Buffer>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/**
 * `full` relative to `dir`, with / between the folders. Only on Windows is \ a separator; on Linux it belongs to a
 * name (`back\slash.txt`) and stays.
 */
function relativeOf(dir: string, full: string): string {
  const relative = path.relative(dir, full);
  return windows ? relative.replaceAll('\\', '/') : relative;
}

/**
 * Gives every folder below `dir` (and `dir`) the rights of its owner back, so that it can be removed: restic sets the
 * rights of restored folders from the state, and a test may lock one. Never follows a link; every failure is ignored.
 */
function giveRightsBack(dir: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    fs.chmodSync(dir, 0o700 | (stat.mode & 0o777));
  } catch {
    // Not ours, or Windows: rmSync gets its chance anyway.
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) giveRightsBack(path.join(dir, name));
}

/** Every file and folder below `dir` (relative, with /) with SHA-256 and mtimeMs; links as their target. */
function fingerprint(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const relative = relativeOf(dir, full);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) result[relative] = `link ${fs.readlinkSync(full)}`;
    else if (stat.isDirectory()) result[relative] = `dir ${stat.mtimeMs}`;
    else result[relative] = `${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.mtimeMs}`;
  }
  return result;
}

/** The files below `dir` with their content (relative, with /). */
function contents(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) result[relativeOf(dir, path.join(entry.parentPath, entry.name))] = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
  }
  return result;
}

/** All bytes of a download, after restic ended well. */
async function readAll(call: DumpCall): Promise<Buffer> {
  const chunks: Buffer[] = [];
  call.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await call.done;
  return Buffer.concat(chunks);
}

/** The names in the central directory of a ZIP. */
function zipNames(zip: Buffer): string[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('kein ZIP');
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Zentralverzeichnis kaputt');
    const nameLength = zip.readUInt16LE(offset + 28);
    names.push(zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return names;
}

describe('restoring with the real restic', { timeout: 60_000 }, () => {
  let binary: string;
  let rclone: string;
  let tmp: string;
  let cacheDir: string;
  let passwordFile: string;
  let client: ResticClient;
  /** Starts of restic through `client`. */
  let started: string[][];

  beforeAll(() => {
    binary = testResticBinary();
    rclone = testRcloneBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-'));
    cacheDir = path.join(tmp, 'cache');
    passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    started = [];
    const spawnProcess = ((command: string, args: string[], options: object) => {
      started.push(args);
      return spawn(command, args, options);
    }) as unknown as typeof spawn;
    client = new ResticClient({ binary, cacheDir, spawnProcess });
  });

  afterEach(() => {
    // Also after a failed test: a folder whose rights restic or the test took away is given them back first.
    giveRightsBack(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function localRepo(): RepoAccess {
    return { location: path.join(tmp, 'ziel'), passwordFile };
  }

  /** A target over rclone's `local` in the folder `ziel-rclone`. */
  function rcloneRepo(): RepoAccess {
    const configFile = path.join(tmp, 'rclone.conf');
    fs.writeFileSync(configFile, '[ziel]\ntype = local\n', { mode: 0o600 });
    return {
      location: `rclone:ziel:${path.join(tmp, 'ziel-rclone').replaceAll('\\', '/')}`,
      passwordFile,
      env: { RCLONE_CONFIG: configFile, RCLONE_CACHE_DIR: path.join(tmp, 'rclone-cache') },
      options: [
        `rclone.program=${new RcloneClient({ binary: rclone, cacheDir }).programPath()}`,
        'rclone.args=serve restic --stdio --b2-hard-delete',
        'rclone.connections=4',
      ],
    };
  }

  /** A target with two states of `dir` (as a run writes them); `ids` newest first, `root` the folder in the tree. */
  async function stage(dir: string, repo: RepoAccess = localRepo()): Promise<{ repo: RepoAccess; root: string; ids: string[] }> {
    await client.init(repo);
    const request = { paths: [dir], excludes: [], tags: TAGS, host: HOST };
    const first = await client.backup(repo, request);
    const second = await client.backup(repo, request);
    return { repo, root: treePathOf(dir), ids: [second.snapshotId, first.snapshotId] };
  }

  /** A new empty folder to restore into, below `outer`. */
  function emptyDir(outer: string, name: string): string {
    const dir = path.join(outer, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('escapes include patterns so that [1] restores exactly that file', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Bild [1].jpg': 'mit klammer', 'Bild 1.jpg': 'ohne klammer' });
    const { repo, root, ids } = await stage(docs);
    const dest = emptyDir(tmp, 'zurueck');
    const outcome = await client.restore(repo, ids[0]!, root, ['/Bild [1].jpg'], dest, 'never', restoreOpts);
    expect(contents(dest)).toEqual({ 'Bild [1].jpg': 'mit klammer' });
    expect(outcome).toMatchObject({ restored: 1, kept: 0, failed: [] });
  });

  it('creates nothing outside --target for names with brackets, stars and question marks and refuses ..', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    // Windows has no * ? " in names and no two names that differ only in case.
    const names = ['ab.txt', 'qx.txt', 'a.txt', 'b.txt', '[ab].txt', 'Bild [1].jpg', 'Bild 1.jpg',
      ...(windows ? [] : ['a*b.txt', 'q?.txt', '"zitat".txt', 'zeile\nzwei.txt', 'back\\slash.txt', 'Foto.jpg', 'foto.jpg'])];
    writeFiles(docs, Object.fromEntries(names.map((name) => [name, `inhalt von ${JSON.stringify(name)}`])));
    const { repo, root, ids } = await stage(docs);
    const outer = path.join(tmp, 'aussen');
    const listing = await client.listDir(repo, ids[0]!, root, 100);
    for (const [i, name] of names.entries()) {
      expect(listing.entries.filter((entry) => entry.name === name), name).toHaveLength(1);
      expect((await readAll(client.dump(repo, ids[0]!, `${root}/${name}`, 60_000))).toString('utf8'), name)
        .toBe(`inhalt von ${JSON.stringify(name)}`);
      const dest = emptyDir(outer, `ziel-${i}`);
      const before = fs.readdirSync(outer).sort();
      if (/[\u0000-\u001f]/.test(name)) {
        // A control character is refused in a selection (Prüfungen im Client): its folder can be restored as a whole.
        await expect(client.restore(repo, ids[0]!, root, [`/${name}`], dest, 'never', restoreOpts)).rejects.toBeInstanceOf(TypeError);
        continue;
      }
      await client.restore(repo, ids[0]!, root, [`/${name}`], dest, 'never', restoreOpts);
      expect(contents(dest), name).toEqual({ [name]: `inhalt von ${JSON.stringify(name)}` });
      expect(fs.readdirSync(outer).sort(), name).toEqual(before);
    }
    const count = started.length;
    await expect(client.restore(repo, ids[0]!, root, ['/../x'], emptyDir(outer, 'nie'), 'never', restoreOpts)).rejects.toBeInstanceOf(TypeError);
    await expect(client.restorePreview(repo, ids[0]!, root, ['/../x'], emptyDir(outer, 'nie'), () => {})).rejects.toBeInstanceOf(TypeError);
    expect(started).toHaveLength(count);
  });

  it.each(['ls', 'dump', 'restore', 'forget'])('accepts -- before ids and paths, also for a name that begins with a dash: %s', async (command) => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { '-start.txt': 'strich', '-x/in.txt': 'drin' });
    const { repo, root, ids } = await stage(docs);
    if (command === 'ls') {
      const listing = await client.listDir(repo, ids[0]!, `${root}/-x`, 100);
      expect(listing).toMatchObject({ found: true, truncated: false });
      expect(listing.entries.map((entry) => entry.name)).toEqual(['in.txt']);
    } else if (command === 'dump') {
      expect((await readAll(client.dump(repo, ids[0]!, `${root}/-start.txt`, 60_000))).toString('utf8')).toBe('strich');
    } else if (command === 'restore') {
      const dest = emptyDir(tmp, 'zurueck');
      await client.restore(repo, ids[0]!, root, ['/-x'], dest, 'never', restoreOpts);
      expect(contents(dest)).toEqual({ '-x/in.txt': 'drin' });
    } else {
      expect(await client.forgetStates(repo, ['kind-folder', 'item-i1'], ids, { host: HOST })).toEqual({ removedIds: ids, remaining: [] });
      expect(await client.listStates(repo, ['kind-folder', 'item-i1'])).toEqual([]);
    }
    // The call ran in the fixed form: its ids and paths after --.
    const last = started.findLast((args) => args[0] === command)!;
    expect(last).toContain('--');
    const tails: Record<string, string[]> = {
      ls: [`${root}/-x`], dump: [`${root}/-start.txt`], restore: [`${ids[0]}:${root}`], forget: ids,
    };
    expect(last.slice(last.indexOf('--') + 1)).toEqual(tails[command]);
  });

  it('restorePreview writes nothing at the destination', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Verträge/weg.txt': 'weg', 'Verträge/anders.txt': 'aus dem stand', 'gleich.txt': 'gleich' });
    const { repo, root, ids } = await stage(docs);
    const dest = emptyDir(tmp, 'zurueck');
    await client.restore(repo, ids[0]!, root, [], dest, 'never', restoreOpts);
    fs.rmSync(path.join(dest, 'Verträge', 'weg.txt'));
    fs.writeFileSync(path.join(dest, 'Verträge', 'anders.txt'), 'hier geändert, länger als vorher');
    const before = fingerprint(dest);
    const items: PreviewItem[] = [];
    const counts = await client.restorePreview(repo, ids[0]!, root, [], dest, (item) => items.push(item));
    expect(fingerprint(dest)).toEqual(before);
    expect(counts).toEqual({ restored: 1, updated: 1, unchanged: 1 });
    expect(items).toContainEqual(expect.objectContaining({ path: '/Verträge', isDir: true }));
    expect(items).toContainEqual(expect.objectContaining({ path: '/Verträge/weg.txt', action: 'restored', isDir: false }));
    expect(items).toContainEqual(expect.objectContaining({ path: '/Verträge/anders.txt', action: 'updated', isDir: false }));
  });

  it('restores the selection relative to the folder', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Verträge/a.pdf': 'a', 'Verträge/b.pdf': 'b', 'c.txt': 'c' });
    const { repo, root, ids } = await stage(docs);
    const dest = emptyDir(tmp, 'zurueck');
    await client.restore(repo, ids[0]!, root, ['/Verträge/a.pdf'], dest, 'never', restoreOpts);
    expect(contents(dest)).toEqual({ 'Verträge/a.pdf': 'a' });
  });

  it('keeps an existing file with never and replaces it with if-changed', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'a.txt': 'aus dem stand', 'b.txt': 'b' });
    const { repo, root, ids } = await stage(docs);
    const dest = emptyDir(tmp, 'zurueck');
    writeFiles(dest, { 'a.txt': 'lokal geändert' });
    expect(await client.restore(repo, ids[0]!, root, [], dest, 'never', restoreOpts)).toMatchObject({ restored: 1, kept: 1, failed: [] });
    expect(contents(dest)).toEqual({ 'a.txt': 'lokal geändert', 'b.txt': 'b' });
    expect(await client.restore(repo, ids[0]!, root, [], dest, 'if-changed', restoreOpts)).toMatchObject({ restored: 1, kept: 1, failed: [] });
    expect(contents(dest)).toEqual({ 'a.txt': 'aus dem stand', 'b.txt': 'b' });
  });

  it('walks the whole state and stops when told', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Verträge/a.pdf': 'a', 'Verträge/b.pdf': 'b', 'c.txt': 'c' });
    const { repo, root, ids } = await stage(docs);
    const all: string[] = [];
    expect(await client.walkTree(repo, ids[0]!, root, (entry) => all.push(`${entry.path} ${entry.type}`) > 0)).toEqual({ stopped: false });
    expect(all.sort()).toEqual(['/Verträge dir', '/Verträge/a.pdf file', '/Verträge/b.pdf file', '/c.txt file']);
    const some: string[] = [];
    expect(await client.walkTree(repo, ids[0]!, root, (entry) => some.push(entry.path) < 2)).toEqual({ stopped: true });
    expect(some).toHaveLength(2);
  });

  it('dumps a folder as a zip', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Verträge/a.pdf': 'a', 'Verträge/b.pdf': 'b', 'c.txt': 'c' });
    const { repo, root, ids } = await stage(docs);
    const names = zipNames(await readAll(client.dumpZip(repo, ids[0]!, root, '/Verträge', 60_000)));
    expect(names).toContain('Verträge/a.pdf');
    expect(names).toContain('Verträge/b.pdf');
    expect(names.every((name) => name.startsWith('Verträge/'))).toBe(true);
    await expect(readAll(client.dumpZip(repo, ids[0]!, root, '/fehlt', 60_000))).rejects.toMatchObject({ name: 'ResticError', command: 'dump' });
  });

  it('forgets exactly the given states by id', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'a.txt': 'a' });
    const { repo, ids } = await stage(docs);
    const third = await client.backup(repo, { paths: [docs], excludes: [], tags: TAGS, host: HOST });
    const tags: ['kind-folder', `item-${string}`] = ['kind-folder', 'item-i1'];
    const result = await client.forgetStates(repo, tags, ids, { host: HOST, name: 'Dokumente' });
    expect(result.removedIds).toEqual(ids);
    expect(result.remaining.map((s) => s.id)).toEqual([third.snapshotId]);
    expect(result.remaining[0]!.tags).toEqual(TAGS);
    expect((await client.listStates(repo, tags)).map((s) => s.id)).toEqual([third.snapshotId]);
    // A state that is gone now: nothing is deleted.
    await expect(client.forgetStates(repo, tags, [ids[0]!, third.snapshotId], { host: HOST })).rejects.toMatchObject({ rule: 'missing', id: ids[0] });
    expect((await client.listStates(repo, tags)).map((s) => s.id)).toEqual([third.snapshotId]);
  });

  it('lists states newest first with their summary', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'a.txt': 'a'.repeat(1000) });
    const { repo, ids } = await stage(docs);
    const states = await client.listStates(repo, ['kind-folder', 'item-i1']);
    expect(states.map((s) => s.id)).toEqual(ids);
    expect(states[0]!.summary).toMatchObject({ sizeBytes: 1000, files: 1 });
    expect(await client.listDir(repo, ids[0]!, `${treePathOf(docs)}/fehlt`, 10)).toEqual({ found: false, entries: [], truncated: false });
  });

  it.each(['path', 'rclone'] as const)('leaves a target bit-identical after snapshots, ls, restore and dump: %s', async (over) => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Verträge/a.pdf': 'a', 'b.txt': 'b' });
    const { repo, root, ids } = await stage(docs, over === 'path' ? localRepo() : rcloneRepo());
    const folder = path.join(tmp, over === 'path' ? 'ziel' : 'ziel-rclone');
    const before = fingerprint(folder);
    const dest = emptyDir(tmp, 'zurueck');
    await client.listStates(repo, ['kind-folder']);
    await client.listDir(repo, ids[0]!, root, 100);
    await client.walkTree(repo, ids[0]!, root, () => true);
    await client.restorePreview(repo, ids[0]!, root, [], dest, () => {});
    await client.restore(repo, ids[0]!, root, [], dest, 'never', restoreOpts);
    await readAll(client.dump(repo, ids[0]!, `${root}/b.txt`, 60_000));
    await readAll(client.dumpZip(repo, ids[0]!, root, '/Verträge', 60_000));
    expect(fingerprint(folder)).toEqual(before);
    expect(contents(dest)).toEqual({ 'Verträge/a.pdf': 'a', 'b.txt': 'b' });
  });

  /** Arguments as restore() builds them, for a restic run without the client (Probe 16 needs its exit code and lines). */
  function restoreArgs(repo: RepoAccess, id: string, root: string, target: string, overwrite: string): string[] {
    return ['restore', '--json', '--no-lock', '--verify', '--verbose=2', `--overwrite=${overwrite}`, `--repo=${repo.location}`,
      `--target=${target}`, '--', `${id}:${root}`];
  }

  it.skipIf(!canLink)('probe 16: links and type mismatches below the destination', async () => {
    const docs = path.join(tmp, 'src', 'Dokumente');
    writeFiles(docs, { 'Verträge/a.pdf': 'aus dem stand', 'Verträge/alt.txt': 'aus dem stand', 'a.txt': 'aus dem stand', b: 'b ist eine datei', 'c/inner.txt': 'c ist ein ordner' });
    const { repo, root, ids } = await stage(docs);
    const hide = (text: string): string => text.replaceAll(tmp, '<tmp>').replaceAll(tmp.replaceAll('\\', '/'), '<tmp>').replaceAll(JSON.stringify(tmp).slice(1, -1), '<tmp>');
    const kindOf = (file: string): string => {
      try {
        const stat = fs.lstatSync(file);
        return stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file';
      } catch {
        return 'missing';
      }
    };
    const cases: Record<string, unknown>[] = [];
    // A case that throws is written into the probe as its failure, so that the line PROBE16 is printed in any case.
    const probeCase = (overwrite: string): Record<string, unknown> => {
      const outside = path.join(tmp, `aussen-${overwrite}`);
      writeFiles(outside, { 'ordner/alt.txt': 'aussen', 'datei.txt': 'aussen' });
      const dest = emptyDir(tmp, `p16-${overwrite}`);
      fs.symlinkSync(path.join(outside, 'ordner'), path.join(dest, 'Verträge'), 'dir');
      fs.symlinkSync(path.join(outside, 'datei.txt'), path.join(dest, 'a.txt'), 'file');
      writeFiles(dest, { 'b/drin.txt': 'b ist ein ordner', c: 'c ist eine datei' });
      const outsideBefore = fingerprint(outside);
      const run = runResticForTest(binary, restoreArgs(repo, ids[0]!, root, dest, overwrite), {
        PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: cacheDir, RESTIC_PROGRESS_FPS: '2',
      });
      // restic writes its error lines to stderr (seen on Windows), the rest to stdout: the client reads both.
      const raw = [...run.stdout.split('\n'), ...run.stderr.split('\n')].map((line) => line.trim()).filter((line) => line !== '');
      const lines = raw.map((line) => parseRestoreLine(line));
      const outsideAfter = fingerprint(outside);
      return {
        overwrite,
        exitCode: run.status,
        errors: lines.flatMap((line) => line?.kind === 'error' ? [{ item: line.item, message: hide(line.message) }] : []),
        errorsOnStderr: run.stderr.includes('"message_type":"error"'),
        items: lines.flatMap((line) => line?.kind === 'item' ? [`${line.action} ${line.item}`] : []),
        summary: lines.find((line) => line?.kind === 'summary') ?? null,
        other: raw.filter((_line, i) => lines[i] === null).map(hide).slice(0, 10),
        outsideChanged: Object.keys({ ...outsideBefore, ...outsideAfter }).filter((key) => outsideBefore[key] !== outsideAfter[key]),
        outsideContent: { 'ordner/alt.txt': fs.readFileSync(path.join(outside, 'ordner', 'alt.txt'), 'utf8'), 'datei.txt': fs.readFileSync(path.join(outside, 'datei.txt'), 'utf8') },
        after: Object.fromEntries(['Verträge', 'a.txt', 'b', 'c'].map((name) => [name, kindOf(path.join(dest, name))])),
      };
    };
    for (const overwrite of ['never', 'if-changed']) {
      try {
        cases.push(probeCase(overwrite));
      } catch (err) {
        cases.push({ overwrite, failure: hide(err instanceof Error ? `${err.name}: ${err.message}` : String(err)) });
      }
    }
    const probe = { probe: 16, platform: process.platform, restic: '0.20.0', cases };
    const file = path.join(tmp, 'probe-16.json');
    fs.writeFileSync(file, JSON.stringify(probe, null, 2));
    console.log(`PROBE16 ${JSON.stringify(probe)}`);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(probe);
    expect(cases).toHaveLength(2);
    expect(cases.filter((one) => 'failure' in one)).toEqual([]);
  });
});
