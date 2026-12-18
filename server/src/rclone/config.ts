// The config files of rclone that the app writes: one section per target, with fixed keys only. The password of a
// target is in it only obscured (`rclone obscure -`), and the file lies where only root reads it (Spec 2.7). The access
// of a OneDrive or Google Drive target stands only in its line `token`; rclone itself writes a renewed one there (Spec
// E8, G8). The client secret of a Google Drive target stands in its line `client_secret` (Spec G3). The password of a
// NAS or PC in the home network stands only obscured in its line `pass` (Ziele außerhalb, Teil 4, Design 3). A file
// that came from elsewhere (the saved settings of a connect, Etappe 7) is written only as keptConfig cut it.

/** The name of the target in every config file of the app; a second one in the same file has another name. */
export const REMOTE = 'ziel';

export interface SftpSection {
  type: 'sftp';
  host: string;
  port: number;
  user: string;
  knownHostsFile: string;
  keyFile?: string;
  obscuredPass?: string;
}

/**
 * A NAS or PC in the home network, over its Windows share (rclone's smb). `obscuredPass`: what `rclone obscure -` made of
 * the password (RcloneClient.obscure), never the password itself; Etappe 10: null for a share without login (the user
 * `guest`, no `pass` line, Design 1.2). No domain, no Kerberos, no spn (H8).
 */
export interface SmbSection {
  type: 'smb';
  host: string;
  user: string;
  obscuredPass: string | null;
  port: number;
}

const SECTION_NAME =/^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const LINE_BREAK = /[\r\n\u0000\u0085\u2028\u2029]/;

function value(name: string, text: string): string {
  if (typeof text !== 'string' || LINE_BREAK.test(text)) throw new TypeError(`rclone config: ${name} has a line break`);
  if (text.trim() !== text) throw new TypeError(`rclone config: ${name} begins or ends with a space`);
  return text;
}

/** Only a test gives them: rclone then goes to a stand-in for Microsoft (Spec E18). */
export interface OneDriveEndpoints {
  authUrl: string;
  tokenUrl: string;
  apiUrl: string;
}

export interface OneDriveSection {
  type: 'onedrive';
  /** rclone's token as one line of JSON; TypeError when it has a line break or is no JSON object. */
  token: string;
  driveId?: string;
  driveType?: 'personal' | 'business';
  endpoints?: OneDriveEndpoints | null;
}

export interface GoogleDriveSection {
  type: 'drive';
  clientId: string;
  clientSecret: string;
  /** rclone's token as one line of JSON (tokenValue); TypeError otherwise. */
  token: string;
}

/** Only a test gives it: rclone then reaches a stand-in for Google through this proxy, trusting this certificate (Spec G20). */
export interface RcloneNetwork {
  httpsProxy: string;
  caFile: string;
}

/** HTTPS_PROXY and RCLONE_CA_CERT of `network`; {} for null or undefined. */
export function networkEnv(network: RcloneNetwork | null | undefined): { HTTPS_PROXY?: string; RCLONE_CA_CERT?: string } {
  if (network === null || network === undefined) return {};
  return { HTTPS_PROXY: network.httpsProxy, RCLONE_CA_CERT: network.caFile };
}

/** The token as one line that is a JSON object. The message never carries the token (it is the owner's access). */
function tokenValue(token: string): string {
  if (typeof token !== 'string' || token === '' || LINE_BREAK.test(token) || token.trim() !== token) {
    throw new TypeError('rclone config: the token is not one line');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(token);
  } catch {
    // JSON.parse quotes a piece of its input in its message: nothing of it goes on.
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TypeError('rclone config: the token is no JSON object');
  }
  return token;
}

function sftpLines(name: string, section: SftpSection): string[] {
  if (!(Number.isSafeInteger(section.port) && section.port >= 1 && section.port <= 65_535)) {
    throw new TypeError(`rclone config: port ${section.port} is no port`);
  }
  if (section.host === '' || section.user === '' || section.knownHostsFile === '') {
    throw new TypeError('rclone config: host, user and known_hosts_file must not be empty');
  }
  const lines = [
    `[${name}]`,
    'type = sftp',
    `host = ${value('host', section.host)}`,
    `user = ${value('user', section.user)}`,
    `port = ${section.port}`,
  ];
  if (section.keyFile !== undefined) lines.push(`key_file = ${value('key_file', section.keyFile)}`);
  if (section.obscuredPass !== undefined) lines.push(`pass = ${value('pass', section.obscuredPass)}`);
  lines.push(
    `known_hosts_file = ${value('known_hosts_file', section.knownHostsFile)}`,
    // No shell commands at the server beyond what rclone needs for `about`: no checksums.
    'shell_type = unix',
    'md5sum_command = none',
    'sha1sum_command = none',
  );
  return lines;
}

function oneDriveLines(name: string, section: OneDriveSection): string[] {
  const lines = [`[${name}]`, 'type = onedrive', `token = ${tokenValue(section.token)}`];
  if (section.driveId !== undefined) {
    if (section.driveId === '') throw new TypeError('rclone config: drive_id must not be empty');
    lines.push(`drive_id = ${value('drive_id', section.driveId)}`);
  }
  if (section.driveType !== undefined) {
    if (section.driveType !== 'personal' && section.driveType !== 'business') {
      throw new TypeError('rclone config: drive_type is neither personal nor business');
    }
    lines.push(`drive_type = ${section.driveType}`);
  }
  lines.push(
    // The access asks for no SharePoint rights (Spec E3), and what is deleted does not wait in the recycle bin,
    // which counts against the space (Spec E7).
    'disable_site_permission = true',
    'hard_delete = true',
  );
  const endpoints = section.endpoints;
  if (endpoints !== undefined && endpoints !== null) {
    lines.push(
      `auth_url = ${value('auth_url', endpoints.authUrl)}`,
      `token_url = ${value('token_url', endpoints.tokenUrl)}`,
      `tenant_url = ${value('tenant_url', endpoints.apiUrl)}`,
      'tenant_api_version = v2.0',
    );
  }
  return lines;
}

function googleDriveLines(name: string, section: GoogleDriveSection): string[] {
  // The message names the key only: the client secret is a secret.
  if (section.clientId === '' || section.clientSecret === '') throw new TypeError('rclone config: client_id and client_secret must not be empty');
  return [
    `[${name}]`,
    'type = drive',
    `client_id = ${value('client_id', section.clientId)}`,
    `client_secret = ${value('client_secret', section.clientSecret)}`,
    // Only what the app made itself (Spec G1); no other address for Google, no folder id, no shared drive (Spec G7).
    'scope = drive.file',
    `token = ${tokenValue(section.token)}`,
    // What is deleted is gone at once, and Google's daily limit ends a call at once (Spec G16).
    'use_trash = false',
    'stop_on_upload_limit = true',
  ];
}

/**
 * In this order and nothing else (Design 3): type = smb, host, user, pass (obscured), port. Etappe 10 (Design 1.2):
 * `obscuredPass: null` (a share without login) leaves the pass line out; '' stays an error.
 */
function smbLines(name: string, section: SmbSection): string[] {
  if (!(Number.isSafeInteger(section.port) && section.port >= 1 && section.port <= 65_535)) {
    throw new TypeError('rclone config: the port of the share is no port');
  }
  // The message names the keys only: the user is the owner's, the password a secret even obscured.
  if (section.host === '' || section.user === '' || section.obscuredPass === '') {
    throw new TypeError('rclone config: host, user and pass must not be empty');
  }
  const lines = [
    `[${name}]`,
    'type = smb',
    `host = ${value('host', section.host)}`,
    `user = ${value('user', section.user)}`,
  ];
  if (section.obscuredPass !== null) lines.push(`pass = ${value('pass', section.obscuredPass)}`);
  lines.push(`port = ${section.port}`);
  return lines;
}

/**
 * INI mit festen Schlüsseln. sftp: type, host, user, port, key_file?, pass?, known_hosts_file, shell_type = unix,
 * md5sum_command = none, sha1sum_command = none. onedrive: type, token, drive_id?, drive_type?,
 * disable_site_permission = true, hard_delete = true, und nur mit endpoints auth_url, token_url, tenant_url,
 * tenant_api_version = v2.0. drive: in dieser Reihenfolge type = drive, client_id, client_secret, scope = drive.file,
 * token, use_trash = false, stop_on_upload_limit = true; sonst nichts (Spec G7). smb: type, host, user, pass, port
 * (ohne Anmeldung ohne pass).
 * Ein Wert mit Zeilenumbruch: TypeError.
 */
export function renderConfig(
  sections: Readonly<Record<string, SftpSection | OneDriveSection | GoogleDriveSection | SmbSection>>,
): string {
  const lines: string[] = [];
  for (const [name, section] of Object.entries(sections)) {
    if (!SECTION_NAME.test(name)) throw new TypeError(`rclone config: section ${JSON.stringify(name)} is not allowed`);
    if (section.type === 'sftp') lines.push(...sftpLines(name, section));
    else if (section.type === 'onedrive') lines.push(...oneDriveLines(name, section));
    else if (section.type === 'drive') lines.push(...googleDriveLines(name, section));
    else if (section.type === 'smb') lines.push(...smbLines(name, section));
    else throw new TypeError('rclone config: only sftp, onedrive, drive and smb sections');
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * The config file with `client_secret` of [ziel] replaced, every other line as it was, with its own line ending (rclone
 * writes CRLF under Windows; Spec G12). TypeError when [ziel] has not exactly one such line or the value is not one
 * line; the message never carries the value.
 */
export function withClientSecret(conf: string, clientSecret: string): string {
  if (typeof clientSecret !== 'string' || clientSecret === '') throw new TypeError('rclone config: client_secret must not be empty');
  value('client_secret', clientSecret);
  // Each line with its ending, so that the file is joined again byte for byte.
  const lines = conf.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let inSection = false;
  let found = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header !== null) {
      inSection = header[1] === REMOTE;
      continue;
    }
    if (!inSection || !/^client_secret\s*=/.test(line)) continue;
    if (found !== -1) throw new TypeError(`rclone config: [${REMOTE}] has client_secret twice`);
    found = i;
  }
  if (found === -1) throw new TypeError(`rclone config: no client_secret in [${REMOTE}]`);
  const ending = /\r?\n$/.exec(lines[found]!)?.[0] ?? '';
  lines[found] = `client_secret = ${clientSecret}${ending}`;
  return lines.join('');
}

/** The value of `type` in a section the app writes. */
export type RcloneType = 'sftp' | 'onedrive' | 'drive' | 'smb';

/** The keys a config file of the app may hold in its section, per type (keptConfig). */
export interface ConfigKeys {
  /** What renderConfig and the set-ups write; not the endpoints of OneDrive, which only a test gives. */
  written: readonly string[];
  /** Those of `written` that have one value in every file the app writes. */
  fixed: Readonly<Record<string, string>>;
  /** What rclone itself writes into a file the app made (rclone's documentation, checked 2026-12-10). */
  writtenBack: readonly string[];
}

/**
 * Etappe 7 (I2 of the review): the only keys a config file of a target may keep when it came from elsewhere, a document
 * of saved settings. Everything else goes: `ssh` or a `*_command` would start a program on this server, a
 * `service_account_file` or a `key_file` not pointed at the target's folder would read a file the app did not write.
 */
export const CONFIG_KEYS: Readonly<Record<RcloneType, ConfigKeys>> = {
  sftp: {
    written: ['type', 'host', 'user', 'port', 'key_file', 'pass', 'known_hosts_file', 'shell_type', 'md5sum_command', 'sha1sum_command'],
    // The two commands run at the server, never here; still only the app's own value.
    fixed: { shell_type: 'unix', md5sum_command: 'none', sha1sum_command: 'none' },
    // rclone stores what it detected of the server's shell and checksums, the first time it reaches it.
    writtenBack: ['shell_type', 'md5sum_command', 'sha1sum_command'],
  },
  onedrive: {
    written: ['type', 'token', 'drive_id', 'drive_type', 'disable_site_permission', 'hard_delete'],
    fixed: { disable_site_permission: 'true', hard_delete: 'true' },
    // A renewed access (Spec E8).
    writtenBack: ['token'],
  },
  drive: {
    written: ['type', 'client_id', 'client_secret', 'scope', 'token', 'use_trash', 'stop_on_upload_limit'],
    fixed: { scope: 'drive.file', use_trash: 'false', stop_on_upload_limit: 'true' },
    // A renewed access (Spec G8), and the id of the root folder that rclone looks up once and keeps.
    writtenBack: ['token', 'root_folder_id'],
  },
  smb: { written: ['type', 'host', 'user', 'pass', 'port'], fixed: {}, writtenBack: [] },
};

/**
 * A config file that came from elsewhere, cut to what the app itself could have: only the section [ziel], only when its
 * `type` is `type`, in it only the keys of CONFIG_KEYS[type], a fixed key with the app's value. Every line kept stays as
 * it was, with its own ending. `dropped`: how many lines went (comments, other sections, other keys), never which.
 * null when there is no such section, when it is there twice, or when a key in it is there twice (which one rclone
 * would take is not this code's to guess).
 */
export function keptConfig(conf: string, type: RcloneType): { text: string; dropped: number } | null {
  const keys = CONFIG_KEYS[type];
  const allowed = new Set([...keys.written, ...keys.writtenBack]);
  const lines = conf.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const kept: string[] = [];
  const seen = new Set<string>();
  let sections = 0;
  let inSection = false;
  let dropped = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const header = /^\[(.*)\]$/.exec(line);
    if (header !== null) {
      inSection = header[1] === REMOTE;
      if (inSection) {
        sections += 1;
        if (sections > 1) return null;
        kept.push(raw);
      } else {
        dropped += 1;
      }
      continue;
    }
    if (line === '') {
      if (inSection) kept.push(raw);
      continue;
    }
    const equals = line.indexOf('=');
    const key = equals === -1 ? null : line.slice(0, equals).trim();
    if (!inSection || key === null || line.startsWith('#') || line.startsWith(';') || !allowed.has(key)) {
      dropped += 1;
      continue;
    }
    if (seen.has(key)) return null;
    seen.add(key);
    const value = line.slice(equals + 1).trim();
    if (key === 'type' && value !== type) return null;
    const fixed = keys.fixed[key];
    if (fixed !== undefined && value !== fixed) {
      kept.push(`${key} = ${fixed}${/\r?\n$/.exec(raw)?.[0] ?? ''}`);
      continue;
    }
    kept.push(raw);
  }
  if (sections === 0 || !seen.has('type')) return null;
  return { text: kept.join(''), dropped };
}

/** The sections of a config file and their keys; comments (# ;) and empty lines are skipped. */
export function parseConfig(text: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header !== null) {
      current = {};
      sections[header[1]!] = current;
      continue;
    }
    const equals = line.indexOf('=');
    if (current === null || equals === -1) continue;
    current[line.slice(0, equals).trim()] = line.slice(equals + 1).trim();
  }
  return sections;
}
