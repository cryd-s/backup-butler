import type { EntriesResponse, RunDetail, StateRoot, StateView, TargetKind } from '@api';
import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiFailure, getTargets } from '../api.ts';
import { useLiveRun } from '../events.ts';
import { formatBytes, formatStateSize, formatStateTime } from '../format.ts';
import { t } from '../strings.ts';
import { downloadUrl, getEntries, getFormerFolders, getRestoreFolders, getStateRoots, getStates, searchState } from './api.ts';
import { childPath, EntryList } from './EntryList.tsx';
import { APP_HOST, type RestoreHost, useRestoreHost } from './host.tsx';
import { NewFolderDialog } from './NewFolderDialog.tsx';
import { RestoreProgress } from './RestoreProgress.tsx';
import { SearchResults } from './SearchResults.tsx';
import { canDownload, PATHS_MAX, pathsToSend, pickable, togglePicked, type Picked } from './selection.ts';
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/restore.css';

// The page „Wiederherstellen", shared with the program for the PC (3b): which folder, from which target, which state;
// the folder of the state down to single files, the search in it, and what can be done with what is ticked. Every
// read has its own key in TanStack Query (folder, target, state, path, text): an answer that comes late for a choice
// no longer shown changes nothing on screen (Lehre 4). No read is tried again by itself, also not when the window
// regains focus (each is a read at the target's gate): the owner can, with „Erneut versuchen", or choose another target.
// The state shown is the one chosen (at first the newest, then pinned): a reloaded list never swaps it silently, and
// what is ticked belongs to exactly that target, folder and state.

/**
 * A folder, a target and its states: what „Stände löschen" works on. `listStale`: the last reload of the list failed;
 * the states shown are those of before, and nothing may be deleted from them.
 */
export interface StateContext {
  targetId: string; targetName: string; itemId: string; itemName: string; states: StateView[]; listStale: boolean; reload(): void;
  /**
   * A removed container (P46): every call of its entry carries `area: 'docker'`; a removed VM (Etappe 5): `area: 'vms'`.
   * Absent for everything else.
   */
  area?: 'docker' | 'vms';
  /**
   * A container with its row (not removed, P45) and the state shown: „Ganzen Container zurückspielen …“ is offered for
   * exactly this state. Absent otherwise.
   */
  whole?: { stateId: string; stateTime: string };
  /**
   * A VM, with its row or removed (VD33), and the state shown: „Ganze VM zurückspielen …“ is offered for exactly this
   * state. Absent otherwise.
   */
  wholeVm?: { stateId: string; stateTime: string };
}
/** What is ticked in one state, for the dialogs that restore it. `paths`: [] the whole folder. */
export interface PickContext extends StateContext {
  stateId: string; stateTime: string; place: string; paths: string[]; picked: Picked[]; started(runId: string): void;
  /**
   * A container (Etappe 4): the saved path the paths are relative to (then also `place`); a VM (Etappe 5): the line of
   * its top level, fetched whole. Absent for a folder.
   */
  root?: string;
  /** The state is that of a container. */
  container?: true;
}

/** The kinds of target that go over the internet: their first opening can take minutes. */
const INTERNET_KINDS: readonly TargetKind[] = ['storagebox', 'sftp', 'onedrive', 'gdrive', 's3'];
/** A search waits this long after the last key. */
const SEARCH_QUIET_MS = 400;
/** The characters a search needs, and the most it takes (server: SEARCH_MIN_CHARS, SEARCH_QUERY_MAX). */
const SEARCH_MIN = 3;
const SEARCH_MAX = 200;
/** The value of „Entfernte Einträge …" in „Was"; no id of a folder can be it. */
const FORMER = '/former';
/** For `startWith`: the removed entries, in place of an entry of the app. */
export const FORMER_ENTRIES = FORMER;
/** No read of the restore is repeated when the window regains focus: each one is a read at the target's gate. */
const READ_ONCE = { retry: false, refetchOnWindowFocus: false } as const;

/** The typed text without control characters: the server takes none in a search. */
function typedSearch(text: string): string {
  return text.replace(/\p{Cc}/gu, '');
}

/** The text a search sends, or null while it is too short. */
function searchable(text: string): string | null {
  const wanted = typedSearch(text).normalize('NFC').trim();
  const length = [...wanted].length;
  return length < SEARCH_MIN || length > SEARCH_MAX ? null : wanted;
}

/** What is picked, in words for the dialogs: „2 Dateien", „1 Datei und 1 Ordner", „Alles" for the whole folder. */
export function selectionText(picked: Picked[], paths: string[], host: RestoreHost = APP_HOST): string {
  if (paths.length === 0) return host.texts.everything;
  const folders = picked.filter((one) => one.type === 'dir').length;
  return host.texts.selection(picked.length - folders, folders);
}

/**
 * A failure of a request at a target, in the words of this page: never the old texts of the codes that speak of a disk
 * or of removing a folder. `read`: a read of the target on the page (states, a folder, the search), whose 504 is the
 * target's; `dialog`: a request of a dialog, which lies above the page and its states.
 */
export function targetFailureText(failure: ApiFailure, target: string, where: 'read' | 'dialog', host: RestoreHost = APP_HOST): string {
  const { texts } = host;
  if (failure.code === 'target_unreachable') return where === 'dialog' ? texts.unreachableLater(target) : texts.unreachable(target);
  if (failure.code === 'target_timed_out' || (where === 'read' && failure.code === 'timed_out')) return texts.timedOut(target);
  if (failure.code === 'target_busy') return texts.busy(target);
  // The program (Etappe 8): a disk file larger than the free space of the drive, with both sizes; without them the code's sentence.
  if (
    failure.code === 'program_space_short' && texts.spaceShort !== undefined
    && typeof failure.neededBytes === 'number' && typeof failure.freeBytes === 'number'
  ) {
    return texts.spaceShort(formatBytes(failure.neededBytes), formatBytes(failure.freeBytes));
  }
  return host.errorText(failure.code, failure.retryAfterSeconds);
}

/** The sentence of a failed read: of a target by its name, of anything else (the folders, the targets) by its code. */
function readFailureText(error: unknown, target: string | null, host: RestoreHost): string {
  const failure = error instanceof ApiFailure ? error : new ApiFailure(0, 'unknown');
  return target === null ? host.errorText(failure.code, failure.retryAfterSeconds) : targetFailureText(failure, target, 'read', host);
}

/** A failed read with the button to try it again. */
function Problem(props: { error: unknown; target: string | null; onRetry(): void }) {
  const host = useRestoreHost();
  return (
    <div className="rs-failure" role="alert">
      <p>{readFailureText(props.error, props.target, host)}</p>
      <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onRetry}>
        {t.common.retry}
      </button>
    </div>
  );
}

/** The same box for a list beside this view (the containers of the tab „Docker“). */
export const ReadProblem = Problem;

/** A labelled choice; `placeholder`: an empty first option, shown while nothing listed is chosen. */
function Choice(props: { label: string; value: string; onChange(value: string): void; placeholder?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <div className="rs-choice">
      <label className="rs-choice-label" htmlFor={id}>
        {props.label}
      </label>
      <select id={id} className="rs-select" value={props.value} onChange={(event) => props.onChange(event.target.value)}>
        {props.placeholder === true && <option value="">{t.log.none}</option>}
        {props.children}
      </select>
    </div>
  );
}

/**
 * Whether another folder of the list has the same name: then both show their path („Name · Pfad“). In the program the
 * states of every computer come together; in the app two folders of the same name are possible too (only the same path
 * is refused), and they show their path on purpose, as „Entfernte Einträge“ does.
 */
const sameName = (list: { name: string }[], name: string): boolean => list.filter((one) => one.name === name).length > 1;

const byNewest = (a: StateView, b: StateView): number =>
  Date.parse(b.time) - Date.parse(a.time) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The one query of the states of a folder in a target, newest first: this view and „Stände löschen" read and reload the
 * same list. `area`: 'docker' for a removed container (P46), 'vms' for a removed VM, and then part of the key.
 */
export function statesQuery(targetId: string, itemId: string, area?: 'docker' | 'vms') {
  return {
    queryKey: area === undefined ? ['restore', 'states', targetId, itemId] : ['restore', 'states', targetId, itemId, area],
    queryFn: () => (area === undefined ? getStates(targetId, itemId) : getStates(targetId, itemId, area)),
    ...READ_ONCE,
    select: (answer: { states: StateView[] }) => [...answer.states].sort(byNewest),
  } as const;
}

/** What is ticked and shown inside one state; it belongs to exactly the target, folder and state of `key`. */
interface Inside {
  key: string; path: string; picked: Picked[]; searchText: string; query: string | null;
  /** A container: the saved path opened (null: the top level); a folder: always null. */
  root: string | null;
  /** The question „Deine Auswahl … verfällt. Weiter?“ is shown. */
  leaving: boolean;
}
const freshInside = (key: string): Inside => ({ key, path: '/', picked: [], searchText: '', query: null, root: null, leaving: false });

/**
 * The line of a top level: the saved path, or „Beschreibung und Vorlage“; of a VM the path of a disk file, or the name of
 * one of its small files.
 */
function rootName(one: StateRoot): string {
  switch (one.kind) {
    case 'meta': return t.docker.restore.meta;
    case 'vm_description': return t.restore.vm.roots.description;
    case 'vm_nvram': return t.restore.vm.roots.nvram;
    case 'vm_tpm': return t.restore.vm.roots.tpm;
    default: return one.path;
  }
}

/** The small files of a VM's state (description, NVRAM, TPM state): download and another folder, never the old place. */
const isVmSmall = (one: StateRoot): boolean => one.kind === 'vm_description' || one.kind === 'vm_nvram' || one.kind === 'vm_tpm';

/** The order of „Was": the folders, then the containers, then the VMs (each group in the order the server sent). */
const kindRank = (one: { container?: true; vm?: true }): number => (one.vm === true ? 2 : one.container === true ? 1 : 0);

/** The run a progress view follows, with the names it shows. */
interface Followed { runId: string; itemName: string; targetName: string }

export function RestoreView(props: {
  /** App: „Stände löschen …"; 3b: nothing. */
  stateAction?(ctx: StateContext): ReactNode;
  /** App: „An den alten Platz …"; 3b: nothing. */
  pickAction?(ctx: PickContext): ReactNode;
  /** App: „Entfernte Einträge …" in „Was"; 3b: false. */
  formerFolders: boolean;
  /**
   * 3b: the run started last for this target (ProgramState.lastRun), shown while the page follows no run, as after a
   * reload, with the name of the target it belongs to; the folder's name comes from the run. App: none.
   */
  lastRun?: { runId: string; targetName: string } | null;
  /**
   * App, since 21.12.2026: folders, containers and VMs stand on a tab each, and the view offers only the entries of
   * that kind, among the removed ones too; a container or a VM is then called by its plain name. 3b: nothing (one list).
   */
  only?: 'folders' | 'docker' | 'vms';
  /** App: the entry chosen when the view opens (an itemId, or FORMER_ENTRIES); after that the owner's choice counts. */
  startWith?: string;
}): React.JSX.Element {
  const host = useRestoreHost();
  const texts = host.texts;
  const client = useQueryClient();
  const barId = useId();
  const live = useLiveRun();
  const [what, setWhat] = useState<string | null>(props.startWith ?? null);
  const [formerTarget, setFormerTarget] = useState('');
  const [formerItem, setFormerItem] = useState<string | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  /** The state chosen, with the target and folder it belongs to. */
  const [pin, setPin] = useState<{ targetId: string; itemId: string; stateId: string } | null>(null);
  const [insideState, setInsideState] = useState<Inside>(() => freshInside(''));
  const [progress, setProgress] = useState<Followed | null>(null);
  const [newFolder, setNewFolder] = useState<PickContext | null>(null);

  const folders = useQuery({ queryKey: ['restore', 'folders'], queryFn: getRestoreFolders, ...READ_ONCE });
  const { only } = props;
  /** Of the kind this view is for (`only`); without it, every entry. */
  const ofKind = (one: { container?: true; vm?: true }): boolean =>
    only === undefined || (only === 'vms' ? one.vm === true : only === 'docker' ? one.container === true : one.container !== true && one.vm !== true);
  // The containers come after the folders, the VMs after the containers (each group in the order the server sent).
  const folderList = (folders.data ?? []).filter(ofKind).sort((a, b) => kindRank(a) - kindRank(b));
  /** A container or a VM by its name and kind; a folder by its name. On a tab of its own the kind is said already. */
  const optionName = (one: { name: string; container?: true; vm?: true }): string =>
    only !== undefined ? one.name
      : one.vm === true ? t.restore.vm.label(one.name) : one.container === true ? t.docker.row.nameWithKind(one.name) : one.name;
  // Nothing is chosen before the list is there; then the owner's choice while it is listed, else the first folder.
  const chosenWhat = folders.data === undefined
    ? null
    : what !== null && (what === FORMER ? props.formerFolders : folderList.some((one) => one.itemId === what))
      ? what
      : folderList[0]?.itemId ?? (props.formerFolders ? FORMER : null);
  const former = chosenWhat === FORMER;
  const appFolder = former ? undefined : folderList.find((one) => one.itemId === chosenWhat);

  const allTargets = useQuery({ queryKey: ['targets'], queryFn: getTargets, ...READ_ONCE, enabled: former });
  const formerTargetView = former ? allTargets.data?.find((one) => one.id === formerTarget) : undefined;
  const formerList = useQuery({
    queryKey: ['restore', 'former', formerTarget],
    queryFn: () => getFormerFolders(formerTarget),
    ...READ_ONCE,
    enabled: formerTargetView !== undefined,
  });
  /** The removed entries of the target named, of this view's kind; undefined until they are read. */
  const formerEntries = formerList.data?.filter(ofKind);
  const formerFolder = formerTargetView === undefined
    ? undefined
    : formerEntries?.find((one) => one.itemId === formerItem) ?? formerEntries?.[0];

  // The folder and the target whose states are shown.
  let target: { id: string; name: string; kind: TargetKind } | undefined;
  let folder: { itemId: string; name: string; path: string } | undefined;
  let isContainer = false;
  let isVm = false;
  /** 'docker': a removed container, whose every call carries the area (P46); 'vms': a removed VM, likewise. */
  let area: 'docker' | 'vms' | undefined;
  if (appFolder !== undefined) {
    target = appFolder.targets.find((one) => one.id === from) ?? appFolder.targets[0];
    folder = target === undefined ? undefined : { itemId: appFolder.itemId, name: appFolder.name, path: appFolder.path };
    isContainer = appFolder.container === true;
    isVm = appFolder.vm === true;
  } else if (formerTargetView !== undefined && formerFolder !== undefined) {
    target = formerTargetView;
    folder = { itemId: formerFolder.itemId, name: formerFolder.name, path: formerFolder.path };
    isContainer = formerFolder.container === true;
    isVm = formerFolder.vm === true;
    if (isContainer) area = 'docker';
    else if (isVm) area = 'vms';
  }
  /** The state has a top level of lines (a container's saved paths; a VM's disk files and small files). */
  const hasRoots = isContainer || isVm;
  const targetId = target?.id ?? '';
  const itemId = folder?.itemId ?? '';
  const { queryKey: statesKey, ...statesOptions } = statesQuery(targetId, itemId, area);
  const states = useQuery({ queryKey: statesKey, ...statesOptions, enabled: folder !== undefined });
  const stateList = states.data ?? [];
  // The state chosen for this folder and target; before any, the newest (pinned right after it is shown).
  const pinned = pin !== null && pin.targetId === targetId && pin.itemId === itemId ? pin.stateId : null;
  const state = pinned === null ? stateList[0] : stateList.find((one) => one.id === pinned);
  /** The chosen state is not in the reloaded list: nothing of it is shown until another is chosen. */
  const gone = pinned !== null && states.data !== undefined && stateList.length > 0 && state === undefined;
  const stateId = state?.id ?? '';
  const firstId = stateList[0]?.id;
  useEffect(() => {
    if (pinned === null && firstId !== undefined && folder !== undefined) setPin({ targetId, itemId, stateId: firstId });
  }, [pinned, firstId, folder, targetId, itemId]);

  // Ticks, folder shown and search belong to the target, folder and state shown: another one, by whatever cause, starts
  // afresh, and ticks of another state can never reach a dialog.
  const identity = `${targetId}\n${itemId}\n${stateId}`;
  const inside = insideState.key === identity ? insideState : freshInside(identity);
  // Dropped at once, so that coming back to a state never brings its old ticks back.
  if (insideState.key !== identity) setInsideState(inside);
  function update(change: (current: Inside) => Partial<Inside>): void {
    setInsideState((previous) => {
      const base = previous.key === identity ? previous : freshInside(identity);
      return { ...base, ...change(base) };
    });
  }
  const { path, picked, searchText, query, leaving } = inside;

  // A container or a VM: the top level of the state (saved paths; disk files and small files), read once per state; the
  // folders never ask it.
  const roots = useQuery({
    queryKey: ['restore', 'roots', targetId, itemId, stateId],
    // The program lists no removed container and no removed VM (formerFolders false): its own route never needs the area.
    queryFn: () => (area === undefined ? (host.roots ?? getStateRoots)(itemId, targetId, stateId) : getStateRoots(itemId, targetId, stateId, area)),
    ...READ_ONCE,
    enabled: hasRoots && state !== undefined,
  });
  const rootShown = hasRoots ? roots.data?.roots.find((one) => one.path === inside.root) : undefined;
  /** What is sent as `root`: only a container or a VM with a line of its top level opened. */
  const root = rootShown?.path;
  /**
   * The line shown has a tree to click through: a folder of the saved paths, not a file and not the description. A line
   * of a VM never has one: it comes back whole (VD34).
   */
  const treeShown = !hasRoots || (rootShown !== undefined && rootShown.kind === 'path' && rootShown.type === 'dir');

  // A search starts once the typing stopped; a text too short ends it at once.
  useEffect(() => {
    const wanted = searchable(searchText);
    if (wanted === null) {
      if (query !== null) update(() => ({ query: null }));
      return;
    }
    const timer = setTimeout(() => update(() => ({ query: wanted })), SEARCH_QUIET_MS);
    return () => clearTimeout(timer);
    // The search text of this state; `update` is that of the current state.
  }, [searchText, identity]);

  // A restore that runs, also one started elsewhere, after a reload of the page or from a dialog closed before its
  // answer: followed on the page, unless the page follows one of its own that has not ended.
  const liveRestore = live?.restore === undefined ? null : { runId: live.id, itemName: live.restore.itemName, targetName: live.restore.targetName };
  useEffect(() => {
    if (liveRestore === null) return;
    setProgress((current) => {
      if (current !== null && current.runId === liveRestore.runId) return current;
      const ended = current === null || client.getQueryData<RunDetail>(['runs', current.runId])?.result != null;
      return ended ? liveRestore : current;
    });
  }, [liveRestore?.runId]);

  // The program after a reload: the page follows no run, and the run started last for this target is shown, running
  // or ended. A restore started here replaces it; one that runs is followed with the names of the live stream.
  const lastRun = props.lastRun ?? null;
  useEffect(() => {
    if (lastRun === null) return;
    setProgress((current) => current ?? { runId: lastRun.runId, itemName: '', targetName: lastRun.targetName });
  }, [lastRun?.runId]);

  const entriesKey = (at: string) => ['restore', 'entries', targetId, itemId, stateId, root ?? '', at];
  // Etappe 13 (B3): a folder the page left ends its read (its signal), and a state never changes: a folder read once is
  // not read again while the page keeps it.
  const entries = useInfiniteQuery({
    queryKey: entriesKey(path),
    queryFn: ({ pageParam, signal }) => getEntries(targetId, itemId, stateId, path, pageParam, root, area, signal),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.entries.length, 0);
      return loaded < last.total && last.entries.length > 0 ? loaded : undefined;
    },
    ...READ_ONCE,
    staleTime: Infinity,
    enabled: state !== undefined && treeShown && (!hasRoots || root !== undefined) && query === null,
  });
  // A search another replaced, or one the page left, is ended: its query has no observer and its signal aborts.
  const search = useQuery({
    queryKey: ['restore', 'search', targetId, itemId, stateId, root ?? '', query],
    queryFn: ({ signal }) =>
      root === undefined
        ? searchState(targetId, itemId, stateId, query ?? '', signal)
        : area === undefined
          ? searchState(targetId, itemId, stateId, query ?? '', signal, root)
          : searchState(targetId, itemId, stateId, query ?? '', signal, root, area),
    ...READ_ONCE,
    enabled: state !== undefined && treeShown && (!hasRoots || root !== undefined) && query !== null,
  });

  // The top of the folder, to know whether everything in it is ticked: the listing shown, or the one loaded before. Only
  // ticks that are among its entries count.
  const top = path === '/' ? entries.data : client.getQueryData<InfiniteData<EntriesResponse>>(entriesKey('/'));
  const topEntries = top?.pages.flatMap((page) => page.entries) ?? [];
  const topPaths = new Set(topEntries.filter((entry) => pickable(entry.name)).map((entry) => childPath('/', entry.name)));
  const topTotal = top?.pages[0]?.total ?? 0;
  const paths = pathsToSend(picked, {
    total: topTotal - (topEntries.length - topPaths.size),
    truncated: top === undefined || (top.pages[0]?.truncated ?? true),
    inTop: picked.filter((one) => topPaths.has(one.path)).length,
  });

  const stateCtx: StateContext | null = target === undefined || folder === undefined
    ? null
    : {
      targetId, targetName: target.name, itemId, itemName: folder.name, states: stateList, listStale: states.isError,
      reload: () => void client.invalidateQueries({ queryKey: statesKey }, { cancelRefetch: false }),
      ...(area === undefined ? {} : { area }),
      // Only a container with its row, and only the state shown (not one gone from a reloaded list). Never in the
      // program (host.whole false): it fetches the files of a container or a VM only into a new folder.
      ...(host.whole !== false && appFolder?.container === true && state !== undefined && !gone ? { whole: { stateId: state.id, stateTime: state.time } } : {}),
      // A VM with its row or removed (VD33), and only the state shown.
      ...(host.whole !== false && isVm && state !== undefined && !gone ? { wholeVm: { stateId: state.id, stateTime: state.time } } : {}),
    };
  const containerCtx = (): Pick<PickContext, 'root' | 'container'> =>
    hasRoots && root !== undefined ? { root, ...(isContainer ? { container: true as const } : {}) } : {};
  const pickCtx: PickContext | null = stateCtx === null || state === undefined || folder === undefined || paths === null
    ? null
    : {
      ...stateCtx, stateId, stateTime: state.time, place: root ?? folder.path, paths, picked, ...containerCtx(),
      started: (runId) => setProgress({ runId, itemName: stateCtx.itemName, targetName: stateCtx.targetName }),
    };
  /** A saved path that is a file, „Beschreibung und Vorlage“, and every line of a VM: the whole of it, nothing ticked. */
  const wholeCtx: PickContext | null = stateCtx === null || state === undefined || folder === undefined || root === undefined
    ? null
    : {
      ...stateCtx, stateId, stateTime: state.time, place: root, paths: [], picked: [], ...containerCtx(),
      started: (runId) => setProgress({ runId, itemName: stateCtx.itemName, targetName: stateCtx.targetName }),
    };

  const now = new Date();
  const loadingText = (name: string, kind: TargetKind) => (INTERNET_KINDS.includes(kind) ? texts.opening(name) : texts.openingHere);
  const toggle = (entry: Picked) => update((current) => ({ picked: togglePicked(current.picked, entry) }));

  // „Was"
  const choices: ReactNode[] = [];
  if (folders.data !== undefined && chosenWhat !== null) {
    choices.push(
      <Choice
        key="what"
        label={texts.what}
        value={chosenWhat}
        onChange={(value) => {
          setWhat(value);
          setFrom(null);
          setFormerTarget('');
          setFormerItem(null);
        }}
      >
        {folderList.map((one) => (
          <option key={one.itemId} value={one.itemId}>
            {one.container === true || one.vm === true
              ? optionName(one)
              : sameName(folderList.filter((other) => kindRank(other) === 0), one.name) ? texts.folderOption(one.name, one.path) : one.name}
          </option>
        ))}
        {props.formerFolders && <option value={FORMER}>{texts.former}</option>}
      </Choice>,
    );
  }
  if (former && allTargets.data !== undefined) {
    choices.push(
      <Choice
        key="former-target"
        label={texts.formerTarget}
        value={formerTarget}
        placeholder
        onChange={(value) => {
          setFormerTarget(value);
          setFormerItem(null);
        }}
      >
        {allTargets.data.map((one) => (
          <option key={one.id} value={one.id}>
            {one.name}
          </option>
        ))}
      </Choice>,
    );
  }
  if (former && formerTargetView !== undefined && formerEntries !== undefined && formerFolder !== undefined) {
    choices.push(
      <Choice key="former-folder" label={texts.formerEntry} value={formerFolder.itemId} onChange={setFormerItem}>
        {formerEntries.map((one) => (
          <option key={one.itemId} value={one.itemId}>
            {/* A removed container or VM by its name and kind: its first saved path says less than the name. */}
            {one.container === true || one.vm === true ? optionName(one) : texts.formerOption(one.name, one.path)}
          </option>
        ))}
      </Choice>,
    );
  }
  if (appFolder !== undefined && target !== undefined) {
    choices.push(
      <Choice key="from" label={texts.from} value={target.id} onChange={setFrom}>
        {appFolder.targets.map((one) => (
          <option key={one.id} value={one.id}>
            {one.name}
          </option>
        ))}
      </Choice>,
    );
  }
  if (folder !== undefined && stateList.length > 0) {
    choices.push(
      <Choice
        key="state"
        label={texts.state}
        value={state?.id ?? ''}
        placeholder={state === undefined}
        onChange={(value) => {
          if (value !== '') setPin({ targetId, itemId, stateId: value });
        }}
      >
        {stateList.map((one) => (
          <option key={one.id} value={one.id}>
            {texts.stateLabel(formatStateTime(one.time, now, 'list'), one.sizeBytes === null ? t.log.none : formatStateSize(one.sizeBytes))}
          </option>
        ))}
      </Choice>,
    );
  }

  // What stands below the choices: why nothing more can be shown yet, or the state.
  let below: ReactNode = null;
  if (folders.data === undefined) {
    below = folders.isError
      ? <Problem error={folders.error} target={null} onRetry={() => void folders.refetch()} />
      : <p className="rs-note">{host.loadingFolders ?? texts.openingHere}</p>;
  } else if (folderList.length === 0 && !props.formerFolders && texts.noFolders !== undefined) {
    below = <p className="rs-note">{texts.noFolders}</p>;
  } else if (appFolder !== undefined && appFolder.targets.length === 0) {
    below = <p className="rs-note">{texts.noTargets}</p>;
  } else if (former) {
    if (allTargets.isError) below = <Problem error={allTargets.error} target={null} onRetry={() => void allTargets.refetch()} />;
    else if (formerTargetView !== undefined && formerList.data === undefined) {
      below = formerList.isError
        ? <Problem error={formerList.error} target={formerTargetView.name} onRetry={() => void formerList.refetch()} />
        : <p className="rs-note" role="status">{loadingText(formerTargetView.name, formerTargetView.kind)}</p>;
    } else if (formerTargetView !== undefined && formerEntries?.length === 0) {
      below = <p className="rs-note">{texts.noFormer}</p>;
    }
  }
  if (below === null && target !== undefined && folder !== undefined) {
    // Only without any list the failure stands in its place; a list already shown stays (below, with a sentence why it
    // may be old).
    if (states.data === undefined) {
      below = states.isError
        ? <Problem error={states.error} target={target.name} onRetry={() => void states.refetch()} />
        : <p className="rs-note" role="status">{loadingText(target.name, target.kind)}</p>;
    } else if (stateList.length === 0) {
      below = <p className="rs-note">{texts.noStates}</p>;
    }
  }

  let content: ReactNode = null;
  if (below === null && target !== undefined && folder !== undefined && stateCtx !== null) {
    const shownName = root ?? folder.name;
    const short = searchText.trim() !== '' && searchable(searchText) === null;
    const stale = states.isError
      ? (
        <div className="rs-failure" role="alert">
          <p>{texts.statesStale}</p>
          <p>{readFailureText(states.error, target.name, host)}</p>
          {/* Locked while the list is read: a second read would only meet the target busy with the first. */}
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={states.isFetching ? true : undefined}
            onClick={() => {
              if (!states.isFetching) void states.refetch({ cancelRefetch: false });
            }}
          >
            {t.common.retry}
          </button>
        </div>
      )
      : null;
    /** Back to the saved paths; with ticks it asks first, as they hold only inside one saved path (ED23). */
    const backRow: ReactNode = hasRoots && root !== undefined
      ? (
        <div>
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            onClick={() => {
              if (picked.length > 0) update(() => ({ leaving: true }));
              else update(() => ({ root: null, path: '/', searchText: '', query: null, leaving: false }));
            }}
          >
            {t.deleteStates.back}
          </button>
          {leaving && (
            <div className="rs-failure" role="alert">
              <p>{t.docker.restore.changeRoot(root)}</p>
              <button
                type="button"
                className="sb-btn sb-btn-main"
                onClick={() => update(() => ({ root: null, path: '/', picked: [], searchText: '', query: null, leaving: false }))}
              >
                {t.deleteStates.next}
              </button>
              <button type="button" className="sb-btn sb-btn-quiet" onClick={() => update(() => ({ leaving: false }))}>
                {t.common.cancel}
              </button>
            </div>
          )}
        </div>
      )
      : null;
    let shown: ReactNode = null;
    if (gone || state === undefined) {
      shown = <p className="rs-note">{texts.stateGone}</p>;
    } else if (hasRoots && rootShown === undefined) {
      // The top level of a container: its saved paths, and „Beschreibung und Vorlage“. Of a VM: its disk files, then the
      // sentence on its secrets above „Beschreibung“, „Start-Einstellungen (NVRAM)“ and „TPM-Zustand“.
      const rootRow = (one: StateRoot) => (
        <li key={one.path} className="rs-entry">
          <span aria-hidden="true" />
          <button
            type="button"
            className="rs-open rs-name"
            onClick={() => update(() => ({ root: one.path, path: '/', picked: [], searchText: '', query: null, leaving: false }))}
          >
            {rootName(one)}
          </button>
          <span className="rs-size">{one.type === 'dir' && !isVm ? texts.folder : ''}</span>
        </li>
      );
      const small = isVm ? (roots.data?.roots.filter(isVmSmall) ?? []) : [];
      shown = roots.data !== undefined
        ? (
          <div className="rs-box">
            <ul className="it-list rs-list">{roots.data.roots.filter((one) => !isVmSmall(one)).map(rootRow)}</ul>
            {small.length > 0 && (
              <>
                <p className="rs-hint">{t.restore.vm.secretsNote}</p>
                <ul className="it-list rs-list">{small.map(rootRow)}</ul>
              </>
            )}
          </div>
        )
        : roots.isError
          ? <Problem error={roots.error} target={target.name} onRetry={() => void roots.refetch()} />
          : <p className="rs-note" role="status">{texts.openingHere}</p>;
    } else if (hasRoots && !treeShown && rootShown !== undefined && wholeCtx !== null) {
      // A saved path that is a file, and the description with the template: download, or into another folder; never to
      // the old place from here (the description lay in /dev/shm, a file only with the whole container). A disk file of a
      // VM only into another folder, without empty parts (VD34: no 100 GB through the browser); its small files as the
      // description of a container.
      const disk = rootShown.kind === 'vm_disk';
      // The program (Etappe 8) says its own sentences: the size, when its route named one (StateRoot.sizeBytes),
      // and that a disk file is never downloaded; the app's sentence names the app.
      const diskSize = rootShown.sizeBytes;
      shown = (
        <>
          {backRow}
          <p className="rs-note">{rootName(rootShown)}</p>
          {rootShown.kind === 'meta' && <p className="rs-hint">{t.docker.restore.metaWarning}</p>}
          {isVmSmall(rootShown) && <p className="rs-hint">{t.restore.vm.secretsNote}</p>}
          {disk && texts.diskNoDownload === undefined && <p className="rs-hint">{t.restore.vm.diskOnlyOther}</p>}
          {disk && texts.diskSize !== undefined && typeof diskSize === 'number' && <p className="rs-hint">{texts.diskSize(formatBytes(diskSize))}</p>}
          {disk && texts.diskNoDownload !== undefined && <p className="rs-hint">{texts.diskNoDownload}</p>}
          <div className="rs-bar" role="group" aria-label={rootName(rootShown)}>
            {disk ? null : host.downloadLockedWhileRestoring === true && live?.restore !== undefined ? (
              <a className="sb-btn sb-btn-quiet" role="link" aria-disabled="true" tabIndex={0}>{texts.download}</a>
            ) : (
              <a className="sb-btn sb-btn-quiet" href={downloadUrl(targetId, itemId, stateId, '/', rootShown.path, area)} target="_blank" rel="noopener noreferrer">
                {texts.download}
              </a>
            )}
            <button type="button" className="sb-btn sb-btn-main" onClick={() => setNewFolder(wholeCtx)}>
              {texts.toFolder}
            </button>
          </div>
        </>
      );
    } else {
      let listing: ReactNode;
      if (query !== null) {
        listing = search.data !== undefined
          ? <SearchResults answer={search.data} itemName={shownName} stateTime={state.time} picked={picked} onToggle={toggle} />
          : search.isError
            ? <Problem error={search.error} target={target.name} onRetry={() => void search.refetch()} />
            : <p className="rs-note" role="status">{texts.openingHere}</p>;
      } else if (entries.data !== undefined) {
        const pages = entries.data.pages;
        listing = (
          <>
            <EntryList
              itemName={shownName}
              path={path}
              entries={pages.flatMap((page) => page.entries)}
              total={pages[0]?.total ?? 0}
              truncated={pages[0]?.truncated ?? false}
              picked={picked}
              onToggle={toggle}
              onSelectAll={(all, next) =>
                update((current) => {
                  const rest = current.picked.filter((one) => !all.some((entry) => entry.path === one.path));
                  return { picked: next ? [...rest, ...all] : rest };
                })}
              onOpen={(to) => update(() => ({ path: to }))}
              more={{ offered: entries.hasNextPage, loading: entries.isFetchingNextPage, onMore: () => void entries.fetchNextPage() }}
            />
            {entries.isFetchNextPageError && !entries.isFetchingNextPage && (
              <p className="rs-error" role="alert">
                {readFailureText(entries.error, target.name, host)}
              </p>
            )}
          </>
        );
      } else if (entries.isError) {
        listing = <Problem error={entries.error} target={target.name} onRetry={() => void entries.refetch()} />;
      } else {
        listing = <p className="rs-note" role="status">{texts.openingHere}</p>;
      }

      const tooMany = paths !== null && paths.length > PATHS_MAX;
      const downloadable = canDownload(picked);
      // The program, a target over the internet: a restore that runs holds its only place (host.downloadLockedWhileRestoring).
      const downloadBusy = host.downloadLockedWhileRestoring === true && live?.restore !== undefined;
      shown = (
        <>
          {backRow}
          <div className="rs-search">
            <label className="rs-choice-label" htmlFor={`${barId}-search`}>
              {texts.search}
            </label>
            <input
              id={`${barId}-search`}
              className="auth-input"
              type="search"
              maxLength={SEARCH_MAX}
              autoComplete="off"
              value={searchText}
              aria-describedby={short ? `${barId}-short` : undefined}
              onChange={(event) => {
                const typed = typedSearch(event.target.value);
                update(() => ({ searchText: typed }));
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                const wanted = searchable(searchText);
                update(() => ({ query: wanted }));
              }}
            />
            {short && (
              <p className="rs-search-hint" id={`${barId}-short`}>
                {host.errorText('search_too_short')}
              </p>
            )}
          </div>
          {listing}
          {pickCtx !== null && (
            <div className="rs-bar" role="group" aria-label={texts.picked(picked.length)}>
              <span className="rs-bar-count">{texts.picked(picked.length)}</span>
              {downloadable && !downloadBusy ? (
                // A new tab: a refusal the server sends as an answer instead of the file shows there, never in place of
                // this page, and is never saved under the file's name (no `download`); the file itself comes as an
                // attachment, and the browser closes the empty tab.
                <a className="sb-btn sb-btn-quiet" href={downloadUrl(targetId, itemId, stateId, picked[0]!.path, root, area)} target="_blank" rel="noopener noreferrer">
                  {texts.download}
                </a>
              ) : (
                <a className="sb-btn sb-btn-quiet" role="link" aria-disabled="true" tabIndex={0} aria-describedby={downloadBusy ? `${barId}-busy` : `${barId}-one`}>
                  {texts.download}
                </a>
              )}
              <button
                type="button"
                className="sb-btn sb-btn-main"
                aria-disabled={tooMany ? true : undefined}
                aria-describedby={tooMany ? `${barId}-many` : undefined}
                onClick={() => {
                  if (!tooMany) setNewFolder(pickCtx);
                }}
              >
                {texts.toFolder}
              </button>
              {props.pickAction?.(pickCtx)}
              {!downloadable && !downloadBusy && (
                <p className="rs-bar-why" id={`${barId}-one`}>
                  {texts.downloadOne}
                </p>
              )}
              {downloadBusy && (
                <p className="rs-bar-why" id={`${barId}-busy`}>
                  {texts.busy(target.name)}
                </p>
              )}
              {tooMany && (
                <p className="rs-bar-why" id={`${barId}-many`}>
                  {texts.pathsTooMany}
                </p>
              )}
            </div>
          )}
        </>
      );
    }
    content = (
      <>
        {stale}
        <div className="rs-info">
          {state !== undefined && (
            <p className="rs-muted">
              {texts.stateInfo(
                state.sizeBytes === null ? t.log.none : formatStateSize(state.sizeBytes),
                state.addedBytes === null ? t.log.none : formatStateSize(state.addedBytes),
                stateList.length,
                target.name,
              )}
            </p>
          )}
          {props.stateAction?.(stateCtx)}
        </div>
        {shown}
      </>
    );
  }

  return (
    <div className="rs">
      {choices.length > 0 && <div className="rs-choices">{choices}</div>}
      {progress !== null && <RestoreProgress key={progress.runId} {...progress} />}
      {below}
      {content}
      {/* Beside the content, not in it: a list that changes or goes leaves the dialog open. */}
      {newFolder !== null && <NewFolderDialog ctx={newFolder} source={host.folderSource} onClose={() => setNewFolder(null)} />}
    </div>
  );
}
