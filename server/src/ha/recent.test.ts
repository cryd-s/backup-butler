import { describe, expect, it } from 'vitest';
import type { RunKind, RunScope, RunTrigger } from '../api-types.ts';
import type { StoredRunSummary } from '../store/runs.ts';
import { composeHaRuns, whatOf, type DoneStep } from './recent.ts';

const run = (over: Partial<StoredRunSummary> = {}): StoredRunSummary => ({
  id: 'r1', kind: 'backup', trigger: 'manual', scope: { kind: 'all' }, queuedAt: '2026-12-19T02:00:00.000Z',
  startedAt: '2026-12-19T02:00:01.000Z', finishedAt: '2026-12-19T02:10:00.000Z', result: 'ok', newBytes: 1000, itemCount: 2,
  areas: ['folders'], ...over,
});
const done = (entry: string, targetName: unknown, newBytes: unknown): DoneStep => ({ entry, data: { targetName, newBytes } as DoneStep['data'] });

describe('whatOf', () => {
  const what = (kind: RunKind, trigger: RunTrigger, scope: RunScope, scopeName: string | null, lang: 'de' | 'en' = 'de') =>
    whatOf(run({ kind, trigger, scope }), scopeName, lang);

  it('names a backup by its destination or folder, "alles" for everything, an area by its word', () => {
    expect(what('backup', 'schedule', { kind: 'target', targetId: 't' }, 'Lokale Platte')).toBe('Lokale Platte');
    expect(what('backup', 'manual', { kind: 'item', itemId: 'i' }, 'Dokumente')).toBe('Dokumente');
    expect(what('backup', 'manual', { kind: 'all' }, null)).toBe('alles');
    expect(what('backup', 'manual', { kind: 'all' }, null, 'en')).toBe('everything');
    expect(what('backup', 'manual', { kind: 'area', area: 'docker' }, null)).toBe('Docker');
    expect(what('backup', 'manual', { kind: 'area', area: 'folders' }, null, 'en')).toBe('Folders');
  });

  it('falls back to who started it when the name is gone, and names a resumed upload by its own words', () => {
    expect(what('backup', 'schedule', { kind: 'item', itemId: 'i' }, null)).toBe('Zeitplan');
    expect(what('backup', 'resume', { kind: 'all' }, null)).toBe('Hochladen fortgesetzt');
    expect(what('backup', 'manual', { kind: 'target', targetId: 't' }, null, 'en')).toBe('Manually');
  });

  it('names the other kinds by their word, some with the folder', () => {
    expect(what('check', 'manual', { kind: 'target', targetId: 't' }, 'OneDrive')).toBe('Prüfen');
    expect(what('prune', 'schedule', { kind: 'target', targetId: 't' }, 'OneDrive', 'en')).toBe('Clean up');
    expect(what('restore', 'manual', { kind: 'item', itemId: 'i' }, 'Fotos')).toBe('Wiederherstellen · Fotos');
    expect(what('delete_states', 'manual', { kind: 'item', itemId: 'i' }, 'Fotos', 'en')).toBe('Delete versions · Fotos');
    expect(what('download', 'manual', { kind: 'item', itemId: 'i' }, null)).toBe('Herunterladen');
  });
});

describe('composeHaRuns', () => {
  it('keeps the harmless facts of a run and nothing else', () => {
    const [one] = composeHaRuns([run()], new Map(), new Map(), 'de');
    expect(one).toEqual({
      kind: 'backup', trigger: 'manual', what: 'alles', areas: ['folders'], startedAt: '2026-12-19T02:00:01.000Z',
      finishedAt: '2026-12-19T02:10:00.000Z', result: 'ok', newBytes: 1000, itemCount: 2, done: [], more: 0,
    });
    expect(Object.keys(one!)).not.toContain('id');
    expect(Object.keys(one!)).not.toContain('scope');
  });

  it('lists the finished backups of a backup run, in order, with name, destination and bytes', () => {
    const steps = new Map([['r1', [done('Nextcloud', 'Lokale Platte', 120), done('Paperless', 'OneDrive', 0)]]]);
    const [one] = composeHaRuns([run()], steps, new Map(), 'de');
    expect(one!.done).toEqual([
      { entry: 'Nextcloud', destination: 'Lokale Platte', newBytes: 120 },
      { entry: 'Paperless', destination: 'OneDrive', newBytes: 0 },
    ]);
    expect(one!.more).toBe(0);
  });

  it('is tolerant of a step with odd data: no destination, no bytes', () => {
    const steps = new Map([['r1', [done('A', 5, 'viel'), done('B', null, null), { entry: null, data: {} }]]]);
    const [one] = composeHaRuns([run()], steps, new Map(), 'de');
    expect(one!.done).toEqual([
      { entry: 'A', destination: null, newBytes: null },
      { entry: 'B', destination: null, newBytes: null },
    ]);
  });

  it('lists at most 30 and counts the rest', () => {
    const many = Array.from({ length: 45 }, (_, n) => done(`E${n}`, 'T', n));
    const [one] = composeHaRuns([run()], new Map([['r1', many]]), new Map(), 'de');
    expect(one!.done).toHaveLength(30);
    expect(one!.done[29]!.entry).toBe('E29');
    expect(one!.more).toBe(15);
  });

  it('gives steps to backup runs only', () => {
    const steps = new Map([['r1', [done('A', 'T', 1)]]]);
    const [one] = composeHaRuns([run({ kind: 'check' })], steps, new Map(), 'de');
    expect(one!.done).toEqual([]);
    expect(one!.more).toBe(0);
  });

  it('leaves out the notifications and keeps the order', () => {
    const runs = [run({ id: 'a' }), run({ id: 'n', kind: 'notify' }), run({ id: 'b', result: 'error' })];
    expect(composeHaRuns(runs, new Map(), new Map(), 'de').map((r) => r.result)).toEqual(['ok', 'error']);
  });

  it('takes the scope name given for the run, in the language given', () => {
    const r = run({ scope: { kind: 'target', targetId: 't' } });
    expect(composeHaRuns([r], new Map(), new Map([['r1', 'OneDrive']]), 'en')[0]!.what).toBe('OneDrive');
  });
});
