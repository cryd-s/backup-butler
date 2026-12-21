import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AreaKind, RunDetail, RunKind, RunResult, RunScope, RunStep, RunSummary, RunTrigger,
} from '../api-types.ts';
import { AREA_KINDS } from '../runs/scope-areas.ts';

/**
 * What the store knows of a run: everything of a summary but the name of its target or folder, which the routes add (the
 * store keeps no names).
 */
export type StoredRunSummary = Omit<RunSummary, 'scopeName'>;
export type StoredRunDetail = Omit<RunDetail, 'scopeName'>;

/** Last guard against a log that overflows; the run itself already limits per item. */
export const MAX_STEPS_PER_RUN = 2000;

const DAY_MS = 86_400_000;

interface RunRow {
  id: string;
  kind: RunKind;
  trigger: RunTrigger;
  scope: string;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
  result: RunResult | null;
  new_bytes: number;
  item_count: number;
  areas: string;
}

interface StepRow {
  at: string;
  item_name: string | null;
  level: RunStep['level'];
  code: RunStep['code'];
  data: string;
  detail: string | null;
}

const RUN_COLUMNS = 'id, kind, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas';

/**
 * Etappe 11 (T7.4), word for word: the result and the time of the start (else of the queueing) of every finished backup
 * run queued since `?`; read over the index runs_queued.
 */
export const BACKUP_RESULTS_SQL =
  "select result, coalesce(started_at, queued_at) as at from runs where kind = 'backup' and result is not null and queued_at >= ?";
const NEWEST_FIRST = 'order by queued_at desc, id desc';

function toSummary(row: RunRow): StoredRunSummary {
  // Damaged JSON throws here, on purpose.
  return {
    id: row.id,
    kind: row.kind,
    trigger: row.trigger,
    scope: JSON.parse(row.scope) as RunScope,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    result: row.result,
    newBytes: row.new_bytes,
    itemCount: row.item_count,
    areas: JSON.parse(row.areas) as AreaKind[],
  };
}

function toStep(row: StepRow): RunStep {
  return {
    at: row.at,
    itemName: row.item_name,
    level: row.level,
    code: row.code,
    data: JSON.parse(row.data) as RunStep['data'],
    detail: row.detail,
  };
}

export class RunStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly maxSteps: number;

  constructor(db: DatabaseSync, now: () => Date = () => new Date(), maxSteps: number = MAX_STEPS_PER_RUN) {
    this.db = db;
    this.now = now;
    this.maxSteps = maxSteps;
  }

  /** Records a run that waits for its turn; `begin` marks when it comes. */
  add(trigger: RunTrigger, scope: RunScope, kind: RunKind = 'backup'): string {
    const id = randomUUID();
    // Queue times strictly increase, so paging with `before` never skips a run
    // that shares its queue time with another.
    this.inTransaction(() => {
      let queuedAt = this.now().toISOString();
      const newest = this.db.prepare('select max(queued_at) as newest from runs').get() as { newest: string | null };
      if (newest.newest !== null && newest.newest >= queuedAt) {
        queuedAt = new Date(new Date(newest.newest).getTime() + 1).toISOString();
      }
      this.db
        .prepare('insert into runs (id, kind, trigger, scope, queued_at) values (?, ?, ?, ?, ?)')
        .run(id, kind, trigger, JSON.stringify(scope), queuedAt);
    });
    return id;
  }

  /** The run's turn has come: it begins now, with the entries it covers. */
  begin(runId: string, totals: { itemCount: number; areas: AreaKind[] }): void {
    this.openRun(runId);
    this.db
      .prepare('update runs set started_at = ?, item_count = ?, areas = ? where id = ?')
      .run(this.now().toISOString(), totals.itemCount, JSON.stringify(totals.areas), runId);
  }

  /** False when the run already holds the maximum number of steps. */
  addStep(runId: string, step: Omit<RunStep, 'at'>): boolean {
    this.openRun(runId);
    const count = this.db.prepare('select count(*) as n from run_steps where run_id = ?').get(runId) as { n: number };
    if (count.n >= this.maxSteps) return false;
    this.insertStep(runId, step, this.now().toISOString());
    return true;
  }

  finish(runId: string, result: RunResult, totals: { newBytes: number; itemCount: number; areas: AreaKind[] }): void {
    this.db
      .prepare('update runs set finished_at = ?, result = ?, new_bytes = ?, item_count = ?, areas = ? where id = ?')
      .run(this.now().toISOString(), result, totals.newBytes, totals.itemCount, JSON.stringify(totals.areas), runId);
  }

  /** Newest first by the time they were queued; `before` is the `queuedAt` of the last row shown. */
  list(limit: number, before?: string): StoredRunSummary[] {
    const rows = (before === undefined
      ? this.db.prepare(`select ${RUN_COLUMNS} from runs ${NEWEST_FIRST} limit ?`).all(limit)
      : this.db.prepare(`select ${RUN_COLUMNS} from runs where queued_at < ? ${NEWEST_FIRST} limit ?`).all(before, limit)) as unknown as RunRow[];
    return rows.map(toSummary);
  }

  get(id: string): StoredRunDetail | null {
    const row = this.db.prepare(`select ${RUN_COLUMNS} from runs where id = ?`).get(id) as RunRow | undefined;
    if (!row) return null;
    const steps = this.db
      .prepare('select at, item_name, level, code, data, detail from run_steps where run_id = ? order by id')
      .all(id) as unknown as StepRow[];
    return { ...toSummary(row), steps: steps.map(toStep) };
  }

  /**
   * The last `limit` finished runs (a result is set), newest first by the time they were queued: the order of `list`, over
   * the index runs_queued. For Home Assistant's status, which asks every minute.
   */
  recentFinished(limit: number): StoredRunSummary[] {
    const rows = this.db
      .prepare(`select ${RUN_COLUMNS} from runs where finished_at is not null ${NEWEST_FIRST} limit ?`)
      .all(limit) as unknown as RunRow[];
    return rows.map(toSummary);
  }

  /**
   * The finished backups (step code backup_done) of the given runs, by run id, in step order. Only the entry's name and
   * the step's data come out: never its `detail`. One query over the index run_steps_run; a run without any is not in it.
   */
  backupDoneOf(runIds: readonly string[]): Map<string, { entry: string | null; data: RunStep['data'] }[]> {
    const found = new Map<string, { entry: string | null; data: RunStep['data'] }[]>();
    if (runIds.length === 0) return found;
    const marks = runIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`select run_id, item_name, data from run_steps where code = 'backup_done' and run_id in (${marks}) order by id`)
      .all(...runIds) as unknown as { run_id: string; item_name: string | null; data: string }[];
    for (const row of rows) {
      const list = found.get(row.run_id) ?? [];
      list.push({ entry: row.item_name, data: JSON.parse(row.data) as RunStep['data'] });
      found.set(row.run_id, list);
    }
    return found;
  }

  /** itemName des ersten Schritts mit itemName; null ohne. Für den Titel eines Laufs, dessen Ordner die App nicht kennt. */
  firstItemName(runId: string): string | null {
    const row = this.db
      .prepare('select item_name from run_steps where run_id = ? and item_name is not null order by id limit 1')
      .get(runId) as { item_name: string } | undefined;
    return row?.item_name ?? null;
  }

  /** The run last queued with this trigger and scope, the same scope being the same JSON text; null when there is none. */
  newest(trigger: RunTrigger, scope: RunScope): StoredRunSummary | null {
    const row = this.db
      .prepare(`select ${RUN_COLUMNS} from runs where trigger = ? and scope = ? ${NEWEST_FIRST} limit 1`)
      .get(trigger, JSON.stringify(scope)) as RunRow | undefined;
    return row ? toSummary(row) : null;
  }

  /**
   * Etappe 9 (R6): der neueste Lauf (queued_at, id absteigend) mit trigger, scope.kind 'target', scope.targetId targetId,
   * dessen scopeAreas sich mit areas überschneidet; über json_extract(scope, '$.kind'), json_extract(scope, '$.targetId').
   * A scope that is no JSON is passed over (json_valid first: json_extract alone would throw on it); areas that are not
   * a list count as all three, as a missing one.
   */
  newestOfTarget(trigger: RunTrigger, targetId: string, areas: readonly AreaKind[]): StoredRunSummary | null {
    const rows = this.db
      .prepare(
        `select ${RUN_COLUMNS} from runs where trigger = ?
         and (case when json_valid(scope) then json_extract(scope, '$.kind') end) = 'target'
         and (case when json_valid(scope) then json_extract(scope, '$.targetId') end) = ? ${NEWEST_FIRST}`,
      )
      .iterate(trigger, targetId) as Iterable<unknown> as Iterable<RunRow>;
    for (const row of rows) {
      const run = toSummary(row);
      const own = (run.scope as { areas?: unknown }).areas;
      const kinds: readonly unknown[] = Array.isArray(own) ? own : AREA_KINDS;
      if (areas.some((kind) => kinds.includes(kind))) return run;
    }
    return null;
  }

  /** Der neueste Lauf der Art kind mit finished_at, mit seinen Schritten; null ohne. */
  newestFinished(kind: RunKind): StoredRunDetail | null {
    const row = this.db
      .prepare('select id from runs where kind = ? and finished_at is not null order by finished_at desc, queued_at desc, id desc limit 1')
      .get(kind) as { id: string } | undefined;
    return row ? this.get(row.id) : null;
  }

  /** Läufe der Art kind mit from <= finished_at < to, älteste zuerst. */
  finishedBetween(kind: RunKind, from: string, to: string): StoredRunSummary[] {
    const rows = this.db
      .prepare(
        `select ${RUN_COLUMNS} from runs where kind = ? and finished_at >= ? and finished_at < ?
         order by finished_at, queued_at, id`,
      )
      .all(kind, from, to) as unknown as RunRow[];
    return rows.map(toSummary);
  }

  /** Etappe 11: result and start (else queue) time of each finished backup run queued at or after `from` (an ISO time). */
  backupResultsSince(from: string): { result: RunResult; at: string }[] {
    const rows = this.db.prepare(BACKUP_RESULTS_SQL).all(from) as unknown as { result: RunResult; at: string }[];
    return rows.map((row) => ({ result: row.result, at: row.at }));
  }

  /**
   * Runs without a result were cut off by the last stop, waiting or working.
   * Each ends at its last step, else when it began, else when it was queued,
   * with what its backups stored; its step is written even past the limit.
   * Returns the runs it ended.
   */
  markInterrupted(): StoredRunSummary[] {
    const open = this.db
      .prepare('select id, started_at, queued_at from runs where result is null order by queued_at, id')
      .all() as unknown as { id: string; started_at: string | null; queued_at: string }[];
    if (open.length === 0) return [];
    this.inTransaction(() => {
      const lastStep = this.db.prepare('select at from run_steps where run_id = ? order by id desc limit 1');
      // Every backup_done step carries newBytes (runner.ts).
      const stored = this.db.prepare(
        `select coalesce(sum(json_extract(data, '$.newBytes')), 0) as bytes from run_steps
         where run_id = ? and code = 'backup_done'`,
      );
      const finish = this.db.prepare("update runs set finished_at = ?, result = 'interrupted', new_bytes = ? where id = ?");
      for (const run of open) {
        const last = lastStep.get(run.id) as { at: string } | undefined;
        const end = last?.at ?? run.started_at ?? run.queued_at;
        const { bytes } = stored.get(run.id) as { bytes: number };
        this.insertStep(run.id, { itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null }, end);
        finish.run(end, bytes, run.id);
      }
    });
    const read = this.db.prepare(`select ${RUN_COLUMNS} from runs where id = ?`);
    return open.map((run) => toSummary(read.get(run.id) as unknown as RunRow));
  }

  /**
   * Removes a run that never began and never ended, with its steps: a run `uploads` that found no pairs when its turn
   * came (S8), or that its making room queued for a run then cancelled (S10). A run with a history stays.
   */
  remove(runId: string): void {
    this.db.prepare('delete from runs where id = ? and started_at is null and finished_at is null').run(runId);
  }

  /** Removes finished runs queued more than `days` days ago, with their steps. */
  purgeOlderThan(days: number): number {
    const cutoff = new Date(this.now().getTime() - days * DAY_MS).toISOString();
    const result = this.db.prepare('delete from runs where result is not null and queued_at < ?').run(cutoff);
    return Number(result.changes);
  }

  /** Throws a plain Error for an unknown or a finished run. */
  private openRun(runId: string): void {
    const run = this.db.prepare('select finished_at from runs where id = ?').get(runId) as
      | { finished_at: string | null }
      | undefined;
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (run.finished_at !== null) throw new Error(`Run ${runId} is finished`);
  }

  private insertStep(runId: string, step: Omit<RunStep, 'at'>, at: string): void {
    this.db
      .prepare('insert into run_steps (run_id, at, item_name, level, code, data, detail) values (?, ?, ?, ?, ?, ?, ?)')
      .run(runId, at, step.itemName, step.level, step.code, JSON.stringify(step.data), step.detail);
  }

  private inTransaction(fn: () => void): void {
    if (this.db.isTransaction) {
      fn();
      return;
    }
    this.db.exec('begin');
    try {
      fn();
      this.db.exec('commit');
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
  }
}
