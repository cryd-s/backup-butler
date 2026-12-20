import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectTargetState, Schedule } from '../api-types.ts';
import { LoginThrottle, PER_IP } from '../auth/throttle.ts';
import { GoogleClientStore } from '../google/client-store.ts';
import { CONNECT_DOCUMENT_MAX_BYTES, CONNECT_IDLE_MS } from '../limits.ts';
import { AppSettingsTooLargeError, ResticError, type RepoAccess } from '../restic/client.ts';
import type { SnapshotInfo } from '../restic/parse.ts';
import { DEFAULT_SCHEDULE_SETTING } from '../schedule/target-schedule.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { generateEmergencyKey, SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { CONNECT_HINT_SETTING, STATES_HOST_SETTING } from '../store/app-identity.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { MIGRATIONS } from '../store/migrations.ts';
import { NotifyStore } from '../store/notify.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetKindStore } from '../store/target-kinds.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { nextDue } from '../schedule/next.ts';
import { ConnectNoBackupError, stagedPasswordFile, TargetError, type StagedRequest, type StagedTarget } from '../targets/service.ts';
import {
  CONNECT_RESTORING_SETTING, ConnectError, createConnectService, repointedConfig, undoCutOffConnect, type ConnectDeps,
  type ConnectService,
} from './connect.ts';
import { createDocumentSource } from './document.ts';
import type { AppSettingsDocument } from './types.ts';

// Etappe 7, task 7: „Vorhandenes Backup verbinden" (Design 3). The document comes from a real installation A (its own
// database in a temp folder); restic and the target service are stand-ins that note every call. connect.int.test.ts
// drives the real restic.

const PASSWORD = 'test-passwort-123';
const KEY = generateEmergencyKey(() => Buffer.alloc(32, 7));
const OTHER_KEY = generateEmergencyKey(() => Buffer.alloc(32, 9));
const BOX_CONF = 'geheimer-box-zugang-abc';
const HA_TOKEN = 'test-ha-token-abc';
// Made up, in the form of a bot token of Telegram.
const TELEGRAM_TOKEN = '000000:TEST-kein-echter-Schluessel';
const FIRST_REPO = 'a'.repeat(64);
const BOX_REPO = 'b'.repeat(64);
const DRIVE_REPO = 'c'.repeat(64);
const NOW = new Date('2026-12-10T10:00:00.000Z');

const state = (id: string, time: string, tags: string[], host = 'alter-server'): SnapshotInfo =>
  ({ id: id.padEnd(64, '0'), time, tags, paths: ['/x'], host, summary: null });

/** Etappe 10: the settings of a NAS without login and its rclone.conf (no pass line), as the handler leaves them. */
const GUEST_NAS_SETTINGS = { host: 'nas.example.test', port: 445, share: 'backup', user: 'guest', path: 'unraid-backup', guest: true as const };
const GUEST_NAS_CONF = '[ziel]\ntype = smb\nhost = nas.example.test\nuser = guest\nport = 445\n';
const NAS_REPO = 'e'.repeat(64);

/**
 * Installation A: three targets, two folders, a container, a VM, Home Assistant on; its document as restic keeps it. With
 * `guestNas` (Etappe 10) a fourth target, a NAS without login, whose id is `nas`.
 */
function sourceDocument(
  dir: string, guestNas = false,
): { document: AppSettingsDocument; ids: { first: string; box: string; drive: string; nas?: string } } {
  const db = openDatabase(dir);
  try {
    const targets = new TargetStore(db, () => new Date('2026-11-01T10:00:00.000Z'));
    const settings = new SettingsStore(db);
    const targetSecrets = new TargetSecrets(dir);
    const notifySecrets = new NotifySecrets(dir);
    settings.set(DEFAULT_SCHEDULE_SETTING, JSON.stringify({ kind: 'daily', time: '03:00' }));
    const first = targets.add({ name: 'Lokal', kind: 'local', location: '/mnt/alt/ziel', repoId: FIRST_REPO });
    const box = targets.add({
      name: 'Box', kind: 'storagebox', repoId: BOX_REPO,
      settings: { host: 'box.example.org', port: 23, user: 'u1', path: 'backup', auth: 'key' },
    });
    const drive = targets.add({ name: 'Drive', kind: 'local', location: '/mnt/alt/zwei', repoId: DRIVE_REPO });
    targetSecrets.write(box.id, 'rclone.conf', `[ziel]\ntype = sftp\nkey_file = /alt/secrets/targets/${box.id}/ssh-key\nknown_hosts_file = /alt/x/known_hosts\npass = ${BOX_CONF}\n`);
    targetSecrets.write(box.id, 'ssh-key', 'test-ssh-schluessel-abc');
    targetSecrets.write(box.id, 'known_hosts', 'box.example.org ssh-ed25519 AAAA');
    let nasId: string | undefined;
    if (guestNas) {
      const nas = targets.add({ name: 'Offenes NAS', kind: 'nas', repoId: NAS_REPO, settings: GUEST_NAS_SETTINGS });
      targetSecrets.write(nas.id, 'rclone.conf', GUEST_NAS_CONF);
      nasId = nas.id;
    }
    const items = new ItemStore(db);
    items.addFolder('/mnt/user/Fotos', [], [first.id]);
    items.addFolder('/mnt/user/Dokumente', [], [first.id, box.id]);
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values ('c1', 'docker', 'Nextcloud', 'Nextcloud', 1, '[]', ?, '[]')")
      .run('2026-11-01T10:00:00.000Z');
    db.prepare("insert into items (id, kind, ref, name, enabled, excluded, created_at, target_ids) values ('v1', 'vms', 'uuid-1', 'Windows', 1, '[]', ?, '[]')")
      .run('2026-11-01T10:00:00.000Z');
    const notify = new NotifyStore(db);
    notify.saveChannel('ha', { address: 'http://127.0.0.1:8123', service: 'mobile_app_test', serviceLabel: 'Handy-App: test' }, null);
    notify.setChoices('ha', { enabled: true });
    notifySecrets.set('ha-token', HA_TOKEN);
    const document = createDocumentSource({
      db, targets, settings, targetSecrets, googleClient: new GoogleClientStore(path.join(dir, 'secrets', 'google-client.json')),
      notifySecrets, appVersion: '1.4.0', serverName: 'Alter Server', statesHost: () => 'alter-server', installId: () => 'install-a',
    }).build(first.id, new Date('2026-12-09T02:14:00.000Z'));
    return { document, ids: { first: first.id, box: box.id, drive: drive.id, ...(nasId === undefined ? {} : { nas: nasId }) } };
  } finally {
    db.close();
  }
}

/** A target as the staged service would give it: in a database in memory. */
function stagedTarget(location: string, repoId: string): Target {
  const db = new DatabaseSync(':memory:');
  try {
    for (const migration of MIGRATIONS) db.exec(migration);
    return new TargetStore(db).add({ name: 'Neu', kind: 'local', location, repoId });
  } finally {
    db.close();
  }
}

/** restic: opens the first target with PASSWORD or KEY, keeps the states of the settings and the others. */
class FakeRestic {
  calls: string[] = [];
  settingsStates: SnapshotInfo[] = [state('1', '2026-12-09T02:14:00Z', ['kind-app', 'format-1'])];
  states: SnapshotInfo[] = [
    state('2', '2026-12-09T02:10:00Z', ['kind-folder'], 'neuester-host'),
    state('3', '2026-12-08T02:10:00Z', ['kind-folder'], 'aelterer-host'),
  ];
  document = '';
  readError: unknown = null;

  async repositoryId(repo: RepoAccess): Promise<string> {
    this.calls.push('repositoryId');
    const secret = fs.readFileSync(repo.passwordFile, 'utf8');
    if (secret !== PASSWORD && secret !== KEY) throw new ResticError('cat', 'wrong_password', 12, 'wrong password');
    return FIRST_REPO;
  }

  async appSettingsStates(): Promise<SnapshotInfo[]> {
    this.calls.push('appSettingsStates');
    return this.settingsStates;
  }

  async readAppSettings(_repo: RepoAccess, _id: string, options: { maxBytes: number }): Promise<string> {
    this.calls.push('readAppSettings');
    expect(options.maxBytes).toBe(CONNECT_DOCUMENT_MAX_BYTES);
    if (this.readError !== null) throw this.readError;
    return this.document;
  }

  async listStates(_repo: RepoAccess, tags: string[]): Promise<SnapshotInfo[]> {
    this.calls.push('listStates');
    expect(tags).toEqual([]);
    return [...this.settingsStates, ...this.states].sort((a, b) => b.time.localeCompare(a.time));
  }
}

/** The target service: the first target in the folders below, every other one as `states` says. */
class FakeService {
  opened: { secret: string; request: StagedRequest }[] = [];
  checkedStaged: { id: string; secret: string; files: Record<string, string> }[] = [];
  checked: string[] = [];
  states: Record<string, ConnectTargetState> = {};
  hang: Promise<void> | null = null;
  repoId = FIRST_REPO;
  targets: TargetStore | null = null;

  async openStaged(request: StagedRequest, staging: string): Promise<StagedTarget> {
    const secret = fs.readFileSync(stagedPasswordFile(staging), 'utf8');
    this.opened.push({ secret, request });
    if (this.hang !== null) await this.hang;
    if (request.kind !== 'local') throw new TargetError('invalid_input', 'kind');
    if (request.location === '/leer') throw new ConnectNoBackupError();
    if (request.location === '/fremd') throw new TargetError('target_not_empty');
    if (secret !== PASSWORD && secret !== KEY) throw new TargetError('target_wrong_password');
    const target = stagedTarget(request.location, this.repoId);
    return { target, access: { location: target.location, passwordFile: stagedPasswordFile(staging) } };
  }

  async checkStaged(target: Target, staging: string): Promise<ConnectTargetState> {
    const dir = path.join(staging, 'secrets', 'targets', target.id);
    const files: Record<string, string> = {};
    if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) files[name] = fs.readFileSync(path.join(dir, name), 'utf8');
    this.checkedStaged.push({ id: target.id, secret: fs.readFileSync(stagedPasswordFile(staging), 'utf8'), files });
    return this.states[target.id] ?? 'reachable';
  }

  async check(id: string): Promise<{ reachable: boolean; freeBytes: null; totalBytes: null }> {
    this.checked.push(id);
    // As TargetService.check: a reachable target that waits for the key gets it.
    this.targets?.setEmergencyKeyPending(id, false);
    return { reachable: true, freeBytes: null, totalBytes: null };
  }

  access(target: Target): RepoAccess {
    return { location: target.location, passwordFile: 'unused' };
  }
}

async function codeOf(work: Promise<unknown>): Promise<ConnectError> {
  try {
    await work;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectError);
    return err as ConnectError;
  }
  throw new Error('expected a ConnectError');
}

describe('connect', () => {
  let srcDir: string;
  let dir: string;
  let db: DatabaseSync;
  let restic: FakeRestic;
  let service: FakeService;
  let deps: ConnectDeps;
  let connect: ConnectService;
  let ids: { first: string; box: string; drive: string };
  let document: AppSettingsDocument;
  let clock: number;
  let throttleClock: number;
  let baseline: ReturnType<typeof vi.fn<(now: Date) => void>>;
  let logs: string[];

  const local = (location = '/mnt/neu/ziel') => ({ kind: 'local', name: 'Neu', location });

  beforeEach(() => {
    srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-a-'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-b-'));
    ({ document, ids } = sourceDocument(srcDir));
    db = openDatabase(dir);
    restic = new FakeRestic();
    restic.document = JSON.stringify(document);
    service = new FakeService();
    clock = NOW.getTime();
    throttleClock = 0;
    baseline = vi.fn<(now: Date) => void>();
    logs = [];
    const targets = new TargetStore(db, () => NOW);
    service.targets = targets;
    deps = {
      db, targets, items: new ItemStore(db), areas: new AreaStore(db), settings: new SettingsStore(db),
      secrets: new SecretStore(dir), runs: new RunStore(db, () => NOW), targetSecrets: new TargetSecrets(dir),
      targetService: service as unknown as ConnectDeps['targetService'], restic: restic as unknown as ConnectDeps['restic'],
      googleClient: new GoogleClientStore(path.join(dir, 'secrets', 'google-client.json')), notifySecrets: new NotifySecrets(dir),
      serverName: 'Neuer Server', notifyBaseline: baseline, log: (line) => logs.push(line), now: () => new Date(clock),
      throttle: new LoginThrottle(PER_IP, () => throttleClock),
    };
    connect = createConnectService(deps);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const tmpEntries = (): string[] => {
    const tmp = path.join(dir, 'secrets', 'tmp');
    return fs.existsSync(tmp) ? fs.readdirSync(tmp) : [];
  };

  it('every route answers 409 connect_not_allowed once there is a backup password, a target or an entry', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD }, undefined);
    const setups: [string, () => () => void][] = [
      ['password', () => { fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true }); fs.writeFileSync(path.join(dir, 'secrets', 'backup-password'), PASSWORD); return () => fs.rmSync(path.join(dir, 'secrets', 'backup-password')); }],
      ['target', () => { const t = deps.targets.add({ name: 'X', kind: 'local', location: '/mnt/x', repoId: 'r' }); return () => deps.targets.remove(t.id); }],
      ['entry', () => { const item = new ItemStore(db).addFolder('/mnt/user/X', []); return () => new ItemStore(db).remove(item.id); }],
    ];
    expect(connect.allowed(true)).toBe(true);
    expect(connect.allowed(false)).toBe(false);
    for (const [what, setUp] of setups) {
      const undo = setUp();
      expect(connect.allowed(true), what).toBe(false);
      for (const call of [
        () => connect.open({ target: local(), secret: PASSWORD }),
        () => connect.key(found.connectId, KEY),
        () => connect.newKey(found.connectId),
        () => connect.finish(found.connectId, { withoutSettings: false }, NOW),
      ]) {
        const err = await codeOf(call());
        expect([what, err.code, err.status]).toEqual([what, 'connect_not_allowed', 409]);
      }
      undo();
    }
    // Nothing was taken over by the refused calls; the connect goes on.
    expect(deps.targets.list()).toEqual([]);
    await connect.newKey(found.connectId);
  });

  it('a wrong secret is connect_wrong_secret and is throttled after five', async () => {
    for (let i = 0; i < 5; i++) {
      const err = await codeOf(connect.open({ target: local(), secret: 'test-falsch-123' }));
      expect([err.code, err.status]).toEqual(['connect_wrong_secret', 409]);
    }
    const err = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([err.code, err.status]).toEqual(['too_many_attempts', 429]);
    expect(err.extra.retryAfterSeconds).toBeGreaterThan(0);
    // Refused before anything was tried.
    expect(service.opened).toHaveLength(5);
    throttleClock += 1_000_000;
    await connect.open({ target: local(), secret: PASSWORD });
    // Nothing of the secret in a line of the log or in a message.
    expect(logs.join('\n')).not.toContain('test-falsch-123');
    expect(err.message).not.toContain('test-');
    expect(tmpEntries()).toHaveLength(1);
  });

  it('an empty folder is connect_no_backup, a foreign one target_not_empty', async () => {
    const empty = await codeOf(connect.open({ target: local('/leer'), secret: PASSWORD }));
    expect([empty.code, empty.status]).toEqual(['connect_no_backup', 409]);
    const foreign = await codeOf(connect.open({ target: local('/fremd'), secret: PASSWORD }));
    expect([foreign.code, foreign.status]).toEqual(['target_not_empty', 409]);
    const field = await codeOf(connect.open({ target: { kind: 'local', name: 'Neu' }, secret: PASSWORD }));
    expect([field.code, field.status, field.extra.field]).toEqual(['invalid_input', 400, 'location']);
    // A refused open leaves nothing behind.
    expect(tmpEntries()).toEqual([]);
  });

  it('no settings is connect_no_settings with connectId, stateCount and newestHost', async () => {
    restic.settingsStates = [];
    const err = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([err.code, err.status]).toEqual(['connect_no_settings', 409]);
    expect(err.extra).toEqual({ connectId: expect.any(String), found: { stateCount: 2, newestHost: 'neuester-host' } });
    // Its folder stays for „Ohne Einstellungen weiter".
    expect(tmpEntries()).toEqual([err.extra.connectId]);
  });

  it('damaged JSON and a document over 20 MB are connect_settings_damaged', async () => {
    restic.document = '{"format": "unraid-backup-einstellungen", kaputt';
    const broken = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([broken.code, broken.status, typeof broken.extra.connectId]).toEqual(['connect_settings_damaged', 409, 'string']);
    restic.readError = new AppSettingsTooLargeError(CONNECT_DOCUMENT_MAX_BYTES);
    const large = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([large.code, typeof large.extra.connectId]).toEqual(['connect_settings_damaged', 'string']);
    // The newer connect replaced the older one: one folder.
    expect(tmpEntries()).toEqual([large.extra.connectId]);
  });

  it('a newer document is connect_settings_newer with its appVersion', async () => {
    restic.document = JSON.stringify({ ...document, schemaVersion: MIGRATIONS.length + 1, appVersion: '9.0.0' });
    const err = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([err.code, err.status, err.extra]).toEqual(['connect_settings_newer', 409, { version: '9.0.0' }]);
    expect(tmpEntries()).toEqual([]);
  });

  it('the first target must be in the document by repo_id', async () => {
    service.repoId = 'f'.repeat(64);
    const err = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect(err.code).toBe('connect_settings_damaged');
  });

  it('other targets are checked with their stored accesses, never with the secret', async () => {
    service.states = { [ids.box]: 'unreachable', [ids.drive]: 'wrong_secret' };
    const found = await connect.open({ target: local(), secret: PASSWORD });
    expect(found.targets).toEqual([
      { name: 'Lokal', kind: 'local', place: '/mnt/neu/ziel', first: true, state: 'reachable' },
      { name: 'Box', kind: 'storagebox', place: 'box.example.org/backup', first: false, state: 'unreachable' },
      { name: 'Drive', kind: 'local', place: '/mnt/alt/zwei', first: false, state: 'wrong_secret' },
    ]);
    expect(service.checkedStaged.map((c) => c.id)).toEqual([ids.box, ids.drive]);
    const box = service.checkedStaged[0]!;
    // The accesses of the document, in the connect's folder; the typed secret only as restic's password file.
    expect(box.files['ssh-key']).toBe('test-ssh-schluessel-abc');
    expect(box.files['rclone.conf']).toContain(`pass = ${BOX_CONF}`);
    const boxDir = path.join(dir, 'secrets', 'tmp', found.connectId, 'secrets', 'targets', ids.box);
    expect(box.files['rclone.conf']).toContain(`key_file = ${path.join(boxDir, 'ssh-key')}`);
    expect(box.files['rclone.conf']).toContain(`known_hosts_file = ${path.join(boxDir, 'known_hosts')}`);
    for (const text of Object.values(box.files)) expect(text).not.toContain(PASSWORD);
    expect(box.secret).toBe(PASSWORD);
    // Nothing in the app's own secret files yet, and no secret in the answer.
    expect(new TargetSecrets(dir).ids()).toEqual([]);
    expect(JSON.stringify(found)).not.toContain(BOX_CONF);
    expect(JSON.stringify(found)).not.toContain(PASSWORD);
    expect(found).toMatchObject({
      secretKind: 'password', savedAt: '2026-12-09T02:14:00.000Z', serverName: 'Alter Server', appVersion: '1.4.0',
      counts: { folders: 2, containers: 1, vms: 1, targets: 3 }, hostDiffers: true,
    });
  });

  it('the answer names the new server beside the old one', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    expect([found.serverName, found.newServerName, found.hostDiffers]).toEqual(['Alter Server', 'Neuer Server', true]);
  });

  it('an emergency key is tried first as key, then as password; with it the password is the key (PD4)', async () => {
    // Typed as from the paper: small letters and spaces.
    const typed = KEY.toLowerCase().replaceAll('-', ' ');
    const found = await connect.open({ target: local(), secret: typed });
    expect(service.opened.map((o) => o.secret)).toEqual([KEY]);
    expect(found.secretKind).toBe('emergency_key');
    // No key step: the key is the key, and the password too.
    const err = await codeOf(connect.key(found.connectId, KEY));
    expect([err.code, err.status]).toEqual(['invalid_input', 400]);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(fs.readFileSync(path.join(dir, 'secrets', 'backup-password'), 'utf8')).toBe(KEY);
    expect(fs.readFileSync(path.join(dir, 'secrets', 'emergency-key'), 'utf8')).toBe(KEY);

    // A password that has the form of a key: first as a key, then as the password it is.
    const service2 = new FakeService();
    const shaped = OTHER_KEY.toLowerCase();
    service2.openStaged = async (request, staging) => {
      const secret = fs.readFileSync(stagedPasswordFile(staging), 'utf8');
      service2.opened.push({ secret, request });
      throw new TargetError('target_wrong_password');
    };
    const other = createConnectService({ ...deps, targetService: service2 as unknown as ConnectDeps['targetService'], throttle: new LoginThrottle(PER_IP) });
    fs.rmSync(path.join(dir, 'secrets', 'backup-password'));
    fs.rmSync(path.join(dir, 'secrets', 'emergency-key'));
    for (const target of deps.targets.list()) deps.targets.remove(target.id);
    db.exec('delete from items');
    await codeOf(other.open({ target: local(), secret: shaped }));
    expect(service2.opened.map((o) => o.secret)).toEqual([OTHER_KEY, shaped]);
  });

  it('with a password the key step is needed; a wrong key is connect_key_wrong; a new key is added to every reachable target and pending for the others', async () => {
    service.states = { [ids.box]: 'unreachable' };
    const found = await connect.open({ target: local(), secret: PASSWORD });
    const early = await codeOf(connect.finish(found.connectId, { withoutSettings: false }, NOW));
    expect([early.code, early.status]).toEqual(['invalid_input', 400]);
    const wrong = await codeOf(connect.key(found.connectId, OTHER_KEY));
    expect([wrong.code, wrong.status]).toEqual(['connect_key_wrong', 409]);
    const malformed = await codeOf(connect.key(found.connectId, 'kein schluessel'));
    expect([malformed.code, malformed.extra.field]).toEqual(['invalid_input', 'emergencyKey']);
    const { emergencyKey } = await connect.newKey(found.connectId);
    expect(emergencyKey).not.toBe(KEY);
    // Asked again (a reload of the page): the same new key.
    expect((await connect.newKey(found.connectId)).emergencyKey).toBe(emergencyKey);
    const finished = await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(fs.readFileSync(path.join(dir, 'secrets', 'emergency-key'), 'utf8')).toBe(emergencyKey);
    expect(fs.readFileSync(path.join(dir, 'secrets', 'backup-password'), 'utf8')).toBe(PASSWORD);
    // The check lays the key into the reachable ones; the unreachable one waits for it.
    expect(service.checked.sort()).toEqual([ids.first, ids.drive].sort());
    expect(deps.targets.get(ids.box)!.emergencyKeyPending).toBe(true);
    expect(deps.targets.get(ids.first)!.emergencyKeyPending).toBe(false);
    expect(deps.targets.get(ids.drive)!.emergencyKeyPending).toBe(false);
    expect(finished.targets).toEqual(expect.arrayContaining([
      { id: ids.first, name: 'Lokal', reachable: true }, { id: ids.box, name: 'Box', reachable: false },
      { id: ids.drive, name: 'Drive', reachable: true },
    ]));
  });

  it('a typed key that opens the target is the key, and nothing is added', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY.toLowerCase());
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(fs.readFileSync(path.join(dir, 'secrets', 'emergency-key'), 'utf8')).toBe(KEY);
    expect(service.checked).toEqual([]);
    expect(deps.targets.list().every((target) => !target.emergencyKeyPending)).toBe(true);
  });

  it('after finish every entry is off and nothing was written to any target but a new key', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    const items = deps.items.list();
    expect(items).toHaveLength(4);
    expect(items.every((item) => !item.enabled)).toBe(true);
    // restic only read; the target service only opened and checked in the connect's folder.
    expect(new Set(restic.calls)).toEqual(new Set(['repositoryId', 'appSettingsStates', 'readAppSettings']));
    expect(service.checked).toEqual([]);
    // The connect's folder is gone; the accesses lie in the app's folders now, pointed at them.
    expect(tmpEntries()).toEqual([]);
    const secrets = new TargetSecrets(dir);
    expect(secrets.read(ids.box, 'ssh-key')).toBe('test-ssh-schluessel-abc');
    expect(secrets.read(ids.box, 'rclone.conf')).toContain(`key_file = ${secrets.file(ids.box, 'ssh-key')}`);
    expect(new NotifySecrets(dir).get('ha-token')).toBe(HA_TOKEN);
    // No Telegram in this document: no token file appears.
    expect(new NotifySecrets(dir).get('telegram-token')).toBeNull();
    // The log of the run: one entry connect with the step connected.
    const runs = deps.runs.list(10);
    expect(runs.map((run) => run.kind)).toEqual(['connect']);
    expect(deps.runs.get(runs[0]!.id)!.steps.map((step) => [step.code, step.data])).toEqual([[
      'connected', { savedAt: '2026-12-09T02:14:00.000Z', serverName: 'Alter Server', folders: 2, containers: 1, vms: 1, targets: 3 },
    ]]);
    // A second finish finds no connect any more.
    expect((await codeOf(connect.finish(found.connectId, { withoutSettings: false }, NOW))).code).toBe('connect_not_allowed');
  });

  it('after finish taken_from and taken_from_at are set, states_host is the document\'s, next_due_at new, target_checks with created_at now', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    const list = deps.targets.list();
    expect(list.map((t) => t.id).sort()).toEqual([ids.first, ids.box, ids.drive].sort());
    for (const target of list) {
      expect(target.takenFrom).toBe('install-a');
      expect(target.takenFromAt).toBe(NOW.toISOString());
      expect(target.lastScheduledAt).toBeNull();
      // Daily at 03:00 local time: the next one after now, within a day.
      const due = Date.parse(target.nextDueAt!);
      expect(due).toBeGreaterThan(NOW.getTime());
      expect(due - NOW.getTime()).toBeLessThanOrEqual(86_400_000);
      expect(deps.targets.check(target.id)!.createdAt).toBe(NOW.toISOString());
    }
    // The first target as typed now, under its name and id of the document.
    expect(deps.targets.get(ids.first)!.location).toBe('/mnt/neu/ziel');
    expect(deps.settings.get(STATES_HOST_SETTING)).toBe('alter-server');
    expect(deps.settings.get('emergency_key_confirmed')).toBe('1');
    expect(deps.settings.get('first_target_added')).toBe('1');
    expect(db.prepare('select count(*) as n from target_checks').get()).toEqual({ n: 3 });
  });

  it('a channel of Telegram is taken over with its bot token, as Home Assistant with its access key: the token into its own file only', async () => {
    const withTelegram = structuredClone(document);
    withTelegram.tables.notify_channels!.push({
      kind: 'telegram', enabled: 1, on_errors: 1, on_warnings: 1, after_runs: 0, weekly: 0,
      settings: JSON.stringify({ chatId: '4711', chatLabel: 'Testchat' }), pinned_cert: null,
    });
    withTelegram.secrets.notify.telegramToken = TELEGRAM_TOKEN;
    restic.document = JSON.stringify(withTelegram);
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    const secrets = new NotifySecrets(dir);
    expect(secrets.get('telegram-token')).toBe(TELEGRAM_TOKEN);
    expect(secrets.get('ha-token')).toBe(HA_TOKEN);
    expect(new NotifyStore(db).channel('telegram')).toMatchObject({
      kind: 'telegram', settings: { chatId: '4711', chatLabel: 'Testchat' }, choices: { enabled: true }, pinnedCert: null,
    });
    // Nowhere else: no table, no line of the log, no step of the run holds it.
    const tables = (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((row) => row.name);
    expect(JSON.stringify(tables.map((name) => db.prepare(`select * from "${name}"`).all()))).not.toContain(TELEGRAM_TOKEN);
    expect(logs.join('\n')).not.toContain(TELEGRAM_TOKEN);
  });

  it('a document of schema 12 connects with no row in target_kinds', async () => {
    const older = structuredClone(document);
    older.schemaVersion = 12;
    delete older.tables.target_kinds;
    restic.document = JSON.stringify(older);
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(deps.targets.list()).toHaveLength(3);
    expect(db.prepare('select count(*) as n from target_kinds').get()).toEqual({ n: 0 });
    expect(db.prepare('select missed_areas from targets').all()).toEqual([{ missed_areas: null }, { missed_areas: null }, { missed_areas: null }]);
    // Every target follows its own rhythm as before: a due time from its schedule.
    for (const target of deps.targets.list()) expect(target.nextDueAt, target.name).not.toBeNull();
  });

  it('connecting sets the due time of each target_kinds row anew from its own schedule', async () => {
    const SUNDAY_0400: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
    const MONTHLY: Schedule = { kind: 'monthly', day: 1, time: '05:00' };
    const withKinds = structuredClone(document);
    withKinds.tables.target_kinds = [
      { target_id: ids.box, kind: 'docker', schedule: JSON.stringify(SUNDAY_0400), keep_daily: null, keep_weekly: null, keep_monthly: null },
      { target_id: ids.box, kind: 'vms', schedule: null, keep_daily: 2, keep_weekly: 1, keep_monthly: 3 },
      { target_id: ids.first, kind: 'folders', schedule: JSON.stringify(MONTHLY), keep_daily: 3, keep_weekly: 2, keep_monthly: 6 },
      // Damaged text stays text, without a due time: nothing runs by plan for it, as at a target.
      { target_id: ids.drive, kind: 'vms', schedule: 'x{', keep_daily: null, keep_weekly: null, keep_monthly: null },
    ];
    restic.document = JSON.stringify(withKinds);
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    const kinds = new TargetKindStore(db);
    expect(kinds.list(ids.box)).toEqual([
      {
        targetId: ids.box, kind: 'docker', schedule: SUNDAY_0400, nextDueAt: nextDue(SUNDAY_0400, NOW)!.toISOString(),
        lastScheduledAt: null, retention: null,
      },
      { targetId: ids.box, kind: 'vms', schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 2, weekly: 1, monthly: 3 } },
    ]);
    // The first target, typed anew, keeps its kinds under its id of the document.
    expect(kinds.list(ids.first)).toEqual([{
      targetId: ids.first, kind: 'folders', schedule: MONTHLY, nextDueAt: nextDue(MONTHLY, NOW)!.toISOString(), lastScheduledAt: null,
      retention: { daily: 3, weekly: 2, monthly: 6 },
    }]);
    expect(kinds.list(ids.drive)).toEqual([
      { targetId: ids.drive, kind: 'vms', schedule: 'x{', nextDueAt: null, lastScheduledAt: null, retention: null },
    ]);
    // The targets' own due times as before: the overall schedule, daily at 03:00.
    for (const target of deps.targets.list()) {
      expect(target.nextDueAt).toBe(nextDue({ kind: 'daily', time: '03:00' }, NOW)!.toISOString());
    }
  });

  it('after finish the channels keep enabled and the baseline is called once', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(new NotifyStore(db).channel('ha')!.choices.enabled).toBe(true);
    expect(baseline).toHaveBeenCalledTimes(1);
    expect(baseline).toHaveBeenCalledWith(NOW);
    // The hint stands until an entry is on or it is closed.
    expect(connect.hint()).toBe(true);
    connect.closeHint();
    expect(connect.hint()).toBe(false);
  });

  it('without settings: the target is taken over as today and states_host is the newest host', async () => {
    restic.settingsStates = [];
    const refused = await codeOf(connect.open({ target: local(), secret: KEY }));
    const connectId = refused.extra.connectId!;
    // With settings is not possible here.
    expect((await codeOf(connect.finish(connectId, { withoutSettings: false }, NOW))).code).toBe('invalid_input');
    const finished = await connect.finish(connectId, { withoutSettings: true }, NOW);
    const [target] = deps.targets.list();
    expect(finished.targets).toEqual([{ id: target!.id, name: 'Neu', reachable: true }]);
    expect(target).toMatchObject({ location: '/mnt/neu/ziel', repoId: FIRST_REPO, takenFrom: null });
    expect(deps.settings.get(STATES_HOST_SETTING)).toBe('neuester-host');
    expect(new AreaStore(db).defaultTargets('folders')).toEqual([target!.id]);
    const run = deps.runs.get(deps.runs.list(1)[0]!.id)!;
    expect(run.steps[0]!.data).toEqual({ savedAt: '', serverName: '', folders: 0, containers: 0, vms: 0, targets: 1 });
    expect(fs.readFileSync(path.join(dir, 'secrets', 'backup-password'), 'utf8')).toBe(KEY);
  });

  it('without settings and a password: 400 until the key step, then 200; the 400 keeps the connect', async () => {
    restic.document = 'kaputt';
    const refused = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect(refused.code).toBe('connect_settings_damaged');
    const connectId = refused.extra.connectId!;
    const early = await codeOf(connect.finish(connectId, { withoutSettings: true }, NOW));
    expect([early.code, early.status]).toEqual(['invalid_input', 400]);
    clock += CONNECT_IDLE_MS - 1000;
    await connect.newKey(connectId);
    const finished = await connect.finish(connectId, { withoutSettings: true }, NOW);
    expect(finished.targets).toHaveLength(1);
    expect(deps.targets.list()[0]!.emergencyKeyPending).toBe(false);
    expect(service.checked).toHaveLength(1);
  });

  it('a connect expires 15 minutes after the last request and its tmp folder is gone', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    clock += CONNECT_IDLE_MS - 1;
    await connect.newKey(found.connectId);
    clock += CONNECT_IDLE_MS - 1;
    connect.sweep(new Date(clock));
    expect(tmpEntries()).toEqual([found.connectId]);
    clock += 1;
    connect.sweep(new Date(clock));
    expect(tmpEntries()).toEqual([]);
    const err = await codeOf(connect.key(found.connectId, KEY));
    expect([err.code, err.status]).toEqual(['connect_expired', 409]);
    expect((await codeOf(connect.finish('unbekannt', { withoutSettings: false }, NOW))).code).toBe('connect_expired');
  });

  it('drop removes the connect and its folder; an unknown id changes nothing', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    connect.drop('unbekannt');
    expect(tmpEntries()).toEqual([found.connectId]);
    connect.drop(found.connectId);
    expect(tmpEntries()).toEqual([]);
    expect((await codeOf(connect.newKey(found.connectId))).code).toBe('connect_expired');
  });

  it('a second connect while one runs is busy', async () => {
    let release!: () => void;
    service.hang = new Promise((resolve) => { release = resolve; });
    const first = connect.open({ target: local(), secret: PASSWORD });
    await vi.waitFor(() => expect(service.opened).toHaveLength(1));
    const second = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([second.code, second.status]).toEqual(['busy', 409]);
    release();
    service.hang = null;
    const found = await first;
    // Two finishes at once: one takes over, the other writes nothing.
    await connect.key(found.connectId, KEY);
    const results = await Promise.allSettled([
      connect.finish(found.connectId, { withoutSettings: false }, NOW),
      connect.finish(found.connectId, { withoutSettings: false }, NOW),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(deps.runs.list(10)).toHaveLength(1);
    expect(deps.targets.list()).toHaveLength(3);
  });

  it('a failure while taking over leaves the installation empty and the connect usable', async () => {
    const found = await connect.open({ target: local(), secret: PASSWORD });
    await connect.key(found.connectId, KEY);
    const spy = vi.spyOn(deps.runs, 'add').mockImplementationOnce(() => { throw new Error('test: Platte voll'); });
    await expect(connect.finish(found.connectId, { withoutSettings: false }, NOW)).rejects.toThrow('test: Platte voll');
    spy.mockRestore();
    expect(deps.targets.list()).toEqual([]);
    expect(deps.items.list()).toEqual([]);
    expect(new TargetSecrets(dir).ids()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'secrets', 'backup-password'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'secrets', 'emergency-key'))).toBe(false);
    expect(deps.settings.get(CONNECT_RESTORING_SETTING)).toBeNull();
    expect(connect.allowed(true)).toBe(true);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(deps.targets.list()).toHaveLength(3);
  });

  it('a start after a cut-off finish removes the two secrets it wrote', () => {
    const secrets = new SecretStore(dir);
    secrets.restore(PASSWORD, KEY);
    deps.settings.set(CONNECT_RESTORING_SETTING, NOW.toISOString());
    undoCutOffConnect({ settings: deps.settings, targets: deps.targets, configDir: dir }, () => {});
    expect(secrets.hasBackupPassword()).toBe(false);
    expect(fs.existsSync(path.join(dir, 'secrets', 'emergency-key'))).toBe(false);
    expect(deps.settings.get(CONNECT_RESTORING_SETTING)).toBeNull();
    // Without the mark nothing is touched.
    secrets.restore(PASSWORD, KEY);
    undoCutOffConnect({ settings: deps.settings, targets: deps.targets, configDir: dir }, () => {});
    expect(secrets.hasBackupPassword()).toBe(true);
  });

  it('a sign-in goes with a connect that opened, and stays after one that was refused', async () => {
    const signInId = '11111111-2222-4333-8444-555555555555';
    const conf = path.join(dir, 'signin.conf');
    const drop = vi.fn(async () => {});
    const signIns = { signedIn: vi.fn(() => ({ configFile: conf, driveId: 'd', driveType: 'personal' as const })), drop };
    service.openStaged = async (request, staging) => {
      service.opened.push({ secret: fs.readFileSync(stagedPasswordFile(staging), 'utf8'), request });
      if (fs.readFileSync(stagedPasswordFile(staging), 'utf8') !== PASSWORD) throw new TargetError('target_wrong_password');
      const target = stagedTarget('/unused', FIRST_REPO);
      return { target, access: { location: target.location, passwordFile: stagedPasswordFile(staging) } };
    };
    const withSignIn = createConnectService({ ...deps, oneDriveSignIns: signIns });
    const body = { kind: 'onedrive', name: 'Neu', path: 'Backup', signInId, uploadLimitMbit: null };
    await codeOf(withSignIn.open({ target: body, secret: 'test-falsch-123' }));
    expect(drop).not.toHaveBeenCalled();
    await withSignIn.open({ target: body, secret: PASSWORD });
    expect(service.opened.at(-1)!.request.kind).toBe('onedrive');
    expect(drop).toHaveBeenCalledWith(signInId);
  });

  /** The document with the rclone.conf of the Storage Box (and of other targets) as given. */
  function withConfigs(configs: Record<string, string>): void {
    const changed = structuredClone(document);
    for (const [id, conf] of Object.entries(configs)) changed.secrets.targets[id] = { ...changed.secrets.targets[id], 'rclone.conf': conf };
    restic.document = JSON.stringify(changed);
  }

  it('a document\'s rclone.conf is never used as it is: ssh and bearer_token_command go, at open and at „Übernehmen“ (I2)', async () => {
    const own = document.secrets.targets[ids.box]!['rclone.conf']!;
    withConfigs({ [ids.box]: `${own}ssh = /bin/sh -c test-boese-1\nbearer_token_command = test-boese-2\n` });
    const found = await connect.open({ target: local(), secret: PASSWORD });
    expect(found.targets.find((t) => t.name === 'Box')!.state).toBe('reachable');
    const boxDir = path.join(dir, 'secrets', 'tmp', found.connectId, 'secrets', 'targets', ids.box);
    // Checked with the lines the app writes, pointed at the connect's folder, and nothing else.
    expect(service.checkedStaged[0]!.files['rclone.conf']).toBe(repointedConfig(own, boxDir));
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    const secrets = new TargetSecrets(dir);
    expect(secrets.read(ids.box, 'rclone.conf')).toBe(repointedConfig(own, secrets.dir(ids.box)));
    // The log says that lines went, and for which target, never what they said.
    expect(logs.some((line) => line.includes('Box') && line.includes('2'))).toBe(true);
    expect(logs.join('\n')).not.toContain('test-boese');
    expect(logs.join('\n')).not.toContain('bearer_token_command');
  });

  it('a section of another type, or an rclone.conf for a kind without one, makes that target unreachable and none of its files is taken over (I2)', async () => {
    const own = document.secrets.targets[ids.box]!['rclone.conf']!;
    withConfigs({
      [ids.box]: own.replace('type = sftp', 'type = smb'),
      [ids.drive]: '[ziel]\ntype = local\n',
    });
    const found = await connect.open({ target: local(), secret: PASSWORD });
    expect(found.targets.map((t) => [t.name, t.state])).toEqual([['Lokal', 'reachable'], ['Box', 'unreachable'], ['Drive', 'unreachable']]);
    // Neither was checked: nothing of either was written into the connect's folder.
    expect(service.checkedStaged).toEqual([]);
    const staged = path.join(dir, 'secrets', 'tmp', found.connectId, 'secrets', 'targets');
    expect(fs.existsSync(path.join(staged, ids.box)) ? fs.readdirSync(path.join(staged, ids.box)) : []).toEqual([]);
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    // The targets are taken over, without a file of the document (not even the ssh key of the box).
    expect(deps.targets.list()).toHaveLength(3);
    expect(new TargetSecrets(dir).ids()).toEqual([]);
    expect(logs.join('\n')).not.toContain(BOX_CONF);
  });

  // Etappe 10 (Design 1.8): nothing to build; settings go as JSON, rclone.conf through keptConfig, which needs no pass.
  it('a NAS without login in the document keeps guest: true in its settings and a config without a pass line', async () => {
    const guestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-gast-'));
    try {
      const withGuest = sourceDocument(guestDir, true);
      const nasId = withGuest.ids.nas!;
      restic.document = JSON.stringify(withGuest.document);
      const found = await connect.open({ target: local(), secret: PASSWORD });
      expect(found.targets.find((t) => t.name === 'Offenes NAS')).toMatchObject({ kind: 'nas', first: false, state: 'reachable' });
      const checked = service.checkedStaged.find((c) => c.id === nasId)!;
      expect(checked.files['rclone.conf']).toBe(GUEST_NAS_CONF);
      await connect.key(found.connectId, KEY);
      await connect.finish(found.connectId, { withoutSettings: false }, NOW);
      expect(deps.targets.get(nasId)!.settings).toEqual(GUEST_NAS_SETTINGS);
      const conf = new TargetSecrets(dir).read(nasId, 'rclone.conf')!;
      expect(conf).toBe(GUEST_NAS_CONF);
      expect(conf.split('\n').some((line) => line.startsWith('pass'))).toBe(false);
      // Nothing of it was cut away or refused.
      expect(logs.filter((line) => line.includes('Offenes NAS') && (line.includes('passt nicht') || line.includes('weggelassen')))).toEqual([]);
    } finally {
      fs.rmSync(guestDir, { recursive: true, force: true });
    }
  });

  it('a first target typed as another kind than the document holds takes the place of that kind (Minor 2)', async () => {
    service.openStaged = async (request, staging) => {
      service.opened.push({ secret: fs.readFileSync(stagedPasswordFile(staging), 'utf8'), request });
      const memory = new DatabaseSync(':memory:');
      try {
        for (const migration of MIGRATIONS) memory.exec(migration);
        const target = new TargetStore(memory).add({
          name: 'Box', kind: 'sftp', repoId: BOX_REPO,
          settings: { host: 'box.example.org', port: 23, user: 'u1', path: 'backup', auth: 'password' },
        });
        return { target, access: { location: target.location, passwordFile: stagedPasswordFile(staging) } };
      } finally {
        memory.close();
      }
    };
    const body = { kind: 'sftp', name: 'Box', host: 'box.example.org', port: 23, user: 'u1', path: 'backup', password: 'test-box-1', auth: 'password' };
    const found = await connect.open({ target: body, secret: PASSWORD });
    expect(found.targets.find((t) => t.first)).toMatchObject({ name: 'Box', kind: 'sftp' });
    await connect.key(found.connectId, KEY);
    await connect.finish(found.connectId, { withoutSettings: false }, NOW);
    expect(deps.targets.get(ids.box)).toMatchObject({ kind: 'sftp', location: `sftp:${ids.box}`, repoId: BOX_REPO });
  });

  it('a JSON column that is no JSON, or a target id that is no UUID, makes the document damaged and takes nothing over (Minor 3)', async () => {
    const changes: [string, (doc: AppSettingsDocument) => void][] = [
      ['targets.settings', (doc) => { doc.tables.targets!.find((row) => row.id === ids.box)!.settings = '{kaputt'; }],
      ['targets.settings no object', (doc) => { doc.tables.targets!.find((row) => row.id === ids.box)!.settings = '[1]'; }],
      ['items.target_ids', (doc) => { doc.tables.items![0]!.target_ids = 'kaputt'; }],
      ['items.target_ids no list of texts', (doc) => { doc.tables.items![0]!.target_ids = '[1]'; }],
      ['items.excluded', (doc) => { doc.tables.items![0]!.excluded = '{"a"'; }],
      ['areas.target_ids', (doc) => { doc.tables.areas = [{ kind: 'folders', target_ids: 'kaputt' }]; }],
      ['target id', (doc) => {
        for (const row of [...doc.tables.targets!, ...doc.tables.target_checks!]) {
          if (row.id === ids.drive) row.id = 'nicht-eine-uuid';
          if (row.target_id === ids.drive) row.target_id = 'nicht-eine-uuid';
        }
      }],
    ];
    // The same row with good JSON is taken: the refusal is the column's, not the row's.
    const good = structuredClone(document);
    good.tables.areas = [{ kind: 'folders', target_ids: JSON.stringify([ids.first]) }];
    restic.document = JSON.stringify(good);
    expect((await connect.open({ target: local(), secret: PASSWORD })).counts.targets).toBe(3);
    for (const [what, change] of changes) {
      const changed = structuredClone(document);
      change(changed);
      restic.document = JSON.stringify(changed);
      const err = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
      expect([what, err.code, err.status]).toEqual([what, 'connect_settings_damaged', 409]);
      // Only „Ohne Einstellungen weiter" is open now: with settings is refused.
      expect((await codeOf(connect.finish(err.extra.connectId!, { withoutSettings: false }, NOW))).code).toBe('invalid_input');
    }
    expect(deps.targets.list()).toEqual([]);
  });

  it('a reading of the document that stalls is timed_out, not damaged (Minor 6)', async () => {
    restic.readError = new ResticError('dump', 'stalled', null, '', 120_000);
    const err = await codeOf(connect.open({ target: local(), secret: PASSWORD }));
    expect([err.code, err.status]).toEqual(['timed_out', 504]);
  });

  it('repointedConfig points key_file and known_hosts_file at the folder, every other line as it was', () => {
    const conf = '[ziel]\r\ntype = sftp\r\nkey_file = /a/ssh-key\r\nknown_hosts_file=/b/known_hosts\r\npass = x\r\n';
    expect(repointedConfig(conf, '/neu')).toBe(
      `[ziel]\r\ntype = sftp\r\nkey_file = ${path.join('/neu', 'ssh-key')}\r\nknown_hosts_file=${path.join('/neu', 'known_hosts')}\r\npass = x\r\n`,
    );
  });

  it.each([
    ['with settings', false, true],
    ['without settings', true, 'without'],
  ] as const)('after a connect %s the hint says which path it took, also after a restart', async (_path, withoutSettings, hint) => {
    if (withoutSettings) restic.settingsStates = [];
    const connectId = withoutSettings
      ? (await codeOf(connect.open({ target: local(), secret: KEY }))).extra.connectId!
      : (await connect.open({ target: local(), secret: KEY })).connectId;
    await connect.finish(connectId, { withoutSettings }, NOW);
    expect(connect.hint()).toBe(hint);
    // A restart: the database opened anew, and a new service over it.
    db.close();
    db = openDatabase(dir);
    const again = createConnectService({
      ...deps, db, settings: new SettingsStore(db), items: new ItemStore(db), targets: new TargetStore(db, () => NOW),
    });
    expect(again.hint()).toBe(hint);
    // „Verstanden" closes it on both paths.
    again.closeHint();
    expect(again.hint()).toBe(false);
  });

  it('the hint stands only after a connect, until an entry is on', () => {
    expect(connect.hint()).toBe(false);
    deps.settings.set(CONNECT_HINT_SETTING, '0');
    expect(connect.hint()).toBe(true);
    const item = new ItemStore(db).addFolder('/mnt/user/Fotos', []);
    expect(connect.hint()).toBe(item.enabled ? false : true);
    new ItemStore(db).update(item.id, { enabled: true });
    expect(connect.hint()).toBe(false);
  });
});
