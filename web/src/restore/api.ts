import type {
  CheckDeleteResponse,
  DeleteStatesResponse,
  EntriesResponse,
  FormerFolder,
  PreviewResponse,
  RestoreFolder,
  SearchResponse,
  StateRootsResponse,
  StateView,
  WholeRestoreCheck,
  VmWholeCheck,
  VmWholeRequest,
  WholeRestoreRequest,
} from '@api';
import { request } from '../api.ts';

// The calls of „Wiederherstellen" and „Stände löschen", all under /api/restore/…, through the one request of the app
// (with its request header and its errors). The program for the PC (3b) serves the same paths and shapes.

/** One segment of a path, so an id never reaches another route. */
const segment = (value: string) => encodeURIComponent(value);

/**
 * The query part of the `area` of a removed container's entry: only `docker` and `vms` are ever sent, without it the server takes
 * `folders`. `first`: no query is before it, so it starts with `?`.
 */
const areaQuery = (area: 'docker' | 'vms' | undefined, first = false): string => (area === undefined ? '' : `${first ? '?' : '&'}area=${area}`);

/** `/api/restore/targets/<target>/folders/<folder>`. */
function folderPath(targetId: string, itemId: string): string {
  return `/api/restore/targets/${segment(targetId)}/folders/${segment(itemId)}`;
}

/** One state of the folder. */
function statePath(targetId: string, itemId: string, stateId: string): string {
  return `${folderPath(targetId, itemId)}/states/${segment(stateId)}`;
}

export function getRestoreFolders(): Promise<RestoreFolder[]> {
  return request('GET', '/api/restore/folders');
}

export function getFormerFolders(targetId: string): Promise<FormerFolder[]> {
  return request('GET', `/api/restore/targets/${segment(targetId)}/former`);
}

export function getStates(targetId: string, itemId: string, area?: 'docker' | 'vms'): Promise<{ states: StateView[] }> {
  return request('GET', `${folderPath(targetId, itemId)}/states${areaQuery(area, true)}`);
}

/** The query part of a `root`: only a container's state has one (one of its saved paths); without it nothing is added. */
const rootQuery = (root: string | undefined): string => (root === undefined ? '' : `&root=${encodeURIComponent(root)}`);

/** The top level of the state of a container: one line per saved path, and „Beschreibung und Vorlage". */
export function getStateRoots(itemId: string, targetId: string, stateId: string, area?: 'docker' | 'vms'): Promise<StateRootsResponse> {
  return request('GET', `/api/restore/folders/${segment(itemId)}/states/${segment(stateId)}/roots?targetId=${encodeURIComponent(targetId)}${areaQuery(area)}`);
}

/** `path` relative to the folder ('/', '/Verträge'), or to `root` (a container: one of its saved paths). */
/** `signal` ends the read at the server's side too: a folder clicked past gives its place at the target back. */
export function getEntries(
  targetId: string, itemId: string, stateId: string, path: string, offset: number, root?: string, area?: 'docker' | 'vms',
  signal?: AbortSignal,
): Promise<EntriesResponse> {
  return request(
    'GET', `${statePath(targetId, itemId, stateId)}/entries?path=${encodeURIComponent(path)}&offset=${offset}${rootQuery(root)}${areaQuery(area)}`,
    undefined, { signal },
  );
}

/** `signal` ends the search at the server's side too: a search over the internet holds the target's only place. */
export function searchState(
  targetId: string, itemId: string, stateId: string, q: string, signal?: AbortSignal, root?: string, area?: 'docker' | 'vms',
): Promise<SearchResponse> {
  return request('GET', `${statePath(targetId, itemId, stateId)}/search?q=${encodeURIComponent(q)}${rootQuery(root)}${areaQuery(area)}`, undefined, { signal });
}

/** `paths` relative to the folder; [] the whole folder. */
export function previewRestore(
  targetId: string, itemId: string, stateId: string, paths: string[], root?: string, area?: 'docker' | 'vms',
): Promise<PreviewResponse> {
  return request('POST', `${statePath(targetId, itemId, stateId)}/preview`, { paths, ...(root === undefined ? {} : { root }), ...(area === undefined ? {} : { area }) });
}

/**
 * `previewId` is needed with `replace: true`: the one of the preview the dialog showed. `root`: a container's saved path the
 * paths are relative to; `stopContainer`: only with `to.kind` 'original' of a container (stop it for the restore).
 */
export function startRestore(
  targetId: string, itemId: string, stateId: string,
  body: {
    paths: string[];
    to: { kind: 'original'; replace: boolean; previewId?: string } | { kind: 'folder'; path: string };
    root?: string;
    stopContainer?: boolean;
  },
  area?: 'docker' | 'vms',
): Promise<{ runId: string }> {
  return request('POST', `${statePath(targetId, itemId, stateId)}/restore`, area === undefined ? body : { ...body, area });
}

/** Where the browser downloads one entry of a state (a folder as a ZIP); a link, not a call. */
export function downloadUrl(targetId: string, itemId: string, stateId: string, path: string, root?: string, area?: 'docker' | 'vms'): string {
  return `${statePath(targetId, itemId, stateId)}/download?path=${encodeURIComponent(path)}${rootQuery(root)}${areaQuery(area)}`;
}

export function checkDelete(targetId: string, itemId: string, stateIds: string[], area?: 'docker' | 'vms'): Promise<CheckDeleteResponse> {
  return request('POST', `${folderPath(targetId, itemId)}/states/check-delete`, area === undefined ? { stateIds } : { stateIds, area });
}

export function deleteStates(
  targetId: string, itemId: string, body: { stateIds: string[]; name: string; password: string; emptyConfirmed: boolean },
  area?: 'docker' | 'vms',
): Promise<DeleteStatesResponse> {
  return request('POST', `${folderPath(targetId, itemId)}/states/delete`, area === undefined ? body : { ...body, area });
}

/** The check of a whole-container restore (4d): writes nothing. `signal` ends it at the server's side too (M4). */
export function getWholeCheck(targetId: string, itemId: string, stateId: string, signal?: AbortSignal): Promise<WholeRestoreCheck> {
  return request('GET', `${statePath(targetId, itemId, stateId)}/whole`, undefined, { signal });
}

/**
 * Starts the whole-container restore with what the dialog showed and the owner typed (4d). `signal` ends the order while
 * the server still checks (it then queues nothing); once the run is queued it runs (I2).
 */
export function startWhole(
  targetId: string, itemId: string, stateId: string, body: WholeRestoreRequest, signal?: AbortSignal,
): Promise<{ runId: string }> {
  return request('POST', `${statePath(targetId, itemId, stateId)}/whole`, body, { signal });
}

/**
 * „Nur Docker“ (21.12.2026): queues a run that puts only the Unraid template of the state back, where the container
 * has none. The body is empty: the server reads nothing of it. `signal` as for `startWhole`.
 */
export function startTemplate(targetId: string, itemId: string, stateId: string, signal?: AbortSignal): Promise<{ runId: string }> {
  return request('POST', `${statePath(targetId, itemId, stateId)}/template`, {}, { signal });
}

/** The check of a whole-VM restore (Etappe 5): writes nothing. `signal` ends it at the server's side too. */
export function getVmWholeCheck(targetId: string, itemId: string, stateId: string, signal?: AbortSignal): Promise<VmWholeCheck> {
  return request('GET', `${statePath(targetId, itemId, stateId)}/whole?area=vms`, undefined, { signal });
}

/** Starts the whole-VM restore with what the dialog showed and the owner typed. `signal` as for `startWhole`. */
export function startVmWhole(
  targetId: string, itemId: string, stateId: string, body: VmWholeRequest, signal?: AbortSignal,
): Promise<{ runId: string }> {
  return request('POST', `${statePath(targetId, itemId, stateId)}/whole`, { ...body, area: 'vms' }, { signal });
}
