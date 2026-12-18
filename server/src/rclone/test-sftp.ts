// Test support only (left out of the build): the SFTP server that job `test` in .github/workflows/ci.yml starts
// from ci/sftp. Elsewhere there is none, and the tests against it are skipped; in CI they never are.

export interface TestSftp {
  host: string;
  port: number;
  password: string;
  users: ['ubtest1', 'ubtest2', 'ubtest3'];
}

/**
 * The server from UB_TEST_SFTP_HOST, UB_TEST_SFTP_PORT and UB_TEST_SFTP_PASSWORD; null when they are not set.
 * With CI=true it throws instead, so that CI never skips these tests without a word.
 */
export function testSftp(): TestSftp | null {
  const host = process.env.UB_TEST_SFTP_HOST ?? '';
  const port = process.env.UB_TEST_SFTP_PORT ?? '';
  const password = process.env.UB_TEST_SFTP_PASSWORD ?? '';
  if (host === '' || port === '' || password === '') {
    if (process.env.CI === 'true') {
      throw new Error(
        'CI ohne SFTP-Server für die Tests: UB_TEST_SFTP_HOST, UB_TEST_SFTP_PORT und UB_TEST_SFTP_PASSWORD fehlen ' +
          '(Schritt \u201eSFTP-Server für die Tests\u201c im Job test von .github/workflows/ci.yml).',
      );
    }
    return null;
  }
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error(`UB_TEST_SFTP_PORT ist keine Portnummer: ${JSON.stringify(port)}`);
  }
  return { host, port: Number(port), password, users: ['ubtest1', 'ubtest2', 'ubtest3'] };
}
