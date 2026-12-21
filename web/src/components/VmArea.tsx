import type { Overview, OverviewArea, OverviewItem, Retention, TargetView, VmAccessState, VmFacts, VmPatch } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiFailure, markVmsSeen, patchVm } from '../api.ts';
import { t } from '../strings.ts';
import { BulkBar, pickOf, useBulkSelection } from './BulkBar.tsx';
import { bulkEntriesOf, bulkEntryOf } from './bulk.ts';
import { attentionOf } from './ContainerRow.tsx';
import { FolderTargetsDialog } from './FolderTargetsDialog.tsx';
import { HiddenEntries, hidingOps, isHidden, useShowAgain } from './hiding.tsx';
import { ItemList } from './Item.tsx';
import { RemoveFolderDialog } from './RemoveFolderDialog.tsx';
import { Section } from './Section.tsx';
import { VmConfirm } from './VmConfirm.tsx';
import { VmRestoreDoneDialog } from './VmRestoreDoneDialog.tsx';
import { VmRow, showVm } from './VmRow.tsx';
import { areaCount, failureOf, headText, shapeOf, useFailureText } from './overviewParts.tsx';
import '../styles/setup-backup.css';
import '../styles/docker.css';
import '../styles/vms.css';

/** An item of the area VMs with what the app knows of its VM. */
type VmItem = OverviewItem & { vm: VmFacts };

const hasVm = (item: OverviewItem): item is VmItem => item.vm !== undefined;

/** Without a connection to the VM service nothing is known of the VMs: the sentence takes the place of the list. */
const NO_LIST = new Set<VmAccessState>(['no_socket', 'no_access', 'unreachable', 'no_client']);

/** By name; the VMs Unraid no longer has stand apart. */
function sorted(items: VmItem[]): { present: VmItem[]; gone: VmItem[] } {
  const byName = (a: VmItem, b: VmItem) => a.name.localeCompare(b.name, 'de');
  return {
    present: items.filter((item) => item.vm.state !== 'gone').sort(byName),
    gone: items.filter((item) => item.vm.state === 'gone').sort(byName),
  };
}

/**
 * What the area VMs shows: a section whose head says „Bitte ansehen“ when a VM needs a look, then the VMs of the server as
 * entries to open, switch, back up and remove; those Unraid no longer has under their own heading. The access to the VM
 * service and the old mount have their boxes above the list. `onChanged` is called after every change that reloads.
 */
export function VmArea(props: { area: OverviewArea; overview: Overview; onChanged(): void }) {
  const { area } = props;
  const vms = area.vms;
  const client = useQueryClient();
  const [choosing, setChoosing] = useState<VmItem | null>(null);
  /** The question came out of the targets dialog: that dialog stays open behind it, with what else was changed in it. */
  const keepDialog = useRef(false);
  const [removing, setRemoving] = useState<VmItem | null>(null);
  const [restoreDone, setRestoreDone] = useState<VmItem | null>(null);
  const [asking, setAsking] = useState<{ item: VmItem; patch: VmPatch; failure: ApiFailure } | null>(null);
  /** Rows removed on this page: they leave the list in the render that closes the question. */
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const now = new Date();
  const items = area.items.filter(hasVm).filter((item) => !removed.has(item.vm.uuid));
  const title = t.overview.areas.vms;
  const hasRhythm = area.targets.some((target) => target.schedule !== null && target.schedule.kind !== 'manual');
  const count = areaCount({ ...area, items });
  const access = vms === undefined || vms.access === 'ok' ? null : t.vms.access[vms.access];
  const listShown = vms === undefined || !NO_LIST.has(vms.access);
  // What the owner hid (switched off) stands in a group of its own and is not counted; it is folded until he asks.
  const [unfolded, setUnfolded] = useState(false);
  const visible = items.filter((item) => !isHidden(item));
  const hidden = items.filter(isHidden);
  const { present, gone } = sorted(visible);
  const hiddenSorted = sorted(hidden);
  const showAgain = useShowAgain('vms', props.onChanged);
  // Not while the VM service does not answer and the list is missing; no VM that exists only for a while (E9-14); never what is hidden.
  const pickable = listShown ? bulkEntriesOf('vms', visible) : [];
  const selection = useBulkSelection(pickable);

  function reload(): void {
    props.onChanged();
  }

  function onRemoved(item: VmItem): void {
    setRemoved((previous) => new Set(previous).add(item.vm.uuid));
    setRemoving(null);
    reload();
  }

  /** The name of a target by its id: from the list the dialog loaded, else from the head or the pairs of the VMs. */
  function targetName(id: string): string {
    const loaded = client.getQueryData<TargetView[]>(['targets'])?.find((target) => target.id === id);
    if (loaded !== undefined) return loaded.name;
    const inHead = area.targets.find((target) => target.id === id);
    if (inHead !== undefined) return inHead.name;
    for (const item of items) {
      const pair = item.pairs.find((candidate) => candidate.targetId === id);
      if (pair !== undefined) return pair.targetName;
    }
    return id;
  }

  /** Sends the targets and numbers of a VM; a first backup that needs the owner's word is asked for after. */
  async function saveSettings(item: VmItem, settings: { targetIds: string[]; retention: Retention | null }): Promise<void> {
    try {
      await patchVm(item.vm.uuid, settings);
    } catch (caught) {
      const failure = failureOf(caught);
      if (failure.code !== 'vm_confirm') throw caught;
      keepDialog.current = true;
      setAsking({ item, patch: settings, failure });
    }
  }

  function row(item: VmItem, isHiddenRow = false): ReactNode {
    return (
      <VmRow
        key={item.vm.uuid}
        pick={pickOf(selection, isHiddenRow ? null : bulkEntryOf('vms', item))}
        {...(isHiddenRow ? { onShow: () => void showAgain.show([item.vm.uuid]) } : {})}
        item={item}
        vm={item.vm}
        now={now}
        hasRhythm={hasRhythm}
        onTargets={() => setChoosing(item)}
        onRemove={() => setRemoving(item)}
        onRestoreDone={() => setRestoreDone(item)}
        onAsk={(patch, failure) => setAsking({ item, patch, failure })}
      />
    );
  }

  let content: ReactNode;
  if (!listShown) content = null;
  else if (items.length === 0) content = vms !== undefined && vms.access !== 'ok' ? null : <p className="ov-empty">{t.overview.empty.vms}</p>;
  else {
    content = (
      <>
        {visible.length === 0 && <p className="ov-empty">{t.hiding.allHidden('vms')}</p>}
        {present.length > 0 && <ItemList label={title}>{present.map((item) => row(item))}</ItemList>}
        {gone.length > 0 && (
          <>
            <h3 className="dk-group">{t.vms.goneHeading}</h3>
            <ItemList label={t.vms.goneHeading}>{gone.map((item) => row(item))}</ItemList>
          </>
        )}
        <HiddenEntries
          count={hidden.length}
          unfolded={unfolded}
          onToggle={() => setUnfolded(!unfolded)}
          onShowAll={() => void showAgain.show(hidden.map((item) => item.vm.uuid))}
          error={showAgain.error}
        >
          <ItemList label={t.hiding.heading}>{[...hiddenSorted.present, ...hiddenSorted.gone].map((item) => row(item, true))}</ItemList>
        </HiddenEntries>
      </>
    );
  }

  return (
    <>
      <Section
        id="vms"
        title={title}
        summary={count.text}
        summaryShape={shapeOf(count)}
        attention={listShown ? attentionOf(visible, now) : undefined}
        aside={headText(area)}
        action={
          <Link className="ov-change" to="/einstellungen#zeitplan-je-art">
            {t.overview.change}
          </Link>
        }
      >
        {vms?.legacyMount === true && (
          <p className="dk-access vm-legacy" role="note">
            {t.vms.legacyMount}
          </p>
        )}
        {access !== null && (
          <p className="dk-access" role="note">
            {access}
          </p>
        )}
        <BulkBar kind="vms" entries={pickable} selection={selection} hiding={hidingOps('vms', visible)} />
        {content}
      </Section>
      {restoreDone !== null && (
        <VmRestoreDoneDialog
          key={restoreDone.vm.uuid}
          uuid={restoreDone.vm.uuid}
          name={restoreDone.name}
          onClose={() => setRestoreDone(null)}
          onDone={() => {
            setRestoreDone(null);
            reload();
          }}
        />
      )}
      {choosing !== null && (
        <FolderTargetsDialog
          key={choosing.vm.uuid}
          item={items.find((item) => item.vm.uuid === choosing.vm.uuid) ?? choosing}
          save={(settings) => saveSettings(choosing, settings)}
          onClose={() => {
            if (keepDialog.current) keepDialog.current = false;
            else setChoosing(null);
          }}
          onSaved={() => {
            reload();
            void client.invalidateQueries({ queryKey: ['targets'] });
          }}
        />
      )}
      {removing !== null && (
        <RemoveFolderDialog key={removing.vm.uuid} item={removing} vm onClose={() => setRemoving(null)} onRemoved={() => onRemoved(removing)} />
      )}
      {asking !== null && (
        <VmConfirm
          uuid={asking.item.vm.uuid}
          name={asking.item.name}
          patch={asking.patch}
          failure={asking.failure}
          targetName={targetName}
          onDone={(changed) => {
            showVm(client, changed);
            setAsking(null);
            setChoosing(null);
            reload();
            void client.invalidateQueries({ queryKey: ['targets'] });
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

/** One quiet hint under the box of the status, with its button. */
function Hint(props: { text: string; onClick(): Promise<void> }) {
  const failureText = useFailureText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function click(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await props.onClick();
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dk-hint">
      <p className="dk-hint-text">{props.text}</p>
      <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined} onClick={() => void click()}>
        {t.vms.hide}
      </button>
      {error !== null && (
        <p className="ov-error dk-hint-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The hints under the box of the status: the introduction while it stands, the VMs that are new; „Ausblenden“ hides them. */
export function VmHints(props: { area: OverviewArea; onChanged(): void }) {
  const vms = props.area.vms;
  if (vms === undefined || (!vms.intro && vms.newNames.length === 0)) return null;
  const newUuids = props.area.items.filter(hasVm).filter((item) => item.vm.isNew).map((item) => item.vm.uuid);

  async function hide(request: { uuids: string[]; intro?: true }): Promise<void> {
    await markVmsSeen(request);
    props.onChanged();
  }

  return (
    <div className="dk-hints">
      {vms.intro && <Hint text={t.vms.intro} onClick={() => hide({ uuids: [], intro: true })} />}
      {vms.newNames.length > 0 && <Hint text={t.vms.newNames(vms.newNames)} onClick={() => hide({ uuids: newUuids })} />}
    </div>
  );
}
