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

const pad = (n: number) => String(n).padStart(2, '0');

test('schedule and retention: a daily schedule, a scheduled run that removes the older state, catching up, removing with the backups, cleaning up', async ({ page, baseURL }) => {
  // The scheduled run waits for the next full minute and the scheduler's tick (30 s); the backup program is the real one.
  test.setTimeout(300_000);
  const foreign: string[] = [];
  page.on('request', (r) => { if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  // Every console error fails the run, a violation of the Content-Security-Policy among them.
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  // 1. Account, backup password, key and target as in first-backup.spec.ts; then the folder „Dokumente".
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
  await picker.getByRole('button', { name: 'user', exact: true }).click();
  await picker.getByRole('button', { name: 'Medien', exact: true }).click();
  await picker.getByRole('button', { name: 'Neuer Ordner' }).click();
  await picker.getByLabel('Name des neuen Ordners').fill('unraid-backup');
  await picker.getByRole('button', { name: 'Anlegen', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });

  const folders = page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });
  await folders.getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  await adding.getByRole('button', { name: 'Dokumente', exact: true }).click();
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  // „Diesen Ordner nehmen" adds it at once; „Fertig" only closes.
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugef\u00fcgt' })).toBeVisible({ timeout: 30_000 });
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0);
  const row = folders.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Dokumente', exact: true }) });
  await expect(row).toContainText('wartet auf das erste Backup');

  // 2. The settings: the numbers of the target, then the overall schedule daily at the first full minute at least 60
  // seconds ahead. Only one monthly state stays, so the scheduled run removes the state of \u201eJetzt sichern\u201c even when
  // midnight lies between the two (it fails only at the turn of a month, when the two states belong to different months).
  // The due time is worked out last, after the slow list of the targets, so it cannot pass before \u201eJetzt sichern\u201c.
  // Timing limit: in the repeated hour of the autumn time change, `nextDue` returns the next day for a time that
  // has already come once, so this test would fail then.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();

  // The numbers of the target: \u201eWann und wie lange\u201c, the first \u201eändern\u201c of its block.
  const setTarget = page.getByRole('listitem').filter({ hasText: 'Lokale Platte' });
  // The page first shows the list it had before the folder was added and asks the backup program again, which takes a
  // few seconds. Only the fresh list names the folder, and only then the dialog knows that a folder follows the target's
  // numbers: wait for it, or the save below asks or does not ask by chance.
  await expect(setTarget).toContainText('Genutzt von: Dokumente', { timeout: 30_000 });
  // The target follows the overall schedule, by hand so far; the head of the overview shows below that it follows its time.
  await expect(setTarget).toContainText('Zeitplan wie Gesamtzeitplan: nur von Hand');
  // The numbers have a line and a window of their own, apart from the schedule (20.12.2026).
  await setTarget.locator('.st-line', { hasText: 'Aufbewahrung:' }).getByRole('button', { name: 'ändern' }).click();
  const dialog = page.getByRole('dialog', { name: 'Lokale Platte: Aufbewahrung' });
  await expect(dialog.getByRole('heading', { name: 'Für das ganze Ziel', exact: true })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: /^Wie der Gesamtzeitplan/ })).toHaveCount(0);
  // The defaults of the retention are 7, 4 and 12.
  await expect(dialog.getByLabel('Tägliche Stände')).toHaveValue('7');
  await expect(dialog.getByLabel('Wöchentliche Stände')).toHaveValue('4');
  await expect(dialog.getByLabel('Monatliche Stände')).toHaveValue('12');
  await dialog.getByLabel('Tägliche Stände').fill('0');
  await dialog.getByLabel('Wöchentliche Stände').fill('0');
  await dialog.getByLabel('Monatliche Stände').fill('1');
  await shots(page, 'dialog-bereich');
  await dialog.getByRole('button', { name: 'Speichern' }).click();
  // Smaller numbers ask first when a folder follows the target's numbers: „Dokumente" does.
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: 'Ja, speichern' }).click();
  await expect(dialog).toHaveCount(0);
  // The list asks the backup program for every target again; with the real one that takes a few seconds.
  await expect(setTarget).toContainText('Aufbewahrung: 0 tägliche, 0 wöchentliche, 1 monatliche Stände', { timeout: 30_000 });

  const due = new Date(Math.ceil((Date.now() + 60_000) / 60_000) * 60_000);
  const clock = `${pad(due.getHours())}:${pad(due.getMinutes())}`;
  await page.locator('.st-overall').getByRole('button', { name: 'ändern' }).click();
  const overall = page.getByRole('dialog', { name: 'Gesamtzeitplan' });
  await expect(overall.getByRole('radio', { name: 'Nur von Hand' })).toBeChecked();
  await overall.getByRole('radio', { name: 'Täglich' }).check();
  await overall.getByLabel('Uhrzeit').fill(clock);
  await expect(overall).toContainText('Gilt für: Lokale Platte');
  await shots(page, 'dialog-gesamtzeitplan');
  await overall.getByRole('button', { name: 'Speichern' }).click();
  await expect(overall).toHaveCount(0);
  await expect(page.locator('.st-overall')).toContainText(`täglich ${clock}`);

  // The head of the folders area names the target and its rhythm.
  await page.getByRole('link', { name: 'Übersicht' }).click();
  await expect(folders.getByText(`Lokale Platte täglich ${clock}`)).toBeVisible();

  // 3. „Jetzt sichern": the next backup is the due time, today or, past midnight, tomorrow.
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 60_000 });
  // Timing limit: if more than 60 s pass between computing the due time and this check, the scheduled run joins
  // and the next backup is already tomorrow, so „heute" would fail.
  const next = page.locator('dt', { hasText: 'Nächstes Backup' }).locator('xpath=following-sibling::dd[1]');
  // The next backup names the target it is due in.
  await expect(next).toHaveText(`${due.getDate() === new Date().getDate() ? 'heute' : 'morgen'} ${clock} · Lokale Platte`);

  // 4. The log: within 200 seconds a second run, begun by the schedule, and it removes the older state.
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('heading', { name: 'Protokoll' })).toBeVisible();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  const scheduled = runs.filter({ hasText: 'Zeitplan' });
  await expect(scheduled).toHaveCount(1, { timeout: 200_000 });
  await expect(scheduled).toContainText('In Ordnung', { timeout: 60_000 });
  await scheduled.getByRole('button', { expanded: false }).click();
  await expect(scheduled).toContainText('Dokumente \u2192 Lokale Platte: 1 alter Stand entfernt. Den Speicherplatz gibt das Aufräumen frei.');
  await expect(scheduled).toContainText('Zeitplan · Lokale Platte');
  // A target never cleaned up is due at once: the run of „Jetzt sichern" cleaned it up, so the scheduled one does not.
  await expect(scheduled).not.toContainText('Aufgeräumt');
  const byHand = runs.filter({ hasText: 'Von Hand' });
  await expect(byHand).toHaveCount(1);
  await expect(byHand).toContainText('Von Hand · alles');
  await byHand.getByRole('button', { expanded: false }).click();
  await expect(byHand).toContainText('Aufgeräumt: Am Ziel \u201eLokale Platte\u201c wurde nichts frei');
  await shots(page, 'protokoll-zeitplan');

  // 5. The settings: catching up is on; off, and after a reload it is still off.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Zeitplan', level: 2 })).toBeVisible();
  const catchUp = page.getByRole('switch', { name: 'Verpasste Backups nachholen' });
  await expect(catchUp).toHaveAttribute('aria-checked', 'true');
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/settings/general') && r.request().method() === 'PUT');
  await catchUp.click();
  expect((await saved).status()).toBe(204);
  await expect(catchUp).toHaveAttribute('aria-checked', 'false');
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Verpasste Backups nachholen' })).toHaveAttribute('aria-checked', 'false');

  // 6. Remove the folder with „Backups löschen": the name is typed, the one state that is left goes.
  await page.getByRole('link', { name: 'Übersicht' }).click();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Dokumente' }).click();
  await folders.getByRole('button', { name: 'Entfernen', exact: true }).click();
  const removing = page.getByRole('dialog', { name: '\u201eDokumente\u201c entfernen?' });
  await removing.getByRole('radio', { name: 'Backups löschen' }).check();
  const submit = removing.getByRole('button', { name: 'Entfernen und Backups löschen' });
  // Locked until the name is typed exactly (aria-disabled, so it stays focusable).
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await removing.getByLabel('Name des Ordners').fill('Dokumente');
  await expect(submit).not.toHaveAttribute('aria-disabled', 'true');
  await shots(page, 'dialog-entfernen');
  await submit.click();
  await expect(page.getByText('Noch keine Ordner ausgewählt.')).toBeVisible({ timeout: 60_000 });

  await page.getByRole('link', { name: 'Protokoll' }).click();
  const deletion = runs.filter({ hasText: 'Backups löschen' });
  await expect(deletion).toHaveCount(1);
  await expect(deletion).toContainText('In Ordnung');
  await deletion.getByRole('button', { expanded: false }).click();
  await expect(deletion).toContainText('Dokumente \u2192 Lokale Platte: 1 Stand gelöscht. Den Speicherplatz gibt das Aufräumen frei.');

  // 7. „Jetzt aufräumen" in the settings frees what the deletion left, as an entry of its own in the log.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  // Each target is one card of the list on the page (Etappe 11: the timeline of „Zeitplan" names targets in list items
  // of its own, so the card is found by its data-target-id).
  const target = page.locator('li[data-target-id]').filter({ hasText: 'Lokale Platte' });
  await target.getByRole('button', { name: 'Jetzt aufräumen' }).click();
  const pruning = page.getByRole('dialog', { name: '\u201eLokale Platte\u201c jetzt aufräumen?' });
  await expect(pruning).toContainText('Sind nur wenige Stände entfernt worden, wird dabei oft noch nichts frei.');
  await shots(page, 'dialog-aufraeumen');
  // The clean-up records the minute it began; it begins after this click and before its entry has a result.
  const asked = new Date();
  await pruning.getByRole('button', { name: 'Jetzt aufräumen' }).click();
  await expect(pruning).toHaveCount(0, { timeout: 30_000 });
  await page.getByRole('link', { name: 'Protokoll' }).click();
  // The first row: filtering by „Aufräumen" would also find the opened deletion, whose text now holds that word.
  const cleanUp = runs.first();
  await expect(cleanUp.getByRole('cell', { name: 'Aufräumen', exact: true })).toBeVisible();
  await expect(cleanUp).toContainText('In Ordnung', { timeout: 60_000 });
  const done = new Date();
  await cleanUp.getByRole('button', { expanded: false }).click();
  await expect(cleanUp).toContainText(/Aufgeräumt: \d.* frei geworden am Ziel \u201eLokale Platte\u201c/);
  await shots(page, 'protokoll-aufraeumen');
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  const minutes = new Set<string>();
  for (let t = Math.floor(asked.getTime() / 60_000); t <= Math.floor(done.getTime() / 60_000); t++) {
    const at = new Date(t * 60_000);
    minutes.add(`heute ${pad(at.getHours())}:${pad(at.getMinutes())}`);
  }
  await expect(target).toContainText(new RegExp([...minutes].join('|')));

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('schedule-retention: docker of its own in the target window, the question names the containers, the card and the head say it', async ({ page, baseURL }) => {
  // Etappe 9: a schedule and numbers per kind. Nextcloud is backed up once (the real backup program), so Docker has a
  // state in „Lokale Platte“; then the window of the target gives Docker its own Sunday 04:00 and numbers smaller than
  // the target's. It runs after the test above on the same server and signs in to the account that one made.
  test.setTimeout(300_000);
  const foreign: string[] = [];
  page.on('request', (r) => { if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Anmelden' })).toBeVisible();
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Anmelden' }).click();

  // 1. Nextcloud on and backed up once: Docker has a state in the target.
  const docker = page.locator('section', { has: page.getByRole('heading', { name: 'Docker' }) });
  await expect(docker.getByRole('list', { name: 'Docker' })).toBeVisible({ timeout: 30_000 });
  const nextcloud = docker.getByRole('button', { name: 'Nextcloud', exact: true });
  await nextcloud.click();
  await docker.getByRole('switch', { name: 'Nextcloud sichern' }).click();
  await expect(docker.getByRole('switch', { name: 'Nextcloud sichern' })).toHaveAttribute('aria-checked', 'true');
  await docker.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 120_000 });

  // 2. The settings: the numbers of the target back to 7, 4 and 12 (the test above left 0, 0 and 1), so Docker's own can be smaller.
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  // The card of the target (the timeline of „Zeitplan" names it in list items of its own).
  const target = page.locator('li[data-target-id]').filter({ hasText: 'Lokale Platte' });
  await expect(target).toContainText('Genutzt von: Nextcloud', { timeout: 30_000 });
  const numbersLine = target.locator('.st-line', { hasText: 'Aufbewahrung:' });
  await numbersLine.getByRole('button', { name: 'ändern' }).click();
  const dialog = page.getByRole('dialog', { name: 'Lokale Platte: Aufbewahrung' });
  await dialog.getByLabel('Tägliche Stände', { exact: true }).first().fill('7');
  await dialog.getByLabel('Wöchentliche Stände', { exact: true }).first().fill('4');
  await dialog.getByLabel('Monatliche Stände', { exact: true }).first().fill('12');
  await dialog.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(target).toContainText('Aufbewahrung: 7 tägliche, 4 wöchentliche, 12 monatliche Stände', { timeout: 30_000 });

  // 3. Docker of its own: Sundays at 04:00 and 4, 4 and 6; smaller numbers ask first and name the container.
  // First the schedule, in its own window (the first „ändern“ of the card); it asks nothing.
  await target.getByRole('button', { name: 'ändern' }).first().click();
  const when = page.getByRole('dialog', { name: 'Lokale Platte: Zeitplan' });
  await expect(when.getByRole('heading', { name: 'Eigens für Ordner, Docker oder VMs' })).toBeVisible();
  const whenPart = when.getByRole('region', { name: 'Docker', exact: true });
  await expect(whenPart.getByRole('radio', { name: 'Wie das Ziel' })).toHaveCount(1);
  await whenPart.getByRole('radio', { name: 'Eigener', exact: true }).check();
  await whenPart.getByRole('radio', { name: 'An bestimmten Wochentagen' }).check();
  await whenPart.getByRole('checkbox', { name: 'Sonntag' }).check();
  await whenPart.getByLabel('Uhrzeit').fill('04:00');
  await when.getByRole('button', { name: 'Speichern', exact: true }).click();
  await expect(when).toHaveCount(0, { timeout: 30_000 });
  await expect(target).toContainText('Zeitplan für Docker: sonntags 04:00', { timeout: 30_000 });
  // Then the numbers, in theirs.
  await numbersLine.getByRole('button', { name: 'ändern' }).click();
  await expect(dialog.getByRole('heading', { name: 'Eigens für Ordner, Docker oder VMs' })).toBeVisible();
  const part = dialog.getByRole('region', { name: 'Docker', exact: true });
  await expect(part.getByRole('radio', { name: 'Wie das Ziel' })).toHaveCount(1);
  await part.getByRole('radio', { name: 'Eigene', exact: true }).check();
  await part.getByLabel('Tägliche Stände').fill('4');
  await part.getByLabel('Wöchentliche Stände').fill('4');
  await part.getByLabel('Monatliche Stände').fill('6');
  // The picture of the long window at 375 px (U2): the viewport as high as the window.
  await page.setViewportSize({ width: 375, height: 2600 });
  await page.screenshot({ path: 'shots/dialog-ziel-arten-375.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await dialog.getByRole('button', { name: 'Speichern', exact: true }).click();
  const asking = dialog.getByRole('alert');
  await expect(asking).toBeVisible();
  await expect(asking).toContainText('Nextcloud');
  await dialog.getByRole('button', { name: 'Ja, speichern' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  // 4. The card names the line of Docker; the head of the area on the overview names the Sunday.
  await expect(target).toContainText('Aufbewahrung für Docker: 4 tägliche, 4 wöchentliche, 6 monatliche Stände', { timeout: 30_000 });
  await expect(target).toContainText('Zeitplan für Docker: sonntags 04:00');
  await page.getByRole('link', { name: 'Übersicht' }).click();
  await expect(docker.getByText('Lokale Platte sonntags 04:00')).toBeVisible();

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
