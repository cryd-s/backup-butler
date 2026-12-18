import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerEvent } from '../api-types.ts';
import { RcloneError, type RcloneClient } from '../rclone/client.ts';
import { renderConfig, REMOTE } from '../rclone/config.ts';
import { ResticError, type ResticClient } from '../restic/client.ts';
import { YieldTimeoutError } from '../runs/queue.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import type { Target } from '../store/targets.ts';
import { TargetError, type TargetErrorCode } from '../targets/service.ts';
import { type TestApp, makeApp, put, signedIn } from './test-helpers.ts';

// PUT /api/targets/:id/access, „Zugang ändern" (Etappe 8, Design 2.3, N2): the forms of its answers, the order of its
// refusals, and that no secret and no text of rclone or restic reaches an answer or the log.

const NEW_PASSWORD = 'test-passwort-123';
const NEW_OBSCURED = 'VERSCHLEIERT-neu-test';
const NEW_KEY = { accessKeyId: 'UBTESTKENNUNG0000002', secretAccessKey: 'test-schluessel-abc-0123456789' };
/** In every text of rclone and restic below: none of it may go anywhere. */
const TEXT_MARK = 'ub-text-des-programms';
const TARGET_THERE = [{ name: 'config', isDir: false }, { name: 'keys', isDir: true }];

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

async function open(): Promise<void> {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
  t.secrets.setBackupPassword('mein-backup-passwort');
}

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

/** A Storage Box with the login by password, as addRemote leaves it. */
function storageBox(name = 'Storage Box'): Target {
  const id = randomUUID();
  const target = t.targets.add({
    id, name, kind: 'storagebox', repoId: `${id.replaceAll('-', '')}${'0'.repeat(32)}`,
    settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup', auth: 'password' }, uploadLimitMbit: null,
  });
  const secrets = new TargetSecrets(t.configDir);
  secrets.write(id, 'known_hosts', 'u123456.your-storagebox.de ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA\n');
  secrets.write(id, 'rclone.conf', renderConfig({
    [REMOTE]: { type: 'sftp', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', knownHostsFile: secrets.file(id, 'known_hosts'), obscuredPass: 'ALT' },
  }));
  return target;
}

function s3Store(): Target {
  const target = t.targets.add({
    name: 'S3', kind: 's3', repoId: 'f'.repeat(64), uploadLimitMbit: null,
    settings: { provider: 'other', endpoint: 's3.example.test', region: 'us-east-1', bucket: 'ub-test-bucket', path: 'unraid-backup', bucketLookup: 'auto' },
  });
  new TargetSecrets(t.configDir).write(target.id, 's3.json', JSON.stringify({ accessKeyId: 'UBTESTKENNUNG0000001', secretAccessKey: 'test-schluessel-alt-0' }));
  return target;
}

/** A NAS as the handler leaves it: with a login, or (Etappe 10) without one. */
function nasTarget(guest: boolean): Target {
  const id = randomUUID();
  const settings = guest
    ? { host: 'nas.example.test', port: 445, share: 'backup', user: 'guest', path: 'unraid-backup', guest: true as const }
    : { host: 'nas.example.test', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' };
  const target = t.targets.add({
    id, name: guest ? 'Offenes NAS' : 'NAS', kind: 'nas', repoId: `${id.replaceAll('-', '')}${'1'.repeat(32)}`, settings, uploadLimitMbit: null,
  });
  new TargetSecrets(t.configDir).write(id, 'rclone.conf', renderConfig({
    [REMOTE]: { type: 'smb', host: 'nas.example.test', port: 445, user: settings.user, obscuredPass: guest ? null : 'ALT' },
  }));
  return target;
}

const boxBody = { kind: 'storagebox', user: 'u654321', password: NEW_PASSWORD };
const change = (id: string, body: object) => put(app, `/api/targets/${id}/access`, body, cookie);

describe('PUT /api/targets/:id/access', () => {
  it('200 with target, keyFallback and userChanged, and changed targets', async () => {
    await open();
    const box = storageBox();
    const events: ServerEvent[] = [];
    t.events.on((event) => events.push(event));
    const exclusive = vi.spyOn(t.queue, 'exclusive');
    const changeAccess = vi.spyOn(t.targetService, 'changeAccess').mockImplementation(async (id) => {
      t.targets.setSettings(id, { ...(box.settings as object), user: 'u654321' } as Target['settings']);
      return { target: t.targets.get(id)!, keyFallback: true, userChanged: true };
    });
    const res = await change(box.id, boxBody);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      target: { id: box.id, name: 'Storage Box', kind: 'storagebox', user: 'u654321', reachable: true }, keyFallback: true, userChanged: true,
    });
    expect(Object.keys(res.json()).sort()).toEqual(['keyFallback', 'target', 'userChanged']);
    // In the exclusive work of the target, with its signal.
    expect(exclusive).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { targetIds: [box.id] });
    expect(changeAccess).toHaveBeenCalledExactlyOnceWith(box.id, boxBody, expect.any(AbortSignal));
    expect(events).toContainEqual({ type: 'changed', what: 'targets' });
    expect(res.body).not.toContain(NEW_PASSWORD);
  });

  it('404, 400 at the field, 409 busy while work runs at the target, upload_yielding and check_yielding', async () => {
    await open();
    const box = storageBox();
    const changeAccess = vi.spyOn(t.targetService, 'changeAccess');
    const answer = async (id: string, body: object) => {
      const res = await change(id, body);
      return { status: res.statusCode, error: res.json().error };
    };
    expect(await answer(randomUUID(), boxBody)).toEqual({ status: 404, error: { code: 'not_found' } });
    expect(await answer(box.id, { ...boxBody, kind: 'sftp' })).toEqual({ status: 400, error: { code: 'invalid_input', field: 'kind' } });
    expect(await answer(box.id, { kind: 'storagebox', user: 'u654321' })).toEqual({ status: 400, error: { code: 'invalid_input', field: 'password' } });
    expect(await answer(box.id, { ...boxBody, password: 'x'.repeat(1025) })).toEqual({ status: 400, error: { code: 'invalid_input', field: 'password' } });
    expect(await answer(box.id, { ...boxBody, user: 'mit leerzeichen' })).toEqual({ status: 400, error: { code: 'invalid_input', field: 'user' } });
    const local = t.targets.add({ name: 'Lokale Platte', kind: 'local', location: t.dataRoot, repoId: 'c'.repeat(64) });
    expect(await answer(local.id, { kind: 'local', user: 'u', password: NEW_PASSWORD })).toEqual({ status: 400, error: { code: 'invalid_input', field: 'kind' } });
    const s3 = s3Store();
    expect(await answer(s3.id, { kind: 's3', accessKeyId: 'mit leer', secretAccessKey: 'x' })).toEqual({ status: 400, error: { code: 'invalid_input', field: 'accessKeyId' } });

    // Work at the target: busy, and a field that does not fit is still told first.
    const held = Promise.withResolvers<void>();
    const running = t.queue.exclusive(() => held.promise, { targetIds: [box.id] })!;
    expect(await answer(box.id, boxBody)).toEqual({ status: 409, error: { code: 'busy' } });
    expect(await answer(box.id, { kind: 'storagebox' })).toMatchObject({ status: 400 });
    held.resolve();
    await running;

    // A first upload or a part of a check that did not make room in time.
    const exclusive = vi.spyOn(t.queue, 'exclusive');
    exclusive.mockImplementationOnce(() => Promise.reject(new YieldTimeoutError('upload')));
    expect(await answer(box.id, boxBody)).toEqual({ status: 409, error: { code: 'upload_yielding' } });
    exclusive.mockImplementationOnce(() => Promise.reject(new YieldTimeoutError('check')));
    expect(await answer(box.id, boxBody)).toEqual({ status: 409, error: { code: 'check_yielding' } });

    // Without a backup password nothing can be proven: after the fields, before the work.
    vi.spyOn(t.secrets, 'hasBackupPassword').mockReturnValue(false);
    expect(await answer(box.id, boxBody)).toEqual({ status: 409, error: { code: 'backup_password_required' } });
    expect(await answer(box.id, { kind: 'sftp' })).toMatchObject({ status: 400 });
    expect(changeAccess).not.toHaveBeenCalled();
  });

  it('each refusal of the service is answered with its code', async () => {
    await open();
    const box = storageBox();
    const codes: TargetErrorCode[] = [
      'target_auth_failed', 'target_host_key_changed', 'remote_unreachable', 'target_not_writable',
      'nas_unreachable', 'nas_logon_refused', 'nas_share_missing',
      's3_unreachable', 's3_key_refused', 's3_bucket_missing', 's3_refused', 'access_other_target',
    ];
    const changeAccess = vi.spyOn(t.targetService, 'changeAccess');
    for (const code of codes) {
      changeAccess.mockRejectedValueOnce(new TargetError(code));
      const res = await change(box.id, boxBody);
      expect([res.statusCode, res.json()]).toEqual([409, { error: { code } }]);
    }
    // A limit: 504 timed_out.
    changeAccess.mockRejectedValueOnce(new ResticError('cat config', 'timed_out', null, '', 60_000));
    const timed = await change(box.id, boxBody);
    expect([timed.statusCode, timed.json()]).toEqual([504, { error: { code: 'timed_out' } }]);
    // Any other failure of a program: 500, the general answer of a target.
    changeAccess.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, ''));
    const failed = await change(box.id, boxBody);
    expect([failed.statusCode, failed.json()]).toEqual([500, { error: { code: 'target_setup_failed' } }]);
  });

  it('no answer and no log line holds the new password, the secret part or text of rclone or restic', async () => {
    await open();
    const service = t.targetService as unknown as { rclone: RcloneClient; restic: ResticClient };
    vi.spyOn(service.rclone, 'obscure').mockResolvedValue(NEW_OBSCURED);
    const lsjson = vi.spyOn(service.rclone, 'lsjson');
    const repositoryId = vi.spyOn(service.restic, 'repositoryId');
    /** A text of the program that quotes everything it was given. */
    const quoting = `${TEXT_MARK}: pass = ${NEW_OBSCURED} (${NEW_PASSWORD}) key ${NEW_KEY.accessKeyId} ${NEW_KEY.secretAccessKey} at u123456.your-storagebox.de`;
    const box = storageBox();
    const s3 = s3Store();
    const answers: string[] = [];
    const send = async (id: string, body: object, status: number, code?: string) => {
      const res = await change(id, body);
      answers.push(res.body);
      expect(res.statusCode).toBe(status);
      if (code !== undefined) expect(res.json().error.code).toBe(code);
    };

    lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'auth_failed', 1, quoting));
    await send(box.id, boxBody, 409, 'target_auth_failed');
    // Prüfung R1 I1: the server refuses the connection (or its name does not resolve): not reachable.
    lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, `couldn't connect SSH: dial tcp: connection refused ${quoting}`));
    await send(box.id, boxBody, 409, 'remote_unreachable');
    // Prüfung R1 M1: restic refusing for another reason is not reachable; a wrong password is another backup.
    lsjson.mockResolvedValueOnce(TARGET_THERE);
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, quoting));
    await send(box.id, boxBody, 409, 'remote_unreachable');
    lsjson.mockResolvedValueOnce(TARGET_THERE);
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'wrong_password', 12, quoting));
    await send(box.id, boxBody, 409, 'access_other_target');
    lsjson.mockResolvedValueOnce(TARGET_THERE);
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'timed_out', null, quoting, 60_000));
    await send(box.id, boxBody, 504, 'timed_out');
    // S3: the question to rclone refused, then restic refusing.
    lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, `StatusCode: 403, The request signature we calculated does not match ${quoting}`));
    await send(s3.id, { kind: 's3', ...NEW_KEY }, 409, 's3_key_refused');
    lsjson.mockResolvedValueOnce([]);
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'other', 1, quoting));
    await send(s3.id, { kind: 's3', ...NEW_KEY }, 409, 's3_unreachable');
    lsjson.mockResolvedValueOnce([]);
    repositoryId.mockRejectedValueOnce(new ResticError('cat config', 'repo_missing', 10, quoting));
    await send(s3.id, { kind: 's3', ...NEW_KEY }, 409, 'access_other_target');
    // And a change that goes through.
    lsjson.mockResolvedValueOnce(TARGET_THERE);
    repositoryId.mockResolvedValueOnce(box.repoId);
    await send(box.id, boxBody, 200);
    lsjson.mockResolvedValueOnce([]);
    repositoryId.mockResolvedValueOnce(s3.repoId);
    await send(s3.id, { kind: 's3', ...NEW_KEY }, 200);

    const everything = [...answers, ...t.lines].join('\n');
    for (const secret of [NEW_PASSWORD, NEW_OBSCURED, NEW_KEY.secretAccessKey, NEW_KEY.accessKeyId, TEXT_MARK]) {
      expect(everything).not.toContain(secret);
    }
    // The address is the target's place in a 200 answer; rclone's text with it goes into no log line.
    expect(t.lines.join('\n')).not.toContain('u123456.your-storagebox.de');
    // Nothing of the new access as an argument of rclone either: the password went to obscure alone.
    for (const call of lsjson.mock.calls) expect(JSON.stringify(call)).not.toContain(NEW_PASSWORD);
  });

  it('the log says geändert, or nicht geändert with the code', async () => {
    await open();
    const box = storageBox();
    const changeAccess = vi.spyOn(t.targetService, 'changeAccess');
    changeAccess.mockResolvedValueOnce({ target: box, keyFallback: false, userChanged: true });
    expect((await change(box.id, boxBody)).statusCode).toBe(200);
    expect(t.lines).toContain(`Zugang des Ziels ${box.id} geändert`);
    changeAccess.mockRejectedValueOnce(new TargetError('access_other_target'));
    await change(box.id, boxBody);
    expect(t.lines).toContain(`Zugang des Ziels ${box.id} nicht geändert: access_other_target`);
    await change(box.id, { kind: 'storagebox', user: 'u654321' });
    expect(t.lines).toContain(`Zugang des Ziels ${box.id} nicht geändert: invalid_input`);
    changeAccess.mockRejectedValueOnce(new ResticError('cat config', 'timed_out', null, '', 60_000));
    await change(box.id, boxBody);
    expect(t.lines).toContain(`Zugang des Ziels ${box.id} nicht geändert: timed_out`);
    const held = Promise.withResolvers<void>();
    const running = t.queue.exclusive(() => held.promise)!;
    await change(box.id, boxBody);
    expect(t.lines).toContain(`Zugang des Ziels ${box.id} nicht geändert: busy`);
    held.resolve();
    await running;
    // An id that is none is not written into the log.
    const unknown = randomUUID();
    await change(unknown, boxBody);
    expect(t.lines.join('\n')).not.toContain(unknown);
  });
});

// Etappe 10 (Design 1.5, 1.6): „Zugang ändern" of a NAS between a login and a share without login.
describe('PUT /api/targets/:id/access between a login and no login at a NAS', () => {
  const nasBody = { kind: 'nas', user: 'unraid-app', password: NEW_PASSWORD };
  const guestBody = { kind: 'nas', guest: true };
  const LOGON = 'couldn\'t connect SMB: response error: The attempted logon is invalid. This is either due to a bad username or authentication information.';

  /** rclone and restic of the service, the folder holding the target and restic opening it with `repoId`. */
  function programs(repoId: string) {
    const service = t.targetService as unknown as { rclone: RcloneClient; restic: ResticClient };
    const obscure = vi.spyOn(service.rclone, 'obscure').mockResolvedValue(NEW_OBSCURED);
    const lsjson = vi.spyOn(service.rclone, 'lsjson').mockResolvedValue(TARGET_THERE);
    const repositoryId = vi.spyOn(service.restic, 'repositoryId').mockResolvedValue(repoId);
    return { obscure, lsjson, repositoryId };
  }

  const confOf = (id: string): string => new TargetSecrets(t.configDir).read(id, 'rclone.conf')!;
  const hasPassLine = (conf: string): boolean => conf.split('\n').some((line) => line.startsWith('pass'));

  it('login → guest: the settings get guest: true and the user guest, the config loses its pass line, userChanged', async () => {
    await open();
    const nas = nasTarget(false);
    const { obscure } = programs(nas.repoId);
    const res = await change(nas.id, guestBody);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ userChanged: true, keyFallback: false, target: { id: nas.id, guest: true, user: null } });
    expect(t.targets.get(nas.id)!.settings).toEqual({ ...(nas.settings as object), user: 'guest', guest: true });
    expect(hasPassLine(confOf(nas.id))).toBe(false);
    expect(confOf(nas.id)).toContain('user = guest\n');
    expect(obscure).not.toHaveBeenCalled();
  });

  it('guest → login: the key guest is gone, the config has a pass line, userChanged', async () => {
    await open();
    const nas = nasTarget(true);
    programs(nas.repoId);
    const res = await change(nas.id, nasBody);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ userChanged: true, target: { id: nas.id, user: 'unraid-app' } });
    expect(res.json().target).not.toHaveProperty('guest');
    const settings = t.targets.get(nas.id)!.settings;
    expect(settings).toEqual({ host: 'nas.example.test', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' });
    expect(Object.hasOwn(settings, 'guest')).toBe(false);
    expect(confOf(nas.id)).toContain(`pass = ${NEW_OBSCURED}\n`);
  });

  it('guest → guest: userChanged false; login → the same login: userChanged false', async () => {
    await open();
    const guest = nasTarget(true);
    const login = nasTarget(false);
    const { repositoryId } = programs(guest.repoId);
    const again = await change(guest.id, guestBody);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toMatchObject({ userChanged: false, target: { guest: true, user: null } });
    expect(t.targets.get(guest.id)!.settings).toEqual(guest.settings);
    repositoryId.mockResolvedValue(login.repoId);
    const same = await change(login.id, nasBody);
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json()).toMatchObject({ userChanged: false });
  });

  it('a body with guest: true and a password: the password is ignored, nowhere and never obscured', async () => {
    await open();
    const nas = nasTarget(false);
    const { obscure, lsjson } = programs(nas.repoId);
    const res = await change(nas.id, { ...guestBody, user: 'mit leerzeichen', password: NEW_PASSWORD });
    expect(res.statusCode, res.body).toBe(200);
    expect(obscure).not.toHaveBeenCalled();
    expect(hasPassLine(confOf(nas.id))).toBe(false);
    expect([res.body, ...t.lines].join('\n')).not.toContain(NEW_PASSWORD);
    for (const call of lsjson.mock.calls) expect(JSON.stringify(call)).not.toContain(NEW_PASSWORD);
  });

  it('a refused guest answers 409 nas_guest_refused and changes nothing', async () => {
    await open();
    const nas = nasTarget(false);
    const before = confOf(nas.id);
    const { lsjson, repositoryId } = programs(nas.repoId);
    lsjson.mockRejectedValueOnce(new RcloneError('rclone lsjson', 'other', 1, `${TEXT_MARK} ${LOGON}`));
    const res = await change(nas.id, guestBody);
    expect([res.statusCode, res.json()]).toEqual([409, { error: { code: 'nas_guest_refused' } }]);
    expect(repositoryId).not.toHaveBeenCalled();
    expect(t.targets.get(nas.id)!.settings).toEqual(nas.settings);
    expect(confOf(nas.id)).toBe(before);
    expect(t.lines).toContain(`Zugang des Ziels ${nas.id} nicht geändert: nas_guest_refused`);
    expect(t.lines.join('\n')).not.toContain(TEXT_MARK);
  });
});
