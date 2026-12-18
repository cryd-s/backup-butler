import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OUT_NAMES, textsOf, TRY_EXE, WINDOW_EXE } from './build.ts';

// The window on this Windows PC, without GitHub (B8, plan task 2):
//
//   node program/window/try.ts            (after `npm run build:program`)
//
// Only on Windows, never in the CI. Everything goes into %TEMP%\ub-try-<random>, and the programs it starts see that
// folder's `temp` as their TEMP: their session folders and the window's user data folder lie there too.
//
//  1. A checkout as the job `window` has it (program/window, program/build/pins.ts, web/public/icon.png, no
//     package.json), and in it `node program/window/build.ts --try`, as the job runs it.
//  2. Tree A as in the ZIP, in a path with a space and an umlaut: Wiederherstellen.exe and the DLLs, the Node that runs
//     this, program/dist/program.mjs, web/dist-program as `web`, restic and rclone (RESTIC_BIN/RCLONE_BIN, else from
//     PATH). The two managed DLLs carry the mark of a download (Zone.Identifier, ZoneId=3), as Explorer's "Alle
//     extrahieren" leaves it on the files of a downloaded ZIP. `Wiederherstellen.exe --check <log>`: `ende 0`, the
//     version of WebView2, no `?k=` in the log.
//  3. Tree B with stand-in.mjs as program.mjs and the TRY build: `--try <log>`. The window shows the stand-in's page
//     (without taking the focus), downloads twice into a folder of the try (the window is not active, so its own list
//     "Downloads" waits each time and the program in front keeps the foreground; the try runs what Activated runs and
//     the list opens, once; the helper never has the focus), shows the answer 409, logs the foreign link and stops the foreign navigation, hears
//     zurueckholen:an, is closed twice (M5 "Nein", then "Ja") and ends in the measured order. Two pictures are left in
//     the folder of the try: the page (fenster.png) and the window with its list "Downloads" (downloadliste.png).
//
// It ends only processes it started, by their own number. TRY_STAGE=2 or 3 forces step 2 or 3 of the ladder in tree B
// instead (visible, for looking at; the person closes it; nothing is checked).

const HERE = import.meta.dirname;
const REPO = path.resolve(HERE, '..', '..');
/** The downloads of stand-in.mjs and their sizes. */
const DOWNLOADS: Record<string, number> = { 'datei.txt': 4096, 'ordner.zip': 300_000 };
const BUILD_MS = 300_000;
const CHECK_MS = 120_000;
const TRY_MS = 180_000;
const DLLS = [OUT_NAMES.core, OUT_NAMES.winforms, OUT_NAMES.loader];
/** The mark Windows puts on a downloaded file, and Explorer on every file it extracts from a downloaded ZIP. */
const DOWNLOAD_MARK = '[ZoneTransfer]\r\nZoneId=3\r\n';
/** The pictures that stay in the folder of the try. */
const PICTURES = ['fenster.png', 'downloadliste.png'];

let failures = 0;
/** What this script started; ended once it has ended (a number of an ended process may already belong to another). */
const started: { what: string; pid: number; ended: boolean }[] = [];

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

function expectThat(pass: boolean, what: string): void {
  if (pass) return;
  failures++;
  say(`FEHLER ${what}`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Ends a process this script started, with all it started, by its own number. */
function endByNumber(pid: number): void {
  const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

/** An .exe from the environment (an absolute path) or from PATH; null when there is none. */
function toolOf(name: string, key: string): string | null {
  const given = process.env[key];
  if (given !== undefined && path.isAbsolute(given) && fs.existsSync(given)) return given;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const file = path.join(dir, `${name}.exe`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** Starts a program of the try and waits for its end, at most `ms` (null: no limit); its exit code, null after the limit. */
async function runAndWait(what: string, file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, ms: number | null, hidden: boolean): Promise<number | null> {
  const child = spawn(file, args, { cwd, env, stdio: 'ignore', windowsHide: hidden });
  const entry = { what, pid: child.pid ?? -1, ended: child.pid === undefined };
  started.push(entry);
  child.once('exit', () => {
    entry.ended = true;
  });
  return await new Promise<number | null>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (ms !== null) {
      timer = setTimeout(() => {
        say(`FEHLER ${what} nach ${ms / 1000} s nicht beendet; beendet ueber seine Nummer`);
        failures++;
        if (child.pid !== undefined) endByNumber(child.pid);
        resolve(null);
      }, ms);
    }
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      say(`FEHLER ${what}: ${error.message}`);
      failures++;
      resolve(null);
    });
  });
}

function readLog(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line !== '') : [];
}

/**
 * A folder with all it holds. Not fs.cpSync: under Node 25.8.1 on Windows it copies nothing, without an error, when the
 * target path holds an umlaut (seen on 2026-12-04), and tree A lies in such a path.
 */
function copyTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyTree(path.join(from, entry.name), path.join(to, entry.name));
    else fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/** Hard link when the volume allows it (node.exe is large), else a copy. */
function linkOrCopy(from: string, to: string): void {
  try {
    fs.linkSync(from, to);
  } catch {
    fs.copyFileSync(from, to);
  }
}

async function main(): Promise<number> {
  if (process.platform !== 'win32') {
    say('try.ts laeuft nur unter Windows.');
    return 1;
  }
  const programMjs = path.join(REPO, 'program', 'dist', 'program.mjs');
  const webDist = path.join(REPO, 'web', 'dist-program');
  if (!fs.existsSync(programMjs) || !fs.existsSync(path.join(webDist, 'program.html'))) {
    say('Erst `npm run build:program` ausfuehren.');
    return 1;
  }
  const restic = toolOf('restic', 'RESTIC_BIN');
  const rclone = toolOf('rclone', 'RCLONE_BIN');
  if (restic === null || rclone === null) {
    say('restic und rclone fehlen (RESTIC_BIN/RCLONE_BIN oder PATH).');
    return 1;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-try-'));
  const temp = path.join(root, 'temp');
  fs.mkdirSync(temp);
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: temp, TMP: temp };
  const picture = path.join(root, 'fenster.png');
  const listPicture = path.join(root, 'downloadliste.png');
  const stage = process.env.TRY_STAGE === '2' || process.env.TRY_STAGE === '3' ? process.env.TRY_STAGE : null;
  say(`Ordner des Versuchs: ${root}`);
  try {
    // 1. The checkout of the job window, and the build in it.
    const checkout = path.join(root, 'checkout');
    fs.cpSync(HERE, path.join(checkout, 'program', 'window'), { recursive: true, filter: (from) => !from.endsWith('.test.ts') });
    fs.mkdirSync(path.join(checkout, 'program', 'build'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'program', 'build', 'pins.ts'), path.join(checkout, 'program', 'build', 'pins.ts'));
    fs.mkdirSync(path.join(checkout, 'web', 'public'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'web', 'public', 'icon.png'), path.join(checkout, 'web', 'public', 'icon.png'));
    const windowDist = path.join(root, 'window-dist');
    const built = spawnSync(process.execPath, [path.join('program', 'window', 'build.ts'), '--version', '0.0.0-try', '--out', windowDist, '--cache', path.join(root, 'cache'), '--try'],
      { cwd: checkout, env, encoding: 'utf8', timeout: BUILD_MS, windowsHide: true });
    if (built.pid !== undefined) started.push({ what: 'build.ts', pid: built.pid, ended: true });
    say('--- Bau (build.ts im Checkout des Jobs window) ---');
    for (const line of `${built.stdout ?? ''}${built.stderr ?? ''}`.split(/\r?\n/)) if (line.trim() !== '') say(line);
    if (built.status !== 0) {
      expectThat(false, `build.ts endete mit ${built.status ?? built.signal}`);
      return 1;
    }

    // 2. Tree A and the check mode.
    const topA = path.join(root, 'Baum \u00e4', 'Wiederherstellen');
    const programmA = path.join(topA, 'programm');
    fs.mkdirSync(programmA, { recursive: true });
    fs.copyFileSync(path.join(windowDist, WINDOW_EXE), path.join(topA, WINDOW_EXE));
    for (const dll of DLLS) fs.copyFileSync(path.join(windowDist, dll), path.join(programmA, dll));
    // The download mark on the two DLLs the window loads itself (review I1): it must load them all the same.
    for (const dll of [OUT_NAMES.core, OUT_NAMES.winforms]) {
      const mark = `${path.join(programmA, dll)}:Zone.Identifier`;
      fs.writeFileSync(mark, DOWNLOAD_MARK);
      expectThat(fs.readFileSync(mark, 'utf8') === DOWNLOAD_MARK, `die Download-Markierung auf ${dll}`);
    }
    say(`Download-Markierung (ZoneId=3) auf ${OUT_NAMES.core} und ${OUT_NAMES.winforms} in Baum A`);
    fs.copyFileSync(process.execPath, path.join(programmA, 'node.exe'));
    fs.copyFileSync(programMjs, path.join(programmA, 'program.mjs'));
    copyTree(webDist, path.join(programmA, 'web'));
    expectThat(fs.existsSync(path.join(programmA, 'web', 'program.html')), 'die Seite in Baum A');
    fs.copyFileSync(restic, path.join(programmA, 'restic.exe'));
    fs.copyFileSync(rclone, path.join(programmA, 'rclone.exe'));
    const checkLog = path.join(root, 'pruefung.log');
    const checkCode = await runAndWait('Wiederherstellen.exe --check', path.join(topA, WINDOW_EXE), ['--check', checkLog], topA, env, CHECK_MS, true);
    const check = readLog(checkLog);
    say('--- Log von --check ---');
    for (const line of check) say(line);
    say(`Code ${checkCode}`);
    const prefixes = ['adresse http://127.0.0.1:', 'seite 200', 'webview2 ', 'node 0', 'sitzungsordner weg', 'ende 0'];
    expectThat(check.length === prefixes.length && prefixes.every((prefix, at) => check[at]!.startsWith(prefix)), `--check: die Zeilen ${prefixes.join(' | ')}`);
    expectThat(/^adresse http:\/\/127\.0\.0\.1:\d+\/$/.test(check[0] ?? ''), '--check: die Adresse ohne Schluessel');
    expectThat(/^webview2 \d+(\.\d+)+$/.test(check[2] ?? ''), '--check: die Version von WebView2 (die DLLs mit der Download-Markierung geladen)');
    expectThat(!check.join('\n').includes('?k='), '--check: kein ?k= im Log');
    expectThat(checkCode === 0, '--check endet mit 0');

    // 3. Tree B with the stand-in and the TRY build.
    const topB = path.join(root, 'Baum B', 'Wiederherstellen');
    const programmB = path.join(topB, 'programm');
    fs.mkdirSync(programmB, { recursive: true });
    fs.copyFileSync(path.join(root, TRY_EXE), path.join(topB, TRY_EXE));
    for (const dll of DLLS) fs.copyFileSync(path.join(windowDist, dll), path.join(programmB, dll));
    linkOrCopy(path.join(programmA, 'node.exe'), path.join(programmB, 'node.exe'));
    fs.copyFileSync(path.join(HERE, 'stand-in.mjs'), path.join(programmB, 'program.mjs'));
    const tryLog = path.join(root, 'versuch.log');
    const tryCode = await runAndWait(`${TRY_EXE} --try`, path.join(topB, TRY_EXE), ['--try', tryLog], topB, env, stage === null ? TRY_MS : null, false);
    const log = readLog(tryLog);
    say(`--- Log des TRY-Baus${stage === null ? '' : ` (Stufe ${stage})`} ---`);
    for (const line of log) say(line);
    say(`Code ${tryCode}`);
    if (stage !== null) return failures === 0 ? 0 : 1;

    // The texts as the build shows them, against Texte.cs (umlauts and quotation marks, N17).
    // The TRY build names the language it chose (Texte.German); Texte.cs holds both, as De<name> and En<name>.
    const language = log.includes('texte Language en') ? 'En' : 'De';
    expectThat(log.includes('texte Language de') || log.includes('texte Language en'), 'Sprache der Texte genannt');
    const texts = textsOf(fs.readFileSync(path.join(HERE, 'Texte.cs'), 'utf8'));
    for (const [name, text] of Object.entries(texts)) {
      if (name.startsWith(language)) expectThat(log.includes(`texte ${name.slice(2)} ${text}`), `Text ${name} wie in Texte.cs`);
    }
    const has = (line: string): boolean => log.includes(line);
    const at = (line: string): number => log.indexOf(line);
    const starts = (prefix: string): string | undefined => log.find((line) => line.startsWith(prefix));
    expectThat(starts('webview2 ') !== undefined, 'Version der WebView2-Laufzeit');
    expectThat(/^seite geladen http:\/\/127\.0\.0\.1:\d+\/$/.test(starts('seite geladen ') ?? ''), 'Seite geladen');
    for (const [name, size] of Object.entries(DOWNLOADS)) {
      expectThat(has(`herunterladen ${name} ${size}`), `herunterladen ${name} ${size}`);
      const file = path.join(root, 'downloads', name);
      expectThat(fs.existsSync(file) && fs.statSync(file).size === size, `${name} mit ${size} Byte im Ordner des Versuchs`);
    }
    expectThat(log.filter((line) => line === 'seite noch da').length === 2, 'die Seite noch da (nach dem Herunterladen und nach der Navigation)');
    // The list "Downloads" never pulls the owner out of another program. The TRY window is never active, so for both
    // downloads the list waits and the program in front keeps the foreground; what Activated runs (run by the try)
    // opens it, once. The list opening at once in the active window is only in the probe with the real page.
    const waits = log.filter((line) => line.startsWith('downloadliste wartet ')).length;
    const stays = log.filter((line) => line.startsWith('downloadliste zu, vordergrund bleibt ')).length;
    expectThat(waits === 2 && stays === 2 && !log.some((line) => line.startsWith('downloadliste sofort ')), 'Liste wartet bei beiden Downloads, der Vordergrund bleibt');
    expectThat(at('aktivierung nachgestellt') < at('downloadliste offen'), 'erst die Aktivierung öffnet die Liste');
    for (const line of ['downloadliste offen', 'vordergrund bleibt beim programm davor', 'downloadliste nach aktivierung offen', 'downloadliste nur einmal', '409 sichtbar', 'fremd geloggt link example.invalid', 'navigation abgebrochen example.invalid',
      'seite meldet zurueckholen:an', `frage ${texts.M5}`, 'm5 nein', 'fenster bleibt', 'm5 ja', 'node weg 0', 'sitzungsordner weg', 'browser weg',
      'benutzerordner weg', 'ende 0']) {
      expectThat(has(line), line);
    }
    expectThat(at('m5 nein') < at('fenster bleibt') && at('fenster bleibt') < at('m5 ja') && at('m5 ja') < at('node weg 0'), 'Reihenfolge m5 nein, fenster bleibt, m5 ja, node weg');
    expectThat(!log.some((line) => line.startsWith('fehler ')), 'keine Zeile fehler');
    expectThat(!log.join('\n').includes('?k='), 'kein ?k= im Log');
    expectThat(tryCode === 0, `${TRY_EXE} endet mit 0`);
    expectThat(fs.existsSync(picture) && fs.statSync(picture).size > 0, 'Bild der Seite');
    expectThat(fs.existsSync(listPicture) && fs.statSync(listPicture).size > 0, 'Bild des Fensters mit der Liste Downloads');

    // Independently of the log: the processes by their numbers, and the folders in the try's temp.
    const pidOf = (prefix: string): number | null => {
      const line = starts(prefix);
      return line === undefined ? null : Number(line.slice(prefix.length));
    };
    const browserPid = pidOf('browser pid ');
    const nodePid = pidOf('node pid ');
    expectThat(browserPid !== null && !alive(browserPid), `Browser-Prozess von WebView2 (${browserPid}) beendet`);
    expectThat(nodePid !== null && !alive(nodePid), `Node (${nodePid}) beendet`);
    const left = fs.readdirSync(temp).filter((name) => name.startsWith('ub-wiederherstellen-'));
    expectThat(left.length === 0, `keine Ordner ub-wiederherstellen-* im Temp des Versuchs (${left.join(', ')})`);

    say('--- Bericht ---');
    say(`WebView2-Laufzeit: ${(starts('webview2 ') ?? '').slice('webview2 '.length)}`);
    say(`Log von --check: ${check.join(' | ')}`);
    for (const [name, size] of Object.entries(DOWNLOADS)) {
      const file = path.join(root, 'downloads', name);
      say(`Datei ${name}: ${fs.existsSync(file) ? fs.statSync(file).size : 'fehlt'} Byte (erwartet ${size})`);
    }
    for (const line of ['aktivierung nachgestellt', 'downloadliste offen', 'downloadliste nach dem bild offen', 'vordergrund bleibt beim programm davor', 'downloadliste nur einmal', '409 sichtbar', 'fremd geloggt link example.invalid',
      'navigation abgebrochen example.invalid', 'm5 nein', 'm5 ja', 'node weg 0', 'sitzungsordner weg', 'benutzerordner weg', 'browser weg']) {
      say(`${line}: ${has(line) ? 'ja' : 'NEIN'}`);
    }
    say(`Bilder: ${picture}, ${listPicture}`);
    return failures === 0 ? 0 : 1;
  } finally {
    // Whatever it started and is still there, by its number; then the folder of the try but the pictures.
    for (const { what, pid, ended } of started) {
      if (!ended && alive(pid)) {
        say(`${what} (${pid}) laeuft noch; beendet ueber seine Nummer`);
        endByNumber(pid);
      }
    }
    for (const name of fs.readdirSync(root)) {
      if (PICTURES.includes(name)) continue;
      fs.rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
    if (fs.readdirSync(root).length === 0) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    say(`Gestartet und beendet: ${started.map(({ what, pid }) => `${what} (${pid})`).join(', ')}`);
    say(fs.existsSync(root) ? `Im Ordner des Versuchs bleiben nur die Bilder: ${root}` : 'Der Ordner des Versuchs ist entfernt.');
  }
}

main().then((code) => process.exit(code), (error: unknown) => {
  say(`FEHLER ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
