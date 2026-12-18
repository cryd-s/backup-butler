import { defineConfig } from 'vitest/config';

// The program as one file for Node (P-b1): every package bundled in, nothing but Node's own modules left to load.
export default defineConfig({
  define: { __PROGRAM_VERSION__: JSON.stringify(process.env.UB_PROGRAM_VERSION ?? '0.0.0-dev') },
  build: {
    ssr: 'src/main.ts',
    outDir: 'dist',
    emptyOutDir: true,
    target: 'node24',
    minify: false,
    rollupOptions: { output: { format: 'es', entryFileNames: 'program.mjs', codeSplitting: false } },
  },
  ssr: { noExternal: true, target: 'node' },
  test: {
    // At GitHub a test that fails is tried again, up to twice: a race in one test of thousands must not cost a whole
    // paid run (14.12.2026: two runs, three such tests). On the PC nothing is tried again, so a race shows there. The
    // reporter names every test that needed another attempt (lines RETRIED); read them after every run at GitHub.
    retry: process.env.CI ? 2 : 0,
    reporters: process.env.GITHUB_ACTIONS ? ['default', 'github-actions', '../ci/retried-reporter.mjs'] : ['default', '../ci/retried-reporter.mjs'],
    include: ['src/**/*.test.ts', 'build/**/*.test.ts', 'launchers/**/*.test.ts', 'anleitung/**/*.test.ts', 'window/**/*.test.ts'],
  },
});
