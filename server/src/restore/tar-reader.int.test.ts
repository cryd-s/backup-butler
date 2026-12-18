import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { readTar, type TarEntry } from './tar-reader.ts';

// The tar reader against the tar that the real restic 0.20.0 writes (`dump --archive=tar`): ustar headers with a prefix,
// PAX headers for long names, folders, empty files, links and extended attributes.

const LONG_PAX = `${'L'.repeat(150)}.txt`;
const LONG_DEEP = 'Sehr_langer_Ordnername_fuer_den_Test_der_Aufteilung_im_ustar_Kopf/Zweiter_langer_Ordnername_ebenfalls_ziemlich_lang/datei.txt';

/** Pseudo-random bytes from a small LCG with a fixed seed (no Math.random: the test sees the same bytes every run). */
function lcgBytes(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

/** Every file of the fixture (relative to the folder `Dokumente`, with /) and its content as bytes. */
const FILES: Record<string, Buffer> = {
  'Verträge/Miete.txt': Buffer.from('Miete: 500 Euro\n'),
  'leer.txt': Buffer.alloc(0),
  'Grüße äöü ß.txt': Buffer.from('Grüße\n'),
  [LONG_PAX]: Buffer.from('langer Name\n'),
  [LONG_DEEP]: Buffer.from('tiefer Weg\n'),
  // Bodies that fill a block exactly, overshoot it by one byte and span many chunks of the pipe.
  'block-512.bin': lcgBytes(512, 1),
  'block-513.bin': lcgBytes(513, 2),
  'zufall-300k.bin': lcgBytes(300 * 1024, 3),
};

interface Seen { path: string; kind: TarEntry['kind']; content: Buffer; linkTarget: string }

describe('the tar of restic, read by the reader of the project', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let src: string;
  let docs: string;
  let repo: RepoAccess;
  let client: ResticClient;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-tar-'));
    src = path.join(tmp, 'src');
    docs = path.join(src, 'Dokumente');
    fs.mkdirSync(docs, { recursive: true });
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
    client = new ResticClient({ binary, cacheDir: path.join(tmp, 'cache') });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** The environment restic gets from runResticForTest: exactly this and nothing else, so PATH is given. */
  function resticEnv(): Record<string, string> {
    return { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: path.join(tmp, 'cache') };
  }

  function writeFixture(): void {
    for (const [name, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(docs, name)), { recursive: true });
      fs.writeFileSync(path.join(docs, name), content);
    }
    fs.mkdirSync(path.join(docs, 'Leer'));
  }

  /** Backs `docs` up with restic itself (not through the client) and returns the state's id. */
  function backUp(): string {
    const init = runResticForTest(binary, ['init', `--repo=${repo.location}`], resticEnv());
    expect(init.status, init.stderr).toBe(0);
    const backup = runResticForTest(binary, ['backup', `--repo=${repo.location}`, '--', docs], resticEnv());
    expect(backup.status, backup.stderr).toBe(0);
    const snapshots = runResticForTest(binary, ['snapshots', '--json', `--repo=${repo.location}`], resticEnv());
    expect(snapshots.status, snapshots.stderr).toBe(0);
    return (JSON.parse(snapshots.stdout) as Array<{ id: string }>)[0]!.id;
  }

  function lsOf(id: string, treePath: string): string {
    const ls = runResticForTest(binary, ['ls', '--json', '--no-lock', '--recursive', `--repo=${repo.location}`, id, '--', treePath], resticEnv());
    expect(ls.status, ls.stderr).toBe(0);
    return ls.stdout;
  }

  /** The paths below `Dokumente` with their types in the order of `restic ls` (its `path` minus the tree path of `Dokumente`). */
  function lsOrder(id: string): Array<{ path: string; type: string }> {
    const root = treePathOf(docs);
    const nodes: Array<{ path: string; type: string }> = [];
    for (const line of lsOf(id, root).split('\n')) {
      if (!line.startsWith('{')) continue;
      const node = JSON.parse(line) as { struct_type?: string; path?: string; type?: string };
      if (node.struct_type !== 'node' || node.path === undefined || node.type === undefined) continue;
      if (node.path === root) continue;
      expect(node.path.startsWith(`${root}/`), node.path).toBe(true);
      nodes.push({ path: node.path.slice(root.length + 1), type: node.type });
    }
    return nodes;
  }

  /** Reads the tar on `input` to its end (restic writes no entry for the folder itself; every path starts with `Dokumente`). */
  async function readEntries(input: AsyncIterable<Buffer>): Promise<Seen[]> {
    const seen: Seen[] = [];
    for await (const entry of readTar(input)) {
      const chunks: Buffer[] = [];
      for await (const chunk of entry.body) chunks.push(chunk);
      const parts = entry.parts.map((p) => p.name);
      expect(entry.parts.every((p) => p.exact)).toBe(true);
      expect(parts[0]).toBe('Dokumente');
      seen.push({ path: parts.slice(1).join('/'), kind: entry.kind, content: Buffer.concat(chunks), linkTarget: entry.linkTarget });
    }
    return seen;
  }

  /** The tar of `Dokumente` read straight from restic's stream. */
  async function readDump(id: string): Promise<Seen[]> {
    const call = client.dumpTar(repo, id, treePathOf(src), '/Dokumente', 60_000);
    try {
      const seen = await readEntries(call.stream);
      await call.done;
      return seen;
    } catch (error) {
      // Leaving the reader is no cancel: whoever owns restic's stdout ends it.
      call.stream.destroy();
      await call.done.catch(() => {});
      throw error;
    }
  }

  /** The raw bytes of restic's tar of `Dokumente`, once read to restic's end. */
  async function collectDump(id: string): Promise<Buffer> {
    const call = client.dumpTar(repo, id, treePathOf(src), '/Dokumente', 60_000);
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of call.stream) chunks.push(chunk as Buffer);
      await call.done;
    } catch (error) {
      call.stream.destroy();
      await call.done.catch(() => {});
      throw error;
    }
    return Buffer.concat(chunks);
  }

  it('reads the tar restic writes for a folder with umlauts, long names, an empty folder and an empty file', async () => {
    writeFixture();
    const id = backUp();
    const order = lsOrder(id);
    // The fixture holds the names that are meant to reach the PAX path and the ustar prefix.
    expect(order.map((n) => n.path)).toEqual(expect.arrayContaining([LONG_PAX, LONG_DEEP, 'Leer', 'leer.txt', 'Grüße äöü ß.txt']));
    expect(Buffer.byteLength(LONG_DEEP)).toBeGreaterThan(100);
    expect(Buffer.byteLength(`Dokumente/${LONG_PAX}`)).toBeGreaterThan(100);

    // The raw tar shows how restic wrote the names: the deep ASCII path through the ustar prefix field (no PAX record for
    // it), the long and the umlaut names through PAX `path=` records, so the test cannot go green without the prefix.
    const raw = await collectDump(id);
    expect(raw.includes('path=Dokumente/Sehr_langer'), 'the deep path is in the ustar prefix, not in a PAX record').toBe(false);
    expect(raw.includes(`path=Dokumente/${LONG_PAX}`), 'a PAX record for the long name').toBe(true);
    expect(raw.includes('path=Dokumente/Grüße'), 'a PAX record for the umlaut name').toBe(true);
    async function* replay(): AsyncGenerator<Buffer> {
      yield raw;
    }
    // The whole tar in one chunk, and the same tar as restic's pipe delivers it, in several chunks.
    const whole = await readEntries(replay());
    const seen = await readDump(id);
    for (const entries of [whole, seen]) {
      expect(entries.map((s) => [s.path, s.kind])).toEqual(order.map((n) => [n.path, n.type === 'dir' ? 'dir' : 'file']));
      for (const entry of entries) {
        if (entry.kind === 'file') expect(entry.content.equals(FILES[entry.path]!), entry.path).toBe(true);
        else expect(entry.content.length).toBe(0);
      }
      expect(entries.filter((e) => e.kind === 'file').map((e) => e.path).sort()).toEqual(Object.keys(FILES).sort());
    }
  }, 60_000);

  // Linux only: a link needs no special right there, python3 sets the attribute, restic stores it as a PAX record.
  it.skipIf(process.platform !== 'linux')('reads a link and an extended attribute restic wrote (Linux: Verknüpfungen ohne Sonderrechte, xattr)', async (ctx) => {
    writeFixture();
    // A relative target counts from the link's own folder: link.txt and leer.txt lie in the same folder.
    fs.symlinkSync('leer.txt', path.join(docs, 'link.txt'));
    const miete = path.join(docs, 'Verträge', 'Miete.txt');
    const script = "import os,sys; os.setxattr(sys.argv[1], 'user.DOSATTRIB', b'0x20\\0\\n')";
    const set = spawnSync('python3', ['-c', script, miete], { encoding: 'utf8' });
    if (set.error !== undefined && (set.error as NodeJS.ErrnoException).code === 'ENOENT') {
      // No python3: CI must fail, a local run is skipped with the reason.
      if (process.env.CI === 'true') throw new Error('python3 fehlt: der Test des erweiterten Attributs braucht es');
      ctx.skip('python3 fehlt: das erweiterte Attribut kann nicht gesetzt werden');
    }
    if (set.error !== undefined || set.status !== 0) {
      throw new Error(`os.setxattr gelang nicht (Status ${set.status}): ${set.stderr}`);
    }
    const id = backUp();

    const raw = await collectDump(id);
    // restic must have stored the attribute and written the record this reader has to pass over; otherwise the test proves nothing.
    if (!raw.includes('SCHILY.xattr.user.DOSATTRIB=')) {
      throw new Error('Das Attribut ist nicht im tar angekommen: das Dateisystem hat es abgelehnt oder restic hat es nicht gelesen');
    }
    async function* replay(): AsyncGenerator<Buffer> {
      yield raw;
    }
    const seen = await readEntries(replay());
    expect(seen.find((s) => s.path === 'link.txt')).toMatchObject({ kind: 'link', linkTarget: 'leer.txt' });
    expect(seen.find((s) => s.path === 'Verträge/Miete.txt')?.content.equals(FILES['Verträge/Miete.txt']!)).toBe(true);
    expect(seen.map((s) => s.path)).toEqual(lsOrder(id).map((n) => n.path));
  }, 60_000);
});
