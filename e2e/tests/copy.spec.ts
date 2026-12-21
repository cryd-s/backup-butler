import { expect, test, type Locator, type Page, type Response } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { openContainerFiles, openVmTab } from './restore-open.ts';

// Copies in the demo mode (server `copy`, with the second target folder `ziel-2` behind DEMO_SECOND_TARGET): a container
// and a VM with two targets are stopped once, backed up into the first target („Lokale Platte“, the source) and copied
// to the second („Zweite Platte“) while they run again. „Zweite Platte“ lies in the house, so the window „Wohin und wie
// lange“ shows the sentence of the plan and no line about a first copy (CL10). The demo's waits run 60 times faster.

/** Account, backup password, key and the target „Lokale Platte“ in <demo>/mnt/ziel, as in vms.spec.ts. */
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
  await takeFolder(page, 'Ordner wählen', 'ziel');
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
}

/** Opens the folder picker with `opener` and takes the empty folder `folder` of the demo's data root. */
async function takeFolder(page: Page, opener: string, folder: string, within: Locator | Page = page): Promise<void> {
  await within.getByRole('button', { name: opener }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: folder, exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
}

/** The 409 with which the app asks its question when a VM is switched on (vm_confirm). */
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

/** The areas of the overview: each a section with its heading (a button „Docker 0 von 4 gesichert“ in an h2). */
const dockerArea = (page: Page) => page.locator('section', { has: page.getByRole('heading', { name: 'Docker' }) });
const vmArea = (page: Page) => page.locator('section', { has: page.getByRole('heading', { name: 'VMs' }) });

/** Opens the entry `name` of `area` unless it is open: its switch and its buttons stand in the opened part. */
async function openEntry(area: Locator, name: string): Promise<void> {
  const button = area.getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

/** Sentences of the first-copy lines (CL10): none of them may stand for a target in the house. */
const FIRST_COPY = /Die erste Kopie nach|Wie viel die erste Kopie nach/;

/**
 * The window „Wohin und wie lange“ of `name`: exactly „Lokale Platte“ and „Zweite Platte“ ticked, the sentence of the plan
 * there and no line about a first copy; saved. `kind` names what the plan says: stopped or shut down.
 */
async function tickBoth(page: Page, area: Locator, name: string, kind: 'kurz angehalten' | 'heruntergefahren'): Promise<void> {
  await area.getByRole('button', { name: 'Wohin und wie lange' }).click();
  const where = page.getByRole('dialog', { name: `${name}: wohin und wie lange` });
  await expect(where.getByRole('checkbox', { name: 'Lokale Platte' })).toBeChecked();
  const second = where.getByRole('checkbox', { name: 'Zweite Platte' });
  await second.check();
  await expect(where.getByText(
    `${name} wird nach Lokale Platte gesichert und dafür ${kind}. Zweite Platte bekommt danach eine Kopie dieses Stands, im eigenen Rhythmus; ${name} läuft dabei weiter.`,
  )).toBeVisible();
  await expect(where.getByText(FIRST_COPY)).toHaveCount(0);
  await where.getByRole('button', { name: 'Speichern' }).click();
  // A target in the house asks nothing about a downtime: the window closes.
  await expect(where).toHaveCount(0, { timeout: 30_000 });
}

/** The newest run in the log, opened; `name`'s steps in it: one stop, one start, one copy, in this order. */
async function checkLog(page: Page, name: string, runs: number, stop: RegExp, start: RegExp | string): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const log = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(log).toHaveCount(runs, { timeout: 30_000 });
  const run = log.first();
  await expect(run).toContainText('In Ordnung', { timeout: 120_000 });
  await run.getByRole('button', { expanded: false }).click();
  const copy = new RegExp(`${name}: Stand vom .+ von Lokale Platte nach Zweite Platte kopiert \\(.+\\)\\.`);
  await expect(run.getByText(stop)).toHaveCount(1);
  await expect(run.getByText(start, typeof start === 'string' ? { exact: true } : {})).toHaveCount(1);
  // The step of a backup into a target, as formatStep says it (pairStep + backup_done): one, into „Lokale Platte“.
  const backup = new RegExp(`^${name} → Lokale Platte: .+ neu gesichert, .+`);
  await expect(run.getByText(backup)).toHaveCount(1);
  await expect(run.getByText(copy)).toHaveCount(1);
  // The order: stopped, backed up into „Lokale Platte“, started, copied.
  const text = await run.innerText();
  const at = (re: RegExp | string) => (typeof re === 'string' ? text.indexOf(re) : text.search(re));
  const stopped = at(stop);
  const backedUp = at(new RegExp(`${name} → Lokale Platte: .+ neu gesichert, `));
  const started = at(start);
  const copied = at(copy);
  expect(stopped, text).toBeGreaterThanOrEqual(0);
  expect(started, text).toBeGreaterThan(stopped);
  expect(copied, text).toBeGreaterThan(started);
  expect(backedUp, text).toBeGreaterThan(stopped);
  expect(backedUp, text).toBeLessThan(started);
}

/**
 * The page „Wiederherstellen“ for `what` from „Zweite Platte“: one state, the one that was copied. A container is
 * reached over the tab „Docker“ and „Dateien …“, a VM over the tab „VMs“.
 */
async function checkRestore(page: Page, what: string, kind: 'docker' | 'vms'): Promise<void> {
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  if (kind === 'docker') await openContainerFiles(page, what);
  else await openVmTab(page);
  await page.getByLabel('Was', { exact: true }).selectOption({ label: what });
  await page.getByLabel('Von', { exact: true }).selectOption({ label: 'Zweite Platte' });
  await expect(page.getByLabel('Von', { exact: true }).locator('option:checked')).toHaveText('Zweite Platte');
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByText(/ · der einzige Stand in Zweite Platte$/)).toBeVisible();
}

test('copy: one stop, one copy', async ({ page, baseURL }) => {
  test.setTimeout(480_000);
  const seen = watch(page, baseURL!);
  await signInWithTarget(page);

  // 1. Settings › Ziele: the second target „Zweite Platte“ in `ziel-2`.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await expect(adding.getByRole('radio', { name: 'Lokaler Ordner' })).toBeChecked();
  await adding.getByLabel('Name', { exact: true }).fill('Zweite Platte');
  await takeFolder(page, 'Ordner wählen', 'ziel-2', adding);
  await adding.getByRole('button', { name: 'Ziel anlegen' }).click();
  await expect(adding).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Zweite Platte', exact: true })).toBeVisible();
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();

  // 2. A container, only with „Lokale Platte“ to begin with; then both ticked.
  const docker = dockerArea(page);
  await openEntry(docker, 'Nextcloud');
  await docker.getByRole('switch', { name: 'Nextcloud sichern' }).click();
  await expect(docker.getByRole('switch', { name: 'Nextcloud sichern' })).toHaveAttribute('aria-checked', 'true');
  await tickBoth(page, docker, 'Nextcloud', 'kurz angehalten');

  // 3. „Jetzt sichern“: one stop, one start, one copy.
  await docker.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 120_000 });
  await checkLog(page, 'Nextcloud', 1, /Nextcloud angehalten \(\d+ s\)\./, /Nextcloud wieder gestartet( \(\d+ s\))?\./);

  // 4. The opened entry names, at the line of „Zweite Platte“, where its state came from; the page „Wiederherstellen“
  // shows it there.
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  await openEntry(dockerArea(page), 'Nextcloud');
  await expect(dockerArea(page).getByText(/kopiert aus Lokale Platte/).first()).toBeVisible({ timeout: 30_000 });
  await checkRestore(page, 'Nextcloud', 'docker');

  // 5. The same with a VM: one shutdown, one start, one copy.
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  const vms = vmArea(page);
  await openEntry(vms, 'Windows 11');
  await vms.getByRole('switch', { name: 'Windows 11 sichern' }).click();
  const ask = page.getByRole('dialog', { name: 'Windows 11 sichern' });
  await ask.getByRole('button', { name: 'Einschalten' }).click();
  await expect(ask).toHaveCount(0);
  await expect(vms.getByRole('switch', { name: 'Windows 11 sichern' })).toHaveAttribute('aria-checked', 'true');
  await tickBoth(page, vms, 'Windows 11', 'heruntergefahren');
  await vms.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 120_000 });
  await checkLog(page, 'Windows 11', 2, /Windows 11 heruntergefahren \(\d+ s\)\./, 'Windows 11 wieder gestartet.');
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  await openEntry(vmArea(page), 'Windows 11');
  await expect(vmArea(page).getByText(/kopiert aus Lokale Platte/).first()).toBeVisible({ timeout: 30_000 });
  await checkRestore(page, 'Windows 11', 'vms');

  expect(seen.answers).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});
