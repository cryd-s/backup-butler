import { spawn } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Test support only (left out of the build): a real SFTP server on this machine from `rclone serve sftp`, on every
// system, Windows too (R-SFTP, P-b8). Its host key is made here, so the line for known_hosts needs no ssh-keyscan.

export interface ServedSftp {
  host: '127.0.0.1';
  port: number;
  user: string;
  password: string;
  /** `[127.0.0.1]:<port> ssh-ed25519 <base64>` aus dem Schlüssel des Servers, ohne ssh-keyscan. */
  knownHostsLine: string;
  fingerprint: string;
  close(): Promise<void>;
}

const USER = 'ub-test';
const LISTENING = /SFTP server listening on 127\.0\.0\.1:(\d+)/;
/** This long the server may take to say its port. */
const START_WAIT_MS = 10_000;
/** This long close() waits after SIGTERM before SIGKILL. */
const STOP_WAIT_MS = 5000;

/** An SSH string: its length as four bytes, then the bytes. */
function sshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

/**
 * `rclone serve sftp <root> --addr 127.0.0.1:0 --user ub-test --pass <randomUUID> --key <Ed25519, PKCS#8-PEM aus
 * node:crypto, im Temp-Ordner>`, Umgebung PATH und RCLONE_CONFIG ''; den Port liest es aus der Zeile
 * `SFTP server listening on 127.0.0.1:<port>` auf stderr (höchstens 10 s).
 */
export async function serveSftpForTest(root: string, binary: string): Promise<ServedSftp> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-serve-sftp-'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const keyFile = path.join(dir, 'host-key.pem');
  fs.writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  // The last 32 bytes of the SPKI form are the raw public key.
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const blob = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(raw)]);
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
  const password = randomUUID();

  const child = spawn(binary, ['serve', 'sftp', root, '--addr', '127.0.0.1:0', '--user', USER, '--pass', password, '--key', keyFile], {
    env: { PATH: process.env.PATH ?? '', RCLONE_CONFIG: '' },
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
    fs.rmSync(dir, { recursive: true, force: true });
  };

  let stderr = '';
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`rclone serve sftp nannte in ${START_WAIT_MS} ms keinen Port:\n${stderr}`)), START_WAIT_MS);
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
        reject(new Error(`rclone serve sftp endete (${code ?? signal}):\n${stderr}`));
      });
    });
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    host: '127.0.0.1',
    port,
    user: USER,
    password,
    knownHostsLine: `[127.0.0.1]:${port} ssh-ed25519 ${blob.toString('base64')}`,
    fingerprint,
    close: stop,
  };
}
