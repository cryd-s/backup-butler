import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANG_KEY, LANG_NAMES, chooseLang, currentLang, langIsOpen } from './lang.ts';

const root = document.documentElement;

function browserLanguage(language: string): void {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(language);
}

beforeEach(() => {
  localStorage.clear();
  delete root.dataset.ubLang;
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete root.dataset.ubLang;
});

describe('currentLang', () => {
  it('takes the language the server names, whatever the browser speaks or remembers', () => {
    browserLanguage('en-US');
    localStorage.setItem(LANG_KEY, 'en');
    root.dataset.ubLang = 'de';
    expect(currentLang()).toBe('de');

    browserLanguage('de-DE');
    localStorage.setItem(LANG_KEY, 'de');
    root.dataset.ubLang = 'en';
    expect(currentLang()).toBe('en');
  });

  it('is German without a word from the server, even in an English browser (tests, a failed /lang.js)', () => {
    browserLanguage('en-US');
    expect(currentLang()).toBe('de');
  });

  it('without a word from the server takes what this browser remembers (the development server)', () => {
    localStorage.setItem(LANG_KEY, 'en');
    expect(currentLang()).toBe('en');
  });

  it('on „auto“ follows the browser: German for every German locale, English for everything else', () => {
    root.dataset.ubLang = 'auto';
    for (const [language, expected] of [['de', 'de'], ['de-AT', 'de'], ['DE-ch', 'de'], ['en-GB', 'en'], ['fr-FR', 'en'], ['', 'en']] as const) {
      browserLanguage(language);
      expect(currentLang(), language).toBe(expected);
    }
  });

  it('on „auto“ a choice of this browser wins over its locale', () => {
    root.dataset.ubLang = 'auto';
    browserLanguage('de-DE');
    localStorage.setItem(LANG_KEY, 'en');
    expect(currentLang()).toBe('en');
  });

  it('ignores a remembered or named value that is no language', () => {
    root.dataset.ubLang = 'auto';
    browserLanguage('de-DE');
    localStorage.setItem(LANG_KEY, 'fr');
    expect(currentLang()).toBe('de');

    root.dataset.ubLang = 'xx';
    localStorage.setItem(LANG_KEY, 'nonsense');
    expect(currentLang()).toBe('de');
  });
});

describe('langIsOpen', () => {
  it('is true only while the server leaves the choice to the browser', () => {
    expect(langIsOpen()).toBe(false);
    root.dataset.ubLang = 'de';
    expect(langIsOpen()).toBe(false);
    root.dataset.ubLang = 'auto';
    expect(langIsOpen()).toBe(true);
  });
});

describe('chooseLang', () => {
  it('remembers the choice in this browser and loads the page again', () => {
    const reload = vi.fn();
    chooseLang('en', reload);
    expect(localStorage.getItem(LANG_KEY)).toBe('en');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('LANG_NAMES', () => {
  it('names each language in its own words', () => {
    expect(LANG_NAMES).toEqual({ de: 'Deutsch', en: 'English' });
  });
});

describe('without a page (the click tests read the texts in Node)', () => {
  it('is German and never open', () => {
    vi.stubGlobal('document', undefined);
    try {
      expect(currentLang()).toBe('de');
      expect(langIsOpen()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
