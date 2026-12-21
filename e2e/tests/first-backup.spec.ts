import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';

/** Both widths of the click-through: the wide layout, then the narrow one, then back. */
async function shots(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `shots/${name}-1280.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: `shots/${name}-390.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
}

test('first backup: setup, a folder, a backup to the first target, the log, the settings, sign out', async ({ page, baseURL }) => {
  // The target is set up and the backup runs with the real backup program.
  test.setTimeout(180_000);
  const foreign: string[] = [];
  page.on('request', (r) => { if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  // Every console error fails the run, a violation of the Content-Security-Policy among them.
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));
  // The live stream is open while signed in, so signing out with it open is part of the run.
  let streams = 0;
  page.on('request', (r) => { if (r.url() === `${baseURL}/api/events`) streams += 1; });

  // 1. The account.
  await page.goto('/');
  // Etappe 12: this run is a first visit. The project presets the groups of the overview open; here the browser
  // remembers none of them.
  await page.evaluate(() => {
    for (const kind of ['folders', 'docker', 'vms']) localStorage.removeItem(`ub.section.${kind}`);
  });
  const groupToggle = (name: 'Ordner' | 'Docker' | 'VMs') =>
    page.getByRole('heading', { level: 2, name: new RegExp(`^${name}`) }).getByRole('button');
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill('langes-passwort-1');
  await page.getByLabel('Passwort wiederholen').fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Konto anlegen' }).click();

  // 2. Set up anew (Etappe 7: the choice before the backup password), the backup password, then the emergency key.
  await page.getByRole('button', { name: 'Neu einrichten' }).click();
  await expect(page.getByText('Schritt 1 von 5')).toBeVisible();
  await page.getByLabel('Backup-Passwort', { exact: true }).fill('anderes-passwort-2');
  await page.getByLabel('Backup-Passwort wiederholen').fill('anderes-passwort-2');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 2 von 5')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Notfallschlüssel sichern' })).toBeVisible();
  // 52 characters in 13 groups of 4.
  await expect(page.getByText(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){12}$/)).toBeVisible();
  await shots(page, 'schritt-2');
  await page.getByLabel('Ich habe den Schlüssel gesichert.').check();
  await page.getByRole('button', { name: 'Weiter' }).click();

  // 3. The first target, in a folder made in the dialog: in the empty share Medien, with „Neuer Ordner".
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ziele anlegen' })).toBeVisible();
  await page.getByRole('button', { name: 'Ordner wählen' }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  const newFolder = picker.getByRole('button', { name: 'Neuer Ordner' });
  // At the root a new folder would be in memory: locked, and it says why.
  // (Playwright waits for a button with aria-disabled to be usable, so it is focused, not clicked.)
  await expect(newFolder).toHaveAttribute('aria-disabled', 'true');
  await newFolder.focus();
  await expect(
    picker.getByText('Hier lässt sich kein Ordner anlegen. Öffne zuerst eine Freigabe oder einen Ordner auf einer Platte.'),
  ).toBeVisible();
  await picker.getByRole('button', { name: 'user', exact: true }).click();
  await picker.getByRole('button', { name: 'Medien', exact: true }).click();
  await expect(picker.getByText('Medien', { exact: true })).toHaveAttribute('aria-current', 'location');
  await newFolder.click();
  await picker.getByLabel('Name des neuen Ordners').fill('unraid-backup');
  await picker.getByRole('button', { name: 'Anlegen', exact: true }).click();
  // The dialog is in the new, empty folder, and one press takes it.
  await expect(picker.getByText('unraid-backup', { exact: true })).toHaveAttribute('aria-current', 'location');
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  const take = picker.getByRole('button', { name: 'Diesen Ordner nehmen' });
  await expect(take).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(page.getByLabel('Ordner', { exact: true })).toHaveText(/[\\/]user[\\/]Medien[\\/]unraid-backup$/);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);

  // (The assistant of the first start went on without a folder and without a schedule of its own: finishAssistant.)
  // The overview: set up, no folder yet; the first target is the folders' target by itself.
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Demo-Modus: Alles hier ist Beispiel. Deine echten Daten bleiben unberührt.')).toBeVisible();
  const folders = page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });
  await expect(folders.getByText('Lokale Platte nur von Hand')).toBeVisible();
  // Etappe 12: on a first visit the groups are closed. „Ordner“ alone is open while no folder is chosen: the way to
  // choose the first one is inside it.
  await expect(groupToggle('Ordner')).toHaveAttribute('aria-expanded', 'true');
  await expect(groupToggle('Docker')).toHaveAttribute('aria-expanded', 'false');
  await expect(groupToggle('VMs')).toHaveAttribute('aria-expanded', 'false');
  // Nothing switched on yet: nothing to start.
  await expect(page.getByRole('button', { name: 'Jetzt sichern' })).toHaveCount(0);

  // 4. A folder, without one of its subfolders.
  await folders.getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  // Etappe 17: the appdata folder itself is never added: its tick is locked and says why.
  await expect(adding.getByRole('checkbox', { name: 'appdata ausw\u00e4hlen' })).toBeDisabled();
  await expect(adding.getByText('wird nie als Ganzes gesichert')).toBeVisible();
  await adding.getByRole('button', { name: 'Dokumente', exact: true }).click();
  await expect(adding.getByText('Dokumente', { exact: true })).toHaveAttribute('aria-current', 'location');
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  // „Diesen Ordner nehmen" adds the folder at once; it stands among the added ones, its subfolders open below its row
  // and a change there is sent at once, too.
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugef\u00fcgt' })).toBeVisible({ timeout: 30_000 });
  await adding.getByRole('button', { name: 'Unterordner abw\u00e4hlen' }).click();
  await expect(adding.getByRole('heading', { name: 'Unterordner von \u201eDokumente\u201c' })).toBeVisible();
  await adding.getByLabel('Downloads').uncheck();
  await expect(adding.getByLabel('Downloads')).toBeEnabled({ timeout: 30_000 });
  await expect(adding.getByLabel('Steuer')).toBeChecked();
  await shots(page, 'dialog-ordner-hinzufuegen');
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0);
  const row = folders.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Dokumente', exact: true }) });
  await expect(row).toContainText('3 von 4 Unterordnern');

  // 5. Nothing else to choose: the folder and its target are set up.
  await expect(folders.getByText('Lokale Platte nur von Hand')).toBeVisible();
  await expect(row).toContainText('wartet auf das erste Backup');
  // Etappe 17: the row names its target without opening, with the shape of its state: no backup yet.
  const targets = row.locator('.it-targets');
  await expect(targets).toContainText('Lokale Platte');
  await expect(targets.locator('.si')).toHaveAttribute('data-kind', 'off');
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible();
  await expect(
    page.getByText('Alles ist eingerichtet. Starte das erste Backup mit \u201eJetzt sichern\u201c.'),
  ).toBeVisible();

  // 6. The first backup.
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 60_000 });
  await expect(row).toContainText('gerade eben');
  await expect(targets.locator('.si')).toHaveAttribute('data-kind', 'ok');
  // The size in the head of the entry: a number, never the dash.
  const size = row.locator('.it-size');
  await expect(size).not.toHaveText('');
  await expect(size).not.toHaveText('\u2013');
  // The folder stands in the group „In Ordnung“, the only group.
  await expect(folders.getByRole('heading', { name: 'In Ordnung 1' })).toBeVisible();
  await expect(folders.getByRole('heading', { level: 3 })).toHaveCount(1);
  await page.screenshot({ path: 'shots/uebersicht-nach-backup-1280.png', fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: 'shots/uebersicht-nach-backup-390.png', fullPage: true, animations: 'disabled' });
  // Narrow: the four links of the top bar are in sight (no menu button), and nothing runs off to the side.
  for (const name of ['Übersicht', 'Wiederherstellen', 'Protokoll', 'Einstellungen']) {
    await expect(page.getByRole('navigation').getByRole('link', { name })).toBeVisible();
  }
  await expect(page.getByRole('button', { name: 'Menü' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 800 });

  // 7. The log: one run, in order; opened, its steps.
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('heading', { name: 'Protokoll' })).toBeVisible();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs).toHaveCount(1);
  await expect(runs).toContainText('In Ordnung');
  await runs.getByRole('button', { expanded: false }).click();
  await expect(page.getByText('Dokumente \u2192 Lokale Platte: Backup begonnen')).toBeVisible();
  await shots(page, 'protokoll-offen');

  // 7b. „Nur Ordner" beside „Jetzt sichern" (21.12.2026): the menu names the three kinds; Docker and VMs have nothing
  // switched on and say so; the run of the folders alone ends in order, and the log names it by its kind.
  await page.getByRole('link', { name: 'Übersicht' }).click();
  await page.getByRole('button', { name: 'Nur einen Teil sichern' }).click();
  const part = page.getByRole('menu');
  await expect(part.getByRole('menuitem')).toHaveText([/^Nur Ordner$/, /^Nur Docker.*nichts eingeschaltet$/, /^Nur VMs.*nichts eingeschaltet$/]);
  await page.screenshot({ path: 'shots/uebersicht-teil-menue-1280.png', animations: 'disabled' });
  await part.getByRole('menuitem', { name: 'Nur Ordner' }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(runs).toHaveCount(2);
  await expect(runs.first()).toContainText('Von Hand \u00b7 Ordner');
  await expect(runs.first()).toContainText('In Ordnung', { timeout: 60_000 });

  // 8. The settings: the target can be reached and holds the backup.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  // The overall schedule stands above the targets, each target is one block with its lines.
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  const target = page.getByRole('listitem').filter({ hasText: 'Lokale Platte' });
  await expect(target).toContainText('erreichbar');
  await expect(target).not.toContainText('nicht erreichbar');
  await expect(target).toContainText('wie Gesamtzeitplan:');
  // The space used is a number, never the en dash.
  await expect(target).toContainText(/belegt \d/);
  await expect(target).not.toContainText('belegt \u2013');
  await shots(page, 'einstellungen');

  // Sign out, sign in: the overview with the folder.
  expect(streams).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Abmelden' }).click();
  await expect(page.getByRole('heading', { name: 'Anmelden' })).toBeVisible();
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort').fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible();
  // Etappe 12: a folder is chosen now and the browser still remembers nothing, so „Ordner“ is closed like the others;
  // its head keeps the count. A click opens it.
  await expect(groupToggle('Ordner')).toHaveAttribute('aria-expanded', 'false');
  await expect(groupToggle('Ordner')).toContainText('1 von 1 gesichert');
  await expect(page.getByRole('button', { name: 'Ordner hinzufügen' })).toHaveCount(0);
  await groupToggle('Ordner').click();
  // Nothing here depends on the time since the backup.
  await expect(row).toContainText('3 von 4 Unterordnern');
  await expect(folders.getByRole('heading', { name: 'In Ordnung 1' })).toBeVisible();
  // The browser remembers the click: after a reload „Ordner“ is open, the others are closed as before.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible();
  await expect(groupToggle('Ordner')).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toContainText('3 von 4 Unterordnern');
  await expect(groupToggle('Docker')).toHaveAttribute('aria-expanded', 'false');
  await expect(groupToggle('VMs')).toHaveAttribute('aria-expanded', 'false');

  // 9. Etappe 16: „Ordner auslassen …“ for a folder deeper than the subfolders. The demo has none, so one is made.
  const belege = path.join(process.env.UB_E2E_CONFIG_DIR!, 'first-backup', 'mnt', 'user', 'Dokumente', 'Steuer', 'Belege');
  fs.mkdirSync(belege, { recursive: true });
  const openRow = async (): Promise<void> => {
    const toggle = row.getByRole('button', { name: 'Dokumente', exact: true });
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  };
  await openRow();
  await row.getByRole('button', { name: 'Ordner auslassen …' }).click();
  const leave = page.getByRole('dialog', { name: 'Ordner auslassen' });
  // The subfolder deselected above (Downloads) is chosen from the start.
  await expect(leave.getByText('1 Ordner wird ausgelassen.')).toBeVisible();
  // Etappe 16: the sizes come from the backup of step 6; reading the state may take a moment. A folder shows its size
  // (a number with its unit) at the right of its row, as the description of its button.
  await expect(leave.getByText(/^Größen aus dem Backup vom /)).toBeVisible({ timeout: 90_000 });
  await expect(leave.getByRole('button', { name: 'Steuer', exact: true })).toHaveAccessibleDescription(/\d/);
  await leave.getByRole('button', { name: 'Steuer', exact: true }).click();
  await leave.getByRole('checkbox', { name: 'Belege auswählen' }).check();
  await expect(leave.getByText('2 Ordner werden ausgelassen.')).toBeVisible();
  await leave.getByRole('button', { name: 'Übernehmen' }).click();
  await expect(leave).toHaveCount(0);
  await expect(row.getByText('Ausgelassen in tieferen Ebenen:')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Steuer/Belege wieder sichern' })).toBeVisible();
  // The first level stays as it was, and all of it is still there after a reload.
  await expect(row).toContainText('3 von 4 Unterordnern');
  await page.reload();
  await openRow();
  await expect(row.getByRole('button', { name: 'Steuer/Belege wieder sichern' })).toBeVisible();
  await expect(row.getByLabel('Downloads')).not.toBeChecked();
  await row.getByRole('button', { name: 'Steuer/Belege wieder sichern' }).click();
  await expect(row.getByText('Ausgelassen in tieferen Ebenen:')).toHaveCount(0);
  await expect(row.getByLabel('Downloads')).not.toBeChecked();

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
