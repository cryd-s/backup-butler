import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { DEMO_SECRET } from './docker/demo.ts';
import { FakeDocker } from './docker/fake.ts';
import { SuggestionCache } from './docker/suggestions.ts';
import { placesOfWhole, WHOLE_JOURNAL_KEY, WholeRefused } from './docker/whole-restore.ts';
import { SKIP_MARKER, writeSkipMarker } from './fs/paths.ts';
import { ContainerStore } from './store/containers.ts';
import { StoppedUnitStore } from './store/stopped-units.ts';
import { GoogleClientStore } from './google/client-store.ts';
import { TEST_CLIENT } from './rclone/test-google.test-helper.ts';
import { ResticClient } from './restic/client.ts';
import { testResticBinary } from './restic/test-binary.ts';
import { newFolderName } from './restore/paths.ts';
import {
  ConfigDirError, DatabaseCopyError, DataFolderNotOwnableError, DataFolderNotRootError, SchemaTooNewError, openDatabase,
} from './store/db.ts';
import { TargetSecrets } from './secrets/targets.ts';
import { RunStore } from './store/runs.ts';
import { SettingsStore } from './store/settings.ts';
import { TargetKindStore } from './store/target-kinds.ts';
import { type Target, TargetStore } from './store/targets.ts';
import type { AreaKind, Schedule } from './api-types.ts';
import { GoogleSignIns } from './targets/google-signins.ts';
import { OneDriveSignIns } from './targets/onedrive-signins.ts';
import { TargetService } from './targets/service.ts';
import { LOCKS_SUSPECT_MS, LOCKS_SUSPECT_SETTING } from './runs/runner.ts';
import { RunEvents } from './runs/events.ts';
import { AreaStore } from './store/areas.ts';
import { ItemStore } from './store/items.ts';
import { VmStore } from './store/vms.ts';
import { DEMO_UUIDS } from './vm/demo.ts';
import { FakeVm } from './vm/fake.ts';
import { settleVmWatchers, stopVmWatchers } from './vm/hold.ts';
import { VM_RESTORE_SETTING } from './vm/whole-restore.ts';
import {
  findWebDir, lateVmStep, markedOf, ownDataFolder, purgeExpiredSessions, purgeOldProtectedDays, purgeOldRuns, removeOrphanedTargetSecrets,
  shutDownInOrder, start, startupErrorText, vmRestoreOpen, waitAtMost,
} from './main.ts';
import { localDay, midnightBefore } from './overview/days.ts';
import { ProtectedDayStore } from './store/protected-days.ts';

// The real function, unless a test makes it fail once.
vi.mock('./fs/paths.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fs/paths.ts')>();
  return { ...actual, writeSkipMarker: vi.fn(actual.writeSkipMarker) };
});

// The demo's stand-in for Docker as main.ts makes it; a test may have containers off at the start (a crash left them so).
const demoDocker = vi.hoisted(() => ({ off: [] as string[], made: [] as import('./docker/fake.ts').FakeDocker[] }));
vi.mock('./docker/demo.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./docker/demo.ts')>();
  return {
    ...actual,
    createDemoDocker: (...args: Parameters<typeof actual.createDemoDocker>) => {
      const fake = actual.createDemoDocker(...args);
      // The stand-in has no way to be off from the start: its state is set as a crash would have left it.
      const inner = (fake as unknown as { containers: { name: string; state: string }[] }).containers;
      for (const name of demoDocker.off) inner.find((one) => one.name === name)!.state = 'exited';
      demoDocker.made.push(fake);
      return fake;
    },
  };
});

// The demo's stand-in for libvirt as main.ts makes it; a test may change it before the start goes on (a crash left a VM
// off, a pool of an earlier run is left over), and sees every stand-in made with the options main gave it.
const demoVm = vi.hoisted(() => ({
  prepare: null as ((fake: import('./vm/fake.ts').FakeVm) => void) | null,
  made: [] as { fake: import('./vm/fake.ts').FakeVm; options: Record<string, unknown> }[],
}));
vi.mock('./vm/demo.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./vm/demo.ts')>();
  return {
    ...actual,
    demoVms: (options: Parameters<typeof actual.demoVms>[0]) => {
      const fake = actual.demoVms(options);
      demoVm.prepare?.(fake);
      demoVm.made.push({ fake, options: options as unknown as Record<string, unknown> });
      return fake;
    },
  };
});

// The real class, which also records what the app's own construction gives it.
const signInDeps = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('./targets/onedrive-signins.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./targets/onedrive-signins.ts')>();
  class Recording extends actual.OneDriveSignIns {
    constructor(deps: ConstructorParameters<typeof actual.OneDriveSignIns>[0]) {
      super(deps);
      signInDeps.push(deps as unknown as Record<string, unknown>);
    }
  }
  return { ...actual, OneDriveSignIns: Recording };
});

// The same for the sign-ins at Google.
const googleSignInDeps = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('./targets/google-signins.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./targets/google-signins.ts')>();
  class Recording extends actual.GoogleSignIns {
    constructor(deps: ConstructorParameters<typeof actual.GoogleSignIns>[0]) {
      super(deps);
      googleSignInDeps.push(deps as unknown as Record<string, unknown>);
    }
  }
  return { ...actual, GoogleSignIns: Recording };
});

// The real queue and the real overview, which also record what the app's own construction gives them.
const copyWiring = vi.hoisted(() => ({ queue: [] as Record<string, unknown>[], overview: [] as Record<string, unknown>[] }));
vi.mock('./runs/queue.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runs/queue.ts')>();
  class Recording extends actual.RunQueue {
    constructor(deps: ConstructorParameters<typeof actual.RunQueue>[0]) {
      super(deps);
      copyWiring.queue.push(deps as unknown as Record<string, unknown>);
    }
  }
  return { ...actual, RunQueue: Recording };
});
vi.mock('./overview/real.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./overview/real.ts')>();
  return {
    ...actual,
    createRealOverview: (deps: Parameters<typeof actual.createRealOverview>[0]) => {
      copyWiring.overview.push(deps as unknown as Record<string, unknown>);
      return actual.createRealOverview(deps);
    },
  };
});

// The real service of „Zurückholen" of the app, which also records what the app's own construction gives it (Etappe 9, R16).
const restoreWiring = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('./app-restore/service.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./app-restore/service.ts')>();
  class Recording extends actual.RestoreService {
    constructor(deps: ConstructorParameters<typeof actual.RestoreService>[0]) {
      super(deps);
      restoreWiring.push(deps as unknown as Record<string, unknown>);
    }
  }
  return { ...actual, RestoreService: Recording };
});

// The real scheduler, which also records what the app's own construction gives it (Etappe 9, R1-M3: its targetKinds is
// optional for tests, so only this proves the app hands it the store).
const schedulerWiring = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('./schedule/scheduler.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./schedule/scheduler.ts')>();
  class Recording extends actual.Scheduler {
    constructor(deps: ConstructorParameters<typeof actual.Scheduler>[0]) {
      super(deps);
      schedulerWiring.push(deps as unknown as Record<string, unknown>);
    }
  }
  return { ...actual, Scheduler: Recording };
});

const OPEN = String.fromCodePoint(0x201e);
const CLOSE = String.fromCodePoint(0x201c);
/** The start text for a data folder of another owner with files in it, or with an entry of another owner. */
const notRootText = (dir: string) =>
  `Der Datenordner ${dir} oder etwas darin gehört nicht root. So startet die App nicht: ` +
  'Jemand könnte den Ordner oder Dateien darin ausgetauscht haben. Hast du nichts daran geändert, dann starte den ' +
  'Container nicht, bevor du weißt, wer in appdata schreiben kann. Hast du den Ordner selbst zurückgespielt oder ' +
  `seine Rechte geändert, zum Beispiel mit ${OPEN}Neue Berechtigungen${CLOSE} in Unraid, dann gib im Unraid-Terminal ein: ` +
  'chown -R root:root /mnt/user/appdata/backup-butler (heißt dein Datenordner noch unraid-backup oder liegt er woanders, ' +
  'dann dessen Pfad; er steht in der Vorlage des Containers bei /config) und starte den Container neu.';
/** The start text for an empty data folder of another owner that root cannot take over. */
const notOwnableText = (dir: string) =>
  `Der Datenordner ${dir} lässt sich nicht für root übernehmen. Auf diesem Dateisystem kann die App ihre Daten ` +
  'nicht schützen, deshalb startet sie hier nicht. Lege den Datenordner auf eine Platte oder Freigabe von Unraid, ' +
  'zum Beispiel unter appdata, und nicht auf eine Netzwerkfreigabe oder eine Platte mit FAT oder exFAT.';

/** Asks to create the account, with the code when one is given. */
function askForAccount(base: string, code?: string): Promise<Response> {
  return fetch(`${base}/api/setup/account`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ub-request': '1' },
    body: JSON.stringify({ username: 'chef', password: 'langes-passwort-1', ...(code === undefined ? {} : { code }) }),
  });
}

/** Creates the account and returns the cookie of its session. */
async function account(base: string, code?: string): Promise<string> {
  const res = await askForAccount(base, code);
  expect(res.status).toBe(201);
  return res.headers.get('set-cookie')!.split(';', 1)[0]!;
}

const CODE_LINE = /^Code für das Anlegen des Kontos: [0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

/** The codes the app wrote to the log so far, oldest first. */
function loggedCodes(logged: MockInstance<typeof console.log>): string[] {
  return logged.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith('Code für das Anlegen des Kontos'))
    .map((line) => {
      expect(line).toMatch(CODE_LINE);
      return line.slice(-9);
    });
}

/** The last code the app wrote to the log. */
function lastCode(logged: MockInstance<typeof console.log>): string {
  const code = loggedCodes(logged).at(-1);
  expect(code, 'no code in the log').toBeDefined();
  return code!;
}

/** Every file under `dir`, as bytes. */
function allFiles(dir: string): { file: string; bytes: Buffer }[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return { file, bytes: fs.readFileSync(file) };
    });
}

describe('main', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-main-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('starts and answers the health check', async () => {
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(s.port).toBeGreaterThan(0);
      const res = await fetch(`http://127.0.0.1:${s.port}/api/health`);
      expect(await res.json()).toMatchObject({ ok: true });
    } finally {
      await s.close();
    }
  });
  it('the queue of the app runs with copy: restic and target service give copy, listStates and withTwoTargets', async () => {
    copyWiring.queue.length = 0;
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(copyWiring.queue).toHaveLength(1);
      const deps = copyWiring.queue[0] as {
        restic: Record<string, unknown>; targetService: Record<string, unknown>; settings: unknown; copySizes: unknown;
      };
      expect(deps.restic.copy).toBeTypeOf('function');
      expect(deps.restic.listStates).toBeTypeOf('function');
      expect(deps.targetService.withTwoTargets).toBeTypeOf('function');
      expect(deps.settings).toBeDefined();
      expect(deps.copySizes).toBeDefined();
    } finally {
      await s.close();
    }
  });
  it('the overview of the app gives copiedFrom at every pair and copy at every container', { timeout: 60_000 }, async () => {
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const json = { 'content-type': 'application/json', 'x-ub-request': '1' };
      const created = await fetch(`${base}/api/setup/account`, {
        method: 'POST', headers: json, body: JSON.stringify({ username: 'chef', password: 'langes-passwort-1' }),
      });
      const cookie = created.headers.get('set-cookie')!.split(';', 1)[0]!;
      const password = await fetch(`${base}/api/setup/backup-password`, {
        method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ password: 'mein-backup-passwort' }),
      });
      expect(password.status).toBe(201);
      const target = await fetch(`${base}/api/targets`, {
        method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ name: 'Lokale Platte', location: path.join(tmp, 'mnt', 'ziel') }),
      });
      expect(target.status).toBe(201);
      const targetId: string = (await target.json()).id;
      const on = await fetch(`${base}/api/docker/containers/Nextcloud`, {
        method: 'PATCH', headers: { ...json, cookie }, body: JSON.stringify({ enabled: true, targetIds: [targetId] }),
      });
      expect(on.status).toBe(200);
      const overview = await (await fetch(`${base}/api/overview`, { headers: { cookie } })).json();
      type View = { name: string; pairs: Record<string, unknown>[]; copy?: unknown };
      const docker = overview.areas[1].items as View[];
      expect(docker.length).toBeGreaterThan(0);
      for (const item of docker) expect(item.copy, item.name).toBeDefined();
      const nextcloud = docker.find((item) => item.name === 'Nextcloud')!;
      expect(nextcloud.pairs.length).toBeGreaterThan(0);
      for (const pair of nextcloud.pairs) expect(pair).toHaveProperty('copiedFrom', null);
    } finally {
      await s.close();
    }
  });
  it('overview and run share one CopySizes', async () => {
    copyWiring.queue.length = 0;
    copyWiring.overview.length = 0;
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      const queue = copyWiring.queue[0] as { copySizes: unknown };
      const overview = copyWiring.overview[0] as { copy: { sizes: unknown } };
      expect(queue.copySizes).toBeDefined();
      expect(overview.copy.sizes).toBe(queue.copySizes);
    } finally {
      await s.close();
    }
  });
  it('the runner and the app restore get targetKinds', async () => {
    copyWiring.queue.length = 0;
    copyWiring.overview.length = 0;
    restoreWiring.length = 0;
    schedulerWiring.length = 0;
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      const queue = copyWiring.queue[0] as { targetKinds: TargetKindStore; targets: TargetStore; settings: SettingsStore };
      const overview = copyWiring.overview[0] as {
        targetKinds: unknown; copy: { schedule: (target: Target, kind: AreaKind) => Schedule | null };
      };
      expect(restoreWiring).toHaveLength(1);
      expect(schedulerWiring).toHaveLength(1);
      // ONE store of the kinds: the runs (forget), the preview of „Zurückholen", the overview and the scheduler (the
      // takts per kind) read the same rows.
      expect(queue.targetKinds).toBeInstanceOf(TargetKindStore);
      expect(restoreWiring[0]!.targetKinds).toBe(queue.targetKinds);
      expect(overview.targetKinds).toBe(queue.targetKinds);
      expect(schedulerWiring[0]!.targetKinds).toBe(queue.targetKinds);
      // The copies of the overview read the rhythm of the entry's kind in the target (Design 5, „sichert seltener als").
      const daily = { kind: 'daily', time: '03:00' } as const;
      const sundays: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
      queue.settings.set('default_schedule', JSON.stringify(daily));
      const added = queue.targets.add({ name: 'Lokale Platte', kind: 'local', location: path.join(tmp, 'ziel'), repoId: 'a'.repeat(64) });
      queue.targetKinds.set(added.id, 'docker', { schedule: sundays });
      const target = queue.targets.get(added.id)!;
      expect(overview.copy.schedule(target, 'docker')).toEqual(sundays);
      expect(overview.copy.schedule(target, 'folders')).toEqual(daily);
    } finally {
      await s.close();
    }
  });
  it('makes its sign-ins at Microsoft for the real Microsoft: no stand-in endpoints, no stand-in for rclone authorize', async () => {
    signInDeps.length = 0;
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(signInDeps).toHaveLength(1);
      const deps = signInDeps[0]!;
      // `endpoints` and `startAuthorize` exist only for tests; `times` too.
      expect(deps.endpoints ?? null).toBeNull();
      expect(deps.startAuthorize).toBeUndefined();
      expect(deps.times).toBeUndefined();
      expect(Object.keys(deps).sort()).toEqual(['binary', 'cacheDir', 'log', 'rclone', 'targetSecrets']);
    } finally {
      await s.close();
    }
  });

  it('checks a used OneDrive target daily through the app as main.ts builds it, also one backed up only by hand', async () => {
    // Without the wiring of connectionCheck and quiet the scheduler checks nothing, and the sign-in of a target backed up
    // only by hand would end after 90 days. The first tick runs inside scheduler.start(), before start() returns; the
    // app is quiet then (no run, nothing stopped), and a switched-on folder ticks the target (Design 5.2, 16).
    const id = randomUUID();
    const db = openDatabase(tmp);
    const targetStore = new TargetStore(db);
    targetStore.add({
      id, name: 'OneDrive', kind: 'onedrive', repoId: 'e'.repeat(64), signin: 'ok',
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    targetStore.setSchedule(id, { kind: 'manual' }, null);
    new ItemStore(db).addFolder(path.join(tmp, 'mnt', 'user', 'Dokumente'), [], [id]);
    db.close();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const checking = vi.spyOn(TargetService.prototype, 'check').mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(checking).toHaveBeenCalledWith(id);
    } finally {
      await s.close();
    }
  });

  it('an entry of the crash list nobody holds silences the daily check only for its first 30 minutes', async () => {
    // A container whose start Docker never answered stays on the list; after 30 minutes it is no run's work any more.
    const id = randomUUID();
    const env = {
      PORT: '0', CONFIG_DIR: tmp, DOCKER_SOCKET: path.join(tmp, 'docker-gibt-es-nicht.sock'), VIRSH_BIN: path.join(tmp, 'virsh-gibt-es-nicht'),
    };
    const stoppedAgo = (ms: number): void => {
      const db = openDatabase(tmp);
      db.prepare('delete from stopped_units').run();
      new StoppedUnitStore(db, () => new Date(Date.now() - ms))
        .add({ kind: 'container', unitId: 'c-nextcloud', name: 'Nextcloud', itemId: null, runId: 'lauf-alt', purpose: 'backup' });
      db.close();
    };
    const db = openDatabase(tmp);
    new TargetStore(db).add({
      id, name: 'OneDrive', kind: 'onedrive', repoId: 'e'.repeat(64), signin: 'ok',
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    new ItemStore(db).addFolder(path.join(tmp, 'mnt', 'user', 'Dokumente'), [], [id]);
    db.close();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const checking = vi.spyOn(TargetService.prototype, 'check').mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    stoppedAgo(5 * 60_000);
    let s = await start(env);
    try {
      expect(checking).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
    stoppedAgo(60 * 60_000);
    s = await start(env);
    try {
      expect(checking).toHaveBeenCalledWith(id);
    } finally {
      await s.close();
    }
  });

  it('gives the app its sign-ins at Microsoft and ends them when it stops', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const closing = vi.spyOn(OneDriveSignIns.prototype, 'close');
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      // A route of the sign-in answers through the real sign-ins: a sign-in nobody knows, never a missing dependency.
      const res = await fetch(`http://127.0.0.1:${s.port}/api/onedrive/signin/00000000-0000-4000-8000-000000000000/finish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie: await account(`http://127.0.0.1:${s.port}`, lastCode(logged)) },
        body: JSON.stringify({ address: 'http://localhost:53682/?code=x&state=y' }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: 'signin_not_found' } });
      expect(closing).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
    // A sign-in still running at the stop is ended with the app.
    expect(closing).toHaveBeenCalledTimes(1);
  });

  it('wires the sign-ins at Google and the Google client into the app', async () => {
    googleSignInDeps.length = 0;
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Every address anything in this process hands Node's fetch: the test's own requests to the app, and nothing else.
    const nodeFetch = globalThis.fetch;
    const fetching = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => nodeFetch(input, init));
    const closing = vi.spyOn(GoogleSignIns.prototype, 'close');
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      // As main.ts builds them: Google's own addresses and Node's fetch; `endpoints`, `fetchImpl` and `times` are a test's.
      expect(googleSignInDeps).toHaveLength(1);
      expect(Object.keys(googleSignInDeps[0]!).sort()).toEqual(['clients', 'log', 'targetSecrets']);
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base, lastCode(logged));
      // Without a client the sign-in answers before anything is asked of Google.
      const signIn = await fetch(`${base}/api/gdrive/signin`, { method: 'POST', headers: { 'x-ub-request': '1', cookie } });
      expect(signIn.status).toBe(409);
      expect(await signIn.json()).toEqual({ error: { code: 'gdrive_client_missing' } });
      expect(await (await fetch(`${base}/api/google-client`, { headers: { cookie } })).json()).toEqual({ clientId: null });
      // The store is secrets/google-client.json in the data folder, and the sign-ins read the same one.
      new GoogleClientStore(path.join(tmp, 'secrets', 'google-client.json')).set(TEST_CLIENT);
      expect(await (await fetch(`${base}/api/google-client`, { headers: { cookie } })).json()).toEqual({ clientId: TEST_CLIENT.clientId });
      expect((googleSignInDeps[0]!.clients as GoogleClientStore).get()).toEqual(TEST_CLIENT);
      expect(closing).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
    // Ended with the app.
    expect(closing).toHaveBeenCalledTimes(1);
    // No call into the network.
    const addresses = fetching.mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)));
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\//);
  });

  it('prepares the demo folder next to its data folder', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      // Etappe 8 (P7): the exclusive share exklusiv lies on the pool cache with Unraid's link mnt/user/exklusiv. A
      // machine that cannot make the link logs the line of the plan, and the entry is missing; the pool folder is there.
      const pool = path.join(tmp, 'mnt', 'cache', 'exklusiv');
      expect(fs.readdirSync(pool).sort()).toEqual(['Liste.txt', 'Notiz.txt']);
      const link = path.join(tmp, 'mnt', 'user', 'exklusiv');
      const cannot = 'Demo: Die exklusive Freigabe „exklusiv“ fehlt, weil dieses System keinen Verweis anlegen kann.';
      const said = logged.mock.calls.filter((call) => call.includes(cannot)).length;
      if (fs.lstatSync(link, { throwIfNoEntry: false }) !== undefined) {
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.realpathSync(link)).toBe(fs.realpathSync(pool));
        expect(said).toBe(0);
        expect(fs.readdirSync(path.join(tmp, 'mnt', 'user')).sort()).toEqual(['Dokumente', 'Fotos', 'Medien', 'appdata', 'exklusiv']);
      } else {
        expect(said).toBe(1);
        expect(fs.readdirSync(path.join(tmp, 'mnt', 'user')).sort()).toEqual(['Dokumente', 'Fotos', 'Medien', 'appdata']);
      }
      // The VMs' disks on a drive way.
      expect(fs.readdirSync(path.join(tmp, 'mnt', 'cache', 'domains')).sort()).toEqual(['Home Assistant', 'Stur', 'Ubuntu Server', 'Windows 11']);
      expect(fs.existsSync(path.join(tmp, 'config'))).toBe(true);
      expect(fs.existsSync(path.join(tmp, 'mnt', 'ziel'))).toBe(true);
    } finally {
      await s.close();
    }
  });
  it('shows the real folders beside the examples of docker and VMs in demo mode', async () => {
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const json = { 'content-type': 'application/json', 'x-ub-request': '1' };
      const account = await fetch(`${base}/api/setup/account`, {
        method: 'POST', headers: json, body: JSON.stringify({ username: 'chef', password: 'langes-passwort-1' }),
      });
      const cookie = account.headers.get('set-cookie')!.split(';', 1)[0]!;
      const docs = path.join(tmp, 'mnt', 'user', 'Dokumente');
      const added = await fetch(`${base}/api/items/folders`, {
        method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ path: docs, excluded: ['Downloads'] }),
      });
      expect(added.status).toBe(201);
      const overview = await (await fetch(`${base}/api/overview`, { headers: { cookie } })).json();
      expect(overview.areas.map((a: { items: { name: string }[] }) => a.items.map((i) => i.name))).toEqual([
        ['Dokumente'], ['MariaDB', 'Nextcloud', 'Paperless', 'Vaultwarden', 'unraid-backup'],
        ['Home Assistant', 'Stur', 'Ubuntu Server', 'Windows 11'],
      ]);
      // The VMs of the stand-in, as libvirt would show them; none has a row yet, the demo's libvirt answers.
      expect(overview.areas[2].vms).toMatchObject({ access: 'ok', legacyMount: false });
      expect(Object.fromEntries(overview.areas[2].items.map((i: { name: string; vm: { state: string } }) => [i.name, i.vm.state]))).toEqual({
        'Home Assistant': 'running', Stur: 'running', 'Ubuntu Server': 'off', 'Windows 11': 'running',
      });
      expect(overview.areas[0].items[0]).toMatchObject({ path: docs, subfolders: { selected: 3, total: 4 } });
      expect(overview.status).toEqual({
        health: 'idle', lastBackupAt: null, nextBackupAt: null, nextBackupTarget: null, nextBackupAreas: null, protectedBytes: 0, targetCount: 0,
        hasTargets: false,
        // One folder switched on and no target yet: the note of the setting-up (Design 2.3, 3.2).
        reasons: [{ code: 'setup_no_target', level: 'note', notify: false, areas: ['folders'], key: 'setup_no_target|-|-|-' }],
        pending: { folders: 0, containers: 0, vms: 0 }, idleNote: 'setup', firstUpload: null, yieldNote: null,
      });
      expect(overview.running).toBeNull();
    } finally {
      await s.close();
    }
  });
  it('refuses a target in memory outside the demo, and only there', async () => {
    /** Adds a target in `place` on an app that takes every folder for one in memory; returns the error code. */
    async function addInMemory(env: Record<string, string>, place: string): Promise<string> {
      const s = await start({ PORT: '0', RESTIC_BIN: path.join(tmp, 'restic-gibt-es-nicht'), ...env });
      try {
        const base = `http://127.0.0.1:${s.port}`;
        // The demo asks for no code and writes none.
        const cookie = await account(base, env.DEMO === undefined ? lastCode(logged) : undefined);
        const headers = { 'content-type': 'application/json', 'x-ub-request': '1', cookie };
        const password = await fetch(`${base}/api/setup/backup-password`, {
          method: 'POST', headers, body: JSON.stringify({ password: 'mein-backup-passwort' }),
        });
        expect(password.status).toBe(201);
        fs.mkdirSync(place, { recursive: true });
        const statfs = vi.spyOn(fsp, 'statfs').mockResolvedValue({ type: 0x01021994 } as Awaited<ReturnType<typeof fsp.statfs>>);
        const res = await fetch(`${base}/api/targets`, {
          method: 'POST', headers, body: JSON.stringify({ name: 'Lokale Platte', location: place }),
        });
        statfs.mockRestore();
        return (await res.json()).error.code;
      } finally {
        await s.close();
      }
    }
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const real = path.join(tmp, 'echt');
    expect(await addInMemory({ CONFIG_DIR: path.join(real, 'config'), DATA_ROOT: path.join(real, 'mnt') }, path.join(real, 'mnt', 'disks')))
      .toBe('target_not_on_disk');
    const demo = path.join(tmp, 'demo');
    // In the demo the folder check passes; restic, missing here, is next.
    expect(await addInMemory({ DEMO: '1', DEMO_DIR: demo }, path.join(demo, 'mnt', 'ziel'))).toBe('internal_error');
  });

  it('explains an unusable folder in German and names the cause', async () => {
    const file = path.join(tmp, 'file'); fs.writeFileSync(file, 'x');
    const err = await start({ PORT: '0', CONFIG_DIR: file }).catch((e) => e);
    expect(startupErrorText(err)).toBe(`Der Ordner ${file} lässt sich nicht nutzen. Prüfe in der Unraid-Vorlage, wohin /config zeigt und ob der Ordner beschreibbar ist.\nUrsache: ${(err.cause as Error).message}`);
  });
  it('names the cause when the database file is damaged', async () => {
    fs.writeFileSync(path.join(tmp, 'backup.db'), 'das ist keine Datenbank, sondern nur Text. '.repeat(20));
    const err = await start({ PORT: '0', CONFIG_DIR: tmp }).catch((e) => e);
    expect(err).toBeInstanceOf(ConfigDirError);
    expect(startupErrorText(err)).toBe(`Der Ordner ${tmp} lässt sich nicht nutzen. Prüfe in der Unraid-Vorlage, wohin /config zeigt und ob der Ordner beschreibbar ist.\nUrsache: file is not a database`);
  });
  it('explains an unusable folder in one line when there is no cause', () => {
    expect(startupErrorText(new ConfigDirError('/config', undefined))).toBe('Der Ordner /config lässt sich nicht nutzen. Prüfe in der Unraid-Vorlage, wohin /config zeigt und ob der Ordner beschreibbar ist.');
  });
  it('explains data from a newer version', () => {
    expect(startupErrorText(new SchemaTooNewError(3, 1))).toBe('Die Daten in /config stammen von einer neueren Version dieser App (Stand 3, bekannt 1). Nimm wieder das neuere Image. Es wurde nichts verändert.');
  });
  it('explains a copy of the database that could not be written before the upgrade', () => {
    expect(startupErrorText(new DatabaseCopyError('/config', '/config/backup.db.v2', new Error('ENOSPC'))))
      .toBe('Vor dem Umbau der Datenbank ließ sich keine Kopie der alten Datenbank schreiben. So startet die App nicht, damit der Weg zurück offen bleibt. Prüfe, ob im Datenordner /config noch Platz ist, und starte den Container neu.');
  });
  it('explains a data folder that does not belong to root, with the folder of a new and of an earlier installation', () => {
    const text = startupErrorText(new DataFolderNotRootError('/config'));
    expect(text).toBe(notRootText('/config'));
    // The command names the folder of the public template; the folder of an installation made before the new name
    // is named beside it, because the app sees /config only and cannot know the path on the server.
    expect(text).toContain('chown -R root:root /mnt/user/appdata/backup-butler (');
    expect(text).toContain('unraid-backup');
  });
  it('explains an invalid port in one German line', async () => {
    const err = await start({ PORT: 'abc', CONFIG_DIR: tmp }).catch((e) => e);
    expect(startupErrorText(err)).toBe('Einstellung ungültig: PORT muss eine ganze Zahl von 0 bis 65535 sein, ist aber "abc".');
  });
  it('returns null for an unknown error', () => { expect(startupErrorText(new Error('x'))).toBeNull(); });

  it('removes expired sessions on every tick', () => {
    let purged = 0;
    const lines: string[] = [];
    purgeExpiredSessions({ purgeExpired: () => ++purged }, (line) => lines.push(line));
    expect(purged).toBe(1);
    expect(lines).toEqual([]);
  });
  it('logs a failed purge by the error name only and keeps going', () => {
    const lines: string[] = [];
    const failing = {
      purgeExpired(): number {
        throw new TypeError('Token abc123 kaputt');
      },
    };
    expect(() => purgeExpiredSessions(failing, (line) => lines.push(line))).not.toThrow();
    expect(lines).toEqual(['Abgelaufene Sitzungen konnten nicht entfernt werden: TypeError']);
  });

  it('removes runs older than 90 days on every tick', () => {
    const asked: number[] = [];
    const lines: string[] = [];
    purgeOldRuns({ purgeOlderThan: (days) => asked.push(days) }, (line) => lines.push(line));
    expect(asked).toEqual([90]);
    expect(lines).toEqual([]);
  });
  it('logs a failed purge of runs by the error name only and keeps going', () => {
    const lines: string[] = [];
    const failing = {
      purgeOlderThan(): number {
        throw new TypeError('Lauf in /mnt/user/Privat kaputt');
      },
    };
    expect(() => purgeOldRuns(failing, (line) => lines.push(line))).not.toThrow();
    expect(lines).toEqual(['Alte Läufe konnten nicht entfernt werden: TypeError']);
  });

  // Etappe 11 (T7.3, T7.6, L7).
  describe('the history of the overview', () => {
    let savedZone: string | undefined;
    beforeEach(() => {
      savedZone = process.env.TZ;
      process.env.TZ = 'Europe/Berlin';
    });
    afterEach(() => {
      if (savedZone === undefined) delete process.env.TZ;
      else process.env.TZ = savedZone;
    });

    /** How many runs and how many rows of protected_days the database in `configDir` holds. */
    const counts = (configDir: string): { runs: number; days: number } => {
      const db = openDatabase(configDir);
      try {
        return {
          runs: (db.prepare('select count(*) as n from runs').get() as { n: number }).n,
          days: (db.prepare('select count(*) as n from protected_days').get() as { n: number }).n,
        };
      } finally {
        db.close();
      }
    };

    it('a start without DEMO but with DEMO_HISTORY=1 writes no run and no row into protected_days', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      for (const value of ['1', 'true']) {
        const s = await start({ PORT: '0', CONFIG_DIR: tmp, DEMO_HISTORY: value });
        await s.close();
        expect(counts(tmp)).toEqual({ runs: 0, days: 0 });
      }
    });

    it('a start with DEMO and DEMO_HISTORY writes the history once; a second start adds nothing', { timeout: 120_000 }, async () => {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      const configDir = path.join(tmp, 'config');
      // The demo without the switch: no history.
      let s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
      await s.close();
      expect(counts(configDir)).toEqual({ runs: 0, days: 0 });
      s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, DEMO_HISTORY: '1' });
      await s.close();
      expect(counts(configDir)).toEqual({ runs: 27, days: 29 });
      s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, DEMO_HISTORY: '1' });
      await s.close();
      expect(counts(configDir)).toEqual({ runs: 27, days: 29 });
      const said = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('Vorführung: Vorgeschichte'));
      expect(said).toEqual(['Vorführung: Vorgeschichte der letzten vier Wochen geschrieben.']);
    });

    it('the runner and the overview get protected_days and the run results (P13)', async () => {
      copyWiring.queue.length = 0;
      copyWiring.overview.length = 0;
      const s = await start({ PORT: '0', CONFIG_DIR: tmp });
      try {
        const queue = copyWiring.queue[0] as { protectedDays?: { record?: unknown }; runs: unknown };
        const overview = copyWiring.overview[0] as {
          runResults?: { backupResultsSince?: unknown }; protectedDays?: { since?: unknown }; runs: unknown;
        };
        expect(queue.protectedDays?.record).toBeTypeOf('function');
        expect(overview.protectedDays?.since).toBeTypeOf('function');
        expect(overview.runResults?.backupResultsSince).toBeTypeOf('function');
        // One store of the days for both, and the run results are the runs of the app.
        expect(overview.protectedDays).toBe(queue.protectedDays);
        expect(overview.runResults).toBe(queue.runs);
      } finally {
        await s.close();
      }
    });

    it('purgeOldProtectedDays removes what is older than 400 days and logs only the name of an error', () => {
      const now = new Date(2026, 11, 13, 12, 0);
      const db = openDatabase(tmp);
      try {
        const days = new ProtectedDayStore(db);
        for (const back of [401, 400, 399, 1]) days.record(localDay(midnightBefore(now, back)), back, now.toISOString());
        const lines: string[] = [];
        purgeOldProtectedDays(days, now, (line) => lines.push(line));
        expect(days.since('2000-01-01').map((row) => row.bytes)).toEqual([400, 399, 1]);
        // 400 calendar days before 13.12.2026, over the switches of the clock.
        expect(localDay(midnightBefore(now, 400))).toBe('2025-11-08');
        expect(lines).toEqual([]);
      } finally {
        db.close();
      }
      const lines: string[] = [];
      const failing = {
        purgeBefore(): number {
          throw new TypeError('Wert in /mnt/user/Privat kaputt');
        },
      };
      expect(() => purgeOldProtectedDays(failing, now, (line) => lines.push(line))).not.toThrow();
      expect(lines).toEqual(['Alte Werte der gesicherten Menge konnten nicht entfernt werden: TypeError']);
    });
  });

  it('marks a run that was open at the last stop as interrupted', async () => {
    const db = openDatabase(tmp);
    const id = new RunStore(db).add('manual', { kind: 'all' });
    db.close();
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base, lastCode(logged));
      const runs = await (await fetch(`${base}/api/runs`, { headers: { cookie } })).json();
      expect(runs).toMatchObject([{ id, result: 'interrupted', finishedAt: expect.any(String) }]);
      const run = await (await fetch(`${base}/api/runs/${id}`, { headers: { cookie } })).json();
      expect(run.steps.map((step: { code: string }) => step.code)).toEqual(['interrupted']);
    } finally {
      await s.close();
    }
  });
  it('notes for at most 30 minutes that a lock of a run open at the last stop may be left, and only then', async () => {
    const suspectUntil = (): string | null => {
      const db = openDatabase(tmp);
      try {
        return new SettingsStore(db).get(LOCKS_SUSPECT_SETTING);
      } finally {
        db.close();
      }
    };
    const clean = await start({ PORT: '0', CONFIG_DIR: tmp });
    await clean.close();
    expect(suspectUntil()).toBeNull();

    const db = openDatabase(tmp);
    new RunStore(db).add('manual', { kind: 'all' });
    db.close();
    const before = Date.now();
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    const after = Date.now();
    await s.close();
    const until = Date.parse(suspectUntil()!);
    expect(until).toBeGreaterThanOrEqual(before + LOCKS_SUSPECT_MS);
    expect(until).toBeLessThanOrEqual(after + LOCKS_SUSPECT_MS);
    expect(LOCKS_SUSPECT_MS).toBe(30 * 60_000);
  });
  it('marks a clean-up cut off by a stop as interrupted at the next start', async () => {
    const db = openDatabase(tmp);
    const id = new RunStore(db).add('manual', { kind: 'target', targetId: 'ziel-1' }, 'prune');
    db.close();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = Date.now();
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    await s.close();
    const after = openDatabase(tmp);
    try {
      expect(new RunStore(after).get(id)).toMatchObject({
        kind: 'prune', scope: { kind: 'target', targetId: 'ziel-1' }, result: 'interrupted', finishedAt: expect.any(String),
        steps: [{ itemName: null, level: 'warning', code: 'interrupted' }],
      });
      const until = Date.parse(new SettingsStore(after).get(LOCKS_SUSPECT_SETTING)!);
      expect(until).toBeGreaterThan(before);
      expect(until - Date.now()).toBeLessThanOrEqual(LOCKS_SUSPECT_MS);
    } finally {
      after.close();
    }
  });
  // M2 (final review): a download or a restore runs with --no-lock and leaves no lock; cut off, it opens no window in
  // which the next runs remove every lock and hold clean-ups back. It is still marked interrupted.
  it('opens the window of suspect locks only for a cut-off run of a kind that can leave a lock', async () => {
    const suspectUntil = (): string | null => {
      const db = openDatabase(tmp);
      try {
        return new SettingsStore(db).get(LOCKS_SUSPECT_SETTING);
      } finally {
        db.close();
      }
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = openDatabase(tmp);
    const store = new RunStore(db);
    const ids = [
      store.add('manual', { kind: 'item', itemId: 'i1' }, 'download'),
      store.add('manual', { kind: 'item', itemId: 'i1' }, 'restore'),
    ];
    db.close();
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    await s.close();
    expect(suspectUntil()).toBeNull();
    const after = openDatabase(tmp);
    try {
      for (const id of ids) expect(new RunStore(after).get(id)).toMatchObject({ result: 'interrupted' });
    } finally {
      after.close();
    }

    for (const kind of ['backup', 'delete', 'prune', 'delete_states'] as const) {
      const each = openDatabase(tmp);
      try {
        new SettingsStore(each).delete(LOCKS_SUSPECT_SETTING);
        new RunStore(each).add('manual', kind === 'backup' ? { kind: 'all' } : { kind: 'item', itemId: 'i1' }, kind);
      } finally {
        each.close();
      }
      const again = await start({ PORT: '0', CONFIG_DIR: tmp });
      await again.close();
      expect(suspectUntil(), kind).not.toBeNull();
    }
  });
  // Etappe 7, Design 4.5: a check takes an exclusive lock; one cut off may have left it.
  it("'check' is among the kinds whose cut-off run opens the window of suspect locks", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = openDatabase(tmp);
    const id = new RunStore(db).add('manual', { kind: 'target', targetId: 'ziel-1' }, 'check');
    db.close();
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    await s.close();
    const after = openDatabase(tmp);
    try {
      expect(new RunStore(after).get(id)).toMatchObject({ kind: 'check', result: 'interrupted' });
      expect(new SettingsStore(after).get(LOCKS_SUSPECT_SETTING)).not.toBeNull();
    } finally {
      after.close();
    }
  });
  // Etappe 7, Design 4.1, N8: what a check cut off by the last stop left in cache/check goes at the start.
  it('empties cache/check at the start of the app', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    openDatabase(tmp).close();
    const check = path.join(tmp, 'cache', 'check');
    fs.mkdirSync(path.join(check, 'rest'), { recursive: true });
    fs.writeFileSync(path.join(check, 'rest', 'paket'), 'test-rest');
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(fs.readdirSync(check)).toEqual([]);
    } finally {
      await s.close();
    }
  });
  // Etappe 7, Design 2.3, 4.4: every run gets the one saver of the app and restic with its check.
  it('the queue gets one saver of the settings and restic with check', async () => {
    copyWiring.queue.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(copyWiring.queue).toHaveLength(1);
      const deps = copyWiring.queue[0] as { appSettings?: { save?: unknown }; restic: Record<string, unknown> };
      expect(deps.appSettings?.save).toBeTypeOf('function');
      expect(deps.restic.check).toBeTypeOf('function');
    } finally {
      await s.close();
    }
  });
  it('a start after a connect cut off between its secrets and its database leaves the installation empty', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = openDatabase(tmp);
    new SettingsStore(db).set('connect_restoring', '2026-12-10T10:00:00.000Z');
    db.close();
    fs.mkdirSync(path.join(tmp, 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'secrets', 'backup-password'), 'test-passwort-123');
    fs.writeFileSync(path.join(tmp, 'secrets', 'emergency-key'), 'test-schluessel-abc');
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    await s.close();
    expect(fs.existsSync(path.join(tmp, 'secrets', 'backup-password'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'secrets', 'emergency-key'))).toBe(false);
  });
  // P9, Design 3.9 and 10: demo A backs up and saves its settings; demo B (DEMO_EMPTY, the same DEMO_DIR) is empty,
  // makes no samples, and connects to A's target. What the click-through of task 12 does, through main.ts.
  it('the empty demo connects to the target of the demo, and the demo saves its settings after a run', { timeout: 120_000 }, async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const resticBin = testResticBinary();
    const a = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: resticBin });
    const ziel = path.join(tmp, 'mnt', 'ziel');
    let emergencyKey: string;
    try {
      const base = `http://127.0.0.1:${a.port}`;
      const cookie = await account(base);
      const send = (url: string, body: object) => fetch(`${base}${url}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie }, body: JSON.stringify(body),
      });
      const password = await send('/api/setup/backup-password', { password: 'mein-backup-passwort' });
      emergencyKey = (await password.json()).emergencyKey;
      expect((await send('/api/targets', { name: 'Lokale Platte', location: ziel })).status).toBe(201);
      expect((await send('/api/items/folders', { path: path.join(tmp, 'mnt', 'user', 'Dokumente'), excluded: [] })).status).toBe(201);
      const runId = (await (await send('/api/runs', { scope: { kind: 'all' } })).json()).runId as string;
      await vi.waitFor(async () => {
        const run = await (await fetch(`${base}/api/runs/${runId}`, { headers: { cookie } })).json();
        expect(run.result).toBe('ok');
        expect(run.steps.map((step: { code: string }) => step.code)).toContain('app_settings_saved');
      }, { timeout: 60_000, interval: 100 });
      const [view] = await (await fetch(`${base}/api/targets`, { headers: { cookie } })).json();
      expect(view.appSettingsSavedAt).toEqual(expect.any(String));
    } finally {
      await a.close();
    }

    const b = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, DEMO_EMPTY: '1', RESTIC_BIN: resticBin });
    try {
      // Its own data folder below leer; no samples were made for it.
      expect(fs.existsSync(path.join(tmp, 'leer', 'config', 'backup.db'))).toBe(true);
      expect(fs.readdirSync(path.join(tmp, 'leer', 'templates-user'))).toEqual([]);
      const base = `http://127.0.0.1:${b.port}`;
      const cookie = await account(base);
      const send = (url: string, body: object) => fetch(`${base}${url}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie }, body: JSON.stringify(body),
      });
      const state = async () => (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
      expect(await state()).toMatchObject({ connectAllowed: true, connectHint: false, backupPasswordSet: false });
      const opened = await send('/api/setup/connect', { target: { kind: 'local', name: 'Lokale Platte', location: ziel }, secret: 'mein-backup-passwort' });
      expect(opened.status).toBe(200);
      const found = await opened.json();
      expect(found).toMatchObject({ secretKind: 'password', counts: { folders: 1, targets: 1 } });
      expect((await send(`/api/setup/connect/${found.connectId}/key`, { emergencyKey: emergencyKey! })).status).toBe(204);
      const finished = await send(`/api/setup/connect/${found.connectId}/finish`, {});
      expect(finished.status).toBe(200);
      expect(await state()).toMatchObject({ connectAllowed: false, connectHint: true, backupPasswordSet: true });
      const overview = await (await fetch(`${base}/api/overview`, { headers: { cookie } })).json();
      expect(JSON.stringify(overview)).toContain('Dokumente');
    } finally {
      await b.close();
    }
  });
  it('closes while a browser still listens', { timeout: 15_000 }, async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base, lastCode(logged));
      const res = await fetch(`${base}/api/events`, { headers: { cookie } });
      const reader = res.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: run\ndata: null\n\n');
      const began = Date.now();
      await s.close();
      expect(Date.now() - began).toBeLessThan(5000);
      expect((await reader.read()).done).toBe(true);
    } finally {
      await s.close();
    }
  });
  // 55 starts of the real restic: alone 35 to 58 seconds on the Windows machine, in a whole run (the workers share
  // the processor) it struck 90 seconds once (13.12.2026). A test must not depend on the speed of the machine.
  it('restores a file through the app as main.ts builds it', { timeout: 150_000 }, async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: testResticBinary() });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      // The demo asks for no code.
      const cookie = await account(base);
      const send = (method: 'POST', url: string, body: object) => fetch(`${base}${url}`, {
        method, headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie }, body: JSON.stringify(body),
      });
      const read = async (url: string) => (await fetch(`${base}${url}`, { headers: { cookie } })).json();
      /** Waits until the run has a result, and gives it. */
      const resultOf = async (runId: string): Promise<string> => {
        let result: string | null = null;
        await vi.waitFor(async () => {
          result = (await read(`/api/runs/${runId}`)).result;
          expect(result).not.toBeNull();
        }, { timeout: 50_000, interval: 100 });
        return result!;
      };
      expect((await send('POST', '/api/setup/backup-password', { password: 'mein-backup-passwort' })).status).toBe(201);
      const mnt = path.join(tmp, 'mnt');
      const target = await send('POST', '/api/targets', { name: 'Lokale Platte', location: path.join(mnt, 'ziel') });
      expect(target.status).toBe(201);
      const docs = path.join(mnt, 'user', 'Dokumente');
      const item = await send('POST', '/api/items/folders', { path: docs, excluded: [] });
      expect(item.status).toBe(201);
      const run = await send('POST', '/api/runs', { scope: { kind: 'all' } });
      expect(run.status).toBe(202);
      expect(await resultOf((await run.json()).runId)).toBe('ok');

      const targetId: string = (await target.json()).id;
      const folder = `/api/restore/targets/${targetId}/folders/${(await item.json()).id}`;
      const [state] = (await read(`${folder}/states`)).states as { id: string; time: string }[];
      const fotos = path.join(mnt, 'user', 'Fotos', '2024');
      const restore = await send('POST', `${folder}/states/${state!.id}/restore`, {
        paths: ['/liesmich.txt'], to: { kind: 'folder', path: fotos },
      });
      expect(restore.status).toBe(202);
      // A wire missing in main.ts (places, gate, restic of the restore) ends this run as an error.
      expect(await resultOf((await restore.json()).runId)).toBe('ok');
      const made = path.join(fotos, newFolderName('Dokumente', state!.time, 1));
      expect(fs.readdirSync(made)).toEqual(['liesmich.txt']);
      expect(fs.readFileSync(path.join(made, 'liesmich.txt'), 'utf8')).toBe(fs.readFileSync(path.join(docs, 'liesmich.txt'), 'utf8'));

      // What is kept is answered without the gate (B3): the list of states and every folder read before. So the probes
      // below read a folder never read, a new one each time, and the walk of the whole state into the index is held
      // until its lease is ended, so that it never answers one of them either.
      let probes = 0;
      const probe = () => fetch(`${base}${folder}/states/${state!.id}/entries?path=${encodeURIComponent(`/nie-gelesen-${++probes}`)}`, {
        headers: { cookie },
      });
      vi.spyOn(ResticClient.prototype, 'walkState').mockImplementation(async (_repo, _id, _onNode, signal) => {
        await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
        throw signal?.reason ?? new Error('aborted');
      });
      // Q5: the routes read through the one gate the queue closes. A read at the target is held open (its restic does
      // not answer yet) ...
      const listStates = ResticClient.prototype.listStates;
      const hold = Promise.withResolvers<void>();
      const held = vi.spyOn(ResticClient.prototype, 'listStates').mockImplementationOnce(async function (this: ResticClient, ...args) {
        await hold.promise;
        return listStates.apply(this, args);
      });
      const former = fetch(`${base}/api/restore/targets/${targetId}/former`, { headers: { cookie } });
      await vi.waitFor(() => expect(held).toHaveBeenCalled(), { timeout: 10_000, interval: 20 });
      // ... „Jetzt aufräumen" closes the gate of the target through the queue and waits for that read; meanwhile a read
      // of a restore route is turned away. Without the gate in the queue, or with another one there, it would pass.
      const prune = send('POST', `/api/targets/${targetId}/prune`, {});
      await vi.waitFor(async () => {
        const busy = await probe();
        expect(busy.status).toBe(409);
        expect(await busy.json()).toEqual({ error: { code: 'target_busy', targetName: 'Lokale Platte' } });
      }, { timeout: 10_000, interval: 50 });
      hold.resolve();
      expect((await former).status).toBe(200);
      expect((await prune).status).toBe(202);
      // Once the work has ended, the gate is open again.
      await vi.waitFor(async () => {
        expect((await probe()).status).not.toBe(409);
      }, { timeout: 30_000, interval: 100 });

      // „Stände löschen" closes the gate the app was built with, and the reads go through the same: again a read is
      // held open, the deletion waits for it, and meanwhile a read of a restore route is turned away.
      const states = (await read(`${folder}/states`)).states as { id: string }[];
      const holdAgain = Promise.withResolvers<void>();
      const heldAgain = vi.spyOn(ResticClient.prototype, 'listStates').mockImplementationOnce(async function (this: ResticClient, ...args) {
        await holdAgain.promise;
        return listStates.apply(this, args);
      });
      const formerAgain = fetch(`${base}/api/restore/targets/${targetId}/former`, { headers: { cookie } });
      await vi.waitFor(() => expect(heldAgain).toHaveBeenCalled(), { timeout: 10_000, interval: 20 });
      const deletion = send('POST', `${folder}/states/delete`, {
        stateIds: states.map((one) => one.id), name: 'Dokumente', password: 'langes-passwort-1', emptyConfirmed: true,
      });
      await vi.waitFor(async () => {
        const busy = await probe();
        expect(busy.status).toBe(409);
        expect(await busy.json()).toEqual({ error: { code: 'target_busy', targetName: 'Lokale Platte' } });
      }, { timeout: 10_000, interval: 50 });
      holdAgain.resolve();
      expect((await formerAgain).status).toBe(200);
      const deleted = await deletion;
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ deleted: states.length, remaining: 0, spaceFreedBy: 'next_run' });
      expect((await read(`${folder}/states`)).states).toEqual([]);
    } finally {
      await s.close();
    }
  });
  it('stops once when asked to stop twice', async () => {
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    // Closing the database a second time would throw.
    await expect(Promise.all([s.close(), s.close()])).resolves.toEqual([undefined, undefined]);
    await expect(s.close()).resolves.toBeUndefined();
  });
  it('writes a code for creating the account to its log while there is no account, and keeps it out of every file', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    let code = '';
    try {
      const codeLines = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('Code für das Anlegen'));
      expect(codeLines).toHaveLength(1);
      expect(codeLines[0]).toMatch(CODE_LINE);
      code = lastCode(logged);
      // R6: directly after it, the same code once more in English (the English page quotes this line).
      const all = logged.mock.calls.map(([line]) => String(line));
      const at = all.indexOf(codeLines[0]!);
      expect(all[at + 1]).toBe(`Code for creating the account: ${code}`);
      expect(all.filter((line) => line.startsWith('Code for creating the account'))).toHaveLength(1);
      const base = `http://127.0.0.1:${s.port}`;
      const without = await askForAccount(base);
      expect(without.status).toBe(403);
      expect(await without.json()).toEqual({ error: { code: 'setup_code_wrong' } });
      await account(base, code);
      // While the app runs, the write-ahead log holds the newest rows.
      expect(allFiles(tmp).map(({ file }) => path.basename(file))).toContain('backup.db-wal');
      for (const { file, bytes } of allFiles(tmp)) {
        for (const spelled of [code, code.replace('-', '')]) expect(bytes.includes(spelled), file).toBe(false);
      }
    } finally {
      await s.close();
    }
    for (const { file, bytes } of allFiles(tmp)) {
      for (const spelled of [code, code.replace('-', '')]) expect(bytes.includes(spelled), file).toBe(false);
    }
    // The German line and, since stage 14 (R6), the English one: the code is in the log twice and nowhere else.
    expect(logged.mock.calls.filter(([line]) => String(line).includes(code))).toHaveLength(2);

    // With the account there is no code.
    logged.mockClear();
    const again = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(loggedCodes(logged)).toEqual([]);
      const res = await askForAccount(`http://127.0.0.1:${again.port}`, code);
      expect(res.status).toBe(409);
    } finally {
      await again.close();
    }

    // After a reset there is one again, a new one.
    logged.mockClear();
    const reset = await start({ PORT: '0', CONFIG_DIR: tmp, RESET_LOGIN: 'neu-1' });
    try {
      const codes = loggedCodes(logged);
      expect(codes).toHaveLength(1);
      expect(codes[0]).not.toBe(code);
      const base = `http://127.0.0.1:${reset.port}`;
      expect((await askForAccount(base, code)).status).toBe(403);
      await account(base, codes[0]);
    } finally {
      await reset.close();
    }
  });
  it('makes a new code on each start without an account', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (let i = 0; i < 2; i++) await (await start({ PORT: '0', CONFIG_DIR: tmp })).close();
    const codes = loggedCodes(logged);
    expect(codes).toHaveLength(2);
    expect(codes[0]).not.toBe(codes[1]);
  });
  it('asks for no code in the demo and writes none', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      expect(logged.mock.calls.filter(([line]) => String(line).includes('Code für das Anlegen'))).toEqual([]);
      const base = `http://127.0.0.1:${s.port}`;
      expect(await (await fetch(`${base}/api/state`)).json()).toMatchObject({ demo: true, setupCodeNeeded: false });
      await account(base);
    } finally {
      await s.close();
    }
  });
  it('waits at most the given time', async () => {
    expect(await waitAtMost(Promise.resolve(), 1000)).toBe(true);
    expect(await waitAtMost(new Promise(() => {}), 20)).toBe(false);
  });
  it('marks its own data folder', async () => {
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(fs.existsSync(path.join(tmp, SKIP_MARKER))).toBe(true);
    } finally {
      await s.close();
    }
  });
  it('starts all the same when its data folder cannot be marked, and logs only the name', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(writeSkipMarker).mockImplementationOnce(() => {
      throw Object.assign(new Error(`EROFS: read-only file system, open '${path.join(tmp, SKIP_MARKER)}'`), { code: 'EROFS' });
    });
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      const health = await fetch(`http://127.0.0.1:${s.port}/api/health`);
      expect(await health.json()).toMatchObject({ ok: true });
      expect(logged.mock.calls.map(([line]) => line)).toContain('Markierung im Datenordner nicht möglich: Error');
      expect(fs.existsSync(path.join(tmp, SKIP_MARKER))).toBe(false);
    } finally {
      await s.close();
    }
  });

  it('refuses to start as root when its empty data folder cannot be taken over, and makes nothing in it', async () => {
    // Not root here: getuid, stat and chown are faked.
    const realGetuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    Object.defineProperty(process, 'getuid', { value: () => 0, configurable: true, writable: true });
    try {
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      const realStat = fs.statSync;
      const sameAsTmp = (p: unknown) => path.resolve(String(p)) === path.resolve(tmp);
      vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
        const stats = realStat(p, options);
        return stats && sameAsTmp(p) ? Object.assign(stats, { uid: 99, gid: 100 }) : stats;
      }) as typeof fs.statSync);
      const chown = vi.spyOn(fs, 'chownSync').mockImplementation((p) => {
        throw Object.assign(new Error(`EPERM: operation not permitted, chown '${String(p)}'`), { code: 'EPERM' });
      });
      const err = await start({ PORT: '0', CONFIG_DIR: tmp }).catch((e) => e);
      if (typeof err?.close === 'function') await err.close(); // started after all: close before the checks fail
      expect(err).toBeInstanceOf(DataFolderNotOwnableError);
      expect(startupErrorText(err)).toBe(notOwnableText(tmp));
      expect(chown.mock.calls).toEqual([[tmp, 0, 0]]);
      const lines = logged.mock.calls.map(([line]) => String(line));
      expect(lines.filter((line) => line.startsWith('Code für das Anlegen'))).toEqual([]);
      expect(lines.filter((line) => line.startsWith('Backup läuft auf Port'))).toEqual([]);
      // No database, no marker: the next start finds the same empty folder.
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      if (realGetuid) Object.defineProperty(process, 'getuid', realGetuid);
      else delete (process as { getuid?: unknown }).getuid;
    }
  });

  it('finds web/dist at the repository root from the source and from the build', () => {
    const from = ['server/src/main.ts', 'server/dist/main.js'].map((file) => pathToFileURL(path.join(tmp, file)).href);
    const dist = path.join(tmp, 'web', 'dist');
    for (const url of from) expect(findWebDir(url), 'no folder').toBeNull();
    fs.mkdirSync(dist, { recursive: true });
    for (const url of from) expect(findWebDir(url), 'folder without index.html').toBeNull();
    fs.writeFileSync(path.join(dist, 'index.html'), '<html>APP</html>');
    for (const url of from) expect(findWebDir(url)).toBe(dist);
  });
  it('serves the page from WEB_DIR', async () => {
    const web = path.join(tmp, 'web');
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'index.html'), '<html>APP</html>');
    const s = await start({ PORT: '0', CONFIG_DIR: path.join(tmp, 'config'), WEB_DIR: web });
    try {
      const page = await fetch(`http://127.0.0.1:${s.port}/protokoll`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('APP');
      const health = await fetch(`http://127.0.0.1:${s.port}/api/health`);
      expect(await health.json()).toMatchObject({ ok: true });
    } finally {
      await s.close();
    }
  });
});

// „Ganzen Container zurückspielen“ and the rest of 4c/4d as main.ts wires them (task 15): the undo before the crash
// list, the suggestions, the check, the order, and the app's own data folder among the marked places.
describe('the whole container as main.ts wires it', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-main-whole-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    demoDocker.off = [];
    demoDocker.made = [];
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** The id the demo's stand-in gives Nextcloud (its first container). */
  const NEXTCLOUD_ID = createHash('sha256').update('fake-container-1').digest('hex');
  const ASIDE = '.alt-2026-12-03-0300';

  /**
   * The demo's data folder after a crash of a whole restore of Nextcloud: its entry, its crash-list entry (the crashed
   * run stopped it), Paperless needing it, and the journal in `phase`. `aside`: the old data under its aside name, with
   * a file to know it by.
   */
  function crashed(phase: 'aside' | 'deleted'): { nc: string; aside: string } {
    const nc = path.join(tmp, 'mnt', 'user', 'appdata', 'Nextcloud');
    const aside = `${nc}${ASIDE}`;
    const db = openDatabase(path.join(tmp, 'config'));
    try {
      const containers = new ContainerStore(db);
      const itemId = containers.ensureItem('Nextcloud').id;
      containers.setNeedsByName('Paperless', ['Nextcloud']);
      new StoppedUnitStore(db).add({ kind: 'container', unitId: NEXTCLOUD_ID, name: 'Nextcloud', itemId, runId: 'lauf-alt', purpose: 'restore' });
      let setAsideId: string | null = null;
      if (phase === 'aside') {
        fs.mkdirSync(aside, { recursive: true });
        fs.writeFileSync(path.join(aside, 'die-alten-daten.txt'), 'alt');
        setAsideId = containers.addSetAside({ itemId, path: aside, originalPath: nc });
      }
      new SettingsStore(db).set(WHOLE_JOURNAL_KEY, JSON.stringify({
        runId: 'lauf-alt', itemId, name: 'Nextcloud', noCopy: phase === 'deleted',
        entries: [{ original: nc, type: 'dir', aside, setAsideId, phase }],
      }));
    } finally {
      db.close();
    }
    return { nc, aside };
  }

  /** Reads the database of the demo after the app has closed. */
  function afterwards<T>(read: (db: ReturnType<typeof openDatabase>) => T): T {
    const db = openDatabase(path.join(tmp, 'config'));
    try {
      return read(db);
    } finally {
      db.close();
    }
  }

  it('undo runs before recovery: a journal in phase aside is renamed back before the crash list starts the container', { timeout: 60_000 }, async () => {
    const { nc, aside } = crashed('aside');
    demoDocker.off = ['Nextcloud'];
    const order: string[] = [];
    const rename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === nc) order.push('zurückbenannt');
      return rename(from, to);
    });
    const startOf = FakeDocker.prototype.start;
    vi.spyOn(FakeDocker.prototype, 'start').mockImplementation(async function (this: FakeDocker, id, options) {
      if (id === NEXTCLOUD_ID) order.push('gestartet');
      return startOf.call(this, id, options);
    });
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      // The start waits for the first pass over the crash list: by now the container runs again, on its old data.
      expect(order).toEqual(['zurückbenannt', 'gestartet']);
      const fake = demoDocker.made[0]!;
      expect(fake.stateOf('Nextcloud')).toBe('running');
      expect(fs.readFileSync(path.join(nc, 'die-alten-daten.txt'), 'utf8')).toBe('alt');
      expect(fs.existsSync(aside)).toBe(false);
      // The demo made the folder anew at its start (its example files): that goes aside as unfinished, never deleted.
      const unfinished = fs.readdirSync(path.dirname(nc)).filter((name) => name.startsWith('Nextcloud.unvollstaendig-'));
      expect(unfinished).toHaveLength(1);
      expect(fs.readdirSync(path.join(path.dirname(nc), unfinished[0]!)).sort()).toEqual(['beispiel-1.txt', 'beispiel-2.txt']);
    } finally {
      await s.close();
    }
    afterwards((db) => {
      expect(new SettingsStore(db).get(WHOLE_JOURNAL_KEY)).toBeNull();
      expect(new StoppedUnitStore(db).list()).toEqual([]);
      const runs = new RunStore(db);
      const recovery = runs.list(10).filter((run) => run.kind === 'recovery');
      expect(recovery.flatMap((run) => runs.get(run.id)!.steps.map((step) => step.code)).sort())
        .toEqual(['container_restarted_after_crash', 'whole_restore_partial_aside', 'whole_restore_undone']);
    });
  });

  it('a journal with deleted keeps the container off and writes a recovery run', { timeout: 60_000 }, async () => {
    crashed('deleted');
    demoDocker.off = ['Nextcloud'];
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      const fake = demoDocker.made[0]!;
      expect(fake.stateOf('Nextcloud')).toBe('exited');
      expect(fake.calls.filter((call) => call.op === 'start')).toEqual([]);
    } finally {
      await s.close();
    }
    afterwards((db) => {
      expect(new SettingsStore(db).get(WHOLE_JOURNAL_KEY)).toBeNull();
      expect(new StoppedUnitStore(db).list()).toEqual([]);
      const runs = new RunStore(db);
      const recovery = runs.list(10).filter((run) => run.kind === 'recovery');
      expect(recovery).toHaveLength(1);
      expect(recovery[0]).toMatchObject({ result: 'error', trigger: 'resume' });
      // Paperless needs it, but runs (the demo starts every container): only what is off now is named.
      expect(runs.get(recovery[0]!.id)!.steps.find((step) => step.code === 'whole_restore_left_off'))
        .toMatchObject({ level: 'error', itemName: 'Nextcloud', data: { names: 'Nextcloud' } });
    });
  });

  it('demo: suggestions for Nextcloud and Paperless needing MariaDB; the demo secret in no answer', { timeout: 60_000 }, async () => {
    const seen = vi.spyOn(SuggestionCache.prototype, 'seenHost');
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base);
      const bodies: string[] = [];
      const read = async (url: string) => {
        const res = await fetch(`${base}${url}`, { headers: { cookie } });
        expect(res.status).toBe(200);
        const text = await res.text();
        bodies.push(text);
        return JSON.parse(text);
      };
      // A suggestion needs an entry on one side: MariaDB gets one (its wait set, nothing switched on).
      const made = await fetch(`${base}/api/docker/containers/MariaDB`, {
        method: 'PATCH', headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie }, body: JSON.stringify({ stopWaitSeconds: 30 }),
      });
      expect(made.status).toBe(200);
      bodies.push(await made.text());
      const { suggestions } = await read('/api/docker/suggestions');
      expect(suggestions).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Nextcloud', needs: 'MariaDB', reason: 'env', variable: 'MYSQL_HOST' }),
        expect.objectContaining({ name: 'Paperless', needs: 'MariaDB', reason: 'env', variable: 'PAPERLESS_DBHOST' }),
      ]));
      // The overview counts them, from the memory of the cache, and tells it the host the owner came by.
      seen.mockClear();
      await vi.waitFor(async () => {
        const overview = await read('/api/overview');
        expect(overview.areas.find((area: { kind: string }) => area.kind === 'docker').docker.suggestions).toBeGreaterThanOrEqual(2);
      }, { timeout: 10_000, interval: 100 });
      expect(seen).toHaveBeenCalledWith('127.0.0.1');
      for (const body of bodies) expect(body).not.toContain(DEMO_SECRET);
    } finally {
      await s.close();
    }
    for (const { bytes } of allFiles(path.join(tmp, 'config'))) expect(bytes.includes(DEMO_SECRET)).toBe(false);
  });

  it('demo: whole check of Nextcloud shows templateMissing', { timeout: 120_000 }, async () => {
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: testResticBinary() });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base);
      const send = (method: 'POST' | 'PATCH', url: string, body: object) => fetch(`${base}${url}`, {
        method, headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie }, body: JSON.stringify(body),
      });
      const read = async (url: string) => (await fetch(`${base}${url}`, { headers: { cookie } })).json();
      const resultOf = async (runId: string): Promise<string> => {
        let result: string | null = null;
        await vi.waitFor(async () => {
          result = (await read(`/api/runs/${runId}`)).result;
          expect(result).not.toBeNull();
        }, { timeout: 60_000, interval: 100 });
        return result!;
      };
      expect((await send('POST', '/api/setup/backup-password', { password: 'mein-backup-passwort' })).status).toBe(201);
      const target = await send('POST', '/api/targets', { name: 'Lokale Platte', location: path.join(tmp, 'mnt', 'ziel') });
      expect(target.status).toBe(201);
      const targetId: string = (await target.json()).id;
      const on = await send('PATCH', '/api/docker/containers/Nextcloud', { enabled: true, targetIds: [targetId] });
      expect(on.status).toBe(200);
      const run = await send('POST', '/api/runs', { scope: { kind: 'all' } });
      expect(run.status).toBe(202);
      expect(await resultOf((await run.json()).runId)).toBe('ok');
      // Unraid's template is gone since the backup; the state still holds it.
      fs.rmSync(path.join(tmp, 'templates-user', 'my-Nextcloud.xml'));
      const folder = (await read('/api/restore/folders')).find((one: { name: string }) => one.name === 'Nextcloud');
      const base2 = `/api/restore/targets/${targetId}/folders/${folder.itemId}`;
      const [state] = (await read(`${base2}/states`)).states as { id: string; time: string }[];
      const res = await fetch(`${base}${base2}/states/${state!.id}/whole`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(DEMO_SECRET);
      const nc = path.join(tmp, 'mnt', 'user', 'appdata', 'Nextcloud');
      const check = JSON.parse(text);
      expect(check).toMatchObject({
        name: 'Nextcloud', stateTime: state!.time, container: 'running', image: 'nextcloud:latest', templateMissing: true, refusal: null,
        paths: [{ path: nc, type: 'dir', now: 'dir', aside: expect.stringContaining(`${nc}.alt-`), space: expect.any(String) }],
      });
      // The order goes through the queue as main.ts built it: a wire missing (whole, docker) ends it as an error.
      const order = await send('POST', `${base2}/states/${state!.id}/whole`, {
        confirmName: 'Nextcloud', expect: check.paths.map((one: { path: string; now: string }) => ({ path: one.path, now: one.now })),
      });
      expect(order.status).toBe(202);
      expect(['ok', 'warning']).toContain(await resultOf((await order.json()).runId));
      expect(demoDocker.made[0]!.stateOf('Nextcloud')).toBe('running');
      expect(fs.existsSync(path.join(nc, 'beispiel-1.txt'))).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("marked() holds the host path of the app's data folder once the own container is known, and a place holding it is refused", async () => {
    const dataRoot = path.join(tmp, 'mnt');
    const hostDir = path.join(dataRoot, 'user', 'appdata', 'unraid-backup');
    fs.mkdirSync(hostDir, { recursive: true });
    const fake = new FakeDocker({
      containers: [{ name: 'unraid-backup', mounts: [{ type: 'bind', source: hostDir, destination: '/config', rw: true }] }], ownName: 'unraid-backup',
    });
    const lines: string[] = [];
    const own = ownDataFolder(fake, '/config', (line) => void lines.push(line));
    const targets = { list: () => [] };
    // Without knowing which container is this app: as before.
    fake.setAccess('own_unknown');
    expect(markedOf('/config', own.known(), targets)).toEqual(['/config']);
    const place = { path: hostDir, type: 'dir' as const };
    const check = () => placesOfWhole({ dataRoot, marked: () => markedOf('/config', own.known(), targets), signal: new AbortController().signal }, [place]);
    await expect(check()).resolves.toHaveLength(1);
    // Known: learned in the background, remembered, told once without the path.
    fake.setAccess('ok');
    own.known();
    await vi.waitFor(() => expect(own.known()).toBe(hostDir));
    expect(markedOf('/config', own.known(), targets)).toEqual(['/config', hostDir]);
    expect(lines).toEqual(['Datenordner der App auf dem Server bekannt']);
    await expect(check()).rejects.toBeInstanceOf(WholeRefused);
    expect(fake.calls.filter((call) => call.op === 'list')).toHaveLength(1);
  });

  // M1 of the review of task 15: the real engine learns its own id only in access(); learn() at the start asks it first,
  // so marked() holds the host path from the first call on.
  it('learn() at the start asks access() first, so the host path is known from the start on the real engine', async () => {
    const hostDir = path.join(tmp, 'mnt', 'user', 'appdata', 'unraid-backup');
    const fake = new FakeDocker({
      containers: [{ name: 'unraid-backup', mounts: [{ type: 'bind', source: hostDir, destination: '/config', rw: true }] }], ownName: 'unraid-backup',
    });
    // As engine.ts: ownId() is null until access() has run once.
    let accessed = false;
    const engine = {
      ownId: () => (accessed ? fake.ownId() : null),
      access: async (signal?: AbortSignal) => {
        accessed = true;
        return await fake.access();
      },
      list: (signal?: AbortSignal) => fake.list(signal),
    };
    const own = ownDataFolder(engine, '/config', () => undefined);
    expect(await own.learn(new AbortController().signal)).toBe(hostDir);
    expect(own.known()).toBe(hostDir);
    expect(markedOf('/config', own.known(), { list: () => [] })).toEqual(['/config', hostDir]);
  });
});

describe('the VMs as main.ts wires them', () => {
  let tmp: string;
  let logged: string[];
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-main-vm-'));
    logged = [];
    // Every start of the demo makes a stand-in; earlier tests' are not this test's.
    demoVm.made = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logged.push(String(line)));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    stopVmWatchers();
    await settleVmWatchers();
    demoVm.prepare = null;
    demoVm.made = [];
    demoDocker.off = [];
    demoDocker.made = [];
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const WINDOWS = DEMO_UUIDS.windows;
  const UBUNTU = DEMO_UUIDS.ubuntu;
  const VNC_PASSWORD = 'demo-geheim-vnc';
  const NEXTCLOUD_ID = createHash('sha256').update('fake-container-1').digest('hex');

  /** Writes to the demo's database before the start, or reads it after the app has closed. */
  function inDatabase<T>(work: (db: ReturnType<typeof openDatabase>) => T): T {
    const db = openDatabase(path.join(tmp, 'config'));
    try {
      return work(db);
    } finally {
      db.close();
    }
  }
  const vmStoreOf = (db: ReturnType<typeof openDatabase>): VmStore => {
    const settings = new SettingsStore(db);
    return new VmStore(db, new ItemStore(db), new AreaStore(db), settings);
  };

  it('demo: four VMs of the stand-in, with META_ROOT as its scratch root and the server view of the demo', async () => {
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      expect(demoVm.made).toHaveLength(1);
      expect(demoVm.made[0]!.options).toMatchObject({
        dataRoot: path.join(tmp, 'mnt'), serverRoot: path.join(tmp, 'server-view'), scratchRoot: path.join(tmp, 'shm'),
      });
      const fake = demoVm.made[0]!.fake;
      expect(Object.values(DEMO_UUIDS).map((uuid) => [fake.vm(uuid).name, fake.vm(uuid).state])).toEqual([
        ['Windows 11', 'running'], ['Home Assistant', 'running'], ['Ubuntu Server', 'shut off'], ['Stur', 'running'],
      ]);
    } finally {
      await s.close();
    }
  });

  it('outside the demo: virsh that is not there is no reason not to start; no old mount on Windows', async () => {
    const s = await start({ PORT: '0', CONFIG_DIR: tmp, VIRSH_BIN: path.join(tmp, 'virsh-gibt-es-nicht') });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base, lastCode(vi.mocked(console.log)));
      const overview = await (await fetch(`${base}/api/overview`, { headers: { cookie } })).json();
      const vms = overview.areas.find((area: { kind: string }) => area.kind === 'vms');
      expect(vms.items).toEqual([]);
      expect(vms.vms.access).not.toBe('ok');
      if (process.platform === 'win32') expect(vms.vms.legacyMount).toBe(false);
      expect(demoVm.made).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('a memo with a swapped file keeps the VM off before the recovery starts it', async () => {
    const disk = path.join(tmp, 'mnt', 'cache', 'domains', 'Windows 11', 'vdisk1.img');
    const itemId = inDatabase((db) => {
      const id = vmStoreOf(db).ensureItem(WINDOWS, 'Windows 11').id;
      new StoppedUnitStore(db).add({ kind: 'vm', unitId: WINDOWS, name: 'Windows 11', itemId: id, runId: 'lauf-alt-1', purpose: 'restore', waitSeconds: 300 });
      new SettingsStore(db).set(VM_RESTORE_SETTING, JSON.stringify({
        runId: 'lauf-alt-1', uuid: WINDOWS, name: 'Windows 11', itemId: id, way: 'beside', phase: 'swapping',
        files: [{ final: disk, temp: path.join(path.dirname(disk), '.ub-zurueck-lauf-alt-1', 'vdisk1.img'), phase: 'swapped' }],
      }));
      return id;
    });
    // The crash left the VM off, half put back.
    demoVm.prepare = (fake) => fake.set(WINDOWS, { state: 'shut off' });
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      const fake = demoVm.made[0]!.fake;
      expect(fake.vm(WINDOWS).state).toBe('shut off');
      expect(fake.calls.filter((call) => call.startsWith('start'))).toEqual([]);
    } finally {
      await s.close();
    }
    inDatabase((db) => {
      expect(new SettingsStore(db).get(VM_RESTORE_SETTING)).toBeNull();
      expect(new StoppedUnitStore(db).list()).toEqual([]);
      expect(vmStoreOf(db).settings(itemId).restoreIncompleteAt).not.toBeNull();
      const runs = new RunStore(db);
      const codes = runs.list(10).filter((run) => run.kind === 'recovery').flatMap((run) => runs.get(run.id)!.steps.map((step) => step.code));
      expect(codes).toContain('vm_restore_interrupted');
    });
  });

  it('leftover ub- pools are removed at start, any other pool stays', async () => {
    demoVm.prepare = (fake) => {
      fake.addPool('ub-1a2b3c4d', path.join(tmp, 'shm', 'alt'));
      fake.addPool('fremder-pool', path.join(tmp, 'fremd'));
    };
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      expect(demoVm.made[0]!.fake.pools()).toEqual(['fremder-pool']);
    } finally {
      await s.close();
    }
  });

  it('a vm entry on the crash list is started at start, after the containers', { timeout: 60_000 }, async () => {
    inDatabase((db) => {
      const containers = new ContainerStore(db);
      const units = new StoppedUnitStore(db);
      units.add({ kind: 'container', unitId: NEXTCLOUD_ID, name: 'Nextcloud', itemId: containers.ensureItem('Nextcloud').id, runId: 'lauf-alt', purpose: 'backup' });
      units.add({ kind: 'vm', unitId: UBUNTU, name: 'Ubuntu Server', itemId: vmStoreOf(db).ensureItem(UBUNTU, 'Ubuntu Server').id, runId: 'lauf-alt', purpose: 'backup', waitSeconds: 300 });
    });
    demoDocker.off = ['Nextcloud'];
    const order: string[] = [];
    const dockerStart = FakeDocker.prototype.start;
    vi.spyOn(FakeDocker.prototype, 'start').mockImplementation(async function (this: FakeDocker, id, options) {
      if (id === NEXTCLOUD_ID) order.push('container');
      return dockerStart.call(this, id, options);
    });
    const vmStart = FakeVm.prototype.start;
    vi.spyOn(FakeVm.prototype, 'start').mockImplementation(async function (this: FakeVm, uuid, signal) {
      order.push(`vm ${uuid}`);
      return vmStart.call(this, uuid, signal);
    });
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp });
    try {
      // The start waits for both first passes: by now both run again, the container first.
      expect(order).toEqual(['container', `vm ${UBUNTU}`]);
      expect(demoVm.made[0]!.fake.vm(UBUNTU).state).toBe('running');
      expect(demoDocker.made[0]!.stateOf('Nextcloud')).toBe('running');
    } finally {
      await s.close();
    }
    inDatabase((db) => expect(new StoppedUnitStore(db).list()).toEqual([]));
  });

  it('demo: the Windows 11 password in no answer, no log line and no file of the data folder; backup and whole restore through main', { timeout: 180_000 }, async () => {
    const s = await start({ PORT: '0', DEMO: '1', DEMO_DIR: tmp, RESTIC_BIN: testResticBinary() });
    const bodies: string[] = [];
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const cookie = await account(base);
      const send = async (method: 'POST' | 'PATCH', url: string, body: object) => {
        const res = await fetch(`${base}${url}`, {
          method, headers: { 'content-type': 'application/json', 'x-ub-request': '1', cookie }, body: JSON.stringify(body),
        });
        const text = await res.text();
        bodies.push(text);
        return { status: res.status, json: text === '' ? null : JSON.parse(text) };
      };
      const read = async (url: string) => {
        const text = await (await fetch(`${base}${url}`, { headers: { cookie } })).text();
        bodies.push(text);
        return JSON.parse(text);
      };
      const resultOf = async (runId: string): Promise<string> => {
        let result: string | null = null;
        await vi.waitFor(async () => {
          result = (await read(`/api/runs/${runId}`)).result;
          expect(result).not.toBeNull();
        }, { timeout: 90_000, interval: 200 });
        return result!;
      };
      expect((await send('POST', '/api/setup/backup-password', { password: 'mein-backup-passwort' })).status).toBe(201);
      const target = await send('POST', '/api/targets', { name: 'Lokale Platte', location: path.join(tmp, 'mnt', 'ziel') });
      expect(target.status).toBe(201);
      const targetId: string = target.json.id;
      const on = await send('PATCH', `/api/vms/${WINDOWS}`, { enabled: true, targetIds: [targetId], confirmed: true });
      expect(on.status).toBe(200);
      const run = await send('POST', '/api/runs', { scope: { kind: 'all' } });
      expect(run.status).toBe(202);
      const backup = await resultOf(run.json.runId);
      expect(['ok', 'warning'], JSON.stringify((await read(`/api/runs/${run.json.runId}`)).steps)).toContain(backup);
      // The VM was shut down for the backup (its wait scaled to seconds) and runs again.
      await vi.waitFor(() => expect(demoVm.made[0]!.fake.vm(WINDOWS).state).toBe('running'), { timeout: 10_000 });
      await read('/api/overview');

      // Today the disk file holds other bytes than the state.
      const diskDir = path.join(tmp, 'mnt', 'cache', 'domains', 'Windows 11');
      const disk = path.join(diskDir, 'vdisk1.img');
      const backedUp = fs.readFileSync(disk);
      fs.writeFileSync(disk, Buffer.alloc(backedUp.length, 0x41));
      expect(fs.readFileSync(disk).equals(backedUp)).toBe(false);

      // „Wiederherstellen": the check of the whole VM and its order, through the routes, the queue and the run as main built them.
      const folder = (await read('/api/restore/folders')).find((one: { name: string }) => one.name === 'Windows 11');
      const at = `/api/restore/targets/${targetId}/folders/${folder.itemId}`;
      const [state] = (await read(`${at}/states`)).states as { id: string }[];
      const check = await read(`${at}/states/${state!.id}/whole`);
      // The disk is found on its drive (mnt/cache) and is replaced beside: room for one copy of 64 KiB.
      expect(check).toMatchObject({
        name: 'Windows 11', uuid: WINDOWS, vm: 'running', nvram: true, tpm: true, refusal: null, way: 'beside',
        files: [{ path: disk, realPath: disk, existsNow: true }],
      });
      const order = await send('POST', `${at}/states/${state!.id}/whole`, {
        confirmName: 'Windows 11', startAfter: true,
        expect: {
          vm: check.vm, way: check.way, files: check.files.map((one: { path: string }) => one.path),
          // What the dialog showed besides (B9): the files there today and whether the description is laid anew.
          present: check.files.filter((one: { existsNow: boolean }) => one.existsNow).map((one: { path: string }) => one.path),
          description: check.description,
        },
      });
      expect(order.status).toBe(202);
      const restored = await resultOf(order.json.runId);
      const steps = (await read(`/api/runs/${order.json.runId}`)).steps as { code: string }[];
      expect(restored, JSON.stringify(steps)).toBe('ok');
      expect(steps.map((step) => step.code)).toEqual(expect.arrayContaining(['vm_shut_down', 'vm_restored', 'vm_started']));
      // The bytes of the state again, no helper folder left beside the disk, and Windows 11 runs.
      expect(fs.readFileSync(disk).equals(backedUp)).toBe(true);
      expect(fs.readdirSync(diskDir).filter((name) => name.startsWith('.ub-zurueck-'))).toEqual([]);
      expect(demoVm.made[0]!.fake.vm(WINDOWS).state).toBe('running');
      await read('/api/overview');
    } finally {
      await s.close();
    }
    for (const body of bodies) expect(body).not.toContain(VNC_PASSWORD);
    for (const line of logged) expect(line).not.toContain(VNC_PASSWORD);
    for (const { file, bytes } of allFiles(path.join(tmp, 'config'))) expect(bytes.includes(VNC_PASSWORD), file).toBe(false);
  });

  it('vmRestoreOpen: only the VM the memo names; a memo that cannot be read is unreadable for every VM', () => {
    inDatabase((db) => {
      const settings = new SettingsStore(db);
      const open = vmRestoreOpen(settings);
      expect(open(WINDOWS)).toBe(false);
      settings.set(VM_RESTORE_SETTING, JSON.stringify({ runId: 'lauf-alt-1', uuid: WINDOWS, name: 'Windows 11', itemId: null, way: 'beside', phase: 'restoring', files: [] }));
      expect([open(WINDOWS), open(WINDOWS.toUpperCase()), open(UBUNTU)]).toEqual([true, true, false]);
      settings.set(VM_RESTORE_SETTING, '{kaputt');
      expect([open(WINDOWS), open(UBUNTU)]).toEqual(['unreadable', 'unreadable']);
      // A memo with a well-formed JSON but without the fields of a memo is no more readable.
      settings.set(VM_RESTORE_SETTING, JSON.stringify({ uuid: WINDOWS }));
      expect(open(WINDOWS)).toBe('unreadable');
      settings.delete(VM_RESTORE_SETTING);
      expect(open(WINDOWS)).toBe(false);
    });
  });

  it('late: into the live run that gave up on the VM; otherwise a run „Wiederanlauf" of its own', () => {
    inDatabase((db) => {
      const runs = new RunStore(db);
      const events = new RunEvents();
      const lines: string[] = [];
      const late = lateVmStep({ runs, events, log: (line) => void lines.push(line) });
      const vm = { itemId: 'x', uuid: WINDOWS, name: 'Windows 11' };
      // A live run that gave up on Windows 11: the step goes into it.
      const live = runs.add('manual', { kind: 'all' }, 'backup');
      runs.begin(live, { itemCount: 1, areas: ['vms'] });
      runs.addStep(live, { itemName: 'Windows 11', level: 'error', code: 'vm_shutdown_timeout', data: { minutes: 5 }, detail: null });
      events.emit({ type: 'run', run: { id: live, itemName: 'Windows 11', itemIndex: 1, itemCount: 1, percent: null, waiting: 0 } });
      late(vm, 'started');
      expect(runs.get(live)!.steps.map((step) => [step.code, step.level])).toEqual([['vm_shutdown_timeout', 'error'], ['vm_off_after_giving_up', 'warning']]);
      // The live run never gave up on this VM: a run of its own.
      late({ ...vm, name: 'Stur' }, 'gone');
      const own = runs.list(10).filter((run) => run.kind === 'recovery');
      expect(own).toHaveLength(1);
      expect(runs.get(own[0]!.id)!.steps.map((step) => [step.itemName, step.code, step.level])).toEqual([['Stur', 'vm_gone_before_start', 'error']]);
      // No live run: also its own.
      events.emit({ type: 'run', run: null });
      late(vm, 'failed');
      expect(runs.list(10).filter((run) => run.kind === 'recovery')).toHaveLength(2);
      expect(runs.get(live)!.steps).toHaveLength(2);
    });
  });
});

describe('shutDownInOrder', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });

  it('closes the database at most queueMs + appMs after the stop began, while a run and a request hang', async () => {
    fakeTimers();
    const db = { close: vi.fn() };
    const lines: string[] = [];
    const done = shutDownInOrder({
      scheduler: { stop: vi.fn() },
      timer: setInterval(() => {}, 1000),
      queue: { stop: () => new Promise(() => {}) },
      app: { close: () => new Promise(() => {}) },
      db,
      log: (l) => lines.push(l),
    });
    await vi.advanceTimersByTimeAsync(8_999);
    expect(db.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([
      'Beim Beenden arbeitete noch ein Lauf; er gilt beim nächsten Start als unterbrochen.',
      'Beim Beenden war noch eine Anfrage offen.',
    ]);
  });

  it('closes at once and in order when nothing hangs', async () => {
    fakeTimers();
    const order: string[] = [];
    const lines: string[] = [];
    await shutDownInOrder({
      scheduler: { stop: () => void order.push('scheduler') },
      timer: setInterval(() => {}, 1000),
      queue: { stop: async () => void order.push('queue') },
      app: { close: async () => void order.push('app') },
      db: { close: () => void order.push('db') },
      log: (l) => lines.push(l),
    });
    expect(order).toEqual(['scheduler', 'queue', 'app', 'db']);
    expect(lines).toEqual([]);
  });

  it('ends the sign-ins at Microsoft after the queue and before the server closes', async () => {
    fakeTimers();
    const order: string[] = [];
    await shutDownInOrder({
      scheduler: { stop: () => void order.push('scheduler') },
      timer: setInterval(() => {}, 1000),
      queue: { stop: async () => void order.push('queue') },
      signIns: { close: async () => void order.push('signIns') },
      app: { close: async () => void order.push('app') },
      db: { close: () => void order.push('db') },
      log: () => {},
    });
    expect(order).toEqual(['scheduler', 'queue', 'signIns', 'app', 'db']);
  });

  it('ends the watchers of the VMs after the scheduler and before the passes over the crash lists and the queue', async () => {
    fakeTimers();
    const order: string[] = [];
    await shutDownInOrder({
      scheduler: { stop: () => void order.push('scheduler') },
      vmWatchers: { stop: () => void order.push('vmWatchers') },
      recovery: { stop: () => void order.push('recovery') },
      timer: setInterval(() => {}, 1000),
      queue: { stop: async () => void order.push('queue') },
      app: { close: async () => void order.push('app') },
      db: { close: () => void order.push('db') },
      log: () => {},
    });
    expect(order).toEqual(['scheduler', 'vmWatchers', 'recovery', 'queue', 'app', 'db']);
  });

  it('does not wait longer than appMs for sign-ins that do not end, and closes the database', async () => {
    fakeTimers();
    const db = { close: vi.fn() };
    const lines: string[] = [];
    const done = shutDownInOrder({
      scheduler: { stop: vi.fn() },
      timer: setInterval(() => {}, 1000),
      queue: { stop: async () => {} },
      signIns: { close: () => new Promise<void>(() => {}) },
      app: { close: async () => {} },
      db,
      log: (l) => lines.push(l),
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(db.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['Beim Beenden war noch eine Anfrage offen.']);
  });

  it('closes the database also when closing the server throws', async () => {
    fakeTimers();
    const db = { close: vi.fn() };
    await expect(
      shutDownInOrder({
        scheduler: { stop: vi.fn() },
        timer: setInterval(() => {}, 1000),
        queue: { stop: async () => {} },
        app: { close: async () => { throw new Error('boom'); } },
        db,
        log: () => {},
      }),
    ).rejects.toThrow('boom');
    expect(db.close).toHaveBeenCalledTimes(1);
  });
});

describe('the secrets of targets that the database does not hold', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-orphans-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** A folder of a target with a file in it, as a set-up leaves it. */
  function secretsOf(id: string, ...parts: string[]): string {
    const dir = path.join(tmp, 'secrets', 'targets', id, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(path.dirname(dir), 'rclone.conf'), 'pass = verschleiert');
    return path.join(tmp, 'secrets', 'targets', id);
  }

  it('removes them at the start, before the app listens, and keeps those of the targets it holds', async () => {
    const known = randomUUID();
    const orphan = randomUUID();
    const db = openDatabase(tmp);
    new TargetStore(db).add({ id: known, name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64) });
    db.close();
    const kept = secretsOf(known);
    const cut = secretsOf(orphan);
    // Folders that are no target's are not touched.
    const other = path.join(tmp, 'secrets', 'targets', 'kein-ziel');
    fs.mkdirSync(other, { recursive: true });
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    try {
      expect(fs.existsSync(cut)).toBe(false);
      expect(fs.existsSync(kept)).toBe(true);
      expect(fs.existsSync(other)).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('removes them also when the app has no targets at all, and does nothing without the folder', async () => {
    const orphan = secretsOf(randomUUID());
    const s = await start({ PORT: '0', CONFIG_DIR: tmp });
    await s.close();
    expect(fs.existsSync(orphan)).toBe(false);
    // Nothing to look through: no error, no line.
    const log = vi.fn();
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-orphans-'));
    try {
      removeOrphanedTargetSecrets(new TargetSecrets(empty), { get: () => null }, log);
      expect(log).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('logs the name of a failure, goes on with the others and does not stop the start', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    secretsOf(a);
    secretsOf(b);
    class DiskError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'DiskError';
      }
    }
    const targetSecrets = new TargetSecrets(tmp);
    const remove = vi.spyOn(targetSecrets, 'remove').mockImplementationOnce(() => {
      throw new DiskError('EACCES: permission denied, rmdir /config/secrets/targets/geheim');
    });
    const lines: string[] = [];
    removeOrphanedTargetSecrets(targetSecrets, { get: () => null }, (line) => lines.push(line));
    expect(remove).toHaveBeenCalledTimes(2);
    expect(lines).toEqual(['Zugangsdaten eines Ziels, das es nicht mehr gibt, ließen sich nicht entfernen: DiskError']);
    // One of the two is gone all the same.
    expect([a, b].filter((id) => fs.existsSync(path.join(tmp, 'secrets', 'targets', id)))).toHaveLength(1);

    const broken = vi.spyOn(targetSecrets, 'ids').mockImplementation(() => {
      throw new DiskError('EIO: i/o error, scandir /config/secrets/targets');
    });
    lines.length = 0;
    removeOrphanedTargetSecrets(targetSecrets, { get: () => null }, (line) => lines.push(line));
    expect(broken).toHaveBeenCalled();
    expect(lines).toEqual(['Zugangsdaten der Ziele ließen sich nicht durchsehen: DiskError']);
  });
});
