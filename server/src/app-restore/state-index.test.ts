import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DirListing, TreeEntry } from '../restic/client.ts';
import { STATE_INDEX_CHUNK } from '../restore/caps.ts';
import { StateIndex, type StateIndexOptions } from './state-index.ts';

// The file list of states on the disk (Etappe 13, B4), on a temp folder of the test's own. What a lookup answers is
// compared with what restic's listDir would answer for the same folder: the same rule (listDirOf), over the same nodes.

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
function tree(): TreeEntry[] {
  const big = Array.from({ length: STATE_INDEX_CHUNK * 2 + 5 }, (_, i) => file(`/mnt/user/Dokumente/Viele/d${String(i).padStart(5, '0')}.txt`, i));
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

let tmp: string;
let file0: string;
let clock: number;
let lines: string[];
let opened: StateIndex[];

function openIndex(over: Partial<StateIndexOptions> = {}, at = file0): StateIndex {
  const index = StateIndex.open(at, { now: () => clock, log: (line) => lines.push(line), ...over });
  opened.push(index);
  return index;
}

/** Walks `nodes` into the index as a finished state. */
function write(index: StateIndex, targetId: string, stateId: string, nodes: readonly TreeEntry[]): void {
  const writer = index.begin(targetId, stateId);
  if (writer === null) throw new Error('no writer');
  for (const node of nodes) expect(writer.add(node)).toBe(true);
  writer.finish();
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-state-index-'));
  file0 = path.join(tmp, 'cache', 'states', 'index.db');
  clock = 1_000_000;
  lines = [];
  opened = [];
});

afterEach(() => {
  for (const index of opened) index.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('StateIndex', () => {
  it('answers every folder of a walked state as listDir would, with max and truncated', () => {
    const index = openIndex();
    const nodes = tree();
    write(index, T1, S1, nodes);
    expect(index.status(T1, S1)).toBe('complete');
    // The top too: restic prints no node for it, so listDir answers its entries with found false (state-index.int.test).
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
    const index = openIndex();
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

  it('removes what a writer wrote when it abandons, and a node out of order abandons nothing by itself', () => {
    const index = openIndex();
    const writer = index.begin(T1, S1)!;
    for (const node of [dir('/a'), file('/a/x.txt'), dir('/b')]) writer.add(node);
    expect(index.lookup(T1, S1, '/a', 10)).not.toBeNull();
    // A node whose folder is not open: restic's order broken.
    expect(() => writer.add(file('/a/spaet.txt'))).toThrow();
    expect(index.lookup(T1, S1, '/a', 10)).not.toBeNull();
    expect(index.lookup(T1, S1, '/b', 10)).toBeNull();
    writer.abandon();
    expect(index.lookup(T1, S1, '/a', 10)).toBeNull();
    expect(index.status(T1, S1)).toBeNull();
    // It may be written anew.
    write(index, T1, S1, [dir('/a'), file('/a/x.txt')]);
    expect(index.lookup(T1, S1, '/a', 10)!.entries).toHaveLength(1);
  });

  it('marks a state with too many entries too big and never writes it again', () => {
    const index = openIndex({ entriesMax: 3 });
    const writer = index.begin(T1, S1)!;
    expect(writer.add(dir('/a'))).toBe(true);
    expect(writer.add(file('/a/1'))).toBe(true);
    expect(writer.add(file('/a/2'))).toBe(true);
    expect(writer.add(file('/a/3'))).toBe(false);
    expect(index.status(T1, S1)).toBe('too_big');
    expect(index.lookup(T1, S1, '/', 10)).toBeNull();
    // Nothing the writer does after it changes that.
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
    const probe = openIndex({ bytesMax: Number.MAX_SAFE_INTEGER }, path.join(tmp, 'probe.db'));
    write(probe, T1, S1, nodes(500));
    const one = probe.bytesOf(T1, S1) ?? 0;
    expect(one).toBeGreaterThan(0);

    const index = openIndex({ bytesMax: one * 3 + 10 });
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

    // A state larger than all may hold: every other goes, the new one stays.
    const small = openIndex({ bytesMax: Math.floor(one / 2) }, path.join(tmp, 'small.db'));
    write(small, T1, S1, nodes(500));
    clock += 60_000;
    write(small, T1, S2, nodes(500));
    expect(small.status(T1, S1)).toBeNull();
    expect(small.status(T1, S2)).toBe('complete');
  });

  it('marks a state used at most once a minute', () => {
    const nodes = [dir('/a'), file('/a/x')];
    const index = openIndex({ bytesMax: Number.MAX_SAFE_INTEGER });
    write(index, T1, S1, nodes);
    clock += 1000;
    write(index, T1, S2, nodes);
    // S1 looked up within the minute of its last mark: the mark stays; S2 stays the newer one.
    clock += 1000;
    index.lookup(T1, S1, '/a', 1);
    expect(index.usedAt(T1, S1)).toBe(1_000_000);
    clock += 60_000;
    index.lookup(T1, S1, '/a', 1);
    expect(index.usedAt(T1, S1)).toBe(clock);
  });

  it('keeps only the states of the targets it is given', () => {
    const index = openIndex();
    write(index, T1, S1, [dir('/a')]);
    write(index, T2, S2, [dir('/a')]);
    const writer = index.begin(T2, S3)!;
    writer.add(dir('/b'));
    writer.add(dir('/c'));
    index.keepTargets([T1]);
    expect(index.status(T1, S1)).toBe('complete');
    expect(index.status(T2, S2)).toBeNull();
    // The state being written goes too, and its writer writes nothing more.
    expect(index.status(T2, S3)).toBeNull();
    expect(writer.add(dir('/d'))).toBe(false);
    writer.finish();
    expect(index.status(T2, S3)).toBeNull();
    expect(index.lookup(T2, S3, '/b', 10)).toBeNull();
    index.keepTargets([]);
    expect(index.status(T1, S1)).toBeNull();
  });

  it('forgets states left unfinished by an earlier process', () => {
    const first = openIndex();
    write(first, T1, S1, [dir('/a'), file('/a/x')]);
    const writer = first.begin(T1, S2)!;
    for (const node of [dir('/a'), file('/a/x'), dir('/b')]) writer.add(node);
    expect(first.lookup(T1, S2, '/a', 10)).not.toBeNull();
    first.close();
    const second = openIndex();
    expect(second.status(T1, S2)).toBeNull();
    expect(second.lookup(T1, S2, '/a', 10)).toBeNull();
    expect(second.lookup(T1, S1, '/a', 10)!.entries).toHaveLength(1);
    expect(second.begin(T1, S2)).not.toBeNull();
    expect(lines).toEqual([]);
  });

  it('replaces a broken file and a file of another version', () => {
    fs.mkdirSync(path.dirname(file0), { recursive: true });
    fs.writeFileSync(file0, Buffer.alloc(8192, 0x41));
    fs.writeFileSync(`${file0}-wal`, 'kaputt');
    const index = openIndex();
    expect(index.off).toBe(false);
    write(index, T1, S1, [dir('/a')]);
    expect(index.status(T1, S1)).toBe('complete');
    index.close();

    const other = new DatabaseSync(file0);
    other.exec('pragma user_version = 99');
    other.close();
    const again = openIndex();
    expect(again.off).toBe(false);
    expect(again.status(T1, S1)).toBeNull();
    write(again, T1, S1, [dir('/a')]);
    expect(again.status(T1, S1)).toBe('complete');
    expect(lines).toEqual([]);
  });

  it('is off without a throw where it cannot be written, and logs one line with the name of the error', () => {
    const blocker = path.join(tmp, 'eine-datei');
    fs.writeFileSync(blocker, 'x');
    const index = openIndex({}, path.join(blocker, 'states', 'index.db'));
    expect(index.off).toBe(true);
    expect(index.lookup(T1, S1, '/', 10)).toBeNull();
    expect(index.status(T1, S1)).toBeNull();
    expect(index.begin(T1, S1)).toBeNull();
    expect(() => index.keepTargets([T1])).not.toThrow();
    expect([...index.walk(T1, S1, '/')]).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Verzeichnis der Stände abgeschaltet: \w+$/);
    expect(lines[0]).not.toContain(tmp);
  });

  it('walks a complete state below a folder as restic does: depth first, each folder before what it holds', () => {
    const index = openIndex();
    const nodes = tree();
    write(index, T1, S1, nodes);
    const root = '/mnt/user/Dokumente';
    const expected = nodes.filter((node) => node.path.startsWith(`${root}/`)).map((node) => ({ ...node, path: node.path.slice(root.length) }));
    expect([...index.walk(T1, S1, root)]).toEqual(expected);
    expect([...index.walk(T1, S1, '/')]).toEqual(nodes);
    // Below a file or a path the state does not have: nothing.
    expect([...index.walk(T1, S1, `${root}/z.txt`)]).toEqual([]);
    expect([...index.walk(T1, S1, '/fehlt')]).toEqual([]);
  });
});
