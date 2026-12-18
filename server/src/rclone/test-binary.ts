import { spawnSync } from 'node:child_process';
import path from 'node:path';

// Test support only (left out of the build): finds the rclone that the tests run against.

function runs(binary: string): boolean {
  // Without the parent's environment: an inherited RCLONE_* (RCLONE_VERSION, say) would make rclone fail.
  const env = { PATH: process.env.PATH ?? '', RCLONE_CONFIG: '' };
  const result = spawnSync(binary, ['version'], { env, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return result.status === 0 && result.stdout.startsWith('rclone v');
}

/** RCLONE_BIN, else rclone on PATH, else the WinGet link; throws with instructions if none runs. */
export function testRcloneBinary(): string {
  const candidates: string[] = [];
  if (process.env.RCLONE_BIN) candidates.push(process.env.RCLONE_BIN);
  candidates.push('rclone');
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'rclone.exe'));
  }
  for (const candidate of candidates) if (runs(candidate)) return candidate;
  throw new Error(
    [
      'Die Tests brauchen rclone 1.76.0, es wurde nicht gefunden.',
      `Gesucht: ${candidates.join(', ')}.`,
      'Windows: winget install --exact --id Rclone.Rclone --version 1.76.0',
      'Linux: rclone-v1.76.0-linux-amd64.zip von https://downloads.rclone.org/v1.76.0/ laden,',
      '  entpacken und rclone als /usr/local/bin/rclone ausführbar ablegen.',
      'Liegt rclone woanders, setze RCLONE_BIN auf den Pfad des Programms.',
    ].join('\n'),
  );
}
