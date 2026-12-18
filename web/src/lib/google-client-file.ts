/** The biggest file from Google the page reads: such a file is a few hundred bytes, anything bigger is something else. */
export const GOOGLE_FILE_MAX_BYTES = 100 * 1024;

export type GoogleClientFile =
  | { clientId: string; clientSecret: string }
  | { error: 'not_json' | 'not_google' | 'no_secret' };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An object that carries `client_id` as a string. */
const hasClientId = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && typeof value['client_id'] === 'string';

/** An object that carries a `private_key` or says it is a service account. */
const isServiceAccountKey = (value: unknown): boolean =>
  isObject(value) && ('private_key' in value || value['type'] === 'service_account');

/**
 * Reads the file Google hands out for a client („Download JSON"): client_id and client_secret, at the top or under one
 * key of the top level (Google writes `installed` or `web`). Exactly one object may carry a client_id; no other key is
 * read or kept.
 */
export function readGoogleClientFile(text: string): GoogleClientFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'not_json' };
  }
  if (!isObject(parsed)) return { error: 'not_google' };
  // The key file of a service account is no client of a person: it never gets the sentence for a missing secret.
  if ([parsed, ...Object.values(parsed)].some(isServiceAccountKey)) return { error: 'not_google' };
  const found = [parsed, ...Object.values(parsed)].filter(hasClientId);
  const only = found[0];
  if (found.length !== 1 || only === undefined) return { error: 'not_google' };
  const clientId = String(only['client_id']).trim();
  const secret = only['client_secret'];
  if (clientId === '') return { error: 'not_google' };
  if (typeof secret !== 'string' || secret.trim() === '') return { error: 'no_secret' };
  return { clientId, clientSecret: secret.trim() };
}
