import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunScope, TargetKind } from '../api-types.ts';
import { openDatabase } from '../store/db.ts';
import { ContainerStore } from '../store/containers.ts';
import { ItemStore, type Item } from '../store/items.ts';
import { PairStore } from '../store/pairs.ts';
import { TargetStore, type Target } from '../store/targets.ts';
import { AreaStore } from '../store/areas.ts';
import { SettingsStore } from '../store/settings.ts';
import { VmStore } from '../store/vms.ts';
import { pairsOf, type RunPair } from './pairs.ts';

describe('pairsOf', () => {
  let dir: string;
  let db: DatabaseSync;
  let items: ItemStore;
  let targets: TargetStore;
  let pairs: PairStore;
  let containers: ContainerStore;
  /** In the house, made first. */
  let local: Target;
  /** In the house, made after the box: the house comes first all the same. */
  let usb: Target;
  /** Over the internet, made before the usb disk. */
  let box: Target;

  const box1 = { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' } as const;
  const addTarget = (name: string, kind: TargetKind, createdAt: string): Target => {
    const store = new TargetStore(db, () => new Date(createdAt));
    return kind === 'local' || kind === 'usb'
      ? store.add({ name, kind, location: path.join(dir, name), repoId: name.padEnd(64, '0') })
      : store.add({ name, kind, repoId: name.padEnd(64, '0'), settings: box1 });
  };
  const folder = (name: string, targetIds: string[]): Item => items.addFolder(path.join(dir, 'shares', name), [], targetIds);
  const deps = () => ({ items, targets, pairs });
  /** Each pair as "folder > target". */
  const named = (found: RunPair[]): string[] => found.map(({ item, target }) => `${item.name} > ${target.name}`);
  const of = (scope: RunScope) => pairsOf(deps(), scope);
  /** A complete first backup of the folder into the target. */
  const complete = (item: Item, target: Target): void => {
    pairs.ensure(item.id, target.id);
    pairs.update(item.id, target.id, { firstComplete: true, lastResult: 'ok' });
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-pairs-'));
    db = openDatabase(path.join(dir, 'config'));
    items = new ItemStore(db);
    targets = new TargetStore(db);
    pairs = new PairStore(db);
    containers = new ContainerStore(db);
    local = addTarget('Lokale Platte', 'local', '2026-12-01T10:00:00.000Z');
    box = addTarget('Storage Box', 'storagebox', '2026-12-01T10:00:01.000Z');
    usb = addTarget('USB', 'usb', '2026-12-01T10:00:02.000Z');
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives each switched-on folder its present targets, the house first, then by age', () => {
    const fotos = folder('Fotos', [box.id, usb.id, local.id]);
    const dokumente = folder('Dokumente', [usb.id]);
    complete(fotos, box);
    const off = folder('Musik', [local.id]);
    items.update(off.id, { enabled: false });
    const result = of({ kind: 'all' });
    expect(named(result.pairs)).toEqual([
      'Fotos > Lokale Platte', 'Fotos > USB', 'Fotos > Storage Box', 'Dokumente > USB',
    ]);
    expect(result.withoutTarget).toEqual([]);
    expect(result.pairs[0]!.item).toEqual(fotos);
    expect(result.pairs[0]!.target).toEqual(local);
    expect(named(of({ kind: 'area', area: 'folders' }).pairs)).toEqual(named(result.pairs));
    expect(of({ kind: 'area', area: 'docker' })).toEqual({ pairs: [], withoutTarget: [] });
    expect(named(of({ kind: 'item', itemId: dokumente.id }).pairs)).toEqual(['Dokumente > USB']);
    expect(of({ kind: 'item', itemId: off.id })).toEqual({ pairs: [], withoutTarget: [] });
    expect(of({ kind: 'item', itemId: 'unbekannt' })).toEqual({ pairs: [], withoutTarget: [] });
  });

  it('puts the unfinished first uploads at the end of the whole run, in their order', () => {
    const fotos = folder('Fotos', [local.id, box.id]);
    const dokumente = folder('Dokumente', [box.id, local.id]);
    const musik = folder('Musik', [box.id]);
    // Fotos began its first upload; Dokumente never tried; Musik is complete at the box.
    pairs.ensure(fotos.id, box.id);
    pairs.setUpload(fotos.id, box.id, { doneBytes: 100 });
    complete(musik, box);
    expect(named(of({ kind: 'all' }).pairs)).toEqual([
      'Fotos > Lokale Platte', 'Dokumente > Lokale Platte', 'Musik > Storage Box', 'Fotos > Storage Box', 'Dokumente > Storage Box',
    ]);
    // A first backup in the house is never put at the end.
    expect(named(of({ kind: 'item', itemId: dokumente.id }).pairs)).toEqual(['Dokumente > Lokale Platte', 'Dokumente > Storage Box']);
  });

  it('takes for a target the switched-on folders that tick it, each with that target only', () => {
    const fotos = folder('Fotos', [local.id, box.id]);
    folder('Dokumente', [local.id]);
    folder('Musik', [box.id]);
    const off = folder('Archiv', [box.id]);
    items.update(off.id, { enabled: false });
    complete(fotos, box);
    expect(named(of({ kind: 'target', targetId: box.id }).pairs)).toEqual(['Fotos > Storage Box', 'Musik > Storage Box']);
    expect(named(of({ kind: 'target', targetId: local.id }).pairs)).toEqual(['Fotos > Lokale Platte', 'Dokumente > Lokale Platte']);
    expect(of({ kind: 'target', targetId: 'weg' })).toEqual({ pairs: [], withoutTarget: [] });
  });

  it('takes for the run uploads only the begun first uploads', () => {
    const fotos = folder('Fotos', [local.id, box.id]);
    const dokumente = folder('Dokumente', [box.id]);
    folder('Musik', [box.id]);
    pairs.ensure(dokumente.id, box.id);
    pairs.setUpload(dokumente.id, box.id, { doneBytes: 5 });
    pairs.ensure(fotos.id, box.id);
    pairs.setUpload(fotos.id, box.id, { doneBytes: 7 });
    expect(named(of({ kind: 'uploads' }).pairs)).toEqual(['Fotos > Storage Box', 'Dokumente > Storage Box']);
    expect(of({ kind: 'uploads' }).withoutTarget).toEqual([]);
  });

  /** A container entry, switched on or off, ticking the targets. */
  const box2 = (name: string, targetIds: string[], enabled = true): Item => {
    const entry = containers.ensureItem(name);
    return items.update(entry.id, { enabled, targetIds });
  };

  it('puts container pairs after all folder pairs', () => {
    const nextcloud = box2('nextcloud', [local.id]);
    folder('Fotos', [local.id]);
    folder('Dokumente', [local.id]);
    expect(named(of({ kind: 'all' }).pairs)).toEqual(['Fotos > Lokale Platte', 'Dokumente > Lokale Platte', 'nextcloud > Lokale Platte']);
    expect(of({ kind: 'all' }).pairs.map((pair) => pair.item.kind)).toEqual(['folders', 'folders', 'docker']);
    expect(of({ kind: 'item', itemId: nextcloud.id }).pairs[0]!.item).toEqual(nextcloud);
  });

  it('gives a container with two targets two pairs, one after the other', () => {
    box2('nextcloud', [box.id, usb.id, local.id]);
    complete(items.list('docker')[0]!, box);
    expect(named(of({ kind: 'all' }).pairs)).toEqual(['nextcloud > Lokale Platte', 'nextcloud > USB', 'nextcloud > Storage Box']);
  });

  it('area docker gives only the switched-on containers', () => {
    folder('Fotos', [local.id]);
    box2('nextcloud', [local.id]);
    box2('mariadb', [local.id]);
    box2('aus', [local.id], false);
    expect(named(of({ kind: 'area', area: 'docker' }).pairs)).toEqual(['nextcloud > Lokale Platte', 'mariadb > Lokale Platte']);
    expect(named(of({ kind: 'area', area: 'folders' }).pairs)).toEqual(['Fotos > Lokale Platte']);
    expect(of({ kind: 'area', area: 'vms' })).toEqual({ pairs: [], withoutTarget: [] });
  });

  it('a switched-off container is in no scope', () => {
    const off = box2('nextcloud', [local.id], false);
    expect(of({ kind: 'all' })).toEqual({ pairs: [], withoutTarget: [] });
    expect(of({ kind: 'item', itemId: off.id })).toEqual({ pairs: [], withoutTarget: [] });
    expect(of({ kind: 'target', targetId: local.id })).toEqual({ pairs: [], withoutTarget: [] });
  });

  it('target scope takes the containers ticking it', () => {
    box2('nextcloud', [local.id, box.id]);
    box2('mariadb', [usb.id]);
    folder('Fotos', [local.id]);
    expect(named(of({ kind: 'target', targetId: local.id }).pairs)).toEqual(['Fotos > Lokale Platte', 'nextcloud > Lokale Platte']);
    expect(named(of({ kind: 'target', targetId: usb.id }).pairs)).toEqual(['mariadb > USB']);
  });

  it('an unfinished first upload of a folder still waits at the end of the folders, before the containers', () => {
    folder('Fotos', [box.id, local.id]);
    folder('Musik', [local.id]);
    box2('nextcloud', [local.id]);
    expect(named(of({ kind: 'all' }).pairs)).toEqual([
      'Fotos > Lokale Platte', 'Musik > Lokale Platte', 'Fotos > Storage Box', 'nextcloud > Lokale Platte',
    ]);
  });

  /** A VM entry (kind 'vms', ref the UUID), switched on or off, ticking the targets. */
  const vm = (name: string, uuid: string, targetIds: string[], enabled = true): Item => {
    const entry = new VmStore(db, items, new AreaStore(db), new SettingsStore(db)).ensureItem(uuid, name);
    return items.update(entry.id, { enabled, targetIds });
  };

  it('vm pairs come after containers', () => {
    const windows = vm('Windows 11', '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', [box.id, local.id]);
    vm('Home Assistant', '5f2c8d3b-0e4a-4b7f-9c6d-2a3b4c5d6e7f', [local.id]);
    box2('nextcloud', [local.id]);
    folder('Fotos', [box.id, local.id]);
    vm('Aus', '6a3d9e4c-1f5b-4c80-ad7e-3b4c5d6e7f80', [local.id], false);
    // The VMs in the order of their entries, after the folders (and their unfinished first upload) and the containers;
    // a VM's first backup over the internet does not wait at the end.
    expect(named(of({ kind: 'all' }).pairs)).toEqual([
      'Fotos > Lokale Platte', 'Fotos > Storage Box', 'nextcloud > Lokale Platte',
      'Windows 11 > Lokale Platte', 'Windows 11 > Storage Box', 'Home Assistant > Lokale Platte',
    ]);
    expect(of({ kind: 'all' }).pairs.map((pair) => pair.item.kind)).toEqual(['folders', 'folders', 'docker', 'vms', 'vms', 'vms']);
    expect(named(of({ kind: 'target', targetId: box.id }).pairs)).toEqual(['Fotos > Storage Box', 'Windows 11 > Storage Box']);
    expect(named(of({ kind: 'item', itemId: windows.id }).pairs)).toEqual(['Windows 11 > Lokale Platte', 'Windows 11 > Storage Box']);
  });

  it('scope area vms', () => {
    folder('Fotos', [local.id]);
    box2('nextcloud', [local.id]);
    vm('Windows 11', '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', [local.id]);
    const none = vm('Ubuntu Server', '7b4e0f5d-2a6c-4d91-be8f-4c5d6e7f8091', []);
    vm('Aus', '6a3d9e4c-1f5b-4c80-ad7e-3b4c5d6e7f80', [local.id], false);
    expect(named(of({ kind: 'area', area: 'vms' }).pairs)).toEqual(['Windows 11 > Lokale Platte']);
    expect(of({ kind: 'area', area: 'vms' }).withoutTarget.map((item) => item.id)).toEqual([none.id]);
    expect(named(of({ kind: 'area', area: 'docker' }).pairs)).toEqual(['nextcloud > Lokale Platte']);
    expect(named(of({ kind: 'area', area: 'folders' }).pairs)).toEqual(['Fotos > Lokale Platte']);
  });

  it('a target run with areas holds only the entries of those kinds; without areas all three', () => {
    folder('Fotos', [local.id]);
    box2('nextcloud', [local.id]);
    vm('Windows 11', '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', [local.id]);
    const all = ['Fotos > Lokale Platte', 'nextcloud > Lokale Platte', 'Windows 11 > Lokale Platte'];
    expect(named(of({ kind: 'target', targetId: local.id }).pairs)).toEqual(all);
    expect(named(of({ kind: 'target', targetId: local.id, areas: ['docker'] }).pairs)).toEqual(['nextcloud > Lokale Platte']);
    expect(named(of({ kind: 'target', targetId: local.id, areas: ['folders', 'vms'] }).pairs)).toEqual([
      'Fotos > Lokale Platte', 'Windows 11 > Lokale Platte',
    ]);
    expect(named(of({ kind: 'target', targetId: local.id, areas: ['vms'] }).pairs)).toEqual(['Windows 11 > Lokale Platte']);
    expect(named(of({ kind: 'target', targetId: local.id, areas: ['folders', 'docker', 'vms'] }).pairs)).toEqual(all);
    // Another target's run with areas takes nothing of this one; withoutTarget stays empty for a target run.
    expect(of({ kind: 'target', targetId: usb.id, areas: ['docker'] })).toEqual({ pairs: [], withoutTarget: [] });
  });

  /** A begun first copy (Teil 5): only a copy sets upload_* at a container or a VM. */
  const begun = (entry: Item, target: Target, doneBytes: number): void => {
    pairs.ensure(entry.id, target.id);
    pairs.setUpload(entry.id, target.id, { doneBytes });
  };

  it('uploads holds the begun first copies of containers and VMs after the folders', () => {
    const windows = vm('Windows 11', '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', [local.id, box.id]);
    const nextcloud = box2('nextcloud', [local.id, box.id]);
    const fotos = folder('Fotos', [box.id]);
    begun(windows, box, 5);
    begun(nextcloud, box, 7);
    begun(fotos, box, 9);
    const result = of({ kind: 'uploads' });
    // The folders first; then containers and VMs in the order of resumable() (by entry).
    expect(named(result.pairs)).toEqual(['Fotos > Storage Box', 'Windows 11 > Storage Box', 'nextcloud > Storage Box']);
    expect(result.pairs.map((found) => found.item.kind)).toEqual(['folders', 'vms', 'docker']);
    expect(result.pairs[1]!.item).toEqual(items.get(windows.id));
    expect(result.pairs[2]!.target).toEqual(box);
    expect(result.withoutTarget).toEqual([]);
  });

  it('uploads still holds no container or VM pair without a begun upload', () => {
    const windows = vm('Windows 11', '4e1b7c2a-9d3f-4a6e-8b5c-1f2e3d4c5b6a', [local.id, box.id]);
    const nextcloud = box2('nextcloud', [box.id]);
    const off = box2('mariadb', [box.id], false);
    const homeAssistant = vm('Home Assistant', '5f2c8d3b-0e4a-4b7f-9c6d-2a3b4c5d6e7f', [box.id]);
    // Never tried; a direct backup without upload; a complete first copy; switched off; no longer ticking the box.
    pairs.ensure(windows.id, box.id);
    complete(nextcloud, box);
    begun(off, box, 5);
    begun(homeAssistant, box, 5);
    pairs.update(homeAssistant.id, box.id, { firstComplete: true });
    const untick = box2('immich', [box.id]);
    begun(untick, box, 5);
    items.update(untick.id, { targetIds: [local.id] });
    // A begun upload into a target in the house does not count either.
    begun(windows, local, 5);
    expect(of({ kind: 'uploads' })).toEqual({ pairs: [], withoutTarget: [] });
  });

  it('names the folders without a present target apart', () => {
    const none = folder('Fotos', []);
    const gone = folder('Dokumente', ['weg']);
    folder('Musik', [local.id, 'weg']);
    const result = of({ kind: 'all' });
    expect(named(result.pairs)).toEqual(['Musik > Lokale Platte']);
    expect(result.withoutTarget.map((item) => item.id)).toEqual([none.id, gone.id]);
    expect(of({ kind: 'item', itemId: none.id })).toEqual({ pairs: [], withoutTarget: [none] });
  });
});
