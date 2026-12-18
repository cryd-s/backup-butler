import { describe, expect, it } from 'vitest';
import { parseConfig } from '../rclone/config.ts';
import type { Target } from '../store/targets.ts';
import { changedTokens, chunkerSource, combinable, mergedConfig, sourceConfig, withToken } from './two-targets.ts';

function target(id: string, kind: Target['kind'], createdAt: string): Target {
  return {
    id, name: id, kind, location: kind === 'local' ? `/mnt/user/${id}` : `${kind}:${id}`, repoId: id.padEnd(64, '0'), createdAt,
    usedBytes: null, lastPrunedAt: null, expectedStates: null, settings: {}, chunkerFrom: null, uploadLimitMbit: null,
    schedule: null, nextDueAt: null, lastScheduledAt: null, retention: { daily: 7, weekly: 4, monthly: 12 }, signin: null, checkedAt: null, missedAt: null,
    freeBytes: null, totalBytes: null, lastCheckAt: null, unreachableSince: null, unreachableChecks: 0, reachProblem: null,
    appSettingsSavedAt: null, appSettingsFailures: 0, appSettingsFailedSince: null, emergencyKeyPending: false, takenOverAt: null,
    takenOverBy: null, takenFrom: null, takenFromAt: null, takeBackPending: false, otherWriterAt: null, otherWriterAck: null,
    pruneFailures: 0, pruneFailedSince: null,
  };
}

const SOURCE = `[ziel]
type = sftp
host = u111111.your-storagebox.de
user = u111111
port = 23
pass = verschleiert-1
known_hosts_file = /config/secrets/targets/a/known_hosts
shell_type = unix
`;

const TARGET = `[ziel]
type = sftp
host = u222222.your-storagebox.de
user = u222222-sub1
port = 23
key_file = /config/secrets/targets/b/ssh-key
known_hosts_file = /config/secrets/targets/b/known_hosts
token = {"access_token":"alt"}
`;

describe('chunkerSource', () => {
  it('chooses the oldest reachable target without rclone, else the oldest reachable', async () => {
    const local = target('lokal', 'local', '2026-11-03T00:00:00.000Z');
    const box1 = target('box1', 'storagebox', '2026-11-02T00:00:00.000Z');
    const box2 = target('box2', 'storagebox', '2026-11-01T00:00:00.000Z');
    const asked: string[] = [];
    function reachable(up: Set<string>): (t: Target) => Promise<boolean> {
      return async (t) => {
        asked.push(t.id);
        return up.has(t.id);
      };
    }
    expect(await chunkerSource([local, box1, box2], reachable(new Set(['box1', 'box2'])))).toBe(box2);
    expect(asked).toEqual(['lokal', 'box2']);

    asked.length = 0;
    expect(await chunkerSource([box1, box2, local], reachable(new Set(['lokal', 'box1', 'box2'])))).toBe(local);
    expect(asked).toEqual(['lokal']);
  });

  it('takes the id when two were made at the same time, and null without a reachable target', async () => {
    const at = '2026-11-01T00:00:00.000Z';
    const b = target('b', 'sftp', at);
    const a = target('a', 'sftp', at);
    expect(await chunkerSource([b, a], async () => true)).toBe(a);
    expect(await chunkerSource([b, a], async () => false)).toBeNull();
    expect(await chunkerSource([], async () => true)).toBeNull();
  });

  it('takes a target whose check throws as not reachable', async () => {
    const a = target('a', 'local', '2026-11-01T00:00:00.000Z');
    const b = target('b', 'sftp', '2026-11-02T00:00:00.000Z');
    expect(await chunkerSource([a, b], async (t) => {
      if (t.id === 'a') throw new Error('kaputt');
      return true;
    })).toBe(b);
  });
});

describe('mergedConfig', () => {
  it('merges the two sections under quelle and ziel', () => {
    const merged = parseConfig(mergedConfig(SOURCE, TARGET));
    expect(Object.keys(merged)).toEqual(['quelle', 'ziel']);
    expect(merged.quelle).toEqual(parseConfig(SOURCE).ziel);
    expect(merged.ziel).toEqual(parseConfig(TARGET).ziel);
  });

  it('refuses a file without its section', () => {
    expect(() => mergedConfig('[anders]\ntype = sftp\n', TARGET)).toThrow(TypeError);
  });
});

describe('changedTokens', () => {
  it('finds a token that rclone renewed', () => {
    const merged = mergedConfig(SOURCE, TARGET).replace('token = {"access_token":"alt"}', 'token = {"access_token":"neu"}');
    expect(changedTokens(merged, { source: SOURCE, target: TARGET })).toEqual({ target: '{"access_token":"neu"}' });
    expect(changedTokens(mergedConfig(SOURCE, TARGET), { source: SOURCE, target: TARGET })).toEqual({});
  });

  it('finds a token that rclone added', () => {
    const merged = mergedConfig(SOURCE, TARGET).replace('[ziel]', '[ziel]\nx = 1').replace(/\[quelle\]\n/, '[quelle]\ntoken = {"a":1}\n');
    expect(changedTokens(merged, { source: SOURCE, target: TARGET })).toEqual({ source: '{"a":1}' });
  });

  it('writes a token into the section of a file, and adds it where there was none', () => {
    const renewed = withToken(TARGET, '{"access_token":"neu"}');
    expect(parseConfig(renewed).ziel!.token).toBe('{"access_token":"neu"}');
    expect(renewed.match(/^token = /gm)).toHaveLength(1);
    const added = withToken(SOURCE, '{"a":1}');
    expect(parseConfig(added).ziel).toEqual({ ...parseConfig(SOURCE).ziel, token: '{"a":1}' });
    expect(() => withToken(SOURCE, 'a\nb')).toThrow(TypeError);
  });
});

describe('combinable', () => {
  it('combinable is true for every pair of kinds today', () => {
    const kinds: Target['kind'][] = ['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3'];
    for (const source of kinds) {
      for (const dest of kinds) expect(combinable({ kind: source }, { kind: dest }), `${source} → ${dest}`).toBe(true);
    }
  });

  it('combinable is true for two S3 targets', () => {
    // SD3: the service reads the source over rclone's s3 then, the destination as always over AWS_*.
    expect(combinable({ kind: 's3' }, { kind: 's3' })).toBe(true);
  });
});

describe('sourceConfig', () => {
  /** The ten lines of Design 3, with made-up values. */
  const SECTION = {
    type: 's3',
    provider: 'Other',
    env_auth: 'false',
    access_key_id: 'UBTESTKENNUNG0000001',
    secret_access_key: 'ub-test-s3-geheim-0123456789abcdefghijklmnop',
    endpoint: 'https://s3.example.test',
    region: 'us-east-1',
    force_path_style: 'true',
    no_check_bucket: 'true',
  };

  it('sourceConfig renders the section line for line', () => {
    expect(sourceConfig(SECTION)).toBe([
      '[quelle]',
      'type = s3',
      'provider = Other',
      'env_auth = false',
      'access_key_id = UBTESTKENNUNG0000001',
      'secret_access_key = ub-test-s3-geheim-0123456789abcdefghijklmnop',
      'endpoint = https://s3.example.test',
      'region = us-east-1',
      'force_path_style = true',
      'no_check_bucket = true',
      '',
    ].join('\n'));
    // rclone reads it back as it was given, in the section the call names.
    expect(parseConfig(sourceConfig(SECTION))).toEqual({ quelle: SECTION });
    // The order of the record is the order of the lines.
    expect(sourceConfig({ b: '2', a: '1' })).toBe('[quelle]\nb = 2\na = 1\n');
  });

  it('sourceConfig refuses a line break, an empty value, a bad key and an empty record without naming a value', () => {
    const secret = SECTION.secret_access_key;
    const bad: Record<string, string>[] = [
      {},
      { ...SECTION, secret_access_key: `${secret}\n[ziel]` },
      { ...SECTION, secret_access_key: `${secret}\r` },
      { ...SECTION, secret_access_key: `${secret}\u0000` },
      { ...SECTION, secret_access_key: '' },
      { ...SECTION, [`${secret}`]: 'x' },
      { ...SECTION, 'Access-Key': secret },
      { ...SECTION, 'type ': 's3' },
      { ...SECTION, '': secret },
      { ...SECTION, 'a\nb': secret },
    ];
    for (const section of bad) {
      let error: unknown;
      try {
        sourceConfig(section);
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(Object.keys(section))).toBeInstanceOf(TypeError);
      const message = (error as Error).message;
      expect(message).not.toContain(secret);
      expect(message).not.toContain('UBTEST');
    }
  });
});
