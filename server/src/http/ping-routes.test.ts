import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunEvents } from '../runs/events.ts';
import { NotifySecrets } from '../secrets/notify.ts';
import { Heartbeat } from '../notify/heartbeat.ts';
import type { PingResult } from '../notify/ping.ts';
import { del, get, makeApp, patch, post, put, signedIn, type TestApp } from './test-helpers.ts';

const ADDRESS = 'https://hc-ping.com/geheim-123';
let t: TestApp;
let cookie: string;
let called: string[];
let answer: () => Promise<PingResult>;

async function build(demo = false): Promise<void> {
  const values = new Map<string, string>();
  called = [];
  answer = async () => ({ ok: true });
  let secrets: NotifySecrets | undefined;
  const files = () => (secrets ??= new NotifySecrets(t.configDir));
  const ping = new Heartbeat({
    settings: { get: (key) => values.get(key) ?? null, set: (key, value) => { values.set(key, value); }, delete: (key) => { values.delete(key); } },
    secrets: { get: (name) => files().get(name), set: (name, value) => files().set(name, value), remove: (name) => files().remove(name) },
    runs: { finishedBetween: () => [] }, events: new RunEvents(), log: () => {},
    send: (address) => { called.push(address); return answer(); },
  });
  t = await makeApp({ demo, ping });
  cookie = await signedIn(t.app);
}

beforeEach(() => build());
afterEach(() => t.close());

describe('/api/ping', () => {
  it('needs a sign-in', async () => {
    expect((await get(t.app, '/api/ping')).statusCode).toBe(401);
    expect((await put(t.app, '/api/ping', { address: ADDRESS })).statusCode).toBe(401);
  });

  it('saves, switches and removes, and never answers the address', async () => {
    const saved = await put(t.app, '/api/ping', { address: ` ${ADDRESS}/ ` }, cookie);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ set: true, enabled: true, host: 'hc-ping.com' });
    expect((await patch(t.app, '/api/ping', { enabled: false }, cookie)).json()).toMatchObject({ set: true, enabled: false });
    const read = await get(t.app, '/api/ping', cookie);
    expect(saved.body + read.body).not.toContain('geheim');
    expect((await del(t.app, '/api/ping', cookie)).statusCode).toBe(204);
    expect((await get(t.app, '/api/ping', cookie)).json()).toMatchObject({ set: false, host: null });
  });

  it('refuses what is no address, an unknown field and a switch without an address', async () => {
    const wrong = await put(t.app, '/api/ping', { address: 'https://ich:geheim@x/y' }, cookie);
    expect([wrong.statusCode, wrong.json()]).toEqual([400, { error: { code: 'ping_address_invalid', field: 'address' } }]);
    expect((await put(t.app, '/api/ping', { address: ADDRESS, mehr: 1 }, cookie)).statusCode).toBe(400);
    expect((await patch(t.app, '/api/ping', { enabled: 'ja' }, cookie)).statusCode).toBe(400);
    expect((await patch(t.app, '/api/ping', { enabled: true }, cookie)).statusCode).toBe(404);
    expect((await del(t.app, '/api/ping', cookie)).statusCode).toBe(404);
  });

  it('tests the typed address or the stored one, one at a time', async () => {
    expect((await post(t.app, '/api/ping/test', undefined, cookie)).statusCode).toBe(404);
    expect((await post(t.app, '/api/ping/test', { address: ADDRESS }, cookie)).json()).toEqual({ ok: true });
    await put(t.app, '/api/ping', { address: ADDRESS }, cookie);
    let release = (_: PingResult): void => {};
    answer = () => new Promise((resolve) => { release = resolve; });
    const first = post(t.app, '/api/ping/test', undefined, cookie);
    while (called.length < 2) await new Promise((resolve) => setImmediate(resolve));
    expect((await post(t.app, '/api/ping/test', undefined, cookie)).statusCode).toBe(409);
    release({ ok: false, code: 'ping_not_found' });
    expect((await first).json()).toEqual({ ok: false, code: 'ping_not_found' });
  });

  it('in the demo calls nothing outside', async () => {
    await t.close();
    await build(true);
    expect((await put(t.app, '/api/ping', { address: ADDRESS }, cookie)).json()).toMatchObject({ error: { code: 'notify_demo_local_only' } });
    expect((await put(t.app, '/api/ping', { address: 'http://127.0.0.1:9/x' }, cookie)).statusCode).toBe(200);
    expect(called).toEqual([]);
  });
});
