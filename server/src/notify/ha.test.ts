import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { judgeCertificate, listHaServices, sendHa } from './ha.ts';
import type { HaAccess, HaConfig, OutgoingMessage } from './channel.ts';
import { startHaStandIn, type HaStandIn, type HaStandInOptions } from './ha-standin.test-helper.ts';
import { TEST_TLS } from './tls-fixtures.test-helper.ts';

const TOKEN = 'test-schluessel-abc';
const MESSAGE: OutgoingMessage = { subject: 'Betreff der Probe', body: 'Der lange Text', shortBody: 'Der kurze Text' };
const FAST = { connectMs: 2000, totalMs: 4000 };

const open: HaStandIn[] = [];
async function standIn(options: Partial<HaStandInOptions> = {}): Promise<HaStandIn> {
  const started = await startHaStandIn({ token: TOKEN, ...options });
  open.push(started);
  return started;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((one) => one.close()));
});

function accessOf(url: string, pinnedCert: string | null = null, token = TOKEN): HaAccess {
  return { address: url, token, pinnedCert };
}
function configOf(url: string, service = 'persistent_notification', pinnedCert: string | null = null): HaConfig {
  return { kind: 'ha', settings: { address: url, service, serviceLabel: '' }, token: TOKEN, pinnedCert };
}

describe('sendHa and listHaServices', () => {
  it('sends title and short message with the token as Bearer', async () => {
    const ha = await standIn();
    const result = await sendHa(configOf(ha.url, 'mobile_app_testhandy'), MESSAGE, FAST);
    expect(result).toEqual({ ok: true });
    expect(ha.calls).toHaveLength(1);
    expect(ha.calls[0]).toEqual({
      method: 'POST', path: '/api/services/notify/mobile_app_testhandy', authorization: `Bearer ${TOKEN}`,
      body: { title: 'Betreff der Probe', message: 'Der kurze Text' },
    });
  });

  it('lists the services of notify in both shapes, without send_message, mobile apps first, with labels', async () => {
    for (const shape of ['object', 'list'] as const) {
      const ha = await standIn({
        servicesShape: shape,
        services: ['persistent_notification', 'send_message', 'mobile_app_zweites_handy', 'alexa_media', 'mobile_app_testhandy'],
      });
      const result = await listHaServices(accessOf(ha.url), FAST);
      expect(result).toEqual({
        ok: true,
        services: [
          { service: 'mobile_app_testhandy', label: 'Handy-App: testhandy' },
          { service: 'mobile_app_zweites_handy', label: 'Handy-App: zweites handy' },
          { service: 'alexa_media', label: 'alexa_media' },
          { service: 'persistent_notification', label: 'Hinweis in Home Assistant' },
        ],
      });
      expect(ha.calls.map((one) => `${one.method} ${one.path}`)).toEqual(['GET /api/', 'GET /api/services']);
    }
  });

  it('a list without a notify service is ha_no_services', async () => {
    for (const services of [[], ['send_message']]) {
      const ha = await standIn({ services });
      expect(await listHaServices(accessOf(ha.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_no_services' } });
    }
  });

  it('401 is ha_token_refused, 403 ha_forbidden', async () => {
    const ha = await standIn();
    expect(await sendHa({ ...configOf(ha.url), token: 'ein-anderer-schluessel' }, MESSAGE, FAST))
      .toEqual({ ok: false, failure: { code: 'ha_token_refused' } });
    expect(await listHaServices(accessOf(ha.url, null, 'ein-anderer-schluessel'), FAST))
      .toEqual({ ok: false, failure: { code: 'ha_token_refused' } });
    const forbidden = await standIn({ answer: () => ({ status: 403 }) });
    expect(await sendHa(configOf(forbidden.url), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_forbidden' } });
    expect(await listHaServices(accessOf(forbidden.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_forbidden' } });
  });

  it('400 and 404 on sending are ha_service_missing', async () => {
    const ha = await standIn();
    expect(await sendHa(configOf(ha.url, 'gibt_es_nicht'), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_service_missing' } });
    const bad = await standIn({ answer: () => ({ status: 400 }) });
    expect(await sendHa(configOf(bad.url), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_service_missing' } });
    expect(await sendHa(configOf(ha.url, ''), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_service_missing' } });
  });

  it('5xx is ha_error', async () => {
    const ha = await standIn({ answer: () => ({ status: 503 }) });
    expect(await sendHa(configOf(ha.url), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_error' } });
    expect(await listHaServices(accessOf(ha.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_error' } });
  });

  it('a redirect is ha_not_ha and is not followed', async () => {
    const target = await standIn();
    const ha = await standIn({ answer: () => ({ redirect: `${target.url}/api/` }) });
    expect(await sendHa(configOf(ha.url), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_not_ha' } });
    expect(await listHaServices(accessOf(ha.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_not_ha' } });
    expect(target.calls).toHaveLength(0);
  });

  it('GET /api/ without message is ha_not_ha', async () => {
    // a small JSON answer that is {} (no message), and a plain 404 on /api/
    const noMessage = await standIn({ answer: (call) => (call.path === '/api/' ? { bodyBytes: 10 } : undefined) });
    expect(await listHaServices(accessOf(noMessage.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_not_ha' } });
    const notHa = await standIn({ answer: (call) => (call.path === '/api/' ? { status: 404 } : undefined) });
    expect(await listHaServices(accessOf(notHa.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_not_ha' } });
    expect(noMessage.calls.map((one) => one.path)).toEqual(['/api/']);
  });

  it('an answer over the size limit ends without reading it whole', async () => {
    // A server that sends headers and then body chunks without ever ending the response: a client that read the body
    // whole would end as ha_timeout after the total limit; one that stops at the size limit ends as ha_not_ha.
    let written = 0;
    let endedByServer = false;
    let closedEarly!: () => void;
    const closed = new Promise<void>((resolve) => { closedEarly = resolve; });
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      const pump = (): void => {
        if (response.destroyed) return;
        written += 1000;
        response.write(' '.repeat(1000), () => setImmediate(pump));
      };
      response.on('close', () => {
        if (!endedByServer) closedEarly();
      });
      pump();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const result = await listHaServices(accessOf(url), { connectMs: 10_000, totalMs: 10_000, maxBodyBytes: 2000 });
      expect(result).toEqual({ ok: false, failure: { code: 'ha_not_ha' } });
      expect(result).not.toEqual({ ok: false, failure: { code: 'ha_timeout' } });
      await closed; // the client closed the connection while the server was still writing
      expect(written).toBeGreaterThan(2000);
    } finally {
      endedByServer = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('silence ends as ha_timeout within the total limit', async () => {
    const ha = await standIn({ answer: () => ({ silent: true }) });
    const started = Date.now();
    const result = await sendHa(configOf(ha.url), MESSAGE, { connectMs: 2000, totalMs: 300 });
    expect(result).toEqual({ ok: false, failure: { code: 'ha_timeout' } });
    expect(Date.now() - started).toBeLessThan(2000);
    const listed = await listHaServices(accessOf(ha.url), { connectMs: 2000, totalMs: 300 });
    expect(listed).toEqual({ ok: false, failure: { code: 'ha_timeout' } });
  });

  it('https with an unknown certificate is ha_cert_untrusted with its fingerprint; pinned it goes; another is ha_cert_changed', async () => {
    const ha = await standIn({ tls: TEST_TLS.server });
    // no CA given: the system does not know the test authority
    expect(await sendHa(configOf(ha.url), MESSAGE, FAST))
      .toEqual({ ok: false, failure: { code: 'ha_cert_untrusted', certificate: { sha256: TEST_TLS.server.sha256 } } });
    expect(ha.calls).toHaveLength(0);
    // trusted authority: goes
    expect(await sendHa(configOf(ha.url), MESSAGE, { ...FAST, ca: TEST_TLS.ca })).toEqual({ ok: true });
    // pinned: goes without any authority
    expect(await sendHa(configOf(ha.url, 'persistent_notification', TEST_TLS.server.sha256), MESSAGE, FAST)).toEqual({ ok: true });
    expect(await listHaServices(accessOf(ha.url, TEST_TLS.server.sha256), FAST)).toMatchObject({ ok: true });
    // pinned to another: nothing is sent
    const before = ha.calls.length;
    expect(await sendHa(configOf(ha.url, 'persistent_notification', TEST_TLS.other.sha256), MESSAGE, { ...FAST, ca: TEST_TLS.ca }))
      .toEqual({ ok: false, failure: { code: 'ha_cert_changed', certificate: { sha256: TEST_TLS.server.sha256 } } });
    expect(ha.calls).toHaveLength(before);
    // wrong name and expired
    const wrong = await standIn({ tls: TEST_TLS.wrongName });
    expect(await sendHa(configOf(wrong.url), MESSAGE, { ...FAST, ca: TEST_TLS.ca })).toEqual({ ok: false, failure: { code: 'ha_cert_name' } });
    const old = await standIn({ tls: TEST_TLS.expired });
    expect(await sendHa(configOf(old.url), MESSAGE, { ...FAST, ca: TEST_TLS.ca })).toEqual({ ok: false, failure: { code: 'ha_cert_expired' } });
    expect(wrong.calls).toHaveLength(0);
    expect(old.calls).toHaveLength(0);
  });

  it('a pinned certificate that is expired or names another host is accepted', async () => {
    // Design 10.2 via 11.4: pinned, only the fingerprint counts; name and expiry are not checked.
    for (const pair of [TEST_TLS.expired, TEST_TLS.wrongName]) {
      const ha = await standIn({ tls: pair });
      expect(await sendHa(configOf(ha.url, 'persistent_notification', pair.sha256), MESSAGE, FAST)).toEqual({ ok: true });
      expect(await listHaServices(accessOf(ha.url, pair.sha256), FAST)).toMatchObject({ ok: true });
      // also with the trusted authority given: the pin decides
      expect(await sendHa(configOf(ha.url, 'persistent_notification', pair.sha256), MESSAGE, { ...FAST, ca: TEST_TLS.ca })).toEqual({ ok: true });
    }
  });

  it('a pinned fingerprint is compared as e-mail compares it: trimmed, any case, an empty one never matches', async () => {
    const ha = await standIn({ tls: TEST_TLS.server });
    expect(await sendHa(configOf(ha.url, 'persistent_notification', ` ${TEST_TLS.server.sha256.toLowerCase()} `), MESSAGE, FAST)).toEqual({ ok: true });
    for (const pinned of ['', '   ']) {
      expect(await sendHa(configOf(ha.url, 'persistent_notification', pinned), MESSAGE, FAST))
        .toEqual({ ok: false, failure: { code: 'ha_cert_changed', certificate: { sha256: TEST_TLS.server.sha256 } } });
    }
  });

  it('https:// on a plain port is ha_tls_failed', async () => {
    const plain = await standIn();
    const url = plain.url.replace('http:', 'https:');
    expect(await sendHa(configOf(url), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
    expect(await listHaServices(accessOf(url), FAST)).toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
    expect(plain.calls).toHaveLength(0);
  });

  it('offers trusting a certificate only where no known authority signed it; every other refusal is ha_tls_failed', () => {
    const SHA = TEST_TLS.server.sha256;
    const socket = (authorizationError: unknown, fingerprint256: string | undefined = SHA) =>
      ({ authorized: false, authorizationError, getPeerCertificate: () => ({ fingerprint256 }) }) as unknown as TLSSocket;
    for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
      expect(judgeCertificate(socket(code), null)).toEqual({ ok: false, failure: { code: 'ha_cert_untrusted', certificate: { sha256: SHA } } });
    }
    for (const code of ['CERT_REVOKED', 'CERT_SIGNATURE_FAILURE', 'INVALID_CA', 'CERT_UNTRUSTED', 'CERT_REJECTED', '', undefined]) {
      expect(judgeCertificate(socket(code), null)).toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
    }
    expect(judgeCertificate(socket('CERT_HAS_EXPIRED'), null)).toEqual({ ok: false, failure: { code: 'ha_cert_expired' } });
    expect(judgeCertificate(socket('ERR_TLS_CERT_ALTNAME_INVALID'), null)).toEqual({ ok: false, failure: { code: 'ha_cert_name' } });
    // Without a fingerprint nothing can be trusted or compared, not even an empty pin.
    expect(judgeCertificate(socket('DEPTH_ZERO_SELF_SIGNED_CERT', ''), null)).toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
    expect(judgeCertificate(socket('DEPTH_ZERO_SELF_SIGNED_CERT', ''), '')).toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
  });

  it('whatever the verdict on the certificate throws ends as ha_tls_failed, and nothing is sent', async () => {
    const ha = await standIn({ tls: TEST_TLS.server });
    // Without `ca` the authority is unknown, so node:tls itself does not read the certificate (it does to check the
    // name when the chain holds); only the verdict does, and that throws here.
    const spy = vi.spyOn(TLSSocket.prototype, 'getPeerCertificate').mockImplementation(() => { throw new TypeError('kaputt'); });
    try {
      expect(await sendHa(configOf(ha.url, 'persistent_notification', TEST_TLS.server.sha256), MESSAGE, FAST))
        .toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
      expect(await listHaServices(accessOf(ha.url), FAST)).toEqual({ ok: false, failure: { code: 'ha_tls_failed' } });
    } finally {
      spy.mockRestore();
    }
    expect(ha.calls).toHaveLength(0);
  });

  it('the list keeps only names a target may have, each once, at most 500', async () => {
    const many = Array.from({ length: 60_000 }, (_, i) => `n${i}`);
    const ha = await standIn({
      servicesShape: 'list',
      services: ['mobile_app_testhandy', 'mobile_app_testhandy', '../states', 'mit leerzeichen', 'umläut', 'a/b', '', ...many],
    });
    const result = await listHaServices(accessOf(ha.url), { ...FAST, totalMs: 20_000 });
    expect(result.ok).toBe(true);
    const services = (result as { services: { service: string }[] }).services.map((one) => one.service);
    expect(services).toHaveLength(500);
    expect(new Set(services).size).toBe(500);
    expect(services[0]).toBe('mobile_app_testhandy');
    for (const service of services) expect(service).toMatch(/^[A-Za-z0-9_]+$/);
  });

  it('a refused connection is ha_unreachable, an unknown name ha_address_unknown', async () => {
    const ha = await standIn();
    const url = ha.url;
    await ha.close();
    expect(await sendHa(configOf(url), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_unreachable' } });
    expect(await listHaServices(accessOf('http://ha.invalid:8123'), FAST)).toEqual({ ok: false, failure: { code: 'ha_address_unknown' } });
    expect(await sendHa(configOf('keine adresse'), MESSAGE, FAST)).toEqual({ ok: false, failure: { code: 'ha_address_unknown' } });
  });

  it('no failure carries text of Home Assistant', async () => {
    const SECRET_WORDS = 'Fremder Text von Home Assistant';
    const results: unknown[] = [];
    for (const status of [400, 401, 403, 404, 500, 503]) {
      const ha = await standIn({ answer: () => ({ status }) });
      results.push(await sendHa(configOf(ha.url), MESSAGE, FAST), await listHaServices(accessOf(ha.url), FAST));
    }
    const target = await standIn();
    const redirecting = await standIn({ answer: () => ({ redirect: target.url }) });
    results.push(await sendHa(configOf(redirecting.url), MESSAGE, FAST));
    const tlsHa = await standIn({ tls: TEST_TLS.server });
    results.push(await sendHa(configOf(tlsHa.url), MESSAGE, FAST));
    // an https address on a plain port: the handshake fails with node's own text, which must not travel
    const plain = await standIn();
    results.push(await sendHa(configOf(plain.url.replace('http:', 'https:')), MESSAGE, FAST));
    for (const result of results) {
      const failure = (result as { failure?: Record<string, unknown> }).failure;
      expect(Object.keys(failure ?? {}).sort().filter((key) => key !== 'code' && key !== 'certificate')).toEqual([]);
      const text = JSON.stringify(result);
      expect(text).not.toContain(SECRET_WORDS);
      expect(text).not.toContain('answer of the stand-in');
      expect(text).not.toContain(TOKEN);
      expect(text).toMatch(/"code":"ha_[a-z_]+"/);
    }
  });
});
