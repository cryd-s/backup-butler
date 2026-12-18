import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ResticClient, type RepoAccess } from '../restic/client.ts';
import { testResticBinary } from '../restic/test-binary.ts';
import { treePathOf } from '../restic/tree-path.ts';
import { BROWSE_ENTRIES_MAX, SEARCH_HITS_MAX, STATE_INDEX_CHUNK } from '../restore/caps.ts';
import { ReadGate } from '../restore/gate.ts';
import { StateReader } from '../restore/reader.ts';
import { searchState } from '../restore/search.ts';
import { StateIndex } from './state-index.ts';

// Etappe 13 (B7): a real state, walked with walkState into the index, answers every folder as restic's listDir and
// every search as searchState over restic's walk. All below the system's temp folder, removed afterwards.

const TARGET = { id: 'ziel-1', kind: 'local' as const };

describe('the index of states against the real restic', { timeout: 120_000 }, () => {
  let tmp: string;
  let restic: ResticClient;
  let repo: RepoAccess;
  let stateId: string;
  let treeRoot: string;
  let index: StateIndex;

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-state-index-int-')));
    const source = path.join(tmp, 'src', 'Dokumente');
    const files: Record<string, string> = {
      'a.txt': 'aaa',
      'Verträge/Miete ü.pdf': 'miete',
      'Verträge/2026/Kauf.pdf': 'kauf',
      'Verträge/2026/tief/noch tiefer/x.txt': 'x',
      "Sonder 'zeichen'/ß € 漢字.txt": 's',
    };
    // Names with characters JSON escapes: where the file system holds them (not on Windows).
    if (process.platform !== 'win32') {
      files['Sonder \'zeichen\'/"zitiert".txt'] = 'q';
      files['Sonder \'zeichen\'/back\\slash.txt'] = 'b';
      files['Sonder \'zeichen\'/zeilen\numbruch.txt'] = 'n';
      files['Verträge/steuer\tzeichen.txt'] = 't';
    }
    for (let i = 0; i < STATE_INDEX_CHUNK + 5; i++) files[`Viele/datei-${String(i).padStart(5, '0')}.txt`] = String(i);
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(source, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    fs.mkdirSync(path.join(source, 'Leer'));
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    restic = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(tmp, 'cache') });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
    await restic.init(repo);
    stateId = (await restic.backup(repo, { paths: [source], excludes: [], tags: ['kind-folder', 'item-i1'], host: 'probe' })).snapshotId;
    treeRoot = treePathOf(source);
    index = StateIndex.open(path.join(tmp, 'cache', 'states', 'index.db'));
    const writer = index.begin(TARGET.id, stateId)!;
    expect(await restic.walkState(repo, stateId, (node) => writer.add(node))).toEqual({ stopped: false });
    writer.finish();
  }, 120_000);

  afterAll(() => {
    index?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('answers every folder of the state as listDir does, byte for byte', async () => {
    expect(index.status(TARGET.id, stateId)).toBe('complete');
    const folders: string[] = [];
    let files = 0;
    await restic.walkState(repo, stateId, (node) => {
      if (node.type === 'dir') folders.push(node.path);
      else files++;
      return true;
    });
    expect(files).toBeGreaterThan(STATE_INDEX_CHUNK);
    expect(folders).toContain(`${treeRoot}/Leer`);
    for (const folder of folders) {
      const direct = await restic.listDir(repo, stateId, folder, BROWSE_ENTRIES_MAX);
      expect(direct.found, folder).toBe(true);
      expect(JSON.stringify(index.lookup(TARGET.id, stateId, folder, BROWSE_ENTRIES_MAX)), folder).toBe(JSON.stringify(direct));
    }
    // A cap below the size of a folder; a file and a path the state does not have.
    for (const [at, max] of [['/', BROWSE_ENTRIES_MAX], [`${treeRoot}/Viele`, 3], [`${treeRoot}/Viele`, STATE_INDEX_CHUNK], [`${treeRoot}/a.txt`, 10], [`${treeRoot}/fehlt`, 10]] as const) {
      expect(JSON.stringify(index.lookup(TARGET.id, stateId, at, max)), at).toBe(JSON.stringify(await restic.listDir(repo, stateId, at, max)));
    }
  });

  it('searches the index as searchState searches restic\'s walk', async () => {
    const reader = new StateReader({
      restic, index, gate: new ReadGate({ drainMs: 100, waitMs: 200, abortWaitMs: 15_000, readsPerTarget: () => 2 }),
      access: () => repo, reachable: async () => ({ reachable: true }),
    });
    const queries = ['.pdf', 'datei', 'tief', 'gibt es nicht'];
    const expected = [];
    for (const query of queries) expected.push(await searchState(restic, repo, stateId, treeRoot, query, new AbortController().signal));
    // One search has more hits than it answers.
    expect(expected[1]!.truncated).toBe(true);
    expect(expected[1]!.matches).toHaveLength(SEARCH_HITS_MAX);
    expect(expected[0]!.matches.length).toBeGreaterThan(1);
    const walkTree = vi.spyOn(restic, 'walkTree');
    for (const [at, query] of queries.entries()) {
      expect(await reader.search(TARGET, stateId, treeRoot, query), query).toEqual(expected[at]);
    }
    expect(walkTree).not.toHaveBeenCalled();
    walkTree.mockRestore();
  });
});
