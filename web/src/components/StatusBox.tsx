import type { AreaKind, LiveRun, Overview, OverviewItem, StatusReason } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { ApiFailure, cancelRun, startRun } from '../api.ts';
import {
  formatBytes,
  formatClock,
  formatDayWord,
  formatDuration,
  formatMbit,
  formatPercent,
  formatProgress,
  formatRemaining,
  formatTimeOfDay,
} from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, t } from '../strings.ts';
import '../styles/overview.css';
import { Icon } from './Icon.tsx';
import { Progress } from './Progress.tsx';
import { StateIcon } from './StateIcon.tsx';
import type { StateKind } from './StateIcon.tsx';

/** The shape of the box by the state of the server (design A7); a run is a run whatever the state. */
const SHAPES: Record<Overview['status']['health'], StateKind> = {
  idle: 'off', waiting: 'off', ok: 'ok', warning: 'warning', error: 'error',
};

/**
 * Whether an entry of the folders, of Docker or of the VMs is switched on, and whether an area that has some switched
 * on has a target (containers and VMs count like folders).
 */
function foldersOf(overview: Overview): { on: OverviewItem[]; hasTarget: boolean } {
  const on: OverviewItem[] = [];
  let hasTarget = false;
  for (const area of overview.areas) {
    if (area.kind !== 'folders' && area.kind !== 'docker' && area.kind !== 'vms') continue;
    const some = area.items.filter((item) => item.enabled);
    if (some.length > 0 && area.targets.length > 0) hasTarget = true;
    on.push(...some);
  }
  return { on, hasTarget };
}

/** „Jetzt sichern" can work: a folder, a container or a VM is switched on and its area has a target. */
export function canStartAll(overview: Overview): boolean {
  const { on, hasTarget } = foldersOf(overview);
  return on.length > 0 && hasTarget;
}

/** Whether one kind can be backed up alone right now: something of it is switched on and the kind has a target. */
export type PartState = 'ready' | 'nothing_on' | 'no_target';

/** The three kinds in the order of the page. */
const PARTS: readonly AreaKind[] = ['folders', 'docker', 'vms'];

/** For the menu beside „Jetzt sichern": per kind whether a run of it alone has something to do. */
export function partsOf(overview: Overview): Record<AreaKind, PartState> {
  const stateOf = (kind: AreaKind): PartState => {
    const area = overview.areas.find((each) => each.kind === kind);
    if (area === undefined || !area.items.some((item) => item.enabled)) return 'nothing_on';
    return area.targets.length > 0 ? 'ready' : 'no_target';
  };
  return { folders: stateOf('folders'), docker: stateOf('docker'), vms: stateOf('vms') };
}

/** What „Jetzt sichern" can start: everything, or one kind alone. */
type StartScope = { kind: 'all' } | { kind: 'area'; area: AreaKind };

/**
 * The menu under the small button beside „Jetzt sichern": one kind alone. A menu as the keyboard knows it: the arrow
 * keys walk it in a circle, Pos1 and Ende jump, Escape and Tab close it. A kind that has nothing to back up stays in
 * its place, locked, and says why, so the menu never changes its shape.
 */
function PartMenu(props: {
  id: string;
  parts: Record<AreaKind, PartState>;
  onPick: (area: AreaKind) => void;
  /** `refocus`: the menu was closed with the keyboard, the focus goes back to its button. */
  onClose: (refocus: boolean) => void;
  /** The group of the two buttons and the menu: a press outside it closes the menu. */
  group: RefObject<HTMLDivElement | null>;
}) {
  const { onClose, group } = props;
  const list = useRef<HTMLUListElement>(null);
  const texts = t.overview.backupPart;

  // The first kind that can work takes the focus; without one the first.
  useEffect(() => {
    const items = [...(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    (items.find((item) => item.getAttribute('aria-disabled') !== 'true') ?? items[0])?.focus();
  }, []);

  // A press anywhere else closes it. Not the loss of the focus: a browser that gives a pressed button no focus would
  // close the menu under the press that was meant to close it, and the press would open it again.
  useEffect(() => {
    const pressed = (event: PointerEvent): void => {
      if (event.target instanceof Node && group.current?.contains(event.target) === true) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', pressed);
    return () => document.removeEventListener('pointerdown', pressed);
  }, [onClose, group]);

  function keyed(event: KeyboardEvent<HTMLUListElement>): void {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const go = (index: number): void => {
      event.preventDefault();
      items[(index + items.length) % items.length]?.focus();
    };
    if (event.key === 'ArrowDown') go(at + 1);
    else if (event.key === 'ArrowUp') go(at - 1);
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(items.length - 1);
    else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    } else if (event.key === 'Tab') onClose(false);
  }

  return (
    <ul ref={list} id={props.id} className="ov-go-menu" role="menu" aria-label={texts.menu} onKeyDown={keyed}>
      {PARTS.map((kind) => {
        const state = props.parts[kind];
        return (
          <li key={kind} role="none">
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="ov-go-item"
              aria-disabled={state === 'ready' ? undefined : true}
              onClick={() => {
                if (state === 'ready') props.onPick(kind);
              }}
            >
              <span className="ov-go-item-name">{texts.only[kind]}</span>
              {state === 'ready' ? null : <span className="ov-go-item-why">{state === 'nothing_on' ? texts.nothingOn : texts.noTarget}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The sentence of a reason of the server (design 3.3): the box only translates; the server has decided what stands
 * and in which order. `now` is for the day word of `run_warning` („heute", „gestern", „am 3.12.").
 */
export function reasonText(reason: StatusReason, now: Date = new Date()): string {
  const texts = t.overview.reasons;
  switch (reason.code) {
    case 'vm_restore_incomplete':
      return texts.vmRestoreIncomplete(reason.name);
    case 'container_start_failed':
      return texts.containerStartFailed(reason.name);
    case 'vm_start_failed':
      return texts.vmStartFailed(reason.name);
    case 'signin_expired':
      return reason.targetKind === 'gdrive' ? texts.signinExpiredGoogle(reason.target) : texts.signinExpired(reason.target);
    case 'target_refused':
      if (reason.why === 'auth') return texts.targetRefusedAuth(reason.target);
      return reason.why === 's3' ? texts.targetRefusedS3(reason.target) : texts.targetHostKey(reason.target);
    case 'target_unreachable':
      return texts.targetUnreachable(reason.target, reason.days);
    case 'failed':
      return reason.copy ? texts.pairNotCopied(reason.item, reason.target) : texts.pairFailed(reason.item, reason.target);
    case 'docker_unreachable':
      return texts.dockerUnreachable;
    case 'libvirt_unreachable':
      return texts.libvirtUnreachable;
    case 'usb_missing':
      return texts.usbMissing(reason.target, reason.days);
    case 'never_backed_up':
      return texts.neverBackedUp(reason.item, reason.target, reason.days);
    case 'overdue':
      return texts.pairOverdue(reason.item, reason.target, reason.days);
    case 'upload_stalled':
      return reason.copy
        ? texts.copyStalled(reason.item, reason.target, reason.days, reason.vm)
        : texts.uploadStalled(reason.item, reason.target, reason.days);
    case 'almost_full':
      return texts.almostFull(reason.target, formatBytes(reason.freeBytes), formatBytes(reason.totalBytes));
    case 'container_gone':
      return texts.containerGone(reason.name);
    case 'vm_gone':
      return texts.vmGone(reason.name);
    case 'source_missing':
      return texts.sourceMissing(reason.item);
    case 'shrunk':
      return texts.shrunk(reason.item);
    case 'unreadable':
      return texts.unreadableItem(reason.item);
    case 'grown':
      return texts.grown(reason.item, reason.target, formatBytes(reason.newBytes), formatBytes(reason.usualBytes));
    case 'slow':
      return texts.slow(reason.item, reason.target, reason.times);
    case 'pair_warning':
      return texts.pairWarning(reason.item, reason.target);
    case 'run_warning':
      return texts.runWarning(formatDayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'container_paused':
      return texts.containerPaused(reason.name);
    case 'vm_paused':
      return texts.vmPaused(reason.name);
    case 'notify_failing':
      if (reason.channel === 'email') return texts.notifyFailingEmail(reason.days);
      if (reason.channel === 'ha') return texts.notifyFailingHa(reason.days);
      return texts.notifyFailingOver(t.settings.notify[reason.channel].title, reason.days);
    case 'no_target':
      return texts.noTargetItem(reason.item);
    case 'nothing_on':
      return texts.nothingOn;
    case 'setup_no_target':
      if (reason.areas.includes('vms')) return texts.noTargetVms;
      return reason.areas.includes('docker') ? texts.noTargetDocker : texts.noTarget;
    case 'setup_none_ticked':
      if (reason.areas.includes('vms')) return texts.noTargetTickedVms;
      return reason.areas.includes('docker') ? texts.noTargetTickedDocker : texts.noTargetTicked;
    // Notfall und Pflege (Etappe 7, Design 4.9).
    case 'trial_failed':
      return texts.trialFailed(reason.target);
    case 'check_failed':
      return texts.checkFailed(reason.target);
    case 'target_taken_over':
      return texts.targetTakenOver(reason.target, formatDayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'other_writer':
      return texts.otherWriter(reason.target, formatDayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'prune_failing':
      return texts.pruneFailing(reason.target, reason.days);
    case 'app_settings_failing':
      return texts.appSettingsFailing(reason.target, reason.days);
    case 'check_overdue':
      return texts.checkOverdue(reason.target, reason.days);
  }
}

/** The sentence of what still waits for its first backup, from the counts of the server; null when nothing waits. */
function waitingText(pending: Overview['status']['pending']): string | null {
  const texts = t.overview.reasons;
  const { folders, containers, vms } = pending;
  const total = folders + containers + vms;
  if (total === 0) return null;
  if (containers === 0 && vms === 0) return texts.waiting(folders);
  if (folders === 0 && vms === 0) return texts.waitingContainers(containers);
  if (folders === 0 && containers === 0) return texts.waitingVms(vms);
  // Several kinds wait together: they count as entries.
  return texts.waitingContainersAndVms(total);
}

/** The reasons that stand in the box and its list: errors and warnings, never a note (design 4.2). */
const isShown = (reason: StatusReason): boolean => reason.level !== 'note';

/**
 * The one line under the headline while no run works (design 4.1): the first reason of the server for a warning or an
 * error; before the first backup what is waiting or what comes next; null when all is well.
 */
export function statusLine(overview: Overview, now: Date = new Date()): string | null {
  const { health, reasons, pending, idleNote } = overview.status;
  if (health === 'ok') return null;
  if (health === 'error' || health === 'warning') {
    const first = reasons.find(isShown);
    return first === undefined ? null : reasonText(first, now);
  }
  if (health === 'waiting') return waitingText(pending);
  // idle: with no entry at all there is nothing to say but the general sentence.
  if (overview.areas.every((area) => area.items.length === 0)) return t.overview.idleText;
  if (idleNote === 'nothing_on') return t.overview.reasons.nothingOn;
  if (idleNote === 'ready') return t.overview.readyText;
  if (idleNote === 'setup') {
    const setup = reasons.find((reason) => reason.code === 'setup_no_target' || reason.code === 'setup_none_ticked');
    if (setup !== undefined) return reasonText(setup, now);
  }
  return t.overview.idleText;
}

/** The next backup with the target it is due in. */
function nextBackupText(status: Overview['status'], now: Date): string {
  if (status.nextBackupAt === null) return t.overview.noNextBackup;
  const when = formatClock(status.nextBackupAt, now);
  if (status.nextBackupTarget === null) return when;
  // Etappe 9 (E9-4): the due kinds do not cover every kind with entries in the target.
  if (status.nextBackupAreas !== null && status.nextBackupAreas.length > 0) {
    return t.overview.nextBackupWithAreas(when, status.nextBackupTarget, status.nextBackupAreas.map((kind) => t.overview.areas[kind]));
  }
  return t.overview.nextBackupWith(when, status.nextBackupTarget);
}

/** The line of a container that is stopped, started or waited for, or of a VM that is shut down (seconds waited of the seconds it gets). */
function phaseText(live: LiveRun, name: string): string {
  const phases = t.overview.live;
  if (live.phase === 'shutting_down') return phases.shuttingDown(name, live.shutdown?.seconds ?? 0, live.shutdown?.waitSeconds ?? 0);
  if (live.phase === 'stopping') return phases.stopping(name);
  return live.phase === 'starting' ? phases.starting(name) : phases.waitingHealthy(name);
}

/**
 * What the running backup does: the folder and, when it goes to a target, which; its progress; for a first upload how far
 * it is, or that it starts anew with another limit, or reads up to where an attempt before got. Never matched with a
 * folder of the list: the run names only names.
 */
function RunDetails(props: { live: LiveRun }) {
  const { live } = props;
  const texts = t.overview.running;
  // A restore names its folder and target only here: never as a backup of the pair.
  if (live.restore !== undefined) {
    const { itemName, targetName } = live.restore;
    // A container is stopped for the restore and started again: the same words as for a backup.
    const phases = t.overview.live;
    const phase = live.phase === undefined ? null : phaseText(live, itemName);
    return (
      <>
        <p className="ov-run">
          <span>
            {live.percent === null
              ? t.restore.runningNoPercent(itemName, targetName)
              : t.restore.running(itemName, targetName, formatPercent(live.percent))}
          </span>
          {live.waiting > 0 && <span className="ov-run-waiting">{texts.waiting(live.waiting)}</span>}
        </p>
        {phase !== null && <p className="ov-reason">{phase}</p>}
      </>
    );
  }
  const target = live.targetName;
  const copyFrom = live.copyFrom;
  const limit = live.uploadLimitMbit === undefined ? null : formatMbit(live.uploadLimitMbit);
  let title: string;
  if (live.itemName === null) title = texts.count(live.itemIndex, live.itemCount);
  else if (target === undefined) title = texts.item(live.itemName, live.itemIndex, live.itemCount);
  else if (copyFrom !== undefined && live.firstUpload === true) title = t.copy.firstCopyTitle(live.itemName, copyFrom, target);
  else if (copyFrom !== undefined) {
    // The share of packs is part of the sentence.
    title = t.copy.live(live.itemName, copyFrom, target, live.percent === null ? null : Math.round(live.percent * 100));
  } else if (live.firstUpload === true) title = texts.firstUploadTitle(live.itemName, target);
  else title = texts.item(texts.toTarget(live.itemName, target), live.itemIndex, live.itemCount);

  /**
   * The line under the title: that the backup starts anew with another limit (an ordinary one too), or how far a first
   * upload is; null while restic has not told how far it is.
   */
  let progress: string | null = null;
  if (live.phase !== undefined && live.itemName !== null) {
    progress = phaseText(live, live.itemName);
  } else if (live.restarting === true && live.itemName !== null && target !== undefined) {
    progress = limit === null ? texts.restartingNoLimit(live.itemName, target) : texts.restarting(live.itemName, target, limit);
  } else if (live.firstUpload === true && live.itemName !== null && target !== undefined) {
    if (live.doneBytes !== undefined) {
      if (live.rereading === true && live.rereadOf !== undefined) {
        const reread = formatProgress(live.doneBytes, live.rereadOf);
        progress = texts.rereading(reread.done, reread.total);
      } else {
        const done = formatProgress(live.doneBytes, live.totalBytes ?? null);
        const remaining = formatRemaining(live.remainingSeconds ?? null);
        if (copyFrom !== undefined) {
          // A copy from a target in the house counts what it copies.
          progress = texts.progress(done.done, done.total, remaining, limit);
        } else {
          // A backup counts what it reads; beside it what of that really went to the target, once some is counted
          // (a file still being read is in none of it).
          const added = live.addedBytes !== undefined && live.addedBytes > 0 ? formatBytes(live.addedBytes) : null;
          progress = texts.progressRead(done.done, done.total, added, remaining, limit);
        }
      }
    }
  }

  return (
    <>
      <p className="ov-run">
        <span>{title}</span>
        {live.percent !== null && live.firstUpload !== true && copyFrom === undefined && <span className="ov-run-percent">{formatPercent(live.percent)}</span>}
        {limit !== null && live.firstUpload !== true && copyFrom === undefined && <span>{texts.progressLimit(limit)}</span>}
        {live.waiting > 0 && <span className="ov-run-waiting">{texts.waiting(live.waiting)}</span>}
      </p>
      {progress !== null && <p className="ov-reason">{progress}</p>}
    </>
  );
}

/** How long a run has worked on a target, from its start to `now`; never below zero. */
const sinceText = (startedAt: string, now: Date): string => formatDuration(Math.max(0, (now.getTime() - Date.parse(startedAt)) / 1000));

/** How often „seit …" of a clean-up or a check part moves on. */
const SINCE_TICK_MS = 1_000;

/**
 * The `now` of „seit …": the `now` the page gave, moved on by the time that passed since it gave it. The server tells a
 * clean-up once and a check only when the part changes, so nothing else renders the box meanwhile: while `on` (such a
 * line stands) a ticker renders it every second. The ticker lives only while `on`, and goes with the box.
 */
function useSinceNow(now: Date, on: boolean): Date {
  const [, setTicks] = useState(0);
  // When the page gave this `now`, by the clock of this browser.
  const given = useRef({ base: now.getTime(), at: Date.now() });
  if (given.current.base !== now.getTime()) given.current = { base: now.getTime(), at: Date.now() };
  useEffect(() => {
    if (!on) return undefined;
    const timer = setInterval(() => setTicks((count) => count + 1), SINCE_TICK_MS);
    return () => clearInterval(timer);
  }, [on]);
  return on ? new Date(given.current.base + Math.max(0, Date.now() - given.current.at)) : now;
}

/**
 * The strip of a run (T4.3): the first part of the map „Was wohin geht", only while a run works. It says what the run
 * does (the entry and its target, a restore, a copy, a first upload, a phase, a new start, the share, the limit, who
 * waits, a clean-up, a check) and how far it is, as the head said it before stage 11. Not a live region: the headline of
 * the head announces the run. `cleanUpId` names the sentence of a clean-up, which the stop button of the head takes as its
 * description.
 */
export function RunStrip(props: { live: LiveRun | null; status: Overview['status']; now: Date; cleanUpId: string }) {
  const { live, status, now } = props;
  /** The target the run cleans up right now. */
  const cleaningUp = live?.cleanUpTarget ?? null;
  /** The `now` of „seit …"; it moves on by itself while a clean-up or a check part stands. */
  const sinceNow = useSinceNow(now, cleaningUp !== null || live?.checkTarget !== undefined);
  if (live === null) return null;

  let details: ReactNode;
  if (cleaningUp !== null) {
    // In place of the entry and its share: what the clean-up means for the backups, and why „Abbrechen" is locked.
    details = (
      <>
        <p className="ov-run">
          <span>{t.overview.cleaningUp.since(cleaningUp.name, sinceText(cleaningUp.startedAt, sinceNow))}</span>
        </p>
        <p className="ov-reason" id={props.cleanUpId}>
          {t.overview.cleaningUp.text(cleaningUp.name)}
        </p>
      </>
    );
  } else if (live.checkTarget !== undefined) {
    // A check of a target: which part of how many, and since when; no share (Design 4.7). It can be stopped.
    const { name, part, parts, startedAt, trial } = live.checkTarget;
    details = (
      <p className="ov-run">
        <span>{trial === true ? t.overview.trying(name, sinceText(startedAt, sinceNow)) : t.overview.checking(name, part, parts, sinceText(startedAt, sinceNow))}</span>
      </p>
    );
  } else {
    details = <RunDetails live={live} />;
  }

  // While a first upload runs: when it makes room, and when the last backup was.
  const notes: ReactNode[] = [];
  if (live.firstUpload === true && cleaningUp === null) {
    if (status.yieldNote !== null) {
      notes.push(
        <p key="yield" className="ov-reason">
          {t.overview.running.yieldNote(formatTimeOfDay(status.yieldNote.at), status.yieldNote.targetName)}
        </p>,
      );
    }
    if (status.lastBackupAt !== null) {
      notes.push(
        <p key="last" className="ov-reason ov-run-last">
          {t.overview.lastBackup} {formatClock(status.lastBackupAt, now)}
        </p>,
      );
    }
  }

  // How far the run is, as a bar (design A6.13); the sentence beside it says the numbers. Only what is known: a first
  // upload by its bytes (striped, P6), else by its share; a clean-up has none.
  let bar: ReactNode = null;
  if (cleaningUp === null) {
    if (live.restore === undefined && live.firstUpload === true && live.doneBytes !== undefined) {
      const rereading = live.rereading === true && live.rereadOf !== undefined;
      bar = <Progress done={live.doneBytes} total={rereading ? (live.rereadOf ?? null) : (live.totalBytes ?? null)} striped />;
    } else if (live.percent !== null) {
      bar = <Progress done={live.percent} total={1} striped={live.firstUpload === true} />;
    }
  }

  // The kind of the entry, in its colour, when the server names it (a backup or a copy).
  const area = live.restore === undefined && cleaningUp === null && live.checkTarget === undefined ? live.area : undefined;
  return (
    <div className="ov-strip tile">
      {area !== undefined && <Icon name={area} className={`ov-strip-icon ov-kind-${area}`} />}
      <div className="ov-strip-text">
        {details}
        {notes}
      </div>
      {bar}
    </div>
  );
}

/** What a request of the box was for; its failure shows only while the box still offers that. */
type Request = 'start' | 'cancel';

/**
 * The head of the overview (T4.2): is everything backed up? Its button to back up everything is the page's one main
 * action; it shows only when it can work (`canStart`), whatever the state. While a run works the headline says so and
 * the button stops it; while it cleans up a target the stop button stays, locked, as a clean-up cannot be stopped. What
 * the run does stands in the strip of the map (RunStrip).
 *
 * The headline and the button are the same elements whether a run works or
 * not, so a keyboard user keeps the focus when a run starts or ends, and the
 * headline, a polite live region, announces both. A locked button stays
 * focusable (aria-disabled) for the same reason.
 */
export function StatusBox(props: {
  status: Overview['status'];
  now: Date;
  live: LiveRun | null;
  /** A folder, a container or a VM is switched on and its area has a target: „Jetzt sichern" can work. */
  canStart: boolean;
  /** Per kind whether it can be backed up alone (partsOf): the menu beside „Jetzt sichern". */
  parts: Record<AreaKind, PartState>;
  /** The line under the headline while no run works (statusLine). */
  line: string | null;
  /** The id of the clean-up sentence in the strip (RunStrip), the description of the locked stop button. */
  cleanUpId: string;
}) {
  const { status, now, live, cleanUpId } = props;
  const { refresh } = useSession();
  const client = useQueryClient();
  const moreId = useId();
  const menuId = useId();
  const group = useRef<HTMLDivElement>(null);
  const mainButton = useRef<HTMLButtonElement>(null);
  const partButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  /** The menu of the kinds beside „Jetzt sichern" is open. */
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The run the stop button was pressed for. Until it is over the button stays locked, so a second press cannot stop the next one. */
  const [stopped, setStopped] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ request: Request; text: string; scope: StartScope } | null>(null);
  const idle = status.health === 'idle';
  const shown: Request = live === null ? 'start' : 'cancel';
  /** The target the run cleans up right now; a clean-up cannot be stopped. */
  const cleaningUp = live?.cleanUpTarget ?? null;
  const locked = busy || cleaningUp !== null || (live !== null && live.id === stopped);

  // A run has begun: the small button and its menu give way to the one button that stops it.
  useEffect(() => {
    if (live !== null) setMenu(false);
  }, [live]);

  function closeMenu(refocus: boolean): void {
    setMenu(false);
    if (refocus) partButton.current?.focus();
  }

  /** `scope`: what a start backs up, everything or one kind alone; a stop has none. */
  async function send(request: Request, scope: StartScope = { kind: 'all' }): Promise<void> {
    // The stop names the run shown, so a press that comes late never hits the one after it.
    const stopping = request === 'cancel' ? live : null;
    if (locked || (request === 'cancel' && stopping === null)) return;
    setFailure(null);
    setBusy(true);
    if (stopping !== null) setStopped(stopping.id);
    try {
      await (stopping === null ? startRun(scope) : cancelRun(stopping.id));
      void client.invalidateQueries({ queryKey: ['overview'] });
    } catch (caught) {
      const known = caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown');
      // Without a ticked target: whether one is set up says which of the two sentences is true.
      const text = known.code === 'no_target' && status.hasTargets
        ? t.overview.reasons.noTargetTicked
        : errorText(known.code, known.retryAfterSeconds);
      setFailure({ request, text, scope });
      if (request === 'cancel') setStopped(null);
      // The session has ended: loading it again brings the login page.
      if (known.code === 'not_logged_in') void refresh();
    } finally {
      setBusy(false);
    }
  }


  // While no run works and the server has begun: when the last backup was and when the next is due.
  const facts: ReactNode =
    live === null && !idle ? (
      <dl className="facts ov-status-facts">
        <div>
          <dt>{t.overview.lastBackup}</dt>
          <dd>{status.lastBackupAt === null ? t.overview.noBackupYet : formatClock(status.lastBackupAt, now)}</dd>
        </div>
        <div>
          <dt>{t.overview.nextBackup}</dt>
          <dd>{nextBackupText(status, now)}</dd>
        </div>
      </dl>
    ) : null;

  const offersButton = live !== null || props.canStart;

  // The line under the headline: why the state needs attention, or before the first backup what comes next.
  const line: ReactNode =
    live === null && props.line !== null ? (
      <p className={idle ? 'ov-reason ov-reason-idle' : 'ov-reason'}>{props.line}</p>
    ) : null;

  // The other errors and warnings behind the first one (design 4.2): a text button opens them in a list, closed at
  // first and not kept. Only where the line is the first reason itself; notes never stand here.
  const others: StatusReason[] =
    live === null && (status.health === 'error' || status.health === 'warning')
      ? status.reasons.filter((reason) => reason.level !== 'note').slice(1)
      : [];
  const more: ReactNode =
    others.length === 0 ? null : (
      <>
        <button type="button" className="sb-btn-text ov-more" aria-expanded={open} aria-controls={moreId} onClick={() => setOpen(!open)}>
          {open ? t.overview.reasons.less : t.overview.reasons.more(others.length)}
        </button>
        <ul id={moreId} className="ov-more-list" hidden={!open}>
          {others.map((reason) => (
            <li key={reason.key} className="ov-more-item">
              <StateIcon kind={reason.level === 'error' ? 'error' : 'warning'} className="ov-more-icon" />
              <span>{reasonText(reason, now)}</span>
            </li>
          ))}
        </ul>
      </>
    );

  // A first upload that was begun while no run works on it: how far it is (the strip tells it while it runs).
  const upload = status.firstUpload;
  let uploadNote: ReactNode = null;
  if (live === null && upload !== null) {
    const progress = formatProgress(upload.doneBytes, upload.totalBytes);
    const hint = upload.copy === true ? t.overview.reasons.copyHint : t.overview.reasons.uploadHint;
    uploadNote = (
      <p className="ov-reason">
        {hint(
          upload.itemName,
          upload.targetName,
          progress.done,
          progress.total,
          formatRemaining(upload.remainingSeconds),
          upload.uploadLimitMbit === null ? null : formatMbit(upload.uploadLimitMbit),
        )}
      </p>
    );
  }

  const shape: StateKind = live === null ? SHAPES[status.health] : 'run';
  // The shape of the state in a circle of its colour (T4.2); the headline beside it says the state in words. On the
  // right the facts and the button. The headline and the button stay the same elements whether a run works or not.
  return (
    <div className={`ov-status ov-status-${live === null ? status.health : 'running'}`}>
      <span className={`ov-status-mark ov-mark-${shape}`}>
        <StateIcon kind={shape} className="ov-status-icon" />
      </span>
      <div className="ov-status-row">
        <h2 className="ov-state" aria-live="polite">
          {live === null
            ? t.overview.health[status.health]
            : cleaningUp !== null
              ? t.overview.cleaningUp.title
              : live.checkTarget !== undefined
                ? t.overview.checkingTitle
                : live.restore !== undefined
                  ? t.restore.title
                  : t.overview.running.title}
        </h2>
        {line}
        {more}
        {uploadNote}
      </div>
      <div className="ov-status-side">
        {facts}
        {offersButton ? (
          // The main button backs up everything; the small one beside it opens the menu of the kinds (the owner's
          // wish of 21.12.2026). The main button stays the first child, so it is the same element when a run begins.
          <div className="ov-go-group" ref={group}>
            <button
              type="button"
              ref={mainButton}
              className={live === null ? 'sb-btn sb-btn-main sb-btn-big ov-go' : 'sb-btn sb-btn-quiet sb-btn-big ov-stop'}
              aria-disabled={locked ? true : undefined}
              aria-describedby={cleaningUp === null ? undefined : cleanUpId}
              onClick={() => void send(live === null ? 'start' : 'cancel')}
            >
              {live === null ? t.overview.backupNow : t.common.cancel}
            </button>
            {live === null ? (
              <button
                type="button"
                ref={partButton}
                className="sb-btn sb-btn-main sb-btn-big ov-go-more"
                aria-label={t.overview.backupPart.menu}
                aria-haspopup="menu"
                aria-expanded={menu}
                aria-controls={menu ? menuId : undefined}
                aria-disabled={locked ? true : undefined}
                onClick={() => {
                  if (!locked) setMenu(!menu);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowDown' || locked) return;
                  event.preventDefault();
                  setMenu(true);
                }}
              >
                <Icon name="chevron" size="s" />
              </button>
            ) : null}
            {live === null && menu ? (
              <PartMenu
                id={menuId}
                parts={props.parts}
                group={group}
                onClose={closeMenu}
                onPick={(area) => {
                  // The focus goes to the main button: it stays when the run begins, and then stops it.
                  setMenu(false);
                  mainButton.current?.focus();
                  void send('start', { kind: 'area', area });
                }}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {failure !== null && failure.request === shown && (
        // A box of what to do (design A6.12): the shape, the sentence, and the button that asks again.
        <div className="todo todo-error ov-status-failure" role="alert">
          <StateIcon kind="error" className="todo-icon" />
          <p className="todo-text">{failure.text}</p>
          <div className="todo-actions">
            <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void send(failure.request, failure.scope)}>
              {t.common.retry}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
