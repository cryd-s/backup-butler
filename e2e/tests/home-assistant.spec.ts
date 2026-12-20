import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { HA_ZIP_PATH, installCommand } from '../../web/src/ha-integration.ts';
import { t } from '../../web/src/strings.ts';

// Home Assistant (Etappe 20): the part „Home Assistant" of the settings with the real server. A connection code is made
// and shows itself in the shape the integration reads (bb1. and base64url of {u, k}); the key in it opens
// /api/ha/status and nothing else does; the ZIP of the integration is offered and is a ZIP; „Verbindung trennen" ends
// the key at once. The calls with the key go through Playwright's own `request`, which carries no session cookie, so only
// the key can open them. The texts come from `t`, none is typed here except the sign-in's, as in the neighbours.

const PASSWORD = 'langes-passwort-1';
const texts = t.settings.ha;

let page: Page;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL,
    locale: 'de-DE',
    viewport: { width: 1280, height: 800 },
    storageState: {
      cookies: [],
      origins: [
        {
          origin: test.info().project.use.baseURL!,
          localStorage: [
            { name: 'ub.settings.open', value: '{"all":true}' },
            { name: 'ub.section.folders', value: 'open' },
            { name: 'ub.section.docker', value: 'open' },
            { name: 'ub.section.vms', value: 'open' },
          ],
        },
      ],
    },
  });
  page = await context.newPage();
});

test.afterAll(async () => {
  await page?.context().close();
});

/** Account, backup password, key and the first target, as in notify.spec.ts, so that the settings open. */
async function signIn(): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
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
  await expect(page.getByRole('heading', { name: t.overview.health.idle })).toBeVisible({ timeout: 30_000 });
}

const section = () => page.locator('#home-assistant');

/** The key inside a connection code, and the address, read the way the integration reads them. */
function decode(code: string): { u: string; k: string } {
  expect(code.startsWith('bb1.')).toBe(true);
  return JSON.parse(Buffer.from(code.slice(4), 'base64url').toString('utf8')) as { u: string; k: string };
}

let key = '';

test('home-assistant: a connection code is made and the key opens the status', async ({ request }) => {
  await signIn();
  await page.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: texts.title, level: 2 })).toBeVisible({ timeout: 30_000 });

  await section().getByRole('button', { name: texts.connect.create }).click();
  const field = section().getByLabel(texts.connect.codeLabel);
  await expect(field).toBeVisible();
  const decoded = decode(await field.inputValue());
  expect(decoded.u).toBe(new URL(page.url()).origin);
  expect(decoded.k).toHaveLength(43);
  key = decoded.k;

  const answered = await request.get('/api/ha/status', { headers: { Authorization: `Bearer ${key}` } });
  expect(answered.status()).toBe(200);
  const status = (await answered.json()) as { api: number; entries: unknown; destinations: unknown };
  expect(status.api).toBe(1);
  expect(Array.isArray(status.entries)).toBe(true);
  expect(Array.isArray(status.destinations)).toBe(true);

  expect((await request.get('/api/ha/status')).status()).toBe(401);

  // For a human eye, only with UB_SHOTS=1 (as aussehen.spec.ts): the part with a fresh code, wide and at phone width.
  if (process.env.UB_SHOTS === '1') {
    const out = path.resolve(import.meta.dirname, '..', 'shots', 'home-assistant');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await section().screenshot({ path: path.join(out, `part-${width}.png`), animations: 'disabled' });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  }
});

test('home-assistant: the ZIP of the integration is offered and is a ZIP', async ({ request }) => {
  const link = section().getByRole('link', { name: texts.install.manual.button });
  await expect(link).toHaveAttribute('href', HA_ZIP_PATH);
  await expect(link).toHaveAttribute('download', '');
  const zip = await request.get(HA_ZIP_PATH);
  expect(zip.status()).toBe(200);
  expect((await zip.body()).subarray(0, 2).toString('latin1')).toBe('PK');
});

test('home-assistant: after „Verbindung trennen" the key is refused', async ({ request }) => {
  await section().getByRole('button', { name: texts.connect.disconnect }).click();
  const dialog = page.getByRole('dialog', { name: texts.connect.disconnect });
  await expect(dialog.getByText(texts.connect.disconnectAsk)).toBeVisible();
  await dialog.getByRole('button', { name: texts.connect.disconnect }).click();
  await expect(section().getByRole('button', { name: texts.connect.create })).toBeVisible();

  const refused = await request.get('/api/ha/status', { headers: { Authorization: `Bearer ${key}` } });
  expect(refused.status()).toBe(401);
});

// Reported by the owner on 20.12.2026: „Kopieren" never put anything into the clipboard. The app is opened as
// http://<server>:8484, and without HTTPS a browser has no `navigator.clipboard`; the page then only marked the text.
// 127.0.0.1, where these tests run, counts as safe for a browser, so this test opens the page under a name instead
// (PLAIN_HOST; the server of this project allows it, playwright.config.ts, and the browser is told where it lives).
// That is the owner's situation. What „Kopieren" copied is pasted into a field and read there. A headless Chromium
// keeps a clipboard of its own, so the one of the PC is not touched.
const PLAIN_HOST = 'butler.home.arpa';

test('home-assistant: „Kopieren" fills the clipboard without HTTPS too', async () => {
  const port = new URL(test.info().project.use.baseURL!).port;
  const origin = `http://${PLAIN_HOST}:${port}`;
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${PLAIN_HOST} 127.0.0.1`] });
  try {
    const context = await browser.newContext({
      locale: 'de-DE',
      viewport: { width: 1280, height: 800 },
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'ub.settings.open', value: '{"all":true}' }] }] },
    });
    const plain = await context.newPage();
    await plain.goto(`${origin}/`);
    await plain.getByLabel('Benutzername').fill('chef');
    await plain.getByLabel('Passwort').fill(PASSWORD);
    await plain.getByRole('button', { name: 'Anmelden' }).click();
    await plain.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
    await expect(plain.getByRole('heading', { name: texts.title, level: 2 })).toBeVisible({ timeout: 30_000 });
    // The owner's situation: no HTTPS, so the browser offers no clipboard to the page.
    expect(await plain.evaluate(() => window.isSecureContext)).toBe(false);
    expect(await plain.evaluate(() => navigator.clipboard === undefined)).toBe(true);

    const way = plain.locator('#home-assistant').getByRole('heading', { level: 4, name: texts.install.command.title }).locator('..');
    await way.getByRole('button', { name: texts.copy }).click();
    await expect(way.getByRole('button', { name: texts.copied })).toBeVisible();

    // What a person does next: paste it somewhere.
    const pad = await context.newPage();
    await pad.setContent('<textarea aria-label="pad"></textarea>');
    const pasted = async (): Promise<string> => {
      await pad.bringToFront();
      await pad.getByLabel('pad').fill('');
      await pad.keyboard.press('ControlOrMeta+V');
      return pad.getByLabel('pad').inputValue();
    };
    expect(await pasted()).toBe(installCommand(origin));

    // The other „Kopieren" of the app stands in the way to Google Drive, beside a value that is plain text, not a field.
    await plain.bringToFront();
    await plain.goto(`${origin}/einstellungen/google`);
    await plain.getByRole('list', { name: t.googleWay.track }).getByRole('button', { name: /^2\. / }).click();
    const value = plain.locator('code.gs-value').first();
    const wanted = await value.innerText();
    expect(wanted).not.toBe('');
    await plain.getByRole('button', { name: t.googleAccess.copy }).first().click();
    await expect(plain.getByRole('button', { name: t.googleAccess.copied })).toBeVisible();
    expect(await pasted()).toBe(wanted);
  } finally {
    await browser.close();
  }
});
