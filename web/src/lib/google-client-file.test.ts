import { describe, expect, it } from 'vitest';
import { GOOGLE_FILE_MAX_BYTES, readGoogleClientFile } from './google-client-file.ts';

/** Made up, shaped as Google hands them out. */
const ID = 'X.apps.googleusercontent.com';
const SECRET = 'test-geheim-123';

describe('readGoogleClientFile', () => {
  it('reads client_id and client_secret under installed, under web and at the top', () => {
    const want = { clientId: ID, clientSecret: SECRET };
    expect(readGoogleClientFile(JSON.stringify({ installed: { client_id: ID, client_secret: SECRET, project_id: 'p' } }))).toEqual(want);
    expect(readGoogleClientFile(JSON.stringify({ web: { client_id: ID, client_secret: SECRET, redirect_uris: ['x'] } }))).toEqual(want);
    expect(readGoogleClientFile(JSON.stringify({ client_id: ID, client_secret: SECRET }))).toEqual(want);
  });

  it('not JSON is not_json; JSON without such an object is not_google; client_id without client_secret is no_secret', () => {
    expect(readGoogleClientFile('')).toEqual({ error: 'not_json' });
    expect(readGoogleClientFile('{"installed": ')).toEqual({ error: 'not_json' });
    expect(readGoogleClientFile('[]')).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile('"text"')).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile('null')).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile('{}')).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ installed: { project_id: 'p' } }))).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ installed: { client_id: 5, client_secret: SECRET } }))).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ installed: { client_id: ID } }))).toEqual({ error: 'no_secret' });
    expect(readGoogleClientFile(JSON.stringify({ installed: { client_id: ID, client_secret: '' } }))).toEqual({ error: 'no_secret' });
    expect(readGoogleClientFile(JSON.stringify({ installed: { client_id: ID, client_secret: 7 } }))).toEqual({ error: 'no_secret' });
  });

  it('two objects with client_id are not_google; other keys are never read', () => {
    expect(
      readGoogleClientFile(JSON.stringify({ installed: { client_id: ID, client_secret: SECRET }, web: { client_id: 'Y', client_secret: 'z' } })),
    ).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ client_id: ID, client_secret: SECRET, installed: { client_id: ID } }))).toEqual({
      error: 'not_google',
    });
    const answer = readGoogleClientFile(
      JSON.stringify({ installed: { client_id: ID, client_secret: SECRET, auth_uri: 'https://a', token_uri: 'https://b' } }),
    );
    expect(Object.keys(answer).sort()).toEqual(['clientId', 'clientSecret']);
  });

  it('the key file of a service account is not_google, with or without client_id, and nothing of it is kept', () => {
    const key = { type: 'service_account', project_id: 'p', private_key_id: 'k', private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n', client_email: 'a@p.iam.gserviceaccount.com' };
    expect(readGoogleClientFile(JSON.stringify(key))).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ ...key, client_id: '1234567890' }))).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ type: 'service_account', client_id: ID, client_secret: SECRET }))).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ client_id: ID, client_secret: SECRET, private_key: 'x' }))).toEqual({ error: 'not_google' });
    // Under one key, as the client itself.
    expect(readGoogleClientFile(JSON.stringify({ installed: { ...key, client_id: '1234567890' } }))).toEqual({ error: 'not_google' });
    expect(readGoogleClientFile(JSON.stringify({ installed: { type: 'service_account' } }))).toEqual({ error: 'not_google' });
  });

  it('names the limit the page checks before it reads', () => {
    expect(GOOGLE_FILE_MAX_BYTES).toBe(102400);
  });
});
