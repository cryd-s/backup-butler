import type { PingView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getPing, removePing, savePing, setPingEnabled, testPing } from '../api.ts';
import { errorText, t } from '../strings.ts';
import { PingPart } from './PingPart.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getPing: vi.fn(), savePing: vi.fn(), setPingEnabled: vi.fn(), removePing: vi.fn(), testPing: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const texts = t.settings.ping;
const NONE: PingView = { set: false, enabled: false, host: null, lastOkAt: null, failingSince: null, lastFailure: null };
const SET: PingView = { ...NONE, set: true, enabled: true, host: 'hc-ping.com' };
const ADDRESS = 'https://hc-ping.com/abc';

function show(view: PingView) {
  vi.mocked(getPing).mockResolvedValue(view);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PingPart /></QueryClientProvider>);
}
const button = (name: string) => screen.findByRole('button', { name });

beforeEach(() => { vi.resetAllMocks(); });

describe('PingPart', () => {
  it('sets up: test with the typed address, then save', async () => {
    show(NONE);
    vi.mocked(testPing).mockResolvedValue({ ok: false, code: 'ping_not_found' });
    vi.mocked(savePing).mockResolvedValue(SET);
    await userEvent.click(await button(texts.setUp));
    await userEvent.type(screen.getByLabelText(texts.address), ADDRESS);
    await userEvent.click(await button(texts.test));
    expect(await screen.findByText(texts.failures.ping_not_found)).toBeVisible();
    expect(testPing).toHaveBeenCalledExactlyOnceWith(ADDRESS);
    await userEvent.click(await button(texts.save));
    expect(await screen.findByText(texts.line('hc-ping.com'))).toBeVisible();
    expect(savePing).toHaveBeenCalledExactlyOnceWith(ADDRESS);
    expect(screen.queryByLabelText(texts.address)).toBeNull();
  });

  it('shows a refused address at its field', async () => {
    show(NONE);
    vi.mocked(savePing).mockRejectedValue(new ApiFailure(400, 'ping_address_invalid'));
    await userEvent.click(await button(texts.setUp));
    await userEvent.type(screen.getByLabelText(texts.address), 'x');
    await userEvent.click(await button(texts.save));
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('ping_address_invalid'));
    expect(screen.getByLabelText(texts.address)).toBeInvalid();
  });

  it('switches off, tests the stored address, and removes after asking', async () => {
    show(SET);
    vi.mocked(setPingEnabled).mockResolvedValue({ ...SET, enabled: false });
    vi.mocked(testPing).mockResolvedValue({ ok: true });
    vi.mocked(removePing).mockResolvedValue();
    await userEvent.click(await screen.findByRole('switch', { name: texts.switchLabel }));
    await waitFor(() => expect(screen.getByRole('switch', { name: texts.switchLabel })).not.toBeChecked());
    await userEvent.click(await button(texts.test));
    expect(await screen.findByText(texts.sent)).toBeVisible();
    expect(testPing).toHaveBeenCalledExactlyOnceWith(undefined);
    await userEvent.click(await button(texts.removeAskButton));
    expect(removePing).not.toHaveBeenCalled();
    vi.mocked(getPing).mockResolvedValue(NONE);
    await userEvent.click(await button(texts.remove));
    expect(await button(texts.setUp)).toBeVisible();
  });

  it('says since when nothing arrives and why', async () => {
    show({ ...SET, failingSince: '2026-12-20T03:00:00.000Z', lastFailure: 'ping_timeout' });
    expect(await screen.findByText(new RegExp(texts.failures.ping_timeout))).toBeVisible();
  });
});
