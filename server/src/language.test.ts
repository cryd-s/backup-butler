import { describe, expect, it } from 'vitest';
import { LANGUAGE_SETTING, isLang, languageOf, pageLanguage } from './language.ts';

const settingsWith = (value: string | null) => ({
  get: (key: string): string | null => (key === LANGUAGE_SETTING ? value : null),
});

describe('languageOf', () => {
  it('is the stored language', () => {
    expect(languageOf(settingsWith('en'))).toBe('en');
    expect(languageOf(settingsWith('de'))).toBe('de');
  });

  it('is German without a stored language: every installation before stage 14', () => {
    expect(languageOf(settingsWith(null))).toBe('de');
  });

  it('is German for a stored value that is no language', () => {
    expect(languageOf(settingsWith('fr'))).toBe('de');
    expect(languageOf(settingsWith(''))).toBe('de');
  });
});

describe('pageLanguage', () => {
  it('is the stored language, with or without an account', () => {
    expect(pageLanguage(settingsWith('en'), true)).toBe('en');
    expect(pageLanguage(settingsWith('en'), false)).toBe('en');
    expect(pageLanguage(settingsWith('de'), false)).toBe('de');
  });

  it('is German for an installation that has an account and no stored language', () => {
    expect(pageLanguage(settingsWith(null), true)).toBe('de');
  });

  it('leaves the choice to the browser while no account exists', () => {
    expect(pageLanguage(settingsWith(null), false)).toBe('auto');
    expect(pageLanguage(settingsWith('nonsense'), false)).toBe('auto');
  });
});

describe('isLang', () => {
  it('knows exactly the two languages', () => {
    expect(isLang('de')).toBe(true);
    expect(isLang('en')).toBe(true);
    for (const other of ['DE', 'fr', '', null, undefined, 1, {}]) expect(isLang(other)).toBe(false);
  });
});
