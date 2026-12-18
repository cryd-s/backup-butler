import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { windowsProgram } from './places.ts';

// Opens the page in the owner's browser with the system's own opener. Whatever goes wrong changes nothing: the address
// stands in the text window.

/**
 * win32: <SystemRoot>\explorer.exe when it is there (Node looks for a bare name in the current folder first), else
 * explorer.exe; darwin: open; else xdg-open. Always with [url], no shell, detached.
 */
export function openBrowser(
  url: string,
  platform: NodeJS.Platform,
  spawnProcess: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = fs.existsSync,
): void {
  const opener = platform === 'win32'
    ? windowsProgram(env, ['explorer.exe'], exists) ?? 'explorer.exe'
    : platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawnProcess(opener, [url], { shell: false, detached: true, stdio: 'ignore' });
    // A missing opener reports itself as an event; without a listener it would end the program.
    child.on('error', () => {});
    child.unref();
  } catch {
    // The address stands in the window.
  }
}
