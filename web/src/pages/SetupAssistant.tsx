import type { AreaKind, BulkChange, BulkPlan, BulkRequest, BulkResponse, OverviewArea, StateResponse, TargetView } from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { finishSetupAssistant, getDefaultSchedule, getOverview, getTargets, patchTarget } from '../api.ts';
import type { ApiFailure, ScheduleInput } from '../api.ts';
import { AddTargetBody } from '../components/AddTargetBody.tsx';
import { BulkConfirm } from '../components/BulkConfirm.tsx';
import { Checkbox } from '../components/Checkbox.tsx';
import { Dialog } from '../components/Dialog.tsx';
import { FieldError } from '../components/FieldError.tsx';
import { ScheduleFields, scheduleErrors, scheduleFromValues, scheduleValuesOf } from '../components/ScheduleFields.tsx';
import type { ScheduleFieldErrors, ScheduleValues } from '../components/ScheduleFields.tsx';
import { bulkDoneText, bulkEntriesOf, bulkFailureText, namesOf, sendBulk, withNames } from '../components/bulk.ts';
import type { BulkEntry } from '../components/bulk.ts';
import { reloadOverview } from '../components/overviewParts.tsx';
import { focusFirstWrongScheduleField } from '../components/scheduleFocus.ts';
import { formatRhythm } from '../format.ts';
import { errorText, t } from '../strings.ts';
import { AddFolderDialog } from './Overview.tsx';
import { ReloadFailed, failureOf, useMoveOn } from './setupParts.tsx';
import type { Refresh } from './setupParts.tsx';
import '../styles/auth.css';
import '../styles/connect.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/settings.css';

// The assistant of the first start (20.12.2026): the three steps after backup password and emergency key. Step 3 makes
// the targets, step 4 says what goes where, step 5 gives each target its schedule. Everything is written through the
// ways the app has anyway (the forms of „Ziel hinzufügen", the folder dialog of the overview, the bulk order with its
// question, the schedule of a target), so every guard of the server holds here as it does there. „Fertig" closes it.

const KINDS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/**
 * What the person set in the steps 4 and 5 and has not sent yet, or sent already: kept above the steps, so „Zurück"
 * and „Weiter" lose nothing. A reload starts afresh from what the server holds.
 */
export interface AssistantDraft {
  /** The ticks made on entries, by kind and key (`pickKey`); an entry not in it stands as it is stored. */
  picked: ReadonlyMap<string, boolean>;
  /** The targets ticked for a kind; a kind not in it stands as the server would tick it. */
  dest: Partial<Record<AreaKind, readonly string[]>>;
  /** The fields of the schedule of a target as typed, by its id; a target not in it shows what it follows. */
  schedules: ReadonlyMap<string, ScheduleValues>;
}

export const emptyDraft: AssistantDraft = { picked: new Map(), dest: {}, schedules: new Map() };

const pickKey = (kind: AreaKind, key: string): string => `${kind}\n${key}`;

/** The words above a list that is loading, or the reason it could not be loaded with „Erneut versuchen". */
function Waiting(props: { failure: ApiFailure | null; onRetry(): void }) {
  if (props.failure === null) return <p className="auth-hint">{t.common.loading}</p>;
  return (
    <div className="st-failure" role="alert">
      <p>{errorText(props.failure.code, props.failure.retryAfterSeconds)}</p>
      <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onRetry}>
        {t.common.retry}
      </button>
    </div>
  );
}

/** A part of a step under its own heading. */
function Part(props: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="ov-step-part" aria-labelledby={id}>
      <h2 className="sa-heading" id={id}>
        {props.title}
      </h2>
      {props.children}
    </section>
  );
}

/**
 * Step 3 „Ziele anlegen": the form of „Ziel hinzufügen" with every kind while there is no target; then the targets made,
 * „Weiteres Ziel hinzufügen" (the same form in a dialog) and „Weiter". The window „Was soll nach …?" of the settings
 * does not come: the next step asks that for all targets at once.
 */
export function TargetsStep(props: { state: StateResponse; refresh: Refresh; onNext(): void }) {
  const texts = t.setupAssistant.targets;
  const client = useQueryClient();
  const has = props.state.firstTargetAdded;
  const query = useQuery({ queryKey: ['targets'], queryFn: getTargets, enabled: has, refetchOnWindowFocus: false });
  const reload = useMoveOn(props.refresh);
  const stuck = reload.failure !== null;
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const headingId = useId();
  /** Before the first target the server is not asked: there is none. One made here stands in the list at once. */
  const targets = query.data ?? (has ? undefined : []);

  function added(target: TargetView): void {
    client.setQueryData<TargetView[]>(['targets'], (old) => [...(old ?? []).filter((other) => other.id !== target.id), target]);
    // The first target changes the state (and, without the assistant, brings the app); a further one only the list.
    if (has) void client.invalidateQueries({ queryKey: ['targets'] });
    else void reload.moveOn();
  }

  if (targets === undefined) {
    return (
      <>
        <Waiting failure={query.isError ? failureOf(query.error) : null} onRetry={() => void query.refetch()} />
        {/* The server holds a target (the state says so): a list that does not load keeps nobody out of the app. */}
        {query.isError && (
          <div className="cn-actions">
            <button type="button" className="sb-btn sb-btn-main" onClick={props.onNext}>
              {t.setupAssistant.next}
            </button>
          </div>
        )}
      </>
    );
  }
  if (targets.length === 0) {
    return (
      <>
        <p className="auth-intro">{texts.intro}</p>
        <AddTargetBody
          targets={[]}
          rhythm={null}
          accessLink={false}
          busy={busy}
          onBusy={setBusy}
          onAdded={added}
          onDone={() => undefined}
        />
      </>
    );
  }
  return (
    <>
      <p className="auth-intro">{texts.intro}</p>
      <section className="ov-step-part" aria-labelledby={headingId}>
        <h2 className="sa-heading" id={headingId}>
          {texts.made}
        </h2>
        <ul className="sa-list">
          {targets.map((target) => (
            <li key={target.id} className="sa-row">
              <span className="sa-name">{target.name}</span>
              <span className="sa-detail">
                {t.settings.targets.addKinds[target.kind]} · {target.place}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <div className="cn-actions">
        <button type="button" className="sb-btn sb-btn-quiet" disabled={stuck} onClick={() => setAdding(true)}>
          {texts.another}
        </button>
        <button type="button" className="sb-btn sb-btn-main" disabled={stuck} onClick={props.onNext}>
          {t.setupAssistant.next}
        </button>
      </div>
      {reload.failure !== null && <ReloadFailed failure={reload.failure} onRetry={() => void reload.moveOn()} />}
      <Dialog
        title={t.settings.targets.add}
        open={adding}
        // While a target is being made the dialog stays: its answer would find no form.
        onClose={() => {
          if (!busy) setAdding(false);
        }}
      >
        <AddTargetBody
          targets={targets}
          rhythm={null}
          accessLink={false}
          busy={busy}
          onBusy={setBusy}
          onAdded={added}
          onDone={() => setAdding(false)}
        />
      </Dialog>
    </>
  );
}

/** The ticks of the targets of a kind, side by side, and the reason when one is needed and none is ticked. */
function SaveIn(props: {
  id: string;
  label: string;
  targets: TargetView[];
  ticked: readonly string[];
  missing: boolean;
  disabled: boolean;
  onChange(ids: string[]): void;
}) {
  const labelId = `${props.id}-label`;
  const errorId = `${props.id}-error`;
  return (
    <div className="sa-save-in" role="group" id={props.id} aria-labelledby={labelId} aria-describedby={props.missing ? errorId : undefined}>
      <p className="ov-step" id={labelId}>
        {props.label}
      </p>
      <div className="ov-save-in">
        {props.targets.map((target) => (
          <Checkbox
            key={target.id}
            label={target.name}
            checked={props.ticked.includes(target.id)}
            disabled={props.disabled}
            onChange={(on) =>
              // In the order of the targets, whatever the order of the ticks.
              props.onChange(props.targets.map((one) => one.id).filter((id) => (id === target.id ? on : props.ticked.includes(id))))
            }
          />
        ))}
      </div>
      <FieldError id={errorId} text={props.missing ? t.overview.folderDialog.atLeastOne : undefined} />
    </div>
  );
}

/**
 * Step 4 „Was wird wohin gesichert?": the folders (known ones and „Ordner hinzufügen"), every container and every VM
 * found, each with a tick, and per kind one tick for each target. „Weiter" sends the difference to what is stored as one
 * bulk order; the server's question about it stands in front as everywhere. Choosing nothing is allowed.
 */
export function EntriesStep(props: { draft: AssistantDraft; onDraft(next: AssistantDraft): void; refresh: Refresh; onBack(): void; onNext(): void }) {
  const texts = t.setupAssistant.entries;
  const { draft } = props;
  const client = useQueryClient();
  const groupId = useId();
  const targetsQuery = useQuery({ queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false });
  const overviewQuery = useQuery({ queryKey: ['overview'], queryFn: getOverview, refetchOnWindowFocus: false });
  const [addingFolder, setAddingFolder] = useState(false);
  /** The kinds that need a target and have none ticked. */
  const [missing, setMissing] = useState<readonly AreaKind[]>([]);
  /** A group of ticks to focus after the next render: the first one that lacks a target. */
  const [focusGroup, setFocusGroup] = useState<{ kind: AreaKind } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the server left as it was; with it „Weiter" goes on without sending the same again. */
  const [left, setLeft] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ request: BulkRequest; plan: BulkPlan; names: ReadonlyMap<string, string> } | null>(null);

  useEffect(() => {
    if (focusGroup !== null) document.getElementById(`${groupId}-${focusGroup.kind}`)?.querySelector('input')?.focus();
  }, [focusGroup, groupId]);

  const targets = targetsQuery.data;
  const overview = overviewQuery.data;
  if (targets === undefined || overview === undefined) {
    const failed = targetsQuery.isError ? targetsQuery.error : overviewQuery.isError ? overviewQuery.error : null;
    return (
      <>
        <Waiting
          failure={failed === null ? null : failureOf(failed)}
          onRetry={() => {
            if (targetsQuery.isError) void targetsQuery.refetch();
            if (overviewQuery.isError) void overviewQuery.refetch();
          }}
        />
        {/* What goes where can be chosen in the overview as well: a list that does not load keeps nobody out of the app. */}
        {failed !== null && (
          <div className="cn-actions">
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onBack}>
              {t.setupAssistant.back}
            </button>
            <button type="button" className="sb-btn sb-btn-main" onClick={props.onNext}>
              {t.setupAssistant.next}
            </button>
          </div>
        )}
      </>
    );
  }

  const areaOf = (kind: AreaKind): OverviewArea | undefined => overview.areas.find((area) => area.kind === kind);
  /** Folders are always offered; containers and VMs only while Docker or the VM service answers. */
  const reachable = (kind: AreaKind): boolean =>
    kind === 'folders' || (kind === 'docker' ? areaOf('docker')?.docker?.access === 'ok' : areaOf('vms')?.vms?.access === 'ok');
  const entriesOf = (kind: AreaKind): BulkEntry[] => (reachable(kind) ? bulkEntriesOf(kind, areaOf(kind)?.items ?? []) : []);
  const wants = (kind: AreaKind, entry: BulkEntry): boolean => draft.picked.get(pickKey(kind, entry.key)) ?? entry.enabled;
  /** The targets ticked for a kind, in the order of the targets: as ticked here, else as its entries hold them, else as the server would tick a new one. */
  const destOf = (kind: AreaKind): string[] => {
    const ids = draft.dest[kind] ?? entriesOf(kind).find((entry) => entry.enabled)?.targetIds ?? areaOf(kind)?.defaultTargetIds ?? [];
    return targets.map((target) => target.id).filter((id) => ids.includes(id));
  };
  const chosen = (kind: AreaKind): boolean => entriesOf(kind).some((entry) => wants(kind, entry));
  const nothing = !KINDS.some(chosen);

  /** Something was ticked: what the last order said is no longer about what stands here. */
  function touched(): void {
    setError(null);
    setLeft(null);
  }

  function pick(kind: AreaKind, entries: BulkEntry[], on: boolean): void {
    touched();
    const picked = new Map(draft.picked);
    for (const entry of entries) picked.set(pickKey(kind, entry.key), on);
    props.onDraft({ ...draft, picked });
  }

  function tickTargets(kind: AreaKind, ids: string[]): void {
    touched();
    if (ids.length > 0) setMissing((before) => before.filter((other) => other !== kind));
    props.onDraft({ ...draft, dest: { ...draft.dest, [kind]: ids } });
  }

  function lacks(kinds: AreaKind[]): void {
    setMissing(kinds);
    setFocusGroup({ kind: kinds[0]! });
  }

  function openFolders(): void {
    // The server takes no folder without a target while targets exist.
    if (destOf('folders').length === 0) lacks(['folders']);
    else setAddingFolder(true);
  }

  /** What differs from what is stored: an entry switched on or off, and for the ones wanted the targets of their kind. */
  function changesOf(): BulkChange[] {
    const changes: BulkChange[] = [];
    for (const kind of KINDS) {
      const ticked = destOf(kind);
      for (const entry of entriesOf(kind)) {
        const want = wants(kind, entry);
        const change: BulkChange = { entry: entry.ref };
        if (want !== entry.enabled) change.enabled = want;
        if (want) {
          const add = ticked.filter((id) => !entry.targetIds.includes(id));
          const remove = entry.targetIds.filter((id) => !ticked.includes(id));
          if (add.length > 0) change.addTargetIds = add;
          if (remove.length > 0) change.removeTargetIds = remove;
        }
        if (change.enabled !== undefined || change.addTargetIds !== undefined || change.removeTargetIds !== undefined) changes.push(change);
      }
    }
    return changes;
  }

  function finished(response: BulkResponse): void {
    setAsking(null);
    reloadOverview(client);
    if (response.skipped.length > 0) setLeft(`${bulkDoneText(response)} ${texts.goOn}`);
    else props.onNext();
  }

  async function next(): Promise<void> {
    if (busy) return;
    if (left !== null) {
      props.onNext();
      return;
    }
    const lacking = KINDS.filter((kind) => chosen(kind) && destOf(kind).length === 0);
    if (lacking.length > 0) {
      lacks(lacking);
      return;
    }
    const changes = changesOf();
    if (changes.length === 0) {
      props.onNext();
      return;
    }
    setError(null);
    setBusy(true);
    const request: BulkRequest = { changes };
    const names = namesOf(KINDS.flatMap(entriesOf));
    try {
      const outcome = await sendBulk(request);
      if (outcome.kind === 'ask') setAsking({ request, plan: outcome.plan, names });
      else finished(withNames(outcome.response, names));
    } catch (caught) {
      const failure = failureOf(caught);
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void props.refresh();
      const said = bulkFailureText(failure);
      setError(said.text);
      // The selection is out of date: show what there is now.
      if (said.closes) reloadOverview(client);
    } finally {
      setBusy(false);
    }
  }

  const folders = areaOf('folders')?.items ?? [];
  const pathOf = (entry: BulkEntry): string | null => folders.find((item) => item.id === entry.key)?.path ?? null;

  /** The entries of a kind as ticks; folders with their path under the name. */
  const ticks = (kind: AreaKind) => (
    <ul className="sa-list">
      {entriesOf(kind).map((entry) => {
        const path = kind === 'folders' ? pathOf(entry) : null;
        return (
          <li key={entry.key}>
            <Checkbox
              label={entry.name}
              {...(path === null ? {} : { hint: path })}
              checked={wants(kind, entry)}
              disabled={busy}
              onChange={(on) => pick(kind, [entry], on)}
            />
          </li>
        );
      })}
    </ul>
  );

  const saveIn = (kind: AreaKind) => (
    <SaveIn
      id={`${groupId}-${kind}`}
      label={texts.saveIn[kind]}
      targets={targets}
      ticked={destOf(kind)}
      missing={missing.includes(kind)}
      disabled={busy}
      onChange={(ids) => tickTargets(kind, ids)}
    />
  );

  /** The part of the containers or of the VMs: one sentence when there is nothing to tick, else the ticks. */
  const found = (kind: 'docker' | 'vms', unreachable: string, none: string, note: string) => {
    if (!reachable(kind)) return <p className="ov-dialog-text ov-muted">{unreachable}</p>;
    const entries = entriesOf(kind);
    if (entries.length === 0) return <p className="ov-dialog-text ov-muted">{none}</p>;
    return (
      <>
        <div className="sa-tools">
          <button type="button" className="sb-btn sb-btn-text" aria-label={texts.allOf[kind]} disabled={busy} onClick={() => pick(kind, entries, true)}>
            {texts.all}
          </button>
          <button type="button" className="sb-btn sb-btn-text" aria-label={texts.noneOf[kind]} disabled={busy} onClick={() => pick(kind, entries, false)}>
            {texts.none}
          </button>
        </div>
        {ticks(kind)}
        <p className="ov-hint">{note}</p>
        {saveIn(kind)}
      </>
    );
  };

  return (
    <>
      <p className="auth-intro">{texts.intro}</p>
      <Part title={t.overview.areas.folders}>
        {entriesOf('folders').length === 0 ? <p className="ov-dialog-text ov-muted">{texts.noFolders}</p> : ticks('folders')}
        <div className="sa-tools">
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={openFolders}>
            {t.overview.addFolder.title}
          </button>
        </div>
        {saveIn('folders')}
      </Part>
      <Part title={t.overview.areas.docker}>{found('docker', texts.dockerUnreachable, texts.noContainers, texts.dockerNote)}</Part>
      <Part title={t.overview.areas.vms}>{found('vms', texts.vmsUnreachable, texts.noVms, texts.vmsNote)}</Part>
      {nothing && <p className="sa-closing">{texts.nothingChosen}</p>}
      {left !== null && (
        <p className="sa-closing" role="status">
          {left}
        </p>
      )}
      {error !== null && (
        <p className="auth-error" role="alert">
          {error}
        </p>
      )}
      <div className="cn-actions">
        <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onBack}>
          {t.setupAssistant.back}
        </button>
        {/* Locked while it sends, yet focusable, so focus stays on it. */}
        <button type="button" className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined} onClick={() => void next()}>
          {t.setupAssistant.next}
        </button>
      </div>
      {addingFolder && (
        <AddFolderDialog
          defaultTargetIds={[]}
          targetIds={destOf('folders')}
          taken={folders.flatMap((item) => item.path ?? [])}
          onClose={() => setAddingFolder(false)}
          onAddedOne={() => {
            touched();
            reloadOverview(client);
          }}
          onAdded={() => setAddingFolder(false)}
        />
      )}
      {asking !== null && (
        <BulkConfirm
          title={texts.title}
          confirmLabel={t.bulk.apply}
          request={asking.request}
          plan={asking.plan}
          names={asking.names}
          onDone={finished}
          onOutdated={(text) => {
            setAsking(null);
            setError(text);
            reloadOverview(client);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

/** A schedule as its fields would send it: what two schedules have in common when they say the same. */
const sent = (values: ScheduleValues): string => JSON.stringify(scheduleFromValues(values));

/**
 * Step 5 „Zeitplan je Ziel": the fields of the schedule once per target, filled with what the target follows (its own
 * schedule, else the overall one). „Fertig" gives a target whose values differ from the overall schedule a schedule of
 * its own; one that says the same follows the overall schedule. How long a target keeps its states is not asked here:
 * one sentence names the numbers and where they are changed. Then the assistant is closed and the app comes.
 */
export function ScheduleStep(props: { draft: AssistantDraft; onDraft(next: AssistantDraft): void; refresh: Refresh; onBack(): void }) {
  const texts = t.setupAssistant.schedule;
  const { draft } = props;
  const prefix = useId();
  const targetsQuery = useQuery({ queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false });
  const overallQuery = useQuery({ queryKey: ['settings', 'schedule'], queryFn: getDefaultSchedule, refetchOnWindowFocus: false });
  const reload = useMoveOn(props.refresh);
  const stuck = reload.failure !== null;
  const [openedAt] = useState(() => new Date());
  /** „Fertig" was pressed: the reasons of wrong fields show from then on. */
  const [checked, setChecked] = useState(false);
  /** The fields of a block with their reasons, as „Fertig" found them: the first wrong one takes the focus after the next render. */
  const [focusWrong, setFocusWrong] = useState<{ idPrefix: string; errors: ScheduleFieldErrors } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What was saved for a target in this step, so a new try after a failure does not send it again. */
  const saved = useRef(new Map<string, string>());

  /** The targets and the overall schedule, once both are known; until then there is nothing to fill in. */
  const loaded = targetsQuery.data !== undefined && overallQuery.data !== undefined ? { targets: targetsQuery.data, base: overallQuery.data.schedule } : null;
  const failed = loaded !== null ? null : targetsQuery.isError ? targetsQuery.error : overallQuery.isError ? overallQuery.error : null;
  const targets = loaded?.targets ?? [];
  const base = loaded?.base ?? null;
  const locked = busy || stuck;
  const valuesOf = (target: TargetView): ScheduleValues => draft.schedules.get(target.id) ?? scheduleValuesOf(target.schedule ?? base);

  useEffect(() => {
    if (focusWrong !== null) focusFirstWrongScheduleField(focusWrong.idPrefix, focusWrong.errors);
  }, [focusWrong]);

  /** What „Fertig" sends for a target: a schedule of its own, null to follow the overall one, undefined when it is so already. */
  function wantedOf(target: TargetView): ScheduleInput | null | undefined {
    const values = valuesOf(target);
    if (sent(values) === sent(scheduleValuesOf(base))) return target.schedule === null ? undefined : null;
    if (target.schedule !== null && sent(values) === sent(scheduleValuesOf(target.schedule))) return undefined;
    return scheduleFromValues(values) as ScheduleInput;
  }

  /**
   * Saves the schedules that differ, closes the assistant and loads the state. While the lists could not be loaded there
   * is nothing to save: then it only closes, and every target goes on following the overall schedule.
   */
  async function finish(): Promise<void> {
    if (locked) return;
    setError(null);
    setChecked(true);
    const wrong = targets.findIndex((target) => Object.keys(scheduleErrors(valuesOf(target))).length > 0);
    if (wrong !== -1) {
      setFocusWrong({ idPrefix: `${prefix}-${wrong}`, errors: scheduleErrors(valuesOf(targets[wrong]!)) });
      return;
    }
    setBusy(true);
    try {
      for (const target of targets) {
        const wanted = wantedOf(target);
        if (wanted === undefined) continue;
        const key = JSON.stringify(wanted);
        if (saved.current.get(target.id) === key) continue;
        try {
          await patchTarget(target.id, { schedule: wanted });
        } catch (caught) {
          const failure = failureOf(caught);
          if (failure.code === 'not_logged_in') void props.refresh();
          const reason = errorText(failure.code, failure.retryAfterSeconds);
          setError(targets.length > 1 ? t.overview.addFolder.failedFor(target.name, reason) : reason);
          return;
        }
        saved.current.set(target.id, key);
      }
      try {
        await finishSetupAssistant();
      } catch (caught) {
        const failure = failureOf(caught);
        if (failure.code === 'not_logged_in') void props.refresh();
        setError(errorText(failure.code, failure.retryAfterSeconds));
        return;
      }
      // Closed: the state brings the app.
      await reload.moveOn();
    } finally {
      setBusy(false);
    }
  }

  const first = targets[0]?.retention;
  const sameNumbers =
    first !== undefined &&
    targets.every(({ retention }) => retention.daily === first.daily && retention.weekly === first.weekly && retention.monthly === first.monthly);
  const keeps = sameNumbers
    ? [texts.keepsAll(first.daily, first.weekly, first.monthly)]
    : targets.map(({ name, retention }) => texts.keepsOne(name, retention.daily, retention.weekly, retention.monthly));

  return (
    <>
      {loaded === null ? (
        <Waiting
          failure={failed === null ? null : failureOf(failed)}
          onRetry={() => {
            if (targetsQuery.isError) void targetsQuery.refetch();
            if (overallQuery.isError) void overallQuery.refetch();
          }}
        />
      ) : (
        <>
          <p className="auth-intro">{texts.intro(base === null ? t.settings.targets.scheduleUnreadable : formatRhythm(base))}</p>
          {targets.map((target, index) => {
            const values = valuesOf(target);
            return (
              <Part key={target.id} title={target.name}>
                <fieldset className="sa-fields" disabled={locked}>
                  <ScheduleFields
                    values={values}
                    errors={checked ? scheduleErrors(values) : {}}
                    stored={target.schedule ?? base}
                    now={openedAt}
                    onChange={(next) => props.onDraft({ ...draft, schedules: new Map(draft.schedules).set(target.id, next) })}
                    idPrefix={`${prefix}-${index}`}
                  />
                </fieldset>
              </Part>
            );
          })}
          <p className="sa-closing">
            {keeps.join(' ')} {texts.keepsWhere}
          </p>
        </>
      )}
      {error !== null && (
        <p className="auth-error" role="alert">
          {error}
        </p>
      )}
      {/* While the lists load there is nothing to press; once they failed, the way back and the end stay open: a
          schedule can be set in the settings as well, and a list that does not load keeps nobody out of the app. */}
      {(loaded !== null || failed !== null) && (
        <div className="cn-actions">
          <button type="button" className="sb-btn sb-btn-quiet" disabled={locked} onClick={props.onBack}>
            {t.setupAssistant.back}
          </button>
          <button type="button" className="sb-btn sb-btn-main" disabled={locked} onClick={() => void finish()}>
            {texts.done}
          </button>
        </div>
      )}
      {reload.failure !== null && <ReloadFailed failure={reload.failure} onRetry={() => void reload.moveOn()} />}
    </>
  );
}
