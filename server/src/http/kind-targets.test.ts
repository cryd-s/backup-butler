import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RcloneError, type RcloneClient } from '../rclone/client.ts';
import { ResticError, type ResticClient } from '../restic/client.ts';
import { handlerOf } from '../targets/kind-handler.ts';
import { TargetError } from '../targets/service.ts';
import { del, get, makeApp, post, signedIn, type TestApp } from './test-helpers.ts';

// The foundation of "Ziele außerhalb, Teil 4": while the handlers of usb, nas and s3 are not offered, the app answers
// for them exactly as before (Review Focus 5).

let t: TestApp | undefined;
let app: FastifyInstance;
let cookie: string;

async function open(): Promise<TestApp> {
  const opened = makeApp();
  t = opened;
  app = opened.app;
  cookie = await signedIn(app);
  return opened;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

/** What each new kind's form would send; every field filled, so that only the kind can be refused. */
const BODIES = {
  usb: { kind: 'usb', name: 'USB-Platte', location: '/mnt/disks/usb/backup' },
  nas: { kind: 'nas', name: 'NAS', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: 'ein-langes-erfundenes-passwort-1', path: 'unraid-backup' },
  s3: {
    kind: 's3', name: 'S3', provider: 'other', endpoint: 's3.example.test', bucket: 'backup', accessKeyId: 'ERFUNDENEKENNUNG0001',
    secretAccessKey: 'ein-langer-erfundener-geheimer-teil-0001', path: 'unraid-backup', uploadLimitMbit: null,
  },
} as const;

describe('the kinds of part 4 while they are not offered', () => {
  it('s3 is offered', async () => {
    // usb, nas and s3 are offered since their slices (kinds/usb.test.ts, kinds/nas.test.ts, kinds/s3.test.ts).
    expect(handlerOf('s3')).toMatchObject({ kind: 's3', offered: true });
    const t = await open();
    const testKind = vi.spyOn(t.targetService, 'testKind').mockResolvedValue({ ok: false, code: 's3_bucket_missing' });
    const addKind = vi.spyOn(t.targetService, 'addKind').mockRejectedValue(new TargetError('s3_key_refused'));
    const addRemote = vi.spyOn(t.targetService, 'addRemote');

    const tested = await post(app, '/api/targets/test', BODIES.s3, cookie);
    expect(tested.statusCode).toBe(409);
    expect(tested.json()).toEqual({ error: { code: 's3_bucket_missing' } });
    expect(testKind).toHaveBeenCalledExactlyOnceWith('s3', BODIES.s3);

    const added = await post(app, '/api/targets', BODIES.s3, cookie);
    expect(added.statusCode).toBe(409);
    expect(added.json()).toEqual({ error: { code: 's3_key_refused' } });
    expect(addKind).toHaveBeenCalledExactlyOnceWith('s3', BODIES.s3);
    expect(addRemote).not.toHaveBeenCalled();
    expect(t.targets.list()).toEqual([]);
  });

  it.each(['usb'] as const)('POST /api/targets/test with %s answers invalid_input at kind and tests nothing', async (kind) => {
    const t = await open();
    const testConnection = vi.spyOn(t.targetService, 'testConnection');
    const res = await post(app, '/api/targets/test', BODIES[kind], cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'kind' } });
    expect(testConnection).not.toHaveBeenCalled();
  });

  it('answers no value that was sent: neither the password nor the key', async () => {
    const t = await open();
    for (const kind of ['nas', 's3'] as const) {
      for (const route of ['/api/targets', '/api/targets/test']) {
        const text = (await post(app, route, BODIES[kind], cookie)).body;
        expect(text).not.toContain('ein-lange');
        expect(text).not.toContain('ERFUNDENEKENNUNG0001');
      }
    }
    expect(t.lines.join('\n')).not.toContain('ein-lange');
  });

  it('lists a stored USB-Platte as a local folder was, with missedAt null, and the other kinds without it', async () => {
    const t = await open();
    const disk = t.targets.add({ name: 'USB-Platte', kind: 'usb', location: '/mnt/disks/usb/backup', repoId: 'c'.repeat(64) });
    const nas = t.targets.add({
      name: 'NAS', kind: 'nas', repoId: 'd'.repeat(64),
      settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    const views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    const of = (id: string) => views.find((view) => view.id === id)!;
    // The folder is not there: not reachable, as before.
    expect(of(disk.id)).toMatchObject({ kind: 'usb', place: '/mnt/disks/usb/backup', reachable: false, takesUploadLimit: false, missedAt: null });
    // A NAS that does not answer is not reachable; its place is as the Explorer writes it (the slice NAS).
    expect(of(nas.id)).toMatchObject({ kind: 'nas', place: '\\\\nas.fritz.box\\backup\\unraid-backup', reachable: false, takesUploadLimit: false });
    expect(of(nas.id)).not.toHaveProperty('missedAt');
    expect(of(nas.id)).not.toHaveProperty('signin');
  });

  it('removes a stored target of each kind as any other', async () => {
    const t = await open();
    const disk = t.targets.add({ name: 'USB-Platte', kind: 'usb', location: '/mnt/disks/usb/backup', repoId: 'c'.repeat(64) });
    const bucket = t.targets.add({
      name: 'S3', kind: 's3', repoId: 'e'.repeat(64),
      settings: { provider: 'other', endpoint: 's3.example.test', region: 'us-east-1', bucket: 'backup', path: 'unraid-backup', bucketLookup: 'auto' },
    });
    expect((await del(app, `/api/targets/${disk.id}`, cookie)).statusCode).toBe(204);
    expect((await del(app, `/api/targets/${bucket.id}`, cookie)).statusCode).toBe(204);
    expect(t.targets.list()).toEqual([]);
  });
});

// Etappe 10 (Design 1.1): a NAS or PC without login sends guest: true and neither user nor password.
describe('a NAS without login', () => {
  const { user: _user, password: _password, ...withoutLogin } = BODIES.nas;
  const GUEST = { ...withoutLogin, guest: true };

  /** rclone and restic of the service: an empty share with space, a new backup made in it. */
  function programs(t: TestApp) {
    const service = t.targetService as unknown as { rclone: RcloneClient; restic: ResticClient };
    const obscure = vi.spyOn(service.rclone, 'obscure');
    vi.spyOn(service.rclone, 'lsjson').mockResolvedValue(null);
    vi.spyOn(service.rclone, 'mkdir').mockResolvedValue(undefined);
    vi.spyOn(service.rclone, 'about').mockResolvedValue({ totalBytes: 4_000, usedBytes: 1_000, freeBytes: 3_000 });
    vi.spyOn(service.restic, 'init').mockResolvedValue('d'.repeat(64));
    vi.spyOn(service.restic, 'addKey').mockResolvedValue(undefined);
    vi.spyOn(service.restic, 'repositoryId').mockResolvedValue('d'.repeat(64));
    return { obscure };
  }

  it('POST /api/targets/test takes guest: true without user and password', async () => {
    const t = await open();
    const { obscure } = programs(t);
    const res = await post(app, '/api/targets/test', GUEST, cookie);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ folder: 'new', freeBytes: 3_000, totalBytes: 4_000 });
    expect(obscure).not.toHaveBeenCalled();
  });

  it('POST /api/targets takes guest: true without user and password, and lists the target without a user', async () => {
    const t = await open();
    t.secrets.setBackupPassword('mein-backup-passwort');
    const { obscure } = programs(t);
    const res = await post(app, '/api/targets', GUEST, cookie);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ kind: 'nas', guest: true, user: null });
    expect(obscure).not.toHaveBeenCalled();
    const stored = t.targets.list()[0]!;
    expect(stored.settings).toEqual({ host: 'nas.fritz.box', port: 445, share: 'backup', user: 'guest', path: 'unraid-backup', guest: true });
    const views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(views[0]).toMatchObject({ id: stored.id, guest: true, user: null });
  });

  it('a target with a login has no key guest in its view', async () => {
    const t = await open();
    t.targets.add({
      name: 'NAS', kind: 'nas', repoId: 'd'.repeat(64),
      settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    const views = (await get(app, '/api/targets', cookie)).json() as Record<string, unknown>[];
    expect(views[0]).toMatchObject({ user: 'unraid-app' });
    expect(views[0]).not.toHaveProperty('guest');
  });
});

describe('a target of part 4 that restic or rclone cannot set up', () => {
  const READ_ONLY = 'Fatal: create key in repository at /mnt/disks/usb/backup failed: open /mnt/disks/usb/backup/keys/x: read-only file system';
  const SMB = 'Fatal: unable to open repository at rclone:nas-geheim:backup: user unraid-app at nas.fritz.box: STATUS_LOGON_FAILURE';

  it('logs restic\'s last line for a USB-Platte, as for a local folder: a Windows disk Unraid mounted read-only', async () => {
    const t = await open();
    vi.spyOn(t.targetService, 'addKind').mockRejectedValue(new ResticError('init', 'other', 1, `Fehler davor\n${READ_ONLY}\n`));
    const res = await post(app, '/api/targets', BODIES.usb, cookie);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'target_setup_failed' } });
    expect(t.lines).toContain(`Ziel ließ sich nicht anlegen: other, ${READ_ONLY}`);
    expect(t.lines.join('\n')).not.toContain('Fehler davor');
    expect(res.body).not.toContain('read-only');
  });

  it.each([
    ['restic', new ResticError('init', 'other', 1, SMB)],
    ['rclone', new RcloneError('about', 'other', 1, SMB)],
  ])('never logs or answers a text of %s for a NAS: it can name the device, the user, the configuration', async (_program, err) => {
    const t = await open();
    vi.spyOn(t.targetService, 'addKind').mockRejectedValue(err);
    const res = await post(app, '/api/targets', BODIES.nas, cookie);
    expect(res.json()).toEqual({ error: { code: 'target_setup_failed' } });
    expect(t.lines.some((line) => line.startsWith('Ziel ließ sich nicht anlegen: '))).toBe(true);
    for (const part of ['Fatal', 'nas-geheim', 'unraid-app', 'fritz', 'LOGON']) {
      expect(t.lines.join('\n')).not.toContain(part);
      expect(res.body).not.toContain(part);
    }
  });
});
