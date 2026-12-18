import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESTIC_VERSION } from '../restic/client.ts';

// The Dockerfile holds the one pinned version and checksum of restic; job
// `test` in the CI workflow reads both from there. The server's version must
// be the same, or the tests would run against another restic than the image's.

const dockerfile = fs.readFileSync(path.resolve(import.meta.dirname, '../../../Dockerfile'), 'utf8');

/** The values of every `ARG <name>=<value>` line. */
const argValues = (name: string) =>
  [...dockerfile.matchAll(new RegExp(`^ARG ${name}=(.*)$`, 'gm'))].map((match) => match[1]);

describe('restic pinned in the Dockerfile', () => {
  it('is the version the server expects, stated once', () => {
    expect(argValues('RESTIC_VERSION')).toEqual([RESTIC_VERSION]);
  });

  it('has one SHA-256 of 64 lower-case hex characters', () => {
    const sums = argValues('RESTIC_SHA256');
    expect(sums).toHaveLength(1);
    expect(sums[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});
