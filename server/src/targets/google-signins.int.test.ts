import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RcloneClient } from '../rclone/client.ts';
import { parseConfig, REMOTE, renderConfig } from '../rclone/config.ts';
import { testRcloneBinary } from '../rclone/test-binary.ts';
import { type FakeGoogle, startFakeGoogle, TEST_CLIENT } from '../rclone/test-google.test-helper.ts';
import { TargetSecrets } from '../secrets/targets.ts';
import { GoogleSignIns } from './google-signins.ts';

// A sign-in of the app at the stand-in for Google (its device flow over plain http with Node's fetch), then the real
// rclone 1.76.0 with the file of that sign-in, through the stand-in's proxy with the test certificate (Spec G20; F8).
// rclone starts only asynchronously here (RcloneClient spawns): the stand-in lives in this process. Real timers only:
// the stand-in's interval is 5 s, so the sign-in takes one pause of 5 s. What it cannot show: that the real Google
// answers like the stand-in (acceptance).

const HOOK_TIMEOUT = 60_000;

describe('GoogleSignIns with the real rclone', { timeout: 30_000 }, () => {
  let binary: string;
  let tmp: string;
  let fake: FakeGoogle | null;
  let signIns: GoogleSignIns | null;
  /** Every rclone of a test ends with it at the latest: afterEach aborts and waits. */
  let controller: AbortController;
  let pending: Promise<unknown>[];

  beforeAll(() => {
    // Before any stand-in listens: testRcloneBinary asks rclone for its version synchronously.
    binary = testRcloneBinary();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-gsignins-int-'));
    fake = null;
    signIns = null;
    controller = new AbortController();
    pending = [];
  });

  afterEach(async () => {
    controller.abort();
    await Promise.allSettled(pending);
    await signIns?.close();
    await fake?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }, HOOK_TIMEOUT);

  function track<T>(call: Promise<T>): Promise<T> {
    pending.push(call.catch(() => undefined));
    return call;
  }

  it('hands over a file that rclone takes as it is', async () => {
    // Every access the stand-in hands out lives 8 s: Go's oauth2 in rclone renews up to 10 s before the expiry, so it
    // takes the sign-in's access as expired at once and must renew it, while the stand-in still takes every fresh
    // access for 8 s (time enough between rclone's renewal and its request to Drive, also on a loaded machine).
    fake = await startFakeGoogle({ expiresInS: 8, device: { pendingPolls: 0 } });
    const targetSecrets = new TargetSecrets(path.join(tmp, 'config'));
    signIns = new GoogleSignIns({
      clients: { get: () => TEST_CLIENT },
      targetSecrets,
      endpoints: fake.endpoints,
      times: { signInMs: 25_000, keepMs: 60_000, pollMinMs: 0, slowDownMs: 0 },
    });
    const own = signIns;
    const { signInId } = await own.start();
    await vi.waitFor(() => expect(own.state(signInId).phase).toBe('signed_in'), { timeout: 15_000, interval: 100 });
    const { configFile } = own.signedIn(signInId);
    const written = fs.readFileSync(configFile, 'utf8');
    const before = parseConfig(written)[REMOTE]!;
    expect(JSON.parse(before.token!)).toMatchObject({ access_token: 'A1', token_type: 'Bearer', refresh_token: 'R0' });
    expect(written).toBe(renderConfig({
      [REMOTE]: { type: 'drive', clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret, token: before.token! },
    }));

    // The access counts as expired for rclone; it renews it with R0 and writes the new one into the same file.
    const rclone = new RcloneClient({ binary, cacheDir: path.join(tmp, 'cache'), network: fake.network });
    expect(await track(rclone.about(configFile, controller.signal))).toEqual({
      totalBytes: 16_106_127_360, usedBytes: 1_048_576, freeBytes: 16_105_078_784,
    });

    const after = parseConfig(fs.readFileSync(configFile, 'utf8'))[REMOTE]!;
    // A renewed access (A2 or later: an access that lives 8 s counts as expired at once for Go's oauth2, which renews
    // up to 10 s before the expiry, so rclone may renew again for its next request) with the same refresh token.
    const renewed = JSON.parse(after.token!) as { access_token: string; refresh_token: string };
    expect(renewed.access_token).toMatch(/^A([2-9]|\d{2,})$/);
    expect(renewed.refresh_token).toBe('R0');
    // Only the line token changed: rclone took the rest of the file as it is.
    expect({ ...after, token: '' }).toEqual({ ...before, token: '' });
    // Every renewal with R0 and the client of the sign-in's file, by HTTP Basic (probe P1).
    const renewals = fake.tokenRequests.filter((request) => request.grant === 'refresh_token');
    expect(renewals.length).toBeGreaterThan(0);
    for (const renewal of renewals) {
      expect(renewal).toEqual({ grant: 'refresh_token', refreshToken: 'R0', clientId: TEST_CLIENT.clientId, basic: true });
    }
    expect(fs.readdirSync(path.dirname(configFile))).toEqual(['rclone.conf']);
    // The sign-in still hands over the same file, now with the renewed access.
    expect(own.signedIn(signInId).configFile).toBe(configFile);
  });
});
