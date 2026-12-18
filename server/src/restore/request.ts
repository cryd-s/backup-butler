import type { ApiErrorCode } from '../api-types.ts';
import { TimeLimitError } from '../limits.ts';
import { ResticError } from '../restic/client.ts';
import { RESTORE_PATHS_MAX } from './caps.ts';
import { DestinationError } from './destination.ts';
import { StateNotFoundError, StatePathNotFoundError, StateUnsupportedError, TargetUnreachableError } from './errors.ts';
import { TargetBusyError } from './gate.ts';
import { relPathOf } from './paths.ts';

// What a request to read or restore a state brings, checked as the routes of the app take it, and the answer to what a
// read at a target threw. Shared by the routes of the app and of the program for the PC: no Fastify here, no log.

/** The id of a folder as the routes take it: of the app, or from the tag item-<id> of a removed one. */
export const ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;
/** A state's id: exactly 64 lower-case hex characters, never a short one (Probe 11). */
export const STATE_ID = /^[0-9a-f]{64}$/;

/** The status of an error code; the rest answer 409. */
export const STATUS: Readonly<Partial<Record<ApiErrorCode, number>>> = {
  invalid_input: 400, search_too_short: 400, path_not_allowed: 400, folder_not_here: 400, folder_in_target: 400,
  target_not_on_disk: 400, bad_credentials: 401, not_found: 404, path_not_found: 404, state_not_found: 404,
  state_path_not_found: 404, states_not_deleted: 500, states_partly_deleted: 500, internal_error: 500, timed_out: 504,
};

/** The chosen paths: at most RESTORE_PATHS_MAX, each one relPathOf takes (never '/'), none twice; [] the whole folder. */
export function pathsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > RESTORE_PATHS_MAX) return null;
  const paths = new Set<string>();
  for (const one of value) {
    const rel = relPathOf(one, { root: false });
    if (rel === null || paths.has(rel)) return null;
    paths.add(rel);
  }
  return [...paths];
}

/** An offset in a listing: missing is 0, else a whole number ≥ 0 written as digits; null for anything else. */
export function offsetOf(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return null;
  return Number(value);
}

/** How a route answers a failure: `withTarget` names the target in the answer, `logLine` says which line the route logs. */
export interface Failure {
  status: number;
  code: ApiErrorCode;
  withTarget: boolean;
  logLine: 'file' | 'restic' | null;
}

function failure(code: ApiErrorCode, withTarget = false, logLine: Failure['logLine'] = null): Failure {
  return { status: STATUS[code] ?? 409, code, withTarget, logLine };
}

/**
 * The answer to what a read or a check at a target threw; null for anything else (the caller throws it on, and its
 * error handler logs its name and the kind of a restic error, never its message). `statesRoute`: a missing state is
 * not_found (F-m7). The log lines are the route's: `logLine` 'file' for a file access that did not answer in time (or
 * was refused while too many hang), 'restic' for restic's limit (the command and the seconds, never a path or restic's
 * words).
 */
export function failureOf(err: unknown, opts: { statesRoute?: boolean }): Failure | null {
  if (err instanceof TargetBusyError) return failure('target_busy', true);
  if (err instanceof TargetUnreachableError) return failure(err.timedOutAfterMs === undefined ? 'target_unreachable' : 'target_timed_out', true);
  if (err instanceof StateNotFoundError) return failure(opts.statesRoute === true ? 'not_found' : 'state_not_found');
  if (err instanceof StatePathNotFoundError) return failure('state_path_not_found');
  if (err instanceof StateUnsupportedError) return failure('state_unsupported');
  if (err instanceof DestinationError) return failure(err.code);
  if (err instanceof TypeError && err.message === 'search_too_short') return failure('search_too_short');
  if (err instanceof TimeLimitError) return failure('timed_out', false, 'file');
  if (err instanceof ResticError && err.kind === 'timed_out') return failure('timed_out', false, 'restic');
  return null;
}
