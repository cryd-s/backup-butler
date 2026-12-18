import type {
  BrowseResponse,
  GoogleSignInStartResponse,
  ProgramOpenRequest,
  ProgramOpenResponse,
  ProgramSignInState,
  ProgramState,
  SignInStartResponse,
  StateRootsResponse,
} from '@api';
import { request } from '../api.ts';

// The calls only the program for the PC answers, under /api/program/…, through the one request of the page (with its
// request header and its errors). Reading and restoring go through restore/api.ts, at the app's paths.

export function getProgramState(): Promise<ProgramState> {
  return request('GET', '/api/program/state');
}

/**
 * The secrets travel only in this one request; nothing of them is kept. `signal`: „Abbrechen" while it runs; the program
 * stops the opening once the request is gone.
 */
export function openTarget(body: ProgramOpenRequest, signal?: AbortSignal): Promise<ProgramOpenResponse> {
  return request('POST', '/api/program/open', body, signal === undefined ? undefined : { signal });
}

export async function quitProgram(): Promise<void> {
  await request('POST', '/api/program/quit', {});
}

/** Without `path`: „Dieser PC" (the user's folder and the drives); with it, the subfolders of that folder. */
export function browsePc(path?: string): Promise<BrowseResponse> {
  return request('GET', path === undefined ? '/api/program/browse' : `/api/program/browse?path=${encodeURIComponent(path)}`);
}

/**
 * The top level of the state of a container or a VM, read by the program from the state alone (Etappe 8). The app's
 * getStateRoots asks its own service at another path.
 */
export function getProgramStateRoots(itemId: string, targetId: string, stateId: string): Promise<StateRootsResponse> {
  const enc = encodeURIComponent;
  return request('GET', `/api/restore/targets/${enc(targetId)}/folders/${enc(itemId)}/states/${enc(stateId)}/roots`);
}

/** How often the page asks the program whether the sign-in at Microsoft is done: a beat of the page, no limit of the server. */
export const SIGN_IN_POLL_MS = 2000;

export function programStartSignIn(): Promise<SignInStartResponse> {
  return request('POST', '/api/program/onedrive/signin', {});
}

export function programSignInState(id: string): Promise<ProgramSignInState> {
  return request('GET', `/api/program/onedrive/signin/${encodeURIComponent(id)}`);
}

/** Gives up a sign-in; a failure is swallowed (the program ends it with itself). */
export async function programDropSignIn(id: string): Promise<void> {
  try {
    await request('DELETE', `/api/program/onedrive/signin/${encodeURIComponent(id)}`);
  } catch {
    // Nothing the owner could do about it.
  }
}

/** The client travels only in this one request; the program keeps it for this sign-in and nothing else. */
export function programStartGoogleSignIn(clientId: string, clientSecret: string): Promise<GoogleSignInStartResponse> {
  return request('POST', '/api/program/gdrive/signin', { clientId, clientSecret });
}

export function programGoogleSignInState(id: string): Promise<ProgramSignInState> {
  return request('GET', `/api/program/gdrive/signin/${encodeURIComponent(id)}`);
}

/** Gives up a sign-in at Google; a failure is swallowed (the program ends it with itself). */
export async function programDropGoogleSignIn(id: string): Promise<void> {
  try {
    await request('DELETE', `/api/program/gdrive/signin/${encodeURIComponent(id)}`);
  } catch {
    // Nothing the owner could do about it.
  }
}
