import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateIndex } from '../../server/src/app-restore/state-index.ts';
import type { DirListing, TreeEntry } from '../../server/src/restic/client.ts';
import { STATE_INDEX_CHUNK } from '../../server/src/restore/caps.ts';
import { MemoryStateIndex } from './state-memory.ts';

// The file list of states in the program's memory: the same answers as the app's StateIndex (on SQLite), over the same
// nodes. The cases mirror server/src/app-restore/state-index.test.ts; the last one feeds both and compares.

const T1 = 'ziel-1';
const T2 = 'ziel-2';
const S1 = '1'.repeat(64);
const S2 = '2'.repeat(64);
const S3 = '3'.repeat(64);
const S4 = '4'.repeat(64);
const M = '2026-11-01T03:00:00+01:00';

const dir = (p: string): TreeEntry => ({ path: p, name: path.posix.basename(p), type: 'dir', size: null, mtime: M });
const file = (p: string, size = 3): TreeEntry => ({ path: p, name: path.posix.basename(p), type: 'file', size, mtime: M });

/** A state as `ls --recursive` prints it: depth first, every folder before what it holds, names in order. */
function tree(many = STATE_INDEX_CHUNK * 2 + 5): TreeEntry[] {
  const big = Array.from({ length: many }, (_, i) => file(`/mnt/user/Dokumente/Viele/d${String(i).padStart(5, '0')}.txt`, i));
  return [
    dir('/mnt'),
    dir('/mnt/user'),
    dir('/mnt/user/Dokumente'),
    file('/mnt/user/Dokumente/"zitiert".txt'),
    dir('/mnt/user/Dokumente/Leer'),
    dir('/mnt/user/Dokumente/Viele'),
    ...big,
    dir('/mnt/user/Dokumente/Verträge'),
    dir('/mnt/user/Dokumente/Verträge/2026'),
    file('/mnt/user/Dokumente/Verträge/2026/Miete ü.pdf', 5),
    { path: '/mnt/user/Dokumente/Verträge/kurz', name: 'kurz', type: 'link', size: null, mtime: null },
    file('/mnt/user/Dokumente/Verträge/back\\slash.txt'),
    file('/mnt/user/Dokumente/Verträge/zeilen\numbruch.txt'),
    file('/mnt/user/Dokumente/z.txt'),
  ];
}

/** What ResticClient.listDir answers for `treePath`, from the nodes restic prints (the same rule as listDir). */
function listDirOf(nodes: readonly TreeEntry[], treePath: string, max: number): DirListing {
  const prefix = treePath.endsWith('/') ? treePath : `${treePath}/`;
  const listing: DirListing = { found: false, entries: [], truncated: false };
  for (const node of nodes) {
    if (node.path === treePath) {
      listing.found = node.type === 'dir';
      continue;
    }
    const rest = node.path.startsWith(prefix) ? node.path.slice(prefix.length) : '';
    if (rest === '' || rest.includes('/')) continue;
    if (listing.entries.length >= max) {
      listing.truncated = true;
      break;
    }
    listing.entries.push({ name: node.name, type: node.type, size: node.size, mtime: node.mtime });
  }
  return listing;
}

const folderPaths = (nodes: readonly TreeEntry[]): string[] => nodes.filter((node) => node.type === 'dir').map((node) => node.path);

let clock: number;

function make(over: ConstructorParameters<typeof MemoryStateIndex>[0] = {}): MemoryStateIndex {
  return new MemoryStateIndex({ now: () => clock, ...over });
}

/** Walks `nodes` into the index as a finished state. */
function write(index: MemoryStateIndex | StateIndex, targetId: string, stateId: string, nodes: readonly TreeEntry[]): void {
  const writer = index.begin(targetId, stateId);
  if (writer === null) throw new Error('no writer');
  for (const node of nodes) expect(writer.add(node)).toBe(true);
  writer.finish();
}

beforeEach(() => {
  clock = 1_000_000;
});

describe('MemoryStateIndex', () => {
  it('answers every folder of a walked state as listDir would, with max and truncated', () => {
    const index = make();
    const nodes = tree();
    write(index, T1, S1, nodes);
    expect(index.status(T1, S1)).toBe('complete');
    // The top too: restic prints no node for it, so listDir answers its entries with found false.
    const folders = ['/', ...folderPaths(nodes)];
    for (const at of folders) {
      for (const max of [1, 2, STATE_INDEX_CHUNK, STATE_INDEX_CHUNK + 1, 20_000]) {
        expect(index.lookup(T1, S1, at, max), `${at} ${max}`).toEqual(listDirOf(nodes, at, max));
      }
    }
    // Byte for byte: the same keys in the same order, a name with every character JSON escapes.
    const contracts = index.lookup(T1, S1, '/mnt/user/Dokumente/Verträge', 20_000)!;
    expect(JSON.stringify(contracts)).toBe(JSON.stringify(listDirOf(nodes, '/mnt/user/Dokumente/Verträge', 20_000)));
    expect(contracts.entries.map((entry) => entry.name)).toEqual(['2026', 'kurz', 'back\\slash.txt', 'zeilen\numbruch.txt']);
    // An empty folder is held, with no entries; a folder of more than one chunk whole.
    expect(index.lookup(T1, S1, '/mnt/user/Dokumente/Leer', 10)).toEqual({ found: true, entries: [], truncated: false });
    expect(index.lookup(T1, S1, '/mnt/user/Dokumente/Viele', 20_000)!.entries).toHaveLength(STATE_INDEX_CHUNK * 2 + 5);
    // A file, a path the state does not have: not found, as listDir says.
    expect(index.lookup(T1, S1, '/mnt/user/Dokumente/z.txt', 10)).toEqual({ found: false, entries: [], truncated: false });
    expect(index.lookup(T1, S1, '/mnt/user/Fehlt', 10)).toEqual({ found: false, entries: [], truncated: false });
    // Another state, another target: unknown.
    expect(index.lookup(T1, S2, '/mnt', 10)).toBeNull();
    expect(index.lookup(T2, S1, '/mnt', 10)).toBeNull();
    expect(index.status(T1, S2)).toBeNull();
  });

  it('knows a folder the walk has left while it goes on, and nothing more', () => {
    const index = make();
    const writer = index.begin(T1, S1)!;
    expect(index.status(T1, S1)).toBe('building');
    // A state being written gives no second writer.
    expect(index.begin(T1, S1)).toBeNull();
    for (const node of [dir('/a'), dir('/a/b'), file('/a/b/x.txt'), dir('/a/c')]) writer.add(node);
    // /a/b is left (the walk is in /a/c now); /a and /a/c are open, a path not met yet is unknown, not missing.
    expect(index.lookup(T1, S1, '/a/b', 10)).toEqual({ found: true, entries: [{ name: 'x.txt', type: 'file', size: 3, mtime: M }], truncated: false });
    expect(index.lookup(T1, S1, '/a', 10)).toBeNull();
    expect(index.lookup(T1, S1, '/a/c', 10)).toBeNull();
    expect(index.lookup(T1, S1, '/z', 10)).toBeNull();
    writer.add(file('/z.txt'));
    expect(index.lookup(T1, S1, '/a/c', 10)).toEqual({ found: true, entries: [], truncated: false });
    expect(index.lookup(T1, S1, '/a', 10)!.entries.map((entry) => entry.name)).toEqual(['b', 'c']);
    writer.finish();
    expect(index.lookup(T1, S1, '/z', 10)).toEqual({ found: false, entries: [], truncated: false });
    expect(index.lookup(T1, S1, '/', 10)!.entries.map((entry) => entry.name)).toEqual(['a', 'z.txt']);
    // A complete state gives no writer.
    expect(index.begin(T1, S1)).toBeNull();
  });

  it('does not hold a folder of a state still building before all its chunks are written', () => {
    const index = make({ chunk: 2 });
    const writer = index.begin(T1, S1)!;
    for (const node of [dir('/a'), file('/a/1'), file('/a/2'), file('/a/3')]) writer.add(node);
    // Two chunks' worth is on its way, but /a is still open.
    expect(index.lookup(T1, S1, '/a', 10)).toBeNull();
    writer.add(dir('/b'));
    expect(index.lookup(T1, S1, '/a', 10)!.entries.map((entry) => entry.name)).toEqual(['1', '2', '3']);
  });

  it('removes what a writer wrote when it abandons, and a node out of order abandons nothing by itself', () => {
    const index = make();
    const writer = index.begin(T1, S1)!;
    for (const node of [dir('/a'), file('/a/x.txt'), dir('/b')]) writer.add(node);
    expect(index.lookup(T1, S1, '/a', 10)).not.toBeNull();
    // A node whose folder is not open: restic's order broken.
    expect(() => writer.add(file('/a/spaet.txt'))).toThrow();
    expect(() => writer.add(file('relative'))).toThrow();
    expect(index.lookup(T1, S1, '/a', 10)).not.toBeNull();
    expect(index.lookup(T1, S1, '/b', 10)).toBeNull();
    writer.abandon();
    expect(index.lookup(T1, S1, '/a', 10)).toBeNull();
    expect(index.status(T1, S1)).toBeNull();
    // After abandon, nothing more.
    expect(writer.add(dir('/c'))).toBe(false);
    writer.finish();
    expect(index.status(T1, S1)).toBeNull();
    // It may be written anew.
    write(index, T1, S1, [dir('/a'), file('/a/x.txt')]);
    expect(index.lookup(T1, S1, '/a', 10)!.entries).toHaveLength(1);
    // After finish, abandon changes nothing.
    const done = index.begin(T1, S2)!;
    done.add(dir('/a'));
    done.finish();
    done.abandon();
    expect(index.status(T1, S2)).toBe('complete');
  });

  it('marks a state with too many entries too big and never writes it again', () => {
    const index = make({ entriesMax: 3 });
    const writer = index.begin(T1, S1)!;
    expect(writer.add(dir('/a'))).toBe(true);
    expect(writer.add(file('/a/1'))).toBe(true);
    expect(writer.add(file('/a/2'))).toBe(true);
    expect(writer.add(file('/a/3'))).toBe(false);
    expect(index.status(T1, S1)).toBe('too_big');
    expect(index.lookup(T1, S1, '/', 10)).toBeNull();
    expect([...index.walk(T1, S1, '/')]).toEqual([]);
    // Nothing the writer does after it changes that.
    expect(writer.add(file('/a/4'))).toBe(false);
    writer.abandon();
    writer.finish();
    expect(index.status(T1, S1)).toBe('too_big');
    expect(index.begin(T1, S1)).toBeNull();
    // A state with exactly the most entries is held.
    write(index, T1, S2, [dir('/a'), file('/a/1'), file('/a/2')]);
    expect(index.status(T1, S2)).toBe('complete');
  });

  it('drops the state used longest ago once all hold too much, never the one just finished', () => {
    // Each state alone a little under the most bytes: two never fit together.
    const nodes = (n: number): TreeEntry[] => [dir('/a'), ...Array.from({ length: n }, (_, i) => file(`/a/${'n'.repeat(40)}${i}`))];
    const bytesOf = (nodeList: TreeEntry[]): number => {
      // One state alone in a big index: what it needs is what a cap of 1 byte below it would still refuse next to another.
      let low = 1;
      let high = 1 << 24;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const probe = make({ bytesMax: mid });
        write(probe, T1, S1, nodeList);
        write(probe, T1, S2, nodeList);
        // Two states fit when none was dropped.
        if (probe.status(T1, S1) === 'complete') high = mid;
        else low = mid + 1;
      }
      return Math.floor(low / 2);
    };
    const one = bytesOf(nodes(500));
    expect(one).toBeGreaterThan(0);

    const index = make({ bytesMax: one * 3 + 10 });
    write(index, T1, S1, nodes(500));
    clock += 60_000;
    write(index, T1, S2, nodes(500));
    clock += 60_000;
    write(index, T2, S3, nodes(500));
    // S1 is used again: S2 is now the one used longest ago.
    clock += 60_000;
    expect(index.lookup(T1, S1, '/a', 1)).not.toBeNull();
    clock += 60_000;
    write(index, T2, S4, nodes(500));
    expect(index.status(T1, S2)).toBeNull();
    expect(index.status(T1, S1)).toBe('complete');
    expect(index.status(T2, S3)).toBe('complete');
    expect(index.status(T2, S4)).toBe('complete');

    // A walk uses a state too: S3 walked, so S1 is the oldest now.
    clock += 60_000;
    expect([...index.walk(T2, S3, '/')]).toHaveLength(501);
    clock += 60_000;
    write(index, T1, S2, nodes(500));
    expect(index.status(T1, S1)).toBeNull();
    expect(index.status(T2, S3)).toBe('complete');

    // A state larger than all may hold: every other goes, the new one stays.
    const small = make({ bytesMax: 1 });
    write(small, T1, S1, nodes(500));
    clock += 60_000;
    write(small, T1, S2, nodes(500));
    expect(small.status(T1, S1)).toBeNull();
    expect(small.status(T1, S2)).toBe('complete');
    expect(small.lookup(T1, S2, '/a', 1)).not.toBeNull();
  });

  it('walks a complete state below a folder as restic does: depth first, each folder before what it holds', () => {
    const index = make();
    const nodes = tree();
    write(index, T1, S1, nodes);
    const root = '/mnt/user/Dokumente';
    const expected = nodes.filter((node) => node.path.startsWith(`${root}/`)).map((node) => ({ ...node, path: node.path.slice(root.length) }));
    expect([...index.walk(T1, S1, root)]).toEqual(expected);
    expect([...index.walk(T1, S1, '/')]).toEqual(nodes);
    // Below a file or a path the state does not have: nothing.
    expect([...index.walk(T1, S1, `${root}/z.txt`)]).toEqual([]);
    expect([...index.walk(T1, S1, '/fehlt')]).toEqual([]);
    // A state that is not complete, or unknown: nothing.
    const writer = index.begin(T1, S2)!;
    writer.add(dir('/a'));
    expect([...index.walk(T1, S2, '/')]).toEqual([]);
    expect([...index.walk(T2, S3, '/')]).toEqual([]);
  });

  it('gives the same answers as the app StateIndex on the same nodes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-state-memory-'));
    const reference = StateIndex.open(path.join(tmp, 'cache', 'index.db'), { now: () => clock });
    try {
      expect(reference.off).toBe(false);
      const chunk = 3;
      const memory = make({ chunk });
      // The reference chunks by STATE_INDEX_CHUNK; chunking is invisible in the answers, so the folder of more entries
      // than one chunk is checked with both sizes: the small one here, the large one in the first test.
      const nodes = tree(STATE_INDEX_CHUNK + 7);
      write(memory, T1, S1, nodes);
      write(reference, T1, S1, nodes);
      const folders = ['/', ...folderPaths(nodes), '/mnt/user/Fehlt', '/mnt/user/Dokumente/z.txt'];
      expect(memory.status(T1, S1)).toEqual(reference.status(T1, S1));
      expect(memory.status(T1, S2)).toEqual(reference.status(T1, S2));
      for (const at of folders) {
        for (const max of [1, 2, 3, 4, STATE_INDEX_CHUNK, 20_000]) {
          expect(memory.lookup(T1, S1, at, max), `${at} ${max}`).toEqual(reference.lookup(T1, S1, at, max));
        }
      }
      expect(memory.lookup(T1, S2, '/', 10)).toEqual(reference.lookup(T1, S2, '/', 10));
      for (const root of ['/', '/mnt', '/mnt/user/Dokumente', '/mnt/user/Dokumente/Viele', '/mnt/user/Dokumente/z.txt', '/fehlt']) {
        expect([...memory.walk(T1, S1, root)], root).toEqual([...reference.walk(T1, S1, root)]);
      }
    } finally {
      reference.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
