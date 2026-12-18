import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../store/db.ts';
import { ItemStore } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { TargetStore } from '../store/targets.ts';
import { areaOfRef, folderRef, restoreFolders, type CatalogDeps } from './catalog.ts';

const BOX = { host: 'box.example', port: 23, user: 'u1', path: '/home/backup', auth: 'key' as const };

describe('the catalog of restoring', () => {
  let dir: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let pairs: PairStore;
  let targets: TargetStore;
  let deps: CatalogDeps;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-catalog-'));
    db = openDatabase(dir);
    items = new ItemStore(db);
    pairs = new PairStore(db);
    targets = new TargetStore(db);
    deps = { items, pairs, targets };
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists every folder with the targets of its pairs, in the house first, and says which are ticked', () => {
    // The target over the internet is made first: the order is by kind, not by age.
    const box = targets.add({ name: 'Storage Box', kind: 'storagebox', repoId: 'r1', settings: BOX });
    const disk = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disks/usb', repoId: 'r2' });
    const fotos = items.addFolder('/mnt/user/Fotos', [], [box.id]);
    const docs = items.addFolder('/mnt/user/Dokumente', [], [disk.id]);
    const neu = items.addFolder('/mnt/user/Ärger', [], [disk.id]);
    pairs.ensure(fotos.id, box.id);
    pairs.ensure(fotos.id, disk.id);
    pairs.ensure(docs.id, disk.id);
    items.update(fotos.id, { enabled: false });

    expect(restoreFolders(deps)).toEqual([
      { itemId: neu.id, name: 'Ärger', path: '/mnt/user/Ärger', enabled: true, targets: [] },
      {
        itemId: docs.id, name: 'Dokumente', path: '/mnt/user/Dokumente', enabled: true,
        targets: [{ id: disk.id, name: 'Lokale Platte', kind: 'local', ticked: true }],
      },
      {
        itemId: fotos.id, name: 'Fotos', path: '/mnt/user/Fotos', enabled: false,
        targets: [
          { id: disk.id, name: 'Lokale Platte', kind: 'local', ticked: false },
          { id: box.id, name: 'Storage Box', kind: 'storagebox', ticked: true },
        ],
      },
    ]);
  });

  it('orders folders of the same name by id', () => {
    const a = items.addFolder('/mnt/user/Fotos', []);
    const b = items.addFolder('/mnt/disk1/Fotos', []);
    expect(restoreFolders(deps).map((f) => f.itemId)).toEqual([a.id, b.id].sort());
  });

  it('refers to a folder of the app only with a pair in this target, and to any other id as a former folder', () => {
    const disk = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disks/usb', repoId: 'r2' });
    const other = targets.add({ name: 'SFTP', kind: 'local', location: '/mnt/disks/zwei', repoId: 'r3' });
    const docs = items.addFolder('/mnt/user/Dokumente', [], [disk.id, other.id]);
    pairs.ensure(docs.id, disk.id);

    expect(folderRef(deps, disk.id, docs.id)).toEqual({ kind: 'app', item: docs, target: disk });
    // Ticked, but without a pair row there.
    expect(folderRef(deps, other.id, docs.id)).toBeNull();
    expect(folderRef(deps, disk.id, 'alt-123')).toEqual({ kind: 'former', itemId: 'alt-123', target: disk, area: 'folders' });
    expect(folderRef(deps, disk.id, 'alt-123', 'docker')).toEqual({ kind: 'former', itemId: 'alt-123', target: disk, area: 'docker' });
    expect(folderRef(deps, disk.id, 'a/b')).toBeNull();
    expect(folderRef(deps, disk.id, '')).toBeNull();
    expect(folderRef(deps, disk.id, 'x'.repeat(65))).toBeNull();
    expect(folderRef(deps, 'kein-ziel', docs.id)).toBeNull();
    expect(folderRef(deps, 'kein-ziel', 'alt-123')).toBeNull();
  });

  it('lists containers after the folders, container: true; a ref of a container says docker', () => {
    const disk = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disks/usb', repoId: 'r2' });
    const folder = items.addFolder('/mnt/user/Zebra', [], [disk.id]);
    const other = items.addFolder('/mnt/user/Dummy', [], [disk.id]);
    db.prepare("update items set kind = 'docker', ref = 'nextcloud', name = 'Nextcloud' where id = ?").run(other.id);
    pairs.ensure(folder.id, disk.id);
    pairs.ensure(other.id, disk.id);
    const rows = restoreFolders(deps);
    expect(rows.map((row) => [row.name, row.container, row.path])).toEqual([['Zebra', undefined, '/mnt/user/Zebra'], ['Nextcloud', true, '']]);
    expect(rows[1]!.targets).toEqual([{ id: disk.id, name: 'Lokale Platte', kind: 'local', ticked: true }]);
    expect(areaOfRef(folderRef(deps, disk.id, other.id)!)).toBe('docker');
    expect(areaOfRef(folderRef(deps, disk.id, folder.id)!)).toBe('folders');
    expect(areaOfRef(folderRef(deps, disk.id, 'alt-1')!)).toBe('folders');
    // A removed entry has the area it was asked with (P46).
    expect(areaOfRef(folderRef(deps, disk.id, 'alt-1', 'docker')!)).toBe('docker');
  });

  it('lists VMs after the containers with vm true and an empty path; a ref of a VM says vms', () => {
    const disk = targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disks/usb', repoId: 'r2' });
    const folder = items.addFolder('/mnt/user/Zebra', [], [disk.id]);
    const box = items.addFolder('/mnt/user/Dummy', [], [disk.id]);
    const vm = items.addFolder('/mnt/user/Dummy2', [], [disk.id]);
    db.prepare("update items set kind = 'docker', ref = 'nextcloud', name = 'Nextcloud' where id = ?").run(box.id);
    db.prepare("update items set kind = 'vms', ref = '5a8b3c1e-0f7d-4b2a-9c61-7e2d4f8a1b30', name = 'Windows 11' where id = ?").run(vm.id);
    for (const one of [folder, box, vm]) pairs.ensure(one.id, disk.id);
    const rows = restoreFolders(deps);
    expect(rows.map((row) => [row.name, row.container, row.vm, row.path])).toEqual([
      ['Zebra', undefined, undefined, '/mnt/user/Zebra'], ['Nextcloud', true, undefined, ''], ['Windows 11', undefined, true, ''],
    ]);
    expect(rows[2]!.targets).toEqual([{ id: disk.id, name: 'Lokale Platte', kind: 'local', ticked: true }]);
    expect(areaOfRef(folderRef(deps, disk.id, vm.id)!)).toBe('vms');
    expect(areaOfRef(folderRef(deps, disk.id, 'alt-1', 'vms')!)).toBe('vms');
  });
});
