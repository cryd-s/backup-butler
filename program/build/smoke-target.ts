import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runResticForTest } from '../../server/src/restic/test-binary.ts';
import { treePathOf } from '../../server/src/restic/tree-path.ts';
import { SMOKE_TARGET } from './smoke.ts';

// The test target of the smoke test (task 10b), made once in the job `build` of program.yml:
//
//   node program/build/smoke-target.ts --restic <restic of the Linux package> --out smoke-target
//
// In <out>/ziel a target with one state of a folder `Dokumente`, as the app backs up a folder (its tags, a host), holding
// the names the PC must deal with: two that differ in case only, and one that Windows does not take. Only Linux can make
// them all. restic only through runResticForTest (F36), with exactly the environment given here.

/** One call of restic; its end other than 0 is an error with what restic said (a local test target, test values only). */
function restic(binary: string, args: string[], env: Record<string, string>): string {
  const result = runResticForTest(binary, args, env);
  if (result.status !== 0) throw new Error(`restic ${args[0]} endete mit ${result.status}: ${result.stderr.trim()}`);
  return result.stdout;
}

/** The files of the folder in the state, relative to it, from `restic ls --json`. */
function filesOfState(stdout: string, source: string): string[] {
  const prefix = `${treePathOf(source)}/`;
  const files: string[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    const node = JSON.parse(line) as { struct_type?: string; message_type?: string; type?: string; path?: string };
    if ((node.struct_type === 'node' || node.message_type === 'node') && node.type === 'file' && typeof node.path === 'string') {
      files.push(node.path.startsWith(prefix) ? node.path.slice(prefix.length) : node.path);
    }
  }
  return files.sort();
}

/** Makes the target in `<out>/ziel` and checks that its state holds exactly the files of SMOKE_TARGET. Returns its path. */
export function makeSmokeTarget(resticBinary: string, out: string): string {
  const repo = path.join(path.resolve(out), 'ziel');
  if (fs.existsSync(repo)) throw new Error(`${repo} gibt es schon.`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-smoke-target-'));
  try {
    const source = path.join(work, SMOKE_TARGET.folder);
    for (const [rel, content] of Object.entries(SMOKE_TARGET.files)) {
      const file = path.join(source, ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, { flag: 'wx' });
    }
    const passwordFile = path.join(work, 'passwort');
    fs.writeFileSync(passwordFile, SMOKE_TARGET.secret, { mode: 0o600 });
    const env = { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: path.join(work, 'cache') };
    fs.mkdirSync(path.dirname(repo), { recursive: true });
    restic(resticBinary, ['init', '--json', `--repo=${repo}`], env);
    restic(resticBinary, [
      'backup', '--json', `--repo=${repo}`, `--tag=${SMOKE_TARGET.tags.join(',')}`, `--host=${SMOKE_TARGET.host}`, '--', source,
    ], env);
    const listed = filesOfState(restic(resticBinary, ['ls', '--json', '--no-lock', `--repo=${repo}`, 'latest'], env), source);
    const wanted = Object.keys(SMOKE_TARGET.files).sort();
    if (JSON.stringify(listed) !== JSON.stringify(wanted)) {
      throw new Error(`Der Stand haelt ${JSON.stringify(listed)} statt ${JSON.stringify(wanted)}.`);
    }
    return repo;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function main(): void {
  const { values } = parseArgs({ options: { restic: { type: 'string' }, out: { type: 'string' } }, strict: true });
  if (values.restic === undefined || values.out === undefined) {
    throw new Error('Aufruf: node program/build/smoke-target.ts --restic <restic> --out <ordner>');
  }
  // Windows takes neither ":" nor "?" in a name, macOS (by default) not two names that differ in case only.
  if (process.platform !== 'linux') throw new Error('Das Testziel entsteht nur unter Linux.');
  console.log(`Testziel angelegt: ${makeSmokeTarget(values.restic, values.out)}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
