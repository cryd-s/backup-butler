import fsp from 'node:fs/promises';
import type { ContainerFacts, ContainerPath, DockerAccessState, DockerAreaFacts, PathStatus, SetAsideView } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { DOCKER_LIMITS, FOLDER_WAIT_MS, limitSignal, STOP_WAIT_DEFAULT_S, type DockerLimits } from '../limits.ts';
import type { ContainerStore, SetAsideRow } from '../store/containers.ts';
import type { Item, ItemStore } from '../store/items.ts';
import type { SettingsStore } from '../store/settings.ts';
import { readHidden } from '../store/hidden-entries.ts';
import { readNoPathsOk } from './no-paths-ok.ts';
import type { DockerEngine } from './engine.ts';
import { componentOf, stopOrder } from './groups.ts';
import { classifyMount, classifyWithoutDisk, isTicked, uniqueMounts } from './paths.ts';
import type { SetAsideDeleter } from './set-aside.ts';
import { openSuggestions, type SuggestionCache } from './suggestions.ts';
import { DockerError, type ContainerSummary, type DockerMount } from './types.ts';
import { readJournal } from './whole-restore.ts';

// What the overview and the routes know of the containers (Design 6): Docker's list, cached for DOCKER_LIST_CACHE_MS,
// waited for at most DOCKER_LIST_WAIT_MS, and the state of each path (P4): never waited for longer than `pathWaitMs`,
// then the last known state, or without one the pure rule. Docker is read through the list only, never `inspect`: the
// count of the suggestions comes from the memory of the SuggestionCache (P42), which never makes the overview wait.

/** The ids of the set-aside rows named in the open journal of a whole restore (P53): they are not there for showing and deleting. */
export function journalSetAsideIds(settings: SettingsStore): Set<string> {
  const journal = readJournal(settings);
  return new Set((journal?.entries ?? []).flatMap((entry) => (entry.setAsideId === null ? [] : [entry.setAsideId])));
}

/** What Docker lists right now, asked afresh: for the routes that must know whether a name is there (P17). */
export interface DockerListing {
  access: DockerAccessState;
  /** The names Docker lists; empty unless the access is `ok` or `own_unknown`. */
  names: ReadonlySet<string>;
  /** The name of „diese App"; null when it is unknown. */
  own: string | null;
}

export interface CatalogEntry {
  summary: ContainerSummary;
  /** „diese App". */
  own: boolean;
  /** The row of the container in the store; null without a row. */
  item: Item | null;
  paths: ContainerPath[];
}

export interface DockerLook {
  access: DockerAccessState;
  apiVersion: string | null;
  templates: 'ok' | 'not_mounted';
  /** Without a fresh answer of Docker: from the cache, or empty. */
  entries: CatalogEntry[];
  /** The list did not come in `listWaitMs`. */
  stale: boolean;
  /** The introduction is still shown. */
  intro: boolean;
  /** Listed containers without a row that the owner has not seen. */
  newNames: string[];
}

interface Snapshot {
  at: number;
  access: DockerAccessState;
  apiVersion: string | null;
  summaries: ContainerSummary[];
  ownId: string | null;
  /** The list of this snapshot came from Docker just now (access ok or own_unknown). */
  listed: boolean;
}

interface PathFacts { status: PathStatus; hasTargetInside: boolean }

interface Running<T> {
  promise: Promise<T>;
  /** A wait ran out on it once: no later look waits for it again. */
  waitedOut: boolean;
}

export class DockerCatalog {
  private readonly engine: DockerEngine;
  private readonly containers: ContainerStore;
  private readonly items: Pick<ItemStore, 'list' | 'get' | 'sourceState'>;
  private readonly dataRoot: string;
  private readonly templatesDir: string;
  private readonly marked: () => readonly string[];
  private readonly limits: DockerLimits;
  private readonly now: () => number;
  private readonly pathWaitMs: number;
  private readonly suggestions: Pick<SuggestionCache, 'cached'> | undefined;
  private readonly setAside: Pick<SetAsideDeleter, 'deleting'> | undefined;
  private readonly settingsStore: SettingsStore | undefined;

  private snapshot: Snapshot | null = null;
  private refreshing: Running<Snapshot> | null = null;
  /** The last known state of a path, by source. */
  private readonly log: (line: string) => void;
  private readonly known = new Map<string, { at: number; facts: PathFacts }>();
  private readonly checking = new Map<string, Running<void>>();

  constructor(deps: {
    engine: DockerEngine;
    containers: ContainerStore;
    items: Pick<ItemStore, 'list' | 'get' | 'sourceState'>;
    dataRoot: string;
    templatesDir: string;
    marked: () => readonly string[];
    limits?: DockerLimits;
    now?: () => number;
    /** How long a look waits for the checks of the paths; FOLDER_WAIT_MS unless a test says otherwise. */
    pathWaitMs?: number;
    /** Where a failure to write is told (never thrown). */
    log?: (line: string) => void;
    /** The memory of the suggestions (4c); without it the area counts none. */
    suggestions?: Pick<SuggestionCache, 'cached'>;
    /** Which set-aside rows are being deleted (4d); without it none is. */
    setAside?: Pick<SetAsideDeleter, 'deleting'>;
    /** Where the journal of a whole restore lies (4d); without it no row is hidden as one in the journal. */
    settings?: SettingsStore;
  }) {
    this.suggestions = deps.suggestions;
    this.setAside = deps.setAside;
    this.settingsStore = deps.settings;
    this.engine = deps.engine;
    this.containers = deps.containers;
    this.items = deps.items;
    this.dataRoot = deps.dataRoot;
    this.templatesDir = deps.templatesDir;
    this.marked = deps.marked;
    this.log = deps.log ?? (() => {});
    this.limits = deps.limits ?? DOCKER_LIMITS;
    this.now = deps.now ?? Date.now;
    this.pathWaitMs = deps.pathWaitMs ?? FOLDER_WAIT_MS;
  }

  /** Zwischenspeicher listCacheMs; wartet höchstens listWaitMs auf Docker. Never rejects, except for the caller's own abort. */
  async look(signal?: AbortSignal): Promise<DockerLook> {
    if (signal?.aborted) throw signal.reason;
    const [fresh, templates] = await Promise.all([this.snapshotInTime(signal), this.templates()]);
    const { snapshot, stale } = fresh;
    if (signal?.aborted) throw signal.reason;

    // The first look after the update: every name that is there is seen already; the introduction is shown instead.
    if (snapshot !== null && snapshot.listed && !stale && this.containers.seenNames() === null) {
      this.containers.addSeen(snapshot.summaries.map((summary) => summary.name));
    }
    const seen = new Set(this.containers.seenNames() ?? []);
    const rows = new Map(this.items.list('docker').map((item) => [item.ref, item]));
    // The introduction stands until it is hidden, or until the first row of a container is made (P5).
    let intro = this.containers.seenNames() !== null && !this.containers.introShown();
    if (intro && rows.size > 0) {
      this.containers.setIntroShown();
      intro = false;
    }

    // A container the app sees running no longer counts as one that did not start (Design 2, ED14); only from a fresh list.
    if (snapshot !== null && snapshot.listed && !stale) {
      for (const summary of snapshot.summaries) {
        const item = rows.get(summary.name);
        if (item === undefined || summary.state !== 'running') continue;
        try {
          if (this.containers.settings(item.id)?.startFailedAt != null) this.containers.markStartFailed(item.id, null);
        } catch (err) {
          this.log(`Merker „ließ sich nicht starten" nicht gelöscht (${err instanceof Error ? err.name : 'Fehler'})`);
        }
      }
    }

    const summaries = [...(snapshot?.summaries ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const checked = await this.pathFacts(summaries);
    const entries = summaries.map((summary): CatalogEntry => {
      const item = rows.get(summary.name) ?? null;
      return { summary, own: snapshot?.ownId != null && summary.id === snapshot.ownId, item, paths: this.pathsOf(summary, item, checked) };
    });
    return {
      access: stale ? 'unreachable' : (snapshot?.access ?? 'unreachable'),
      apiVersion: snapshot?.apiVersion ?? null,
      templates,
      entries,
      stale,
      intro,
      newNames: snapshot !== null && snapshot.listed && !stale
        ? entries.filter((entry) => entry.item === null && !entry.own && !seen.has(entry.summary.name)).map((entry) => entry.summary.name)
        : [],
    };
  }

  /**
   * For PATCH and the run: asks Docker afresh, waits up to requestMs, checks the paths of the container completely (not P4:
   * a path that hangs makes this throw). null: Docker does not list the name. Throws DockerError when Docker does not
   * answer, and what a path check throws.
   */
  async find(name: string, signal?: AbortSignal): Promise<CatalogEntry | null> {
    const limited = limitSignal(this.limits.requestMs, signal);
    const snapshot = await this.fetch(limited, signal);
    this.snapshot = snapshot;
    if (!snapshot.listed) throw new DockerError('list', 'unreachable', null, snapshot.access);
    const summary = snapshot.summaries.find((candidate) => candidate.name === name);
    if (summary === undefined) return null;
    const item = this.containers.byName(name);
    const choices = item === null ? {} : (this.containers.settings(item.id)?.pathChoices ?? {});
    const marked = this.marked();
    const paths: ContainerPath[] = [];
    for (const mount of uniqueMounts(summary.mounts)) {
      const early = classifyWithoutDisk(this.dataRoot, mount);
      const found = early !== null
        ? { status: early, hasTargetInside: false }
        : await this.bounded(classifyMount(this.dataRoot, mount, marked), limited);
      paths.push({
        source: mount.source, destination: mount.destination, status: found.status,
        ticked: isTicked(mount.source, found.status, choices), hasTargetInside: found.hasTargetInside,
      });
    }
    return { summary, own: snapshot.ownId !== null && summary.id === snapshot.ownId, item, paths };
  }

  /**
   * For the routes of „braucht" and the suggestions: asks Docker afresh (requestMs), without checking any path. Never
   * rejects, except for the caller's own abort; Docker not answering is the access `unreachable` with no names.
   */
  async listing(signal?: AbortSignal): Promise<DockerListing> {
    const snapshot = await this.fetch(limitSignal(this.limits.requestMs, signal), signal);
    this.snapshot = snapshot;
    if (!snapshot.listed) return { access: snapshot.access, names: new Set(), own: null };
    const own = snapshot.ownId === null ? undefined : snapshot.summaries.find((summary) => summary.id === snapshot.ownId);
    return { access: snapshot.access, names: new Set(snapshot.summaries.map((summary) => summary.name)), own: own?.name ?? null };
  }

  facts(look: DockerLook, entry: CatalogEntry | null, item: Item | null): ContainerFacts {
    const listed = !look.stale && (look.access === 'ok' || look.access === 'own_unknown');
    const settings = item === null ? null : this.containers.settings(item.id);
    let state: ContainerFacts['state'] = 'unknown';
    if (entry === null) state = listed ? 'gone' : 'unknown';
    else if (listed) state = stateOf(entry.summary.state);
    return {
      state,
      own: entry?.own ?? false,
      isNew: entry !== null && item === null && look.newNames.includes(entry.summary.name),
      configured: settings !== null,
      stopWaitSeconds: settings?.stopWaitSeconds ?? STOP_WAIT_DEFAULT_S,
      paths: entry?.paths ?? [],
      // Etappe 16: as stored, also while the container or its path is gone.
      excluded: item === null ? [] : [...item.excluded].sort(),
      needs: item === null ? [] : this.containers.needs(item.id).flatMap((id) => this.items.get(id)?.name ?? []),
      group: item === null ? [] : this.groupOf(item.id),
      setAside: item === null ? [] : this.viewsOf(this.containers.setAsideOf(item.id)),
      startFailedAt: settings?.startFailedAt ?? null,
      image: entry?.summary.image ?? '',
      noPathsOk: item !== null && this.settingsStore !== undefined && readNoPathsOk(this.settingsStore).includes(item.id),
      hidden: this.hiddenFact(entry, item),
    };
  }

  /** Hidden by the owner (by name) and switched off; a switched-on container is never hidden, whatever the list says. */
  private hiddenFact(entry: CatalogEntry | null, item: Item | null): boolean {
    const name = entry?.summary.name ?? item?.ref;
    if (name === undefined || this.settingsStore === undefined) return false;
    const on = item?.enabled === true && entry?.own !== true;
    return !on && readHidden(this.settingsStore, 'docker').includes(name);
  }

  /** Reads only memory and the database: the suggestions from the cache (a refresh it starts is never waited for). */
  areaFacts(look: DockerLook): DockerAreaFacts {
    return {
      access: look.access, apiVersion: look.apiVersion, templates: look.templates,
      intro: look.intro, newNames: look.newNames,
      suggestions: this.suggestions === undefined ? 0 : openSuggestions(this.suggestions.cached(), this.containers).length,
      setAside: this.viewsOf(this.containers.setAsideOrphans()),
    };
  }

  /** The other members of the group of `itemId` over „braucht" (ED9), in the order of stopping (P34); empty when alone. */
  private groupOf(itemId: string): string[] {
    const component = componentOf([itemId], this.containers);
    if (component.length < 2) return [];
    const ranks = this.containers.ranks();
    // Every member has a rank (a need joins two entries); the fallback only keeps the order complete.
    const order = stopOrder(component, this.containers, (id) => ranks.get(id) ?? Number.MAX_SAFE_INTEGER);
    return order.filter((id) => id !== itemId).flatMap((id) => this.items.get(id)?.name ?? []);
  }

  /** The rows as the page shows them, without those in the open journal of a whole restore (P53). */
  private viewsOf(rows: readonly SetAsideRow[]): SetAsideView[] {
    if (rows.length === 0) return [];
    const hidden = this.settingsStore === undefined ? new Set<string>() : journalSetAsideIds(this.settingsStore);
    return rows.filter((row) => !hidden.has(row.id)).map((row) => ({
      id: row.id, path: row.path, originalPath: row.originalPath, createdAt: row.createdAt, sizeBytes: row.sizeBytes,
      deleting: this.setAside?.deleting(row.id) ?? false,
    }));
  }

  dropCache(): void {
    this.snapshot = null;
    this.known.clear();
  }

  // --- the list ---

  /** The cached snapshot while it is fresh, else a new one; after listWaitMs the old one (or none), `stale`. */
  private async snapshotInTime(signal?: AbortSignal): Promise<{ snapshot: Snapshot | null; stale: boolean }> {
    const cached = this.snapshot;
    if (cached !== null && this.now() - cached.at < this.limits.listCacheMs) return { snapshot: cached, stale: false };
    let running = this.refreshing;
    if (running === null) {
      running = { promise: this.refresh(), waitedOut: false };
      this.refreshing = running;
      const done = (): void => {
        if (this.refreshing === running) this.refreshing = null;
      };
      void running.promise.then(done, done);
    }
    if (running.waitedOut) return { snapshot: cached, stale: true };
    const pending = running;
    let stop = (): void => {};
    const timeUp = new Promise<'late'>((resolve) => {
      const timer = setTimeout(() => resolve('late'), this.limits.listWaitMs);
      timer.unref();
      stop = () => clearTimeout(timer);
    });
    const aborted = new Promise<never>((_, reject) => {
      if (signal === undefined) return;
      const onAbort = (): void => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      void pending.promise.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {});
    });
    aborted.catch(() => {});
    try {
      const winner = await Promise.race([pending.promise, timeUp, aborted]);
      if (winner === 'late') {
        pending.waitedOut = true;
        return { snapshot: cached, stale: true };
      }
      return { snapshot: winner, stale: false };
    } finally {
      stop();
    }
  }

  private async refresh(): Promise<Snapshot> {
    const snapshot = await this.fetch(limitSignal(this.limits.requestMs));
    this.snapshot = snapshot;
    return snapshot;
  }

  /** Asks Docker. Rejects only when `caller` aborts; a failure of Docker is the state `unreachable`, with the old list kept. */
  private async fetch(signal: AbortSignal, caller?: AbortSignal): Promise<Snapshot> {
    const before = this.snapshot;
    try {
      const access = await this.engine.access(signal);
      if (access.state !== 'ok' && access.state !== 'own_unknown') {
        return { at: this.now(), access: access.state, apiVersion: access.apiVersion, summaries: before?.summaries ?? [], ownId: before?.ownId ?? null, listed: false };
      }
      const summaries = await this.engine.list(signal);
      return { at: this.now(), access: access.state, apiVersion: access.apiVersion, summaries, ownId: this.engine.ownId(), listed: true };
    } catch (err) {
      if (caller?.aborted) throw err;
      return { at: this.now(), access: 'unreachable', apiVersion: before?.apiVersion ?? null, summaries: before?.summaries ?? [], ownId: before?.ownId ?? null, listed: false };
    }
  }

  private async templates(): Promise<'ok' | 'not_mounted'> {
    try {
      const info = await fileCall(() => fsp.stat(this.templatesDir), undefined, { refuse: false });
      return info.isDirectory() ? 'ok' : 'not_mounted';
    } catch {
      return 'not_mounted';
    }
  }

  // --- the paths ---

  private pathsOf(summary: ContainerSummary, item: Item | null, checked: Map<string, PathFacts>): ContainerPath[] {
    const choices = item === null ? {} : (this.containers.settings(item.id)?.pathChoices ?? {});
    return uniqueMounts(summary.mounts).map((mount) => {
      const facts = checked.get(keyOf(mount)) ?? { status: 'readable' as const, hasTargetInside: false };
      return {
        source: mount.source, destination: mount.destination, status: facts.status,
        ticked: isTicked(mount.source, facts.status, choices), hasTargetInside: facts.hasTargetInside,
      };
    });
  }

  /**
   * The state of every path: the pure rule at once, the disk check from the cache or begun now and awaited for
   * pathWaitMs; for one not ready the last known state, or without one the pure rule (readable under dataRoot).
   */
  private async pathFacts(summaries: readonly ContainerSummary[]): Promise<Map<string, PathFacts>> {
    const out = new Map<string, PathFacts>();
    const awaited: Running<void>[] = [];
    const todo = new Map<string, DockerMount>();
    for (const summary of summaries) {
      for (const mount of uniqueMounts(summary.mounts)) {
        const key = keyOf(mount);
        const early = classifyWithoutDisk(this.dataRoot, mount);
        if (early !== null) {
          out.set(key, { status: early, hasTargetInside: false });
          continue;
        }
        todo.set(key, mount);
      }
    }
    const now = this.now();
    for (const [key, mount] of todo) {
      const cached = this.known.get(key);
      if (cached !== undefined && now - cached.at < this.limits.listCacheMs) continue;
      let running = this.checking.get(key);
      if (running === undefined) running = this.begin(key, mount);
      if (!running.waitedOut) awaited.push(running);
    }
    if (awaited.length > 0) {
      let stop = (): void => {};
      const timeUp = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          for (const running of awaited) running.waitedOut = true;
          resolve();
        }, this.pathWaitMs);
        timer.unref();
        stop = () => clearTimeout(timer);
      });
      try {
        await Promise.race([Promise.all(awaited.map((running) => running.promise)), timeUp]);
      } finally {
        stop();
      }
    }
    for (const key of todo.keys()) {
      out.set(key, this.known.get(key)?.facts ?? { status: 'readable', hasTargetInside: false });
    }
    return out;
  }

  /** One check of one source as a fileCall without a signal: never given up on, refused while too many hang. */
  private begin(key: string, mount: DockerMount): Running<void> {
    const marked = this.marked();
    const promise = fileCall(() => classifyMount(this.dataRoot, mount, marked)).then(
      (result) => {
        this.known.set(key, { at: this.now(), facts: { status: result.status, hasTargetInside: result.hasTargetInside } });
      },
      () => {},
    );
    const running: Running<void> = { promise, waitedOut: false };
    this.checking.set(key, running);
    void promise.finally(() => {
      if (this.checking.get(key) === running) this.checking.delete(key);
    });
    return running;
  }

  /** `work` or the end of `signal`, whichever comes first. */
  private bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      work.catch(() => {});
      return Promise.reject(signal.reason);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }
}

function keyOf(mount: DockerMount): string {
  return `${mount.type}\u0000${mount.source}`;
}

function stateOf(state: ContainerSummary['state']): ContainerFacts['state'] {
  switch (state) {
    case 'running': return 'running';
    case 'paused': return 'paused';
    case 'restarting': return 'restarting';
    default: return 'stopped';
  }
}
