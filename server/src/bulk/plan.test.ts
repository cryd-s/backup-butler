import { describe, expect, it } from 'vitest';
import type { AreaKind, BulkChange, BulkPlan, BulkRequest } from '../api-types.ts';
import type { Item } from '../store/items.ts';
import type { PairState } from '../store/pairs.ts';
import type { Target } from '../store/targets.ts';
import { type BulkEntry, type BulkFacts, fingerprintOf, needsConfirm, planBulk } from './plan.ts';

// The pure plan of the bulk order (Design 8.4 steps 2 and 3): what changes, and what the one question names.

function target(id: string, name: string, kind: Target['kind'], createdAt: string, uploadLimitMbit: number | null = null): Target {
  return {
    id, name, kind, location: kind === 'local' || kind === 'usb' ? `/mnt/disks/${id}` : `${kind}:${id}`, repoId: id.padEnd(64, '0'),
    createdAt, usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null, uploadLimitMbit,
    schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null,
    checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
}

// In the order of the runs: the targets in the house first (Lokale Platte, USB-Platte), then those over the internet.
const LOKAL = target('lokal', 'Lokale Platte', 'local', '2026-01-01T10:00:00.000Z');
const USB = target('usb', 'USB-Platte', 'usb', '2026-02-01T10:00:00.000Z');
const BOX = target('box', 'Storage Box', 'storagebox', '2026-03-01T10:00:00.000Z', 10);
const DRIVE = target('drive', 'OneDrive', 'onedrive', '2026-04-01T10:00:00.000Z');
const ALL = [LOKAL, USB, BOX, DRIVE];

function item(kind: AreaKind, name: string, targetIds: string[], enabled: boolean): Item {
  return {
    id: `id-${name}`, kind, ref: kind === 'folders' ? `/mnt/user/${name}` : name, name, enabled, excluded: [], createdAt: '2026-12-01T10:00:00.000Z',
    targetIds, retention: null, tickedAt: {},
  };
}

type Pair = Pick<PairState, 'lastSuccessAt' | 'firstComplete'>;
const STATE: Pair = { lastSuccessAt: '2026-12-10T03:00:00.000Z', firstComplete: true };
const BEGUN: Pair = { lastSuccessAt: null, firstComplete: false };

/** Facts for the changes: entries by index, pairs by `${itemId}/${targetId}`, sizes, groups, VM estimates. */
function facts(entries: BulkEntry[], more: {
  pairs?: Record<string, Pair>; sizes?: Record<string, number>; measured?: Record<string, number>;
  groups?: Record<string, string[]>; libvirt?: boolean; targets?: Target[];
} = {}): BulkFacts {
  return {
    targets: more.targets ?? ALL,
    entries,
    pair: (itemId, targetId) => more.pairs?.[`${itemId}/${targetId}`] ?? null,
    sizeOf: (itemId) => more.sizes?.[itemId] ?? null,
    measured: (targetId) => more.measured?.[targetId] ?? null,
    groupOf: (itemId) => more.groups?.[itemId] ?? [],
    estimate: (uuid, targetId) => (more.libvirt === false ? null : {
      seconds: uuid === 'u-win' ? 720 : 240, remote: targetId === 'box', sizeBytes: 4096, uploadLimitMbit: targetId === 'box' ? 10 : null,
    }),
  };
}

const withRow = (row: Item): BulkEntry => ({ found: true, name: row.name, row, preselected: [] });
const rowless = (name: string, preselected: string[]): BulkEntry => ({ found: true, name, row: null, preselected });

const folder = (name: string): BulkChange['entry'] => ({ kind: 'folders', id: `id-${name}` });
const container = (name: string): BulkChange['entry'] => ({ kind: 'docker', name });
const vm = (uuid: string): BulkChange['entry'] => ({ kind: 'vms', uuid });

/** The plan without its fingerprint, every list empty unless named. */
function plan(over: Partial<Omit<BulkPlan, 'fingerprint'>>): Omit<BulkPlan, 'fingerprint'> {
  return {
    holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 0, unchanged: 0,
    ...over,
  };
}

const without = ({ fingerprint: _, ...rest }: BulkPlan): Omit<BulkPlan, 'fingerprint'> => rest;

describe('planBulk', () => {
  it('new targets are (row or preselection) + add − remove; nothing left while targets exist is skipped no_target_left (E9-17)', () => {
    const docs = item('folders', 'Dokumente', ['lokal'], true);
    const photos = item('folders', 'Fotos', ['lokal', 'usb'], true);
    const request: BulkRequest = {
      changes: [
        { entry: folder('Dokumente'), removeTargetIds: ['lokal'] },
        { entry: folder('Fotos'), addTargetIds: ['usb'], removeTargetIds: ['lokal'] },
        // Without a row: the preselected targets are where it starts from.
        { entry: container('Plex'), addTargetIds: ['usb'] },
      ],
    };
    const result = planBulk(request, facts([withRow(docs), withRow(photos), rowless('Plex', ['lokal'])]));
    expect(result.plan.skipped).toEqual([{ name: 'Dokumente', reason: 'no_target_left' }]);
    expect(result.plan.changed).toBe(2);
    expect(result.plan.unchanged).toBe(0);
    expect(result.writes).toEqual([
      { entry: folder('Fotos'), name: 'Fotos', itemId: photos.id, targetIds: ['usb'] },
      // A new row gets its targets written, the preselection included; it stays off.
      { entry: container('Plex'), name: 'Plex', itemId: null, targetIds: ['lokal', 'usb'] },
    ]);
    // Without any target set up, nothing taken away leaves an entry „without a target“: it is the plain change.
    const none = planBulk({ changes: [{ entry: folder('Dokumente'), removeTargetIds: [] }] }, facts([withRow(item('folders', 'Dokumente', [], true))], { targets: [] }));
    expect(none.plan.skipped).toEqual([]);
    expect(none.plan.unchanged).toBe(1);
  });

  it('a container switched on goes into holds of its new source with the needed members not in the request, never diese App', () => {
    const nextcloud = item('docker', 'Nextcloud', ['lokal', 'box'], false);
    const redis = item('docker', 'Redis', ['lokal'], false);
    const jellyfin = item('docker', 'Jellyfin', ['box'], true);
    const request: BulkRequest = {
      changes: [
        { entry: container('Nextcloud'), enabled: true },
        { entry: container('Plex'), enabled: true },
        { entry: container('Redis'), enabled: true },
        // Already on, its source moves from the box to the USB disk: held for the new source.
        { entry: container('Jellyfin'), addTargetIds: ['usb'] },
      ],
    };
    // Nextcloud needs MariaDB and Redis (the route gives the group without diese App). Redis is held itself.
    const groups = { [nextcloud.id]: ['MariaDB', 'Redis'], [redis.id]: ['Nextcloud', 'MariaDB'] };
    const result = planBulk(request, facts(
      [withRow(nextcloud), rowless('Plex', ['usb']), withRow(redis), withRow(jellyfin)],
      { groups, pairs: { [`${jellyfin.id}/box`]: STATE } },
    ));
    expect(result.plan.holds).toEqual([
      { targetName: 'Lokale Platte', names: ['Nextcloud', 'Redis'], with: ['MariaDB'] },
      { targetName: 'USB-Platte', names: ['Plex', 'Jellyfin'], with: [] },
    ]);
    expect(result.plan.changed).toBe(4);
    expect(needsConfirm(result.plan)).toBe(true);

    // A member that is in the request but not held itself (switched off here) is stopped with the group all the same:
    // it is named under with.
    const mariadb = item('docker', 'MariaDB', ['lokal'], true);
    const withOff = planBulk(
      { changes: [{ entry: container('Nextcloud'), enabled: true }, { entry: container('MariaDB'), enabled: false }] },
      facts([withRow(nextcloud), withRow(mariadb)], { groups }),
    );
    expect(withOff.plan.holds).toEqual([{ targetName: 'Lokale Platte', names: ['Nextcloud'], with: ['MariaDB', 'Redis'] }]);
  });

  it('a container whose single route would say first_upload_confirm is in firstUploads and not in holds (R14)', () => {
    const immich = item('docker', 'Immich', ['box'], false);
    const done = item('docker', 'Paperless', ['box'], false);
    const request: BulkRequest = {
      changes: [
        { entry: container('Immich'), enabled: true },
        // A complete first upload there: no question about the upload, but it is held.
        { entry: container('Paperless'), enabled: true },
        // Without a row, the preselected source over the internet.
        { entry: container('Gitea'), enabled: true },
        // Switched off, its new source over the internet: the single route asks there too.
        { entry: container('Wiki'), addTargetIds: ['drive'], removeTargetIds: ['lokal'] },
      ],
    };
    const wiki = item('docker', 'Wiki', ['lokal'], false);
    const result = planBulk(request, facts(
      [withRow(immich), withRow(done), rowless('Gitea', ['drive']), withRow(wiki)],
      { sizes: { [immich.id]: 42_000_000_000 }, pairs: { [`${done.id}/box`]: STATE } },
    ));
    expect(result.plan.firstUploads).toEqual([
      { name: 'Immich', targetName: 'Storage Box', sizeBytes: 42_000_000_000, uploadLimitMbit: 10 },
      { name: 'Gitea', targetName: 'OneDrive', sizeBytes: null, uploadLimitMbit: null },
      { name: 'Wiki', targetName: 'OneDrive', sizeBytes: null, uploadLimitMbit: null },
    ]);
    expect(result.plan.holds).toEqual([{ targetName: 'Storage Box', names: ['Paperless'], with: [] }]);
    // A source over the internet is a source, no first copy.
    expect(result.plan.firstCopies).toEqual([]);

    // Immich needs Postgres: the run of its first upload stops Postgres too. Immich stays in firstUploads only; Postgres
    // is named under holds of that source, also when no other container is held there (names empty).
    const groups = { [immich.id]: ['Postgres', 'Paperless'] };
    const grouped = planBulk(request, facts(
      [withRow(immich), withRow(done), rowless('Gitea', ['drive']), withRow(wiki)],
      { sizes: { [immich.id]: 42_000_000_000 }, pairs: { [`${done.id}/box`]: STATE }, groups },
    ));
    expect(grouped.plan.holds).toEqual([{ targetName: 'Storage Box', names: ['Paperless'], with: ['Postgres'] }]);
    const alone = planBulk({ changes: [request.changes[0]!] }, facts([withRow(immich)], { groups: { [immich.id]: ['Postgres'] } }));
    expect(alone.plan.firstUploads.map((one) => one.name)).toEqual(['Immich']);
    expect(alone.plan.holds).toEqual([{ targetName: 'Storage Box', names: [], with: ['Postgres'] }]);
    // Switched off, its new source asks as the single route does, but no run stops it or its group.
    const off = planBulk(
      { changes: [{ entry: container('Wiki'), addTargetIds: ['drive'], removeTargetIds: ['lokal'] }] },
      facts([withRow(wiki)], { groups: { [wiki.id]: ['Postgres'] } }),
    );
    expect(off.plan.firstUploads.map((one) => one.name)).toEqual(['Wiki']);
    expect(off.plan.holds).toEqual([]);
  });

  it('a VM switched on, or with a new source without a state, is in shutdowns with the estimate of its source, also switched off', () => {
    const win = item('vms', 'Windows 11', ['lokal', 'box'], false);
    const ubuntu = item('vms', 'Ubuntu Server', ['box'], false);
    const kept = item('vms', 'Debian', ['box'], true);
    const request: BulkRequest = {
      changes: [
        { entry: vm('u-win'), enabled: true },
        // Off, and its new source (in the house, first in the order of the runs) has no state: asks as the single route.
        { entry: vm('u-ubuntu'), addTargetIds: ['lokal'] },
        // Its new source has a state already: nothing to ask.
        { entry: vm('u-debian'), addTargetIds: ['lokal'] },
        // Switched off: never a question (E9-13).
        { entry: vm('u-off'), enabled: false },
      ],
    };
    const off = item('vms', 'Fedora', ['lokal'], true);
    const result = planBulk(request, facts(
      [withRow(win), withRow(ubuntu), withRow(kept), withRow(off)],
      { pairs: { [`${kept.id}/lokal`]: STATE } },
    ));
    expect(result.plan.shutdowns).toEqual([
      { name: 'Windows 11', targetName: 'Lokale Platte', seconds: 720, remote: false, sizeBytes: 4096, uploadLimitMbit: null },
      { name: 'Ubuntu Server', targetName: 'Lokale Platte', seconds: 240, remote: false, sizeBytes: 4096, uploadLimitMbit: null },
    ]);
    expect(result.plan.changed).toBe(4);
    // Without libvirt there is no estimate: the VM to switch on is not changed, the others go on.
    const blind = planBulk(request, facts(
      [withRow(win), withRow(ubuntu), withRow(kept), withRow(off)],
      { pairs: { [`${kept.id}/lokal`]: STATE }, libvirt: false },
    ));
    expect(blind.plan.skipped).toEqual([
      { name: 'Windows 11', reason: 'libvirt_unreachable' }, { name: 'Ubuntu Server', reason: 'libvirt_unreachable' },
    ]);
    expect(blind.plan.shutdowns).toEqual([]);
    expect(blind.writes.map((write) => write.name)).toEqual(['Debian', 'Fedora']);
  });

  it('folders: a new target over the internet without a complete first backup sums up per target; one unknown size makes sizeBytes null', () => {
    const docs = item('folders', 'Dokumente', ['lokal'], true);
    const photos = item('folders', 'Fotos', ['lokal'], true);
    const music = item('folders', 'Musik', ['lokal'], false);
    const back = item('folders', 'Archiv', ['lokal'], true);
    const request: BulkRequest = {
      changes: [
        { entry: folder('Dokumente'), addTargetIds: ['box', 'usb'] },
        { entry: folder('Fotos'), addTargetIds: ['box'] },
        { entry: folder('Musik'), addTargetIds: ['box', 'drive'] },
        // Complete there already (a former target that comes back): no first upload.
        { entry: folder('Archiv'), addTargetIds: ['box'] },
      ],
    };
    const result = planBulk(request, facts(
      [withRow(docs), withRow(photos), withRow(music), withRow(back)],
      {
        sizes: { [docs.id]: 1_000, [photos.id]: 2_000, [music.id]: 3_000 },
        measured: { box: 500_000 },
        pairs: { [`${back.id}/box`]: STATE, [`${photos.id}/box`]: BEGUN },
      },
    ));
    expect(result.plan.folderUploads).toEqual([
      { targetName: 'Storage Box', names: ['Dokumente', 'Fotos', 'Musik'], sizeBytes: 6_000, uploadLimitMbit: 10, measuredBytesPerSecond: 500_000 },
      { targetName: 'OneDrive', names: ['Musik'], sizeBytes: 3_000, uploadLimitMbit: null, measuredBytesPerSecond: null },
    ]);
    const unknown = planBulk(request, facts([withRow(docs), withRow(photos), withRow(music), withRow(back)], { sizes: { [docs.id]: 1_000 } }));
    expect(unknown.plan.folderUploads[0]).toMatchObject({ names: ['Dokumente', 'Fotos', 'Musik', 'Archiv'], sizeBytes: null });
  });

  it('a removed target with states is in dropped for every kind; a new internet target of a container that is not its source is in firstCopies', () => {
    const docs = item('folders', 'Dokumente', ['lokal', 'usb'], true);
    const nextcloud = item('docker', 'Nextcloud', ['lokal', 'usb'], true);
    const win = item('vms', 'Windows 11', ['lokal', 'usb'], true);
    const plex = item('docker', 'Plex', ['lokal'], true);
    const request: BulkRequest = {
      changes: [
        { entry: folder('Dokumente'), removeTargetIds: ['usb'] },
        { entry: container('Nextcloud'), removeTargetIds: ['usb'] },
        { entry: vm('u-win'), removeTargetIds: ['usb'], addTargetIds: ['box'] },
        // A copy over the internet with a complete first copy there: nothing to say.
        { entry: container('Plex'), addTargetIds: ['box', 'drive'] },
      ],
    };
    const result = planBulk(request, facts(
      [withRow(docs), withRow(nextcloud), withRow(win), withRow(plex)],
      {
        pairs: {
          [`${docs.id}/usb`]: STATE, [`${nextcloud.id}/usb`]: STATE, [`${win.id}/usb`]: BEGUN, [`${plex.id}/box`]: STATE,
        },
      },
    ));
    // Windows 11 never finished a backup there: no states that stay behind.
    expect(result.plan.dropped).toEqual([{ targetName: 'USB-Platte', names: ['Dokumente', 'Nextcloud'] }]);
    expect(result.plan.firstCopies).toEqual([
      { targetName: 'Storage Box', names: ['Windows 11'] },
      { targetName: 'OneDrive', names: ['Plex'] },
    ]);
    // The source of each stays the Lokale Platte: nothing is held or shut down.
    expect(result.plan.holds).toEqual([]);
    expect(result.plan.shutdowns).toEqual([]);
  });

  it('switching off and a change that is already so ask nothing (E9-12, E9-13) and count unchanged', () => {
    const nextcloud = item('docker', 'Nextcloud', ['box'], true);
    const win = item('vms', 'Windows 11', ['box'], true);
    const docs = item('folders', 'Dokumente', ['lokal'], false);
    const photos = item('folders', 'Fotos', ['lokal', 'box'], true);
    const request: BulkRequest = {
      changes: [
        { entry: container('Nextcloud'), enabled: false },
        { entry: vm('u-win'), enabled: false },
        // Switching a folder on asks nothing; nor does a target that is ticked already, or one that is not to take away.
        { entry: folder('Dokumente'), enabled: true },
        { entry: folder('Fotos'), enabled: true, addTargetIds: ['box'], removeTargetIds: ['usb'] },
        // A container without a row that stays as the preselection has it: no row is made for it.
        { entry: container('Plex'), enabled: false, addTargetIds: ['lokal'] },
      ],
    };
    const result = planBulk(request, facts([withRow(nextcloud), withRow(win), withRow(docs), withRow(photos), rowless('Plex', ['lokal'])]));
    expect(without(result.plan)).toEqual(plan({ changed: 3, unchanged: 2 }));
    expect(needsConfirm(result.plan)).toBe(false);
    expect(result.writes).toEqual([
      { entry: container('Nextcloud'), name: 'Nextcloud', itemId: nextcloud.id, enabled: false },
      { entry: vm('u-win'), name: 'Windows 11', itemId: win.id, enabled: false },
      { entry: folder('Dokumente'), name: 'Dokumente', itemId: docs.id, enabled: true },
    ]);
  });

  it('the fingerprint is the same for the same plan and request, and differs when either differs', () => {
    const docs = item('folders', 'Dokumente', ['lokal'], true);
    const request: BulkRequest = { changes: [{ entry: folder('Dokumente'), addTargetIds: ['box'] }] };
    const first = planBulk(request, facts([withRow(docs)], { sizes: { [docs.id]: 1_000 } })).plan;
    const again = planBulk({ ...request, confirm: first.fingerprint }, facts([withRow(docs)], { sizes: { [docs.id]: 1_000 } })).plan;
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // The answer itself does not count; the order of the keys neither.
    expect(again.fingerprint).toBe(first.fingerprint);
    // Over the plan, the request and what each changed entry is afterwards (R2-M4).
    const after = [{ entry: folder('Dokumente'), enabled: true, targetIds: ['lokal', 'box'] }];
    expect(fingerprintOf(without(first), { changes: [{ addTargetIds: ['box'], entry: { id: 'id-Dokumente', kind: 'folders' } }] }, after))
      .toBe(first.fingerprint);
    // Another size is another plan; another request is another fingerprint.
    const grown = planBulk(request, facts([withRow(docs)], { sizes: { [docs.id]: 2_000 } })).plan;
    expect(grown.fingerprint).not.toBe(first.fingerprint);
    expect(fingerprintOf(without(first), { changes: [{ entry: folder('Dokumente'), addTargetIds: ['drive'] }] }, after)).not.toBe(first.fingerprint);
    expect(fingerprintOf({ ...without(first), unchanged: 1 }, request, after)).not.toBe(first.fingerprint);
    expect(fingerprintOf(without(first), request, [{ ...after[0]!, enabled: false }])).not.toBe(first.fingerprint);
  });

  it('the fingerprint covers what is written that asks nothing: another preselection is the same plan, but another fingerprint (R2-M4)', () => {
    // Plex without a row is switched on; meanwhile the shared preselection gains the USB-Platte (in the house: no new
    // question, the source stays the Lokale Platte).
    const request: BulkRequest = { changes: [{ entry: container('Plex'), enabled: true }] };
    const asked = planBulk(request, facts([rowless('Plex', ['lokal'])]));
    const now = planBulk(request, facts([rowless('Plex', ['lokal', 'usb'])]));
    expect(without(now.plan)).toEqual(without(asked.plan));
    expect(now.writes).toEqual([{ entry: container('Plex'), name: 'Plex', itemId: null, enabled: true, targetIds: ['lokal', 'usb'] }]);
    // The yes to the first question does not write the second.
    expect(now.plan.fingerprint).not.toBe(asked.plan.fingerprint);
    // A switch of a row whose targets changed meanwhile (not written by the order) asks again too.
    const docs = item('folders', 'Dokumente', ['lokal'], false);
    const switchOn: BulkRequest = { changes: [{ entry: folder('Dokumente'), enabled: true }] };
    const before = planBulk(switchOn, facts([withRow(docs)])).plan;
    const moved = planBulk(switchOn, facts([withRow({ ...docs, targetIds: ['usb'] })])).plan;
    expect(without(moved)).toEqual(without(before));
    expect(moved.fingerprint).not.toBe(before.fingerprint);
  });
});
