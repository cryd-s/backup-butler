import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HA_KEY_USED_STEP_MS } from '../limits.ts';
import { HA_KEY_CREATED_SETTING, HA_KEY_HASH_SETTING, HA_KEY_LAST_USED_SETTING, HaKey } from './key.ts';

class MemorySettings {
  readonly map = new Map<string, string>();
  writes: string[] = [];
  get(key: string): string | null { return this.map.get(key) ?? null; }
  set(key: string, value: string): void { this.writes.push(key); this.map.set(key, value); }
  delete(key: string): void { this.map.delete(key); }
}

function setup() {
  const settings = new MemorySettings();
  let now = new Date('2026-12-19T10:00:00.000Z');
  const key = new HaKey(settings, () => now);
  return { settings, key, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

describe('HaKey', () => {
  it('makes 43 characters of base64url and stores only the hash', () => {
    const { settings, key } = setup();
    const made = key.create();
    expect(made).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(settings.get(HA_KEY_HASH_SETTING)).toBe(createHash('sha256').update(made).digest('hex'));
    expect([...settings.map.values()].join('\n')).not.toContain(made);
    expect(settings.get(HA_KEY_CREATED_SETTING)).toBe('2026-12-19T10:00:00.000Z');
  });

  it('accepts the key, and an old key dies when a new one is made', () => {
    const { key } = setup();
    const first = key.create();
    expect(key.verify(first)).toBe(true);
    const second = key.create();
    expect(key.verify(first)).toBe(false);
    expect(key.verify(second)).toBe(true);
  });

  it('refuses a wrong key, a malformed one and every key when none is set', () => {
    const { key } = setup();
    expect(key.verify('A'.repeat(43))).toBe(false);
    const made = key.create();
    expect(key.verify('A'.repeat(43))).toBe(false);
    expect(key.verify(made.slice(1))).toBe(false);
    expect(key.verify(made + 'A')).toBe(false);
    expect(key.verify(made.slice(0, 42) + '+')).toBe(false);
    expect(key.verify('')).toBe(false);
  });

  it('notes the use at most once per quarter of an hour', () => {
    const { settings, key, advance } = setup();
    const made = key.create();
    expect(key.view().lastUsedAt).toBeNull();
    key.verify(made);
    expect(key.view().lastUsedAt).toBe('2026-12-19T10:00:00.000Z');
    settings.writes = [];
    advance(60_000);
    key.verify(made);
    advance(HA_KEY_USED_STEP_MS - 120_000);
    key.verify(made);
    expect(settings.writes).toEqual([]);
    advance(120_000);
    key.verify(made);
    expect(settings.writes).toEqual([HA_KEY_LAST_USED_SETTING]);
    expect(key.view().lastUsedAt).toBe('2026-12-19T10:16:00.000Z');
  });

  it('is gone after remove, and the view says so', () => {
    const { settings, key } = setup();
    const made = key.create();
    expect(key.view()).toEqual({ exists: true, createdAt: '2026-12-19T10:00:00.000Z', lastUsedAt: null });
    key.remove();
    expect(key.verify(made)).toBe(false);
    expect(key.view()).toEqual({ exists: false, createdAt: null, lastUsedAt: null });
    expect(settings.map.size).toBe(0);
  });
});
