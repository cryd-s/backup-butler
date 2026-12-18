import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  ApiErrorBody, ApiErrorCode, AreaKind, EntriesResponse, EntryView, RestoreFolder, RunDetail, StateRoot, StateRootsResponse, StateView,
} from '../../server/src/api-types.ts';
import { fileCall } from '../../server/src/fs/bounded.ts';
import { streamDownload } from '../../server/src/http/download-stream.ts';
import { PathError } from '../../server/src/fs/paths.ts';
import { LIMITS, limitSignal, TimeLimitError } from '../../server/src/limits.ts';
import { ResticError, type KindTag, type SnapshotInfo } from '../../server/src/restic/client.ts';
import { treePathOf } from '../../server/src/restic/tree-path.ts';
import { StateNotFoundError, StatePathNotFoundError, StateUnsupportedError } from '../../server/src/restore/errors.ts';
import { formerName } from '../../server/src/restore/former-name.ts';
import { relPathOf } from '../../server/src/restore/paths.ts';
import { stateOf, stateRootOf, type OpenDownload } from '../../server/src/restore/reader.ts';
import { containerRootsOf, isVmDisk, vmRootOf, vmRootsOf } from '../../server/src/restore/state-roots.ts';
import { WindowsZipError } from '../../server/src/restore/windows-zip.ts';
import { failureOf, ITEM_ID, offsetOf, pathsOf, STATE_ID, STATUS } from '../../server/src/restore/request.ts';
import { normalizeQuery } from '../../server/src/restore/search.ts';
import { isInternetKind } from '../../server/src/targets/kinds.ts';
import { includeChars } from './case-names.ts';
import { INCLUDE_CHARS_MAX_WIN32, SECRET_LINE_MAX } from './caps.ts';
import type { ProgramCore, ProgramReading } from './core.ts';
import { OpenError } from './open-target.ts';
import { browsePc, type PcEnv } from './pc-browse.ts';
import { pcPlaces } from './pc-place.ts';
import { textsFor, type Texts } from './texts.ts';
import { OtherTargetError, ProgramEntries } from './reading.ts';

// Reading the opened target and restoring from it, in the shapes of the app's routes (http/restore-routes.ts, run-routes.ts),
// and the folder choice on the PC. Folders, containers and VMs (Etappe 8): the files of a container or a VM only ever go
// into a new folder on the PC, never a whole container or VM, never back to an old place. Everything the browser sends is checked before it reaches the target, the disk or a
// restore; a restore goes only into a new folder on the PC. The program's guard protects every route (registered on
// the same server, after it). Answers carry codes; what restic or rclone printed never reaches an answer, and the text
// window only the name of an error.

/** The folder of every route but the list of folders. */
const FOLDER = '/api/restore/targets/:targetId/folders/:itemId';
/** The longest `root` taken, as the app's PATH_MAX (http/target-routes.ts, which the program does not import). */
const ROOT_MAX = 4096;

/** The area of a run, by the kind of its entry. */
const AREA_OF: Record<KindTag, AreaKind> = { 'kind-folder': 'folders', 'kind-docker': 'docker', 'kind-vm': 'vms' };

/**
 * The tree of a request in a state (Etappe 8, Design 5.4): of a folder its one path; of a container one of its saved
 * paths (`root`), of a VM a disk file or one of its small files. `disk`: the root is a disk file of a VM.
 */
interface Tree {
  kind: KindTag; list: SnapshotInfo[]; info: SnapshotInfo; treeRoot: string; root?: string; disk: boolean;
}

/** A refusal of the form, answered as such. */
interface Refused { refused: ApiErrorCode; field?: string }

/** The list of each opened target, with the kind of each of its entries remembered (Design 5.2). */
const ENTRIES = new WeakMap<ProgramReading, ProgramEntries>();

function entriesOf(reading: ProgramReading): ProgramEntries {
  let entries = ENTRIES.get(reading);
  if (entries === undefined) {
    const { reader, target } = reading;
    // Every state, of any kind and every computer (F17), under one key; the kinds are told apart by their tags.
    const all = (signal?: AbortSignal): Promise<SnapshotInfo[]> =>
      reader.list(target, '*', { tags: [], shown: (states) => states }, { fresh: false, signal });
    entries = new ProgramEntries({
      all,
      // The states of an entry come from that same list, in its order (newest first): no restic of its own for each entry.
      of: async (_itemId, tags, signal) => (await all(signal)).filter((state) => tags.every((tag) => state.tags.includes(tag))),
    });
    ENTRIES.set(reading, entries);
  }
  return entries;
}

/** The status of a code the program adds (the rest as the app, STATUS; else 409). */
const OPEN_STATUS: Partial<Record<ApiErrorCode, number>> = { invalid_input: 400, path_not_found: 404, timed_out: 504 };

function refuse(reply: FastifyReply, code: ApiErrorCode, named: { field?: string; targetName?: string } = {}): FastifyReply {
  return reply.code(STATUS[code] ?? 409).send({ error: { code, ...named } } satisfies ApiErrorBody);
}

/** The name, and the kind of a restic error or of the ZIP for Windows: never a message, never restic's output. */
function errorName(err: unknown, texts: Texts): string {
  if (err instanceof ResticError || err instanceof WindowsZipError) return `${err.name} (${err.kind})`;
  return err instanceof Error ? err.name : texts.notAnError(typeof err);
}

/**
 * The line of a download that failed: for a ZIP for Windows over its caps what he can do (B5); for anything else the
 * name and kind of the error, for a report to the developer.
 */
function downloadFailedLine(err: unknown, texts: Texts): string {
  if (err instanceof WindowsZipError && err.kind === 'too_large') return texts.downloadTooLarge;
  return texts.downloadFailed(errorName(err, texts));
}

function secondsOf(limitMs: number): number {
  return Math.round(limitMs / 1000);
}

/** The route as registered, never the path asked for (it can name a file). */
function routeOf(request: FastifyRequest): string {
  return `${String(request.routeOptions.method)} ${request.routeOptions.url}`;
}

function fieldOf(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>)[field] : undefined;
}

/**
 * A signal that aborts when the browser goes before its answer is finished: a read it left gives up its place at the
 * gate, and its restic ends. `gone`: the browser went.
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

/** The user's folder and name for the folder choice; a name the system cannot tell is none. */
function pcEnvOf(platform: NodeJS.Platform): PcEnv {
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {
    // Without it, only /media/<user> and /run/media/<user> are left out.
  }
  return { home: os.homedir(), user, platform };
}

export function registerRestoreRoutes(
  app: FastifyInstance,
  core: ProgramCore,
  log: (line: string) => void,
  texts: Texts = textsFor('de'),
): void {
  const limits = LIMITS;
  const pcEnv = pcEnvOf(core.platform);

  /** One line; never throws. */
  function logLine(line: string): void {
    try {
      log(line.replace(/\s+/g, ' '));
    } catch {
      // Nothing is left to tell.
    }
  }

  /**
   * The opened target, if the request names it; else null, with the answer sent: program_not_open (none open) or
   * not_found (another one). A read (`read`) from a target over the internet while a restore from it runs: target_busy
   * at once, since the restore holds the target's only place at the gate until it ends (F14).
   */
  function readingOf(request: FastifyRequest, reply: FastifyReply, read = true): ProgramReading | null {
    const reading = core.reading();
    if (reading === null) {
      refuse(reply, 'program_not_open');
      return null;
    }
    const { targetId } = request.params as { targetId?: string };
    if (targetId !== undefined && targetId !== reading.target.id) {
      refuse(reply, 'not_found');
      return null;
    }
    if (read && isInternetKind(reading.target.kind) && reading.restorer.running() !== null) {
      refuse(reply, 'target_busy', { targetName: reading.target.name });
      return null;
    }
    return reading;
  }

  /** The folder and state the path names; else null, with the answer sent (a malformed id: invalid_input). */
  function folderOf(
    request: FastifyRequest, reply: FastifyReply, read = true,
  ): { reading: ProgramReading; itemId: string; stateId: string } | null {
    const reading = readingOf(request, reply, read);
    if (reading === null) return null;
    const { itemId, stateId } = request.params as { itemId: string; stateId?: string };
    if (!ITEM_ID.test(itemId) || (stateId !== undefined && !STATE_ID.test(stateId))) {
      refuse(reply, 'invalid_input');
      return null;
    }
    return { reading, itemId, stateId: stateId ?? '' };
  }

  /**
   * The states of the entry with both tags ([kindOf(itemId), item-<id>], Design 5.2), of every computer (F17), newest
   * first; from the cache of the reader. [] for an id the target holds no entry of.
   */
  function statesOf(reading: ProgramReading, itemId: string, signal?: AbortSignal): Promise<SnapshotInfo[]> {
    return entriesOf(reading).statesOf(itemId, signal);
  }

  /** The name of the entry as the list shows it: of a folder the last part of the newest state's path, of a container or VM its name. */
  function folderName(states: readonly SnapshotInfo[], treeRoot: string): string {
    return formerName(states) || path.posix.basename(treeRoot);
  }

  /**
   * The tree a request names (Design 5.4), or the refusal of its `root`: a folder takes none (invalid_input, field
   * root); a container and a VM need one (missing: state_unsupported, as the app's StateRootError), and it must be one of
   * the state's (else StateRootError, a StateUnsupportedError, is thrown). A read that fails throws.
   */
  async function treeOf(reading: ProgramReading, itemId: string, stateId: string, value: unknown, signal?: AbortSignal): Promise<Tree | Refused> {
    const kind = await entriesOf(reading).kindOf(itemId, signal);
    if (kind === null || kind === 'kind-folder') {
      if (value !== undefined) return { refused: 'invalid_input', field: 'root' };
      // An id without a kind has no states: state_not_found.
      const list = await statesOf(reading, itemId, signal);
      const state = stateOf(list, stateId);
      return { kind: 'kind-folder', list, info: state, treeRoot: state.treeRoot, disk: false };
    }
    if (value === undefined) return { refused: 'state_unsupported' };
    // Any text a path can be (a drive letter on Windows, '/' elsewhere); it must be one of the state's own paths.
    if (typeof value !== 'string' || value.length === 0 || value.length > ROOT_MAX || !value.isWellFormed() || /\p{Cc}/u.test(value)) {
      return { refused: 'invalid_input', field: 'root' };
    }
    const list = await statesOf(reading, itemId, signal);
    const info = list.find((one) => one.id === stateId);
    if (info === undefined) throw new StateNotFoundError();
    if (kind === 'kind-docker') return { kind, list, info, root: value, disk: false, ...stateRootOf(info, value) };
    const prefix = core.metaPrefixes.vm;
    return { kind, list, info, root: value, disk: isVmDisk(info, value, prefix), ...vmRootOf(info, value, prefix) };
  }

  /**
   * Design 5.5: what a disk file needs (its size in the state, diskSizeOf) and what is free at the chosen folder (statfs
   * under limits.fileAccessMs; a limit that strikes is thrown). Both sizes when the space is short; null when it is
   * enough, or when either is not known: then the restore goes on, and a drive that fills ends it as a failed restore
   * in its new folder, which holds all it wrote.
   */
  async function spaceFor(
    reading: ProgramReading, stateId: string, disk: string, parent: string,
  ): Promise<{ neededBytes: number; freeBytes: number } | null> {
    const neededBytes = await diskSizeOf(reading, stateId, disk);
    if (neededBytes === null) return null;
    let freeBytes: number;
    try {
      const stats = await fileCall(() => core.statfs(parent), limitSignal(limits.fileAccessMs), { refuse: true });
      freeBytes = stats.bavail * stats.bsize;
    } catch (err) {
      if (err instanceof TimeLimitError) throw err;
      // Skipped (M4): one line with the error's code (or its name), never the path its message may hold.
      const code = (err as { code?: unknown } | null)?.code;
      logLine(texts.spaceCheckSkipped(typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : errorName(err, texts)));
      return null;
    }
    return Number.isSafeInteger(freeBytes) && neededBytes > freeBytes ? { neededBytes, freeBytes } : null;
  }

  /** The answer to a refused `root`. */
  function refuseTree(reply: FastifyReply, tree: Refused): FastifyReply {
    return refuse(reply, tree.refused, tree.field === undefined ? {} : { field: tree.field });
  }

  /** Every entry of a folder of the state, page by page from the reader (one listing, kept in its cache); null where the state has no such folder. */
  async function entriesIn(reading: ProgramReading, stateId: string, treePath: string, signal?: AbortSignal): Promise<EntryView[] | null> {
    const all: EntryView[] = [];
    for (;;) {
      let page: EntriesResponse;
      try {
        page = await reading.reader.entries(reading.target, stateId, treePath, '/', all.length, signal);
      } catch (err) {
        if (err instanceof StatePathNotFoundError) return null;
        throw err;
      }
      all.push(...page.entries);
      if (page.entries.length === 0 || all.length >= page.total) return all;
    }
  }

  /**
   * The size of a disk file in the state (Design 5.5): its entry in the listing of its folder (restic's ls). null when
   * the state names none (no such entry, or no size).
   */
  async function diskSizeOf(reading: ProgramReading, stateId: string, disk: string, signal?: AbortSignal): Promise<number | null> {
    const tree = treePathOf(disk);
    const entries = await entriesIn(reading, stateId, path.posix.dirname(tree), signal);
    const entry = entries?.find((one) => one.name === path.posix.basename(tree));
    return entry?.type === 'file' && typeof entry.size === 'number' ? entry.size : null;
  }

  /**
   * The answer to what a read, a check or a place threw: another target under the opened one, a refusal of the
   * program (OpenError), or as the app answers it (failureOf). Anything else is thrown on: the error handler logs its
   * name and answers internal_error, never its message.
   */
  function answerFailure(request: FastifyRequest, reply: FastifyReply, err: unknown, reading: ProgramReading, statesRoute = false): FastifyReply {
    if (err instanceof OtherTargetError) return refuse(reply, 'program_other_target');
    if (err instanceof OpenError) {
      const error: ApiErrorBody['error'] = err.field === undefined ? { code: err.code } : { code: err.code, field: err.field };
      return reply.code(OPEN_STATUS[err.code] ?? 409).send({ error } satisfies ApiErrorBody);
    }
    const failure = failureOf(err, { statesRoute });
    // M8: a read of a folder target (local, USB or a network path such as a share of the server: localFolder is set) failed
    // (restic's error, or one without an answer of its own) after a kept successful check, as when its disk was pulled or
    // its share went with the server: the next read checks the target again instead of answering internal_error.
    if ((failure === null || err instanceof ResticError) && reading.target.localFolder !== null) reading.forgetReachable();
    if (failure === null) throw err;
    if (failure.logLine === 'file' && err instanceof TimeLimitError) {
      logLine(texts.fileTimeLimit(secondsOf(err.limitMs), routeOf(request)));
    }
    if (failure.logLine === 'restic' && err instanceof ResticError) {
      // The command and the seconds, never a path or restic's words.
      logLine(texts.resticTimeLimit(err.command, err.limitMs === null ? null : secondsOf(err.limitMs), routeOf(request)));
    }
    return refuse(reply, failure.code, failure.withTarget ? { targetName: reading.target.name } : {});
  }

  app.get('/api/restore/folders', async (request, reply): Promise<RestoreFolder[] | FastifyReply> => {
    const reading = readingOf(request, reply);
    if (reading === null) return reply;
    const browser = browserLeaving(reply);
    try {
      // The folders, then the containers, then the VMs (Design 5.2); the kind of each is remembered.
      return await entriesOf(reading).folders(reading.target, browser.signal);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, reading);
    }
  });

  app.get(`${FOLDER}/states`, async (request, reply): Promise<{ states: StateView[] } | FastifyReply> => {
    const found = folderOf(request, reply);
    if (found === null) return reply;
    const browser = browserLeaving(reply);
    try {
      const list = await statesOf(found.reading, found.itemId, browser.signal);
      if (list.length === 0) return refuse(reply, 'not_found');
      return {
        states: list.map((state, index) => ({
          id: state.id,
          time: state.time,
          sizeBytes: state.summary?.sizeBytes ?? null,
          addedBytes: state.summary?.addedBytes ?? null,
          files: state.summary?.files ?? null,
          newest: index === 0,
          // The program knows no retention.
          leavesSoon: false,
        })),
      };
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, found.reading, true);
    }
  });

  app.get(`${FOLDER}/states/:stateId/entries`, async (request, reply) => {
    const found = folderOf(request, reply);
    if (found === null) return reply;
    const query = request.query as Record<string, unknown>;
    const rel = relPathOf(query.path, { root: true });
    if (rel === null) return refuse(reply, 'invalid_input', { field: 'path' });
    const offset = offsetOf(query.offset);
    if (offset === null) return refuse(reply, 'invalid_input', { field: 'offset' });
    const { reading, itemId, stateId } = found;
    const browser = browserLeaving(reply);
    try {
      const tree = await treeOf(reading, itemId, stateId, query.root, browser.signal);
      if ('refused' in tree) return refuseTree(reply, tree);
      // A disk file of a VM is never browsed (Design 5.4).
      if (tree.disk) throw new StateUnsupportedError();
      return await reading.reader.entries(reading.target, stateId, tree.treeRoot, rel, offset, browser.signal);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, reading);
    }
  });

  app.get(`${FOLDER}/states/:stateId/search`, async (request, reply) => {
    const found = folderOf(request, reply);
    if (found === null) return reply;
    const query = request.query as Record<string, unknown>;
    const normalized = typeof query.q === 'string' ? normalizeQuery(query.q) : null;
    if (normalized === null) return refuse(reply, 'search_too_short');
    const { reading, itemId, stateId } = found;
    const browser = browserLeaving(reply);
    try {
      const tree = await treeOf(reading, itemId, stateId, query.root, browser.signal);
      if ('refused' in tree) return refuseTree(reply, tree);
      if (tree.disk) throw new StateUnsupportedError();
      return await reading.reader.search(reading.target, stateId, tree.treeRoot, normalized, browser.signal);
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, reading);
    }
  });

  // The top level of the state of a container or a VM (Etappe 8, Design 5.3), in the form of the app's answer; a disk
  // file of a VM with its size in the state besides (sizeBytes), for the sentence before it is fetched.
  app.get(`${FOLDER}/states/:stateId/roots`, async (request, reply): Promise<StateRootsResponse | FastifyReply> => {
    const found = folderOf(request, reply);
    if (found === null) return reply;
    const { reading, itemId, stateId } = found;
    const { reader, target } = reading;
    const browser = browserLeaving(reply);
    try {
      const kind = await entriesOf(reading).kindOf(itemId, browser.signal);
      const info = (await statesOf(reading, itemId, browser.signal)).find((one) => one.id === stateId);
      if (info === undefined) throw new StateNotFoundError();
      // A folder has one path and no top level.
      if (kind === 'kind-folder') throw new StateUnsupportedError();
      if (kind === 'kind-docker') {
        const typeOf = (root: string) => reader.typeAt(target, stateId, stateRootOf(info, root).treeRoot, browser.signal);
        return { roots: await containerRootsOf(info, core.metaPrefixes.container, typeOf) };
      }
      const inMeta = async (meta: string) =>
        new Map((await entriesIn(reading, stateId, treePathOf(meta), browser.signal) ?? []).map((entry) => [entry.name, entry.type]));
      const roots: StateRoot[] = [];
      for (const one of await vmRootsOf(info, core.metaPrefixes.vm, inMeta)) {
        roots.push(one.kind === 'vm_disk' ? { ...one, sizeBytes: await diskSizeOf(reading, stateId, one.path, browser.signal) } : one);
      }
      return { roots };
    } catch (err) {
      if (browser.gone()) return closeGone(reply);
      return answerFailure(request, reply, err, reading);
    }
  });

  // Herunterladen: at the gate of the target, as in the app, but no run of its own (the program keeps restores only).
  // No HEAD: it would read the whole state. A disk file of a VM never (Design 5.4: 100 GB through the browser).
  app.get(`${FOLDER}/states/:stateId/download`, { exposeHeadRoute: false }, async (request, reply) => {
    const found = folderOf(request, reply);
    if (found === null) return reply;
    const query = request.query as Record<string, unknown>;
    const rel = relPathOf(query.path, { root: true });
    if (rel === null) return refuse(reply, 'invalid_input', { field: 'path' });
    const { reading, itemId, stateId } = found;

    // Ends restic when the browser goes, before or while the bytes flow.
    const abort = new AbortController();
    const browser = { gone: false, settled: false };
    reply.raw.on('close', () => {
      if (browser.settled || reply.raw.writableFinished) return;
      browser.gone = true;
      abort.abort();
    });
    let opened: OpenDownload;
    try {
      const tree = await treeOf(reading, itemId, stateId, query.root, abort.signal);
      if ('refused' in tree) return refuseTree(reply, tree);
      if (tree.disk) throw new StateUnsupportedError();
      // A root of a container or a VM is read as the whole at '/', also when it is one file; its ZIP is named after it.
      const rootName = tree.root === undefined ? folderName(tree.list, tree.treeRoot) : path.posix.basename(tree.treeRoot);
      const rootKind = tree.root !== undefined && rel === '/' ? await reading.reader.typeAt(reading.target, stateId, tree.treeRoot, abort.signal) : 'dir';
      // A folder as a ZIP with names Windows takes when the program runs on Windows (Spec E2): it unpacks here.
      opened = await reading.reader.openDownload(
        reading.target, stateId, tree.treeRoot, rel, rootName, abort.signal, core.platform === 'win32' ? 'windows' : 'as-is', rootKind,
      );
    } catch (err) {
      if (browser.gone) return closeGone(reply);
      return answerFailure(request, reply, err, reading);
    }
    streamDownload(reply, opened, browser, (end) => {
      // Its name and kind only: the message could quote what restic printed. A cancel (the browser went) prints nothing.
      if (end.kind === 'failed') logLine(downloadFailedLine(end.error, texts));
    }, (err) => logLine(texts.downloadEndedUnexpectedly(errorName(err, texts))));
    return reply;
  });

  // Zurückholen, only into a new folder on the PC. Here, in this order: the form, the paths Windows cannot take (F4, F2),
  // the state, the place, the target; the run proves the target and the place again right before restic writes.
  app.post(`${FOLDER}/states/:stateId/restore`, async (request, reply) => {
    // Not a read: a second restore is refused as one at a time (program_busy), below.
    const found = folderOf(request, reply, false);
    if (found === null) return reply;
    const { reading, itemId, stateId } = found;
    const paths = pathsOf(fieldOf(request.body, 'paths'));
    if (paths === null) return refuse(reply, 'invalid_input', { field: 'paths' });
    const to = fieldOf(request.body, 'to');
    const place = fieldOf(to, 'path');
    // The old place is the app's: the program writes only into a new folder.
    if (fieldOf(to, 'kind') !== 'folder' || typeof place !== 'string' || place.length > SECRET_LINE_MAX) {
      return refuse(reply, 'invalid_input', { field: 'to' });
    }
    if (core.platform === 'win32') {
      // Windows reads \ as a separator (F4), and its command line holds only so many includes (F2).
      const parted = paths.some((rel) => rel.slice(1).split('/').some((part) => part.includes('\\')));
      if (parted || includeChars(paths, 'include') > INCLUDE_CHARS_MAX_WIN32) return refuse(reply, 'invalid_input', { field: 'paths' });
    }
    const { target, reader, restorer } = reading;
    // One at a time; a restore that runs from a target over the internet holds its only place, also for the list of
    // states, so the answer comes before anything waits at the gate (restorer.start checks again).
    if (restorer.running() !== null) return refuse(reply, 'program_busy');
    let parent: string;
    let tree: Tree;
    let chosen = paths;
    let treeRoot: string;
    try {
      const asked = await treeOf(reading, itemId, stateId, fieldOf(request.body, 'root'));
      if ('refused' in asked) return refuseTree(reply, asked);
      tree = asked;
      treeRoot = tree.treeRoot;
      // A single file (of a VM: a disk, the description, NVRAM; of a container: a path saved as one file), as the app
      // takes it: restic restores a folder of the state, so the file's folder is the tree and the file its one chosen
      // path; nothing else can be chosen of a file. A folder root and a container's meta folder stay as they are.
      if (tree.root !== undefined && (await reader.typeAt(target, stateId, tree.treeRoot)) === 'file') {
        if (paths.length > 0) return refuse(reply, 'invalid_input', { field: 'paths' });
        chosen = [`/${path.posix.basename(tree.treeRoot)}`];
        treeRoot = path.posix.dirname(tree.treeRoot);
      }
      parent = await pcPlaces({ localFolder: target.localFolder, refuse: true }).folderParent(place, limitSignal(limits.fileAccessMs));
      if (tree.disk) {
        // Design 5.5: before anything is made, the size in the state against the free space at the chosen folder. The
        // check counts the full size, also where the file will be thin (U5).
        const space = await spaceFor(reading, stateId, tree.root!, parent);
        if (space !== null) return reply.code(409).send({ error: { code: 'program_space_short', ...space } } satisfies ApiErrorBody);
      }
      // Once, at the gate as any read: another target under the opened one is refused here already.
      await reader.atGate(target, undefined, (lease) => reader.reachable(target, lease));
    } catch (err) {
      return answerFailure(request, reply, err, reading);
    }
    // Another tab may have opened another target (or quit) while this request was checked: its restorer is no longer the
    // one the program sees (state, quit, stop), so nothing starts.
    if (core.reading() !== reading) return refuse(reply, 'program_not_open');
    let runId: string;
    try {
      runId = await restorer.start(target, {
        targetId: target.id, itemId, itemName: folderName(tree.list, tree.treeRoot), stateId, stateTime: tree.info.time,
        treeRoot, paths: chosen, to: { kind: 'folder', parent }, area: AREA_OF[tree.kind],
        // A disk file without its empty parts (Design 9 of Etappe 5, here as in the app).
        ...(tree.disk ? { sparse: true } : {}),
      });
    } catch (err) {
      return answerFailure(request, reply, err, reading);
    }
    return reply.code(202).send({ runId });
  });

  app.get('/api/runs/:id', async (request, reply): Promise<RunDetail | FastifyReply> => {
    const { id } = request.params as { id: string };
    return core.reading()?.restorer.get(id) ?? refuse(reply, 'not_found');
  });

  app.post('/api/runs/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const restorer = core.reading()?.restorer;
    if (restorer === undefined || (!restorer.cancel(id) && restorer.get(id) === null)) return refuse(reply, 'not_found');
    return reply.code(204).send();
  });

  // The folder choice on the PC: only reads, whether or not a target is open.
  app.get('/api/program/browse', async (request, reply) => {
    const given = (request.query as Record<string, unknown>).path;
    if (given !== undefined && (typeof given !== 'string' || given.length > SECRET_LINE_MAX)) return refuse(reply, 'invalid_input');
    try {
      return await browsePc(given, pcEnv, limits);
    } catch (err) {
      if (err instanceof PathError) return refuse(reply, err.code);
      if (err instanceof TimeLimitError) {
        logLine(texts.fileTimeLimit(secondsOf(err.limitMs), routeOf(request)));
        return refuse(reply, 'timed_out');
      }
      // Any other error of the disk names a path in its message: the error handler answers it by its name only.
      throw err;
    }
  });
}
