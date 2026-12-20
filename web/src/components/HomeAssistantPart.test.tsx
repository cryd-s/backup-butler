import type { HaKeyView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render as renderDom, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, createHaKey, deleteHaKey, getHaKey } from '../api.ts';
import { connectionCode, HA_CONFIG_FLOW_URL, HA_MARKETPLACE_URL, HA_REPOSITORY_URL, HA_ZIP_PATH, installCommand } from '../ha-integration.ts';
import { errorText, t } from '../strings.ts';
import { HomeAssistantPart } from './HomeAssistantPart.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getHaKey: vi.fn(),
  createHaKey: vi.fn(),
  deleteHaKey: vi.fn(),
}));
vi.mock('../session.tsx', () => ({
  useSession: () => ({
    state: { setupDone: true, loggedIn: true, demo: false, username: 'chef', version: '0.1.0' },
    refresh: vi.fn(),
  }),
}));

const texts = t.settings.ha;
const KEY = 'AbC_-0123456789AbC_-0123456789AbC_-0123456';
const ORIGIN = window.location.origin;

/** A point in time in local time, so no time zone matters. */
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).toISOString();

const none: HaKeyView = { exists: false, createdAt: null, lastUsedAt: null, integrationVersion: '1.0.0' };
const used: HaKeyView = { exists: true, createdAt: at(10, 9, 30), lastUsedAt: at(18, 14, 5), integrationVersion: '1.0.0' };
const unused: HaKeyView = { ...used, lastUsedAt: null };

let client: QueryClient;
function render(ui: ReactElement) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderDom(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** The block of a way to install, found by its title. */
const wayOf = async (title: string) => {
  const heading = await screen.findByRole('heading', { level: 4, name: title });
  return heading.parentElement as HTMLElement;
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getHaKey).mockResolvedValue(none);
});

afterEach(() => {
  client.clear();
  vi.restoreAllMocks();
});

describe('HomeAssistantPart', () => {
  it('shows the intro and the three steps in order', async () => {
    render(<HomeAssistantPart />);
    expect(await screen.findByText(texts.intro)).toBeInTheDocument();
    const steps = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
    expect(steps).toEqual([texts.connect.title, texts.install.title, texts.card.title]);
    expect(screen.getByText(texts.card.text)).toBeInTheDocument();
  });

  it('offers the three ways to install, with the right addresses and attributes', async () => {
    render(<HomeAssistantPart />);
    const marketplace = within(await wayOf(texts.install.marketplace.title));
    const marketLink = marketplace.getByRole('link', { name: new RegExp(texts.install.marketplace.button) });
    expect(marketLink).toHaveAttribute('href', HA_MARKETPLACE_URL);
    expect(marketLink).toHaveAttribute('target', '_blank');
    expect(marketLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(marketplace.getByText(texts.install.marketplace.text)).toBeInTheDocument();
    expect(marketplace.getByText(texts.install.marketplace.missing)).toBeInTheDocument();
    expect(marketplace.getByLabelText(texts.install.marketplace.addressLabel)).toHaveValue(HA_REPOSITORY_URL);

    const command = within(await wayOf(texts.install.command.title));
    expect(command.getByText(texts.install.command.text)).toBeInTheDocument();
    expect(command.getByLabelText(texts.install.command.label)).toHaveValue(installCommand(ORIGIN));

    const manual = within(await wayOf(texts.install.manual.title));
    const zip = manual.getByRole('link', { name: texts.install.manual.button });
    expect(zip).toHaveAttribute('href', HA_ZIP_PATH);
    expect(zip).toHaveAttribute('download');
    expect(screen.getByText(texts.install.version('1.0.0'))).toBeInTheDocument();
    // The two older ways share one paragraph and the link to the setup.
    expect(screen.getByText(texts.install.older.text)).toBeInTheDocument();
    const setUp = screen.getByRole('link', { name: new RegExp(texts.install.older.setUp) });
    expect(setUp).toHaveAttribute('href', HA_CONFIG_FLOW_URL);
    expect(setUp).toHaveAttribute('target', '_blank');
    expect(setUp).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('hides the command and the ZIP, and the version line, when the app holds no integration', async () => {
    vi.mocked(getHaKey).mockResolvedValue({ ...none, integrationVersion: null });
    render(<HomeAssistantPart />);
    await screen.findByRole('heading', { level: 4, name: texts.install.marketplace.title });
    await screen.findByRole('button', { name: texts.connect.create });
    expect(screen.queryByRole('heading', { level: 4, name: texts.install.command.title })).toBeNull();
    expect(screen.queryByRole('heading', { level: 4, name: texts.install.manual.title })).toBeNull();
    expect(screen.queryByText(/Diese App liefert Version/)).toBeNull();
    expect(screen.queryByText(texts.install.older.text)).toBeNull();
    expect(screen.queryByRole('link', { name: new RegExp(texts.install.older.setUp) })).toBeNull();
  });

  it('copies the command and says „Kopiert" for a moment', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    render(<HomeAssistantPart />);
    const command = within(await wayOf(texts.install.command.title));
    await user.click(command.getByRole('button', { name: texts.copy }));
    expect(writeText).toHaveBeenCalledWith(installCommand(ORIGIN));
    expect(await command.findByRole('button', { name: texts.copied })).toBeInTheDocument();
  });

  describe('without HTTPS, where the browser has no clipboard', () => {
    // The app is usually opened as http://<server>:8484; a browser offers `navigator.clipboard` only over HTTPS.
    const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const commandBefore = Object.getOwnPropertyDescriptor(document, 'execCommand');
    afterEach(() => {
      if (clipboardBefore === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
      else Object.defineProperty(navigator, 'clipboard', clipboardBefore);
      if (commandBefore === undefined) delete (document as { execCommand?: unknown }).execCommand;
      else Object.defineProperty(document, 'execCommand', commandBefore);
    });
    const noClipboard = () => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const withCommand = (value: unknown) => Object.defineProperty(document, 'execCommand', { value, configurable: true });

    it('copies the marked command with the copy command of the browser and says „Kopiert"', async () => {
      const user = userEvent.setup();
      noClipboard();
      /** What was marked at the moment the browser was told to copy. */
      const marked: string[] = [];
      const command = vi.fn((_name: string) => {
        const active = document.activeElement as HTMLTextAreaElement;
        marked.push(active.value.slice(active.selectionStart, active.selectionEnd));
        return true;
      });
      withCommand(command);
      render(<HomeAssistantPart />);
      const way = within(await wayOf(texts.install.command.title));
      await user.click(way.getByRole('button', { name: texts.copy }));
      expect(await way.findByRole('button', { name: texts.copied })).toBeInTheDocument();
      expect(command).toHaveBeenCalledExactlyOnceWith('copy');
      expect(marked).toEqual([installCommand(ORIGIN)]);
    });

    it('keeps the text selected and says nothing else when the copy command copies nothing either', async () => {
      const user = userEvent.setup();
      noClipboard();
      withCommand(vi.fn().mockReturnValue(false));
      render(<HomeAssistantPart />);
      const way = within(await wayOf(texts.install.command.title));
      const field = way.getByLabelText(texts.install.command.label) as HTMLTextAreaElement;
      await user.click(way.getByRole('button', { name: texts.copy }));
      await waitFor(() => expect(field).toHaveFocus());
      expect(field.selectionStart).toBe(0);
      expect(field.selectionEnd).toBe(field.value.length);
      expect(way.getByRole('button', { name: texts.copy })).toBeInTheDocument();
      expect(way.queryByRole('button', { name: texts.copied })).toBeNull();
    });
  });

  it('keeps the text selected and says nothing else when the clipboard refuses', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('refused'));
    render(<HomeAssistantPart />);
    const command = within(await wayOf(texts.install.command.title));
    const field = command.getByLabelText(texts.install.command.label) as HTMLTextAreaElement;
    await user.click(command.getByRole('button', { name: texts.copy }));
    await waitFor(() => expect(field).toHaveFocus());
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(field.value.length);
    expect(command.getByRole('button', { name: texts.copy })).toBeInTheDocument();
    expect(command.queryByRole('button', { name: texts.copied })).toBeNull();
  });

  it('without a key offers „Verbindungscode erzeugen" and shows no date', async () => {
    render(<HomeAssistantPart />);
    expect(await screen.findByRole('button', { name: texts.connect.create })).toBeInTheDocument();
    expect(screen.queryByText(texts.connect.neverUsed)).toBeNull();
    expect(screen.queryByRole('button', { name: texts.connect.renew })).toBeNull();
  });

  it('right after creating shows the code built from address and key, with the address named under it', async () => {
    const user = userEvent.setup();
    vi.mocked(createHaKey).mockResolvedValue({ key: KEY, view: unused });
    render(<HomeAssistantPart />);
    await user.click(await screen.findByRole('button', { name: texts.connect.create }));
    expect(await screen.findByLabelText(texts.connect.codeLabel)).toHaveValue(connectionCode(ORIGIN, KEY));
    expect(screen.getByText(texts.connect.otherAddress(ORIGIN))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.connect.create })).toBeNull();
  });

  it('never shows the key after a reload: the view of an existing key has no code', async () => {
    vi.mocked(getHaKey).mockResolvedValue(used);
    render(<HomeAssistantPart />);
    await screen.findByText(/^Verbindungscode erzeugt am/);
    expect(screen.queryByLabelText(texts.connect.codeLabel)).toBeNull();
  });

  it('with a key shows when it was made and when Home Assistant last asked', async () => {
    vi.mocked(getHaKey).mockResolvedValue(used);
    render(<HomeAssistantPart />);
    expect(await screen.findByText('Verbindungscode erzeugt am 10.12.2026.')).toBeInTheDocument();
    expect(screen.getByText('Home Assistant hat zuletzt am 18.12.2026 um 14:05 abgefragt.')).toBeInTheDocument();
  });

  it('with a key never used says so', async () => {
    vi.mocked(getHaKey).mockResolvedValue(unused);
    render(<HomeAssistantPart />);
    expect(await screen.findByText(texts.connect.neverUsed)).toBeInTheDocument();
    expect(screen.queryByText(/zuletzt am/)).toBeNull();
  });

  it('asks before a new code is made, and shows it only when confirmed', async () => {
    const user = userEvent.setup();
    vi.mocked(getHaKey).mockResolvedValue(used);
    vi.mocked(createHaKey).mockResolvedValue({ key: KEY, view: unused });
    render(<HomeAssistantPart />);
    await user.click(await screen.findByRole('button', { name: texts.connect.renew }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(texts.connect.renewAsk)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: texts.connect.cancel }));
    expect(createHaKey).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(screen.getByRole('button', { name: texts.connect.renew }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: texts.connect.renew }));
    expect(await screen.findByLabelText(texts.connect.codeLabel)).toHaveValue(connectionCode(ORIGIN, KEY));
    expect(createHaKey).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks before the connection is cut, and then offers a new code again', async () => {
    const user = userEvent.setup();
    vi.mocked(getHaKey).mockResolvedValue(used);
    vi.mocked(deleteHaKey).mockResolvedValue(none);
    render(<HomeAssistantPart />);
    await user.click(await screen.findByRole('button', { name: texts.connect.disconnect }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(texts.connect.disconnectAsk)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: texts.connect.cancel }));
    expect(deleteHaKey).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: texts.connect.disconnect }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: texts.connect.disconnect }));
    expect(await screen.findByRole('button', { name: texts.connect.create })).toBeInTheDocument();
    expect(deleteHaKey).toHaveBeenCalledTimes(1);
  });

  it('a failed creation shows the usual line for the code, never the words of the server', async () => {
    const user = userEvent.setup();
    vi.mocked(createHaKey).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    render(<HomeAssistantPart />);
    await user.click(await screen.findByRole('button', { name: texts.connect.create }));
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('internal_error'));
    expect(screen.getByRole('button', { name: texts.connect.create })).toBeInTheDocument();
  });

  it('a failed deletion keeps the key and shows the usual line in the dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(getHaKey).mockResolvedValue(used);
    vi.mocked(deleteHaKey).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<HomeAssistantPart />);
    await user.click(await screen.findByRole('button', { name: texts.connect.disconnect }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: texts.connect.disconnect }));
    expect(await within(await screen.findByRole('dialog')).findByRole('alert')).toHaveTextContent(errorText('network'));
  });

  it('a view that cannot be loaded shows the usual line with a retry', async () => {
    const user = userEvent.setup();
    vi.mocked(getHaKey).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    render(<HomeAssistantPart />);
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('network'));
    await user.click(screen.getByRole('button', { name: t.common.retry }));
    expect(await screen.findByRole('button', { name: texts.connect.create })).toBeInTheDocument();
  });
});
