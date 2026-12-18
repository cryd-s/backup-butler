// The address the owner pastes after the sign-in at Microsoft: the browser's error page at rclone's port, which carries
// the one-time code. A pure function; nothing of the address leaves it but the code and the state it returns, and the
// caller hands only those two on, rebuilt (Spec E2, E5). The code is as good as the access for a few minutes: it never
// stands in a log line, an answer or an error.

export type ReturnAddress =
  | { kind: 'code'; code: string; state: string }
  | { kind: 'cancelled'; state: string | null };

const MAX_ADDRESS = 8192;
const MAX_CODE = 4096;
const STATE = /^[A-Za-z0-9_-]{1,100}$/;
/** A scheme the address begins with ("http://", "ftp://"); without one, http:// is put first. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const PORT = '53682';

/** The one value of `name`; null when it is missing or given more than once. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0]! : null;
}

/**
 * Spec E5. Trimmed; without a scheme `http://` is put first. Scheme http or https (F14: it is never passed on), host
 * localhost or 127.0.0.1, port 53682, path /,
 * at most 8 192 characters. `error=` present: cancelled. Else `code` and `state` both present and non-empty, `state`
 * matching /^[A-Za-z0-9_-]{1,100}$/, `code` at most 4 096 characters: code. Anything else: null.
 */
export function parseReturnAddress(text: unknown): ReturnAddress | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const address = SCHEME.test(trimmed) ? trimmed : `http://${trimmed}`;
  if (trimmed === '' || address.length > MAX_ADDRESS) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    // The message of a failed parse quotes the input: nothing of it goes on.
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return null;
  if (url.port !== PORT || url.pathname !== '/' || url.username !== '' || url.password !== '') return null;
  const params = url.searchParams;
  if (params.has('error')) {
    const state = single(params, 'state');
    return { kind: 'cancelled', state: state !== null && STATE.test(state) ? state : null };
  }
  const code = single(params, 'code');
  const state = single(params, 'state');
  if (code === null || state === null || code === '' || code.length > MAX_CODE || !STATE.test(state)) return null;
  return { kind: 'code', code, state };
}
