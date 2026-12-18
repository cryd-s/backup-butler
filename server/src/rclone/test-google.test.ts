import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, REMOTE } from './config.ts';
import { type FakeGoogle, type FakeGoogleOptions, googleDriveConfig, startFakeGoogle, TEST_CLIENT } from './test-google.test-helper.ts';

// The stand-in for Google on its own, without rclone: what it hands out, what it refuses, and that its proxy lets
// through only Google's two names, with the test certificate. What rclone and restic ask of it shows gdrive.int.test.ts.

let fakes: FakeGoogle[] = [];

afterEach(async () => {
  for (const fake of fakes) await fake.close();
  fakes = [];
});

async function start(options?: FakeGoogleOptions): Promise<FakeGoogle> {
  const fake = await startFakeGoogle(options);
  fakes.push(fake);
  return fake;
}

type Answer = { status: number; body: Record<string, unknown> };

async function post(url: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(form).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function deviceCode(fake: FakeGoogle, clientId = TEST_CLIENT.clientId): Promise<Answer> {
  return post(fake.endpoints.deviceCodeUrl, { client_id: clientId, scope: 'https://www.googleapis.com/auth/drive.file' });
}

function poll(fake: FakeGoogle, code: string, clientSecret = TEST_CLIENT.clientSecret): Promise<Answer> {
  return post(fake.endpoints.tokenUrl, {
    client_id: TEST_CLIENT.clientId, client_secret: clientSecret, device_code: code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
}

function renew(fake: FakeGoogle, refreshToken = 'R0', secret = TEST_CLIENT.clientSecret): Promise<Answer> {
  // As rclone asks: client id and secret by HTTP Basic (probe P1).
  const basic = Buffer.from(`${encodeURIComponent(TEST_CLIENT.clientId)}:${encodeURIComponent(secret)}`).toString('base64');
  return post(fake.endpoints.tokenUrl, { grant_type: 'refresh_token', refresh_token: refreshToken }, { authorization: `Basic ${basic}` });
}

/**
 * One request through the proxy: CONNECT to `target`, then TLS for `servername` trusting `ca` (none: the system's), then
 * `GET path` with `access`. Its status line and body, or what went wrong.
 */
function throughProxy(fake: FakeGoogle, target: string, path: string, access: string, ca?: Buffer): Promise<{ connect: number; status?: string; body?: string; error?: string }> {
  const proxy = new URL(fake.network.httpsProxy);
  return new Promise((resolve) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: 'CONNECT', path: target });
    req.on('error', (err) => resolve({ connect: 0, error: err.message }));
    req.on('connect', (res: http.IncomingMessage, socket: net.Socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        resolve({ connect: res.statusCode ?? 0 });
        return;
      }
      const secure = tls.connect({ socket, servername: target.split(':')[0]!, ...(ca === undefined ? {} : { ca }) });
      let text = '';
      secure.on('secureConnect', () => {
        secure.write(`GET ${path} HTTP/1.1\r\nHost: ${target.split(':')[0]}\r\nAuthorization: Bearer ${access}\r\nConnection: close\r\n\r\n`);
      });
      secure.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
      secure.on('error', (err) => resolve({ connect: 200, error: err.message }));
      secure.on('end', () => {
        const [head, body] = text.split('\r\n\r\n');
        resolve({ connect: 200, status: head?.split('\r\n')[0] ?? '', body: body ?? '' });
      });
    });
    req.end();
  });
}

describe('the stand-in for Google', () => {
  it('hands out a device code and a token after the pending answers', async () => {
    const fake = await start();
    expect(fake.endpoints.deviceCodeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/device\/code$/);
    expect(fake.endpoints.tokenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/token$/);
    expect(fake.network.httpsProxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(fake.network.caFile.replaceAll('\\', '/')).toMatch(/\/server\/src\/rclone\/test-google-certs\/ca\.pem$/);

    expect(await deviceCode(fake)).toEqual({
      status: 200,
      body: { device_code: 'DC1', user_code: 'WDJB-MJHT', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 },
    });
    // Its defaults: two answers pending, then the token.
    for (let i = 0; i < 2; i++) {
      expect(await poll(fake, 'DC1')).toEqual({ status: 428, body: { error: 'authorization_pending', error_description: 'Precondition Required' } });
    }
    expect(await poll(fake, 'DC1')).toEqual({
      status: 200,
      body: { access_token: 'A1', expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file', token_type: 'Bearer', refresh_token: 'R0' },
    });
    // A code is good once only.
    expect(await poll(fake, 'DC1')).toEqual({ status: 400, body: { error: 'invalid_grant', error_description: 'Malformed auth code.' } });
    expect(fake.tokenRequests).toHaveLength(4);
    expect(fake.tokenRequests[0]).toEqual({ grant: 'urn:ietf:params:oauth:grant-type:device_code', refreshToken: null, clientId: TEST_CLIENT.clientId, basic: false });
    const port = new URL(fake.endpoints.tokenUrl).port;
    expect(fake.requests).toEqual([`POST 127.0.0.1:${port}/device/code`, ...Array.from({ length: 4 }, () => `POST 127.0.0.1:${port}/token`)]);
  });

  it('ends a device code as it is told, and refuses a client it does not know', async () => {
    const ends = [
      ['denied', 403, { error: 'access_denied' }],
      ['expired', 400, { error: 'expired_token' }],
      ['no_scope', 200, { access_token: 'A1', refresh_token: 'R0', scope: 'openid' }],
    ] as const;
    for (const [end, status, body] of ends) {
      const fake = await start({ device: { pendingPolls: 0, end } });
      await deviceCode(fake);
      expect(await poll(fake, 'DC1'), end).toMatchObject({ status, body });
    }

    const slow = await start({ device: { pendingPolls: 1, end: 'slow_down_first' }, expiresInS: 1 });
    await deviceCode(slow);
    expect(await poll(slow, 'DC1')).toMatchObject({ status: 428, body: { error: 'authorization_pending' } });
    expect(await poll(slow, 'DC1')).toMatchObject({ status: 403, body: { error: 'slow_down' } });
    expect(await poll(slow, 'DC1')).toMatchObject({ status: 200, body: { access_token: 'A1', refresh_token: 'R0', expires_in: 1 } });

    const fake = await start();
    expect(await deviceCode(fake, '123456789012-andereandereandereandere0000.apps.googleusercontent.com'))
      .toEqual({ status: 401, body: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } });
    expect((await deviceCode(fake)).body.device_code).toBe('DC1');
    expect(await poll(fake, 'DC1', 'GOCSPX-Falsch000000000000')).toEqual({ status: 401, body: { error: 'invalid_client', error_description: 'Unauthorized' } });
    expect(await poll(fake, 'DC9')).toEqual({ status: 400, body: { error: 'invalid_grant', error_description: 'Malformed auth code.' } });

    const desktop = await start({ clientType: 'desktop' });
    expect(await deviceCode(desktop)).toEqual({ status: 401, body: { error: 'invalid_client', error_description: 'Invalid client type.' } });
  });

  it('renews with the refresh token it gave out, and refuses every renewal when told to', async () => {
    const fake = await start({ expiresInS: 1 });
    expect(await renew(fake)).toEqual({
      status: 200, body: { access_token: 'A1', expires_in: 1, scope: 'https://www.googleapis.com/auth/drive.file', token_type: 'Bearer' },
    });
    expect(await renew(fake, 'R9')).toEqual({ status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } });
    expect(await renew(fake, 'R0', 'GOCSPX-Falsch000000000000')).toEqual({ status: 401, body: { error: 'invalid_client', error_description: 'Unauthorized' } });
    expect(fake.tokenRequests.map((request) => [request.grant, request.refreshToken, request.clientId, request.basic])).toEqual([
      ['refresh_token', 'R0', TEST_CLIENT.clientId, true],
      ['refresh_token', 'R9', TEST_CLIENT.clientId, true],
      ['refresh_token', 'R0', TEST_CLIENT.clientId, true],
    ]);

    for (const [refuse, status] of [['invalid_grant', 400], ['invalid_client', 401], ['deleted_client', 401], ['unauthorized_client', 401]] as const) {
      const refusing = await start({ refuse });
      expect(await renew(refusing), refuse).toMatchObject({ status, body: { error: refuse } });
    }
  });

  it('lets through only CONNECT to the two names of Google, over TLS with the test certificate', async () => {
    const fake = await start();
    const ca = fs.readFileSync(fake.network.caFile);

    // A0 is the access of googleDriveConfig: the Drive API answers it.
    const about = await throughProxy(fake, 'www.googleapis.com:443', '/drive/v3/about', 'A0', ca);
    expect(about.status).toBe('HTTP/1.1 200 OK');
    expect(JSON.parse(about.body!)).toEqual({
      storageQuota: { limit: '16106127360', usage: '1048576', usageInDrive: '1048576', usageInDriveTrash: '0' },
    });
    expect((await throughProxy(fake, 'www.googleapis.com:443', '/drive/v3/about', 'A7', ca)).status).toBe('HTTP/1.1 401 Unauthorized');
    expect((await throughProxy(fake, 'oauth2.googleapis.com:443', '/token', 'A0', ca)).status).toBe('HTTP/1.1 404 Not Found');

    // Without the test certificate nothing trusts it.
    const untrusted = await throughProxy(fake, 'www.googleapis.com:443', '/drive/v3/about', 'A0');
    expect(untrusted.error).toBeDefined();
    expect(untrusted.status).toBeUndefined();

    // Another name or port: refused at the proxy.
    expect(await throughProxy(fake, 'example.com:443', '/', 'A0', ca)).toEqual({ connect: 403 });
    expect(await throughProxy(fake, 'www.googleapis.com:80', '/', 'A0', ca)).toEqual({ connect: 403 });

    expect(fake.requests).toEqual([
      'CONNECT www.googleapis.com:443', 'GET www.googleapis.com/drive/v3/about',
      'CONNECT www.googleapis.com:443', 'GET www.googleapis.com/drive/v3/about',
      'CONNECT oauth2.googleapis.com:443', 'GET oauth2.googleapis.com/token',
      'CONNECT www.googleapis.com:443',
      'CONNECT example.com:443',
      'CONNECT www.googleapis.com:80',
    ]);
  });

  it('answers a revoked access, a disabled API and a full quota as Google', async () => {
    const ca = fs.readFileSync((await start()).network.caFile);
    const revoked = await start({ revoked: true });
    const answer = await throughProxy(revoked, 'www.googleapis.com:443', '/drive/v3/about', 'A0', ca);
    expect(answer.status).toBe('HTTP/1.1 401 Unauthorized');
    expect(JSON.parse(answer.body!)).toMatchObject({ error: { code: 401, errors: [{ reason: 'authError' }] } });

    const disabled = await start({ apiDisabled: true });
    expect(JSON.parse((await throughProxy(disabled, 'www.googleapis.com:443', '/drive/v3/about', 'A0', ca)).body!))
      .toMatchObject({ error: { code: 403, errors: [{ reason: 'accessNotConfigured' }] } });

    const full = await start({ quota: { limit: 1000, usage: 1000 } });
    expect(JSON.parse((await throughProxy(full, 'www.googleapis.com:443', '/drive/v3/about', 'A0', ca)).body!))
      .toMatchObject({ storageQuota: { limit: '1000', usage: '1000' } });
  });

  it('writes the config file of a target as the app does', () => {
    const expired = parseConfig(googleDriveConfig())[REMOTE]!;
    expect(expired).toMatchObject({ type: 'drive', client_id: TEST_CLIENT.clientId, client_secret: TEST_CLIENT.clientSecret, scope: 'drive.file' });
    expect(JSON.parse(expired.token!)).toEqual({ access_token: 'A0', token_type: 'Bearer', refresh_token: 'R0', expiry: '2020-01-01T00:00:00Z' });
    const valid = JSON.parse(parseConfig(googleDriveConfig({ expired: false }))[REMOTE]!.token!) as { expiry: string };
    expect(new Date(valid.expiry).getTime()).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it('closes, so that nothing listens on its ports any more', async () => {
    const fake = await start();
    await fake.close();
    await fake.close();
    await expect(fetch(fake.endpoints.tokenUrl, { method: 'POST' })).rejects.toThrow();
    expect(await throughProxy(fake, 'www.googleapis.com:443', '/', 'A0')).toMatchObject({ connect: 0 });
  });
});
