import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { finishAssistant } from './first-start.ts';

// An exclusive share of Unraid (Etappe 8, Design 3.3 to 3.8) on the demo server `exclusive` (port 8480,
// playwright.config.ts): the demo makes the folder mnt/cache/exklusiv with two files and the link mnt/user/exklusiv to it
// (server/src/demo/sample.ts; a relative link where the system allows one, on Windows else a junction). The folder choice
// offers „exklusiv" like any share, the entry is backed up, a file is deleted in the pool and comes back through „An den
// alten Platz …". The page names the share where it was written (below mnt/user); the file comes back into the pool.
// Nothing here depends on the kind of link: no path separator and no absolute path is expected. Should the demo have
// made no link (a system that allows neither kind), the test is skipped and says why. Nothing waits a fixed time.

const NOTE = 'Notiz.txt';
const NOTE_TEXT = 'Eine Notiz in einer exklusiven Freigabe.\n';
const LIST = 'Liste.txt';
const LIST_TEXT = 'Milch\nBrot\n';
const SHARE = 'exklusiv';

/** The demo folder of this spec's server (playwright.config.ts: DEMO_DIR = <UB_E2E_CONFIG_DIR>/exclusive). */
const demoDir = () => path.join(process.env.UB_E2E_CONFIG_DIR!, 'exclusive');

/** The link of the share as Unraid makes it, and how the demo made it: null when there is none. */
function linkKind(link: string): 'relative' | 'absolute' | null {
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return path.isAbsolute(fs.readlinkSync(link)) ? 'absolute' : 'relative';
}

test('exclusive: the share is offered, backed up and restored to its old place', async ({ page, baseURL }, testInfo) => {
  // One backup and one restore with the real backup program.
  test.setTimeout(240_000);
  const link = path.join(demoDir(), 'mnt', 'user', SHARE);
  const pool = path.join(demoDir(), 'mnt', 'cache', SHARE);
  const kind = linkKind(link);
  test.skip(kind === null, 'The demo could make no link mnt/user/exklusiv on this system (server/src/demo/sample.ts says so in its log).');
  // Which kind the demo made here (a junction on Windows reads as an absolute link), for the report of the run.
  testInfo.annotations.push({ type: 'link', description: kind! });
  expect(fs.realpathSync(link)).toBe(fs.realpathSync(pool));
  expect(fs.readdirSync(pool).sort()).toEqual([LIST, NOTE]);

  // Every console error fails the run; the browser asks nothing but its own server.
  const context = page.context();
  const foreign: string[] = [];
  context.on('request', (r) => {
    if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url());
  });
  const consoleErrors: string[] = [];
  context.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  // 1. Account, backup password, key; the target „Lokale Platte" in the demo's folder `ziel`.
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

  // 2. „Ordner hinzufügen": the share stands among the others, like any share; taken whole.
  const folders = page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });
  await folders.getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  for (const share of ['Dokumente', 'Fotos', 'Medien', SHARE]) {
    await expect(adding.getByRole('button', { name: share, exact: true })).toBeVisible();
  }
  await adding.getByRole('button', { name: SHARE, exact: true }).click();
  // „Diesen Ordner nehmen" adds it at once; „Fertig" only closes.
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible({ timeout: 30_000 });
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0, { timeout: 30_000 });
  await expect(folders.getByRole('listitem').filter({ hasText: SHARE })).toContainText('wartet auf das erste Backup');

  // 3. „Jetzt sichern": the run backs the share up; the log says it is in order.
  await page.getByRole('button', { name: 'Jetzt sichern' }).click();
  await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 90_000 });
  await page.getByRole('link', { name: 'Protokoll' }).click();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs).toHaveCount(1, { timeout: 30_000 });
  await expect(runs.first()).toContainText('In Ordnung', { timeout: 60_000 });

  // 4. Notiz.txt is deleted in the pool, where the share really lies.
  fs.rmSync(path.join(pool, NOTE));
  expect(fs.readdirSync(pool)).toEqual([LIST]);

  // 5. „Wiederherstellen": the share from „Lokale Platte", its one state, with both files of the time of the backup.
  await page.getByRole('link', { name: 'Wiederherstellen' }).click();
  await expect(page.getByRole('heading', { name: 'Wiederherstellen' })).toBeVisible();
  await expect(page.getByLabel('Was', { exact: true }).locator('option:checked')).toHaveText(SHARE);
  await expect(page.getByLabel('Von', { exact: true }).locator('option:checked')).toHaveText('Lokale Platte');
  // The first opening of the target asks the backup program.
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByRole('checkbox', { name: LIST, exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('checkbox', { name: NOTE, exact: true }).check();
  const bar = page.getByRole('group', { name: '1 ausgewählt' });
  await bar.getByRole('button', { name: 'An den alten Platz …' }).click();

  // 6. „Zurück an den alten Platz": the place is the share as written (below user, not the pool); the file is missing there.
  const original = page.getByRole('dialog', { name: 'Zurück an den alten Platz' });
  await expect(original.getByText(new RegExp(`^1 Datei aus „${SHARE}“, Stand vom `))).toBeVisible();
  await expect(original.getByText(new RegExp(`^nach .+user.${SHARE}, alles an seinen Platz darin\\.$`))).toBeVisible({ timeout: 60_000 });
  await expect(original.getByText(/cache/)).toHaveCount(0);
  await original.getByRole('button', { name: 'Zurückholen', exact: true }).click();
  // The dialog closes when the server has answered; before that it reads the state with restic: measured 1.8 s here,
  // alone on the machine (6.5 s under load in docker.spec.ts).
  await expect(original).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(new RegExp(`^Fertig: 1 Datei nach .+user.${SHARE} zurückgeholt\\.$`))).toBeVisible({ timeout: 90_000 });

  // 7. The file is back in the pool with its text, the other file untouched, and the link of the share still a link.
  expect(fs.readFileSync(path.join(pool, NOTE), 'utf8')).toBe(NOTE_TEXT);
  expect(fs.readFileSync(path.join(pool, LIST), 'utf8')).toBe(LIST_TEXT);
  expect(fs.readdirSync(pool).sort()).toEqual([LIST, NOTE]);
  expect(linkKind(link)).toBe(kind);
  expect(fs.readFileSync(path.join(link, NOTE), 'utf8')).toBe(NOTE_TEXT);

  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
