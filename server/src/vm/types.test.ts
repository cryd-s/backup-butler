import { describe, expect, it } from 'vitest';
import { UUID_PATTERN, VirshError } from './types.ts';

describe('UUID_PATTERN', () => {
  it('UUID_PATTERN accepts lower case uuids only', () => {
    expect(UUID_PATTERN.test('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f')).toBe(true);
    expect(UUID_PATTERN.test('3F2A9C1E-5B7D-4E8A-9C0D-1A2B3C4D5E6F')).toBe(false);
    expect(UUID_PATTERN.test('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6')).toBe(false);
    expect(UUID_PATTERN.test('3f2a9c1e5b7d4e8a9c0d1a2b3c4d5e6f')).toBe(false);
    expect(UUID_PATTERN.test('Windows 11')).toBe(false);
    expect(UUID_PATTERN.test('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f\n')).toBe(false);
    expect(UUID_PATTERN.test(' 3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f')).toBe(false);
  });
});

describe('VirshError', () => {
  it('VirshError message names op and kind, never detail', () => {
    const error = new VirshError('start', 'failed', 'error: passwd=ub-test-geheim-1');
    expect(error.message).toBe('virsh start: failed');
    expect(error.message).not.toContain('ub-test-geheim-1');
    expect(error.op).toBe('start');
    expect(error.kind).toBe('failed');
    expect(error.detail).toBe('error: passwd=ub-test-geheim-1');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('VirshError');
  });

  it('has no detail unless one is given', () => {
    expect(new VirshError('list', 'timeout').detail).toBeNull();
    expect(new VirshError('list', 'timeout', null).detail).toBeNull();
  });
});
