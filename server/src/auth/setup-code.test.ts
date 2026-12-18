import { describe, expect, it } from 'vitest';
import { generateSetupCode, setupCodeMatches } from './setup-code.ts';

const CODE_FORMAT = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

describe('setup code', () => {
  it('turns five random bytes into eight characters in two groups', () => {
    expect(generateSetupCode(() => Buffer.alloc(5))).toBe('0000-0000');
    expect(generateSetupCode(() => Buffer.alloc(5, 0xff))).toBe('ZZZZ-ZZZZ');
    expect(generateSetupCode()).toMatch(CODE_FORMAT);
  });

  it('insists on exactly five random bytes', () => {
    expect(() => generateSetupCode(() => Buffer.alloc(4))).toThrow();
    expect(() => generateSetupCode(() => Buffer.alloc(6))).toThrow();
  });

  it('makes a new code each time', () => {
    const codes = new Set(Array.from({ length: 20 }, () => generateSetupCode()));
    expect(codes.size).toBeGreaterThan(1);
  });

  it('accepts the code as a person would type it', () => {
    expect(setupCodeMatches('abcd efgh', 'ABCD-EFGH')).toBe(true);
    expect(setupCodeMatches('ABCDEFGH', 'ABCD-EFGH')).toBe(true);
    expect(setupCodeMatches(' ABCD-EFGH ', 'ABCD-EFGH')).toBe(true);
    expect(setupCodeMatches('OOOO-IILL', '0000-1111')).toBe(true);
  });

  it('refuses anything else', () => {
    expect(setupCodeMatches('ABCD-EFGX', 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches('ABCD-EFGHJ', 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches('ABCD-EFG', 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches('', 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches(42, 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches(undefined, 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches(null, 'ABCD-EFGH')).toBe(false);
    expect(setupCodeMatches(['ABCD-EFGH'], 'ABCD-EFGH')).toBe(false);
  });
});
