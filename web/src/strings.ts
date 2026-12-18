// The texts of the page in the language of this visit (Etappe 14): German (strings.de.ts) or English (strings.en.ts),
// picked once when the page loads (lang.ts). Every importer reads `t` and the helpers from here, as before.
import type { ApiErrorCode } from '@api';
import type { ApiFailure, ClientErrorCode } from './api.ts';
import { currentLang } from './lang.ts';
import { de, dueDayDe, googleWayDe, sinceDayDe } from './strings.de.ts';
import type { GoogleWayStep, Texts } from './strings.de.ts';
import { dueDayEn, en, googleWayEn, sinceDayEn } from './strings.en.ts';

export type { GoogleMark, GooglePicture, GoogleWayStep, Texts } from './strings.de.ts';

const english = currentLang() === 'en';

// The page, the setup page and the page of the program are all marked `lang="de"` in their HTML: say what they speak.
if (typeof document !== 'undefined') document.documentElement.lang = english ? 'en' : 'de';

/** Every text a person can see, in the language of this visit. */
export const t: Texts = english ? en : de;

/** The four steps of the Google access for the guided page. */
export const googleWay: readonly GoogleWayStep[] = english ? googleWayEn : googleWayDe;

/** Since when, in whole calendar days (0 today, 1 yesterday). */
export const sinceDay: (days: number) => string = english ? sinceDayEn : sinceDayDe;

/** When something was due, in whole calendar days (0 today, 1 yesterday). */
export const dueDay: (days: number) => string = english ? dueDayEn : dueDayDe;

/** „Verbindung testen" and every refusal of a route of Google Drive: timed_out speaks of Google Drive, never of a disk. */
export function googleDriveErrorText(failure: ApiFailure): string {
  if (failure.code === 'timed_out') return t.googleDrive.notConnected;
  return errorText(failure.code, failure.retryAfterSeconds);
}

export function errorText(code: ClientErrorCode, retryAfterSeconds?: number): string {
  if (code === 'network') return t.errors.network;
  if (code === 'too_many_attempts' && retryAfterSeconds !== undefined) {
    return t.errors.tooManyAttempts(Math.max(1, retryAfterSeconds));
  }
  // A code from a newer server, and 'unknown', get the general text.
  return Object.hasOwn(t.errors.codes, code) ? t.errors.codes[code as ApiErrorCode] : t.errors.fallback;
}
