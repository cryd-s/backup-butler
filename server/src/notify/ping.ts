import type { PingFailureCode } from '../api-types.ts';
import { PING_ADDRESS_MAX, PING_CONNECT_MS, PING_TOTAL_MS } from '../limits.ts';
import { postOnce, serverAddressOf } from './post.ts';

// The sign of life (Etappe 21): one call of an address at a watching service of the kind of Healthchecks, after a
// backup run. The service warns when the call stays away, which this app cannot do itself once the server is off.
// The address as it stands says „ran", the address with /fail says „went wrong"; nothing else is sent, no name of a
// folder, a destination or the server. Whoever knows the address can send a false sign of life, so it is a secret
// (NotifySecrets 'ping-url'); only a PingFailureCode leaves this file (post.ts).

export type PingKind = 'ok' | 'fail';
export type PingResult = { ok: true } | { ok: false; code: PingFailureCode };

/** For tests only; the app itself gives none of these. */
export interface PingOptions { ca?: string; connectMs?: number; totalMs?: number }

/** The address of a check as it is stored, or null when it cannot be one: it needs a path, and /fail is put behind it. */
export function pingAddressOf(text: string): string | null {
  const address = serverAddressOf(text, PING_ADDRESS_MAX);
  if (address === null) return null;
  const path = new URL(address).pathname;
  return path === '/' || path.endsWith('/fail') ? null : address;
}

/** One call; never rejects. Of the answer only the status is read. */
export async function sendPing(address: string, kind: PingKind, options: PingOptions = {}): Promise<PingResult> {
  const base = pingAddressOf(address);
  if (base === null) return { ok: false, code: 'ping_error' };
  const answer = await postOnce(kind === 'fail' ? `${base}/fail` : base, {}, '', {
    connectMs: options.connectMs ?? PING_CONNECT_MS, totalMs: options.totalMs ?? PING_TOTAL_MS, ca: options.ca,
  });
  if ('failure' in answer) return { ok: false, code: `ping_${answer.failure}` };
  if (answer.status >= 200 && answer.status < 300) return { ok: true };
  // Healthchecks answers 404 to a check that does not exist (any more).
  return { ok: false, code: answer.status === 404 || answer.status === 410 ? 'ping_not_found' : 'ping_refused' };
}
