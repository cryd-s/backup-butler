import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ProgramOpenResponse, ProgramState } from '../../server/src/api-types.ts';
import { LIMITS, READ_GATE_ABORT_WAIT_MS, READ_GATE_DRAIN_MS, READ_GATE_WAIT_MS, READS_PER_TARGET } from '../../server/src/limits.ts';
import type { RcloneClient } from '../../server/src/rclone/client.ts';
import { scanHostKeys } from '../../server/src/rclone/keyscan.ts';
import { readOnlyRcloneOptions, type ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { ReadGate } from '../../server/src/restore/gate.ts';
import { STATES_LIST_MS } from '../../server/src/restore/caps.ts';
import { StateReader } from '../../server/src/restore/reader.ts';
import { META_PREFIX, VM_META_PREFIX } from '../../server/src/restore/state-roots.ts';
import type { ProgramEvents } from './events.ts';
import type { Texts } from './texts.ts';
import { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { ProgramSignIns } from './onedrive-signin.ts';
import { OpenError, openTarget, type OpenDeps, type OpenedTarget } from './open-target.ts';
import { programReachable } from './reading.ts';
import { ProgramRestorer } from './restorer.ts';
import type { SessionDir } from './session-dir.ts';
import { MemoryStateIndex } from './state-memory.ts';

// The state of the program: one open target at a time, its secrets in the session folder only while it is open.
// restic only through the read-only facade, rclone serving a target only append-only (readOnlyRcloneOptions). The
// sign-ins at Microsoft (onedrive-signin.ts) end with the program: quit tells their rclone to end, stop waits for it. The
// sign-ins at Google (gdrive-signin.ts) as well: quit ends their waiting (no question to Google after it) and their folders
// go, stop waits for it.

export interface ProgramCoreDeps {
  restic: ReadOnlyRestic;
  rclone: RcloneClient;
  session: SessionDir;
  cacheDir: string;
  version: string;
  log(line: string): void;
  events: ProgramEvents;
  /** The ssh-keyscan to start (places.ts, sshKeyscanOf); 'ssh-keyscan' without it. */
  sshKeyscan?: string;
  /** The times of the gate of each opened target (F32): READ_GATE_* unless a test gives smaller ones. */
  gate?: { drainMs: number; waitMs: number; abortWaitMs: number };
  /** process.platform unless a test says otherwise; only the checks for Windows read it. */
  platform?: NodeJS.Platform;
  /** The rclone that `rclone authorize` starts (places.ts, binaries); 'rclone' without it. */
  rcloneBinary?: string;
  /** The sign-ins at Microsoft; a test gives its own. Without it, one with the program's rclone. */
  signIns?: ProgramSignIns;
  /** The sign-ins at Google; a test gives its own. Without it, one with Google's own addresses. */
  googleSignIns?: ProgramGoogleSignIns;
  /** The sentences of the program's language (main.ts reads it once); German without it. */
  texts?: Texts;
  /**
   * Where the app kept the description of a container and the folder of a VM in memory while it backed them up, with the
   * closing separator (Etappe 8): META_PREFIX and VM_META_PREFIX of restore/state-roots.ts unless a test made its own states.
   */
  metaPrefixes?: { container: string; vm: string };
  /** The free space at a folder of this PC, before a disk file of a VM (Etappe 8, Design 5.5); fsp.statfs unless a test gives its own. */
  statfs?: (dir: string) => Promise<{ bavail: number; bsize: number }>;
  /** Date.now unless a test moves the time (the checks of the destination, the kept lists, the file lists of the states). */
  now?: () => number;
}

/** What belongs to the opened target: its reader, its gate and its restores. */
export interface ProgramReading {
  target: OpenedTarget;
  reader: StateReader<OpenedTarget>;
  gate: ReadGate;
  restorer: ProgramRestorer;
  /** The next read checks the target again, whatever check succeeded before (M8). */
  forgetReachable(): void;
}

export class ProgramCore {
  readonly events: ProgramEvents;
  readonly platform: NodeJS.Platform;
  readonly signIns: ProgramSignIns;
  readonly googleSignIns: ProgramGoogleSignIns;
  /** Where the states of a container and a VM hold their folders in memory (ProgramCoreDeps.metaPrefixes). */
  readonly metaPrefixes: { container: string; vm: string };
  readonly statfs: (dir: string) => Promise<{ bavail: number; bsize: number }>;
  readonly #deps: ProgramCoreDeps;
  readonly #open: OpenDeps;
  #reading: ProgramReading | null = null;

  constructor(deps: ProgramCoreDeps) {
    this.#deps = deps;
    this.events = deps.events;
    this.platform = deps.platform ?? process.platform;
    this.metaPrefixes = deps.metaPrefixes ?? { container: META_PREFIX, vm: VM_META_PREFIX };
    this.statfs = deps.statfs ?? ((dir) => fsp.statfs(dir));
    const keyscan = deps.sshKeyscan ?? 'ssh-keyscan';
    this.signIns = deps.signIns ?? new ProgramSignIns({
      binary: deps.rcloneBinary ?? 'rclone', cacheDir: path.join(deps.cacheDir, 'rclone'), session: deps.session, rclone: deps.rclone,
      log: deps.log, texts: deps.texts,
    });
    this.googleSignIns = deps.googleSignIns ?? new ProgramGoogleSignIns({ session: deps.session, log: deps.log, texts: deps.texts });
    this.#open = {
      restic: deps.restic,
      rclone: deps.rclone,
      scanHostKeys: (host, port, signal) => scanHostKeys(keyscan, host, port, signal),
      session: deps.session,
      rcloneOptions: readOnlyRcloneOptions(),
      cacheDir: deps.cacheDir,
      signIns: this.signIns,
      googleSignIns: this.googleSignIns,
    };
  }

  state(): ProgramState {
    const opened = this.#reading?.target ?? null;
    return {
      version: this.#deps.version,
      open: opened === null ? null : { targetId: opened.id, name: opened.name, kind: opened.kind },
      restoring: this.#restoring(),
      lastRun: this.#reading?.restorer.last() ?? null,
    };
  }

  /**
   * Replaces an open target (its files go) once the new one is open; one that does not open leaves the open one as
   * it is. While a restore runs: OpenError('program_busy').
   */
  async open(input: unknown, signal?: AbortSignal): Promise<ProgramOpenResponse> {
    if (this.#restoring() !== null) throw new OpenError('program_busy');
    const opened = await openTarget(input, this.#open, signal);
    // A restore may have started while this one opened: then the new target goes, the open one stays.
    if (this.#restoring() !== null) {
      this.#drop(opened);
      throw new OpenError('program_busy');
    }
    const ended = this.#reading;
    this.#reading = this.#readingOf(opened);
    if (ended !== null) {
      this.#endReading(ended);
      this.#drop(ended.target);
    }
    return { targetId: opened.id, name: opened.name, kind: opened.kind, firstHostKeys: opened.firstHostKeys };
  }

  opened(): OpenedTarget | null {
    return this.#reading?.target ?? null;
  }

  /** The reader, the gate and the restores of the opened target; null while none is open. */
  reading(): ProgramReading | null {
    return this.#reading;
  }

  /**
   * While a restore runs: false. Else the rclone of a sign-in at Microsoft is told to end and the waiting of a sign-in at
   * Google ends (stop waits for both), the files of the session go, and true.
   */
  quit(): boolean {
    if (this.#restoring() !== null) return false;
    // Never rejects; the end of the program (main.ts) waits for it through stop.
    void this.signIns.stop();
    void this.googleSignIns.stop();
    if (this.#reading !== null) this.#endReading(this.#reading);
    this.#reading = null;
    this.#deps.session.removeSync();
    return true;
  }

  /**
   * The program ends: a restore that runs is stopped (interrupted), the rclone of a sign-in at Microsoft ends, the
   * waiting of a sign-in at Google ends, and nothing starts any more. Resolves true once no restore runs any more and
   * the sign-ins have ended; with `waitMs` at the latest after that long, then false when the restore still runs (a
   * sign-in's rclone is ended by force within 2 × KILL_AFTER_MS by authorize.ts).
   */
  async stop(waitMs?: number): Promise<boolean> {
    const signedOut = Promise.all([this.signIns.stop(), this.googleSignIns.stop()]);
    const restorer = this.#reading?.restorer;
    let restoreEnded = restorer === undefined;
    const restoreStopped = restorer === undefined ? Promise.resolve() : restorer.stop().then(() => {
      restoreEnded = true;
    });
    // After restorer.stop(): its first step (the restore is told to stop, so that its end counts as interrupted) has run
    // by now, and the gate then cuts only the reads that are left, not a restore that stop() waits for.
    if (this.#reading !== null) this.#endReading(this.#reading);
    const stopped = Promise.all([signedOut, restoreStopped]).then(() => true);
    if (waitMs === undefined) return stopped;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(restoreEnded), waitMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([stopped, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The reading ends with its destination: its gate closes, so that a walk in the background (`ls --recursive`, up to
   * 15 minutes) ends at once instead of going on with secrets that are gone. Not awaited: the drain of the gate must
   * never hold up quit or stop.
   */
  #endReading(reading: ProgramReading): void {
    void reading.gate.close(reading.target.id);
  }

  #restoring(): string | null {
    return this.#reading?.restorer.running() ?? null;
  }

  #readingOf(target: OpenedTarget): ProgramReading {
    const { restic, events, log } = this.#deps;
    const times = this.#deps.gate ?? { drainMs: READ_GATE_DRAIN_MS, waitMs: READ_GATE_WAIT_MS, abortWaitMs: READ_GATE_ABORT_WAIT_MS };
    const gate = new ReadGate({ ...times, readsPerTarget: () => READS_PER_TARGET[target.kind], log });
    const now = this.#deps.now ?? Date.now;
    // The target was opened just now (open() calls this right after openTarget): that read is the first success.
    const reachable = programReachable(restic, target, LIMITS, now, now());
    // No `log` for the reader: its line is German and fixed, the program speaks the language of the system.
    const reader = new StateReader<OpenedTarget>({
      restic,
      gate,
      access: (opened) => opened.access,
      reachable,
      // A read that failed asks the destination itself, whatever a check still trusted for ten minutes.
      recheck: (opened, signal) => {
        reachable.forget();
        return reachable(opened, signal);
      },
      now,
      listsTtlMs: STATES_LIST_MS,
      index: new MemoryStateIndex({ now }),
    });
    const restorer = new ProgramRestorer({ restic, gate, events, limits: LIMITS, log, platform: this.platform, texts: this.#deps.texts });
    return { target, reader, gate, restorer, forgetReachable: () => reachable.forget() };
  }

  #drop(target: OpenedTarget): void {
    try {
      this.#deps.session.dropTarget(target.id);
    } catch {
      // What is left goes when the program ends.
    }
  }
}
