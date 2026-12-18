import { describe, expect, it } from 'vitest';
import { systemLang } from './lang.ts';

describe('systemLang', () => {
  it('takes the first of LC_ALL, LC_MESSAGES and LANG that is set', () => {
    expect(systemLang({ LC_ALL: 'de_DE.UTF-8', LC_MESSAGES: 'en_US.UTF-8', LANG: 'en_US.UTF-8' }, 'en-US')).toBe('de');
    expect(systemLang({ LC_ALL: 'en_GB.UTF-8', LC_MESSAGES: 'de_DE', LANG: 'de_DE' }, 'de-DE')).toBe('en');
    expect(systemLang({ LC_MESSAGES: 'de_AT.UTF-8', LANG: 'en_US' }, 'en-US')).toBe('de');
    expect(systemLang({ LANG: 'de_CH.UTF-8' }, 'en-US')).toBe('de');
  });

  it('skips a variable that is empty, C or POSIX', () => {
    for (const none of ['', '  ', 'C', 'POSIX', 'C.UTF-8', 'POSIX.UTF-8', 'c', 'posix']) {
      expect(systemLang({ LC_ALL: none, LANG: 'de_DE.UTF-8' }, 'en-US'), none).toBe('de');
      expect(systemLang({ LC_ALL: none, LC_MESSAGES: none, LANG: 'en_US.UTF-8' }, 'de-DE'), none).toBe('en');
    }
  });

  it('falls back to the locale of Intl when no variable names a language', () => {
    expect(systemLang({}, 'de-DE')).toBe('de');
    expect(systemLang({}, 'en-US')).toBe('en');
    expect(systemLang({ LANG: 'C', LC_ALL: undefined }, 'de-AT')).toBe('de');
    expect(systemLang({ LANG: 'POSIX' }, 'fr-FR')).toBe('en');
  });

  it('is German for any case of de and English for everything else', () => {
    expect(systemLang({ LANG: 'DE_de' }, 'en')).toBe('de');
    expect(systemLang({ LANG: 'De' }, 'en')).toBe('de');
    expect(systemLang({}, 'DE')).toBe('de');
    expect(systemLang({ LANG: 'fr_FR.UTF-8' }, 'de-DE')).toBe('en');
    expect(systemLang({ LANG: 'dutch' }, 'de-DE')).toBe('en');
    expect(systemLang({}, '')).toBe('en');
  });
});
