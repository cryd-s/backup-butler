import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, revealEmergencyKey } from '../api.ts';
import { KeyRevealForm } from './KeyRevealForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  revealEmergencyKey: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const ACCOUNT_PASSWORD = 'test-passwort-123';
const MISSING =
  'Der Notfallschlüssel fehlt auf dem Server. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck zurück.';
const DAMAGED =
  'Die Datei mit dem Notfallschlüssel auf dem Server ist beschädigt. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck neu an; die beschädigte Datei bleibt daneben liegen.';
const PUT_BACK = 'Schlüssel vom Ausdruck zurücklegen';

async function send(): Promise<void> {
  await userEvent.type(screen.getByLabelText('Passwort deines Kontos'), ACCOUNT_PASSWORD);
  await userEvent.click(screen.getByRole('button', { name: 'Anzeigen' }));
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('KeyRevealForm (Etappe 8, Design 4.3)', () => {
  it('emergency_key_missing shows the new sentence; the put-back button only with onMissing, and it calls it', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(409, 'emergency_key_missing'));
    const onKey = vi.fn();
    // As in the first setup: no onMissing, so the sentence alone.
    const first = render(<KeyRevealForm onKey={onKey} />);
    await send();
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING);
    expect(screen.queryByRole('button', { name: PUT_BACK })).not.toBeInTheDocument();
    first.unmount();

    // As in the dialog of the settings: the button under the sentence, which only calls onMissing.
    const onMissing = vi.fn();
    render(<KeyRevealForm onKey={onKey} onMissing={onMissing} />);
    expect(screen.queryByRole('button', { name: PUT_BACK })).not.toBeInTheDocument();
    await send();
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING);
    const button = screen.getByRole('button', { name: PUT_BACK });
    expect(button).toHaveAttribute('type', 'button');
    expect(revealEmergencyKey).toHaveBeenCalledTimes(2);
    await userEvent.click(button);
    expect(onMissing).toHaveBeenCalledTimes(1);
    // The button sends nothing itself, and no key came.
    expect(revealEmergencyKey).toHaveBeenCalledTimes(2);
    expect(onKey).not.toHaveBeenCalled();
  });

  it('emergency_key_damaged shows its own sentence, with the put-back button under it when onMissing is given', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(409, 'emergency_key_damaged'));
    const onKey = vi.fn();
    const first = render(<KeyRevealForm onKey={onKey} />);
    await send();
    expect(await screen.findByRole('alert')).toHaveTextContent(DAMAGED);
    expect(screen.queryByRole('button', { name: PUT_BACK })).not.toBeInTheDocument();
    first.unmount();

    const onMissing = vi.fn();
    render(<KeyRevealForm onKey={onKey} onMissing={onMissing} />);
    await send();
    expect(await screen.findByRole('alert')).toHaveTextContent(DAMAGED);
    await userEvent.click(screen.getByRole('button', { name: PUT_BACK }));
    expect(onMissing).toHaveBeenCalledTimes(1);
    expect(onKey).not.toHaveBeenCalled();
  });

  it('offers no put-back after another refusal, nor after the key came', async () => {
    const onMissing = vi.fn();
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(401, 'bad_credentials'));
    const onKey = vi.fn();
    render(<KeyRevealForm onKey={onKey} onMissing={onMissing} />);
    await send();
    expect(await screen.findByRole('alert')).toHaveTextContent('Das Passwort stimmt nicht.');
    expect(screen.queryByRole('button', { name: PUT_BACK })).not.toBeInTheDocument();

    // A missing key, then a second try that fails otherwise: the button goes with the sentence it stood under.
    vi.mocked(revealEmergencyKey).mockRejectedValueOnce(new ApiFailure(409, 'emergency_key_missing'));
    await send();
    expect(await screen.findByRole('button', { name: PUT_BACK })).toBeInTheDocument();
    vi.mocked(revealEmergencyKey).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await send();
    expect(await screen.findByText('Der Server antwortet nicht. Läuft der Container?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: PUT_BACK })).not.toBeInTheDocument();

    vi.mocked(revealEmergencyKey).mockResolvedValueOnce({ emergencyKey: 'ABCD-EFGH' });
    await send();
    expect(onKey).toHaveBeenCalledWith({ emergencyKey: 'ABCD-EFGH' });
    expect(onMissing).not.toHaveBeenCalled();
  });
});
