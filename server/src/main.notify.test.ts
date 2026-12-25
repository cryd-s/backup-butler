import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from './main.ts';

// The wiring of „Benachrichtigungen" in main.ts (Etappe 6, Aufgabe 2d): the notifier and the outbox the app makes, the
// routes under /api/notify, and the end of both when the app stops. main.test.ts belongs to the state of the server.

/** The real classes, which also record what the app's own construction gives them and how often they start and stop. */
const made = vi.hoisted(() => ({
  notifiers: [] as { deps: Record<string, unknown>; started: number; stopped: number }[],
  outboxes: [] as { started: number; stopped: number }[],
}));
vi.mock('./notify/notifier.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./notify/notifier.ts')>();
  class Recording extends actual.Notifier {
    private readonly record: { deps: Record<string, unknown>; started: number; stopped: number };
    constructor(deps: ConstructorParameters<typeof actual.Notifier>[0]) {
      super(deps);
      this.record = { deps: deps as unknown as Record<string, unknown>, started: 0, stopped: 0 };
      made.notifiers.push(this.record);
    }
    override start(): void {
      this.record.started += 1;
      super.start();
    }
    override stop(): void {
      this.record.stopped += 1;
      super.stop();
    }
  }
  return { ...actual, Notifier: Recording };
});
vi.mock('./notify/outbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./notify/outbox.ts')>();
  class Recording extends actual.Outbox {
    private readonly record = { started: 0, stopped: 0 };
    constructor(deps: ConstructorParameters<typeof actual.Outbox>[0]) {
      super(deps);
      made.outboxes.push(this.record);
    }
    override start(): void {
      this.record.started += 1;
      super.start();
    }
    override stop(): void {
      this.record.stopped += 1;
      super.stop();
    }
  }
  return { ...actual, Outbox: Recording };
});

describe('main: Benachrichtigungen', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-main-notify-'));
    made.notifiers.length = 0;
    made.outboxes.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('the started app answers GET /api/notify and stops the notifier on shutdown', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const began = Date.now();
    const s = await start({ PORT: '0', CONFIG_DIR: tmp, RESTIC_BIN: path.join(tmp, 'restic-gibt-es-nicht') });
    const started = Date.now();
    let closed = false;
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const code = logged.mock.calls.map(([line]) => String(line)).find((line) => line.startsWith('Code für das Anlegen des Kontos'))!.slice(-9);
      const created = await fetch(`${base}/api/setup/account`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ub-request': '1' },
        body: JSON.stringify({ username: 'chef', password: 'langes-passwort-1', code }),
      });
      expect(created.status).toBe(201);
      const cookie = created.headers.get('set-cookie')!.split(';', 1)[0]!;
      const res = await fetch(`${base}/api/notify`, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ email: null, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: false });

      // One notifier and one outbox, both started after the scheduler; the notifier reads the state through the
      // overview and is quiet only when the queue is idle and the crash list empty.
      expect(made.notifiers).toHaveLength(1);
      expect(made.outboxes).toHaveLength(1);
      expect(made.notifiers[0]).toMatchObject({ started: 1, stopped: 0 });
      expect(made.outboxes[0]).toMatchObject({ started: 1, stopped: 0 });
      const deps = made.notifiers[0]!.deps;
      expect(typeof (deps.status as { get?: unknown }).get).toBe('function');
      expect((deps.quiet as () => boolean)()).toBe(true);
      expect(deps.serverName).toBe('unraid');
      // The beginning of the start: a run „Wiederanlauf" queued from then until the notifier starts is the start's own.
      const appStartedAt = (deps.appStartedAt as Date).getTime();
      expect(appStartedAt).toBeGreaterThanOrEqual(began);
      expect(appStartedAt).toBeLessThanOrEqual(started);

      await s.close();
      closed = true;
      expect(made.notifiers[0]).toMatchObject({ started: 1, stopped: 1 });
      expect(made.outboxes[0]).toMatchObject({ started: 1, stopped: 1 });
    } finally {
      if (!closed) await s.close();
    }
  });
});
