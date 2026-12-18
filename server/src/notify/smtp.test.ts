import net from 'node:net';
import tls from 'node:tls';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { describe, expect, it, vi } from 'vitest';
import type { EmailSecurity, NotifyFailureCode } from '../api-types.ts';
import type { EmailConfig, OutgoingMessage, SendResult } from './channel.ts';
import { sendEmail, type SmtpOptions } from './smtp.ts';
import { TEST_TLS, type TestPair } from './tls-fixtures.test-helper.ts';

// The app's own SMTP sender (Design 10, 9.3) against smtp-server on 127.0.0.1 (ZD23), and, for what smtp-server cannot
// play (an answer that is no SMTP, silence, answers split oddly), against a raw node:net server in this file.

const USER = 'test-benutzer';
const PASSWORD = 'test-passwort-123';
const FROM = 'backup@example.org';
const TO = 'besitzer@example.org';
/** Monday 14 December 2026, 08:00 local time, in every time zone. */
const NOW = new Date(2026, 11, 14, 8, 0, 0);
const TRUST: SmtpOptions = { ca: TEST_TLS.ca, now: () => NOW };

const MESSAGE: OutgoingMessage = {
  subject: 'Backup auf unraid: Testnachricht',
  body: 'Das ist eine Testnachricht.\nZweite Zeile.',
  shortBody: 'Das ist eine Testnachricht.',
};

interface ConfigPatch {
  host?: string; security?: EmailSecurity; user?: string; password?: string | null; pinnedCert?: string | null;
  from?: string; to?: string; serverName?: string;
}

function config(port: number, patch: ConfigPatch = {}): EmailConfig {
  return {
    kind: 'email',
    settings: {
      provider: 'other',
      host: patch.host ?? '127.0.0.1',
      port,
      security: patch.security ?? 'starttls',
      user: patch.user ?? USER,
      from: patch.from ?? FROM,
      to: patch.to ?? TO,
    },
    password: patch.password === undefined ? PASSWORD : patch.password,
    pinnedCert: patch.pinnedCert ?? null,
    serverName: patch.serverName ?? 'unraid',
  };
}

function failed(code: NotifyFailureCode, sha256?: string): SendResult {
  return sha256 === undefined ? { ok: false, failure: { code } } : { ok: false, failure: { code, certificate: { sha256 } } };
}

/** An error as smtp-server's handlers take it: responseCode sets the answer. */
function answer(responseCode: number, text = 'Abgelehnt'): Error & { responseCode: number } {
  return Object.assign(new Error(text), { responseCode });
}

// ---------------------------------------------------------------------------------------------------------------
// smtp-server on 127.0.0.1

interface Mail { from: string; to: string[]; raw: string; secure: boolean; user: unknown }
interface SignIn { method: string; username: string | undefined; password: string | null | undefined; secure: boolean }
interface Mailbox { port: number; mails: Mail[]; signIns: SignIn[]; connections: number; close(): Promise<void> }

/**
 * smtp-server on 127.0.0.1, port 0, with TEST_TLS.server (or the pair given): STARTTLS on offer unless `secure`,
 * sign-in required, USER with PASSWORD accepted. Every message lands whole in `mails`.
 */
async function startMailbox(options: SMTPServerOptions = {}, pair: TestPair = TEST_TLS.server): Promise<Mailbox> {
  const box: Mailbox = { port: 0, mails: [], signIns: [], connections: 0, close: async () => {} };
  const server = new SMTPServer({
    key: pair.key,
    cert: pair.cert,
    name: 'localhost',
    logger: false,
    disableReverseLookup: true,
    closeTimeout: 1_000,
    onConnect(_session, callback) {
      box.connections += 1;
      callback();
    },
    onAuth(auth, session, callback) {
      box.signIns.push({ method: auth.method, username: auth.username, password: auth.password, secure: session.secure });
      if (auth.username === USER && auth.password === PASSWORD) callback(null, { user: USER });
      else callback(answer(535));
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        box.mails.push({
          from: session.envelope.mailFrom === false ? '' : session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map((rcpt) => rcpt.address),
          raw: Buffer.concat(chunks).toString('utf8'),
          secure: session.secure,
          user: session.user,
        });
        callback();
      });
    },
    ...options,
  });
  server.on('error', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  box.port = (server.server.address() as net.AddressInfo).port;
  box.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return box;
}

/** onData that reads the message and then answers with `error`. */
function refuseData(error: Error): SMTPServerOptions['onData'] {
  return (stream, _session, callback) => {
    stream.on('data', () => {});
    stream.on('end', () => callback(error));
  };
}

async function withMailbox(options: SMTPServerOptions, run: (box: Mailbox) => Promise<void>, pair?: TestPair): Promise<void> {
  const box = await startMailbox(options, pair);
  try {
    await run(box);
  } finally {
    await box.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The raw node:net server

interface Raw { port: number; received: string[]; close(): Promise<void> }

/**
 * A raw server on 127.0.0.1, port 0: `onConnect` gets each socket and a function that hands every whole line the
 * client sends (without CRLF) to `onLine`; `received` collects those lines.
 */
async function startRaw(
  onConnect: (socket: net.Socket) => void,
  onLine: (line: string, socket: net.Socket) => void = () => {},
): Promise<Raw> {
  const sockets = new Set<net.Socket>();
  const received: string[] = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        received.push(line);
        onLine(line, socket);
      }
    });
    onConnect(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function withRaw(raw: Raw, run: (raw: Raw) => Promise<void>): Promise<void> {
  try {
    await run(raw);
  } finally {
    await raw.close();
  }
}

/** Writes the pieces one after another, a few milliseconds apart, so they arrive as separate chunks. */
async function dribble(socket: net.Socket, pieces: string[]): Promise<void> {
  for (const piece of pieces) {
    if (socket.destroyed) return;
    socket.write(Buffer.from(piece, 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** A plain SMTP dialogue for the raw server: answers each command, takes DATA up to the dot. */
function plainDialogue(answers: Partial<Record<'EHLO' | 'MAIL' | 'RCPT' | 'DATA' | 'DOT' | 'QUIT', string[] | null>> = {}) {
  let inData = false;
  return (line: string, socket: net.Socket): void => {
    if (inData) {
      if (line === '.') {
        inData = false;
        const pieces = answers.DOT === undefined ? ['250 OK\r\n'] : answers.DOT;
        if (pieces) void dribble(socket, pieces);
      }
      return;
    }
    const verb = line.slice(0, 4).toUpperCase() as 'EHLO' | 'MAIL' | 'RCPT' | 'DATA' | 'QUIT';
    const fallback: Record<string, string[]> = {
      EHLO: ['250-localhost\r\n250 8BITMIME\r\n'], MAIL: ['250 OK\r\n'], RCPT: ['250 OK\r\n'], DATA: ['354 Los\r\n'],
      QUIT: ['221 Tschüs\r\n'],
    };
    const pieces = answers[verb] === undefined ? fallback[verb] ?? ['500 Unbekannt\r\n'] : answers[verb];
    if (verb === 'DATA' && pieces?.join('').startsWith('354')) inData = true;
    if (pieces) void dribble(socket, pieces);
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading what arrived

/** Head (unfolded, by lower-case name) and the raw body of a message as smtp-server handed it over. */
function parse(raw: string): { head: Map<string, string>; headRaw: string; body: string } {
  const split = raw.indexOf('\r\n\r\n');
  const headRaw = raw.slice(0, split);
  const head = new Map<string, string>();
  for (const line of headRaw.replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    head.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { head, headRaw, body: raw.slice(split + 4) };
}

/** Decodes RFC 2047 encoded words (B encoding, UTF-8); whitespace between two encoded words falls away. */
function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=/gi, (_all, data: string) => Buffer.from(data, 'base64').toString('utf8'));
}

function decodeBody(body: string): string {
  return Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

function elapsedSince(start: number): number {
  return performance.now() - start;
}

// ---------------------------------------------------------------------------------------------------------------

describe('sendEmail against smtp-server', () => {
  it('sends over TLS from the start', async () => {
    await withMailbox({ secure: true }, async (box) => {
      expect(await sendEmail(config(box.port, { security: 'tls' }), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(box.mails).toHaveLength(1);
      expect(box.mails[0]).toMatchObject({ from: FROM, to: [TO], secure: true, user: USER });
    });
  });

  it('sends over STARTTLS', async () => {
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port, { security: 'starttls' }), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(box.mails).toHaveLength(1);
      expect(box.mails[0]).toMatchObject({ from: FROM, to: [TO], secure: true, user: USER });
      expect(box.signIns).toEqual([{ method: 'PLAIN', username: USER, password: PASSWORD, secure: true }]);
    });
  });

  it('without STARTTLS on offer ends as mail_no_starttls', async () => {
    // The server would even take a password in clear text; the app must not give it one.
    await withMailbox({ hideSTARTTLS: true, allowInsecureAuth: true }, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual(failed('mail_no_starttls'));
      expect(box.signIns).toEqual([]);
      expect(box.mails).toEqual([]);
    });
  });

  it('signs in with PLAIN, and with LOGIN when only LOGIN is offered', async () => {
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(box.signIns.map((s) => s.method)).toEqual(['PLAIN']);
    });
    await withMailbox({ authMethods: ['LOGIN'] }, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(box.signIns).toEqual([{ method: 'LOGIN', username: USER, password: PASSWORD, secure: true }]);
      expect(box.mails).toHaveLength(1);
    });
  });

  it('sends without a user when the server allows it', async () => {
    await withMailbox({ authOptional: true }, async (box) => {
      expect(await sendEmail(config(box.port, { user: '', password: null }), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(box.signIns).toEqual([]);
      expect(box.mails).toHaveLength(1);
      expect(box.mails[0]!.secure).toBe(true);
    });
    // „Keine": a mail server at home without encryption and without sign-in.
    await withMailbox({ authOptional: true, disabledCommands: ['STARTTLS'] }, async (box) => {
      const result = await sendEmail(config(box.port, { security: 'none', user: '', password: null }), MESSAGE, TRUST);
      expect(result).toEqual({ ok: true });
      expect(box.mails).toHaveLength(1);
      expect(box.mails[0]!.secure).toBe(false);
    });
  });

  it('only CRAM-MD5 on offer ends as mail_auth_unsupported', async () => {
    await withMailbox({ authMethods: ['CRAM-MD5'] }, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual(failed('mail_auth_unsupported'));
      expect(box.signIns).toEqual([]);
      expect(box.mails).toEqual([]);
    });
  });

  it('never sends a password before TLS', async () => {
    // STARTTLS: the sign-in comes only after the upgrade, even where the server would take it in clear text.
    await withMailbox({ allowInsecureAuth: true }, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(box.signIns).toEqual([{ method: 'PLAIN', username: USER, password: PASSWORD, secure: true }]);
    });

    // „Keine" with a user: refused before connecting, never sent in clear text.
    await withMailbox({ allowInsecureAuth: true, disabledCommands: ['STARTTLS'] }, async (box) => {
      expect(await sendEmail(config(box.port, { security: 'none' }), MESSAGE, TRUST)).toEqual(failed('mail_tls_failed'));
      expect(box.connections).toBe(0);
      expect(box.signIns).toEqual([]);
    });

    const secrets = [PASSWORD, Buffer.from(PASSWORD).toString('base64'), Buffer.from(`\0${USER}\0${PASSWORD}`).toString('base64')];
    const noSecretIn = (raw: Raw): void => {
      for (const line of raw.received) {
        expect(line.toUpperCase().startsWith('AUTH')).toBe(false);
        for (const secret of secrets) expect(line).not.toContain(secret);
      }
    };

    // STARTTLS on offer, but refused when asked (for now, or for good): no fall back to clear text.
    for (const [refusal, expected] of [['454 TLS gerade nicht\r\n', 'mail_busy'], ['502 Nein\r\n', 'mail_no_starttls']] as const) {
      await withRaw(
        await startRaw(
          (socket) => void dribble(socket, ['220 localhost ESMTP\r\n']),
          (line, socket) => {
            if (line.startsWith('EHLO')) void dribble(socket, ['250-localhost\r\n250-AUTH PLAIN LOGIN\r\n250 STARTTLS\r\n']);
            else if (line === 'STARTTLS') void dribble(socket, [refusal]);
            else void dribble(socket, ['250 OK\r\n']);
          },
        ),
        async (raw) => {
          expect(await sendEmail(config(raw.port), MESSAGE, TRUST)).toEqual(failed(expected));
          expect(raw.received).toEqual(['EHLO [127.0.0.1]', 'STARTTLS']);
          noSecretIn(raw);
        },
      );
    }

    // SSL/TLS against a server that only speaks clear text: no TLS, no word of SMTP from the app.
    await withRaw(
      await startRaw((socket) => void dribble(socket, ['220 localhost ESMTP\r\n']), plainDialogue({ EHLO: ['250-localhost\r\n250 AUTH PLAIN LOGIN\r\n'] })),
      async (raw) => {
        expect(await sendEmail(config(raw.port, { security: 'tls' }), MESSAGE, TRUST)).toEqual(failed('mail_tls_failed'));
        noSecretIn(raw);
        expect(raw.received.some((line) => line.startsWith('EHLO'))).toBe(false);
      },
    );
  });

  it('535 at sign-in is mail_auth_failed, 530 without sign-in mail_auth_required', async () => {
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port, { password: 'falsch' }), MESSAGE, TRUST)).toEqual(failed('mail_auth_failed'));
      expect(box.mails).toEqual([]);
    });
    await withMailbox({ authMethods: ['LOGIN'] }, async (box) => {
      expect(await sendEmail(config(box.port, { password: 'falsch' }), MESSAGE, TRUST)).toEqual(failed('mail_auth_failed'));
    });
    await withMailbox({}, async (box) => {
      const result = await sendEmail(config(box.port, { user: '', password: null }), MESSAGE, TRUST);
      expect(result).toEqual(failed('mail_auth_required'));
      expect(box.mails).toEqual([]);
    });
  });

  it('550 at MAIL FROM is mail_sender_refused, 451 mail_busy', async () => {
    for (const [code, expected] of [[550, 'mail_sender_refused'], [451, 'mail_busy']] as const) {
      await withMailbox({ onMailFrom: (_address, _session, callback) => callback(answer(code)) }, async (box) => {
        expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual(failed(expected));
        expect(box.mails).toEqual([]);
      });
    }
  });

  it('550 at RCPT TO is mail_recipient_refused, 452 mail_busy', async () => {
    for (const [code, expected] of [[550, 'mail_recipient_refused'], [452, 'mail_busy']] as const) {
      await withMailbox({ onRcptTo: (_address, _session, callback) => callback(answer(code)) }, async (box) => {
        expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual(failed(expected));
        expect(box.mails).toEqual([]);
      });
    }
  });

  it('554 at DATA is mail_refused, 450 mail_busy', async () => {
    for (const [code, expected] of [[554, 'mail_refused'], [450, 'mail_busy']] as const) {
      await withMailbox({ onData: refuseData(answer(code)) }, async (box) => {
        expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual(failed(expected));
      });
    }
  });

  it('an unknown certificate is mail_cert_untrusted with its fingerprint', async () => {
    // Without `ca` only the authorities of the system count, and none of them signed the test CA.
    const noCa: SmtpOptions = { now: () => NOW };
    await withMailbox({ secure: true }, async (box) => {
      const result = await sendEmail(config(box.port, { security: 'tls' }), MESSAGE, noCa);
      expect(result).toEqual(failed('mail_cert_untrusted', TEST_TLS.server.sha256));
      expect(box.signIns).toEqual([]);
      expect(box.mails).toEqual([]);
    });
    await withMailbox({}, async (box) => {
      const result = await sendEmail(config(box.port, { security: 'starttls' }), MESSAGE, noCa);
      expect(result).toEqual(failed('mail_cert_untrusted', TEST_TLS.server.sha256));
      expect(box.signIns).toEqual([]);
    });
  });

  it('a pinned certificate is taken without the authorities', async () => {
    const noCa: SmtpOptions = { now: () => NOW };
    // Name and expiry are not checked then: the fingerprint is stricter.
    for (const pair of [TEST_TLS.server, TEST_TLS.wrongName, TEST_TLS.expired]) {
      await withMailbox({ secure: true }, async (box) => {
        const result = await sendEmail(config(box.port, { security: 'tls', pinnedCert: pair.sha256 }), MESSAGE, noCa);
        expect(result).toEqual({ ok: true });
        expect(box.mails).toHaveLength(1);
      }, pair);
    }
    await withMailbox({}, async (box) => {
      const result = await sendEmail(config(box.port, { pinnedCert: TEST_TLS.server.sha256 }), MESSAGE, noCa);
      expect(result).toEqual({ ok: true });
    });
  });

  it('another certificate than the pinned one is mail_cert_changed', async () => {
    await withMailbox({ secure: true }, async (box) => {
      const result = await sendEmail(config(box.port, { security: 'tls', pinnedCert: TEST_TLS.server.sha256 }), MESSAGE, TRUST);
      expect(result).toEqual(failed('mail_cert_changed', TEST_TLS.other.sha256));
      expect(box.signIns).toEqual([]);
      expect(box.mails).toEqual([]);
    }, TEST_TLS.other);
    await withMailbox({}, async (box) => {
      const result = await sendEmail(config(box.port, { pinnedCert: TEST_TLS.server.sha256 }), MESSAGE, TRUST);
      expect(result).toEqual(failed('mail_cert_changed', TEST_TLS.other.sha256));
      expect(box.signIns).toEqual([]);
    }, TEST_TLS.other);
  });

  it('a wrong name is mail_cert_name, an expired certificate mail_cert_expired', async () => {
    for (const [pair, expected] of [[TEST_TLS.wrongName, 'mail_cert_name'], [TEST_TLS.expired, 'mail_cert_expired']] as const) {
      for (const security of ['tls', 'starttls'] as const) {
        await withMailbox({ secure: security === 'tls' }, async (box) => {
          expect(await sendEmail(config(box.port, { security }), MESSAGE, TRUST)).toEqual(failed(expected));
          expect(box.signIns).toEqual([]);
          expect(box.mails).toEqual([]);
        }, pair);
      }
    }
  });

  it('subject and display name in RFC 2047, body base64 in lines of 76 with CRLF, umlauts intact', async () => {
    const subject = 'Backup auf Tür-Server: Größere Änderung – ein sehr langer Betreff, der über mehrere kodierte Wörter gehen muss';
    const body = `Grüße aus dem Keller: äöüß ÄÖÜ € –\n${'Eine lange Zeile mit Umlauten äöü, '.repeat(12)}\n\nEnde.`;
    await withMailbox({}, async (box) => {
      const result = await sendEmail(config(box.port, { serverName: 'Tür-Server' }), { subject, body, shortBody: '' }, TRUST);
      expect(result).toEqual({ ok: true });
      const { head, headRaw, body: raw } = parse(box.mails[0]!.raw);

      const encoded = headRaw.match(/=\?[^?]+\?[BbQq]\?[^?]*\?=/g) ?? [];
      expect(encoded.length).toBeGreaterThan(2);
      for (const word of encoded) {
        expect(word.length).toBeLessThanOrEqual(75);
        expect(word.startsWith('=?UTF-8?B?')).toBe(true);
      }
      expect(head.get('subject')).toMatch(/^=\?UTF-8\?B\?/);
      expect(decodeWords(head.get('subject')!)).toBe(subject);
      expect(decodeWords(head.get('from')!)).toBe(`Backup auf Tür-Server <${FROM}>`);

      expect(raw.replace(/\r\n/g, '')).not.toMatch(/\n|\r/);
      const lines = raw.split('\r\n').filter((line) => line !== '');
      expect(lines.length).toBeGreaterThan(3);
      for (const line of lines.slice(0, -1)) expect(line).toHaveLength(76);
      expect(lines.at(-1)!.length).toBeLessThanOrEqual(76);
      for (const line of lines) expect(line).toMatch(/^[A-Za-z0-9+/=]+$/);
      expect(decodeBody(raw)).toBe(body.replace(/\n/g, '\r\n'));
    });
  });

  it('a display name in plain ASCII stays readable', async () => {
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(parse(box.mails[0]!.raw).head.get('from')).toBe(`Backup auf unraid <${FROM}>`);
    });
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port, { serverName: 'turm.lokal' }), MESSAGE, TRUST)).toEqual({ ok: true });
      expect(parse(box.mails[0]!.raw).head.get('from')).toBe(`"Backup auf turm.lokal" <${FROM}>`);
    });
  });

  it('a line beginning with a dot arrives unchanged', async () => {
    const body = '.versteckt\n..zwei Punkte\n.\nletzte Zeile';
    await withMailbox({}, async (box) => {
      const subject = '.Betreff mit Punkt';
      expect(await sendEmail(config(box.port), { subject, body, shortBody: '' }, TRUST)).toEqual({ ok: true });
      const { head, body: raw } = parse(box.mails[0]!.raw);
      expect(decodeBody(raw)).toBe(body.replace(/\n/g, '\r\n'));
      expect(decodeWords(head.get('subject')!)).toBe(subject);
    });
  });

  it('the head has From, To, Subject, Date, Message-ID, MIME-Version, Content-Type, Content-Transfer-Encoding and Auto-Submitted', async () => {
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port), MESSAGE, TRUST)).toEqual({ ok: true });
      const { head } = parse(box.mails[0]!.raw);
      expect([...head.keys()]).toEqual([
        'from', 'to', 'subject', 'date', 'message-id', 'mime-version', 'content-type', 'content-transfer-encoding',
        'auto-submitted',
      ]);
      expect(head.get('from')).toBe(`Backup auf unraid <${FROM}>`);
      expect(head.get('to')).toBe(TO);
      expect(decodeWords(head.get('subject')!)).toBe(MESSAGE.subject);
      // RFC 5322 with the local offset: the same moment as NOW, whatever the time zone of the machine.
      expect(head.get('date')).toMatch(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d [+-]\d{4}$/);
      expect(new Date(head.get('date')!).getTime()).toBe(NOW.getTime());
      expect(head.get('date')).toContain(' 14 Dec 2026 08:00:00 ');
      expect(head.get('message-id')).toMatch(/^<[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@example\.org>$/);
      expect(head.get('mime-version')).toBe('1.0');
      expect(head.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(head.get('content-transfer-encoding')).toBe('base64');
      expect(head.get('auto-submitted')).toBe('auto-generated');
    });
  });

  it('CR or LF in a field is refused before anything is sent', async () => {
    await withMailbox({ authOptional: true }, async (box) => {
      const cases: { patch: ConfigPatch; message?: OutgoingMessage }[] = [
        { patch: { from: 'backup@example.org\r\nRCPT TO:<fremd@example.org>' } },
        { patch: { to: 'besitzer@example.org\nRCPT TO:<fremd@example.org>' } },
        { patch: { user: 'test\rbenutzer' } },
        { patch: { password: 'test-passwort\n123' } },
        { patch: { host: '127.0.0.1\n' } },
        { patch: { serverName: 'unraid\r\nBcc: fremd@example.org' } },
      ];
      for (const { patch, message } of cases) {
        expect(await sendEmail(config(box.port, patch), message ?? MESSAGE, TRUST)).toEqual(failed('mail_refused'));
      }
      expect(box.connections).toBe(0);
      expect(box.mails).toEqual([]);
    });
  });

  it('control characters in the subject become one space each run, and the message goes', async () => {
    // The subject carries the name of an entry, and a folder name may hold a line break (review M5).
    await withMailbox({}, async (box) => {
      const subject = 'Backup auf unraid: Fotos\r\nBcc: fremd@example.org\twurde\u0000nicht\u007f\u0085gesichert';
      expect(await sendEmail(config(box.port), { ...MESSAGE, subject }, TRUST)).toEqual({ ok: true });
      const { head } = parse(box.mails[0]!.raw);
      expect(decodeWords(head.get('subject')!)).toBe('Backup auf unraid: Fotos Bcc: fremd@example.org wurde nicht gesichert');
      expect(head.has('bcc')).toBe(false);
      expect(box.mails[0]!.to).toEqual([TO]);
    });
  });

  it('whatever the verdict on the certificate throws ends as mail_tls_failed before anything is sent', async () => {
    // Without `ca` the authority is unknown, so node:tls itself does not read the certificate; only the verdict does.
    const noCa: SmtpOptions = { now: () => NOW };
    const spy = vi.spyOn(tls.TLSSocket.prototype, 'getPeerCertificate').mockImplementation(() => { throw new TypeError('kaputt'); });
    try {
      await withMailbox({ secure: true }, async (box) => {
        const result = await sendEmail(config(box.port, { security: 'tls', pinnedCert: TEST_TLS.server.sha256 }), MESSAGE, noCa);
        expect(result).toEqual(failed('mail_tls_failed'));
        expect(box.signIns).toEqual([]);
        expect(box.mails).toEqual([]);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('a user without a password is refused before anything is sent', async () => {
    await withMailbox({}, async (box) => {
      expect(await sendEmail(config(box.port, { password: null }), MESSAGE, TRUST)).toEqual(failed('mail_auth_failed'));
      expect(box.connections).toBe(0);
    });
  });
});

describe('sendEmail against a raw server', () => {
  it('a greeting that is no SMTP is mail_protocol', async () => {
    for (const greeting of ['HTTP/1.1 400 Bad Request\r\n\r\n', 'SSH-2.0-OpenSSH_9.9\r\n', '220-ok\r\n250 anders\r\n', 'HTTP/1.1 400']) {
      await withRaw(await startRaw((socket) => void dribble(socket, [greeting])), async (raw) => {
        const options: SmtpOptions = { ...TRUST, connectMs: 5_000, replyMs: 5_000, totalMs: 10_000 };
        expect(await sendEmail(config(raw.port, { security: 'none', user: '', password: null }), MESSAGE, options))
          .toEqual(failed('mail_protocol'));
      });
    }
  });

  it('silence after connecting is mail_timeout: the greeting within replyMs, the handshake of SSL/TLS within connectMs', async () => {
    await withRaw(await startRaw(() => {}), async (raw) => {
      const start = performance.now();
      const options: SmtpOptions = { ...TRUST, connectMs: 20_000, replyMs: 150, totalMs: 20_000 };
      expect(await sendEmail(config(raw.port), MESSAGE, options)).toEqual(failed('mail_timeout'));
      expect(elapsedSince(start)).toBeLessThan(10_000);
    });
    // The same with SSL/TLS: the handshake never comes.
    await withRaw(await startRaw(() => {}), async (raw) => {
      const start = performance.now();
      const options: SmtpOptions = { ...TRUST, connectMs: 150, replyMs: 20_000, totalMs: 20_000 };
      expect(await sendEmail(config(raw.port, { security: 'tls' }), MESSAGE, options)).toEqual(failed('mail_timeout'));
      expect(elapsedSince(start)).toBeLessThan(10_000);
    });
  });

  it('a greeting that comes after the connect limit but within the limit of an answer is waited for', async () => {
    // A server with a greeting pause (review M6): the 220 has the limit of an answer, not what is left of connecting.
    await withRaw(
      await startRaw((socket) => { setTimeout(() => void dribble(socket, ['220 localhost ESMTP\r\n']), 600); }, plainDialogue()),
      async (raw) => {
        const options: SmtpOptions = { ...TRUST, connectMs: 200, replyMs: 20_000, totalMs: 20_000 };
        expect(await sendEmail(config(raw.port, { security: 'none', user: '', password: null }), MESSAGE, options)).toEqual({ ok: true });
        expect(raw.received[0]).toBe('EHLO [127.0.0.1]');
      },
    );
  });

  it('a server that falls silent after a command ends as mail_timeout within the total limit', async () => {
    const plain = { security: 'none', user: '', password: null } as const;
    await withRaw(
      await startRaw((socket) => void dribble(socket, ['220 localhost ESMTP\r\n']), plainDialogue({ MAIL: null })),
      async (raw) => {
        const start = performance.now();
        const options: SmtpOptions = { ...TRUST, connectMs: 20_000, replyMs: 20_000, totalMs: 1_500 };
        expect(await sendEmail(config(raw.port, plain), MESSAGE, options)).toEqual(failed('mail_timeout'));
        expect(elapsedSince(start)).toBeLessThan(10_000);
        expect(raw.received).toContain(`MAIL FROM:<${FROM}>`);
      },
    );
    // And each answer has its own limit.
    await withRaw(
      await startRaw((socket) => void dribble(socket, ['220 localhost ESMTP\r\n']), plainDialogue({ RCPT: null })),
      async (raw) => {
        const start = performance.now();
        const options: SmtpOptions = { ...TRUST, connectMs: 20_000, replyMs: 150, totalMs: 20_000 };
        expect(await sendEmail(config(raw.port, plain), MESSAGE, options)).toEqual(failed('mail_timeout'));
        expect(elapsedSince(start)).toBeLessThan(10_000);
        expect(raw.received).toContain(`RCPT TO:<${TO}>`);
      },
    );
  });

  it('multi-line answers split oddly are read whole', async () => {
    const dialogue = plainDialogue({
      EHLO: ['250-localhost grü', 'ßt dich\r\n250-PIPEL', 'INING\r', '\n250-8BITMIME\r\n2', '50 SIZE 1000000\r\n'],
      MAIL: ['2', '50', ' OK\r\n'],
      RCPT: ['250-erster Teil\r\n250\r\n'],
      DATA: ['354 Los', ' geht', "'s\r\n"],
      DOT: ['250-Angenommen\r', '\n250 als 12345\r\n'],
    });
    await withRaw(
      await startRaw((socket) => void dribble(socket, ['220-localhost ESMTP\r\n220-zweite Zeile', '\r\n220 dritte\r\n']), dialogue),
      async (raw) => {
        const result = await sendEmail(config(raw.port, { security: 'none', user: '', password: null }), MESSAGE, TRUST);
        expect(result).toEqual({ ok: true });
        expect(raw.received.slice(0, 4)).toEqual(['EHLO [127.0.0.1]', `MAIL FROM:<${FROM}>`, `RCPT TO:<${TO}>`, 'DATA']);
        expect(raw.received).toContain('.');
      },
    );
  });

  it('text after the 220 of STARTTLS ends as mail_protocol, before any TLS', async () => {
    await withRaw(
      await startRaw(
        (socket) => void dribble(socket, ['220 localhost ESMTP\r\n']),
        (line, socket) => {
          if (line.startsWith('EHLO')) void dribble(socket, ['250-localhost\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n']);
          if (line === 'STARTTLS') void dribble(socket, ['220 Los\r\n250 untergeschoben\r\n']);
        },
      ),
      async (raw) => {
        expect(await sendEmail(config(raw.port), MESSAGE, TRUST)).toEqual(failed('mail_protocol'));
        expect(raw.received).toEqual(['EHLO [127.0.0.1]', 'STARTTLS']);
      },
    );
  });

  it('421 in the greeting is mail_busy, 554 mail_refused', async () => {
    for (const [greeting, expected] of [['421 zu viel los\r\n', 'mail_busy'], ['554 nicht mit dir\r\n', 'mail_refused']] as const) {
      await withRaw(await startRaw((socket) => void dribble(socket, [greeting])), async (raw) => {
        expect(await sendEmail(config(raw.port), MESSAGE, TRUST)).toEqual(failed(expected));
      });
    }
  });

  it('a refused connection is mail_unreachable, an unknown name on .invalid mail_address_unknown', async () => {
    const closed = await startRaw(() => {});
    const port = closed.port;
    await closed.close();
    expect(await sendEmail(config(port), MESSAGE, TRUST)).toEqual(failed('mail_unreachable'));

    const options: SmtpOptions = { ...TRUST, connectMs: 20_000, totalMs: 20_000 };
    expect(await sendEmail(config(25, { host: 'nirgends.invalid' }), MESSAGE, options)).toEqual(failed('mail_address_unknown'));
  }, 30_000);

  it('no failure carries text of the server', async () => {
    const text = 'Geheimer Text des Servers: Konto gesperrt wegen Verdacht auf Spam, siehe https://example.org/hilfe';
    await withMailbox({ onMailFrom: (_address, _session, callback) => callback(answer(550, text.repeat(20))) }, async (box) => {
      const result = await sendEmail(config(box.port), MESSAGE, TRUST);
      expect(result).toEqual(failed('mail_sender_refused'));
      expect(JSON.stringify(result)).not.toContain('Geheim');
      expect(JSON.stringify(result)).not.toContain(PASSWORD);
    });
    await withRaw(await startRaw((socket) => void dribble(socket, [`${text}\r\n`])), async (raw) => {
      const result = await sendEmail(config(raw.port), MESSAGE, TRUST);
      expect(result).toEqual(failed('mail_protocol'));
      expect(JSON.stringify(result)).not.toContain('Geheim');
    });
    await withMailbox({ secure: true }, async (box) => {
      const result = await sendEmail(config(box.port, { security: 'tls' }), MESSAGE, { now: () => NOW });
      expect(Object.keys(result)).toEqual(['ok', 'failure']);
      expect(Object.keys((result as { failure: object }).failure)).toEqual(['code', 'certificate']);
    }, TEST_TLS.server);
  });
});
