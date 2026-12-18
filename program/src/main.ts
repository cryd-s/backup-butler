import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { APP_CLOSE_WAIT_MS, PROGRAM_KEY_MS, PROGRAM_STOP_WAIT_MS } from '../../server/src/limits.ts';
import { RcloneClient } from '../../server/src/rclone/client.ts';
import { ReadOnlyRestic } from '../../server/src/restic/read-only.ts';
import { openBrowser } from './browser.ts';
import { ProgramCore } from './core.ts';
import { crashHandler } from './crash.ts';
import { systemLang } from './lang.ts';
import { ProgramEvents } from './events.ts';
import { ProgramGoogleSignIns } from './gdrive-signin.ts';
import { binaries, cacheDirOf, programDir, putRcloneOnPath, sshKeyscanOf, webDirOf } from './places.ts';
import { startProgramServer, type ProgramServer } from './server.ts';
import { pidAlive, removeLeftovers, SessionDir } from './session-dir.ts';
import { textsFor } from './texts.ts';
import { timedRestic } from './timed-restic.ts';
import { PROGRAM_VERSION } from './version.ts';
import { addressLines, endWithInput, windowMode } from './window-mode.ts';

// The program for the PC: a text window, a server on 127.0.0.1 and the page in the owner's browser.
//
// With `--window` (window-mode.ts) the window of Windows (Wiederherstellen.exe) has started it hidden: no browser, one
// line `UB-ADRESSE <address>` instead of the lines for a person, and the end of the input as one more way of ending.
//
// Ways of ending: Ctrl+C (SIGINT), SIGTERM, closing the window (SIGHUP on every system; on Windows Node also gets
// it when the console window closes, and Windows ends the process some seconds later), Ctrl+Break on Windows
// (SIGBREAK), "Beenden" on the page (quit), a failure at the start, and every other end of the process
// (process.on('exit')), also a crash (uncaughtException, unhandledRejection: one line with the error's name, never
// Node's stack). Each removes the session folder. A hard kill (SIGKILL, the task manager, a power cut) is
// seen by no program: the next start removes what it left (removeLeftovers).
//
// The launch scripts start Node with UV_THREADPOOL_SIZE=16 (Node's default is 4). The shared fileCall guard
// (server/src/fs/bounded.ts) lets up to HANGING_FILE_CALLS_MAX file calls hang before it refuses more, and assumes sixteen
// pool threads, as the app's image has: with four, four calls on a drive that does not answer (a share of the server
// that is gone, a pulled USB disk) would hold every thread and block every other file access of the program. libuv reads
// the variable when its pool starts, so it is set in the scripts, not here in process.env.

// A crash prints one line with the name of the error, never Node's message and stack (they can name a path).
// The language of the system, read once here and passed down (lang.ts); the tests of the pieces ask for German themselves.
const texts = textsFor(systemLang(process.env, Intl.DateTimeFormat().resolvedOptions().locale));
const onCrash = crashHandler(say, (code) => process.exit(code), texts);
process.on('uncaughtException', onCrash);
process.on('unhandledRejection', onCrash);

// Before anything is started: Node looks for a program given by its bare name in the current folder first. The current
// folder is the program's own, never the one the owner happened to start it from.
const dir = programDir(import.meta.url);
process.chdir(dir);

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--version')) {
    say(PROGRAM_VERSION);
    process.exit(0);
  }

  const temp = os.tmpdir();
  // There is no own session folder yet (`temp` itself is none). A folder with this program's own pid is a leftover of
  // an earlier run that had the same number.
  const left = removeLeftovers(temp, temp, (pid) => pid !== process.pid && pidAlive(pid));
  if (left.notRemoved.length > 0) say(texts.leftovers(left.notRemoved.length));
  const session = SessionDir.create(temp, process.pid);
  // The last safeguard: whatever ends the process from here on, the secrets go with it.
  process.on('exit', () => session.removeSync());

  let server: ProgramServer | null = null;
  let core: ProgramCore | null = null;
  let ending = false;
  /** Stops a restore, removes the session folder, closes the server, says so and ends with 0; once. */
  async function end(): Promise<void> {
    if (ending) return;
    ending = true;
    // A restore that runs is stopped first (it ends as interrupted): core.stop aborts it before it returns its promise,
    // so no restic or rclone starts any more, and those that run have read their files. The session folder goes at
    // once, before the wait: a system that ends the program soon after the signal (Windows gives a closed console a few
    // seconds) finds no secret left. Then the program waits until restic is gone, or, should it not be after
    // PROGRAM_STOP_WAIT_MS (its kill comes after KILL_AFTER_MS), says so.
    const stopping = core === null ? Promise.resolve(true) : core.stop(PROGRAM_STOP_WAIT_MS).catch(() => true);
    session.removeSync();
    // restorer.stop never rejects; should it, nothing is known to tell.
    if (!(await stopping)) say(texts.restoreNotStopped);
    if (server !== null) {
      const closing = server.close().catch(() => {});
      await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, APP_CLOSE_WAIT_MS).unref())]);
    }
    // Once more: whatever a process that was still ending kept open (Windows refuses to remove an open file).
    session.removeSync();
    say(texts.ended);
    process.exit(0);
  }
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) process.on(signal, () => void end());
  // The window closes the input to ask for the end, and the input ends too when the window is gone.
  const inWindow = windowMode(process.argv);
  if (inWindow) endWithInput(process.stdin, end);

  const tools = binaries(dir, process.env, process.platform);
  putRcloneOnPath(tools.rclone, process.env);
  const cacheDir = cacheDirOf(process.env, process.platform, os.homedir());
  const log = (line: string): void => say(line);
  const restic = new ReadOnlyRestic({ binary: tools.restic, cacheDir: path.join(cacheDir, 'restic'), log });
  try {
    await restic.version();
  } catch {
    say(texts.noRestic);
    process.exit(1);
  }
  // Only in the repository layout may the page be missing (404 until it is built); the packaged program needs its own.
  const webDir = webDirOf(dir);
  if (webDir === null) {
    say(texts.noPage);
    process.exit(1);
  }
  const rclone = new RcloneClient({ binary: tools.rclone, cacheDir: path.join(cacheDir, 'rclone'), log });
  // The sign-ins at Google talk to Google's own addresses only, with Node's fetch: no address and no proxy of a test here.
  const googleSignIns = new ProgramGoogleSignIns({ session, log, texts });
  // Each read at the destination says how long it took (the owner reads the numbers out of this window).
  const timed = timedRestic(restic, (call, ms, ok) => log(texts.readAtDestination(call, ms / 1000, ok)));
  core = new ProgramCore({
    restic: timed, rclone, session, cacheDir, version: PROGRAM_VERSION, log, events: new ProgramEvents(),
    sshKeyscan: sshKeyscanOf(process.env, process.platform), rcloneBinary: tools.rclone, googleSignIns, texts,
  });

  const key = randomBytes(32).toString('base64url');
  let connected = false;
  server = await startProgramServer(core, {
    key,
    webDir,
    log,
    texts,
    onQuit: () => void end(),
    onConnected(url) {
      if (connected) return;
      connected = true;
      if (!inWindow) say(texts.connected(url));
    },
  });
  const address = `${server.url}?k=${key}`;
  for (const line of addressLines(address, PROGRAM_KEY_MS / 60_000, inWindow, texts)) say(line);
  if (!inWindow && process.env.UB_PROGRAM_NO_BROWSER !== '1') openBrowser(address, process.platform);
}

main().catch(onCrash);
