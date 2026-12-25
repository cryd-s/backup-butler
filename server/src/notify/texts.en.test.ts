import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StatusReason } from '../api-types.ts';
import { keyOf, REASONS } from '../status/view.ts';
import { compose, firstSentence, outageParagraph, withOutage, type StateInput, type WeeklyInput } from './compose.ts';
import { formatEn, formatFor } from './format.ts';
import { notifyTexts, type RunLine } from './texts.ts';
import { notifyTextsEn } from './texts.en.ts';
import { languageOfBody, notifyTextsFor } from './texts-lang.ts';

// Times only through the local constructor: Monday, 14 December 2026, 08:00 in every time zone.
const NOW = new Date(2026, 11, 14, 8, 0);
const x = notifyTextsEn;

// Private words (a name, a folder of the owner) are not written into the code: they lie in a file of the private
// repository that the public copy does not carry. Where that file is missing, this check has nothing to do.
const privateWordsFile = join(import.meta.dirname, '..', '..', '..', 'store', 'private', 'deny-words.txt');
const privateWords = existsSync(privateWordsFile)
  ? readFileSync(privateWordsFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .flatMap((line): { word: string; pattern?: RegExp }[] => {
        // `=word` counts only as a whole word (no letter before or after), as in ci/export-public.mjs.
        if (!line.startsWith('=')) return [{ word: line }];
        const whole = line.slice(1).trim();
        if (whole === '') return [];
        return [{ word: whole, pattern: new RegExp(`(?<!\\p{L})${whole.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'iu') }];
      })
  : [];
const privateWordsIn = (text: string): string[] =>
  privateWords.filter(({ word, pattern }) => (pattern ? pattern.test(text) : text.toLowerCase().includes(word))).map(({ word }) => word);

type Code = StatusReason['code'];
function reason<C extends Code>(code: C, fields: Omit<Extract<StatusReason, { code: C }>, 'key' | 'level' | 'notify' | 'code'>): StatusReason {
  const parts = fields as { itemId?: string; targetId?: string; channel?: string };
  return {
    code, ...fields, key: keyOf(code, { itemId: parts.itemId, targetId: parts.targetId, channel: parts.channel }),
    level: REASONS[code].level, notify: REASONS[code].notify,
  } as StatusReason;
}

const failed = reason('failed', { itemId: 'i1', item: 'Photos', targetId: 't1', target: 'OneDrive', copy: false });
const failedDocs = reason('failed', { itemId: 'i2', item: 'Documents', targetId: 't1', target: 'OneDrive', copy: false });
const almostFull = reason('almost_full', { targetId: 't2', target: 'Local drive', freeBytes: 380e9, totalBytes: 4e12 });
const noTarget = reason('no_target', { itemId: 'i4', item: 'Movies' });

function state(patch: Partial<StateInput>): StateInput {
  return { lang: 'en', server: 'tower', now: NOW, health: 'error', open: [], fresh: [], events: [], done: [], runs: [], ...patch };
}

function run(patch: Partial<RunLine>): RunLine {
  return {
    result: 'ok', trigger: 'schedule', scope: null, scopeName: null, day: 'today', start: '03:00', end: '03:40',
    itemCount: 12, newBytes: 1.2e9, errorNames: [], warningNames: [], ...patch,
  };
}

describe('the English shapes of dates, times and sizes (R11)', () => {
  it('say 3 Dec, 14:05, a decimal point and the days in English', () => {
    const now = new Date(2026, 11, 10, 9, 30);
    expect(formatEn.dayWord(new Date(2026, 11, 10, 3, 12), now)).toBe('today');
    expect(formatEn.dayWord(new Date(2026, 11, 9, 23, 5), now)).toBe('yesterday');
    expect(formatEn.dayWord(new Date(2026, 11, 3, 23, 5), now)).toBe('on 3 Dec');
    expect(formatEn.sinceDayWord(new Date(2026, 11, 3, 23, 5), now)).toBe('3 Dec');
    expect(formatEn.sinceDayWord(new Date(2026, 11, 9, 1, 0), now)).toBe('yesterday');
    expect(formatEn.longDate(new Date(2026, 11, 14, 8, 0))).toBe('14 Dec');
    expect(formatEn.formatTimeOfDay(new Date(2026, 11, 10, 14, 5))).toBe('14:05');
    expect(formatEn.formatBytes(1_200_000_000)).toBe('1.2 GB');
    expect(formatEn.formatBytes(380_000_000_000)).toBe('380 GB');
    expect(formatEn.formatBytes(4_000_000_000_000)).toBe('4 TB');
    expect([0, 1, 2, 30].map(formatEn.sinceDay)).toEqual(['since today', 'since yesterday', 'for 2 days', 'for 30 days']);
    expect([0, 1, 2].map(formatEn.dueDay)).toEqual(['today', 'yesterday', '2 days ago']);
  });

  it('formatFor picks German unless English is asked for', () => {
    expect(formatFor('de').dayWord(NOW, NOW)).toBe('heute');
    expect(formatFor('en').dayWord(NOW, NOW)).toBe('today');
  });
});

/** Every text of the English object, with what its functions say for 0, 1, 2 and many. */
function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'function') return [];
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(textsOf);
  return [];
}

function allEnglish(): string[] {
  const reasons: StatusReason[] = [
    reason('vm_restore_incomplete', { itemId: 'i', name: 'N' }), reason('container_start_failed', { itemId: 'i', name: 'N' }),
    reason('vm_start_failed', { itemId: 'i', name: 'N' }),
    reason('signin_expired', { targetId: 't', target: 'T', targetKind: 'onedrive' }), reason('signin_expired', { targetId: 't', target: 'T', targetKind: 'gdrive' }),
    reason('target_refused', { targetId: 't', target: 'T', why: 'auth' }), reason('target_refused', { targetId: 't', target: 'T', why: 's3' }),
    reason('target_refused', { targetId: 't', target: 'T', why: 'host_key' }),
    ...[0, 1, 2, 9].flatMap((days) => [
      reason('target_unreachable', { targetId: 't', target: 'T', days }), reason('usb_missing', { targetId: 't', target: 'T', days }),
      reason('never_backed_up', { itemId: 'i', item: 'I', targetId: 't', target: 'T', days }),
      reason('overdue', { itemId: 'i', item: 'I', targetId: 't', target: 'T', days }),
      reason('upload_stalled', { itemId: 'i', item: 'I', targetId: 't', target: 'T', days, copy: false, vm: false }),
      reason('upload_stalled', { itemId: 'i', item: 'I', targetId: 't', target: 'T', days, copy: true, vm: true }),
      reason('upload_stalled', { itemId: 'i', item: 'I', targetId: 't', target: 'T', days, copy: true, vm: false }),
      reason('notify_failing', { channel: 'email', days }), reason('notify_failing', { channel: 'ha', days }),
      reason('notify_failing', { channel: 'telegram', days }),
      reason('check_failed', { targetId: 't', target: 'T', days }), reason('trial_failed', { targetId: 't', target: 'T', days }), reason('prune_failing', { targetId: 't', target: 'T', days }),
      reason('app_settings_failing', { targetId: 't', target: 'T', days }), reason('check_overdue', { targetId: 't', target: 'T', days }),
    ]),
    reason('failed', { itemId: 'i', item: 'I', targetId: 't', target: 'T', copy: false }), reason('failed', { itemId: 'i', item: 'I', targetId: 't', target: 'T', copy: true }),
    reason('docker_unreachable', {}), reason('libvirt_unreachable', {}), almostFull,
    reason('container_gone', { itemId: 'i', name: 'N' }), reason('vm_gone', { itemId: 'i', name: 'N' }),
    reason('source_missing', { itemId: 'i', item: 'I' }), reason('shrunk', { itemId: 'i', item: 'I' }), reason('unreadable', { itemId: 'i', item: 'I' }),
    reason('grown', { itemId: 'i', item: 'I', targetId: 't', target: 'T', newBytes: 5_000_000_000, usualBytes: 1_000_000 }),
    reason('slow', { itemId: 'i', item: 'I', targetId: 't', target: 'T', times: 4 }),
    reason('pair_warning', { itemId: 'i', item: 'I', targetId: 't', target: 'T' }), reason('run_warning', { runId: 'r', at: NOW.toISOString() }),
    reason('container_paused', { itemId: 'i', name: 'N' }), reason('vm_paused', { itemId: 'i', name: 'N' }), noTarget,
    reason('nothing_on', {}),
    reason('setup_no_target', { areas: ['folders'] }), reason('setup_no_target', { areas: ['docker'] }), reason('setup_no_target', { areas: ['vms'] }),
    reason('setup_none_ticked', { areas: ['folders'] }), reason('setup_none_ticked', { areas: ['docker'] }), reason('setup_none_ticked', { areas: ['vms'] }),
    reason('target_taken_over', { targetId: 't', target: 'T', at: NOW.toISOString() }), reason('other_writer', { targetId: 't', target: 'T', at: NOW.toISOString() }),
  ];
  const lines: string[] = [];
  for (const one of reasons) {
    lines.push(x.reason(one, NOW));
    const done = x.done(one);
    if (done !== null) lines.push(done);
  }
  const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'];
  for (const result of ['ok', 'warning', 'error', 'cancelled', 'interrupted'] as const) {
    for (const trigger of ['schedule', 'manual', 'resume'] as const) {
      for (const itemCount of [1, 2]) {
        for (const list of [[], ['A'], names]) {
          const one = run({ result, trigger, itemCount, scope: 'item', scopeName: 'S', errorNames: list, warningNames: list });
          lines.push(x.runLine(one), x.singleRun(one), x.runLine({ ...one, scope: 'target' }), x.runLine({ ...one, scope: null }));
        }
      }
    }
    lines.push(x.subject.oneRun(result, 'today', '03:00', '03:40'));
  }
  for (const health of ['ok', 'waiting', 'warning', 'error', 'idle'] as const) {
    lines.push(x.subject.weekly(health));
    for (const [errors, warnings] of [[0, 0], [1, 0], [2, 0], [0, 1], [0, 2], [1, 1], [2, 3]] as const) lines.push(x.section.stand(health, errors, warnings));
  }
  for (const n of [1, 2, 7]) {
    lines.push(x.subject.more(n), x.subject.manyRuns(n, 1, 0), x.subject.manyRuns(n, 0, 1), x.subject.manyRuns(n, 0, 0), x.haMore(n), x.test.more(n),
      x.outage('today', '03:12', '3 Dec', '04:00', n), x.weekly.enabled(n, n), x.weekly.enabled(0, n));
  }
  for (const [startFailed, shownAbove] of [[false, false], [true, false], [true, true]] as const) {
    for (const target of [null, 'T']) lines.push(x.event.pruneFailed(target, 'today', '03:00'), x.event.pruneWarning(target, 'on 3 Dec', '03:00'));
    lines.push(x.event.recovery('today', '03:00', startFailed, shownAbove), x.event.recoveryLater('today', '03:00', startFailed, shownAbove));
  }
  lines.push(x.event.restoreFailed('today', '03:00'), x.event.deleteFailed('today', '03:00'), x.event.interrupted('today', '03:00'),
    x.subject.interrupted('today', '03:00'), x.subject.done('First'));
  for (const kind of ['email', 'ha', 'telegram'] as const) lines.push(x.test.intro(kind));
  lines.push(x.test.choices([]), x.test.choices(['onErrors']), x.test.choices(['onErrors', 'onWarnings', 'afterRuns', 'weekly']));
  lines.push(x.weekly.period('14 Dec', null), x.weekly.period('14 Dec', 'today'), x.weekly.period('14 Dec', 'yesterday'));
  lines.push(
    x.weekly.runs(3, { ok: 3, warning: 0, error: 0, cancelled: 0, interrupted: 0, newBytes: 1e9 }),
    x.weekly.runs(5, { ok: 1, warning: 1, error: 1, cancelled: 1, interrupted: 1, newBytes: 0 }),
    x.weekly.target('T', null, null, null), x.weekly.target('T', { day: 'today', clock: '03:00' }, 5e9, null),
    x.weekly.target('T', { day: 'on 3 Dec', clock: '03:00' }, 5e9, 1e12), x.weekly.checked(null), x.weekly.checked('9 Dec'),
    x.weekly.next('today', '03:00'), x.haServiceLabel('persistent_notification'), x.haServiceLabel('mobile_app_my_phone'),
  );
  return [...lines, ...textsOf(x)];
}

describe('the English texts of the messages follow the rules of the page', () => {
  const texts = allEnglish();

  it('has texts', () => {
    expect(texts.length).toBeGreaterThan(500);
  });

  it('leaves no German letter and no German word', () => {
    const GERMAN_WORDS = [
      'der', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'einen', 'einem', 'einer', 'für', 'mit', 'auf', 'wird', 'werden', 'wurde',
      'noch', 'kein', 'keine', 'oder', 'aber', 'auch', 'bei', 'nach', 'von', 'zum', 'zur', 'sich', 'sind', 'haben', 'kann', 'wenn',
      'dann', 'dass', 'nur', 'schon', 'hier', 'dort', 'alle', 'alles', 'mehr', 'bitte', 'heute', 'gestern', 'morgen', 'seit', 'vor',
      'über', 'unter', 'ohne', 'weil', 'damit', 'dieser', 'diese', 'dieses', 'dein', 'deine', 'du', 'wir', 'ihr',
    ];
    const word = new RegExp(
      `(?<![\\p{L}\\p{N}])(?:${GERMAN_WORDS.flatMap((one) => [one, one[0]!.toUpperCase() + one.slice(1)]).join('|')})(?![\\p{L}\\p{N}])`, 'u',
    );
    expect(word.test('Das Backup ist fertig.')).toBe(true);
    expect(texts.filter((text) => /[äöüÄÖÜß]/.test(text) || word.test(text))).toEqual([]);
  });

  it('uses none of the forbidden words, in singular or plural', () => {
    const forbidden = [
      /repositor(?:y|ies)/i, /backends?/i, /snapshots?/i, /retentions?/i, /(?:policy|policies)/i, /prunes?/i,
    ].map((pattern) => new RegExp(`(?<![\\p{L}\\p{N}])${pattern.source}(?![\\p{L}\\p{N}])`, 'iu'));
    expect(forbidden[2]!.test('Two Snapshots')).toBe(true);
    expect(texts.filter((text) => forbidden.some((pattern) => pattern.test(text)))).toEqual([]);
  });

  it('writes English quotation marks, never the German ones', () => {
    expect(texts.filter((text) => /[„‚]/.test(text))).toEqual([]);
    expect(texts.some((text) => text.includes('“'))).toBe(true);
  });

  it('keeps nothing personal', () => {
    expect(texts.filter((text) => /cryd/i.test(text) || privateWordsIn(text).length > 0)).toEqual([]);
  });

  it('has the same keys as the German texts and the same answers about what is not said', () => {
    expect(Object.keys(notifyTextsEn).sort()).toEqual(Object.keys(notifyTexts).sort());
    // The reasons without a sentence of „done" are the same in both languages.
    for (const one of [noTarget, reason('other_writer', { targetId: 't', target: 'T', at: NOW.toISOString() }), failed]) {
      expect(notifyTextsEn.done(one) === null).toBe(notifyTexts.done(one) === null);
    }
  });
});

describe('plural and singular in English', () => {
  it('says 1 item and 2 items, 1 error and 2 errors, 1 message and 2 messages, 1 day and 2 days', () => {
    expect(x.runLine(run({ itemCount: 1 }))).toContain('1 item, ');
    expect(x.runLine(run({ itemCount: 2 }))).toContain('2 items, ');
    expect(x.section.stand('error', 1, 0)).toBe('Status now: 1 error open.');
    expect(x.section.stand('error', 2, 0)).toBe('Status now: 2 errors open.');
    expect(x.section.stand('error', 0, 1)).toBe('Status now: 1 warning open.');
    expect(x.section.stand('error', 1, 2)).toBe('Status now: 1 error and 2 warnings open.');
    expect(x.section.stand('warning', 0, 0)).toBe('Status now: No errors and no warnings open.');
    expect(x.outage('today', '03:12', 'yesterday', '04:00', 1)).toContain('deliver 1 message this way');
    expect(x.outage('today', '03:12', 'yesterday', '04:00', 2)).toContain('deliver 2 messages this way');
    expect(x.reason(reason('overdue', { itemId: 'i', item: 'Photos', targetId: 't', target: 'NAS', days: 1 }), NOW))
      .toBe('Photos hasn’t been backed up to NAS for 1 day.');
    expect(x.reason(reason('overdue', { itemId: 'i', item: 'Photos', targetId: 't', target: 'NAS', days: 2 }), NOW))
      .toBe('Photos hasn’t been backed up to NAS for 2 days.');
    expect(x.reason(reason('target_unreachable', { targetId: 't', target: 'NAS', days: 0 }), NOW)).toContain('unreachable since today.');
    expect(x.reason(reason('target_unreachable', { targetId: 't', target: 'NAS', days: 1 }), NOW)).toContain('unreachable since yesterday.');
    expect(x.weekly.enabled(1, 1)).toBe('Turned on: 1 of 1 item.');
    expect(x.weekly.enabled(2, 5)).toBe('Turned on: 2 of 5 items.');
    expect(x.subject.more(1)).toBe(' (and 1 more)');
    expect(x.test.choices(['onErrors', 'afterRuns', 'weekly']))
      .toBe('You get messages: on errors, after every backup and a weekly summary on Mondays.');
  });

  it('names at most ten names of a run, then „and n more"', () => {
    const names = Array.from({ length: 12 }, (_, i) => `N${i + 1}`);
    expect(x.runLine(run({ result: 'error', errorNames: names }))).toContain('N10 and 2 more.');
    expect(x.runLine(run({ result: 'error', errorNames: ['A', 'B'] }))).toContain('Not backed up: A, B.');
  });
});

describe('compose in English', () => {
  it('a message with one new reason: subject, sections, line of the state, signature', () => {
    const message = compose.state(state({ health: 'error', open: [failed], fresh: [failed] }));
    expect(message.subject).toBe('Backup on tower: Photos wasn’t backed up to OneDrive');
    expect(message.body).toBe([
      'Errors:\n– Photos wasn’t backed up to OneDrive. The log says what happened.',
      'Status now: 1 error open.\nYou can see more in the app under “Overview” and “Log”.\nBackup on tower',
    ].join('\n\n'));
    expect(message.shortBody).toBe('Errors:\n– Photos wasn’t backed up to OneDrive. The log says what happened.');
  });

  it('several reasons and an event: „and n more" in the subject, five lines in the short form, then „and n more"', () => {
    const many = Array.from({ length: 7 }, (_, i) => reason('failed', { itemId: `i${i}`, item: `Item ${i}`, targetId: 't1', target: 'OneDrive', copy: false }));
    const message = compose.state(state({
      open: many, fresh: many,
      events: [{ kind: 'prune_failed', level: 'error', target: 'NAS', day: 'on 3 Dec', start: '02:00' }],
    }));
    expect(message.subject).toBe('Backup on tower: Item 0 wasn’t backed up to OneDrive (and 7 more)');
    expect(message.body).toContain('Also:\n– Cleaning up NAS on 3 Dec at 02:00 failed. The log says what happened.');
    expect(message.shortBody).toContain('– and 2 more');
    expect(message.body.split('\n\n').at(-1)).toBe(
      'Status now: 7 errors open.\nYou can see more in the app under “Overview” and “Log”.\nBackup on tower',
    );
  });

  it('a night with one backup: a whole sentence and a subject; with several: lines under „Backups:"', () => {
    const one = compose.state(state({ health: 'ok', runs: [run({})] }));
    expect(one.subject).toBe('Backup on tower: OK – today 03:00 to 03:40');
    expect(one.body.split('\n\n')[0]).toBe('The scheduled backup today from 03:00 to 03:40 is OK. 12 items, 1.2 GB newly backed up.');
    const two = compose.state(state({
      health: 'ok', runs: [run({ scope: 'item', scopeName: 'Photos', trigger: 'manual' }), run({ result: 'error', errorNames: ['Photos'] })],
    }));
    expect(two.subject).toBe('Backup on tower: 2 backups, 1 failed');
    expect(two.body).toContain('Backups:\n– today 03:00 to 03:40, manually for Photos: OK. 12 items, 1.2 GB new.');
    expect(two.body).toContain('– today 03:00 to 03:40, scheduled: failed. Not backed up: Photos.');
  });

  it('Done: and the subject of a message that only says what is fine again', () => {
    const message = compose.state(state({ health: 'warning', done: [failed], open: [noTarget] }));
    expect(message.subject).toBe('Backup on tower: Done – Photos is backed up to OneDrive again');
    expect(message.body).toContain('Done:\n– Photos is backed up to OneDrive again.');
    expect(message.body).toContain('Status now: No errors and no warnings open.');
    const ok = compose.state(state({ health: 'ok', done: [failed] }));
    expect(ok.subject).toBe('Backup on tower: OK again');
  });

  it('the first sentence stops at a capital or an English opening quotation mark, not at „on 3 Dec at 03:12"', () => {
    expect(firstSentence('The backup on 3 Dec at 03:12 had warnings. The log says which.')).toBe('The backup on 3 Dec at 03:12 had warnings');
    expect(firstSentence('Name. “Quoted” goes on.')).toBe('Name');
  });

  it('the test message in English', () => {
    const message = compose.test({
      lang: 'en', server: 'tower', now: NOW, kind: 'email', health: 'error', open: [failed], enabled: true, choices: ['onErrors'],
    });
    expect(message.subject).toBe('Backup on tower: Test message');
    expect(message.body).toContain('“Settings” › “Notifications” with “Send test”. It arrived: Email notifications work.');
    expect(message.body).toContain('You get messages: on errors.\nBackup on tower');
    const off = compose.test({ lang: 'en', server: 'tower', now: NOW, kind: 'ha', health: 'ok', open: [], enabled: false, choices: [] });
    expect(off.body).toContain('This channel is turned off');
  });

  it('without a language everything stays German', () => {
    const message = compose.state({ ...state({ health: 'error', open: [failed], fresh: [failed] }), lang: undefined });
    expect(message.subject).toBe('Backup auf tower: Photos wurde nicht zu OneDrive gesichert');
    expect(message.body).toContain('Stand jetzt: 1 Fehler offen.');
  });
});

describe('the weekly overview in English', () => {
  const weekly = (patch: Partial<WeeklyInput>): WeeklyInput => ({
    lang: 'en', server: 'tower', now: new Date(2026, 11, 14, 8, 5), slot: NOW, health: 'ok', open: [], runs: 0,
    counts: { ok: 0, warning: 0, error: 0, cancelled: 0, interrupted: 0, newBytes: 0 }, targets: [], enabled: 0, items: 0, next: null, ...patch,
  });

  it('with zero entries: no run, no destinations, nothing scheduled', () => {
    const message = compose.weekly(weekly({}));
    expect(message.subject).toBe('Backup on tower: Weekly summary – everything backed up');
    expect(message.body).toBe([
      'The last 7 days up to today, Monday, 14 Dec, 08:00.',
      'Status now: Everything is backed up.',
      'No backup ran this week.',
      'Turned on: 0 of 0 items. No backup scheduled.\nYou can see more in the app under “Overview” and “Log”.\nBackup on tower',
    ].join('\n\n'));
  });

  it('with runs, destinations, a check and the next backup', () => {
    const message = compose.weekly(weekly({
      now: new Date(2026, 11, 15, 9, 0), health: 'error', open: [failed, failedDocs], runs: 5,
      counts: { ok: 3, warning: 1, error: 1, cancelled: 0, interrupted: 0, newBytes: 48_250_000_000 },
      targets: [
        { name: 'OneDrive', last: new Date(2026, 11, 14, 3, 0), freeBytes: 380e9, totalBytes: 4e12, checkedAt: new Date(2026, 11, 9, 4, 0) },
        { name: 'NAS', last: null, freeBytes: null, totalBytes: null, checkedAt: null },
        { name: 'Drive', last: new Date(2026, 11, 3, 3, 0), freeBytes: 5e9, totalBytes: null, damaged: true },
      ],
      enabled: 1, items: 1, next: new Date(2026, 11, 16, 3, 0),
    }));
    expect(message.subject).toBe('Backup on tower: Weekly summary – error');
    expect(message.body).toContain('The last 7 days up to yesterday, Monday, 14 Dec, 08:00.');
    expect(message.body).toContain('Backups: 5, of which 3 OK, 1 with warnings, 1 failed. Newly backed up: 48 GB.');
    expect(message.body).toContain('– OneDrive: last backed up yesterday at 03:00, 380 GB of 4 TB free, checked on 9 Dec.');
    expect(message.body).toContain('– NAS: never backed up, not checked yet.');
    expect(message.body).toContain('– Drive: last backed up on 3 Dec at 03:00, 5 GB free, damaged parts found by the check.');
    expect(message.body).toContain('Turned on: 1 of 1 item. Next backup on 16 Dec at 03:00.');
    expect(message.body).toContain('Status now: 2 errors open.');
  });

  it('a Monday three days back says no „today"', () => {
    const message = compose.weekly(weekly({ now: new Date(2026, 11, 17, 9, 0) }));
    expect(message.body.split('\n\n')[0]).toBe('The 7 days up to Monday, 14 Dec, 08:00.');
  });
});

describe('an outage across languages (R8)', () => {
  const NOON = new Date(2026, 11, 14, 12, 0);

  it('the paragraph of an English message is English and goes before the line of the state', () => {
    const message = compose.state(state({ health: 'error', open: [failed], fresh: [failed] }));
    expect(languageOfBody(message.body)).toBe('en');
    const paragraph = outageParagraph(new Date(2026, 11, 3, 4, 12), NOON, 2, NOON, 'en');
    expect(paragraph).toBe('Between 3 Dec at 04:12 and today at 12:00, the app couldn’t deliver 2 messages this way. The log says which.');
    const said = withOutage(message, paragraph);
    expect(said.body).toContain(`${paragraph}\n\nStatus now: 1 error open.`);
    expect(said.shortBody.endsWith(paragraph)).toBe(true);
  });

  it('a German message that waited keeps German, whatever language is stored now', () => {
    const message = compose.state({ ...state({ health: 'error', open: [failed], fresh: [failed] }), lang: 'de' });
    expect(languageOfBody(message.body)).toBe('de');
    const paragraph = outageParagraph(new Date(2026, 11, 3, 4, 12), NOON, 1, NOON, 'de');
    expect(paragraph).toBe('Zwischen dem 3.12. um 04:12 und heute um 12:00 konnte die App 1 Nachricht auf diesem Weg nicht zustellen. Im Protokoll steht, welche.');
    const said = withOutage(message, paragraph);
    expect(said.body).toContain(`${paragraph}\n\nStand jetzt: 1 Fehler offen.`);
  });

  it('a body without a line of the state gets the paragraph at the end; languageOfBody says null', () => {
    expect(languageOfBody('Text only')).toBeNull();
    expect(withOutage({ subject: 's', body: 'Text only', shortBody: 'Kurz' }, 'P').body).toBe('Text only\n\nP');
  });

  it('the language chosen picks the texts', () => {
    expect(notifyTextsFor('en')).toBe(notifyTextsEn);
    expect(notifyTextsFor('de')).toBe(notifyTexts);
  });
});
