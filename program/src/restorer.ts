import { randomUUID } from 'node:crypto';
import type { AreaKind, RunDetail, RunResult } from '../../server/src/api-types.ts';
import { limitSignal, TimeLimitError, type Limits } from '../../server/src/limits.ts';
import { isHostKeyMismatch } from '../../server/src/rclone/client.ts';
import { ResticError } from '../../server/src/restic/client.ts';
import type { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import type { Lease, ReadGate } from '../../server/src/restore/gate.ts';
import { restoreJob, type RestoreJobDeps, type RestoreRequest } from '../../server/src/restore/restore-job.ts';
import { isInternetKind, isPathKind } from '../../server/src/targets/kinds.ts';
import { narrowForPc, pcFolderName } from './case-names.ts';
import { RUNS_KEPT, STEPS_PER_RUN_MAX } from './caps.ts';
import type { ProgramEvents } from './events.ts';
import { OpenError, type OpenedTarget } from './open-target.ts';
import { pcPlaces } from './pc-place.ts';
import { textsFor, type Texts } from './texts.ts';

// Zurückholen im Programm: restoreJob (shared with the app) into a new folder on the PC, one at a time, its runs kept in
// memory only. A target over the internet has one place to read; a restore holds it for its whole run (F14), so that
// reads and restores take turns. Nothing restic or rclone printed for a target that is no path reaches a step.

export interface ProgramRestorerDeps {
  restic: ReadOnlyRestic;
  gate: ReadGate;
  events: ProgramEvents;
  limits: Limits;
  /** The text window. */
  log(line: string): void;
  platform: NodeJS.Platform;
  now?: () => Date;
  /** The sentences of the program's language (main.ts reads it once); German without it. */
  texts?: Texts;
}

/**
 * `area` (Etappe 8): what the entry is, a folder (the default), a container or a VM; the run names it in `areas`, so the
 * page tells what to do with the files of a container or a VM afterwards.
 */
export type ProgramRestoreRequest = RestoreRequest & { to: { kind: 'folder'; parent: string }; area?: AreaKind };

interface Running {
  runId: string;
  controller: AbortController;
  /** Settles once the run has ended and is recorded; never rejects. */
  done: Promise<void>;
}

function errorName(err: unknown, texts: Texts): string {
  return err instanceof Error ? err.name : texts.notAnError(typeof err);
}

/**
 * The check of the job (in a run, under limits.of('runCheck', kind)): the target that was opened answers, another one
 * (F20), a host key that changed, the limit, or not reachable. restic's words stay here.
 */
function checkOf(restic: Pick<ReadOnlyRestic, 'repositoryId'>, target: OpenedTarget, limits: Limits): RestoreJobDeps['check'] {
  return async (signal) => {
    const limitMs = limits.of('runCheck', target.kind);
    const limit = limitSignal(limitMs, signal);
    try {
      const found = await restic.repositoryId(target.access, limit);
      return found === target.repoId ? { reachable: true } : { reachable: false, problem: 'other_target' };
    } catch (err) {
      if (err instanceof ResticError && isHostKeyMismatch(err.detail)) return { reachable: false, problem: 'host_key_changed' };
      // The limit gave `limit` its reason only when it struck first; a cancel of the run is no limit.
      if (limit.aborted && limit.reason instanceof TimeLimitError && !signal.aborted) return { reachable: false, timedOutAfterMs: limitMs };
      return { reachable: false };
    }
  };
}

export class ProgramRestorer {
  readonly #deps: ProgramRestorerDeps;
  readonly #texts: Texts;
  readonly #now: () => Date;
  /** The runs by id, oldest first; at most RUNS_KEPT. */
  readonly #runs = new Map<string, RunDetail>();
  #running: Running | null = null;
  /** The run started last (running or ended), named once it has its place at the gate; null before any (ProgramState.lastRun). */
  #last: string | null = null;
  /** The program ends: nothing starts any more, and an abort is a stop (interrupted). */
  #stopping = false;

  constructor(deps: ProgramRestorerDeps) {
    this.#deps = deps;
    this.#texts = deps.texts ?? textsFor('de');
    this.#now = deps.now ?? (() => new Date());
  }

  /**
   * Ein Zurückholen zur Zeit: läuft schon eins → OpenError('program_busy'). Bei storagebox/sftp nimmt es vorher den Platz am Tor des Ziels
   * (gate.enter, wartet höchstens READ_GATE_WAIT_MS; sonst TargetBusyError → 409 target_busy) und hält ihn bis zum Ende des Laufs (F14).
   * Gibt die runId (randomUUID). The run is recorded before it waits at the gate, as the app shows a run that waits
   * for its turn (startedAt null, no result); it counts as running then (no second restore, no quitting). A refusal
   * at the gate takes the run away again: the request answers the refusal, and no id names a run that is not there. A
   * cancel (or the program's end) while it waits ends the run as cancelled (interrupted), and its id is answered.
   */
  async start(target: OpenedTarget, request: ProgramRestoreRequest): Promise<string> {
    if (this.#running !== null || this.#stopping) throw new OpenError('program_busy');
    const runId = randomUUID();
    const controller = new AbortController();
    let ended!: () => void;
    const running: Running = { runId, controller, done: new Promise<void>((resolve) => { ended = resolve; }) };
    this.#running = running;
    const at = this.#now().toISOString();
    const run: RunDetail = {
      id: runId, kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: request.itemId },
      queuedAt: at, startedAt: null, finishedAt: null, result: null, newBytes: 0, itemCount: 1, areas: [request.area ?? 'folders'],
      scopeName: request.itemName, steps: [],
    };
    this.#keep(run);
    this.#emit({ type: 'changed', what: 'runs' });
    let lease: Lease | null = null;
    try {
      if (isInternetKind(target.kind)) lease = await this.#deps.gate.enter(target.id, controller.signal);
      // The run started last only once it has its place: one the gate refuses goes again, and a page that read its id
      // meanwhile would follow a run that is gone.
      this.#last = runId;
      run.startedAt = this.#now().toISOString();
      this.#launch(target, request, running, run, lease, ended);
    } catch (err) {
      lease?.leave();
      if (controller.signal.aborted) {
        // M5: cancelled (or the program ends) while the run waited for its place. Nothing was read, made or written; the
        // run ends as such a run ends in the job (abortedNow, without a folder), and the request answers its id as a
        // started run: the page shows the sentence for a run that restored nothing.
        const end = this.#stopping ? 'interrupted' : 'cancelled';
        const finished = this.#now().toISOString();
        run.steps.push({ at: finished, itemName: request.itemName, level: 'warning', code: end, data: {}, detail: null });
        run.result = end;
        run.finishedAt = finished;
        // Kept: a page that reloads shows how it ended.
        this.#last = runId;
        this.#running = null;
        this.#emit({ type: 'changed', what: 'runs' });
        ended();
        return runId;
      }
      this.#runs.delete(runId);
      this.#running = null;
      this.#emit({ type: 'changed', what: 'runs' });
      ended();
      throw err;
    }
    return runId;
  }

  get(runId: string): RunDetail | null {
    return this.#runs.get(runId) ?? null;
  }

  /** Aborts the run that runs (it ends as cancelled); false when `runId` is not the one that runs. */
  cancel(runId: string): boolean {
    const running = this.#running;
    if (running === null || running.runId !== runId || running.controller.signal.aborted) return false;
    running.controller.abort();
    return true;
  }

  running(): string | null {
    return this.#running?.runId ?? null;
  }

  /** The run started last, running or ended; a run that waits at the gate is none yet, one it refuses never; null before any. */
  last(): string | null {
    return this.#last;
  }

  /** Bricht mit Stopp ab (Ergebnis interrupted) und wartet auf das Ende. */
  async stop(): Promise<void> {
    this.#stopping = true;
    const running = this.#running;
    if (running === null) return;
    running.controller.abort();
    await running.done;
  }

  /** The job behind the run in memory; the lease (a target over the internet) leaves when the job has ended. */
  #launch(
    target: OpenedTarget, request: ProgramRestoreRequest, running: Running, run: RunDetail, lease: Lease | null, ended: () => void,
  ): void {
    const { platform, restic, limits } = this.#deps;
    const jobDeps: RestoreJobDeps = {
      target: { id: target.id, name: target.name, kind: target.kind },
      access: () => target.access,
      check: checkOf(restic, target, limits),
      restic,
      places: pcPlaces({ localFolder: target.localFolder, refuse: false }),
      limits,
      narrow: narrowForPc(restic, target.access, request.stateId, request.treeRoot, platform),
      copyOwner: false,
      record: {
        step: (level, code, data, detail) => {
          if (run.steps.length >= STEPS_PER_RUN_MAX) return;
          // A target that is no path: its words could quote an address (the job already keeps restic's out).
          run.steps.push({
            at: this.#now().toISOString(), itemName: request.itemName, level, code, data, detail: isPathKind(target.kind) ? detail : null,
          });
        },
        // The LiveRun names neither a folder nor a target of its own: it must not look like a backup of a pair.
        progress: (p) => this.#emit({
          type: 'run',
          run: {
            id: running.runId, itemName: null, itemIndex: 1, itemCount: 1, percent: p.percent, waiting: 0,
            restore: { itemName: request.itemName, targetName: target.name, doneBytes: p.doneBytes, totalBytes: p.totalBytes },
          },
        }),
        log: (line) => this.#log(line),
      },
      stopped: () => this.#stopping,
      now: this.#now,
      // The name of a new folder, „(Stand …)“ or “(version …)”, in the language the program speaks.
      language: () => this.#texts.lang,
    };
    const job: ProgramRestoreRequest = { ...request, folderName: pcFolderName(request.itemName, platform) };

    void (async () => {
      let result: RunResult = 'error';
      try {
        result = await restoreJob(jobDeps, job, running.controller.signal);
      } catch (err) {
        // restoreJob never rejects; should it, the run still ends as recorded.
        this.#log(this.#texts.restoreEndedUnexpectedly(errorName(err, this.#texts)));
      } finally {
        lease?.leave();
        run.result = result;
        run.finishedAt = this.#now().toISOString();
        if (this.#running === running) this.#running = null;
        this.#emit({ type: 'run', run: null });
        this.#emit({ type: 'changed', what: 'runs' });
        ended();
      }
    })();
  }

  /** Adds the run; beyond RUNS_KEPT the oldest go. */
  #keep(run: RunDetail): void {
    this.#runs.set(run.id, run);
    for (const id of this.#runs.keys()) {
      if (this.#runs.size <= RUNS_KEPT) break;
      this.#runs.delete(id);
    }
  }

  /** Never throws. */
  #emit(event: Parameters<ProgramEvents['emit']>[0]): void {
    try {
      this.#deps.events.emit(event);
    } catch {
      // The page asks again (GET /api/runs/:id).
    }
  }

  /** One line; never throws. */
  #log(line: string): void {
    try {
      this.#deps.log(line);
    } catch {
      // Nothing is left to tell.
    }
  }
}
