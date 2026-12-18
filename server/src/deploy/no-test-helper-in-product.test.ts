import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The build leaves test support out only as files of their own (server/tsconfig.build.json excludes them); a product
// file that imported one would carry it into the image or the program's bundle, and with the stand-in for Google its
// reading of the test certificate and its key. So no file of the product imports a test helper (`*.test-helper.ts`:
// the stand-ins for Microsoft and Google) or anything under `test-google-certs`.
//
// What counts as test-only, taken from the tree and its configs, not guessed: in `server/src` every file that
// server/tsconfig.build.json excludes (`src/**/*.test.ts` - which covers `.int.test.ts`, `.contract.test.ts`,
// `.sftp.int.test.ts`, `.linux.int.test.ts` -, `src/**/*.test-helper.ts`, and the named test modules such as
// `src/http/test-helpers.ts`, `src/rclone/test-binary.ts`); in `program/src` every `*.test.ts` (the only test files
// program/vite.config.ts includes there; the program has no other test-only file in `src`).

const repoRoot = path.resolve(import.meta.dirname, '../../..');

/** Every .ts file under `dir`, as a path relative to the repository with `/`. */
function tsFiles(dir: string): string[] {
  return (fs.readdirSync(path.join(repoRoot, dir), { recursive: true }) as string[])
    .map((name) => `${dir}/${name.replaceAll('\\', '/')}`)
    .filter((name) => name.endsWith('.ts'));
}

/** server/tsconfig.build.json's exclude, as tests on a path relative to `server/`. */
function buildExcludes(): ((file: string) => boolean)[] {
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server/tsconfig.build.json'), 'utf8')) as { exclude: string[] };
  return config.exclude.map((pattern) => {
    const suffix = /^src\/\*\*\/\*(\.[A-Za-z0-9.-]+)$/.exec(pattern)?.[1];
    if (suffix !== undefined) return (file: string) => file.endsWith(suffix);
    // Only the two forms the config uses today: a new form must be taught here, not passed by.
    if (!/^src\/[A-Za-z0-9/_.-]+\.ts$/.test(pattern)) throw new Error(`tsconfig.build.json: exclude ${pattern} has an unknown form`);
    return (file: string) => file === pattern;
  });
}

/** The product's source files: what the build and the program's bundle can reach. */
function productFiles(): string[] {
  const excludes = buildExcludes();
  const server = tsFiles('server/src').filter((file) => !excludes.some((excluded) => excluded(file.slice('server/'.length))));
  const program = tsFiles('program/src').filter((file) => !file.endsWith('.test.ts'));
  return [...server, ...program];
}

/** The module paths a file names in an import, export ... from, import() or require(). */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const pattern of [
    /^\s*import\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm,
    /^\s*export\s+[^'";]*?\s+from\s+['"]([^'"]+)['"]/gm,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of text.matchAll(pattern)) found.push(match[1]!);
  }
  return found;
}

/** Whether `specifier`, named in `file`, is test support the product must not reach. */
function isTestSupport(file: string, specifier: string): boolean {
  const target = specifier.startsWith('.') ? path.posix.join(path.posix.dirname(file), specifier) : specifier;
  return target.endsWith('.test-helper.ts') || target.split('/').includes('test-google-certs');
}

describe('test support in the product', () => {
  it('lets no file of the product import a test helper or the test certificates', () => {
    const files = productFiles();
    // The scan sees the product: the files that start the app and the program, and the client of rclone.
    expect(files).toContain('server/src/main.ts');
    expect(files).toContain('server/src/rclone/client.ts');
    expect(files).toContain('program/src/main.ts');
    // And leaves out what only tests use.
    for (const testOnly of ['server/src/http/test-helpers.ts', 'server/src/rclone/test-binary.ts', 'server/src/rclone/test-google.test-helper.ts']) {
      expect(files).not.toContain(testOnly);
    }

    const offending = files.flatMap((file) => {
      const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
      return specifiers(text).filter((specifier) => isTestSupport(file, specifier)).map((specifier) => `${file} -> ${specifier}`);
    });
    expect(offending).toEqual([]);
  });

  it('finds every form of such an import', () => {
    const file = 'server/src/rclone/client.ts';
    const text = [
      "import { startFakeGoogle } from './test-google.test-helper.ts';",
      "import type { FakeMicrosoft } from './test-microsoft.test-helper.ts';",
      "export { TEST_CLIENT } from '../rclone/test-google.test-helper.ts';",
      "const m = await import('./test-google.test-helper.ts');",
      "import ca from './test-google-certs/ca.pem';",
      "import { renderConfig } from './config.ts';",
    ].join('\n');
    expect(specifiers(text).filter((specifier) => isTestSupport(file, specifier))).toEqual([
      './test-google.test-helper.ts', './test-microsoft.test-helper.ts', './test-google-certs/ca.pem',
      '../rclone/test-google.test-helper.ts', './test-google.test-helper.ts',
    ]);
  });
});
