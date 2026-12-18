// Messung M (Spec 2.14, 3): how restic over rclone behaves at the limits the app sets. Started by hand through
// .github/workflows/measure.yml on a Linux runner; imports nothing from server/. Every process gets an environment
// built here, without anything inherited that begins with RCLONE_ (rclone reads RCLONE_<FLAG> as a flag).
//
//   node ci/measure/measure.ts --out "$RUNNER_TEMP/measure.json"
//
// Parts A (SIGTERM) and B (SIGKILL): 3 GiB at 1024 KiB/s, the signal after 1500 s, then unlock and a second backup
// without limit: what was lost, and how long the second one reads again what the first had read.
// Part C: 64 MiB at 122 KiB/s, the longest time in which none of the four numbers of restic's status grows.
// Part D: 200 000 000 B at 976 KiB/s over rclone to the SFTP server of the tests (ci/sftp).

import { spawn, spawnSync } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const INTERRUPTED_BYTES = 3_221_225_472;
const INTERRUPTED_KIB = 1024;
const SIGNAL_AFTER_MS = 1_500_000;
const COUNT_EVERY_MS = 10_000;
const SILENCE_BYTES = 64 * MIB;
const SILENCE_KIB = 122;
const SFTP_BYTES = 200_000_000;
const SFTP_KIB = 976;
const EXPECTED_SFTP_SECONDS = SFTP_BYTES / (SFTP_KIB * 1024);
/** (a) */
const LOSS_MAX_BYTES = 943_718_400;
/** (b) */
const SIGTERM_EXIT_MAX_MS = 10_000;
/** (d): half the silence limit at 1 Mbit/s (silenceMs = 1 073 742). */
const SILENCE_HALF_MS = 536_871;
/** (e) */
const SFTP_SHARE_MIN = 0.95;
const REMOTE = 'ziel';
const RCLONE_OPTIONS = ['rclone.program=rclone', 'rclone.args=serve restic --stdio --b2-hard-delete', 'rclone.connections=4'];

type Env = Record<string, string>;

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function argument(name: string): string {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (value === undefined || value === '') throw new Error(`${name} fehlt`);
  return value;
}

/** Only what the programs need; nothing of the runner's environment besides PATH and HOME. */
function baseEnv(): Env {
  const env: Env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' };
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  return env;
}

function run(binary: string, args: string[], env: Env, input?: string): { stdout: string; stderr: string } {
  const result = spawnSync(binary, args, { env, input, encoding: 'utf8', maxBuffer: 64 * MIB });
  if (result.error !== undefined) throw new Error(`${binary} ${args[0]}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${binary} ${args.join(' ')}: Exit-Code ${result.status}\n${result.stderr}`);
  return { stdout: result.stdout, stderr: result.stderr };
}

/** `bytes` of random data in files of at most 64 MiB below `dir`, written in blocks of 1 MiB. */
function writeRandom(dir: string, bytes: number): void {
  fs.mkdirSync(dir, { recursive: true });
  let left = bytes;
  for (let i = 0; left > 0; i++) {
    const fd = fs.openSync(path.join(dir, `zufall-${String(i).padStart(3, '0')}.bin`), 'w');
    try {
      let inFile = Math.min(left, 64 * MIB);
      left -= inFile;
      while (inFile > 0) {
        const block = crypto.randomBytes(Math.min(inFile, MIB));
        fs.writeSync(fd, block);
        inFile -= block.length;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

interface Count {
  indexFiles: number;
  dataFiles: number;
  dataBytes: number;
}

function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...files(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function countRepo(repoDir: string): Count {
  let dataBytes = 0;
  const data = files(path.join(repoDir, 'data'));
  for (const file of data) {
    try {
      dataBytes += fs.statSync(file).size;
    } catch {
      // Gone between the listing and the size.
    }
  }
  return { indexFiles: files(path.join(repoDir, 'index')).length, dataFiles: data.length, dataBytes };
}

/** A restic over rclone in `work`: its password, its caches, its rclone config. */
interface Place {
  work: string;
  env: Env;
  repo: string;
}

function place(work: string, rcloneConfig: string, repo: string): Place {
  fs.mkdirSync(work, { recursive: true });
  const passwordFile = path.join(work, 'passwort');
  fs.writeFileSync(passwordFile, `${randomUUID()}\n`, { mode: 0o600 });
  const configFile = path.join(work, 'rclone.conf');
  fs.writeFileSync(configFile, rcloneConfig, { mode: 0o600 });
  const env: Env = {
    ...baseEnv(),
    RESTIC_PASSWORD_FILE: passwordFile,
    RESTIC_CACHE_DIR: path.join(work, 'restic-cache'),
    // Two status lines a second, as the app has it.
    RESTIC_PROGRESS_FPS: '2',
    RCLONE_CONFIG: configFile,
    RCLONE_CACHE_DIR: path.join(work, 'rclone-cache'),
  };
  return { work, env, repo: `rclone:${REMOTE}:${repo}` };
}

/** The options of rclone before the command, the target after it, then `paths` after "--". */
function restic(where: Place, command: string[], paths: string[] = []): string[] {
  return [
    ...RCLONE_OPTIONS.map((option) => `--option=${option}`), ...command, `--repo=${where.repo}`,
    ...(paths.length === 0 ? [] : ['--', ...paths]),
  ];
}

interface Status {
  bytesDone: number;
  filesDone: number;
  totalBytes: number;
  totalFiles: number;
}

interface Summary {
  dataAdded: number;
  totalDuration: number;
}

interface Backup {
  /** When the process exited, by performance.now(). */
  exited: Promise<{ code: number | null; signal: string | null; at: number }>;
  /** Once its output is read to the end. */
  closed: Promise<void>;
  kill: (signal: NodeJS.Signals) => void;
  summary: () => Summary | null;
  stderr: () => string;
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** `restic backup --json` of `source`, with `onStatus` for every status line. */
function startBackup(where: Place, source: string, extra: string[], onStatus: (status: Status, at: number) => void): Backup {
  const child = spawn('restic', restic(where, ['backup', '--json', ...extra], [source]), {
    env: where.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let summary: Summary | null = null;
  let buffered = '';
  const tail: string[] = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk;
    let end: number;
    while ((end = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const at = performance.now();
      if (message.message_type === 'status') {
        onStatus({
          bytesDone: number(message.bytes_done), filesDone: number(message.files_done),
          totalBytes: number(message.total_bytes), totalFiles: number(message.total_files),
        }, at);
      } else if (message.message_type === 'summary') {
        summary = { dataAdded: number(message.data_added), totalDuration: number(message.total_duration) };
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    tail.push(chunk);
    while (tail.length > 40) tail.shift();
  });
  const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, at: performance.now() }));
  });
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  return { exited, closed, kill: (signal) => child.kill(signal), summary: () => summary, stderr: () => tail.join('') };
}

/** Waits for `closed`, at most `ms`; true when it came. */
async function within(closed: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const came = await Promise.race([closed.then(() => true as const), late]);
  clearTimeout(timer);
  return came;
}

interface InterruptedResult {
  signal: 'SIGTERM' | 'SIGKILL';
  bytes: number;
  limitUploadKib: number;
  signalAfterMs: number;
  samples: ({ atMs: number } & Count)[];
  maxBytesDone: number;
  atSignal: Count;
  afterEnd: Count;
  exit: { code: number | null; signal: string | null };
  signalToExitMs: number;
  newIndexAfterSignal: boolean;
  packBytesAtSignal: number;
  dataAdded: number;
  rereadSeconds: number;
  /** (c) rereadSeconds scaled to 1.5 GiB read by the first backup. */
  rereadSecondsPer1_5GiB: number;
  lossBytes: number;
}

async function interrupted(root: string, name: string, signal: 'SIGTERM' | 'SIGKILL'): Promise<InterruptedResult> {
  const work = path.join(root, name);
  const repoDir = path.join(work, 'ziel');
  const where = place(work, `[${REMOTE}]\ntype = local\n`, repoDir);
  try {
    const source = path.join(work, 'quelle');
    log(`${name}: ${INTERRUPTED_BYTES} B Zufallsdaten`);
    writeRandom(source, INTERRUPTED_BYTES);
    run('restic', restic(where, ['init', '--json']), where.env);
    log(`${name}: backup mit --limit-upload=${INTERRUPTED_KIB}, ${signal} nach ${SIGNAL_AFTER_MS / 1000} s`);
    const started = performance.now();
    let maxBytesDone = 0;
    const first = startBackup(where, source, [`--limit-upload=${INTERRUPTED_KIB}`], (status) => {
      maxBytesDone = Math.max(maxBytesDone, status.bytesDone);
    });
    let ended = false;
    void first.exited.then(() => {
      ended = true;
    });
    const samples: ({ atMs: number } & Count)[] = [];
    let next = started;
    while (performance.now() - started < SIGNAL_AFTER_MS) {
      if (ended) throw new Error(`${name}: restic endete vor dem Signal\n${first.stderr()}`);
      if (performance.now() >= next) {
        samples.push({ atMs: Math.round(performance.now() - started), ...countRepo(repoDir) });
        next += COUNT_EVERY_MS;
      }
      await sleep(Math.max(0, Math.min(1000, next - performance.now())));
    }
    const atSignal = countRepo(repoDir);
    const signalAt = performance.now();
    log(`${name}: ${signal}; beim Signal ${JSON.stringify(atSignal)}, bytes_done ${maxBytesDone}`);
    first.kill(signal);
    let exit = await Promise.race([first.exited, sleep(120_000).then(() => null)]);
    if (exit === null) {
      log(`${name}: restic lebt 120 s nach ${signal} noch, SIGKILL`);
      first.kill('SIGKILL');
      exit = await first.exited;
    }
    const signalToExitMs = Math.round(exit.at - signalAt);
    if (!(await within(first.closed, 60_000))) log(`${name}: die Ausgabe von restic schließt 60 s nach dem Ende nicht`);
    const afterEnd = countRepo(repoDir);
    log(`${name}: Ende nach ${signalToExitMs} ms (${exit.code ?? exit.signal}); danach ${JSON.stringify(afterEnd)}`);

    run('restic', restic(where, ['unlock', '--json']), where.env);
    log(`${name}: zweites backup ohne Grenze`);
    const secondStarted = performance.now();
    let rereadAt: number | null = null;
    const second = startBackup(where, source, [], (status, at) => {
      if (rereadAt === null && status.bytesDone >= maxBytesDone) rereadAt = at;
    });
    const secondExit = await second.exited;
    await within(second.closed, 60_000);
    const summary = second.summary();
    if (secondExit.code !== 0 || summary === null) {
      throw new Error(`${name}: zweites backup endete mit ${secondExit.code ?? secondExit.signal}\n${second.stderr()}`);
    }
    const rereadSeconds = ((rereadAt ?? secondExit.at) - secondStarted) / 1000;
    const result: InterruptedResult = {
      signal,
      bytes: INTERRUPTED_BYTES,
      limitUploadKib: INTERRUPTED_KIB,
      signalAfterMs: SIGNAL_AFTER_MS,
      samples,
      maxBytesDone,
      atSignal,
      afterEnd,
      exit: { code: exit.code, signal: exit.signal },
      signalToExitMs,
      newIndexAfterSignal: afterEnd.indexFiles > atSignal.indexFiles,
      packBytesAtSignal: atSignal.dataBytes,
      dataAdded: summary.dataAdded,
      rereadSeconds,
      rereadSecondsPer1_5GiB: maxBytesDone > 0 ? (rereadSeconds * 1.5 * GIB) / maxBytesDone : 0,
      lossBytes: summary.dataAdded - (INTERRUPTED_BYTES - atSignal.dataBytes),
    };
    log(`${name}: dataAdded ${result.dataAdded}, lossBytes ${result.lossBytes}, rereadSeconds ${rereadSeconds.toFixed(1)}`);
    return result;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

interface SilenceResult {
  bytes: number;
  limitUploadKib: number;
  seconds: number;
  longestSilenceMs: number;
}

/** The longest time without growth of bytes_done, files_done, total_bytes or total_files, as the app's watchdog. */
async function silence(root: string): Promise<SilenceResult> {
  const work = path.join(root, 'c');
  const where = place(work, `[${REMOTE}]\ntype = local\n`, path.join(work, 'ziel'));
  try {
    const source = path.join(work, 'quelle');
    writeRandom(source, SILENCE_BYTES);
    run('restic', restic(where, ['init', '--json']), where.env);
    log(`C: backup von ${SILENCE_BYTES} B mit --limit-upload=${SILENCE_KIB}`);
    const highest: Status = { bytesDone: 0, filesDone: 0, totalBytes: 0, totalFiles: 0 };
    const started = performance.now();
    let last = started;
    let longest = 0;
    const backup = startBackup(where, source, [`--limit-upload=${SILENCE_KIB}`], (status, at) => {
      let grew = false;
      for (const key of ['bytesDone', 'filesDone', 'totalBytes', 'totalFiles'] as const) {
        if (status[key] > highest[key]) {
          highest[key] = status[key];
          grew = true;
        }
      }
      if (grew) {
        longest = Math.max(longest, at - last);
        last = at;
      }
    });
    const exit = await backup.exited;
    await within(backup.closed, 60_000);
    if (exit.code !== 0 || backup.summary() === null) throw new Error(`C: backup endete mit ${exit.code ?? exit.signal}\n${backup.stderr()}`);
    // The summary counts as progress too: the gap up to it.
    longest = Math.max(longest, exit.at - last);
    const result = { bytes: SILENCE_BYTES, limitUploadKib: SILENCE_KIB, seconds: (exit.at - started) / 1000, longestSilenceMs: Math.round(longest) };
    log(`C: longestSilenceMs ${result.longestSilenceMs}`);
    return result;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

interface SftpResult {
  bytes: number;
  limitUploadKib: number;
  /** restic's total_duration of the backup. */
  seconds: number;
  /** From the start of the process to its exit. */
  wallSeconds: number;
  expectedSeconds: number;
}

async function overSftp(root: string): Promise<SftpResult> {
  const host = process.env.UB_TEST_SFTP_HOST ?? '';
  const port = process.env.UB_TEST_SFTP_PORT ?? '';
  const password = process.env.UB_TEST_SFTP_PASSWORD ?? '';
  if (host === '' || port === '' || password === '') throw new Error('D: UB_TEST_SFTP_HOST, UB_TEST_SFTP_PORT oder UB_TEST_SFTP_PASSWORD fehlt');
  const work = path.join(root, 'd');
  fs.mkdirSync(work, { recursive: true });
  // The password only over stdin, the obscured one only into the file.
  const obscured = run('rclone', ['obscure', '-'], { ...baseEnv(), RCLONE_CONFIG: '' }, password).stdout.trim();
  const knownHosts = path.join(work, 'known_hosts');
  const keys = run('ssh-keyscan', ['-p', port, host], baseEnv()).stdout;
  if (keys.trim() === '') throw new Error('D: ssh-keyscan fand keinen Schlüssel');
  fs.writeFileSync(knownHosts, keys, { mode: 0o600 });
  const folder = `measure-${randomUUID()}`;
  const config = [
    `[${REMOTE}]`, 'type = sftp', `host = ${host}`, 'user = ubtest1', `port = ${port}`, `pass = ${obscured}`,
    `known_hosts_file = ${knownHosts}`, 'shell_type = unix', 'md5sum_command = none', 'sha1sum_command = none', '',
  ].join('\n');
  const where = place(work, config, folder);
  try {
    const source = path.join(work, 'quelle');
    writeRandom(source, SFTP_BYTES);
    run('restic', restic(where, ['init', '--json']), where.env);
    log(`D: backup von ${SFTP_BYTES} B über SFTP mit --limit-upload=${SFTP_KIB}`);
    const started = performance.now();
    const backup = startBackup(where, source, [`--limit-upload=${SFTP_KIB}`], () => {});
    const exit = await backup.exited;
    await within(backup.closed, 60_000);
    const summary = backup.summary();
    if (exit.code !== 0 || summary === null) throw new Error(`D: backup endete mit ${exit.code ?? exit.signal}\n${backup.stderr()}`);
    const result = {
      bytes: SFTP_BYTES, limitUploadKib: SFTP_KIB, seconds: summary.totalDuration, wallSeconds: (exit.at - started) / 1000,
      expectedSeconds: EXPECTED_SFTP_SECONDS,
    };
    log(`D: ${result.seconds.toFixed(1)} s (erwartet ${EXPECTED_SFTP_SECONDS.toFixed(1)} s)`);
    return result;
  } finally {
    spawnSync('rclone', ['purge', `${REMOTE}:${folder}`], { env: where.env, encoding: 'utf8' });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

interface Verdict {
  ok: boolean;
  text: string;
}

async function part<T>(name: string, work: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await work();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`${name}: FEHLER ${error}`);
    return { error };
  }
}

function failed(result: object): result is { error: string } {
  return 'error' in result;
}

async function main(): Promise<void> {
  const out = argument('--out');
  const root = path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), `messung-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  const versions = {
    restic: run('restic', ['version'], baseEnv()).stdout.trim(),
    rclone: run('rclone', ['version'], { ...baseEnv(), RCLONE_CONFIG: '' }).stdout.split('\n')[0]!.trim(),
  };
  log(`${versions.restic}; ${versions.rclone}`);
  const startedAt = new Date().toISOString();
  const a = await part('A', () => interrupted(root, 'a', 'SIGTERM'));
  const b = await part('B', () => interrupted(root, 'b', 'SIGKILL'));
  const c = await part('C', () => silence(root));
  const d = await part('D', () => overSftp(root));
  fs.rmSync(root, { recursive: true, force: true });

  const verdicts: Record<'a' | 'b' | 'c' | 'd' | 'e', Verdict> = {
    a: failed(a) || failed(b)
      ? { ok: false, text: 'A oder B ohne Ergebnis' }
      : {
        ok: a.lossBytes <= LOSS_MAX_BYTES && b.lossBytes <= LOSS_MAX_BYTES,
        text: `lossBytes A ${a.lossBytes}, B ${b.lossBytes} (höchstens ${LOSS_MAX_BYTES})`,
      },
    b: failed(a)
      ? { ok: false, text: 'A ohne Ergebnis' }
      : { ok: a.signalToExitMs <= SIGTERM_EXIT_MAX_MS, text: `signalToExitMs A ${a.signalToExitMs} (höchstens ${SIGTERM_EXIT_MAX_MS})` },
    c: {
      ok: true,
      text: `nur aufgezeichnet: rereadSeconds je 1,5 GiB A ${failed(a) ? '-' : a.rereadSecondsPer1_5GiB.toFixed(1)}, B ${failed(b) ? '-' : b.rereadSecondsPer1_5GiB.toFixed(1)}`,
    },
    d: failed(c)
      ? { ok: false, text: 'C ohne Ergebnis' }
      : { ok: c.longestSilenceMs < SILENCE_HALF_MS, text: `longestSilenceMs ${c.longestSilenceMs} (unter ${SILENCE_HALF_MS})` },
    e: failed(d)
      ? { ok: false, text: 'D ohne Ergebnis' }
      : {
        ok: d.seconds >= SFTP_SHARE_MIN * EXPECTED_SFTP_SECONDS,
        text: `seconds ${d.seconds.toFixed(1)} (mindestens ${(SFTP_SHARE_MIN * EXPECTED_SFTP_SECONDS).toFixed(1)}, erwartet ${EXPECTED_SFTP_SECONDS.toFixed(1)})`,
      },
  };
  const ok = Object.values(verdicts).every((verdict) => verdict.ok);
  const result = { startedAt, endedAt: new Date().toISOString(), versions, parts: { a, b, c, d }, verdicts, ok };
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);

  const lines = [
    '## Messung M',
    '',
    `${versions.restic}; ${versions.rclone}`,
    '',
    '| Urteil | Ergebnis | Werte |',
    '| --- | --- | --- |',
    ...Object.entries(verdicts).map(([name, verdict]) => `| (${name}) | ${verdict.ok ? 'erfüllt' : 'NICHT erfüllt'} | ${verdict.text} |`),
    '',
    ...(['a', 'b', 'c', 'd'] as const).flatMap((name) => {
      const value = result.parts[name];
      if (failed(value)) return [`- Teil ${name.toUpperCase()}: Fehler: ${value.error.split('\n')[0]}`];
      const shown = { ...value } as Record<string, unknown>;
      delete shown.samples;
      return [`- Teil ${name.toUpperCase()}: \`${JSON.stringify(shown)}\``];
    }),
    '',
  ];
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile !== undefined && summaryFile !== '') fs.appendFileSync(summaryFile, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
  if (!ok) process.exitCode = 1;
}

await main();
