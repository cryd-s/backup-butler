import fs from 'node:fs';
import path from 'node:path';
import { ResticClient, type RepoAccess } from './client.ts';
import { testResticBinary } from './test-binary.ts';

// Test support only (left out of the build, *.test-helper.ts): a small target of restic below a folder the test made in
// the temp folder, and the damage a test does to it on purpose (stage 7, task 3; used by the checks of task 5).

/** The packs below `<repoDir>/data`, each with its size in bytes, sorted by name. */
export function packsOf(repoDir: string): { name: string; size: number }[] {
  const data = path.join(repoDir, 'data');
  const packs: { name: string; size: number }[] = [];
  for (const sub of fs.readdirSync(data, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    for (const file of fs.readdirSync(path.join(data, sub.name), { withFileTypes: true })) {
      if (file.isFile()) packs.push({ name: file.name, size: fs.statSync(path.join(data, sub.name, file.name)).size });
    }
  }
  return packs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The group n of `--read-data-subset=n/parts` that reads the pack `name`: restic 0.20.0 puts a pack into group n when
 * the first byte of its id, modulo `parts`, is n − 1 (all packs, tree packs too). Proven with the real restic in
 * check.int.test.ts (only the computed group finds a damaged pack, before and after more backups). With 100 parts the
 * groups are not equal: 1 to 56 take three of the 256 values of a byte, 57 to 100 two.
 */
export function packGroup(name: string, parts = 100): number {
  if (!/^[0-9a-f]{64}$/.test(name)) throw new TypeError(`packGroup: ${JSON.stringify(name)} is no pack id`);
  if (!(Number.isSafeInteger(parts) && parts >= 1 && parts <= 256)) throw new TypeError(`packGroup: parts ${parts} is not 1 to 256`);
  return (Number.parseInt(name.slice(0, 2), 16) % parts) + 1;
}

/**
 * Changes one byte in the middle of a pack below `<repoDir>/data` and returns the pack's name: the largest pack, the
 * first by name among equals. The plan says „the first pack"; the largest is taken so that the damage hits the data of
 * a backed-up file whenever one file of some KiB of random content was backed up (`backUp` of makeTestRepo): only
 * `check --read-data-subset` of its group (packGroup) finds such a damage, and later backups still run. A pack of
 * tree blobs (the largest only when every file is tiny) is found by every check, whatever its subset.
 */
export function damagePack(repoDir: string): string {
  const packs = packsOf(repoDir);
  if (packs.length === 0) throw new Error(`damagePack: no pack below ${path.join(repoDir, 'data')}`);
  const pack = packs.reduce((largest, one) => (one.size > largest.size ? one : largest));
  const file = path.join(repoDir, 'data', pack.name.slice(0, 2), pack.name);
  // restic may leave its packs read-only.
  const mode = fs.statSync(file).mode;
  fs.chmodSync(file, 0o600);
  const bytes = fs.readFileSync(file);
  const at = Math.floor(bytes.length / 2);
  bytes[at] = bytes[at]! ^ 0xff;
  fs.writeFileSync(file, bytes);
  fs.chmodSync(file, mode & 0o777);
  return pack.name;
}

/** Visibly wrong, as every test value (Global Constraints). */
const PASSWORD = 'test-passwort-123';

/**
 * A new target of restic in `<dir>/repo` (password in `<dir>/password`, restic's cache in `<dir>/cache`, the backed-up
 * folder `<dir>/src`). `backUp(files)` writes `files` (path relative to the folder → content) into `<dir>/src`, on top
 * of what earlier calls wrote, and backs up the whole folder with the tags kind-folder and item-1 and the host
 * testserver; it gives the id of the new state.
 */
export async function makeTestRepo(dir: string): Promise<{ access: RepoAccess; backUp(files: Record<string, string>): Promise<string> }> {
  const passwordFile = path.join(dir, 'password');
  const src = path.join(dir, 'src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  const access: RepoAccess = { location: path.join(dir, 'repo'), passwordFile };
  const client = new ResticClient({ binary: testResticBinary(), cacheDir: path.join(dir, 'cache') });
  await client.init(access);
  return {
    access,
    async backUp(files: Record<string, string>): Promise<string> {
      for (const [name, content] of Object.entries(files)) {
        const file = path.join(src, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      const out = await client.backup(access, { paths: [src], excludes: [], tags: ['kind-folder', 'item-1'], host: 'testserver' });
      return out.snapshotId;
    },
  };
}
