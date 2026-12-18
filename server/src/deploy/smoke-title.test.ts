import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Job `image` starts the built image and looks for the page's title in the
// answer of GET /. The title stands in `web/index.html`; Vite keeps it as it is
// written. A title that changes in one of the two places only makes the job red
// after the long test job, and nothing is published.

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
const page = fs.readFileSync(path.join(repoRoot, 'web/index.html'), 'utf8');

describe('page title in the smoke test', () => {
  it('looks for the title that web/index.html has', () => {
    const job = workflow.match(/^ {2}image:\r?\n[\s\S]*?(?=^ {2}[A-Za-z_-]+:\r?\n|(?![\s\S]))/m)?.[0] ?? '';
    const checks = [...job.matchAll(/grep -q '<title>([^<']*)<\/title>' \/tmp\/index\.html/g)];
    expect(checks).toHaveLength(1);
    const titles = [...page.matchAll(/<title>([^<]*)<\/title>/g)];
    expect(titles).toHaveLength(1);
    expect(checks[0]![1]).toBe(titles[0]![1]);
  });
});
