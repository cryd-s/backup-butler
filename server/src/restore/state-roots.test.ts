import { describe, expect, it } from 'vitest';
import type { StateRoot } from '../api-types.ts';
import { META_PREFIX as APP_META_PREFIX, RestoreService, VM_META_PREFIX as APP_VM_META_PREFIX } from '../app-restore/service.ts';
import type { FolderRef } from '../app-restore/catalog.ts';
import type { DirListing, RepoAccess, SnapshotInfo } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import type { Target } from '../store/targets.ts';
import { StateRootError, StateUnsupportedError } from './errors.ts';
import { ReadGate } from './gate.ts';
import { containerRootsOf, isVmDisk, META_PREFIX, VM_META_PREFIX, VM_SMALL, vmMetaOf, vmRootOf, vmRootsOf } from './state-roots.ts';

// The top level of a container's and a VM's state for the program (Etappe 8, Design 5.3), and the same answer as the
// app's RestoreService.roots for the same states (QD15: the app keeps its copy).

const UUID = '5f1c3a4e-0b7d-4c2a-9e61-7d3b2f8a1c90';
const VM_META = `${VM_META_PREFIX}${UUID}`;
const APPDATA = '/mnt/user/appdata/nextcloud';
const CONFIG = '/mnt/cache/nextcloud.conf';
const CONTAINER_META = `${META_PREFIX}nextcloud`;
const DISK1 = '/mnt/user/domains/Windows 11/vdisk1.img';
const DISK2 = '/mnt/disk2/domains/Windows 11/vdisk2.img';

function state(id: string, paths: string[], tags: string[]): SnapshotInfo {
  return { id: id.repeat(64), time: '2026-11-30T03:00:00.000Z', tags, paths, host: 'unraid-backup-srv', summary: null };
}

const CONTAINER = state('c', [CONTAINER_META, APPDATA, CONFIG], ['kind-docker', 'item-c1']);
const VM = state('v', [DISK1, VM_META, DISK2], ['kind-vm', 'item-v1']);
const VM_BARE = state('b', [VM_META], ['kind-vm', 'item-v2']);
const VM_NO_META = state('d', [DISK1], ['kind-vm', 'item-v3']);

/** What restic lists in a folder of a state, by the state and the tree path; any other path is no folder. */
const FOLDERS: Record<string, Record<string, DirListing['entries']>> = {
  [CONTAINER.id]: {
    [treePathOf(APPDATA)]: [{ name: 'config.php', type: 'file', size: 10, mtime: null }],
    [treePathOf(CONTAINER_META)]: [{ name: 'meta.json', type: 'file', size: 10, mtime: null }],
  },
  [VM.id]: {
    [treePathOf(VM_META)]: [
      { name: 'manifest.json', type: 'file', size: 1, mtime: null }, { name: 'nvram.fd', type: 'file', size: 1, mtime: null },
      { name: 'snapshots', type: 'dir', size: null, mtime: null }, { name: 'tpm', type: 'dir', size: null, mtime: null },
      { name: 'vm.xml', type: 'file', size: 1, mtime: null },
    ],
  },
  [VM_BARE.id]: {
    // A tpm that is a file, and an nvram.fd that is a link: neither is offered.
    [treePathOf(VM_META)]: [
      { name: 'nvram.fd', type: 'link', size: null, mtime: null }, { name: 'tpm', type: 'file', size: 1, mtime: null },
      { name: 'vm.xml', type: 'file', size: 1, mtime: null },
    ],
  },
};

function listing(id: string, treePath: string): DirListing {
  const entries = FOLDERS[id]?.[treePath];
  return entries === undefined ? { found: false, entries: [], truncated: false } : { found: true, entries, truncated: false };
}

const typeIn = (info: SnapshotInfo) => async (root: string): Promise<'dir' | 'file'> => (listing(info.id, treePathOf(root)).found ? 'dir' : 'file');
const metaIn = (info: SnapshotInfo) => async (meta: string): Promise<ReadonlyMap<string, string>> =>
  new Map(listing(info.id, treePathOf(meta)).entries.map((entry) => [entry.name, entry.type]));

describe('the top level of a state for the program', () => {
  it('containerRootsOf: the paths, then the meta folder', async () => {
    const asked: string[] = [];
    const typeOf = async (root: string): Promise<'dir' | 'file'> => {
      asked.push(root);
      return typeIn(CONTAINER)(root);
    };
    expect(await containerRootsOf(CONTAINER, META_PREFIX, typeOf)).toEqual([
      { path: APPDATA, kind: 'path', type: 'dir' },
      { path: CONFIG, kind: 'path', type: 'file' },
      { path: CONTAINER_META, kind: 'meta', type: 'dir' },
    ]);
    // The meta folder is a folder without asking.
    expect(asked).toEqual([APPDATA, CONFIG]);
    // Another prefix: no meta folder, every path asked.
    expect((await containerRootsOf(CONTAINER, '/anderswo/', typeIn(CONTAINER))).map((one) => one.kind)).toEqual(['path', 'path', 'path']);
  });

  it('vmMetaOf and vmRootOf: the disks, and the small files the state holds', async () => {
    expect(vmMetaOf(VM, VM_META_PREFIX)).toBe(VM_META);
    expect(vmMetaOf(VM_NO_META, VM_META_PREFIX)).toBeUndefined();
    // Only right below the prefix.
    expect(vmMetaOf(state('e', [`${VM_META}/tpm`], ['kind-vm']), VM_META_PREFIX)).toBeUndefined();
    expect(vmMetaOf(state('e', [VM_META_PREFIX], ['kind-vm']), VM_META_PREFIX)).toBeUndefined();

    expect(vmRootOf(VM, DISK1, VM_META_PREFIX)).toEqual({ treeRoot: treePathOf(DISK1) });
    expect(vmRootOf(VM, DISK2, VM_META_PREFIX)).toEqual({ treeRoot: treePathOf(DISK2) });
    for (const small of VM_SMALL) {
      expect(vmRootOf(VM, `${VM_META}/${small.name}`, VM_META_PREFIX)).toEqual({ treeRoot: treePathOf(`${VM_META}/${small.name}`) });
    }
    for (const root of [VM_META, `${VM_META}/manifest.json`, `${VM_META}/snapshots`, '/mnt/user/domains', CONFIG]) {
      expect(() => vmRootOf(VM, root, VM_META_PREFIX), root).toThrow(StateRootError);
    }
    // A StateRootError is a StateUnsupportedError: the routes answer state_unsupported.
    expect(new StateRootError()).toBeInstanceOf(StateUnsupportedError);
    // Without a folder in memory there are no small files.
    expect(() => vmRootOf(VM_NO_META, `${VM_META}/vm.xml`, VM_META_PREFIX)).toThrow(StateRootError);
    expect([isVmDisk(VM, DISK1, VM_META_PREFIX), isVmDisk(VM, VM_META, VM_META_PREFIX), isVmDisk(VM, `${VM_META}/vm.xml`, VM_META_PREFIX)])
      .toEqual([true, false, false]);

    expect(await vmRootsOf(VM, VM_META_PREFIX, metaIn(VM))).toEqual([
      { path: DISK1, kind: 'vm_disk', type: 'file' },
      { path: DISK2, kind: 'vm_disk', type: 'file' },
      { path: `${VM_META}/vm.xml`, kind: 'vm_description', type: 'file' },
      { path: `${VM_META}/nvram.fd`, kind: 'vm_nvram', type: 'file' },
      { path: `${VM_META}/tpm`, kind: 'vm_tpm', type: 'dir' },
    ]);
    // The small files only as far as the state holds them, each with its own type.
    expect(await vmRootsOf(VM_BARE, VM_META_PREFIX, metaIn(VM_BARE))).toEqual([{ path: `${VM_META}/vm.xml`, kind: 'vm_description', type: 'file' }]);
    // No folder in memory: nothing is asked.
    const never = async (): Promise<ReadonlyMap<string, string>> => {
      throw new Error('not asked');
    };
    expect(await vmRootsOf(VM_NO_META, VM_META_PREFIX, never)).toEqual([{ path: DISK1, kind: 'vm_disk', type: 'file' }]);
  });

  it("the same states give the same top level as the app's RestoreService.roots (QD15)", async () => {
    // The places in memory are the app's.
    expect([META_PREFIX, VM_META_PREFIX]).toEqual([APP_META_PREFIX, APP_VM_META_PREFIX]);

    const states = [CONTAINER, VM, VM_BARE, VM_NO_META];
    const restic = {
      listStates: async (_repo: RepoAccess, tags: string[]) => states.filter((one) => tags.every((tag) => one.tags.includes(tag))),
      listDir: async (_repo: RepoAccess, id: string, treePath: string) => listing(id, treePath),
    };
    const target = { id: 't1', name: 'Lokale Platte', kind: 'local', location: '/ziel' } as unknown as Target;
    const none = { list: () => [], get: () => null };
    const service = new RestoreService({
      items: { ...none, sourceState: () => ({ holdBytes: null }) } as never,
      pairs: { ofItem: () => [] } as never,
      targets: { get: () => target, list: () => [target] } as never,
      restic: restic as never,
      targetService: { access: () => ({ location: '/ziel', passwordFile: '/passwort' }), checkShared: async () => ({ reachable: true }) } as never,
      gate: new ReadGate({ drainMs: 100, waitMs: 100, abortWaitMs: 100, readsPerTarget: () => 2 }),
      events: { on: () => () => undefined } as never,
      sharesRoot: '/mnt/user', dataRoot: '/mnt', serverName: 'srv', previews: {} as never,
      statesHost: () => 'unraid-backup-srv',
    });
    const removed = (itemId: string, area: 'docker' | 'vms'): FolderRef => ({ kind: 'former', itemId, target, area });

    const ofApp = async (ref: FolderRef, info: SnapshotInfo): Promise<StateRoot[]> => (await service.roots(ref, info.id)).roots;
    expect(await containerRootsOf(CONTAINER, META_PREFIX, typeIn(CONTAINER))).toEqual(await ofApp(removed('c1', 'docker'), CONTAINER));
    for (const [info, itemId] of [[VM, 'v1'], [VM_BARE, 'v2'], [VM_NO_META, 'v3']] as const) {
      expect(await vmRootsOf(info, VM_META_PREFIX, metaIn(info)), itemId).toEqual(await ofApp(removed(itemId, 'vms'), info));
    }

    // What may be browsed, downloaded and fetched (M6): for every root of the fixture and the refused ones, vmRootOf
    // accepts what the app's state() accepts, with the same tree root, and isVmDisk says what the app's rootKind says.
    const refused = [
      VM_META, `${VM_META}/manifest.json`, `${VM_META}/snapshots`, `${VM_META}/`, VM_META_PREFIX, '/mnt/user/domains', CONFIG, APPDATA,
    ];
    for (const [info, itemId] of [[VM, 'v1'], [VM_BARE, 'v2'], [VM_NO_META, 'v3']] as const) {
      const ref = removed(itemId, 'vms');
      const candidates = [...new Set([...info.paths, ...VM_SMALL.map((small) => `${VM_META}/${small.name}`), ...refused])];
      for (const root of candidates) {
        const program = (() => {
          try {
            return vmRootOf(info, root, VM_META_PREFIX).treeRoot;
          } catch (err) {
            if (err instanceof StateRootError) return 'refused';
            throw err;
          }
        })();
        const app = await service.state(ref, info.id, undefined, root).then(
          (one) => one.treeRoot,
          (err: unknown) => (err instanceof StateRootError ? 'refused' : Promise.reject(err)),
        );
        expect(program, `${itemId} ${root}`).toBe(app);
        const appKind = app === 'refused' ? 'refused' : await service.rootKind(ref, info.id, root);
        expect(isVmDisk(info, root, VM_META_PREFIX), `${itemId} ${root}`).toBe(appKind === 'disk');
      }
    }
  });
});
