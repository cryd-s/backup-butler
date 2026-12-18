import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type OneDriveEndpoints, REMOTE, renderConfig } from './config.ts';

// Test support only (left out of the build): a stand-in for Microsoft on 127.0.0.1, at a port the system picks. It
// answers what rclone 1.76.0 asks of Microsoft's sign-in (/authorize, /token) and of Graph (`tenant_url` with
// `tenant_api_version = v2.0`, so every Graph path starts with /_api/v2.0) for about, lsjson, mkdir, the set-up
// questions for the drive and a renewal of the access (Spec E18; probes O2 to O4 and the pre-flight's F6 and F15).
// Every token it hands out is made up: A<n> for an access, R<n> for a refresh token. A0/R0 are those of
// expiredOneDriveConfig. Nothing here leaves the PC.
//
// What it does not do as Microsoft may, so a test on it cannot show it: its 401 carries no `WWW-Authenticate` header
// (rclone retries a 401 whose header names `expired_token`); an access it handed out never expires by itself (only
// rclone's own clock and `expiresIn` make it renew); every refusal at /token comes with status 400.

export interface FakeMicrosoftOptions {
  /** 'lenient' (Microsoft's documented way: old refresh tokens stay valid) or 'strict' (only the newest). */
  mode?: 'lenient' | 'strict';
  /** Each answer at /token waits this long (two rclone at once then renew at the same time). */
  delayMs?: number;
  /** Every request at /token answers 400 with this error. */
  refuse?: 'invalid_grant' | 'interaction_required' | 'invalid_client' | 'unauthorized_client' | 'temporarily_unavailable' | null;
  /** expires_in of a new access; 3600 unless given (1: rclone takes it as expired at once). */
  expiresIn?: number;
  /** Default: [{ id: 'abc123', driveType: 'personal', name: 'OneDrive' }]. */
  drives?: { id: string; driveType: string; name: string }[];
  /** Folders that exist (path under the root, without / at the ends), each with its child names. */
  folders?: Record<string, { name: string; isDir: boolean }[]>;
  /** Graph answers 401 InvalidAuthenticationToken to every access, valid or not. */
  revoked?: boolean;
}

export interface FakeMicrosoft {
  /** authUrl …/authorize, tokenUrl …/token, apiUrl …/_api. */
  endpoints: OneDriveEndpoints;
  /** Each request at /token: grant_type, refresh token presented, code. */
  tokenRequests: { grant: string; refreshToken: string | null; code: string | null }[];
  /** Every request as "METHOD /path?query", in the order they came. */
  requests: string[];
  /** Stops listening and drops every open connection. */
  close(): Promise<void>;
}

const QUOTA = { total: 5_368_709_120, used: 1_048_576, remaining: 5_367_660_544, deleted: 0, state: 'normal' };
const ROOT_ID = 'ROOTID';
const MODIFIED = '2026-01-01T00:00:00Z';
const GRAPH = '/_api/v2.0';

type Json = Record<string, unknown>;

interface Node {
  id: string;
  /** Path under the root without / at the ends; '' for the root. */
  path: string;
  isDir: boolean;
  /** Children by name; only for folders. */
  children: Map<string, Node>;
}

/** The folder tree of `folders`: each folder with its parents and the folders among its children. */
class Tree {
  readonly root: Node = { id: ROOT_ID, path: '', isDir: true, children: new Map() };
  private readonly byId = new Map<string, Node>([[ROOT_ID, this.root]]);
  private next = 1;

  constructor(folders: Record<string, { name: string; isDir: boolean }[]>) {
    for (const [path, children] of Object.entries(folders)) {
      const folder = this.ensure(path);
      for (const child of children) this.add(folder, child.name, child.isDir);
    }
  }

  /** The folder at `path`, made with every parent that is missing. */
  ensure(path: string): Node {
    let node = this.root;
    for (const part of path.split('/').filter((p) => p !== '')) node = node.children.get(part) ?? this.add(node, part, true);
    return node;
  }

  add(parent: Node, name: string, isDir: boolean): Node {
    const node: Node = {
      id: `${isDir ? 'F' : 'I'}${this.next++}`,
      path: parent.path === '' ? name : `${parent.path}/${name}`,
      isDir,
      children: new Map(),
    };
    parent.children.set(name, node);
    this.byId.set(node.id, node);
    return node;
  }

  byIdOf(id: string): Node | null {
    return this.byId.get(id) ?? null;
  }

  /** The item at `path` below `base` ('' is `base` itself), or null. */
  find(base: Node, path: string): Node | null {
    let node: Node | undefined = base;
    for (const part of path.split('/').filter((p) => p !== '')) {
      if (node === undefined || !node.isDir) return null;
      node = node.children.get(part);
    }
    return node ?? null;
  }

  parentOf(node: Node): Node {
    const cut = node.path.lastIndexOf('/');
    return cut === -1 ? this.root : this.find(this.root, node.path.slice(0, cut))!;
  }
}

/** A path from the URL: each part decoded; null for a part that is no valid escape. */
function decodePath(raw: string): string | null {
  try {
    return raw.split('/').map((part) => decodeURIComponent(part)).join('/');
  } catch {
    return null;
  }
}

export function startFakeMicrosoft(options: FakeMicrosoftOptions = {}): Promise<FakeMicrosoft> {
  const mode = options.mode ?? 'lenient';
  const delayMs = options.delayMs ?? 0;
  const refuse = options.refuse ?? null;
  const expiresIn = options.expiresIn ?? 3600;
  const drives = options.drives ?? [{ id: 'abc123', driveType: 'personal', name: 'OneDrive' }];
  const revoked = options.revoked ?? false;
  const tree = new Tree(options.folders ?? {});

  const tokenRequests: FakeMicrosoft['tokenRequests'] = [];
  const requests: string[] = [];
  let issued = 0;
  let codeUsed = false;
  const validAccess = new Set(['A0']);
  const validRefresh = new Set(['R0']);
  let latestRefresh = 'R0';

  function issue(): Json {
    issued += 1;
    const access = `A${issued}`;
    const refresh = `R${issued}`;
    validAccess.add(access);
    validRefresh.add(refresh);
    latestRefresh = refresh;
    return { token_type: 'Bearer', scope: 'Files.ReadWrite', expires_in: expiresIn, access_token: access, refresh_token: refresh };
  }

  function driveJson(drive: { id: string; driveType: string; name: string }): Json {
    return {
      id: drive.id, driveType: drive.driveType, name: drive.name,
      owner: { user: { displayName: 'Testkonto' } }, quota: QUOTA,
    };
  }

  function itemJson(node: Node, drive: { id: string; driveType: string }): Json {
    const item: Json = {
      id: node.id,
      name: node.path === '' ? 'root' : node.path.slice(node.path.lastIndexOf('/') + 1),
      size: 0,
      createdDateTime: MODIFIED,
      lastModifiedDateTime: MODIFIED,
      fileSystemInfo: { createdDateTime: MODIFIED, lastModifiedDateTime: MODIFIED },
      parentReference: { driveId: drive.id, driveType: drive.driveType, ...(node.path === '' ? {} : { id: tree.parentOf(node).id }) },
    };
    if (node.isDir) item.folder = { childCount: node.children.size };
    else item.file = { mimeType: 'application/octet-stream', hashes: {} };
    if (node.path === '') item.root = {};
    return item;
  }

  type Answer = [number, Json];
  const notFound: Answer = [404, { error: { code: 'itemNotFound', message: 'The resource could not be found (made up).' } }];

  async function token(body: string): Promise<Answer> {
    const form = new URLSearchParams(body);
    const grant = form.get('grant_type') ?? '';
    const presented = form.get('refresh_token');
    const code = form.get('code');
    tokenRequests.push({ grant, refreshToken: presented, code });
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (refuse !== null) return [400, { error: refuse, error_description: `AADSTS70000: A made-up refusal (${refuse}).` }];
    if (grant === 'authorization_code') {
      if (code !== 'GOOD' || codeUsed) {
        return [400, { error: 'invalid_grant', error_description: 'AADSTS54005: The made-up authorization code is not valid or was redeemed.' }];
      }
      codeUsed = true;
      return [200, issue()];
    }
    if (grant === 'refresh_token' && presented !== null) {
      const valid = mode === 'lenient' ? validRefresh.has(presented) : presented === latestRefresh;
      if (valid) return [200, issue()];
    }
    return [400, { error: 'invalid_grant', error_description: 'AADSTS70000: The made-up refresh token is not valid.' }];
  }

  function graph(method: string, path: string, body: string): Answer {
    if (method === 'GET' && path === '/me/drives') return [200, { value: drives.map(driveJson) }];
    if (method === 'GET' && path === '/me/drive') return drives.length === 0 ? notFound : [200, driveJson(drives[0]!)];
    const match = /^\/drives\/([^/:]+)(.*)$/.exec(path);
    const drive = match === null ? undefined : drives.find((d) => d.id === match[1]);
    if (match === null || drive === undefined) return notFound;
    const rest = match[2]!;
    if (method === 'GET' && rest === '') return [200, driveJson(drive)];
    if (method === 'GET' && rest === '/root') return [200, itemJson(tree.root, drive)];

    // A path below the root, as /root:/<path>: or /items/<id>:/<path>: (F15), the closing colon left out as Graph
    // allows it (rclone 1.76.0 asks `items/ROOTID:/Fehlt` so when it looks for a file); /items/<id>:/ is the item.
    const byRoot = /^\/root:\/([^:]+):?$/.exec(rest);
    const byItem = /^\/items\/([^/:]+):\/([^:]*):?$/.exec(rest);
    if (method === 'GET' && (byRoot !== null || byItem !== null)) {
      const base = byRoot !== null ? tree.root : tree.byIdOf(byItem![1]!);
      const relative = decodePath((byRoot !== null ? byRoot[1] : byItem![2]) ?? '');
      const node = base === null || relative === null ? null : tree.find(base, relative);
      return node === null ? notFound : [200, itemJson(node, drive)];
    }

    const item = /^\/items\/([^/:]+)(\/children)?$/.exec(rest);
    const node = item === null ? null : tree.byIdOf(item[1]!);
    if (node === null) return notFound;
    if (method === 'GET' && item![2] === undefined) return [200, itemJson(node, drive)];
    if (method === 'GET' && node.isDir) return [200, { value: [...node.children.values()].map((child) => itemJson(child, drive)) }];
    if (method === 'POST' && node.isDir) {
      let name: unknown;
      try {
        name = (JSON.parse(body) as Json).name;
      } catch {
        name = undefined;
      }
      if (typeof name !== 'string' || name === '' || name.includes('/')) return [400, { error: { code: 'invalidRequest', message: 'No name (made up).' } }];
      if (node.children.has(name)) return [409, { error: { code: 'nameAlreadyExists', message: 'The name exists already (made up).' } }];
      return [201, itemJson(tree.add(node, name, true), drive)];
    }
    return notFound;
  }

  async function answer(req: http.IncomingMessage, body: string): Promise<[number, Json, Record<string, string>?]> {
    const method = req.method ?? '';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/token') return method === 'POST' ? token(body) : notFound;
    if (url.pathname === '/authorize') {
      // Microsoft after the owner's consent: back to rclone's address with a code.
      const back = url.searchParams.get('redirect_uri');
      if (method !== 'GET' || back === null) return [400, { error: 'invalid_request' }];
      const location = new URL(back);
      location.searchParams.set('code', 'GOOD');
      location.searchParams.set('state', url.searchParams.get('state') ?? '');
      return [302, {}, { location: location.toString() }];
    }
    if (!url.pathname.startsWith(`${GRAPH}/`)) return notFound;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (revoked || bearer === undefined || !validAccess.has(bearer)) {
      return [401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired or is not yet valid.' } }];
    }
    return graph(method, url.pathname.slice(GRAPH.length), body);
  }

  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', () => res.destroy());
    req.on('end', () => {
      answer(req, Buffer.concat(chunks).toString('utf8'))
        .catch((): [number, Json] => [500, { error: { code: 'generalException', message: 'The stand-in failed.' } }])
        .then(([status, json, headers]) => {
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          res.end(JSON.stringify(json));
        })
        .catch(() => res.destroy());
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      let closed: Promise<void> | null = null;
      resolve({
        endpoints: { authUrl: `${base}/authorize`, tokenUrl: `${base}/token`, apiUrl: `${base}/_api` },
        tokenRequests,
        requests,
        close: () => {
          closed ??= new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
          return closed;
        },
      });
    });
  });
}

/**
 * A config file of a OneDrive target against `fake` with A0/R0: with `expired` (the default true) an access that has
 * expired (expiry 2020), with `expired: false` one that is valid for an hour (F6). `drive` null: no drive_id/drive_type.
 */
export function expiredOneDriveConfig(
  fake: FakeMicrosoft,
  options: { drive?: { driveId: string; driveType: 'personal' | 'business' } | null; expired?: boolean } = {},
): string {
  const drive = options.drive === undefined ? { driveId: 'abc123', driveType: 'personal' as const } : options.drive;
  const expiry = (options.expired ?? true) ?'2020-01-01T00:00:00Z' : new Date(Date.now() + 3_600_000).toISOString();
  const token = JSON.stringify({ access_token: 'A0', token_type: 'Bearer', refresh_token: 'R0', expiry });
  return renderConfig({
    [REMOTE]: { type: 'onedrive', token, ...(drive === null ? {} : drive), endpoints: fake.endpoints },
  });
}
