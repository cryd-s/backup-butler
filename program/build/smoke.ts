import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

// The smoke test of the PACKAGED restore program, on each system (task 10b):
//
//   <entpackt>/Wiederherstellen/programm/node program/build/smoke.ts --package <entpackt>/Wiederherstellen --target smoke-target
//
// It runs with the Node of the package, and the runners check out this one file only: it imports nothing but Node's own
// modules, and what it must agree on with the program (the address line, the layout of the ZIP) is pinned against the
// program's code in smoke.test.ts. It starts the launch script of the system, trades the one-time key for the cookie,
// opens the test target of smoke-target.ts as a folder and over SFTP (an `rclone serve sftp` of the package on this
// machine), restores from both, and checks that the target is unchanged and that the program leaves no session folder.
// It also downloads the whole folder as a ZIP: on Windows the program's own, with names Windows takes, unpacked with
// tar.exe; elsewhere restic's, with the names as they are in the state. Then it starts a sign-in at Microsoft (no network,
// no account: only rclone's page of Microsoft is checked), gives it up, and checks that rclone's port 53682 is closed.
// Last it starts a sign-in at Google with an invented client (SMOKE_GOOGLE_CLIENT): the program asks Google's real
// device-code address once, and Google refuses the client it does not know (probe P3); nothing of the owner's is sent.
// Then it starts the program once more as the window of Windows does (`--window`, the input a pipe; windowPart), and on
// Windows it checks that the window and its DLLs lie in the package. Every check prints one line `SMOKE <name> ok|FEHLER ...`; a failed check stops what depends on it, and any failure
// makes the exit code 1. The program and the SFTP server end in every case. No line names a secret: not the one-time
// key, not the cookie, not the test passwords.
//
// For a trial outside a package: `--program <main.ts or program.mjs>` starts that file with this Node instead of the
// launch script (restic and rclone as the program finds them, RESTIC_BIN/RCLONE_BIN), and `--rclone <file>` names the
// rclone of the SFTP server.

/** The address in the line of the text window (texts.address in program/src/texts.ts), with the one-time key (F34). */
export const ADDRESS_LINE = /(http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]+)/;
const KEY_IN_TEXT = /\?k=[A-Za-z0-9_-]+/g;

/**
 * The one line of the program started with `--window` for the window of Windows (WINDOW_LINE_PREFIX and addressLines in
 * program/src/window-mode.ts): the address with the one-time key.
 */
export const WINDOW_LINE = /^UB-ADRESSE (http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]+)$/;
/** The switch of the window mode (WINDOW_SWITCH in program/src/window-mode.ts). */
export const WINDOW_SWITCH = '--window';

/** The address without its query, so without the one-time key: how a line of this test names it. */
export function withoutKey(address: string): string {
  const at = address.indexOf('?');
  return at < 0 ? address : address.slice(0, at);
}

/**
 * The files of the window inside `Wiederherstellen/` (layoutOf(...).window in package.ts): on Windows the .exe on top
 * and the three DLLs of WebView2 beside node.exe; the other systems have no window.
 */
export function windowFilesOn(platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [];
  return ['Wiederherstellen.exe', 'programm/Microsoft.Web.WebView2.Core.dll', 'programm/Microsoft.Web.WebView2.WinForms.dll', 'programm/WebView2Loader.dll'];
}

const VERTRAEGE = 'Vertr\u00e4ge';
const BERICHT = 'Bericht: 2026?.txt';
/** The list of changed names in a ZIP for Windows (CHANGED_NAMES_FILE in server/src/restore/windows-zip.ts). */
const CHANGED_NAMES = 'Ge\u00e4nderte Namen.txt';

/**
 * The test target smoke-target.ts makes in `<out>/ziel`: its password, its one state of the folder `Dokumente` (the tags
 * of a folder's backup in the app, the host), and the files in that folder with their content.
 */
export const SMOKE_TARGET = {
  secret: 'ub-smoke-1',
  itemId: 'smoke1',
  folder: 'Dokumente',
  tags: ['kind-folder', 'item-smoke1', 'name-smoke'],
  host: 'smoketest',
  files: { [`${VERTRAEGE}/Miete.txt`]: 'miete\n', 'Bilder/Foto.jpg': 'gross\n', 'Bilder/foto.jpg': 'klein\n', [BERICHT]: 'bericht\n' } as Record<string, string>,
} as const;

const TARGET_SECRET = SMOKE_TARGET.secret;
const ITEM_ID = SMOKE_TARGET.itemId;
const FOLDER_NAME = SMOKE_TARGET.folder;
const MIETE = `/${VERTRAEGE}/Miete.txt`;

const SFTP_USER = 'ub-smoke';
const SFTP_PASSWORD = 'ub-smoke-sftp';
const SFTP_LISTENING = /SFTP server listening on 127\.0\.0\.1:(\d+)/;

/** The program's session folders in the temp folder (SESSION_PREFIX in program/src/session-dir.ts). */
export const SESSION_PREFIX = 'ub-wiederherstellen-';

/** The program's cookie (programCookieName in program/src/guard.ts). */
export function cookieNameOf(port: number): string {
  return `ub_program_${port}`;
}

/** rclone's fixed port of a sign-in (RCLONE_AUTH_PORT in server/src/rclone/authorize.ts). */
export const SIGN_IN_PORT = 53682;
/** rclone's client id at Microsoft (RCLONE_ONEDRIVE_CLIENT_ID in server/src/rclone/authorize.ts). */
export const SIGN_IN_CLIENT_ID = 'b15665d9-eda6-4092-8539-0eec376afd59';
const MICROSOFT_PAGE = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?';

/**
 * Why `url` is not the page of a sign-in as the program must name it (Spec E2, E3): Microsoft's address, rclone's client
 * id, offline_access in the scope and no Sites.Read.All; null when it is. The reason never quotes the address (it
 * carries the state of the sign-in).
 */
export function loginUrlProblem(url: unknown): string | null {
  if (typeof url !== 'string') return 'keine Adresse';
  if (!url.startsWith(MICROSOFT_PAGE)) return `Anfang nicht ${MICROSOFT_PAGE}`;
  const params = new URLSearchParams(url.slice(MICROSOFT_PAGE.length).split('#')[0]);
  if (params.getAll('client_id').join(' ') !== SIGN_IN_CLIENT_ID) return `client_id nicht ${SIGN_IN_CLIENT_ID}`;
  const scope = params.getAll('scope').join(' ').split(' ');
  if (!scope.includes('offline_access')) return 'scope ohne offline_access';
  if (scope.includes('Sites.Read.All')) return 'scope mit Sites.Read.All';
  return null;
}

/** The program's route that starts a sign-in at Google (server.ts). */
export const GOOGLE_SIGN_IN_ROUTE = '/api/program/gdrive/signin';
/**
 * An invented client in the form Google hands them out (parseGoogleClient takes it): public, of nobody. Google's real
 * service does not know the client id and answers 401 invalid_client (probe P3), which the program answers 409
 * gdrive_client_not_found. It is no secret; the smoke test still checks that the text window never prints it.
 */
export const SMOKE_GOOGLE_CLIENT = {
  clientId: '123456789012-rauchtestrauchtestrauchtest00.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-Rauchtest00000000000000',
} as const;

/**
 * How the smoke test reads the program's answer to the start of a sign-in at Google with SMOKE_GOOGLE_CLIENT, and the line
 * it prints: 409 gdrive_client_not_found passes; Google not reachable from this machine (gdrive_unreachable,
 * timed_out) fails with a line of its own (the controller lets the run go once more); everything else fails with the
 * status and the code it saw, never the body.
 */
export function googleSignInOutcome(status: number, body: unknown): { pass: boolean; line: string } {
  const error = isObject(body) && isObject(body.error) ? body.error : null;
  const code = error === null ? null : String(error.code);
  if (status === 409 && code === 'gdrive_client_not_found') return { pass: true, line: 'SMOKE gdrive-signin ok' };
  if (code === 'gdrive_unreachable' || code === 'timed_out') return { pass: false, line: 'SMOKE gdrive-signin: Google nicht erreichbar' };
  const seen = error === null ? `${status}` : `${status} ${code}${error.field === undefined ? '' : ` (${String(error.field)})`}`;
  return { pass: false, line: `SMOKE gdrive-signin FEHLER erwartet 409 gdrive_client_not_found; gesehen ${seen}` };
}

// Times of this test only (the program's own limits stand in server/src/limits.ts).
const ADDRESS_WAIT_MS = 60_000;
const REQUEST_MS = 90_000;
const RESULT_WAIT_MS = 120_000;
const POLL_MS = 500;
const QUIT_WAIT_MS = 10_000;
const OUTPUT_WAIT_MS = 2000;
const KILL_WAIT_MS = 5000;
const SFTP_START_MS = 15_000;
/** How long the port of a sign-in may take to close after the DELETE (rclone has ended by its answer already). */
const PORT_CLOSE_WAIT_MS = 15_000;
/** One look at the port: Windows answers a connection to a closed port on 127.0.0.1 only after about 2 s of retries. */
const PORT_PROBE_MS = 5000;

/** The launch script, the Node and the rclone of the ZIP of a system, inside `Wiederherstellen/` (layoutOf in package.ts). */
export function packageLayout(platform: NodeJS.Platform): { launcher: string; node: string; rclone: string } {
  if (platform === 'win32') return { launcher: 'Wiederherstellen.cmd', node: 'programm/node.exe', rclone: 'programm/rclone.exe' };
  if (platform === 'darwin') return { launcher: 'Wiederherstellen.command', node: 'programm/node', rclone: 'programm/rclone' };
  return { launcher: 'wiederherstellen.sh', node: 'programm/node', rclone: 'programm/rclone' };
}

/**
 * The names in the ZIP of the whole folder (Spec E2), in the order of its central directory: on Windows the program's
 * own ZIP, each name one Windows takes, the twin numbered, and the list of changes last; elsewhere restic's ZIP with the
 * names of the state. Neither has an entry for the folder itself (restic writes none, Z1).
 */
export function zipNamesOn(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return [
      'Dokumente/Bericht_ 2026_.txt', 'Dokumente/Bilder/', 'Dokumente/Bilder/Foto.jpg', 'Dokumente/Bilder/foto (2).jpg',
      `Dokumente/${VERTRAEGE}/`, `Dokumente/${VERTRAEGE}/Miete.txt`, CHANGED_NAMES,
    ];
  }
  return [
    `Dokumente/${BERICHT}`, 'Dokumente/Bilder/', 'Dokumente/Bilder/Foto.jpg', 'Dokumente/Bilder/foto.jpg',
    `Dokumente/${VERTRAEGE}/`, `Dokumente/${VERTRAEGE}/Miete.txt`,
  ];
}

const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;
/** The fixed part of a central header and of the end record. */
const ZIP_CENTRAL_SIZE = 46;
const ZIP_END_SIZE = 22;

/**
 * The names of the entries of a ZIP in the order of its central directory (no ZIP64; the smoke ZIP is small), read as
 * UTF-8. Anything else, or a directory that does not end where the end record begins: Error.
 */
export function zipNames(zip: Buffer): string[] {
  let end = -1;
  for (let at = zip.length - ZIP_END_SIZE; at >= Math.max(0, zip.length - ZIP_END_SIZE - 0xffff); at--) {
    if (zip.readUInt32LE(at) === ZIP_END && at + ZIP_END_SIZE + zip.readUInt16LE(at + 20) === zip.length) {
      end = at;
      break;
    }
  }
  if (end === -1) throw new Error('zip: kein Ende des zentralen Verzeichnisses');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (at + ZIP_CENTRAL_SIZE > end || zip.readUInt32LE(at) !== ZIP_CENTRAL) throw new Error(`zip: Eintrag ${i} des Verzeichnisses fehlt`);
    const nameLength = zip.readUInt16LE(at + 28);
    const next = at + ZIP_CENTRAL_SIZE + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (next > end) throw new Error(`zip: Eintrag ${i} des Verzeichnisses zu lang`);
    names.push(zip.subarray(at + ZIP_CENTRAL_SIZE, at + ZIP_CENTRAL_SIZE + nameLength).toString('utf8'));
    at = next;
  }
  if (at !== end) throw new Error('zip: das Verzeichnis endet nicht am Ende');
  return names;
}

/** An SSH string: its length as four bytes, then the bytes. */
function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/**
 * The line ssh-keyscan writes for an Ed25519 host key of a server on 127.0.0.1 at `port` (not 22: `[127.0.0.1]:<port>`),
 * and its fingerprint as `ssh-keygen -lf` shows it.
 */
export function hostKeyLine(publicKey: crypto.KeyObject, port: number): { line: string; fingerprint: string } {
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new TypeError('smoke: the host key is no Ed25519 key');
  // The last 32 bytes of the SPKI form are the raw public key.
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const blob = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(raw)]);
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
  return { line: `[127.0.0.1]:${port} ssh-ed25519 ${blob.toString('base64')}`, fingerprint };
}

/** A failed check after which the rest of its part cannot run. */
class Stop extends Error {
  constructor() {
    super('smoke: stop');
    this.name = 'Stop';
  }
}

/** The lines of the test; every line goes through `redact`. */
class Report {
  readonly #secrets = new Set<string>();
  checks = 0;
  failures = 0;

  secret(value: string | null | undefined): void {
    if (value !== null && value !== undefined && value !== '') this.#secrets.add(value);
  }

  redact(text: string): string {
    let out = text.replace(KEY_IN_TEXT, '?k=***');
    for (const secret of this.#secrets) out = out.split(secret).join('***');
    return out;
  }

  line(text: string): void {
    process.stdout.write(`${this.redact(text)}\n`);
  }

  /** One line for the check `name`; false when it failed. */
  check(name: string, pass: boolean, expected: string, seen: () => string): boolean {
    this.checks++;
    if (pass) {
      this.line(`SMOKE ${name} ok`);
      return true;
    }
    this.failures++;
    this.line(`SMOKE ${name} FEHLER erwartet ${expected}; gesehen ${seen()}`);
    return false;
  }

  /** A check whose line is made elsewhere (googleSignInOutcome): counted as check does. */
  record(pass: boolean, text: string): void {
    this.checks++;
    if (!pass) this.failures++;
    this.line(text);
  }

  /** As check, but a failure stops the part it belongs to. */
  must(name: string, pass: boolean, expected: string, seen: () => string): void {
    if (!this.check(name, pass, expected, seen)) throw new Stop();
  }
}

/** The name, the code and the message of an error (redacted by the report when printed). */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return `kein Error-Objekt (${typeof err})`;
  const code = (err as NodeJS.ErrnoException).code;
  return `${err.name}${code === undefined ? '' : ` (${code})`}: ${err.message}`;
}

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Resolves true when `promise` settles within `ms`, else false. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Every line of `stream`, without its line break. */
function eachLine(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    rest += chunk;
    for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
      onLine(rest.slice(0, end).replace(/\r$/, ''));
      rest = rest.slice(end + 1);
    }
  });
  stream.on('end', () => {
    if (rest !== '') onLine(rest);
    rest = '';
  });
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The body as it came, and as UTF-8 text. */
  body: Buffer;
  text: string;
}

/** One request to the program's server, as its page sends it: the cookie, and on a changing request `x-ub-request: 1`. */
function send(port: number, method: 'GET' | 'POST' | 'DELETE', url: string, cookie: string | null, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {};
    if (cookie !== null) headers.cookie = cookie;
    let payload: Buffer | undefined;
    // As the page: a DELETE has the request header and no body.
    if (method === 'DELETE') headers['x-ub-request'] = '1';
    if (method === 'POST') {
      headers['x-ub-request'] = '1';
      payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
      if (body !== undefined) headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    const request = http.request({ host: '127.0.0.1', port, method, path: url, headers, signal: AbortSignal.timeout(REQUEST_MS) }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body, text: body.toString('utf8') });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(payload);
  });
}

function parse(answer: Answer): unknown {
  try {
    return JSON.parse(answer.text) as unknown;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The status and, for an error, its code: never the whole body. */
function statusOf(answer: Answer): string {
  const body = parse(answer);
  const error = isObject(body) && isObject(body.error) ? body.error : null;
  return error === null ? `${answer.status}` : `${answer.status} ${String(error.code)}${error.field === undefined ? '' : ` (${String(error.field)})`}`;
}

class Api {
  readonly port: number;
  readonly #cookie: string;

  constructor(port: number, cookie: string) {
    this.port = port;
    this.#cookie = cookie;
  }

  get(url: string): Promise<Answer> {
    return send(this.port, 'GET', url, this.#cookie);
  }

  post(url: string, body?: unknown): Promise<Answer> {
    return send(this.port, 'POST', url, this.#cookie, body);
  }

  delete(url: string): Promise<Answer> {
    return send(this.port, 'DELETE', url, this.#cookie);
  }
}

/** The program as it was started: its whole output, and whether and how it ended. */
interface Running {
  child: ChildProcess;
  output: string[];
  address: Promise<string>;
  /** The process ended. */
  exited: Promise<void>;
  /** Its output is read to the end (after `exited`, unless something it started still holds the pipe). */
  closed: Promise<void>;
  end: { code: number | null; signal: string | null } | null;
}

function startProgram(command: string, args: string[], cwd: string, report: Report, input: 'ignore' | 'pipe' = 'ignore'): Running {
  // Its own process group on macOS and Linux: an end by force takes restic and rclone with it. The window mode gets its
  // input as a pipe (its end is the request to end), as the window gives it; UV_THREADPOOL_SIZE as the launch scripts set it.
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, UB_PROGRAM_NO_BROWSER: '1', ...(input === 'pipe' ? { UV_THREADPOOL_SIZE: '16' } : {}) },
    stdio: [input, 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const running: Running = {
    child, output: [], address: Promise.resolve(''), exited: Promise.resolve(), end: null,
    closed: new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    }),
  };
  let found!: (address: string) => void;
  let gone!: (err: Error) => void;
  running.address = new Promise<string>((resolve, reject) => {
    found = resolve;
    gone = reject;
  });
  // Nobody may wait for it yet.
  running.address.catch(() => {});
  running.exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      running.end = { code, signal };
      gone(new Error(`Das Programm endete vor seiner Adresse (${code ?? signal})`));
      resolve();
    });
    child.once('error', (err) => {
      running.end = { code: null, signal: null };
      gone(err);
      resolve();
    });
  });
  const onLine = (line: string): void => {
    const match = ADDRESS_LINE.exec(line);
    if (match !== null) {
      report.secret(new URL(match[1]!).searchParams.get('k'));
      found(match[1]!);
    }
    running.output.push(line);
    report.line(`PROGRAMM | ${line}`);
  };
  eachLine(child.stdout!, onLine);
  eachLine(child.stderr!, onLine);
  return running;
}

/** A signal to the process group `pid` leads (macOS, Linux); one that is gone already is no error. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Gone already.
  }
}

/**
 * Ends the program: through "Beenden" when there is a cookie, else (or when that fails) by force, with all it started.
 * On macOS and Linux whatever is left of its process group goes in every case.
 */
async function endProgram(running: Running, api: Api | null): Promise<void> {
  const pid = running.child.pid;
  if (running.end === null && api !== null) {
    try {
      await api.post('/api/program/quit');
    } catch {
      // By force, below.
    }
    await within(running.exited, QUIT_WAIT_MS);
  }
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    if (running.end !== null) return;
    // cmd.exe runs node, and node restic and rclone: the whole tree.
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    if (running.end === null) {
      signalGroup(pid, 'SIGTERM');
      await within(running.exited, QUIT_WAIT_MS);
    }
    signalGroup(pid, 'SIGKILL');
  }
  await within(running.exited, KILL_WAIT_MS);
}

interface Sftp {
  port: number;
  stop(): Promise<void>;
}

/** `rclone serve sftp <root>` on 127.0.0.1 with a host key made here; its port from stderr. */
async function startSftp(rclone: string, root: string, keyFile: string, report: Report): Promise<Sftp> {
  const child = spawn(rclone, ['serve', 'sftp', root, '--addr', '127.0.0.1:0', '--user', SFTP_USER, '--pass', SFTP_PASSWORD, '--key', keyFile], {
    env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let ended = false;
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      ended = true;
      resolve();
    });
    child.once('error', () => {
      ended = true;
      resolve();
    });
  });
  const stop = async (): Promise<void> => {
    if (ended) return;
    child.kill('SIGTERM');
    if (await within(closed, KILL_WAIT_MS)) return;
    child.kill('SIGKILL');
    await within(closed, KILL_WAIT_MS);
  };
  const said: string[] = [];
  let port: number | null = null;
  // Read to its end, so that rclone never waits for a full pipe.
  eachLine(child.stderr!, (line) => {
    if (said.length < 50) said.push(line);
    const match = SFTP_LISTENING.exec(line);
    if (match !== null && port === null) port = Number(match[1]);
  });
  const deadline = Date.now() + SFTP_START_MS;
  while (port === null && !ended && Date.now() < deadline) await pause(100);
  if (port === null) {
    await stop();
    for (const line of said) report.line(`RCLONE | ${line}`);
    throw new Error('rclone serve sftp nannte keinen Port');
  }
  return { port, stop };
}

/**
 * Every entry below `root`, sorted: folders with their time, files with size, time and SHA-256. The times show a file
 * that was made and removed again (a lock), the checksums any change of content.
 */
function treeOf(root: string): string[] {
  return [`./ ${fs.lstatSync(root).mtimeMs}`, ...[...entriesOf(root)].map(([at, what]) => `${at} ${what}`)];
}

/**
 * Every entry below `root` (not `root` itself): a folder as `<path>/` with its time, a file with size, time and
 * SHA-256, anything else with its time.
 */
function entriesOf(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  const walk = (dir: string, rel: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const at = `${rel}${name}`;
      const stats = fs.lstatSync(full);
      if (stats.isDirectory()) {
        entries.set(`${at}/`, `${stats.mtimeMs}`);
        walk(full, `${at}/`);
      } else if (stats.isFile()) {
        entries.set(at, `${stats.size} ${stats.mtimeMs} ${sha256(fs.readFileSync(full))}`);
      } else {
        entries.set(at, `? ${stats.mtimeMs}`);
      }
    }
  };
  walk(root, '');
  return entries;
}

/** The files below `root` with their content: the path with `/` and in NFC. */
function filesIn(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const at = `${rel}${name.normalize('NFC')}`;
      const stats = fs.lstatSync(full);
      if (stats.isDirectory()) walk(full, `${at}/`);
      else files[at] = stats.isFile() ? fs.readFileSync(full, 'utf8') : '(keine Datei)';
    }
  };
  walk(root, '');
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function sessionFolders(): string[] {
  try {
    return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(SESSION_PREFIX));
  } catch {
    return [];
  }
}

/** Data of a step as one text with its keys in order: two steps with the same data compare equal. */
function dataKey(data: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(data).sort(([a], [b]) => (a < b ? -1 : 1))));
}

interface Step {
  level: string;
  code: string;
  data: Record<string, unknown>;
}

interface Restored {
  result: string | null;
  steps: Step[];
  destination: string | null;
  /** Why there is no result: the answer to the request, or the wait. */
  problem: string | null;
}

/** Zurückholen `paths` of the state into a new folder in `parent`, and the run once it has a result (at most RESULT_WAIT_MS). */
async function restore(api: Api, base: string, stateId: string, paths: string[], parent: string): Promise<Restored> {
  const started = await api.post(`${base}/states/${stateId}/restore`, { paths, to: { kind: 'folder', path: parent } });
  const runId = (parse(started) as { runId?: unknown } | null)?.runId;
  if (started.status !== 202 || typeof runId !== 'string') {
    return { result: null, steps: [], destination: null, problem: `Antwort ${statusOf(started)} statt 202` };
  }
  const deadline = Date.now() + RESULT_WAIT_MS;
  for (;;) {
    const answer = await api.get(`/api/runs/${encodeURIComponent(runId)}`);
    const run = parse(answer);
    if (answer.status !== 200 || !isObject(run)) return { result: null, steps: [], destination: null, problem: `Lauf ${statusOf(answer)}` };
    const steps = (Array.isArray(run.steps) ? run.steps : []).filter(isObject).map((step) => ({
      level: String(step.level), code: String(step.code), data: isObject(step.data) ? step.data : {},
    }));
    if (typeof run.result === 'string') {
      const done = steps.filter((step) => step.code === 'restore_done');
      const destination = done.length === 1 && typeof done[0]!.data.destination === 'string' ? done[0]!.data.destination : null;
      return { result: run.result, steps, destination, problem: null };
    }
    if (Date.now() > deadline) return { result: null, steps, destination: null, problem: `nach ${RESULT_WAIT_MS / 1000} s kein Ergebnis` };
    await pause(POLL_MS);
  }
}

/** The steps by their codes, and the reason or why where a step names one: nothing more of a step. */
function stepsText(steps: Step[]): string {
  return steps.map((step) => {
    const why = step.data.why ?? step.data.reason;
    return why === undefined ? step.code : `${step.code}(${String(why)})`;
  }).join(', ') || 'keine';
}

/** Up to five paths, and how many there are. */
function some(paths: string[]): string {
  return paths.length === 0 ? 'keine' : `${paths.length}: ${paths.slice(0, 5).join(' | ')}`;
}

/**
 * Zurückholen `paths` into a new folder in `parent`, and one check of it: the result, the steps restore_path_skipped
 * exactly as `skips`, one new folder in `parent` that was not there before, in it exactly `files`, and around it
 * nothing new and nothing changed: everything else in `parent` (the folders of the earlier restores too) is, entry by
 * entry, with time, size and SHA-256, what it was before the restore. Adds the new folder to `used`.
 */
async function restoreInto(
  report: Report, name: string, api: Api, base: string, stateId: string, paths: string[], parent: string, used: Set<string>,
  expected: { result: string; skips: Record<string, unknown>[]; files: Record<string, string> },
): Promise<void> {
  const before = entriesOf(parent);
  const restored = await restore(api, base, stateId, paths, parent);
  let after: Map<string, string> | null = null;
  try {
    after = entriesOf(parent);
  } catch {
    after = null;
  }
  const skips = `[${restored.steps.filter((step) => step.code === 'restore_path_skipped').map((step) => dataKey(step.data)).sort().join(', ')}]`;
  const wanted = `[${expected.skips.map(dataKey).sort().join(', ')}]`;
  let files: Record<string, string> | null = null;
  let inParent = false;
  if (restored.destination !== null) {
    try {
      inParent = fs.realpathSync.native(path.dirname(restored.destination)) === fs.realpathSync.native(parent);
      files = filesIn(restored.destination);
    } catch {
      files = null;
    }
  }
  // The new folder as an entry of `parent`; whatever else is new or changed there was written outside it.
  const own = restored.destination !== null && inParent ? `${path.basename(restored.destination)}/` : null;
  const reused = own !== null && before.has(own);
  const changed = [...before.keys()].filter((at) => after?.get(at) !== before.get(at));
  const stray = after === null ? [] : [...after.keys()].filter((at) => !before.has(at) && (own === null || !at.startsWith(own)));
  if (restored.destination !== null) used.add(restored.destination);
  const pass = restored.problem === null && restored.result === expected.result && skips === wanted
    && own !== null && !reused && JSON.stringify(files) === JSON.stringify(expected.files)
    && after !== null && changed.length === 0 && stray.length === 0;
  report.check(
    name, pass,
    `Ergebnis ${expected.result}, ausgelassen ${wanted}, ein neuer Ordner in ${parent} mit ${JSON.stringify(expected.files)}, daneben nichts neu oder geaendert`,
    () => `${restored.problem ?? `Ergebnis ${restored.result}, Schritte ${stepsText(restored.steps)}, ausgelassen ${skips}, `
      + `Ordner ${restored.destination ?? 'keiner'}${inParent ? '' : ' (nicht im gewaehlten Ordner)'}${reused ? ' (gab es schon)' : ''}`
      + ` mit ${JSON.stringify(files)}`}; daneben ${after === null ? 'nicht lesbar' : `neu ${some(stray)}, geaendert oder weg ${some(changed)}`}`,
  );
}

/** What restoring everything leaves out and brings back on this system (task 6a: case-names.ts, F15). */
function wholeFolderOn(platform: NodeJS.Platform): { result: string; skips: Record<string, unknown>[]; files: Record<string, string> } {
  // In the order filesIn gives them.
  const files = Object.fromEntries(Object.entries(SMOKE_TARGET.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  // Of two names that differ in case only, the later by its bytes falls out: foto.jpg after Foto.jpg.
  const caseTwin = { path: '/Bilder/foto.jpg', why: 'case' };
  if (platform === 'linux') return { result: 'ok', skips: [], files };
  delete files['Bilder/foto.jpg'];
  if (platform === 'darwin') return { result: 'warning', skips: [caseTwin], files };
  delete files[BERICHT];
  return { result: 'warning', skips: [{ path: `/${BERICHT}`, why: 'name', type: 'file' }, caseTwin], files };
}

interface Options {
  /** The folder `Wiederherstellen` of an unpacked ZIP; null with `program`. */
  packageDir: string | null;
  program: string | null;
  rclone: string;
  target: string;
}

function optionsOf(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: { package: { type: 'string' }, program: { type: 'string' }, rclone: { type: 'string' }, target: { type: 'string' } },
    strict: true,
  });
  const usage = 'Aufruf: node smoke.ts --package <Wiederherstellen> --target <smoke-target> (oder --program <datei> --rclone <rclone> statt --package)';
  if (values.target === undefined || (values.package === undefined) === (values.program === undefined)) throw new Error(usage);
  if (values.package !== undefined) {
    const packageDir = path.resolve(values.package);
    return { packageDir, program: null, rclone: path.join(packageDir, packageLayout(process.platform).rclone), target: path.resolve(values.target) };
  }
  if (values.rclone === undefined) throw new Error(usage);
  return { packageDir: null, program: path.resolve(values.program!), rclone: path.resolve(values.rclone), target: path.resolve(values.target) };
}

/**
 * The whole folder as a ZIP (Spec E2), one check: on Windows `zip-windows`, the names of zipNamesOn, the ZIP written to
 * `<scratch>/zip-windows.zip` and unpacked by the tar.exe of Windows into a new folder there, each file with its content;
 * elsewhere `zip-as-is`, the names of restic's ZIP.
 */
async function zipCheck(report: Report, api: Api, base: string, stateId: string, scratch: string): Promise<void> {
  const windows = process.platform === 'win32';
  const name = windows ? 'zip-windows' : 'zip-as-is';
  const wanted = zipNamesOn(process.platform);
  const answer = await api.get(`${base}/states/${stateId}/download?path=${encodeURIComponent('/')}`);
  let names: string[] | null = null;
  let unreadable = 'kein ZIP';
  try {
    names = zipNames(answer.body);
  } catch (err) {
    unreadable = describe(err);
  }
  const head = `${answer.status} ${String(answer.headers['content-type'])}`;
  const listed = answer.status === 200 && answer.headers['content-type'] === 'application/zip' && JSON.stringify(names) === JSON.stringify(wanted);
  if (!windows || !listed) {
    report.check(name, listed, `200 application/zip mit ${JSON.stringify(wanted)}`,
      () => `${head}, ${names === null ? unreadable : JSON.stringify(names)}`);
    return;
  }
  // Unpacked by the tool of Windows that every PC has.
  const file = path.join(scratch, 'zip-windows.zip');
  fs.writeFileSync(file, answer.body);
  const into = fs.mkdtempSync(path.join(scratch, 'zip-windows-'));
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const unpacked = spawnSync(tar, ['-xf', file, '-C', into], { encoding: 'utf8', windowsHide: true, timeout: REQUEST_MS });
  let files: Record<string, string> | null = null;
  try {
    files = filesIn(into);
  } catch {
    files = null;
  }
  const { [CHANGED_NAMES]: list, ...rest } = files ?? {};
  const wantedFiles = {
    'Dokumente/Bericht_ 2026_.txt': 'bericht\n', 'Dokumente/Bilder/Foto.jpg': 'gross\n',
    'Dokumente/Bilder/foto (2).jpg': 'klein\n', [`Dokumente/${VERTRAEGE}/Miete.txt`]: 'miete\n',
  };
  const whole = unpacked.status === 0 && files !== null && JSON.stringify(rest) === JSON.stringify(wantedFiles)
    && typeof list === 'string' && list.startsWith('\ufeffGe\u00e4nderte Namen');
  const stderr = typeof unpacked.stderr === 'string' && unpacked.stderr.trim() !== '' ? ` (${unpacked.stderr.trim().slice(0, 300)})` : '';
  report.check(name, whole, `tar -xf ohne Fehler, darin ${JSON.stringify(wantedFiles)} und ${CHANGED_NAMES}`,
    () => `tar endete mit ${unpacked.error === undefined ? String(unpacked.status ?? unpacked.signal) : describe(unpacked.error)}${stderr}, `
      + `darin ${files === null ? 'nicht lesbar' : `${JSON.stringify(rest)}${list === undefined ? ` ohne ${CHANGED_NAMES}` : ''}`}`);
}

/** Opens the folder of the test target, reads it, restores from it and downloads it as a ZIP. */
async function folderPart(report: Report, api: Api, repo: string, parent: string, used: Set<string>, scratch: string): Promise<void> {
  const opened = await api.post('/api/program/open', { kind: 'folder', name: null, path: repo, secret: TARGET_SECRET, repoId: null });
  const target = parse(opened) as { targetId?: unknown; kind?: unknown } | null;
  report.must('ordner-oeffnen', opened.status === 200 && typeof target?.targetId === 'string' && target.kind === 'local',
    '200 mit einem Ziel der Art local', () => `${statusOf(opened)}${target?.kind === undefined ? '' : ` ${String(target.kind)}`}`);

  const folders = await api.get('/api/restore/folders');
  const list = parse(folders);
  const one = Array.isArray(list) && list.length === 1 && isObject(list[0]) ? list[0] : null;
  report.must('ordner-liste', folders.status === 200 && one?.name === FOLDER_NAME && one.itemId === ITEM_ID,
    `genau ein Ordner ${FOLDER_NAME} (${ITEM_ID})`,
    () => `${statusOf(folders)}, ${Array.isArray(list) ? list.map((f) => (isObject(f) ? `${String(f.name)} (${String(f.itemId)})` : '?')).join(', ') : 'keine Liste'}`);

  const base = `/api/restore/targets/${String(target!.targetId)}/folders/${ITEM_ID}`;
  const stateId = await oneState(report, 'staende', api, base);

  const entries = await api.get(`${base}/states/${stateId}/entries?path=${encodeURIComponent('/')}`);
  const shown = parse(entries) as { entries?: unknown } | null;
  const names = Array.isArray(shown?.entries) ? shown.entries.filter(isObject).map((entry) => String(entry.name).normalize('NFC')).sort() : null;
  const wantedNames = [BERICHT, 'Bilder', VERTRAEGE].sort();
  report.check('eintraege', entries.status === 200 && JSON.stringify(names) === JSON.stringify(wantedNames),
    JSON.stringify(wantedNames), () => `${statusOf(entries)} ${JSON.stringify(names)}`);

  await restoreInto(report, 'eine-datei', api, base, stateId, [MIETE], parent, used,
    { result: 'ok', skips: [], files: { [`${VERTRAEGE}/Miete.txt`]: 'miete\n' } });
  await restoreInto(report, 'alles', api, base, stateId, [], parent, used, wholeFolderOn(process.platform));
  await zipCheck(report, api, base, stateId, scratch);
}

/** The one state of the folder at `base`. */
async function oneState(report: Report, name: string, api: Api, base: string): Promise<string> {
  const answer = await api.get(`${base}/states`);
  const states = (parse(answer) as { states?: unknown } | null)?.states;
  const id = Array.isArray(states) && states.length === 1 && isObject(states[0]) ? states[0].id : null;
  report.must(name, answer.status === 200 && typeof id === 'string', 'genau ein Stand',
    () => `${statusOf(answer)}, ${Array.isArray(states) ? states.length : 'keine'} Staende`);
  return id as string;
}

/**
 * The names in the program's session folders (`sessions`, names in the temp folder): one folder per open target, with
 * its password file and, over SFTP, rclone.conf and known_hosts. Only names are read, never a file.
 */
function sessionContents(sessions: ReadonlySet<string>): string {
  return [...sessions].sort().map((name) => {
    try {
      return `${name}: ${fs.readdirSync(path.join(os.tmpdir(), name)).sort().join(', ')}`;
    } catch {
      return `${name}: nicht lesbar`;
    }
  }).join('; ') || 'keiner';
}

/**
 * Opens the test target over SFTP with a wrong host key (refused), with the right one, and without one, and restores
 * one file from it. `sessions`: the program's session folders.
 */
async function sftpPart(
  report: Report, api: Api, options: Options, work: string, parent: string, used: Set<string>, servers: Sftp[], sessions: ReadonlySet<string>,
): Promise<void> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const keyFile = path.join(work, 'host-key.pem');
  fs.writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  let sftp: Sftp;
  try {
    sftp = await startSftp(options.rclone, options.target, keyFile, report);
  } catch (err) {
    report.must('sftp-server', false, 'rclone serve sftp mit einem Port', () => describe(err));
    return;
  }
  servers.push(sftp);
  report.check('sftp-server', true, '', () => '');
  const hostKey = hostKeyLine(publicKey, sftp.port);
  const request = {
    kind: 'sftp', name: null, host: '127.0.0.1', port: sftp.port, user: SFTP_USER, path: 'ziel', password: SFTP_PASSWORD,
    secret: TARGET_SECRET, knownHosts: [hostKey.line], repoId: null,
  };

  // A host key that the server does not have: the program refuses, and nothing is opened. What was open stays open,
  // and no folder of a target stays in the session folder.
  const strange = hostKeyLine(crypto.generateKeyPairSync('ed25519').publicKey, sftp.port);
  const openBefore = (parse(await api.get('/api/program/state')) as { open?: unknown } | null)?.open;
  const filesBefore = sessionContents(sessions);
  const refused = await api.post('/api/program/open', { ...request, knownHosts: [strange.line] });
  const openAfter = (parse(await api.get('/api/program/state')) as { open?: unknown } | null)?.open;
  const filesAfter = sessionContents(sessions);
  report.check('sftp-falscher-schluessel',
    statusOf(refused) === '409 target_host_key_changed' && JSON.stringify(openAfter) === JSON.stringify(openBefore) && filesAfter === filesBefore,
    `409 target_host_key_changed, geoeffnet bleibt ${JSON.stringify(openBefore)}, im Sitzungsordner ${filesBefore}`,
    () => `${statusOf(refused)}, geoeffnet ${JSON.stringify(openAfter)}, im Sitzungsordner ${filesAfter}`);

  const opened = await api.post('/api/program/open', request);
  const target = parse(opened) as { targetId?: unknown; kind?: unknown; firstHostKeys?: unknown } | null;
  report.must('sftp-oeffnen', opened.status === 200 && typeof target?.targetId === 'string' && target.kind === 'sftp' && target.firstHostKeys === null,
    '200 mit einem Ziel der Art sftp, ohne neue Fingerabdruecke',
    () => `${statusOf(opened)}${target?.kind === undefined ? '' : ` ${String(target.kind)}, firstHostKeys ${JSON.stringify(target.firstHostKeys)}`}`);
  const base = `/api/restore/targets/${String(target!.targetId)}/folders/${ITEM_ID}`;
  const stateId = await oneState(report, 'sftp-staende', api, base);
  await restoreInto(report, 'sftp-datei', api, base, stateId, [MIETE], parent, used,
    { result: 'ok', skips: [], files: { [`${VERTRAEGE}/Miete.txt`]: 'miete\n' } });

  // Without the key from the emergency file, the program reads it with ssh-keyscan and shows its fingerprint.
  const again = await api.post('/api/program/open', { ...request, knownHosts: null });
  const scanned = (parse(again) as { firstHostKeys?: unknown } | null)?.firstHostKeys;
  report.check('sftp-fingerabdruck', again.status === 200 && Array.isArray(scanned) && scanned.includes(hostKey.fingerprint),
    `200 mit ${hostKey.fingerprint} in firstHostKeys`, () => `${statusOf(again)} ${JSON.stringify(scanned)}`);
}

/** 'zu' once a connection to 127.0.0.1:`port` is refused, 'offen' while one is taken, else the error's code. */
function portState(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve('keine Antwort');
    }, PORT_PROBE_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve('offen');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(err.code === 'ECONNREFUSED' ? 'zu' : (err.code ?? 'Fehler'));
    });
  });
}

/** The state of the port once it is 'zu', or the last one seen after PORT_CLOSE_WAIT_MS. */
async function portClosed(port: number): Promise<string> {
  const deadline = Date.now() + PORT_CLOSE_WAIT_MS;
  for (;;) {
    const state = await portState(port);
    if (state === 'zu' || Date.now() > deadline) return state;
    await pause(200);
  }
}

/**
 * The start of a sign-in at Microsoft (Spec E16), without network and without an account: the program starts
 * `rclone authorize` and names Microsoft's page with rclone's client id, offline_access and no Sites.Read.All; the
 * DELETE ends rclone (204), and the port 53682 is closed again. A sign-in it started is given up in every case.
 */
async function signInPart(report: Report, api: Api): Promise<void> {
  const base = '/api/program/onedrive/signin';
  const expected = '200 mit der Anmeldeseite von Microsoft, DELETE 204, danach 127.0.0.1:53682 zu';
  const started = await api.post(base, {});
  const body = parse(started) as { signInId?: unknown; loginUrl?: unknown } | null;
  const id = typeof body?.signInId === 'string' && /^[0-9a-f]{16}$/.test(body.signInId) ? body.signInId : null;
  const problem = started.status !== 200 || id === null ? `Start ${statusOf(started)}` : loginUrlProblem(body?.loginUrl);
  let dropped = 'kein DELETE';
  let port = 'nicht geprueft';
  if (id !== null) {
    const answer = await api.delete(`${base}/${id}`);
    dropped = `DELETE ${statusOf(answer)}`;
    port = await portClosed(SIGN_IN_PORT);
  }
  report.check('onedrive-signin', problem === null && dropped === 'DELETE 204' && port === 'zu', expected,
    () => `${problem ?? 'Anmeldeseite ok'}, ${dropped}, Port ${SIGN_IN_PORT} ${port}`);
}

/**
 * The start of a sign-in at Google (Spec G17) with SMOKE_GOOGLE_CLIENT: one POST of the program to Google's real
 * device-code address, which refuses the invented client. Should Google ever start a sign-in with it, the sign-in is
 * given up at once.
 */
async function googleSignInPart(report: Report, api: Api): Promise<void> {
  const started = await api.post(GOOGLE_SIGN_IN_ROUTE, SMOKE_GOOGLE_CLIENT);
  const body = parse(started);
  const outcome = googleSignInOutcome(started.status, body);
  report.record(outcome.pass, outcome.line);
  const id = isObject(body) && typeof body.signInId === 'string' && /^[0-9a-f]{16}$/.test(body.signInId) ? body.signInId : null;
  if (id !== null) await api.delete(`${GOOGLE_SIGN_IN_ROUTE}/${id}`);
}

/** Starts the program as the owner does: the launch script of the package, or the file of `--program` with this Node. */
function launch(options: Options, report: Report): Running {
  if (options.packageDir !== null) {
    const { launcher } = packageLayout(process.platform);
    // `.\` before the name: with NoDefaultCurrentDirectoryInExePath set, cmd would not look in the current folder.
    return process.platform === 'win32'
      ? startProgram(process.env.ComSpec ?? 'cmd.exe', ['/c', `.\\${launcher}`], options.packageDir, report)
      : startProgram('sh', [launcher], options.packageDir, report);
  }
  return startProgram(process.execPath, [options.program!], path.dirname(options.program!), report);
}

/** Trades the one-time key of `address` for the cookie; the API with it, or null and the answer's status. */
async function connect(address: string, report: Report): Promise<{ api: Api | null; status: number; cookieName: string; cookie: string | null }> {
  const url = new URL(address);
  const port = Number(url.port);
  const traded = await send(port, 'GET', `${url.pathname}${url.search}`, null);
  const cookieName = cookieNameOf(port);
  const cookie = (traded.headers['set-cookie'] ?? []).map((line) => line.split(';')[0]!).find((pair) => pair.startsWith(`${cookieName}=`));
  report.secret(cookie?.slice(cookieName.length + 1));
  const api = traded.status === 303 && cookie !== undefined ? new Api(port, cookie) : null;
  return { api, status: traded.status, cookieName, cookie: cookie ?? null };
}

/**
 * macOS and Linux (a shutdown of the system sends SIGTERM): the program started once more, a target opened (its
 * password file lies in the session folder), then SIGTERM to the program. It ends within QUIT_WAIT_MS with code 0, and
 * no session folder is left (main.ts, end()). Windows ends a program at a shutdown without a signal; it keeps the
 * other checks.
 */
async function sigtermPart(report: Report, options: Options, repo: string): Promise<void> {
  const expected = `nach SIGTERM bei geoeffnetem Ziel Ende binnen ${QUIT_WAIT_MS / 1000} s mit Code 0, kein Ordner ${SESSION_PREFIX}* mehr`;
  const sessionsBefore = new Set(sessionFolders());
  const running = launch(options, report);
  let api: Api | null = null;
  try {
    let address: string | null = null;
    let why = `nach ${ADDRESS_WAIT_MS / 1000} s keine Adresszeile`;
    await within(running.address.then((found) => {
      address = found;
    }, (err: unknown) => {
      why = describe(err);
    }), ADDRESS_WAIT_MS);
    if (address === null) {
      report.check('sigterm', false, expected, () => why);
      return;
    }
    const connected = await connect(address, report);
    api = connected.api;
    if (api === null) {
      report.check('sigterm', false, expected, () => `Schluessel ${connected.status}, ${connected.cookie === null ? 'kein' : 'ein'} Cookie`);
      return;
    }
    const opened = await api.post('/api/program/open', { kind: 'folder', name: null, path: repo, secret: TARGET_SECRET, repoId: null });
    const mine = sessionFolders().filter((name) => !sessionsBefore.has(name));
    const held = sessionContents(new Set(mine));
    // One session folder, and in it the file `pid` and the folder of the opened target.
    const holding = mine.length === 1 && fs.readdirSync(path.join(os.tmpdir(), mine[0]!)).length >= 2;
    if (opened.status !== 200 || !holding) {
      report.check('sigterm', false, expected, () => `Oeffnen ${statusOf(opened)}, im Temp-Ordner ${held}`);
      return;
    }
    running.child.kill('SIGTERM');
    const ended = await within(running.exited, QUIT_WAIT_MS);
    const end = running.end;
    const left = sessionFolders().filter((name) => !sessionsBefore.has(name));
    report.check('sigterm', ended && end?.code === 0 && left.length === 0, expected,
      () => `${end === null ? 'laeuft noch' : `Ende mit ${end.code ?? end.signal}`}, danach ${left.length === 0 ? 'kein Ordner' : left.join(', ')}`);
  } catch (err) {
    report.check('sigterm', false, expected, () => describe(err));
  } finally {
    await endProgram(running, api);
    await within(running.closed, OUTPUT_WAIT_MS);
  }
}

/**
 * The window mode (B7), as the window of Windows starts the program: Node of the package with program.mjs and `--window`,
 * the input a pipe. It prints its address only in the line `UB-ADRESSE`; this test names it without its key, trades
 * the key for the cookie, loads the page, then closes the input: the program ends within QUIT_WAIT_MS with code 0 and
 * leaves no session folder. No other line of its output carries the key (the lines for a person are not printed, N9).
 */
async function windowPart(report: Report, options: Options): Promise<void> {
  const expected = `${WINDOW_SWITCH}: eine Zeile UB-ADRESSE, Seite 200, nach dem Schliessen der Eingabe Ende binnen ${QUIT_WAIT_MS / 1000} s `
    + `mit Code 0, kein Ordner ${SESSION_PREFIX}* mehr, der Schluessel in keiner anderen Zeile`;
  const sessionsBefore = new Set(sessionFolders());
  const node = options.packageDir === null ? process.execPath : path.join(options.packageDir, packageLayout(process.platform).node);
  const program = options.program ?? path.join(path.dirname(node), 'program.mjs');
  const running = startProgram(node, [program, WINDOW_SWITCH], path.dirname(program), report, 'pipe');
  let api: Api | null = null;
  try {
    // The address of this mode stands only in the line UB-ADRESSE (ADDRESS_LINE would find it there, too).
    const deadline = Date.now() + ADDRESS_WAIT_MS;
    let line: string | undefined;
    while (running.end === null && Date.now() < deadline) {
      line = running.output.find((seen) => WINDOW_LINE.test(seen));
      if (line !== undefined) break;
      await pause(100);
    }
    line ??= running.output.find((seen) => WINDOW_LINE.test(seen));
    if (line === undefined) {
      report.check('fenster', false, expected, () => (running.end === null ? `nach ${ADDRESS_WAIT_MS / 1000} s keine Zeile UB-ADRESSE` : `Ende mit ${running.end.code ?? running.end.signal} ohne Zeile UB-ADRESSE`));
      return;
    }
    const address = WINDOW_LINE.exec(line)![1]!;
    const key = new URL(address).searchParams.get('k')!;
    report.secret(key);
    report.line(`SMOKE fenster adresse ${withoutKey(address)}`);
    const connected = await connect(address, report);
    api = connected.api;
    const page = api === null ? null : await api.get('/');
    // Closing the input is the request to end.
    running.child.stdin!.end();
    const ended = await within(running.exited, QUIT_WAIT_MS);
    const end = running.end as { code: number | null; signal: string | null } | null;
    await within(running.closed, OUTPUT_WAIT_MS);
    const left = sessionFolders().filter((name) => !sessionsBefore.has(name));
    const withKey = running.output.filter((seen) => seen.includes(key)).length;
    report.check('fenster',
      api !== null && page?.status === 200 && ended && end?.code === 0 && left.length === 0 && withKey === 1,
      expected,
      () => `Schluessel ${connected.status}, Seite ${page === null ? 'nicht geladen' : page.status}, `
        + `${end === null ? 'laeuft noch' : `Ende mit ${end.code ?? end.signal}`}, danach ${left.length === 0 ? 'kein Ordner' : left.join(', ')}, `
        + `${withKey} Zeilen mit dem Schluessel`);
  } catch (err) {
    report.check('fenster', false, expected, () => describe(err));
  } finally {
    await endProgram(running, api);
    await within(running.closed, OUTPUT_WAIT_MS);
  }
}

async function main(): Promise<number> {
  const options = optionsOf(process.argv.slice(2));
  const report = new Report();
  report.secret(TARGET_SECRET);
  report.secret(SFTP_PASSWORD);
  const repo = path.join(options.target, 'ziel');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-smoke-'));
  // On a runner the new folders go to RUNNER_TEMP, a path with a space and an umlaut on the way; elsewhere into `work`.
  // The ZIP of the folder and what tar.exe unpacks from it lie beside them, never in `parent`.
  const runnerTemp = process.env.RUNNER_TEMP;
  const scratch = runnerTemp !== undefined && runnerTemp !== '' ? path.resolve(runnerTemp) : work;
  const parent = path.join(scratch, 'zur\u00fcck \u00e4');
  const used = new Set<string>();
  const servers: Sftp[] = [];
  let running: Running | null = null;
  let api: Api | null = null;
  try {
    if (options.packageDir !== null) {
      const own = path.join(options.packageDir, packageLayout(process.platform).node);
      const same = fs.existsSync(own) && fs.realpathSync.native(own) === fs.realpathSync.native(process.execPath);
      report.check('node-des-pakets', same, own, () => process.execPath);
      // Windows: the window and the DLLs it loads lie where it looks for them.
      const windowFiles = windowFilesOn(process.platform);
      if (windowFiles.length > 0) {
        const missing = windowFiles.filter((file) => !fs.existsSync(path.join(options.packageDir!, file)));
        report.check('fenster-dateien', missing.length === 0, windowFiles.join(', '), () => `es fehlen ${missing.join(', ')}`);
      }
    }
    const before = treeOf(options.target);
    report.must('testziel', before.some((line) => line.startsWith('ziel/config ')), `${repo} mit einer Datei config`,
      () => `${before.length} Eintraege ohne ziel/config`);
    fs.mkdirSync(parent, { recursive: true });
    const sessionsBefore = new Set(sessionFolders());
    const seen = new Set<string>();

    running = launch(options, report);
    const start: { address: string | null; why: string } = { address: null, why: `nach ${ADDRESS_WAIT_MS / 1000} s keine` };
    running.address.then((found) => {
      start.address = found;
    }, (err: unknown) => {
      start.why = describe(err);
    });
    await within(running.address, ADDRESS_WAIT_MS);
    report.must('start', start.address !== null, 'die Adresszeile im Textfenster', () => start.why);
    // The program makes its session folder before it says its address (main.ts).
    for (const name of sessionFolders()) if (!sessionsBefore.has(name)) seen.add(name);

    const traded = await connect(start.address!, report);
    const { cookieName, cookie } = traded;
    report.must('schluessel', traded.api !== null, `303 mit dem Cookie ${cookieName}`,
      () => `${traded.status}, ${cookie === null ? 'kein' : 'ein'} Cookie ${cookieName}`);
    api = traded.api!;

    for (const part of [
      () => folderPart(report, api!, repo, parent, used, scratch),
      () => sftpPart(report, api!, options, work, parent, used, servers, seen),
      () => signInPart(report, api!),
      () => googleSignInPart(report, api!),
    ]) {
      try {
        await part();
      } catch (err) {
        if (!(err instanceof Stop)) report.check('ablauf', false, 'kein unerwarteter Fehler', () => describe(err));
      }
    }

    // In the chosen folder lie the new folders of the three restores and nothing else.
    const inParent = fs.readdirSync(parent).map((name) => name.normalize('NFC')).sort();
    const restored = [...used].map((folder) => path.basename(folder).normalize('NFC')).sort();
    report.check('elternordner', used.size === 3 && JSON.stringify(inParent) === JSON.stringify(restored),
      `in ${parent} genau die 3 neuen Ordner der Zurueckholen`, () => `${used.size} neue Ordner, im Ordner ${JSON.stringify(inParent)}`);

    const quit = await api.post('/api/program/quit');
    const ended = quit.status === 204 && (await within(running.exited, QUIT_WAIT_MS));
    const end = running.end;
    report.check('beenden', ended && end?.code === 0, `204, dann Ende binnen ${QUIT_WAIT_MS / 1000} s mit Code 0`,
      () => `${statusOf(quit)}, ${end === null ? 'laeuft noch' : `Ende mit ${end.code ?? end.signal}`}`);

    // After the program and the SFTP server have ended: whatever they did, also while ending, is in the target now.
    for (const server of servers) await server.stop();
    const after = treeOf(options.target);
    const changed = [...after.filter((line) => !before.includes(line)), ...before.filter((line) => !after.includes(line))];
    report.check('ziel-unveraendert', running.end !== null && changed.length === 0,
      `nach dem Ende des Programms dieselben ${before.length} Eintraege mit Pruefsumme und Zeit`,
      () => `${running!.end === null ? 'das Programm laeuft noch, ' : ''}${changed.length} geaenderte Zeilen, zuerst ${changed.slice(0, 3).join(' | ')}`);

    await within(running.closed, OUTPUT_WAIT_MS);
    const window = running.output.join('\n');
    const leaked = [['das Passwort des Ziels', TARGET_SECRET], ['das Passwort des SFTP-Servers', SFTP_PASSWORD], ['das Cookie', cookie!.slice(cookieName.length + 1)],
      ['der Clientschluessel des Rauchtests', SMOKE_GOOGLE_CLIENT.clientSecret]]
      .filter(([, value]) => window.includes(value!)).map(([what]) => what);
    report.check('textfenster', leaked.length === 0, 'kein Geheimnis im Textfenster', () => leaked.join(', '));

    const left = sessionFolders().filter((name) => !sessionsBefore.has(name));
    report.check('sitzung-weg', seen.size > 0 && left.length === 0,
      `waehrend des Laufs ein Ordner ${SESSION_PREFIX}* im Temp-Ordner, danach keiner mehr`,
      () => (seen.size === 0 ? `waehrend des Laufs keiner in ${os.tmpdir()}` : `danach noch ${left.join(', ')}`));

    // Once more as the window of Windows starts it (on every system: the switch is there too, only unused).
    await windowPart(report, options);
    // macOS and Linux: once more, ended by SIGTERM with a target open.
    if (process.platform !== 'win32') await sigtermPart(report, options, repo);
  } catch (err) {
    if (!(err instanceof Stop)) report.check('ablauf', false, 'kein unerwarteter Fehler', () => describe(err));
  } finally {
    if (running !== null) await endProgram(running, api);
    for (const server of servers) await server.stop();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
  report.line(report.failures === 0
    ? `SMOKE ende ok (${report.checks} Pruefungen)`
    : `SMOKE ende FEHLER (${report.failures} von ${report.checks} Pruefungen)`);
  return report.failures === 0 ? 0 : 1;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (err: unknown) => {
    // The options were wrong: nothing was started.
    process.stdout.write(`SMOKE aufruf FEHLER ${describe(err)}\n`);
    process.exit(1);
  });
}
