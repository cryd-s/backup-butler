import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ResticClient, type RepoAccess } from './client.ts';
import { parseRestoreLine } from './parse.ts';
import { runResticForTest, testResticBinary } from './test-binary.ts';
import { treePathOf } from './tree-path.ts';

// Only on Linux and not as root (CI, job `test`): a folder without the right to write stops a root nobody. Probes 15
// and 17 write what restic printed as one line PROBE<n> <JSON> into the log of the job, and as a file.

const TAGS = ['kind-folder', 'item-i1', 'name-dokumente'];
const MIB = 1024 * 1024;

/** Gives every folder below `dir` (and `dir`) the rights of its owner back; never follows a link, ignores failures. */
function giveRightsBack(dir: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    fs.chmodSync(dir, 0o700 | (stat.mode & 0o777));
  } catch {
    // Not ours: rmSync gets its chance anyway.
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) giveRightsBack(path.join(dir, name));
}

describe.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('restoring on Linux as a normal user', { timeout: 60_000 }, () => {
  let binary: string;
  let tmp: string;
  let cacheDir: string;
  let repo: RepoAccess;

  beforeAll(() => {
    binary = testResticBinary();
  }, 60_000);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-restore-linux-'));
    cacheDir = path.join(tmp, 'cache');
    const passwordFile = path.join(tmp, 'passwort');
    fs.writeFileSync(passwordFile, 'probe-passwort-1\n', { mode: 0o600 });
    repo = { location: path.join(tmp, 'ziel'), passwordFile };
  });

  afterEach(() => {
    // Also after a failed test: a folder without the right to write keeps its content, give it back first.
    giveRightsBack(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** A target with one state of `docs`; its id and the folder in the tree. */
  async function stage(client: ResticClient, docs: string): Promise<{ id: string; root: string }> {
    await client.init(repo);
    const out = await client.backup(repo, { paths: [docs], excludes: [], tags: TAGS, host: 'homeserver' });
    return { id: out.snapshotId, root: treePathOf(docs) };
  }

  function writeProbe(n: number, probe: unknown): void {
    const file = path.join(tmp, `probe-${n}.json`);
    fs.writeFileSync(file, JSON.stringify(probe, null, 2));
    console.log(`PROBE${n} ${JSON.stringify(probe)}`);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(probe);
  }

  it('records the line of a file that cannot be written', async () => {
    const client = new ResticClient({ binary, cacheDir });
    const docs = path.join(tmp, 'src', 'Dokumente');
    fs.mkdirSync(path.join(docs, 'gesperrt'), { recursive: true });
    fs.writeFileSync(path.join(docs, 'gesperrt', 'a.txt'), 'a');
    fs.writeFileSync(path.join(docs, 'frei.txt'), 'frei');
    const { id, root } = await stage(client, docs);
    const dest = path.join(tmp, 'zurueck');
    fs.mkdirSync(path.join(dest, 'gesperrt'), { recursive: true });
    fs.chmodSync(path.join(dest, 'gesperrt'), 0o555);

    // restic itself, for the exit code and every line as it came (Probe 15).
    const args = ['restore', '--json', '--no-lock', '--verify', '--verbose=2', '--overwrite=never', `--repo=${repo.location}`,
      `--target=${dest}`, '--', `${id}:${root}`];
    const hide = (line: string): string => line.replaceAll(tmp, '<tmp>');
    // A restic that cannot be started is written into the probe too, so that the line PROBE15 is printed in any case.
    let run: { status: number | null; stdout: string; stderr: string };
    try {
      run = runResticForTest(binary, args, { PATH: process.env.PATH ?? '', RESTIC_PASSWORD_FILE: repo.passwordFile, RESTIC_CACHE_DIR: cacheDir });
    } catch (err) {
      run = { status: null, stdout: '', stderr: hide(`${err instanceof Error ? err.name : 'Error'}: ${String(err)}`) };
    }
    const stdout = run.stdout.split('\n').filter((line) => line.trim() !== '').map(hide);
    const stderr = run.stderr.split('\n').filter((line) => line.trim() !== '').map(hide);
    const errorLines = [...stdout, ...stderr].filter((line) => line.includes('"message_type":"error"'));
    writeProbe(15, { probe: 15, restic: '0.20.0', exitCode: run.status, errorLines, errorsOn: stderr.some((l) => l.includes('"message_type":"error"')) ? 'stderr' : 'stdout', stdout, stderr });

    // Part B: the lines are those of the fixture (restic 0.20.0 on Linux in CI, 1.12.2026).
    const recorded = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'restore-file-error.linux.jsonl'), 'utf8')
      .split('\n').filter((line) => line !== '');
    expect(run.status).toBe(1);
    expect(errorLines).toEqual(recorded.filter((line) => line.includes('"message_type":"error"')));
    expect(errorLines.map((line) => parseRestoreLine(line))).toEqual(errorLines.map(() => expect.objectContaining({ kind: 'error', item: '/gesperrt/a.txt' })));

    // The client: the file with the error lines is failed once and not restored, though restic wrote `restored`.
    giveRightsBack(dest);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.join(dest, 'gesperrt'), { recursive: true });
    fs.chmodSync(path.join(dest, 'gesperrt'), 0o555);
    const outcome = await client.restore(repo, id, root, [], dest, 'never', { silenceMs: 60_000, verifyMs: () => 60_000 });
    expect(outcome).toEqual({ restored: 1, kept: 0, bytes: 5, failed: ['/gesperrt/a.txt'], failedCount: 1 });
  });

  it('probe 17: what restic prints while it verifies', async () => {
    // Every line of stdout and stderr with the milliseconds since the start, and the end of the process.
    const seen: { ms: number; stream: string; line: string }[] = [];
    let closedMs = -1;
    let exitCode: number | null = null;
    let t0 = 0;
    const spawnProcess = ((command: string, args: string[], options: object) => {
      const child = spawn(command, args, options);
      t0 = performance.now();
      for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]] as const) {
        let rest = '';
        stream?.on('data', (chunk: Buffer) => {
          const parts = (rest + chunk.toString('utf8')).split('\n');
          rest = parts.pop() ?? '';
          for (const line of parts) if (line.trim() !== '') seen.push({ ms: Math.round(performance.now() - t0), stream: name, line });
        });
      }
      child.on('close', (code: number | null) => {
        closedMs = Math.round(performance.now() - t0);
        exitCode = code;
      });
      return child;
    }) as unknown as typeof spawn;
    const client = new ResticClient({ binary, cacheDir });
    const docs = path.join(tmp, 'src', 'Gross');
    fs.mkdirSync(docs, { recursive: true });
    for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(docs, `zufall-${i}.bin`), crypto.randomBytes(MIB));
    const { id, root } = await stage(client, docs);
    const watched = new ResticClient({ binary, cacheDir, spawnProcess });
    // What the client makes of it goes into the probe as well, also a throw: the line PROBE17 is printed in any case.
    const result = await watched.restore(repo, id, root, [], path.join(tmp, 'zurueck'), 'never', { silenceMs: 60_000, verifyMs: () => 60_000 })
      .then((outcome) => ({ outcome }), (err: unknown) => ({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }));

    const kind = (line: string): string => {
      try {
        const o = JSON.parse(line) as { message_type?: string; action?: string };
        return o.message_type === 'verbose_status' ? `verbose_status:${o.action}` : String(o.message_type);
      } catch {
        return 'text';
      }
    };
    const isStatus = (line: string): boolean => kind(line) === 'status';
    const allWritten = (line: string): boolean => {
      const o = JSON.parse(line) as { total_bytes?: number; bytes_restored?: number; total_files?: number; files_restored?: number };
      return (o.total_bytes ?? 0) > 0 && (o.bytes_restored ?? 0) >= (o.total_bytes ?? 0) && (o.files_restored ?? 0) >= (o.total_files ?? 0);
    };
    const lastStatus = seen.findLastIndex((entry) => isStatus(entry.line));
    const summaryAt = seen.findIndex((entry) => kind(entry.line) === 'summary');
    const statusLines = seen.filter((entry) => isStatus(entry.line));
    const probe = {
      probe: 17,
      restic: '0.20.0',
      fps: '2',
      dataMiB: 50,
      statusLines: statusLines.length,
      statusAllWritten: statusLines.filter((entry) => allWritten(entry.line)).map((entry) => entry.ms),
      lastStatusMs: lastStatus < 0 ? null : seen[lastStatus]!.ms,
      summaryMs: summaryAt < 0 ? null : seen[summaryAt]!.ms,
      closedMs,
      exitCode,
      client: result,
      // Every line after the last status line, as its kind, with time and stream.
      afterLastStatus: seen.slice(lastStatus + 1).map((entry) => ({ ms: entry.ms, stream: entry.stream, kind: kind(entry.line), text: kind(entry.line) === 'text' ? entry.line.replaceAll(tmp, '<tmp>') : undefined })),
      lineKinds: [...new Set(seen.map((entry) => kind(entry.line)))],
      mismatch: 'nicht herstellbar: eine zurückgeholte Datei zwischen Schreiben und Prüfen zu beschädigen ginge nur mit einem Wettlauf',
    };
    writeProbe(17, probe);
    // What the brief asks of this probe: exit code 0 and a summary.
    expect(exitCode).toBe(0);
    expect(summaryAt).toBeGreaterThanOrEqual(0);
  });
});
