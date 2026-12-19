import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { HaKeyView } from '../api-types.ts';
import { HA_KEY_USED_STEP_MS } from '../limits.ts';
import type { SettingsStore } from '../store/settings.ts';

// The key Home Assistant asks with (Etappe 20). Only its hash is stored: the key is shown once, when it is made.

export const HA_KEY_HASH_SETTING = 'ha_key_hash';
export const HA_KEY_CREATED_SETTING = 'ha_key_created_at';
export const HA_KEY_LAST_USED_SETTING = 'ha_key_last_used_at';

// 32 random bytes as base64url, as a session token is.
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const hashOf = (key: string): string => createHash('sha256').update(key).digest('hex');

export class HaKey {
  private readonly settings: Pick<SettingsStore, 'get' | 'set' | 'delete'>;
  private readonly clock: () => Date;

  constructor(settings: Pick<SettingsStore, 'get' | 'set' | 'delete'>, clock: () => Date = () => new Date()) {
    this.settings = settings;
    this.clock = clock;
  }

  /** Makes a new key (the old one stops working at once) and returns it; this is the only time it is seen. */
  create(): string {
    const key = randomBytes(32).toString('base64url');
    this.settings.set(HA_KEY_HASH_SETTING, hashOf(key));
    this.settings.set(HA_KEY_CREATED_SETTING, this.clock().toISOString());
    this.settings.delete(HA_KEY_LAST_USED_SETTING);
    return key;
  }

  /** Whether the presented key is the current one. Notes the use, at most once per HA_KEY_USED_STEP_MS. */
  verify(presented: string): boolean {
    // Anything of another shape is refused before it is hashed.
    if (!KEY_PATTERN.test(presented)) return false;
    const stored = this.settings.get(HA_KEY_HASH_SETTING);
    if (stored === null || stored === '') return false;
    const a = Buffer.from(hashOf(presented), 'hex');
    const b = Buffer.from(stored, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    this.noteUse();
    return true;
  }

  remove(): void {
    this.settings.delete(HA_KEY_HASH_SETTING);
    this.settings.delete(HA_KEY_CREATED_SETTING);
    this.settings.delete(HA_KEY_LAST_USED_SETTING);
  }

  /** What the settings show, without the version of the integration (the route adds it). */
  view(): Omit<HaKeyView, 'integrationVersion'> {
    const exists = (this.settings.get(HA_KEY_HASH_SETTING) ?? '') !== '';
    return {
      exists,
      createdAt: exists ? this.settings.get(HA_KEY_CREATED_SETTING) : null,
      lastUsedAt: exists ? this.settings.get(HA_KEY_LAST_USED_SETTING) : null,
    };
  }

  private noteUse(): void {
    const now = this.clock();
    const last = this.settings.get(HA_KEY_LAST_USED_SETTING);
    const lastMs = last === null ? Number.NaN : Date.parse(last);
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < HA_KEY_USED_STEP_MS) return;
    this.settings.set(HA_KEY_LAST_USED_SETTING, now.toISOString());
  }
}
