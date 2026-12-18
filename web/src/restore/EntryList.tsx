import type { EntryView } from '@api';
import { useEffect, useId, useRef } from 'react';
import { formatBytes, formatDate } from '../format.ts';
import { useRestoreHost } from './host.tsx';
import { pickable, type Picked } from './selection.ts';
import '../styles/dialog.css';
import '../styles/restore.css';

/** The path of an entry of the folder `path` ('/' or '/Verträge'). */
export function childPath(path: string, name: string): string {
  return path === '/' ? `/${name}` : `${path}/${name}`;
}

/** The folder a path lies in ('/a/b' → '/a', '/a' → '/'). */
function parentOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

/**
 * „Alles auswählen" of the entries loaded. While more of the folder can be loaded and all loaded ones are ticked it is
 * mixed (not everything is), and the line beside it says how many of how many are ticked.
 */
function SelectAll(props: { checked: boolean; mixed: boolean; count: string | null; onChange(next: boolean): void }) {
  const { texts } = useRestoreHost();
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = props.mixed;
  }, [props.mixed]);
  return (
    <div className="rs-select-all">
      <label className="cb">
        <input
          ref={ref}
          type="checkbox"
          className="cb-input"
          checked={props.checked && !props.mixed}
          aria-checked={props.mixed ? 'mixed' : undefined}
          onChange={() => props.onChange(!props.checked)}
        />
        <span className="cb-label">{texts.selectAll}</span>
      </label>
      {props.count !== null && <span className="rs-size">{props.count}</span>}
    </div>
  );
}

/** What stands behind the name: „Ordner", „Verknüpfung", or the size of a file, and when it changed. */
export function EntryFacts(props: { type: EntryView['type']; size: number | null; mtime: string | null }) {
  const { texts } = useRestoreHost();
  const kind = props.type === 'dir' ? texts.folder : props.type === 'link' ? texts.link : props.size === null ? '' : formatBytes(props.size);
  return (
    <>
      <span className="rs-size">{kind}</span>
      <span className="rs-when">{props.mtime === null ? '' : texts.changed(formatDate(props.mtime))}</span>
    </>
  );
}

/**
 * One folder of a state: the trail from the folder of the app down to it, „Alles auswählen", and its entries, each with
 * a tick box; a folder opens with its name. An entry whose name the server takes in no path of its own (a control
 * character) has no tick box and says why. Below, „Weitere 500 zeigen" while there are more.
 */
export function EntryList(props: {
  itemName: string;
  path: string;
  entries: EntryView[];
  /** All entries of the folder, also those not loaded. */
  total: number;
  truncated: boolean;
  picked: Picked[];
  onToggle(entry: Picked): void;
  /** Ticks every entry that can be ticked (true) or unticks them. */
  onSelectAll(entries: Picked[], next: boolean): void;
  onOpen(path: string): void;
  more: { offered: boolean; loading: boolean; onMore(): void };
}): React.JSX.Element {
  const { texts } = useRestoreHost();
  const id = useId();
  const parts = props.path === '/' ? [] : props.path.slice(1).split('/');
  const tickable = props.entries
    .filter((entry) => pickable(entry.name))
    .map((entry) => ({ path: childPath(props.path, entry.name), type: entry.type }));
  const isPicked = (path: string) => props.picked.some((one) => one.path === path);
  const all = tickable.length > 0 && tickable.every((entry) => isPicked(entry.path));
  const inFolder = props.picked.filter((one) => parentOf(one.path) === props.path).length;
  const mixed = all && props.more.offered;

  return (
    <div>
      <ol className="rs-trail">
        {[props.itemName, ...parts].map((name, index, names) => {
          const target = index === 0 ? '/' : `/${parts.slice(0, index).join('/')}`;
          return (
            <li key={index} className="rs-trail-item">
              {index > 0 && (
                <span className="rs-trail-sep" aria-hidden="true">
                  {'\u203a'}
                </span>
              )}
              {index === names.length - 1 ? (
                <span className="rs-here" aria-current="location">
                  {name}
                </span>
              ) : (
                <button type="button" className="rs-crumb" onClick={() => props.onOpen(target)}>
                  {name}
                </button>
              )}
            </li>
          );
        })}
      </ol>
      {props.truncated && <p className="rs-note">{texts.tooMany}</p>}
      <div className="rs-box">
        {tickable.length > 0 && (
          <div className="rs-head">
            <SelectAll
              checked={all}
              mixed={mixed}
              count={props.more.offered && inFolder > 0 ? texts.pickedOf(inFolder, props.total) : null}
              onChange={(next) => props.onSelectAll(tickable, next)}
            />
          </div>
        )}
        <ul className="it-list rs-list">
          {props.entries.map((entry) => {
            const path = childPath(props.path, entry.name);
            const can = pickable(entry.name);
            const whyId = `${id}-${path}`;
            return (
              <li key={entry.name} className="rs-entry">
                {can ? (
                  <input
                    type="checkbox"
                    className="cb-input"
                    aria-label={entry.name}
                    checked={isPicked(path)}
                    onChange={() => props.onToggle({ path, type: entry.type })}
                  />
                ) : (
                  <span aria-hidden="true" />
                )}
                {entry.type === 'dir' && can ? (
                  <button type="button" className="rs-open rs-name" onClick={() => props.onOpen(path)}>
                    {entry.name}
                  </button>
                ) : (
                  <span className="rs-name" aria-describedby={can ? undefined : whyId}>
                    {entry.name}
                  </span>
                )}
                <EntryFacts type={entry.type} size={entry.size} mtime={entry.mtime} />
                {!can && (
                  <p className="rs-why" id={whyId}>
                    {texts.unpickable}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      {props.more.offered && (
        // Locked while it loads, yet focusable, so the focus stays on it.
        <p className="rs-more">
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={props.more.loading ? true : undefined}
            onClick={() => {
              if (!props.more.loading) props.more.onMore();
            }}
          >
            {texts.more}
          </button>
        </p>
      )}
    </div>
  );
}
