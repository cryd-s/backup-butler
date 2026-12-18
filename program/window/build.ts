import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { WEBVIEW2, type WebView2Pin } from '../build/pins.ts';

// Builds the window of Windows (B8):
//
//   node program/window/build.ts --version <v> --out <folder> [--icon <png>] [--cache <folder>] [--try]
//
// Only on Windows, with Node's own modules and the tools every Windows has: the csc of .NET Framework 4.8 and tar.exe.
// The job `window` of program.yml runs it in a sparse checkout (program/window, program/build/pins.ts,
// web/public/icon.png): it imports nothing else. It loads the WebView2 SDK of pins.ts (or takes it from --cache),
// checks its size and SHA-256, unpacks the five files it uses with tar.exe and checks each of them, translates Icon.cs
// and makes the .ico from icon.png, writes AssemblyInfo.cs, and translates Wiederherstellen.exe. Into --out it puts the
// .exe, the three DLLs and the two licence texts, flat, as package.ts takes them (layoutOf('win-x64').window).
// Its scratch folder lies beside --out and goes at the end.
//
// --try (only for program/window/try.ts) translates Try.cs with -define:TRY into Wiederherstellen-try.exe beside --out,
// never into it.

/** The C# compiler of .NET Framework 4.8 (C# 5); part of Windows. */
export const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
/** bsdtar of Windows: it unpacks a ZIP (the tar of Git Bash does not). */
const TAR = 'C:\\Windows\\System32\\tar.exe';

const WINDOW_DIR = import.meta.dirname;
const REPO = path.resolve(WINDOW_DIR, '..', '..');

/** The sources of Wiederherstellen.exe; the TRY build adds Try.cs. */
export const SOURCES = ['Wiederherstellen.cs', 'Texte.cs', 'Lines.cs', 'Node.cs', 'Forward.cs'] as const;
export const WINDOW_EXE = 'Wiederherstellen.exe';
/** The TRY build, beside --out (program/window/try.ts). */
export const TRY_EXE = 'Wiederherstellen-try.exe';
/** The names in --out of the files of the SDK (as package.ts's layoutOf('win-x64').window names them). */
export const OUT_NAMES: Record<keyof WebView2Pin['files'], string> = {
  core: 'Microsoft.Web.WebView2.Core.dll',
  winforms: 'Microsoft.Web.WebView2.WinForms.dll',
  loader: 'WebView2Loader.dll',
  license: 'webview2-LICENSE.txt',
  notice: 'webview2-NOTICE.txt',
};

/**
 * The `const string` constants of a C# source by their names (Texte.cs): plain string literals, with `\"` and `\\` as
 * the only escapes. For the tests and for try.ts, which compares them with what the TRY build shows.
 */
export function textsOf(source: string): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const match of source.matchAll(/const string (\w+) = "((?:[^"\\\n]|\\.)*)";/g)) texts[match[1]!] = match[2]!.replace(/\\(.)/g, '$1');
  return texts;
}

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

function checkVersion(version: string): void {
  if (!VERSION.test(version)) throw new Error('Die Version darf nur Buchstaben, Ziffern und . + _ - enthalten.');
}

/**
 * The file version of Windows (four numbers) for a version of the program: its x.y.z and a 0 (`x.y.z` → `x.y.z.0`); a
 * version that does not begin with x.y.z, or with a number over 65534, gives four zeros (`0.0.0+abc1234` → zeros).
 */
export function fileVersionOf(version: string): string {
  const match = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?=$|[-+])/.exec(version);
  const parts = match === null ? [0, 0, 0] : [Number(match[1]), Number(match[2]), Number(match[3])];
  return [...(parts.some((part) => part > 65534) ? [0, 0, 0] : parts), 0].join('.');
}

/** AssemblyInfo.cs of a build (B6): what Windows shows under "Eigenschaften" › "Details". */
export function assemblyInfoOf(version: string): string {
  checkVersion(version);
  const file = fileVersionOf(version);
  return [
    '// Made by program/window/build.ts for each build; it is not in the repository.',
    'using System.Reflection;',
    '',
    '[assembly: AssemblyTitle("Wiederherstellen")]',
    '[assembly: AssemblyProduct("Backup")]',
    '[assembly: AssemblyDescription("Backups ohne Server zur\u00fcckholen")]',
    '[assembly: AssemblyCompany("")]',
    '[assembly: AssemblyCopyright("")]',
    `[assembly: AssemblyVersion("${file}")]`,
    `[assembly: AssemblyFileVersion("${file}")]`,
    `[assembly: AssemblyInformationalVersion("${version}")]`,
    '',
  ].join('\n');
}

/**
 * The arguments of csc for Wiederherstellen.exe (B8, N17): a window program for x64, optimised, the sources read as
 * UTF-8, with the manifest, the icon and the two managed DLLs of WebView2. AssemblyInfo.cs lies beside the icon (both
 * are made by the build in its scratch folder). `try` adds Try.cs and defines TRY.
 */
export function cscArgsOf(opts: { out: string; icon: string; core: string; winforms: string; try?: boolean }): string[] {
  const sources = [...SOURCES, ...(opts.try === true ? ['Try.cs'] : [])].map((name) => path.join(WINDOW_DIR, name));
  return [
    '-nologo',
    '-target:winexe',
    '-platform:x64',
    '-optimize+',
    '-codepage:65001',
    '-utf8output',
    `-win32manifest:${path.join(WINDOW_DIR, 'app.manifest')}`,
    `-win32icon:${opts.icon}`,
    `-r:${opts.core}`,
    `-r:${opts.winforms}`,
    '-r:System.Windows.Forms.dll',
    '-r:System.Drawing.dll',
    '-r:System.Core.dll',
    ...(opts.try === true ? ['-define:TRY'] : []),
    `-out:${opts.out}`,
    path.join(path.dirname(opts.icon), 'AssemblyInfo.cs'),
    ...sources,
  ];
}

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Checks the five files of the SDK unpacked in `dir` against their pinned SHA-256; the first that differs or is missing: Error. */
export async function checkFiles(dir: string, pin: WebView2Pin): Promise<void> {
  for (const [name, file] of Object.entries(pin.files)) {
    let data: Buffer;
    try {
      data = await fs.promises.readFile(path.join(dir, ...file.path.split('/')));
    } catch {
      throw new Error(`${file.path} fehlt im Paket ${pin.file}.`);
    }
    if (sha256(data) !== file.sha256) throw new Error(`Die Pruefsumme von ${file.path} (${name}) stimmt nicht mit der gepinnten ueberein.`);
  }
}

/** Checks a loaded package against its pin; Error when its size or its SHA-256 differs. */
function checkPackage(data: Buffer, pin: WebView2Pin): void {
  if (data.length !== pin.bytes || sha256(data) !== pin.sha256) throw new Error(`Die Pruefsumme von ${pin.file} stimmt nicht mit der gepinnten ueberein.`);
}

async function fetchFile(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Laden von ${url} fehlgeschlagen: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Runs a tool; its output only when it fails (csc writes its errors to stdout). */
function run(command: string, args: string[], cwd?: string): void {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 180_000 });
  if (result.error !== undefined) throw new Error(`${path.basename(command)}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} endete mit ${result.status ?? result.signal}:\n${`${result.stdout ?? ''}${result.stderr ?? ''}`.trim()}`);
  }
}

export interface BuildOptions {
  version: string;
  out: string;
  /** web/public/icon.png of the repository by default. */
  icon?: string;
  /** A folder that holds the package already, or gets it after the download. */
  cache?: string;
  /** Also the TRY build (TRY_EXE beside `out`). */
  try?: boolean;
  pin?: WebView2Pin;
  download?: (url: string) => Promise<Buffer>;
  log?: (line: string) => void;
}

/** The package of the SDK: from the cache when it is there and right, else loaded (and put into the cache). */
async function packageOf(pin: WebView2Pin, cache: string | undefined, download: (url: string) => Promise<Buffer>, log: (line: string) => void): Promise<Buffer> {
  const cached = cache === undefined ? null : path.join(cache, pin.file);
  if (cached !== null && fs.existsSync(cached)) {
    const data = fs.readFileSync(cached);
    checkPackage(data, pin);
    log(`${pin.file} aus dem Zwischenspeicher`);
    return data;
  }
  log(`Lade ${pin.file}`);
  const data = await download(pin.url);
  checkPackage(data, pin);
  if (cached !== null) {
    fs.mkdirSync(cache!, { recursive: true });
    fs.writeFileSync(cached, data);
  }
  return data;
}

/** Builds the window into `out` (and with `try` the TRY build beside it); returns the paths of the .exe files. */
export async function buildWindow(options: BuildOptions): Promise<{ exe: string; tryExe: string | null }> {
  if (process.platform !== 'win32') throw new Error('Das Fenster wird nur unter Windows gebaut.');
  checkVersion(options.version);
  const pin = options.pin ?? WEBVIEW2;
  const log = options.log ?? (() => {});
  const out = path.resolve(options.out);
  const icon = path.resolve(options.icon ?? path.join(REPO, 'web', 'public', 'icon.png'));
  if (!fs.existsSync(icon)) throw new Error(`Das Bild fuer das Symbol fehlt: ${icon}`);
  for (const tool of [CSC, TAR]) if (!fs.existsSync(tool)) throw new Error(`${tool} fehlt.`);

  const data = await packageOf(pin, options.cache === undefined ? undefined : path.resolve(options.cache), options.download ?? fetchFile, log);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(out), '.fenster-bau-'));
  try {
    // 1. The five files of the package, each checked once more.
    const nupkg = path.join(work, pin.file);
    fs.writeFileSync(nupkg, data);
    const unpacked = path.join(work, 'paket');
    fs.mkdirSync(unpacked);
    log('Packe die Dateien des SDK aus');
    run(TAR, ['-xf', nupkg, '-C', unpacked, ...Object.values(pin.files).map((file) => file.path)]);
    await checkFiles(unpacked, pin);
    const fileOf = (name: keyof WebView2Pin['files']): string => path.join(unpacked, ...pin.files[name].path.split('/'));

    // 2. The symbol: Icon.cs translated and run.
    log('Mache das Symbol');
    const iconTool = path.join(work, 'Icon.exe');
    run(CSC, ['-nologo', '-target:exe', '-platform:x64', '-optimize+', '-codepage:65001', '-utf8output', '-r:System.Drawing.dll', `-out:${iconTool}`, path.join(WINDOW_DIR, 'Icon.cs')]);
    const ico = path.join(work, 'Wiederherstellen.ico');
    run(iconTool, [icon, ico]);

    // 3. The window (and the TRY build).
    fs.writeFileSync(path.join(work, 'AssemblyInfo.cs'), assemblyInfoOf(options.version));
    fs.mkdirSync(out, { recursive: true });
    const exe = path.join(out, WINDOW_EXE);
    log(`Uebersetze ${WINDOW_EXE}`);
    run(CSC, cscArgsOf({ out: exe, icon: ico, core: fileOf('core'), winforms: fileOf('winforms') }));
    let tryExe: string | null = null;
    if (options.try === true) {
      tryExe = path.join(path.dirname(out), TRY_EXE);
      log(`Uebersetze ${TRY_EXE}`);
      run(CSC, cscArgsOf({ out: tryExe, icon: ico, core: fileOf('core'), winforms: fileOf('winforms'), try: true }));
    }

    // 4. The DLLs and the licence texts beside the .exe, flat.
    for (const name of Object.keys(OUT_NAMES) as (keyof WebView2Pin['files'])[]) fs.copyFileSync(fileOf(name), path.join(out, OUT_NAMES[name]));
    return { exe, tryExe };
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function main(): Promise<void> {
  const usage = 'Aufruf: node program/window/build.ts --version <v> --out <ordner> [--icon <png>] [--cache <ordner>] [--try]';
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { version: { type: 'string' }, out: { type: 'string' }, icon: { type: 'string' }, cache: { type: 'string' }, try: { type: 'boolean' } },
    strict: true,
  });
  if (values.version === undefined || values.out === undefined) throw new Error(usage);
  const built = await buildWindow({
    version: values.version, out: values.out, icon: values.icon, cache: values.cache, try: values.try === true, log: (line) => console.log(line),
  });
  for (const file of fs.readdirSync(path.dirname(built.exe)).sort()) console.log(`${file} ${fs.statSync(path.join(path.dirname(built.exe), file)).size}`);
  if (built.tryExe !== null) console.log(`${path.basename(built.tryExe)} ${fs.statSync(built.tryExe).size}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
