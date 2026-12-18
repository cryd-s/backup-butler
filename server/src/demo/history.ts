import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RunResult, RunStep } from '../api-types.ts';
import { localDay, midnightBefore } from '../overview/days.ts';
import { inSavepoint } from '../store/db.ts';

// Etappe 11 (T7.6, L6, L7): the invented history of the demo, so that the calendar of the last four weeks and the curve of
// the protected amount have something to show. main.ts calls it only with DEMO and DEMO_HISTORY; nothing else does. It
// names no target, no entry and no address: at the start there is no target yet.

/** The results of the days today−27 … today−1 that are not ok; today−16 has no run at all, today−9 two (L1). */
const NOT_OK: ReadonlyMap<number, RunResult> = new Map([[20, 'warning'], [12, 'warning'], [6, 'error'], [15, 'interrupted']]);
const NO_RUN = 16;
const TWO_RUNS = 9;

/**
 * The one step without an entry that gives a run that is not ok its word in the log. A warning: more_unreadable with a
 * count (the code a backup writes for files it could not read); its data needs no entry and no target.
 */
const STEP_OF: Readonly<Record<'warning' | 'error' | 'interrupted', Omit<RunStep, 'at'>>> = {
  warning: { itemName: null, level: 'warning', code: 'more_unreadable', data: { count: 3 }, detail: null },
  error: { itemName: null, level: 'error', code: 'backup_failed', data: { reason: 'other' }, detail: null },
  // As queue.endUnstarted writes it.
  interrupted: { itemName: null, level: 'warning', code: 'interrupted', data: {}, detail: null },
};

/**
 * The amount of day d (0: today−29, the oldest, … 28: today−1): from 140_000 up to 202_720 bytes. The filled demo
 * (two folders, the container, the VM, one backup) protects 205_370 bytes today, measured on 13.12.2026 with schau.mjs in
 * two fresh runs; the last invented day lies just below it, so that today's real value continues the curve (F3).
 */
export function demoAmount(d: number): number {
  return 140_000 + d * d * 80;
}

/** `back` calendar days before today at hour:minute, local time. */
function localAt(now: Date, back: number, hour: number, minute: number): Date {
  const at = midnightBefore(now, back);
  at.setHours(hour, minute, 0, 0);
  return at;
}

/**
 * Schreibt die Vorgeschichte (T7.6), wenn es keinen Lauf kind 'backup' vor heute gibt; true, wenn sie geschrieben hat.
 * Runs for today−27 … today−1 at 03:00 (ended 03:04), each marked as notified; the amount for today−29 … today−1. All of
 * it in one step: written whole, or not at all.
 */
export function writeDemoHistory(db: DatabaseSync, now: Date): boolean {
  const today = midnightBefore(now, 0).toISOString();
  const before = db.prepare("select 1 as found from runs where kind = 'backup' and queued_at < ? limit 1").get(today);
  if (before !== undefined) return false;
  inSavepoint(db, 'demo_history', () => {
    const run = db.prepare(
      `insert into runs (id, kind, trigger, scope, queued_at, started_at, finished_at, result, new_bytes, item_count, areas)
       values (?, 'backup', 'schedule', '{"kind":"all"}', ?, ?, ?, ?, 0, 0, '[]')`,
    );
    const step = db.prepare('insert into run_steps (run_id, at, item_name, level, code, data, detail) values (?, ?, ?, ?, ?, ?, ?)');
    const notified = db.prepare('insert into notify_runs (run_id, at) values (?, ?)');
    const told = now.toISOString();
    const add = (back: number, hour: number, result: RunResult): void => {
      const id = randomUUID();
      const start = localAt(now, back, hour, 0).toISOString();
      const end = localAt(now, back, hour, 4).toISOString();
      run.run(id, start, start, end, result);
      if (result === 'warning' || result === 'error' || result === 'interrupted') {
        const { itemName, level, code, data, detail } = STEP_OF[result];
        step.run(id, end, itemName, level, code, JSON.stringify(data), detail);
      }
      notified.run(id, told);
    };
    for (let back = 27; back >= 1; back--) {
      if (back === NO_RUN) continue;
      if (back === TWO_RUNS) {
        add(back, 3, 'interrupted');
        add(back, 9, 'ok');
        continue;
      }
      add(back, 3, NOT_OK.get(back) ?? 'ok');
    }
    const amount = db.prepare('insert into protected_days (day, bytes, at) values (?, ?, ?) on conflict (day) do nothing');
    for (let d = 0; d <= 28; d++) {
      const back = 29 - d;
      amount.run(localDay(localAt(now, back, 0, 0)), demoAmount(d), localAt(now, back, 3, 4).toISOString());
    }
  });
  return true;
}
