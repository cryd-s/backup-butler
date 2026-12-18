import type { AreaKind, BulkChange, BulkPlan, BulkRequest, Overview } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiFailure, getOverview } from '../api.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import { BulkConfirm } from './BulkConfirm.tsx';
import { Checkbox } from './Checkbox.tsx';
import { Dialog } from './Dialog.tsx';
import { bulkDoneText, bulkEntriesOf, bulkFailureText, kindWord, namesOf, sendBulk, withNames } from './bulk.ts';
import type { BulkEntry } from './bulk.ts';
import { reloadOverview } from './overviewParts.tsx';
// The quiet and main buttons (setup-backup.css) and the choices and fields of a dialog (overview.css).
import '../styles/setup-backup.css';
import '../styles/overview.css';

const KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/** The entries this window offers by kind (Design 8.3, E9-16): every folder, but of containers and VMs only those that are switched on. */
function groupsOf(overview: Overview): { kind: AreaKind; entries: BulkEntry[] }[] {
  return KINDS.flatMap((kind) => {
    const area = overview.areas.find((candidate) => candidate.kind === kind);
    if (area === undefined) return [];
    const entries = bulkEntriesOf(kind, area.items).filter((entry) => kind === 'folders' || entry.enabled);
    return entries.length === 0 ? [] : [{ kind, entries }];
  });
}

/** Whether the window has anything to show: a folder, or a container or VM that is switched on. */
export function hasEntriesToOffer(overview: Overview): boolean {
  return groupsOf(overview).length > 0;
}

const tickKey =(kind: AreaKind, key: string): string => `${kind}\u0000${key}`;

/** The box of a group: ticked, empty, or mixed when only some of its entries are ticked. */
function GroupBox(props: { id: string; label: string; ticked: number; of: number; onChange(on: boolean): void }) {
  const ref = useRef<HTMLInputElement>(null);
  const all = props.ticked === props.of;
  const mixed = props.ticked > 0 && !all;
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = mixed;
  }, [mixed]);
  return (
    <label className="cb">
      <input
        ref={ref}
        type="checkbox"
        className="cb-input"
        checked={all}
        aria-checked={mixed ? 'mixed' : all}
        onChange={() => props.onChange(!all)}
      />
      <span className="cb-text">
        <span className="cb-label" id={props.id}>
          {props.label}
        </span>
      </span>
    </label>
  );
}

function Entries(props: {
  target: { id: string; name: string };
  groups: { kind: AreaKind; entries: BulkEntry[] }[];
  onClose(): void;
}) {
  const { target, groups } = props;
  const texts = t.targetEntries;
  const client = useQueryClient();
  const { refresh } = useSession();
  const prefix = useId();
  /** What is ticked now; the entries that tick this target to begin with. */
  const [ticked, setTicked] = useState<ReadonlySet<string>>(
    () => new Set(groups.flatMap((group) => group.entries.filter((entry) => entry.targetIds.includes(target.id)).map((entry) => tickKey(group.kind, entry.key)))),
  );
  /** The groups whose entries are shown one by one. */
  const [shown, setShown] = useState<ReadonlySet<AreaKind>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ request: BulkRequest; plan: BulkPlan; names: ReadonlyMap<string, string> } | null>(null);
  /** The sentence of the outcome; with it the window has done its work. */
  const [outcome, setOutcome] = useState<string | null>(null);

  function setMany(kind: AreaKind, entries: BulkEntry[], on: boolean): void {
    setError(null);
    setTicked((previous) => {
      const next = new Set(previous);
      for (const entry of entries) {
        if (on) next.add(tickKey(kind, entry.key));
        else next.delete(tickKey(kind, entry.key));
      }
      return next;
    });
  }

  /** Per entry whose tick changed: take this target in or away; nothing else, nothing is switched on (E9-16). */
  function changes(): BulkChange[] {
    return groups.flatMap((group) =>
      group.entries.flatMap((entry): BulkChange[] => {
        const had = entry.targetIds.includes(target.id);
        const has = ticked.has(tickKey(group.kind, entry.key));
        if (had === has) return [];
        return [{ entry: entry.ref, ...(has ? { addTargetIds: [target.id] } : { removeTargetIds: [target.id] }) }];
      }),
    );
  }

  function finished(text: string): void {
    setAsking(null);
    setOutcome(text);
    reloadOverview(client);
    void client.invalidateQueries({ queryKey: ['targets'] });
  }

  async function apply(): Promise<void> {
    if (busy) return;
    setError(null);
    const request: BulkRequest = { changes: changes() };
    if (request.changes.length === 0) {
      setOutcome(t.bulk.nothing);
      return;
    }
    const names = namesOf(groups.flatMap((group) => group.entries));
    setBusy(true);
    try {
      const answer = await sendBulk(request);
      if (answer.kind === 'ask') setAsking({ request, plan: answer.plan, names });
      else finished(bulkDoneText(withNames(answer.response, names)));
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      setError(bulkFailureText(failure).text);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog
        title={texts.title(target.name)}
        open
        onClose={() => {
          if (!busy) props.onClose();
        }}
        footer={
          outcome !== null ? (
            <button type="button" className="sb-btn sb-btn-main" onClick={props.onClose}>
              {t.bulk.done}
            </button>
          ) : (
            <>
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
                {texts.later}
              </button>
              {/* Locked while it sends, yet focusable, so focus stays on it. */}
              <button type="button" className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined} onClick={() => void apply()}>
                {t.bulk.apply}
              </button>
            </>
          )
        }
      >
        {outcome !== null ? (
          <p className="ov-dialog-text" role="status">
            {outcome}
          </p>
        ) : (
          <>
            <p className="ov-dialog-text">{texts.intro}</p>
            {groups.map((group) => {
              const open = shown.has(group.kind);
              const labelId = `${prefix}-${group.kind}`;
              const listId = `${prefix}-${group.kind}-list`;
              const buttonId = `${prefix}-${group.kind}-button`;
              const count = group.entries.filter((entry) => ticked.has(tickKey(group.kind, entry.key))).length;
              return (
                <section key={group.kind} className="te-group">
                  <div className="te-head">
                    <GroupBox
                      id={labelId}
                      label={texts.all(kindWord(group.kind), group.entries.length)}
                      ticked={count}
                      of={group.entries.length}
                      onChange={(on) => setMany(group.kind, group.entries, on)}
                    />
                    <button
                      type="button"
                      id={buttonId}
                      className="sb-btn sb-btn-text te-single"
                      aria-expanded={open}
                      aria-controls={open ? listId : undefined}
                      aria-labelledby={`${buttonId} ${labelId}`}
                      onClick={() =>
                        setShown((previous) => {
                          const next = new Set(previous);
                          if (next.has(group.kind)) next.delete(group.kind);
                          else next.add(group.kind);
                          return next;
                        })
                      }
                    >
                      {texts.single} <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                    </button>
                  </div>
                  {open && (
                    <ul className="te-entries" id={listId}>
                      {group.entries.map((entry) => (
                        <li key={entry.key}>
                          <Checkbox
                            checked={ticked.has(tickKey(group.kind, entry.key))}
                            onChange={(on) => setMany(group.kind, [entry], on)}
                            label={entry.enabled ? entry.name : texts.off(entry.name)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
            <p className="ov-hint">{texts.offNote}</p>
            {error !== null && (
              <p className="ov-error ov-error-below" role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </Dialog>
      {asking !== null && (
        <BulkConfirm
          title={texts.title(target.name)}
          confirmLabel={t.bulk.apply}
          request={asking.request}
          plan={asking.plan}
          names={asking.names}
          onDone={(response) => finished(bulkDoneText(response))}
          onOutdated={(text) => {
            setAsking(null);
            setError(text);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

/**
 * „Was soll nach <Ziel>?“ (Design 8.3): the folders, containers and VMs as groups with one box each, mixed when only some
 * are ticked, and the entries one by one behind „einzeln“. What already goes to the target is ticked. „Übernehmen“ takes the
 * target in or away for each entry that changed, in one order, and switches nothing on (E9-16): the containers and VMs that
 * are off do not stand here. „Später“ closes without a change. `overview` is the one just loaded (after „Ziel anlegen“);
 * without it the window asks for the overview itself. Mounted only while open.
 */
export function TargetEntriesDialog(props: { target: { id: string; name: string }; overview?: Overview; onClose(): void }) {
  const query = useQuery({ queryKey: ['overview'], queryFn: getOverview, enabled: props.overview === undefined, refetchOnWindowFocus: false, staleTime: 0 });
  // The cache may hold an overview from before the target came: the ticks begin from one loaded after this window opened.
  const overview = props.overview ?? (query.isFetchedAfterMount ? query.data : undefined);
  if (overview === undefined) {
    return (
      <Dialog
        title={t.targetEntries.title(props.target.name)}
        open
        onClose={props.onClose}
        footer={
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.targetEntries.later}
          </button>
        }
      >
        {query.isError ? (
          <div className="ov-line" role="alert">
            <p className="ov-error">
              {errorText(query.error instanceof ApiFailure ? query.error.code : 'unknown', query.error instanceof ApiFailure ? query.error.retryAfterSeconds : undefined)}
            </p>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
              {t.common.retry}
            </button>
          </div>
        ) : (
          <p className="ov-dialog-text ov-muted">{t.common.loading}</p>
        )}
      </Dialog>
    );
  }
  return <Entries target={props.target} groups={groupsOf(overview)} onClose={props.onClose} />;
}
