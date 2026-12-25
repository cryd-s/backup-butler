import type { FolderSizesResponse } from '@api';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { browse } from '../api.ts';
import { formatBytes, formatStateTime } from '../format.ts';
import { t } from '../strings.ts';
import { DEFAULT_SIZE_POLL, useFolderSizes } from './useFolderSizes.ts';
import type { SizePoll } from './useFolderSizes.ts';
import { Dialog } from './Dialog.tsx';
import { FolderPath } from './FolderPath.tsx';
import { FolderPicker } from './FolderPicker.tsx';
import type { FolderSource } from './FolderPicker.tsx';
import { outermost, relativeTo } from './excludePaths.ts';
import { useFailureText } from './overviewParts.tsx';
import '../styles/overview.css';

/** The last folder of a path. */
function lastPart(path: string): string {
  return path.split(/[\\/]/).filter((part) => part !== '').at(-1) ?? path;
}

/** The line over the list about the sizes; null before the first answer. */
function sizesText(answer: FolderSizesResponse | undefined): string | null {
  const texts = t.excludeFolders;
  if (answer === undefined) return null;
  switch (answer.status) {
    case 'reading': return texts.sizesReading(answer.read, t.format.thousands(answer.read));
    case 'ready': return answer.tooDeep ? texts.sizesTooDeep : texts.sizesReady(formatStateTime(answer.stateTime, new Date(), 'full'));
    case 'none': return texts.sizesNone;
    case 'unavailable':
      return answer.reason === 'busy' ? texts.sizesBusy : answer.reason === 'unreachable' ? texts.sizesUnreachable : texts.sizesFailed;
  }
}

/** What one folder chosen is called in the list: its path behind the root, parts joined with `/`. */
function shownPath(root: string, path: string): string {
  return relativeTo(root, path) ?? path;
}

/**
 * „Ordner auslassen“: the folders below `root` (an absolute path) in the picker with ticks; a tick says that this folder
 * is not backed up. The list under it shows each folder chosen by its path behind the root; a folder in another one
 * chosen is covered by it and not listed. „Übernehmen“ hands the outer folders, as absolute paths, to `onSave`; while it
 * works the button is locked, when it worked the dialog closes, when it failed the reason stands in the dialog. Mounted
 * only while open. The root itself cannot be chosen, and no folder is made here.
 */
export function ExcludeFoldersDialog(props: {
  /** The id of the entry whose state holds the sizes. */
  itemId: string;
  root: string;
  /** How long to wait before asking for the sizes again (tests make it short). */
  pollMs?: SizePoll;
  /** The folders left out so far, absolute. */
  initial: readonly string[];
  onSave(paths: string[]): Promise<void>;
  onClose(): void;
}) {
  const texts = t.excludeFolders;
  const { root } = props;
  const failureText = useFailureText();
  const countId = useId();
  /** Everything ticked, also what lies in another folder ticked; the list and the answer hold the outer ones. */
  const [chosen, setChosen] = useState<string[]>(() => [...props.initial]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** False once the dialog is gone: a late answer then changes nothing here. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** The same object from render to render, or the picker loads its folders anew. */
  const source = useMemo<FolderSource>(
    () => ({
      // 'data', not 'shares': a container's folder may lie on a pool (/mnt/<pool>/appdata/…), outside /mnt/user.
      browse: (path) => browse('data', path ?? root),
      makeFolder: () => Promise.reject(new Error('no new folder here')),
    }),
    [root],
  );

  const shown = outermost(chosen);
  const sizes = useFolderSizes(props.itemId, root, props.pollMs ?? DEFAULT_SIZE_POLL);
  const known = shown.map((path) => sizes.sizeOf(path));
  /** The sum of what is left out, told only when the size of every folder chosen is known. */
  const total = shown.length > 0 && known.every((size) => size !== undefined) ? known.reduce<number>((sum, size) => sum + (size ?? 0), 0) : null;
  const sizesLine = sizesText(sizes.current);

  /** The biggest folder first; folders without a size after them, by name; the server's order while a level has no sizes. */
  function compare(a: { name: string; path: string }, b: { name: string; path: string }): number {
    if (sizes.levelOf(a.path) === undefined) return 0;
    const sa = sizes.sizeOf(a.path);
    const sb = sizes.sizeOf(b.path);
    if (sa !== undefined && sb !== undefined) return sb - sa;
    if (sa !== undefined) return -1;
    if (sb !== undefined) return 1;
    return a.name.localeCompare(b.name);
  }

  function detail(entry: { path: string }): string | undefined {
    const size = sizes.sizeOf(entry.path);
    return size === undefined ? undefined : formatBytes(size);
  }

  function toggle(path: string, on: boolean): void {
    if (busy) return;
    setError(null);
    setChosen((before) => (on ? (before.includes(path) ? before : [...before, path]) : before.filter((one) => one !== path)));
  }

  /** Puts a folder back, with every folder chosen inside it. */
  function putBack(path: string): void {
    if (busy) return;
    setError(null);
    setChosen((before) => before.filter((one) => one !== path && outermost([path, one]).includes(one)));
  }

  async function save(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await props.onSave(shown);
    } catch (caught) {
      if (!alive.current) return;
      setError(failureText(caught));
      setBusy(false);
      return;
    }
    if (alive.current) props.onClose();
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => !busy && props.onClose()}>
            {t.common.cancel}
          </button>
          <button type="button" className="sb-btn sb-btn-main" disabled={busy} onClick={() => void save()}>
            {texts.apply}
          </button>
        </>
      }
    >
      <p className="ov-path">
        <FolderPath path={root} />
      </p>
      <p className="ov-dialog-text">{texts.text}</p>
      <p className="ov-dialog-text ov-muted">{texts.textSmall}</p>
      {/* Where the sizes stand; read out when it changes. The choice works whatever it says. */}
      <div aria-live="polite">
        {sizesLine !== null && <p className="ov-hint">{sizesLine}</p>}
      </div>
      <FolderPicker
        root="shares"
        value={null}
        onChange={(path) => toggle(path, true)}
        onLevel={(path) => sizes.setLevel(path ?? root)}
        detail={detail}
        compare={compare}
        focusOnStart
        source={source}
        rootLabel={lastPart(root)}
        takeLabel={t.folderPicker.takeLeaveOut}
        multi={{ chosen, taken: [], onToggle: (entry, on) => toggle(entry.path, on) }}
      />
      <section className="ov-step-part ov-chosen-part" aria-labelledby={countId}>
        {/* The count is read out when it changes. */}
        <div aria-live="polite">
          <p className="ov-dialog-text" id={countId}>
            {total === null ? texts.count(shown.length) : texts.countWithSize(shown.length, formatBytes(total))}
          </p>
        </div>
        {shown.length > 0 && (
          <ul className="ov-chosen-list">
            {shown.map((path) => (
              <li key={path}>
                <div className="ov-chosen">
                  <span className="ov-chosen-path">{shownPath(root, path)}</span>
                  <span className="ov-chosen-actions">
                    <button
                      type="button"
                      className="ov-change"
                      aria-label={texts.backUpAgain(shownPath(root, path))}
                      onClick={() => putBack(path)}
                    >
                      {texts.backUpAgainShort}
                    </button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
