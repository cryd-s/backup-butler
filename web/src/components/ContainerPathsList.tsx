import type { ContainerPath, OverviewItem } from '@api';
import { useState } from 'react';
import { patchContainer } from '../api.ts';
import { t } from '../strings.ts';
import { Checkbox } from './Checkbox.tsx';
import { ExcludeFoldersDialog } from './ExcludeFoldersDialog.tsx';
import { relativeTo } from './excludePaths.ts';
import { useFailureText } from './overviewParts.tsx';
import '../styles/docker.css';
import '../styles/overview.css';

/** The states of a path that is wanted yet cannot be read: the owner can take its tick away. */
const UNTICKABLE: readonly ContainerPath['status'][] = ['missing', 'link', 'marked'];

/** What stands behind a path: why it is not backed up, or that a target in it is left out. */
function hintOf(path: ContainerPath): string | undefined {
  if (path.status !== 'readable') return t.docker.paths.status[path.status];
  return path.ticked && path.hasTargetInside ? t.docker.paths.targetInside : undefined;
}

/** The paths left out, each with the path of the container it lies in (the first that holds it), or none. */
function sortedBySource(paths: readonly ContainerPath[], excluded: readonly string[]): { by: Map<string, string[]>; orphans: string[] } {
  const by = new Map<string, string[]>();
  const orphans: string[] = [];
  for (const one of excluded) {
    const home = paths.find((path) => relativeTo(path.source, one) !== null);
    if (home === undefined) orphans.push(one);
    else by.set(home.source, [...(by.get(home.source) ?? []), one]);
  }
  return { by, orphans };
}

/** One folder left out: its path (behind the source, or whole) and the button that puts it back. */
function LeftOutRow(props: { shown: string; disabled: boolean; onBack(): void }) {
  return (
    <li>
      <div className="ov-chosen">
        <span className="ov-chosen-path">{props.shown}</span>
        <span className="ov-chosen-actions">
          <button
            type="button"
            className="ov-change"
            aria-label={t.excludeFolders.backUpAgain(props.shown)}
            disabled={props.disabled}
            onClick={props.onBack}
          >
            {t.excludeFolders.backUpAgainShort}
          </button>
        </span>
      </div>
    </li>
  );
}

/**
 * What of a container is backed up: each path it mounts, with a tick. Only a path the app can read can be ticked; any other
 * stands with its reason and a locked tick. A tick sends the change at once, by the container's name; the answer goes to
 * `onChanged`. While it is sent the ticks are locked and show the value asked for.
 *
 * Under a path the app can read: „Ordner auslassen …“ and the folders left out in it (`excluded`, absolute, as stored).
 * The whole list goes to the server at once; what lies in no path of the container any more stands at the end.
 */
export function ContainerPathsList(props: {
  name: string;
  /** The id of the entry (the sizes of its folders come by it). */
  itemId: string;
  paths: ContainerPath[];
  excluded: string[];
  onChanged(item: OverviewItem): void;
}) {
  const texts = t.excludeFolders;
  const failureText = useFailureText();
  /** The path and the value asked for while it is sent. */
  const [sending, setSending] = useState<{ source: string; ticked: boolean } | null>(null);
  /** The list of folders left out is sent. */
  const [saving, setSaving] = useState(false);
  /** The path whose dialog „Ordner auslassen“ is open. */
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = sending !== null || saving;
  const { by, orphans } = sortedBySource(props.paths, props.excluded);

  async function tick(source: string, ticked: boolean): Promise<void> {
    if (busy) return;
    setError(null);
    setSending({ source, ticked });
    try {
      props.onChanged(await patchContainer(props.name, { path: { source, ticked } }));
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setSending(null);
    }
  }

  /** Sends the whole list; a refusal is thrown to the caller. */
  async function send(excluded: string[]): Promise<void> {
    setSaving(true);
    try {
      props.onChanged(await patchContainer(props.name, { excluded }));
    } finally {
      setSaving(false);
    }
  }

  async function putBack(path: string): Promise<void> {
    if (busy) return;
    setError(null);
    try {
      await send(props.excluded.filter((one) => one !== path));
    } catch (caught) {
      setError(failureText(caught));
    }
  }

  /** The dialog's choice replaces what was left out in its path; the rest of the list stays as it is. */
  async function replaceIn(source: string, chosen: string[]): Promise<void> {
    const mine = by.get(source) ?? [];
    await send([...props.excluded.filter((one) => !mine.includes(one)), ...chosen]);
  }

  const editingPath = editing === null ? undefined : props.paths.find((path) => path.source === editing);

  return (
    <div className="dk-paths">
      <h4 className="dk-heading">{t.docker.paths.heading}</h4>
      {props.paths.length === 0 ? null : (
        <ul className="ov-subfolders">
          {props.paths.map((path) => {
            const shown = sending?.source === path.source ? sending.ticked : path.ticked;
            const hint = hintOf({ ...path, ticked: shown });
            const left = by.get(path.source) ?? [];
            return (
              <li key={path.source}>
                <Checkbox
                  checked={shown}
                  onChange={(next) => void tick(path.source, next)}
                  label={path.source}
                  {...(hint === undefined ? {} : { hint })}
                  // A ticked path that is missing, a link or in a marked place can be unticked (ED18, I3); every other path that is not readable stays locked.
                  disabled={(path.status !== 'readable' && !(shown && UNTICKABLE.includes(path.status))) || busy}
                />
                {path.status === 'readable' && (
                  <button
                    type="button"
                    className="sb-btn sb-btn-quiet dk-leave-out"
                    // The same words under each path: the path says which.
                    aria-label={`${texts.open} ${path.source}`}
                    disabled={busy}
                    onClick={() => setEditing(path.source)}
                  >
                    {texts.open}
                  </button>
                )}
                {left.length > 0 && (
                  <>
                    <p className="ov-muted dk-left-out">{texts.leftOut}</p>
                    <ul className="ov-chosen-list">
                      {left.map((one) => (
                        <LeftOutRow
                          key={one}
                          shown={relativeTo(path.source, one) ?? one}
                          disabled={busy}
                          onBack={() => void putBack(one)}
                        />
                      ))}
                    </ul>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {orphans.length > 0 && (
        <>
          <p className="ov-muted dk-left-out">{texts.noEffect}</p>
          <ul className="ov-chosen-list">
            {orphans.map((one) => (
              <LeftOutRow key={one} shown={one} disabled={busy} onBack={() => void putBack(one)} />
            ))}
          </ul>
        </>
      )}
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
      {editingPath !== undefined && (
        <ExcludeFoldersDialog
          itemId={props.itemId}
          root={editingPath.source}
          initial={by.get(editingPath.source) ?? []}
          onSave={(chosen) => replaceIn(editingPath.source, chosen)}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
