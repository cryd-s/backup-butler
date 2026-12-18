import { describe, expect, it } from 'vitest';
import { TimeLimitError } from '../limits.ts';
import { ResticError } from '../restic/client.ts';
import { DestinationError, type DestinationErrorCode } from './destination.ts';
import { StateNotFoundError, StatePathNotFoundError, StateUnsupportedError, TargetUnreachableError } from './errors.ts';
import { TargetBusyError } from './gate.ts';
import { failureOf, ITEM_ID, offsetOf, pathsOf, STATE_ID } from './request.ts';

const ID = 'cd'.repeat(32);

describe('the checks of a request', () => {
  it('takes ids, paths and offsets as the routes did', () => {
    // The ids of a folder: of the app, or from the tag item-<id> of a removed one.
    for (const id of ['i1', 'alt-1', 'x'.repeat(64), 'A-z-0-9']) expect(ITEM_ID.test(id), id).toBe(true);
    for (const id of ['a.b', 'x'.repeat(65), '', 'a b', 'a/b', '\u00e4']) expect(ITEM_ID.test(id), id).toBe(false);
    // A state's id: exactly 64 lower-case hex characters, never a short one.
    expect(STATE_ID.test(ID)).toBe(true);
    for (const id of [ID.slice(1), ID.toUpperCase(), `${ID}0`, `${ID.slice(1)}g`, '']) expect(STATE_ID.test(id), id).toBe(false);

    // Paths as the preview and the restore take them: at most 1000, each relPathOf takes (never '/'), none twice.
    const many = Array.from({ length: 1001 }, (_, i) => `/f${i}`);
    for (const paths of [
      ['/../x'], ['x'], ['/a/'], [`/${'a'.repeat(4096)}`], many, ['/a', '/a'], ['/'], ['/a\u0000'], '/a', [1], null, undefined,
    ]) {
      expect(pathsOf(paths), JSON.stringify(paths)?.slice(0, 40)).toBeNull();
    }
    expect(pathsOf(many.slice(0, 1000))).toEqual(many.slice(0, 1000));
    expect(pathsOf([])).toEqual([]);
    expect(pathsOf(['/Vertr\u00e4ge/Miete.pdf', '/a.txt'])).toEqual(['/Vertr\u00e4ge/Miete.pdf', '/a.txt']);

    // An offset: missing is 0, else digits only.
    expect(offsetOf(undefined)).toBe(0);
    expect(offsetOf('0')).toBe(0);
    expect(offsetOf('1')).toBe(1);
    expect(offsetOf('9'.repeat(15))).toBe(999_999_999_999_999);
    for (const offset of ['-1', '1.5', 'x', '', '9'.repeat(16), ' 1', 1, null]) expect(offsetOf(offset), String(offset)).toBeNull();
  });

  it('maps every failure as the routes did', () => {
    const at = (err: unknown, statesRoute = false) => failureOf(err, { statesRoute });
    expect(at(new TargetBusyError('t1'))).toEqual({ status: 409, code: 'target_busy', withTarget: true, logLine: null });
    expect(at(new TargetUnreachableError())).toEqual({ status: 409, code: 'target_unreachable', withTarget: true, logLine: null });
    expect(at(new TargetUnreachableError(60_000))).toEqual({ status: 409, code: 'target_timed_out', withTarget: true, logLine: null });
    expect(at(new StateNotFoundError())).toEqual({ status: 404, code: 'state_not_found', withTarget: false, logLine: null });
    // The list of states: a removed folder without a state of this server is not_found (F-m7).
    expect(at(new StateNotFoundError(), true)).toEqual({ status: 404, code: 'not_found', withTarget: false, logLine: null });
    expect(failureOf(new StateNotFoundError(), {})).toEqual({ status: 404, code: 'state_not_found', withTarget: false, logLine: null });
    expect(at(new StatePathNotFoundError())).toEqual({ status: 404, code: 'state_path_not_found', withTarget: false, logLine: null });
    expect(at(new StateUnsupportedError())).toEqual({ status: 409, code: 'state_unsupported', withTarget: false, logLine: null });
    const destinations: [DestinationErrorCode, number][] = [
      ['folder_not_here', 400], ['folder_in_target', 400], ['target_not_on_disk', 400], ['path_not_found', 404],
      ['path_not_allowed', 400], ['restore_place_not_allowed', 409],
    ];
    for (const [code, status] of destinations) {
      expect(at(new DestinationError(code)), code).toEqual({ status, code, withTarget: false, logLine: null });
    }
    expect(at(new TypeError('search_too_short'))).toEqual({ status: 400, code: 'search_too_short', withTarget: false, logLine: null });
    expect(at(new TimeLimitError(5000))).toEqual({ status: 504, code: 'timed_out', withTarget: false, logLine: 'file' });
    expect(at(new ResticError('ls', 'timed_out', null, '', 120_000))).toEqual({ status: 504, code: 'timed_out', withTarget: false, logLine: 'restic' });

    // Everything else is thrown on by the caller.
    for (const err of [
      new Error('kaputt'), new TypeError('anders'), new ResticError('ls', 'other', 1, 'kaputt'), new ResticError('ls', 'stalled', null, '', 1000),
      new ResticError('ls', 'cancelled', null, ''), 'kein Fehler', null, undefined,
    ]) {
      expect(at(err), String(err)).toBeNull();
    }
  });
});
