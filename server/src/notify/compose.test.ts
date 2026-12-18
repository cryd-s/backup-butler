import { describe, expect, it } from 'vitest';
import type { StatusReason } from '../api-types.ts';
import { keyOf, REASONS } from '../status/view.ts';
import { compose, cutShort, firstSentence, outageParagraph, withOutage, type StateInput } from './compose.ts';
import { notifyTexts, type RunLine } from './texts.ts';

// Times only through the local constructor: Monday, 14 December 2026, 08:00 in every time zone.
const NOW = new Date(2026, 11, 14, 8, 0);
const DASH = '– ';
const HINT = notifyTexts.section.appHint;

type Code = StatusReason['code'];
/** A reason as the state of the server gives it; level and notify from the table of ranks. */
function reason<C extends Code>(code: C, fields: Omit<Extract<StatusReason, { code: C }>, 'key' | 'level' | 'notify' | 'code'>): StatusReason {
  const parts = fields as { itemId?: string; targetId?: string; channel?: string };
  return {
    code, ...fields, key: keyOf(code, { itemId: parts.itemId, targetId: parts.targetId, channel: parts.channel }),
    level: REASONS[code].level, notify: REASONS[code].notify,
  } as StatusReason;
}

const failed = reason('failed', { itemId: 'i1', item: 'Fotos', targetId: 't1', target: 'OneDrive', copy: false });
const failedDocs = reason('failed', { itemId: 'i2', item: 'Dokumente', targetId: 't1', target: 'OneDrive', copy: false });
const almostFull = reason('almost_full', { targetId: 't2', target: 'Lokale Platte', freeBytes: 380e9, totalBytes: 4e12 });
const overdue = reason('overdue', { itemId: 'i3', item: 'Musik', targetId: 't2', target: 'Lokale Platte', days: 3 });
const noTarget = reason('no_target', { itemId: 'i4', item: 'Filme' });

function input(patch: Partial<StateInput>): StateInput {
  return { server: 'tower', now: NOW, health: 'error', open: [], fresh: [], events: [], done: [], runs: [], ...patch };
}

function run(patch: Partial<RunLine>): RunLine {
  return {
    result: 'ok', trigger: 'schedule', scope: null, scopeName: null, day: 'heute', start: '03:00', end: '03:40',
    itemCount: 12, newBytes: 1.2e9, errorNames: [], warningNames: [], ...patch,
  };
}

describe('compose.state', () => {
  it('subject rule 1: the first sentence of the highest new reason, and „und n weitere" for more reasons and events', () => {
    expect(compose.state(input({ open: [failed], fresh: [failed] })).subject).toBe('Backup auf tower: Fotos wurde nicht zu OneDrive gesichert');
    const event = { kind: 'delete_failed', level: 'error', day: 'heute', start: '02:00' } as const;
    expect(compose.state(input({ open: [failed, almostFull], fresh: [failed, almostFull], events: [event] })).subject)
      .toBe('Backup auf tower: Fotos wurde nicht zu OneDrive gesichert (und 2 weitere)');
    // A full stop inside a day („am 3.12. um") does not end the sentence.
    const runWarning = reason('run_warning', { runId: 'r1', at: new Date(2026, 11, 3, 3, 12).toISOString() });
    expect(firstSentence(notifyTexts.reason(runWarning, NOW)))
      .toBe('Beim Backup am 3.12. um 03:12 gab es Warnungen, die keinen einzelnen Eintrag betreffen, etwa beim Aufräumen');
    expect(compose.state(input({ health: 'warning', open: [almostFull], fresh: [almostFull] })).subject)
      .toBe('Backup auf tower: Auf Lokale Platte sind nur noch 380 GB von 4 TB frei');
  });

  it('subject rule 2: an event of the level error or warning, an error first', () => {
    const subject = (events: StateInput['events']) => compose.state(input({ events })).subject;
    expect(subject([{ kind: 'restore_failed', level: 'error', day: 'heute', start: '10:00' }])).toBe('Backup auf tower: Zurückholen fehlgeschlagen');
    expect(subject([{ kind: 'prune_failed', level: 'error', target: 'NAS', day: 'heute', start: '10:00' }])).toBe('Backup auf tower: Aufräumen fehlgeschlagen');
    expect(subject([{ kind: 'prune_warning', level: 'warning', target: null, day: 'heute', start: '10:00' }])).toBe('Backup auf tower: Aufräumen mit Warnungen');
    expect(subject([{ kind: 'delete_failed', level: 'error', day: 'heute', start: '10:00' }])).toBe('Backup auf tower: Löschen fehlgeschlagen');
    expect(subject([{ kind: 'recovery', level: 'warning', day: 'heute', start: '10:00', startFailed: false, atStart: true }]))
      .toBe('Backup auf tower: Nach einem Neustart wieder gestartet');
    // A run „Wiederanlauf" not made at the start of the app names no restart.
    expect(subject([{ kind: 'recovery', level: 'warning', day: 'heute', start: '10:00', startFailed: false, atStart: false }]))
      .toBe('Backup auf tower: Wieder gestartet, was ein Backup angehalten hatte');
    expect(subject([{ kind: 'interrupted', level: 'warning', day: 'gestern', start: '03:00' }]))
      .toBe('Backup auf tower: Backup unterbrochen – gestern ab 03:00');
    expect(subject([
      { kind: 'recovery', level: 'warning', day: 'heute', start: '10:00', startFailed: false, atStart: true },
      { kind: 'delete_failed', level: 'error', day: 'heute', start: '11:00' },
    ])).toBe('Backup auf tower: Löschen fehlgeschlagen');
  });

  it('subject rule 3: one run by its result, several runs by the worst part', () => {
    const subject = (runs: RunLine[]) => compose.state(input({ health: 'ok', runs })).subject;
    expect(subject([run({})])).toBe('Backup auf tower: In Ordnung – heute 03:00 bis 03:40');
    expect(subject([run({ result: 'warning' })])).toBe('Backup auf tower: Mit Warnungen – heute 03:00 bis 03:40');
    expect(subject([run({ result: 'error' })])).toBe('Backup auf tower: Fehlgeschlagen – heute 03:00 bis 03:40');
    expect(subject([run({ result: 'cancelled' })])).toBe('Backup auf tower: Abgebrochen – heute 03:00 bis 03:40');
    expect(subject([run({ result: 'interrupted' })])).toBe('Backup auf tower: Unterbrochen – heute ab 03:00');
    expect(subject([run({}), run({})])).toBe('Backup auf tower: 2 Backups, alle in Ordnung');
    expect(subject([run({}), run({ result: 'warning' }), run({ result: 'error' })])).toBe('Backup auf tower: 3 Backups, 1 fehlgeschlagen');
    expect(subject([run({}), run({ result: 'warning' })])).toBe('Backup auf tower: 2 Backups, 1 mit Warnungen');
  });

  it('subject rule 4: only done says „Wieder in Ordnung" when all is well, else the first done sentence', () => {
    expect(compose.state(input({ health: 'ok', done: [failed] })).subject).toBe('Backup auf tower: Wieder in Ordnung');
    expect(compose.state(input({ health: 'warning', open: [overdue], done: [failed] })).subject)
      .toBe('Backup auf tower: Erledigt – Fotos ist wieder in OneDrive gesichert');
  });

  it('sections in order, empty ones left out, lines begin with a dash', () => {
    const message = compose.state(input({
      open: [failed, almostFull], fresh: [failed, almostFull],
      events: [{ kind: 'delete_failed', level: 'error', day: 'heute', start: '02:00' }],
      done: [overdue], runs: [run({}), run({ result: 'warning', warningNames: ['Fotos'] })],
    }));
    expect(message.body).toBe([
      'Fehler:',
      `${DASH}Fotos wurde nicht zu OneDrive gesichert. Im Protokoll steht, was passiert ist.`,
      '',
      'Warnungen:',
      `${DASH}Auf Lokale Platte sind nur noch 380 GB von 4 TB frei. Ist es voll, schlagen die Backups dorthin fehl.`,
      '',
      'Außerdem:',
      `${DASH}Das Löschen heute um 02:00 ist fehlgeschlagen. Im Protokoll steht, was passiert ist.`,
      '',
      'Erledigt:',
      `${DASH}Musik ist wieder in Lokale Platte gesichert.`,
      '',
      'Backups:',
      `${DASH}heute 03:00 bis 03:40, geplant: in Ordnung. 12 Einträge, 1,2 GB neu.`,
      `${DASH}heute 03:00 bis 03:40, geplant: mit Warnungen. Mit Warnungen: Fotos.`,
      '',
      'Stand jetzt: 1 Fehler und 1 Warnung offen.',
      HINT,
      'Backup auf tower',
    ].join('\n'));
    // Design 8.3, word for word.
    expect(compose.state(input({ open: [failed], fresh: [failed] })).body).toBe([
      'Fehler:',
      `${DASH}Fotos wurde nicht zu OneDrive gesichert. Im Protokoll steht, was passiert ist.`,
      '',
      'Stand jetzt: 1 Fehler offen.',
      HINT,
      'Backup auf tower',
    ].join('\n'));
    // A run_warning has no done sentence: it is left out, and an empty section with it.
    const runWarning = reason('run_warning', { runId: 'r1', at: NOW.toISOString() });
    expect(compose.state(input({ health: 'ok', done: [runWarning, failed] })).body).not.toContain('Beim Backup');
  });

  it('the stand line counts every open reason that notifies', () => {
    const stand = (patch: Partial<StateInput>) => compose.state(input({ fresh: [failed], ...patch })).body.split('\n').find((l) => l.startsWith('Stand jetzt'));
    expect(stand({ open: [failed, failedDocs, overdue, almostFull, noTarget] })).toBe('Stand jetzt: 2 Fehler und 2 Warnungen offen.');
    expect(stand({ open: [failed] })).toBe('Stand jetzt: 1 Fehler offen.');
    expect(stand({ health: 'warning', open: [overdue, noTarget] })).toBe('Stand jetzt: 1 Warnung offen.');
    // Yellow only because of what never goes out: never „0 Warnungen offen".
    expect(stand({ health: 'warning', open: [noTarget] })).toBe('Stand jetzt: Kein Fehler und keine Warnung offen.');
    expect(stand({ health: 'ok', open: [] })).toBe('Stand jetzt: Alles ist gesichert.');
    expect(stand({ health: 'waiting', open: [] })).toBe('Stand jetzt: Einiges wartet noch auf das erste Backup.');
    expect(stand({ health: 'idle', open: [] })).toBe('Stand jetzt: Noch nichts gesichert.');
  });

  it('run lines with trigger, scope, names at most 10 and und n weitere', () => {
    const names = Array.from({ length: 12 }, (_, i) => `Ordner ${i + 1}`);
    const lines = compose.state(input({
      health: 'ok',
      runs: [
        run({ trigger: 'manual', scope: 'item', scopeName: 'Fotos', itemCount: 1, newBytes: 0 }),
        run({ trigger: 'resume', scope: 'target', scopeName: 'OneDrive', result: 'error', errorNames: names, warningNames: ['Musik'] }),
        run({ result: 'cancelled' }),
        run({ result: 'interrupted' }),
      ],
    })).body.split('\n').filter((l) => l.startsWith(DASH));
    expect(lines).toEqual([
      `${DASH}heute 03:00 bis 03:40, von Hand von Fotos: in Ordnung. 1 Eintrag, 0 KB neu.`,
      `${DASH}heute 03:00 bis 03:40, fortgesetzt nach OneDrive: fehlgeschlagen. Nicht gesichert: ${names.slice(0, 10).join(', ')} und 2 weitere. Mit Warnungen: Musik.`,
      `${DASH}heute 03:00 bis 03:40, geplant: abgebrochen.`,
      `${DASH}heute ab 03:00, geplant: unterbrochen.`,
    ]);
  });

  it('a single run without reasons gets a whole sentence', () => {
    expect(compose.state(input({ health: 'ok', runs: [run({})] })).body).toBe([
      'Das geplante Backup heute von 03:00 bis 03:40 ist in Ordnung. 12 Einträge, 1,2 GB neu gesichert.',
      '',
      'Stand jetzt: Alles ist gesichert.',
      HINT,
      'Backup auf tower',
    ].join('\n'));
    expect(compose.state(input({ health: 'error', runs: [run({ trigger: 'manual', result: 'error', errorNames: ['Fotos'] })] })).body.split('\n')[0])
      .toBe('Das von Hand gestartete Backup heute von 03:00 bis 03:40 ist fehlgeschlagen: Nicht alles wurde gesichert. Nicht gesichert: Fotos. Im Protokoll steht, was passiert ist.');
    expect(compose.state(input({ health: 'ok', runs: [run({ result: 'interrupted', day: 'gestern' })] })).body.split('\n')[0])
      .toBe('Das Backup gestern ab 03:00 wurde unterbrochen, weil die App beendet oder neu gestartet wurde. Was fehlt, sichert das nächste Backup.');
    // With anything else beside it, the run is a line under „Backups:".
    expect(compose.state(input({ open: [failed], fresh: [failed], runs: [run({})] })).body).toContain('Backups:\n');
  });

  it('a run „Wiederanlauf": at the start of the app or later, and the addition about „Fehler" only where that part is', () => {
    const recovery = (atStart: boolean, startFailed: boolean, day = 'heute') =>
      ({ kind: 'recovery', level: 'warning', day, start: '04:12', startFailed, atStart }) as const;
    const also = (patch: Partial<StateInput>) => compose.state(input({ health: 'warning', ...patch })).body.split('\n')[1];
    expect(also({ events: [recovery(true, false)] })).toBe(
      `${DASH}Die App wurde während eines Backups beendet. Nach ihrem Neustart heute um 04:12 hat sie wieder gestartet, was sie angehalten hatte.`,
    );
    expect(also({ events: [recovery(false, false)] }))
      .toBe(`${DASH}Die App hat heute um 04:12 wieder gestartet, was sie für ein Backup angehalten hatte.`);
    expect(also({ events: [recovery(false, false, 'am 3.12.')] }))
      .toBe(`${DASH}Die App hat am 3.12. um 04:12 wieder gestartet, was sie für ein Backup angehalten hatte.`);
    // The failed start under „Fehler:" in the same message: the addition points there; else to the overview.
    const startFailed = reason('container_start_failed', { itemId: 'c1', name: 'Nextcloud' });
    const withErrors = compose.state(input({ open: [startFailed], fresh: [startFailed], events: [recovery(false, true)] })).body;
    expect(withErrors).toContain('Fehler:\n– Nextcloud ließ sich nach dem Backup nicht wieder starten.');
    expect(withErrors).toContain(
      'Die App hat heute um 04:12 wieder gestartet, was sie für ein Backup angehalten hatte. Nicht alles ließ sich starten; das steht oben unter „Fehler“.',
    );
    // „Bei Fehlern" not ticked (no part „Fehler:"), or the failure told before: no pointer upwards.
    for (const patch of [{ open: [startFailed] }, { open: [startFailed, failed], fresh: [failed] }]) {
      const body = compose.state(input({ ...patch, events: [recovery(true, true)] })).body;
      expect(body).toContain(
        'hat sie wieder gestartet, was sie angehalten hatte. Nicht alles ließ sich starten. Was nicht startete, steht in der App unter „Übersicht“.',
      );
      expect(body).not.toContain('oben unter');
    }
  });

  it('no sentence of a message begins with a small letter, whatever the day', () => {
    for (const day of ['heute', 'gestern', 'am 3.12.']) {
      const events: StateInput['events'] = [
        { kind: 'recovery', level: 'warning', day, start: '04:12', startFailed: true, atStart: false },
        { kind: 'recovery', level: 'warning', day, start: '04:12', startFailed: true, atStart: true },
        { kind: 'restore_failed', level: 'error', day, start: '04:12' },
        { kind: 'prune_failed', level: 'error', target: 'NAS', day, start: '04:12' },
        { kind: 'prune_warning', level: 'warning', target: null, day, start: '04:12' },
        { kind: 'delete_failed', level: 'error', day, start: '04:12' },
        { kind: 'interrupted', level: 'warning', day, start: '04:12' },
      ];
      const message = compose.state(input({ events }));
      const outage = outageParagraph(new Date(2026, 11, day === 'heute' ? 14 : day === 'gestern' ? 13 : 3, 4, 12), NOW, 2, NOW);
      const lines = withOutage(message, outage).body.split('\n').filter((one) => one !== '');
      for (const one of lines) expect(one.replace(DASH, ''), one).toMatch(/^[A-ZÄÖÜ„]/);
      expect(message.subject.replace('Backup auf tower: ', '')).toMatch(/^[A-ZÄÖÜ]/);
    }
  });

  it('the paragraph after an outage', () => {
    const from = new Date(2026, 11, 13, 9, 5);
    const to = new Date(2026, 11, 14, 7, 30);
    const paragraph = outageParagraph(from, to, 3, NOW);
    expect(paragraph).toBe('Zwischen gestern um 09:05 und heute um 07:30 konnte die App 3 Nachrichten auf diesem Weg nicht zustellen. Im Protokoll steht, welche.');
    expect(outageParagraph(from, from, 1, NOW)).toContain('konnte die App 1 Nachricht auf diesem Weg');
    // A day further back stands after „zwischen" as „dem 3.12.", never „am".
    expect(outageParagraph(new Date(2026, 11, 3, 3, 12), new Date(2026, 11, 14, 8, 0), 1, NOW))
      .toBe('Zwischen dem 3.12. um 03:12 und heute um 08:00 konnte die App 1 Nachricht auf diesem Weg nicht zustellen. Im Protokoll steht, welche.');
    expect(outageParagraph(new Date(2026, 11, 3, 3, 12), new Date(2026, 11, 14, 8, 0), 1, NOW)).not.toContain('Zwischen am');
    const message = withOutage(compose.state(input({ open: [failed], fresh: [failed] })), paragraph);
    expect(message.body).toBe([
      'Fehler:',
      `${DASH}Fotos wurde nicht zu OneDrive gesichert. Im Protokoll steht, was passiert ist.`,
      '',
      paragraph,
      '',
      'Stand jetzt: 1 Fehler offen.',
      HINT,
      'Backup auf tower',
    ].join('\n'));
    expect(message.shortBody.endsWith(`\n\n${paragraph}`)).toBe(true);
    expect(message.subject).toBe('Backup auf tower: Fotos wurde nicht zu OneDrive gesichert');
  });

  it('the short form keeps 5 lines per section and is cut after the last whole line before 1000 characters with …', () => {
    const many = Array.from({ length: 7 }, (_, i) => reason('failed', { itemId: `i${i}`, item: `Ordner ${i + 1}`, targetId: 't1', target: 'NAS', copy: false }));
    const message = compose.state(input({ open: many, fresh: many }));
    expect(message.shortBody).toBe([
      'Fehler:',
      ...many.slice(0, 5).map((r) => `${DASH}${notifyTexts.reason(r, NOW)}`),
      `${DASH}und 2 weitere`,
    ].join('\n'));
    expect(message.body.split('\n').filter((l) => l.startsWith(DASH))).toHaveLength(7);

    const long = Array.from({ length: 40 }, (_, i) => `Zeile ${String(i).padStart(2, '0')} ${'x'.repeat(40)}`).join('\n');
    const cut = cutShort(long);
    expect(cut.length).toBeLessThanOrEqual(1000);
    expect(cut.endsWith('\n…')).toBe(true);
    const kept = cut.slice(0, -2).split('\n');
    expect(kept.every((l) => long.split('\n').includes(l))).toBe(true);
    // The next whole line would not have fit.
    expect(`${cut.slice(0, -2)}\n${long.split('\n')[kept.length]}\n…`.length).toBeGreaterThan(1000);
    expect(cutShort('kurz')).toBe('kurz');
    // A single line longer than the limit is cut inside.
    expect(cutShort('y'.repeat(1500))).toBe(`${'y'.repeat(999)}…`);
    // Names long enough to pass the limit: the message for Home Assistant stays within it.
    const longNames = Array.from({ length: 5 }, (_, i) => reason('failed', { itemId: `l${i}`, item: `${'Langer Name '.repeat(20)}${i}`, targetId: 't1', target: 'NAS', copy: false }));
    expect(compose.state(input({ open: longNames, fresh: longNames })).shortBody.length).toBeLessThanOrEqual(1000);
  });
});

describe('compose.weekly', () => {
  const base = {
    server: 'tower', now: NOW, slot: NOW, health: 'warning' as const, open: [overdue, noTarget],
    runs: 7, counts: { ok: 5, warning: 1, error: 1, cancelled: 0, interrupted: 0, newBytes: 3.4e9 },
    targets: [
      { name: 'Lokale Platte', last: new Date(2026, 11, 14, 3, 12), freeBytes: 380e9, totalBytes: 4e12 },
      { name: 'OneDrive', last: new Date(2026, 11, 12, 3, 0), freeBytes: 2e9, totalBytes: null },
      { name: 'NAS', last: null, freeBytes: null, totalBytes: null },
    ],
    enabled: 4, items: 6, next: new Date(2026, 11, 15, 3, 0),
  };

  it('the subject of the weekly overview names the state', () => {
    expect(compose.weekly({ ...base, health: 'ok' }).subject).toBe('Backup auf tower: Wochenübersicht – alles gesichert');
    expect(compose.weekly({ ...base, health: 'waiting' }).subject).toBe('Backup auf tower: Wochenübersicht – noch nicht alles gesichert');
    expect(compose.weekly({ ...base, health: 'warning' }).subject).toBe('Backup auf tower: Wochenübersicht – Achtung');
    expect(compose.weekly({ ...base, health: 'error' }).subject).toBe('Backup auf tower: Wochenübersicht – Fehler');
    // Yellow only because of what the owner set himself (no_target, nothing_on): no „Achtung", no „0 Warnungen".
    const own = compose.weekly({ ...base, health: 'warning', open: [noTarget] });
    expect(own.subject).toBe('Backup auf tower: Wochenübersicht');
    expect(own.body).toContain('\n\nStand jetzt: Kein Fehler und keine Warnung offen.\n\n');
  });

  it('a weekly overview sent later than its Monday does not say „heute"', () => {
    const period = (now: Date) => compose.weekly({ ...base, now }).body.split('\n')[0];
    expect(period(new Date(2026, 11, 14, 23, 59))).toBe('Die letzten 7 Tage bis heute, Montag, 14. Dezember, 08:00.');
    expect(period(new Date(2026, 11, 15, 7, 59))).toBe('Die letzten 7 Tage bis gestern, Montag, 14. Dezember, 08:00.');
    expect(period(new Date(2026, 11, 16, 8, 0))).toBe('Die 7 Tage bis Montag, 14. Dezember, 08:00.');
  });

  it('the weekly overview as Design 8.5', () => {
    const message = compose.weekly(base);
    expect(message.body).toBe([
      'Die letzten 7 Tage bis heute, Montag, 14. Dezember, 08:00.',
      '',
      'Stand jetzt: 1 Warnung offen.',
      `${DASH}Musik ist seit 3 Tagen nicht in Lokale Platte gesichert.`,
      '',
      'Backups: 7, davon 5 in Ordnung, 1 mit Warnungen, 1 fehlgeschlagen. Neu gesichert: 3,4 GB.',
      '',
      'Ziele:',
      `${DASH}Lokale Platte: zuletzt gesichert heute um 03:12, frei 380 GB von 4 TB.`,
      `${DASH}OneDrive: zuletzt gesichert am 12.12. um 03:00, frei 2 GB.`,
      `${DASH}NAS: noch nie gesichert.`,
      '',
      'Eingeschaltet: 4 von 6 Einträgen. Nächstes Backup: am 15.12. um 03:00.',
      HINT,
      'Backup auf tower',
    ].join('\n'));
    expect(message.shortBody).toBe([
      'Stand jetzt: 1 Warnung offen.',
      `${DASH}Musik ist seit 3 Tagen nicht in Lokale Platte gesichert.`,
      '',
      'Backups: 7, davon 5 in Ordnung, 1 mit Warnungen, 1 fehlgeschlagen. Neu gesichert: 3,4 GB.',
    ].join('\n'));
    const quiet = compose.weekly({ ...base, health: 'ok', open: [], runs: 0, counts: { ...base.counts, ok: 0, warning: 0, error: 0 }, next: null });
    expect(quiet.body).toContain('\n\nIn dieser Woche lief kein Backup.\n\n');
    expect(quiet.body).toContain('Eingeschaltet: 4 von 6 Einträgen. Kein Backup geplant.\n');
    expect(quiet.body).toContain('Stand jetzt: Alles ist gesichert.\n\n');
  });
});

describe('compose.test', () => {
  it('the subject of the test message', () => {
    expect(compose.test({ server: 'tower', now: NOW, kind: 'email', health: 'ok', open: [], enabled: true, choices: [] }).subject)
      .toBe('Backup auf tower: Testnachricht');
  });

  it('the test message as Design 8.6', () => {
    const six = Array.from({ length: 6 }, (_, i) => reason('failed', { itemId: `i${i}`, item: `Ordner ${i + 1}`, targetId: 't1', target: 'NAS', copy: false }));
    const message = compose.test({
      server: 'tower', now: NOW, kind: 'email', health: 'error', open: [...six, noTarget], enabled: true, choices: ['weekly', 'onErrors'],
    });
    expect(message.body).toBe([
      notifyTexts.test.intro('email'),
      '',
      'Stand jetzt: 6 Fehler offen.',
      ...six.slice(0, 5).map((r) => `${DASH}${notifyTexts.reason(r, NOW)}`),
      `${DASH}und 1 weitere`,
      '',
      'Du bekommst Nachrichten: bei Fehlern und montags eine Wochenübersicht.',
      'Backup auf tower',
    ].join('\n'));
    expect(message.body.startsWith('Diese Nachricht hast du unter „Einstellungen“ › „Benachrichtigungen“ mit „Test senden“ angefordert. Sie ist angekommen: Die E-Mail-Benachrichtigungen funktionieren.')).toBe(true);
    expect(message.shortBody).not.toContain('Backup auf tower');
    const ha = compose.test({ server: 'tower', now: NOW, kind: 'ha', health: 'ok', open: [], enabled: true, choices: [] });
    expect(ha.body).toContain('Die Benachrichtigungen an Home Assistant funktionieren.\n\nStand jetzt: Alles ist gesichert.\n\nNoch ist nichts angehakt: Du bekommst keine Nachrichten.\nBackup auf tower');
    const off = compose.test({ server: 'tower', now: NOW, kind: 'ha', health: 'ok', open: [], enabled: false, choices: ['onErrors'] });
    expect(off.body).toContain('Der Weg ist ausgeschaltet: Du bekommst keine Nachrichten, bis du ihn einschaltest.');
  });
});

describe('what a message names', () => {
  it('no message names a path, a target address, a user name or a stored secret', () => {
    // A target whose place, address and user the store knows, and a stored password: a message names only the names.
    const secretBits = ['/mnt/disks/geheime-platte', 'nas.example.org', '192.0.2.7', 'backup-benutzer', 'test-passwort-123', 'test-schluessel-abc'];
    const target = { id: 't9', name: 'NAS im Keller' };
    const item = { id: 'i9', name: 'Fotos' };
    const pair = { itemId: item.id, item: item.name, targetId: target.id, target: target.name };
    const every: StatusReason[] = [
      reason('vm_restore_incomplete', { itemId: item.id, name: 'Windows' }),
      reason('container_start_failed', { itemId: item.id, name: 'Nextcloud' }),
      reason('vm_start_failed', { itemId: item.id, name: 'Windows' }),
      reason('signin_expired', { targetId: target.id, target: target.name, targetKind: 'onedrive' }),
      reason('target_refused', { targetId: target.id, target: target.name, why: 'auth' }),
      reason('target_unreachable', { targetId: target.id, target: target.name, days: 2 }),
      reason('failed', { ...pair, copy: false }),
      reason('docker_unreachable', {}),
      reason('libvirt_unreachable', {}),
      reason('usb_missing', { targetId: target.id, target: target.name, days: 1 }),
      reason('never_backed_up', { ...pair, days: 1 }),
      reason('overdue', { ...pair, days: 2 }),
      reason('upload_stalled', { ...pair, days: 3, copy: false, vm: false }),
      reason('almost_full', { targetId: target.id, target: target.name, freeBytes: 1e9, totalBytes: 1e12 }),
      reason('container_gone', { itemId: item.id, name: 'Nextcloud' }),
      reason('vm_gone', { itemId: item.id, name: 'Windows' }),
      reason('source_missing', { itemId: item.id, item: item.name }),
      reason('shrunk', { itemId: item.id, item: item.name }),
      reason('unreadable', { itemId: item.id, item: item.name }),
      reason('pair_warning', pair),
      reason('run_warning', { runId: 'r1', at: NOW.toISOString() }),
      reason('container_paused', { itemId: item.id, name: 'Nextcloud' }),
      reason('vm_paused', { itemId: item.id, name: 'Windows' }),
      reason('notify_failing', { channel: 'email', days: 1 }),
    ];
    const messages = [
      compose.state(input({
        open: every, fresh: every, done: every,
        events: [
          { kind: 'prune_failed', level: 'error', target: target.name, day: 'heute', start: '02:00' },
          { kind: 'recovery', level: 'warning', day: 'heute', start: '02:00', startFailed: true, atStart: false },
        ],
        runs: [run({ scope: 'target', scopeName: target.name, errorNames: [item.name] })],
      })),
      compose.weekly({
        server: 'tower', now: NOW, slot: NOW, health: 'error', open: every, runs: 1,
        counts: { ok: 1, warning: 0, error: 0, cancelled: 0, interrupted: 0, newBytes: 1 },
        targets: [{ name: target.name, last: NOW, freeBytes: 1, totalBytes: 2 }], enabled: 1, items: 1, next: NOW,
      }),
      compose.test({ server: 'tower', now: NOW, kind: 'email', health: 'error', open: every, enabled: true, choices: ['onErrors'] }),
    ];
    for (const message of messages) {
      const text = `${message.subject}\n${message.body}\n${message.shortBody}`;
      for (const bit of secretBits) expect(text).not.toContain(bit);
      expect(text).toContain(target.name);
    }
  });
});
