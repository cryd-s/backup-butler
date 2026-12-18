import type { DumpCall } from '../restic/client.ts';
import {
  ZIP_BUFFER_MAX, ZIP_CHANGES_LISTED_CHARS_MAX, ZIP_CHANGES_LISTED_MAX, ZIP_DIRECTORY_BYTES_MAX, ZIP_ENTRIES_MAX,
} from './caps.ts';
import { readTar, TarFormatError, type TarEntry, type TarPart } from './tar-reader.ts';
import { foldedKey, numberedName, windowsName } from './windows-names.ts';
import { ZIP_NAME_BYTES_MAX, ZipWriter, type ZipWriterOptions } from './zip-writer.ts';

// restic's tar of one folder as a ZIP whose every name Windows can hold (Spec E3, E4, E7, E9): each part of each path
// renamed by the rule of windows-names.ts, twins in a folder numbered, every change named in the list file at the top.
// The order of the tar decides who is "earlier": the bytes of the names, folder by folder (restic's order).

/** The name of the list of changed names, at the top of the ZIP. */
export const CHANGED_NAMES_FILE = 'Ge\u00e4nderte Namen.txt';

export interface NameChange {
  /** The path in the ZIP, parts joined with '/'. */
  zipPath: string;
  /** The name in the state, as read. */
  stateName: string;
}

/**
 * `tar_format`, `tar_order`, `too_large`: the ZIP stopped on its own. `reader_gone`: the reader of the ZIP went after restic
 * had ended with 0, before the ZIP was whole (`cause`: what the writer or the closing side said).
 */
export type WindowsZipErrorKind = 'tar_format' | 'tar_order' | 'too_large' | 'reader_gone';

/** The ZIP for Windows stopped before its end. The message names only the kind, never a name of the state (F16). */
export class WindowsZipError extends Error {
  readonly kind: WindowsZipErrorKind;

  constructor(kind: WindowsZipErrorKind, options?: { cause?: unknown }) {
    super(`zip: ${kind}`, options);
    this.name = 'WindowsZipError';
    this.kind = kind;
  }
}

/** The lines of the list before its entries (the design, part "Fuer dich", word for word; F23). */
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

/** Control characters and the characters that change the direction of writing: in the list as <U+XXXX> (F12). */
const NOT_IN_LIST = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

function shown(text: string): string {
  return text.replace(NOT_IN_LIST, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);
}

/** A count in German writing, with a dot between each three digits (1.234). */
function germanCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+$)/gu, '.');
}

/** The text of the list file (CHANGED_NAMES_FILE): BOM, CRLF, paths with '\'. `more`: changes beyond those listed. */
export function changedNamesText(changes: readonly NameChange[], more: number): string {
  const lines = [...LIST_HEAD];
  for (const change of changes) {
    lines.push(shown(change.zipPath.replaceAll('/', '\\')), `    im Stand: ${shown(change.stateName)}`);
  }
  if (more > 0) lines.push(`\u2026 und ${germanCount(more)} weitere Namen, ge\u00e4ndert nach denselben Regeln.`);
  return `\ufeff${lines.map((line) => `${line}\r\n`).join('')}`;
}

export interface WindowsZipOptions {
  now?: () => Date;
  entriesMax?: number;
  directoryBytesMax?: number;
  listedMax?: number;
  /** Budget on the raw zipPath + stateName of the listed changes (not the size of the text); default ZIP_CHANGES_LISTED_CHARS_MAX. */
  listedCharsMax?: number;
  writer?: ZipWriterOptions;
}

/**
 * The most bytes a central record of the writer takes beside its name: 46 fixed, a ZIP64 field with all three values
 * (4 + 3 * 8), the time field 0x5455 (9). The cap of the directory is checked with it before an entry is written, so
 * that the entry that would pass the cap is never written.
 */
export const CENTRAL_RECORD_BESIDE_NAME = 46 + 28 + 9;

/** A folder open on the way to the current entry; at the bottom of the stack the top place of the ZIP. */
interface Folder {
  /** The bytes of its name in the state; null for the top place. */
  readonly bytes: Buffer | null;
  /** Its path in the ZIP, parts joined with '/'; '' for the top place. */
  readonly zipPath: string;
  /** The UTF-8 bytes of `zipPath`. */
  readonly zipBytes: number;
  /** The folded names (foldedKey for win32) of its entries in the ZIP. */
  readonly names: Map<string, true>;
  /** Folded name before the number -> the next number to try (F26). */
  readonly next: Map<string, number>;
  /** The bytes of the name of its last entry in the state, null before the first. */
  last: Buffer | null;
  /** The characters of the keys in `names` and `next`. */
  held: number;
}

function folderOf(bytes: Buffer | null, zipPath: string, zipBytes: number): Folder {
  return { bytes, zipPath, zipBytes, names: new Map(), next: new Map(), last: null, held: 0 };
}

const NOTHING: AsyncIterable<Buffer> = {
  async *[Symbol.asyncIterator]() {
    // A device or a pipe: an empty file.
  },
};

async function* single(bytes: Buffer): AsyncGenerator<Buffer> {
  yield bytes;
}

/** Names the entries of the tar and hands them to the writer, under the caps. */
class Zipping {
  readonly #writer: ZipWriter;
  readonly #entriesMax: number;
  readonly #directoryBytesMax: number;
  readonly #listedMax: number;
  readonly #listedCharsMax: number;
  readonly #stack: Folder[] = [folderOf(null, '', 0)];
  /** The characters held in the maps of all open folders (F10). */
  #held = 0;
  readonly #changes: NameChange[] = [];
  /** Characters of the listed changes. */
  #listedChars = 0;
  /** A change did not fit: every later one is only counted. */
  #listFull = false;
  #more = 0;

  constructor(writer: ZipWriter, opts: WindowsZipOptions) {
    this.#writer = writer;
    this.#entriesMax = opts.entriesMax ?? ZIP_ENTRIES_MAX;
    this.#directoryBytesMax = opts.directoryBytesMax ?? ZIP_DIRECTORY_BYTES_MAX;
    this.#listedMax = opts.listedMax ?? ZIP_CHANGES_LISTED_MAX;
    this.#listedCharsMax = opts.listedCharsMax ?? ZIP_CHANGES_LISTED_CHARS_MAX;
  }

  async add(entry: TarEntry): Promise<void> {
    const parent = this.#open(entry.parts);
    const part = entry.parts[entry.parts.length - 1]!;
    const isDir = entry.kind === 'dir';
    const { zipPath, zipBytes } = this.#name(parent, part, isDir);
    this.#check(zipBytes + (isDir ? 1 : 0));
    if (isDir) this.#stack.push(folderOf(part.bytes, zipPath, zipBytes));
    switch (entry.kind) {
      case 'dir':
        await this.#writer.addDir(zipPath, entry.mode, entry.mtime);
        return;
      case 'link':
        await this.#writer.addLink(zipPath, entry.mode, entry.mtime, entry.linkTarget);
        return;
      case 'file':
        await this.#writer.addFile(zipPath, entry.mode, entry.mtime, entry.size, entry.body);
        return;
      case 'special':
        await this.#writer.addFile(zipPath, entry.mode, entry.mtime, 0, NOTHING);
        return;
    }
  }

  /**
   * After the tar: the list, if any name changed (named without the order check, F2), then the end of the ZIP. The list
   * is one entry more and counts against neither cap (A5): it is a single record, bounded by its own two caps, while the
   * caps bound what grows with the tar; counted, a folder that just fits would lose its whole download at its last step.
   */
  async finish(now: () => Date): Promise<void> {
    if (this.#changes.length + this.#more > 0) {
      const name = this.#free(this.#stack[0]!, windowsName(CHANGED_NAMES_FILE), false);
      const text = Buffer.from(changedNamesText(this.#changes, this.#more), 'utf8');
      await this.#writer.addFile(name, 0o644, Math.floor(now().getTime() / 1000), text.length, single(text));
    }
    await this.#writer.finish();
  }

  /**
   * Opens the folders of the parts before the last, compared with the stack by their bytes (F3): a part that is the
   * folder open at its depth is passed; otherwise the stack is closed down to that depth and the part is named in its
   * parent (a folder without an entry of its own gets none in the ZIP). Returns the folder of the last part.
   */
  #open(parts: readonly TarPart[]): Folder {
    for (let depth = 0; depth < parts.length - 1; depth++) {
      const part = parts[depth]!;
      const open = this.#stack[depth + 1];
      if (open !== undefined && open.bytes!.equals(part.bytes)) continue;
      this.#closeTo(depth + 1);
      const { zipPath, zipBytes } = this.#name(this.#stack[depth]!, part, true);
      // No entry in the ZIP, but whatever lies in it is longer: past the bound, nothing in it can be written (F10).
      if (zipBytes + 1 > ZIP_NAME_BYTES_MAX) throw new WindowsZipError('too_large');
      this.#stack.push(folderOf(part.bytes, zipPath, zipBytes));
    }
    this.#closeTo(parts.length);
    return this.#stack[parts.length - 1]!;
  }

  /** Closes every folder above `length`: what it held is held no more. */
  #closeTo(length: number): void {
    while (this.#stack.length > length) this.#held -= this.#stack.pop()!.held;
  }

  /** Names `part` in `parent` (Spec E3): order, rule, number, change. Returns its path in the ZIP and the path's bytes. */
  #name(parent: Folder, part: TarPart, isDir: boolean): { zipPath: string; zipBytes: number } {
    // restic's order: each name in its folder after the one before, by bytes. Anything else could name a folder twice.
    if (parent.last !== null && Buffer.compare(part.bytes, parent.last) <= 0) throw new WindowsZipError('tar_order');
    parent.last = part.bytes;
    const out = this.#free(parent, windowsName(part.name), isDir);
    const top = parent.zipPath === '';
    const zipPath = top ? out : `${parent.zipPath}/${out}`;
    const zipBytes = parent.zipBytes + (top ? 0 : 1) + Buffer.byteLength(out, 'utf8');
    if (out !== part.name || !part.exact) this.#record({ zipPath, stateName: part.name });
    return { zipPath, zipBytes };
  }

  /**
   * `safe` itself when Windows sees no name of that folder in it; else the first numbered name from the folder's next
   * number on that is free. numberedName may give back a name that is taken (even `safe` itself): only this check makes
   * a number a new name.
   */
  #free(folder: Folder, safe: string, isDir: boolean): string {
    const base = foldedKey(safe, 'win32')!;
    let name = safe;
    let key = base;
    if (folder.names.has(base)) {
      let n = folder.next.get(base);
      if (n === undefined) {
        n = 2;
        this.#hold(folder, base.length);
      }
      do {
        name = numberedName(safe, n, isDir);
        key = foldedKey(name, 'win32')!;
        n++;
      } while (folder.names.has(key));
      folder.next.set(base, n);
    }
    folder.names.set(key, true);
    this.#hold(folder, key.length);
    return name;
  }

  #hold(folder: Folder, characters: number): void {
    folder.held += characters;
    this.#held += characters;
  }

  /** Lists `change` while both the count and the budget of characters allow it; from the first that does not fit on, counts. */
  #record(change: NameChange): void {
    const chars = change.zipPath.length + change.stateName.length;
    if (!this.#listFull && this.#changes.length < this.#listedMax && this.#listedChars + chars <= this.#listedCharsMax) {
      this.#changes.push(change);
      this.#listedChars += chars;
    } else {
      this.#listFull = true;
      this.#more++;
    }
  }

  /** The caps (F10), before the entry is written: its name (`nameBytes`, with '/' for a folder), the count, directory plus held names. */
  #check(nameBytes: number): void {
    if (
      nameBytes > ZIP_NAME_BYTES_MAX
      || this.#writer.count + 1 > this.#entriesMax
      || this.#writer.directoryBytes + CENTRAL_RECORD_BESIDE_NAME + nameBytes + this.#held > this.#directoryBytesMax
    ) {
      throw new WindowsZipError('too_large');
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('zip: failed');
}

/**
 * restic's tar of one folder as a ZIP with names Windows takes (Spec E3, E4, E9). How it ends (F4, F5):
 * - Whole: `stream` ends only after `tar.done` resolved and the central directory is out. From the moment `tar.done`
 *   resolves (restic ended with 0) the writer no longer waits for the reader (stopWaiting()): the entries still in
 *   restic's pipe and the tail (list, directory, end) are pushed as fast as they are read, and `done` resolves once the
 *   last byte has been pushed, whether the reader reads or not; nothing is pushed after that.
 * - restic fails (`tar.done` rejects, watched from the start): the writer and `stream` are destroyed at once, without an end,
 *   also while an add waits for the reader; `tar.stream` is destroyed; `done` rejects with restic's error.
 * - An error of its own (WindowsZipError `tar_format`, `tar_order`, `too_large`) destroys `tar.stream` (restic ends) and
 *   `stream` (no end); `done` rejects with it, but only after `tar.done` has settled. Whichever of restic's failure and an
 *   error of its own comes first is what `done` tells.
 * - The reader closes `stream` before its end (with or without an error):
 *   - before the first byte or in the middle, while restic runs: `tar.stream` is destroyed, restic ends (the client's
 *     readerGone), and `done` rejects with restic's error (`cancelled`) once `tar.done` settled;
 *   - after restic ended with 0, while the entries still in its pipe or the tail are being handed over (nothing waits
 *     for the reader then; the reader can only go between two of those steps): `done` rejects with WindowsZipError
 *     `reader_gone`, its `cause` what the writer or the closing side said;
 *   - after the tail was pushed: `done` has already resolved and stays so; the bytes the reader did not take are gone with it.
 * - A failure inside the writer itself (in practice only zlib; body sizes are the tar reader's, and a short tar is
 *   `tar_format`) cannot be told from the reader going: `done` then says `cancelled` or `reader_gone` as above.
 */
export function windowsZip(tar: DumpCall, opts: WindowsZipOptions = {}): DumpCall {
  const writer = new ZipWriter({ bufferMax: ZIP_BUFFER_MAX, ...opts.writer });
  const stream = writer.stream;
  /** What `done` rejects with: the first of restic's failure and an error of this ZIP's own. */
  let first: { error: unknown } | null = null;
  /** This code destroys the ZIP (not its reader). */
  let stopping = false;

  const endRestic = (): void => {
    if (!tar.stream.destroyed) tar.stream.destroy();
  };
  const stop = (error: unknown): void => {
    stopping = true;
    writer.destroy(asError(error));
    endRestic();
  };

  // Before anything can reject: restic's end is watched from the start, and its failure ends the ZIP at once (F4a).
  // restic ended with 0: what it wrote lies in its pipe anyway, so from now on every byte goes out without waiting for
  // the reader, and `done` (with it the lease of the gate) never waits for a reader that stopped reading (F5, Spec E9 c).
  const resticEnded = tar.done.then(
    () => {
      writer.stopWaiting();
      return true;
    },
    (error: unknown) => {
      first ??= { error };
      stop(error);
      return false;
    },
  );
  stream.on('close', () => {
    // The reader went before the end (or the ZIP was stopped): restic ends (the client's readerGone).
    if (!stream.readableEnded) endRestic();
  });

  const done = (async () => {
    const entries = readTar(tar.stream);
    try {
      const zipping = new Zipping(writer, opts);
      for (;;) {
        const next = await entries.next();
        if (next.done === true) break;
        await zipping.add(next.value);
      }
      if (!(await resticEnded)) throw first!.error;
      // restic ended with 0 (stopWaiting() was called then): the list, the directory and the end go out at once.
      await zipping.finish(opts.now ?? (() => new Date()));
    } catch (caught) {
      const error = caught instanceof TarFormatError ? new WindowsZipError('tar_format', { cause: caught }) : caught;
      // The ZIP destroyed, not by this code: its reader went (the writer rejects every add at once, before 'close'), or the
      // writer failed in itself. Then restic's end tells what happened; an error of this ZIP's own counts first.
      const readerLeft = stream.destroyed && !stopping;
      if (first === null && (error instanceof WindowsZipError || !readerLeft)) first = { error };
      // Ends restic first: leaving the reader is no cancel while a read waits on restic's stdout (tar-reader.ts).
      stop(error);
      void entries.return(undefined).catch(() => {});
      await resticEnded;
      if (first !== null) throw first.error;
      // Only when the reader went and restic had ended with 0: no error of restic to tell.
      throw new WindowsZipError('reader_gone', { cause: error });
    }
  })();
  // A caller that never awaits `done` gets no unhandled rejection.
  done.catch(() => {});
  return { stream, done };
}
