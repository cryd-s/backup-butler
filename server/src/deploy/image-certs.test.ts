import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// rclone (Go) takes the root certificates from the system and brings none of
// its own. The runtime stage of the image has none unless it installs them, and
// then every call to a target over HTTPS (OneDrive) fails in the container
// while every test on a normal machine passes. Job `image` proves it in CI.

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');

/** The runtime stage: everything after the last `FROM node:26-trixie-slim` line without a stage name. */
const runtimeStage = dockerfile.slice(dockerfile.search(/^FROM node:26-trixie-slim\r?$(?![\s\S]*^FROM )/m));

describe('root certificates in the image', () => {
  it('installs the root certificates in the stage the app runs in', () => {
    expect(runtimeStage.startsWith('FROM node:26-trixie-slim')).toBe(true);
    expect(runtimeStage).not.toContain(' AS ');
    const installLines = runtimeStage.split('\n').filter((line) => line.includes('apt-get install'));
    expect(installLines).toHaveLength(1);
    expect(installLines[0]).toMatch(/\bca-certificates\b/);
  });

  it('checks the certificates and HTTPS of rclone in the step that inspects the image, and stops on failure', () => {
    // The job `image` runs from its key to the next job key; the step from its name to the next step.
    const job = workflow.match(/^ {2}image:\r?\n[\s\S]*?(?=^ {2}[A-Za-z_-]+:\r?\n|(?![\s\S]))/m)?.[0] ?? '';
    expect(job).toContain('docker/build-push-action');
    const step = job.match(/^ {6}- name: Inhalt des Images prüfen\r?\n[\s\S]*?(?=^ {6}- |(?![\s\S]))/m)?.[0] ?? '';
    expect(step).not.toBe('');

    // (a) the certificate file, then a `||` branch that names the error and exits
    expect(step).toMatch(
      /-c 'test -s \/etc\/ssl\/certs\/ca-certificates\.crt' \\\r?\n\s*\|\| \{[^}\n]*FEHLER:[^}\n]*exit 1; \}/,
    );
    // (b) rclone lists a page over HTTPS, then a `||` branch that exits
    expect(step).toMatch(
      /listed=\$\(docker run [^\n]*"\$RCLONE_BIN" lsf --http-url https:\/\/[^\n]*\) \\\r?\n\s*\|\| \{[^}\n]*exit 1; \}/,
    );
    // (c) the listing must not be empty
    expect(step).toMatch(/\[ -n "\$listed" \] \|\| \{[^}\n]*exit 1; \}/);
  });
});
