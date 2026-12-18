import { PassThrough, type Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { describe, expect, it, vi } from 'vitest';
import { ResticError, type DumpCall } from '../restic/client.ts';
import { TarFormatError } from './tar-reader.ts';
import { tarOf, type TarOfEntry } from './tar-tools.test-helper.ts';
import { badName, foldedKey, windowsName } from './windows-names.ts';
import {
  CENTRAL_RECORD_BESIDE_NAME, CHANGED_NAMES_FILE, changedNamesText, WindowsZipError, windowsZip, type WindowsZipOptions,
} from './windows-zip.ts';
import { zipEntries, type ZipEntryInfo } from './zip-tools.test-helper.ts';
import { ZipWriter } from './zip-writer.ts';

// windowsName unchanged, only counted: how many names a ZIP made (the folders of a deep path).
vi.mock('./windows-names.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./windows-names.ts')>();
  return { ...actual, windowsName: vi.fn(actual.windowsName) };
});

// windowsZip against tars built by tarOf (as restic writes them) and restic played by a stand-in: the names Windows
// takes, the list of changed names, the caps, and the contract of the stream and of `done` (Spec E3, E4, E7, E9).

const LIST = CHANGED_NAMES_FILE;
const LIST_2 = 'Ge\u00e4nderte Namen (2).txt';
const NOW = new Date(1_800_000_000_500);
const FFFD = '\ufffd';
/** The Explorer's ZIP folder drops these at both ends of a name when it unpacks (probes 5 and 6 of the final review, A1). */
const EXPLORER_TRIMS = /^[\p{White_Space}\u200b\ufeff]+|[\p{White_Space}\u200b\ufeff]+$/gu;

/** The text of the list before its entries, line by line, as the design (part "Fuer dich") gives it word for word. */
const LIST_HEAD = [
  'Ge\u00e4nderte Namen',
  '',
  'Windows erlaubt manche Namen nicht, die auf dem Server gehen. Damit Windows dieses ZIP \u00f6ffnen kann, tragen die '
    + 'Dateien und Ordner unten hier einen anderen Namen als im Stand. Ihr Inhalt ist unver\u00e4ndert.',
  '',
  'Ge\u00e4ndert wird so: Jedes der Zeichen < > : " | ? * \\ und jedes Steuerzeichen wird zu _, ebenso ein Leerzeichen am '
    + 'Anfang eines Namens und ein Punkt oder ein Leerzeichen an seinem Ende. Namen wie CON, NUL, COM1 oder LPT1, auch mit einer Endung, und Namen in der Form '
    + 'eines Kurznamens von Windows wie BERICH~1.TXT bekommen ein _ vor dem ersten Punkt, etwa CON_.txt; ohne Punkt steht es am Ende. H\u00e4lt Windows zwei Namen in einem '
    + 'Ordner f\u00fcr denselben, etwa Foto.jpg und foto.jpg, bekommt der sp\u00e4tere eine Zahl, etwa foto (2).jpg. Ein Name, '
    + 'der dadurch zu lang w\u00fcrde, wird gek\u00fcrzt. Zeichen, die sich nicht lesen lassen, stehen als \ufffd.',
  '',
  'Bei jedem Eintrag steht zuerst der Weg hier im ZIP, darunter der Name im Stand. Steuerzeichen und Zeichen, die die '
    + 'Schreibrichtung \u00e4ndern, stehen in dieser Liste als <U+\u2026>, etwa <U+000A> f\u00fcr einen Zeilenumbruch.',
  '',
];

/** restic played by a stand-in: `source` is its stdout, `done` its end, settled by the test. */
interface FakeRestic {
  call: DumpCall;
  source: PassThrough;
  resolve: () => void;
  reject: (err: Error) => void;
  /** The error `done` rejected with when the stream was closed before restic ended (the client's readerGone). */
  cancelled: ResticError | null;
}

/**
 * A running restic. With `cancelOnClose` (default) closing its stdout before it ended rejects `done` as cancelled, as
 * ResticClient does when its reader goes; without, `done` waits for the test.
 */
function fakeRestic(opts: { cancelOnClose?: boolean } = {}): FakeRestic {
  const source = new PassThrough();
  let settled = false;
  let resolveDone = (): void => {};
  let rejectDone = (_err: Error): void => {};
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const fake: FakeRestic = {
    call: { stream: source, done },
    source,
    cancelled: null,
    resolve: () => {
      if (settled) return;
      settled = true;
      resolveDone();
    },
    reject: (err) => {
      if (settled) return;
      settled = true;
      rejectDone(err);
    },
  };
  if (opts.cancelOnClose ?? true) {
    source.on('close', () => {
      // Read to its end, the stream closes by itself; restic is not cancelled by that.
      if (settled || source.readableEnded) return;
      fake.cancelled = new ResticError('dump', 'cancelled', null, '');
      fake.reject(fake.cancelled);
    });
  }
  return fake;
}

/** restic that wrote `tar` whole and ended with 0 (its output may still lie in the pipe). */
function resticOf(tar: Buffer): FakeRestic {
  const fake = fakeRestic();
  fake.source.end(tar);
  fake.resolve();
  return fake;
}

/** The ZIP of `entries`, read all along; throws what `done` rejects with. */
async function zipOfTar(entries: TarOfEntry[], opts: WindowsZipOptions = {}): Promise<ZipEntryInfo[]> {
  const call = windowsZip(resticOf(tarOf(entries)).call, { now: () => NOW, ...opts });
  const [zip] = await Promise.all([buffer(call.stream), call.done]);
  return zipEntries(zip);
}

const file = (name: string | Buffer, content: string | Buffer = '', more: Partial<TarOfEntry> = {}): TarOfEntry => (
  { name, kind: 'file', content: Buffer.from(content), ...more }
);
const dir = (name: string | Buffer, more: Partial<TarOfEntry> = {}): TarOfEntry => ({ name, kind: 'dir', ...more });
const bytesOf = (...pieces: (string | number[])[]): Buffer => Buffer.concat(pieces.map((p) => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))));

/** The lines of the list file (BOM, CRLF and the head checked) after its head: [zipPath, stateName] pairs and the rest line. */
function listOf(entries: ZipEntryInfo[], name = LIST): { pairs: [string, string][]; rest: string | null } {
  const entry = entries.find((e) => e.name === name);
  if (entry === undefined) throw new Error(`no ${name}`);
  const text = entry.content.toString('utf8');
  expect(text.startsWith('\ufeff')).toBe(true);
  expect(text.endsWith('\r\n')).toBe(true);
  const lines = text.slice(1, -2).split('\r\n');
  expect(lines.slice(0, LIST_HEAD.length)).toEqual(LIST_HEAD);
  const body = lines.slice(LIST_HEAD.length);
  let rest: string | null = null;
  if (body.length % 2 === 1) rest = body.pop()!;
  const pairs: [string, string][] = [];
  for (let i = 0; i < body.length; i += 2) {
    const stand = body[i + 1]!;
    expect(stand.startsWith('    im Stand: '), stand).toBe(true);
    pairs.push([body[i]!, stand.slice('    im Stand: '.length)]);
  }
  return { pairs, rest };
}

const names = (entries: ZipEntryInfo[]): string[] => entries.map((e) => e.name);
const contents = (entries: ZipEntryInfo[]): Record<string, string> => Object.fromEntries(
  entries.filter((e) => !e.name.endsWith('/') && e.name !== LIST).map((e) => [e.name, e.content.toString('utf8')]),
);

/** True when `promise` has not settled after five turns of the event loop. */
const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  return !settled;
};

/** Watches a ZIP stream for 'end' and 'close'. */
function watch(stream: Readable): { ended: boolean; closed: boolean } {
  const seen = { ended: false, closed: false };
  stream.on('end', () => { seen.ended = true; });
  stream.on('close', () => { seen.closed = true; });
  return seen;
}

/** Deterministic bytes that deflate cannot pack (xorshift32). */
function seeded(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error('resolved'); }, (err: unknown) => err);
}

describe('windowsZip', () => {
  it('renames every part of a path and keeps the content', async () => {
    const entries = await zipOfTar([
      file('Dokumente/Bericht: 2026?.txt', 'bericht\n', { mode: 0o600, mtime: 1_700_000_000 }),
      dir('Dokumente/Fotos: 2024', { mode: 0o750, mtime: 1_700_000_100 }),
      file('Dokumente/Fotos: 2024/Strand.jpg', 'x'),
    ]);
    expect(names(entries)).toEqual(['Dokumente/Bericht_ 2026_.txt', 'Dokumente/Fotos_ 2024/', 'Dokumente/Fotos_ 2024/Strand.jpg', LIST]);
    expect(contents(entries)).toEqual({ 'Dokumente/Bericht_ 2026_.txt': 'bericht\n', 'Dokumente/Fotos_ 2024/Strand.jpg': 'x' });
    expect(listOf(entries)).toEqual({
      pairs: [['Dokumente\\Bericht_ 2026_.txt', 'Bericht: 2026?.txt'], ['Dokumente\\Fotos_ 2024', 'Fotos: 2024']], rest: null,
    });
    // Mode and time come from the tar; the list is a file 0644 with the time of the download.
    expect(entries[0]).toMatchObject({ mtime: 1_700_000_000, external: ((0o100000 | 0o600) << 16) >>> 0 });
    expect(entries[1]).toMatchObject({ mtime: 1_700_000_100, external: (((0o040000 | 0o750) << 16) | 0x10) >>> 0 });
    expect(entries[3]).toMatchObject({ mtime: 1_800_000_000, external: ((0o100000 | 0o644) << 16) >>> 0 });
  });

  it('gives the later of two names Windows takes for the same a number', async () => {
    const pictures = await zipOfTar([file('Bilder/Foto.jpg', 'gross\n'), file('Bilder/foto.jpg', 'klein\n')]);
    expect(contents(pictures)).toEqual({ 'Bilder/Foto.jpg': 'gross\n', 'Bilder/foto (2).jpg': 'klein\n' });
    expect(names(pictures)).toEqual(['Bilder/Foto.jpg', 'Bilder/foto (2).jpg', LIST]);
    expect(listOf(pictures).pairs).toEqual([['Bilder\\foto (2).jpg', 'foto.jpg']]);

    const three = await zipOfTar([file('x/A:B.txt', '1'), file('x/a:b.txt', '2'), file('x/a_b.txt', '3')]);
    expect(contents(three)).toEqual({ 'x/A_B.txt': '1', 'x/a_b (2).txt': '2', 'x/a_b (3).txt': '3' });
    expect(listOf(three).pairs).toEqual([
      ['x\\A_B.txt', 'A:B.txt'], ['x\\a_b (2).txt', 'a:b.txt'], ['x\\a_b (3).txt', 'a_b.txt'],
    ]);

    // A number an earlier name already carries is passed over: 'foto (2).jpg' comes before 'foto.jpg' (' ' < '.').
    const taken = await zipOfTar([file('y/Foto.jpg', '1'), file('y/foto (2).jpg', '2'), file('y/foto.jpg', '3')]);
    expect(contents(taken)).toEqual({ 'y/Foto.jpg': '1', 'y/foto (2).jpg': '2', 'y/foto (3).jpg': '3' });
    expect(listOf(taken).pairs).toEqual([['y\\foto (3).jpg', 'foto.jpg']]);

    // At the length limit numberedName gives back the very name it was given ('...a (2)' with 2): the next number is taken.
    const upper = `${'A'.repeat(251)} (2)`;
    const lower = `${'a'.repeat(251)} (2)`;
    expect(upper.length).toBe(255);
    const limit = await zipOfTar([file(`z/${upper}`, '1'), file(`z/${lower}`, '2')]);
    expect(contents(limit)).toEqual({ [`z/${upper}`]: '1', [`z/${'a'.repeat(251)} (3)`]: '2' });
    expect(listOf(limit).pairs).toEqual([[`z\\${'a'.repeat(251)} (3)`, lower]]);
  });

  it('keeps a name with a blank at the start or the end apart from the same name without it', async () => {
    // The Explorer's ZIP folder drops the blank when it unpacks (A1): both names must differ for it, and the changed one
    // stands in the list.
    const pictures = await zipOfTar([file('Bilder/ Foto.jpg', 'erste\n'), file('Bilder/Foto.jpg', 'zweite\n'), file('Bilder/x', 'x'), file('Bilder/x\u00a0', 'x mit')]);
    expect(names(pictures)).toEqual(['Bilder/_Foto.jpg', 'Bilder/Foto.jpg', 'Bilder/x', 'Bilder/x_', LIST]);
    expect(contents(pictures)).toEqual({ 'Bilder/_Foto.jpg': 'erste\n', 'Bilder/Foto.jpg': 'zweite\n', 'Bilder/x': 'x', 'Bilder/x_': 'x mit' });
    expect(listOf(pictures).pairs).toEqual([['Bilder\\_Foto.jpg', ' Foto.jpg'], ['Bilder\\x_', 'x\u00a0']]);

    // Two folders, each with a child of the same name.
    const folders = await zipOfTar([dir('r/ Ordner'), file('r/ Ordner/a.txt', '1'), dir('r/Ordner'), file('r/Ordner/a.txt', '2')]);
    expect(names(folders)).toEqual(['r/_Ordner/', 'r/_Ordner/a.txt', 'r/Ordner/', 'r/Ordner/a.txt', LIST]);
    expect(contents(folders)).toEqual({ 'r/_Ordner/a.txt': '1', 'r/Ordner/a.txt': '2' });
    expect(listOf(folders).pairs).toEqual([['r\\_Ordner', ' Ordner']]);
  });

  it('gives a folder twin a number at its end and keeps what it holds inside it', async () => {
    const entries = await zipOfTar([dir('r/Bilder'), file('r/Bilder/a.jpg', '1'), dir('r/bilder'), file('r/bilder/a.jpg', '2')]);
    expect(names(entries)).toEqual(['r/Bilder/', 'r/Bilder/a.jpg', 'r/bilder (2)/', 'r/bilder (2)/a.jpg', LIST]);
    expect(contents(entries)).toEqual({ 'r/Bilder/a.jpg': '1', 'r/bilder (2)/a.jpg': '2' });
    expect(listOf(entries).pairs).toEqual([['r\\bilder (2)', 'bilder']]);
  });

  it('keeps two folders apart whose names read alike but whose bytes differ', async () => {
    const tar = tarOf([file(bytesOf('d/', [0x66, 0xfe, 0x6f], '/a'), '1'), file(bytesOf('d/', [0x66, 0xff, 0x6f], '/a'), '2')]);
    const call = windowsZip(resticOf(tar).call, { now: () => NOW });
    const [zip] = await Promise.all([buffer(call.stream), call.done]);
    const entries = zipEntries(zip);
    expect(contents(entries)).toEqual({ [`d/f${FFFD}o/a`]: '1', [`d/f${FFFD}o (2)/a`]: '2' });
    expect(names(entries)).toEqual([`d/f${FFFD}o/a`, `d/f${FFFD}o (2)/a`, LIST]);
    expect(listOf(entries).pairs).toEqual([[`d\\f${FFFD}o`, `f${FFFD}o`], [`d\\f${FFFD}o (2)`, `f${FFFD}o`]]);
  });

  it('orders names by their bytes, not by what they read as', async () => {
    // 0x80 sorts before 0xC3 (the first byte of a-umlaut), while U+FFFD sorts after U+00E4.
    const entries = await zipOfTar([file(bytesOf('d/a', [0x80]), '1'), file('d/a\u00e4', '2')]);
    expect(names(entries)).toEqual([`d/a${FFFD}`, 'd/a\u00e4', LIST]);
    expect(contents(entries)).toEqual({ [`d/a${FFFD}`]: '1', 'd/a\u00e4': '2' });
    expect(listOf(entries).pairs).toEqual([[`d\\a${FFFD}`, `a${FFFD}`]]);
  });

  it('names the list without the order check when the top folder sorts after it', async () => {
    for (const top of ['Zeug', 'Vertr\u00e4ge', 'zeug']) {
      const entries = await zipOfTar([file(`${top}/a:b`, 'x')]);
      expect(names(entries)).toEqual([`${top}/a_b`, LIST]);
      expect(listOf(entries).pairs).toEqual([[`${top}\\a_b`, 'a:b']]);
    }
  });

  it('writes no list and keeps every name when nothing needs a change', async () => {
    const kept = ['Dokumente/Bilder/', 'Dokumente/Bilder/Foto.jpg', 'Dokumente/a.txt', 'Dokumente/\u00e4 \u00df.txt', 'Dokumente/\u{1F600}.txt'];
    const entries = await zipOfTar(kept.map((name) => (name.endsWith('/') ? dir(name) : file(name, name))));
    expect(names(entries)).toEqual(kept);
    for (const e of entries) if (!e.name.endsWith('/')) expect(e.content.toString('utf8')).toBe(e.name);

    const call = windowsZip(resticOf(tarOf([])).call);
    const [zip] = await Promise.all([buffer(call.stream), call.done]);
    expect(zipEntries(zip)).toEqual([]);
    expect(zip.length).toBe(22);
    expect(zip.readUInt32LE(0)).toBe(0x06054b50);
  });

  it('writes the list in its exact words', () => {
    const text = changedNamesText([{ zipPath: 'Dokumente/Fotos_ 2024', stateName: 'Fotos: 2024' }], 0);
    expect(text).toBe(`\ufeff${[...LIST_HEAD, 'Dokumente\\Fotos_ 2024', '    im Stand: Fotos: 2024'].map((l) => `${l}\r\n`).join('')}`);
    expect(changedNamesText([], 0)).toBe(`\ufeff${LIST_HEAD.map((l) => `${l}\r\n`).join('')}`);
  });

  it('writes control and direction characters of a name as <U+XXXX>', async () => {
    const unsafe = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
    const text = changedNamesText([
      { zipPath: 'd/a_b', stateName: 'a\nb' },
      { zipPath: 'd/x\u202eabc.txt', stateName: 'x\u202eabc.txt' },
      { zipPath: 'd/\u2066q\u2069', stateName: '\u2066q\u2069\u0085\u007f\r' },
    ], 0);
    const lines = text.slice(1, -2).split('\r\n').slice(LIST_HEAD.length);
    expect(lines).toEqual([
      'd\\a_b', '    im Stand: a<U+000A>b',
      'd\\x<U+202E>abc.txt', '    im Stand: x<U+202E>abc.txt',
      'd\\<U+2066>q<U+2069>', '    im Stand: <U+2066>q<U+2069><U+0085><U+007F><U+000D>',
    ]);
    expect(unsafe.test(text.replaceAll('\r\n', ''))).toBe(false);

    // The same through the ZIP: the name in the ZIP has no control character any more, a direction character it keeps.
    const entries = await zipOfTar([file('d/a\nb', '1'), file('d/x\u202eabc?.txt', '2'), file('d/\u202aq\t', '3')]);
    expect(names(entries)).toEqual(['d/a_b', 'd/x\u202eabc_.txt', 'd/\u202aq_', LIST]);
    const list = entries.find((e) => e.name === LIST)!.content.toString('utf8');
    expect(listOf(entries).pairs).toEqual([
      ['d\\a_b', 'a<U+000A>b'], ['d\\x<U+202E>abc_.txt', 'x<U+202E>abc?.txt'], ['d\\<U+202A>q_', '<U+202A>q<U+0009>'],
    ]);
    expect(unsafe.test(list.replaceAll('\r\n', ''))).toBe(false);
  });

  it('numbers the list when the folder itself is called like it', async () => {
    for (const top of [LIST, 'GE\u00c4NDERTE NAMEN.TXT']) {
      const entries = await zipOfTar([file(`${top}/a:b`, 'x')]);
      expect(names(entries)).toEqual([`${top}/a_b`, LIST_2]);
      expect(listOf(entries, LIST_2).pairs).toEqual([[`${top}\\a_b`, 'a:b']]);
    }
  });

  // 2 000 names through the whole ZIP: about a second alone, more than the default 5 s on a machine that runs other
  // suites at the same time. The limit is for that machine; the test measures no time.
  it('names every entry once, distinct for Windows, and lists each change', { timeout: 30_000 }, async () => {
    // A small LCG of the test's own: the same names every run.
    let state = 20261201;
    const random = (n: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const alphabet = ['a', 'A', 'b', 'B', ':', '?', '*', '<', '>', '|', '"', '\\', '.', ' ', '~', '1', 'C', 'O', 'N', '\u00a0', '\u3000'];
    /** What a name may start with: a blank more often than elsewhere (A1). */
    const starts = [...alphabet, ' ', ' ', '\u00a0'];
    const folders = Array.from({ length: 20 }, (_, i) => `d${String(i).padStart(2, '0')}`);
    const stateNames = new Map<string, string[]>();
    const tar: TarOfEntry[] = [];
    for (const folder of folders) {
      const set = new Set<string>();
      while (set.size < 100) {
        const length = 1 + random(12);
        let name = starts[random(starts.length)]!;
        for (let i = 1; i < length; i++) name += alphabet[random(alphabet.length)];
        if (name !== '.' && name !== '..') set.add(name);
      }
      const sorted = [...set].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      stateNames.set(folder, sorted);
      tar.push(dir(`Stand/${folder}`));
      for (const name of sorted) tar.push(file(`Stand/${folder}/${name}`, name));
    }
    const entries = await zipOfTar(tar);
    expect(entries.length).toBe(2000 + 20 + 1);
    expect(new Set(names(entries)).size).toBe(entries.length);

    const changed = new Map(listOf(entries).pairs.map(([zipPath, stateName]) => [zipPath.replaceAll('\\', '/'), stateName]));
    const byFolder = new Map<string, { zipName: string; content: string }[]>();
    for (const e of entries) {
      const parts = e.name.replace(/\/$/u, '').split('/');
      for (const part of parts) expect(badName(part, 'win32'), e.name).toBe(false);
      if (e.name.endsWith('/') || e.name === LIST) continue;
      expect(parts.length).toBe(3);
      const list = byFolder.get(parts[1]!) ?? [];
      list.push({ zipName: parts[2]!, content: e.content.toString('utf8') });
      byFolder.set(parts[1]!, list);
    }
    let changes = 0;
    expect([...byFolder.keys()]).toEqual(folders);
    for (const folder of folders) {
      const files = byFolder.get(folder)!;
      // Distinct for Windows, every state name once (none lost, none doubled), in the order of the state.
      expect(new Set(files.map((f) => foldedKey(f.zipName, 'win32'))).size).toBe(files.length);
      // Distinct also for the Explorer's ZIP folder, by a rule of this test's own: it drops blanks at both ends (A1).
      expect(new Set(files.map((f) => foldedKey(f.zipName.replace(EXPLORER_TRIMS, ''), 'win32'))).size).toBe(files.length);
      expect(files.map((f) => f.content)).toEqual(stateNames.get(folder));
      for (const f of files) {
        const listed = changed.get(`Stand/${folder}/${f.zipName}`);
        if (f.zipName === f.content) {
          expect(listed).toBeUndefined();
        } else {
          expect(listed, f.zipName).toBe(f.content);
          changes++;
        }
      }
    }
    expect(changes).toBeGreaterThan(1000);
    expect(changed.size).toBe(changes);
  });

  it('numbers many twins of one name without starting over each time', async () => {
    const base = 'abcdefghijkl';
    const variants = Array.from({ length: 2 ** base.length }, (_, mask) => [...base].map((c, i) => ((mask >> i) & 1 ? c.toUpperCase() : c)).join(''))
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .slice(0, 3000);
    const tar = tarOf(variants.map((name) => file(`T/${name}`)));
    const started = performance.now();
    const call = windowsZip(resticOf(tar).call, { now: () => NOW });
    const [zip] = await Promise.all([buffer(call.stream), call.done]);
    const took = performance.now() - started;
    const entries = zipEntries(zip);
    expect(names(entries)).toEqual([`T/${variants[0]}`, ...variants.slice(1).map((v, i) => `T/${v} (${i + 2})`), LIST]);
    expect(took).toBeLessThan(1000);
  });

  it('renames a name that is no valid UTF-8 and lists it', async () => {
    const entries = await zipOfTar([file(bytesOf('d/', [0x66, 0xff, 0x6f]), 'inhalt')]);
    expect(names(entries)).toEqual([`d/f${FFFD}o`, LIST]);
    expect(entries[0]!.content.toString('utf8')).toBe('inhalt');
    expect(entries[0]!.flags & 0x0800).toBe(0x0800);
    expect(listOf(entries).pairs).toEqual([[`d\\f${FFFD}o`, `f${FFFD}o`]]);
  });

  it('lists at most the cap and counts the rest', async () => {
    const entries = await zipOfTar([1, 2, 3, 4, 5].map((n) => file(`d/a:${n}`, String(n))), { listedMax: 3 });
    expect(names(entries)).toEqual(['d/a_1', 'd/a_2', 'd/a_3', 'd/a_4', 'd/a_5', LIST]);
    expect(listOf(entries)).toEqual({
      pairs: [['d\\a_1', 'a:1'], ['d\\a_2', 'a:2'], ['d\\a_3', 'a:3']],
      rest: '\u2026 und 2 weitere Namen, ge\u00e4ndert nach denselben Regeln.',
    });
    // The count in German with a dot.
    for (const [more, shown] of [[999, '999'], [1000, '1.000'], [12_345, '12.345'], [1_234_567, '1.234.567']] as const) {
      expect(changedNamesText([], more).endsWith(`\r\n\u2026 und ${shown} weitere Namen, ge\u00e4ndert nach denselben Regeln.\r\n`)).toBe(true);
    }

    // The budget of characters: 'd/a_1' and 'a:1' are 8, two such changes 16 of 24. The third is longer than what is
    // left; from there on every change is only counted, also the short ones after it, though 8 more would still fit.
    const budget = await zipOfTar(['a:1', 'a:2', `a:3${'x'.repeat(30)}`, 'a:4', 'a:5'].map((n) => file(`d/${n}`, n)), { listedCharsMax: 24 });
    expect(names(budget)).toEqual(['d/a_1', 'd/a_2', `d/a_3${'x'.repeat(30)}`, 'd/a_4', 'd/a_5', LIST]);
    expect(listOf(budget)).toEqual({
      pairs: [['d\\a_1', 'a:1'], ['d\\a_2', 'a:2']],
      rest: '\u2026 und 3 weitere Namen, ge\u00e4ndert nach denselben Regeln.',
    });
    // One change longer than the whole budget: not listed, counted; the list is still there.
    const single = await zipOfTar([file(`d/${'b:'.repeat(20)}`, 'b')], { listedCharsMax: 20 });
    expect(names(single)).toEqual([`d/${'b_'.repeat(20)}`, LIST]);
    expect(listOf(single)).toEqual({ pairs: [], rest: '\u2026 und 1 weitere Namen, ge\u00e4ndert nach denselben Regeln.' });
  });

  it('stops with too_large beyond the entry cap, after restic has ended', async () => {
    for (const end of ['resolves', 'rejects'] as const) {
      const restic = fakeRestic({ cancelOnClose: false });
      // restic is still running: the tar is not whole yet.
      restic.source.write(tarOf([file('d/a', '1'), file('d/b', '2')]).subarray(0, 4 * 512));
      const call = windowsZip(restic.call, { entriesMax: 1 });
      const seen = watch(call.stream);
      call.stream.on('data', () => {});
      await vi.waitFor(() => expect(restic.source.destroyed).toBe(true));
      expect(await isPending(call.done)).toBe(true);
      expect(seen).toEqual({ ended: false, closed: true });
      if (end === 'resolves') restic.resolve();
      else restic.reject(new ResticError('dump', 'cancelled', null, ''));
      const err = await rejection(call.done);
      expect(err).toBeInstanceOf(WindowsZipError);
      expect(err).toMatchObject({ kind: 'too_large', name: 'WindowsZipError', message: 'zip: too_large' });
      expect(seen).toEqual({ ended: false, closed: true });
    }
  });

  it('writes the list as one entry more at exactly the entry cap', async () => {
    // A5: the list comes last; were it counted, a folder that just fits would lose its whole download at the very end.
    const changed = [file('d/a:b', '1'), file('d/c', '2'), file('d/e', '3')];
    const atCap = await zipOfTar(changed, { entriesMax: 3 });
    expect(names(atCap)).toEqual(['d/a_b', 'd/c', 'd/e', LIST]);
    expect(listOf(atCap).pairs).toEqual([['d\\a_b', 'a:b']]);
    // One entry more than the cap is still too large.
    await expect(zipOfTar([...changed, file('d/f', '4')], { entriesMax: 3 })).rejects.toMatchObject({ kind: 'too_large' });
  });

  it('writes the list when the entries just fit the directory cap', async () => {
    const changed = [file('d/a:b', '1'), file('d/c', '2'), file('d/e', '3')];
    // The same entries with the name already as Windows takes it need exactly as many bytes and held
    // characters, and no list. The smallest cap they pass is the cap at which the changed ones must pass with the list.
    const unchanged = [file('d/a_b', '1'), file('d/c', '2'), file('d/e', '3')];
    const passes = async (entries: TarOfEntry[], directoryBytesMax: number): Promise<boolean> => (
      zipOfTar(entries, { directoryBytesMax }).then(() => true, (err: unknown) => {
        expect(err).toMatchObject({ kind: 'too_large' });
        return false;
      })
    );
    let low = 1;
    let high = 10_000;
    expect(await passes(unchanged, high)).toBe(true);
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (await passes(unchanged, middle)) high = middle;
      else low = middle + 1;
    }
    expect(await passes(unchanged, low - 1)).toBe(false);
    const justFits = await zipOfTar(changed, { directoryBytesMax: low });
    expect(names(justFits)).toEqual(['d/a_b', 'd/c', 'd/e', LIST]);
    expect(listOf(justFits).pairs).toEqual([['d\\a_b', 'a:b']]);
    await expect(zipOfTar(changed, { directoryBytesMax: low - 1 })).rejects.toMatchObject({ kind: 'too_large' });
  });

  it('stops with too_large beyond the directory bytes and for a name over 65 535 bytes', async () => {
    await expect(zipOfTar(['a', 'b', 'c', 'd', 'e'].map((n) => file(`d/${n}`, n)), { directoryBytesMax: 200 }))
      .rejects.toMatchObject({ kind: 'too_large' });

    // 300 parts of 250 bytes each: 75 299 bytes, more than a ZIP record holds. It is never cut: nothing is written.
    const parts = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, '0')}${'x'.repeat(247)}`);
    const restic = resticOf(tarOf([file(parts.join('/'), 'tief')]));
    const call = windowsZip(restic.call);
    const seen = watch(call.stream);
    const out: Buffer[] = [];
    call.stream.on('data', (chunk: Buffer) => out.push(chunk));
    await expect(call.done).rejects.toMatchObject({ kind: 'too_large' });
    expect(Buffer.concat(out).length).toBe(0);
    await vi.waitFor(() => expect(seen).toEqual({ ended: false, closed: true }));

    // Folders without an entry of their own stop at the same bound, before the leaf: 40 000 parts 'a'. The folder of
    // 32 768 parts has a path of 65 535 bytes, with its '/' one more: it is the last one named (windowsName is counted
    // through the mock above), the 7232 folders below it are never made.
    vi.mocked(windowsName).mockClear();
    await expect(zipOfTar([file(Array.from({ length: 40_000 }, () => 'a').join('/'), 'x')])).rejects.toMatchObject({ kind: 'too_large' });
    expect(vi.mocked(windowsName).mock.calls.length).toBeLessThanOrEqual(32_768);

    // The names a folder holds count only while it is open. Ten names of 200 characters in t/a hold 2000; the directory
    // grows by about 60 bytes per short entry. Closed before the twenty short names come (in t/b), everything stays
    // under 5000 (at most about 4700 while t/a is open, about 4050 at the end; 6050 were the 2000 still held). With the
    // twenty short names in t/a itself, the 2000 stay held and the cap strikes.
    const long = Array.from({ length: 10 }, (_, i) => `${i}${'n'.repeat(199)}`);
    const short = Array.from({ length: 20 }, (_, i) => `c${String(i).padStart(2, '0')}`);
    const closed = [dir('t/a'), ...long.map((n) => file(`t/a/${n}`)), dir('t/b'), ...short.map((n) => file(`t/b/${n}`))];
    expect(names(await zipOfTar(closed, { directoryBytesMax: 5000 }))).toEqual(
      ['t/a/', ...long.map((n) => `t/a/${n}`), 't/b/', ...short.map((n) => `t/b/${n}`)],
    );
    const open = [dir('t/a'), ...long.map((n) => file(`t/a/${n}`)), ...short.map((n) => file(`t/a/${n}`))];
    await expect(zipOfTar(open, { directoryBytesMax: 5000 })).rejects.toMatchObject({ kind: 'too_large' });
  });

  it('fails as tar_order when restic\'s order breaks', async () => {
    const cases: TarOfEntry[][] = [
      [file('b.txt'), file('a.txt')],
      [dir('x'), file('x/1'), file('y'), file('x/2')],
      [file('a'), file('a')],
    ];
    for (const entries of cases) {
      const call = windowsZip(resticOf(tarOf(entries)).call);
      const seen = watch(call.stream);
      call.stream.on('data', () => {});
      const err = await rejection(call.done);
      expect(err).toBeInstanceOf(WindowsZipError);
      expect(err).toMatchObject({ kind: 'tar_order', message: 'zip: tar_order' });
      await vi.waitFor(() => expect(seen).toEqual({ ended: false, closed: true }));
    }
  });

  it('fails as tar_format and ends restic for a tar it cannot read', async () => {
    const restic = fakeRestic();
    restic.source.write(tarOf([file('d/a', 'x'), file('d/b', '', { typeflag: '1' })]));
    const call = windowsZip(restic.call);
    const seen = watch(call.stream);
    call.stream.on('data', () => {});
    const err = await rejection(call.done);
    expect(err).toBeInstanceOf(WindowsZipError);
    expect(err).toMatchObject({ kind: 'tar_format', message: 'zip: tar_format' });
    expect((err as Error).cause).toBeInstanceOf(TarFormatError);
    expect(restic.source.destroyed).toBe(true);
    expect(restic.cancelled).not.toBeNull();
    await vi.waitFor(() => expect(seen).toEqual({ ended: false, closed: true }));
  });

  it('destroys the ZIP without its end when restic fails after the first bytes', async () => {
    const restic = fakeRestic();
    const tar = tarOf([file('d/a.txt', 'abc'), file('d/b.bin', seeded(200_000, 1))]);
    restic.source.write(tar.subarray(0, tar.length / 2));
    const call = windowsZip(restic.call);
    const seen = watch(call.stream);
    const first = new Promise((resolve) => call.stream.once('data', resolve));
    call.stream.on('data', () => {});
    await first;
    const err = new ResticError('dump', 'other', 1, 'x');
    restic.reject(err);
    expect(await rejection(call.done)).toBe(err);
    await vi.waitFor(() => expect(seen.closed).toBe(true));
    expect(seen.ended).toBe(false);
    expect(restic.source.destroyed).toBe(true);
  });

  it('destroys the ZIP at once when restic fails while the reader does not read', async () => {
    const restic = fakeRestic();
    restic.source.write(tarOf([file('d/zufall.bin', seeded(1024 * 1024, 2))]));
    const call = windowsZip(restic.call);
    const seen = watch(call.stream);
    await vi.waitFor(() => expect(call.stream.readableLength).toBeGreaterThanOrEqual(call.stream.readableHighWaterMark));
    expect(await isPending(call.done)).toBe(true);
    const err = new ResticError('dump', 'other', 1, 'x');
    restic.reject(err);
    await new Promise((resolve) => process.nextTick(resolve));
    expect(seen).toEqual({ ended: false, closed: true });
    expect(await rejection(call.done)).toBe(err);
  });

  it('ends restic when the reader of the ZIP goes', async () => {
    const tar = tarOf([file('d/a.txt', 'abc'), file('d/b.bin', seeded(1024 * 1024, 3))]);
    // restic has written the first entry whole (header and one block: the ZIP waits for the next header), or a part of
    // the second (the ZIP waits inside the entry for more of its content).
    for (const written of [1024, 300_000]) {
      const restic = fakeRestic();
      restic.source.write(tar.subarray(0, written));
      const call = windowsZip(restic.call);
      await new Promise((resolve) => call.stream.once('data', resolve));
      expect(await isPending(call.done)).toBe(true);
      expect(restic.source.destroyed).toBe(false);
      call.stream.destroy();
      await vi.waitFor(() => expect(restic.source.destroyed).toBe(true));
      // done tells restic's end: cancelled, because its reader went.
      const err = await rejection(call.done);
      expect(err).toBe(restic.cancelled);
      expect(err).toBeInstanceOf(ResticError);
    }
  });

  it('rejects as reader_gone when the reader goes after restic ended well', async () => {
    // restic wrote everything and ended with 0; what lay in its pipe is handed to the ZIP without waiting, and the
    // reader goes while that happens: the stand-in for the reader closes the stream from inside the push of the second
    // entry's first bytes, before the rest of the tar is out.
    const big = seeded(2 * 1024 * 1024, 4);
    for (const reason of [undefined, new Error('x')]) {
      const restic = resticOf(tarOf([file('d/a:b.txt', 'x'), file('d/gross.bin', big), file('d/z.txt', 'z')]));
      const call = windowsZip(restic.call, { now: () => NOW });
      call.stream.on('error', () => {});
      const seen = watch(call.stream);
      const original = call.stream.push.bind(call.stream);
      const after: (Buffer | null)[] = [];
      let gone = false;
      vi.spyOn(call.stream, 'push').mockImplementation((chunk: Buffer | null) => {
        if (gone) after.push(chunk);
        const taken = original(chunk);
        if (!gone && chunk !== null && chunk.includes(Buffer.from('d/gross.bin'))) {
          gone = true;
          call.stream.destroy(reason);
        }
        return taken;
      });
      const err = await rejection(call.done);
      expect(gone).toBe(true);
      expect(err).toBeInstanceOf(WindowsZipError);
      expect(err).toMatchObject({ kind: 'reader_gone', name: 'WindowsZipError', message: 'zip: reader_gone' });
      if (reason !== undefined) expect((err as Error).cause).toBe(reason);
      else expect((err as Error).cause).toBeInstanceOf(Error);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(seen).toEqual({ ended: false, closed: true });
      // Nothing of the rest of the tar, of the list or of the directory went out after the reader had gone.
      expect(after).toEqual([]);
    }

    // In the tail: restic has ended, the list is pushed (without waiting), and the reader goes right after it, before the
    // directory. The stand-in for the reader closes the stream from inside the push of the list.
    const restic = resticOf(tarOf([file('d/a:b.txt', 'x')]));
    const call = windowsZip(restic.call, { now: () => NOW });
    const seen = watch(call.stream);
    const original = call.stream.push.bind(call.stream);
    const pushed: (Buffer | null)[] = [];
    let gone = false;
    vi.spyOn(call.stream, 'push').mockImplementation((chunk: Buffer | null) => {
      if (gone) pushed.push(chunk);
      const taken = original(chunk);
      if (!gone && chunk !== null && chunk.includes(Buffer.from(LIST))) {
        gone = true;
        call.stream.destroy();
      }
      return taken;
    });
    const err = await rejection(call.done);
    expect(gone).toBe(true);
    expect(err).toMatchObject({ kind: 'reader_gone' });
    expect(pushed).toEqual([]);
    await vi.waitFor(() => expect(seen.closed).toBe(true));
    expect(seen.ended).toBe(false);
  });

  it('counts the largest central record of the writer beside its name', async () => {
    async function* one(bytes: Buffer): AsyncGenerator<Buffer> {
      yield bytes;
    }
    // ZIP64 forced small: the second entry carries ZIP64 in its local header (both sizes) and lies beyond the 32-bit
    // limit of 1 (its offset): the field holds all three values; the time field is there.
    const writer = new ZipWriter({ bufferMax: 16, zip64From: 1, u32Limit: 1 });
    writer.stopWaiting();
    writer.stream.resume();
    await writer.addFile('a', 0o644, 1_800_000_000, 1, one(Buffer.from('a')));
    const before = writer.directoryBytes;
    await writer.addFile('gross.bin', 0o644, 1_800_000_000, 100, one(seeded(100, 5)));
    expect(writer.directoryBytes - before).toBe(CENTRAL_RECORD_BESIDE_NAME + 'gross.bin'.length);

    // A plain entry takes less.
    const plain = new ZipWriter();
    plain.stopWaiting();
    plain.stream.resume();
    await plain.addFile('klein.txt', 0o644, 1_800_000_000, 5, one(Buffer.from('klein')));
    expect(plain.directoryBytes).toBeLessThan(CENTRAL_RECORD_BESIDE_NAME + 'klein.txt'.length);
  });

  it('resolves done once restic ended and the tail is pushed, without waiting for the reader', async () => {
    // A changed file on a long way, then files larger than the stream's high-water mark: nobody reads the ZIP, so it
    // waits for the reader inside the first large file while restic still runs. Once restic has ended with 0 the rest of
    // the tar and the tail (the way again in the list and in the directory) go out without waiting (Spec E9 c).
    const highWaterMark = new PassThrough().readableHighWaterMark;
    const way = Array.from({ length: Math.ceil((0.6 * highWaterMark) / 201) }, (_, i) => `${String(i).padStart(3, '0')}${'p'.repeat(197)}`).join('/');
    const large = [seeded(3 * highWaterMark, 30), seeded(3 * highWaterMark + 1, 31)];
    const restic = fakeRestic();
    restic.source.end(tarOf([file(`d/${way}/a:b.txt`, 'x'), file('d/gross1.bin', large[0]), file('d/gross2.bin', large[1])]));
    const call = windowsZip(restic.call, { now: () => NOW });
    const push = vi.spyOn(call.stream, 'push');
    // restic has not ended yet: the ZIP waits for its reader before the large files are out.
    await vi.waitFor(() => expect(call.stream.readableLength).toBeGreaterThanOrEqual(highWaterMark));
    expect(await isPending(call.done)).toBe(true);
    expect(call.stream.readableLength).toBeLessThan(large[0]!.length + large[1]!.length);
    let settled = false;
    call.done.then(() => { settled = true; }, () => { settled = true; });
    restic.resolve();
    await vi.waitFor(() => expect(settled).toBe(true));
    await call.done;
    const pushed = push.mock.calls.length;
    expect(push.mock.calls.at(-1)?.[0]).toBeNull();
    expect(call.stream.readableLength).toBeGreaterThan(2 * 3 * highWaterMark);
    const zip = await buffer(call.stream);
    expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
    const entries = zipEntries(zip);
    expect(names(entries)).toEqual([`d/${way}/a_b.txt`, 'd/gross1.bin', 'd/gross2.bin', LIST]);
    expect(entries[1]!.content.equals(large[0]!)).toBe(true);
    expect(entries[2]!.content.equals(large[1]!)).toBe(true);
    expect(push.mock.calls.length).toBe(pushed);
  });

  it('lets done resolve when restic ended with 0 while its pipe still holds entries the reader never took', async () => {
    // The real client: restic ends once its last bytes left its pipe; up to a few hundred KiB of tar can still lie in
    // the stream. A reader that stays connected and reads nothing (a paused download) must not hold `done`, and with it
    // the lease of the gate, after restic's end (Spec E9 c).
    const highWaterMark = new PassThrough().readableHighWaterMark;
    const contents = [1, 2, 3].map((i) => seeded(4 * highWaterMark + i, 40 + i));
    const restic = fakeRestic();
    restic.source.end(tarOf(contents.map((content, i) => file(`d/teil${i + 1}.bin`, content))));
    restic.resolve();
    const call = windowsZip(restic.call, { now: () => NOW });
    const seen = watch(call.stream);
    let settled = false;
    call.done.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(settled).toBe(true));
    await call.done;
    // Nobody has read: everything lies in the ZIP's stream, more than its mark.
    expect(seen).toEqual({ ended: false, closed: false });
    expect(call.stream.readableLength).toBeGreaterThan(3 * 4 * highWaterMark);
    const entries = zipEntries(await buffer(call.stream));
    expect(names(entries)).toEqual(['d/teil1.bin', 'd/teil2.bin', 'd/teil3.bin']);
    for (const [i, content] of contents.entries()) expect(entries[i]!.content.equals(content)).toBe(true);
    expect(seen.ended).toBe(true);
  });

  it('holds the end of the ZIP back until restic has ended, also when the tar is read to its end', async () => {
    // The tar is whole and read, restic still runs: the ZIP never gets its end before restic ended with 0.
    for (const end of ['resolves', 'rejects'] as const) {
      const restic = fakeRestic();
      restic.source.end(tarOf([file('d/a.txt', 'x')]));
      const call = windowsZip(restic.call, { now: () => NOW });
      const seen = watch(call.stream);
      const push = vi.spyOn(call.stream, 'push');
      await vi.waitFor(() => expect(call.stream.readableLength).toBeGreaterThan(0));
      expect(await isPending(call.done)).toBe(true);
      expect(push.mock.calls.some(([chunk]) => chunk === null)).toBe(false);
      if (end === 'resolves') {
        restic.resolve();
        await call.done;
        expect(names(zipEntries(await buffer(call.stream)))).toEqual(['d/a.txt']);
      } else {
        const err = new ResticError('dump', 'other', 1, 'x');
        restic.reject(err);
        expect(await rejection(call.done)).toBe(err);
        await vi.waitFor(() => expect(seen).toEqual({ ended: false, closed: true }));
      }
    }
  });
});
