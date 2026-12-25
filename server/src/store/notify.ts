import type { DatabaseSync } from 'node:sqlite';
import type {
  EmailSettings, HaSettings, NotifyChannelKind, NotifyChoices, NotifyFailureCode, PushKind, PushSettings, ReasonLevel, StatusReason, TelegramSettings,
} from '../api-types.ts';

// The tables of schema 10 (Design 6): the channels, what each was told, what the evaluations saw, the outbox, and the
// runs already looked at. No secret is ever written here: those live in NotifySecrets (Design 13).

interface StoredChannelBase {
  choices: NotifyChoices; pinnedCert: string | null;
  lastOkAt: string | null; failingSince: string | null; lastFailure: NotifyFailureCode | null; updatedAt: string;
}
export type StoredChannel =
  | (StoredChannelBase & { kind: 'email'; settings: EmailSettings })
  | (StoredChannelBase & { kind: 'ha'; settings: HaSettings })
  | (StoredChannelBase & { kind: 'telegram'; settings: TelegramSettings })
  | (StoredChannelBase & { kind: PushKind; settings: PushSettings });
/** ZD36, Frage 3: was ein neu gespeicherter Weg bekommt. */
export const DEFAULT_CHOICES: Record<NotifyChannelKind, NotifyChoices> = {
  email: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true },
  ha: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
  // As Home Assistant: a message on a phone, so no weekly overview unless it is ticked.
  telegram: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
  ntfy: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
  gotify: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
  discord: { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false },
};
/** silent (Etappe 8, Design 1.2): told without a message of its own; such a row never gets an „Erledigt". */
export interface ToldRow { key: string; level: ReasonLevel; toldAt: string; silent: boolean }
export interface SeenRow { key: string; firstSeenAt: string; lastSeenAt: string; sightings: number; reason: StatusReason }
export interface OutboxRow {
  id: number; channel: NotifyChannelKind; createdAt: string; nextTryAt: string; tries: number;
  subject: string; body: string; shortBody: string; kind: 'state' | 'weekly'; lastFailure: NotifyFailureCode | null;
}
export interface NewMessage { channel: NotifyChannelKind; kind: 'state' | 'weekly'; subject: string; body: string; shortBody: string }

interface ChannelRow {
  kind: NotifyChannelKind;
  enabled: number; on_errors: number; on_warnings: number; after_runs: number; weekly: number;
  settings: string; pinned_cert: string | null;
  last_ok_at: string | null; failing_since: string | null; last_failure: NotifyFailureCode | null; updated_at: string;
}
interface OutboxDbRow {
  id: number; channel: NotifyChannelKind; created_at: string; next_try_at: string; tries: number;
  subject: string; body: string; short_body: string; kind: 'state' | 'weekly'; last_failure: NotifyFailureCode | null;
}

const CHANNEL_COLUMNS = `kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert, last_ok_at,
  failing_since, last_failure, updated_at`;
const OUTBOX_COLUMNS = 'id, channel, created_at, next_try_at, tries, subject, body, short_body, kind, last_failure';

/** The column of each choice. */
const CHOICE_COLUMNS: Record<keyof NotifyChoices, string> = {
  enabled: 'enabled', onErrors: 'on_errors', onWarnings: 'on_warnings', afterRuns: 'after_runs', weekly: 'weekly',
};

/** Only the named fields: whatever else an object carries (a password, a token) never reaches the database. */
function emailSettingsOf(s: EmailSettings): EmailSettings {
  return { provider: s.provider, host: s.host, port: s.port, security: s.security, user: s.user, from: s.from, to: s.to };
}
function haSettingsOf(s: HaSettings): HaSettings {
  return { address: s.address, service: s.service, serviceLabel: s.serviceLabel };
}
/** Both as texts, whatever the row holds (a document not written by this app): the sender checks the form of the ID. */
function telegramSettingsOf(s: TelegramSettings): TelegramSettings {
  return { chatId: typeof s.chatId === 'string' ? s.chatId : '', chatLabel: typeof s.chatLabel === 'string' ? s.chatLabel : '' };
}
/** As for Telegram: the sender checks the form. */
function pushSettingsOf(s: PushSettings): PushSettings {
  return { address: typeof s.address === 'string' ? s.address : '', topic: typeof s.topic === 'string' ? s.topic : '' };
}

function toChannel(row: ChannelRow): StoredChannel {
  const base: StoredChannelBase = {
    choices: {
      enabled: row.enabled === 1, onErrors: row.on_errors === 1, onWarnings: row.on_warnings === 1,
      afterRuns: row.after_runs === 1, weekly: row.weekly === 1,
    },
    pinnedCert: row.pinned_cert,
    lastOkAt: row.last_ok_at, failingSince: row.failing_since, lastFailure: row.last_failure, updatedAt: row.updated_at,
  };
  // Damaged JSON throws, on purpose.
  if (row.kind === 'email') return { ...base, kind: 'email', settings: emailSettingsOf(JSON.parse(row.settings) as EmailSettings) };
  if (row.kind === 'ha') return { ...base, kind: 'ha', settings: haSettingsOf(JSON.parse(row.settings) as HaSettings) };
  // Telegram's certificate is never pinned: whatever the column holds (a document not written by this app) is not used.
  if (row.kind === 'telegram') return { ...base, pinnedCert: null, kind: 'telegram', settings: telegramSettingsOf(JSON.parse(row.settings) as TelegramSettings) };
  return { ...base, pinnedCert: null, kind: row.kind, settings: pushSettingsOf(JSON.parse(row.settings) as PushSettings) };
}

function toOutbox(row: OutboxDbRow): OutboxRow {
  return {
    id: row.id, channel: row.channel, createdAt: row.created_at, nextTryAt: row.next_try_at, tries: row.tries,
    subject: row.subject, body: row.body, shortBody: row.short_body, kind: row.kind, lastFailure: row.last_failure,
  };
}

export class NotifyStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  channel(kind: NotifyChannelKind): StoredChannel | null {
    const row = this.db.prepare(`select ${CHANNEL_COLUMNS} from notify_channels where kind = ?`).get(kind) as ChannelRow | undefined;
    return row ? toChannel(row) : null;
  }

  /** In the order of their names in the table. */
  channels(): StoredChannel[] {
    const rows = this.db.prepare(`select ${CHANNEL_COLUMNS} from notify_channels order by kind`).all() as unknown as ChannelRow[];
    return rows.map(toChannel);
  }

  /** Neu: mit DEFAULT_CHOICES; vorhanden: nur settings und pinnedCert. */
  saveChannel(kind: 'email', settings: EmailSettings, pinnedCert: string | null): StoredChannel;
  saveChannel(kind: 'ha', settings: HaSettings, pinnedCert: string | null): StoredChannel;
  /** Telegram has no certificate to pin. */
  saveChannel(kind: 'telegram', settings: TelegramSettings): StoredChannel;
  saveChannel(kind: PushKind, settings: PushSettings): StoredChannel;
  saveChannel(kind: NotifyChannelKind, settings: EmailSettings | HaSettings | TelegramSettings | PushSettings, pinnedCert: string | null = null): StoredChannel {
    const text = JSON.stringify(
      kind === 'email' ? emailSettingsOf(settings as EmailSettings)
        : kind === 'ha' ? haSettingsOf(settings as HaSettings)
          : kind === 'telegram' ? telegramSettingsOf(settings as TelegramSettings)
            : pushSettingsOf(settings as PushSettings),
    );
    const at = this.now().toISOString();
    const choices = DEFAULT_CHOICES[kind];
    this.db
      .prepare(
        `insert into notify_channels (kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (kind) do update set settings = excluded.settings, pinned_cert = excluded.pinned_cert,
           updated_at = excluded.updated_at`,
      )
      .run(
        kind, choices.enabled ? 1 : 0, choices.onErrors ? 1 : 0, choices.onWarnings ? 1 : 0, choices.afterRuns ? 1 : 0,
        choices.weekly ? 1 : 0, text, pinnedCert, at,
      );
    return this.channel(kind)!;
  }

  /** null, wenn nicht eingerichtet. */
  setChoices(kind: NotifyChannelKind, patch: Partial<NotifyChoices>): StoredChannel | null {
    if (this.channel(kind) === null) return null;
    const set = (Object.keys(CHOICE_COLUMNS) as (keyof NotifyChoices)[]).filter((name) => patch[name] !== undefined);
    if (set.length > 0) {
      this.db
        .prepare(`update notify_channels set ${set.map((name) => `${CHOICE_COLUMNS[name]} = ?`).join(', ')}, updated_at = ? where kind = ?`)
        .run(...set.map((name) => (patch[name] ? 1 : 0)), this.now().toISOString(), kind);
    }
    return this.channel(kind);
  }

  /** Zeile, notify_told und notify_outbox des Wegs (das Geheimnis löscht NotifySecrets). */
  removeChannel(kind: NotifyChannelKind): void {
    this.inSavepoint(() => {
      this.silence(kind);
      this.db.prepare('delete from notify_channels where kind = ?').run(kind);
    });
  }

  /** Weg aus (Design 7.6): notify_told und notify_outbox des Wegs leeren. */
  silence(kind: NotifyChannelKind): void {
    this.inSavepoint(() => {
      this.db.prepare('delete from notify_told where channel = ?').run(kind);
      this.db.prepare('delete from notify_outbox where channel = ?').run(kind);
    });
  }

  /** last_ok_at = at; failing_since, last_failure null. */
  delivered(kind: NotifyChannelKind, at: string): void {
    this.db
      .prepare('update notify_channels set last_ok_at = ?, failing_since = null, last_failure = null where kind = ?')
      .run(at, kind);
  }

  /** failing_since ??= at; last_failure = code. */
  gaveUp(kind: NotifyChannelKind, at: string, code: NotifyFailureCode): void {
    this.db
      .prepare('update notify_channels set failing_since = coalesce(failing_since, ?), last_failure = ? where kind = ?')
      .run(at, code, kind);
  }

  told(channel: NotifyChannelKind): ToldRow[] {
    const rows = this.db
      .prepare('select key, level, told_at, silent from notify_told where channel = ? order by key')
      .all(channel) as unknown as { key: string; level: ReasonLevel; told_at: string; silent: number }[];
    return rows.map((row) => ({ key: row.key, level: row.level, toldAt: row.told_at, silent: row.silent === 1 }));
  }

  /**
   * Ein neuer Schlüssel bekommt opts.silent (Vorgabe false). Ein lautes tell eines schon erzählten Schlüssels setzt
   * silent = 0 und die neue Zeit (der stille Grund wird später doch gesagt); ein stilles tell macht eine Zeile nie still
   * und lässt ihre Zeit.
   */
  tell(channel: NotifyChannelKind, rows: { key: string; level: ReasonLevel }[], at: string, opts?: { silent?: boolean }): void {
    const silent = opts?.silent === true ? 1 : 0;
    const write = this.db.prepare(
      `insert into notify_told (channel, key, level, told_at, silent) values (?, ?, ?, ?, ?)
       on conflict (channel, key) do update set level = excluded.level,
         told_at = case when excluded.silent = 0 then excluded.told_at else told_at end,
         silent = min(silent, excluded.silent)`,
    );
    this.inSavepoint(() => { for (const row of rows) write.run(channel, row.key, row.level, at, silent); });
  }

  forget(channel: NotifyChannelKind, keys: string[]): void {
    const drop = this.db.prepare('delete from notify_told where channel = ? and key = ?');
    this.inSavepoint(() => { for (const key of keys) drop.run(channel, key); });
  }

  /** In the order they were first seen. */
  seen(): SeenRow[] {
    const rows = this.db
      .prepare('select key, first_seen_at, last_seen_at, sightings, reason from status_seen order by first_seen_at, key')
      .all() as unknown as { key: string; first_seen_at: string; last_seen_at: string; sightings: number; reason: string }[];
    return rows.map((row) => ({
      key: row.key, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, sightings: row.sightings,
      reason: JSON.parse(row.reason) as StatusReason,
    }));
  }

  seenKeys(): Set<string> {
    const rows = this.db.prepare('select key from status_seen').all() as unknown as { key: string }[];
    return new Set(rows.map((row) => row.key));
  }

  /** Je Grund: neu mit sightings 1, first_seen_at = last_seen_at = at; sonst sightings + 1, last_seen_at, reason. */
  see(reasons: StatusReason[], at: string): void {
    const write = this.db.prepare(
      `insert into status_seen (key, first_seen_at, last_seen_at, sightings, reason) values (?, ?, ?, 1, ?)
       on conflict (key) do update set sightings = sightings + 1, last_seen_at = excluded.last_seen_at, reason = excluded.reason`,
    );
    this.inSavepoint(() => { for (const reason of reasons) write.run(reason.key, at, at, JSON.stringify(reason)); });
  }

  unsee(keys: string[]): void {
    const drop = this.db.prepare('delete from status_seen where key = ?');
    this.inSavepoint(() => { for (const key of keys) drop.run(key); });
  }

  /** next_try_at = created_at = at. */
  enqueue(message: NewMessage, at: string): number {
    const result = this.db
      .prepare(
        `insert into notify_outbox (channel, created_at, next_try_at, subject, body, short_body, kind)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(message.channel, at, at, message.subject, message.body, message.shortBody, message.kind);
    return Number(result.lastInsertRowid);
  }

  /** next_try_at <= at, nach id. */
  due(at: string): OutboxRow[] {
    const rows = this.db
      .prepare(`select ${OUTBOX_COLUMNS} from notify_outbox where next_try_at <= ? order by id`)
      .all(at) as unknown as OutboxDbRow[];
    return rows.map(toOutbox);
  }

  /** By id; all channels without `channel`. */
  outbox(channel?: NotifyChannelKind): OutboxRow[] {
    const rows = (channel === undefined
      ? this.db.prepare(`select ${OUTBOX_COLUMNS} from notify_outbox order by id`).all()
      : this.db.prepare(`select ${OUTBOX_COLUMNS} from notify_outbox where channel = ? order by id`).all(channel)) as unknown as OutboxDbRow[];
    return rows.map(toOutbox);
  }

  retryAt(id: number, tries: number, nextTryAt: string, failure: NotifyFailureCode): void {
    this.db
      .prepare('update notify_outbox set tries = ?, next_try_at = ?, last_failure = ? where id = ?')
      .run(tries, nextTryAt, failure, id);
  }

  dropOutbox(id: number): void {
    this.db.prepare('delete from notify_outbox where id = ?').run(id);
  }

  /** Beendete Läufe (finished_at gesetzt), die nicht in notify_runs stehen, älteste zuerst (nach finished_at). */
  unnotifiedRuns(): string[] {
    const rows = this.db
      .prepare(
        `select id from runs where finished_at is not null and id not in (select run_id from notify_runs)
         order by finished_at, queued_at, id`,
      )
      .all() as unknown as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** A run already marked keeps its first time. */
  markRunsNotified(ids: string[], at: string): void {
    const mark = this.db.prepare('insert into notify_runs (run_id, at) values (?, ?) on conflict (run_id) do nothing');
    this.inSavepoint(() => { for (const id of ids) mark.run(id, at); });
  }

  private inSavepoint(fn: () => void): void {
    this.db.exec('savepoint notify_store');
    try {
      fn();
      this.db.exec('release notify_store');
    } catch (err) {
      this.db.exec('rollback to notify_store');
      this.db.exec('release notify_store');
      throw err;
    }
  }
}
