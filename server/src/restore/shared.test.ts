import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// server/src/restore/ is shared with the program for the PC (3b): nothing here, in no subfolder, may reach the
// database, the queue, the routes or the service of the app.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.dirname(HERE);
const FORBIDDEN_DIRS = ['store', 'runs', 'http', 'app-restore'].map((dir) => path.join(SRC, dir));

/** What a source file imports from: every `from '…'`, `import '…'`, `import('…')`, `import(`…`)` and `require('…')`. */
function importsOf(source: string): string[] {
  // Each kind of quote for itself: a template literal may hold the other quotes (`../store/${'db'}.ts`).
  return [...source.matchAll(/\b(?:from|import|require)\s*\(?\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/gu)]
    .map((m) => m[1] ?? m[2] ?? m[3]!);
}

/** The imports of a file in `dir` that restore/ may not have: node:sqlite, and anything in the forbidden folders. */
function forbiddenImports(source: string, dir: string): string[] {
  return importsOf(source).filter((from) => {
    if (from === 'node:sqlite' || from === 'sqlite') return true;
    if (!from.startsWith('.')) return false;
    const target = path.resolve(dir, from);
    return FORBIDDEN_DIRS.some((forbidden) => target === forbidden || target.startsWith(forbidden + path.sep));
  });
}

describe('restore/', () => {
  it('finds a forbidden import in any of its forms', () => {
    const sample = [
      "import { RunStore } from '../store/runs.ts';",
      "import type { RunQueue } from '../runs/queue.ts';",
      "export { x } from '../http/routes.ts';",
      "import '../app-restore/service.ts';",
      "const m = await import('../store/db.ts');",
      'const n = await import(`../store/${name}.ts`);',
      "const q = await import(`../store/${'db'}.ts`);",
      "const r = require('../runs/runner.ts');",
      'import { DatabaseSync } from "node:sqlite";',
      "import { fileCall } from '../fs/bounded.ts';",
      "import { REL_PATH_MAX } from './caps.ts';",
    ].join('\n');
    expect(forbiddenImports(sample, HERE)).toEqual([
      '../store/runs.ts', '../runs/queue.ts', '../http/routes.ts', '../app-restore/service.ts', '../store/db.ts',
      '../store/${name}.ts', "../store/${'db'}.ts", '../runs/runner.ts', 'node:sqlite',
    ]);
    // From a subfolder of restore/ the way out is one level longer; a folder of restore/ named like one is allowed.
    const sub = path.join(HERE, 'teil');
    expect(forbiddenImports("import { x } from '../../store/db.ts';\nimport { y } from '../store/eigen.ts';", sub))
      .toEqual(['../../store/db.ts']);
  });

  it('keeps restore/ free of the database, the queue and the routes', () => {
    const files = fs.readdirSync(HERE, { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.[cm]?[jt]sx?$/u.test(name) && !name.includes('.test.'));
    expect(files).toEqual(expect.arrayContaining([
      'caps.ts', 'paths.ts', 'destination.ts', 'link-walk.ts', 'new-folder.ts', 'gate.ts', 'reader.ts', 'errors.ts', 'request.ts',
    ]));
    for (const name of files) {
      const file = path.join(HERE, name);
      if (!fs.statSync(file).isFile()) continue;
      const source = fs.readFileSync(file, 'utf8');
      expect({ file: name, imports: forbiddenImports(source, path.dirname(file)) }).toEqual({ file: name, imports: [] });
    }
  });
});
