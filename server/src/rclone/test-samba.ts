import fs from 'node:fs';

// Test support only (left out of the build): the Samba server that job `test` in .github/workflows/ci.yml starts from
// ci/samba, for the tests of „NAS oder PC im Heimnetz". Elsewhere there is none (this PC has no Docker), and the tests
// against it are skipped; in CI they never are.

export interface TestSamba {
  host: string;
  port: number;
  /** `ubsmb`: writes in the share `backup`, reads in `nurlesen`. */
  user: string;
  password: string;
  /** A share the user may write in, and one it may only read. */
  shares: { writable: 'backup'; readOnly: 'nurlesen' };
  /**
   * `ubsmb2` with a password that has a space at the start, quotes, #, =, a backslash and umlauts (ci/samba/sonder-passwort);
   * it writes in the share `sonder` and is not admitted to `backup`.
   */
  special: { user: 'ubsmb2'; password: string; share: 'sonder' };
  /**
   * Etappe 10: the second server of the same image (ci/samba/smb-gast.conf, `map to guest = Bad User`) at the same host,
   * for a share without login: `offen` guests write in, `offenlesen` guests only read, `zu` admits only `ubsmb` (with its
   * password as above). null when UB_TEST_SMB_GUEST_PORT is not set (outside CI): only the guest tests are skipped then.
   * Its port must not be the first server's port nor the one after it: the tests take that one as a port where nothing listens.
   */
  guest: { port: number; open: 'offen'; readOnly: 'offenlesen'; closed: 'zu' } | null;
}

function portOf(name: string, port: string): number {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error(`${name} ist keine Portnummer: ${JSON.stringify(port)}`);
  }
  return Number(port);
}

/** The password of `ubsmb2`, as ci/samba/Dockerfile gives it to smbpasswd: the first line of the file, as it is. */
function specialPassword(): string {
  const text = fs.readFileSync(new URL('../../../ci/samba/sonder-passwort', import.meta.url), 'utf8');
  const first = text.split('\n')[0] ?? '';
  if (first === '') throw new Error('ci/samba/sonder-passwort ist leer');
  return first;
}

/**
 * The server from UB_TEST_SMB_HOST, UB_TEST_SMB_PORT, UB_TEST_SMB_USER and UB_TEST_SMB_PASSWORD; null when they are not
 * set. With CI=true it throws instead, so that CI never skips these tests without a word. The server for guests from
 * UB_TEST_SMB_GUEST_PORT (Etappe 10), as strictly: missing under CI=true while the others are set, it throws too.
 */
export function testSamba(): TestSamba | null {
  const host = process.env.UB_TEST_SMB_HOST ?? '';
  const port = process.env.UB_TEST_SMB_PORT ?? '';
  const user = process.env.UB_TEST_SMB_USER ?? '';
  const password = process.env.UB_TEST_SMB_PASSWORD ?? '';
  if (host === '' || port === '' || user === '' || password === '') {
    if (process.env.CI === 'true') {
      throw new Error(
        'CI ohne Samba-Server für die Tests: UB_TEST_SMB_HOST, UB_TEST_SMB_PORT, UB_TEST_SMB_USER und UB_TEST_SMB_PASSWORD fehlen ' +
          '(Schritt „Samba-Server für die Tests“ im Job test von .github/workflows/ci.yml).',
      );
    }
    return null;
  }
  const guestPort = process.env.UB_TEST_SMB_GUEST_PORT ?? '';
  if (guestPort === '' && process.env.CI === 'true') {
    throw new Error(
      'CI ohne Samba-Server für Gäste: UB_TEST_SMB_GUEST_PORT fehlt (Schritt „Samba-Server für die Tests“ im Job test von ' +
        '.github/workflows/ci.yml).',
    );
  }
  const first = portOf('UB_TEST_SMB_PORT', port);
  if (guestPort !== '') {
    const guest = portOf('UB_TEST_SMB_GUEST_PORT', guestPort);
    if (guest === first || guest === first + 1) {
      throw new Error(
        `UB_TEST_SMB_GUEST_PORT (${guest}) darf weder UB_TEST_SMB_PORT noch der Port danach sein: Die Tests nehmen den Port ` +
          'nach UB_TEST_SMB_PORT als einen, an dem nichts lauscht.',
      );
    }
  }
  return {
    host, port: first, user, password, shares: { writable: 'backup', readOnly: 'nurlesen' },
    special: { user: 'ubsmb2', password: specialPassword(), share: 'sonder' },
    guest: guestPort === '' ? null : { port: portOf('UB_TEST_SMB_GUEST_PORT', guestPort), open: 'offen', readOnly: 'offenlesen', closed: 'zu' },
  };
}
