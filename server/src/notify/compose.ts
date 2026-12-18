import type { Health, Lang, NotifyChannelKind, StatusReason } from '../api-types.ts';
import { HA_MESSAGE_MAX } from '../limits.ts';
import type { OutgoingMessage } from './channel.ts';
import { calendarDays, formatFor, type When } from './format.ts';
import { notifyTexts, type NotifyChoice, type NotifyTexts, type RunLine, type WeekCounts } from './texts.ts';
import { languageOfBody, notifyTextsFor } from './texts-lang.ts';

// How a message is put together (Design 8): subject, sections, the line of the state, the short form for Home Assistant.
// Only the words of texts.ts and format.ts; what goes into a message the notifier decides (notifier.ts). A message names
// entries and targets by their names only: never a path, an address of a target, a user name or a secret.

/** A run that is told as an event (Design 7.1); `day`: „heute", „gestern" or „am 3.12."; `start`: „03:12". */
export type NotifyEvent =
  | { kind: 'restore_failed'; level: 'error'; day: string; start: string }
  | { kind: 'prune_failed'; level: 'error'; target: string | null; day: string; start: string }
  | { kind: 'prune_warning'; level: 'warning'; target: string | null; day: string; start: string }
  | { kind: 'delete_failed'; level: 'error'; day: string; start: string }
  /** `atStart`: the run the app made at its start („Nach ihrem Neustart"); else one made later (a late start). */
  | { kind: 'recovery'; level: 'warning'; day: string; start: string; startFailed: boolean; atStart: boolean }
  | { kind: 'interrupted'; level: 'warning'; day: string; start: string };

/** What one evaluation tells one channel (Design 7.7). */
export interface StateInput {
  /** The language of the message, as stored when it is built; German without it. */
  lang?: Lang;
  server: string;
  now: Date;
  health: Health;
  /** Every open reason with notify true, told or not: the line of the state counts them (Design 8.2). */
  open: StatusReason[];
  /** The new reasons of this channel, ranked. */
  fresh: StatusReason[];
  events: NotifyEvent[];
  /** The told reasons that are gone, ranked. */
  done: StatusReason[];
  /** The backup runs, only where „nach jedem Backup" is ticked. */
  runs: RunLine[];
}

/**
 * One target in the weekly overview (Design 8.5); `last`: the newest success, null without one. `checkedAt` (Etappe 7,
 * its Design 4.9): the beginning of the last complete round of checking, null without one; left out, the line says
 * nothing of checking. `damaged` (review A2, Minor 3): the check row says damaged; the line then ends with
 * notifyTexts.weekly.checkDamaged in place of „geprüft am" or „noch nicht geprüft".
 */
export interface WeeklyTarget {
  name: string; last: When | null; freeBytes: number | null; totalBytes: number | null; checkedAt?: When | null; damaged?: boolean;
}

export interface WeeklyInput {
  lang?: Lang;
  server: string;
  now: Date;
  /** The Monday 08:00 the overview is for. */
  slot: Date;
  health: Health;
  open: StatusReason[];
  /** The backup runs of the 7 days, counted; `runs` 0: none ran. */
  runs: number;
  counts: WeekCounts;
  targets: WeeklyTarget[];
  enabled: number;
  items: number;
  /** The next backup; null without a plan. */
  next: When | null;
}

export interface TestInput {
  lang?: Lang;
  server: string;
  now: Date;
  kind: NotifyChannelKind;
  health: Health;
  open: StatusReason[];
  /** The ticked choices; `enabled` false: the channel is off. */
  enabled: boolean;
  choices: NotifyChoice[];
}

export interface Compose {
  state(input: StateInput): OutgoingMessage;
  weekly(input: WeeklyInput): OutgoingMessage;
  test(input: TestInput): OutgoingMessage;
}

/** Lines in a section of the short form, then „– und n weitere" (Design 8.7). */
const SHORT_LINES = 5;
const DASH = '– ';

const line = (text: string): string => `${DASH}${text}`;

/** The open reasons that notify, counted by level, for the line of the state. */
function countLevels(open: readonly StatusReason[]): { errors: number; warnings: number } {
  return {
    errors: open.filter((reason) => reason.notify && reason.level === 'error').length,
    warnings: open.filter((reason) => reason.notify && reason.level === 'warning').length,
  };
}

function standOf(x: NotifyTexts, health: Health, open: readonly StatusReason[]): string {
  const { errors, warnings } = countLevels(open);
  return x.section.stand(health, errors, warnings);
}

/**
 * The first sentence of a reason, without its full stop (Design 8.1, 1): up to the first full stop that a capital or an
 * opening quotation mark follows, so that „am 3.12. um 03:12" in a sentence is not cut.
 */
export function firstSentence(text: string): string {
  const end = /\.(?=\s+[A-ZÄÖÜ„‚“‘])/.exec(text);
  return end === null ? text.replace(/\.$/, '') : text.slice(0, end.index);
}

/** Whether the part „Fehler:" of the message names a start that failed (the addition of a run „Wiederanlauf" points there). */
function startFailureAbove(fresh: readonly StatusReason[]): boolean {
  return fresh.some((reason) => reason.code === 'container_start_failed' || reason.code === 'vm_start_failed');
}

function eventText(x: NotifyTexts, event: NotifyEvent, shownAbove: boolean): string {
  switch (event.kind) {
    case 'restore_failed': return x.event.restoreFailed(event.day, event.start);
    case 'prune_failed': return x.event.pruneFailed(event.target, event.day, event.start);
    case 'prune_warning': return x.event.pruneWarning(event.target, event.day, event.start);
    case 'delete_failed': return x.event.deleteFailed(event.day, event.start);
    case 'recovery':
      return event.atStart
        ? x.event.recovery(event.day, event.start, event.startFailed, shownAbove)
        : x.event.recoveryLater(event.day, event.start, event.startFailed, shownAbove);
    case 'interrupted': return x.event.interrupted(event.day, event.start);
  }
}

function eventSubject(x: NotifyTexts, event: NotifyEvent): string {
  const subject = x.subject;
  switch (event.kind) {
    case 'restore_failed': return subject.restoreFailed;
    case 'prune_failed': return subject.pruneFailed;
    case 'prune_warning': return subject.pruneWarning;
    case 'delete_failed': return subject.deleteFailed;
    case 'recovery': return event.atStart ? subject.recovery : subject.recoveryLater;
    case 'interrupted': return subject.interrupted(event.day, event.start);
  }
}

/** Design 8.1, the first rule that fits. */
function stateSubject(x: NotifyTexts, input: StateInput, done: readonly string[]): string {
  const prefix = x.subject.prefix(input.server);
  const first = input.fresh[0];
  if (first !== undefined) {
    const more = input.fresh.length - 1 + input.events.length;
    return `${prefix}${firstSentence(x.reason(first, input.now))}${more > 0 ? x.subject.more(more) : ''}`;
  }
  const event = input.events.find((one) => one.level === 'error') ?? input.events[0];
  if (event !== undefined) return `${prefix}${eventSubject(x, event)}`;
  if (input.runs.length === 1) {
    const run = input.runs[0]!;
    return `${prefix}${x.subject.oneRun(run.result, run.day, run.start, run.end)}`;
  }
  if (input.runs.length > 1) {
    const failed = input.runs.filter((run) => run.result === 'error').length;
    const warned = input.runs.filter((run) => run.result === 'warning').length;
    return `${prefix}${x.subject.manyRuns(input.runs.length, failed, warned)}`;
  }
  if (input.health === 'ok' || done.length === 0) return `${prefix}${x.subject.backOk}`;
  return `${prefix}${x.subject.done(done[0]!.replace(/\.$/, ''))}`;
}

interface Section { heading: string; lines: string[] }

/** At most SHORT_LINES lines, then „– und n weitere". */
function shortLines(x: NotifyTexts, lines: readonly string[]): string[] {
  if (lines.length <= SHORT_LINES) return lines.map(line);
  return [...lines.slice(0, SHORT_LINES).map(line), x.haMore(lines.length - SHORT_LINES)];
}

/**
 * Cut after the last whole line that fits into HA_MESSAGE_MAX characters together with „…" (Design 8.7). A single line
 * longer than that is cut inside.
 */
export function cutShort(text: string, max: number = HA_MESSAGE_MAX): string {
  if (text.length <= max) return text;
  const ellipsis = notifyTexts.ellipsis;
  const lines = text.split('\n');
  let kept = '';
  for (const one of lines) {
    const next = kept === '' ? one : `${kept}\n${one}`;
    if (next.length + 1 + ellipsis.length > max) break;
    kept = next;
  }
  if (kept === '') return `${text.slice(0, max - ellipsis.length)}${ellipsis}`;
  return `${kept.replace(/\n+$/, '')}\n${ellipsis}`;
}

function state(input: StateInput): OutgoingMessage {
  const x = notifyTextsFor(input.lang ?? 'de');
  const reason = (r: StatusReason) => x.reason(r, input.now);
  const doneLines = input.done.map((r) => x.done(r)).filter((text): text is string => text !== null);
  const sections: Section[] = [
    { heading: x.section.errors, lines: input.fresh.filter((r) => r.level === 'error').map(reason) },
    { heading: x.section.warnings, lines: input.fresh.filter((r) => r.level !== 'error').map(reason) },
    { heading: x.section.also, lines: input.events.map((event) => eventText(x, event, startFailureAbove(input.fresh))) },
    { heading: x.section.done, lines: doneLines },
  ].filter((section) => section.lines.length > 0);
  // A single run and nothing else: a whole sentence instead of „Backups:" (Design 8.2).
  const single = sections.length === 0 && input.runs.length === 1 ? x.singleRun(input.runs[0]!) : null;
  if (single === null && input.runs.length > 0) {
    sections.push({ heading: x.section.runs, lines: input.runs.map((run) => x.runLine(run)) });
  }
  const long = sections.map((section) => [section.heading, ...section.lines.map(line)].join('\n'));
  const short = sections.map((section) => [section.heading, ...shortLines(x, section.lines)].join('\n'));
  const head = single === null ? [] : [single];
  const tail = [standOf(x, input.health, input.open), x.section.appHint, x.section.signature(input.server)].join('\n');
  return {
    subject: stateSubject(x, input, doneLines),
    body: [...head, ...long, tail].join('\n\n'),
    shortBody: cutShort([...head, ...short].join('\n\n')),
  };
}

function weekly(input: WeeklyInput): OutgoingMessage {
  const lang = input.lang ?? 'de';
  const x = notifyTextsFor(lang);
  const f = formatFor(lang);
  const open = input.open.filter((reason) => reason.notify);
  const counted = countLevels(open);
  const plain = (input.health === 'warning' || input.health === 'error') && counted.errors === 0 && counted.warnings === 0;
  const subject = `${x.subject.prefix(input.server)}${plain ? x.subject.weeklyPlain : x.subject.weekly(input.health)}`;
  const slotDiff = calendarDays(input.slot, input.now);
  const reasons = open.map((reason) => x.reason(reason, input.now));
  const stand = standOf(x, input.health, open);
  const runs = input.runs === 0 ? x.weekly.noRuns : x.weekly.runs(input.runs, input.counts);
  const targets = input.targets.map((target) => x.weekly.target(
    target.name,
    target.last === null ? null : { day: f.dayWord(target.last, input.now), clock: f.formatTimeOfDay(target.last) },
    target.freeBytes,
    target.totalBytes,
  )).map((said, index) => {
    // Etappe 7: „, geprüft am …" or „, noch nicht geprüft" before the full stop of the line; a damage says so instead.
    const { checkedAt, damaged } = input.targets[index]!;
    if (damaged === true) return `${said.slice(0, -1)}${x.weekly.checkDamaged}.`;
    if (checkedAt === undefined) return said;
    return `${said.slice(0, -1)}${x.weekly.checked(checkedAt === null ? null : f.longDate(checkedAt))}.`;
  });
  const next = input.next === null
    ? x.weekly.noPlan
    : x.weekly.next(f.dayWord(input.next, input.now), f.formatTimeOfDay(input.next));
  const paragraphs = [
    x.weekly.period(f.longDate(input.slot), slotDiff === 0 ? 'today' : slotDiff === 1 ? 'yesterday' : null),
    [stand, ...reasons.map(line)].join('\n'),
    runs,
    ...(targets.length === 0 ? [] : [[x.weekly.targets, ...targets.map(line)].join('\n')]),
    [
      `${x.weekly.enabled(input.enabled, input.items)} ${next}`,
      x.section.appHint,
      x.section.signature(input.server),
    ].join('\n'),
  ];
  return {
    subject,
    body: paragraphs.join('\n\n'),
    shortBody: cutShort([[stand, ...shortLines(x, reasons)].join('\n'), runs].join('\n\n')),
  };
}

function test(input: TestInput): OutgoingMessage {
  const x = notifyTextsFor(input.lang ?? 'de');
  const open = input.open.filter((reason) => reason.notify);
  const shown = open.slice(0, SHORT_LINES).map((reason) => line(x.reason(reason, input.now)));
  if (open.length > SHORT_LINES) shown.push(line(x.test.more(open.length - SHORT_LINES)));
  const choices = input.enabled ? x.test.choices(input.choices) : x.test.off;
  const paragraphs = [x.test.intro(input.kind), [standOf(x, input.health, open), ...shown].join('\n')];
  return {
    subject: `${x.subject.prefix(input.server)}${x.subject.test}`,
    body: [...paragraphs, [choices, x.section.signature(input.server)].join('\n')].join('\n\n'),
    shortBody: cutShort([...paragraphs, choices].join('\n\n')),
  };
}

/**
 * The paragraph after given-up messages (Design 8.2 „Nach einem Ausfall"): between the first and the last give-up, in
 * `lang` (the language of the message it goes into; German without one).
 */
export function outageParagraph(from: When, to: When, n: number, now: When, lang: Lang = 'de'): string {
  const f = formatFor(lang);
  return notifyTextsFor(lang).outage(f.sinceDayWord(from, now), f.formatTimeOfDay(from), f.sinceDayWord(to, now), f.formatTimeOfDay(to), n);
}

/**
 * The message with the paragraph of an outage: before the line of the state in the body, at the end of the short form.
 * The line is found in either language (a message that waited in the outbox keeps the language it was built in, R8).
 */
export function withOutage(message: OutgoingMessage, paragraph: string): OutgoingMessage {
  const lang = languageOfBody(message.body);
  const at = lang === null ? -1 : message.body.indexOf(`\n\n${notifyTextsFor(lang).section.standPrefix}`);
  const body = at < 0
    ? `${message.body}\n\n${paragraph}`
    : `${message.body.slice(0, at)}\n\n${paragraph}${message.body.slice(at)}`;
  return { subject: message.subject, body, shortBody: cutShort(`${message.shortBody}\n\n${paragraph}`) };
}

/** The real composer; the notifier takes it unless a test gives another. */
export const compose: Compose = { state, weekly, test };
