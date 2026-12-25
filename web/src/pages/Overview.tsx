import type {
  BrowseResponse,
  BulkPlan,
  BulkRequest,
  BulkResponse,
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
  ApiFailure,
  addFolder,
  getStick,
  browse,
  closeConnectHint,
  getOverview,
  getSubfolders,
  getTargets,
  removeItem,
  startRun,
  updateItem,
} from '../api.ts';
import { Amount } from '../components/Amount.tsx';
import { BulkBar, pickOf, useBulkSelection } from '../components/BulkBar.tsx';
import type { BulkSelection } from '../components/BulkBar.tsx';
import { BulkConfirm } from '../components/BulkConfirm.tsx';
import { bulkEntriesOf, bulkEntryOf, bulkFailureText, sendBulk, withNames } from '../components/bulk.ts';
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
import { RunStrip, StatusBox, canStartAll, partsOf, statusLine } from '../components/StatusBox.tsx';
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
  /** The name in its row, when not its own: inside the row of its share, the path below the share (21.12.2026). */
  label?: string;
}) {
  const { item, look } = props;
  const texts = t.overview;
  const label = props.label ?? item.name;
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
      name={label}
      {...(tags === undefined ? {} : { tags })}
      hints={{ warn, info: [] }}
      toggle={{
        label: texts.switchLabel(label),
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

/** The share of entries inside it, as the server names it (`OverviewItem.parent`). */
type MainFolder = NonNullable<OverviewItem['parent']>;

/** A row of a group: an entry as it is, or the row of a share with the entries inside it (worst state first). */
type FolderUnit =
  | { kind: 'entry'; item: OverviewItem; look: ItemLook }
  | { kind: 'main'; parent: MainFolder; members: { item: OverviewItem; look: ItemLook }[] };

/** The id of the row of a share: data-item-id, the key of its open state and of its error. */
const mainIdOf = (parent: MainFolder): string => `main:${parent.path}`;

/**
 * The groups with their rows (21.12.2026, „der Hauptordner soll angezeigt werden“): the entries inside one share stand
 * under one row of the share, in the group of their worst state (the groups come in the order attention, running, ok,
 * off, so the first group that holds one of them is that of the worst), its entries in the order of the groups. An entry
 * that is a share itself, or lies outside the shares, stays a row of its own. The count of a group is its entries.
 */
function unitsOf(
  groups: { group: Group; items: { item: OverviewItem; look: ItemLook }[] }[],
): { group: Group; units: FolderUnit[]; count: number }[] {
  const byParent = new Map<string, { item: OverviewItem; look: ItemLook }[]>();
  for (const { items } of groups) {
    for (const entry of items) {
      const parent = entry.item.parent;
      if (parent !== undefined) byParent.set(parent.path, [...(byParent.get(parent.path) ?? []), entry]);
    }
  }
  const placed = new Set<string>();
  return groups.flatMap(({ group, items }) => {
    const units: FolderUnit[] = [];
    let count = 0;
    for (const entry of items) {
      const parent = entry.item.parent;
      if (parent === undefined) {
        units.push({ kind: 'entry', ...entry });
        count += 1;
      } else if (!placed.has(parent.path)) {
        placed.add(parent.path);
        const members = byParent.get(parent.path) ?? [entry];
        units.push({ kind: 'main', parent, members });
        count += members.length;
      }
    }
    return units.length === 0 ? [] : [{ group, units, count }];
  });
}

/**
 * The row of a share whose subfolders are entries (21.12.2026): only a view, nothing of it is stored. The worst state of
 * its entries with their words, their size together, „nur N Unterordner“ behind the name; opened, the entries as rows
 * of their own (`children`), indented. Its switch is on while one of them is on and switches all of them through the
 * bulk call, with the one question of the server first where it asks. While several are picked its tick picks all of
 * them, mixed while only some are.
 */
function MainFolderEntry(props: {
  parent: MainFolder;
  members: { item: OverviewItem; look: ItemLook }[];
  now: Date;
  open: boolean;
  onToggle(): void;
  selection: BulkSelection;
  /** The server took the switch: the area gives the focus back to it once the overview is loaded again. */
  onSwitched(enabled: boolean): void;
  /** What the server said to the switch, kept by the area: a move to another group draws the row anew. */
  error: string | null;
  onError(text: string | null): void;
  children: ReactNode;
}) {
  const { parent, members, selection } = props;
  const texts = t.overview;
  const client = useQueryClient();
  const { refresh } = useSession();
  const errorId = useId();
  const listLabel = texts.addFolder.subfoldersOf(parent.name);
  /** The value asked for while it is sent. */
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [asking, setAsking] = useState<{ request: BulkRequest; plan: BulkPlan; enabled: boolean } | null>(null);
  const worst = members[0]!.look;
  const on = members.some(({ item }) => item.enabled);
  const names = new Map(members.map(({ item }) => [item.id, item.parent?.rest ?? item.name]));

  function done(response: BulkResponse, enabled: boolean): void {
    setAsking(null);
    props.onError(response.skipped.length > 0 ? t.bulk.skipped(response.skipped) : null);
    reloadOverview(client);
    void client.invalidateQueries({ queryKey: ['targets'] });
    props.onSwitched(enabled);
  }

  async function onSwitch(next: boolean): Promise<void> {
    if (switching !== null) return;
    props.onError(null);
    setSwitching(next);
    const request: BulkRequest = { changes: members.map(({ item }) => ({ entry: { kind: 'folders', id: item.id }, enabled: next })) };
    try {
      const outcome = await sendBulk(request);
      if (outcome.kind === 'ask') setAsking({ request, plan: outcome.plan, enabled: next });
      else done(withNames(outcome.response, names), next);
    } catch (caught) {
      const failure = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      props.onError(bulkFailureText(failure).text);
    } finally {
      setSwitching(null);
    }
  }

  let pick: ItemProps['pick'];
  if (selection.selecting) {
    const keys = members.map(({ item }) => item.id);
    const picked = keys.filter((key) => selection.isPicked(key)).length;
    pick = {
      name: parent.name,
      checked: picked === keys.length,
      mixed: picked > 0 && picked < keys.length,
      onChange: (next) => {
        for (const key of keys) selection.toggle(key, next);
      },
    };
  }

  const sizes = members.flatMap(({ item }) => (item.sizeBytes === null ? [] : [item.sizeBytes]));
  const latestBackup = members.reduce<string | null>(
    (latest, { item }) => (item.lastBackupAt !== null && (latest === null || item.lastBackupAt > latest) ? item.lastBackupAt : latest),
    null,
  );
  const alert =
    props.error === null ? undefined : (
      <div className="dk-alerts">
        <p className="ov-error dk-alert" role="alert" id={errorId}>
          <StateIcon kind="error" /> {props.error}
        </p>
      </div>
    );

  return (
    <>
      <Item
        id={mainIdOf(parent)}
        name={parent.name}
        tags={texts.onlySubfolders(members.length)}
        toggle={{
          label: texts.switchLabel(parent.name),
          checked: switching ?? on,
          disabled: switching !== null,
          ...(props.error === null ? {} : { describedBy: errorId }),
          onChange: (next) => void onSwitch(next),
        }}
        {...(alert === undefined ? {} : { alert })}
        state={{ icon: worst.icon, say: worst.say, sayClass: worst.sayClass }}
        meta={{
          last: worst.saysTime || latestBackup === null ? null : formatAgo(latestBackup, props.now),
          size: sizes.length === 0 ? texts.unknownSize : formatBytes(sizes.reduce((sum, size) => sum + size, 0)),
        }}
        more={
          <ul className="it-list ov-sub-list" aria-label={listLabel}>
            {props.children}
          </ul>
        }
        open={props.open}
        onToggle={props.onToggle}
        {...(pick === undefined ? {} : { pick })}
      />
      {asking !== null && (
        <BulkConfirm
          title={asking.enabled ? t.bulk.onTitle(t.bulk.count(members.length, 'folders')) : t.bulk.count(members.length, 'folders')}
          confirmLabel={asking.enabled ? t.bulk.on : t.bulk.off}
          request={asking.request}
          plan={asking.plan}
          names={names}
          onDone={(response) => done(response, asking.enabled)}
          onOutdated={(text) => {
            setAsking(null);
            props.onError(text);
            reloadOverview(client);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

/**
 * The direct subfolders of a folder added in „Ordner hinzufügen", all ticked to begin with, as `query` (its row's)
 * brings them. Below the row of the folder, while „Unterordner abwählen" there is open; focus stays on that button.
 * A change is sent at once by the row: while it is sent the ticks are locked; what the server said stands below them.
 */
function ChosenSubfolders(props: {
  id: string;
  path: string;
  query: UseQueryResult<BrowseResponse>;
  deselected: string[];
  sending: boolean;
  error: string | null;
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
                  disabled={props.sending}
                />
              </li>
            ))}
          </ul>
          {props.error !== null && (
            <p className="ov-error ov-error-below" role="alert">
              {props.error}
            </p>
          )}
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

/**
 * A folder added in this opening of „Ordner hinzufügen": its path as the overview shows paths, the name the picker gave
 * it, the id of the entry the server stored, and the subfolders deselected in it here.
 */
interface AddedFolder {
  path: string;
  name: string;
  id: string;
  deselected: string[];
}

/**
 * The row of a folder added in this opening: its path, whether all its subfolders go with it, „Unterordner abwählen"
 * that opens them below the row (asked for only then; a change is sent at once), and „Entfernen", which takes the
 * entry away again as unticking it does.
 */
function AddedRow(props: {
  folder: AddedFolder;
  /** Its tick is being sent: „Entfernen" is locked. */
  busy: boolean;
  /** The server took the deselected subfolders. */
  onDeselected(deselected: string[]): void;
  onRemove(): void;
}) {
  const texts = t.overview.addFolder;
  const { folder } = props;
  const failureText = useFailureText();
  const [open, setOpen] = useState(false);
  /** The deselected names while they are sent. */
  const [sending, setSending] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pathId = useId();
  const listId = useId();
  const listing = useQuery({
    queryKey: ['browse', 'shares', folder.path],
    queryFn: () => browse('shares', folder.path),
    enabled: open,
  });
  const deselected = sending ?? folder.deselected;

  async function change(next: string[]): Promise<void> {
    if (sending !== null) return;
    setError(null);
    setSending(next);
    try {
      await updateItem(folder.id, { excluded: next });
      props.onDeselected(next);
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setSending(null);
    }
  }

  return (
    <li>
      <div className="ov-chosen">
        <span className="ov-chosen-path" id={pathId}>
          <FolderPath path={folder.path} />
        </span>
        <span className="ov-chosen-subs">
          {deselected.length === 0 ? texts.allSubfolders : texts.deselectedCount(deselected.length)}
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
          <button
            type="button"
            className="ov-change"
            aria-label={texts.removeNamed(folder.name)}
            aria-disabled={props.busy ? true : undefined}
            onClick={() => {
              if (!props.busy) props.onRemove();
            }}
          >
            {texts.remove}
          </button>
        </span>
      </div>
      {open && (
        <ChosenSubfolders
          id={listId}
          path={folder.path}
          query={listing}
          deselected={deselected}
          sending={sending !== null}
          error={error}
          onChange={(next) => void change(next)}
        />
      )}
    </li>
  );
}

/**
 * „Sichern in" of „Ordner hinzufügen", above the folders: a tick per target; with a single target one sentence that
 * names it and its rhythm; without a target the sentence that leads to the settings. `reasonId` names the sentence that
 * says a target must be ticked, which also describes the locked ticks of the folders.
 */
function SaveIn(props: {
  query: UseQueryResult<TargetView[]>;
  ticked: string[];
  noneTicked: boolean;
  reasonId: string;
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
          {props.noneTicked && (
            <p className="ov-error ov-field-error" id={props.reasonId}>
              {t.overview.folderDialog.atLeastOne}
            </p>
          )}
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
    <section aria-labelledby={headingId}>
      <h3 className="ov-step" id={headingId}>
        {texts.saveIn}
      </h3>
      {content}
    </section>
  );
}

/**
 * Adding folders (Etappe 15; the owner, 21.12.2026: „der Haken soll reichen“): first „Sichern in“, the targets for every
 * folder ticked from then on; then the folder picker with ticks; then the folders added in this opening. A tick adds the
 * folder at once (its tick is locked while it is sent); a refusal puts the tick back and says why, with the folder's
 * name. Unticking a folder added in this opening, or „Entfernen“ in its row, takes the entry away again (nothing was
 * backed up yet). „Unterordner abwählen“ in a row sends each change at once. Folders the overview held when the dialog
 * opened (`taken`) stand ticked and locked. While no target is ticked, or the targets are not known, nothing can be
 * ticked on. „Fertig“ and the X only close: everything is stored already. The overview is told of every change
 * (`onChanged`). Mounted only while open.
 *
 * With `targetIds` (the assistant of the first start, where the targets of all folders are ticked beside the list): the
 * folders go to exactly these, and the part „Sichern in" is left out.
 */
export function AddFolderDialog(props: {
  defaultTargetIds: string[];
  /** The targets are decided where the dialog was opened: no part „Sichern in", and the list of targets is not asked. */
  targetIds?: readonly string[];
  /** The paths of the folders the overview holds; read when the dialog opens. */
  taken: readonly string[];
  onClose(): void;
  /** Something was stored: a folder added, taken away again, or its subfolders changed. */
  onChanged(): void;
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
  // Etappe 21: the stick of Unraid, which the picker of the shares cannot show. Without an answer nothing is said of it.
  const stick = useQuery({ queryKey: ['stick'], queryFn: getStick, refetchOnWindowFocus: false, retry: false }).data;
  /** Targets exist and none is ticked: nothing to back up to. */
  const noneTicked = fixed === undefined && targets !== undefined && targets.length > 0 && ticked.length === 0;
  /** What a tick needs to know is known: the targets given, or the list of them. */
  const ready = fixed !== undefined || targets !== undefined;
  /** The folders the overview held when the dialog opened: those added here stay free to untick once it holds them too. */
  const [taken] = useState<readonly string[]>(() => [...props.taken]);
  /** The folders added in this opening, in the order the server took them. */
  const [added, setAdded] = useState<AddedFolder[]>([]);
  /** The ticks being sent, by path: true while the folder is added, false while it is taken away again. */
  const [sending, setSending] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  /** What the server said to the last tick, with the folder's name. */
  const [error, setError] = useState<string | null>(null);
  const countId = useId();
  const reasonId = useId();
  const stickId = useId();

  function sent(path: string): void {
    setSending((before) => {
      const next = new Map(before);
      next.delete(path);
      return next;
    });
  }

  async function add(folder: { path: string; name: string }): Promise<void> {
    if (!ready || noneTicked || sending.has(folder.path) || taken.includes(folder.path)) return;
    if (added.some((other) => other.path === folder.path)) return;
    setError(null);
    setSending((before) => new Map(before).set(folder.path, true));
    try {
      const item = await addFolder(folder.path, [], ticked);
      setAdded((before) => [...before, { path: folder.path, name: folder.name, id: item.id, deselected: [] }]);
      props.onChanged();
    } catch (caught) {
      setError(texts.failedFor(folder.name, failureText(caught)));
    } finally {
      sent(folder.path);
    }
  }

  /** Takes a folder added here away again; one the server no longer knows counts as taken away. */
  async function takeAway(folder: AddedFolder): Promise<void> {
    if (sending.has(folder.path)) return;
    setError(null);
    setSending((before) => new Map(before).set(folder.path, false));
    let gone = true;
    try {
      await removeItem(folder.id);
    } catch (caught) {
      if (!(caught instanceof ApiFailure && caught.code === 'not_found')) {
        gone = false;
        setError(texts.failedFor(folder.name, failureText(caught)));
      }
    } finally {
      sent(folder.path);
    }
    if (!gone) return;
    setAdded((before) => before.filter((other) => other.path !== folder.path));
    props.onChanged();
  }

  function untick(path: string): void {
    const folder = added.find((other) => other.path === path);
    if (folder !== undefined) void takeAway(folder);
  }

  /** Ticked in the picker: added here and not being taken away, or being added. */
  const ticks = [
    ...added.filter((folder) => sending.get(folder.path) !== false).map((folder) => folder.path),
    ...[...sending].filter(([, on]) => on).map(([path]) => path),
  ];

  return (
    <Dialog
      title={texts.title}
      open
      onClose={props.onClose}
      footer={
        <button type="button" className="sb-btn sb-btn-main" onClick={props.onClose}>
          {texts.done}
        </button>
      }
    >
      {fixed === undefined && (
        <SaveIn query={targetsQuery} ticked={ticked} noneTicked={noneTicked} reasonId={reasonId} onChange={setChosenTargets} />
      )}
      <div className={fixed === undefined ? 'ov-step-part' : undefined}>
        <h3 className="ov-step">{texts.choose}</h3>
        <FolderPicker
          root="shares"
          value={null}
          onChange={(path) => void add({ path, name: folderName(path) })}
          focusOnStart
          // Etappe 17: the appdata folder itself is never added; the folders in it are.
          locked={(entry) => (entry.appdataRoot === true ? { note: texts.appdataNote, why: texts.appdataWhy } : undefined)}
          multi={{
            chosen: ticks,
            taken,
            busy: [...sending.keys()],
            ...(ready && !noneTicked ? {} : { lockOn: noneTicked ? { describedBy: reasonId } : {} }),
            onToggle: (entry, on) => (on ? void add(entry) : untick(entry.path)),
          }}
        />
        {error !== null && (
          <p className="ov-error ov-error-below" role="alert">
            {error}
          </p>
        )}
      </div>
      {stick !== undefined && (stick.state === 'ready' || stick.state === 'missing') && (
        <section className="ov-step-part" aria-labelledby={stickId}>
          <h3 className="ov-step" id={stickId}>
            {texts.stick.title}
          </h3>
          <p className="ov-dialog-text">{stick.state === 'ready' ? texts.stick.text : texts.stick.missing}</p>
          {stick.state === 'ready' && (
            <>
              <p className="ov-dialog-text ov-muted">{texts.stick.secret}</p>
              {!added.some((folder) => folder.path === stick.path) && (
                <button
                  type="button"
                  className="sb-btn sb-btn-quiet"
                  aria-disabled={!ready || noneTicked || sending.has(stick.path) ? true : undefined}
                  aria-describedby={noneTicked ? reasonId : undefined}
                  onClick={() => void add(stick)}
                >
                  {texts.stick.add}
                </button>
              )}
            </>
          )}
        </section>
      )}
      <section className="ov-step-part ov-chosen-part" aria-labelledby={added.length > 0 ? countId : undefined}>
        {/* The count is read out when it changes. */}
        <div aria-live="polite">
          {added.length === 0 ? (
            <p className="ov-dialog-text ov-muted">{texts.noneChosen}</p>
          ) : (
            <h3 className="ov-step" id={countId}>
              {texts.addedCount(added.length)}
            </h3>
          )}
        </div>
        {added.length > 0 && (
          <ul className="ov-chosen-list">
            {added.map((folder) => (
              <AddedRow
                key={folder.path}
                folder={folder}
                busy={sending.has(folder.path)}
                onDeselected={(names) => {
                  setAdded((before) => before.map((other) => (other.path === folder.path ? { ...other, deselected: names } : other)));
                  props.onChanged();
                }}
                onRemove={() => void takeAway(folder)}
              />
            ))}
          </ul>
        )}
      </section>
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

  /** An entry was removed, by its question or by „Entfernen …“ of the selection. */
  function onRemoved(id: string): void {
    setRemoved((previous) => new Set(previous).add(id));
    setRemoving(null);
    client.removeQueries({ queryKey: ['subfolders', id] });
    reloadOverview(client);
  }

  /** The row of an entry; inside the row of its share named by `label`, the path below the share. */
  function entry(item: OverviewItem, look: ItemLook, label?: string): ReactNode {
    const pick = pickOf(selection, bulkEntryOf('folders', item));
    return (
      <FolderEntry
        key={item.id}
        pick={label !== undefined && pick !== undefined && pick !== 'gap' ? { ...pick, name: label } : pick}
        {...(label === undefined ? {} : { label })}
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
    );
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
          {items.length > 0 && <BulkBar kind="folders" entries={pickable} selection={selection} onRemoved={onRemoved} />}
          {items.length === 0 ? (
            <p className="ov-empty ov-folders-empty">{t.overview.empty.folders}</p>
          ) : (
            unitsOf(groups).map(({ group, units, count: inGroup }) => (
              <FolderGroup key={group} group={group} count={inGroup}>
                {units.map((unit) =>
                  unit.kind === 'entry' ? (
                    entry(unit.item, unit.look)
                  ) : (
                    <MainFolderEntry
                      key={mainIdOf(unit.parent)}
                      parent={unit.parent}
                      members={unit.members}
                      now={props.now}
                      open={open.has(mainIdOf(unit.parent))}
                      onToggle={() => toggle(mainIdOf(unit.parent))}
                      selection={selection}
                      onSwitched={(enabled) => setFocusSwitchOf({ id: mainIdOf(unit.parent), enabled })}
                      error={errors.get(mainIdOf(unit.parent))?.switch ?? null}
                      onError={(text) => setError(mainIdOf(unit.parent), 'switch', text)}
                    >
                      {unit.members.map(({ item, look }) => entry(item, look, item.parent?.rest))}
                    </MainFolderEntry>
                  ),
                )}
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
          onChanged={() => {
            reloadOverview(client);
            // Loaded anew when next asked for: while the dialog stays open, its targets are not checked again.
            void client.invalidateQueries({ queryKey: ['targets'], refetchType: 'none' });
          }}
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
          onRemoved={() => onRemoved(removing.id)}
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
          parts={partsOf(overview)}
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
