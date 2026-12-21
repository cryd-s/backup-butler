import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AreaKind, HaRun, Overview, OverviewPair, StatusReason } from '../api-types.ts';
import { HA_REASONS_MAX } from '../limits.ts';
import { composeHaStatus, haAppId, type HaFacts } from './status.ts';

const NOW = new Date('2026-12-19T12:00:00.000Z');
const FACTS: HaFacts = { appId: 'id', version: '1.0.0', server: 'Tower', language: 'de', now: NOW };

function pair(targetId: string, over: Partial<OverviewPair> = {}): OverviewPair {
  return {
    targetId, targetName: targetId.toUpperCase(), kind: 'local', state: 'ok', lastSuccessAt: null, nextDueAt: null,
    overdueDays: null, upload: null, copiedFrom: null, ...over,
  };
}

interface ItemInit { id: string; enabled?: boolean; pairs?: OverviewPair[]; hidden?: boolean }

/** An overview with the three areas; items go to the area named, the destinations are listed as given. */
function overviewOf(
  items: Partial<Record<AreaKind, ItemInit[]>>, targets: string[], reasons: StatusReason[] = [],
  areaTargets: { id: string; nextDueAt: string | null }[] = [],
): Overview {
  const area = (kind: AreaKind) => ({
    kind,
    targets: areaTargets,
    items: (items[kind] ?? []).map((item) => ({
      id: item.id, name: item.id, enabled: item.enabled ?? true, sizeBytes: null, lastBackupAt: null,
      path: '/mnt/user/geheim', pairs: item.pairs ?? [],
      ...(item.hidden === undefined ? {} : kind === 'vms' ? { vm: { hidden: item.hidden } } : { container: { hidden: item.hidden } }),
    })),
  });
  return {
    status: {
      health: 'ok', lastBackupAt: null, nextBackupAt: null, nextBackupTarget: null, protectedBytes: 0, reasons,
    },
    areas: [area('folders'), area('docker'), area('vms')],
    running: null,
    targets: targets.map((id) => ({ id, name: id.toUpperCase(), kind: 'local', usedBytes: null, freeBytes: null, totalBytes: null })),
  } as unknown as Overview;
}

const reason = (over: object): StatusReason =>
  ({ key: 'k', level: 'warning', notify: true, code: 'overdue', itemId: 'a', item: 'a', targetId: 't1', target: 'T1', days: 3, ...over }) as StatusReason;

const entryOf = (overview: Overview, id: string) => composeHaStatus(overview, FACTS).entries.find((e) => e.id === id)!;

describe('haAppId', () => {
  it('is 32 hex characters of the hash and not the install id', () => {
    const id = haAppId('install-1');
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toContain('install');
    expect(haAppId('install-2')).not.toBe(id);
    expect(haAppId('install-1')).toBe(id);
  });
});

describe('recent', () => {
  it('is empty without runs given, and tells the runs given as they are', () => {
    expect(composeHaStatus(overviewOf({}, []), FACTS).recent).toEqual([]);
    const run: HaRun = {
      kind: 'backup', trigger: 'manual', what: 'alles', areas: ['folders'], startedAt: null, finishedAt: null, result: 'ok',
      newBytes: 1, itemCount: 1, done: [], more: 0,
    };
    expect(composeHaStatus(overviewOf({}, []), { ...FACTS, recent: [run] }).recent).toEqual([run]);
  });
});

describe('entries', () => {
  it('lists folders, docker, vms in order and never the path', () => {
    const status = composeHaStatus(overviewOf({ vms: [{ id: 'v' }], folders: [{ id: 'f' }], docker: [{ id: 'd' }] }, []), FACTS);
    expect(status.entries.map((e) => [e.id, e.kind])).toEqual([['f', 'folders'], ['d', 'docker'], ['v', 'vms']]);
    expect(JSON.stringify(status)).not.toContain('geheim');
  });

  it('leaves out the containers and VMs the owner hid, and keeps those not hidden', () => {
    const status = composeHaStatus(overviewOf({
      folders: [{ id: 'f' }],
      docker: [{ id: 'd1', hidden: true, enabled: false }, { id: 'd2', hidden: false, enabled: false }, { id: 'd3' }],
      vms: [{ id: 'v1', hidden: true, enabled: false }, { id: 'v2', hidden: false }],
    }, []), FACTS);
    expect(status.entries.map((e) => e.id)).toEqual(['f', 'd2', 'd3', 'v2']);
  });

  it('maps the pair states to the level of a copy', () => {
    const states: [OverviewPair['state'], string][] = [
      ['ok', 'ok'], ['waiting', 'waiting'], ['first_upload', 'waiting'], ['first_upload_paused', 'waiting'], ['failed', 'error'],
      ['overdue', 'warning'], ['unreadable', 'warning'], ['first_upload_stalled', 'warning'], ['usb_missing', 'warning'],
      ['never', 'warning'], ['warning', 'warning'],
    ];
    for (const [state, level] of states) {
      const o = overviewOf({ folders: [{ id: 'a', pairs: [pair('t1', { state })] }] }, ['t1']);
      expect(entryOf(o, 'a').copies[0]!.level, state).toBe(level);
    }
  });

  it('lets a reason naming the entry and the destination decide the copy, and a note count for nothing', () => {
    const pairs = [pair('t1', { state: 'failed' }), pair('t2')];
    const o = (r: StatusReason) => overviewOf({ folders: [{ id: 'a', pairs }] }, ['t1', 't2'], [r]);
    expect(entryOf(o(reason({ level: 'warning' })), 'a').copies.map((c) => c.level)).toEqual(['warning', 'ok']);
    expect(entryOf(o(reason({ level: 'note' })), 'a').copies.map((c) => c.level)).toEqual(['error', 'ok']);
    // Another entry's reason does not touch it.
    expect(entryOf(o(reason({ itemId: 'b' })), 'a').copies.map((c) => c.level)).toEqual(['error', 'ok']);
  });

  it('takes the worst of the copies and the entry reasons, off when not enabled, waiting without anything', () => {
    const ok = [pair('t1'), pair('t2', { state: 'waiting' })];
    expect(entryOf(overviewOf({ folders: [{ id: 'a', pairs: ok }] }, []), 'a').level).toBe('waiting');
    expect(entryOf(overviewOf({ folders: [{ id: 'a', pairs: [pair('t1')] }] }, []), 'a').level).toBe('ok');
    const own = reason({ code: 'source_missing', targetId: undefined, level: 'error' });
    expect(entryOf(overviewOf({ folders: [{ id: 'a', pairs: [pair('t1')] }] }, [], [own]), 'a').level).toBe('error');
    expect(entryOf(overviewOf({ folders: [{ id: 'a', enabled: false, pairs: [pair('t1', { state: 'failed' })] }] }, []), 'a').level).toBe('off');
    expect(entryOf(overviewOf({ folders: [{ id: 'a' }] }, []), 'a').level).toBe('waiting');
  });
});

describe('destinations', () => {
  it('is waiting while ticking entries have no success, else ok; counts switched-on entries only', () => {
    const o = overviewOf({
      folders: [
        { id: 'a', pairs: [pair('t1', { state: 'waiting' })] },
        { id: 'b', enabled: false, pairs: [pair('t1', { lastSuccessAt: '2026-12-01T00:00:00.000Z' })] },
      ],
    }, ['t1', 't2']);
    const [t1, t2] = composeHaStatus(o, FACTS).destinations;
    expect(t1).toMatchObject({ level: 'waiting', entryCount: 1, lastSuccessAt: null });
    expect(t2).toMatchObject({ level: 'ok', entryCount: 0 });
  });

  it('takes the worst reason naming it, the newest success and the earliest due time', () => {
    const o = overviewOf(
      {
        folders: [
          { id: 'a', pairs: [pair('t1', { lastSuccessAt: '2026-12-01T00:00:00.000Z' })] },
          { id: 'b', pairs: [pair('t1', { lastSuccessAt: '2026-12-05T00:00:00.000Z' })] },
        ],
        docker: [{ id: 'c', pairs: [pair('t1', { lastSuccessAt: null })] }],
      },
      ['t1'],
      [reason({ code: 'almost_full', level: 'error', itemId: undefined })],
      [{ id: 't1', nextDueAt: '2026-12-21T00:00:00.000Z' }, { id: 't1', nextDueAt: '2026-12-20T00:00:00.000Z' }, { id: 't1', nextDueAt: null }],
    );
    expect(composeHaStatus(o, FACTS).destinations[0]).toMatchObject({
      level: 'error', lastSuccessAt: '2026-12-05T00:00:00.000Z', nextDueAt: '2026-12-20T00:00:00.000Z', entryCount: 3,
    });
  });
});

describe('the rest', () => {
  it('caps the reasons, keeps their order and writes them in the language of the app', () => {
    const many = Array.from({ length: HA_REASONS_MAX + 5 }, (_, i) => reason({ itemId: `i${i}`, item: `Eintrag${i}`, level: i === 0 ? 'error' : 'note' }));
    const de = composeHaStatus(overviewOf({}, [], many), FACTS);
    expect(de.reasons).toHaveLength(HA_REASONS_MAX);
    expect(de.reasons[0]).toEqual({ level: 'error', text: expect.stringContaining('Eintrag0') });
    expect(de.reasons[1]!.level).toBe('note');
    const en = composeHaStatus(overviewOf({}, [], many.slice(0, 1)), { ...FACTS, language: 'en' });
    expect(en.reasons[0]!.text).toMatch(/Eintrag0.*T1/);
    expect(en.reasons[0]!.text).not.toBe(de.reasons[0]!.text);
  });

  it('turns the running share into percent and names entry and destination', () => {
    const o = overviewOf({}, []);
    o.running = { id: 'r', itemName: 'Plex', itemIndex: 1, itemCount: 1, percent: 0.42, waiting: 0, targetName: 'USB' };
    expect(composeHaStatus(o, FACTS).running).toEqual({ entry: 'Plex', destination: 'USB', percent: 42 });
    o.running = { id: 'r', itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 0 };
    expect(composeHaStatus(o, FACTS).running).toEqual({ entry: null, destination: null, percent: null });
  });

  it('carries the app facts', () => {
    expect(composeHaStatus(overviewOf({}, []), FACTS)).toMatchObject({
      api: 1, app: { id: 'id', name: 'Backup Butler', version: '1.0.0', server: 'Tower', language: 'de' },
    });
  });
});

describe('the example answer', () => {
  const fixture = JSON.parse(
    fs.readFileSync(new URL('../../../homeassistant/tests/fixtures/status.json', import.meta.url), 'utf8'),
  ) as ReturnType<typeof composeHaStatus>;

  const T = (id: string, name: string, kind: string, used: number | null, free: number | null, total: number | null) =>
    ({ id, name, kind, usedBytes: used, freeBytes: free, totalBytes: total });
  const item = (id: string, name: string, enabled: boolean, sizeBytes: number | null, lastBackupAt: string | null, pairs: OverviewPair[]) =>
    ({ id, name, enabled, sizeBytes, lastBackupAt, path: '/mnt/user/' + name, pairs });
  const p = (targetId: string, targetName: string, state: OverviewPair['state'], last: string | null, due: string): OverviewPair =>
    pair(targetId, { targetName, state, lastSuccessAt: last, nextDueAt: due });
  const due = { sb: '2026-12-20T02:00:00.000Z', od: '2026-12-19T20:00:00.000Z', usb: '2026-12-19T03:30:00.000Z' };

  const overview = {
    status: {
      health: 'warning', lastBackupAt: '2026-12-19T02:12:40.000Z', nextBackupAt: '2026-12-19T20:00:00.000Z',
      nextBackupTarget: 'OneDrive', protectedBytes: 1320000000000,
      reasons: [reason({ itemId: 'item-fotos', item: 'Fotos', targetId: 'dest-onedrive', target: 'OneDrive', days: 3 })],
    },
    areas: [
      {
        kind: 'folders',
        targets: [
          { id: 'dest-storagebox', nextDueAt: due.sb }, { id: 'dest-onedrive', nextDueAt: due.od },
        ],
        items: [
          item('item-dokumente', 'Dokumente', true, 48200000000, '2026-12-19T02:12:40.000Z', [
            p('dest-storagebox', 'Storage Box', 'ok', '2026-12-19T02:12:40.000Z', due.sb),
            p('dest-onedrive', 'OneDrive', 'ok', '2026-12-18T20:05:10.000Z', due.od),
          ]),
          item('item-fotos', 'Fotos', true, 910000000000, '2026-12-19T02:10:03.000Z', [
            p('dest-storagebox', 'Storage Box', 'ok', '2026-12-19T02:10:03.000Z', due.sb),
            p('dest-onedrive', 'OneDrive', 'overdue', '2026-12-16T20:04:00.000Z', due.od),
          ]),
        ],
      },
      {
        kind: 'docker',
        targets: [{ id: 'dest-usb', nextDueAt: due.usb }],
        items: [
          item('item-plex', 'Plex', true, 21500000000, '2026-12-18T03:30:00.000Z', [p('dest-usb', 'USB-Platte', 'ok', '2026-12-18T03:30:00.000Z', due.usb)]),
          item('item-kometa', 'Kometa', true, null, null, [p('dest-usb', 'USB-Platte', 'waiting', null, due.usb)]),
        ],
      },
      { kind: 'vms', targets: [], items: [item('item-vm', 'Linux-VM', false, 64000000000, '2026-11-30T01:00:00.000Z', [])] },
    ],
    running: { id: 'r', itemName: 'Plex', itemIndex: 1, itemCount: 1, percent: 0.42, waiting: 0, targetName: 'USB-Platte' },
    targets: [
      T('dest-storagebox', 'Storage Box', 'storagebox', 612000000000, 388000000000, 1000000000000),
      T('dest-onedrive', 'OneDrive', 'onedrive', 210000000000, 814000000000, 1024000000000),
      T('dest-usb', 'USB-Platte', 'usb', 21500000000, null, null),
    ],
  } as unknown as Overview;

  it('composes exactly the example of the lead, except the sentence of the one reason', () => {
    const status = composeHaStatus(overview, {
      appId: fixture.app.id, version: '0.1.0+abc1234', server: 'Tower', language: 'de', now: NOW,
      // The runs come from the store (recent.test.ts, ha-routes.test.ts); the fixture's own are passed through.
      recent: fixture.recent,
    });
    expect(status).toEqual(fixture);
  });
});
