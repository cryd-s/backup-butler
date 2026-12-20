import type { BrowseResponse, StateResponse, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiFailure,
  addTarget,
  browse,
  confirmEmergencyKey,
  getState,
  getTargets,
  revealEmergencyKey,
  setBackupPassword,
} from '../api.ts';
import { Gate, SessionProvider, useSession } from '../session.tsx';
import { SetupBackup } from './SetupBackup.tsx';
import { targetExtras } from '../test/overview-fixture.ts';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getState: vi.fn(),
  setBackupPassword: vi.fn(),
  confirmEmergencyKey: vi.fn(),
  revealEmergencyKey: vi.fn(),
  addTarget: vi.fn(),
  browse: vi.fn(),
  getTargets: vi.fn(),
}));

const KEY = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB-CDEF-GHJ0';
const ANY_KEY = /^([0-9A-Z]{4}-){12}[0-9A-Z]{4}$/;
const REFUSED =
  'Das Backup-Passwort darf nicht mit einem Leerzeichen beginnen oder enden und keine Sonderzeichen enthalten, die sich nicht tippen lassen.';
const SHOW_AGAIN = 'Gib das Passwort deines Kontos ein, um den Schlüssel anzuzeigen.';

/** What the server says about the session; a call that changes it changes this, as the server would. */
let server: StateResponse;

function mockState(partial: Partial<StateResponse>) {
  server = {
    demo: false,
    username: 'chef',
    version: '0.1.0',
    setupDone: true,
    setupCodeNeeded: false,
    loggedIn: true,
    backupPasswordSet: false,
    emergencyKeyConfirmed: false,
    firstTargetAdded: false,
    connectAllowed: false,
    connectHint: false, assistantOpen: false,
    ...partial,
  };
  vi.mocked(getState).mockImplementation(async () => server);
}

/** A button that loads the session again, to see what the page does with a state it did not cause. */
function ReloadSession() {
  const { refresh } = useSession();
  return (
    <button type="button" onClick={() => void refresh()}>
      Neu laden
    </button>
  );
}

/** The page as the app shows it: below Gate, in a SessionProvider whose getState is the stand-in, with a query client for the steps of the assistant. */
function renderPage(beside: ReactNode = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <SessionProvider>
      <Gate
        setup={<p>SETUP</p>}
        login={<p>LOGIN</p>}
        setupBackup={
          <QueryClientProvider client={client}>
            <SetupBackup />
            {beside}
          </QueryClientProvider>
        }
      >
        <p>APP</p>
      </Gate>
    </SessionProvider>,
  );
}

async function fillPasswords(password: string, repeat: string) {
  await userEvent.type(await screen.findByLabelText('Backup-Passwort'), password);
  await userEvent.type(screen.getByLabelText('Backup-Passwort wiederholen'), repeat);
}

const next = () => userEvent.click(screen.getByRole('button', { name: 'Weiter' }));

/** From step 1 to step 2 with the key shown. */
async function toKeyStep(beside: ReactNode = null) {
  renderPage(beside);
  await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
  await next();
  await screen.findByRole('heading', { name: 'Notfallschlüssel sichern' });
}

const dataRoot: BrowseResponse = { root: 'data', path: '/mnt', parent: null, entries: [{ name: 'ziel', path: '/mnt/ziel' }] };
const ziel: BrowseResponse = { root: 'data', path: '/mnt/ziel', parent: '/mnt', entries: [] };
const target: TargetView = {
  id: 't1',
  name: 'Lokale Platte',
  lastPrunedAt: null,
  kind: 'local',
  usedBytes: null,
  freeBytes: null,
  totalBytes: null,
  reachable: true,
  inUse: false,
  ...targetExtras('/mnt/ziel'),
};

beforeEach(() => {
  vi.resetAllMocks();
  mockState({});
  vi.mocked(setBackupPassword).mockImplementation(async () => {
    server = { ...server, backupPasswordSet: true };
    return { emergencyKey: KEY };
  });
  vi.mocked(confirmEmergencyKey).mockImplementation(async () => {
    server = { ...server, emergencyKeyConfirmed: true };
  });
  vi.mocked(addTarget).mockImplementation(async () => {
    server = { ...server, firstTargetAdded: true };
    return target;
  });
  vi.mocked(browse).mockImplementation(async (_root, path) => (path === undefined ? dataRoot : ziel));
  vi.mocked(getTargets).mockResolvedValue([target]);
});

describe('SetupBackup, step 1', () => {
  it('the step line stands above the heading', async () => {
    renderPage();
    const heading = await screen.findByRole('heading', { level: 1, name: 'Backup-Passwort festlegen' });
    const step = screen.getByText('Schritt 1 von 5');
    // The step line comes first in the page, then the heading; no top bar around them.
    expect(step.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(step.nextElementSibling).toBe(heading);
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(document.querySelector('img.shell-brand-logo')).toHaveAttribute('width', '40');
  });

  it('asks for the backup password', async () => {
    renderPage();
    const heading = await screen.findByRole('heading', { level: 1, name: 'Backup-Passwort festlegen' });
    expect(screen.getByText('Schritt 1 von 5')).toBeInTheDocument();
    // Heard together with the heading.
    expect(heading).toHaveAccessibleDescription('Schritt 1 von 5');
    expect(
      screen.getByText(
        'Mit diesem Passwort werden alle Backups verschlüsselt. Ohne das Passwort oder den Notfallschlüssel kann niemand deine Backups lesen, auch du nicht.',
      ),
    ).toBeInTheDocument();
    for (const label of ['Backup-Passwort', 'Backup-Passwort wiederholen']) {
      const field = screen.getByLabelText(label);
      expect(field).toHaveAttribute('type', 'password');
      expect(field).toHaveAttribute('autocomplete', 'new-password');
    }
    expect(screen.getByLabelText('Backup-Passwort')).toHaveAccessibleDescription(
      'Mindestens 10 Zeichen. Nimm ein anderes als für die Anmeldung.',
    );
  });

  it('refuses a short backup password and differing ones without calling the server', async () => {
    renderPage();
    await fillPasswords('123456789', '123456789');
    await next();
    expect(screen.getByRole('alert')).toHaveTextContent('Das Backup-Passwort braucht mindestens 10 Zeichen.');
    await userEvent.clear(screen.getByLabelText('Backup-Passwort'));
    await userEvent.clear(screen.getByLabelText('Backup-Passwort wiederholen'));
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort-2');
    await next();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Die Passwörter stimmen nicht überein.');
    expect(setBackupPassword).not.toHaveBeenCalled();
  });

  it('counts the length as the server does, after joining combined letters', async () => {
    renderPage();
    // Ten characters as typed, seven once each "e" and its accent are one letter.
    const typed = 'abcd' + 'e\u0301'.repeat(3);
    await fillPasswords(typed, typed);
    await next();
    expect(screen.getByRole('alert')).toHaveTextContent('Das Backup-Passwort braucht mindestens 10 Zeichen.');
    expect(setBackupPassword).not.toHaveBeenCalled();
  });

  it('explains a backup password the server refuses', async () => {
    vi.mocked(setBackupPassword).mockRejectedValue(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'password' }));
    renderPage();
    await fillPasswords(' langes-backup-passwort', ' langes-backup-passwort');
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED);
    expect(setBackupPassword).toHaveBeenCalledWith(' langes-backup-passwort');
    expect(screen.getByRole('heading', { name: 'Backup-Passwort festlegen' })).toBeInTheDocument();
  });

  it('shows the text of any other failure', async () => {
    vi.mocked(setBackupPassword).mockRejectedValue(new ApiFailure(0, 'network'));
    renderPage();
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeEnabled();
  });

  it('sets the password and shows the key', async () => {
    vi.mocked(setBackupPassword).mockImplementation(async () => {
      server = { ...server, backupPasswordSet: true };
      return { emergencyKey: KEY };
    });
    renderPage();
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
    await next();
    expect(setBackupPassword).toHaveBeenCalledWith('langes-backup-passwort');
    expect(await screen.findByRole('heading', { name: 'Notfallschlüssel sichern' })).toBeInTheDocument();
    expect(screen.getByText(KEY)).toBeInTheDocument();
    expect(screen.getByText('Schritt 2 von 5')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Dieser Schlüssel öffnet deine Backups, falls du das Backup-Passwort vergisst. Drucke ihn aus oder speichere ihn an einem sicheren Ort, nicht auf diesem Server.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Herunterladen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drucken' })).toBeInTheDocument();
  });

  it('goes on without the key when the backup password was set already, and asks for the account password to show it', async () => {
    vi.mocked(setBackupPassword).mockImplementation(async () => {
      server = { ...server, backupPasswordSet: true };
      throw new ApiFailure(409, 'backup_password_already_set');
    });
    renderPage();
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
    await next();
    expect(await screen.findByText(SHOW_AGAIN)).toBeInTheDocument();
    expect(screen.queryByText(ANY_KEY)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('gives the browser a user name of its own beside the backup password, unseen and out of reach', async () => {
    renderPage();
    const field = await screen.findByLabelText('Backup-Passwort');
    const form = field.closest('form')!;
    const name = form.querySelector('input[name="username"]');
    expect(name).not.toBeNull();
    // The first field of the form, so the browser takes it as the user name of these passwords.
    expect(form.querySelector('input')).toBe(name);
    expect(name).toHaveAttribute('autocomplete', 'username');
    expect(name).toHaveAttribute('type', 'text');
    expect(name).toHaveValue('Backup-Passwort');
    expect(name).toHaveAttribute('readonly');
    expect(name).toHaveAttribute('tabindex', '-1');
    expect(name).toHaveAttribute('aria-hidden', 'true');
    expect(name).toHaveClass('ov-visually-hidden');
    // Nothing else changes: still two fields for a person, and the first Tab goes to the password.
    expect(screen.getAllByLabelText(/^Backup-Passwort/)).toHaveLength(2);
    await userEvent.tab();
    expect(field).toHaveFocus();
  });

  it('moves focus to the heading of the step that appears', async () => {
    renderPage();
    // The page focuses the heading in an effect, which may run a moment after the heading is in the document.
    const first = await screen.findByRole('heading', { name: 'Backup-Passwort festlegen' });
    await waitFor(() => expect(first).toHaveFocus());
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort{Enter}');
    const heading = await screen.findByRole('heading', { name: 'Notfallschlüssel sichern' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading).toHaveAttribute('tabindex', '-1');
  });
});

describe('SetupBackup, step 2', () => {
  it('lets the person go on only after ticking the box', async () => {
    await toKeyStep();
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' }));
    await userEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    expect(confirmEmergencyKey).toHaveBeenCalled();
  });

  it('drops the key once the step is left', async () => {
    await toKeyStep(<ReloadSession />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' }));
    await next();
    expect(await screen.findByRole('heading', { name: 'Ziele anlegen' })).toBeInTheDocument();
    expect(screen.getByText('Schritt 3 von 5')).toBeInTheDocument();
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    // Should the state ever lead back to step 2, the key is gone for good.
    server = { ...server, emergencyKeyConfirmed: false };
    await userEvent.click(screen.getByRole('button', { name: 'Neu laden' }));
    expect(await screen.findByText(SHOW_AGAIN)).toBeInTheDocument();
    expect(screen.queryByText(ANY_KEY)).not.toBeInTheDocument();
  });

  it('keeps the key on screen when confirming fails', async () => {
    vi.mocked(confirmEmergencyKey).mockRejectedValue(new ApiFailure(0, 'network'));
    await toKeyStep();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' }));
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(screen.getByText(KEY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeEnabled();
  });

  it('resumes at the key step after a reload and asks for the account password before it shows the key', async () => {
    mockState({ loggedIn: true, setupDone: true, backupPasswordSet: true, emergencyKeyConfirmed: false, firstTargetAdded: false });
    renderPage();
    expect(await screen.findByText(SHOW_AGAIN)).toBeInTheDocument();
    expect(screen.getByText('Schritt 2 von 5')).toBeInTheDocument();
    expect(screen.queryByText('Den Schlüssel findest du später unter Einstellungen.')).not.toBeInTheDocument();
    // Nothing to tick, nothing to go on with, before the key is on screen.
    expect(screen.queryByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Weiter' })).not.toBeInTheDocument();
    expect(revealEmergencyKey).not.toHaveBeenCalled();
    expect(screen.queryByText(ANY_KEY)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Herunterladen' })).not.toBeInTheDocument();

    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    const field = screen.getByLabelText('Passwort deines Kontos');
    expect(field).toHaveAttribute('type', 'password');
    await userEvent.type(field, 'langes-passwort-1');
    await userEvent.click(screen.getByRole('button', { name: 'Anzeigen' }));
    expect(revealEmergencyKey).toHaveBeenCalledWith('langes-passwort-1');
    // As when it came from step 1.
    expect(await screen.findByText(KEY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Herunterladen' })).toBeInTheDocument();
    expect(screen.queryByText(SHOW_AGAIN)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Passwort deines Kontos')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' }));
    await next();
    expect(confirmEmergencyKey).toHaveBeenCalled();
    expect(await screen.findByRole('heading', { name: 'Ziele anlegen' })).toBeInTheDocument();
  });

  it('says when the account password is wrong, and empties the field for the next try', async () => {
    mockState({ backupPasswordSet: true });
    vi.mocked(revealEmergencyKey).mockRejectedValueOnce(new ApiFailure(401, 'bad_credentials'));
    renderPage();
    const field = await screen.findByLabelText('Passwort deines Kontos');
    await userEvent.type(field, 'falsch');
    await userEvent.click(screen.getByRole('button', { name: 'Anzeigen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Das Passwort stimmt nicht.');
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    vi.mocked(revealEmergencyKey).mockResolvedValueOnce({ emergencyKey: KEY });
    await userEvent.type(field, 'langes-passwort-1{Enter}');
    expect(await screen.findByText(KEY)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('names the wait after too many attempts, and other failures in their usual words', async () => {
    mockState({ backupPasswordSet: true });
    const failure = Object.assign(new ApiFailure(429, 'too_many_attempts'), { retryAfterSeconds: 90 });
    vi.mocked(revealEmergencyKey).mockRejectedValueOnce(failure).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    renderPage();
    await userEvent.type(await screen.findByLabelText('Passwort deines Kontos'), 'langes-passwort-1{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Zu viele Fehlversuche. Versuch es in 2 Minuten wieder.');
    await userEvent.type(screen.getByLabelText('Passwort deines Kontos'), 'langes-passwort-1{Enter}');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(NO_ANSWER));
  });

  it('empties the password field as soon as it is sent', async () => {
    mockState({ backupPasswordSet: true });
    let answer!: (value: { emergencyKey: string }) => void;
    vi.mocked(revealEmergencyKey).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderPage();
    const field = await screen.findByLabelText('Passwort deines Kontos');
    await userEvent.type(field, 'langes-passwort-1{Enter}');
    expect(field).toHaveValue('');
    answer({ emergencyKey: KEY });
    expect(await screen.findByText(KEY)).toBeInTheDocument();
  });

  it('keeps the key out of the browser storage and the address', async () => {
    await toKeyStep();
    const stored = [localStorage, sessionStorage].flatMap((storage) =>
      Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i)!) ?? ''),
    );
    expect(stored.some((value) => value.includes(KEY))).toBe(false);
    expect(window.location.href).not.toContain(KEY);
  });
});

describe('SetupBackup, step 3', () => {
  it('adds the first target and continues to the app', async () => {
    mockState({ backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: false });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Ziele anlegen' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'Ein Ziel ist der Ort, an dem deine Backups liegen: ein leerer Ordner auf einer anderen Platte als deine Daten, eine USB-Platte, ein NAS oder ein Speicher im Internet. Lege mindestens eines an. Sicherer sind zwei, eines davon außer Haus.',
      ),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ordner wählen' });
    await userEvent.click(await within(dialog).findByRole('button', { name: 'ziel' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    expect(addTarget).toHaveBeenCalledWith('Lokale Platte', '/mnt/ziel');
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(getState).toHaveBeenCalledTimes(2);
  });
});

/** Takes „ziel" in the folder dialog of step 3. */
async function chooseZiel() {
  await userEvent.click(await screen.findByRole('button', { name: 'Ordner wählen' }));
  const dialog = screen.getByRole('dialog', { name: 'Ordner wählen' });
  await userEvent.click(await within(dialog).findByRole('button', { name: 'ziel' }));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Diesen Ordner nehmen' }));
}

const NO_ANSWER = 'Der Server antwortet nicht. Läuft der Container?';
const retry = () => userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));

describe('SetupBackup when the state cannot be loaded after a step went through', () => {
  it('step 1: keeps the step locked, empties the fields and offers only a new try', async () => {
    renderPage();
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(screen.getByRole('heading', { name: 'Backup-Passwort festlegen' })).toBeInTheDocument();
    for (const label of ['Backup-Passwort', 'Backup-Passwort wiederholen']) {
      expect(screen.getByLabelText(label)).toHaveValue('');
      expect(screen.getByLabelText(label)).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toHaveFocus();
    const loads = vi.mocked(getState).mock.calls.length;
    await retry();
    expect(await screen.findByRole('heading', { name: 'Notfallschlüssel sichern' })).toBeInTheDocument();
    expect(screen.getByText(KEY)).toBeInTheDocument();
    expect(setBackupPassword).toHaveBeenCalledTimes(1);
    expect(getState).toHaveBeenCalledTimes(loads + 1);
  });

  it('step 1: also when the password had been set before', async () => {
    vi.mocked(setBackupPassword).mockImplementation(async () => {
      server = { ...server, backupPasswordSet: true };
      throw new ApiFailure(409, 'backup_password_already_set');
    });
    renderPage();
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    await retry();
    expect(await screen.findByText(SHOW_AGAIN)).toBeInTheDocument();
    expect(setBackupPassword).toHaveBeenCalledTimes(1);
  });

  it('step 2: keeps the step locked and offers only a new try', async () => {
    await toKeyStep();
    const saved = screen.getByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' });
    await userEvent.click(saved);
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await next();
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    expect(saved).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    await retry();
    expect(await screen.findByRole('heading', { name: 'Ziele anlegen' })).toBeInTheDocument();
    expect(confirmEmergencyKey).toHaveBeenCalledTimes(1);
  });

  it('step 3: never offers to add the target again, only to load the state again', async () => {
    mockState({ backupPasswordSet: true, emergencyKeyConfirmed: true });
    renderPage();
    await chooseZiel();
    vi.mocked(getState)
      .mockRejectedValueOnce(new ApiFailure(0, 'network'))
      .mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ANSWER);
    // The target is made and stands in the list. The form is gone, and neither another target nor the next step is offered.
    const stuck = () => {
      expect(screen.getByRole('region', { name: 'Angelegte Ziele' })).toHaveTextContent('Lokale Platte');
      expect(screen.queryByRole('button', { name: 'Ziel anlegen' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Weiteres Ziel hinzufügen' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    };
    stuck();
    // A second failure changes nothing.
    const loads = vi.mocked(getState).mock.calls.length;
    await retry();
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(loads + 1));
    expect(screen.getByRole('alert')).toHaveTextContent(NO_ANSWER);
    stuck();
    await retry();
    expect(await screen.findByText('APP')).toBeInTheDocument();
    expect(addTarget).toHaveBeenCalledTimes(1);
  });
});

describe('SetupBackup when the session has ended', () => {
  /** The server ends the session; the call that notices answers 401. */
  const signedOut = () => {
    server = { ...server, loggedIn: false, backupPasswordSet: false, emergencyKeyConfirmed: false, firstTargetAdded: false };
    return new ApiFailure(401, 'not_logged_in');
  };

  it('shows the login page instead of step 1', async () => {
    vi.mocked(setBackupPassword).mockImplementation(async () => {
      throw signedOut();
    });
    renderPage();
    await fillPasswords('langes-backup-passwort', 'langes-backup-passwort');
    await next();
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
  });

  it('shows the login page instead of step 2', async () => {
    vi.mocked(confirmEmergencyKey).mockImplementation(async () => {
      throw signedOut();
    });
    await toKeyStep();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ich habe den Schlüssel gesichert.' }));
    await next();
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
  });

  it('shows the login page instead of step 3', async () => {
    mockState({ backupPasswordSet: true, emergencyKeyConfirmed: true });
    vi.mocked(addTarget).mockImplementation(async () => {
      throw signedOut();
    });
    renderPage();
    await chooseZiel();
    await userEvent.click(screen.getByRole('button', { name: 'Ziel anlegen' }));
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
  });

  it('shows the login page when the folder list is refused', async () => {
    mockState({ backupPasswordSet: true, emergencyKeyConfirmed: true });
    vi.mocked(browse).mockImplementation(async () => {
      throw signedOut();
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Ordner wählen' }));
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
  });
});

describe('SetupBackup, the choice before step 1 (Etappe 7)', () => {
  it('with connectAllowed the choice comes first; Neu einrichten leads to the steps as before', async () => {
    mockState({ connectAllowed: true });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Wie möchtest du anfangen?' })).toBeInTheDocument();
    // Each choice is a button named by its title, with its sentence as the description.
    const neu = screen.getByRole('button', { name: 'Neu einrichten' });
    expect(neu).toHaveAccessibleDescription('Du richtest die App zum ersten Mal ein.');
    expect(screen.getByRole('button', { name: 'Vorhandenes Backup verbinden' })).toHaveAccessibleDescription(
      'Dein alter Server ist weg, aber seine Backups gibt es noch. Die App holt sich ihre Einstellungen aus einem Backup zurück.',
    );
    // Nothing of step 1 before the choice is made.
    expect(screen.queryByLabelText('Backup-Passwort')).not.toBeInTheDocument();
    await userEvent.click(neu);
    expect(await screen.findByLabelText('Backup-Passwort')).toBeInTheDocument();
    expect(screen.getByText('Schritt 1 von 5')).toBeInTheDocument();
    // The choice is not stored: a new page shows it again.
    expect(screen.queryByRole('heading', { name: 'Wie möchtest du anfangen?' })).not.toBeInTheDocument();
  });

  it('Vorhandenes Backup verbinden leads to the page of connecting, and Zurück to the choice again', async () => {
    mockState({ connectAllowed: true });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Vorhandenes Backup verbinden' }));
    expect(await screen.findByRole('heading', { name: 'Wo liegt dein Backup?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Zurück' }));
    expect(await screen.findByRole('heading', { name: 'Wie möchtest du anfangen?' })).toBeInTheDocument();
  });

  it('without connectAllowed there is no choice', async () => {
    mockState({ connectAllowed: false });
    renderPage();
    expect(await screen.findByLabelText('Backup-Passwort')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Wie möchtest du anfangen?' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Neu einrichten' })).not.toBeInTheDocument();
  });
});
