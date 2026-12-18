import { describe, expect, it } from 'vitest';
import type { SnapshotInfo } from '../restic/parse.ts';
import { formerFolders } from './former.ts';

const ID1 = '1'.repeat(64);
const ID2 = '2'.repeat(64);
const ID3 = '3'.repeat(64);
const ID4 = '4'.repeat(64);
const ID5 = '5'.repeat(64);

const st = (id: string, item: string, host: string, path: string, time: string, tags = ['kind-folder', `item-${item}`, 'name-x']): SnapshotInfo =>
  ({ id, time, host, tags, paths: [path], summary: null });

describe('formerFolders', () => {
  it('lists only states of this host as former folders', () => {
    const list = [st(ID1, 'alt', 'unraid', '/mnt/user/ub-test', '2026-11-01T03:00:00+01:00'),
      st(ID3, 'fremd', 'anderer-server', '/mnt/user/x', '2026-11-02T03:00:00+01:00'),
      st(ID4, 'i1', 'unraid', '/mnt/user/Dokumente', '2026-11-02T03:00:00+01:00'),
      st(ID5, 'ohne', 'unraid', '/mnt/user/y', '2026-11-02T03:00:00+01:00', ['kind-folder'])];
    expect(formerFolders(list, new Set(['i1']), 'unraid').map((f) => f.itemId)).toEqual(['alt']);
  });

  it('names a former folder after the path of its newest state', () => {
    const list = [st(ID1, 'alt', 'unraid', '/mnt/user/ub-test', '2026-11-01T03:00:00+01:00'),
      st(ID2, 'alt', 'unraid', '/mnt/user/ub-test-neu', '2026-11-02T03:00:00+01:00')];
    expect(formerFolders(list, new Set(), 'unraid')).toEqual([{ itemId: 'alt', name: 'ub-test-neu', path: '/mnt/user/ub-test-neu', states: 2 }]);
  });

  it('takes only states that carry kind-folder beside the item tag', () => {
    const list = [st(ID1, 'alt', 'unraid', '/mnt/user/a', '2026-11-01T03:00:00+01:00', ['item-alt', 'name-x'])];
    expect(formerFolders(list, new Set(), 'unraid')).toEqual([]);
  });

  it('sorts by name in German and by id under the same name', () => {
    const list = [st(ID1, 'z', 'unraid', '/mnt/user/Ärger', '2026-11-01T03:00:00+01:00'),
      st(ID2, 'b', 'unraid', '/mnt/user/Zeit', '2026-11-01T03:00:00+01:00'),
      st(ID3, 'a', 'unraid', '/mnt/other/Ärger', '2026-11-01T03:00:00+01:00'),
      st(ID4, 'c', 'unraid', '/mnt/user/Bilder', '2026-11-01T03:00:00+01:00')];
    expect(formerFolders(list, new Set(), 'unraid').map((f) => [f.name, f.itemId])).toEqual([
      ['Ärger', 'a'], ['Ärger', 'z'], ['Bilder', 'c'], ['Zeit', 'b'],
    ]);
  });

  it("lists every host's folders when no host is given", () => {
    const list = [st(ID1, 'alt', 'unraid', '/mnt/user/ub-test', '2026-11-01T03:00:00+01:00'),
      st(ID2, 'alt', 'anderer-server', '/mnt/user/ub-test-neu', '2026-11-02T03:00:00+01:00'),
      st(ID3, 'fremd', 'anderer-server', '/mnt/user/x', '2026-11-02T03:00:00+01:00'),
      st(ID4, 'i1', 'unraid', '/mnt/user/Dokumente', '2026-11-02T03:00:00+01:00'),
      st(ID5, 'ohne', 'unraid', '/mnt/user/y', '2026-11-02T03:00:00+01:00', ['kind-folder'])];
    // The states of both hosts in one group, named after the newest of them; still only ids that appIds lacks.
    expect(formerFolders(list, new Set(['i1']), null)).toEqual([
      { itemId: 'alt', name: 'ub-test-neu', path: '/mnt/user/ub-test-neu', states: 2 },
      { itemId: 'fremd', name: 'x', path: '/mnt/user/x', states: 1 },
    ]);
    // A host given still takes only its own.
    expect(formerFolders(list, new Set(['i1']), 'unraid').map((f) => [f.itemId, f.states])).toEqual([['alt', 1]]);
  });

  it('formerFolders with kind-docker finds removed containers; the default stays kind-folder', () => {
    const list = [st(ID1, 'alt', 'unraid', '/mnt/user/appdata/nextcloud', '2026-11-01T03:00:00+01:00', ['kind-docker', 'item-alt']),
      st(ID2, 'ordner', 'unraid', '/mnt/user/Dokumente', '2026-11-01T03:00:00+01:00')];
    expect(formerFolders(list, new Set(), 'unraid').map((f) => f.itemId)).toEqual(['ordner']);
    expect(formerFolders(list, new Set(), 'unraid', 'kind-folder').map((f) => f.itemId)).toEqual(['ordner']);
    expect(formerFolders(list, new Set(), 'unraid', 'kind-docker')).toEqual([
      { itemId: 'alt', name: 'nextcloud', path: '/mnt/user/appdata/nextcloud', states: 1 },
    ]);
  });

  it('formerFolders with kind-vm finds removed VMs, named after the folder of the first disk', () => {
    const vmTags = ['kind-vm', 'item-vm1'];
    const withMeta = { ...st(ID1, 'vm1', 'unraid', '/mnt/user/domains/Windows 11/vdisk1.img', '2026-11-01T03:00:00+01:00', vmTags),
      paths: ['/mnt/user/domains/Windows 11/vdisk1.img', '/dev/shm/unraid-backup/vm/5a8b3c1e-0f7d-4b2a-9c61-7e2d4f8a1b30'] };
    const noDisk = { ...st(ID2, 'vm2', 'unraid', '', '2026-11-01T03:00:00+01:00', ['kind-vm', 'item-vm2']),
      paths: ['/dev/shm/unraid-backup/vm/6b9c4d2f-1a8e-4c3b-8d72-8f3e5a9b2c41'] };
    expect(formerFolders([withMeta, noDisk], new Set(), 'unraid', 'kind-folder')).toEqual([]);
    expect(formerFolders([withMeta, noDisk], new Set(), 'unraid', 'kind-vm').map((f) => [f.itemId, f.name, f.states])).toEqual([
      ['vm2', '6b9c4d2f-1a8e-4c3b-8d72-8f3e5a9b2c41', 1], ['vm1', 'Windows 11', 1],
    ].sort((a, b) => (a[1] as string).localeCompare(b[1] as string, 'de')));
  });
});
