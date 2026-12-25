import type { PingFailureCode, PingTestResult, PingView, RunResult, RunScope } from '../api-types.ts';
import { NOTIFY_RUN_DEBOUNCE_MS, PING_RETRY_MS } from '../limits.ts';
import type { RunEvents } from '../runs/events.ts';
import type { NotifySecrets } from '../secrets/notify.ts';
import type { RunStore } from '../store/runs.ts';
import type { SettingsStore } from '../store/settings.ts';
import { internalErrorLine } from './outbox.ts';
import { pingAddressOf, sendPing, type PingKind, type PingResult } from './ping.ts';

// When a sign of life goes out (Etappe 21): after each backup run that speaks for the server, once. The state is one
// value of the settings (no new column: an older image must still open the database), the address a file of
// NotifySecrets. A call that does not get through is tried again every PING_RETRY_MS, also after a restart, because
// `seenAt` moves on only once a call has arrived. A run never waits for any of this.

/** The setting that holds the state, as JSON; without it nothing is set up. */
export const PING_SETTING = 'ping';

interface PingState {
  enabled: boolean;
  /** Runs that finished before this time are told (or older than the switching on). */
  seenAt: string;
  lastOkAt: string | null;
  failingSince: string | null;
  lastFailure: PingFailureCode | null;
}

type SetTimer = (callback: () => void, ms: number) => () => void;

export interface HeartbeatDeps {
  settings: Pick<SettingsStore, 'get' | 'set' | 'delete'>;
  secrets: Pick<NotifySecrets, 'get' | 'set' | 'remove'>;
  runs: Pick<RunStore, 'finishedBetween'>;
  events: Pick<RunEvents, 'on' | 'emit'>;
  log: (line: string) => void;
  send?: (address: string, kind: PingKind) => Promise<PingResult>;
  now?: () => Date;
  setTimer?: SetTimer;
}

const startTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/**
 * What a finished run says to the watching service; null: nothing. One entry backed up by hand and a continued first
 * upload say nothing, or they would hide that the run by schedule stays away; a cancelled or an interrupted run is
 * neither a success nor a failure.
 */
export function pingOf(run: { scope: RunScope; result: RunResult | null }): PingKind | null {
  if (run.scope.kind === 'item' || run.scope.kind === 'uploads') return null;
  if (run.result === 'ok' || run.result === 'warning') return 'ok';
  return run.result === 'error' ? 'fail' : null;
}

export class Heartbeat {
  private readonly deps: HeartbeatDeps;
  private readonly now: () => Date;
  private readonly send: (address: string, kind: PingKind) => Promise<PingResult>;
  private stopTimer: (() => void) | null = null;
  private signOff: (() => void) | null = null;
  private stopped = true;
  private chain: Promise<void> = Promise.resolve();

  constructor(deps: HeartbeatDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.send = deps.send ?? sendPing;
  }

  start(): void {
    this.stopped = false;
    this.signOff = this.deps.events.on((event) => {
      if (event.type === 'changed' && event.what === 'runs') this.lookIn(NOTIFY_RUN_DEBOUNCE_MS);
    });
    // A run that ended just before the app stopped is told now.
    this.lookIn(NOTIFY_RUN_DEBOUNCE_MS);
  }

  stop(): void {
    this.stopped = true;
    this.signOff?.();
    this.signOff = null;
    this.stopTimer?.();
    this.stopTimer = null;
  }

  /** Resolves once the work under way has ended. */
  idle(): Promise<void> {
    return this.chain;
  }

  view(): PingView {
    const state = this.state();
    const address = this.address();
    return {
      set: state !== null && address !== null, enabled: state?.enabled ?? false, host: address === null ? null : new URL(address).host,
      lastOkAt: state?.lastOkAt ?? null, failingSince: state?.failingSince ?? null, lastFailure: state?.lastFailure ?? null,
    };
  }

  /** Stores the (already checked) address and switches the sign of life on; runs of before are not told. */
  save(address: string): void {
    this.deps.secrets.set('ping-url', address);
    this.store({ enabled: true, seenAt: this.now().toISOString(), lastOkAt: null, failingSince: null, lastFailure: null });
    this.changed();
  }

  /** False when nothing is set up. */
  setEnabled(enabled: boolean): boolean {
    const state = this.state();
    if (state === null) return false;
    if (state.enabled !== enabled) {
      this.store({ ...state, enabled, seenAt: this.now().toISOString(), failingSince: null, lastFailure: null });
      this.changed();
    }
    return true;
  }

  /** False when nothing was set up. */
  remove(): boolean {
    const was = this.state() !== null;
    this.deps.secrets.remove('ping-url');
    this.deps.settings.delete(PING_SETTING);
    if (was) this.changed();
    return was;
  }

  /** One call „ran" to the given address, or to the stored one; null when there is none. Writes nothing. */
  async test(address?: string): Promise<PingTestResult | null> {
    const to = address ?? this.address();
    return to === null ? null : await this.send(to, 'ok');
  }

  /** One look at the finished runs; never rejects. */
  look(): Promise<void> {
    this.chain = this.chain.then(() => this.lookNow()).catch((error: unknown) => { this.deps.log(internalErrorLine(error)); });
    return this.chain;
  }

  private lookIn(ms: number): void {
    if (this.stopped) return;
    this.stopTimer?.();
    this.stopTimer = (this.deps.setTimer ?? startTimer)(() => {
      this.stopTimer = null;
      void this.look();
    }, ms);
  }

  private async lookNow(): Promise<void> {
    const state = this.state();
    const address = this.address();
    if (state === null || !state.enabled || address === null) return;
    const now = this.now();
    const ended = this.deps.runs.finishedBetween('backup', state.seenAt, new Date(now.getTime() + 1).toISOString());
    const told = ended.map((run) => ({ kind: pingOf(run), at: run.finishedAt })).filter((run) => run.kind !== null && run.at !== null);
    if (told.length === 0) return;
    // Several runs in one look (two destinations one after the other): one that failed counts.
    const kind: PingKind = told.some((run) => run.kind === 'fail') ? 'fail' : 'ok';
    const result = await this.send(address, kind);
    // Changed or removed while the call was under way: what it said belongs to an address that is gone.
    const after = this.state();
    if (after === null || !after.enabled || after.seenAt !== state.seenAt || this.address() !== address) return;
    const at = this.now().toISOString();
    if (result.ok) {
      const newest = Math.max(...told.map((run) => Date.parse(run.at!)));
      this.store({ ...after, seenAt: new Date(newest + 1).toISOString(), lastOkAt: at, failingSince: null, lastFailure: null });
    } else {
      this.store({ ...after, failingSince: after.failingSince ?? at, lastFailure: result.code });
      if (this.stopTimer === null) this.lookIn(PING_RETRY_MS);
    }
    this.changed();
  }

  private address(): string | null {
    try {
      const stored = this.deps.secrets.get('ping-url');
      return stored === null ? null : pingAddressOf(stored);
    } catch (error) {
      this.deps.log(internalErrorLine(error));
      return null;
    }
  }

  private state(): PingState | null {
    const text = this.deps.settings.get(PING_SETTING);
    if (text === null) return null;
    try {
      const value = JSON.parse(text) as Partial<PingState> | null;
      if (value === null || typeof value.enabled !== 'boolean' || !Number.isFinite(Date.parse(value.seenAt ?? ''))) return null;
      return {
        enabled: value.enabled, seenAt: value.seenAt!, lastOkAt: value.lastOkAt ?? null, failingSince: value.failingSince ?? null,
        lastFailure: value.lastFailure ?? null,
      };
    } catch {
      return null;
    }
  }

  private store(state: PingState): void {
    this.deps.settings.set(PING_SETTING, JSON.stringify(state));
  }

  private changed(): void {
    this.deps.events.emit({ type: 'changed', what: 'notify' });
  }
}
