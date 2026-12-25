import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { testResticBinary } from '../server/src/restic/test-binary.ts';

// Each spec file has a server of its own, with a demo folder of its own, so
// neither finds what the other left behind (an account, a target, a run).
// targets.spec.ts holds four tests, each with a server of its own (`grep` picks
// the test): all start from an empty configuration, the second (only in CI,
// against the SFTP server) does not depend on what the first did, the third
// (OneDrive) takes port 53682 with the real rclone and frees it before it ends,
// and the fourth (Google Drive) asks nothing of the real Google (a stand-in answers, see its entry). docker.spec.ts holds four tests in the same way: the account
// the first makes would stand in the way of the sign-in of the others.
const servers: { name: string; port: number; spec?: string; grep?: RegExp; env?: Record<string, string> }[] = [
  { name: 'first-run', port: 8499 },
  { name: 'first-backup', port: 8498 },
  { name: 'schedule-retention', port: 8497 },
  { name: 'targets', port: 8496, grep: /targets, part 1:/ },
  { name: 'targets-sftp', port: 8495, spec: 'targets', grep: /targets, part 2:/ },
  { name: 'targets-onedrive', port: 8493, spec: 'targets', grep: /targets, part 3:/ },
  // Part 4 saves a Google client against a stand-in for Google that the spec itself starts in its own process: the server
  // reaches Google only through the proxy of the environment (Node's NODE_USE_ENV_PROXY) on a fixed port the spec forwards
  // to the stand-in, and trusts only the stand-in's test certificate authority besides its own. Nothing reaches Google.
  {
    name: 'targets-gdrive',
    port: 8492,
    spec: 'targets',
    grep: /targets, part 4:/,
    env: {
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: 'http://127.0.0.1:8477',
      NO_PROXY: '127.0.0.1,localhost',
      NODE_EXTRA_CA_CERTS: path.resolve(import.meta.dirname, '..', 'server', 'src', 'rclone', 'test-google-certs', 'ca.pem'),
    },
  },
  { name: 'restore', port: 8494 },
  { name: 'docker', port: 8491, grep: /docker: switch on/ },
  { name: 'docker-needs', port: 8490, spec: 'docker', grep: /docker: needs/ },
  { name: 'docker-whole', port: 8489, spec: 'docker', grep: /docker: whole/ },
  // Etappe 16: „Ordner auslassen …“ in a path of a container; a server of its own like the two above.
  { name: 'docker-leave-out', port: 8476, spec: 'docker', grep: /docker: leave out/ },
  // 21.12.2026: several containers back in one go („Nur Docker“, then „Docker mit appdata“), and the note „Kein Pfad
  // angehakt“ answered; a server of its own like the ones above.
  { name: 'docker-several', port: 8472, spec: 'docker', grep: /docker: several/ },
  // vms.spec.ts: the first test and the password test share the server `vms` (the second signs in to the account the
  // first made and reads every answer of the page); the whole restore has a server of its own.
  { name: 'vms', port: 8488, grep: /vms: (switch on|no answer)/ },
  { name: 'vms-whole', port: 8487, spec: 'vms', grep: /vms: whole/ },
  // copy.spec.ts: a demo with a second target folder (`ziel-2`), behind a switch only this server gets.
  { name: 'copy', port: 8486, env: { DEMO_SECOND_TARGET: '1' } },
  // s3.spec.ts: a target in an S3 store that the spec itself serves (`rclone serve s3` on 127.0.0.1), reached over
  // http:// only because of this switch (SD5).
  { name: 's3', port: 8485, env: { DEMO_S3_HTTP: '1' } },
  // notify.spec.ts: e-mail and Home Assistant against a mail server and a stand-in that the spec itself starts on
  // 127.0.0.1; the demo alone sends only there (Design 17), so this server needs nothing else.
  { name: 'notify', port: 8483 },
  // emergency.spec.ts (Etappe 7): this is server A. The spec starts server B itself (DEMO_EMPTY=1, the same demo folder
  // <UB_E2E_CONFIG_DIR>/emergency, port 8481) and ends it; B connects to the target folder A backed up into.
  { name: 'emergency', port: 8482 },
  // exclusive.spec.ts (Etappe 8): the demo's exclusive share „exklusiv" (mnt/cache/exklusiv behind the link
  // mnt/user/exklusiv), backed up and brought back to its old place.
  { name: 'exclusive', port: 8480 },
  // key-back.spec.ts (Etappe 8): the emergency key put back from the printout after its file went missing or broke.
  { name: 'key-back', port: 8479 },
  // bulk.spec.ts (Etappe 9): many folders, containers and VMs at once, with the demo's second target folder (`ziel-2`)
  // for the new target after which „Was soll nach <Ziel>?“ asks.
  { name: 'bulk', port: 8478, env: { DEMO_SECOND_TARGET: '1' } },
  // sprache.spec.ts (Etappe 14): the choice of language, German and English, on a server of its own: a fresh one answers
  // `auto` at /lang.js, so the spec's English browser gets English and the server then keeps the language it stored.
  { name: 'sprache', port: 8475 },
  // home-assistant.spec.ts (Etappe 20): the connection code, the key against /api/ha/status, the ZIP of the integration.
  // Its last test opens the app under a name instead of 127.0.0.1, because only then a browser treats the page as it
  // treats the owner's (no HTTPS, so no clipboard); the server has to allow that name.
  { name: 'home-assistant', port: 8474, env: { ALLOWED_HOSTS: 'butler.home.arpa' } },
  // assistant.spec.ts (20.12.2026): the assistant of the first start with two targets, so with the demo's second target
  // folder (`ziel-2`).
  { name: 'assistant', port: 8473, env: { DEMO_SECOND_TARGET: '1' } },
  // aussehen.spec.ts: the pictures of every page and dialog for a human eye, with the demo's second target folder. Only
  // with UB_SHOTS=1: it checks nothing the other specs do not, and it takes minutes.
  // Its demo folder lies below e2e/shots (not committed), not in the temp folder: the pages show the demo's paths, and
  // the temp folder's path names the user of the PC.
  ...(process.env.UB_SHOTS === '1'
    ? [
        {
          name: 'aussehen',
          port: 8484,
          // DEMO_HISTORY (Etappe 11, L6): four weeks of invented runs, so that the calendar and the curve of the overview
          // have something to show. Only here: the logs of every other spec stay as they were.
          env: { DEMO_SECOND_TARGET: '1', DEMO_HISTORY: '1', DEMO_DIR: path.resolve(import.meta.dirname, 'shots', 'demo') },
        },
      ]
    : []),
];

// A fresh folder per run, holding one demo folder per server. The workers
// load this file as well; they inherit the variable and so reuse the folder
// instead of making their own. It is removed when the run ends, after the
// servers have been stopped (a globalTeardown would run while they still hold
// their databases).
if (process.env.UB_E2E_CONFIG_DIR === undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-e2e-'));
  process.env.UB_E2E_CONFIG_DIR = dir;
  // The demo folder of the project `aussehen` (below), fresh for each run as well.
  const shotsDemo = path.resolve(import.meta.dirname, 'shots', 'demo');
  if (process.env.UB_SHOTS === '1') fs.rmSync(shotsDemo, { recursive: true, force: true });
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (process.env.UB_SHOTS === '1') fs.rmSync(shotsDemo, { recursive: true, force: true });
    } catch {
      // Left in the temp folder; the next run takes a new one.
    }
  });
}
const configDir = process.env.UB_E2E_CONFIG_DIR;

// The backup program the servers run: RESTIC_BIN as given, else the one the
// server tests find (PATH, then the WinGet link on Windows). Set here, so the
// workers inherit it and do not look again.
process.env.RESTIC_BIN ||= testResticBinary();
const resticBin = process.env.RESTIC_BIN;

// Playwright sets FORCE_COLOR=1 for the servers and the workers, and Node
// warns about it in each when NO_COLOR is set as well (some terminals and
// agents set it). NO_COLOR would be ignored there anyway; without it, no warning.
delete process.env.NO_COLOR;

// Unraid passes HOST_HOSTNAME (the server's name) to every container. The
// servers of the tests inherit it and would call the server by that name in
// mails and pages; the tests expect the demo's 'unraid'. Gone here, before the
// servers start.
delete process.env.HOST_HOSTNAME;

const viewport = { width: 1280, height: 800 };
const baseURL = (port: number) => `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: 'tests',
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: 'list',
  projects: [
    ...servers.map((server) => ({
      name: server.name,
      testMatch: `${server.spec ?? server.name}.spec.ts`,
      ...(server.grep === undefined ? {} : { grep: server.grep }),
      use: {
        ...devices['Desktop Chrome'],
        viewport,
        // Etappe 14: a fresh server answers `auto` at /lang.js and the page then follows the language of the browser.
        // The click tests read German, so every project's browser says German, whatever the PC says.
        locale: 'de-DE',
        baseURL: baseURL(server.port),
        // Etappe 11 (T9.3): the settings open only „Ziele“ on a first visit; the click tests find everything with every
        // band open. This holds for the fixtures `page` and `context` on the project's own origin; a page a spec opens
        // itself, or one on another origin, calls keepSettingsOpen (tests/settings-open.ts).
        // Etappe 12: the groups of the overview are closed on a first visit too; the click tests look inside them, so
        // the browser remembers all three open. first-backup.spec.ts forgets that again and runs as a first visit.
        storageState: {
          cookies: [],
          origins: [
            {
              origin: baseURL(server.port),
              localStorage: [
                { name: 'ub.settings.open', value: '{"all":true}' },
                { name: 'ub.section.folders', value: 'open' },
                { name: 'ub.section.docker', value: 'open' },
                { name: 'ub.section.vms', value: 'open' },
              ],
            },
          ],
        },
      },
    })),
    // The program for the PC: its spec starts the program itself, on a port the system chooses, so it has no server
    // here and no base address.
    { name: 'program', testMatch: 'program.spec.ts', use: { ...devices['Desktop Chrome'], viewport, locale: 'de-DE' } },
  ],
  webServer: servers.map((server) => ({
    command: 'npm start',
    cwd: path.resolve(import.meta.dirname, '..'),
    url: `${baseURL(server.port)}/api/health`,
    reuseExistingServer: false,
    env: {
      DEMO: '1',
      PORT: String(server.port),
      DEMO_DIR: path.join(configDir, server.name),
      RESTIC_BIN: resticBin,
      ...server.env,
    },
  })),
});
