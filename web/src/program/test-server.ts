import type { ProgramState, StateResponse } from '@api';
import { vi } from 'vitest';

// A stand-in for the program's server in the page tests: fetch answers by method and path, and every request is kept.

export type Answer = Response | Promise<Response> | ((request: Sent) => Response | Promise<Response>);
export interface Sent { method: string; path: string; query: URLSearchParams; body: unknown }

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export const refusal = (code: string, status = 409, more: Record<string, unknown> = {}): Response => json({ error: { code, ...more } }, status);
/** An answer that never comes. */
export const never = (): Promise<Response> => new Promise(() => undefined);

export const SESSION: StateResponse = {
  setupDone: true, setupCodeNeeded: false, loggedIn: true, demo: false, username: null, version: '0.3.0',
  backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
};
export const NOTHING_OPEN: ProgramState = { version: '0.3.0', open: null, restoring: null, lastRun: null };

export function fakeServer() {
  const answers = new Map<string, Answer>();
  const sent: Sent[] = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input, 'http://127.0.0.1:4711');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const request: Sent = { method, path: url.pathname, query: url.searchParams, body };
    sent.push(request);
    const answer = answers.get(`${method} ${url.pathname}`);
    if (answer === undefined) return refusal('not_found', 404);
    const response = typeof answer === 'function' ? await answer(request) : await answer;
    // A Response can be read once: each request gets its own copy.
    return response.clone();
  });
  return {
    fetchMock,
    sent,
    /** `answer` for `<METHOD> <path>`. */
    on(route: string, answer: Answer): void {
      answers.set(route, answer);
    },
    /** The requests to `<METHOD> <path>`. */
    to(route: string): Sent[] {
      return sent.filter((one) => `${one.method} ${one.path}` === route);
    },
  };
}
