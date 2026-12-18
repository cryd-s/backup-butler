import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The program reads targets and never writes into them; it has no database and no queue of the app.

const PROGRAM = path.resolve(import.meta.dirname, '..');
const SERVER_SRC = path.resolve(PROGRAM, '..', 'server', 'src');

/** Every .ts file under `dir` that is no test, as absolute paths; none if `dir` is missing. */
function sources(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.includes('.test.'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** What a file imports: static, re-exported and dynamic specifiers. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) found.push(match[1]!);
  return found;
}

/** The reasons a file breaks the rule; empty if it keeps it. */
function violations(file: string, text: string): string[] {
  const found: string[] = [];
  for (const specifier of specifiers(text)) {
    if (specifier === 'node:sqlite' || specifier === 'sqlite') {
      found.push(`${specifier}`);
      continue;
    }
    if (!specifier.startsWith('.')) continue;
    const inServer = path.relative(SERVER_SRC, path.resolve(path.dirname(file), specifier)).split(path.sep).join('/');
    if (inServer.startsWith('..') || path.isAbsolute(inServer)) continue;
    const area = inServer.split('/')[0];
    const refused =
      (['store', 'runs', 'app-restore'].includes(area!) && inServer !== 'store/private-files.ts') ||
      (area === 'http' && !['http/guards.ts', 'http/download-stream.ts'].includes(inServer)) ||
      // s3-input.ts hangs on service.ts; the single rules are in s3-rules.ts, which imports nothing.
      ['targets/service.ts', 'targets/remote.ts', 'targets/s3-input.ts'].includes(inServer);
    if (refused) found.push(`server/src/${inServer}`);
  }
  for (const line of text.split('\n')) {
    if (line.includes('ResticClient') && !line.trimStart().startsWith('import type')) found.push(`ResticClient: ${line.trim()}`);
  }
  return found;
}

describe('the program', () => {
  it('keeps the program away from the database, the queue and the writing restic client', () => {
    const files = [...sources(path.join(PROGRAM, 'src')), ...sources(path.join(PROGRAM, 'build'))];
    expect(files.map((file) => path.basename(file))).toContain('open-target.ts');
    const broken: Record<string, string[]> = {};
    for (const file of files) {
      const found = violations(file, fs.readFileSync(file, 'utf8'));
      if (found.length > 0) broken[path.relative(PROGRAM, file)] = found;
    }
    expect(broken).toEqual({});

    // The check itself finds what it looks for.
    const probe = path.join(PROGRAM, 'src', 'probe.ts');
    expect(violations(probe, "import { openDatabase } from '../../server/src/store/db.ts';")).toEqual(['server/src/store/db.ts']);
    expect(violations(probe, "import { writePrivateFile } from '../../server/src/store/private-files.ts';")).toEqual([]);
    expect(violations(probe, "import { DatabaseSync } from 'node:sqlite';")).toEqual(['node:sqlite']);
    expect(violations(probe, "const m = await import('../../server/src/runs/queue.ts');")).toEqual(['server/src/runs/queue.ts']);
    expect(violations(probe, "export { x } from '../../server/src/app-restore/service.ts';")).toEqual(['server/src/app-restore/service.ts']);
    expect(violations(probe, "import { app } from '../../server/src/http/app.ts';")).toEqual(['server/src/http/app.ts']);
    expect(violations(probe, "import { REQUEST_HEADER } from '../../server/src/http/guards.ts';")).toEqual([]);
    expect(violations(probe, "import { streamDownload } from '../../server/src/http/download-stream.ts';")).toEqual([]);
    expect(violations(probe, "import { TargetService } from '../../server/src/targets/service.ts';")).toEqual(['server/src/targets/service.ts']);
    expect(violations(probe, "import { x } from '../../server/src/targets/remote.ts';")).toEqual(['server/src/targets/remote.ts']);
    expect(violations(probe, "import type { ResticClient } from '../../server/src/restic/client.ts';")).toEqual([]);
    expect(violations(probe, 'const restic = new ResticClient({ binary, cacheDir });')).toHaveLength(1);
  });
});
