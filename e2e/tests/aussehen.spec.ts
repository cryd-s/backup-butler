import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { openContainerFiles, openVmTab } from './restore-open.ts';

// The pictures of the look (design A11): every page and every dialog the demo reaches, at 1360 and at 390 px, into
// e2e/shots/aussehen/<name>-1360.png and -390.png (the folder is not committed). Only with UB_SHOTS=1 (its own project
// and server, playwright.config.ts). A machine checks only what it can say for sure: nothing is wider than 390 px, and
// every state shape has visible words beside it. The pictures themselves are for a human eye; no pixel is compared.
//
// One walk through the app on the demo's server, in an order that reaches each state once: set-up, folders and the
// first run (ready, running, all backed up), the restore page, a second run after the big file is gone (a folder that
// shrank, one that is missing: „Bitte ansehen"; one waiting: „Läuft noch"; one switched off), the settings with their
// dialogs, the log, a run that fails (the target lacks its config for a moment), a USB disk that is not plugged in, the
// sign-in. Then the program for the PC opens the demo's target. A picture whose way fails is noted as missed, and the
// walk goes on; the checks at the end fail on what was missed among the pages, not among the extra dialogs.

const SHOTS = process.env.UB_SHOTS === '1';
const OUT = path.resolve(import.meta.dirname, '..', 'shots', 'aussehen');
const SIZES = [
  { tag: '1360', width: 1360, height: 900 },
  { tag: '390', width: 390, height: 800 },
] as const;
const PASSWORD = 'langes-passwort-1';
const BACKUP_PASSWORD = 'anderes-passwort-2';
/** The pictures every run must have (the plan's list); the others may be missed with a reason. */
const MUST = [
  'einrichten-konto', 'einrichten-passwort', 'einrichten-schluessel', 'einrichten-ziel', 'uebersicht-leer',
  'uebersicht-bereit', 'uebersicht-gesichert', 'uebersicht', 'wiederherstellen', 'wiederherstellen-auswahl',
  'protokoll', 'einstellungen', 'uebersicht-fehler', 'anmelden', 'programm-start', 'programm-offen',
  // Etappe 11 (T9.4): the map, the settings closed, opened and with only „Zeitplan“, the four steps to Google.
  'uebersicht-karte', 'einstellungen-zu', 'einstellungen-offen', 'einstellungen-zeitplan',
  'google-1', 'google-2', 'google-3', 'google-4',
];

/** What the walk saw: the pictures taken, the ones missed with why, and what the two checks found. */
const taken: string[] = [];
const missed: string[] = [];
const tooWide: string[] = [];
const mute: string[] = [];
/** Overview pages at 1360 px whose lists put the state at different x (one line each), and how many were measured. */
const columnsApart: string[] = [];
let columnsMeasured = 0;
/** What the check of the map „Was wohin geht" found wrong (T9.4), and whether it ran at all. */
const mapWrong: string[] = [];
let mapMeasured = false;

/** At 1360 px: the state shape stands at the same x in every list of the overview (A1's test 3). */
async function checkColumns(page: Page, name: string): Promise<void> {
  await page.setViewportSize({ width: 1360, height: 900 });
  const xs = await page.evaluate(stateColumns);
  if (xs.length < 2) return;
  columnsMeasured += 1;
  if (Math.max(...xs) - Math.min(...xs) > 1) columnsApart.push(`${name}: ${xs.join(', ')}`);
}

test.skip(!SHOTS, 'only with UB_SHOTS=1');
test.describe.configure({ mode: 'serial' });

/**
 * The demo folder of this project's server (playwright.config.ts: below e2e/shots, so the paths the pages show do not
 * name the user of the PC as the temp folder would).
 */
const demoDir = (): string => path.resolve(import.meta.dirname, '..', 'shots', 'demo');

/** How much an open dialog scrolls inside itself (it is fixed: a picture of the page would cut it at the window). */
function dialogOverflow(): number {
  const dialog = document.querySelector('[role="dialog"], dialog[open]');
  if (dialog === null) return 0;
  let most = 0;
  for (const el of [dialog, ...Array.from(dialog.querySelectorAll('*'))]) {
    const over = el.scrollHeight - el.clientHeight;
    if (over <= most) continue;
    const flow = getComputedStyle(el).overflowY;
    if (flow === 'auto' || flow === 'scroll') most = over;
  }
  return most;
}

/**
 * The width of the page and of an open dialog, where either is wider than the window; and every box that clips or
 * scrolls sideways (a list, the body of a dialog, a frame) whose content is wider than the box itself: text cut off
 * inside it makes neither the page nor the dialog wider. Excluded by name, where that is meant:
 * - `.ov-visually-hidden`: words only for a screen reader, in a box of 1 px that clips them on purpose;
 * - `.lg-table thead`: narrow, the log's header is only read out (log.css), in such a box of 1 px;
 * - `.st-table-head`: narrow, the header of the table „Zeitplan je Art" is only read out as well (settings.css, Etappe 11);
 * - `input`, `textarea`: a field scrolls its own text, the person sees the caret move.
 */
function widths(): string[] {
  const found: string[] = [];
  const page = document.documentElement.scrollWidth;
  if (page > window.innerWidth) found.push(`Seite ${page} px`);
  for (const dialog of Array.from(document.querySelectorAll('[role="dialog"], dialog[open]'))) {
    if (dialog.scrollWidth > dialog.clientWidth + 1) found.push(`Dialog ${dialog.scrollWidth} px in ${dialog.clientWidth} px`);
  }
  const meant = '.ov-visually-hidden, .lg-table thead, .st-table-head, input, textarea';
  for (const box of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
    if (box.matches(meant) || box.closest('[role="dialog"], dialog[open]') === box) continue;
    if (getComputedStyle(box).overflowX === 'visible') continue;
    const rect = box.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (box.scrollWidth > box.clientWidth + 1) {
      const name = `${box.tagName.toLowerCase()}${box.className === '' ? '' : `.${String(box.className).trim().split(/\s+/).join('.')}`}`;
      found.push(`${name}: Inhalt ${box.scrollWidth} px in ${box.clientWidth} px`);
    }
  }
  return found;
}

/** The x of the state shape of each list of entries (each group of the folders, Docker, VMs), left to right of the window. */
function stateColumns(): number[] {
  return Array.from(document.querySelectorAll('.it-list'))
    .map((list) => list.querySelector('.it-say > .si'))
    .filter((shape): shape is Element => shape !== null)
    .map((shape) => Math.round(shape.getBoundingClientRect().left));
}

/**
 * Every state shape on the page that is drawn, without words one can see beside it: in its parent or the parent's
 * parent a text that takes room on the page (text only for a screen reader, one pixel wide, does not count).
 * Excluded by name, where that is meant: a field of the calendar „Die letzten 4 Wochen" (`.ov-day`, Etappe 11, T4.7)
 * shows only its shape, its name stands there for a screen reader, and the legend under the table says the words.
 * The sign of a note behind a name (`.hint`, 20.12.2026, the owner's wish for short rows) shows only its shape as well:
 * its words appear with the pointer, the focus or a click, and they are the name of the sign for a screen reader.
 */
function muteShapes(): string[] {
  const seen = (root: Element): boolean => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const holder = node.parentElement;
      if (holder === null || (node.textContent ?? '').trim() === '') continue;
      const box = holder.getBoundingClientRect();
      const style = getComputedStyle(holder);
      if (box.width > 2 && box.height > 2 && style.visibility !== 'hidden' && style.opacity !== '0') return true;
    }
    return false;
  };
  const found: string[] = [];
  for (const shape of Array.from(document.querySelectorAll('svg.si'))) {
    const box = shape.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (shape.parentElement?.matches('.ov-weeks-table .ov-day, button.hint')) continue;
    let near = shape.parentElement;
    let words = false;
    for (let i = 0; i < 2 && near !== null && !words; i++, near = near.parentElement) words = seen(near);
    if (!words) found.push(`${shape.getAttribute('data-kind')} in <${shape.parentElement?.tagName.toLowerCase()} class="${shape.parentElement?.className}">`);
  }
  return found;
}

/** Both widths of the page as it is now, with the two checks at each; back to the wide window after. */
async function shoot(page: Page, name: string): Promise<void> {
  for (const size of SIZES) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await page.waitForTimeout(300);
    let height: number = size.height;
    for (let i = 0; i < 3; i++) {
      const extra = await page.evaluate(dialogOverflow);
      if (extra <= 0 || height >= 6000) break;
      height = Math.min(height + extra + 24, 6000);
      await page.setViewportSize({ width: size.width, height });
      await page.waitForTimeout(200);
    }
    // With a dialog open, the window as it is (grown to the dialog above): a picture of the whole page would show the
    // backdrop over the first screen only.
    const dialogOpen = (await page.getByRole('dialog').count()) > 0;
    // Without a dialog, the window as tall as the page: a bar that sticks to the window's bottom (the selection under
    // „Wiederherstellen") then stands at the page's end, not across its middle as in a picture of a short window.
    if (!dialogOpen) {
      const tall = Math.min(await page.evaluate(() => document.documentElement.scrollHeight), 8000);
      if (tall > height) {
        await page.setViewportSize({ width: size.width, height: tall });
        await page.waitForTimeout(200);
      }
    }
    await page.screenshot({ path: path.join(OUT, `${name}-${size.tag}.png`), fullPage: !dialogOpen, animations: 'disabled' });
    if (size.width === 390) for (const wide of await page.evaluate(widths)) tooWide.push(`${name}: ${wide}`);
    for (const shape of await page.evaluate(muteShapes)) mute.push(`${name}-${size.tag}: ${shape}`);
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  taken.push(name);
}

/** A way to a picture that may fail: noted as missed with its first line, an open dialog closed, and on. */
async function maybe(page: Page, name: string, way: () => Promise<void>): Promise<void> {
  try {
    await way();
  } catch (err) {
    missed.push(`${name}: ${String((err as Error).message).split('\n')[0]!.slice(0, 200)}`);
    await page.setViewportSize({ width: 1360, height: 900 }).catch(() => {});
    await closeDialogs(page);
  }
}

/** Closes every open dialog by its own way out („Abbrechen", „Schließen"), else with Escape. */
async function closeDialogs(page: Page): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const dialog = page.getByRole('dialog').last();
    if ((await dialog.count()) === 0) return;
    const out = dialog.getByRole('button', { name: /^(Abbrechen|Schließen)$/ }).last();
    if ((await out.count()) > 0) await out.click({ timeout: 3000 }).catch(() => {});
    else await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }
}

/** A file name of a dialog's title: lower case, umlauts spelled out, the rest a dash. */
function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

/**
 * Opens a dialog by `open`, takes its picture under `dialog-<title>` (or `name`), and closes it by its own way out. The
 * dialog's name comes from its title (aria-labelledby).
 */
async function dialogShot(page: Page, open: () => Promise<void>, name?: string): Promise<void> {
  await maybe(page, name ?? 'dialog', async () => {
    await open();
    const dialog = page.getByRole('dialog').last();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    // A dialog that reads first says so until its answer is there („Lädt …", „Die App prüft den Stand …", …).
    await expect(dialog.getByText(/^(Lädt|Die App prüft|Ordner werden geladen|Der Schlüssel wird geladen)/)).toHaveCount(0, { timeout: 30_000 });
    await page.waitForTimeout(400);
    const title = (await dialog.getAttribute('aria-label')) ?? (await dialog.evaluate((el) => {
      const id = el.getAttribute('aria-labelledby');
      return id === null ? '' : (document.getElementById(id)?.textContent ?? '');
    }));
    await shoot(page, name ?? `dialog-${slug(title)}`);
    await closeDialogs(page);
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 10_000 });
  });
}

/** The folders' area of the overview: the section that holds „Ordner hinzufügen". */
const folders = (page: Page): Locator => page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });
/** The area Docker or VMs: a section with its heading (the toggle in an h2). */
const area = (page: Page, heading: 'Docker' | 'VMs'): Locator => page.locator('section', { has: page.getByRole('heading', { name: heading }) });

/** Opens the entry `name` in `within` unless it is open. */
async function openEntry(within: Locator, name: string): Promise<void> {
  const button = within.getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

/** Closes the entry `name` in `within` if it is open. */
async function closeEntry(within: Locator, name: string): Promise<void> {
  const button = within.getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-expanded')) === 'true') await button.click();
}

/** The toggle in the h2 of the group `id` of the overview (Etappe 11: Ordner is a group like Docker and VMs). */
const groupToggle = (page: Page, id: 'folders' | 'docker' | 'vms'): Locator =>
  page.locator(`#bereich-${id}`).getByRole('heading', { level: 2 }).getByRole('button');

/** Opens the groups Ordner, Docker and VMs where they are closed (their state is kept in the browser). */
async function openAreas(page: Page): Promise<void> {
  for (const id of ['folders', 'docker', 'vms'] as const) {
    const toggle = groupToggle(page, id);
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  }
}

/** Closes the three groups of the overview, so that a picture shows the head, the map and the two panels. */
async function closeAreas(page: Page): Promise<void> {
  for (const id of ['folders', 'docker', 'vms'] as const) {
    const toggle = groupToggle(page, id);
    if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  }
}

/**
 * The map „Was wohin geht" (T9.4): at 1360 px its SVG is visible with one line per connection of a switched-on entry
 * to a target (counted from /api/overview, as the map counts them); at 390 px the SVG is not visible, the two lists
 * „Arten" and „Ziele" are. What is wrong goes into `mapWrong`; the test at the end fails on it.
 */
async function checkMap(page: Page): Promise<void> {
  type Pairs = { areas: { items: { enabled: boolean; pairs: { targetId: string }[] }[] }[]; targets: { id: string }[] };
  const overview = (await (await page.request.get('/api/overview')).json()) as Pairs;
  const expected = overview.areas
    .map((area) => overview.targets.filter((target) => area.items.some((item) => item.enabled && item.pairs.some((pair) => pair.targetId === target.id))).length)
    .reduce((sum, n) => sum + n, 0);
  if (expected === 0) mapWrong.push('keine Verbindung in /api/overview: nichts zu zählen');
  const map = page.locator('section.ov-map');
  const svg = map.locator('svg.ov-flow-svg');
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.waitForTimeout(300);
  if (!(await svg.isVisible())) mapWrong.push('1360: das Bild der Karte ist nicht sichtbar');
  const lines = await svg.locator('path.ov-link-path').count();
  if (lines !== expected) mapWrong.push(`1360: ${lines} Linien, ${expected} Verbindungen`);
  for (const name of ['Arten', 'Ziele']) {
    if (await map.getByRole('list', { name, exact: true }).isVisible()) mapWrong.push(`1360: die Liste „${name}" ist sichtbar`);
  }
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForTimeout(300);
  if (await svg.isVisible()) mapWrong.push('390: das Bild der Karte ist sichtbar');
  for (const name of ['Arten', 'Ziele']) {
    if (!(await map.getByRole('list', { name, exact: true }).isVisible())) mapWrong.push(`390: die Liste „${name}" ist nicht sichtbar`);
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  mapMeasured = true;
}

async function overview(page: Page): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  await expect(folders(page)).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(500);
}

/** „Ordner hinzufügen" with the share `name` of the demo and all its subfolders; `shotPrefix` takes the dialog's two steps. */
async function addFolder(page: Page, name: string, shotPrefix?: string): Promise<void> {
  await folders(page).getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  await expect(adding.getByRole('button', { name, exact: true })).toBeVisible({ timeout: 10_000 });
  if (shotPrefix !== undefined) await maybe(page, `${shotPrefix}-wahl`, () => shoot(page, `${shotPrefix}-wahl`));
  await adding.getByRole('button', { name, exact: true }).click();
  // „Diesen Ordner nehmen" adds it at once, like a tick; „Fertig" only closes.
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible({ timeout: 30_000 });
  if (shotPrefix !== undefined) await maybe(page, shotPrefix, () => shoot(page, shotPrefix));
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0, { timeout: 30_000 });
}

/** A share of the demo made here, with one small file: the demo has only Dokumente, Fotos and Medien. */
function makeShare(name: string): void {
  const dir = path.join(demoDir(), 'mnt', 'user', name, 'Unterlagen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'beispiel.txt'), `Eine Beispieldatei in ${name}.\n`);
}

/** A file of random bytes: without it the demo's run is over before a picture can show it running. */
function writeBigFile(file: string, megabytes: number): void {
  const fd = fs.openSync(file, 'w');
  const chunk = Buffer.alloc(16 * 1024 * 1024);
  try {
    for (let i = 0; i < megabytes / 16; i++) fs.writeSync(fd, randomFillSync(chunk));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * „Jetzt sichern" in the box on top; the box's heading names the end. Where the heading before the run may be the one
 * after it (`seeRun`), the run must be seen going first: each such run here holds a VM that the demo shuts down for a
 * second or more, so the heading stands long enough. A run that fails at once is not seen going.
 */
async function backUp(page: Page, end: string | RegExp, opts: { seeRun: boolean; shotWhileRunning?: string }): Promise<void> {
  const { shotWhileRunning } = opts;
  await overview(page);
  await page.getByRole('button', { name: 'Jetzt sichern' }).first().click();
  if (opts.seeRun) await expect(page.getByRole('heading', { name: 'Backup läuft' })).toBeVisible({ timeout: 30_000 });
  if (shotWhileRunning !== undefined) {
    await maybe(page, shotWhileRunning, async () => {
      await expect(page.getByRole('heading', { name: 'Backup läuft' })).toBeVisible({ timeout: 15_000 });
      // The bar of the box comes with the first share the run names.
      await page.locator('.pr').first().waitFor({ timeout: 10_000 }).catch(() => {});
      await shoot(page, shotWhileRunning);
      if ((await page.getByRole('heading', { name: 'Backup läuft' }).count()) === 0) {
        missed.push(`${shotWhileRunning}: der Lauf war vor dem schmalen Bild zu Ende`);
      }
    });
  }
  await expect(page.getByRole('heading', { name: end })).toBeVisible({ timeout: 240_000 });
  await page.waitForTimeout(800);
}

test('aussehen: pictures of every page and dialog the demo reaches', async ({ page }) => {
  test.setTimeout(25 * 60_000);
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const shares = path.join(demoDir(), 'mnt', 'user');

  // 1. Set-up: the account, the backup password, the key, the first target in <demo>/mnt/ziel.
  await page.goto('/');
  await expect(page.getByLabel('Benutzername')).toBeVisible();
  await shoot(page, 'einrichten-konto');
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
  await page.getByRole('button', { name: 'Konto anlegen' }).click();
  // Etappe 7: the choice before the backup password.
  await expect(page.getByRole('button', { name: 'Neu einrichten' })).toBeVisible();
  await shoot(page, 'einrichten-wahl');
  await page.getByRole('button', { name: 'Neu einrichten' }).click();
  await expect(page.getByText('Schritt 1 von 5')).toBeVisible();
  await shoot(page, 'einrichten-passwort');
  await page.getByLabel('Backup-Passwort', { exact: true }).fill(BACKUP_PASSWORD);
  await page.getByLabel('Backup-Passwort wiederholen').fill(BACKUP_PASSWORD);
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 2 von 5')).toBeVisible();
  await shoot(page, 'einrichten-schluessel');
  await page.getByLabel('Ich habe den Schlüssel gesichert.').check();
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await shoot(page, 'einrichten-ziel');
  await page.getByRole('button', { name: 'Ordner wählen' }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: 'ziel', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await maybe(page, 'dialog-ordner-waehlen', () => shoot(page, 'dialog-ordner-waehlen'));
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: 'Noch nichts gesichert' })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await shoot(page, 'uebersicht-leer');

  // 2. Folders: Dokumente with a big file, Projekte and Archiv (made here), Medien switched off before its first
  // backup; the container Nextcloud and the VM Windows 11 switched on (the VM with its question).
  writeBigFile(path.join(shares, 'Dokumente', 'Scans', 'grosse-datei.bin'), 256);
  makeShare('Projekte');
  makeShare('Archiv');
  await addFolder(page, 'Dokumente', 'dialog-ordner-hinzufuegen');
  await addFolder(page, 'Projekte');
  await addFolder(page, 'Archiv');
  await addFolder(page, 'Medien');
  const list = folders(page);
  await openEntry(list, 'Medien');
  await list.getByRole('switch', { name: 'Medien sichern' }).click();
  await expect(list.getByRole('switch', { name: 'Medien sichern' })).toHaveAttribute('aria-checked', 'false', { timeout: 30_000 });
  await closeEntry(list, 'Medien');
  await openAreas(page);
  const docker = area(page, 'Docker');
  await openEntry(docker, 'Nextcloud');
  await docker.getByRole('switch', { name: 'Nextcloud sichern' }).click();
  await expect(docker.getByRole('switch', { name: 'Nextcloud sichern' })).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
  const vms = area(page, 'VMs');
  await openEntry(vms, 'Windows 11');
  await vms.getByRole('switch', { name: 'Windows 11 sichern' }).click();
  const ask = page.getByRole('dialog', { name: 'Windows 11 sichern' });
  await expect(ask.getByRole('button', { name: 'Einschalten' })).toBeVisible({ timeout: 30_000 });
  await maybe(page, 'dialog-vm-einschalten', () => shoot(page, 'dialog-vm-einschalten'));
  await ask.getByRole('button', { name: 'Einschalten' }).click();
  await expect(ask).toHaveCount(0);
  await expect(vms.getByRole('switch', { name: 'Windows 11 sichern' })).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
  await page.waitForTimeout(800);
  await shoot(page, 'uebersicht-bereit');

  // Suggestions for Docker: Nextcloud is on, so the app names what it seems to need.
  await dialogShot(page, async () => {
    const hint = page.getByText(/Vorschl(ag|äge) für (eine )?Abhängigkeit(en)? unter Docker\./);
    await expect(hint).toBeVisible({ timeout: 15_000 });
    await hint.locator('..').getByRole('button', { name: 'Ansehen' }).click();
  }, 'dialog-vorschlaege');

  // 3. The first run: ready, running (box, bar), all backed up.
  await backUp(page, 'Alles gesichert', { seeRun: true, shotWhileRunning: 'uebersicht-lauf' });
  // The small button beside „Jetzt sichern": the menu of the kinds (21.12.2026).
  await maybe(page, 'uebersicht-teil-menue', async () => {
    await overview(page);
    await page.getByRole('button', { name: 'Nur einen Teil sichern' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await shoot(page, 'uebersicht-teil-menue');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    // Escape gives the focus back to the small button: taken away, so the next picture shows no focus ring.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  });
  await shoot(page, 'uebersicht-gesichert');

  // 4. Restore: the choice and the list of Dokumente, a selection, a restore of the big file into Medien (its progress
  // while it runs, its result), and the dialogs of the page.
  await page.getByRole('navigation').getByRole('link', { name: 'Wiederherstellen' }).click();
  const what = page.getByLabel('Was', { exact: true });
  await what.selectOption({ label: 'Dokumente' });
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Scans', exact: true })).toBeVisible({ timeout: 30_000 });
  await shoot(page, 'wiederherstellen');
  await page.getByRole('button', { name: 'Scans', exact: true }).click();
  await page.getByRole('checkbox', { name: 'grosse-datei.bin', exact: true }).check();
  const bar = page.getByRole('group', { name: '1 ausgewählt' });
  await expect(bar).toBeVisible();
  await shoot(page, 'wiederherstellen-auswahl');
  await dialogShot(page, () => bar.getByRole('button', { name: 'An den alten Platz …' }).click());
  await dialogShot(page, () => page.getByRole('button', { name: 'Stände löschen …' }).click());
  await maybe(page, 'wiederherstellen-fortschritt', async () => {
    await bar.getByRole('button', { name: 'In einen anderen Ordner …' }).click();
    const toFolder = page.getByRole('dialog', { name: 'In einen anderen Ordner' });
    await toFolder.getByRole('button', { name: 'user', exact: true }).click();
    await toFolder.getByRole('button', { name: 'Medien', exact: true }).click();
    await expect(toFolder.getByText('Medien', { exact: true })).toHaveAttribute('aria-current', 'location');
    await shoot(page, 'dialog-in-einen-anderen-ordner');
    await toFolder.getByRole('button', { name: 'Zurückholen', exact: true }).click();
    await expect(toFolder).toHaveCount(0);
    await page.locator('.rs-progress').first().waitFor({ timeout: 15_000 });
    await shoot(page, 'wiederherstellen-fortschritt');
    await expect(page.getByText(/^Fertig: 1 Datei nach .+ zurückgeholt\.$/)).toBeVisible({ timeout: 120_000 });
    await shoot(page, 'wiederherstellen-fertig');
  });
  // The tab „Docker“: the list of the containers to tick, the window for several, then the files of one of them.
  await maybe(page, 'wiederherstellen-docker', async () => {
    await page.getByRole('tab', { name: 'Docker', exact: true }).click();
    const list = page.getByRole('tabpanel', { name: 'Docker' });
    await expect(list.getByRole('checkbox', { name: 'Nextcloud', exact: true })).toBeVisible({ timeout: 30_000 });
    await shoot(page, 'wiederherstellen-docker');
    await list.getByRole('checkbox', { name: 'Alle auswählen' }).check();
    await shoot(page, 'wiederherstellen-docker-auswahl');
    await dialogShot(page, () => list.getByRole('button', { name: 'Ausgewählte zurückspielen …' }).click());
    await list.getByRole('checkbox', { name: 'Alle auswählen' }).uncheck();
  });
  await maybe(page, 'wiederherstellen-container', async () => {
    await openContainerFiles(page, 'Nextcloud');
    await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 60_000 });
    // The roots of the container, not „Lädt …".
    await expect(page.getByRole('main').getByText(/^Lädt/)).toHaveCount(0, { timeout: 30_000 });
    await shoot(page, 'wiederherstellen-container');
  });
  await dialogShot(page, () => page.getByRole('button', { name: 'Ganzen Container zurückspielen …' }).click());
  await maybe(page, 'wiederherstellen-vm', async () => {
    await openVmTab(page);
    await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 60_000 });
    // The roots of the VM, not „Lädt …".
    await expect(page.getByRole('main').getByText(/^Lädt/)).toHaveCount(0, { timeout: 30_000 });
    await shoot(page, 'wiederherstellen-vm');
  });
  await dialogShot(page, () => page.getByRole('button', { name: 'Ganze VM zurückspielen …' }).click());

  // 5. A second run after the big file is gone (Dokumente shrank: its old states are held), Archiv gone from the disk,
  // then Fotos added (it waits for its first backup): every group of the folders has an entry.
  fs.rmSync(path.join(shares, 'Dokumente', 'Scans', 'grosse-datei.bin'));
  await backUp(page, /^(Achtung|Alles gesichert)$/, { seeRun: true });
  fs.rmSync(path.join(shares, 'Archiv'), { recursive: true, force: true });
  await overview(page);
  await addFolder(page, 'Fotos');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Achtung' })).toBeVisible({ timeout: 30_000 });
  for (const group of ['Bitte ansehen', 'Läuft noch', 'In Ordnung', 'Ausgeschaltet']) {
    await expect(folders(page).getByRole('heading', { name: new RegExp(`^${group} \\d+$`) }), group).toBeVisible();
  }
  await shoot(page, 'uebersicht-gruppen');
  await openAreas(page);
  await checkColumns(page, 'uebersicht-gruppen');
  await openEntry(folders(page), 'Dokumente');
  await openEntry(area(page, 'Docker'), 'Nextcloud');
  await openEntry(area(page, 'VMs'), 'Windows 11');
  await page.waitForTimeout(500);
  await shoot(page, 'uebersicht');
  await checkColumns(page, 'uebersicht');
  await maybe(page, 'uebersicht-archiv', async () => {
    await closeEntry(folders(page), 'Dokumente');
    await openEntry(folders(page), 'Archiv');
    // Its subfolders are loaded when it opens: the picture shows them, not „Lädt …".
    await expect(folders(page).getByText(/^Lädt/)).toHaveCount(0, { timeout: 30_000 });
    await shoot(page, 'uebersicht-archiv');
    await closeEntry(folders(page), 'Archiv');
  });

  // The dialogs of the overview.
  await openEntry(folders(page), 'Dokumente');
  await dialogShot(page, () => folders(page).getByRole('button', { name: 'Wohin und wie lange' }).click());
  await dialogShot(page, () => folders(page).getByRole('button', { name: 'Entfernen', exact: true }).click(), 'dialog-ordner-entfernen');
  await dialogShot(page, () => area(page, 'Docker').getByRole('button', { name: 'Wohin und wie lange' }).click());
  await dialogShot(page, async () => {
    await area(page, 'Docker').locator('.dk-needs').getByRole('button', { name: 'ändern' }).click({ timeout: 5000 });
  }, 'dialog-braucht');
  await dialogShot(page, () => area(page, 'VMs').getByRole('button', { name: 'Wohin und wie lange' }).click(), 'dialog-vm-wohin');
  await dialogShot(page, async () => {
    await overview(page);
    await folders(page).getByRole('button', { name: 'Ordner hinzufügen' }).click();
  }, 'dialog-ordner-hinzufuegen-leer');

  // Etappe 11 (T9.4): the map „Was wohin geht", the four weeks and the curve, the groups closed (at 390 the lists of the
  // map); the map is checked at both widths; then the groups open again for the rest of the walk.
  await maybe(page, 'uebersicht-karte', async () => {
    await overview(page);
    await closeAreas(page);
    await page.waitForTimeout(500);
    await shoot(page, 'uebersicht-karte');
    await checkMap(page);
    await openAreas(page);
  });
  // Should the way above have failed half-way, the groups are open again for the pictures of the failed run below.
  await openAreas(page).catch(() => {});

  // 6. Settings: every part, then each dialog of a button „ändern", „Jetzt aufräumen", the emergency key, and „Ziel
  // hinzufügen" once for each kind.
  await page.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(800);
  await shoot(page, 'einstellungen');
  const changes = page.getByRole('main').getByRole('button', { name: 'ändern', exact: true });
  const changeCount = await changes.count();
  for (let i = 0; i < Math.min(changeCount, 6); i++) await dialogShot(page, () => changes.nth(i).click());
  await dialogShot(page, () => page.getByRole('button', { name: 'Jetzt aufräumen' }).first().click());
  await maybe(page, 'dialog-notfallschluessel', async () => {
    await page.getByRole('button', { name: 'Notfallschlüssel anzeigen' }).click();
    const key = page.getByRole('dialog', { name: 'Notfallschlüssel' });
    await expect(key).toBeVisible();
    await shoot(page, 'dialog-notfallschluessel-passwort');
    await key.getByLabel('Passwort deines Kontos').fill(PASSWORD);
    await key.getByRole('button', { name: 'Anzeigen' }).click();
    await expect(key.getByText('Was du im Notfall brauchst')).toBeVisible({ timeout: 30_000 });
    await shoot(page, 'dialog-notfallschluessel');
    await closeDialogs(page);
  });
  await maybe(page, 'ziel-hinzufuegen', async () => {
    await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
    const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
    const kinds = adding.getByRole('radio');
    await expect(kinds.first()).toBeVisible();
    const count = await kinds.count();
    for (let i = 0; i < count; i++) {
      const label = (await kinds.nth(i).evaluate((el) => (el as HTMLInputElement).labels?.[0]?.textContent ?? '')) || String(i + 1);
      await maybe(page, `ziel-hinzufuegen-${slug(label)}`, async () => {
        await kinds.nth(i).check();
        await page.waitForTimeout(400);
        await shoot(page, `ziel-hinzufuegen-${slug(label)}`);
      });
    }
    await closeDialogs(page);
  });

  // Etappe 11 (T9.4): the settings as a first visit sees them (only „Ziele" open: the stored value removed), then after
  // „Alle aufklappen". The project presets every band open (playwright.config.ts); „Alle aufklappen" stores that again.
  await maybe(page, 'einstellungen-zu', async () => {
    await page.evaluate(() => localStorage.removeItem('ub.settings.open'));
    await page.reload();
    await expect(page.locator('details#ziele')).toHaveAttribute('open', '');
    await expect(page.locator('details#zeitplan')).not.toHaveAttribute('open');
    await page.waitForTimeout(800);
    await shoot(page, 'einstellungen-zu');
  });
  await maybe(page, 'einstellungen-offen', async () => {
    await page.getByRole('button', { name: 'Alle aufklappen', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible();
    await page.waitForTimeout(500);
    await shoot(page, 'einstellungen-offen');
  });
  // „Zeitplan" alone, with a daily overall schedule twelve hours ahead, so that the timeline „Die nächsten 24 Stunden"
  // has something to show (it stays for the rest of the walk; no run of it falls into the walk's minutes).
  await maybe(page, 'einstellungen-zeitplan', async () => {
    const at = new Date(Date.now() + 12 * 3600_000);
    const clock = `${String(at.getHours()).padStart(2, '0')}:00`;
    await page.locator('.st-overall').getByRole('button', { name: 'ändern' }).click();
    const overall = page.getByRole('dialog', { name: 'Gesamtzeitplan' });
    await overall.getByRole('radio', { name: 'Täglich' }).check();
    await overall.getByLabel('Uhrzeit').fill(clock);
    await overall.getByRole('button', { name: 'Speichern' }).click();
    await expect(overall).toHaveCount(0, { timeout: 30_000 });
    await expect(page.locator('.st-overall')).toContainText(`täglich ${clock}`);
    await page.evaluate(() => localStorage.setItem('ub.settings.open', '{"open":["zeitplan"]}'));
    await page.reload();
    await expect(page.locator('details#zeitplan')).toHaveAttribute('open', '');
    await expect(page.locator('details#ziele')).not.toHaveAttribute('open');
    await page.waitForTimeout(800);
    await shoot(page, 'einstellungen-zeitplan');
  });
  await page.evaluate(() => localStorage.setItem('ub.settings.open', '{"all":true}'));
  await page.reload();

  // Etappe 11 (T9.4): the way to the Google access, one picture per station of its track.
  await maybe(page, 'google', async () => {
    await page.goto('/einstellungen/google');
    const track = page.getByRole('list', { name: 'Die vier Schritte' });
    await expect(track.getByRole('button')).toHaveCount(4, { timeout: 30_000 });
    for (let n = 1; n <= 4; n++) {
      await maybe(page, `google-${n}`, async () => {
        await track.getByRole('button', { name: new RegExp(`^${n}\\. `) }).click();
        await expect(page.getByText(`Schritt ${n} von 4`, { exact: true })).toBeVisible();
        await page.waitForTimeout(400);
        await shoot(page, `google-${n}`);
      });
    }
  });

  // 7. The log with the newest run open.
  await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
  const runs = page.getByRole('table', { name: 'Protokoll' }).locator('tbody');
  await expect(runs.first()).toBeVisible({ timeout: 30_000 });
  await runs.first().getByRole('button', { expanded: false }).first().click();
  await page.waitForTimeout(500);
  await shoot(page, 'protokoll');

  // 7b. The lists as they are since 21.12.2026, before the run that fails (a healthy overview): a tick alone adds a
  // folder, a share with only subfolders has a row of its own, several folders are removed at once, and the
  // switched-off containers can be hidden (and no longer count).
  await maybe(page, 'uebersicht-hauptordner', async () => {
    // A share of its own: „Fotos" is an entry as a whole by now, and a share beside its own subfolders has two rows.
    for (const sub of ['2024', 'Alben']) {
      fs.mkdirSync(path.join(shares, 'Reisen', sub), { recursive: true });
      fs.writeFileSync(path.join(shares, 'Reisen', sub, 'beispiel.txt'), 'Eine Beispieldatei.\n');
    }
    await overview(page);
    await folders(page).getByRole('button', { name: 'Ordner hinzufügen' }).click();
    const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
    await expect(adding.getByRole('button', { name: 'Reisen', exact: true })).toBeVisible({ timeout: 10_000 });
    // With more than one target „Sichern in" has a tick per target; with the one target here it is a sentence.
    const local = adding.getByRole('checkbox', { name: 'Lokale Platte', exact: true });
    if ((await local.count()) > 0) await local.check();
    await adding.getByRole('button', { name: 'Reisen', exact: true }).click();
    await adding.getByRole('checkbox', { name: '2024 auswählen', exact: true }).check();
    await expect(adding.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible({ timeout: 30_000 });
    await adding.getByRole('checkbox', { name: 'Alben auswählen', exact: true }).check();
    await expect(adding.getByRole('heading', { name: '2 Ordner hinzugefügt' })).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await shoot(page, 'dialog-ordner-hinzufuegen-haken');
    await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
    await expect(adding).toHaveCount(0, { timeout: 30_000 });
    const list = folders(page);
    await expect(list.getByText('nur 2 Unterordner')).toBeVisible({ timeout: 30_000 });
    await openEntry(list, 'Reisen');
    await page.waitForTimeout(500);
    await shoot(page, 'uebersicht-hauptordner');
  });
  await maybe(page, 'dialog-ordner-entfernen-mehrere', async () => {
    const list = folders(page);
    await list.getByRole('button', { name: 'Mehrere auswählen' }).click();
    // The tick of the share picks both of its subfolders.
    await list.getByRole('checkbox', { name: 'Reisen auswählen', exact: true }).check();
    await expect(list.getByText('2 ausgewählt')).toBeVisible();
    await page.waitForTimeout(300);
    await shoot(page, 'uebersicht-ordner-auswahl');
    await list.getByRole('button', { name: 'Entfernen …' }).click();
    const removing = page.getByRole('dialog', { name: '2 Ordner entfernen?' });
    await expect(removing).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(400);
    await shoot(page, 'dialog-ordner-entfernen-mehrere');
    await removing.getByRole('button', { name: '2 Ordner entfernen', exact: true }).click();
    await expect(removing).toHaveCount(0, { timeout: 30_000 });
    await expect(list.getByText('nur 2 Unterordner')).toHaveCount(0, { timeout: 30_000 });
    await list.getByRole('button', { name: 'Fertig', exact: true }).click();
    await expect(list.getByRole('checkbox')).toHaveCount(0);
  });
  await maybe(page, 'uebersicht-ausgeblendet', async () => {
    await overview(page);
    await openAreas(page);
    const docker = area(page, 'Docker');
    // How many are backed up depends on the runs before; how many there are does not.
    await expect(docker).toContainText(/\d von 4 gesichert/);
    await docker.getByRole('button', { name: 'Ausgeschaltete ausblenden' }).click();
    // Three switched-off containers and „diese App": hidden, and the count knows only what is left.
    await expect(docker.getByText('4 ausgeblendet', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(docker).toContainText(/\d von 1 gesichert/);
    await page.waitForTimeout(500);
    await shoot(page, 'uebersicht-ausgeblendet');
    await docker.getByRole('button', { name: 'anzeigen', exact: true }).click();
    await expect(docker.getByRole('heading', { name: 'Ausgeblendet' })).toBeVisible();
    await page.waitForTimeout(300);
    await shoot(page, 'uebersicht-ausgeblendet-offen');
    await docker.getByRole('button', { name: 'Alle einblenden' }).click();
    await expect(docker.getByText(/ausgeblendet$/)).toHaveCount(0, { timeout: 30_000 });
    await expect(docker).toContainText(/\d von 4 gesichert/);
  });

  // 8. A run that fails: the target lacks its config file for the run, and gets it back after.
  const config = path.join(demoDir(), 'mnt', 'ziel', 'config');
  fs.renameSync(config, `${config}-weg`);
  try {
    await backUp(page, /^Fehler$/, { seeRun: false });
    await shoot(page, 'uebersicht-fehler');
    await checkColumns(page, 'uebersicht-fehler');
    await maybe(page, 'einstellungen-fehler', async () => {
      await page.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
      await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(1500);
      await shoot(page, 'einstellungen-fehler');
    });
    await maybe(page, 'protokoll-fehler', async () => {
      await page.getByRole('navigation').getByRole('link', { name: 'Protokoll' }).click();
      await expect(runs.first()).toBeVisible({ timeout: 30_000 });
      await runs.first().getByRole('button', { expanded: false }).first().click();
      await page.waitForTimeout(500);
      await shoot(page, 'protokoll-fehler');
    });
  } finally {
    fs.renameSync(`${config}-weg`, config);
  }

  // 9. A USB disk that is not plugged in: a target on a disk below <demo>/mnt/disks, then the disk's folder gone.
  await maybe(page, 'einstellungen-usb-fehlt', async () => {
    const disk = path.join(demoDir(), 'mnt', 'disks', 'Platte');
    fs.mkdirSync(path.join(disk, 'backup'), { recursive: true });
    await page.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
    await page.getByRole('button', { name: 'Ziel hinzufügen' }).click();
    const adding = page.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await adding.getByRole('radio', { name: 'USB-Platte' }).check();
    await adding.getByRole('button', { name: 'Ordner wählen' }).click();
    const choose = page.getByRole('dialog', { name: 'Ordner wählen' });
    await choose.getByRole('button', { name: 'Platte', exact: true }).click();
    await choose.getByRole('button', { name: 'backup', exact: true }).click();
    await choose.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
    await expect(choose).toHaveCount(0);
    await shoot(page, 'ziel-hinzufuegen-usb-ausgefuellt');
    await adding.getByRole('button', { name: 'Ziel anlegen' }).click();
    await expect(adding).toHaveCount(0, { timeout: 60_000 });
    fs.rmSync(disk, { recursive: true, force: true });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Gesamtzeitplan' })).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2000);
    await shoot(page, 'einstellungen-usb-fehlt');
  });

  // 10. Signing out: the sign-in page.
  await page.getByRole('button', { name: 'Abmelden' }).click();
  await expect(page.getByLabel('Passwort', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await shoot(page, 'anmelden');
});

// ---------- the program for the PC (the pattern of program.spec.ts) ----------

const PROGRAM_MAIN = path.resolve(import.meta.dirname, '..', '..', 'program', 'src', 'main.ts');
/** The address in the program's text window, with the one-time key. */
const ADDRESS_LINE = /(http:\/\/127\.0\.0\.1:(\d+)\/\?k=[A-Za-z0-9_-]+)/;

/** The environment of the program: this process's, with the home, temp and cache folders of the test. */
function programEnv(home: string, temp: string): Record<string, string> {
  const own: Record<string, string> = {
    HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'), XDG_CACHE_HOME: path.join(home, '.cache'), UB_PROGRAM_NO_BROWSER: '1',
  };
  const env: Record<string, string> = {};
  const replaced = new Set(Object.keys(own).map((key) => key.toUpperCase()));
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !replaced.has(key.toUpperCase())) env[key] = value;
  return { ...env, ...own };
}

/** Ends the program by its own process id, with what it started; nothing when it has ended. */
function killProgram(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
}

test('aussehen: the program for the PC, first page and a target open', async ({ page }) => {
  test.setTimeout(5 * 60_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Below e2e/shots as the demo folder: the page may show the home folder, and the temp folder's path names the user.
  const work = fs.mkdtempSync(path.join(path.dirname(OUT), 'programm-'));
  const home = path.join(work, 'home', 'benutzer-e2e');
  const temp = path.join(work, 'temp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(temp);
  const child = spawn(process.execPath, [PROGRAM_MAIN], {
    env: programEnv(home, temp), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let text = '';
      const read = (chunk: Buffer): void => {
        text += chunk.toString('utf8');
        const match = ADDRESS_LINE.exec(text);
        if (match !== null) resolve(match[1]!);
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', read);
      child.once('close', (code) => reject(new Error(`Das Programm endete vor seiner Adresse (${code}): ${text}`)));
    });
    await page.goto(address);
    await expect(page.getByRole('heading', { name: 'Wo liegen deine Backups?' })).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(500);
    await shoot(page, 'programm-start');
    // Each kind of place once, as the first page shows it.
    const kinds = page.getByRole('radio');
    const count = await kinds.count();
    for (let i = 0; i < count; i++) {
      const label = (await kinds.nth(i).evaluate((el) => (el as HTMLInputElement).labels?.[0]?.textContent ?? '')) || String(i + 1);
      await maybe(page, `programm-art-${slug(label)}`, async () => {
        await kinds.nth(i).check();
        await page.waitForTimeout(300);
        await shoot(page, `programm-art-${slug(label).slice(0, 24)}`);
      });
    }
    // The demo's target as a folder this PC sees, with the backup password: the restore view inside the program.
    await page.getByRole('radio', { name: 'In einem Ordner, den dieser PC sieht (USB-Platte, Netzwerkfreigabe)' }).check();
    await page.getByLabel('Ordner auf diesem PC', { exact: true }).fill(path.join(demoDir(), 'mnt', 'ziel'));
    await page.getByLabel('Backup-Passwort oder Notfallschlüssel', { exact: true }).fill(BACKUP_PASSWORD);
    await page.getByRole('button', { name: 'Öffnen', exact: true }).click();
    await expect(page.getByLabel('Stand', { exact: true }).locator('option').first()).toBeAttached({ timeout: 90_000 });
    await page.waitForTimeout(1500);
    await shoot(page, 'programm-offen');
    await maybe(page, 'programm-auswahl', async () => {
      await page.getByLabel('Was', { exact: true }).selectOption({ label: 'Dokumente' });
      await page.getByRole('button', { name: 'Scans', exact: true }).click({ timeout: 30_000 });
      await page.getByRole('checkbox', { name: 'beispiel-1.txt', exact: true }).check();
      await expect(page.getByRole('group', { name: '1 ausgewählt' })).toBeVisible();
      await shoot(page, 'programm-auswahl');
    });
  } finally {
    killProgram(child);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('aussehen: nothing is wider than 390 px', () => {
  fs.writeFileSync(
    path.join(OUT, 'liste.txt'),
    [`Bilder (${taken.length}):`, ...taken, '', `Nicht erreicht (${missed.length}):`, ...missed, '',
      `Zu breit (${tooWide.length}):`, ...tooWide, '', `Formen ohne Worte (${mute.length}):`, ...mute, '',
      `Zustand nicht an einer Stelle (${columnsApart.length} von ${columnsMeasured} gemessen):`, ...columnsApart, '',
      `Karte (${mapMeasured ? 'geprüft' : 'nicht geprüft'}, ${mapWrong.length} falsch):`, ...mapWrong, ''].join('\n'),
  );
  expect(MUST.filter((name) => !taken.includes(name)), 'pictures the walk must take').toEqual([]);
  expect(tooWide).toEqual([]);
});

test('aussehen: the state stands at the same x in every group of the overview, in Docker and in VMs', () => {
  expect(columnsMeasured).toBeGreaterThan(0);
  expect(columnsApart).toEqual([]);
});

test('aussehen: every state shape has visible words beside it', () => {
  expect(taken.length).toBeGreaterThan(0);
  expect(mute).toEqual([]);
});

test('aussehen: the map shows its picture with a line per connection at 1360 px, its two lists at 390 px', () => {
  expect(mapMeasured).toBe(true);
  expect(mapWrong).toEqual([]);
});
