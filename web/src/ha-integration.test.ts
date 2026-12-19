import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  connectionCode,
  HA_CONFIG_FLOW_URL,
  HA_DOMAIN,
  HA_REPOSITORY_OWNER,
  HA_REPOSITORY_NAME,
  HA_MARKETPLACE_URL,
  HA_REPOSITORY_URL,
  HA_ZIP_PATH,
  installCommand,
} from './ha-integration.ts';

const KEY = 'AbC_-0123456789AbC_-0123456789AbC_-0123456';

describe('ha-integration', () => {
  it('names the integration and its two links at Home Assistant', () => {
    expect(HA_DOMAIN).toBe('backup_butler');
    expect(HA_MARKETPLACE_URL).toBe(
      `https://my.home-assistant.io/redirect/marketplace_repository/?owner=${HA_REPOSITORY_OWNER}&repository=${HA_REPOSITORY_NAME}&category=integration`,
    );
    expect(HA_REPOSITORY_URL).toBe(`https://github.com/${HA_REPOSITORY_OWNER}/${HA_REPOSITORY_NAME}`);
    expect(HA_CONFIG_FLOW_URL).toBe('https://my.home-assistant.io/redirect/config_flow_start/?domain=backup_butler');
    expect(HA_ZIP_PATH).toBe('/api/ha/integration.zip');
  });

  it('writes the connection code as bb1. and the base64url of the JSON with address and key, without padding', () => {
    expect(connectionCode('http://192.168.1.10:8484', KEY)).toBe(
      'bb1.eyJ1IjoiaHR0cDovLzE5Mi4xNjguMS4xMDo4NDg0IiwiayI6IkFiQ18tMDEyMzQ1Njc4OUFiQ18tMDEyMzQ1Njc4OUFiQ18tMDEyMzQ1NiJ9',
    );
  });

  it('reads back as the same address and key, whatever the length of the address (padding, + and /)', () => {
    for (const origin of ['http://a:1', 'http://tower:8484', 'https://tower.example:8484', 'http://10.0.0.1:8484?']) {
      const code = connectionCode(origin, KEY);
      expect(code).toMatch(/^bb1\.[A-Za-z0-9_-]+$/);
      const json = Buffer.from(code.slice(4), 'base64url').toString('utf8');
      expect(JSON.parse(json)).toEqual({ u: origin, k: KEY });
    }
  });

  it('keeps non-ASCII characters as UTF-8', () => {
    const json = Buffer.from(connectionCode('http://tower:8484/ü', KEY).slice(4), 'base64url').toString('utf8');
    expect(JSON.parse(json).u).toBe('http://tower:8484/ü');
  });

  it('builds the install command from the address of the app', () => {
    expect(installCommand('http://192.168.1.10:8484')).toBe(
      'mkdir -p /config/custom_components && curl -fsSL "http://192.168.1.10:8484/api/ha/integration.tar.gz" | tar -xz -C /config/custom_components',
    );
  });
});

// The repository of the integration is named in files that cannot import each other (Python's manifest, the card's plain
// module, the README the Marketplace shows). Whoever renames it has to change all of them; this test says which.
describe('the one address of the repository for Home Assistant', () => {
  // Vitest runs with the folder of the web package as the working directory.
  const read = (file: string) => readFileSync(resolve(process.cwd(), '../homeassistant', file), 'utf8');

  it('is the documentation of the manifest, and the manifest has the domain the app links to', () => {
    const manifest = JSON.parse(read('custom_components/backup_butler/manifest.json')) as Record<string, unknown>;
    expect(manifest.documentation).toBe(HA_REPOSITORY_URL);
    expect(manifest.domain).toBe(HA_DOMAIN);
  });

  it('is where the card sends for help', () => {
    expect(read('custom_components/backup_butler/frontend/backup-butler-card.js')).toContain(
      `documentationURL: '${HA_REPOSITORY_URL}'`,
    );
  });

  it('is the address the README gives, in both languages, with the same link into the Marketplace as the app', () => {
    const readme = read('README.md');
    expect(readme.split(`\`${HA_REPOSITORY_URL}\``)).toHaveLength(3);
    expect(readme.split(`(${HA_MARKETPLACE_URL})`)).toHaveLength(3);
    // No other repository of that kind is named anywhere in it.
    const named = readme.match(/[\w-]+\/backup-butler-homeassistant/g) ?? [];
    expect(new Set(named)).toEqual(new Set([`${HA_REPOSITORY_OWNER}/${HA_REPOSITORY_NAME}`]));
  });
});
