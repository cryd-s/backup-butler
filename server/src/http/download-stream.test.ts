import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResticError, type DumpCall } from '../restic/client.ts';
import type { OpenDownload } from '../restore/reader.ts';
import { WindowsZipError } from '../restore/windows-zip.ts';
import { contentDisposition, streamDownload, windowsAsking, type DownloadEnd } from './download-stream.ts';

// Sending a download alone: a stream as restic gives it (`dump`), a lease of the gate, a Fastify answer.

/** A download as restic gives it: `bytes` at once, then the end the test decides (restic's order: the stream ends first). */
function heldDump(bytes: string): DumpCall & { end(how: 'ok' | Error): void } {
  const stream = new PassThrough();
  stream.write(Buffer.from(bytes));
  const ended = Promise.withResolvers<'ok' | Error>();
  const done = ended.promise.then((how) => {
    if (how !== 'ok') throw how;
    stream.end();
  });
  done.catch(() => stream.destroy());
  return { stream, done, end: (how) => ended.resolve(how) };
}

interface Served {
  app: FastifyInstance;
  call: ReturnType<typeof heldDump>;
  leave: ReturnType<typeof vi.fn<() => void>>;
  ends: DownloadEnd[];
  /** What streamDownload handed to onUnexpected. */
  unexpected: unknown[];
  browser: { gone: boolean; settled: boolean };
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/** An app whose GET /d sends one download of `name` with the bytes '012' (or `bytes`), held until the test ends it. */
function serve(name: string, zip: boolean, bytes = '012'): Served {
  const app = Fastify();
  apps.push(app);
  const call = heldDump(bytes);
  const leave = vi.fn<() => void>();
  const ends: DownloadEnd[] = [];
  const unexpected: unknown[] = [];
  const browser = { gone: false, settled: false };
  // A header every answer carries, set by a hook: the download carries it too.
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
  });
  app.get('/d', async (request, reply) => {
    reply.raw.on('close', () => {
      if (browser.settled || reply.raw.writableFinished) return;
      browser.gone = true;
    });
    const opened: OpenDownload = { name, zip, call, lease: { signal: new AbortController().signal, leave } };
    streamDownload(reply, opened, browser, (end) => ends.push(end), (err) => unexpected.push(err));
    return reply;
  });
  return { app, call, leave, ends, unexpected, browser };
}

/** A GET over a real socket: the whole answer as text (latin1), once the server closed it, whatever way. */
async function rawGet(app: FastifyInstance, url: string): Promise<{ first: Promise<void>; closed: Promise<string>; socket: net.Socket }> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const socket = net.connect(port, '127.0.0.1');
  const first = Promise.withResolvers<void>();
  let data = '';
  socket.setEncoding('latin1');
  socket.on('data', (chunk: string) => {
    data += chunk;
    first.resolve();
  });
  // A reset counts as a close: the test reads what came before it.
  socket.on('error', () => {});
  const closed = new Promise<string>((resolve) => socket.on('close', () => resolve(data)));
  socket.write(`GET ${url} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n`);
  return { first: first.promise, closed, socket };
}

function bodyOf(text: string): string {
  return text.slice(text.indexOf('\r\n\r\n') + 4);
}

describe('streamDownload', () => {
  it('ends the answer only after restic ended well and destroys it otherwise', async () => {
    const well = serve('Vertr\u00e4ge.zip', true);
    let answered = false;
    const answer = well.app.inject({ method: 'GET', url: '/d' }).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(well.call.stream.readableLength).toBe(0));
    // The bytes went out, restic has not ended: the answer is not over.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    expect(well.ends).toEqual([]);
    well.call.end('ok');
    const res = await answer;
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('012');
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe(contentDisposition('Vertr\u00e4ge.zip'));
    expect(res.headers['cache-control']).toBe('no-store');
    await vi.waitFor(() => expect(well.ends).toEqual([{ kind: 'sent', bytes: 3 }]));
    expect(well.browser.settled).toBe(true);

    // restic fails after the head and three bytes: no closing chunk, the connection is destroyed.
    const failed = serve('a.txt', false);
    const download = await rawGet(failed.app, '/d');
    await download.first;
    const error = new ResticError('dump', 'other', 1, 'kaputt');
    failed.call.end(error);
    const text = await download.closed;
    expect(text).toMatch(/^HTTP\/1\.1 200/);
    expect(text).toMatch(/content-type: application\/octet-stream/i);
    expect(text).toMatch(/transfer-encoding: chunked/i);
    expect(bodyOf(text)).toBe('3\r\n012\r\n');
    await vi.waitFor(() => expect(failed.ends).toEqual([{ kind: 'failed', error }]));
    expect(failed.browser.settled).toBe(true);
  });

  it('lets the lease leave once restic ended, also when the browser went', async () => {
    // restic ended well: the lease leaves at once, also before the answer has ended.
    const well = serve('a.txt', false);
    const stream = well.call.stream as PassThrough;
    const answer = well.app.inject({ method: 'GET', url: '/d' });
    await vi.waitFor(() => expect(stream.readableLength).toBe(0));
    expect(well.leave).not.toHaveBeenCalled();
    well.call.end('ok');
    await well.call.done;
    await vi.waitFor(() => expect(well.leave).toHaveBeenCalledTimes(1));
    expect((await answer).body).toBe('012');
    await vi.waitFor(() => expect(well.ends).toHaveLength(1));
    expect(well.leave).toHaveBeenCalledTimes(1);

    // The browser goes mid-download: the stream is destroyed, restic ends (cancelled), the lease leaves, the end is `gone`.
    const gone = serve('a.txt', false);
    const destroyed = new Promise<void>((resolve) => gone.call.stream.on('close', () => resolve()));
    const download = await rawGet(gone.app, '/d');
    await download.first;
    download.socket.destroy();
    await destroyed;
    expect(gone.leave).not.toHaveBeenCalled();
    gone.call.end(new ResticError('dump', 'cancelled', null, ''));
    await vi.waitFor(() => expect(gone.ends).toEqual([{ kind: 'gone' }]));
    expect(gone.leave).toHaveBeenCalledTimes(1);
    expect(gone.browser).toEqual({ gone: true, settled: true });
  });

  // As before the extraction: what fails after restic ended goes to onUnexpected (the app logs it), never silently.
  it('hands what fails after restic ended to onUnexpected', async () => {
    const failed = serve('a.txt', false);
    const download = await rawGet(failed.app, '/d');
    await download.first;
    const broken = new Error('kaputt');
    const destroy = vi.spyOn(http.ServerResponse.prototype, 'destroy').mockImplementationOnce(() => {
      throw broken;
    });
    failed.call.end(new ResticError('dump', 'other', 1, 'kaputt'));
    // The pipeline still ends the answer: the connection closes, without a closing chunk.
    expect(bodyOf(await download.closed)).toBe('3\r\n012\r\n');
    expect(destroy).toHaveBeenCalled();
    await vi.waitFor(() => expect(failed.unexpected).toEqual([broken]));
    expect(failed.ends).toEqual([]);
    expect(failed.leave).toHaveBeenCalledTimes(1);

    // A throw of onEnd goes there too.
    const well = serve('a.txt', false);
    const thrown = new Error('Protokoll kaputt');
    const unexpected: unknown[] = [];
    well.app.get('/e', async (_request, reply) => {
      const opened: OpenDownload = { name: 'a.txt', zip: false, call: well.call, lease: { signal: new AbortController().signal, leave: well.leave } };
      streamDownload(reply, opened, { gone: false, settled: false }, () => {
        throw thrown;
      }, (err) => unexpected.push(err));
      return reply;
    });
    const answer = well.app.inject({ method: 'GET', url: '/e' });
    well.call.end('ok');
    expect((await answer).body).toBe('012');
    await vi.waitFor(() => expect(unexpected).toEqual([thrown]));
  });
});

describe('windowsAsking', () => {
  const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  it('asks for Windows names only for a browser on Windows', () => {
    for (const userAgent of [
      CHROME, `${CHROME} Edg/131.0.0.0`, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    ]) {
      expect(windowsAsking(userAgent), userAgent).toBe(true);
    }
    for (const userAgent of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'curl/8.10.1', 'WindowsXYZ', '', undefined,
    ]) {
      expect(windowsAsking(userAgent), String(userAgent)).toBe(false);
    }
  });
});

describe('streamDownload of a ZIP for Windows', () => {
  /**
   * A ZIP for Windows that ends as `error` after its first bytes, as windowsZip ends: its stream destroyed without an
   * error event, then `done` rejects. `closedFirst`: `done` rejects only after the answer has closed, so that the route
   * has taken the closed answer for a browser that went (windowsZip waits for restic's end before it rejects); else at
   * once, before the route sees the answer close.
   */
  async function endedBy(error: WindowsZipError, closedFirst: boolean): Promise<{ served: Served; text: string; goneSeen: boolean }> {
    const served = serve('Vertr\u00e4ge.zip', true, 'PK');
    const download = await rawGet(served.app, '/d');
    await download.first;
    served.call.stream.destroy();
    let text = '';
    if (closedFirst) {
      text = await download.closed;
      await vi.waitFor(() => expect(served.browser.gone).toBe(true));
    }
    const goneSeen = served.browser.gone;
    served.call.end(error);
    if (!closedFirst) text = await download.closed;
    await vi.waitFor(() => expect(served.ends).toHaveLength(1));
    return { served, text, goneSeen };
  }

  it('ends as gone, never as failed, when the ZIP says its reader went, in either order', async () => {
    for (const closedFirst of [false, true]) {
      const { served, goneSeen } = await endedBy(new WindowsZipError('reader_gone'), closedFirst);
      expect(goneSeen, String(closedFirst)).toBe(closedFirst);
      expect(served.ends, String(closedFirst)).toEqual([{ kind: 'gone' }]);
      expect(served.leave).toHaveBeenCalledTimes(1);
    }
  });

  it('ends as failed when the ZIP stopped on its own, also after the route took its closed answer for a browser that went', async () => {
    for (const closedFirst of [false, true]) {
      const error = new WindowsZipError('too_large');
      const { served, text, goneSeen } = await endedBy(error, closedFirst);
      expect(goneSeen, String(closedFirst)).toBe(closedFirst);
      expect(served.ends, String(closedFirst)).toEqual([{ kind: 'failed', error }]);
      // No closing chunk: the browser keeps no cut-off ZIP as complete.
      expect(bodyOf(text)).toBe('2\r\nPK\r\n');
      expect(served.leave).toHaveBeenCalledTimes(1);
    }
  });
});
