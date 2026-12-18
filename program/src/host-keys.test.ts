import { describe, expect, it } from 'vitest';
import { fingerprintOf, knownHostsLines } from './host-keys.ts';

/** P-b7: a real host key line and the fingerprint `ssh-keygen -lf` gives for it. */
const LINE = '[box.example]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';

/** An ssh-rsa key blob (the type field and two fields of length 1); only its type must match the line's. */
const RSA_BLOB = Buffer.concat([
  Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-rsa'), Buffer.from([0, 0, 0, 1, 1]), Buffer.from([0, 0, 0, 1, 7]),
]).toString('base64');

describe('host keys', () => {
  it('fingerprints a host key as ssh-keygen -lf does', () => {
    expect(fingerprintOf(LINE)).toBe('SHA256:rEpRVTRZtwPCJfB9+IFnOdbwmg2eHynQq0Zhv11yMOw');
  });

  it('takes only known_hosts lines of the three key types', () => {
    expect(knownHostsLines([LINE, `box.example ssh-rsa ${RSA_BLOB}`])).toEqual([LINE, `box.example ssh-rsa ${RSA_BLOB}`]);
    expect(knownHostsLines([])).toEqual([]);
    // A comment line.
    expect(knownHostsLines([LINE, `# ${LINE}`])).toBeNull();
    // A type the program does not take.
    expect(knownHostsLines([`box.example ssh-dss ${RSA_BLOB}`])).toBeNull();
    // A line with a line break, at its end or within.
    expect(knownHostsLines([`${LINE}\n`])).toBeNull();
    expect(knownHostsLines([`${LINE}\n${LINE}`])).toBeNull();
    // A marker, a comment after the key, a blob of another type than the line names, no base64, no text.
    expect(knownHostsLines([`@revoked ${LINE}`])).toBeNull();
    expect(knownHostsLines([`${LINE} kommentar`])).toBeNull();
    expect(knownHostsLines([`box.example ssh-ed25519 ${RSA_BLOB}`])).toBeNull();
    expect(knownHostsLines(['box.example ssh-ed25519 nicht*base64'])).toBeNull();
    expect(knownHostsLines([42 as unknown as string])).toBeNull();
  });
});
