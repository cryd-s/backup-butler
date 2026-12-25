import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { demoEmptyRoots, prepareDemo } from './demo/sample.ts';
import { ConfigError, loadConfig } from './config.ts';

describe('loadConfig', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-cfg-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('uses the defaults', () => {
    expect(loadConfig({})).toEqual({
      port: 8484, configDir: '/config', webDir: null,
      demo: false, resetLogin: null, trustProxy: false,
      hostName: null, allowedHosts: [],
      dataRoot: '/mnt', sharesRoot: '/mnt/user', resticBin: 'restic', rcloneBin: 'rclone', sshKeyscanBin: 'ssh-keyscan',
      serverName: 'unraid', demoDir: null,
      dockerSocket: '/var/run/docker.sock', templatesDir: '/boot/config/plugins/dockerMan/templates-user', metaRoot: '/dev/shm/unraid-backup', stickDir: '/boot',
      virshBin: 'virsh', virshUri: null, libvirtRunDir: '/var/run/libvirt', demoVms: null, demoSecondTarget: false, demoS3Http: false, demoEmpty: false,
      demoHistory: false,
    });
  });
  it('VIRSH_BIN, VIRSH_URI, LIBVIRT_RUN_DIR with defaults', () => {
    expect(loadConfig({})).toMatchObject({ virshBin: 'virsh', virshUri: null, libvirtRunDir: '/var/run/libvirt', demoVms: null, demoSecondTarget: false });
    expect(loadConfig({ VIRSH_BIN: '/x/virsh', VIRSH_URI: 'test:///default', LIBVIRT_RUN_DIR: '/x/run' })).toMatchObject({
      virshBin: '/x/virsh', virshUri: 'test:///default', libvirtRunDir: '/x/run', demoVms: null,
    });
    // Empty is not set.
    expect(loadConfig({ VIRSH_BIN: '', VIRSH_URI: '', LIBVIRT_RUN_DIR: '' })).toMatchObject({
      virshBin: 'virsh', virshUri: null, libvirtRunDir: '/var/run/libvirt',
    });
    // The demo's stand-in of libvirt sees the server below <demoDir>/server-view (VP32).
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir }).demoVms).toEqual({ serverRoot: path.join(dir, 'server-view') });
  });
  it('takes DOCKER_SOCKET, TEMPLATES_DIR, META_ROOT with their defaults; demo puts meta and templates below demoDir', () => {
    expect(loadConfig({ DOCKER_SOCKET: '/x/d.sock', TEMPLATES_DIR: '/x/t', META_ROOT: '/x/m' })).toMatchObject({
      dockerSocket: '/x/d.sock', templatesDir: '/x/t', metaRoot: '/x/m',
    });
    const demo = loadConfig({ DEMO: '1', DEMO_DIR: dir, DOCKER_SOCKET: '/x/d.sock', TEMPLATES_DIR: '/x/t', META_ROOT: '/x/m' });
    expect(demo).toMatchObject({ templatesDir: path.join(dir, 'templates-user'), metaRoot: path.join(dir, 'shm') });
  });
  it('reads every variable', () => {
    const c = loadConfig({ PORT: '9000', CONFIG_DIR: '/data', WEB_DIR: '/web',
      DATA_ROOT: '/a', SHARES_ROOT: '/a/b', RESTIC_BIN: '/x/restic', RCLONE_BIN: '/x/rclone', SSH_KEYSCAN_BIN: '/x/ssh-keyscan',
      RESET_LOGIN: 'abc', TRUST_PROXY: '1', HOST_HOSTNAME: 'nas', ALLOWED_HOSTS: 'backup.lan' });
    expect(c).toEqual({ port: 9000, configDir: '/data', webDir: '/web',
      demo: false, resetLogin: 'abc', trustProxy: true, hostName: 'nas', allowedHosts: ['backup.lan'],
      dataRoot: '/a', sharesRoot: '/a/b', resticBin: '/x/restic', rcloneBin: '/x/rclone', sshKeyscanBin: '/x/ssh-keyscan',
      serverName: 'nas', demoDir: null,
      dockerSocket: '/var/run/docker.sock', templatesDir: '/boot/config/plugins/dockerMan/templates-user', metaRoot: '/dev/shm/unraid-backup', stickDir: '/boot',
      virshBin: 'virsh', virshUri: null, libvirtRunDir: '/var/run/libvirt', demoVms: null, demoSecondTarget: false, demoS3Http: false, demoEmpty: false,
      demoHistory: false });
  });
  it('DEMO_S3_HTTP is on only with DEMO', () => {
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_S3_HTTP: '1' }).demoS3Http).toBe(true);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir }).demoS3Http).toBe(false);
    // Without DEMO the switch is off, whatever it says (SD5): the running app reaches S3 only over https://.
    for (const value of ['1', 'true', 'yes', 'on', 'vielleicht']) expect(loadConfig({ DEMO_S3_HTTP: value }).demoS3Http).toBe(false);
    expect(loadConfig({ DEMO: '0', DEMO_S3_HTTP: '1' }).demoS3Http).toBe(false);
    // The two demo switches are each their own.
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_SECOND_TARGET: '1' }).demoS3Http).toBe(false);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_S3_HTTP: '1' }).demoSecondTarget).toBe(false);
  });
  it('DEMO_S3_HTTP takes the values of every switch and refuses others', () => {
    for (const on of ['1', 'true', 'yes', 'on', 'TRUE', 'On']) {
      expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_S3_HTTP: on }).demoS3Http, on).toBe(true);
    }
    for (const off of ['', '0', 'false', 'no', 'off', 'NO']) {
      expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_S3_HTTP: off }).demoS3Http, off).toBe(false);
    }
    for (const bad of ['vielleicht', '2', ' 1']) {
      expect(() => loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_S3_HTTP: bad }), bad).toThrow(ConfigError);
      expect(() => loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_S3_HTTP: bad }), bad).toThrow(/^DEMO_S3_HTTP /);
    }
  });
  it('DEMO_SECOND_TARGET only with DEMO', () => {
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_SECOND_TARGET: '1' }).demoSecondTarget).toBe(true);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir }).demoSecondTarget).toBe(false);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_SECOND_TARGET: '0' }).demoSecondTarget).toBe(false);
    expect(loadConfig({ DEMO_SECOND_TARGET: '1' }).demoSecondTarget).toBe(false);
    expect(() => loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_SECOND_TARGET: 'vielleicht' })).toThrow(ConfigError);
  });
  it('DEMO_EMPTY only with DEMO; its own config, shm and templates below leer, the data root of DEMO_DIR', () => {
    const full = loadConfig({ DEMO: '1', DEMO_DIR: dir });
    const empty = loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_EMPTY: '1' });
    expect(empty.demoEmpty).toBe(true);
    expect(full.demoEmpty).toBe(false);
    const leer = path.join(dir, 'leer');
    expect(empty).toMatchObject({
      configDir: path.join(leer, 'config'), metaRoot: path.join(leer, 'shm'), templatesDir: path.join(leer, 'templates-user'),
      dataRoot: full.dataRoot, sharesRoot: full.sharesRoot, demoDir: full.demoDir, demoVms: full.demoVms,
    });
    expect(demoEmptyRoots(dir)).toEqual({ configDir: empty.configDir, metaRoot: empty.metaRoot, templatesDir: empty.templatesDir });
    // Its data folder is not the first demo's.
    expect(empty.configDir).not.toBe(full.configDir);
    // Without DEMO the switch is off and changes no folder.
    expect(loadConfig({ DEMO_EMPTY: '1' })).toMatchObject({ demoEmpty: false, configDir: '/config', metaRoot: '/dev/shm/unraid-backup' });
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_EMPTY: '0' }).demoEmpty).toBe(false);
    expect(() => loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_EMPTY: 'vielleicht' })).toThrow(ConfigError);
  });
  it('DEMO_HISTORY only counts with DEMO and without DEMO_EMPTY; without DEMO it does nothing (L7)', () => {
    expect(loadConfig({ DEMO_HISTORY: '1' }).demoHistory).toBe(false);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_HISTORY: '1' }).demoHistory).toBe(true);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_EMPTY: '1', DEMO_HISTORY: '1' }).demoHistory).toBe(false);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir }).demoHistory).toBe(false);
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_HISTORY: '0' }).demoHistory).toBe(false);
    // Without DEMO the switch is off whatever it says, and a real installation keeps its folders.
    for (const value of ['1', 'true', 'yes', 'on', 'vielleicht']) {
      expect(loadConfig({ DEMO_HISTORY: value, CONFIG_DIR: '/config' })).toMatchObject({ demoHistory: false, demoDir: null, configDir: '/config' });
    }
    expect(loadConfig({ DEMO: '0', DEMO_HISTORY: '1' }).demoHistory).toBe(false);
    // The other demo switches are each their own.
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_HISTORY: '1' })).toMatchObject({ demoSecondTarget: false, demoS3Http: false, demoEmpty: false });
    expect(loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_SECOND_TARGET: '1' }).demoHistory).toBe(false);
    expect(() => loadConfig({ DEMO: '1', DEMO_DIR: dir, DEMO_HISTORY: 'vielleicht' })).toThrow(/^DEMO_HISTORY /);
  });
  it('takes the server name from HOST_HOSTNAME in lower case', () => {
    expect(loadConfig({ HOST_HOSTNAME: 'Homeserver' }).hostName).toBe('homeserver');
  });
  it.each(['', ' '])('treats HOST_HOSTNAME=%j as not set', (value) => {
    expect(loadConfig({ HOST_HOSTNAME: value }).hostName).toBeNull();
  });
  it('splits ALLOWED_HOSTS at commas, trims, lowers and drops empty entries', () => {
    expect(loadConfig({ ALLOWED_HOSTS: ' Backup.example.org , ,nas.lan ' }).allowedHosts)
      .toEqual(['backup.example.org', 'nas.lan']);
  });
  it.each(['', ' ', ',', ' , '])('reads ALLOWED_HOSTS=%j as no names', (value) => {
    expect(loadConfig({ ALLOWED_HOSTS: value }).allowedHosts).toEqual([]);
  });
  it('without HOST_HOSTNAME and ALLOWED_HOSTS knows no name', () => {
    const c = loadConfig({});
    expect(c.hostName).toBeNull(); expect(c.allowedHosts).toEqual([]);
  });
  it('puts demo data into the temp folder when no folder is given', () => {
    expect(loadConfig({ DEMO: 'true' }).configDir)
      .toBe(path.join(os.tmpdir(), 'unraid-backup-demo', 'config'));
  });
  it.each(['abc', '-1', '70000', '80.5', ''])('rejects PORT=%j', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(ConfigError);
  });
  it('accepts port 0 for tests', () => { expect(loadConfig({ PORT: '0' }).port).toBe(0); });
  it('treats an empty RESET_LOGIN as not set', () => {
    expect(loadConfig({ RESET_LOGIN: '' }).resetLogin).toBeNull();
  });

  it('uses the defaults for a real server', () => {
    expect(loadConfig({})).toMatchObject({ dataRoot: '/mnt', sharesRoot: '/mnt/user', resticBin: 'restic', serverName: 'unraid' });
  });
  it('reads roots, program and server name', () => {
    expect(loadConfig({ DATA_ROOT: '/a', SHARES_ROOT: '/a/b', RESTIC_BIN: '/x/restic', HOST_HOSTNAME: 'Homeserver' }))
      .toMatchObject({ dataRoot: '/a', sharesRoot: '/a/b', resticBin: '/x/restic', serverName: 'Homeserver', hostName: 'homeserver' });
  });
  it.each(['', ' '])('falls back to the defaults for empty RESTIC_BIN and HOST_HOSTNAME=%j', (value) => {
    expect(loadConfig({ RESTIC_BIN: value, HOST_HOSTNAME: value })).toMatchObject({ resticBin: value === '' ? 'restic' : ' ', serverName: 'unraid' });
  });
  it('reads the programs rclone and ssh-keyscan, and falls back to their names when empty', () => {
    expect(loadConfig({ RCLONE_BIN: '/usr/local/bin/rclone', SSH_KEYSCAN_BIN: '/usr/bin/ssh-keyscan' }))
      .toMatchObject({ rcloneBin: '/usr/local/bin/rclone', sshKeyscanBin: '/usr/bin/ssh-keyscan' });
    expect(loadConfig({ RCLONE_BIN: '', SSH_KEYSCAN_BIN: '' })).toMatchObject({ rcloneBin: 'rclone', sshKeyscanBin: 'ssh-keyscan' });
  });
  it('trims the server name', () => {
    expect(loadConfig({ HOST_HOSTNAME: '  Nas ' }).serverName).toBe('Nas');
  });
  it('keeps the demo away from the real data folder', () => {
    const c = loadConfig({ DEMO: '1', CONFIG_DIR: '/config', DATA_ROOT: '/mnt', SHARES_ROOT: '/mnt/user' });
    const demo = path.join(os.tmpdir(), 'unraid-backup-demo');
    expect(c).toMatchObject({ demo: true, demoDir: demo, configDir: path.join(demo, 'config'),
      dataRoot: path.join(demo, 'mnt'), sharesRoot: path.join(demo, 'mnt', 'user') });
  });
  it('lets DEMO_DIR choose the demo folder and makes it absolute', () => {
    expect(loadConfig({ DEMO: '1', DEMO_DIR: '.data/demo' }).demoDir).toBe(path.resolve('.data/demo'));
    expect(loadConfig({ DEMO_DIR: '.data/demo' }).demoDir).toBeNull();
  });
  it('gives the same roots as prepareDemo', () => {
    const c = loadConfig({ DEMO: '1', DEMO_DIR: dir });
    expect(prepareDemo(c.demoDir!)).toEqual({ dataRoot: c.dataRoot, sharesRoot: c.sharesRoot });
  });

  describe.each([
    ['DEMO', 'demo'],
    ['TRUST_PROXY', 'trustProxy'],
  ] as const)('%s', (name, field) => {
    it.each(['1', 'true', 'TRUE', 'True', 'yes', 'YES', 'Yes', 'on', 'ON', 'On'])('reads %j as on', (value) => {
      expect(loadConfig({ [name]: value })[field]).toBe(true);
    });
    it.each([undefined, '', '0', 'false', 'FALSE', 'False', 'no', 'NO', 'off', 'OFF', 'Off'])('reads %j as off', (value) => {
      expect(loadConfig({ [name]: value })[field]).toBe(false);
    });
    it.each(['2', 'ja', 'nein', 'y', 'enabled', ' 1', 'true '])('refuses %j and names the allowed values', (value) => {
      expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
      expect(() => loadConfig({ [name]: value })).toThrow(
        `${name} versteht 1, true, yes oder on für an und 0, false, no, off oder leer für aus, ist aber ${JSON.stringify(value)}.`,
      );
    });
  });
});
