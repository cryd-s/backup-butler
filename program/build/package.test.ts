import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { binaries, webDirOf } from '../src/places.ts';
import { layoutOf, licensesTextOf, NODE_LICENSE_ADDRESS, packageAll, placeWindow, REQUIRED_NPM_PACKAGES, writeGuide, writeGuideEn, writeLicenses } from './package.ts';
import { SYSTEM_NAMES, SYSTEMS } from './pins.ts';
import type { Pin, SystemName, SystemPins } from './pins.ts';

// Every call of tar, unzip, bunzip2 and zip goes through here, so a test can see whether anything was unpacked.
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, execFileSync: vi.fn(original.execFileSync) };
});

const LAUNCHERS = path.resolve(import.meta.dirname, '..', 'launchers');
const GUIDE = path.resolve(import.meta.dirname, '..', 'anleitung', 'Anleitung.txt');
const LICENSES_DIR = path.resolve(import.meta.dirname, '..', '..', 'licenses');
const RESTIC_LICENSE = fs.readFileSync(path.join(LICENSES_DIR, 'restic-LICENSE.txt'), 'utf8');
const RCLONE_COPYING = fs.readFileSync(path.join(LICENSES_DIR, 'rclone-COPYING.txt'), 'utf8');
const PLATFORM_OF: Record<SystemName, NodeJS.Platform> = { 'win-x64': 'win32', 'darwin-arm64': 'darwin', 'darwin-x64': 'darwin', 'linux-x64': 'linux' };

const temps: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-package-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

describe('the layout of the ZIPs', () => {
  it('puts the tools and the page where the program looks for them, for each of the four systems', () => {
    // Pure paths, no ZIP and no tool: runs on every system.
    for (const name of SYSTEM_NAMES) {
      const layout = layoutOf(name);
      const top = tempDir();
      for (const file of [layout.node, layout.restic, layout.rclone, layout.program, path.posix.join(layout.web, 'program.html')]) {
        fs.mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
        fs.writeFileSync(path.join(top, file), 'x');
      }
      const dir = path.join(top, layout.programDir);
      const suffix = name === 'win-x64' ? '.exe' : '';
      expect(binaries(dir, {}, PLATFORM_OF[name])).toEqual({ restic: path.join(dir, `restic${suffix}`), rclone: path.join(dir, `rclone${suffix}`) });
      expect(webDirOf(dir)).toBe(path.join(dir, 'web'));
      expect(layout.launcher).toBe(name === 'win-x64' ? 'Wiederherstellen.cmd' : name === 'linux-x64' ? 'wiederherstellen.sh' : 'Wiederherstellen.command');
      expect(layout.guide).toBe('Anleitung.txt');
      expect(layout.guideEn).toBe('Guide.txt');
      expect(layout.licenses).toBe('LICENSES.txt');
    }
  });

  it('writes the guide to the top of each system, with CRLF and the UTF-8 mark only for Windows', () => {
    // The guide of the repository as it is (LF), and one with CRLF as a checkout on Windows might have it.
    const source = fs.readFileSync(GUIDE, 'utf8');
    expect(source).not.toContain('\r');
    const crlfCopy = path.join(tempDir(), 'Anleitung.txt');
    fs.writeFileSync(crlfCopy, source.replace(/\n/g, '\r\n'));
    for (const from of [GUIDE, crlfCopy]) {
      for (const name of SYSTEM_NAMES) {
        const top = tempDir();
        writeGuide(name, from, top);
        expect(fs.readdirSync(top)).toEqual(['Anleitung.txt']);
        const written = fs.readFileSync(path.join(top, layoutOf(name).guide), 'utf8');
        expect(written.replace(/^﻿/, '').split(/\r?\n/)[0]).toBe('Wiederherstellen: die Anleitung für den Notfall');
        // The UTF-8 mark only for Windows: an old editor there shows the umlauts right with it.
        expect(written.startsWith('﻿')).toBe(name === 'win-x64');
        if (name === 'win-x64') {
          expect(written).toBe(`﻿${source.replace(/\n/g, '\r\n')}`);
          expect(written.replace(/\r\n/g, '')).not.toContain('\n');
        } else {
          expect(written).toBe(source);
        }
      }
    }
  });
});

describe('the English guide and LICENSES.txt', () => {
  it('writes Guide.txt as it writes Anleitung.txt: CRLF and the UTF-8 mark only for Windows', () => {
    const source = 'The guide\nSecond line \u201cquoted\u201d\n';
    const from = path.join(tempDir(), 'Guide.txt');
    fs.writeFileSync(from, source);
    for (const name of SYSTEM_NAMES) {
      const top = tempDir();
      writeGuideEn(name, from, top);
      expect(fs.readdirSync(top)).toEqual(['Guide.txt']);
      const written = fs.readFileSync(path.join(top, 'Guide.txt'), 'utf8');
      expect(written).toBe(name === 'win-x64' ? `\ufeff${source.replace(/\n/g, '\r\n')}` : source);
    }
  });

  it('builds LICENSES.txt: an English head, then Node, restic and rclone word for word', () => {
    const text = licensesTextOf({ node: 'NODE LICENSE\r\nline two\r\n', restic: RESTIC_LICENSE, rclone: RCLONE_COPYING });
    expect(text).not.toContain('\r');
    expect(text.startsWith('Licenses of the programs that come with the restore program\n')).toBe(true);
    // The order: head, Node, restic, rclone; each text whole.
    const at = [text.indexOf('==== Node.js'), text.indexOf('NODE LICENSE\nline two'), text.indexOf('==== restic'), text.indexOf(RESTIC_LICENSE.trimEnd()),
      text.indexOf('==== rclone'), text.indexOf(RCLONE_COPYING.trimEnd())];
    expect(at.every((n) => n > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(text).toContain('BSD 2-Clause License');
    expect(text).toContain('Permission is hereby granted');
    expect(text.endsWith('\n')).toBe(true);
    // Nothing personal and no German in the head.
    const head = text.slice(0, text.indexOf('==== Node.js'));
    expect(head).not.toMatch(/[\u00e4\u00f6\u00fc\u00df]|@|C:\\Users/i);
  });

  it('names the address of the licence of Node when its text is not at hand, and invents no text', () => {
    const text = licensesTextOf({ node: null, restic: 'R', rclone: 'C' });
    expect(NODE_LICENSE_ADDRESS).toBe('https://github.com/nodejs/node/blob/main/LICENSE');
    expect(text).toContain(`The license of Node.js is at ${NODE_LICENSE_ADDRESS}`);
    expect(text).not.toContain('Permission is hereby granted');
    expect(text).toContain('==== restic');
    expect(text).toContain('==== rclone');
  });

  it('writes LICENSES.txt with CRLF and the mark only for Windows', () => {
    const parts = { node: 'N\nL', restic: RESTIC_LICENSE, rclone: RCLONE_COPYING };
    for (const name of SYSTEM_NAMES) {
      const top = tempDir();
      writeLicenses(name, parts, top);
      expect(fs.readdirSync(top)).toEqual(['LICENSES.txt']);
      const written = fs.readFileSync(path.join(top, 'LICENSES.txt'), 'utf8');
      const lf = licensesTextOf(parts);
      expect(written).toBe(name === 'win-x64' ? `\ufeff${lf.replace(/\n/g, '\r\n')}` : lf);
    }
  });

  it('packs nothing and loads nothing when a licence text of the repository is missing', async () => {
    const { programDist, webDist } = fakeBuild();
    const out = tempDir();
    const download = vi.fn((_url: string) => Promise.resolve(Buffer.alloc(0)));
    await expect(packageAll({
      version: '9.9.9', out, programDist, webDist, launchersDir: LAUNCHERS, guide: GUIDE, licensesDir: tempDir(), download, npmPackages: () => [],
    })).rejects.toThrow('restic-LICENSE.txt fehlt');
    expect(download).not.toHaveBeenCalled();
    expect(fs.readdirSync(out)).toEqual([]);
  });
});

/** The three DLLs of WebView2 and its two licence texts, as program/window/build.ts lays them into its folder. */
const WINDOW_FILES = ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'];
const WINDOW_LICENSES = ['webview2-LICENSE.txt', 'webview2-NOTICE.txt'];

/** A folder as the job `window` hands it over: made-up files with their own names as content, never a real program. */
function fakeWindowDist(): string {
  const dir = tempDir();
  for (const name of ['Wiederherstellen.exe', ...WINDOW_FILES, ...WINDOW_LICENSES]) fs.writeFileSync(path.join(dir, name), `fake ${name}`);
  return dir;
}

describe('the window in the ZIPs', () => {
  it('win-x64 puts Wiederherstellen.exe on top, the three DLLs in programm and the two licence texts in LIZENZEN', () => {
    expect(layoutOf('win-x64').window).toEqual({ exe: 'Wiederherstellen.exe', files: WINDOW_FILES, licenses: WINDOW_LICENSES });
    const top = tempDir();
    placeWindow('win-x64', fakeWindowDist(), top);
    expect(fs.readdirSync(top).sort()).toEqual(['Wiederherstellen.exe', 'programm']);
    expect(fs.readFileSync(path.join(top, 'Wiederherstellen.exe'), 'utf8')).toBe('fake Wiederherstellen.exe');
    expect(fs.readdirSync(path.join(top, 'programm')).sort()).toEqual(['LIZENZEN', ...WINDOW_FILES].sort());
    for (const name of WINDOW_FILES) expect(fs.readFileSync(path.join(top, 'programm', name), 'utf8')).toBe(`fake ${name}`);
    expect(fs.readdirSync(path.join(top, 'programm', 'LIZENZEN')).sort()).toEqual(WINDOW_LICENSES);
    for (const name of WINDOW_LICENSES) expect(fs.readFileSync(path.join(top, 'programm', 'LIZENZEN', name), 'utf8')).toBe(`fake ${name}`);
  });

  it('win-x64 without windowDist ends with an error before anything is written', async () => {
    const { programDist, webDist } = fakeBuild();
    for (const windowDist of [undefined, tempDir()]) {
      const out = path.join(tempDir(), 'zips');
      const download = vi.fn((_url: string) => Promise.resolve(Buffer.alloc(0)));
      await expect(packageAll({
        version: '9.9.9', out, programDist, webDist, launchersDir: LAUNCHERS, guide: GUIDE, download, npmPackages: () => [], windowDist,
      })).rejects.toThrow(windowDist === undefined ? 'Ohne das Fenster' : 'Wiederherstellen.exe fehlt');
      expect(download).not.toHaveBeenCalled();
      expect(fs.existsSync(out)).toBe(false);
    }
  });

  it('linux and mac ignore windowDist', () => {
    for (const name of ['darwin-arm64', 'darwin-x64', 'linux-x64'] as const) {
      expect(layoutOf(name).window).toBeNull();
      const top = tempDir();
      placeWindow(name, fakeWindowDist(), top);
      expect(fs.readdirSync(top)).toEqual([]);
    }
  });

  it('the required npm packages are the two font packages Red Hat Text and Sora, not Red Hat Display and not IBM Plex', () => {
    expect(REQUIRED_NPM_PACKAGES).toContain('@fontsource/red-hat-text');
    expect(REQUIRED_NPM_PACKAGES).toContain('@fontsource/sora');
    expect(REQUIRED_NPM_PACKAGES).not.toContain('@fontsource/red-hat-display');
    expect(REQUIRED_NPM_PACKAGES.filter((name) => name.includes('ibm-plex'))).toEqual([]);
    // The others as before: the page's and the program's own.
    expect([...REQUIRED_NPM_PACKAGES].sort()).toEqual(
      ['react', 'react-dom', 'react-router', '@tanstack/react-query', '@fontsource/red-hat-text', '@fontsource/sora', 'fastify'].sort(),
    );
  });
});

/** Small archives in the shapes of the real downloads (a Windows ZIP with node.exe, a tar with bin/node, a bz2 file, …). */
function fakeSystems(): { systems: Record<SystemName, SystemPins>; files: Map<string, Buffer>; licenses: { resticLicense: Pin; rcloneCopying: Pin } } {
  const base = tempDir();
  const files = new Map<string, Buffer>();
  const add = (real: Pin, data: Buffer): Pin => {
    const url = `https://example.invalid/${real.file}`;
    files.set(url, data);
    return { file: real.file, url, sha256: sha256(data) };
  };
  const make = (build: (dir: string) => void, pack: (dir: string, archive: string) => void, real: Pin): Pin => {
    const dir = fs.mkdtempSync(path.join(base, 'a-'));
    build(dir);
    const archive = path.join(base, `${fs.readdirSync(base).length}-${real.file}`);
    pack(dir, archive);
    return add(real, fs.readFileSync(archive));
  };
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const stem = (file: string): string => file.replace(/\.(zip|tar\.gz|tar\.xz|bz2)$/, '');
  const zip = (dir: string, archive: string): void => void execFileSync('zip', ['-r', '-X', '-q', archive, '.'], { cwd: dir });
  const tar = (flag: string) => (dir: string, archive: string): void => void execFileSync('tar', [flag, '-cf', archive, '-C', dir, '.']);

  const systems = {} as Record<SystemName, SystemPins>;
  for (const name of SYSTEM_NAMES) {
    const real = SYSTEMS[name];
    const windows = name === 'win-x64';
    const node = make(
      (dir) => {
        write(path.join(dir, stem(real.node.file), windows ? 'node.exe' : path.join('bin', 'node')), `fake node of ${name}`);
        write(path.join(dir, stem(real.node.file), 'LICENSE'), `node license of ${name}`);
      },
      windows ? zip : real.node.file.endsWith('.tar.xz') ? tar('-J') : tar('-z'),
      real.node,
    );
    const restic = real.restic.file.endsWith('.bz2')
      ? make((dir) => write(path.join(dir, 'restic'), `fake restic of ${name}`), (dir, archive) => {
          fs.copyFileSync(path.join(dir, 'restic'), `${archive}.raw`);
          execFileSync('bzip2', ['-k', '-f', `${archive}.raw`]);
          fs.renameSync(`${archive}.raw.bz2`, archive);
        }, real.restic)
      : make((dir) => write(path.join(dir, `${stem(real.restic.file)}.exe`), `fake restic of ${name}`), zip, real.restic);
    const rclone = make((dir) => write(path.join(dir, stem(real.rclone.file), windows ? 'rclone.exe' : 'rclone'), `fake rclone of ${name}`), zip, real.rclone);
    systems[name] = { zipName: real.zipName, node, restic, rclone };
  }
  const licenses = {
    resticLicense: add({ file: 'restic-LICENSE.txt', url: '', sha256: '' }, Buffer.from('restic license text')),
    rcloneCopying: add({ file: 'rclone-COPYING.txt', url: '', sha256: '' }, Buffer.from('rclone copying text')),
  };
  return { systems, files, licenses };
}

/** The folders the program and the page would have been built into, and two fake npm packages. */
function fakeBuild(): { programDist: string; webDist: string; packages: string[] } {
  const root = tempDir();
  const programDist = path.join(root, 'program-dist');
  const webDist = path.join(root, 'web-dist');
  fs.mkdirSync(programDist);
  fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(programDist, 'program.mjs'), '// fake program\n');
  fs.writeFileSync(path.join(webDist, 'program.html'), '<!doctype html>');
  fs.writeFileSync(path.join(webDist, 'assets', 'a.js'), '// fake page');
  const packages = ['react', 'fastify'].map((name) => {
    const dir = path.join(root, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.2.3', license: 'MIT' }));
    fs.writeFileSync(path.join(dir, 'LICENSE'), `license text of ${name}\r\n`);
    return dir;
  });
  return { programDist, webDist, packages };
}

describe('the guide in the ZIPs', () => {
  it('packs nothing and loads nothing without the guide', async () => {
    // Checked before any download, so this runs on every system.
    const { programDist, webDist } = fakeBuild();
    const out = tempDir();
    const download = vi.fn((_url: string) => Promise.resolve(Buffer.alloc(0)));
    await expect(packageAll({
      version: '9.9.9', out, programDist, webDist, launchersDir: LAUNCHERS, guide: path.join(tempDir(), 'Anleitung.txt'), download, npmPackages: () => [],
    })).rejects.toThrow('Anleitung.txt fehlt');
    expect(download).not.toHaveBeenCalled();
    expect(fs.readdirSync(out)).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('the ZIPs (zip nur unter Linux)', () => {
  it('lays out the zip of each system with its launcher and the license files', async () => {
    const { systems, files, licenses } = fakeSystems();
    const { programDist, webDist, packages } = fakeBuild();
    const out = tempDir();
    // Guide.txt of the repository does not exist yet: a made-up one stands in for the case that it does.
    const GUIDE_EN = path.join(tempDir(), 'Guide.txt');
    fs.writeFileSync(GUIDE_EN, 'English guide\nline two\n');
    const zips = await packageAll({
      version: '9.9.9', out, programDist, webDist, systems, licenses, launchersDir: LAUNCHERS, guideEn: GUIDE_EN,
      download: (url) => Promise.resolve(files.get(url) ?? Buffer.alloc(0)), npmPackages: () => packages, windowDist: fakeWindowDist(),
    });

    expect(zips.map((zip) => path.basename(zip))).toEqual(['Wiederherstellen-9.9.9-windows.zip', 'Wiederherstellen-9.9.9-mac-apple.zip', 'Wiederherstellen-9.9.9-mac-intel.zip', 'Wiederherstellen-9.9.9-linux.zip']);
    expect(fs.readdirSync(out).sort()).toEqual(zips.map((zip) => path.basename(zip)).sort());

    for (const [index, name] of SYSTEM_NAMES.entries()) {
      const layout = layoutOf(name);
      const unpacked = tempDir();
      execFileSync('unzip', ['-q', zips[index]!, '-d', unpacked]);
      expect(fs.readdirSync(unpacked)).toEqual(['Wiederherstellen']);
      const top = path.join(unpacked, 'Wiederherstellen');
      const window = layout.window;
      // Only Windows has the window: the .exe on top, its DLLs in programm, its licence texts in LIZENZEN.
      expect(window === null).toBe(name !== 'win-x64');
      expect(fs.readdirSync(top).sort()).toEqual([layout.launcher, layout.guide, layout.guideEn, layout.licenses, 'programm', ...(window === null ? [] : [window.exe])].sort());
      const guideEn = fs.readFileSync(path.join(top, layout.guideEn), 'utf8');
      expect(guideEn).toBe(name === 'win-x64' ? '\ufeffEnglish guide\r\nline two\r\n' : 'English guide\nline two\n');
      // LICENSES.txt: the head, Node as this system's archive carries it, restic and rclone of licenses/ of the repository.
      const licensesText = fs.readFileSync(path.join(top, layout.licenses), 'utf8').replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
      expect(licensesText).toContain('Licenses of the programs that come with the restore program');
      expect(licensesText).toContain(`node license of ${name}`);
      expect(licensesText).toContain(RESTIC_LICENSE.trimEnd());
      expect(licensesText).toContain(RCLONE_COPYING.trimEnd());
      expect(fs.readFileSync(path.join(top, layout.licenses), 'utf8').startsWith('\ufeff')).toBe(name === 'win-x64');
      if (window !== null) expect(fs.readFileSync(path.join(top, window.exe), 'utf8')).toBe(`fake ${window.exe}`);
      expect(fs.readFileSync(path.join(top, layout.launcher))).toEqual(fs.readFileSync(path.join(LAUNCHERS, layout.launcher)));
      // The guide for the emergency beside the launcher: CRLF for the Windows editor, LF everywhere else.
      const guide = fs.readFileSync(path.join(top, layout.guide), 'utf8');
      const source = fs.readFileSync(GUIDE, 'utf8');
      expect(guide.replace(/^﻿/, '').split(/\r?\n/)[0]).toBe('Wiederherstellen: die Anleitung für den Notfall');
      expect(guide).toBe(name === 'win-x64' ? `﻿${source.replace(/\n/g, '\r\n')}` : source);

      const dir = path.join(top, layout.programDir);
      expect(fs.readdirSync(dir).sort()).toEqual([
        path.basename(layout.node), path.basename(layout.restic), path.basename(layout.rclone), 'LIZENZEN', 'program.mjs', 'web', ...(window?.files ?? []),
      ].sort());
      for (const file of window?.files ?? []) expect(fs.readFileSync(path.join(dir, file), 'utf8')).toBe(`fake ${file}`);
      expect(fs.readFileSync(path.join(top, layout.node), 'utf8')).toBe(`fake node of ${name}`);
      expect(fs.readFileSync(path.join(top, layout.restic), 'utf8')).toBe(`fake restic of ${name}`);
      expect(fs.readFileSync(path.join(top, layout.rclone), 'utf8')).toBe(`fake rclone of ${name}`);
      for (const file of [layout.launcher, layout.node, layout.restic, layout.rclone]) expect(fs.statSync(path.join(top, file)).mode & 0o777).toBe(0o755);

      // Where the program looks for its tools and its page (places.ts), without starting anything.
      expect(binaries(dir, {}, PLATFORM_OF[name])).toEqual({ restic: path.join(top, layout.restic), rclone: path.join(top, layout.rclone) });
      expect(webDirOf(dir)).toBe(path.join(dir, 'web'));
      expect(fs.readFileSync(path.join(dir, 'web', 'assets', 'a.js'), 'utf8')).toBe('// fake page');
      expect(fs.readFileSync(path.join(dir, 'program.mjs'), 'utf8')).toBe('// fake program\n');

      const lizenzen = path.join(dir, 'LIZENZEN');
      expect(fs.readdirSync(lizenzen).sort()).toEqual(['node-LICENSE.txt', 'npm-pakete.txt', 'rclone-COPYING.txt', 'restic-LICENSE.txt', ...(window?.licenses ?? [])].sort());
      for (const file of window?.licenses ?? []) expect(fs.readFileSync(path.join(lizenzen, file), 'utf8')).toBe(`fake ${file}`);
      expect(fs.readFileSync(path.join(lizenzen, 'node-LICENSE.txt'), 'utf8')).toBe(`node license of ${name}`);
      expect(fs.readFileSync(path.join(lizenzen, 'restic-LICENSE.txt'), 'utf8')).toBe('restic license text');
      expect(fs.readFileSync(path.join(lizenzen, 'rclone-COPYING.txt'), 'utf8')).toBe('rclone copying text');
      const npm = fs.readFileSync(path.join(lizenzen, 'npm-pakete.txt'), 'utf8');
      expect(npm).toContain('==== react 1.2.3 (MIT) ====');
      expect(npm).toContain('license text of react');
      expect(npm).toContain('license text of fastify');
      expect(npm).not.toContain('\r');
    }
  }, 60_000);

  it('packs without Guide.txt when program/anleitung/Guide.txt does not exist, and still with LICENSES.txt', async () => {
    const { systems, files, licenses } = fakeSystems();
    const { programDist, webDist, packages } = fakeBuild();
    const out = tempDir();
    const zips = await packageAll({
      version: '9.9.9', out, programDist, webDist, systems, licenses, launchersDir: LAUNCHERS, guideEn: path.join(tempDir(), 'Guide.txt'),
      download: (url) => Promise.resolve(files.get(url) ?? Buffer.alloc(0)), npmPackages: () => packages, windowDist: fakeWindowDist(),
    });
    for (const [index, name] of SYSTEM_NAMES.entries()) {
      const layout = layoutOf(name);
      const unpacked = tempDir();
      execFileSync('unzip', ['-q', zips[index]!, '-d', unpacked]);
      const top = path.join(unpacked, 'Wiederherstellen');
      const window = layout.window;
      expect(fs.readdirSync(top).sort()).toEqual([layout.launcher, layout.guide, layout.licenses, 'programm', ...(window === null ? [] : [window.exe])].sort());
    }
  }, 60_000);

  it('packs nothing when a checksum differs', async () => {
    const { systems, files, licenses } = fakeSystems();
    const { programDist, webDist, packages } = fakeBuild();
    const out = tempDir();
    const tampered = new Map(files);
    // A real, unpackable archive (the bz2 of another system), but not the pinned file of this one.
    tampered.set(systems['linux-x64'].restic.url, files.get(systems['darwin-x64'].restic.url)!);
    vi.mocked(execFileSync).mockClear();
    await expect(packageAll({
      version: '9.9.9', out, programDist, webDist, systems, licenses, launchersDir: LAUNCHERS,
      download: (url) => Promise.resolve(tampered.get(url) ?? Buffer.alloc(0)), npmPackages: () => packages, windowDist: fakeWindowDist(),
    })).rejects.toMatchObject({ name: 'ChecksumError' });
    expect(fs.readdirSync(out)).toEqual([]);
    // Checked before anything is unpacked: no tar, unzip, bunzip2 or zip ran at all.
    expect(vi.mocked(execFileSync).mock.calls.map((call) => call[0])).toEqual([]);
  }, 60_000);
});
