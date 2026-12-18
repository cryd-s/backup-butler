import { describe, expect, it } from 'vitest';
import { RCLONE_OWN_VARIABLES, rcloneEnv } from './env.ts';

describe('rcloneEnv', () => {
  it("drops every inherited RCLONE_ variable and adds only the app's own", () => {
    const base = { RCLONE_VERSION: '1.76.0', RCLONE_CONFIG_X_TYPE: 'local', RCLONE_BIN: '/x', PATH: '/p' };
    expect(rcloneEnv(base, { RCLONE_CONFIG: '/c', RCLONE_CACHE_DIR: '/d' })).toEqual({ PATH: '/p', RCLONE_CONFIG: '/c', RCLONE_CACHE_DIR: '/d' });
  });

  it('drops an inherited RCLONE_CONFIG too, when the app sets none', () => {
    expect(rcloneEnv({ RCLONE_CONFIG: '/fremd', RCLONE_CACHE_DIR: '/fremd', TZ: 'Europe/Berlin' }, {})).toEqual({ TZ: 'Europe/Berlin' });
  });

  it('leaves the given environment as it was', () => {
    const base = { RCLONE_VERSION: '1.76.0', PATH: '/p' };
    rcloneEnv(base, { RCLONE_CONFIG: '/c' });
    expect(base).toEqual({ RCLONE_VERSION: '1.76.0', PATH: '/p' });
  });

  it('names its own variables', () => {
    expect(RCLONE_OWN_VARIABLES).toEqual(['RCLONE_CONFIG', 'RCLONE_CACHE_DIR', 'RCLONE_CA_CERT', 'HTTPS_PROXY']);
  });

  it('passes the network of a test and nothing of the container', () => {
    // A proxy the container was given never reaches rclone: only a test hands one in (Spec G20).
    for (const key of ['HTTPS_PROXY', 'https_proxy']) {
      expect(rcloneEnv({ [key]: 'x', PATH: '/p' }, { RCLONE_CONFIG: '/c' })).toEqual({ PATH: '/p', RCLONE_CONFIG: '/c' });
    }
    expect(rcloneEnv({ HTTPS_PROXY: 'x', RCLONE_CA_CERT: '/fremd', PATH: '/p' }, { HTTPS_PROXY: 'http://127.0.0.1:1', RCLONE_CA_CERT: '/k/ca.pem' }))
      .toEqual({ PATH: '/p', RCLONE_CA_CERT: '/k/ca.pem', HTTPS_PROXY: 'http://127.0.0.1:1' });
  });

  it.each(['RCLONE_VERSION', 'RCLONE_CONFIG_ZIEL_TYPE', 'PATH', 'rclone_config'])('refuses any other own variable: %s', (key) => {
    expect(() => rcloneEnv({ PATH: '/p' }, { [key]: 'x' } as Record<string, string>)).toThrow(TypeError);
  });
});
