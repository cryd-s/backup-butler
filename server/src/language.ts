// The language of the app (Etappe 14): one for the whole server, because messages are written without a browser.
import type { Lang } from './api-types.ts';

export type { Lang } from './api-types.ts';

export const LANGUAGE_SETTING = 'language';

interface SettingsReader {
  get(key: string): string | null;
}

export const isLang = (value: unknown): value is Lang => value === 'de' || value === 'en';

/** The stored language; German without one, as every installation before stage 14 is. */
export function languageOf(settings: SettingsReader): Lang {
  const stored = settings.get(LANGUAGE_SETTING);
  return isLang(stored) ? stored : 'de';
}

/**
 * What the page is told (/lang.js): the stored language; without one German once an account exists, and `auto` (the
 * browser decides) while none exists.
 */
export function pageLanguage(settings: SettingsReader, setupDone: boolean): Lang | 'auto' {
  const stored = settings.get(LANGUAGE_SETTING);
  if (isLang(stored)) return stored;
  return setupDone ? 'de' : 'auto';
}
