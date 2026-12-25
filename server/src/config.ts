import os from 'node:os';
import path from 'node:path';
import { demoEmptyRoots, demoRoots } from './demo/sample.ts';

export interface Config {
  port: number;
  configDir: string;
  webDir: string | null;
  demo: boolean;
  resetLogin: string | null;
  trustProxy: boolean;
  /** The server's name from HOST_HOSTNAME (Unraid passes it), in lower case; null when empty. */
  hostName: string | null;
  /** More names from ALLOWED_HOSTS, in lower case. */
  allowedHosts: string[];
  /** Where the server's data lives (targets go below it), from DATA_ROOT. */
  dataRoot: string;
  /** Where the shares live (sources go below it), from SHARES_ROOT. */
  sharesRoot: string;
  /** The restic program, from RESTIC_BIN. */
  resticBin: string;
  /** The rclone program, from RCLONE_BIN (the image sets it; rclone/env.ts keeps it away from rclone itself). */
  rcloneBin: string;
  /** The ssh-keyscan program, from SSH_KEYSCAN_BIN. */
  sshKeyscanBin: string;
  /** The server's name as written in HOST_HOSTNAME, 'unraid' when empty. */
  serverName: string;
  /** The Docker socket, from DOCKER_SOCKET (the demo does not use it). */
  dockerSocket: string;
  /** Unraid's user templates, from TEMPLATES_DIR; in the demo `<demoDir>/templates-user`. */
  templatesDir: string;
  /** Etappe 21: the boot drive of Unraid, from STICK_DIR; null in the demo. */
  stickDir: string | null;
  /** Where descriptions and templates of containers wait during a run, from META_ROOT; in the demo `<demoDir>/shm`. */
  metaRoot: string;
  /** Only in demo mode: the absolute folder that holds the demo's config and sample tree. */
  demoDir: string | null;
  /** The virsh program, from VIRSH_BIN (VP3; only tests, the contract test and the probe set it). */
  virshBin: string;
  /** The connection of virsh, from VIRSH_URI; null: chosen by the socket under libvirtRunDir (VD2). */
  virshUri: string | null;
  /** The folder of libvirt's sockets, from LIBVIRT_RUN_DIR (the template mounts /var/run/libvirt). */
  libvirtRunDir: string;
  /** Only in demo mode: the stand-in of libvirt with its four VMs sees the server's files below `serverRoot` (VP32). */
  demoVms: { serverRoot: string } | null;
  /** Only in demo mode, from DEMO_SECOND_TARGET: a second target folder `mnt/ziel-2` for the walk-through of copies. */
  demoSecondTarget: boolean;
  /** DEMO_S3_HTTP (only with DEMO): an S3 target is reached over http:// instead of https:// (the click-through, SD5). */
  demoS3Http: boolean;
  /**
   * DEMO_EMPTY (only with DEMO; Etappe 7, P9): an empty demo without samples, for „Vorhandenes Backup verbinden". Its data
   * folder, shm and templates lie below `<demoDir>/leer` (demoEmptyRoots); shares, data root and targets are demoDir's.
   */
  demoEmpty: boolean;
  /**
   * DEMO_HISTORY (only with DEMO and without DEMO_EMPTY; Etappe 11, L6, L7): the demo writes an invented history of four
   * weeks at its start (demo/history.ts). Without DEMO always off, whatever the variable says.
   */
  demoHistory: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 8484;
  if (!/^\d{1,5}$/.test(raw)) throw new ConfigError(`PORT muss eine ganze Zahl von 0 bis 65535 sein, ist aber ${JSON.stringify(raw)}.`);
  const port = Number(raw);
  if (port > 65535) throw new ConfigError(`PORT muss eine ganze Zahl von 0 bis 65535 sein, ist aber ${JSON.stringify(raw)}.`);
  return port;
}

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['', '0', 'false', 'no', 'off']);

/** A variable that is on or off, in any letter case. Unset means off. */
function parseSwitch(name: string, raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.toLowerCase();
  if (ON.has(value)) return true;
  if (OFF.has(value)) return false;
  throw new ConfigError(
    `${name} versteht 1, true, yes oder on für an und 0, false, no, off oder leer für aus, ist aber ${JSON.stringify(raw)}.`,
  );
}

/** A list separated by commas: each entry trimmed and in lower case, empty entries dropped. */
function parseNames(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const demo = parseSwitch('DEMO', env.DEMO);
  const demoDir = demo
    ? path.resolve(env.DEMO_DIR || path.join(os.tmpdir(), 'unraid-backup-demo'))
    : null;
  const roots = demoDir === null ? null : demoRoots(demoDir);
  const demoEmpty = demo && parseSwitch('DEMO_EMPTY', env.DEMO_EMPTY);
  const empty = demoDir !== null && demoEmpty ? demoEmptyRoots(demoDir) : null;
  return {
    port: parsePort(env.PORT),
    configDir: empty?.configDir ?? roots?.configDir ?? (env.CONFIG_DIR || '/config'),
    webDir: env.WEB_DIR || null,
    demo,
    resetLogin: env.RESET_LOGIN || null,
    trustProxy: parseSwitch('TRUST_PROXY', env.TRUST_PROXY),
    hostName: env.HOST_HOSTNAME?.trim().toLowerCase() || null,
    allowedHosts: parseNames(env.ALLOWED_HOSTS),
    dataRoot: roots?.dataRoot ?? (env.DATA_ROOT || '/mnt'),
    sharesRoot: roots?.sharesRoot ?? (env.SHARES_ROOT || '/mnt/user'),
    resticBin: env.RESTIC_BIN || 'restic',
    rcloneBin: env.RCLONE_BIN || 'rclone',
    sshKeyscanBin: env.SSH_KEYSCAN_BIN || 'ssh-keyscan',
    serverName: env.HOST_HOSTNAME?.trim() || 'unraid',
    dockerSocket: env.DOCKER_SOCKET || '/var/run/docker.sock',
    templatesDir: empty?.templatesDir
      ?? (demoDir === null ? env.TEMPLATES_DIR || '/boot/config/plugins/dockerMan/templates-user' : path.join(demoDir, 'templates-user')),
    stickDir: demo ? null : env.STICK_DIR || '/boot',
    metaRoot: empty?.metaRoot ?? (demoDir === null ? env.META_ROOT || '/dev/shm/unraid-backup' : path.join(demoDir, 'shm')),
    demoDir,
    virshBin: env.VIRSH_BIN || 'virsh',
    virshUri: env.VIRSH_URI || null,
    libvirtRunDir: env.LIBVIRT_RUN_DIR || '/var/run/libvirt',
    demoVms: roots === null ? null : { serverRoot: roots.serverView },
    demoSecondTarget: demo && parseSwitch('DEMO_SECOND_TARGET', env.DEMO_SECOND_TARGET),
    demoS3Http: demo && parseSwitch('DEMO_S3_HTTP', env.DEMO_S3_HTTP),
    demoEmpty,
    demoHistory: demo && !demoEmpty && parseSwitch('DEMO_HISTORY', env.DEMO_HISTORY),
  };
}
