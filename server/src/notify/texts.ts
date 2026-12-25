// The texts of the messages (Design 8), in German with "du", as the page speaks. Nothing personal, no path, no address of
// a target, no secret. Loads nothing from node: and nothing but types from api-types.ts, so the page's tests can load it
// and compare the sentence of every reason with the box (web/src/notifyTexts.test.ts, ZD29). Pattern: program/src/texts.ts.

import type { Health, NotifyChannelKind, NotifyChoices, RunResult, RunTrigger, StatusReason } from '../api-types.ts';
import { dayWord, formatBytes, formatTimeOfDay, sinceDay, dueDay } from './format.ts';

/** At most this many names in a line of a run, then „ und n weitere" (MESSAGE_MAX_NAMES in limits.ts; a test keeps both equal). */
export const NAMES_SHOWN = 10;

/** A finished run as a message tells it (Design 8.2). `day`: „heute", „gestern" or „am 3.12."; `start`, `end`: „03:12". */
export interface RunLine {
  result: RunResult;
  trigger: RunTrigger;
  /** What the run backed up: one entry, one target, or everything (null). */
  scope: 'item' | 'target' | null;
  scopeName: string | null;
  day: string;
  start: string;
  end: string;
  itemCount: number;
  newBytes: number;
  /** The different names of the entries with a step of the level error, and of the level warning. */
  errorNames: string[];
  warningNames: string[];
}

/** What a week of backups counted (Design 8.5); `newBytes`: the sum of what they backed up anew. */
export interface WeekCounts {
  ok: number;
  warning: number;
  error: number;
  cancelled: number;
  interrupted: number;
  newBytes: number;
}

/** The day of the Monday of a weekly overview when it is not far back (a catch-up); null otherwise. Language free. */
export type PeriodDay = 'today' | 'yesterday' | null;

/** A choice of a channel, in the order of the card. */
export type NotifyChoice = keyof Omit<NotifyChoices, 'enabled'>;

const sinceDays = (days: number): string => (days === 1 ? 'seit 1 Tag' : `seit ${days} Tagen`);
const whereAndHowLong = 'Wohin und wie lange';

/** „A", „A und B", „A, B und C". */
const joinNames = (names: readonly string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} und ${names[names.length - 1]}`;

/** The names of a run: at most NAMES_SHOWN, by comma, then „ und n weitere". */
function namesOf(names: readonly string[]): string {
  if (names.length <= NAMES_SHOWN) return names.join(', ');
  return `${names.slice(0, NAMES_SHOWN).join(', ')} und ${names.length - NAMES_SHOWN} weitere`;
}

const entries = (n: number): string => (n === 1 ? '1 Eintrag' : `${n} Einträge`);

/**
 * The sentences of the box (web/src/strings.ts `overview.reasons`), word for word: the test of the page compares each one
 * with its own. Named as there.
 */
/** The channels that are named as „über …". */
export const OVER_NAMES: Record<Exclude<NotifyChannelKind, 'email' | 'ha'>, string> = { telegram: 'Telegram', ntfy: 'ntfy', gotify: 'Gotify', discord: 'Discord' };

const box = {
  signinExpired: (target: string) =>
    `Die Anmeldung bei Microsoft für ${target} ist abgelaufen. Melde dich unter „Einstellungen“ › „Ziele“ bei ${target} mit „Neu anmelden“ neu an.`,
  signinExpiredGoogle: (target: string) =>
    `Die Anmeldung bei Google für ${target} ist abgelaufen. Melde dich unter „Einstellungen“ › „Ziele“ bei ${target} mit „Neu anmelden“ neu an.`,
  pairFailed: (item: string, target: string) => `${item} wurde nicht zu ${target} gesichert. Im Protokoll steht, was passiert ist.`,
  pairNotCopied: (item: string, target: string) => `${item} wurde nicht nach ${target} kopiert. Im Protokoll steht, was passiert ist.`,
  pairOverdue: (item: string, target: string, days: number) => `${item} ist ${sinceDays(days)} nicht in ${target} gesichert.`,
  usbMissing: (target: string, days: number) =>
    `Die USB-Platte ‚${target}‘ fehlt ${sinceDay(days)}. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.`,
  copyStalled: (item: string, target: string, days: number, vm: boolean) =>
    `Die erste Kopie von ${item} nach ${target} kommt seit ${days} Tagen nicht voran. Drück bei ${item} „Jetzt sichern“, damit es weitergeht; ${item} wird dafür kurz ${vm ? 'heruntergefahren' : 'angehalten'}.`,
  uploadStalled: (item: string, target: string, days: number) =>
    `Das erste Hochladen von ${item} zu ${target} kommt seit ${days} Tagen nicht voran. Drück bei ${item} „Jetzt sichern“, damit es weitergeht.`,
  shrunk: (name: string) =>
    `„${name}“ ist viel kleiner als zuvor. Fehlt eine Platte? Alte Stände bleiben erhalten, bis du bestätigst, dass das so sein soll. Öffne dazu den Eintrag des Ordners.`,
  containerStartFailed: (name: string) =>
    `${name} ließ sich nach dem Backup nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du auch, woran es liegt.`,
  dockerUnreachable: 'Die App kann Docker nicht erreichen. Deine Container werden nicht gesichert. Unter „Docker“ steht, was fehlt.',
  containerGone: (name: string) =>
    `${name} gibt es in Docker nicht mehr. Schalte ihn unter „Docker“ aus oder entferne ihn; heißt er jetzt anders, schalte ihn unter dem neuen Namen ein.`,
  containerPaused: (name: string) => `${name} ist pausiert und wird so nicht gesichert.`,
  vmRestoreIncomplete: (name: string) =>
    `Das Zurückspielen von ${name} wurde unterbrochen. ${name} bleibt aus und wird nicht gesichert. Spiel sie unter „Wiederherstellen“ noch einmal zurück.`,
  vmStartFailed: (name: string) =>
    `${name} ließ sich nach dem Backup nicht wieder starten. Starte sie in Unraid unter „VMs“; dort siehst du auch, woran es liegt.`,
  libvirtUnreachable: 'Die App kann die VM-Verwaltung nicht erreichen. Deine VMs werden nicht gesichert. Unter „VMs“ steht, was fehlt.',
  vmGone: (name: string) => `${name} gibt es in Unraid nicht mehr. Schalte sie unter „VMs“ aus oder entferne sie; ihre Backups bleiben.`,
  vmPaused: (name: string) => `${name} ist pausiert oder schläft und wird so nicht gesichert.`,
  nothingOn: 'Kein Ordner, kein Container und keine VM ist zum Sichern eingeschaltet.',
  noTarget: 'Für die Ordner ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.',
  noTargetDocker: 'Für die Ordner und Container ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.',
  noTargetVms: 'Für die Ordner, Container und VMs ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.',
  noTargetTicked: `Kein eingeschalteter Ordner hat ein Ziel angehakt. Öffne einen Ordner und wähle „${whereAndHowLong}“.`,
  noTargetTickedDocker: `Kein eingeschalteter Ordner oder Container hat ein Ziel angehakt. Öffne einen Ordner oder Container und wähle „${whereAndHowLong}“.`,
  noTargetTickedVms: `Kein eingeschalteter Ordner, Container und keine eingeschaltete VM hat ein Ziel angehakt. Öffne einen Eintrag und wähle „${whereAndHowLong}“.`,
  targetUnreachable: (target: string, days: number) =>
    `${target} ist ${sinceDay(days)} nicht erreichbar. Backups dorthin schlagen fehl, bis es wieder erreichbar ist.`,
  targetRefusedAuth: (target: string) =>
    `${target} lehnt die Anmeldung der App ab. Backups dorthin schlagen fehl, bis die Zugangsdaten wieder stimmen. Neue trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.`,
  targetRefusedS3: (target: string) =>
    `Der Anbieter von ${target} lehnt den Zugangsschlüssel ab. Backups dorthin schlagen fehl, bis er diesen Speicherbereich wieder lesen und schreiben darf. Einen neuen Zugangsschlüssel trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.`,
  targetHostKey: (target: string) =>
    `${target} meldet sich mit einem anderen Schlüssel als bisher. Die App sichert dorthin nicht, bis das geklärt ist. Ist das gewollt, lege das Ziel neu an.`,
  neverBackedUp: (item: string, target: string, days: number) =>
    `${item} ist noch nie in ${target} gesichert worden, obwohl das erste Backup ${dueDay(days)} fällig war.`,
  almostFull: (target: string, free: string, total: string) =>
    `Auf ${target} sind nur noch ${free} von ${total} frei. Ist es voll, schlagen die Backups dorthin fehl.`,
  sourceMissing: (item: string) =>
    `Den Ordner ${item} findet die App nicht. Ist die Platte da? Solange wird er nicht gesichert; seine Backups bleiben.`,
  unreadableItem: (item: string) => `Bei ${item} ließen sich beim letzten Backup nicht alle Dateien lesen. Im Protokoll steht, welche.`,
  /** Etappe 21. `now`, `usual`: finished sizes (formatBytes). */
  grown: (item: string, target: string, now: string, usual: string) =>
    `Das letzte Backup von ${item} zu ${target} hatte ${now} neue Daten, davor waren es höchstens ${usual}. Hast du viel hinzugefügt oder geändert, ist das in Ordnung. Wenn nicht, sieh nach, ob deine Dateien dort noch so sind, wie sie sein sollen.`,
  slow: (item: string, target: string, times: number) =>
    `Das letzte Backup von ${item} zu ${target} dauerte etwa ${times}-mal so lange wie das längste davor. Bleibt das so, sieh nach, ob eine Platte oder die Verbindung langsam geworden ist.`,
  pairWarning: (item: string, target: string) => `${item} wurde zu ${target} gesichert, aber mit Warnungen. Im Protokoll steht, welche.`,
  runWarning: (day: string, clock: string) =>
    `Beim Backup ${day} um ${clock} gab es Warnungen, die keinen einzelnen Eintrag betreffen, etwa beim Aufräumen. Im Protokoll steht, welche.`,
  notifyFailingEmail: (days: number) =>
    `Benachrichtigungen per E-Mail kommen ${sinceDay(days)} nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.`,
  notifyFailingHa: (days: number) =>
    `Benachrichtigungen an Home Assistant kommen ${sinceDay(days)} nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.`,
  /** Telegram, ntfy, Gotify and Discord by name. */
  notifyFailingOver: (name: string, days: number) =>
    `Benachrichtigungen über ${name} kommen ${sinceDay(days)} nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.`,
  noTargetItem: (item: string) => `${item} ist eingeschaltet, hat aber kein Ziel angehakt. Öffne ${item} und wähle „${whereAndHowLong}“.`,
  // Notfall und Pflege (Etappe 7, Design 4.9). `day` as at runWarning: „heute", „gestern" or „am 3.12.".
  /** Etappe 21. */
  trialFailed: (target: string) =>
    `Beim Zurückspielen zur Probe kamen aus ${target} nicht alle Dateien richtig zurück. Im Protokoll steht, welche Einträge es betrifft. Unter „Einstellungen“ › „Ziele“ kannst du es mit „Jetzt prüfen“ noch einmal versuchen.`,
  checkFailed: (target: string) =>
    `Die monatliche Prüfung hat in ${target} beschädigte Teile gefunden. Unter „Einstellungen“ › „Ziele“ steht, was du jetzt tun kannst.`,
  targetTakenOver: (target: string, day: string, clock: string) =>
    `${target} hat ${day} um ${clock} ein anderer Server übernommen. Diese App sichert nicht mehr dorthin. Unter „Einstellungen“ › „Ziele“ kannst du das Ziel hier entfernen, oder „Hier weiter sichern“ wählen.`,
  otherWriter: (target: string, day: string, clock: string) =>
    `In ${target} sichert noch ein anderer Server, zuletzt ${day} um ${clock}. Schalte ihn aus und wähle dann unter „Einstellungen“ › „Ziele“ „Der alte Server ist aus“.`,
  pruneFailing: (target: string, days: number) =>
    `${target} lässt sich ${sinceDay(days)} nicht aufräumen. Die Backups gehen weiter, aber alte Stände bleiben liegen und belegen Platz. Im Protokoll steht, warum.`,
  appSettingsFailing: (target: string, days: number) =>
    `Die Einstellungen der App gehen ${sinceDay(days)} nicht mehr nach ${target}. Die Backups sind davon nicht betroffen. Im Protokoll steht, warum.`,
  checkOverdue: (target: string, days: number) =>
    `${target} ist seit ${days} Tagen nicht geprüft worden. Unter „Einstellungen“ › „Ziele“ kannst du „Jetzt prüfen“ wählen.`,
};

/** The sentence of a reason, as the box says it; `now` gives the day of a run with warnings. */
function reasonText(reason: StatusReason, now: Date): string {
  switch (reason.code) {
    case 'vm_restore_incomplete': return box.vmRestoreIncomplete(reason.name);
    case 'container_start_failed': return box.containerStartFailed(reason.name);
    case 'vm_start_failed': return box.vmStartFailed(reason.name);
    case 'signin_expired':
      return reason.targetKind === 'gdrive' ? box.signinExpiredGoogle(reason.target) : box.signinExpired(reason.target);
    case 'target_refused':
      if (reason.why === 'auth') return box.targetRefusedAuth(reason.target);
      return reason.why === 's3' ? box.targetRefusedS3(reason.target) : box.targetHostKey(reason.target);
    case 'target_unreachable': return box.targetUnreachable(reason.target, reason.days);
    case 'failed': return reason.copy ? box.pairNotCopied(reason.item, reason.target) : box.pairFailed(reason.item, reason.target);
    case 'docker_unreachable': return box.dockerUnreachable;
    case 'libvirt_unreachable': return box.libvirtUnreachable;
    case 'usb_missing': return box.usbMissing(reason.target, reason.days);
    case 'never_backed_up': return box.neverBackedUp(reason.item, reason.target, reason.days);
    case 'overdue': return box.pairOverdue(reason.item, reason.target, reason.days);
    case 'upload_stalled':
      return reason.copy
        ? box.copyStalled(reason.item, reason.target, reason.days, reason.vm)
        : box.uploadStalled(reason.item, reason.target, reason.days);
    case 'almost_full': return box.almostFull(reason.target, formatBytes(reason.freeBytes), formatBytes(reason.totalBytes));
    case 'container_gone': return box.containerGone(reason.name);
    case 'vm_gone': return box.vmGone(reason.name);
    case 'source_missing': return box.sourceMissing(reason.item);
    case 'shrunk': return box.shrunk(reason.item);
    case 'unreadable': return box.unreadableItem(reason.item);
    case 'grown': return box.grown(reason.item, reason.target, formatBytes(reason.newBytes), formatBytes(reason.usualBytes));
    case 'slow': return box.slow(reason.item, reason.target, reason.times);
    case 'pair_warning': return box.pairWarning(reason.item, reason.target);
    case 'run_warning': return box.runWarning(dayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'container_paused': return box.containerPaused(reason.name);
    case 'vm_paused': return box.vmPaused(reason.name);
    case 'notify_failing':
      return reason.channel === 'email' ? box.notifyFailingEmail(reason.days)
        : reason.channel === 'ha' ? box.notifyFailingHa(reason.days) : box.notifyFailingOver(OVER_NAMES[reason.channel], reason.days);
    case 'no_target': return box.noTargetItem(reason.item);
    case 'nothing_on': return box.nothingOn;
    case 'setup_no_target':
      if (reason.areas.includes('vms')) return box.noTargetVms;
      return reason.areas.includes('docker') ? box.noTargetDocker : box.noTarget;
    case 'setup_none_ticked':
      if (reason.areas.includes('vms')) return box.noTargetTickedVms;
      return reason.areas.includes('docker') ? box.noTargetTickedDocker : box.noTargetTicked;
    case 'trial_failed': return box.trialFailed(reason.target);
    case 'check_failed': return box.checkFailed(reason.target);
    case 'target_taken_over': return box.targetTakenOver(reason.target, dayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'other_writer': return box.otherWriter(reason.target, dayWord(reason.at, now), formatTimeOfDay(reason.at));
    case 'prune_failing': return box.pruneFailing(reason.target, reason.days);
    case 'app_settings_failing': return box.appSettingsFailing(reason.target, reason.days);
    case 'check_overdue': return box.checkOverdue(reason.target, reason.days);
  }
}

/** The sentence once a reason has ended (Design 8.2 „Erledigt-Sätze"); null where none is said. */
function doneText(reason: StatusReason): string | null {
  switch (reason.code) {
    case 'failed':
    case 'overdue':
    case 'never_backed_up':
    case 'pair_warning':
    case 'upload_stalled':
      return `${reason.item} ist wieder in ${reason.target} gesichert.`;
    case 'unreadable':
      // An unreadable file belongs to the entry, not to one target: the entry is told back in order.
      return `Bei ${reason.item} ist wieder alles in Ordnung.`;
    case 'grown':
    case 'slow':
      return `Das Backup von ${reason.item} zu ${reason.target} war wieder wie gewohnt.`;
    case 'usb_missing': return `Die USB-Platte ‚${reason.target}‘ ist wieder da.`;
    case 'target_unreachable': return `${reason.target} ist wieder erreichbar.`;
    case 'target_refused': return `${reason.target} lässt die App wieder hinein.`;
    case 'signin_expired': return `Die Anmeldung für ${reason.target} gilt wieder.`;
    case 'almost_full': return `Auf ${reason.target} ist wieder genug Platz.`;
    case 'container_start_failed':
    case 'vm_start_failed':
      return `${reason.name} läuft wieder.`;
    case 'docker_unreachable': return 'Die App erreicht Docker wieder.';
    case 'libvirt_unreachable': return 'Die App erreicht die VM-Verwaltung wieder.';
    case 'container_gone':
    case 'vm_gone':
    case 'container_paused':
    case 'vm_paused':
    case 'vm_restore_incomplete':
      return `Bei ${reason.name} ist wieder alles in Ordnung.`;
    case 'source_missing':
    case 'shrunk':
      return `Bei ${reason.item} ist wieder alles in Ordnung.`;
    case 'notify_failing':
      return reason.channel === 'email' ? 'Benachrichtigungen per E-Mail kommen wieder an.'
        : reason.channel === 'ha' ? 'Benachrichtigungen an Home Assistant kommen wieder an.'
          : `Benachrichtigungen über ${OVER_NAMES[reason.channel]} kommen wieder an.`;
    case 'run_warning':
    case 'no_target':
    case 'nothing_on':
    case 'setup_no_target':
    case 'setup_none_ticked':
      return null;
    // Etappe 7, Design 4.9 „Erledigt-Sätze". target_taken_over ends by „Hier weiter sichern"; a removed target drops the
    // line without a word (Etappe 6, 7.4). other_writer the owner confirmed himself.
    case 'trial_failed': return `Das Zurückspielen zur Probe aus ${reason.target} klappt wieder.`;
    case 'check_failed': return `Die Prüfung von ${reason.target} ist wieder in Ordnung.`;
    case 'target_taken_over': return `Diese App sichert wieder nach ${reason.target}.`;
    case 'other_writer': return null;
    case 'prune_failing': return `${reason.target} lässt sich wieder aufräumen.`;
    case 'app_settings_failing': return `Die Einstellungen der App gehen wieder nach ${reason.target}.`;
    case 'check_overdue': return `${reason.target} ist wieder geprüft.`;
  }
}

/** How a run was started, in a line („geplant") and before „Backup" („geplante"). */
const TRIGGER_WORD: Record<RunTrigger, string> = { schedule: 'geplant', manual: 'von Hand', resume: 'fortgesetzt' };
const TRIGGER_ADJECTIVE: Record<RunTrigger, string> = { schedule: 'geplante', manual: 'von Hand gestartete', resume: 'fortgesetzte' };

function scopeOf(run: RunLine): string {
  if (run.scope === null || run.scopeName === null) return '';
  return run.scope === 'item' ? ` von ${run.scopeName}` : ` nach ${run.scopeName}`;
}

/** „ Mit Warnungen: A, B." and the like, or nothing when no name is known. */
const namedPart = (label: string, names: readonly string[]): string => (names.length === 0 ? '' : ` ${label}: ${namesOf(names)}.`);

function runLineText(run: RunLine): string {
  const how = `${TRIGGER_WORD[run.trigger]}${scopeOf(run)}`;
  if (run.result === 'interrupted') return `${run.day} ab ${run.start}, ${how}: unterbrochen.`;
  const head = `${run.day} ${run.start} bis ${run.end}, ${how}:`;
  switch (run.result) {
    case 'ok': return `${head} in Ordnung. ${entries(run.itemCount)}, ${formatBytes(run.newBytes)} neu.`;
    case 'warning': return `${head} mit Warnungen.${namedPart('Mit Warnungen', run.warningNames)}`;
    case 'error':
      return `${head} fehlgeschlagen.${namedPart('Nicht gesichert', run.errorNames)}${namedPart('Mit Warnungen', run.warningNames)}`;
    case 'cancelled': return `${head} abgebrochen.`;
  }
}

/** The addition to a run „Wiederanlauf" in which a start failed; „oben unter „Fehler“" only where that part is there. */
function startFailedText(startFailed: boolean, shownAbove: boolean): string {
  if (!startFailed) return '';
  return shownAbove
    ? ' Nicht alles ließ sich starten; das steht oben unter „Fehler“.'
    : ' Nicht alles ließ sich starten. Was nicht startete, steht in der App unter „Übersicht“.';
}

const event = {
  restoreFailed: (day: string, start: string) => `Das Zurückholen ${day} um ${start} ist fehlgeschlagen. Im Protokoll steht, was passiert ist.`,
  pruneFailed: (target: string | null, day: string, start: string) =>
    `Das Aufräumen ${target === null ? '' : `von ${target} `}${day} um ${start} ist fehlgeschlagen. Im Protokoll steht, was passiert ist.`,
  pruneWarning: (target: string | null, day: string, start: string) =>
    `Das Aufräumen ${target === null ? '' : `von ${target} `}${day} um ${start} hatte Warnungen. Im Protokoll steht, welche.`,
  deleteFailed: (day: string, start: string) => `Das Löschen ${day} um ${start} ist fehlgeschlagen. Im Protokoll steht, was passiert ist.`,
  /**
   * The run „Wiederanlauf" the app made at its start. `startFailed`: the run had a step container_start_failed or
   * vm_start_failed; `shownAbove`: the message has that failure under „Fehler:".
   */
  recovery: (day: string, start: string, startFailed: boolean, shownAbove: boolean) =>
    `Die App wurde während eines Backups beendet. Nach ihrem Neustart ${day} um ${start} hat sie wieder gestartet, was sie angehalten hatte.${
      startFailedText(startFailed, shownAbove)}`,
  /** Any other run „Wiederanlauf" that started something (a container started late, a VM that shut down late). */
  recoveryLater: (day: string, start: string, startFailed: boolean, shownAbove: boolean) =>
    `Die App hat ${day} um ${start} wieder gestartet, was sie für ein Backup angehalten hatte.${startFailedText(startFailed, shownAbove)}`,
  interrupted: (day: string, start: string) =>
    `Das Backup ${day} ab ${start} wurde unterbrochen, weil die App beendet oder neu gestartet wurde. Was fehlt, sichert das nächste Backup.`,
};

function singleRunText(run: RunLine): string {
  if (run.result === 'interrupted') return event.interrupted(run.day, run.start);
  const head = `Das ${TRIGGER_ADJECTIVE[run.trigger]} Backup ${run.day} von ${run.start} bis ${run.end}`;
  switch (run.result) {
    case 'ok': return `${head} ist in Ordnung. ${entries(run.itemCount)}, ${formatBytes(run.newBytes)} neu gesichert.`;
    case 'warning': return `${head} ist fertig, aber mit Warnungen.${namedPart('Mit Warnungen', run.warningNames)} Im Protokoll steht, welche.`;
    case 'error':
      return `${head} ist fehlgeschlagen: Nicht alles wurde gesichert.${namedPart('Nicht gesichert', run.errorNames)} Im Protokoll steht, was passiert ist.`;
    case 'cancelled': return `${head} wurde abgebrochen. Was bis dahin fertig war, ist gesichert.`;
  }
}

/** „1 Fehler", „2 Fehler"; „1 Warnung", „2 Warnungen". */
const errorsCount = (n: number): string => `${n} Fehler`;
const warningsCount = (n: number): string => (n === 1 ? '1 Warnung' : `${n} Warnungen`);

/** The line of the state (Design 8.2 „Standzeile"); errors and warnings: the open reasons with notify true. */
function standLine(health: Health, errors: number, warnings: number): string {
  if (health === 'ok') return 'Alles ist gesichert.';
  if (health === 'waiting') return 'Einiges wartet noch auf das erste Backup.';
  if (health === 'idle') return 'Noch nichts gesichert.';
  // Yellow only because of what never goes out (no_target, nothing_on): never „0 Warnungen offen".
  if (errors === 0 && warnings === 0) return 'Kein Fehler und keine Warnung offen.';
  if (errors === 0) return `${warningsCount(warnings)} offen.`;
  if (warnings === 0) return `${errorsCount(errors)} offen.`;
  return `${errorsCount(errors)} und ${warningsCount(warnings)} offen.`;
}

const CHOICE_WORDS: Record<NotifyChoice, string> = {
  onErrors: 'bei Fehlern',
  onWarnings: 'bei Warnungen',
  afterRuns: 'nach jedem Backup',
  weekly: 'montags eine Wochenübersicht',
};
const CHOICE_ORDER: readonly NotifyChoice[] = ['onErrors', 'onWarnings', 'afterRuns', 'weekly'];

const testNone = 'Noch ist nichts angehakt: Du bekommst keine Nachrichten.';

export const notifyTexts = {
  /** The sentence of a reason, the same as in the box of the page. */
  reason: (reason: StatusReason, now: Date = new Date()): string => reasonText(reason, now),
  /** The sentence once the reason has ended; null for run_warning and the reasons that never go out. */
  done: (reason: StatusReason): string | null => doneText(reason),
  /** Design 8.1. */
  subject: {
    prefix: (server: string) => `Backup auf ${server}: `,
    more: (n: number) => ` (und ${n} weitere)`,
    restoreFailed: 'Zurückholen fehlgeschlagen',
    pruneFailed: 'Aufräumen fehlgeschlagen',
    pruneWarning: 'Aufräumen mit Warnungen',
    deleteFailed: 'Löschen fehlgeschlagen',
    recovery: 'Nach einem Neustart wieder gestartet',
    /** A run „Wiederanlauf" not made at the start of the app. */
    recoveryLater: 'Wieder gestartet, was ein Backup angehalten hatte',
    interrupted: (day: string, start: string) => `Backup unterbrochen – ${day} ab ${start}`,
    oneRun: (result: RunResult, day: string, start: string, end: string): string => {
      switch (result) {
        case 'ok': return `In Ordnung – ${day} ${start} bis ${end}`;
        case 'warning': return `Mit Warnungen – ${day} ${start} bis ${end}`;
        case 'error': return `Fehlgeschlagen – ${day} ${start} bis ${end}`;
        case 'cancelled': return `Abgebrochen – ${day} ${start} bis ${end}`;
        case 'interrupted': return `Unterbrochen – ${day} ab ${start}`;
      }
    },
    /** Several runs: the worst part (failed before warned). */
    manyRuns: (n: number, failed: number, warned: number) =>
      failed > 0 ? `${n} Backups, ${failed} fehlgeschlagen` : warned > 0 ? `${n} Backups, ${warned} mit Warnungen` : `${n} Backups, alle in Ordnung`,
    backOk: 'Wieder in Ordnung',
    done: (first: string) => `Erledigt – ${first}`,
    weekly: (health: Health): string => {
      switch (health) {
        case 'ok': return 'Wochenübersicht – alles gesichert';
        case 'waiting': return 'Wochenübersicht – noch nicht alles gesichert';
        case 'warning': return 'Wochenübersicht – Achtung';
        case 'error': return 'Wochenübersicht – Fehler';
        // The design names four; before the first backup the heading of the page.
        case 'idle': return 'Wochenübersicht – noch nichts gesichert';
      }
    },
    /** Yellow or red with no open reason that notifies (only no_target, nothing_on): neither „Achtung" nor „Fehler". */
    weeklyPlain: 'Wochenübersicht',
    test: 'Testnachricht',
  },
  /** Design 8.2: the headings of the sections, the line of the state and the last two lines. */
  section: {
    errors: 'Fehler:',
    warnings: 'Warnungen:',
    also: 'Außerdem:',
    done: 'Erledigt:',
    runs: 'Backups:',
    /** The start of the line of the state; compose.ts finds the line by it (STAND_PREFIXES), in either language. */
    standPrefix: 'Stand jetzt: ',
    stand: (health: Health, errors: number, warnings: number) => `Stand jetzt: ${standLine(health, errors, warnings)}`,
    appHint: 'Mehr siehst du in der App unter „Übersicht“ und „Protokoll“.',
    signature: (server: string) => `Backup auf ${server}`,
  },
  /** Design 8.2 „Sätze der Ereignisse". */
  event,
  /** A line under „Backups:" (Design 8.2 „Laufzeile"). */
  runLine: (run: RunLine): string => runLineText(run),
  /** A single run without reasons, as a whole sentence (Design 8.2). */
  singleRun: (run: RunLine): string => singleRunText(run),
  /**
   * The paragraph after a channel failed (Design 8.2 „Nach einem Ausfall"). `fromDay`, `toDay`: the day after a
   * preposition („heute", „gestern", „dem 3.12.", format.ts sinceDayWord).
   */
  outage: (fromDay: string, fromClock: string, toDay: string, toClock: string, n: number) =>
    `Zwischen ${fromDay} um ${fromClock} und ${toDay} um ${toClock} konnte die App ${n === 1 ? '1 Nachricht' : `${n} Nachrichten`} auf diesem Weg nicht zustellen. Im Protokoll steht, welche.`,
  /** Design 8.5. */
  weekly: {
    /** `day`: the Monday is today or yesterday (a catch-up the day after), else null. */
    period: (longDate: string, day: PeriodDay) =>
      day === null
        ? `Die 7 Tage bis Montag, ${longDate}, 08:00.`
        : `Die letzten 7 Tage bis ${day === 'today' ? 'heute' : 'gestern'}, Montag, ${longDate}, 08:00.`,
    runs: (n: number, counts: WeekCounts): string => {
      const parts = [
        counts.ok > 0 ? `${counts.ok} in Ordnung` : null,
        counts.warning > 0 ? `${counts.warning} mit Warnungen` : null,
        counts.error > 0 ? `${counts.error} fehlgeschlagen` : null,
        counts.cancelled > 0 ? `${counts.cancelled} abgebrochen` : null,
        counts.interrupted > 0 ? `${counts.interrupted} unterbrochen` : null,
      ].filter((part): part is string => part !== null);
      const how = counts.ok === n ? 'alle in Ordnung' : `davon ${parts.join(', ')}`;
      return `Backups: ${n}, ${how}. Neu gesichert: ${formatBytes(counts.newBytes)}.`;
    },
    noRuns: 'In dieser Woche lief kein Backup.',
    targets: 'Ziele:',
    /** `last`: day and clock of the last success, null without one; `free`, `total`: bytes, null when not known. */
    target: (name: string, last: { day: string; clock: string } | null, free: number | null, total: number | null): string => {
      const when = last === null ? 'noch nie gesichert' : `zuletzt gesichert ${last.day} um ${last.clock}`;
      const space = free === null ? '' : total === null ? `, frei ${formatBytes(free)}` : `, frei ${formatBytes(free)} von ${formatBytes(total)}`;
      return `${name}: ${when}${space}.`;
    },
    /**
     * Etappe 7, Design 4.9: the end of the line of a target, before its full stop (Aufgabe 9 appends it to `target`);
     * `longDate`: the day the last complete round began, null without one.
     */
    checked: (longDate: string | null): string => (longDate === null ? ', noch nicht geprüft' : `, geprüft am ${longDate}`),
    /** Review A2, Minor 3: the end of the line of a target whose check row says damaged, in place of `checked`. */
    checkDamaged: ', bei der Prüfung beschädigte Teile gefunden',
    enabled: (x: number, y: number) => `Eingeschaltet: ${x} von ${y} Einträgen.`,
    next: (day: string, clock: string) => `Nächstes Backup: ${day} um ${clock}.`,
    noPlan: 'Kein Backup geplant.',
  },
  /** Design 8.6. */
  test: {
    intro: (kind: NotifyChannelKind) =>
      `Diese Nachricht hast du unter „Einstellungen“ › „Benachrichtigungen“ mit „Test senden“ angefordert. Sie ist angekommen: ${
        kind === 'email' ? 'Die E-Mail-Benachrichtigungen funktionieren.'
          : kind === 'ha' ? 'Die Benachrichtigungen an Home Assistant funktionieren.' : `Die Benachrichtigungen über ${OVER_NAMES[kind]} funktionieren.`}`,
    /** The ticked choices in the order of the card; nothing ticked: `none`. */
    choices: (list: readonly NotifyChoice[]): string => {
      const ticked = CHOICE_ORDER.filter((choice) => list.includes(choice)).map((choice) => CHOICE_WORDS[choice]);
      return ticked.length === 0 ? testNone : `Du bekommst Nachrichten: ${joinNames(ticked)}.`;
    },
    none: testNone,
    off: 'Der Weg ist ausgeschaltet: Du bekommst keine Nachrichten, bis du ihn einschaltest.',
    more: (n: number) => `und ${n} weitere`,
  },
  /** Design 8.7: the line after the first five of a section, and the end of a cut message. */
  haMore: (n: number) => `– und ${n} weitere`,
  ellipsis: '…',
  /** The name of a target of Home Assistant in the list and on the card (Design 11.3). */
  haServiceLabel: (service: string): string => {
    if (service === 'persistent_notification') return 'Hinweis in Home Assistant';
    if (service.startsWith('mobile_app_')) return `Handy-App: ${service.slice('mobile_app_'.length).replaceAll('_', ' ')}`;
    return service;
  },
};

/** What a language has to say: the English one (texts.en.ts) is typed by this, so the compiler keeps both complete. */
export type NotifyTexts = typeof notifyTexts;
