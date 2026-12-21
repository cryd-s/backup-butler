import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { startFakeGoogle, TEST_CLIENT } from '../../server/src/rclone/test-google.test-helper.ts';
import { testSftp } from '../../server/src/rclone/test-sftp.ts';
import { SFTP_BACKED_UP_WITH_LIMIT } from './log-lines.ts';

// Four tests, each with a server of its own (playwright.config.ts): part 1 runs everywhere, with two local targets;
// part 2 needs the SFTP server of the CI job `test` (ci/sftp) and is skipped where UB_TEST_SFTP_HOST is not set; part 3
// starts a sign-in at Microsoft with the real rclone, which listens on 127.0.0.1:53682 until the app ends it; part 4
// (Google Drive) runs everywhere and asks nothing of Google.

/** Both widths of the click-through: the wide layout, then the narrow one, then back. */
async function shots(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `shots/${name}-1280.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: `shots/${name}-390.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * „heute" or „morgen" for `due`, as the app names it at this moment. Asked at each check, never kept: the test runs for
 * minutes, and once midnight has passed the app rightly says „heute" where a word fixed before it would say „morgen".
 */
const dayWord = (due: Date) => (due.getDate() === new Date().getDate() ? 'heute' : 'morgen');

/** What part 4 started and must end again, whatever the test did: the stand-in for Google and the forwarder before it. */
const standIn: (() => Promise<void>)[] = [];
test.afterEach(async () => { for (const stop of standIn.splice(0)) await stop(); });

/** Every request to elsewhere and every console error, a violation of the Content-Security-Policy among them. */
function watch(page: Page, baseURL: string): { foreign: string[]; consoleErrors: string[] } {
  const foreign: string[] = [];
  page.on('request', (r) => { if (!r.url().startsWith(baseURL) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));
  return { foreign, consoleErrors };
}

/** In the open dialog „Ordner wählen": user, Medien, a new folder there with „Neuer Ordner", and that folder taken. */
async function takeNewFolder(page: Page, name: string): Promise<void> {
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: 'user', exact: true }).click();
  await picker.getByRole('button', { name: 'Medien', exact: true }).click();
  await picker.getByRole('button', { name: 'Neuer Ordner' }).click();
  await picker.getByLabel('Name des neuen Ordners').fill(name);
  await picker.getByRole('button', { name: 'Anlegen', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
}

/** Account, backup password, key and the first target „Lokale Platte" in Medien/unraid-backup, as in first-backup.spec.ts. */
async function setUp(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill('langes-passwort-1');
  await page.getByLabel('Passwort wiederholen').fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Konto anlegen' }).click();
  await page.getByRole('button', { name: 'Neu einrichten' }).click();
  await expect(page.getByText('Schritt 1 von 5')).toBeVisible();
  await page.getByLabel('Backup-Passwort', { exact: true }).fill('anderes-passwort-2');
  await page.getByLabel('Backup-Passwort wiederholen').fill('anderes-passwort-2');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 2 von 5')).toBeVisible();
  await page.getByLabel('Ich habe den Schlüssel gesichert.').check();
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await page.getByRole('button', { name: 'Ordner wählen' }).click();
  await takeNewFolder(page, 'unraid-backup');
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
}

/** The folders area of the overview. */
const foldersOf = (page: Page): Locator =>
  page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });

/**
 * „Ordner hinzufügen" with the folder „Dokumente" and all its subfolders; under „Sichern in" exactly the targets in
 * `targets` ticked (the others unticked). `shot` names the screenshots of the dialog, if any.
 */
async function addDocuments(page: Page, targets: { ticked: string[]; unticked: string[] }, shot?: string): Promise<void> {
  await foldersOf(page).getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  // „Sichern in" stands above the picker and holds for every folder ticked from then on: set it first.
  const saveIn = adding.getByRole('group', { name: 'Sichern in' });
  for (const name of targets.ticked) await saveIn.getByRole('checkbox', { name, exact: true }).check();
  for (const name of targets.unticked) await saveIn.getByRole('checkbox', { name, exact: true }).uncheck();
  await adding.getByRole('button', { name: 'Dokumente', exact: true }).click();
  // „Diesen Ordner nehmen" adds it at once, in the targets ticked; „Fertig" only closes.
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugef\u00fcgt' })).toBeVisible({ timeout: 30_000 });
  if (shot !== undefined) await shots(page, shot);
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0);
}

test('targets, part 1: a second local target with a rhythm of its own, one folder in both, its own numbers and back', async ({ page, baseURL }) => {
  // Two targets are set up and backed up to with the real backup program.
  test.setTimeout(240_000);
  const { foreign, consoleErrors } = watch(page, baseURL!);

  // 1. Account, backup password, key and the first target „Lokale Platte"; the overall schedule stays „Nur von Hand".
  await setUp(page);

  // 2. The settings: a second local target, „Zweite Platte", in a new folder beside the first.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await expect(adding.getByRole('radio', { name: 'Lokaler Ordner' })).toBeChecked();
  await adding.getByLabel('Name', { exact: true }).fill('Zweite Platte');
  await adding.getByRole('button', { name: 'Ordner wählen' }).click();
  await takeNewFolder(page, 'zweite-platte');
  await expect(adding.getByLabel('Ordner', { exact: true })).toHaveText(/[\\/]user[\\/]Medien[\\/]zweite-platte$/);
  await adding.getByRole('button', { name: 'Ziel anlegen' }).click();
  await expect(adding).toHaveCount(0, { timeout: 30_000 });
  const first = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Lokale Platte', exact: true }) });
  const second = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Zweite Platte', exact: true }) });
  await expect(second).toContainText('wie Gesamtzeitplan: nur von Hand');

  // 3. A rhythm of its own for „Zweite Platte": every 2 days, two hours from now, so no scheduled run comes during the
  // test. „Das erste Mal" is today, or tomorrow when the time lies past midnight (dayWord, asked at each check).
  const due = new Date(Date.now() + 2 * 3_600_000);
  const clock = `${pad(due.getHours())}:${pad(due.getMinutes())}`;
  // The window of the schedule: the first „ändern" of its block.
  await second.getByRole('button', { name: 'ändern' }).first().click();
  const when = page.getByRole('dialog', { name: 'Zweite Platte: Zeitplan' });
  await expect(when.getByRole('radio', { name: 'Wie der Gesamtzeitplan: nur von Hand' })).toBeChecked();
  // The window holds the target's own part and one for each kind (Ordner, Docker, VMs), each with an „Eigener“: the target's is the group „Für das ganze Ziel“.
  await when.getByRole('radiogroup', { name: 'Für das ganze Ziel', exact: true }).getByRole('radio', { name: 'Eigener', exact: true }).check();
  await when.getByRole('radio', { name: 'Alle paar Tage' }).check();
  await when.getByLabel('Anzahl der Tage').fill('2');
  await when.getByLabel('Uhrzeit', { exact: true }).fill(clock);
  await expect(when.getByText(`Das erste Mal: ${dayWord(due)} ${clock}.`, { exact: true })).toBeVisible();
  await shots(page, 'dialog-ziel-alle-paar-tage');
  await when.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(when).toHaveCount(0, { timeout: 30_000 });
  // The list asks the backup program for every target again; with the real one that takes a few seconds.
  await expect(second).toContainText(`Zeitplan: alle 2 Tage um ${clock}`, { timeout: 30_000 });
  await expect(first).toContainText('wie Gesamtzeitplan: nur von Hand');

  // 4. One folder in both targets, ticked under „Sichern in".
  await page.getByRole('link', { name: 'Übersicht' }).click();
  const folders = foldersOf(page);
  await addDocuments(page, { ticked: ['Lokale Platte', 'Zweite Platte'], unticked: [] }, 'dialog-ordner-sichern-in');
  // The row itself (the opened part below it names the folder too).
  const row = folders.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Dokumente', exact: true }) });
  await expect(row).toContainText('wartet auf das erste Backup');

  // 5. „Jetzt sichern": one run, a step per target.
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('heading', { name: 'Protokoll' })).toBeVisible();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs).toHaveCount(1);
  await expect(runs).toContainText('Von Hand \u00b7 alles');
  await expect(runs).toContainText('In Ordnung');
  await runs.getByRole('button', { expanded: false }).click();
  await expect(runs.getByText('Dokumente \u2192 Lokale Platte: Backup begonnen', { exact: true })).toBeVisible();
  await expect(runs.getByText(/^Dokumente \u2192 Lokale Platte: .+ neu gesichert, /)).toBeVisible();
  await expect(runs.getByText('Dokumente \u2192 Zweite Platte: Backup begonnen', { exact: true })).toBeVisible();
  await expect(runs.getByText(/^Dokumente \u2192 Zweite Platte: .+ neu gesichert, /)).toBeVisible();
  await shots(page, 'protokoll-zwei-ziele');

  // 6. „Wohin und wie lange": numbers of its own, larger than the targets' (7, 4, 12), so saving asks nothing.
  await page.getByRole('link', { name: 'Übersicht' }).click();
  await row.getByRole('button', { name: 'Dokumente', exact: true }).click();
  await folders.getByRole('button', { name: 'Wohin und wie lange' }).click();
  const where = page.getByRole('dialog', { name: 'Dokumente: wohin und wie lange' });
  await expect(where.getByRole('checkbox', { name: 'Lokale Platte' })).toBeChecked();
  await expect(where.getByRole('checkbox', { name: 'Zweite Platte' })).toBeChecked();
  await expect(where.getByRole('radio', { name: 'Wie das Ziel' })).toBeChecked();
  await where.getByRole('radio', { name: 'Eigene', exact: true }).check();
  await expect(where.getByLabel('Tägliche Stände')).toHaveValue('7');
  await where.getByLabel('Tägliche Stände').fill('14');
  await where.getByLabel('Wöchentliche Stände').fill('8');
  await where.getByLabel('Monatliche Stände').fill('24');
  await expect(where).toContainText('Gilt in allen Zielen von Dokumente.');
  await expect(where).toContainText(
    'Im Ziel \u201eZweite Platte\u201c, das alle 2 Tage sichert, heißt \u201e14 tägliche\u201c: die letzten 14 Backups, also etwa 28 Tage.',
  );
  await shots(page, 'dialog-wohin-eigene-zahlen');
  await where.getByRole('button', { name: 'Speichern', exact: true }).click();
  // Saving reloads the overview and the list of targets, which asks the real backup program again.
  await expect(where).toHaveCount(0, { timeout: 30_000 });
  await expect(folders).toContainText(
    'Aufbewahrung: eigene, 14 tägliche, 8 wöchentliche, 24 monatliche Stände, in allen Zielen',
    { timeout: 30_000 },
  );
  // The own numbers stand in the opened entry, not in its head.
  await expect(row.locator('.ov-retention')).toHaveText(
    'Aufbewahrung: eigene, 14 tägliche, 8 wöchentliche, 24 monatliche Stände, in allen Zielen',
    { timeout: 30_000 },
  );

  // 7. Back to „Wie das Ziel": the targets keep fewer states, so saving asks first, naming both targets.
  await folders.getByRole('button', { name: 'Wohin und wie lange' }).click();
  await expect(where.getByRole('radio', { name: 'Eigene', exact: true })).toBeChecked();
  await expect(where.getByLabel('Tägliche Stände')).toHaveValue('14');
  await where.getByRole('radio', { name: 'Wie das Ziel' }).check();
  await where.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(where.getByRole('alert')).toHaveText(
    'Beim nächsten Backup in Lokale Platte, Zweite Platte entfernt die App ältere Stände von Dokumente, die nach den ' +
      'neuen Zahlen nicht mehr bleiben. Das können viele auf einmal sein. Den Platz gibt das Aufräumen frei.',
  );
  await shots(page, 'dialog-wohin-rueckfrage');
  await where.getByRole('button', { name: 'Ja, speichern' }).click();
  await expect(where).toHaveCount(0, { timeout: 30_000 });
  await expect(folders).toContainText('Aufbewahrung: wie das Ziel', { timeout: 30_000 });
  await expect(row.locator('.ov-retention')).toHaveText('Aufbewahrung: wie das Ziel', { timeout: 30_000 });

  // 8. The plan below the groups names both targets with their rhythms; the next backup is the one of „Zweite Platte".
  await expect(folders.getByText(`Lokale Platte nur von Hand, Zweite Platte alle 2 Tage um ${clock}`)).toBeVisible();
  const next = page.locator('dt', { hasText: 'Nächstes Backup' }).locator('xpath=following-sibling::dd[1]');
  await expect(next).toHaveText(`${dayWord(due)} ${clock} \u00b7 Zweite Platte`);
  await shots(page, 'uebersicht-zwei-ziele');

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('targets, part 2: a target over SFTP with a key and an upload limit, a backup to it, a new limit, its public key', async ({ page, baseURL }) => {
  // Only in CI (job `test`), against the SFTP server from ci/sftp; nowhere else is there one. With CI=true and the
  // variables missing, testSftp() throws, so CI never skips this test without a word. Outside CI it is null as soon as
  // one of the three is missing, not only the host: the test is skipped then too.
  const server = testSftp();
  test.skip(!process.env.UB_TEST_SFTP_HOST, 'needs the SFTP server of the CI job test (UB_TEST_SFTP_HOST)');
  test.skip(server === null, 'needs UB_TEST_SFTP_HOST, UB_TEST_SFTP_PORT and UB_TEST_SFTP_PASSWORD');
  // test.skip has ended the test already; this only tells the compiler.
  if (server === null) return;
  // Setting up the target (a key placed, the backup made ready) and the backup go over SFTP with the real programs.
  test.setTimeout(300_000);
  const { host, port, password } = server;
  // A folder of its own on the server for each run, never the default „unraid-backup".
  const folder = `e2e-${randomUUID()}`;
  const { foreign, consoleErrors } = watch(page, baseURL!);

  // 1. Account, backup password, key and the first target „Lokale Platte".
  await setUp(page);

  // 2. The settings: a target „SFTP" with a key and at most 8 Mbit/s; „Verbindung testen" first.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await adding.getByRole('radio', { name: 'SFTP', exact: true }).check();
  await expect(adding.getByLabel('Name', { exact: true })).toHaveValue('SFTP');
  await adding.getByLabel('Adresse', { exact: true }).fill(host);
  await adding.getByLabel('Port', { exact: true }).fill(String(port));
  await adding.getByLabel('Benutzer', { exact: true }).fill('ubtest2');
  await adding.getByLabel('Passwort', { exact: true }).fill(password);
  await adding.getByRole('radio', { name: 'Mit Schlüssel (empfohlen)' }).check();
  await adding.getByLabel('Ordner', { exact: true }).fill(folder);
  await adding.getByLabel('Hochladen höchstens', { exact: true }).fill('8');
  await adding.getByRole('button', { name: 'Verbindung testen' }).click();
  // With the space or without it, as the server tells it.
  await expect(adding.getByRole('status')).toHaveText(/^Verbunden\. /, { timeout: 60_000 });
  await adding.getByRole('button', { name: 'Ziel anlegen' }).click();
  // The key works: no sentence about falling back to the password, no „Fertig"; the dialog closes by itself.
  await expect(adding).toHaveCount(0, { timeout: 120_000 });
  const sftp = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'SFTP', exact: true }) });
  await expect(sftp).toContainText('erreichbar', { timeout: 30_000 });
  await expect(sftp).not.toContainText('nicht erreichbar');
  await expect(sftp).toContainText('Hochladen höchstens 8 Mbit/s');

  // 3. A folder in the SFTP target only.
  await page.getByRole('link', { name: 'Übersicht' }).click();
  await addDocuments(page, { ticked: ['SFTP'], unticked: ['Lokale Platte'] });

  // 4. „Jetzt sichern": the steps of the pair name the limit.
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 120_000 });
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('heading', { name: 'Protokoll' })).toBeVisible();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs).toHaveCount(1);
  await expect(runs).toContainText('In Ordnung');
  await runs.getByRole('button', { expanded: false }).click();
  await expect(runs.getByText('Dokumente \u2192 SFTP: Backup begonnen (höchstens 8 Mbit/s)', { exact: true })).toBeVisible();
  // A regular expression sees the protected space formatMbit puts before „Mbit/s"; it lives in log-lines.ts, where
  // web/src/format.test.ts checks it against the line the page builds.
  await expect(runs.getByText(SFTP_BACKED_UP_WITH_LIMIT)).toBeVisible();

  // 5. The limit becomes 16 Mbit/s: no clean-up runs, so the dialog closes.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await sftp.locator('.st-line', { hasText: 'Hochladen höchstens' }).getByRole('button', { name: 'ändern' }).click();
  const limit = page.getByRole('dialog', { name: 'SFTP: Hochladen höchstens' });
  const field = limit.getByLabel('Hochladen höchstens, in Mbit/s');
  await expect(field).toHaveValue('8');
  await field.fill('16');
  await limit.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(limit).toHaveCount(0, { timeout: 30_000 });
  await expect(sftp).toContainText('Hochladen höchstens 16 Mbit/s', { timeout: 30_000 });

  // 6. The public key the app placed at the server: one line of the kind ssh-ed25519.
  await sftp.getByRole('button', { name: 'Öffentlichen Schlüssel anzeigen' }).click();
  const key = page.getByRole('dialog', { name: 'SFTP: öffentlicher Schlüssel' });
  await expect(key.getByText(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( \S+)?$/)).toBeVisible({ timeout: 30_000 });

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

/** rclone's fixed port for a sign-in at Microsoft. */
const RCLONE_AUTH_PORT = 53682;

/** Whether something takes a connection on 127.0.0.1:53682 now. A refusal and a reset both mean: nothing listens. */
function portTakesConnection(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: RCLONE_AUTH_PORT });
    socket.setTimeout(2_000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    // No answer at all on the own machine: count it as still there, the next try decides.
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Asks until the port takes no connection any more (rclone needs a moment to end), at most `timeoutMs`. */
async function portFreed(timeoutMs = 30_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (!(await portTakesConnection())) return true;
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * What part 3 leaves for its afterEach, outside the test's page: the session it logged in with, the sign-ins the page
 * began (as far as their answers were read) and whether it pressed „Bei Microsoft anmelden" at all.
 */
const oneDrive: { cookies: Awaited<ReturnType<BrowserContext['cookies']>>; signIns: string[]; started: boolean } = {
  cookies: [],
  signIns: [],
  started: false,
};

/**
 * Part 3 ends every rclone it caused, also when the test failed or ran out of time (then Playwright stops waiting for
 * the test's body; this hook still runs, before the browser is closed, and does not use the test's page). With its
 * own request context and the session of the test: each sign-in whose id was read is dropped; then one more sign-in is
 * started and dropped — the app ends every earlier sign-in before it starts one, so this also ends one whose answer
 * the test never read (no route of its own for that). Then it waits until nothing listens on 127.0.0.1:53682.
 */
test.afterEach(async ({ playwright, baseURL }) => {
  if (!oneDrive.started) return;
  const api = await playwright.request.newContext({
    baseURL: baseURL!,
    extraHTTPHeaders: { 'x-ub-request': '1' },
    storageState: { cookies: oneDrive.cookies, origins: [] },
  });
  try {
    for (const id of oneDrive.signIns) await api.delete(`/api/onedrive/signin/${encodeURIComponent(id)}`);
    const sweep = await api.post('/api/onedrive/signin', { data: {} });
    if (sweep.status() === 201) {
      const { signInId } = (await sweep.json()) as { signInId: string };
      await api.delete(`/api/onedrive/signin/${encodeURIComponent(signInId)}`);
    }
    expect(await portFreed(), 'rclone still listens on 127.0.0.1:53682').toBe(true);
  } finally {
    await api.dispose();
    oneDrive.cookies = [];
    oneDrive.signIns = [];
    oneDrive.started = false;
  }
});

test('targets, part 3: OneDrive: the sign-in hands out Microsoft\'s page and refuses a wrong address', async ({ page, baseURL }) => {
  // The set-up backs up nothing; the sign-in starts the real rclone, which needs no network to Microsoft for this.
  test.setTimeout(180_000);
  oneDrive.cookies = [];
  oneDrive.signIns = [];
  oneDrive.started = false;
  const { foreign, consoleErrors } = watch(page, baseURL!);
  page.on('response', (response) => {
    const request = response.request();
    if (request.method() !== 'POST' || new URL(response.url()).pathname !== '/api/onedrive/signin' || response.status() !== 201) return;
    response.json().then(
      (body: { signInId?: unknown }) => {
        if (typeof body.signInId === 'string') oneDrive.signIns.push(body.signInId);
      },
      () => undefined,
    );
  });

  // 1. Account, backup password, key and the first target „Lokale Platte". The session is kept for afterEach.
  await setUp(page);
  oneDrive.cookies = await page.context().cookies();

  // 2. The settings: „Ziel hinzufügen", OneDrive, with its two fields filled in beforehand.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await adding.getByRole('radio', { name: 'OneDrive', exact: true }).check();
  await expect(adding.getByLabel('Name', { exact: true })).toHaveValue('OneDrive');
  await expect(adding.getByLabel('Ordner in OneDrive', { exact: true })).toHaveValue('Unraid-Backup');

  // 3. „Bei Microsoft anmelden": the app starts rclone and hands out Microsoft's page as a link to a new tab.
  oneDrive.started = true;
  await adding.getByRole('button', { name: 'Bei Microsoft anmelden' }).click();
  const link = adding.getByRole('link', { name: 'Anmeldeseite öffnen' });
  await expect(link).toBeVisible({ timeout: 30_000 });
  expect(await link.getAttribute('href')).toMatch(/^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?/);
  await expect(link).toHaveAttribute('target', '_blank');
  expect((await link.getAttribute('rel'))?.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
  await expect(adding).not.toContainText('login.microsoftonline');
  expect(await portTakesConnection()).toBe(true);

  // 4. An address that is not the one of the page after the sign-in: its sentence at the field, nothing goes to rclone.
  const address = adding.getByLabel('Adresse der Seite, auf der du gelandet bist', { exact: true });
  await address.fill('https://example.org/');
  await adding.getByRole('button', { name: 'Anmeldung abschließen' }).click();
  const wrongAddress =
    'Das ist nicht die Adresse der Seite, auf der du nach der Anmeldung gelandet bist. Kopiere die ganze Adresse aus der ' +
    'Adresszeile des Tabs mit der Fehlerseite: Sie beginnt mit \u201ehttp://localhost:53682/?code=\u201c.';
  await expect(address).toHaveAccessibleDescription(wrongAddress);
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  // The sign-in goes on: the link is still there.
  await expect(link).toBeVisible();
  await shots(page, 'dialog-onedrive-anmelden');

  // 5. Closing the dialog ends the sign-in: the page drops it, the app ends rclone, the port is free again.
  await adding.getByRole('button', { name: 'Schließen', exact: true }).click();
  await expect(adding).toHaveCount(0);
  expect(await portFreed()).toBe(true);

  expect(foreign).toEqual([]);
  // The only one: the browser's own note on the refusal of the wrong address.
  const wrongAddressAnswer = new RegExp(
    `^Failed to load resource: the server responded with a status of 400 \\(Bad Request\\) \\[${baseURL!.replace(/[.]/g, '\\.')}`
      + '/api/onedrive/signin/[^/]+/finish\\]$',
  );
  expect(consoleErrors.filter((line) => !wrongAddressAnswer.test(line))).toEqual([]);
  expect(consoleErrors.filter((line) => wrongAddressAnswer.test(line))).toHaveLength(1);
});

test('targets, part 4: Google Drive: the steps and the form ask for the Google client first, it refuses a client id of the wrong form, the file from Google fills the access and saves it', async ({ page, baseURL }) => {
  // The app checks the form of a client before it asks Google: that part reaches nothing. The last part saves a client
  // from the file of Google against a stand-in for Google that runs in this process (see playwright.config.ts: the
  // server reaches Google through a proxy on port 8477, which this test forwards to the stand-in).
  test.setTimeout(120_000);
  const google = await startFakeGoogle();
  standIn.push(() => google.close());
  const proxyUrl = new URL(google.network.httpsProxy);
  const sockets = new Set<net.Socket>();
  const forward = net.createServer((client) => {
    const upstream = net.connect(Number(proxyUrl.port), '127.0.0.1');
    for (const socket of [client, upstream]) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); }
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  standIn.push(() => new Promise<void>((resolve) => { forward.close(() => resolve()); for (const socket of sockets) socket.destroy(); }));
  await new Promise<void>((resolve, reject) => { forward.once('error', reject); forward.listen(8477, '127.0.0.1', resolve); });
  const { foreign, consoleErrors } = watch(page, baseURL!);
  const clientSaves: number[] = [];
  page.on('response', (response) => {
    if (response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/google-client') clientSaves.push(response.status());
  });

  // 1. Account, backup password, key and the first target „Lokale Platte".
  await setUp(page);

  // 2. The settings: the band „Ziele" has no button of its own for Google (20.12.2026); „Ziel hinzufügen", Google Drive.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Google Drive verbinden' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Google-Zugang ändern' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await adding.getByRole('radio', { name: 'Google Drive', exact: true }).check();

  // 3. Without a Google client the form asks for it first, and shows nothing of a target yet.
  await expect(adding.getByText('Für Google Drive braucht die App zuerst einen eigenen Zugang bei Google. Geh die vier Schritte hier durch. Hast du die Datei von Google schon, wähle gleich Schritt 4.')).toBeVisible();
  await expect(adding.getByLabel('Name', { exact: true })).toHaveCount(0);
  await expect(adding.getByRole('button', { name: 'Bei Google anmelden' })).toHaveCount(0);
  // The four steps stand there as a track of four stations, the last one the file; the two fields stay shut behind „von Hand“.
  await expect(adding.getByRole('list', { name: 'Die vier Schritte' }).getByRole('button')).toHaveCount(4);
  await adding.getByRole('button', { name: '4. Datei wählen', exact: true }).click();
  await expect(adding.getByRole('heading', { name: 'Die Datei von Google hier wählen' })).toBeVisible();
  await expect(adding.getByLabel('Datei von Google wählen')).toHaveCount(1);
  await expect(adding.getByLabel('Clientschlüssel', { exact: true })).toHaveCount(0);
  await adding.getByRole('button', { name: 'Stattdessen die zwei Werte von Hand eintragen' }).click();
  const secret = adding.getByLabel('Clientschlüssel', { exact: true });
  await expect(secret).toHaveAttribute('type', 'password');

  // 4. A client id of the wrong form: its sentence at its field; what was typed stays.
  const clientId = adding.getByLabel('Client-ID', { exact: true });
  await clientId.fill('abc');
  await secret.fill('x');
  await adding.getByRole('button', { name: 'Speichern', exact: true }).click();
  const clientIdError =
    'Die Client-ID sieht so aus: Ziffern, ein Bindestrich, Buchstaben und Ziffern, dann .apps.googleusercontent.com. ' +
    'Kopiere sie ganz aus der Google Cloud Console.';
  await expect(adding.getByText(clientIdError)).toBeVisible();
  await expect(clientId).toHaveAttribute('aria-invalid', 'true');
  await expect(clientId).toHaveAccessibleDescription(`${clientIdError} Endet mit .apps.googleusercontent.com.`);
  await expect(clientId).toBeFocused();
  await expect(clientId).toHaveValue('abc');
  await expect(adding.getByText('Der Clientschlüssel hat 10 bis 100 Zeichen ohne Leerzeichen.', { exact: false })).toHaveCount(0);
  expect(clientSaves).toEqual([400]);
  await shots(page, 'dialog-google-zugang');

  // 5. Closing the dialog stores nothing: the page of the access names no client.
  await adding.getByRole('button', { name: 'Schließen', exact: true }).click();
  await expect(adding).toHaveCount(0);

  // 6. The file from Google: it fills the access, nothing is typed; „Speichern“ asks the stand-in for Google, which
  // knows this client; the next step is named, and the client secret stands nowhere in the page.
  // The way to the access is a page of its own: without a target in Google Drive no card links to it yet, so by its
  // address; then station 4 of its track.
  await page.goto('/einstellungen/google');
  const access = page.getByRole('region', { name: 'Google-Zugang' });
  await expect(access.getByRole('list', { name: 'Die vier Schritte' }).getByRole('button')).toHaveCount(4);
  await expect(access.getByText('Eingetragen:', { exact: false })).toHaveCount(0);
  await access.getByRole('button', { name: '4. Datei wählen', exact: true }).click();
  await expect(access.getByRole('heading', { name: 'Die Datei von Google hier wählen' })).toBeVisible();
  await access.getByLabel('Datei von Google wählen').setInputFiles({
    name: 'client_secret_123456789012.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ installed: { client_id: TEST_CLIENT.clientId, client_secret: TEST_CLIENT.clientSecret } })),
  });
  await expect(access.getByText(`Gelesen: ${TEST_CLIENT.clientId}. Der Clientschlüssel ist dabei.`)).toBeVisible();
  await expect(access.getByLabel('Clientschlüssel', { exact: true })).toHaveCount(0);
  await access.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(access.getByText('Gespeichert. Google kennt den Client, und er kann die Anmeldung mit Code.')).toBeVisible({ timeout: 30_000 });
  await expect(access.getByText('Jetzt kannst du dein Google Drive als Ziel anlegen:', { exact: false })).toBeVisible();
  await expect(access.getByText(`Eingetragen: ${TEST_CLIENT.clientId}`)).toBeVisible();
  expect(clientSaves).toEqual([400, 200]);
  // Only the stand-in was asked, at the addresses of Google's sign-in; no secret in the page, its text or its storage.
  expect(google.requests.every((request) => request === 'CONNECT oauth2.googleapis.com:443' || request.startsWith('POST oauth2.googleapis.com/'))).toBe(true);
  expect(google.requests.some((request) => request.startsWith('POST oauth2.googleapis.com/device/code'))).toBe(true);
  expect(await page.content()).not.toContain(TEST_CLIENT.clientSecret);
  expect(await page.locator('body').innerText()).not.toContain(TEST_CLIENT.clientSecret);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('GOCSPX');

  // No request to Google or anywhere else from the page; the one console error is the browser's note on the refusal.
  expect(foreign).toEqual([]);
  const wrongFormAnswer = new RegExp(
    `^Failed to load resource: the server responded with a status of 400 \\(Bad Request\\) \\[${baseURL!.replace(/[.]/g, '\\.')}`
      + '/api/google-client\\]$',
  );
  expect(consoleErrors.filter((line) => !wrongFormAnswer.test(line))).toEqual([]);
  expect(consoleErrors.filter((line) => wrongFormAnswer.test(line))).toHaveLength(1);
});
