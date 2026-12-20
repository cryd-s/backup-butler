import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Locator, Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { errorText, t } from '../../web/src/strings.ts';
import { keepSettingsOpen } from './settings-open.ts';

// „Schlüssel vom Ausdruck zurücklegen" (Etappe 8, Design 4.3 to 4.5) on the demo server `key-back` (port 8479,
// playwright.config.ts): the setup shows the emergency key in its step 2, and the spec reads it from the page into a
// variable, as the owner reads it from the printout. Then the file `emergency-key` in the demo's data folder goes
// missing (deleted) and, in the second test, breaks (a few bytes written over it). „Notfallschlüssel anzeigen" says
// emergency_key_missing and offers the put-back; the form proves the typed key at the one target „Lokale Platte".
// The key is never written to the console, an attachment or a file by this spec: it is compared only as a yes or no,
// and typed back into the page. A wrong key counts in the throttle of the server, so the spec makes exactly one typing
// error. Nothing waits a fixed time: every step waits for what the page shows.

const ACCOUNT = 'test-benutzer';
const PASSWORD = 'langes-passwort-1';
const BACKUP_PASSWORD = 'test-passwort-123';
/** The characters of a key (server/src/secrets/store.ts ALPHABET). */
const KEY_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The folder of the app's secrets in this spec's demo (playwright.config.ts: DEMO_DIR = <UB_E2E_CONFIG_DIR>/key-back). */
const secretsDir = () => path.join(process.env.UB_E2E_CONFIG_DIR!, 'key-back', 'config', 'secrets');
const keyFile = () => path.join(secretsDir(), 'emergency-key');

let page: Page;
/** The key as step 2 of the setup showed it: the printout of this spec. Never printed. */
let printout = '';

/** The key with one character changed: the first, to another character a key can hold. */
function typingError(key: string): string {
  const first = key[0]!;
  const other = KEY_CHARS[(KEY_CHARS.indexOf(first) + 1) % KEY_CHARS.length]!;
  return `${other}${key.slice(1)}`;
}

/** Opens „Notfallschlüssel anzeigen" with the account password; the dialog stands open after it. */
async function showKey(): Promise<Locator> {
  await page.getByRole('button', { name: t.settings.key.show }).click();
  const dialog = page.getByRole('dialog', { name: t.settings.key.dialogTitle });
  await dialog.getByLabel(t.settings.key.password, { exact: true }).fill(PASSWORD);
  await dialog.getByRole('button', { name: t.settings.key.submit }).click();
  return dialog;
}

/** The missing key: the sentence, and under it the button that opens the form of the put-back. */
async function openPutBack(dialog: Locator, code: 'emergency_key_missing' | 'emergency_key_damaged' = 'emergency_key_missing'): Promise<void> {
  await expect(dialog.getByRole('alert')).toHaveText(errorText(code));
  await dialog.getByRole('button', { name: t.settings.key.putBack.button }).click();
  await expect(dialog.getByText(t.settings.key.putBack.intro)).toBeVisible();
}

/** Types `key` and the account password into the form and sends it. */
async function putBack(dialog: Locator, key: string): Promise<void> {
  const texts = t.settings.key.putBack;
  // A text field (the dialog's own title is „Notfallschlüssel" too, so the field is asked for by its role).
  await dialog.getByRole('textbox', { name: texts.keyLabel, exact: true }).fill(key);
  await dialog.getByLabel(texts.passwordLabel, { exact: true }).fill(PASSWORD);
  await dialog.getByRole('button', { name: texts.submit }).click();
}

/** After success: the key stands in the dialog, putBackDone above it; true when it is the key of the printout. */
async function shownIsPrintout(dialog: Locator): Promise<boolean> {
  // „Prüfen und zurücklegen" asks restic at the target before it answers: measured 1.3 s here, alone on the machine; the
  // limit of the neighbours for a run under load.
  await expect(dialog.getByText(t.settings.key.putBack.putBackDone(1, 0), { exact: true })).toBeVisible({ timeout: 30_000 });
  const shown = (await dialog.locator('.ek-key').textContent()) ?? '';
  return shown.trim() === printout;
}

/** Whether the file on disk holds the key of the printout (compared here, never printed). */
const fileIsPrintout = () => fs.existsSync(keyFile()) && fs.readFileSync(keyFile(), 'utf8').trim() === printout;

test.describe('key-back', () => {
  test.setTimeout(180_000);
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ browser }: { browser: Browser }, testInfo) => {
    page = await browser.newPage({ baseURL: testInfo.project.use.baseURL! });
    await keepSettingsOpen(page);
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test('key-back: a missing key is put back from the printout after a typing error', async () => {
    // 1. Account, „Neu einrichten", backup password; the key of step 2 read from the page; the target „Lokale Platte" in
    // the demo's folder `ziel`.
    await page.goto('/');
    await page.getByLabel('Benutzername').fill(ACCOUNT);
    await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
    await page.getByRole('button', { name: 'Konto anlegen' }).click();
    await page.getByRole('button', { name: t.connect.choiceNew }).click();
    await expect(page.getByText('Schritt 1 von 5')).toBeVisible();
    await page.getByLabel('Backup-Passwort', { exact: true }).fill(BACKUP_PASSWORD);
    await page.getByLabel('Backup-Passwort wiederholen').fill(BACKUP_PASSWORD);
    await page.getByRole('button', { name: 'Weiter' }).click();
    await expect(page.getByText('Schritt 2 von 5')).toBeVisible();
    // 52 characters in 13 groups of 4.
    const shownKey = page.getByText(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){12}$/);
    await expect(shownKey).toBeVisible();
    printout = ((await shownKey.textContent()) ?? '').trim();
    expect(printout.length, 'the key of step 2 has 52 characters and 12 dashes').toBe(64);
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
    expect(fileIsPrintout(), 'the file emergency-key holds the key of step 2').toBe(true);

    // 2. The file goes missing on the server.
    fs.rmSync(keyFile());
    await page.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
    const dialog = await showKey();
    await openPutBack(dialog);

    // 3. One typing error: the sentence of emergency_key_wrong; nothing was written, and both fields are empty again.
    await putBack(dialog, typingError(printout));
    // The server asks restic at the target before it answers: measured 1.3 s here, alone on the machine.
    await expect(dialog.getByRole('alert')).toHaveText(errorText('emergency_key_wrong'), { timeout: 30_000 });
    expect(fs.existsSync(keyFile())).toBe(false);
    await expect(dialog.getByRole('textbox', { name: t.settings.key.putBack.keyLabel, exact: true })).toHaveValue('');
    await expect(dialog.getByLabel(t.settings.key.putBack.passwordLabel, { exact: true })).toHaveValue('');

    // 4. The key as printed, with spaces in place of the dashes (the hint says they do not matter): it is back.
    await putBack(dialog, printout.replace(/-/g, ' '));
    expect(await shownIsPrintout(dialog), 'the dialog shows the key of the printout').toBe(true);
    expect(fileIsPrintout(), 'the file emergency-key holds the key of the printout again').toBe(true);
    await dialog.getByRole('button', { name: t.common.close, exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // 5. „Notfallschlüssel anzeigen" shows it as before, without a word of the put-back.
    const again = await showKey();
    await expect(again.locator('.ek-key')).toBeVisible();
    expect(((await again.locator('.ek-key').textContent()) ?? '').trim() === printout, 'the key shown is the key of the printout').toBe(true);
    await expect(again.getByText(t.settings.key.putBack.putBackDone(1, 0), { exact: true })).toHaveCount(0);
    await again.getByRole('button', { name: t.common.close, exact: true }).click();
    await expect(again).toHaveCount(0);
  });

  test('key-back: a damaged key file is set aside and the key put back beside it', async () => {
    // A few bytes over the key: the file is there but holds no key.
    fs.writeFileSync(keyFile(), 'kaputt\n');
    const dialog = await showKey();
    // Its own sentence (Etappe 10), and the same button as for a missing file.
    await openPutBack(dialog, 'emergency_key_damaged');
    await putBack(dialog, printout);
    expect(await shownIsPrintout(dialog), 'the dialog shows the key of the printout').toBe(true);
    expect(fileIsPrintout(), 'the new file emergency-key holds the key of the printout').toBe(true);
    // The damaged file lies beside it, under a name with the time, unchanged.
    const aside = fs.readdirSync(secretsDir()).filter((name) => name.startsWith('emergency-key.damaged-'));
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^emergency-key\.damaged-\d{8}-\d{6}$/);
    expect(fs.readFileSync(path.join(secretsDir(), aside[0]!), 'utf8')).toBe('kaputt\n');
    await dialog.getByRole('button', { name: t.common.close, exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});
