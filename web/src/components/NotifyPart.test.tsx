import type { EmailChannelView, HaChannelView, NotifyView, TelegramChannelView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render as renderDom, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiFailure, getNotify, removeNotifyChannel, saveEmailChannel, setNotifyChoices, testEmailChannel, testHaChannel, testTelegramChannel,
} from '../api.ts';
import { ServerEventsProvider } from '../events.ts';
import { t } from '../strings.ts';
import { NotifyPart } from './NotifyPart.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getNotify: vi.fn(),
  saveEmailChannel: vi.fn(),
  setNotifyChoices: vi.fn(),
  testEmailChannel: vi.fn(),
  testHaChannel: vi.fn(),
  testTelegramChannel: vi.fn(),
  removeNotifyChannel: vi.fn(),
}));
vi.mock('../session.tsx', () => ({
  useSession: () => ({
    state: { setupDone: true, loggedIn: true, demo: false, username: 'chef', version: '0.1.0' },
    refresh: vi.fn(),
  }),
}));

const NOW = new Date(2026, 11, 14, 12, 0);
/** A point in time on a day of the month 12 (local time, so no time zone matters). */
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).toISOString();

const choices = { enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true };
const state = { lastOkAt: null, failingSince: null, lastFailure: null, waiting: 0, pinnedCert: null };

const email: EmailChannelView = {
  ...choices, ...state, provider: 'other', host: 'mail.example.org', port: 587, security: 'starttls', user: 'ich@example.org',
  from: 'ich@example.org', to: 'du@example.org', passwordSet: true,
};
const ha: HaChannelView = {
  ...choices, ...state, address: 'http://127.0.0.1:8123', service: 'mobile_app_handy', serviceLabel: 'Handy-App: handy', tokenSet: true,
};

const telegram: TelegramChannelView = { ...choices, ...state, weekly: false, chatId: '-1001234', chatLabel: 'Familie', tokenSet: true };

const view = (partial: Partial<NotifyView> = {}): NotifyView => ({ email: null, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: false, ...partial });

let client: QueryClient;
function render(ui: ReactElement) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderDom(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const texts = t.settings.notify;
const cardOf = async (title: string) => {
  const heading = await screen.findByRole('heading', { level: 3, name: title });
  const card = heading.closest<HTMLElement>('[data-card]');
  if (card === null) throw new Error(`no card for ${title}`);
  return card;
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.mocked(getNotify).mockResolvedValue(view());
});

afterEach(() => {
  vi.useRealTimers();
  client.clear();
});

describe('NotifyPart', () => {
  it('a channel not set up shows its title, text and Einrichten', async () => {
    render(<NotifyPart />);
    for (const kind of ['email', 'ha', 'telegram', 'ntfy', 'gotify', 'discord'] as const) {
      const card = await cardOf(texts[kind].title);
      expect(within(card).getByText(texts[kind].intro)).toBeInTheDocument();
      expect(within(card).getByRole('button', { name: 'Einrichten' })).toBeInTheDocument();
      expect(within(card).queryByRole('switch')).toBeNull();
    }
  });

  it('Einrichten opens the dialog of its channel', async () => {
    render(<NotifyPart />);
    const card = await cardOf('Home Assistant');
    await userEvent.click(within(card).getByRole('button', { name: 'Einrichten' }));
    expect(screen.getByRole('dialog', { name: 'Home Assistant einrichten' })).toBeInTheDocument();
  });

  it('a set-up channel shows the switch, the line, four choices and the state', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email, ha }));
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    expect(within(mail).getByRole('switch', { name: 'E-Mail-Benachrichtigungen' })).toBeChecked();
    expect(within(mail).getByText('An du@example.org über mail.example.org')).toBeInTheDocument();
    expect(within(mail).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, false, true]);
    expect(within(mail).getByRole('checkbox', { name: 'Wochenübersicht (montags um 08:00)' })).toBeInTheDocument();
    expect(within(mail).getByText('Noch nichts zugestellt.')).toBeInTheDocument();
    for (const name of ['Ändern', 'Test senden', 'Entfernen …']) {
      expect(within(mail).getByRole('button', { name })).toBeInTheDocument();
    }
    const home = await cardOf('Home Assistant');
    expect(within(home).getByRole('switch', { name: 'Benachrichtigungen an Home Assistant' })).toBeInTheDocument();
    expect(within(home).getByText('An Handy-App: handy über http://127.0.0.1:8123')).toBeInTheDocument();
  });

  it('each choice saves at once with PATCH', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email }));
    vi.mocked(setNotifyChoices).mockResolvedValue({ ...email, afterRuns: true });
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    await userEvent.click(within(mail).getByRole('checkbox', { name: 'Nach jedem Backup' }));
    expect(setNotifyChoices).toHaveBeenLastCalledWith('email', { afterRuns: true });
    await waitFor(() => expect(within(mail).getByRole('checkbox', { name: 'Nach jedem Backup' })).toBeChecked());
    await userEvent.click(within(mail).getByRole('checkbox', { name: 'Bei Fehlern' }));
    expect(setNotifyChoices).toHaveBeenLastCalledWith('email', { onErrors: false });
    await userEvent.click(within(mail).getByRole('switch'));
    expect(setNotifyChoices).toHaveBeenLastCalledWith('email', { enabled: false });
  });

  it('a refused choice says why and goes back', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email }));
    const { ApiFailure } = await import('../api.ts');
    vi.mocked(setNotifyChoices).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    await userEvent.click(within(mail).getByRole('checkbox', { name: 'Nach jedem Backup' }));
    expect(await within(mail).findByRole('alert')).toHaveTextContent(t.errors.network);
    expect(within(mail).getByRole('checkbox', { name: 'Nach jedem Backup' })).not.toBeChecked();
  });

  it('the choices are greyed while the channel is off', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ ha: { ...ha, enabled: false } }));
    render(<NotifyPart />);
    const home = await cardOf('Home Assistant');
    expect(within(home).getByRole('switch')).not.toBeChecked();
    for (const box of within(home).getAllByRole('checkbox')) expect(box).toBeDisabled();
  });

  it('Zuletzt zugestellt, Noch nichts zugestellt, and the failing line in the warning shape', async () => {
    vi.mocked(getNotify).mockResolvedValue(
      view({
        email: { ...email, lastOkAt: at(14, 3, 12) },
        ha: { ...ha, lastOkAt: at(3, 8, 5), failingSince: at(3, 9, 30), lastFailure: 'ha_token_refused' },
      }),
    );
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    expect(within(mail).getByText('Zuletzt zugestellt: heute um 03:12.')).toBeInTheDocument();
    const home = await cardOf('Home Assistant');
    const line = within(home).getByText('Seit dem 3.12. um 09:30 kommt nichts an: Home Assistant lehnt den Zugangsschlüssel ab.');
    // The shape of a warning, not of an error: the triangle, and no alert.
    expect(line.querySelector('svg[data-kind="warning"]')).not.toBeNull();
    expect(line).not.toHaveAttribute('role', 'alert');
    // Under the warning, when something was delivered once, when that was (design 9.5; review B1, minor 5).
    const lastOk = within(home).getByText('Zuletzt zugestellt: am 3.12. um 08:05.');
    expect(line.compareDocumentPosition(lastOk) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a channel that fails and never delivered shows the warning only', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ ha: { ...ha, failingSince: at(14, 9, 30), lastFailure: 'ha_unreachable' } }));
    render(<NotifyPart />);
    const home = await cardOf('Home Assistant');
    expect(within(home).getByText(/^Seit heute um 09:30 kommt nichts an/)).toBeInTheDocument();
    expect(within(home).queryByText(/Zuletzt zugestellt/)).toBeNull();
    expect(within(home).queryByText(texts.state.never)).toBeNull();
  });

  it('Zuletzt zugestellt names yesterday and a day before as the day words do', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email: { ...email, lastOkAt: at(13, 23, 59) }, ha: { ...ha, lastOkAt: at(3, 8, 5) } }));
    render(<NotifyPart />);
    expect(within(await cardOf('E-Mail')).getByText('Zuletzt zugestellt: gestern um 23:59.')).toBeInTheDocument();
    expect(within(await cardOf('Home Assistant')).getByText('Zuletzt zugestellt: am 3.12. um 08:05.')).toBeInTheDocument();
  });

  it('Test senden says Wird gesendet and then the answer below the card', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email, ha }));
    let finish: (value: { ok: true }) => void = () => undefined;
    vi.mocked(testEmailChannel).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    vi.mocked(testHaChannel).mockResolvedValue({ ok: false, failure: { code: 'ha_service_missing' } });
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    await userEvent.click(within(mail).getByRole('button', { name: 'Test senden' }));
    expect(within(mail).getByRole('button', { name: 'Wird gesendet …' })).toBeInTheDocument();
    // The stored values are tested: no body.
    expect(testEmailChannel).toHaveBeenCalledWith();
    await act(async () => finish({ ok: true }));
    expect(within(mail).getByRole('status')).toHaveTextContent(texts.answers.emailSent);
    expect(within(mail).getByRole('button', { name: 'Test senden' })).toBeInTheDocument();

    const home = await cardOf('Home Assistant');
    await userEvent.click(within(home).getByRole('button', { name: 'Test senden' }));
    expect(await within(home).findByText('Home Assistant kennt mobile_app_handy nicht mehr. Lade die Liste neu und wähle ein anderes Ziel.')).toBeInTheDocument();
    // Not a certificate: no word of trusting.
    expect(within(home).getByRole('status')).not.toHaveTextContent(texts.answers.trustInDialog);
  });

  it('a certificate answer on a card says where to trust it: the card has no button for it', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email, ha }));
    vi.mocked(testEmailChannel).mockResolvedValue({ ok: false, failure: { code: 'mail_cert_changed', certificate: { sha256: '12:34' } } });
    vi.mocked(testHaChannel).mockResolvedValue({ ok: false, failure: { code: 'ha_cert_untrusted', certificate: { sha256: 'AB:CD' } } });
    render(<NotifyPart />);
    for (const [title, first] of [
      ['E-Mail', 'mail.example.org zeigt ein anderes Zertifikat als das, dem du vertraut hast.'],
      ['Home Assistant', 'Das Zertifikat von http://127.0.0.1:8123 ist von keiner bekannten Stelle unterschrieben.'],
    ] as const) {
      const card = await cardOf(title);
      await userEvent.click(within(card).getByRole('button', { name: 'Test senden' }));
      const status = within(card).getByRole('status');
      await waitFor(() => expect(status).toHaveTextContent(first));
      // After the fingerprint, on a line of its own (review B1, I4).
      expect(status).toHaveTextContent('Vertrauen kannst du ihm unter „Ändern“: Drück dort „Test senden“ und dann den Knopf unter der Antwort.');
      expect(within(card).queryByRole('button', { name: /vertrauen/ })).toBeNull();
    }
  });

  it('Test senden on a card sends no body at all, so the server takes the stored values', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email, ha }));
    // The real calls of api.ts under the card, down to fetch.
    const real = await vi.importActual<typeof import('../api.ts')>('../api.ts');
    vi.mocked(testEmailChannel).mockImplementation(real.testEmailChannel);
    vi.mocked(testHaChannel).mockImplementation(real.testHaChannel);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(<NotifyPart />);
      for (const [title, path, said] of [
        ['E-Mail', '/api/notify/email/test', texts.answers.emailSent],
        ['Home Assistant', '/api/notify/ha/test', texts.answers.haSent('Handy-App: handy')],
      ] as const) {
        const card = await cardOf(title);
        fetchMock.mockClear();
        await userEvent.click(within(card).getByRole('button', { name: 'Test senden' }));
        expect(await within(card).findByText(said)).toBeInTheDocument();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(path);
        expect(init.method).toBe('POST');
        expect(init.body).toBeUndefined();
        expect((init.headers as Record<string, string>)['content-type']).toBeUndefined();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Entfernen asks first and removes on Entfernen', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email, ha }));
    vi.mocked(removeNotifyChannel).mockResolvedValue();
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    await userEvent.click(within(mail).getByRole('button', { name: 'Entfernen …' }));
    expect(removeNotifyChannel).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('E-Mail-Benachrichtigungen entfernen? Die Einstellungen und das Passwort werden gelöscht.')).toBeInTheDocument();
    // Abbrechen leaves everything as it was.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(removeNotifyChannel).not.toHaveBeenCalled();
    await userEvent.click(within(mail).getByRole('button', { name: 'Entfernen …' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Entfernen' }));
    expect(removeNotifyChannel).toHaveBeenCalledWith('email');
    await waitFor(() => expect(within(mail).getByRole('button', { name: 'Einrichten' })).toBeInTheDocument());
    expect(within(await cardOf('Home Assistant')).getByRole('switch')).toBeInTheDocument();
  });

  it('Entfernen stays focusable while it removes and takes no second click', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email }));
    let finish: () => void = () => undefined;
    vi.mocked(removeNotifyChannel).mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    await userEvent.click(within(mail).getByRole('button', { name: 'Entfernen …' }));
    const remove = within(screen.getByRole('dialog')).getByRole('button', { name: 'Entfernen' });
    await userEvent.click(remove);
    // aria-disabled as the rest of the page: the focus stays on it (review B1, minor 7).
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(remove).not.toBeDisabled();
    expect(remove).toHaveFocus();
    await userEvent.click(remove);
    expect(removeNotifyChannel).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await waitFor(() => expect(within(mail).getByRole('button', { name: 'Einrichten' })).toBeInTheDocument());
  });

  it('a switch the server could not write reads the channel again, and the ticks go back', async () => {
    // S1: switching on can answer internal_error when the ground state could not be written.
    vi.mocked(getNotify)
      .mockResolvedValueOnce(view({ email: { ...email, enabled: false } }))
      .mockResolvedValue(view({ email: { ...email, enabled: false, lastOkAt: at(14, 3, 12) } }));
    vi.mocked(setNotifyChoices).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    render(<NotifyPart />);
    const mail = await cardOf('E-Mail');
    expect(getNotify).toHaveBeenCalledTimes(1);
    await userEvent.click(within(mail).getByRole('switch'));
    expect(await within(mail).findByRole('alert')).toHaveTextContent(t.errors.codes.internal_error);
    // What is really stored: read again.
    expect(await within(mail).findByText('Zuletzt zugestellt: heute um 03:12.')).toBeInTheDocument();
    expect(getNotify).toHaveBeenCalledTimes(2);
    expect(within(mail).getByRole('switch')).not.toBeChecked();
  });

  it('a new channel the server could not switch on: the dialog says so, and the card shows what is stored', async () => {
    // S1: the channel then exists, switched off.
    vi.mocked(getNotify).mockResolvedValueOnce(view()).mockResolvedValue(view({ email: { ...email, enabled: false } }));
    vi.mocked(saveEmailChannel).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    render(<NotifyPart />);
    await userEvent.click(within(await cardOf('E-Mail')).getByRole('button', { name: 'Einrichten' }));
    const dialog = screen.getByRole('dialog', { name: 'E-Mail einrichten' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Server' }), 'mail.example.org');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(t.errors.codes.internal_error);
    await waitFor(() => expect(getNotify).toHaveBeenCalledTimes(2));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    const mail = await cardOf('E-Mail');
    expect(await within(mail).findByRole('switch', { name: 'E-Mail-Benachrichtigungen' })).not.toBeChecked();
    expect(within(mail).getByText('An du@example.org über mail.example.org')).toBeInTheDocument();
  });

  it('another refused save reads nothing again', async () => {
    vi.mocked(saveEmailChannel).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<NotifyPart />);
    await userEvent.click(within(await cardOf('E-Mail')).getByRole('button', { name: 'Einrichten' }));
    const dialog = screen.getByRole('dialog', { name: 'E-Mail einrichten' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Server' }), 'mail.example.org');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(t.errors.network);
    expect(getNotify).toHaveBeenCalledTimes(1);
  });

  it('the question of Home Assistant has its own words', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ ha }));
    render(<NotifyPart />);
    const home = await cardOf('Home Assistant');
    await userEvent.click(within(home).getByRole('button', { name: 'Entfernen …' }));
    expect(screen.getByText(texts.ha.removeAsk)).toBeInTheDocument();
  });
});

describe('NotifyPart: Telegram', () => {
  it('the cards stand in the order e-mail, Home Assistant, Telegram, ntfy, Gotify, Discord', async () => {
    render(<NotifyPart />);
    await cardOf('Telegram');
    expect([...document.querySelectorAll('[data-card]')].map((card) => card.getAttribute('data-card'))).toEqual(['email', 'ha', 'telegram', 'ntfy', 'gotify', 'discord']);
  });

  it('Einrichten opens the dialog of Telegram', async () => {
    render(<NotifyPart />);
    await userEvent.click(within(await cardOf('Telegram')).getByRole('button', { name: 'Einrichten' }));
    expect(screen.getByRole('dialog', { name: 'Telegram einrichten' })).toBeInTheDocument();
  });

  it('a set-up channel shows the switch, the chat by its name, four choices and the state', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ telegram }));
    render(<NotifyPart />);
    const card = await cardOf('Telegram');
    expect(within(card).getByRole('switch', { name: 'Benachrichtigungen über Telegram' })).toBeChecked();
    expect(within(card).getByText('An den Chat „Familie“ über Telegram')).toBeInTheDocument();
    expect(within(card).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, false, false]);
    expect(within(card).getByText('Noch nichts zugestellt.')).toBeInTheDocument();
    for (const name of ['Ändern', 'Test senden', 'Entfernen …']) {
      expect(within(card).getByRole('button', { name })).toBeInTheDocument();
    }
    // The token is nowhere in what the page got: only that one is set.
    expect(Object.keys(telegram)).not.toContain('token');
  });

  it('a chat whose ID was typed by hand is named by its ID', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ telegram: { ...telegram, chatId: '4711', chatLabel: '' } }));
    render(<NotifyPart />);
    expect(within(await cardOf('Telegram')).getByText('An den Chat 4711 über Telegram')).toBeInTheDocument();
  });

  it('Ändern opens the dialog with the stored chat', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ telegram }));
    render(<NotifyPart />);
    await userEvent.click(within(await cardOf('Telegram')).getByRole('button', { name: 'Ändern' }));
    const dialog = screen.getByRole('dialog', { name: 'Telegram ändern' });
    expect(within(dialog).getByRole('textbox', { name: 'Chat-ID' })).toHaveValue('-1001234');
  });

  it.each([
    ['telegram_blocked', 'Seit heute um 09:30 kommt nichts an: der Bot darf in den Chat nicht schreiben.'],
    ['telegram_token_refused', 'Seit heute um 09:30 kommt nichts an: Telegram lehnt den Zugangsschlüssel ab.'],
    [null, 'Seit heute um 09:30 kommt nichts an: die Verbindung zu Telegram klappt nicht.'],
  ] as const)('the failing line says why (%s)', async (lastFailure, sentence) => {
    vi.mocked(getNotify).mockResolvedValue(view({ telegram: { ...telegram, failingSince: at(14, 9, 30), lastFailure } }));
    render(<NotifyPart />);
    const line = within(await cardOf('Telegram')).getByText(sentence);
    expect(line.querySelector('svg[data-kind="warning"]')).not.toBeNull();
  });

  it('Test senden tests the stored values and says where the message should appear', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ telegram }));
    vi.mocked(testTelegramChannel).mockResolvedValue({ ok: true });
    render(<NotifyPart />);
    const card = await cardOf('Telegram');
    await userEvent.click(within(card).getByRole('button', { name: 'Test senden' }));
    expect(testTelegramChannel).toHaveBeenCalledWith();
    expect(testEmailChannel).not.toHaveBeenCalled();
    expect(testHaChannel).not.toHaveBeenCalled();
    expect(await within(card).findByText('Gesendet. Telegram hat die Nachricht angenommen; sie sollte gleich im Chat „Familie“ erscheinen.')).toBeInTheDocument();
  });

  it.each([
    ['telegram_chat_not_found', 'Telegram kennt diesen Chat nicht. Schreib dem Bot eine Nachricht und such den Chat mit „Chat finden“ neu.'],
    ['telegram_busy', 'Telegram nimmt von diesem Bot gerade keine weiteren Nachrichten an. Versuch es in ein paar Minuten noch einmal.'],
    ['expired', 'Telegram hat einen Fehler gemeldet. Versuch es später noch einmal.'],
  ] as const)('Test senden names the failure %s without a word of trusting', async (code, sentence) => {
    vi.mocked(getNotify).mockResolvedValue(view({ telegram }));
    vi.mocked(testTelegramChannel).mockResolvedValue({ ok: false, failure: { code } });
    render(<NotifyPart />);
    const card = await cardOf('Telegram');
    await userEvent.click(within(card).getByRole('button', { name: 'Test senden' }));
    expect(await within(card).findByText(sentence)).toBeInTheDocument();
    expect(within(card).getByRole('status')).not.toHaveTextContent(texts.answers.trustInDialog);
  });

  it('a choice saves at once with PATCH on telegram, and Entfernen asks in its own words', async () => {
    vi.mocked(getNotify).mockResolvedValue(view({ email, telegram }));
    vi.mocked(setNotifyChoices).mockResolvedValue({ ...telegram, weekly: true });
    vi.mocked(removeNotifyChannel).mockResolvedValue();
    render(<NotifyPart />);
    const card = await cardOf('Telegram');
    await userEvent.click(within(card).getByRole('checkbox', { name: 'Wochenübersicht (montags um 08:00)' }));
    expect(setNotifyChoices).toHaveBeenLastCalledWith('telegram', { weekly: true });
    await waitFor(() => expect(within(card).getByRole('checkbox', { name: 'Wochenübersicht (montags um 08:00)' })).toBeChecked());
    await userEvent.click(within(card).getByRole('button', { name: 'Entfernen …' }));
    const dialog = screen.getByRole('dialog', { name: 'Telegram' });
    expect(within(dialog).getByText('Benachrichtigungen über Telegram entfernen? Die Einstellungen und der Zugangsschlüssel werden gelöscht.')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));
    expect(removeNotifyChannel).toHaveBeenCalledWith('telegram');
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Einrichten' })).toBeInTheDocument());
    // The other channel stays as it is.
    expect(within(await cardOf('E-Mail')).getByRole('switch')).toBeInTheDocument();
  });
});

describe('NotifyPart and the live stream', () => {
  /** Stands in for the browser's EventSource. */
  class FakeEventSource extends EventTarget {
    static instances: FakeEventSource[] = [];
    static readonly CLOSED = 2;
    readyState = 1;
    constructor() {
      super();
      FakeEventSource.instances.push(this);
    }
    close(): void {
      this.readyState = 2;
    }
  }

  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a changed notify event loads the view again', async () => {
    vi.mocked(getNotify).mockResolvedValueOnce(view({ email })).mockResolvedValue(view({ email: { ...email, lastOkAt: at(14, 3, 12) } }));
    render(
      <ServerEventsProvider>
        <NotifyPart />
      </ServerEventsProvider>,
    );
    const mail = await cardOf('E-Mail');
    expect(within(mail).getByText('Noch nichts zugestellt.')).toBeInTheDocument();
    expect(getNotify).toHaveBeenCalledTimes(1);
    act(() => {
      FakeEventSource.instances[0]?.dispatchEvent(new MessageEvent('changed', { data: JSON.stringify({ what: 'notify' }) }));
    });
    expect(await within(mail).findByText('Zuletzt zugestellt: heute um 03:12.')).toBeInTheDocument();
    expect(getNotify).toHaveBeenCalledTimes(2);
  });
});
