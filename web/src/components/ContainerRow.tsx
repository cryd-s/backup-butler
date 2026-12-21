import type { ContainerFacts, ContainerPatch, Overview, OverviewItem, SetAsideView } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiFailure, patchContainer, startRun } from '../api.ts';
import { formatAgo, formatBytes, formatDate, formatDuration } from '../format.ts';
import { t } from '../strings.ts';
import { ContainerPathsList } from './ContainerPathsList.tsx';
import type { HintLine } from './Hint.tsx';
import { ShowAgainButton } from './hiding.tsx';
import { Item } from './Item.tsx';
import type { ItemHints, ItemProps, ItemState } from './Item.tsx';
import { itemState } from './itemState.ts';
import { Link } from 'react-router';
import { ShrunkNote } from './ShrunkNote.tsx';
import { hasHouseTarget, maybeStandsForUpload, uploadSource, useTargetsIf } from './uploadStop.ts';
import { StateIcon } from './StateIcon.tsx';
import {
  PairLine,
  UploadStrip,
  failureOf,
  reloadIfOutdated,
  reloadOverview,
  targetMarks,
  unfinished,
  useFailureText,
} from './overviewParts.tsx';
import '../styles/auth.css';
import '../styles/docker.css';

const MIN_WAIT = 5;
const MAX_WAIT = 600;

/**
 * Puts the server's answer for a container into the loaded overview, so a control does not jump back before it reloads.
 * A container without a row has no id the answer could be found by: the name is what both share.
 */
export function showContainer(client: QueryClient, changed: OverviewItem): void {
  client.setQueryData<Overview>(['overview'], (old) =>
    old === undefined
      ? old
      : {
          ...old,
          areas: old.areas.map((area) =>
            area.docker === undefined
              ? area
              : { ...area, items: area.items.map((item) => (item.name === changed.name ? changed : item)) },
          ),
        },
  );
}

/** „Wartezeit beim Anhalten“: whole seconds from 5 to 600, sent when the field is left or Enter is pressed. */
function StopWait(props: { name: string; seconds: number; onChanged(item: OverviewItem): void }) {
  const texts = t.docker.paths;
  const failureText = useFailureText();
  const fieldId = useId();
  const [value, setValue] = useState(String(props.seconds));
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = value.trim();
  const number = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
  const valid = number !== null && number >= MIN_WAIT && number <= MAX_WAIT;

  async function commit(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (busy) return;
    setError(null);
    if (!valid) {
      setRefused(true);
      return;
    }
    setRefused(false);
    if (number === props.seconds) return;
    setBusy(true);
    try {
      props.onChanged(await patchContainer(props.name, { stopWaitSeconds: number }));
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="dk-wait" noValidate onSubmit={(event) => void commit(event)}>
      <label className="dk-heading" htmlFor={fieldId}>
        {texts.stopWait}
      </label>
      <input
        id={fieldId}
        className="auth-input dk-wait-input"
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        readOnly={busy}
        aria-invalid={refused && !valid ? true : undefined}
        aria-describedby={`${fieldId}-help${refused && !valid ? ` ${fieldId}-error` : ''}`}
        onChange={(event) => {
          setValue(event.target.value);
          setRefused(false);
        }}
        onBlur={() => void commit()}
      />
      <p className="ov-hint dk-wait-help" id={`${fieldId}-help`}>
        {texts.stopWaitHelp}
      </p>
      {refused && !valid && (
        <p className="ov-error ov-field-error" id={`${fieldId}-error`} role="alert">
          {texts.stopWaitError}
        </p>
      )}
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** What the app knows of a container another one may need: its switch, and whether it has a row. */
export interface OtherFacts { enabled: boolean; configured: boolean }

/** „MariaDB (aus, wird nicht gesichert)“: a needed container that is switched off or has no row is stopped, not backed up. */
function neededName(name: string, others: ReadonlyMap<string, OtherFacts>): string {
  const other = others.get(name);
  return other === undefined || !other.enabled || !other.configured ? `${name} ${t.docker.needs.offNote}` : name;
}

/** The line of a folder set aside by a whole-container restore, with its „Löschen“, or the words that it is being deleted. */
export function SetAsideLine(props: { view: SetAsideView; onDelete(view: SetAsideView): void }): React.JSX.Element {
  const texts = t.docker.whole;
  const { view } = props;
  const size = view.sizeBytes === null ? '—' : formatBytes(view.sizeBytes);
  return (
    <p className="ov-former dk-aside">
      <span className="dk-aside-text">{texts.setAside(formatDate(view.createdAt), view.path, size)}</span>{' '}
      {view.deleting ? (
        <span className="ov-muted" role="status">
          {texts.asideDeleting}
        </span>
      ) : (
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => props.onDelete(view)}>
          {texts.deleteAside}
        </button>
      )}
    </p>
  );
}

/**
 * What an entry of Docker or of the VMs says in its head (design A7 „Docker und VMs“): the state as shape and words by
 * the rules of the folders, the last backup when the words do not say the time already, and under the head the sentence
 * and bar of a first copy under way. „Kein Ziel angehakt“ is a folder's (N14): itemState leaves it out for these.
 */
export function entryLook(
  item: OverviewItem,
  enabled: boolean,
  now: Date,
  hasRhythm: boolean,
): { state: ItemState; last: string | null; extra: ReactNode | undefined } {
  const look = itemState(item, enabled, now, true);
  const last = look.saysTime || item.lastBackupAt === null ? null : formatAgo(item.lastBackupAt, now);
  const extra =
    look.group === 'running' && look.pair !== null && unfinished(look.pair) ? (
      <UploadStrip item={item} pair={look.pair} hasRhythm={hasRhythm} />
    ) : undefined;
  return { state: { icon: look.icon, say: look.say, sayClass: look.sayClass }, last, extra };
}

/**
 * „Bitte ansehen“ in the head of the area Docker or VMs: an error when an entry is in trouble by rule 2, else a warning
 * when one is by rule 3 (design A7, AD4); nothing when all is well.
 */
export function attentionOf(items: OverviewItem[], now: Date): 'error' | 'warning' | undefined {
  const icons = items
    .map((item) => itemState(item, item.enabled, now, true))
    .filter((look) => look.group === 'attention')
    .map((look) => look.icon);
  if (icons.includes('error')) return 'error';
  if (icons.includes('warning')) return 'warning';
  return undefined;
}

/** „Dauer“ of the last backup, as a fact in the opened part (design A7); nothing before the first. */
export function DurationFact(props: { seconds: number | null }): React.JSX.Element | null {
  if (props.seconds === null) return null;
  return (
    <dl className="facts dk-facts">
      <div>
        <dt>{t.overview.columns.duration}</dt>
        <dd>{formatDuration(props.seconds)}</dd>
      </div>
    </dl>
  );
}

/**
 * The word behind the name: whether the container runs (beta, 20.12.2026: which ones run is what decides which to back
 * up). Nothing for one Docker no longer has or does not tell the state of.
 */
function runWord(state: ContainerFacts['state']): string | null {
  return state === 'gone' || state === 'unknown' ? null : t.docker.row.run[state];
}

/**
 * What the signs behind the name say (beta, 20.12.2026: no lines under the names any more): the state of the container
 * and what is odd about its setting. Under the warning what keeps the container, or its data, out of the backup: it is
 * gone, it is paused while it is to be backed up, or it is backed up without a single path. The rest explains.
 */
function hintsOf(item: OverviewItem, container: ContainerFacts, confirmNoPaths: (ok: boolean) => void): ItemHints {
  const texts = t.docker.row;
  const warn: HintLine[] = [];
  const info: HintLine[] = [];
  if (container.own) info.push(texts.ownText);
  if (container.state === 'gone') warn.push(texts.gone);
  if (container.state === 'paused') (item.enabled ? warn : info).push(texts.paused);
  if (item.enabled && container.state === 'stopped') info.push(texts.off);
  if (item.enabled && !container.own && container.state !== 'gone' && !container.paths.some((path) => path.ticked)) {
    // The owner can say „that is fine“: the warning then becomes a quiet note, and he can take it back.
    if (container.noPathsOk) info.push({ text: texts.noPathTickedOk, action: { label: texts.noPathWarnAgain, onClick: () => confirmNoPaths(false) } });
    else warn.push({ text: texts.noPathTicked, action: { label: texts.noPathOk, onClick: () => confirmNoPaths(true) } });
  }
  return { warn, info };
}

/**
 * A container: an entry (Item) with the switch before its name, its state, last backup and size in the head, and, when
 * opened, its targets, what is backed up, the waiting time and the buttons. Every change goes to the server by the
 * container's name at once (a container without a row gets one). „diese App“ has no switch and does not open;
 * „Entfernen“ is offered for a container that is switched off or gone from Docker. A refusal that asks for the first
 * upload to be confirmed goes to `onAsk`.
 */
export function ContainerRow(props: {
  item: OverviewItem;
  container: ContainerFacts;
  now: Date;
  hasRhythm: boolean;
  onTargets(): void;
  onRemove(): void;
  /** What the other containers are in the overview: for „aus, wird nicht gesichert“ behind a needed name. */
  others: ReadonlyMap<string, OtherFacts>;
  onNeeds(): void;
  onDeleteAside(view: SetAsideView): void;
  onAsk(patch: ContainerPatch, failure: ApiFailure): void;
  /** The tick to pick several in front of the name (Etappe 9); absent in an area without anything to pick. */
  pick?: ItemProps['pick'];
  /** In the group „Ausgeblendet“: „Einblenden“ behind the name puts the container back in the list. */
  onShow?: () => void;
}) {
  const { item, container } = props;
  const client = useQueryClient();
  const failureText = useFailureText();
  const [open, setOpen] = useState(false);
  /** The value asked for while it is sent. */
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [shrunkError, setShrunkError] = useState<string | null>(null);
  const enabled = switching ?? item.enabled;
  const gone = container.state === 'gone';

  async function onSwitch(next: boolean): Promise<void> {
    if (switching !== null) return;
    setSwitchError(null);
    setSwitching(next);
    try {
      showContainer(client, await patchContainer(item.name, { enabled: next }));
      reloadOverview(client);
    } catch (caught) {
      const failure = failureOf(caught);
      if (failure.code === 'first_upload_confirm') props.onAsk({ enabled: next }, failure);
      else setSwitchError(failureText(caught));
      reloadIfOutdated(client, caught);
    } finally {
      setSwitching(null);
    }
  }

  async function start(): Promise<void> {
    if (starting) return;
    setStartError(null);
    setStarting(true);
    try {
      await startRun({ kind: 'item', itemId: item.id });
      reloadOverview(client);
    } catch (caught) {
      setStartError(failureText(caught));
      reloadIfOutdated(client, caught);
    } finally {
      setStarting(false);
    }
  }

  async function confirmNoPaths(ok: boolean): Promise<void> {
    setSwitchError(null);
    try {
      changed(await patchContainer(item.name, { noPathsOk: ok }));
    } catch (caught) {
      setSwitchError(failureText(caught));
      reloadIfOutdated(client, caught);
    }
  }

  function changed(answer: OverviewItem): void {
    showContainer(client, answer);
    reloadOverview(client);
  }

  // Only an opened row of a container that could stand for an upload asks for the targets.
  const targets = useTargetsIf(open && maybeStandsForUpload(item));
  const source = uploadSource(item, targets);
  const hasRow = container.configured && !item.id.startsWith('docker:');
  const canRemove = hasRow && !container.own && (!item.enabled || gone);
  const { state, last, extra } = entryLook(item, enabled, props.now, props.hasRhythm);
  const run = runWord(container.state);
  const tags =
    run !== null || container.own || container.isNew || props.onShow !== undefined ? (
      <>
        {run !== null && <span className={container.state === 'running' ? 'dk-run' : 'dk-run dk-run-off'}>{run}</span>}
        {container.own && <span className="dk-tag">{t.docker.row.own}</span>}
        {container.isNew && <span className="dk-tag dk-tag-new">{t.docker.row.isNew}</span>}
        {props.onShow !== undefined && <ShowAgainButton name={item.name} onClick={props.onShow} />}
      </>
    ) : undefined;
  // Under the head, also while the entry is closed: a start that failed, and what the server said to the switch.
  const alert =
    container.startFailedAt === null && switchError === null ? undefined : (
      <div className="dk-alerts">
        {container.startFailedAt !== null && (
          <p className="ov-error dk-alert" role="alert">
            <StateIcon kind="error" /> {t.docker.row.startFailed}
          </p>
        )}
        {switchError !== null && (
          <p className="ov-error dk-alert" role="alert">
            <StateIcon kind="error" /> {switchError}
          </p>
        )}
      </div>
    );

  const more = container.own ? undefined : (
    <>
      {item.pairs.length > 0 && (
        <ul className="ov-pairs">
          {item.pairs.map((pair) => (
            <PairLine key={pair.targetId} item={item} pair={pair} now={props.now} hasRhythm={props.hasRhythm} />
          ))}
        </ul>
      )}
      {source !== undefined && targets !== undefined && (
        <div className="dk-hint dk-hint-row">
          <p className="dk-hint-text">{t.docker.uploadStop.row(item.name, source.name)}</p>
          {hasHouseTarget(targets) ? (
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onTargets}>
              {t.docker.uploadStop.choose}
            </button>
          ) : (
            <p className="dk-hint-text">
              {t.docker.uploadStop.noHouseBefore}
              <Link to="/einstellungen#ziele">{t.docker.uploadStop.noHouseLink}</Link>
              {t.docker.uploadStop.noHouseAfter}
            </p>
          )}
        </div>
      )}
      {item.lastWarning === 'shrunk' && (
        <ShrunkNote item={item} kind="container" error={shrunkError} onError={setShrunkError} />
      )}
      <div className={gone ? 'dk-more dk-more-one' : 'dk-more'}>
        {!gone && (
          <div className="dk-more-main">
            <ContainerPathsList name={item.name} itemId={item.id} paths={container.paths} excluded={container.excluded} onChanged={changed} />
            <p className="dk-needs">
              <span className="dk-heading dk-needs-heading">{t.docker.needs.heading}:</span>{' '}
              <span className="dk-needs-names">
                {container.needs.length === 0 ? t.docker.needs.none : container.needs.map((name) => neededName(name, props.others)).join(', ')}
              </span>{' '}
              {/* „ändern" looks like every other „ändern" (A6.7, a link), and stays a button. */}
              <button type="button" className="ov-change" onClick={props.onNeeds}>
                {t.docker.needs.change}
              </button>
            </p>
            <StopWait key={container.stopWaitSeconds} name={item.name} seconds={container.stopWaitSeconds} onChanged={changed} />
          </div>
        )}
        <div className="dk-more-side">
          <p className="ov-retention">
            {item.retention === null
              ? t.overview.retentionSame
              : t.overview.retentionOwn(item.retention.daily, item.retention.weekly, item.retention.monthly)}
          </p>
          <DurationFact seconds={item.lastDurationSeconds} />
          {item.formerTargets.map((former) => (
            <p key={former.targetId} className="ov-former">
              {t.overview.former(former.name)}
            </p>
          ))}
          <div className="ov-more-actions">
            {!gone && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onTargets}>
                {t.overview.whereAndHowLong}
              </button>
            )}
            {hasRow && item.enabled && !gone && (
              <button type="button" className="sb-btn sb-btn-quiet" disabled={starting} onClick={() => void start()}>
                {t.overview.backupNow}
              </button>
            )}
            {canRemove && (
              <button type="button" className="sb-btn-text" onClick={props.onRemove}>
                {t.overview.remove}
              </button>
            )}
            {startError !== null && (
              <p className="ov-error ov-actions-error" role="alert">
                {startError}
              </p>
            )}
          </div>
        </div>
      </div>
      {container.setAside.map((view) => (
        <SetAsideLine key={view.id} view={view} onDelete={props.onDeleteAside} />
      ))}
    </>
  );

  return (
    <Item
      id={item.id}
      name={item.name}
      tags={tags}
      hints={hintsOf(item, container, (ok) => void confirmNoPaths(ok))}
      toggle={
        container.own
          ? 'gap'
          : { label: t.overview.switchLabel(item.name), checked: enabled, disabled: switching !== null, onChange: (next) => void onSwitch(next) }
      }
      state={state}
      targets={targetMarks(item)}
      meta={{
        last,
        size: item.sizeBytes === null ? t.overview.unknownSize : formatBytes(item.sizeBytes),
        sizeTitle: item.sizeBytes === null ? t.docker.row.noSizeTitle : undefined,
      }}
      extra={extra}
      more={more}
      open={open}
      onToggle={() => setOpen(!open)}
      alert={alert}
      {...(props.pick === undefined ? {} : { pick: props.pick })}
    />
  );
}
