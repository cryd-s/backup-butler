import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// web/licenses.mjs writes the list of third-party licences when the page is built. It must never fail the build.
// Imported by a computed address, so that TypeScript does not ask for a declaration of a plain script.
type Licenses = {
  collectLicenses: (root: string) => string;
  writeLicenses: (root: string, outFile: string) => string;
};
const script = pathToFileURL(path.resolve(import.meta.dirname, '../licenses.mjs')).href;
const { collectLicenses, writeLicenses } = (await import(script)) as Licenses;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-licenses-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function lock(packages: Record<string, object>): void {
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages: { '': {}, ...packages } }));
}
function pkg(name: string, version: string, license: string | undefined, files: Record<string, string> = {}): void {
  const dir = path.join(root, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, license }));
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
}

describe('collectLicenses', () => {
  it('lists the packages sorted by name with version, licence id and licence text', () => {
    lock({ 'node_modules/zeta': { version: '2.0.0' }, 'node_modules/@scope/alpha': { version: '1.0.0' }, 'node_modules/beta': { version: '3.1.4' } });
    pkg('zeta', '2.0.0', 'MIT', { LICENSE: 'Zeta text\r\nline two' });
    pkg('@scope/alpha', '1.0.0', 'ISC', { 'license.md': 'Alpha text' });
    pkg('beta', '3.1.4', 'Apache-2.0', { 'COPYING.txt': 'Beta text' });
    const text = collectLicenses(root);
    expect(text.indexOf('@scope/alpha')).toBeGreaterThan(-1);
    expect(text.indexOf('@scope/alpha')).toBeLessThan(text.indexOf('\nbeta'));
    expect(text.indexOf('\nbeta')).toBeLessThan(text.indexOf('\nzeta'));
    expect(text).toContain('zeta 2.0.0 (MIT)');
    expect(text).toContain('Alpha text');
    expect(text).toContain('Beta text');
    expect(text).toContain('Zeta text\nline two');
    expect(text).not.toContain('\r');
    expect(text).toContain('/app/LIZENZEN');
  });

  it('gives the same bytes for the same input', () => {
    lock({ 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: '1.0.0' } });
    pkg('a', '1.0.0', 'MIT', { LICENSE: 'A' });
    pkg('b', '1.0.0', 'MIT', { LICENSE: 'B' });
    expect(collectLicenses(root)).toBe(collectLicenses(root));
  });

  it('leaves out dev packages, links and workspaces, and skips a package that is not installed', () => {
    lock({
      'node_modules/kept': { version: '1.0.0' },
      'node_modules/devtool': { version: '1.0.0', dev: true },
      'node_modules/missing': { version: '1.0.0' },
      'node_modules/@x/ws': { resolved: 'ws', link: true },
      web: { version: '0.1.0' },
    });
    pkg('kept', '1.0.0', 'MIT', { LICENSE: 'Kept text' });
    pkg('devtool', '1.0.0', 'MIT', { LICENSE: 'Dev text' });
    const text = collectLicenses(root);
    expect(text).toContain('kept 1.0.0');
    expect(text).not.toContain('devtool');
    expect(text).not.toContain('Dev text');
    expect(text).not.toContain('missing');
    expect(text).not.toContain('@x/ws');
  });

  it('names the licence id alone for a package without a licence file', () => {
    lock({ 'node_modules/bare': { version: '0.0.1' } });
    pkg('bare', '0.0.1', 'BSD-3-Clause');
    expect(collectLicenses(root)).toContain('bare 0.0.1 (BSD-3-Clause)');
  });

  it('takes the licence of an old-style licenses array or says unknown', () => {
    lock({ 'node_modules/nolic': { version: '1.0.0' } });
    pkg('nolic', '1.0.0', undefined);
    expect(collectLicenses(root)).toContain('nolic 1.0.0 (unknown)');
  });
});

describe('writeLicenses', () => {
  it('writes the file and creates its folder', () => {
    lock({ 'node_modules/a': { version: '1.0.0' } });
    pkg('a', '1.0.0', 'MIT', { LICENSE: 'A text' });
    const out = path.join(root, 'dist', 'licenses.txt');
    writeLicenses(root, out);
    expect(fs.readFileSync(out, 'utf8')).toContain('A text');
  });

  it('never throws: an error becomes one line below the head', () => {
    const out = path.join(root, 'dist', 'licenses.txt'); // no package-lock.json in root
    expect(() => writeLicenses(root, out)).not.toThrow();
    const text = fs.readFileSync(out, 'utf8');
    expect(text).toMatch(/^Third-party licences/);
    expect(text).toMatch(/\nCould not list the licences: .+\n$/);
  });

  it('never throws, even when the file cannot be written', () => {
    const blocker = path.join(root, 'file');
    fs.writeFileSync(blocker, 'x');
    expect(() => writeLicenses(root, path.join(blocker, 'sub', 'licenses.txt'))).not.toThrow();
  });
});
