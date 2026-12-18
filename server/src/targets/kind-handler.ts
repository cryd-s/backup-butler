import type { EmergencyFileTarget, EmergencyTarget, TargetKind } from '../api-types.ts';
import type { Limits } from '../limits.ts';
import type { RcloneClient } from '../rclone/client.ts';
import type { RepoAccess, ResticClient } from '../restic/client.ts';
import type { SecretStore } from '../secrets/store.ts';
import type { TargetSecretFile, TargetSecrets } from '../secrets/targets.ts';
import type { Target, TargetStore } from '../store/targets.ts';
import { nasHandler } from './kinds/nas.ts';
import { s3Handler } from './kinds/s3.ts';
import { usbHandler } from './kinds/usb.ts';
import type { ConnectionTest, TargetHealth } from './service.ts';

// The kinds of target that came with "Ziele außerhalb, Teil 4" (USB-Platte, NAS oder PC, S3) each live in one file of
// their own under kinds/, behind the interface below. TargetService and the routes ask the handler of such a kind for
// everything that differs by kind (taking the input, "Verbindung testen", setting up, how restic reaches it, its check,
// where it is, the emergency file); everything else (removing, the schedule, runs, clean-ups, restores) is the same for
// every kind and stays where it is. The older kinds (local, storagebox, sftp, onedrive, gdrive) are not handled here.
//
// A handler is switched on by its `offered`: while it is false the routes answer `invalid_input` at the field `kind` for
// its kind, exactly as before the handlers, and the web page offers no form for it. A target of such a kind can then only
// be in the store by a test; the placeholders keep for it what the service did before.

/** The kinds that have a handler. */
export type HandledKind = 'usb' | 'nas' | 's3';

const HANDLED: ReadonlySet<TargetKind> = new Set<TargetKind>(['usb', 'nas', 's3']);

export function isHandledKind(kind: unknown): kind is HandledKind {
  return typeof kind === 'string' && HANDLED.has(kind as TargetKind);
}

/** Under which limit a check runs, and whether its file accesses may be refused while too many hang. */
export interface CheckCall {
  /** 'runCheck' only at the start of a run or a restore (the longer limit RUN_CHECK_MS); 'check' everywhere else. */
  name: 'check' | 'runCheck';
  /**
   * true: the check of a request that only shows the target (checkShared); a file access is then refused at once while
   * too many hang (fileCall's `refuse`), which ends the check as not reachable. false: never refused.
   */
  refuse: boolean;
}

/** A section of rclone's config for reading a target as the source of a call with two targets (only s3, SD3). */
export interface RcloneSourceSection {
  /** Key and value per line, in this order; rendered by sourceConfig in two-targets.ts. */
  section: Readonly<Record<string, string>>;
  /** What follows `rclone:quelle:`: `<bucket>/<path>`. */
  folder: string;
}

/**
 * Etappe 8 (Design 2.2): the new access of a target as „Zugang ändern" takes it, already checked by TargetService (the
 * user and the password by the rules of the set-up, the S3 key by s3KeyOk). Never logged, never answered. Etappe 10: a NAS
 * without login is `{ user: 'guest', password: '', guest: true }`, so that `'user' in change` still tells it from an S3 key.
 */
export type AccessChange = { user: string; password: string; guest?: true } | { accessKeyId: string; secretAccessKey: string };

/** Etappe 8 (Design 2.4): what KindHandler.stageAccess leaves in its folder, for the proof and the take-over. */
export interface StagedAccess {
  /** How restic reaches the target with the new access: every file it names lies in the folder of the call. */
  access: RepoAccess;
  /**
   * The files written in the folder of the call that take the place of the target's own of the same name once the proof
   * holds. Their content names no path of that folder, so it is taken over as it is.
   */
  files: readonly TargetSecretFile[];
  /** restic is ended at its first retry while the proof reads the id (S3: rclone took the key already, a retry is a refusal). */
  endAtRetry?: true;
}

/** What a handler gives for the emergency file and for the page „Was du im Notfall brauchst". Never a secret. */
export interface KindEmergency {
  /** The entry of backup-notfall.json (server/src/emergency-file.ts). */
  file: EmergencyFileTarget;
  /** The entry of the page of the emergency key (POST /api/secrets/emergency-key, field `targets`). */
  page: EmergencyTarget;
}

/**
 * What TargetService lends a handler: its stores and programs, and the steps every set-up over restic shares. Each
 * function here is the service's own, bound to it; none of them is serialised again (an add already has its turn, see
 * KindHandler.add). Nothing here logs a secret or a text of restic or rclone.
 */
export interface KindContext {
  readonly targets: TargetStore;
  /** The backup password (backupPasswordFile, hasBackupPassword) and the emergency key (emergencyKeyFile). */
  readonly secrets: SecretStore;
  /** The files of each target under secrets/targets/<id>/ and the folders of a single call under secrets/tmp/<uuid>/. */
  readonly targetSecrets: TargetSecrets;
  readonly restic: ResticClient;
  readonly rclone: RcloneClient;
  /** The limits of this service (LIMITS, or a test's). `limits.of(call, kind)` for the limit of a call at a kind. */
  readonly limits: Limits;
  /** The folder under which every target on a path and every new folder lies (`/mnt` in the container). */
  readonly dataRoot: string;
  /** The app's own folder (`/config`); no target may lie in it. */
  readonly configDir: string;
  /** Only tests and DEMO_S3_HTTP: an S3 target is reached over http:// (SD5). false in the running app. */
  readonly s3Http: boolean;
  /**
   * The service of a connect (Etappe 7, Design 3.3): it writes nothing at a target, not even the marker. A handler
   * asks it before each write of its own, as TargetService does for a local folder.
   */
  readonly staged: boolean;

  /** A new signal for one file access of a request: limits.fileAccessMs. */
  fileLimit(): AbortSignal;
  /**
   * Whether the folder `realDir` (a real path, after realpath) lies on memory or on the container's own layer, as statfs
   * says. False when the service was given no way to ask (the demo, most tests) and when the file system cannot be asked.
   */
  notOnDisk(realDir: string): Promise<boolean>;
  /**
   * Settles with what `start` begins, or rejects with `signal.reason` as soon as `signal` aborts first; what the call
   * delivers after that is dropped. For a check that must not wait for a process still being ended.
   */
  untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T>;
  /**
   * An error of rclone or restic without the text the program printed (it can quote an address, a user or a config
   * file); any other error as it is. For whatever a handler of a target that is no path throws on.
   */
  withoutDetail(err: unknown): unknown;
  /** One line into the app's log; never throws. Never a secret, never a text of restic or rclone: only codes and names. */
  log(line: string): void;

  /**
   * "Lokaler Ordner" as POST /api/targets with kind local sets it up (the checks of the place, the name, the folder, then
   * restic, the marker, the target in the store), stored with `kind`. The place is checked on the given and the real path
   * (path_not_allowed, path_not_found, target_not_on_disk …), as for a local folder. Runs at once: the caller has its turn.
   * Throws as POST /api/targets with kind local answers (TargetError, TimeLimitError, ResticError, EmergencyKeyMissingError);
   * a TargetError at the folder names the field `location`, as the request does. The caller checks the length of
   * `location` (at most PATH_MAX of target-routes.ts) before.
   */
  addPath(name: string, location: string, kind: 'local' | 'usb'): Promise<Target>;
  /**
   * The check of a target on a path as a local folder has it (folder there, target with the stored id, then the marker
   * and the space), under `limit`; throws only when `limit` aborted or a file access ended with a TimeLimitError.
   */
  checkPath(target: Target, limit: AbortSignal, call: CheckCall): Promise<TargetHealth>;
  /**
   * How restic reaches a target over rclone: `rclone:ziel:<folder>` with the target's file secrets/targets/<id>/rclone.conf
   * (its section [ziel]), the cache of rclone and, from a test, its network; the upload limit when one is given.
   */
  rcloneAccess(id: string, folder: string, uploadLimitMbit: number | null): RepoAccess;
  /** The oldest reachable target whose chunker a new target takes (Spec 2.6), each asked with check; null: none. */
  chunkerSourceNow(): Promise<Target | null>;
  /**
   * restic init of `repo` with the chunker of `source` (none: null) under `signal`; the id of the new target. A source and a
   * new target that both reach restic over rclone get one merged config file of their own for the call.
   */
  initFrom(repo: RepoAccess, source: Target | null, signal: AbortSignal): Promise<string>;
  /**
   * The id of the target in `repo`, opened with the backup password, within the limit `repositoryId` of `kind` inside
   * `create`. TargetError target_wrong_password, or target_not_empty for anything that only looks like a target; a missing
   * restic or a limit is thrown on as ResticError.
   */
  openExisting(repo: RepoAccess, create: AbortSignal, kind: TargetKind): Promise<string>;
  /** Whether `repo.passwordFile` opens the target already; only a wrong password is false, anything else is thrown on. */
  opens(repo: RepoAccess, create: AbortSignal, kind: TargetKind): Promise<boolean>;
  /** restic key add: `keyFile` (the emergency key) becomes a second password of the target. */
  addKey(repo: RepoAccess, keyFile: string, signal: AbortSignal): Promise<void>;
  /**
   * The restic part of a set-up as the targets over rclone have it, each step above in this order: a folder holding a
   * target is taken over (openExisting; already_added when the app has its id; the emergency key added unless it opens
   * it already); a new or empty one gets a new target with the chunker of chunkerSourceNow and the emergency key. Its own
   * limit `createTarget` of `kind` for all of it. `chunkerFrom` is the source's id (null when taken over or without one).
   */
  repositoryIn(
    repo: RepoAccess, folder: 'new' | 'empty' | 'target', kind: TargetKind, keyFile: string,
  ): Promise<{ repoId: string; chunkerFrom: string | null }>;
}

/**
 * One kind of target. `Input` is what `parse` makes of a request and `test` and `add` take. Every method may be called
 * only once `offered` is true, except access, check, place and emergency, which also serve a target of the kind that a
 * test put into the store.
 */
export interface KindHandler<Input = unknown> {
  readonly kind: HandledKind;
  /** Whether POST /api/targets and POST /api/targets/test take this kind. false: invalid_input at `kind`, as before. */
  readonly offered: boolean;

  /**
   * The body of POST /api/targets or POST /api/targets/test (an object of any shape; `kind` is this handler's) as the app
   * uses it: checked, trimmed, defaults filled in. Throws TargetError('invalid_input', <field>) for the first field that
   * does not fit, the field named as the request names it; never anything with a value in it. A cleaned input passes again
   * unchanged. For "Verbindung testen" a missing or empty `name` arrives as "Verbindungstest".
   */
  parse(body: unknown): Input;

  /**
   * "Verbindung testen" before a target is made, within CONNECTION_TEST_MS: what the folder holds ('new', 'empty',
   * 'target') and the space (null when the target does not tell). Writes nothing at the target and nothing outside
   * secrets/tmp/<uuid>/, which it removes before it returns. A refusal the person can act on is `{ ok: false, code }`
   * (or a thrown TargetError); a limit that struck is thrown as TimeLimitError or an error of restic or rclone of kind
   * timed_out (answered 504 timed_out); anything else is thrown without the program's text (answered 500). Left out: the
   * kind has no test, and POST /api/targets/test answers invalid_input at `kind`.
   */
  test?(input: Input, ctx: KindContext): Promise<ConnectionTest>;

  /**
   * Sets the target up and stores it (ctx.targets.add with this kind; NameTakenError → name_taken, AlreadyAddedError →
   * already_added), and returns it. Runs in the turn of TargetService's adds: no other add of any kind runs meanwhile, so
   * it must not wait for one (ctx.addPath is safe, TargetService.addLocal is not). Everything that can refuse the request
   * comes first (backup_password_required, name_taken, the emergency key file), and nothing is stored when it fails;
   * secrets it wrote under secrets/targets/<id>/ go again (ctx.targetSecrets.remove). Throws: TargetError with a code
   * (answered 400 for invalid_input, path_not_allowed, target_not_on_disk, folder_not_here, folder_in_target; 404
   * path_not_found; 409 any other), EmergencyKeyMissingError, TimeLimitError or an error of restic or rclone of kind
   * timed_out (504 timed_out), any other error of restic or rclone (500, logged by its name and kind only).
   */
  add(input: Input, ctx: KindContext): Promise<Target>;

  /**
   * How restic reaches the target: `location`, the backup password file (ctx.secrets.backupPasswordFile()), and for a
   * target that is no path its environment and options (only the variables RepoAccess allows), and the upload limit when
   * the kind takes one. Settings that do not fit the kind: TypeError (its message names no value). Writes nothing.
   */
  access(target: Target, ctx: KindContext): RepoAccess;

  /**
   * Whether the target is there and is the one stored (its id), and its space, all under `limit` (CHECK_MS or RUN_CHECK_MS
   * of the kind, or the caller's signal). Not reachable with `problem` where the kind can say why (usb_missing,
   * s3_refused …); a check writes at the target only once its id is known to match. Throws only when `limit` aborted or
   * a file access ended with a TimeLimitError (the service then answers not reachable, at the limit with
   * timedOutAfterMs); anything else means not reachable. File accesses only through fileCall(…, limit, { refuse:
   * call.refuse }).
   */
  check(target: Target, limit: AbortSignal, call: CheckCall, ctx: KindContext): Promise<TargetHealth>;

  /** Where the target is, as the list of targets shows it (TargetView.place); never a secret. */
  place(target: Target): string;

  /** The target's entries of the emergency file and of its page: where it is, never a password or a key. */
  emergency(target: Target): KindEmergency;

  /**
   * The section [quelle] with which rclone reads the target as the source of a call whose destination is reached over
   * AWS_* as well (two S3 targets, SD3), from the target's secrets; never written anywhere by the handler. TypeError (its
   * message names no value) when the secrets are missing or do not fit. Left out: the kind is never such a source.
   */
  rcloneSource?(target: Target, ctx: KindContext): RcloneSourceSection;

  /**
   * Etappe 8 (Design 2.4 Schritte 2 und 3): the new access `change` into the folder `dir` of one call
   * (secrets/tmp/<uuid>, made and removed by the caller), files 0600; then one login with it, under `limit` (the limit
   * `check` of the kind, inside the limit of the whole change), and nothing written at the target. A refused login
   * throws the TargetError of the kind as a set-up does; a place that holds no target throws access_other_target; a
   * limit, a cancel or a missing program goes on without its text. The proof with restic is the caller's. Left out: the
   * kind has no „Zugang ändern" (usb).
   */
  stageAccess?(target: Target, change: AccessChange, dir: string, limit: AbortSignal, ctx: KindContext): Promise<StagedAccess>;
}

/** The handler of a kind that has one. Looked up at the call, so that the modules may import each other in any order. */
export function handlerOf(kind: HandledKind): KindHandler {
  switch (kind) {
    case 'usb':
      return usbHandler;
    case 'nas':
      return nasHandler;
    case 's3':
      return s3Handler;
  }
}

/** The handler of `kind` when it has one and it is offered; null for every other kind. */
export function offeredHandler(kind: unknown): KindHandler | null {
  if (!isHandledKind(kind)) return null;
  const handler = handlerOf(kind);
  return handler.offered ? handler : null;
}
