import { configDefaults, defineConfig } from 'vitest/config';

/**
 * The test files that start the real `rclone authorize`: it always listens on 127.0.0.1:53682, which exists once
 * per machine. They run in a project of their own, one file after another, and in no other project.
 */
const PORT_53682 = ['src/rclone/authorize.int.test.ts', 'src/targets/onedrive-signins.int.test.ts'];

export default defineConfig({
  test: {
    // Many tests work on real files (a database carried through every migration, restic, folders set aside). In a
    // whole run on a Windows machine the workers share one disk, and such a test took 5 to 9 seconds instead of half
    // a second (10.12.2026: two tests of store/db.test.ts ended at the default limit of 5 seconds, alone they pass).
    // A test must not depend on the speed of the machine; a test that truly hangs still ends, only later.
    testTimeout: 20_000,
    // The same holds for what a test prepares in beforeEach (a folder, a database, the app): the default limit of 10
    // seconds stayed when the limit above was raised. On 14.12.2026 such a step took 10 to 12 seconds in two whole
    // runs of a copy of the source that lay on the disk of the temp folder; alone the same files pass in a second.
    hookTimeout: 20_000,
    // At GitHub a test that fails is tried again, up to twice: a race in one test of thousands must not cost a whole
    // paid run (14.12.2026: two runs, three such tests). On the PC nothing is tried again, so a race shows there. The
    // reporter names every test that needed another attempt (lines RETRIED); read them after every run at GitHub.
    retry: process.env.CI ? 2 : 0,
    // This suite takes more than an hour at GitHub. Once a test has failed there for good (three attempts), the rest
    // is not run: on 14.12.2026 a test failed after four seconds, and the run went on for 65 paid minutes.
    bail: process.env.CI ? 1 : 0,
    reporters: process.env.GITHUB_ACTIONS ? ['default', 'github-actions', '../ci/retried-reporter.mjs'] : ['default', '../ci/retried-reporter.mjs'],
    projects: [
      {
        extends: true,
        test: { name: 'server', include: ['src/**/*.test.ts'], exclude: [...configDefaults.exclude, ...PORT_53682] },
      },
      {
        extends: true,
        test: { name: 'port-53682', include: PORT_53682, fileParallelism: false },
      },
    ],
  },
});
