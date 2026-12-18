import type { StateRoot } from '../api-types.ts';
import type { SnapshotInfo } from '../restic/client.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { StateRootError } from './errors.ts';

// The top level of the state of a container or a VM, as pure functions (Etappe 8, Design 5.3, QD15): the program for the
// PC reads it here. The app keeps its own copy in app-restore/service.ts (roots, vmRoots, vmRoot); a shared test feeds
// both the same states (state-roots.test.ts). Nothing here reads a target: what lies in a folder of the state, the caller
// asks restic and hands in.

/** Where the description and the template of a container lie while they are backed up (as META_PREFIX of the app). */
export const META_PREFIX = '/dev/shm/unraid-backup/container/';

/** Where the description, NVRAM and TPM state of a VM lie while they are backed up (as VM_META_PREFIX of the app). */
export const VM_META_PREFIX = '/dev/shm/unraid-backup/vm/';

/** The small files of a VM's folder an owner may fetch: the description, the NVRAM file, the TPM folder (never manifest.json or snapshots/). */
export const VM_SMALL: readonly { name: 'vm.xml' | 'nvram.fd' | 'tpm'; kind: 'vm_description' | 'vm_nvram' | 'vm_tpm'; type: 'file' | 'dir' }[] = [
  { name: 'vm.xml', kind: 'vm_description', type: 'file' },
  { name: 'nvram.fd', kind: 'vm_nvram', type: 'file' },
  { name: 'tpm', kind: 'vm_tpm', type: 'dir' },
];

/**
 * The top level of a container's state: each saved path with its kind (below `metaPrefix`: `meta`, a folder) and type
 * (`typeOf(root)`: whether the state holds it as a folder); the paths, then the meta folder. `typeOf` is asked once per
 * path that is no meta folder, in the order of the state.
 */
export async function containerRootsOf(
  info: SnapshotInfo, metaPrefix: string, typeOf: (root: string) => Promise<'dir' | 'file'>,
): Promise<StateRoot[]> {
  const roots: StateRoot[] = [];
  for (const root of info.paths) {
    const meta = root.startsWith(metaPrefix);
    roots.push({ path: root, kind: meta ? 'meta' : 'path', type: meta ? 'dir' : await typeOf(root) });
  }
  return [...roots.filter((one) => one.kind === 'path'), ...roots.filter((one) => one.kind === 'meta')];
}

/** The folder of a VM in memory, <prefix><uuid>: the path of the state that lies right below `vmMetaPrefix`. */
export function vmMetaOf(info: SnapshotInfo, vmMetaPrefix: string): string | undefined {
  return info.paths.find((one) => one.startsWith(vmMetaPrefix) && one.length > vmMetaPrefix.length && !one.slice(vmMetaPrefix.length).includes('/'));
}

/**
 * A root of a VM's state the browser may ask for: a disk file (one of the state's own paths, not the folder in memory),
 * or one of the three small files of that folder. The folder itself, manifest.json and snapshots/ are none:
 * StateRootError (a StateUnsupportedError).
 */
export function vmRootOf(info: SnapshotInfo, root: string, vmMetaPrefix: string): { treeRoot: string } {
  const meta = vmMetaOf(info, vmMetaPrefix);
  if (info.paths.includes(root) && root !== meta) return { treeRoot: treePathOf(root) };
  if (meta !== undefined && VM_SMALL.some((small) => root === `${meta}/${small.name}`)) return { treeRoot: treePathOf(root) };
  throw new StateRootError();
}

/** Whether `root` is a disk file of the VM's state: one of its own paths, not the folder in memory. */
export function isVmDisk(info: SnapshotInfo, root: string, vmMetaPrefix: string): boolean {
  return info.paths.includes(root) && root !== vmMetaOf(info, vmMetaPrefix);
}

/**
 * The top level of a VM's state: the disk files, then Beschreibung, NVRAM and TPM state as far as the folder in memory
 * holds them, each with the type it must have. `inMeta(meta)`: the names and types ('dir', 'file', 'link', 'other')
 * restic lists in that folder, empty when it is none (asked only when the state holds one).
 */
export async function vmRootsOf(
  info: SnapshotInfo, vmMetaPrefix: string, inMeta: (meta: string) => Promise<ReadonlyMap<string, string>>,
): Promise<StateRoot[]> {
  const meta = vmMetaOf(info, vmMetaPrefix);
  const roots: StateRoot[] = info.paths.filter((one) => one !== meta).map((one) => ({ path: one, kind: 'vm_disk', type: 'file' }));
  if (meta === undefined) return roots;
  const found = await inMeta(meta);
  for (const small of VM_SMALL) {
    if (found.get(small.name) === small.type) roots.push({ path: `${meta}/${small.name}`, kind: small.kind, type: small.type });
  }
  return roots;
}
