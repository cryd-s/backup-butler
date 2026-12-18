import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoEmptyRoots, demoRoots, prepareDemo, prepareEmptyDemo } from './sample.ts';

describe('prepareDemo', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demo-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('creates the sample shares and an empty target folder', () => {
    const r = prepareDemo(dir);
    expect(r).toEqual({ dataRoot: path.join(dir, 'mnt'), sharesRoot: path.join(dir, 'mnt', 'user') });
    // The VMs' disks lie on a drive way (mnt/cache/domains), not below the shares. Etappe 8: exklusiv is the link of
    // the exclusive share (next test).
    expect(fs.readdirSync(r.sharesRoot).sort()).toEqual(['Dokumente', 'Fotos', 'Medien', 'appdata', 'exklusiv']);
    expect(fs.readdirSync(path.join(r.sharesRoot, 'Dokumente')).sort())
      .toEqual(['Downloads', 'Scans', 'Steuer', 'Verträge', 'liesmich.txt']);
    expect(fs.readdirSync(path.join(r.sharesRoot, 'Fotos')).sort())
      .toEqual(['2023', '2024', '2025', '2026', 'Alben', 'Handy-Upload']);
    expect(fs.readdirSync(path.join(r.dataRoot, 'ziel'))).toEqual([]);
  });
  it('the demo makes mnt/cache/exklusiv with Notiz.txt and Liste.txt and the link mnt/user/exklusiv, or logs the line of the plan when it cannot', () => {
    const lines: string[] = [];
    const r = prepareDemo(dir, { log: (line) => lines.push(line) });
    const real = path.join(r.dataRoot, 'cache', 'exklusiv');
    expect(fs.readdirSync(real).sort()).toEqual(['Liste.txt', 'Notiz.txt']);
    expect(fs.readFileSync(path.join(real, 'Notiz.txt'), 'utf8')).toBe('Eine Notiz in einer exklusiven Freigabe.\n');
    expect(fs.readFileSync(path.join(real, 'Liste.txt'), 'utf8')).toBe('Milch\nBrot\n');
    const link = path.join(r.sharesRoot, 'exklusiv');
    // This machine (Linux always; Windows by a symbolic link or a junction) makes the link: no line.
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(real));
    if (process.platform !== 'win32') expect(fs.readlinkSync(link)).toBe(path.join('..', 'cache', 'exklusiv'));
    expect(fs.readdirSync(link).sort()).toEqual(['Liste.txt', 'Notiz.txt']);
    expect(lines).toEqual([]);
    // Again: the link and the files stay as they are.
    fs.writeFileSync(path.join(real, 'Notiz.txt'), 'geändert');
    prepareDemo(dir, { log: (line) => lines.push(line) });
    expect(fs.readFileSync(path.join(real, 'Notiz.txt'), 'utf8')).toBe('geändert');
    expect(lines).toEqual([]);

    // A system that makes no link at all: the files are there, the link is not, one line, and the demo goes on.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demo-'));
    const symlink = vi.spyOn(fs, 'symlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    try {
      const without = prepareDemo(other, { log: (line) => lines.push(line) });
      expect(symlink).toHaveBeenCalled();
      expect(lines).toEqual(['Demo: Die exklusive Freigabe „exklusiv“ fehlt, weil dieses System keinen Verweis anlegen kann.']);
      expect(fs.existsSync(path.join(without.sharesRoot, 'exklusiv'))).toBe(false);
      expect(fs.readdirSync(path.join(without.dataRoot, 'cache', 'exklusiv')).sort()).toEqual(['Liste.txt', 'Notiz.txt']);
      expect(fs.readdirSync(without.sharesRoot).sort()).toEqual(['Dokumente', 'Fotos', 'Medien', 'appdata']);
    } finally {
      symlink.mockRestore();
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
  it('the second target folder only with the switch', () => {
    const r = prepareDemo(dir, { secondTarget: true });
    expect(fs.readdirSync(r.dataRoot).sort()).toEqual(['cache', 'user', 'ziel', 'ziel-2']);
    expect(fs.readdirSync(path.join(r.dataRoot, 'ziel-2'))).toEqual([]);
  });
  it('without the switch nothing changes', () => {
    const r = prepareDemo(dir, { secondTarget: false });
    expect(fs.readdirSync(r.dataRoot).sort()).toEqual(['cache', 'user', 'ziel']);
    expect(fs.existsSync(path.join(dir, 'mnt', 'ziel-2'))).toBe(false);
  });
  it('prepares the appdata folders and the template', () => {
    const r = prepareDemo(dir);
    expect(fs.readdirSync(path.join(r.sharesRoot, 'appdata')).sort()).toEqual(['MariaDB', 'Nextcloud', 'Paperless', 'Vaultwarden']);
    expect(fs.readdirSync(path.join(r.sharesRoot, 'appdata', 'Nextcloud')).length).toBeGreaterThan(0);
    const template = fs.readFileSync(path.join(dir, 'templates-user', 'my-Nextcloud.xml'), 'utf8');
    expect(template).toContain('<Name>Nextcloud</Name>');
    expect(template).not.toMatch(/(?!127.0.0.1)d{1,3}.d{1,3}.d{1,3}.d{1,3}/);
  });
  it('puts two small text files into every sub folder', () => {
    const r = prepareDemo(dir);
    for (const folder of [['Dokumente', 'Steuer'], ['Fotos', '2024'], ['Fotos', 'Handy-Upload']]) {
      const files = fs.readdirSync(path.join(r.sharesRoot, ...folder));
      expect(files).toHaveLength(2);
      for (const f of files) expect(fs.readFileSync(path.join(r.sharesRoot, ...folder, f), 'utf8').length).toBeGreaterThan(0);
    }
  });
  it('writes folder names in NFC', () => {
    const r = prepareDemo(dir);
    expect(fs.readdirSync(path.join(r.sharesRoot, 'Dokumente'))).toContain('Vertr\u00e4ge');
  });
  it('does not create the data folder of the app', () => {
    prepareDemo(dir);
    expect(fs.existsSync(path.join(dir, 'config'))).toBe(false);
  });
  it('writes the same bytes on every run', () => {
    const a = prepareDemo(dir);
    const f = path.join(a.sharesRoot, 'Dokumente', 'liesmich.txt');
    const first = fs.readFileSync(f);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demo-'));
    try {
      const b = prepareDemo(other);
      expect(fs.readFileSync(path.join(b.sharesRoot, 'Dokumente', 'liesmich.txt'))).toEqual(first);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });
  it('does not touch what is already there', () => {
    const r = prepareDemo(dir); const f = path.join(r.sharesRoot, 'Dokumente', 'liesmich.txt');
    fs.writeFileSync(f, 'geändert'); fs.writeFileSync(path.join(r.dataRoot, 'ziel', 'x'), '1');
    prepareDemo(dir);
    expect(fs.readFileSync(f, 'utf8')).toBe('geändert'); expect(fs.readdirSync(path.join(r.dataRoot, 'ziel'))).toEqual(['x']);
  });
  it('makes the disk files on a drive way and the view of the server for the VMs', () => {
    const r = prepareDemo(dir);
    // On a drive (the demo has no shfs: a file only below mnt/user would lie on no drive).
    const domains = path.join(r.dataRoot, 'cache', 'domains');
    expect(fs.readdirSync(r.dataRoot).sort()).toEqual(['cache', 'user', 'ziel']);
    expect(fs.readdirSync(domains).sort()).toEqual(['Home Assistant', 'Stur', 'Ubuntu Server', 'Windows 11']);
    expect(fs.statSync(path.join(domains, 'Windows 11', 'vdisk1.img')).size).toBe(64 * 1024);
    const top = fs.readFileSync(path.join(domains, 'Home Assistant', 'haos.qcow2'));
    expect(top.length).toBe(4096);
    expect([...top.subarray(0, 4)]).toEqual([0x51, 0x46, 0x49, 0xfb]);
    expect(top.readUInt32BE(4)).toBe(3);
    expect(top.readUInt32BE(100)).toBe(104);
    expect(top.readBigUInt64BE(8)).toBe(512n);
    expect(top.readUInt32BE(16)).toBe('haos-base.qcow2'.length);
    expect(top.subarray(512, 512 + 15).toString()).toBe('haos-base.qcow2');
    const base = fs.readFileSync(path.join(domains, 'Home Assistant', 'haos-base.qcow2'));
    expect(base.readBigUInt64BE(8)).toBe(0n);
    expect(base.readBigUInt64BE(24)).toBe(top.readBigUInt64BE(24));
    const view = demoRoots(dir).serverView;
    expect(view).toBe(path.join(dir, 'server-view'));
    const uuid = '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01';
    expect(fs.statSync(path.join(view, 'etc', 'libvirt', 'qemu', 'nvram', uuid + '_VARS-pure-efi-tpm.fd')).size).toBe(128 * 1024);
    expect(fs.statSync(path.join(view, 'etc', 'libvirt', 'qemu', 'swtpm', 'tpm-states', uuid, 'tpm2', 'tpm2-00.permall')).size).toBe(4096);
  });
  it('keeps the disk files that are already there', () => {
    const r = prepareDemo(dir);
    const f = path.join(r.dataRoot, 'cache', 'domains', 'Stur', 'vdisk1.img');
    fs.writeFileSync(f, 'x');
    prepareDemo(dir);
    expect(fs.readFileSync(f, 'utf8')).toBe('x');
  });
});

describe('prepareEmptyDemo', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-demo-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('makes only the empty templates folder below leer and leaves the shares and the targets of the first demo alone', () => {
    const r = prepareDemo(dir);
    const before = fs.readdirSync(r.dataRoot).sort();
    prepareEmptyDemo(dir);
    const roots = demoEmptyRoots(dir);
    expect(roots).toEqual({
      configDir: path.join(dir, 'leer', 'config'), metaRoot: path.join(dir, 'leer', 'shm'), templatesDir: path.join(dir, 'leer', 'templates-user'),
    });
    expect(fs.readdirSync(roots.templatesDir)).toEqual([]);
    expect(fs.existsSync(roots.configDir)).toBe(false);
    expect(fs.readdirSync(r.dataRoot).sort()).toEqual(before);
    expect(demoRoots(dir)).toMatchObject(r);
  });
});
