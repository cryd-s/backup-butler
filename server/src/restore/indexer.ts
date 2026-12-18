import type { DirListing, TreeEntry } from '../restic/client.ts';

// What the reader needs of the index of states (Etappe 13, B4 to B6). The index itself is the app's
// (app-restore/state-index.ts, on node:sqlite): restore/ is shared with the program for the PC and stays free of the
// database (restore/shared.test.ts), so only these shapes live here.

export type StateIndexStatus = 'building' | 'complete' | 'too_big';

/** The writer of one state: the nodes of a walk of the WHOLE state in restic's order, then finish() or abandon(). */
export interface StateIndexWriter {
  /**
   * One node, its path absolute. False: the walk is to end (the state is too big and marked so, or the index or the
   * state went away); nothing more is written. A node whose folder is not open (restic's order broken) throws.
   */
  add(node: TreeEntry): boolean;
  /** The state is complete; after a false from add(), or after abandon(), nothing. */
  finish(): void;
  /** Removes what was written of the state; after finish() or a false from add(), nothing. */
  abandon(): void;
}

/** The index as StateReader reads and fills it. */
export interface ReaderIndex {
  status(targetId: string, stateId: string): StateIndexStatus | null;
  /**
   * A held folder: its first `max` entries and `truncated` (what listDir answers); a complete state without the folder:
   * not found; otherwise null (unknown).
   */
  lookup(targetId: string, stateId: string, treePath: string, max: number): DirListing | null;
  /** A writer for the state; null when it is complete, too big, being written, or the index is off. */
  begin(targetId: string, stateId: string): StateIndexWriter | null;
  /** Every entry below `treeRoot` of a complete state in restic's order, its path relative to `treeRoot`; throws when a part is gone. */
  walk(targetId: string, stateId: string, treeRoot: string): Iterable<TreeEntry>;
}
