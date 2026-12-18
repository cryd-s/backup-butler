// service.ts imports this file through kinds/nas.ts: TargetError is only used when a function here is called, never
// while the modules load.
import { TargetError, type TargetErrorField } from './service.ts';

// What a person types for a NAS or PC in the home network (Design 3, „Eingabe"), checked and cleaned before anything is
// called. Port 445 and the domain WORKGROUP are rclone's defaults and not in the form (H8); only the tests send a port.

/**
 * The input as the app uses it: every field there, the port filled in. Etappe 10 (Design 1.1): `guest` a share without
 * login, then `user` is GUEST_USER and `password` ''.
 */
export interface NasInput {
  kind: 'nas'; name: string; host: string; port: number; share: string; guest: boolean; user: string; password: string; path: string;
}

/** Etappe 10: the user rclone's smb logs in with at a share without login, with no password (Design 1.2). */
export const GUEST_USER = 'guest';

const DEFAULT_NAME = 'NAS';
/** The folder in the share when none is given (H24). */
const DEFAULT_PATH = 'unraid-backup';
const DEFAULT_PORT = 445;
const NAME_MAX = 40;
const PATH_MAX = 1024;
const PASSWORD_MAX = 1024;
const SHARE_MAX = 80;
/** Share, / and folder together: the longest path the program for the PC takes from the emergency file. */
const EMERGENCY_PATH_MAX = 1024;
/** A name of a host has at most 253 characters (RFC 1035). */
const HOST_MAX = 253;
// The rule of remote.ts (hostOf): a name of a host or an IPv4.
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
/** The rule with which the program reads the user from the emergency file (web/src/program/emergency.ts). */
const USER = /^(?!["`])[^\s\p{Cc}]{1,64}$/u;
/** What Windows does not take in the name of a share, and control characters. */
const SHARE_REFUSED = /[\\/:*?"<>|\p{Cc}]/u;

function field(name: TargetErrorField): TargetError {
  return new TargetError('invalid_input', name);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Trimmed, lower case, without smb://, \\ or // at the start and \ or / at the end; a name of a host or an IPv4. */
function hostOf(raw: unknown): string {
  if (typeof raw !== 'string') throw field('host');
  const host = raw.trim().toLowerCase().replace(/^(smb:\/\/|\\\\|\/\/)/, '').replace(/[\\/]+$/, '');
  if (host.length > HOST_MAX || !(HOST_NAME.test(host) || IPV4.test(host))) throw field('host');
  return host;
}

/** Trimmed; 1 to 80 characters that Windows takes in the name of a share; never IPC$, which holds no folder. */
function shareOf(raw: unknown): string {
  if (typeof raw !== 'string') throw field('share');
  const share = raw.trim();
  const length = [...share].length;
  if (length < 1 || length > SHARE_MAX || !share.isWellFormed() || SHARE_REFUSED.test(share)) throw field('share');
  if (share.toUpperCase() === 'IPC$') throw field('share');
  return share;
}

/**
 * As the folder of an SFTP target (remote.ts, pathOf): trimmed, one / at either end dropped, no empty, . or .. part. A
 * \ is taken as a /, before anything else, since the app shows the place with backslashes (\\gerät\freigabe\ordner).
 */
function pathOf(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_PATH;
  if (typeof raw !== 'string') throw field('path');
  const trimmed = raw.trim().replaceAll('\\', '/');
  if (trimmed === '') return DEFAULT_PATH;
  const folder = trimmed.replace(/^\//, '').replace(/\/$/, '');
  if (folder.length > PATH_MAX || !folder.isWellFormed() || /\p{Cc}/u.test(folder)) throw field('path');
  if (folder.split('/').some((part) => part === '' || part === '.' || part === '..')) throw field('path');
  return folder;
}

/**
 * The input as the app uses it, or TargetError('invalid_input', <field>) for the first field that does not fit, in the
 * order kind, name, host, port, share, user, password, path. The password is taken as it is (no trimming): 1 to 1024
 * characters on one line, because rclone reads the password to obscure as one line. A cleaned input passes again
 * unchanged. The error never carries a value. Etappe 10 (Design 1.1): with `guest === true` (only then) the user and
 * the password of the body are not read at all; the input carries `guest: true`, GUEST_USER and the password ''.
 */
export function parseNasInput(body: unknown): NasInput {
  const input = isObject(body) ? body : {};
  if (input.kind !== 'nas') throw field('kind');

  let name = DEFAULT_NAME;
  if (input.name !== undefined && input.name !== null) {
    if (typeof input.name !== 'string') throw field('name');
    const trimmed = input.name.trim();
    if (trimmed.length > NAME_MAX) throw field('name');
    if (trimmed !== '') name = trimmed;
  }

  const host = hostOf(input.host);

  let port = DEFAULT_PORT;
  if (input.port !== undefined && input.port !== null) {
    if (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) throw field('port');
    port = input.port;
  }

  const share = shareOf(input.share);

  const guest = input.guest === true;
  let user = GUEST_USER;
  let password = '';
  if (!guest) {
    if (typeof input.user !== 'string' || !USER.test(input.user)) throw field('user');
    user = input.user;

    const typed = input.password;
    if (typeof typed !== 'string' || typed.length < 1 || typed.length > PASSWORD_MAX || /[\r\n]/.test(typed)) {
      throw field('password');
    }
    password = typed;
  }

  const path = pathOf(input.path);
  // The program for the PC reads a path of the emergency file (share/folder) of at most 1024 characters, and refuses
  // the whole file for a longer one (web/src/program/emergency.ts).
  if (`${share}/${path}`.length > EMERGENCY_PATH_MAX) throw field('path');

  return { kind: 'nas', name, host, port, share, guest, user, password, path };
}
