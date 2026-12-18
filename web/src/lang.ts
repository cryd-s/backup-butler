// The language of this visit (Etappe 14). The server names it in /lang.js, which the page loads before its own code:
// `de` or `en` once a language is stored or an account exists, `auto` while no account exists (and always for the page
// of the program for the PC). Without a word from the server (tests, the development server, a failed /lang.js) the
// page is German, as it was before stage 14.
import type { Lang } from '@api';

export type { Lang } from '@api';

/** Where this browser remembers a choice made before an account exists. Never a secret. */
export const LANG_KEY = 'ub.lang';

/** Each language in its own words: the same in both languages. */
export const LANG_NAMES: Record<Lang, string> = { de: 'Deutsch', en: 'English' };

const isLang = (value: unknown): value is Lang => value === 'de' || value === 'en';

function remembered(): Lang | null {
  try {
    const value = localStorage.getItem(LANG_KEY);
    return isLang(value) ? value : null;
  } catch {
    return null;
  }
}

/** True while the server leaves the choice to this browser: the two buttons are shown only then. */
export function langIsOpen(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.ubLang === 'auto';
}

export function currentLang(): Lang {
  // The click tests read the texts in Node, where there is no page.
  if (typeof document === 'undefined') return 'de';
  const named = document.documentElement.dataset.ubLang;
  if (isLang(named)) return named;
  const own = remembered();
  if (own !== null) return own;
  if (named !== 'auto') return 'de';
  return navigator.language.toLowerCase().startsWith('de') ? 'de' : 'en';
}

/** Remembers the choice in this browser and loads the page again: the texts are picked once, when the page loads. */
export function chooseLang(lang: Lang, reload: () => void = () => window.location.reload()): void {
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    // A browser without storage keeps its own language.
  }
  reload();
}
