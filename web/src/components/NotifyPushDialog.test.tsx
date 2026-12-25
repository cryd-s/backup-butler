import type { PushChannelView, PushKind } from '@api';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, savePushChannel, testPushChannel } from '../api.ts';
import { errorText, t } from '../strings.ts';
import { NotifyPushDialog } from './NotifyPushDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()), savePushChannel: vi.fn(), testPushChannel: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const texts = t.settings.notify;
const labels = texts.pushDialog;
const VIEW: PushChannelView = {
  enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false, lastOkAt: null, failingSince: null, lastFailure: null,
  waiting: 0, pinnedCert: null, address: 'https://ntfy.sh', topic: 'mein-thema', tokenSet: true,
};
const onSaved = vi.fn();
const onClose = vi.fn();
const show = (kind: PushKind, view: PushChannelView | null = null) =>
  render(<NotifyPushDialog kind={kind} view={view} demo={false} onSaved={onSaved} onReload={vi.fn()} onClose={onClose} />);
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

beforeEach(() => { vi.resetAllMocks(); });

describe('NotifyPushDialog', () => {
  it('ntfy: ntfy.sh stands there already; saves without a key', async () => {
    vi.mocked(savePushChannel).mockResolvedValue(VIEW);
    show('ntfy');
    await userEvent.type(screen.getByLabelText(labels.topic), 'mein-thema');
    await press(texts.buttons.save);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(savePushChannel).toHaveBeenCalledExactlyOnceWith('ntfy', { address: 'https://ntfy.sh', topic: 'mein-thema' });
    expect(onSaved).toHaveBeenCalledWith(VIEW);
  });

  it('ntfy: a stored key can be taken away', async () => {
    vi.mocked(savePushChannel).mockResolvedValue(VIEW);
    show('ntfy', VIEW);
    await userEvent.click(screen.getByRole('checkbox', { name: labels.withoutToken }));
    await press(texts.buttons.save);
    expect(savePushChannel).toHaveBeenCalledExactlyOnceWith('ntfy', { address: 'https://ntfy.sh', topic: 'mein-thema', token: '' });
  });

  it('Discord asks for the webhook address alone and shows a refusal at the field, with the focus on it', async () => {
    vi.mocked(savePushChannel).mockRejectedValue(Object.assign(new ApiFailure(400, 'notify_push_webhook_invalid'), { field: 'token' }));
    show('discord');
    expect(screen.queryByLabelText(labels.address)).toBeNull();
    const field = screen.getByLabelText(labels.discord.token);
    await userEvent.type(field, 'x');
    await press(texts.buttons.save);
    expect(await screen.findByRole('alert')).toHaveTextContent(errorText('notify_push_webhook_invalid'));
    expect(field).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Gotify: a test says what came of it', async () => {
    vi.mocked(testPushChannel).mockResolvedValueOnce({ ok: false, failure: { code: 'push_token_refused' } }).mockResolvedValueOnce({ ok: true });
    show('gotify', { ...VIEW, topic: '' });
    await press(texts.buttons.test);
    const failure = texts.answers.failures.push_token_refused();
    expect(await screen.findByText(failure)).toBeVisible();
    await press(texts.buttons.test);
    expect(await screen.findByText(texts.answers.pushSent('Gotify'))).toBeVisible();
  });
});
