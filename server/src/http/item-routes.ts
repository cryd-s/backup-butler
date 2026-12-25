import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ApiErrorBody, ApiErrorCode, FailureReason, RunResult, RunStep, SubfolderView, StickView } from '../api-types.ts';
import { fileCall } from '../fs/bounded.ts';
import { folderToBackUp, isAppdataShare, isStick, PathError, readSubfolders, STICK_NAME, stickDirNow } from '../fs/paths.ts';
import { LIMITS, limitSignal, limitStruck, TimeLimitError } from '../limits.ts';
import { type FolderFacts, folderFacts, folderItemView, itemParts, subfolderFacts } from '../overview/real.ts';
import { kindTagOf, ResticError } from '../restic/client.ts';
import { sameChoice } from '../runs/first-upload.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import { locksSuspect, resticDetail } from '../runs/runner.ts';
import { isDeepExclusion, type Item } from '../store/items.ts';
import { retentionOf } from '../store/retention.ts';
import { noteShrinkExpected } from '../store/shrink-expected.ts';
import { sizeOutdatedKey } from '../store/size-outdated.ts';
import { AlreadyAddedError, type Target } from '../store/targets.ts';
import { compareRunOrder } from '../targets/kinds.ts';
import type { TargetHealth } from '../targets/service.ts';
import { VirshError } from '../vm/types.ts';
import type { AppDeps } from './app.ts';
import { fieldOf } from './auth-routes.ts';
import { fileAccessTimedOut, PATH_MAX, secondsOf, slowListing, systemErrorCode } from './target-routes.ts';

// The session guard protects every route here, and the request header the
// changing ones. A folder from a request is checked by folderToBackUp
// (fs/paths.ts), the one rule the overview and the run apply to stored
// folders too; here only the shape of the body. Entries may change and go
// while a run works: the runner reads each entry again before its turn.

/** Unexpected errors are logged by name: the messages of the store and the disk name paths. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The rest answer 400. */
const STATUS: Partial<Record<ApiErrorCode, number>> = {
  path_not_found: 404, not_found: 404, already_added: 409,
  no_target: 409, busy: 409, target_unreachable: 409, backups_not_deleted: 500,
  timed_out: 504, target_timed_out: 409, backups_partly_deleted: 500, upload_yielding: 409, libvirt_unreachable: 503,
  check_yielding: 409, target_taken_over: 409,
};

const DETAIL_MAX = 2000;

/**
 * What the request to remove an entry with its backups is answered with: the
 * states removed, or why not, with the target it is about, or where it deleted
 * and where not.
 */
type Removal =
  | { removedStates: number }
  | { refused: ApiErrorCode; field?: string; targetName?: string; deletedIn?: string[]; notDeletedIn?: string[] };

/** How the work at one target ended: the step that tells it, and the states removed when forgetAll went through. */
interface TargetEnd {
  result: RunResult;
  step: Pick<RunStep, 'level' | 'code' | 'data' | 'detail'>;
  removed: number | null;
}

/** A stop of the app ended the work: what was removed by then is gone, no count is claimed. */
function interruptedEnd(): TargetEnd {
  return { result: 'interrupted', removed: null, step: { level: 'warning', code: 'interrupted', data: {}, detail: null } };
}

/** The result of a deletion: interrupted before error before ok. */
function worstOf(results: readonly RunResult[]): RunResult {
  if (results.includes('interrupted')) return 'interrupted';
  if (results.includes('error')) return 'error';
  return 'ok';
}

/** The name, and the kind of a restic error: never a message, never restic's output. */
function errorName(err: unknown): string {
  if (err instanceof ResticError) return `${err.name} (${err.kind})`;
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

function refuse(reply: FastifyReply, code: ApiErrorCode, field?: string): FastifyReply {
  const error: ApiErrorBody['error'] = field === undefined ? { code } : { code, field };
  return reply.code(STATUS[code] ?? 400).send({ error } satisfies ApiErrorBody);
}

/**
 * The name of a subfolder to leave out. An empty name or `.` would leave out
 * the whole folder, `..` the folder above it, and a separator a deeper or a
 * foreign folder.
 */
function isSubfolderName(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[\/\\\u0000]/.test(name);
}

/** The deselected subfolders, or null when the value is no list of such names. */
function excludedOf(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(isSubfolderName) ? value : null;
}

/** Etappe 16: the most deeper folders one entry leaves out. */
export const EXCLUDED_PATHS_MAX = 200;

/** A deeper folder to leave out: at least two parts, each the name of a subfolder (isSubfolderName). */
function isDeepPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > PATH_MAX) return false;
  const parts = value.split('/');
  return parts.length >= 2 && parts.every(isSubfolderName);
}

/** The deeper folders sent, or null when the value is no list of at most EXCLUDED_PATHS_MAX such paths. */
function excludedPathsOf(value: unknown): string[] | null {
  return Array.isArray(value) && value.length <= EXCLUDED_PATHS_MAX && value.every(isDeepPath) ? value : null;
}

/**
 * The deeper folders to store of those sent: each once, none inside another of them, none below a name of the first
 * level that is left out (`firstLevel`, as it is stored after the call). What falls away is no error.
 */
function deepKept(sent: readonly string[], firstLevel: readonly string[]): string[] {
  const unique = [...new Set(sent)];
  return unique.filter((one) => !firstLevel.includes(one.split('/')[0]!)
    && !unique.some((other) => one.startsWith(`${other}/`)));
}

/**
 * The deselected names of the first level to store: those sent, and every
 * stored one that is not a subfolder on disk now. A client lists only what it
 * sees, so a subfolder that is away for a while (a disk not mounted) keeps its
 * choice; when the folder cannot be read at all, every stored name is kept (a
 * folder that does not answer in time stores nothing: see the route). Each
 * name once. The deeper folders stored are not among them: the route keeps
 * them as they are unless the call sends its own list (Etappe 16).
 */
function withAbsentKept(sent: string[], stored: string[], facts: FolderFacts): string[] {
  const named = stored.filter((name) => !isDeepExclusion(name));
  const absent = facts.kind === 'present' ? named.filter((name) => !facts.subfolders.includes(name)) : named;
  return [...new Set([...sent, ...absent])];
}

export function registerItemRoutes(app: FastifyInstance, deps: AppDeps, log: (line: string) => void): void {
  const limits = deps.limits ?? LIMITS;

  /** A new limit for one file access of a request. */
  const fileLimit = (): AbortSignal => limitSignal(limits.fileAccessMs);

  /** The folder entry the route names; null when there is none. */
  function folderItem(params: unknown): Item | null {
    const { id } = params as { id: string };
    const item = deps.items.get(id);
    return item !== null && item.kind === 'folders' ? item : null;
  }

  /** The entry a removal names: a folder, a container or a VM; null when there is none. */
  function removableItem(params: unknown): Item | null {
    const { id } = params as { id: string };
    const item = deps.items.get(id);
    return item !== null && (item.kind === 'folders' || item.kind === 'docker' || item.kind === 'vms') ? item : null;
  }

  /**
   * A container that is switched on and that Docker lists (or may list: it cannot be told) is not removed (P16); one
   * Docker does not list any more is, whatever its switch says.
   */
  async function stillThere(item: Item, signal?: AbortSignal): Promise<boolean> {
    if (item.kind === 'vms') {
      // A VM that is switched on and that libvirt has is not removed; without the means to ask it counts as gone. When
      // libvirt does not answer, the VirshError goes to the caller: the app cannot know whether the VM is still there.
      if (!item.enabled || deps.vmPresent === undefined) return false;
      return deps.vmPresent(item.ref, signal);
    }
    if (item.kind !== 'docker' || !item.enabled || deps.docker === undefined) return false;
    const look = await deps.docker.catalog.look();
    const listed = !look.stale && (look.access === 'ok' || look.access === 'own_unknown');
    return !listed || look.entries.some((entry) => entry.summary.name === item.name);
  }

  /**
   * stillThere, with a refusal in place of a VirshError: a switched-on VM whose presence libvirt does not tell is not
   * removed (503 libvirt_unreachable); the owner switches it off first or tries again. Anything else is thrown.
   */
  async function thereOrRefused(item: Item, signal?: AbortSignal): Promise<boolean | 'libvirt_unreachable'> {
    try {
      return await stillThere(item, signal);
    } catch (err) {
      if (err instanceof VirshError && signal?.aborted !== true) return 'libvirt_unreachable';
      throw err;
    }
  }

  /** The cache of the containers and the pages' view follow a removed container. */
  function containerRemoved(item: Item): void {
    if (item.kind === 'docker') deps.docker?.catalog.dropCache();
  }

  /**
   * The targets a folder ticks: a list without duplicates of ids the store holds, and at least one as soon as there is a
   * target at all.
   */
  function isTickedList(ids: unknown): ids is string[] {
    if (!Array.isArray(ids)) return false;
    if (!ids.every((id) => typeof id === 'string' && deps.targets.get(id) !== null)) return false;
    if (new Set(ids).size !== ids.length) return false;
    return ids.length > 0 || deps.targets.list().length === 0;
  }

  // Etappe 21: whether the stick of Unraid can be backed up, for the dialog „Ordner hinzufügen". Only looks.
  app.get('/api/stick', async (): Promise<StickView> => {
    const dir = stickDirNow();
    if (dir === null) return { state: 'off' };
    if (deps.items.list('folders').some((item) => item.ref === dir)) return { state: 'added' };
    try {
      await fileCall(() => folderToBackUp(deps.sharesRoot, dir), fileLimit());
      return { state: 'ready', path: dir, name: STICK_NAME };
    } catch {
      return { state: 'missing' };
    }
  });

  app.post('/api/items/folders', NAMED_ERRORS, async (request, reply) => {
    const given = fieldOf(request.body, 'path');
    if (typeof given !== 'string' || given.length > PATH_MAX) return refuse(reply, 'invalid_input', 'path');
    const excluded = excludedOf(fieldOf(request.body, 'excluded'));
    if (excluded === null) return refuse(reply, 'invalid_input', 'excluded');
    // With exactly one target the list may be left out: it is that target. With more, what the last folder ticked.
    const sent = fieldOf(request.body, 'targetIds');
    /** What the request names, or what it leaves out: the only target, or what the last folder ticked. */
    const ticked = (): unknown => {
      if (sent !== undefined) return sent;
      const stored = deps.targets.list();
      return stored.length === 1 ? [stored[0]!.id] : deps.areas.defaultTargets('folders');
    };
    let targetIds = ticked();
    if (!isTickedList(targetIds)) return refuse(reply, 'invalid_input', 'targetIds');
    let folder: string;
    try {
      // Only reads; the entry is stored only once the check has answered in time.
      folder = await fileCall(() => folderToBackUp(deps.sharesRoot, given), fileLimit());
    } catch (err) {
      if (err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
      if (err instanceof PathError) return refuse(reply, err.code);
      throw err;
    }
    // Etappe 17: the appdata folder itself is never added; the folder picker shows it locked and says why. An entry
    // stored before stays as it is.
    if (isAppdataShare(deps.sharesRoot, folder)) return refuse(reply, 'path_not_allowed');
    // The check of the folder may have waited for the disk: a target removed meanwhile is no target to tick. What the
    // request left out is worked out again; only a target the request itself named can be refused.
    if (sent === undefined) targetIds = ticked();
    if (!isTickedList(targetIds)) return refuse(reply, 'invalid_input', 'targetIds');
    let item: Item;
    try {
      item = deps.items.addFolder(folder, excluded, targetIds, isStick(folder) ? STICK_NAME : undefined);
    } catch (err) {
      if (err instanceof AlreadyAddedError) return refuse(reply, 'already_added');
      throw err;
    }
    // What the person ticked is what the next folder ticks beforehand.
    if (targetIds.length > 0) deps.areas.setDefaultTargets('folders', targetIds);
    // The folder has just been checked; only its subfolders are read for the answer, unknown when not in time.
    return reply.code(201).send(
      folderItemView(item, itemParts(deps, item, new Date()), await subfolderFacts(folder, fileLimit()), deps.sharesRoot),
    );
  });

  app.get('/api/items/:id/subfolders', NAMED_ERRORS, async (request, reply) => {
    const item = folderItem(request.params);
    if (item === null) return refuse(reply, 'not_found');
    let present: { name: string }[];
    const began = performance.now();
    let read = 0;
    try {
      // Etappe 15: the check within a file access, the entries within their own, longer limit (as GET /api/browse).
      const folder = await fileCall(() => folderToBackUp(deps.sharesRoot, item.ref), fileLimit());
      present = await fileCall(
        () => readSubfolders(folder, undefined, (count) => { read = count; }), limitSignal(limits.folderListMs),
      );
    } catch (err) {
      if (err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
      if (err instanceof PathError) return refuse(reply, err.code);
      const code = systemErrorCode(err);
      if (code === null) throw err;
      // No permission, a name too long, a link loop: to the person the folder is not there.
      log(`Ordner ließ sich nicht lesen: ${code}`);
      return refuse(reply, 'path_not_found');
    }
    slowListing(request, performance.now() - began, read, log);
    // Deselected names that are gone do not show; a new subfolder is selected.
    return present.map((sub): SubfolderView => ({ name: sub.name, selected: !item.excluded.includes(sub.name) }));
  });

  app.patch('/api/items/:id', NAMED_ERRORS, async (request, reply) => {
    const enabled = fieldOf(request.body, 'enabled');
    const given = fieldOf(request.body, 'excluded');
    const givenPaths = fieldOf(request.body, 'excludedPaths');
    if (enabled === undefined && given === undefined && givenPaths === undefined) return refuse(reply, 'invalid_input');
    if (enabled !== undefined && typeof enabled !== 'boolean') return refuse(reply, 'invalid_input', 'enabled');
    const excluded = given === undefined ? undefined : excludedOf(given);
    if (excluded === null) return refuse(reply, 'invalid_input', 'excluded');
    const excludedPaths = givenPaths === undefined ? undefined : excludedPathsOf(givenPaths);
    if (excludedPaths === null) return refuse(reply, 'invalid_input', 'excludedPaths');
    const asked = folderItem(request.params);
    if (asked === null) return refuse(reply, 'not_found');
    let facts: FolderFacts;
    try {
      // Only reads. Its own errors become facts (a folder that cannot be read keeps every stored name): only the
      // limit, or a refusal while too many accesses hang, rejects here.
      facts = await fileCall(() => folderFacts(deps.sharesRoot, asked.ref), fileLimit());
    } catch (err) {
      if (!(err instanceof TimeLimitError)) throw err;
      // Without the subfolders, a name just ticked again would stay deselected: nothing is stored.
      if (excluded !== undefined) return fileAccessTimedOut(request, reply, err, log);
      // The switch alone needs no disk, nor the list of the deeper folders (Etappe 16).
      facts = { kind: 'unknown' };
    }
    // Read again after the wait for the disk: the entry may have changed or gone meanwhile.
    const item = folderItem(request.params);
    if (item === null) return refuse(reply, 'not_found');
    let next: string[] | undefined;
    if (excluded !== undefined || excludedPaths !== undefined) {
      const firstLevel = excluded === undefined
        ? item.excluded.filter((name) => !isDeepExclusion(name))
        : withAbsentKept(excluded, item.excluded, facts);
      // Without a list of its own the call leaves the deeper folders as they are.
      const deep = excludedPaths === undefined ? item.excluded.filter(isDeepExclusion) : deepKept(excludedPaths, firstLevel);
      next = [...firstLevel, ...deep];
    }
    const changed = deps.items.update(item.id, { enabled, excluded: next });
    // Etappe 16: more left out, so the next backup may be much smaller without anything being wrong.
    if (next !== undefined) noteShrinkExpected(deps.settings, item.id, item.excluded, next);
    if (next !== undefined && !sameChoice(next, item.excluded)) {
      // The size of the last backup is that of the old choice: no estimate any more (store/size-outdated.ts).
      deps.settings.set(sizeOutdatedKey(item.id), '1');
      // Beta, 20.12.2026: a first upload under way was measured with the old choice. Its size must not stand any
      // longer („132 MB von 8 GB" with one subfolder ticked), and a backup that works right now starts anew.
      if (deps.pairs.restartUploads(item.id, new Date().toISOString()) > 0) deps.events.emit({ type: 'changed', what: 'overview' });
      deps.queue.choiceChanged(item.id);
    }
    return folderItemView(changed, itemParts(deps, changed, new Date()), facts, deps.sharesRoot);
  });

  // The targets a folder ticks and its own numbers, together: the dialog „Wohin und wie lange". Which pairs it has is
  // decided by the next run; nothing is started or removed here.
  app.put('/api/items/:id/settings', NAMED_ERRORS, async (request, reply) => {
    const item = folderItem(request.params);
    if (item === null) return refuse(reply, 'not_found');
    const targetIds = fieldOf(request.body, 'targetIds');
    if (!isTickedList(targetIds)) return refuse(reply, 'invalid_input', 'targetIds');
    const sent = fieldOf(request.body, 'retention');
    const retention = sent === null ? null : retentionOf(sent);
    if (sent !== null && retention === null) return refuse(reply, 'invalid_input', 'retention');
    deps.items.update(item.id, { targetIds, retention });
    deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(204).send();
  });

  app.delete('/api/items/:id', NAMED_ERRORS, async (request, reply) => {
    const item = removableItem(request.params);
    if (item === null) return refuse(reply, 'not_found');
    const there = await thereOrRefused(item);
    if (there === 'libvirt_unreachable') return refuse(reply, there);
    if (there) return refuse(reply, 'invalid_input', 'enabled');
    // Only the entry goes; its backups stay in the target.
    if (deps.items.get(item.id) !== null) deps.items.remove(item.id);
    containerRemoved(item);
    return reply.code(204).send();
  });

  /** The targets that hold a pair row of the folder, ticked now or before, in the order of the runs. */
  function targetsWithPairs(itemId: string): Target[] {
    return deps.pairs.ofItem(itemId)
      .map((pair) => deps.targets.get(pair.targetId))
      .filter((target): target is Target => target !== null)
      .sort(compareRunOrder);
  }

  /**
   * Design 2.7 (review B1 C1): the first of these targets that another server took over, or null. That server writes
   * there under the same entry ids and the same host, so a forget by the entry's tags would take its states too, and
   * an unlock its live locks. No answer of a removal says truthfully that the backups there stay for good (each asks
   * for a retry that deletes the rest), so the whole removal is refused before anything is called anywhere.
   */
  function takenOverOf(targets: readonly Target[]): Target | null {
    return targets.find((target) => target.takenOverAt !== null) ?? null;
  }

  /** One line; never throws. */
  function logLine(line: string): void {
    try {
      log(line.replace(/\s+/g, ' '));
    } catch {
      // Nothing is left to tell.
    }
  }

  /** A line when the limit of the work at a target strikes; never a path, never a name. */
  function limitLine(limitMs: number): void {
    logLine(`Zeitgrenze: Backups löschen nach ${secondsOf(limitMs)} s abgebrochen`);
  }

  /**
   * Checks one target before anything is deleted anywhere: null when it holds
   * the stored id, otherwise how the deletion ends. The check ends at its own
   * limit, at the latest at the limit of the work at this target, or at a stop.
   */
  async function checkForDeletion(target: Target, queueSignal: AbortSignal): Promise<{ end: TargetEnd; removal: Removal } | null> {
    const limitMs = limits.of('forgetAll', target.kind);
    const work = limitSignal(limitMs, queueSignal);
    const named = { targetName: target.name, targetKind: target.kind };
    let health: TargetHealth;
    try {
      health = await deps.targetService.check(target.id, work);
    } catch {
      health = { reachable: false, freeBytes: null, totalBytes: null };
    }
    // Read right after the check: ended by this signal, it answers not reachable without a limit of its own.
    /** The step names the target and its kind; the answer names the target. */
    const unreachable = (code: 'target_unreachable' | 'target_timed_out', data: RunStep['data']) => ({
      end: { result: 'error', removed: null, step: { level: 'error', code: 'target_unreachable', data, detail: null } } satisfies TargetEnd,
      removal: { refused: code, targetName: target.name } satisfies Removal,
    });
    if (work.aborted) {
      if (limitStruck(work) !== null) {
        limitLine(limitMs);
        return unreachable('target_timed_out', { reason: 'timed_out', limitSeconds: secondsOf(limitMs), ...named });
      }
      return { end: interruptedEnd(), removal: { refused: 'backups_not_deleted' } };
    }
    if (health.reachable) return null;
    // Not reachable means: not the expected target. Nothing is written to it, not even an unlock.
    if (health.timedOutAfterMs === undefined) return unreachable('target_unreachable', named);
    return unreachable('target_timed_out', { reason: 'timed_out', limitSeconds: secondsOf(health.timedOutAfterMs), ...named });
  }

  /**
   * Removes every state of the folder from one target, unlock and forgetAll
   * within the limit of the work at this target. Never throws; a forget that
   * this work aborted claims no count (it may have removed states already).
   * `onLimit` is called when the limit strikes while restic still works.
   */
  async function deleteIn(item: Item, target: Target, queueSignal: AbortSignal, onLimit: () => void): Promise<TargetEnd> {
    const limitMs = limits.of('forgetAll', target.kind);
    // It aborts at its time even after the work has ended, so its listener goes then.
    const work = limitSignal(limitMs, queueSignal);
    const onAbort = (): void => {
      if (limitStruck(work) === null) return;
      limitLine(limitMs);
      onLimit();
    };
    work.addEventListener('abort', onAbort, { once: true });
    try {
      const repo = deps.targetService.access(target);
      // No run works beside this: removing every lock can hit none that is alive.
      await deps.resticClient.unlock(repo, { all: locksSuspect(deps.settings, new Date()), signal: work });
      // The tags come from the stored entry, never from the request.
      const { removed } = await deps.resticClient.forgetAll(repo, [kindTagOf(item.kind), `item-${item.id}`], work);
      return {
        result: 'ok', removed,
        step: { level: 'info', code: 'states_deleted', data: { count: removed, targetName: target.name }, detail: null },
      };
    } catch (err) {
      // Ended by this work's signal: the client names a limit as timed_out, a stop as cancelled. Either goes the way
      // of an aborted deletion, which may have removed states already.
      if (err instanceof ResticError && (err.kind === 'cancelled' || err.kind === 'timed_out') && work.aborted) {
        if (limitStruck(work) !== null) {
          return {
            result: 'error', removed: null,
            step: {
              level: 'error', code: 'delete_timed_out', data: { targetName: target.name, limitSeconds: secondsOf(limitMs) }, detail: null,
            },
          };
        }
        if (queueSignal.aborted) return interruptedEnd();
      }
      logLine(`Backups ließen sich nicht löschen: ${errorName(err)}`);
      const [reason, detail]: [FailureReason, string | null] = err instanceof ResticError
        ? [err.kind === 'cancelled' ? 'other' : err.kind, resticDetail(target.kind, err.detail)]
        : ['other', describeError(err)];
      return {
        result: 'error', removed: null,
        step: { level: 'error', code: 'delete_failed', data: { reason, targetName: target.name }, detail: detail?.slice(0, DETAIL_MAX) ?? null },
      };
    } finally {
      work.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The exclusive work of a removal with the backups (Spec 2.4, decided
   * 30.11.): every target with a pair row of the folder is checked first, and
   * while one of them is not reachable nothing is deleted anywhere. Then, one
   * target after the other, every state of the folder goes, and its pair row
   * with it. When a target fails, the work stops there and the folder stays: a
   * second try deletes the rest. Recorded in the log from its start, one step
   * per target, ended when restic has ended. `answer` may be called before
   * that, when the limit of the work at a target strikes; the first answer
   * counts. A folder without pair rows has nothing in any target: it goes.
   */
  async function removeWithBackups(
    id: string, answer: (removal: Removal) => void, queueSignal: AbortSignal,
  ): Promise<void> {
    // Read again inside the work: the entry and its pairs as stored now.
    const item = deps.items.get(id);
    if (item === null || (item.kind !== 'folders' && item.kind !== 'docker' && item.kind !== 'vms')) return answer({ refused: 'not_found' });
    // A container may have been switched on while the work waited. A stop of the app while libvirt is asked deletes
    // nothing, as a stop during the checks of the targets.
    let there: boolean | 'libvirt_unreachable';
    try {
      there = await thereOrRefused(item, queueSignal);
    } catch (err) {
      if (queueSignal.aborted) return answer({ refused: 'backups_not_deleted' });
      throw err;
    }
    if (there === 'libvirt_unreachable') return answer({ refused: there });
    if (there) return answer({ refused: 'invalid_input', field: 'enabled' });
    const area = item.kind;
    const targets = targetsWithPairs(item.id);
    // Read as stored now: a run that made room for this work may have found a target taken over (it saves the settings
    // last). Nothing is recorded, as for the refusal before the work.
    const taken = takenOverOf(targets);
    if (taken !== null) return answer({ refused: 'target_taken_over', targetName: taken.name });
    if (targets.length === 0) {
      deps.items.remove(item.id);
      containerRemoved(item);
      deps.events.emit({ type: 'changed', what: 'overview' });
      return answer({ removedStates: 0 });
    }

    const runId = deps.runs.add('manual', { kind: 'item', itemId: item.id }, 'delete');
    const deletedIn: string[] = [];
    let removedStates = 0;
    /** Set once an answer has gone before the work ended: the entry then stays, whatever follows. */
    let answeredEarly = false;
    /** What a deletion that ends before target `index` is answered with. */
    const notAll = (index: number): Removal => (deletedIn.length === 0
      ? { refused: 'backups_not_deleted' }
      : { refused: 'backups_partly_deleted', deletedIn: [...deletedIn], notDeletedIn: targets.slice(index).map((t) => t.name) });
    const results: RunResult[] = [];
    /** One step; a step that cannot be written is logged by the name of its error. */
    const record = (end: TargetEnd): void => {
      results.push(end.result);
      try {
        deps.runs.addStep(runId, { itemName: item.name, ...end.step });
      } catch (err) {
        logLine(`Löschen ${runId}: Schritt nicht aufgezeichnet: ${errorName(err)}`);
      }
    };
    let refusal: Removal | null = null;
    try {
      deps.runs.begin(runId, { itemCount: 1, areas: [area] });
      deps.events.emit({ type: 'changed', what: 'runs' });
      for (const target of targets) {
        const refused = await checkForDeletion(target, queueSignal);
        if (refused === null) continue;
        record(refused.end);
        refusal = refused.removal;
        break;
      }
      if (refusal === null) {
        for (const [index, target] of targets.entries()) {
          const end = await deleteIn(item, target, queueSignal, () => {
            answeredEarly = true;
            answer(notAll(index));
          });
          record(end);
          // What restic reports as removed is gone, also after the time was up: the target should hold that many
          // fewer, and the pair has nothing left there.
          if (end.removed !== null) {
            removedStates += end.removed;
            deletedIn.push(target.name);
            try {
              deps.targets.addExpectedStates(target.id, -end.removed);
            } catch (err) {
              logLine(`Löschen ${runId}: Zahl der Stände nicht nachgeführt: ${errorName(err)}`);
            }
            deps.pairs.remove(item.id, target.id);
          }
          if (end.removed === null || answeredEarly) {
            refusal = notAll(index + (end.removed === null ? 0 : 1));
            break;
          }
        }
      }
    } catch (err) {
      logLine(`Backups löschen unerwartet beendet: ${errorName(err)}`);
      record({
        result: 'error', removed: null,
        step: { level: 'error', code: 'delete_failed', data: { reason: 'other' }, detail: describeError(err).slice(0, DETAIL_MAX) },
      });
      refusal = notAll(deletedIn.length);
    }

    try {
      deps.runs.finish(runId, worstOf(results), { newBytes: 0, itemCount: 1, areas: [area] });
    } catch (err) {
      logLine(`Löschen ${runId} konnte nicht abgeschlossen werden: ${errorName(err)}`);
    }
    deps.events.emit({ type: 'changed', what: 'runs' });

    // After the time is up the answer has gone already: the entry stays, even when the forget went through late.
    if (refusal !== null) return answer(refusal);
    // Another tab may have removed it meanwhile, keeping the backups: what was asked for is done all the same.
    if (deps.items.get(item.id) !== null) deps.items.remove(item.id);
    containerRemoved(item);
    deps.events.emit({ type: 'changed', what: 'overview' });
    answer({ removedStates });
  }

  app.post('/api/items/:id/remove', NAMED_ERRORS, async (request, reply) => {
    const item = removableItem(request.params);
    if (item === null) return refuse(reply, 'not_found');
    const there = await thereOrRefused(item);
    if (there === 'libvirt_unreachable') return refuse(reply, there);
    if (there) return refuse(reply, 'invalid_input', 'enabled');
    if (fieldOf(request.body, 'backups') !== 'delete') return refuse(reply, 'invalid_input', 'backups');
    // The stored name as typed, case and white space included: the person proves which folder's backups go.
    // Both in NFC, so a name stored decomposed (made on a Mac) can be typed.
    const name = fieldOf(request.body, 'name');
    if (typeof name !== 'string' || name.normalize('NFC') !== item.name.normalize('NFC')) {
      return refuse(reply, 'invalid_input', 'name');
    }
    // Before the queue: nothing waits for room, nothing is called at any target.
    const taken = takenOverOf(targetsWithPairs(item.id));
    if (taken !== null) {
      return reply.code(409).send({ error: { code: 'target_taken_over', targetName: taken.name } } satisfies ApiErrorBody);
    }
    const outcome = Promise.withResolvers<Removal>();
    // Q5: no read at any target of the folder while its states go.
    const work = deps.queue.exclusive(
      (signal) => removeWithBackups(item.id, outcome.resolve, signal),
      // Read when the work begins: a pair row made while it waited for room counts too.
      { targetIds: () => targetsWithPairs(item.id).map((t) => t.id) },
    );
    if (work === null) return refuse(reply, 'busy');
    // A first upload, or a part of a check, that did not make room in time (S5, Design 4.6): the work never ran. An
    // error that leaves the work (the log cannot be written) is answered as unexpected; a later one changes nothing.
    work.catch((err: unknown) => {
      if (err instanceof YieldTimeoutError) outcome.resolve({ refused: err.by === 'check' ? 'check_yielding' : 'upload_yielding' });
      else outcome.reject(err);
    });
    const removal = await outcome.promise;
    if ('refused' in removal) {
      const { refused: code, ...named } = removal;
      return reply.code(STATUS[code] ?? 400).send({ error: { code, ...named } } satisfies ApiErrorBody);
    }
    return removal;
  });

  app.post('/api/items/:id/confirm-size', NAMED_ERRORS, async (request, reply) => {
    // Etappe 16: a container too (it may have left out a big folder); a VM still not.
    const { id } = request.params as { id: string };
    const item = deps.items.get(id);
    if (item === null || (item.kind !== 'folders' && item.kind !== 'docker')) return refuse(reply, 'not_found');
    // The hold belongs to the folder and ends in every target at once.
    let changed = false;
    if (deps.items.sourceState(item.id).holdBytes !== null) {
      deps.items.setSourceState(item.id, { holdBytes: null });
      changed = true;
    }
    // A pair that was a warning only for the hold is in order; one whose last backup was also incomplete stays a
    // warning until its next backup.
    for (const pair of deps.pairs.ofItem(item.id)) {
      if (pair.lastResult !== 'warning' || pair.lastWarning !== null) continue;
      deps.pairs.update(item.id, pair.targetId, { lastResult: 'ok' });
      changed = true;
    }
    if (changed) deps.events.emit({ type: 'changed', what: 'overview' });
    return reply.code(204).send();
  });
}
