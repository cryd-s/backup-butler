import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Test support only (left out of the build): a real S3 server on this machine from `rclone serve s3`, on every system,
// Windows too, only on 127.0.0.1. Its key is made up per server and goes to rclone only through its environment.

export interface ServedS3 {
  host: '127.0.0.1';
  port: number;
  /** `127.0.0.1:<port>`: what a form takes as „Adresse des Speichers" with provider other. */
  endpoint: string;
  /** The first bucket made (default `ub-test-bucket`). */
  bucket: string;
  /** Made up per server: `UBTEST` + 14 upper hex; `ub-test-` + 32 hex. The first of `keys`. */
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * Etappe 8 (U4): every key the server takes, each made up as above; the first is accessKeyId and secretAccessKey. All
   * of them see the same buckets (rclone 1.76.0 takes `--auth-key` repeated, here as CSV in RCLONE_AUTH_KEY).
   */
  keys: { accessKeyId: string; secretAccessKey: string }[];
  /** The folder the server serves; each bucket is a folder in it. */
  root: string;
  close(): Promise<void>;
}

const DEFAULT_BUCKETS = ['ub-test-bucket'];
/** rclone 1.76.0: `… NOTICE: Local file system at <root>: Starting s3 server on [http://127.0.0.1:<port>/]`. */
const LISTENING = /Starting s3 server on \[http:\/\/127\.0\.0\.1:(\d+)\/\]/;
/** This long the server may take to say its port. */
const START_WAIT_MS = 10_000;
/** This long close() waits after SIGTERM before SIGKILL. */
const STOP_WAIT_MS = 5000;

/**
 * `rclone serve s3 <root> --addr 127.0.0.1:0` with the keys only in the environment (`RCLONE_AUTH_KEY` as quoted CSV
 * fields `"<id>,<secret>"`, one per key, comma between them; RCLONE_CONFIG ''), the folders of `buckets` (default
 * ['ub-test-bucket']) made in `root` first. `keys`: how many keys (default 1, at least 1). The port from the line in
 * which rclone names its address (rclone 1.76.0: `Starting s3 server on [http://127.0.0.1:<port>/]`), at most 10 s.
 * close(): SIGTERM to its own process, after 5 s SIGKILL.
 */
export async function serveS3ForTest(
  root: string, binary: string, opts: { buckets?: readonly string[]; keys?: number } = {},
): Promise<ServedS3> {
  const buckets = opts.buckets ?? DEFAULT_BUCKETS;
  if (buckets.length === 0) throw new TypeError('serveS3ForTest: at least one bucket');
  const count = opts.keys ?? 1;
  if (!Number.isInteger(count) || count < 1) throw new TypeError('serveS3ForTest: at least one key');
  for (const bucket of buckets) fs.mkdirSync(path.join(root, bucket), { recursive: true });
  const keys = Array.from({ length: count }, () => ({
    accessKeyId: `UBTEST${randomBytes(7).toString('hex').toUpperCase()}`,
    secretAccessKey: `ub-test-${randomBytes(16).toString('hex')}`,
  }));
  const { accessKeyId, secretAccessKey } = keys[0]!;

  const child = spawn(binary, ['serve', 's3', root, '--addr', '127.0.0.1:0'], {
    env: {
      PATH: process.env.PATH ?? '', RCLONE_CONFIG: '',
      RCLONE_AUTH_KEY: keys.map((key) => `"${key.accessKeyId},${key.secretAccessKey}"`).join(','),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), STOP_WAIT_MS);
      await closed;
      clearTimeout(timer);
    }
  };

  let stderr = '';
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`rclone serve s3 nannte in ${START_WAIT_MS} ms keinen Port:\n${stderr}`)), START_WAIT_MS);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        const match = LISTENING.exec(stderr);
        if (match !== null) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`rclone serve s3 endete (${code ?? signal}):\n${stderr}`));
      });
    });
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    host: '127.0.0.1',
    port,
    endpoint: `127.0.0.1:${port}`,
    bucket: buckets[0]!,
    accessKeyId,
    secretAccessKey,
    keys,
    root,
    close: stop,
  };
}
