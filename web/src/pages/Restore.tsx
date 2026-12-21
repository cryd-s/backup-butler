import type { Overview, RestoreFolder } from '@api';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { getOverview } from '../api.ts';
import { ContainerRestoreList } from '../components/ContainerRestoreList.tsx';
import { DeleteStatesDialog } from '../components/DeleteStatesDialog.tsx';
import { OriginalPlaceDialog } from '../components/OriginalPlaceDialog.tsx';
import { WholeContainerDialog } from '../components/WholeContainerDialog.tsx';
import { WholeVmDialog } from '../components/WholeVmDialog.tsx';
import { getRestoreFolders } from '../restore/api.ts';
import { FORMER_ENTRIES, RestoreView, statesQuery, type PickContext, type StateContext } from '../restore/RestoreView.tsx';
import { PATHS_MAX } from '../restore/selection.ts';
import { t } from '../strings.ts';
import '../styles/restore.css';
import '../styles/setup-backup.css';
import '../styles/shell.css';

/** The tabs of the page (21.12.2026): what is restored stands apart by its kind. */
const TABS = ['folders', 'docker', 'vms'] as const;
type Tab = (typeof TABS)[number];
const tabOf = (entry: RestoreFolder): Tab => (entry.vm === true ? 'vms' : entry.container === true ? 'docker' : 'folders');

/**
 * „An den alten Platz …" in the bar of what is picked: opens the dialog with what is picked at the moment of the press.
 * The dialog lies at the page, not in the bar: a bar that goes (a reload of the list) leaves it open. Locked while more
 * paths are picked than a restore takes (the bar says why).
 */
function OriginalPlaceAction(props: { ctx: PickContext; onOpen(ctx: PickContext): void }) {
  // A removed container: its files go into another folder or are downloaded, never to the old place (P45; the server refuses).
  // A VM never: its lines come back whole, into another folder (VD34); the bar is never shown for one.
  if (props.ctx.area !== undefined) return null;
  const tooMany = props.ctx.paths.length > PATHS_MAX;
  return (
    <button
      type="button"
      className="sb-btn sb-btn-quiet"
      aria-disabled={tooMany ? true : undefined}
      onClick={() => {
        if (!tooMany) props.onOpen(props.ctx);
      }}
    >
      {t.restore.toOriginal}
    </button>
  );
}

/**
 * The folder and target „Stände löschen" was opened for; the names as the view showed them (a removed folder: the
 * server's); `area` for a removed container.
 */
type Opened = Omit<StateContext, 'states' | 'reload' | 'listStale' | 'whole' | 'wholeVm'>;

/** The state „Ganzen Container zurückspielen …“ was opened for. */
interface WholeOpened { targetId: string; targetName: string; itemId: string; name: string; stateId: string; stateTime: string }

/** „Ganzen Container zurückspielen …“ beside the state: only for a container with its row (P45), for the state shown. */
function WholeAction(props: { ctx: StateContext; onOpen(opened: WholeOpened): void }) {
  const { ctx } = props;
  const whole = ctx.whole;
  if (whole === undefined) return null;
  return (
    <button
      type="button"
      className="sb-btn sb-btn-quiet"
      onClick={() =>
        props.onOpen({ targetId: ctx.targetId, targetName: ctx.targetName, itemId: ctx.itemId, name: ctx.itemName, ...whole })}
    >
      {t.docker.whole.button}
    </button>
  );
}

/** The state „Ganze VM zurückspielen …“ was opened for. */
interface WholeVmOpened { targetId: string; targetName: string; itemId: string; name: string; stateId: string }

/** „Ganze VM zurückspielen …“ beside the state: for a VM with its row and a removed one (VD33), for the state shown. */
function WholeVmAction(props: { ctx: StateContext; onOpen(opened: WholeVmOpened): void }) {
  const { ctx } = props;
  const whole = ctx.wholeVm;
  if (whole === undefined) return null;
  return (
    <button
      type="button"
      className="sb-btn sb-btn-quiet"
      onClick={() =>
        props.onOpen({ targetId: ctx.targetId, targetName: ctx.targetName, itemId: ctx.itemId, name: ctx.itemName, stateId: whole.stateId })}
    >
      {t.restore.vm.wholeButton}
    </button>
  );
}

/**
 * „Stände löschen …" beside the state. Locked, and says why, while the list shown is that of before a reload that
 * failed: the dialog would read no states and say that none remain.
 */
function DeleteStatesAction(props: { ctx: StateContext; onOpen(opened: Opened): void }) {
  const whyId = useId();
  const { ctx } = props;
  return (
    <>
      <button
        type="button"
        className="sb-btn sb-btn-quiet"
        aria-disabled={ctx.listStale ? true : undefined}
        aria-describedby={ctx.listStale ? whyId : undefined}
        onClick={() => {
          if (!ctx.listStale) {
            props.onOpen({
              targetId: ctx.targetId, targetName: ctx.targetName, itemId: ctx.itemId, itemName: ctx.itemName,
              ...(ctx.area === undefined ? {} : { area: ctx.area }),
            });
          }
        }}
      >
        {t.restore.deleteStates}
      </button>
      {ctx.listStale && (
        <span className="rs-size" id={whyId}>
          {t.restore.deleteStatesStale}
        </span>
      )}
    </>
  );
}

/**
 * Reloads the states of the folder in the target. A read still under way is not started twice: a target over the internet
 * takes one read at a time, and a second would only meet it busy.
 */
function reloadStates(client: QueryClient, opened: Opened): void {
  void client.invalidateQueries({ queryKey: statesQuery(opened.targetId, opened.itemId, opened.area).queryKey }, { cancelRefetch: false });
}

/**
 * „Stände löschen" while open. It lies beside the view, not in it: while the list is reloaded, or holds no state any
 * more, the view shows something else, and the dialog stays. It reads the same query as the view; after a reload that
 * failed it has no states (the view says why where the list was).
 */
function DeleteStates(props: { opened: Opened; onClose(): void }) {
  const { opened } = props;
  const client = useQueryClient();
  // The list the view shows; opening reads nothing more (the check reads the target fresh anyway).
  const states = useQuery({ ...statesQuery(opened.targetId, opened.itemId, opened.area), refetchOnMount: false });
  return (
    <DeleteStatesDialog
      targetId={opened.targetId}
      targetName={opened.targetName}
      itemId={opened.itemId}
      itemName={opened.itemName}
      area={opened.area}
      states={states.isError ? [] : (states.data ?? [])}
      onClose={props.onClose}
      onDeleted={() => reloadStates(client, opened)}
      onStatesChanged={() => reloadStates(client, opened)}
    />
  );
}

/**
 * Reloads the shown states whenever the server reports a change (a new overview after a run, a deletion or a
 * clean-up): right after a deletion a reload can meet the target still busy with it. Only a change the server reports
 * (the live stream makes the overview stale) loads the overview again here: not the focus of the window, not a remount;
 * each reload of the states is a read at the target. A states query that is not shown (no folder and target chosen) is
 * not read.
 */
function useStatesFollowChanges() {
  const client = useQueryClient();
  const overview = useQuery({
    queryKey: ['overview'], queryFn: getOverview, refetchOnWindowFocus: false, refetchOnMount: false, refetchOnReconnect: false,
  });
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (overview.dataUpdatedAt === 0) return;
    if (seen.current !== null && seen.current !== overview.dataUpdatedAt) {
      void client.invalidateQueries({ queryKey: ['restore', 'states'] }, { cancelRefetch: false });
    }
    seen.current = overview.dataUpdatedAt;
  }, [client, overview.dataUpdatedAt]);
  return overview;
}

/**
 * Whether the box „… dafür kurz anhalten“ is offered: the container is one the overview knows and is neither gone (P13)
 * nor off ((c) of the second order of the whole-branch review): a run that finds it off stops nobody, so the box and its
 * sentence would promise what does not happen. Running, restarting or paused (the run then says why it stops nothing).
 */
function stoppable(overview: Overview | undefined, ctx: PickContext): boolean {
  const facts = containerFacts(overview, ctx);
  return facts !== undefined && (facts.state === 'running' || facts.state === 'restarting' || facts.state === 'paused');
}

/**
 * The group the box „… dafür kurz anhalten“ names: only while the container runs (I3 of the whole-branch review). A run
 * that finds it off stops nobody, its group neither.
 */
function stoppedGroup(overview: Overview | undefined, ctx: PickContext): string[] {
  const facts = containerFacts(overview, ctx);
  return facts !== undefined && (facts.state === 'running' || facts.state === 'restarting') ? facts.group : [];
}

/** What the overview knows of the container of `ctx`; undefined for a folder, a removed container, or before it loaded. */
function containerFacts(overview: Overview | undefined, ctx: PickContext) {
  if (ctx.container !== true) return undefined;
  return overview?.areas.find((area) => area.kind === 'docker')?.items.find((one) => one.id === ctx.itemId)?.container;
}

/**
 * The page of the app: the shared view, with the place of the old folder, the removed folders and „Stände löschen".
 * Since 21.12.2026 on three tabs: „Ordner“ and „VMs“ show the view for the entries of that kind; „Docker“ shows the
 * containers as a list to tick (several are restored in one go), and from there the view for the files of one container
 * or of a removed one, with the way back to the list. A tab that is opened again starts afresh. Until the owner
 * chooses one, the first tab that holds an entry is shown (who backs up containers only lands on „Docker“).
 */
export function Restore() {
  const client = useQueryClient();
  const id = useId();
  /** The tab the owner chose; null until then. */
  const [chosenTab, setChosenTab] = useState<Tab | null>(null);
  // The list the view and the list of containers read too (same key).
  const folders = useQuery({ queryKey: ['restore', 'folders'], queryFn: getRestoreFolders, retry: false, refetchOnWindowFocus: false });
  const tab = chosenTab ?? TABS.find((one) => folders.data?.some((entry) => tabOf(entry) === one)) ?? 'folders';
  /** On „Docker“: null the list of the containers; else the entry whose files are shown (an itemId, or FORMER_ENTRIES). */
  const [dockerFiles, setDockerFiles] = useState<string | null>(null);
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const [opened, setOpened] = useState<Opened | null>(null);
  const [original, setOriginal] = useState<PickContext | null>(null);
  const [whole, setWhole] = useState<WholeOpened | null>(null);
  const [wholeVm, setWholeVm] = useState<WholeVmOpened | null>(null);
  const overview = useStatesFollowChanges();

  function close(): void {
    if (opened === null) return;
    setOpened(null);
    // A deletion may have been sent before the dialog closed, and still happen at the server.
    reloadStates(client, opened);
    void client.invalidateQueries({ queryKey: ['restore', 'former'] }, { cancelRefetch: false });
  }

  function show(next: Tab): void {
    setChosenTab(next);
    setDockerFiles(null);
  }

  /** The arrow keys, Home and End move from tab to tab and show it at once (each shows what is loaded already). */
  function onTabKey(event: React.KeyboardEvent, at: number): void {
    const to = event.key === 'ArrowRight' ? (at + 1) % TABS.length
      : event.key === 'ArrowLeft' ? (at + TABS.length - 1) % TABS.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    const next = TABS[to]!;
    show(next);
    tabRefs.current[next]?.focus();
  }

  const view = (
    <RestoreView
      // Another tab, or another entry asked for from the list of containers: the view starts afresh.
      key={tab === 'docker' ? `docker:${dockerFiles ?? ''}` : tab}
      formerFolders
      only={tab}
      {...(tab === 'docker' && dockerFiles !== null ? { startWith: dockerFiles } : {})}
      pickAction={(ctx) => <OriginalPlaceAction ctx={ctx} onOpen={setOriginal} />}
      stateAction={(ctx) => (
        <>
          <DeleteStatesAction ctx={ctx} onOpen={setOpened} />
          <WholeAction ctx={ctx} onOpen={setWhole} />
          <WholeVmAction ctx={ctx} onOpen={setWholeVm} />
        </>
      )}
    />
  );

  return (
    <>
      <h1 className="shell-title">{t.restore.title}</h1>
      <div className="rs-tabs" role="tablist" aria-label={t.restorePage.tabs.label}>
        {TABS.map((one, at) => (
          <button
            key={one}
            ref={(element) => {
              tabRefs.current[one] = element;
            }}
            type="button"
            role="tab"
            id={`${id}-tab-${one}`}
            className="rs-tab"
            aria-selected={tab === one}
            aria-controls={`${id}-panel`}
            tabIndex={tab === one ? 0 : -1}
            onClick={() => show(one)}
            onKeyDown={(event) => onTabKey(event, at)}
          >
            {t.restorePage.tabs[one]}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tab}`}>
        {tab === 'docker' && dockerFiles === null ? (
          <ContainerRestoreList onFiles={setDockerFiles} onFormer={() => setDockerFiles(FORMER_ENTRIES)} />
        ) : (
          <>
            {tab === 'docker' && (
              <button type="button" className="sb-btn sb-btn-quiet rs-back" onClick={() => setDockerFiles(null)}>
                {t.restorePage.containers.back}
              </button>
            )}
            {view}
          </>
        )}
      </div>
      {opened !== null && <DeleteStates opened={opened} onClose={close} />}
      {original !== null && (
        <OriginalPlaceDialog
          ctx={original}
          stoppable={stoppable(overview.data, original)}
          group={stoppedGroup(overview.data, original)}
          onClose={() => setOriginal(null)}
        />
      )}
      {whole !== null && (
        <WholeContainerDialog
          {...whole}
          onClose={() => setWhole(null)}
          // The dialog says that it runs; the page follows a restore that runs through the live stream (RestoreView).
          onStarted={() => undefined}
        />
      )}
      {wholeVm !== null && (
        <WholeVmDialog
          {...wholeVm}
          onClose={() => setWholeVm(null)}
          // As for a container: the page follows the run through the live stream (RestoreView).
          onStarted={() => undefined}
        />
      )}
    </>
  );
}
