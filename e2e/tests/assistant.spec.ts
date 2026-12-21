import { expect, test, type Locator, type Page } from '@playwright/test';

// The assistant of the first start (20.12.2026) in the demo mode, on the server `assistant` (with the second target
// folder `ziel-2` behind DEMO_SECOND_TARGET): two targets in step 3, one folder into both in step 4, a schedule of its
// own for the second target in step 5, and „Fertig" brings the overview. What the steps stored is read from the server's
// own answers, so this walk does not depend on how the settings word a target.

/** Both widths, for a human eye (the folder is not committed): the wide layout, then the narrow one, then back. */
async function shots(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `shots/${name}-1280.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: `shots/${name}-390.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
}

/** Opens the folder picker of the form in `within` and takes the empty folder `folder` of the demo's data root. */
async function takeFolder(page: Page, within: Locator | Page, folder: string): Promise<void> {
  await within.getByRole('button', { name: 'Ordner wählen' }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: folder, exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
}

test('assistant: two targets, a folder into both, a schedule of its own for one target, then the overview', async ({ page, baseURL }) => {
  // Two targets are set up with the real backup program.
  test.setTimeout(180_000);
  // Every console error fails the run, a violation of the Content-Security-Policy among them.
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  // The account, the backup password, the emergency key.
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

  // Step 3: the form of „Ziel hinzufügen" stands open, with the kinds to choose from; nothing to go on with yet.
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ziele anlegen' })).toBeVisible();
  await expect(page.getByRole('radio', { name: /^Lokaler Ordner/ })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Weiter', exact: true })).toHaveCount(0);
  await takeFolder(page, page, 'ziel');
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  const made = page.getByRole('region', { name: 'Angelegte Ziele' });
  await expect(made.getByText('Lokale Platte', { exact: true })).toBeVisible({ timeout: 30_000 });
  // The assistant stays, and the window „Was soll nach Lokale Platte?" does not come.
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // A reload starts again at step 3, with the target the server holds.
  await page.reload();
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await expect(made.getByText('Lokale Platte', { exact: true })).toBeVisible();

  // A second target, in the dialog „Ziel hinzufügen".
  await page.getByRole('button', { name: 'Weiteres Ziel hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
  await adding.getByLabel('Name', { exact: true }).fill('Zweite Platte');
  await takeFolder(page, adding, 'ziel-2');
  await adding.getByRole('button', { name: 'Ziel anlegen' }).click();
  await expect(adding).toHaveCount(0, { timeout: 30_000 });
  await expect(made.getByText('Zweite Platte', { exact: true })).toBeVisible();
  await shots(page, 'assistent-schritt-3');
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();

  // Step 4: folders go to the first target as the server ticks it; the second is ticked here, then a folder is added.
  await expect(page.getByText('Schritt 4 von 5')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Was wird wohin gesichert?' })).toBeVisible();
  const saveIn = page.getByRole('group', { name: 'Ordner sichern in' });
  await expect(saveIn.getByLabel('Lokale Platte')).toBeChecked();
  await expect(saveIn.getByLabel('Zweite Platte')).not.toBeChecked();
  await saveIn.getByLabel('Zweite Platte').check();
  const folderPart = page.getByRole('region', { name: 'Ordner', exact: true });
  await expect(folderPart.getByText('Noch kein Ordner gewählt.')).toBeVisible();
  await folderPart.getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const folders = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  await folders.getByRole('checkbox', { name: 'Dokumente auswählen' }).check();
  // The tick adds it at once; „Fertig" only closes.
  await expect(folders.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible();
  // The targets stand in the step: the dialog does not ask for them.
  await expect(folders.getByText('Sichern in', { exact: true })).toHaveCount(0);
  await folders.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(folders).toHaveCount(0);
  await expect(folderPart.getByRole('checkbox', { name: /^Dokumente/ })).toBeChecked();
  await shots(page, 'assistent-schritt-4');
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();

  // Step 5: one block per target; the second gets a schedule of its own, the first is left alone. „Zurück" and „Weiter"
  // keep what was set.
  await expect(page.getByText('Schritt 5 von 5')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Zeitplan je Ziel' })).toBeVisible();
  const second = page.getByRole('region', { name: 'Zweite Platte', exact: true });
  await second.getByRole('radio', { name: 'Täglich' }).check();
  await second.getByLabel('Uhrzeit').fill('04:30');
  await expect(page.getByText(/Jedes Ziel behält 7 tägliche, 4 wöchentliche und 12 monatliche Stände\./)).toBeVisible();
  await page.getByRole('button', { name: 'Zurück', exact: true }).click();
  await expect(page.getByText('Schritt 4 von 5')).toBeVisible();
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();
  await expect(page.getByText('Schritt 5 von 5')).toBeVisible();
  await expect(second.getByRole('radio', { name: 'Täglich' })).toBeChecked();
  await expect(second.getByLabel('Uhrzeit')).toHaveValue('04:30');
  await shots(page, 'assistent-schritt-5');
  await page.getByRole('button', { name: 'Fertig', exact: true }).click();

  // The overview, with the folder; a reload keeps it (the assistant is closed for good).
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Dokumente', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible();
  await expect(page.getByText('Schritt 3 von 5')).toHaveCount(0);

  // The link at the end of the page of the signed-in app: it leads to the support page in a new tab, and the app loads
  // nothing from there (a request to another site would break the Content-Security-Policy and fail this walk).
  const support = page.getByRole('link', { name: /^Projekt unterstützen/ });
  await expect(support).toBeVisible();
  await expect(support).toHaveAttribute('href', 'https://paypal.me/polarbalance');
  await expect(support).toHaveAttribute('target', '_blank');
  await expect(support).toHaveAttribute('rel', 'noopener noreferrer');

  // What the steps stored, in the server's words: the folder goes to both targets, the second target has its own
  // schedule and the first follows the overall one, and both keep the standard numbers.
  const state = (await (await page.request.get(`${baseURL}/api/state`)).json()) as { assistantOpen: boolean };
  expect(state.assistantOpen).toBe(false);
  const targets = (await (await page.request.get(`${baseURL}/api/targets`)).json()) as {
    id: string; name: string; schedule: unknown; retention: unknown;
  }[];
  const byName = (name: string) => targets.find((target) => target.name === name);
  expect(targets.map((target) => target.name).sort()).toEqual(['Lokale Platte', 'Zweite Platte']);
  expect(byName('Lokale Platte')?.schedule).toBeNull();
  expect(byName('Zweite Platte')?.schedule).toEqual({ kind: 'daily', time: '04:30' });
  for (const target of targets) expect(target.retention).toEqual({ daily: 7, weekly: 4, monthly: 12 });
  const overview = (await (await page.request.get(`${baseURL}/api/overview`)).json()) as {
    areas: { kind: string; items: { name: string; enabled: boolean; targetIds: string[] }[] }[];
  };
  const stored = overview.areas.find((area) => area.kind === 'folders')?.items.find((item) => item.name === 'Dokumente');
  expect(stored?.enabled).toBe(true);
  expect([...(stored?.targetIds ?? [])].sort()).toEqual(targets.map((target) => target.id).sort());

  expect(consoleErrors).toEqual([]);
});
