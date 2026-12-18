import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, login } from '../api.ts';
import { Login } from './Login.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  login: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

async function fill(label: string, text: string) {
  await userEvent.type(screen.getByLabelText(label), text);
}

async function fillAndSubmit() {
  await fill('Benutzername', 'chef');
  await fill('Passwort', 'langes-passwort-1');
  await userEvent.click(screen.getByRole('button', { name: 'Anmelden' }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(login).mockResolvedValue(undefined);
});

describe('Login', () => {
  it('shows the logo at 40 px and the name, no top bar', () => {
    const { container } = render(<Login />);
    const logo = container.querySelector('img.shell-brand-logo');
    expect(logo).toHaveAttribute('width', '40');
    expect(logo).toHaveAttribute('height', '40');
    expect(container.querySelector('.shell-brand-name')).toHaveTextContent('Backup Butler');
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
  });
  it('focuses the first field', () => {
    render(<Login />);
    expect(screen.getByLabelText('Benutzername')).toHaveFocus();
  });
  it('signs in', async () => {
    render(<Login />);
    await fillAndSubmit();
    expect(login).toHaveBeenCalledWith('chef', 'langes-passwort-1');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('explains a wrong password and clears only the password', async () => {
    vi.mocked(login).mockRejectedValue(new ApiFailure(401, 'bad_credentials'));
    render(<Login />);
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Benutzername oder Passwort stimmt nicht.');
    expect(screen.getByLabelText('Benutzername')).toHaveValue('chef');
    expect(screen.getByLabelText('Passwort')).toHaveValue('');
    expect(refresh).not.toHaveBeenCalled();
  });
  it('tells how long to wait', async () => {
    const failure = new ApiFailure(429, 'too_many_attempts');
    failure.retryAfterSeconds = 30;
    vi.mocked(login).mockRejectedValue(failure);
    render(<Login />);
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Zu viele Fehlversuche. Versuch es in 30 Sekunden wieder.');
  });
  it('disables the button while the request runs', async () => {
    let finish: () => void = () => undefined;
    vi.mocked(login).mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(<Login />);
    await fillAndSubmit();
    expect(screen.getByRole('button', { name: 'Anmelden' })).toBeDisabled();
    finish();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('can be sent with the enter key', async () => {
    render(<Login />);
    await fill('Benutzername', 'chef');
    await fill('Passwort', 'langes-passwort-1{Enter}');
    expect(login).toHaveBeenCalled();
  });
  it('sends nothing while a field is empty and keeps the focus', async () => {
    render(<Login />);
    await userEvent.click(screen.getByRole('button', { name: 'Anmelden' }));
    expect(screen.getByRole('button', { name: 'Anmelden' })).toHaveFocus();
    await fill('Benutzername', 'chef');
    await fill('Passwort', '{Enter}');
    expect(screen.getByLabelText('Passwort')).toHaveFocus();
    await userEvent.clear(screen.getByLabelText('Benutzername'));
    await fill('Benutzername', '   ');
    await fill('Passwort', 'langes-passwort-1{Enter}');
    expect(screen.getByLabelText('Passwort')).toHaveFocus();
    expect(login).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Anmelden' })).toBeEnabled();
  });
  it('keeps an earlier message when an empty form is sent', async () => {
    vi.mocked(login).mockRejectedValue(new ApiFailure(401, 'bad_credentials'));
    render(<Login />);
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Benutzername oder Passwort stimmt nicht.');
    await fill('Passwort', '{Enter}');
    expect(login).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Benutzername oder Passwort stimmt nicht.');
  });
  it('sends the user to the setup when there is no account any more', async () => {
    vi.mocked(login).mockRejectedValue(new ApiFailure(409, 'setup_required'));
    render(<Login />);
    await fillAndSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Es gibt noch kein Konto. Lege zuerst eines an.');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('enables the button again when the state stays the same after signing in', async () => {
    render(<Login />);
    await fillAndSubmit();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Anmelden' })).toBeEnabled());
    expect(screen.getByLabelText('Passwort')).toHaveValue('langes-passwort-1');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
