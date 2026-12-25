import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunStep, Schedule } from '@api';
import { describe, expect, it } from 'vitest';
import {
  formatAgo,
  formatBytes,
  formatClock,
  formatDate,
  formatDayWord,
  formatSinceDayWord,
  formatDuration,
  formatDurationEstimate,
  formatFolderStamp,
  formatList,
  formatLimit,
  formatMbit,
  formatPercent,
  formatProgress,
  formatRemaining,
  formatRhythm,
  formatStateSize,
  formatStateTime,
  formatStep,
  formatTime,
  formatTimeOfDay,
} from './format.ts';
import { t } from './strings.ts';
import { SFTP_BACKED_UP_WITH_LIMIT } from '../../e2e/tests/log-lines.ts';

describe('format', () => {
  it.each([[80_000_000, '80\u00a0MB'], [1_400_000_000, '1,4\u00a0GB'], [6_200_000_000, '6,2\u00a0GB'],
    [48_000_000_000, '48\u00a0GB'], [312_000_000_000, '312\u00a0GB'], [4_100_000_000_000, '4,1\u00a0TB'],
    [0, '0\u00a0KB'], [999, '1\u00a0KB'], [9_960_000_000, '10\u00a0GB']])('formats %d bytes as %s', (b, s) => {
    expect(formatBytes(b)).toBe(s);
  });

  const now = new Date('2026-12-01T12:00:00');
  it.each([['2026-12-01T11:59:40', 'gerade eben'], ['2026-12-01T11:55:00', 'vor 5 Minuten'],
    ['2026-12-01T11:00:00', 'vor 1 Stunde'], ['2026-12-01T03:00:00', 'vor 9 Stunden'],
    ['2026-11-30T12:00:00', 'vor 1 Tag'], ['2026-11-29T10:00:00', 'vor 2 Tagen']])('formats %s as %s', (iso, s) => {
    expect(formatAgo(iso, now)).toBe(s);
  });

  it('reads an ISO string with Z as an instant', () => {
    const utcNow = new Date('2026-12-01T12:00:00Z');
    expect(formatAgo('2026-12-01T11:55:00Z', utcNow)).toBe('vor 5 Minuten');
  });

  it.each([['2026-12-01T03:12:00', 'heute 03:12'], ['2026-11-30T03:12:00', 'gestern 03:12'],
    ['2026-12-02T03:00:00', 'morgen 03:00'], ['2026-11-26T03:12:00', '26.11. 03:12']])('formats the clock %s as %s', (iso, s) => {
    expect(formatClock(iso, now)).toBe(s);
  });

  it.each([['2025-12-01T03:12:00', '01.12.2025 03:12'], ['2025-12-31T23:59:00', '31.12.2025 23:59'],
    ['2027-01-05T02:00:00', '05.01.2027 02:00']])('adds the year to the clock %s of another year: %s', (iso, s) => {
    expect(formatClock(iso, now)).toBe(s);
  });

  describe('formatStateTime', () => {
    // Local time, as the tests' time zone has it: no Z.
    const at = new Date('2026-11-28T12:00:00');
    it('writes the weekday, the date with the year and the clock in full', () => {
      expect(formatStateTime('2026-11-28T03:12:00', at, 'full')).toBe('Sa 28.11.2026 03:12');
      expect(formatStateTime('2026-11-27T23:59:59', at, 'full')).toBe('Fr 27.11.2026 23:59');
      expect(formatStateTime('2027-01-03T00:05:00', at, 'full')).toBe('So 03.01.2027 00:05');
    });
    it('says today and yesterday in a list, else the whole date', () => {
      expect(formatStateTime('2026-11-28T03:12:00', at, 'list')).toBe('Heute 03:12');
      expect(formatStateTime('2026-11-27T03:12:00', at, 'list')).toBe('Gestern 03:12');
      expect(formatStateTime('2026-11-26T03:12:00', at, 'list')).toBe('Do 26.11.2026 03:12');
      // Tomorrow is no word of a list of states: the whole date.
      expect(formatStateTime('2026-11-29T03:12:00', at, 'list')).toBe('So 29.11.2026 03:12');
      expect(formatStateTime('2026-12-31T22:00:00', new Date('2027-01-01T08:00:00'), 'list')).toBe('Gestern 22:00');
    });
    it('reads an instant with Z in the local time', () => {
      const instant = new Date(2026, 10, 28, 3, 12).toISOString();
      expect(formatStateTime(instant, at, 'full')).toBe('Sa 28.11.2026 03:12');
      expect(formatStateTime(instant, at, 'list')).toBe('Heute 03:12');
    });
  });

  it('says yesterday across the turn of the year', () => {
    expect(formatClock('2026-12-31T22:00:00', new Date('2027-01-01T08:00:00'))).toBe('gestern 22:00');
  });

  it.each([['2026-12-01T03:01:07', '03:01:07'], ['2026-12-01T23:00:00', '23:00:00']])('formats the time of %s as %s', (iso, s) => {
    expect(formatTime(iso)).toBe(s);
  });

  // Every space a protected one (U+00A0): a duration does not break inside.
  it.each([[4, '4\u00a0s'], [100, '1\u00a0min\u00a040'], [372, '6\u00a0min\u00a012'],
    [3900, '1\u00a0h\u00a005\u00a0min']])('formats %d s as %s', (n, s) => {
    expect(formatDuration(n)).toBe(s);
  });

  it.each([[1, '1 Sekunde'], [15, '15 Sekunden'], [119, '119 Sekunden'], [120, '2 Minuten'], [900, '15 Minuten'],
    [7220, '121 Minuten'], [7415, '124 Minuten'], [121, '3 Minuten'], [14.2, '15 Sekunden'], [0.4, '1 Sekunde'],
    [119.5, '120 Sekunden']])('names the limit of %d s as %s, never shorter than it was', (n, s) => {
    expect(formatLimit(n)).toBe(s);
  });

  it.each([[0.43, '43 %'], [0, '0 %'], [1, '100 %'], [0.005, '1 %'], [0.29, '29 %'], [null, '']])(
    'formats the share %s as %j',
    (value, s) => {
      expect(formatPercent(value)).toBe(s);
    },
  );

  const rhythms: [Schedule, string][] = [
    [{ kind: 'daily', time: '03:00' }, 'täglich 03:00'],
    [{ kind: 'weekdays', weekdays: [7], time: '04:00' }, 'sonntags 04:00'],
    [{ kind: 'weekdays', weekdays: [4, 1], time: '02:00' }, 'montags, donnerstags 02:00'],
    [{ kind: 'everyDays', days: 2, time: '02:00', from: '2026-12-01' }, 'alle 2 Tage um 02:00'],
    [{ kind: 'monthly', day: 1, time: '03:00' }, 'monatlich am 1. um 03:00'],
    [{ kind: 'manual' }, 'nur von Hand'],
  ];
  it.each(rhythms)('names the rhythm %j in few words', (schedule, text) => {
    expect(formatRhythm(schedule)).toBe(text);
  });
});

describe('formatStep', () => {
  /** A step as the server sends it; tests name only what matters. */
  const step = (partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep =>
    ({ at: '', level: 'info', detail: null, itemName: null, data: {}, ...partial }) as RunStep;

  it('container_stopped says the seconds', () => {
    expect(formatStep(step({ code: 'container_stopped', itemName: 'Nextcloud', data: { seconds: 4 } }))).toBe('Nextcloud angehalten (4 s).');
  });
  it('container_started says the seconds of the start when the line has them, and keeps the old sentence without', () => {
    const started = (data: RunStep['data']) => formatStep(step({ code: 'container_started', itemName: 'Nextcloud', data }));
    expect(started({ healthy: 0, seconds: 7 })).toBe('Nextcloud wieder gestartet (7 s).');
    expect(started({ healthy: 1, seconds: 12 })).toBe('Nextcloud wieder gestartet und meldet „gesund“ (12 s).');
    expect(started({ healthy: 0 })).toBe('Nextcloud wieder gestartet.');
    expect(started({ healthy: 1 })).toBe('Nextcloud wieder gestartet und meldet „gesund“.');
  });
  it('container_downtime names the container and how long it stood', () => {
    const text = formatStep(step({ code: 'container_downtime', itemName: 'Nextcloud', data: { seconds: 95 } }));
    expect(text).toBe(`Nextcloud stand ${formatDuration(95)}.`);
    expect(text).toMatch(/^Nextcloud stand \S/u);
  });
  it('words every step code of the whole restore, in a restore run and in a recovery run', () => {
    // container_group_refused says what the app did by the kind of the run: see the test of I4 below.
    const cases: [Partial<RunStep> & Pick<RunStep, 'code'>, string][] = [
      [{ code: 'whole_restore_set_aside', itemName: 'Nextcloud', data: { path: '/mnt/user/appdata/nc', aside: '/mnt/user/appdata/nc.alt-2026-12-03-1200' } }, '/mnt/user/appdata/nc liegt jetzt als /mnt/user/appdata/nc.alt-2026-12-03-1200.'],
      [{ code: 'whole_restore_deleted', itemName: 'Nextcloud', data: { path: '/p' } }, '/p gelöscht (ohne Sicherheitskopie).'],
      [{ code: 'whole_restore_done', itemName: 'Nextcloud' }, 'Nextcloud ganz zurückgespielt.'],
      [{ code: 'whole_restore_failed', itemName: 'Nextcloud', data: { path: '/p', phase: 'rename' } }, 'Umbenennen von /p scheiterte.'],
      [{ code: 'whole_restore_failed', itemName: 'Nextcloud', data: { path: '/p', phase: 'delete' } }, 'Löschen von /p scheiterte.'],
      [{ code: 'whole_restore_failed', itemName: 'Nextcloud', data: { path: '/p', phase: 'restore' } }, 'Zurückspielen von /p scheiterte.'],
      [{ code: 'whole_restore_undone', itemName: 'Nextcloud', data: { path: '/p' } }, '/p ist wieder wie vorher.'],
      [{ code: 'whole_restore_partial_aside', itemName: 'Nextcloud', data: { path: '/p', aside: '/p.unvollstaendig-1' } }, 'Das halb Zurückgespielte von /p liegt als /p.unvollstaendig-1.'],
      [{ code: 'whole_restore_undo_failed', itemName: 'Nextcloud', data: { path: '/p', aside: '/p.alt-1' } }, '/p.alt-1 ließ sich nicht zurückbenennen; die alten Daten liegen dort.'],
      [{ code: 'whole_restore_undo_failed', itemName: 'Nextcloud', data: { path: '/p', aside: '/p.alt-1', gone: 1 } }, '/p.alt-1 ist nicht mehr da; die alten Daten ließen sich nicht zurückholen.'],
      [{ code: 'whole_restore_failed', itemName: 'Nextcloud', data: { path: '/p', phase: 'start' } }, 'Die App hat das Zurückspielen von Nextcloud nicht begonnen; nichts wurde angefasst. Im Log des Containers steht mehr.'],
      [{ code: 'whole_restore_left_off', itemName: 'Nextcloud', data: { names: 'Nextcloud' } }, 'Nextcloud bleibt aus: Seine Daten sind nicht vollständig zurück. Spiel den Stand noch einmal zurück und starte Nextcloud danach in Unraid.'],
      [{ code: 'whole_restore_left_off', itemName: 'MariaDB', data: { names: 'MariaDB, Nextcloud' } }, 'MariaDB bleibt aus: Seine Daten sind nicht vollständig zurück. Auch Nextcloud bleibt aus, weil er MariaDB braucht. Spiel den Stand von MariaDB noch einmal zurück und starte danach beide in Unraid.'],
      [{ code: 'whole_restore_left_off', itemName: 'MariaDB', data: { names: 'MariaDB, Nextcloud, Collabora' } }, 'MariaDB bleibt aus: Seine Daten sind nicht vollständig zurück. Auch Nextcloud, Collabora bleiben aus, weil sie MariaDB brauchen. Spiel den Stand von MariaDB noch einmal zurück und starte danach alle in Unraid.'],
      // The container itself is named by the step's itemName, wherever it stands in the list (I8).
      [{ code: 'whole_restore_left_off', itemName: 'MariaDB', data: { names: 'Nextcloud, MariaDB' } }, 'MariaDB bleibt aus: Seine Daten sind nicht vollständig zurück. Auch Nextcloud bleibt aus, weil er MariaDB braucht. Spiel den Stand von MariaDB noch einmal zurück und starte danach beide in Unraid.'],
      [{ code: 'whole_restore_left_off', itemName: null, data: { names: 'MariaDB, Nextcloud' } }, 'MariaDB bleibt aus: Seine Daten sind nicht vollständig zurück. Auch Nextcloud bleibt aus, weil er MariaDB braucht. Spiel den Stand von MariaDB noch einmal zurück und starte danach beide in Unraid.'],
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud' }, 'Seit der Prüfung hat sich etwas geändert; die App hat nichts angefasst. Prüf noch einmal.'],
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud', data: { open: 1 } }, 'Ein früheres Zurückspielen eines ganzen Containers ist nicht abgeschlossen; die App hat nichts angefasst. Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.'],
      // The way back at the start did not undo (M4 of the review of task 15): by cause.
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud', data: { open: 1, cause: 'paused', name: 'Nextcloud', by: 'MariaDB' } }, 'Das unterbrochene Zurückspielen von Nextcloud ist noch nicht zurückgenommen: MariaDB ist pausiert. Setze MariaDB in Unraid fort oder halte ihn an, und starte dann den Container dieser App neu.'],
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud', data: { open: 1, cause: 'stop', name: 'Nextcloud', by: 'MariaDB' } }, 'Das unterbrochene Zurückspielen von Nextcloud ist noch nicht zurückgenommen: MariaDB ließ sich nicht anhalten. Halte MariaDB in Unraid an, und starte dann den Container dieser App neu.'],
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud', data: { open: 1, cause: 'docker', name: 'Nextcloud', by: 'Nextcloud' } }, 'Das unterbrochene Zurückspielen von Nextcloud ist noch nicht zurückgenommen: Docker hat nicht geantwortet. Starte den Container dieser App neu.'],
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud', data: { open: 1, cause: 'own', name: 'Nextcloud', by: 'unraid-backup' } }, 'Das unterbrochene Zurückspielen von Nextcloud ist noch nicht zurückgenommen: Zu seiner Gruppe gehört diese App selbst. Nimm die Abhängigkeit unter „Docker“ heraus, und starte dann den Container dieser App neu.'],
      // An unknown cause keeps the sentence of task 14.
      [{ code: 'whole_restore_changed', itemName: 'Nextcloud', data: { open: 1, cause: 'anders', name: 'Nextcloud', by: 'X' } }, 'Ein früheres Zurückspielen eines ganzen Containers ist nicht abgeschlossen; die App hat nichts angefasst. Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.'],
      [{ code: 'whole_restore_kept_copy', itemName: 'Nextcloud' }, 'Der Platz reicht jetzt; die App hat doch eine Sicherheitskopie behalten.'],
      [{ code: 'whole_restore_kept_copy', itemName: 'Nextcloud', data: { unknown: 1 } }, 'Die App konnte nicht feststellen, ob der Platz reicht. Die Sicherheitskopie bleibt deshalb.'],
      [{ code: 'whole_restore_container_gone', itemName: 'Nextcloud', data: { template: 1 } }, t.docker.whole.goneAfter('Nextcloud')],
      [{ code: 'whole_restore_container_gone', itemName: 'Nextcloud' }, 'Nextcloud gibt es in Docker nicht mehr. Die Daten sind zurück, die Vorlage nicht. Richte ihn in Unraid neu ein, zum Beispiel unter „Apps“, „Previous Apps“, oder neu aus dem App-Store.'],
      [{ code: 'template_written', itemName: 'Nextcloud' }, 'Unraid-Vorlage von Nextcloud wieder angelegt.'],
      [{ code: 'template_write_failed', itemName: 'Nextcloud' }, 'Die Unraid-Vorlage von Nextcloud ließ sich nicht anlegen. Die Daten sind zurück.'],
    ];
    for (const [partial, text] of cases) {
      expect(formatStep(step(partial), 'restore'), partial.code).toBe(text);
      expect(formatStep(step(partial), 'recovery'), partial.code).toBe(text);
    }
  });
  describe('a container step says what the app did, by the kind of its run (I4)', () => {
    type Case = [Partial<RunStep> & Pick<RunStep, 'code'>, string];
    const at = (code: RunStep['code'], data: RunStep['data'] = {}): Partial<RunStep> & Pick<RunStep, 'code'> => ({ code, itemName: 'Nextcloud', data });
    // The codes runGroup and the whole restore write (group-run.ts, restore-run.ts), and the pass over the crash list (recovery.ts).
    const restore: Case[] = [
      [at('container_was_off'), 'Nextcloud war schon aus; die App hat ihn nicht angehalten, er bleibt aus.'],
      [at('container_paused'), 'Nextcloud ist pausiert; die App hat ihn nicht angefasst und seine Daten nicht zurückgeholt.'],
      [at('container_group_refused', { cause: 'paused', by: 'MariaDB' }), 'Nichts zurückgeholt: MariaDB in der Gruppe von Nextcloud ist pausiert.'],
      [at('container_group_refused', { cause: 'own', by: 'unraid-backup' }), 'Nichts zurückgeholt: unraid-backup in der Gruppe von Nextcloud ist diese App selbst.'],
      [at('container_group_refused', { cause: 'restore', by: 'MariaDB' }), 'Nichts zurückgeholt: Für MariaDB ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.'],
      [at('docker_unreachable', { access: 'unreachable' }), 'Docker antwortete nicht. Die App hat Nextcloud nicht angehalten.'],
      [at('container_stop_failed', { group: 0 }), 'Nextcloud ließ sich nicht anhalten. Die App hat nichts zurückgeholt.'],
      [at('container_stop_failed', { group: 1 }), 'Nextcloud ließ sich nicht anhalten. Die App hat nichts zurückgeholt und die schon angehaltenen Container wieder gestartet.'],
      [at('container_gone'), 'Nextcloud gibt es in Docker nicht mehr; die App holt die Daten ohne Anhalten zurück.'],
      [at('container_gone_before_start'), 'Nextcloud wurde während des Zurückholens gelöscht; die App konnte ihn nicht wieder starten.'],
      [at('container_recreated'), 'Nextcloud wurde während des Zurückholens neu angelegt (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.'],
      [at('container_started_meanwhile'), 'Nextcloud wurde während des Zurückholens gestartet, nicht von der App.'],
    ];
    const recovery: Case[] = [
      [at('container_was_off'), 'Nextcloud war schon aus; die App hat ihn nicht angehalten, er bleibt aus.'],
      [at('container_paused'), 'Nextcloud ist pausiert; die App hat ihn nicht angefasst.'],
      [at('container_group_refused', { cause: 'paused', by: 'MariaDB' }), 'Die App hat nichts angefasst: MariaDB in der Gruppe von Nextcloud ist pausiert.'],
      [at('container_group_refused', { cause: 'own', by: 'unraid-backup' }), 'Die App hat nichts angefasst: unraid-backup in der Gruppe von Nextcloud ist diese App selbst.'],
      [at('container_group_refused', { cause: 'restore', by: 'MariaDB' }), 'Die App hat nichts angefasst: Für MariaDB ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.'],
      [at('docker_unreachable', { access: 'unreachable' }), 'Docker antwortete nicht. Die App hat Nextcloud nicht angehalten.'],
      [at('container_stop_failed', { group: 0 }), 'Nextcloud ließ sich nicht anhalten. Die App hat keine Daten angefasst.'],
      [at('container_stop_failed', { group: 1 }), 'Nextcloud ließ sich nicht anhalten. Die App hat keine Daten angefasst und die schon angehaltenen Container wieder gestartet.'],
      [at('container_gone'), 'Nextcloud gibt es in Docker nicht mehr; die App räumt ohne Anhalten auf.'],
      [at('container_gone_before_start'), 'Nextcloud wurde gelöscht, während er angehalten war; die App konnte ihn nicht wieder starten.'],
      [at('container_recreated'), 'Nextcloud wurde neu angelegt, während er angehalten war (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.'],
      [at('container_started_meanwhile'), 'Nextcloud wurde gestartet, während er angehalten war, nicht von der App.'],
      [at('container_restarted_after_crash'), 'Nextcloud war von der App noch angehalten, als sie neu startete. Die App hat ihn wieder gestartet.'],
    ];
    // Words that say what the app did and are true in every kind of run.
    const same: Case[] = [
      [at('container_stopped', { seconds: 4 }), 'Nextcloud angehalten (4 s).'],
      [at('container_killed', { seconds: 60 }), 'Nextcloud reagierte nicht in 60 Sekunden; Docker hat ihn hart beendet.'],
      [at('container_started', { healthy: 0 }), 'Nextcloud wieder gestartet.'],
      [at('container_started', { healthy: 1 }), 'Nextcloud wieder gestartet und meldet „gesund“.'],
      [at('container_not_healthy'), 'Nextcloud läuft wieder, meldete aber nach 2 Minuten nicht „gesund“.'],
      [at('container_start_failed'), 'Nextcloud ließ sich nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du, woran es liegt.'],
    ];
    // A backup keeps every sentence it had.
    const backup: Case[] = [
      [at('container_was_off'), 'Nextcloud war schon aus; gesichert ohne Anhalten, bleibt aus.'],
      [at('container_paused'), 'Nextcloud ist pausiert; die App hat ihn nicht angefasst und nicht gesichert.'],
      [at('container_group_refused', { cause: 'paused', by: 'MariaDB' }), 'Nextcloud nicht gesichert: MariaDB in seiner Gruppe ist pausiert.'],
      [at('container_group_refused', { cause: 'own', by: 'MariaDB' }), 'Nextcloud nicht gesichert: MariaDB in seiner Gruppe ist diese App selbst.'],
      [at('container_group_refused', { cause: 'restore', by: 'Nextcloud' }), 'Nextcloud nicht gesichert: Für Nextcloud ist ein Zurückspielen des ganzen Containers noch nicht abgeschlossen. Starte den Container dieser App neu, damit sie aufräumt.'],
      [at('docker_unreachable'), 'Docker antwortete nicht. Die App hat Nextcloud nicht angehalten und nicht gesichert.'],
      [at('container_stop_failed', { group: 0 }), 'Nextcloud ließ sich nicht anhalten. Die App hat ihn nicht gesichert.'],
      [at('container_stop_failed', { group: 1 }), 'Nextcloud ließ sich nicht anhalten. Die App hat Nextcloud und seine Gruppe nicht gesichert und die schon angehaltenen Container wieder gestartet.'],
      [at('container_gone'), 'Nextcloud gibt es in Docker nicht mehr; nichts gesichert.'],
      [at('container_gone_before_start'), 'Nextcloud wurde während des Backups gelöscht; die App konnte ihn nicht wieder starten.'],
      [at('container_recreated'), 'Nextcloud wurde während des Backups neu angelegt (zum Beispiel durch ein Update). Die App hat den neuen Container gestartet.'],
      [at('container_started_meanwhile'), 'Nextcloud wurde während des Backups gestartet, nicht von der App. Dieser Stand kann uneinheitlich sein.'],
      [at('container_restarted_after_crash'), 'Nextcloud war von einem Backup noch angehalten, als die App neu startete. Die App hat ihn wieder gestartet.'],
    ];
    const name = ([partial]: Case) => `${partial.code} ${JSON.stringify(partial.data)}`;

    it.each(restore.map((one) => [name(one), ...one] as const))('restore: %s', (_, partial, text) => {
      expect(formatStep(step(partial), 'restore')).toBe(text);
    });
    it.each(recovery.map((one) => [name(one), ...one] as const))('recovery: %s', (_, partial, text) => {
      expect(formatStep(step(partial), 'recovery')).toBe(text);
    });
    it.each(same.map((one) => [name(one), ...one] as const))('every kind: %s', (_, partial, text) => {
      for (const kind of ['backup', 'restore', 'recovery'] as const) expect(formatStep(step(partial), kind), kind).toBe(text);
    });
    it.each(backup.map((one) => [name(one), ...one] as const))('backup, unchanged: %s', (_, partial, text) => {
      expect(formatStep(step(partial))).toBe(text);
      expect(formatStep(step(partial), 'backup')).toBe(text);
    });
    it('no container step of a restore or a recovery run says „gesichert“ or „Backup“', () => {
      for (const [partial] of [...restore, ...recovery, ...same]) {
        for (const kind of ['restore', 'recovery'] as const) expect(formatStep(step(partial), kind), `${kind} ${partial.code}`).not.toMatch(/gesichert|Backup/);
      }
    });
  });

  it('words every StepCode of api-types.ts (a new one without wording fails here)', () => {
    const source = readFileSync(join(__dirname, '../../server/src/api-types.ts'), 'utf8');
    const block = source.slice(source.indexOf('export type StepCode ='), source.indexOf('export type FailureReason'));
    const codes = [...block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').matchAll(/'([a-z0-9_]+)'/g)].map((one) => one[1]!);
    expect(codes).toContain('template_write_failed');
    // Codes of earlier stages that the log shows by their code (the wording is the owner's to add); parts c and d have none.
    const BY_CODE_ONLY = new Set(['prune_deferred', 'limit_changed']);
    const unworded: string[] = [];
    for (const code of codes) {
      const text = formatStep(step({ code: code as RunStep['code'], itemName: 'Nextcloud', data: { path: '/p', aside: '/a', phase: 'rename', cause: 'own', by: 'X', names: 'A' } }));
      if (text.endsWith(code) && !BY_CODE_ONLY.has(code)) unworded.push(code);
    }
    expect(unworded).toEqual([]);
  });
  it('choice_changed names the pair and says that the backup starts anew', () => {
    expect(formatStep(step({ code: 'choice_changed', itemName: 'Fotos', data: { targetName: 'Storage Box' } })))
      .toBe('Fotos \u2192 Storage Box: Auswahl der Unterordner geändert. Das Backup beginnt mit der neuen Auswahl neu; schon Hochgeladenes muss nicht noch einmal hoch.');
  });
  it('container_started with healthy says so', () => {
    expect(formatStep(step({ code: 'container_started', itemName: 'Nextcloud', data: { healthy: 1 } }))).toBe('Nextcloud wieder gestartet und meldet „gesund“.');
    expect(formatStep(step({ code: 'container_started', itemName: 'Nextcloud', data: { healthy: 0 } }))).toBe('Nextcloud wieder gestartet.');
  });
  it('container_stop_failed with a group names it', () => {
    const plain = formatStep(step({ code: 'container_stop_failed', itemName: 'Plex', data: { group: 0 } }));
    const group = formatStep(step({ code: 'container_stop_failed', itemName: 'Plex', data: { group: 1 } }));
    expect(plain).toBe('Plex ließ sich nicht anhalten. Die App hat ihn nicht gesichert.');
    expect(group).not.toBe(plain);
    expect(group.startsWith('Plex')).toBe(true);
  });
  it('path_not_saved names path and reason', () => {
    expect(formatStep(step({ code: 'path_not_saved', itemName: 'Plex', data: { path: '/mnt/user/Medien', reason: 'outside' } })))
      .toBe('Plex: Der Pfad /mnt/user/Medien wurde nicht gesichert (liegt außerhalb von /mnt, die App kann ihn nicht lesen).');
  });
  it('a container step with a target gets no pair arrow and no prefix', () => {
    const text = formatStep(step({ code: 'container_stopped', itemName: 'Nextcloud', data: { seconds: 4, targetName: 'Google Drive', targetKind: 'gdrive' } }));
    expect(text).toBe('Nextcloud angehalten (4 s).');
    expect(text).not.toMatch(/→|: /);
  });

  it.each([
    [{ code: 'backup_done', itemName: 'Dokumente', data: { newBytes: 1_200_000_000, files: 3412, durationSeconds: 100 } }, 'Dokumente: 1,2\u00a0GB neu gesichert, 3412 Dateien, 1\u00a0min\u00a040'],
    [{ code: 'backup_failed', itemName: 'Fotos', data: { reason: 'wrong_password' } }, 'Fotos: Backup fehlgeschlagen. Das Backup-Passwort passt nicht zum Ziel.'],
    [{ code: 'target_unreachable', itemName: 'Fotos', data: {} }, 'Fotos: Das Ziel ist nicht erreichbar. Ist die Platte eingehängt?'],
    [
      { code: 'signin_expired', itemName: 'ub-onedrive', data: { targetName: 'OneDrive', targetKind: 'onedrive' } },
      'ub-onedrive \u2192 OneDrive: Die Anmeldung bei Microsoft ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.',
    ],
    [
      { code: 'signin_expired', itemName: 'ub-gdrive', data: { targetName: 'Google Drive', targetKind: 'gdrive' } },
      'ub-gdrive \u2192 Google Drive: Die Anmeldung bei Google ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.',
    ],
    [
      { code: 'gdrive_access_refused', itemName: 'ub-gdrive', data: { targetName: 'Google Drive', targetKind: 'gdrive' } },
      'ub-gdrive \u2192 Google Drive: Google lehnt den Zugang der App ab. Es wurde nichts gesichert. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.',
    ],
    [
      { code: 'gdrive_access_refused', itemName: null, data: { targetName: 'Google Drive', targetKind: 'gdrive' } },
      'Google Drive: Google lehnt den Zugang der App ab. Es wurde nichts gesichert. Prüf unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.',
    ],
    [
      { code: 'backup_failed', itemName: 'Fotos', data: { reason: 'upload_limit' } },
      'Fotos: Backup fehlgeschlagen. Google nimmt gerade nichts mehr an: Entweder sind heute schon 750 GB hochgeladen, oder es waren zu viele Anfragen in kurzer Zeit. Der nächste Lauf macht weiter.',
    ],
    [{ code: 'file_unreadable', itemName: 'Fotos', data: { path: '/mnt/user/Fotos/x.jpg' } }, 'Fotos: Datei nicht lesbar: /mnt/user/Fotos/x.jpg'],
    [{ code: 'interrupted', itemName: null, data: {} }, 'Der Lauf wurde unterbrochen, weil die App angehalten oder neu gestartet wurde'],
  ])('describes %j', (partial, text) => {
    expect(formatStep({ at: '', level: 'info', detail: null, ...partial } as RunStep)).toBe(text);
  });

  it.each([
    [{ code: 'states_removed', itemName: 'Fotos', data: { count: 1 } }, 'Fotos: 1 alter Stand entfernt. Den Speicherplatz gibt das Aufräumen frei.'],
    [{ code: 'states_removed', itemName: 'Fotos', data: { count: 3 } }, 'Fotos: 3 alte Stände entfernt. Den Speicherplatz gibt das Aufräumen frei.'],
    [
      { code: 'retention_paused', itemName: 'Dokumente', level: 'warning', data: { sizeBytes: 12_000_000_000, previousBytes: 48_000_000_000 } },
      'Dokumente: Der Ordner ist viel kleiner als zuvor (12\u00a0GB statt 48\u00a0GB). Alte Stände bleiben erhalten, bis du bestätigst, dass das so sein soll.',
    ],
    [
      { code: 'retention_failed', itemName: null, level: 'warning', data: { reason: 'locked' } },
      'Alte Stände ließen sich nicht vollständig entfernen. Das Ziel ist gesperrt. Der nächste Lauf versucht es wieder.',
    ],
    [
      { code: 'retention_failed', itemName: null, level: 'warning', data: { reason: 'disk_full' } },
      'Alte Stände ließen sich nicht vollständig entfernen. disk_full Der nächste Lauf versucht es wieder.',
    ],
  ])('describes what became of the old states: %j', (partial, text) => {
    expect(formatStep({ at: '', level: 'info', detail: null, ...partial } as RunStep)).toBe(text);
  });

  it.each([
    [{ code: 'states_deleted', itemName: null, data: { count: 1 } }, '1 Stand gelöscht. Den Speicherplatz gibt das Aufräumen frei.'],
    [{ code: 'states_deleted', itemName: null, data: { count: 3 } }, '3 Stände gelöscht. Den Speicherplatz gibt das Aufräumen frei.'],
    [{ code: 'states_deleted', itemName: 'Dokumente', data: { count: 3 } }, 'Dokumente: 3 Stände gelöscht. Den Speicherplatz gibt das Aufräumen frei.'],
    [
      { code: 'delete_failed', itemName: null, level: 'error', data: { reason: 'locked' } },
      'Backups löschen fehlgeschlagen. Das Ziel ist gesperrt. Der Ordner wurde nicht entfernt.',
    ],
    [
      { code: 'delete_timed_out', itemName: null, level: 'error', data: {} },
      'Die App hat das Löschen nach 2 Minuten beendet, bevor es fertig war. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.',
    ],
  ])('describes the deletion of the backups of a folder: %j', (partial, text) => {
    expect(formatStep({ at: '', level: 'info', detail: null, ...partial } as RunStep)).toBe(text);
  });

  it('says what an interruption leaves, by the kind of the run', () => {
    const interrupted = step({ code: 'interrupted', level: 'warning' });
    expect(formatStep(interrupted)).toBe('Der Lauf wurde unterbrochen, weil die App angehalten oder neu gestartet wurde');
    expect(formatStep(interrupted, 'backup')).toBe('Der Lauf wurde unterbrochen, weil die App angehalten oder neu gestartet wurde');
    expect(formatStep(interrupted, 'delete')).toBe(
      'Das Löschen wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.',
    );
    expect(formatStep(interrupted, 'prune')).toBe(
      'Das Aufräumen wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Die Backups sind vollständig; das nächste Aufräumen holt es nach.',
    );
  });

  it.each([
    [
      { code: 'pruned', data: { freedBytes: 3_200_000_000, durationSeconds: 125, targetName: 'Lokale Platte' } },
      'Aufgeräumt: 3,2\u00a0GB frei geworden am Ziel \u201eLokale Platte\u201c, 2\u00a0min\u00a005',
    ],
    [
      { code: 'pruned', data: { freedBytes: 0, durationSeconds: 4, targetName: 'Lokale Platte' } },
      'Aufgeräumt: Am Ziel \u201eLokale Platte\u201c wurde nichts frei, 4\u00a0s',
    ],
    [
      { code: 'prune_failed', level: 'warning', data: { reason: 'target_full', targetName: 'Lokale Platte' } },
      'Aufräumen am Ziel \u201eLokale Platte\u201c fehlgeschlagen. Kein Platz mehr: Das Ziel oder der Datenordner der App ist voll. Was am Ziel noch belegt ist, gibt erst ein gelungenes Aufräumen frei.',
    ],
    [
      { code: 'prune_failed', level: 'warning', data: { reason: 'disk_full', targetName: 'Lokale Platte' } },
      'Aufräumen am Ziel \u201eLokale Platte\u201c fehlgeschlagen. disk_full Was am Ziel noch belegt ist, gibt erst ein gelungenes Aufräumen frei.',
    ],
    [
      { code: 'prune_unreachable', level: 'warning', data: { targetName: 'Lokale Platte' } },
      'Aufräumen ausgelassen: Das Ziel \u201eLokale Platte\u201c ist nicht erreichbar. Ist die Platte eingehängt?',
    ],
    [
      { code: 'prune_unreachable', level: 'warning', data: { targetName: 'Lokale Platte', targetKind: 'local' } },
      'Aufräumen ausgelassen: Das Ziel \u201eLokale Platte\u201c ist nicht erreichbar. Ist die Platte eingehängt?',
    ],
    [
      { code: 'prune_unreachable', level: 'warning', data: { targetName: 'Storage Box', targetKind: 'storagebox' } },
      'Aufräumen ausgelassen: Das Ziel \u201eStorage Box\u201c ist nicht erreichbar. Prüf die Verbindung.',
    ],
    [
      { code: 'prune_unreachable', level: 'warning', data: { targetName: 'SFTP', targetKind: 'sftp' } },
      'Aufräumen ausgelassen: Das Ziel \u201eSFTP\u201c ist nicht erreichbar. Prüf die Verbindung.',
    ],
    [
      { code: 'prune_states_missing', level: 'warning', data: { expected: 13, found: 11, targetName: 'Lokale Platte' } },
      'Aufräumen ausgelassen: Am Ziel \u201eLokale Platte\u201c sind nur 11 von 13 Ständen zu sehen. Fehlt eine Platte? Es wurde nichts aufgeräumt.',
    ],
  ] as const)('describes the clean-up of a target: %j', (partial, text) => {
    expect(formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>), 'prune')).toBe(text);
    // In a backup run the clean-up says the same.
    expect(formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>))).toBe(text);
  });

  describe('when something did not answer in time', () => {
    const late = { reason: 'timed_out', limitSeconds: 60, targetName: 'Lokale Platte' };

    it('names the target and its limit in a run and in a deletion', () => {
      const unreachable = step({ code: 'target_unreachable', itemName: 'Dokumente', level: 'error', data: late });
      // A step of one folder in one target names the target before the sentence, so the sentence does not name it again.
      expect(formatStep(unreachable)).toBe(
        'Dokumente \u2192 Lokale Platte: Das Ziel hat nicht innerhalb von 60 Sekunden geantwortet. Ist die Platte eingehängt? Die App versucht es beim nächsten Lauf wieder.',
      );
      expect(formatStep(unreachable, 'delete')).toBe(
        'Dokumente \u2192 Lokale Platte: Das Ziel hat nicht innerhalb von 60 Sekunden geantwortet. Der Ordner wurde nicht entfernt.',
      );
      // Without a folder the sentence names the target itself.
      const noFolder = step({ code: 'target_unreachable', level: 'error', data: late });
      expect(formatStep(noFolder)).toBe(
        'Das Ziel \u201eLokale Platte\u201c hat nicht innerhalb von 60 Sekunden geantwortet. Ist die Platte eingehängt? Die App versucht es beim nächsten Lauf wieder.',
      );
    });

    it.each([
      [
        { code: 'backup_failed', itemName: 'Dokumente', level: 'error', data: { reason: 'stalled', limitSeconds: 900 } },
        'Dokumente: Backup fehlgeschlagen. 15 Minuten lang ging nichts voran. Die App hat das Backup deshalb beendet; der nächste Lauf versucht es wieder.',
      ],
      [
        { code: 'backup_failed', itemName: 'Dokumente', level: 'error', data: { reason: 'timed_out', limitSeconds: 10 } },
        'Dokumente: Backup fehlgeschlagen. Der Ordner hat nicht innerhalb von 10 Sekunden geantwortet. Ist die Platte eingehängt? Der nächste Lauf versucht es wieder.',
      ],
      [
        { code: 'retention_failed', itemName: null, level: 'warning', data: { reason: 'timed_out', limitSeconds: 300 } },
        'Alte Stände ließen sich nicht vollständig entfernen. Keine Antwort innerhalb von 5 Minuten. Der nächste Lauf versucht es wieder.',
      ],
      [
        { code: 'prune_failed', itemName: null, level: 'warning', data: { reason: 'timed_out', limitSeconds: 120, targetName: 'Lokale Platte' } },
        'Aufräumen am Ziel \u201eLokale Platte\u201c fehlgeschlagen. Keine Antwort innerhalb von 2 Minuten. Was am Ziel noch belegt ist, gibt erst ein gelungenes Aufräumen frei.',
      ],
      [
        { code: 'prune_unreachable', itemName: null, level: 'warning', data: late },
        'Aufräumen ausgelassen: Das Ziel \u201eLokale Platte\u201c hat nicht innerhalb von 60 Sekunden geantwortet. Das nächste Aufräumen holt es nach.',
      ],
      [
        { code: 'prune_timed_out', itemName: null, level: 'warning', data: { targetName: 'Lokale Platte', limitSeconds: 7415 } },
        'Die App hat das Aufräumen am Ziel \u201eLokale Platte\u201c nach 124 Minuten beendet, bevor es fertig war. Die Backups sind vollständig; das nächste Aufräumen holt es nach. Steht das nach jedem Aufräumen da, reicht diese Zeit für dein Ziel nicht aus: Melde es dann.',
      ],
      [
        { code: 'delete_failed', itemName: null, level: 'error', data: { reason: 'timed_out', limitSeconds: 120 } },
        'Backups löschen fehlgeschlagen. Keine Antwort innerhalb von 2 Minuten. Der Ordner wurde nicht entfernt.',
      ],
    ] as const)('names the limit: %j', (partial, text) => {
      expect(formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>))).toBe(text);
    });

    it.each([
      [{ code: 'backup_failed', data: { reason: 'timed_out' } }, 'Backup fehlgeschlagen. Keine Antwort in der vorgesehenen Zeit.'],
      [
        { code: 'backup_failed', data: { reason: 'stalled' } },
        'Backup fehlgeschlagen. Es ging zu lange nichts voran. Die App hat das Backup deshalb beendet; der nächste Lauf versucht es wieder.',
      ],
      [
        { code: 'target_unreachable', itemName: 'Dokumente', data: { reason: 'timed_out', targetName: 'Lokale Platte' } },
        'Dokumente \u2192 Lokale Platte: Das Ziel ist nicht erreichbar. Ist die Platte eingehängt?',
      ],
      [
        { code: 'target_unreachable', itemName: 'Dokumente', data: { reason: 'timed_out', limitSeconds: 60 } },
        'Dokumente: Das Ziel ist nicht erreichbar. Ist die Platte eingehängt?',
      ],
      [
        { code: 'prune_unreachable', data: { reason: 'timed_out', targetName: 'Lokale Platte' } },
        'Aufräumen ausgelassen: Das Ziel \u201eLokale Platte\u201c ist nicht erreichbar. Ist die Platte eingehängt?',
      ],
      [
        { code: 'target_unreachable', itemName: 'Dokumente', data: { reason: 'timed_out', limitSeconds: 'sechzig', targetName: 'Lokale Platte' } },
        'Dokumente \u2192 Lokale Platte: Das Ziel ist nicht erreichbar. Ist die Platte eingehängt?',
      ],
      [
        { code: 'backup_failed', data: { reason: 'stalled', limitSeconds: 'viel' } },
        'Backup fehlgeschlagen. Es ging zu lange nichts voran. Die App hat das Backup deshalb beendet; der nächste Lauf versucht es wieder.',
      ],
    ] as const)('keeps the sentence without a limit when the step names none: %j', (partial, text) => {
      expect(formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>))).toBe(text);
    });

    it.each([
      [{ targetName: 'Lokale Platte' }],
      [{ targetName: 'Lokale Platte', limitSeconds: Number.NaN }],
      [{ targetName: 'Lokale Platte', limitSeconds: Number.POSITIVE_INFINITY }],
      [{ targetName: 'Lokale Platte', limitSeconds: '7415' }],
      [{ limitSeconds: 7415 }],
      [{ targetName: '', limitSeconds: 7415 }],
    ])('says a clean-up ended at its limit without a number or a name it does not have: %j', (data) => {
      const text = formatStep(step({ code: 'prune_timed_out', level: 'warning', data: data as RunStep['data'] }), 'prune');
      expect(text).toBe(
        'Die App hat das Aufräumen beendet, bevor es fertig war. Die Backups sind vollständig; das nächste Aufräumen holt es nach.',
      );
      expect(text).not.toMatch(/NaN|undefined|Infinity/);
    });

    it('never tells a backup that went silent as cancelled', () => {
      const silent = formatStep(step({ code: 'backup_failed', itemName: 'Dokumente', data: { reason: 'stalled', limitSeconds: 900 } }));
      expect(silent).not.toMatch(/abgebrochen/i);
      expect(formatStep(step({ code: 'backup_failed', data: { reason: 'stalled' } }))).not.toMatch(/abgebrochen/i);
    });
  });

  it('describes a folder that must not be backed up', () => {
    expect(formatStep({ at: '', level: 'error', detail: null, code: 'source_not_allowed', itemName: 'Backups', data: {} }))
      .toBe('Backups: Dieser Ordner darf nicht gesichert werden. Er ist ein Ziel, gehört zur App oder ist eine Verknüpfung');
  });

  it.each([
    [{ code: 'backup_started', itemName: 'Dokumente' }, 'Dokumente: Backup begonnen'],
    [{ code: 'more_unreadable', itemName: 'Fotos', data: { count: 12 } }, 'Fotos: 12 weitere Dateien waren nicht lesbar'],
    [{ code: 'no_target', itemName: 'Fotos' }, 'Fotos: Kein Ziel gewählt'],
    [{ code: 'source_missing', itemName: 'Medien' }, 'Medien: Den Ordner gibt es nicht mehr'],
    [{ code: 'cancelled', itemName: null }, 'Abgebrochen'],
    [{ code: 'backup_done', itemName: 'Fotos', data: { newBytes: 0, files: 1, durationSeconds: 4 } }, 'Fotos: 0\u00a0KB neu gesichert, 1 Datei, 4\u00a0s'],
    [{ code: 'backup_done', itemName: 'Fotos', data: { newBytes: 0, files: 0, durationSeconds: 4 } }, 'Fotos: 0\u00a0KB neu gesichert, 0 Dateien, 4\u00a0s'],
    [{ code: 'more_unreadable', itemName: 'Fotos', data: { count: 1 } }, 'Fotos: 1 weitere Datei war nicht lesbar'],
  ] as const)('describes %j in the words of the table', (partial, text) => {
    expect(formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>))).toBe(text);
  });

  it.each([
    ['wrong_password', 'Das Backup-Passwort passt nicht zum Ziel.'],
    ['repo_missing', 'Am Ziel liegt kein Backup mehr.'],
    ['locked', 'Das Ziel ist gesperrt.'],
    ['not_installed', 'Das Backup-Programm fehlt im Container.'],
    ['killed', 'Das Backup-Programm wurde vom Server beendet, vermutlich wegen zu wenig Arbeitsspeicher.'],
    ['target_full', 'Kein Platz mehr: Das Ziel oder der Datenordner der App ist voll.'],
    ['other', 'Unerwarteter Fehler.'],
  ])('names the reason %s', (reason, text) => {
    expect(formatStep(step({ code: 'backup_failed', itemName: 'Fotos', data: { reason } }))).toBe(
      `Fotos: Backup fehlgeschlagen. ${text}`,
    );
  });

  it('says that the target or the data folder of the app is full', () => {
    expect(formatStep(step({ code: 'backup_failed', data: { reason: 'target_full' } }))).toBe(
      'Backup fehlgeschlagen. Kein Platz mehr: Das Ziel oder der Datenordner der App ist voll.',
    );
  });

  it('leaves out name and colon when the step names no entry', () => {
    expect(formatStep(step({ code: 'backup_failed', data: { reason: 'other' } }))).toBe(
      'Backup fehlgeschlagen. Unerwarteter Fehler.',
    );
  });

  it('gives the code of a step it does not know as its text', () => {
    expect(formatStep(step({ code: 'something_new' as RunStep['code'] }))).toBe('something_new');
    expect(formatStep(step({ code: 'toString' as RunStep['code'], itemName: 'Fotos' }))).toBe('Fotos: toString');
  });

  it('gives the code of a reason it does not know in place of its sentence', () => {
    expect(formatStep(step({ code: 'backup_failed', itemName: 'Fotos', data: { reason: 'disk_full' } }))).toBe(
      'Fotos: Backup fehlgeschlagen. disk_full',
    );
    expect(formatStep(step({ code: 'backup_failed', itemName: 'Fotos', data: { reason: 'toString' } }))).toBe(
      'Fotos: Backup fehlgeschlagen. toString',
    );
  });

  describe('the steps of a USB-Platte, a NAS and S3', () => {
    const usb = { targetName: 'USB-Platte', targetKind: 'usb' };
    const nas = { targetName: 'NAS', targetKind: 'nas' };

    it('tells a missing USB-Platte by whether the app catches the backup up', () => {
      expect(formatStep(step({ code: 'usb_missing', itemName: 'Fotos', level: 'warning', data: { ...usb, catchUp: 1 } }))).toBe(
        'Fotos \u2192 USB-Platte: Die USB-Platte \u201aUSB-Platte\u2018 ist nicht angesteckt oder nicht eingehängt. Steck sie an; die App holt das Backup dann nach.',
      );
      expect(formatStep(step({ code: 'usb_missing', itemName: 'Fotos', level: 'warning', data: { ...usb, catchUp: 0 } }))).toBe(
        'Fotos \u2192 USB-Platte: Die USB-Platte \u201aUSB-Platte\u2018 ist nicht angesteckt oder nicht eingehängt. Es wurde nichts dorthin gesichert.',
      );
      // Without a folder the sentence names the target itself.
      expect(formatStep(step({ code: 'usb_missing', level: 'warning', data: { ...usb, catchUp: 1 } }))).toBe(
        'Die USB-Platte \u201aUSB-Platte\u2018 ist nicht angesteckt oder nicht eingehängt. Steck sie an; die App holt das Backup dann nach.',
      );
    });

    it('tells S3 refusing its key', () => {
      expect(formatStep(step({ code: 's3_access_refused', itemName: 'Fotos', level: 'error', data: { targetName: 'S3', targetKind: 's3' } }))).toBe(
        'Fotos \u2192 S3: Der Anbieter von \u201aS3\u2018 lehnt den Zugangsschlüssel ab. Erzeug beim Anbieter einen neuen, entferne das Ziel und leg es mit dem neuen Schlüssel wieder an; die Backups darin übernimmt die App.',
      );
      expect(formatStep(step({ code: 's3_access_refused', level: 'error', data: { targetName: 'S3', targetKind: 's3' } }))).toBe(
        'Der Anbieter von \u201aS3\u2018 lehnt den Zugangsschlüssel ab. Erzeug beim Anbieter einen neuen, entferne das Ziel und leg es mit dem neuen Schlüssel wieder an; die Backups darin übernimmt die App.',
      );
    });

    it('speaks of a NAS that cannot be reached as of a device in the home network, never of a disk', () => {
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', level: 'error', data: nas }))).toBe(
        'Fotos \u2192 NAS: Das Gerät \u201aNAS\u2018 ist nicht erreichbar. Ist es eingeschaltet und im Heimnetz? Die App versucht es beim nächsten Lauf wieder.',
      );
      expect(formatStep(step({ code: 'target_unreachable', level: 'error', data: nas }))).toBe(
        'Das Gerät \u201aNAS\u2018 ist nicht erreichbar. Ist es eingeschaltet und im Heimnetz? Die App versucht es beim nächsten Lauf wieder.',
      );
    });

    it('speaks of a NAS everywhere else as of a target over the network', () => {
      const late = { ...nas, reason: 'timed_out', limitSeconds: 60 };
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', level: 'error', data: late }))).toBe(
        'Fotos \u2192 NAS: Das Ziel hat nicht innerhalb von 60 Sekunden geantwortet. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.',
      );
      expect(formatStep(step({ code: 'target_unreachable', level: 'error', data: late }))).toBe(
        'NAS: Das Ziel hat nicht innerhalb von 60 Sekunden geantwortet. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.',
      );
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', level: 'error', data: nas }), 'delete')).toBe(
        'Fotos \u2192 NAS: Das Ziel ist nicht erreichbar. Prüf die Verbindung. Der Ordner wurde nicht entfernt.',
      );
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', level: 'error', data: late }), 'delete')).toBe(
        'Fotos \u2192 NAS: Das Ziel hat nicht innerhalb von 60 Sekunden geantwortet. Prüf die Verbindung. Der Ordner wurde nicht entfernt.',
      );
      expect(formatStep(step({ code: 'prune_unreachable', level: 'warning', data: nas }), 'prune')).toBe(
        'Aufräumen ausgelassen: Das Ziel \u201eNAS\u201c ist nicht erreichbar. Prüf die Verbindung.',
      );
      for (const text of [
        formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', level: 'error', data: nas })),
        formatStep(step({ code: 'target_unreachable', level: 'error', data: late })),
        formatStep(step({ code: 'prune_unreachable', level: 'warning', data: nas }), 'prune'),
      ]) expect(text).not.toMatch(/Platte/u);
    });

    it('speaks of S3 as of a target over the internet', () => {
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', level: 'error', data: { targetName: 'S3', targetKind: 's3' } }))).toBe(
        'Fotos \u2192 S3: Das Ziel ist nicht erreichbar. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.',
      );
    });
  });

  describe('the step of a pair', () => {
    const pair = { targetName: 'Google Drive' };

    it('names folder and target before the sentence, and the upload limit of the target at its end', () => {
      const done = step({
        code: 'backup_done', itemName: 'Fotos', data: { newBytes: 1_200_000_000, files: 312, durationSeconds: 372, ...pair, uploadLimitMbit: 20 },
      });
      expect(formatStep(done)).toBe('Fotos \u2192 Google Drive: 1,2\u00a0GB neu gesichert, 312 Dateien, 6\u00a0min\u00a012 (höchstens 20\u00a0Mbit/s)');
      const unlimited = step({ code: 'backup_done', itemName: 'Fotos', data: { newBytes: 1_200_000_000, files: 312, durationSeconds: 372, ...pair } });
      expect(formatStep(unlimited)).toBe('Fotos \u2192 Google Drive: 1,2\u00a0GB neu gesichert, 312 Dateien, 6\u00a0min\u00a012');
    });

    it('builds the line the click-through of the SFTP target looks for (e2e/tests/log-lines.ts)', () => {
      // The same regular expression as targets.spec.ts, part 2, step 4: it must match the protected spaces of the line.
      const built = t.log.pairStep('Dokumente', 'SFTP', t.log.withLimit(t.log.steps.backup_done(formatBytes(4_200), 3, formatDuration(2)), formatMbit(8)));
      expect(built).toMatch(SFTP_BACKED_UP_WITH_LIMIT);
      const done = step({
        code: 'backup_done', itemName: 'Dokumente', data: { newBytes: 4_200, files: 3, durationSeconds: 2, targetName: 'SFTP', uploadLimitMbit: 8 },
      });
      expect(formatStep(done)).toMatch(SFTP_BACKED_UP_WITH_LIMIT);
    });

    it.each([
      [{ code: 'backup_started', data: { ...pair, uploadLimitMbit: 20 } }, 'Fotos \u2192 Google Drive: Backup begonnen (höchstens 20\u00a0Mbit/s)'],
      [{ code: 'states_removed', data: { count: 3, ...pair } }, 'Fotos \u2192 Google Drive: 3 alte Stände entfernt. Den Speicherplatz gibt das Aufräumen frei.'],
      [{ code: 'file_unreadable', data: { path: '/mnt/user/Fotos/x.jpg', ...pair } }, 'Fotos \u2192 Google Drive: Datei nicht lesbar: /mnt/user/Fotos/x.jpg'],
      [{ code: 'backup_failed', data: { reason: 'wrong_password', ...pair } }, 'Fotos \u2192 Google Drive: Backup fehlgeschlagen. Das Backup-Passwort passt nicht zum Ziel.'],
      [{ code: 'cancelled', data: pair }, 'Fotos \u2192 Google Drive: Abgebrochen'],
      [{ code: 'states_deleted', data: { count: 2, ...pair } }, 'Fotos \u2192 Google Drive: 2 Stände gelöscht. Den Speicherplatz gibt das Aufräumen frei.'],
    ] as const)('writes %j', (partial, text) => {
      expect(formatStep(step({ itemName: 'Fotos', ...partial } as Partial<RunStep> & Pick<RunStep, 'code'>))).toBe(text);
    });

    it('does not make a pair of a step that names only the folder', () => {
      expect(formatStep(step({ code: 'no_target', itemName: 'Fotos' }))).toBe('Fotos: Kein Ziel gewählt');
      expect(formatStep(step({ code: 'source_missing', itemName: 'Fotos' }))).toBe('Fotos: Den Ordner gibt es nicht mehr');
    });

    // A target that does not answer: the limits are those of the check at the start of a run (limits.ts, RUN_CHECK_MS): 120 s
    // in the house, 180 s over the internet; formatLimit names them as 2 and 3 minutes.
    it.each([
      ['local', 120, 'Lokale Platte', 'Fotos \u2192 Lokale Platte: Das Ziel hat nicht innerhalb von 2 Minuten geantwortet. Ist die Platte eingehängt? Die App versucht es beim nächsten Lauf wieder.'],
      ['storagebox', 180, 'Storage Box', 'Fotos \u2192 Storage Box: Das Ziel hat nicht innerhalb von 3 Minuten geantwortet. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.'],
    ] as const)('tells a target of kind %s that did not answer in %d s, without "Platte" over the internet', (kind, seconds, name, text) => {
      expect(
        formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', data: { reason: 'timed_out', limitSeconds: seconds, targetName: name, targetKind: kind } })),
      ).toBe(text);
    });

    it('tells a target that cannot be reached, by its kind', () => {
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', data: { targetName: 'Storage Box', targetKind: 'storagebox' } }))).toBe(
        'Fotos \u2192 Storage Box: Das Ziel ist nicht erreichbar. Prüf die Verbindung. Die App versucht es beim nächsten Lauf wieder.',
      );
      expect(formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', data: { targetName: 'Lokale Platte', targetKind: 'local' } }))).toBe(
        'Fotos \u2192 Lokale Platte: Das Ziel ist nicht erreichbar. Ist die Platte eingehängt?',
      );
    });

    // Nothing tries a deletion again: in a run that deletes, a target over the internet says what is left instead.
    it('tells a target over the internet that cannot be reached in a deletion, without a retry', () => {
      expect(
        formatStep(step({ code: 'target_unreachable', itemName: 'Fotos', data: { targetName: 'Storage Box', targetKind: 'storagebox' } }), 'delete'),
      ).toBe('Fotos \u2192 Storage Box: Das Ziel ist nicht erreichbar. Prüf die Verbindung. Der Ordner wurde nicht entfernt.');
    });

    it('tells a target over the internet that did not answer in time in a deletion, without a retry', () => {
      expect(
        formatStep(
          step({ code: 'target_unreachable', itemName: 'Fotos', data: { reason: 'timed_out', limitSeconds: 180, targetName: 'Storage Box', targetKind: 'storagebox' } }),
          'delete',
        ),
      ).toBe('Fotos \u2192 Storage Box: Das Ziel hat nicht innerhalb von 3 Minuten geantwortet. Prüf die Verbindung. Der Ordner wurde nicht entfernt.');
    });

    it('tells a changed host key without naming the target again, and the box by its name', () => {
      expect(formatStep(step({ code: 'host_key_changed', itemName: 'Fotos', data: { targetName: 'Storage Box', targetKind: 'storagebox' } }))).toBe(
        'Fotos \u2192 Storage Box: Die Storage Box meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts gesichert. Ist das gewollt, lege das Ziel neu an.',
      );
      expect(formatStep(step({ code: 'host_key_changed', itemName: 'Fotos', data: { targetName: 'Mein Server', targetKind: 'sftp' } }))).toBe(
        'Fotos \u2192 Mein Server: Das Ziel meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts gesichert. Ist das gewollt, lege das Ziel neu an.',
      );
    });

    it('names the limit change with the target and the folder, and nothing before it', () => {
      const changed = (from: number | null, to: number | null) =>
        formatStep(step({ code: 'limit_changed', itemName: 'Fotos', data: { targetName: 'Storage Box', fromMbit: from, toMbit: to } }));
      expect(changed(20, 40)).toBe('Storage Box: Grenze von 20 auf 40 Mbit/s geändert. Fotos lädt mit der neuen Grenze weiter.');
      expect(changed(null, 40)).toBe('Storage Box: Grenze auf 40 Mbit/s gesetzt, vorher ohne Grenze. Fotos lädt mit der neuen Grenze weiter.');
      expect(changed(20, null)).toBe('Storage Box: Grenze aufgehoben, vorher 20 Mbit/s. Fotos lädt ohne Grenze weiter.');
    });

    it('tells a first upload that stopped, with its progress in one unit', () => {
      const paused = (reason: string) =>
        formatStep(step({ code: 'upload_paused', itemName: 'Fotos', data: { targetName: 'Google Drive', reason, doneBytes: 120_000_000_000, totalBytes: 312_000_000_000 } }));
      expect(paused('yield')).toBe('Fotos \u2192 Google Drive: 120 von 312\u00a0GB durchgesehen. Macht Platz und geht danach weiter.');
      expect(paused('cancelled')).toBe(
        'Fotos \u2192 Google Drive: 120 von 312\u00a0GB durchgesehen. Geht nach dem nächsten geplanten Backup weiter oder mit \u201eJetzt sichern\u201c.',
      );
    });

    it('tells a clean-up that was put off, and a deletion that ran out of time in a target', () => {
      expect(formatStep(step({ code: 'prune_deferred', data: { targetName: 'Google Drive' } }))).toBe(
        'Aufräumen verschoben: In \u201aGoogle Drive\u2018 läuft noch ein erstes Hochladen.',
      );
      expect(formatStep(step({ code: 'delete_timed_out', itemName: 'Fotos', data: { targetName: 'Storage Box', limitSeconds: 120 } }))).toBe(
        'Fotos: Die App hat das Löschen in \u201eStorage Box\u201c nach 2 Minuten beendet, bevor es fertig war. Ein Teil der Stände kann schon gelöscht sein. Der Ordner wurde nicht entfernt.',
      );
    });
  });

  it('names the target before a sentence about a target that names no folder, when the sentence leaves the name out', () => {
    expect(formatStep(step({ code: 'host_key_changed', data: { targetName: 'Storage Box', targetKind: 'storagebox' } }))).toMatch(/^Storage Box: Die Storage Box meldet/);
  });
});

describe('progress and times of day', () => {
  it.each([
    [120_000_000_000, 312_000_000_000, '120', '312\u00a0GB'],
    [800_000_000, 312_000_000_000, '800\u00a0MB', '312\u00a0GB'],
    [1_200_000_000_000, 4_100_000_000_000, '1,2', '4,1\u00a0TB'],
    [120_000_000_000, null, '120\u00a0GB', '\u2013'],
  ])('tells %d of %s bytes as %s of %s', (done, total, shownDone, shownTotal) => {
    expect(formatProgress(done, total)).toEqual({ done: shownDone, total: shownTotal });
  });

  it('tells a time of day without seconds', () => {
    expect(formatTimeOfDay('2026-12-01T03:00:45')).toBe('03:00');
  });
});


describe('the duration of a first upload', () => {
  it.each<[number | null, string]>([
    [0, 'noch weniger als eine Stunde'],
    [3540, 'noch weniger als eine Stunde'],
    [3600, 'noch etwa 1 Stunde'],
    [76_800, 'noch etwa 21 Stunden'],
    [172_800, 'noch etwa 48 Stunden'],
    [172_801, 'noch etwa 2 Tage'],
    [259_200, 'noch etwa 3 Tage'],
    [86_400 * 29 + 20_000, 'noch etwa 29 Tage'],
    [null, 'Dauer noch unbekannt'],
  ])('says what is left of %s seconds: %s', (seconds, text) => {
    expect(formatRemaining(seconds)).toBe(text);
  });

  it('rounds the days after 48 hours', () => {
    expect(formatDurationEstimate(86_400 * 2 + 3600)).toBe('etwa 2 Tage');
    expect(formatDurationEstimate(86_400 * 3 + 50_000)).toBe('etwa 4 Tage');
  });

  it.each<[number, string]>([
    [1800, 'weniger als eine Stunde'],
    [3600, 'etwa 1 Stunde'],
    [124_800, 'etwa 35 Stunden'],
    [172_800, 'etwa 48 Stunden'],
    [259_200, 'etwa 3 Tage'],
  ])('says how long %s seconds take: %s', (seconds, text) => {
    expect(formatDurationEstimate(seconds)).toBe(text);
  });

  it('names an upload limit', () => {
    expect(formatMbit(20)).toBe('20\u00a0Mbit/s');
    expect(formatMbit(10_000)).toBe('10000\u00a0Mbit/s');
  });
});

describe('the size of a state', () => {
  it.each([[48_200_000_000, '48,2 GB'], [47_900_000_000, '47,9 GB'], [120_000_000, '120 MB'], [2_100_000_000, '2,1 GB'],
    [312_000_000_000, '312 GB'], [15_000_000, '15 MB'], [999_960_000, '1 GB'], [0, '0 KB']])('names %d bytes with one decimal: %s', (bytes, text) => {
    expect(formatStateSize(bytes)).toBe(text);
  });
});

describe('days and the names of new folders', () => {
  it('writes a day with the year', () => {
    expect(formatDate('2026-03-12T10:14:00')).toBe('12.03.2026');
    expect(formatDate('2027-01-05T00:00:00')).toBe('05.01.2027');
  });

  it('writes the time of a state as the server names a new folder, without a colon', () => {
    expect(formatFolderStamp('2026-11-28T03:12:00')).toBe('2026-11-28 03-12');
    expect(formatFolderStamp('2027-01-05T23:05:59')).toBe('2027-01-05 23-05');
  });

  it('formatDayWord says heute, gestern and am 3.12. by local calendar days', () => {
    // Local times without an offset: the calendar day of the browser counts, not 24 hours.
    const now = new Date(2026, 11, 10, 0, 30);
    expect(formatDayWord(new Date(2026, 11, 10, 0, 5).toISOString(), now)).toBe('heute');
    expect(formatDayWord(new Date(2026, 11, 10, 23, 59).toISOString(), now)).toBe('heute');
    expect(formatDayWord(new Date(2026, 11, 9, 23, 55).toISOString(), now)).toBe('gestern');
    expect(formatDayWord(new Date(2026, 11, 9, 0, 1).toISOString(), now)).toBe('gestern');
    expect(formatDayWord(new Date(2026, 11, 8, 23, 59).toISOString(), now)).toBe('am 8.12.');
    expect(formatDayWord(new Date(2026, 11, 3, 3, 12).toISOString(), now)).toBe('am 3.12.');
    expect(formatDayWord(new Date(2026, 0, 5, 12, 0).toISOString(), new Date(2026, 0, 6, 1, 0))).toBe('gestern');
    expect(formatDayWord(new Date(2025, 11, 31, 12, 0).toISOString(), new Date(2026, 0, 2, 1, 0))).toBe('am 31.12.');
  });

  it('formatSinceDayWord says heute, gestern and dem 3.12., so that „Seit …" reads right', () => {
    const now = new Date(2026, 11, 10, 0, 30);
    expect(formatSinceDayWord(new Date(2026, 11, 10, 0, 5).toISOString(), now)).toBe('heute');
    expect(formatSinceDayWord(new Date(2026, 11, 9, 23, 55).toISOString(), now)).toBe('gestern');
    expect(formatSinceDayWord(new Date(2026, 11, 8, 23, 59).toISOString(), now)).toBe('dem 8.12.');
    expect(formatSinceDayWord(new Date(2025, 11, 31, 12, 0).toISOString(), new Date(2026, 0, 2, 1, 0))).toBe('dem 31.12.');
    const day = formatSinceDayWord(new Date(2026, 11, 3, 3, 12).toISOString(), now);
    expect(t.settings.notify.state.failing(day, '03:12', 'Der Mailserver antwortet nicht')).toBe(
      'Seit dem 3.12. um 03:12 kommt nichts an: Der Mailserver antwortet nicht.',
    );
    expect(t.settings.notify.state.failing('gestern', '03:12', 'Der Mailserver antwortet nicht')).toBe(
      'Seit gestern um 03:12 kommt nichts an: Der Mailserver antwortet nicht.',
    );
  });
});

describe('formatStep of a notification not delivered', () => {
  const step = (data: RunStep['data']): RunStep =>
    ({ at: '', level: 'warning', detail: null, itemName: null, code: 'notify_not_delivered', data }) as RunStep;

  it('notify_not_delivered names the channel, the short reason and the subject', () => {
    expect(formatStep(step({ channel: 'email', reason: 'mail_auth_failed', subject: 'Backup auf unraid: Wieder in Ordnung' }), 'notify')).toBe(
      'Eine Benachrichtigung per E-Mail ließ sich nicht zustellen: die Anmeldung wurde abgelehnt. Betreff: Backup auf unraid: Wieder in Ordnung',
    );
    expect(formatStep(step({ channel: 'ha', reason: 'ha_unreachable', subject: 'Backup auf unraid: Testnachricht' }), 'notify')).toBe(
      'Eine Benachrichtigung an Home Assistant ließ sich nicht zustellen: Home Assistant antwortet nicht. Betreff: Backup auf unraid: Testnachricht',
    );
    expect(formatStep(step({ channel: 'ha', reason: 'expired', subject: 'S' }), 'notify')).toBe(
      'Eine Benachrichtigung an Home Assistant ließ sich nicht zustellen: die App war zu lange beendet. Betreff: S',
    );
    // A reason the page does not know: the general short form of the channel, never the code.
    expect(formatStep(step({ channel: 'email', reason: 'something_new', subject: 'S' }), 'notify')).toBe(
      'Eine Benachrichtigung per E-Mail ließ sich nicht zustellen: die Verbindung zum Mailserver klappt nicht. Betreff: S',
    );
    expect(t.log.kinds.notify).toBe('Benachrichtigung');
  });

  it('notify_not_delivered of Telegram names Telegram, and an unknown reason says its general short form', () => {
    expect(formatStep(step({ channel: 'telegram', reason: 'telegram_blocked', subject: 'Backup auf unraid: Fehler' }), 'notify')).toBe(
      'Eine Benachrichtigung über Telegram ließ sich nicht zustellen: der Bot darf in den Chat nicht schreiben. Betreff: Backup auf unraid: Fehler',
    );
    expect(formatStep(step({ channel: 'telegram', reason: 'expired', subject: 'S' }), 'notify')).toBe(
      'Eine Benachrichtigung über Telegram ließ sich nicht zustellen: die App war zu lange beendet. Betreff: S',
    );
    expect(formatStep(step({ channel: 'telegram', reason: 'something_new', subject: 'S' }), 'notify')).toBe(
      'Eine Benachrichtigung über Telegram ließ sich nicht zustellen: die Verbindung zu Telegram klappt nicht. Betreff: S',
    );
  });
});

describe('formatStep of a restore and a download', () => {
  const step = (partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep =>
    ({ at: '', level: 'info', detail: null, itemName: 'Dokumente', data: {}, ...partial }) as RunStep;
  const target = { targetName: 'Lokale Platte', targetKind: 'local' };
  const started = { ...target, stateTime: '2026-11-28T03:12:00', destination: '/mnt/user/Dokumente', mode: 'keep' };

  it.each([
    [{ code: 'restore_started', data: { ...started, count: 2, whole: 0 } }, 'Dokumente: 2 Einträge aus Lokale Platte, Stand vom Sa 28.11.2026 03:12, nach /mnt/user/Dokumente'],
    [{ code: 'restore_started', data: { ...started, count: 1, whole: 0 } }, 'Dokumente: 1 Eintrag aus Lokale Platte, Stand vom Sa 28.11.2026 03:12, nach /mnt/user/Dokumente'],
    [{ code: 'restore_started', data: { ...started, count: 0, whole: 1 } }, 'Dokumente: Alles aus Lokale Platte, Stand vom Sa 28.11.2026 03:12, nach /mnt/user/Dokumente'],
    [{ code: 'restore_started', data: { ...started, targetName: null, count: 0, whole: 1 } }, 'Dokumente: Alles, Stand vom Sa 28.11.2026 03:12, nach /mnt/user/Dokumente'],
    [{ code: 'restore_done', data: { files: 2, skipped: 1, bytes: 10, destination: '/mnt/user/Dokumente' } }, 'Dokumente: 2 Dateien nach /mnt/user/Dokumente zurückgeholt, 1 behalten'],
    [{ code: 'restore_done', data: { files: 1, skipped: 0, bytes: 10, destination: '/mnt/user/Dokumente' } }, 'Dokumente: 1 Datei nach /mnt/user/Dokumente zurückgeholt, 0 behalten'],
    [
      { code: 'restore_incomplete', data: { files: 2, skipped: 1, destination: '/mnt/user/Dokumente', failed: 1 } },
      'Dokumente: 2 Dateien nach /mnt/user/Dokumente zurückgeholt, 1 behalten. 1 Datei ließ sich nicht schreiben; welche, steht in den Zeilen darüber.',
    ],
    [
      { code: 'restore_incomplete', data: { files: 1, skipped: 0, destination: '/mnt/user/Dokumente', failed: 3 } },
      'Dokumente: 1 Datei nach /mnt/user/Dokumente zurückgeholt, 0 behalten. 3 Dateien ließen sich nicht schreiben; welche, steht in den Zeilen darüber.',
    ],
    [{ code: 'restore_file_failed', data: { path: '/Verträge/a\nb.pdf' } }, 'Dokumente: Datei ließ sich nicht schreiben: /Verträge/a\nb.pdf'],
    [{ code: 'restore_more_failed', data: { count: 1 } }, 'Dokumente: 1 weitere Datei ließ sich nicht schreiben'],
    [{ code: 'restore_more_failed', data: { count: 4 } }, 'Dokumente: 4 weitere Dateien ließen sich nicht schreiben'],
    [{ code: 'restore_failed', data: { reason: 'other', targetName: 'Lokale Platte' } }, 'Dokumente: Zurückholen fehlgeschlagen. Unerwarteter Fehler.'],
    [
      { code: 'restore_failed', data: { reason: 'other', targetName: 'Lokale Platte', destination: '/mnt/user/x/Dokumente (Stand 2026-11-28 03-12)' } },
      'Dokumente: Zurückholen fehlgeschlagen. Unerwarteter Fehler. Was schon zurückgeholt war, liegt in /mnt/user/x/Dokumente (Stand 2026-11-28 03-12).',
    ],
    [
      { code: 'restore_failed', data: { reason: 'timed_out', limitSeconds: 30, targetName: 'Lokale Platte', destination: '/mnt/user/x/neu' } },
      'Dokumente: Zurückholen fehlgeschlagen. Keine Antwort innerhalb von 30 Sekunden. Was schon zurückgeholt war, liegt in /mnt/user/x/neu.',
    ],
    [
      { code: 'restore_failed', data: { reason: 'stalled', limitSeconds: 900, targetName: 'Lokale Platte', destination: '/mnt/user/Dokumente' } },
      'Dokumente: Zurückholen fehlgeschlagen. 15 Minuten lang ging nichts voran. Die App hat das Zurückholen deshalb beendet. Was schon zurückgeholt war, liegt in /mnt/user/Dokumente.',
    ],
    [
      { code: 'restore_failed', data: { reason: 'target_full', targetName: 'Lokale Platte', destination: '/mnt/user/Dokumente' } },
      'Dokumente: Zurückholen fehlgeschlagen. Kein Platz mehr: Der Ort, an den zurückgeholt wird, oder der Datenordner der App ist voll. Was schon zurückgeholt war, liegt in /mnt/user/Dokumente.',
    ],
    [
      { code: 'restore_place_refused', data: { destination: '/mnt/user/Dokumente' } },
      'Dokumente: An /mnt/user/Dokumente kann die App nicht zurückholen: Der Ort ist jetzt eine Verknüpfung, ein Ziel oder nicht mehr erlaubt. Es wurde nichts geschrieben.',
    ],
    [{ code: 'restore_preview_changed', data: { count: 2 } }, 'Dokumente: Seit der Vorschau hat sich dort etwas geändert. Die App hat nichts ersetzt. Öffne \u201eAn den alten Platz\u201c noch einmal.'],
    [{ code: 'restore_preview_changed', data: { count: 0 } }, 'Dokumente: Seit der Vorschau hat sich dort etwas geändert. Die App hat nichts ersetzt. Öffne \u201eAn den alten Platz\u201c noch einmal.'],
    [
      { code: 'restore_path_skipped', data: { path: '/Verträge', why: 'link' } },
      'Dokumente: Ausgelassen: /Verträge. Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hol es in einen anderen Ordner.',
    ],
    [
      { code: 'restore_path_skipped', data: { count: 3 } },
      'Dokumente: Ausgelassen: 3 weitere Einträge. Dort, auf dem Weg dorthin oder darin liegt jeweils eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hol sie in einen anderen Ordner.',
    ],
    [
      { code: 'restore_path_skipped', data: { count: 1 } },
      'Dokumente: Ausgelassen: 1 weiterer Eintrag. Dort, auf dem Weg dorthin oder darin liegt eine Verknüpfung, oder etwas ist dort von anderer Art als im Stand. Hol ihn in einen anderen Ordner.',
    ],
    [{ code: 'restore_folder_exists', data: { destination: '/mnt/user/x' } }, 'Dokumente: In /mnt/user/x gab es schon 99 Ordner mit diesem Namen. Es wurde nichts geschrieben.'],
    [{ code: 'restore_verify_failed', data: { destination: '/mnt/user/x' } }, 'Dokumente: Die Prüfung nach dem Zurückholen hat Abweichungen gefunden. Hol es noch einmal zurück.'],
    [{ code: 'restore_owner_not_set', data: { destination: '/mnt/user/x/neu' } }, 'Dokumente: Besitzer und Rechte von /mnt/user/x/neu ließen sich nicht vom Ordner darüber übernehmen.'],
    [{ code: 'downloaded', data: { path: '/Verträge/Mietvertrag.pdf', bytes: 1_200_000, targetName: 'Lokale Platte' } }, 'Dokumente: Heruntergeladen: /Verträge/Mietvertrag.pdf, 1,2\u00a0MB'],
    [{ code: 'download_failed', data: { path: '/Verträge', reason: 'other', targetName: 'Lokale Platte' } }, 'Dokumente: Herunterladen von /Verträge hat nicht geklappt.'],
    [{ code: 'download_failed', data: { path: '/Fotos', reason: 'other', targetName: 'Lokale Platte', why: 'zip_too_large', limit: 2_000_000 } }, 'Dokumente: Herunterladen von /Fotos hat nicht geklappt: Für ein ZIP für Windows hat der Ordner zu viele Einträge oder zu lange Wege (höchstens 2.000.000 Einträge). Lade Unterordner einzeln herunter, oder hol den Ordner zurück.'],
    [{ code: 'download_failed', data: { path: '/Fotos', reason: 'other', targetName: 'Lokale Platte', why: 'zip_too_large' } }, 'Dokumente: Herunterladen von /Fotos hat nicht geklappt.'],
    [{ code: 'download_failed', data: { path: '/Fotos', reason: 'other', targetName: 'Lokale Platte', why: 'zip_too_large', limit: 'viele' } }, 'Dokumente: Herunterladen von /Fotos hat nicht geklappt.'],
    [{ code: 'download_failed', data: { path: '/Fotos', reason: 'other', targetName: 'Lokale Platte', why: 'zip_too_large', limit: 0 } }, 'Dokumente: Herunterladen von /Fotos hat nicht geklappt.'],
  ] as const)('describes %j', (partial, text) => {
    expect(formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>), 'restore')).toBe(text);
  });

  it('makes no pair of a step of a restore or a download that names the target', () => {
    const codes = ['restore_started', 'restore_done', 'restore_failed', 'restore_place_refused', 'restore_file_failed', 'downloaded', 'download_failed'] as const;
    const data = { ...started, files: 1, skipped: 0, count: 1, whole: 0, path: '/a', bytes: 1, reason: 'other' };
    for (const code of codes) {
      for (const kind of ['backup', 'restore', 'download'] as const) {
        expect(formatStep(step({ code, data }), kind)).not.toMatch(/\u2192/);
      }
    }
    expect(formatStep(step({ code: 'target_unreachable', data: target }), 'restore')).not.toMatch(/\u2192/);
  });

  it('tells where a cancel or a stop left something, and that nothing came back before anything was written', () => {
    const at = { destination: '/mnt/user/Dokumente' };
    expect(formatStep(step({ code: 'cancelled', data: at }), 'restore')).toBe(
      'Dokumente: Abgebrochen. Was schon zurückgeholt war, liegt in /mnt/user/Dokumente. Die Datei, an der die App gerade schrieb, kann unvollständig sein.',
    );
    expect(formatStep(step({ code: 'cancelled', data: {} }), 'restore')).toBe('Dokumente: Abgebrochen. Es wurde nichts zurückgeholt.');
    expect(formatStep(step({ code: 'interrupted', data: at }), 'restore')).toBe(
      'Dokumente: Unterbrochen, weil die App angehalten oder neu gestartet wurde. Was schon zurückgeholt war, liegt in /mnt/user/Dokumente; die Datei, an der die App gerade schrieb, kann unvollständig sein.',
    );
    expect(formatStep(step({ code: 'interrupted', data: {} }), 'restore')).toBe(
      'Dokumente: Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.',
    );
    // Written by the server at its next start after a hard stop: it knows nothing of what restic had written.
    const atStart = formatStep(step({ code: 'interrupted', itemName: null, data: {} }), 'restore');
    expect(atStart).toBe(
      'Unterbrochen, weil die App angehalten oder neu gestartet wurde. Was schon zurückgeholt war, liegt an dem Ort, den die Zeile zum Beginn nennt; die Datei, an der die App gerade schrieb, kann unvollständig sein. Hol es noch einmal zurück.',
    );
    expect(atStart).not.toMatch(/nichts zurückgeholt/);
    // M10: a run that only waited (no line restore_started): nothing came back, and no line to point to.
    const waited = formatStep(step({ code: 'interrupted', itemName: null, data: {} }), 'restore', false);
    expect(waited).toBe('Unterbrochen, weil die App angehalten oder neu gestartet wurde. Es wurde nichts zurückgeholt.');
    // A download that the browser left is only cancelled.
    expect(formatStep(step({ code: 'cancelled', data: {} }), 'download')).toBe('Dokumente: Abgebrochen');
  });

  it('tells a target that cannot be reached without a disk and without a next try', () => {
    expect(formatStep(step({ code: 'target_unreachable', data: { targetName: 'Storage Box', targetKind: 'storagebox' } }), 'restore')).toBe(
      'Dokumente: Das Ziel ist nicht erreichbar. Es wurde nichts zurückgeholt.',
    );
    expect(formatStep(step({ code: 'target_unreachable', data: { ...target, reason: 'timed_out', limitSeconds: 120 } }), 'restore')).toBe(
      'Dokumente: Das Ziel hat nicht innerhalb von 2 Minuten geantwortet. Es wurde nichts zurückgeholt.',
    );
    for (const kind of ['local', 'storagebox'] as const) {
      const text = formatStep(step({ code: 'target_unreachable', data: { targetName: 'X', targetKind: kind } }), 'restore');
      expect(text).not.toMatch(/Platte|nächsten Lauf|versucht/);
    }
  });

  it('tells a changed host key with what it means for the restore', () => {
    expect(formatStep(step({ code: 'host_key_changed', data: { targetName: 'Storage Box', targetKind: 'storagebox' } }), 'restore')).toBe(
      'Dokumente: Die Storage Box meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts zurückgeholt.',
    );
    expect(formatStep(step({ code: 'host_key_changed', data: { targetName: 'Mein Server 2', targetKind: 'sftp' } }), 'restore')).toBe(
      'Dokumente: Das Ziel meldet sich mit einem anderen Schlüssel als bisher. Es wurde nichts zurückgeholt.',
    );
  });

  it('names the target before an expired sign-in of a step that names no folder', () => {
    expect(formatStep(step({ code: 'signin_expired', itemName: null, data: { targetName: 'Meine Bilder 2024', targetKind: 'onedrive' } }), 'backup')).toBe(
      'Meine Bilder 2024: Die Anmeldung bei Microsoft ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.',
    );
  });

  it('tells an expired sign-in in a restore without speaking of a backup', () => {
    for (const name of ['OneDrive', 'Meine Bilder 2024', 'a']) {
      const text = formatStep(step({ code: 'signin_expired', data: { targetName: name, targetKind: 'onedrive' } }), 'restore');
      expect(text).toBe(
        `Dokumente: Die Anmeldung bei Microsoft für ${name} ist abgelaufen. Es wurde nichts zurückgeholt. Melde dich in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${name} mit \u201eNeu anmelden\u201c neu an.`,
      );
      expect(text).not.toMatch(/\u2192|gesichert/);
    }
  });

  it('tells an expired sign-in by the kind of the target, and as before where the kind is missing or unknown', () => {
    const backup = (data: RunStep['data']) => formatStep(step({ code: 'signin_expired', itemName: 'Dokumente', data }), 'backup');
    expect(backup({ targetName: 'Google Drive', targetKind: 'gdrive' })).toContain('Die Anmeldung bei Google ist abgelaufen.');
    expect(backup({ targetName: 'OneDrive', targetKind: 'onedrive' })).toContain('Die Anmeldung bei Microsoft ist abgelaufen.');
    expect(backup({ targetName: 'OneDrive' })).toContain('Die Anmeldung bei Microsoft ist abgelaufen.');
    expect(backup({ targetName: 'Ziel', targetKind: 'a_kind_of_a_newer_app' })).toContain('Die Anmeldung bei Microsoft ist abgelaufen.');
  });

  it('tells an expired sign-in at Google in a restore with the name of the target, whatever it is', () => {
    for (const name of ['Google Drive', 'Meine Bilder 2024', 'a']) {
      const text = formatStep(step({ code: 'signin_expired', data: { targetName: name, targetKind: 'gdrive' } }), 'restore');
      expect(text).toBe(
        `Dokumente: Die Anmeldung bei Google für ${name} ist abgelaufen. Es wurde nichts zurückgeholt. Melde dich in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${name} mit \u201eNeu anmelden\u201c neu an.`,
      );
      expect(text).not.toMatch(/\u2192|gesichert|Microsoft/);
    }
  });

  it('tells a refused access of Google in a restore without speaking of a backup', () => {
    for (const name of ['Google Drive', 'Meine Bilder 2024', 'a']) {
      const text = formatStep(step({ code: 'gdrive_access_refused', data: { targetName: name, targetKind: 'gdrive' } }), 'restore');
      expect(text).toBe(
        `Dokumente: Google lehnt den Zugang der App zu ${name} ab. Es wurde nichts zurückgeholt. Prüf in der App unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c \u203a dein Ziel in Google Drive \u203a \u201eGoogle-Zugang ändern\u201c die Client-ID und den Clientschlüssel und in der Google Cloud Console, ob der Client noch besteht und die \u201eGoogle Drive API\u201c eingeschaltet ist.`,
      );
      expect(text).not.toMatch(/\u2192|gesichert/);
    }
  });

  it('names the target before an expired sign-in at Google of a step that names no folder', () => {
    expect(formatStep(step({ code: 'signin_expired', itemName: null, data: { targetName: 'Meine Bilder 2024', targetKind: 'gdrive' } }), 'backup')).toBe(
      'Meine Bilder 2024: Die Anmeldung bei Google ist abgelaufen. Es wurde nichts gesichert. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c mit \u201eNeu anmelden\u201c neu an.',
    );
  });

  it('never says that a restore with failed files was checked', () => {
    const text = formatStep(step({ code: 'restore_incomplete', data: { files: 2, skipped: 0, destination: '/x', failed: 2 } }), 'restore');
    expect(text).not.toMatch(/geprüft|Prüfung/);
  });
});

describe('formatStep of a deletion of single states', () => {
  const step = (partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep =>
    ({ at: '', level: 'info', detail: null, itemName: 'a', data: {}, ...partial }) as RunStep;
  const sftp = { targetName: 'SFTP', targetKind: 'sftp' };

  it.each([
    [{ code: 'state_deleted', data: { ...sftp, stateTime: '2026-11-28T03:12:00' } }, 'a \u2192 SFTP: Stand vom Sa 28.11.2026 03:12 gelöscht.'],
    [{ code: 'state_deleted', data: { ...sftp, stateTime: null } }, 'a \u2192 SFTP: Ein Stand gelöscht.'],
    [{ code: 'states_deleted', data: { ...sftp, count: 2 } }, 'a \u2192 SFTP: 2 Stände gelöscht. Den Speicherplatz gibt das Aufräumen frei.'],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'other', forgetBegan: 0 } },
      'a \u2192 SFTP: Stände löschen fehlgeschlagen. Unerwarteter Fehler. Es wurde nichts gelöscht.',
    ],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'other', forgetBegan: 1 } },
      'a \u2192 SFTP: Stände löschen fehlgeschlagen. Unerwarteter Fehler. Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.',
    ],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'timed_out', limitSeconds: 300, forgetBegan: 0 } },
      'a \u2192 SFTP: Stände löschen fehlgeschlagen. Keine Antwort innerhalb von 5 Minuten. Es wurde nichts gelöscht.',
    ],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'stalled', limitSeconds: 120, forgetBegan: 1 } },
      'a \u2192 SFTP: Stände löschen fehlgeschlagen. 2 Minuten lang ging nichts voran. Die App hat das Löschen deshalb beendet. Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.',
    ],
    [{ code: 'delete_failed', data: { ...sftp, reason: 'other', refused: 'states_changed', forgetBegan: 0 } }, 'a \u2192 SFTP: Nichts gelöscht: Die Stände im Ziel passten nicht mehr zur Auswahl.'],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'other', refused: 'states_other_host', forgetBegan: 0 } },
      'a \u2192 SFTP: Nichts gelöscht: Mindestens ein angehakter Stand stammt von einem anderen Server oder von diesem unter einem früheren Namen. Solche Stände löscht die App nicht.',
    ],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'other', refused: 'last_state_unconfirmed', forgetBegan: 0 } },
      'a \u2192 SFTP: Nichts gelöscht: Danach wäre kein Stand geblieben, und das war nicht bestätigt.',
    ],
    [
      { code: 'delete_failed', data: { ...sftp, reason: 'other', refused: 'name_mismatch', forgetBegan: 0 } },
      'a \u2192 SFTP: Nichts gelöscht: Der eingetippte Name passte nicht zu den Ständen im Ziel.',
    ],
    [
      { code: 'delete_timed_out', data: { ...sftp, limitSeconds: 300 } },
      'a \u2192 SFTP: Die App hat das Löschen der Stände nach 5 Minuten beendet, bevor es fertig war. Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.',
    ],
    [
      { code: 'delete_timed_out', data: { ...sftp, limitSeconds: 120 } },
      'a \u2192 SFTP: Die App hat das Löschen der Stände nach 2 Minuten beendet, bevor es fertig war. Ein Teil der angehakten Stände kann schon gelöscht sein; die Liste der Stände zeigt, welche noch da sind.',
    ],
    [{ code: 'target_unreachable', data: sftp }, 'a \u2192 SFTP: Das Ziel ist nicht erreichbar. Es wurde nichts gelöscht.'],
    [
      { code: 'target_unreachable', data: { ...sftp, reason: 'timed_out', limitSeconds: 180 } },
      'a \u2192 SFTP: Das Ziel hat nicht innerhalb von 3 Minuten geantwortet. Es wurde nichts gelöscht.',
    ],
    [
      { code: 'interrupted', itemName: null, data: {} },
      'Das Löschen der Stände wurde unterbrochen, weil die App angehalten oder neu gestartet wurde. Ob schon Stände gelöscht sind, zeigt die Liste der Stände.',
    ],
  ] as const)('describes %j', (partial, text) => {
    const said = formatStep(step(partial as Partial<RunStep> & Pick<RunStep, 'code'>), 'delete_states');
    expect(said).toBe(text);
    expect(said).not.toMatch(/Backups löschen/);
    expect(said).not.toMatch(/Der Ordner wurde nicht entfernt/);
    // A duration comes only from the step's limitSeconds.
    if (!('limitSeconds' in partial.data)) expect(said).not.toMatch(/Minute|Sekunde/);
  });

  it('prints no name of a removed folder that is not named yet, and names the target instead', () => {
    const unnamed = (code: RunStep['code'], itemName: string | null, data: RunStep['data']) =>
      formatStep(step({ code, itemName, data }), 'delete_states');
    expect(unnamed('target_unreachable', null, sftp)).toBe('SFTP: Das Ziel ist nicht erreichbar. Es wurde nichts gelöscht.');
    expect(unnamed('delete_failed', null, { ...sftp, reason: 'other', forgetBegan: 0 })).toBe(
      'SFTP: Stände löschen fehlgeschlagen. Unerwarteter Fehler. Es wurde nichts gelöscht.',
    );
    expect(unnamed('delete_failed', '', { ...sftp, reason: 'other', forgetBegan: 0 })).toBe(
      'SFTP: Stände löschen fehlgeschlagen. Unerwarteter Fehler. Es wurde nichts gelöscht.',
    );
    expect(unnamed('state_deleted', null, { ...sftp, stateTime: '2026-11-28T03:12:00' })).toBe('SFTP: Stand vom Sa 28.11.2026 03:12 gelöscht.');
    expect(unnamed('states_deleted', null, { ...sftp, count: 2 })).toBe('SFTP: 2 Stände gelöscht. Den Speicherplatz gibt das Aufräumen frei.');
    // Without a target either: only the sentence, never "null".
    expect(unnamed('delete_failed', null, { reason: 'other', forgetBegan: 0 })).toBe(
      'Stände löschen fehlgeschlagen. Unerwarteter Fehler. Es wurde nichts gelöscht.',
    );
  });
});

describe('formatStep of a VM', () => {
  const step = (partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep =>
    ({ at: '', level: 'info', detail: null, itemName: 'Windows 11', data: {}, ...partial }) as RunStep;
  const VM_CODES = [
    'vm_shut_down', 'vm_forced_off', 'vm_shutdown_timeout', 'vm_off_after_giving_up', 'vm_was_off', 'vm_started', 'vm_start_failed',
    'vm_gone', 'vm_gone_before_start', 'vm_paused', 'vm_suspended', 'vm_crashed', 'vm_managed_save', 'vm_state_unknown',
    'vm_transient', 'vm_disk_unreadable', 'vm_file_problem', 'vm_file_missing', 'vm_tpm_missing', 'vm_description_unreadable', 'vm_no_disk', 'vm_has_snapshots',
    'vm_snapshot_info_missing', 'vm_meta_failed', 'vm_started_meanwhile', 'vm_restore_incomplete', 'vm_restore_memo_unreadable', 'libvirt_unreachable',
    'vm_restarted_after_crash', 'vm_restored', 'vm_defined', 'vm_restore_interrupted', 'vm_restore_tpm_failed',
    'vm_restore_no_manifest', 'vm_restore_left_untouched', 'vm_restore_not_off', 'vm_restore_other_open',
  ] as const;

  it('every vm step code gives its sentence with the name', () => {
    for (const code of VM_CODES) {
      const text = formatStep(step({ code, data: { seconds: 5, minutes: 2, path: '/p', reason: 'missing', places: 'a, b', back: 'x', notYet: 'y', stateTime: '2026-12-05T03:12:00' } }));
      expect(text, code).toContain('Windows 11');
      expect(text.endsWith(code), code).toBe(false);
    }
  });
  it('vm_shut_down in a restore says für das Zurückspielen', () => {
    expect(formatStep(step({ code: 'vm_shut_down', data: { seconds: 7 } }), 'restore')).toBe(t.log.steps.vm_shut_down_restore('Windows 11', 7));
    expect(formatStep(step({ code: 'vm_shut_down', data: { seconds: 7 } }), 'restore')).toContain('für das Zurückspielen');
    expect(formatStep(step({ code: 'vm_shut_down', data: { seconds: 7 } }), 'backup')).toBe(t.log.steps.vm_shut_down('Windows 11', 7));
    expect(formatStep(step({ code: 'vm_forced_off', data: { minutes: 3 } }), 'restore')).toBe(t.log.steps.vm_forced_off_restore('Windows 11', 3));
    expect(formatStep(step({ code: 'vm_shutdown_timeout', data: { minutes: 3 } }), 'restore')).toBe(t.log.steps.vm_shutdown_timeout_restore('Windows 11'));
    expect(formatStep(step({ code: 'vm_shutdown_timeout', data: { minutes: 3 } }), 'backup')).toBe(t.log.steps.vm_shutdown_timeout('Windows 11', 3));
  });
  // F24-4: an unreadable memo of a restore says so; it never claims this VM was restored half way.
  it('vm_restore_memo_unreadable says the memo cannot be read, not that the VM was restored half way', () => {
    const text = formatStep(step({ code: 'vm_restore_memo_unreadable', level: 'error' }));
    expect(text).toBe(
      'Die App kann gerade nicht lesen, ob das Zurückspielen einer VM noch offen ist, und hat Windows 11 darum nicht gesichert. ' +
      'Starte den Container neu; dann räumt die App auf.',
    );
    expect(text).not.toContain('unvollständig');
  });
  it('B7: the other steps of the hold in a restore speak of the restore, never of a backup', () => {
    const codes = ['vm_gone', 'vm_gone_before_start', 'vm_paused', 'vm_suspended', 'vm_crashed', 'vm_state_unknown', 'vm_started_meanwhile', 'libvirt_unreachable'] as const;
    for (const code of codes) {
      const restore = formatStep(step({ code }), 'restore');
      expect(restore, code).toBe(t.log.steps[`${code}_restore`]('Windows 11'));
      expect(restore, code).toMatch(/zurückgespielt|Zurückspielens/);
      expect(restore, code).not.toMatch(/gesichert|Backup/);
      // In a backup the backup's sentence stays.
      expect(formatStep(step({ code }), 'backup'), code).toBe(t.log.steps[code]('Windows 11'));
    }
    expect(formatStep(step({ code: 'vm_started_meanwhile' }), 'restore')).toBe(
      'Windows 11 wurde während des Zurückspielens gestartet, nicht von der App. Was zurückgespielt ist, kann deshalb uneinheitlich sein.',
    );
  });
  it('B1: vm_restore_not_off before anything was replaced, and after', () => {
    expect(formatStep(step({ code: 'vm_restore_not_off', level: 'error', data: { untouched: 1 } }), 'restore')).toBe(
      'Windows 11 blieb während des Zurückspielens nicht ausgeschaltet (jemand hat sie gestartet oder in Unraid geändert). Die App hat nichts ersetzt.',
    );
    expect(formatStep(step({ code: 'vm_restore_not_off', level: 'error' }), 'restore')).toBe(
      'Windows 11 blieb während des Zurückspielens nicht ausgeschaltet (jemand hat sie gestartet oder in Unraid geändert).',
    );
  });
  it('B6: vm_restore_other_open names the VM of the open memo (also when it is this VM); an unreadable memo without a name', () => {
    expect(formatStep(step({ code: 'vm_restore_other_open', level: 'error', data: { name: 'Ubuntu Server' } }), 'restore')).toBe(
      'Ein früheres Zurückspielen von Ubuntu Server ist nicht abgeschlossen. Solange spielt die App keine VM zurück; sie hat Windows 11 jetzt nicht angefasst. ' +
      'Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.',
    );
    // The open memo is this VM's own: no word of „another“ VM.
    const own = formatStep(step({ code: 'vm_restore_other_open', level: 'error', data: { name: 'Windows 11' } }), 'restore');
    expect(own).toBe(
      'Ein früheres Zurückspielen von Windows 11 ist nicht abgeschlossen. Solange spielt die App keine VM zurück; sie hat Windows 11 jetzt nicht angefasst. ' +
      'Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.',
    );
    expect(own).not.toContain('andere');
    expect(formatStep(step({ code: 'vm_restore_other_open', level: 'error' }), 'restore')).toBe(
      'Ein früheres Zurückspielen einer VM ist nicht abgeschlossen. Solange spielt die App keine VM zurück; sie hat Windows 11 jetzt nicht angefasst. ' +
      'Starte den Container dieser App neu, damit sie aufräumt, und versuch es dann noch einmal.',
    );
  });
  it('B11: whole_restore_failed with phase swap; phase restore names the VM', () => {
    expect(formatStep(step({ code: 'whole_restore_failed', level: 'error', data: { path: 'Windows 11', phase: 'swap' } }), 'restore')).toBe(
      'Das Ersetzen der Platten von Windows 11 scheiterte beim ersten Schritt. Nichts wurde verändert.',
    );
    expect(formatStep(step({ code: 'whole_restore_failed', level: 'error', data: { path: 'Windows 11', phase: 'restore' } }), 'restore'))
      .toBe('Zurückspielen von Windows 11 scheiterte.');
  });
  it('vm_tpm_missing names the places', () => {
    expect(formatStep(step({ code: 'vm_tpm_missing', data: { places: '/a, /b' } }))).toBe(t.log.steps.vm_tpm_missing('Windows 11', '/a, /b'));
    expect(formatStep(step({ code: 'vm_tpm_missing', data: { places: '/a, /b' } }))).toContain('/a, /b');
  });
  it('vm_restore_interrupted names back and not yet', () => {
    const text = formatStep(step({ code: 'vm_restore_interrupted', data: { back: 'disk1.img', notYet: 'disk2.img' } }));
    expect(text).toBe(t.log.steps.vm_restore_interrupted('Windows 11', 'disk1.img', 'disk2.img'));
    expect(text).toContain('disk1.img');
    expect(text).toContain('disk2.img');
  });
  it('vm_disk_not_saved names path and reason', () => {
    const text = formatStep(step({ code: 'vm_disk_not_saved', data: { path: '/mnt/user/isos/win.iso', reason: 'iso' } }));
    expect(text).toBe(t.log.steps.vm_disk_not_saved('/mnt/user/isos/win.iso', 'iso'));
    expect(text).toContain('/mnt/user/isos/win.iso');
  });
  it('vm_disk_unreadable names the file, without an arrow to the target', () => {
    const text = formatStep(step({ code: 'vm_disk_unreadable', level: 'error', data: { path: '/mnt/user/domains/W/base.qcow2', targetName: 'Lokale Platte' } }));
    expect(text).toBe(t.log.steps.vm_disk_unreadable('Windows 11', '/mnt/user/domains/W/base.qcow2'));
    expect(text).toContain('/mnt/user/domains/W/base.qcow2');
    expect(formatStep(step({ code: 'vm_transient', level: 'error' }))).toBe(t.log.steps.vm_transient('Windows 11'));
  });
  it('vm_restored words the time of the state', () => {
    const text = formatStep(step({ code: 'vm_restored', data: { stateTime: '2026-11-28T03:12:00' } }));
    expect(text).toBe('Windows 11 ganz zurückgespielt: Stand vom Sa 28.11.2026 03:12.');
  });
  it('a step without data never says undefined or NaN', () => {
    for (const code of VM_CODES) {
      for (const kind of ['backup', 'restore'] as const) {
        const text = formatStep(step({ code, data: {} }), kind);
        expect(text, `${code} ${kind}`).not.toMatch(/undefined|NaN|null/);
      }
    }
    expect(formatStep(step({ code: 'vm_disk_not_saved', itemName: null, data: {} }))).not.toMatch(/undefined|NaN|null/);
  });
});

describe('formatStep of a copy', () => {
  const step = (partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep =>
    ({ at: '', level: 'info', detail: null, itemName: 'Home Assistant', data: {}, ...partial }) as RunStep;
  const names = { sourceName: 'Platte', targetName: 'Google Drive', targetKind: 'gdrive' };
  const STATE = '2026-12-05T03:12:00';
  const stateText = formatStateTime(STATE, new Date(), 'full');

  it('every copy step code gives its sentence, with no undefined, NaN or brace', () => {
    const cases: [RunStep['code'], RunStep['data']][] = [
      ['copy_done', { ...names, stateTime: STATE, durationSeconds: 125 }],
      ['copy_present', { ...names, stateTime: STATE }],
      ['copy_direct', { ...names, reason: 'source_unreachable' }],
      ['copy_first_refused', { ...names, reason: 'source_no_state' }],
      ['copy_failed', { ...names, reason: 'locked', stateTime: STATE }],
      ['copy_mismatch', { sourceName: 'Platte', targetName: 'Google Drive' }],
      ['copy_waiting_source', names],
    ];
    for (const [code, data] of cases) {
      const text = formatStep(step({ code, data, itemName: code === 'copy_mismatch' ? null : 'Home Assistant' }));
      expect(text, code).not.toMatch(/undefined|NaN|\{|null/);
      expect(text.endsWith(code), code).toBe(false);
      expect(text, code).toContain('Google Drive');
    }
    expect(formatStep(step({ code: 'copy_done', data: { ...names, stateTime: STATE, durationSeconds: 125 } })))
      .toBe(t.log.steps.copy_done('Home Assistant', stateText, 'Platte', 'Google Drive', formatDuration(125)));
    expect(formatStep(step({ code: 'copy_present', data: { ...names, stateTime: STATE } })))
      .toBe(t.log.steps.copy_present('Home Assistant', 'Google Drive', stateText));
    expect(formatStep(step({ code: 'copy_mismatch', itemName: null, data: { sourceName: 'Platte', targetName: 'Google Drive' } })))
      .toBe(t.log.steps.copy_mismatch('Google Drive', 'Platte'));
    expect(formatStep(step({ code: 'copy_waiting_source', data: names })))
      .toBe(t.log.steps.copy_waiting_source('Home Assistant', 'Google Drive', 'Platte'));
    // In the run of the first copies a source that did not answer is said so: it may well hold a state.
    expect(formatStep(step({ code: 'copy_waiting_source', data: { ...names, unreachable: 1 } })))
      .toBe(t.log.steps.copy_waiting_source_unreachable('Home Assistant', 'Google Drive', 'Platte'));
  });
  it('copy_direct and copy_first_refused of a VM say herunterfahren', () => {
    const direct = formatStep(step({ code: 'copy_direct', itemName: 'Windows 11', data: { ...names, reason: 'source_unreachable', vm: 1 } }));
    expect(direct).toContain('herunter');
    expect(direct).not.toContain('hält');
    expect(formatStep(step({ code: 'copy_direct', data: { ...names, reason: 'source_unreachable' } }))).toContain('hält Home Assistant dafür an');
    const refused = formatStep(step({ code: 'copy_first_refused', itemName: 'Windows 11', data: { ...names, reason: 'source_failed', vm: 1 } }));
    expect(refused).toContain('hielte Windows 11 stundenlang aus');
    expect(formatStep(step({ code: 'copy_first_refused', data: { ...names, reason: 'source_failed' } }))).toContain('stundenlang an');
  });
  it('copy_first_refused with source_failed does not claim the entry was left alone (I1)', () => {
    const text = formatStep(step({ code: 'copy_first_refused', data: { ...names, reason: 'source_failed' } }));
    expect(text).not.toContain('nicht angefasst');
    expect(text).toContain('darum sichert die App nicht direkt nach Google Drive');
  });
  it('copy_direct with source_failed says the entry stays stopped, with any other reason it stops it (M4b)', () => {
    const container = formatStep(step({ code: 'copy_direct', data: { ...names, reason: 'source_failed' } }));
    expect(container).toContain('Die App sichert direkt nach Google Drive; Home Assistant bleibt dafür noch angehalten.');
    expect(container).not.toContain('hält');
    const vm = formatStep(step({ code: 'copy_direct', itemName: 'Windows 11', data: { ...names, reason: 'source_failed', vm: 1 } }));
    expect(vm).toContain('Windows 11 bleibt dafür noch aus.');
    expect(vm).not.toContain('herunter');
  });
  it('copy_direct starts the clause after the colon with a capital, copy_first_refused keeps it small (M4a)', () => {
    const direct = formatStep(step({ code: 'copy_direct', data: { ...names, reason: 'source_usb_missing' } }));
    expect(direct).toContain('Home Assistant: Die USB-Platte Platte fehlt.');
    expect(formatStep(step({ code: 'copy_first_refused', data: { ...names, reason: 'source_usb_missing' } }))).toContain('und die USB-Platte Platte fehlt.');
  });
  it('every reason of copy_direct and copy_first_refused', () => {
    const reasons = ['source_unreachable', 'source_usb_missing', 'source_no_state', 'source_too_old', 'source_failed', 'not_combinable', 'group'] as const;
    for (const reason of reasons) {
      const data = { ...names, reason, stateTime: STATE, by: 'Nextcloud' };
      const clause = t.log.copyDirectReasons[reason]({ source: 'Platte', target: 'Google Drive', stateTime: stateText, by: 'Nextcloud' });
      const direct = formatStep(step({ code: 'copy_direct', data }));
      expect(direct, reason).toContain(`${clause.charAt(0).toUpperCase()}${clause.slice(1)}`);
      expect(formatStep(step({ code: 'copy_first_refused', data })), reason).toContain(clause);
      expect(direct, reason).not.toMatch(/undefined|NaN/);
    }
    // Without the optional data nothing reads „undefined“.
    expect(formatStep(step({ code: 'copy_direct', data: { ...names, reason: 'source_too_old' } }))).not.toMatch(/undefined|NaN/);
    // A reason from a newer server is named by its code.
    expect(formatStep(step({ code: 'copy_direct', data: { ...names, reason: 'brand_new' } }))).toContain('Brand_new');
  });
  it('copy_failed with and without a state of the target, with a limit', () => {
    const withState = formatStep(step({ code: 'copy_failed', level: 'error', data: { ...names, reason: 'locked', stateTime: STATE } }));
    expect(withState).toBe(t.log.steps.copy_failed('Home Assistant', 'Platte', 'Google Drive', t.log.copyFailReasons.locked('Platte', 'Google Drive'), stateText));
    expect(withState).toContain('behält den Stand vom');
    const without = formatStep(step({ code: 'copy_failed', level: 'error', data: { ...names, reason: 'wrong_password', stateTime: null } }));
    expect(without).toContain('Google Drive hat noch keinen Stand.');
    expect(without).toContain(t.log.copyFailReasons.wrong_password('Platte', 'Google Drive'));
    expect(formatStep(step({ code: 'copy_failed', data: { ...names, reason: 'target_unreachable' } }))).toContain('Google Drive antwortet nicht');
    const limited = formatStep(step({ code: 'copy_failed', data: { ...names, reason: 'stalled', limitSeconds: 600, stateTime: null } }));
    expect(limited).toContain(t.log.copyLimitReasons.stalled('Google Drive', formatLimit(600)));
    expect(formatStep(step({ code: 'copy_failed', data: { ...names, reason: 'timed_out', limitSeconds: 600 } })))
      .toContain(t.log.copyLimitReasons.timed_out('Google Drive', formatLimit(600)));
    // A limit with a reason that has no limit sentence, and a limit that is no number.
    expect(formatStep(step({ code: 'copy_failed', data: { ...names, reason: 'locked', limitSeconds: 600 } }))).toContain('ein Ziel ist gesperrt');
    expect(formatStep(step({ code: 'copy_failed', data: { ...names, reason: 'timed_out', limitSeconds: 'x' } })))
      .toContain(t.log.copyFailReasons.timed_out('Platte', 'Google Drive'));
  });
  it('cancelled, interrupted, limit_changed (set, changed, removed) and upload_paused (yield, cancelled) with copy: 1 say Kopie', () => {
    expect(formatStep(step({ code: 'cancelled', level: 'warning', data: { copy: 1 } }))).toBe('Home Assistant: ' + t.log.steps.cancelled_copy);
    expect(formatStep(step({ code: 'interrupted', level: 'warning', data: { copy: 1 } }))).toBe('Home Assistant: ' + t.log.steps.interrupted_copy);
    const limit = (data: RunStep['data']) => formatStep(step({ code: 'limit_changed', data: { targetName: 'Google Drive', copy: 1, ...data } }));
    expect(limit({ fromMbit: 10, toMbit: 20 })).toBe(t.log.steps.limit_changed_copy('Google Drive', 10, 20, 'Home Assistant'));
    expect(limit({ toMbit: 20 })).toBe(t.log.steps.limit_set_copy('Google Drive', 20, 'Home Assistant'));
    expect(limit({ fromMbit: 10 })).toBe(t.log.steps.limit_removed_copy('Google Drive', 10, 'Home Assistant'));
    for (const text of [limit({ fromMbit: 10, toMbit: 20 }), limit({ toMbit: 20 }), limit({ fromMbit: 10 })]) expect(text).toContain('Die Kopie von');
    const paused = (reason: string) => formatStep(step({ code: 'upload_paused', data: { copy: 1, reason, doneBytes: 1e9, totalBytes: 3e9, targetName: 'Google Drive' } }));
    expect(paused('yield')).toContain('kopiert. Macht Platz');
    expect(paused('yield')).not.toContain('hochgeladen');
    expect(paused('cancelled')).toContain('kopiert. Geht beim nächsten Lauf dieses Ziels weiter');
  });
  it('without copy: 1 they stay as they were', () => {
    expect(formatStep(step({ code: 'cancelled', level: 'warning' }))).toBe('Home Assistant: ' + t.log.steps.cancelled);
    expect(formatStep(step({ code: 'interrupted', level: 'warning' }))).toBe('Home Assistant: ' + t.log.steps.interrupted);
    expect(formatStep(step({ code: 'limit_changed', data: { targetName: 'Google Drive', fromMbit: 10, toMbit: 20 } })))
      .toBe(t.log.steps.limit_changed('Google Drive', 10, 20, 'Home Assistant'));
    const paused = formatStep(step({ code: 'upload_paused', data: { reason: 'yield', doneBytes: 1e9, totalBytes: 3e9 } }));
    expect(paused).toContain('durchgesehen');
    expect(paused).not.toContain('kopiert');
  });
});

describe('formatStep of the steps of Notfall und Pflege (Etappe 7)', () => {
  const step = (partial: Partial<RunStep> & Pick<RunStep, 'code'>): RunStep =>
    ({ at: '', level: 'info', detail: null, itemName: null, data: {}, ...partial }) as RunStep;
  const BOX = { targetName: 'Storage Box' };
  // Local time only through the local constructor: the same date and clock in every zone.
  const SAVED = new Date(2026, 11, 9, 3, 14).toISOString();

  it('words each of the fourteen steps with the target it names', () => {
    const cases: [Partial<RunStep> & Pick<RunStep, 'code'>, string][] = [
      [{ code: 'checked', data: { ...BOX, percent: 5, seconds: 125 } },
        'Stichprobe von 5 % in „Storage Box“ geprüft: in Ordnung, 2 min 05.'],
      [{ code: 'check_retried', data: BOX },
        'Beim ersten Lesen sah ein Teil von „Storage Box“ beschädigt aus, beim zweiten nicht. Das war vermutlich eine Störung beim Lesen.'],
      [{ code: 'check_damaged', level: 'error', data: BOX },
        'Die Prüfung hat in „Storage Box“ beschädigte Teile gefunden, auch beim zweiten Lesen. Unter „Einstellungen“ › „Ziele“ steht, was du tun kannst.'],
      [{ code: 'trial_restored', data: { ...BOX, files: 12, entries: 1, seconds: 125 } },
        'Zur Probe 12 Dateien aus „Storage Box“ zurückgespielt (ein Eintrag): alles richtig zurückgekommen, 2 min 05. Die App hat sie danach wieder gelöscht.'],
      [{ code: 'trial_failed', level: 'error', data: { ...BOX, item: 'Fotos' } },
        'Beim Zurückspielen zur Probe kamen Dateien von Fotos aus „Storage Box“ nicht richtig zurück, auch beim zweiten Versuch.'],
      [{ code: 'check_paused', data: { ...BOX, partsDone: 2, parts: 5 } },
        'Prüfen von „Storage Box“ unterbrochen, damit ein anderer Auftrag zuerst läuft (2 von 5 Teilen fertig). Es geht beim nächsten Mal weiter.'],
      [{ code: 'check_deferred', data: BOX }, 'Prüfen verschoben: In „Storage Box“ läuft noch ein erstes Hochladen.'],
      [{ code: 'check_states_missing', level: 'warning', data: { ...BOX, found: 3, expected: 7 } },
        'Prüfen ausgelassen: In „Storage Box“ sind nur 3 von 7 Ständen zu sehen. Fehlt eine Platte? Eine Prüfung sähe dann einen Schaden, der keiner ist.'],
      [{ code: 'app_settings_saved', data: BOX }, 'Einstellungen der App in „Storage Box“ gesichert.'],
      [{ code: 'target_taken_over', level: 'error', data: { ...BOX, at: SAVED } },
        '„Storage Box“ ausgelassen: Ein anderer Server hat es am 09.12.2026 um 03:14 übernommen. Unter „Einstellungen“ › „Ziele“ kannst du es hier entfernen oder „Hier weiter sichern“ wählen.'],
      [{ code: 'target_taken_back', data: BOX },
        'Du hast „Storage Box“ zurückgenommen. Ab dem nächsten Backup sichert diese App wieder dorthin.'],
      [{ code: 'emergency_key_added', data: BOX }, 'Der neue Notfallschlüssel ist jetzt auch in „Storage Box“.'],
      [{ code: 'prune_held_damaged', data: BOX },
        'Aufräumen ausgelassen: Die letzte Prüfung von „Storage Box“ hat einen Schaden gefunden. So lange räumt die App dort nicht auf.'],
    ];
    for (const [partial, text] of cases) expect(formatStep(step(partial)), partial.code).toBe(text);
  });

  it('check_incomplete and app_settings_failed say the reason like prune_failed', () => {
    const locked = { ...BOX, reason: 'locked' };
    const late = { ...BOX, reason: 'timed_out', limitSeconds: 3600 };
    const reasonOf = (data: RunStep['data']): string => {
      // The reason as prune_failed says it, between its target and its last sentence.
      const text = formatStep(step({ code: 'prune_failed', level: 'warning', data }));
      return text.slice(text.indexOf('fehlgeschlagen. ') + 'fehlgeschlagen. '.length, text.indexOf(' Was am Ziel'));
    };
    expect(reasonOf(late)).toBe('Keine Antwort innerhalb von 60 Minuten.');
    for (const data of [locked, late, { ...BOX, reason: 'something_new' }]) {
      expect(formatStep(step({ code: 'check_incomplete', level: 'warning', data }))).toBe(
        `Prüfen von „Storage Box“ nicht fertig geworden. ${reasonOf(data)} Die Prüfung geht beim nächsten Mal weiter.`,
      );
      expect(formatStep(step({ code: 'app_settings_failed', level: 'warning', data }))).toBe(
        `Die Einstellungen der App ließen sich nicht in „Storage Box“ sichern. ${reasonOf(data)} Die Backups dieses Laufs sind davon nicht betroffen.`,
      );
    }
  });

  it('connected says date, time and server', () => {
    const counts = { folders: 6, containers: 4, vms: 1, targets: 3 };
    expect(formatStep(step({ code: 'connected', data: { savedAt: SAVED, serverName: 'Turm', ...counts } }), 'connect')).toBe(
      'Einstellungen vom 09.12.2026 um 03:14 vom Server „Turm“ übernommen. Alle Einträge sind ausgeschaltet.',
    );
    // After „Ohne Einstellungen weiter" there is no date and no server: never „Invalid Date" or an empty name.
    const without = formatStep(step({ code: 'connected', data: { savedAt: '', serverName: '', ...counts } }), 'connect');
    expect(without).toBe(t.log.steps.connected_without);
    expect(without).not.toMatch(/Invalid|NaN|undefined/);
  });

  it('the kinds check and connect are Prüfen and Übernahme', () => {
    expect(t.log.kinds.check).toBe('Prüfen');
    expect(t.log.kinds.connect).toBe('Übernahme');
  });
});

describe('formatList', () => {
  it('joins none, one, two and three names', () => {
    expect(formatList([])).toBe('');
    expect(formatList(['A'])).toBe('A');
    expect(formatList(['A', 'B'])).toBe('A und B');
    expect(formatList(['A', 'B', 'C'])).toBe('A, B und C');
  });
});
