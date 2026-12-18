import { describe, expect, it, vi } from 'vitest';
import type { AreaKind, LiveRun, RunStep, StepCode, StepLevel } from '../api-types.ts';
import { uniformLimits } from '../limits.ts';
import { COPY_IDS_MAX, ResticError, type CopyOutcome, type CopyProgress, type RepoAccess, type SnapshotInfo } from '../restic/client.ts';
import type { Item } from '../store/items.ts';
import type { CopiedFrom, PairState, PairStore } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import type { TargetHealth } from '../targets/service.ts';
import { runCopySection, type CopyJob, type CopyRunContext } from './copy-run.ts';
import { ABORT_BY_LIMIT, ABORT_BY_STOP, ABORT_BY_YIELD } from './runner.ts';

const PASSWORD = 'ub-test-kopie-geheim';
const TOKEN = 'ub-test-token-1';
const PASSWORD_FILE = '/config/secrets/backup-password';
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const START = '2026-12-06T04:00:00.000Z';
/** The time of the states in the source. */
const STATE_TIME = '2026-12-06T03:02:00.000Z';

function target(id: string, kind: Target['kind'], name = id, uploadLimitMbit: number | null = null): Target {
  return {
    id, name, kind, location: kind === 'local' || kind === 'usb' ? `/mnt/disks/${id}` : `${kind}:${id}`, repoId: id.padEnd(64, '0'),
    createdAt: '2025-01-01T10:00:00.000Z', usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null,
    uploadLimitMbit, schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 },
    signin: null, checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
}

function item(id: string, name: string, kind: AreaKind = 'docker'): Item {
  return {
    id, kind, ref: id, name, enabled: true, excluded: [], createdAt: '2026-01-01T00:00:00.000Z', targetIds: [], retention: null, tickedAt: {},
  };
}

/** A full id of a state: 64 hex signs from a number. */
function sid(n: number): string {
  return n.toString(16).padStart(64, '0');
}

const tagOf = (entry: Item): string[] => [entry.kind === 'vms' ? 'kind-vm' : 'kind-docker', `item-${entry.id}`];

function state(id: string, entry: Item, time = STATE_TIME, original?: string): SnapshotInfo {
  const info: SnapshotInfo = { id, time, tags: [...tagOf(entry), `name-${entry.ref}`], paths: ['/meta'], host: 'unraid-backup', summary: null };
  if (original !== undefined) info.original = original;
  return info;
}

/** The pair store as the run sees it, in memory, with the columns of copied_from (setCopied). */
class FakePairs implements Pick<PairStore, 'get' | 'ensure' | 'update' | 'setUpload' | 'setCopied'> {
  readonly rows = new Map<string, PairState>();
  readonly copiedFrom = new Map<string, CopiedFrom | null>();

  private key(itemId: string, targetId: string): string {
    return `${itemId}|${targetId}`;
  }

  put(itemId: string, targetId: string, fields: Partial<PairState> = {}): void {
    this.rows.set(this.key(itemId, targetId), {
      itemId, targetId, lastSuccessAt: null, lastDurationSeconds: null, lastResult: null, lastWarning: null, lastSnapshotId: null,
      firstComplete: false, upload: null, ...fields,
    });
  }

  get(itemId: string, targetId: string): PairState | null {
    const row = this.rows.get(this.key(itemId, targetId));
    return row === undefined ? null : structuredClone(row);
  }

  ensure(itemId: string, targetId: string): PairState {
    if (!this.rows.has(this.key(itemId, targetId))) this.put(itemId, targetId);
    return this.get(itemId, targetId)!;
  }

  update(itemId: string, targetId: string, patch: Partial<Omit<PairState, 'itemId' | 'targetId' | 'upload'>>): void {
    const row = this.rows.get(this.key(itemId, targetId));
    if (row === undefined) throw new TypeError('no pair');
    for (const [field, value] of Object.entries(patch)) if (value !== undefined) (row as unknown as Record<string, unknown>)[field] = value;
  }

  setUpload(
    itemId: string, targetId: string,
    patch: { doneBytes?: number; totalBytes?: number | null; progressAt?: string | null; rateBytesPerSecond?: number | null },
  ): void {
    const row = this.rows.get(this.key(itemId, targetId));
    if (row === undefined) throw new TypeError('no pair');
    const upload = row.upload ?? { doneBytes: 0, totalBytes: null, rateBytesPerSecond: null, progressAt: null };
    for (const [field, value] of Object.entries(patch)) if (value !== undefined) (upload as Record<string, unknown>)[field] = value;
    // As in the store: upload is null while upload_done_bytes is.
    row.upload = patch.doneBytes === undefined && row.upload === null ? null : upload;
  }

  setCopied(itemId: string, targetId: string, copied: CopiedFrom | null): void {
    if (!this.rows.has(this.key(itemId, targetId))) throw new TypeError('no pair');
    this.copiedFrom.set(this.key(itemId, targetId), copied);
  }
}

type CopyArgs = {
  dest: RepoAccess; source: RepoAccess; ids: string[]; onProgress?: (p: CopyProgress) => void; signal?: AbortSignal; silenceMs?: number;
};
type Behaviour = (args: CopyArgs, world: World) => Promise<CopyOutcome>;

/** A promise that rejects as restic does once `signal` is aborted. */
function cancelledOn(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const fail = (): void => reject(new ResticError('copy', 'cancelled', 130, ''));
    if (signal?.aborted === true) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}

const packs = (packsDone: number, packsTotal: number): CopyProgress => ({ percent: packsDone / packsTotal, packsDone, packsTotal });

interface World {
  ctx: CopyRunContext;
  pairs: FakePairs;
  targets: Map<string, Target>;
  polynomials: Map<string, string>;
  items: Map<string, Item> | null;
  /** The states in each repository, by location. */
  repos: Map<string, SnapshotInfo[]>;
  steps: Omit<RunStep, 'at'>[];
  logs: string[];
  live: Omit<LiveRun, 'id' | 'waiting'>[];
  expected: { targetId: string; delta: number }[];
  tidied: string[];
  failedAt: string[];
  tried: string[];
  /** Every call at restic and at the target service, in order. */
  calls: string[];
  copies: CopyArgs[];
  /** The order withTwoTargets got its two targets in. */
  twoTargets: [string, string][];
  checks: string[];
  reachable: Map<string, boolean>;
  /** One per call of working, aborted with ABORT_BY_LIMIT to change the limit. */
  working: AbortController[];
  uploading: boolean[];
  yieldControl: AbortController;
  run: AbortController;
  stop: AbortController;
  sizes: string[];
  size: number | null;
  clock: { t: number };
  backup: ReturnType<typeof vi.fn>;
  script: Behaviour[];
  section(jobs: readonly CopyJob[]): ReturnType<typeof runCopySection>;
}

/** The default copy of restic: each id not yet in the destination gets a new id with `original`. */
async function plainCopy(args: CopyArgs, world: World): Promise<CopyOutcome> {
  const from = world.repos.get(args.source.location) ?? [];
  const into = world.repos.get(args.dest.location) ?? [];
  world.repos.set(args.dest.location, into);
  const saved: CopyOutcome['saved'] = [];
  for (const id of args.ids) {
    if (into.some((s) => s.original === id)) continue;
    const original = from.find((s) => s.id === id);
    if (original === undefined) throw new ResticError('copy', 'other', 1, 'Fatal: snapshot not found');
    const copied = { ...structuredClone(original), id: sid(0xc0000 + into.length + 1 + world.copies.length * 100), original: id };
    into.push(copied);
    saved.push({ id8: copied.id.slice(0, 8), sourceId8: id.slice(0, 8) });
  }
  args.onProgress?.(packs(args.ids.length, args.ids.length));
  return { saved };
}

function world(options: { targets: Target[]; items?: boolean } = { targets: [] }): World {
  const w = {} as World;
  w.pairs = new FakePairs();
  w.targets = new Map(options.targets.map((t) => [t.id, t]));
  w.polynomials = new Map();
  w.items = options.items === true ? new Map() : null;
  w.repos = new Map();
  w.steps = [];
  w.logs = [];
  w.live = [];
  w.expected = [];
  w.tidied = [];
  w.failedAt = [];
  w.tried = [];
  w.calls = [];
  w.copies = [];
  w.twoTargets = [];
  w.checks = [];
  w.reachable = new Map();
  w.working = [];
  w.uploading = [];
  w.yieldControl = new AbortController();
  w.run = new AbortController();
  w.stop = new AbortController();
  w.sizes = [];
  w.size = GIB;
  w.clock = { t: Date.parse(START) };
  w.backup = vi.fn();
  w.script = [];
  const access = (t: Target): RepoAccess => ({ location: t.location, passwordFile: PASSWORD_FILE });
  const restic = {
    copy: async (dest: RepoAccess, source: RepoAccess, ids: string[], onProgress?: (p: CopyProgress) => void, signal?: AbortSignal,
      silenceMs?: number): Promise<CopyOutcome> => {
      w.calls.push('copy');
      const args = { dest, source, ids: [...ids], onProgress, signal, silenceMs };
      w.copies.push(args);
      const behaviour = w.script.shift() ?? plainCopy;
      return behaviour(args, w);
    },
    listStates: async (repo: RepoAccess, tags: string[], signal?: AbortSignal): Promise<SnapshotInfo[]> => {
      w.calls.push('listStates');
      if (signal?.aborted === true) throw new ResticError('snapshots', 'cancelled', 130, '');
      return (w.repos.get(repo.location) ?? []).filter((s) => tags.every((tag) => s.tags.includes(tag))).map((s) => structuredClone(s));
    },
    backup: w.backup,
  };
  w.ctx = {
    runId: 'run-1',
    targets: { get: (id) => w.targets.get(id) ?? null, chunkerPolynomial: (id) => w.polynomials.get(id) ?? null },
    pairs: w.pairs,
    restic,
    targetService: {
      access,
      check: async (id: string): Promise<TargetHealth> => {
        w.calls.push(`check ${id}`);
        w.checks.push(id);
        return { reachable: w.reachable.get(id) ?? true, freeBytes: null, totalBytes: null };
      },
      withTwoTargets: async <T>(source: Target, dest: Target, call: (dest: RepoAccess, source: RepoAccess) => Promise<T>): Promise<T> => {
        w.twoTargets.push([source.id, dest.id]);
        return call(access(dest), access(source));
      },
    },
    limits: uniformLimits(30_000),
    now: () => new Date(w.clock.t),
    signal: w.run.signal,
    stopSignal: w.stop.signal,
    step: (itemName: string | null, level: StepLevel, code: StepCode, data: RunStep['data'] = {}, detail: string | null = null) => {
      w.steps.push({ itemName, level, code, data, detail });
    },
    announce: (live) => {
      w.live.push(live);
    },
    writePair: (entry, t, patch) => {
      w.pairs.ensure(entry.id, t.id);
      w.pairs.update(entry.id, t.id, patch);
    },
    addExpectedStates: (targetId, delta) => {
      w.expected.push({ targetId, delta });
    },
    tidy: (entry, t) => {
      w.tidied.push(`${entry.id}|${t.id}`);
    },
    failedAt: (targetId) => {
      w.failedAt.push(targetId);
    },
    working: () => {
      const control = new AbortController();
      w.working.push(control);
      return { signal: control.signal, done: () => undefined };
    },
    uploading: (on) => {
      w.uploading.push(on);
      return on ? w.yieldControl.signal : null;
    },
    tried: (entry, t) => {
      w.tried.push(`${entry.id}|${t.id}`);
    },
    firstCopySize: async (source, stateId) => {
      w.sizes.push(`${source.id}|${stateId}`);
      return w.size;
    },
    itemIndex: (entry) => (entry.id === 'mariadb' ? 2 : 1),
    itemCount: 3,
    log: (line) => {
      w.logs.push(line);
    },
  };
  if (w.items !== null) {
    const items = w.items;
    w.ctx.items = { get: (id) => items.get(id) ?? null };
  }
  w.section = (jobs) => runCopySection(w.ctx, jobs);
  return w;
}

const LOKAL = target('lokal', 'local', 'Lokale Platte');
const USB = target('usb', 'usb', 'USB-Platte');
const BOX = target('box', 'storagebox', 'Storage Box');
const DRIVE = target('drive', 'gdrive', 'Google Drive');
const NEXTCLOUD = item('nextcloud', 'Nextcloud');
const MARIADB = item('mariadb', 'MariaDB');

/** The entry has its counting state `stateId` in the source (pair and list), and a pair with the target. */
function counted(w: World, entry: Item, source: Target, stateId: string, fields: Partial<PairState> = {}): CopyJob['members'][number] {
  w.pairs.put(entry.id, source.id, { lastResult: 'ok', lastSnapshotId: stateId, lastSuccessAt: STATE_TIME, firstComplete: true, ...fields });
  const repo = w.repos.get(source.location) ?? [];
  repo.push(state(stateId, entry));
  w.repos.set(source.location, repo);
  w.items?.set(entry.id, entry);
  return { item: entry, stateId, stateTime: STATE_TIME };
}

function job(source: Target, dest: Target, members: CopyJob['members'], first = false): CopyJob {
  return { sourceId: source.id, targetId: dest.id, members, first };
}

const codes = (w: World): StepCode[] => w.steps.map((s) => s.code);

describe('runCopySection', () => {
  it('one call per job with the ids of its members in order, at most COPY_IDS_MAX per call', async () => {
    const w = world({ targets: [LOKAL, USB] });
    const pair = [counted(w, NEXTCLOUD, LOKAL, sid(1)), counted(w, MARIADB, LOKAL, sid(2))];
    const many = Array.from({ length: COPY_IDS_MAX + 1 }, (_, n) => counted(w, item(`app${n}`, `App ${n}`), LOKAL, sid(100 + n)));
    const result = await w.section([job(LOKAL, USB, pair), job(LOKAL, USB, many)]);
    expect(w.copies.map((c) => c.ids)).toEqual([
      [sid(1), sid(2)],
      many.slice(0, COPY_IDS_MAX).map((m) => m.stateId),
      [many[COPY_IDS_MAX]!.stateId],
    ]);
    expect(result.ends).toEqual(Array(2 + COPY_IDS_MAX + 1).fill('ok'));
    expect(result.yielded).toBe(false);
  });

  it('ordinary copies first, first copies last, each in the given order', async () => {
    const w = world({ targets: [LOKAL, USB, BOX, DRIVE] });
    const a = counted(w, item('a', 'A'), LOKAL, sid(1));
    const b = counted(w, item('b', 'B'), LOKAL, sid(2));
    const c = counted(w, item('c', 'C'), LOKAL, sid(3));
    const d = counted(w, item('d', 'D'), LOKAL, sid(4));
    await w.section([job(LOKAL, BOX, [a], true), job(LOKAL, USB, [b]), job(LOKAL, DRIVE, [c], true), job(LOKAL, BOX, [d])]);
    expect(w.copies.map((call) => call.ids[0])).toEqual([sid(2), sid(4), sid(1), sid(3)]);
    // Only a first copy is tried and tells the queue it uploads.
    expect(w.tried).toEqual(['a|box', 'c|drive']);
    expect(w.uploading).toEqual([true, false, true, false]);
  });

  it('withTwoTargets gets source and destination in this order', async () => {
    const w = world({ targets: [LOKAL, BOX] });
    await w.section([job(LOKAL, BOX, [counted(w, NEXTCLOUD, LOKAL, sid(1))])]);
    expect(w.twoTargets).toEqual([['lokal', 'box']]);
    // restic gets the destination first, the source second, and the silence of the destination.
    expect(w.copies[0]!.dest.location).toBe(BOX.location);
    expect(w.copies[0]!.source.location).toBe(LOKAL.location);
    expect(w.copies[0]!.silenceMs).toBe(30_000);
  });

  it('after exit 0 the copy is found by original and the pair gets ok, the end of the copy, its duration, the id in T, firstComplete and copiedFrom (CD21)', async () => {
    const w = world({ targets: [LOKAL, BOX] });
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    w.pairs.put(NEXTCLOUD.id, BOX.id, { lastResult: 'ok', lastSnapshotId: sid(9), lastSuccessAt: '2026-11-29T04:30:00.000Z', firstComplete: true });
    w.script.push(async (args, world) => {
      world.clock.t += 42_000;
      return plainCopy(args, world);
    });
    const result = await w.section([job(LOKAL, BOX, [member])]);
    const copy = w.repos.get(BOX.location)!.find((s) => s.original === sid(1))!;
    expect(w.pairs.get(NEXTCLOUD.id, BOX.id)).toEqual({
      itemId: NEXTCLOUD.id, targetId: BOX.id, lastResult: 'ok', lastSuccessAt: '2026-12-06T04:00:42.000Z', lastDurationSeconds: 42,
      lastWarning: null, lastSnapshotId: copy.id, firstComplete: true, upload: null,
    });
    expect(w.pairs.copiedFrom.get(`${NEXTCLOUD.id}|${BOX.id}`)).toEqual({ targetId: LOKAL.id, stateAt: STATE_TIME });
    expect(w.steps).toEqual([{
      itemName: 'Nextcloud', level: 'info', code: 'copy_done', detail: null,
      data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox', stateTime: STATE_TIME, durationSeconds: 42 },
    }]);
    expect(result.ends).toEqual(['ok']);
    expect(w.calls).toEqual(['copy', 'listStates']);
  });

  it('a yellow state of the source stays yellow in the target and is not thinned (CP39)', async () => {
    const w = world({ targets: [LOKAL, USB] });
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1), { lastResult: 'warning', lastWarning: 'unreadable' });
    const result = await w.section([job(LOKAL, USB, [member])]);
    expect(w.pairs.get(NEXTCLOUD.id, USB.id)).toMatchObject({ lastResult: 'warning', lastWarning: 'unreadable', firstComplete: true });
    expect(w.tidied).toEqual([]);
    expect(result.ends).toEqual(['warning']);
    // A yellow pair in Q whose counting state is another one: the copied state is not yellow.
    const other = world({ targets: [LOKAL, USB] });
    const older = counted(other, NEXTCLOUD, LOKAL, sid(1), { lastResult: 'warning', lastWarning: 'unreadable' });
    other.pairs.update(NEXTCLOUD.id, LOKAL.id, { lastSnapshotId: sid(5) });
    await other.section([job(LOKAL, USB, [older])]);
    expect(other.pairs.get(NEXTCLOUD.id, USB.id)).toMatchObject({ lastResult: 'ok', lastWarning: null });
    expect(other.tidied).toEqual([`${NEXTCLOUD.id}|${USB.id}`]);
  });

  it('exit 0 without a state of that original: copy_failed other, pair red', async () => {
    const w = world({ targets: [LOKAL, BOX] });
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    // T counts an older state: copy_failed names its time from the list the section read.
    const before = '2026-11-29T03:02:00.000Z';
    w.repos.set(BOX.location, [state(sid(7), NEXTCLOUD, before, sid(6))]);
    w.pairs.put(NEXTCLOUD.id, BOX.id, { lastResult: 'ok', lastSnapshotId: sid(7), lastSuccessAt: '2026-11-29T04:30:00.000Z', firstComplete: true });
    w.script.push(async () => ({ saved: [] }));
    const result = await w.section([job(LOKAL, BOX, [member])]);
    expect(w.steps).toEqual([{
      itemName: 'Nextcloud', level: 'error', code: 'copy_failed', detail: null,
      data: { sourceName: 'Lokale Platte', targetName: 'Storage Box', targetKind: 'storagebox', reason: 'other', stateTime: before },
    }]);
    expect(w.pairs.get(NEXTCLOUD.id, BOX.id)).toMatchObject({
      lastResult: 'error', lastSnapshotId: sid(7), lastSuccessAt: '2026-11-29T04:30:00.000Z',
    });
    expect(w.pairs.copiedFrom.has(`${NEXTCLOUD.id}|${BOX.id}`)).toBe(false);
    expect(w.failedAt).toEqual([BOX.id]);
    expect(w.tidied).toEqual([]);
    expect(result.ends).toEqual(['error']);
    // No check after a copy restic called a success.
    expect(w.checks).toEqual([]);
  });

  it('a second copy that stores nothing finds the state of the first and adds 0 expected states', async () => {
    const w = world({ targets: [LOKAL, USB] });
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    await w.section([job(LOKAL, USB, [member])]);
    const first = w.pairs.get(NEXTCLOUD.id, USB.id)!.lastSnapshotId;
    expect(w.expected).toEqual([{ targetId: USB.id, delta: 1 }]);
    w.expected.length = 0;
    w.steps.length = 0;
    const result = await w.section([job(LOKAL, USB, [member])]);
    expect(w.repos.get(USB.location)).toHaveLength(1);
    expect(w.pairs.get(NEXTCLOUD.id, USB.id)!.lastSnapshotId).toBe(first);
    expect(w.expected.reduce((sum, e) => sum + e.delta, 0)).toBe(0);
    expect(codes(w)).toEqual(['copy_done']);
    expect(result.ends).toEqual(['ok']);
  });

  it('expected states grow by the saved lines', async () => {
    const w = world({ targets: [LOKAL, USB] });
    const members = [counted(w, NEXTCLOUD, LOKAL, sid(1)), counted(w, MARIADB, LOKAL, sid(2))];
    await w.section([job(LOKAL, USB, members)]);
    expect(w.expected).toEqual([{ targetId: USB.id, delta: 2 }]);
  });

  it('an ok copy goes into tidy', async () => {
    const w = world({ targets: [LOKAL, USB] });
    await w.section([job(LOKAL, USB, [counted(w, NEXTCLOUD, LOKAL, sid(1)), counted(w, MARIADB, LOKAL, sid(2))])]);
    expect(w.tidied).toEqual([`${NEXTCLOUD.id}|${USB.id}`, `${MARIADB.id}|${USB.id}`]);
  });

  describe('failures', () => {
    async function failWith(err: ResticError, dest: Target = BOX, setUp?: (w: World) => void): Promise<World> {
      const w = world({ targets: [LOKAL, USB, BOX, DRIVE] });
      const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
      setUp?.(w);
      w.script.push(async () => {
        throw err;
      });
      await w.section([job(LOKAL, dest, [member])]);
      return w;
    }
    const failedData = (w: World) => w.steps.find((s) => s.code === 'copy_failed')!.data;

    it('CD17: full, Google, timed out and stalled name the target without a check; locked stays locked (CP37)', async () => {
      const cases: [ResticError, Target, Record<string, unknown>][] = [
        [new ResticError('copy', 'target_full', 1, ''), BOX, { reason: 'target_full' }],
        [new ResticError('copy', 'upload_limit', 1, ''), DRIVE, { reason: 'upload_limit' }],
        // Google's words at any other target: other, and no check either.
        [new ResticError('copy', 'upload_limit', 1, ''), BOX, { reason: 'other' }],
        [new ResticError('copy', 'timed_out', null, '', 3_600_000), BOX, { reason: 'timed_out', limitSeconds: 3600 }],
        [new ResticError('copy', 'stalled', null, '', 900_000), BOX, { reason: 'stalled', limitSeconds: 900 }],
        [new ResticError('copy', 'locked', 11, ''), BOX, { reason: 'locked' }],
      ];
      for (const [err, dest, data] of cases) {
        const w = await failWith(err, dest);
        expect(w.checks).toEqual([]);
        expect(failedData(w)).toMatchObject({ ...data, targetName: dest.name, targetKind: dest.kind, sourceName: 'Lokale Platte' });
        if (!('limitSeconds' in data)) expect(failedData(w)).not.toHaveProperty('limitSeconds');
      }
    });

    it('CD17: any other kind checks the source, then the target: source_unreachable, target_unreachable, else the kind of restic', async () => {
      const missing = new ResticError('copy', 'repo_missing', 10, '');
      const source = await failWith(missing, BOX, (w) => w.reachable.set(LOKAL.id, false));
      expect(source.checks).toEqual([LOKAL.id]);
      expect(failedData(source)).toMatchObject({ reason: 'source_unreachable' });
      const dest = await failWith(missing, BOX, (w) => w.reachable.set(BOX.id, false));
      expect(dest.checks).toEqual([LOKAL.id, BOX.id]);
      expect(failedData(dest)).toMatchObject({ reason: 'target_unreachable' });
      for (const kind of ['repo_missing', 'wrong_password', 'not_installed', 'killed', 'other'] as const) {
        const both = await failWith(new ResticError('copy', kind, 1, ''));
        expect(both.checks).toEqual([LOKAL.id, BOX.id]);
        expect(failedData(both)).toMatchObject({ reason: kind });
      }
      // A cancel this run did not ask for: restic was ended from outside.
      const outside = await failWith(new ResticError('copy', 'cancelled', 130, ''));
      expect(outside.checks).toEqual([LOKAL.id, BOX.id]);
      expect(failedData(outside)).toMatchObject({ reason: 'other' });
      expect(codes(outside)).toEqual(['copy_failed']);
    });

    it('a failed copy: pair red, target in failedAt except when full, no direct backup after it', async () => {
      const before = { lastResult: 'ok' as const, lastSnapshotId: sid(7), lastSuccessAt: '2026-11-29T04:30:00.000Z', firstComplete: true };
      const w = await failWith(new ResticError('copy', 'other', 1, ''), BOX, (x) => x.pairs.put(NEXTCLOUD.id, BOX.id, before));
      expect(w.pairs.get(NEXTCLOUD.id, BOX.id)).toMatchObject({ ...before, lastResult: 'error' });
      expect(w.failedAt).toEqual([BOX.id]);
      expect(w.backup).not.toHaveBeenCalled();
      expect(w.calls).toEqual(['copy', `check ${LOKAL.id}`, `check ${BOX.id}`]);
      expect(w.expected).toEqual([]);
      expect(w.tidied).toEqual([]);
      // No list of T was read: the state before is not known to the step.
      expect(failedData(w).stateTime).toBeNull();
      const full = await failWith(new ResticError('copy', 'target_full', 1, ''));
      expect(full.failedAt).toEqual([]);
      expect(full.pairs.get(NEXTCLOUD.id, BOX.id)).toMatchObject({ lastResult: 'error' });
      expect(full.backup).not.toHaveBeenCalled();
      // The log gets the kind and the exit code.
      expect(w.logs.some((line) => line.includes('restic copy: other (exit code 1)'))).toBe(true);
    });

    it("restic's text only when both targets are paths; no step, error or log line holds the password", async () => {
      const pathText = 'Fatal: repository does not exist: unable to open config file: stat /mnt/disks/usb/config: no such file';
      const paths = await failWith(new ResticError('copy', 'repo_missing', 10, pathText), USB);
      expect(paths.steps.find((s) => s.code === 'copy_failed')!.detail).toBe(pathText);
      const remoteText = `Fatal: unable to open repository at rclone:quelle:unraid-backup: pass = ${PASSWORD} token = ${TOKEN}`;
      for (const [source, dest] of [[LOKAL, BOX], [BOX, LOKAL]] as const) {
        const w = world({ targets: [LOKAL, BOX] });
        const member = counted(w, NEXTCLOUD, source, sid(1));
        w.script.push(async () => {
          throw new ResticError('copy', 'repo_missing', 10, remoteText);
        });
        const result = await w.section([job(source, dest, [member])]);
        const step = w.steps.find((s) => s.code === 'copy_failed')!;
        expect(step.detail).toBeNull();
        const told = JSON.stringify([w.steps, w.logs, w.live, result]);
        expect(told).not.toContain(PASSWORD);
        expect(told).not.toContain(TOKEN);
        expect(told).not.toContain('rclone:quelle');
        // The password goes to restic only as a file, never as its value.
        expect(JSON.stringify(w.copies.map((c) => [c.dest, c.source, c.ids]))).not.toContain(PASSWORD);
      }
    });
  });

  it('copy_mismatch once per run and pair of targets, never with an unknown polynomial', async () => {
    const w = world({ targets: [LOKAL, USB, BOX, DRIVE] });
    w.polynomials.set(LOKAL.id, '2c2b9af37e5a1d');
    w.polynomials.set(USB.id, '3da3358b4dc173');
    w.polynomials.set(BOX.id, '2c2b9af37e5a1d');
    const a = counted(w, NEXTCLOUD, LOKAL, sid(1));
    const b = counted(w, MARIADB, LOKAL, sid(2));
    await w.section([job(LOKAL, USB, [a]), job(LOKAL, USB, [b]), job(LOKAL, BOX, [a]), job(LOKAL, DRIVE, [a])]);
    expect(w.steps.filter((s) => s.code === 'copy_mismatch')).toEqual([
      { itemName: null, level: 'info', code: 'copy_mismatch', data: { sourceName: 'Lokale Platte', targetName: 'USB-Platte' }, detail: null },
    ]);
    // The next run tells it again, once.
    w.steps.length = 0;
    await w.section([job(LOKAL, USB, [a]), job(LOKAL, USB, [b])]);
    expect(codes(w).filter((code) => code === 'copy_mismatch')).toHaveLength(1);
  });

  it('a changed limit ends the copy and starts it again: limit_changed with copy: 1', async () => {
    for (const first of [false, true]) {
      const w = world({ targets: [LOKAL, BOX] });
      const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
      w.script.push(async (args, world) => {
        args.onProgress?.(packs(2, 10));
        world.targets.set(BOX.id, { ...BOX, uploadLimitMbit: 20 });
        world.working.at(-1)!.abort(ABORT_BY_LIMIT);
        return cancelledOn(args.signal);
      });
      const result = await w.section([job(LOKAL, BOX, [member], first)]);
      expect(w.copies).toHaveLength(2);
      expect(w.working).toHaveLength(2);
      expect(w.steps.filter((s) => s.code === 'limit_changed')).toEqual([{
        itemName: 'Nextcloud', level: 'info', code: 'limit_changed', detail: null,
        data: { targetName: 'Storage Box', fromMbit: null, toMbit: 20, copy: 1 },
      }]);
      expect(w.live.some((live) => live.restarting === true)).toBe(true);
      // The new attempt runs with the new limit, and the step of the copy names it.
      expect(w.live.at(-1)).toMatchObject({ uploadLimitMbit: 20 });
      expect(w.steps.at(-1)).toMatchObject({ code: 'copy_done', data: { uploadLimitMbit: 20 } });
      expect(result.ends).toEqual(['ok']);
      // A first copy begins again from step 3: its size is asked once per attempt, it is tried once.
      expect(w.sizes).toHaveLength(first ? 2 : 0);
      expect(w.tried).toHaveLength(first ? 1 : 0);
      if (first) expect(w.pairs.get(NEXTCLOUD.id, BOX.id)!.upload).toMatchObject({ doneBytes: GIB, totalBytes: GIB, rateBytesPerSecond: null });
    }
  });

  it('a first copy makes room: upload_paused yield with copy: 1, no further first copy, yielded', async () => {
    const w = world({ targets: [LOKAL, USB, BOX, DRIVE] });
    const ordinary = counted(w, MARIADB, LOKAL, sid(2));
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    w.script.push(plainCopy);
    w.script.push(async (args, world) => {
      args.onProgress?.(packs(1, 4));
      world.yieldControl.abort(ABORT_BY_YIELD);
      return cancelledOn(args.signal);
    });
    const result = await w.section([job(LOKAL, BOX, [member], true), job(LOKAL, USB, [ordinary]), job(LOKAL, DRIVE, [member], true)]);
    expect(result.yielded).toBe(true);
    expect(w.copies.map((c) => c.dest.location)).toEqual([USB.location, BOX.location]);
    expect(w.steps.filter((s) => s.code === 'upload_paused')).toEqual([{
      itemName: 'Nextcloud', level: 'info', code: 'upload_paused', detail: null,
      data: { targetName: 'Storage Box', reason: 'yield', doneBytes: GIB / 4, totalBytes: GIB, copy: 1 },
    }]);
    // The progress is stored; the pair counts for nothing and is not red.
    expect(w.pairs.get(NEXTCLOUD.id, BOX.id)).toMatchObject({ lastResult: null, firstComplete: false, upload: { doneBytes: GIB / 4, totalBytes: GIB } });
    expect(result.ends).toEqual(['ok']);
    expect(w.uploading).toEqual([true, false]);
    expect(w.failedAt).toEqual([]);
  });

  it('in a group of a first copy, a member complete in T is copied along without a progress of its own', async () => {
    const w = world({ targets: [LOKAL, BOX] });
    const fresh = counted(w, NEXTCLOUD, LOKAL, sid(1));
    const complete = counted(w, MARIADB, LOKAL, sid(2));
    w.pairs.put(MARIADB.id, BOX.id, { lastResult: 'ok', lastSnapshotId: sid(8), firstComplete: true });
    w.script.push(async (args, world) => {
      args.onProgress?.(packs(1, 2));
      world.yieldControl.abort(ABORT_BY_YIELD);
      return cancelledOn(args.signal);
    });
    const result = await w.section([job(LOKAL, BOX, [fresh, complete], true)]);
    expect(w.copies.map((c) => c.ids)).toEqual([[sid(1), sid(2)]]);
    expect(w.tried).toEqual([`${NEXTCLOUD.id}|${BOX.id}`]);
    expect(w.sizes).toEqual([`${LOKAL.id}|${sid(1)}`]);
    expect(w.steps.map((s) => [s.itemName, s.code])).toEqual([['Nextcloud', 'upload_paused']]);
    expect(w.pairs.get(MARIADB.id, BOX.id)).toMatchObject({ lastResult: 'ok', upload: null });
    expect(w.live[1]).toMatchObject({ itemName: 'Nextcloud, MariaDB', doneBytes: GIB / 2, totalBytes: GIB });
    expect(result).toEqual({ ends: [], yielded: true });
  });

  it('a first copy asked to make room before restic starts does not start it', async () => {
    const w = world({ targets: [LOKAL, BOX] });
    w.yieldControl.abort(ABORT_BY_YIELD);
    const result = await w.section([job(LOKAL, BOX, [counted(w, NEXTCLOUD, LOKAL, sid(1))], true)]);
    expect(w.copies).toEqual([]);
    expect(result).toEqual({ ends: [], yielded: true });
    expect(codes(w)).toEqual(['upload_paused']);
  });

  it('a cancel during a first copy: upload_paused cancelled; during another copy: cancelled with copy: 1', async () => {
    for (const first of [true, false]) {
      const w = world({ targets: [LOKAL, USB, BOX] });
      const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
      const later = counted(w, MARIADB, LOKAL, sid(2));
      w.script.push(async (args, world) => {
        args.onProgress?.(packs(1, 2));
        world.run.abort();
        return cancelledOn(args.signal);
      });
      const result = await w.section([job(LOKAL, BOX, [member], first), job(LOKAL, USB, [later], first)]);
      // The section ends: no further call, no check.
      expect(w.copies).toHaveLength(1);
      expect(w.checks).toEqual([]);
      expect(result.ends).toEqual(['cancelled']);
      expect(w.steps).toEqual([first
        ? {
          itemName: 'Nextcloud', level: 'warning', code: 'upload_paused', detail: null,
          data: { targetName: 'Storage Box', reason: 'cancelled', doneBytes: GIB / 2, totalBytes: GIB, copy: 1 },
        }
        : { itemName: 'Nextcloud', level: 'warning', code: 'cancelled', detail: null, data: { targetName: 'Storage Box', copy: 1 } }]);
      // The pair stays as it was (a first copy keeps its progress).
      expect(w.pairs.get(NEXTCLOUD.id, BOX.id)).toMatchObject({ lastResult: null, lastSnapshotId: null });
      expect(w.failedAt).toEqual([]);
    }
  });

  it('a stop: interrupted with copy: 1', async () => {
    for (const first of [false, true]) {
      const w = world({ targets: [LOKAL, BOX] });
      const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
      w.script.push(async (args, world) => {
        world.stop.abort();
        world.run.abort(ABORT_BY_STOP);
        return cancelledOn(args.signal);
      });
      const result = await w.section([job(LOKAL, BOX, [member], first)]);
      expect(result.ends).toEqual(['interrupted']);
      expect(w.steps).toEqual([
        { itemName: 'Nextcloud', level: 'warning', code: 'interrupted', detail: null, data: { targetName: 'Storage Box', copy: 1 } },
      ]);
    }
  });

  it('an abort between two calls is told once without a name, and no further call begins', async () => {
    const w = world({ targets: [LOKAL, USB, BOX] });
    const tidy = w.ctx.tidy;
    w.ctx.tidy = (entry, t) => {
      tidy(entry, t);
      w.run.abort();
    };
    const jobs = [job(LOKAL, USB, [counted(w, NEXTCLOUD, LOKAL, sid(1))]), job(LOKAL, BOX, [counted(w, MARIADB, LOKAL, sid(2))])];
    const result = await w.section(jobs);
    expect(w.copies).toHaveLength(1);
    expect(result.ends).toEqual(['ok', 'cancelled']);
    expect(codes(w)).toEqual(['copy_done', 'cancelled']);
    expect(w.steps.at(-1)).toEqual({ itemName: null, level: 'warning', code: 'cancelled', detail: null, data: { copy: 1 } });
  });

  it('an abort while the copied state is looked for: the pair stays as it was, the section ends', async () => {
    const w = world({ targets: [LOKAL, USB, BOX] });
    w.script.push(async (args, world) => {
      const outcome = await plainCopy(args, world);
      world.run.abort();
      return outcome;
    });
    const jobs = [job(LOKAL, USB, [counted(w, NEXTCLOUD, LOKAL, sid(1))]), job(LOKAL, BOX, [counted(w, MARIADB, LOKAL, sid(2))])];
    const result = await w.section(jobs);
    expect(w.copies).toHaveLength(1);
    expect(result.ends).toEqual(['cancelled']);
    expect(w.steps).toEqual([{ itemName: 'Nextcloud', level: 'warning', code: 'cancelled', detail: null, data: { targetName: 'USB-Platte', copy: 1 } }]);
    expect(w.pairs.get(NEXTCLOUD.id, USB.id)).toMatchObject({ lastResult: null, lastSnapshotId: null });
    expect(w.failedAt).toEqual([]);
  });

  it('a begun first copy goes on with a plain copy: no other restic call before it, no extra step', async () => {
    const w = world({ targets: [LOKAL, BOX] });
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    w.pairs.put(NEXTCLOUD.id, BOX.id, {
      lastResult: 'error', upload: { doneBytes: 300 * MIB, totalBytes: GIB, rateBytesPerSecond: null, progressAt: '2026-12-05T04:30:00.000Z' },
    });
    w.script.push(async (args, world) => {
      // restic counts only the packs still missing.
      args.onProgress?.(packs(0, 6));
      args.onProgress?.(packs(3, 6));
      return plainCopy(args, world);
    });
    const result = await w.section([job(LOKAL, BOX, [member], true)]);
    expect(w.calls).toEqual(['copy', 'listStates']);
    expect(codes(w)).toEqual(['copy_done']);
    expect(result.ends).toEqual(['ok']);
    const done = w.live.map((live) => live.doneBytes).filter((bytes) => bytes !== undefined);
    expect(done[0]).toBe(300 * MIB);
    expect(Math.min(...(done as number[]))).toBe(300 * MIB);
    expect(done).toEqual([...done].sort((x, y) => x! - y!));
    expect(w.pairs.get(NEXTCLOUD.id, BOX.id)).toMatchObject({ lastResult: 'ok', firstComplete: true, upload: { doneBytes: GIB, totalBytes: GIB } });
  });

  it('the live state names source, target and the share of packs', async () => {
    const box = target('box', 'storagebox', 'Storage Box', 40);
    const w = world({ targets: [LOKAL, USB, box] });
    w.script.push(async (args, world) => {
      args.onProgress?.(packs(4, 10));
      return plainCopy(args, world);
    });
    await w.section([job(LOKAL, USB, [counted(w, MARIADB, LOKAL, sid(2))])]);
    expect(w.live[0]).toEqual({
      itemName: 'MariaDB', itemIndex: 2, itemCount: 3, targetName: 'USB-Platte', copyFrom: 'Lokale Platte', percent: null,
      targetId: 'usb', area: 'docker',
    });
    expect(w.live[1]).toEqual({
      itemName: 'MariaDB', itemIndex: 2, itemCount: 3, targetName: 'USB-Platte', copyFrom: 'Lokale Platte', percent: 0.4,
      targetId: 'usb', area: 'docker',
    });
    // A first copy: its bytes are the share of the packs of the size, how long it still takes by the limit.
    const first = world({ targets: [LOKAL, box] });
    first.script.push(async (args, world) => {
      args.onProgress?.(packs(4, 10));
      return plainCopy(args, world);
    });
    await first.section([job(LOKAL, box, [counted(first, NEXTCLOUD, LOKAL, sid(1))], true)]);
    const rest = Math.ceil((GIB - Math.floor(0.4 * GIB)) / (40 * 125_000));
    expect(first.live[1]).toEqual({
      itemName: 'Nextcloud', itemIndex: 1, itemCount: 3, targetName: 'Storage Box', uploadLimitMbit: 40, copyFrom: 'Lokale Platte',
      firstUpload: true, percent: 0.4, doneBytes: Math.floor(0.4 * GIB), totalBytes: GIB, remainingSeconds: rest,
      targetId: 'box', area: 'docker',
    });
    // Without a size: only the percent (CP40).
    const unknown = world({ targets: [LOKAL, box] });
    unknown.size = null;
    unknown.script.push(async (args, world) => {
      args.onProgress?.(packs(4, 10));
      return plainCopy(args, world);
    });
    await unknown.section([job(LOKAL, box, [counted(unknown, NEXTCLOUD, LOKAL, sid(1))], true)]);
    expect(unknown.live[1]).not.toHaveProperty('doneBytes');
    expect(unknown.live[1]).toMatchObject({ firstUpload: true, percent: 0.4 });
  });

  it('the live state of a copy names the target of the copy and the kind of the lead member', async () => {
    // A group of a VM and a folder (the lead first): the kind is the lead's, the target the one copied into.
    const vm = item('vm1', 'Windows', 'vms');
    const docs = item('docs', 'Dokumente', 'folders');
    const w = world({ targets: [LOKAL, USB] });
    w.script.push(async (args, world) => {
      args.onProgress?.(packs(4, 10));
      return plainCopy(args, world);
    });
    await w.section([job(LOKAL, USB, [counted(w, vm, LOKAL, sid(7)), counted(w, docs, LOKAL, sid(8))])]);
    expect(w.live.length).toBeGreaterThan(1);
    for (const live of w.live) expect(live).toMatchObject({ itemName: 'Windows, Dokumente', targetId: 'usb', area: 'vms', copyFrom: 'Lokale Platte' });
    // Never the source's id, and nothing new in a step.
    expect(JSON.stringify(w.live)).not.toContain('"targetId":"lokal"');
    for (const step of w.steps) {
      expect(step.data).not.toHaveProperty('targetId');
      expect(step.data).not.toHaveProperty('area');
    }
    // A changed limit announces the restart with the same two fields.
    const box = target('box', 'storagebox', 'Storage Box', 40);
    const limited = world({ targets: [LOKAL, box] });
    limited.script.push(async (args, world) => {
      world.targets.set(box.id, { ...box, uploadLimitMbit: 20 });
      world.working.at(-1)!.abort(ABORT_BY_LIMIT);
      return cancelledOn(args.signal);
    });
    await limited.section([job(LOKAL, box, [counted(limited, NEXTCLOUD, LOKAL, sid(1))])]);
    const restart = limited.live.find((live) => live.restarting === true);
    expect(restart).toMatchObject({ targetId: 'box', area: 'docker', uploadLimitMbit: 20 });
  });

  it('a member removed or switched off meanwhile is passed over without a step', async () => {
    const w = world({ targets: [LOKAL, USB], items: true });
    const kept = counted(w, NEXTCLOUD, LOKAL, sid(1));
    const removed = counted(w, MARIADB, LOKAL, sid(2));
    const off = counted(w, item('redis', 'Redis'), LOKAL, sid(3));
    w.items!.delete(MARIADB.id);
    w.items!.set('redis', { ...off.item, enabled: false });
    await w.section([job(LOKAL, USB, [removed, kept, off])]);
    expect(w.copies.map((c) => c.ids)).toEqual([[sid(1)]]);
    expect(w.steps.map((s) => s.itemName)).toEqual(['Nextcloud']);
    // All members gone, or the source or the target removed: no call, no step.
    const gone = world({ targets: [LOKAL, USB], items: true });
    const alone = counted(gone, MARIADB, LOKAL, sid(2));
    gone.items!.delete(MARIADB.id);
    const result = await gone.section([job(LOKAL, USB, [alone]), job(BOX, USB, [alone]), job(LOKAL, BOX, [alone])]);
    expect(gone.copies).toEqual([]);
    expect(gone.steps).toEqual([]);
    expect(result).toEqual({ ends: [], yielded: false });
    // Without the store of entries: a removed entry has lost its pair with the source.
    const bare = world({ targets: [LOKAL, USB] });
    const lost = counted(bare, MARIADB, LOKAL, sid(2));
    bare.pairs.rows.delete(`${MARIADB.id}|${LOKAL.id}`);
    await bare.section([job(LOKAL, USB, [lost])]);
    expect(bare.copies).toEqual([]);
    expect(bare.steps).toEqual([]);
  });

  it('never throws: a pair that cannot be written is logged and counts as an error', async () => {
    const w = world({ targets: [LOKAL, USB] });
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    w.ctx.writePair = () => {
      throw new Error('database is locked');
    };
    const result = await w.section([job(LOKAL, USB, [member])]);
    expect(result.ends).toEqual(['error']);
    expect(w.logs.some((line) => line.includes('database is locked'))).toBe(true);
  });
});

describe('runCopySection: K1, a Google Drive closed in the run', () => {
  /** The run's side of K1: which targets are closed, and what the section told it. */
  function closing(w: World, closed: Map<string, 'upload_limit' | 'target_full'>, resumed = false): [string, string][] {
    const told: [string, string][] = [];
    w.ctx.closed = (t) => closed.get(t.id) ?? null;
    w.ctx.refused = (t, reason) => void told.push([t.id, reason]);
    w.ctx.resumed = resumed;
    return told;
  }

  it('a copy that fails tells the run its reason, whatever it is (the run decides what closes)', async () => {
    for (const kind of ['upload_limit', 'target_full', 'locked'] as const) {
      const w = world({ targets: [LOKAL, DRIVE] });
      const told = closing(w, new Map());
      const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
      w.script.push(async () => {
        throw new ResticError('copy', kind, 1, '');
      });
      await w.section([job(LOKAL, DRIVE, [member])]);
      expect(told).toEqual([[DRIVE.id, kind]]);
    }
  });

  it('a copy into a closed target: restic not called, copy_failed with the reason for each member, the pairs red', async () => {
    const w = world({ targets: [LOKAL, DRIVE] });
    const told = closing(w, new Map([[DRIVE.id, 'upload_limit']]));
    const before = { lastResult: 'ok' as const, lastSnapshotId: sid(7), lastSuccessAt: '2026-11-29T04:30:00.000Z', firstComplete: true };
    w.pairs.put(NEXTCLOUD.id, DRIVE.id, before);
    const members = [counted(w, NEXTCLOUD, LOKAL, sid(1)), counted(w, MARIADB, LOKAL, sid(2))];
    const result = await w.section([job(LOKAL, DRIVE, members)]);
    expect(w.copies).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(told).toEqual([]);
    expect(result.ends).toEqual(['error', 'error']);
    expect(w.steps.map((s) => [s.itemName, s.level, s.code, s.data, s.detail])).toEqual([
      ['Nextcloud', 'error', 'copy_failed', {
        sourceName: 'Lokale Platte', targetKind: 'gdrive', reason: 'upload_limit', stateTime: null, targetName: 'Google Drive',
      }, null],
      ['MariaDB', 'error', 'copy_failed', {
        sourceName: 'Lokale Platte', targetKind: 'gdrive', reason: 'upload_limit', stateTime: null, targetName: 'Google Drive',
      }, null],
    ]);
    expect(w.pairs.get(NEXTCLOUD.id, DRIVE.id)).toMatchObject({ ...before, lastResult: 'error' });
    expect(w.pairs.get(MARIADB.id, DRIVE.id)).toMatchObject({ lastResult: 'error' });
  });

  it('the run „Hochladen fortgesetzt“: a first copy into a closed target is not started, nothing new entered, its progress kept', async () => {
    const w = world({ targets: [LOKAL, DRIVE] });
    closing(w, new Map([[DRIVE.id, 'target_full']]), true);
    const member = counted(w, NEXTCLOUD, LOKAL, sid(1));
    w.pairs.put(NEXTCLOUD.id, DRIVE.id, { firstComplete: false });
    w.pairs.setUpload(NEXTCLOUD.id, DRIVE.id, { doneBytes: 3 * GIB, totalBytes: 10 * GIB });
    const before = w.pairs.get(NEXTCLOUD.id, DRIVE.id);
    const result = await w.section([job(LOKAL, DRIVE, [member], true)]);
    expect(w.copies).toEqual([]);
    expect(w.sizes).toEqual([]);
    expect(w.steps).toEqual([]);
    expect(result.ends).toEqual([]);
    expect(w.pairs.get(NEXTCLOUD.id, DRIVE.id)).toEqual(before);
    // It had its turn all the same.
    expect(w.tried).toEqual([`${NEXTCLOUD.id}|${DRIVE.id}`]);
  });

  it('a closed source is no reason to skip: the copy out of it runs', async () => {
    const w = world({ targets: [DRIVE, BOX] });
    closing(w, new Map([[DRIVE.id, 'upload_limit']]));
    const member = counted(w, NEXTCLOUD, DRIVE, sid(1));
    const result = await w.section([job(DRIVE, BOX, [member])]);
    expect(w.copies).toHaveLength(1);
    expect(result.ends).toEqual(['ok']);
  });
});
