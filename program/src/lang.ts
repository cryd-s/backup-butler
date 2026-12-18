// The language of the program's own lines: the language of the system (R3), no switch. The caller passes what it read
// (`process.env` and Intl's locale), so a test never depends on the machine it runs on.

export type Lang = 'de' | 'en';

/** The variables that name the language of a Unix shell, in the order they win. Windows sets none of them. */
const VARIABLES = ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const;

/** A value that names no language: empty, `C` or `POSIX`, with or without an encoding (`C.UTF-8`). */
function namesNothing(value: string): boolean {
  return /^(C|POSIX)(\.[^.]*)?$/i.test(value.trim());
}

/**
 * The first of LC_ALL, LC_MESSAGES and LANG that is set and names a language, else `intlLocale`; German when it starts
 * with `de` (any case), else English.
 */
export function systemLang(env: Readonly<Record<string, string | undefined>>, intlLocale: string): Lang {
  let chosen = intlLocale;
  for (const name of VARIABLES) {
    const value = env[name];
    if (value === undefined || value.trim() === '' || namesNothing(value)) continue;
    chosen = value;
    break;
  }
  return /^de/i.test(chosen.trim()) ? 'de' : 'en';
}
