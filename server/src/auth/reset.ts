import type { AccountStore } from '../store/account.ts';
import type { SessionStore } from '../store/sessions.ts';
import type { SettingsStore } from '../store/settings.ts';

export const RESET_MARKER_KEY = 'login_reset_marker';

/**
 * Resets once per value of RESET_LOGIN: a variable that is left set does not
 * open the setup again on every restart.
 */
export function applyLoginReset(
  resetValue: string | null,
  deps: { accounts: AccountStore; sessions: SessionStore; settings: SettingsStore },
): 'reset' | 'unchanged' {
  const { accounts, sessions, settings } = deps;
  if (resetValue === null) {
    settings.delete(RESET_MARKER_KEY);
    return 'unchanged';
  }
  if (settings.get(RESET_MARKER_KEY) === resetValue) return 'unchanged';
  accounts.remove();
  sessions.revokeAll();
  settings.set(RESET_MARKER_KEY, resetValue);
  return 'reset';
}
