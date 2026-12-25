import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { pingAddressOf, sendPing } from './ping.ts';
import { failureOfError } from './post.ts';
import { TEST_TLS } from './tls-fixtures.test-helper.ts';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })));
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** A stand-in for the watching service: records what is called. */
async function standIn(answer: RequestListener = (_request, response) => { response.end('OK'); }) {
  const calls: string[] = [];
  const port = await listen(createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    answer(request, response);
  }));
  return { calls, address: `http://127.0.0.1:${port}/abc-123` };
}

describe('pingAddressOf', () => {
  it('takes the address of a check and drops blanks around it and slashes at its end', () => {
    expect(pingAddressOf('  https://hc-ping.com/abc-123/ ')).toBe('https://hc-ping.com/abc-123');
    expect(pingAddressOf('http://192.168.1.5:8000/ping/abc')).toBe('http://192.168.1.5:8000/ping/abc');
  });

  it.each([
    '', 'hc-ping.com/abc', 'ftp://hc-ping.com/abc', 'https://hc-ping.com', 'https://hc-ping.com/', 'https://ich:geheim@localhost/abc',
    'https://hc-ping.com/abc?x=1', 'https://hc-ping.com/abc?', 'https://hc-ping.com/abc#x', 'https://hc-ping.com/abc/fail',
    'https://hc-ping.com/a b', 'https://hc-ping.com/abc\nHost: x', `https://hc-ping.com/${'a'.repeat(500)}`,
  ])('refuses %j', (text) => {
    expect(pingAddressOf(text)).toBeNull();
  });
});

describe('sendPing', () => {
  it('calls the address for „ran" and the address with /fail for „went wrong"', async () => {
    const service = await standIn();
    expect(await sendPing(service.address, 'ok')).toEqual({ ok: true });
    expect(await sendPing(service.address, 'fail')).toEqual({ ok: true });
    expect(service.calls).toEqual(['POST /abc-123', 'POST /abc-123/fail']);
  });

  it.each([[404, 'ping_not_found'], [410, 'ping_not_found'], [500, 'ping_refused'], [429, 'ping_refused']])('status %i is %s', async (status, code) => {
    const service = await standIn((_request, response) => { response.statusCode = status; response.end(); });
    expect(await sendPing(service.address, 'ok')).toEqual({ ok: false, code });
  });

  it('follows no redirect', async () => {
    const other = await standIn();
    const service = await standIn((_request, response) => { response.writeHead(302, { Location: other.address }); response.end(); });
    expect(await sendPing(service.address, 'ok')).toEqual({ ok: false, code: 'ping_refused' });
    expect(other.calls).toEqual([]);
  });

  it('ends as a timeout when no answer comes', async () => {
    const service = await standIn(() => {});
    expect(await sendPing(service.address, 'ok', { totalMs: 100 })).toEqual({ ok: false, code: 'ping_timeout' });
  });

  it('says that nobody listens', async () => {
    const server = createServer();
    const port = await listen(server);
    servers.pop();
    await new Promise((resolve) => server.close(resolve));
    expect(await sendPing(`http://127.0.0.1:${port}/abc`, 'ok')).toEqual({ ok: false, code: 'ping_unreachable' });
  });

  it('calls over HTTPS only with a certificate of a known authority', async () => {
    const calls: string[] = [];
    const port = await listen(createTlsServer(TEST_TLS.server, (request, response) => { calls.push(request.url ?? ''); response.end(); }));
    const address = `https://127.0.0.1:${port}/abc`;
    expect(await sendPing(address, 'ok')).toEqual({ ok: false, code: 'ping_tls_failed' });
    expect(calls).toEqual([]);
    expect(await sendPing(address, 'ok', { ca: TEST_TLS.ca })).toEqual({ ok: true });
    expect(calls).toEqual(['/abc']);
  });

  it('reads the code of an error alone', () => {
    expect(failureOfError(Object.assign(new Error('https://x/geheim'), { code: 'ENOTFOUND' }))).toBe('address_unknown');
    expect(failureOfError(new Error('https://x/geheim'))).toBe('error');
  });
});
