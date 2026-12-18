import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { GoogleClientInputError, GoogleClientStore, parseGoogleClient } from './client-store.ts';

// The owner's Google client (client id and client secret) in secrets/google-client.json. Checking it at Google is
// not the store's work: the route of task 11 checks (checkClient) and decides about targets before it calls set().

/** The field an input error names; fails the test if `work` throws anything else or nothing. */
function fieldOf(work: () => unknown, ...values: string[]): string {
  try {
    work();
  } catch (err) {
    expect(err).toBeInstanceOf(GoogleClientInputError);
    const error = err as GoogleClientInputError;
    expect(error.message).toBe(`google client: invalid ${error.field}`);
    // The message never carries what was typed (only values long enough to be found by chance in none of it).
    for (const value of values) expect(`${error.message}\n${String(error)}\n${JSON.stringify(error)}`).not.toContain(value);
    return error.field;
  }
  throw new Error('expected a GoogleClientInputError');
}

describe('GoogleClientStore', () => {
  let dir: string;
  let file: string;
  let store: GoogleClientStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-google-client-'));
    file = path.join(dir, 'secrets', 'google-client.json');
    store = new GoogleClientStore(file);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stores the client in a private file and reads it back', () => {
    expect(store.get()).toBeNull();
    // Nothing is made on disk by reading.
    expect(fs.readdirSync(dir)).toEqual([]);
    store.set(TEST_CLIENT);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret });
    expect(store.get()).toEqual(TEST_CLIENT);
    // A new store on the same file reads the same: nothing lives in memory only.
    expect(new GoogleClientStore(file).get()).toEqual(TEST_CLIENT);
    // Replaced as a whole, no neighbour file left behind.
    const other = { clientId: TEST_CLIENT.clientId, clientSecret: 'GOCSPX-MadeUp-Secret-0006' };
    store.set(other);
    expect(store.get()).toEqual(other);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['google-client.json']);
    store.remove();
    expect(store.get()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    // Removing what is not there is no error.
    expect(() => store.remove()).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')('keeps the client 0600 in a folder 0700 (Linux)', () => {
    fs.mkdirSync(path.dirname(file), { mode: 0o755 });
    store.set(TEST_CLIENT);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('hands out no half client: a missing, unreadable or malformed file is no client', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const content of [
      '',
      'nonsense',
      '{"clientId":"123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com"',
      JSON.stringify({ clientId: TEST_CLIENT.clientId }),
      JSON.stringify({ clientSecret: TEST_CLIENT.clientSecret }),
      JSON.stringify({ clientId: 'abc', clientSecret: TEST_CLIENT.clientSecret }),
      JSON.stringify({ clientId: TEST_CLIENT.clientId, clientSecret: 'kurz' }),
      JSON.stringify({ clientId: TEST_CLIENT.clientId, clientSecret: 42 }),
      JSON.stringify([TEST_CLIENT]),
      'null',
    ]) {
      fs.writeFileSync(file, content);
      expect(store.get(), content).toBeNull();
    }
    // Written by hand with a line break at the end and an extra field: read as the two values.
    fs.writeFileSync(file, `${JSON.stringify({ ...TEST_CLIENT, note: 'x' })}\n`);
    expect(store.get()).toEqual(TEST_CLIENT);
    expect(Object.keys(store.get()!)).toEqual(['clientId', 'clientSecret']);
    // A folder where the file should be cannot be read.
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(store.get()).toBeNull();
  });

  it('stores nothing of a client of the wrong form and keeps the one it has', () => {
    store.set(TEST_CLIENT);
    const before = fs.readFileSync(file, 'utf8');
    expect(fieldOf(() => store.set({ clientId: 'abc', clientSecret: TEST_CLIENT.clientSecret }), TEST_CLIENT.clientSecret)).toBe('clientId');
    expect(fieldOf(() => store.set({ clientId: TEST_CLIENT.clientId, clientSecret: 'mit leerzeichen' }), 'mit leerzeichen')).toBe('clientSecret');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['google-client.json']);
  });
});

describe('parseGoogleClient', () => {
  it('checks the form of client id and secret', () => {
    expect(parseGoogleClient({ clientId: ` ${TEST_CLIENT.clientId} `, clientSecret: `\t${TEST_CLIENT.clientSecret}\n` })).toEqual(TEST_CLIENT);
    expect(fieldOf(() => parseGoogleClient({ clientId: 'abc', clientSecret: TEST_CLIENT.clientSecret }), TEST_CLIENT.clientSecret)).toBe('clientId');
    // A secret with a space, one of 9 and one of 101 characters.
    const wrong = ['GOCSPX-mit Leerzeichen', 'GOCSPX-12', `GOCSPX-${'x'.repeat(94)}`];
    expect(wrong.map((secret) => secret.length)).toEqual([22, 9, 101]);
    for (const secret of wrong) {
      expect(fieldOf(() => parseGoogleClient({ clientId: TEST_CLIENT.clientId, clientSecret: secret }), secret)).toBe('clientSecret');
    }
    // The bounds: 10 and 100 visible characters are taken, 9 and 101 not.
    expect(parseGoogleClient({ clientId: TEST_CLIENT.clientId, clientSecret: 'x'.repeat(10) }).clientSecret).toBe('x'.repeat(10));
    expect(parseGoogleClient({ clientId: TEST_CLIENT.clientId, clientSecret: '!'.repeat(100) }).clientSecret).toBe('!'.repeat(100));
    expect(fieldOf(() => parseGoogleClient({ clientId: TEST_CLIENT.clientId, clientSecret: 'x'.repeat(9) }))).toBe('clientSecret');
    expect(fieldOf(() => parseGoogleClient({ clientId: TEST_CLIENT.clientId, clientSecret: 'x'.repeat(101) }))).toBe('clientSecret');
  });

  it('checks the client id first and takes only text', () => {
    expect(fieldOf(() => parseGoogleClient({ clientId: 'abc', clientSecret: 'kurz' }))).toBe('clientId');
    for (const body of [null, undefined, 'text', 42, [TEST_CLIENT], {}]) expect(fieldOf(() => parseGoogleClient(body))).toBe('clientId');
    expect(fieldOf(() => parseGoogleClient({ clientId: TEST_CLIENT.clientId }))).toBe('clientSecret');
    expect(fieldOf(() => parseGoogleClient({ clientId: TEST_CLIENT.clientId, clientSecret: 1234567890123 }))).toBe('clientSecret');
    for (const id of [
      '12345-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com',
      '123456789012-ABCDEFGHIJKLMNOPQRSTUVWXYZ.apps.googleusercontent.com',
      '123456789012-abcdefghijklmnopqrs.apps.googleusercontent.com',
      '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com.evil.example',
      '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com\nx',
      '202264815644.apps.googleusercontent.com',
    ]) {
      expect(fieldOf(() => parseGoogleClient({ clientId: id, clientSecret: TEST_CLIENT.clientSecret }), TEST_CLIENT.clientSecret), id).toBe('clientId');
    }
    // Only the two values come back, nothing else of the body.
    expect(Object.keys(parseGoogleClient({ ...TEST_CLIENT, extra: 'x' }))).toEqual(['clientId', 'clientSecret']);
  });
});
