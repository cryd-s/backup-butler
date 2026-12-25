import type { Overview, ReasonLevel, StatusReason } from '../api-types.ts';

// The shape of the state of the server (Design 2, 3): what `status.get(now)` gives the overview and the notifications.
// Aufgabe 2a builds reasons.ts, facts.ts and status.ts beside this file.

export type StatusView = Pick<Overview['status'], 'health' | 'reasons' | 'pending' | 'idleNote'>;
export interface StatusSource { get(now: Date): Promise<StatusView> }

/** Design 7.3: code|itemId|targetId|channel, fehlende Teile '-' (ein leerer Teil gilt als fehlend). */
export function keyOf(code: string, parts: { itemId?: string; targetId?: string; channel?: string } = {}): string {
  const part = (value: string | undefined): string => (value === undefined || value === '' ? '-' : value);
  return [code, part(parts.itemId), part(parts.targetId), part(parts.channel)].join('|');
}

/**
 * Design 3.2, Spalten Rang, Stufe, Nachricht. Etappe 7 (B7, N1, N2): the six reasons of its Design 4.9 are members of
 * StatusReason now, and the ranks are whole numbers in the order of 4.9; level and notify of Etappe 6 stay.
 * Etappe 21 put trial_failed, grown and slow among them: a number in a comment of reasons.ts is that of Etappe 7.
 */
export const REASONS: Record<StatusReason['code'], { rank: number; level: ReasonLevel; notify: boolean }> = {
  vm_restore_incomplete: { rank: 1, level: 'error', notify: true },
  container_start_failed: { rank: 2, level: 'error', notify: true },
  vm_start_failed: { rank: 3, level: 'error', notify: true },
  signin_expired: { rank: 4, level: 'error', notify: true },
  target_refused: { rank: 5, level: 'error', notify: true },
  target_unreachable: { rank: 6, level: 'error', notify: true },
  target_taken_over: { rank: 7, level: 'error', notify: true },
  failed: { rank: 8, level: 'error', notify: true },
  docker_unreachable: { rank: 9, level: 'error', notify: true },
  libvirt_unreachable: { rank: 10, level: 'error', notify: true },
  check_failed: { rank: 11, level: 'error', notify: true },
  trial_failed: { rank: 12, level: 'error', notify: true },
  other_writer: { rank: 13, level: 'warning', notify: true },
  usb_missing: { rank: 14, level: 'warning', notify: true },
  never_backed_up: { rank: 15, level: 'warning', notify: true },
  overdue: { rank: 16, level: 'warning', notify: true },
  upload_stalled: { rank: 17, level: 'warning', notify: true },
  almost_full: { rank: 18, level: 'warning', notify: true },
  container_gone: { rank: 19, level: 'warning', notify: true },
  vm_gone: { rank: 20, level: 'warning', notify: true },
  source_missing: { rank: 21, level: 'warning', notify: true },
  shrunk: { rank: 22, level: 'warning', notify: true },
  unreadable: { rank: 23, level: 'warning', notify: true },
  grown: { rank: 24, level: 'warning', notify: true },
  slow: { rank: 25, level: 'warning', notify: true },
  pair_warning: { rank: 26, level: 'warning', notify: true },
  run_warning: { rank: 27, level: 'warning', notify: true },
  prune_failing: { rank: 28, level: 'warning', notify: true },
  app_settings_failing: { rank: 29, level: 'warning', notify: true },
  container_paused: { rank: 30, level: 'warning', notify: true },
  vm_paused: { rank: 31, level: 'warning', notify: true },
  notify_failing: { rank: 32, level: 'warning', notify: true },
  check_overdue: { rank: 33, level: 'warning', notify: true },
  no_target: { rank: 34, level: 'warning', notify: false },
  nothing_on: { rank: 35, level: 'warning', notify: false },
  setup_no_target: { rank: 36, level: 'note', notify: false },
  setup_none_ticked: { rank: 37, level: 'note', notify: false },
};
