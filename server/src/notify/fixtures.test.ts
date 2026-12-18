import { createHash, X509Certificate } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { SMTPServer } from 'smtp-server';
import { describe, expect, it } from 'vitest';
import { TEST_TLS } from './tls-fixtures.test-helper.ts';

/** Reads the first line the server sends over a TLS connection to 127.0.0.1:port, trusting only the test CA. */
function greeting(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, ca: TEST_TLS.ca });
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
      const end = text.indexOf('\r\n');
      if (end >= 0) {
        socket.end();
        resolve(text.slice(0, end));
      }
    });
    socket.on('error', reject);
  });
}

describe('test certificates', () => {
  it('smtp-server starts on 127.0.0.1 with the test certificate and greets with 220', async () => {
    const server = new SMTPServer({
      secure: true,
      key: TEST_TLS.server.key,
      cert: TEST_TLS.server.cert,
      authOptional: true,
      logger: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.server.address() as net.AddressInfo).port;
      expect(await greeting(port)).toMatch(/^220 /);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('the fingerprints of TEST_TLS are those of the certificates', () => {
    for (const pair of [TEST_TLS.server, TEST_TLS.other, TEST_TLS.wrongName, TEST_TLS.expired]) {
      const der = new X509Certificate(pair.cert).raw;
      const hex = createHash('sha256').update(der).digest('hex').toUpperCase();
      expect(pair.sha256).toBe(hex.match(/../g)!.join(':'));
      expect(pair.sha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    }
    expect(new Set([TEST_TLS.server.sha256, TEST_TLS.other.sha256]).size).toBe(2);
  });

  it('server.pem is signed by ca.pem and names 127.0.0.1', () => {
    const ca = new X509Certificate(TEST_TLS.ca);
    const server = new X509Certificate(TEST_TLS.server.cert);
    expect(server.checkIssued(ca)).toBe(true);
    expect(server.verify(ca.publicKey)).toBe(true);
    expect(server.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(server.checkHost('localhost')).toBe('localhost');
    expect(new Date(server.validTo).getFullYear()).toBeGreaterThanOrEqual(2126);

    const wrong = new X509Certificate(TEST_TLS.wrongName.cert);
    expect(wrong.checkIP('127.0.0.1')).toBeUndefined();
    expect(wrong.checkHost('anders.invalid')).toBe('anders.invalid');
    expect(new Date(new X509Certificate(TEST_TLS.expired.cert).validTo).getFullYear()).toBe(2020);
  });
});
