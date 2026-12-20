import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EmailSettings, HaServicesResult, HaSettings, RunKind, RunResult, RunScope, RunStep, StatusReason, TelegramChatsResult,
} from '../api-types.ts';
import { RunEvents } from '../runs/events.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { NotifyStore } from '../store/notify.ts';
import { PairStore } from '../store/pairs.ts';
import { RunStore } from '../store/runs.ts';
import { SettingsStore } from '../store/settings.ts';
import { StoppedUnitStore } from '../store/stopped-units.ts';
import { TargetStore } from '../store/targets.ts';
import type { EntryFacts } from '../status/facts.ts';
import { statusOf } from '../status/reasons.ts';
import { keyOf, REASONS, type StatusView } from '../status/view.ts';
import type { Channels, SendResult } from './channel.ts';
import type { Compose, StateInput } from './compose.ts';
import { FROM_RUNS, Notifier, quietOf } from './notifier.ts';
import { Outbox } from './outbox.ts';
import { notifyTexts } from './texts.ts';

const EMAIL: EmailSettings = {
  provider: 'other', host: '127.0.0.1', port: 2525, security: 'starttls', user: 'backup-benutzer',
  from: 'backup@example.org', to: 'owner@example.org',
};
const HA: HaSettings = { address: 'http://127.0.0.1:8123', service: 'mobile_app_testhandy', serviceLabel: 'Handy-App: testhandy' };
const SECOND = 1000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
// Thursday, 10 December 2026, 02:00 local time: no weekly overview is due.
const T0 = new Date(2026, 11, 10, 2, 0);

type Code = StatusReason['code'];
function reason<C extends Code>(code: C, fields: Omit<Extract<StatusReason, { code: C }>, 'key' | 'level' | 'notify' | 'code'>): StatusReason {
  const parts = fields as { itemId?: string; targetId?: string; channel?: string };
  return {
    code, ...fields, key: keyOf(code, { itemId: parts.itemId, targetId: parts.targetId, channel: parts.channel }),
    level: REASONS[code].level, notify: REASONS[code].notify,
  } as StatusReason;
}

/** What one message told, as the stand-in composer writes it into the body. */
interface Told { channel: string; fresh: string[]; events: string[]; done: string[]; runs: string[] }

class Harness {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-'));
  readonly db: DatabaseSync = openDatabase(path.join(this.dir, 'config'));
  clock = T0;
  readonly now = () => this.clock;
  readonly store = new NotifyStore(this.db, this.now);
  readonly runs = new RunStore(this.db, this.now);
  readonly items = new ItemStore(this.db, this.now);
  readonly targets = new TargetStore(this.db, this.now);
  readonly pairs = new PairStore(this.db);
  readonly settings = new SettingsStore(this.db);
  readonly events = new RunEvents();
  readonly secrets = new NotifySecrets(path.join(this.dir, 'config'));
  view: StatusView = { health: 'ok', reasons: [], pending: { folders: 0, containers: 0, vms: 0 }, idleNote: null };
  /** While set, the state is judged by reasons.ts from the stores (judged) instead of `view`. */
  judge: ((now: Date) => StatusView) | null = null;
  statusCalls = 0;
  /** While set, every reading of the state waits for it. */
  hold: Promise<void> | null = null;
  /** Every reading of the state throws. */
  statusFails = false;
  quiet = true;
  kicks = 0;
  readonly lines: string[] = [];
  readonly emitted: string[] = [];
  readonly ticker: (() => void)[] = [];
  timers: { callback: () => void; due: number; live: boolean }[] = [];
  notifier: Notifier;

  constructor(options: { compose?: 'real'; outbox?: { kick(): void } } = {}) {
    this.events.on((event) => { if (event.type === 'changed') this.emitted.push(event.what); });
    this.notifier = this.make(options);
  }

  make(options: { compose?: 'real'; outbox?: { kick(): void }; quiet?: () => boolean; appStartedAt?: Date } = {}): Notifier {
    const stub: Compose = {
      state: (input: StateInput) => ({ subject: 'Betreff', body: JSON.stringify(summary(input)), shortBody: 'Kurz' }),
      weekly: () => ({ subject: 'Woche', body: '{}', shortBody: '' }),
      test: () => ({ subject: 'Test', body: '{}', shortBody: '' }),
    };
    return new Notifier({
      status: {
        get: async (now: Date) => {
          this.statusCalls += 1;
          const hold = this.hold;
          if (hold !== null) await hold;
          if (this.statusFails) throw new Error('Pfad /mnt/user/geheim');
          return this.judge === null ? this.view : this.judge(now);
        },
      },
      store: this.store, outbox: options.outbox ?? { kick: () => { this.kicks += 1; } }, runs: this.runs, items: this.items,
      targets: this.targets, pairs: this.pairs, settings: this.settings, events: this.events, quiet: options.quiet ?? (() => this.quiet),
      serverName: 'tower', log: (line) => this.lines.push(line), now: this.now,
      setTimer: (callback, ms) => {
        const timer = { callback, due: this.clock.getTime() + ms, live: true };
        this.timers.push(timer);
        return () => { timer.live = false; };
      },
      setTicker: (callback) => { this.ticker.push(callback); return () => { this.ticker.splice(this.ticker.indexOf(callback), 1); }; },
      ...(options.compose === 'real' ? {} : { compose: stub }),
      ...(options.appStartedAt === undefined ? {} : { appStartedAt: options.appStartedAt }),
    });
  }

  /** Moves the clock on in steps of 30 seconds, firing due timers and the ticker, and waits for the notifier each time. */
  async advance(ms: number): Promise<void> {
    const end = this.clock.getTime() + ms;
    while (this.clock.getTime() < end) {
      this.clock = new Date(Math.min(end, this.clock.getTime() + 30 * SECOND));
      await this.fire();
      for (const tick of [...this.ticker]) tick();
      await this.settle();
    }
  }

  /** Fires the timers that are due now. */
  async fire(): Promise<void> {
    for (const timer of this.timers.filter((one) => one.live && one.due <= this.clock.getTime())) {
      timer.live = false;
      timer.callback();
      await this.settle();
    }
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await this.notifier.idle();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** The messages in the outbox, as the stand-in composer wrote them; the outbox is emptied. */
  take(): Told[] {
    const rows = this.store.outbox();
    this.db.prepare('delete from notify_outbox').run();
    return rows.map((row) => ({ channel: row.channel, ...JSON.parse(row.body) as Omit<Told, 'channel'> }));
  }

  /** A finished run, as the queue leaves it, and the event the queue sends. */
  finishRun(kind: RunKind, result: RunResult, options: { scope?: RunScope; steps?: Omit<RunStep, 'at'>[]; trigger?: 'schedule' | 'manual' } = {}): string {
    const id = this.runs.add(options.trigger ?? 'schedule', options.scope ?? { kind: 'all' }, kind);
    this.runs.begin(id, { itemCount: 2, areas: ['folders'] });
    for (const step of options.steps ?? []) this.runs.addStep(id, step);
    this.runs.finish(id, result, { newBytes: 5, itemCount: 2, areas: ['folders'] });
    this.events.emit({ type: 'changed', what: 'runs' });
    return id;
  }

  close(): void {
    this.notifier.stop();
    this.db.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/**
 * The state as reasons.ts judges it from the stores of the harness (Etappe 7): every folder switched on as stored, with a
 * pair in order to each target it ticks, and the rows of target_checks.
 */
function judged(h: Harness, now: Date): StatusView {
  const targets = h.targets.list();
  const entries: EntryFacts[] = h.items.list().map((item) => ({
    item,
    parts: {
      source: { lastSizeBytes: 100, holdBytes: null }, formerTargets: [], lastDurationSeconds: null, stored: true, lastSuccessAt: null,
      stalledDays: new Map(), missedDays: new Map(), neverDays: new Map(),
      pairs: targets.filter((target) => item.targetIds.includes(target.id)).map((target) => ({
        targetId: target.id, targetName: target.name, kind: target.kind, state: 'ok' as const, lastSuccessAt: now.toISOString(),
        nextDueAt: null, overdueDays: null, upload: null, copiedFrom: null,
      })),
    },
    enabled: item.enabled, folder: { kind: 'present', subfolders: [] }, container: null, vm: null, copies: new Set<string>(),
  }));
  const checks = new Map(targets.flatMap((target) => {
    const row = h.targets.check(target.id);
    return row === null ? [] : [[target.id, row] as const];
  }));
  return statusOf({ entries, targets, dockerAccess: null, vmAccess: null, newestBackup: null, channels: null, seen: null, checks }, now);
}

function summary(input: StateInput): Omit<Told, 'channel'> {
  return {
    fresh: input.fresh.map((r) => r.key), events: input.events.map((e) => e.kind), done: input.done.map((r) => r.key),
    runs: input.runs.map((r) => r.result),
  };
}

describe('Notifier', () => {
  let h: Harness;
  let fotos: string;
  let nas: string;
  let failed: StatusReason;

  beforeEach(() => {
    h = new Harness();
    nas = h.targets.add({ name: 'NAS', kind: 'local', location: path.join(h.dir, 'mnt', 'geheime-platte'), repoId: 'r1' }).id;
    fotos = h.items.addFolder(path.join(h.dir, 'Fotos'), [], [nas]).id;
    failed = reason('failed', { itemId: fotos, item: 'Fotos', targetId: nas, target: 'NAS', copy: false });
    h.store.saveChannel('email', EMAIL, null);
    h.store.saveChannel('ha', HA, null);
    // Nothing old is pending at the start of each test.
    h.store.markRunsNotified(h.store.unnotifiedRuns(), T0.toISOString());
  });
  afterEach(() => h.close());

  /** The notifier started, past its first evaluation two minutes after the start. */
  async function started(): Promise<void> {
    h.notifier.start();
    await h.advance(2 * MIN);
    h.take();
  }

  it("a failed pair found at a run's end goes out once to each channel that wants errors", async () => {
    h.close();
    h = new Harness({ compose: 'real' });
    nas = h.targets.add({ name: 'NAS', kind: 'nas', repoId: 'r1', settings: { host: 'nas.example.org', port: 445, share: 'backup', user: 'backup-benutzer', path: '/geheim' } }).id;
    fotos = h.items.addFolder(path.join(h.dir, 'mnt', 'user', 'Fotos'), [], [nas]).id;
    failed = reason('failed', { itemId: fotos, item: 'Fotos', targetId: nas, target: 'NAS', copy: false });
    h.store.saveChannel('email', EMAIL, null);
    h.store.saveChannel('ha', HA, null);
    h.store.setChoices('ha', { onErrors: false });
    h.secrets.set('email-password', 'test-passwort-123');
    h.store.markRunsNotified(h.store.unnotifiedRuns(), T0.toISOString());
    await started();

    h.view = { ...h.view, health: 'error', reasons: [failed] };
    h.finishRun('backup', 'error', { steps: [{ itemName: 'Fotos', level: 'error', code: 'backup_failed', data: {}, detail: null }] });
    await h.advance(5 * SECOND);
    const rows = h.store.outbox();
    expect(rows.map((row) => [row.channel, row.subject])).toEqual([['email', 'Backup auf tower: Fotos wurde nicht zu NAS gesichert']]);
    expect(rows[0]!.body).toContain('Fehler:\n– Fotos wurde nicht zu NAS gesichert.');
    const text = JSON.stringify(rows);
    for (const bit of ['nas.example.org', 'backup-benutzer', '/geheim', 'test-passwort-123', h.dir, 'mnt']) expect(text).not.toContain(bit);
    expect(h.kicks).toBe(1);
    expect(h.emitted).toContain('notify');
    expect(h.store.told('email').map((row) => row.key)).toEqual([failed.key]);
    expect(h.store.told('ha')).toEqual([]);
  });

  it('the same reason is not sent again at later evaluations or the next nights while it stands', async () => {
    await started();
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    h.finishRun('backup', 'error');
    await h.advance(5 * SECOND);
    expect(h.take().map((m) => m.fresh)).toEqual([[failed.key], [failed.key]]);
    // Hours of regular evaluations, and the next two nights with the same failure.
    await h.advance(3 * 60 * MIN);
    for (let night = 0; night < 2; night++) {
      h.finishRun('backup', 'error');
      await h.advance(24 * 60 * MIN);
    }
    expect(h.take()).toEqual([]);
    expect(h.statusCalls).toBeGreaterThan(100);
  });

  it('a reason that does not come from a run needs a second sighting ten minutes after the first', async () => {
    await started();
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, health: 'error', reasons: [docker] };
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take()).toEqual([]);
    // Not at a run end either: it does not come from a run.
    h.clock = new Date(h.clock.getTime() + 5 * MIN);
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take()).toEqual([]);
    h.clock = new Date(h.clock.getTime() + 5 * MIN - 1);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take()).toEqual([]);
    h.clock = new Date(h.clock.getTime() + 1);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [docker.key]], ['ha', [docker.key]]]);
    // A container gone for a minute (an update in Unraid) never goes out.
    const gone = reason('container_gone', { itemId: 'c1', name: 'Nextcloud' });
    h.view = { ...h.view, reasons: [docker, gone] };
    await h.advance(10 * MIN);
    h.view = { ...h.view, reasons: [docker] };
    await h.advance(60 * MIN);
    expect(h.take()).toEqual([]);
  });

  it('nothing is evaluated while a run works or the crash list is not empty, so a container stopped for its backup is never reported', async () => {
    await started();
    const calls = h.statusCalls;
    h.quiet = false;
    // The run stops the container for its backup; the state would say it is gone.
    h.view = { ...h.view, health: 'warning', reasons: [reason('container_gone', { itemId: 'c1', name: 'Nextcloud' })] };
    await h.advance(25 * MIN);
    h.finishRun('backup', 'ok');
    await h.advance(20 * MIN);
    expect(h.statusCalls).toBe(calls);
    // After the run the container runs again and the crash list is empty: nothing goes out.
    h.view = { ...h.view, health: 'ok', reasons: [] };
    h.quiet = true;
    await h.advance(60 * MIN);
    expect(h.statusCalls).toBeGreaterThan(calls);
    expect(h.take()).toEqual([]);
    expect(h.store.seen()).toEqual([]);
  });

  it('an entry that stays on the crash list silences nothing once no run holds it and it is older than 30 minutes', async () => {
    const units = new StoppedUnitStore(h.db, h.now);
    const held = new Set<string>();
    let idle = true;
    h.notifier = h.make({
      quiet: quietOf({ queue: { isIdle: () => idle }, stoppedUnits: units, held: (kind, unitId) => held.has(`${kind}:${unitId}`), now: h.now }),
    });
    await started();
    const calls = h.statusCalls;
    // The nightly run stops Nextcloud for its backup and holds it: the state would call it gone, nothing is evaluated.
    idle = false;
    units.add({ kind: 'container', unitId: 'c-nextcloud', name: 'Nextcloud', itemId: 'c1', runId: 'lauf', purpose: 'backup' });
    held.add('container:c-nextcloud');
    h.view = { ...h.view, health: 'warning', reasons: [reason('container_gone', { itemId: 'c1', name: 'Nextcloud' })] };
    await h.advance(20 * MIN);
    expect(h.statusCalls).toBe(calls);
    // Its start gets no answer from Docker: the run ends, the entry stays, nobody holds it. Still young: quiet waits.
    const startFailed = reason('container_start_failed', { itemId: 'c1', name: 'Nextcloud' });
    h.view = { ...h.view, health: 'error', reasons: [startFailed] };
    held.delete('container:c-nextcloud');
    idle = true;
    h.finishRun('backup', 'warning');
    await h.advance(5 * MIN);
    expect(h.statusCalls).toBe(calls);
    // 30 minutes after the stop the entry no longer silences: exactly one message to each channel.
    await h.advance(10 * MIN);
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [startFailed.key]], ['ha', [startFailed.key]]]);
    expect(units.list()).toHaveLength(1);
    // For the next hour nothing more, while the regular evaluations go on; a later fault goes out as well.
    await h.advance(60 * MIN);
    expect(h.take()).toEqual([]);
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, reasons: [startFailed, docker] };
    await h.advance(20 * MIN);
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [docker.key]], ['ha', [docker.key]]]);
    // A VM a run (or its watcher) holds silences however old its entry is.
    units.add({ kind: 'vm', unitId: 'vm-uuid', name: 'Windows', itemId: 'v1', runId: 'lauf', purpose: 'backup' });
    held.add('vm:vm-uuid');
    const now = h.statusCalls;
    await h.advance(2 * 60 * MIN);
    expect(h.statusCalls).toBe(now);
    held.delete('vm:vm-uuid');
    await h.advance(10 * MIN);
    expect(h.statusCalls).toBeGreaterThan(now);
  });

  it('the run ends of a night become one message, sent once the queue is empty or 30 minutes after the first end', async () => {
    h.store.setChoices('email', { afterRuns: true });
    await started();
    h.quiet = false;
    h.finishRun('backup', 'ok');
    await h.advance(10 * MIN);
    h.finishRun('backup', 'warning');
    await h.advance(5 * MIN);
    expect(h.take()).toEqual([]);
    h.quiet = true;
    await h.advance(30 * SECOND);
    expect(h.take()).toEqual([{ channel: 'email', fresh: [], events: [], done: [], runs: ['ok', 'warning'] }]);

    // A long night: a run keeps working for two hours. 30 minutes after the first end the runs go out with the reasons
    // the finished runs left (Design 7.2: a failure at 03:10 comes by 03:40); what does not come from a run waits until
    // nothing works, and is not even written as seen.
    const calls = h.statusCalls;
    h.quiet = false;
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, health: 'error', reasons: [failed, docker] };
    h.finishRun('backup', 'error');
    await h.advance(10 * MIN);
    h.finishRun('backup', 'ok');
    await h.advance(19 * MIN);
    expect(h.take()).toEqual([]);
    expect(h.statusCalls).toBe(calls);
    await h.advance(1 * MIN + 5 * SECOND);
    expect(h.take()).toEqual([
      { channel: 'email', fresh: [failed.key], events: [], done: [], runs: ['error', 'ok'] },
      { channel: 'ha', fresh: [failed.key], events: [], done: [], runs: [] },
    ]);
    expect(h.statusCalls).toBe(calls + 1);
    expect(h.store.seen().map((row) => row.key)).toEqual([failed.key]);
    // The run works on: nothing more, and no further reading of the state.
    await h.advance(90 * MIN);
    expect(h.take()).toEqual([]);
    expect(h.statusCalls).toBe(calls + 1);
    // Once nothing works, the rest follows the usual rules: the Docker error needs its second sighting.
    h.quiet = true;
    await h.advance(30 * SECOND);
    expect(h.take()).toEqual([]);
    await h.advance(10 * MIN);
    expect(h.take().map((m) => [m.channel, m.fresh, m.runs])).toEqual([['email', [docker.key], []], ['ha', [docker.key], []]]);
  });

  it('at the 30-minute cap the line of the state is the state now, not the one seen before the runs', async () => {
    h.close();
    h = new Harness({ compose: 'real' });
    nas = h.targets.add({ name: 'NAS', kind: 'local', location: path.join(h.dir, 'nas'), repoId: 'r1' }).id;
    fotos = h.items.addFolder(path.join(h.dir, 'Fotos'), [], [nas]).id;
    failed = reason('failed', { itemId: fotos, item: 'Fotos', targetId: nas, target: 'NAS', copy: false });
    h.store.saveChannel('email', EMAIL, null);
    h.store.setChoices('email', { afterRuns: true });
    h.store.markRunsNotified(h.store.unnotifiedRuns(), T0.toISOString());
    await started();
    h.quiet = false;
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    h.finishRun('backup', 'error');
    await h.advance(30 * MIN + 5 * SECOND);
    const rows = h.store.outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('Fehler:\n– Fotos wurde nicht zu NAS gesichert.');
    expect(rows[0]!.body).toContain('Stand jetzt: 1 Fehler offen.');
  });

  it('a told reason that is gone comes as Erledigt, but not when the entry is off or removed, the target removed, or a new reason of the same pair came', async () => {
    await started();
    const ziel2 = h.targets.add({ name: 'Platte 2', kind: 'local', location: path.join(h.dir, 'p2'), repoId: 'r2' }).id;
    const musik = h.items.addFolder(path.join(h.dir, 'Musik'), [], [nas]).id;
    const filme = h.items.addFolder(path.join(h.dir, 'Filme'), [], [ziel2]).id;
    const docs = h.items.addFolder(path.join(h.dir, 'Dokumente'), [], [nas]).id;
    const pairOf = (itemId: string, item: string, targetId: string, target: string) =>
      reason('failed', { itemId, item, targetId, target, copy: false });
    const fotosFailed = failed;
    const musikFailed = pairOf(musik, 'Musik', nas, 'NAS');
    const filmeFailed = pairOf(filme, 'Filme', ziel2, 'Platte 2');
    const docsFailed = pairOf(docs, 'Dokumente', nas, 'NAS');
    h.view = { ...h.view, health: 'error', reasons: [fotosFailed, musikFailed, filmeFailed, docsFailed] };
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take()).toHaveLength(2);
    // Fotos is backed up again; Musik is switched off; the target of Filme removed; Dokumente is now overdue.
    h.items.update(musik, { enabled: false });
    h.targets.remove(ziel2);
    const docsOverdue = reason('overdue', { itemId: docs, item: 'Dokumente', targetId: nas, target: 'NAS', days: 2 });
    h.view = { ...h.view, health: 'warning', reasons: [docsOverdue] };
    h.clock = new Date(h.clock.getTime() + MIN);
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take().map((m) => [m.channel, m.fresh, m.done])).toEqual([
      ['email', [], [fotosFailed.key]],
      ['ha', [], [fotosFailed.key]],
    ]);
    expect(h.store.told('email').map((row) => row.key)).toEqual([]);
    // The overdue pair is not new yet (it needs a second sighting) and the failure of the pair fell away silently.
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take().map((m) => m.fresh)).toEqual([[docsOverdue.key], [docsOverdue.key]]);
  });

  it('no Erledigt for a reason that ended without being fixed, or beside a new reason of the same entry', async () => {
    await started();
    const full = (freeBytes: number) => reason('almost_full', { targetId: nas, target: 'NAS', freeBytes, totalBytes: 1000 });
    const missing = reason('source_missing', { itemId: fotos, item: 'Fotos' });
    const emailFailing = reason('notify_failing', { channel: 'email', days: 1 });
    h.targets.setSpace(nas, { freeBytes: 50, totalBytes: 1000 }, h.clock.toISOString());
    h.view = { ...h.view, health: 'warning', reasons: [full(50), missing, emailFailing] };
    await h.notifier.evaluate(h.clock, 'regular');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([
      ['email', [full(50).key, missing.key]],
      ['ha', [full(50).key, missing.key, emailFailing.key]],
    ]);
    // The space grew old (the state no longer knows it), the channel e-mail was switched off, and while the folder is
    // found again, Fotos failed to the NAS: each reason just goes, without a sentence.
    h.clock = new Date(h.clock.getTime() + 8 * 24 * 60 * MIN);
    h.store.setChoices('email', { enabled: false });
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take().map((m) => [m.channel, m.fresh, m.done])).toEqual([['ha', [failed.key], []]]);
    expect(h.store.told('ha').map((row) => row.key)).toEqual([failed.key]);

    // Space that is fresh and enough again: „Auf NAS ist wieder genug Platz."
    h.store.setChoices('email', { enabled: true });
    h.store.silence('email');
    h.targets.setSpace(nas, { freeBytes: 50, totalBytes: 1000 }, h.clock.toISOString());
    h.view = { ...h.view, health: 'error', reasons: [failed, full(50)] };
    await h.notifier.evaluate(h.clock, 'run_end');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    h.take();
    h.targets.setSpace(nas, { freeBytes: 200, totalBytes: 1000 }, h.clock.toISOString());
    h.view = { ...h.view, reasons: [failed] };
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take().map((m) => [m.channel, m.done])).toEqual([['email', [full(50).key]], ['ha', [full(50).key]]]);
  });

  it('a reason is gone after missing at a run end, or twice ten minutes apart', async () => {
    await started();
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, health: 'error', reasons: [failed, docker] };
    await h.notifier.evaluate(h.clock, 'run_end');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take().map((m) => m.fresh)).toEqual([[failed.key], [failed.key], [docker.key], [docker.key]]);

    h.view = { ...h.view, health: 'ok', reasons: [] };
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take()).toEqual([]);
    h.clock = new Date(h.clock.getTime() + 10 * MIN - 1);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take()).toEqual([]);
    h.clock = new Date(h.clock.getTime() + 1);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take().map((m) => m.done)).toEqual([[failed.key, docker.key], [failed.key, docker.key]]);
    expect(h.store.seen()).toEqual([]);

    // At a run end one miss is enough.
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    await h.notifier.evaluate(h.clock, 'run_end');
    h.take();
    h.view = { ...h.view, health: 'ok', reasons: [] };
    h.clock = new Date(h.clock.getTime() + MIN);
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take().map((m) => m.done)).toEqual([[failed.key], [failed.key]]);
    // Back for a moment between two evaluations: it does not count as gone.
    h.view = { ...h.view, health: 'error', reasons: [reason('docker_unreachable', {})] };
    await h.notifier.evaluate(h.clock, 'regular');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    h.take();
    h.view = { ...h.view, reasons: [] };
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    h.view = { ...h.view, reasons: [reason('docker_unreachable', {})] };
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    h.view = { ...h.view, reasons: [] };
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take()).toEqual([]);
  });

  it('switching a channel on or ticking a level sends nothing of what already stands', async () => {
    h.store.setChoices('email', { enabled: false });
    h.store.setChoices('ha', { onWarnings: false });
    await started();
    const docker = reason('docker_unreachable', {});
    const overdue = reason('overdue', { itemId: fotos, item: 'Fotos', targetId: nas, target: 'NAS', days: 2 });
    h.view = { ...h.view, health: 'error', reasons: [docker, overdue] };
    await h.advance(30 * MIN);
    // Home Assistant had errors ticked: it told the Docker error; e-mail was off.
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['ha', [docker.key]]]);

    const email = h.store.channel('email')!.choices;
    h.store.setChoices('email', { enabled: true });
    await h.notifier.choicesChanged('email', email, h.store.channel('email')!.choices, h.clock);
    const ha = h.store.channel('ha')!.choices;
    h.store.setChoices('ha', { onWarnings: true });
    await h.notifier.choicesChanged('ha', ha, h.store.channel('ha')!.choices, h.clock);
    await h.advance(60 * MIN);
    h.finishRun('backup', 'ok');
    await h.advance(30 * MIN);
    expect(h.take()).toEqual([]);
    expect(h.store.told('email').map((row) => row.key).sort()).toEqual([docker.key, overdue.key].sort());

    // A new channel saved for the first time (before null) gets the ground state as well.
    h.store.removeChannel('ha');
    h.store.saveChannel('ha', HA, null);
    await h.notifier.choicesChanged('ha', null, h.store.channel('ha')!.choices, h.clock);
    await h.advance(30 * MIN);
    expect(h.take()).toEqual([]);
    // What comes after the switch goes out.
    const usb = reason('usb_missing', { targetId: nas, target: 'NAS', days: 0 });
    h.view = { ...h.view, reasons: [docker, overdue, usb] };
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take().map((m) => m.fresh)).toEqual([[usb.key], [usb.key]]);
  });

  it('switching a channel off drops its told rows and its unsent messages', async () => {
    await started();
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.store.outbox('email')).toHaveLength(1);
    const before = h.store.channel('email')!.choices;
    h.store.setChoices('email', { enabled: false });
    await h.notifier.choicesChanged('email', before, h.store.channel('email')!.choices, h.clock);
    expect(h.store.told('email')).toEqual([]);
    expect(h.store.outbox('email')).toEqual([]);
    expect(h.store.outbox('ha')).toHaveLength(1);
    expect(h.store.told('ha')).toHaveLength(1);
  });

  it('the ground state waits for the evaluation in flight, and a channel stored as on after it gets nothing of what stood', async () => {
    h.store.setChoices('email', { enabled: false });
    await started();
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, health: 'error', reasons: [failed, docker] };
    await h.notifier.evaluate(h.clock, 'regular');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    // An evaluation that will confirm both reads the state, and waits for it.
    const answer = Promise.withResolvers<void>();
    h.hold = answer.promise;
    const calls = h.statusCalls;
    const evaluation = h.notifier.evaluate(h.clock, 'regular');
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.statusCalls).toBe(calls + 1);
    // The owner switches e-mail on; as the route does, the channel is stored as on only once the ground state is written.
    const before = h.store.channel('email')!.choices;
    const switching = h.notifier.choicesChanged('email', before, { ...before, enabled: true }, h.clock)
      .then(() => { h.store.setChoices('email', { enabled: true }); });
    await new Promise((resolve) => setImmediate(resolve));
    // The ground state has not read the state yet: it comes after the evaluation in flight.
    expect(h.statusCalls).toBe(calls + 1);
    expect(h.store.told('email')).toEqual([]);
    h.hold = null;
    answer.resolve();
    await evaluation;
    await switching;
    expect(h.statusCalls).toBe(calls + 2);
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['ha', [failed.key, docker.key]]]);
    expect(h.store.told('email').map((row) => row.key).sort()).toEqual([docker.key, failed.key].sort());
    await h.advance(60 * MIN);
    expect(h.take()).toEqual([]);
  });

  it('a ground state that cannot be read rejects and writes nothing, and the evaluations go on', async () => {
    h.store.setChoices('email', { enabled: false });
    await started();
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    const before = h.store.channel('email')!.choices;
    h.statusFails = true;
    await expect(h.notifier.choicesChanged('email', before, { ...before, enabled: true }, h.clock)).rejects.toThrow();
    expect(h.store.told('email')).toEqual([]);
    // The notifier writes no line of its own: the caller says it.
    expect(h.lines).toEqual([]);
    h.statusFails = false;
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['ha', [failed.key]]]);

    // A state that does not answer within STATUS_LIMIT_MS: rejects as well, at the limit.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      h.hold = new Promise(() => {});
      const waiting = h.notifier.choicesChanged('email', before, { ...before, enabled: true }, h.clock);
      const settled = vi.fn();
      waiting.then(settled, settled);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(waiting).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(h.store.told('email')).toEqual([]);
    } finally {
      h.hold = null;
      vi.useRealTimers();
    }
  });

  it('after a restart nothing already told is sent again and no old run is reported', async () => {
    h.store.setChoices('email', { afterRuns: true });
    await started();
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, health: 'error', reasons: [failed, docker] };
    h.finishRun('backup', 'error');
    await h.advance(20 * MIN);
    expect(h.take().map((m) => m.fresh.length)).toEqual([1, 1, 1, 1]);
    // The app starts again: a new notifier on the same data, nothing in memory. The reasons still stand.
    const restart = async () => {
      h.notifier.stop();
      h.clock = new Date(h.clock.getTime() + 60 * MIN);
      h.ticker.length = 0;
      h.timers = [];
      h.notifier = h.make();
      h.notifier.start();
      await h.advance(2 * MIN);
    };
    await restart();
    await h.advance(60 * MIN);
    expect(h.take()).toEqual([]);
    // A run the last stop cut off (markInterrupted at the start) is new: the first evaluation looks at it, once.
    h.finishRun('backup', 'interrupted');
    await restart();
    expect(h.take()).toEqual([
      { channel: 'email', fresh: [], events: [], done: [], runs: ['interrupted'] },
      { channel: 'ha', fresh: [], events: ['interrupted'], done: [], runs: [] },
    ]);
    await restart();
    await h.advance(30 * MIN);
    expect(h.store.unnotifiedRuns()).toEqual([]);
    expect(h.take()).toEqual([]);
  });

  it('every finished run is looked at once, also when no channel is on', async () => {
    h.store.setChoices('email', { enabled: false });
    h.store.removeChannel('ha');
    await started();
    h.finishRun('restore', 'error');
    h.finishRun('backup', 'ok');
    await h.advance(5 * SECOND);
    expect(h.store.unnotifiedRuns()).toEqual([]);
    const before = h.store.channel('email')!.choices;
    h.store.setChoices('email', { enabled: true, afterRuns: true });
    await h.notifier.choicesChanged('email', before, h.store.channel('email')!.choices, h.clock);
    await h.advance(30 * MIN);
    expect(h.take()).toEqual([]);
    h.finishRun('backup', 'ok');
    await h.advance(5 * SECOND);
    expect(h.take().map((m) => m.runs)).toEqual([['ok']]);
  });

  it('events by kind and level as in Design 7.1, and a notify run never', async () => {
    h.store.setChoices('email', { onWarnings: false });
    h.store.setChoices('ha', { onErrors: false });
    await started();
    h.finishRun('restore', 'error');
    h.finishRun('restore', 'ok');
    h.finishRun('download', 'error');
    h.finishRun('prune', 'error', { scope: { kind: 'target', targetId: nas } });
    h.finishRun('prune', 'warning');
    h.finishRun('prune', 'ok');
    h.finishRun('delete', 'error');
    h.finishRun('delete_states', 'error');
    h.finishRun('delete', 'ok');
    h.finishRun('recovery', 'ok', { steps: [{ itemName: 'Nextcloud', level: 'error', code: 'container_start_failed', data: {}, detail: null }] });
    h.finishRun('backup', 'interrupted');
    h.finishRun('backup', 'error');
    h.finishRun('notify', 'warning');
    await h.advance(5 * SECOND);
    expect(h.take()).toEqual([
      { channel: 'email', fresh: [], events: ['restore_failed', 'restore_failed', 'prune_failed', 'delete_failed', 'delete_failed'], done: [], runs: [] },
      // The run „Wiederanlauf" was not made at the start of the app and started nothing: no event (its failure is a reason).
      { channel: 'ha', fresh: [], events: ['prune_warning', 'interrupted'], done: [], runs: [] },
    ]);
    // A notify run alone (a message given up) starts no evaluation at a run end and tells nothing.
    const calls = h.statusCalls;
    h.finishRun('notify', 'warning');
    await h.advance(30 * SECOND);
    expect(h.statusCalls).toBe(calls);
    await h.advance(10 * MIN);
    expect(h.take()).toEqual([]);
    expect(h.store.unnotifiedRuns()).toEqual([]);
  });

  it('a run „Wiederanlauf" names a restart only when the app made it at its start, and one that started nothing says nothing', async () => {
    h.close();
    h = new Harness({ compose: 'real' });
    h.store.saveChannel('email', EMAIL, null);
    h.store.markRunsNotified(h.store.unnotifiedRuns(), T0.toISOString());
    h.notifier = h.make({ compose: 'real', appStartedAt: new Date(T0.getTime() - MIN) });
    const step = (code: RunStep['code'], level: RunStep['level'] = 'warning'): Omit<RunStep, 'at'> =>
      ({ itemName: 'Nextcloud', level, code, data: {}, detail: null });
    // The pass over the crash list at the start of the app, before the notifier starts.
    h.finishRun('recovery', 'warning', { steps: [step('container_restarted_after_crash')] });
    h.notifier.start();
    await h.advance(2 * MIN);
    let rows = h.store.outbox();
    h.db.prepare('delete from notify_outbox').run();
    expect(rows.map((row) => row.subject)).toEqual(['Backup auf tower: Nach einem Neustart wieder gestartet']);
    expect(rows[0]!.body).toContain('Die App wurde während eines Backups beendet. Nach ihrem Neustart heute um 02:00 hat sie wieder gestartet');
    // Later: a container whose start Docker did not answer, started by a later pass; a VM that shut down late.
    for (const code of ['container_restarted_after_crash', 'vm_off_after_giving_up'] as const) {
      h.finishRun('recovery', 'warning', { steps: [step(code)] });
      await h.advance(5 * SECOND);
      rows = h.store.outbox();
      h.db.prepare('delete from notify_outbox').run();
      expect(rows.map((row) => row.subject), code).toEqual(['Backup auf tower: Wieder gestartet, was ein Backup angehalten hatte']);
      expect(rows[0]!.body, code).toContain('Die App hat heute um ');
      expect(rows[0]!.body, code).toContain(' wieder gestartet, was sie für ein Backup angehalten hatte.');
      expect(rows[0]!.body, code).not.toContain('Neustart');
    }
    // A later run in which nothing was started (the VM was gone, the start failed): no event.
    h.finishRun('recovery', 'error', { steps: [step('vm_gone_before_start', 'error')] });
    h.finishRun('recovery', 'error', { steps: [step('vm_start_failed', 'error')] });
    await h.advance(5 * SECOND);
    expect(h.store.outbox()).toEqual([]);
    expect(h.store.unnotifiedRuns()).toEqual([]);
  });

  it('after each backup adds the run lines only where ticked', async () => {
    h.store.setChoices('ha', { afterRuns: true });
    await started();
    h.finishRun('backup', 'ok');
    h.finishRun('backup', 'interrupted');
    h.finishRun('prune', 'ok');
    await h.advance(5 * SECOND);
    // With the runs ticked, the interrupted run is one of the runs; e-mail has it as an event (warnings).
    expect(h.take()).toEqual([
      { channel: 'email', fresh: [], events: ['interrupted'], done: [], runs: [] },
      { channel: 'ha', fresh: [], events: [], done: [], runs: ['ok', 'interrupted'] },
    ]);
  });

  it('no_target and nothing_on never go out', async () => {
    await started();
    h.view = { ...h.view, health: 'warning', reasons: [reason('no_target', { itemId: fotos, item: 'Fotos' }), reason('nothing_on', {})] };
    await h.advance(60 * MIN);
    h.finishRun('backup', 'ok');
    await h.advance(30 * MIN);
    expect(h.take()).toEqual([]);
    expect(h.store.told('email')).toEqual([]);
  });

  it('notify_failing goes out over the other channel only', async () => {
    await started();
    const emailFailing = reason('notify_failing', { channel: 'email', days: 1 });
    h.view = { ...h.view, health: 'warning', reasons: [emailFailing] };
    await h.advance(20 * MIN);
    expect(h.take()).toEqual([{ channel: 'ha', fresh: [emailFailing.key], events: [], done: [], runs: [] }]);
    // Ticked again on e-mail, it is not told there either.
    const before = h.store.channel('email')!.choices;
    await h.notifier.choicesChanged('email', { ...before, onWarnings: false }, before, h.clock);
    expect(h.store.told('email')).toEqual([]);
    h.view = { ...h.view, health: 'ok', reasons: [] };
    await h.advance(30 * MIN);
    expect(h.take()).toEqual([{ channel: 'ha', fresh: [], events: [], done: [emailFailing.key], runs: [] }]);
  });

  it('Telegram is told what the other channels are told, and its own failing goes out over the two others', async () => {
    h.store.saveChannel('telegram', { chatId: '4711', chatLabel: 'Familie' });
    await started();
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    await h.advance(20 * MIN);
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [failed.key]], ['ha', [failed.key]], ['telegram', [failed.key]]]);
    const telegramFailing = reason('notify_failing', { channel: 'telegram', days: 1 });
    h.view = { ...h.view, reasons: [failed, telegramFailing] };
    await h.advance(20 * MIN);
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [telegramFailing.key]], ['ha', [telegramFailing.key]]]);
    expect(h.store.told('telegram').map((row) => row.key)).toEqual([failed.key]);
  });

  it('the five reasons from runs are confirmed at a run end, check_overdue needs a second sighting', async () => {
    const fromRuns = ['check_failed', 'target_taken_over', 'other_writer', 'prune_failing', 'app_settings_failing'] as const;
    for (const code of fromRuns) expect(FROM_RUNS.has(code), code).toBe(true);
    expect(FROM_RUNS.has('check_overdue')).toBe(false);
    await started();
    const at = T0.toISOString();
    const five = [
      reason('target_taken_over', { targetId: nas, target: 'NAS', at }),
      reason('check_failed', { targetId: nas, target: 'NAS', days: 0 }),
      reason('other_writer', { targetId: nas, target: 'NAS', at }),
      reason('prune_failing', { targetId: nas, target: 'NAS', days: 3 }),
      reason('app_settings_failing', { targetId: nas, target: 'NAS', days: 3 }),
    ];
    const overdue = reason('check_overdue', { targetId: nas, target: 'NAS', days: 46 });
    h.view = { ...h.view, health: 'error', reasons: [...five, overdue] };
    await h.notifier.evaluate(h.clock, 'run_end');
    const keys = five.map((r) => r.key);
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', keys], ['ha', keys]]);
    // check_overdue comes with the time: not at a run end, not before ten minutes, then once.
    h.clock = new Date(h.clock.getTime() + 10 * MIN - 1);
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take()).toEqual([]);
    h.clock = new Date(h.clock.getTime() + 1);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [overdue.key]], ['ha', [overdue.key]]]);
    // At a regular evaluation the five need their second sighting too, as every reason.
    h.view = { ...h.view, reasons: [] };
    await h.notifier.evaluate(h.clock, 'run_end');
    h.take();
    h.view = { ...h.view, reasons: five };
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.take()).toEqual([]);
  });

  it('runs of kind check and connect are never an event', async () => {
    h.store.setChoices('email', { afterRuns: true });
    h.store.setChoices('ha', { afterRuns: true });
    await started();
    for (const result of ['ok', 'warning', 'error', 'cancelled', 'interrupted'] as const) {
      h.finishRun('check', result, { scope: { kind: 'target', targetId: nas }, trigger: 'manual' });
      h.finishRun('connect', result, { trigger: 'manual' });
    }
    await h.advance(5 * SECOND);
    // Neither an event nor a line of a run, with every choice ticked; each run was looked at once.
    expect(h.take()).toEqual([]);
    expect(h.store.unnotifiedRuns()).toEqual([]);
    // What a check finds comes by its reason, at the end of its run.
    const damaged = reason('check_failed', { targetId: nas, target: 'NAS', days: 0 });
    h.view = { ...h.view, health: 'error', reasons: [damaged] };
    h.finishRun('check', 'error', {
      scope: { kind: 'target', targetId: nas }, trigger: 'manual',
      steps: [{ itemName: null, level: 'error', code: 'check_damaged', data: { targetName: 'NAS' }, detail: null }],
    });
    await h.advance(5 * SECOND);
    expect(h.take()).toEqual([
      { channel: 'email', fresh: [damaged.key], events: [], done: [], runs: [] },
      { channel: 'ha', fresh: [damaged.key], events: [], done: [], runs: [] },
    ]);
  });

  it('target_taken_over after take-back says Erledigt, after removing the target nothing', async () => {
    await started();
    h.judge = (now) => judged(h, now);
    const platte = h.targets.add({ name: 'Platte', kind: 'local', location: path.join(h.dir, 'platte'), repoId: 'r2' }).id;
    h.items.addFolder(path.join(h.dir, 'Musik'), [], [platte]);
    // The saving of the settings in the night found both taken over by another server.
    h.targets.takenOver(nas, T0.toISOString(), 'andere-installation');
    h.targets.takenOver(platte, T0.toISOString(), 'andere-installation');
    h.finishRun('backup', 'error');
    await h.advance(5 * SECOND);
    const taken = (targetId: string) => keyOf('target_taken_over', { targetId });
    expect(h.take().map((m) => [m.channel, m.fresh])).toEqual([['email', [taken(nas), taken(platte)]], ['ha', [taken(nas), taken(platte)]]]);
    // „Hier weiter sichern" for NAS, as the route does it: the store, and a run „Übernahme" with its step.
    expect(h.targets.takeBack(nas)).toBe(true);
    h.finishRun('connect', 'ok', {
      trigger: 'manual', steps: [{ itemName: null, level: 'info', code: 'target_taken_back', data: { targetName: 'NAS' }, detail: null }],
    });
    await h.advance(5 * SECOND);
    expect(h.take()).toEqual([
      { channel: 'email', fresh: [], events: [], done: [taken(nas)], runs: [] },
      { channel: 'ha', fresh: [], events: [], done: [taken(nas)], runs: [] },
    ]);
    // Platte removed here: the reason just goes.
    h.targets.remove(platte);
    await h.advance(30 * MIN);
    expect(h.take()).toEqual([]);
    expect(h.store.told('email')).toEqual([]);
    expect(h.store.told('ha')).toEqual([]);
  });

  /** Per code: what makes the reason stand, and what each later run that finds it again writes. */
  type Care = [Code, (at: string) => void, (at: string) => void];
  const CARE: Care[] = [
    ['target_taken_over', (at) => h.targets.takenOver(nas, at, 'andere-installation'), () => {}],
    ['check_failed', (at) => h.targets.checkDamaged(nas, at, { errors: 2, brokenPacks: 1, repairIndex: false }),
      (at) => h.targets.checkDamaged(nas, at, { errors: 3, brokenPacks: 2, repairIndex: true })],
    ['other_writer', (at) => h.targets.otherWriter(nas, at), (at) => h.targets.otherWriter(nas, at)],
    ['prune_failing', (at) => { for (let i = 0; i < 3; i++) h.targets.pruneFailed(nas, at); }, (at) => h.targets.pruneFailed(nas, at)],
    ['app_settings_failing', (at) => { for (let i = 0; i < 3; i++) h.targets.appSettingsFailed(nas, at); },
      (at) => h.targets.appSettingsFailed(nas, at)],
    // The last complete round 50 days ago; nothing changes but the time.
    ['check_overdue', (at) => h.targets.checkCompleted(nas, new Date(Date.parse(at) - 50 * DAY).toISOString()), () => {}],
  ];

  it.each(CARE)('%s goes out once while it stands, however many nights the runs find it again', async (code, begin, again) => {
    await started();
    h.judge = (now) => judged(h, now);
    begin(h.clock.toISOString());
    const key = keyOf(code, { targetId: nas });
    const told: Told[] = [];
    const said: StatusReason[] = [];
    // The night it came and five nights after: a run end, and the regular evaluation ten minutes later.
    for (let night = 0; night < 6; night++) {
      if (night > 0) {
        h.clock = new Date(h.clock.getTime() + DAY);
        again(h.clock.toISOString());
      }
      await h.notifier.evaluate(h.clock, 'run_end');
      h.clock = new Date(h.clock.getTime() + 10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      told.push(...h.take());
      said.push(...judged(h, h.clock).reasons);
    }
    expect(said.map((r) => r.key)).toEqual(Array(6).fill(key));
    expect(told).toEqual([
      { channel: 'email', fresh: [key], events: [], done: [], runs: [] },
      { channel: 'ha', fresh: [key], events: [], done: [], runs: [] },
    ]);
  });

  it('the reasons of a target say Erledigt only when fixed there, not when the target is no longer ticked', async () => {
    await started();
    h.judge = (now) => judged(h, now);
    const add = (name: string) => h.targets.add({ name, kind: 'local', location: path.join(h.dir, name), repoId: `r-${name}` }).id;
    const [eins, zwei, drei, vier, fuenf, sechs] = ['Eins', 'Zwei', 'Drei', 'Vier', 'Fünf', 'Sechs'].map(add) as [string, string, string, string, string, string];
    const alles = h.items.addFolder(path.join(h.dir, 'Alles'), [], [eins, zwei, drei, vier, fuenf, sechs]).id;
    const at = () => h.clock.toISOString();
    const fail = (): void => {
      h.targets.checkDamaged(eins, at(), { errors: 1, brokenPacks: 1, repairIndex: false });
      for (let i = 0; i < 3; i++) h.targets.pruneFailed(zwei, at());
      for (let i = 0; i < 3; i++) h.targets.appSettingsFailed(drei, at());
      h.targets.otherWriter(fuenf, at());
    };
    const keys = (...pairs: [Code, string][]) => pairs.map(([code, targetId]) => keyOf(code, { targetId }));
    // Vier was last checked completely 50 days ago.
    h.targets.checkCompleted(vier, new Date(h.clock.getTime() - 50 * DAY).toISOString());
    fail();
    await h.notifier.evaluate(h.clock, 'run_end');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.store.told('email').map((row) => row.key).sort()).toEqual(keys(
      ['check_failed', eins], ['prune_failing', zwei], ['app_settings_failing', drei], ['check_overdue', vier], ['other_writer', fuenf],
    ).sort());
    h.take();

    // Fixed: a check in order, a clean-up and a save that succeed, a complete round, „Der alte Server ist aus".
    h.clock = new Date(h.clock.getTime() + DAY);
    h.targets.checkCompleted(eins, at());
    h.targets.pruneSucceeded(zwei);
    h.targets.appSettingsSaved(drei, at());
    h.targets.checkCompleted(vier, at());
    expect(h.targets.ackOtherWriter(fuenf)).toBe(true);
    await h.notifier.evaluate(h.clock, 'run_end');
    const fixed = keys(['check_failed', eins], ['prune_failing', zwei], ['app_settings_failing', drei], ['check_overdue', vier]);
    expect(h.take().map((m) => [m.channel, m.fresh, m.done])).toEqual([['email', [], fixed], ['ha', [], fixed]]);

    // The same again, and taken over besides; then the folder no longer ticks the targets: nothing was fixed, no word.
    // (The others were checked meanwhile, so that only Vier is overdue.)
    h.clock = new Date(h.clock.getTime() + 50 * DAY);
    for (const id of [nas, zwei, drei, fuenf, sechs]) h.targets.checkCompleted(id, at());
    fail();
    h.targets.takenOver(sechs, at(), 'andere-installation');
    await h.notifier.evaluate(h.clock, 'run_end');
    h.clock = new Date(h.clock.getTime() + 10 * MIN);
    await h.notifier.evaluate(h.clock, 'regular');
    expect(h.store.told('email')).toHaveLength(6);
    h.take();
    h.items.update(alles, { targetIds: [] });
    await h.notifier.evaluate(h.clock, 'run_end');
    expect(h.take()).toEqual([]);
    expect(h.store.told('email')).toEqual([]);
  });

  it('evaluates every 10 minutes when quiet, and 2 minutes after the start', async () => {
    h.notifier.start();
    await h.advance(2 * MIN - 30 * SECOND);
    expect(h.statusCalls).toBe(0);
    await h.advance(30 * SECOND);
    expect(h.statusCalls).toBe(1);
    await h.advance(10 * MIN - 30 * SECOND);
    expect(h.statusCalls).toBe(1);
    await h.advance(30 * SECOND);
    expect(h.statusCalls).toBe(2);
    await h.advance(30 * MIN);
    expect(h.statusCalls).toBe(5);
    // Not quiet at the start: the first evaluation waits for quiet.
    h.notifier.stop();
    h.ticker.length = 0;
    h.timers = [];
    h.notifier = h.make();
    h.statusCalls = 0;
    h.quiet = false;
    h.notifier.start();
    await h.advance(5 * MIN);
    expect(h.statusCalls).toBe(0);
    h.quiet = true;
    await h.advance(30 * SECOND);
    expect(h.statusCalls).toBe(1);
    // A regular evaluation that finds another first reason tells the page.
    h.emitted.length = 0;
    h.view = { ...h.view, health: 'error', reasons: [reason('docker_unreachable', {})] };
    await h.advance(10 * MIN);
    expect(h.emitted).toEqual(['overview']);
    await h.advance(10 * MIN);
    expect(h.emitted.filter((what) => what === 'overview')).toHaveLength(1);
    // The weekly overview comes with the tick on Monday at 08:00.
    h.clock = new Date(2026, 11, 14, 7, 59, 40);
    await h.advance(30 * SECOND);
    expect(h.store.outbox().filter((row) => row.kind === 'weekly').map((row) => row.channel)).toEqual(['email']);
  });

  it("a regular evaluation due between a run's end and the timer of its event leaves the run end to that timer", async () => {
    await started();
    await h.advance(10 * MIN - 30 * SECOND);
    expect(h.statusCalls).toBe(1);
    // The run ends two seconds before the 30-second tick at which the regular evaluation is due; the timer of its event
    // (5 seconds) is still out at that tick.
    h.clock = new Date(h.clock.getTime() + 28 * SECOND);
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    h.finishRun('backup', 'error');
    h.clock = new Date(h.clock.getTime() + 2 * SECOND);
    for (const tick of [...h.ticker]) tick();
    await h.settle();
    // The run is not looked at yet, and nothing is sent before the timer.
    expect(h.store.unnotifiedRuns()).toHaveLength(1);
    expect(h.take()).toEqual([]);
    h.clock = new Date(h.clock.getTime() + 3 * SECOND);
    await h.fire();
    await h.settle();
    // The failure goes out at the run's end, not ten minutes later as a reason seen twice.
    expect(h.take().map((m) => m.fresh)).toEqual([[failed.key], [failed.key]]);
    expect(h.store.unnotifiedRuns()).toEqual([]);
    // The regular evaluations go on from there: none within the next ten minutes, one after.
    const calls = h.statusCalls;
    await h.advance(10 * MIN - 30 * SECOND);
    expect(h.statusCalls).toBe(calls);
    await h.advance(30 * SECOND);
    expect(h.statusCalls).toBe(calls + 1);
    expect(h.take()).toEqual([]);
  });

  it('a channel whose send never settles delays no run and no evaluation', async () => {
    const channels: Channels = {
      send: () => new Promise<SendResult>(() => {}),
      haServices: () => new Promise<HaServicesResult>(() => {}),
      telegramChats: () => new Promise<TelegramChatsResult>(() => {}),
    };
    const outbox = new Outbox({
      store: h.store, secrets: h.secrets, channels, runs: h.runs, events: h.events, serverName: 'tower', log: (line) => h.lines.push(line),
      now: h.now, setTicker: () => () => {}, sendLimitMs: { email: 50, ha: 50 },
    });
    h.notifier = h.make({ outbox });
    await started();
    h.view = { ...h.view, health: 'error', reasons: [failed] };
    // The run's own call into the events returns at once: the listener only sets a timer.
    const began = performance.now();
    h.finishRun('backup', 'error');
    expect(performance.now() - began).toBeLessThan(1000);
    await h.advance(5 * SECOND);
    expect(h.store.told('email')).toHaveLength(1);
    // The next evaluation runs while the send still hangs.
    const docker = reason('docker_unreachable', {});
    h.view = { ...h.view, reasons: [failed, docker] };
    await h.advance(25 * MIN);
    expect(h.store.told('email').map((row) => row.key).sort()).toEqual([docker.key, failed.key].sort());
    await new Promise((resolve) => setTimeout(resolve, 120));
    await outbox.pass();
  });

  it('an error inside writes one log line without content and nothing else', async () => {
    await started();
    h.notifier.stop();
    h.notifier = new Notifier({
      status: { get: async () => { throw new Error('Pfad /mnt/user/geheim und test-passwort-123'); } },
      store: h.store, outbox: { kick: () => { h.kicks += 1; } }, runs: h.runs, items: h.items, targets: h.targets, pairs: h.pairs,
      settings: h.settings, events: h.events, quiet: () => true, serverName: 'tower', log: (line) => h.lines.push(line), now: h.now,
    });
    h.emitted.length = 0;
    await expect(h.notifier.evaluate(h.clock, 'regular')).resolves.toBeUndefined();
    expect(h.lines).toEqual(['Benachrichtigungen: interner Fehler Error']);
    expect(h.store.outbox()).toEqual([]);
    expect(h.emitted).toEqual([]);
    expect(h.kicks).toBe(0);
    await expect(h.notifier.choicesChanged('email', null, h.store.channel('email')!.choices, h.clock)).rejects.toThrow();
  });

  /**
   * Etappe 8 (its Design 1, QD1 to QD4): for a target a backup did not reach, one message instead of two. Fotos backs up
   * to a Storage Box; the state is set by hand (h.view), the reachability of the box in its store as the checks write it.
   */
  describe('one message instead of two (Etappe 8)', () => {
    let box: string;
    let boxFailed: StatusReason;
    let boxUnreachable: StatusReason;

    beforeEach(() => {
      box = h.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'r-box' }).id;
      h.items.update(fotos, { targetIds: [nas, box] });
      boxFailed = reason('failed', { itemId: fotos, item: 'Fotos', targetId: box, target: 'Storage Box', copy: false });
      boxUnreachable = reason('target_unreachable', { targetId: box, target: 'Storage Box', days: 0 });
    });

    const later = (ms: number) => { h.clock = new Date(h.clock.getTime() + ms); };
    /** A check (or the check of a run at its start) that did not reach the box; the first one sets unreachable_since. */
    const notReached = () => h.targets.recordCheck(box, { kind: 'unreachable' }, h.clock.toISOString());
    /** A check, or a run that wrote to the box, reached it: the columns are cleared. */
    const reached = () => h.targets.recordCheck(box, { kind: 'reachable', freeBytes: null, totalBytes: null }, h.clock.toISOString());
    const state = (...reasons: StatusReason[]) => {
      h.view = { ...h.view, health: reasons.length === 0 ? 'ok' : 'error', reasons };
    };
    const silentOf = (channel: 'email' | 'ha') => h.store.told(channel).map((row) => [row.key, row.silent]);
    const freshOf = () => h.take().map((m) => [m.channel, m.fresh, m.done]);
    /** The night: the run checks the box at its start, does not reach it, and Fotos fails there. */
    async function failedAtNight(): Promise<void> {
      notReached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
    }
    /** 30 minutes later the second check does not reach it either; the reason stands and is confirmed ten minutes on. */
    async function stillUnreachable(...others: StatusReason[]): Promise<void> {
      later(30 * MIN);
      notReached();
      state(...others, boxUnreachable);
      await h.notifier.evaluate(h.clock, 'regular');
      later(15 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
    }

    it('failed, then target_unreachable 45 minutes later: one message, the second quiet, one Erledigt when the next run backs up', async () => {
      await started();
      await failedAtNight();
      expect(freshOf()).toEqual([['email', [boxFailed.key], []], ['ha', [boxFailed.key], []]]);
      await stillUnreachable(boxFailed);
      expect(h.take()).toEqual([]);
      for (const channel of ['email', 'ha'] as const) {
        expect(silentOf(channel), channel).toEqual([[boxFailed.key, false], [boxUnreachable.key, true]].sort());
      }
      // Hours of regular evaluations: the quiet reason is told, so it never comes later either.
      await h.advance(3 * 60 * MIN);
      expect(h.take()).toEqual([]);
      // The next night the run reaches the box and backs Fotos up: one Erledigt, the one of the loud reason.
      later(DAY);
      reached();
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [], [boxFailed.key]], ['ha', [], [boxFailed.key]]]);
      expect(h.store.told('email')).toEqual([]);
      expect(h.store.told('ha')).toEqual([]);
    });

    it('failed, then the daily check reaches the target before the next run: no Erledigt at the check, the Erledigt at the next run that backs up', async () => {
      await started();
      await failedAtNight();
      h.take();
      await stillUnreachable(boxFailed);
      expect(h.take()).toEqual([]);
      // At noon the daily check reaches the box: target_unreachable goes (twice missed, ten minutes apart), Fotos still
      // stands as failed until a run backs it up.
      later(8 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(h.take()).toEqual([]);
      expect(silentOf('email')).toEqual([[boxFailed.key, false]]);
      // The next run backs Fotos up.
      later(DAY);
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [], [boxFailed.key]], ['ha', [], [boxFailed.key]]]);
    });

    it('target_unreachable first, then failed of an entry there: failed is quiet; Erledigt says the target is reachable again', async () => {
      h.close();
      h = new Harness({ compose: 'real' });
      nas = h.targets.add({ name: 'NAS', kind: 'local', location: path.join(h.dir, 'nas'), repoId: 'r1' }).id;
      box = h.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'r-box' }).id;
      fotos = h.items.addFolder(path.join(h.dir, 'Fotos'), [], [nas, box]).id;
      boxFailed = reason('failed', { itemId: fotos, item: 'Fotos', targetId: box, target: 'Storage Box', copy: false });
      boxUnreachable = reason('target_unreachable', { targetId: box, target: 'Storage Box', days: 0 });
      h.store.saveChannel('email', EMAIL, null);
      h.store.markRunsNotified(h.store.unnotifiedRuns(), T0.toISOString());
      await started();
      // The daily check at noon does not reach the box, nor 30 minutes later: „nicht erreichbar".
      notReached();
      await stillUnreachable();
      let rows = h.store.outbox();
      h.db.prepare('delete from notify_outbox').run();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.body).toContain(`Fehler:\n– ${notifyTexts.reason(boxUnreachable, h.clock)}`);
      // In the night Fotos fails there: no second message.
      later(12 * 60 * MIN);
      notReached();
      state(boxUnreachable, boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(h.store.outbox()).toEqual([]);
      expect(silentOf('email')).toEqual([[boxFailed.key, true], [boxUnreachable.key, false]]);
      // The next check reaches the box: „Erledigt: Storage Box ist wieder erreichbar." while Fotos still stands.
      later(8 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      rows = h.store.outbox();
      h.db.prepare('delete from notify_outbox').run();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.body).toContain('Erledigt:\n– Storage Box ist wieder erreichbar.');
      expect(rows[0]!.body).not.toContain('Fotos');
      // The next run backs Fotos up: the quiet reason goes without a word.
      later(DAY);
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(h.store.outbox()).toEqual([]);
      expect(h.store.told('email')).toEqual([]);
    });

    it('two channels, only one told failed: the other gets target_unreachable loud', async () => {
      // Home Assistant had errors unticked when Fotos failed (ticked again by hand in the store, without a ground state).
      h.store.setChoices('ha', { onErrors: false });
      await started();
      await failedAtNight();
      expect(freshOf()).toEqual([['email', [boxFailed.key], []]]);
      later(30 * MIN);
      notReached();
      state(boxFailed, boxUnreachable);
      await h.notifier.evaluate(h.clock, 'regular');
      h.store.setChoices('ha', { onErrors: true });
      later(15 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      // E-mail told failed: quiet there. Home Assistant told nothing: both lines, loud, in one message.
      expect(freshOf()).toEqual([['ha', [boxFailed.key, boxUnreachable.key], []]]);
      expect(silentOf('email')).toEqual([[boxFailed.key, false], [boxUnreachable.key, true]]);
      expect(silentOf('ha')).toEqual([[boxFailed.key, false], [boxUnreachable.key, false]]);
    });

    it('failed told before unreachable_since: both are loud', async () => {
      await started();
      // Fotos failed at the box for another reason, an hour before the box became unreachable (QD2).
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [boxFailed.key], []], ['ha', [boxFailed.key], []]]);
      later(60 * MIN);
      notReached();
      await stillUnreachable(boxFailed);
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      expect(silentOf('email')).toEqual([[boxFailed.key, false], [boxUnreachable.key, false]]);
    });

    it('failed at another target does not quiet target_unreachable of this one', async () => {
      await started();
      // Fotos failed at the NAS in the night; the box became unreachable at the same time.
      notReached();
      state(failed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [failed.key], []], ['ha', [failed.key], []]]);
      await stillUnreachable(failed);
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      expect(silentOf('ha')).toEqual([[failed.key, false], [boxUnreachable.key, false]].sort());
    });

    it('failed and target_unreachable fresh in one evaluation: one message with both lines', async () => {
      await started();
      // Two checks 30 minutes apart did not reach the box; the reason was seen once when the night run fails there.
      notReached();
      later(30 * MIN);
      notReached();
      state(boxUnreachable);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(h.take()).toEqual([]);
      later(10 * MIN);
      state(boxUnreachable, boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([
        ['email', [boxUnreachable.key, boxFailed.key], []], ['ha', [boxUnreachable.key, boxFailed.key], []],
      ]);
      expect(silentOf('email')).toEqual([[boxFailed.key, false], [boxUnreachable.key, false]]);
    });

    it('tellAtCap: failed is quiet when target_unreachable was told', async () => {
      await started();
      notReached();
      await stillUnreachable();
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      // A long night: a run still works 30 minutes after the first end. Fotos failed at the box and at the NAS.
      h.quiet = false;
      state(boxUnreachable, boxFailed, failed);
      h.finishRun('backup', 'error');
      await h.advance(30 * MIN + 5 * SECOND);
      expect(freshOf()).toEqual([['email', [failed.key], []], ['ha', [failed.key], []]]);
      expect(silentOf('email')).toEqual([[boxFailed.key, true], [failed.key, false], [boxUnreachable.key, false]].sort());
      // Once nothing works, the evaluation after the runs tells nothing more.
      h.quiet = true;
      await h.advance(30 * MIN);
      expect(h.take()).toEqual([]);
    });

    it('a quiet row never gets an Erledigt', async () => {
      await started();
      await failedAtNight();
      h.take();
      await stillUnreachable(boxFailed);
      // The box is reached again while Fotos still stands: target_unreachable goes, and „wieder erreichbar" would be true,
      // but it was never said.
      later(60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(h.take()).toEqual([]);
      // QD4: Fotos is switched off before a run backs it up: the loud reason goes without an Erledigt, so this outage gets none.
      h.items.update(fotos, { enabled: false });
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(h.take()).toEqual([]);
      expect(h.store.told('email')).toEqual([]);
    });

    it('after the Erledigt a new outage of the same target is loud again', async () => {
      await started();
      // The first outage: one message, one Erledigt.
      await failedAtNight();
      await stillUnreachable(boxFailed);
      later(DAY);
      reached();
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([
        ['email', [boxFailed.key], []], ['ha', [boxFailed.key], []], ['email', [], [boxFailed.key]], ['ha', [], [boxFailed.key]],
      ]);
      // The next outage: again one message, and its target_unreachable quiet again.
      later(DAY);
      await failedAtNight();
      await stillUnreachable(boxFailed);
      expect(freshOf()).toEqual([['email', [boxFailed.key], []], ['ha', [boxFailed.key], []]]);
      // The check reaches the box (no Erledigt), and before the next run it is gone again: a new outage, begun after
      // failed was told, is loud.
      later(8 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(h.take()).toEqual([]);
      later(60 * MIN);
      notReached();
      await stillUnreachable(boxFailed);
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      // The reverse order: after „wieder erreichbar" the failed told quietly quiets nothing; the next outage is loud.
      later(8 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(freshOf()).toEqual([['email', [], [boxUnreachable.key]], ['ha', [], [boxUnreachable.key]]]);
      later(DAY);
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [], [boxFailed.key]], ['ha', [], [boxFailed.key]]]);
      notReached();
      await stillUnreachable();
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      later(12 * 60 * MIN);
      notReached();
      state(boxUnreachable, boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(h.take()).toEqual([]);
      later(8 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(freshOf()).toEqual([['email', [], [boxUnreachable.key]], ['ha', [], [boxUnreachable.key]]]);
      later(60 * MIN);
      notReached();
      await stillUnreachable(boxFailed);
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
    });

    it('the box and open of later messages show the quiet reason', async () => {
      h.close();
      h = new Harness({ compose: 'real' });
      nas = h.targets.add({ name: 'NAS', kind: 'local', location: path.join(h.dir, 'nas'), repoId: 'r1' }).id;
      box = h.targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'r-box' }).id;
      fotos = h.items.addFolder(path.join(h.dir, 'Fotos'), [], [nas, box]).id;
      boxFailed = reason('failed', { itemId: fotos, item: 'Fotos', targetId: box, target: 'Storage Box', copy: false });
      boxUnreachable = reason('target_unreachable', { targetId: box, target: 'Storage Box', days: 0 });
      h.store.saveChannel('email', EMAIL, null);
      h.store.markRunsNotified(h.store.unnotifiedRuns(), T0.toISOString());
      await started();
      await failedAtNight();
      h.db.prepare('delete from notify_outbox').run();
      await stillUnreachable(boxFailed);
      expect(h.store.outbox()).toEqual([]);
      // The box on the page is the state itself: the notifier reads it and never takes a reason out.
      expect(h.view.reasons.map((r) => r.key)).toEqual([boxFailed.key, boxUnreachable.key]);
      // A later message (Docker is not reachable) counts the quiet reason among the open ones.
      const docker = reason('docker_unreachable', {});
      state(boxFailed, boxUnreachable, docker);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      const rows = h.store.outbox();
      h.db.prepare('delete from notify_outbox').run();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.body).toContain(`Fehler:\n– ${notifyTexts.reason(docker, h.clock)}`);
      expect(rows[0]!.body).not.toContain(notifyTexts.reason(boxUnreachable, h.clock));
      expect(rows[0]!.body).toContain('Stand jetzt: 3 Fehler offen.');
      // The weekly overview on Monday at 08:00 names it among the open reasons, as any other.
      h.clock = new Date(2026, 11, 14, 7, 59, 40);
      await h.advance(30 * SECOND);
      const weekly = h.store.outbox().filter((row) => row.kind === 'weekly');
      expect(weekly).toHaveLength(1);
      expect(weekly[0]!.body).toContain(notifyTexts.reason(boxUnreachable, h.clock));
      expect(weekly[0]!.body).toContain(notifyTexts.reason(boxFailed, h.clock));
    });

    it('a channel switched on between the two messages gets neither; it gets the one Erledigt', async () => {
      h.store.setChoices('ha', { enabled: false });
      await started();
      await failedAtNight();
      expect(freshOf()).toEqual([['email', [boxFailed.key], []]]);
      // Ten minutes later the owner switches Home Assistant on: what stands is told without being sent (Design 7.6).
      later(10 * MIN);
      const before = h.store.channel('ha')!.choices;
      await h.notifier.choicesChanged('ha', before, { ...before, enabled: true }, h.clock);
      h.store.setChoices('ha', { enabled: true });
      await stillUnreachable(boxFailed);
      expect(h.take()).toEqual([]);
      expect(silentOf('ha')).toEqual([[boxFailed.key, false], [boxUnreachable.key, true]]);
      later(DAY);
      reached();
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [], [boxFailed.key]], ['ha', [], [boxFailed.key]]]);
    });

    // Review R3, I1: the outage ended (and was said to have ended), the failure of the entry did not.
    it('a quiet failed that outlives its outage is said once at the next run end, then Erledigt when it backs up', async () => {
      await started();
      // 1. The daily check does not reach the box, nor 30 minutes later: „nicht erreichbar".
      notReached();
      await stillUnreachable();
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      // 2. In the night Fotos fails there: quiet.
      later(12 * 60 * MIN);
      notReached();
      state(boxUnreachable, boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(h.take()).toEqual([]);
      // 3. The check at noon reaches the box: only „Erledigt: Storage Box ist wieder erreichbar.", nothing of Fotos.
      later(12 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(freshOf()).toEqual([['email', [], [boxUnreachable.key]], ['ha', [], [boxUnreachable.key]]]);
      // Regular evaluations say nothing about Fotos either.
      later(60 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(h.take()).toEqual([]);
      // 4. The next night the run reaches the box, but Fotos fails again: its line goes out once, and its row is loud.
      later(12 * 60 * MIN);
      reached();
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [boxFailed.key], []], ['ha', [boxFailed.key], []]]);
      expect(silentOf('email')).toEqual([[boxFailed.key, false]]);
      expect(h.store.told('email')[0]!.toldAt).toBe(h.clock.toISOString());
      // The next failed run says nothing more.
      later(DAY);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(h.take()).toEqual([]);
      // The run that backs Fotos up says „Erledigt".
      later(DAY);
      state();
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [], [boxFailed.key]], ['ha', [], [boxFailed.key]]]);
    });

    // Review R3, M3: the reason for being quiet is gone, the outage is not.
    it('a quiet target_unreachable whose failed is gone while the target stays down is said once, then its Erledigt', async () => {
      await started();
      await failedAtNight();
      expect(freshOf()).toEqual([['email', [boxFailed.key], []], ['ha', [boxFailed.key], []]]);
      await stillUnreachable(boxFailed);
      expect(h.take()).toEqual([]);
      // The owner switches Fotos off while the box stays down: „nicht erreichbar" goes out now, once.
      later(60 * MIN);
      h.items.update(fotos, { enabled: false });
      state(boxUnreachable);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
      expect(silentOf('email')).toEqual([[boxFailed.key, false], [boxUnreachable.key, false]]);
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      await h.advance(3 * 60 * MIN);
      expect(h.take()).toEqual([]);
      // The box is back: its „Erledigt".
      reached();
      state();
      await h.notifier.evaluate(h.clock, 'regular');
      later(10 * MIN);
      await h.notifier.evaluate(h.clock, 'regular');
      expect(freshOf()).toEqual([['email', [], [boxUnreachable.key]], ['ha', [], [boxUnreachable.key]]]);
    });

    // Review R3, M2: ticking a level must not make an old failed look like part of a new outage (QD2).
    it('a ground state keeps the time of an old told row: a new outage after an old failed is loud', async () => {
      h.store.setChoices('email', { onWarnings: false });
      await started();
      // Three days ago Fotos failed at the box for another reason; it was told then.
      state(boxFailed);
      await h.notifier.evaluate(h.clock, 'run_end');
      expect(freshOf()).toEqual([['email', [boxFailed.key], []], ['ha', [boxFailed.key], []]]);
      const toldThen = h.store.told('email')[0]!.toldAt;
      // Today the first check misses the box; 15 minutes later the owner ticks „Warnungen" for e-mail.
      later(3 * DAY);
      notReached();
      later(15 * MIN);
      const before = h.store.channel('email')!.choices;
      await h.notifier.choicesChanged('email', before, { ...before, onWarnings: true }, h.clock);
      h.store.setChoices('email', { onWarnings: true });
      expect(h.store.told('email')).toEqual([{ key: boxFailed.key, level: 'error', toldAt: toldThen, silent: false }]);
      await stillUnreachable(boxFailed);
      expect(freshOf()).toEqual([['email', [boxUnreachable.key], []], ['ha', [boxUnreachable.key], []]]);
    });
  });
});
