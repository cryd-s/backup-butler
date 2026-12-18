import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { RunScope, RunStep, RunTrigger, ServerEvent } from '../api-types.ts';
import { FakeDocker, type FakeContainerInit } from '../docker/fake.ts';
import type { DockerRunDeps } from '../docker/group-run.ts';
import { callOrder, expectNothingLeftStopped, noteRunning } from '../docker/group-run.test-helper.ts';
import { SKIP_MARKER } from '../fs/paths.ts';
import { META_FILE, TEMPLATE_FILE } from '../docker/meta.ts';
import { DockerError, type DockerMount } from '../docker/types.ts';
import { hangingFileCalls } from '../fs/bounded.ts';
import { DOCKER_LIMITS } from '../limits.ts';
import { escapeExclude, ResticError, type BackupOutcome, type BackupRequest, type RepoAccess, type ResticClient } from '../restic/client.ts';
import { ContainerStore } from '../store/containers.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import type { TargetService } from '../targets/service.ts';
import { RunEvents } from './events.ts';
import { GENERAL_EXCLUDES, runBackup, type RunnerDeps } from './runner.ts';

// The run backs up containers (Design 3, 7): after the folders, each container through the group layer, with the
// stand-in for Docker and the restic stand-in of the runner; the targets are local.

type Backup = ResticClient['backup'];

const SECRET = 'ub-test-geheim-1';
const OWN = 'unraid-backup';
const START = '2026-12-03T03:00:00.000Z';
const all: RunScope = { kind: 'all' };
const MIN = 60_000;

function outcome(patch: Partial<BackupOutcome> = {}): BackupOutcome {
  return { snapshotId: 'snap-1', newBytes: 1024, totalBytes: 4096, files: 12, durationSeconds: 3, unreadable: [], complete: true, ...patch };
}

interface Call {
  repo: RepoAccess;
  request: BackupRequest;
  /** The state of every container while restic worked. */
  states: Record<string, string | undefined>;
  /** For a container: the files of the meta folder while restic worked. */
  meta: Record<string, string> | null;
}

describe('runBackup with containers', () => {
  let tmp: string;
  let dataRoot: string;
  let shares: string;
  let appdata: string;
  let configDir: string;
  let metaRoot: string;
  let templatesDir: string;
  let db: DatabaseSync;
  let t: Date;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let runs: RunStore;
  let containers: ContainerStore;
  let units: StoppedUnitStore;
  let hub: RunEvents;
  let events: ServerEvent[];
  let target: Target;
  let controller: AbortController;
  let stopController: AbortController;
  let calls: Call[];
  let backup: Mock<Backup>;
  let check: Mock<TargetService['check']>;
  let forget: Mock<ResticClient['forget']>;
  let logs: string[];
  let inits: FakeContainerInit[];
  let fake: FakeDocker | null;
  let runId: string;

  const now = (): Date => t;
  const advance = (ms: number): void => {
    t = new Date(t.getTime() + ms);
  };
  const steps = (id = runId): RunStep[] => runs.get(id)!.steps;
  const codes = (id = runId): string[] => steps(id).map((s) => `${s.itemName ?? '-'}:${s.code}`);
  const stepsOf = (code: string, id = runId): RunStep[] => steps(id).filter((s) => s.code === code);
  const repoOf = (where: Target): RepoAccess => ({ location: where.location, passwordFile: path.join(configDir, 'pw') });
  const containerCalls = (): Call[] => calls.filter((c) => c.request.tags[0] === 'kind-docker');
  const ops = (op: string): number => docker().calls.filter((c) => c.op === op).length;
  const metaDirOf = (name: string): string => path.join(metaRoot, 'container', name);

  function bind(source: string): DockerMount {
    return { type: 'bind', source, destination: `/data/${path.basename(source)}`, rw: true };
  }

  /** A folder below the shares, added as an item that ticks `on`. */
  function folder(name: string, on: Target[] = [target]): Item {
    const dir = path.join(shares, name);
    fs.mkdirSync(dir, { recursive: true });
    return items.addFolder(dir, [], on.map((where) => where.id));
  }

  /**
   * A container of the stand-in, switched on and ticking `on`; `paths` below appdata/<name> are made (a name with
   * „!" in front is left missing). Its environment holds the secret.
   */
  function container(
    name: string,
    options: { on?: Target[]; paths?: string[]; mounts?: DockerMount[]; state?: FakeContainerInit['state']; healthcheck?: boolean } = {},
  ): Item {
    const mounts: DockerMount[] = [];
    for (const one of options.paths ?? ['']) {
      const missing = one.startsWith('!');
      const dir = path.join(appdata, name, missing ? one.slice(1) : one);
      if (!missing) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'daten.txt'), name);
      }
      mounts.push(bind(dir));
    }
    inits.push({
      name, state: options.state ?? 'running', env: [`DB_PASS=${SECRET}`, 'TZ=Europe/Berlin'],
      mounts: [...mounts, ...(options.mounts ?? [])], healthcheck: options.healthcheck ?? false,
    });
    const made = containers.ensureItem(name);
    return items.update(made.id, { enabled: true, targetIds: (options.on ?? [target]).map((where) => where.id) });
  }

  /** The stand-in, made once from the containers declared so far; it refuses a stop without an entry in the crash list. */
  function docker(): FakeDocker {
    fake ??= new FakeDocker({ containers: inits, ownName: OWN, stoppedUnits: units });
    return fake;
  }

  function dockerDeps(patch: Partial<DockerRunDeps> = {}): DockerRunDeps {
    return {
      engine: docker(), stoppedUnits: units, containers, dataRoot, metaRoot, templatesDir, checkTmpfs: false,
      limits: DOCKER_LIMITS, sleep: async () => {}, now, log: (line) => void logs.push(line), ...patch,
    };
  }

  function deps(patch: Partial<RunnerDeps> = {}): RunnerDeps {
    return {
      items, targets, pairs, runs,
      targetService: { access: vi.fn<TargetService['access']>((where) => repoOf(where)), check },
      restic: {
        backup, unlock: vi.fn(async () => {}), usedBytes: vi.fn(async () => 5000), forget,
        prune: vi.fn(async () => ({ freedBytes: 0 })), snapshots: vi.fn(async () => []),
      },
      serverName: 'homeserver', configDir, sharesRoot: shares, events: hub, now, log: (line) => void logs.push(line),
      docker: dockerDeps(),
      ...patch,
    };
  }

  async function run(scope: RunScope = all, patch: Partial<RunnerDeps> = {}, trigger: RunTrigger = 'manual') {
    runId = runs.add(trigger, scope);
    return runBackup(deps(patch), runId, { scope, trigger }, controller.signal, stopController.signal);
  }

  /** A local target, cleaned up just now (no clean-up is due). */
  function localTarget(name: string, dir: string): Target {
    const made = targets.add({ name, kind: 'local', location: path.join(tmp, dir), repoId: createHash('sha256').update(dir).digest('hex') });
    targets.setLastPrunedAt(made.id, START);
    return targets.get(made.id)!;
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-docker-'));
    dataRoot = path.join(tmp, 'mnt');
    shares = path.join(dataRoot, 'user');
    appdata = path.join(shares, 'appdata');
    fs.mkdirSync(appdata, { recursive: true });
    configDir = path.join(tmp, 'config');
    metaRoot = path.join(tmp, 'shm');
    templatesDir = path.join(tmp, 'templates-user');
    fs.mkdirSync(templatesDir);
    fs.writeFileSync(path.join(templatesDir, 'my-nextcloud.xml'), `<Container><Name>nextcloud</Name><Config Name="pw">${SECRET}</Config></Container>`);
    db = openDatabase(configDir);
    t = new Date(START);
    items = new ItemStore(db, now);
    targets = new TargetStore(db, now);
    pairs = new PairStore(db);
    runs = new RunStore(db, now);
    containers = new ContainerStore(db, now);
    units = new StoppedUnitStore(db, now);
    hub = new RunEvents();
    events = [];
    hub.on((e) => events.push(e));
    target = localTarget('Lokale Platte', 'ziel');
    controller = new AbortController();
    stopController = new AbortController();
    calls = [];
    logs = [];
    inits = [];
    fake = null;
    backup = vi.fn<Backup>(async (repo, request) => {
      const states = Object.fromEntries(inits.map((init) => [init.name, docker().stateOf(init.name)]));
      let meta: Record<string, string> | null = null;
      if (request.tags[0] === 'kind-docker') {
        const dir = request.paths.at(-1)!;
        meta = Object.fromEntries(fs.readdirSync(dir).map((file) => [file, fs.readFileSync(path.join(dir, file), 'utf8')]));
      }
      calls.push({ repo, request, states, meta });
      return outcome();
    });
    check = vi.fn<TargetService['check']>(async () => ({ reachable: true, freeBytes: 1000, totalBytes: 2000 }));
    forget = vi.fn<ResticClient['forget']>(async () => ({ removed: 0, kept: 1 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(hangingFileCalls()).toBe(0);
  });

  it('folders run before containers', async () => {
    const docs = folder('Dokumente');
    container('nextcloud');
    await noteRunning(docker());
    expect(await run()).toBe('ok');
    expect(calls.map((c) => c.request.paths[0])).toEqual([docs.ref, path.join(appdata, 'nextcloud')]);
    // The folder while the container ran; the container while it was stopped.
    expect(calls.map((c) => c.states.nextcloud)).toEqual(['running', 'exited']);
    expect(codes()).toEqual([
      'Dokumente:backup_started', 'Dokumente:backup_done',
      'nextcloud:container_stopped', 'nextcloud:backup_started', 'nextcloud:backup_done', 'nextcloud:container_started',
      'nextcloud:container_downtime',
    ]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a container with two targets is stopped once and backed up into both (Jetzt sichern)', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const nextcloud = container('nextcloud', { on: [target, second] });
    await noteRunning(docker());
    expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('ok');
    expect(ops('stop')).toBe(1);
    expect(ops('start')).toBe(1);
    expect(containerCalls().map((c) => c.repo.location)).toEqual([target.location, second.location]);
    expect(containerCalls().map((c) => c.states.nextcloud)).toEqual(['exited', 'exited']);
    expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: 'snap-1' });
    expect(pairs.get(nextcloud.id, second.id)).toMatchObject({ lastResult: 'ok', lastSnapshotId: 'snap-1' });
    expect(runs.get(runId)).toMatchObject({ itemCount: 2, areas: ['docker'] });
    await expectNothingLeftStopped(docker(), units);
  });

  it('a schedule run of one target backs up its containers only into it', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const nextcloud = container('nextcloud', { on: [target, second] });
    container('mariadb', { on: [target] });
    await noteRunning(docker());
    expect(await run({ kind: 'target', targetId: second.id }, {}, 'schedule')).toBe('ok');
    expect(containerCalls().map((c) => [c.request.tags[1], c.repo.location])).toEqual([[`item-${nextcloud.id}`, second.location]]);
    expect(ops('stop')).toBe(1);
    expect(docker().stateOf('mariadb')).toBe('running');
    await expectNothingLeftStopped(docker(), units);
  });

  it('an unreachable target: no stop', async () => {
    const nextcloud = container('nextcloud');
    check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
    await noteRunning(docker());
    expect(await run()).toBe('error');
    expect(stepsOf('target_unreachable')).toMatchObject([{ itemName: 'nextcloud', level: 'error' }]);
    expect(ops('stop')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'error' });
    await expectNothingLeftStopped(docker(), units);
  });

  describe('step 0: the check of the targets before the stop (ED17)', () => {
    it('a target checked more than 10 minutes ago is checked again before the stop', async () => {
      folder('Dokumente');
      container('nextcloud');
      await noteRunning(docker());
      // The folder backs up for eleven minutes.
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request, states: {}, meta: null });
        advance(11 * MIN);
        return outcome();
      });
      expect(await run()).toBe('ok');
      expect(check).toHaveBeenCalledTimes(2);
      expect(check.mock.calls[1]).toEqual([target.id, expect.any(AbortSignal), { limit: 'runCheck' }]);
      expect(ops('stop')).toBe(1);
      expect(containerCalls()).toHaveLength(1);
      await expectNothingLeftStopped(docker(), units);
    });

    it('a target checked less than 10 minutes ago is not checked again', async () => {
      folder('Dokumente');
      container('nextcloud');
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request, states: {}, meta: null });
        advance(9 * MIN);
        return outcome();
      });
      expect(await run()).toBe('ok');
      expect(check).toHaveBeenCalledTimes(1);
      expect(containerCalls()).toHaveLength(1);
    });

    it('a target that does not answer the check again: its step, no stop, and the run does not finish it', async () => {
      folder('Dokumente');
      const nextcloud = container('nextcloud');
      container('mariadb');
      await noteRunning(docker());
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request, states: {}, meta: null });
        advance(11 * MIN);
        check.mockResolvedValue({ reachable: false, freeBytes: null, totalBytes: null });
        return outcome();
      });
      expect(await run()).toBe('error');
      // Checked again once; the second container gets the same step without a further check.
      expect(check).toHaveBeenCalledTimes(2);
      expect(codes()).toEqual([
        'Dokumente:backup_started', 'Dokumente:backup_done', 'nextcloud:target_unreachable', 'mariadb:target_unreachable',
      ]);
      expect(ops('stop')).toBe(0);
      expect(containerCalls()).toHaveLength(0);
      expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'error' });
      // Not finished: no removal of old states, no measuring at a target that does not answer.
      expect(forget).not.toHaveBeenCalled();
      await expectNothingLeftStopped(docker(), units);
    });
  });

  it('a missing ticked path: container_path_missing, no stop, error', async () => {
    const nextcloud = container('nextcloud', { paths: ['config', '!data'] });
    await noteRunning(docker());
    expect(await run()).toBe('error');
    expect(stepsOf('container_path_missing')).toMatchObject([
      { itemName: 'nextcloud', level: 'error', data: { path: path.join(appdata, 'nextcloud', 'data') } },
    ]);
    expect(ops('stop')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'error' });
    await expectNothingLeftStopped(docker(), units);
  });

  /** A mount in the container's own folder that is a link, or lies in a marked place (I3). */
  function oddMount(kind: 'link' | 'marked', name: string): DockerMount {
    const dir = path.join(appdata, name, kind === 'link' ? 'verweis' : 'markiert');
    if (kind === 'link') {
      fs.symlinkSync(path.join(appdata, name), dir, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, SKIP_MARKER), '');
    }
    return bind(dir);
  }

  for (const kind of ['link', 'marked'] as const) {
    it(`a ticked path that turned into a ${kind}: container_path_missing, no stop, error (I3)`, async () => {
      const nextcloud = container('nextcloud');
      const odd = oddMount(kind, 'nextcloud');
      (inits[0]!.mounts ??= []).push(odd);
      containers.setPathChoice(nextcloud.id, odd.source, true);
      await noteRunning(docker());
      expect(await run()).toBe('error');
      expect(stepsOf('container_path_missing')).toMatchObject([
        { itemName: 'nextcloud', level: 'error', data: { path: odd.source } },
      ]);
      expect(ops('stop')).toBe(0);
      expect(backup).not.toHaveBeenCalled();
      expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'error' });
      await expectNothingLeftStopped(docker(), units);
    });

    it(`an unticked ${kind} path: path_not_saved, the container is backed up (I3)`, async () => {
      const nextcloud = container('nextcloud');
      const odd = oddMount(kind, 'nextcloud');
      (inits[0]!.mounts ??= []).push(odd);
      containers.setPathChoice(nextcloud.id, odd.source, false);
      expect(await run()).toBe('ok');
      expect(stepsOf('path_not_saved').map((s) => [s.data.path, s.data.reason])).toContainEqual([odd.source, kind]);
      expect(stepsOf('container_path_missing')).toHaveLength(0);
      expect(containerCalls().length).toBeGreaterThan(0);
    });
  }

  it('the appdata folder itself as a path of a container is never wanted: the container is backed up without it (Etappe 17)', async () => {
    container('nextcloud');
    // Without a choice the rule of appdata would count it as ticked: then all folders of all containers went along.
    (inits[0]!.mounts ??= []).push(bind(appdata));
    expect(await run()).toBe('ok');
    expect(stepsOf('container_path_missing')).toHaveLength(0);
    expect(stepsOf('path_not_saved').map((s) => [s.data.path, s.data.reason])).toContainEqual([appdata, 'appdata_root']);
    expect(containerCalls().length).toBeGreaterThan(0);
    for (const call of containerCalls()) expect(call.request.paths).not.toContain(appdata);
  });

  it('a tick the owner once set on the appdata folder itself does not count (Etappe 17)', async () => {
    const nextcloud = container('nextcloud');
    (inits[0]!.mounts ??= []).push(bind(appdata));
    containers.setPathChoice(nextcloud.id, appdata, true);
    expect(await run()).toBe('ok');
    expect(stepsOf('container_path_missing')).toHaveLength(0);
    for (const call of containerCalls()) expect(call.request.paths).not.toContain(appdata);
  });

  it('no ticked path: no stop, only the meta folder backed up', async () => {
    const media = path.join(shares, 'Medien');
    fs.mkdirSync(media);
    inits.push({ name: 'plex', env: [`PLEX_CLAIM=${SECRET}`], mounts: [bind(media)] });
    const plex = items.update(containers.ensureItem('plex').id, { enabled: true, targetIds: [target.id] });
    // Not appdata, so not ticked by the rule; said as a choice, since the temp folder of Windows lies below „AppData".
    containers.setPathChoice(plex.id, media, false);
    await noteRunning(docker());
    expect(await run()).toBe('ok');
    expect(ops('stop')).toBe(0);
    expect(containerCalls().map((c) => c.request.paths)).toEqual([[metaDirOf('plex')]]);
    expect(containerCalls()[0]!.states.plex).toBe('running');
    expect(pairs.get(plex.id, target.id)).toMatchObject({ lastResult: 'ok' });
    expect(codes()).toEqual(['plex:template_missing', 'plex:backup_started', 'plex:backup_done']);
    await expectNothingLeftStopped(docker(), units);
  });

  it('paused: warning, nothing stopped', async () => {
    const nextcloud = container('nextcloud');
    docker().pause('nextcloud');
    expect(await run()).toBe('warning');
    expect(stepsOf('container_paused')).toMatchObject([{ itemName: 'nextcloud', level: 'warning' }]);
    expect(ops('stop')).toBe(0);
    expect(backup).not.toHaveBeenCalled();
    expect(docker().stateOf('nextcloud')).toBe('paused');
    // A warning keeps the pair as it was.
    expect(pairs.get(nextcloud.id, target.id)?.lastResult ?? null).toBeNull();
  });

  it('settings changed while folders ran are honoured', async () => {
    folder('Dokumente');
    const off = container('nextcloud');
    const unticked = container('mariadb');
    const moved = container('paperless');
    await noteRunning(docker());
    // During the folder (hours on a real server): one switched off, one path unticked, one target unticked.
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      items.update(off.id, { enabled: false });
      containers.setPathChoice(unticked.id, path.join(appdata, 'mariadb'), false);
      items.update(moved.id, { targetIds: [] });
      return outcome();
    });
    expect(await run()).toBe('ok');
    // The one switched off and the one without the target are neither stopped nor backed up; the unticked path is
    // not backed up and its container not stopped (ED16).
    expect(ops('stop')).toBe(0);
    expect(containerCalls().map((c) => [c.request.tags[2], c.request.paths])).toEqual([['name-mariadb', [metaDirOf('mariadb')]]]);
    expect(steps().filter((s) => s.itemName === 'nextcloud' || s.itemName === 'paperless')).toEqual([]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('backup request: tags kind-docker, item, name; paths = ticked paths + meta folder', async () => {
    const nextcloud = container('nextcloud', { paths: ['config', 'data'] });
    // A marked place (a target) inside a ticked path stays out of the state.
    const inside = path.join(appdata, 'nextcloud', 'data', 'ziel-darin');
    fs.mkdirSync(inside);
    await noteRunning(docker());
    expect(await run(all, { marked: () => [inside] })).toBe('ok');
    const [call] = containerCalls();
    expect(call!.request).toEqual({
      paths: [path.join(appdata, 'nextcloud', 'config'), path.join(appdata, 'nextcloud', 'data'), metaDirOf('nextcloud')],
      host: 'homeserver',
      tags: ['kind-docker', `item-${nextcloud.id}`, 'name-nextcloud'],
      excludes: [escapeExclude(inside), ...GENERAL_EXCLUDES],
    });
    // The description as Docker gave it after the stop, and the template; only in the meta folder, gone afterwards.
    expect(JSON.parse(call!.meta![META_FILE]!)).toMatchObject({ Name: '/nextcloud', State: { Status: 'exited' } });
    expect(call!.meta![META_FILE]).toContain(SECRET);
    expect(call!.meta![TEMPLATE_FILE]).toContain(SECRET);
    expect(fs.readdirSync(path.join(metaRoot, 'container'))).toEqual([]);
    // No secret in a step, a detail or the log.
    expect(JSON.stringify(steps())).not.toContain(SECRET);
    expect(logs.join('\n')).not.toContain(SECRET);
    await expectNothingLeftStopped(docker(), units);
  });

  it('leaves out the stored folders that lie in a ticked path, none else (Etappe 16)', async () => {
    // An unticked path of its own: what is left out there does nothing.
    const media = path.join(shares, 'medien');
    fs.mkdirSync(media);
    const plex = container('plex', { paths: ['config', 'transcode'], mounts: [bind(media)] });
    containers.setPathChoice(plex.id, media, false);
    const config = path.join(appdata, 'plex', 'config');
    items.update(plex.id, {
      excluded: [
        path.join(config, 'Cache'), path.join(config, 'Library', 'Metadata [alt]'), path.join(media, 'Filme'),
        path.join(appdata, 'plex', 'transcode'), path.join(appdata, 'anderer', 'x'),
      ],
    });
    await noteRunning(docker());
    expect(await run()).toBe('ok');
    const [call] = containerCalls();
    expect(call!.request.paths).toEqual([config, path.join(appdata, 'plex', 'transcode'), metaDirOf('plex')]);
    expect(call!.request.excludes).toEqual([
      escapeExclude(path.join(config, 'Cache')), escapeExclude(path.join(config, 'Library', 'Metadata [alt]')), ...GENERAL_EXCLUDES,
    ]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('a container that just left out a big folder sets no hold; without the mark it does (Etappe 16)', async () => {
    const plex = container('plex', { paths: ['config'] });
    const settings = new SettingsStore(db);
    items.setSourceState(plex.id, { lastSizeBytes: 100_000_000 });
    settings.set(`shrink-expected:${plex.id}`, '1');
    await noteRunning(docker());
    expect(await run(all, { shrinkExpected: settings })).toBe('ok');
    expect(stepsOf('retention_paused')).toEqual([]);
    expect(items.sourceState(plex.id)).toEqual({ lastSizeBytes: 4096, holdBytes: null });
    expect(settings.get(`shrink-expected:${plex.id}`)).toBeNull();
    items.setSourceState(plex.id, { lastSizeBytes: 100_000_000 });
    expect(await run(all, { shrinkExpected: settings })).toBe('warning');
    expect(stepsOf('retention_paused')).toHaveLength(1);
    expect(items.sourceState(plex.id)).toEqual({ lastSizeBytes: 4096, holdBytes: 100_000_000 });
  });

  it('without a stored folder to leave out, the excludes stay as before (Etappe 16)', async () => {
    container('plex', { paths: ['config'] });
    await noteRunning(docker());
    expect(await run()).toBe('ok');
    expect(containerCalls()[0]!.request.excludes).toEqual([...GENERAL_EXCLUDES]);
  });

  it('forget uses kind-docker', async () => {
    const docs = folder('Dokumente');
    const nextcloud = container('nextcloud');
    expect(await run()).toBe('ok');
    expect(forget.mock.calls.map((c) => c[1].tags)).toEqual([['kind-folder', `item-${docs.id}`], ['kind-docker', `item-${nextcloud.id}`]]);
  });

  it('templates not mounted: warning once per container; template missing: info', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    container('nextcloud', { on: [target, second] });
    fs.rmSync(templatesDir, { recursive: true });
    expect(await run()).toBe('warning');
    expect(stepsOf('templates_not_mounted')).toMatchObject([{ itemName: 'nextcloud', level: 'warning' }]);
    expect(containerCalls()).toHaveLength(2);
    expect(containerCalls().every((c) => c.meta![TEMPLATE_FILE] === undefined)).toBe(true);

    fs.mkdirSync(templatesDir);
    calls = [];
    expect(await run()).toBe('ok');
    expect(stepsOf('template_missing')).toMatchObject([{ itemName: 'nextcloud', level: 'info' }]);
    expect(stepsOf('templates_not_mounted')).toEqual([]);
  });

  it('/dev/shm not usable: container_meta_failed, nothing backed up, started (Nichts bleibt gestoppt)', async () => {
    const nextcloud = container('nextcloud');
    // The meta folder cannot be made (here: a file in its place; on the server: no tmpfs).
    fs.writeFileSync(metaRoot, 'keine Ablage');
    await noteRunning(docker());
    expect(await run()).toBe('error');
    expect(stepsOf('container_meta_failed')).toMatchObject([{ itemName: 'nextcloud', level: 'error' }]);
    expect(backup).not.toHaveBeenCalled();
    expect(ops('stop')).toBe(1);
    expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'error' });
    await expectNothingLeftStopped(docker(), units);
  });

  it('description not readable after the stop: container_meta_failed, started', async () => {
    container('nextcloud');
    const engine = docker();
    await noteRunning(engine);
    const inspect = engine.inspect.bind(engine);
    let count = 0;
    // The first inspect asks before the stop, the second after it (the group layer); the third is the run's.
    vi.spyOn(engine, 'inspect').mockImplementation(async (id, signal) => {
      count += 1;
      if (count === 3) throw new DockerError('inspect', 'unreachable', null, 'ECONNREFUSED');
      return inspect(id, signal);
    });
    expect(await run()).toBe('error');
    expect(stepsOf('container_meta_failed')).toMatchObject([{ itemName: 'nextcloud', level: 'error' }]);
    expect(backup).not.toHaveBeenCalled();
    expect(codes()).toContain('nextcloud:container_started');
    await expectNothingLeftStopped(engine, units);
  });

  it('path_not_saved once per unreadable path per backup', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    const outside = path.resolve('/boot/config/go');
    const gone = path.join(shares, 'Medien-fehlt');
    const nextcloud = container('nextcloud', {
      on: [target, second],
      mounts: [
        { type: 'volume', source: '/var/lib/docker/volumes/cache/_data', destination: '/cache', rw: true },
        bind(outside),
        bind(gone),
      ],
    });
    // Not ticked (the temp folder of Windows lies below „AppData", so the rule alone would tick it there).
    containers.setPathChoice(nextcloud.id, gone, false);
    expect(await run()).toBe('ok');
    const told = stepsOf('path_not_saved');
    expect(told.map((s) => [s.itemName, s.level, s.data.path, s.data.reason])).toEqual([
      ['nextcloud', 'info', '/var/lib/docker/volumes/cache/_data', 'volume'],
      ['nextcloud', 'info', outside, 'outside'],
      ['nextcloud', 'info', gone, 'missing'],
      ['nextcloud', 'info', '/var/lib/docker/volumes/cache/_data', 'volume'],
      ['nextcloud', 'info', outside, 'outside'],
      ['nextcloud', 'info', gone, 'missing'],
    ]);
    // Told right after the start of each backup.
    expect(codes().slice(1, 5)).toEqual([
      'nextcloud:backup_started', 'nextcloud:path_not_saved', 'nextcloud:path_not_saved', 'nextcloud:path_not_saved',
    ]);
  });

  describe('the result of the run', () => {
    it('run result: error for container_start_failed, warning for container_not_healthy; areas [folders, docker]', async () => {
      folder('Dokumente');
      const nextcloud = container('nextcloud');
      await noteRunning(docker());
      docker().failNext('start', new DockerError('start', 'refused', 500, `port is already allocated ${SECRET}`), 2);
      expect(await run()).toBe('error');
      expect(stepsOf('container_start_failed')).toMatchObject([{ itemName: 'nextcloud', level: 'error' }]);
      expect(stepsOf('container_start_failed')[0]!.detail).not.toContain(SECRET);
      expect(runs.get(runId)).toMatchObject({ areas: ['folders', 'docker'], itemCount: 2 });
      // The state is stored: the pair keeps its success; the overview tells the start (start_failed_at).
      expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'ok' });
      expect(containers.settings(nextcloud.id)?.startFailedAt).toBe(START);
      await expectNothingLeftStopped(docker(), units, { off: ['nextcloud'] });
    });

    it('container_not_healthy is a warning', async () => {
      container('nextcloud', { healthcheck: true });
      docker().setHealth('nextcloud', 'starting');
      expect(await run()).toBe('warning');
      expect(stepsOf('container_not_healthy')).toMatchObject([{ itemName: 'nextcloud', level: 'warning' }]);
      expect(runs.get(runId)).toMatchObject({ areas: ['docker'] });
    });

    it('a container without a target says so, and its area counts', async () => {
      const nextcloud = container('nextcloud', { on: [] });
      expect(await run()).toBe('error');
      expect(codes()).toEqual(['nextcloud:no_target']);
      expect(runs.get(runId)).toMatchObject({ areas: ['docker'], itemCount: 0 });
      expect(nextcloud.targetIds).toEqual([]);
    });
  });

  it('no first-upload progress and no yield for container pairs', async () => {
    const box = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'c'.repeat(64), uploadLimitMbit: 10 });
    targets.setLastPrunedAt(box.id, START);
    const nextcloud = container('nextcloud', { on: [box] });
    const uploading = vi.fn<NonNullable<RunnerDeps['uploading']>>(() => null);
    const tried = vi.fn<NonNullable<RunnerDeps['tried']>>();
    expect(await run(all, { uploading, tried })).toBe('ok');
    expect(containerCalls()).toHaveLength(1);
    expect(uploading).not.toHaveBeenCalled();
    expect(tried).not.toHaveBeenCalled();
    const live = events.flatMap((e) => (e.type === 'run' && e.run !== null ? [e.run] : []));
    expect(live.some((one) => one.firstUpload === true || one.remainingSeconds !== undefined)).toBe(false);
    expect(pairs.get(nextcloud.id, box.id)).toMatchObject({ lastResult: 'ok', firstComplete: true, upload: null });
  });

  it('without docker deps: docker_unreachable', async () => {
    const nextcloud = container('nextcloud');
    expect(await run(all, { docker: undefined })).toBe('error');
    expect(steps()).toMatchObject([{ itemName: 'nextcloud', level: 'error', code: 'docker_unreachable', data: { access: 'unreachable' } }]);
    expect(backup).not.toHaveBeenCalled();
    expect(ops('stop')).toBe(0);
    expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'error' });
  });

  it('docker not ok: docker_unreachable for each container, nothing stopped, the folders as before', async () => {
    const docs = folder('Dokumente');
    container('nextcloud');
    docker().setAccess('no_socket');
    expect(await run()).toBe('error');
    expect(stepsOf('docker_unreachable')).toMatchObject([{ itemName: 'nextcloud', data: { access: 'no_socket' } }]);
    expect(calls.map((c) => c.request.paths)).toEqual([[docs.ref]]);
  });

  it('live phase stopping, starting, waiting_healthy', async () => {
    container('nextcloud', { healthcheck: true });
    expect(await run()).toBe('ok');
    const phases = events.flatMap((e) => (e.type === 'run' && e.run?.phase !== undefined ? [[e.run.phase, e.run.itemName]] : []));
    expect(phases).toEqual([['stopping', 'nextcloud'], ['starting', 'nextcloud'], ['waiting_healthy', 'nextcloud']]);
    expect(codes()).toContain('nextcloud:container_started');
    expect(stepsOf('container_started')[0]!.data).toEqual({ healthy: 1, seconds: 0 });
  });

  it('a cancel during the backup of a container: started, the run cancelled, nothing further', async () => {
    container('nextcloud');
    container('mariadb');
    await noteRunning(docker());
    backup.mockImplementationOnce(async () => {
      controller.abort('cancel');
      throw new ResticError('backup', 'cancelled', null, '');
    });
    expect(await run()).toBe('cancelled');
    expect(ops('stop')).toBe(1);
    expect(stepsOf('cancelled')).toMatchObject([{ itemName: 'nextcloud' }]);
    expect(docker().stateOf('mariadb')).toBe('running');
    expect(fs.readdirSync(path.join(metaRoot, 'container'))).toEqual([]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('started meanwhile: a warning after the backup', async () => {
    container('nextcloud');
    await noteRunning(docker());
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      docker().startOutside('nextcloud');
      return outcome();
    });
    expect(await run()).toBe('warning');
    expect(stepsOf('container_started_meanwhile')).toMatchObject([{ itemName: 'nextcloud', level: 'warning' }]);
    await expectNothingLeftStopped(docker(), units);
  });

  it('M5: started meanwhile with two targets: told once, not after every target', async () => {
    const second = localTarget('Zweite Platte', 'ziel2');
    container('nextcloud', { on: [target, second] });
    await noteRunning(docker());
    backup.mockImplementationOnce(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      docker().startOutside('nextcloud');
      return outcome();
    });
    expect(await run()).toBe('warning');
    expect(containerCalls()).toHaveLength(2);
    expect(stepsOf('container_started_meanwhile')).toMatchObject([{ itemName: 'nextcloud', level: 'warning' }]);
    await expectNothingLeftStopped(docker(), units);
  });

  describe('groups over „braucht“ (4c, ED9, P33 to P38)', () => {
    const tagsOfBackups = (): string[] => containerCalls().map((c) => c.request.tags[2]!);
    const resultOf = (item: Item): string | null => pairs.get(item.id, target.id)?.lastResult ?? null;

    it('"Jetzt sichern" of Nextcloud stops Nextcloud, Paperless and MariaDB once and backs up only Nextcloud', async () => {
      const mariadb = container('mariadb');
      const nextcloud = container('nextcloud');
      const paperless = container('paperless');
      container('plex');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      containers.setNeedsByName('paperless', ['mariadb']);
      await noteRunning(docker());
      expect(await run({ kind: 'item', itemId: nextcloud.id })).toBe('ok');
      // Stopped the dependents first (by their age), started exactly in reverse; each once.
      expect(await callOrder(docker(), 'stop')).toEqual(['nextcloud', 'paperless', 'mariadb']);
      expect(await callOrder(docker(), 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
      expect(tagsOfBackups()).toEqual(['name-nextcloud']);
      // The whole group stood while Nextcloud was backed up; a container outside it ran on.
      expect(containerCalls()[0]!.states).toEqual({ mariadb: 'exited', nextcloud: 'exited', paperless: 'exited', plex: 'running' });
      // The members not backed up get no pair and no step but those of the group layer.
      expect(resultOf(mariadb)).toBeNull();
      expect(resultOf(paperless)).toBeNull();
      expect(codes()).toEqual([
        'nextcloud:container_stopped', 'paperless:container_stopped', 'mariadb:container_stopped',
        'nextcloud:backup_started', 'nextcloud:backup_done',
        'mariadb:container_started', 'mariadb:container_downtime', 'paperless:container_started', 'paperless:container_downtime',
        'nextcloud:container_started', 'nextcloud:container_downtime',
      ]);
      expect(runs.get(runId)).toMatchObject({ itemCount: 1, areas: ['docker'] });
      await expectNothingLeftStopped(docker(), units);
    });

    it('Nextcloud and MariaDB both in the run: one stop, both backed up, MariaDB started first', async () => {
      const nextcloud = container('nextcloud');
      const mariadb = container('mariadb');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      await noteRunning(docker());
      expect(await run()).toBe('ok');
      expect(await callOrder(docker(), 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(await callOrder(docker(), 'start')).toEqual(['mariadb', 'nextcloud']);
      // Both backed up within the one stop of the group.
      expect(tagsOfBackups()).toEqual(['name-nextcloud', 'name-mariadb']);
      expect(containerCalls().map((c) => [c.states.nextcloud, c.states.mariadb])).toEqual([['exited', 'exited'], ['exited', 'exited']]);
      expect(codes()).toEqual([
        'nextcloud:container_stopped', 'mariadb:container_stopped',
        'nextcloud:backup_started', 'nextcloud:backup_done',
        'mariadb:template_missing', 'mariadb:backup_started', 'mariadb:backup_done',
        'mariadb:container_started', 'mariadb:container_downtime', 'nextcloud:container_started', 'nextcloud:container_downtime',
      ]);
      expect(resultOf(nextcloud)).toBe('ok');
      expect(resultOf(mariadb)).toBe('ok');
      await expectNothingLeftStopped(docker(), units);
    });

    it('two groups in one run, by their oldest member', async () => {
      // MariaDB is the oldest entry; Plex is older than Nextcloud, which needs MariaDB.
      container('mariadb');
      container('plex');
      container('nextcloud');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      await noteRunning(docker());
      expect(await run()).toBe('ok');
      // The group of MariaDB first (its oldest member is older than Plex), Plex after it on its own.
      expect(tagsOfBackups()).toEqual(['name-nextcloud', 'name-mariadb', 'name-plex']);
      expect(await callOrder(docker(), 'stop')).toEqual(['nextcloud', 'mariadb', 'plex']);
      expect(await callOrder(docker(), 'start')).toEqual(['mariadb', 'nextcloud', 'plex']);
      expect(containerCalls().map((c) => [c.states.nextcloud, c.states.mariadb, c.states.plex])).toEqual([
        ['exited', 'exited', 'running'], ['exited', 'exited', 'running'], ['running', 'running', 'exited'],
      ]);
      await expectNothingLeftStopped(docker(), units);
    });

    it('a needed member switched off is not backed up but stopped and started', async () => {
      const nextcloud = container('nextcloud');
      const mariadb = container('mariadb');
      items.update(mariadb.id, { enabled: false });
      containers.setNeedsByName('nextcloud', ['mariadb']);
      await noteRunning(docker());
      expect(await run()).toBe('ok');
      expect(await callOrder(docker(), 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(await callOrder(docker(), 'start')).toEqual(['mariadb', 'nextcloud']);
      expect(tagsOfBackups()).toEqual(['name-nextcloud']);
      expect(containerCalls()[0]!.states).toEqual({ nextcloud: 'exited', mariadb: 'exited' });
      expect(steps().filter((s) => s.itemName === 'mariadb').map((s) => s.code)).toEqual(['container_stopped', 'container_started', 'container_downtime']);
      expect(resultOf(nextcloud)).toBe('ok');
      expect(resultOf(mariadb)).toBeNull();
      expect(runs.get(runId)).toMatchObject({ itemCount: 1, areas: ['docker'] });
      await expectNothingLeftStopped(docker(), units);
    });

    it('a member whose path is missing: the rest of the group is backed up', async () => {
      const nextcloud = container('nextcloud', { paths: ['config', '!data'] });
      const mariadb = container('mariadb');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      await noteRunning(docker());
      expect(await run()).toBe('error');
      // P61: in a group of more than one the step says so (the member is stopped with its group).
      expect(stepsOf('container_path_missing')).toMatchObject([
        { itemName: 'nextcloud', level: 'error', data: { path: path.join(appdata, 'nextcloud', 'data'), group: 1 } },
      ]);
      // P36: MariaDB needs the stop, so every running member stops; only MariaDB is backed up.
      expect(await callOrder(docker(), 'stop')).toEqual(['nextcloud', 'mariadb']);
      expect(await callOrder(docker(), 'start')).toEqual(['mariadb', 'nextcloud']);
      expect(tagsOfBackups()).toEqual(['name-mariadb']);
      expect(containerCalls()[0]!.states).toEqual({ nextcloud: 'exited', mariadb: 'exited' });
      expect(resultOf(nextcloud)).toBe('error');
      expect(resultOf(mariadb)).toBe('ok');
      await expectNothingLeftStopped(docker(), units);
    });

    it('paused member: no stop, steps for all worked members', async () => {
      const nextcloud = container('nextcloud');
      const paperless = container('paperless');
      const mariadb = container('mariadb');
      containers.setNeedsByName('nextcloud', ['mariadb']);
      containers.setNeedsByName('paperless', ['mariadb']);
      docker().pause('mariadb');
      await noteRunning(docker());
      expect(await run()).toBe('warning');
      expect(steps().map((s) => [s.itemName, s.level, s.code, s.data])).toEqual([
        ['mariadb', 'warning', 'container_paused', {}],
        ['nextcloud', 'warning', 'container_group_refused', { cause: 'paused', by: 'mariadb' }],
        ['paperless', 'warning', 'container_group_refused', { cause: 'paused', by: 'mariadb' }],
      ]);
      expect(ops('stop')).toBe(0);
      expect(backup).not.toHaveBeenCalled();
      // A warning keeps the pairs as they were.
      for (const one of [nextcloud, paperless, mariadb]) expect(resultOf(one)).toBeNull();
      await expectNothingLeftStopped(docker(), units);
    });

    it('areas names docker', async () => {
      folder('Dokumente');
      container('nextcloud');
      const mariadb = container('mariadb');
      items.update(mariadb.id, { enabled: false });
      containers.setNeedsByName('nextcloud', ['mariadb']);
      expect(await run({ kind: 'area', area: 'docker' })).toBe('ok');
      expect(runs.get(runId)).toMatchObject({ areas: ['docker'], itemCount: 1 });
      expect(tagsOfBackups()).toEqual(['name-nextcloud']);
      expect(calls).toHaveLength(1);
    });

    it('started meanwhile: every member named, also one that is not backed up, told once after the backup', async () => {
      container('nextcloud');
      const mariadb = container('mariadb');
      items.update(mariadb.id, { enabled: false });
      containers.setNeedsByName('nextcloud', ['mariadb']);
      await noteRunning(docker());
      backup.mockImplementationOnce(async (repo, request) => {
        calls.push({ repo, request, states: {}, meta: null });
        docker().startOutside('mariadb');
        return outcome();
      });
      expect(await run()).toBe('warning');
      expect(codes()).toEqual([
        'nextcloud:container_stopped', 'mariadb:container_stopped',
        'nextcloud:backup_started', 'nextcloud:backup_done', 'mariadb:container_started_meanwhile',
        'nextcloud:container_started', 'nextcloud:container_downtime',
      ]);
      expect(stepsOf('container_started_meanwhile')).toMatchObject([{ itemName: 'mariadb', level: 'warning' }]);
      await expectNothingLeftStopped(docker(), units);
    });

    it('a needed member that cannot be stopped: nothing backed up, every pair of the group red, all started (ED10)', async () => {
      const nextcloud = container('nextcloud');
      const paperless = container('paperless');
      const mariadb = container('mariadb');
      items.update(mariadb.id, { enabled: false });
      containers.setNeedsByName('nextcloud', ['mariadb']);
      containers.setNeedsByName('paperless', ['mariadb']);
      await noteRunning(docker());
      const engine = docker();
      const stop = engine.stop.bind(engine);
      const mariadbId = (await engine.list()).find((c) => c.name === 'mariadb')!.id;
      vi.spyOn(engine, 'stop').mockImplementation(async (id, wait, options) => {
        // The app's own refusal before Docker is asked: certain, nothing was stopped.
        if (id === mariadbId) throw new DockerError('stop', 'own', null, null);
        return stop(id, wait, options);
      });
      expect(await run()).toBe('error');
      expect(stepsOf('container_stop_failed')).toMatchObject([{ itemName: 'mariadb', level: 'error', data: { group: 1 } }]);
      expect(backup).not.toHaveBeenCalled();
      expect(resultOf(nextcloud)).toBe('error');
      expect(resultOf(paperless)).toBe('error');
      expect(resultOf(mariadb)).toBeNull();
      // MariaDB's entry was written before its stop, so the layer starts it too (Docker answers: it runs).
      expect(await callOrder(docker(), 'start')).toEqual(['mariadb', 'paperless', 'nextcloud']);
      await expectNothingLeftStopped(docker(), units);
    });

    it('a needed member that cannot be started: the run is red, the dependent starts all the same (P37)', async () => {
      container('nextcloud');
      const mariadb = container('mariadb');
      items.update(mariadb.id, { enabled: false });
      containers.setNeedsByName('nextcloud', ['mariadb']);
      await noteRunning(docker());
      const engine = docker();
      const start = engine.start.bind(engine);
      const mariadbId = (await engine.list()).find((c) => c.name === 'mariadb')!.id;
      vi.spyOn(engine, 'start').mockImplementation(async (id, options) => {
        if (id === mariadbId) throw new DockerError('start', 'refused', 500, 'kaputt');
        return start(id, options);
      });
      expect(await run()).toBe('error');
      expect(stepsOf('container_start_failed')).toMatchObject([{ itemName: 'mariadb', level: 'error' }]);
      expect(codes().slice(-2)).toEqual(['nextcloud:container_started', 'nextcloud:container_downtime']);
      await expectNothingLeftStopped(docker(), units, { off: ['mariadb'] });
    });
  });

  it('K1 without copying: a Google Drive a folder closed is left out, no container is stopped for it', async () => {
    const drive = targets.add({ name: 'Google Drive', kind: 'gdrive', repoId: createHash('sha256').update('drive').digest('hex') });
    folder('Fotos', [drive]);
    const nextcloud = container('nextcloud', { on: [target, drive] });
    const mariadb = container('mariadb', { on: [drive] });
    await noteRunning(docker());
    backup.mockImplementation(async (repo, request) => {
      calls.push({ repo, request, states: {}, meta: null });
      if (repo.location === drive.location) throw new ResticError('backup', 'upload_limit', 1, '');
      return outcome();
    });
    expect(await run()).toBe('error');
    // The folder's backup was the one try at Google Drive; Nextcloud is stopped once for the local target only.
    expect(calls.filter((c) => c.repo.location === drive.location)).toHaveLength(1);
    expect(containerCalls().map((c) => [c.request.tags[1], c.repo.location])).toEqual([[`item-${nextcloud.id}`, target.location]]);
    expect(ops('stop')).toBe(1);
    expect(docker().stateOf('mariadb')).toBe('running');
    expect(stepsOf('backup_failed').map((s) => [s.itemName, s.data])).toEqual([
      ['Fotos', { reason: 'upload_limit', targetName: 'Google Drive' }],
      ['nextcloud', { reason: 'upload_limit', targetName: 'Google Drive' }],
      ['mariadb', { reason: 'upload_limit', targetName: 'Google Drive' }],
    ]);
    expect(pairs.get(nextcloud.id, target.id)).toMatchObject({ lastResult: 'ok' });
    for (const item of [nextcloud, mariadb]) expect(pairs.get(item.id, drive.id)).toMatchObject({ lastResult: 'error' });
    await expectNothingLeftStopped(docker(), units);
  });
});
