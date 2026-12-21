import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../api.ts';
import {
  checkDelete,
  deleteStates,
  downloadUrl,
  getEntries,
  getFormerFolders,
  getRestoreFolders,
  getStateRoots,
  getStates,
  getVmWholeCheck,
  getWholeCheck,
  previewRestore,
  searchState,
  startRestore,
  startTemplate,
  startVmWhole,
  startWhole,
} from './api.ts';

// The real request, watched: every call of the restore goes through it (F-m11).
vi.mock('../api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return { ...actual, request: vi.fn(actual.request) };
});

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
  vi.mocked(request).mockClear();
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
    body: init.body === undefined ? undefined : (JSON.parse(init.body as string) as unknown),
  };
}

// Ids with characters that would leave their segment, were they not encoded.
const T = 'ziel/../x?';
const I = 'ordner#1';
const S = 'a'.repeat(64);
const BASE = `/api/restore/targets/${encodeURIComponent(T)}/folders/${encodeURIComponent(I)}`;

describe('restore api', () => {
  it.each([
    ['getRestoreFolders', () => getRestoreFolders(), '/api/restore/folders'],
    ['getFormerFolders', () => getFormerFolders(T), `/api/restore/targets/${encodeURIComponent(T)}/former`],
    ['getStates', () => getStates(T, I), `${BASE}/states`],
    ['getEntries', () => getEntries(T, I, S, '/Vertr\u00e4ge/a&b=c', 500), `${BASE}/states/${S}/entries?path=%2FVertr%C3%A4ge%2Fa%26b%3Dc&offset=500`],
    ['searchState', () => searchState(T, I, S, 'a b&c'), `${BASE}/states/${S}/search?q=a%20b%26c`],
  ] as const)('%s reads exactly its URL, without the request header', async (_name, call, url) => {
    await call();
    const made = sent();
    expect(made).toMatchObject({ url, method: 'GET', body: undefined });
    expect(made.headers['x-ub-request']).toBeUndefined();
  });

  it.each([
    ['previewRestore', () => previewRestore(T, I, S, ['/a']), `${BASE}/states/${S}/preview`, { paths: ['/a'] }],
    [
      'startRestore original',
      () => startRestore(T, I, S, { paths: [], to: { kind: 'original', replace: true, previewId: 'p1' } }),
      `${BASE}/states/${S}/restore`,
      { paths: [], to: { kind: 'original', replace: true, previewId: 'p1' } },
    ],
    [
      'startRestore folder',
      () => startRestore(T, I, S, { paths: ['/a'], to: { kind: 'folder', path: '/mnt/user/Fotos' } }),
      `${BASE}/states/${S}/restore`,
      { paths: ['/a'], to: { kind: 'folder', path: '/mnt/user/Fotos' } },
    ],
    ['checkDelete', () => checkDelete(T, I, [S]), `${BASE}/states/check-delete`, { stateIds: [S] }],
    [
      'deleteStates',
      () => deleteStates(T, I, { stateIds: [S], name: 'Dokumente', password: 'langes-passwort-1', emptyConfirmed: false }),
      `${BASE}/states/delete`,
      { stateIds: [S], name: 'Dokumente', password: 'langes-passwort-1', emptyConfirmed: false },
    ],
  ] as const)('%s posts exactly its body with the request header', async (_name, call, url, body) => {
    await call();
    const made = sent();
    expect(made).toMatchObject({ url, method: 'POST', body });
    expect(made.headers['x-ub-request']).toBe('1');
    expect(made.headers['content-type']).toBe('application/json');
  });

  it('builds the download URL with every segment and the path encoded', () => {
    expect(downloadUrl(T, I, S, '/Vertr\u00e4ge/a b#c?.pdf'))
      .toBe(`${BASE}/states/${S}/download?path=${encodeURIComponent('/Vertr\u00e4ge/a b#c?.pdf')}`);
    expect(downloadUrl(T, I, S, '/')).toBe(`${BASE}/states/${S}/download?path=%2F`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('goes through the request of the app', async () => {
    await getStates(T, I);
    await checkDelete(T, I, [S]);
    expect(vi.mocked(request).mock.calls).toEqual([
      ['GET', `${BASE}/states`],
      ['POST', `${BASE}/states/check-delete`, { stateIds: [S] }],
    ]);
  });

  it('ends a search with the signal it was given, and sends none without one', async () => {
    const controller = new AbortController();
    await searchState(T, I, S, 'miet', controller.signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
    fetchMock.mockClear();
    await searchState(T, I, S, 'miet');
    expect(fetchMock.mock.calls[0]![1]).not.toHaveProperty('signal');
  });

  // Etappe 13 (B3): a folder the owner clicked past gives its place at the target back.
  it('ends a read of entries with the signal it was given, and sends none without one', async () => {
    const controller = new AbortController();
    await getEntries(T, I, S, '/', 0, '/mnt/x', 'docker', controller.signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
    expect(sent().url).toBe(`${BASE}/states/${S}/entries?path=%2F&offset=0&root=%2Fmnt%2Fx&area=docker`);
    fetchMock.mockClear();
    await getEntries(T, I, S, '/', 0);
    expect(fetchMock.mock.calls[0]![1]).not.toHaveProperty('signal');
  });

  it('answers a refusal as an ApiFailure with its target', async () => {
    fetchMock.mockImplementation(async () => new Response('{"error":{"code":"target_busy","targetName":"Lokale Platte"}}', { status: 409 }));
    await expect(getEntries(T, I, S, '/', 0)).rejects.toMatchObject({ status: 409, code: 'target_busy', targetName: 'Lokale Platte' });
  });

  it('sends root only when given, and reads the top level of a container state', async () => {
    const root = '/mnt/user/appdata/nextcloud';
    const q = encodeURIComponent(root);
    await getEntries(T, I, S, '/', 0, root);
    expect(sent().url).toBe(`${BASE}/states/${S}/entries?path=%2F&offset=0&root=${q}`);
    fetchMock.mockClear();
    await searchState(T, I, S, 'a', undefined, root);
    expect(sent().url).toBe(`${BASE}/states/${S}/search?q=a&root=${q}`);
    fetchMock.mockClear();
    await previewRestore(T, I, S, ['/a'], root);
    expect(sent().body).toEqual({ paths: ['/a'], root });
    fetchMock.mockClear();
    await startRestore(T, I, S, { paths: [], to: { kind: 'original', replace: false }, root, stopContainer: false });
    expect(sent().body).toEqual({ paths: [], to: { kind: 'original', replace: false }, root, stopContainer: false });
    expect(downloadUrl(T, I, S, '/', root)).toBe(`${BASE}/states/${S}/download?path=%2F&root=${q}`);
    fetchMock.mockClear();
    await getStateRoots(I, T, S);
    expect(sent()).toMatchObject({ url: `/api/restore/folders/${encodeURIComponent(I)}/states/${S}/roots?targetId=${encodeURIComponent(T)}`, method: 'GET' });
  });
  it('former routes carry area=docker: GET as a query, POST as a field, the download link too', async () => {
    const cases: [string, () => unknown, string][] = [
      ['getStates', () => getStates(T, I, 'docker'), `${BASE}/states?area=docker`],
      ['getEntries', () => getEntries(T, I, S, '/', 0, undefined, 'docker'), `${BASE}/states/${S}/entries?path=%2F&offset=0&area=docker`],
      ['getEntries with root', () => getEntries(T, I, S, '/', 0, '/mnt/x', 'docker'), `${BASE}/states/${S}/entries?path=%2F&offset=0&root=%2Fmnt%2Fx&area=docker`],
      ['searchState', () => searchState(T, I, S, 'a', undefined, undefined, 'docker'), `${BASE}/states/${S}/search?q=a&area=docker`],
      ['getStateRoots', () => getStateRoots(I, T, S, 'docker'), `/api/restore/folders/${encodeURIComponent(I)}/states/${S}/roots?targetId=${encodeURIComponent(T)}&area=docker`],
    ];
    for (const [name, call, url] of cases) {
      fetchMock.mockClear();
      await call();
      expect(sent(), name).toMatchObject({ url, method: 'GET' });
    }
    const posts: [string, () => unknown, string, unknown][] = [
      ['previewRestore', () => previewRestore(T, I, S, ['/a'], undefined, 'docker'), `${BASE}/states/${S}/preview`, { paths: ['/a'], area: 'docker' }],
      ['startRestore', () => startRestore(T, I, S, { paths: ['/a'], to: { kind: 'folder', path: '/mnt/user/x' } }, 'docker'), `${BASE}/states/${S}/restore`, { paths: ['/a'], to: { kind: 'folder', path: '/mnt/user/x' }, area: 'docker' }],
      ['checkDelete', () => checkDelete(T, I, [S], 'docker'), `${BASE}/states/check-delete`, { stateIds: [S], area: 'docker' }],
      ['deleteStates', () => deleteStates(T, I, { stateIds: [S], name: 'n', password: 'langes-passwort-1', emptyConfirmed: false }, 'docker'), `${BASE}/states/delete`, { stateIds: [S], name: 'n', password: 'langes-passwort-1', emptyConfirmed: false, area: 'docker' }],
    ];
    for (const [name, call, url, body] of posts) {
      fetchMock.mockClear();
      await call();
      expect(sent(), name).toMatchObject({ url, method: 'POST', body });
    }
    expect(downloadUrl(T, I, S, '/', undefined, 'docker')).toBe(`${BASE}/states/${S}/download?path=%2F&area=docker`);
    expect(downloadUrl(T, I, S, '/', '/mnt/x', 'docker')).toBe(`${BASE}/states/${S}/download?path=%2F&root=%2Fmnt%2Fx&area=docker`);
  });

  it('former routes carry area=vms', async () => {
    const cases: [string, () => unknown, string][] = [
      ['getStates', () => getStates(T, I, 'vms'), `${BASE}/states?area=vms`],
      ['getEntries', () => getEntries(T, I, S, '/', 0, undefined, 'vms'), `${BASE}/states/${S}/entries?path=%2F&offset=0&area=vms`],
      ['searchState', () => searchState(T, I, S, 'a', undefined, undefined, 'vms'), `${BASE}/states/${S}/search?q=a&area=vms`],
      ['getStateRoots', () => getStateRoots(I, T, S, 'vms'), `/api/restore/folders/${encodeURIComponent(I)}/states/${S}/roots?targetId=${encodeURIComponent(T)}&area=vms`],
    ];
    for (const [name, call, url] of cases) {
      fetchMock.mockClear();
      await call();
      expect(sent(), name).toMatchObject({ url, method: 'GET' });
    }
    const posts: [string, () => unknown, string, unknown][] = [
      ['previewRestore', () => previewRestore(T, I, S, ['/a'], undefined, 'vms'), `${BASE}/states/${S}/preview`, { paths: ['/a'], area: 'vms' }],
      ['checkDelete', () => checkDelete(T, I, [S], 'vms'), `${BASE}/states/check-delete`, { stateIds: [S], area: 'vms' }],
    ];
    for (const [name, call, url, body] of posts) {
      fetchMock.mockClear();
      await call();
      expect(sent(), name).toMatchObject({ url, method: 'POST', body });
    }
    expect(downloadUrl(T, I, S, '/', undefined, 'vms')).toBe(`${BASE}/states/${S}/download?path=%2F&area=vms`);
  });

  it('getVmWholeCheck asks with area=vms', async () => {
    const controller = new AbortController();
    await getVmWholeCheck(T, I, S, controller.signal);
    expect(sent()).toMatchObject({ url: `${BASE}/states/${S}/whole?area=vms`, method: 'GET', body: undefined });
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
  });

  it('startVmWhole posts the body with area vms', async () => {
    const body = {
      confirmName: 'Windows 11', startAfter: true, deleteFirst: { confirmedLoss: true as const },
      expect: {
        vm: 'running' as const, way: 'delete_first' as const, files: ['/mnt/user/domains/Windows 11/vdisk1.img'],
        present: ['/mnt/user/domains/Windows 11/vdisk1.img'], description: 'kept' as const,
      },
    };
    await startVmWhole(T, I, S, body);
    const made = sent();
    expect(made).toMatchObject({ url: `${BASE}/states/${S}/whole`, method: 'POST', body: { ...body, area: 'vms' } });
    expect(made.headers['x-ub-request']).toBe('1');
  });

  it('reads the check of a whole restore without a body', async () => {
    await getWholeCheck(T, I, S);
    expect(sent()).toMatchObject({ url: `${BASE}/states/${S}/whole`, method: 'GET', body: undefined });
  });

  it('startWhole posts the request as given', async () => {
    const request = { confirmName: 'Nextcloud', noCopy: { confirmedLoss: true as const }, expect: [{ path: '/mnt/user/appdata/nextcloud', now: 'dir' as const }] };
    await startWhole(T, I, S, request);
    const made = sent();
    expect(made).toMatchObject({ url: `${BASE}/states/${S}/whole`, method: 'POST', body: request });
    expect(made.headers['x-ub-request']).toBe('1');
  });

  it('startTemplate posts an empty body to the state, with the signal it was given („nur Docker“)', async () => {
    const controller = new AbortController();
    await startTemplate(T, I, S, controller.signal);
    const made = sent();
    expect(made).toMatchObject({ url: `${BASE}/states/${S}/template`, method: 'POST', body: {} });
    expect(made.headers['x-ub-request']).toBe('1');
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
  });

  it('the check and the order of a whole restore carry the signal they were given (I2, M4)', async () => {
    const controller = new AbortController();
    await getWholeCheck(T, I, S, controller.signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
    fetchMock.mockClear();
    await startWhole(T, I, S, { confirmName: 'Nextcloud', expect: [] }, controller.signal);
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
  });
});
