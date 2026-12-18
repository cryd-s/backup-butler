import type { BrowseResponse, ConnectFound } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, browse, connectDrop, connectFinish, connectKey, connectNewKey, connectOpen } from '../api.ts';
import { formatDate, formatTimeOfDay } from '../format.ts';
import { errorText, t } from '../strings.ts';
import { Connect } from './Connect.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  browse: vi.fn(),
  makeFolder: vi.fn(),
  connectOpen: vi.fn(),
  connectKey: vi.fn(),
  connectNewKey: vi.fn(),
  connectFinish: vi.fn(),
  connectDrop: vi.fn(),
}));
const refresh = vi.fn();
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh, state: {} }) }));

const texts = t.connect;
const SAVED_AT = '2026-12-01T08:30:00.000Z';
const SECRET = 'mein-backup-passwort-123';
const NEW_KEY = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB-CDEF-GHJ0';

const dataRoot: BrowseResponse = { root: 'data', path: '/mnt', parent: null, entries: [{ name: 'ziel', path: '/mnt/ziel' }] };
const ziel: BrowseResponse = { root: 'data', path: '/mnt/ziel', parent: '/mnt', entries: [] };

function found(partial: Partial<ConnectFound> = {}): ConnectFound {
  return {
    connectId: 'c1',
    secretKind: 'password',
    savedAt: SAVED_AT,
    serverName: 'Altserver',
    appVersion: '1.0.0',
    counts: { folders: 3, containers: 1, vms: 1, targets: 2 },
    targets: [
      { name: 'Lokale Platte', kind: 'local', place: '/mnt/ziel', first: true, state: 'reachable' },
      { name: 'Box', kind: 'storagebox', place: 'u1.example/backup', first: false, state: 'unreachable' },
    ],
    hostDiffers: false,
    newServerName: 'Neuserver',
    ...partial,
  };
}

function failure(code: ApiFailure['code'], extra: Partial<ApiFailure> = {}): ApiFailure {
  return Object.assign(new ApiFailure(409, code), extra);
}

const onBack = vi.fn();
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));
const folderDialog = () => screen.getByRole('dialog', { name: 'Ordner wählen' });

/** Step A for a local folder: the folder, the secret, „Backup öffnen". */
async function openBackup(secret = SECRET) {
  await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
  await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'ziel' }));
  await within(folderDialog()).findByText('Keine Unterordner.');
  await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' }));
  await userEvent.type(screen.getByLabelText(texts.secretLabel), secret);
  await press(texts.open);
}

function renderPage() {
  return render(<Connect onBack={onBack} />);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(browse).mockImplementation(async (_root, path) => (path === undefined ? dataRoot : ziel));
  vi.mocked(connectDrop).mockResolvedValue(undefined);
  refresh.mockResolvedValue(null);
});

describe('Connect, step A', () => {
  it('asks where the backup lies, with the form of a target and the secret field', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: texts.whereTitle })).toBeInTheDocument();
    expect(screen.getByText(texts.whereIntro)).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: t.targetForm.kind })).toBeInTheDocument();
    expect(screen.getByLabelText(texts.secretLabel)).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
  });

  it('opening shows the waiting sentence, then Gefunden with date, server, counts and each target with its state', async () => {
    let settle: (value: ConnectFound) => void = () => undefined;
    vi.mocked(connectOpen).mockReturnValue(new Promise<ConnectFound>((resolve) => (settle = resolve)));
    renderPage();
    await openBackup();
    // The sentence stands while the app works, and nothing can be changed meanwhile.
    expect(await screen.findByText(texts.opening)).toBeInTheDocument();
    expect(connectOpen).toHaveBeenCalledWith({ name: 'Lokale Platte', location: '/mnt/ziel' }, SECRET);
    settle(found());
    expect(await screen.findByRole('heading', { name: texts.foundTitle })).toBeInTheDocument();
    expect(screen.queryByText(texts.opening)).not.toBeInTheDocument();
    expect(screen.getByText(texts.foundWhen(formatDate(SAVED_AT), formatTimeOfDay(SAVED_AT), 'Altserver'))).toBeInTheDocument();
    expect(screen.getByText('3 Ordner, 1 Container, 1 VM, 2 Ziele.')).toBeInTheDocument();
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(`Lokale Platte /mnt/ziel${texts.targetReachable}`);
    expect(items[1]).toHaveTextContent(`Box u1.example/backup${texts.targetUnreachable}`);
  });

  it('says every state of a target in its own sentence', async () => {
    vi.mocked(connectOpen).mockResolvedValue(
      found({
        targets: [
          { name: 'A', kind: 'local', place: '', first: true, state: 'wrong_secret' },
          { name: 'B', kind: 'onedrive', place: '', first: false, state: 'signin_needed' },
        ],
      }),
    );
    renderPage();
    await openBackup();
    expect(await screen.findByText(texts.targetWrongSecret)).toBeInTheDocument();
    expect(screen.getByText(texts.targetSigninNeeded)).toBeInTheDocument();
  });

  it('hostDiffers shows the sentence with both names', async () => {
    vi.mocked(connectOpen).mockResolvedValue(found({ hostDiffers: true }));
    renderPage();
    await openBackup();
    expect(await screen.findByText(texts.hostDiffers('Altserver', 'Neuserver'))).toBeInTheDocument();
  });

  it('shows no sentence about the name when it does not differ', async () => {
    vi.mocked(connectOpen).mockResolvedValue(found({ hostDiffers: false }));
    renderPage();
    await openBackup();
    await screen.findByRole('heading', { name: texts.foundTitle });
    expect(screen.queryByText(/Dein neuer Server heißt/)).not.toBeInTheDocument();
  });

  it('empties the secret field when the secret is sent and never shows it again', async () => {
    vi.mocked(connectOpen).mockRejectedValue(failure('connect_wrong_secret'));
    renderPage();
    await openBackup();
    // The refusal stands at the secret, which is empty again.
    const field = screen.getByLabelText(texts.secretLabel);
    await waitFor(() => expect(field).toHaveValue(''));
    expect(await screen.findByText(errorText('connect_wrong_secret'))).toBeInTheDocument();
    expect(field).toHaveAccessibleDescription(`${texts.secretHint} ${errorText('connect_wrong_secret')}`);
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it.each<[ApiFailure['code'], Partial<ApiFailure>]>([
    ['connect_no_backup', {}],
    ['connect_no_settings', { connectId: 'c9', found: { stateCount: 2, newestHost: null } }],
    ['connect_settings_damaged', { connectId: 'c9' }],
    ['connect_settings_newer', { version: '1.4.0' }],
    ['remote_unreachable', {}],
    ['target_timed_out', {}],
    ['network', { status: 0 }],
  ])('keeps the secret in its field after a refusal about the target itself: %s', async (code, extra) => {
    vi.mocked(connectOpen).mockRejectedValue(failure(code, extra));
    renderPage();
    await openBackup();
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    await screen.findAllByRole('alert');
    expect(screen.getByLabelText(texts.secretLabel)).toHaveValue(SECRET);
    // Only in the field: never in a sentence.
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('empties the secret once the backup is open', async () => {
    vi.mocked(connectOpen).mockResolvedValue(found());
    renderPage();
    await openBackup();
    await screen.findByRole('heading', { name: texts.foundTitle });
    await press(texts.back);
    expect(await screen.findByLabelText(texts.secretLabel)).toHaveValue('');
  });

  it('asks for the secret before it sends anything', async () => {
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await userEvent.click(await within(folderDialog()).findByRole('button', { name: 'ziel' }));
    await within(folderDialog()).findByText('Keine Unterordner.');
    await userEvent.click(within(folderDialog()).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await press(texts.open);
    expect(connectOpen).not.toHaveBeenCalled();
    // Its own sentence says what is missing, not the general one.
    expect(await screen.findByText('Tipp dein Backup-Passwort oder deinen Notfallschlüssel ein.')).toBeInTheDocument();
    expect(screen.queryByText(errorText('invalid_input'))).not.toBeInTheDocument();
    expect(screen.getByLabelText(texts.secretLabel)).toHaveFocus();
  });

  it('shows the sentence of a refusal of the target form above the button, not a sentence of the connecting', async () => {
    vi.mocked(connectOpen).mockRejectedValue(new ApiFailure(409, 'target_not_empty'));
    renderPage();
    await openBackup();
    expect(await screen.findByText(errorText('target_not_empty'))).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: texts.foundTitle })).not.toBeInTheDocument();
  });
});

describe('Connect, the refusals of the connecting', () => {
  const REFUSALS: [ApiFailure['code'], Partial<ApiFailure>][] = [
    ['connect_no_backup', {}],
    ['connect_expired', {}],
    ['connect_settings_damaged', { connectId: 'c9' }],
    ['connect_no_settings', { connectId: 'c9', found: { stateCount: 2, newestHost: 'Altserver' } }],
  ];

  it.each(REFUSALS)('each connect error shows its sentence: %s', async (code, extra) => {
    vi.mocked(connectOpen).mockRejectedValue(failure(code, extra));
    renderPage();
    await openBackup();
    expect(await screen.findByText(errorText(code))).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: texts.whereTitle })).toBeInTheDocument();
  });

  it('names the version of a newer settings file', async () => {
    vi.mocked(connectOpen).mockRejectedValue(failure('connect_settings_newer', { version: '1.4.0' }));
    renderPage();
    await openBackup();
    expect(await screen.findByText(t.errors.connectSettingsNewer('1.4.0'))).toBeInTheDocument();
    expect(screen.getByText(/\(1\.4\.0\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.withoutSettings })).not.toBeInTheDocument();
  });

  it('loads the state when the app is set up already', async () => {
    vi.mocked(connectOpen).mockRejectedValue(failure('connect_not_allowed'));
    renderPage();
    await openBackup();
    expect(await screen.findByText(errorText('connect_not_allowed'))).toBeInTheDocument();
    expect(refresh).toHaveBeenCalled();
  });

  it('shows the sentence of a wait that is asked of the person (too many tries)', async () => {
    vi.mocked(connectOpen).mockRejectedValue(failure('too_many_attempts', { retryAfterSeconds: 30 }));
    renderPage();
    await openBackup();
    expect(await screen.findByText(errorText('too_many_attempts', 30))).toBeInTheDocument();
  });

  it.each<[ApiFailure['code'], Partial<ApiFailure>]>([
    ['connect_no_settings', { connectId: 'c9', found: { stateCount: 2, newestHost: null } }],
    ['connect_settings_damaged', { connectId: 'c9' }],
  ])('%s offers Ohne Einstellungen weiter, which makes no other refusal offer', async (code, extra) => {
    vi.mocked(connectOpen).mockRejectedValue(failure(code, extra));
    renderPage();
    await openBackup();
    expect(await screen.findByRole('button', { name: texts.withoutSettings })).toBeInTheDocument();
  });

  it('Ohne Einstellungen weiter finishes at once when no second secret is needed, then loads the state', async () => {
    vi.mocked(connectOpen).mockRejectedValue(failure('connect_no_settings', { connectId: 'c9', found: { stateCount: 1, newestHost: null } }));
    vi.mocked(connectFinish).mockResolvedValue({ targets: [{ id: 't1', name: 'Lokale Platte', reachable: true }] });
    renderPage();
    await openBackup();
    await press(texts.withoutSettings);
    await waitFor(() => expect(connectFinish).toHaveBeenCalledWith('c9', { withoutSettings: true }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // The connecting is over: leaving the page drops nothing.
    expect(connectDrop).not.toHaveBeenCalled();
  });

  it('Ohne Einstellungen weiter asks for the emergency key first when a password opened the backup (P8)', async () => {
    vi.mocked(connectOpen).mockRejectedValue(failure('connect_settings_damaged', { connectId: 'c9' }));
    vi.mocked(connectFinish).mockRejectedValueOnce(new ApiFailure(400, 'invalid_input')).mockResolvedValue({ targets: [] });
    vi.mocked(connectKey).mockResolvedValue(undefined);
    renderPage();
    await openBackup();
    await press(texts.withoutSettings);
    expect(await screen.findByRole('heading', { name: texts.keyTitle })).toBeInTheDocument();
    // Without the found settings, the page says nothing of what was found and nothing about taking over the settings.
    expect(screen.queryByText(texts.takeOverHint)).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), NEW_KEY);
    await press('Weiter');
    await waitFor(() => expect(connectKey).toHaveBeenCalledWith('c9', NEW_KEY));
    await press(texts.withoutSettings);
    await waitFor(() => expect(connectFinish).toHaveBeenCalledTimes(2));
    expect(connectFinish).toHaveBeenLastCalledWith('c9', { withoutSettings: true });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});

describe('Connect, step B and C', () => {
  async function toFound(partial: Partial<ConnectFound> = {}) {
    vi.mocked(connectOpen).mockResolvedValue(found(partial));
    renderPage();
    await openBackup();
    await screen.findByRole('heading', { name: texts.foundTitle });
  }

  it('with a password the key field, Weiter and Ich habe den Schlüssel nicht mehr; a new key shows EmergencyKeyView', async () => {
    vi.mocked(connectNewKey).mockResolvedValue({ emergencyKey: NEW_KEY });
    await toFound();
    expect(screen.getByText(texts.keyIntro)).toBeInTheDocument();
    const key = screen.getByLabelText(texts.keyTitle);
    expect(key).toHaveAttribute('type', 'password');
    expect(key).toHaveAttribute('autocomplete', 'off');
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeInTheDocument();
    // Nothing to take over before the key is dealt with.
    expect(screen.queryByRole('button', { name: texts.takeOver })).not.toBeInTheDocument();
    await press(texts.keyLost);
    await waitFor(() => expect(connectNewKey).toHaveBeenCalledWith('c1'));
    expect(await screen.findByText(texts.keyNew)).toBeInTheDocument();
    expect(document.querySelector('.ek-key')?.textContent).toBe(NEW_KEY);
    // „Weiter" waits for the tick.
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: t.setupBackup.key.saved }));
    await press('Weiter');
    expect(await screen.findByRole('button', { name: texts.takeOver })).toBeInTheDocument();
    // The key leaves the page once it is saved.
    expect(document.querySelector('.ek-key')).toBeNull();
  });

  it('sends the typed key, empties the field, and then offers Übernehmen with its sentence', async () => {
    vi.mocked(connectKey).mockResolvedValue(undefined);
    await toFound();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), NEW_KEY);
    await press('Weiter');
    await waitFor(() => expect(connectKey).toHaveBeenCalledWith('c1', NEW_KEY));
    expect(await screen.findByText(texts.takeOverHint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: texts.takeOver })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(NEW_KEY);
  });

  it('a wrong key stands at its field, which is empty again for the next try', async () => {
    vi.mocked(connectKey).mockRejectedValue(failure('connect_key_wrong'));
    await toFound();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), 'FALSCH');
    await press('Weiter');
    expect(await screen.findByText(errorText('connect_key_wrong'))).toBeInTheDocument();
    expect(screen.getByLabelText(texts.keyTitle)).toHaveValue('');
    expect(screen.queryByRole('button', { name: texts.takeOver })).not.toBeInTheDocument();
  });

  it('an empty Weiter says that the key is missing and sends nothing', async () => {
    await toFound();
    await press('Weiter');
    expect(await screen.findByText('Tipp deinen Notfallschlüssel ein.')).toBeInTheDocument();
    expect(connectKey).not.toHaveBeenCalled();
    expect(screen.getByLabelText(texts.keyTitle)).toHaveFocus();
  });

  it('a key the server refuses for its form says so, and stays in the field to be corrected', async () => {
    vi.mocked(connectKey).mockRejectedValue(failure('invalid_input', { status: 400, field: 'emergencyKey' }));
    await toFound();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), 'ABCD-EFG');
    await press('Weiter');
    expect(
      await screen.findByText('So sieht ein Notfallschlüssel nicht aus. Prüf, ob du ihn ganz und ohne Tippfehler eingetippt hast.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(errorText('invalid_input'))).not.toBeInTheDocument();
    expect(screen.getByLabelText(texts.keyTitle)).toHaveValue('ABCD-EFG');
  });

  it('a key that could not be checked (no connection) stays in the field', async () => {
    vi.mocked(connectKey).mockRejectedValue(failure('network', { status: 0 }));
    await toFound();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), NEW_KEY);
    await press('Weiter');
    expect(await screen.findByText(errorText('network'))).toBeInTheDocument();
    expect(screen.getByLabelText(texts.keyTitle)).toHaveValue(NEW_KEY);
    expect(document.body.textContent).not.toContain(NEW_KEY);
  });

  it('the hint of Übernehmen ends with what happens to the old server', async () => {
    await toFound({ secretKind: 'emergency_key' });
    expect(screen.getByText(texts.takeOverHint)).toBeInTheDocument();
    expect(texts.takeOverHint.endsWith(
      ' Läuft dein alter Server noch, hört er nach seinem nächsten Backup auf, in diese Ziele zu sichern, sobald hier das erste Backup gelaufen ist.',
    )).toBe(true);
  });

  it('a new key that was shown is void after Zurück, and the page says so', async () => {
    vi.mocked(connectNewKey).mockResolvedValue({ emergencyKey: NEW_KEY });
    await toFound();
    await press(texts.keyLost);
    expect(await screen.findByText(texts.keyNew)).toBeInTheDocument();
    await press(texts.back);
    expect(await screen.findByRole('heading', { name: texts.whereTitle })).toBeInTheDocument();
    expect(screen.getByText('Der eben gezeigte Notfallschlüssel gilt nicht mehr. Wirf den Ausdruck weg.')).toBeInTheDocument();
    // The next try starts without it.
    vi.mocked(connectOpen).mockResolvedValue(found({ connectId: 'c2' }));
    await openBackup();
    await screen.findByRole('heading', { name: texts.foundTitle });
    await press(texts.back);
    await screen.findByRole('heading', { name: texts.whereTitle });
    expect(screen.queryByText(texts.keyVoid)).not.toBeInTheDocument();
  });

  it('a new key that was printed is void when the connecting ran out before Übernehmen, and the page says so', async () => {
    vi.mocked(connectNewKey).mockResolvedValue({ emergencyKey: NEW_KEY });
    vi.mocked(connectFinish).mockRejectedValue(failure('connect_expired'));
    await toFound();
    await press(texts.keyLost);
    await userEvent.click(await screen.findByRole('checkbox', { name: t.setupBackup.key.saved }));
    await press('Weiter');
    await press(texts.takeOver);
    expect(await screen.findByRole('heading', { name: texts.whereTitle })).toBeInTheDocument();
    expect(screen.getByText(errorText('connect_expired'))).toBeInTheDocument();
    expect(screen.getByText(texts.keyVoid)).toBeInTheDocument();
  });

  it('Zurück without a new key says nothing about a key', async () => {
    vi.mocked(connectKey).mockResolvedValue(undefined);
    await toFound();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), NEW_KEY);
    await press('Weiter');
    await screen.findByRole('button', { name: texts.takeOver });
    await press(texts.back);
    await screen.findByRole('heading', { name: texts.whereTitle });
    expect(screen.queryByText(texts.keyVoid)).not.toBeInTheDocument();
  });

  it('goes back to step A with the sentence when the connecting ran out', async () => {
    vi.mocked(connectKey).mockRejectedValue(failure('connect_expired'));
    await toFound();
    await userEvent.type(screen.getByLabelText(texts.keyTitle), NEW_KEY);
    await press('Weiter');
    expect(await screen.findByRole('heading', { name: texts.whereTitle })).toBeInTheDocument();
    expect(screen.getByText(errorText('connect_expired'))).toBeInTheDocument();
  });

  it('with an emergency key the sentence keyAsPassword and no field', async () => {
    await toFound({ secretKind: 'emergency_key' });
    expect(screen.getByText(texts.keyAsPassword)).toBeInTheDocument();
    expect(screen.queryByLabelText(texts.keyTitle)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: texts.keyLost })).not.toBeInTheDocument();
    expect(screen.getByText(texts.takeOverHint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: texts.takeOver })).toBeEnabled();
  });

  it('Übernehmen loads the state and leads to the overview', async () => {
    vi.mocked(connectFinish).mockResolvedValue({ targets: [{ id: 't1', name: 'Lokale Platte', reachable: true }] });
    await toFound({ secretKind: 'emergency_key' });
    await press(texts.takeOver);
    await waitFor(() => expect(connectFinish).toHaveBeenCalledWith('c1', undefined));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    // Over: nothing left to drop when the page goes.
    expect(connectDrop).not.toHaveBeenCalled();
  });

  it('says why the state could not be loaded after Übernehmen, and loads it again', async () => {
    vi.mocked(connectFinish).mockResolvedValue({ targets: [] });
    refresh.mockResolvedValueOnce(new ApiFailure(0, 'network')).mockResolvedValueOnce(null);
    await toFound({ secretKind: 'emergency_key' });
    await press(texts.takeOver);
    expect(await screen.findByText(errorText('network'))).toBeInTheDocument();
    // The work is done; Übernehmen is not offered a second time.
    expect(screen.queryByRole('button', { name: texts.takeOver })).not.toBeInTheDocument();
    await press(t.common.retry);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(connectFinish).toHaveBeenCalledTimes(1);
  });

  it('shows the refusal of Übernehmen and keeps the button', async () => {
    vi.mocked(connectFinish).mockRejectedValue(new ApiFailure(500, 'internal_error'));
    await toFound({ secretKind: 'emergency_key' });
    await press(texts.takeOver);
    expect(await screen.findByText(errorText('internal_error'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: texts.takeOver })).toBeEnabled();
  });

  it('Zurück drops the connect', async () => {
    await toFound();
    await press(texts.back);
    await waitFor(() => expect(connectDrop).toHaveBeenCalledWith('c1'));
    expect(await screen.findByRole('heading', { name: texts.whereTitle })).toBeInTheDocument();
    expect(onBack).not.toHaveBeenCalled();
  });

});

describe('Connect, leaving', () => {
  it('Zurück at step A leads back to the choice', async () => {
    renderPage();
    await press(texts.back);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(connectDrop).not.toHaveBeenCalled();
  });

  it('drops what the server holds when the page is left without Zurück', async () => {
    vi.mocked(connectOpen).mockResolvedValue(found());
    const view = renderPage();
    await openBackup();
    await screen.findByRole('heading', { name: texts.foundTitle });
    view.unmount();
    expect(connectDrop).toHaveBeenCalledWith('c1');
  });

  it('drops a found backup the person walked away from before it opens the next one', async () => {
    vi.mocked(connectOpen).mockRejectedValueOnce(failure('connect_no_settings', { connectId: 'c9', found: { stateCount: 1, newestHost: null } }));
    vi.mocked(connectOpen).mockResolvedValueOnce(found({ connectId: 'c2' }));
    renderPage();
    await openBackup();
    await screen.findByRole('button', { name: texts.withoutSettings });
    // The secret stays in its field after a refusal of the target: he only tries the next one.
    expect(screen.getByLabelText(texts.secretLabel)).toHaveValue(SECRET);
    await press(texts.open);
    await screen.findByRole('heading', { name: texts.foundTitle });
    expect(connectOpen).toHaveBeenLastCalledWith({ name: 'Lokale Platte', location: '/mnt/ziel' }, SECRET);
    expect(connectDrop).toHaveBeenCalledWith('c9');
    expect(vi.mocked(connectDrop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(connectOpen).mock.invocationCallOrder[1]!);
  });
});
