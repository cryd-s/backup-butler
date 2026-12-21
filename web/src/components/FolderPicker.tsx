import type { BrowseResponse, FolderEntry } from '@api';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { ApiFailure, browse, makeFolder, type ClientErrorCode } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';

/**
 * A new folder is made only this many levels below the root or deeper, as
 * the server allows it: on Unraid /mnt itself is memory, and a folder made
 * directly in /mnt/user or on a disk is a new share.
 */
const NEW_FOLDER_DEPTH = 2;

/**
 * Where the folders come from: by default the app's own below the root (browse, makeFolder); the program for the PC
 * gives its own (3b). `browse()` without a path is the root.
 */
export interface FolderSource {
  browse(path?: string): Promise<BrowseResponse>;
  makeFolder(parent: string, name: string): Promise<FolderEntry>;
  /** The words for a failure of this source; without it the app's (errorText). */
  errorText?(code: ClientErrorCode, retryAfterSeconds?: number): string;
}

/** Why the caller never takes a folder: `note` stands in its row, `why` above „Diesen Ordner nehmen" inside it. */
export interface FolderLock {
  note: string;
  why: string;
}

/** A folder on the way from the root to the one shown, as the server named it. */
interface Step {
  name: string;
  path: string;
  /** The caller never takes this folder (Etappe 17). */
  locked?: FolderLock;
}

type Listing =
  | { state: 'loading' }
  | { state: 'loaded'; entries: BrowseResponse['entries'] }
  | { state: 'failed'; failure: ApiFailure };

/** A level asked for: its answer while it comes, then its folders. A failed one is forgotten. */
interface Level {
  answer: Promise<BrowseResponse>;
  entries?: BrowseResponse['entries'];
}

/** The levels a picker has asked for, by path (undefined: the root), for one root and one source. */
interface Memory {
  root: string;
  source: FolderSource | undefined;
  levels: Map<string | undefined, Level>;
}

function Chevron() {
  return (
    <svg
      viewBox="0 0 12 12"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 2l4 4-4 4" />
    </svg>
  );
}

/**
 * The small form behind „Neuer Ordner": a name, „Anlegen" and „Nicht anlegen".
 * Enter sends, Escape closes only this form. While the folder is made the
 * buttons are locked and a line says so; a refusal stands under the field, which keeps its text
 * and the focus, and `onFailed` is called.
 */
function NewFolderForm(props: {
  parent: string;
  make(parent: string, name: string): Promise<FolderEntry>;
  onMade(entry: FolderEntry): void;
  onClose(): void;
  onFailed(): void;
}): React.JSX.Element {
  const id = useId();
  const ids = { name: `${id}-name`, error: `${id}-error`, busy: `${id}-busy` };
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** False once the form is gone: a late answer then changes nothing here. */
  const alive = useRef(true);
  const { refresh } = useSession();

  useEffect(() => {
    alive.current = true;
    inputRef.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  function refuse(text: string): void {
    setError(text);
    inputRef.current?.focus();
  }

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    // White space at either end is not part of a name; the server would refuse it.
    const wanted = name.trim();
    if (wanted === '') {
      refuse(t.folderPicker.newFolderNoName);
      return;
    }
    setError(null);
    setBusy(true);
    let made: FolderEntry;
    try {
      made = await props.make(props.parent, wanted);
    } catch (caught) {
      if (!alive.current) return;
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      setBusy(false);
      refuse(
        failure.code === 'invalid_input' && failure.field === 'name'
          ? t.folderPicker.newFolderBadName
          : failure.code === 'timed_out'
            ? t.folderPicker.newFolderTimedOut
            : errorText(failure.code, failure.retryAfterSeconds),
      );
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      // The folder may have been made all the same, whatever the answer said.
      props.onFailed();
      return;
    }
    if (alive.current) props.onMade(made);
  }

  return (
    <form
      className="fp-new"
      noValidate
      onSubmit={(event) => void onSubmit(event)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        // Taken here, so the dialog around stays open.
        event.preventDefault();
        if (!busy) props.onClose();
      }}
    >
      <label className="auth-label" htmlFor={ids.name}>
        {t.folderPicker.newFolderName}
      </label>
      <div className="fp-new-row">
        <input
          ref={inputRef}
          className="auth-input"
          id={ids.name}
          type="text"
          autoComplete="off"
          value={name}
          readOnly={busy}
          aria-describedby={busy ? ids.busy : error === null ? undefined : ids.error}
          onChange={(event) => setName(event.target.value)}
        />
        <div className="fp-new-buttons">
          <button type="submit" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined}>
            {t.folderPicker.create}
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={busy ? true : undefined}
            onClick={() => {
              if (!busy) props.onClose();
            }}
          >
            {t.folderPicker.dontCreate}
          </button>
        </div>
      </div>
      {busy && (
        <p className="auth-hint" id={ids.busy} role="status">
          {t.folderPicker.creating}
        </p>
      )}
      {error !== null && (
        <p className="auth-error sb-field-error" id={ids.error} role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/**
 * Walks through the folders below one root, one folder at a time: the way
 * from the root above as clickable parts, the subfolders below as a list. It
 * asks the server only for the folder it shows. „Diesen Ordner nehmen" passes
 * the folder shown to `onChange`; the root itself is never a choice. `value`,
 * the folder chosen, is marked where it is listed.
 *
 * With `onShown` the caller chooses with a button of its own (a dialog's
 * footer): it learns the folder shown, null at the root, and the picker
 * shows no choosing button.
 *
 * With `focusOnStart` it takes the focus to the folder shown when it
 * appears, also while it chooses itself, so a dialog opens there.
 *
 * On the data tree, where a target is chosen, „Neuer Ordner" makes a folder
 * in the folder shown and enters it; focus then goes to the choosing button,
 * the caller's (`takeRef`) or its own, so one press takes the new folder.
 * The button is locked, and says why, less than two levels below the root.
 * The folders to back up are never made here.
 *
 * With `startIn` it begins in the folder of that name directly below the root, if the root lists one (a USB-Platte:
 * /mnt/disks); otherwise at the root.
 *
 * A level it has loaded is shown at once when the person comes back to it, without asking the server again: a level
 * can take long to load. It is asked for anew after „Erneut versuchen" there, and after „Neuer Ordner" made a folder
 * in it or failed in it.
 *
 * With `multi` each row has a tick in front of the folder's name, for choosing several folders; the caller keeps them
 * (and may store each at its tick: `busy` locks a tick while it is sent, `lockOn` every tick that is off).
 * „Diesen Ordner nehmen" then also goes up one level, so the person sees the folder ticked and can go on.
 */
export function FolderPicker(props: {
  /** 'pc': the folders of the PC, only with a `source` (the program); the server has no such root. */
  root: 'shares' | 'data' | 'pc';
  value: string | null;
  onChange(path: string): void;
  onShown?(path: string | null): void;
  focusOnStart?: boolean;
  /** The caller's choosing button, with `onShown`. */
  takeRef?: RefObject<HTMLButtonElement | null>;
  /**
   * Without it the app's folders below `root` (browse(root, …), makeFolder; F-m17). The same object from render to
   * render: another one loads the folder shown anew.
   */
  source?: FolderSource;
  /** The name of a folder directly below the root to begin in, once, when the root lists it. */
  startIn?: string;
  /** The words for the root in the way above the list; without it the name of `root` (t.folderPicker.roots). */
  rootLabel?: string;
  /** The words of the choosing button; without them „Diesen Ordner nehmen“. */
  takeLabel?: string;
  /** Text at the right of a row (a size), also its description for screen readers; nothing for a row it returns undefined for. */
  detail?(entry: { name: string; path: string }): string | undefined;
  /** The folder shown (null at the root) each time it changes, also at the start; unlike `onShown` it takes no choosing from the picker. */
  onLevel?(path: string | null): void;
  /** The order of the rows of a level; without it the server's. */
  compare?(a: { name: string; path: string }, b: { name: string; path: string }): number;
  /**
   * A folder the caller never takes (Etappe 17): in its row the tick is empty and locked and the note stands beside
   * the name; inside it „Diesen Ordner nehmen" is locked and says why. It can still be opened: the folders in it are
   * folders as any other.
   */
  locked?(entry: FolderEntry): FolderLock | undefined;
  /** Ticks in the rows: the caller keeps what is chosen. Without it the picker is as before. */
  multi?: {
    /** The paths chosen so far. */
    chosen: readonly string[];
    /** Paths that cannot be chosen because they are stored already: ticked and locked, with a note. */
    taken: readonly string[];
    onToggle(entry: { name: string; path: string }, on: boolean): void;
    /**
     * Paths whose tick the caller is sending: the tick shows what was asked for and is locked, yet stays focusable
     * (aria-disabled); a press changes nothing. „Diesen Ordner nehmen" is locked inside such a folder.
     */
    busy?: readonly string[];
    /**
     * Nothing can be ticked on now (no target ticked, the targets not known): every tick that is off is locked, and so is
     * „Diesen Ordner nehmen"; a ticked one can still be unticked. `describedBy`: the sentence that says why.
     */
    lockOn?: { describedBy?: string };
  };
}): React.JSX.Element {
  const { source, multi } = props;
  const [trail, setTrail] = useState<Step[]>([]);
  const [listing, setListing] = useState<Listing>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  /** The folder shown, at the end of the trail; undefined at the root. */
  const shown = trail.at(-1)?.path;
  const { refresh } = useSession();
  const hereRef = useRef<HTMLSpanElement>(null);
  const ownTakeRef = useRef<HTMLButtonElement>(null);
  const takeRef = props.takeRef ?? ownTakeRef;
  const newFolderRef = useRef<HTMLButtonElement>(null);
  const notHereId = useId();
  const offersNewFolder = props.root === 'data';
  const canMakeFolder = trail.length >= NEW_FOLDER_DEPTH;
  const [making, setMaking] = useState(false);
  /** The locked „Neuer Ordner" was pressed or focused: the sentence why stands below it. */
  const [explaining, setExplaining] = useState(false);
  /** Where focus goes after the next move: to the choosing button once a new folder is entered. */
  const madeFolder = useRef(false);
  /** The form was closed by the person: focus back to „Neuer Ordner". */
  const formClosed = useRef(false);
  /**
   * Focus goes to where the person is: after they moved, as the button they
   * used is gone; and at the start when the caller chooses or asks for it, so
   * a dialog opens at the folder shown and Tab leads into the list.
   */
  const moved = useRef(props.onShown !== undefined || props.focusOnStart === true);
  /** Whether the first listing of the root has been looked at for `startIn`. */
  const started = useRef(props.startIn === undefined);
  /** When the session has ended, loading it again brings the login page. */
  const failed = useEffectEvent((failure: ApiFailure) => {
    setListing({ state: 'failed', failure });
    if (failure.code === 'not_logged_in') void refresh();
  });

  const memory = useRef<Memory | null>(null);
  const takenId = useId();

  /** The levels asked for below this root from this source; another root or source starts with none. */
  function levelsNow(): Map<string | undefined, Level> {
    const known = memory.current;
    if (known !== null && known.root === props.root && known.source === source) return known.levels;
    memory.current = { root: props.root, source, levels: new Map() };
    return memory.current.levels;
  }

  useEffect(() => {
    // Only the answer for the folder asked for last is shown.
    let current = true;
    const levels = levelsNow();
    let level = levels.get(shown);
    if (level === undefined) {
      // Asked for once: a level still loading is waited for, not asked for again.
      const asked: Level = {
        answer:
          source !== undefined
            ? source.browse(shown)
            : props.root === 'pc'
              ? Promise.reject(new ApiFailure(0, 'unknown'))
              : browse(props.root, shown),
      };
      levels.set(shown, asked);
      asked.answer.then(
        (answer) => {
          asked.entries = answer.entries;
        },
        () => {
          if (levels.get(shown) === asked) levels.delete(shown);
        },
      );
      level = asked;
    }
    level.answer.then(
      (answer) => {
        if (!current) return;
        if (!started.current && shown === undefined) {
          started.current = true;
          const start = answer.entries.find((entry) => entry.name === props.startIn);
          if (start !== undefined) {
            show([{ name: start.name, path: start.path }]);
            return;
          }
        }
        // A level from memory is on screen already (`show`).
        setListing((before) =>
          before.state === 'loaded' && before.entries === answer.entries ? before : { state: 'loaded', entries: answer.entries },
        );
      },
      (caught: unknown) => {
        if (current) failed(caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));
      },
    );
    return () => {
      current = false;
    };
  }, [props.root, source, shown, attempt]);

  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    if (madeFolder.current) {
      madeFolder.current = false;
      takeRef.current?.focus();
      return;
    }
    hereRef.current?.focus();
  }, [trail, takeRef]);

  const tellLevel = useEffectEvent((path: string | null) => props.onLevel?.(path));
  useEffect(() => {
    tellLevel(shown ?? null);
  }, [shown]);

  useEffect(() => {
    if (making || !formClosed.current) return;
    formClosed.current = false;
    newFolderRef.current?.focus();
  }, [making]);

  function show(next: Step[]): void {
    moved.current = true;
    setTrail(next);
    const known = levelsNow().get(next.at(-1)?.path)?.entries;
    setListing(known === undefined ? { state: 'loading' } : { state: 'loaded', entries: known });
    // The form and the sentence belong to the folder shown before.
    setMaking(false);
    setExplaining(false);
    props.onShown?.(next.at(-1)?.path ?? null);
  }

  function entered(made: FolderEntry): void {
    madeFolder.current = true;
    // The folder it was made in lists one more now.
    levelsNow().delete(shown);
    show([...trail, { name: made.name, path: made.path }]);
  }

  function makeIn(parent: string, name: string): Promise<FolderEntry> {
    return source === undefined ? makeFolder(parent, name) : source.makeFolder(parent, name);
  }

  function closeForm(): void {
    formClosed.current = true;
    setMaking(false);
  }

  function retry(): void {
    levelsNow().delete(shown);
    setListing({ state: 'loading' });
    setAttempt((count) => count + 1);
  }

  /** After „Neuer Ordner" failed: the list is asked for again, and shown as it is until the answer comes. */
  function reloadQuietly(): void {
    levelsNow().delete(shown);
    setAttempt((count) => count + 1);
  }

  /** With ticks: the folder shown is stored already or chosen, so „Diesen Ordner nehmen" has nothing to take. */
  const shownHeld =
    multi !== undefined &&
    shown !== undefined &&
    (multi.taken.includes(shown) || multi.chosen.includes(shown) || multi.busy?.includes(shown) === true);
  /** With ticks, the folder shown could be taken but nothing can be ticked on now: the sentence why describes the button. */
  const shownLockedOn = multi?.lockOn !== undefined && shown !== undefined && !shownHeld;
  const shownTaken = shownHeld || shownLockedOn;
  const lockOnWhy = shownLockedOn ? multi?.lockOn?.describedBy : undefined;
  /** The folder shown is one the caller never takes: „Diesen Ordner nehmen" is locked and the sentence above it says why. */
  const shownLock = trail.at(-1)?.locked;
  const lockId = `${takenId}-lock`;

  const parts = [props.rootLabel ?? t.folderPicker.roots[props.root], ...trail.map((step) => step.name)];

  return (
    <div className="fp">
      <ol className="fp-trail">
        {parts.map((name, index) => (
          <li key={index} className="fp-trail-item">
            {index > 0 && <Chevron />}
            {index === parts.length - 1 ? (
              <span ref={hereRef} className="fp-here" tabIndex={-1} aria-current="location">
                {name}
              </span>
            ) : (
              <button type="button" className="fp-crumb" onClick={() => show(trail.slice(0, index))}>
                {name}
              </button>
            )}
          </li>
        ))}
      </ol>
      <div className="fp-box">
        {listing.state === 'loading' && (
          <p className="fp-note" role="status">
            {t.folderPicker.loading}
          </p>
        )}
        {listing.state === 'failed' && (
          <div className="fp-failure">
            <p className="fp-error" role="alert">
              {(source?.errorText ?? errorText)(listing.failure.code, listing.failure.retryAfterSeconds)}
            </p>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={retry}>
              {t.common.retry}
            </button>
          </div>
        )}
        {listing.state === 'loaded' && listing.entries.length === 0 && <p className="fp-note">{t.folderPicker.empty}</p>}
        {listing.state === 'loaded' && listing.entries.length > 0 && (
          <ul className="it-list fp-list">
            {(props.compare === undefined ? listing.entries : [...listing.entries].sort(props.compare)).map((entry, index) => {
              const taken = multi?.taken.includes(entry.path) === true;
              const lock = props.locked?.(entry);
              const noted = taken || lock !== undefined;
              const ticked = lock === undefined && (taken || multi?.chosen.includes(entry.path) === true);
              const sending = multi?.busy?.includes(entry.path) === true;
              /** Off, and nothing can be ticked on now. */
              const lockedOn = multi?.lockOn !== undefined && !ticked && !noted;
              const noteId = `${takenId}-${index}`;
              const tickDescribedBy = noted ? noteId : lockedOn ? multi?.lockOn?.describedBy : undefined;
              const detail = props.detail?.(entry);
              const detailId = `${takenId}-d${index}`;
              return (
                <li key={entry.path} className={multi === undefined ? undefined : 'fp-row'}>
                  {multi !== undefined && (
                    // The tick has a name of its own; the folder's name stays the button's that opens it.
                    <label className="fp-pick">
                      <input
                        type="checkbox"
                        className="fp-pick-box"
                        aria-label={t.folderPicker.pick(entry.name)}
                        aria-describedby={tickDescribedBy}
                        checked={ticked}
                        disabled={noted || lockedOn}
                        // While it is sent: locked, yet the focus stays on it.
                        aria-disabled={sending ? true : undefined}
                        onChange={(event) => {
                          if (sending) return;
                          multi.onToggle({ name: entry.name, path: entry.path }, event.currentTarget.checked);
                        }}
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    className="fp-entry"
                    aria-current={entry.path === props.value ? 'true' : undefined}
                    // Without ticks the note of a locked folder describes the button; with them, its tick.
                    aria-describedby={
                      [detail === undefined ? null : detailId, lock !== undefined && multi === undefined ? noteId : null]
                        .filter((id) => id !== null)
                        .join(' ') || undefined
                    }
                    onClick={() =>
                      show([...trail, { name: entry.name, path: entry.path, ...(lock === undefined ? {} : { locked: lock }) }])
                    }
                  >
                    <span className="fp-name">{entry.name}</span>
                    {/* Said by the tick it describes, not as part of the button's name. */}
                    {noted && (
                      <span className="fp-taken" id={noteId} aria-hidden="true">
                        {lock?.note ?? t.folderPicker.alreadyAdded}
                      </span>
                    )}
                    {/* Described by, not part of the button's name. */}
                    {detail !== undefined && (
                      <span className="fp-detail" id={detailId} aria-hidden="true">
                        {detail}
                      </span>
                    )}
                    <Chevron />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {offersNewFolder &&
        (making && shown !== undefined ? (
          <NewFolderForm parent={shown} make={makeIn} onMade={entered} onClose={closeForm} onFailed={reloadQuietly} />
        ) : (
          <div className="fp-new-start">
            {/* Locked, yet focusable, so it can say why. */}
            <button
              ref={newFolderRef}
              type="button"
              className="sb-btn sb-btn-quiet"
              aria-disabled={canMakeFolder ? undefined : true}
              aria-describedby={!canMakeFolder && explaining ? notHereId : undefined}
              onFocus={() => {
                if (!canMakeFolder) setExplaining(true);
              }}
              onClick={() => {
                if (canMakeFolder) setMaking(true);
                else setExplaining(true);
              }}
            >
              {t.folderPicker.newFolder}
            </button>
            {!canMakeFolder && explaining && (
              <p className="fp-why" id={notHereId}>
                {t.folderPicker.newFolderNotHere}
              </p>
            )}
          </div>
        ))}
      {props.onShown === undefined && shownLock !== undefined && (
        <p className="fp-why" id={lockId}>
          {shownLock.why}
        </p>
      )}
      {props.onShown === undefined && (
        <button
          ref={ownTakeRef}
          type="button"
          className="sb-btn sb-btn-main fp-take"
          disabled={shown === undefined || shownTaken || shownLock !== undefined}
          aria-describedby={shownLock !== undefined ? lockId : lockOnWhy}
          onClick={() => {
            if (shown === undefined || shownTaken || shownLock !== undefined) return;
            props.onChange(shown);
            // With ticks: one level up, where the folder stands ticked, to go on choosing.
            if (multi !== undefined) show(trail.slice(0, -1));
          }}
        >
          {props.takeLabel ?? t.folderPicker.take}
        </button>
      )}
    </div>
  );
}
