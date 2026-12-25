import type { LiveRun, Overview, StatusReason } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render as renderDom, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useId } from 'react';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, cancelRun, startRun } from '../api.ts';
import { containerItem, dockerArea } from '../test/docker-fixture.ts';
import { formatBytes, formatDuration } from '../format.ts';
import { demoFixture, emptyFixture, reasonOf, statusNews, vmArea, vmItem } from '../test/overview-fixture.ts';
import { t } from '../strings.ts';
import { RunStrip, StatusBox, canStartAll, partsOf, reasonText, statusLine } from './StatusBox.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  startRun: vi.fn(),
  cancelRun: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

type Status = Overview['status'];
type Props = ComponentProps<typeof StatusBox>;

const now = new Date('2026-12-01T12:00:00');
const idle: Status = { ...statusNews, health: 'idle', lastBackupAt: null, nextBackupAt: null, protectedBytes: 0, targetCount: 0, hasTargets: false };
const ok: Status = {
  ...statusNews,
  health: 'ok',
  lastBackupAt: '2026-12-01T03:12:00',
  nextBackupAt: '2026-12-02T03:00:00',
  protectedBytes: 399_680_000_000,
  targetCount: 2,
};
const running: LiveRun = { id: 'r', itemName: 'Dokumente', itemIndex: 2, itemCount: 7, percent: 0.43, waiting: 1 };
const IDLE = 'Sobald Ziele und Ordner eingerichtet sind, steht hier, ob alles gesichert ist.';
const READY = 'Alles ist eingerichtet. Starte das erste Backup mit \u201eJetzt sichern\u201c.';
const NO_TARGET = 'Für die Ordner ist noch kein Ziel angelegt. Lege eines unter \u201eEinstellungen\u201c an.';
/** Targets are set up, yet no switched-on folder ticks one. */
const NONE_TICKED = 'Kein eingeschalteter Ordner hat ein Ziel angehakt. Öffne einen Ordner und wähle \u201eWohin und wie lange\u201c.';
/** The classes that name the state of the box. */
const BOX_STATES = ['ov-status-idle', 'ov-status-ok', 'ov-status-warning', 'ov-status-error', 'ov-status-running'];

let client: QueryClient;

/** The head and the strip of the run as the overview puts them (T4.2, T4.3): the strip names the clean-up for the head. */
function HeadAndStrip(props: Omit<Props, 'cleanUpId'>) {
  const cleanUpId = useId();
  return (
    <>
      <StatusBox {...props} cleanUpId={cleanUpId} />
      <RunStrip live={props.live} status={props.status} now={props.now} cleanUpId={cleanUpId} />
    </>
  );
}

/**
 * Renders the head with the strip of the run; `update` renders them again with other props, as the page does when a
 * run starts or ends.
 */
function render(props: Partial<Omit<Props, 'cleanUpId'>> = {}) {
  client = new QueryClient();
  const ui = (next: Partial<Omit<Props, 'cleanUpId'>>) => (
    <QueryClientProvider client={client}>
      <HeadAndStrip status={ok} now={now} live={null} canStart parts={{ folders: 'ready', docker: 'ready', vms: 'ready' }} line={null} {...next} />
    </QueryClientProvider>
  );
  const result = renderDom(ui(props));
  return { ...result, update: (next: Partial<Props>) => result.rerender(ui(next)) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** An overview of the demo in the given state, with the reasons the server sends. */
const overviewWith = (status: Partial<Status>): Overview => ({ ...demoFixture, status: { ...demoFixture.status, ...status } });

describe('reasonText: every reason of the server says its sentence', () => {
  const MS_DAYS = (target: string, days: string) => `${target} ist ${days} nicht erreichbar. Backups dorthin schlagen fehl, bis es wieder erreichbar ist.`;
  const SETUP = 'Für die Ordner ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.';
  const cases: [string, StatusReason, string][] = [
    ['vm_restore_incomplete', reasonOf({ code: 'vm_restore_incomplete', name: 'Windows 11' }),
      'Das Zurückspielen von Windows 11 wurde unterbrochen. Windows 11 bleibt aus und wird nicht gesichert. Spiel sie unter „Wiederherstellen“ noch einmal zurück.'],
    ['container_start_failed', reasonOf({ code: 'container_start_failed', name: 'Nextcloud' }),
      'Nextcloud ließ sich nach dem Backup nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du auch, woran es liegt.'],
    ['vm_start_failed', reasonOf({ code: 'vm_start_failed', name: 'Windows 11' }),
      'Windows 11 ließ sich nach dem Backup nicht wieder starten. Starte sie in Unraid unter „VMs“; dort siehst du auch, woran es liegt.'],
    ['signin_expired', reasonOf({ code: 'signin_expired', target: 'Bilder', targetKind: 'onedrive' }),
      'Die Anmeldung bei Microsoft für Bilder ist abgelaufen. Melde dich unter „Einstellungen“ › „Ziele“ bei Bilder mit „Neu anmelden“ neu an.'],
    ['signin_expired', reasonOf({ code: 'signin_expired', target: 'Bilder', targetKind: 'gdrive' }),
      'Die Anmeldung bei Google für Bilder ist abgelaufen. Melde dich unter „Einstellungen“ › „Ziele“ bei Bilder mit „Neu anmelden“ neu an.'],
    ['target_refused', reasonOf({ code: 'target_refused', target: 'Hetzner', why: 'auth' }),
      'Hetzner lehnt die Anmeldung der App ab. Backups dorthin schlagen fehl, bis die Zugangsdaten wieder stimmen. Neue trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.'],
    ['target_refused', reasonOf({ code: 'target_refused', target: 'Wasabi', why: 's3' }),
      'Der Anbieter von Wasabi lehnt den Zugangsschlüssel ab. Backups dorthin schlagen fehl, bis er diesen Speicherbereich wieder lesen und schreiben darf. Einen neuen Zugangsschlüssel trägst du unter „Einstellungen“ › „Ziele“ mit „Zugang ändern“ ein.'],
    ['target_refused', reasonOf({ code: 'target_refused', target: 'Hetzner', why: 'host_key' }),
      'Hetzner meldet sich mit einem anderen Schlüssel als bisher. Die App sichert dorthin nicht, bis das geklärt ist. Ist das gewollt, lege das Ziel neu an.'],
    ['target_unreachable', reasonOf({ code: 'target_unreachable', target: 'Hetzner', days: 3 }), MS_DAYS('Hetzner', 'seit 3 Tagen')],
    ['target_unreachable', reasonOf({ code: 'target_unreachable', target: 'Hetzner', days: 1 }), MS_DAYS('Hetzner', 'seit gestern')],
    ['target_unreachable', reasonOf({ code: 'target_unreachable', target: 'Hetzner', days: 0 }), MS_DAYS('Hetzner', 'seit heute')],
    ['failed', reasonOf({ code: 'failed', item: 'Fotos', target: 'Google Drive', copy: false }),
      'Fotos wurde nicht zu Google Drive gesichert. Im Protokoll steht, was passiert ist.'],
    ['failed', reasonOf({ code: 'failed', item: 'Nextcloud', target: 'Storage Box', copy: true }),
      'Nextcloud wurde nicht nach Storage Box kopiert. Im Protokoll steht, was passiert ist.'],
    ['docker_unreachable', reasonOf({ code: 'docker_unreachable' }),
      'Die App kann Docker nicht erreichen. Deine Container werden nicht gesichert. Unter „Docker“ steht, was fehlt.'],
    ['libvirt_unreachable', reasonOf({ code: 'libvirt_unreachable' }),
      'Die App kann die VM-Verwaltung nicht erreichen. Deine VMs werden nicht gesichert. Unter „VMs“ steht, was fehlt.'],
    ['usb_missing', reasonOf({ code: 'usb_missing', target: 'USB', days: 4 }),
      'Die USB-Platte ‚USB‘ fehlt seit 4 Tagen. Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.'],
    ['never_backed_up', reasonOf({ code: 'never_backed_up', item: 'Fotos', target: 'Hetzner', days: 0 }),
      'Fotos ist noch nie in Hetzner gesichert worden, obwohl das erste Backup heute fällig war.'],
    ['never_backed_up', reasonOf({ code: 'never_backed_up', item: 'Fotos', target: 'Hetzner', days: 1 }),
      'Fotos ist noch nie in Hetzner gesichert worden, obwohl das erste Backup gestern fällig war.'],
    ['never_backed_up', reasonOf({ code: 'never_backed_up', item: 'Fotos', target: 'Hetzner', days: 5 }),
      'Fotos ist noch nie in Hetzner gesichert worden, obwohl das erste Backup vor 5 Tagen fällig war.'],
    ['overdue', reasonOf({ code: 'overdue', item: 'Fotos', target: 'Storage Box', days: 8 }), 'Fotos ist seit 8 Tagen nicht in Storage Box gesichert.'],
    ['upload_stalled', reasonOf({ code: 'upload_stalled', item: 'Fotos', target: 'Google Drive', days: 2, copy: false, vm: false }),
      'Das erste Hochladen von Fotos zu Google Drive kommt seit 2 Tagen nicht voran. Drück bei Fotos „Jetzt sichern“, damit es weitergeht.'],
    ['upload_stalled', reasonOf({ code: 'upload_stalled', item: 'Nextcloud', target: 'Storage Box', days: 3, copy: true, vm: false }),
      'Die erste Kopie von Nextcloud nach Storage Box kommt seit 3 Tagen nicht voran. Drück bei Nextcloud „Jetzt sichern“, damit es weitergeht; Nextcloud wird dafür kurz angehalten.'],
    ['upload_stalled', reasonOf({ code: 'upload_stalled', item: 'Windows 11', target: 'Storage Box', days: 3, copy: true, vm: true }),
      'Die erste Kopie von Windows 11 nach Storage Box kommt seit 3 Tagen nicht voran. Drück bei Windows 11 „Jetzt sichern“, damit es weitergeht; Windows 11 wird dafür kurz heruntergefahren.'],
    ['almost_full', reasonOf({ code: 'almost_full', target: 'Hetzner', freeBytes: 8_000_000_000, totalBytes: 100_000_000_000 }),
      `Auf Hetzner sind nur noch ${formatBytes(8_000_000_000)} von ${formatBytes(100_000_000_000)} frei. Ist es voll, schlagen die Backups dorthin fehl.`],
    ['container_gone', reasonOf({ code: 'container_gone', name: 'Plex' }),
      'Plex gibt es in Docker nicht mehr. Schalte ihn unter „Docker“ aus oder entferne ihn; heißt er jetzt anders, schalte ihn unter dem neuen Namen ein.'],
    ['vm_gone', reasonOf({ code: 'vm_gone', name: 'Windows 11' }),
      'Windows 11 gibt es in Unraid nicht mehr. Schalte sie unter „VMs“ aus oder entferne sie; ihre Backups bleiben.'],
    ['source_missing', reasonOf({ code: 'source_missing', item: 'Fotos' }),
      'Den Ordner Fotos findet die App nicht. Ist die Platte da? Solange wird er nicht gesichert; seine Backups bleiben.'],
    ['shrunk', reasonOf({ code: 'shrunk', item: 'Fotos' }),
      '„Fotos“ ist viel kleiner als zuvor. Fehlt eine Platte? Alte Stände bleiben erhalten, bis du bestätigst, dass das so sein soll. Öffne dazu den Eintrag des Ordners.'],
    ['unreadable', reasonOf({ code: 'unreadable', item: 'Fotos' }),
      'Bei Fotos ließen sich beim letzten Backup nicht alle Dateien lesen. Im Protokoll steht, welche.'],
    ['grown', reasonOf({ code: 'grown', item: 'Fotos', target: 'Hetzner', newBytes: 82_000_000_000, usualBytes: 300_000_000 }),
      `Das letzte Backup von Fotos zu Hetzner hatte ${formatBytes(82_000_000_000)} neue Daten, davor waren es höchstens ${formatBytes(300_000_000)}. Hast du viel hinzugefügt oder geändert, ist das in Ordnung. Wenn nicht, sieh nach, ob deine Dateien dort noch so sind, wie sie sein sollen.`],
    ['slow', reasonOf({ code: 'slow', item: 'Fotos', target: 'Hetzner', times: 4 }),
      'Das letzte Backup von Fotos zu Hetzner dauerte etwa 4-mal so lange wie das längste davor. Bleibt das so, sieh nach, ob eine Platte oder die Verbindung langsam geworden ist.'],
    ['pair_warning', reasonOf({ code: 'pair_warning', item: 'Fotos', target: 'Hetzner' }),
      'Fotos wurde zu Hetzner gesichert, aber mit Warnungen. Im Protokoll steht, welche.'],
    ['run_warning', reasonOf({ code: 'run_warning', runId: 'r1', at: '2026-12-01T03:12:00' }),
      'Beim Backup heute um 03:12 gab es Warnungen, die keinen einzelnen Eintrag betreffen, etwa beim Aufräumen. Im Protokoll steht, welche.'],
    ['run_warning', reasonOf({ code: 'run_warning', runId: 'r1', at: '2026-11-30T03:12:00' }),
      'Beim Backup gestern um 03:12 gab es Warnungen, die keinen einzelnen Eintrag betreffen, etwa beim Aufräumen. Im Protokoll steht, welche.'],
    ['run_warning', reasonOf({ code: 'run_warning', runId: 'r1', at: '2026-11-29T03:12:00' }),
      'Beim Backup am 29.11. um 03:12 gab es Warnungen, die keinen einzelnen Eintrag betreffen, etwa beim Aufräumen. Im Protokoll steht, welche.'],
    ['container_paused', reasonOf({ code: 'container_paused', name: 'Plex' }), 'Plex ist pausiert und wird so nicht gesichert.'],
    ['vm_paused', reasonOf({ code: 'vm_paused', name: 'Windows 11' }), 'Windows 11 ist pausiert oder schläft und wird so nicht gesichert.'],
    ['notify_failing', reasonOf({ code: 'notify_failing', channel: 'email', days: 2 }),
      'Benachrichtigungen per E-Mail kommen seit 2 Tagen nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.'],
    ['notify_failing', reasonOf({ code: 'notify_failing', channel: 'ha', days: 1 }),
      'Benachrichtigungen an Home Assistant kommen seit gestern nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.'],
    ['notify_failing', reasonOf({ code: 'notify_failing', channel: 'telegram', days: 3 }),
      'Benachrichtigungen über Telegram kommen seit 3 Tagen nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.'],
    ['no_target', reasonOf({ code: 'no_target', item: 'Fotos' }),
      'Fotos ist eingeschaltet, hat aber kein Ziel angehakt. Öffne Fotos und wähle „Wohin und wie lange“.'],
    ['nothing_on', reasonOf({ code: 'nothing_on' }), 'Kein Ordner, kein Container und keine VM ist zum Sichern eingeschaltet.'],
    ['setup_no_target', reasonOf({ code: 'setup_no_target', areas: ['folders'] }), SETUP],
    ['setup_no_target', reasonOf({ code: 'setup_no_target', areas: ['folders', 'docker'] }),
      'Für die Ordner und Container ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.'],
    ['setup_no_target', reasonOf({ code: 'setup_no_target', areas: ['folders', 'docker', 'vms'] }),
      'Für die Ordner, Container und VMs ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.'],
    ['setup_none_ticked', reasonOf({ code: 'setup_none_ticked', areas: ['folders'] }),
      'Kein eingeschalteter Ordner hat ein Ziel angehakt. Öffne einen Ordner und wähle „Wohin und wie lange“.'],
    ['setup_none_ticked', reasonOf({ code: 'setup_none_ticked', areas: ['docker'] }),
      'Kein eingeschalteter Ordner oder Container hat ein Ziel angehakt. Öffne einen Ordner oder Container und wähle „Wohin und wie lange“.'],
    ['setup_none_ticked', reasonOf({ code: 'setup_none_ticked', areas: ['vms'] }),
      'Kein eingeschalteter Ordner, Container und keine eingeschaltete VM hat ein Ziel angehakt. Öffne einen Eintrag und wähle „Wohin und wie lange“.'],
    // Notfall und Pflege (Etappe 7, Design 4.9).
    ['check_failed', reasonOf({ code: 'check_failed', target: 'Storage Box', days: 2 }),
      'Die monatliche Prüfung hat in Storage Box beschädigte Teile gefunden. Unter „Einstellungen“ › „Ziele“ steht, was du jetzt tun kannst.'],
    ['trial_failed', reasonOf({ code: 'trial_failed', target: 'Storage Box', days: 2 }),
      'Beim Zurückspielen zur Probe kamen aus Storage Box nicht alle Dateien richtig zurück. Im Protokoll steht, welche Einträge es betrifft. Unter „Einstellungen“ › „Ziele“ kannst du es mit „Jetzt prüfen“ noch einmal versuchen.'],
    ['target_taken_over', reasonOf({ code: 'target_taken_over', target: 'Storage Box', at: '2026-12-01T03:12:00' }),
      'Storage Box hat heute um 03:12 ein anderer Server übernommen. Diese App sichert nicht mehr dorthin. Unter „Einstellungen“ › „Ziele“ kannst du das Ziel hier entfernen, oder „Hier weiter sichern“ wählen.'],
    ['target_taken_over', reasonOf({ code: 'target_taken_over', target: 'Storage Box', at: '2026-11-28T23:05:00' }),
      'Storage Box hat am 28.11. um 23:05 ein anderer Server übernommen. Diese App sichert nicht mehr dorthin. Unter „Einstellungen“ › „Ziele“ kannst du das Ziel hier entfernen, oder „Hier weiter sichern“ wählen.'],
    ['other_writer', reasonOf({ code: 'other_writer', target: 'Lokale Platte', at: '2026-11-30T03:14:00' }),
      'In Lokale Platte sichert noch ein anderer Server, zuletzt gestern um 03:14. Schalte ihn aus und wähle dann unter „Einstellungen“ › „Ziele“ „Der alte Server ist aus“.'],
    ['prune_failing', reasonOf({ code: 'prune_failing', target: 'Storage Box', days: 3 }),
      'Storage Box lässt sich seit 3 Tagen nicht aufräumen. Die Backups gehen weiter, aber alte Stände bleiben liegen und belegen Platz. Im Protokoll steht, warum.'],
    ['prune_failing', reasonOf({ code: 'prune_failing', target: 'Storage Box', days: 1 }),
      'Storage Box lässt sich seit gestern nicht aufräumen. Die Backups gehen weiter, aber alte Stände bleiben liegen und belegen Platz. Im Protokoll steht, warum.'],
    ['app_settings_failing', reasonOf({ code: 'app_settings_failing', target: 'Storage Box', days: 0 }),
      'Die Einstellungen der App gehen seit heute nicht mehr nach Storage Box. Die Backups sind davon nicht betroffen. Im Protokoll steht, warum.'],
    ['check_overdue', reasonOf({ code: 'check_overdue', target: 'Lokale Platte', days: 46 }),
      'Lokale Platte ist seit 46 Tagen nicht geprüft worden. Unter „Einstellungen“ › „Ziele“ kannst du „Jetzt prüfen“ wählen.'],
  ];

  it.each(cases)('%s says its sentence', (_code, reason, sentence) => {
    expect(reasonText(reason, now)).toBe(sentence);
  });

  it('has a case for every code the server can send', () => {
    const codes = new Set(cases.map(([code]) => code));
    // The codes of design 3.1, checked against the table of the server so a new code cannot slip by unsaid.
    const all: StatusReason['code'][] = [
      'vm_restore_incomplete', 'container_start_failed', 'vm_start_failed', 'signin_expired', 'target_refused', 'target_unreachable',
      'failed', 'docker_unreachable', 'libvirt_unreachable', 'usb_missing', 'never_backed_up', 'overdue', 'upload_stalled',
      'almost_full', 'container_gone', 'vm_gone', 'source_missing', 'shrunk', 'unreadable', 'pair_warning', 'run_warning',
      'container_paused', 'vm_paused', 'notify_failing', 'no_target', 'nothing_on', 'setup_no_target', 'setup_none_ticked',
      'check_failed', 'target_taken_over', 'other_writer', 'prune_failing', 'app_settings_failing', 'check_overdue',
      'grown', 'slow', 'trial_failed',
    ];
    for (const code of all) expect(codes.has(code), code).toBe(true);
  });
});

describe('statusLine', () => {
  const reasons = [
    reasonOf({ code: 'failed', item: 'Fotos', target: 'Hetzner', copy: false, level: 'error' }),
    reasonOf({ code: 'overdue', item: 'Musik', target: 'Hetzner', days: 8 }),
  ];

  it('says the first reason of the server for an error and for a warning', () => {
    expect(statusLine(overviewWith({ health: 'error', reasons }), now)).toBe(t.overview.reasons.pairFailed('Fotos', 'Hetzner'));
    expect(statusLine(overviewWith({ health: 'warning', reasons: reasons.slice(1) }), now)).toBe(t.overview.reasons.pairOverdue('Musik', 'Hetzner', 8));
  });

  it('ok has no line', () => {
    expect(statusLine(overviewWith({ health: 'ok' }), now)).toBeNull();
    expect(statusLine(overviewWith({ health: 'ok', reasons: [reasonOf({ code: 'setup_no_target', areas: ['folders'], level: 'note' })] }), now)).toBeNull();
  });

  it('an error or a warning the server gives no reason for has no line, and no sentence of its own', () => {
    expect(statusLine(overviewWith({ health: 'error', reasons: [] }), now)).toBeNull();
  });

  it('waiting says the waiting sentence from pending (folders, containers, VMs, mixed)', () => {
    const line = (folders: number, containers: number, vms: number) =>
      statusLine(overviewWith({ health: 'waiting', pending: { folders, containers, vms } }), now);
    expect(line(1, 0, 0)).toBe('Ein Ordner wartet auf das erste Backup.');
    expect(line(3, 0, 0)).toBe('3 Ordner warten auf das erste Backup.');
    expect(line(0, 1, 0)).toBe('Ein Container wartet auf das erste Backup.');
    expect(line(0, 2, 0)).toBe('2 Container warten auf das erste Backup.');
    expect(line(0, 0, 1)).toBe('Eine VM wartet auf das erste Backup.');
    expect(line(0, 0, 2)).toBe('2 VMs warten auf das erste Backup.');
    expect(line(0, 1, 1)).toBe('2 Einträge warten auf das erste Backup.');
    expect(line(2, 1, 1)).toBe('4 Einträge warten auf das erste Backup.');
    expect(line(0, 0, 0)).toBeNull();
  });

  it('idle says nothingOn, the setup sentence, readyText or idleText', () => {
    const idleWith = (idleNote: Status['idleNote'], reasonList: StatusReason[] = []): Overview => ({
      ...overviewWith({ health: 'idle', idleNote, reasons: reasonList }),
      areas: demoFixture.areas,
    });
    expect(statusLine(idleWith('nothing_on'), now)).toBe(t.overview.reasons.nothingOn);
    expect(statusLine(idleWith('ready'), now)).toBe(READY);
    expect(statusLine(idleWith('setup', [reasonOf({ code: 'setup_no_target', areas: ['folders'], level: 'note' })]), now)).toBe(NO_TARGET);
    expect(statusLine(idleWith('setup', [reasonOf({ code: 'setup_none_ticked', areas: ['folders'], level: 'note' })]), now)).toBe(NONE_TICKED);
    // Without a reason to name, or without a note, or without any entry: the general sentence.
    expect(statusLine(idleWith('setup'), now)).toBe(IDLE);
    expect(statusLine(idleWith(null), now)).toBe(IDLE);
    const empty: Overview = { ...emptyFixture, status: { ...emptyFixture.status, idleNote: 'nothing_on' } };
    expect(statusLine(empty, now)).toBe(IDLE);
  });
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(startRun).mockResolvedValue({ runId: 'r1' });
  vi.mocked(cancelRun).mockResolvedValue();
});

describe('statusLine with a reason', () => {
  const withReason = (health: Status['health'], reason: StatusReason | null): Overview => ({
    ...demoFixture,
    status: { ...demoFixture.status, health, reasons: reason === null ? [] : [reason] },
  });

  it('names the folder and the target of a failure', () => {
    expect(statusLine(withReason('error', reasonOf({ code: 'failed', item: 'Fotos', target: 'Google Drive' })))).toBe(
      'Fotos wurde nicht zu Google Drive gesichert. Im Protokoll steht, was passiert ist.',
    );
  });

  it('names the folder, the target and the days of a pair that is overdue', () => {
    expect(statusLine(withReason('warning', reasonOf({ code: 'overdue', item: 'Fotos', target: 'Storage Box', days: 8 })))).toBe(
      'Fotos ist seit 8 Tagen nicht in Storage Box gesichert.',
    );
  });

  it('names a USB-Platte that is missing, since when, and that the app catches it up', () => {
    const line = (days: number) => statusLine(withReason('warning', reasonOf({ code: 'usb_missing', target: 'USB-Platte', days })));
    const after = ' Die Backups dorthin holt die App nach, sobald sie wieder angesteckt ist.';
    expect(line(4)).toBe(`Die USB-Platte \u201aUSB-Platte\u2018 fehlt seit 4 Tagen.${after}`);
    expect(line(1)).toBe(`Die USB-Platte \u201aUSB-Platte\u2018 fehlt seit gestern.${after}`);
    expect(line(0)).toBe(`Die USB-Platte \u201aUSB-Platte\u2018 fehlt seit heute.${after}`);
  });

  it('tells a first upload that has not progressed for days, and what to press', () => {
    expect(statusLine(withReason('warning', reasonOf({ code: 'upload_stalled', item: 'Fotos', target: 'Google Drive', days: 2 })))).toBe(
      'Das erste Hochladen von Fotos zu Google Drive kommt seit 2 Tagen nicht voran. Drück bei Fotos \u201eJetzt sichern\u201c, damit es weitergeht.',
    );
  });

  it('names an expired sign-in in the status line', () => {
    const line = statusLine(withReason('warning', reasonOf({ code: 'signin_expired', target: 'Meine Bilder 2024', targetKind: 'onedrive' })));
    expect(line).toBe(
      'Die Anmeldung bei Microsoft für Meine Bilder 2024 ist abgelaufen. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei Meine Bilder 2024 mit \u201eNeu anmelden\u201c neu an.',
    );
    expect(line?.split('Meine Bilder 2024')).toHaveLength(3);
    // Before every other line: also as an error, and with no folder switched on.
    expect(statusLine(withReason('error', reasonOf({ code: 'signin_expired', target: 'a', targetKind: 'onedrive' })))).toMatch(/^Die Anmeldung bei Microsoft für a ist abgelaufen/);
  });

  it('names Google in the status line of an expired sign-in at Google', () => {
    for (const name of ['Meine Bilder 2024', 'Google Drive', 'a']) {
      const line = statusLine(withReason('warning', reasonOf({ code: 'signin_expired', target: name, targetKind: 'gdrive' })));
      expect(line).toBe(
        `Die Anmeldung bei Google für ${name} ist abgelaufen. Melde dich unter \u201eEinstellungen\u201c \u203a \u201eZiele\u201c bei ${name} mit \u201eNeu anmelden\u201c neu an.`,
      );
      expect(line).not.toContain('Microsoft');
    }
    const line = statusLine(withReason('warning', reasonOf({ code: 'signin_expired', target: 'Meine Bilder 2024', targetKind: 'gdrive' })));
    expect(line?.split('Meine Bilder 2024')).toHaveLength(3);
    expect(statusLine(withReason('error', reasonOf({ code: 'signin_expired', target: 'a', targetKind: 'gdrive' })))).toMatch(/^Die Anmeldung bei Google für a ist abgelaufen/);
  });

  it('says Microsoft where the kind of the target is missing or unknown, as before', () => {
    const reason = reasonOf({ code: 'signin_expired', target: 'Meine Bilder 2024' }) as unknown as Parameters<typeof withReason>[1];
    expect(statusLine(withReason('warning', reason))).toMatch(/^Die Anmeldung bei Microsoft für Meine Bilder 2024 ist abgelaufen/);
    const unknown = reasonOf({ code: 'signin_expired', target: 'x', targetKind: 'a_kind_of_a_newer_app' }) as unknown as Parameters<typeof withReason>[1];
    expect(statusLine(withReason('warning', unknown))).toMatch(/^Die Anmeldung bei Microsoft für x ist abgelaufen/);
  });

  it('has no sentence of its own for an error without a reason', () => {
    expect(statusLine(withReason('error', null))).toBeNull();
  });
});

describe('statusLine with the reasons of Docker', () => {
  const withReason = (health: Status['health'], reason: StatusReason | null): Overview => ({
    ...demoFixture,
    status: { ...demoFixture.status, health, reasons: reason === null ? [] : [reason] },
  });

  it('gives each reason its sentence', () => {
    expect(statusLine(withReason('error', reasonOf({ code: 'container_start_failed', name: 'Nextcloud' })))).toBe(
      'Nextcloud ließ sich nach dem Backup nicht wieder starten. Starte ihn in Unraid unter „Docker“; dort siehst du auch, woran es liegt.',
    );
    expect(statusLine(withReason('warning', reasonOf({ code: 'docker_unreachable' })))).toBe(
      'Die App kann Docker nicht erreichen. Deine Container werden nicht gesichert. Unter „Docker“ steht, was fehlt.',
    );
    expect(statusLine(withReason('warning', reasonOf({ code: 'container_gone', name: 'Plex' })))).toBe(
      'Plex gibt es in Docker nicht mehr. Schalte ihn unter „Docker“ aus oder entferne ihn; heißt er jetzt anders, schalte ihn unter dem neuen Namen ein.',
    );
    expect(statusLine(withReason('warning', reasonOf({ code: 'container_paused', name: 'Plex' })))).toBe('Plex ist pausiert und wird so nicht gesichert.');
  });

  it('container_start_failed wins over signin_expired', () => {
    // The server ranks the reasons; here each reason has its own sentence, never another's.
    expect(statusLine(withReason('error', reasonOf({ code: 'container_start_failed', name: 'Nextcloud' })))).toMatch(/^Nextcloud ließ sich nach dem Backup nicht wieder starten/);
    expect(statusLine(withReason('error', reasonOf({ code: 'signin_expired', target: 'a', targetKind: 'onedrive' })))).toMatch(/^Die Anmeldung bei Microsoft/);
  });
});

describe('the live line of a container', () => {
  const live = { id: 'r', itemName: 'Nextcloud', itemIndex: 1, itemCount: 2, percent: null, waiting: 0 } satisfies LiveRun;

  it.each([
    ['stopping', 'Nextcloud wird angehalten …'],
    ['starting', 'Nextcloud wird gestartet …'],
    ['waiting_healthy', 'Nextcloud wartet auf „gesund“ …'],
  ] as const)('shows the sentence while phase is %s', (phase, text) => {
    render({ live: { ...live, phase }, status: ok });
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

describe('StatusBox', () => {
  it('explains the empty state', () => {
    render({ status: idle, canStart: false, line: IDLE });
    expect(screen.getByRole('heading', { level: 2, name: 'Noch nichts gesichert' })).toBeInTheDocument();
    expect(screen.getByText(IDLE)).toBeInTheDocument();
    expect(screen.queryByText('Letztes Backup')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
  });

  it('offers to back up before the first backup once it can start', async () => {
    render({ status: idle, canStart: true, line: READY });
    expect(screen.getByText(READY)).toHaveClass('ov-reason', 'ov-reason-idle');
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    expect(startRun).toHaveBeenCalledWith({ kind: 'all' });
  });

  it.each(['idle', 'ok', 'warning', 'error'] as const)('offers no button that cannot work when %s', (health) => {
    render({ status: { ...ok, health }, canStart: false, line: NO_TARGET });
    expect(screen.getByText(NO_TARGET)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
  });

  it('shows the facts when all is well', () => {
    render();
    expect(screen.getByRole('heading', { level: 2, name: 'Alles gesichert' })).toBeInTheDocument();
    expect(screen.getByText('Letztes Backup')).toBeInTheDocument();
    expect(screen.getByText('heute 03:12')).toBeInTheDocument();
    expect(screen.getByText('Nächstes Backup')).toBeInTheDocument();
    expect(screen.getByText('morgen 03:00')).toBeInTheDocument();
    // „Gesichert" has moved to the panel „Gesicherte Menge" (T4.2; Amount.test.tsx).
    expect(screen.queryByText('Gesichert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
    expect(screen.queryByText('Im Demo-Modus wird nichts gesichert.')).not.toBeInTheDocument();
  });

  it('the head keeps ov-state with aria-live, the button Jetzt sichern / Abbrechen with the small one for a part beside it, the first reason and the facts Letztes and Nächstes Backup', () => {
    const view = render({ status: { ...ok, health: 'warning' }, line: 'Ein Ordner wurde nicht gefunden.' });
    const box = view.container.querySelector<HTMLElement>('.ov-status')!;
    const heading = within(box).getByRole('heading', { level: 2, name: 'Achtung' });
    expect(heading).toHaveClass('ov-state');
    expect(heading).toHaveAttribute('aria-live', 'polite');
    expect(within(box).getByText('Ein Ordner wurde nicht gefunden.')).toHaveClass('ov-reason');
    // The shape in its circle, then the words; on the right the facts and the one button, big.
    expect(box.querySelector('.ov-status-mark > .ov-status-icon')).toHaveAttribute('data-kind', 'warning');
    const side = box.querySelector<HTMLElement>('.ov-status-side')!;
    expect(within(side).getByText('Letztes Backup')).toBeInTheDocument();
    expect(within(side).getByText('Nächstes Backup')).toBeInTheDocument();
    const button = within(side).getByRole('button', { name: 'Jetzt sichern' });
    expect(button).toHaveClass('sb-btn-main', 'sb-btn-big');
    // Beside it only the small button for one kind alone.
    expect(within(box).getAllByRole('button').map((each) => each.getAttribute('aria-label') ?? each.textContent)).toEqual(['Jetzt sichern', 'Nur einen Teil sichern']);
    // While a run works the same button stops it, alone, and the facts give way.
    view.update({ status: { ...ok, health: 'warning' }, live: running });
    expect(within(box).getByRole('button', { name: 'Abbrechen' })).toBe(button);
    expect(within(box).getAllByRole('button')).toHaveLength(1);
    expect(within(box).queryByText('Letztes Backup')).not.toBeInTheDocument();
    // What the run does stands in the strip, not in the head; the strip is no live region.
    const strip = view.container.querySelector<HTMLElement>('.ov-strip')!;
    expect(box.contains(strip)).toBe(false);
    expect(within(strip).getByText(/Dokumente/)).toBeInTheDocument();
    expect(strip.closest('[aria-live]')).toBeNull();
    expect(strip.querySelector('[aria-live]')).toBeNull();
  });

  // I2 of review B1 (T4.2): the facts, and BELOW them the button; the headline keeps a readable column. jsdom lays out
  // nothing, so the rules of overview.css that make it are pinned here; the pictures at 768, 900 and 1024 px prove them.
  it('the button stands below the facts, and the column of the headline never shrinks below a readable width', () => {
    const view = render({ status: { ...ok, health: 'waiting' } });
    const side = view.container.querySelector<HTMLElement>('.ov-status-side')!;
    expect([...side.children].map((child) => child.tagName)).toEqual(['DL', 'DIV']);
    expect(side.lastElementChild).toHaveClass('ov-go-group');
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../styles/overview.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = (selector: string) => css.match(new RegExp(`(?:^|\\})\\s*${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    // The mark of the state is a ring of 32 px since the Unraid look (stage 12).
    expect(rule('.ov-status')).toMatch(/grid-template-columns:\s*32px minmax\(min\(100%, 16em\), 1fr\) fit-content\(30em\);/);
    expect(rule('.ov-status-side')).toMatch(/flex-direction:\s*column;/);
    expect(rule('.ov-status-side')).toMatch(/align-items:\s*flex-end;/);
  });

  it('starts a backup of everything and locks the button meanwhile', async () => {
    const answer = deferred<{ runId: string }>();
    vi.mocked(startRun).mockReturnValue(answer.promise);
    render();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const button = screen.getByRole('button', { name: 'Jetzt sichern' });
    await userEvent.click(button);
    expect(startRun).toHaveBeenCalledWith({ kind: 'all' });
    // Locked, yet it keeps the focus.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    await userEvent.click(button);
    expect(startRun).toHaveBeenCalledTimes(1);
    answer.resolve({ runId: 'r1' });
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['overview'] });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a failure under the facts', async () => {
    vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'nothing_to_back_up'));
    render();
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Es ist nichts eingeschaltet, das gesichert werden kann.');
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).not.toHaveAttribute('aria-disabled', 'true');
    // The next try starts without the old failure.
    vi.mocked(startRun).mockResolvedValue({ runId: 'r2' });
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it.each([
    [false, NO_TARGET],
    [true, NONE_TICKED],
  ] as const)('says why it cannot start without a ticked target, by whether a target is set up (%s)', async (hasTargets, text) => {
    vi.mocked(startRun).mockRejectedValue(new ApiFailure(409, 'no_target'));
    render({ status: { ...ok, hasTargets } });
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });

  it('keeps the failure apart from the state of the box', async () => {
    vi.mocked(startRun).mockRejectedValue(new ApiFailure(0, 'network'));
    render({ status: { ...ok, health: 'error' } });
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    const failure = await screen.findByRole('alert');
    const box = failure.closest('.ov-status');
    expect(box).toHaveClass('ov-status-error');
    for (const name of failure.classList) expect(box).not.toHaveClass(name);
    for (const state of BOX_STATES) expect(failure).not.toHaveClass(state);
  });

  it('the shape follows the state: ok, warning, error, run, off', () => {
    const shapes: Record<string, string> = {
      'ov-status-idle': 'off',
      'ov-status-ok': 'ok',
      'ov-status-warning': 'warning',
      'ov-status-error': 'error',
      'ov-status-running': 'run',
    };
    for (const state of BOX_STATES) {
      const view =
        state === 'ov-status-running'
          ? render({ live: running })
          : render({ status: { ...ok, health: state.replace('ov-status-', '') as Status['health'] } });
      const box = view.container.querySelector<HTMLElement>('.ov-status')!;
      expect(box, state).toHaveClass(state);
      const shape = box.querySelector('.ov-status-icon');
      expect(shape, state).toHaveAttribute('data-kind', shapes[state]);
      expect(shape, state).toHaveAttribute('aria-hidden', 'true');
      // The words beside it say the state; no dot.
      expect(box.querySelector('.ov-led'), state).toBeNull();
      view.unmount();
    }
  });

  it('the failure is a box of what to do with its shape, sentence and button', async () => {
    vi.mocked(startRun).mockRejectedValueOnce(new ApiFailure(0, 'network')).mockResolvedValue({ runId: 'r2' });
    render();
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    const failure = await screen.findByRole('alert');
    expect(failure).toHaveClass('todo', 'todo-error');
    expect(failure.querySelector('svg[data-kind="error"]')).toHaveAttribute('aria-hidden', 'true');
    expect(within(failure).getByText('Der Server antwortet nicht. Läuft der Container?')).toHaveClass('todo-text');
    // Its button asks again for what failed.
    await userEvent.click(within(failure).getByRole('button', { name: 'Erneut versuchen' }));
    expect(startRun).toHaveBeenCalledTimes(2);
    expect(startRun).toHaveBeenLastCalledWith({ kind: 'all' });
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('shows the progress of a run as a bar beside its sentence', () => {
    const view = render({ live: running });
    expect(view.container.querySelector('.pr')).toHaveAttribute('aria-hidden', 'true');
    expect(view.container.querySelector('.pr-fill')).toHaveStyle({ width: '43%' });
    view.unmount();
    // Nothing known about how far it is: no bar.
    const unknown = render({ live: { ...running, percent: null } });
    expect(unknown.container.querySelector('.pr')).toBeNull();
    unknown.unmount();
    // A first upload: the bytes done of the whole.
    const upload = render({
      live: { ...running, percent: null, targetName: 'Google Drive', firstUpload: true, doneBytes: 120_000_000_000, totalBytes: 312_000_000_000 },
    });
    expect(upload.container.querySelector('.pr-fill')).toHaveStyle({ width: `${(120 / 312) * 100}%` });
    // Striped while a first upload runs (P6); an ordinary run is not.
    expect(upload.container.querySelector('.pr')).toHaveClass('pr-striped');
    upload.unmount();
    const plain = render({ live: running });
    expect(plain.container.querySelector('.pr')).not.toHaveClass('pr-striped');
    plain.unmount();
    // No bar while all is well.
    expect(render().container.querySelector('.pr')).toBeNull();
  });

  it('asks for the login again when the session has ended', async () => {
    vi.mocked(startRun).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    render();
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it.each([
    ['warning', 'Achtung'],
    ['error', 'Fehler'],
  ] as const)('shows the facts and the button for %s', (health, title) => {
    render({ status: { ...ok, health } });
    expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
    expect(screen.getByText('heute 03:12')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
  });

  it('waiting has the shape off and the heading Noch nicht alles gesichert', () => {
    const { container } = render({ status: { ...ok, health: 'waiting' } });
    expect(screen.getByRole('heading', { level: 2, name: 'Noch nicht alles gesichert' })).toBeInTheDocument();
    expect(container.querySelector('.ov-status')).toHaveClass('ov-status-waiting');
    // The same shape as idle: grey, no warning and no tick.
    expect(container.querySelector('.ov-status-icon')).toHaveAttribute('data-kind', 'off');
    const { container: idleBox } = render({ status: { ...ok, health: 'idle' } });
    expect(idleBox.querySelector('.ov-status-icon')).toHaveAttribute('data-kind', 'off');
  });

  it('error is headed Fehler', () => {
    render({ status: { ...ok, health: 'error' } });
    expect(screen.getByRole('heading', { level: 2, name: 'Fehler' })).toBeInTheDocument();
    expect(screen.queryByText('Backup fehlgeschlagen')).toBeNull();
  });

  it('says why under the headline', () => {
    render({ status: { ...ok, health: 'warning' }, line: 'Ein Ordner wurde nicht gefunden.' });
    expect(screen.getByText('Ein Ordner wurde nicht gefunden.')).toHaveClass('ov-reason');
    expect(screen.getByText('Ein Ordner wurde nicht gefunden.')).not.toHaveClass('ov-reason-idle');
  });

  it('copes with missing dates', () => {
    render({ status: { ...ok, health: 'error', lastBackupAt: null, nextBackupAt: null } });
    expect(screen.getByText('Noch kein Backup')).toBeInTheDocument();
    expect(screen.getByText('Nicht geplant')).toBeInTheDocument();
  });

  it('shows the running backup with a way to stop it', async () => {
    render({ live: { id: 'r', itemName: 'Dokumente', itemIndex: 2, itemCount: 7, percent: 0.43, waiting: 1 } });
    expect(screen.getByText('Backup läuft')).toBeInTheDocument();
    expect(screen.getByText('Dokumente, 2 von 7')).toBeInTheDocument();
    expect(screen.getByText('43 %')).toBeInTheDocument();
    expect(screen.getByText('1 weiterer wartet')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('r');
    expect(screen.queryByRole('button', { name: 'Jetzt sichern' })).not.toBeInTheDocument();
  });

  it('shows a restore, not a backup, while one runs', async () => {
    const restore: LiveRun = {
      id: 'w', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.43, waiting: 0,
      restore: { itemName: 'Dokumente', targetName: 'Lokale Platte', doneBytes: 43, totalBytes: 100 },
    };
    render({ live: restore });
    expect(screen.getByRole('heading', { level: 2, name: 'Wiederherstellen' })).toBeInTheDocument();
    expect(screen.getByText('Wiederherstellen läuft: \u201eDokumente\u201c aus Lokale Platte, 43 %')).toBeInTheDocument();
    expect(screen.queryByText('Backup läuft')).not.toBeInTheDocument();
    expect(screen.queryByText('1 von 1')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('w');
  });

  it('shows the phases of a restore that holds a container, and a restore without a target name', () => {
    const live = (phase: LiveRun['phase']): LiveRun => ({
      id: 'w', itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 0, ...(phase === undefined ? {} : { phase }),
      restore: { itemName: 'nextcloud', targetName: '', doneBytes: 0, totalBytes: 0 },
    });
    const view = render({ live: live('stopping') });
    expect(screen.getByText('Wiederherstellen läuft: „nextcloud“')).toBeInTheDocument();
    expect(screen.getByText(t.overview.live.stopping('nextcloud'))).toBeInTheDocument();
    view.update({ live: live('starting') });
    expect(screen.getByText(t.overview.live.starting('nextcloud'))).toBeInTheDocument();
    view.update({ live: live('waiting_healthy') });
    expect(screen.getByText(t.overview.live.waitingHealthy('nextcloud'))).toBeInTheDocument();
  });

  it('shows a restore that has not told how far it is without a percent', () => {
    render({
      live: {
        id: 'w', itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 2,
        restore: { itemName: 'Meine Bilder 2024', targetName: 'Mein Server 2', doneBytes: 0, totalBytes: 0 },
      },
    });
    expect(screen.getByText('Wiederherstellen läuft: \u201eMeine Bilder 2024\u201c aus Mein Server 2')).toBeInTheDocument();
    expect(screen.getByText('2 weitere warten')).toBeInTheDocument();
  });

  it('counts several waiting runs in the plural', () => {
    render({ live: { ...running, waiting: 2 } });
    expect(screen.getByText('2 weitere warten')).toBeInTheDocument();
  });

  it('leaves out what is not known about the running backup', () => {
    render({ live: { ...running, itemName: null, itemIndex: 1, itemCount: 3, percent: null, waiting: 0 } });
    expect(screen.getByRole('heading', { level: 2, name: 'Backup läuft' })).toBeInTheDocument();
    expect(screen.getByText('1 von 3')).toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
    expect(screen.queryByText(/wartet|warten/)).not.toBeInTheDocument();
    // The facts of the last backup give way to the running one.
    expect(screen.queryByText('Letztes Backup')).not.toBeInTheDocument();
  });

  it('locks the stop button while the request runs and shows a failure', async () => {
    const answer = deferred<void>();
    vi.mocked(cancelRun).mockReturnValue(answer.promise);
    render({ live: running });
    const button = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    answer.reject(new ApiFailure(0, 'network'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('stays locked after stopping until that run is over, so the next one is not stopped by accident', async () => {
    const { update } = render({ live: running });
    const button = screen.getByRole('button', { name: 'Abbrechen' });
    await userEvent.click(button);
    await waitFor(() => expect(cancelRun).toHaveBeenCalledTimes(1));
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    expect(cancelRun).toHaveBeenCalledTimes(1);
    // Still the same run, a moment later.
    update({ live: { ...running, percent: 0.5 } });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // The waiting run has begun: it may be stopped.
    update({ live: { ...running, id: 'r2', itemIndex: 1 } });
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    expect(cancelRun).toHaveBeenCalledTimes(2);
    expect(cancelRun).toHaveBeenLastCalledWith('r2');
  });

  it('says that the target is being cleaned up and offers no way to cancel it', async () => {
    render({ live: { ...running, itemName: null, cleanUpTarget: { id: 't1', name: 'Lokale Platte', startedAt: '2026-12-01T11:50:00' } } });
    expect(screen.getByRole('heading', { name: 'Ziel wird aufgeräumt' })).toBeInTheDocument();
    expect(screen.getByText(/\u201eLokale Platte\u201c wird aufgeräumt\. Alle Backups warten/)).toBeInTheDocument();
    const stop = screen.getByRole('button', { name: 'Abbrechen' });
    expect(stop).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(stop);
    expect(cancelRun).not.toHaveBeenCalled();
  });

  it('while a part is checked the line says Prüfe, part k of n and since', async () => {
    const checking: LiveRun = { ...running, itemName: null, percent: null, checkTarget: { id: 't1', name: 'Lokale Platte', part: 2, parts: 5, startedAt: '2026-12-01T11:50:00' } };
    render({ live: checking });
    // Ten minutes since 11:50; the space inside the duration is a protected one.
    expect(screen.getByText('Prüfe Lokale Platte: Teil 2 von 5, seit 10 min 00')).toBeInTheDocument();
    // The headline says what really happens: a check is no backup.
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Ziel wird geprüft');
    expect(screen.queryByText('Backup läuft')).not.toBeInTheDocument();
    // Not the counter of the entries, no share, and it can be stopped.
    expect(screen.queryByText('2 von 7')).not.toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
    expect(screen.queryByText(/wird aufgeräumt/)).not.toBeInTheDocument();
    const stop = screen.getByRole('button', { name: 'Abbrechen' });
    expect(stop).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(stop);
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('r');
  });

  it('while cleaning up the line says since how long', () => {
    render({ live: { ...running, itemName: null, percent: null, cleanUpTarget: { id: 't1', name: 'Lokale Platte', startedAt: '2026-12-01T11:50:00' } } });
    expect(screen.getByText('Räume Lokale Platte auf, seit 10 min 00')).toBeInTheDocument();
    // A start in the future (clocks apart) never says a negative time.
    render({ live: { ...running, itemName: null, percent: null, cleanUpTarget: { id: 't2', name: 'Andere Platte', startedAt: '2026-12-01T12:05:00' } } });
    expect(screen.getByText('Räume Andere Platte auf, seit 0 s')).toBeInTheDocument();
  });

  it('the time since grows while a clean-up or a check part stands, with nothing else rendering the box', () => {
    vi.useFakeTimers({ now: new Date('2026-12-10T09:00:00Z') });
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    try {
      const cleaning: LiveRun = { ...running, itemName: null, percent: null, cleanUpTarget: { id: 't1', name: 'Lokale Platte', startedAt: '2026-12-01T11:50:00' } };
      const checking: LiveRun = { ...running, itemName: null, percent: null, checkTarget: { id: 't1', name: 'Lokale Platte', part: 2, parts: 5, startedAt: '2026-12-01T11:50:00' } };
      // The page shows its text with plain spaces in place of the protected ones.
      const plain = (text: string) => text.replaceAll(' ', ' ');
      const { update, unmount } = render({ live: cleaning });
      expect(screen.getByText(plain(t.overview.cleaningUp.since('Lokale Platte', formatDuration(600))))).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(65_000));
      expect(screen.getByText(plain(t.overview.cleaningUp.since('Lokale Platte', formatDuration(665))))).toBeInTheDocument();
      // The check part that follows goes on from the same clock.
      update({ live: checking });
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText(plain(t.overview.checking('Lokale Platte', 2, 5, formatDuration(725))))).toBeInTheDocument();
      expect(intervals).toHaveBeenCalledTimes(1);
      // A backup has no such line: the ticker goes with it.
      update({ live: running });
      expect(cleared).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(60_000));
      expect(intervals).toHaveBeenCalledTimes(1);
      // It comes back with the line, and goes with the box.
      update({ live: checking });
      expect(intervals).toHaveBeenCalledTimes(2);
      unmount();
      expect(cleared).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      intervals.mockRestore();
      cleared.mockRestore();
      vi.useRealTimers();
    }
  });

  it('puts the sentence on the clean-up in place of the entry, and names it as the reason the button is locked', () => {
    const sentence =
      '\u201eLokale Platte\u201c wird aufgeräumt. Alle Backups warten, bis es fertig ist. Ein Aufräumen lässt sich nicht abbrechen; bei einem großen Ziel kann es eine Stunde oder länger dauern.';
    render({ live: { ...running, itemName: null, percent: null, cleanUpTarget: { id: 't1', name: 'Lokale Platte', startedAt: '2026-12-01T11:50:00' } } });
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toHaveAccessibleDescription(sentence);
    // Not the counter of the entries, nor a share.
    expect(screen.queryByText('2 von 7')).not.toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
    expect(screen.queryByText('Letztes Backup')).not.toBeInTheDocument();
  });

  it('keeps the same button and headline, and the focus, when a backup goes on to clean up and ends', async () => {
    const { update } = render({ live: running });
    const heading = screen.getByRole('heading', { level: 2, name: 'Backup läuft' });
    const button = screen.getByRole('button', { name: 'Abbrechen' });
    act(() => button.focus());
    update({ live: { ...running, itemName: null, percent: null, cleanUpTarget: { id: 't1', name: 'Lokale Platte', startedAt: '2026-12-01T11:50:00' } } });
    expect(screen.getByRole('heading', { level: 2, name: 'Ziel wird aufgeräumt' })).toBe(heading);
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBe(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    update({ live: null });
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBe(button);
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(button).not.toHaveAccessibleDescription();
  });

  it('keeps the focus on its button when a run starts and ends, and announces both', async () => {
    const { update } = render();
    const heading = screen.getByRole('heading', { level: 2, name: 'Alles gesichert' });
    expect(heading).toHaveAttribute('aria-live', 'polite');
    const button = screen.getByRole('button', { name: 'Jetzt sichern' });
    await userEvent.click(button);
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
    expect(button).toHaveFocus();

    update({ live: running });
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBe(button);
    expect(button).toHaveFocus();
    // The same live region, now saying that a run works.
    expect(screen.getByRole('heading', { level: 2, name: 'Backup läuft' })).toBe(heading);

    update({ live: null });
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBe(button);
    expect(button).toHaveFocus();
    expect(screen.getByRole('heading', { level: 2, name: 'Alles gesichert' })).toBe(heading);
  });

  describe('a first upload', () => {
    const upload = {
      id: 'r', itemName: 'Fotos', itemIndex: 1, itemCount: 1, percent: null, waiting: 0, targetName: 'Google Drive', firstUpload: true,
      doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 75_600, uploadLimitMbit: 20,
    } satisfies LiveRun;
    const yielding = { ...ok, yieldNote: { at: '2026-12-01T03:00:00', targetName: 'Lokale Platte' } };

    it('tells which folder goes to which target, how far it is, when it makes room and when the last backup was', () => {
      render({ live: upload, status: yielding });
      expect(screen.getByRole('heading', { level: 2, name: 'Backup läuft' })).toBeInTheDocument();
      expect(screen.getByText('Fotos zu Google Drive, erstes Hochladen')).toBeInTheDocument();
      // What restic has read, named as that: not all of it goes over the line (the owner's remark of 21.12.2026).
      expect(screen.getByText('120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit/s.')).toBeInTheDocument();
      expect(screen.getByText('Um 03:00 macht es Platz für das Backup in Lokale Platte und geht danach weiter.')).toBeInTheDocument();
      expect(screen.getByText('Letztes Backup heute 03:12')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
    });

    it('says beside what was read how much of it really went to the target, once restic has counted some', () => {
      render({ live: { ...upload, addedBytes: 31_000_000_000 }, status: ok });
      expect(
        screen.getByText('120 von 312 GB durchgesehen, davon bisher 31 GB neu hochgeladen, noch etwa 21 Stunden bei höchstens 20 Mbit/s.'),
      ).toBeInTheDocument();
    });

    it('names no amount sent while none is counted: a file still being read is in none', () => {
      render({ live: { ...upload, addedBytes: 0 }, status: ok });
      expect(screen.getByText('120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit/s.')).toBeInTheDocument();
      expect(screen.queryByText(/neu hochgeladen/)).not.toBeInTheDocument();
    });

    it('leaves out the limit and the room that are not there, and says when the duration is not known', () => {
      render({ live: { ...upload, uploadLimitMbit: undefined, remainingSeconds: null }, status: ok });
      expect(screen.getByText('120 von 312 GB durchgesehen, Dauer noch unbekannt.')).toBeInTheDocument();
      expect(screen.queryByText(/macht es Platz/)).not.toBeInTheDocument();
    });

    it('says the new limit while the upload starts anew', () => {
      render({ live: { ...upload, restarting: true, uploadLimitMbit: 40 }, status: ok });
      expect(screen.getByText('Fotos zu Google Drive: Grenze jetzt 40 Mbit/s, geht gleich weiter.')).toBeInTheDocument();
      expect(screen.queryByText(/120 von 312/)).not.toBeInTheDocument();
    });

    it('says that the limit is gone while the upload starts anew', () => {
      render({ live: { ...upload, restarting: true, uploadLimitMbit: undefined }, status: ok });
      expect(screen.getByText('Fotos zu Google Drive: Die Grenze ist aufgehoben, es geht gleich weiter.')).toBeInTheDocument();
    });

    it('says the new limit while an ordinary backup starts anew', () => {
      render({ live: { ...running, targetName: 'Storage Box', uploadLimitMbit: 40, restarting: true }, status: ok });
      expect(screen.getByText('Dokumente zu Storage Box, 2 von 7')).toBeInTheDocument();
      expect(screen.getByText('Dokumente zu Storage Box: Grenze jetzt 40 Mbit/s, geht gleich weiter.')).toBeInTheDocument();
    });

    it('says that it reads up to where it was before', () => {
      render({ live: { ...upload, rereading: true, doneBytes: 80_000_000_000, rereadOf: 120_000_000_000 }, status: ok });
      expect(screen.getByText('liest bis zur Stelle von vorher: 80 von 120 GB')).toBeInTheDocument();
    });

    it('names the limit of an ordinary backup behind its progress', () => {
      render({ live: { ...running, targetName: 'Storage Box', uploadLimitMbit: 20 }, status: ok });
      expect(screen.getByText('Dokumente zu Storage Box, 2 von 7')).toBeInTheDocument();
      expect(screen.getByText('43 %')).toBeInTheDocument();
      expect(screen.getByText('bei höchstens 20 Mbit/s')).toBeInTheDocument();
    });

    it('tells how far a first upload is while no run works on it, with the folder and the target', () => {
      const paused = { ...ok, firstUpload: { itemName: 'Fotos', targetName: 'Google Drive', doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 75_600, uploadLimitMbit: 20 } };
      render({ status: paused });
      expect(
        screen.getByText('Fotos wird zum ersten Mal zu Google Drive hochgeladen, 120 von 312 GB durchgesehen, noch etwa 21 Stunden bei höchstens 20 Mbit/s.'),
      ).toBeInTheDocument();
      // It is no warning: the box keeps the state it had.
      expect(screen.getByRole('heading', { level: 2, name: 'Alles gesichert' })).toBeInTheDocument();
    });
  });

  it('names the target the next backup is due in', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T14:00:00', nextBackupTarget: 'Google Drive' } });
    expect(screen.getByText('heute 14:00 · Google Drive')).toBeInTheDocument();
  });

  it('Nächstes Backup names the kinds in brackets when nextBackupAreas is set', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T04:00:00', nextBackupTarget: 'Lokale Platte', nextBackupAreas: ['docker'] } });
    expect(screen.getByText('heute 04:00 · Lokale Platte (Docker)')).toBeVisible();
  });

  it('Nächstes Backup joins several kinds with und, in the order given', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T04:00:00', nextBackupTarget: 'Lokale Platte', nextBackupAreas: ['folders', 'vms'] } });
    expect(screen.getByText('heute 04:00 · Lokale Platte (Ordner und VMs)')).toBeVisible();
  });

  it('Nächstes Backup names no kinds when nextBackupAreas is null', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T04:00:00', nextBackupTarget: 'Lokale Platte', nextBackupAreas: null } });
    expect(screen.getByText('heute 04:00 · Lokale Platte')).toBeVisible();
  });

  it('Nächstes Backup names no kinds when nextBackupAreas is empty', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T04:00:00', nextBackupTarget: 'Lokale Platte', nextBackupAreas: [] } });
    expect(screen.getByText('heute 04:00 · Lokale Platte')).toBeVisible();
  });

  it('Nächstes Backup names no kinds without a target, whatever nextBackupAreas says', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T04:00:00', nextBackupTarget: null, nextBackupAreas: ['docker'] } });
    expect(screen.getByText('heute 04:00')).toBeVisible();
  });

  it('names only the time when no target is named', () => {
    render({ status: { ...ok, nextBackupAt: '2026-12-01T14:00:00', nextBackupTarget: null } });
    expect(screen.getByText('heute 14:00')).toBeInTheDocument();
  });
});

describe('statusLine with the reasons of the VMs', () => {
  const withReason = (health: Status['health'], reason: StatusReason | null): Overview => ({
    ...demoFixture,
    status: { ...demoFixture.status, health, reasons: reason === null ? [] : [reason] },
  });

  it('gives each reason its sentence', () => {
    const texts = t.overview.reasons;
    expect(statusLine(withReason('error', reasonOf({ code: 'vm_restore_incomplete', name: 'Windows 11' })))).toBe(texts.vmRestoreIncomplete('Windows 11'));
    expect(statusLine(withReason('error', reasonOf({ code: 'vm_start_failed', name: 'Windows 11' })))).toBe(texts.vmStartFailed('Windows 11'));
    expect(statusLine(withReason('warning', reasonOf({ code: 'libvirt_unreachable' })))).toBe(texts.libvirtUnreachable);
    expect(statusLine(withReason('warning', reasonOf({ code: 'vm_gone', name: 'Windows 11' })))).toBe(texts.vmGone('Windows 11'));
    expect(statusLine(withReason('warning', reasonOf({ code: 'vm_paused', name: 'Windows 11' })))).toBe(texts.vmPaused('Windows 11'));
  });

  it('vm reasons come after the container reasons and before failed', () => {
    // The server ranks the reasons and sends the one; the page shows exactly that one, never another's sentence.
    expect(statusLine(withReason('error', reasonOf({ code: 'vm_start_failed', name: 'Windows 11' })))).toMatch(/^Windows 11 ließ sich nach dem Backup nicht wieder starten/);
    expect(statusLine(withReason('error', reasonOf({ code: 'container_start_failed', name: 'Nextcloud' })))).toMatch(/^Nextcloud ließ sich/);
    expect(statusLine(withReason('error', reasonOf({ code: 'failed', item: 'Fotos', target: 'Platte' })))).toBe(t.overview.reasons.pairFailed('Fotos', 'Platte'));
  });
});

describe('statusLine and canStartAll with VMs', () => {
  const vmsOnly = (health: Status['health'], vms: ReturnType<typeof vmItem>[], extra: Partial<Status> = {}, targets = true): Overview => ({
    ...demoFixture,
    status: { ...demoFixture.status, health, hasTargets: true, ...extra },
    areas: demoFixture.areas.map((area) =>
      area.kind === 'folders' ? { ...area, items: [] } : area.kind === 'docker' ? { ...dockerArea([]) } : area.kind === 'vms' ? { ...vmArea(), items: vms, targets: targets ? vmArea().targets : [] } : area,
    ),
  });
  const never = { lastBackupAt: null, pairs: [] };

  it('counts a switched-on VM like a folder: ready, and the button shows', () => {
    const overview = vmsOnly('idle', [vmItem({ ...never })], { idleNote: 'ready' });
    expect(canStartAll(overview)).toBe(true);
    expect(statusLine(overview)).toBe(READY);
    render({ status: idle, canStart: canStartAll(overview), line: statusLine(overview) });
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toBeInTheDocument();
  });

  it('offers nothing while no VM is switched on', () => {
    const overview = vmsOnly('warning', [vmItem({ enabled: false })], { reasons: [reasonOf({ code: 'nothing_on' })] });
    expect(canStartAll(overview)).toBe(false);
    expect(statusLine(overview)).toBe(t.overview.reasons.nothingOn);
  });

  it('offers nothing where no target is ticked or set up, and says so by the reason of the server', () => {
    const note = (code: 'setup_none_ticked' | 'setup_no_target') => reasonOf({ code, areas: ['vms'], level: 'note' });
    const none = vmsOnly('idle', [vmItem({ ...never })], { idleNote: 'setup', reasons: [note('setup_none_ticked')] }, false);
    expect(canStartAll(none)).toBe(false);
    expect(statusLine(none)).toBe(
      'Kein eingeschalteter Ordner, Container und keine eingeschaltete VM hat ein Ziel angehakt. Öffne einen Eintrag und wähle „Wohin und wie lange“.',
    );
    const noTargets = vmsOnly('idle', [vmItem({ ...never })], { hasTargets: false, idleNote: 'setup', reasons: [note('setup_no_target')] }, false);
    expect(statusLine(noTargets)).toBe('Für die Ordner, Container und VMs ist noch kein Ziel angelegt. Lege eines unter „Einstellungen“ an.');
  });

  it('shows the real reason when only VMs are on, not that nothing is on', () => {
    const overdue: StatusReason = reasonOf({ code: 'overdue', item: 'Windows 11', target: 'Lokale Platte', days: 8 });
    expect(statusLine(vmsOnly('warning', [vmItem()], { reasons: [overdue] }))).toBe(t.overview.reasons.pairOverdue('Windows 11', 'Lokale Platte', 8));
    const usb: StatusReason = reasonOf({ code: 'usb_missing', target: 'USB', days: 2 });
    expect(statusLine(vmsOnly('warning', [vmItem()], { reasons: [usb] }))).toBe(t.overview.reasons.usbMissing('USB', 2));
  });

  it('counts a switched-on container like a folder', () => {
    const only = (containers: ReturnType<typeof containerItem>[]): Overview => ({
      ...demoFixture,
      areas: demoFixture.areas.map((area) =>
        area.kind === 'folders' ? { ...area, items: [] } : area.kind === 'docker' ? dockerArea(containers) : area.kind === 'vms' ? { ...area, items: [] } : area,
      ),
    });
    expect(canStartAll(only([containerItem('nextcloud', { enabled: true })]))).toBe(true);
    expect(canStartAll(only([containerItem('nextcloud', { enabled: false })]))).toBe(false);
  });
});

describe('the live line of a VM', () => {
  const live = { id: 'r', itemName: 'Windows 11', itemIndex: 1, itemCount: 2, percent: null, waiting: 0 } satisfies LiveRun;

  it('shutting down shows seconds of wait', () => {
    render({ live: { ...live, phase: 'shutting_down', shutdown: { seconds: 12, waitSeconds: 60 } }, status: ok });
    expect(screen.getByText('Windows 11 wird heruntergefahren … (12 von 60 s)')).toBeInTheDocument();
  });

  it('shutting down of a restore shows the same line', () => {
    render({
      live: { ...live, itemName: null, phase: 'shutting_down', shutdown: { seconds: 3, waitSeconds: 30 }, restore: { itemName: 'Windows 11', targetName: '', doneBytes: 0, totalBytes: 0 } },
      status: ok,
    });
    expect(screen.getByText('Windows 11 wird heruntergefahren … (3 von 30 s)')).toBeInTheDocument();
  });
});

describe('copies', () => {
  const withReason = (health: Status['health'], reason: StatusReason | null): Overview => ({
    ...demoFixture,
    status: { ...demoFixture.status, health, reasons: reason === null ? [] : [reason] },
  });
  const copyRun = {
    id: 'r', itemName: 'Nextcloud', itemIndex: 1, itemCount: 1, percent: 0.4, waiting: 0, targetName: 'Storage Box', copyFrom: 'Lokale Platte',
  } satisfies LiveRun;

  it('a failed copy: wurde nicht nach … kopiert', () => {
    expect(statusLine(withReason('error', reasonOf({ code: 'failed', item: 'Nextcloud', target: 'Storage Box', copy: true })))).toBe(
      'Nextcloud wurde nicht nach Storage Box kopiert. Im Protokoll steht, was passiert ist.',
    );
    // Without `copy` it keeps its sentence.
    expect(statusLine(withReason('error', reasonOf({ code: 'failed', item: 'Nextcloud', target: 'Storage Box' })))).toBe(
      t.overview.reasons.pairFailed('Nextcloud', 'Storage Box'),
    );
  });

  it('a stalled first copy: the copy sentence', () => {
    expect(
      statusLine(withReason('warning', reasonOf({ code: 'upload_stalled', item: 'Nextcloud', target: 'Storage Box', days: 3, copy: true }))),
    ).toBe(
      'Die erste Kopie von Nextcloud nach Storage Box kommt seit 3 Tagen nicht voran. Drück bei Nextcloud „Jetzt sichern“, damit es weitergeht; Nextcloud wird dafür kurz angehalten.',
    );
  });

  it('a stalled first copy of a VM says it is shut down for it', () => {
    const overview = withReason('warning', reasonOf({ code: 'upload_stalled', item: 'Windows 11', target: 'Storage Box', days: 2, copy: true, vm: true }));
    expect(statusLine(overview)).toContain('Windows 11 wird dafür kurz heruntergefahren.');
  });

  it('a first copy paused, no run working: copyHint says it is not done yet and never „läuft“', () => {
    const copying = {
      ...ok,
      firstUpload: { itemName: 'Nextcloud', targetName: 'Storage Box', doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 75_600, uploadLimitMbit: 20, copy: true as const },
    };
    render({ status: copying });
    expect(
      screen.getByText('Die erste Kopie von Nextcloud nach Storage Box ist noch nicht fertig: 120 von 312 GB, noch etwa 21 Stunden bei höchstens 20 Mbit/s.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/läuft/)).not.toBeInTheDocument();
  });

  it('live: Kopie von … nach … with the percent', () => {
    render({ live: copyRun, status: ok });
    expect(screen.getByText('Nextcloud: Kopie von Lokale Platte nach Storage Box … 40 %')).toBeInTheDocument();
    // The percent is part of the sentence, not shown twice.
    expect(screen.getAllByText(/40 %/)).toHaveLength(1);
  });

  it('live without a percent', () => {
    render({ live: { ...copyRun, percent: null }, status: ok });
    expect(screen.getByText('Nextcloud: Kopie von Lokale Platte nach Storage Box …')).toBeInTheDocument();
  });

  it('a first copy under way: its title', () => {
    const first = {
      ...copyRun, percent: null, firstUpload: true, doneBytes: 120_000_000_000, totalBytes: 312_000_000_000, remainingSeconds: 75_600,
    } satisfies LiveRun;
    render({ live: first, status: ok });
    expect(screen.getByText('Nextcloud von Lokale Platte nach Storage Box, erste Kopie')).toBeInTheDocument();
    expect(screen.getByText('120 von 312 GB, noch etwa 21 Stunden.')).toBeInTheDocument();
  });
});

describe('StatusBox with several reasons', () => {
  const failed = reasonOf({ code: 'failed', key: 'failed|i|t|-', level: 'error', item: 'Fotos', target: 'Hetzner', copy: false });
  const stale = reasonOf({ code: 'overdue', key: 'overdue|i2|t|-', item: 'Musik', target: 'Hetzner', days: 8 });
  const gone = reasonOf({ code: 'container_gone', key: 'container_gone|i3|-|-', name: 'Plex' });
  const note = reasonOf({ code: 'setup_none_ticked', key: 'setup_none_ticked|-|-|-', level: 'note', notify: false, areas: ['folders'] });
  const boxOf = (health: Status['health'], reasons: StatusReason[]): Partial<Props> => ({
    status: { ...ok, health, reasons },
    line: reasonText(reasons[0]!, now),
  });
  const STALE = 'Musik ist seit 8 Tagen nicht in Hetzner gesichert.';

  it('with more than one error or warning a button und n weitere opens the list with aria-expanded and aria-controls and then says weniger zeigen', async () => {
    render(boxOf('error', [failed, stale, gone]));
    const button = screen.getByRole('button', { name: 'und 2 weitere' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    const listId = button.getAttribute('aria-controls')!;
    expect(document.getElementById(listId)).not.toBeNull();
    // Closed at first: the first sentence only.
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText(STALE)).not.toBeVisible();

    await userEvent.click(button);
    const opened = screen.getByRole('button', { name: 'weniger zeigen' });
    expect(opened).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('list');
    expect(list.id).toBe(listId);
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([STALE, reasonText(gone, now)]);
    // Each line has the shape of its level.
    expect(items.map((item) => item.querySelector('svg')?.getAttribute('data-kind'))).toEqual(['warning', 'warning']);
    // The first sentence stays where it was and is not repeated in the list.
    expect(screen.getAllByText(reasonText(failed, now))).toHaveLength(1);

    await userEvent.click(opened);
    expect(screen.getByRole('button', { name: 'und 2 weitere' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows the shape of an error in the list', async () => {
    render(boxOf('error', [stale, { ...failed, key: 'failed|other' }]));
    await userEvent.click(screen.getByRole('button', { name: 'und 1 weiterer' }));
    expect(within(screen.getByRole('list')).getByRole('listitem').querySelector('svg')).toHaveAttribute('data-kind', 'error');
  });

  it('has no button for a single reason', () => {
    render(boxOf('warning', [stale]));
    expect(screen.getByText(STALE)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /weitere|weniger/ })).not.toBeInTheDocument();
  });

  it('note reasons never stand in the list', async () => {
    // A note counts for nothing: one warning and a note have no list; two warnings and a note have one of one line.
    const { unmount } = render(boxOf('warning', [stale, note]));
    expect(screen.queryByRole('button', { name: /weitere|weniger/ })).not.toBeInTheDocument();
    unmount();
    render(boxOf('warning', [stale, gone, note]));
    await userEvent.click(screen.getByRole('button', { name: 'und 1 weiterer' }));
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByText(reasonText(note, now))).not.toBeInTheDocument();
  });

  it('no line while a run works', () => {
    render({ ...boxOf('error', [failed, stale]), live: running });
    expect(screen.queryByText(reasonText(failed, now))).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /weitere|weniger/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('ok has no line', () => {
    const { container } = render({ status: { ...ok, reasons: [note] }, line: null });
    expect(container.querySelector('.ov-reason')).toBeNull();
    expect(screen.queryByRole('button', { name: /weitere|weniger/ })).not.toBeInTheDocument();
  });

  it('keeps the list open while the reasons change', async () => {
    const { update } = render(boxOf('error', [failed, stale]));
    await userEvent.click(screen.getByRole('button', { name: 'und 1 weiterer' }));
    update(boxOf('error', [failed, stale, gone]));
    // The state belongs to the box, not to the reasons: the list stays open and grows.
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(2);
  });
});

// The owner's wish of 21.12.2026: „Jetzt sichern" backs up everything; a small button beside it offers one kind alone.
describe('Jetzt sichern for one kind alone', () => {
  const MENU = 'Nur einen Teil sichern';
  const openMenu = async () => {
    const more = screen.getByRole('button', { name: MENU });
    await userEvent.click(more);
    return { more, menu: screen.getByRole('menu', { name: MENU }) };
  };

  it('partsOf says per kind whether it can be backed up alone: something on and a destination for the kind', () => {
    const none = partsOf(emptyFixture);
    expect(none).toEqual({ folders: 'nothing_on', docker: 'nothing_on', vms: 'nothing_on' });
    const areas = demoFixture.areas.map((area) =>
      area.kind === 'folders' ? { ...area, targets: [] } : area.kind === 'docker' ? { ...area, items: area.items.map((item) => ({ ...item, enabled: false })) } : area,
    );
    const mixed = partsOf({ ...demoFixture, areas });
    expect(mixed.folders).toBe(demoFixture.areas.find((area) => area.kind === 'folders')!.items.some((item) => item.enabled) ? 'no_target' : 'nothing_on');
    expect(mixed.docker).toBe('nothing_on');
  });

  it('beside „Jetzt sichern" stands a second button that opens a menu with the three kinds', async () => {
    const view = render();
    const side = view.container.querySelector<HTMLElement>('.ov-status-side')!;
    const main = within(side).getByRole('button', { name: 'Jetzt sichern' });
    const more = within(side).getByRole('button', { name: MENU });
    expect(main.parentElement).toBe(more.parentElement);
    expect(more).toHaveAttribute('aria-haspopup', 'menu');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await userEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('menu', { name: MENU });
    expect(more).toHaveAttribute('aria-controls', menu.id);
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Nur Ordner', 'Nur Docker', 'Nur VMs']);
    // The first kind that can work has the focus, so the keyboard goes on from there.
    expect(within(menu).getByRole('menuitem', { name: 'Nur Ordner' })).toHaveFocus();
    // A second press closes it again.
    await userEvent.click(more);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(more).toHaveAttribute('aria-expanded', 'false');
  });

  it.each([
    ['Nur Ordner', 'folders'],
    ['Nur Docker', 'docker'],
    ['Nur VMs', 'vms'],
  ] as const)('„%s" starts a run of that kind alone, closes the menu and puts the focus on the main button, which stays when the run begins', async (name, area) => {
    vi.mocked(startRun).mockResolvedValue({ runId: 'r1' });
    render();
    const { menu } = await openMenu();
    await userEvent.click(within(menu).getByRole('menuitem', { name }));
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(startRun).toHaveBeenCalledWith({ kind: 'area', area });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toHaveFocus();
  });

  it('the main button still backs up everything', async () => {
    vi.mocked(startRun).mockResolvedValue({ runId: 'r1' });
    render();
    await userEvent.click(screen.getByRole('button', { name: 'Jetzt sichern' }));
    expect(startRun).toHaveBeenCalledWith({ kind: 'all' });
  });

  it('a kind with nothing switched on or without a destination is locked and says why', async () => {
    render({ parts: { folders: 'ready', docker: 'nothing_on', vms: 'no_target' } });
    const { menu } = await openMenu();
    const docker = within(menu).getByRole('menuitem', { name: /^Nur Docker/ });
    const vms = within(menu).getByRole('menuitem', { name: /^Nur VMs/ });
    expect(docker).toHaveAttribute('aria-disabled', 'true');
    expect(docker).toHaveTextContent('nichts eingeschaltet');
    expect(vms).toHaveAttribute('aria-disabled', 'true');
    expect(vms).toHaveTextContent('kein Ziel gewählt');
    expect(within(menu).getByRole('menuitem', { name: 'Nur Ordner' })).not.toHaveAttribute('aria-disabled');
    await userEvent.click(docker);
    expect(startRun).not.toHaveBeenCalled();
    // The menu stays: nothing happened that would explain its going.
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('the arrow keys walk the menu in a circle, Pos1 and Ende jump, and Escape closes it with the focus back on its button', async () => {
    render();
    const more = screen.getByRole('button', { name: MENU });
    more.focus();
    await userEvent.keyboard('{ArrowDown}');
    const menu = screen.getByRole('menu');
    const [folders, docker, vms] = within(menu).getAllByRole('menuitem');
    expect(folders).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(docker).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(folders).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(vms).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(folders).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(vms).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(more).toHaveFocus();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('a press outside the menu closes it, and so does the focus leaving it', async () => {
    const view = render();
    await openMenu();
    await userEvent.click(view.container.querySelector<HTMLElement>('.ov-state')!);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await openMenu();
    await userEvent.tab();
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });

  it('while a run works there is no menu; the main button is the same element and stops the run', async () => {
    const view = render();
    const box = view.container.querySelector<HTMLElement>('.ov-status')!;
    const main = within(box).getByRole('button', { name: 'Jetzt sichern' });
    await openMenu();
    view.update({ live: running });
    expect(within(box).getByRole('button', { name: 'Abbrechen' })).toBe(main);
    expect(within(box).queryByRole('button', { name: MENU })).not.toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('a failure of one kind is asked again for that kind, not for everything', async () => {
    vi.mocked(startRun).mockRejectedValueOnce(new ApiFailure(409, 'nothing_to_back_up')).mockResolvedValueOnce({ runId: 'r2' });
    render();
    const { menu } = await openMenu();
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Nur VMs' }));
    const alert = await screen.findByRole('alert');
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    expect(startRun).toHaveBeenCalledTimes(2);
    expect(startRun).toHaveBeenLastCalledWith({ kind: 'area', area: 'vms' });
  });

  it('while the order is sent both buttons are locked', async () => {
    const answer = deferred<{ runId: string }>();
    vi.mocked(startRun).mockReturnValue(answer.promise);
    render();
    const { more, menu } = await openMenu();
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Nur Docker' }));
    expect(more).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Jetzt sichern' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(more);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    answer.resolve({ runId: 'r1' });
    await waitFor(() => expect(more).not.toHaveAttribute('aria-disabled', 'true'));
  });
});
