import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The page ships the fonts Red Hat Text and Sora (SIL Open Font License 1.1). The licence asks that its text travels
// with the fonts: the image carries one text per font package under /app/LIZENZEN. They come from the build stage,
// where `npm ci` with workspaces puts the packages of `web` into the root's node_modules (package-lock.json has them as
// `node_modules/@fontsource/…`, not under `web/node_modules`).
//
// There is no Docker on the development PC, and a wrong line of the Dockerfile would only show in the paid run at
// GitHub (L13). So these checks read the Dockerfile, fonts.css and the lock file and look for every source after
// `npm ci` here. Names are compared letter for letter with the folder's entries: Windows finds `license` for `LICENSE`,
// the Linux of the image does not.

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
const lockText = fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8');
const lock = JSON.parse(lockText) as { packages: Record<string, unknown> };
const fontsCss = fs.readFileSync(path.join(repoRoot, 'web', 'src', 'styles', 'fonts.css'), 'utf8');

/** The runtime stage: everything after the last `FROM node:26-trixie-slim` line without a stage name. */
const runtimeStage = dockerfile.slice(dockerfile.search(/^FROM node:26-trixie-slim\r?$(?![\s\S]*^FROM )/m));
const runtimeLines = runtimeStage.split(/\r?\n/).map((line) => line.trim());

/** Every COPY of the runtime stage that takes something of a font package from the build stage. */
const fontCopies = runtimeLines
  .filter((line) => /^COPY\s/.test(line) && line.includes('@fontsource/'))
  .map((line) => {
    const match = /^COPY --from=build \/app\/node_modules\/@fontsource\/([a-z0-9-]+)\/(\S+) (\S+)$/.exec(line);
    return { line, pkg: match?.[1] ?? null, file: match?.[2] ?? null, to: match?.[3] ?? null };
  });

/** The urls of fonts.css without comments, as written: `@fontsource/<p>/files/<file>`. */
const fontUrls = [...fontsCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/url\(\s*'([^']+)'\s*\)/g)].map((match) => match[1]!);

/** The packages fonts.css names. */
const fontPackages = [...new Set(fontUrls.map((url) => /^@fontsource\/([a-z0-9-]+)\//.exec(url)?.[1] ?? url))].sort();

/** Whether `parts` exist below `base`, each part spelt exactly as in its folder (also on a system that ignores case). */
function existsExactly(base: string, parts: readonly string[]): boolean {
  let dir = base;
  for (const part of parts) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    if (!fs.readdirSync(dir).includes(part)) return false;
    dir = path.join(dir, part);
  }
  return true;
}

describe('fonts in the image', () => {
  it('the runtime stage copies one OFL text per package fonts.css names, to /app/LIZENZEN/<p>-OFL.txt, and no other', () => {
    expect(runtimeStage.startsWith('FROM node:26-trixie-slim')).toBe(true);
    expect(fontPackages).toEqual(['red-hat-text', 'sora']);
    // Every COPY of a font package has the one form the checks below understand.
    expect(fontCopies.filter((copy) => copy.pkg === null).map((copy) => copy.line)).toEqual([]);
    const licences = fontCopies.filter((copy) => copy.to?.startsWith('/app/LIZENZEN/'));
    expect(licences.map((copy) => copy.pkg).sort()).toEqual(fontPackages);
    for (const copy of licences) {
      expect(copy.file, copy.line).toBe('LICENSE');
      expect(copy.to, copy.line).toBe(`/app/LIZENZEN/${copy.pkg}-OFL.txt`);
    }
    expect(dockerfile).not.toContain('ibm-plex');
  });

  it('every COPY --from=build /app/node_modules/@fontsource/<p>/<file> has a source after npm ci', () => {
    expect(fontCopies.length).toBeGreaterThan(0);
    for (const copy of fontCopies) {
      expect(existsExactly(repoRoot, ['node_modules', '@fontsource', copy.pkg!, ...copy.file!.split('/')]), copy.line).toBe(true);
    }
    // The case the check is there for: a name in other letters is no source.
    expect(existsExactly(repoRoot, ['node_modules', '@fontsource', 'sora', 'License'])).toBe(false);
  });

  it('every url(…) of fonts.css exists below node_modules of the root, resolved as Vite does', () => {
    // Six faces: Red Hat Text 400 and 700, Sora 700, each latin and latin-ext.
    expect(fontUrls).toHaveLength(6);
    for (const url of fontUrls) {
      expect(url, url).toMatch(/^@fontsource\/[a-z0-9-]+\/files\/[a-z0-9-]+\.woff2$/);
      expect(existsExactly(repoRoot, ['node_modules', ...url.split('/')]), url).toBe(true);
    }
  });

  it('red-hat-display is gone from Dockerfile, fonts.css, web/package.json, the keys of package-lock.json and program/build/package.ts', () => {
    const texts: Record<string, string> = {
      Dockerfile: dockerfile,
      'fonts.css': fontsCss,
      'web/package.json': fs.readFileSync(path.join(repoRoot, 'web', 'package.json'), 'utf8'),
      'program/build/package.ts': fs.readFileSync(path.join(repoRoot, 'program', 'build', 'package.ts'), 'utf8'),
    };
    for (const [name, text] of Object.entries(texts)) {
      expect(text, name).not.toMatch(/red-hat-display|Red Hat Display/);
    }
    expect(Object.keys(lock.packages).filter((key) => key.includes('red-hat-display'))).toEqual([]);
    expect(lockText).not.toContain('red-hat-display');
  });

  it('package-lock.json holds node_modules/@fontsource/sora and not web/node_modules/@fontsource/sora', () => {
    for (const pkg of fontPackages) {
      expect(lock.packages).toHaveProperty([`node_modules/@fontsource/${pkg}`]);
      expect(lock.packages).not.toHaveProperty([`web/node_modules/@fontsource/${pkg}`]);
    }
    expect((lock.packages['node_modules/@fontsource/sora'] as { version?: string }).version).toBe('5.3.1');
  });
});
