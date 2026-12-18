import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { RunScope } from '../api-types.ts';
import { GoogleClientStore } from '../google/client-store.ts';
import { LIMITS } from '../limits.ts';
import { RcloneClient, RcloneError } from '../rclone/client.ts';
import { ResticClient, type SnapshotInfo } from '../restic/client.ts';
import { RunEvents } from '../runs/events.ts';
import { RunQueue } from '../runs/queue.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { SecretStore } from '../secrets/store.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { ensureInstallId, statesHostOf } from '../store/app-identity.ts';
import { AreaStore } from '../store/areas.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore, type StoredRunDetail } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { TargetService } from '../targets/service.ts';
import { createConnectService, type ConnectService } from './connect.ts';
import { createDocumentSource } from './document.ts';
import { createAppSettingsSaver } from './save.ts';

// Stage 7, task 7: an installation as main.ts wires it, without HTTP, Docker or VMs, for the tests with the real restic
// (connect.int.test.ts, two-servers.int.test.ts). Each has its own data folder of the app and its own cache of restic;
// all share one data root (the shares and the target folder), as two servers would see the same disk.

export const TEST_PASSWORD = 'ub-test-verbinden-geheim';

export interface Installation {
  name: string;
  configDir: string;
  db: DatabaseSync;
  items: ItemStore;
  targets: TargetStore;
  pairs: PairStore;
  runs: RunStore;
  settings: SettingsStore;
  secrets: SecretStore;
  restic: ResticClient;
  service: TargetService;
  queue: RunQueue;
  connect: ConnectService;
  lines: string[];
  installId(): string;
  /** A run through the queue, to its end. */
  run(scope?: RunScope): Promise<StoredRunDetail>;
  /** „Jetzt prüfen" through the queue, to its end. */
  check(targetId: string): Promise<StoredRunDetail>;
  /** The states with these tags in the target, as this installation reads them. */
  states(target: Target, tags: string[]): Promise<SnapshotInfo[]>;
  close(): Promise<void>;
}

/**
 * An installation named `name` below `root`: its data folder is `<root>/<name>`, the data root `<root>/mnt`, the shares
 * `<root>/mnt/user`. With `password` it has a backup password and an emergency key (as after the setup); without, it is
 * empty, as a new installation before „Vorhandenes Backup verbinden".
 */
export function installation(root: string, name: string, binary: string, password: string | null): Installation {
  const configDir = path.join(root, name);
  const dataRoot = path.join(root, 'mnt');
  const sharesRoot = path.join(dataRoot, 'user');
  fs.mkdirSync(configDir, { recursive: true });
  const db = openDatabase(configDir);
  const items = new ItemStore(db);
  const targets = new TargetStore(db);
  const pairs = new PairStore(db);
  const runs = new RunStore(db);
  const settings = new SettingsStore(db);
  const areas = new AreaStore(db);
  const secrets = new SecretStore(configDir);
  if (password !== null) {
    secrets.emergencyKey();
    secrets.setBackupPassword(password);
  }
  const lines: string[] = [];
  const log = (line: string): void => void lines.push(line);
  const restic = new ResticClient({ binary, cacheDir: path.join(configDir, 'cache') });
  const targetSecrets = new TargetSecrets(configDir);
  const googleClient = new GoogleClientStore(path.join(configDir, 'secrets', 'google-client.json'));
  const notifySecrets = new NotifySecrets(configDir);
  const events = new RunEvents();
  const service = new TargetService({
    targets, secrets, restic, dataRoot, configDir, targetSecrets, log,
    rclone: new RcloneClient({ binary: path.join(root, 'rclone-gibt-es-nicht'), cacheDir: path.join(configDir, 'cache', 'rclone') }),
    scanHostKeys: async () => {
      throw new RcloneError('ssh-keyscan', 'not_installed', null, '');
    },
  });
  const serverName = `server-${name}`;
  const statesHost = (): string => statesHostOf(settings, serverName);
  const document = createDocumentSource({
    db, targets, settings, targetSecrets, googleClient, notifySecrets, appVersion: '0.1.0', serverName, statesHost,
    installId: () => ensureInstallId(settings),
  });
  // One saver for the lifetime of the installation, as main.ts makes it.
  const appSettings = createAppSettingsSaver({
    restic, targets, settings, access: (target) => service.access(target), limits: LIMITS, document, statesHost, log,
  });
  const queue = new RunQueue({
    appSettings, items, pairs, targets, runs, targetService: service, restic, settings, serverName, statesHost, configDir,
    sharesRoot, events, log,
  });
  const connect = createConnectService({
    db, targets, items, areas, settings, secrets, runs, targetSecrets, targetService: service, restic, googleClient,
    notifySecrets, serverName, events, log,
  });

  async function ended(id: string): Promise<StoredRunDetail> {
    await queue.idle();
    const run = runs.get(id);
    if (run === null || run.finishedAt === null) throw new Error(`Lauf ${id} nicht beendet`);
    return run;
  }

  return {
    name, configDir, db, items, targets, pairs, runs, settings, secrets, restic, service, queue, connect, lines,
    installId: () => ensureInstallId(settings),
    run: (scope = { kind: 'all' }) => ended(queue.enqueue('manual', scope)),
    check: (targetId) => ended(queue.enqueueCheck(targetId).runId),
    states: (target, tags) => restic.listStates(service.access(target), tags),
    close: async () => {
      await queue.stop();
      db.close();
    },
  };
}

/** The codes of the steps of a run, in their order. */
export function codesOf(run: StoredRunDetail): string[] {
  return run.steps.map((step) => step.code);
}
