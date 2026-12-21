import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import type { ConnectFound, Overview, TargetView } from '@api';
import { formatDate } from '../../web/src/format.ts';
import { PROGRAM_RELEASES_ADDRESS, PROGRAM_RELEASES_URL, PROGRAM_SYSTEMS, programDownloadUrl } from '../../web/src/program-downloads.ts';
import { t } from '../../web/src/strings.ts';
import { keepSettingsOpen } from './settings-open.ts';

// Im Notfall with two demo servers (Etappe 7, Design 3.9 and 10, plan task 12): server A is this project's server
// (`emergency`, port 8482, playwright.config.ts); server B is started by this spec itself in beforeAll with DEMO=1,
// DEMO_EMPTY=1, the same DEMO_DIR and port 8481, and ended in afterAll, only that process. A sets up anew, backs up one
// folder into the demo's target folder `ziel` (the run saves the app's settings there) and checks the target by hand.
// B is empty: it connects to A's target with A's backup password and A's emergency key, takes the settings over with
// every entry off, shows a state of A under „Wiederherstellen" and the help page. Nothing waits a fixed time: every step
// waits for what the page shows.

const ACCOUNT = 'test-benutzer';
const PASSWORD = 'langes-passwort-1';
const BACKUP_PASSWORD = 'test-passwort-123';
const TARGET = 'Lokale Platte';
const FOLDER = 'Dokumente';
/** Server B: the port of the plan (B2). */
const B_PORT = 8481;
const B_URL = `http://127.0.0.1:${B_PORT}`;

/** Escapes `text` for a regular expression. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A regular expression for the sentence `make` builds from the placeholders `holes`: each hole matches any text. */
function sentence(make: (...holes: string[]) => string, count: number): RegExp {
  const holes = Array.from({ length: count }, (_, i) => `\u0001${i}\u0001`);
  let source = escape(make(...holes));
  for (const hole of holes) source = source.replace(escape(hole), '.+');
  return new RegExp(`^${source}$`);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The demo folder both servers share (playwright.config.ts: DEMO_DIR = <UB_E2E_CONFIG_DIR>/<name>). */
const demoDir = () => path.join(process.env.UB_E2E_CONFIG_DIR!, 'emergency');

let server: ChildProcess | undefined;
/** What server B wrote, for the message when it does not come up. */
const serverOutput: string[] = [];
let a: Page;
let b: Page;
/** A's emergency key as step 2 of its setup shows it. */
let emergencyKey = '';
/** The answers of B (bodies and events of its stream) that hold a secret; filled while the page runs, read at the end. */
const leaks: string[] = [];
const pending: Promise<void>[] = [];
/** How many events of B's stream the check read. */
let streamEvents = 0;

/** Whether `text` holds the backup password or the emergency key: in any case, the key also without its dashes. */
function holdsSecret(text: string): boolean {
  const lower = text.toLowerCase();
  const secrets = [BACKUP_PASSWORD];
  if (emergencyKey !== '') secrets.push(emergencyKey, emergencyKey.replace(/-/g, ''));
  return secrets.some((secret) => lower.includes(secret.toLowerCase()));
}

/** The target folder A backs up into and B connects to. */
const targetDir = () => path.join(demoDir(), 'mnt', 'ziel');

/**
 * What lies in A's target, read with restic itself (no lock, no cache, nothing written) and from the disk: the folder
 * states, the states of the app's own settings, all states, and the key files below `keys/`.
 */
async function inTarget(): Promise<{ folder: number; app: number; all: number; keys: number }> {
  const { stdout } = await promisify(execFile)(
    process.env.RESTIC_BIN!,
    ['snapshots', '--json', '--no-lock', '--no-cache', '--repo', targetDir()],
    { env: { ...process.env, RESTIC_PASSWORD: BACKUP_PASSWORD }, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  const states = JSON.parse(stdout) as { tags?: string[] }[];
  const tagged = (tag: string) => states.filter((state) => (state.tags ?? []).includes(tag)).length;
  return { folder: tagged('kind-folder'), app: tagged('kind-app'), all: states.length, keys: fs.readdirSync(path.join(targetDir(), 'keys')).length };
}
/** inTarget() before B opens A's target. */
let before: Awaited<ReturnType<typeof inTarget>> | undefined;

/** Ends server B, the one process this spec started, and waits until it is gone. */
async function stopServer(): Promise<void> {
  const child = server;
  server = undefined;
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill();
  // Only should it not end on its own (it closes its database on SIGTERM): then for good.
  const hard = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await gone;
  clearTimeout(hard);
}

/** The JSON answer of `url` on the page's own server, with the page's session. */
async function read<T>(page: Page, url: string): Promise<T> {
  return page.evaluate(async (address) => (await fetch(address)).json(), url) as Promise<T>;
}

/** Account `ACCOUNT` on the empty installation of `page`; the choice „Wie möchtest du anfangen?" stands next. */
async function makeAccount(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Benutzername').fill(ACCOUNT);
  await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
  await page.getByRole('button', { name: 'Konto anlegen' }).click();
  await expect(page.getByRole('heading', { name: t.connect.choiceTitle })).toBeVisible({ timeout: 30_000 });
}

/** The card of the target in „Einstellungen" › „Ziele". */
const card = (page: Page) => page.locator('li[data-target-id]').filter({ has: page.getByRole('heading', { name: TARGET, exact: true }) });

test.describe('emergency', () => {
  test.setTimeout(240_000);
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ browser }: { browser: Browser }, testInfo) => {
    // Server B: the empty demo on the demo folder of A, started as `npm start` starts A (playwright.config.ts).
    server = spawn(process.execPath, [path.join('server', 'dist', 'main.js')], {
      cwd: path.resolve(import.meta.dirname, '..', '..'),
      env: { ...process.env, DEMO: '1', DEMO_EMPTY: '1', PORT: String(B_PORT), DEMO_DIR: demoDir(), RESTIC_BIN: process.env.RESTIC_BIN! },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [server.stdout!, server.stderr!]) {
      stream.on('data', (chunk: Buffer) => {
        if (serverOutput.length < 200) serverOutput.push(chunk.toString('utf8'));
      });
    }
    // Up once /api/state answers.
    await expect
      .poll(
        async () => {
          if (server?.exitCode !== null) return `beendet: ${serverOutput.join('')}`;
          try {
            return (await fetch(`${B_URL}/api/state`)).status;
          } catch {
            return 'noch nicht';
          }
        },
        { timeout: 60_000, message: 'Server B antwortet auf /api/state' },
      )
      .toBe(200);

    // Two contexts: both servers sit on 127.0.0.1, and a cookie does not tell ports apart.
    a = await browser.newPage({ baseURL: testInfo.project.use.baseURL! });
    await keepSettingsOpen(a);
    b = await browser.newPage({ baseURL: B_URL });
    await keepSettingsOpen(b);
    // No answer of B holds the backup password or the emergency key typed into it (Review Focus 1): every body of /api/
    // that ends, whatever its type, and every event of the stream /api/events (its body never ends, so each event is
    // read as the browser gets it, over the DevTools protocol of Chromium).
    b.on('response', (r) => {
      if (!r.url().startsWith(B_URL) || !r.url().includes('/api/')) return;
      if ((r.headers()['content-type'] ?? '').startsWith('text/event-stream')) return;
      pending.push(
        r.text().then(
          (body) => {
            if (holdsSecret(body)) leaks.push(`${r.request().method()} ${r.url()}`);
          },
          () => undefined,
        ),
      );
    });
    const devtools = await b.context().newCDPSession(b);
    await devtools.send('Network.enable');
    devtools.on('Network.eventSourceMessageReceived', (event) => {
      streamEvents += 1;
      if (holdsSecret(`${event.eventName}\n${event.data}`)) leaks.push(`/api/events: ${event.eventName}`);
    });
  });

  test.afterAll(async () => {
    await a?.close();
    await b?.close();
    await stopServer();
  });

  test('emergency: A saves its settings into the target and checks it in order', async () => {
    // 1. Account, „Neu einrichten", backup password, key, the target „Lokale Platte" in the demo's folder `ziel`.
    await makeAccount(a);
    await a.getByRole('button', { name: t.connect.choiceNew }).click();
    await expect(a.getByText('Schritt 1 von 5')).toBeVisible();
    await a.getByLabel('Backup-Passwort', { exact: true }).fill(BACKUP_PASSWORD);
    await a.getByLabel('Backup-Passwort wiederholen').fill(BACKUP_PASSWORD);
    await a.getByRole('button', { name: 'Weiter' }).click();
    await expect(a.getByText('Schritt 2 von 5')).toBeVisible();
    // 52 characters in 13 groups of 4: B needs it in step B of connecting.
    const key = a.getByText(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){12}$/);
    await expect(key).toBeVisible();
    emergencyKey = (await key.textContent())!.trim();
    await a.getByLabel('Ich habe den Schlüssel gesichert.').check();
    await a.getByRole('button', { name: 'Weiter' }).click();
    await expect(a.getByText('Schritt 3 von 5')).toBeVisible();
    await a.getByRole('button', { name: 'Ordner wählen' }).click();
    const picker = a.getByRole('dialog', { name: 'Ordner wählen' });
    await picker.getByRole('button', { name: 'ziel', exact: true }).click();
    await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
    await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
    await expect(picker).toHaveCount(0);
    await a.getByRole('button', { name: 'Ziel anlegen' }).click();
    await finishAssistant(a);
    await expect(a.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });

    // One folder, „Jetzt sichern": the run saves the app's settings into the target at its end.
    const folders = a.locator('section', { has: a.getByRole('button', { name: 'Ordner hinzufügen' }) });
    await folders.getByRole('button', { name: 'Ordner hinzufügen' }).click();
    const adding = a.getByRole('dialog', { name: 'Ordner hinzufügen' });
    await adding.getByRole('button', { name: FOLDER, exact: true }).click();
    // „Diesen Ordner nehmen" adds it at once; „Fertig" only closes.
    await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
    await expect(adding.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible({ timeout: 30_000 });
    await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
    await expect(adding).toHaveCount(0, { timeout: 30_000 });
    await a.getByRole('button', { name: t.overview.backupNow }).first().click();
    await expect(a.getByRole('heading', { name: t.overview.health.ok, exact: true })).toBeVisible({ timeout: 120_000 });

    // The card says when: „Einstellungen gesichert: heute <Uhrzeit>" (the clock of the save as the server stored it;
    // „gestern" only should the run have crossed midnight).
    await a.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
    const target = card(a);
    await expect(target.getByText(sentence(t.settings.targets.appSettingsLine, 1))).toBeVisible({ timeout: 60_000 });
    const [saved] = await read<TargetView[]>(a, '/api/targets');
    expect(saved!.appSettingsSavedAt).not.toBeNull();
    const at = new Date(saved!.appSettingsSavedAt!);
    const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
    const day = `(${escape(t.time.today)}|${escape(t.time.yesterday)})`;
    await expect(target.getByText(new RegExp(`^${escape(t.settings.targets.appSettingsLine(''))}${day} ${clock}$`))).toBeVisible();
    // Not checked yet: the first check is due a month after the target was made.
    await expect(target.getByText(sentence(t.settings.targets.check.lineNever, 1))).toBeVisible();

    // 2. „Jetzt prüfen": a real check of 5 % of the tiny target; the card shows it in order.
    await target.getByRole('button', { name: t.settings.targets.check.now }).click();
    const ok = target.getByText(sentence((day) => t.settings.targets.check.lineOk(5, day), 1));
    await expect(ok).toBeVisible({ timeout: 120_000 });
    const [checked] = await read<TargetView[]>(a, '/api/targets');
    expect(checked!.check).toMatchObject({ percent: 5, result: 'ok', open: null, damage: null });
    await expect(ok).toHaveText(t.settings.targets.check.lineOk(5, formatDate(checked!.check!.lastCompleteAt!)));
  });

  test('emergency: B connects to the target of A and has every entry off', async () => {
    // What A left in its target: the one folder state and the state of its settings (the check by hand writes none).
    before = await inTarget();
    expect(before.folder).toBe(1);
    expect(before.app).toBeGreaterThanOrEqual(1);

    // 3. Account, „Vorhandenes Backup verbinden", A's folder `ziel`, A's backup password.
    await makeAccount(b);
    await b.getByRole('button', { name: t.connect.choiceConnect }).click();
    await expect(b.getByRole('heading', { name: t.connect.whereTitle })).toBeVisible();
    await expect(b.getByText(t.connect.folderHint)).toBeVisible();
    await b.getByRole('button', { name: 'Ordner wählen' }).click();
    const picker = b.getByRole('dialog', { name: 'Ordner wählen' });
    await picker.getByRole('button', { name: 'ziel', exact: true }).click();
    await expect(picker.getByText('ziel', { exact: true })).toHaveAttribute('aria-current', 'location');
    await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
    await expect(picker).toHaveCount(0);
    await expect(b.getByLabel('Ordner', { exact: true })).toHaveText(/[\\/]mnt[\\/]ziel$/);
    await b.getByLabel(t.connect.secretLabel, { exact: true }).fill(BACKUP_PASSWORD);
    const opened = b.waitForResponse((r) => r.url() === `${B_URL}/api/setup/connect` && r.request().method() === 'POST');
    await b.getByRole('button', { name: t.connect.open }).click();
    const answer = await opened;
    expect(answer.status()).toBe(200);
    const found = (await answer.json()) as ConnectFound;

    // „Gefunden": the settings of A with their numbers, A's target reachable.
    await expect(b.getByRole('heading', { name: t.connect.foundTitle })).toBeVisible({ timeout: 120_000 });
    expect(found).toMatchObject({ secretKind: 'password', counts: { folders: 1, targets: 1 }, hostDiffers: false });
    const savedAt = new Date(found.savedAt);
    await expect(b.getByText(t.connect.foundWhen(formatDate(found.savedAt), `${pad(savedAt.getHours())}:${pad(savedAt.getMinutes())}`, found.serverName), { exact: true }))
      .toBeVisible();
    const counts = found.counts;
    await expect(b.getByText(t.connect.foundCounts(counts.folders, counts.containers, counts.vms, counts.targets), { exact: true })).toBeVisible();
    // The state of the one target found, as a whole: „erreichbar" stands inside the sentence of an unreachable target too.
    expect(found.targets.map((one) => one.state)).toEqual(['reachable']);
    const foundTarget = b.locator('li.cn-target');
    await expect(foundTarget).toHaveCount(1);
    await expect(foundTarget.locator('.cn-target-name')).toHaveText(TARGET);
    await expect(foundTarget.locator('.cn-target-state')).toHaveText(t.connect.targetReachable);
    await expect(foundTarget).not.toContainText(t.connect.targetUnreachable);

    // Step B: A's emergency key, then „Übernehmen".
    await b.getByLabel(t.connect.keyTitle, { exact: true }).fill(emergencyKey);
    await b.getByRole('button', { name: 'Weiter' }).click();
    await b.getByRole('button', { name: t.connect.takeOver }).click();

    // 4. The overview with the box `after`, every entry off.
    await expect(b.getByText(t.connect.after, { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(b.getByRole('button', { name: t.connect.afterClose })).toBeVisible();
    // Connecting wrote nothing into A's target (Review Focus 5): the same states, and no key file more, because B took
    // the emergency key that was typed in (only a new key from „Ich habe den Schlüssel nicht mehr" goes into the targets, Design 3.4 steps 5 and 8).
    expect(await inTarget()).toEqual(before);
    const folders = b.locator('section', { has: b.getByRole('button', { name: 'Ordner hinzufügen' }) });
    await folders.getByRole('button', { name: FOLDER, exact: true }).click();
    await expect(folders.getByRole('switch', { name: t.overview.switchLabel(FOLDER) })).toHaveAttribute('aria-checked', 'false');
    const overview = await read<Overview>(b, '/api/overview');
    const items = overview.areas.flatMap((area) => area.items);
    expect(items.map((item) => item.name)).toContain(FOLDER);
    expect(items.filter((item) => item.enabled).map((item) => item.name)).toEqual([]);
    // With every entry off none of the reasons of this stage stands (they count only for a ticked target).
    const stage7 = ['check_failed', 'target_taken_over', 'other_writer', 'prune_failing', 'app_settings_failing', 'check_overdue'];
    expect(overview.status.reasons.filter((reason) => stage7.includes(reason.code))).toEqual([]);
  });

  test('emergency: B shows a state under Wiederherstellen and the help page', async () => {
    // 4. „Wiederherstellen": the folder of A from its target, with the one state A made.
    await b.getByRole('navigation').getByRole('link', { name: 'Wiederherstellen' }).click();
    await expect(b.getByRole('heading', { name: 'Wiederherstellen' })).toBeVisible();
    await expect(b.getByLabel('Was', { exact: true }).locator('option:checked')).toHaveText(FOLDER);
    await expect(b.getByLabel('Von', { exact: true }).locator('option:checked')).toHaveText(TARGET);
    const states = b.getByLabel('Stand', { exact: true });
    await expect(states.locator('option')).toHaveCount(1, { timeout: 60_000 });
    await expect(states).toHaveValue(/^[0-9a-f]{64}$/);

    // 5. „Einstellungen" › „Hilfe" opens the page.
    await b.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
    // Etappe 19: from here on every request of the page is noted, to see that the help page asks no other site.
    const asked: string[] = [];
    const note = (request: { url(): string }): void => {
      asked.push(request.url());
    };
    b.on('request', note);
    await b.getByRole('link', { name: t.settings.bands.helpAll, exact: true }).click();
    await expect(b.getByRole('heading', { name: t.help.title, level: 1 })).toBeVisible();
    expect(new URL(b.url()).pathname).toBe('/hilfe');
    await expect(b.locator('[data-section]')).toHaveCount(Object.keys(t.help.sections).length);

    // Etappe 19: the section on the program for the PC ends with its downloads, one link for each system, to the ZIP of
    // the released version at the public project. They are links only: nothing is fetched until someone clicks.
    const downloads = b.locator('[data-section="emergencyPc"]').getByRole('group', { name: t.help.downloads.title });
    await expect(downloads).toBeVisible();
    for (const system of PROGRAM_SYSTEMS) {
      const link = downloads.getByRole('link', { name: t.help.downloads.systems[system], exact: false });
      await expect(link).toHaveAttribute('href', programDownloadUrl(system));
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(link).toHaveAttribute('target', '_blank');
    }
    await expect(downloads.getByRole('link', { name: PROGRAM_RELEASES_ADDRESS, exact: false })).toHaveAttribute('href', PROGRAM_RELEASES_URL);
    b.off('request', note);
    const home = new URL(b.url()).host;
    expect(asked.filter((url) => /^https?:/.test(url) && new URL(url).host !== home)).toEqual([]);

    // Reading the target for „Wiederherstellen" wrote nothing there either.
    expect(await inTarget()).toEqual(before);

    // To the end: no answer and no event of B held the backup password or the emergency key.
    await Promise.all(pending);
    expect(streamEvents).toBeGreaterThan(0);
    expect(leaks).toEqual([]);
  });
});
