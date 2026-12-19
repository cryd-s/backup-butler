import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The app and the guide link to the ZIPs of the restore program by the tag of their release and the names of their
// files (web/src/program-downloads.ts). Those names are made by the workflow `Programm`, which only a run at GitHub
// proves. A name that changes in one of the two places only would make every download a dead link, so the two are
// held together here.

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/program.yml'), 'utf8');
const downloads = fs.readFileSync(path.join(repoRoot, 'web/src/program-downloads.ts'), 'utf8');

describe('the downloads of the restore program and the workflow that makes them', () => {
  it('links to the systems the release job checks for', () => {
    const loops = [...workflow.matchAll(/for system in ([a-z -]+); do/g)].map((m) => m[1]!.trim().split(/\s+/));
    expect(loops.length).toBeGreaterThan(0);
    const listed = downloads.match(/PROGRAM_SYSTEMS = \[([^\]]*)\] as const/)?.[1] ?? '';
    const systems = [...listed.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(systems).toHaveLength(4);
    for (const loop of loops) expect(loop).toEqual(systems);
  });

  it('names a file as the release job does, under the tag the workflow starts at', () => {
    // The release job: dist-zips/Wiederherstellen-$VERSION-$system.zip, at a tag programm-v<version>.
    expect(workflow).toContain('zip="dist-zips/Wiederherstellen-$VERSION-$system.zip"');
    expect(workflow).toMatch(/tags:\s*\r?\n\s*- ['"]?programm-v\*['"]?/);
    expect(workflow).toContain('version="${GITHUB_REF_NAME#programm-v}"');
    expect(downloads).toContain('/download/programm-v${version}/Wiederherstellen-${version}-${system}.zip');
  });
});
