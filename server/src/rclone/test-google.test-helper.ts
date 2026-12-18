import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type RcloneNetwork, REMOTE, renderConfig } from './config.ts';

// Test support only (left out of the build): a stand-in for Google on 127.0.0.1, at ports the system picks. It answers
// what rclone 1.76.0 asks of Google's sign-in (oauth2.googleapis.com/token, a renewal) and of the Drive API v3
// (www.googleapis.com: about, files, uploads, downloads, deleting), and the device flow the app speaks itself (Spec G5,
// G20; probes P1 and P3, after probes/fake-google.mjs).
//
// How rclone reaches it: rclone's `drive` has no option for the address of the Drive API, so the config file stays the
// one of the running app (no auth_url, no token_url) and rclone goes through a proxy instead. `network` holds the
// proxy's address (HTTPS_PROXY) and the test certificate authority (RCLONE_CA_CERT); a test hands it to RcloneClient or
// to restic's environment (networkEnv). The proxy takes only `CONNECT www.googleapis.com:443` and
// `CONNECT oauth2.googleapis.com:443` and ends TLS itself with test-google-certs/leaf.pem, a certificate for those two
// names signed by test-google-certs/ca.pem (whose key was thrown away). Nothing trusts it but a test's rclone. The
// device flow of the app (Node's fetch, not rclone) gets `endpoints` instead: plain http on 127.0.0.1, the same state.
//
// IT RUNS IN THE TEST'S OWN PROCESS. Start rclone and restic against it only asynchronously (`spawn`, RcloneClient):
// a synchronous start (spawnSync, execFileSync) blocks this process, the stand-in never answers, and the test hangs
// (probe P1 hung so). So never `runResticForTest` (server/src/restic/test-binary.ts, it is spawnSync), never
// program/build/smoke-target.ts, and not the pattern of program/src/open-target.int.test.ts in a test that talks to it.
//
// Every token it hands out is made up: A<n> for an access (A0 is that of googleDriveConfig and always valid unless
// `revoked`), R0 the one refresh token (Google keeps the refresh token at a renewal; the device flow hands out R0 too).
// What it does not do as Google may, so a test on it cannot show it: it never sends a new refresh token, never answers
// 429 or 5xx, pages no list (every file in one answer), knows no shared drives, and its texts are those of probes P1
// and P3, not seen from Google for the owner's client (acceptance). Three more, where a test could pass on it that real
// Google would fail:
// - `revoked` blocks only the Drive API, not the renewal: with an expired access and `revoked: true` it renews to A1,
//   rclone writes that into the file, and only then Drive answers 401 (Google would refuse the renewal with
//   invalid_grant).
// - Every file is visible: with drive.file Google shows only what this client made, so "a folder made by hand is
//   invisible" cannot be shown on it (`folder()` makes one as if this client had).
// - Device codes are loose: they never expire by time, `interval` is not enforced (slow_down comes only from
//   `end: 'slow_down_first'`), and an access from `no_scope` still works at the Drive API.
//
// What rclone 1.76.0 does against it (gdrive.int.test.ts pins both), so a later test must NOT assert otherwise:
// - A refused renewal is asked twice at /token, both with R0: first with the client by HTTP Basic, then in the form
//   (Go's oauth2 tries both ways). Never assert "exactly one token request" for a refusal.
// - With the Drive API switched off (`apiDisabled`) and an expired access, the renewal succeeds: rclone writes A1 into
//   the file and only then fails with accessNotConfigured. Never assert "file unchanged" for a refused client or API
//   with an expired access (`refuse` leaves the file unchanged; `apiDisabled` does not).
//
// What it records: `requests`, each as "METHOD host/path?query" (the host as rclone named it, or 127.0.0.1:<port> for
// `endpoints`; a CONNECT as "CONNECT host:443"), and `tokenRequests`, each request at /token. Its bodies are not
// recorded.

/**
 * Made up, shaped like Google's but shorter on purpose: the client of every test. A value in the exact form of a
 * real one (32 characters after the hyphen, 28 after GOCSPX-) is taken for a real one by secret scanners, so no test
 * value has it.
 */
export const TEST_CLIENT = {
  clientId: '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-MadeUp-Secret-0001',
};

/** The type of the addresses of the device flow (Task 5 calls it GoogleEndpoints; the same form). */
export interface GoogleEndpointsLike {
  deviceCodeUrl: string;
  tokenUrl: string;
}

export interface FakeGoogleOptions {
  /** Every refresh at /token answers this error (invalid_grant with 400, the others with 401). */
  refuse?: 'invalid_grant' | 'invalid_client' | 'deleted_client' | 'unauthorized_client' | null;
  /**
   * Drive answers 401 authError to every access, valid or not (revoked before it expired). A renewal still succeeds:
   * with an expired access the file gets A1 first (Google would refuse the renewal).
   */
  revoked?: boolean;
  /** Drive answers 403 accessNotConfigured (the Google Drive API is switched off). */
  apiDisabled?: boolean;
  /** files/root answers 404, as rclone expects it may with drive.file. */
  rootHidden?: boolean;
  /** Uploads answer 403 userRateLimitExceeded (Google's daily limit). */
  uploadLimit?: boolean;
  /** Uploads answer 403 storageQuotaExceeded (the Drive is full). */
  storageFull?: boolean;
  /** The quota in about; default { limit: 16106127360, usage: 1048576 }. */
  quota?: { limit: number; usage: number };
  /** Each answer at /token waits this long. */
  delayMs?: number;
  /** expires_in of every access it hands out, and how long the access is valid at the stand-in; default 3599. */
  expiresInS?: number;
  /** The device flow: the type of the client (default 'tv'), and how the code ends after `pendingPolls` answers authorization_pending. */
  clientType?: 'tv' | 'desktop';
  /** Default { pendingPolls: 2, end: 'granted' }. */
  device?: { pendingPolls?: number; end?: 'granted' | 'denied' | 'expired' | 'slow_down_first' | 'no_scope' };
}

export interface FakeGoogle {
  /** httpsProxy http://127.0.0.1:<p>, caFile .../test-google-certs/ca.pem. */
  network: RcloneNetwork;
  /** The device flow over plain http on 127.0.0.1 (the same state as over the proxy). */
  endpoints: GoogleEndpointsLike;
  /** Each request at /token: its grant_type, the refresh token presented, the client id, whether by HTTP Basic. */
  tokenRequests: { grant: string; refreshToken: string | null; clientId: string | null; basic: boolean }[];
  /** Every request as "METHOD host/path?query", in the order they came. */
  requests: string[];
  /** A folder at the root (as if made by this client), its id. */
  folder(name: string, parent?: string): string;
  /** Stops listening and drops every open connection. */
  close(): Promise<void>;
}

const CERTS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-google-certs');
const FOLDER = 'application/vnd.google-apps.folder';
const ROOT_ID = 'ROOTID';
const MODIFIED = '2026-12-03T10:00:00.000Z';
const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
const HOSTS = ['www.googleapis.com:443', 'oauth2.googleapis.com:443'];
const REFUSALS = {
  invalid_grant: 'Token has been expired or revoked.',
  invalid_client: 'The OAuth client was not found.',
  deleted_client: 'The OAuth client was deleted.',
  unauthorized_client: 'Unauthorized',
} as const;

type Json = Record<string, unknown>;

interface File {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  modifiedTime?: string;
  data: Buffer;
}

interface Device {
  polls: number;
  slowedDown: boolean;
  /** A granted code is good once only. */
  used: boolean;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body?: Json, headers: Record<string, string> = {}): void {
  const text = Buffer.from(body === undefined ? '' : JSON.stringify(body), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=UTF-8', 'content-length': String(text.length), ...headers });
  res.end(text);
}

/** An error of the Drive API, in Google's form. */
function driveError(res: http.ServerResponse, code: number, reason: string, message: string, status: string): void {
  send(res, code, { error: { code, message, errors: [{ message, domain: 'global', reason }], status } });
}

function jsonOf(raw: Buffer): Json {
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8') || '{}');
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Json) : {};
  } catch {
    return {};
  }
}

export async function startFakeGoogle(options: FakeGoogleOptions = {}): Promise<FakeGoogle> {
  const refuse = options.refuse ?? null;
  const delayMs = options.delayMs ?? 0;
  const expiresInS = options.expiresInS ?? 3599;
  const quota = options.quota ?? { limit: 16_106_127_360, usage: 1_048_576 };
  const clientType = options.clientType ?? 'tv';
  const pendingPolls = options.device?.pendingPolls ?? 2;
  const deviceEnd = options.device?.end ?? 'granted';

  const requests: string[] = [];
  const tokenRequests: FakeGoogle['tokenRequests'] = [];
  /** Each access with the time until which it is valid. */
  const access = new Map<string, number>([['A0', Number.POSITIVE_INFINITY]]);
  const refresh = new Set(['R0']);
  const files = new Map<string, File>([[ROOT_ID, { id: ROOT_ID, name: 'My Drive', mimeType: FOLDER, parents: [], data: Buffer.alloc(0) }]]);
  const sessions = new Map<string, { info: Json; chunks: Buffer[] }>();
  const devices = new Map<string, Device>();
  const timers = new Set<NodeJS.Timeout>();
  const sockets = new Set<net.Socket>();
  let issued = 0;
  let nextId = 0;

  /** Ids in order, so that no test depends on chance. */
  const newId = (): string => `F${(++nextId).toString().padStart(6, '0')}`;

  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
  }

  function issue(res: http.ServerResponse, extra: Json = {}): void {
    issued += 1;
    const token = `A${issued}`;
    access.set(token, Date.now() + expiresInS * 1000);
    send(res, 200, { access_token: token, expires_in: expiresInS, scope: DRIVE_FILE, token_type: 'Bearer', ...extra });
  }

  function meta(file: File): Json {
    const folder = file.mimeType === FOLDER;
    return {
      kind: 'drive#file', id: file.id, name: file.name, mimeType: file.mimeType, parents: file.parents, trashed: false,
      explicitlyTrashed: false, modifiedTime: file.modifiedTime ?? MODIFIED, createdTime: file.modifiedTime ?? MODIFIED,
      ...(folder ? {} : { size: String(file.data.length), md5Checksum: crypto.createHash('md5').update(file.data).digest('hex') }),
    };
  }

  function add(info: Json, data: Buffer): File {
    const parents = Array.isArray(info.parents) ? info.parents.map((p) => (p === 'root' ? ROOT_ID : String(p))) : [ROOT_ID];
    const file: File = {
      id: newId(), name: String(info.name ?? ''), mimeType: typeof info.mimeType === 'string' ? info.mimeType : 'application/octet-stream',
      parents, data, ...(typeof info.modifiedTime === 'string' ? { modifiedTime: info.modifiedTime } : {}),
    };
    files.set(file.id, file);
    return file;
  }

  /** The sign-in: /device/code and /token, over the proxy and over `endpoints` alike. */
  async function oauth(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') return send(res, 404, { error: 'not_found' });
    const form = new URLSearchParams((await readBody(req)).toString('utf8'));
    let clientId = form.get('client_id');
    let clientSecret = form.get('client_secret');
    const authorization = req.headers.authorization ?? '';
    const basic = authorization.startsWith('Basic ');
    if (basic) {
      const [id, secret] = Buffer.from(authorization.slice(6), 'base64').toString('utf8').split(':').map((part) => decodeURIComponent(part));
      clientId = id ?? null;
      clientSecret = secret ?? null;
    }

    if (url.pathname === '/device/code') {
      if (clientId !== TEST_CLIENT.clientId) return send(res, 401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      if (clientType === 'desktop') return send(res, 401, { error: 'invalid_client', error_description: 'Invalid client type.' });
      const deviceCode = `DC${devices.size + 1}`;
      devices.set(deviceCode, { polls: 0, slowedDown: false, used: false });
      return send(res, 200, {
        device_code: deviceCode, user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5,
      });
    }
    if (url.pathname !== '/token') return send(res, 404, { error: 'not_found' });

    const grant = form.get('grant_type') ?? '';
    tokenRequests.push({ grant, refreshToken: form.get('refresh_token'), clientId, basic });
    if (delayMs > 0) await wait(delayMs);
    if (clientId !== TEST_CLIENT.clientId) return send(res, 401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });

    if (grant === 'refresh_token') {
      if (refuse !== null) return send(res, refuse === 'invalid_grant' ? 400 : 401, { error: refuse, error_description: REFUSALS[refuse] });
      if (clientSecret !== TEST_CLIENT.clientSecret) return send(res, 401, { error: 'invalid_client', error_description: 'Unauthorized' });
      if (!refresh.has(form.get('refresh_token') ?? '')) return send(res, 400, { error: 'invalid_grant', error_description: 'Bad Request' });
      return issue(res);
    }
    if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
      if (clientType === 'desktop') {
        return send(res, 401, { error: 'invalid_client', error_description: 'This client is not allowed to use the device flow.' });
      }
      if (clientSecret !== TEST_CLIENT.clientSecret) return send(res, 401, { error: 'invalid_client', error_description: 'Unauthorized' });
      const device = devices.get(form.get('device_code') ?? '');
      if (device === undefined || device.used) return send(res, 400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
      device.polls += 1;
      if (device.polls <= pendingPolls) return send(res, 428, { error: 'authorization_pending', error_description: 'Precondition Required' });
      if (deviceEnd === 'denied') return send(res, 403, { error: 'access_denied', error_description: 'Forbidden' });
      if (deviceEnd === 'expired') return send(res, 400, { error: 'expired_token', error_description: 'Bad Request' });
      if (deviceEnd === 'slow_down_first' && !device.slowedDown) {
        device.slowedDown = true;
        return send(res, 403, { error: 'slow_down', error_description: 'Forbidden' });
      }
      device.used = true;
      return issue(res, deviceEnd === 'no_scope' ? { refresh_token: 'R0', scope: 'openid' } : { refresh_token: 'R0' });
    }
    return send(res, 400, { error: 'unsupported_grant_type', error_description: 'Invalid grant_type' });
  }

  /** The Drive API v3, as far as rclone 1.76.0 asks it (probe P1). */
  async function drive(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const until = access.get(token);
    if (options.revoked === true || until === undefined || until < Date.now()) {
      return driveError(res, 401, 'authError', 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.', 'UNAUTHENTICATED');
    }
    if (options.apiDisabled === true) {
      return driveError(res, 403, 'accessNotConfigured', 'Google Drive API has not been used in project 123456789012 before or it is disabled.', 'PERMISSION_DENIED');
    }
    const p = url.pathname;
    const method = req.method ?? '';
    if (p === '/drive/v3/about') {
      return send(res, 200, {
        storageQuota: { limit: String(quota.limit), usage: String(quota.usage), usageInDrive: String(quota.usage), usageInDriveTrash: '0' },
      });
    }
    if (p === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const parents = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => (m[1] === 'root' ? ROOT_ID : m[1]!));
      const names = [...q.matchAll(/name='((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'));
      const onlyFolders = q.includes(`(mimeType='${FOLDER}'`);
      const noFolders = q.includes(`mimeType!='${FOLDER}'`);
      const found = [...files.values()].filter((f) => f.id !== ROOT_ID
        && (parents.length === 0 || f.parents.some((parent) => parents.includes(parent)))
        && (names.length === 0 || names.includes(f.name))
        && (!onlyFolders || f.mimeType === FOLDER) && (!noFolders || f.mimeType !== FOLDER));
      return send(res, 200, { kind: 'drive#fileList', incompleteSearch: false, files: found.map(meta) });
    }
    if (p === '/drive/v3/files' && method === 'POST') return send(res, 200, meta(add(jsonOf(await readBody(req)), Buffer.alloc(0))));
    const item = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (item !== null) {
      if (item[1] === 'root' && options.rootHidden === true) return driveError(res, 404, 'notFound', 'File not found: root.', 'NOT_FOUND');
      const id = item[1] === 'root' ? ROOT_ID : item[1]!;
      const file = files.get(id);
      if (file === undefined) return driveError(res, 404, 'notFound', `File not found: ${item[1]}.`, 'NOT_FOUND');
      if (method === 'DELETE') {
        files.delete(id);
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'PATCH') {
        const info = jsonOf(await readBody(req));
        if (typeof info.name === 'string') file.name = info.name;
        if (typeof info.modifiedTime === 'string') file.modifiedTime = info.modifiedTime;
        const added = url.searchParams.get('addParents');
        const removed = url.searchParams.get('removeParents');
        if (added !== null) file.parents = [...file.parents.filter((parent) => parent !== removed), added];
        return send(res, 200, meta(file));
      }
      if (url.searchParams.get('alt') === 'media') {
        const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
        if (range !== null) {
          const start = Number(range[1]);
          const last = range[2] === '' ? file.data.length - 1 : Number(range[2]);
          res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${last}/${file.data.length}` });
          res.end(file.data.subarray(start, last + 1));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(file.data);
        return;
      }
      return send(res, 200, meta(file));
    }
    if (p === '/upload/drive/v3/files' && method === 'POST') {
      if (options.uploadLimit === true) return driveError(res, 403, 'userRateLimitExceeded', 'User rate limit exceeded.', 'PERMISSION_DENIED');
      if (options.storageFull === true) {
        return driveError(res, 403, 'storageQuotaExceeded', 'The user\u2019s Drive storage quota has been exceeded.', 'PERMISSION_DENIED');
      }
      const raw = await readBody(req);
      const uploadType = url.searchParams.get('uploadType');
      if (uploadType === 'multipart') {
        const boundary = /boundary=(.+)$/.exec(req.headers['content-type'] ?? '')?.[1];
        if (boundary === undefined) return driveError(res, 400, 'badRequest', 'No boundary.', 'INVALID_ARGUMENT');
        const parts = raw.toString('latin1').split(`--${boundary}`).slice(1, -1);
        const info = jsonOf(Buffer.from(parts[0]?.split('\r\n\r\n').slice(1).join('\r\n\r\n') ?? '', 'latin1'));
        const data = Buffer.from((parts[1]?.split('\r\n\r\n').slice(1).join('\r\n\r\n') ?? '').replace(/\r\n$/, ''), 'latin1');
        return send(res, 200, meta(add(info, data)));
      }
      const uploadId = url.searchParams.get('upload_id');
      if (uploadType === 'resumable' && uploadId === null) {
        const id = `U${sessions.size + 1}`;
        sessions.set(id, { info: jsonOf(raw), chunks: [] });
        return send(res, 200, undefined, { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` });
      }
      const session = sessions.get(uploadId ?? '');
      if (session === undefined) return driveError(res, 404, 'notFound', 'No such upload.', 'NOT_FOUND');
      session.chunks.push(raw);
      const range = /bytes (\d+)-(\d+)\/(\d+|\*)/.exec(req.headers['content-range'] ?? '');
      if (range !== null && range[3] !== '*' && Number(range[2]) + 1 < Number(range[3])) {
        return send(res, 308, undefined, { range: `bytes=0-${range[2]}` });
      }
      return send(res, 200, meta(add(session.info, Buffer.concat(session.chunks))));
    }
    return driveError(res, 404, 'notFound', 'Not Found', 'NOT_FOUND');
  }

  function handler(answer: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void>) {
    return (req: http.IncomingMessage, res: http.ServerResponse): void => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      requests.push(`${req.method} ${url.host}${url.pathname}${url.search}`);
      answer(req, res, url).catch(() => {
        if (res.headersSent) res.destroy();
        else send(res, 500, { error: { code: 500, message: 'The stand-in failed.', status: 'INTERNAL' } });
      });
    };
  }

  function track(socket: net.Socket): void {
    sockets.add(socket);
    // A client that goes away mid-answer (rclone ended by a test) is no error of the test.
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  }

  const key = fs.readFileSync(path.join(CERTS, 'leaf.key'));
  const cert = fs.readFileSync(path.join(CERTS, 'leaf.pem'));
  // Google behind the proxy: never listens itself, gets each tunnel from the proxy.
  const google = https.createServer({ key, cert }, handler((req, res, url) => {
    if (url.hostname === 'oauth2.googleapis.com') return oauth(req, res, url);
    if (url.hostname === 'www.googleapis.com') return drive(req, res, url);
    send(res, 404, { error: 'not_found' });
    return Promise.resolve();
  }));
  google.on('tlsClientError', () => {});

  const proxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxy.on('connection', track);
  proxy.on('connect', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const target = req.url ?? '';
    requests.push(`CONNECT ${target}`);
    if (!HOSTS.includes(target)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) socket.unshift(head);
    google.emit('connection', socket);
  });

  const plain = http.createServer(handler(oauth));
  plain.on('connection', track);

  const listen = (server: http.Server): Promise<number> => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
  const proxyPort = await listen(proxy);
  let plainPort: number;
  try {
    plainPort = await listen(plain);
  } catch (err) {
    proxy.close();
    throw err;
  }

  let closed: Promise<void> | null = null;
  return {
    network: { httpsProxy: `http://127.0.0.1:${proxyPort}`, caFile: path.join(CERTS, 'ca.pem') },
    endpoints: { deviceCodeUrl: `http://127.0.0.1:${plainPort}/device/code`, tokenUrl: `http://127.0.0.1:${plainPort}/token` },
    tokenRequests,
    requests,
    folder(name: string, parent: string = ROOT_ID): string {
      return add({ name, mimeType: FOLDER, parents: [parent] }, Buffer.alloc(0)).id;
    },
    close(): Promise<void> {
      closed ??= (async () => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        const stopped = Promise.all([proxy, plain].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
        for (const socket of sockets) socket.destroy();
        proxy.closeAllConnections();
        plain.closeAllConnections();
        await stopped;
      })();
      return closed;
    },
  };
}

/**
 * A config file of a Google Drive target with A0/R0 and TEST_CLIENT, as the app writes it (Spec G7): with `expired`
 * (the default true) an access that has expired (expiry 2020), with `expired: false` one that is valid for an hour.
 */
export function googleDriveConfig(options: { expired?: boolean } = {}): string {
  const expiry = (options.expired ?? true) ? '2020-01-01T00:00:00Z' : new Date(Date.now() + 3_600_000).toISOString();
  const token = JSON.stringify({ access_token: 'A0', token_type: 'Bearer', refresh_token: 'R0', expiry });
  return renderConfig({ [REMOTE]: { type: 'drive', clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret, token } });
}
