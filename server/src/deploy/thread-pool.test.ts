import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// libuv's thread pool has 4 threads unless UV_THREADPOOL_SIZE says otherwise, and Node reads it before the
// server's code runs: so the size is set in the image, not in the code (server/src/fs/bounded.ts).

const dockerfile = fs.readFileSync(path.resolve(import.meta.dirname, '../../../Dockerfile'), 'utf8');

/** The lines of the `ENV` block in the part after the last `FROM`, without the backslash that continues them. */
function runtimeEnvLines(): string[] {
  const lines = dockerfile.split(/\r?\n/);
  const lastFrom = lines.findLastIndex((line) => /^FROM\s/i.test(line));
  const stage = lines.slice(lastFrom + 1);
  const start = stage.findIndex((line) => /^ENV\s/i.test(line));
  if (start === -1) return [];
  const block: string[] = [];
  for (let i = start; i < stage.length; i++) {
    const line = stage[i]!.trim();
    const isComment = line.startsWith('#');
    if (!isComment) block.push(line.replace(/^ENV\s+/i, '').replace(/\s*\\$/, ''));
    if (!isComment && !line.endsWith('\\')) break;
  }
  return block;
}

describe('thread pool in the image', () => {
  it('sets 16 threads for file accesses in the image', () => {
    expect(runtimeEnvLines()).toContain('UV_THREADPOOL_SIZE=16');
  });
});
