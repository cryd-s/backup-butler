import { randomUUID } from 'node:crypto';
import type { SettingsStore } from './settings.ts';

// Who this installation is (Etappe 7, Design 2.6, 2.7): its id, made once at the first start and never exported, and
// the name its states carry in every target (--host of restic).

export const INSTALL_ID_SETTING = 'install_id';
export const STATES_HOST_SETTING = 'states_host';
/**
 * '0': Kasten nach dem Verbinden mit Einstellungen zeigen; CONNECT_HINT_WITHOUT: nach dem Verbinden ohne Einstellungen;
 * '1' oder fehlt: nicht (P10).
 */
export const CONNECT_HINT_SETTING = 'connect_hint_closed';
/** The value of CONNECT_HINT_SETTING after „Ohne Einstellungen weiter". */
export const CONNECT_HINT_WITHOUT = '2';

/** Liest install_id; fehlt sie, schreibt sie newId() (Vorgabe randomUUID) und gibt sie. */
export function ensureInstallId(settings: Pick<SettingsStore, 'get' | 'set'>, newId: () => string = randomUUID): string {
  const stored = settings.get(INSTALL_ID_SETTING);
  if (stored !== null && stored !== '') return stored;
  const made = newId();
  settings.set(INSTALL_ID_SETTING, made);
  return made;
}

/**
 * Design 2.6: states_host, wenn gesetzt; sonst hostName(serverName). The stored value goes through hostName as well, so
 * that a value restic would refuse never reaches it (a value it takes stays as it is).
 */
export function statesHostOf(settings: Pick<SettingsStore, 'get'>, serverName: string): string {
  const stored = settings.get(STATES_HOST_SETTING);
  return hostName(stored !== null && stored !== '' ? stored : serverName);
}

/** The server's name as restic takes it for --host. */
export function hostName(serverName: string): string {
  const host = serverName.replace(/[^A-Za-z0-9._-]/gu, '-');
  return /^[A-Za-z0-9]/.test(host) ? host : 'unraid';
}
