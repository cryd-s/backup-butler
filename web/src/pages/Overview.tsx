import type {
  BrowseResponse,
  OverviewArea,
  OverviewItem,
  SubfolderView,
  TargetView,
} from '@api';
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  addFolder,
  browse,
  closeConnectHint,
  getOverview,
  getSubfolders,
  getTargets,
  startRun,
  updateItem,
} from '../api.ts';
import { Amount } from '../components/Amount.tsx';
import { BulkBar, pickOf, useBulkSelection } from '../components/BulkBar.tsx';
import { bulkEntriesOf, bulkEntryOf } from '../components/bulk.ts';
import { Checkbox } from '../components/Checkbox.tsx';
import { Dialog } from '../components/Dialog.tsx';
import { DockerArea, DockerHints } from '../components/DockerArea.tsx';
import { VmArea, VmHints } from '../components/VmArea.tsx';
import { FieldError } from '../components/FieldError.tsx';
import { FlowMap } from '../components/FlowMap.tsx';
import { FolderLeaveOut } from '../components/FolderLeaveOut.tsx';
import { FolderPath } from '../components/FolderPath.tsx';
import { FolderPicker } from '../components/FolderPicker.tsx';
import { FolderTargetsDialog } from '../components/FolderTargetsDialog.tsx';
import { Item, ItemList } from '../components/Item.tsx';
import type { ItemProps } from '../components/Item.tsx';
import { groupsOf, itemState } from '../components/itemState.ts';
import type { Group, ItemLook } from '../components/itemState.ts';
import { RemoveFolderDialog } from '../components/RemoveFolderDialog.tsx';
import { Section } from '../components/Section.tsx';
import { ShrunkNote } from '../components/ShrunkNote.tsx';
import { StateIcon } from '../components/StateIcon.tsx';
import { RunStrip, StatusBox, canStartAll, statusLine } from '../components/StatusBox.tsx';
import { Switch } from '../components/Switch.tsx';
import { Weeks } from '../components/Weeks.tsx';
import {
  PairLine,
  UploadStrip,
  areaCount,
  failureOf,
  headText,
  reloadIfOutdated,
  reloadOverview,
  shapeOf,
  showItem,
  targetMarks,
  unfinished,
  useFailureText,
} from '../components/overviewParts.tsx';
import { shownRun, useEndedRunId, useLiveRun } from '../events.ts';
import { useSession } from '../session.tsx';
import { formatAgo, formatBytes, formatDuration, formatRhythm } from '../format.ts';
import { errorText, t } from '../strings.ts';
// Parts of the reused dialogs have their rules there.
import '../styles/setup-backup.css';
import '../styles/overview.css';

// Every change goes to the server at once; the page shows what the server
// answers. While a request for a row runs, that row's control is locked and
// shows the value asked for; a failure stands beside it and the control goes
// back. After each change the overview is loaded again.

/** The last folder of a path, as the folder picker names it. */
function folderName(path: string): string {
  return path.split(/[\\/]/).filter((part) => part !== '').at(-1) ?? path;
}

function subfolderText(subfolders: { selected: number; total: number }): string {
  return subfolders.selected === subfolders.total
    ? t.overview.subfoldersAll(subfolders.total)
    : t.overview.subfoldersSome(subfolders.selected, subfolders.total);
}

/** The size of an entry for its meta; before the first backup it is not known. */
const sizeText = (item: OverviewItem): string => (item.sizeBytes === null ? t.overview.unknownSize : formatBytes(item.sizeBytes));

/** The last backup for the meta of an entry, unless the words of its state say the time already. */
const lastText = (item: OverviewItem, look: ItemLook, now: Date): string | null =>
  look.saysTime || item.lastBackupAt === null ? null : formatAgo(item.lastBackupAt, now);

/** A docker or VM example of the demo: an entry with its state, that opens nothing and has no switch. */
function ExampleEntry(props: { item: OverviewItem; look: ItemLook; now: Date }) {
  const { item, look } = props;
  return (
    <Item
      id={item.id}
      name={item.name}
      state={{ icon: look.icon, say: look.say, sayClass: look.sayClass }}
      meta={{ last: lastText(item, look, props.now), size: sizeText(item) }}
    />
  );
}

/**
 * The subfolders of an opened row, asked for when it opens. A tick sends the
 * whole new list of deselected names.
 */
function Subfolders(props: { item: OverviewItem }) {
  const { item } = props;
  const client = useQueryClient();
  const failureText = useFailureText();
  const query = useQuery({ queryKey: ['subfolders', item.id], queryFn: () => getSubfolders(item.id) });
  /** The deselected names while they are sent. */
  const [sending, setSending] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (query.data === undefined) {
    if (!query.isError) return <p className="ov-note">{t.common.loading}</p>;
    const failure = failureOf(query.error);
    if (failure.code === 'path_not_found' || failure.code === 'path_not_allowed') {
      return <p className="ov-missing">{t.overview.sourceMissing}</p>;
    }
    return (
      <div className="ov-line" role="alert">
        <p className="ov-error">{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  }

  const subfolders = query.data;
  const deselected = sending ?? subfolders.filter((sub) => !sub.selected).map((sub) => sub.name);

  async function tick(name: string, selected: boolean): Promise<void> {
    if (sending !== null) return;
    const next = selected ? deselected.filter((other) => other !== name) : [...deselected, name];
    setError(null);
    setSending(next);
    try {
      const changed = await updateItem(item.id, { excluded: next });
      client.setQueryData<SubfolderView[]>(['subfolders', item.id], (old) =>
        old?.map((sub) => ({ ...sub, selected: !next.includes(sub.name) })),
      );
      showItem(client, changed);
      reloadOverview(client);
    } catch (caught) {
      setError(failureText(caught));
      reloadIfOutdated(client, caught);
    } finally {
      setSending(null);
    }
  }

  return (
    <>
      {subfolders.length === 0 ? (
        <p className="ov-note">{t.overview.noSubfolders}</p>
      ) : (
        <ul className="ov-subfolders ov-sub-grid">
          {subfolders.map((sub) => (
            <li key={sub.name}>
              <Checkbox
                checked={!deselected.includes(sub.name)}
                onChange={(next) => void tick(sub.name, next)}
                label={sub.name}
                disabled={sending !== null}
              />
            </li>
          ))}
        </ul>
      )}
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
      <p className="ov-hint">{t.overview.alsoBackedUp(item.name)}</p>
    </>
  );
}

/** The error sentences of a folder entry: of its switch, of „Jetzt sichern" and of the note for a folder that shrank. */
type EntryErrors = { switch: string | null; start: string | null; shrunk: string | null };
const NO_ERRORS: EntryErrors = { switch: null, start: null, shrunk: null };

/**
 * A folder entry (design A6.15, A7): its head says the state in a shape and words, its last backup and size; opened,
 * the lines of its targets, then on the left the folder and its subfolders, on the right the switch, the retention,
 * the duration and the buttons. Whether it is open is kept by the area, so it stays open when a switch moves it to
 * another group.
 */
function FolderEntry(props: {
  item: OverviewItem;
  look: ItemLook;
  now: Date;
  /** Some target of the area backs up at a time of its own. */
  hasRhythm: boolean;
  /** A target is set up, whether or not a folder ticks it. */
  hasTargets: boolean;
  open: boolean;
  onToggle(): void;
  /** The server took the switch: the area gives the focus back to it once the overview is loaded again. */
  onSwitched(enabled: boolean): void;
  onTargets(): void;
  onRemove(): void;
  /** Its error sentences, kept by the area: a move to another group draws the entry anew, and they stay. */
  errors: EntryErrors;
  onError(kind: keyof EntryErrors, text: string | null): void;
  /** The tick of „Mehrere auswählen“ in front of the name (Etappe 9). */
  pick?: ItemProps['pick'];
}) {
  const { item, look } = props;
  const texts = t.overview;
  const client = useQueryClient();
  const failureText = useFailureText();
  const switchErrorId = useId();
  /** The value asked for while it is sent. */
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [starting, setStarting] = useState(false);
  const { switch: switchError, start: startError } = props.errors;
  const setSwitchError = (text: string | null) => props.onError('switch', text);
  const setStartError = (text: string | null) => props.onError('start', text);
  const enabled = switching ?? item.enabled;

  async function onSwitch(next: boolean): Promise<void> {
    if (switching !== null) return;
    setSwitchError(null);
    setSwitching(next);
    try {
      const changed = await updateItem(item.id, { enabled: next });
      showItem(client, changed);
      reloadOverview(client);
      props.onSwitched(changed.enabled);
    } catch (caught) {
      setSwitchError(failureText(caught));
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
      // The folder ticks no target: while targets are set up, that is what it lacks.
      setStartError(props.hasTargets && failureOf(caught).code === 'no_target' ? texts.noTargetTickedItem : failureText(caught));
      reloadIfOutdated(client, caught);
    } finally {
      setStarting(false);
    }
  }

  // „Ordner nicht gefunden" is said once: by the state when it says so, else by the warning sign behind the name.
  // How many subfolders are ticked stands behind the name, quiet (beta, 20.12.2026: no lines under the names).
  const warn: string[] = [];
  let tags: ReactNode;
  if (item.sourceMissing) {
    if (look.say !== texts.sourceMissing) warn.push(texts.sourceMissing);
  } else if (item.subfolders !== null && item.subfolders.total > 0) {
    tags = subfolderText(item.subfolders);
  }
  // Under the head, also while the entry is closed: what the server said to the switch.
  const alert =
    switchError === null ? undefined : (
      <div className="dk-alerts">
        <p className="ov-error dk-alert" role="alert" id={switchErrorId}>
          <StateIcon kind="error" /> {switchError}
        </p>
      </div>
    );

  // A first upload under way or paused: its sentence and bar under the head.
  const uploading = look.group === 'running' && look.pair !== null && unfinished(look.pair) ? look.pair : null;

  const more = (
    <>
      {item.pairs.length > 0 && (
        <ul className="ov-pairs">
          {item.pairs.map((pair) => (
            <PairLine key={pair.targetId} item={item} pair={pair} now={props.now} hasRhythm={props.hasRhythm} />
          ))}
        </ul>
      )}
      {item.formerTargets.map((former) => (
        <p key={former.targetId} className="ov-former">
          {texts.former(former.name)}
        </p>
      ))}
      {item.lastWarning === 'shrunk' && (
        <ShrunkNote item={item} kind="folder" error={props.errors.shrunk} onError={(text) => props.onError('shrunk', text)} />
      )}
      <div className="ov-more-grid">
        <div className="ov-more-folder">
          <p className="ov-more-title">{texts.addFolder.subfoldersOf(item.name)}</p>
          {item.path !== null && (
            <p className="ov-path">
              <FolderPath path={item.path} />
            </p>
          )}
          <Subfolders item={item} />
          <FolderLeaveOut item={item} />
        </div>
        <div className="ov-more-side">
          <p className="ov-retention">
            {item.retention === null
              ? texts.retentionSame
              : texts.retentionOwn(item.retention.daily, item.retention.weekly, item.retention.monthly)}
          </p>
          {item.lastDurationSeconds !== null && (
            <dl className="facts ov-more-facts">
              <div>
                <dt>{texts.columns.duration}</dt>
                <dd>{formatDuration(item.lastDurationSeconds)}</dd>
              </div>
            </dl>
          )}
          <div className="ov-more-actions">
            {/* Not disabled while its dialog is open, or focus could not come back to it. */}
            <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onTargets}>
              {texts.whereAndHowLong}
            </button>
            {item.enabled && (
              <button type="button" className="sb-btn sb-btn-quiet" disabled={starting} onClick={() => void start()}>
                {texts.backupNow}
              </button>
            )}
            <button type="button" className="sb-btn-text" onClick={props.onRemove}>
              {texts.remove}
            </button>
            {startError !== null && (
              <p className="ov-error ov-actions-error" role="alert">
                <StateIcon kind="error" /> {startError}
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
      {...(tags === undefined ? {} : { tags })}
      hints={{ warn, info: [] }}
      toggle={{
        label: texts.switchLabel(item.name),
        checked: enabled,
        disabled: switching !== null,
        ...(switchError === null ? {} : { describedBy: switchErrorId }),
        onChange: (next) => void onSwitch(next),
      }}
      {...(alert === undefined ? {} : { alert })}
      state={{ icon: look.icon, say: look.say, sayClass: look.sayClass }}
      targets={targetMarks(item)}
      meta={{ last: lastText(item, look, props.now), size: sizeText(item) }}
      {...(uploading === null ? {} : { extra: <UploadStrip item={item} pair={uploading} hasRhythm={props.hasRhythm} /> })}
      more={more}
      open={props.open}
      onToggle={props.onToggle}
      {...(props.pick === undefined ? {} : { pick: props.pick })}
    />
  );
}

/** A group of the folders (design A6.14): its heading with the count, then its entries. */
function FolderGroup(props: { group: Group; count: number; children: ReactNode }) {
  const headingId = useId();
  const title = t.overview.groups[props.group];
  return (
    <section className="it-group" aria-labelledby={headingId}>
      <h3 className="it-group-title" id={headingId}>
        {title} <span className="it-count">{props.count}</span>
      </h3>
      <ItemList label={title}>{props.children}</ItemList>
    </section>
  );
}

/**
 * The direct subfolders of a folder chosen for adding, all ticked to begin with, as `query` (its row's) brings them.
 * Below the row of the folder, while „Unterordner abwählen" there is open; focus stays on that button.
 */
function ChosenSubfolders(props: {
  id: string;
  path: string;
  query: UseQueryResult<BrowseResponse>;
  deselected: string[];
  onChange(deselected: string[]): void;
}) {
  const texts = t.overview.addFolder;
  const headingId = useId();
  const { query } = props;

  let content: ReactNode;
  if (query.data !== undefined) {
    const entries = query.data.entries;
    content =
      entries.length === 0 ? (
        <p className="ov-dialog-text ov-muted">{t.overview.noSubfolders}</p>
      ) : (
        <>
          <ul className="ov-subfolders">
            {entries.map((entry) => (
              <li key={entry.path}>
                <Checkbox
                  checked={!props.deselected.includes(entry.name)}
                  onChange={(next) =>
                    props.onChange(
                      next ? props.deselected.filter((name) => name !== entry.name) : [...props.deselected, entry.name],
                    )
                  }
                  label={entry.name}
                />
              </li>
            ))}
          </ul>
          <p className="ov-hint">{texts.hint}</p>
        </>
      );
  } else if (query.isError) {
    const failure = failureOf(query.error);
    content = (
      <div className="ov-line" role="alert">
        <p className="ov-error">{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  } else {
    content = <p className="ov-dialog-text ov-muted">{t.common.loading}</p>;
  }

  return (
    <section className="ov-chosen-subfolders" id={props.id} aria-labelledby={headingId}>
      <h4 className="ov-step" id={headingId}>
        {texts.subfoldersOf(folderName(props.path))}
      </h4>
      {content}
    </section>
  );
}

/** A folder chosen for adding: its path as the overview shows paths, and the name the picker gave it. */
interface ChosenFolder {
  path: string;
  name: string;
}

/**
 * The row of a folder chosen for adding: its path, whether all its subfolders go with it, „Unterordner abwählen"
 * that opens them below the row (asked for only then), and „Entfernen".
 */
function ChosenRow(props: {
  folder: ChosenFolder;
  deselected: string[];
  onDeselect(deselected: string[]): void;
  onRemove(): void;
}) {
  const texts = t.overview.addFolder;
  const { folder } = props;
  const [open, setOpen] = useState(false);
  const pathId = useId();
  const listId = useId();
  const listing = useQuery({
    queryKey: ['browse', 'shares', folder.path],
    queryFn: () => browse('shares', folder.path),
    enabled: open,
  });
  return (
    <li>
      <div className="ov-chosen">
        <span className="ov-chosen-path" id={pathId}>
          <FolderPath path={folder.path} />
        </span>
        <span className="ov-chosen-subs">
          {props.deselected.length === 0 ? texts.allSubfolders : texts.deselectedCount(props.deselected.length)}
        </span>
        <span className="ov-chosen-actions">
          <button
            type="button"
            className="ov-change"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            // The same words in every row: the path says which.
            aria-describedby={pathId}
            onClick={() => setOpen((before) => !before)}
          >
            {texts.deselect}
          </button>
          <button type="button" className="ov-change" aria-label={texts.removeNamed(folder.name)} onClick={props.onRemove}>
            {texts.remove}
          </button>
        </span>
      </div>
      {open && (
        <ChosenSubfolders
          id={listId}
          path={folder.path}
          query={listing}
          deselected={props.deselected}
          onChange={props.onDeselect}
        />
      )}
    </li>
  );
}

/**
 * „Sichern in" of „Ordner hinzufügen": a tick per target; with a single target one sentence that names it and its
 * rhythm; without a target the sentence that leads to the settings.
 */
function SaveIn(props: {
  query: UseQueryResult<TargetView[]>;
  ticked: string[];
  noneTicked: boolean;
  onChange(ids: string[]): void;
}) {
  const texts = t.overview.addFolder;
  const headingId = useId();
  const { query } = props;
  let content: ReactNode;
  if (query.data !== undefined) {
    const targets = query.data;
    if (targets.length === 0) {
      const none = t.overview.target.noTargets;
      content = (
        <p className="ov-dialog-text">
          {none.before}
          <Link to="/einstellungen">{none.link}</Link>
          {none.after}
        </p>
      );
    } else if (targets.length === 1) {
      const only = targets[0]!;
      content = <p className="ov-dialog-text">{texts.onlyTarget(only.name, formatRhythm(only.effectiveSchedule ?? { kind: 'manual' }))}</p>;
    } else {
      content = (
        <>
          <div className="ov-save-in" role="group" aria-labelledby={headingId}>
            {targets.map((target) => (
              <Checkbox
                key={target.id}
                checked={props.ticked.includes(target.id)}
                onChange={(on) =>
                  props.onChange(on ? [...props.ticked, target.id] : props.ticked.filter((id) => id !== target.id))
                }
                label={target.name}
              />
            ))}
          </div>
          {props.noneTicked && <p className="ov-error ov-field-error">{t.overview.folderDialog.atLeastOne}</p>}
        </>
      );
    }
  } else if (query.isError) {
    const failure = failureOf(query.error);
    content = (
      <div className="ov-line" role="alert">
        <p className="ov-error">{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  } else {
    content = <p className="ov-dialog-text ov-muted">{t.common.loading}</p>;
  }
  return (
    <section className="ov-step-part" aria-labelledby={headingId}>
      <h3 className="ov-step" id={headingId}>
        {texts.saveIn}
      </h3>
      {content}
    </section>
  );
}

/**
 * Adding folders, several at once (Etappe 15): the folder picker with ticks, then the folders chosen, each with
 * „Unterordner abwählen" and „Entfernen", then the targets for all of them. „Hinzufügen" sends one folder after the
 * other in the order chosen; a folder whose subfolders were never listed goes with all of them. Each one added leaves
 * the choice at once and the overview is told (`onAddedOne`); a refusal stops there and keeps the rest chosen. Folders
 * the overview holds already (`taken`) stand ticked and locked in the picker. Mounted only while open.
 *
 * With `targetIds` (the assistant of the first start, where the targets of all folders are ticked beside the list): the
 * folders go to exactly these, and the part „Sichern in" is left out.
 */
export function AddFolderDialog(props: {
  defaultTargetIds: string[];
  /** The targets are decided where the dialog was opened: no part „Sichern in", and the list of targets is not asked. */
  targetIds?: readonly string[];
  /** The paths of the folders the overview holds. */
  taken: readonly string[];
  onClose(): void;
  /** One folder was added; the dialog may go on with the next. */
  onAddedOne(): void;
  /** All chosen were added. */
  onAdded(): void;
}) {
  const texts = t.overview.addFolder;
  const failureText = useFailureText();
  // Each listed target is checked with the backup program: no new request just because the window got focus.
  const fixed = props.targetIds;
  const targetsQuery = useQuery({ queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false, enabled: fixed === undefined });
  const targets = targetsQuery.data;
  /** The ticks the person made; until then what the last folder ticked, or the only target. */
  const [chosenTargets, setChosenTargets] = useState<string[] | null>(null);
  const ticked =
    fixed !== undefined
      ? [...fixed]
      : targets === undefined
        ? []
        : (chosenTargets ?? (targets.length === 1 ? [targets[0]!.id] : props.defaultTargetIds)).filter((id) =>
            targets.some((target) => target.id === id),
          );
  /** Targets exist and none is ticked: nothing to back up to. */
  const noneTicked = fixed === undefined && targets !== undefined && targets.length > 0 && ticked.length === 0;
  /** What „Hinzufügen" needs to know is known: the targets given, or the list of them. */
  const ready = fixed !== undefined || targets !== undefined;
  /** The folders chosen, in the order chosen. */
  const [chosen, setChosen] = useState<ChosenFolder[]>([]);
  /** The names of the subfolders deselected, by the path of their folder. */
  const [deselected, setDeselected] = useState<ReadonlyMap<string, string[]>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const countId = useId();
  /** False once the dialog is gone: „Abbrechen" while folders are sent stops after the one under way. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function choose(folder: ChosenFolder): void {
    setError(null);
    setChosen((before) =>
      before.some((other) => other.path === folder.path) || props.taken.includes(folder.path) ? before : [...before, folder],
    );
  }

  /** Takes a folder out of the choice, with what was deselected in it: chosen again, it starts afresh. */
  function forget(path: string): void {
    setChosen((before) => before.filter((folder) => folder.path !== path));
    setDeselected((before) => {
      const next = new Map(before);
      next.delete(path);
      return next;
    });
  }

  function remove(path: string): void {
    setError(null);
    forget(path);
  }

  async function add(): Promise<void> {
    if (chosen.length === 0 || busy || !ready || noneTicked) return;
    setError(null);
    setBusy(true);
    const sending = chosen;
    for (const [done, folder] of sending.entries()) {
      try {
        await addFolder(folder.path, deselected.get(folder.path) ?? [], ticked);
      } catch (caught) {
        const reason = failureText(caught);
        const named = sending.length > 1 ? texts.failedFor(folder.name, reason) : reason;
        setError(done > 0 ? `${texts.addedSoFar(done, sending.length)} ${named}` : named);
        setBusy(false);
        return;
      }
      forget(folder.path);
      props.onAddedOne();
      if (!alive.current) return;
    }
    props.onAdded();
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-main"
            disabled={chosen.length === 0 || busy}
            // While the targets load or failed to, or none is ticked: locked, yet focusable, as the other locked
            // buttons of the page.
            aria-disabled={chosen.length > 0 && (!ready || noneTicked) ? true : undefined}
            onClick={() => void add()}
          >
            {chosen.length > 1 ? texts.submitMany(chosen.length) : texts.submit}
          </button>
        </>
      }
    >
      <h3 className="ov-step">{texts.choose}</h3>
      <FolderPicker
        root="shares"
        value={null}
        onChange={(path) => choose({ path, name: folderName(path) })}
        focusOnStart
        // Etappe 17: the appdata folder itself is never added; the folders in it are.
        locked={(entry) => (entry.appdataRoot === true ? { note: texts.appdataNote, why: texts.appdataWhy } : undefined)}
        multi={{
          chosen: chosen.map((folder) => folder.path),
          taken: props.taken,
          onToggle: (entry, on) => (on ? choose(entry) : remove(entry.path)),
        }}
      />
      <section className="ov-step-part ov-chosen-part" aria-labelledby={chosen.length > 0 ? countId : undefined}>
        {/* The count is read out when it changes. */}
        <div aria-live="polite">
          {chosen.length === 0 ? (
            <p className="ov-dialog-text ov-muted">{texts.noneChosen}</p>
          ) : (
            <h3 className="ov-step" id={countId}>
              {texts.chosenCount(chosen.length)}
            </h3>
          )}
        </div>
        {chosen.length > 0 && (
          <ul className="ov-chosen-list">
            {chosen.map((folder) => (
              <ChosenRow
                key={folder.path}
                folder={folder}
                deselected={deselected.get(folder.path) ?? []}
                onDeselect={(names) => setDeselected((before) => new Map(before).set(folder.path, names))}
                onRemove={() => remove(folder.path)}
              />
            ))}
          </ul>
        )}
      </section>
      {chosen.length > 0 && fixed === undefined && (
        <SaveIn query={targetsQuery} ticked={ticked} noneTicked={noneTicked} onChange={setChosenTargets} />
      )}
      {error !== null && (
        <p className="ov-error ov-error-below" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/**
 * The folders area (addendum N8, T4.9): the group „Ordner" (a Section like Docker and VMs, open without a stored value),
 * with the plan of the targets and „ändern" in its head; inside, the entries in their groups by state, then „Ordner
 * hinzufügen". Its inner frame is a div, so exactly one section holds that button (L10). It keeps which entries are open, so an entry a switch
 * moves to another group stays open, and after a switch, once the overview is loaded again, it puts the focus back
 * on that entry's switch (found by its data-item-id).
 */
function FoldersArea(props: { area: OverviewArea; now: Date; hasTargets: boolean }) {
  const { area } = props;
  const client = useQueryClient();
  const sectionRef = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [choosing, setChoosing] = useState<OverviewItem | null>(null);
  const [removing, setRemoving] = useState<OverviewItem | null>(null);
  /** The ids of the entries that are open. */
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  /** The entry whose switch takes the focus once the overview is loaded again. */
  const [focusSwitchOf, setFocusSwitchOf] = useState<{ id: string; enabled: boolean } | null>(null);
  /** Of the wish to focus a switch: whether the overview was seen loading since, and whether the switch had the focus. */
  const focusWish = useRef<{ of: object | null; loaded: boolean; placed: boolean }>({ of: null, loaded: false, placed: false });
  const loading = useIsFetching({ queryKey: ['overview'] }) > 0;
  /**
   * Entries removed on this page. They leave the list in the same render
   * that closes the question, so the dialog finds their button gone and
   * moves focus to the page; the overview would only reload a moment later.
   */
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  /** The error sentences of the entries by id: an entry that moves to another group is drawn anew and keeps them. */
  const [errors, setErrors] = useState<ReadonlyMap<string, EntryErrors>>(() => new Map());
  const items = area.items.filter((item) => !removed.has(item.id));
  const pickable = bulkEntriesOf('folders', items);
  const selection = useBulkSelection(pickable);
  const hasRhythm = area.targets.some((target) => target.schedule !== null && target.schedule.kind !== 'manual');
  // The group follows what the server says, so an entry moves once its switch is answered, not at the click.
  const groups = groupsOf(items, (item) => item.enabled, props.now, props.hasTargets);

  // The switch takes the focus once it stands in its new group: free again and showing the answered value (until then
  // the old entry, locked or with the old value, may still be shown). The wish ends when the overview has been loaded
  // again, found or not (the entry may have been closed), or once the switch has had the focus and nothing loads. Until
  // then a reload that draws the entry anew, and so loses the focus, gets it back to the switch; but focus is never
  // taken from where the person has put it since.
  useEffect(() => {
    if (focusSwitchOf === null) return;
    const wish = focusWish.current.of === focusSwitchOf ? focusWish.current : { of: focusSwitchOf, loaded: false, placed: false };
    focusWish.current = wish;
    if (loading) wish.loaded = true;
    const entry = [...(sectionRef.current?.querySelectorAll<HTMLElement>('li[data-item-id]') ?? [])].find(
      (candidate) => candidate.dataset['itemId'] === focusSwitchOf.id,
    );
    const toggle = entry?.querySelector<HTMLButtonElement>('[role="switch"]');
    const usable = toggle != null && !toggle.disabled && toggle.getAttribute('aria-checked') === String(focusSwitchOf.enabled);
    if (entry !== undefined && toggle != null && usable) {
      const active = document.activeElement;
      // Lost: on the page itself, or on the old switch that has left the page with its old entry.
      const lost = active === null || active === document.body || !active.isConnected;
      // Inside the entry only until the switch has had the focus once: a Tab onward in the entry stays where it went.
      if (lost || (!wish.placed && entry.contains(active))) {
        toggle.focus();
        wish.placed = true;
      }
    }
    if (!loading && (wish.loaded || wish.placed)) setFocusSwitchOf(null);
  }, [focusSwitchOf, loading, area]);

  function setError(id: string, kind: keyof EntryErrors, text: string | null): void {
    setErrors((previous) => new Map(previous).set(id, { ...(previous.get(id) ?? NO_ERRORS), [kind]: text }));
  }

  function toggle(id: string): void {
    setOpen((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function onRemoved(item: OverviewItem): void {
    setRemoved((previous) => new Set(previous).add(item.id));
    setRemoving(null);
    client.removeQueries({ queryKey: ['subfolders', item.id] });
    reloadOverview(client);
  }

  // The head of the group, as Docker and VMs have it: the count with its shape, „Bitte ansehen" with the worst shape of
  // the entries that need a look, and the plan of the targets with „ändern".
  const count = areaCount({ ...area, items });
  const attention = groups.find(({ group }) => group === 'attention')?.items ?? [];
  const worst = attention.some(({ look }) => look.icon === 'error') ? 'error' : attention.length > 0 ? 'warning' : undefined;

  return (
    <>
      <Section
        id="folders"
        title={t.overview.areas.folders}
        summary={count.text}
        summaryShape={shapeOf(count)}
        {...(worst === undefined ? {} : { attention: worst })}
        // Stage 12: the groups are closed on a first visit. While no folder is chosen this one is open then: the only
        // way to choose the first one, „Ordner hinzufügen“, is inside it.
        startOpen={items.length === 0}
        aside={headText(area)}
        action={
          <Link className="ov-change" to="/einstellungen#zeitplan-je-art">
            {t.overview.change}
          </Link>
        }
      >
        <div className="ov-folders" ref={sectionRef}>
          {items.length > 0 && <BulkBar kind="folders" entries={pickable} selection={selection} />}
          {items.length === 0 ? (
            <p className="ov-empty ov-folders-empty">{t.overview.empty.folders}</p>
          ) : (
            groups.map(({ group, items: entries }) => (
              <FolderGroup key={group} group={group} count={entries.length}>
                {entries.map(({ item, look }) => (
                  <FolderEntry
                    key={item.id}
                    pick={pickOf(selection, bulkEntryOf('folders', item))}
                    item={item}
                    look={look}
                    now={props.now}
                    hasRhythm={hasRhythm}
                    hasTargets={props.hasTargets}
                    open={open.has(item.id)}
                    onToggle={() => toggle(item.id)}
                    onSwitched={(enabled) => setFocusSwitchOf({ id: item.id, enabled })}
                    onTargets={() => setChoosing(item)}
                    onRemove={() => setRemoving(item)}
                    errors={errors.get(item.id) ?? NO_ERRORS}
                    onError={(kind, text) => setError(item.id, kind, text)}
                  />
                ))}
              </FolderGroup>
            ))
          )}
          <div className="ov-folders-foot">
            <button type="button" className="sb-btn sb-btn-quiet" onClick={() => setAdding(true)}>
              {t.overview.addFolder.title}
            </button>
          </div>
        </div>
      </Section>
      {adding && (
        <AddFolderDialog
          defaultTargetIds={area.defaultTargetIds}
          taken={items.flatMap((item) => (item.path === null ? [] : [item.path]))}
          onClose={() => setAdding(false)}
          onAddedOne={() => {
            reloadOverview(client);
            // Loaded anew when next asked for: while the dialog stays open, its targets are not checked again.
            void client.invalidateQueries({ queryKey: ['targets'], refetchType: 'none' });
          }}
          onAdded={() => setAdding(false)}
        />
      )}
      {choosing !== null && (
        <FolderTargetsDialog
          key={choosing.id}
          item={items.find((item) => item.id === choosing.id) ?? choosing}
          onClose={() => setChoosing(null)}
          onSaved={() => {
            reloadOverview(client);
            void client.invalidateQueries({ queryKey: ['targets'] });
          }}
        />
      )}
      {removing !== null && (
        <RemoveFolderDialog
          key={removing.id}
          item={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => onRemoved(removing)}
        />
      )}
    </>
  );
}

/**
 * Docker and VMs in the demo and in an answer without the facts of Docker: the examples as entries that open nothing,
 * in a section of their own; its head says „Bitte ansehen" when one of them would.
 */
function ExampleArea(props: { area: OverviewArea; now: Date }) {
  const { area } = props;
  const title = t.overview.areas[area.kind];
  const total = area.items.length;
  const entries = area.items.map((item) => ({ item, look: itemState(item, item.enabled, props.now, false) }));
  const attention = entries.filter((entry) => entry.look.group === 'attention');
  const worst = attention.some((entry) => entry.look.icon === 'error') ? 'error' : attention.length > 0 ? 'warning' : null;
  // The examples have no facts of Docker or of the VMs: every one counts, as the map counts them.
  const count = areaCount(area);
  return (
    <Section
      id={area.kind}
      title={title}
      summary={count.text}
      summaryShape={shapeOf(count)}
      {...(worst === null ? {} : { attention: worst })}
    >
      {total === 0 ? (
        <p className="ov-empty">{t.overview.empty[area.kind]}</p>
      ) : (
        <ItemList label={title}>
          {entries.map(({ item, look }) => (
            <ExampleEntry key={item.id} item={item} look={look} now={props.now} />
          ))}
        </ItemList>
      )}
    </Section>
  );
}

/** How often the overview is loaded again while it names a run the stream does not show. */
const RUN_RELOAD_MS = 5_000;

/**
 * After „Vorhandenes Backup verbinden" (Etappe 7, Design 3.5, P10): the box that says every entry is off, until the first
 * entry is switched on (the server then stops sending `connectHint`) or „Verstanden" closes it. After „Ohne Einstellungen
 * weiter" (`without`) nothing was taken over, and the box says that instead.
 */
function ConnectHint(props: { without: boolean }) {
  const { refresh } = useSession();
  const failureText = useFailureText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function close(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await closeConnectHint();
      // The state no longer holds the hint: loading it takes the box away.
      await refresh();
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dk-hints">
      <div className="dk-hint">
        <p className="dk-hint-text">{props.without ? t.connect.afterWithout : t.connect.after}</p>
        <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined} onClick={() => void close()}>
          {t.connect.afterClose}
        </button>
        {error !== null && (
          <p className="ov-error dk-hint-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

export function Overview() {
  const { state } = useSession();
  const live = useLiveRun();
  const endedId = useEndedRunId();
  const query = useQuery({
    queryKey: ['overview'],
    queryFn: getOverview,
    // Without the stream (or after it told the end) only a new overview tells when the run is over.
    refetchInterval: (current) => ((current.state.data?.running ?? null) !== null && live === null ? RUN_RELOAD_MS : false),
  });
  const now = new Date();
  // The sentence of a clean-up in the strip of the run describes the locked stop button of the head.
  const cleanUpId = useId();
  const mapId = useId();

  let content;
  if (query.data !== undefined) {
    const overview = query.data;
    const dockerFacts = overview.areas.find((area) => area.kind === 'docker')?.docker;
    const vmsArea = overview.areas.find((area) => area.kind === 'vms' && area.vms !== undefined);
    const running = shownRun(live, overview.running, endedId);
    content = (
      <>
        <StatusBox
          status={overview.status}
          now={now}
          live={running}
          canStart={canStartAll(overview)}
          line={statusLine(overview, now)}
          cleanUpId={cleanUpId}
        />
        {dockerFacts !== undefined && <DockerHints docker={dockerFacts} />}
        {vmsArea !== undefined && <VmHints area={vmsArea} onChanged={() => void query.refetch()} />}
        {/* The map „Was wohin geht" (T4.4): while a run works its strip comes first, under the heading. */}
        <section className="ov-map card" aria-labelledby={mapId}>
          <h2 className="ov-map-title" id={mapId}>
            {t.flow.title}
          </h2>
          <RunStrip live={running} status={overview.status} now={now} cleanUpId={cleanUpId} />
          <FlowMap overview={overview} live={running} />
        </section>
        <div className="ov-panels">
          <Weeks days={overview.days} />
          <Amount status={overview.status} history={overview.history} today={overview.days.at(-1)?.day ?? null} />
        </div>
        {overview.areas.map((area) =>
          area.kind === 'folders' ? (
            <FoldersArea key={area.kind} area={area} now={now} hasTargets={overview.status.hasTargets} />
          ) : area.kind === 'docker' && area.docker !== undefined ? (
            <DockerArea key={area.kind} area={area} now={now} />
          ) : area.kind === 'vms' && area.vms !== undefined ? (
            <VmArea key={area.kind} area={area} overview={overview} onChanged={() => void query.refetch()} />
          ) : (
            <ExampleArea key={area.kind} area={area} now={now} />
          ),
        )}
      </>
    );
  } else if (query.isError) {
    const failure = failureOf(query.error);
    content = (
      <div className="todo todo-error ov-failure" role="alert">
        <StateIcon kind="error" className="todo-icon" />
        <p className="todo-text">{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <div className="todo-actions">
          <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
            {t.common.retry}
          </button>
        </div>
      </div>
    );
  } else {
    content = <p className="ov-loading">{t.common.loading}</p>;
  }

  return (
    <>
      <h1 className="ov-visually-hidden">{t.overview.title}</h1>
      {(state.connectHint === true || state.connectHint === 'without') && <ConnectHint without={state.connectHint === 'without'} />}
      {content}
    </>
  );
}
