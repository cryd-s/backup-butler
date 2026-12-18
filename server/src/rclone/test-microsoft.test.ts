import { afterEach, describe, expect, it } from 'vitest';
import { type FakeMicrosoft, type FakeMicrosoftOptions, startFakeMicrosoft } from './test-microsoft.test-helper.ts';

// The stand-in for Microsoft on its own, without rclone: what it hands out and what it refuses. What rclone asks of it
// shows onedrive.int.test.ts.

let fake: FakeMicrosoft | null = null;

afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function start(options?: FakeMicrosoftOptions): Promise<FakeMicrosoft> {
  fake = await startFakeMicrosoft(options);
  return fake;
}

async function token(ms: FakeMicrosoft, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(ms.endpoints.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: 'b15665d9-eda6-4092-8539-0eec376afd59', ...form }).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function graph(ms: FakeMicrosoft, path: string, access: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${ms.endpoints.apiUrl}/v2.0${path}`, {
    ...init,
    headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('the stand-in for Microsoft', () => {
  it('issues a new access for the code GOOD and for a refresh token it gave out', async () => {
    const ms = await start();
    expect(ms.endpoints.authUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/authorize$/);
    expect(ms.endpoints.tokenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/token$/);
    expect(ms.endpoints.apiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/_api$/);

    const first = await token(ms, { grant_type: 'authorization_code', code: 'GOOD', redirect_uri: 'http://localhost:53682/' });
    expect(first).toEqual({
      status: 200,
      body: { token_type: 'Bearer', scope: 'Files.ReadWrite', expires_in: 3600, access_token: 'A1', refresh_token: 'R1' },
    });
    // A code is good once only, and only GOOD.
    expect(await token(ms, { grant_type: 'authorization_code', code: 'GOOD' })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await token(ms, { grant_type: 'authorization_code', code: 'OTHER' })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });

    // R0 is the refresh token of expiredOneDriveConfig; R1 the one just given out.
    expect(await token(ms, { grant_type: 'refresh_token', refresh_token: 'R0' })).toMatchObject({ status: 200, body: { access_token: 'A2', refresh_token: 'R2' } });
    expect(await token(ms, { grant_type: 'refresh_token', refresh_token: 'R1' })).toMatchObject({ status: 200, body: { access_token: 'A3', refresh_token: 'R3' } });
    expect(await token(ms, { grant_type: 'refresh_token', refresh_token: 'R9' })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(ms.tokenRequests).toEqual([
      { grant: 'authorization_code', refreshToken: null, code: 'GOOD' },
      { grant: 'authorization_code', refreshToken: null, code: 'GOOD' },
      { grant: 'authorization_code', refreshToken: null, code: 'OTHER' },
      { grant: 'refresh_token', refreshToken: 'R0', code: null },
      { grant: 'refresh_token', refreshToken: 'R1', code: null },
      { grant: 'refresh_token', refreshToken: 'R9', code: null },
    ]);

    // An access it gave out opens Graph; one it did not, never.
    expect((await graph(ms, '/me/drive', 'A3')).status).toBe(200);
    expect(await graph(ms, '/me/drive', 'A99')).toMatchObject({ status: 401, body: { error: { code: 'InvalidAuthenticationToken' } } });
  });

  it('takes only the newest refresh token when strict, and refuses every renewal when told to', async () => {
    const strict = await start({ mode: 'strict', expiresIn: 1 });
    expect(await token(strict, { grant_type: 'refresh_token', refresh_token: 'R0' })).toMatchObject({ status: 200, body: { refresh_token: 'R1', expires_in: 1 } });
    expect(await token(strict, { grant_type: 'refresh_token', refresh_token: 'R0' })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await token(strict, { grant_type: 'refresh_token', refresh_token: 'R1' })).toMatchObject({ status: 200, body: { refresh_token: 'R2' } });
    await strict.close();
    fake = null;

    for (const refuse of ['invalid_grant', 'interaction_required', 'invalid_client', 'unauthorized_client', 'temporarily_unavailable'] as const) {
      const ms = await start({ refuse });
      expect(await token(ms, { grant_type: 'refresh_token', refresh_token: 'R0' })).toMatchObject({ status: 400, body: { error: refuse } });
      expect(await token(ms, { grant_type: 'authorization_code', code: 'GOOD' })).toMatchObject({ status: 400, body: { error: refuse } });
      await ms.close();
      fake = null;
    }
  });

  it('answers Graph the way rclone asks it, and records each request', async () => {
    const ms = await start({
      drives: [{ id: 'abc123', driveType: 'personal', name: 'OneDrive' }, { id: 'lib456', driveType: 'documentLibrary', name: 'Dokumente' }],
      folders: { 'Unraid-Backup': [{ name: 'config', isDir: false }, { name: 'data', isDir: true }] },
    });
    const access = 'A0';
    expect((await graph(ms, '/me/drives', access)).body.value).toEqual([
      expect.objectContaining({ id: 'abc123', driveType: 'personal', name: 'OneDrive' }),
      expect.objectContaining({ id: 'lib456', driveType: 'documentLibrary', name: 'Dokumente' }),
    ]);
    expect((await graph(ms, '/me/drive', access)).body).toMatchObject({ id: 'abc123', driveType: 'personal' });
    expect((await graph(ms, '/drives/abc123', access)).body).toMatchObject({
      id: 'abc123', quota: { total: 5368709120, used: 1048576, remaining: 5367660544, deleted: 0 },
    });
    expect((await graph(ms, '/drives/lib456/root', access)).body).toMatchObject({
      id: 'ROOTID', folder: {}, parentReference: { driveId: 'lib456', driveType: 'documentLibrary' },
    });

    // A path below the root in both forms rclone 1.76.0 uses.
    const byRoot = await graph(ms, '/drives/abc123/root:/Unraid-Backup:', access);
    expect(byRoot).toMatchObject({ status: 200, body: { name: 'Unraid-Backup', folder: {} } });
    const folderId = byRoot.body.id as string;
    expect((await graph(ms, '/drives/abc123/items/ROOTID:/Unraid-Backup:', access)).body).toMatchObject({ id: folderId });
    expect((await graph(ms, `/drives/abc123/items/${folderId}:/data:`, access)).body).toMatchObject({ name: 'data', folder: {} });
    expect(await graph(ms, '/drives/abc123/root:/Fehlt:', access)).toMatchObject({ status: 404, body: { error: { code: 'itemNotFound' } } });
    expect(await graph(ms, '/drives/abc123/items/ROOTID:/Fehlt:', access)).toMatchObject({ status: 404, body: { error: { code: 'itemNotFound' } } });

    const children = await graph(ms, `/drives/abc123/items/${folderId}/children?$top=1000`, access);
    expect((children.body.value as { name: string }[]).map((item) => item.name).sort()).toEqual(['config', 'data']);

    const made = await graph(ms, '/drives/abc123/items/ROOTID/children', access, {
      method: 'POST', body: JSON.stringify({ name: 'Neu', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
    });
    expect(made).toMatchObject({ status: 201, body: { name: 'Neu', folder: {} } });
    expect((await graph(ms, '/drives/abc123/root:/Neu:', access)).status).toBe(200);
    expect(await graph(ms, '/drives/abc123/items/ROOTID/children', access, { method: 'POST', body: JSON.stringify({ name: 'Neu', folder: {} }) }))
      .toMatchObject({ status: 409 });

    expect((await graph(ms, '/gibt/es/nicht', access)).status).toBe(404);
    expect(ms.requests).toContain('GET /_api/v2.0/me/drives');
    expect(ms.requests).toContain('GET /_api/v2.0/drives/abc123/root:/Unraid-Backup:');
    expect(ms.requests).toContain('POST /_api/v2.0/drives/abc123/items/ROOTID/children');
  });

  it('refuses every access to Graph once the access is revoked', async () => {
    const ms = await start({ revoked: true });
    const issued = await token(ms, { grant_type: 'refresh_token', refresh_token: 'R0' });
    expect(issued.status).toBe(200);
    for (const access of ['A0', issued.body.access_token as string]) {
      expect(await graph(ms, '/drives/abc123/root', access)).toMatchObject({ status: 401, body: { error: { code: 'InvalidAuthenticationToken' } } });
    }
  });

  it('closes, so that nothing listens on its port any more', async () => {
    const ms = await start();
    const url = ms.endpoints.tokenUrl;
    await ms.close();
    fake = null;
    await expect(fetch(url, { method: 'POST' })).rejects.toThrow();
  });
});
