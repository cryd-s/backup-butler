import type { Overview, OverviewItem, VmFacts, VmPatch } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiFailure, patchVm, startRun } from '../api.ts';
import { formatBytes, formatDuration } from '../format.ts';
import { t } from '../strings.ts';
import { DurationFact, entryLook } from './ContainerRow.tsx';
import { Item } from './Item.tsx';
import type { ItemProps } from './Item.tsx';
import { StateIcon } from './StateIcon.tsx';
import { Switch } from './Switch.tsx';
import { VmDisksList } from './VmDisksList.tsx';
import { vmDuration } from './VmConfirm.tsx';
import { PairLine, failureOf, reloadIfOutdated, reloadOverview, targetMarks, useFailureText } from './overviewParts.tsx';
import '../styles/auth.css';
import '../styles/vms.css';

/** The waiting time is entered in whole minutes, from 1 to 60, and kept by the server in seconds. */
const MIN_WAIT_MINUTES = 1;
const MAX_WAIT_MINUTES = 60;

/** Puts the server's answer for a VM into the loaded overview, so a control does not jump back before it reloads. */
export function showVm(client: QueryClient, changed: OverviewItem): void {
  const uuid = changed.vm?.uuid;
  client.setQueryData<Overview>(['overview'], (old) =>
    old === undefined
      ? old
      : {
          ...old,
          areas: old.areas.map((area) =>
            area.vms === undefined ? area : { ...area, items: area.items.map((item) => (item.vm?.uuid === uuid ? changed : item)) },
          ),
        },
  );
}

/** „Wartezeit beim Herunterfahren“: whole minutes from 1 to 60, sent in seconds when the field is left or Enter is pressed. */
function ShutdownWait(props: { uuid: string; seconds: number; onChanged(item: OverviewItem): void }) {
  const texts = t.vms.disks;
  const failureText = useFailureText();
  const fieldId = useId();
  const minutes = Math.round(props.seconds / 60);
  const [value, setValue] = useState(String(minutes));
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = value.trim();
  const number = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
  const valid = number !== null && number >= MIN_WAIT_MINUTES && number <= MAX_WAIT_MINUTES;

  async function commit(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (busy) return;
    setError(null);
    if (!valid) {
      setRefused(true);
      return;
    }
    setRefused(false);
    if (number === minutes) return;
    setBusy(true);
    try {
      props.onChanged(await patchVm(props.uuid, { shutdownWaitSeconds: number * 60 }));
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="dk-wait vm-wait" noValidate onSubmit={(event) => void commit(event)}>
      <label className="dk-heading" htmlFor={fieldId}>
        {texts.waitLabel}
      </label>
      <span className="vm-wait-field">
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
        />{' '}
        <span className="vm-wait-unit">{texts.waitUnit}</span>
      </span>
      <p className="ov-hint dk-wait-help" id={`${fieldId}-help`}>
        {texts.waitHelp}
      </p>
      {refused && !valid && (
        <p className="ov-error ov-field-error" id={`${fieldId}-error`} role="alert">
          {texts.waitError}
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

/** „Notfalls hart ausschalten“: a switch that sends at once, with its help below. */
function ForceOff(props: { uuid: string; name: string; forceOff: boolean; onChanged(item: OverviewItem): void }) {
  const texts = t.vms.disks;
  const failureText = useFailureText();
  const id = useId();
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function change(next: boolean): Promise<void> {
    if (switching !== null) return;
    setError(null);
    setSwitching(next);
    try {
      props.onChanged(await patchVm(props.uuid, { forceOff: next }));
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setSwitching(null);
    }
  }

  return (
    <div className="vm-force">
      <div className="vm-force-head">
        <Switch
          checked={switching ?? props.forceOff}
          onChange={(next) => void change(next)}
          label={`${texts.forceLabel}: ${props.name}`}
          disabled={switching !== null}
          describedBy={`${id}-help`}
        />
        <span className="dk-heading vm-force-label" aria-hidden="true">
          {texts.forceLabel}
        </span>
      </div>
      <p className="ov-hint" id={`${id}-help`}>
        {texts.forceHelp}
      </p>
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The sum of the sizes the disks have as the VM sees them; null when a disk does not tell. */
function virtualTotal(vm: VmFacts): number | null {
  if (vm.disks.length === 0) return null;
  let sum = 0;
  for (const disk of vm.disks) {
    if (disk.virtualBytes === null) return null;
    sum += disk.virtualBytes;
  }
  return sum;
}

/** What the entry says under its name, in words, one note per line: the state of the VM and what is odd about it. */
function notesOf(item: OverviewItem, vm: VmFacts): ReactNode[] {
  const texts = t.vms.row;
  const notes: ReactNode[] = [];
  const gone = vm.state === 'gone';
  if (gone) notes.push(<span key="gone" className="dk-note ov-missing">{texts.gone}</span>);
  if (!vm.persistent) notes.push(<span key="temporary" className="dk-note">{texts.temporary}</span>);
  if (vm.state === 'paused') notes.push(<span key="paused" className="dk-note">{texts.paused}</span>);
  if (vm.state === 'suspended') notes.push(<span key="suspended" className="dk-note">{texts.suspended}</span>);
  if (vm.managedSave) notes.push(<span key="managedSave" className="dk-note">{texts.managedSave}</span>);
  if (item.enabled && vm.state === 'off') notes.push(<span key="off" className="dk-note">{texts.off}</span>);
  if (vm.snapshots > 0) notes.push(<span key="snapshots" className="dk-note">{texts.snapshots}</span>);
  if (item.enabled && !gone && vm.persistent && !vm.disks.some((disk) => disk.status === 'readable')) {
    notes.push(<span key="nodisk" className="dk-note">{texts.noDisk}</span>);
  }
  return notes;
}

/**
 * What needs the owner under the head, visible while the entry is closed: a start that failed after the backup, and a
 * restore that was interrupted, as the box „was zu tun ist“ with „Ist erledigt …“ (design A6.12).
 */
function alertsOf(vm: VmFacts, onRestoreDone: () => void): ReactNode {
  const texts = t.vms.row;
  if (vm.startFailedAt === null && vm.restoreIncompleteAt === null) return undefined;
  return (
    <div className="dk-alerts">
      {vm.startFailedAt !== null && (
        <p className="ov-error dk-alert" role="alert">
          <StateIcon kind="error" /> {texts.startFailed}
        </p>
      )}
      {vm.restoreIncompleteAt !== null && (
        <div className="todo todo-error dk-alert" role="alert">
          <StateIcon kind="error" className="todo-icon" />
          <p className="todo-text">{texts.restoreIncomplete}</p>
          <div className="todo-actions">
            <button type="button" className="sb-btn sb-btn-quiet" onClick={onRestoreDone}>
              {t.vms.restoreDone.button}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The estimate of the longest of the VM's targets, in words, with the last time when there was one. */
function estimateText(item: OverviewItem, vm: VmFacts): string | null {
  const seconds = Object.values(vm.estimateSeconds);
  if (seconds.length === 0) return null;
  const last = item.lastDurationSeconds === null ? null : formatDuration(item.lastDurationSeconds);
  return t.vms.estimate(item.name, vmDuration(Math.max(...seconds)), last);
}

/**
 * A VM: an entry (Item) with its state, last backup and size in the head, and, when opened, its targets, the disks, the
 * waiting time, the hard switch-off, the switch and the buttons. Every change goes to the server by the UUID at once (a VM
 * without a row gets one). Switching on is asked first: the refusal `vm_confirm` goes to `onAsk`. A VM that exists only
 * until the next restart has no switch. „Entfernen …“ is offered for a VM that is switched off or gone from Unraid.
 */
export function VmRow(props: {
  item: OverviewItem;
  vm: VmFacts;
  now: Date;
  hasRhythm: boolean;
  onTargets(): void;
  onRemove(): void;
  onRestoreDone(): void;
  onAsk(patch: VmPatch, failure: ApiFailure): void;
  /** The tick to pick several in front of the name (Etappe 9); absent in an area without anything to pick. */
  pick?: ItemProps['pick'];
}) {
  const { item, vm } = props;
  const client = useQueryClient();
  const failureText = useFailureText();
  const [open, setOpen] = useState(false);
  /** The value asked for while it is sent. */
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const enabled = switching ?? item.enabled;
  const gone = vm.state === 'gone';

  async function onSwitch(next: boolean): Promise<void> {
    if (switching !== null) return;
    setSwitchError(null);
    setSwitching(next);
    try {
      showVm(client, await patchVm(vm.uuid, { enabled: next }));
      reloadOverview(client);
    } catch (caught) {
      const failure = failureOf(caught);
      if (failure.code === 'vm_confirm') props.onAsk({ enabled: next }, failure);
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

  function changed(answer: OverviewItem): void {
    showVm(client, answer);
    reloadOverview(client);
  }

  const hasRow = vm.configured && !item.id.startsWith('vm:');
  const canRemove = hasRow && (!item.enabled || gone);
  const virtual = virtualTotal(vm);
  const sizeTitle = vm.allocatedBytes === null ? t.vms.size.unknownTitle : virtual === null ? undefined : t.vms.size.ofTitle(formatBytes(virtual));
  const estimate = estimateText(item, vm);
  const notes = notesOf(item, vm);
  // The word behind the name: whether the VM runs; nothing for one Unraid no longer has or does not tell the state of.
  const run = vm.state === 'gone' || vm.state === 'unknown' ? null : t.vms.row.run[vm.state];
  const { state, last, extra } = entryLook(item, enabled, props.now, props.hasRhythm);

  const more = (
    <>
      {item.pairs.length > 0 && (
        <ul className="ov-pairs">
          {item.pairs.map((pair) => (
            <PairLine key={pair.targetId} item={item} pair={pair} now={props.now} hasRhythm={props.hasRhythm} />
          ))}
        </ul>
      )}
      <div className={gone ? 'dk-more dk-more-one' : 'dk-more'}>
        {!gone && (
          <div className="dk-more-main">
            <VmDisksList vm={vm} />
            <ShutdownWait key={vm.shutdownWaitSeconds} uuid={vm.uuid} seconds={vm.shutdownWaitSeconds} onChanged={changed} />
            <ForceOff key={String(vm.forceOff)} uuid={vm.uuid} name={item.name} forceOff={vm.forceOff} onChanged={changed} />
          </div>
        )}
        <div className="dk-more-side">
          {vm.persistent && (
            <Switch
              checked={enabled}
              onChange={(next) => void onSwitch(next)}
              label={t.overview.switchLabel(item.name)}
              disabled={switching !== null}
              showLabel
            />
          )}
          {switchError !== null && (
            <p className="ov-error ov-row-error" role="alert">
              {switchError}
            </p>
          )}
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
          {estimate !== null && !gone && <p className="ov-hint vm-estimate">{estimate}</p>}
          <div className="ov-more-actions">
            {!gone && vm.persistent && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onTargets}>
                {t.overview.whereAndHowLong}
              </button>
            )}
            {hasRow && item.enabled && !gone && (
              <button type="button" className="sb-btn sb-btn-quiet" disabled={starting} onClick={() => void start()}>
                {t.vms.backUpNow}
              </button>
            )}
            {canRemove && (
              <button type="button" className="sb-btn-text" onClick={props.onRemove}>
                {t.vms.remove}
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
    </>
  );

  return (
    <Item
      id={item.id}
      name={item.name}
      tags={
        run !== null || vm.isNew ? (
          <>
            {run !== null && <span className={vm.state === 'running' ? 'dk-run' : 'dk-run dk-run-off'}>{run}</span>}
            {vm.isNew && <span className="dk-tag dk-tag-new">{t.vms.row.isNew}</span>}
          </>
        ) : undefined
      }
      detail={notes.length === 0 ? undefined : notes}
      state={state}
      targets={targetMarks(item)}
      meta={{ last, size: vm.allocatedBytes === null ? t.overview.unknownSize : formatBytes(vm.allocatedBytes), sizeTitle }}
      extra={extra}
      more={more}
      open={open}
      onToggle={() => setOpen(!open)}
      alert={alertsOf(vm, props.onRestoreDone)}
      {...(props.pick === undefined ? {} : { pick: props.pick })}
    />
  );
}
