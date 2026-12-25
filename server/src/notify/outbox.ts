import type { NotifyChannelKind, NotifyFailureCode } from '../api-types.ts';
import { HA_TOTAL_MS, NOTIFY_GIVE_UP_MS, NOTIFY_RETRY_OFFSETS_MS, NOTIFY_TICK_MS, PUSH_TOTAL_MS, SMTP_TOTAL_MS, TELEGRAM_TOTAL_MS } from '../limits.ts';
import type { RunEvents } from '../runs/events.ts';
import { SECRET_OF, type NotifySecrets } from '../secrets/notify.ts';
import type { NotifyStore, OutboxRow, StoredChannel } from '../store/notify.ts';
import type { RunStore } from '../store/runs.ts';
import { PERMANENT_FAILURES, type ChannelConfig, type Channels, type OutgoingMessage, type SendResult } from './channel.ts';
import { outageParagraph, withOutage } from './compose.ts';
import { languageOfBody } from './texts-lang.ts';

// The outbox (Design 9.1): every message is a row of notify_outbox until it is delivered or given up. One pass every
// NOTIFY_TICK_MS and right after each enqueue (kick); the rows of one channel go one after another, oldest first, the
// channels side by side. Never throws, never waits for anything of a run; a send has a hard limit of its own.

/** Above the senders' own total limits: a send that never settles ends here as a timeout. */
const SEND_MARGIN_MS = 5_000;

export interface OutboxDeps {
  store: Pick<NotifyStore, 'channel' | 'due' | 'outbox' | 'retryAt' | 'dropOutbox' | 'delivered' | 'gaveUp'>;
  secrets: Pick<NotifySecrets, 'get'>;
  channels: Channels;
  runs: Pick<RunStore, 'add' | 'begin' | 'addStep' | 'finish' | 'get' | 'finishedBetween'>;
  events: Pick<RunEvents, 'emit'>;
  serverName: string;
  log: (line: string) => void;
  now?: () => Date;
  /** setInterval (unref) unless a test says otherwise. */
  setTicker?: (callback: () => void, ms: number) => () => void;
  /** The hard limit of one send; SMTP_TOTAL_MS, HA_TOTAL_MS and TELEGRAM_TOTAL_MS plus a margin unless a test says otherwise. */
  sendLimitMs?: Partial<Record<NotifyChannelKind, number>>;
}

const startTicker = (callback: () => void, ms: number): (() => void) => {
  const timer = setInterval(callback, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/** The name of an error only, never its message (Design 16). */
export function internalErrorLine(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return `Benachrichtigungen: interner Fehler ${name.replace(/\s+/g, ' ')}`;
}

const TIMEOUT: Record<NotifyChannelKind, NotifyFailureCode> = { email: 'mail_timeout', ha: 'ha_timeout', telegram: 'telegram_timeout', ntfy: 'push_timeout', gotify: 'push_timeout', discord: 'push_timeout' };
const BROKEN: Record<NotifyChannelKind, NotifyFailureCode> = { email: 'mail_protocol', ha: 'ha_error', telegram: 'telegram_error', ntfy: 'push_error', gotify: 'push_error', discord: 'push_error' };
const TOTAL_MS: Record<NotifyChannelKind, number> = { email: SMTP_TOTAL_MS, ha: HA_TOTAL_MS, telegram: TELEGRAM_TOTAL_MS, ntfy: PUSH_TOTAL_MS, gotify: PUSH_TOTAL_MS, discord: PUSH_TOTAL_MS };

/**
 * `send` with a hard limit: a send that has not settled after `ms` counts as a timeout, one that throws as broken. Only
 * the code of a failure is kept (and the fingerprint of a certificate), never anything else the sender put into it.
 */
export async function sendLimited(send: () => Promise<SendResult>, kind: NotifyChannelKind, ms: number): Promise<SendResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<SendResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, failure: { code: TIMEOUT[kind] } }), ms);
    timer.unref();
  });
  try {
    const result = await Promise.race([send(), timeUp]);
    if (result.ok) return { ok: true };
    const sha256 = result.failure.certificate?.sha256;
    return { ok: false, failure: { code: result.failure.code, ...(typeof sha256 === 'string' ? { certificate: { sha256 } } : {}) } };
  } finally {
    clearTimeout(timer);
  }
}

/** The default hard limit of one send of a channel. */
export function sendLimitOf(kind: NotifyChannelKind): number {
  return TOTAL_MS[kind] + SEND_MARGIN_MS;
}

/** The hard limit of „Liste laden": two calls of Home Assistant one after the other (GET /api/, GET /api/services). */
export function listLimitOf(): number {
  return 2 * HA_TOTAL_MS + SEND_MARGIN_MS;
}

/** The hard limit of „Chat finden": one call of Telegram (getUpdates). */
export function chatsLimitOf(): number {
  return TELEGRAM_TOTAL_MS + SEND_MARGIN_MS;
}

export class Outbox {
  private readonly deps: OutboxDeps;
  private readonly now: () => Date;
  /** The channels whose rows are being sent right now. */
  private readonly busy = new Map<NotifyChannelKind, Promise<void>>();
  private stopTicker: (() => void) | null = null;
  private stopped = false;

  constructor(deps: OutboxDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  /** Gives up what waited too long while the app was off, then a pass now and one every NOTIFY_TICK_MS. */
  start(): void {
    this.stopped = false;
    this.expire(this.now());
    this.stopTicker = (this.deps.setTicker ?? startTicker)(() => this.kick(), NOTIFY_TICK_MS);
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    this.stopTicker?.();
    this.stopTicker = null;
  }

  /** A pass in the background; never throws. */
  kick(): void {
    void this.pass();
  }

  /**
   * One pass over the due rows: each channel that is not sending already works its rows off; one that is sending goes on
   * with its own work, which also takes the new rows. Resolves when both are done. Never rejects.
   */
  async pass(): Promise<void> {
    let due: OutboxRow[];
    try {
      due = this.deps.store.due(this.now().toISOString());
    } catch (error) {
      this.deps.log(internalErrorLine(error));
      return;
    }
    const kinds = [...new Set(due.map((row) => row.channel))];
    await Promise.all(kinds.map((kind) => {
      const under = this.busy.get(kind);
      if (under !== undefined) return under;
      const work = this.workOff(kind).finally(() => this.busy.delete(kind));
      this.busy.set(kind, work);
      return work;
    }));
  }

  /** Every row older than NOTIFY_GIVE_UP_MS is given up as expired (Design 9.1, at the start). */
  expire(now: Date): void {
    try {
      const limit = now.getTime() - NOTIFY_GIVE_UP_MS;
      for (const row of this.deps.store.outbox()) {
        if (Date.parse(row.createdAt) < limit) this.giveUp(row, 'expired', now);
      }
    } catch (error) {
      this.deps.log(internalErrorLine(error));
    }
  }

  /** The due rows of one channel, one after another, oldest first, until none is due. */
  private async workOff(kind: NotifyChannelKind): Promise<void> {
    while (!this.stopped) {
      try {
        const row = this.deps.store.due(this.now().toISOString()).find((one) => one.channel === kind);
        if (row === undefined) return;
        await this.deliver(row);
      } catch (error) {
        this.deps.log(internalErrorLine(error));
        return;
      }
    }
  }

  private async deliver(row: OutboxRow): Promise<void> {
    let channel: StoredChannel | null;
    let config: ChannelConfig;
    try {
      channel = this.deps.store.channel(row.channel);
      if (channel === null || !channel.choices.enabled) {
        // Removed or switched off meanwhile: nothing more goes out on it.
        this.deps.store.dropOutbox(row.id);
        return;
      }
      config = this.configOf(channel);
    } catch (error) {
      // An unreadable secret file or damaged settings: no try can mend that, so the row is given up once (the card
      // says it through failing_since) instead of being tried again on every pass.
      this.deps.log(internalErrorLine(error));
      this.giveUp(row, BROKEN[row.channel], this.now());
      return;
    }
    const message = this.withOutage(channel, { subject: row.subject, body: row.body, shortBody: row.shortBody });
    const limit = this.deps.sendLimitMs?.[row.channel] ?? sendLimitOf(row.channel);
    let result: SendResult;
    try {
      result = await sendLimited(() => this.deps.channels.send(config, message), row.channel, limit);
    } catch (error) {
      this.deps.log(internalErrorLine(error));
      result = { ok: false, failure: { code: BROKEN[row.channel] } };
    }
    const now = this.now();
    if (result.ok) {
      this.deps.store.dropOutbox(row.id);
      this.deps.store.delivered(row.channel, now.toISOString());
      this.deps.events.emit({ type: 'changed', what: 'notify' });
      return;
    }
    const code = result.failure.code;
    const tries = row.tries + 1;
    const offset = NOTIFY_RETRY_OFFSETS_MS[tries - 1];
    if (PERMANENT_FAILURES.has(code) || offset === undefined || offset > NOTIFY_GIVE_UP_MS) {
      this.giveUp(row, code, now);
      return;
    }
    this.deps.store.retryAt(row.id, tries, new Date(Date.parse(row.createdAt) + offset).toISOString(), code);
  }

  private configOf(channel: StoredChannel): ChannelConfig {
    if (channel.kind === 'email') {
      return {
        kind: 'email', settings: channel.settings, password: this.deps.secrets.get('email-password'),
        pinnedCert: channel.pinnedCert, serverName: this.deps.serverName,
      };
    }
    // Without a token Home Assistant refuses: the sender says so with its own code.
    if (channel.kind === 'ha') {
      return { kind: 'ha', settings: channel.settings, token: this.deps.secrets.get('ha-token') ?? '', pinnedCert: channel.pinnedCert };
    }
    // Without a token the sender of Telegram refuses before any call (telegram_token_refused).
    if (channel.kind === 'telegram') return { kind: 'telegram', settings: channel.settings, token: this.deps.secrets.get('telegram-token') ?? '' };
    return { kind: channel.kind, settings: channel.settings, token: this.deps.secrets.get(SECRET_OF[channel.kind]) };
  }

  /** The first message after given-up ones says how many did not arrive (Design 8.2 „Nach einem Ausfall"). */
  private withOutage(channel: StoredChannel, message: OutgoingMessage): OutgoingMessage {
    if (channel.failingSince === null) return message;
    const now = this.now();
    const lost = this.deps.runs
      .finishedBetween('notify', channel.failingSince, new Date(now.getTime() + 1).toISOString())
      .filter((run) => this.deps.runs.get(run.id)?.steps
        .some((step) => step.code === 'notify_not_delivered' && step.data.channel === channel.kind) === true);
    const last = lost.at(-1);
    if (last === undefined || last.finishedAt === null) return message;
    // The paragraph is in the language the waiting message was built in, not the one stored now (R8).
    return withOutage(message, outageParagraph(channel.failingSince, last.finishedAt, lost.length, now, languageOfBody(message.body) ?? 'de'));
  }

  /**
   * Drops the row, marks the channel failing, and writes a run „Benachrichtigung" into the log (Design 9.4). A row that
   * only waited too long while the app was off (`expired`) says nothing about the channel: it gets its log entry but
   * does not set failing_since.
   */
  private giveUp(row: OutboxRow, code: NotifyFailureCode, now: Date): void {
    const at = now.toISOString();
    this.deps.store.dropOutbox(row.id);
    if (code !== 'expired') this.deps.store.gaveUp(row.channel, at, code);
    const runs = this.deps.runs;
    const id = runs.add('schedule', { kind: 'all' }, 'notify');
    runs.begin(id, { itemCount: 0, areas: [] });
    runs.addStep(id, {
      itemName: null, level: 'warning', code: 'notify_not_delivered',
      data: { channel: row.channel, reason: code, subject: row.subject }, detail: null,
    });
    runs.finish(id, 'warning', { newBytes: 0, itemCount: 0, areas: [] });
    this.deps.events.emit({ type: 'changed', what: 'runs' });
    this.deps.events.emit({ type: 'changed', what: 'notify' });
  }
}
