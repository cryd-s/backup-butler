import type {
  AreaKind,
  CheckPercent,
  EmailChannelView,
  EmergencyKeyPutBackResponse,
  EmergencyKeyResponse,
  GeneralSettings,
  HaChannelView,
  Overview,
  Schedule,
  TargetView,
} from '@api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  ackOtherWriter,
  ApiFailure,
  checkTargetNow,
  dropGoogleSignIn,
  dropSignIn,
  getDefaultSchedule,
  getGeneralSettings,
  getNotify,
  getOverview,
  getPublicKey,
  getTargets,
  patchTarget,
  pruneTarget,
  removeTarget,
  saveGeneralSettings,
  signInAgain,
  takeBackTarget,
} from '../api.ts';
import { AccessDialog } from '../components/AccessDialog.tsx';
import { ActionLink } from '../components/ActionLink.tsx';
import { DefaultScheduleDialog } from '../components/DefaultScheduleDialog.tsx';
import { Dialog } from '../components/Dialog.tsx';
import { EmergencyKeyView } from '../components/EmergencyKeyView.tsx';
import { EmergencyTargets } from '../components/EmergencyTargets.tsx';
import { Fold } from '../components/Fold.tsx';
import { FolderPath } from '../components/FolderPath.tsx';
import { LANG_NAMES, currentLang } from '../lang.ts';
import type { Lang } from '../lang.ts';
import { useGoogleClient } from '../components/GoogleAccess.tsx';
import { Icon } from '../components/Icon.tsx';
import { More } from '../components/More.tsx';
import { SpaceRing, spaceOf } from '../components/SpaceRing.tsx';
import { Timeline } from '../components/Timeline.tsx';
import { GoogleDriveTargetForm } from '../components/GoogleDriveTargetForm.tsx';
import { GoogleSignIn } from '../components/GoogleSignIn.tsx';
import { KeyPutBackForm } from '../components/KeyPutBackForm.tsx';
import { KeyRevealForm } from '../components/KeyRevealForm.tsx';
import { MicrosoftSignIn, oneDriveErrorText } from '../components/MicrosoftSignIn.tsx';
import { HomeAssistantPart } from '../components/HomeAssistantPart.tsx';
import { NotifyPart } from '../components/NotifyPart.tsx';
import { OneDriveTargetForm } from '../components/OneDriveTargetForm.tsx';
import { RemoteTargetForm } from '../components/RemoteTargetForm.tsx';
import { StateIcon } from '../components/StateIcon.tsx';
import type { StateKind } from '../components/StateIcon.tsx';
import { Switch } from '../components/Switch.tsx';
import { isHandledKind, KindChoice, kindForms, offeredKinds, TargetForm } from '../components/TargetForm.tsx';
import { TargetEntriesDialog, hasEntriesToOffer } from '../components/TargetEntriesDialog.tsx';
import { TargetWhenDialog } from '../components/TargetWhenDialog.tsx';
import { UploadLimitDialog } from '../components/UploadLimitDialog.tsx';
import { useLiveRun } from '../events.ts';
import { formatBytes, formatClock, formatDate, formatDayWord, formatMbit, formatRhythm, formatTimeOfDay } from '../format.ts';
import { useSession } from '../session.tsx';
import { errorText, googleDriveErrorText, t } from '../strings.ts';
// The field, the error and the main button of a form (auth.css) and the
// quiet and main buttons (setup-backup.css) are those of the reused parts.
import '../styles/auth.css';
import '../styles/setup-backup.css';
import '../styles/overview.css';
import '../styles/shell.css';
import '../styles/settings.css';

const failureOf = (caught: unknown) => (caught instanceof ApiFailure ? caught : new ApiFailure(0, 'unknown'));

/** The six bands of the page in their order (T5.2); each id is the anchor that opens it. */
const LANG_CHOICES: readonly Lang[] = ['de', 'en'];
const BANDS = ['ziele', 'zeitplan', 'benachrichtigungen', 'home-assistant', 'sicherheit', 'konto', 'hilfe'] as const;
type BandId = (typeof BANDS)[number];
const isBand = (id: string): id is BandId => (BANDS as readonly string[]).includes(id);

/** The anchor and the id of the card of a target. */
const cardId = (targetId: string): string => `ziel-${targetId}`;

/** The id of the table „Zeitplan je Art“, its anchor too. */
const TABLE_ID = 'zeitplan-je-art';

/** Where the browser keeps what is open (T5.3): only ids of bands and cards, never a name or a secret. */
export const SETTINGS_OPEN_KEY = 'ub.settings.open';

/** What he chose: everything open, or exactly these. */
type Remembered = { all: true } | { open: string[] };

/** What is kept, or null when nothing is kept or it cannot be read: then the defaults hold. */
function readRemembered(): Remembered | null {
  try {
    const raw = localStorage.getItem(SETTINGS_OPEN_KEY);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    if ('all' in value && value.all === true) return { all: true };
    if ('open' in value && Array.isArray(value.open) && value.open.every((id) => typeof id === 'string')) {
      return { open: value.open as string[] };
    }
  } catch {
    // Unreadable: the defaults hold.
  }
  return null;
}

function writeRemembered(value: Remembered): void {
  try {
    localStorage.setItem(SETTINGS_OPEN_KEY, JSON.stringify(value));
  } catch {
    // A browser that keeps nothing: what is open holds until the page is left.
  }
}

/**
 * Whether a target needs him (T5.2), and how badly: what its card shows as a box or a badge other than „erreichbar“.
 * An unreachable target, an expired or refused sign-in, damage and a take-over (its box is red) are errors; a missing
 * USB-Platte and another server that still writes are warnings.
 */
function problemOf(target: TargetView): 'error' | 'warning' | null {
  const level = levelOf(target);
  if (level === 'error' || target.takenOverAt !== null || target.check?.result === 'damaged') return 'error';
  if (level === 'warning' || target.otherWriter !== null) return 'warning';
  return null;
}

/** The worse of the levels, or null when there is none. */
function worstOf(levels: readonly ('error' | 'warning' | null)[]): 'error' | 'warning' | null {
  if (levels.includes('error')) return 'error';
  return levels.includes('warning') ? 'warning' : null;
}

/** What is open, what is kept, and how it changes (T5.3). */
interface OpenParts {
  isOpen(id: string): boolean;
  /** Opens or closes these and keeps the whole state that is shown then. */
  set(ids: readonly string[], open: boolean): void;
  /** Every band and every card is open. */
  allOpen: boolean;
  openAll(): void;
  closeAll(): void;
}

/**
 * What is open on the page. Without anything kept the defaults hold and are not written: „Ziele“ open, the rest closed;
 * a card open when it is the only one or has a problem when it is first seen (it does not snap shut while he reads it
 * when the problem goes). Each change writes the whole state shown, so ids of targets that are gone fall out.
 */
function useOpenParts(targets: readonly TargetView[] | undefined): OpenParts {
  const [remembered, setRemembered] = useState<Remembered | null>(readRemembered);
  const latest = useRef(remembered);
  latest.current = remembered;
  /** The default of each card, decided the first time it is seen. */
  const firstLook = useRef(new Map<string, boolean>());
  const cards = targets?.map((target) => cardId(target.id)) ?? [];

  function byDefault(id: string): boolean {
    if (isBand(id)) return id === 'ziele';
    const known = firstLook.current.get(id);
    if (known !== undefined) return known;
    const target = targets?.find((each) => cardId(each.id) === id);
    if (target === undefined || targets === undefined) return false;
    const open = targets.length === 1 || problemOf(target) !== null;
    firstLook.current.set(id, open);
    return open;
  }

  function isOpen(id: string): boolean {
    const kept = latest.current;
    if (kept === null) return byDefault(id);
    return 'all' in kept ? true : kept.open.includes(id);
  }

  function store(next: Remembered): void {
    latest.current = next;
    writeRemembered(next);
    setRemembered(next);
  }

  function set(ids: readonly string[], open: boolean): void {
    const shown = new Set([...BANDS, ...cards].filter(isOpen));
    // The targets are not loaded yet: the cards kept stay as they were.
    const kept = latest.current;
    if (targets === undefined && kept !== null && 'open' in kept) {
      for (const id of kept.open) if (!isBand(id)) shown.add(id);
    }
    for (const id of ids) {
      if (open) shown.add(id);
      else shown.delete(id);
    }
    store({ open: [...shown] });
  }

  return {
    isOpen,
    set,
    allOpen: [...BANDS, ...cards].every(isOpen),
    openAll: () => store({ all: true }),
    closeAll: () => store({ open: [] }),
  };
}

/** Scrolls to the block of an anchor, smoothly only when motion is welcome. */
function scrollToBlock(element: Element): void {
  const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // jsdom has no scrollIntoView.
  if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
}

/** The summary of a band or card, where the focus goes after an anchor. */
const summaryOf = (id: string): HTMLElement | null =>
  document.getElementById(id)?.querySelector<HTMLElement>(':scope > summary') ?? null;

/** The kinds a target can be made of (the words of „Ziel hinzufügen“), for the state addTarget. */
const isAddKind = (value: unknown): value is AddKind => typeof value === 'string' && Object.keys(t.settings.targets.addKinds).includes(value);

/** When the target was cleaned up last; while a run cleans it up, that it does. */
function prunedText(target: TargetView, pruning: boolean, now: Date): string {
  const texts = t.settings.targets;
  if (pruning) return texts.pruning;
  return target.lastPrunedAt === null ? texts.neverPruned : formatClock(target.lastPrunedAt, now);
}

/** The kinds of a target in the order of the window and of the card (Etappe 9). */
const KIND_ORDER = ['folders', 'docker', 'vms'] as const;

/** The rhythm in few words; for a schedule that cannot be read, that it cannot. */
function rhythmText(schedule: Schedule | null): string {
  return schedule === null ? t.settings.targets.scheduleUnreadable : formatRhythm(schedule);
}

/** The kinds that sign in in the browser and have „Neu anmelden" (as the server's SIGNIN_KINDS). */
const SIGN_IN_KINDS: ReadonlySet<TargetView['kind']> = new Set<TargetView['kind']>(['onedrive', 'gdrive']);
const isSignInKind = (kind: TargetView['kind']) => SIGN_IN_KINDS.has(kind);

/**
 * Whether a target speaks as one over the network (Prüf die Verbindung, never „Ist die Platte eingehängt?"): the kinds
 * over the internet and a NAS or PC in the home network (H11).
 */
const overNetwork = (target: TargetView): boolean => target.takesUploadLimit || target.kind === 'nas';

/** The badge of a target: a USB-Platte that is not there is yellow, never red (Ziele außerhalb, Teil 4). */
function reachableBadge(target: TargetView): { text: string; className: string; kind: StateKind } {
  const texts = t.settings.targets;
  if (target.reachable) return { text: texts.reachable, className: 'st-state st-state-ok', kind: 'ok' };
  if (target.kind === 'usb') return { text: texts.notPluggedIn, className: 'st-state st-state-warning', kind: 'warning' };
  return { text: texts.unreachable, className: 'st-state st-state-error', kind: 'error' };
}

/** How a target stands, for the order of the cards and the box „was zu tun ist": an expired or refused sign-in and an unreachable target are errors, a USB-Platte that is not there a warning. */
function levelOf(target: TargetView): 'error' | 'warning' | 'ok' {
  if (target.signin === 'expired' || target.signin === 'client_refused') return 'error';
  if (target.reachable) return 'ok';
  return target.kind === 'usb' ? 'warning' : 'error';
}

/**
 * Targets with an error first, then those with a warning, then the rest; each group in the order of the server (a sort
 * of what is shown only). A damaged check and a taken-over target stand with the errors; the badge and the box of the
 * card stay as `levelOf` has them.
 */
function inShownOrder(targets: TargetView[]): TargetView[] {
  const rank = { error: 0, warning: 1, ok: 2 } as const;
  const rankOf = (target: TargetView): number =>
    target.takenOverAt !== null || target.check?.result === 'damaged' ? rank.error : rank[levelOf(target)];
  return targets
    .map((target, index) => ({ target, index }))
    .sort((a, b) => rankOf(a.target) - rankOf(b.target) || a.index - b.index)
    .map((entry) => entry.target);
}

/** What the box of a target with an error says: the sentence the app already has for that state. */
function troubleText(target: TargetView): string {
  if (target.signin === 'expired') {
    return target.kind === 'gdrive' ? t.overview.reasons.signinExpiredGoogle(target.name) : t.overview.reasons.signinExpired(target.name);
  }
  if (target.signin === 'client_refused') return errorText('gdrive_client_refused');
  if (overNetwork(target)) return connectionText(target, target.kind);
  return t.log.steps.target_unreachable;
}

/** The space of a target: S3 is billed by its use and has no free space to tell. */
function spaceText(target: TargetView, used: string): string {
  const texts = t.settings.targets;
  if (target.kind === 's3') return texts.spaceByUse(used);
  return target.freeBytes === null ? texts.spaceFreeUnknown(used) : texts.space(used, formatBytes(target.freeBytes));
}

/**
 * What „Verbindung testen" says of a target in Google Drive: always in words of Google (G22). An expired sign-in and a
 * refused access each say what to do; a refused access is never „abgelaufen" and never reachable (G11).
 */
function googleDriveConnectionText(target: TargetView | undefined): string {
  if (target?.signin === 'expired') return t.settings.targets.testSigninExpiredGoogle;
  if (target?.signin === 'client_refused') return t.settings.targets.testClientRefused;
  if (target === undefined || !target.reachable) return t.googleDrive.notConnected;
  if (target.totalBytes === null || target.freeBytes === null) return t.googleDrive.connectedNoSpace;
  return t.remoteForm.connected(formatBytes(target.totalBytes), formatBytes(target.freeBytes));
}

/**
 * What „Verbindung testen" says of a target, in words; `kind` is the row's, for a target that is gone. A sign-in that
 * has expired says what to do; a target in OneDrive speaks of OneDrive, never of a server (F8); one in Google Drive of
 * Google (googleDriveConnectionText).
 */
function connectionText(target: TargetView | undefined, kind: TargetView['kind']): string {
  const texts = t.remoteForm;
  if ((target?.kind ?? kind) === 'gdrive') return googleDriveConnectionText(target);
  if (target?.signin === 'expired') return t.settings.targets.testSigninExpired;
  const oneDrive = (target?.kind ?? kind) === 'onedrive';
  if (target === undefined || !target.reachable) return oneDrive ? t.oneDrive.notConnected : texts.notConnected;
  if (target.totalBytes === null || target.freeBytes === null) return oneDrive ? t.oneDrive.connectedNoSpace : texts.connectedNoSpace;
  return texts.connected(formatBytes(target.totalBytes), formatBytes(target.freeBytes));
}

/**
 * What a sentence of „Verbindung testen" of a target with a sign-in speaks of: whether it is reachable, its sign-in and
 * whether a space figure is known; it stands only while the row still shows that (after „Neu anmelden" a sentence
 * about the expired sign-in is no longer true). A target without a sign-in keeps its sentence until the next test, as
 * it always did: the same key for every state.
 */
function shownState(target: TargetView | undefined): string {
  if (target === undefined || target.signin === undefined) return '';
  return [target.reachable, target.signin, target.freeBytes !== null && target.totalBytes !== null].join('|');
}

/** No control has the focus: it is on the page, on <main> where a dialog sends it when its opener is gone, or on an element that has left the page. */
function focusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active.tagName === 'MAIN' || !active.isConnected;
}

/** One line of a target: its words, and where there is one, the button that changes what they say. */
function Line(props: { children: ReactNode; onChange?(): void; /** The button is there, yet does nothing for now. */ locked?: boolean }) {
  const textId = useId();
  return (
    <div className="st-line">
      <span className="st-line-text" id={textId}>
        {props.children}
      </span>
      {props.onChange !== undefined && (
        <button
          type="button"
          className="sb-btn sb-btn-text st-change"
          aria-describedby={textId}
          aria-disabled={props.locked === true ? true : undefined}
          onClick={props.locked === true ? undefined : props.onChange}
        >
          {t.settings.targets.change}
        </button>
      )}
    </div>
  );
}

/** The samples „Stichprobe" offers, in percent (limits.ts CHECK_PERCENTS). */
const CHECK_PERCENT_CHOICES: readonly CheckPercent[] = [1, 2, 5, 10, 20];

/**
 * The boxes of a card that are about what happened to the target: another server took it over (with „Hier weiter
 * sichern" and „Ziel hier entfernen"), the target is taking itself back, another server still writes (with „Der alte
 * Server ist aus"), the last check found damage. Each stands apart from the lines and says what is true now.
 */
function CareBoxes(props: {
  target: TargetView;
  now: Date;
  /** The only target there is: the damage text then asks for a second one. */
  onlyTarget: boolean;
  onChanged(): void;
  onTakeBack(): void;
  onRemove(): void;
}) {
  const { target, now } = props;
  const texts = t.settings.targets;
  const { refresh } = useSession();
  const removeNoteId = useId();
  const [acking, setAcking] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);
  const sending = useRef(false);

  async function ack(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setAckError(null);
    setAcking(true);
    try {
      await ackOtherWriter(target.id);
      props.onChanged();
    } catch (caught) {
      const failure = failureOf(caught);
      setAckError(errorText(failure.code, failure.retryAfterSeconds));
      // Nothing left to confirm: the card is asked for again, and the box goes.
      if (failure.code === 'nothing_to_ack') props.onChanged();
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      sending.current = false;
      setAcking(false);
    }
  }

  const check = target.check;
  const boxes: ReactNode[] = [];
  if (target.takenOverAt !== null) {
    boxes.push(
      <div key="taken" className="todo todo-error st-todo st-care">
        <StateIcon kind="error" className="todo-icon" />
        <p className="todo-text">
          {texts.takenOver.line(formatDate(target.takenOverAt), formatTimeOfDay(target.takenOverAt))}
        </p>
        <div className="todo-actions">
          <button type="button" className="sb-btn sb-btn-main" onClick={props.onTakeBack}>
            {texts.takeBack.button}
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-quiet"
            aria-disabled={target.inUse ? true : undefined}
            aria-describedby={target.inUse ? removeNoteId : undefined}
            onClick={target.inUse ? undefined : props.onRemove}
          >
            {texts.takenOver.remove}
          </button>
        </div>
        {target.inUse && (
          <p className="st-care-error" id={removeNoteId}>
            {texts.takenOver.removeBlocked(target.usedBy.join(', '))}
          </p>
        )}
      </div>,
    );
  } else if (target.takeBackPending) {
    boxes.push(
      <p key="pending" className="st-note st-care-pending" role="status">
        {texts.takeBack.pending}
      </p>,
    );
  }
  if (target.otherWriter !== null) {
    boxes.push(
      <div key="writer" className="todo todo-warning st-todo st-care">
        <StateIcon kind="warning" className="todo-icon" />
        <p className="todo-text">
          {texts.otherWriterLine(formatDayWord(target.otherWriter.at, now), formatTimeOfDay(target.otherWriter.at))}
        </p>
        <div className="todo-actions">
          <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={acking ? true : undefined} onClick={() => void ack()}>
            {texts.otherWriterAck}
          </button>
        </div>
        {ackError !== null && (
          <p className="auth-error st-care-error" role="alert">
            {ackError}
          </p>
        )}
      </div>,
    );
  }
  if (check !== null && check.result === 'damaged') {
    // The day of the finding: when the round ended in damage.
    const day = formatDate(check.resultAt ?? check.lastCompleteAt ?? target.createdAt);
    boxes.push(
      <div key="damaged" className="todo todo-error st-todo st-care">
        <StateIcon kind="error" className="todo-icon" />
        <div className="st-care-text">
          <p className="st-care-title">{texts.check.damaged.title(target.name)}</p>
          {texts.check.damaged.body(target.name, day, props.onlyTarget).map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </div>
      </div>,
    );
  }
  return boxes.length === 0 ? null : <>{boxes}</>;
}

/** The line of the last check of a target, in the words of Design 4.7; nothing for a damaged target (its box speaks). */
function checkLine(target: TargetView, now: Date): string | null {
  const check = target.check;
  if (check === null || check.result === 'damaged') return null;
  const texts = t.settings.targets.check;
  if (check.open !== null) return texts.lineOpen(formatDate(check.open.startedAt), check.open.partsDone, check.open.parts);
  if (check.lastCompleteAt === null) {
    // A date that is already past is not promised: the check is due, and the next fitting backup or a click brings it.
    return Date.parse(check.dueAt) < now.getTime() ? texts.lineNeverDue : texts.lineNever(formatDate(check.dueAt));
  }
  return texts.lineOk(check.percent, formatDate(check.lastCompleteAt));
}

/** „Stichprobe": the share of the stored data a check reads, saved at once; over the internet what it downloads. */
function PercentField(props: { target: TargetView; check: NonNullable<TargetView['check']>; onSaved(percent: CheckPercent): void }) {
  const { target, check } = props;
  const texts = t.settings.targets.check;
  const { refresh } = useSession();
  const selectId = useId();
  const hintId = useId();
  const errorId = useId();
  /** The value asked for while it is sent. */
  const [sending, setSending] = useState<CheckPercent | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function change(next: CheckPercent): Promise<void> {
    if (sending !== null || next === check.percent) return;
    setError(null);
    setSending(next);
    try {
      await patchTarget(target.id, { checkPercent: next });
      props.onSaved(next);
    } catch (caught) {
      const failure = failureOf(caught);
      setError(errorText(failure.code, failure.retryAfterSeconds));
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setSending(null);
    }
  }

  return (
    <div className="st-percent">
      <label className="st-percent-label" htmlFor={selectId}>
        {texts.percent}
      </label>
      <select
        id={selectId}
        className="st-percent-select"
        value={sending ?? check.percent}
        disabled={sending !== null}
        aria-describedby={error === null ? hintId : `${errorId} ${hintId}`}
        aria-invalid={error === null ? undefined : true}
        onChange={(event) => void change(Number(event.target.value) as CheckPercent)}
      >
        {CHECK_PERCENT_CHOICES.map((percent) => (
          <option key={percent} value={percent}>
            {`${percent} %`}
          </option>
        ))}
      </select>
      <p className="st-percent-hint st-muted" id={hintId}>
        {texts.percentHint}
      </p>
      {check.downloadEstimateBytes !== null && <p className="st-percent-hint st-muted">{texts.download(formatBytes(check.downloadEstimateBytes))}</p>}
      {error !== null && (
        <p className="auth-error st-care-error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The kinds whose access „Zugang ändern" changes (Design 2.2): user and password, or the access key of S3. */
function hasAccess(kind: TargetView['kind']): boolean {
  return kind === 'storagebox' || kind === 'sftp' || kind === 'nas' || kind === 's3';
}

function TargetRow(props: {
  target: TargetView;
  pruning: boolean;
  /** A run checks this target right now. */
  checking: boolean;
  /** He has no other target than this one. */
  onlyTarget: boolean;
  /** Something about the card changed on the server: the list and the overview are asked again. */
  onChanged(): void;
  /** The sample was saved: the card shows it at once. */
  onPercentSaved(percent: CheckPercent): void;
  onTakeBack(): void;
  now: Date;
  /** Asks the targets again (the shared check) and answers the one of this row. */
  onTest(): Promise<TargetView | undefined>;
  onWhen(): void;
  /** The overall schedule is not loaded yet: „Wann und wie lange" cannot open. */
  whenLocked: boolean;
  onLimit(): void;
  onPrune(): void;
  onRemove(): void;
  onPublicKey(): void;
  /** „Neu anmelden" of a target with a sign-in (OneDrive, Google Drive). */
  onReSignIn(): void;
  /** „Zugang ändern" of a Storage Box, an SFTP server, a NAS or an S3 store (Etappe 8). */
  onAccess(): void;
  /** „ändern" beside „Genutzt von: …": what goes to this target (Etappe 9, „Was soll nach <Ziel>?"). */
  onEntries(): void;
  /** The card is open (T5.3). */
  open: boolean;
  onToggle(open: boolean): void;
  /** Opens the card (and its band) before the focus goes to its heading. */
  onReveal(): void;
}) {
  const { target } = props;
  const texts = t.settings.targets;
  const noteId = useId();
  const { refresh } = useSession();
  const [testing, setTesting] = useState(false);
  /** The sentence of the last test and the state of the row it speaks of (shownState). */
  const [tested, setTested] = useState<{ text: string; of: string } | null>(null);
  /** „Jetzt prüfen" is sent, and what came of it when it failed (it stands below the card). */
  const [startingCheck, setStartingCheck] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const checkSending = useRef(false);
  const overInternet = target.takesUploadLimit;
  const expired = target.signin === 'expired';
  /** Only Google Drive: Google refuses the app's own access; neither reachable nor expired (G11). */
  const clientRefused = target.signin === 'client_refused';

  async function test(): Promise<void> {
    if (testing) return;
    setTested(null);
    setTesting(true);
    try {
      const found = await props.onTest();
      setTested({ text: connectionText(found, target.kind), of: shownState(found) });
    } catch (caught) {
      const failure = failureOf(caught);
      const text =
        target.kind === 'onedrive' ? oneDriveErrorText(failure)
        : target.kind === 'gdrive' ? googleDriveErrorText(failure)
        : errorText(failure.code, failure.retryAfterSeconds);
      setTested({ text, of: shownState(target) });
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setTesting(false);
    }
  }

  async function checkNow(): Promise<void> {
    if (checkSending.current || props.checking) return;
    checkSending.current = true;
    setCheckError(null);
    setStartingCheck(true);
    try {
      await checkTargetNow(target.id);
      props.onChanged();
    } catch (caught) {
      const failure = failureOf(caught);
      setCheckError(errorText(failure.code, failure.retryAfterSeconds));
      // The card says what the server knows now (a take-over, say).
      if (failure.code === 'target_taken_over') props.onChanged();
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      checkSending.current = false;
      setStartingCheck(false);
    }
  }

  const checkText = checkLine(target, props.now);
  const rhythm =
    target.schedule === null
      ? texts.followsOverall(rhythmText(target.effectiveSchedule))
      : texts.own(rhythmText(target.schedule));
  const usedText = target.usedBytes === null ? texts.unknown : formatBytes(target.usedBytes);
  const level = levelOf(target);
  const badge = reachableBadge(target);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const wasError = useRef(level === 'error');
  // The card leaves the level „error": its box of what to do goes, with the button that had the focus, and the card
  // moves down. The focus then goes to the card's heading (design A7: the sort keeps the focus), not to the page.
  useEffect(() => {
    const was = wasError.current;
    wasError.current = level === 'error';
    if (was && level !== 'error' && focusLost()) {
      // A closed card opens first (T5.4).
      props.onReveal();
      headingRef.current?.focus();
    }
  }, [level]);
  /** In the box of a target with an error the button that helps: signing in again, else testing the connection. */
  const helpsReSignIn = level === 'error' && expired && isSignInKind(target.kind);
  const helpsTest = level === 'error' && !expired && !clientRefused && overInternet;

  const facts = { kind: target.kind, usedBytes: target.usedBytes, freeBytes: target.freeBytes, totalBytes: target.totalBytes };
  // The badge as the card always had it; in the summary now, after the kind of the target (T5.4).
  const shownBadge = expired ? (
    <span className="st-state st-state-error">
      <StateIcon kind="error" className="st-state-icon" />
      {texts.signinExpired}
    </span>
  ) : clientRefused ? (
    <span className="st-state st-state-error">
      <StateIcon kind="error" className="st-state-icon" />
      {texts.clientRefused}
    </span>
  ) : (
    <span className={badge.className}>
      <StateIcon kind={badge.kind} className="st-state-icon" />
      {badge.text}
    </span>
  );

  return (
    <li className={level === 'error' ? 'st-target st-target-error' : 'st-target'} data-target-id={target.id}>
      <Fold
        id={cardId(target.id)}
        variant="card"
        level={3}
        title={target.name}
        heading={{ className: 'st-name', ref: headingRef, tabIndex: -1 }}
        aside={<SpaceRing facts={facts} size={28} />}
        line={
          <>
            <span className="st-card-kind">
              {texts.addKinds[target.kind]}
              {' · '}
              {shownBadge}
              {/* Etappe 13 (A4): the state is the last check's; a new one is out, and the list follows it. */}
              {target.checking && (
                <>
                  {' · '}
                  <span className="st-muted">{texts.checkingAgain}</span>
                </>
              )}
            </span>
            <span className="st-card-space">{spaceOf(facts).text}</span>
          </>
        }
        attention={problemOf(target)}
        open={props.open}
        onToggle={props.onToggle}
      >
        <div className="st-place">
          <FolderPath path={target.place} />
        </div>
        {level === 'error' && (
          <div className="todo todo-error st-todo">
            <StateIcon kind="error" className="todo-icon" />
            <p className="todo-text">{troubleText(target)}</p>
            {(helpsReSignIn || helpsTest) && (
              <div className="todo-actions">
                {helpsReSignIn ? (
                  <button type="button" className="sb-btn sb-btn-main" onClick={props.onReSignIn}>
                    {texts.reSignIn}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="sb-btn sb-btn-main"
                    aria-disabled={testing ? true : undefined}
                    onClick={() => void test()}
                  >
                    {t.remoteForm.test}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <CareBoxes
          target={target}
          now={props.now}
          onlyTarget={props.onlyTarget}
          onChanged={props.onChanged}
          onTakeBack={props.onTakeBack}
          onRemove={props.onRemove}
        />
        <div className="st-details">
          <Line onChange={props.onWhen} locked={props.whenLocked}>
            {rhythm}
          </Line>
          {KIND_ORDER.map((kind) => {
            const own = target.kinds[kind];
            if (own.schedule === null && own.retention === null) return null;
            const retention = own.effectiveRetention;
            return (
              <Line key={kind} onChange={props.onWhen} locked={props.whenLocked}>
                {texts.kindLine(
                  t.overview.areas[kind],
                  own.schedule === null ? null : rhythmText(own.effectiveSchedule),
                  own.retention === null ? null : texts.keeps(retention.daily, retention.weekly, retention.monthly),
                )}
              </Line>
            );
          })}
          {overInternet && (
            <Line onChange={props.onLimit}>
              {target.uploadLimitMbit === null ? texts.noUploadLimit : texts.uploadLimit(formatMbit(target.uploadLimitMbit))}
            </Line>
          )}
          <Line>{texts.keeps(target.retention.daily, target.retention.weekly, target.retention.monthly)}</Line>
          {target.ownRetentionItems.length > 0 && <Line>{texts.ownNumbersHas(target.ownRetentionItems.join(', '))}</Line>}
          <Line>{spaceText(target, usedText)}</Line>
          <Line onChange={props.onEntries}>{target.usedBy.length > 0 ? texts.usedBy(target.usedBy.join(', ')) : texts.usedByNone}</Line>
          {target.olderStatesOf.length > 0 && <Line>{texts.olderStatesOf(target.olderStatesOf.join(', '))}</Line>}
          {(target.copyFit ?? []).map((entry) => (
            <Line key={entry.sourceName}>
              {entry.fits === true
                ? t.copy.fits.yes(entry.sourceName)
                : entry.fits === false
                  ? t.copy.fits.no(entry.sourceName)
                  : t.copy.fits.unknown(entry.sourceName)}
            </Line>
          ))}
          <Line>{texts.prunedLine(prunedText(target, props.pruning, props.now))}</Line>
          <Line>
            {target.appSettingsSavedAt === null ? texts.appSettingsNever : texts.appSettingsLine(formatClock(target.appSettingsSavedAt, props.now))}
          </Line>
          {checkText !== null && <Line>{checkText}</Line>}
          {target.check !== null && <PercentField target={target} check={target.check} onSaved={props.onPercentSaved} />}
          <div className="st-actions">
            {target.takenOverAt === null && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onPrune}>
                {texts.prune}
              </button>
            )}
            {target.check !== null && target.takenOverAt === null && (
              <button
                type="button"
                className="sb-btn sb-btn-quiet"
                aria-disabled={startingCheck || props.checking ? true : undefined}
                onClick={() => void checkNow()}
              >
                {texts.check.now}
              </button>
            )}
            {/* „wird verwendet" stands under the button it explains. */}
            <div className="st-remove">
              {/* Not disabled while its dialog is open, or focus could not come back to it. */}
              <button
                type="button"
                className="sb-btn sb-btn-text"
                disabled={target.inUse}
                aria-describedby={target.inUse ? noteId : undefined}
                onClick={props.onRemove}
              >
                {texts.remove}
              </button>
              {target.inUse && (
                <span className="st-in-use" id={noteId}>
                  {texts.inUse}
                </span>
              )}
            </div>
            {target.kind === 'sftp' && target.auth === 'key' && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onPublicKey}>
                {texts.showPublicKey}
              </button>
            )}
            {overInternet && !helpsTest && (
              <button
                type="button"
                className="sb-btn sb-btn-quiet"
                aria-disabled={testing ? true : undefined}
                onClick={() => void test()}
              >
                {t.remoteForm.test}
              </button>
            )}
            {/* Etappe 8 (Design 2.7): beside „Verbindung testen", also at a target another server took over. */}
            {hasAccess(target.kind) && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onAccess}>
                {texts.access.button}
              </button>
            )}
            {isSignInKind(target.kind) && !helpsReSignIn && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onReSignIn}>
                {texts.reSignIn}
              </button>
            )}
          </div>
          {overInternet && (
            // Always there, so a screen reader announces the result when it appears. A sentence about a state the row
            // no longer shows (after „Neu anmelden", say) is not true any more and goes.
            <p className="st-test" role="status">
              {testing ? texts.testing : tested !== null && tested.of === shownState(target) ? tested.text : null}
            </p>
          )}
          {checkError !== null && (
            <p className="auth-error st-care-error" role="alert">
              {checkError}
            </p>
          )}
        </div>
      </Fold>
    </li>
  );
}

function TargetList(props: {
  targets: TargetView[];
  /** The target a run cleans up right now, or null. */
  pruningId: string | null;
  /** The target a run checks right now, or null. */
  checkingId: string | null;
  onChanged(): void;
  onPercentSaved(id: string, percent: CheckPercent): void;
  onTakeBack(target: TargetView): void;
  onTest(id: string): Promise<TargetView | undefined>;
  onWhen(target: TargetView): void;
  whenLocked: boolean;
  onLimit(target: TargetView): void;
  onPrune(target: TargetView): void;
  onRemove(target: TargetView): void;
  onPublicKey(target: TargetView): void;
  onReSignIn(target: TargetView): void;
  onAccess(target: TargetView): void;
  onEntries(target: TargetView): void;
  parts: OpenParts;
}) {
  const now = new Date();
  const { parts } = props;
  return (
    <ul className="st-list st-cards">
      {inShownOrder(props.targets).map((target) => (
        <TargetRow
          key={target.id}
          target={target}
          open={parts.isOpen(cardId(target.id))}
          onToggle={(open) => parts.set([cardId(target.id)], open)}
          onReveal={() => {
            if (!parts.isOpen('ziele') || !parts.isOpen(cardId(target.id))) parts.set(['ziele', cardId(target.id)], true);
          }}
          pruning={target.id === props.pruningId}
          checking={target.id === props.checkingId}
          onlyTarget={props.targets.length === 1}
          onChanged={props.onChanged}
          onPercentSaved={(percent) => props.onPercentSaved(target.id, percent)}
          onTakeBack={() => props.onTakeBack(target)}
          now={now}
          onTest={() => props.onTest(target.id)}
          onWhen={() => props.onWhen(target)}
          whenLocked={props.whenLocked}
          onLimit={() => props.onLimit(target)}
          onPrune={() => props.onPrune(target)}
          onRemove={() => props.onRemove(target)}
          onPublicKey={() => props.onPublicKey(target)}
          onReSignIn={() => props.onReSignIn(target)}
          onAccess={() => props.onAccess(target)}
          onEntries={() => props.onEntries(target)}
        />
      ))}
    </ul>
  );
}

/**
 * The question before removing a target. While the request runs its
 * „Entfernen" is locked; a failure stands in the dialog, which stays open.
 * A target the server no longer knows counts as removed. When it has come
 * into use meanwhile, `onOutdated` brings the list behind up to date.
 * Mounted only while open, so each question starts afresh.
 */
function RemoveDialog(props: { target: TargetView; onClose(): void; onRemoved(): void; onOutdated(): void }) {
  const texts = t.settings.targets;
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const removeRef = useRef<HTMLButtonElement>(null);

  // After a failure the button is usable again; focus goes back to it, as locking it may have taken focus away.
  useEffect(() => {
    if (error !== null) removeRef.current?.focus();
  }, [error]);

  async function remove(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await removeTarget(props.target.id);
    } catch (caught) {
      const failure = failureOf(caught);
      // Gone already (another tab, a second click): what was asked for is done.
      if (failure.code === 'not_found') {
        props.onRemoved();
        return;
      }
      setError(errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
      // The row behind then says „wird verwendet".
      if (failure.code === 'target_in_use') props.onOutdated();
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      return;
    }
    props.onRemoved();
  }

  return (
    <Dialog
      title={texts.removeTitle(props.target.name)}
      open
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" onClick={props.onClose}>
            {t.common.cancel}
          </button>
          <button
            ref={removeRef}
            type="button"
            className="sb-btn sb-btn-main"
            disabled={busy}
            onClick={() => void remove()}
          >
            {texts.remove}
          </button>
        </>
      }
    >
      <p className="st-dialog-text">{texts.removeText}</p>
      {props.target.olderStatesOf.length > 0 && (
        <p className="st-dialog-text st-dialog-gap">{texts.removeOlderStates(props.target.olderStatesOf.join(', '))}</p>
      )}
      {error !== null && (
        <p className="auth-error st-dialog-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/** How long „Trotzdem aufräumen" stays locked once it appears, so that the warning above it is read first. */
const ANYWAY_DELAY_MS = 1000;

/** The keys that press a button. */
const PRESS_KEYS = new Set(['Enter', ' ']);

/**
 * Why cleaning up did not start, in the dialog's own words: the texts of
 * errorCodeTexts for an unreachable target speak of a folder not removed. A
 * target over the internet is told to check the connection, not a disk.
 */
function pruneFailureText(failure: ApiFailure, target: TargetView): string {
  const texts = t.settings.targets;
  const remote = overNetwork(target);
  switch (failure.code) {
    case 'target_unreachable':
      return remote ? texts.pruneUnreachableRemote : texts.pruneUnreachable;
    case 'target_timed_out':
      return remote ? texts.pruneTimedOutRemote : texts.pruneTimedOut;
    case 'clean_up_held':
      return texts.pruneHeld;
    case 'states_missing':
      return texts.pruneMissing;
    case 'prune_deferred':
      // Not errorCodeTexts.prune_deferred: it does not name the target.
      return texts.pruneDeferred(target.name);
    default:
      return errorText(failure.code, failure.retryAfterSeconds);
  }
}

/**
 * The question before cleaning up a target now. While the request runs its
 * „Jetzt aufräumen" is locked, yet keeps the focus, and a line says that the
 * clean-up starts; the dialog does not close then, as the clean-up starts
 * whatever. A failure stands in the dialog, which stays open. When states
 * are missing at the target, the button becomes „Trotzdem aufräumen", which
 * asks once more with the owner's confirmation; it is locked for
 * ANYWAY_DELAY_MS after it appears. A key that went down while the button was
 * locked, or that pressed it, presses it again only once it came up. A
 * target the server no longer knows closes it (`onGone`). Mounted only while
 * open, so each question starts afresh.
 */
function PruneDialog(props: { target: TargetView; onClose(): void; onStarted(): void; onGone(): void }) {
  const texts = t.settings.targets;
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The server found states missing: the next press confirms that they are gone for good. */
  const [missing, setMissing] = useState(false);
  /** „Trotzdem aufräumen" has just appeared and is locked. */
  const [waiting, setWaiting] = useState(false);
  /** A request is out; set at once, so that no second press sends, however close behind. */
  const sending = useRef(false);
  /** The press keys that are down on the button and press it no more until they come up. */
  const heldKeys = useRef(new Set<string>());
  /** Space went down while the button could be pressed: it presses it when it comes up, as on any button. */
  const spaceArmed = useRef(false);
  const locked = busy || waiting;

  // Ends with the dialog: a lock that outlives it changes nothing.
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setWaiting(false), ANYWAY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [waiting]);

  // A key that comes up anywhere, also away from the button, is up.
  useEffect(() => {
    const keys = heldKeys.current;
    const onKeyUp = (event: KeyboardEvent) => {
      keys.delete(event.key);
    };
    window.addEventListener('keyup', onKeyUp);
    return () => window.removeEventListener('keyup', onKeyUp);
  }, []);

  async function prune(): Promise<void> {
    if (sending.current || locked) return;
    sending.current = true;
    // A Space that went down before this press must not press again when it comes up.
    spaceArmed.current = false;
    setError(null);
    setBusy(true);
    try {
      await (missing ? pruneTarget(props.target.id, { acceptMissing: true }) : pruneTarget(props.target.id));
    } catch (caught) {
      sending.current = false;
      const failure = failureOf(caught);
      // Removed meanwhile (another tab): nothing to clean up; the list behind is brought up to date.
      if (failure.code === 'not_found') {
        props.onGone();
        return;
      }
      if (failure.code === 'states_missing' && !missing) {
        setMissing(true);
        setWaiting(true);
        // The lock begins: a key that is down now sends nothing, also once the lock has ended.
        spaceArmed.current = false;
      }
      setError(pruneFailureText(failure, props.target));
      setBusy(false);
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      return;
    }
    props.onStarted();
  }

  /** Enter presses when it goes down, Space when it comes up; the browser's own press is held back. */
  function onKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (!PRESS_KEYS.has(event.key)) return;
    event.preventDefault();
    if (event.repeat || heldKeys.current.has(event.key)) return;
    heldKeys.current.add(event.key);
    if (event.key === ' ') spaceArmed.current = !locked;
    else void prune();
  }

  function onKeyUp(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (event.key !== ' ') return;
    event.preventDefault();
    const armed = spaceArmed.current;
    spaceArmed.current = false;
    if (armed) void prune();
  }

  return (
    <Dialog
      title={texts.pruneTitle(props.target.name)}
      open
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {t.common.cancel}
          </button>
          {/* Locked while it sends and while „Trotzdem aufräumen" is new, yet focusable, so focus stays on it. */}
          <button
            type="button"
            className="sb-btn sb-btn-main"
            aria-disabled={locked ? true : undefined}
            onClick={() => void prune()}
            onKeyDown={onKeyDown}
            onKeyUp={onKeyUp}
          >
            {missing ? texts.pruneAnyway : texts.pruneSubmit}
          </button>
        </>
      }
    >
      <p className="st-dialog-text">{texts.pruneText(props.target.takesUploadLimit)}</p>
      {/* Always there, so a screen reader announces the text when it appears. */}
      <p className="st-dialog-text st-muted st-dialog-status" role="status">
        {busy ? texts.pruneStarting : null}
      </p>
      {error !== null && (
        <p className="auth-error st-dialog-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/**
 * The emergency key, shown again for the account password (KeyRevealForm),
 * with where the targets are (never a password). The answer lives only in
 * this component's state, which goes when the dialog closes (it is mounted
 * only while open). Neither the key nor the password reaches storage, the
 * address, the query cache or a log.
 * Etappe 8 (Design 4.3, P2): after emergency_key_missing the form offers „Schlüssel vom Ausdruck zurücklegen", and the
 * dialog shows KeyPutBackForm in its place; its answer shows the key as always, with putBackDone above it.
 */
function KeyDialog(props: { onClose(): void }) {
  const [answer, setAnswer] = useState<EmergencyKeyResponse | EmergencyKeyPutBackResponse | null>(null);
  const [puttingBack, setPuttingBack] = useState(false);
  const keyRef = useRef<HTMLDivElement>(null);
  const putBackRef = useRef<HTMLDivElement>(null);

  // The field and button give way to the key: focus goes to it, so it stays in the dialog and the key is read out.
  useEffect(() => {
    if (answer !== null) keyRef.current?.focus();
  }, [answer]);

  // The button that opened the put-back is gone with its form: the focus stays in the dialog, unless the form took it.
  useEffect(() => {
    const place = putBackRef.current;
    if (puttingBack && place !== null && !place.contains(document.activeElement)) place.focus();
  }, [puttingBack]);

  const putBack = answer !== null && 'putBack' in answer ? answer.putBack : null;
  return (
    <Dialog title={t.settings.key.dialogTitle} open onClose={props.onClose}>
      <p className="auth-intro">{t.emergencyKey.purpose}</p>
      {/* A field follows: the gap of the other dialogs between a paragraph and a field (auth-intro). */}
      <p className="auth-intro">{t.settings.key.appSettingsShared}</p>
      {answer === null ? (
        puttingBack ? (
          <div ref={putBackRef} tabIndex={-1}>
            <KeyPutBackForm onKey={setAnswer} />
          </div>
        ) : (
          <KeyRevealForm onKey={setAnswer} onMissing={() => setPuttingBack(true)} />
        )
      ) : (
        <>
          <div ref={keyRef} className="st-key" tabIndex={-1}>
            {putBack !== null && (
              <p className="st-dialog-text st-dialog-gap">{t.settings.key.putBack.putBackDone(putBack.proven, putBack.unreachable)}</p>
            )}
            <EmergencyKeyView emergencyKey={answer.emergencyKey} />
            <p className="st-dialog-text st-muted st-dialog-gap">{t.settings.key.printSecondSheet}</p>
          </div>
          <EmergencyTargets targets={answer.targets ?? []} emergencyFile={answer.emergencyFile} emergencyFileUnavailable={answer.emergencyFileUnavailable} />
        </>
      )}
    </Dialog>
  );
}

/**
 * The question before „Hier weiter sichern": which server writes into the target is decided here, so the app asks
 * once and says what follows. A failure stands in the dialog, which stays open, and the card stays as it was; after a
 * yes the card shows that the app backs up here again from the next backup (`onDone`). Mounted only while open.
 */
function TakeBackDialog(props: { target: TargetView; takenOverAt: string; onClose(): void; onDone(): void; onOutdated(): void }) {
  const texts = t.settings.targets.takeBack;
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  async function takeBack(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    setBusy(true);
    try {
      await takeBackTarget(props.target.id);
    } catch (caught) {
      sending.current = false;
      const failure = failureOf(caught);
      setError(errorText(failure.code, failure.retryAfterSeconds));
      setBusy(false);
      // Not taken over after all (another tab): the card is asked for again and shows what is true.
      if (failure.code === 'not_taken_over') props.onOutdated();
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
      return;
    }
    props.onDone();
  }

  return (
    <Dialog
      title={texts.title}
      open
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <button type="button" className="sb-btn sb-btn-quiet" disabled={busy} onClick={props.onClose}>
            {texts.no}
          </button>
          <button type="button" className="sb-btn sb-btn-main" aria-disabled={busy ? true : undefined} onClick={() => void takeBack()}>
            {texts.yes}
          </button>
        </>
      }
    >
      <p className="st-dialog-text">
        {texts.body(props.target.name, formatDate(props.takenOverAt), formatTimeOfDay(props.takenOverAt))}
      </p>
      {error !== null && (
        <p className="auth-error st-dialog-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/** The public key the app placed at the server of a target, as one piece of text to select and copy. */
function PublicKeyDialog(props: { target: TargetView; onClose(): void }) {
  const texts = t.settings.publicKey;
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { id } = props.target;
  const { refresh } = useSession();

  useEffect(() => {
    let current = true;
    getPublicKey(id).then(
      (answer) => {
        if (current) setKey(answer.publicKey);
      },
      (caught: unknown) => {
        const failure = failureOf(caught);
        if (current) setError(errorText(failure.code, failure.retryAfterSeconds));
        // The session has ended: loading it again brings the login page.
        if (failure.code === 'not_logged_in') void refresh();
      },
    );
    return () => {
      current = false;
    };
  }, [id, refresh]);

  return (
    <Dialog title={texts.title(props.target.name)} open onClose={props.onClose}>
      <p className="st-dialog-text">{texts.text}</p>
      {key !== null && <p className="st-public-key">{key}</p>}
      {key === null && error === null && <p className="st-dialog-text st-muted st-dialog-gap">{texts.loading}</p>}
      {error !== null && (
        <p className="auth-error st-dialog-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/** Where „Neu anmelden" stands: the steps, signing the target in again, what came of it. */
type ReSignInPhase =
  | { phase: 'signIn'; notice: string | null; round: number }
  | { phase: 'saving'; round: number }
  | { phase: 'done'; text: string };

/**
 * „Neu anmelden" of a target in OneDrive (Spec E12): the steps of MicrosoftSignIn, then signInAgain with the finished
 * sign-in. Its answer is the target as the list shows it now: `onUpdated` takes it into the list, also when the dialog
 * was closed meanwhile (then nothing in the dialog changes). The window says „Angemeldet. Das Ziel ist erreichbar." only
 * when the answer says so; when the answer still says expired, the window is back at the sign-in with what „Verbindung
 * testen" says then above „Bei Microsoft anmelden"; so is it after a refusal (another account, the sign-in gone at the
 * app, a limit). The instruction stands only while there is a sign-in to do. After a
 * success the app has dropped the sign-in itself; a refused one the dialog drops (the app keeps it), never while the
 * request is out, and so when it is closed with one it has not used.
 */
function MicrosoftReSignInDialog(props: { target: TargetView; onClose(): void; onUpdated(target: TargetView): void }) {
  const texts = t.settings.targets;
  const { refresh } = useSession();
  const [state, setState] = useState<ReSignInPhase>({ phase: 'signIn', notice: null, round: 0 });
  /** The finished sign-in the dialog holds and must drop when it no longer needs it. */
  const owned = useRef<string | null>(null);
  /** signInAgain is out with it. */
  const out = useRef(false);
  const alive = useRef(true);
  const onUpdated = useRef(props.onUpdated);
  onUpdated.current = props.onUpdated;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (owned.current !== null && !out.current) void dropSignIn(owned.current);
    };
  }, []);

  async function onSignedIn(signInId: string): Promise<void> {
    const round = state.phase === 'signIn' ? state.round : 0;
    owned.current = signInId;
    out.current = true;
    setState({ phase: 'saving', round });
    let view: TargetView;
    try {
      view = await signInAgain(props.target.id, signInId);
    } catch (caught) {
      out.current = false;
      const failure = failureOf(caught);
      if (failure.code === 'not_logged_in') void refresh();
      // Gone at the app: nothing to drop. Any other refusal: the app keeps it, this dialog no longer needs it.
      if (failure.code !== 'signin_not_found') void dropSignIn(signInId);
      owned.current = null;
      if (alive.current) setState({ phase: 'signIn', notice: oneDriveErrorText(failure), round: round + 1 });
      return;
    }
    out.current = false;
    // The app dropped the sign-in with the success.
    owned.current = null;
    onUpdated.current(view);
    if (!alive.current) return;
    // Still expired, so Microsoft refused the new access too: neither „Angemeldet …" is true; he can sign in again at
    // once, with the sentence above the button. The row behind keeps its own sentence.
    if (view.signin === 'expired') {
      setState({ phase: 'signIn', notice: texts.reSignInStillRefused, round: round + 1 });
      return;
    }
    setState({ phase: 'done', text: view.reachable ? texts.reSignInDone : texts.reSignInDoneUnreachable });
  }

  return (
    <Dialog title={texts.reSignInTitle(props.target.name)} open onClose={props.onClose}>
      {/* The instruction only while there is a sign-in to do. */}
      {state.phase !== 'done' && <p className="st-dialog-text">{texts.reSignInText}</p>}
      {state.phase === 'signIn' && (
        <div className="st-dialog-gap">
          <MicrosoftSignIn
            key={state.round}
            onSignedIn={(signInId) => void onSignedIn(signInId)}
            {...(state.notice === null ? {} : { notice: state.notice })}
          />
        </div>
      )}
      {/* Always there, so a screen reader announces the text when it appears. */}
      <p className="st-dialog-text st-dialog-status" role="status">
        {state.phase === 'saving' ? t.oneDrive.finishing : state.phase === 'done' ? state.text : null}
      </p>
    </Dialog>
  );
}

/** Where „Neu anmelden" of Google Drive stands; `refused`: signed in, but Google refuses the app's own access. */
type GoogleReSignInPhase =
  | { phase: 'signIn'; notice: string | null; round: number }
  | { phase: 'saving'; round: number }
  | { phase: 'done'; text: string }
  | { phase: 'refused' };

/**
 * „Neu anmelden" of a target in Google Drive (Spec G10, G11): the sign-in with a code (GoogleSignIn), then signInAgain
 * with the finished sign-in; while it runs, that the connection is checked. Its answer goes into the list by
 * `onUpdated`, also when the dialog was closed meanwhile (then nothing in the dialog changes). Reachable or not: the
 * sentence of the success. Still expired: back at „Bei Google anmelden" with reSignInStillRefusedGoogle above it.
 * client_refused: the window stays at reSignInClientRefused, without „Bei Google anmelden" and without the
 * instruction, for signing in anew does not help there. A refusal (gdrive_other_account, gdrive_folder_twice,
 * gdrive_client_refused, gdrive_unreachable, timed_out …) stands above „Bei Google anmelden"; the app keeps such a
 * sign-in and this dialog drops it, except a sign-in the app no longer knows (gdrive_signin_not_found, F35). Never
 * dropped while the request is out; one the dialog holds and has not used is dropped when it closes. Nothing of
 * Microsoft appears here.
 */
function GoogleReSignInDialog(props: { target: TargetView; onClose(): void; onUpdated(target: TargetView): void }) {
  const texts = t.settings.targets;
  const { refresh } = useSession();
  const [state, setState] = useState<GoogleReSignInPhase>({ phase: 'signIn', notice: null, round: 0 });
  /** The finished sign-in the dialog holds and must drop when it no longer needs it. */
  const owned = useRef<string | null>(null);
  /** signInAgain is out with it. */
  const out = useRef(false);
  const alive = useRef(true);
  const onUpdated = useRef(props.onUpdated);
  onUpdated.current = props.onUpdated;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (owned.current !== null && !out.current) void dropGoogleSignIn(owned.current);
    };
  }, []);

  async function onSignedIn(signInId: string): Promise<void> {
    const round = state.phase === 'signIn' ? state.round : 0;
    owned.current = signInId;
    out.current = true;
    setState({ phase: 'saving', round });
    let view: TargetView;
    try {
      view = await signInAgain(props.target.id, signInId);
    } catch (caught) {
      out.current = false;
      const failure = failureOf(caught);
      if (failure.code === 'not_logged_in') void refresh();
      // Gone at the app: nothing to drop. Any other refusal: the app keeps it, this dialog no longer needs it.
      if (failure.code !== 'gdrive_signin_not_found') void dropGoogleSignIn(signInId);
      owned.current = null;
      if (alive.current) setState({ phase: 'signIn', notice: googleDriveErrorText(failure), round: round + 1 });
      return;
    }
    out.current = false;
    // The app dropped the sign-in with the success.
    owned.current = null;
    onUpdated.current(view);
    if (!alive.current) return;
    if (view.signin === 'expired') {
      setState({ phase: 'signIn', notice: texts.reSignInStillRefusedGoogle, round: round + 1 });
      return;
    }
    if (view.signin === 'client_refused') {
      setState({ phase: 'refused' });
      return;
    }
    setState({ phase: 'done', text: view.reachable ? texts.reSignInDone : texts.reSignInDoneUnreachable });
  }

  let status: string | null = null;
  if (state.phase === 'saving') status = texts.testing;
  else if (state.phase === 'done') status = state.text;
  else if (state.phase === 'refused') status = texts.reSignInClientRefused;

  return (
    <Dialog title={texts.reSignInTitle(props.target.name)} open onClose={props.onClose}>
      {/* The instruction only while there is a sign-in to do. */}
      {(state.phase === 'signIn' || state.phase === 'saving') && <p className="st-dialog-text">{texts.reSignInTextGoogle}</p>}
      {state.phase === 'signIn' && (
        <div className="st-dialog-gap">
          <GoogleSignIn
            key={state.round}
            onSignedIn={(signInId) => void onSignedIn(signInId)}
            {...(state.notice === null ? {} : { notice: state.notice })}
          />
        </div>
      )}
      {/* Always there, so a screen reader announces the text when it appears. */}
      <p className="st-dialog-text st-dialog-status" role="status">
        {status}
      </p>
    </Dialog>
  );
}

/** „Neu anmelden": the sign-in of the target's kind; OneDrive's as it always was. */
function ReSignInDialog(props: { target: TargetView; onClose(): void; onUpdated(target: TargetView): void }) {
  return props.target.kind === 'gdrive' ? <GoogleReSignInDialog {...props} /> : <MicrosoftReSignInDialog {...props} />;
}

/** What kind of target „Ziel hinzufügen" makes. */
type AddKind = keyof typeof t.settings.targets.addKinds;

/** The content of the dialog „Ziel hinzufügen": the kind first, then its form, which starts afresh with each kind. */
function AddTargetBody(props: {
  targets: TargetView[];
  /** The rhythm of the overall schedule, once known; the sentence about the defaults waits for it. */
  rhythm: string | null;
  onAdded(target: TargetView): void;
  onDone(): void;
  /** The target is being made: the kind cannot be switched. */
  busy: boolean;
  onBusy(busy: boolean): void;
  /** The kind chosen when the dialog opens (the state addTarget, T5.3); a kind that is not offered falls back to the first. */
  initialKind?: AddKind;
}) {
  const texts = t.settings.targets;
  /** The kinds whose form is offered (TargetForm.tsx), in their order. */
  const [addKinds] = useState<readonly AddKind[]>(offeredKinds);
  const [kind, setKind] = useState<AddKind>(() =>
    props.initialKind !== undefined && addKinds.includes(props.initialKind) ? props.initialKind : 'local',
  );
  /** The dialog is still the one the form was made in: a late answer closes no dialog opened since. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const note = props.rhythm === null ? undefined : texts.newTargetDefaults(props.rhythm);
  /** The form of a kind with a handler (USB-Platte, NAS oder PC, S3), from the file of its form. */
  const KindForm = isHandledKind(kind) ? kindForms()[kind].Form : null;
  return (
    <>
      <KindChoice kinds={addKinds} kind={kind} busy={props.busy} onChange={setKind} />
      {kind === 'local' ? (
        <TargetForm
          key="local"
          submitLabel={texts.addSubmit}
          note={note}
          onBusy={props.onBusy}
          onAdded={(target) => {
            props.onAdded(target);
            if (mounted.current) props.onDone();
          }}
        />
      ) : kind === 'onedrive' ? (
        <OneDriveTargetForm
          key="onedrive"
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      ) : kind === 'gdrive' ? (
        <GoogleDriveTargetForm
          key="gdrive"
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      ) : kind === 'storagebox' || kind === 'sftp' ? (
        <RemoteTargetForm
          key={kind}
          kind={kind}
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      ) : KindForm === null ? null : (
        <KindForm
          key={kind}
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      )}
    </>
  );
}

/** The line above the targets: the overall schedule and the button that changes it. */
function OverallLine(props: { query: UseQueryResult<{ schedule: Schedule | null }>; onChange(): void }) {
  const texts = t.settings.targets;
  const { query } = props;
  if (query.data === undefined) {
    if (!query.isError) return null;
    const failure = failureOf(query.error);
    return (
      <div className="st-failure" role="alert">
        <p>{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  }
  return (
    <div className="st-overall">
      <h3 className="st-name">{texts.overallSchedule}</h3>
      <div className="st-details">
        <Line onChange={props.onChange}>{rhythmText(query.data.schedule)}</Line>
      </div>
    </div>
  );
}

/**
 * The row „Sprache“ (Etappe 14): the two names as a choice of one. Choosing sends only the language; the page loads again
 * at once, for the texts are picked once when it loads. While it sends, the choice is locked.
 */
function LanguageRow(props: { reloadPage: () => void }) {
  const texts = t.settings.language;
  const client = useQueryClient();
  const { refresh } = useSession();
  const query = useQuery({ queryKey: ['settings', 'general'], queryFn: getGeneralSettings });
  const [sending, setSending] = useState<Lang | null>(null);
  const [error, setError] = useState<string | null>(null);
  const labelId = useId();
  const textId = useId();
  const errorId = useId();
  const stored = query.data?.language;

  async function onChoose(lang: Lang): Promise<void> {
    if (sending !== null) return;
    if (lang === stored) {
      // The server has it already: only a page that shows another language has something to do.
      if (lang !== currentLang()) props.reloadPage();
      return;
    }
    setError(null);
    setSending(lang);
    try {
      await saveGeneralSettings({ language: lang });
      client.setQueryData<GeneralSettings>(['settings', 'general'], (old) => (old === undefined ? old : { ...old, language: lang }));
      props.reloadPage();
    } catch (caught) {
      const failure = failureOf(caught);
      setError(errorText(failure.code, failure.retryAfterSeconds));
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setSending(null);
    }
  }

  return (
    <div className="st-language">
      <h3 className="st-name st-sub" id={labelId}>{texts.title}</h3>
      <p className="st-text" id={textId}>{texts.text}</p>
      <div className="st-lang" role="group" aria-labelledby={labelId} aria-describedby={error === null ? textId : `${errorId} ${textId}`}>
        {LANG_CHOICES.map((lang) => {
          const chosen = (sending ?? currentLang()) === lang;
          return (
            <button
              key={lang}
              type="button"
              className={`sb-btn ${chosen ? 'sb-btn-main' : 'sb-btn-quiet'}`}
              aria-pressed={chosen}
              disabled={stored === undefined || sending !== null}
              onClick={() => void onChoose(lang)}
            >
              {LANG_NAMES[lang]}
            </button>
          );
        })}
      </div>
      {error !== null && (
        <p className="st-switch-error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The words beside the switch „Verpasste Backups nachholen“ and what it does, behind „Mehr dazu“ (T5.5, T5.7). */
function CatchUp(props: { query: UseQueryResult<GeneralSettings> }) {
  const texts = t.settings.general;
  const client = useQueryClient();
  const { refresh } = useSession();
  const { query } = props;
  /** The value asked for while it is sent. */
  const [sending, setSending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textId = useId();
  const errorId = useId();

  async function onSwitch(next: boolean): Promise<void> {
    if (sending !== null) return;
    setError(null);
    setSending(next);
    try {
      await saveGeneralSettings({ catchUpMissed: next });
      // The language stays in the cached answer: only this one field changed.
      client.setQueryData<GeneralSettings>(['settings', 'general'], (old) => (old === undefined ? old : { ...old, catchUpMissed: next }));
    } catch (caught) {
      const failure = failureOf(caught);
      setError(errorText(failure.code, failure.retryAfterSeconds));
      // The session has ended: loading it again brings the login page.
      if (failure.code === 'not_logged_in') void refresh();
    } finally {
      setSending(null);
    }
  }

  if (query.data === undefined) {
    if (!query.isError) return <p className="st-note">{t.common.loading}</p>;
    const failure = failureOf(query.error);
    return (
      <div className="st-failure" role="alert">
        <p>{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  }
  return (
    <div className="st-catch-up tile">
      {/* The words beside the switch work it too; its name is its own label. */}
      <label className="st-switch-line">
        <Switch
          checked={sending ?? query.data.catchUpMissed}
          onChange={(next) => void onSwitch(next)}
          label={texts.catchUp}
          describedBy={error === null ? textId : `${errorId} ${textId}`}
        />
        <span className="st-switch-name" aria-hidden="true">
          {texts.catchUp}
        </span>
      </label>
      {error !== null && (
        <p className="st-switch-error" id={errorId} role="alert">
          {error}
        </p>
      )}
      <More>
        <p className="st-text st-muted st-switch-text" id={textId}>
          {texts.catchUpText}
        </p>
      </More>
    </div>
  );
}

/** One cell of the table „Zeitplan je Art“ (T5.4): „nicht“, or a button that opens „wann und wie lange“ of the target. */
function KindCell(props: { target: TargetView; kind: AreaKind; onWhen(): void; locked: boolean }) {
  const { target, kind } = props;
  const texts = t.settings.table;
  const area = t.overview.areas[kind];
  const own = target.kinds[kind];
  const label = (
    <span className="st-cell-kind" aria-hidden="true">
      <Icon name={kind} size="s" />
      {`${area}:`}
    </span>
  );
  if (own.usedBy.length === 0) {
    return (
      <td role="cell">
        {label}
        <span className="st-cell-not">{texts.not}</span>
      </td>
    );
  }
  // Unreadable, whether its own plan or the one of the target it follows (M2): the same sign and words.
  const unreadable = own.effectiveSchedule === null;
  const text = unreadable ? rhythmText(null) : own.schedule === null ? texts.likeTarget : rhythmText(own.effectiveSchedule);
  return (
    <td role="cell">
      {label}
      <button
        type="button"
        className={`sb-btn sb-btn-text st-cell st-cell-${kind}`}
        aria-label={texts.cell(area, target.name, text)}
        aria-disabled={props.locked ? true : undefined}
        onClick={props.locked ? undefined : props.onWhen}
      >
        {unreadable && <StateIcon kind="warning" />}
        {text}
      </button>
    </td>
  );
}

/**
 * The table „Zeitplan je Art“ (T5.4): which kind goes to which target, and when, at one glance. The roles are written
 * out, so that it stays a table for a screen reader when a phone shows each row as a block.
 */
function KindTable(props: { targets: TargetView[]; onWhen(target: TargetView): void; locked: boolean }) {
  const texts = t.settings.table;
  return (
    <table id={TABLE_ID} className="st-table" role="table">
      <caption className="st-table-caption" tabIndex={-1}>
        {texts.title}
      </caption>
      <thead className="st-table-head">
        <tr role="row">
          <th scope="col" role="columnheader">
            {texts.target}
          </th>
          {KIND_ORDER.map((kind) => (
            <th key={kind} scope="col" role="columnheader" className={`st-table-kind st-table-${kind}`}>
              <Icon name={kind} />
              {t.overview.areas[kind]}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {props.targets.map((target) => (
          <tr key={target.id} role="row">
            <th scope="row" role="rowheader" className="st-table-name">
              {target.name}
            </th>
            {KIND_ORDER.map((kind) => (
              <KindCell key={kind} target={target} kind={kind} locked={props.locked} onWhen={() => props.onWhen(target)} />
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * The bands „Ziele“ and „Zeitplan“ (T5.4, T5.5), which share the targets, the overall schedule and the dialogs of a
 * target. The dialogs hang at the page as before, outside the bands.
 */
function TargetsPart(props: {
  query: UseQueryResult<TargetView[]>;
  /** The targets shown: the answer without those removed on this page. */
  targets: TargetView[] | undefined;
  onGone(target: TargetView): void;
  parts: OpenParts;
}) {
  const texts = t.settings.targets;
  const client = useQueryClient();
  const { query, targets, parts } = props;
  const overallQuery = useQuery({ queryKey: ['settings', 'schedule'], queryFn: getDefaultSchedule });
  const generalQuery = useQuery({ queryKey: ['settings', 'general'], queryFn: getGeneralSettings });
  const googleClient = useGoogleClient();
  const location = useLocation();
  const navigate = useNavigate();
  /** The kind „Ziel hinzufügen“ opens with, when another page asked for it (the state addTarget). */
  const [initialKind, setInitialKind] = useState<AddKind | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  /** A target is being made: its kind cannot be switched. Closing the dialog is never locked. */
  const [addBusy, setAddBusy] = useState(false);
  const [removing, setRemoving] = useState<TargetView | null>(null);
  const [pruning, setPruning] = useState<TargetView | null>(null);
  const [changingWhen, setChangingWhen] = useState<TargetView | null>(null);
  const [changingLimit, setChangingLimit] = useState<TargetView | null>(null);
  const [changingOverall, setChangingOverall] = useState(false);
  const [showingKey, setShowingKey] = useState<TargetView | null>(null);
  const [reSigningIn, setReSigningIn] = useState<TargetView | null>(null);
  const [takingBack, setTakingBack] = useState<TargetView | null>(null);
  /** „Zugang ändern" (Etappe 8): the target whose dialog is open. */
  const [changingAccess, setChangingAccess] = useState<TargetView | null>(null);
  /** „Was soll nach <Ziel>?" (Etappe 9): the target it is open for; `overview` is the one loaded right after „Ziel anlegen". */
  const [choosingEntries, setChoosingEntries] = useState<{ target: { id: string; name: string }; overview?: Overview } | null>(null);
  /** „Neu anmelden" has closed: the card of this target takes the focus if the window found its opener gone. */
  const [signedInCard, setSignedInCard] = useState<string | null>(null);
  const live = useLiveRun();
  // The opener stood in the box of what to do, which went with the success: the window sent the focus to the page.
  useEffect(() => {
    if (signedInCard === null) return;
    setSignedInCard(null);
    if (!focusLost()) return;
    const card = [...document.querySelectorAll<HTMLElement>('li[data-target-id]')].find((li) => li.dataset['targetId'] === signedInCard);
    if (card === undefined) return;
    // A closed card opens first (T5.4).
    if (!parts.isOpen('ziele') || !parts.isOpen(cardId(signedInCard))) parts.set(['ziele', cardId(signedInCard)], true);
    card.querySelector<HTMLElement>('h3')?.focus();
  }, [signedInCard]);
  // Another page asks for „Ziel hinzufügen“ (T5.3): „Ziele“ opens, then the dialog, with the kind it names; the state is
  // replaced, so that going back does not open the dialog again.
  const addTarget = (location.state as { addTarget?: unknown } | null)?.addTarget;
  useEffect(() => {
    if (addTarget !== true && !isAddKind(addTarget)) return;
    if (!parts.isOpen('ziele')) parts.set(['ziele'], true);
    setInitialKind(isAddKind(addTarget) ? addTarget : undefined);
    setAddBusy(false);
    setAdding(true);
    void navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state: null });
  }, [addTarget]);

  /** Whatever ends adding, the lock goes with it, so the dialog always opens free. */
  function closeAdding(): void {
    setAdding(false);
    setAddBusy(false);
  }

  function reload(): void {
    void client.invalidateQueries({ queryKey: ['targets'] });
    void client.invalidateQueries({ queryKey: ['overview'] });
  }

  /** A change that touches every target that follows the overall schedule. */
  function reloadAll(): void {
    reload();
    void client.invalidateQueries({ queryKey: ['settings', 'schedule'] });
  }

  function onAdded(target: TargetView): void {
    // With the first target the app ticks everything itself; with a later one the owner is asked what should go there.
    const others = (client.getQueryData<TargetView[]>(['targets']) ?? []).filter((known) => known.id !== target.id);
    // Shown at once: asking for the list again takes a second or more per target.
    client.setQueryData<TargetView[]>(['targets'], (old) =>
      old === undefined || old.some((known) => known.id === target.id) ? old : [...old, target],
    );
    reload();
    if (others.length === 0) return;
    void client
      .fetchQuery({ queryKey: ['overview'], queryFn: getOverview, staleTime: 0 })
      .then((overview) => {
        if (hasEntriesToOffer(overview)) setChoosingEntries({ target: { id: target.id, name: target.name }, overview });
      })
      // Without the overview there is nothing to offer; „ändern" beside „Genutzt von" is still there.
      .catch(() => undefined);
  }

  /** After „Neu anmelden": the target as the app answered it, at once; then the list and the overview are asked again. */
  function onSignedInAgain(target: TargetView): void {
    client.setQueryData<TargetView[]>(['targets'], (old) =>
      old === undefined ? old : old.map((known) => (known.id === target.id ? target : known)),
    );
    reload();
  }

  /** „Verbindung testen": the shared check of all targets once more; the list shows what it found. */
  async function onTest(id: string): Promise<TargetView | undefined> {
    const targets = await getTargets();
    client.setQueryData<TargetView[]>(['targets'], targets);
    return targets.find((target) => target.id === id);
  }

  /** The sample of a target was saved: its card shows it at once, then the list is asked again. */
  function onPercentSaved(id: string, percent: CheckPercent): void {
    client.setQueryData<TargetView[]>(['targets'], (old) =>
      old === undefined ? old : old.map((known) => (known.id === id && known.check !== null ? { ...known, check: { ...known.check, percent } } : known)),
    );
    reload();
  }

  /** „Hier weiter sichern" went through: the card shows at once that the app backs up here again. */
  function onTakenBack(target: TargetView): void {
    client.setQueryData<TargetView[]>(['targets'], (old) =>
      old === undefined
        ? old
        : old.map((known) => (known.id === target.id ? { ...known, takenOverAt: null, takeBackPending: true, otherWriter: null } : known)),
    );
    setTakingBack(null);
    reload();
  }

  /** The clean-up is in the queue: the list and the overview are asked for again. */
  function onPruneStarted(): void {
    setPruning(null);
    reload();
  }

  /**
   * The server no longer knows the target: it leaves the list in the same
   * render that closes the question, as after removing it, so focus goes to
   * the page and not to a button that is about to go.
   */
  function onPruneGone(target: TargetView): void {
    props.onGone(target);
    setPruning(null);
    reload();
  }

  function onRemoved(target: TargetView): void {
    props.onGone(target);
    setRemoving(null);
    reload();
  }

  const overall = overallQuery.data === undefined ? undefined : overallQuery.data.schedule;
  const openWhen = (target: TargetView): void => {
    if (overall !== undefined) setChangingWhen(target);
  };

  let content: ReactNode;
  if (targets !== undefined) {
    content =
      targets.length === 0 ? (
        <p className="st-note">{texts.empty}</p>
      ) : (
        <>
          <KindTable targets={inShownOrder(targets)} onWhen={openWhen} locked={overall === undefined} />
          <TargetList
            parts={parts}
            targets={targets}
            pruningId={live?.cleanUpTarget?.id ?? null}
            checkingId={live?.checkTarget?.id ?? null}
            onChanged={reload}
            onPercentSaved={onPercentSaved}
            onTakeBack={setTakingBack}
            onTest={onTest}
            onWhen={openWhen}
            whenLocked={overall === undefined}
            onLimit={setChangingLimit}
            onPrune={setPruning}
            onRemove={setRemoving}
            onPublicKey={setShowingKey}
            onReSignIn={setReSigningIn}
            onAccess={setChangingAccess}
            onEntries={(target) => setChoosingEntries({ target: { id: target.id, name: target.name } })}
          />
          <More>
            <p className="st-text st-muted">{texts.usedNote}</p>
          </More>
        </>
      );
  } else if (query.isError) {
    const failure = failureOf(query.error);
    content = (
      <div className="st-failure" role="alert">
        <p>{errorText(failure.code, failure.retryAfterSeconds)}</p>
        <button type="button" className="sb-btn sb-btn-quiet" onClick={() => void query.refetch()}>
          {t.common.retry}
        </button>
      </div>
    );
  } else {
    content = <p className="st-note">{t.common.loading}</p>;
  }

  // The line of „Ziele“ (T5.2).
  let targetsLine: string;
  let targetsAttention: 'error' | 'warning' | null = null;
  if (targets !== undefined) {
    const problems = targets.map(problemOf).filter((level) => level !== null);
    targetsLine = targets.length === 0 ? texts.empty : t.settings.bands.targetsLine(targets.length, problems.length);
    targetsAttention = worstOf(problems);
  } else if (query.isError) {
    targetsLine = t.settings.bands.targetsError;
    targetsAttention = 'error';
  } else {
    targetsLine = t.common.loading;
  }

  // The line of „Zeitplan“ (T5.2): the overall schedule and whether missed backups are caught up.
  let scheduleLine: string;
  let scheduleAttention: 'error' | 'warning' | null = null;
  if (overallQuery.data !== undefined && generalQuery.data !== undefined) {
    const { schedule } = overallQuery.data;
    scheduleLine = t.settings.bands.scheduleLine(rhythmText(schedule), generalQuery.data.catchUpMissed);
    if (schedule === null) scheduleAttention = 'warning';
  } else if (overallQuery.isError || generalQuery.isError) {
    scheduleLine = t.settings.bands.scheduleError;
    scheduleAttention = 'error';
  } else {
    scheduleLine = t.common.loading;
  }

  // Google Drive's access lives on a page of its own (T6); here only the way there and what is stored (T5.4).
  const clientId = googleClient.data?.clientId;
  // What is stored; while it loads that it loads, and a failure in its own words (M6).
  let googleStatus: string;
  if (clientId !== undefined) {
    googleStatus = clientId === null ? t.googleAccess.none : t.googleAccess.current(clientId);
  } else if (googleClient.isError) {
    const failure = failureOf(googleClient.error);
    googleStatus = errorText(failure.code, failure.retryAfterSeconds);
  } else {
    googleStatus = t.common.loading;
  }

  return (
    <>
      <Fold
        id="ziele"
        variant="band"
        level={2}
        icon="targets"
        title={texts.title}
        line={targetsLine}
        attention={targetsAttention}
        open={parts.isOpen('ziele')}
        onToggle={(open) => parts.set(['ziele'], open)}
      >
        {content}
        <div className="st-add-row">
          <button
            type="button"
            className="sb-btn sb-btn-main st-add"
            onClick={() => {
              setInitialKind(undefined);
              setAddBusy(false);
              setAdding(true);
            }}
          >
            <Icon name="plus" />
            {texts.add}
          </button>
          {/* While the access loads no link yet: its words depend on it. A failed query keeps the way open (M6). */}
          {(clientId !== undefined || googleClient.isError) && (
            <ActionLink to="/einstellungen/google" icon="cloud">
              {typeof clientId === 'string' ? t.settings.googleEntry.change : t.settings.googleEntry.connect}
            </ActionLink>
          )}
        </div>
        <p className="st-note" role="status">
          {googleStatus}
        </p>
      </Fold>
      <Fold
        id="zeitplan"
        variant="band"
        level={2}
        icon="schedule"
        title={t.settings.bands.schedule}
        line={scheduleLine}
        attention={scheduleAttention}
        open={parts.isOpen('zeitplan')}
        onToggle={(open) => parts.set(['zeitplan'], open)}
      >
        <div className="st-band-body">
          <CatchUp query={generalQuery} />
          <OverallLine query={overallQuery} onChange={() => setChangingOverall(true)} />
          {/* A failed reload keeps the targets it had: only without any is the timeline unable to say what is planned. */}
          <Timeline targets={targets} failed={query.isError && targets === undefined} />
          <p className="st-text st-muted">
            {t.settings.table.lead}{' '}
            <Link className="st-link" to={`#${TABLE_ID}`}>
              {t.settings.table.toTable}
            </Link>
          </p>
        </div>
      </Fold>
      <Dialog title={texts.add} open={adding} onClose={closeAdding}>
        <AddTargetBody
          {...(initialKind === undefined ? {} : { initialKind })}
          targets={targets ?? []}
          rhythm={overall === undefined ? null : rhythmText(overall)}
          onAdded={onAdded}
          onDone={closeAdding}
          busy={addBusy}
          onBusy={setAddBusy}
        />
      </Dialog>
      {changingOverall && overall !== undefined && (
        <DefaultScheduleDialog
          schedule={overall}
          targets={targets ?? []}
          onSaved={reloadAll}
          onClose={() => setChangingOverall(false)}
        />
      )}
      {choosingEntries !== null && (
        <TargetEntriesDialog
          key={choosingEntries.target.id}
          target={choosingEntries.target}
          {...(choosingEntries.overview === undefined ? {} : { overview: choosingEntries.overview })}
          onClose={() => setChoosingEntries(null)}
        />
      )}
      {changingWhen !== null && overall !== undefined && (
        <TargetWhenDialog
          key={changingWhen.id}
          target={changingWhen}
          overall={overall}
          onSaved={reload}
          onClose={() => setChangingWhen(null)}
        />
      )}
      {changingLimit !== null && (
        <UploadLimitDialog
          key={changingLimit.id}
          target={changingLimit}
          onSaved={reload}
          onClose={() => setChangingLimit(null)}
        />
      )}
      {showingKey !== null && <PublicKeyDialog key={showingKey.id} target={showingKey} onClose={() => setShowingKey(null)} />}
      {/* Its body asks the list and the overview again itself after a change (the queries 'targets' and 'overview'). */}
      {changingAccess !== null && (
        <AccessDialog key={changingAccess.id} target={changingAccess} onClose={() => setChangingAccess(null)} />
      )}
      {reSigningIn !== null && (
        <ReSignInDialog
          key={reSigningIn.id}
          target={reSigningIn}
          onClose={() => {
            setSignedInCard(reSigningIn.id);
            setReSigningIn(null);
          }}
          onUpdated={onSignedInAgain}
        />
      )}
      {removing !== null && (
        <RemoveDialog
          key={removing.id}
          target={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => onRemoved(removing)}
          onOutdated={reload}
        />
      )}
      {takingBack !== null && takingBack.takenOverAt !== null && (
        <TakeBackDialog
          key={takingBack.id}
          target={takingBack}
          takenOverAt={takingBack.takenOverAt}
          onClose={() => setTakingBack(null)}
          onDone={() => onTakenBack(takingBack)}
          onOutdated={reload}
        />
      )}
      {pruning !== null && (
        <PruneDialog
          key={pruning.id}
          target={pruning}
          onClose={() => setPruning(null)}
          onStarted={onPruneStarted}
          onGone={() => onPruneGone(pruning)}
        />
      )}
    </>
  );
}

/** The channel of the notifications in the line of its band (P14): not set up, not arriving, on or off. */
function channelWord(view: EmailChannelView | HaChannelView | null, words: { on: string; off: string; none: string; failing: string }): string {
  if (view === null) return words.none;
  if (view.failingSince !== null) return words.failing;
  return view.enabled ? words.on : words.off;
}

/** The anchor of the address without its „#“; a malformed one (`#50%`) is none, so it never breaks the page. */
function anchorOf(hash: string): string {
  try {
    return decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return '';
  }
}

/** The help topics the band „Hilfe“ leads to, each a section of the page „Hilfe“ (T5.5). */
const HELP_TOPICS = ['emergencyServer', 'password', 'update'] as const;

/** Etappe 13 (A4): while a target of the list is checked again, the list is asked anew this often (ms). */
const TARGETS_FOLLOW_MS = 2_000;

/**
 * The page „Einstellungen“ (T5): six bands that open and close, each with one line that says its state while closed;
 * what is open is kept in the browser, and an anchor opens its band.
 */
export function Settings(props: { reloadPage?: () => void } = {}) {
  const reloadPage = props.reloadPage ?? (() => window.location.reload());
  const { state } = useSession();
  const location = useLocation();
  // Each listed target may be checked with the backup program: no new request just because the window got focus. The
  // list answers from the last checks; while one of a target is out (Etappe 13, A4) it is asked anew until none is.
  const query = useQuery({
    queryKey: ['targets'], queryFn: getTargets, refetchOnWindowFocus: false,
    refetchInterval: (current) => (current.state.data?.some((target) => target.checking) === true ? TARGETS_FOLLOW_MS : false),
  });
  const notifyQuery = useQuery({ queryKey: ['notify'], queryFn: getNotify });
  /**
   * Targets removed on this page, or found gone when cleaning up. They leave the list in the same render
   * that closes the question, so the dialog finds their button gone and
   * moves focus to the page; the cache would only update a moment later.
   */
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const targets = query.data === undefined ? undefined : query.data.filter((target) => !removed.has(target.id));
  const parts = useOpenParts(targets);
  const [showingKey, setShowingKey] = useState(false);
  /** The id whose block an anchor asked for: it gets the focus once it is open. */
  const [anchored, setAnchored] = useState<string | null>(null);
  /** The navigation whose anchor was handled, so that each is handled once. */
  const handled = useRef<string | null>(null);

  // An anchor opens its band (and card) and is kept (T5.3); an unknown one does nothing. A card or the table waits for
  // the targets.
  const hash = anchorOf(location.hash);
  const known = targets !== undefined;
  useEffect(() => {
    const mark = `${location.key}${hash}`;
    if (handled.current === mark) return;
    let ids: string[] | null = null;
    if (isBand(hash)) ids = [hash];
    else if (hash === TABLE_ID) ids = ['ziele'];
    else if (hash.startsWith('ziel-')) {
      if (!known) return;
      if (targets.some((target) => cardId(target.id) === hash)) ids = ['ziele', hash];
    }
    handled.current = mark;
    if (ids === null) return;
    if (!ids.every((id) => parts.isOpen(id))) parts.set(ids, true);
    setAnchored(hash);
  }, [location.key, hash, known]);

  // Once open, the block of the anchor comes into view and its summary (or the caption of the table) takes the focus.
  // A moment later: when the address alone changes its anchor, Chrome first runs the popstate (and with it this
  // effect), and only then scrolls to the anchor and drops the focus, which would take it away again.
  useEffect(() => {
    if (anchored === null) return;
    let target: { block: Element; focus: HTMLElement | null };
    if (anchored === TABLE_ID) {
      if (!known) return;
      const table = document.getElementById(TABLE_ID);
      if (table === null) {
        // No target, so no table: „Ziele“ instead.
        setAnchored('ziele');
        return;
      }
      target = { block: table, focus: table.querySelector<HTMLElement>('caption') };
    } else {
      const block = document.getElementById(anchored);
      if (block === null) return;
      target = { block, focus: summaryOf(anchored) };
    }
    setAnchored(null);
    window.setTimeout(() => {
      if (!target.block.isConnected) return;
      scrollToBlock(target.block);
      target.focus?.focus();
    }, 0);
  }, [anchored, known]);

  // The line of „Benachrichtigungen“ (T5.2, P14).
  const bands = t.settings.bands;
  let notifyLine: string;
  let notifyAttention: 'error' | null = null;
  if (notifyQuery.data !== undefined) {
    const { email, ha } = notifyQuery.data;
    notifyLine =
      email === null && ha === null
        ? bands.notifyNone
        : `${channelWord(email, bands.channel.email)} · ${channelWord(ha, bands.channel.ha)}`;
    if (email?.failingSince != null || ha?.failingSince != null) notifyAttention = 'error';
  } else if (notifyQuery.isError) {
    notifyLine = bands.notifyError;
    notifyAttention = 'error';
  } else {
    notifyLine = t.common.loading;
  }

  // The line of „Sicherheit“ (T5.2, E11-19): what /api/state says.
  const securityLine = !state.backupPasswordSet
    ? bands.securityNoPassword
    : state.emergencyKeyConfirmed
      ? bands.securityOk
      : bands.securityKeyOpen;
  const securityAttention = state.backupPasswordSet && state.emergencyKeyConfirmed ? null : 'warning';

  return (
    <>
      <div className="st-top">
        <h1 className="shell-title st-title">{t.settings.title}</h1>
        {/* Its words change, it stays the same button: the focus stays on it. */}
        <button type="button" className="sb-btn sb-btn-quiet st-all" onClick={parts.allOpen ? parts.closeAll : parts.openAll}>
          {parts.allOpen ? bands.closeAll : bands.openAll}
        </button>
      </div>
      <div className="st-bands">
        <TargetsPart
          query={query}
          targets={targets}
          parts={parts}
          onGone={(target) => setRemoved((previous) => new Set(previous).add(target.id))}
        />
        <Fold
          id="benachrichtigungen"
          variant="band"
          level={2}
          icon="notify"
          title={t.settings.notify.title}
          line={notifyLine}
          attention={notifyAttention}
          open={parts.isOpen('benachrichtigungen')}
          onToggle={(open) => parts.set(['benachrichtigungen'], open)}
        >
          <NotifyPart />
        </Fold>
        <Fold
          id="home-assistant"
          variant="band"
          level={2}
          icon="server"
          title={t.settings.ha.title}
          line={t.settings.ha.line}
          attention={null}
          open={parts.isOpen('home-assistant')}
          onToggle={(open) => parts.set(['home-assistant'], open)}
        >
          <HomeAssistantPart />
        </Fold>
        <Fold
          id="sicherheit"
          variant="band"
          level={2}
          icon="security"
          title={bands.security}
          line={securityLine}
          attention={securityAttention}
          open={parts.isOpen('sicherheit')}
          onToggle={(open) => parts.set(['sicherheit'], open)}
        >
          <div className="st-band-body">
            <h3 className="st-name st-sub">{t.settings.key.title}</h3>
            <p className="st-text">{t.settings.key.text}</p>
            <div>
              <button type="button" className="sb-btn sb-btn-quiet" onClick={() => setShowingKey(true)}>
                {t.settings.key.show}
              </button>
            </div>
          </div>
        </Fold>
        <Fold
          id="konto"
          variant="band"
          level={2}
          icon="account"
          title={t.settings.account.title}
          line={bands.accountLine(state.username, state.version)}
          attention={null}
          open={parts.isOpen('konto')}
          onToggle={(open) => parts.set(['konto'], open)}
        >
          <div className="st-band-body st-account">
            {state.username !== null && <p className="st-text">{t.settings.signedInAs(state.username)}</p>}
            <p className="st-text st-muted">{t.settings.version(state.version)}</p>
            <LanguageRow reloadPage={reloadPage} />
          </div>
        </Fold>
        <Fold
          id="hilfe"
          variant="band"
          level={2}
          icon="help"
          title={bands.help}
          line={bands.helpLine}
          attention={null}
          open={parts.isOpen('hilfe')}
          onToggle={(open) => parts.set(['hilfe'], open)}
        >
          <ul className="st-help-tiles">
            {HELP_TOPICS.map((key) => (
              <li key={key}>
                <Link className="tile st-help-tile" to={`/hilfe#${key}`}>
                  <span>{t.help.sections[key].title}</span>
                  <Icon name="next" />
                </Link>
              </li>
            ))}
          </ul>
          <p className="st-help">
            <Link className="st-help-link" to="/hilfe">
              {bands.helpAll}
            </Link>
          </p>
        </Fold>
      </div>
      {showingKey && <KeyDialog onClose={() => setShowingKey(false)} />}
    </>
  );
}
