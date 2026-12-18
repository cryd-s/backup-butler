import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';

// The program as the ZIP carries it: one file that Node runs without node_modules (P-b1).

const PROGRAM = path.resolve(import.meta.dirname, '..');

let outDir: string | undefined;

afterEach(() => {
  if (outDir !== undefined) fs.rmSync(outDir, { recursive: true, force: true });
  outDir = undefined;
});

/**
 * Every module the bundle loads: the imports and dynamic imports the bundler names for the chunk, the import and
 * export lines of the file, and the __require calls of the packages written for CommonJS. (A regular expression for
 * `import(…)` would also find the JSDoc types of the packages, which load nothing.)
 */
function loaded(text: string, chunk: { imports: string[]; dynamicImports: string[] }): string[] {
  const found = new Set<string>([...chunk.imports, ...chunk.dynamicImports]);
  for (const pattern of [
    /^\s*import\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/gm,
    /^\s*export\s+[^'";]*?\s+from\s+["']([^"']+)["']/gm,
    /\b__require\(\s*["']([^"']+)["']\s*\)/g,
  ]) {
    for (const match of text.matchAll(pattern)) found.add(match[1]!);
  }
  return [...found].sort();
}

describe('the bundle', () => {
  it('bundles the program into one file that needs nothing but Node', async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-program-bundle-'));
    const result = await build({ root: PROGRAM, configFile: path.join(PROGRAM, 'vite.config.ts'), logLevel: 'silent', build: { outDir } });

    expect(fs.readdirSync(outDir)).toEqual(['program.mjs']);
    const outputs = (Array.isArray(result) ? result : [result]) as { output: { type: string; fileName: string; imports?: string[]; dynamicImports?: string[] }[] }[];
    const chunks = outputs.flatMap((output) => output.output);
    expect(chunks.map((chunk) => [chunk.type, chunk.fileName])).toEqual([['chunk', 'program.mjs']]);
    const text = fs.readFileSync(path.join(outDir, 'program.mjs'), 'utf8');
    expect(text).not.toMatch(/node:sqlite|DatabaseSync/);
    const modules = loaded(text, { imports: chunks[0]!.imports ?? [], dynamicImports: chunks[0]!.dynamicImports ?? [] });
    expect(modules).toContain('node:http');
    expect(modules.filter((name) => !isBuiltin(name))).toEqual([]);

    // Started from a folder without node_modules, with nothing but Node.
    const version = execFileSync(process.execPath, [path.join(outDir, 'program.mjs'), '--version'], {
      cwd: outDir, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 30_000,
    });
    expect(version.trim()).toBe(process.env.UB_PROGRAM_VERSION ?? '0.0.0-dev');
  }, 60_000);
});
