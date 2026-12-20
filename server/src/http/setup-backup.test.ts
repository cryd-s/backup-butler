import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testLimits } from '../limits.ts';
import { googleDriveConfig, TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { type TestApp, get, makeApp, post, signedIn } from './test-helpers.ts';

// Lets one test make the calculation itself fail; otherwise the real function runs.
const failing = vi.hoisted(() => ({ name: null as string | null }));
vi.mock('../auth/password.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../auth/password.ts')>();
  return {
    ...original,
    verifyPassword: (password: string, stored: string, onError?: (errorName: string) => void) => {
      if (failing.name === null) return original.verifyPassword(password, stored, onError);
      onError?.(failing.name);
      return Promise.resolve(false);
    },
  };
});

const KEY_FORMAT = /^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/;
const BACKUP_PASSWORD = 'mein-backup-passwort';
const ACCOUNT_PASSWORD = 'langes-passwort-1';

/** Every route of this task, with a body that a changing one would act on. */
const NEW_ROUTES = [
  ['POST', '/api/setup/backup-password'],
  ['POST', '/api/setup/emergency-key/confirm'],
  ['POST', '/api/setup/assistant/done'],
  ['POST', '/api/secrets/emergency-key'],
  ['GET', '/api/targets'],
  ['POST', '/api/targets'],
  ['DELETE', '/api/targets/irgendein-ziel'],
  ['GET', '/api/browse?root=shares'],
] as const;

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

beforeEach(async () => {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
});

afterEach(async () => {
  failing.name = null;
  await t.close();
});

const keyFile = () => path.join(t.configDir, 'secrets', 'emergency-key');

function setBackupPassword(password: unknown = BACKUP_PASSWORD) {
  return post(app, '/api/setup/backup-password', { password }, cookie);
}

function reveal(password: unknown, remoteAddress = '127.0.0.1') {
  return app.inject({
    method: 'POST',
    url: '/api/secrets/emergency-key',
    remoteAddress,
    headers: { 'x-ub-request': '1', cookie },
    payload: { password },
  });
}

async function state(withCookie = true) {
  return (await get(app, '/api/state', withCookie ? cookie : undefined)).json();
}

describe('guards', () => {
  it('needs a session for every new route', async () => {
    for (const [method, url] of NEW_ROUTES) {
      const res = await app.inject({
        method,
        url,
        headers: { 'x-ub-request': '1' },
        ...(method === 'POST' ? { payload: { password: ACCOUNT_PASSWORD, name: 'A', location: t.dataRoot } } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json(), `${method} ${url}`).toEqual({ error: { code: 'not_logged_in' } });
    }
    expect(t.secrets.hasBackupPassword()).toBe(false);
    expect(fs.existsSync(keyFile())).toBe(false);
  });

  it('refuses every new changing route without the request header, also with a session', async () => {
    for (const [method, url] of NEW_ROUTES.filter(([m]) => m !== 'GET')) {
      const res = await app.inject({
        method,
        url,
        headers: { cookie },
        ...(method === 'POST' ? { payload: { password: BACKUP_PASSWORD, name: 'A', location: t.dataRoot } } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json(), `${method} ${url}`).toEqual({ error: { code: 'missing_request_header' } });
    }
    expect(t.secrets.hasBackupPassword()).toBe(false);
    expect(fs.existsSync(keyFile())).toBe(false);
    expect(t.settings.get('emergency_key_confirmed')).toBeNull();
  });
});

describe('state', () => {
  it('reports the three new facts as false before anything is set up', async () => {
    expect(await state()).toMatchObject({
      loggedIn: true,
      backupPasswordSet: false,
      emergencyKeyConfirmed: false,
      firstTargetAdded: false,
    });
  });

  it('reports the facts only to a signed-in person', async () => {
    await setBackupPassword();
    await post(app, '/api/setup/emergency-key/confirm', undefined, cookie);
    t.settings.set('first_target_added', '1');
    expect(await state()).toMatchObject({ backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true });
    expect(await state(false)).toMatchObject({
      loggedIn: false,
      backupPasswordSet: false,
      emergencyKeyConfirmed: false,
      firstTargetAdded: false,
    });
  });
});

describe('backup password', () => {
  it('sets the backup password once and returns the emergency key', async () => {
    const res = await post(app, '/api/setup/backup-password', { password: 'mein-backup-passwort' }, cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json().emergencyKey).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect((await post(app, '/api/setup/backup-password', { password: 'ein-anderes-passwort' }, cookie)).json())
      .toEqual({ error: { code: 'backup_password_already_set' } });
    expect((await get(app, '/api/state', cookie)).json()).toMatchObject({ backupPasswordSet: true, emergencyKeyConfirmed: false });
    expect(fs.readFileSync(t.secrets.backupPasswordFile(), 'utf8')).toBe('mein-backup-passwort');
    expect(res.json()).toEqual({ emergencyKey: t.secrets.emergencyKey() });
  });

  it('answers a second request with 409', async () => {
    await setBackupPassword();
    const res = await setBackupPassword('ein-anderes-passwort');
    expect(res.statusCode).toBe(409);
  });

  it.each([
    ['9 characters', { password: '123456789' }],
    ['257 characters', { password: 'x'.repeat(257) }],
    ['a space at the start', { password: ' mein-backup-passwort' }],
    ['a line break inside', { password: 'mein-backup\npasswort' }],
    ['a number', { password: 12345678901 }],
    ['nothing', {}],
  ])('names the field of a backup password with %s and creates no key', async (_, body) => {
    const res = await post(app, '/api/setup/backup-password', body, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'password' } });
    expect(t.secrets.hasBackupPassword()).toBe(false);
    expect(fs.existsSync(keyFile())).toBe(false);
  });

  it('names the field of a short backup password', async () => {
    const res = await setBackupPassword('123456789');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'password' } });
  });

  it('names the field when the body holds no object', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/backup-password',
      headers: { 'x-ub-request': '1', 'content-type': 'application/json', cookie },
      payload: '"mein-backup-passwort"',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'password' } });
  });

  it('creates no emergency key when the backup password is set already', async () => {
    t.secrets.setBackupPassword('schon-gesetzt-1');
    fs.rmSync(keyFile());
    const res = await setBackupPassword();
    expect(res.json()).toEqual({ error: { code: 'backup_password_already_set' } });
    expect(fs.existsSync(keyFile())).toBe(false);
  });

  it('sets no backup password when the emergency key cannot be made, and names neither file nor content', async () => {
    fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
    fs.writeFileSync(keyFile(), 'kaputt');
    const res = await setBackupPassword();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error' } });
    expect(t.secrets.hasBackupPassword()).toBe(false);
    expect(t.lines).toEqual(['Unerwarteter Fehler bei POST /api/setup/backup-password: Error']);
  });

  it('hands out the key that was made before the backup password could be stored', async () => {
    // As if storing the password had failed after the key was made: the next try shows that key.
    const key = t.secrets.emergencyKey();
    const res = await setBackupPassword();
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ emergencyKey: key });
  });
});

describe('emergency key confirmation', () => {
  it('remembers that the key was saved', async () => {
    const early = await post(app, '/api/setup/emergency-key/confirm', undefined, cookie);
    expect(early.statusCode).toBe(409);
    expect(early.json()).toEqual({ error: { code: 'backup_password_required' } });
    expect(await state()).toMatchObject({ emergencyKeyConfirmed: false });

    await setBackupPassword();
    // The page sends an empty object.
    const res = await post(app, '/api/setup/emergency-key/confirm', {}, cookie);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await state()).toMatchObject({ emergencyKeyConfirmed: true });
    expect(t.settings.get('emergency_key_confirmed')).not.toBeNull();

    expect((await post(app, '/api/setup/emergency-key/confirm', undefined, cookie)).statusCode).toBe(204);
  });
});

// The assistant of the first start (20.12.2026): destinations, what goes where, the schedule of each destination.
describe('the setup assistant', () => {
  const confirm = () => post(app, '/api/setup/emergency-key/confirm', {}, cookie);
  const done = () => post(app, '/api/setup/assistant/done', {}, cookie);

  it('is open from the confirmed key on, also after the first destination, until its route closes it', async () => {
    expect(await state()).toMatchObject({ assistantOpen: false });
    await setBackupPassword();
    expect(await state()).toMatchObject({ assistantOpen: false });
    expect((await confirm()).statusCode).toBe(204);
    expect(await state()).toMatchObject({ assistantOpen: true, firstTargetAdded: false });
    // Only a signed-in person learns of it.
    expect(await state(false)).toMatchObject({ assistantOpen: false });

    t.targets.add({ name: 'Platte', kind: 'local', location: `${t.dataRoot}/ziel`, repoId: 'p'.repeat(64) });
    t.settings.set('first_target_added', '1');
    expect(await state()).toMatchObject({ assistantOpen: true, firstTargetAdded: true });

    const res = await done();
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await state()).toMatchObject({ assistantOpen: false, firstTargetAdded: true });
    // Closing what is closed is no error.
    expect((await done()).statusCode).toBe(204);
    expect(await state()).toMatchObject({ assistantOpen: false });
  });

  it('a second confirmation of the key does not open it again', async () => {
    await setBackupPassword();
    await confirm();
    await done();
    expect((await confirm()).statusCode).toBe(204);
    expect(await state()).toMatchObject({ assistantOpen: false, emergencyKeyConfirmed: true });
  });

  it('never opens for an installation that has a destination already', async () => {
    // As an installation set up before the assistant existed: key confirmed, a destination, no marker.
    await setBackupPassword();
    t.settings.set('emergency_key_confirmed', '1');
    t.targets.add({ name: 'Platte', kind: 'local', location: `${t.dataRoot}/ziel`, repoId: 'p'.repeat(64) });
    t.settings.set('first_target_added', '1');
    expect(await state()).toMatchObject({ assistantOpen: false });
    await confirm();
    expect(await state()).toMatchObject({ assistantOpen: false });
  });

  it('does not open when the key is confirmed while a destination exists', async () => {
    await setBackupPassword();
    t.targets.add({ name: 'Platte', kind: 'local', location: `${t.dataRoot}/ziel`, repoId: 'p'.repeat(64) });
    await confirm();
    expect(await state()).toMatchObject({ assistantOpen: false, emergencyKeyConfirmed: true });
  });

  it('closing it before it was ever open changes nothing', async () => {
    expect((await done()).statusCode).toBe(204);
    expect(await state()).toMatchObject({ assistantOpen: false, emergencyKeyConfirmed: false });
    expect(t.settings.get('setup_assistant_open')).toBeNull();
  });
});

describe('showing the emergency key again', () => {
  it('refuses before there is a backup password and makes no key', async () => {
    const res = await reveal(ACCOUNT_PASSWORD);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'backup_password_required' } });
    expect(fs.existsSync(keyFile())).toBe(false);
  });

  describe('with a backup password', () => {
    let key: string;

    beforeEach(async () => {
      key = (await setBackupPassword()).json().emergencyKey;
    });

    it('shows the emergency key again only for the account password', async () => {
      const wrong = await post(app, '/api/secrets/emergency-key', { password: 'falsch-falsch-1' }, cookie);
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json()).toEqual({ error: { code: 'bad_credentials' } });
      const right = await post(app, '/api/secrets/emergency-key', { password: 'langes-passwort-1' }, cookie);
      expect(right.statusCode).toBe(200);
      expect(right.json().emergencyKey).toBe(key);
      // No target yet: the list of where they are is empty.
      expect(right.json()).toEqual({ emergencyKey: key, targets: [], emergencyFile: expect.objectContaining({ targets: [] }) });
    });

    it('reveals the emergency key with what each target needs, without passwords', async () => {
      t.targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disk1/backup', repoId: 'a'.repeat(64) });
      t.targets.add({ name: 'USB-Platte', kind: 'usb', location: '/mnt/disks/usb/backup', repoId: 'c'.repeat(64) });
      const box = t.targets.add({
        name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64), uploadLimitMbit: 20,
        settings: { host: 'u123456-sub1.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
      });
      const sftpTarget = t.targets.add({
        name: 'SFTP', kind: 'sftp', repoId: 'd'.repeat(64),
        settings: { host: 'nas.example.org', port: 2222, user: 'sicher', path: 'a/b', auth: 'password' },
      });
      // Secrets that are on disk for the targets are no part of the answer.
      const targetSecrets = new TargetSecrets(t.configDir);
      // A target over the internet has its host keys; without them there would be no emergency file.
      targetSecrets.write(box.id, 'known_hosts', '[u123456-sub1.your-storagebox.de]:23 ssh-ed25519 AAAAhost');
      targetSecrets.write(sftpTarget.id, 'known_hosts', '[nas.example.org]:2222 ssh-ed25519 AAAAhost');
      targetSecrets.write(box.id, 'rclone.conf', '[ziel]\ntype = sftp\npass = verschleiert-123');
      targetSecrets.write(box.id, 'ssh-key', 'PRIVATER-SCHLUESSEL');
      const res = await post(app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        emergencyKey: key,
        emergencyFile: expect.any(Object),
        targets: [
          { name: 'Lokale Platte', kind: 'local', path: '/mnt/disk1/backup' },
          { name: 'USB-Platte', kind: 'usb', path: '/mnt/disks/usb/backup' },
          {
            name: 'Storage Box', kind: 'storagebox', host: 'u123456-sub1.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup',
            auth: 'key',
          },
          { name: 'SFTP', kind: 'sftp', host: 'nas.example.org', port: 2222, user: 'sicher', path: 'a/b', auth: 'password' },
        ],
      });
      // The way of the login is no secret (its value names it); apart from it nothing speaks of a password.
      const answer = res.json() as { emergencyKey: string; targets: Record<string, unknown>[] };
      const withoutLogin = JSON.stringify({ ...answer, targets: answer.targets.map(({ auth: _auth, ...rest }) => rest) });
      for (const word of ['verschleiert', 'PRIVATER', 'pass', 'password', 'auth']) expect(withoutLogin, word).not.toContain(word);
      for (const word of ['verschleiert', 'PRIVATER']) expect(res.body, word).not.toContain(word);
    });

    it('puts no secret into the emergency file', async () => {
      const obscured = 'verschleiertesPasswortXyz789';
      const privateKeyWords = ['AAAAprivaterSchluesselTeilEins', 'zweiterGeheimerTeilQrst', 'drittesStueckPrivat42'];
      const privateKey = `-----BEGIN OPENSSH PRIVATE KEY-----\n${privateKeyWords.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
      const hostLine = '[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';
      t.targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disk1/backup', repoId: 'a'.repeat(64) });
      const box = t.targets.add({
        name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
        settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'password' },
      });
      const sftp = t.targets.add({
        name: 'SFTP', kind: 'sftp', repoId: 'd'.repeat(64),
        settings: { host: 'nas.example.org', port: 2222, user: 'sicher', path: 'a/b', auth: 'key' },
      });
      const targetSecrets = new TargetSecrets(t.configDir);
      targetSecrets.write(box.id, 'known_hosts', `# von ssh-keyscan\n${hostLine}\n\n`);
      targetSecrets.write(box.id, 'rclone.conf', `[ziel]\ntype = sftp\nuser = u123456-sub1\npass = ${obscured}\n`);
      targetSecrets.write(box.id, 'ssh-key', privateKey);
      targetSecrets.write(box.id, 'ssh-key.pub', 'ssh-ed25519 AAAAoeffentlicherSchluesselXyz app\n');
      targetSecrets.write(sftp.id, 'known_hosts', '[nas.example.org]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnderer\n');
      targetSecrets.write(sftp.id, 'ssh-key', privateKey);
      const res = await post(app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, cookie);
      expect(res.statusCode).toBe(200);
      const file = res.json().emergencyFile as { targets: Record<string, unknown>[] };
      // What it does hold: the host keys as lines, without the comment and the empty lines.
      expect(file.targets[1]).toMatchObject({ kind: 'storagebox', knownHosts: [hostLine] });
      // The whole file as text against every secret this test set up (whole values, the key also word by word)
      // and the markers of such files; not against a list of field names.
      const json = JSON.stringify(file);
      const secrets = [
        BACKUP_PASSWORD, key, ACCOUNT_PASSWORD, obscured, privateKey.trim(), ...privateKeyWords,
        'pass =', 'BEGIN OPENSSH', 'PRIVATE KEY', 'RESTIC_PASSWORD', 'AAAAoeffentlicherSchluesselXyz',
      ];
      for (const secret of secrets) expect(json, secret).not.toContain(secret);
      // Only these fields at the top, and only the listed ones per target.
      expect(Object.keys(file).sort()).toEqual(['appVersion', 'createdAt', 'format', 'targets', 'version']);
      const allowed = ['name', 'kind', 'repoId', 'path', 'host', 'port', 'user', 'knownHosts'];
      for (const entry of file.targets) for (const field of Object.keys(entry)) expect(allowed, field).toContain(field);
    });

    describe('the emergency file when a known_hosts cannot be had', () => {
      /** A Storage Box that has host keys on disk, in an app of its own whose file accesses may take 1 ms. */
      async function withBox(readKnownHosts: (original: typeof fsp.readFile) => (...args: Parameters<typeof fsp.readFile>) => Promise<unknown>) {
        const other = makeApp({ limits: testLimits({ fileAccessMs: 1 }) });
        const otherCookie = await signedIn(other.app);
        const otherKey = (await post(other.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, otherCookie)).json().emergencyKey as string;
        other.targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disk1/backup', repoId: 'a'.repeat(64) });
        const box = other.targets.add({
          name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
          settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u1-sub1', path: 'unraid-backup', auth: 'key' },
        });
        new TargetSecrets(other.configDir).write(box.id, 'known_hosts', '[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAhost\n');
        const original = fsp.readFile.bind(fsp);
        const replacement = readKnownHosts(original);
        vi.spyOn(fsp, 'readFile').mockImplementation(((...args: Parameters<typeof fsp.readFile>) =>
          String(args[0]).endsWith('known_hosts') ? replacement(...args) : original(...args)) as typeof fsp.readFile);
        const res = await post(other.app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, otherCookie);
        return { res, key: otherKey, other };
      }

      function expectKeyWithoutFile(res: Awaited<ReturnType<typeof withBox>>['res'], key: string) {
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
          emergencyKey: key,
          targets: [
            { name: 'Lokale Platte', kind: 'local', path: '/mnt/disk1/backup' },
            {
              name: 'Storage Box', kind: 'storagebox', host: 'u123456.your-storagebox.de', port: 23, user: 'u1-sub1', path: 'unraid-backup',
              auth: 'key',
            },
          ],
          emergencyFileUnavailable: true,
        });
      }

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it('answers the key without the file and with the flag when the read does not come back in time', async () => {
        const { res, key, other } = await withBox(() => () => new Promise(() => undefined));
        try {
          expectKeyWithoutFile(res, key);
          expect(other.lines).toEqual(['POST /api/secrets/emergency-key: Notfalldatei nicht erstellt (TimeLimitError)']);
        } finally {
          await other.close();
        }
      });

      it('answers the key without the file and with the flag when the read fails', async () => {
        const { res, key, other } = await withBox(() => () => Promise.reject(Object.assign(new Error('EACCES: /geheimer/pfad'), { code: 'EACCES' })));
        try {
          expectKeyWithoutFile(res, key);
          // The name of the error only: no path, no message.
          expect(other.lines).toEqual(['POST /api/secrets/emergency-key: Notfalldatei nicht erstellt (Error)']);
        } finally {
          await other.close();
        }
      });

      it('answers the key without the file and with the flag when a Storage Box has no known_hosts', async () => {
        const { res, key, other } = await withBox(() => () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
        try {
          expectKeyWithoutFile(res, key);
        } finally {
          await other.close();
        }
      });
    });

    it('answers client id and secret of a Google Drive target only in the emergency file', async () => {
      t.targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disk1/backup', repoId: 'a'.repeat(64) });
      const google = t.targets.add({ name: 'Google Drive', kind: 'gdrive', repoId: 'f'.repeat(64), settings: { path: 'Unraid-Backup' }, signin: 'ok' });
      // The target's own file holds a sign-in (A0, R0): nothing of it goes anywhere.
      new TargetSecrets(t.configDir).write(google.id, 'rclone.conf', googleDriveConfig());
      t.googleClients.set(TEST_CLIENT);

      // Only for the account password (with the session and the request header of every route): a wrong one gets nothing.
      const wrong = await post(app, '/api/secrets/emergency-key', { password: 'falsch-falsch-1' }, cookie);
      expect(wrong.statusCode).toBe(401);
      expect(wrong.body).not.toContain(TEST_CLIENT.clientSecret);

      const res = await post(app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, cookie);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { targets: Record<string, unknown>[]; emergencyFile: { targets: Record<string, unknown>[] } };
      // „Was du im Notfall brauchst“: the client id, never the secret (F4).
      expect(body.targets).toEqual([
        { name: 'Lokale Platte', kind: 'local', path: '/mnt/disk1/backup' },
        { name: 'Google Drive', kind: 'gdrive', path: 'Unraid-Backup', clientId: TEST_CLIENT.clientId },
      ]);
      // The emergency file: both (Spec G18), and nothing of the target's file.
      expect(body.emergencyFile.targets[1]).toEqual({
        name: 'Google Drive', kind: 'gdrive', repoId: 'f'.repeat(64), path: 'Unraid-Backup',
        clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret,
      });
      // The secret stands in the answer exactly once: in the emergency file.
      expect(res.body.split(TEST_CLIENT.clientSecret)).toHaveLength(2);
      expect(JSON.stringify({ ...body, emergencyFile: undefined })).not.toContain(TEST_CLIENT.clientSecret);
      // Quoted, as the token line holds them: the emergency key's own letters and digits could hold A0 or R0 by chance.
      for (const word of ['token', '"A0"', '"R0"']) expect(res.body, word).not.toContain(word);
      expect(t.lines.join('\n')).not.toContain(TEST_CLIENT.clientSecret);

      // Without a stored client: neither field, in the list or in the file.
      t.googleClients.remove();
      const without = (await post(app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, cookie)).json() as typeof body;
      expect(without.targets[1]).toEqual({ name: 'Google Drive', kind: 'gdrive', path: 'Unraid-Backup' });
      expect(without.emergencyFile.targets[1]).toEqual({ name: 'Google Drive', kind: 'gdrive', repoId: 'f'.repeat(64), path: 'Unraid-Backup' });
    });

    it('answers the file and no flag in the normal case', async () => {
      const box = t.targets.add({
        name: 'Storage Box', kind: 'storagebox', repoId: 'b'.repeat(64),
        settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u1-sub1', path: 'unraid-backup', auth: 'key' },
      });
      new TargetSecrets(t.configDir).write(box.id, 'known_hosts', '[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAhost\n');
      const body = (await post(app, '/api/secrets/emergency-key', { password: ACCOUNT_PASSWORD }, cookie)).json();
      expect(body.emergencyFile.targets[0].knownHosts).toEqual(['[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAhost']);
      expect(body).not.toHaveProperty('emergencyFileUnavailable');
    });

    it('does not put the targets into the answer that sets the backup password', async () => {
      // There is no backup password yet in a fresh app; only the answer of the first call is looked at.
      const fresh = makeApp();
      try {
        const freshCookie = await signedIn(fresh.app);
        fresh.targets.add({ name: 'Lokale Platte', kind: 'local', location: '/mnt/disk1/backup', repoId: 'a'.repeat(64) });
        const res = await post(fresh.app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, freshCookie);
        expect(res.json()).toEqual({ emergencyKey: expect.any(String) });
      } finally {
        await fresh.close();
      }
    });

    it('answers the backup password and malformed input like a wrong password', async () => {
      for (const password of [BACKUP_PASSWORD, undefined, 7, 'kurz', 'x'.repeat(257)]) {
        const res = await reveal(password);
        expect(res.statusCode, String(password)).toBe(401);
        expect(res.json()).toEqual({ error: { code: 'bad_credentials' } });
      }
    });

    it('logs a failed attempt with the address only', async () => {
      await reveal('falsch-falsch-1', '10.0.0.7');
      expect(t.lines).toEqual(['Fehlgeschlagener Abruf des Notfallschlüssels von 10.0.0.7']);
    });

    it('slows down guessing at the emergency key like the login', async () => {
      for (let i = 0; i < 5; i++) expect((await reveal('falsch-falsch-1')).statusCode).toBe(401);
      const res = await reveal(ACCOUNT_PASSWORD);
      expect(res.statusCode).toBe(429);
      expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
      expect(res.headers['retry-after']).toBe('30');
    });

    it('counts in the throttle of the login, for the address', async () => {
      for (let i = 0; i < 4; i++) await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
      expect((await reveal('falsch-falsch-1')).statusCode).toBe(401);
      expect(t.ipThrottle.check('ip:127.0.0.1')).toEqual({ allowed: false, retryAfterSeconds: 30 });
      const login = await post(app, '/api/login', { username: 'chef', password: ACCOUNT_PASSWORD });
      expect(login.statusCode).toBe(429);
      expect((await reveal(ACCOUNT_PASSWORD)).statusCode).toBe(429);
    });

    it('counts in the throttle of the login, for all addresses together', async () => {
      // Too short to reach scrypt, so the loop stays fast; it counts like a wrong password.
      for (let i = 1; i <= 20; i++) expect((await reveal('kurz', `10.0.0.${i}`)).statusCode).toBe(401);
      const res = await app.inject({
        method: 'POST',
        url: '/api/login',
        remoteAddress: '10.0.1.1',
        headers: { 'x-ub-request': '1' },
        payload: { username: 'chef', password: ACCOUNT_PASSWORD },
      });
      expect(res.statusCode).toBe(429);
      expect(res.json()).toEqual({ error: { code: 'too_many_attempts', retryAfterSeconds: 30 } });
    });

    it('starts counting afresh after the right password, like the login', async () => {
      for (let i = 0; i < 4; i++) await reveal('falsch-falsch-1');
      expect((await reveal(ACCOUNT_PASSWORD)).statusCode).toBe(200);
      for (let i = 0; i < 4; i++) await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
      expect((await post(app, '/api/login', { username: 'chef', password: ACCOUNT_PASSWORD })).statusCode).toBe(200);
    });

    it('logs a password check that could not run, also for the emergency key', async () => {
      failing.name = 'RangeError';
      const res = await reveal(ACCOUNT_PASSWORD);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'bad_credentials' } });
      expect(t.lines).toEqual([
        'Passwortprüfung nicht möglich: RangeError',
        'Fehlgeschlagener Abruf des Notfallschlüssels von 127.0.0.1',
      ]);
    });

    it('makes no new key when the key file is gone, and counts the right password as right', async () => {
      for (let i = 0; i < 4; i++) await reveal('falsch-falsch-1');
      fs.rmSync(keyFile());
      const res = await reveal(ACCOUNT_PASSWORD);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'emergency_key_missing' } });
      expect(fs.existsSync(keyFile())).toBe(false);
      const lines = t.lines.slice(4);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('POST /api/secrets/emergency-key');
      expect(lines[0]).toContain(keyFile());
      expect(lines[0]).not.toContain(key);
      // Not charged as a failure, and it cleared the four before: four more still leave the login open.
      for (let i = 0; i < 4; i++) await post(app, '/api/login', { username: 'chef', password: 'falsches-passwort' });
      expect((await post(app, '/api/login', { username: 'chef', password: ACCOUNT_PASSWORD })).statusCode).toBe(200);
    });

    // Etappe 8, Runde 1: so that the page offers „Schlüssel vom Ausdruck zurücklegen"; the file stays. Etappe 10
    // (Design 3): with a code of its own, emergency_key_damaged.
    it('answers a damaged key file with emergency_key_damaged and does not name the file', async () => {
      fs.writeFileSync(keyFile(), 'kaputt');
      const res = await reveal(ACCOUNT_PASSWORD);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'emergency_key_damaged' } });
      expect(t.lines).toEqual(['POST /api/secrets/emergency-key abgelehnt: Die Datei mit dem Notfallschlüssel ist beschädigt.']);
      expect(fs.readFileSync(keyFile(), 'utf8')).toBe('kaputt');
    });
  });
});

describe('secrets', () => {
  it('never logs the emergency key or the backup password', async () => {
    const key = (await setBackupPassword()).json().emergencyKey as string;
    await setBackupPassword('ein-anderes-passwort');
    await reveal('falsch-falsch-1');
    await reveal(ACCOUNT_PASSWORD);
    failing.name = 'RangeError';
    await reveal(ACCOUNT_PASSWORD);
    failing.name = null;
    await post(app, '/api/setup/emergency-key/confirm', undefined, cookie);
    for (const [url, payload] of [
      ['/api/setup/backup-password', '{"password":"kaputtes-backup-passwort"'],
      ['/api/secrets/emergency-key', `{"password":"${ACCOUNT_PASSWORD}"`],
    ] as const) {
      await app.inject({
        method: 'POST',
        url,
        headers: { 'x-ub-request': '1', 'content-type': 'application/json', cookie },
        payload,
      });
    }
    fs.writeFileSync(keyFile(), `${key}-kaputt`);
    await reveal(ACCOUNT_PASSWORD);

    const all = t.lines.join('\n');
    expect(t.lines.length).toBeGreaterThan(0);
    for (const secret of [key, BACKUP_PASSWORD, 'ein-anderes-passwort', 'kaputtes-backup-passwort', ACCOUNT_PASSWORD, 'falsch-falsch-1']) {
      expect(all).not.toContain(secret);
    }
  });

  it('shows the emergency key in no other answer', async () => {
    const key = (await setBackupPassword()).json().emergencyKey as string;
    expect(key).toMatch(KEY_FORMAT);
    const answers = [
      await get(app, '/api/state', cookie),
      await setBackupPassword('ein-anderes-passwort'),
      await post(app, '/api/setup/emergency-key/confirm', undefined, cookie),
      await reveal('falsch-falsch-1'),
      await get(app, '/api/targets', cookie),
      await get(app, '/api/browse?root=data', cookie),
    ];
    for (const res of answers) expect(res.body).not.toContain(key);
  });
});
