import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, setupAccount } from '../api.ts';
import { LANG_KEY, chooseLang } from '../lang.ts';
import { Setup } from './Setup.tsx';

const refresh = vi.fn();
/** What the state says about the code; the tests of the code set it. */
const session = vi.hoisted(() => ({ setupCodeNeeded: false }));

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  setupAccount: vi.fn(),
}));
vi.mock('../lang.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lang.ts')>()),
  chooseLang: vi.fn(),
}));
vi.mock('../session.tsx', () => ({
  useSession: () => ({ refresh, state: { setupCodeNeeded: session.setupCodeNeeded } }),
}));

const CODE = 'Code aus dem Log des Containers';

async function fill(label: string, text: string) {
  await userEvent.type(screen.getByLabelText(label), text);
}

async function fillAll(name: string, password: string, repeat: string) {
  if (name !== '') await fill('Benutzername', name);
  await fill('Passwort', password);
  await fill('Passwort wiederholen', repeat);
}

const submit = () => userEvent.click(screen.getByRole('button', { name: 'Konto anlegen' }));

afterEach(() => {
  delete document.documentElement.dataset.ubLang;
  localStorage.clear();
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(setupAccount).mockResolvedValue(undefined);
  session.setupCodeNeeded = false;
});

describe('Setup: the language (Etappe 14)', () => {
  it('shows no language buttons unless the server leaves the choice open', () => {
    render(<Setup />);
    expect(screen.queryByRole('group', { name: 'Sprache' })).not.toBeInTheDocument();
  });

  it('shows the two names under auto, the current one pressed', () => {
    document.documentElement.dataset.ubLang = 'auto';
    localStorage.setItem(LANG_KEY, 'en');
    render(<Setup />);
    const group = screen.getByRole('group', { name: 'Sprache' });
    expect(screen.getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Deutsch' })).toHaveAttribute('aria-pressed', 'false');
    expect(group).toContainElement(screen.getByRole('button', { name: 'Deutsch' }));
  });

  it('hands a click to chooseLang, which remembers it and loads the page again', async () => {
    document.documentElement.dataset.ubLang = 'auto';
    localStorage.setItem(LANG_KEY, 'de');
    render(<Setup />);
    await userEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(chooseLang).toHaveBeenCalledWith('en');
  });
});

describe('Setup', () => {
  it('focuses the first field', () => {
    render(<Setup />);
    expect(screen.getByLabelText('Benutzername')).toHaveFocus();
  });
  it('refuses a short password without calling the server', async () => {
    render(<Setup />);
    await fillAll('chef', '123456789', '123456789');
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Das Passwort braucht mindestens 10 Zeichen.');
    expect(setupAccount).not.toHaveBeenCalled();
  });
  it('refuses passwords that differ', async () => {
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-2');
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Die Passwörter stimmen nicht überein.');
    expect(setupAccount).not.toHaveBeenCalled();
  });
  it('refuses an empty user name', async () => {
    render(<Setup />);
    await fillAll('', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Bitte gib einen Benutzernamen ein.');
    expect(setupAccount).not.toHaveBeenCalled();
  });
  it('refuses a user name of spaces only', async () => {
    render(<Setup />);
    await fillAll('   ', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Bitte gib einen Benutzernamen ein.');
  });
  it('shows exactly one error and replaces it on the next submit', async () => {
    render(<Setup />);
    await fillAll('chef', '123456789', 'x');
    await submit();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Das Passwort braucht mindestens 10 Zeichen.');
    await fill('Passwort', '0');
    await submit();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Die Passwörter stimmen nicht überein.');
  });
  it('creates the account and refreshes the session', async () => {
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(setupAccount).toHaveBeenCalledWith('chef', 'langes-passwort-1');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('sends the user name as typed', async () => {
    render(<Setup />);
    await fillAll(' chef ', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(setupAccount).toHaveBeenCalledWith(' chef ', 'langes-passwort-1');
  });
  it('can be sent with the enter key', async () => {
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1{Enter}');
    expect(setupAccount).toHaveBeenCalled();
  });
  it('disables the button while the request runs', async () => {
    let finish: () => void = () => undefined;
    vi.mocked(setupAccount).mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(screen.getByRole('button', { name: 'Konto anlegen' })).toBeDisabled();
    finish();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('sends the user to login when the account already exists', async () => {
    vi.mocked(setupAccount).mockRejectedValue(new ApiFailure(409, 'setup_already_done'));
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Das Konto gibt es schon. Melde dich an.');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('enables the button again when the state stays the same after creating the account', async () => {
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Konto anlegen' })).toBeEnabled());
    expect(screen.getByLabelText('Passwort')).toHaveValue('langes-passwort-1');
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('clears the passwords after a failure and keeps the user name', async () => {
    vi.mocked(setupAccount).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<Setup />);
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht.');
    expect(screen.getByLabelText('Benutzername')).toHaveValue('chef');
    expect(screen.getByLabelText('Passwort')).toHaveValue('');
    expect(screen.getByLabelText('Passwort wiederholen')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Konto anlegen' })).toBeEnabled();
  });
  it('has no field for a code when the server asks for none', async () => {
    render(<Setup />);
    expect(screen.queryByLabelText(CODE)).toBeNull();
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(vi.mocked(setupAccount).mock.calls).toEqual([['chef', 'langes-passwort-1']]);
  });
});

describe('Setup with the code from the log', () => {
  beforeEach(() => {
    session.setupCodeNeeded = true;
  });

  it('asks for the code first, with the hint where it stands', () => {
    const { container } = render(<Setup />);
    const code = screen.getByLabelText(CODE);
    expect(container.querySelector('input')).toBe(code);
    expect(code).toHaveFocus();
    expect(code).toHaveAttribute('type', 'text');
    expect(code).toHaveAttribute('autocomplete', 'off');
    expect(code).toHaveAccessibleDescription(
      'Den Code schreibt die App bei jedem Start neu in ihr Log; es gilt die unterste Zeile. In Unraid: Docker, auf das Symbol des Containers klicken, \u201eLog\u201c.',
    );
  });
  it('refuses an empty code without calling the server', async () => {
    render(<Setup />);
    await fill(CODE, '   ');
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Bitte gib den Code aus dem Log des Containers ein.');
    expect(setupAccount).not.toHaveBeenCalled();
  });
  it('sends the code with the account', async () => {
    render(<Setup />);
    await fill(CODE, 'ABCD-EFGH');
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(vi.mocked(setupAccount).mock.calls).toEqual([['chef', 'langes-passwort-1', 'ABCD-EFGH']]);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
  it('clears only the code when it is wrong', async () => {
    vi.mocked(setupAccount).mockRejectedValue(new ApiFailure(403, 'setup_code_wrong'));
    render(<Setup />);
    await fill(CODE, 'ABCD-EFGX');
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Der Code stimmt nicht. Er steht im Log des Containers und ist nach jedem Start ein anderer.',
    );
    expect(screen.getByLabelText(CODE)).toHaveValue('');
    expect(screen.getByLabelText('Benutzername')).toHaveValue('chef');
    expect(screen.getByLabelText('Passwort')).toHaveValue('langes-passwort-1');
    expect(screen.getByLabelText('Passwort wiederholen')).toHaveValue('langes-passwort-1');
    expect(refresh).not.toHaveBeenCalled();
  });
  it('names the wait after too many wrong codes and keeps everything as typed', async () => {
    const failure = new ApiFailure(429, 'too_many_attempts');
    failure.retryAfterSeconds = 30;
    vi.mocked(setupAccount).mockRejectedValue(failure);
    render(<Setup />);
    await fill(CODE, 'ABCD-EFGH');
    await fillAll('chef', 'langes-passwort-1', 'langes-passwort-1');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Zu viele Fehlversuche. Versuch es in 30 Sekunden wieder.');
    // The server checked nothing: everything stays as typed.
    expect(screen.getByLabelText(CODE)).toHaveValue('ABCD-EFGH');
    expect(screen.getByLabelText('Benutzername')).toHaveValue('chef');
    expect(screen.getByLabelText('Passwort')).toHaveValue('langes-passwort-1');
    expect(screen.getByLabelText('Passwort wiederholen')).toHaveValue('langes-passwort-1');
    expect(refresh).not.toHaveBeenCalled();
  });
});
