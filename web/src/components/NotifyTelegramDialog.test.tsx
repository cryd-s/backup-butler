import type { TelegramChannelView } from '@api';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, findTelegramChats, saveTelegramChannel, testTelegramChannel } from '../api.ts';
import { t } from '../strings.ts';
import { NotifyTelegramDialog } from './NotifyTelegramDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  saveTelegramChannel: vi.fn(),
  testTelegramChannel: vi.fn(),
  findTelegramChats: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: {}, refresh: vi.fn() }) }));

const texts = t.settings.notify;
const labels = texts.telegramDialog;
// An obviously made-up token: no bot has it.
const TOKEN = '1:erfundenes-test-token';
const stored: TelegramChannelView = {
  enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false, lastOkAt: null, failingSince: null,
  lastFailure: null, waiting: 0, pinnedCert: null, chatId: '-1001234', chatLabel: 'Familie', tokenSet: true,
};

function open(view: TelegramChannelView | null = null, demo = false) {
  const onSaved = vi.fn();
  const onReload = vi.fn();
  const onClose = vi.fn();
  render(<NotifyTelegramDialog view={view} demo={demo} onSaved={onSaved} onReload={onReload} onClose={onClose} />);
  return { onSaved, onReload, onClose };
}
const token = () => screen.getByLabelText('Zugangsschlüssel');
const chat = () => screen.getByRole('combobox', { name: 'Chat' });
const chatId = () => screen.getByRole('textbox', { name: 'Chat-ID' });
const optionsOf = (select: HTMLElement) => [...select.querySelectorAll('option')].map((option) => option.textContent);
const findChat = () => userEvent.click(screen.getByRole('button', { name: 'Chat finden' }));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('NotifyTelegramDialog', () => {
  it('a new dialog says how to get a bot, links nowhere and has no chat yet', () => {
    open();
    expect(screen.getByRole('dialog', { name: 'Telegram einrichten' })).toBeInTheDocument();
    expect(screen.getByText(labels.tokenHint)).toBeInTheDocument();
    expect(labels.tokenHint).toContain('@BotFather');
    expect(labels.tokenHint).toContain('/newbot');
    // The app says „Zugangsschlüssel"; the hint names the word @BotFather uses for it.
    expect(labels.tokenHint).toContain('„token“');
    expect(screen.getByText(labels.chatHint)).toBeInTheDocument();
    expect(screen.getByRole('dialog').querySelector('a')).toBeNull();
    expect(token()).toHaveAttribute('type', 'password');
    expect(token()).toHaveValue('');
    expect(screen.queryByText(labels.tokenStored)).toBeNull();
    expect(optionsOf(chat())).toEqual(['']);
    expect(chatId()).toHaveValue('');
    expect(screen.queryByText(labels.demoHint)).toBeNull();
  });

  it('Chat finden without a token asks for it and calls nothing', async () => {
    open();
    await findChat();
    expect(findTelegramChats).not.toHaveBeenCalled();
    expect(screen.getByText(labels.tokenMissing)).toBeInTheDocument();
    expect(token()).toHaveAttribute('aria-invalid', 'true');
    expect(token()).toHaveFocus();
  });

  it('Chat finden takes the one chat that wrote, shows its name and fills the chat ID', async () => {
    vi.mocked(findTelegramChats).mockResolvedValue({ ok: true, chats: [{ id: '4711', label: 'Anna Beispiel' }] });
    open();
    await userEvent.type(token(), TOKEN);
    await findChat();
    expect(findTelegramChats).toHaveBeenCalledWith({ token: TOKEN });
    expect(await screen.findByText('1 Chat gefunden: Anna Beispiel.')).toBeInTheDocument();
    expect(optionsOf(chat())).toEqual(['Anna Beispiel']);
    expect(chat()).toHaveValue('4711');
    expect(chatId()).toHaveValue('4711');
  });

  it('of several chats the one that wrote last is chosen, and another one can be chosen', async () => {
    vi.mocked(findTelegramChats).mockResolvedValue({
      ok: true, chats: [{ id: '-1001234', label: 'Familie' }, { id: '4711', label: 'Anna Beispiel' }, { id: '4712', label: '' }],
    });
    vi.mocked(saveTelegramChannel).mockResolvedValue({ ...stored, chatId: '4711', chatLabel: 'Anna Beispiel' });
    const { onSaved, onClose } = open();
    await userEvent.type(token(), TOKEN);
    await findChat();
    expect(
      await screen.findByText('3 Chats gefunden. Gewählt ist Familie, dort wurde zuletzt geschrieben; unter „Chat“ kannst du einen anderen wählen.'),
    ).toBeInTheDocument();
    // A chat Telegram names nothing for shows its ID.
    expect(optionsOf(chat())).toEqual(['Familie', 'Anna Beispiel', '4712']);
    expect(chat()).toHaveValue('-1001234');
    expect(chatId()).toHaveValue('-1001234');
    await userEvent.selectOptions(chat(), '4711');
    expect(chatId()).toHaveValue('4711');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(saveTelegramChannel).toHaveBeenCalledWith({ chatId: '4711', chatLabel: 'Anna Beispiel', token: TOKEN });
    expect(onSaved).toHaveBeenCalledWith({ ...stored, chatId: '4711', chatLabel: 'Anna Beispiel' });
    expect(onClose).toHaveBeenCalled();
  });

  it('two chats of the same name are told apart by their ID', async () => {
    vi.mocked(findTelegramChats).mockResolvedValue({ ok: true, chats: [{ id: '4711', label: 'Anna' }, { id: '4712', label: 'Anna' }] });
    open();
    await userEvent.type(token(), TOKEN);
    await findChat();
    await screen.findByText(/^2 Chats gefunden\./);
    expect(optionsOf(chat())).toEqual(['Anna (4711)', 'Anna (4712)']);
  });

  it.each([
    ['telegram_no_chats', 'Dem Bot hat in den letzten 24 Stunden niemand geschrieben. Öffne ihn in Telegram, schick ihm irgendeine Nachricht und wähle noch einmal „Chat finden“.'],
    ['telegram_in_use', 'Diesen Bot benutzt schon ein anderes Programm; deshalb kann die App seine Chats nicht lesen. Leg bei @BotFather einen eigenen Bot für die App an, oder trag die Chat-ID von Hand ein.'],
    ['telegram_token_refused', 'Telegram lehnt den Zugangsschlüssel ab. Kopier ihn bei @BotFather noch einmal ganz, von der Zahl am Anfang bis zum letzten Zeichen.'],
    ['expired', 'Telegram hat einen Fehler gemeldet. Versuch es später noch einmal.'],
  ] as const)('Chat finden names the failure %s and keeps what was chosen', async (code, sentence) => {
    vi.mocked(findTelegramChats).mockResolvedValue({ ok: false, failure: { code } });
    open(stored);
    await userEvent.type(token(), TOKEN);
    await findChat();
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(chat()).toHaveValue('-1001234');
    expect(chatId()).toHaveValue('-1001234');
    // The token stays in its field: no sentence repeats it.
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it('a chat ID typed by hand is saved without a name, trimmed', async () => {
    vi.mocked(saveTelegramChannel).mockResolvedValue({ ...stored, chatId: '-100777', chatLabel: '' });
    open();
    await userEvent.type(token(), TOKEN);
    await userEvent.type(chatId(), '  -100777 ');
    expect(chat()).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(saveTelegramChannel).toHaveBeenCalledWith({ chatId: '-100777', chatLabel: '', token: TOKEN });
  });

  it('a chat ID typed by hand that is a found chat keeps the name of that chat', async () => {
    vi.mocked(findTelegramChats).mockResolvedValue({ ok: true, chats: [{ id: '4711', label: 'Anna' }, { id: '4712', label: 'Bernd' }] });
    vi.mocked(testTelegramChannel).mockResolvedValue({ ok: true });
    open();
    await userEvent.type(token(), TOKEN);
    await findChat();
    await screen.findByText(/^2 Chats gefunden\./);
    await userEvent.clear(chatId());
    expect(chat()).toHaveValue('');
    await userEvent.type(chatId(), '4712');
    expect(chat()).toHaveValue('4712');
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testTelegramChannel).toHaveBeenCalledWith({ chatId: '4712', chatLabel: 'Bernd', token: TOKEN });
    expect(await screen.findByText('Gesendet. Telegram hat die Nachricht angenommen; sie sollte gleich im Chat „Bernd“ erscheinen.')).toBeInTheDocument();
  });

  it('a stored token leaves the field empty and says so; the stored chat stands alone; nothing typed keeps the token', async () => {
    vi.mocked(saveTelegramChannel).mockResolvedValue(stored);
    const { onSaved, onClose } = open(stored);
    expect(screen.getByRole('dialog', { name: 'Telegram ändern' })).toBeInTheDocument();
    expect(token()).toHaveValue('');
    expect(screen.getByText(labels.tokenStored)).toBeInTheDocument();
    expect(optionsOf(chat())).toEqual(['Familie']);
    expect(chat()).toHaveValue('-1001234');
    expect(chatId()).toHaveValue('-1001234');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    const sent = vi.mocked(saveTelegramChannel).mock.calls[0]![0];
    expect(sent).not.toHaveProperty('token');
    expect(sent).toEqual({ chatId: '-1001234', chatLabel: 'Familie' });
    expect(onSaved).toHaveBeenCalledWith(stored);
    expect(onClose).toHaveBeenCalled();
  });

  it('Chat finden with a stored token sends none; the chat chosen before stays in the choice beside the found ones', async () => {
    vi.mocked(findTelegramChats).mockResolvedValue({ ok: true, chats: [{ id: '4711', label: 'Anna' }] });
    open(stored);
    await findChat();
    expect(findTelegramChats).toHaveBeenCalledWith({});
    expect(await screen.findByText('1 Chat gefunden: Anna.')).toBeInTheDocument();
    expect(optionsOf(chat())).toEqual(['Anna', 'Familie']);
    expect(chat()).toHaveValue('4711');
    await userEvent.selectOptions(chat(), '-1001234');
    expect(chatId()).toHaveValue('-1001234');
  });

  it('a stored chat without a name shows its ID', () => {
    open({ ...stored, chatId: '4711', chatLabel: '' });
    expect(optionsOf(chat())).toEqual(['4711']);
    expect(chat()).toHaveValue('4711');
  });

  it('Test senden and Speichern ask for the chat first', async () => {
    open();
    await userEvent.type(token(), TOKEN);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testTelegramChannel).not.toHaveBeenCalled();
    expect(screen.getByText(labels.chatMissing)).toBeInTheDocument();
    expect(chatId()).toHaveAttribute('aria-invalid', 'true');
    expect(chatId()).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(saveTelegramChannel).not.toHaveBeenCalled();
  });

  it.each([
    ['telegram_blocked', 'Der Bot darf in diesen Chat nicht schreiben. Öffne den Bot in Telegram und drück „Starten“; in einer Gruppe muss er Mitglied sein.'],
    ['telegram_chat_not_found', 'Telegram kennt diesen Chat nicht. Schreib dem Bot eine Nachricht und such den Chat mit „Chat finden“ neu.'],
    ['telegram_unreachable', 'Telegram antwortet nicht. Hat der Server gerade Internet? Manche Netze sperren Telegram.'],
    ['expired', 'Telegram hat einen Fehler gemeldet. Versuch es später noch einmal.'],
  ] as const)('Test senden names the failure %s', async (code, sentence) => {
    vi.mocked(testTelegramChannel).mockResolvedValue({ ok: false, failure: { code } });
    open(stored);
    await userEvent.type(token(), TOKEN);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testTelegramChannel).toHaveBeenCalledWith({ chatId: '-1001234', chatLabel: 'Familie', token: TOKEN });
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it('a token the server refuses is said under its field, a chat ID under the chat ID', async () => {
    vi.mocked(saveTelegramChannel).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'notify_telegram_token_invalid'), { field: 'token' }));
    vi.mocked(saveTelegramChannel).mockRejectedValueOnce(Object.assign(new ApiFailure(400, 'notify_telegram_chat_invalid'), { field: 'chatId' }));
    const { onSaved, onClose } = open();
    await userEvent.type(token(), 'kein-token');
    await userEvent.type(chatId(), 'abc');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(
      await screen.findByText('Das sieht nicht wie der Zugangsschlüssel eines Bots aus: Ziffern, ein Doppelpunkt, dann Buchstaben und Ziffern. Kopier ihn bei @BotFather noch einmal ganz.'),
    ).toBeInTheDocument();
    expect(token()).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(
      await screen.findByText('Das ist keine Chat-ID. Sie ist eine Zahl, bei Gruppen mit einem Minus davor. Am einfachsten wählst du „Chat finden“.'),
    ).toBeInTheDocument();
    expect(chatId()).toHaveFocus();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('kein-token');
  });

  it('a save the server could not finish says so and reads the channels again', async () => {
    vi.mocked(saveTelegramChannel).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    const { onReload, onClose } = open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onReload).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('while it searches the buttons are locked and the status says so', async () => {
    let answer!: (value: { ok: true; chats: { id: string; label: string }[] }) => void;
    vi.mocked(findTelegramChats).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    open(stored);
    await findChat();
    expect(screen.getByRole('status')).toHaveTextContent('Wird gesucht …');
    expect(screen.getByRole('button', { name: 'Chat finden' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Speichern' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(saveTelegramChannel).not.toHaveBeenCalled();
    answer({ ok: true, chats: [{ id: '4711', label: 'Anna' }] });
    expect(await screen.findByText('1 Chat gefunden: Anna.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chat finden' })).not.toHaveAttribute('aria-disabled');
  });

  it('in the demo the dialog says that nothing goes to Telegram, and a refusal of the server stands under the token', async () => {
    vi.mocked(findTelegramChats).mockRejectedValue(Object.assign(new ApiFailure(400, 'notify_demo_no_telegram'), { field: 'token' }));
    open(null, true);
    expect(screen.getByText(labels.demoHint)).toBeInTheDocument();
    await userEvent.type(token(), TOKEN);
    await findChat();
    expect(await screen.findAllByText('In der Vorführung schickt die App nichts an Telegram.')).toHaveLength(2);
  });
});
