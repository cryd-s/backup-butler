import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emergencyFile } from '../emergency-file.ts';
import { del, get, makeApp, post, signedIn, type TestApp } from '../http/test-helpers.ts';
import { TimeLimitError } from '../limits.ts';
import { RcloneError } from '../rclone/client.ts';
import type { Target } from '../store/targets.ts';
import type { KindContext, KindHandler } from './kind-handler.ts';
import { TargetError } from './service.ts';

// The wiring of a kind with a handler, with a stand-in for the slice NAS that is offered: the routes and TargetService
// hand everything that differs by kind to it, and nothing else.

const fake = vi.hoisted(() => ({
  handler: {
    kind: 'nas' as const,
    offered: true,
    parse: vi.fn(),
    test: vi.fn(),
    add: vi.fn(),
    access: vi.fn(),
    check: vi.fn(),
    place: vi.fn(),
    emergency: vi.fn(),
  },
}));

vi.mock('./kinds/nas.ts', () => ({ nasHandler: fake.handler }));

const handler = fake.handler;
// The stand-in has the form of a handler.
handler satisfies KindHandler;
const BACKUP_PASSWORD = 'mein-backup-passwort';
const PASSWORD = 'ein-langes-erfundenes-passwort-7';
const BODY = { kind: 'nas', name: 'NAS', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', password: PASSWORD, path: 'unraid-backup' };
const PARSED = { ...BODY, port: 445 };

let t: TestApp;
let app: FastifyInstance;
let cookie: string;

async function open(): Promise<void> {
  t = makeApp();
  app = t.app;
  cookie = await signedIn(app);
}

/** The target the stand-in stores, as the slice would. */
function storeNas(name = 'NAS'): Target {
  return t.targets.add({
    name, kind: 'nas', repoId: name.toLowerCase().padEnd(64, '0'),
    settings: { host: 'nas.fritz.box', port: 445, share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
  });
}

beforeEach(() => {
  for (const fn of [handler.parse, handler.test, handler.add, handler.access, handler.check, handler.place, handler.emergency]) fn.mockReset();
  handler.parse.mockImplementation((body: Record<string, unknown>) => {
    if (typeof body.share !== 'string') throw new TargetError('invalid_input', 'share');
    return PARSED;
  });
  handler.add.mockImplementation(async () => storeNas());
  handler.place.mockImplementation((target: Target) => `\\\\nas.fritz.box\\backup (${target.name})`);
  handler.check.mockResolvedValue({ reachable: true, freeBytes: 1000, totalBytes: 2000 });
  handler.access.mockImplementation((target: Target) => ({ location: `rclone:ziel:backup/${target.name}`, passwordFile: '/nirgends' }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

describe('POST /api/targets with a kind that is offered', () => {
  it('hands the body to the handler, adds what it sets up, and answers the target as the list shows it', async () => {
    await open();
    const res = await post(app, '/api/targets', BODY, cookie);
    expect(res.statusCode).toBe(201);
    expect(handler.parse).toHaveBeenCalledExactlyOnceWith(BODY);
    expect(handler.add).toHaveBeenCalledExactlyOnceWith(PARSED, expect.objectContaining({ targets: t.targets, dataRoot: t.dataRoot }));
    const id = t.targets.list()[0]!.id;
    // The place is the handler's, its check that of a fresh target (never shared, never refused).
    expect(res.json()).toMatchObject({ id, kind: 'nas', place: '\\\\nas.fritz.box\\backup (NAS)', reachable: true, freeBytes: 1000 });
    expect(res.json()).not.toHaveProperty('missedAt');
    expect(handler.check).toHaveBeenCalledWith(
      expect.objectContaining({ id }), expect.any(AbortSignal), { name: 'check', refuse: false }, expect.any(Object),
    );
    expect((await get(app, '/api/state', cookie)).json().firstTargetAdded).toBe(true);
  });

  it('makes the first target the target of the folders, as every kind', async () => {
    await open();
    const entry = t.items.addFolder(`${t.sharesRoot}/Dokumente`, [], []);
    await post(app, '/api/targets', BODY, cookie);
    expect(t.items.get(entry.id)!.targetIds).toEqual([t.targets.list()[0]!.id]);
  });

  it('answers a field the handler refuses by the name of the request', async () => {
    await open();
    const { share: _share, ...rest } = BODY;
    const res = await post(app, '/api/targets', rest, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'share' } });
    expect(handler.add).not.toHaveBeenCalled();
  });

  it.each([
    ['nas_logon_refused', 409], ['nas_share_missing', 409], ['already_added', 409], ['name_taken', 409], ['target_not_on_disk', 400],
  ] as const)('answers %s with %i', async (code, status) => {
    await open();
    handler.add.mockRejectedValueOnce(new TargetError(code));
    const res = await post(app, '/api/targets', BODY, cookie);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error: { code } });
    expect(t.targets.list()).toEqual([]);
  });

  it('answers a limit as timed_out and an error of rclone without its text', async () => {
    await open();
    handler.add.mockRejectedValueOnce(new TimeLimitError(1000));
    const late = await post(app, '/api/targets', BODY, cookie);
    expect(late.statusCode).toBe(504);
    expect(late.json()).toEqual({ error: { code: 'timed_out' } });
    const detail = `smb://unraid-app@nas.fritz.box/backup pass=${PASSWORD}`;
    handler.add.mockRejectedValueOnce(new RcloneError('rclone mkdir', 'other', 1, detail));
    const failed = await post(app, '/api/targets', BODY, cookie);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: { code: 'target_setup_failed' } });
    expect(failed.body).not.toContain('nas.fritz.box');
    expect(t.lines.join('\n')).not.toContain('nas.fritz.box');
    expect(t.lines.join('\n')).not.toContain(PASSWORD);
  });

  it('runs an add of the handler in the one turn of all adds', async () => {
    await open();
    let release!: () => void;
    handler.add.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return storeNas();
    });
    const first = t.targetService.addKind('nas', BODY);
    let localDone = false;
    // A local folder asked for meanwhile waits for it, then is refused (no backup password).
    const local = t.targetService.addLocal('Platte', t.dataRoot).catch((err: unknown) => {
      localDone = true;
      return err;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(localDone).toBe(false);
    release();
    await first;
    expect(await local).toMatchObject({ code: 'backup_password_required' });
  });

  it('lets the handler set up a folder with addPath in its own turn, the folder answered as location', async () => {
    await open();
    expect((await post(app, '/api/setup/backup-password', { password: BACKUP_PASSWORD }, cookie)).statusCode).toBe(201);
    handler.add.mockImplementationOnce(async (_input: unknown, ctx: KindContext) => ctx.addPath('USB-Platte', 5 as unknown as string, 'usb'));
    const res = await post(app, '/api/targets', BODY, cookie);
    expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'location' } });
    handler.add.mockImplementationOnce(async (_input: unknown, ctx: KindContext) => ctx.addPath('USB-Platte', `${t.dataRoot}/fehlt`, 'usb'));
    expect((await post(app, '/api/targets', BODY, cookie)).json()).toEqual({ error: { code: 'path_not_found' } });
  });
});

describe('POST /api/targets/test with a kind that is offered', () => {
  it('hands the body with a name filled in to the handler and answers what it found', async () => {
    await open();
    handler.test.mockResolvedValueOnce({ ok: true, folder: 'new', freeBytes: 10, totalBytes: 20 });
    const { name: _name, ...unnamed } = BODY;
    const res = await post(app, '/api/targets/test', unnamed, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ folder: 'new', freeBytes: 10, totalBytes: 20 });
    expect(handler.parse).toHaveBeenCalledExactlyOnceWith({ ...unnamed, name: 'Verbindungstest' });
    expect(handler.test).toHaveBeenCalledExactlyOnceWith(PARSED, expect.objectContaining({ targets: t.targets }));
    expect(handler.add).not.toHaveBeenCalled();
  });

  it('answers a refusal of the handler by its code', async () => {
    await open();
    handler.test.mockResolvedValueOnce({ ok: false, code: 'nas_share_missing' });
    const res = await post(app, '/api/targets/test', BODY, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'nas_share_missing' } });
  });

  it('answers invalid_input at kind for a handler without a test', async () => {
    await open();
    const test = handler.test;
    (fake.handler as { test?: unknown }).test = undefined;
    try {
      const res = await post(app, '/api/targets/test', BODY, cookie);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: { code: 'invalid_input', field: 'kind' } });
    } finally {
      fake.handler.test = test;
    }
  });
});

describe('a stored target of a kind with a handler', () => {
  it('is checked by its handler: shared and refused for the list, the longer limit for a run', async () => {
    await open();
    const nas = storeNas();
    await get(app, '/api/targets', cookie);
    expect(handler.check).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: nas.id }), expect.any(AbortSignal), { name: 'check', refuse: true }, expect.any(Object),
    );
    await t.targetService.check(nas.id, undefined, { limit: 'runCheck' });
    expect(handler.check).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: nas.id }), expect.any(AbortSignal), { name: 'runCheck', refuse: false }, expect.any(Object),
    );
  });

  it('is not reachable, without a limit, when its check throws anything else', async () => {
    await open();
    const nas = storeNas();
    handler.check.mockRejectedValueOnce(new Error('unerwartet'));
    expect(await t.targetService.check(nas.id)).toEqual({ reachable: false, freeBytes: null, totalBytes: null });
  });

  it('is reached as its handler says', async () => {
    await open();
    const nas = storeNas();
    expect(t.targetService.access(nas)).toEqual({ location: 'rclone:ziel:backup/NAS', passwordFile: '/nirgends' });
  });

  it('is in the emergency file as its handler says', async () => {
    await open();
    const nas = storeNas();
    handler.emergency.mockReturnValue({
      file: { name: 'NAS', kind: 'nas', repoId: nas.repoId, path: 'backup/unraid-backup', host: 'nas.fritz.box', user: 'unraid-app' },
      page: { name: 'NAS', kind: 'nas', host: 'nas.fritz.box', share: 'backup', user: 'unraid-app', path: 'unraid-backup' },
    });
    const file = await emergencyFile([nas], () => [], '1.0.0', new Date('2026-12-03T10:00:00.000Z'));
    expect(file.targets).toEqual([
      { name: 'NAS', kind: 'nas', repoId: nas.repoId, path: 'backup/unraid-backup', host: 'nas.fritz.box', user: 'unraid-app' },
    ]);
    expect(handler.emergency).toHaveBeenCalledWith(nas);
  });

  it('is removed as any other', async () => {
    await open();
    const nas = storeNas();
    expect((await del(app, `/api/targets/${nas.id}`, cookie)).statusCode).toBe(204);
    expect(t.targets.list()).toEqual([]);
  });
});
