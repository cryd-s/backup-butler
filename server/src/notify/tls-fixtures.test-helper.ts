import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The test certificates of server/test-fixtures/tls (see LIESMICH.txt there): a test CA whose key was thrown away, and
 * four pairs it signed. Only tests load them; they protect nothing.
 */
export interface TestPair {
  key: string;
  cert: string;
  /** X509Certificate.fingerprint256: hex in capitals, each byte separated by ':'. */
  sha256: string;
}

const DIR = fileURLToPath(new URL('../../test-fixtures/tls/', import.meta.url));

function read(name: string): string {
  return readFileSync(`${DIR}${name}`, 'utf8');
}

function pair(name: string): TestPair {
  const cert = read(`${name}.pem`);
  return { key: read(`${name}-key.pem`), cert, sha256: new X509Certificate(cert).fingerprint256 };
}

export const TEST_TLS: { ca: string; server: TestPair; other: TestPair; wrongName: TestPair; expired: TestPair } = {
  ca: read('ca.pem'),
  server: pair('server'),
  other: pair('other'),
  wrongName: pair('wrong-name'),
  expired: pair('expired'),
};
