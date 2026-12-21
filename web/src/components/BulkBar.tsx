import type { AreaKind, BulkPlan, BulkRequest, BulkResponse } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiFailure } from '../api.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { BulkConfirm } from './BulkConfirm.tsx';
import { BulkRemoveDialog } from './BulkRemoveDialog.tsx';
import { BulkTargetsDialog } from './BulkTargetsDialog.tsx';
import { bulkDoneText, bulkFailureText, namesOf, sendBulk, withNames } from './bulk.ts';
import type { BulkEntry } from './bulk.ts';
import type { ItemProps } from './Item.tsx';
import type { HidingOps } from './hiding.tsx';
import { reloadOverview } from './overviewParts.tsx';
// The quiet button (setup-backup.css), the bar and the ticks (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';

/** What an area holds of the selection: whether it is on, and the keys picked (only those it still lists count). */
export interface BulkSelection {
  selecting: boolean;
  setSelecting(next: boolean): void;
  /** The entries picked, as the area lists them now: a key that has left the list no longer counts. */
  picked: BulkEntry[];
  isPicked(key: string): boolean;
  toggle(key: string, on: boolean): void;
  setAll(on: boolean): void;
}

/**
 * The selection of one area. It lives in the area, which the reload of the overview does not draw anew, so it survives
 * the reload; it is held by key (id of a folder, name of a container, UUID of a VM), never by position.
 */
export function useBulkSelection(entries: BulkEntry[]): BulkSelection {
  const [selecting, setSelecting] = useState(false);
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  const picked = useMemo(() => entries.filter((entry) => keys.has(entry.key)), [entries, keys]);
  return {
    selecting,
    setSelecting(next) {
      setSelecting(next);
      if (!next) setKeys(new Set());
    },
    picked,
    isPicked: (key) => keys.has(key),
    toggle(key, on) {
      setKeys((previous) => {
        const next = new Set(previous);
        if (on) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    setAll(on) {
      setKeys(on ? new Set(entries.map((entry) => entry.key)) : new Set());
    },
  };
}

/**
 * What an entry of the list gets for the selection (Design 8.1): nothing outside the selection; inside it the tick „<Name>
 * auswählen“ (it stands inside the entry's own list item, see `Item`), or `'gap'` for an entry that cannot be picked
 * („diese App“, „Nicht mehr vorhanden“, a VM made only for a while), which keeps the room of the tick free.
 */
export function pickOf(selection: BulkSelection, entry: BulkEntry | null): ItemProps['pick'] {
  if (!selection.selecting) return undefined;
  if (entry === null) return 'gap';
  return { name: entry.name, checked: selection.isPicked(entry.key), onChange: (on) => selection.toggle(entry.key, on) };
}

/**
 * Above the list of an area: „Mehrere auswählen“; then „Alle auswählen“, the count, „Einschalten“, „Ausschalten“,
 * „Ziele …“ and „Fertig“. Switching on and off send at once; the one question of the server (BulkConfirm) comes before
 * anything is stopped or shut down, and „Abbrechen“ there changes nothing. The sentence of the outcome stands above the
 * list (`role="status"`). Without an entry to pick there is nothing.
 */
export function BulkBar(props: {
  kind: AreaKind;
  entries: BulkEntry[];
  selection: BulkSelection;
  /** Docker and VMs only (21.12.2026): with it the bar offers „Ausgeschaltete ausblenden“ and „Ausblenden“. */
  hiding?: HidingOps;
  /**
   * Folders only (21.12.2026): with it the bar offers „Entfernen …“ (BulkRemoveDialog); each entry removed is told by its
   * key, and leaves the selection.
   */
  onRemoved?(key: string): void;
}) {
  const { kind, entries, selection, hiding } = props;
  const texts = t.bulk;
  const client = useQueryClient();
  const { refresh } = useSession();
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{
    title: string;
    confirmLabel: string;
    request: BulkRequest;
    plan: BulkPlan;
    names: ReadonlyMap<string, string>;
  } | null>(null);
  const [choosing, setChoosing] = useState(false);
  /** „Entfernen …“ is asking (folders only). */
  const [removing, setRemoving] = useState(false);
  const onRemoved = kind === 'folders' ? props.onRemoved : undefined;
  const allRef = useRef<HTMLInputElement>(null);
  const picked = selection.picked;
  // What the dialogs of „Ziele …“ show when the list has run empty meanwhile: the entries as they were picked.
  const lastPicked = useRef(picked);
  if (picked.length > 0) lastPicked.current = picked;
  const dialogEntries = picked.length > 0 ? picked : lastPicked.current;
  const all = entries.length > 0 && picked.length === entries.length;
  const some = picked.length > 0 && !all;
  const none = picked.length === 0;

  useEffect(() => {
    if (allRef.current !== null) allRef.current.indeterminate = some;
  }, [some]);

  // The list ran empty (no access to Docker, entries gone): an open question, an open window and the sentence of the
  // result stay; only the buttons of the bar go.
  const empty = entries.length === 0;
  if (empty && status === null && error === null && asking === null && !choosing && !removing) return null;

  function reload(): void {
    reloadOverview(client);
    void client.invalidateQueries({ queryKey: ['targets'] });
  }

  function done(response: BulkResponse): void {
    setAsking(null);
    setChoosing(false);
    setStatus(bulkDoneText(response));
    reload();
  }

  async function run(enabled: boolean): Promise<void> {
    if (busy || none) return;
    setError(null);
    setStatus(null);
    setBusy(true);
    const request: BulkRequest = { changes: picked.map((entry) => ({ entry: entry.ref, enabled })) };
    const names = namesOf(picked);
    try {
      const outcome = await sendBulk(request);
      if (outcome.kind === 'ask') {
        const what = texts.count(picked.length, kind);
        setAsking({ title: enabled ? texts.onTitle(what) : what, confirmLabel: enabled ? texts.on : texts.off, request, plan: outcome.plan, names });
      } else {
        done(withNames(outcome.response, names));
      }
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      setError(bulkFailureText(failure).text);
    } finally {
      setBusy(false);
    }
  }

  /**
   * Ausblenden (Docker, VMs): `all` hides every switched-off entry of the list, `picked` those of the selection that are
   * switched off; the switched-on ones of a selection stay, and the sentence says so.
   */
  async function hide(scope: 'all' | 'picked'): Promise<void> {
    if (busy || hiding === undefined || (scope === 'picked' && none)) return;
    setError(null);
    setStatus(null);
    const off = picked.filter((entry) => !entry.enabled);
    const stayed = scope === 'picked' ? picked.length - off.length : 0;
    if (scope === 'picked' && off.length === 0) {
      setStatus(t.hiding.onlyOff);
      return;
    }
    setBusy(true);
    try {
      const outcome = scope === 'all' ? await hiding.hideAll() : await hiding.hide(off.map((entry) => entry.key));
      if (outcome.done > 0) {
        setStatus([t.hiding.done(texts.count(outcome.done, kind)), stayed > 0 ? t.hiding.stayed(stayed) : ''].filter((part) => part !== '').join(' '));
      }
      if (outcome.failure !== null) {
        const failure = outcome.failure instanceof ApiFailure ? outcome.failure : new ApiFailure(0, 'unknown');
        if (failure.code === 'not_logged_in') void refresh();
        setError(bulkFailureText(failure).text);
      }
      reload();
    } finally {
      setBusy(false);
    }
  }

  /** Locked while nothing is picked or it sends, yet focusable (aria-disabled). */
  const locked = none || busy ? true : undefined;

  return (
    <div className="bulk-bar">
      <p className="bulk-status" role="status">
        {status}
      </p>
      {empty ? null : !selection.selecting ? (
        <div className="bulk-idle">
          <button
            type="button"
            className="sb-btn sb-btn-quiet bulk-start"
            onClick={() => {
              setStatus(null);
              setError(null);
              selection.setSelecting(true);
            }}
          >
            <svg className="bulk-start-sign" viewBox="0 0 16 16" width="1em" height="1em" aria-hidden="true" focusable="false">
              <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path d="M4.6 8.2l2.3 2.3 4.5-4.7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {texts.select}
          </button>
          {hiding !== undefined && hiding.offCount > 0 && (
            <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined} onClick={() => void hide('all')}>
              {t.hiding.hideOff}
            </button>
          )}
        </div>
      ) : (
        <div className="bulk-controls">
          <div className="bulk-line">
            <label className="bulk-all">
              <input
                ref={allRef}
                type="checkbox"
                className="bulk-box-all"
                checked={all}
                onChange={() => selection.setAll(!all)}
              />
              <span>{texts.selectAll}</span>
            </label>
            <span className="bulk-count" aria-live="polite">
              {texts.selected(picked.length)}
            </span>
          </div>
          <div className="bulk-actions">
            <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked} onClick={() => void run(true)}>
              {texts.on}
            </button>
            <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked} onClick={() => void run(false)}>
              {texts.off}
            </button>
            <button
              type="button"
              className="sb-btn sb-btn-quiet"
              aria-disabled={locked}
              onClick={() => {
                if (busy || none) return;
                setError(null);
                setStatus(null);
                setChoosing(true);
              }}
            >
              {texts.targets}
            </button>
            {hiding !== undefined && (
              <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={locked} onClick={() => void hide('picked')}>
                {t.hiding.hideSelected}
              </button>
            )}
            {onRemoved !== undefined && (
              <button
                type="button"
                className="sb-btn sb-btn-quiet"
                aria-disabled={locked}
                onClick={() => {
                  if (busy || none) return;
                  setError(null);
                  setStatus(null);
                  setRemoving(true);
                }}
              >
                {texts.removeFolders.button}
              </button>
            )}
            <button
              type="button"
              className="sb-btn sb-btn-quiet bulk-finish"
              onClick={() => {
                setStatus(null);
                setError(null);
                selection.setSelecting(false);
              }}
            >
              {texts.done}
            </button>
          </div>
        </div>
      )}
      {error !== null && (
        <p className="ov-error" role="alert">
          {error}
        </p>
      )}
      {choosing && (
        <BulkTargetsDialog
          kind={kind}
          what={texts.count(dialogEntries.length, kind)}
          entries={dialogEntries}
          onDone={done}
          onClose={() => setChoosing(false)}
        />
      )}
      {removing && onRemoved !== undefined && (
        <BulkRemoveDialog
          entries={picked}
          onRemoved={(key) => {
            selection.toggle(key, false);
            onRemoved(key);
          }}
          onDone={(count) => {
            setRemoving(false);
            setStatus(texts.removeFolders.done(count));
          }}
          onClose={() => setRemoving(false)}
        />
      )}
      {asking !== null && (
        <BulkConfirm
          title={asking.title}
          confirmLabel={asking.confirmLabel}
          request={asking.request}
          plan={asking.plan}
          names={asking.names}
          onDone={done}
          onOutdated={(text) => {
            setAsking(null);
            setError(text);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </div>
  );
}
