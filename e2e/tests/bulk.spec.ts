import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';

// Etappe 9, many at once: folders, containers and VMs ticked together and switched on or given targets with ONE
// question for all; „Nicht geändert“ for a folder that would be left without a target; and „Was soll nach <Ziel>?“
// after a new target. The server `bulk` has the demo's second target folder (`ziel-2`, DEMO_SECOND_TARGET). The demo's
// waits run 60 times faster. A folder in a target at home asks nothing when it is switched on (only a first upload over
// the internet asks, and a click-through reaches no internet target), so the question of the folders is proved at the
// window „Ziele für <n> Ordner“ and the question of containers and VMs at „Einschalten“.

/** A share with a name long enough to wrap at 375 px; it is made in the demo folder before the page lists it. */
const LONG_SHARE = 'Familienarchiv mit allen Urlaubsfotos und Videos der letzten zwanzig Jahre';

/** Every request to elsewhere and every console error, a violation of the Content-Security-Policy among them. */
function watch(page: Page, baseURL: string): { foreign: string[]; consoleErrors: string[]; answers: string[] } {
  const foreign: string[] = [];
  const consoleErrors: string[] = [];
  const answers: string[] = [];
  page.context().on('request', (r) => { if (!r.url().startsWith(baseURL) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  // The question of a bulk order is a 409 the page answers with its window; the browser logs it as an error.
  page.context().on('console', (m) => {
    const line = `${m.text()} [${m.location().url}]`;
    if (m.type() === 'error' && !/status of 409 .*\/api\/entries\/bulk\]$/.test(line)) consoleErrors.push(line);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));
  page.on('response', (r) => {
    const bulkQuestion = r.status() === 409 && r.url().endsWith('/api/entries/bulk');
    if (r.url().includes('/api/') && r.status() >= 400 && !bulkQuestion) answers.push(`${r.status()} ${r.request().method()} ${r.url()}`);
  });
  return { foreign, consoleErrors, answers };
}

/** The areas of the overview: each a section with its heading. */
const foldersOf = (page: Page): Locator => page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });
const dockerOf = (page: Page): Locator => page.locator('section', { has: page.getByRole('heading', { name: 'Docker' }) });
const vmsOf = (page: Page): Locator => page.locator('section', { has: page.getByRole('heading', { name: 'VMs' }) });

/** Account, backup password, key and the target „Lokale Platte“ in <demo>/mnt/ziel. */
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

/** „Ordner hinzufügen“ with the share `name` and all its subfolders, in „Lokale Platte“ (ticked already). */
async function addFolder(page: Page, name: string): Promise<void> {
  await foldersOf(page).getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  await adding.getByRole('button', { name, exact: true }).click();
  // „Diesen Ordner nehmen" adds it at once, like a tick; „Fertig" only closes.
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible();
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0);
  await expect(foldersOf(page).getByRole('button', { name, exact: true })).toBeVisible();
}

/**
 * „Ordner hinzufügen“ with several shares at once (Etappe 15): each ticked in the list of the picker, none opened; each
 * tick adds its share at once, with all its subfolders, in „Lokale Platte“; „Fertig" only closes.
 */
async function addFolders(page: Page, names: string[]): Promise<void> {
  await foldersOf(page).getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  for (const [index, name] of names.entries()) {
    await adding.getByRole('checkbox', { name: `${name} auswählen`, exact: true }).check();
    await expect(adding.getByRole('heading', { name: `${index + 1} Ordner hinzugefügt` })).toBeVisible();
  }
  // Ticking opened nothing: the picker still shows the shares.
  await expect(adding.getByText('Freigaben', { exact: true })).toHaveAttribute('aria-current', 'location');
  for (const name of names) await expect(adding.getByRole('button', { name: `${name} entfernen`, exact: true })).toBeVisible();
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0);
  for (const name of names) await expect(foldersOf(page).getByRole('button', { name, exact: true })).toBeVisible();
}

/** The sentence over the list of an area after an order (role status; empty and hidden until there is one). */
const status = (area: Locator): Locator => area.getByRole('status').filter({ hasText: /\S/ });

test('bulk: many at once in all three areas, one question, Nicht geändert, and Was soll nach after a new target', async ({ page, baseURL }) => {
  test.setTimeout(300_000);
  const seen = watch(page, baseURL!);
  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, 'bulk');
  fs.mkdirSync(path.join(demoDir, 'mnt', 'user', LONG_SHARE, 'Sommer'), { recursive: true });
  fs.writeFileSync(path.join(demoDir, 'mnt', 'user', LONG_SHARE, 'Sommer', 'beispiel-1.txt'), 'Eine Beispieldatei.\n');

  // 1. Three folders in „Lokale Platte“: two ticked together and added with one press, the third alone.
  await signInWithTarget(page);
  await addFolders(page, ['Dokumente', 'Fotos']);
  await addFolder(page, LONG_SHARE);
  const folders = foldersOf(page);

  // 2. Ordner: each entry has its switch before the name, without opening it (beta, 20.12.2026). The pictures of the
  // list as it stands, at 375 px and at 1280 px.
  for (const name of ['Dokumente', 'Fotos', LONG_SHARE]) await expect(folders.getByRole('switch', { name: `${name} sichern` })).toHaveAttribute('aria-checked', 'true');
  await page.setViewportSize({ width: 375, height: 800 });
  await folders.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'shots/liste-schalter-375.png', fullPage: true, animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: 'shots/liste-schalter-1280.png', fullPage: true, animations: 'disabled' });

  // „Mehrere auswählen“ shows the ticks where the switches stood, „Alle auswählen“ ticks all three, the sentence says so.
  await expect(folders.getByRole('checkbox')).toHaveCount(0);
  await folders.getByRole('button', { name: 'Mehrere auswählen' }).click();
  await expect(folders.getByRole('switch')).toHaveCount(0);
  await expect(folders.getByText('0 ausgewählt')).toBeVisible();
  for (const name of ['Dokumente', 'Fotos', LONG_SHARE]) await expect(folders.getByRole('checkbox', { name: `${name} auswählen` })).not.toBeChecked();
  // Without a tick the three buttons are locked, yet stay focusable.
  for (const name of ['Einschalten', 'Ausschalten', 'Ziele …']) await expect(folders.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
  await folders.getByRole('checkbox', { name: 'Alle auswählen' }).check();
  await expect(folders.getByText('3 ausgewählt')).toBeVisible();
  for (const name of ['Dokumente', 'Fotos', LONG_SHARE]) await expect(folders.getByRole('checkbox', { name: `${name} auswählen` })).toBeChecked();

  // The pictures of the multi-selection with ticks, at 375 px (one long name wraps) and at 1280 px.
  await page.setViewportSize({ width: 375, height: 800 });
  await folders.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'shots/bulk-auswahl-375.png', fullPage: true, animations: 'disabled' });
  // Nothing may stick out sideways at 375 px.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: 'shots/bulk-auswahl-1280.png', fullPage: true, animations: 'disabled' });

  // „Ausschalten“, then „Einschalten“: both at once for all three, without a question (the target lies at home).
  await folders.getByRole('button', { name: 'Ausschalten' }).click();
  await expect(status(folders)).toContainText('3 Einträge geändert.');
  await expect(folders.getByRole('region', { name: /^Ausgeschaltet/ })).toBeVisible();
  await folders.getByRole('button', { name: 'Einschalten' }).click();
  await expect(status(folders)).toContainText('3 Einträge geändert.');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // 3. „Nicht geändert“: „Lokale Platte“ taken away from a folder that has only this target. The question names it.
  await folders.getByRole('checkbox', { name: 'Alle auswählen' }).uncheck();
  await folders.getByRole('checkbox', { name: 'Dokumente auswählen' }).check();
  await folders.getByRole('button', { name: 'Ziele …' }).click();
  const targets = page.getByRole('dialog', { name: 'Ziele für 1 Ordner' });
  await targets.getByRole('radio', { name: 'Diese Ziele wegnehmen' }).check();
  await targets.getByRole('checkbox', { name: /^Lokale Platte/ }).check();
  await targets.getByRole('button', { name: 'Übernehmen' }).click();
  // The question stands over the window of the choice (two dialogs with the same title); it is the last one.
  await expect(targets).toHaveCount(2);
  const question = targets.last();
  await expect(question.getByText('Nicht geändert: Dokumente (hätte sonst kein Ziel mehr).')).toBeVisible();
  // „Abbrechen“ leaves everything as it was: first the question, then the window.
  await question.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(targets).toHaveCount(1);
  await targets.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(targets).toHaveCount(0);
  await expect(folders.getByRole('region', { name: /^Ausgeschaltet/ })).toHaveCount(0);
  await folders.getByRole('button', { name: 'Fertig' }).click();
  await expect(folders.getByRole('checkbox')).toHaveCount(0);
  await expect(folders.getByRole('switch')).toHaveCount(3);

  // 4. Docker: all four containers (not „diese App“) with ONE question; „Einschalten“ in it switches them on.
  const docker = dockerOf(page);
  await docker.getByRole('button', { name: 'Mehrere auswählen' }).click();
  await expect(docker.getByRole('checkbox', { name: 'unraid-backup auswählen' })).toHaveCount(0);
  await docker.getByRole('checkbox', { name: 'Alle auswählen' }).check();
  await expect(docker.getByText('4 ausgewählt')).toBeVisible();
  await docker.getByRole('button', { name: 'Einschalten' }).click();
  const dockerAsk = page.getByRole('dialog', { name: '4 Container einschalten' });
  await expect(dockerAsk.getByText(/^Für das Backup nach Lokale Platte hält die App diese Container kurz an und startet sie danach wieder: /)).toBeVisible();
  await dockerAsk.getByRole('button', { name: 'Einschalten' }).click();
  await expect(dockerAsk).toHaveCount(0);
  await expect(status(docker)).toContainText('4 Einträge geändert.');
  await expect(docker.getByText('wartet auf das erste Backup')).toHaveCount(4);
  await docker.getByRole('button', { name: 'Fertig' }).click();
  // The notes stand behind the names as signs; the words of one show while the pointer is over it. The picture of it.
  const sign = docker.getByRole('listitem').filter({ hasText: 'unraid-backup' }).getByRole('button', { name: /^Hinweis: Wird nie angehalten\./ });
  await sign.scrollIntoViewIfNeeded();
  await sign.hover();
  await expect(page.locator('.hint-words')).toContainText('Wird nie angehalten.');
  await page.screenshot({ path: 'shots/liste-hinweis-1280.png', animations: 'disabled' });
  await page.mouse.move(0, 0);
  await expect(page.locator('.hint-words')).toHaveCount(0);

  // 5. VMs: the same, with the sentence about shutting down.
  const vms = vmsOf(page);
  await vms.getByRole('button', { name: 'Mehrere auswählen' }).click();
  await vms.getByRole('checkbox', { name: 'Alle auswählen' }).check();
  await expect(vms.getByText('4 ausgewählt')).toBeVisible();
  await vms.getByRole('button', { name: 'Einschalten' }).click();
  const vmAsk = page.getByRole('dialog', { name: '4 VMs einschalten' });
  await expect(vmAsk.getByText(/^Für das Backup nach Lokale Platte fährt die App diese VMs herunter und startet sie danach wieder: /)).toBeVisible();
  await vmAsk.getByRole('button', { name: 'Einschalten' }).click();
  await expect(vmAsk).toHaveCount(0);
  await expect(status(vms)).toContainText('4 Einträge geändert.');
  await expect(vms.getByText('wartet auf das erste Backup')).toHaveCount(4);
  await vms.getByRole('button', { name: 'Fertig' }).click();

  // 6. A second target: „Was soll nach Zweite Platte?“ opens; „Alle Ordner“ ticked, „Übernehmen“.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await adding.getByLabel('Name', { exact: true }).fill('Zweite Platte');
  await adding.getByRole('button', { name: 'Ordner wählen' }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: 'ziel-2', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await adding.getByRole('button', { name: 'Ziel anlegen' }).click();
  const which = page.getByRole('dialog', { name: 'Was soll nach Zweite Platte?' });
  await expect(which).toBeVisible({ timeout: 30_000 });
  await expect(which.getByRole('checkbox', { name: 'Alle Ordner (3)' })).not.toBeChecked();
  await which.getByRole('checkbox', { name: 'Alle Ordner (3)' }).check();
  await which.getByRole('button', { name: 'Übernehmen' }).click();
  await expect(which.getByRole('status')).toContainText('3 Einträge geändert.');
  await which.getByRole('button', { name: 'Fertig' }).click();
  await expect(which).toHaveCount(0);

  // 7. The card of „Zweite Platte“ names the folders under „Genutzt von“.
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Zweite Platte', exact: true }) });
  await expect(card).toContainText('Genutzt von: ', { timeout: 30_000 });
  for (const name of ['Dokumente', 'Fotos']) await expect(card).toContainText(name);

  expect(seen.answers).toEqual([]);
  expect(seen.foreign).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
});
