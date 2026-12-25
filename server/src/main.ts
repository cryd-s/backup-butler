import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunKind } from './api-types.ts';
import { RestoreService } from './app-restore/service.ts';
import { applyLoginReset } from './auth/reset.ts';
import { generateSetupCode } from './auth/setup-code.ts';
import { GLOBAL, LoginThrottle, PER_IP } from './auth/throttle.ts';
import { ConfigError, loadConfig } from './config.ts';
import { writeDemoHistory } from './demo/history.ts';
import { prepareDemo, prepareEmptyDemo } from './demo/sample.ts';
import { createConnectService, undoCutOffConnect } from './app-settings/connect.ts';
import { createDocumentSource } from './app-settings/document.ts';
import { createAppSettingsSaver } from './app-settings/save.ts';
import { writeSkipMarker, setStickDir } from './fs/paths.ts';
import { DockerCatalog, journalSetAsideIds } from './docker/catalog.ts';
import { createDemoDocker } from './docker/demo.ts';
import { createEngine, type DockerEngine } from './docker/engine.ts';
import { heldByRun } from './docker/group-run.ts';
import { clearMetaRoot } from './docker/meta.ts';
import { explainOwnLookup, findOwnId } from './docker/own.ts';
import { startRecovery } from './docker/recovery.ts';
import { SetAsideDeleter } from './docker/set-aside.ts';
import { SuggestionCache } from './docker/suggestions.ts';
import { journalHold, undoWholeAtStart } from './docker/whole-undo.ts';
import { GoogleClientStore } from './google/client-store.ts';
import { buildApp } from './http/app.ts';
import {
  APP_CLOSE_WAIT_MS, DOCKER_LIMITS, LIMITS, limitSignal, PREVIEW_VALID_MS, READ_GATE_ABORT_WAIT_MS, READ_GATE_DRAIN_MS, READ_GATE_WAIT_MS, READS_PER_TARGET, STOP_WAIT_MS,
  VM_LIMITS, type Limits, type VmLimits,
} from './limits.ts';
import { realChannels } from './notify/channel.ts';
import { Heartbeat } from './notify/heartbeat.ts';
import { Notifier, quietOf } from './notify/notifier.ts';
import { Outbox } from './notify/outbox.ts';
import { localDay, midnightBefore } from './overview/days.ts';
import { createRealOverview } from './overview/real.ts';
import { RcloneClient } from './rclone/client.ts';
import { scanHostKeys } from './rclone/keyscan.ts';
import { ResticClient } from './restic/client.ts';
import { restorePlaces } from './restore/destination.ts';
import { ReadGate } from './restore/gate.ts';
import { StateIndex } from './app-restore/state-index.ts';
import { FolderSizes } from './sizes/service.ts';
import { PreviewStore } from './restore/previews.ts';
import { CopySizes } from './runs/copy-size.ts';
import { RunEvents } from './runs/events.ts';
import { RunQueue } from './runs/queue.ts';
import { checkTmpDirOf, clearCheckTmp } from './runs/check.ts';
import { trialTmpDirOf } from './runs/trial.ts';
import { cleanUpHeldBack, LOCKS_SUSPECT_MS, LOCKS_SUSPECT_SETTING, locksSuspect } from './runs/runner.ts';
import { isPathKind } from './targets/kinds.ts';
import { Scheduler } from './schedule/scheduler.ts';
import { defaultSchedule, kindPlan } from './schedule/target-schedule.ts';
import { usbPresence } from './schedule/usb-return.ts';
import { NotifySecrets } from './secrets/notify.ts';
import { createEmergencyKeyPutBack } from './secrets/put-back.ts';
import { SecretStore } from './secrets/store.ts';
import { TargetSecrets } from './secrets/targets.ts';
import { AccountStore } from './store/account.ts';
import { ensureInstallId, statesHostOf } from './store/app-identity.ts';
import { AreaStore } from './store/areas.ts';
import { ContainerStore } from './store/containers.ts';
import {
  ConfigDirError, DatabaseCopyError, DataFolderNotOwnableError, DataFolderNotRootError, SchemaTooNewError, openDatabase,
} from './store/db.ts';
import { ItemStore } from './store/items.ts';
import { NotifyStore } from './store/notify.ts';
import { PairStore } from './store/pairs.ts';
import { ProtectedDayStore } from './store/protected-days.ts';
import { RunStore } from './store/runs.ts';
import { SessionStore } from './store/sessions.ts';
import { languageOf } from './language.ts';
import { SettingsStore } from './store/settings.ts';
import { StoppedUnitStore } from './store/stopped-units.ts';
import { TargetKindStore } from './store/target-kinds.ts';
import { TargetStore } from './store/targets.ts';
import { VmStore } from './store/vms.ts';
import { GoogleSignIns } from './targets/google-signins.ts';
import { OneDriveSignIns } from './targets/onedrive-signins.ts';
import { fileSystemTypeOf, TargetService } from './targets/service.ts';
import { APP_VERSION } from './version.ts';
import { VmCatalog } from './vm/catalog.ts';
import { demoVms } from './vm/demo.ts';
import { VirshEngine } from './vm/engine.ts';
import { startVm, stopVmWatchers, vmHeldByRun, type VmRunDeps } from './vm/hold.ts';
import { readLegacyMount } from './vm/legacy-mount.ts';
import { recordLate, startVmRecovery } from './vm/recovery.ts';
import type { VmEngine } from './vm/types.ts';
import { readVmRestoreMemo, undoInterruptedVmRestore, VM_RESTORE_SETTING } from './vm/whole-restore.ts';

/** How long the demo waits after a start (the real wait is START_SETTLE_MS). */
const DEMO_SETTLE_MS = 1500;
/** VP12: in the demo a wait of the VMs lasts seconds instead of minutes (300 s are 5 s). */
const DEMO_SHUTDOWN_WAIT_SCALE = 1 / 60;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;
/** How often an idle connect is looked at (Design 3.8: it goes CONNECT_IDLE_MS after its last request). */
const CONNECT_SWEEP_MS = 60 * 1000;
/** Finished runs that started longer ago leave the log. */
const RUN_LOG_DAYS = 90;
/** The kinds of runs that take a lock at a target: one cut off may have left it (M2); a check takes an exclusive one (Design 4.5). */
const LOCKING_KINDS: ReadonlySet<RunKind> = new Set(['backup', 'delete', 'prune', 'delete_states', 'check']);

/**
 * `web/dist` at the repository root, seen from this file's own place: two
 * levels up from server/src/main.ts as from server/dist/main.js. Only when
 * it holds a built page; otherwise null.
 */
export function findWebDir(moduleUrl: string = import.meta.url): string | null {
  const dir = fileURLToPath(new URL('../../web/dist', moduleUrl));
  return fs.existsSync(path.join(dir, 'index.html')) ? dir : null;
}

/**
 * One tick of the hourly purge. A failure is logged and the next tick tries
 * again; uncaught in the timer it would end the process. Only the error's
 * name is logged, its message could quote data.
 */
export function purgeExpiredSessions(
  sessions: Pick<SessionStore, 'purgeExpired'>,
  log: (line: string) => void,
): void {
  try {
    sessions.purgeExpired();
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    log(`Abgelaufene Sitzungen konnten nicht entfernt werden: ${name}`);
  }
}

/** The other part of the hourly purge, kept apart so one failing does not stop the other. Logs the name only. */
export function purgeOldRuns(runs: Pick<RunStore, 'purgeOlderThan'>, log: (line: string) => void): void {
  try {
    runs.purgeOlderThan(RUN_LOG_DAYS);
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    log(`Alte Läufe konnten nicht entfernt werden: ${name}`);
  }
}

/** How many calendar days the protected amount of a day is kept (T7.3). */
export const PROTECTED_DAYS_KEPT = 400;

/**
 * Etappe 11 (T7.3): the third part of the hourly purge: the protected amount of days older than PROTECTED_DAYS_KEPT
 * calendar days goes. Logs the name of an error only.
 */
export function purgeOldProtectedDays(
  days: Pick<ProtectedDayStore, 'purgeBefore'>, now: Date, log: (line: string) => void,
): void {
  try {
    days.purgeBefore(localDay(midnightBefore(now, PROTECTED_DAYS_KEPT)));
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    log(`Alte Werte der gesicherten Menge konnten nicht entfernt werden: ${name}`);
  }
}

/** True when `work` settled within `ms`, false when the time ran out first. */
export async function waitAtMost(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * C1 (a) of the rulings: the host path of the app's own data folder, the source of the own container's bind mount whose
 * destination is `configDir`. Learned once the engine knows the own container, then remembered (also when there is
 * none). `known()` never waits: while unknown it starts one ask in the background (after a failure not before
 * listCacheMs). One log line when it becomes known, without the path.
 */
export function ownDataFolder(
  engine: Pick<DockerEngine, 'ownId' | 'list' | 'access'>, configDir: string, log: (line: string) => void, now: () => number = Date.now,
): { known(): string | null; learn(signal?: AbortSignal): Promise<string | null> } {
  let found: string | null | undefined;
  let asking: Promise<string | null> | null = null;
  let failedAt: number | null = null;
  const wanted = path.posix.normalize(configDir.replaceAll('\\', '/')).replace(/\/+$/, '');
  const learn = (signal?: AbortSignal): Promise<string | null> => {
    if (found !== undefined) return Promise.resolve(found);
    asking ??= (async () => {
      try {
        // M1 of the review of task 15: the engine learns its own id only in access(); ask it first, so that the host
        // path is known from the start on the real engine too.
        if (engine.ownId() === null) await engine.access(signal);
        const listing = await engine.list(signal);
        const own = engine.ownId();
        // Not known yet: asked again later.
        if (own === null) return null;
        const mount = listing.find((one) => one.id === own)?.mounts
          .find((one) => one.type === 'bind' && path.posix.normalize(one.destination.replaceAll('\\', '/')).replace(/\/+$/, '') === wanted);
        found = mount?.source ?? null;
        log(found === null ? 'Datenordner der App: keine Einbindung des Containers gefunden' : 'Datenordner der App auf dem Server bekannt');
        return found;
      } catch {
        failedAt = now();
        return null;
      } finally {
        asking = null;
      }
    })();
    return asking;
  };
  return {
    known() {
      if (found === undefined && asking === null && (failedAt === null || now() - failedAt >= DOCKER_LIMITS.listCacheMs)) {
        let own: string | null = null;
        try {
          own = engine.ownId();
        } catch {
          own = null;
        }
        if (own !== null) void learn(limitSignal(DOCKER_LIMITS.requestMs));
      }
      return found ?? null;
    },
    learn,
  };
}

/** The marked places: the data folder as the app sees it, its host path once known, and every target on a path. */
export function markedOf(configDir: string, ownData: string | null, targets: Pick<TargetStore, 'list'>): string[] {
  return [
    configDir, ...(ownData === null ? [] : [ownData]),
    ...targets.list().filter((target) => isPathKind(target.kind)).map((target) => target.location),
  ];
}

/**
 * `restoreOpen` of the backup run (VP25): true while the memo of a whole restore names this VM, so that its disks, which
 * may be half replaced, are not backed up. A memo that is there but cannot be read: 'unreadable' for every VM (it may
 * name any of them; the run stops each with its own sentence, F24-4); the way back at the next start clears it.
 */
export function vmRestoreOpen(settings: Pick<SettingsStore, 'get'>): (uuid: string) => boolean | 'unreadable' {
  return (uuid) => {
    if (settings.get(VM_RESTORE_SETTING) === null) return false;
    const memo = readVmRestoreMemo(settings as SettingsStore);
    if (memo === null) return 'unreadable';
    return memo.uuid.toLowerCase() === uuid.toLowerCase();
  };
}

const LATE_STEPS = {
  started: { level: 'warning', code: 'vm_off_after_giving_up' },
  gone: { level: 'error', code: 'vm_gone_before_start' },
  failed: { level: 'error', code: 'vm_start_failed' },
} as const;

/**
 * `late` of the hold layer (VP11): what the watcher of a VM that did not shut down in time came to. While the run that
 * gave up on this VM (its step vm_shutdown_timeout for the VM's name) is still the live one, the step goes into it;
 * otherwise into a run „Wiederanlauf" of its own (recordLate). Never throws: the watcher only logs a failure.
 */
export function lateVmStep(
  deps: { runs: RunStore; events: RunEvents; log: (line: string) => void },
): (vm: { itemId: string; uuid: string; name: string }, outcome: 'started' | 'gone' | 'failed') => void {
  return (vm, outcome) => {
    const live = deps.events.current();
    const run = live === null ? null : deps.runs.get(live.id);
    const gaveUp = run !== null && run.finishedAt === null
      && run.steps.some((step) => step.code === 'vm_shutdown_timeout' && step.itemName === vm.name);
    if (run !== null && gaveUp) {
      const { level, code } = LATE_STEPS[outcome];
      if (deps.runs.addStep(run.id, { itemName: vm.name, level, code, data: {}, detail: null })) {
        deps.events.emit({ type: 'changed', what: 'runs' });
        return;
      }
    }
    recordLate({ runs: deps.runs, log: deps.log, events: deps.events }, vm.name, outcome);
  };
}

/**
 * Stops the app in this order: scheduler, the notifier with its outbox, the watchers of the VMs, the passes over the crash lists, timer, queue (at most waits.queueMs), the sign-ins at Microsoft and at Google (ended first,
 * so that a request waiting for one does not hold the server open), server (at most waits.appMs, the sign-ins' end
 * counted in it), database (always, also when something before threw). Never waits longer than queueMs + appMs. What is still
 * out then ends with the process: sqlite writes synchronously, so no write is cut in half, and a write that comes
 * after the close fails where the run catches it; the run counts as interrupted at the next start.
 */
export async function shutDownInOrder(
  parts: {
    scheduler: { stop(): void };
    /** The notifier and its outbox (Etappe 6): no evaluation and no send starts once the app stops; nothing waits for them. */
    notifier?: { stop(): void };
    /**
     * The watchers of VMs that did not shut down in time (vm/hold.ts stopVmWatchers): they end without touching an
     * entry, so that none starts a VM while the app stops; the entry stays for the next start.
     */
    vmWatchers?: { stop(): void };
    /** The crash lists' passes (containers and VMs): ended with the scheduler, so that no start waits for a stopped app. */
    recovery?: { stop(): void };
    timer: NodeJS.Timeout;
    queue: { stop(): Promise<void> };
    app: { close(): Promise<unknown> };
    signIns?: { close(): Promise<void> };
    db: { close(): void };
    log: (line: string) => void;
  },
  waits: { queueMs: number; appMs: number } = { queueMs: STOP_WAIT_MS, appMs: APP_CLOSE_WAIT_MS },
): Promise<void> {
  try {
    parts.scheduler.stop();
    parts.notifier?.stop();
    parts.vmWatchers?.stop();
    parts.recovery?.stop();
    clearInterval(parts.timer);
    try {
      if (!(await waitAtMost(parts.queue.stop(), waits.queueMs))) {
        parts.log('Beim Beenden arbeitete noch ein Lauf; er gilt beim nächsten Start als unterbrochen.');
      }
    } finally {
      // Before the server: a finish or a test that waits for rclone is answered once its sign-in has ended.
      const signIns = parts.signIns?.close();
      signIns?.catch(() => {});
      const closing = parts.app.close();
      // A close that fails after the wait ran out must not become an unhandled rejection.
      closing.catch(() => {});
      if (!(await waitAtMost(Promise.all([signIns, closing]), waits.appMs))) parts.log('Beim Beenden war noch eine Anfrage offen.');
    }
  } finally {
    parts.db.close();
  }
}

/**
 * The marker keeps the data folder (secrets, database, restic's cache) out of
 * every backup, also when the owner backs up appdata. Failing to write it is
 * no reason not to start; only the error's name is logged.
 */
function markDataFolder(configDir: string, log: (line: string) => void): void {
  try {
    writeSkipMarker(configDir);
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    log(`Markierung im Datenordner nicht möglich: ${name}`);
  }
}

/**
 * Removes what calls with two targets over rclone left under secrets/tmp. A failure is no reason not to start; only
 * the error's name is logged.
 */
export function clearTargetTmp(targetSecrets: Pick<TargetSecrets, 'clearTmp'>, log: (line: string) => void): void {
  try {
    targetSecrets.clearTmp();
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    log(`Zwischendateien der Ziele ließen sich nicht entfernen: ${name}`);
  }
}

/**
 * Removes the folder of every target (secrets/targets/<uuid>) that the database no longer holds: a set-up that was cut off
 * must not leave a password or a private key on disk. A failure is no reason not to start; only the error's name is logged.
 */
export function removeOrphanedTargetSecrets(
  targetSecrets: Pick<TargetSecrets, 'ids' | 'remove'>, targets: Pick<TargetStore, 'get'>, log: (line: string) => void,
): void {
  const name = (error: unknown): string => (error instanceof Error ? error.name : typeof error);
  try {
    for (const id of targetSecrets.ids()) {
      if (targets.get(id) !== null) continue;
      try {
        targetSecrets.remove(id);
      } catch (error) {
        log(`Zugangsdaten eines Ziels, das es nicht mehr gibt, ließen sich nicht entfernen: ${name(error)}`);
      }
    }
  } catch (error) {
    log(`Zugangsdaten der Ziele ließen sich nicht durchsehen: ${name(error)}`);
  }
}

/** The message of an error's cause on one line, null without a cause. */
function causeText(error: Error): string | null {
  if (error.cause === undefined) return null;
  const message = error.cause instanceof Error ? error.cause.message : String(error.cause);
  return message.replace(/\s+/g, ' ').trim();
}

/**
 * German text for a known start-up error, null for any other error. One
 * line, for an unusable folder a second one with the cause.
 */
export function startupErrorText(error: unknown): string | null {
  if (error instanceof ConfigDirError) {
    const text = `Der Ordner ${error.dir} lässt sich nicht nutzen. Prüfe in der Unraid-Vorlage, wohin /config zeigt und ob der Ordner beschreibbar ist.`;
    const cause = causeText(error);
    return cause === null ? text : `${text}\nUrsache: ${cause}`;
  }
  if (error instanceof DataFolderNotRootError) {
    return (
      `Der Datenordner ${error.dir} oder etwas darin gehört nicht root. So startet die App nicht: ` +
      'Jemand könnte den Ordner oder Dateien darin ausgetauscht haben. Hast du nichts daran geändert, dann starte den ' +
      'Container nicht, bevor du weißt, wer in appdata schreiben kann. Hast du den Ordner selbst zurückgespielt oder ' +
      'seine Rechte geändert, zum Beispiel mit \u201eNeue Berechtigungen\u201c in Unraid, dann gib im Unraid-Terminal ein: ' +
      'chown -R root:root /mnt/user/appdata/backup-butler (heißt dein Datenordner noch unraid-backup oder liegt er woanders, ' +
      'dann dessen Pfad; er steht in der Vorlage des Containers bei /config) und starte den Container neu.'
    );
  }
  if (error instanceof DataFolderNotOwnableError) {
    return (
      `Der Datenordner ${error.dir} lässt sich nicht für root übernehmen. Auf diesem Dateisystem kann die App ihre Daten ` +
      'nicht schützen, deshalb startet sie hier nicht. Lege den Datenordner auf eine Platte oder Freigabe von Unraid, ' +
      'zum Beispiel unter appdata, und nicht auf eine Netzwerkfreigabe oder eine Platte mit FAT oder exFAT.'
    );
  }
  if (error instanceof SchemaTooNewError) {
    return `Die Daten in /config stammen von einer neueren Version dieser App (Stand ${error.found}, bekannt ${error.known}). Nimm wieder das neuere Image. Es wurde nichts verändert.`;
  }
  if (error instanceof DatabaseCopyError) {
    return (
      'Vor dem Umbau der Datenbank ließ sich keine Kopie der alten Datenbank schreiben. So startet die App nicht, ' +
      `damit der Weg zurück offen bleibt. Prüfe, ob im Datenordner ${error.dir} noch Platz ist, und starte den Container neu.`
    );
  }
  if (error instanceof ConfigError) return `Einstellung ungültig: ${error.message}`;
  return null;
}

/**
 * Starts the app. Order: configuration, the demo's sample folders, the
 * database (an unusable folder ends the start here, and so does, as root, a
 * folder of another owner with something in it or an empty one that cannot
 * be taken over; after the write test, a folder of root with another group
 * is taken over, a failure of that is only logged; before an upgrade a copy
 * of the old database, without which the start ends), the marker in the data
 * folder (a failure is only logged), runs left open by the last stop marked
 * interrupted, the login reset, then without an account and outside the demo
 * the code for creating the account (made here and written to the log once),
 * the stores, the meta folder emptied, Docker (the stand-in in the demo), the host path of the app's own data folder
 * (asked for at most requestMs), the way back of a whole restore the last stop cut off (at most wholeSizeMs; later the
 * journal stays open and the crash list leaves its container off), the suggestions, the deleter of set-aside folders and
 * the catalog, libvirt (the stand-in with four VMs in the demo), the VMs' store and catalog, the overview, the crash
 * list of the containers worked off (the start waits for it at most RECOVERY_START_MS), then that of the VMs (first the
 * way back of a whole restore of a VM the last stop cut off, then the app's leftover pools, then the entries; again at
 * most RECOVERY_START_MS), the event hub and the queue, then listening, then the scheduler.
 */
export async function start(
  env: Record<string, string | undefined>,
): Promise<{ port: number; close(): Promise<void> }> {
  const log = (line: string): void => console.log(line);
  // A run „Wiederanlauf" queued from here up to the start of the notifier is the one the app makes at its start.
  const appStartedAt = new Date();
  const config = loadConfig(env);
  // P9: the empty demo (DEMO_EMPTY) makes no samples; it shares the shares and targets of the demo folder.
  if (config.demoDir !== null && config.demoEmpty) prepareEmptyDemo(config.demoDir);
  else if (config.demoDir !== null) prepareDemo(config.demoDir, { secondTarget: config.demoSecondTarget });
  const db = openDatabase(config.configDir, log);
  let timer: NodeJS.Timeout | undefined;
  let connectTimer: NodeJS.Timeout | undefined;
  let scheduler: Scheduler | undefined;
  let recoveryHandle: { stop(): void } | undefined;
  let vmRecoveryHandle: { stop(): void } | undefined;
  let notifyHandle: { stop(): void } | undefined;
  let app: ReturnType<typeof buildApp> | undefined;
  /** Etappe 13 (B4): closed with the database, so that its file is let go (Windows keeps an open file). */
  let stateIndex: StateIndex | undefined;
  try {
    // After openDatabase, which makes the folder.
    markDataFolder(config.configDir, log);
    const runs = new RunStore(db);
    // Before the queue takes a run: whatever is open was cut off by the last stop.
    const interrupted = runs.markInterrupted();
    // Etappe 11 (T7.3): the protected amount of each day, written by the backup runs, read by the overview.
    const protectedDays = new ProtectedDayStore(db);
    // Etappe 11 (T7.6, L7): the invented history only in the demo AND with DEMO_HISTORY, both asked here; never in a
    // real database. Once: a second start finds its runs and writes nothing.
    if (config.demoDir !== null && config.demoHistory) {
      try {
        if (writeDemoHistory(db, new Date())) log('Vorführung: Vorgeschichte der letzten vier Wochen geschrieben.');
      } catch (err) {
        log(`Vorführung: Vorgeschichte nicht geschrieben: ${err instanceof Error ? err.name : typeof err}`);
      }
    }
    const accounts = new AccountStore(db);
    const sessions = new SessionStore(db);
    const settings = new SettingsStore(db);
    // Etappe 7, Design 2.6, 2.7: this installation's id, made once at the first start; and the name its states carry
    // (states_host once a connect set it, otherwise the server's name), read fresh at each call.
    ensureInstallId(settings);
    const statesHost = (): string => statesHostOf(settings, config.serverName);
    // A cut-off run may have left a lock that restic takes for alive for a while: the next runs remove every lock. Only
    // runs of a kind that takes a lock count; a download or a restore reads with --no-lock (M2).
    if (interrupted.some((run) => LOCKING_KINDS.has(run.kind))) settings.set(LOCKS_SUSPECT_SETTING, new Date(Date.now() + LOCKS_SUSPECT_MS).toISOString());
    const outcome = applyLoginReset(config.resetLogin, { accounts, sessions, settings });
    // Whoever can write to appdata could swap the data folder; with this code
    // only whoever reads the container's log, who runs Unraid, creates the
    // account. In memory only, a new one on each start, logged once.
    const setupCode = accounts.get() === null && !config.demo ? generateSetupCode() : null;
    if (setupCode !== null) {
      log(`Code für das Anlegen des Kontos: ${setupCode}`);
      // R6: the one line of the log a user must read, in both languages (the English page quotes it).
      log(`Code for creating the account: ${setupCode}`);
    }
    const secrets = new SecretStore(config.configDir);
    const targets = new TargetStore(db);
    // Etappe 9 (Design 2): ONE store of the schedules and numbers per target and kind, over the same database; the
    // scheduler and the routes get this one.
    const targetKinds = new TargetKindStore(db);
    // Etappe 7, Design 3.4: a connect cut off between its secrets and its database leaves the installation empty again.
    undoCutOffConnect({ settings, targets, configDir: config.configDir }, log);
    const areas = new AreaStore(db);
    const items = new ItemStore(db);
    const pairs = new PairStore(db);
    const events = new RunEvents();
    // Benachrichtigungen (Etappe 6): the store of schema 10 and the two secrets. The overview reads the store; the
    // notifier, its outbox and the routes under /api/notify take both.
    const notifyStore = new NotifyStore(db);
    const notifySecrets = new NotifySecrets(config.configDir);
    const restic = new ResticClient({
      binary: config.resticBin,
      cacheDir: path.join(config.configDir, 'cache'),
      log,
    });
    const rclone = new RcloneClient({ binary: config.rcloneBin, cacheDir: path.join(config.configDir, 'cache', 'rclone'), log });
    const targetSecrets = new TargetSecrets(config.configDir);
    // Before the scheduler: a merged config file that a hard stop left behind goes now.
    clearTargetTmp(targetSecrets, log);
    // Design 4.1, N8: what a check cut off by the last stop left in its temporary folder goes now (the runs empty it
    // again before each part). A failure is no reason not to start: the first part tries again.
    await clearCheckTmp(checkTmpDirOf(config.configDir)).catch((err: unknown) => {
      log(`Vorläufiger Ordner des Prüfens nicht geleert: ${err instanceof Error ? err.name : typeof err}`);
    });
    // Etappe 21: before anything reads a folder.
    setStickDir(config.stickDir);
    // Etappe 21: the same for files a trial restore that was cut off left there.
    await fsp.rm(trialTmpDirOf(config.configDir), { recursive: true, force: true }).catch((err: unknown) => {
      log(`Ordner der Probe nicht geleert: ${err instanceof Error ? err.name : typeof err}`);
    });
    // Before the queue and the scheduler: the folder of a set-up that was cut off must not keep a password or a key.
    removeOrphanedTargetSecrets(targetSecrets, targets, log);
    // Whatever a previous run left in the meta folder (descriptions, templates) goes now; the crash list below needs none of it.
    await clearMetaRoot(config.metaRoot, log);
    // The demo's folders lie in a temporary folder, which may well be memory.
    const fileSystemType = config.demo ? undefined : fileSystemTypeOf;
    // Docker: the demo uses the stand-in with its five containers; otherwise the socket. No socket or no access is no reason
    // not to start: the area says so, and the crash list is tried again later.
    const stoppedUnits = new StoppedUnitStore(db);
    const containers = new ContainerStore(db);
    const engine: DockerEngine = config.demoDir !== null
      ? createDemoDocker(config.demoDir, stoppedUnits)
      : createEngine({
        socketPath: config.dockerSocket,
        limits: DOCKER_LIMITS,
        findOwn: (ids) => findOwnId({ mountinfoPath: '/proc/self/mountinfo', hostname: env.HOSTNAME, ids }),
        explainOwn: (ids) => explainOwnLookup({ mountinfoPath: '/proc/self/mountinfo', hostname: env.HOSTNAME, ids }),
        log,
      });
    // The places a path of a container must not lie in: the data folder of the app (as the app sees it, and on the server
    // once the own container is known, C1 a) and every target on a path (read fresh at each call, as targets come and
    // go). The catalog, the runs, the restore places and the whole restore use the same function.
    const ownData = ownDataFolder(engine, config.configDir, log);
    const marked = (): string[] => markedOf(config.configDir, ownData.known(), targets);
    await waitAtMost(ownData.learn(limitSignal(DOCKER_LIMITS.requestMs)), DOCKER_LIMITS.requestMs);
    // The demo waits a moment after a start, not the ten seconds of a real container.
    const dockerLimits = config.demo ? { ...DOCKER_LIMITS, startSettleMs: DEMO_SETTLE_MS } : DOCKER_LIMITS;
    /** The pass over the crash list, once it is made (a start Docker did not answer asks for one, P9). */
    let recoveryNow: { kick(): void } | null = null;
    const recoveryKick = { kick: () => recoveryNow?.kick() };
    const dockerRun = {
      engine, stoppedUnits, containers, dataRoot: config.dataRoot, metaRoot: config.metaRoot, templatesDir: config.templatesDir,
      // The demo's shm is an ordinary folder; the real one must be memory.
      checkTmpfs: !config.demo, recovery: recoveryKick, log,
      ...(config.demo ? { limits: dockerLimits } : {}),
    };
    // A whole restore the last stop cut off is put back first (P51, I3): before the crash list starts anything, at most
    // wholeSizeMs. Later than that the app starts all the same; the journal stays open, and the crash list and the runs
    // leave the journal's container and what needs it off (journalHold) until the way back has ended.
    const undo = undoWholeAtStart({
      settings, containers, items, stoppedUnits, runs, events, group: dockerRun, dataRoot: config.dataRoot, marked,
      templatesDir: config.templatesDir, limits: LIMITS, log,
    });
    if (!(await waitAtMost(undo, DOCKER_LIMITS.wholeSizeMs))) {
      log('Ganzer Container: der Rückweg beim Start dauert länger; die App startet, der Container bleibt aus, bis er fertig ist');
      void undo.then(() => recoveryKick.kick());
    }
    // The memory of the suggestions and the deleter of what a whole restore set aside, before the catalog that shows them.
    const suggestions = new SuggestionCache({
      engine, limits: DOCKER_LIMITS, hostNames: () => (config.hostName === null ? [] : [config.hostName]), log,
    });
    const setAside = new SetAsideDeleter({
      containers, items, dataRoot: config.dataRoot, marked, log,
      inJournal: (id) => journalSetAsideIds(settings).has(id),
      changed: () => events.emit({ type: 'changed', what: 'overview' }),
    });
    const docker = new DockerCatalog({
      engine, containers, items, dataRoot: config.dataRoot, templatesDir: config.templatesDir, marked, log, suggestions, setAside, settings,
    });
    // The VMs (Etappe 5): the demo uses the stand-in with its four VMs (waits of seconds, VP12); otherwise virsh. No socket
    // or no access is no reason not to start: the area says so, and the crash list is tried again later. Both engines
    // write a local file (description, NVRAM, TPM) only below META_ROOT.
    const vmLimits: VmLimits = config.demo ? { ...VM_LIMITS, shutdownWaitScale: DEMO_SHUTDOWN_WAIT_SCALE } : VM_LIMITS;
    const fullLimits: Limits = { ...LIMITS, vm: vmLimits };
    const vmEngine: VmEngine = config.demoVms !== null
      ? demoVms({ dataRoot: config.dataRoot, serverRoot: config.demoVms.serverRoot, requireListed: stoppedUnits, scratchRoot: config.metaRoot })
      : new VirshEngine({
        bin: config.virshBin, binArgs: [], uri: config.virshUri, runDir: config.libvirtRunDir, scratchRoot: config.metaRoot,
        limits: vmLimits, log,
      });
    const vms = new VmStore(db, items, areas, settings);
    // Read once: the old mount of the domains (design 8) does not change while the container runs.
    const legacyMount = await readLegacyMount({ demo: config.demo, log });
    const vmCatalog = new VmCatalog({
      engine: vmEngine, vms, items, pairs, targets, dataRoot: config.dataRoot, marked, limits: vmLimits, legacyMount, log,
    });
    /** The pass over the crash list of the VMs, once it is made (a start libvirt did not answer asks for one). */
    let vmRecoveryNow: { kick(): void } | null = null;
    const vmRun: VmRunDeps = {
      engine: vmEngine, stoppedUnits, vms, dataRoot: config.dataRoot, metaRoot: config.metaRoot,
      // One switch for the folder in memory, backup and restore alike: the demo's shm is an ordinary folder.
      checkTmpfs: !config.demo, limits: vmLimits, log,
      recovery: { kick: () => vmRecoveryNow?.kick() },
      late: lateVmStep({ runs, events, log }),
    };
    // The crash list: what an earlier stop left stopped is started now, before the first run. Waits at most RECOVERY_START_MS.
    const recovery = startRecovery({ engine, stoppedUnits, containers, runs, events, log, skip: journalHold(settings, containers) });
    recoveryHandle = recovery;
    recoveryNow = recovery;
    await recovery.ready;
    // Then the VMs (VP25): first the way back of a whole restore the last stop cut off (its VM stays off), then the
    // leftover pools of the app, then the entries of the list, each under the lock `vm:<uuid>`.
    const vmRecovery = startVmRecovery({
      engine: vmEngine, stoppedUnits, vms, items, runs, limits: vmLimits, log, events,
      start: (vm, record, signal) => startVm(vmRun, vm, record, signal),
      held: vmHeldByRun,
      cleanPools: (signal) => vmEngine.removeLeftoverPools(signal),
      beforeRecovery: (signal) => undoInterruptedVmRestore({ settings, vms, stoppedUnits, runs, dataRoot: config.dataRoot, log }, signal),
    });
    vmRecoveryHandle = vmRecovery;
    vmRecoveryNow = vmRecovery;
    await vmRecovery.ready;
    // No `endpoints`: only a test gives a stand-in for Microsoft.
    const oneDriveSignIns = new OneDriveSignIns({
      rclone, binary: config.rcloneBin, cacheDir: path.join(config.configDir, 'cache', 'rclone'), targetSecrets, log,
    });
    // The owner's Google client, and the sign-ins at Google with it. No `endpoints`, no `fetchImpl`: Google's own
    // addresses and Node's fetch; only a test gives a stand-in.
    const googleClients = new GoogleClientStore(path.join(config.configDir, 'secrets', 'google-client.json'));
    const googleSignIns = new GoogleSignIns({ clients: googleClients, targetSecrets, log });
    const targetService = new TargetService({
      targets,
      secrets,
      restic,
      dataRoot: config.dataRoot,
      configDir: config.configDir,
      fileSystemType,
      rclone,
      targetSecrets,
      scanHostKeys: (host, port, signal) => scanHostKeys(config.sshKeyscanBin, host, port, signal),
      log,
      s3Http: config.demoS3Http,
      events,
    });
    // CL12: ONE CopySizes in the app (one `stats` at a time, one memory): the overview and the queue of runs get this one.
    const copySizes = new CopySizes({ restic, targetService, limits: fullLimits });
    const overview = createRealOverview({
      items, areas, targets, pairs, settings, events, sharesRoot: config.sharesRoot, docker, vm: { catalog: vmCatalog },
      // Etappe 9 (Design 5): the rhythm of the entry's kind in each target, for the overview and for „sichert seltener als".
      targetKinds,
      copy: {
        targets, pairs, sizes: copySizes,
        schedule: (target, kind) => kindPlan(target, kind, targetKinds.get(target.id, kind), defaultSchedule(settings)).schedule,
      },
      runs, notify: notifyStore,
      // Etappe 11 (P13): the calendar of the last four weeks and the curve of the protected amount.
      runResults: runs, protectedDays,
    });
    // Q5: every read at a target holds a lease of its gate; work that changes a target closes it first.
    const gate = new ReadGate({
      drainMs: READ_GATE_DRAIN_MS,
      waitMs: READ_GATE_WAIT_MS,
      abortWaitMs: READ_GATE_ABORT_WAIT_MS,
      readsPerTarget: (id) => READS_PER_TARGET[targets.get(id)?.kind ?? 'local'],
      log,
    });
    const previews = new PreviewStore(PREVIEW_VALID_MS);
    // Etappe 13 (B4, E1): the file lists of the states read so far, a cache beside restic's (restic cleans only its
    // folders named like a repository id). Opening it never fails the app: any trouble turns it off.
    stateIndex = StateIndex.open(path.join(config.configDir, 'cache', 'states', 'index.db'), { log });
    // Etappe 7, Design 2: the document of the app's settings and the ONE saver of the app's lifetime (it keeps in memory
    // which states of each target it has read), given to every run.
    const appSettingsDocument = createDocumentSource({
      db, targets, settings, targetSecrets, googleClient: googleClients, notifySecrets, appVersion: APP_VERSION,
      serverName: config.serverName, statesHost, installId: () => ensureInstallId(settings),
    });
    const appSettings = createAppSettingsSaver({
      restic, targets, settings, access: (target) => targetService.access(target), limits: LIMITS, document: appSettingsDocument,
      statesHost, log,
    });
    const queue = new RunQueue({
      // The settings into every target at the end of a run (Design 2.3).
      appSettings,
      items,
      pairs,
      targets,
      runs,
      targetService,
      // With its `check` (Etappe 7, Design 4.4): the runs check the targets, and „Jetzt prüfen" runs through this queue.
      restic,
      settings,
      // Etappe 16: the mark the routes set when an entry leaves out more; the next stored backup sets no hold for it.
      shrinkExpected: settings,
      usual: settings,
      trials: settings,
      // Etappe 9 (R16): the numbers restic forget keeps per kind, and the rhythm of a kind a copy is judged by.
      targetKinds,
      copySizes,
      serverName: config.serverName,
      statesHost,
      configDir: config.configDir,
      sharesRoot: config.sharesRoot,
      events,
      log,
      removeAllLocks: () => locksSuspect(settings, new Date()),
      cleanUpHeldBack: () => cleanUpHeldBack(settings, new Date()),
      // Etappe 11 (P13): each backup run writes the protected amount of the day at its end.
      protectedDays,
      // Without `places` or `restoreRestic` a restore ends as an error (F3). `gate` is the one the service reads through
      // and the one buildApp gets for „Stände löschen": without it here, or with another one anywhere, the clean-up in a
      // run, „Jetzt aufräumen", „Backups löschen" or „Stände löschen" would no longer close the gate the reads use, and
      // reads would run beside prune or forget (Q5). main.test.ts proves both with the app as built here.
      places: restorePlaces({ sharesRoot: config.sharesRoot, dataRoot: config.dataRoot, fileSystemType, refuse: false, marked }),
      gate,
      restoreRestic: restic,
      language: () => languageOf(settings),
      marked,
      // I1 of the review of task 15: while the journal of a whole restore is open, no run touches its container or what
      // needs it (runGroup refuses the group); the way back at the start runs without it.
      docker: { ...dockerRun, recovery, held: journalHold(settings, containers) },
      // „Ganzen Container zurückspielen" (4d): the core's journal, the stores, the places and restic's dump for the template.
      whole: { settings, containers, items, dataRoot: config.dataRoot, marked, templatesDir: config.templatesDir, restic },
      // The VMs of a backup run: a VM whose restore memo is still open is not backed up (its disks may be half replaced).
      vm: { ...vmRun, restoreOpen: vmRestoreOpen(settings) },
      // „Ganze VM zurückspielen": the hold layer, the check and the core without the repository (the run gives the target's).
      vmWhole: {
        ...vmRun,
        check: { engine: vmEngine, dataRoot: config.dataRoot, metaRoot: config.metaRoot, limits: fullLimits },
        apply: { settings, vms, engine: vmEngine, dataRoot: config.dataRoot, metaRoot: config.metaRoot, limits: fullLimits, log },
        restic,
      },
    });
    const restore = new RestoreService({
      items, pairs, targets, restic, targetService, gate, events, sharesRoot: config.sharesRoot, dataRoot: config.dataRoot,
      serverName: config.serverName, previews,
      statesHost,
      // Etappe 9 (R16): leavesSoon marks what forget would remove, by the numbers of the entry's kind too.
      targetKinds,
      metaPrefix: path.join(config.metaRoot, 'container') + path.sep,
      vmMetaPrefix: path.join(config.metaRoot, 'vm') + path.sep,
      // The check of a whole container (4d): Docker's list through the catalog, the templates, the marked places.
      docker: { catalog: docker, containers, stoppedUnits }, templatesDir: config.templatesDir, marked,
      // The check of a whole VM: libvirt, the places and the wait of the VM (VmStore.settings).
      vm: { check: { engine: vmEngine, dataRoot: config.dataRoot, metaRoot: config.metaRoot, limits: fullLimits }, vms },
      // Etappe 13 (B4, B5): folders and searches from the file list of a state, read once in the background.
      index: stateIndex, log,
    });
    // Etappe 16 „Ordner auslassen“: the sizes of the folders in the newest backup of an entry, read once per state in the
    // background through the same gate (and from the same index, where it holds the state); the files of entries that
    // are gone go at the start.
    const sizes = new FolderSizes({
      items, pairs, targets, restic, gate, targetService, dir: path.join(config.configDir, 'cache', 'sizes'),
      sharesRoot: config.sharesRoot, metaPrefix: path.join(config.metaRoot, 'container') + path.sep, index: stateIndex, log,
    });
    void sizes.removeGone();

    // Nothing works and no run holds the crash list (Design 5.2, 16): only then the daily check of a target, and only then
    // the notifier evaluates (a container stopped for its backup is never reported). An entry nobody holds that is older
    // than NOTIFY_BUNDLE_MAX_MS (a start Docker never answered) no longer counts as work under way (quietOf).
    const quiet = quietOf({
      queue, stoppedUnits, held: (kind, unitId) => (kind === 'container' ? heldByRun(unitId) : vmHeldByRun(unitId)),
    });
    scheduler = new Scheduler({
      targets, targetKinds, items, areas, pairs, runs, queue, settings, log, connectionCheck: (id) => targetService.check(id),
      // Whether a missed USB-Platte is back: its file system asked as the target service asks it.
      usbPresence: (location) => usbPresence(location, fileSystemType),
      quiet,
    });
    // Benachrichtigungen: the outbox sends with its retries, the notifier decides what goes out. Neither is awaited by a
    // run; every send and every read of the status has its own hard limit.
    const channels = realChannels();
    const outbox = new Outbox({ store: notifyStore, secrets: notifySecrets, channels, runs, events, serverName: config.serverName, log });
    const notifier = new Notifier({
      status: overview.status, store: notifyStore, outbox, runs, items, targets, pairs, settings, events, quiet,
      serverName: config.serverName, log,
      nextBackupAt: async (now) => (await overview.getOverview(now)).status.nextBackupAt,
      appStartedAt,
    });
    // The sign of life for a watching service (Etappe 21): stands beside the channels and stops with them.
    const heartbeat = new Heartbeat({ settings, secrets: notifySecrets, runs, events, log });
    const runningNotify = { stop: () => { notifier.stop(); outbox.stop(); heartbeat.stop(); } };
    notifyHandle = runningNotify;

    // „Vorhandenes Backup verbinden" (Etappe 7, Design 3). N5: right after „Übernehmen" every switched-on channel gets
    // its ground state, as when it is switched on, so that what stands then is not sent.
    const connect = createConnectService({
      db, targets, items, areas, settings, secrets, runs, targetSecrets, targetService, restic, googleClient: googleClients,
      notifySecrets, oneDriveSignIns, googleSignIns, serverName: config.serverName, events, log,
      notifyBaseline: async (now) => {
        for (const channel of notifyStore.channels()) {
          if (!channel.choices.enabled) continue;
          try {
            await notifier.choicesChanged(channel.kind, null, channel.choices, now);
          } catch (err) {
            log(`Verbinden: Grundstand der Benachrichtigung ${channel.kind} nicht gesetzt: ${err instanceof Error ? err.name : typeof err}`);
          }
        }
      },
    });
    // Design 3.8: an idle connect goes with its folder 15 minutes after its last request; looked at every minute.
    connect.sweep(new Date());
    connectTimer = setInterval(() => connect.sweep(new Date()), CONNECT_SWEEP_MS);
    connectTimer.unref();

    app = buildApp({
      version: APP_VERSION,
      demo: config.demo,
      setupCode,
      trustProxy: config.trustProxy,
      hostName: config.hostName,
      allowedHosts: config.allowedHosts,
      accounts,
      sessions,
      ipThrottle: new LoginThrottle(PER_IP),
      globalThrottle: new LoginThrottle(GLOBAL),
      overview,
      secrets,
      settings,
      targets,
      targetKinds,
      areas,
      items,
      pairs,
      events,
      runs,
      queue,
      targetService,
      oneDriveSignIns,
      googleSignIns,
      googleClients,
      resticClient: restic,
      restore,
      previews,
      gate,
      serverName: config.serverName,
      fileSystemType,
      dataRoot: config.dataRoot,
      sharesRoot: config.sharesRoot,
      webDir: config.webDir ?? findWebDir(),
      docker: { catalog: docker, containers, suggestions, setAside },
      // The same catalog as the overview's: one look at libvirt for both.
      vm: { catalog: vmCatalog, vms },
      notify: { store: notifyStore, secrets: notifySecrets, channels, notifier },
      ping: heartbeat,
      connect,
      // „Schlüssel vom Ausdruck zurücklegen" (Etappe 8, Design 4.2): proven at the targets with the same restic, no gate.
      emergencyKeyPutBack: createEmergencyKeyPutBack({
        targets, secrets, restic, access: (target) => targetService.access(target), targetSecrets, limits: fullLimits, log,
        // Prüfung M5: a NAS is asked with the key only after its check (refusal pause, one try of the login).
        nasReachable: async (target, signal) => (await targetService.check(target.id, signal)).reachable,
      }),
      sizes,
    });
    await app.listen({ host: '0.0.0.0', port: config.port });
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;

    // After listen: from here on the owner's backups start by themselves.
    scheduler.start();
    // Then the notifications: the outbox first gives up what is too old, the notifier looks 2 minutes after the start.
    outbox.start();
    notifier.start();
    heartbeat.start();

    timer = setInterval(() => {
      purgeExpiredSessions(sessions, log);
      purgeOldRuns(runs, log);
      purgeOldProtectedDays(protectedDays, new Date(), log);
    }, PURGE_INTERVAL_MS);
    timer.unref();

    console.log(`Backup läuft auf Port ${port}.`);
    if (outcome === 'reset') {
      console.log('Anmeldung zurückgesetzt. Lege das Konto neu an und leere danach die Variable RESET_LOGIN.');
    }

    const runningApp = app;
    const runningTimer = timer;
    const runningScheduler = scheduler;
    // Both passes over the crash list end together: the containers' and the VMs'.
    const runningRecovery = { stop: () => { recovery.stop(); vmRecovery.stop(); } };
    // The sign-ins at Microsoft and at Google end side by side, at the same place of the stop.
    const signIns = {
      close: async (): Promise<void> => {
        await Promise.all([oneDriveSignIns.close(), googleSignIns.close()]);
      },
    };
    const runningConnectTimer = connectTimer;
    const runningIndex = stateIndex;
    // The index of states goes with the database, at the very end (its close never throws).
    const closeData = {
      close: (): void => {
        runningIndex.close();
        db.close();
      },
    };
    const shutDown = (): Promise<void> => {
      clearInterval(runningConnectTimer);
      return shutDownInOrder({
        scheduler: runningScheduler, notifier: runningNotify, vmWatchers: { stop: stopVmWatchers }, recovery: runningRecovery,
        timer: runningTimer, queue,
        app: runningApp, signIns, db: closeData, log,
      });
    };
    let closing: Promise<void> | undefined;
    return {
      port,
      // A second call while the first is under way waits for the same end.
      close: () => (closing ??= shutDown()),
    };
  } catch (error) {
    scheduler?.stop();
    notifyHandle?.stop();
    stopVmWatchers();
    recoveryHandle?.stop();
    vmRecoveryHandle?.stop();
    if (timer) clearInterval(timer);
    if (connectTimer) clearInterval(connectTimer);
    try {
      await app?.close();
    } finally {
      stateIndex?.close();
      db.close();
    }
    throw error;
  }
}

if (import.meta.main) {
  try {
    const running = await start(process.env);
    let stopping = false;
    const shutdown = () => {
      // A second signal while the app stops does nothing.
      if (stopping) return;
      stopping = true;
      running.close().then(
        () => process.exit(0),
        (error: unknown) => {
          console.error(error);
          process.exit(1);
        },
      );
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    const text = startupErrorText(error);
    if (text !== null) console.error(text);
    else console.error(error);
    process.exit(1);
  }
}
