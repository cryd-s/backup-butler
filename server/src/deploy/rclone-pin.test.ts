import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RCLONE_VERSION } from '../rclone/version.ts';

// The Dockerfile holds the one pinned version and checksum of rclone; job
// `test` in the CI workflow reads both from there. The server's version must
// be the same, or the tests would run against another rclone than the image's.

const dockerfile = fs.readFileSync(path.resolve(import.meta.dirname, '../../../Dockerfile'), 'utf8');

/** The values of every `ARG <name>=<value>` line. */
const argValues = (name: string) =>
  [...dockerfile.matchAll(new RegExp(`^ARG ${name}=(.*)$`, 'gm'))].map((match) => match[1]);

/** The last stage: everything after the last `FROM`. */
const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM ') + 1);

/**
 * The lines that name RCLONE_VERSION other than as part of PIN_RCLONE_VERSION.
 * Comments are left out. Deliberately strict: it does not look at the
 * instruction, so every form of ARG and ENV, any indentation, any position on
 * the line and any spelling of the keyword is found.
 */
const readsRcloneVersionFlag = (text: string) =>
  text
    .split(String.fromCharCode(10))
    .filter((line) => !line.trim().startsWith('#') && /(?<!PIN_)RCLONE_VERSION/.test(line));

describe('rclone pinned in the Dockerfile', () => {
  it('pins the version of rclone that the server names', () => {
    expect(argValues('PIN_RCLONE_VERSION')).toEqual([RCLONE_VERSION]);
  });

  it('pins a checksum', () => {
    const sums = argValues('PIN_RCLONE_SHA256');
    expect(sums).toHaveLength(1);
    expect(sums[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(sums[0]).toBe('b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7');
  });

  it('puts rclone and ssh-keyscan into the image', () => {
    expect(runtimeStage).toContain('COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone');
    expect(runtimeStage).toMatch(/^ +RCLONE_BIN=\/usr\/local\/bin\/rclone( |$)/m);
    expect(runtimeStage).toMatch(/apt-get install [^\n]*openssh-client/);
  });

  it('runtime packages contain libvirt-clients', () => {
    expect(runtimeStage).toMatch(/apt-get install [^\n]*--no-install-recommends [^\n]*\blibvirt-clients\b/);
  });

  it('names no build argument or variable that rclone reads as a flag', () => {
    // rclone reads RCLONE_<FLAG> from the environment; RCLONE_VERSION is its flag --version.
    expect(readsRcloneVersionFlag(dockerfile)).toEqual([]);
  });

  it('finds every form that puts RCLONE_VERSION into an environment, and nothing else', () => {
    const tab = String.fromCharCode(9);
    const found = (line: string) => readsRcloneVersionFlag(line);
    expect(found('ARG RCLONE_VERSION=1.76.0')).toHaveLength(1);
    expect(found('    RCLONE_VERSION=1.76.0 ' + String.fromCharCode(92))).toHaveLength(1);
    expect(found(tab + 'RCLONE_VERSION=1.76.0')).toHaveLength(1);
    expect(found('    PORT=1 RCLONE_VERSION=1 ' + String.fromCharCode(92))).toHaveLength(1);
    expect(found('ENV A=1 RCLONE_VERSION=1.76.0')).toHaveLength(1);
    expect(found('ENV RCLONE_VERSION 1.76.0')).toHaveLength(1);
    expect(found('env' + tab + 'RCLONE_VERSION=1')).toHaveLength(1);
    expect(found('ENV NODE_ENV=production' + String.fromCharCode(10) + tab + 'RCLONE_VERSION=1')).toHaveLength(1);

    expect(found('ARG PIN_RCLONE_VERSION=1.76.0')).toEqual([]);
    expect(found('    name="rclone-v' + '$' + '{PIN_RCLONE_VERSION}-linux-amd64"; ')).toEqual([]);
    expect(found('ENV RCLONE_BIN=/usr/local/bin/rclone')).toEqual([]);
    expect(found('# RCLONE_VERSION ist rclones Schalter --version')).toEqual([]);
    expect(found('  ' + tab + '# RCLONE_VERSION')).toEqual([]);
  });
});
