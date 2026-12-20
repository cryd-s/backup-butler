import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGN_IN_POLL_MS as PROGRAM_SIGN_IN_POLL_MS, programDropGoogleSignIn, programGoogleSignInState, programStartGoogleSignIn } from './program/api.ts';
import {
  bulkEntries,
  addFolder,
  addGoogleDrive,
  addOneDrive,
  dropGoogleSignIn,
  getGoogleClient,
  googleSignInState,
  removeGoogleClient,
  saveGoogleClient,
  SIGN_IN_POLL_MS,
  startGoogleSignIn,
  testGoogleDrive,
  ApiFailure,
  dropSignIn,
  finishSignIn,
  signInAgain,
  startSignIn,
  testOneDrive,
  addTarget,
  browse,
  getFolderSizes,
  cancelRun,
  confirmEmergencyKey,
  confirmSize,
  addRemoteTarget,
  answerSuggestion,
  deleteSetAside,
  getSuggestions,
  putNeeds,
  getDefaultSchedule,
  getGeneralSettings,
  getPublicKey,
  getRun,
  getRuns,
  getState,
  getSubfolders,
  getTargets,
  login,
  makeFolder,
  markDockerSeen,
  markVmRestoreDone,
  markVmsSeen,
  patchContainer,
  patchVm,
  patchTarget,
  pruneTarget,
  removeItem,
  removeItemWithBackups,
  removeTarget,
  revealEmergencyKey,
  saveDefaultSchedule,
  saveGeneralSettings,
  saveItemSettings,
  setBackupPassword,
  setupAccount,
  startRun,
  testConnection,
  updateItem,
  createHaKey,
  deleteHaKey,
  getHaKey,
  getNotify,
  loadHaServices,
  removeNotifyChannel,
  saveEmailChannel,
  saveHaChannel,
  setNotifyChoices,
  testEmailChannel,
  testHaChannel,
  findTelegramChats,
  saveTelegramChannel,
  testTelegramChannel,
  ackOtherWriter,
  checkTargetNow,
  closeConnectHint,
  connectDrop,
  connectFinish,
  connectKey,
  connectNewKey,
  connectOpen,
  takeBackTarget,
  changeTargetAccess,
  putBackEmergencyKey,
} from './api.ts';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The one request the call made: its URL, method, headers and the body read as JSON (undefined without one). */
function sent() {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  return {
    url: url as string,
    method: init.method as string,
    headers: init.headers as Record<string, string>,
    credentials: init.credentials as string,
    body: init.body === undefined ? undefined : (JSON.parse(init.body as string) as unknown),
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const noContent = () => new Response(null, { status: 204 });

describe('api', () => {
  it('sends the request header and JSON on POST', async () => {
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    await login('chef', 'langes-passwort-1');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/login');
    expect(init.method).toBe('POST');
    expect(init.headers['x-ub-request']).toBe('1');
    expect(init.headers['content-type']).toBe('application/json');
    expect(init.credentials).toBe('same-origin');
    expect(JSON.parse(init.body)).toEqual({ username: 'chef', password: 'langes-passwort-1' });
  });

  it('sends a GET without the request header', async () => {
    fetchMock.mockResolvedValue(new Response('{"setupDone":true}', { status: 200 }));
    await getState();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/state');
    expect(init.method).toBe('GET');
    expect(init.headers['x-ub-request']).toBeUndefined();
    expect(init.credentials).toBe('same-origin');
  });

  it('sends the language of the visit with the account', async () => {
    fetchMock.mockImplementation(async () => json({ ok: true }, 201));
    document.documentElement.dataset.ubLang = 'en';
    try {
      await setupAccount('chef', 'p');
    } finally {
      delete document.documentElement.dataset.ubLang;
    }
    expect((sent().body as Record<string, unknown>)['language']).toBe('en');
  });

  it('sends the code with the account only when there is one', async () => {
    fetchMock.mockImplementation(async () => json({ ok: true }, 201));
    await setupAccount('chef', 'p', 'ABCD-EFGH');
    expect(sent()).toMatchObject({ url: '/api/setup/account', method: 'POST', body: { username: 'chef', password: 'p', code: 'ABCD-EFGH' } });
    fetchMock.mockClear();
    await setupAccount('chef', 'p');
    const body = sent().body as Record<string, unknown>;
    // Etappe 14: the language of the visit goes with the account (German without a word from the server).
    expect(body).toEqual({ username: 'chef', password: 'p', language: 'de' });
    expect(Object.keys(body)).not.toContain('code');
  });

  it('turns an error body into an ApiFailure', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":{"code":"too_many_attempts","retryAfterSeconds":30}}', { status: 429 }));
    await expect(login('a', 'b')).rejects.toMatchObject({ status: 429, code: 'too_many_attempts', retryAfterSeconds: 30 });
  });

  it('keeps the names of the targets a refusal is about', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":{"code":"target_unreachable","targetName":"Storage Box"}}', { status: 409 }));
    await expect(removeItemWithBackups('i1', 'Fotos')).rejects.toMatchObject({ code: 'target_unreachable', targetName: 'Storage Box' });
    fetchMock.mockResolvedValue(
      new Response('{"error":{"code":"backups_partly_deleted","deletedIn":["Lokale Platte"],"notDeletedIn":["Storage Box"]}}', { status: 500 }),
    );
    await expect(removeItemWithBackups('i1', 'Fotos')).rejects.toMatchObject({
      code: 'backups_partly_deleted', deletedIn: ['Lokale Platte'], notDeletedIn: ['Storage Box'],
    });
  });

  it('keeps what the question before a first upload needs', async () => {
    fetchMock.mockResolvedValue(
      json({ error: { code: 'first_upload_confirm', sizeBytes: 12_000_000_000, uploadLimitMbit: null, targetName: 'Storage Box' } }, 409),
    );
    const failure = (await patchContainer('nextcloud', { targetIds: ['t2'] }).catch((caught: unknown) => caught)) as ApiFailure;
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({
      status: 409, code: 'first_upload_confirm', sizeBytes: 12_000_000_000, uploadLimitMbit: null, targetName: 'Storage Box',
    });
    fetchMock.mockResolvedValue(json({ error: { code: 'needs_circle', chain: ['A', 'B', 'A'] } }, 409));
    await expect(patchContainer('A', { enabled: true })).rejects.toMatchObject({ code: 'needs_circle', chain: ['A', 'B', 'A'] });
  });

  // Etappe 8 (Abschluss).
  it('changeTargetAccess sends PUT /api/targets/<id>/access with the input', async () => {
    const answer = { target: { id: 't 1' }, keyFallback: false, userChanged: true };
    fetchMock.mockResolvedValue(json(answer));
    await expect(changeTargetAccess('t 1', { kind: 'sftp', user: 'u2', password: 'test-passwort-123' })).resolves.toEqual(answer);
    expect(sent()).toMatchObject({
      url: '/api/targets/t%201/access', method: 'PUT', headers: { 'x-ub-request': '1', 'content-type': 'application/json' },
      body: { kind: 'sftp', user: 'u2', password: 'test-passwort-123' },
    });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(json(answer));
    await changeTargetAccess('t2', { kind: 's3', accessKeyId: 'KENNUNG2', secretAccessKey: 'test-geheim-abc' });
    expect(sent()).toMatchObject({
      url: '/api/targets/t2/access', method: 'PUT', body: { kind: 's3', accessKeyId: 'KENNUNG2', secretAccessKey: 'test-geheim-abc' },
    });
  });

  it('putBackEmergencyKey sends POST /api/secrets/emergency-key/restore with password and emergencyKey', async () => {
    const answer = { emergencyKey: 'ABCD-EFGH', targets: [], putBack: { proven: 2, unreachable: 1 } };
    fetchMock.mockResolvedValue(json(answer));
    await expect(putBackEmergencyKey('test-passwort-123', 'test-schluessel-abc')).resolves.toEqual(answer);
    const request = sent();
    expect(request).toMatchObject({ url: '/api/secrets/emergency-key/restore', method: 'POST', headers: { 'x-ub-request': '1' } });
    expect(request.body).toEqual({ password: 'test-passwort-123', emergencyKey: 'test-schluessel-abc' });
  });

  it('an ApiFailure carries neededBytes and freeBytes', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'program_space_short', neededBytes: 100_000_000_000, freeBytes: 12_500_000_000 } }, 409));
    const failure = (await login('a', 'b').catch((caught: unknown) => caught)) as ApiFailure;
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({ status: 409, code: 'program_space_short', neededBytes: 100_000_000_000, freeBytes: 12_500_000_000 });
    // Anything but a finite number is left out, as with sizeBytes.
    fetchMock.mockResolvedValue(json({ error: { code: 'program_space_short', neededBytes: '5', freeBytes: null } }, 409));
    const without = (await login('a', 'b').catch((caught: unknown) => caught)) as ApiFailure;
    expect(without.code).toBe('program_space_short');
    expect(without.neededBytes).toBeUndefined();
    expect(without.freeBytes).toBeUndefined();
  });

  it('sends the needs, the answers to suggestions and the deletion of a set-aside folder with every part encoded', async () => {
    fetchMock.mockResolvedValue(json({ id: 'c-nextcloud' }));
    await putNeeds('my app', ['Maria DB']);
    expect(sent()).toMatchObject({ url: '/api/docker/containers/my%20app/needs', method: 'PUT', body: { needs: ['Maria DB'] } });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(json({ suggestions: [] }));
    await expect(getSuggestions()).resolves.toEqual({ suggestions: [] });
    expect(sent()).toMatchObject({ url: '/api/docker/suggestions', method: 'GET', body: undefined });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(noContent());
    await answerSuggestion('my app', 'Maria/DB', 'refuse');
    expect(sent()).toMatchObject({ url: '/api/docker/suggestions/my%20app/Maria%2FDB', method: 'POST', body: { answer: 'refuse' } });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
    await deleteSetAside('a/b', 'nextcloud');
    expect(sent()).toMatchObject({ url: '/api/docker/set-aside/a%2Fb/delete', method: 'POST', body: { name: 'nextcloud' } });
  });

  it('sends a change of a container by its name, and the names that are seen', async () => {
    fetchMock.mockResolvedValue(json({ id: 'docker:my app' }));
    await patchContainer('my app', { stopWaitSeconds: 90 });
    expect(sent()).toMatchObject({ url: '/api/docker/containers/my%20app', method: 'PATCH', body: { stopWaitSeconds: 90 } });
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(noContent());
    await markDockerSeen({ names: [], intro: true });
    expect(sent()).toMatchObject({ url: '/api/docker/seen', method: 'POST', body: { names: [], intro: true } });
  });

  it('patchVm sends PATCH /api/vms/<uuid> with the body as given', async () => {
    fetchMock.mockResolvedValue(json({ id: 'vm:3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f' }));
    await patchVm('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f', { enabled: true, shutdownWaitSeconds: 600, forceOff: true, confirmed: true });
    expect(sent()).toMatchObject({
      url: '/api/vms/3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f', method: 'PATCH',
      body: { enabled: true, shutdownWaitSeconds: 600, forceOff: true, confirmed: true },
    });
  });

  it('a 409 vm_confirm carries estimates', async () => {
    const estimates = [{ targetId: 't1', seconds: 1800, remote: false, sizeBytes: null, uploadLimitMbit: null }];
    fetchMock.mockResolvedValue(json({ error: { code: 'vm_confirm', estimates } }, 409));
    const failure = (await patchVm('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f', { enabled: true }).catch((caught: unknown) => caught)) as ApiFailure;
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({ status: 409, code: 'vm_confirm', estimates });
  });

  it('a 409 vm_restore_refused carries the refusal', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'vm_restore_refused', refusal: { reason: 'has_snapshots' } } }, 409));
    await expect(patchVm('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f', {})).rejects.toMatchObject({ code: 'vm_restore_refused', refusal: { reason: 'has_snapshots' } });
  });

  it('sends the UUIDs that are seen', async () => {
    fetchMock.mockResolvedValue(noContent());
    await markVmsSeen({ uuids: ['3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f'], intro: true });
    expect(sent()).toMatchObject({ url: '/api/vms/seen', method: 'POST', body: { uuids: ['3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f'], intro: true } });
  });

  it('markVmRestoreDone posts confirmName', async () => {
    fetchMock.mockResolvedValue(noContent());
    await markVmRestoreDone('3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f', 'Windows 11');
    expect(sent()).toMatchObject({
      url: '/api/vms/3f2a9c1e-5b7d-4e8a-9c0d-1a2b3c4d5e6f/restore-done', method: 'POST', body: { confirmName: 'Windows 11' },
    });
  });

  it('turns a broken body into unknown', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 502 }));
    await expect(getState()).rejects.toMatchObject({ status: 502, code: 'unknown' });
  });

  it('turns a network error into network', async () => {
    fetchMock.mockRejectedValue(new TypeError('failed'));
    await expect(getState()).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('sends DELETE without a body and with the request header', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await removeTarget('t1');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/targets/t1');
    expect(init.method).toBe('DELETE');
    expect(init.headers['x-ub-request']).toBe('1');
    expect(init.body).toBeUndefined();
    expect(init.headers['content-type']).toBeUndefined();
    expect(init.credentials).toBe('same-origin');
  });

  it('encodes the path when browsing', async () => {
    fetchMock.mockResolvedValue(json({ root: 'shares', path: '/mnt/user/Fotos [alt]', parent: '/mnt/user', entries: [] }));
    await browse('shares', '/mnt/user/Fotos [alt]');
    const { url, method } = sent();
    expect(url).toBe('/api/browse?root=shares&path=%2Fmnt%2Fuser%2FFotos%20%5Balt%5D');
    expect(method).toBe('GET');
  });

  it('leaves the path out when browsing the root', async () => {
    fetchMock.mockResolvedValue(json({ root: 'data', path: '/mnt', parent: null, entries: [] }));
    const answer = await browse('data');
    expect(sent().url).toBe('/api/browse?root=data');
    expect(answer).toEqual({ root: 'data', path: '/mnt', parent: null, entries: [] });
  });

  it('asks for the sizes of the folders in a path with both parts encoded', async () => {
    fetchMock.mockResolvedValue(json({ status: 'none' }));
    await expect(getFolderSizes('docker:Plex', '/mnt/user/appdata/plex [alt]')).resolves.toEqual({ status: 'none' });
    const { url, method } = sent();
    expect(url).toBe('/api/sizes?item=docker%3APlex&path=%2Fmnt%2Fuser%2Fappdata%2Fplex%20%5Balt%5D');
    expect(method).toBe('GET');
  });

  it('sends the scope of a run', async () => {
    fetchMock.mockResolvedValue(json({ runId: 'r1' }, 202));
    await expect(startRun({ kind: 'item', itemId: 'x' })).resolves.toEqual({ runId: 'r1' });
    const { url, method, headers, body } = sent();
    expect(url).toBe('/api/runs');
    expect(method).toBe('POST');
    expect(headers['x-ub-request']).toBe('1');
    expect(headers['content-type']).toBe('application/json');
    expect(body).toEqual({ scope: { kind: 'item', itemId: 'x' } });
  });

  it('sends an empty object with a POST that has nothing to say', async () => {
    fetchMock.mockResolvedValue(noContent());
    await expect(cancelRun('r')).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/runs/r/cancel', method: 'POST', body: {} });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(confirmEmergencyKey()).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/setup/emergency-key/confirm', method: 'POST', body: {} });
  });

  it('sets the backup password and hands back the emergency key', async () => {
    fetchMock.mockResolvedValue(json({ emergencyKey: 'ABCD-EFGH' }, 201));
    await expect(setBackupPassword('ein-langes-passwort')).resolves.toEqual({ emergencyKey: 'ABCD-EFGH' });
    expect(sent()).toMatchObject({ url: '/api/setup/backup-password', method: 'POST', body: { password: 'ein-langes-passwort' } });
  });

  it('shows the emergency key again for the account password', async () => {
    fetchMock.mockResolvedValue(json({ emergencyKey: 'ABCD-EFGH' }));
    await expect(revealEmergencyKey('konto-passwort-1')).resolves.toEqual({ emergencyKey: 'ABCD-EFGH' });
    expect(sent()).toMatchObject({ url: '/api/secrets/emergency-key', method: 'POST', body: { password: 'konto-passwort-1' } });
  });

  it('reads and adds targets', async () => {
    fetchMock.mockResolvedValue(json([]));
    await expect(getTargets()).resolves.toEqual([]);
    expect(sent()).toMatchObject({ url: '/api/targets', method: 'GET' });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ id: 't1', name: 'Lokale Platte' }, 201));
    await expect(addTarget('Lokale Platte', '/mnt/disk2/backup')).resolves.toMatchObject({ id: 't1' });
    expect(sent()).toMatchObject({
      url: '/api/targets',
      method: 'POST',
      body: { name: 'Lokale Platte', location: '/mnt/disk2/backup' },
    });
  });

  it('makes a new folder below the data root', async () => {
    const made = { name: 'unraid-backup', path: '/mnt/user/Backups/unraid-backup' };
    fetchMock.mockResolvedValue(json(made, 201));
    await expect(makeFolder('/mnt/user/Backups', 'unraid-backup')).resolves.toEqual(made);
    const { url, method, headers, body } = sent();
    expect(url).toBe('/api/folders');
    expect(method).toBe('POST');
    expect(headers['x-ub-request']).toBe('1');
    expect(body).toEqual({ root: 'data', path: '/mnt/user/Backups', name: 'unraid-backup' });
  });

  it('adds, reads, changes and removes folder entries', async () => {
    fetchMock.mockResolvedValue(json({ id: 'i1', name: 'Fotos' }, 201));
    await addFolder('/mnt/user/Fotos', ['Alt'], ['t1']);
    expect(sent()).toMatchObject({ url: '/api/items/folders', method: 'POST', body: { path: '/mnt/user/Fotos', excluded: ['Alt'], targetIds: ['t1'] } });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json([{ name: 'Alt', selected: false }]));
    await expect(getSubfolders('i/1')).resolves.toEqual([{ name: 'Alt', selected: false }]);
    expect(sent()).toMatchObject({ url: '/api/items/i%2F1/subfolders', method: 'GET' });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ id: 'i1', enabled: false }));
    await updateItem('i1', { enabled: false });
    const patch = sent();
    expect(patch).toMatchObject({ url: '/api/items/i1', method: 'PATCH', body: { enabled: false } });
    expect(patch.headers['x-ub-request']).toBe('1');

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(removeItem('i1')).resolves.toBeUndefined();
    const removal = sent();
    expect(removal).toMatchObject({ url: '/api/items/i1', method: 'DELETE', body: undefined });
    expect(removal.headers['content-type']).toBeUndefined();
  });

  it('confirms that a folder is meant to be smaller', async () => {
    fetchMock.mockResolvedValue(noContent());
    await expect(confirmSize('i1')).resolves.toBeUndefined();
    const { url, method, headers, body } = sent();
    expect(url).toBe('/api/items/i1/confirm-size');
    expect(method).toBe('POST');
    expect(headers['x-ub-request']).toBe('1');
    expect(body).toEqual({});
  });

  it('asks to clean up a target', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
    await expect(pruneTarget('t1')).resolves.toBeUndefined();
    const { url, method, headers, body } = sent();
    expect(url).toBe('/api/targets/t1/prune');
    expect(method).toBe('POST');
    expect(headers['x-ub-request']).toBe('1');
    expect(body).toEqual({});
  });

  it('asks to clean up a target although states are missing only when told to', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
    await expect(pruneTarget('t1', { acceptMissing: true })).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/targets/t1/prune', method: 'POST', body: { acceptMissing: true } });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
    await pruneTarget('t1', { acceptMissing: false });
    expect(sent().body).toEqual({});
  });

  it('reads and puts the general settings', async () => {
    fetchMock.mockResolvedValue(json({ catchUpMissed: true }));
    await expect(getGeneralSettings()).resolves.toEqual({ catchUpMissed: true });
    expect(sent()).toMatchObject({ url: '/api/settings/general', method: 'GET', body: undefined });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(saveGeneralSettings({ catchUpMissed: false })).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/settings/general', method: 'PUT', body: { catchUpMissed: false } });

    // Only the field named is sent.
    fetchMock.mockClear();
    await saveGeneralSettings({ language: 'en' });
    expect(sent().body).toEqual({ language: 'en' });
  });

  it('pages through the runs and reads one', async () => {
    fetchMock.mockResolvedValue(json([]));
    await getRuns();
    expect(sent().url).toBe('/api/runs');

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json([]));
    await getRuns('2026-11-28T03:00:00.000Z');
    expect(sent().url).toBe('/api/runs?before=2026-11-28T03%3A00%3A00.000Z');

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ id: 'r1', steps: [] }));
    await expect(getRun('r1')).resolves.toMatchObject({ id: 'r1' });
    expect(sent()).toMatchObject({ url: '/api/runs/r1', method: 'GET' });
  });

  it('turns a refusal of a new call into an ApiFailure with its field', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'name_taken', field: 'name' } }, 409));
    await expect(addTarget('Lokale Platte', '/mnt/disk2/backup')).rejects.toMatchObject({
      status: 409,
      code: 'name_taken',
      field: 'name',
    });
  });

  it('always sends the targets with a new folder, an empty list too', async () => {
    fetchMock.mockResolvedValue(json({ id: 'i1', name: 'Fotos' }, 201));
    await addFolder('/mnt/user/Fotos', [], ['t1', 't2']);
    expect(sent()).toMatchObject({ url: '/api/items/folders', method: 'POST', body: { path: '/mnt/user/Fotos', excluded: [], targetIds: ['t1', 't2'] } });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ id: 'i1', name: 'Fotos' }, 201));
    await addFolder('/mnt/user/Fotos', [], []);
    expect(sent().body).toEqual({ path: '/mnt/user/Fotos', excluded: [], targetIds: [] });
  });

  it('puts the targets and the own numbers of a folder', async () => {
    fetchMock.mockResolvedValue(noContent());
    await expect(saveItemSettings('i/1', { targetIds: ['t1'], retention: { daily: 14, weekly: 8, monthly: 24 } })).resolves.toBeUndefined();
    const { url, method, headers, body } = sent();
    expect(url).toBe('/api/items/i%2F1/settings');
    expect(method).toBe('PUT');
    expect(headers['x-ub-request']).toBe('1');
    expect(body).toEqual({ targetIds: ['t1'], retention: { daily: 14, weekly: 8, monthly: 24 } });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await saveItemSettings('i1', { targetIds: ['t1', 't2'], retention: null });
    expect(sent().body).toEqual({ targetIds: ['t1', 't2'], retention: null });
  });

  it('sets up a target over SFTP and tests the connection with the same form', async () => {
    const form = {
      kind: 'storagebox' as const, name: 'Storage Box', host: 'u123456.your-storagebox.de', user: 'u123456',
      auth: 'key' as const, password: 'geheim-1', uploadLimitMbit: 20,
    };
    fetchMock.mockResolvedValue(json({ id: 't1', name: 'Storage Box', keyFallback: true }, 201));
    await expect(addRemoteTarget(form)).resolves.toMatchObject({ id: 't1', keyFallback: true });
    expect(sent()).toMatchObject({ url: '/api/targets', method: 'POST', body: form });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ folder: 'new', freeBytes: 1000, totalBytes: 2000 }));
    const { name: _name, ...unnamed } = form;
    await expect(testConnection(unnamed)).resolves.toEqual({ folder: 'new', freeBytes: 1000, totalBytes: 2000 });
    expect(sent()).toMatchObject({ url: '/api/targets/test', method: 'POST', body: unnamed });
  });

  it('turns a refused set-up into an ApiFailure with the code and the field', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'target_auth_failed' } }, 409));
    await expect(testConnection({ kind: 'sftp', host: 'h', user: 'u', auth: 'password', password: 'p', uploadLimitMbit: null })).rejects.toMatchObject({
      status: 409, code: 'target_auth_failed',
    });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ error: { code: 'invalid_input', field: 'path' } }, 400));
    await expect(addRemoteTarget({ kind: 'sftp', name: 'a', host: 'h', user: 'u', auth: 'password', password: 'p', uploadLimitMbit: null })).rejects.toMatchObject({
      code: 'invalid_input', field: 'path',
    });
  });

  it('reads the public key of a target, and answers a target without one as a failure', async () => {
    fetchMock.mockResolvedValue(json({ publicKey: 'ssh-ed25519 AAAA unraid-backup' }));
    await expect(getPublicKey('t/1')).resolves.toEqual({ publicKey: 'ssh-ed25519 AAAA unraid-backup' });
    expect(sent()).toMatchObject({ url: '/api/targets/t%2F1/public-key', method: 'GET', body: undefined });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ error: { code: 'not_found' } }, 404));
    await expect(getPublicKey('t1')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('changes the limit, the rhythm and the numbers of a target, and tells whether a clean-up runs', async () => {
    fetchMock.mockResolvedValue(json({ cleanUpRunning: true }));
    await expect(patchTarget('t1', { uploadLimitMbit: 40 })).resolves.toEqual({ cleanUpRunning: true });
    expect(sent()).toMatchObject({ url: '/api/targets/t1', method: 'PATCH', body: { uploadLimitMbit: 40 } });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ cleanUpRunning: false }));
    // The first day of "alle N Tage" is the server's to set: the call takes none.
    await patchTarget('t1', { schedule: { kind: 'everyDays', days: 2, time: '02:00' }, retention: { daily: 7, weekly: 4, monthly: 12 } });
    expect(sent().body).toEqual({ schedule: { kind: 'everyDays', days: 2, time: '02:00' }, retention: { daily: 7, weekly: 4, monthly: 12 } });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ cleanUpRunning: false }));
    await patchTarget('t1', { schedule: null, uploadLimitMbit: null });
    expect(sent().body).toEqual({ schedule: null, uploadLimitMbit: null });
  });

  it('patchTarget sends kinds with schedule and retention in one PATCH', async () => {
    fetchMock.mockResolvedValue(json({ cleanUpRunning: false }));
    await patchTarget('t1', {
      schedule: { kind: 'daily', time: '03:00' }, retention: { daily: 7, weekly: 4, monthly: 12 },
      kinds: { docker: { schedule: { kind: 'everyDays', days: 3, time: '04:00' }, retention: null }, vms: { schedule: null } },
    });
    expect(sent()).toMatchObject({ url: '/api/targets/t1', method: 'PATCH' });
    expect(sent().body).toEqual({
      schedule: { kind: 'daily', time: '03:00' }, retention: { daily: 7, weekly: 4, monthly: 12 },
      kinds: { docker: { schedule: { kind: 'everyDays', days: 3, time: '04:00' }, retention: null }, vms: { schedule: null } },
    });
  });

  it('bulkEntries sends POST /api/entries/bulk with the request', async () => {
    fetchMock.mockResolvedValue(json({ changed: 2, unchanged: 0, skipped: [], working: false }));
    const request = {
      changes: [{ entry: { kind: 'docker' as const, name: 'Nextcloud' }, enabled: true, addTargetIds: ['t1'] }, { entry: { kind: 'folders' as const, id: 'f1' }, removeTargetIds: ['t2'] }],
      confirm: 'abc',
    };
    await expect(bulkEntries(request)).resolves.toEqual({ changed: 2, unchanged: 0, skipped: [], working: false });
    expect(sent()).toMatchObject({ url: '/api/entries/bulk', method: 'POST', body: request });
  });

  it('an ApiFailure of bulk_confirm carries the plan', async () => {
    const plan = {
      fingerprint: 'f'.repeat(64), holds: [{ targetName: 'Lokale Platte', names: ['Nextcloud'], with: [] }], shutdowns: [], firstUploads: [],
      folderUploads: [], dropped: [], firstCopies: [], skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }], changed: 1, unchanged: 0,
    };
    fetchMock.mockResolvedValue(json({ error: { code: 'bulk_confirm', plan } }, 409));
    const failure = (await bulkEntries({ changes: [] }).catch((caught: unknown) => caught)) as ApiFailure;
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({ status: 409, code: 'bulk_confirm', plan });
  });

  it('reads and puts the overall schedule', async () => {
    fetchMock.mockResolvedValue(json({ schedule: { kind: 'daily', time: '03:00' } }));
    await expect(getDefaultSchedule()).resolves.toEqual({ schedule: { kind: 'daily', time: '03:00' } });
    expect(sent()).toMatchObject({ url: '/api/settings/schedule', method: 'GET', body: undefined });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(saveDefaultSchedule({ kind: 'everyDays', days: 3, time: '01:00' })).resolves.toBeUndefined();
    const { url, method, headers, body } = sent();
    expect(url).toBe('/api/settings/schedule');
    expect(method).toBe('PUT');
    expect(headers['x-ub-request']).toBe('1');
    expect(body).toEqual({ schedule: { kind: 'everyDays', days: 3, time: '01:00' } });
  });

  it('hands back the whole answer of the emergency key, with the targets', async () => {
    const answer = { emergencyKey: 'ABCD-EFGH', targets: [{ name: 'Platte', kind: 'local', path: '/mnt/disk1/backup' }] };
    fetchMock.mockResolvedValue(json(answer));
    await expect(revealEmergencyKey('konto-passwort-1')).resolves.toEqual(answer);
  });
});

describe('the calls of a sign-in at Microsoft', () => {
  it('calls the routes of a sign-in with the request header', async () => {
    fetchMock.mockResolvedValue(json({ signInId: 's/1', loginUrl: 'https://login.microsoftonline.com/x' }, 201));
    await expect(startSignIn()).resolves.toEqual({ signInId: 's/1', loginUrl: 'https://login.microsoftonline.com/x' });
    expect(sent()).toMatchObject({ url: '/api/onedrive/signin', method: 'POST', headers: { 'x-ub-request': '1' }, body: {} });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ signedIn: true }));
    await expect(finishSignIn('s/1', 'http://localhost:53682/?code=abc')).resolves.toBeUndefined();
    expect(sent()).toMatchObject({
      url: '/api/onedrive/signin/s%2F1/finish', method: 'POST', headers: { 'x-ub-request': '1' },
      body: { address: 'http://localhost:53682/?code=abc' },
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ folder: 'new', freeBytes: null, totalBytes: null }));
    await expect(testOneDrive('s/1', 'Backups/Unraid')).resolves.toEqual({ folder: 'new', freeBytes: null, totalBytes: null });
    expect(sent()).toMatchObject({
      url: '/api/onedrive/signin/s%2F1/test', method: 'POST', headers: { 'x-ub-request': '1' }, body: { path: 'Backups/Unraid' },
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(dropSignIn('s/1')).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/onedrive/signin/s%2F1', method: 'DELETE', headers: { 'x-ub-request': '1' }, body: undefined });

    fetchMock.mockReset();
    const input = { kind: 'onedrive' as const, name: 'OneDrive', path: 'Backups/Unraid', uploadLimitMbit: null, signInId: 's1' };
    fetchMock.mockResolvedValue(json({ id: 't1', name: 'OneDrive', kind: 'onedrive' }, 201));
    await expect(addOneDrive(input)).resolves.toMatchObject({ id: 't1' });
    expect(sent()).toMatchObject({ url: '/api/targets', method: 'POST', headers: { 'x-ub-request': '1' }, body: input });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ id: 't/1', name: 'OneDrive', kind: 'onedrive', signin: 'ok' }));
    await expect(signInAgain('t/1', 's1')).resolves.toMatchObject({ signin: 'ok' });
    expect(sent()).toMatchObject({ url: '/api/targets/t%2F1/signin', method: 'POST', headers: { 'x-ub-request': '1' }, body: { signInId: 's1' } });
  });

  it('turns a refused sign-in into an ApiFailure, but swallows a failure of dropping one', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'signin_wrong_address' } }, 400));
    await expect(finishSignIn('s1', 'x')).rejects.toMatchObject({ status: 400, code: 'signin_wrong_address' });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ error: { code: 'internal_error' } }, 500));
    await expect(dropSignIn('s1')).resolves.toBeUndefined();
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await expect(dropSignIn('s1')).resolves.toBeUndefined();
  });
});

describe('the calls of Google', () => {
  const START = { signInId: 'g/1', userCode: 'ABCD-EFGH', verificationUrl: 'https://www.google.com/device', expiresAt: '2026-12-03T14:30:00.000Z' };

  it('calls the routes of Google with the request header', async () => {
    fetchMock.mockResolvedValue(json({ clientId: null }));
    await expect(getGoogleClient()).resolves.toEqual({ clientId: null });
    expect(sent()).toMatchObject({ url: '/api/google-client', method: 'GET' });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ clientId: '1-a.apps.googleusercontent.com' }));
    await expect(saveGoogleClient('1-a.apps.googleusercontent.com', 'GOCSPX-MadeUp-Secret-0001')).resolves.toEqual({
      clientId: '1-a.apps.googleusercontent.com',
    });
    expect(sent()).toMatchObject({
      url: '/api/google-client', method: 'PUT', headers: { 'x-ub-request': '1' },
      body: { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-MadeUp-Secret-0001' },
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(removeGoogleClient()).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/google-client', method: 'DELETE', headers: { 'x-ub-request': '1' }, body: undefined });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(START, 201));
    await expect(startGoogleSignIn()).resolves.toEqual(START);
    expect(sent()).toMatchObject({ url: '/api/gdrive/signin', method: 'POST', headers: { 'x-ub-request': '1' }, body: {} });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ phase: 'failed', code: 'gdrive_signin_denied' }));
    await expect(googleSignInState('g/1')).resolves.toEqual({ phase: 'failed', code: 'gdrive_signin_denied' });
    expect(sent()).toMatchObject({ url: '/api/gdrive/signin/g%2F1', method: 'GET' });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ folder: 'new', freeBytes: null, totalBytes: null }));
    await expect(testGoogleDrive('g/1', 'Unraid Backup')).resolves.toEqual({ folder: 'new', freeBytes: null, totalBytes: null });
    expect(sent()).toMatchObject({
      url: '/api/gdrive/signin/g%2F1/test', method: 'POST', headers: { 'x-ub-request': '1' }, body: { path: 'Unraid Backup' },
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(dropGoogleSignIn('g/1')).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/gdrive/signin/g%2F1', method: 'DELETE', headers: { 'x-ub-request': '1' }, body: undefined });

    fetchMock.mockReset();
    const input = { kind: 'gdrive' as const, name: 'Google Drive', path: 'Unraid Backup', uploadLimitMbit: null, signInId: 'g1' };
    fetchMock.mockResolvedValue(json({ id: 't1', name: 'Google Drive', kind: 'gdrive' }, 201));
    await expect(addGoogleDrive(input)).resolves.toMatchObject({ id: 't1' });
    expect(sent()).toMatchObject({ url: '/api/targets', method: 'POST', headers: { 'x-ub-request': '1' }, body: input });
  });

  it('turns a refusal into an ApiFailure, and swallows a failure of dropping a sign-in', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'gdrive_client_refused' } }, 409));
    await expect(saveGoogleClient('1-a.apps.googleusercontent.com', 'GOCSPX-MadeUp-Secret-0001')).rejects.toMatchObject({
      status: 409, code: 'gdrive_client_refused',
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ error: { code: 'internal_error' } }, 500));
    await expect(dropGoogleSignIn('g1')).resolves.toBeUndefined();
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await expect(dropGoogleSignIn('g1')).resolves.toBeUndefined();
  });

  it('keeps the client secret out of the address, the failure and the page, and keeps it nowhere', async () => {
    const secret = 'GOCSPX-MadeUp-Secret-0001';
    fetchMock.mockResolvedValue(json({ error: { code: 'gdrive_client_not_found' } }, 409));
    const failure = await saveGoogleClient('1-a.apps.googleusercontent.com', secret).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(JSON.stringify(failure) + String((failure as Error).message) + (failure as Error).stack?.split('\n')[0]).not.toContain(secret);
    expect(sent().url).not.toContain(secret);
    expect(JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).not.toContain(secret);
  });

  it('asks the program for a sign-in at Google with the client in the body of the one request', async () => {
    fetchMock.mockResolvedValue(json(START, 201));
    await expect(programStartGoogleSignIn('1-a.apps.googleusercontent.com', 'GOCSPX-MadeUp-Secret-0001')).resolves.toEqual(START);
    expect(sent()).toMatchObject({
      url: '/api/program/gdrive/signin', method: 'POST', headers: { 'x-ub-request': '1' },
      body: { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'GOCSPX-MadeUp-Secret-0001' },
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ phase: 'signed_in', code: null }));
    await expect(programGoogleSignInState('g/1')).resolves.toEqual({ phase: 'signed_in', code: null });
    expect(sent()).toMatchObject({ url: '/api/program/gdrive/signin/g%2F1', method: 'GET' });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(noContent());
    await expect(programDropGoogleSignIn('g/1')).resolves.toBeUndefined();
    expect(sent()).toMatchObject({ url: '/api/program/gdrive/signin/g%2F1', method: 'DELETE', headers: { 'x-ub-request': '1' } });

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await expect(programDropGoogleSignIn('g1')).resolves.toBeUndefined();
  });

  it('has one poll interval for the page and the program', () => {
    expect(SIGN_IN_POLL_MS).toBe(2000);
    expect(SIGN_IN_POLL_MS).toBe(PROGRAM_SIGN_IN_POLL_MS);
  });
});

describe('the calls of the Home Assistant key', () => {
  it('reads, makes and deletes the key; the two that change something carry the request header', async () => {
    fetchMock.mockImplementation(async () => json({}));
    await getHaKey();
    expect(sent()).toMatchObject({ url: '/api/ha/key', method: 'GET', body: undefined });
    expect(sent().headers['x-ub-request']).toBeUndefined();
    fetchMock.mockClear();
    await createHaKey();
    expect(sent()).toMatchObject({ url: '/api/ha/key', method: 'POST' });
    expect(sent().headers['x-ub-request']).toBe('1');
    fetchMock.mockClear();
    await deleteHaKey();
    expect(sent()).toMatchObject({ url: '/api/ha/key', method: 'DELETE', body: undefined });
    expect(sent().headers['x-ub-request']).toBe('1');
  });
});

describe('the calls of the notifications', () => {
  const email = {
    provider: 'other' as const, host: 'mail.example.org', port: 587, security: 'starttls' as const, user: '',
    from: 'a@example.org', to: 'b@example.org', password: 'test-passwort-123',
  };
  const ha = { address: 'http://127.0.0.1:8123', service: 'persistent_notification', serviceLabel: 'Hinweis in Home Assistant', token: 'test-schluessel-abc' };

  it('calls the eight routes with the request header where they change something', async () => {
    fetchMock.mockImplementation(async () => json({}));
    await getNotify();
    expect(sent()).toMatchObject({ url: '/api/notify', method: 'GET', body: undefined });
    expect(sent().headers['x-ub-request']).toBeUndefined();
    fetchMock.mockClear();
    await saveEmailChannel(email);
    expect(sent()).toMatchObject({ url: '/api/notify/email', method: 'PUT', body: email });
    expect(sent().headers['x-ub-request']).toBe('1');
    fetchMock.mockClear();
    await saveHaChannel(ha);
    expect(sent()).toMatchObject({ url: '/api/notify/ha', method: 'PUT', body: ha });
    fetchMock.mockClear();
    await setNotifyChoices('ha', { onWarnings: false });
    expect(sent()).toMatchObject({ url: '/api/notify/ha', method: 'PATCH', body: { onWarnings: false } });
    fetchMock.mockClear();
    await testEmailChannel(email);
    expect(sent()).toMatchObject({ url: '/api/notify/email/test', method: 'POST', body: email });
    fetchMock.mockClear();
    await testHaChannel(ha);
    expect(sent()).toMatchObject({ url: '/api/notify/ha/test', method: 'POST', body: ha });
    fetchMock.mockClear();
    await loadHaServices({ address: ha.address, token: ha.token });
    expect(sent()).toMatchObject({ url: '/api/notify/ha/services', method: 'POST', body: { address: ha.address, token: ha.token } });
  });

  it('tests the stored values without a body and without a content type, and removes a channel without a body', async () => {
    // The routes take the stored values only when no body comes; `{}` would be refused as invalid_input.
    fetchMock.mockImplementation(async () => json({ ok: true }));
    await testEmailChannel();
    expect(sent()).toMatchObject({ url: '/api/notify/email/test', method: 'POST', body: undefined });
    expect(sent().headers['content-type']).toBeUndefined();
    expect(sent().headers['x-ub-request']).toBe('1');
    fetchMock.mockClear();
    await testHaChannel();
    expect(sent()).toMatchObject({ url: '/api/notify/ha/test', method: 'POST', body: undefined });
    expect(sent().headers['content-type']).toBeUndefined();
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => noContent());
    await removeNotifyChannel('email');
    expect(sent()).toMatchObject({ url: '/api/notify/email', method: 'DELETE', body: undefined });
  });

  it('calls the three routes of Telegram; a test of the stored values has no body, and the token goes in the body only', async () => {
    // An obviously made-up token.
    const telegram = { chatId: '4711', chatLabel: 'Testchat', token: '1:erfundenes-test-token' };
    fetchMock.mockImplementation(async () => json({}));
    await saveTelegramChannel(telegram);
    expect(sent()).toMatchObject({ url: '/api/notify/telegram', method: 'PUT', body: telegram });
    expect(sent().headers['x-ub-request']).toBe('1');
    fetchMock.mockClear();
    await testTelegramChannel(telegram);
    expect(sent()).toMatchObject({ url: '/api/notify/telegram/test', method: 'POST', body: telegram });
    fetchMock.mockClear();
    await testTelegramChannel();
    expect(sent()).toMatchObject({ url: '/api/notify/telegram/test', method: 'POST', body: undefined });
    expect(sent().headers['content-type']).toBeUndefined();
    fetchMock.mockClear();
    await findTelegramChats({ token: telegram.token });
    expect(sent()).toMatchObject({ url: '/api/notify/telegram/chats', method: 'POST', body: { token: telegram.token } });
    expect(sent().url).not.toContain(telegram.token);
    fetchMock.mockClear();
    // Without a typed token the server takes the stored one: an empty object, so the route gets a body it can read.
    await findTelegramChats({});
    expect(sent()).toMatchObject({ url: '/api/notify/telegram/chats', method: 'POST', body: {} });
    fetchMock.mockClear();
    await setNotifyChoices('telegram', { weekly: true });
    expect(sent()).toMatchObject({ url: '/api/notify/telegram', method: 'PATCH', body: { weekly: true } });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => noContent());
    await removeNotifyChannel('telegram');
    expect(sent()).toMatchObject({ url: '/api/notify/telegram', method: 'DELETE', body: undefined });
  });

  it('turns a refused save into an ApiFailure with the code and the field', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'notify_port_invalid', field: 'port' } }, 400));
    await expect(saveEmailChannel(email)).rejects.toMatchObject({ status: 400, code: 'notify_port_invalid', field: 'port' });
  });
});

describe('the calls of Notfall und Pflege (Etappe 7)', () => {
  it('the connect calls send their bodies to the routes of the plan', async () => {
    const found = {
      connectId: 'c-1', secretKind: 'password', savedAt: '2026-12-09T02:14:00.000Z', serverName: 'Turm', appVersion: '0.1.0',
      counts: { folders: 6, containers: 4, vms: 1, targets: 3 }, targets: [], hostDiffers: false,
    };
    fetchMock.mockImplementation(async () => json(found));
    const box = {
      kind: 'storagebox' as const, name: 'Storage Box', host: 'box.example.org', user: 'u1', auth: 'password' as const,
      password: 'test-passwort-123', uploadLimitMbit: null,
    };
    expect(await connectOpen(box, 'test-schluessel-abc')).toEqual(found);
    expect(sent()).toMatchObject({ url: '/api/setup/connect', method: 'POST', body: { target: box, secret: 'test-schluessel-abc' } });
    expect(sent().headers['x-ub-request']).toBe('1');
    fetchMock.mockClear();
    await connectOpen({ name: 'Lokale Platte', location: '/mnt/disks/backup' }, 'test-passwort-123');
    expect(sent()).toMatchObject({
      url: '/api/setup/connect', body: { target: { name: 'Lokale Platte', location: '/mnt/disks/backup' }, secret: 'test-passwort-123' },
    });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => noContent());
    await connectKey('c/1', 'test-schluessel-abc');
    expect(sent()).toMatchObject({ url: '/api/setup/connect/c%2F1/key', method: 'POST', body: { emergencyKey: 'test-schluessel-abc' } });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ emergencyKey: 'test-schluessel-abc' }));
    expect(await connectNewKey('c-1')).toEqual({ emergencyKey: 'test-schluessel-abc' });
    expect(sent()).toMatchObject({ url: '/api/setup/connect/c-1/key', method: 'POST', body: { newKey: true } });
    fetchMock.mockClear();
    const finished = { targets: [{ id: 't1', name: 'Storage Box', reachable: true }] };
    fetchMock.mockImplementation(async () => json(finished));
    expect(await connectFinish('c-1')).toEqual(finished);
    expect(sent()).toMatchObject({ url: '/api/setup/connect/c-1/finish', method: 'POST', body: {} });
    fetchMock.mockClear();
    await connectFinish('c-1', { withoutSettings: true });
    expect(sent()).toMatchObject({ url: '/api/setup/connect/c-1/finish', method: 'POST', body: { withoutSettings: true } });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => noContent());
    await connectDrop('c-1');
    expect(sent()).toMatchObject({ url: '/api/setup/connect/c-1', method: 'DELETE', body: undefined });
    expect(sent().headers['x-ub-request']).toBe('1');
    fetchMock.mockClear();
    await closeConnectHint();
    expect(sent()).toMatchObject({ url: '/api/connect-hint/close', method: 'POST', body: {} });
    // Dropping fails quietly: the server forgets a connecting by itself.
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(json({ error: { code: 'connect_expired' } }, 409));
    await expect(connectDrop('c-1')).resolves.toBeUndefined();
  });

  it('checks, takes back, confirms the other writer and sets the share of the check at the routes of the plan', async () => {
    fetchMock.mockImplementation(async () => json({ runId: 'r1' }, 202));
    expect(await checkTargetNow('t/1')).toEqual({ runId: 'r1' });
    expect(sent()).toMatchObject({ url: '/api/targets/t%2F1/check', method: 'POST', body: {} });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => noContent());
    await takeBackTarget('t1');
    expect(sent()).toMatchObject({ url: '/api/targets/t1/take-back', method: 'POST', body: {} });
    fetchMock.mockClear();
    await ackOtherWriter('t1');
    expect(sent()).toMatchObject({ url: '/api/targets/t1/other-writer/ack', method: 'POST', body: {} });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ cleanUpRunning: false }));
    await patchTarget('t1', { checkPercent: 20 });
    expect(sent()).toMatchObject({ url: '/api/targets/t1', method: 'PATCH', body: { checkPercent: 20 } });
  });

  it('an ApiFailure carries connectId, found and version', async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 'connect_no_settings', connectId: 'c-1', found: { stateCount: 42, newestHost: 'turm' } } }, 409));
    await expect(connectOpen({ name: 'Platte', location: '/mnt/disks/backup' }, 'test-passwort-123')).rejects.toMatchObject({
      status: 409, code: 'connect_no_settings', connectId: 'c-1', found: { stateCount: 42, newestHost: 'turm' },
    });
    fetchMock.mockResolvedValue(json({ error: { code: 'connect_no_settings', connectId: 'c-2', found: { stateCount: 0, newestHost: null } } }, 409));
    await expect(connectOpen({ name: 'Platte', location: '/mnt/disks/backup' }, 'test-passwort-123')).rejects.toMatchObject({
      connectId: 'c-2', found: { stateCount: 0, newestHost: null },
    });
    fetchMock.mockResolvedValue(json({ error: { code: 'connect_settings_newer', version: '9.9.9' } }, 409));
    const newer = await connectOpen({ name: 'Platte', location: '/mnt/disks/backup' }, 'test-passwort-123').catch((err: unknown) => err);
    expect(newer).toBeInstanceOf(ApiFailure);
    expect(newer).toMatchObject({ code: 'connect_settings_newer', version: '9.9.9' });
    expect((newer as ApiFailure).connectId).toBeUndefined();
    expect((newer as ApiFailure).found).toBeUndefined();
    // A malformed field is left out, never passed on.
    fetchMock.mockResolvedValue(json({ error: { code: 'connect_settings_damaged', connectId: 7, found: { stateCount: 'x' }, version: 3 } }, 409));
    const bad = (await connectOpen({ name: 'Platte', location: '/mnt/disks/backup' }, 'test-passwort-123').catch((err: unknown) => err)) as ApiFailure;
    expect(bad.code).toBe('connect_settings_damaged');
    expect([bad.connectId, bad.found, bad.version]).toEqual([undefined, undefined, undefined]);
  });
});
