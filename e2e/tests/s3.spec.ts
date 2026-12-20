import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Locator, Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { testRcloneBinary } from '../../server/src/rclone/test-binary.ts';
import { serveS3ForTest } from '../../server/src/rclone/test-serve-s3.ts';
import type { ServedS3 } from '../../server/src/rclone/test-serve-s3.ts';
import { errorText, t } from '../../web/src/strings.ts';
import { keepSettingsOpen } from './settings-open.ts';

// S3 in the demo mode (server `s3`, with DEMO_S3_HTTP): the spec serves a real S3 store itself (`rclone serve s3` on
// 127.0.0.1, started in beforeAll, closed in afterAll) and clicks through: „Ziel hinzufügen“ › „S3-Speicher“ › „Anderer
// Anbieter“, „Verbindung testen“ (right, wrong secret part, a storage area that does not exist), „Ziel anlegen“, a
// container with „Lokale Platte“ and the S3 target (stopped once, copied to S3), „Zugang ändern“ to the store's second
// key (Etappe 8, Design 2.9; the store takes two keys that see the same storage area, U4), „Was du im Notfall
// brauchst“. Every text comes from web/src/strings.ts. Neither key the store makes up may be in the page afterwards.

const PASSWORD = 'langes-passwort-1';
const S3_NAME = t.s3Form.defaultNames.other;

/** Escapes `text` for a regular expression. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A regular expression for the sentence `make` builds from the placeholders `holes`: each hole matches any text. */
function sentence(make: (...holes: string[]) => string, count: number): RegExp {
  const holes = Array.from({ length: count }, (_, i) => `\u0001${i}\u0001`);
  let source = escape(make(...holes));
  for (const hole of holes) source = source.replace(escape(hole), '.+');
  return new RegExp(source);
}

let served: ServedS3;
let root: string;
let page: Page;
/** The bodies of the answers of the app that hold the key; filled while the page runs, read by the last test. */
const leaks: string[] = [];
const pending: Promise<void>[] = [];
/** Both parts of every key the store takes. */
const keyParts = () => served.keys.flatMap((key) => [key.accessKeyId, key.secretAccessKey]);

/** Account, backup password, key and the first target „Lokale Platte“ in `ziel`, as in copy.spec.ts. */
async function signInWithTarget(): Promise<void> {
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
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
}

/** The form „Ziel hinzufügen“ (dialog), kept open between the tests of `s3: add`. */
const adding = () => page.getByRole('dialog', { name: 'Ziel hinzufügen' });

/** Types the store's key and address into the open form; `bucket` and `secret` default to the right ones. */
async function fillForm(form: Locator, bucket = served.bucket, secret = served.secretAccessKey): Promise<void> {
  await form.getByLabel(t.s3Form.endpoint, { exact: true }).fill(served.endpoint);
  await form.getByLabel(t.s3Form.bucket, { exact: true }).fill(bucket);
  await form.getByLabel(t.s3Form.accessKeyId, { exact: true }).fill(served.accessKeyId);
  await form.getByLabel(t.s3Form.secretAccessKey, { exact: true }).fill(secret);
}

test.describe('s3', () => {
  test.setTimeout(180_000);
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ browser }: { browser: Browser }, testInfo) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-e2e-s3-'));
    // Two keys: the target is made with the first, „Zugang ändern“ takes the second.
    served = await serveS3ForTest(root, testRcloneBinary(), { keys: 2 });
    const baseURL = testInfo.project.use.baseURL!;
    page = await browser.newPage({ baseURL });
    await keepSettingsOpen(page);
    // An answer of the app never holds a key; the bodies are read as they come and checked in the last test.
    page.on('response', (r) => {
      // Only the answers that end (JSON); a stream of events would never give its whole body.
      if (!r.url().startsWith(baseURL) || !r.url().includes('/api/')) return;
      if (!(r.headers()['content-type'] ?? '').startsWith('application/json')) return;
      pending.push(
        r.text().then(
          (body) => {
            if (keyParts().some((part) => body.includes(part))) leaks.push(`${r.request().method()} ${r.url()}`);
          },
          () => undefined,
        ),
      );
    });
  });

  test.afterAll(async () => {
    await page?.close();
    await served?.close();
    if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
  });

  test('s3: add - „Verbindung testen“ answers with the sentence without a free space', async () => {
    await signInWithTarget();
    await page.getByRole('link', { name: 'Einstellungen' }).click();
    await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
    const form = adding();
    await form.getByRole('radio', { name: t.settings.targets.addKinds.s3 }).check();
    await form.getByRole('radio', { name: t.s3Form.providers.other }).check();
    await fillForm(form);
    await form.getByRole('button', { name: t.remoteForm.test }).click();
    await expect(form.getByRole('status')).toHaveText(t.s3Form.connectedNoSpace, { timeout: 60_000 });
  });

  test('s3: add - a wrong secret part shows the sentence of s3_key_refused within 10 s', async () => {
    const form = adding();
    await form.getByLabel(t.s3Form.secretAccessKey, { exact: true }).fill(`${served.secretAccessKey}x`);
    await form.getByRole('button', { name: t.remoteForm.test }).click();
    await expect(form.getByRole('status')).toHaveText(errorText('s3_key_refused'), { timeout: 10_000 });
  });

  test('s3: add - a typing error in the storage area shows the sentence of s3_bucket_missing and makes no storage area', async () => {
    const form = adding();
    const typo = `${served.bucket}-x`;
    await fillForm(form, typo);
    await form.getByRole('button', { name: t.remoteForm.test }).click();
    await expect(form.getByRole('status')).toHaveText(errorText('s3_bucket_missing'), { timeout: 60_000 });
    // The store holds the one folder it began with: the app made no storage area of the typo (S10).
    expect(fs.existsSync(path.join(served.root, typo))).toBe(false);
    expect(fs.readdirSync(served.root)).toEqual([served.bucket]);
  });

  test('s3: add - „Ziel anlegen“ lists the target with „Platz nach Verbrauch“', async () => {
    const form = adding();
    await fillForm(form);
    await form.getByRole('button', { name: t.remoteForm.submit }).click();
    await expect(form).toHaveCount(0, { timeout: 120_000 });
    const item = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: S3_NAME, exact: true }) });
    await expect(item).toContainText(sentence(t.settings.targets.spaceByUse, 1), { timeout: 30_000 });
    await expect(item).toContainText(`${served.endpoint}/${served.bucket}`);
    // The folder of the new target stands in the store the app was told about, nowhere else.
    expect(fs.readdirSync(served.root)).toEqual([served.bucket]);
  });

  test('s3: run - a container with „Lokale Platte“ and S3 is stopped once and copied to S3', async () => {
    await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
    const docker = page.locator('section', { has: page.getByRole('heading', { name: 'Docker' }) });
    // The switch stands in the opened entry, and the entry stays open when it gets its row.
    await docker.getByRole('button', { name: 'Nextcloud', exact: true }).click();
    await docker.getByRole('switch', { name: 'Nextcloud sichern' }).click();
    await expect(docker.getByRole('switch', { name: 'Nextcloud sichern' })).toHaveAttribute('aria-checked', 'true');
    await docker.getByRole('button', { name: 'Wohin und wie lange' }).click();
    const where = page.getByRole('dialog', { name: 'Nextcloud: wohin und wie lange' });
    await expect(where.getByRole('checkbox', { name: 'Lokale Platte' })).toBeChecked();
    await where.getByRole('checkbox', { name: new RegExp(`^${escape(S3_NAME)} `) }).check();
    // Ticking asks nothing: the one dialog on the page is this window.
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await where.getByRole('button', { name: 'Speichern' }).click();
    await expect(where).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await docker.getByRole('button', { name: 'Jetzt sichern' }).click();
    await expect(page.getByRole('heading', { name: 'Alles gesichert' })).toBeVisible({ timeout: 150_000 });

    await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
    const log = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
    await expect(log).toHaveCount(1, { timeout: 30_000 });
    const run = log.first();
    await expect(run).toContainText('In Ordnung', { timeout: 120_000 });
    await run.getByRole('button', { expanded: false }).click();
    // Exactly one stop and one start (for the backup into „Lokale Platte“), and one copy to S3 after the start.
    const stopped = sentence((seconds) => t.log.steps.container_stopped('Nextcloud', seconds as never), 1);
    const copied = sentence((stateTime, duration) => t.log.steps.copy_done('Nextcloud', stateTime, 'Lokale Platte', S3_NAME, duration), 2);
    await expect(run.getByText(stopped)).toHaveCount(1);
    // The start names the seconds it took since Etappe 16: „… wieder gestartet (7 s).“
    const started = new RegExp(`^${escape(t.log.steps.container_started('Nextcloud').slice(0, -1))}( \\(\\d+ s\\))?\\.$`);
    await expect(run.getByText(started)).toHaveCount(1);
    await expect(run.getByText(copied)).toHaveCount(1);
    const steps = await run.innerText();
    const startAt = steps.search(new RegExp(escape(t.log.steps.container_started('Nextcloud').slice(0, -1)) + '( \\(\\d+ s\\))?\\.'));
    expect(startAt, steps).toBeGreaterThanOrEqual(0);
    expect(steps.search(copied), steps).toBeGreaterThan(startAt);
  });

  test('s3: access - a wrong secret part shows s3_key_refused, the second key shows done, and no key stands in the page', async () => {
    const second = served.keys[1]!;
    const texts = t.settings.targets.access;
    await page.getByRole('link', { name: 'Einstellungen' }).click();
    const item = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: S3_NAME, exact: true }) });
    await item.getByRole('button', { name: texts.button, exact: true }).click();
    const access = page.getByRole('dialog', { name: texts.title(S3_NAME) });
    await expect(access.getByText(texts.intro)).toBeVisible();
    await expect(access.getByText(texts.s3Note)).toBeVisible();
    // Both fields empty: the key the target has is never shown.
    await expect(access.getByLabel(t.s3Form.accessKeyId, { exact: true })).toHaveValue('');
    await expect(access.getByLabel(t.s3Form.secretAccessKey, { exact: true })).toHaveValue('');

    // The second key with a wrong secret part: the store refuses it, nothing is stored, the secret part leaves the field.
    await access.getByLabel(t.s3Form.accessKeyId, { exact: true }).fill(second.accessKeyId);
    await access.getByLabel(t.s3Form.secretAccessKey, { exact: true }).fill(`${second.secretAccessKey}x`);
    await access.getByRole('button', { name: texts.submit }).click();
    // The server asks rclone at the store before it answers: measured 0.8 s here, alone on the machine; the limit of the
    // neighbours for a run under load.
    await expect(access.getByRole('alert')).toHaveText(errorText('s3_key_refused'), { timeout: 30_000 });
    await expect(access.getByLabel(t.s3Form.secretAccessKey, { exact: true })).toHaveValue('');
    expect(fs.readdirSync(served.root)).toEqual([served.bucket]);

    // The second key as it is: the app opens the same backup with it and stores it.
    await access.getByLabel(t.s3Form.secretAccessKey, { exact: true }).fill(second.secretAccessKey);
    await access.getByRole('button', { name: texts.submit }).click();
    // The server logs in with the new key and asks restic for the id of the backup before it answers: measured 1.3 s here,
    // alone on the machine.
    await expect(access.getByRole('status')).toHaveText(texts.done, { timeout: 30_000 });
    await expect(access.getByRole('alert')).toHaveCount(0);
    await expect(access.getByLabel(t.s3Form.secretAccessKey, { exact: true })).toHaveValue('');
    // After success only „Schließen“ (the footer's, after the dialog's own in the order of the page).
    await access.getByRole('button', { name: t.common.close, exact: true }).last().click();
    await expect(access).toHaveCount(0);

    // „Verbindung testen“ reaches the store with the new key; the storage area holds the one folder of the target.
    await item.getByRole('button', { name: t.remoteForm.test }).click();
    // „Verbunden.“ and the row's sentence about the free space (the row has its own since before this stage; the form of
    // „Ziel hinzufügen“ says the S3 one).
    await expect(item.getByRole('status').filter({ hasText: /^Verbunden\. / })).toHaveCount(1, { timeout: 60_000 });
    expect(fs.readdirSync(served.root)).toEqual([served.bucket]);
    const text = await page.locator('body').innerText();
    for (const part of keyParts()) expect(text.includes(part), 'a part of a key stands in the page').toBe(false);
  });

  test('s3: emergency - „Was du im Notfall brauchst“ shows the storage area and the sentence, never the key', async () => {
    await page.getByRole('link', { name: 'Einstellungen' }).click();
    await page.getByRole('button', { name: t.settings.key.show }).click();
    const key = page.getByRole('dialog', { name: t.settings.key.dialogTitle });
    await key.getByLabel(t.settings.key.password).fill(PASSWORD);
    await key.getByRole('button', { name: t.settings.key.submit }).click();
    await expect(key.getByText(t.settings.key.emergencyTitle)).toBeVisible({ timeout: 30_000 });
    await expect(key.getByText(t.settings.key.emergencyRows.bucket, { exact: true })).toBeVisible();
    await expect(key.getByText(served.bucket, { exact: true })).toBeVisible();
    await expect(key.getByText(t.settings.key.emergencyS3)).toBeVisible();
    const text = await key.innerText();
    for (const part of keyParts()) expect(text).not.toContain(part);
  });

  test('s3: emergency - the key is nowhere in the page or in an answer of the app', async () => {
    const text = await page.locator('body').innerText();
    const html = await page.content();
    await Promise.all(pending);
    for (const part of keyParts()) {
      expect(text).not.toContain(part);
      expect(html).not.toContain(part);
    }
    expect(leaks).toEqual([]);
  });
});
