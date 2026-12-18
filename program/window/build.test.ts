import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_CLOSE_WAIT_MS, PROGRAM_STOP_WAIT_MS } from '../../server/src/limits.ts';
import { layoutOf } from '../build/package.ts';
import { WEBVIEW2, type WebView2Pin } from '../build/pins.ts';
import { WINDOW_LINE_PREFIX } from '../src/window-mode.ts';
import { assemblyInfoOf, checkFiles, CSC, cscArgsOf, fileVersionOf, OUT_NAMES, SOURCES, textsOf } from './build.ts';

// The pure parts of the build of the window run on every system; what needs csc runs only on Windows.

const HERE = import.meta.dirname;
const read = (name: string): string => fs.readFileSync(path.join(HERE, name), 'utf8');
const WORKFLOW = fs.readFileSync(path.resolve(HERE, '..', '..', '.github', 'workflows', 'program.yml'), 'utf8');

const temps: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-fenster-test-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** The texts of B11, word for word, with the German quotation marks „…“. */
const B11 = {
  Title: 'Wiederherstellen',
  M1: 'Dem Programm fehlen Dateien. Entpacke das ZIP noch einmal ganz und starte \u201eWiederherstellen\u201c von dort.',
  M2Start: 'Das Programm konnte nicht starten.',
  M2End: 'Starte stattdessen \u201eWiederherstellen.cmd\u201c im selben Ordner; dort siehst du, was es meldet.',
  M3: 'Das Programm meldet sich nicht. Starte stattdessen \u201eWiederherstellen.cmd\u201c im selben Ordner.',
  M4Start: 'Das Programm hat sich unerwartet beendet.',
  M4End: 'Starte \u201eWiederherstellen\u201c neu.',
  M5: 'Das Zur\u00fcckholen l\u00e4uft noch. Schlie\u00dft du das Fenster, bricht es ab; der neue Ordner kann dann unvollst\u00e4ndig sein. Trotzdem schlie\u00dfen?',
  F1: 'Wiederherstellen l\u00e4uft. Die Seite ist in deinem Browser ge\u00f6ffnet. Lass dieses Fenster offen, solange du zur\u00fcckholst; zum Beenden schlie\u00df es.',
  F1Open: 'Seite wieder \u00f6ffnen',
  F1Quit: 'Beenden',
};

/** The English sentences of the same texts (stage 14), with the English quotation marks. */
const B11_EN = {
  Title: 'Restore',
  M1: 'The restore program is missing files. Unzip the ZIP completely again and start \u201cWiederherstellen\u201d from there.',
  M2Start: 'The restore program could not start.',
  M2End: 'Instead, start \u201cWiederherstellen.cmd\u201d in the same folder; there you can see what it reports.',
  M3: 'The restore program does not respond. Instead, start \u201cWiederherstellen.cmd\u201d in the same folder.',
  M4Start: 'The restore program ended unexpectedly.',
  M4End: 'Start \u201cWiederherstellen\u201d again.',
  M5: 'The restore is still running. If you close the window, it stops; the new folder may then be incomplete. Close anyway?',
  F1: 'Restore is running. The page is open in your browser. Keep this window open while you restore; to quit, close it.',
  F1Open: 'Open page again',
  F1Quit: 'Quit',
};

/** The sentences of Texte.cs by language: the constants are named De<name> and En<name>. */
function texteByLanguage(): { de: Record<string, string>; en: Record<string, string> } {
  const de: Record<string, string> = {};
  const en: Record<string, string> = {};
  for (const [name, text] of Object.entries(textsOf(read('Texte.cs')))) {
    if (name.startsWith('De')) de[name.slice(2)] = text;
    else if (name.startsWith('En')) en[name.slice(2)] = text;
    else throw new Error(`Name ohne Sprache: ${name}`);
  }
  return { de, en };
}

/** The body of `static int Main(string[] args)` in a C# source, between its braces. */
function mainBody(source: string): string {
  const start = source.indexOf('static int Main(string[] args)');
  if (start < 0) throw new Error('kein Main');
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let at = open; at < source.length; at++) {
    if (source[at] === '{') depth++;
    if (source[at] === '}' && --depth === 0) return source.slice(open + 1, at);
  }
  throw new Error('Main endet nicht');
}

/** The lines of one job of program.yml, from its name to the next job. */
function jobOf(name: string): string {
  const lines = WORKFLOW.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) throw new Error(`Job ${name} fehlt`);
  const end = lines.findIndex((line, at) => at > start && /^ {2}[a-z][a-z0-9-]*:\s*$/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

describe('the build of the window', () => {
  it('fileVersionOf turns 1.2.0 into 1.2.0.0 and 0.0.0+abc1234 into 0.0.0.0', () => {
    expect(fileVersionOf('1.2.0')).toBe('1.2.0.0');
    expect(fileVersionOf('0.0.0+abc1234')).toBe('0.0.0.0');
    expect(fileVersionOf('12.34.56')).toBe('12.34.56.0');
    expect(fileVersionOf('2.0.1-try')).toBe('2.0.1.0');
    // Anything that is no x.y.z, or a number Windows does not take: zeros.
    expect(fileVersionOf('dev')).toBe('0.0.0.0');
    expect(fileVersionOf('1.2')).toBe('0.0.0.0');
    expect(fileVersionOf('1.2.3.4')).toBe('0.0.0.0');
    expect(fileVersionOf('1.2.70000')).toBe('0.0.0.0');
  });

  it('assemblyInfoOf writes title, product, description and the versions with company and copyright empty', () => {
    const info = assemblyInfoOf('0.0.0+abc1234');
    expect(info).toContain('[assembly: AssemblyTitle("Wiederherstellen")]');
    expect(info).toContain('[assembly: AssemblyProduct("Backup")]');
    expect(info).toContain('[assembly: AssemblyDescription("Backups ohne Server zur\u00fcckholen")]');
    expect(info).toContain('[assembly: AssemblyCompany("")]');
    expect(info).toContain('[assembly: AssemblyCopyright("")]');
    expect(info).toContain('[assembly: AssemblyVersion("0.0.0.0")]');
    expect(info).toContain('[assembly: AssemblyFileVersion("0.0.0.0")]');
    expect(info).toContain('[assembly: AssemblyInformationalVersion("0.0.0+abc1234")]');
    expect(assemblyInfoOf('1.2.0')).toContain('[assembly: AssemblyFileVersion("1.2.0.0")]');
    // A version that could end the C# string is refused.
    expect(() => assemblyInfoOf('1.2.0")]')).toThrow();
  });

  it('cscArgsOf has winexe, x64, optimize, codepage 65001, the manifest, the icon and both references', () => {
    const work = path.join('C:\\', 'bau');
    const args = cscArgsOf({ out: 'C:\\aus\\Wiederherstellen.exe', icon: path.join(work, 'Wiederherstellen.ico'), core: 'C:\\p\\Core.dll', winforms: 'C:\\p\\WinForms.dll' });
    for (const arg of ['-target:winexe', '-platform:x64', '-optimize+', '-codepage:65001', '-out:C:\\aus\\Wiederherstellen.exe',
      `-win32icon:${path.join(work, 'Wiederherstellen.ico')}`, '-r:C:\\p\\Core.dll', '-r:C:\\p\\WinForms.dll',
      '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll', '-r:System.Core.dll']) {
      expect(args).toContain(arg);
    }
    expect(args).toContain(`-win32manifest:${path.join(HERE, 'app.manifest')}`);
    // The sources of the window and AssemblyInfo.cs beside the icon; no Try.cs, no TRY.
    for (const name of SOURCES) expect(args).toContain(path.join(HERE, name));
    expect(args).toContain(path.join(work, 'AssemblyInfo.cs'));
    expect(args.some((arg) => arg.endsWith('Try.cs'))).toBe(false);
    expect(args.some((arg) => arg.includes('TRY'))).toBe(false);
    expect(CSC).toBe('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
  });

  it('cscArgsOf with try defines TRY and adds Try.cs', () => {
    const args = cscArgsOf({ out: 'C:\\aus\\Wiederherstellen-try.exe', icon: 'C:\\bau\\x.ico', core: 'C:\\p\\Core.dll', winforms: 'C:\\p\\WinForms.dll', try: true });
    expect(args).toContain('-define:TRY');
    expect(args).toContain(path.join(HERE, 'Try.cs'));
    for (const name of SOURCES) expect(args).toContain(path.join(HERE, name));
    expect(args).toContain('-codepage:65001');
  });

  it('checkFiles refuses a file whose SHA-256 differs', async () => {
    const dir = tempDir();
    const files = {} as Record<keyof WebView2Pin['files'], { path: string; sha256: string }>;
    for (const [name, file] of Object.entries(WEBVIEW2.files) as [keyof WebView2Pin['files'], { path: string }][]) {
      const content = Buffer.from(`fake ${name}`);
      fs.mkdirSync(path.join(dir, path.dirname(file.path)), { recursive: true });
      fs.writeFileSync(path.join(dir, file.path), content);
      files[name] = { path: file.path, sha256: crypto.createHash('sha256').update(content).digest('hex') };
    }
    const pin: WebView2Pin = { ...WEBVIEW2, files };
    await expect(checkFiles(dir, pin)).resolves.toBeUndefined();
    fs.writeFileSync(path.join(dir, WEBVIEW2.files.loader.path), 'anders');
    await expect(checkFiles(dir, pin)).rejects.toThrow('WebView2Loader.dll');
    fs.rmSync(path.join(dir, WEBVIEW2.files.notice.path));
    await expect(checkFiles(dir, { ...pin, files: { ...files, loader: files.loader } })).rejects.toThrow();
    // The real pins against made-up files: refused.
    fs.writeFileSync(path.join(dir, WEBVIEW2.files.loader.path), 'fake loader');
    await expect(checkFiles(dir, WEBVIEW2)).rejects.toThrow();
  });

  it('puts the files of the SDK into its folder under the names package.ts takes', () => {
    const window = layoutOf('win-x64').window!;
    expect([OUT_NAMES.core, OUT_NAMES.winforms, OUT_NAMES.loader]).toEqual(window.files);
    expect([OUT_NAMES.license, OUT_NAMES.notice]).toEqual(window.licenses);
  });

  it('Texte.cs holds the texts of B11 word for word, in German and in English', () => {
    expect(texteByLanguage().de).toEqual(B11);
    expect(texteByLanguage().en).toEqual(B11_EN);
    // UTF-8 without a mark, LF: csc reads it with -codepage:65001.
    const bytes = fs.readFileSync(path.join(HERE, 'Texte.cs'));
    expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    expect(bytes.includes(Buffer.from('\u201e', 'utf8'))).toBe(true);
  });

  it('no text in Texte.cs has a forbidden word', () => {
    const forbidden = ['Repository', 'Backend', 'Snapshot', 'Remote', 'Token', 'OAuth', 'Bucket', 'Retention', 'Policy', 'Prune', 'Check',
      'Key', 'Lock', 'Restore', 'Dump', 'Server', 'Node', 'WebView2', 'WebView', 'Edge', 'Prozess', 'Exception', 'Fehlercode', 'Port'];
    const texts = Object.values(texteByLanguage().de);
    expect(texts).toHaveLength(Object.keys(B11).length);
    for (const text of texts) {
      for (const word of forbidden) expect(text, word).not.toMatch(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'));
      // Nothing personal and no address: no number with dots, no mail, no web address, no straight quotation mark.
      expect(text).not.toMatch(/\d+\.\d+|@|https?:|\.(com|de|net|org)\b|"/i);
    }
  });

  it('the English texts of Texte.cs have no jargon, no address and nothing personal', () => {
    const forbidden = ['repository', 'backend', 'snapshot', 'remote', 'token', 'oauth', 'bucket', 'retention', 'policy', 'prune', 'dump',
      'server', 'node', 'webview2', 'webview', 'edge', 'process', 'exception', 'port'];
    const texts = Object.values(texteByLanguage().en);
    expect(texts).toHaveLength(Object.keys(B11_EN).length);
    for (const text of texts) {
      for (const word of forbidden) expect(text, word).not.toMatch(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'iu'));
      expect(text).not.toMatch(/\d+\.\d+|@|https?:|\.(com|de|net|org)\b|"|\u201e/i);
    }
  });

  it('Texte.cs chooses its language once, by the display language of Windows, and every name the other files use is there', () => {
    const source = read('Texte.cs');
    expect(source.match(/CultureInfo\.CurrentUICulture\.TwoLetterISOLanguageName == "de"/g)).toHaveLength(1);
    const chosen = [...source.matchAll(/public static readonly string (\w+) = Pick\(De(\w+), En(\w+)\);/g)];
    expect(chosen.map((m) => m[1])).toEqual(Object.keys(B11));
    for (const m of chosen) expect([m[2], m[3]], m[1]).toEqual([m[1], m[1]]);
    // Every Texte.<name> that another file reads is one of them.
    for (const name of ['Wiederherstellen.cs', 'Try.cs']) {
      for (const m of read(name).matchAll(/\bTexte\.(?!cs\b)(\w+)/g)) expect([...Object.keys(B11), 'German'], `${name}: ${m[0]}`).toContain(m[1]);
    }
  });

  it('Main in Wiederherstellen.cs names no WebView2 type', () => {
    const source = read('Wiederherstellen.cs');
    const main = mainBody(source);
    expect(main).toContain('AssemblyResolve');
    expect(main).not.toMatch(/WebView2|CoreWebView|Microsoft\.Web/);
    // The class of Main names no type of WebView2 either (its code, without comments and strings): it is laid out
    // before the handler is there.
    const programm = source.slice(source.indexOf('static class Programm'), source.indexOf('static class Places'))
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
    expect(programm).toContain('static int Main(string[] args)');
    expect(programm).not.toMatch(/WebView2|CoreWebView|Microsoft\.Web/);
  });

  it('the window waits for Node at least as long as the program takes to stop a restore and close', () => {
    const source = read('Wiederherstellen.cs');
    const wait = Number(/const int NodeEndWaitMs = (\d+);/.exec(source)?.[1]);
    expect(wait).toBeGreaterThanOrEqual(PROGRAM_STOP_WAIT_MS + APP_CLOSE_WAIT_MS);
    expect(Number(/const int AddressWaitMs = (\d+);/.exec(source)?.[1])).toBe(60_000);
    // The line of the window is the one window-mode.ts prints.
    expect(read('Lines.cs')).toContain(`public const string WindowPrefix = "${WINDOW_LINE_PREFIX}";`);
  });

  it('no source file names a user folder, a host or an address other than 127.0.0.1', () => {
    const files = fs.readdirSync(HERE).filter((name) => !name.endsWith('.test.ts')).sort();
    expect(files).toEqual(['Forward.cs', 'Icon.cs', 'Lines.cs', 'Node.cs', 'Texte.cs', 'Try.cs', 'Wiederherstellen.cs', 'app.manifest', 'build.ts', 'stand-in.mjs', 'try.ts'].sort());
    for (const name of files) {
      const text = read(name);
      expect(text, name).not.toMatch(/[A-Za-z]:\\+Users\\+|\/Users\/|\/home\/|AppData\\+(Local|Roaming)\\+/i);
      expect(text, name).not.toMatch(/localhost/i);
      // Web addresses: only the program's own, a reserved name that can never resolve, and the names of the manifest.
      for (const [url] of text.matchAll(/https?:\/\/[^\s'"`<>)]+/g)) {
        expect(url, name).toMatch(/^https?:\/\/(127\.0\.0\.1[:/]|example\.invalid\/|schemas\.microsoft\.com\/)/);
      }
      // Four numbers with dots: only 127.0.0.1, or the version of the manifest's identity.
      for (const match of text.matchAll(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g)) {
        const before = text.slice(Math.max(0, match.index - 9), match.index);
        expect(match[0] === '127.0.0.1' || before === 'version="', `${name}: ${match[0]}`).toBe(true);
      }
    }
  });

  it('program.yml: window on windows-latest with timeout 10 after version; build needs version and window and packs with --window', () => {
    const version = jobOf('version');
    expect(version).toMatch(/^ {4}runs-on: ubuntu-latest$/m);
    expect(version).toMatch(/^ {6}version: \$\{\{ steps\.version\.outputs\.version \}\}$/m);

    const window = jobOf('window');
    expect(window).toMatch(/^ {4}runs-on: windows-latest$/m);
    expect(window).toMatch(/^ {4}timeout-minutes: 10$/m);
    expect(window).toMatch(/^ {4}needs: version$/m);
    for (const part of ['program/window/', 'program/build/pins.ts', 'web/public/icon.png']) expect(window).toMatch(new RegExp(`^ {12}${part.replace(/[./]/g, '\\$&')}$`, 'm'));
    expect(window).toContain('sparse-checkout-cone-mode: false');
    expect(window).toContain('uses: actions/setup-node@v7');
    expect(window).toMatch(/^ {10}node-version: 26$/m);
    // Node of the runner, nothing installed: no cache of npm, no npm ci.
    expect(window).not.toMatch(/cache:|npm ci|npm install/);
    expect(window).toContain('node program/window/build.ts --version "$env:VERSION" --out window-dist');
    expect(window).toContain('VERSION: ${{ needs.version.outputs.version }}');
    expect(window).toMatch(/uses: actions\/upload-artifact@v7\n {8}with:\n {10}name: window\n {10}path: window-dist\n {10}retention-days: 1\n {10}if-no-files-found: error/);

    const build = jobOf('build');
    expect(build).toMatch(/^ {4}needs: \[version, window\]$/m);
    expect(build).toMatch(/uses: actions\/download-artifact@v8\n {8}with:\n {10}name: window\n {10}path: window-dist/);
    expect(build).toContain('node program/build/package.ts --version "$UB_PROGRAM_VERSION" --out dist-zips --window window-dist');
    // The version comes from the job version; the smoke tests still read it from build.
    expect(build).toContain('version: ${{ steps.version.outputs.version }}');
    expect(build).toContain('VERSION: ${{ needs.version.outputs.version }}');
    expect(build).not.toContain('GITHUB_REF_NAME#programm-v');

    const smoke = jobOf('smoke-windows');
    expect(smoke).toContain("Wiederherstellen\\Wiederherstellen.exe");
    expect(smoke).toContain('--check');
    expect(smoke).toContain('Start-Process');
    expect(smoke).toContain("'?k='");
    // pwsh's -Wait also waits for what the check left running (review M7): the step waits at most 180 s and says so.
    const check = smoke.slice(smoke.indexOf('name: Fenster im Prüfmodus'));
    expect(check).not.toMatch(/Start-Process[^\n]*-Wait/);
    expect(check).toMatch(/Start-Process[^\n]*-PassThru/);
    expect(check).toMatch(/if \(-not \$process\.WaitForExit\(180000\)\) \{ Write-Output '[^'\n]*180 Sekunden[^'\n]*'; exit 1 \}/);
    // Only the release needs the version job too (through build).
    expect(jobOf('release')).toMatch(/needs: \[build, smoke-linux, smoke-windows, smoke-mac\]/);
  });

  it('program.yml: the text of the release names the guide inside the ZIP, in English and in German, and no README (Etappe 14)', () => {
    // A release is read by people who have nothing but the ZIP: the guide they need lies in it, in both languages.
    const lines = jobOf('release').split('\n').filter((line) => line.includes('printf') && line.includes('> "$notes"'));
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toContain('The guide is the file Guide.txt inside the ZIP.');
    expect(line).toContain('Die Anleitung ist die Datei Anleitung.txt im ZIP.');
    expect(line).not.toMatch(/README|Abschnitt/);
    // Two paragraphs: an empty line between them, each argument a line of its own.
    expect(line).toMatch(/^ +printf '%s\\n' "[^"]+" "" "[^"]+" > "\$notes"$/);
  });
});

/**
 * Translates sources of the window (Lines.cs by default) with a small program of checks (the arguments say which), runs
 * it and returns its lines.
 */
function runCs(program: string, sources: string[], args: string[], ms = 30_000): string[] {
  const dir = tempDir();
  const source = path.join(dir, 'Pruefung.cs');
  fs.writeFileSync(source, program);
  const exe = path.join(dir, 'Pruefung.exe');
  const built = spawnSync(CSC, ['-nologo', '-target:exe', '-platform:x64', '-codepage:65001', '-utf8output', `-out:${exe}`, ...sources.map((name) => path.join(HERE, name)), source],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  expect(built.status, built.stdout).toBe(0);
  const ran = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: ms });
  expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
  return ran.stdout.split(/\r?\n/).filter((line) => line !== '');
}

function runLines(program: string, args: string[]): string[] {
  return runCs(program, ['Lines.cs'], args);
}

/** A C# string literal of ASCII text. */
const cs = (text: string): string => JSON.stringify(text);

describe.skipIf(process.platform !== 'win32')('Lines.cs, translated with csc (nur Windows)', () => {
  it('Lines.Keep refuses a line with UB-ADRESSE or ?k= and WithoutKey drops the key', () => {
    const key = crypto.randomBytes(32).toString('base64url');
    const keep = [
      `UB-ADRESSE http://127.0.0.1:51234/?k=${key}`, `Falls sich der Browser nicht oeffnet: http://127.0.0.1:51234/?k=${key}`, `irgendwo ?k=${key}`,
      'Das Programm ist beendet.', 'Zeitgrenze: Dateizugriff nach 30 s aufgegeben (GET /api/x)', 'UB-ADRESSE', ' UB-ADRESSE x', 'k=1', '',
    ];
    const urls = [`http://127.0.0.1:51234/?k=${key}`, 'http://127.0.0.1:51234/', 'http://127.0.0.1:51234/seite?x=1&k=2'];
    const program = `using System;
static class Pruefung {
  static int Main() {
    foreach (string line in new[] { ${keep.map(cs).join(', ')} }) Console.WriteLine(Lines.Keep(line) ? "ja" : "nein");
    Console.WriteLine(Lines.Keep(null) ? "ja" : "nein");
    foreach (string url in new[] { ${urls.map(cs).join(', ')} }) Console.WriteLine(Lines.WithoutKey(url));
    return 0;
  }
}
`;
    const lines = runLines(program, []);
    expect(lines).toEqual([
      'nein', 'nein', 'nein', 'ja', 'ja', 'ja', 'ja', 'ja', 'ja', 'nein',
      'http://127.0.0.1:51234/', 'http://127.0.0.1:51234/', 'http://127.0.0.1:51234/seite',
    ]);
    expect(lines.join('\n')).not.toContain(key);
  }, 120_000);

  it('Recent keeps the last 40 lines it may keep', () => {
    const program = `using System;
static class Pruefung {
  static int Main() {
    var recent = new Recent(40);
    Console.WriteLine("leer " + recent.Last(5).Length);
    for (int i = 1; i <= 50; i++) {
      recent.Add("Zeile " + i);
      if (i == 45) { recent.Add("UB-ADRESSE http://127.0.0.1:5/?k=geheim"); recent.Add("Adresse http://127.0.0.1:5/?k=geheim"); }
    }
    foreach (string line in recent.Last(100)) Console.WriteLine(line);
    Console.WriteLine("--");
    foreach (string line in recent.Last(5)) Console.WriteLine(line);
    return 0;
  }
}
`;
    const lines = runLines(program, []);
    const last40 = Array.from({ length: 40 }, (_, i) => `Zeile ${i + 11}`);
    const last5 = Array.from({ length: 5 }, (_, i) => `Zeile ${i + 46}`);
    expect(lines).toEqual(['leer 0', ...last40, '--', ...last5]);
    expect(lines.join('\n')).not.toContain('geheim');
  }, 120_000);
});

describe.skipIf(process.platform !== 'win32')('Forward.cs, translated with csc (nur Windows)', () => {
  it('sends on once, only for GET of its secret path; 404 for anything else while it keeps serving; ends after the use or its time', () => {
    const program = `using System;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading;
static class Pruefung {
  static string Ask(string url) {
    var request = (HttpWebRequest)WebRequest.Create(url);
    request.Proxy = null;
    request.AllowAutoRedirect = false;
    request.Timeout = 5000;
    try {
      using (var response = (HttpWebResponse)request.GetResponse()) return (int)response.StatusCode + " " + response.Headers["Location"];
    } catch (WebException e) {
      var response = e.Response as HttpWebResponse;
      return response == null ? "keine antwort" : ((int)response.StatusCode).ToString();
    }
  }
  static int Main() {
    string address = "http://127.0.0.1:9/?k=probe";
    string url = Forward.Start(address, 60000);
    string origin = new Uri(url).GetLeftPart(UriPartial.Authority);
    string secret = new Uri(url).AbsolutePath.Substring(1);
    Console.WriteLine("form " + Regex.IsMatch(url, "^http://127\\\\.0\\\\.0\\\\.1:[0-9]+/[A-Za-z0-9_-]{43}$"));
    Console.WriteLine("benutzt " + Forward.Used);
    Console.WriteLine("wurzel " + Ask(origin + "/"));
    Console.WriteLine("falsch " + Ask(origin + "/falsch"));
    Console.WriteLine("laenger " + Ask(url + "x"));
    Console.WriteLine("kuerzer " + Ask(origin + "/" + secret.Substring(1)));
    Console.WriteLine("benutzt " + Forward.Used);
    Console.WriteLine("richtig " + Ask(url));
    Console.WriteLine("benutzt " + Forward.Used);
    Thread.Sleep(300);
    Console.WriteLine("noch einmal " + Ask(url));
    string other = Forward.Start(address, 1500);
    Console.WriteLine("anderes geheimnis " + (other.Substring(other.LastIndexOf('/')) != url.Substring(url.LastIndexOf('/'))));
    Thread.Sleep(2500);
    Console.WriteLine("nach der zeit " + Ask(other));
    return 0;
  }
}
`;
    expect(runCs(program, ['Forward.cs'], [])).toEqual([
      'form True', 'benutzt False',
      'wurzel 404', 'falsch 404', 'laenger 404', 'kuerzer 404', 'benutzt False',
      'richtig 303 http://127.0.0.1:9/?k=probe', 'benutzt True',
      'noch einmal keine antwort',
      'anderes geheimnis True', 'nach der zeit keine antwort',
    ]);
  }, 120_000);
});

describe.skipIf(process.platform !== 'win32')('Node.cs, translated with csc (nur Windows)', () => {
  /**
   * A programm folder with this Node as node.exe and a program.mjs that starts a child holding Node's output (as one
   * that inherited it would), names the child and the address, and then, by UB_PROBE_MODE: `endet` ends with code 3
   * after 300 ms; `haengt` never ends, also not when its input ends.
   */
  function programmFolder(): string {
    const dir = path.join(tempDir(), 'programm');
    fs.mkdirSync(dir);
    try {
      fs.linkSync(process.execPath, path.join(dir, 'node.exe'));
    } catch {
      fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
    }
    fs.writeFileSync(path.join(dir, 'program.mjs'), `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true });
child.unref();
process.stdout.write('kind ' + child.pid + '\\n');
process.stdout.write('UB-ADRESSE http://127.0.0.1:9/?k=probe\\n');
if (process.env.UB_PROBE_MODE === 'endet') setTimeout(() => process.exit(3), 300);
else { process.stdin.resume(); setInterval(() => {}, 1000); }
`);
    return dir;
  }

  const program = `using System;
using System.Diagnostics;
using System.Threading;
static class Pruefung {
  static bool Alive(int pid) {
    try { return !Process.GetProcessById(pid).HasExited; } catch (ArgumentException) { return false; }
  }
  static int ChildOf(Node node) {
    foreach (string line in node.Recent.Last(40)) if (line.StartsWith("kind ")) return int.Parse(line.Substring(5));
    return -1;
  }
  static int Main(string[] args) {
    Environment.SetEnvironmentVariable("UB_PROBE_MODE", args[1]);
    Node node = Node.Start(args[0]);
    Console.WriteLine("adresse " + (node.Address.Wait(20000) && node.Address.Result != null));
    Thread.Sleep(200);
    int child = ChildOf(node);
    Console.WriteLine("kind da " + (child > 0 && Alive(child)));
    try {
      if (args[1] == "endet") {
        var ended = new ManualResetEvent(false);
        int code = -99;
        node.Ended = delegate(int c) { code = c; ended.Set(); };
        if (node.Gone) { code = node.ExitCode; ended.Set(); }
        Console.WriteLine(ended.WaitOne(10000) ? "ende gesehen " + code : "ende nicht gesehen");
        Console.WriteLine("weg " + node.Gone);
        Console.WriteLine("kind lebt " + Alive(child));
      } else {
        node.CloseInput();
        Console.WriteLine("von selbst " + node.EndWithin(1000));
        Console.WriteLine("node lebt " + !node.Process.HasExited);
        Thread.Sleep(300);
        Console.WriteLine("kind lebt " + Alive(child));
      }
    } finally {
      // What the probe started and is still there, by its number.
      try { if (child > 0 && Alive(child)) Process.GetProcessById(child).Kill(); } catch (Exception) { }
      try { if (!node.Process.HasExited) node.Process.Kill(); } catch (Exception) { }
    }
    return 0;
  }
}
`;

  it('sees the end of Node when Node has ended, also while a child still holds its output (review M4)', () => {
    expect(runCs(program, ['Node.cs', 'Lines.cs'], [programmFolder(), 'endet'], 60_000)).toEqual([
      'adresse True', 'kind da True', 'ende gesehen 3', 'weg True', 'kind lebt True',
    ]);
  }, 120_000);

  it('ends Node with all it started when it does not end by itself (review M2)', () => {
    expect(runCs(program, ['Node.cs', 'Lines.cs'], [programmFolder(), 'haengt'], 60_000)).toEqual([
      'adresse True', 'kind da True', 'von selbst False', 'node lebt False', 'kind lebt False',
    ]);
  }, 120_000);
});
