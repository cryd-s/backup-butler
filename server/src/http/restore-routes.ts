import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  ApiErrorBody, ApiErrorCode, CheckDeleteResponse, DeleteStatesResponse, FailureReason, RunResult, RunStep, VmWholeCheck, VmWholeRequest,
  WholeRestoreCheck, WholeRestoreRequest,
} from '../api-types.ts';
import { areaOfRef, folderRef, type FolderRef } from '../app-restore/catalog.ts';
import { checkStates, deleteStates, type DeleteStatesEnd } from '../app-restore/delete-states.ts';
import type { OpenDownload } from '../app-restore/service.ts';
import { LIMITS, limitSignal, TimeLimitError } from '../limits.ts';
import { ResticError } from '../restic/client.ts';
import { DELETE_STATES_MAX, ZIP_ENTRIES_MAX } from '../restore/caps.ts';
import { restorePlaces } from '../restore/destination.ts';
import { StateRootError } from '../restore/errors.ts';
import { relPathOf } from '../restore/paths.ts';
import { failureOf, ITEM_ID, offsetOf, pathsOf, STATE_ID, STATUS } from '../restore/request.ts';
import { normalizeQuery } from '../restore/search.ts';
import { WindowsZipError } from '../restore/windows-zip.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import type { AppRestoreRequest, RestoreRequest, VmWholeRunRequest, WholeRunRequest } from '../runs/restore-run.ts';
import { resticDetail } from '../runs/runner.ts';
import type { Target } from '../store/targets.ts';
import { compareRunOrder } from '../targets/kinds.ts';
import type { TargetHealth } from '../targets/service.ts';
import type { AppDeps } from './app.ts';
import { type CheckPassword, fieldOf, sendTooManyAttempts } from './auth-routes.ts';
import { streamDownload, windowsAsking, type DownloadEnd } from './download-stream.ts';
import { fileAccessTimedOut, PATH_MAX, secondsOf, systemErrorCode } from './target-routes.ts';

export { contentDisposition } from './download-stream.ts';

// „Wiederherstellen" and „Stände löschen" (Spec 3.3, 3.4): everything the browser sends here is checked before it
// reaches a target, the disk or the queue. An id from a path only as its pattern allows, a path in a state only as
// relPathOf takes it, a place only by the rule of the folders; a state is deleted only after the form, the name and
// the account's password, in that order, and only by the exclusive work, which proves every id again at the target.
// The session guard protects every route, the request header the changing ones. What restic or rclone printed never
// reaches an answer, and the log only by the error's name and kind.

/** Unexpected errors are logged by name: restic's output and the store's messages stay out of the log. */
const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

/** The folder of every route but the lists: a folder of the app, or the id of a removed one. */
const FOLDER = '/api/restore/targets/:targetId/folders/:itemId';
/** The longest detail a step of the log takes. */
const DETAIL_MAX = 2000;

const UNREACHABLE: TargetHealth = { reachable: false, freeBytes: null, totalBytes: null };

function refuse(reply: FastifyReply, code: ApiErrorCode, named: { field?: string; targetName?: string } = {}): FastifyReply {
  return reply.code(STATUS[code] ?? 409).send({ error: { code, ...named } } satisfies ApiErrorBody);
}

/** The name, and the kind of a restic error or of the ZIP for Windows: never a message, never restic's output. */
function errorName(err: unknown): string {
  if (err instanceof ResticError || err instanceof WindowsZipError) return `${err.name} (${err.kind})`;
  return err instanceof Error ? err.name : `kein Error-Objekt (${typeof err})`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : `kein Error-Objekt (${typeof err})`;
}

/** The route as registered, never the path asked for (it can name a file). */
function routeOf(request: FastifyRequest): string {
  return `${String(request.routeOptions.method)} ${request.routeOptions.url}`;
}

/** The ids of states as the form takes them: 1 to DELETE_STATES_MAX, each exactly 64 lower-case hex, none twice. */
function stateIdsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > DELETE_STATES_MAX) return null;
  if (!value.every((id): id is string => typeof id === 'string' && STATE_ID.test(id))) return null;
  return new Set(value).size === value.length ? value : null;
}

type RestoreTo = { kind: 'original'; replace: boolean; previewId: string | undefined } | { kind: 'folder'; path: string };

/** Where a restore goes, as the form takes it; null for anything else. Nothing is looked up here. */
function restoreToOf(value: unknown): RestoreTo | null {
  const kind = fieldOf(value, 'kind');
  if (kind === 'original') {
    const replace = fieldOf(value, 'replace');
    const previewId = fieldOf(value, 'previewId');
    if (typeof replace !== 'boolean' || (previewId !== undefined && typeof previewId !== 'string')) return null;
    return { kind, replace, previewId };
  }
  if (kind === 'folder') {
    const dir = fieldOf(value, 'path');
    return typeof dir === 'string' && dir.length <= PATH_MAX ? { kind, path: dir } : null;
  }
  return null;
}

/**
 * A signal that aborts when the browser goes before its answer is finished (I2): a read it left gives up its place at
 * the gate, and its restic ends, as the download does. `gone`: the browser went.
 */
function browserLeaving(reply: FastifyReply): { signal: AbortSignal; gone(): boolean } {
  const abort = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) abort.abort();
  });
  return { signal: abort.signal, gone: () => abort.signal.aborted };
}

/** No answer for a browser that went: the connection is closed. */
function closeGone(reply: FastifyReply): FastifyReply {
  reply.hijack();
  reply.raw.destroy();
  return reply;
}

/**
 * The `root` of a request: a container's or a VM's state has several saved paths and every read names one (an absolute path as
 * text; the service checks it is one of the state's own paths); a folder has none (Design 10, P12). null: refused.
 */
function rootOf(ref: FolderRef, value: unknown): { root: string | undefined } | null {
  const container = areaOfRef(ref) !== 'folders';
  if (value === undefined) return container ? null : { root: undefined };
  if (!container) return null;
  // Any text a path can be (a drive letter on Windows, '/' elsewhere): the service checks it is one of the state's own paths.
  const ok = typeof value === 'string' && value.length > 0 && value.length <= PATH_MAX && value.isWellFormed() && !/\p{Cc}/u.test(value);
  return ok ? { root: value } : null;
}

/** The most paths a container's state is taken with in `expect` (a container has a handful). */
const WHOLE_EXPECT_MAX = 256;
const PLACE_NOW: ReadonlySet<unknown> = new Set(['missing', 'dir', 'file']);

/** What the dialog showed of the places (`expect`), as the form takes it; null for anything else. Nothing is looked up. */
function expectOf(value: unknown): WholeRestoreRequest['expect'] | null {
  if (!Array.isArray(value) || value.length > WHOLE_EXPECT_MAX) return null;
  const out: WholeRestoreRequest['expect'] = [];
  for (const one of value) {
    const where = fieldOf(one, 'path');
    const now = fieldOf(one, 'now');
    if (typeof where !== 'string' || where.length === 0 || where.length > PATH_MAX || !where.isWellFormed() || /\p{Cc}/u.test(where)) return null;
    if (!PLACE_NOW.has(now)) return null;
    out.push({ path: where, now: now as WholeRestoreRequest['expect'][number]['now'] });
  }
  return out;
}

const VM_SHOWN: ReadonlySet<unknown> = new Set(['running', 'off', 'gone']);
const VM_WAYS: ReadonlySet<unknown> = new Set(['beside', 'delete_first']);
const VM_DESCRIPTION: ReadonlySet<unknown> = new Set(['kept', 'restored']);

/** A list of paths as the form takes it: at most WHOLE_EXPECT_MAX well-formed paths without control characters. */
function shownPathsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > WHOLE_EXPECT_MAX) return null;
  if (!value.every((one): one is string => typeof one === 'string' && one.length > 0 && one.length <= PATH_MAX && one.isWellFormed() && !/\p{Cc}/u.test(one))) return null;
  return value;
}

/**
 * What the dialog of a whole VM showed (`expect`), as the form takes it; null for anything else. `present` (the files
 * there today) must be among `files`. Only compared with the server's check: the order takes the check's values, never
 * these.
 */
function vmExpectOf(value: unknown): VmWholeRequest['expect'] | null {
  const vm = fieldOf(value, 'vm');
  const way = fieldOf(value, 'way');
  const description = fieldOf(value, 'description');
  const files = shownPathsOf(fieldOf(value, 'files'));
  const present = shownPathsOf(fieldOf(value, 'present'));
  if (!VM_SHOWN.has(vm) || !VM_WAYS.has(way) || !VM_DESCRIPTION.has(description) || files === null || present === null) return null;
  if (!present.every((one) => files.includes(one))) return null;
  return {
    vm: vm as VmWholeRequest['expect']['vm'], way: way as VmWholeRequest['expect']['way'], files, present,
    description: description as VmWholeRequest['expect']['description'],
  };
}

/** The same paths in both, each once. */
function samePaths(ours: readonly string[], shown: readonly string[]): boolean {
  return new Set(ours).size === ours.length && new Set(shown).size === shown.length && ours.length === shown.length
    && shown.every((one) => ours.includes(one));
}

/** The id in item-<id> of the folder. */
function itemIdOf(ref: FolderRef): string {
  return ref.kind === 'app' ? ref.item.id : ref.itemId;
}

export function registerRestoreRoutes(app: FastifyInstance, deps: AppDeps, log: (line: string) => void, checkPassword: CheckPassword): void {
  const limits = deps.limits ?? LIMITS;
  // The places as a request checks them: refused while too many file accesses hang (the run checks again, F5).
  const places = restorePlaces({ sharesRoot: deps.sharesRoot, dataRoot: deps.dataRoot, fileSystemType: deps.fileSystemType, refuse: true });

  /** One line; never throws. */
  function logLine(line: string): void {
    try {
      log(line.replace(/\s+/g, ' '));
    } catch {
      // Nothing is left to tell.
    }
  }

  /**
   * The folder the path names: a malformed id is invalid_input, an unknown target or folder not_found. `area` (P46: the
   * query of a GET, the field of a POST) is only `'docker'`, `'vms'` or missing, else invalid_input with the field `area`; it tells
   * what a removed entry is (a container, a VM), an entry of the app has its own kind.
   */
  function folderOf(
    request: FastifyRequest, targetOverride?: string,
  ): { ref: FolderRef; stateId: string } | { refused: 'invalid_input' | 'not_found'; named?: { field: string } } {
    const params = request.params as { targetId?: string; itemId: string; stateId?: string };
    const { itemId, stateId } = params;
    const targetId = targetOverride ?? params.targetId!;
    if (!ITEM_ID.test(itemId) || (stateId !== undefined && !STATE_ID.test(stateId))) return { refused: 'invalid_input' };
    const asked = request.method === 'GET' ? (request.query as Record<string, unknown> | undefined)?.area : fieldOf(request.body, 'area');
    if (asked !== undefined && asked !== 'docker' && asked !== 'vms') return { refused: 'invalid_input', named: { field: 'area' } };
    const ref = folderRef(deps, targetId, itemId, asked === 'docker' || asked === 'vms' ? asked : 'folders');
    return ref === null ? { refused: 'not_found' } : { ref, stateId: stateId ?? '' };
  }

  /**
   * The answer to what a read or a check at a target threw (failureOf); anything else is thrown on (the error handler
   * logs its name and the kind of a restic error, never its message). `statesRoute`: a missing state is not_found (F-m7).
   */
  function answerFailure(request: FastifyRequest, reply: FastifyReply, err: unknown, target: Target, statesRoute = false): FastifyReply {
    // A root that is none of the state's paths (or a state that has none to ask for): the field is wrong, not the state.
    if (err instanceof StateRootError) return refuse(reply, 'invalid_input', { field: 'root' });
    const failure = failureOf(err, { statesRoute });
    if (failure === null) throw err;
    // A file access that did not answer in time, or refused while too many hang.
    if (failure.logLine === 'file' && err instanceof TimeLimitError) return fileAccessTimedOut(request, reply, err, log);
    if (failure.logLine === 'restic' && err instanceof ResticError) {
      // The command and the seconds, never a path or restic's words.
      const after = err.limitMs === null ? '' : ` nach ${secondsOf(err.limitMs)} s`;
      logLine(`Zeitgrenze: restic ${err.command}${after} aufgegeben (${routeOf(request)})`);
    }
    return refuse(reply, failure.code, failure.withTarget ? { targetName: target.name } : {});
  }

  /**
   * The other targets of the folder for check-delete, in the order of the runs, with what the cache of the lists knows
   * (null where it knows nothing). A folder of the app: the targets of its pair rows; without a count, a pair with a
   * success has states there. A removed folder has no pairs: every other target, known only by a count.
   */
  function othersOf(ref: FolderRef): CheckDeleteResponse['others'] {
    const itemId = itemIdOf(ref);
    const known = (target: Target, success: boolean): CheckDeleteResponse['others'][number] => {
      const states = deps.restore.cachedCount(target.id, itemId, ref.kind === 'former' ? areaOfRef(ref) : false);
      return { targetName: target.name, states, hasStates: states === null ? success : states > 0 };
    };
    if (ref.kind === 'app') {
      return deps.pairs.ofItem(itemId)
        .filter((pair) => pair.targetId !== ref.target.id)
        .map((pair) => ({ pair, target: deps.targets.get(pair.targetId) }))
        .filter((one): one is { pair: typeof one.pair; target: Target } => one.target !== null)
        .sort((a, b) => compareRunOrder(a.target, b.target))
        .map(({ pair, target }) => known(target, pair.lastSuccessAt !== null));
    }
    return deps.targets.list().filter((target) => target.id !== ref.target.id).sort(compareRunOrder).map((target) => known(target, false));
  }

  /**
   * A place the disk cannot tell about (EACCES, EIO, an error of the operating system): as „Neuer Ordner", to the person
   * it is not there. The log names the error's code only, never its message (it names the path). null for any other error.
   */
  function placeUnreadable(reply: FastifyReply, err: unknown): FastifyReply | null {
    const code = systemErrorCode(err);
    if (code === null) return null;
    logLine(`Ordner ließ sich nicht lesen: ${code}`);
    return refuse(reply, 'path_not_found');
  }

  app.get('/api/restore/folders', NAMED_ERRORS, async () => deps.restore.folders());

  app.get('/api/restore/targets/:targetId/former', NAMED_ERRORS, async (request, reply) => {
    const { targetId } = request.params as { targetId: string };
    const target = deps.targets.get(targetId);
    if (target === null) return refuse(reply, 'not_found');
    try {
      const former = await deps.restore.former(target.id);
      return former === null ? refuse(reply, 'not_found') : former;
    } catch (err) {
      return answerFailure(request, reply, err, target);
    }
  });

  app.get(`${FOLDER}/states`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const browser = browserLeaving(reply);
    try {
      return { states: await deps.restore.states(found.ref, browser.signal) };
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, found.ref.target, true);
    }
  });

  app.get(`${FOLDER}/states/:stateId/entries`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const query = request.query as Record<string, unknown>;
    const rel = relPathOf(query.path, { root: true });
    if (rel === null) return refuse(reply, 'invalid_input', { field: 'path' });
    const offset = offsetOf(query.offset);
    if (offset === null) return refuse(reply, 'invalid_input', { field: 'offset' });
    const asked = rootOf(found.ref, query.root);
    if (asked === null) return refuse(reply, 'invalid_input', { field: 'root' });
    const browser = browserLeaving(reply);
    try {
      return await deps.restore.entries(found.ref, found.stateId, rel, offset, browser.signal, asked.root);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, found.ref.target);
    }
  });

  app.get(`${FOLDER}/states/:stateId/search`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const q = (request.query as Record<string, unknown>).q;
    if (typeof q !== 'string' || normalizeQuery(q) === null) return refuse(reply, 'search_too_short');
    const asked = rootOf(found.ref, (request.query as Record<string, unknown>).root);
    if (asked === null) return refuse(reply, 'invalid_input', { field: 'root' });
    const browser = browserLeaving(reply);
    try {
      return await deps.restore.search(found.ref, found.stateId, q, browser.signal, asked.root);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, found.ref.target);
    }
  });

  // The top level of a container's state (P12): one row per saved path, and the description. The target comes by the query.
  app.get('/api/restore/folders/:itemId/states/:stateId/roots', NAMED_ERRORS, async (request, reply) => {
    const targetId = (request.query as Record<string, unknown>).targetId;
    if (typeof targetId !== 'string') return refuse(reply, 'invalid_input', { field: 'targetId' });
    const found = folderOf(request, targetId);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    if (areaOfRef(found.ref) === 'folders') return refuse(reply, 'not_found');
    const browser = browserLeaving(reply);
    try {
      return await deps.restore.roots(found.ref, found.stateId, browser.signal);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, found.ref.target);
    }
  });

  app.post(`${FOLDER}/states/:stateId/preview`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    // A removed container has no old place to go back to (P45): nothing to preview.
    if (found.ref.kind === 'former' && areaOfRef(found.ref) === 'docker') return refuse(reply, 'invalid_input', { field: 'area' });
    // A VM has no old place for a single file either (VD34): its files go into another folder.
    if (areaOfRef(found.ref) === 'vms') return refuse(reply, 'invalid_input', { field: 'area' });
    const paths = pathsOf(fieldOf(request.body, 'paths'));
    if (paths === null) return refuse(reply, 'invalid_input', { field: 'paths' });
    const asked = rootOf(found.ref, fieldOf(request.body, 'root'));
    if (asked === null) return refuse(reply, 'invalid_input', { field: 'root' });
    const browser = browserLeaving(reply);
    try {
      // The description and a single file never go back to the old place: nothing to preview there.
      if (asked.root !== undefined && (await deps.restore.rootKind(found.ref, found.stateId, asked.root, browser.signal)) !== 'dir') {
        return refuse(reply, 'invalid_input', { field: 'root' });
      }
      return await deps.restore.preview(found.ref, found.stateId, paths, browser.signal, asked.root);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      // The check of the old place met an error of the disk (EACCES, EIO): as for a restore, the place is not there.
      return placeUnreadable(reply, err) ?? answerFailure(request, reply, err, found.ref.target);
    }
  });

  // Zurückholen (Regel 6): a run of its own in the queue. Here only what the dialog showed is proven: the state, the
  // old place by the rule of the folders, and for „Ersetzen" the preview the dialog showed (Q1), read by its previewId
  // and handed to the run as it is; nothing here asks for a new preview, which would replace the dialog's (F1). The
  // run proves all of it again right before restic writes.
  app.post(`${FOLDER}/states/:stateId/restore`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const { ref, stateId } = found;
    const paths = pathsOf(fieldOf(request.body, 'paths'));
    if (paths === null) return refuse(reply, 'invalid_input', { field: 'paths' });
    const to = restoreToOf(fieldOf(request.body, 'to'));
    if (to === null) return refuse(reply, 'invalid_input', { field: 'to' });
    // A removed container gets its files into another folder only, never back to its old place (P45).
    if (ref.kind === 'former' && areaOfRef(ref) === 'docker' && to.kind === 'original') return refuse(reply, 'invalid_input', { field: 'to' });
    // A VM's file, disk or small, never goes back by itself to the old place (VD34); the whole VM has its own route.
    if (areaOfRef(ref) === 'vms' && to.kind === 'original') return refuse(reply, 'invalid_input', { field: 'to' });
    const asked = rootOf(ref, fieldOf(request.body, 'root'));
    if (asked === null) return refuse(reply, 'invalid_input', { field: 'root' });
    const { root } = asked;
    const container = root !== undefined;
    // Stopping the container for the restore: only for a container's old place (Design 10); the run does it (a later task).
    const stopContainer = fieldOf(request.body, 'stopContainer');
    if (stopContainer !== undefined && typeof stopContainer !== 'boolean') return refuse(reply, 'invalid_input', { field: 'stopContainer' });
    if (stopContainer === true && !(container && to.kind === 'original')) return refuse(reply, 'invalid_input', { field: 'stopContainer' });

    /** A place the disk cannot tell about (EACCES, EIO): as „Neuer Ordner", to the person it is not there. */
    const unreadable = (err: unknown): FastifyReply => {
      const answered = placeUnreadable(reply, err);
      if (answered === null) throw err;
      return answered;
    };
    let destination: RestoreRequest['to'];
    let state: Awaited<ReturnType<AppDeps['restore']['state']>>;
    let itemName: string | null;
    let chosen = paths;
    try {
      state = await deps.restore.state(ref, stateId, undefined, root);
      // A single file (of a VM: a disk, the description, NVRAM; of a container: a path saved as one file): restic restores a
      // folder of the state, so the file's folder is the tree and the file is its one chosen path; nothing else can be
      // chosen of a file. A folder root and a container's meta folder stay as they are.
      const area = areaOfRef(ref);
      const rootKind = root !== undefined && area !== 'folders' ? await deps.restore.rootKind(ref, stateId, root) : null;
      if (rootKind !== null && (area === 'vms' ? rootKind !== 'dir' : rootKind === 'file')) {
        if (paths.length > 0) return refuse(reply, 'invalid_input', { field: 'paths' });
        chosen = [`/${path.posix.basename(state.treeRoot)}`];
        state = { ...state, treeRoot: path.posix.dirname(state.treeRoot) };
      }
      if (to.kind === 'original') {
        // The description (in memory) and a single file never go back to the old place.
        if (root !== undefined && (await deps.restore.rootKind(ref, stateId, root)) !== 'dir') return refuse(reply, 'invalid_input', { field: 'to' });
        let original: { place: string; exists: boolean };
        try {
          original = root === undefined
            ? await places.original(state.paths[0]!, limitSignal(limits.fileAccessMs))
            : await (places.originalInData ?? places.original)(root, limitSignal(limits.fileAccessMs));
        } catch (err) {
          return unreadable(err);
        }
        let shown: ReadonlyMap<string, { sizeHere: number; mtimeHere: string }> | null = null;
        if (to.replace) {
          // Exactly the preview of this target, state, place and paths, still valid (Regel 7).
          const stored = to.previewId === undefined
            ? null
            : deps.previews.get(to.previewId, { targetId: ref.target.id, stateId, paths, place: original.place });
          if (stored === null) return refuse(reply, 'preview_expired');
          // Over the cap the dialog offered no „Ersetzen" (F1).
          if (stored.updated === null) return refuse(reply, 'invalid_input', { field: 'to' });
          shown = stored.updated;
        }
        destination = { kind: 'original', place: original.place, replace: to.replace, shown };
      } else {
        let parent: string;
        try {
          parent = await places.folderParent(to.path, limitSignal(limits.fileAccessMs));
        } catch (err) {
          return unreadable(err);
        }
        destination = { kind: 'folder', parent };
      }
      itemName = ref.kind === 'app' ? ref.item.name : await deps.restore.nameOf(ref);
    } catch (err) {
      return answerFailure(request, reply, err, ref.target);
    }
    // The folder has no state of this server any more: the state of the request went meanwhile.
    if (itemName === null) return refuse(reply, 'state_not_found');
    if (!deps.secrets.hasBackupPassword()) return refuse(reply, 'backup_password_required');
    const job: AppRestoreRequest = {
      targetId: ref.target.id, itemId: itemIdOf(ref), itemName, stateId, stateTime: state.time, treeRoot: state.treeRoot, paths: chosen,
      to: destination, area: areaOfRef(ref),
      ...(stopContainer === true ? { hold: { itemId: itemIdOf(ref), name: itemName } } : {}),
    };
    const runId = deps.queue.enqueueRestore(job);
    return reply.code(202).send({ runId });
  });

  // „Ganzen Container zurückspielen“ (4d, P47): the check writes nothing. Only a container with an entry of the app (P45).
  // „Ganze VM zurückspielen" (Etappe 5, VP23): a VM of the app, or a removed one with area=vms (VD33); the target first
  // (VD40). While a whole restore of the same VM waits or works, the check says `busy` (VP30).
  app.get(`${FOLDER}/states/:stateId/whole`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const area = areaOfRef(found.ref);
    if (area !== 'vms' && (found.ref.kind !== 'app' || area !== 'docker')) return refuse(reply, 'not_found');
    const browser = browserLeaving(reply);
    try {
      if (area === 'docker') return await deps.restore.wholeCheck(found.ref, found.stateId, browser.signal);
      // F24-2: an order of the same VM is looked at before the check (and once more after it).
      const check = await deps.restore.vmWholeCheck(found.ref, found.stateId, browser.signal, (uuid) => deps.queue.hasVmRestore(uuid));
      if (check.refusal === null && check.uuid !== '' && deps.queue.hasVmRestore(check.uuid)) {
        return { ...check, files: [], missingIsos: [], way: null, freeBytes: null, neededBytes: 0, refusal: { reason: 'busy' } } satisfies VmWholeCheck;
      }
      return check;
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, found.ref.target);
    }
  });

  // The order of a whole VM (VP23, VP30): the form (confirmName, startAfter, deleteFirst, expect), the backup password,
  // then the server's check again (an order of the same VM waiting or working is the refusal busy, before the check
  // itself); a refusal is 409 vm_restore_refused with it, before the typed name is compared (F24-1); the typed name must
  // be the VM's name as the check tells it (the name in the state); what the dialog showed (vm, way, files, the files
  // there today, the description kept or restored) must still hold, else 409 whole_restore_changed; „erst löschen" only
  // with confirmedLoss and only when the check says so; one order per VM (409 busy). The run gets the files from its own
  // check of the state, never from the body (nothing of the browser is ever replaced or deleted), and checks all of it
  // once more before the VM is touched.
  async function orderVmWhole(request: FastifyRequest, reply: FastifyReply, ref: FolderRef, stateId: string): Promise<FastifyReply | { runId: string }> {
    const body = request.body;
    const confirmName = fieldOf(body, 'confirmName');
    if (typeof confirmName !== 'string' || !confirmName.isWellFormed() || confirmName === '') return refuse(reply, 'invalid_input', { field: 'confirmName' });
    const startAfter = fieldOf(body, 'startAfter');
    if (typeof startAfter !== 'boolean') return refuse(reply, 'invalid_input', { field: 'startAfter' });
    const deleteFirst = fieldOf(body, 'deleteFirst');
    if (deleteFirst !== undefined && fieldOf(deleteFirst, 'confirmedLoss') !== true) return refuse(reply, 'invalid_input', { field: 'deleteFirst' });
    const shown = vmExpectOf(fieldOf(body, 'expect'));
    if (shown === null) return refuse(reply, 'invalid_input', { field: 'expect' });
    if (!deps.secrets.hasBackupPassword()) return refuse(reply, 'backup_password_required');

    const browser = browserLeaving(reply);
    let check: VmWholeCheck;
    const busy = (): FastifyReply => reply.code(409).send({ error: { code: 'vm_restore_refused', refusal: { reason: 'busy' } } } satisfies ApiErrorBody);
    try {
      check = await deps.restore.vmWholeCheck(ref, stateId, browser.signal, (uuid) => deps.queue.hasVmRestore(uuid));
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, ref.target);
    }
    if (browser.gone()) return closeGone(reply);
    // F24-1: a refusal first; it holds nothing secret, and a name the check does not know now is no input error.
    if (check.refusal !== null) {
      return reply.code(409).send({ error: { code: 'vm_restore_refused', refusal: check.refusal } } satisfies ApiErrorBody);
    }
    // Exactly the name the dialog asks for, case and white space included; both in NFC.
    if (confirmName.normalize('NFC') !== check.name.normalize('NFC')) return refuse(reply, 'invalid_input', { field: 'confirmName' });
    // What the dialog showed: the VM running, off or gone, the way, the same set of files, the same files there today
    // (a file there now is replaced only with the owner's tick, B9), the description kept or laid anew.
    const files = check.files.map((one) => one.path);
    const present = check.files.filter((one) => one.existsNow).map((one) => one.path);
    const { way } = check;
    const same = way !== null && shown.vm === check.vm && shown.way === way && samePaths(files, shown.files)
      && samePaths(present, shown.present) && shown.description === check.description;
    if (!same || way === null) return refuse(reply, 'whole_restore_changed');
    // „Erst löschen" only with the owner's confirmed loss, and only when the check found no room beside.
    if (way === 'delete_first' && deleteFirst === undefined) return refuse(reply, 'invalid_input', { field: 'deleteFirst' });
    if (way === 'beside' && deleteFirst !== undefined) return refuse(reply, 'invalid_input', { field: 'deleteFirst' });
    // One order per VM at a time (VP30): once more right before the queue (no await between them).
    if (deps.queue.hasVmRestore(check.uuid)) return busy();

    const job: VmWholeRunRequest = {
      wholeVm: true, targetId: ref.target.id, itemId: itemIdOf(ref), itemName: ref.kind === 'app' ? ref.item.name : check.name,
      uuid: check.uuid, stateId, stateTime: check.stateTime, startAfter,
      // The check's values, never the body's (F24-5).
      expect: { vm: check.vm, way, files, present, description: check.description },
    };
    const runId = deps.queue.enqueueRestore(job);
    return reply.code(202).send({ runId });
  }

  // The order (P47, P52): the typed name, the form of noCopy and expect, the backup password, then the server's check
  // again. Its refusal, a place that changed since the dialog, or a noCopy that does not fit the space are refused. The
  // run gets the paths and the time of the state from that check, never from the body (nothing of the browser is ever
  // renamed, deleted or written); it checks all of it once more before anything is stopped.
  app.post(`${FOLDER}/states/:stateId/whole`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const { ref, stateId } = found;
    if (areaOfRef(ref) === 'vms') return orderVmWhole(request, reply, ref, stateId);
    if (ref.kind !== 'app' || areaOfRef(ref) !== 'docker') return refuse(reply, 'not_found');
    const confirmName = fieldOf(request.body, 'confirmName');
    if (typeof confirmName !== 'string' || !confirmName.isWellFormed() || confirmName.normalize('NFC') !== ref.item.name.normalize('NFC')) {
      return refuse(reply, 'invalid_input', { field: 'confirmName' });
    }
    const noCopyField = fieldOf(request.body, 'noCopy');
    if (noCopyField !== undefined && fieldOf(noCopyField, 'confirmedLoss') !== true) return refuse(reply, 'invalid_input', { field: 'noCopy' });
    const noCopy = noCopyField !== undefined;
    const shown = expectOf(fieldOf(request.body, 'expect'));
    if (shown === null) return refuse(reply, 'invalid_input', { field: 'expect' });
    if (!deps.secrets.hasBackupPassword()) return refuse(reply, 'backup_password_required');

    const browser = browserLeaving(reply);
    let check: WholeRestoreCheck;
    try {
      check = await deps.restore.wholeCheck(ref, stateId, browser.signal);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, ref.target);
    }
    if (browser.gone()) return closeGone(reply);
    if (check.refusal !== null) {
      // „Pausiert" since the dialog's check: something changed since (the dialog checks again and shows its sentence).
      const code: ApiErrorCode = check.refusal.reason === 'place' ? 'restore_place_not_allowed'
        : check.refusal.reason === 'no_paths' ? 'invalid_input'
          : check.refusal.reason === 'paused' ? 'whole_restore_changed' : 'docker_unreachable';
      return refuse(reply, code);
    }
    // What the dialog showed of each place, as the check finds it now: the same paths, each with the same `now`.
    const byPath = new Map(shown.map((one) => [path.resolve(one.path), one.now]));
    const same = byPath.size === shown.length && shown.length === check.paths.length
      && check.paths.every((one) => byPath.get(path.resolve(one.path)) === one.now);
    if (!same) return refuse(reply, 'whole_restore_changed');
    // P52: without a copy only while a path that is there today is short of space; with a short path only without one.
    // M7 of the review of task 15: never without a copy while a path missing today is short (no deletion frees room for it).
    const shortThere = check.paths.some((one) => one.now !== 'missing' && one.space === 'short');
    const shortMissing = check.paths.some((one) => one.now === 'missing' && one.space === 'short');
    if (noCopy && (!shortThere || shortMissing)) return refuse(reply, 'invalid_input', { field: 'noCopy' });
    if (!noCopy && check.paths.some((one) => one.space === 'short')) return refuse(reply, 'invalid_input', { field: 'noCopy' });

    const job: WholeRunRequest = {
      whole: true, targetId: ref.target.id, itemId: ref.item.id, itemName: ref.item.ref, stateId, stateTime: check.stateTime,
      paths: check.paths.map((one) => ({ path: one.path, type: one.type })),
      expect: check.paths.map((one) => ({ path: one.path, now: one.now })),
      noCopy,
    };
    const runId = deps.queue.enqueueRestore(job);
    return reply.code(202).send({ runId });
  });

  // „Nur Docker“ (21.12.2026): only the Unraid template of the state, put back where the container has none. Only a
  // container with an entry of the app (P45). Nothing of the body is read: the run gets the name of the container and
  // the time of the state from the server, and no path at all. The run checks the target and the templates itself.
  app.post(`${FOLDER}/states/:stateId/template`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const { ref, stateId } = found;
    if (ref.kind !== 'app' || areaOfRef(ref) !== 'docker') return refuse(reply, 'not_found');
    if (!deps.secrets.hasBackupPassword()) return refuse(reply, 'backup_password_required');
    const browser = browserLeaving(reply);
    let stateTime: string | undefined;
    try {
      stateTime = (await deps.restore.states(ref, browser.signal)).find((one) => one.id === stateId)?.time;
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, ref.target);
    }
    if (browser.gone()) return closeGone(reply);
    if (stateTime === undefined) return refuse(reply, 'state_not_found');
    const job: WholeRunRequest = {
      whole: true, only: 'template', targetId: ref.target.id, itemId: ref.item.id, itemName: ref.item.ref, stateId, stateTime,
      paths: [], expect: [], noCopy: false,
    };
    const runId = deps.queue.enqueueRestore(job);
    return reply.code(202).send({ runId });
  });

  // Herunterladen (Spec 3.3): not in the queue, but at the gate of the target. No HEAD: it would read the whole state.
  app.get(`${FOLDER}/states/:stateId/download`, { ...NAMED_ERRORS, exposeHeadRoute: false }, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const { ref, stateId } = found;
    const rel = relPathOf((request.query as Record<string, unknown>).path, { root: true });
    if (rel === null) return refuse(reply, 'invalid_input', { field: 'path' });
    const asked = rootOf(ref, (request.query as Record<string, unknown>).root);
    if (asked === null) return refuse(reply, 'invalid_input', { field: 'root' });

    // Ends restic when the browser goes, before or while the bytes flow.
    const abort = new AbortController();
    const browser = { gone: false, settled: false };
    reply.raw.on('close', () => {
      if (browser.settled || reply.raw.writableFinished) return;
      browser.gone = true;
      abort.abort();
    });
    let itemName: string | null;
    let opened: OpenDownload;
    try {
      // A disk file of a VM is not downloaded (VD34: 100 GB through the browser); its small files are.
      if (areaOfRef(ref) === 'vms' && asked.root !== undefined && (await deps.restore.rootKind(ref, stateId, asked.root, abort.signal)) === 'disk') {
        return refuse(reply, 'invalid_input', { field: 'path' });
      }
      // Before the download takes its lease: one request holds one lease at a time (F-m8).
      itemName = ref.kind === 'app' ? ref.item.name : await deps.restore.nameOf(ref);
      // A folder for a browser on Windows: a ZIP with names Windows takes (Spec E2); for any other, restic's ZIP.
      const names = windowsAsking(request.headers['user-agent']) ? 'windows' : 'as-is';
      opened = await deps.restore.openDownload(ref, stateId, rel, abort.signal, names, asked.root);
    } catch (err) {
      if (browser.gone) {
        reply.hijack();
        reply.raw.destroy();
        return reply;
      }
      return answerFailure(request, reply, err, ref.target);
    }
    sendDownload(reply, ref, rel, itemName, opened, abort, browser);
    return reply;
  });

  /**
   * Sends the opened download (streamDownload) and logs it as an entry of its own, begun at once (F-m13). The lease
   * leaves once restic has ended, in every case. A download that fails after the head was sent ends with the
   * connection destroyed, so the browser reports it and keeps no cut-off file as complete (Q5).
   */
  function sendDownload(
    reply: FastifyReply, ref: FolderRef, rel: string, itemName: string | null, opened: OpenDownload, abort: AbortController,
    browser: { gone: boolean; settled: boolean },
  ): void {
    const target = ref.target;
    let runId: string;
    try {
      runId = deps.runs.add('manual', { kind: 'item', itemId: itemIdOf(ref) }, 'download');
      deps.runs.begin(runId, { itemCount: 1, areas: [areaOfRef(ref)] });
    } catch (err) {
      // Not logged, not sent: restic ends, the lease leaves with it (M9), the error handler answers.
      const leave = (): void => opened.lease.leave();
      opened.call.done.then(leave, leave);
      abort.abort();
      throw err;
    }
    emitRuns();

    const end = (result: RunResult, step: Pick<RunStep, 'level' | 'code' | 'data' | 'detail'>): void => {
      try {
        deps.runs.addStep(runId, { itemName, ...step });
      } catch (err) {
        logLine(`Herunterladen ${runId}: Schritt nicht aufgezeichnet: ${errorName(err)}`);
      }
      try {
        deps.runs.finish(runId, result, { newBytes: 0, itemCount: 1, areas: [areaOfRef(ref)] });
      } catch (err) {
        logLine(`Herunterladen ${runId} konnte nicht abgeschlossen werden: ${errorName(err)}`);
      }
      emitRuns();
    };

    /** How the download ended, in the log. What it throws goes to the line below, as everything after restic ended. */
    const ended = (outcome: DownloadEnd): void => {
      if (outcome.kind === 'sent') {
        end('ok', { level: 'info', code: 'downloaded', data: { path: rel, bytes: outcome.bytes, targetName: target.name }, detail: null });
        return;
      }
      if (outcome.kind === 'gone') {
        // The browser went: before restic ended, or after it, before it had every byte.
        end('cancelled', { level: 'warning', code: 'cancelled', data: {}, detail: null });
        return;
      }
      const err = outcome.error;
      // Its name only: the message could quote what restic printed.
      logLine(`Herunterladen ${runId} gescheitert: ${errorName(err)}`);
      const reason: FailureReason = err instanceof ResticError ? (err.kind === 'cancelled' ? 'other' : err.kind) : 'other';
      const data: RunStep['data'] = { path: rel, reason, targetName: target.name };
      if (err instanceof ResticError && (err.kind === 'timed_out' || err.kind === 'stalled') && err.limitMs !== null) {
        data.limitSeconds = secondsOf(err.limitMs);
      }
      // The ZIP for Windows over its caps (Spec E7): the step names why, and the cap of entries for the sentence of the log.
      if (err instanceof WindowsZipError && err.kind === 'too_large') {
        data.why = 'zip_too_large';
        data.limit = ZIP_ENTRIES_MAX;
      }
      // restic's words only for a target on a path: for any other they can quote its address (F-m19). The ZIP for Windows
      // says only `zip: <kind>` (never a name, never restic's words): kept for every target (B5).
      const detail = err instanceof WindowsZipError
        ? describeError(err)
        : resticDetail(target.kind, err instanceof ResticError ? err.detail : describeError(err));
      end('error', { level: 'error', code: 'download_failed', data, detail: detail?.slice(0, DETAIL_MAX) ?? null });
    };

    streamDownload(reply, opened, browser, ended, (err) => logLine(`Herunterladen ${runId} unerwartet beendet: ${errorName(err)}`));
  }

  /** Never throws: the hub calls the browsers' streams. */
  function emitRuns(): void {
    try {
      deps.events.emit({ type: 'changed', what: 'runs' });
    } catch (err) {
      logLine(`Protokoll nicht gemeldet: ${errorName(err)}`);
    }
  }

  // „Stände löschen", step 1 to 2 (Spec 3.4): what deleting the ticked states would leave, checked at a list read fresh
  // as a reader at the gate. Changes nothing; the name is compared only by the deletion.
  app.post(`${FOLDER}/states/check-delete`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const { ref } = found;
    const ids = stateIdsOf(fieldOf(request.body, 'stateIds'));
    if (ids === null) return refuse(reply, 'invalid_input', { field: 'stateIds' });
    // Design 2.7 (review B1 C1, A1 Minor 5): another server writes into a taken-over target under the same entry ids and
    // host; this one deletes no state there. Listing and restoring stay.
    if (ref.target.takenOverAt !== null) return refuse(reply, 'target_taken_over');
    if (deps.queue.exclusiveState() === 'busy') return refuse(reply, 'busy');
    const targetName = ref.target.name;
    let health: TargetHealth;
    try {
      health = await deps.targetService.check(ref.target.id);
    } catch {
      health = UNREACHABLE;
    }
    if (!health.reachable) {
      return refuse(reply, health.timedOutAfterMs === undefined ? 'target_unreachable' : 'target_timed_out', { targetName });
    }
    let check: ReturnType<typeof checkStates>;
    try {
      check = checkStates(await deps.restore.freshStates(ref), itemIdOf(ref), ids, { host: deps.restore.hostName() }, areaOfRef(ref));
    } catch (err) {
      return answerFailure(request, reply, err, ref.target);
    }
    // A state of another server has a code of its own (M11); anything else: the states changed.
    if (!check.ok) return refuse(reply, check.rule === 'host' ? 'states_other_host' : 'states_changed');
    const emptiesTarget = check.remaining === 0;
    const others = othersOf(ref);
    // As far as the server knows: a removed folder only when every other target is known as empty.
    const noneElsewhere = ref.kind === 'app' ? others.every((other) => !other.hasStates) : others.every((other) => other.states === 0);
    return {
      // Only a first upload makes room „for it": a check that makes room uploads nothing (A2 Minor 1).
      remaining: check.remaining, emptiesTarget, uploadWillYield: deps.queue.exclusiveState() === 'after_yield', others,
      noneLeftAnywhere: emptiesTarget && noneElsewhere, times: check.times,
    } satisfies CheckDeleteResponse;
  });

  // „Stände löschen" (Spec 3.4, steps 1 to 4): the form, the name, the password, each refusal before any work at the
  // target; then the exclusive work (Aufgabe 5), which closes the gate of the target itself and proves every id again.
  app.post(`${FOLDER}/states/delete`, NAMED_ERRORS, async (request, reply) => {
    const found = folderOf(request);
    if ('refused' in found) return refuse(reply, found.refused, found.named);
    const { ref } = found;
    const body = request.body;
    // (1) The form.
    const ids = stateIdsOf(fieldOf(body, 'stateIds'));
    if (ids === null) return refuse(reply, 'invalid_input', { field: 'stateIds' });
    const emptyConfirmed = fieldOf(body, 'emptyConfirmed');
    if (typeof emptyConfirmed !== 'boolean') return refuse(reply, 'invalid_input', { field: 'emptyConfirmed' });
    // Design 2.7: no state is deleted in a target another server took over; before the name and the password.
    if (ref.target.takenOverAt !== null) return refuse(reply, 'target_taken_over');
    // (2) The name, before the password, so that a typo costs no attempt. A folder of the app: its name as stored, both
    // in NFC. A removed folder: not empty here; the work compares it with the name derived from the fresh list.
    const name = fieldOf(body, 'name');
    if (typeof name !== 'string' || !(ref.kind === 'app' ? name.normalize('NFC') === ref.item.name.normalize('NFC') : name !== '')) {
      return refuse(reply, 'invalid_input', { field: 'name' });
    }
    // (3) The account's password, by the one check of the login: a wrong one counts in its throttle.
    const password = await checkPassword(request, { kind: 'account', password: fieldOf(body, 'password') });
    switch (password.outcome) {
      case 'throttled':
        return sendTooManyAttempts(reply, password.retryAfterSeconds);
      case 'no_account':
        return refuse(reply, 'setup_required');
      case 'wrong':
        logLine(`Fehlgeschlagene Bestätigung beim Löschen von Ständen von ${password.address}`);
        return refuse(reply, 'bad_credentials');
      case 'right':
        break;
    }
    // (4) The work, beside nothing else. Its signal aborts only when the app stops. The target is read again first: a
    // run that made room for the work may have found it taken over (it saves the settings last); nothing is called
    // there then, and nothing recorded.
    const work = deps.queue.exclusive(async (signal): Promise<DeleteStatesEnd | 'taken_over'> => {
      const fresh = deps.targets.get(ref.target.id);
      if (fresh !== null && fresh.takenOverAt !== null) return 'taken_over';
      return deleteStates(
        {
          items: deps.items, pairs: deps.pairs, targets: deps.targets, runs: deps.runs, events: deps.events, settings: deps.settings,
          serverName: deps.serverName, gate: deps.gate, targetService: deps.targetService, restic: deps.resticClient,
          limits: deps.limits, log: logLine,
        },
        { targetId: ref.target.id, itemId: itemIdOf(ref), ids, emptyConfirmed, area: areaOfRef(ref), formerName: ref.kind === 'former' ? name : undefined },
        signal,
      );
    });
    if (work === null) return refuse(reply, 'busy');
    let end: DeleteStatesEnd | 'taken_over';
    try {
      end = await work;
    } catch (err) {
      // A first upload, or a part of a check, that did not make room in time (S5, Design 4.6): the work never ran.
      if (err instanceof YieldTimeoutError) return refuse(reply, err.by === 'check' ? 'check_yielding' : 'upload_yielding');
      throw err;
    }
    if (end === 'taken_over') return refuse(reply, 'target_taken_over');
    if (end.ok) return { deleted: end.deleted, remaining: end.remaining, spaceFreedBy: end.spaceFreedBy } satisfies DeleteStatesResponse;
    switch (end.code) {
      case 'name_mismatch':
        return refuse(reply, 'invalid_input', { field: 'name' });
      case 'target_unreachable':
      case 'target_timed_out':
        return refuse(reply, end.code, { targetName: ref.target.name });
      default:
        return refuse(reply, end.code);
    }
  });
}
