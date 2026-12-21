import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Download, Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';

// Wiederherstellen and Stände löschen with the real backup program: two states of „Dokumente" in the target
// <demo>/mnt/ziel, one file into a new folder, the older state back to the old place, the search, a download, one state
// deleted, the clean-up after it, the log. The demo folders lie in the folder of this spec's server
// (playwright.config.ts): the test changes and reads them directly, as the owner would in a terminal.

/** Both widths of the click-through: the wide layout, then the narrow one, then back. */
async function shots(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `shots/${name}-1280.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: `shots/${name}-390.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
}

/**
 * The next download the page starts, in itself or in a tab it opens: the link „Herunterladen" opens a new tab, and the
 * file comes there as an attachment.
 */
function nextDownload(page: Page): Promise<Download> {
  const context = page.context();
  return new Promise((resolve) => {
    const watchTab = (tab: Page): void => {
      tab.once('download', take);
    };
    const take = (download: Download): void => {
      context.off('page', watchTab);
      page.off('download', take);
      resolve(download);
    };
    context.on('page', watchTab);
    page.once('download', take);
  });
}

test('restore: two states, a file into a new folder, the older state to the old place, search, download, one state deleted, clean-up, the log', async ({ page, baseURL }) => {
  // Two backups, two restores, a download, a deletion and a clean-up, each with the real backup program.
  test.setTimeout(300_000);
  // The tab of the download included: the whole browser context is watched.
  const context = page.context();
  const foreign: string[] = [];
  context.on('request', (r) => { if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  // Every console error fails the run, a violation of the Content-Security-Policy among them.
  const consoleErrors: string[] = [];
  context.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  // The demo folder of this spec's server (playwright.config.ts: DEMO_DIR = <UB_E2E_CONFIG_DIR>/<name>).
  const demoDir = path.join(process.env.UB_E2E_CONFIG_DIR!, 'restore');
  const shares = path.join(demoDir, 'mnt', 'user');
  const documents = path.join(shares, 'Dokumente');
  // NFC, as the demo makes it.
  const sample = path.join(documents, 'Vertr\u00e4ge', 'beispiel-1.txt');
  const fotos2023 = path.join(shares, 'Fotos', '2023');
  const first = fs.readFileSync(sample, 'utf8');
  expect(first).toBe('Erste Beispieldatei im Ordner Vertr\u00e4ge.\n');
  const changed = `${first}Ge\u00e4ndert vor dem zweiten Backup.\n`;
  // The file on disk after the second backup: differs from both states, so no comparison can mistake it for a state.
  const live = `${changed}Ge\u00e4ndert nach dem zweiten Backup.\n`;

  // 1. Account, backup password, key; the target „Lokale Platte" in <demo>/mnt/ziel, the empty folder the demo makes.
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
  await page.getByLabel('Ich habe den Schl\u00fcssel gesichert.').check();
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await page.getByRole('button', { name: 'Ordner w\u00e4hlen' }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner w\u00e4hlen' });
  await picker.getByRole('button', { name: 'ziel', exact: true }).click();
  await expect(picker.getByText('ziel', { exact: true })).toHaveAttribute('aria-current', 'location');
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByLabel('Ordner', { exact: true })).toHaveText(/[\\/]mnt[\\/]ziel$/);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });

  // 2. The folder „Dokumente" with all its subfolders.
  const folders = page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzuf\u00fcgen' }) });
  await folders.getByRole('button', { name: 'Ordner hinzuf\u00fcgen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzuf\u00fcgen' });
  await adding.getByRole('button', { name: 'Dokumente', exact: true }).click();
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  // „Diesen Ordner nehmen" adds it at once; „Fertig" only closes.
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugef\u00fcgt' })).toBeVisible({ timeout: 30_000 });
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0);
  await expect(folders.getByRole('listitem').filter({ hasText: 'Dokumente' })).toContainText('wartet auf das erste Backup');

  // 3. „Jetzt sichern" twice, with Verträge/beispiel-1.txt changed in between: two states, the older one with the first
  // text, the newer one with the changed text.
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 60_000 });
  fs.appendFileSync(sample, 'Ge\u00e4ndert vor dem zweiten Backup.\n');
  expect(fs.readFileSync(sample, 'utf8')).toBe(changed);
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('heading', { name: 'Protokoll' })).toBeVisible();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  // The live stream brings the second run, should the page have loaded before it was queued.
  await expect(runs).toHaveCount(2, { timeout: 30_000 });
  // The newest first: the second backup.
  await expect(runs.first()).toContainText('In Ordnung', { timeout: 60_000 });
  await expect(runs.nth(1)).toContainText('In Ordnung');
  fs.appendFileSync(sample, 'Ge\u00e4ndert nach dem zweiten Backup.\n');
  expect(fs.readFileSync(sample, 'utf8')).toBe(live);

  // 4. The page „Wiederherstellen": „Dokumente" from „Lokale Platte", two states, the newest chosen.
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  await expect(page.getByRole('heading', { name: 'Wiederherstellen' })).toBeVisible();
  const what = page.getByLabel('Was', { exact: true });
  const from = page.getByLabel('Von', { exact: true });
  const stateChoice = page.getByLabel('Stand', { exact: true });
  await expect(what.locator('option:checked')).toHaveText('Dokumente');
  await expect(from.locator('option:checked')).toHaveText('Lokale Platte');
  // The first opening of the target asks the backup program.
  await expect(stateChoice.locator('option')).toHaveCount(2, { timeout: 30_000 });
  // The ids of both states, newest first: what the deletion below must leave and take.
  const [newestId, olderId] = await stateChoice.locator('option').evaluateAll((options) => options.map((one) => (one as unknown as { value: string }).value));
  expect(newestId).toMatch(/^[0-9a-f]{64}$/);
  expect(olderId).toMatch(/^[0-9a-f]{64}$/);
  expect(olderId).not.toBe(newestId);
  await expect(stateChoice).toHaveValue(newestId!);
  await expect(page.getByText(/ \u00b7 einer von 2 St\u00e4nden in Lokale Platte$/)).toBeVisible();

  // 5. Into „Verträge", beispiel-1.txt ticked, „In einen anderen Ordner …" to <demo>/mnt/user/Fotos/2023.
  await page.getByRole('button', { name: 'Vertr\u00e4ge', exact: true }).click({ timeout: 30_000 });
  await expect(page.locator('.rs-trail').getByText('Vertr\u00e4ge', { exact: true })).toHaveAttribute('aria-current', 'location');
  await page.getByRole('checkbox', { name: 'beispiel-1.txt', exact: true }).check();
  const bar = page.getByRole('group', { name: '1 ausgew\u00e4hlt' });
  await expect(bar).toBeVisible();
  await shots(page, 'wiederherstellen');
  await bar.getByRole('button', { name: 'In einen anderen Ordner \u2026' }).click();
  const toFolder = page.getByRole('dialog', { name: 'In einen anderen Ordner' });
  // The dialog says how the new folder will be named, as the browser works it out; the exact name is the server's.
  const intro = toFolder.getByText(/^W\u00e4hle einen Ordner\. Die App legt darin einen neuen Ordner an, /);
  await expect(intro).toHaveText(
    /^W\u00e4hle einen Ordner\. Die App legt darin einen neuen Ordner an, benannt nach dem Ordner und dem Stand, etwa \u201eDokumente \(Stand \d{4}-\d\d-\d\d \d\d-\d\d\)\u201c, und holt alles dort hinein\. Wie er genau hei\u00dft, steht danach im Protokoll\.$/,
  );
  const shownName = /\u201e(.+)\u201c/.exec((await intro.textContent()) ?? '')?.[1] ?? '';
  await toFolder.getByRole('button', { name: 'user', exact: true }).click();
  await toFolder.getByRole('button', { name: 'Fotos', exact: true }).click();
  await toFolder.getByRole('button', { name: '2023', exact: true }).click();
  await expect(toFolder.getByText('2023', { exact: true })).toHaveAttribute('aria-current', 'location');
  await shots(page, 'dialog-anderer-ordner');
  await toFolder.getByRole('button', { name: 'Zur\u00fcckholen', exact: true }).click();
  await expect(toFolder).toHaveCount(0);
  // The run makes the folder at the real path of the chosen one; its result comes from the run's steps and names it.
  await expect(page.getByText(/^Fertig: 1 Datei nach .+ zur\u00fcckgeholt\.$/)).toBeVisible({ timeout: 90_000 });
  // The one new folder in Fotos/2023, as the disk has it; nothing else changed there.
  const made = fs.readdirSync(fotos2023).filter((name) => name !== 'beispiel-1.txt' && name !== 'beispiel-2.txt');
  expect(made).toHaveLength(1);
  const newName = made[0]!;
  expect(newName).toMatch(/^Dokumente \(Stand \d{4}-\d\d-\d\d \d\d-\d\d\)$/);
  // Browser and server share the time zone here, and no folder had the name: the dialog's example is the name.
  expect(newName).toBe(shownName);
  const newFolder = path.join(fs.realpathSync.native(fotos2023), newName);
  await expect(page.getByText(`Fertig: 1 Datei nach ${newFolder} zur\u00fcckgeholt.`, { exact: true })).toBeVisible();
  // Only the ticked file came back, with the text of the newer state.
  expect(fs.readdirSync(newFolder)).toEqual(['Vertr\u00e4ge']);
  expect(fs.readdirSync(path.join(newFolder, 'Vertr\u00e4ge'))).toEqual(['beispiel-1.txt']);
  expect(fs.readFileSync(path.join(newFolder, 'Vertr\u00e4ge', 'beispiel-1.txt'), 'utf8')).toBe(changed);
  // The original stays as it is.
  expect(fs.readFileSync(sample, 'utf8')).toBe(live);

  // 6. The older state, beispiel-1.txt „An den alten Platz …": the file is there in another version. First „Behalten"
  // (the default): nothing is written, the file is named as kept. Then „Ersetzen".
  // The place as the server names it: the folder's path as it was added (folderToBackUp keeps the written path, and
  // originalPlace resolves the state's path below the shares as written), not a real path as for a new folder.
  await stateChoice.selectOption(olderId!);
  await expect(stateChoice).toHaveValue(olderId!);
  await page.getByRole('button', { name: 'Vertr\u00e4ge', exact: true }).click({ timeout: 30_000 });
  await page.getByRole('checkbox', { name: 'beispiel-1.txt', exact: true }).check();
  await bar.getByRole('button', { name: 'An den alten Platz \u2026' }).click();
  const original = page.getByRole('dialog', { name: 'Zur\u00fcck an den alten Platz' });
  const keep = original.getByRole('radio', { name: 'Behalten. Nur Fehlendes zur\u00fcckholen.' });
  await expect(original.getByRole('listitem').filter({ hasText: /^1 Datei gibt es dort in einer anderen Fassung:/ })).toBeVisible({ timeout: 60_000 });
  await expect(keep).toBeChecked();
  await original.getByRole('button', { name: 'Zur\u00fcckholen', exact: true }).click();
  await expect(original).toHaveCount(0);
  await expect(page.getByText(`Fertig: 0 Dateien nach ${documents} zur\u00fcckgeholt, 1 behalten.`, { exact: true })).toBeVisible({ timeout: 90_000 });
  expect(fs.readFileSync(sample, 'utf8')).toBe(live);

  // The same file once more, now with „Ersetzen".
  await bar.getByRole('button', { name: 'An den alten Platz \u2026' }).click();
  await expect(original.getByText(/^1 Datei aus \u201eDokumente\u201c, Stand vom /)).toBeVisible();
  // The preview of the server, at the place as it checked it.
  // The sentence stands in a list item, with the list of the files below it in the same item.
  const other = original.getByRole('listitem').filter({ hasText: /^1 Datei gibt es dort in einer anderen Fassung:/ });
  await expect(other).toBeVisible({ timeout: 60_000 });
  await expect(other.getByRole('listitem')).toHaveText([/^Vertr\u00e4ge\/beispiel-1\.txt dort: /]);
  await expect(original.getByText(`nach ${documents}, alles an seinen Platz darin.`, { exact: true })).toBeVisible();
  await expect(original.getByText('Keine fehlt dort.', { exact: true })).toBeVisible();
  await expect(original.getByText('Keine ist schon genau so da.', { exact: true })).toBeVisible();
  await expect(original.getByText('Vertr\u00e4ge/beispiel-1.txt', { exact: true })).toBeVisible();
  // „Behalten" is the default again; „Ersetzen" only when chosen.
  await expect(keep).toBeChecked();
  const replace = original.getByRole('radio', {
    name: /^Durch die Fassung vom \d\d\.\d\d\.\d{4} ersetzen\. Die jetzige Fassung ist danach weg, au\u00dfer sie steckt in einem sp\u00e4teren Stand\.$/,
  });
  await replace.check();
  await expect(replace).toBeChecked();
  await expect(
    original.getByText('Ersetzt wird genau, was hier steht. Hat sich dort bis zum Start etwas ge\u00e4ndert, ersetzt die App nichts und sagt es dir.'),
  ).toBeVisible();
  await shots(page, 'dialog-alter-platz');
  await original.getByRole('button', { name: 'Zur\u00fcckholen', exact: true }).click();
  await expect(original).toHaveCount(0);
  await expect(page.getByText(`Fertig: 1 Datei nach ${documents} zur\u00fcckgeholt.`, { exact: true })).toBeVisible({ timeout: 90_000 });
  // The text of the older state is back at its place; the copy in the new folder is untouched.
  expect(fs.readFileSync(sample, 'utf8')).toBe(first);
  expect(fs.readFileSync(path.join(newFolder, 'Vertr\u00e4ge', 'beispiel-1.txt'), 'utf8')).toBe(changed);

  // 7. The search in the older state: „beispiel" finds the two sample files of each of the four subfolders.
  await page.getByLabel('Suchen in diesem Stand').fill('beispiel');
  await expect(page.getByText(/^8 Treffer in \u201eDokumente\u201c, Stand vom /)).toBeVisible({ timeout: 30_000 });
  const hit = page.getByRole('checkbox', { name: 'Vertr\u00e4ge/beispiel-1.txt', exact: true });
  // Ticked from the hits alone: nothing else is ticked, so the bar comes with this one tick and goes without it.
  await hit.setChecked(false);
  await expect(bar).toHaveCount(0);
  await hit.check();
  await expect(bar).toBeVisible();
  await shots(page, 'wiederherstellen-suche');

  // 8. „Herunterladen": the browser's click gives the file of the older state, under its own name.
  const downloading = nextDownload(page);
  await bar.getByRole('link', { name: 'Herunterladen' }).click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  expect(download.suggestedFilename()).toBe('beispiel-1.txt');
  expect(fs.readFileSync(await download.path())).toEqual(Buffer.from(first, 'utf8'));
  // The tab the link opened has nothing to show once the file has come.
  for (const tab of context.pages()) if (tab !== page) await tab.close();

  // 9. „Stände löschen …": the older state ticked, „Weiter", the name, a wrong password, then the right one.
  await page.getByRole('button', { name: 'St\u00e4nde l\u00f6schen \u2026' }).click();
  const deleting = page.getByRole('dialog', { name: 'St\u00e4nde l\u00f6schen: \u201eDokumente\u201c in Lokale Platte' });
  await expect(deleting.getByText('Hak an, welche St\u00e4nde weg sollen.')).toBeVisible();
  await expect(deleting.getByRole('checkbox')).toHaveCount(2);
  // The newest is marked as such; the other one is the older state.
  const older = deleting.getByRole('listitem').filter({ hasNotText: 'der neueste' });
  await expect(older).toHaveCount(1);
  const olderTime = (await older.locator('.cb-label').textContent()) ?? '';
  expect(olderTime).toMatch(/^[A-Z][a-z] \d\d\.\d\d\.\d{4} \d\d:\d\d$/);
  await older.getByRole('checkbox').check();
  await expect(deleting.getByText('1 von 2 ausgew\u00e4hlt. Danach bleibt 1 Stand in Lokale Platte.')).toBeVisible();
  await deleting.getByRole('button', { name: 'Weiter' }).click();
  await expect(deleting.getByText('Wirklich l\u00f6schen?')).toBeVisible({ timeout: 30_000 });
  await expect(
    deleting.getByText('Dieser Stand von \u201eDokumente\u201c in Lokale Platte ist danach endg\u00fcltig weg:', { exact: true }),
  ).toBeVisible();
  // The time the server read for the ticked state.
  await expect(deleting.getByRole('listitem')).toHaveText([olderTime]);
  await expect(
    deleting.getByText(
      'Andere Ziele und andere Ordner bleiben unber\u00fchrt. In Lokale Platte bleibt 1 Stand. Den Platz gibt die App beim n\u00e4chsten Aufr\u00e4umen in Lokale Platte frei.',
      { exact: true },
    ),
  ).toBeVisible();
  const submit = deleting.getByRole('button', { name: 'Endg\u00fcltig l\u00f6schen' });
  // Locked until the name and a password are typed (aria-disabled, so it stays focusable).
  await expect(submit).toHaveAttribute('aria-disabled', 'true');
  await deleting.getByLabel('Tippe zur Best\u00e4tigung den Namen ein:').fill('Dokumente');
  await deleting.getByLabel('Dein Passwort f\u00fcr die App:').fill('falsches-passwort');
  await expect(submit).not.toHaveAttribute('aria-disabled', 'true');
  await shots(page, 'dialog-staende-loeschen');
  await submit.click();
  await expect(deleting.getByRole('alert')).toHaveText('Das Passwort stimmt nicht.', { timeout: 30_000 });
  // Nothing was deleted: still two states on the page.
  await expect(stateChoice.locator('option')).toHaveCount(2);
  await deleting.getByLabel('Dein Passwort f\u00fcr die App:').fill('langes-passwort-1');
  await submit.click();
  await expect(deleting.getByRole('status').filter({ hasText: /gel\u00f6scht/ })).toHaveText(
    '1 Stand gel\u00f6scht. Den Platz gibt die App beim n\u00e4chsten Aufr\u00e4umen in Lokale Platte frei (nach dem n\u00e4chsten Backup dorthin, '
      + 'wenn das Aufr\u00e4umen f\u00e4llig ist), oder sofort mit \u201aJetzt aufr\u00e4umen\u2018 in den Einstellungen.',
    { timeout: 60_000 },
  );
  // The button below the sentence; the cross beside the title bears the same name.
  await deleting.getByText('Schlie\u00dfen', { exact: true }).click();
  await expect(deleting).toHaveCount(0);
  // The list reloads by itself. The state shown was the deleted one: the page says so and shows nothing of it, and
  // „Stand“ offers the one state left beside the empty choice.
  await expect(page.getByText('Den gew\u00e4hlten Stand gibt es nicht mehr. W\u00e4hle einen anderen Stand.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(stateChoice).toHaveValue('');
  await expect(page.getByLabel('Suchen in diesem Stand')).toHaveCount(0);
  // The two states run seconds apart and often bear the same label: the ids tell which one went. The older is gone,
  // the newer is left.
  expect(await stateChoice.locator('option').evaluateAll((options) => options.map((one) => (one as unknown as { value: string }).value)))
    .toEqual(['', newestId]);
  await stateChoice.selectOption(newestId!);
  await expect(page.getByText(/ \u00b7 der einzige Stand in Lokale Platte$/)).toBeVisible();
  // And by content: the state left holds the text of the second backup (the deleted one held the first text).
  await page.getByRole('button', { name: 'Vertr\u00e4ge', exact: true }).click({ timeout: 30_000 });
  await page.getByRole('checkbox', { name: 'beispiel-1.txt', exact: true }).check();
  const downloadingLeft = nextDownload(page);
  await bar.getByRole('link', { name: 'Herunterladen' }).click();
  const left = await downloadingLeft;
  expect(await left.failure()).toBeNull();
  expect(fs.readFileSync(await left.path())).toEqual(Buffer.from(changed, 'utf8'));
  for (const tab of context.pages()) if (tab !== page) await tab.close();

  // The old place is gone on disk: „An den alten Platz …" with the whole folder says so, and the run makes it anew.
  await page.getByRole('checkbox', { name: 'beispiel-1.txt', exact: true }).uncheck();
  await page.locator('.rs-trail').getByRole('button', { name: 'Dokumente', exact: true }).click();
  fs.rmSync(documents, { recursive: true });
  await page.getByRole('checkbox', { name: 'Alles ausw\u00e4hlen' }).check();
  const all = page.getByRole('group', { name: '5 ausgew\u00e4hlt' });
  await all.getByRole('button', { name: 'An den alten Platz \u2026' }).click();
  await expect(original.getByText(/^Alles aus \u201eDokumente\u201c, Stand vom /)).toBeVisible();
  await expect(
    original.getByText(`Den Ordner ${documents} gibt es nicht mehr. Die App legt ihn neu an, mit Besitzer und Rechten des Ordners dar\u00fcber.`, { exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await original.getByRole('button', { name: 'Zur\u00fcckholen', exact: true }).click();
  await expect(original).toHaveCount(0);
  // The nine files of the demo folder: liesmich.txt and two in each of the four subfolders.
  await expect(page.getByText(`Fertig: 9 Dateien nach ${documents} zur\u00fcckgeholt.`, { exact: true })).toBeVisible({ timeout: 90_000 });
  expect(fs.readdirSync(documents).sort()).toEqual(['Downloads', 'Scans', 'Steuer', 'Vertr\u00e4ge', 'liesmich.txt'].sort());
  expect(fs.readFileSync(sample, 'utf8')).toBe(changed);

  // 10. „Jetzt aufräumen" in the settings: it cleans up without asking „Trotzdem aufräumen", because the expected number
  // of states went down with the deleted one (F15).
  await page.getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
  const target = page.getByRole('listitem').filter({ hasText: 'Lokale Platte' });
  await target.getByRole('button', { name: 'Jetzt aufr\u00e4umen' }).click();
  const pruning = page.getByRole('dialog', { name: '\u201eLokale Platte\u201c jetzt aufr\u00e4umen?' });
  await pruning.getByRole('button', { name: 'Jetzt aufr\u00e4umen' }).click();
  // States found missing would keep the dialog open with „Trotzdem aufräumen".
  await expect(pruning).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Trotzdem aufr\u00e4umen' })).toHaveCount(0);

  // 11. The log: the clean-up, four restores, two downloads, the deletion of a state (never „Backups löschen"), the
  // two backups.
  await page.getByRole('link', { name: 'Protokoll' }).click();
  await expect(page.getByRole('heading', { name: 'Protokoll' })).toBeVisible();
  await expect(runs).toHaveCount(10);
  const cleanUp = runs.first();
  await expect(cleanUp.getByRole('cell', { name: 'Aufr\u00e4umen', exact: true })).toBeVisible();
  await expect(cleanUp).toContainText('In Ordnung', { timeout: 60_000 });
  await cleanUp.getByRole('button', { expanded: false }).click();
  await expect(cleanUp.getByText(/^Aufger\u00e4umt: /)).toBeVisible();
  const titled = (title: string) => runs.filter({ has: page.getByRole('cell', { name: title, exact: true }) });
  await expect(titled('Wiederherstellen \u00b7 Dokumente')).toHaveCount(4);
  for (const run of await titled('Wiederherstellen \u00b7 Dokumente').all()) await expect(run).toContainText('In Ordnung');
  await expect(titled('Herunterladen \u00b7 Dokumente')).toHaveCount(2);
  for (const run of await titled('Herunterladen \u00b7 Dokumente').all()) await expect(run).toContainText('In Ordnung');
  const deletion = titled('St\u00e4nde l\u00f6schen \u00b7 Dokumente');
  await expect(deletion).toHaveCount(1);
  await expect(deletion).toContainText('In Ordnung');
  await deletion.getByRole('button', { expanded: false }).click();
  await expect(deletion.getByText(`Dokumente \u2192 Lokale Platte: Stand vom ${olderTime} gel\u00f6scht.`, { exact: true })).toBeVisible();
  await expect(runs.filter({ hasText: 'Backups l\u00f6schen' })).toHaveCount(0);
  await expect(titled('Von Hand \u00b7 alles')).toHaveCount(2);
  await shots(page, 'protokoll-wiederherstellen');

  expect(foreign).toEqual([]);
  // The only one: the browser's own note on the answer to the wrong password.
  const wrongPassword = new RegExp(
    `^Failed to load resource: the server responded with a status of 401 \\(Unauthorized\\) \\[${baseURL!.replace(/[.]/g, '\\.')}`
      + '/api/restore/targets/[^/]+/folders/[^/]+/states/delete\\]$',
  );
  expect(consoleErrors.filter((line) => !wrongPassword.test(line))).toEqual([]);
  expect(consoleErrors.filter((line) => wrongPassword.test(line))).toHaveLength(1);
});
