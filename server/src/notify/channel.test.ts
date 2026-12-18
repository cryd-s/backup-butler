import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotifyFailureCode } from '../api-types.ts';
import { PERMANENT_FAILURES, realChannels, type EmailConfig, type HaConfig } from './channel.ts';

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
    ];
    expect([...PERMANENT_FAILURES].sort()).toEqual([...permanent].sort());
    for (const passing of ['mail_address_unknown', 'mail_unreachable', 'mail_timeout', 'mail_busy', 'mail_protocol',
      'ha_address_unknown', 'ha_unreachable', 'ha_timeout', 'ha_error', 'expired'] as const) {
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
});
