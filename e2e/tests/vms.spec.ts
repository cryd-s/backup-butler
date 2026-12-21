import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page, type Response } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { openVmTab } from './restore-open.ts';

// VMs in the demo mode, from the first look to the way back: the four example VMs, Windows 11 and Stur switched on, a
// backup with the stand-in for the VM service (shut down, back up, start again), the log, and a whole VM back. The demo
// folder lies in the folder of this spec's server (playwright.config.ts); the tests read and change it directly. The
// demo's waits run 60 times faster (a wait of one minute is one second).

const DEMO_VNC_PASSWORD = 'demo-geheim-vnc';

/** Account, backup password, key and the target „Lokale Platte“ in <demo>/mnt/ziel, as in docker.spec.ts. */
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

/** The 409 with which the app asks its question when a VM is switched on (vm_confirm); it is the way the dialog opens. */
const isQuestion = (r: Response) => r.status() === 409 && r.request().method() === 'PATCH' && /\/api\/vms\/[^/]+$/.test(r.url());

/** Collects what must stay empty: requests to other hosts, errors of the console and of the page, answers of an error. */
function watch(page: Page, baseURL: string): { foreign: string[]; consoleErrors: string[]; answers: string[] } {
  const foreign: string[] = [];
  const consoleErrors: string[] = [];
  const answers: string[] = [];
  page.context().on('request', (r) => { if (!r.url().startsWith(baseURL) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  // The browser logs the 409 of the question as well (see isQuestion).
  page.context().on('console', (m) => {
    const line = `${m.text()} [${m.location().url}]`;
    if (m.type() === 'error' && !/status of 409 .*\/api\/vms\/[^/]+$/.test(line.replace(/\]$/, ''))) consoleErrors.push(line);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 400 && !isQuestion(r)) answers.push(`${r.status()} ${r.request().method()} ${r.url()}`); });
  return { foreign, consoleErrors, answers };
}

/** The area „VMs“ of the overview: a section with its heading (the button „VMs 0 von 4 gesichert“ in an h2). */
const vmArea = (page: Page): Locator => page.locator('section', { has: page.getByRole('heading', { name: 'VMs' }) });

/** Opens the entry `name` of `area` unless it is open: its switch, its disks and its buttons stand in the opened part. */
async function openEntry(area: Locator, name: string): Promise<void> {
  const button = area.getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

/** Opens the entry of a VM, switches it on and answers the question with „Einschalten“. */
async function switchOn(page: Page, name: string): Promise<void> {
  const area = vmArea(page);
  await openEntry(area, name);
  await area.getByRole('switch', { name: `${name} sichern` }).click();
  const ask = page.getByRole('dialog', { name: `${name} sichern` });
  await expect(ask.getByText(`Die App fährt ${name} für jedes Backup herunter und startet sie danach wieder.`).first()).toBeVisible();
  await expect(ask.getByText(new RegExp(`Das erste Backup zu Lokale Platte hält ${name} etwa .+ aus \\(geschätzt; genau weiß es die App nach dem ersten Mal\\)\\.`))).toBeVisible();
  await ask.getByRole('button', { name: 'Einschalten' }).click();
  await expect(ask).toHaveCount(0);
  await expect(area.getByRole('switch', { name: `${name} sichern` })).toHaveAttribute('aria-checked', 'true');
}

test('vms: switch on, back up, log', async ({ page, baseURL }) => {
  test.setTimeout(300_000);
  const seen = watch(page, baseURL!);
  await signInWithTarget(page);

  // 1. The area: four VMs, all off, the sentence of the first look. The switch of an entry stands in its opened part:
  // each is opened, looked at and closed again.
  const area = vmArea(page);
  await expect(area.getByRole('list', { name: 'VMs' })).toBeVisible();
  await expect(page.getByText('Die App kann jetzt auch VMs sichern. Unter „VMs“ stehen alle VMs deines Servers, ausgeschaltet. Schalte ein, was gesichert werden soll; die App fragt dann noch einmal, denn sie fährt die VM für jedes Backup herunter.')).toBeVisible();
  await expect(area.getByRole('list', { name: 'VMs' }).getByRole('button', { expanded: false })).toHaveCount(4);
  for (const name of ['Windows 11', 'Home Assistant', 'Ubuntu Server', 'Stur']) {
    await openEntry(area, name);
    await expect(area.getByRole('switch', { name: `${name} sichern` })).toHaveAttribute('aria-checked', 'false');
    await area.getByRole('button', { name, exact: true }).click();
    await expect(area.getByRole('button', { name, exact: true })).toHaveAttribute('aria-expanded', 'false');
  }
  // Closed again, each still shows its switch before the name (beta, 20.12.2026).
  await expect(area.getByRole('switch', { name: 'Windows 11 sichern' })).toBeVisible();
  await expect(area.getByText('0 von 4 gesichert')).toBeVisible();

  // 2. Windows 11 on: the question names the time, „Einschalten“ answers it.
  await switchOn(page, 'Windows 11');

  // 3. „Jetzt sichern“: the live view names the shutdown and the start; the log the same.
  // The demo's stand-in shuts a VM down in 1.5 s and starts it at once, so the lines are short-lived: an observer in
  // the page notes every text of the live line, however briefly it stands.
  await page.evaluate(() => {
    const seenTexts = new Set<string>();
    (window as unknown as { __seen: Set<string> }).__seen = seenTexts;
    const note = () => {
      const text = document.body.innerText;
      for (const m of text.matchAll(/Windows 11 wird (heruntergefahren|gestartet)/g)) seenTexts.add(m[0]);
    };
    new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.getByRole('button', { name: 'Jetzt sichern' }).first().click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 90_000 });
  const lines = await page.evaluate(() => [...(window as unknown as { __seen: Set<string> }).__seen]);
  const sawShutdown = lines.includes('Windows 11 wird heruntergefahren');
  const sawStart = lines.includes('Windows 11 wird gestartet');
  expect(sawShutdown, 'live line „Windows 11 wird heruntergefahren …“').toBe(true);
  expect(sawStart, 'live line „Windows 11 wird gestartet …“').toBe(true);
  // Etappe 17: the row of the VM names its target without opening, with the shape of its state: backed up.
  const windowsTargets = area
    .getByRole('list', { name: 'VMs' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('button', { name: 'Windows 11', exact: true }) })
    .locator('.it-targets');
  await expect(windowsTargets).toContainText('Lokale Platte');
  await expect(windowsTargets.locator('.si')).toHaveAttribute('data-kind', 'ok', { timeout: 30_000 });
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs).toHaveCount(1, { timeout: 30_000 });
  await expect(runs.first()).toContainText('In Ordnung', { timeout: 60_000 });
  await runs.first().getByRole('button', { expanded: false }).click();
  await expect(runs.first().getByText(/Windows 11 heruntergefahren \(\d+ s\)\./)).toBeVisible();
  await expect(runs.first().getByText('Windows 11 wieder gestartet.')).toBeVisible();

  // 4. Stur never shuts down by itself: with a wait of one minute (one second in the demo) the app gives up.
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  await switchOn(page, 'Stur');
  await openEntry(area, 'Stur');
  const wait = area.getByLabel('Wartezeit beim Herunterfahren');
  await wait.fill('1');
  await wait.press('Enter');
  await expect(area.getByText(/Ein Backup hält Stur etwa .+ aus/)).toBeVisible();
  await area.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Fehler', exact: true })).toBeVisible({ timeout: 90_000 });
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const logRuns = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(logRuns).toHaveCount(2, { timeout: 60_000 });
  // The newest run is the first; it holds the step of the VM it left alone.
  const second = logRuns.first();
  await expect(second).not.toContainText('In Ordnung', { timeout: 60_000 });
  await second.getByRole('button', { expanded: false }).click();
  await expect(second.getByText('Stur fuhr nicht in 1 Minute herunter. Die App hat sie nicht gesichert; sie läuft weiter.')).toBeVisible();

  expect(seen.answers).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});

test('vms: no answer contains the demo password', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const seen = watch(page, baseURL!);
  // Every answer of the API read in full (the live stream never ends and is left out).
  const reads: Promise<void>[] = [];
  const bodies: { url: string; body: string }[] = [];
  const unread: string[] = [];
  page.on('response', (r) => {
    const url = r.url();
    if (!url.includes('/api/') || url.includes('/api/events')) return;
    reads.push(r.text().then((body) => { bodies.push({ url, body }); }, (err: unknown) => { unread.push(`${url}: ${String(err)}`); }));
  });

  // The account the first test made.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Anmelden' })).toBeVisible();
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Anmelden' }).click();
  const area = vmArea(page);
  await expect(area.getByRole('list', { name: 'VMs' })).toBeVisible({ timeout: 30_000 });

  // The entry of Windows 11 opened (its disks, NVRAM and TPM), then the page „Wiederherstellen“ with its state and the dialog.
  await openEntry(area, 'Windows 11');
  await expect(area.getByText(/vdisk1\.img/).first()).toBeVisible();
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  // The tab „VMs“ shows the first VM of this server (Stur, switched on by the test before); Windows 11 is chosen by name.
  await openVmTab(page);
  await page.getByLabel('Was', { exact: true }).selectOption({ label: 'Windows 11' });
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Ganze VM zurückspielen …' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Ganze VM zurückspielen …' }).click();
  const dialog = page.getByRole('dialog', { name: 'Windows 11 ganz zurückspielen' });
  await expect(dialog.getByRole('button', { name: 'Zurückspielen', exact: true })).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Abbrechen' }).click();
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('table', { name: 'Protokoll' })).toBeVisible();

  expect(await page.content()).not.toContain(DEMO_VNC_PASSWORD);
  expect(await page.locator('body').innerText()).not.toContain(DEMO_VNC_PASSWORD);
  await Promise.all(reads);
  expect(unread).toEqual([]);
  const read = bodies.map((one) => new URL(one.url).pathname);
  expect(read).toContain('/api/overview');
  expect(read.some((p) => p.startsWith('/api/restore'))).toBe(true);
  expect(bodies.filter((one) => one.body.includes(DEMO_VNC_PASSWORD)).map((one) => one.url)).toEqual([]);
  expect(seen.answers).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});

test('vms: whole restore beside', async ({ page, baseURL }, testInfo) => {
  test.setTimeout(300_000);
  const seen = watch(page, baseURL!);
  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, testInfo.project.name);
  const disk = path.join(demoDir, 'mnt', 'cache', 'domains', 'Windows 11', 'vdisk1.img');

  await signInWithTarget(page);
  const area = vmArea(page);
  await switchOn(page, 'Windows 11');
  await openEntry(area, 'Windows 11');
  await area.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 90_000 });

  // The backup holds the disk as it was; then the disk file changes on the server.
  const saved = fs.readFileSync(disk);
  expect(saved.length).toBeGreaterThan(0);
  fs.writeFileSync(disk, Buffer.from('Nach dem Backup geschrieben, ganz andere Bytes.\n'));

  // „Wiederherstellen“ › „Windows 11 (VM)“ › the state › „Ganze VM zurückspielen …“.
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  await openVmTab(page);
  await expect(page.getByLabel('Was', { exact: true }).locator('option:checked')).toHaveText('Windows 11');
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Ganze VM zurückspielen …' }).click();
  const dialog = page.getByRole('dialog', { name: 'Windows 11 ganz zurückspielen' });
  await expect(dialog.getByText('Die jetzigen Platten von Windows 11 werden dabei ersetzt. Es bleibt keine Kopie von ihnen.')).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText('Die App schreibt die Platten zuerst neben die alten und ersetzt sie erst, wenn alles da ist; bricht etwas vorher ab, bleibt Windows 11, wie es war.')).toBeVisible();

  // Locked until the name is typed and the tick is set.
  const submit = dialog.getByRole('button', { name: 'Zurückspielen', exact: true });
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await dialog.getByLabel(/Gib zur Bestätigung den Namen der VM ein/).fill('Windows 11');
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await dialog.getByRole('checkbox', { name: 'Ich weiß, dass die jetzigen Platten von Windows 11 ersetzt werden.' }).check();
  await expect(submit).not.toHaveAttribute('aria-disabled', 'true');
  await submit.click();
  await expect(dialog.getByText('Läuft. Den Fortgang siehst du oben und im Protokoll.')).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole('button', { name: 'Schließen' }).first().click();
  await expect(dialog).toHaveCount(0);

  // The run ends: the log names it; the disk is the one of the backup again.
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const restoreRun = page.getByRole('table', { name: 'Protokoll' }).locator('tbody').filter({ hasText: 'Wiederherstellen' });
  await expect(restoreRun).toHaveCount(1, { timeout: 30_000 });
  await expect(restoreRun).toContainText('In Ordnung', { timeout: 120_000 });
  await restoreRun.getByRole('button', { expanded: false }).click();
  await expect(restoreRun.getByText(/^Windows 11 ganz zurückgespielt: Stand vom .+\.$/)).toBeVisible();
  expect(fs.readFileSync(disk).equals(saved)).toBe(true);

  // Windows 11 runs again (the overview names it and it is switched on, in its opened entry).
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  await openEntry(vmArea(page), 'Windows 11');
  await expect(vmArea(page).getByRole('switch', { name: 'Windows 11 sichern' })).toHaveAttribute('aria-checked', 'true');
  await expect(vmArea(page).getByText('ist aus; wird ohne Herunterfahren gesichert und bleibt aus')).toHaveCount(0);

  expect(seen.answers).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});
