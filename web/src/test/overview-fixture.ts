import type {
  Overview, OverviewArea, OverviewDay, OverviewItem, OverviewPair, RunResult, StatusReason, TargetKindView, TargetView, VmAreaFacts,
  VmFacts,
} from '@api';

/** The moment the demo fixture's dates are relative to, in local time. */
export const fixtureNow = new Date('2026-12-01T12:00:00');

const HOUR_MS = 3_600_000;
const GB = 1_000_000_000;
const MB = 1_000_000;

const ago = (hours: number): string => new Date(fixtureNow.getTime() - hours * HOUR_MS).toISOString();

/** What the status says besides health, times and sizes when nothing is under way and nothing is wrong: a target is set up. */
export const statusNews = {
  nextBackupTarget: null, nextBackupAreas: null, reasons: [], pending: { folders: 0, containers: 0, vms: 0 }, idleNote: null, firstUpload: null, yieldNote: null,
  hasTargets: true,
} satisfies Partial<Overview['status']>;

/**
 * A reason as the server sends it (design 3.1): a warning that goes out as a message, with the fields given over it. Its
 * key and ids change no sentence of the box.
 */
export const reasonOf = (fields: { code: StatusReason['code'] } & Record<string, unknown>): StatusReason =>
  ({ key: String(fields['code']), level: 'warning', notify: true, itemId: 'i', targetId: 't', ...fields }) as unknown as StatusReason;

/** One kind of a target that follows the target: nothing of its own, the numbers and the schedule of the fixture's target. */
export function kindLikeTarget(): TargetKindView {
  return {
    schedule: null, effectiveSchedule: { kind: 'manual' }, nextDueAt: null, retention: null,
    effectiveRetention: { daily: 7, weekly: 4, monthly: 12 }, usedBy: [], ownRetentionItems: [],
  };
}

/**
 * The fields of a target as the settings show it (server/src/http/target-routes.ts) besides the ones a test names:
 * a target in the house that follows the overall schedule, which is by hand.
 */
export function targetExtras(location: string): Pick<
  TargetView,
  | 'place' | 'createdAt' | 'auth' | 'schedule' | 'effectiveSchedule' | 'nextDueAt' | 'retention' | 'uploadLimitMbit'
  | 'takesUploadLimit' | 'measuredBytesPerSecond' | 'usedBy' | 'ownRetentionItems' | 'olderStatesOf' | 'copyFit'
  | 'appSettingsSavedAt' | 'takenOverAt' | 'takeBackPending' | 'otherWriter' | 'check' | 'user' | 'kinds'
  | 'checkedAt' | 'checking'
> {
  return {
    // Etappe 13 (A3): checked just now, no check out.
    checkedAt: '2026-12-01T00:00:00.000Z',
    checking: false,
    // Etappe 9 (R9): every kind like the target, as the server gives them without rows of its own.
    kinds: { folders: kindLikeTarget(), docker: kindLikeTarget(), vms: kindLikeTarget() },
    // Etappe 8 (Design 2.7): a target in the house has no user.
    user: null,
    // Etappe 7 (Welle 1): as the server gives them before its values come.
    appSettingsSavedAt: null,
    takenOverAt: null,
    takeBackPending: false,
    otherWriter: null,
    check: null,
    place: location,
    createdAt: '2026-11-01T00:00:00.000Z',
    auth: null,
    schedule: null,
    effectiveSchedule: { kind: 'manual' },
    nextDueAt: null,
    retention: { daily: 7, weekly: 4, monthly: 12 },
    uploadLimitMbit: null,
    takesUploadLimit: false,
    copyFit: [],
    measuredBytesPerSecond: null,
    usedBy: [],
    ownRetentionItems: [],
    olderStatesOf: [],
  };
}

/** A folder entry as the server's real overview sends it (server/src/overview/real.ts). */
export function folderItem(partial: Partial<OverviewItem> & Pick<OverviewItem, 'id' | 'name'>): OverviewItem {
  return {
    enabled: true,
    subfolders: { selected: 0, total: 0 },
    sizeBytes: null,
    lastBackupAt: null,
    lastDurationSeconds: null,
    path: `/mnt/user/${partial.name}`,
    sourceMissing: false,
    lastWarning: null,
    targetIds: [],
    pairs: [],
    formerTargets: [],
    retention: null,
    ...partial,
  };
}

/**
 * The 28 days of the calendar as the server sends them (T7.1): oldest first, the last one `last` (`YYYY-MM-DD`).
 * `results` gives the result of each day from the oldest; days it does not reach had no run.
 */
export function daysUntil(last: string, results: readonly (RunResult | null)[] = []): OverviewDay[] {
  const [year, month, date] = last.split('-').map(Number);
  const end = Date.UTC(year!, month! - 1, date!);
  return Array.from({ length: 28 }, (_, index) => {
    const at = new Date(end - (27 - index) * 86_400_000);
    const day = `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-${String(at.getUTCDate()).padStart(2, '0')}`;
    return { day, result: results[index] ?? null };
  });
}

/** The demo's 28 days up to the day of `fixtureNow`: a backup each night, one with a warning, two nights without. */
const DEMO_RESULTS: (RunResult | null)[] = [
  'ok', 'ok', 'ok', null, 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'warning', 'ok', 'ok', 'ok',
  'ok', 'ok', 'ok', null, 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok',
];

/** The pair of a folder backed up to the demo's one target `t1` `hours` ago, as the server sends it. */
function okPair(hours: number): OverviewPair {
  return {
    targetId: 't1', targetName: 'Lokale Platte', kind: 'local', state: 'ok', lastSuccessAt: ago(hours), nextDueAt: null,
    overdueDays: null, upload: null, copiedFrom: null,
  };
}

const DOCKER_TARGETS = ['Hetzner', 'Lokale Platte'] as const;

/** The pair of a folder that ticks the demo's one target and was never backed up to it, as the server sends it. */
function waitingPair(): OverviewPair {
  return {
    targetId: 't1', targetName: 'Lokale Platte', kind: 'local', state: 'waiting', lastSuccessAt: null, nextDueAt: null,
    overdueDays: null, upload: null, copiedFrom: null,
  };
}

/** One of the examples for docker and VMs (server/src/overview/demo-data.ts). */
function example(
  slug: string, name: string, sizeBytes: number, backup: { hoursAgo: number; seconds: number } | null, where: readonly string[],
): OverviewItem {
  // As the demo sends them: one pair per target an example was backed up to, which the count of the head is made from.
  const pairs = backup === null ? [] : where.map((target): OverviewPair => ({
    targetId: `demo-${target.toLowerCase().replace(' ', '-')}`, targetName: target, kind: target === 'Hetzner' ? 'storagebox' : 'local',
    state: 'ok', lastSuccessAt: ago(backup.hoursAgo), nextDueAt: null, overdueDays: null, upload: null, copiedFrom: null,
  }));
  return {
    id: `demo-${slug}`,
    name,
    enabled: backup !== null,
    subfolders: null,
    sizeBytes,
    lastBackupAt: backup === null ? null : ago(backup.hoursAgo),
    lastDurationSeconds: backup === null ? null : backup.seconds,
    path: null,
    sourceMissing: false,
    lastWarning: null,
    targetIds: pairs.map((pair) => pair.targetId),
    pairs,
    formerTargets: [],
    retention: null,
  };
}

/**
 * Mirrors what the server sends in demo mode at `fixtureNow`: the folders are
 * real (server/src/overview/real.ts), here three sample shares backed up to
 * one target 9 hours ago, Medien switched off and never backed up (it ticks the
 * target, so its one pair waits for the first backup); docker and VMs are the
 * fixed examples (server/src/overview/provider.ts, withDemoExamples), which
 * count neither in the state nor in the targets.
 */
export const demoFixture: Overview = {
  status: {
    health: 'ok',
    lastBackupAt: ago(9),
    nextBackupAt: null,
    ...statusNews,
    protectedBytes: 360 * GB,
    targetCount: 1,
  },
  areas: [
    {
      kind: 'folders',
      targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', schedule: { kind: 'manual' }, own: false, nextDueAt: null }],
      sameTargets: true,
      defaultTargetIds: ['t1'],
      items: [
        folderItem({
          id: 'i1',
          name: 'Dokumente',
          subfolders: { selected: 3, total: 4 },
          sizeBytes: 48 * GB,
          lastBackupAt: ago(9),
          lastDurationSeconds: 100,
              targetIds: ['t1'],
          pairs: [okPair(9)],
        }),
        folderItem({
          id: 'i2',
          name: 'Fotos',
          subfolders: { selected: 6, total: 6 },
          sizeBytes: 312 * GB,
          lastBackupAt: ago(9),
          lastDurationSeconds: 372,
              targetIds: ['t1'],
          pairs: [okPair(9)],
        }),
        folderItem({ id: 'i3', name: 'Medien', enabled: false, targetIds: ['t1'], pairs: [waitingPair()] }),
      ],
    },
    {
      kind: 'docker',
      targets: [],
      sameTargets: true,
      defaultTargetIds: [],
      items: [
        example('nextcloud', 'Nextcloud', 6_200 * MB, { hoursAgo: 9, seconds: 48 }, DOCKER_TARGETS),
        example('paperless', 'Paperless', 1_400 * MB, { hoursAgo: 9, seconds: 21 }, DOCKER_TARGETS),
        example('vaultwarden', 'Vaultwarden', 80 * MB, { hoursAgo: 9, seconds: 4 }, DOCKER_TARGETS),
        example('plex', 'Plex', 22 * GB, null, DOCKER_TARGETS),
      ],
    },
    {
      kind: 'vms',
      targets: [],
      sameTargets: true,
      defaultTargetIds: [],
      items: [
        example('home-assistant', 'Home Assistant', 32 * GB, { hoursAgo: 48, seconds: 191 }, ['Lokale Platte']),
        example('windows-11', 'Windows 11', 120 * GB, null, ['Lokale Platte']),
      ],
    },
  ],
  running: null,
  // The one target with the space of its last measurement; 28 days of nightly backups; the amount grew in steps.
  targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', usedBytes: 360 * GB, freeBytes: 1_540 * GB, totalBytes: 1_900 * GB }],
  days: daysUntil('2026-12-01', DEMO_RESULTS),
  history: [
    { day: '2026-11-04', bytes: 300 * GB },
    { day: '2026-11-12', bytes: 318 * GB },
    { day: '2026-11-20', bytes: 342 * GB },
    { day: '2026-12-01', bytes: 360 * GB },
  ],
};

/**
 * Mirrors the server's overview outside demo mode before anything was added
 * (server/src/overview/real.ts): the folders area backs up by hand and has no
 * target yet; docker and VMs are not backed up in this delivery.
 */
const noTargets = { targets: [], sameTargets: true, defaultTargetIds: [] };

export const emptyFixture: Overview = {
  status: { ...statusNews, health: 'idle', lastBackupAt: null, nextBackupAt: null, protectedBytes: 0, targetCount: 0, hasTargets: false },
  areas: [
    { kind: 'folders', items: [], ...noTargets },
    { kind: 'docker', items: [], ...noTargets },
    { kind: 'vms', items: [], ...noTargets },
  ],
  running: null,
  targets: [],
  // The server always sends the 28 days; none had a run yet.
  days: daysUntil('2026-12-01'),
  history: [],
};

/** A UUID made from a name, so VMs of a test differ and keep their identity from call to call. */
function uuidOf(name: string): string {
  const hex = [...name].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(32, '0').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The facts of a running VM with one readable disk of 100 GB, of which 42 GB are occupied, and a configured row. */
export function vmFacts(overrides: Partial<VmFacts> = {}): VmFacts {
  return {
    uuid: uuidOf('Windows 11'),
    state: 'running',
    persistent: true,
    managedSave: false,
    isNew: false,
    configured: true,
    shutdownWaitSeconds: 300,
    forceOff: false,
    disks: [
      {
        target: 'vda', path: '/mnt/user/domains/Windows 11/vdisk1.img', format: 'raw', chain: ['/mnt/user/domains/Windows 11/vdisk1.img'],
        virtualBytes: 100 * GB, allocatedBytes: 42 * GB, status: 'readable',
      },
    ],
    notSaved: [],
    nvram: false,
    tpm: false,
    snapshots: 0,
    allocatedBytes: 42 * GB,
    estimateSeconds: {},
    startFailedAt: null,
    restoreIncompleteAt: null,
    hidden: false,
    ...overrides,
  };
}

/**
 * A VM as the overview of the area VMs lists it: switched on, with a success a day ago in the target `Lokale Platte`.
 * `vm` overrides the facts; the UUID follows the name unless given.
 */
export function vmItem(overrides: Omit<Partial<OverviewItem>, 'vm'> & { vm?: Partial<VmFacts> } = {}): OverviewItem {
  const { vm, ...rest } = overrides;
  const name = rest.name ?? 'Windows 11';
  const facts = vmFacts({ uuid: uuidOf(name), ...vm });
  return folderItem({
    id: facts.configured ? `vm-${facts.uuid}` : `vm:${facts.uuid}`,
    name,
    enabled: facts.configured,
    path: null,
    subfolders: null,
    targetIds: ['Lokale Platte'],
    pairs: [{
      targetId: 'Lokale Platte', targetName: 'Lokale Platte', kind: 'local', state: 'ok', lastSuccessAt: ago(24), nextDueAt: null,
      overdueDays: null, upload: null, copiedFrom: null,
    }],
    sizeBytes: facts.allocatedBytes,
    lastBackupAt: ago(24),
    lastDurationSeconds: 492,
    ...rest,
    vm: facts,
  });
}

/** The area VMs of the overview, with the target `Lokale Platte`; `vms` overrides the facts of the area. */
export function vmArea(overrides: Partial<Omit<OverviewArea, 'vms'>> & { vms?: Partial<VmAreaFacts> } = {}): OverviewArea {
  const { vms, ...rest } = overrides;
  return {
    kind: 'vms',
    targets: [{ id: 'Lokale Platte', name: 'Lokale Platte', kind: 'local', schedule: { kind: 'daily', time: '03:00' }, own: false, nextDueAt: null }],
    sameTargets: true,
    defaultTargetIds: [],
    items: [],
    vms: { access: 'ok', intro: false, newNames: [], legacyMount: false, ...vms },
    ...rest,
  };
}
