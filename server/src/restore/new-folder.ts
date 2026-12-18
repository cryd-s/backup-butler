import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileCall } from '../fs/bounded.ts';
import { NEW_FOLDER_TRIES } from './caps.ts';
import type { Lang } from '../language.ts';
import { newFolderName } from './paths.ts';

// "In einen anderen Ordner" (Spec 3.3, Regel 4 und 10, Prüfung Q3): a restore writes into a folder it has just made,
// one that was not there before, and that folder gets the owner and the rights of its parent through its open handle
// only, never by path: a path can be swapped for a link meanwhile, and root would then hand over what it points to.

export interface MadeFolder { path: string; name: string; ownerCopied: boolean }

/** Nach NEW_FOLDER_TRIES belegten Namen; nichts wurde angelegt. Der Lauf macht daraus restore_folder_exists (Aufgabe 4). */
export class NewFolderExhaustedError extends Error {
  constructor() {
    super('new_folder_exhausted');
    this.name = 'NewFolderExhaustedError';
  }
}

/**
 * Only for the new folder until it has the rights of its parent: no one else may enter it. Given to mkdir alone: a
 * umask can only take bits away.
 */
const NEW_FOLDER_MODE = 0o700;

/**
 * Owner and rights of `parent` for the folder at `made`, through its handle: false when the platform lacks the flags
 * or any step fails. Throws only `signal`'s reason once it has aborted.
 */
async function copyOwner(parent: string, made: string, signal: AbortSignal): Promise<boolean> {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  // Windows has neither flag: the step is left out.
  if (O_DIRECTORY === undefined || O_NOFOLLOW === undefined) return false;
  const step = <T>(work: () => Promise<T>): Promise<T> => fileCall(work, signal, { refuse: false });
  let handle: FileHandle | null = null;
  try {
    handle = await step(async () => {
      const opened = await fsp.open(made, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      // Given up on meanwhile: nobody takes the handle, so it is closed here.
      if (signal.aborted) {
        await opened.close().catch(() => undefined);
        throw signal.reason;
      }
      return opened;
    });
    const open = handle;
    const stats = await step(() => fsp.stat(parent));
    await step(() => open.chown(stats.uid, stats.gid));
    // After chown, which may clear the set-id bits.
    await step(() => open.chmod(stats.mode & 0o7777));
    const closing = handle;
    handle = null;
    await step(() => closing.close());
    return true;
  } catch (err) {
    if (signal.aborted && err === signal.reason) throw err;
    return false;
  } finally {
    // Closed after a failure, or when the signal ended a step: without waiting (close waits for the handle's
    // operations still out, and the signal may have aborted).
    if (handle !== null) void handle.close().catch(() => undefined);
  }
}

/**
 * One folder `name` directly in `parent` (a real path the caller has checked): mkdir without recursive, mode 0o700, then
 * owner and rights of `parent` through the folder's handle (copyOwner). Used for the new folder of „In einen anderen
 * Ordner" and for an old place that is missing (I1). Every error of mkdir is thrown on, EEXIST too: nothing that is
 * there already is ever taken. A name that would not lie directly in `parent`: TypeError before anything is made.
 */
export async function makeFolderAt(parent: string, name: string, signal: AbortSignal): Promise<MadeFolder> {
  return makeFolder(parent, name, signal, true);
}

/** makeFolderAt; with `copy` false the folder keeps what mkdir gave it (the program on a PC, F24). */
async function makeFolder(parent: string, name: string, signal: AbortSignal, copy: boolean): Promise<MadeFolder> {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0') || (path.sep === '\\' && name.includes('\\'))) {
    throw new TypeError('The name of a new folder holds a separator');
  }
  const made = path.join(parent, name);
  // Not recursive: only this one folder is made, and only when nothing has its name.
  await fileCall(() => fsp.mkdir(made, { mode: NEW_FOLDER_MODE }), signal, { refuse: false });
  return { path: made, name, ownerCopied: copy ? await copyOwner(parent, made, signal) : false };
}

/**
 * mkdir ohne recursive, Modus 0o700, Name newFolderName(…, n) für n = 1 … NEW_FOLDER_TRIES; EEXIST → nächstes n.
 * Dann fsp.open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW), stat des Elternordners, handle.chown(uid, gid),
 * handle.chmod(mode & 0o7777), handle.close(); fehlen die Schalter (Windows): übersprungen, ownerCopied false.
 * Ein Fehler beim Übernehmen wirft nicht: ownerCopied false. Nie chmod oder chown über einen Pfad.
 * F5: jeder Dateiaufruf (mkdir, open, stat, chown, chmod, close) einzeln über fileCall(…, signal, { refuse: false });
 * bricht `signal` mit einer Grenze ab, wirft sie dessen TimeLimitError weiter.
 * `parent` is checked already (restorePlaces.folderParent). A name that would not lie directly in it (a `/`, a NUL,
 * on Windows a `\`): TypeError before anything is made. Another error of mkdir than EEXIST is thrown on.
 * F24: with `copyOwner` false (the program on a PC) owner and rights are not taken over: the folder keeps what mkdir
 * gave it, and ownerCopied is false.
 */
export async function makeRestoreFolder(
  parent: string, name: string, stateTime: string, signal: AbortSignal, copyOwner = true, lang: Lang = 'de',
): Promise<MadeFolder> {
  if (name.includes('/') || name.includes('\0') || (path.sep === '\\' && name.includes('\\'))) {
    throw new TypeError('The name of a new folder holds a separator');
  }
  for (let n = 1; n <= NEW_FOLDER_TRIES; n++) {
    try {
      return await makeFolder(parent, newFolderName(name, stateTime, n, lang), signal, copyOwner);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new NewFolderExhaustedError();
}
