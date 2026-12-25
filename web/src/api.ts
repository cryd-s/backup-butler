import type {
  ApiErrorBody,
  ApiErrorCode,
  BrowseResponse,
  BulkPlan,
  BulkRequest,
  BulkResponse,
  CheckPercent,
  ConnectFinished,
  ConnectFound,
  ConnectRequest,
  ConnectionTestResponse,
  ContainerPatch,
  DockerSeenRequest,
  EmailChannelView,
  EmailInput,
  EmergencyKeyPutBackResponse,
  EmergencyKeyResponse,
  FolderEntry,
  FolderPatch,
  FolderSizesResponse,
  GeneralSettings,
  GoogleClientView,
  GoogleDriveTargetInput,
  GoogleSignInStartResponse,
  GoogleSignInState,
  HaChannelView,
  HaKeyCreated,
  HaKeyView,
  HaInput,
  HaServicesResult,
  KindTargetInput,
  NotifyChannelKind,
  NotifyChoices,
  NotifyTestResult,
  NotifyView,
  Overview,
  OneDriveTargetInput,
  OverviewItem,
  Retention,
  RunDetail,
  RunScope,
  RunSummary,
  Schedule,
  SignInStartResponse,
  StateResponse,
  SubfolderView,
  SuggestionsResponse,
  TargetAccessInput,
  TargetAccessResponse,
  PingTestResult,
  PingView,
  PushChannelView,
  PushInput,
  PushKind,
  TelegramChannelView,
  TelegramChatsResult,
  TelegramInput,
  TargetKindsPatch,
  TargetView,
  VmEstimate,
  VmPatch,
  VmSeenRequest,
  VmWholeRefusal,
  StickView,
} from '@api';
import { currentLang } from './lang.ts';

export type ClientErrorCode = ApiErrorCode | 'network' | 'unknown';

export class ApiFailure extends Error {
  status: number;
  code: ClientErrorCode;
  field?: string;
  retryAfterSeconds?: number;
  /** The target the refusal is about. */
  targetName?: string;
  /** `backups_partly_deleted`: the targets in which the backups were deleted, and those in which they were not. */
  deletedIn?: string[];
  notDeletedIn?: string[];
  /** `first_upload_confirm`: what the container holds (null: not known) and the limit of the target (null: none). */
  sizeBytes?: number | null;
  uploadLimitMbit?: number | null;
  /** `needs_circle`: the names along the circle. */
  chain?: string[];
  /** `vm_confirm`: one estimate per target of the VM, for the dialog. */
  estimates?: VmEstimate[];
  /** `vm_restore_refused`: why the VM cannot be restored as a whole. */
  refusal?: VmWholeRefusal;
  /** `connect_no_settings`, `connect_settings_damaged`: with it goes „Ohne Einstellungen weiter" (Etappe 7). */
  connectId?: string;
  /** `connect_no_settings`: the other states in the target. */
  found?: { stateCount: number; newestHost: string | null };
  /** `connect_settings_newer`: the version of the app that saved the settings. */
  version?: string;
  /** `program_space_short` (Etappe 8): what the file needs and what is free at the chosen folder, in bytes. */
  neededBytes?: number;
  freeBytes?: number;
  /** `bulk_confirm` (Etappe 9): what the bulk request changes, with the fingerprint to send back as `confirm`. */
  plan?: BulkPlan;

  constructor(status: number, code: ClientErrorCode) {
    super(`${status} ${code}`);
    this.name = 'ApiFailure';
    this.status = status;
    this.code = code;
  }
}

async function failureOf(response: Response): Promise<ApiFailure> {
  let body: Partial<ApiErrorBody> | null = null;
  try {
    body = (await response.json()) as Partial<ApiErrorBody> | null;
  } catch {
    body = null;
  }
  const error = body?.error;
  const code = typeof error?.code === 'string' ? error.code : 'unknown';
  const failure = new ApiFailure(response.status, code);
  if (typeof error?.field === 'string') failure.field = error.field;
  if (typeof error?.retryAfterSeconds === 'number') failure.retryAfterSeconds = error.retryAfterSeconds;
  if (typeof error?.targetName === 'string') failure.targetName = error.targetName;
  const names = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((name) => typeof name === 'string') ? (value as string[]) : undefined;
  const deleted = names(error?.deletedIn);
  const notDeleted = names(error?.notDeletedIn);
  const number = (value: unknown): number | null | undefined =>
    value === null ? null : typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const sizeBytes = number(error?.sizeBytes);
  const uploadLimitMbit = number(error?.uploadLimitMbit);
  const chain = names(error?.chain);
  if (Array.isArray(error?.estimates)) failure.estimates = error.estimates;
  if (typeof error?.refusal === 'object' && error.refusal !== null) failure.refusal = error.refusal;
  if (typeof error?.plan === 'object' && error.plan !== null) failure.plan = error.plan;
  if (sizeBytes !== undefined) failure.sizeBytes = sizeBytes;
  if (uploadLimitMbit !== undefined) failure.uploadLimitMbit = uploadLimitMbit;
  if (chain !== undefined) failure.chain = chain;
  if (deleted !== undefined) failure.deletedIn = deleted;
  if (notDeleted !== undefined) failure.notDeletedIn = notDeleted;
  // Read as sizeBytes, but never null: a size the answer does not name is left out.
  const neededBytes = number(error?.neededBytes);
  const freeBytes = number(error?.freeBytes);
  if (typeof neededBytes === 'number') failure.neededBytes = neededBytes;
  if (typeof freeBytes === 'number') failure.freeBytes = freeBytes;
  if (typeof error?.connectId === 'string') failure.connectId = error.connectId;
  if (typeof error?.version === 'string') failure.version = error.version;
  const found: unknown = error?.found;
  if (typeof found === 'object' && found !== null) {
    const { stateCount, newestHost } = found as { stateCount?: unknown; newestHost?: unknown };
    if (typeof stateCount === 'number' && Number.isFinite(stateCount) && (newestHost === null || typeof newestHost === 'string')) {
      failure.found = { stateCount, newestHost };
    }
  }
  return failure;
}

/**
 * Every call to the server goes through here, the changing ones with the
 * request header the server asks for. A POST, PUT or PATCH always carries a
 * JSON body (the server refuses an empty one, so a call with nothing to say
 * sends `{}`), but for the two tests of the notifications with the stored
 * values; GET and DELETE carry none, and so no content type either.
 * `signal` ends a read that is no longer wanted (a search that another replaced).
 */
export function request<T>(method: 'GET' | 'DELETE', path: string, body?: undefined, options?: { signal?: AbortSignal }): Promise<T>;
export function request<T>(method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown, options?: { signal?: AbortSignal }): Promise<T>;
export async function request<T>(
  method: 'GET' | 'DELETE' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown, options?: { signal?: AbortSignal },
): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['x-ub-request'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch {
    throw new ApiFailure(0, 'network');
  }
  if (!response.ok) throw await failureOf(response);
  // 204 (logout, removing, cancelling) and 202 (cleaning up) have no body.
  const text = await response.text();
  if (text === '') return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiFailure(response.status, 'unknown');
  }
}

export function getState(): Promise<StateResponse> {
  return request('GET', '/api/state');
}

/** With the code from the container's log when the server asks for one; without it the body has no field `code`. */
export async function setupAccount(username: string, password: string, code?: string): Promise<void> {
  // The language this visit shows goes with the account: the server keeps one for everything it writes (Etappe 14).
  const language = currentLang();
  await request('POST', '/api/setup/account', code === undefined ? { username, password, language } : { username, password, code, language });
}

export async function login(username: string, password: string): Promise<void> {
  await request('POST', '/api/login', { username, password });
}

export async function logout(): Promise<void> {
  await request('POST', '/api/logout', {});
}

export function getOverview(): Promise<Overview> {
  return request('GET', '/api/overview');
}

/** One segment of a path, so an id never reaches another route. */
const segment = (value: string) => encodeURIComponent(value);

export function setBackupPassword(password: string): Promise<EmergencyKeyResponse> {
  return request('POST', '/api/setup/backup-password', { password });
}

export async function confirmEmergencyKey(): Promise<void> {
  await request('POST', '/api/setup/emergency-key/confirm', {});
}

/** „Fertig" in the assistant of the first start: the state says `assistantOpen: false` from now on. Calling it again changes nothing. */
export async function finishSetupAssistant(): Promise<void> {
  await request('POST', '/api/setup/assistant/done', {});
}

/** The whole answer: the key, and where each target is (never a password). */
export function revealEmergencyKey(accountPassword: string): Promise<EmergencyKeyResponse> {
  return request('POST', '/api/secrets/emergency-key', { password: accountPassword });
}

/**
 * „Schlüssel vom Ausdruck zurücklegen" (Etappe 8, Design 4.2): the answer is that of revealEmergencyKey with `putBack`.
 * The password and the typed key travel only in the body of this request, and nothing of them is kept here.
 */
export function putBackEmergencyKey(accountPassword: string, emergencyKey: string): Promise<EmergencyKeyPutBackResponse> {
  return request('POST', '/api/secrets/emergency-key/restore', { password: accountPassword, emergencyKey });
}

export function getTargets(): Promise<TargetView[]> {
  return request('GET', '/api/targets');
}

export function addTarget(name: string, location: string): Promise<TargetView> {
  return request('POST', '/api/targets', { name, location });
}

/** What the form of a target over SFTP sends (a Storage Box or any SFTP server); the folder and the port may be left out. */
export interface RemoteTargetInput {
  kind: 'storagebox' | 'sftp';
  /** May be left out for the connection test. */
  name?: string;
  host: string;
  port?: number;
  user: string;
  path?: string;
  auth: 'key' | 'password';
  password: string;
  uploadLimitMbit: number | null;
}

/** `keyFallback`: the login with a key did not work and the app logs in with the password. */
export function addRemoteTarget(input: RemoteTargetInput): Promise<TargetView & { keyFallback: boolean }> {
  return request('POST', '/api/targets', input);
}

/** "Verbindung testen": nothing is stored. */
export function testConnection(input: RemoteTargetInput): Promise<ConnectionTestResponse> {
  return request('POST', '/api/targets/test', input);
}

/**
 * A target of a kind with a handler (USB-Platte, NAS oder PC, S3; the forms UsbTargetForm, NasTargetForm, S3TargetForm).
 * A refusal is an ApiFailure with the code and, for a field, its name as the input names it.
 */
export function addKindTarget(input: KindTargetInput): Promise<TargetView> {
  return request('POST', '/api/targets', input);
}

/** The input of a kind with a handler whose name may be left out, as for "Verbindung testen". */
export type UnnamedKindTargetInput = KindTargetInput extends infer Input
  ? Input extends KindTargetInput ? Omit<Input, 'name'> & { name?: string } : never
  : never;

/** "Verbindung testen" of a kind with a handler (NAS oder PC, S3); nothing is stored. */
export function testKindTarget(input: UnnamedKindTargetInput): Promise<ConnectionTestResponse> {
  return request('POST', '/api/targets/test', input);
}

/** Begins a sign-in at Microsoft: the page to open and the number of this sign-in. */
export function startSignIn(): Promise<SignInStartResponse> {
  return request('POST', '/api/onedrive/signin', {});
}

/** Hands the app the address of the page Microsoft sent the owner to; the address travels only in this request. */
export async function finishSignIn(signInId: string, address: string): Promise<void> {
  await request('POST', `/api/onedrive/signin/${segment(signInId)}/finish`, { address });
}

/** „Verbindung testen" of a OneDrive target: nothing is stored. */
export function testOneDrive(signInId: string, path: string): Promise<ConnectionTestResponse> {
  return request('POST', `/api/onedrive/signin/${segment(signInId)}/test`, { path });
}

/** Gives up a sign-in nobody needs any more. A failure is swallowed: there is nothing the owner could do about it. */
export async function dropSignIn(signInId: string): Promise<void> {
  try {
    await request('DELETE', `/api/onedrive/signin/${segment(signInId)}`);
  } catch {
    // The app drops a forgotten sign-in itself.
  }
}

export function addOneDrive(input: OneDriveTargetInput): Promise<TargetView> {
  return request('POST', '/api/targets', input);
}

/** „Neu anmelden": the sign-in made for this target; the answer is the target as the list shows it now. */
export function signInAgain(targetId: string, signInId: string): Promise<TargetView> {
  return request('POST', `/api/targets/${segment(targetId)}/signin`, { signInId });
}

/** The beat of the page while a sign-in waits: the program's value, not a second one (F27). */
export { SIGN_IN_POLL_MS } from './program/api.ts';

/** The client of the owner's own project at Google, as the page may see it: the client secret is never answered. */
export function getGoogleClient(): Promise<GoogleClientView> {
  return request('GET', '/api/google-client');
}

/** Saves the client; the client secret travels only in the body of this request, and nothing of it is kept. */
export function saveGoogleClient(clientId: string, clientSecret: string): Promise<GoogleClientView> {
  return request('PUT', '/api/google-client', { clientId, clientSecret });
}

export async function removeGoogleClient(): Promise<void> {
  await request('DELETE', '/api/google-client');
}

/** Begins a sign-in at Google: the code to enter, the page to open and the number of this sign-in. */
export function startGoogleSignIn(): Promise<GoogleSignInStartResponse> {
  return request('POST', '/api/gdrive/signin', {});
}

/** Asks how a sign-in at Google stands; the page asks again every SIGN_IN_POLL_MS. */
export function googleSignInState(signInId: string): Promise<GoogleSignInState> {
  return request('GET', `/api/gdrive/signin/${segment(signInId)}`);
}

/** „Verbindung testen" of a target in Google Drive: nothing is stored. */
export function testGoogleDrive(signInId: string, path: string): Promise<ConnectionTestResponse> {
  return request('POST', `/api/gdrive/signin/${segment(signInId)}/test`, { path });
}

/** Gives up a sign-in nobody needs any more. A failure is swallowed: there is nothing the owner could do about it. */
export async function dropGoogleSignIn(signInId: string): Promise<void> {
  try {
    await request('DELETE', `/api/gdrive/signin/${segment(signInId)}`);
  } catch {
    // The app drops a forgotten sign-in itself.
  }
}

export function addGoogleDrive(input: GoogleDriveTargetInput): Promise<TargetView> {
  return request('POST', '/api/targets', input);
}

/**
 * „Zugang ändern" (Etappe 8, Design 2.3): the new access of a Storage Box, an SFTP server, a NAS or an S3 store. The
 * password and the secret part travel only in the body of this request, and nothing of them is kept here.
 */
export function changeTargetAccess(targetId: string, input: TargetAccessInput): Promise<TargetAccessResponse> {
  return request('PUT', `/api/targets/${segment(targetId)}/access`, input);
}

/** The public key the app placed at the server of a target; the server answers 404 for a target without one. */
export function getPublicKey(id: string): Promise<{ publicKey: string }> {
  return request('GET', `/api/targets/${segment(id)}/public-key`);
}

type EveryDays = Extract<Schedule, { kind: 'everyDays' }>;
/** A schedule as the page sends it: the first day of "alle N Tage" is the server's to set. */
export type ScheduleInput = Exclude<Schedule, EveryDays> | Omit<EveryDays, 'from'>;

/**
 * Changes what the patch names: the upload limit (null: none), the own rhythm (null: like the overall schedule) and the
 * numbers of states to keep. `cleanUpRunning`: a clean-up of this target runs, which keeps the limit it began with.
 */
export function patchTarget(
  id: string,
  patch: { uploadLimitMbit?: number | null; schedule?: ScheduleInput | null; retention?: Retention; checkPercent?: CheckPercent;
    /** Etappe 9: own schedule and numbers per kind; a kind or field left out stays, null = like the target. */
    kinds?: TargetKindsPatch },
): Promise<{ cleanUpRunning: boolean }> {
  return request('PATCH', `/api/targets/${segment(id)}`, patch);
}

/**
 * Many entries at once (Etappe 9, Design 8.4). One that needs the yes answers 409 `bulk_confirm`; its `plan` is on the
 * ApiFailure, and its `fingerprint` goes back as `confirm`.
 */
export function bulkEntries(body: BulkRequest): Promise<BulkResponse> {
  return request('POST', '/api/entries/bulk', body);
}

/** The overall schedule; null when the stored one is damaged. */
export function getDefaultSchedule(): Promise<{ schedule: Schedule | null }> {
  return request('GET', '/api/settings/schedule');
}

export async function saveDefaultSchedule(schedule: ScheduleInput): Promise<void> {
  await request('PUT', '/api/settings/schedule', { schedule });
}

export async function removeTarget(id: string): Promise<void> {
  await request('DELETE', `/api/targets/${segment(id)}`);
}

/**
 * Asks to clean up the target now; the server answers 202 once it has counted
 * the states and the clean-up begins. `acceptMissing` is the owner's
 * „Trotzdem aufräumen" after the server found states missing.
 */
export async function pruneTarget(targetId: string, options?: { acceptMissing?: boolean }): Promise<void> {
  await request('POST', `/api/targets/${segment(targetId)}/prune`, options?.acceptMissing === true ? { acceptMissing: true } : {});
}

// Notfall und Pflege (Etappe 7): „Jetzt prüfen", zwei Server (Design 2.9, 4.5).

/** „Jetzt prüfen": the run of the kind `check`; a waiting one of the same target gives its runId. */
export function checkTargetNow(targetId: string): Promise<{ runId: string }> {
  return request('POST', `/api/targets/${segment(targetId)}/check`, {});
}

/** „Hier weiter sichern", after the question of the page; works from the next run. */
export async function takeBackTarget(targetId: string): Promise<void> {
  await request('POST', `/api/targets/${segment(targetId)}/take-back`, {});
}

/** „Der alte Server ist aus". */
export async function ackOtherWriter(targetId: string): Promise<void> {
  await request('POST', `/api/targets/${segment(targetId)}/other-writer/ack`, {});
}

// Vorhandenes Backup verbinden (Etappe 7, Design 3.3; P10). The secret travels only in the body of connectOpen and of
// connectKey, and nothing of it is kept here.

/** The target as the form of its kind sends it to POST /api/targets (ConnectRequest.target). */
export type ConnectTargetInput =
  | { name: string; location: string } | RemoteTargetInput | KindTargetInput | OneDriveTargetInput | GoogleDriveTargetInput;

/** Step A, „Backup öffnen": opens the target with the backup password or the emergency key; nothing is stored. */
export function connectOpen(target: ConnectTargetInput, secret: string): Promise<ConnectFound> {
  const body: ConnectRequest = { target: { ...target }, secret };
  return request('POST', '/api/setup/connect', body);
}

/** Step B with the password: the emergency key from the printout. */
export async function connectKey(connectId: string, emergencyKey: string): Promise<void> {
  await request('POST', `/api/setup/connect/${segment(connectId)}/key`, { emergencyKey });
}

/** Step B, „Ich habe den Schlüssel nicht mehr": a new emergency key, shown once. */
export function connectNewKey(connectId: string): Promise<{ emergencyKey: string }> {
  return request('POST', `/api/setup/connect/${segment(connectId)}/key`, { newKey: true });
}

/** Step C, „Übernehmen"; `withoutSettings`: „Ohne Einstellungen weiter". */
export function connectFinish(connectId: string, options?: { withoutSettings?: boolean }): Promise<ConnectFinished> {
  return request('POST', `/api/setup/connect/${segment(connectId)}/finish`, options?.withoutSettings === true ? { withoutSettings: true } : {});
}

/** „Zurück": drops the connecting. A failure is swallowed: the server forgets it after 15 minutes anyway. */
export async function connectDrop(connectId: string): Promise<void> {
  try {
    await request('DELETE', `/api/setup/connect/${segment(connectId)}`);
  } catch {
    // Nothing the owner could do about it.
  }
}

/** „Verstanden" under the box after connecting (P10). */
export async function closeConnectHint(): Promise<void> {
  await request('POST', '/api/connect-hint/close', {});
}

/** Without `path` the root itself; the server refuses an empty one. */
export function browse(root: 'shares' | 'data', path?: string): Promise<BrowseResponse> {
  const query = path === undefined ? `root=${root}` : `root=${root}&path=${encodeURIComponent(path)}`;
  return request('GET', `/api/browse?${query}`);
}

/** The sizes of the folders in `path` in the last state of an entry; the first question starts reading the state. */
export function getFolderSizes(itemId: string, path: string): Promise<FolderSizesResponse> {
  return request('GET', `/api/sizes?item=${encodeURIComponent(itemId)}&path=${encodeURIComponent(path)}`);
}

/** Makes the folder `name` in `parent`, below the data root only: a new folder for a target. */
export function makeFolder(parent: string, name: string): Promise<FolderEntry> {
  return request('POST', '/api/folders', { root: 'data', path: parent, name });
}

/** Etappe 21: whether the stick of Unraid can be added. */
export function getStick(): Promise<StickView> {
  return request('GET', '/api/stick');
}

/** `targetIds`: where the folder is backed up to (what the person ticked; empty only while there is no target). */
export function addFolder(path: string, excluded: string[], targetIds: string[]): Promise<OverviewItem> {
  return request('POST', '/api/items/folders', { path, excluded, targetIds });
}

/** The targets a folder ticks and its own numbers (null: like each target), together. */
export async function saveItemSettings(id: string, settings: { targetIds: string[]; retention: Retention | null }): Promise<void> {
  await request('PUT', `/api/items/${segment(id)}/settings`, settings);
}

export function getSubfolders(itemId: string): Promise<SubfolderView[]> {
  return request('GET', `/api/items/${segment(itemId)}/subfolders`);
}

export function updateItem(id: string, patch: FolderPatch): Promise<OverviewItem> {
  return request('PATCH', `/api/items/${segment(id)}`, patch);
}

/** Changes a container; one that has no row yet gets one (`id` of such a container starts with `docker:`: the name goes, not the id). */
export function patchContainer(name: string, patch: ContainerPatch): Promise<OverviewItem> {
  return request('PATCH', `/api/docker/containers/${segment(name)}`, patch);
}

/** Replaces the list of containers `name` needs (4c); a container without a row gets one, switched off. */
export function putNeeds(name: string, needs: string[]): Promise<OverviewItem> {
  return request('PUT', `/api/docker/containers/${segment(name)}/needs`, { needs });
}

/** The open suggestions for „braucht“, computed fresh (4c). */
export function getSuggestions(): Promise<SuggestionsResponse> {
  return request('GET', '/api/docker/suggestions');
}

/** Confirms (the app writes the need) or refuses (the app stops suggesting it) the suggestion „`name` needs `needs`“ (4c). */
export async function answerSuggestion(name: string, needs: string, answer: 'confirm' | 'refuse'): Promise<void> {
  await request('POST', `/api/docker/suggestions/${segment(name)}/${segment(needs)}`, { answer });
}

/** Deletes a folder the app set aside (4d); `name` is typed by the owner. The deletion runs in the background (202). */
export async function deleteSetAside(id: string, name: string): Promise<void> {
  await request('POST', `/api/docker/set-aside/${segment(id)}/delete`, { name });
}

/** Hides „neu“ for the names, and with `intro` the introduction. */
export async function markDockerSeen(seen: DockerSeenRequest): Promise<void> {
  await request('POST', '/api/docker/seen', seen);
}

/** Changes a VM; one that has no row yet gets one. Switching on and a new target without a state need `confirmed`: else 409 `vm_confirm` (its `estimates` are on the ApiFailure). */
export function patchVm(uuid: string, patch: VmPatch): Promise<OverviewItem> {
  return request('PATCH', `/api/vms/${segment(uuid)}`, patch);
}

/** Hides „neu“ for the UUIDs, and with `intro` the introduction. */
export async function markVmsSeen(seen: VmSeenRequest): Promise<void> {
  await request('POST', '/api/vms/seen', seen);
}

/** „Ist erledigt“: the owner typed the name of the VM; the app backs it up again. */
export async function markVmRestoreDone(uuid: string, confirmName: string): Promise<void> {
  await request('POST', `/api/vms/${segment(uuid)}/restore-done`, { confirmName });
}

export async function removeItem(id: string): Promise<void> {
  await request('DELETE', `/api/items/${segment(id)}`);
}

/** Deletes every state of the entry in the area's target, then removes the entry; `name` is the name as typed. */
export function removeItemWithBackups(id: string, name: string): Promise<{ removedStates: number }> {
  return request('POST', `/api/items/${segment(id)}/remove`, { backups: 'delete', name });
}

/** Ends the hold on the old states of a folder that shrank: the owner says it is meant to be that small. */
export async function confirmSize(itemId: string): Promise<void> {
  await request('POST', `/api/items/${segment(itemId)}/confirm-size`, {});
}

export function getGeneralSettings(): Promise<GeneralSettings> {
  return request('GET', '/api/settings/general');
}

/** Only the fields named are sent; the server changes only those. */
export async function saveGeneralSettings(settings: Partial<GeneralSettings>): Promise<void> {
  await request('PUT', '/api/settings/general', settings);
}

export function startRun(scope: RunScope): Promise<{ runId: string }> {
  return request('POST', '/api/runs', { scope });
}

/** Names the run, so a late press never cancels the one after it. */
export async function cancelRun(runId: string): Promise<void> {
  await request('POST', `/api/runs/${segment(runId)}/cancel`, {});
}

/** `before` is the `queuedAt` of the last row shown; without it the newest runs. */
export function getRuns(before?: string): Promise<RunSummary[]> {
  return request('GET', before === undefined ? '/api/runs' : `/api/runs?before=${encodeURIComponent(before)}`);
}

export function getRun(id: string): Promise<RunDetail> {
  return request('GET', `/api/runs/${segment(id)}`);
}

// Home Assistant (Etappe 20): the key Home Assistant reads the status with. Only the answer of the POST carries the key
// itself, and only once; the other two say only whether one exists and when it was made and last used.

export function getHaKey(): Promise<HaKeyView> {
  return request('GET', '/api/ha/key');
}

export function createHaKey(): Promise<HaKeyCreated> {
  return request('POST', '/api/ha/key', undefined);
}

export function deleteHaKey(): Promise<HaKeyView> {
  return request('DELETE', '/api/ha/key');
}

// Benachrichtigungen (Etappe 6, Design 14): two channels, e-mail and Home Assistant. A password or an access key goes
// out only in a body and never comes back: the views say only that one is set.

export function getNotify(): Promise<NotifyView> {
  return request('GET', '/api/notify');
}

export function saveEmailChannel(input: EmailInput): Promise<EmailChannelView> {
  return request('PUT', '/api/notify/email', input);
}

export function saveHaChannel(input: HaInput): Promise<HaChannelView> {
  return request('PUT', '/api/notify/ha', input);
}

/** Changes the switch or the four ticks of a channel; the others stay as they are. */
export function setNotifyChoices(
  kind: NotifyChannelKind, patch: Partial<NotifyChoices>,
): Promise<EmailChannelView | HaChannelView | TelegramChannelView | PushChannelView> {
  return request('PATCH', `/api/notify/${segment(kind)}`, patch);
}

export async function removeNotifyChannel(kind: NotifyChannelKind): Promise<void> {
  await request('DELETE', `/api/notify/${segment(kind)}`);
}

/**
 * Without input: the stored values, and then no body at all (nor a content type): the route takes the stored values
 * only when no body comes, `{}` it refuses. A test writes nothing.
 */
export function testEmailChannel(input?: EmailInput): Promise<NotifyTestResult> {
  return request('POST', '/api/notify/email/test', input);
}

export function testHaChannel(input?: HaInput): Promise<NotifyTestResult> {
  return request('POST', '/api/notify/ha/test', input);
}

/** The targets for messages Home Assistant knows; without a token the stored one is used. */
export function loadHaServices(body: { address: string; token?: string; pinnedCert?: string | null }): Promise<HaServicesResult> {
  return request('POST', '/api/notify/ha/services', body);
}

/** The bot token goes in the body, never in an address; without one the stored token stays. */
export function saveTelegramChannel(input: TelegramInput): Promise<TelegramChannelView> {
  return request('PUT', '/api/notify/telegram', input);
}

export function testTelegramChannel(input?: TelegramInput): Promise<NotifyTestResult> {
  return request('POST', '/api/notify/telegram/test', input);
}

/** „Chat finden": the chats that wrote to the bot, the one that wrote last first; without a token the stored one is used. */
export function findTelegramChats(body: { token?: string }): Promise<TelegramChatsResult> {
  return request('POST', '/api/notify/telegram/chats', body);
}

/** ntfy, Gotify, Discord (Etappe 21): the secret goes in the body, never in an address; without one the stored one stays. */
export function savePushChannel(kind: PushKind, input: PushInput): Promise<PushChannelView> {
  return request('PUT', `/api/notify/${segment(kind)}`, input);
}

export function testPushChannel(kind: PushKind, input?: PushInput): Promise<NotifyTestResult> {
  return request('POST', `/api/notify/${segment(kind)}/test`, input);
}

// The sign of life (Etappe 21). The address goes out only in a body and never comes back.

export function getPing(): Promise<PingView> {
  return request('GET', '/api/ping');
}

export function savePing(address: string): Promise<PingView> {
  return request('PUT', '/api/ping', { address });
}

export function setPingEnabled(enabled: boolean): Promise<PingView> {
  return request('PATCH', '/api/ping', { enabled });
}

export async function removePing(): Promise<void> {
  await request('DELETE', '/api/ping');
}

/** Without an address: the stored one, and then no body at all. */
export function testPing(address?: string): Promise<PingTestResult> {
  return request('POST', '/api/ping/test', address === undefined ? undefined : { address });
}
