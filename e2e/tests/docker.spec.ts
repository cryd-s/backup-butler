import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { openContainerFiles } from './restore-open.ts';

// Docker in the demo mode, from the first look to the way back: the five example containers, Nextcloud switched on, a
// backup with the stand-in for Docker (stop, back up, start), the log, „Wiederherstellen" with the stop box. The demo
// folder lies in the folder of this spec's server (playwright.config.ts); the test reads and changes it directly.

/** The area Docker of the overview: a section with its heading (the button „Docker 0 von 4 gesichert“ in an h2). */
const dockerArea = (page: Page): Locator => page.locator('section', { has: page.getByRole('heading', { name: 'Docker' }) });

/** Opens the entry `name` of `area` unless it is open: its switch, its paths and its buttons stand in the opened part. */
async function openEntry(area: Locator, name: string): Promise<void> {
  const button = area.getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

/** Opens the entry of the container `name`, switches it on and sees the switch on. */
async function switchOn(area: Locator, name: string): Promise<void> {
  await openEntry(area, name);
  await area.getByRole('switch', { name: `${name} sichern` }).click();
  await expect(area.getByRole('switch', { name: `${name} sichern` })).toHaveAttribute('aria-checked', 'true');
}

test('docker: switch on, back up, restore with stop', async ({ page, baseURL }) => {
  test.setTimeout(300_000);
  const context = page.context();
  const foreign: string[] = [];
  context.on('request', (r) => { if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  const consoleErrors: string[] = [];
  context.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, 'docker');
  const nextcloud = path.join(demoDir, 'mnt', 'user', 'appdata', 'Nextcloud');

  // 1. Account, backup password, key; the target „Lokale Platte" in <demo>/mnt/ziel.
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
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: 'ziel', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });

  // 2. The area Docker: the sentence of the first look, five entries, „diese App" without a switch. The switch of an
  // entry stands in its opened part: each is opened, looked at and closed again.
  const area = dockerArea(page);
  await expect(area.getByRole('list', { name: 'Docker' })).toBeVisible();
  await expect(page.getByText('Die App kann jetzt auch Docker-Container sichern. Unter „Docker“ stehen alle Container deines Servers, ausgeschaltet. Schalte ein, was gesichert werden soll.')).toBeVisible();
  const entries = area.getByRole('list', { name: 'Docker' }).getByRole('listitem');
  for (const name of ['MariaDB', 'Nextcloud', 'Paperless', 'Vaultwarden']) {
    await openEntry(area, name);
    await expect(entries.filter({ hasText: name }).first().getByRole('switch', { name: `${name} sichern` })).toHaveAttribute('aria-checked', 'false');
    await area.getByRole('button', { name, exact: true }).click();
    await expect(area.getByRole('button', { name, exact: true })).toHaveAttribute('aria-expanded', 'false');
  }
  const own = entries.filter({ hasText: 'unraid-backup' });
  await expect(own).toContainText('diese App');
  await expect(own).toContainText('Wird nie angehalten.');
  await expect(own.getByRole('switch')).toHaveCount(0);
  // Its only button is the sign of its note; nothing opens it.
  await expect(own.locator('button[aria-expanded]')).toHaveCount(0);
  await expect(area.getByText('0 von 4 gesichert')).toBeVisible();

  // 3. Nextcloud on (the entry stays open when it gets its row): its demo path is ticked beforehand.
  await switchOn(area, 'Nextcloud');
  await expect(area.getByRole('button', { name: 'Nextcloud', exact: true })).toHaveAttribute('aria-expanded', 'true');
  const shownPath = new RegExp(`${nextcloud.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const pathBox = area.getByRole('checkbox', { name: shownPath });
  await expect(pathBox).toBeChecked();
  await expect(area.getByText('Wartezeit beim Anhalten')).toBeVisible();

  // 4. The only target is ticked for it already (with one target the dialog names it without a box).
  await area.getByRole('button', { name: 'Wohin und wie lange' }).click();
  const where = page.getByRole('dialog', { name: 'Nextcloud: wohin und wie lange' });
  await expect(where.getByText('Lokale Platte', { exact: true })).toBeVisible();
  await where.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(where).toHaveCount(0);

  // 5. „Jetzt sichern": the live view names the stop and the start; the log the same.
  await area.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByText('Nextcloud wird angehalten …')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Nextcloud wird gestartet …')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 90_000 });
  // Etappe 17: the row of the container names its target without opening, with the shape of its state: backed up.
  const nextcloudTargets = entries.filter({ has: page.getByRole('button', { name: 'Nextcloud', exact: true }) }).locator('.it-targets');
  await expect(nextcloudTargets).toContainText('Lokale Platte');
  await expect(nextcloudTargets.locator('.si')).toHaveAttribute('data-kind', 'ok', { timeout: 30_000 });
  await page.getByRole('link', { name: 'Protokoll' }).click();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs).toHaveCount(1, { timeout: 30_000 });
  await expect(runs.first()).toContainText('In Ordnung', { timeout: 60_000 });
  await runs.first().getByRole('button', { expanded: false }).click();
  await expect(runs.first().getByText(/Nextcloud angehalten \(\d+ s\)\./)).toBeVisible();
  // Etappe 16: the start names the seconds it took, and the log says how long the container stood in all.
  await expect(runs.first().getByText(/Nextcloud wieder gestartet( \(\d+ s\))?\./)).toBeVisible();
  await expect(runs.first().getByText(/Nextcloud stand .+\./)).toBeVisible();

  // 6. „Wiederherstellen": only a container is backed up, so the tab „Docker“ is shown; „Dateien …“ of Nextcloud leads
  // to its state, the path and the description with the template.
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  await expect(page.getByRole('heading', { name: 'Wiederherstellen' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Docker', exact: true })).toHaveAttribute('aria-selected', 'true');
  await openContainerFiles(page, 'Nextcloud');
  await expect(page.getByLabel('Was', { exact: true }).locator('option:checked')).toHaveText('Nextcloud');
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 30_000 });
  const roots = page.locator('main');
  await expect(roots.getByText('Beschreibung und Vorlage', { exact: true })).toBeVisible({ timeout: 30_000 });
  const rootButton = roots.getByRole('button', { name: shownPath });
  await expect(rootButton).toBeVisible();

  // 7. The path opened, a file ticked, „An den alten Platz …": the stop box is ticked.
  // The file is gone on disk first, so the way back has something to bring.
  const lost = path.join(nextcloud, 'beispiel-1.txt');
  fs.rmSync(lost);
  await rootButton.click();
  await page.getByRole('checkbox', { name: 'beispiel-1.txt', exact: true }).check({ timeout: 30_000 });
  const bar = page.getByRole('group', { name: '1 ausgewählt' });
  await bar.getByRole('button', { name: 'An den alten Platz …' }).click();
  const original = page.getByRole('dialog', { name: 'Zurück an den alten Platz' });
  const stopBox = original.getByRole('checkbox', { name: 'Nextcloud dafür kurz anhalten (empfohlen)' });
  await expect(stopBox).toBeChecked({ timeout: 60_000 });
  await expect(original.getByText('Die App hält Nextcloud an, holt die Dateien zurück und startet ihn wieder.')).toBeVisible();

  // 8. Confirmed: the way back runs with the stop; the log of it names the stop and the start.
  await original.getByRole('button', { name: 'Zurückholen', exact: true }).click();
  // The dialog closes when the server has answered, and before that the server reads the state with restic several
  // times: measured 6.5 s on a loaded Windows machine, more than Playwright's default of 5 s.
  await expect(original).toHaveCount(0, { timeout: 30_000 });
  // (The live line „wird angehalten …" belongs to the box of the running backup on the overview, not to this page.)
  await expect(page.getByText(/^Fertig: 1 Datei nach .* zurückgeholt/)).toBeVisible({ timeout: 90_000 });
  expect(fs.readFileSync(lost, 'utf8')).toBe('Erste Beispieldatei von Nextcloud.\n');
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const restoreRun = page.getByRole('table', { name: 'Protokoll' }).locator('tbody').filter({ hasText: 'Wiederherstellen' });
  await expect(restoreRun).toHaveCount(1, { timeout: 30_000 });
  await expect(restoreRun).toContainText('In Ordnung', { timeout: 60_000 });
  await restoreRun.getByRole('button', { expanded: false }).click();
  await expect(restoreRun.getByText(/Nextcloud angehalten \(\d+ s\)\./)).toBeVisible();
  await expect(restoreRun.getByText(/Nextcloud wieder gestartet( \(\d+ s\))?\./)).toBeVisible();

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

// The tests below each have a server of their own (playwright.config.ts: docker-needs, docker-whole, docker-leave-out), so each one makes
// its own account and its own target, and none depends on what another left behind.

/** Account, backup password, key and the target „Lokale Platte“ in <demo>/mnt/ziel, as at the top of the test above. */
async function signInWithTarget(page: Page): Promise<void> {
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
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: 'ziel', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
}

/** Collects what must stay empty: requests to other hosts, errors of the console and of the page. */
function watch(page: Page, baseURL: string): { foreign: string[]; consoleErrors: string[] } {
  const foreign: string[] = [];
  const consoleErrors: string[] = [];
  page.context().on('request', (r) => { if (!r.url().startsWith(baseURL) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  page.context().on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));
  return { foreign, consoleErrors };
}

test('docker: needs and suggestions', async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const seen = watch(page, baseURL!);
  const answers: string[] = [];
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 400) answers.push(`${r.status()} ${r.request().method()} ${r.url()}`); });
  // The body of every answer of the API (M10 of the whole-branch review); the live stream never ends and is left out.
  const reads: Promise<void>[] = [];
  const bodies: { url: string; body: string }[] = [];
  const unread: string[] = [];
  page.on('response', (r) => {
    const url = r.url();
    if (!url.includes('/api/') || url.includes('/api/events')) return;
    reads.push(r.text().then((body) => { bodies.push({ url, body }); }, (err: unknown) => { unread.push(`${url}: ${String(err)}`); }));
  });

  await signInWithTarget(page);
  const area = dockerArea(page);
  await expect(area.getByRole('list', { name: 'Docker' })).toBeVisible();

  // Nextcloud and Paperless on: now one side of each pair has an entry, so the app offers its suggestions.
  await switchOn(area, 'Nextcloud');
  await switchOn(area, 'Paperless');

  const hint = page.getByText('2 Vorschläge für Abhängigkeiten unter Docker.');
  await expect(hint).toBeVisible({ timeout: 30_000 });
  await hint.locator('..').getByRole('button', { name: 'Ansehen' }).click();
  const suggestions = page.getByRole('dialog', { name: 'Vorschläge für Abhängigkeiten' });
  const nextcloudLine = suggestions.getByRole('listitem').filter({ hasText: 'Nextcloud braucht wohl MariaDB: eine Einstellung nennt MariaDB (Variable MYSQL_HOST).' });
  await expect(nextcloudLine).toHaveCount(1);
  const paperlessLine = suggestions.getByRole('listitem').filter({ hasText: 'Paperless braucht wohl' });
  await expect(paperlessLine).toHaveCount(1);

  // Accept the one, refuse the other; the notice goes with the last of them.
  await nextcloudLine.getByRole('button', { name: 'Übernehmen' }).click();
  await expect(nextcloudLine).toHaveCount(0);
  await paperlessLine.getByRole('button', { name: 'Stimmt nicht' }).click();
  await expect(suggestions.getByText('Es gibt keine offenen Vorschläge.')).toBeVisible();
  await suggestions.getByRole('button', { name: 'Schließen' }).first().click();
  await expect(suggestions).toHaveCount(0);
  await expect(hint).toHaveCount(0);

  // Nextcloud's entry (still open): it needs MariaDB, which is off, and the app says so.
  await openEntry(area, 'Nextcloud');
  const nextcloudEntry = area.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Nextcloud', exact: true }) });
  const needs = nextcloudEntry.locator('.dk-needs');
  await expect(needs).toContainText('Braucht: MariaDB (aus, wird nicht gesichert)');
  await needs.getByRole('button', { name: 'ändern' }).click();
  const dialog = page.getByRole('dialog', { name: 'Was braucht Nextcloud?' });
  await expect(dialog.getByRole('checkbox', { name: 'MariaDB' })).toBeChecked();
  await dialog.getByRole('checkbox', { name: 'MariaDB' }).uncheck();
  await dialog.getByRole('checkbox', { name: 'Paperless' }).check();
  await dialog.getByRole('button', { name: 'Speichern' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(needs).toContainText('Braucht: Paperless');
  await expect(needs).not.toContainText('MariaDB');

  // The invented value of the demo's description never reaches the page, nor any answer of the API.
  expect(await page.content()).not.toContain('ub-demo-geheim-1');
  expect(await page.locator('body').innerText()).not.toContain('ub-demo-geheim-1');
  await Promise.all(reads);
  expect(unread).toEqual([]);
  const read = bodies.map((one) => new URL(one.url).pathname);
  expect(read).toContain('/api/docker/suggestions');
  expect(read).toContain('/api/overview');
  expect(bodies.filter((one) => one.body.includes('ub-demo-geheim-1')).map((one) => one.url)).toEqual([]);
  expect(answers, testInfo.title).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});

test('docker: whole container back', async ({ page, baseURL }, testInfo) => {
  test.setTimeout(300_000);
  const seen = watch(page, baseURL!);
  const answers: string[] = [];
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 400) answers.push(`${r.status()} ${r.request().method()} ${r.url()}`); });
  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, testInfo.project.name);
  const nextcloud = path.join(demoDir, 'mnt', 'user', 'appdata', 'Nextcloud');
  const template = path.join(demoDir, 'templates-user', 'my-Nextcloud.xml');

  await signInWithTarget(page);
  const area = dockerArea(page);
  await switchOn(area, 'Nextcloud');
  await area.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 90_000 });

  // The demo writes the template at each start; gone now, the dialog must say it is missing.
  fs.rmSync(template, { force: true });
  // A file the state does not hold (M10): after the whole restore it lies only in the folder laid aside.
  const marker = 'nach-dem-backup.txt';
  fs.writeFileSync(path.join(nextcloud, marker), 'Nach dem Backup geschrieben.\n');

  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  await openContainerFiles(page, 'Nextcloud');
  await expect(page.getByLabel('Was', { exact: true }).locator('option:checked')).toHaveText('Nextcloud');
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Ganzen Container zurückspielen …' }).click();
  const dialog = page.getByRole('dialog', { name: 'Nextcloud ganz zurückspielen' });
  const shownPath = nextcloud.replace(/\\/g, '/');
  await expect(dialog.getByText(/^Die App hält Nextcloud an, legt diese Ordner zur Seite und spielt den Stand vom .* frisch zurück:$/)).toBeVisible({ timeout: 30_000 });
  const line = dialog.getByRole('listitem').filter({ hasText: / wird zu .*alt-/ });
  await expect(line).toHaveCount(1);
  expect((await line.innerText()).replace(/\\/g, '/')).toContain(shownPath);
  await expect(dialog.getByText('Gelöscht wird nichts.')).toBeVisible();
  await expect(dialog.getByText('Danach startet sie Nextcloud wieder.')).toBeVisible();
  await expect(dialog.getByText('Die Unraid-Vorlage von Nextcloud fehlt heute; die App legt sie aus dem Stand wieder an.')).toBeVisible();

  // Locked until the name is typed exactly.
  const submit = dialog.getByRole('button', { name: 'Ganzen Container zurückspielen', exact: true });
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await dialog.getByLabel('Name des Containers').fill('nextcloud');
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await dialog.getByLabel('Name des Containers').fill('Nextcloud');
  await expect(submit).not.toHaveAttribute('aria-disabled', 'true');
  await submit.click();
  await expect(dialog.getByText('Läuft. Den Fortgang siehst du oben und im Protokoll.')).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Schließen' }).first().click();
  await expect(dialog).toHaveCount(0);

  // The page follows the run; its box ends with the sentence of whole_restore_done (I1).
  const box = page.locator('.rs-progress');
  await expect(box.getByText('Nextcloud ganz zurückgespielt.')).toBeVisible({ timeout: 90_000 });
  await expect(box.getByText(/nicht geklappt/)).toHaveCount(0);
  // The folder is the state's again: the marker is gone from it and lies in the one folder laid aside beside it.
  expect(fs.existsSync(path.join(nextcloud, marker))).toBe(false);
  expect(fs.readFileSync(path.join(nextcloud, 'beispiel-1.txt'), 'utf8')).toBe('Erste Beispieldatei von Nextcloud.\n');
  const laidAside = fs.readdirSync(path.dirname(nextcloud)).filter((name) => name.startsWith('Nextcloud.alt-'));
  expect(laidAside).toHaveLength(1);
  expect(fs.readFileSync(path.join(path.dirname(nextcloud), laidAside[0]!, marker), 'utf8')).toBe('Nach dem Backup geschrieben.\n');

  // The run ends: its log names it, and the template is back.
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const restoreRun = page.getByRole('table', { name: 'Protokoll' }).locator('tbody').filter({ hasText: 'Wiederherstellen' });
  await expect(restoreRun).toHaveCount(1, { timeout: 30_000 });
  await expect(restoreRun).toContainText('In Ordnung', { timeout: 90_000 });
  await restoreRun.getByRole('button', { expanded: false }).click();
  await expect(restoreRun.getByText('Nextcloud ganz zurückgespielt.')).toBeVisible();
  expect(fs.existsSync(template)).toBe(true);

  // The folder laid aside shows in Nextcloud's opened entry; deleting it needs the name.
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  const docker = dockerArea(page);
  await openEntry(docker, 'Nextcloud');
  const aside = docker.locator('.dk-aside').filter({ hasText: 'Zur Seite gelegt beim Zurückspielen am' });
  await expect(aside).toHaveCount(1, { timeout: 30_000 });
  await aside.getByRole('button', { name: 'Löschen' }).click();
  const del = page.getByRole('dialog', { name: 'Löschen' });
  const delButton = del.getByRole('button', { name: 'Löschen', exact: true });
  await expect(delButton).toHaveAttribute('aria-disabled', 'true');
  await del.getByLabel('Name des Containers').fill('Nextcloud');
  await expect(delButton).not.toHaveAttribute('aria-disabled', 'true');
  await delButton.click();
  await expect(aside).toHaveCount(0, { timeout: 30_000 });
  await expect(del).toHaveCount(0);

  expect(answers, testInfo.title).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});

test('docker: leave out a folder', async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const seen = watch(page, baseURL!);
  const answers: string[] = [];
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 400) answers.push(`${r.status()} ${r.request().method()} ${r.url()}`); });
  // A folder with a file and a folder in it, below the path the demo's Nextcloud mounts (the demo makes none).
  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, testInfo.project.name);
  const nextcloud = path.join(demoDir, 'mnt', 'user', 'appdata', 'Nextcloud');
  fs.mkdirSync(path.join(nextcloud, 'Cache', 'Metadata'), { recursive: true });
  fs.writeFileSync(path.join(nextcloud, 'Cache', 'beispiel.txt'), 'Wegwerf-Datei.\n');

  await signInWithTarget(page);
  const area = dockerArea(page);
  await switchOn(area, 'Nextcloud');
  // The switch shows „on“ at once; the entry itself, with the id the sizes are asked by, comes with the answer a moment
  // later, and „Jetzt sichern“ appears with it. A dialog opened before that asks for the sizes of a container the app
  // does not know yet: a 404 by design („no backup yet“), which would count as a failed answer at the end of this test.
  await expect(area.getByRole('button', { name: 'Jetzt sichern' })).toBeVisible();
  await expect(area.getByText('Ausgelassen:')).toHaveCount(0);

  // „Ordner auslassen …“ at the path: the dialog lists the folders of it, the root cannot be chosen.
  await area.getByRole('button', { name: 'Ordner auslassen …' }).click();
  const leave = page.getByRole('dialog', { name: 'Ordner auslassen' });
  await expect(leave.getByText('Kein Ordner wird ausgelassen.')).toBeVisible();
  await expect(leave.getByRole('button', { name: 'Diesen Ordner auslassen' })).toBeDisabled();
  await leave.getByRole('checkbox', { name: 'Cache auswählen' }).check();
  await expect(leave.getByText('1 Ordner wird ausgelassen.')).toBeVisible();
  await leave.getByRole('button', { name: 'Übernehmen' }).click();
  await expect(leave).toHaveCount(0);

  // It stands under „Ausgelassen:“ by its path behind the container's path, and after a reload still.
  await expect(area.getByText('Ausgelassen:')).toBeVisible();
  await expect(area.getByRole('button', { name: 'Cache wieder sichern' })).toBeVisible();
  await page.reload();
  await openEntry(area, 'Nextcloud');
  await expect(area.getByText('Ausgelassen:')).toBeVisible();
  await expect(area.getByRole('button', { name: 'Cache wieder sichern' })).toBeVisible();

  // The dialog starts with it chosen, and nothing changes when it is cancelled.
  await area.getByRole('button', { name: 'Ordner auslassen …' }).click();
  await expect(leave.getByText('1 Ordner wird ausgelassen.')).toBeVisible();
  await leave.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(leave).toHaveCount(0);

  // Put back: the line goes, and after a reload it stays gone.
  await area.getByRole('button', { name: 'Cache wieder sichern' }).click();
  await expect(area.getByText('Ausgelassen:')).toHaveCount(0);
  await page.reload();
  await openEntry(area, 'Nextcloud');
  await expect(area.getByRole('checkbox', { name: new RegExp(`${nextcloud.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) })).toBeChecked();
  await expect(area.getByText('Ausgelassen:')).toHaveCount(0);

  expect(answers, testInfo.title).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});

// 21.12.2026: several containers in one go from the tab „Docker“ of „Wiederherstellen“: first „Nur Docker“ (only the
// Unraid template comes back where it is missing; no data is touched), then „Docker mit appdata“ (each container like a
// single whole restore, one run after another, always with the safety copy). And the note „Kein Pfad angehakt“ of the
// overview, which the owner can answer. With UB_SHOTS=1 it takes the pictures of the new parts.
test('docker: several containers back, and the note answered', async ({ page, baseURL }, testInfo) => {
  test.setTimeout(480_000);
  const seen = watch(page, baseURL!);
  const answers: string[] = [];
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 400) answers.push(`${r.status()} ${r.request().method()} ${r.url()}`); });
  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, testInfo.project.name);
  const appdata = path.join(demoDir, 'mnt', 'user', 'appdata');
  const template = path.join(demoDir, 'templates-user', 'my-Nextcloud.xml');
  const shoot = async (name: string): Promise<void> => {
    if (process.env.UB_SHOTS === '1') await page.screenshot({ path: `shots/${name}-1280.png`, animations: 'disabled' });
  };

  await signInWithTarget(page);
  const area = dockerArea(page);
  await switchOn(area, 'Nextcloud');
  await switchOn(area, 'MariaDB');
  // Each opened entry has a „Jetzt sichern“ of its own (it comes with the entry's answer, a moment after the switch), and
  // „Alles gesichert“ stands there after the first of the two already: so each row is seen with its target backed up.
  const entries = area.getByRole('list', { name: 'Docker' }).getByRole('listitem');
  for (const name of ['Nextcloud', 'MariaDB']) {
    const entry = entries.filter({ has: page.getByRole('button', { name, exact: true }) });
    await entry.getByRole('button', { name: 'Jetzt sichern' }).click();
    await expect(entry.locator('.it-targets .si')).toHaveAttribute('data-kind', 'ok', { timeout: 120_000 });
  }
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 120_000 });

  // The template of Nextcloud is gone (the demo has none for MariaDB), and each folder holds a file its state does not.
  fs.rmSync(template, { force: true });
  const marker = 'nach-dem-backup.txt';
  for (const name of ['Nextcloud', 'MariaDB']) fs.writeFileSync(path.join(appdata, name, marker), 'Nach dem Backup geschrieben.\n');

  // 1. „Wiederherstellen“ opens on „Docker“ (only containers are backed up) with the list of the containers.
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  await expect(page.getByRole('tab', { name: 'Docker', exact: true })).toHaveAttribute('aria-selected', 'true');
  const list = page.getByRole('tabpanel', { name: 'Docker' });
  await expect(list.getByRole('checkbox', { name: 'Nextcloud', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(list.getByRole('checkbox', { name: 'MariaDB', exact: true })).toBeVisible();
  const send = list.getByRole('button', { name: 'Ausgewählte zurückspielen …' });
  await expect(send).toHaveAttribute('aria-disabled', 'true');
  await list.getByRole('checkbox', { name: 'Alle auswählen' }).check();
  await expect(list.getByText('2 ausgewählt')).toBeVisible();
  await shoot('wiederherstellen-docker-liste');

  // 2. „Nur Docker“: nothing is chosen for the owner; each container is read, no box to tick, two runs.
  await send.click();
  const dialog = page.getByRole('dialog', { name: '2 Container zurückspielen' });
  await expect(dialog.getByRole('button', { name: 'Weiter' })).toHaveAttribute('aria-disabled', 'true');
  await shoot('dialog-mehrere-container-frage');
  await dialog.getByRole('radio', { name: 'Nur Docker' }).check();
  await dialog.getByRole('button', { name: 'Weiter' }).click();
  const fetch = dialog.getByRole('button', { name: '2 Vorlagen zurückholen' });
  await expect(fetch).toBeVisible({ timeout: 60_000 });
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByText('Die Vorlage aus diesem Stand kommt zurück, wenn sie fehlt.')).toHaveCount(2);
  await shoot('dialog-mehrere-container-nur-docker');
  await fetch.click();
  await expect(dialog.getByText(/^2 Läufe sind eingereiht\./)).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Schließen' }).last().click();
  await expect(dialog).toHaveCount(0);
  await expect(list.getByRole('checkbox', { name: 'Nextcloud', exact: true })).not.toBeChecked();

  // Both runs in the log: the template of Nextcloud is back, the state of MariaDB holds none, and no data changed.
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody').filter({ hasText: 'Wiederherstellen' });
  await expect(runs).toHaveCount(2, { timeout: 60_000 });
  const runOf = (name: string): Locator => runs.filter({ hasText: name });
  await expect(runOf('Nextcloud')).toContainText('In Ordnung', { timeout: 90_000 });
  await expect(runOf('MariaDB')).toContainText('Warnung', { timeout: 90_000 });
  await runOf('Nextcloud').getByRole('button', { expanded: false }).click();
  await expect(runOf('Nextcloud').getByText('Unraid-Vorlage von Nextcloud wieder angelegt.')).toBeVisible();
  await runOf('MariaDB').getByRole('button', { expanded: false }).click();
  await expect(runOf('MariaDB').getByText(/^In diesem Stand von MariaDB liegt keine Unraid-Vorlage/)).toBeVisible();
  expect(fs.existsSync(template)).toBe(true);
  for (const name of ['Nextcloud', 'MariaDB']) expect(fs.existsSync(path.join(appdata, name, marker))).toBe(true);
  expect(fs.readdirSync(appdata).filter((name) => name.includes('.alt-'))).toEqual([]);

  // 3. „Docker mit appdata“: each line says what happens; locked until the one box is ticked; two runs, one after another.
  await page.getByRole('navigation').getByRole('link', { name: 'Wiederherstellen' }).click();
  await list.getByRole('checkbox', { name: 'Nextcloud', exact: true }).check();
  await list.getByRole('checkbox', { name: 'MariaDB', exact: true }).check();
  await send.click();
  await dialog.getByRole('radio', { name: 'Docker mit appdata' }).check();
  await dialog.getByRole('button', { name: 'Weiter' }).click();
  const whole = dialog.getByRole('button', { name: '2 Container zurückspielen', exact: true });
  await expect(whole).toBeVisible({ timeout: 60_000 });
  await expect(whole).toHaveAttribute('aria-disabled', 'true');
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Nextcloud' })).toContainText('Läuft: wird angehalten und danach wieder gestartet.');
  await expect(dialog.getByRole('listitem').filter({ hasText: 'MariaDB' })).toContainText(/1 Pfad, /);
  await shoot('dialog-mehrere-container-mit-appdata');
  await dialog.getByRole('checkbox').check();
  await expect(whole).not.toHaveAttribute('aria-disabled', 'true');
  await whole.click();
  await expect(dialog.getByText(/^2 Läufe sind eingereiht\./)).toBeVisible({ timeout: 30_000 });
  await shoot('dialog-mehrere-container-eingereiht');
  await dialog.getByRole('button', { name: 'Schließen' }).last().click();
  await expect(dialog).toHaveCount(0);

  // The list follows the runs; the last of them ends with its sentence.
  const box = page.locator('.rs-progress');
  await expect(box.getByText('Nextcloud ganz zurückgespielt.')).toBeVisible({ timeout: 240_000 });
  await shoot('wiederherstellen-docker-fertig');
  // Each folder is its state's again; the file written after the backup lies in the one folder laid aside beside it.
  for (const name of ['Nextcloud', 'MariaDB']) {
    expect(fs.existsSync(path.join(appdata, name, marker))).toBe(false);
    const aside = fs.readdirSync(appdata).filter((one) => one.startsWith(`${name}.alt-`));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(appdata, aside[0]!, marker), 'utf8')).toBe('Nach dem Backup geschrieben.\n');
  }
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  await expect(runs).toHaveCount(4, { timeout: 30_000 });
  // All but the run that found no template in the state of MariaDB ended well.
  await expect(runs.filter({ hasText: 'In Ordnung' })).toHaveCount(3, { timeout: 60_000 });

  // 4. The note „Kein Pfad angehakt“: answered with „Ist in Ordnung“ it becomes a quiet „i“, also after a reload;
  // „Wieder warnen“ brings the warning back.
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  const docker = dockerArea(page);
  await switchOn(docker, 'Vaultwarden');
  // The page shows the path as the server names it: with \ on Windows, with / in CI.
  await docker.getByRole('checkbox', { name: /appdata[\\/]Vaultwarden$/ }).uncheck();
  const row = docker.getByRole('listitem').filter({ hasText: 'Vaultwarden' });
  const warn = row.getByRole('button', { name: /^Wichtig: Kein Pfad angehakt:/ });
  await expect(warn).toBeVisible({ timeout: 30_000 });
  await warn.click();
  const words = page.locator('.hint-words');
  await expect(words.getByRole('button', { name: 'Ist in Ordnung' })).toBeVisible();
  await shoot('liste-hinweis-bestaetigen');
  await words.getByRole('button', { name: 'Ist in Ordnung' }).click();
  await expect(words).toHaveCount(0);
  const info = row.getByRole('button', { name: /^Hinweis: Kein Pfad angehakt, von dir bestätigt:/ });
  await expect(info).toBeVisible({ timeout: 30_000 });
  await expect(warn).toHaveCount(0);
  await page.reload();
  await expect(info).toBeVisible({ timeout: 30_000 });
  await info.click();
  await shoot('liste-hinweis-bestaetigt');
  await words.getByRole('button', { name: 'Wieder warnen' }).click();
  await expect(warn).toBeVisible({ timeout: 30_000 });
  await expect(info).toHaveCount(0);

  expect(answers, testInfo.title).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});
