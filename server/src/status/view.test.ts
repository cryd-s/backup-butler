import { describe, expect, it } from 'vitest';
import type { StatusReason } from '../api-types.ts';
import { keyOf, REASONS } from './view.ts';

describe('status view', () => {
  it('keyOf writes missing parts as -', () => {
    expect(keyOf('docker_unreachable')).toBe('docker_unreachable|-|-|-');
    expect(keyOf('failed', { itemId: 'i1', targetId: 't1' })).toBe('failed|i1|t1|-');
    expect(keyOf('almost_full', { targetId: 't2' })).toBe('almost_full|-|t2|-');
    expect(keyOf('notify_failing', { channel: 'email' })).toBe('notify_failing|-|-|email');
    expect(keyOf('source_missing', { itemId: 'i3' })).toBe('source_missing|i3|-|-');
    expect(keyOf('failed', { itemId: '', targetId: '' })).toBe('failed|-|-|-');
  });

  // Etappe 7 (B7, N1, N2): whole ranks in the order of Design 4.9, with the three of Etappe 21 among them; level and notify of Etappe 6 stay.
  const table: [number, StatusReason['code'], 'error' | 'warning' | 'note', boolean][] = [
    [1, 'vm_restore_incomplete', 'error', true],
    [2, 'container_start_failed', 'error', true],
    [3, 'vm_start_failed', 'error', true],
    [4, 'signin_expired', 'error', true],
    [5, 'target_refused', 'error', true],
    [6, 'target_unreachable', 'error', true],
    [7, 'target_taken_over', 'error', true],
    [8, 'failed', 'error', true],
    [9, 'docker_unreachable', 'error', true],
    [10, 'libvirt_unreachable', 'error', true],
    [11, 'check_failed', 'error', true],
    [12, 'trial_failed', 'error', true],
    [13, 'other_writer', 'warning', true],
    [14, 'usb_missing', 'warning', true],
    [15, 'never_backed_up', 'warning', true],
    [16, 'overdue', 'warning', true],
    [17, 'upload_stalled', 'warning', true],
    [18, 'almost_full', 'warning', true],
    [19, 'container_gone', 'warning', true],
    [20, 'vm_gone', 'warning', true],
    [21, 'source_missing', 'warning', true],
    [22, 'shrunk', 'warning', true],
    [23, 'unreadable', 'warning', true],
    [24, 'grown', 'warning', true],
    [25, 'slow', 'warning', true],
    [26, 'pair_warning', 'warning', true],
    [27, 'run_warning', 'warning', true],
    [28, 'prune_failing', 'warning', true],
    [29, 'app_settings_failing', 'warning', true],
    [30, 'container_paused', 'warning', true],
    [31, 'vm_paused', 'warning', true],
    [32, 'notify_failing', 'warning', true],
    [33, 'check_overdue', 'warning', true],
    [34, 'no_target', 'warning', false],
    [35, 'nothing_on', 'warning', false],
    [36, 'setup_no_target', 'note', false],
    [37, 'setup_none_ticked', 'note', false],
  ];

  it('REASONS has the ranks 1 to 37 of the plan, in the order of Design 4.9, with level and notify', () => {
    expect(table.map(([rank]) => rank)).toEqual(Array.from({ length: 37 }, (_, i) => i + 1));
    for (const [rank, code, level, notify] of table) {
      expect({ code, ...REASONS[code] }).toEqual({ code, rank, level, notify });
    }
    // Ranks are whole and none is given twice.
    const ranks = Object.values(REASONS).map((row) => row.rank);
    expect(new Set(ranks).size).toBe(ranks.length);
    expect(ranks.every((rank) => Number.isInteger(rank))).toBe(true);
  });

  it('every StatusReason code has a row and no other code has one', () => {
    // Every member of StatusReason once: the type checker refuses a missing or an unknown one.
    const codes: Record<StatusReason['code'], true> = {
      vm_restore_incomplete: true, container_start_failed: true, vm_start_failed: true, signin_expired: true, target_refused: true,
      target_unreachable: true, failed: true, docker_unreachable: true, libvirt_unreachable: true, usb_missing: true,
      never_backed_up: true, overdue: true, upload_stalled: true, almost_full: true, container_gone: true, vm_gone: true,
      source_missing: true, shrunk: true, unreadable: true, pair_warning: true, run_warning: true, container_paused: true,
      vm_paused: true, notify_failing: true, no_target: true, nothing_on: true, setup_no_target: true, setup_none_ticked: true,
      check_failed: true, target_taken_over: true, other_writer: true, prune_failing: true, app_settings_failing: true,
      check_overdue: true, grown: true, slow: true, trial_failed: true,
    };
    expect(Object.keys(REASONS).sort()).toEqual(Object.keys(codes).sort());
    expect(Object.keys(REASONS).sort()).toEqual(table.map(([, code]) => code).sort());
  });
});
