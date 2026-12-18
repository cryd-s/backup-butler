import { describe, expect, it } from 'vitest';
import { CONTAINER_NAME, DockerError, redact, secretsOf } from './types.ts';

describe('secretsOf', () => {
  it('takes the values of at least 4 characters', () => {
    expect(secretsOf(['A=abc', 'B=abcd', 'C=', 'D=x=yz12'])).toEqual(['abcd', 'x=yz12']);
  });

  it('skips entries without an equals sign', () => {
    expect(secretsOf(['PATH', 'LONGWORDWITHOUTVALUE'])).toEqual([]);
  });
});

describe('redact', () => {
  it('replaces every occurrence, the longest value first', () => {
    expect(redact('pw abcd and abcde', ['abcd', 'abcde'])).toBe('pw *** and ***');
    expect(redact('abcd abcd', ['abcd'])).toBe('*** ***');
  });

  it('cuts the text to 500 characters', () => {
    expect(redact('x'.repeat(600), []).length).toBe(500);
  });

  it('cuts after the replacement', () => {
    expect(redact(`${'x'.repeat(498)}ub-test-geheim-1`, ['ub-test-geheim-1'])).toBe(`${'x'.repeat(498)}**`);
  });
});

describe('DockerError', () => {
  it('names the call and the kind, never the detail', () => {
    const error = new DockerError('stop', 'refused', 409, 'secret text');
    expect(error.message).toBe('docker stop refused 409');
    expect(error.detail).toBe('secret text');
    expect(error).toMatchObject({ name: 'DockerError', kind: 'refused', status: 409 });
    expect(new DockerError('ping', 'unreachable').message).toBe('docker ping unreachable');
    expect(new DockerError('ping', 'unreachable').detail).toBeNull();
  });

  it('keeps at most 500 characters of detail', () => {
    expect(new DockerError('stop', 'refused', 500, 'y'.repeat(900)).detail!.length).toBe(500);
  });
});

describe('CONTAINER_NAME', () => {
  it('takes the names Docker allows', () => {
    for (const ok of ['nextcloud', 'a', 'Maria_DB-1.x']) expect(CONTAINER_NAME.test(ok)).toBe(true);
    for (const bad of ['', '/nextcloud', '-a', '_a', 'a b']) expect(CONTAINER_NAME.test(bad)).toBe(false);
  });
});
