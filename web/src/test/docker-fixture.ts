import type { ContainerFacts, ContainerPath, DockerAreaFacts, OverviewArea, OverviewItem, OverviewPair, SetAsideView } from '@api';
import { folderItem } from './overview-fixture.ts';

/** A mount of a container that the app can read, ticked. */
export const readablePath = (source: string, partial: Partial<ContainerPath> = {}): ContainerPath => ({
  source, destination: '/config', status: 'readable', ticked: true, hasTargetInside: false, ...partial,
});

/** The pair of a container with a success in a target, as the server sends it. */
export const okPair = (targetName = 'Lokale Platte', partial: Partial<OverviewPair> = {}): OverviewPair => ({
  targetId: targetName, targetName, kind: 'local', state: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', nextDueAt: null,
  overdueDays: null, upload: null, copiedFrom: null, ...partial,
});

/** The facts of a running, configured container with one readable path. */
export function facts(partial: Partial<ContainerFacts> = {}): ContainerFacts {
  return {
    state: 'running', own: false, isNew: false, configured: true, stopWaitSeconds: 60, paths: [readablePath('/mnt/user/appdata/x')],
    excluded: [], needs: [], group: [], setAside: [], startFailedAt: null, image: 'lscr.io/linuxserver/x:latest', noPathsOk: false, hidden: false, ...partial,
  };
}

/** A container as the overview of the area Docker lists it. */
export function containerItem(
  name: string, partial: Partial<OverviewItem> = {}, container: Partial<ContainerFacts> = {},
): OverviewItem {
  const configured = container.configured ?? true;
  return folderItem({
    id: configured ? `c-${name}` : `docker:${name}`,
    name,
    enabled: configured,
    path: null,
    subfolders: null,
    targetIds: ['Lokale Platte'],
    pairs: [okPair()],
    sizeBytes: 2_000_000_000,
    lastBackupAt: '2026-12-01T03:00:00.000Z',
    lastDurationSeconds: 40,
    ...partial,
    container: facts({ configured, ...container }),
  });
}

export const dockerFacts = (partial: Partial<DockerAreaFacts> = {}): DockerAreaFacts => ({
  access: 'ok', apiVersion: '1.47', templates: 'ok', intro: false, newNames: [], suggestions: 0, setAside: [], ...partial,
});

/** The area Docker of the overview with the targets `Lokale Platte` (and `Storage Box` when asked for). */
export function dockerArea(items: OverviewItem[], docker: Partial<DockerAreaFacts> = {}, area: Partial<OverviewArea> = {}): OverviewArea {
  return {
    kind: 'docker',
    targets: [{ id: 'Lokale Platte', name: 'Lokale Platte', kind: 'local', schedule: { kind: 'daily', time: '03:00' }, own: false, nextDueAt: null }],
    sameTargets: true,
    defaultTargetIds: [],
    items,
    docker: dockerFacts(docker),
    ...area,
  };
}

/** A folder set aside by a whole-container restore. */
export const setAsideView = (partial: Partial<SetAsideView> = {}): SetAsideView => ({
  id: 'aside-1', path: '/mnt/user/appdata/nextcloud.alt-2026-12-02', originalPath: '/mnt/user/appdata/nextcloud',
  createdAt: '2026-12-02T10:00:00.000Z', sizeBytes: 1_500_000_000, deleting: false, ...partial,
});
