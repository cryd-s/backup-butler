import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// `vite build` builds the app (index.html → dist); `vite build --mode program` the page of the program for the PC
// (program.html → dist-program, which the packer copies beside program.mjs as web/).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  resolve: {
    alias: { '@api': fileURLToPath(new URL('../server/src/api-types.ts', import.meta.url)) },
  },
  server: {
    proxy: { '/api': 'http://127.0.0.1:8484', '/lang.js': 'http://127.0.0.1:8484' },
  },
  build: mode === 'program'
    ? { outDir: 'dist-program', emptyOutDir: true, rollupOptions: { input: 'program.html' } }
    : { outDir: 'dist', emptyOutDir: true },
  test: {
    // At GitHub a test that fails is tried again, up to twice: a race in one test of thousands must not cost a whole
    // paid run (14.12.2026: two runs, three such tests). On the PC nothing is tried again, so a race shows there. The
    // reporter names every test that needed another attempt (lines RETRIED); read them after every run at GitHub.
    retry: process.env.CI ? 2 : 0,
    reporters: process.env.GITHUB_ACTIONS ? ['default', 'github-actions', '../ci/retried-reporter.mjs'] : ['default', '../ci/retried-reporter.mjs'],
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
  },
}));
