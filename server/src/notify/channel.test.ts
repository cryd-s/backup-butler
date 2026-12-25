import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotifyFailureCode } from '../api-types.ts';
import { PERMANENT_FAILURES, realChannels, type EmailConfig, type HaConfig, type TelegramConfig } from './channel.ts';

const behaviour = vi.hoisted(() => ({ mode: 'reject' as 'reject' | 'throw' | 'answer' }));

vi.mock('./smtp.ts', () => ({
  sendEmail: vi.fn(() => {
    if (behaviour.mode === 'throw') throw new Error('kaputt');
    if (behaviour.mode === 'reject') return Promise.reject(new Error('kaputt'));
    return Promise.resolve({ ok: true });
  }),
}));
vi.mock('./ha.ts', () => ({
  sendHa: vi.fn(() => {
    if (behaviour.mode === 'throw') throw new Error('kaputt');
    if (behaviour.mode === 'reject') return Promise.reject(new Error('kaputt'));
    return Promise.resolve({ ok: true });
  }),
  listHaServices: vi.fn(() => {
    if (behaviour.mode === 'throw') throw new Error('kaputt');
    if (behaviour.mode === 'reject') return Promise.reject(new Error('kaputt'));
    return Promise.resolve({ ok: true, services: [{ service: 'persistent_notification', label: 'Hinweis in Home Assistant' }] });
  }),
}));

// A made-up token, and an error as a careless HTTP client would word it: with the whole address, token included.
const TELEGRAM_TOKEN = '000000:TEST-kein-echter-Schluessel';
const withAddress = (): Error =>
  Object.assign(new Error(`request to https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage failed`), {
    cause: new Error(`connect ECONNRESET https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`),
  });
vi.mock('./telegram.ts', () => ({
  sendTelegram: vi.fn(() => {
    if (behaviour.mode === 'throw') throw withAddress();
    if (behaviour.mode === 'reject') return Promise.reject(withAddress());
    return Promise.resolve({ ok: true });
  }),
  findTelegramChats: vi.fn(() => {
    if (behaviour.mode === 'throw') throw withAddress();
    if (behaviour.mode === 'reject') return Promise.reject(withAddress());
    return Promise.resolve({ ok: true, chats: [{ id: '4711', label: 'Testchat' }] });
  }),
}));

const EMAIL: EmailConfig = {
  kind: 'email', password: 'test-passwort-123', pinnedCert: null, serverName: 'unraid',
  settings: {
    provider: 'other', host: '127.0.0.1', port: 2525, security: 'none', user: '', from: 'backup@example.org', to: 'owner@example.org',
  },
};
const HA: HaConfig = {
  kind: 'ha', token: 'test-schluessel-abc', pinnedCert: null,
  settings: { address: 'http://127.0.0.1:8123', service: 'persistent_notification', serviceLabel: 'Hinweis in Home Assistant' },
};
const TELEGRAM: TelegramConfig = { kind: 'telegram', token: TELEGRAM_TOKEN, settings: { chatId: '4711', chatLabel: 'Testchat' } };
const MESSAGE = { subject: 'Betreff', body: 'Inhalt', shortBody: 'Kurz' };

afterEach(() => { behaviour.mode = 'reject'; });

describe('channel', () => {
  it('PERMANENT_FAILURES holds exactly the codes marked permanent in Design 9.3', () => {
    const permanent: NotifyFailureCode[] = [
      'mail_tls_failed', 'mail_cert_untrusted', 'mail_cert_name', 'mail_cert_expired', 'mail_cert_changed', 'mail_no_starttls',
      'mail_auth_unsupported', 'mail_auth_failed', 'mail_auth_required', 'mail_sender_refused', 'mail_recipient_refused',
      'mail_refused',
      'ha_tls_failed', 'ha_cert_untrusted', 'ha_cert_name', 'ha_cert_expired', 'ha_cert_changed', 'ha_not_ha',
      'ha_token_refused', 'ha_forbidden', 'ha_service_missing', 'ha_no_services',
      'telegram_token_refused', 'telegram_chat_not_found', 'telegram_blocked',
      'push_token_refused', 'push_not_found',
    ];
    expect([...PERMANENT_FAILURES].sort()).toEqual([...permanent].sort());
    for (const passing of ['mail_address_unknown', 'mail_unreachable', 'mail_timeout', 'mail_busy', 'mail_protocol',
      'ha_address_unknown', 'ha_unreachable', 'ha_timeout', 'ha_error',
      'telegram_address_unknown', 'telegram_unreachable', 'telegram_timeout', 'telegram_tls_failed', 'telegram_busy', 'telegram_error',
      'expired'] as const) {
      expect(PERMANENT_FAILURES.has(passing)).toBe(false);
    }
  });

  it('realChannels never throws: a throwing sender becomes mail_protocol or ha_error', async () => {
    const channels = realChannels();
    for (const mode of ['reject', 'throw'] as const) {
      behaviour.mode = mode;
      await expect(channels.send(EMAIL, MESSAGE)).resolves.toEqual({ ok: false, failure: { code: 'mail_protocol' } });
      await expect(channels.send(HA, MESSAGE)).resolves.toEqual({ ok: false, failure: { code: 'ha_error' } });
      await expect(channels.haServices({ address: HA.settings.address, token: HA.token, pinnedCert: null }))
        .resolves.toEqual({ ok: false, failure: { code: 'ha_error' } });
    }
    behaviour.mode = 'answer';
    await expect(channels.send(EMAIL, MESSAGE)).resolves.toEqual({ ok: true });
    await expect(channels.send(HA, MESSAGE)).resolves.toEqual({ ok: true });
    await expect(channels.haServices({ address: HA.settings.address, token: HA.token, pinnedCert: null }))
      .resolves.toMatchObject({ ok: true });
  });

  it('a throwing Telegram sender becomes telegram_error, and nothing of the error (its text holds the address with the token) is kept', async () => {
    const channels = realChannels();
    for (const mode of ['reject', 'throw'] as const) {
      behaviour.mode = mode;
      const sent = await channels.send(TELEGRAM, MESSAGE);
      const found = await channels.telegramChats(TELEGRAM_TOKEN);
      expect(sent).toEqual({ ok: false, failure: { code: 'telegram_error' } });
      expect(found).toEqual({ ok: false, failure: { code: 'telegram_error' } });
      for (const result of [sent, found]) {
        expect(JSON.stringify(result)).toBe('{"ok":false,"failure":{"code":"telegram_error"}}');
        expect(Object.keys((result as { failure: object }).failure)).toEqual(['code']);
      }
    }
    behaviour.mode = 'answer';
    await expect(channels.send(TELEGRAM, MESSAGE)).resolves.toEqual({ ok: true });
    await expect(channels.telegramChats(TELEGRAM_TOKEN)).resolves.toEqual({ ok: true, chats: [{ id: '4711', label: 'Testchat' }] });
  });
});
