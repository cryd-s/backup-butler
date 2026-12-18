import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Download, Page } from '@playwright/test';
import { runResticForTest, testResticBinary } from '../../server/src/restic/test-binary.ts';
import { t } from '../../web/src/strings.ts';

// The program for the PC, clicked through in a real browser: started from the sources (node program/src/main.ts, the
// page from web/dist-program, so `npm run build:program` comes first), on a port the system chooses, without opening a
// browser of its own. Its test target is a folder made here with the real restic: one state of a folder „Dokumente", as
// the app backs up a folder. The program sees a home folder and a temp folder of this test only, so „Dieser PC" shows a
// folder the test controls and its session folder lies where the test can look. It ends in every case: through
// „Beenden" in the test, else by force in afterEach (on Windows a program left running keeps the files locked).

const PASSWORD = 'e2e-backup-passwort-1';
const FOLDER = 'Dokumente';
const VERTRAEGE = 'Vertr\u00e4ge';
const MIETE = 'Miete f\u00fcr Januar: 850 Euro.\n';
const STROM = 'Strom f\u00fcr Januar: 60 Euro.\n';
/** The name of the test's home folder: the first entry under „Dieser PC". */
const HOME_NAME = 'benutzer-e2e';
/** The target's folder: the program names a folder target after the last part of its path. */
const TARGET_NAME = 'Backups e2e';
const SESSION_PREFIX = 'ub-wiederherstellen-';
/** The address in the program's text window (texts.address in program/src/texts.ts), with the one-time key. */
const ADDRESS_LINE = /(http:\/\/127\.0\.0\.1:(\d+)\/\?k=[A-Za-z0-9_-]+)/;
const MAIN = path.resolve(import.meta.dirname, '..', '..', 'program', 'src', 'main.ts');

/** The program as started: its output and its end. */
interface Running {
  child: ChildProcess;
  output: string[];
  /** The process ended and its output is read to the end (the child's 'close': the last line of the text window is in). */
  exited: Promise<void>;
  end: { code: number | null; signal: string | null } | null;
}

let work: string | null = null;
let running: Running | null = null;

/** Each file below `dir` (relative path with /) with its hash, size and time of change; folders with their names. */
function fingerprint(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      found[rel] = 'dir';
      continue;
    }
    const stat = fs.statSync(full);
    found[rel] = `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.size} ${stat.mtimeMs}`;
  }
  return found;
}

/** The target in `<base>/<TARGET_NAME>`: one state of `<base>/quelle/Dokumente`, tagged as the app tags a folder. */
function makeTarget(base: string): { target: string; repoId: string } {
  const source = path.join(base, 'quelle', FOLDER);
  fs.mkdirSync(path.join(source, VERTRAEGE), { recursive: true });
  fs.writeFileSync(path.join(source, VERTRAEGE, 'Miete.txt'), MIETE);
  fs.writeFileSync(path.join(source, VERTRAEGE, 'Strom.txt'), STROM);
  const passwordFile = path.join(base, 'passwort');
  fs.writeFileSync(passwordFile, PASSWORD);
  const target = path.join(base, TARGET_NAME);
  const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(base, 'restic-cache') };
  const restic = (args: string[]): string => {
    // The target before the arguments: after `--` restic takes everything as a path to back up.
    const result = runResticForTest(testResticBinary(), [`--repo=${target}`, ...args], env);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  restic(['init', '--json']);
  restic(['backup', '--json', '--tag=kind-folder,item-e2e1', '--host=e2e', '--', source]);
  const repoId = (JSON.parse(restic(['cat', 'config', '--json', '--no-lock'])) as { id: string }).id;
  return { target, repoId };
}

/**
 * The environment of the program: this process's, with the home folder, the temp folder and the cache folder of the
 * test. On Windows the names of the environment know no case: every spelling of a key set here is dropped first.
 *
 * Etappe 14: the program's own lines (its text window, the name of a new folder) follow the language of the system.
 * These tests read German, so the program is told German here, whatever the machine says: LC_ALL wins over
 * LC_MESSAGES, LANG and the system's own setting (program/src/lang.ts). Without it the test is green on a German PC
 * and red on an English one, as the run at GitHub on 15.12.2026 showed.
 */
function programEnv(home: string, temp: string): Record<string, string> {
  const own: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    UB_PROGRAM_NO_BROWSER: '1',
    LC_ALL: 'de_DE.UTF-8',
  };
  const env: Record<string, string> = {};
  const replaced = new Set(Object.keys(own).map((key) => key.toUpperCase()));
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !replaced.has(key.toUpperCase())) env[key] = value;
  }
  return { ...env, ...own };
}

/** Every line of `stream`, without its line break. */
function eachLine(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    rest += chunk;
    for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
      onLine(rest.slice(0, end).replace(/\r$/, ''));
      rest = rest.slice(end + 1);
    }
  });
  stream.on('end', () => {
    if (rest !== '') onLine(rest);
  });
}

/** Starts the program; resolves with its address once its text window names it. */
function startProgram(env: Record<string, string>): { started: Running; address: Promise<string> } {
  // Its own process group on macOS and Linux: an end by force takes restic with it.
  const child = spawn(process.execPath, [MAIN], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
  });
  const started: Running = { child, output: [], exited: Promise.resolve(), end: null };
  let found!: (address: string) => void;
  let gone!: (err: Error) => void;
  const address = new Promise<string>((resolve, reject) => {
    found = resolve;
    gone = reject;
  });
  // 'close', not 'exit': output may still arrive after the process has ended.
  started.exited = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      started.end = { code, signal };
      gone(new Error(`Das Programm endete vor seiner Adresse (${code ?? signal}): ${started.output.join(' | ')}`));
      resolve();
    });
    child.once('error', (err) => {
      started.end = { code: null, signal: null };
      gone(err);
      resolve();
    });
  });
  const onLine = (line: string): void => {
    started.output.push(line);
    const match = ADDRESS_LINE.exec(line);
    if (match !== null) found(match[1]!);
  };
  eachLine(child.stdout!, onLine);
  eachLine(child.stderr!, onLine);
  return { started, address };
}

/** Resolves true when `promise` settles within `ms`, else false. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ends the program by force, with everything it started (restic); nothing when it has ended. Synchronous. */
function killProgram(program: Running): void {
  const pid = program.child.pid;
  if (program.end !== null || pid === undefined) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
}

/** Should the worker end before afterEach ran, the program goes with it. */
process.once('exit', () => {
  if (running !== null) killProgram(running);
});

test.afterEach(async () => {
  if (running !== null) {
    killProgram(running);
    await within(running.exited, 10_000);
    running = null;
  }
  if (work !== null) {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    work = null;
  }
});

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

/**
 * The entries of a small ZIP (no ZIP64) from its central directory: the name (UTF-8) and whether the entry has bit 3 of
 * the general purpose flags, the sign of a data descriptor after the data.
 */
function zipEntries(zip: Buffer): { name: string; dataDescriptor: boolean }[] {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  expect(end, 'end of central directory').toBeGreaterThanOrEqual(0);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const found: { name: string; dataDescriptor: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const flags = zip.readUInt16LE(at + 8);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    found.push({ name: zip.toString('utf8', at + 46, at + 46 + nameLength), dataDescriptor: (flags & 0x08) !== 0 });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return found;
}

/** The program's session folders in `temp`. */
function sessionFolders(temp: string): string[] {
  return fs.readdirSync(temp).filter((name) => name.startsWith(SESSION_PREFIX));
}

test('program: a folder target opened by hand, a file into a new folder on the PC, a download, an emergency file of another target, quit', async ({ page }) => {
  // Two openings, a restore and a download with the real restic.
  test.setTimeout(180_000);
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-e2e-program-'));
  const { target, repoId } = makeTarget(work);
  const targetBefore = fingerprint(target);
  const home = path.join(work, 'home', HOME_NAME);
  const into = path.join(home, 'ziel-e2e');
  fs.mkdirSync(into, { recursive: true });
  const temp = path.join(work, 'temp');
  fs.mkdirSync(temp);

  const { started, address: addressFound } = startProgram(programEnv(home, temp));
  running = started;
  const address = await addressFound;
  const origin = new URL(address).origin;
  // The text window's first lines, as texts.ts has them.
  expect(started.output).toContain(
    'Dieses Fenster offen lassen, solange du zur\u00fcckholst. Zum Beenden schlie\u00dfen, auch bevor du den PC herunterf\u00e4hrst oder neu startest.',
  );
  // The one session folder of this start, in the temp folder of the test.
  expect(sessionFolders(temp)).toHaveLength(1);

  // The whole browser context is watched, the tab of the download included: nothing but the program's own server.
  const context = page.context();
  const foreign: string[] = [];
  context.on('request', (r) => {
    if (new URL(r.url()).origin !== origin) foreign.push(r.url());
  });
  // Every console error fails the run, a violation of the Content-Security-Policy among them.
  const consoleErrors: string[] = [];
  context.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  // 1. „Wo liegen deine Backups?": a folder this PC sees, its path typed, the backup password, „Öffnen".
  await page.goto(address);
  await expect(page.getByRole('heading', { name: 'Wo liegen deine Backups?' })).toBeVisible();
  await expect(page.getByText(/^Version /)).toBeVisible();
  await page.getByRole('radio', { name: 'In einem Ordner, den dieser PC sieht (USB-Platte, Netzwerkfreigabe)' }).check();
  await page.getByLabel('Ordner auf diesem PC', { exact: true }).fill(target);
  await page.getByLabel('Backup-Passwort oder Notfallschl\u00fcssel', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: '\u00d6ffnen', exact: true }).click();

  // 2. „Was" the folder of the state, „Von" the target named after its folder, its one state.
  const what = page.getByLabel('Was', { exact: true });
  const from = page.getByLabel('Von', { exact: true });
  const stateChoice = page.getByLabel('Stand', { exact: true });
  await expect(what.locator('option:checked')).toHaveText(FOLDER, { timeout: 60_000 });
  await expect(from.locator('option:checked')).toHaveText(TARGET_NAME);
  await expect(stateChoice.locator('option')).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByText(/ \u00b7 der einzige Stand in Backups e2e$/)).toBeVisible();

  // 3. Into „Verträge", Miete.txt ticked: the program offers neither the old place nor deleting states.
  await page.getByRole('button', { name: VERTRAEGE, exact: true }).click({ timeout: 30_000 });
  await expect(page.locator('.rs-trail').getByText(VERTRAEGE, { exact: true })).toHaveAttribute('aria-current', 'location');
  await page.getByRole('checkbox', { name: 'Miete.txt', exact: true }).check();
  const bar = page.getByRole('group', { name: '1 ausgew\u00e4hlt' });
  await expect(bar).toBeVisible();
  await expect(page.getByRole('button', { name: 'An den alten Platz \u2026' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'St\u00e4nde l\u00f6schen \u2026' })).toHaveCount(0);

  // 4. „In einen anderen Ordner …": „Dieser PC" › the home folder › ziel-e2e, „Zurückholen".
  await bar.getByRole('button', { name: 'In einen anderen Ordner \u2026' }).click();
  const toFolder = page.getByRole('dialog', { name: 'In einen anderen Ordner' });
  await expect(toFolder.getByText('Dieser PC', { exact: true })).toHaveAttribute('aria-current', 'location');
  await toFolder.getByRole('button', { name: HOME_NAME, exact: true }).click();
  await toFolder.getByRole('button', { name: 'ziel-e2e', exact: true }).click();
  await expect(toFolder.getByText('ziel-e2e', { exact: true })).toHaveAttribute('aria-current', 'location');
  await toFolder.getByRole('button', { name: 'Zur\u00fcckholen', exact: true }).click();
  await expect(toFolder).toHaveCount(0);
  await expect(page.getByText(/^Fertig: 1 Datei nach .+ zur\u00fcckgeholt\.$/)).toBeVisible({ timeout: 90_000 });
  // The one new folder in ziel-e2e, named after the folder and the state; the sentence names its real path.
  const made = fs.readdirSync(into);
  expect(made).toHaveLength(1);
  expect(made[0]).toMatch(/^Dokumente \(Stand \d{4}-\d\d-\d\d \d\d-\d\d\)$/);
  const newFolder = path.join(fs.realpathSync.native(into), made[0]!);
  await expect(page.getByText(`Fertig: 1 Datei nach ${newFolder} zur\u00fcckgeholt.`, { exact: true })).toBeVisible();
  // Only the ticked file came back, with the content of the state.
  expect(fs.readdirSync(newFolder)).toEqual([VERTRAEGE]);
  expect(fs.readdirSync(path.join(newFolder, VERTRAEGE))).toEqual(['Miete.txt']);
  expect(fs.readFileSync(path.join(newFolder, VERTRAEGE, 'Miete.txt'), 'utf8')).toBe(MIETE);

  // 5. „Herunterladen" of the other file of „Verträge": the browser gets the file of the state under its own name.
  await page.getByRole('checkbox', { name: 'Miete.txt', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Strom.txt', exact: true }).check();
  const downloading = nextDownload(page);
  await bar.getByRole('link', { name: 'Herunterladen' }).click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  expect(download.suggestedFilename()).toBe('Strom.txt');
  expect(fs.readFileSync(await download.path(), 'utf8')).toBe(STROM);
  // The tab the link opened has nothing to show once the file has come.
  for (const tab of context.pages()) if (tab !== page) await tab.close();

  // 5b. „Herunterladen" of the folder „Verträge": a ZIP of that name with the files in it. The program on Windows writes
  // the ZIP itself (no file with bit 3 of the flags: for a file up to 64 KiB the writer knows its size and CRC before the
  // header, so it needs no data descriptor; the check works because the fixture's files are small); elsewhere it is
  // restic's own (every file with bit 3). No name needs a change here, so there is no „Geänderte Namen.txt".
  await page.getByRole('checkbox', { name: 'Strom.txt', exact: true }).uncheck();
  await page.locator('.rs-trail').getByRole('button', { name: FOLDER, exact: true }).click({ timeout: 30_000 });
  await page.getByRole('checkbox', { name: VERTRAEGE, exact: true }).check();
  await expect(bar).toBeVisible();
  const folderDownloading = nextDownload(page);
  await bar.getByRole('link', { name: 'Herunterladen' }).click();
  const folderDownload = await folderDownloading;
  expect(await folderDownload.failure()).toBeNull();
  expect(folderDownload.suggestedFilename()).toBe(`${VERTRAEGE}.zip`);
  const entries = zipEntries(fs.readFileSync(await folderDownload.path()));
  const names = entries.map((entry) => entry.name);
  expect(names).toContain(`${VERTRAEGE}/Miete.txt`);
  expect(names).toContain(`${VERTRAEGE}/Strom.txt`);
  expect(names).not.toContain('Geänderte Namen.txt');
  const files = entries.filter((entry) => !entry.name.endsWith('/'));
  expect(files.length).toBeGreaterThanOrEqual(2);
  for (const file of files) expect(file.dataDescriptor).toBe(process.platform !== 'win32');
  for (const tab of context.pages()) if (tab !== page) await tab.close();

  // 6. „Anderes Ziel öffnen" with an emergency file that names this folder's target with another id: the page takes the
  // file, asks for the folder on this PC, and after „Öffnen" the program says that another target lies there; the page
  // says how to open the copy of another target (without the file).
  await page.getByRole('button', { name: 'Anderes Ziel \u00f6ffnen' }).click();
  const otherId = repoId.startsWith('e') ? 'f'.repeat(64) : 'e'.repeat(64);
  const emergencyFile = {
    format: 'unraid-backup-notfall',
    version: 1,
    createdAt: '2026-12-01T10:00:00.000Z',
    appVersion: '0.1.0',
    targets: [{ name: 'Lokale Platte', kind: 'usb', repoId: otherId, path: '/mnt/disks/usb/backup' }],
  };
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Notfalldatei \u00f6ffnen \u2026' }).click();
  await (await choosing).setFiles({ name: 'backup-notfall.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(emergencyFile), 'utf8') });
  await expect(page.getByRole('radio', { name: 'In einem Ordner, den dieser PC sieht (USB-Platte, Netzwerkfreigabe)' })).toBeChecked();
  await expect(page.getByText(/^Auf dem Server lag dieses Ziel unter \/mnt\/disks\/usb\/backup\. /)).toBeVisible();
  await page.getByLabel('Ordner auf diesem PC', { exact: true }).fill(target);
  await page.getByLabel('Backup-Passwort oder Notfallschl\u00fcssel', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: '\u00d6ffnen', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'In diesem Ordner liegt ein anderes Ziel' })).toHaveText(
    'In diesem Ordner liegt ein anderes Ziel als das, das die Notfalldatei f\u00fcr einen Ordner nennt. Ist es die Kopie eines anderen Ziels, zum Beispiel ein aus Google Drive oder OneDrive heruntergeladener Ordner, w\u00e4hle oben \u201eBeenden\u201c, starte das Programm neu und \u00f6ffne den Ordner ohne Notfalldatei.',
    { timeout: 60_000 },
  );
  // Both password fields are empty again: the secret went with the one request.
  await expect(page.getByLabel('Backup-Passwort oder Notfallschl\u00fcssel', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: 'Abbrechen', exact: true }).click();

  // 7. „Beenden": the page says so, the program ends with 0, its session folder is gone.
  await page.getByRole('button', { name: 'Beenden', exact: true }).click();
  await expect(page.getByText('Das Programm ist beendet. Du kannst dieses Fenster schlie\u00dfen.', { exact: true })).toBeVisible();
  expect(await within(started.exited, 30_000)).toBe(true);
  expect(started.end).toEqual({ code: 0, signal: null });
  expect(started.output).toContain('Das Programm ist beendet. Du kannst dieses Fenster schlie\u00dfen.');
  expect(sessionFolders(temp)).toEqual([]);
  // No secret in the text window.
  expect(started.output.join('\n')).not.toContain(PASSWORD);

  // The program never wrote into the target.
  expect(fingerprint(target)).toEqual(targetBefore);
  expect(foreign).toEqual([]);
  // The only one: the browser's own note on the refusal of the emergency file's target.
  const otherTarget = new RegExp(
    `^Failed to load resource: the server responded with a status of 409 \\(Conflict\\) \\[${origin.replace(/[.]/g, '\\.')}/api/program/open\\]$`,
  );
  expect(consoleErrors.filter((line) => !otherTarget.test(line))).toEqual([]);
  expect(consoleErrors.filter((line) => otherTarget.test(line))).toHaveLength(1);
});

/** The container and the VM of the second test (Etappe 8, Design 5.10). */
const CONTAINER = 'nextcloud';
const VM = 'Windows 11';
const VM_UUID = '5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';
const NOTIZ = 'Eine Notiz von Nextcloud.\n';

/**
 * The target in `<base>/<TARGET_NAME>` with one state of a container and one of a VM, tagged and laid out as the app
 * backs them up: the container's data folder, a file of its own and its folder in memory (<…>/container/<name>, which
 * names it); the VM's disk file and its folder in memory (<…>/vm/<uuid>; the disk's folder names it). The folders in
 * memory lie in the test's folder, not below /dev/shm, so the program lists them as saved paths.
 */
function makeUnitsTarget(base: string): { target: string; appdata: string } {
  const source = path.join(base, 'quelle');
  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const appdata = path.join(source, 'mnt', 'user', 'appdata', CONTAINER);
  write(path.join(appdata, 'config', 'config.php'), '<?php $CONFIG = [];\n');
  write(path.join(appdata, 'data', 'notiz.txt'), NOTIZ);
  const conf = path.join(source, 'mnt', 'cache', `${CONTAINER}.conf`);
  write(conf, 'port=443\n');
  const containerMeta = path.join(source, 'shm', 'container', CONTAINER);
  write(path.join(containerMeta, 'template.xml'), `<Container><Name>${CONTAINER}</Name></Container>\n`);
  const disk = path.join(source, 'mnt', 'user', 'domains', VM, 'vdisk1.img');
  write(disk, 'Anfang der Platte\n');
  const vmMeta = path.join(source, 'shm', 'vm', VM_UUID);
  write(path.join(vmMeta, 'vm.xml'), `<domain><name>${VM}</name></domain>\n`);

  const passwordFile = path.join(base, 'passwort');
  fs.writeFileSync(passwordFile, PASSWORD);
  const target = path.join(base, TARGET_NAME);
  const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(base, 'restic-cache') };
  const restic = (args: string[]): void => {
    // The target before the arguments: after `--` restic takes everything as a path to back up.
    const result = runResticForTest(testResticBinary(), [`--repo=${target}`, ...args], env);
    expect(result.status, result.stderr).toBe(0);
  };
  restic(['init', '--json']);
  restic(['backup', '--json', '--tag=kind-docker,item-e2ec1', '--host=e2e', '--', containerMeta, appdata, conf]);
  restic(['backup', '--json', '--tag=kind-vm,item-e2ev1', '--host=e2e', '--', disk, vmMeta]);
  return { target, appdata };
}

test('program: a target with a container and a VM, a container path into a new folder', async ({ page }) => {
  // One opening and one restore with the real restic.
  test.setTimeout(180_000);
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-e2e-program-'));
  const { target, appdata } = makeUnitsTarget(work);
  const targetBefore = fingerprint(target);
  const home = path.join(work, 'home', HOME_NAME);
  const into = path.join(home, 'ziel-e2e');
  fs.mkdirSync(into, { recursive: true });
  const temp = path.join(work, 'temp');
  fs.mkdirSync(temp);

  const { started, address: addressFound } = startProgram(programEnv(home, temp));
  running = started;
  const address = await addressFound;
  const origin = new URL(address).origin;
  const context = page.context();
  const foreign: string[] = [];
  context.on('request', (r) => {
    if (new URL(r.url()).origin !== origin) foreign.push(r.url());
  });
  const consoleErrors: string[] = [];
  context.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`${m.text()} [${m.location().url}]`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${e.name}: ${e.message}`));

  // 1. The folder of the target typed, the backup password, „Öffnen".
  await page.goto(address);
  await page.getByRole('radio', { name: 'In einem Ordner, den dieser PC sieht (USB-Platte, Netzwerkfreigabe)' }).check();
  await page.getByLabel('Ordner auf diesem PC', { exact: true }).fill(target);
  await page.getByLabel('Backup-Passwort oder Notfallschlüssel', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Öffnen', exact: true }).click();

  // 2. „Was": the container, then the VM, with the app's names; the container chosen, its one state.
  const what = page.getByLabel('Was', { exact: true });
  await expect(what.locator('option')).toHaveText([t.docker.row.nameWithKind(CONTAINER), t.restore.vm.label(VM)], { timeout: 60_000 });
  await expect(what.locator('option:checked')).toHaveText(t.docker.row.nameWithKind(CONTAINER));
  await expect(page.getByLabel('Stand', { exact: true }).locator('option')).toHaveCount(1, { timeout: 30_000 });

  // 3. The top level of the container: its saved paths; the program offers no „Ganzen Container zurückspielen …".
  const appdataRow = page.getByRole('button', { name: appdata, exact: true });
  await expect(appdataRow).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: t.docker.whole.button })).toHaveCount(0);

  // 4. Into the data folder of the container, notiz.txt ticked, „In einen anderen Ordner …" to ziel-e2e.
  await appdataRow.click();
  await page.getByRole('button', { name: 'data', exact: true }).click({ timeout: 30_000 });
  await page.getByRole('checkbox', { name: 'notiz.txt', exact: true }).check({ timeout: 30_000 });
  const bar = page.getByRole('group', { name: '1 ausgewählt' });
  await expect(bar.getByRole('button', { name: 'An den alten Platz …' })).toHaveCount(0);
  await bar.getByRole('button', { name: 'In einen anderen Ordner …' }).click();
  const toFolder = page.getByRole('dialog', { name: 'In einen anderen Ordner' });
  await toFolder.getByRole('button', { name: HOME_NAME, exact: true }).click();
  await toFolder.getByRole('button', { name: 'ziel-e2e', exact: true }).click();
  await expect(toFolder.getByText('ziel-e2e', { exact: true })).toHaveAttribute('aria-current', 'location');
  await toFolder.getByRole('button', { name: 'Zurückholen', exact: true }).click();
  await expect(toFolder).toHaveCount(0);

  // 5. The result, and under it what the files of a container are without Docker (containerDone).
  await expect(page.getByText(/^Fertig: 1 Datei nach .+ zurückgeholt\.$/)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(t.program.restore.containerDone, { exact: true })).toBeVisible();
  // One new folder in ziel-e2e; in it the one ticked file, with the text of the state.
  const made = fs.readdirSync(into);
  expect(made).toHaveLength(1);
  const newFolder = path.join(into, made[0]!);
  const files = fs.readdirSync(newFolder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  expect(files.map((entry) => entry.name)).toEqual(['notiz.txt']);
  expect(fs.readFileSync(path.join(files[0]!.parentPath, 'notiz.txt'), 'utf8')).toBe(NOTIZ);

  // 6. The VM: its disk file at its top level, and no „Ganze VM zurückspielen …" either.
  await what.selectOption({ label: t.restore.vm.label(VM) });
  await expect(page.getByRole('button', { name: path.join(work, 'quelle', 'mnt', 'user', 'domains', VM, 'vdisk1.img'), exact: true }))
    .toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: t.restore.vm.wholeButton })).toHaveCount(0);
  await expect(page.getByRole('button', { name: t.docker.whole.button })).toHaveCount(0);

  // 7. „Beenden": the program ends with 0.
  await page.getByRole('button', { name: 'Beenden', exact: true }).click();
  await expect(page.getByText('Das Programm ist beendet. Du kannst dieses Fenster schließen.', { exact: true })).toBeVisible();
  expect(await within(started.exited, 30_000)).toBe(true);
  expect(started.end).toEqual({ code: 0, signal: null });
  expect(started.output.join('\n')).not.toContain(PASSWORD);

  // The program never wrote into the target, and asked nothing but itself.
  expect(fingerprint(target)).toEqual(targetBefore);
  expect(foreign).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
