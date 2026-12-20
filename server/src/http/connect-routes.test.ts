import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectTargetState, ServerEvent, StateResponse } from '../api-types.ts';
import { createConnectService, type ConnectDeps, type ConnectService } from '../app-settings/connect.ts';
import { createDocumentSource } from '../app-settings/document.ts';
import { LoginThrottle, PER_IP } from '../auth/throttle.ts';
import { GoogleClientStore } from '../google/client-store.ts';
import { ResticError, type RepoAccess } from '../restic/client.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { generateEmergencyKey, SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { AccountStore } from '../store/account.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { MIGRATIONS } from '../store/migrations.ts';
import { RunStore } from '../store/runs.ts';
import { SessionStore } from '../store/sessions.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { ConnectNoBackupError, stagedPasswordFile, TargetError, type StagedRequest, type StagedTarget } from '../targets/service.ts';
import { del, get, makeApp, post, signedIn, type TestApp } from './test-helpers.ts';

// Etappe 7, task 7: the routes of „Vorhandenes Backup verbinden" (Design 3.3, 3.7, plan „Schnittstellen") and the hint
// after it (P10), with the real service of connecting over this app's own stores; restic and the target service are
// stand-ins (connect.test.ts tests the service, connect.int.test.ts the real restic).

const PASSWORD = 'test-passwort-123';
const KEY = generateEmergencyKey(() => Buffer.alloc(32, 7));
const BOX_PASS = 'test-box-zugang-geheim';
const BOX_KEY = 'test-ssh-schluessel-abc';
const FIRST_REPO = 'a'.repeat(64);
const SETTINGS_STATE: SnapshotInfo = { id: '1'.padEnd(64, '0'), time: '2026-12-09T02:14:00Z', tags: ['kind-app', 'format-1'], paths: ['/einstellungen.json'], host: 'alter-server', summary: null };
const FOLDER_STATE: SnapshotInfo = { ...SETTINGS_STATE, id: '2'.padEnd(64, '0'), tags: ['kind-folder'], host: 'alter-host' };

/** The document of an installation A: a local target (the one opened) and a Storage Box with its accesses. */
function documentOf(dir: string): string {
  const db = openDatabase(dir);
  try {
    const targets = new TargetStore(db);
    const settings = new SettingsStore(db);
    const targetSecrets = new TargetSecrets(dir);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    const first = targets.add({ name: 'Lokal', kind: 'local', location: '/mnt/alt/ziel', repoId: FIRST_REPO });
    const box = targets.add({
      name: 'Box', kind: 'storagebox', repoId: 'b'.repeat(64),
      settings: { host: 'box.example.org', port: 23, user: 'u1', path: 'backup', auth: 'key' },
    });
    targetSecrets.write(box.id, 'rclone.conf', `[ziel]\ntype = sftp\nkey_file = /alt/ssh-key\nknown_hosts_file = /alt/known_hosts\npass = ${BOX_PASS}\n`);
    targetSecrets.write(box.id, 'ssh-key', BOX_KEY);
    new ItemStore(db).addFolder('/mnt/user/Fotos', [], [first.id]);
    const document = createDocumentSource({
      db, targets, settings, targetSecrets, googleClient: new GoogleClientStore(path.join(dir, 'secrets', 'google-client.json')),
      notifySecrets: new NotifySecrets(dir), appVersion: '1.4.0', serverName: 'Alter Server', statesHost: () => 'alter-server',
      installId: () => 'install-a',
    }).build(first.id, new Date('2026-12-09T02:14:00.000Z'));
    return JSON.stringify(document);
  } finally {
    db.close();
  }
}

class FakeRestic {
  document = '';
  settingsStates: SnapshotInfo[] = [SETTINGS_STATE];
  async repositoryId(repo: RepoAccess): Promise<string> {
    const secret = fs.readFileSync(repo.passwordFile, 'utf8');
    if (secret !== PASSWORD && secret !== KEY) throw new ResticError('cat', 'wrong_password', 12, `wrong password ${repo.location}`);
    return FIRST_REPO;
  }
  async appSettingsStates(): Promise<SnapshotInfo[]> { return this.settingsStates; }
  async readAppSettings(): Promise<string> { return this.document; }
  async listStates(): Promise<SnapshotInfo[]> { return [...this.settingsStates, FOLDER_STATE]; }
}

class FakeService {
  states: Record<string, ConnectTargetState> = {};
  hang: Promise<void> | null = null;
  async openStaged(request: StagedRequest, staging: string): Promise<StagedTarget> {
    const secret = fs.readFileSync(stagedPasswordFile(staging), 'utf8');
    if (this.hang !== null) await this.hang;
    if (request.kind !== 'local') throw new TargetError('invalid_input', 'kind');
    if (request.location === '/leer') throw new ConnectNoBackupError();
    if (request.location === '/fremd') throw new TargetError('target_not_empty');
    if (request.location === '/nicht-da') throw new TargetError('path_not_found', 'path');
    if (secret !== PASSWORD && secret !== KEY) throw new TargetError('target_wrong_password');
    const db = new DatabaseSync(':memory:');
    try {
      for (const migration of MIGRATIONS) db.exec(migration);
      const target = new TargetStore(db).add({ name: request.name, kind: 'local', location: request.location, repoId: FIRST_REPO });
      return { target, access: { location: target.location, passwordFile: stagedPasswordFile(staging) } };
    } finally {
      db.close();
    }
  }
  async checkStaged(target: Target): Promise<ConnectTargetState> { return this.states[target.id] ?? 'reachable'; }
  async check(): Promise<{ reachable: boolean; freeBytes: null; totalBytes: null }> { return { reachable: true, freeBytes: null, totalBytes: null }; }
  access(target: Target): RepoAccess { return { location: target.location, passwordFile: 'unused' }; }
}

let srcDir: string;
let dir: string;
let db: DatabaseSync;
let t: TestApp;
let app: FastifyInstance;
let cookie: string;
let restic: FakeRestic;
let service: FakeService;
let connect: ConnectService;
let serviceLines: string[];
let answers: string[];
let events: ServerEvent[];

const target = (location = '/mnt/neu/ziel') => ({ kind: 'local', name: 'Neu', location });

/** Every answer is kept, for the test that no answer holds a secret. */
async function keep(res: Promise<LightMyRequestResponse>): Promise<LightMyRequestResponse> {
  const answer = await res;
  answers.push(answer.body);
  return answer;
}
const open = (body: object) => keep(post(app, '/api/setup/connect', body, cookie));
const key = (id: string, body: object) => keep(post(app, `/api/setup/connect/${id}/key`, body, cookie));
const finish = (id: string, body: object = {}) => keep(post(app, `/api/setup/connect/${id}/finish`, body, cookie));
const state = async (): Promise<StateResponse> => (await get(app, '/api/state', cookie)).json() as StateResponse;

beforeEach(async () => {
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-routes-a-'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-routes-b-'));
  db = openDatabase(dir);
  restic = new FakeRestic();
  restic.document = documentOf(srcDir);
  service = new FakeService();
  serviceLines = [];
  answers = [];
  events = [];
  const stores = {
    accounts: new AccountStore(db), sessions: new SessionStore(db), secrets: new SecretStore(dir), settings: new SettingsStore(db),
    targets: new TargetStore(db), items: new ItemStore(db), runs: new RunStore(db),
  };
  let real: ConnectService | null = null;
  // Built once the app has its events; the routes call it through this.
  const late: ConnectService = {
    allowed: (s) => real!.allowed(s), hint: () => real!.hint(), closeHint: () => real!.closeHint(),
    open: (r, s) => real!.open(r, s), key: (i, k) => real!.key(i, k), newKey: (i) => real!.newKey(i),
    finish: (i, o, n) => real!.finish(i, o, n), drop: (i) => real!.drop(i), sweep: (n) => real!.sweep(n),
  };
  t = makeApp({ ...stores, connect: late });
  app = t.app;
  t.events.on((event) => events.push(event));
  real = createConnectService({
    db, ...stores, areas: new AreaStore(db), targetSecrets: new TargetSecrets(dir),
    targetService: service as unknown as ConnectDeps['targetService'], restic: restic as unknown as ConnectDeps['restic'],
    googleClient: new GoogleClientStore(path.join(dir, 'secrets', 'google-client.json')), notifySecrets: new NotifySecrets(dir),
    serverName: 'unraid', events: t.events, log: (line) => serviceLines.push(line), throttle: new LoginThrottle(PER_IP, () => 0),
  });
  connect = real;
  cookie = await signedIn(app);
});

afterEach(async () => {
  await t.close();
  db.close();
  fs.rmSync(srcDir, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/setup/connect', () => {
  it('needs a session', async () => {
    const res = await post(app, '/api/setup/connect', { target: target(), secret: PASSWORD });
    expect(res.statusCode).toBe(401);
  });

  it('answers 200 with what it found: no secret, no path but place', async () => {
    const res = await open({ target: target(), secret: PASSWORD });
    expect(res.statusCode).toBe(200);
    const found = res.json();
    expect(found).toEqual({
      connectId: expect.any(String), secretKind: 'password', savedAt: '2026-12-09T02:14:00.000Z', serverName: 'Alter Server',
      appVersion: '1.4.0', counts: { folders: 1, containers: 0, vms: 0, targets: 2 },
      targets: [
        { name: 'Lokal', kind: 'local', place: '/mnt/neu/ziel', first: true, state: 'reachable' },
        { name: 'Box', kind: 'storagebox', place: 'box.example.org/backup', first: false, state: 'reachable' },
      ],
      hostDiffers: true, newServerName: 'unraid',
    });
  });

  it('answers its errors in the order of the plan', async () => {
    // 400 and 409 as POST /api/targets.
    let res = await open({ target: { kind: 'local', name: 'Neu' }, secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'location' } }]);
    res = await open({ target: target('/nicht-da'), secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([404, { error: { code: 'path_not_found', field: 'location' } }]);
    res = await open({ target: target('/fremd'), secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'target_not_empty' } }]);
    res = await open({ target: target('/leer'), secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_no_backup' } }]);
    res = await open({ target: target(), secret: 12 });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'secret' } }]);
    restic.settingsStates = [];
    res = await open({ target: target(), secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([409, {
      error: { code: 'connect_no_settings', connectId: expect.any(String), found: { stateCount: 1, newestHost: 'alter-host' } },
    }]);
    restic.settingsStates = [SETTINGS_STATE];
    const good = restic.document;
    restic.document = 'kaputt';
    res = await open({ target: target(), secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_settings_damaged', connectId: expect.any(String) } }]);
    restic.document = JSON.stringify({ ...JSON.parse(good), version: 2, appVersion: '9.1.0' });
    res = await open({ target: target(), secret: PASSWORD });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_settings_newer', version: '9.1.0' } }]);
    restic.document = good;

    // A wrong secret, five times; then the brake, with Retry-After.
    for (let i = 0; i < 5; i++) {
      res = await open({ target: target(), secret: 'test-falsch-123' });
      expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_wrong_secret' } }]);
    }
    res = await open({ target: target(), secret: PASSWORD });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: expect.any(Number) } });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('is busy while another connect works, and refused once the installation is not empty', async () => {
    let release!: () => void;
    service.hang = new Promise((resolve) => { release = resolve; });
    const first = open({ target: target(), secret: PASSWORD });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const busy = await open({ target: target(), secret: PASSWORD });
    expect([busy.statusCode, busy.json()]).toEqual([409, { error: { code: 'busy' } }]);
    release();
    expect((await first).statusCode).toBe(200);

    t.targets.add({ name: 'Platte', kind: 'local', location: '/mnt/platte', repoId: 'p'.repeat(64) });
    const refused = await open({ target: target(), secret: PASSWORD });
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: { code: 'connect_not_allowed' } }]);
  });
});

describe('POST /api/setup/connect/:id/key', () => {
  it('answers 204 for the key, 200 with a new one, and its errors', async () => {
    const { connectId } = (await open({ target: target(), secret: PASSWORD })).json();
    let res = await key('unbekannt', { emergencyKey: KEY });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_expired' } }]);
    res = await key(connectId, { emergencyKey: 'kein schluessel' });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'emergencyKey' } }]);
    res = await key(connectId, { emergencyKey: generateEmergencyKey(() => Buffer.alloc(32, 1)) });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_key_wrong' } }]);
    res = await key(connectId, { emergencyKey: KEY });
    expect([res.statusCode, res.body]).toEqual([204, '']);
    res = await key(connectId, { newKey: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ emergencyKey: expect.stringMatching(/^[0-9A-Z]{4}(-[0-9A-Z]{4})+$/) });
    // A new key is no secret of the page: it shows it to be printed. It leaves the list of answers checked below.
    answers.pop();

    t.items.addFolder('/mnt/user/X', []);
    res = await key(connectId, { emergencyKey: KEY });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_not_allowed' } }]);
  });
});

describe('POST /api/setup/connect/:id/finish', () => {
  it('answers 400 before the key step, then 200 with the targets; the state then says connectHint', async () => {
    const { connectId } = (await open({ target: target(), secret: PASSWORD })).json();
    let res = await finish(connectId);
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'emergencyKey' } }]);
    res = await finish(connectId, { withoutSettings: true });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'withoutSettings' } }]);
    res = await finish(connectId, { withoutSettings: 'ja' });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'withoutSettings' } }]);
    expect((await key(connectId, { emergencyKey: KEY })).statusCode).toBe(204);
    res = await finish(connectId);
    expect(res.statusCode).toBe(200);
    const targets = t.targets.list();
    expect(res.json()).toEqual({ targets: targets.map((one) => ({ id: one.id, name: one.name, reachable: true })) });
    const changed = events.flatMap((event) => (event.type === 'changed' ? [event.what] : []));
    expect(changed).toEqual(expect.arrayContaining(['overview', 'targets', 'runs']));
    expect(await state()).toMatchObject({ connectAllowed: false, connectHint: true, backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true });
    // Connecting a backup that is there already is no first start: the assistant stays shut.
    expect(await state()).toMatchObject({ assistantOpen: false });
    // Afterwards every route of connecting is refused.
    res = await finish(connectId);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_not_allowed' } }]);
  });

  it('without settings: 400 with a password until the key step, then 200; with the emergency key 200 at once', async () => {
    restic.settingsStates = [];
    const refused = (await open({ target: target(), secret: PASSWORD })).json();
    const connectId = refused.error.connectId as string;
    let res = await finish(connectId, { withoutSettings: true });
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: 'invalid_input', field: 'emergencyKey' } }]);
    // The connect stays: the key step works, and then the same call succeeds.
    expect((await key(connectId, { newKey: true })).statusCode).toBe(200);
    answers.pop();
    res = await finish(connectId, { withoutSettings: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().targets).toHaveLength(1);
  });

  it('without settings with the emergency key: 200 at once', async () => {
    restic.settingsStates = [];
    const refused = (await open({ target: target(), secret: KEY })).json();
    const res = await finish(refused.error.connectId as string, { withoutSettings: true });
    expect(res.statusCode).toBe(200);
    expect(t.secrets.hasBackupPassword()).toBe(true);
  });
});

describe('DELETE /api/setup/connect/:id', () => {
  it('answers 204, also for an unknown id; the connect is gone', async () => {
    const { connectId } = (await open({ target: target(), secret: PASSWORD })).json();
    expect((await del(app, '/api/setup/connect/unbekannt', cookie)).statusCode).toBe(204);
    expect((await del(app, `/api/setup/connect/${connectId}`, cookie)).statusCode).toBe(204);
    const res = await key(connectId, { emergencyKey: KEY });
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'connect_expired' } }]);
    expect(fs.existsSync(path.join(dir, 'secrets', 'tmp', connectId))).toBe(false);
  });
});

describe('what the routes tell', () => {
  it('no answer and no log line holds the secret, a stored access or a path besides place', async () => {
    await open({ target: target(), secret: 'test-falsch-123' });
    await open({ target: target('/leer'), secret: PASSWORD });
    const { connectId } = (await open({ target: target(), secret: PASSWORD })).json();
    await key(connectId, { emergencyKey: generateEmergencyKey(() => Buffer.alloc(32, 1)) });
    await key(connectId, { emergencyKey: KEY });
    await finish(connectId);
    const told = [...answers, ...t.lines, ...serviceLines].join('\n');
    for (const secret of [PASSWORD, KEY, 'test-falsch-123', BOX_PASS, BOX_KEY, dir, srcDir, '/mnt/alt/ziel', 'secrets/tmp', 'secrets\\tmp']) {
      expect(told, secret).not.toContain(secret);
    }
  });

  it('connect-hint close answers 204 and the state says connectHint false', async () => {
    t.settings.set('connect_hint_closed', '0');
    expect((await state()).connectHint).toBe(true);
    const res = await post(app, '/api/connect-hint/close', undefined, cookie);
    expect([res.statusCode, res.body]).toEqual([204, '']);
    expect((await state()).connectHint).toBe(false);
    expect(connect.hint()).toBe(false);
  });
});
