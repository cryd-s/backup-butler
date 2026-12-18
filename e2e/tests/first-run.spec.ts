import { expect, test } from '@playwright/test';

test('first run: account, then the backup setup, which a reload and a new sign-in keep', async ({ page, context, baseURL }) => {
  const foreign: string[] = [];
  page.on('request', (r) => { if (!r.url().startsWith(baseURL!) && !r.url().startsWith('data:')) foreign.push(r.url()); });
  // Every console error fails the run, a violation of the Content-Security-Policy among them.
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Konto anlegen' })).toBeVisible();
  await page.screenshot({ path: 'shots/setup-1280.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: 'shots/setup-390.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill('langes-passwort-1');
  await page.getByLabel('Passwort wiederholen').fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Konto anlegen' }).click();

  // The backup setup: no menu, nothing to sign out with, until it is done. On the empty installation the choice comes
  // first (Etappe 7); it is not stored, so after a reload and a new sign-in it stands again.
  const stepOne = async () => {
    await expect(page.getByRole('heading', { name: 'Wie möchtest du anfangen?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Abmelden' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Neu einrichten' }).click();
    await expect(page.getByText('Schritt 1 von 3')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Backup-Passwort festlegen' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Abmelden' })).toHaveCount(0);
  };
  await stepOne();
  await page.reload();
  await stepOne();

  // Without the session cookie the login page comes, and after it the same step.
  await context.clearCookies();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Anmelden' })).toBeVisible();
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort').fill('falsches-passwort');
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await expect(page.getByRole('alert')).toHaveText('Benutzername oder Passwort stimmt nicht.');
  await page.screenshot({ path: 'shots/login-1280.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: 'shots/login-390.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByLabel('Passwort').fill('langes-passwort-1');
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await stepOne();

  expect(foreign).toEqual([]);
  // The only one: the browser's own note on the wrong password's answer.
  expect(consoleErrors).toEqual([
    `Failed to load resource: the server responded with a status of 401 (Unauthorized) [${baseURL}/api/login]`,
  ]);
});
