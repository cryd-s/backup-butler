import type { OverviewItem, OverviewPair, StatusReason } from '@api';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { containerItem } from '../test/docker-fixture.ts';
import { fixtureNow, folderItem, vmItem } from '../test/overview-fixture.ts';
import { worstPair } from './overviewParts.tsx';
import { groupsOf, itemState } from './itemState.ts';

const now = fixtureNow;
const nineHoursAgo = new Date(now.getTime() - 9 * 3_600_000).toISOString();

const pair = (state: OverviewPair['state'], partial: Partial<OverviewPair> = {}): OverviewPair => ({
  targetId: 't1', targetName: 'Lokale Platte', kind: 'local', state, lastSuccessAt: nineHoursAgo, nextDueAt: null,
  overdueDays: null, upload: null, copiedFrom: null, ...partial,
});

/** A folder backed up 9 hours ago into one target, in order. */
const backedUp = (partial: Partial<OverviewItem> = {}): OverviewItem =>
  folderItem({ id: 'f1', name: 'Fotos', lastBackupAt: nineHoursAgo, targetIds: ['t1'], pairs: [pair('ok')], ...partial });

describe('itemState', () => {
  it('1a switched off, never backed up', () => {
    const look = itemState(folderItem({ id: 'f1', name: 'Fotos', enabled: false }), false, now, true);
    expect(look).toEqual({ group: 'off', icon: 'off', say: t.overview.notBackedUp, sayClass: 'ov-never', pair: null, saysTime: false });
  });

  it('1b switched off, backed up', () => {
    // Switched off wins over a failed pair: the folder is not backed up any more.
    const look = itemState(backedUp({ enabled: false, pairs: [pair('failed')] }), false, now, true);
    expect(look).toEqual({ group: 'off', icon: 'off', say: 'vor 9 Stunden', sayClass: 'ov-never', pair: null, saysTime: true });
  });

  it('2 a failed pair', () => {
    const failed = pair('failed', { targetName: 'OneDrive' });
    const look = itemState(backedUp({ pairs: [pair('overdue', { overdueDays: 3 }), failed], sourceMissing: true }), true, now, true);
    expect(look).toEqual({
      group: 'attention', icon: 'error', say: t.overview.failedRow('OneDrive'), sayClass: 'ov-when ov-when-error', pair: failed, saysTime: false,
    });
  });

  it('3a the folder is gone', () => {
    const look = itemState(backedUp({ sourceMissing: true, pairs: [pair('overdue', { overdueDays: 3 })] }), true, now, true);
    expect(look).toEqual({
      group: 'attention', icon: 'warning', say: t.overview.sourceMissing, sayClass: 'ov-when ov-when-warning', pair: null, saysTime: false,
    });
  });

  it('3b a missing USB disk', () => {
    const missing = pair('usb_missing');
    const look = itemState(backedUp({ pairs: [missing] }), true, now, true);
    expect(look).toMatchObject({ group: 'attention', icon: 'warning', say: t.overview.usbMissingPair, pair: missing, saysTime: false });
    expect(look.sayClass).toBe('ov-when ov-when-warning');
  });

  it('3b overdue', () => {
    const overdue = pair('overdue', { targetName: 'Storage Box', overdueDays: 4 });
    const look = itemState(backedUp({ pairs: [pair('ok'), overdue] }), true, now, true);
    expect(look).toMatchObject({ group: 'attention', icon: 'warning', say: t.overview.overdueRow('Storage Box', 4), pair: overdue });
  });

  it('3b a stalled first upload', () => {
    const stalled = pair('first_upload_stalled', { targetName: 'OneDrive', lastSuccessAt: null });
    const look = itemState(backedUp({ pairs: [stalled] }), true, now, true);
    expect(look).toMatchObject({ group: 'attention', icon: 'warning', say: t.overview.stalledRow('OneDrive'), pair: stalled });
  });

  it('3b unreadable files', () => {
    const unreadable = pair('unreadable');
    const look = itemState(backedUp({ pairs: [unreadable] }), true, now, true);
    expect(look).toMatchObject({ group: 'attention', icon: 'warning', say: t.overview.incompleteRow('Lokale Platte'), pair: unreadable });
  });

  it('3c shrunk', () => {
    const look = itemState(backedUp({ lastWarning: 'shrunk' }), true, now, true);
    expect(look).toEqual({
      group: 'attention', icon: 'warning', say: t.overview.shrunk('vor 9 Stunden'), sayClass: 'ov-when ov-when-warning', pair: null, saysTime: true,
    });
    // Never backed up, a shrunk warning says nothing yet: the next rule decides.
    expect(itemState(folderItem({ id: 'f1', name: 'Fotos', lastWarning: 'shrunk', targetIds: ['t1'] }), true, now, true).group).toBe('running');
  });

  it('3d a folder without a ticked target while targets exist', () => {
    const look = itemState(backedUp({ targetIds: [], pairs: [] }), true, now, true);
    expect(look).toEqual({
      group: 'attention', icon: 'warning', say: t.overview.noTargetTickedItem, sayClass: 'ov-when ov-when-warning', pair: null, saysTime: false,
    });
  });

  it('3d not when no target exists', () => {
    const look = itemState(backedUp({ targetIds: [], pairs: [] }), true, now, false);
    expect(look).toMatchObject({ group: 'ok', icon: 'ok', say: 'vor 9 Stunden' });
  });

  it('3d a container or a VM without a ticked target, in words that fit it', () => {
    // The server says no_target for every switched-on entry without a pair, of any kind (review B1, I5).
    expect(t.overview.noTargetTickedUnit).toBe('Kein Ziel angehakt. Wähle „Wohin und wie lange“.');
    const unit = {
      group: 'attention', icon: 'warning', say: t.overview.noTargetTickedUnit, sayClass: 'ov-when ov-when-warning', pair: null, saysTime: false,
    };
    const container = containerItem('Nextcloud', { targetIds: [], pairs: [], lastBackupAt: nineHoursAgo });
    expect(itemState(container, true, now, true)).toEqual(unit);
    const vm = vmItem({ targetIds: [], pairs: [], lastBackupAt: nineHoursAgo });
    expect(itemState(vm, true, now, true)).toEqual(unit);
    // Never backed up either: still Bitte ansehen, not „wartet auf das erste Backup".
    expect(itemState(containerItem('Plex', { targetIds: [], pairs: [], lastBackupAt: null }), true, now, true)).toEqual(unit);
    // No target set up at all: no news, as for a folder.
    expect(itemState(container, true, now, false)).toMatchObject({ group: 'ok', icon: 'ok' });
  });

  it('a container whose start failed or a VM whose restore broke off keeps the shape of an error before a pair state', () => {
    const overdue = pair('overdue', { targetName: 'Storage Box', overdueDays: 4 });
    for (const item of [
      containerItem('Nextcloud', { pairs: [overdue], lastBackupAt: nineHoursAgo }, { startFailedAt: '2026-12-01T03:00:00.000Z' }),
      vmItem({ pairs: [overdue], lastBackupAt: nineHoursAgo, vm: { restoreIncompleteAt: '2026-12-01T03:00:00.000Z' } }),
      vmItem({ pairs: [overdue], lastBackupAt: nineHoursAgo, vm: { startFailedAt: '2026-12-01T03:00:00.000Z' } }),
    ]) {
      // The words of the pair as today, the shape of an error (review B1, minor 1).
      expect(itemState(item, true, now, true)).toEqual({
        group: 'attention', icon: 'error', say: t.overview.overdueRow('Storage Box', 4), sayClass: 'ov-when ov-when-error', pair: overdue, saysTime: false,
      });
    }
    // Without the mark the same pair is a warning.
    expect(itemState(containerItem('Nextcloud', { pairs: [overdue], lastBackupAt: nineHoursAgo }), true, now, true)).toMatchObject({
      icon: 'warning', sayClass: 'ov-when ov-when-warning',
    });
  });

  it('4a a first upload', () => {
    const upload = pair('first_upload', { targetName: 'Google Drive', lastSuccessAt: null });
    const look = itemState(backedUp({ pairs: [pair('ok'), upload] }), true, now, true);
    expect(look).toEqual({
      group: 'running', icon: 'run', say: t.overview.firstUploadMark('Google Drive'), sayClass: 'ov-when ov-when-run', pair: upload, saysTime: false,
    });
  });

  it('4a a paused first upload', () => {
    const paused = pair('first_upload_paused', { targetName: 'OneDrive', lastSuccessAt: null });
    const look = itemState(folderItem({ id: 'f1', name: 'Fotos', targetIds: ['t1'], pairs: [paused] }), true, now, true);
    expect(look).toMatchObject({ group: 'running', icon: 'run', say: t.overview.firstUploadMark('OneDrive'), pair: paused });
  });

  it('4a a first copy of a container', () => {
    const copy = pair('first_upload', { targetName: 'OneDrive', lastSuccessAt: null });
    const look = itemState(containerItem('Nextcloud', { pairs: [copy], lastBackupAt: nineHoursAgo }), true, now, true);
    expect(look).toMatchObject({ group: 'running', icon: 'run', say: t.copy.firstCopyMark('OneDrive'), pair: copy });
    expect(look.sayClass).toBe('ov-when ov-when-run');
  });

  it('4b never backed up', () => {
    const look = itemState(folderItem({ id: 'f1', name: 'Fotos', targetIds: ['t1'], pairs: [pair('waiting', { lastSuccessAt: null })] }), true, now, true);
    expect(look).toEqual({
      group: 'running', icon: 'run', say: t.overview.waitingFirst, sayClass: 'ov-when ov-when-run', pair: null, saysTime: false,
    });
  });

  it('5 in order', () => {
    expect(itemState(backedUp(), true, now, true)).toEqual({
      group: 'ok', icon: 'ok', say: 'vor 9 Stunden', sayClass: 'ov-when ov-when-ok', pair: null, saysTime: true,
    });
  });
});

describe('groupsOf', () => {
  const failed = (id: string) => backedUp({ id, name: id, pairs: [pair('failed')] });
  const overdue = (id: string) => backedUp({ id, name: id, pairs: [pair('overdue', { overdueDays: 2 })] });
  const ok = (id: string) => backedUp({ id, name: id });
  const off = (id: string) => backedUp({ id, name: id, enabled: false });
  const waiting = (id: string) => folderItem({ id, name: id, targetIds: ['t1'] });
  const ids = (groups: ReturnType<typeof groupsOf>) => groups.map((g) => [g.group, g.items.map((entry) => entry.item.id)]);

  it('groupsOf orders attention, running, ok, off and leaves out empty groups', () => {
    const items = [off('a'), ok('b'), waiting('c'), overdue('d'), ok('e')];
    expect(ids(groupsOf(items, (item) => item.enabled, now, true))).toEqual([
      ['attention', ['d']],
      ['running', ['c']],
      ['ok', ['b', 'e']],
      ['off', ['a']],
    ]);
    expect(ids(groupsOf([ok('b'), off('a')], (item) => item.enabled, now, true))).toEqual([
      ['ok', ['b']],
      ['off', ['a']],
    ]);
    expect(groupsOf([], (item) => item.enabled, now, true)).toEqual([]);
    // The look of each entry comes along, and `enabledOf` decides (a switch the page holds before the server answers).
    const groups = groupsOf([ok('b')], () => false, now, true);
    expect(groups[0]).toMatchObject({ group: 'off', items: [{ look: { icon: 'off', say: 'vor 9 Stunden' } }] });
  });

  it('groupsOf puts errors before warnings in attention and keeps the server order otherwise', () => {
    const items = [overdue('w1'), ok('o1'), failed('e1'), overdue('w2'), ok('o2'), failed('e2')];
    expect(ids(groupsOf(items, (item) => item.enabled, now, true))).toEqual([
      ['attention', ['e1', 'e2', 'w1', 'w2']],
      ['ok', ['o1', 'o2']],
    ]);
  });
});

describe('itemState with the new pair states', () => {
  it('never and warning go to Bitte ansehen', () => {
    const never = pair('never', { targetName: 'Hetzner', lastSuccessAt: null, overdueDays: 3 });
    expect(itemState(folderItem({ id: 'f1', name: 'Fotos', targetIds: ['t1'], pairs: [never] }), true, now, true)).toEqual({
      group: 'attention', icon: 'warning', say: t.overview.neverRow('Hetzner'), sayClass: 'ov-when ov-when-warning', pair: never, saysTime: false,
    });
    const warned = pair('warning', { targetName: 'Hetzner' });
    expect(itemState(backedUp({ pairs: [warned] }), true, now, true)).toEqual({
      group: 'attention', icon: 'warning', say: t.overview.warningRow('Hetzner'), sayClass: 'ov-when ov-when-warning', pair: warned, saysTime: false,
    });
  });

  it('names the worst pair: failed, a missing disk, overdue, never, stalled, unreadable, warning', () => {
    const states: OverviewPair['state'][] = ['warning', 'unreadable', 'first_upload_stalled', 'never', 'overdue', 'usb_missing', 'failed'];
    const order: OverviewPair['state'][] = [];
    for (let rest = [...states]; rest.length > 0; rest = rest.slice(0, -1)) {
      order.push(worstPair(rest.map((state) => pair(state, { overdueDays: 2 })))!.state);
    }
    expect(order).toEqual(['failed', 'usb_missing', 'overdue', 'never', 'first_upload_stalled', 'unreadable', 'warning']);
  });
});

describe('Kasten und Gruppen', () => {
  const iso = '2026-12-01T03:00:00.000Z';
  // Etappe 21: grown and slow say something of a backup that is in order; the entry stays where it is.
  type WithEntry = Exclude<Extract<StatusReason, { itemId: string }>['code'], 'grown' | 'slow'>;
  /** For every code of the server that names an entry: an entry of the fixtures that carries the cause of that reason. */
  const entryOf: Record<WithEntry, () => OverviewItem> = {
    vm_restore_incomplete: () => vmItem({ vm: { restoreIncompleteAt: iso } }),
    container_start_failed: () => containerItem('Nextcloud', {}, { startFailedAt: iso }),
    vm_start_failed: () => vmItem({ vm: { startFailedAt: iso } }),
    failed: () => backedUp({ pairs: [pair('failed')] }),
    never_backed_up: () => folderItem({ id: 'f1', name: 'Fotos', targetIds: ['t1'], pairs: [pair('never', { lastSuccessAt: null, overdueDays: 2 })] }),
    overdue: () => backedUp({ pairs: [pair('overdue', { overdueDays: 8 })] }),
    upload_stalled: () => backedUp({ pairs: [pair('first_upload_stalled', { lastSuccessAt: null })] }),
    container_gone: () => containerItem('Plex', {}, { state: 'gone' }),
    vm_gone: () => vmItem({ vm: { state: 'gone' } }),
    source_missing: () => backedUp({ sourceMissing: true }),
    shrunk: () => backedUp({ lastWarning: 'shrunk' }),
    unreadable: () => backedUp({ lastWarning: 'unreadable', pairs: [pair('unreadable')] }),
    pair_warning: () => backedUp({ pairs: [pair('warning')] }),
    container_paused: () => containerItem('Plex', {}, { state: 'paused' }),
    vm_paused: () => vmItem({ vm: { state: 'paused' } }),
    no_target: () => backedUp({ targetIds: [], pairs: [] }),
  };
  /** Codes whose cause another kind of entry can carry too (review B1, I5 and minor 1): one case more each. */
  const moreEntries: [string, () => OverviewItem][] = [
    ['no_target of a container', () => containerItem('Nextcloud', { targetIds: [], pairs: [] })],
    ['no_target of a VM', () => vmItem({ targetIds: [], pairs: [] })],
    ['container_start_failed with an overdue pair', () => containerItem('Nextcloud', { pairs: [pair('overdue', { overdueDays: 2 })] }, { startFailedAt: iso })],
  ];
  const allEntries = [...Object.entries(entryOf), ...moreEntries];
  /** Entries without a cause the server names: they must not stand in Bitte ansehen. */
  const quiet: [string, OverviewItem, boolean, boolean][] = [
    ['in order', backedUp(), true, true],
    ['a folder backed up to nowhere while no target exists is no news', backedUp({ targetIds: [], pairs: [] }), true, false],
    ['waiting for its first backup', folderItem({ id: 'f2', name: 'Neu', targetIds: ['t1'], pairs: [pair('waiting', { lastSuccessAt: null })] }), true, true],
    ['a first upload under way', backedUp({ pairs: [pair('first_upload', { lastSuccessAt: null })] }), true, true],
    ['a running container', containerItem('Nextcloud'), true, true],
    ['a running VM', vmItem(), true, true],
    ['a container that is gone but switched off', containerItem('Plex', { enabled: false }, { state: 'gone' }), false, true],
    ['a VM that is paused but switched off', vmItem({ enabled: false, vm: { state: 'paused' } }), false, true],
  ];

  it.each(allEntries)('%s puts its entry into Bitte ansehen', (code, make) => {
    const item = make();
    const look = itemState(item, item.enabled, now, true);
    expect(look.group, code).toBe('attention');
  });

  it('the errors of an entry keep the shape of an error, whatever else it has', () => {
    for (const code of ['container_start_failed', 'vm_start_failed', 'vm_restore_incomplete', 'container_start_failed with an overdue pair']) {
      const make = allEntries.find(([name]) => name === code)![1];
      const item = make();
      expect(itemState(item, item.enabled, now, true), code).toMatchObject({ icon: 'error', sayClass: 'ov-when ov-when-error' });
    }
  });

  it('every reason with an entry puts the entry into Bitte ansehen, and every entry there has a reason', () => {
    for (const [code, make] of allEntries) {
      const item = make();
      expect(itemState(item, item.enabled, now, true).group, code).toBe('attention');
    }
    // And the other way round: an entry that stands there is one of those, never one of the quiet ones.
    for (const [what, item, enabled, hasTargets] of quiet) {
      expect(itemState(item, enabled && item.enabled, now, hasTargets).group, what).not.toBe('attention');
    }
  });

  it('a container or a VM whose start failed, or whose restore broke off, is an error even when it is switched off', () => {
    for (const item of [containerItem('Nextcloud', { enabled: false }, { startFailedAt: iso }), vmItem({ enabled: false, vm: { restoreIncompleteAt: iso } })]) {
      expect(itemState(item, false, now, true)).toMatchObject({ group: 'attention', icon: 'error' });
    }
  });
});
