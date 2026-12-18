import type { EmergencyKeyPutBackResponse } from '@api';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, putBackEmergencyKey } from '../api.ts';
import { KeyPutBackForm } from './KeyPutBackForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  putBackEmergencyKey: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

// Etappe 8 (Design 4.3, 4.4): the form of „Schlüssel vom Ausdruck zurücklegen" in the dialog of the key.

const ACCOUNT_PASSWORD = 'test-passwort-123';
/** As typed from the printout: lower case and blanks; the server makes it clean. */
const TYPED = 'abcd efgh 0123 4567 89ab cdef ghjk mnpq rstv wxyz 0123 4567 89ab';
const ANSWER: EmergencyKeyPutBackResponse = {
  emergencyKey: 'ABCD-EFGH-0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB',
  targets: [],
  putBack: { proven: 2, unreachable: 0 },
};

const keyField = () => screen.getByLabelText('Notfallschlüssel');
const passwordField = () => screen.getByLabelText('Passwort deines Kontos');
const submit = () => screen.getByRole('button', { name: 'Prüfen und zurücklegen' });

async function fill(key: string, password: string): Promise<void> {
  if (key !== '') await userEvent.type(keyField(), key);
  if (password !== '') await userEvent.type(passwordField(), password);
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('KeyPutBackForm', () => {
  it('an empty key sends nothing and says keyMissing', async () => {
    render(<KeyPutBackForm onKey={vi.fn()} />);
    expect(screen.getByText(/^Tipp den Notfallschlüssel von deinem Ausdruck ab\./)).toBeInTheDocument();
    expect(keyField()).toHaveAccessibleDescription('Bindestriche und Leerzeichen sind egal.');
    await fill('', ACCOUNT_PASSWORD);
    await userEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent('Tipp deinen Notfallschlüssel ein.');
    expect(keyField()).toHaveFocus();
    expect(keyField()).toHaveAttribute('aria-invalid', 'true');
    // Blanks only are no key either; the password stays for the next try, as nothing was sent.
    await userEvent.type(keyField(), '   ');
    await userEvent.click(submit());
    expect(screen.getByRole('alert')).toHaveTextContent('Tipp deinen Notfallschlüssel ein.');
    expect(passwordField()).toHaveValue(ACCOUNT_PASSWORD);
    expect(putBackEmergencyKey).not.toHaveBeenCalled();
  });

  it('key and password leave the state on sending; busy while it works', async () => {
    let settle!: (answer: EmergencyKeyPutBackResponse) => void;
    vi.mocked(putBackEmergencyKey).mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    const onKey = vi.fn();
    render(<KeyPutBackForm onKey={onKey} />);
    // The key field is no password field: a browser must not offer to keep the key as a password.
    expect(keyField()).toHaveAttribute('type', 'text');
    expect(keyField()).toHaveAttribute('autocomplete', 'off');
    await fill(TYPED, ACCOUNT_PASSWORD);
    await userEvent.click(submit());
    // Sent as typed (the server makes it clean), and both fields are empty at once.
    expect(putBackEmergencyKey).toHaveBeenCalledWith(ACCOUNT_PASSWORD, TYPED);
    expect(keyField()).toHaveValue('');
    expect(passwordField()).toHaveValue('');
    expect(screen.getByRole('status')).toHaveTextContent('Die App prüft den Schlüssel an deinen Zielen …');
    expect(submit()).toBeDisabled();
    // A second click while it works sends nothing.
    await userEvent.click(submit());
    expect(putBackEmergencyKey).toHaveBeenCalledTimes(1);
    settle(ANSWER);
    await vi.waitFor(() => expect(onKey).toHaveBeenCalled());
    expect(screen.queryByText('Die App prüft den Schlüssel an deinen Zielen …')).not.toBeInTheDocument();
    // Nothing of the key or the password is left in the form.
    expect(document.body.innerHTML).not.toContain(TYPED);
    expect(document.body.innerHTML).not.toContain(ACCOUNT_PASSWORD);
  });

  it('success hands the answer to onKey', async () => {
    vi.mocked(putBackEmergencyKey).mockResolvedValue(ANSWER);
    const onKey = vi.fn();
    render(<KeyPutBackForm onKey={onKey} />);
    await fill(TYPED, ACCOUNT_PASSWORD);
    await userEvent.click(submit());
    await vi.waitFor(() => expect(onKey).toHaveBeenCalledTimes(1));
    expect(onKey).toHaveBeenCalledWith(ANSWER);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('emergency_key_wrong, emergency_key_unproven, emergency_key_present and invalid_input at emergencyKey show their sentences; bad_credentials the sentence of a wrong password', async () => {
    const malformed = new ApiFailure(400, 'invalid_input');
    malformed.field = 'emergencyKey';
    const cases: [ApiFailure, string, 'key' | 'password'][] = [
      [new ApiFailure(409, 'emergency_key_wrong'), 'Dieser Schlüssel öffnet deine Backups nicht. Prüf, ob du dich vertippt hast. Es wurde nichts gespeichert.', 'key'],
      [
        new ApiFailure(409, 'emergency_key_unproven'),
        'Gerade ist keines deiner Ziele erreichbar, an dem die App den Schlüssel prüfen kann. Es wurde nichts gespeichert. Versuch es, sobald ein Ziel wieder erreichbar ist.',
        'key',
      ],
      [new ApiFailure(409, 'emergency_key_present'), 'Der Notfallschlüssel ist schon auf dem Server. Lade die Seite neu.', 'key'],
      [malformed, 'So sieht ein Notfallschlüssel nicht aus. Prüf, ob du ihn ganz und ohne Tippfehler eingetippt hast.', 'key'],
      [new ApiFailure(401, 'bad_credentials'), 'Das Passwort stimmt nicht.', 'password'],
    ];
    const onKey = vi.fn();
    render(<KeyPutBackForm onKey={onKey} />);
    for (const [failure, sentence, about] of cases) {
      vi.mocked(putBackEmergencyKey).mockRejectedValueOnce(failure);
      await fill(TYPED, ACCOUNT_PASSWORD);
      await userEvent.click(submit());
      expect(await screen.findByRole('alert')).toHaveTextContent(sentence);
      // The field the sentence is about takes the next try and is described by it.
      const field = about === 'key' ? keyField() : passwordField();
      await vi.waitFor(() => expect(field).toHaveFocus());
      expect(field.getAttribute('aria-describedby')).toContain(screen.getByRole('alert').id);
      expect(keyField()).toHaveValue('');
      expect(passwordField()).toHaveValue('');
    }
    // Any other refusal: the sentence of its code (here the throttle with its wait).
    const throttled = new ApiFailure(429, 'too_many_attempts');
    throttled.retryAfterSeconds = 30;
    vi.mocked(putBackEmergencyKey).mockRejectedValueOnce(throttled);
    await fill(TYPED, ACCOUNT_PASSWORD);
    await userEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(/30/);
    // A session that ended loads the state again.
    vi.mocked(putBackEmergencyKey).mockRejectedValueOnce(new ApiFailure(401, 'not_logged_in'));
    await fill(TYPED, ACCOUNT_PASSWORD);
    await userEvent.click(submit());
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(onKey).not.toHaveBeenCalled();
  });
});
