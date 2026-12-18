import type { FailureReason, StateRootsResponse } from '@api';
import { createContext, useContext } from 'react';
import type { ClientErrorCode } from '../api.ts';
import type { FolderSource } from '../components/FolderPicker.tsx';
import { errorText, t } from '../strings.ts';

/** Die optionalen Einträge setzt nur der Host des Programms (Aufgabe 8); in der App fehlen sie. */
export type RestoreTexts = typeof t.restore & {
  failedWhy?: Record<FailureReason, string>;
  placeRefused?: (place: string) => string;
  placeTimedOut?: string;
  /** restore_failed with noWrite: the new folder could not be made in this place (no right, read-only, full). */
  noWrite?: (place: string) => string;
  hostKeyChanged?: string;
  otherTarget?: string;
  /** The run was interrupted because the program ended: with the folder where something lies, or nothing written. */
  interrupted?: (place: string) => string;
  interruptedNothing?: string;
  /** A cancel once the new folder was made, naming it. */
  cancelledIn?: (place: string) => string;
  /** After verifyFailed: where the folder lies. */
  verifyFailedIn?: (place: string) => string;
  /** restore_failed with timed_out once restic ran: the limit of its check of the written files. */
  verifyTimedOut?: string;
  /** „Was“ lists no folder at all (the program: a target without a state of a folder). */
  noFolders?: string;
  /** After the check of the names before restic failed or ran out of time (the program): nothing made, and what to do. */
  narrowingFailed?: string;
  /** After a container or a VM into a new folder (the program, Etappe 8): what lies there and what it does not do. */
  containerDone?: string;
  vmDone?: string;
  /** A disk file in the program: its size (formatBytes), and that it is fetched into a folder, never downloaded. */
  diskSize?: (size: string) => string;
  diskNoDownload?: string;
  /** program_space_short with both sizes (formatBytes); without them the code's own sentence. */
  spaceShort?: (needed: string, free: string) => string;
};

/**
 * What the views of „Wiederherstellen" take from where they stand: the app (its texts, its folders, the link to the log)
 * or the program for the PC (its own texts, the folders of the PC, the lines of the result instead of the log).
 */
export interface RestoreHost {
  texts: RestoreTexts;
  errorText(code: ClientErrorCode, retryAfterSeconds?: number): string;
  /** 'link': die App verweist nach einem Zurückholen auf das Protokoll; 'inline': das Programm nennt unter dem Ergebnis, was nicht ging. */
  log: 'link' | 'inline';
  folderRoot: 'data' | 'pc';
  folderSource?: FolderSource;
  /** Satz, solange „Was" lädt; null: texts.openingHere. */
  loadingFolders: string | null;
  /**
   * The program with a target over the internet: a restore holds the target's only place, so „Herunterladen" is locked
   * while one runs, with texts.busy beside it. The app: absent (a download waits at the gate there).
   */
  downloadLockedWhileRestoring?: boolean;
  /**
   * The top level of the state of a container or a VM. The app: absent, the view then asks `getStateRoots`; the program
   * (Etappe 8) asks its own route, which reads the state alone.
   */
  roots?(itemId: string, targetId: string, stateId: string): Promise<StateRootsResponse>;
  /**
   * false: no whole container and no whole VM is offered (the program fetches only their files into a new folder).
   * The app: absent, it offers both as before.
   */
  whole?: false;
}

export const APP_HOST: RestoreHost = { texts: t.restore, errorText, log: 'link', folderRoot: 'data', loadingFolders: null };

export const RestoreHostContext = createContext<RestoreHost>(APP_HOST);

export function useRestoreHost(): RestoreHost {
  return useContext(RestoreHostContext);
}
