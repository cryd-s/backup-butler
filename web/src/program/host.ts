import type { TargetKind } from '@api';
import { ApiFailure, type ClientErrorCode } from '../api.ts';
import type { FolderSource } from '../components/FolderPicker.tsx';
import type { RestoreHost } from '../restore/host.tsx';
import { errorText, t } from '../strings.ts';
import { browsePc, getProgramStateRoots } from './api.ts';
import { inWindow } from './window.ts';

// Where the views of „Wiederherstellen" stand in the program for the PC: its own sentences (never „die App", „das
// Protokoll", „der Container", „Datenordner", F5), the folders of the PC, the lines of the result under the run.

const PROGRAM_ERRORS: Partial<Record<ClientErrorCode, string>> = t.program.errors;

/**
 * The sentence of a code in the program: its own where it has one; 'unknown', and a code the page does not know (of
 * a newer program), as internal_error; else the app's, which says nothing of the app (F5).
 */
export function programErrorText(code: ClientErrorCode, retryAfterSeconds?: number): string {
  // The window of Wiederherstellen.exe has no text window: it has variants for the sentences that name one. Chosen
  // here, each time a sentence is needed, so that a test can switch the window on and off.
  const windowSentences: Partial<Record<ClientErrorCode, string>> = t.program.errorsWindow;
  if (inWindow() && Object.hasOwn(windowSentences, code)) return windowSentences[code]!;
  if (Object.hasOwn(PROGRAM_ERRORS, code)) return PROGRAM_ERRORS[code]!;
  if (code === 'unknown' || !Object.hasOwn(t.errors.codes, code)) return programErrorText('internal_error');
  return errorText(code, retryAfterSeconds);
}

/**
 * The folders of the PC for the folder choice: read only, no new folder (the restore makes its own). A folder the user
 * may not read is said as such here; at a restore the same code has more causes (programErrorText).
 */
export const PC_FOLDERS: FolderSource = {
  browse: (path) => browsePc(path),
  makeFolder: () => Promise.reject(new ApiFailure(404, 'not_found')),
  errorText: (code, retryAfterSeconds) => (code === 'path_not_allowed' ? t.program.folderNotReadable : programErrorText(code, retryAfterSeconds)),
};

/** The texts of the restore views; in the window the failedWhy sentences that name a text window are its variants. */
function programTexts(): RestoreHost['texts'] {
  return {
    ...t.restore,
    ...t.program.restore,
    failedWhy: inWindow() ? { ...t.program.restore.failedWhy, ...t.program.restore.failedWhyWindow } : t.program.restore.failedWhy,
    newFolder: { ...t.restore.newFolder, ...t.program.restore.newFolder },
  };
}

/**
 * The targets over the internet: the first read takes minutes, and a restore holds their only place. The same kinds as
 * the server's INTERNET_KINDS (server/src/targets/kinds.ts), which the program's own lock takes (isInternetKind).
 */
const OVER_THE_INTERNET: ReadonlySet<TargetKind> = new Set<TargetKind>(['storagebox', 'sftp', 'onedrive', 'gdrive', 's3']);

/** The host of the restore views for the target the program has open. */
export function programHost(target: { name: string; kind: TargetKind }): RestoreHost {
  return {
    texts: programTexts(),
    errorText: programErrorText,
    log: 'inline',
    folderRoot: 'pc',
    folderSource: PC_FOLDERS,
    // Over the internet the first list can take minutes: the program reads the index of the target.
    loadingFolders: OVER_THE_INTERNET.has(target.kind) ? t.program.restore.opening(target.name) : null,
    // A restore from it holds its only place: every read of it is refused at once meanwhile, a download too.
    downloadLockedWhileRestoring: OVER_THE_INTERNET.has(target.kind),
    // Containers and VMs (Etappe 8): their top level read from the state alone, their files only into a new folder.
    roots: getProgramStateRoots,
    whole: false,
  };
}
