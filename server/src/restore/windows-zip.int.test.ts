import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, type DumpCall, type RepoAccess } from '../restic/client.ts';
import { runResticForTest, testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { ZIP_BUFFER_MAX } from './caps.ts';
import { CHANGED_NAMES_FILE, windowsZip } from './windows-zip.ts';
import { unpackWithSystemTools, zipEntries } from './zip-tools.test-helper.ts';

// windowsZip on the tar of the real restic 0.20.0: a state with names Windows refuses goes into a ZIP that the tools of
// the system unpack (tar.exe, Expand-Archive and the Explorer's ZIP folder on Windows, unzip on Linux), every file with
// its content, every change named in the list.

const GRUESSE = 'Gr\u00fc\u00dfe.txt';
const VERTRAEGE = 'Vertr\u00e4ge';
const LONG_DEEP = 'Sehr_langer_Ordnername_fuer_den_Test_der_Aufteilung_im_ustar_Kopf/Zweiter_langer_Ordnername_ebenfalls_ziemlich_lang/datei.txt';

/** Pseudo-random bytes from a small LCG with a fixed seed. */
function lcgBytes(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

const sha = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

/** Every file (path below `dir` with '/', SHA-256) and folder below `dir`. Only path.sep becomes '/' (on Linux a '\' is part of a name). */
function treeOf(dir: string): { files: Record<string, string>; dirs: string[] } {
  const files: Record<string, string> = {};
  const dirs: string[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(childRel);
        walk(childAbs, childRel);
      } else {
        files[childRel] = sha(fs.readFileSync(childAbs));
      }
    }
  };
  walk(dir, '');
  return { files, dirs: dirs.sort() };
}

/** The pairs of the list file: [path in the ZIP with '\', name in the state], in its order. */
function listPairs(text: string): [string, string][] {
  const lines = text.replace(/^\ufeff/u, '').split('\r\n');
  // Eight lines of head; the file ends with CRLF.
  const body = lines.slice(8, -1);
  const pairs: [string, string][] = [];
  for (let i = 0; i < body.length; i += 2) pairs.push([body[i]!, body[i + 1]!.replace(/^ {4}im Stand: /u, '')]);
  return pairs;
}

describe('windowsZip with the real restic', { timeout: 120_000 }, () => {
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
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-wzip-'));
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

  function init(): void {
    const result = runResticForTest(binary, ['init', `--repo=${repo.location}`], resticEnv());
    expect(result.status, result.stderr).toBe(0);
  }

  function lastStateId(): string {
    const snapshots = runResticForTest(binary, ['snapshots', '--json', `--repo=${repo.location}`], resticEnv());
    expect(snapshots.status, snapshots.stderr).toBe(0);
    const states = JSON.parse(snapshots.stdout) as Array<{ id: string; time: string }>;
    return states.sort((a, b) => a.time.localeCompare(b.time)).at(-1)!.id;
  }

  /** Backs the folder `Dokumente` up from the disk with restic itself and returns the state's id. */
  function backUpDocs(): string {
    init();
    const backup = runResticForTest(binary, ['backup', `--repo=${repo.location}`, '--', docs], resticEnv());
    expect(backup.status, backup.stderr).toBe(0);
    return lastStateId();
  }

  /** The tar of `Dokumente` of state `id` (below the tree path `treeRoot`) as restic dumps it. */
  function dumpDocs(id: string, treeRoot: string): DumpCall {
    return client.dumpTar(repo, id, treeRoot, '/Dokumente', 60_000);
  }

  /** windowsZip of the dump into a file; returns the file. */
  async function zipToFile(call: DumpCall, name: string): Promise<string> {
    const zip = windowsZip(call, { writer: { bufferMax: ZIP_BUFFER_MAX } });
    const file = path.join(tmp, name);
    await Promise.all([pipeline(zip.stream, fs.createWriteStream(file)), zip.done]);
    return file;
  }

  /**
   * Unpacks `zipFile` with every tool of the system and checks each result: exactly the files of `files` (path in the
   * ZIP -> original content) plus the list, the folders of `dirs` and those on the way, and the list naming exactly `changes`.
   */
  async function expectUnpacked(zipFile: string, files: Record<string, Buffer>, dirs: string[], changes: [string, string][]): Promise<string[]> {
    const into = path.join(tmp, `aus-${path.basename(zipFile, '.zip')}`);
    fs.mkdirSync(into);
    const results = await unpackWithSystemTools(zipFile, into, { explorer: true });
    const wantDirs = new Set(dirs);
    for (const name of Object.keys(files)) {
      const parts = name.split('/');
      for (let i = 1; i < parts.length; i++) wantDirs.add(parts.slice(0, i).join('/'));
    }
    for (const { tool, dir } of results) {
      const tree = treeOf(dir);
      const list = fs.readFileSync(path.join(dir, CHANGED_NAMES_FILE), 'utf8');
      const { [CHANGED_NAMES_FILE]: listHash, ...rest } = tree.files;
      expect(listHash, tool).toBeDefined();
      expect({ tool, files: rest, dirs: tree.dirs }).toEqual({
        tool, files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha(content)])), dirs: [...wantDirs].sort(),
      });
      expect({ tool, changes: listPairs(list).sort() }).toEqual({ tool, changes: [...changes].sort() });
    }
    return results.map((r) => r.tool);
  }

  it('brings every file of a state with names Windows refuses into the ZIP with its content', async (ctx) => {
    // Stand A from the disk.
    const files: Record<string, Buffer> = {
      [`Dokumente/${VERTRAEGE}/Miete.txt`]: Buffer.from('Miete: 500 Euro\n'),
      'Dokumente/gross.bin': lcgBytes(5 * 1024 * 1024, 20261201),
      'Dokumente/leer.txt': Buffer.alloc(0),
      [`Dokumente/${GRUESSE}`]: Buffer.from('Gr\u00fc\u00dfe\n'),
      'Dokumente/CON_.txt': Buffer.from('con\n'),
    };
    const changes: [string, string][] = [['Dokumente\\CON_.txt', 'CON.txt']];
    fs.mkdirSync(path.join(docs, VERTRAEGE));
    fs.writeFileSync(path.join(docs, VERTRAEGE, 'Miete.txt'), files[`Dokumente/${VERTRAEGE}/Miete.txt`]!);
    fs.mkdirSync(path.join(docs, 'Leer'));
    fs.writeFileSync(path.join(docs, 'gross.bin'), files['Dokumente/gross.bin']!);
    fs.writeFileSync(path.join(docs, 'leer.txt'), files['Dokumente/leer.txt']!);
    fs.writeFileSync(path.join(docs, GRUESSE), files[`Dokumente/${GRUESSE}`]!);
    const pictures = path.join(docs, 'Bilder');
    fs.mkdirSync(pictures);
    let twins = true;
    if (process.platform === 'win32') {
      // Z10: Windows makes CON.txt only through a path that skips its rules.
      fs.writeFileSync(`\\\\?\\${path.join(docs, 'CON.txt')}`, 'con\n');
      // Without admin rights the folder takes Foto.jpg and foto.jpg as two files; if fsutil fails, only the twins drop out (F13).
      const fsutil = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', pictures, 'enable'], { encoding: 'utf8', windowsHide: true });
      if (fsutil.status !== 0) {
        twins = false;
        process.stderr.write(`fsutil setCaseSensitiveInfo gelang nicht (Ausgang ${fsutil.status}): ohne die Zwillinge Foto.jpg/foto.jpg\n`);
      }
    } else {
      fs.writeFileSync(path.join(docs, 'CON.txt'), 'con\n');
      // Names Windows cannot even create on its disk.
      const linuxOnly: [string, string, string][] = [
        ['ende.', 'ende_', 'Ende\n'], ['raum ', 'raum_', 'Raum\n'], ['a\\b.txt', 'a_b.txt', 'Strich\n'],
      ];
      for (const [stateName, zipName, content] of linuxOnly) {
        fs.writeFileSync(path.join(docs, stateName), content);
        files[`Dokumente/${zipName}`] = Buffer.from(content);
        changes.push([`Dokumente\\${zipName}`, stateName]);
      }
      fs.mkdirSync(path.join(docs, 'Fotos: 2024'));
      fs.writeFileSync(path.join(docs, 'Fotos: 2024', 'Bericht: 2026?.txt'), 'bericht\n');
      files['Dokumente/Fotos_ 2024/Bericht_ 2026_.txt'] = Buffer.from('bericht\n');
      changes.push(['Dokumente\\Fotos_ 2024', 'Fotos: 2024'], ['Dokumente\\Fotos_ 2024\\Bericht_ 2026_.txt', 'Bericht: 2026?.txt']);
    }
    if (twins) {
      fs.writeFileSync(path.join(pictures, 'Foto.jpg'), 'gross\n');
      fs.writeFileSync(path.join(pictures, 'foto.jpg'), 'klein\n');
      expect(fs.readdirSync(pictures).sort()).toEqual(['Foto.jpg', 'foto.jpg']);
      files['Dokumente/Bilder/Foto.jpg'] = Buffer.from('gross\n');
      files['Dokumente/Bilder/foto (2).jpg'] = Buffer.from('klein\n');
      changes.push(['Dokumente\\Bilder\\foto (2).jpg', 'foto.jpg']);
    }
    const idA = backUpDocs();
    const zipA = await zipToFile(dumpDocs(idA, treePathOf(src)), 'stand-a.zip');
    const tools = await expectUnpacked(zipA, files, ['Dokumente/Leer', 'Dokumente/Bilder'], changes);
    expect(tools).toEqual(process.platform === 'win32' ? ['tar', 'expand', 'explorer'] : ['unzip']);

    // Stand B through stdin (every system): the folders come from the name restic is given.
    const stdin = runResticForTest(binary, [
      'backup', `--repo=${repo.location}`, '--stdin', '--stdin-filename=Dokumente/Fotos: 2024/Bericht: 2026?.txt',
    ], resticEnv(), { input: 'bericht\n' });
    expect(stdin.status, stdin.stderr).toBe(0);
    const idB = lastStateId();
    expect(idB).not.toBe(idA);
    const ls = runResticForTest(binary, ['ls', '--json', '--no-lock', `--repo=${repo.location}`, idB], resticEnv());
    expect(ls.status, ls.stderr).toBe(0);
    const paths = ls.stdout.split('\n').filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { struct_type?: string; path?: string })
      .filter((node) => node.struct_type === 'node').map((node) => node.path);
    expect(paths).toContain('/Dokumente/Fotos: 2024/Bericht: 2026?.txt');
    const zipB = await zipToFile(dumpDocs(idB, '/'), 'stand-b.zip');
    await expectUnpacked(zipB, { 'Dokumente/Fotos_ 2024/Bericht_ 2026_.txt': Buffer.from('bericht\n') }, [], [
      ['Dokumente\\Fotos_ 2024', 'Fotos: 2024'], ['Dokumente\\Fotos_ 2024\\Bericht_ 2026_.txt', 'Bericht: 2026?.txt'],
    ]);
    if (!twins) ctx.annotate('fsutil setCaseSensitiveInfo gelang nicht: ohne die Zwillinge');
  }, 120_000);

  // Windows only: the Explorer's ZIP folder is the judge. It drops a blank at the start of a name and blanks of other
  // kinds at either end when it unpacks (A1); names that differ only by such a blank must still arrive as two files.
  it.skipIf(process.platform !== 'win32')('keeps names apart that the Explorer would trim into one, judged by the Explorer', async () => {
    const files: Record<string, Buffer> = {
      'Dokumente/_Foto.jpg': Buffer.from('mit Leerzeichen vorn\n'),
      'Dokumente/Foto.jpg': Buffer.from('ohne\n'),
      'Dokumente/x': Buffer.from('x\n'),
      'Dokumente/x_': Buffer.from('x mit festem Leerzeichen hinten\n'),
      'Dokumente/_Ordner/a.txt': Buffer.from('a im Ordner mit Leerzeichen\n'),
      'Dokumente/Ordner/a.txt': Buffer.from('a im Ordner\n'),
    };
    const onDisk: Record<string, Buffer> = {
      ' Foto.jpg': files['Dokumente/_Foto.jpg']!,
      'Foto.jpg': files['Dokumente/Foto.jpg']!,
      'x': files['Dokumente/x']!,
      'x\u00a0': files['Dokumente/x_']!,
      ' Ordner/a.txt': files['Dokumente/_Ordner/a.txt']!,
      'Ordner/a.txt': files['Dokumente/Ordner/a.txt']!,
    };
    for (const [name, content] of Object.entries(onDisk)) {
      fs.mkdirSync(path.dirname(path.join(docs, name)), { recursive: true });
      fs.writeFileSync(path.join(docs, name), content);
    }
    // NTFS keeps both blanks: the state holds the names as they are.
    expect(fs.readdirSync(docs).sort()).toEqual([' Foto.jpg', ' Ordner', 'Foto.jpg', 'Ordner', 'x', 'x\u00a0']);
    const id = backUpDocs();
    const zip = await zipToFile(dumpDocs(id, treePathOf(src)), 'leerzeichen.zip');
    const tools = await expectUnpacked(zip, files, [], [
      ['Dokumente\\_Foto.jpg', ' Foto.jpg'], ['Dokumente\\_Ordner', ' Ordner'], ['Dokumente\\x_', 'x\u00a0'],
    ]);
    expect(tools).toEqual(['tar', 'expand', 'explorer']);
  }, 120_000);

  // Linux only: a name that is no UTF-8, a pipe and an extended attribute (set with python3) exist only there.
  it.skipIf(process.platform !== 'linux')('renames a name that is no valid UTF-8, brings a pipe as an empty file and skips an extended attribute', async (ctx) => {
    const miete = path.join(docs, 'Miete.txt');
    fs.writeFileSync(miete, 'Miete: 500 Euro\n');
    // A Buffer path: the bytes of the name as they are, 0xff no UTF-8.
    fs.writeFileSync(Buffer.concat([Buffer.from(`${docs}/f`), Buffer.from([0xff]), Buffer.from('o.txt')]), 'kaputt\n');
    const fifo = spawnSync('mkfifo', [path.join(docs, 'rohr')], { encoding: 'utf8' });
    if (fifo.error !== undefined || fifo.status !== 0) throw new Error(`mkfifo gelang nicht (Status ${fifo.status}): ${fifo.stderr}`);
    const script = "import os,sys; os.setxattr(sys.argv[1], 'user.DOSATTRIB', b'0x20\\0\\n')";
    const set = spawnSync('python3', ['-c', script, miete], { encoding: 'utf8' });
    if (set.error !== undefined && (set.error as NodeJS.ErrnoException).code === 'ENOENT') {
      // No python3: CI must fail, a local run is skipped with the reason.
      if (process.env.CI === 'true') throw new Error('python3 fehlt: der Test des erweiterten Attributs braucht es');
      ctx.skip('python3 fehlt: das erweiterte Attribut kann nicht gesetzt werden');
    }
    if (set.error !== undefined || set.status !== 0) throw new Error(`os.setxattr gelang nicht (Status ${set.status}): ${set.stderr}`);
    const id = backUpDocs();

    // restic must have written the record the reader passes over; otherwise the test proves nothing.
    const raw = dumpDocs(id, treePathOf(src));
    const [tar] = await Promise.all([buffer(raw.stream), raw.done]);
    if (!tar.includes('SCHILY.xattr.user.DOSATTRIB=')) {
      throw new Error('Das Attribut ist nicht im tar angekommen: das Dateisystem hat es abgelehnt oder restic hat es nicht gelesen');
    }
    const zip = await zipToFile(dumpDocs(id, treePathOf(src)), 'linux.zip');
    // The names stated here, not taken from restic ls: the pipe is an entry of its own kind there.
    const files: Record<string, Buffer> = {
      'Dokumente/Miete.txt': Buffer.from('Miete: 500 Euro\n'),
      'Dokumente/f\ufffdo.txt': Buffer.from('kaputt\n'),
      'Dokumente/rohr': Buffer.alloc(0),
    };
    expect(zipEntries(fs.readFileSync(zip)).map((e) => e.name).sort()).toEqual([...Object.keys(files), CHANGED_NAMES_FILE].sort());
    await expectUnpacked(zip, files, [], [['Dokumente\\f\ufffdo.txt', 'f\ufffdo.txt']]);
  }, 120_000);

  it('reads restic\'s order without tar_order for nested folders and twins', async (ctx) => {
    const files: Record<string, string> = {
      'A/x.txt': 'x\n',
      'Ebene1/Ebene2/Ebene3/datei.txt': 'tief\n',
      [LONG_DEEP]: 'tiefer Weg\n',
      'Z.txt': 'Z\n',
      '_a.txt': '_\n',
      'a.txt': 'a\n',
      '\u00e4.txt': '\u00e4\n',
    };
    const level1 = path.join(docs, 'Ebene1');
    fs.mkdirSync(level1);
    let twins = true;
    if (process.platform === 'win32') {
      const fsutil = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', level1, 'enable'], { encoding: 'utf8', windowsHide: true });
      twins = fsutil.status === 0;
    }
    if (twins) {
      files['Ebene1/ebene2/Ebene3/datei.txt'] = 'zwilling\n';
      files['Ebene1/ebene2/y.txt'] = 'y\n';
    }
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(docs, name)), { recursive: true });
      fs.writeFileSync(path.join(docs, name), content);
    }
    if (twins) expect(fs.readdirSync(level1).sort()).toEqual(['Ebene2', 'ebene2']);
    const id = backUpDocs();
    const zip = windowsZip(dumpDocs(id, treePathOf(src)), { writer: { bufferMax: ZIP_BUFFER_MAX } });
    const [bytes] = await Promise.all([buffer(zip.stream), zip.done]);
    const entries = zipEntries(bytes);
    const want: Record<string, string> = {};
    for (const [name, content] of Object.entries(files)) want[`Dokumente/${name.replace('Ebene1/ebene2/', 'Ebene1/ebene2 (2)/')}`] = content;
    const got = Object.fromEntries(entries.filter((e) => !e.name.endsWith('/') && e.name !== CHANGED_NAMES_FILE)
      .map((e) => [e.name, e.content.toString('utf8')]));
    expect(got).toEqual(want);
    expect(entries.some((e) => e.name === CHANGED_NAMES_FILE)).toBe(twins);
    if (!twins) ctx.annotate('fsutil setCaseSensitiveInfo gelang nicht: ohne den Zwilling ebene2');
  }, 120_000);
});
