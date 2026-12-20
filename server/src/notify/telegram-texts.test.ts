import { describe, expect, it } from 'vitest';
import type { NotifyChannelKind, StatusReason } from '../api-types.ts';
import { compose } from './compose.ts';
import { notifyTextsFor } from './texts-lang.ts';

// The sentences of the messages that name Telegram, in both languages: the reason „kommt nicht an", its „Erledigt",
// and the test message. A channel that fails is told over the other channels, so these go out by e-mail and to Home
// Assistant; the test message goes to Telegram itself.

const NOW = new Date(2026, 11, 20, 10, 0);
const failing = (days: number, channel: NotifyChannelKind = 'telegram'): StatusReason =>
  ({ key: `notify_failing|-|-|${channel}`, level: 'warning', notify: true, code: 'notify_failing', channel, days });

describe('the words of the messages about Telegram', () => {
  it('German', () => {
    const x = notifyTextsFor('de');
    expect(x.reason(failing(2), NOW)).toBe(
      'Benachrichtigungen über Telegram kommen seit 2 Tagen nicht an. Unter „Einstellungen“ › „Benachrichtigungen“ steht, woran es liegt.',
    );
    expect(x.reason(failing(0), NOW)).toContain('Benachrichtigungen über Telegram kommen seit heute nicht an.');
    expect(x.done(failing(2))).toBe('Benachrichtigungen über Telegram kommen wieder an.');
    expect(x.test.intro('telegram')).toBe(
      'Diese Nachricht hast du unter „Einstellungen“ › „Benachrichtigungen“ mit „Test senden“ angefordert. Sie ist angekommen: Die Benachrichtigungen über Telegram funktionieren.',
    );
    // The two others say what they said before.
    expect(x.test.intro('email')).toContain('Die E-Mail-Benachrichtigungen funktionieren.');
    expect(x.test.intro('ha')).toContain('Die Benachrichtigungen an Home Assistant funktionieren.');
    expect(x.reason(failing(2, 'ha'), NOW)).toContain('Benachrichtigungen an Home Assistant kommen');
    expect(x.reason(failing(2, 'email'), NOW)).toContain('Benachrichtigungen per E-Mail kommen');
    expect(x.done(failing(2, 'ha'))).toBe('Benachrichtigungen an Home Assistant kommen wieder an.');
  });

  it('English', () => {
    const x = notifyTextsFor('en');
    expect(x.reason(failing(2), NOW)).toBe(
      'Notifications over Telegram haven’t been arriving for 2 days. Under “Settings” › “Notifications” you can see what is wrong.',
    );
    expect(x.done(failing(2))).toBe('Notifications over Telegram are arriving again.');
    expect(x.test.intro('telegram')).toBe(
      'You asked for this message under “Settings” › “Notifications” with “Send test”. It arrived: Notifications over Telegram work.',
    );
    expect(x.test.intro('ha')).toContain('Notifications to Home Assistant work.');
    expect(x.done(failing(2, 'email'))).toBe('Email notifications are arriving again.');
  });

  it('the test message for Telegram: its subject, and a short form that says it arrived over Telegram', () => {
    for (const [lang, words] of [['de', 'über Telegram funktionieren.'], ['en', 'over Telegram work.']] as const) {
      const message = compose.test({ lang, server: 'tower', now: NOW, kind: 'telegram', health: 'ok', open: [], enabled: true, choices: ['onErrors'] });
      expect(message.body).toContain(words);
      expect(message.shortBody).toContain(words);
      expect(message.shortBody.length).toBeLessThanOrEqual(1000);
    }
  });
});
