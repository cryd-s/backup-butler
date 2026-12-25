import type { StatusReason } from '@api';
import { describe, expect, it } from 'vitest';
import {
  dayWord, dueDay as serverDueDay, formatBytes as serverFormatBytes, formatTimeOfDay as serverFormatTimeOfDay,
  sinceDay as serverSinceDay, sinceDayWord,
} from '../../server/src/notify/format.ts';
import { notifyTexts } from '../../server/src/notify/texts.ts';
import { notifyTextsEn } from '../../server/src/notify/texts.en.ts';
import { formatEn } from '../../server/src/notify/format.ts';
import { formatBytes, formatDayWord, formatSinceDayWord, formatTimeOfDay } from './format.ts';
import { dueDay, sinceDay, t, type Texts } from './strings.ts';
import { dueDayEn, en, sinceDayEn } from './strings.en.ts';

// ZD29: a message says each reason in the words of the box. The server loads its own copy of the sentences (it cannot load
// the page); this test holds both together.

const base = { key: 'k', level: 'warning', notify: true } as const;
const ITEM = 'Fotos & Ärger';
const TARGET = 'Lokale Platte Übersee';
const NAME = 'Nextcloud-Öl';
const NOW = new Date(2026, 11, 10, 9, 30);
const AT_TODAY = new Date(2026, 11, 10, 3, 12).toISOString();
const AT_EARLIER = new Date(2026, 11, 3, 23, 5).toISOString();

type Code = StatusReason['code'];
type Case = { reason: StatusReason; box: string };

/** The page's words for the facts of a sentence, in one language: the size, the clock and the day word. */
interface Say { bytes: (n: number) => string; clock: (at: string) => string; day: (at: string, now: Date) => string }
const GERMAN: Say = { bytes: formatBytes, clock: formatTimeOfDay, day: formatDayWord };
/** The English page, written out from its own words (the page itself speaks German in tests). */
const ENGLISH: Say = {
  bytes: (bytes) => {
    let unit = 0;
    let value = bytes / 1000;
    while (unit < en.units.bytes.length - 1 && value >= 1000) {
      value /= 1000;
      unit += 1;
    }
    let rounded = Math.round(value * 10) / 10;
    if (rounded >= 1000 && unit < en.units.bytes.length - 1) {
      rounded = 1;
      unit += 1;
    }
    const text = rounded >= 10 || Number.isInteger(rounded) ? String(Math.round(rounded)) : en.format.decimal(rounded);
    return `${text}\u00a0${en.units.bytes[unit]}`;
  },
  clock: (at) => en.format.clock(new Date(at).getHours(), new Date(at).getMinutes()),
  day: (at, now) => {
    const date = new Date(at);
    const diff = Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000)
      - Math.round(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000);
    return diff === 0 ? en.time.today : diff === -1 ? en.time.yesterday : en.time.onDay(date.getDate(), date.getMonth() + 1);
  },
};

/** Each code with the facts that change its sentence, and the sentence of the box for it. */
const casesOf = (r: Texts['overview']['reasons'], f: Say): Record<Code, Case[]> => ({
  vm_restore_incomplete: [{ reason: { ...base, code: 'vm_restore_incomplete', itemId: 'i', name: NAME }, box: r.vmRestoreIncomplete(NAME) }],
  container_start_failed: [{ reason: { ...base, code: 'container_start_failed', itemId: 'i', name: NAME }, box: r.containerStartFailed(NAME) }],
  vm_start_failed: [{ reason: { ...base, code: 'vm_start_failed', itemId: 'i', name: NAME }, box: r.vmStartFailed(NAME) }],
  signin_expired: [
    { reason: { ...base, code: 'signin_expired', targetId: 't', target: TARGET, targetKind: 'onedrive' }, box: r.signinExpired(TARGET) },
    { reason: { ...base, code: 'signin_expired', targetId: 't', target: TARGET, targetKind: 'gdrive' }, box: r.signinExpiredGoogle(TARGET) },
  ],
  target_refused: [
    { reason: { ...base, code: 'target_refused', targetId: 't', target: TARGET, why: 'auth' }, box: r.targetRefusedAuth(TARGET) },
    { reason: { ...base, code: 'target_refused', targetId: 't', target: TARGET, why: 's3' }, box: r.targetRefusedS3(TARGET) },
    { reason: { ...base, code: 'target_refused', targetId: 't', target: TARGET, why: 'host_key' }, box: r.targetHostKey(TARGET) },
  ],
  target_unreachable: [0, 1, 4].map((days) => ({
    reason: { ...base, code: 'target_unreachable', targetId: 't', target: TARGET, days }, box: r.targetUnreachable(TARGET, days),
  })),
  failed: [
    { reason: { ...base, code: 'failed', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, copy: false }, box: r.pairFailed(ITEM, TARGET) },
    { reason: { ...base, code: 'failed', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, copy: true }, box: r.pairNotCopied(ITEM, TARGET) },
  ],
  docker_unreachable: [{ reason: { ...base, code: 'docker_unreachable' }, box: r.dockerUnreachable }],
  libvirt_unreachable: [{ reason: { ...base, code: 'libvirt_unreachable' }, box: r.libvirtUnreachable }],
  usb_missing: [0, 1, 6].map((days) => ({
    reason: { ...base, code: 'usb_missing', targetId: 't', target: TARGET, days }, box: r.usbMissing(TARGET, days),
  })),
  never_backed_up: [0, 1, 3].map((days) => ({
    reason: { ...base, code: 'never_backed_up', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, days },
    box: r.neverBackedUp(ITEM, TARGET, days),
  })),
  overdue: [1, 2].map((days) => ({
    reason: { ...base, code: 'overdue', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, days }, box: r.pairOverdue(ITEM, TARGET, days),
  })),
  upload_stalled: [
    {
      reason: { ...base, code: 'upload_stalled', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, days: 3, copy: false, vm: false },
      box: r.uploadStalled(ITEM, TARGET, 3),
    },
    {
      reason: { ...base, code: 'upload_stalled', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, days: 3, copy: true, vm: false },
      box: r.copyStalled(ITEM, TARGET, 3, false),
    },
    {
      reason: { ...base, code: 'upload_stalled', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, days: 5, copy: true, vm: true },
      box: r.copyStalled(ITEM, TARGET, 5, true),
    },
  ],
  almost_full: [
    [380_000_000_000, 4_000_000_000_000],
    [1_234_567_890, 12_000_000_000],
    [999_960_000, 10_500_000_000],
  ].map(([free = 0, total = 0]) => ({
    reason: { ...base, code: 'almost_full', targetId: 't', target: TARGET, freeBytes: free, totalBytes: total },
    box: r.almostFull(TARGET, f.bytes(free), f.bytes(total)),
  })),
  container_gone: [{ reason: { ...base, code: 'container_gone', itemId: 'i', name: NAME }, box: r.containerGone(NAME) }],
  vm_gone: [{ reason: { ...base, code: 'vm_gone', itemId: 'i', name: NAME }, box: r.vmGone(NAME) }],
  source_missing: [{ reason: { ...base, code: 'source_missing', itemId: 'i', item: ITEM }, box: r.sourceMissing(ITEM) }],
  shrunk: [{ reason: { ...base, code: 'shrunk', itemId: 'i', item: ITEM }, box: r.shrunk(ITEM) }],
  unreadable: [{ reason: { ...base, code: 'unreadable', itemId: 'i', item: ITEM }, box: r.unreadableItem(ITEM) }],
  grown: [{
    reason: { ...base, code: 'grown', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, newBytes: 82_400_000_000, usualBytes: 310_000_000 },
    box: r.grown(ITEM, TARGET, f.bytes(82_400_000_000), f.bytes(310_000_000)),
  }],
  slow: [{ reason: { ...base, code: 'slow', itemId: 'i', item: ITEM, targetId: 't', target: TARGET, times: 4 }, box: r.slow(ITEM, TARGET, 4) }],
  pair_warning: [
    { reason: { ...base, code: 'pair_warning', itemId: 'i', item: ITEM, targetId: 't', target: TARGET }, box: r.pairWarning(ITEM, TARGET) },
  ],
  run_warning: [AT_TODAY, AT_EARLIER].map((at) => ({
    reason: { ...base, code: 'run_warning', runId: 'r', at }, box: r.runWarning(f.day(at, NOW), f.clock(at)),
  })),
  container_paused: [{ reason: { ...base, code: 'container_paused', itemId: 'i', name: NAME }, box: r.containerPaused(NAME) }],
  vm_paused: [{ reason: { ...base, code: 'vm_paused', itemId: 'i', name: NAME }, box: r.vmPaused(NAME) }],
  notify_failing: [
    { reason: { ...base, code: 'notify_failing', channel: 'email', days: 1 }, box: r.notifyFailingEmail(1) },
    { reason: { ...base, code: 'notify_failing', channel: 'ha', days: 3 }, box: r.notifyFailingHa(3) },
    { reason: { ...base, code: 'notify_failing', channel: 'telegram', days: 2 }, box: r.notifyFailingOver('Telegram', 2) },
  ],
  no_target: [{ reason: { ...base, code: 'no_target', itemId: 'i', item: ITEM }, box: r.noTargetItem(ITEM) }],
  nothing_on: [{ reason: { ...base, code: 'nothing_on' }, box: r.nothingOn }],
  setup_no_target: [
    { reason: { ...base, code: 'setup_no_target', areas: ['folders'] }, box: r.noTarget },
    { reason: { ...base, code: 'setup_no_target', areas: ['folders', 'docker'] }, box: r.noTargetDocker },
    { reason: { ...base, code: 'setup_no_target', areas: ['docker', 'vms'] }, box: r.noTargetVms },
  ],
  setup_none_ticked: [
    { reason: { ...base, code: 'setup_none_ticked', areas: ['folders'] }, box: r.noTargetTicked },
    { reason: { ...base, code: 'setup_none_ticked', areas: ['docker'] }, box: r.noTargetTickedDocker },
    { reason: { ...base, code: 'setup_none_ticked', areas: ['folders', 'vms'] }, box: r.noTargetTickedVms },
  ],
  // Notfall und Pflege (Etappe 7, Design 4.9).
  trial_failed: [{ reason: { ...base, code: 'trial_failed', targetId: 't', target: TARGET, days: 2 }, box: r.trialFailed(TARGET) }],
  check_failed: [{ reason: { ...base, code: 'check_failed', targetId: 't', target: TARGET, days: 2 }, box: r.checkFailed(TARGET) }],
  target_taken_over: [AT_TODAY, AT_EARLIER].map((at) => ({
    reason: { ...base, code: 'target_taken_over', targetId: 't', target: TARGET, at },
    box: r.targetTakenOver(TARGET, f.day(at, NOW), f.clock(at)),
  })),
  other_writer: [AT_TODAY, AT_EARLIER].map((at) => ({
    reason: { ...base, code: 'other_writer', targetId: 't', target: TARGET, at },
    box: r.otherWriter(TARGET, f.day(at, NOW), f.clock(at)),
  })),
  prune_failing: [0, 1, 3].map((days) => ({
    reason: { ...base, code: 'prune_failing', targetId: 't', target: TARGET, days }, box: r.pruneFailing(TARGET, days),
  })),
  app_settings_failing: [0, 1, 3].map((days) => ({
    reason: { ...base, code: 'app_settings_failing', targetId: 't', target: TARGET, days }, box: r.appSettingsFailing(TARGET, days),
  })),
  check_overdue: [46, 100].map((days) => ({
    reason: { ...base, code: 'check_overdue', targetId: 't', target: TARGET, days }, box: r.checkOverdue(TARGET, days),
  })),
});
const CASES = casesOf(t.overview.reasons, GERMAN);
const EN_CASES = casesOf(en.overview.reasons, ENGLISH);

describe('the texts of the messages and the page (ZD29)', () => {
  it('every reason says the same in a message as in the box', () => {
    const codes = Object.keys(CASES) as Code[];
    expect(codes).toHaveLength(37);
    for (const code of codes) {
      for (const { reason, box } of CASES[code]) expect(notifyTexts.reason(reason, NOW), code).toBe(box);
    }
    // The umlauts, the ampersand and the protected space of a size come through as they are.
    const full = CASES.almost_full[0];
    expect(full && notifyTexts.reason(full.reason, NOW)).toBe(
      'Auf Lokale Platte Übersee sind nur noch 380\u00a0GB von 4\u00a0TB frei. Ist es voll, schlagen die Backups dorthin fehl.',
    );
  });

  it('formatBytes, formatTimeOfDay and the day word of the server equal those of the page', () => {
    for (const bytes of [0, 999, 1_000, 15_000_000, 999_960_000, 1_200_000_000, 48_250_000_000, 380_000_000_000, 4_000_000_000_000,
      12_345_678_901_234]) {
      expect(serverFormatBytes(bytes), String(bytes)).toBe(formatBytes(bytes));
    }
    const times = [new Date(2026, 11, 10, 0, 0), new Date(2026, 11, 10, 3, 12, 59), new Date(2026, 11, 9, 23, 59),
      new Date(2026, 11, 8, 12, 0), new Date(2026, 0, 1, 7, 5), new Date(2025, 11, 31, 22, 0)];
    for (const time of times) {
      const iso = time.toISOString();
      expect(serverFormatTimeOfDay(iso), iso).toBe(formatTimeOfDay(iso));
      expect(dayWord(iso, NOW), iso).toBe(formatDayWord(iso, NOW));
      expect(dayWord(iso, new Date(2026, 0, 1, 8, 0)), iso).toBe(formatDayWord(iso, new Date(2026, 0, 1, 8, 0)));
      // The day after a preposition („zwischen dem 3.12. um …").
      expect(sinceDayWord(iso, NOW), iso).toBe(formatSinceDayWord(iso, NOW));
    }
    expect(sinceDayWord(AT_EARLIER, NOW)).toBe('dem 3.12.');
    expect(dayWord(AT_TODAY, NOW)).toBe('heute');
    expect(dayWord(AT_EARLIER, NOW)).toBe('am 3.12.');
  });

  it('the six new reasons say the same sentence on the page and in a message', () => {
    expect(notifyTexts.reason(CASES.target_taken_over[0]!.reason, NOW)).toBe(
      'Lokale Platte Übersee hat heute um 03:12 ein anderer Server übernommen. Diese App sichert nicht mehr dorthin. '
        + 'Unter „Einstellungen“ › „Ziele“ kannst du das Ziel hier entfernen, oder „Hier weiter sichern“ wählen.',
    );
    expect(notifyTexts.reason(CASES.other_writer[1]!.reason, NOW)).toBe(
      'In Lokale Platte Übersee sichert noch ein anderer Server, zuletzt am 3.12. um 23:05. '
        + 'Schalte ihn aus und wähle dann unter „Einstellungen“ › „Ziele“ „Der alte Server ist aus“.',
    );
    expect(notifyTexts.reason(CASES.prune_failing[1]!.reason, NOW)).toBe(
      'Lokale Platte Übersee lässt sich seit gestern nicht aufräumen. Die Backups gehen weiter, aber alte Stände bleiben liegen '
        + 'und belegen Platz. Im Protokoll steht, warum.',
    );
    expect(notifyTexts.reason(CASES.check_overdue[0]!.reason, NOW)).toBe(
      'Lokale Platte Übersee ist seit 46 Tagen nicht geprüft worden. Unter „Einstellungen“ › „Ziele“ kannst du „Jetzt prüfen“ wählen.',
    );
  });

  it('target_refused says the same new sentence on the page and in a message, by password and by S3 key', () => {
    // Etappe 8, Design 2.8: both name „Zugang ändern“.
    const [auth, s3] = CASES.target_refused;
    expect(notifyTexts.reason(auth!.reason, NOW)).toBe(
      'Lokale Platte Übersee lehnt die Anmeldung der App ab. Backups dorthin schlagen fehl, bis die Zugangsdaten wieder stimmen. '
        + 'Neue trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.',
    );
    expect(notifyTexts.reason(s3!.reason, NOW)).toBe(
      'Der Anbieter von Lokale Platte Übersee lehnt den Zugangsschlüssel ab. Backups dorthin schlagen fehl, bis er diesen '
        + 'Speicherbereich wieder lesen und schreiben darf. Einen neuen Zugangsschlüssel trägst du unter „Einstellungen“ › „Ziele“ '
        + 'mit „Zugang ändern“ ein.',
    );
    expect(notifyTexts.reason(auth!.reason, NOW)).toBe(auth!.box);
    expect(notifyTexts.reason(s3!.reason, NOW)).toBe(s3!.box);
  });

  it('done of the new reasons is the sentence of Design 4.9 or null', () => {
    const one = (code: Code): StatusReason => CASES[code][0]!.reason;
    expect(notifyTexts.done(one('check_failed'))).toBe('Die Prüfung von Lokale Platte Übersee ist wieder in Ordnung.');
    expect(notifyTexts.done(one('target_taken_over'))).toBe('Diese App sichert wieder nach Lokale Platte Übersee.');
    expect(notifyTexts.done(one('other_writer'))).toBeNull();
    expect(notifyTexts.done(one('prune_failing'))).toBe('Lokale Platte Übersee lässt sich wieder aufräumen.');
    expect(notifyTexts.done(one('app_settings_failing'))).toBe('Die Einstellungen der App gehen wieder nach Lokale Platte Übersee.');
    expect(notifyTexts.done(one('check_overdue'))).toBe('Lokale Platte Übersee ist wieder geprüft.');
  });

  it('the weekly summary says when a target was checked last', () => {
    expect(notifyTexts.weekly.checked(null)).toBe(', noch nicht geprüft');
    expect(notifyTexts.weekly.checked('9. Dezember 2026')).toBe(', geprüft am 9. Dezember 2026');
  });

  it('sinceDay and dueDay equal those of the page', () => {
    for (const days of [0, 1, 2, 7, 30, 400]) {
      expect(serverSinceDay(days)).toBe(sinceDay(days));
      expect(serverDueDay(days)).toBe(dueDay(days));
    }
  });
});

// Etappe 14: the same in English; the page (strings.en/overview.ts) is the source, the server's texts.en.ts copies it.
describe('the English texts of the messages and the page', () => {
  it('every reason says the same in an English message as in the English box', () => {
    const codes = Object.keys(EN_CASES) as Code[];
    expect(codes).toHaveLength(37);
    for (const code of codes) {
      for (const { reason, box } of EN_CASES[code]) expect(notifyTextsEn.reason(reason, NOW), code).toBe(box);
    }
    const full = EN_CASES.almost_full[0];
    expect(full && notifyTextsEn.reason(full.reason, NOW)).toBe(
      'Only 380\u00a0GB of 4\u00a0TB is left on Lokale Platte \u00dcbersee. If it is full, backups to it will fail.',
    );
  });

  it('formatBytes, the clock, the day words and the days of the English server equal those of the English page', () => {
    for (const bytes of [0, 999, 1_000, 15_000_000, 999_960_000, 1_200_000_000, 48_250_000_000, 380_000_000_000, 12_345_678_901_234]) {
      expect(formatEn.formatBytes(bytes), String(bytes)).toBe(ENGLISH.bytes(bytes));
    }
    for (const time of [new Date(2026, 11, 10, 0, 0), new Date(2026, 11, 10, 3, 12, 59), new Date(2026, 11, 9, 23, 59),
      new Date(2026, 11, 8, 12, 0), new Date(2026, 0, 1, 7, 5)]) {
      const iso = time.toISOString();
      expect(formatEn.formatTimeOfDay(iso), iso).toBe(ENGLISH.clock(iso));
      expect(formatEn.dayWord(iso, NOW), iso).toBe(ENGLISH.day(iso, NOW));
      const diff = Math.round((Date.UTC(NOW.getFullYear(), NOW.getMonth(), NOW.getDate()) - Date.UTC(time.getFullYear(), time.getMonth(), time.getDate())) / 86_400_000);
      // The day after a preposition (“between 3 Dec at …”).
      expect(formatEn.sinceDayWord(iso, NOW), iso).toBe(
        diff === 0 ? en.time.today : diff === 1 ? en.time.yesterday : en.time.sinceDate(time.getDate(), time.getMonth() + 1),
      );
    }
    expect(formatEn.sinceDayWord(AT_EARLIER, NOW)).toBe('3 Dec');
    expect(formatEn.dayWord(AT_EARLIER, NOW)).toBe('on 3 Dec');
    for (const days of [0, 1, 2, 7, 30, 400]) {
      expect(formatEn.sinceDay(days)).toBe(sinceDayEn(days));
      expect(formatEn.dueDay(days)).toBe(dueDayEn(days));
    }
  });

  it('the long sentences of the stage-7 and stage-8 reasons are word for word those of the page', () => {
    expect(notifyTextsEn.reason(EN_CASES.target_refused[1]!.reason, NOW)).toBe(
      'The provider of Lokale Platte \u00dcbersee refuses the access key. Backups to it fail until the key may read and write this bucket again. '
        + 'You enter a new access key under \u201cSettings\u201d \u203a \u201cDestinations\u201d with \u201cChange access\u201d.',
    );
    expect(notifyTextsEn.reason(EN_CASES.other_writer[1]!.reason, NOW)).toBe(
      'Another server is still backing up to Lokale Platte \u00dcbersee, most recently on 3 Dec at 23:05. '
        + 'Turn it off, then choose \u201cThe old server is off\u201d under \u201cSettings\u201d \u203a \u201cDestinations\u201d.',
    );
  });
});
