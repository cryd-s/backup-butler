import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { NotifyFailureCode } from '../api-types.ts';
import { SMTP_CONNECT_MS, SMTP_REPLY_MS, SMTP_TOTAL_MS } from '../limits.ts';
import type { EmailConfig, OutgoingMessage, SendFailure, SendResult } from './channel.ts';

// The app's own SMTP sender (Design 10.1, 10.2, ZD23 to ZD27), with node:net and node:tls only: one recipient, plain
// text in UTF-8 and base64, sign-in with PLAIN or LOGIN and only over TLS.
//
// Three rules carry the risk of this file:
// - It never falls back from TLS to clear text: „SSL/TLS" speaks TLS from the first byte, „STARTTLS" sends nothing but
//   EHLO and STARTTLS before the upgrade, and anything that goes wrong on the way ends the delivery.
// - It never sends a password before TLS stands (and with „Keine" never at all).
// - It has one hard total limit (SMTP_TOTAL_MS) besides the limits for connecting and for each answer; when it runs out,
//   every socket is destroyed and the answer is mail_timeout.
// What a server says is never passed on: a failure carries only its code (Design 9.3, 13), and the certificate's
// fingerprint where the owner can choose to trust it.

export interface SmtpOptions { ca?: string; connectMs?: number; replyMs?: number; totalMs?: number; now?: () => Date }

/** An answer of the server: its code and the text of each line, which is read only for the EHLO keywords. */
interface Reply { code: number; lines: string[] }

/** Thrown inside a delivery; carries nothing but what may be shown. */
class Stop {
  readonly failure: SendFailure;
  constructor(failure: SendFailure) {
    this.failure = failure;
  }
}

function stop(code: NotifyFailureCode, sha256?: string): Stop {
  return new Stop(sha256 === undefined ? { code } : { code, certificate: { sha256 } });
}

function failed(code: NotifyFailureCode): SendResult {
  return { ok: false, failure: { code } };
}

/** Answers longer than this are no SMTP (a server that floods). */
const MAX_REPLY_CHARS = 65_536;
const REPLY_LINE = /^(\d{3})(?:([ -])(.*))?$/;
/** How long a socket may linger after QUIT before it is destroyed; the delivery has ended already. */
const LINGER_MS = 1_000;

/** Lookup failures: the name is unknown (or the resolver cannot say). */
const DNS_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA', 'EAI_FAIL']);
/** No known authority signed the certificate (Design 10.2): the owner may trust it by its fingerprint. */
export const UNTRUSTED: ReadonlySet<string> = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);
const EXPIRED: ReadonlySet<string> = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']);

/**
 * Takes one whole answer off the front of `buffer`: null while it is not complete yet. Throws mail_protocol as soon
 * as the text cannot be SMTP: a line that does not start with three digits, or lines of one answer with two codes.
 */
function takeReply(buffer: string): { reply: Reply; rest: string } | null {
  const lines: string[] = [];
  let code: number | null = null;
  let start = 0;
  for (;;) {
    const end = buffer.indexOf('\n', start);
    if (end < 0) {
      const tail = buffer.slice(start);
      if (!/^\d{0,3}$/.test(tail.slice(0, 3)) || (tail.length > 3 && !/^[ \-\r]/.test(tail.slice(3)))) throw stop('mail_protocol');
      return null;
    }
    const match = REPLY_LINE.exec(buffer.slice(start, end).replace(/\r$/, ''));
    if (!match) throw stop('mail_protocol');
    const lineCode = Number(match[1]);
    if (code !== null && lineCode !== code) throw stop('mail_protocol');
    code = lineCode;
    lines.push(match[3] ?? '');
    start = end + 1;
    if (match[2] !== '-') return { reply: { code, lines }, rest: buffer.slice(start) };
  }
}

type Stage = 'greeting' | 'ehlo' | 'starttls' | 'auth' | 'mail' | 'rcpt' | 'data' | 'content';

// ---------------------------------------------------------------------------------------------------------------
// The message (Design 10.1)

/** RFC 2047 encoded words, B encoding: at most 45 bytes each (60 characters of base64, 72 with the frame), whole characters. */
function encodedWords(text: string): string[] {
  const words: string[] = [];
  let chunk = '';
  for (const char of text) {
    if (chunk !== '' && Buffer.byteLength(chunk + char, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk !== '') words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`);
}

/** The display name of From: as it is in plain ASCII, quoted where it has special characters, else RFC 2047. */
function displayName(text: string): string {
  if (!/^[\x20-\x7e]*$/.test(text)) return encodedWords(text).join('\r\n ');
  if (/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]*$/.test(text)) return text;
  return `"${text.replace(/["\\]/g, '\\$&')}"`;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** RFC 5322, local time with its offset: „Mon, 14 Dec 2026 08:00:00 +0100". */
function mailDate(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `${DAYS[date.getDay()]}, ${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()} `
    + `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())} ${sign}${two(Math.floor(abs / 60))}${two(abs % 60)}`;
}

/** Head, empty line, body in base64 lines of 76, CRLF; every dot at the start of a line doubled; the closing dot. */
function compose(config: EmailConfig, message: OutgoingMessage, now: Date): string {
  const { from, to } = config.settings;
  const domain = from.includes('@') ? from.slice(from.lastIndexOf('@') + 1) : 'localhost';
  const text = message.body.replace(/\r\n|\r|\n/g, '\r\n');
  const body = (Buffer.from(text, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
  const head = [
    `From: ${displayName(`Backup auf ${config.serverName}`)} <${from}>`,
    `To: ${to}`,
    // Control characters (CR and LF too) become one space per run (review M5): the subject carries names of entries.
    `Subject: ${encodedWords(message.subject.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')).join('\r\n ')}`,
    `Date: ${mailDate(now)}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated',
  ];
  const data = `${head.join('\r\n')}\r\n\r\n${body}\r\n`;
  return `${data.replace(/^\./gm, '..')}.\r\n`;
}

/**
 * What is refused before anything is sent: CR or LF in any field (Design 10.1; saving refuses it too) but the subject,
 * whose control characters compose() turns into spaces; a user with „Keine" (a password never goes in clear text;
 * saving refuses it as notify_password_in_clear), a user without a password (saving refuses it as
 * notify_password_missing).
 */
function precheck(config: EmailConfig): NotifyFailureCode | null {
  const { settings } = config;
  const fields = [settings.host, settings.user, settings.from, settings.to, config.serverName, config.password ?? ''];
  if (fields.some((field) => /[\r\n]/.test(field))) return 'mail_refused';
  if (settings.user !== '' && settings.security === 'none') return 'mail_tls_failed';
  if (settings.user !== '' && config.password === null) return 'mail_auth_failed';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// One delivery

class Delivery {
  private readonly config: EmailConfig;
  private readonly content: string;
  private readonly ca: string | undefined;
  private readonly connectMs: number;
  private readonly replyMs: number;
  private readonly totalMs: number;
  /** Every socket of this delivery, for the end. */
  private readonly sockets: net.Socket[] = [];
  /** The socket answers are read from. */
  private current: net.Socket | null = null;
  private buffer = '';
  /** The current socket closed or failed, or the delivery has ended. */
  private broken = false;
  private finished = false;
  private secured = false;
  private signedIn = false;
  /** Called on every event of the current socket while an answer is awaited. */
  private wake: (() => void) | null = null;

  constructor(config: EmailConfig, content: string, options: SmtpOptions) {
    this.config = config;
    this.content = content;
    this.ca = options.ca;
    this.connectMs = options.connectMs ?? SMTP_CONNECT_MS;
    this.replyMs = options.replyMs ?? SMTP_REPLY_MS;
    this.totalMs = options.totalMs ?? SMTP_TOTAL_MS;
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString('latin1');
    this.wake?.();
  };

  private readonly onGone = (): void => {
    this.broken = true;
    this.wake?.();
  };

  run(): Promise<SendResult> {
    return new Promise((resolve) => {
      const finish = (result: SendResult): void => {
        if (this.finished) return;
        clearTimeout(total);
        this.end(result.ok);
        resolve(result);
      };
      const total = setTimeout(() => finish(failed('mail_timeout')), this.totalMs);
      this.talk().then(
        () => finish({ ok: true }),
        (error: unknown) => finish(error instanceof Stop ? { ok: false, failure: error.failure } : failed('mail_protocol')),
      );
    });
  }

  /** Design 10.1, steps 1 to 5. */
  private async talk(): Promise<void> {
    const { settings } = this.config;
    const deadline = Date.now() + this.connectMs;
    const left = (): number => Math.max(0, deadline - Date.now());

    const raw = await this.connect(left());
    if (settings.security === 'tls') this.use(await this.upgrade(raw, left()));
    else this.use(raw);
    // The greeting has the limit of an answer (review M6): some servers pause before it on purpose.
    await this.ask('greeting', null, this.replyMs, [220]);

    let keywords = await this.ehlo();
    if (settings.security === 'starttls') {
      if (!keywords.starttls) throw stop('mail_no_starttls');
      await this.ask('starttls', 'STARTTLS', this.replyMs, [220]);
      // Anything the server sent after its 220 came in clear text and could be planted: no SMTP.
      if (this.buffer !== '') throw stop('mail_protocol');
      this.release(raw);
      this.use(await this.upgrade(raw, this.replyMs));
      keywords = await this.ehlo();
    }
    if (settings.user !== '') await this.signIn(keywords.auth);

    await this.ask('mail', `MAIL FROM:<${settings.from}>`, this.replyMs, [250]);
    await this.ask('rcpt', `RCPT TO:<${settings.to}>`, this.replyMs, [250, 251]);
    await this.ask('data', 'DATA', this.replyMs, [354]);
    this.current?.write(this.content);
    await this.ask('content', null, this.replyMs, [250]);
    this.send('QUIT');
  }

  // --- sockets

  /** Every socket gets an error listener for its whole life: an error never escapes as an unhandled event. */
  private keep<T extends net.Socket>(socket: T): T {
    this.sockets.push(socket);
    socket.on('error', this.onGone);
    if (this.finished) socket.destroy();
    return socket;
  }

  private use(socket: net.Socket): void {
    this.current = socket;
    this.buffer = '';
    this.broken = false;
    socket.on('data', this.onData);
    socket.on('close', this.onGone);
  }

  private release(socket: net.Socket): void {
    socket.off('data', this.onData);
    socket.off('close', this.onGone);
  }

  /** TCP to host and port: mail_address_unknown, mail_unreachable or mail_timeout. */
  private connect(ms: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      if (this.finished) {
        reject(stop('mail_timeout'));
        return;
      }
      let socket: net.Socket;
      try {
        socket = this.keep(net.connect({ host: this.config.settings.host, port: this.config.settings.port }));
      } catch {
        reject(stop('mail_unreachable'));
        return;
      }
      const done = (failure: Stop | null): void => {
        clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
        if (failure) reject(failure);
        else resolve(socket);
      };
      const onConnect = (): void => done(null);
      const onError = (error: NodeJS.ErrnoException): void =>
        done(stop(DNS_CODES.has(error.code ?? '') ? 'mail_address_unknown' : 'mail_unreachable'));
      const onClose = (): void => done(stop(this.finished ? 'mail_timeout' : 'mail_unreachable'));
      const timer = setTimeout(() => done(stop('mail_timeout')), ms);
      socket.once('connect', onConnect);
      socket.on('error', onError);
      socket.once('close', onClose);
    });
  }

  /**
   * TLS over `raw` (Design 10.2). The handshake does not reject by itself, so that the certificate can be judged here
   * before a single byte of SMTP goes over it: pinned, only the fingerprint counts; else the authorities of the system
   * (or `ca`), the name and the dates.
   */
  private upgrade(raw: net.Socket, ms: number): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      if (this.finished) {
        reject(stop('mail_timeout'));
        return;
      }
      const host = this.config.settings.host;
      const options: tls.ConnectionOptions = { socket: raw, host, rejectUnauthorized: false };
      if (net.isIP(host) === 0) options.servername = host;
      if (this.ca !== undefined) options.ca = this.ca;
      let secure: tls.TLSSocket;
      try {
        secure = this.keep(tls.connect(options));
      } catch {
        reject(stop('mail_tls_failed'));
        return;
      }
      const done = (failure: Stop | null): void => {
        clearTimeout(timer);
        secure.off('secureConnect', onSecure);
        secure.off('error', onFail);
        secure.off('close', onFail);
        raw.off('close', onFail);
        if (failure) reject(failure);
        else {
          this.secured = true;
          resolve(secure);
        }
      };
      const onSecure = (): void => {
        // Nothing may leave this listener (review M1): whatever the verdict throws is a failed handshake.
        let verdict: Stop | null;
        try {
          verdict = this.judge(secure);
        } catch {
          verdict = stop('mail_tls_failed');
        }
        done(verdict);
      };
      const onFail = (): void => done(stop(this.finished ? 'mail_timeout' : 'mail_tls_failed'));
      const timer = setTimeout(() => done(stop('mail_timeout')), ms);
      secure.once('secureConnect', onSecure);
      secure.on('error', onFail);
      secure.once('close', onFail);
      raw.once('close', onFail);
    });
  }

  /** null when the certificate is good; else the failure, with the fingerprint where trusting it is the owner's choice. */
  private judge(secure: tls.TLSSocket): Stop | null {
    const sha256 = secure.getPeerCertificate().fingerprint256 as string | undefined;
    if (typeof sha256 !== 'string' || sha256 === '') return stop('mail_tls_failed');
    const pinned = this.config.pinnedCert;
    if (pinned !== null) return sha256.toUpperCase() === pinned.trim().toUpperCase() ? null : stop('mail_cert_changed', sha256);
    if (secure.authorized) return null;
    const error = secure.authorizationError as unknown;
    const reason = typeof error === 'string' ? error : String((error as { code?: unknown } | null)?.code ?? '');
    if (UNTRUSTED.has(reason)) return stop('mail_cert_untrusted', sha256);
    if (EXPIRED.has(reason)) return stop('mail_cert_expired');
    if (reason === 'ERR_TLS_CERT_ALTNAME_INVALID') return stop('mail_cert_name');
    return stop('mail_tls_failed');
  }

  /** Destroys everything at once; after a delivered message, QUIT is on its way and the socket ends politely. */
  private end(ok: boolean): void {
    this.finished = true;
    this.broken = true;
    // The TLS socket before the TCP socket under it: destroying the TCP socket first, while TLS still sits on it, made
    // Node crash the whole process (segmentation fault on the Windows development machine, 10.12.2026, after a refused
    // certificate). The test of every certificate failure below would show it again.
    const destroyAll = (): void => {
      for (const socket of [...this.sockets].reverse()) socket.destroy();
    };
    if (ok && this.current) {
      this.current.end();
      setTimeout(destroyAll, LINGER_MS).unref();
    } else {
      destroyAll();
    }
    this.wake?.();
  }

  // --- the dialogue

  private send(line: string): void {
    this.current?.write(`${line}\r\n`);
  }

  /** The next whole answer within `ms`: mail_timeout after that, mail_protocol for anything else than an answer. */
  private reply(ms: number): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const settle = (action: () => void): void => {
        clearTimeout(timer);
        this.wake = null;
        action();
      };
      const check = (): void => {
        let taken: { reply: Reply; rest: string } | null;
        try {
          taken = takeReply(this.buffer);
        } catch (error) {
          settle(() => reject(error));
          return;
        }
        if (taken) {
          const { reply, rest } = taken;
          this.buffer = rest;
          settle(() => resolve(reply));
        } else if (this.finished) settle(() => reject(stop('mail_timeout')));
        else if (this.broken || this.buffer.length > MAX_REPLY_CHARS) settle(() => reject(stop('mail_protocol')));
      };
      const timer = setTimeout(() => settle(() => reject(stop('mail_timeout'))), ms);
      this.wake = check;
      check();
    });
  }

  /** Sends `line` (null: nothing, the answer comes by itself) and wants one of `ok`; anything else ends the delivery. */
  private async ask(stage: Stage, line: string | null, ms: number, ok: number[]): Promise<Reply> {
    if (line !== null) this.send(line);
    const answer = await this.reply(ms);
    if (!ok.includes(answer.code)) throw this.refusal(stage, answer.code);
    return answer;
  }

  /** Design 9.3: what an unwanted answer means at each stage. */
  private refusal(stage: Stage, code: number): Stop {
    if (code >= 400 && code < 500) return stop('mail_busy');
    if (code < 500 || code >= 600) return stop('mail_protocol');
    const wantsSignIn = code === 530 && !this.signedIn;
    switch (stage) {
      case 'greeting':
      case 'ehlo':
        return stop('mail_refused');
      case 'starttls':
        return stop('mail_no_starttls');
      case 'auth':
        return stop(code === 504 ? 'mail_auth_unsupported' : 'mail_auth_failed');
      case 'mail':
        return stop(wantsSignIn ? 'mail_auth_required' : 'mail_sender_refused');
      case 'rcpt':
        return stop(wantsSignIn ? 'mail_auth_required' : 'mail_recipient_refused');
      case 'data':
      case 'content':
        return stop(wantsSignIn ? 'mail_auth_required' : 'mail_refused');
    }
  }

  /** EHLO with the address literal (Design 10.1); the keywords STARTTLS and AUTH, in either spelling (AUTH=). */
  private async ehlo(): Promise<{ starttls: boolean; auth: Set<string> }> {
    const answer = await this.ask('ehlo', 'EHLO [127.0.0.1]', this.replyMs, [250]);
    const keywords = { starttls: false, auth: new Set<string>() };
    for (const line of answer.lines.slice(1)) {
      const words = line.trim().toUpperCase().split(/[\s=]+/);
      if (words[0] === 'STARTTLS') keywords.starttls = true;
      if (words[0] === 'AUTH') for (const word of words.slice(1)) keywords.auth.add(word);
    }
    return keywords;
  }

  /** PLAIN first, else LOGIN (Design 10.1, ZD24); only over TLS. */
  private async signIn(methods: Set<string>): Promise<void> {
    if (!this.secured) throw stop('mail_tls_failed');
    const user = this.config.settings.user;
    const password = this.config.password ?? '';
    const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
    if (methods.has('PLAIN')) {
      await this.ask('auth', `AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, this.replyMs, [235]);
    } else if (methods.has('LOGIN')) {
      await this.ask('auth', 'AUTH LOGIN', this.replyMs, [334]);
      await this.ask('auth', base64(user), this.replyMs, [334]);
      await this.ask('auth', base64(password), this.replyMs, [235]);
    } else {
      throw stop('mail_auth_unsupported');
    }
    this.signedIn = true;
  }
}

/**
 * Delivers `message.body` to the one recipient of `config` (Design 10). Never throws, never takes longer than
 * `totalMs` (SMTP_TOTAL_MS), and a failure carries only a NotifyFailureCode of Design 9.3. `ca` is for tests only
 * (trusts the test CA); without it the authorities of the system count.
 */
export function sendEmail(config: EmailConfig, message: OutgoingMessage, options: SmtpOptions = {}): Promise<SendResult> {
  try {
    const refused = precheck(config);
    if (refused) return Promise.resolve(failed(refused));
    const content = compose(config, message, options.now?.() ?? new Date());
    return new Delivery(config, content, options).run();
  } catch {
    return Promise.resolve(failed('mail_protocol'));
  }
}
