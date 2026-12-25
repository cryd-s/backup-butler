import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  ApiErrorBody, ApiErrorCode, EmailChannelView, EmailInput, EmailProvider, EmailSecurity, HaChannelView, HaInput, HaServicesResult,
  NotifyChannelKind, NotifyChoices, NotifyTestResult, NotifyView, PushChannelView, PushInput, PushKind, TelegramChannelView, TelegramChatsResult, TelegramInput,
} from '../api-types.ts';
import { TELEGRAM_CHAT_LABEL_MAX, TELEGRAM_MAX_CHATS } from '../limits.ts';
import type { ChannelConfig, Channels } from '../notify/channel.ts';
import type { Notifier } from '../notify/notifier.ts';
import { chatsLimitOf, internalErrorLine, listLimitOf, sendLimited, sendLimitOf } from '../notify/outbox.ts';
import { isPushKind, NTFY_TOPIC, PUSH_KINDS, pushAddressOf, pushSecretOf } from '../notify/push.ts';
import { TELEGRAM_CHAT_ID, TELEGRAM_TOKEN } from '../notify/telegram.ts';
import { languageOf, type Lang } from '../language.ts';
import { notifyTextsFor } from '../notify/texts-lang.ts';
import { SECRET_OF, type NotifySecretName, type NotifySecrets } from '../secrets/notify.ts';
import { DEFAULT_CHOICES, type NotifyStore, type StoredChannel } from '../store/notify.ts';
import type { AppDeps } from './app.ts';

// The routes of „Benachrichtigungen" (Design 11, 14 with N3): the three channels, their choices, a test, the list of Home
// Assistant, the chats of a Telegram bot. Behind the sign-in like every route under /api. A secret is only ever written
// to its file (NotifySecrets); an answer says only whether one is set, and an unexpected error is logged by its name
// only (NAMED_ERRORS). For Telegram that matters twice: its token is part of the address the sender calls, so no error
// and no failure of a sender is ever passed on beyond its code.

const NAMED_ERRORS = { config: { logErrorNameOnly: true } };

export interface NotifyRouteDeps {
  store: NotifyStore;
  secrets: Pick<NotifySecrets, 'get' | 'set' | 'remove'>;
  channels: Channels;
  notifier: Pick<Notifier, 'choicesChanged' | 'testMessage'>;
  now?: () => Date;
  /** The hard limit of a test send or of the list; sendLimitOf unless a test says otherwise. */
  sendLimitMs?: number;
}

const PROVIDERS: ReadonlySet<string> = new Set<EmailProvider>(['gmail', 'gmx', 'webde', 'tonline', 'icloud', 'outlook', 'other']);
const SECURITIES: ReadonlySet<string> = new Set<EmailSecurity>(['tls', 'starttls', 'none']);
const CHOICE_KEYS = ['enabled', 'onErrors', 'onWarnings', 'afterRuns', 'weekly'] as const satisfies readonly (keyof NotifyChoices)[];
/** Design 17: in the demo the app sends only here. */
const DEMO_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);
/** As X509Certificate.fingerprint256: 32 bytes in upper-case hex, joined by ':'. */
const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
/** Design 10.1 „Adressen": one address, ASCII, local@domain, no space, `<`, `>` or comma, at most 254 characters. */
const ADDRESS = /^[^\s@<>,]+@[^\s@<>,]+$/;
const ASCII = /^[\x21-\x7e]+$/;
/** A name under the domain notify of Home Assistant; it becomes part of the address that is called. */
const SERVICE = /^[A-Za-z0-9_]+$/;

interface Refusal { refused: true; code: ApiErrorCode; field: string }
const no = (code: ApiErrorCode, field: string): Refusal => ({ refused: true, code, field });

const refuse = (reply: FastifyReply, refusal: Refusal) =>
  reply.code(400).send({ error: { code: refusal.code, field: refusal.field } } satisfies ApiErrorBody);
const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: 'not_found' } } satisfies ApiErrorBody);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function kindOf(value: unknown): NotifyChannelKind | null {
  return value === 'email' || value === 'ha' || value === 'telegram' || isPushKind(value) ? value : null;
}

function validAddress(text: string): boolean {
  return text.length <= 254 && ADDRESS.test(text) && ASCII.test(text);
}

/** A line break in any text field of the body (Design 10.1): the first such field. */
function lineBreakIn(body: Record<string, unknown>, fields: readonly string[]): Refusal | null {
  for (const field of fields) {
    const value = body[field];
    if (typeof value === 'string' && /[\r\n]/.test(value)) return no('notify_line_break', field);
  }
  return null;
}

/** Fields of the wrong type are invalid_input, as everywhere else; a fingerprint has the form of fingerprint256. */
function typesOf(body: Record<string, unknown>, strings: readonly string[], optional: readonly string[]): Refusal | null {
  for (const field of strings) if (typeof body[field] !== 'string') return no('invalid_input', field);
  for (const field of optional) if (body[field] !== undefined && typeof body[field] !== 'string') return no('invalid_input', field);
  const pinned = body.pinnedCert;
  if (pinned !== undefined && pinned !== null && (typeof pinned !== 'string' || !FINGERPRINT.test(pinned))) {
    return no('invalid_input', 'pinnedCert');
  }
  return null;
}

/**
 * A stored secret goes only to the server it was stored for (review I1): the password of the mail server only when host
 * and port equal the stored channel's (the host trimmed and compared without regard to case, the port as a number); the
 * token of Home Assistant only when the address, normalized as haAddressOf does, equals the stored one character for
 * character. Without a stored channel no stored secret is used. The same holds for a trusted (pinned) fingerprint.
 */
function sameMailServer(stored: StoredChannel | null, host: string, port: number): boolean {
  return stored !== null && stored.kind === 'email'
    && stored.settings.host.trim().toLowerCase() === host.trim().toLowerCase() && stored.settings.port === port;
}

function sameHaAddress(stored: StoredChannel | null, address: string): boolean {
  return stored !== null && stored.kind === 'ha' && stored.settings.address === address;
}

/**
 * EmailInput checked as Design 11.3 says, or the refusal of the first field that is wrong. `passwordStoredFor` says
 * whether a stored password may stand in for a missing one at this host and port.
 */
function emailInputOf(body: unknown, passwordStoredFor: (host: string, port: number) => boolean, demo: boolean): EmailInput | Refusal {
  if (!isRecord(body)) return no('invalid_input', 'host');
  const wrong = typesOf(body, ['host', 'user', 'from', 'to'], ['password']);
  if (wrong !== null) return wrong;
  const broken = lineBreakIn(body, ['host', 'user', 'from', 'to', 'password']);
  if (broken !== null) return broken;
  if (typeof body.provider !== 'string' || !PROVIDERS.has(body.provider)) return no('invalid_input', 'provider');
  if (typeof body.security !== 'string' || !SECURITIES.has(body.security)) return no('invalid_input', 'security');
  const host = (body.host as string).trim();
  if (host === '') return no('notify_host_missing', 'host');
  if (demo && !DEMO_HOSTS.has(host.toLowerCase())) return no('notify_demo_local_only', 'host');
  const port = body.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return no('notify_port_invalid', 'port');
  const from = (body.from as string).trim();
  if (!validAddress(from)) return no('notify_address_invalid', 'from');
  const to = (body.to as string).trim();
  if (!validAddress(to)) return no('notify_address_invalid', 'to');
  const user = (body.user as string).trim();
  const password = body.password as string | undefined;
  const security = body.security as EmailSecurity;
  if (security === 'none' && (user !== '' || (password !== undefined && password !== ''))) return no('notify_password_in_clear', 'password');
  if (user !== '' && (password === '' || (password === undefined && !passwordStoredFor(host, port)))) return no('notify_password_missing', 'password');
  return {
    provider: body.provider as EmailProvider, host, port, security, user, from, to,
    ...(password === undefined ? {} : { password }),
    ...(body.pinnedCert === undefined ? {} : { pinnedCert: body.pinnedCert as string | null }),
  };
}

/** The address of Home Assistant (Design 11.3): http:// or https://, a host and a port, no path, no user; normalized. */
function haAddressOf(text: string, demo: boolean): string | Refusal {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return no('notify_ha_address_invalid', 'address');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== ''
    || (url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '' || url.hostname === '') {
    return no('notify_ha_address_invalid', 'address');
  }
  if (demo && !DEMO_HOSTS.has(url.hostname)) return no('notify_demo_local_only', 'address');
  return `${url.protocol}//${url.host}`;
}

/**
 * HaInput checked as Design 11.3 says, or the refusal of the first field that is wrong. `tokenStoredFor` says whether a
 * stored token may stand in for a missing one at this (normalized) address.
 */
function haInputOf(body: unknown, tokenStoredFor: (address: string) => boolean, demo: boolean, lang: Lang): HaInput | Refusal {
  if (!isRecord(body)) return no('invalid_input', 'address');
  const wrong = typesOf(body, ['address', 'service'], ['serviceLabel', 'token']);
  if (wrong !== null) return wrong;
  const broken = lineBreakIn(body, ['address', 'service', 'serviceLabel', 'token']);
  if (broken !== null) return broken;
  const address = haAddressOf(body.address as string, demo);
  if (typeof address !== 'string') return address;
  const service = (body.service as string).trim();
  if (!SERVICE.test(service)) return no('notify_service_missing', 'service');
  const token = body.token as string | undefined;
  // The token is needed for every call; there is no code of its own for a missing one.
  if (token === '' || (token === undefined && !tokenStoredFor(address))) return no('invalid_input', 'token');
  const label = ((body.serviceLabel as string | undefined) ?? '').trim();
  return {
    address, service, serviceLabel: label === '' ? notifyTextsFor(lang).haServiceLabel(service) : label,
    ...(token === undefined ? {} : { token }),
    ...(body.pinnedCert === undefined ? {} : { pinnedCert: body.pinnedCert as string | null }),
  };
}

/**
 * TelegramInput checked, or the refusal of the first field that is wrong. `tokenStored` says whether a stored token may
 * stand in for a missing one: only where the channel is stored too (the host is always Telegram's, so there is no
 * „other server" as for the two other channels). The token and the chat ID must have the form Telegram gives them: the
 * token becomes part of the path that is called. In the demo nothing goes to Telegram at all.
 */
function telegramInputOf(body: unknown, tokenStored: boolean, demo: boolean): TelegramInput | Refusal {
  if (!isRecord(body)) return no('invalid_input', 'token');
  const wrong = typesOf(body, ['chatId'], ['token', 'chatLabel']);
  if (wrong !== null) return wrong;
  const broken = lineBreakIn(body, ['token', 'chatId', 'chatLabel']);
  if (broken !== null) return broken;
  if (demo) return no('notify_demo_no_telegram', 'token');
  const token = (body.token as string | undefined)?.trim();
  if (token === undefined ? !tokenStored : !TELEGRAM_TOKEN.test(token)) return no('notify_telegram_token_invalid', 'token');
  const chatId = (body.chatId as string).trim();
  if (!TELEGRAM_CHAT_ID.test(chatId)) return no('notify_telegram_chat_invalid', 'chatId');
  const chatLabel = chatLabelOf(body.chatLabel);
  return { chatId, chatLabel, ...(token === undefined ? {} : { token }) };
}

/** The name of a chat as it is shown: one line, trimmed, cut; '' without one. */
function chatLabelOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, TELEGRAM_CHAT_LABEL_MAX).join('').trim();
}

/**
 * PushInput checked, or the refusal of the first field that is wrong. `storedFor` says whether the stored secret belongs
 * to this address: a key never goes to another server than the one it was typed for. ntfy may go without one.
 */
function pushInputOf(kind: PushKind, body: unknown, storedFor: (address: string) => boolean, demo: boolean): PushInput | Refusal {
  if (!isRecord(body)) return no('invalid_input', 'address');
  const wrong = typesOf(body, ['address', 'topic'], ['token']);
  if (wrong !== null) return wrong;
  const broken = lineBreakIn(body, ['address', 'topic', 'token']);
  if (broken !== null) return broken;
  let address = '';
  let topic = '';
  if (kind !== 'discord') {
    const typed = pushAddressOf(body.address as string);
    if (typed === null) return no('notify_push_address_invalid', 'address');
    address = typed;
    if (kind === 'ntfy') {
      topic = (body.topic as string).trim();
      if (!NTFY_TOPIC.test(topic)) return no('notify_push_topic_invalid', 'topic');
    }
  }
  if (demo && (kind === 'discord' || !DEMO_HOSTS.has(new URL(address).hostname))) return no('notify_demo_local_only', kind === 'discord' ? 'token' : 'address');
  const token = (body.token as string | undefined)?.trim();
  if (token === undefined) {
    if (kind !== 'ntfy' && !storedFor(address)) return no(kind === 'discord' ? 'notify_push_webhook_invalid' : 'notify_push_token_invalid', 'token');
    return { address, topic };
  }
  if (token === '' && kind === 'ntfy') return { address, topic, token };
  const secret = pushSecretOf(kind, token);
  if (secret === null) return no(kind === 'discord' ? 'notify_push_webhook_invalid' : 'notify_push_token_invalid', 'token');
  return { address, topic, token: secret };
}

function isRefusal<T extends object>(value: T | Refusal): value is Refusal {
  return 'refused' in value;
}

export function registerNotifyRoutes(app: FastifyInstance, deps: AppDeps & { notify: NotifyRouteDeps }, log: (line: string) => void): void {
  const notify = deps.notify;
  const now = () => (notify.now ?? (() => new Date()))();
  /** The channels with a test under way (Design 11.4: a second one is 409). */
  const testing = new Set<NotifyChannelKind>();

  /** Whether a secret is set; a file that cannot be read counts as not set, with one line of the log (its name only). */
  function secretSet(name: NotifySecretName): boolean {
    try {
      return notify.secrets.get(name) !== null;
    } catch (error) {
      log(internalErrorLine(error));
      return false;
    }
  }

  function viewOf(channel: StoredChannel): EmailChannelView | HaChannelView | TelegramChannelView | PushChannelView {
    const state = {
      ...channel.choices, lastOkAt: channel.lastOkAt, failingSince: channel.failingSince, lastFailure: channel.lastFailure,
      waiting: notify.store.outbox(channel.kind).length, pinnedCert: channel.pinnedCert,
    };
    if (channel.kind === 'email') return { ...state, ...channel.settings, passwordSet: secretSet('email-password') };
    if (channel.kind === 'ha') return { ...state, ...channel.settings, tokenSet: secretSet('ha-token') };
    return { ...state, ...channel.settings, tokenSet: secretSet(SECRET_OF[channel.kind]) };
  }

  const changed = () => deps.events.emit({ type: 'changed', what: 'notify' });

  /** The silence of Design 7.6 (or a change that ticks nothing); a failure is logged and the answer goes out all the same. */
  async function choicesChanged(kind: NotifyChannelKind, before: NotifyChoices | null, after: NotifyChoices): Promise<void> {
    try {
      await notify.notifier.choicesChanged(kind, before, after, now());
    } catch (error) {
      log(internalErrorLine(error));
    }
  }

  /** null removes the secret. */
  function writeSecret(name: NotifySecretName, value: string | null): void {
    if (value === null) notify.secrets.remove(name);
    else notify.secrets.set(name, value);
  }

  /**
   * Saves a channel in an order that leaves no unsafe state (review M3, I6): the secret first, put back as it was when
   * the row cannot be written; a new channel is stored switched off and switched on only once the notifier has written
   * its ground state. When that fails the channel stays off and the error goes to the error handler (500).
   */
  async function saveInOrder(
    kind: NotifyChannelKind, before: StoredChannel | null, secret: { now: string | null; was: string | null }, write: () => StoredChannel,
  ): Promise<StoredChannel> {
    const name = SECRET_OF[kind];
    const secretChanges = secret.now !== secret.was;
    if (secretChanges) writeSecret(name, secret.now);
    let saved: StoredChannel;
    try {
      saved = write();
      if (before === null) notify.store.setChoices(kind, { enabled: false });
    } catch (error) {
      // The first error is the one that counts.
      try {
        if (secretChanges) writeSecret(name, secret.was);
      } catch { /* see above */ }
      try {
        if (before === null) notify.store.removeChannel(kind);
      } catch { /* see above */ }
      throw error;
    }
    if (before === null) {
      try {
        await notify.notifier.choicesChanged(kind, null, saved.choices, now());
        notify.store.setChoices(kind, { enabled: saved.choices.enabled });
      } finally {
        changed();
      }
    } else {
      changed();
    }
    return notify.store.channel(kind) ?? saved;
  }

  app.get('/api/notify', NAMED_ERRORS, async (): Promise<NotifyView> => {
    const email = notify.store.channel('email');
    const ha = notify.store.channel('ha');
    const telegram = notify.store.channel('telegram');
    const push = (kind: PushKind) => {
      const channel = notify.store.channel(kind);
      return channel === null ? null : viewOf(channel) as PushChannelView;
    };
    return {
      ntfy: push('ntfy'), gotify: push('gotify'), discord: push('discord'),
      email: email === null ? null : viewOf(email) as EmailChannelView,
      ha: ha === null ? null : viewOf(ha) as HaChannelView,
      telegram: telegram === null ? null : viewOf(telegram) as TelegramChannelView,
      demo: deps.demo,
    };
  });

  app.put('/api/notify/email', NAMED_ERRORS, async (request, reply) => {
    const before = notify.store.channel('email');
    const storedPassword = notify.secrets.get('email-password');
    const input = emailInputOf(request.body, (host, port) => storedPassword !== null && sameMailServer(before, host, port), deps.demo);
    if (isRefusal(input)) return refuse(reply, input);
    const same = sameMailServer(before, input.host, input.port);
    const { password, pinnedCert, ...settings } = input;
    // Left empty, the password is kept for the same server only; for another one (then without a user) the old one goes.
    const secret = password === undefined ? (same ? storedPassword : null) : password === '' ? null : password;
    const pin = pinnedCert !== undefined ? pinnedCert : same ? before?.pinnedCert ?? null : null;
    const saved = await saveInOrder('email', before, { now: secret, was: storedPassword }, () => notify.store.saveChannel('email', settings, pin));
    return viewOf(saved);
  });

  app.put('/api/notify/ha', NAMED_ERRORS, async (request, reply) => {
    const before = notify.store.channel('ha');
    const storedToken = notify.secrets.get('ha-token');
    const input = haInputOf(request.body, (address) => storedToken !== null && sameHaAddress(before, address), deps.demo, languageOf(deps.settings));
    if (isRefusal(input)) return refuse(reply, input);
    const same = sameHaAddress(before, input.address);
    const { token, pinnedCert, ...settings } = input;
    // haInputOf took a missing token only where the stored one belongs to this address.
    const secret = token ?? (same ? storedToken : null);
    const pin = pinnedCert !== undefined ? pinnedCert : same ? before?.pinnedCert ?? null : null;
    const saved = await saveInOrder('ha', before, { now: secret, was: storedToken }, () => notify.store.saveChannel('ha', settings, pin));
    return viewOf(saved);
  });

  app.put('/api/notify/telegram', NAMED_ERRORS, async (request, reply) => {
    const before = notify.store.channel('telegram');
    const storedToken = notify.secrets.get('telegram-token');
    const input = telegramInputOf(request.body, storedToken !== null && before !== null, deps.demo);
    if (isRefusal(input)) return refuse(reply, input);
    const { token, ...settings } = input;
    // telegramInputOf took a missing token only where a stored one belongs to the stored channel.
    const secret = token ?? storedToken;
    const saved = await saveInOrder('telegram', before, { now: secret, was: storedToken }, () => notify.store.saveChannel('telegram', settings));
    return viewOf(saved);
  });

  for (const kind of PUSH_KINDS) {
    const read = () => {
      const stored = notify.store.channel(kind);
      const secret = notify.secrets.get(SECRET_OF[kind]);
      const sameAddress = (address: string) => stored !== null && 'topic' in stored.settings && stored.settings.address === address;
      return { stored, secret, sameAddress, storedFor: (address: string) => secret !== null && sameAddress(address) };
    };
    /** What the message goes with: the typed secret, the stored one where it belongs to the address, else none. */
    const secretFor = (input: PushInput, now: ReturnType<typeof read>): string | null =>
      input.token === undefined ? (now.storedFor(input.address) ? now.secret : null) : input.token === '' ? null : input.token;

    app.put(`/api/notify/${kind}`, NAMED_ERRORS, async (request, reply) => {
      const now = read();
      const input = pushInputOf(kind, request.body, now.storedFor, deps.demo);
      if (isRefusal(input)) return refuse(reply, input);
      const settings = { address: input.address, topic: input.topic };
      const saved = await saveInOrder(kind, now.stored, { now: secretFor(input, now), was: now.secret }, () => notify.store.saveChannel(kind, settings));
      return viewOf(saved);
    });

    app.post(`/api/notify/${kind}/test`, NAMED_ERRORS, async (request, reply) => {
      const now = read();
      const { stored } = now;
      if (request.body === undefined || request.body === null) {
        if (stored === null || !('topic' in stored.settings)) return notFound(reply);
        const { settings } = stored;
        return runTest(kind, reply, () => ({ kind, settings, token: now.secret }), stored.choices);
      }
      const input = pushInputOf(kind, request.body, now.storedFor, deps.demo);
      if (isRefusal(input)) return refuse(reply, input);
      const settings = { address: input.address, topic: input.topic };
      return runTest(kind, reply, () => ({ kind, settings, token: secretFor(input, now) }), stored?.choices ?? DEFAULT_CHOICES[kind]);
    });
  }

  app.patch<{ Params: { kind: string } }>('/api/notify/:kind', NAMED_ERRORS, async (request, reply) => {
    const kind = kindOf(request.params.kind);
    if (kind === null) return notFound(reply);
    const body = request.body;
    if (!isRecord(body)) return refuse(reply, no('invalid_input', 'enabled'));
    const patch: Partial<NotifyChoices> = {};
    for (const key of CHOICE_KEYS) {
      const value = body[key];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') return refuse(reply, no('invalid_input', key));
      patch[key] = value;
    }
    const before = notify.store.channel(kind);
    if (before === null) return notFound(reply);
    const wanted: NotifyChoices = { ...before.choices, ...patch };
    const raised = CHOICE_KEYS.some((key) => wanted[key] && !before.choices[key]);
    if (wanted.enabled && raised) {
      // Switched on or a level ticked (review I6): the choices stay as they are until the notifier has written the
      // ground state; when it cannot, nothing of the change is stored and the error handler answers 500.
      await notify.notifier.choicesChanged(kind, before.choices, wanted, now());
      const saved = notify.store.setChoices(kind, patch);
      if (saved === null) return notFound(reply);
      changed();
      return viewOf(saved);
    }
    // Switched off or a level taken away: stored at once, then the notifier silences what is no longer wanted.
    const after = notify.store.setChoices(kind, patch);
    if (after === null) return notFound(reply);
    await choicesChanged(kind, before.choices, after.choices);
    changed();
    return viewOf(notify.store.channel(kind) ?? after);
  });

  app.delete<{ Params: { kind: string } }>('/api/notify/:kind', NAMED_ERRORS, async (request, reply) => {
    const kind = kindOf(request.params.kind);
    if (kind === null) return notFound(reply);
    // The secret first (review M3): when it cannot go, the row stays, and no secret is left that belongs to no channel.
    notify.secrets.remove(SECRET_OF[kind]);
    notify.store.removeChannel(kind);
    changed();
    return reply.code(204).send();
  });

  /** One test at a time per channel; never through the outbox, never written into notify_channels (Design 14). */
  async function runTest(kind: NotifyChannelKind, reply: FastifyReply, config: () => ChannelConfig, choices: NotifyChoices): Promise<unknown> {
    if (testing.has(kind)) return reply.code(409).send({ error: { code: 'notify_test_running' } } satisfies ApiErrorBody);
    testing.add(kind);
    try {
      const message = await notify.notifier.testMessage(kind, choices, now());
      const result = await sendLimited(() => notify.channels.send(config(), message), kind, notify.sendLimitMs ?? sendLimitOf(kind));
      return result satisfies NotifyTestResult;
    } finally {
      testing.delete(kind);
    }
  }

  app.post('/api/notify/email/test', NAMED_ERRORS, async (request, reply) => {
    const stored = notify.store.channel('email');
    const storedPassword = notify.secrets.get('email-password');
    if (request.body === undefined || request.body === null) {
      if (stored === null || stored.kind !== 'email') return notFound(reply);
      return runTest('email', reply, () => ({
        kind: 'email', settings: stored.settings, password: storedPassword, pinnedCert: stored.pinnedCert, serverName: deps.serverName,
      }), stored.choices);
    }
    const input = emailInputOf(request.body, (host, port) => storedPassword !== null && sameMailServer(stored, host, port), deps.demo);
    if (isRefusal(input)) return refuse(reply, input);
    const same = sameMailServer(stored, input.host, input.port);
    const { password, pinnedCert, ...settings } = input;
    return runTest('email', reply, () => ({
      kind: 'email', settings,
      password: password === undefined ? (same ? storedPassword : null) : password === '' ? null : password,
      pinnedCert: pinnedCert === undefined ? (same ? stored?.pinnedCert ?? null : null) : pinnedCert,
      serverName: deps.serverName,
    }), stored?.choices ?? DEFAULT_CHOICES.email);
  });

  app.post('/api/notify/ha/test', NAMED_ERRORS, async (request, reply) => {
    const stored = notify.store.channel('ha');
    const storedToken = notify.secrets.get('ha-token');
    if (request.body === undefined || request.body === null) {
      if (stored === null || stored.kind !== 'ha') return notFound(reply);
      return runTest('ha', reply, () => ({
        kind: 'ha', settings: stored.settings, token: storedToken ?? '', pinnedCert: stored.pinnedCert,
      }), stored.choices);
    }
    const input = haInputOf(request.body, (address) => storedToken !== null && sameHaAddress(stored, address), deps.demo, languageOf(deps.settings));
    if (isRefusal(input)) return refuse(reply, input);
    const same = sameHaAddress(stored, input.address);
    const { token, pinnedCert, ...settings } = input;
    return runTest('ha', reply, () => ({
      kind: 'ha', settings, token: token ?? (same ? storedToken : null) ?? '',
      pinnedCert: pinnedCert === undefined ? (same ? stored?.pinnedCert ?? null : null) : pinnedCert,
    }), stored?.choices ?? DEFAULT_CHOICES.ha);
  });

  app.post('/api/notify/telegram/test', NAMED_ERRORS, async (request, reply) => {
    const stored = notify.store.channel('telegram');
    const storedToken = notify.secrets.get('telegram-token');
    if (request.body === undefined || request.body === null) {
      if (stored === null || stored.kind !== 'telegram') return notFound(reply);
      if (deps.demo) return refuse(reply, no('notify_demo_no_telegram', 'token'));
      return runTest('telegram', reply, () => ({ kind: 'telegram', settings: stored.settings, token: storedToken ?? '' }), stored.choices);
    }
    const input = telegramInputOf(request.body, storedToken !== null && stored !== null, deps.demo);
    if (isRefusal(input)) return refuse(reply, input);
    const { token, ...settings } = input;
    return runTest('telegram', reply, () => ({ kind: 'telegram', settings, token: token ?? storedToken ?? '' }), stored?.choices ?? DEFAULT_CHOICES.telegram);
  });

  /**
   * „Chat finden": the chats that wrote to the bot. With the typed token, or with the stored one when the field is
   * empty and the channel is stored. Only looks: nothing is stored, and the answer holds the ID and the name of each
   * chat or the code of a failure, nothing else the sender handed over.
   */
  app.post('/api/notify/telegram/chats', NAMED_ERRORS, async (request, reply): Promise<unknown> => {
    const body = request.body ?? {};
    if (!isRecord(body)) return refuse(reply, no('invalid_input', 'token'));
    const wrong = typesOf(body, [], ['token']);
    if (wrong !== null) return refuse(reply, wrong);
    const broken = lineBreakIn(body, ['token']);
    if (broken !== null) return refuse(reply, broken);
    if (deps.demo) return refuse(reply, no('notify_demo_no_telegram', 'token'));
    const typed = (body.token as string | undefined)?.trim();
    const token = typed ?? (notify.store.channel('telegram') === null ? null : notify.secrets.get('telegram-token'));
    if (token === null || !TELEGRAM_TOKEN.test(token)) return refuse(reply, no('notify_telegram_token_invalid', 'token'));
    const limit = notify.sendLimitMs ?? chatsLimitOf();
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<TelegramChatsResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, failure: { code: 'telegram_timeout' } }), limit);
      timer.unref();
    });
    try {
      const result = await Promise.race([notify.channels.telegramChats(token), timeUp]);
      if (!result.ok) return { ok: false, failure: { code: result.failure.code } } satisfies TelegramChatsResult;
      return {
        ok: true,
        chats: result.chats.slice(0, TELEGRAM_MAX_CHATS).map((one) => ({ id: String(one.id), label: chatLabelOf(one.label) })),
      } satisfies TelegramChatsResult;
    } finally {
      clearTimeout(timer);
    }
  });

  app.post('/api/notify/ha/services', NAMED_ERRORS, async (request, reply): Promise<unknown> => {
    const body = request.body;
    if (!isRecord(body)) return refuse(reply, no('invalid_input', 'address'));
    const wrong = typesOf(body, ['address'], ['token']);
    if (wrong !== null) return refuse(reply, wrong);
    const broken = lineBreakIn(body, ['address', 'token']);
    if (broken !== null) return refuse(reply, broken);
    const address = haAddressOf(body.address as string, deps.demo);
    if (typeof address !== 'string') return refuse(reply, address);
    const stored = notify.store.channel('ha');
    // The stored token and fingerprint only for the stored address (review I1).
    const same = sameHaAddress(stored, address);
    const token = (body.token as string | undefined) ?? (same ? notify.secrets.get('ha-token') : null);
    if (token === null || token === '') return refuse(reply, no('invalid_input', 'token'));
    const pinnedCert = body.pinnedCert === undefined ? (same ? stored?.pinnedCert ?? null : null) : body.pinnedCert as string | null;
    // Two calls one after the other (review M9).
    const limit = notify.sendLimitMs ?? listLimitOf();
    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<HaServicesResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, failure: { code: 'ha_timeout' } }), limit);
      timer.unref();
    });
    try {
      const result = await Promise.race([notify.channels.haServices({ address, token, pinnedCert }), timeUp]);
      if (result.ok) return { ok: true, services: result.services.map((one) => ({ service: one.service, label: notifyTextsFor(languageOf(deps.settings)).haServiceLabel(one.service) })) } satisfies HaServicesResult;
      const sha256 = result.failure.certificate?.sha256;
      return { ok: false, failure: { code: result.failure.code, ...(typeof sha256 === 'string' ? { certificate: { sha256 } } : {}) } } satisfies HaServicesResult;
    } finally {
      clearTimeout(timer);
    }
  });
}
