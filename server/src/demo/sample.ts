import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEMO_APPDATA_NAMES } from '../docker/demo.ts';
import { DEMO_DISK_FILES, DEMO_NVRAM_HOME_ASSISTANT, DEMO_NVRAM_WINDOWS, DEMO_TPM_WINDOWS, demoDiskDir } from '../vm/demo.ts';

/**
 * The folders of the demo, side by side: the data folder is not inside `mnt`.
 * `serverView` stands for the file system of the server (NVRAM and TPM state of the VMs).
 */
export function demoRoots(demoDir: string): { configDir: string; dataRoot: string; sharesRoot: string; serverView: string } {
  const dataRoot = path.join(demoDir, 'mnt');
  return {
    configDir: path.join(demoDir, 'config'), dataRoot, sharesRoot: path.join(dataRoot, 'user'),
    serverView: path.join(demoDir, 'server-view'),
  };
}

/**
 * Etappe 7, P9 (DEMO_EMPTY with DEMO): the folders of an empty second installation of the demo, below `<demoDir>/leer`:
 * its own data folder, its own shm and its own templates. The shares, the data root and the target folders stay those
 * of `demoDir` (demoRoots), so that it sees the target of the first one.
 */
export function demoEmptyRoots(demoDir: string): { configDir: string; metaRoot: string; templatesDir: string } {
  const root = path.join(demoDir, 'leer');
  return { configDir: path.join(root, 'config'), metaRoot: path.join(root, 'shm'), templatesDir: path.join(root, 'templates-user') };
}

/**
 * P9: what the empty installation of the demo needs in place of prepareDemo: only its folder of templates (without a
 * template). No sample share, no file, no target folder is made or changed; the data folder of the app is not made here.
 */
export function prepareEmptyDemo(demoDir: string): void {
  fs.mkdirSync(demoEmptyRoots(demoDir).templatesDir, { recursive: true });
}

/**
 * A small qcow2 file: a header of 4 KiB (magic, version 3, header length 104, the virtual size),
 * with the name of a backing file at offset 512 where there is one; no header extensions.
 */
export function writeDemoQcow2(file: string, virtualBytes: number, backing: string | null): void {
  const buffer = Buffer.alloc(4096);
  buffer.writeUInt32BE(0x514649fb, 0);
  buffer.writeUInt32BE(3, 4);
  if (backing !== null) {
    const name = Buffer.from(backing, 'utf8');
    buffer.writeBigUInt64BE(512n, 8);
    buffer.writeUInt32BE(name.length, 16);
    name.copy(buffer, 512);
  }
  buffer.writeUInt32BE(16, 20);
  buffer.writeBigUInt64BE(BigInt(virtualBytes), 24);
  buffer.writeUInt32BE(1, 36);
  buffer.writeUInt32BE(4, 96);
  buffer.writeUInt32BE(104, 100);
  fs.writeFileSync(file, buffer);
}

function ensureBytes(file: string, make: () => Buffer): void {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, make());
}

// Names are NFC: the umlaut is written as one character, whatever the editor does.
const SHARES: Record<string, string[]> = {
  Dokumente: ['Vertr\u00e4ge', 'Steuer', 'Scans', 'Downloads'],
  Fotos: ['2023', '2024', '2025', '2026', 'Alben', 'Handy-Upload'],
  Medien: [],
};

function ensureFile(file: string, text: string): void {
  try {
    fs.writeFileSync(file, text, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** The demo's template of Nextcloud: invented values only, no address but 127.0.0.1. */
const NEXTCLOUD_TEMPLATE = `<?xml version="1.0"?>
<Container version="2">
  <Name>Nextcloud</Name>
  <Repository>nextcloud:latest</Repository>
  <Network>bridge</Network>
  <WebUI>http://127.0.0.1:8080/</WebUI>
  <Config Name="Web" Target="80" Default="" Mode="tcp" Description="" Type="Port" Display="always" Required="true" Mask="false">8080</Config>
  <Config Name="Daten" Target="/var/www/html" Default="" Mode="rw" Description="" Type="Path" Display="always" Required="true" Mask="false">/mnt/user/appdata/Nextcloud</Config>
</Container>
`;

/** The demo's exclusive share (Etappe 8, Design 3.8): its folder on the pool `cache` and its two files. */
const EXCLUSIVE = 'exklusiv';
const EXCLUSIVE_FILES: Record<string, string> = {
  'Notiz.txt': 'Eine Notiz in einer exklusiven Freigabe.\n',
  'Liste.txt': 'Milch\nBrot\n',
};

/**
 * Unraid's share link of the demo, `mnt/user/exklusiv` → `../cache/exklusiv` (relative, as Unraid may write it); where
 * the system refuses that (Windows without the right to), a junction with the absolute target. Something already there
 * stays. When neither can be made, one line goes to `log` and the demo starts without it (P7).
 */
function prepareExclusive(dataRoot: string, sharesRoot: string, log: (line: string) => void): void {
  const real = path.join(dataRoot, 'cache', EXCLUSIVE);
  fs.mkdirSync(real, { recursive: true });
  for (const [name, text] of Object.entries(EXCLUSIVE_FILES)) ensureFile(path.join(real, name), text);
  const at = path.join(sharesRoot, EXCLUSIVE);
  try {
    fs.lstatSync(at);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    fs.symlinkSync(path.join('..', 'cache', EXCLUSIVE), at, 'dir');
    return;
  } catch {
    // Windows without the right to make a symbolic link: a junction needs none.
  }
  if (process.platform === 'win32') {
    try {
      fs.symlinkSync(real, at, 'junction');
      return;
    } catch {
      // Neither: the line below.
    }
  }
  log('Demo: Die exklusive Freigabe „exklusiv“ fehlt, weil dieses System keinen Verweis anlegen kann.');
}

/**
 * Creates the sample shares and the empty target folder of the demo. Only
 * what is missing; whatever exists stays as it is. The data folder of the
 * app (`<demoDir>/config`) is not made here. `log` (console.log without it) gets the one line of a missing exclusive
 * share (P7).
 */
export function prepareDemo(
  demoDir: string, opts: { secondTarget?: boolean; log?: (line: string) => void } = {},
): { dataRoot: string; sharesRoot: string } {
  const { dataRoot, sharesRoot } = demoRoots(demoDir);
  fs.mkdirSync(path.join(dataRoot, 'ziel'), { recursive: true });
  // A second target folder only behind the switch (DEMO_SECOND_TARGET), for the walk-through of copies.
  if (opts.secondTarget === true) fs.mkdirSync(path.join(dataRoot, 'ziel-2'), { recursive: true });
  for (const [share, folders] of Object.entries(SHARES)) {
    const shareDir = path.join(sharesRoot, share);
    fs.mkdirSync(shareDir, { recursive: true });
    if (share === 'Dokumente') {
      ensureFile(path.join(shareDir, 'liesmich.txt'), 'Das ist ein Beispielordner der Demo.\n');
    }
    for (const folder of folders) {
      const dir = path.join(shareDir, folder);
      fs.mkdirSync(dir, { recursive: true });
      ensureFile(path.join(dir, 'beispiel-1.txt'), `Erste Beispieldatei im Ordner ${folder}.\n`);
      ensureFile(path.join(dir, 'beispiel-2.txt'), `Zweite Beispieldatei im Ordner ${folder}.\n`);
    }
  }
  // The demo's containers: a folder with a few files each, and the template of Nextcloud.
  for (const name of DEMO_APPDATA_NAMES) {
    const dir = path.join(sharesRoot, 'appdata', name);
    fs.mkdirSync(dir, { recursive: true });
    ensureFile(path.join(dir, 'beispiel-1.txt'), `Erste Beispieldatei von ${name}.\n`);
    ensureFile(path.join(dir, 'beispiel-2.txt'), `Zweite Beispieldatei von ${name}.\n`);
  }
  // The demo's VMs: small disk files on a drive way (`mnt/cache/domains`, as many Unraid set-ups name them; the demo
  // has no shfs, so a file only below `mnt/user` would lie on no drive), and the server's view with NVRAM and TPM state.
  for (const disk of DEMO_DISK_FILES) {
    const file = path.join(demoDiskDir(dataRoot, disk.vm), disk.file);
    if (disk.kind === 'raw') ensureBytes(file, () => randomBytes(64 * 1024));
    else if (disk.kind === 'qcow2-base') ensureBytes(file, () => { writeDemoQcow2(file, 64 * 1024 * 1024, null); return fs.readFileSync(file); });
    else ensureBytes(file, () => { writeDemoQcow2(file, 64 * 1024 * 1024, 'haos-base.qcow2'); return fs.readFileSync(file); });
  }
  const { serverView } = demoRoots(demoDir);
  const inView = (serverPath: string): string => path.join(serverView, ...serverPath.split('/').filter((part) => part !== ''));
  ensureBytes(inView(DEMO_NVRAM_WINDOWS), () => randomBytes(128 * 1024));
  ensureBytes(inView(DEMO_NVRAM_HOME_ASSISTANT), () => randomBytes(128 * 1024));
  ensureBytes(inView(DEMO_TPM_WINDOWS), () => randomBytes(4 * 1024));
  fs.mkdirSync(path.join(demoDir, 'templates-user'), { recursive: true });
  ensureFile(path.join(demoDir, 'templates-user', 'my-Nextcloud.xml'), NEXTCLOUD_TEMPLATE);
  prepareExclusive(dataRoot, sharesRoot, opts.log ?? ((line) => console.log(line)));
  return { dataRoot, sharesRoot };
}
