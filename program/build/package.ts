import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LICENSES, SYSTEM_NAMES, SYSTEMS } from './pins.ts';
import type { Pin, SystemName, SystemPins } from './pins.ts';

// Packs the four ZIPs of the restore program (P-b6):
//
//   node program/build/package.ts --version <v> --out <folder> --window <folder>
//
// Only on Linux (it needs tar, unzip, bunzip2 and zip). Everything it downloads is checked against the checksum of
// pins.ts first; one difference ends the run with exit code 1 and nothing is packed. `--window` is the folder the job
// `window` built on Windows (program/window/build.ts): Wiederherstellen.exe, the three DLLs of WebView2 and their two
// licence texts. Without it there is no ZIP for Windows, and so none at all.

const REPO = path.resolve(import.meta.dirname, '..', '..');
const TOP = 'Wiederherstellen';

/** A download whose SHA-256 is not the pinned one. */
export class ChecksumError extends Error {
  constructor(file: string) {
    super(`Die Pruefsumme von ${file} stimmt nicht mit der gepinnten ueberein.`);
    this.name = 'ChecksumError';
  }
}

export interface Layout {
  /** The launch script of the system, in the top folder. */
  launcher: string;
  /** The guide for the emergency, plain text beside the launcher (from program/anleitung/Anleitung.txt). */
  guide: string;
  /** The same in English, beside it; only when program/anleitung/Guide.txt exists. */
  guideEn: string;
  /** The licence texts of Node, restic and rclone in one file, beside the launcher (R14). */
  licenses: string;
  /** Paths inside the top folder, with `/`. */
  node: string;
  restic: string;
  rclone: string;
  program: string;
  web: string;
  /** The folder of program.mjs: where `binaries()` and `webDirOf()` of the program look. */
  programDir: string;
  /**
   * Only Windows: the window (program/window/). `exe` in the top folder, `files` (the DLLs of WebView2) in `programDir`,
   * where the window loads them from, `licenses` in `programDir/LIZENZEN`. Each name as it lies in the folder of the
   * job `window`.
   */
  window: { exe: 'Wiederherstellen.exe'; files: string[]; licenses: string[] } | null;
}

/** Where each file lies inside `Wiederherstellen/` for a system; the one place that the ZIPs, the test and the launchers share. */
export function layoutOf(system: SystemName): Layout {
  const windows = system === 'win-x64';
  const launcher = windows ? 'Wiederherstellen.cmd' : system === 'linux-x64' ? 'wiederherstellen.sh' : 'Wiederherstellen.command';
  const suffix = windows ? '.exe' : '';
  return {
    launcher,
    guide: 'Anleitung.txt',
    guideEn: 'Guide.txt',
    licenses: 'LICENSES.txt',
    node: `programm/node${suffix}`,
    restic: `programm/restic${suffix}`,
    rclone: `programm/rclone${suffix}`,
    program: 'programm/program.mjs',
    web: 'programm/web',
    programDir: 'programm',
    window: windows
      ? {
          exe: 'Wiederherstellen.exe',
          files: ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'],
          licenses: ['webview2-LICENSE.txt', 'webview2-NOTICE.txt'],
        }
      : null,
  };
}

/** Every file of the window that the folder of the job `window` must hold. */
function windowFilesOf(window: NonNullable<Layout['window']>): string[] {
  return [window.exe, ...window.files, ...window.licenses];
}

/**
 * Puts the window from `windowDist` (the folder of the job `window`) into the top folder `top` of a system: for Windows
 * the .exe on top, the DLLs in `programm/`, the licence texts in `programm/LIZENZEN/`; the other systems have no window
 * and take nothing.
 */
export function placeWindow(system: SystemName, windowDist: string, top: string): void {
  const layout = layoutOf(system);
  const window = layout.window;
  if (window === null) return;
  const programm = path.join(top, layout.programDir);
  const lizenzen = path.join(programm, 'LIZENZEN');
  fs.mkdirSync(lizenzen, { recursive: true });
  fs.copyFileSync(path.join(windowDist, window.exe), path.join(top, window.exe));
  for (const file of window.files) fs.copyFileSync(path.join(windowDist, file), path.join(programm, file));
  for (const file of window.licenses) fs.copyFileSync(path.join(windowDist, file), path.join(lizenzen, file));
}

/**
 * Writes the guide for the emergency into the top folder of a system: for Windows with CRLF and the UTF-8 mark at its
 * start (so that every editor there, also an old one, shows the umlauts and the quotation marks right), with LF and
 * without the mark for the others. The file of the repository is LF without the mark; a checkout with CRLF gives the
 * same result.
 */
export function writeGuide(system: SystemName, source: string, top: string): void {
  writeText(system, fs.readFileSync(source, 'utf8'), path.join(top, layoutOf(system).guide));
}

/** The English guide, as writeGuide writes the German one, under the name Guide.txt. */
export function writeGuideEn(system: SystemName, source: string, top: string): void {
  writeText(system, fs.readFileSync(source, 'utf8'), path.join(top, layoutOf(system).guideEn));
}

/** A text file for a person: for Windows with CRLF and the UTF-8 mark, else with LF and without it. */
function writeText(system: SystemName, source: string, to: string): void {
  const text = source.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  fs.writeFileSync(to, system === 'win-x64' ? `﻿${text.replace(/\n/g, '\r\n')}` : text);
}

/** Where the licence of Node lies when the text of the archive is not at hand. */
export const NODE_LICENSE_ADDRESS = 'https://github.com/nodejs/node/blob/main/LICENSE';

/**
 * LICENSES.txt: a short English head, then the licence of Node (as the archive of Node that the ZIP bundles carries it;
 * `null` when it is not at hand: then only the address of the text, never a text made up here), then those of restic and
 * rclone, word for word. Line endings are made LF; writeLicenses gives the file its own for the system.
 */
export function licensesTextOf(parts: { node: string | null; restic: string; rclone: string }): string {
  const lf = (text: string): string => text.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  return [
    'Licenses of the programs that come with the restore program',
    '',
    'The restore program carries three programs of other authors: Node.js, restic and rclone. Their licenses follow, each',
    'under its own heading. The licenses of the packages that the page and the program are built from are in',
    'programm/LIZENZEN/npm-pakete.txt. On Windows the window brings two more, in programm/LIZENZEN/webview2-LICENSE.txt and',
    'programm/LIZENZEN/webview2-NOTICE.txt.',
    '',
    '==== Node.js (https://nodejs.org) ====',
    '',
    parts.node === null ? `The license of Node.js is at ${NODE_LICENSE_ADDRESS}` : lf(parts.node),
    '',
    '==== restic (https://restic.net), BSD 2-Clause ====',
    '',
    lf(parts.restic),
    '',
    '==== rclone (https://rclone.org), MIT ====',
    '',
    lf(parts.rclone),
    '',
  ].join('\n');
}

/** Writes LICENSES.txt into the top folder of a system (see licensesTextOf; `node` is the text of Node's LICENSE or null). */
export function writeLicenses(system: SystemName, parts: { node: string | null; restic: string; rclone: string }, top: string): void {
  writeText(system, licensesTextOf(parts), path.join(top, layoutOf(system).licenses));
}

export interface PackageOptions {
  version: string;
  out: string;
  repoRoot?: string;
  /** The guide for the emergency; the default is program/anleitung/Anleitung.txt of the repository. */
  guide?: string;
  /** The guide in English; the default is program/anleitung/Guide.txt of the repository. It goes into each ZIP when it exists. */
  guideEn?: string;
  /** The folder with restic-LICENSE.txt and rclone-COPYING.txt; the default is licenses/ of the repository. */
  licensesDir?: string;
  programDist?: string;
  webDist?: string;
  launchersDir?: string;
  systems?: Record<SystemName, SystemPins>;
  licenses?: { resticLicense: Pin; rcloneCopying: Pin };
  /** Loads a file; the default is Node's `fetch` without anything of its own in the request. */
  download?: (url: string) => Promise<Buffer>;
  /** Folders of the npm packages that the bundle and the page carry; the default asks `npm ls`. */
  npmPackages?: (repoRoot: string) => string[];
  /** The folder of the job `window` (program/window/build.ts); without it there is no ZIP for Windows, so none at all. */
  windowDist?: string;
  log?: (line: string) => void;
}

/**
 * Packages that `npm ls` must name, or the list of licences would be incomplete: the page's and the program's own, and
 * the two fonts of the page (Red Hat Text and Sora, T2.3 of stage 11).
 */
export const REQUIRED_NPM_PACKAGES: readonly string[] = [
  'react', 'react-dom', 'react-router', '@tanstack/react-query', '@fontsource/red-hat-text', '@fontsource/sora', 'fastify',
];

async function fetchFile(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Laden von ${url} fehlgeschlagen: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function run(command: string, args: string[], cwd?: string): void {
  execFileSync(command, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

/** The default list: every package of `npm ls --omit=dev --all --parseable -w program -w web`, except the two workspaces. */
function npmPackagesOf(repoRoot: string): string[] {
  let output: string;
  try {
    output = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable', '-w', 'program', '-w', 'web'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    // npm ls exits with 1 for problems it reports (an extraneous package) but still lists everything.
    const stdout = (error as { stdout?: string }).stdout;
    if (typeof stdout !== 'string' || stdout.trim() === '') throw error;
    output = stdout;
  }
  const folders = [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ''))];
  const names = folders.map((folder) => readPackage(folder).name);
  for (const required of REQUIRED_NPM_PACKAGES) {
    if (!names.includes(required)) throw new Error(`npm ls nennt ${required} nicht; die Liste der Lizenzen waere unvollstaendig.`);
  }
  return folders;
}

function readPackage(folder: string): { name: string; version: string; license: string } {
  const json = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')) as { name?: string; version?: string; license?: unknown };
  return { name: json.name ?? path.basename(folder), version: json.version ?? '?', license: typeof json.license === 'string' ? json.license : '?' };
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.[a-z]+)?$/i;

/** The license texts of the packages, one after the other (F38). The workspaces `program` and `web` are our own code. */
function npmLicenseText(folders: string[]): string {
  const parts: string[] = [];
  for (const folder of folders.sort((a, b) => a.localeCompare(b))) {
    const info = readPackage(folder);
    if (info.name.startsWith('@unraid-backup/')) continue;
    const files = fs.readdirSync(folder).filter((name) => LICENSE_FILE.test(name) && fs.statSync(path.join(folder, name)).isFile()).sort();
    const texts = files.map((name) => fs.readFileSync(path.join(folder, name), 'utf8').replace(/\r\n/g, '\n').trimEnd());
    const header = `==== ${info.name} ${info.version} (${info.license}) ====`;
    parts.push(texts.length === 0 ? `${header}\n(Das Paket bringt keine Lizenzdatei mit; die Lizenz steht in seiner package.json.)` : `${header}\n\n${texts.join('\n\n')}`);
  }
  return `${parts.join('\n\n\n')}\n`;
}

/** Name of an archive without its ending: the folder the archive holds. */
function stemOf(file: string): string {
  return file.replace(/\.(zip|tar\.gz|tar\.xz|bz2)$/, '');
}

function extract(archive: string, into: string): void {
  fs.mkdirSync(into, { recursive: true });
  if (archive.endsWith('.zip')) run('unzip', ['-q', '-o', archive, '-d', into]);
  else run('tar', ['-xf', archive, '-C', into]);
}

/** Puts node, restic, rclone and the license of node of one system into `programm/` and `LIZENZEN/`. */
function unpackTools(system: SystemName, pins: SystemPins, downloads: string, top: string): void {
  const windows = system === 'win-x64';
  const suffix = windows ? '.exe' : '';
  const layout = layoutOf(system);
  const scratch = fs.mkdtempSync(path.join(path.dirname(top), 'unpack-'));
  const programm = path.join(top, layout.programDir);
  const lizenzen = path.join(programm, 'LIZENZEN');
  fs.mkdirSync(lizenzen, { recursive: true });

  const nodeDir = path.join(scratch, 'node');
  extract(path.join(downloads, pins.node.file), nodeDir);
  const nodeRoot = path.join(nodeDir, stemOf(pins.node.file));
  fs.copyFileSync(path.join(nodeRoot, windows ? 'node.exe' : path.join('bin', 'node')), path.join(top, layout.node));
  fs.copyFileSync(path.join(nodeRoot, 'LICENSE'), path.join(lizenzen, 'node-LICENSE.txt'));

  const resticTarget = path.join(top, layout.restic);
  if (pins.restic.file.endsWith('.bz2')) {
    const out = fs.openSync(resticTarget, 'w');
    try {
      execFileSync('bunzip2', ['-c', path.join(downloads, pins.restic.file)], { stdio: ['ignore', out, 'pipe'] });
    } finally {
      fs.closeSync(out);
    }
  } else {
    const resticDir = path.join(scratch, 'restic');
    extract(path.join(downloads, pins.restic.file), resticDir);
    fs.copyFileSync(path.join(resticDir, `${stemOf(pins.restic.file)}${suffix}`), resticTarget);
  }

  const rcloneDir = path.join(scratch, 'rclone');
  extract(path.join(downloads, pins.rclone.file), rcloneDir);
  fs.copyFileSync(path.join(rcloneDir, stemOf(pins.rclone.file), `rclone${suffix}`), path.join(top, layout.rclone));

  fs.rmSync(scratch, { recursive: true, force: true });
  for (const file of [layout.node, layout.restic, layout.rclone]) fs.chmodSync(path.join(top, file), 0o755);
}

/** Packs the four ZIPs and returns their paths. Nothing is written to `out` unless every download matched. */
export async function packageAll(options: PackageOptions): Promise<string[]> {
  const version = options.version;
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(version)) throw new Error('Die Version darf nur Buchstaben, Ziffern und . + _ - enthalten.');
  const repoRoot = options.repoRoot ?? REPO;
  const programDist = options.programDist ?? path.join(repoRoot, 'program', 'dist');
  const webDist = options.webDist ?? path.join(repoRoot, 'web', 'dist-program');
  const launchersDir = options.launchersDir ?? path.join(repoRoot, 'program', 'launchers');
  const guide = options.guide ?? path.join(repoRoot, 'program', 'anleitung', 'Anleitung.txt');
  const guideEn = options.guideEn ?? path.join(repoRoot, 'program', 'anleitung', 'Guide.txt');
  const licensesDir = options.licensesDir ?? path.join(repoRoot, 'licenses');
  const systems = options.systems ?? SYSTEMS;
  const licenses = options.licenses ?? LICENSES;
  const download = options.download ?? fetchFile;
  const log = options.log ?? (() => {});

  if (!fs.existsSync(path.join(programDist, 'program.mjs'))) throw new Error('program.mjs fehlt; erst `npm run build:program` ausfuehren.');
  if (!fs.existsSync(path.join(webDist, 'program.html'))) throw new Error('web/program.html fehlt; erst `npm run build:program` ausfuehren.');
  if (!fs.existsSync(guide)) throw new Error(`Anleitung.txt fehlt: ${guide}`);
  for (const file of ['restic-LICENSE.txt', 'rclone-COPYING.txt']) {
    if (!fs.existsSync(path.join(licensesDir, file))) throw new Error(`${file} fehlt: ${licensesDir}`);
  }
  // Every ZIP or none: the one for Windows needs the window.
  const windowDist = options.windowDist;
  if (windowDist === undefined) throw new Error('Ohne das Fenster (--window <ordner>, gebaut vom Job window) gibt es kein ZIP fuer Windows.');
  for (const name of SYSTEM_NAMES) {
    const window = layoutOf(name).window;
    for (const file of window === null ? [] : windowFilesOf(window)) {
      if (!fs.existsSync(path.join(windowDist, file))) throw new Error(`${file} fehlt in ${windowDist}`);
    }
  }

  const out = path.resolve(options.out);
  fs.mkdirSync(out, { recursive: true });
  const work = fs.mkdtempSync(path.join(out, '.packen-'));
  try {
    // 1. Load and check everything; one difference ends the run before anything is unpacked or packed.
    const downloads = path.join(work, 'downloads');
    fs.mkdirSync(downloads);
    const pins: Pin[] = [...SYSTEM_NAMES.flatMap((name) => [systems[name].node, systems[name].restic, systems[name].rclone]), licenses.resticLicense, licenses.rcloneCopying];
    const seen = new Set<string>();
    for (const pin of pins) {
      if (seen.has(pin.file)) continue;
      seen.add(pin.file);
      log(`Lade ${pin.file}`);
      const data = await download(pin.url);
      if (sha256(data) !== pin.sha256) throw new ChecksumError(pin.file);
      fs.writeFileSync(path.join(downloads, pin.file), data);
    }
    const npmText = npmLicenseText((options.npmPackages ?? npmPackagesOf)(repoRoot));

    // 2. One tree and one ZIP per system.
    const zips: string[] = [];
    for (const name of SYSTEM_NAMES) {
      const layout = layoutOf(name);
      const root = path.join(work, name);
      const top = path.join(root, TOP);
      fs.mkdirSync(path.join(top, layout.programDir), { recursive: true });
      unpackTools(name, systems[name], downloads, top);
      fs.copyFileSync(path.join(launchersDir, layout.launcher), path.join(top, layout.launcher));
      fs.chmodSync(path.join(top, layout.launcher), 0o755);
      writeGuide(name, guide, top);
      if (fs.existsSync(guideEn)) writeGuideEn(name, guideEn, top);
      placeWindow(name, windowDist, top);
      fs.copyFileSync(path.join(programDist, 'program.mjs'), path.join(top, layout.program));
      fs.cpSync(webDist, path.join(top, layout.web), { recursive: true });
      const lizenzen = path.join(top, layout.programDir, 'LIZENZEN');
      fs.copyFileSync(path.join(downloads, licenses.resticLicense.file), path.join(lizenzen, 'restic-LICENSE.txt'));
      fs.copyFileSync(path.join(downloads, licenses.rcloneCopying.file), path.join(lizenzen, 'rclone-COPYING.txt'));
      fs.writeFileSync(path.join(lizenzen, 'npm-pakete.txt'), npmText);
      const nodeLicense = path.join(lizenzen, 'node-LICENSE.txt');
      writeLicenses(name, {
        node: fs.existsSync(nodeLicense) ? fs.readFileSync(nodeLicense, 'utf8') : null,
        restic: fs.readFileSync(path.join(licensesDir, 'restic-LICENSE.txt'), 'utf8'),
        rclone: fs.readFileSync(path.join(licensesDir, 'rclone-COPYING.txt'), 'utf8'),
      }, top);

      const zip = path.join(out, `${TOP}-${version}-${systems[name].zipName}.zip`);
      fs.rmSync(zip, { force: true });
      log(`Packe ${path.basename(zip)}`);
      run('zip', ['-r', '-X', '-q', zip, TOP], root);
      zips.push(zip);
    }
    return zips;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function argument(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const version = argument(args, '--version');
  const out = argument(args, '--out');
  const windowDist = argument(args, '--window');
  if (process.platform !== 'linux') throw new Error('Das Packen laeuft nur unter Linux.');
  if (version === undefined || out === undefined || windowDist === undefined) {
    throw new Error('Aufruf: node program/build/package.ts --version <v> --out <ordner> --window <ordner>');
  }
  const zips = await packageAll({ version, out, windowDist: path.resolve(windowDist), log: (line) => console.log(line) });
  for (const zip of zips) console.log(zip);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
