import type {
  BrowseResponse, EmailChannelView, EmergencyKeyPutBackResponse, HaChannelView, LiveRun, Schedule, TargetCheckView, TargetView,
  TelegramChannelView,
} from '@api';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render as renderDom, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import type { Location, NavigateFunction } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ackOtherWriter,
  ApiFailure,
  bulkEntries,
  addGoogleDrive,
  addOneDrive,
  addRemoteTarget,
  addTarget,
  browse,
  checkTargetNow,
  dropGoogleSignIn,
  dropSignIn,
  finishSignIn,
  getDefaultSchedule,
  getGeneralSettings,
  getHaKey,
  getNotify,
  getOverview,
  getGoogleClient,
  getPublicKey,
  getTargets,
  googleSignInState,
  patchTarget,
  pruneTarget,
  removeTarget,
  revealEmergencyKey,
  saveDefaultSchedule,
  saveGeneralSettings,
  saveGoogleClient,
  SIGN_IN_POLL_MS,
  signInAgain,
  startGoogleSignIn,
  startSignIn,
  takeBackTarget,
  testGoogleDrive,
  testOneDrive,
} from '../api.ts';
import type { TimelineProps } from '../components/Timeline.tsx';
import { formatBytes } from '../format.ts';
import { t } from '../strings.ts';
import { Settings } from './Settings.tsx';
import { demoFixture, folderItem, kindLikeTarget, targetExtras } from '../test/overview-fixture.ts';

const refresh = vi.fn();
/** What the live stream shows; by default none, as outside its provider. */
let streamRun: LiveRun | null = null;

vi.mock('../events.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../events.ts')>()),
  useLiveRun: () => streamRun,
}));
vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getTargets: vi.fn(),
  addTarget: vi.fn(),
  addRemoteTarget: vi.fn(),
  saveDefaultSchedule: vi.fn(),
  removeTarget: vi.fn(),
  pruneTarget: vi.fn(),
  revealEmergencyKey: vi.fn(),
  browse: vi.fn(),
  getGeneralSettings: vi.fn(),
  getNotify: vi.fn(),
  getHaKey: vi.fn(),
  saveGeneralSettings: vi.fn(),
  getDefaultSchedule: vi.fn(),
  getPublicKey: vi.fn(),
  patchTarget: vi.fn(),
  startSignIn: vi.fn(),
  finishSignIn: vi.fn(),
  dropSignIn: vi.fn(),
  testOneDrive: vi.fn(),
  addOneDrive: vi.fn(),
  signInAgain: vi.fn(),
  getGoogleClient: vi.fn(),
  saveGoogleClient: vi.fn(),
  removeGoogleClient: vi.fn(),
  startGoogleSignIn: vi.fn(),
  googleSignInState: vi.fn(),
  dropGoogleSignIn: vi.fn(),
  testGoogleDrive: vi.fn(),
  addGoogleDrive: vi.fn(),
  checkTargetNow: vi.fn(),
  takeBackTarget: vi.fn(),
  ackOtherWriter: vi.fn(),
  getOverview: vi.fn(),
  bulkEntries: vi.fn(),
}));
/** The answer the test button beside the put-back form hands to the key dialog (the form's own body is task 5's). */
let putBackAnswer: EmergencyKeyPutBackResponse | null = null;
vi.mock('../components/KeyPutBackForm.tsx', async (importOriginal) => {
  const real = await importOriginal<typeof import('../components/KeyPutBackForm.tsx')>();
  return {
    KeyPutBackForm: (props: Parameters<typeof real.KeyPutBackForm>[0]) => (
      <>
        <real.KeyPutBackForm {...props} />
        <button
          type="button"
          onClick={() => {
            if (putBackAnswer !== null) props.onKey(putBackAnswer);
          }}
        >
          Testantwort
        </button>
      </>
    ),
  };
});
/** What /api/state says; a test may change it before it renders. */
const SESSION = {
  setupDone: true, loggedIn: true, demo: false, username: 'chef' as string | null, version: '0.1.0',
  setupCodeNeeded: false,
  backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
};
let session = { ...SESSION };
vi.mock('../session.tsx', () => ({
  useSession: () => ({ state: session, refresh }),
}));
/** One test renders the real timeline with the page (M8); all others the stand-in. */
let realTimeline = false;
// The timeline is its own task (W2-Z) and has its own tests: here a stand-in that shows what it gets (P12).
vi.mock('../components/Timeline.tsx', async (importOriginal) => {
  const real = await importOriginal<typeof import('../components/Timeline.tsx')>();
  return {
    ...real,
    Timeline: (p: TimelineProps) =>
      realTimeline ? (
        <real.Timeline {...p} />
      ) : (
        <div data-testid="timeline" data-targets={p.targets?.length ?? 'none'} data-failed={String(p.failed)} />
      ),
  };
});

const KEY = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB-CDEF-GHJ0';
const PURPOSE = 'Dieser Schlüssel öffnet deine Backups, falls du das Backup-Passwort vergisst.';
const ACCOUNT_PASSWORD = 'langes-passwort-1';
/** A value that is not known. */
const DASH = '\u2013';

let client: QueryClient;

/** Where the router stands, as the page last saw it. */
let seen: Location | null = null;
/** Moves the router, as a click on a link would. */
let go: NavigateFunction;
function LocationProbe() {
  seen = useLocation();
  go = useNavigate();
  return null;
}

/** The page as the app shows it: inside <main>, with a query client of its own; `at` is where the router starts. */
function render(ui: ReactElement, at: string | { pathname: string; hash?: string; state?: unknown } = '/') {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderDom(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>
        <main>{ui}</main>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function target(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 't1',
    name: 'Lokale Platte',
    lastPrunedAt: null,
    kind: 'local',
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: false,
    ...targetExtras('/mnt/disk2/backup'),
    ...partial,
  };
}

const dataRoot: BrowseResponse = {
  root: 'data',
  path: '/mnt',
  parent: null,
  entries: [
    { name: 'disk2', path: '/mnt/disk2' },
    { name: 'ziel', path: '/mnt/ziel' },
  ],
};
const ziel: BrowseResponse = { root: 'data', path: '/mnt/ziel', parent: '/mnt', entries: [] };

/** The block of the target with this name. */
async function rowOf(name: string): Promise<HTMLElement> {
  const row = (await screen.findByRole('heading', { level: 3, name })).closest('li');
  if (row === null) throw new Error(`no row for ${name}`);
  return row;
}

/** A band or a card of the page (`ziele`, `zeitplan`, `ziel-<id>` …): its details. */
function foldOf(id: string): HTMLElement {
  const fold = document.getElementById(id);
  if (fold === null) throw new Error(`no block ${id}`);
  return fold;
}

/** The content of a band or a card, without its summary (whose line may say the same words). */
function bodyOf(id: string): HTMLElement {
  const body = foldOf(id).querySelector<HTMLElement>(':scope > .fold-body');
  if (body === null) throw new Error(`no body of ${id}`);
  return body;
}

/** The list of the cards of the targets. */
const cardList = () => within(bodyOf('ziele')).getByRole('list');

const keyDialog = () => screen.getByRole('dialog', { name: 'Notfallschlüssel' });

/** Opens \u201eNotfallschlüssel anzeigen" and sends the password. */
async function revealWith(password: string) {
  render(<Settings />);
  await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
  await userEvent.type(within(keyDialog()).getByLabelText('Passwort deines Kontos'), password);
  await userEvent.click(within(keyDialog()).getByRole('button', { name: 'Anzeigen' }));
}

function pending<T>() {
  let settle: (value: T) => void = () => undefined;
  let fail: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

beforeEach(() => {
  vi.resetAllMocks();
  // Everything open, as the click tests have it (T9.1); the tests of the defaults remove it.
  localStorage.clear();
  localStorage.setItem('ub.settings.open', '{"all":true}');
  session = { ...SESSION };
  streamRun = null;
  realTimeline = false;
  putBackAnswer = null;
  vi.mocked(getTargets).mockResolvedValue([]);
  vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: true, language: 'de' });
  vi.mocked(getNotify).mockResolvedValue({ email: null, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: false });
  vi.mocked(getHaKey).mockResolvedValue({ exists: false, createdAt: null, lastUsedAt: null, integrationVersion: null });
  vi.mocked(getDefaultSchedule).mockResolvedValue({ schedule: { kind: 'daily', time: '03:00' } });
  vi.mocked(dropSignIn).mockResolvedValue(undefined);
  vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
  vi.mocked(dropGoogleSignIn).mockResolvedValue(undefined);
  vi.mocked(googleSignInState).mockResolvedValue({ phase: 'waiting', code: null });
  vi.mocked(browse).mockImplementation(async (_root, path) => {
    if (path === undefined) return dataRoot;
    if (path === '/mnt/ziel') return ziel;
    throw new ApiFailure(404, 'path_not_found');
  });
});

afterEach(() => {
  client.clear();
  delete document.documentElement.dataset.ubLang;
});

describe('Settings', () => {
  it('names the account and the version', () => {
    render(<Settings />);
    expect(screen.getByRole('heading', { level: 1, name: 'Einstellungen' })).toBeInTheDocument();
    expect(screen.getByText('Angemeldet als chef.')).toBeInTheDocument();
    expect(screen.getByText('Version 0.1.0')).toBeInTheDocument();
  });

  it('the bands are Ziele, Zeitplan, Benachrichtigungen, Sicherheit, Konto, Hilfe; key.text stays', () => {
    render(<Settings />);
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent))
      .toEqual(['Ziele', 'Zeitplan', 'Benachrichtigungen', 'Home Assistant', 'Sicherheit', 'Konto', 'Hilfe']);
    // „Backup-Passwort“ is the h3 of „Sicherheit“ now.
    expect(within(bodyOf('sicherheit')).getByRole('heading', { level: 3, name: 'Backup-Passwort' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'Dein Backup-Passwort und der Notfallschlüssel öffnen deine Backups. Beide liegen auf diesem Server, damit Backups ohne Eingabe laufen. Sie schützen deine Daten am Ziel, nicht auf dem Server selbst.',
      ),
    ).toBeInTheDocument();
  });
});

describe('Settings: general', () => {
  const CATCH_UP_TEXT =
    'War der Server zur geplanten Zeit aus, holt die App das Backup zwei Minuten nach dem Start nach. Das geschieht einmal, auch wenn mehrere Zeiten verpasst wurden.';

  it('keeps the language in the cached answer when catching up is switched', async () => {
    // The row marks the language the page shows: the page speaks English here, as the server says.
    document.documentElement.dataset.ubLang = 'en';
    vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: true, language: 'en' });
    vi.mocked(saveGeneralSettings).mockResolvedValue();
    render(<Settings />);
    const catchUp = await within(bodyOf('zeitplan')).findByRole('switch', { name: 'Verpasste Backups nachholen' });
    await userEvent.click(catchUp);
    // Only its own field goes out; the row Sprache still shows the stored language.
    expect(saveGeneralSettings).toHaveBeenCalledWith({ catchUpMissed: false });
    await waitFor(() => expect(catchUp).toHaveAttribute('aria-checked', 'false'));
    expect(within(bodyOf('konto')).getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true');
  });

  describe('the row Sprache (Etappe 14)', () => {
    const row = () => within(bodyOf('konto')).getByRole('group', { name: 'Sprache' });

    it('shows the language the page speaks', async () => {
      document.documentElement.dataset.ubLang = 'en';
      vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: true, language: 'en' });
      render(<Settings />);
      await waitFor(() => expect(within(row()).getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true'));
      expect(within(row()).getByRole('button', { name: 'Deutsch' })).toHaveAttribute('aria-pressed', 'false');
      expect(within(bodyOf('konto')).getByText(/In dieser Sprache zeigt die App alles an/)).toBeInTheDocument();
    });

    it('sends only the language, locks the choice while it sends, and loads the page again', async () => {
      const send = pending<void>();
      vi.mocked(saveGeneralSettings).mockReturnValue(send.promise);
      const reloadPage = vi.fn();
      render(<Settings reloadPage={reloadPage} />);
      const english = within(row()).getByRole('button', { name: 'English' });
      await waitFor(() => expect(english).toBeEnabled());
      await userEvent.click(english);
      expect(saveGeneralSettings).toHaveBeenCalledWith({ language: 'en' });
      expect(within(row()).getByRole('button', { name: 'Deutsch' })).toBeDisabled();
      expect(english).toBeDisabled();
      expect(reloadPage).not.toHaveBeenCalled();
      await act(async () => send.settle(undefined));
      expect(reloadPage).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the language already chosen is chosen again', async () => {
      render(<Settings reloadPage={vi.fn()} />);
      const german = within(row()).getByRole('button', { name: 'Deutsch' });
      await waitFor(() => expect(german).toBeEnabled());
      await userEvent.click(german);
      expect(saveGeneralSettings).not.toHaveBeenCalled();
    });

    it('marks the language the page shows, not the stored one', async () => {
      // The page is German (the default of the tests), the server already has English.
      vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: true, language: 'en' });
      render(<Settings reloadPage={vi.fn()} />);
      const english = within(row()).getByRole('button', { name: 'English' });
      await waitFor(() => expect(english).toBeEnabled());
      expect(english).toHaveAttribute('aria-pressed', 'false');
      expect(within(row()).getByRole('button', { name: 'Deutsch' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('loads the page again, and saves nothing, when the stored language is chosen but the page shows another', async () => {
      vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: true, language: 'en' });
      const reloadPage = vi.fn();
      render(<Settings reloadPage={reloadPage} />);
      const english = within(row()).getByRole('button', { name: 'English' });
      await waitFor(() => expect(english).toBeEnabled());
      await userEvent.click(english);
      expect(saveGeneralSettings).not.toHaveBeenCalled();
      expect(reloadPage).toHaveBeenCalledTimes(1);
    });

    it('shows the text of a refusal and does not load the page again', async () => {
      vi.mocked(saveGeneralSettings).mockRejectedValue(new ApiFailure(0, 'network'));
      const reloadPage = vi.fn();
      render(<Settings reloadPage={reloadPage} />);
      const english = within(row()).getByRole('button', { name: 'English' });
      await waitFor(() => expect(english).toBeEnabled());
      await userEvent.click(english);
      expect(await within(bodyOf('konto')).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
      expect(reloadPage).not.toHaveBeenCalled();
      expect(within(row()).getByRole('button', { name: 'Deutsch' })).toHaveAttribute('aria-pressed', 'true');
      expect(english).toBeEnabled();
    });
  });

  it('switches catching up off at once', async () => {
    vi.mocked(saveGeneralSettings).mockResolvedValue();
    render(<Settings />);
    const general = within(bodyOf('zeitplan'));
    const catchUp = await general.findByRole('switch', { name: 'Verpasste Backups nachholen' });
    expect(catchUp).toHaveAttribute('aria-checked', 'true');
    // The sentence explains the switch.
    expect(catchUp).toHaveAccessibleDescription(CATCH_UP_TEXT);
    await userEvent.click(catchUp);
    expect(saveGeneralSettings).toHaveBeenCalledWith({ catchUpMissed: false });
    await waitFor(() => expect(catchUp).toHaveAttribute('aria-checked', 'false'));
    expect(general.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('springs back and says why when the switch could not be saved', async () => {
    let fail: (reason: unknown) => void = () => undefined;
    vi.mocked(saveGeneralSettings).mockReturnValue(new Promise<void>((_resolve, reject) => { fail = reject; }));
    render(<Settings />);
    const general = within(bodyOf('zeitplan'));
    const catchUp = await general.findByRole('switch', { name: 'Verpasste Backups nachholen' });
    await userEvent.click(catchUp);
    expect(saveGeneralSettings).toHaveBeenCalledWith({ catchUpMissed: false });
    // While it is sent it shows what was asked for.
    expect(catchUp).toHaveAttribute('aria-checked', 'false');
    await act(async () => fail(new ApiFailure(0, 'network')));
    expect(await general.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(catchUp).toHaveAttribute('aria-checked', 'true');
    // The reason belongs to the switch, before the sentence that explains it.
    expect(catchUp).toHaveAccessibleDescription(`Der Server antwortet nicht. Läuft der Container? ${CATCH_UP_TEXT}`);
  });

  it('explains a setting that could not be loaded and tries again', async () => {
    vi.mocked(getGeneralSettings).mockRejectedValueOnce(new ApiFailure(0, 'network')).mockResolvedValue({ catchUpMissed: false, language: 'de' });
    render(<Settings />);
    const general = within(bodyOf('zeitplan'));
    const alert = await general.findByRole('alert');
    expect(alert).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    expect(await general.findByRole('switch', { name: 'Verpasste Backups nachholen' })).toHaveAttribute('aria-checked', 'false');
  });
});

describe('Settings: targets', () => {
  // Etappe 8 (Design 2.7, P2): the body of the dialog is task 3's; here its button and its opening.
  it('Zugang ändern stands at storagebox, sftp, nas and s3, not at local, usb, onedrive and gdrive, and opens the dialog of that target', async () => {
    const kinds = ['local', 'usb', 'nas', 'storagebox', 'sftp', 'onedrive', 'gdrive', 's3'] as const;
    const withAccess: readonly string[] = ['nas', 'storagebox', 'sftp', 's3'];
    vi.mocked(getTargets).mockResolvedValue(kinds.map((kind, i) => target({
      id: `t${i}`, name: `Ziel ${kind}`, kind,
      takesUploadLimit: !['local', 'usb', 'nas'].includes(kind),
      user: ['nas', 'storagebox', 'sftp'].includes(kind) ? 'nutzer' : null,
      ...(kind === 'onedrive' || kind === 'gdrive' ? { signin: 'ok' as const } : {}),
    })));
    render(<Settings />);
    for (const kind of kinds) {
      const button = within(await rowOf(`Ziel ${kind}`)).queryByRole('button', { name: 'Zugang ändern' });
      if (withAccess.includes(kind)) expect(button, kind).toBeInTheDocument();
      else expect(button, kind).not.toBeInTheDocument();
    }
    const nas = within(await rowOf('Ziel nas')).getByRole('button', { name: 'Zugang ändern' });
    await userEvent.click(nas);
    const dialog = screen.getByRole('dialog', { name: 'Zugang zu Ziel nas ändern' });
    expect(within(dialog).getByText(t.settings.targets.access.intro)).toBeVisible();
    // Closed, the focus is back on its button; another card opens the dialog of its own target.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(nas).toHaveFocus();
    await userEvent.click(within(await rowOf('Ziel s3')).getByRole('button', { name: 'Zugang ändern' }));
    expect(screen.getByRole('dialog', { name: 'Zugang zu Ziel s3 ändern' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Zugang zu Ziel nas ändern' })).not.toBeInTheDocument();
  });

  it('lists the targets with place, space and state', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Lokale Platte', place: '/mnt/disk2/backup',
      usedBytes: 48_000_000_000, freeBytes: 1_200_000_000_000, reachable: true })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(row).toHaveTextContent('/mnt/disk2/backup');
    expect(row).toHaveTextContent('belegt 48 GB, frei 1,2 TB');
    expect(row).toHaveTextContent('erreichbar');
    expect(row).not.toHaveTextContent('nicht erreichbar');
    expect(within(row).getByText('erreichbar')).toHaveClass('st-state-ok');
  });

  it('shows the overall schedule above the targets and each target as in the owner\'s sketch', async () => {
    vi.mocked(getDefaultSchedule).mockResolvedValue({ schedule: { kind: 'daily', time: '03:00' } });
    vi.mocked(getTargets).mockResolvedValue([
      target({
        name: 'Lokale Platte', place: '/mnt/disk2/backup', effectiveSchedule: { kind: 'daily', time: '03:00' },
        ownRetentionItems: ['Dokumente'], usedBytes: 310_000_000_000, freeBytes: 1_200_000_000_000,
      }),
      target({
        id: 't2', name: 'Storage Box', kind: 'storagebox', place: 'u123456.your-storagebox.de/unraid-backup', takesUploadLimit: true,
        uploadLimitMbit: 20, schedule: { kind: 'weekdays', weekdays: [7], time: '04:00' },
        effectiveSchedule: { kind: 'weekdays', weekdays: [7], time: '04:00' }, ownRetentionItems: ['Dokumente'],
        usedBytes: 120_000_000_000, freeBytes: 880_000_000_000, usedBy: ['Dokumente', 'Fotos'],
      }),
    ]);
    render(<Settings />);
    const overall = (await screen.findByRole('heading', { level: 3, name: 'Gesamtzeitplan' })).closest('div')!;
    expect(overall).toHaveTextContent('täglich 03:00');
    expect(within(overall).getByRole('button', { name: 'ändern' })).toHaveAccessibleDescription('täglich 03:00');
    // The overall schedule stands in the band „Zeitplan“ now (T5.6), the targets in „Ziele“.
    const first = await rowOf('Lokale Platte');
    expect(bodyOf('zeitplan')).toContainElement(overall);
    expect(bodyOf('ziele')).toContainElement(first);

    expect(first).toHaveTextContent('Zeitplan wie Gesamtzeitplan: täglich 03:00');
    expect(first).toHaveTextContent('Aufbewahrung: 7 tägliche, 4 wöchentliche, 12 monatliche Stände');
    expect(first).toHaveTextContent('eigene Zahlen hat: Dokumente');
    expect(first).toHaveTextContent('belegt 310 GB, frei 1,2 TB');
    // A target in the house has no limit.
    expect(first).not.toHaveTextContent('Hochladen');
    // The schedule, the numbers (apart from it since 20.12.2026), and „Genutzt von: noch nichts“ (nothing ticks this
    // target in the fixture).
    expect(within(first).getAllByRole('button', { name: 'ändern' })).toHaveLength(3);

    const box = await rowOf('Storage Box');
    expect(box).toHaveTextContent('Zeitplan: sonntags 04:00');
    expect(box).not.toHaveTextContent('eigener:');
    expect(box).toHaveTextContent('Hochladen höchstens 20 Mbit/s');
    expect(box).toHaveTextContent('belegt 120 GB, frei 880 GB');
    expect(box).toHaveTextContent('Genutzt von: Dokumente, Fotos');
    const changes = within(box).getAllByRole('button', { name: 'ändern' });
    expect(changes.map((button) => button.getAttribute('aria-describedby') && document.getElementById(button.getAttribute('aria-describedby')!)?.textContent))
      .toEqual([
        'Zeitplan: sonntags 04:00',
        'Aufbewahrung: 7 tägliche, 4 wöchentliche, 12 monatliche Stände',
        'Hochladen höchstens 20\u00a0Mbit/s',
        'Genutzt von: Dokumente, Fotos',
      ]);
  });

  it('the card shows a line with ändern per kind with something of its own, none for the others', async () => {
    const SUNDAYS: Schedule = { kind: 'weekdays', weekdays: [7], time: '04:00' };
    const keeps = { daily: 4, weekly: 4, monthly: 6 };
    vi.mocked(getTargets).mockResolvedValue([
      target({
        kinds: {
          folders: kindLikeTarget(),
          docker: { ...kindLikeTarget(), schedule: SUNDAYS, effectiveSchedule: SUNDAYS, retention: keeps, effectiveRetention: keeps },
          vms: { ...kindLikeTarget(), retention: keeps, effectiveRetention: keeps },
        },
      }),
    ]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const line = within(row).getByText('Zeitplan für Docker: sonntags 04:00');
    expect(line).toBeVisible();
    const numbers = within(row).getByText('Aufbewahrung für Docker: 4 tägliche, 4 wöchentliche, 6 monatliche Stände');
    expect(numbers).toBeVisible();
    // A kind with only numbers of its own has no line of a schedule.
    expect(within(row).getByText('Aufbewahrung für VMs: 4 tägliche, 4 wöchentliche, 6 monatliche Stände')).toBeVisible();
    expect(within(row).queryByText(/^Zeitplan für VMs/)).toBeNull();
    expect(within(row).queryByText(/für Ordner:/)).toBeNull();
    // The lines of the schedule stand together, then the lines of the numbers.
    expect(line.compareDocumentPosition(within(row).getByText(/^Aufbewahrung: /)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Each line has its own „ändern": that of a schedule opens the window of the schedule, that of numbers the other one.
    const change = within(line.closest('.st-line') as HTMLElement).getByRole('button', { name: 'ändern' });
    expect(change).toHaveAccessibleDescription('Zeitplan für Docker: sonntags 04:00');
    await userEvent.click(change);
    expect(screen.getByRole('dialog', { name: 'Lokale Platte: Zeitplan' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(numbers.closest('.st-line') as HTMLElement).getByRole('button', { name: 'ändern' }));
    expect(screen.getByRole('dialog', { name: 'Lokale Platte: Aufbewahrung' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Lokale Platte: Zeitplan' })).not.toBeInTheDocument();
  });

  it('a card without anything of its own per kind has no line of a kind', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(within(row).queryByText(/^(Ordner|Docker|VMs):/)).toBeNull();
  });

  it('a kind whose schedule cannot be read says nicht lesbar, bitte neu einstellen', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({
        kinds: {
          folders: kindLikeTarget(),
          docker: kindLikeTarget(),
          vms: { ...kindLikeTarget(), schedule: { kind: 'monthly', day: 1, time: '05:00' }, effectiveSchedule: null },
        },
      }),
    ]);
    render(<Settings />);
    expect(within(await rowOf('Lokale Platte')).getByText('Zeitplan für VMs: nicht lesbar, bitte neu einstellen')).toBeVisible();
  });

  it('shows no limit for a target in the house', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(row).not.toHaveTextContent('Hochladen');
    expect(within(row).queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
  });

  it('says that a target over the internet has no limit', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, uploadLimitMbit: null })]);
    render(<Settings />);
    expect(await rowOf('Storage Box')).toHaveTextContent('Hochladen ohne Grenze');
  });

  it('says what it does not know and names the folders with older states', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ usedBytes: null, freeBytes: null, olderStatesOf: ['Fotos'] })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(row).toHaveTextContent(`belegt ${DASH}, frei: unbekannt`);
    expect(row).toHaveTextContent('Ältere Stände von: Fotos');
    expect(row).toHaveTextContent('Genutzt von: noch nichts');
    expect(row).not.toHaveTextContent('eigene Zahlen');
  });

  it('marks a target that cannot be reached', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ reachable: false, usedBytes: 48_000_000_000 })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(row).toHaveTextContent('nicht erreichbar');
    expect(within(row).getByText('nicht erreichbar')).toHaveClass('st-state-error');
  });

  it("targets with an error come first, then those with a warning, then the rest in the server's order", async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Alpha' }),
      target({ id: 'b', name: 'Beta', kind: 'usb', reachable: false }),
      target({ id: 'c', name: 'Gamma', reachable: false }),
      target({ id: 'd', name: 'Delta' }),
      target({ id: 'e', name: 'Epsilon', kind: 'onedrive', signin: 'expired', reachable: false }),
    ]);
    render(<Settings />);
    await rowOf('Alpha');
    const names = within(cardList()).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
    expect(names).toEqual(['Gamma', 'Epsilon', 'Beta', 'Alpha', 'Delta']);
  });

  it('the card of a target with an error carries st-target-error and its box of what to do', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Alpha' }),
      target({ id: 'c', name: 'Gamma', reachable: false }),
      target({ id: 'b', name: 'Beta', kind: 'usb', reachable: false }),
    ]);
    render(<Settings />);
    const broken = await rowOf('Gamma');
    expect(broken).toHaveClass('st-target', 'st-target-error');
    expect(broken.querySelector('.todo.todo-error')).not.toBeNull();
    expect(within(broken).getByText(t.log.steps.target_unreachable)).toHaveClass('todo-text');
    // A warning and a target in order have no such box and no such edge.
    for (const name of ['Beta', 'Alpha']) {
      const row = await rowOf(name);
      expect(row).not.toHaveClass('st-target-error');
      expect(row.querySelector('.todo')).toBeNull();
    }
  });

  it('puts the button that helps into the box of an expired sign-in, and only there', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'od1', name: 'OneDrive', kind: 'onedrive', signin: 'expired', reachable: false, takesUploadLimit: true, place: 'OneDrive/Unraid-Backup' }),
    ]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    const box = row.querySelector('.todo') as HTMLElement;
    expect(within(box).getByText(t.overview.reasons.signinExpired('OneDrive'))).toBeInTheDocument();
    expect(within(box).getByRole('button', { name: 'Neu anmelden' })).toHaveClass('sb-btn-main');
    expect(within(row).getAllByRole('button', { name: 'Neu anmelden' })).toHaveLength(1);
  });

  it('keeps the focus in the card when „Verbindung testen" in its box finds the target again: on its heading', async () => {
    const down = target({ id: 'n1', name: 'NAS', kind: 'nas', reachable: false, takesUploadLimit: true, totalBytes: 5e9, freeBytes: 4e9 });
    vi.mocked(getTargets).mockResolvedValueOnce([target({ id: 'a', name: 'Alpha' }), down]);
    render(<Settings />);
    const row = await rowOf('NAS');
    const box = row.querySelector('.todo') as HTMLElement;
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Alpha' }), { ...down, reachable: true }]);
    await userEvent.click(within(box).getByRole('button', { name: 'Verbindung testen' }));
    // The box is gone with its button, the card has moved down; the focus stands on the card's heading.
    await waitFor(() => expect(row.querySelector('.todo')).toBeNull());
    const heading = within(row).getByRole('heading', { level: 3, name: 'NAS' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(within(row).getByRole('status')).toHaveTextContent(/^Verbunden\./);
  });

  it('says under the list what the word belegt counts', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    await rowOf('Lokale Platte');
    const note = within(bodyOf('ziele')).getByText(
      '\u201eBelegt\u201c zählt, was die vorhandenen Stände brauchen. Den Platz entfernter und gelöschter Stände gibt das Aufräumen frei.',
    );
    // Behind „Mehr dazu“ right under the cards now (T5.7).
    const more = note.closest('details')!;
    expect(more).toHaveClass('more');
    expect(within(more).getByText('Mehr dazu')).toBeInTheDocument();
    expect(cardList().nextElementSibling).toBe(more);
  });

  it('shows a long place whole, one piece per folder with a break chance after each separator', async () => {
    const deep = '/mnt/disk2/Backups/Server-Sicherung/unraid';
    vi.mocked(getTargets).mockResolvedValue([target({ place: deep })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const folder = within(row).getByText((_content, element) => element?.classList.contains('st-place') === true && element.textContent === deep);
    expect(folder.textContent).toBe(deep);
    expect(folder.querySelectorAll('wbr')).toHaveLength(5);
    // \u201eServer-Sicherung/" is one piece: it moves to the next line whole, the hyphen does not split it.
    const pieces = [...folder.querySelectorAll('.path-piece')].map((piece) => piece.textContent);
    expect(pieces).toEqual(['/', 'mnt/', 'disk2/', 'Backups/', 'Server-Sicherung/', 'unraid']);
  });

  it('shows a Windows place in pieces as well', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ place: 'C:\\Temp\\ub-demo\\mnt\\ziel' })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const pieces = [...row.querySelectorAll('.st-place .path-piece')].map((piece) => piece.textContent);
    expect(pieces).toEqual(['C:\\', 'Temp\\', 'ub-demo\\', 'mnt\\', 'ziel']);
  });

  it('tests the connection of a target over the internet and says the result in words', async () => {
    const box = target({ id: 't2', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true });
    vi.mocked(getTargets).mockResolvedValueOnce([target(), box]);
    render(<Settings />);
    // Only the target over the internet has the button.
    expect(within(await rowOf('Lokale Platte')).queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    const row = await rowOf('Storage Box');
    expect(getTargets).toHaveBeenCalledTimes(1);

    const answer = pending<TargetView[]>();
    vi.mocked(getTargets).mockReturnValueOnce(answer.promise);
    const button = within(row).getByRole('button', { name: 'Verbindung testen' });
    await userEvent.click(button);
    expect(getTargets).toHaveBeenCalledTimes(2);
    // Locked until the answer comes.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(within(row).getByRole('status')).toHaveTextContent('Verbindung wird geprüft …');
    await userEvent.click(button);
    expect(getTargets).toHaveBeenCalledTimes(2);
    await act(async () => answer.settle([target(), { ...box, reachable: true, totalBytes: 1e12, freeBytes: 8.2e11 }]));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. 1 TB, davon 820 GB frei.'));
    expect(button).not.toHaveAttribute('aria-disabled');

    // Reachable, yet the server names no space.
    vi.mocked(getTargets).mockResolvedValueOnce([target(), { ...box, reachable: true, totalBytes: null, freeBytes: null }]);
    await userEvent.click(button);
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. Freien Platz meldet der Server nicht.'));

    // Not reachable.
    vi.mocked(getTargets).mockResolvedValueOnce([target(), { ...box, reachable: false }]);
    await userEvent.click(button);
    await waitFor(() =>
      expect(within(row).getByRole('status')).toHaveTextContent(
        'Keine Verbindung. Prüf die Verbindung und ob der Zugang von außen eingeschaltet ist.',
      ),
    );
    expect(within(row).getByText('nicht erreichbar')).toBeInTheDocument();
  });

  it('says why a connection test could not be made', async () => {
    vi.mocked(getTargets).mockResolvedValueOnce([target({ name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true })]);
    render(<Settings />);
    const row = await rowOf('Storage Box');
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?'));
  });

  it('shows the public key of a target over SFTP with a key, and only of that', async () => {
    vi.mocked(getPublicKey).mockResolvedValue({ publicKey: 'ssh-ed25519 AAAAC3Nza-test' });
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Mein Server', kind: 'sftp', auth: 'key', takesUploadLimit: true }),
      target({ id: 'b', name: 'Anderer Server', kind: 'sftp', auth: 'password', takesUploadLimit: true }),
      target({ id: 'c', name: 'Box', kind: 'storagebox', auth: 'key', takesUploadLimit: true }),
    ]);
    render(<Settings />);
    const row = await rowOf('Mein Server');
    expect(within(await rowOf('Anderer Server')).queryByRole('button', { name: 'Öffentlichen Schlüssel anzeigen' })).not.toBeInTheDocument();
    expect(within(await rowOf('Box')).queryByRole('button', { name: 'Öffentlichen Schlüssel anzeigen' })).not.toBeInTheDocument();
    const button = within(row).getByRole('button', { name: 'Öffentlichen Schlüssel anzeigen' });
    await userEvent.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Mein Server: öffentlicher Schlüssel' });
    expect(await within(dialog).findByText('ssh-ed25519 AAAAC3Nza-test')).toBeInTheDocument();
    expect(getPublicKey).toHaveBeenCalledWith('a');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it('names the folders with older states when removing a target', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ olderStatesOf: ['Fotos', 'Musik'] })]);
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Entfernen' }));
    expect(
      within(screen.getByRole('dialog')).getByText(
        'Ältere Stände von Fotos, Musik liegen in diesem Ziel. Danach zeigt die App diese Stände nicht mehr an.',
      ),
    ).toBeInTheDocument();
  });

  it('a target that fits its source says Passt zu', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ copyFit: [{ sourceName: 'Lokale Platte', fits: true }] })]);
    render(<Settings />);
    expect(within(await rowOf('Lokale Platte')).getByText(t.copy.fits.yes('Lokale Platte'))).toBeInTheDocument();
    expect(within(await rowOf('Lokale Platte')).getByText(/^Passt zu Lokale Platte/)).toBeInTheDocument();
  });

  it('one that does not fit says Passt nicht zu and that only a new target changes it', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ copyFit: [{ sourceName: 'Storage Box', fits: false }] })]);
    render(<Settings />);
    const line = within(await rowOf('Lokale Platte')).getByText(/^Passt nicht zu Storage Box/);
    expect(line).toHaveTextContent('Ändern lässt sich das nur, indem du das Ziel neu anlegst');
  });

  it('an unknown fit says the next check tells', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ copyFit: [{ sourceName: 'Storage Box', fits: null }] })]);
    render(<Settings />);
    expect(
      within(await rowOf('Lokale Platte')).getByText('Ob es zu Storage Box passt, weiß die App nach der nächsten Prüfung.'),
    ).toBeInTheDocument();
  });

  it('a target without copies shows no such line', async () => {
    vi.mocked(getTargets).mockResolvedValue([target(), target({ id: 'zwei', name: 'Zweite Platte', copyFit: [] })]);
    render(<Settings />);
    await rowOf('Lokale Platte');
    expect(screen.queryByText(/^Passt (nicht )?zu /)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Ob es zu /)).not.toBeInTheDocument();
  });

  it('opens the dialog of the rhythm and the limit from the lines of a target, and the overall schedule from its line', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, uploadLimitMbit: 20 })]);
    render(<Settings />);
    const row = await rowOf('Storage Box');
    const [when, keeps, limit] = within(row).getAllByRole('button', { name: 'ändern' }) as [HTMLElement, HTMLElement, HTMLElement];
    await userEvent.click(when);
    expect(screen.getByRole('dialog', { name: 'Storage Box: Zeitplan' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(when).toHaveFocus();
    // The numbers have a line, a button and a window of their own.
    expect(keeps).toHaveAccessibleDescription('Aufbewahrung: 7 tägliche, 4 wöchentliche, 12 monatliche Stände');
    await userEvent.click(keeps);
    expect(screen.getByRole('dialog', { name: 'Storage Box: Aufbewahrung' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(keeps).toHaveFocus();
    await userEvent.click(limit);
    expect(screen.getByRole('dialog', { name: 'Storage Box: Hochladen höchstens' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(limit).toHaveFocus();
    const overallButton = within((await screen.findByRole('heading', { level: 3, name: 'Gesamtzeitplan' })).closest('div')!).getByRole('button', { name: 'ändern' });
    await userEvent.click(overallButton);
    expect(screen.getByRole('dialog', { name: 'Gesamtzeitplan' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(overallButton).toHaveFocus();
  });

  it('asks the targets again after the limit was saved', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, uploadLimitMbit: 20 })]);
    vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: false });
    render(<Settings />);
    const row = await rowOf('Storage Box');
    // The third „ändern“: after the schedule and the numbers.
    await userEvent.click(within(row).getAllByRole('button', { name: 'ändern' })[2]!);
    const dialog = screen.getByRole('dialog', { name: 'Storage Box: Hochladen höchstens' });
    const field = within(dialog).getByRole('textbox');
    await userEvent.clear(field);
    await userEvent.type(field, '40');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(patchTarget).toHaveBeenCalledWith('t1', { uploadLimitMbit: 40 });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(getTargets).toHaveBeenCalledTimes(2);
  });

  it('says when there is no target yet', async () => {
    render(<Settings />);
    expect(await within(bodyOf('ziele')).findByText('Noch kein Ziel.')).toBeInTheDocument();
    expect(within(bodyOf('ziele')).queryByRole('list')).not.toBeInTheDocument();
  });

  it('says that the list is loading', () => {
    vi.mocked(getTargets).mockReturnValue(new Promise(() => undefined));
    render(<Settings />);
    // The list's own line (the status line of the Google access below says so too while it loads, M6).
    expect(within(bodyOf('ziele')).getByText('Lädt …', { selector: '.st-note:not([role="status"])' })).toBeInTheDocument();
  });

  it('explains a list that could not be loaded and tries again', async () => {
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(0, 'network')).mockResolvedValue([target()]);
    render(<Settings />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByRole('heading', { level: 3, name: 'Lokale Platte' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not ask for the targets again when the window gets focus', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    await rowOf('Lokale Platte');
    try {
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(getTargets).toHaveBeenCalledTimes(1);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('adds a target through the dialog and reloads the list', async () => {
    const added = target({ id: 't2', name: 'Lokale Platte', place: '/mnt/ziel' });
    const reload = pending<TargetView[]>();
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockReturnValueOnce(reload.promise);
    vi.mocked(addTarget).mockResolvedValue(added);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    client.setQueryData(['overview'], { loaded: true });

    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ordner wählen' }));
    const picker = screen.getByRole('dialog', { name: 'Ordner wählen' });
    await userEvent.click(await within(picker).findByRole('button', { name: 'ziel' }));
    await within(picker).findByText('Keine Unterordner.');
    await userEvent.click(within(picker).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));

    expect(addTarget).toHaveBeenCalledWith('Lokale Platte', '/mnt/ziel');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Ziel hinzufügen' })).toHaveFocus();
    // The new target stands in the list at once, while the list is asked for again.
    expect(await rowOf('Lokale Platte')).toHaveTextContent('/mnt/ziel');
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    await act(async () => reload.settle([added]));
    expect(await rowOf('Lokale Platte')).toHaveTextContent('/mnt/ziel');
    expect(within(cardList()).getAllByRole('listitem')).toHaveLength(1);
  });

  /** The page with one target; the second is added through the local form. */
  async function addSecondTarget(): Promise<void> {
    const first = target({ id: 't1', name: 'Erstes Ziel' });
    const added = target({ id: 't2', name: 'Lokale Platte', place: '/mnt/ziel' });
    vi.mocked(getTargets).mockResolvedValueOnce([first]).mockResolvedValue([first, added]);
    vi.mocked(addTarget).mockResolvedValue(added);
    render(<Settings />);
    await rowOf('Erstes Ziel');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ordner wählen' }));
    const picker = screen.getByRole('dialog', { name: 'Ordner wählen' });
    await userEvent.click(await within(picker).findByRole('button', { name: 'ziel' }));
    await within(picker).findByText('Keine Unterordner.');
    await userEvent.click(within(picker).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
  }

  const withFolder = () => ({
    ...demoFixture,
    areas: demoFixture.areas.map((area) =>
      area.kind === 'folders' ? { ...area, items: [folderItem({ id: 'f1', name: 'Dokumente', targetIds: ['t1'] })] } : area,
    ),
  });

  it('after Ziel anlegen with more than one target and at least one entry the dialog Was soll nach … opens; after the first target not', async () => {
    vi.mocked(getOverview).mockResolvedValue(withFolder());
    await addSecondTarget();
    const entries = await screen.findByRole('dialog', { name: 'Was soll nach Lokale Platte?' });
    expect(within(entries).getByRole('checkbox', { name: 'Alle Ordner (1)' })).not.toBeChecked();
    cleanup();
    client.clear();
    vi.mocked(getOverview).mockClear();
    // The first target: the app ticks everything itself, so nothing is asked and the overview is not even loaded.
    const added = target({ id: 't1', name: 'Lokale Platte', place: '/mnt/ziel' });
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockResolvedValue([added]);
    vi.mocked(addTarget).mockResolvedValue(added);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ordner wählen' }));
    const picker = screen.getByRole('dialog', { name: 'Ordner wählen' });
    await userEvent.click(await within(picker).findByRole('button', { name: 'ziel' }));
    await within(picker).findByText('Keine Unterordner.');
    await userEvent.click(within(picker).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(getOverview).not.toHaveBeenCalled();
  });

  it('with a second target but no entry at all the dialog does not open', async () => {
    vi.mocked(getOverview).mockResolvedValue({ ...demoFixture, areas: demoFixture.areas.map((area) => ({ ...area, items: [] })) });
    await addSecondTarget();
    await waitFor(() => expect(getOverview).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('Später in the dialog changes nothing; Übernehmen sends the target for the ticked folder only', async () => {
    vi.mocked(getOverview).mockResolvedValue(withFolder());
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 1, unchanged: 0, skipped: [], working: false });
    await addSecondTarget();
    const entries = await screen.findByRole('dialog', { name: 'Was soll nach Lokale Platte?' });
    await userEvent.click(within(entries).getByRole('checkbox', { name: 'Alle Ordner (1)' }));
    await userEvent.click(within(entries).getByRole('button', { name: 'Übernehmen' }));
    await waitFor(() => expect(within(entries).getByRole('status')).toHaveTextContent('1 Eintrag geändert.'));
    expect(bulkEntries).toHaveBeenCalledWith({ changes: [{ entry: { kind: 'folders', id: 'f1' }, addTargetIds: ['t2'] }] });
    await userEvent.click(within(entries).getByRole('button', { name: 'Fertig' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a target nothing uses yet says Genutzt von: noch nichts with ändern, and ändern opens the window', async () => {
    vi.mocked(getOverview).mockResolvedValue(withFolder());
    vi.mocked(getTargets).mockResolvedValue([target({ id: 't1', name: 'Erstes Ziel', usedBy: [] })]);
    render(<Settings />);
    const row = await rowOf('Erstes Ziel');
    expect(within(row).getByText('Genutzt von: noch nichts')).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: 'ändern', description: 'Genutzt von: noch nichts' }));
    expect(await screen.findByRole('dialog', { name: 'Was soll nach Erstes Ziel?' })).toBeInTheDocument();
  });

  it('ändern beside Genutzt von opens the same dialog', async () => {
    vi.mocked(getOverview).mockResolvedValue(withFolder());
    vi.mocked(getTargets).mockResolvedValue([target({ id: 't1', name: 'Erstes Ziel', usedBy: ['Dokumente'] })]);
    render(<Settings />);
    const row = await rowOf('Erstes Ziel');
    const line = within(row).getByText('Genutzt von: Dokumente');
    await userEvent.click(within(row).getByRole('button', { name: 'ändern', description: 'Genutzt von: Dokumente' }));
    expect(line).toBeInTheDocument();
    const entries = await screen.findByRole('dialog', { name: 'Was soll nach Erstes Ziel?' });
    expect(await within(entries).findByRole('checkbox', { name: 'Alle Ordner (1)' })).toBeChecked();
    await userEvent.click(within(entries).getByRole('button', { name: 'Später' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(bulkEntries).not.toHaveBeenCalled();
  });

  it('removes a target after asking', async () => {
    // Asking for the list again takes its time: the row must go before that answer comes.
    const reload = pending<TargetView[]>();
    vi.mocked(getTargets).mockResolvedValueOnce([target()]).mockReturnValueOnce(reload.promise);
    vi.mocked(removeTarget).mockResolvedValue(undefined);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    client.setQueryData(['overview'], { loaded: true });

    await userEvent.click(within(row).getByRole('button', { name: 'Entfernen' }));
    const dialog = screen.getByRole('dialog', { name: '\u201eLokale Platte\u201c entfernen?' });
    expect(dialog).toHaveTextContent('Das Ziel verschwindet aus der App. Die Backups in dem Ordner bleiben liegen.');
    expect(removeTarget).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));

    expect(removeTarget).toHaveBeenCalledWith('t1');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Lokale Platte')).not.toBeInTheDocument();
    // Its button is gone with the row, so focus goes to the page.
    expect(screen.getByRole('main')).toHaveFocus();
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(within(bodyOf('ziele')).getByText('Noch kein Ziel.')).toBeInTheDocument();
    await act(async () => reload.settle([]));
    expect(within(bodyOf('ziele')).getByText('Noch kein Ziel.')).toBeInTheDocument();
  });

  it('leaves the target when the question is cancelled, and focus on its button', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const button = within(row).getByRole('button', { name: 'Entfernen' });
    await userEvent.click(button);
    // Not disabled while its dialog is open, so focus can come back to it.
    expect(button).toBeEnabled();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(removeTarget).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
    expect(row).toBeInTheDocument();
  });

  it('locks the button in the question while the target is removed', async () => {
    const request = pending<void>();
    vi.mocked(getTargets).mockResolvedValueOnce([target()]).mockResolvedValue([]);
    vi.mocked(removeTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Entfernen' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));
    expect(within(dialog).getByRole('button', { name: 'Entfernen' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));
    expect(removeTarget).toHaveBeenCalledTimes(1);
    await act(async () => request.settle());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the question open when the target has come into use, and brings the list up to date', async () => {
    let refuse: (failure: ApiFailure) => void = () => undefined;
    vi.mocked(getTargets).mockResolvedValueOnce([target()]).mockResolvedValue([target({ inUse: true })]);
    vi.mocked(removeTarget).mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        refuse = reject;
      }),
    );
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Entfernen' }));
    client.setQueryData(['overview'], { loaded: true });
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));
    // A browser moves focus away from a button that becomes disabled (Chrome to <body>); jsdom does not.
    act(() => (document.activeElement as HTMLElement).blur());
    await act(async () => refuse(new ApiFailure(409, 'target_in_use')));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Dieses Ziel wird noch verwendet.');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Entfernen' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: 'Entfernen' })).toHaveFocus();
    // Behind the question the row now says why it stays.
    const row = await rowOf('Lokale Platte');
    await waitFor(() => expect(row).toHaveTextContent('wird verwendet'));
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('counts a target that is gone already as removed', async () => {
    const reload = pending<TargetView[]>();
    vi.mocked(getTargets).mockResolvedValueOnce([target()]).mockReturnValueOnce(reload.promise);
    vi.mocked(removeTarget).mockRejectedValue(new ApiFailure(404, 'not_found'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Entfernen' }));
    client.setQueryData(['overview'], { loaded: true });
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Entfernen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Lokale Platte')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveFocus();
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    await act(async () => reload.settle([]));
    expect(within(bodyOf('ziele')).getByText('Noch kein Ziel.')).toBeInTheDocument();
  });

  it('keeps the question open after any other failure, without asking for the list again', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    vi.mocked(removeTarget).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Entfernen' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entfernen' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(getTargets).toHaveBeenCalledTimes(1);
  });

  it('loads the session again when removing finds it ended', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    vi.mocked(removeTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Entfernen' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Entfernen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Du bist nicht mehr angemeldet.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps a target that is in use', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ inUse: true })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const button = within(row).getByRole('button', { name: 'Entfernen' });
    expect(button).toBeDisabled();
    expect(row).toHaveTextContent('wird verwendet');
    expect(button).toHaveAccessibleDescription('wird verwendet');
  });

  it('says nothing about use for a target that is free to remove', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ inUse: false })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(row).not.toHaveTextContent('wird verwendet');
    expect(within(row).getByRole('button', { name: 'Entfernen' })).not.toHaveAccessibleDescription();
  });
});

describe('Settings: cleaning up a target', () => {
  const PRUNE_TEXT =
    'Aufräumen gibt Speicherplatz frei, den entfernte und gelöschte Stände noch belegen. Sind nur wenige Stände entfernt worden, wird dabei oft noch nichts frei. Nach einem Backup räumt die App von selbst auf, wenn das letzte Aufräumen etwa eine Woche her ist. Meist dauert es wenige Minuten, bei einem großen Ziel kann es eine Stunde oder länger dauern. So lange warten alle Backups, und das Aufräumen lässt sich nicht abbrechen. Ob es geklappt hat, steht danach im Protokoll.';
  const BUSY = 'Gerade läuft oder wartet ein Backup, ein Zurückholen, ein Löschen oder ein Aufräumen. Warte, bis es fertig ist, und versuch es dann noch einmal.';
  const pruneDialog = () => screen.getByRole('dialog', { name: '\u201eLokale Platte\u201c jetzt aufräumen?' });

  beforeEach(() => {
    // Only the clock is fake, so the requests still settle.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0));
    vi.mocked(getTargets).mockResolvedValue([target({ lastPrunedAt: new Date(2026, 11, 1, 3, 5).toISOString() })]);
    vi.mocked(pruneTarget).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows when a target was cleaned up and cleans it up on request', async () => {
    const user = userEvent;
    render(<Settings />);
    expect(await screen.findByText('Aufgeräumt: heute 03:05')).toBeInTheDocument();
    client.setQueryData(['overview'], { loaded: true });
    await user.click(screen.getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = screen.getByRole('dialog', { name: '\u201eLokale Platte\u201c jetzt aufräumen?' });
    expect(within(dialog).getByText(/kann es eine Stunde oder länger dauern/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    // Without the confirmation that states may be missing.
    expect(pruneTarget).toHaveBeenCalledExactlyOnceWith('t1');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // The targets and the overview are asked for again; focus goes back to the button in the row.
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    expect(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' })).toHaveFocus();
  });

  it('says when the target was cleaned up last, in a line after the space', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ freeBytes: 1_200_000_000_000, lastPrunedAt: new Date(2026, 10, 24, 3, 5).toISOString() }),
    ]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const line = within(row).getByText('Aufgeräumt: 24.11. 03:05');
    // After the space and the line of who uses the target.
    expect(line.closest('.st-line')?.previousElementSibling).toHaveTextContent('Genutzt von');
    expect(line.closest('.st-line')?.previousElementSibling?.previousElementSibling).toHaveTextContent('belegt');
  });

  it('says never for a target that was never cleaned up', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ lastPrunedAt: null })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(within(row).getByText('Aufgeräumt: noch nie')).toBeInTheDocument();
  });

  it('says that a target is being cleaned up while a run does it', async () => {
    streamRun = {
      id: 'r1', itemName: null, itemIndex: 1, itemCount: 1, percent: null, waiting: 0,
      cleanUpTarget: { id: 't1', name: 'Lokale Platte', startedAt: '2026-12-01T11:50:00' },
    };
    vi.mocked(getTargets).mockResolvedValue([
      target({ lastPrunedAt: new Date(2026, 11, 1, 3, 5).toISOString() }),
      target({ id: 't2', name: 'USB-Platte', place: '/mnt/disks/usb' }),
    ]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(within(row).getByText('Aufgeräumt: wird aufgeräumt …')).toBeInTheDocument();
    expect(row).not.toHaveTextContent('heute 03:05');
    // Only the target that is being cleaned up.
    expect(within(await rowOf('USB-Platte')).getByText('Aufgeräumt: noch nie')).toBeInTheDocument();
  });

  it('says nothing about a clean-up while a run only backs up', async () => {
    streamRun = { id: 'r1', itemName: 'Dokumente', itemIndex: 1, itemCount: 2, percent: 0.4, waiting: 0 };
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(within(row).getByText('Aufgeräumt: heute 03:05')).toBeInTheDocument();
  });

  it('explains what cleaning up does before it starts, and sends nothing when cancelled', async () => {
    render(<Settings />);
    const button = within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' });
    await userEvent.click(button);
    const dialog = pruneDialog();
    expect(within(dialog).getByText(PRUNE_TEXT)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(pruneTarget).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
  });

  it('says of a target over the internet that only its own scheduled backup cleans it up by itself', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ id: 't2', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true })]);
    render(<Settings />);
    await userEvent.click(within(await rowOf('Storage Box')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = screen.getByRole('dialog', { name: '\u201eStorage Box\u201c jetzt aufräumen?' });
    expect(
      within(dialog).getByText(
        PRUNE_TEXT.replace(
          'Nach einem Backup räumt die App von selbst auf, wenn',
          'In seinem geplanten Backup räumt die App dieses Ziel von selbst auf, wenn',
        ),
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(PRUNE_TEXT)).not.toBeInTheDocument();
  });

  it('stands before \u201eEntfernen\u201c in the row', async () => {
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const names = within(row)
      .getAllByRole('button')
      .map((button) => button.textContent)
      .filter((name) => name !== 'ändern');
    expect(names).toEqual(['Jetzt aufräumen', 'Entfernen']);
  });

  it('puts the note that a target is in use with the button it explains, not with the clean-up', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ inUse: true })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    const note = within(row).getByText('wird verwendet');
    const remove = within(row).getByRole('button', { name: 'Entfernen' });
    expect(note.parentElement).toContainElement(remove);
    expect(note.parentElement).not.toContainElement(within(row).getByRole('button', { name: 'Jetzt aufräumen' }));
    expect(remove).toHaveAccessibleDescription('wird verwendet');
    expect(within(row).getByRole('button', { name: 'Jetzt aufräumen' })).not.toHaveAccessibleDescription();
  });

  it('locks its button while the request runs and says that it starts', async () => {
    const request = pending<void>();
    vi.mocked(pruneTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = pruneDialog();
    const submit = within(dialog).getByRole('button', { name: 'Jetzt aufräumen' });
    await userEvent.click(submit);
    // Locked, yet it keeps the focus.
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    expect(submit).toHaveFocus();
    expect(within(dialog).getByRole('status')).toHaveTextContent('Aufräumen wird gestartet …');
    await userEvent.click(submit);
    expect(pruneTarget).toHaveBeenCalledTimes(1);
    await act(async () => request.settle());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the question open and says why when something else runs', async () => {
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(409, 'busy'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = pruneDialog();
    const submit = within(dialog).getByRole('button', { name: 'Jetzt aufräumen' });
    await userEvent.click(submit);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(BUSY);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(submit).not.toHaveAttribute('aria-disabled');
    expect(submit).toHaveFocus();
    expect(within(dialog).getByRole('status')).toBeEmptyDOMElement();
    expect(getTargets).toHaveBeenCalledTimes(1);
  });

  it('says that nothing was cleaned up when the target cannot be reached', async () => {
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(409, 'target_unreachable'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = pruneDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Das Ziel ist nicht erreichbar. Ist die Platte eingehängt? Es wurde nichts aufgeräumt.');
    expect(alert).not.toHaveTextContent('Der Ordner wurde nicht entfernt.');
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('says that the target did not answer in time, and that nothing was cleaned up', async () => {
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(409, 'target_timed_out'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = pruneDialog();
    const submit = within(dialog).getByRole('button', { name: 'Jetzt aufräumen' });
    await userEvent.click(submit);
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(
      'Das Ziel hat nicht rechtzeitig geantwortet. Prüf, ob die Platte eingehängt ist, und versuch es noch einmal. Es wurde nichts aufgeräumt.',
    );
    expect(alert).not.toHaveTextContent('Das Ziel ist nicht erreichbar.');
    expect(alert).not.toHaveTextContent('Der Ordner wurde nicht entfernt.');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(submit).not.toHaveAttribute('aria-disabled');
    expect(submit).toHaveTextContent('Jetzt aufräumen');
  });

  it.each([
    ['target_unreachable', 'Das Ziel ist nicht erreichbar. Prüf die Verbindung. Es wurde nichts aufgeräumt.'],
    ['target_timed_out', 'Das Ziel hat nicht rechtzeitig geantwortet. Prüf die Verbindung und versuch es noch einmal. Es wurde nichts aufgeräumt.'],
  ] as const)('tells a target over the internet to check the connection, not a disk (%s)', async (code, text) => {
    vi.mocked(getTargets).mockResolvedValue([target({ id: 't2', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true })]);
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(409, code));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Storage Box')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = screen.getByRole('dialog', { name: '\u201eStorage Box\u201c jetzt aufräumen?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent('Platte');
  });

  it('says that the app does not clean up for a while after an interrupted run', async () => {
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(409, 'clean_up_held'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = pruneDialog();
    const submit = within(dialog).getByRole('button', { name: 'Jetzt aufräumen' });
    await userEvent.click(submit);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Nach einem unterbrochenen Lauf räumt die App 40 Minuten lang nicht auf. Versuch es danach noch einmal.',
    );
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(submit).not.toHaveAttribute('aria-disabled');
  });

  describe('when states are missing at the target', () => {
    const MISSING =
      'Am Ziel fehlen Stände, die beim letzten Mal noch da waren. Fehlt eine Platte deines Servers, dann brich ab: Sonst löscht das Aufräumen endgültig, was diese Stände noch brauchen. Hast du die Stände selbst entfernt, kannst du trotzdem aufräumen.';

    it('warns and offers to clean up anyway, which asks the server once more with the confirmation', async () => {
      vi.mocked(pruneTarget).mockRejectedValueOnce(new ApiFailure(409, 'states_missing')).mockResolvedValueOnce(undefined);
      render(<Settings />);
      await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
      const dialog = pruneDialog();
      const submit = within(dialog).getByRole('button', { name: 'Jetzt aufräumen' });
      await userEvent.click(submit);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(MISSING);
      expect(pruneTarget).toHaveBeenNthCalledWith(1, 't1');
      expect(screen.getByRole('dialog')).toBe(dialog);
      // The same button, now with the other label, and the focus stays on it.
      expect(submit).toHaveTextContent('Trotzdem aufräumen');
      expect(submit).toHaveFocus();
      await waitFor(() => expect(submit).not.toHaveAttribute('aria-disabled'), { timeout: 2000 });
      expect(submit).toHaveFocus();
      await userEvent.click(submit);
      expect(pruneTarget).toHaveBeenNthCalledWith(2, 't1', { acceptMissing: true });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('waits a second before \u201eTrotzdem aufräumen\u201c can be pressed', async () => {
      vi.mocked(pruneTarget).mockRejectedValueOnce(new ApiFailure(409, 'states_missing')).mockResolvedValueOnce(undefined);
      render(<Settings />);
      await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
      const submit = within(pruneDialog()).getByRole('button', { name: 'Jetzt aufräumen' });
      await userEvent.click(submit);
      await within(pruneDialog()).findByRole('alert');
      expect(submit).toHaveTextContent('Trotzdem aufräumen'); expect(submit).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(submit); await userEvent.keyboard('{Enter}');
      expect(pruneTarget).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(submit).not.toHaveAttribute('aria-disabled'), { timeout: 2000 });
      await userEvent.click(submit);
      expect(pruneTarget).toHaveBeenNthCalledWith(2, 't1', { acceptMissing: true });
    });

    describe('with a clock the test moves', () => {
      /**
       * Opens the question and lets the clock run only when the test says so; the first press is `press`.
       * `alongWithRealTime`: the clock also runs with the real time, as user-event waits on a timer of its own
       * after each action; the few real milliseconds a test takes do not reach the end of the lock.
       */
      async function askWith(press: (submit: HTMLElement) => void, alongWithRealTime = false): Promise<HTMLElement> {
        vi.mocked(pruneTarget).mockRejectedValueOnce(new ApiFailure(409, 'states_missing')).mockResolvedValueOnce(undefined);
        render(<Settings />);
        await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
        const submit = within(pruneDialog()).getByRole('button', { name: 'Jetzt aufräumen' });
        vi.useFakeTimers({
          toFake: ['Date', 'setTimeout', 'clearTimeout'],
          ...(alongWithRealTime ? { shouldAdvanceTime: true } : {}),
        });
        // fireEvent presses without moving the focus, as a press of the button would.
        act(() => submit.focus());
        press(submit);
        // The refusal arrives.
        await act(async () => {
          await Promise.resolve();
        });
        expect(within(pruneDialog()).getByRole('alert')).toHaveTextContent(MISSING);
        expect(submit).toHaveTextContent('Trotzdem aufräumen');
        return submit;
      }

      it('is locked for exactly a second and keeps the focus all along', async () => {
        const submit = await askWith((button) => fireEvent.click(button));
        expect(submit).toHaveAttribute('aria-disabled', 'true');
        expect(submit).toHaveFocus();
        act(() => vi.advanceTimersByTime(999));
        expect(submit).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(submit);
        expect(pruneTarget).toHaveBeenCalledTimes(1);
        act(() => vi.advanceTimersByTime(1));
        expect(submit).not.toHaveAttribute('aria-disabled');
        expect(submit).toHaveFocus();
        fireEvent.click(submit);
        expect(pruneTarget).toHaveBeenNthCalledWith(2, 't1', { acceptMissing: true });
      });

      it('does not send when Enter is held across the end of the lock', async () => {
        // Enter goes down on \u201eJetzt aufräumen" and stays down.
        const submit = await askWith((button) => fireEvent.keyDown(button, { key: 'Enter' }));
        expect(pruneTarget).toHaveBeenCalledExactlyOnceWith('t1');
        fireEvent.keyDown(submit, { key: 'Enter', repeat: true });
        act(() => vi.advanceTimersByTime(1000));
        expect(submit).not.toHaveAttribute('aria-disabled');
        fireEvent.keyDown(submit, { key: 'Enter', repeat: true });
        expect(pruneTarget).toHaveBeenCalledTimes(1);
        // Only a new press counts.
        fireEvent.keyUp(submit, { key: 'Enter' });
        fireEvent.keyDown(submit, { key: 'Enter' });
        expect(pruneTarget).toHaveBeenNthCalledWith(2, 't1', { acceptMissing: true });
      });

      it('does not send for a key that went down during the lock, until it is pressed anew', async () => {
        const submit = await askWith((button) => fireEvent.click(button));
        fireEvent.keyDown(submit, { key: 'Enter' });
        fireEvent.keyDown(submit, { key: ' ' });
        act(() => vi.advanceTimersByTime(1000));
        // Still down, though no repeat is reported: nothing is sent, nor when Space comes up.
        fireEvent.keyDown(submit, { key: 'Enter' });
        fireEvent.keyUp(submit, { key: ' ' });
        expect(pruneTarget).toHaveBeenCalledTimes(1);
        fireEvent.keyUp(submit, { key: 'Enter' });
        // Space sends when it comes up, as a button does.
        fireEvent.keyDown(submit, { key: ' ' });
        expect(pruneTarget).toHaveBeenCalledTimes(1);
        fireEvent.keyUp(submit, { key: ' ' });
        expect(pruneTarget).toHaveBeenNthCalledWith(2, 't1', { acceptMissing: true });
      });

      it('does not send for a Space that went down before the first request, when it comes up after the lock', async () => {
        // Space goes down on \u201eJetzt aufräumen"; the mouse sends the first request meanwhile.
        const submit = await askWith((button) => {
          fireEvent.keyDown(button, { key: ' ' });
          fireEvent.click(button);
        });
        expect(pruneTarget).toHaveBeenCalledExactlyOnceWith('t1');
        act(() => vi.advanceTimersByTime(1000));
        expect(submit).not.toHaveAttribute('aria-disabled');
        fireEvent.keyUp(submit, { key: ' ' });
        expect(pruneTarget).toHaveBeenCalledTimes(1);
      });

      it('holds back the press the browser makes for a Space that went down during the lock', async () => {
        const submit = await askWith((button) => fireEvent.click(button), true);
        // user-event presses the button on keyup of Space, as a browser does, unless that is prevented.
        const user = userEvent.setup({ delay: null });
        await user.keyboard('[Space>]');
        expect(submit).toHaveAttribute('aria-disabled', 'true');
        act(() => vi.advanceTimersByTime(1000));
        expect(submit).not.toHaveAttribute('aria-disabled');
        await user.keyboard('[/Space]');
        expect(pruneTarget).toHaveBeenCalledExactlyOnceWith('t1');
      });

      it('holds back the press the browser makes for an Enter held across the end of the lock', async () => {
        const submit = await askWith((button) => fireEvent.click(button), true);
        // user-event presses the button on each keydown of Enter, the repeated ones too, unless that is prevented.
        // Four keydowns 400 ms apart, the first during the lock, the last two after it.
        const user = userEvent.setup({ delay: 400, advanceTimers: (ms) => act(() => vi.advanceTimersByTime(ms)) });
        await user.keyboard('{Enter>4}');
        expect(submit).not.toHaveAttribute('aria-disabled');
        expect(vi.mocked(pruneTarget).mock.calls).toEqual([['t1']]);
        await user.keyboard('{/Enter}');
        expect(pruneTarget).toHaveBeenCalledTimes(1);
      });

      it('takes every Enter and Space on the button from the browser, so the browser never presses it itself', async () => {
        // A browser may press a button on keyup of Space even when its keydown was prevented: each one is prevented.
        // fireEvent returns false when the event's default was prevented.
        const submit = await askWith((button) => fireEvent.click(button));
        for (const moment of ['during the lock', 'after the lock']) {
          expect([moment, fireEvent.keyDown(submit, { key: 'Enter' })]).toEqual([moment, false]);
          expect([moment, fireEvent.keyDown(submit, { key: 'Enter', repeat: true })]).toEqual([moment, false]);
          expect([moment, fireEvent.keyDown(submit, { key: ' ' })]).toEqual([moment, false]);
          expect([moment, fireEvent.keyUp(submit, { key: ' ' })]).toEqual([moment, false]);
          fireEvent.keyUp(submit, { key: 'Enter' });
          act(() => vi.advanceTimersByTime(1000));
        }
        // The keys of the first round went down during the lock; the Enter of the second round sent.
        expect(vi.mocked(pruneTarget).mock.calls).toEqual([['t1'], ['t1', { acceptMissing: true }]]);
      });

      it('sends the confirmation only once, however often it is pressed while it is out', async () => {
        const submit = await askWith((button) => fireEvent.click(button));
        vi.mocked(pruneTarget).mockReset().mockReturnValue(new Promise(() => undefined));
        act(() => vi.advanceTimersByTime(1000));
        fireEvent.click(submit);
        fireEvent.click(submit);
        fireEvent.keyDown(submit, { key: 'Enter' });
        fireEvent.keyUp(submit, { key: 'Enter' });
        fireEvent.keyDown(submit, { key: ' ' });
        fireEvent.keyUp(submit, { key: ' ' });
        expect(pruneTarget).toHaveBeenCalledExactlyOnceWith('t1', { acceptMissing: true });
        expect(submit).toHaveAttribute('aria-disabled', 'true');
      });

      it('ends its wait with the dialog', async () => {
        await askWith((button) => fireEvent.click(button));
        act(() => vi.advanceTimersByTime(0));
        expect(vi.getTimerCount()).toBe(1);
        fireEvent.click(within(pruneDialog()).getByRole('button', { name: 'Abbrechen' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        act(() => vi.advanceTimersByTime(0));
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it('starts from the plain question again once it is closed and opened again', async () => {
      vi.mocked(pruneTarget).mockRejectedValueOnce(new ApiFailure(409, 'states_missing'));
      render(<Settings />);
      const button = within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' });
      await userEvent.click(button);
      await userEvent.click(within(pruneDialog()).getByRole('button', { name: 'Jetzt aufräumen' }));
      expect(await within(pruneDialog()).findByRole('alert')).toHaveTextContent(MISSING);
      await userEvent.click(within(pruneDialog()).getByRole('button', { name: 'Abbrechen' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      await userEvent.click(button);
      const dialog = pruneDialog();
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: 'Trotzdem aufräumen' })).not.toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
      expect(pruneTarget).toHaveBeenNthCalledWith(2, 't1');
    });
  });

  it('closes the question and loads the list again when the target is gone', async () => {
    const reload = pending<TargetView[]>();
    vi.mocked(getTargets).mockResolvedValueOnce([target()]).mockReturnValueOnce(reload.promise);
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(404, 'not_found'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    client.setQueryData(['overview'], { loaded: true });
    await userEvent.click(within(pruneDialog()).getByRole('button', { name: 'Jetzt aufräumen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // The row goes in the same render that closes the question, so focus goes to the page, not to <body>.
    expect(screen.queryByText('Lokale Platte')).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveFocus();
    expect(within(bodyOf('ziele')).getByText('Noch kein Ziel.')).toBeInTheDocument();
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    await act(async () => reload.settle([]));
    expect(await within(bodyOf('ziele')).findByText('Noch kein Ziel.')).toBeInTheDocument();
  });

  it('cannot be closed while the request runs, by any way, and sends nothing more', async () => {
    const request = pending<void>();
    vi.mocked(pruneTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = pruneDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBe(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schließen' }));
    expect(screen.getByRole('dialog')).toBe(dialog);
    // The dimmed area around the dialog.
    await userEvent.click(dialog.parentElement!);
    expect(screen.getByRole('dialog')).toBe(dialog);
    const cancel = within(dialog).getByRole('button', { name: 'Abbrechen' });
    expect(cancel).toBeDisabled();
    await userEvent.click(cancel);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByRole('status')).toHaveTextContent('Aufräumen wird gestartet …');
    expect(pruneTarget).toHaveBeenCalledTimes(1);
    await act(async () => request.settle());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('loads the session again when cleaning up finds it ended', async () => {
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Lokale Platte')).getByRole('button', { name: 'Jetzt aufräumen' }));
    await userEvent.click(within(pruneDialog()).getByRole('button', { name: 'Jetzt aufräumen' }));
    expect(await within(pruneDialog()).findByRole('alert')).toHaveTextContent('Du bist nicht mehr angemeldet.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('Settings: emergency key', () => {
  it('shows the emergency key only after the account password', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    render(<Settings />);
    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    const dialog = keyDialog();
    expect(within(dialog).getByText(PURPOSE)).toBeVisible();
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    const field = within(dialog).getByLabelText('Passwort deines Kontos');
    expect(field).toHaveAttribute('type', 'password');
    expect(field).toHaveAttribute('autocomplete', 'current-password');
    await userEvent.type(field, ACCOUNT_PASSWORD);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Anzeigen' }));
    expect(revealEmergencyKey).toHaveBeenCalledWith(ACCOUNT_PASSWORD);
    expect(await screen.findByText(KEY)).toBeInTheDocument();
    // The field and its button give way to the key, with download and print.
    expect(within(dialog).queryByLabelText('Passwort deines Kontos')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Anzeigen' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Herunterladen' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Drucken' })).toBeInTheDocument();
    // The sentence on what the key is for stands once on screen.
    expect(within(dialog).getAllByText(PURPOSE).filter((element) => element.closest('[hidden]') === null)).toHaveLength(1);
    await userEvent.keyboard('{Escape}'); expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    // Opened again, it asks again.
    expect(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    expect(within(keyDialog()).getByLabelText('Passwort deines Kontos')).toHaveValue('');
  });

  it('keeps focus in the dialog, on the key, once it is shown', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    await revealWith(ACCOUNT_PASSWORD);
    const key = await screen.findByText(KEY);
    expect(keyDialog()).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement).toContainElement(key);
  });

  it('explains a wrong account password', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(401, 'bad_credentials'));
    await revealWith('falsch-falsch-1');
    const alert = await within(keyDialog()).findByRole('alert');
    expect(alert).toHaveTextContent('Das Passwort stimmt nicht.');
    expect(alert).not.toHaveTextContent('Benutzername');
    const field = within(keyDialog()).getByLabelText('Passwort deines Kontos');
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription('Das Passwort stimmt nicht.');
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
    // A wrong password is no ended session.
    expect(refresh).not.toHaveBeenCalled();
  });

  it('names the wait after too many attempts', async () => {
    const failure = new ApiFailure(429, 'too_many_attempts');
    failure.retryAfterSeconds = 90;
    vi.mocked(revealEmergencyKey).mockRejectedValue(failure);
    await revealWith(ACCOUNT_PASSWORD);
    expect(await within(keyDialog()).findByRole('alert')).toHaveTextContent(
      'Zu viele Fehlversuche. Versuch es in 2 Minuten wieder.',
    );
  });

  it('says when the emergency key is missing on the server', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(409, 'emergency_key_missing'));
    await revealWith(ACCOUNT_PASSWORD);
    expect(await within(keyDialog()).findByRole('alert')).toHaveTextContent(
      'Der Notfallschlüssel fehlt auf dem Server. Deine Backups laufen weiter und lassen sich mit dem Backup-Passwort öffnen. Unter „Einstellungen“ mit „Notfallschlüssel anzeigen“ legst du ihn vom Ausdruck zurück.',
    );
    expect(within(keyDialog()).getByLabelText('Passwort deines Kontos')).not.toHaveAccessibleDescription();
  });

  // Etappe 8 (Design 4.3, 4.4).
  it('the key dialog offers the put-back after emergency_key_missing and then shows its form', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(409, 'emergency_key_missing'));
    render(<Settings />);
    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    // Before the refusal there is no such button.
    expect(within(keyDialog()).queryByRole('button', { name: 'Schlüssel vom Ausdruck zurücklegen' })).not.toBeInTheDocument();
    await userEvent.type(within(keyDialog()).getByLabelText('Passwort deines Kontos'), ACCOUNT_PASSWORD);
    await userEvent.click(within(keyDialog()).getByRole('button', { name: 'Anzeigen' }));
    await within(keyDialog()).findByRole('alert');
    const putBack = within(keyDialog()).getByRole('button', { name: 'Schlüssel vom Ausdruck zurücklegen' });
    await userEvent.click(putBack);
    // The form to show the key gives way to the form of the put-back; the dialog keeps its title and the focus.
    expect(within(keyDialog()).queryByRole('button', { name: 'Anzeigen' })).not.toBeInTheDocument();
    expect(within(keyDialog()).queryByRole('button', { name: 'Schlüssel vom Ausdruck zurücklegen' })).not.toBeInTheDocument();
    expect(within(keyDialog()).getByText(t.settings.key.putBack.intro)).toBeVisible();
    expect(keyDialog()).toContainElement(document.activeElement as HTMLElement);
    expect(revealEmergencyKey).toHaveBeenCalledTimes(1);
    // Closed and opened again, it asks for the account password again.
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    expect(within(keyDialog()).getByRole('button', { name: 'Anzeigen' })).toBeInTheDocument();
    expect(within(keyDialog()).queryByText(t.settings.key.putBack.intro)).not.toBeInTheDocument();
  });

  it('an answer with putBack shows putBackDone above the key', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(409, 'emergency_key_missing'));
    putBackAnswer = { emergencyKey: KEY, targets: [], putBack: { proven: 2, unreachable: 1 } };
    await revealWith(ACCOUNT_PASSWORD);
    await userEvent.click(await within(keyDialog()).findByRole('button', { name: 'Schlüssel vom Ausdruck zurücklegen' }));
    await userEvent.click(within(keyDialog()).getByRole('button', { name: 'Testantwort' }));
    const done = within(keyDialog()).getByText(
      'Der Notfallschlüssel ist wieder auf dem Server. Die App hat ihn an 2 Zielen geprüft. 1 Ziel war gerade nicht erreichbar.',
    );
    const key = await within(keyDialog()).findByText(KEY);
    expect(done.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(keyDialog()).queryByText(t.settings.key.putBack.intro)).not.toBeInTheDocument();
    // The key is read out with the sentence: the focus is on the part that holds both.
    expect(document.activeElement).toContainElement(done);
    expect(document.activeElement).toContainElement(key);
  });

  it('an answer of „Anzeigen" shows no sentence of a put-back', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    await revealWith(ACCOUNT_PASSWORD);
    await screen.findByText(KEY);
    expect(within(keyDialog()).queryByText(/wieder auf dem Server/)).not.toBeInTheDocument();
    expect(within(keyDialog()).queryByRole('button', { name: 'Schlüssel vom Ausdruck zurücklegen' })).not.toBeInTheDocument();
  });

  it('explains any other failure', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(0, 'network'));
    await revealWith(ACCOUNT_PASSWORD);
    expect(await within(keyDialog()).findByRole('alert')).toHaveTextContent(
      'Der Server antwortet nicht. Läuft der Container?',
    );
  });

  it('loads the session again when asking for the key finds it ended', async () => {
    vi.mocked(revealEmergencyKey).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    await revealWith(ACCOUNT_PASSWORD);
    expect(await within(keyDialog()).findByRole('alert')).toHaveTextContent('Du bist nicht mehr angemeldet.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('forgets the password as soon as it is sent', async () => {
    const request = pending<{ emergencyKey: string }>();
    vi.mocked(revealEmergencyKey).mockReturnValue(request.promise);
    await revealWith(ACCOUNT_PASSWORD);
    expect(revealEmergencyKey).toHaveBeenCalledTimes(1);
    expect(within(keyDialog()).getByLabelText('Passwort deines Kontos')).toHaveValue('');
    expect(within(keyDialog()).getByRole('button', { name: 'Anzeigen' })).toBeDisabled();
    await act(async () => request.settle({ emergencyKey: KEY }));
    expect(screen.getByText(KEY)).toBeInTheDocument();
  });

  it('sends nothing without a password, so it counts as no attempt', async () => {
    render(<Settings />);
    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    await userEvent.click(within(keyDialog()).getByRole('button', { name: 'Anzeigen' }));
    expect(revealEmergencyKey).not.toHaveBeenCalled();
  });

  it('drops the key when the dialog is closed with its button or beside it', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    await revealWith(ACCOUNT_PASSWORD);
    await screen.findByText(KEY);
    await userEvent.click(within(keyDialog()).getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    await userEvent.type(within(keyDialog()).getByLabelText('Passwort deines Kontos'), ACCOUNT_PASSWORD);
    await userEvent.click(within(keyDialog()).getByRole('button', { name: 'Anzeigen' }));
    await screen.findByText(KEY);
    // The dimmed area around the dialog.
    await userEvent.click(keyDialog().parentElement!);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(KEY)).not.toBeInTheDocument();
  });

  it('keeps the key and the password out of storage, the address, the query cache and the console', async () => {
    const logged: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(...args);
      });
    }
    try {
      vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
      await revealWith(ACCOUNT_PASSWORD);
      await screen.findByText(KEY);
      const places = [
        JSON.stringify({ ...localStorage }),
        JSON.stringify({ ...sessionStorage }),
        window.location.href,
        JSON.stringify(client.getQueryCache().getAll().map((query) => [query.queryKey, query.state.data])),
        JSON.stringify(client.getMutationCache().getAll().map((mutation) => mutation.state)),
        logged.map(String).join('\n'),
      ];
      for (const place of places) {
        expect(place).not.toContain(KEY);
        expect(place).not.toContain(ACCOUNT_PASSWORD);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('sends nothing by itself: the form has no action', async () => {
    render(<Settings />);
    await userEvent.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    const form = within(keyDialog()).getByLabelText('Passwort deines Kontos').closest('form');
    expect(form).not.toBeNull();
    expect(form).not.toHaveAttribute('action');
    expect(form).not.toHaveAttribute('method');
  });
});

describe('Settings: the deferred clean-up', () => {
  it('refuses the clean-up with the sentence of the deferred clean-up', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true })]);
    vi.mocked(pruneTarget).mockRejectedValue(new ApiFailure(409, 'prune_deferred'));
    render(<Settings />);
    await userEvent.click(within(await rowOf('Storage Box')).getByRole('button', { name: 'Jetzt aufräumen' }));
    const dialog = screen.getByRole('dialog', { name: '\u201eStorage Box\u201c jetzt aufräumen?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jetzt aufräumen' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Aufräumen verschoben: In \u201aStorage Box\u2018 läuft noch ein erstes Hochladen.',
    );
    // Not the general sentence, which names no target.
    expect(within(dialog).queryByText('Aufräumen verschoben: In diesem Ziel läuft noch ein erstes Hochladen.')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBe(dialog);
  });
});

describe('Settings: adding a target', () => {
  const addDialog = () => screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
  const PASSWORD = 'unterkonto-passwort-1';

  /** Opens the dialog, chooses a Storage Box and types what it needs. */
  async function fillBox() {
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    await userEvent.click(within(addDialog()).getByRole('radio', { name: 'Hetzner Storage Box' }));
    await userEvent.type(within(addDialog()).getByLabelText('Adresse der Storage Box'), 'u123456.your-storagebox.de');
    await userEvent.type(within(addDialog()).getByLabelText('Passwort'), PASSWORD);
  }

  it('asks for the kind first, a local folder is the first choice', async () => {
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const group = within(addDialog()).getByRole('radiogroup', { name: 'Art des Ziels' });
    expect(within(group).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual([
      'Lokaler Ordner',
      // Offered since the slices USB-Platte and NAS (Ziele außerhalb, Teil 4).
      'USB-Platte',
      'NAS oder PC im Heimnetz',
      'Hetzner Storage Box',
      'SFTP',
      'OneDrive',
      'Google Drive',
      // Offered since the slice S3-Speicher (4.12.2026).
      'S3-Speicher',
    ]);
    expect(within(group).getByRole('radio', { name: 'Lokaler Ordner' })).toBeChecked();
    expect(within(addDialog()).getByRole('button', { name: 'Ordner wählen' })).toBeInTheDocument();
    await userEvent.click(within(group).getByRole('radio', { name: 'SFTP' }));
    expect(within(addDialog()).queryByRole('button', { name: 'Ordner wählen' })).not.toBeInTheDocument();
    expect(within(addDialog()).getByLabelText('Adresse')).toBeInTheDocument();
  });

  it('Erweitert of a Storage Box and of S3 opens like Mehr dazu: the class more and the app’s chevron, open and closed as before', async () => {
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const check = async () => {
      const summary = within(addDialog()).getByText('Erweitert');
      expect(summary.tagName).toBe('SUMMARY');
      const details = summary.closest('details')!;
      expect(details).toHaveClass('rf-advanced', 'more');
      // The angle of „Mehr dazu“ in place of the browser's triangle: small, hidden from screen readers.
      const angle = summary.querySelector('svg')!;
      expect(angle).toHaveAttribute('data-icon', 'chevron');
      expect(angle).toHaveAttribute('aria-hidden', 'true');
      expect(summary).toHaveTextContent(/^Erweitert$/);
      expect(details).not.toHaveAttribute('open');
      await userEvent.click(summary);
      expect(details).toHaveAttribute('open');
      await userEvent.click(summary);
      expect(details).not.toHaveAttribute('open');
    };
    await userEvent.click(within(addDialog()).getByRole('radio', { name: 'Hetzner Storage Box' }));
    await check();
    await userEvent.click(within(addDialog()).getByRole('radio', { name: 'S3-Speicher' }));
    await userEvent.click(within(addDialog()).getByRole('radio', { name: 'Anderer Anbieter' }));
    await check();
  });

  it('says above the buttons of each form how a new target is set up', async () => {
    const sentence =
      'Sichert wie der Gesamtzeitplan (täglich 03:00) und behält 7 tägliche, 4 wöchentliche, 12 monatliche Stände. Ändern kannst du das danach in der Liste.';
    render(<Settings />);
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    expect(await within(addDialog()).findByText(sentence)).toBeInTheDocument();
    expect(within(addDialog()).getByText(sentence).nextElementSibling).toBe(within(addDialog()).getByRole('button', { name: 'Ziel anlegen' }));
    await userEvent.click(within(addDialog()).getByRole('radio', { name: 'Hetzner Storage Box' }));
    expect(within(addDialog()).getByText(sentence)).toBeInTheDocument();
  });

  it('makes a Storage Box, shows it in the list at once and gives focus back', async () => {
    const created = {
      ...target({ id: 'box1', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, place: 'u123456.your-storagebox.de/unraid-backup' }),
      keyFallback: false,
    };
    vi.mocked(addRemoteTarget).mockResolvedValue(created);
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockResolvedValue([created]);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    client.setQueryData(['overview'], { loaded: true });
    await fillBox();
    await userEvent.click(within(addDialog()).getByRole('button', { name: 'Ziel anlegen' }));
    expect(addRemoteTarget).toHaveBeenCalledTimes(1);
    expect(addRemoteTarget).toHaveBeenCalledWith(expect.objectContaining({ kind: 'storagebox', host: 'u123456.your-storagebox.de', user: 'u123456', password: PASSWORD }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Ziel hinzufügen' })).toHaveFocus();
    expect(await rowOf('Storage Box')).toHaveTextContent('u123456.your-storagebox.de/unraid-backup');
    expect(client.getQueryState(['overview'])?.isInvalidated).toBe(true);
    expect(document.body.textContent).not.toContain(PASSWORD);
  });

  it('stays open after a set-up with the password, says so, and closes with its own button', async () => {
    const created = target({ id: 'box1', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true });
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...created, keyFallback: true });
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockResolvedValue([created]);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await fillBox();
    await userEvent.click(within(addDialog()).getByRole('button', { name: 'Ziel anlegen' }));
    expect(
      await within(addDialog()).findByText(
        'Die Anmeldung mit Schlüssel hat bei deiner Storage Box nicht geklappt. Die App meldet sich mit dem Passwort an.',
      ),
    ).toBeInTheDocument();
    // The target is in the list behind the dialog already.
    expect(await rowOf('Storage Box')).toBeInTheDocument();
    await userEvent.click(within(addDialog()).getByRole('button', { name: 'Fertig' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ziel hinzufügen' })).toHaveFocus();
  });

  it('closes with Escape and makes nothing', async () => {
    render(<Settings />);
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    await userEvent.click(within(addDialog()).getByRole('radio', { name: 'SFTP' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(addRemoteTarget).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Ziel hinzufügen' })).toHaveFocus();
  });
});

describe('Settings: the overall schedule', () => {
  it('changes it from its line and asks for the targets and the schedule again', async () => {
    vi.mocked(saveDefaultSchedule).mockResolvedValue(undefined);
    vi.mocked(getTargets).mockResolvedValue([
      target({ name: 'Lokale Platte' }),
      target({ id: 't2', name: 'Storage Box', schedule: { kind: 'daily', time: '04:00' } }),
    ]);
    render(<Settings />);
    await rowOf('Lokale Platte');
    const line = (await screen.findByRole('heading', { level: 3, name: 'Gesamtzeitplan' })).closest('div')!;
    await userEvent.click(within(line).getByRole('button', { name: 'ändern' }));
    const dialog = screen.getByRole('dialog', { name: 'Gesamtzeitplan' });
    expect(within(dialog).getByText('Gilt für: Lokale Platte')).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText('Uhrzeit'));
    await userEvent.type(within(dialog).getByLabelText('Uhrzeit'), '0230');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(saveDefaultSchedule).toHaveBeenCalledExactlyOnceWith({ kind: 'daily', time: '02:30' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(getTargets).toHaveBeenCalledTimes(2);
    expect(getDefaultSchedule).toHaveBeenCalledTimes(2);
    expect(within(line).getByRole('button', { name: 'ändern' })).toHaveFocus();
  });

  it('names an overall schedule that cannot be read, and the targets that follow it', async () => {
    vi.mocked(getDefaultSchedule).mockResolvedValue({ schedule: null });
    vi.mocked(getTargets).mockResolvedValue([target({ effectiveSchedule: null })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(row).toHaveTextContent('wie Gesamtzeitplan: nicht lesbar, bitte neu einstellen');
    const line = screen.getByRole('heading', { level: 3, name: 'Gesamtzeitplan' }).closest('div')!;
    expect(line).toHaveTextContent('nicht lesbar, bitte neu einstellen');
  });

  it('explains an overall schedule that could not be loaded and tries again', async () => {
    vi.mocked(getDefaultSchedule).mockRejectedValueOnce(new ApiFailure(0, 'network')).mockResolvedValue({ schedule: { kind: 'daily', time: '03:00' } });
    render(<Settings />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    await userEvent.click(within(alert).getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByRole('heading', { level: 3, name: 'Gesamtzeitplan' })).toBeInTheDocument();
  });
});

describe('Settings: what is needed in an emergency', () => {
  it('shows where the targets are under the key, never a password', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({
      emergencyKey: KEY,
      targets: [
        { name: 'Lokale Platte', kind: 'local', path: '/mnt/disk2/backup' },
        { name: 'Meine Box', kind: 'storagebox', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup' },
      ],
    });
    await revealWith(ACCOUNT_PASSWORD);
    const dialog = keyDialog();
    expect(await within(dialog).findByRole('heading', { name: 'Was du im Notfall brauchst' })).toBeInTheDocument();
    expect(within(dialog).getByText('u123456.your-storagebox.de')).toBeInTheDocument();
    expect(within(dialog).getByText('/mnt/disk2/backup')).toBeInTheDocument();
    expect(within(dialog).getByText(/Für das Programm brauchst du später das Passwort des Unterkontos deiner Storage Box/)).toBeInTheDocument();
    // The key still has the focus.
    expect(screen.getByText(KEY).closest('.st-key')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('u123456.your-storagebox.de')).not.toBeInTheDocument();
  });

  it('shows no such part when the answer names no targets', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    await revealWith(ACCOUNT_PASSWORD);
    await screen.findByText(KEY);
    expect(screen.queryByText('Was du im Notfall brauchst')).not.toBeInTheDocument();
  });
});

describe('Settings: fix round 1', () => {
  it('locks \u201eändern\u201c of the rhythm until the overall schedule is loaded, and opens nothing later by itself', async () => {
    const overall = pending<{ schedule: { kind: 'daily'; time: string } }>();
    vi.mocked(getDefaultSchedule).mockReturnValue(overall.promise);
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Storage Box' })]);
    render(<Settings />);
    const row = await rowOf('Storage Box');
    const when = within(row).getAllByRole('button', { name: 'ändern' })[0]!;
    expect(when).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(when);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => overall.settle({ schedule: { kind: 'daily', time: '03:00' } }));
    await waitFor(() => expect(when).not.toHaveAttribute('aria-disabled'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(when);
    expect(screen.getByRole('dialog', { name: 'Storage Box: Zeitplan' })).toBeInTheDocument();
  });

  it('loads the session again when the public key finds it ended', async () => {
    vi.mocked(getPublicKey).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    vi.mocked(getTargets).mockResolvedValue([target({ name: 'Mein Server', kind: 'sftp', auth: 'key', takesUploadLimit: true })]);
    render(<Settings />);
    await userEvent.click(within(await rowOf('Mein Server')).getByRole('button', { name: 'Öffentlichen Schlüssel anzeigen' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('loads the session again when a connection test finds it ended', async () => {
    vi.mocked(getTargets).mockResolvedValueOnce([target({ name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true })]);
    render(<Settings />);
    const row = await rowOf('Storage Box');
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(401, 'not_logged_in'));
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  /** Opens the dialog, chooses SFTP and types what it needs. */
  async function fillSftp() {
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(dialog).getByRole('radio', { name: 'SFTP' }));
    await userEvent.type(within(dialog).getByLabelText('Adresse'), 'sftp.example.org');
    await userEvent.type(within(dialog).getByLabelText('Benutzer'), 'a');
    await userEvent.type(within(dialog).getByLabelText('Passwort'), 'pw-1');
    return dialog;
  }

  /** Opens \u201eZiel hinzufügen\u201c anew: every kind can be chosen, and Escape closes it. */
  async function expectFreeDialog() {
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    for (const radio of within(dialog).getAllByRole('radio')) expect(radio).toBeEnabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  }

  it('opens free again after a target over SFTP was made without the fall-back', async () => {
    const created = target({ id: 'n', name: 'SFTP', kind: 'sftp', takesUploadLimit: true });
    vi.mocked(addRemoteTarget).mockResolvedValue({ ...created, keyFallback: false });
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockResolvedValue([created]);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const dialog = await fillSftp();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await expectFreeDialog();
  });

  it('opens free again after the fall-back and after a refused request', async () => {
    const created = target({ id: 'n', name: 'SFTP', kind: 'sftp', takesUploadLimit: true });
    vi.mocked(addRemoteTarget)
      .mockRejectedValueOnce(new ApiFailure(502, 'remote_unreachable'))
      .mockResolvedValueOnce({ ...created, keyFallback: true });
    vi.mocked(getTargets).mockResolvedValue([]);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    let dialog = await fillSftp();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/^Der Server ist nicht erreichbar/);
    // Refused: the kind is free again.
    expect(within(dialog).getByRole('radio', { name: 'Lokaler Ordner' })).toBeEnabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectFreeDialog();

    dialog = await fillSftp();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    await within(dialog).findByText(/hat bei deinem Server nicht geklappt/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Fertig' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectFreeDialog();
  });

  it('closes the dialog with Escape while the request of \u201eZiel anlegen\u201c still runs, and opens free again', async () => {
    const request = pending<TargetView & { keyFallback: boolean }>();
    vi.mocked(addRemoteTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const dialog = await fillSftp();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    expect(within(dialog).getByRole('radio', { name: 'Lokaler Ordner' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectFreeDialog();
    // The request goes on and the target shows in the list when it is made.
    const created = target({ id: 'n', name: 'SFTP', kind: 'sftp', takesUploadLimit: true });
    vi.mocked(getTargets).mockResolvedValue([created]);
    await act(async () => request.settle({ ...created, keyFallback: false }));
    expect(await rowOf('SFTP')).toBeInTheDocument();
  });

  /** Starts the request of the remote form, closes the dialog with Escape, opens it again and types a name. */
  async function startCloseReopen() {
    const dialog = await fillSftp();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const again = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(again).getByRole('radio', { name: 'SFTP' }));
    await userEvent.type(within(again).getByLabelText('Name'), ' zwei');
    return again;
  }

  it('keeps a dialog opened again open when the first request of the remote form succeeds late', async () => {
    const request = pending<TargetView & { keyFallback: boolean }>();
    vi.mocked(addRemoteTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const again = await startCloseReopen();
    const created = target({ id: 'n', name: 'SFTP', kind: 'sftp', takesUploadLimit: true });
    vi.mocked(getTargets).mockResolvedValue([created]);
    await act(async () => request.settle({ ...created, keyFallback: false }));
    expect(await rowOf('SFTP')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).toBe(again);
    expect(within(again).getByLabelText('Name')).toHaveValue('SFTP zwei');
  });

  it('keeps a dialog opened again open, and free of the error, when the first request of the remote form is refused late', async () => {
    const request = pending<TargetView & { keyFallback: boolean }>();
    vi.mocked(addRemoteTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const again = await startCloseReopen();
    await act(async () => request.fail(new ApiFailure(502, 'remote_unreachable')));
    expect(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).toBe(again);
    expect(within(again).getByLabelText('Name')).toHaveValue('SFTP zwei');
    expect(within(again).queryByRole('alert')).not.toBeInTheDocument();
  });

  /** The local form: a folder chosen, `Ziel anlegen` pressed, the dialog closed and opened again, a name typed. */
  async function startLocalCloseReopen() {
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ordner wählen' }));
    const picker = screen.getByRole('dialog', { name: 'Ordner wählen' });
    await userEvent.click(await within(picker).findByRole('button', { name: 'ziel' }));
    await within(picker).findByText('Keine Unterordner.');
    await userEvent.click(within(picker).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const again = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.type(within(again).getByLabelText('Name'), ' zwei');
    return again;
  }

  it('keeps a dialog opened again open when the first request of the local form succeeds late', async () => {
    const request = pending<TargetView>();
    vi.mocked(addTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const again = await startLocalCloseReopen();
    const created = target({ id: 'n', name: 'Lokale Platte', place: '/mnt/ziel' });
    vi.mocked(getTargets).mockResolvedValue([created]);
    await act(async () => request.settle(created));
    expect(await rowOf('Lokale Platte')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).toBe(again);
    expect(within(again).getByLabelText('Name')).toHaveValue('Lokale Platte zwei');
  });

  it('keeps a dialog opened again open, and free of the error, when the first request of the local form is refused late', async () => {
    const request = pending<TargetView>();
    vi.mocked(addTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const again = await startLocalCloseReopen();
    await act(async () => request.fail(new ApiFailure(409, 'target_not_empty')));
    expect(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).toBe(again);
    expect(within(again).getByLabelText('Name')).toHaveValue('Lokale Platte zwei');
    expect(within(again).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('cannot switch the kind while the remote form sends, and can when it ended', async () => {
    const request = pending<TargetView & { keyFallback: boolean }>();
    vi.mocked(addRemoteTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    const dialog = await fillSftp();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    for (const radio of within(dialog).getAllByRole('radio').slice(0, 3)) expect(radio).toBeDisabled();
    await act(async () => request.settle({ ...target({ id: 'n', name: 'SFTP', kind: 'sftp', takesUploadLimit: true }), keyFallback: true }));
    await within(dialog).findByText(/hat bei deinem Server nicht geklappt/);
    for (const radio of within(dialog).getAllByRole('radio').slice(0, 3)) expect(radio).toBeEnabled();
  });

  it('cannot switch the kind while the local form sends, and can when it ended', async () => {
    const request = pending<TargetView>();
    vi.mocked(addTarget).mockReturnValue(request.promise);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ordner wählen' }));
    const picker = screen.getByRole('dialog', { name: 'Ordner wählen' });
    await userEvent.click(await within(picker).findByRole('button', { name: 'ziel' }));
    await within(picker).findByText('Keine Unterordner.');
    await userEvent.click(within(picker).getByRole('button', { name: 'Diesen Ordner nehmen' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ziel anlegen' }));
    for (const radio of within(dialog).getAllByRole('radio')) expect(radio).toBeDisabled();
    await act(async () => request.settle(target({ id: 'n', name: 'Lokale Platte', place: '/mnt/ziel' })));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await expectFreeDialog();
  });
});

describe('Settings: OneDrive', () => {
  const LOGIN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_1';
  const ADDRESS = 'http://localhost:53682/?code=M.C552_BAY.erfundener-code&state=Zustand_1';
  const codes = t.errors.codes;
  const texts = t.settings.targets;

  function drive(partial: Partial<TargetView> = {}): TargetView {
    return target({
      id: 'od1', name: 'OneDrive', kind: 'onedrive', signin: 'ok', takesUploadLimit: true, place: 'OneDrive/Unraid-Backup',
      totalBytes: 5e9, freeBytes: 4.9e9, ...partial,
    });
  }
  const reSignInDialog = () => screen.getByRole('dialog', { name: 'OneDrive: neu anmelden' });

  /** In the dialog „Neu anmelden“: the three steps with the sign-in `id`. */
  async function signInInDialog(id = 's1') {
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: id, loginUrl: LOGIN_URL });
    vi.mocked(finishSignIn).mockResolvedValueOnce(undefined);
    await userEvent.click(within(reSignInDialog()).getByRole('button', { name: t.oneDrive.signIn }));
    await userEvent.click(await within(reSignInDialog()).findByLabelText(t.oneDrive.address));
    await userEvent.paste(ADDRESS);
    await userEvent.click(within(reSignInDialog()).getByRole('button', { name: t.oneDrive.finish }));
  }

  it('shows an expired sign-in in the row and signs in again', async () => {
    const expired = drive({ signin: 'expired', reachable: false, freeBytes: null, totalBytes: null });
    const fresh = drive();
    vi.mocked(getTargets).mockResolvedValue([expired]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    expect(row).toHaveTextContent('OneDrive/Unraid-Backup');
    const state = within(row).getByText('Anmeldung abgelaufen');
    expect(state).toHaveClass('st-state-error');
    expect(within(row).queryByText('nicht erreichbar')).not.toBeInTheDocument();
    expect(within(row).queryByText('erreichbar')).not.toBeInTheDocument();
    // „Verbindung testen“ says what to do.
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(texts.testSigninExpired));

    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    expect(within(reSignInDialog()).getByText(texts.reSignInText)).toBeInTheDocument();
    vi.mocked(signInAgain).mockResolvedValueOnce(fresh);
    vi.mocked(getTargets).mockResolvedValue([fresh]);
    await signInInDialog();
    expect(await within(reSignInDialog()).findByText('Angemeldet. Das Ziel ist erreichbar.')).toBeInTheDocument();
    expect(signInAgain).toHaveBeenCalledExactlyOnceWith('od1', 's1');
    // Nothing is left to do in the window: no instruction to sign in, no button for it.
    expect(within(reSignInDialog()).queryByText(texts.reSignInText)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByRole('button', { name: t.oneDrive.signIn })).not.toBeInTheDocument();
    // The row says so at once, and the sentence of the earlier test is no longer true.
    await waitFor(() => expect(within(row).getByText('erreichbar')).toHaveClass('st-state-ok'));
    expect(within(row).queryByText('Anmeldung abgelaufen')).not.toBeInTheDocument();
    expect(within(row).getByRole('status')).toBeEmptyDOMElement();
    await userEvent.click(within(reSignInDialog()).getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The button that opened the window stood in the box, which is gone: the focus goes to the card's heading.
    await waitFor(() => expect(within(row).getByRole('heading', { level: 3, name: 'OneDrive' })).toHaveFocus());
    // The app dropped the sign-in with the success: the page drops nothing.
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('says when the target is still not reachable after signing in again', async () => {
    vi.mocked(getTargets).mockResolvedValue([drive()]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockResolvedValueOnce(drive({ reachable: false, freeBytes: null, totalBytes: null }));
    await signInInDialog();
    expect(await within(reSignInDialog()).findByText(texts.reSignInDoneUnreachable)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInText)).not.toBeInTheDocument();
  });

  it('goes back to the sign-in with a sentence of its own when Microsoft refused the new sign-in too', async () => {
    vi.mocked(getTargets).mockResolvedValue([drive()]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockResolvedValueOnce(drive({ signin: 'expired', reachable: false }));
    vi.mocked(getTargets).mockResolvedValue([drive({ signin: 'expired', reachable: false })]);
    await signInInDialog();
    // The window has no „Neu anmelden": the sentence names the button it has.
    const sentence = await within(reSignInDialog()).findByText(
      'Microsoft hat auch die neue Anmeldung abgelehnt. Wähle noch einmal \u201eBei Microsoft anmelden\u201c.',
    );
    expect(within(reSignInDialog()).queryByText(texts.testSigninExpired)).not.toBeInTheDocument();
    // The row behind the window keeps what it shows for an expired sign-in.
    await waitFor(() => expect(within(row).getByText(texts.signinExpired)).toBeInTheDocument());
    // He can try again at once: the instruction and „Bei Microsoft anmelden" are there, the sentence above the button.
    const again = within(reSignInDialog()).getByRole('button', { name: t.oneDrive.signIn });
    expect(sentence.compareDocumentPosition(again) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(reSignInDialog()).getByText(texts.reSignInText)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDoneUnreachable)).not.toBeInTheDocument();
    // The app dropped that sign-in with its answer: nothing to drop.
    expect(dropSignIn).not.toHaveBeenCalled();
    vi.mocked(signInAgain).mockResolvedValueOnce(drive());
    await signInInDialog('s2');
    expect(await within(reSignInDialog()).findByText(texts.reSignInDone)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInStillRefused)).not.toBeInTheDocument();
  });

  it('says that OneDrive was not reached when the test of a OneDrive row runs out of time, never the sentence of a disk', async () => {
    vi.mocked(getTargets).mockResolvedValueOnce([drive()]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(t.oneDrive.notConnected));
    expect(within(row).queryByText(codes.timed_out)).not.toBeInTheDocument();
  });

  it('keeps the sentence of a test of a Storage Box and of OneDrive over a reload with other byte counts', async () => {
    const box = target({ id: 'b1', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, totalBytes: 1e12, freeBytes: 8.2e11 });
    vi.mocked(getTargets).mockResolvedValue([drive(), box]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    const boxRow = await rowOf('Storage Box');
    await userEvent.click(within(boxRow).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(boxRow).getByRole('status')).toHaveTextContent('Verbunden. 1 TB, davon 820 GB frei.'));
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. 5 GB, davon 4,9 GB frei.'));
    // The list is asked again (after a change of a limit, say) and the free space moved a little.
    vi.mocked(getTargets).mockResolvedValue([drive({ freeBytes: 4.8e9 }), { ...box, freeBytes: 8.1e11 }]);
    await act(async () => client.invalidateQueries({ queryKey: ['targets'] }));
    await waitFor(() => expect(within(row).getByText(/belegt .*, frei 4,8 GB/)).toBeInTheDocument());
    expect(within(boxRow).getByRole('status')).toHaveTextContent('Verbunden. 1 TB, davon 820 GB frei.');
    expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. 5 GB, davon 4,9 GB frei.');
  });

  it('keeps the sentence of a test of a Storage Box when the box is no longer reachable, as before', async () => {
    const box = target({ id: 'b1', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, totalBytes: 1e12, freeBytes: 8.2e11 });
    vi.mocked(getTargets).mockResolvedValue([box]);
    render(<Settings />);
    const boxRow = await rowOf('Storage Box');
    await userEvent.click(within(boxRow).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(boxRow).getByRole('status')).toHaveTextContent('Verbunden. 1 TB, davon 820 GB frei.'));
    vi.mocked(getTargets).mockResolvedValue([{ ...box, reachable: false }]);
    await act(async () => client.invalidateQueries({ queryKey: ['targets'] }));
    await waitFor(() => expect(within(boxRow).getByText('nicht erreichbar')).toBeInTheDocument());
    // A row without a sign-in changes as it did before this delivery: the sentence stays until the next test.
    expect(within(boxRow).getByRole('status')).toHaveTextContent('Verbunden. 1 TB, davon 820 GB frei.');
  });

  it('refuses a new sign-in into another account with its sentence', async () => {
    vi.mocked(getTargets).mockResolvedValue([drive()]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockRejectedValueOnce(new ApiFailure(409, 'signin_other_account'));
    await signInInDialog();
    const sentence = await within(reSignInDialog()).findByText(codes.signin_other_account);
    expect(
      sentence.compareDocumentPosition(within(reSignInDialog()).getByRole('button', { name: t.oneDrive.signIn })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    // The app keeps a refused sign-in; this dialog no longer needs it.
    await waitFor(() => expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1'));
    // Signing in anew takes the sentence away.
    vi.mocked(signInAgain).mockResolvedValueOnce(drive());
    await signInInDialog('s2');
    expect(await within(reSignInDialog()).findByText(texts.reSignInDone)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(codes.signin_other_account)).not.toBeInTheDocument();
  });

  it('goes back to the sign-in in the dialog when the app forgot it, and says that a limit struck in words of OneDrive', async () => {
    vi.mocked(getTargets).mockResolvedValue([drive()]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockRejectedValueOnce(new ApiFailure(404, 'signin_not_found'));
    await signInInDialog();
    expect(await within(reSignInDialog()).findByText(codes.signin_not_found)).toBeInTheDocument();
    expect(dropSignIn).not.toHaveBeenCalled();
    vi.mocked(signInAgain).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await signInInDialog('s2');
    expect(await within(reSignInDialog()).findByText(t.oneDrive.notConnected)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(codes.timed_out)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(codes.signin_not_found)).not.toBeInTheDocument();
  });

  it('brings the list up to date when signing in again answers after the dialog was closed, and shows nothing of it', async () => {
    vi.mocked(getTargets).mockResolvedValue([drive({ signin: 'expired', reachable: false })]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    const again = pending<TargetView>();
    vi.mocked(signInAgain).mockReturnValueOnce(again.promise);
    await signInInDialog();
    await waitFor(() => expect(signInAgain).toHaveBeenCalledTimes(1));
    expect(within(reSignInDialog()).getAllByRole('status').map((status) => status.textContent)).toContain(t.oneDrive.finishing);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // Never while the request that uses it is out.
    expect(dropSignIn).not.toHaveBeenCalled();
    vi.mocked(getTargets).mockResolvedValue([drive()]);
    await act(async () => again.settle(drive()));
    await waitFor(() => expect(within(row).getByText('erreichbar')).toBeInTheDocument());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('drops a sign-in of the dialog that was not used when it is closed', async () => {
    vi.mocked(getTargets).mockResolvedValue([drive()]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    await userEvent.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: 's1', loginUrl: LOGIN_URL });
    await userEvent.click(within(reSignInDialog()).getByRole('button', { name: t.oneDrive.signIn }));
    await within(reSignInDialog()).findByRole('link', { name: t.oneDrive.openPage });
    await userEvent.click(within(reSignInDialog()).getByRole('button', { name: 'Schließen' }));
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('tests a OneDrive target with sentences of OneDrive', async () => {
    const box = target({ id: 'b1', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true });
    vi.mocked(getTargets).mockResolvedValue([drive(), box]);
    render(<Settings />);
    const row = await rowOf('OneDrive');
    const boxRow = await rowOf('Storage Box');
    // Only a OneDrive target signs in again.
    expect(within(boxRow).queryByRole('button', { name: 'Neu anmelden' })).not.toBeInTheDocument();

    vi.mocked(getTargets).mockResolvedValue([drive({ reachable: false, freeBytes: null, totalBytes: null }), { ...box, reachable: false }]);
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() =>
      expect(within(row).getByRole('status')).toHaveTextContent(
        'Keine Verbindung zu OneDrive. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
      ),
    );
    vi.mocked(getTargets).mockResolvedValue([drive({ freeBytes: null, totalBytes: null }), { ...box, reachable: false }]);
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. Freien Platz meldet OneDrive nicht.'));
    vi.mocked(getTargets).mockResolvedValue([drive(), { ...box, reachable: false }]);
    await userEvent.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. 5 GB, davon 4,9 GB frei.'));
    // A Storage Box keeps its own sentence.
    await userEvent.click(within(boxRow).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(boxRow).getByRole('status')).toHaveTextContent(t.remoteForm.notConnected));
  });

  it('offers OneDrive among the kinds of a new target', async () => {
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const adding = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(adding).getByRole('radio', { name: 'OneDrive' }));
    expect(within(adding).getByLabelText('Name')).toHaveValue('OneDrive');
    expect(within(adding).getByLabelText(t.oneDrive.path)).toHaveValue('Unraid-Backup');
    expect(within(adding).getByRole('button', { name: t.oneDrive.signIn })).toBeInTheDocument();
    expect(within(adding).queryByLabelText('Adresse')).not.toBeInTheDocument();
    expect(within(adding).queryByLabelText('Benutzer')).not.toBeInTheDocument();
  });

  it('makes a OneDrive target, shows it in the list at once and closes', async () => {
    const created = drive();
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockResolvedValue([created]);
    vi.mocked(testOneDrive).mockResolvedValue({ folder: 'new', freeBytes: 4.9e9, totalBytes: 5e9 });
    vi.mocked(addOneDrive).mockResolvedValue(created);
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: 's1', loginUrl: LOGIN_URL });
    vi.mocked(finishSignIn).mockResolvedValueOnce(undefined);
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const adding = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(adding).getByRole('radio', { name: 'OneDrive' }));
    await userEvent.click(within(adding).getByRole('button', { name: t.oneDrive.signIn }));
    await userEvent.click(await within(adding).findByLabelText(t.oneDrive.address));
    await userEvent.paste(ADDRESS);
    await userEvent.click(within(adding).getByRole('button', { name: t.oneDrive.finish }));
    expect(await within(adding).findByText('Verbunden. 5 GB, davon 4,9 GB frei.')).toBeInTheDocument();
    await userEvent.click(within(adding).getByRole('button', { name: 'Ziel anlegen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(addOneDrive).toHaveBeenCalledWith(expect.objectContaining({ kind: 'onedrive', signInId: 's1' }));
    expect(await rowOf('OneDrive')).toHaveTextContent('OneDrive/Unraid-Backup');
    expect(dropSignIn).not.toHaveBeenCalled();
  });

  it('drops the sign-in of the form when the kind is switched', async () => {
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const adding = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await userEvent.click(within(adding).getByRole('radio', { name: 'OneDrive' }));
    vi.mocked(startSignIn).mockResolvedValueOnce({ signInId: 's1', loginUrl: LOGIN_URL });
    await userEvent.click(within(adding).getByRole('button', { name: t.oneDrive.signIn }));
    await within(adding).findByRole('link', { name: t.oneDrive.openPage });
    await userEvent.click(within(adding).getByRole('radio', { name: 'SFTP' }));
    expect(dropSignIn).toHaveBeenCalledExactlyOnceWith('s1');
  });
});

describe('Settings: Google Drive', () => {
  const CLIENT_ID = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
  const USER_CODE = 'WDJB-MJHT';
  const codes = t.errors.codes;
  const texts = t.settings.targets;
  /** What no sentence of a Google Drive target may say (G22). */
  const NOT_GOOGLE = /Der Server|Adresse und Port|Zugang von außen|Platte|Freigabe|Microsoft|OneDrive/;

  // Only setTimeout and clearTimeout are faked: React's own scheduling and the promises keep running.
  const user = userEvent.setup({ delay: null });
  const advance = (ms = SIGN_IN_POLL_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  function gdrive(partial: Partial<TargetView> = {}): TargetView {
    return target({
      id: 'gd1', name: 'Google Drive', kind: 'gdrive', signin: 'ok', takesUploadLimit: true, place: 'Google Drive/Unraid-Backup',
      totalBytes: 15e9, freeBytes: 9.4e9, ...partial,
    });
  }
  const reSignInDialog = () => screen.getByRole('dialog', { name: 'Google Drive: neu anmelden' });

  /** In the dialog „Neu anmelden": „Bei Google anmelden", the code, and the next question answered: signed in as `id`. */
  async function signInInDialog(id = 's1') {
    vi.mocked(startGoogleSignIn).mockResolvedValueOnce({
      signInId: id, userCode: USER_CODE, verificationUrl: 'https://www.google.com/device', expiresAt: new Date(2026, 11, 3, 14, 15).toISOString(),
    });
    vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'signed_in', code: null });
    await user.click(within(reSignInDialog()).getByRole('button', { name: t.googleDrive.signIn }));
    await within(reSignInDialog()).findByText(USER_CODE);
    await advance();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Testing Library waits with setTimeout and moves "Jest" fake timers on by itself; for these it must be told about Vitest's.
    (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { jest?: unknown }).jest;
  });

  it('offers Google Drive among the kinds of a new target', async () => {
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await user.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const adding = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await user.click(within(adding).getByRole('radio', { name: 'Google Drive' }));
    // Without a Google client: that first.
    expect(await within(adding).findByText(t.googleDrive.accessFirst)).toBeInTheDocument();
    // The way of four steps stands in the dialog; the file of Google is chosen in its step 4 (Etappe 11, T6).
    expect(within(adding).queryByLabelText(t.googleAccess.chooseFile)).not.toBeInTheDocument();
    await user.click(within(adding).getByRole('button', { name: /^4\. / }));
    expect(within(adding).getByLabelText(t.googleAccess.chooseFile)).toBeInTheDocument();
    expect(within(adding).queryByLabelText('Name')).not.toBeInTheDocument();
    await user.click(within(adding).getByRole('button', { name: 'Schließen' }));

    // With one: the form of Google Drive.
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    await act(async () => client.invalidateQueries({ queryKey: ['google-client'] }));
    await user.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const again = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await user.click(within(again).getByRole('radio', { name: 'Google Drive' }));
    expect(await within(again).findByLabelText('Name')).toHaveValue('Google Drive');
    expect(within(again).getByLabelText(t.googleDrive.path)).toHaveValue('Unraid-Backup');
    expect(within(again).getByRole('button', { name: t.googleDrive.signIn })).toBeInTheDocument();
    expect(within(again).queryByText(t.googleDrive.accessFirst)).not.toBeInTheDocument();
    expect(within(again).queryByLabelText('Adresse')).not.toBeInTheDocument();
    expect(within(again).queryByLabelText('Benutzer')).not.toBeInTheDocument();
    expect(within(again).queryByRole('button', { name: t.oneDrive.signIn })).not.toBeInTheDocument();
  });

  // Asked for on 20.12.2026: no button of its own for Google beside „Ziel hinzufügen“; the way to the access stands at
  // Google Drive itself (the card of its target, and the form that adds one).
  it('Ziel hinzufügen stands alone under the cards: no link to the Google access and no sentence about it', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive()]);
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    render(<Settings />);
    const ziele = within(bodyOf('ziele'));
    const row = await rowOf('Google Drive');
    const add = ziele.getByRole('button', { name: 'Ziel hinzufügen' });
    expect(add).toHaveClass('sb-btn-main');
    expect(row.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const addRow = add.closest('.st-add-row')!;
    // The page does not even ask for the access any more: nothing here depends on it.
    expect(getGoogleClient).not.toHaveBeenCalled();
    expect(within(addRow as HTMLElement).queryByRole('link')).not.toBeInTheDocument();
    expect(ziele.queryByRole('link', { name: 'Google Drive verbinden' })).not.toBeInTheDocument();
    expect(ziele.queryByText(t.googleAccess.current(CLIENT_ID))).not.toBeInTheDocument();
    expect(ziele.queryByText(t.googleAccess.none)).not.toBeInTheDocument();
    // The part with the four steps, the form, Ersetzen and Entfernen has left the settings (T6).
    expect(screen.queryByRole('heading', { name: t.googleAccess.heading })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.googleAccess.chooseFile)).not.toBeInTheDocument();
  });

  it('the card of a Google Drive target has the link Google-Zugang ändern to /einstellungen/google; no other card has it', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive(), target({ id: 'lokal', name: 'Lokale Platte' })]);
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    render(<Settings />);
    const google = within(await rowOf('Google Drive'));
    const link = google.getByRole('link', { name: 'Google-Zugang ändern' });
    expect(link).toHaveAttribute('href', '/einstellungen/google');
    // Among the quiet buttons of the card, in their look: nothing that asks for attention.
    expect(link).toHaveClass('sb-btn', 'sb-btn-quiet');
    expect(link).not.toHaveClass('sb-btn-accent');
    expect(link.parentElement).toBe(google.getByRole('button', { name: t.settings.targets.reSignIn }).parentElement);
    expect(within(await rowOf('Lokale Platte')).queryByRole('link', { name: 'Google-Zugang ändern' })).not.toBeInTheDocument();
  });

  it('shows client_refused in the row and its sentence on test', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive({ signin: 'client_refused', reachable: false, freeBytes: null, totalBytes: null })]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    expect(row).toHaveTextContent('Google Drive/Unraid-Backup');
    expect(within(row).getByText(texts.clientRefused)).toHaveClass('st-state', 'st-state-error');
    expect(within(row).queryByText('erreichbar')).not.toBeInTheDocument();
    expect(within(row).queryByText('nicht erreichbar')).not.toBeInTheDocument();
    expect(within(row).queryByText(texts.signinExpired)).not.toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Neu anmelden' })).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(texts.testClientRefused));
    expect(within(row).queryByText(texts.testSigninExpiredGoogle)).not.toBeInTheDocument();
    expect(within(row).queryByText(t.googleDrive.notConnected)).not.toBeInTheDocument();
    expect(row.textContent).not.toMatch(NOT_GOOGLE);
  });

  it('shows an expired sign-in of Google in the row and says so in words of Google on test', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive({ signin: 'expired', reachable: false, freeBytes: null, totalBytes: null })]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    expect(within(row).getByText(texts.signinExpired)).toHaveClass('st-state-error');
    expect(within(row).queryByText(texts.clientRefused)).not.toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(texts.testSigninExpiredGoogle));
    expect(within(row).queryByText(texts.testSigninExpired)).not.toBeInTheDocument();
  });

  it('tests a Google Drive target with sentences of Google', async () => {
    vi.mocked(getTargets).mockResolvedValueOnce([gdrive()]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    // A limit that struck: Google Drive was not reached, never the sentence of a disk.
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await user.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(t.googleDrive.notConnected));
    expect(within(row).queryByText(codes.timed_out)).not.toBeInTheDocument();
    vi.mocked(getTargets).mockResolvedValue([gdrive({ reachable: false, freeBytes: null, totalBytes: null })]);
    await user.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() =>
      expect(within(row).getByRole('status')).toHaveTextContent(
        'Keine Verbindung zu Google Drive. Prüf die Internetverbindung des Servers und versuch es in ein paar Minuten noch einmal.',
      ),
    );
    vi.mocked(getTargets).mockResolvedValue([gdrive({ freeBytes: null, totalBytes: null })]);
    await user.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. Freien Platz meldet Google Drive nicht.'));
    vi.mocked(getTargets).mockResolvedValue([gdrive()]);
    await user.click(within(row).getByRole('button', { name: 'Verbindung testen' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Verbunden. 15 GB, davon 9,4 GB frei.'));
    expect(row.textContent).not.toMatch(NOT_GOOGLE);
  });

  it('signs a Google Drive target in again with a code', async () => {
    const expired = gdrive({ signin: 'expired', reachable: false, freeBytes: null, totalBytes: null });
    const fresh = gdrive();
    vi.mocked(getTargets).mockResolvedValue([expired]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    await user.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    expect(within(reSignInDialog()).getByText(texts.reSignInTextGoogle)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInText)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByRole('button', { name: t.oneDrive.signIn })).not.toBeInTheDocument();
    const again = pending<TargetView>();
    vi.mocked(signInAgain).mockReturnValueOnce(again.promise);
    vi.mocked(getTargets).mockResolvedValue([fresh]);
    await signInInDialog();
    expect(signInAgain).toHaveBeenCalledExactlyOnceWith('gd1', 's1');
    expect(within(reSignInDialog()).getAllByRole('status').map((status) => status.textContent)).toContain(texts.testing);
    expect(reSignInDialog().textContent).not.toMatch(NOT_GOOGLE);
    await act(async () => again.settle(fresh));
    expect(await within(reSignInDialog()).findByText(texts.reSignInDone)).toBeInTheDocument();
    // Nothing is left to do in the window.
    expect(within(reSignInDialog()).queryByText(texts.reSignInTextGoogle)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByRole('button', { name: t.googleDrive.signIn })).not.toBeInTheDocument();
    await waitFor(() => expect(within(row).getByText('erreichbar')).toHaveClass('st-state-ok'));
    expect(within(row).queryByText(texts.signinExpired)).not.toBeInTheDocument();
    await user.click(within(reSignInDialog()).getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The app dropped the sign-in with the success: the page drops nothing.
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
    expect(dropSignIn).not.toHaveBeenCalled();
    expect(startSignIn).not.toHaveBeenCalled();
  });

  it('says when the Google Drive target is still not reachable, and goes back to the sign-in when Google refused it too', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive()]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    await user.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockResolvedValueOnce(gdrive({ signin: 'expired', reachable: false }));
    await signInInDialog();
    const sentence = await within(reSignInDialog()).findByText(texts.reSignInStillRefusedGoogle);
    const button = within(reSignInDialog()).getByRole('button', { name: t.googleDrive.signIn });
    expect(sentence.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(reSignInDialog()).getByText(texts.reSignInTextGoogle)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInStillRefused)).not.toBeInTheDocument();
    vi.mocked(signInAgain).mockResolvedValueOnce(gdrive({ reachable: false, freeBytes: null, totalBytes: null }));
    await signInInDialog('s2');
    expect(await within(reSignInDialog()).findByText(texts.reSignInDoneUnreachable)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInStillRefusedGoogle)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('keeps the window at the sentence when Google refuses the access', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive({ signin: 'client_refused', reachable: false })]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    await user.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockResolvedValueOnce(gdrive({ signin: 'client_refused', reachable: false }));
    await signInInDialog();
    expect(await within(reSignInDialog()).findByText(texts.reSignInClientRefused)).toBeInTheDocument();
    // Signing in anew does not help: no button for it, no instruction, no „Angemeldet …" of a success.
    expect(within(reSignInDialog()).queryByRole('button', { name: t.googleDrive.signIn })).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInTextGoogle)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.reSignInDoneUnreachable)).not.toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(texts.signinExpired)).not.toBeInTheDocument();
    await advance(SIGN_IN_POLL_MS * 3);
    expect(within(reSignInDialog()).getByText(texts.reSignInClientRefused)).toBeInTheDocument();
    expect(within(row).getByText(texts.clientRefused)).toBeInTheDocument();
    // A way out.
    await user.click(within(reSignInDialog()).getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('keeps a Google sign-in that went away and drops one that was refused', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive()]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    await user.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(signInAgain).mockRejectedValueOnce(new ApiFailure(404, 'gdrive_signin_not_found'));
    await signInInDialog('s1');
    expect(await within(reSignInDialog()).findByText(codes.gdrive_signin_not_found)).toBeInTheDocument();
    // Gone at the app: nothing to drop (F35).
    expect(dropGoogleSignIn).not.toHaveBeenCalled();

    vi.mocked(signInAgain).mockRejectedValueOnce(new ApiFailure(409, 'gdrive_other_account'));
    await signInInDialog('s2');
    const sentence = await within(reSignInDialog()).findByText(codes.gdrive_other_account);
    expect(
      sentence.compareDocumentPosition(within(reSignInDialog()).getByRole('button', { name: t.googleDrive.signIn })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(reSignInDialog()).queryByText(codes.gdrive_signin_not_found)).not.toBeInTheDocument();
    // The app keeps a refused sign-in; this dialog no longer needs it: dropped once, at Google's route.
    await waitFor(() => expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s2'));
    expect(dropSignIn).not.toHaveBeenCalled();

    vi.mocked(signInAgain).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await signInInDialog('s3');
    expect(await within(reSignInDialog()).findByText(t.googleDrive.notConnected)).toBeInTheDocument();
    expect(within(reSignInDialog()).queryByText(codes.timed_out)).not.toBeInTheDocument();
    expect(dropGoogleSignIn).toHaveBeenLastCalledWith('s3');
    expect(reSignInDialog().textContent).not.toMatch(NOT_GOOGLE);
  });

  it('drops a Google sign-in of the dialog that was not used when it is closed, and one whose answer comes later', async () => {
    vi.mocked(getTargets).mockResolvedValue([gdrive({ signin: 'expired', reachable: false })]);
    render(<Settings />);
    const row = await rowOf('Google Drive');
    await user.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    vi.mocked(startGoogleSignIn).mockResolvedValueOnce({
      signInId: 's1', userCode: USER_CODE, verificationUrl: 'https://www.google.com/device', expiresAt: new Date(2026, 11, 3, 14, 15).toISOString(),
    });
    await user.click(within(reSignInDialog()).getByRole('button', { name: t.googleDrive.signIn }));
    await within(reSignInDialog()).findByText(USER_CODE);
    await user.click(within(reSignInDialog()).getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');

    // signInAgain out when the dialog closes: never dropped while out; the answer brings the list up to date only.
    await user.click(within(row).getByRole('button', { name: 'Neu anmelden' }));
    const again = pending<TargetView>();
    vi.mocked(signInAgain).mockReturnValueOnce(again.promise);
    await signInInDialog('s2');
    await waitFor(() => expect(signInAgain).toHaveBeenCalledTimes(1));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(dropGoogleSignIn).toHaveBeenCalledTimes(1);
    vi.mocked(getTargets).mockResolvedValue([gdrive()]);
    await act(async () => again.settle(gdrive()));
    await waitFor(() => expect(within(row).getByText('erreichbar')).toBeInTheDocument());
    expect(screen.queryByText(texts.reSignInDone)).not.toBeInTheDocument();
    expect(dropGoogleSignIn).toHaveBeenCalledTimes(1);
  });

  it('makes a Google Drive target, shows it in the list at once and closes', async () => {
    const created = gdrive();
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(getTargets).mockResolvedValueOnce([]).mockResolvedValue([created]);
    vi.mocked(testGoogleDrive).mockResolvedValue({ folder: 'new', freeBytes: 9.4e9, totalBytes: 15e9 });
    vi.mocked(addGoogleDrive).mockResolvedValue(created);
    vi.mocked(startGoogleSignIn).mockResolvedValueOnce({
      signInId: 's1', userCode: USER_CODE, verificationUrl: 'https://www.google.com/device', expiresAt: new Date(2026, 11, 3, 14, 15).toISOString(),
    });
    vi.mocked(googleSignInState).mockResolvedValueOnce({ phase: 'signed_in', code: null });
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await user.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const adding = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await user.click(within(adding).getByRole('radio', { name: 'Google Drive' }));
    await user.click(await within(adding).findByRole('button', { name: t.googleDrive.signIn }));
    await within(adding).findByText(USER_CODE);
    await advance();
    expect(await within(adding).findByText('Verbunden. 15 GB, davon 9,4 GB frei.')).toBeInTheDocument();
    await user.click(within(adding).getByRole('button', { name: 'Ziel anlegen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(addGoogleDrive).toHaveBeenCalledWith(expect.objectContaining({ kind: 'gdrive', signInId: 's1' }));
    expect(await rowOf('Google Drive')).toHaveTextContent('Google Drive/Unraid-Backup');
    expect(dropGoogleSignIn).not.toHaveBeenCalled();
  });

  it('drops the sign-in of the form when the kind is switched', async () => {
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: CLIENT_ID });
    vi.mocked(startGoogleSignIn).mockResolvedValueOnce({
      signInId: 's1', userCode: USER_CODE, verificationUrl: 'https://www.google.com/device', expiresAt: new Date(2026, 11, 3, 14, 15).toISOString(),
    });
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    await user.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    const adding = screen.getByRole('dialog', { name: 'Ziel hinzufügen' });
    await user.click(within(adding).getByRole('radio', { name: 'Google Drive' }));
    await user.click(await within(adding).findByRole('button', { name: t.googleDrive.signIn }));
    await within(adding).findByText(USER_CODE);
    await user.click(within(adding).getByRole('radio', { name: 'OneDrive' }));
    expect(dropGoogleSignIn).toHaveBeenCalledExactlyOnceWith('s1');
    expect(dropSignIn).not.toHaveBeenCalled();
  });
});

describe('Settings: the care of a target (Etappe 7)', () => {
  const codes = t.errors.codes;
  const user = userEvent.setup({ delay: null });
  const NOW = new Date(2026, 11, 10, 12, 0);

  /** The check of a target as the server sends it; by default a target never checked. */
  function checkView(partial: Partial<TargetCheckView> = {}): TargetCheckView {
    return {
      percent: 5,
      lastCompleteAt: null,
      result: null,
      resultAt: null,
      dueAt: new Date(2026, 11, 14, 4, 0).toISOString(),
      open: null,
      damage: null,
      downloadEstimateBytes: null,
      ...partial,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a card says Einstellungen gesichert with the time or noch nicht', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Mit Stand', appSettingsSavedAt: new Date(2026, 11, 10, 3, 14).toISOString() }),
      target({ id: 'b', name: 'Ohne Stand' }),
    ]);
    render(<Settings />);
    expect(within(await rowOf('Mit Stand')).getByText('Einstellungen gesichert: heute 03:14')).toBeInTheDocument();
    expect(within(await rowOf('Ohne Stand')).getByText('Einstellungen gesichert: noch nicht')).toBeInTheDocument();
  });

  it('a card says the check line for ok, never and open', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Ok', check: checkView({ percent: 10, lastCompleteAt: new Date(2026, 10, 20, 4, 0).toISOString(), result: 'ok' }) }),
      target({ id: 'b', name: 'Nie', check: checkView() }),
      target({ id: 'c', name: 'Offen', check: checkView({ open: { partsDone: 3, parts: 5, startedAt: new Date(2026, 11, 2, 4, 0).toISOString() } }) }),
    ]);
    render(<Settings />);
    expect(within(await rowOf('Ok')).getByText('Geprüft: Stichprobe 10 % am 20.11.2026, in Ordnung')).toBeInTheDocument();
    expect(within(await rowOf('Nie')).getByText('Geprüft: noch nicht. Die erste Prüfung kommt am 14.12.2026.')).toBeInTheDocument();
    expect(
      within(await rowOf('Offen')).getByText('Prüfung begonnen am 02.12.2026: 3 von 5 Teilen geprüft. Sie geht beim nächsten passenden Backup weiter oder mit „Jetzt prüfen“.'),
    ).toBeInTheDocument();
  });

  it('Jetzt prüfen starts a check, and its error stands below the card', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ check: checkView() })]);
    vi.mocked(checkTargetNow).mockResolvedValueOnce({ runId: 'r1' }).mockRejectedValueOnce(new ApiFailure(409, 'check_held'));
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    await user.click(within(row).getByRole('button', { name: 'Jetzt prüfen' }));
    expect(checkTargetNow).toHaveBeenCalledExactlyOnceWith('t1');
    expect(within(row).queryByRole('alert')).not.toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Jetzt prüfen' }));
    expect(await within(row).findByRole('alert')).toHaveTextContent(codes.check_held);
  });

  it('Stichprobe offers 1, 2, 5, 10, 20 and saves with PATCH; over the internet the download sentence with its size', async () => {
    const inNet = target({ id: 'b', name: 'Im Netz', kind: 'sftp', takesUploadLimit: true, check: checkView({ downloadEstimateBytes: 2_500_000_000 }) });
    vi.mocked(getTargets)
      .mockResolvedValueOnce([target({ id: 'a', name: 'Im Haus', check: checkView() }), inNet])
      .mockResolvedValue([target({ id: 'a', name: 'Im Haus', check: checkView({ percent: 10 }) }), inNet]);
    vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: false });
    render(<Settings />);
    const home = await rowOf('Im Haus');
    const select = within(home).getByRole('combobox', { name: 'Stichprobe' });
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['1 %', '2 %', '5 %', '10 %', '20 %']);
    expect(select).toHaveValue('5');
    expect(select).toHaveAccessibleDescription(t.settings.targets.check.percentHint);
    await user.selectOptions(select, '10');
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('a', { checkPercent: 10 });
    await waitFor(() => expect(within(home).getByRole('combobox', { name: 'Stichprobe' })).toHaveValue('10'));
    // Only the target over the internet says what a check downloads.
    expect(within(home).queryByText(/lädt etwa/)).not.toBeInTheDocument();
    expect(within(await rowOf('Im Netz')).getByText(t.settings.targets.check.download(formatBytes(2_500_000_000)).replace(/\s+/g, ' '))).toBeInTheDocument();
  });

  it('a refused sample stands beside the field', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ check: checkView() })]);
    vi.mocked(patchTarget).mockRejectedValue(new ApiFailure(400, 'invalid_input'));
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    await user.selectOptions(within(row).getByRole('combobox', { name: 'Stichprobe' }), '20');
    expect(await within(row).findByRole('alert')).toBeInTheDocument();
    expect(within(row).getByRole('combobox', { name: 'Stichprobe' })).toHaveValue('5');
  });

  it('a damaged check shows the red box with the text of Design 4.10, the only-target sentence only with one target', async () => {
    const damaged = checkView({
      result: 'damaged',
      resultAt: new Date(2026, 11, 9, 4, 0).toISOString(),
      damage: { errors: 2, brokenPacks: 1, repairIndex: false },
    });
    vi.mocked(getTargets).mockResolvedValue([target({ check: damaged })]);
    const { unmount } = render(<Settings />);
    const row = await rowOf('Lokale Platte');
    for (const paragraph of t.settings.targets.check.damaged.body('Lokale Platte', '09.12.2026', true)) {
      expect(within(row).getByText(paragraph)).toBeInTheDocument();
    }
    expect(within(row).getByText('„Lokale Platte“ ist beschädigt.')).toBeInTheDocument();
    expect(within(row).getByText('Das ist dein einziges Ziel. Leg bald ein zweites an.')).toBeInTheDocument();
    expect(within(row).queryByText('Deine anderen Ziele sind davon nicht betroffen.')).not.toBeInTheDocument();
    // A damaged target has no line „Geprüft: …"; its box speaks.
    expect(within(row).queryByText(/^Geprüft:/)).not.toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Jetzt prüfen' })).toBeInTheDocument();
    unmount();
    client.clear();

    vi.mocked(getTargets).mockResolvedValue([target({ check: damaged }), target({ id: 't2', name: 'Zweites Ziel', check: checkView() })]);
    render(<Settings />);
    const first = await rowOf('Lokale Platte');
    expect(within(first).getByText('Deine anderen Ziele sind davon nicht betroffen.')).toBeInTheDocument();
    expect(within(first).queryByText(/einziges Ziel/)).not.toBeInTheDocument();
    expect(within(await rowOf('Zweites Ziel')).queryByText(/beschädigt/)).not.toBeInTheDocument();
  });

  it('a taken-over target shows the red box with Ziel hier entfernen and Hier weiter sichern; Hier weiter sichern asks first and then shows pending', async () => {
    const takenAt = new Date(2026, 11, 3, 14, 30).toISOString();
    const taken = target({ takenOverAt: takenAt, check: checkView() });
    vi.mocked(getTargets).mockResolvedValue([taken]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(
      within(row).getByText('Ein anderer Server hat dieses Ziel am 03.12.2026 um 14:30 übernommen. Diese App sichert nicht mehr hierher.'),
    ).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Ziel hier entfernen' })).toBeInTheDocument();
    // A check of a target that is no longer backed up here is not offered.
    expect(within(row).queryByRole('button', { name: 'Jetzt prüfen' })).not.toBeInTheDocument();

    // The question comes first; nothing is sent while it stands.
    await user.click(within(row).getByRole('button', { name: 'Hier weiter sichern' }));
    const dialog = screen.getByRole('dialog', { name: 'Wieder hierher sichern?' });
    expect(within(dialog).getByText(t.settings.targets.takeBack.body('Lokale Platte', '03.12.2026', '14:30'))).toBeInTheDocument();
    expect(takeBackTarget).not.toHaveBeenCalled();

    // A failure leaves the card as it was and the question open.
    vi.mocked(takeBackTarget).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    await user.click(within(dialog).getByRole('button', { name: 'Ja, hier weiter sichern' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Wieder hierher sichern?' })).toBeInTheDocument();
    expect(within(row).queryByText(t.settings.targets.takeBack.pending)).not.toBeInTheDocument();

    vi.mocked(takeBackTarget).mockResolvedValueOnce(undefined);
    vi.mocked(getTargets).mockResolvedValue([{ ...taken, takenOverAt: null, takeBackPending: true }]);
    await user.click(within(dialog).getByRole('button', { name: 'Ja, hier weiter sichern' }));
    expect(takeBackTarget).toHaveBeenLastCalledWith('t1');
    expect(await within(row).findByText(t.settings.targets.takeBack.pending)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Hier weiter sichern' })).not.toBeInTheDocument();
  });

  it('Abbrechen in the question sends nothing and Ziel hier entfernen opens the question of removing', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ takenOverAt: new Date(2026, 11, 3, 14, 30).toISOString(), check: checkView() })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    await user.click(within(row).getByRole('button', { name: 'Hier weiter sichern' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(takeBackTarget).not.toHaveBeenCalled();
    await user.click(within(row).getByRole('button', { name: 'Ziel hier entfernen' }));
    expect(screen.getByRole('dialog', { name: t.settings.targets.removeTitle('Lokale Platte') })).toBeInTheDocument();
  });

  it('an unconfirmed other writer shows the line and Der alte Server ist aus', async () => {
    const writer = target({ otherWriter: { at: new Date(2026, 11, 9, 22, 5).toISOString() }, check: checkView() });
    vi.mocked(getTargets).mockResolvedValue([writer]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(within(row).getByText('In diesem Ziel sichert noch ein anderer Server, zuletzt gestern um 22:05.')).toBeInTheDocument();
    vi.mocked(getTargets).mockResolvedValue([{ ...writer, otherWriter: null }]);
    await user.click(within(row).getByRole('button', { name: 'Der alte Server ist aus' }));
    expect(ackOtherWriter).toHaveBeenCalledExactlyOnceWith('t1');
    await waitFor(() => expect(within(row).queryByText(/sichert noch ein anderer Server/)).not.toBeInTheDocument());
  });

  it('a target without a stranger shows none of the boxes', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ check: checkView() })]);
    render(<Settings />);
    const row = await rowOf('Lokale Platte');
    expect(within(row).queryByRole('button', { name: 'Hier weiter sichern' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Der alte Server ist aus' })).not.toBeInTheDocument();
    expect(within(row).queryByText(/beschädigt/)).not.toBeInTheDocument();
  });

  it('Ziel hier entfernen is off while entries use a taken-over target, with the sentence and the names; not used, it works', async () => {
    const takenAt = new Date(2026, 11, 3, 14, 30).toISOString();
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Genutzt', takenOverAt: takenAt, check: checkView(), inUse: true, usedBy: ['Dokumente', 'Fotos'] }),
      target({ id: 'b', name: 'Frei', takenOverAt: takenAt, check: checkView(), inUse: false }),
    ]);
    render(<Settings />);
    const used = await rowOf('Genutzt');
    const button = within(used).getByRole('button', { name: 'Ziel hier entfernen' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(
      within(used).getByText('Entfernen geht erst, wenn kein Eintrag mehr dieses Ziel nutzt. Genutzt von: Dokumente, Fotos.'),
    ).toBeInTheDocument();
    expect(button).toHaveAccessibleDescription('Entfernen geht erst, wenn kein Eintrag mehr dieses Ziel nutzt. Genutzt von: Dokumente, Fotos.');
    await user.click(button);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const free = await rowOf('Frei');
    const freeButton = within(free).getByRole('button', { name: 'Ziel hier entfernen' });
    expect(freeButton).not.toHaveAttribute('aria-disabled');
    expect(within(free).queryByText(/Entfernen geht erst/)).not.toBeInTheDocument();
    await user.click(freeButton);
    expect(screen.getByRole('dialog', { name: t.settings.targets.removeTitle('Frei') })).toBeInTheDocument();
  });

  it('a taken-over card offers no Jetzt aufräumen; a target not taken over does', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Übernommen', takenOverAt: new Date(2026, 11, 3, 14, 30).toISOString(), check: checkView() }),
      target({ id: 'b', name: 'Eigenes', check: checkView() }),
    ]);
    render(<Settings />);
    expect(within(await rowOf('Übernommen')).queryByRole('button', { name: 'Jetzt aufräumen' })).not.toBeInTheDocument();
    expect(within(await rowOf('Eigenes')).getByRole('button', { name: 'Jetzt aufräumen' })).toBeInTheDocument();
  });

  it('a card with a damaged check or a taken-over target stands first, with the cards that have an error; the badge stays', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Gesund', check: checkView() }),
      target({ id: 'b', name: 'Beschädigt', check: checkView({ result: 'damaged', resultAt: new Date(2026, 11, 9, 4, 0).toISOString() }) }),
      target({ id: 'c', name: 'Übernommen', takenOverAt: new Date(2026, 11, 3, 14, 30).toISOString(), check: checkView() }),
      target({ id: 'd', name: 'Fehler', reachable: false, kind: 'nas' }),
      target({ id: 'e', name: 'Gesund zwei', check: checkView() }),
    ]);
    render(<Settings />);
    await rowOf('Gesund');
    const names = [...document.querySelectorAll('li[data-target-id] > details > summary .st-name')].map((heading) => heading.textContent);
    expect(names).toEqual(['Beschädigt', 'Übernommen', 'Fehler', 'Gesund', 'Gesund zwei']);
    // The order only: the badge of the taken-over card still says erreichbar.
    expect(within(await rowOf('Übernommen')).getByText(t.settings.targets.reachable)).toBeInTheDocument();
  });

  it('a first check that is already overdue says so, and an open round goes on with the next fitting backup or Jetzt prüfen', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Überfällig', check: checkView({ dueAt: new Date(2026, 10, 5, 4, 0).toISOString() }) }),
      target({
        id: 'b',
        name: 'Offen',
        check: checkView({ open: { partsDone: 3, parts: 5, startedAt: new Date(2026, 11, 2, 4, 0).toISOString() } }),
      }),
    ]);
    render(<Settings />);
    expect(
      within(await rowOf('Überfällig')).getByText(
        'Geprüft: noch nicht. Die erste Prüfung ist fällig; sie kommt mit dem nächsten passenden Backup oder mit „Jetzt prüfen“.',
      ),
    ).toBeInTheDocument();
    expect(within(await rowOf('Überfällig')).queryByText(/kommt am/)).not.toBeInTheDocument();
    expect(
      within(await rowOf('Offen')).getByText(
        'Prüfung begonnen am 02.12.2026: 3 von 5 Teilen geprüft. Sie geht beim nächsten passenden Backup weiter oder mit „Jetzt prüfen“.',
      ),
    ).toBeInTheDocument();
  });

  it('the key dialog says appSettingsShared', async () => {
    render(<Settings />);
    await user.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    const shared = within(keyDialog()).getByText(t.settings.key.appSettingsShared);
    expect(shared).toBeInTheDocument();
    // The field follows it: the paragraph keeps the gap the other dialogs have before a field (auth-intro), so the
    // label „Passwort deines Kontos“ does not touch it.
    expect(shared).toHaveClass('auth-intro');
    expect(shared.nextElementSibling?.querySelector('.auth-field')).not.toBeNull();
  });

  it('the key dialog says beside Drucken that a second sheet is printed, once the key is shown', async () => {
    vi.mocked(revealEmergencyKey).mockResolvedValue({ emergencyKey: KEY });
    const sentence = 'Beim Drucken kommt ein zweites Blatt „Im Notfall“ mit. Fehlt es bei deinem Ausdruck, druck ihn noch einmal.';
    render(<Settings />);
    await user.click(screen.getByRole('button', { name: 'Notfallschlüssel anzeigen' }));
    expect(within(keyDialog()).queryByText(sentence)).not.toBeInTheDocument();
    await user.type(within(keyDialog()).getByLabelText('Passwort deines Kontos'), ACCOUNT_PASSWORD);
    await user.click(within(keyDialog()).getByRole('button', { name: 'Anzeigen' }));
    await screen.findByText(KEY);
    expect(within(keyDialog()).getByText(sentence)).toBeInTheDocument();
  });

  it('Hilfe: three tiles to /hilfe#emergencyServer, #password, #update and Alle Hilfethemen to /hilfe', () => {
    render(<Settings />);
    const help = within(bodyOf('hilfe'));
    const tiles = help.getAllByRole('listitem').map((item) => within(item).getByRole('link'));
    expect(tiles.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Im Notfall: ein neuer Server', '/hilfe#emergencyServer'],
      ['Passwort vergessen', '/hilfe#password'],
      ['Aktualisieren', '/hilfe#update'],
    ]);
    for (const link of tiles) expect(link).toHaveClass('tile');
    const all = help.getByRole('link', { name: 'Alle Hilfethemen' });
    expect(all).toHaveAttribute('href', '/hilfe');
    // The last link of the page, after the tiles; the old link „Hilfe“ is gone.
    expect(tiles[2]!.compareDocumentPosition(all) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Hilfe' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link').at(-1)).toBe(all);
  });
});

describe('Settings: six bands that open and close (Etappe 11)', () => {
  const STORED = 'ub.settings.open';
  const stored = () => localStorage.getItem(STORED);
  const BAND_IDS = ['ziele', 'zeitplan', 'benachrichtigungen', 'home-assistant', 'sicherheit', 'konto', 'hilfe'];
  /** Never answers: the query stays loading. */
  const never = <T,>() => new Promise<T>(() => undefined);

  const summaryOf = (id: string) => foldOf(id).querySelector<HTMLElement>(':scope > summary')!;
  const lineOf = (id: string) => summaryOf(id).querySelector<HTMLElement>('.fold-line')!;
  /** The words of the line of a band or card. */
  const lineText = (id: string) => lineOf(id).querySelector(':scope > span')!.textContent;
  /** The level of the sign before the line, or null. */
  const attentionOf = (id: string) => lineOf(id).querySelector(':scope > .si')?.getAttribute('data-kind') ?? null;
  const isOpen = (id: string) => foldOf(id).hasAttribute('open');

  const email: EmailChannelView = {
    enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true,
    lastOkAt: null, failingSince: null, lastFailure: null, waiting: 0, pinnedCert: null,
    provider: 'other', host: 'mail.example.org', port: 587, security: 'starttls', user: 'ich@example.org',
    from: 'ich@example.org', to: 'du@example.org', passwordSet: true,
  };
  const ha: HaChannelView = {
    enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true,
    lastOkAt: null, failingSince: null, lastFailure: null, waiting: 0, pinnedCert: null,
    address: 'http://127.0.0.1:8123', service: 'mobile_app_handy', serviceLabel: 'Handy-App: handy', tokenSet: true,
  };
  const telegram: TelegramChannelView = {
    enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false,
    lastOkAt: null, failingSince: null, lastFailure: null, waiting: 0, pinnedCert: null,
    chatId: '4711', chatLabel: 'Familie', tokenSet: true,
  };
  const damaged: TargetCheckView = {
    percent: 5, lastCompleteAt: null, result: 'damaged', resultAt: new Date(2026, 11, 9, 4, 0).toISOString(),
    dueAt: new Date(2026, 11, 14, 4, 0).toISOString(), open: null, damage: null, downloadEstimateBytes: null,
  };
  const unplugged = (id: string, name: string) => target({ id, name, kind: 'usb', reachable: false });
  const unreachableBox = (id: string, name: string) =>
    target({ id, name, kind: 'storagebox', reachable: false, takesUploadLimit: true, place: 'u1.example.org/backup' });

  it('without a key: Ziele open, the rest closed; the only card open; a card with a problem open; nothing stored (L15)', async () => {
    localStorage.clear();
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Erste Platte' }),
      target({ id: 'b', name: 'Zweite Platte' }),
      unplugged('c', 'USB-Platte'),
    ]);
    render(<Settings />);
    await rowOf('USB-Platte');
    expect(BAND_IDS.filter(isOpen)).toEqual(['ziele']);
    expect(isOpen('ziel-a')).toBe(false);
    expect(isOpen('ziel-b')).toBe(false);
    expect(isOpen('ziel-c')).toBe(true);
    expect(stored()).toBeNull();
    cleanup();
    client.clear();

    // The only card is open.
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' })]);
    render(<Settings />);
    await rowOf('Erste Platte');
    expect(isOpen('ziel-a')).toBe(true);
    expect(stored()).toBeNull();
  });

  it('each toggle stores {"open":[…]} with the whole state; ids of removed targets fall out', async () => {
    localStorage.clear();
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' }), target({ id: 'b', name: 'Zweite Platte' })]);
    render(<Settings />);
    await rowOf('Zweite Platte');
    await userEvent.click(summaryOf('zeitplan'));
    expect(isOpen('zeitplan')).toBe(true);
    expect(JSON.parse(stored()!)).toEqual({ open: ['ziele', 'zeitplan'] });
    await userEvent.click(summaryOf('ziel-b'));
    expect(JSON.parse(stored()!)).toEqual({ open: ['ziele', 'zeitplan', 'ziel-b'] });
    await userEvent.click(summaryOf('ziele'));
    expect(isOpen('ziele')).toBe(false);
    expect(JSON.parse(stored()!)).toEqual({ open: ['zeitplan', 'ziel-b'] });
    cleanup();
    client.clear();

    // From {"all":true} the full list without the one just closed; a target that is gone falls out.
    localStorage.setItem(STORED, '{"open":["ziele","ziel-weg","ziel-a"]}');
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' })]);
    render(<Settings />);
    await rowOf('Erste Platte');
    await userEvent.click(summaryOf('konto'));
    expect(JSON.parse(stored()!)).toEqual({ open: ['ziele', 'ziel-a', 'konto'] });
    cleanup();
    client.clear();

    localStorage.setItem(STORED, '{"all":true}');
    render(<Settings />);
    await rowOf('Erste Platte');
    await userEvent.click(summaryOf('hilfe'));
    expect(JSON.parse(stored()!)).toEqual({ open: ['ziele', 'zeitplan', 'benachrichtigungen', 'home-assistant', 'sicherheit', 'konto', 'ziel-a'] });
    // Only ids: no name, no path.
    expect(stored()).not.toMatch(/Platte|mnt/);
  });

  it('an unreadable key counts as none: the defaults hold', async () => {
    localStorage.setItem(STORED, '{"open":"ziele"}');
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    expect(BAND_IDS.filter(isOpen)).toEqual(['ziele']);
  });

  it('Alle aufklappen stores {"all":true} and names itself Alle zuklappen; that stores {"open":[]}; the focus stays', async () => {
    localStorage.clear();
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' }), target({ id: 'b', name: 'Zweite Platte' })]);
    render(<Settings />);
    await rowOf('Zweite Platte');
    const button = screen.getByRole('button', { name: 'Alle aufklappen' });
    await userEvent.click(button);
    expect(stored()).toBe('{"all":true}');
    expect(button).toHaveAccessibleName('Alle zuklappen');
    expect(button).toHaveFocus();
    expect([...BAND_IDS, 'ziel-a', 'ziel-b'].every(isOpen)).toBe(true);
    await userEvent.click(button);
    expect(stored()).toBe('{"open":[]}');
    expect(button).toHaveAccessibleName('Alle aufklappen');
    expect(button).toHaveFocus();
    expect([...BAND_IDS, 'ziel-a', 'ziel-b'].some(isOpen)).toBe(false);
    // Opening every one by hand makes it „Alle zuklappen“ too.
    for (const id of [...BAND_IDS, 'ziel-a', 'ziel-b']) await userEvent.click(summaryOf(id));
    expect(button).toHaveAccessibleName('Alle zuklappen');
  });

  it('#konto, #ziel-<id> and #zeitplan-je-art open their band (and card) and put the focus on the summary or the caption', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      localStorage.clear();
      vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' }), target({ id: 'b', name: 'Zweite Platte' })]);
      render(<Settings />, '/einstellungen#konto');
      await waitFor(() => expect(summaryOf('konto')).toHaveFocus());
      expect(isOpen('konto')).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
      expect(JSON.parse(stored()!).open).toContain('konto');
      cleanup();
      client.clear();

      localStorage.setItem(STORED, '{"open":[]}');
      render(<Settings />, '/einstellungen#ziel-b');
      await waitFor(() => expect(summaryOf('ziel-b')).toHaveFocus());
      expect(isOpen('ziele')).toBe(true);
      expect(isOpen('ziel-b')).toBe(true);
      expect(isOpen('ziel-a')).toBe(false);
      expect(JSON.parse(stored()!)).toEqual({ open: ['ziele', 'ziel-b'] });
      cleanup();
      client.clear();

      localStorage.setItem(STORED, '{"open":[]}');
      render(<Settings />, '/einstellungen#zeitplan-je-art');
      const caption = await screen.findByText('Zeitplan je Art', { selector: 'caption' });
      await waitFor(() => expect(caption).toHaveFocus());
      expect(caption).toHaveAttribute('tabindex', '-1');
      expect(isOpen('ziele')).toBe(true);
      expect(JSON.parse(stored()!)).toEqual({ open: ['ziele'] });
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('an anchor that changes on the open page takes the focus a moment later, after the browser dropped it', async () => {
    localStorage.setItem(STORED, '{"open":[]}');
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />, '/einstellungen');
    await rowOf('Lokale Platte');
    // Chrome runs the popstate first and only then scrolls to the anchor and drops the focus.
    act(() => {
      void go('/einstellungen#konto');
    });
    (document.activeElement as HTMLElement | null)?.blur();
    await waitFor(() => expect(summaryOf('konto')).toHaveFocus());
    expect(isOpen('konto')).toBe(true);
  });

  it('the link under the timeline leads to the table: its band opens and its caption takes the focus', async () => {
    localStorage.setItem(STORED, '{"open":["zeitplan"]}');
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />, '/einstellungen');
    await rowOf('Lokale Platte');
    const link = within(bodyOf('zeitplan')).getByRole('link', { name: 'Zur Tabelle „Zeitplan je Art“' });
    expect(within(bodyOf('zeitplan')).getByText(/Eigene Zeitpläne für ein Ziel oder eine Art/)).toContainElement(link);
    await userEvent.click(link);
    await waitFor(() => expect(screen.getByText('Zeitplan je Art', { selector: 'caption' })).toHaveFocus());
    expect(isOpen('ziele')).toBe(true);
    expect(seen?.hash).toBe('#zeitplan-je-art');
  });

  it('an unknown anchor does nothing', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      localStorage.clear();
      vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' }), target({ id: 'b', name: 'Zweite Platte' })]);
      for (const hash of ['#gibt-es-nicht', '#ziel-weg']) {
        render(<Settings />, `/einstellungen${hash}`);
        await rowOf('Zweite Platte');
        expect(BAND_IDS.filter(isOpen)).toEqual(['ziele']);
        expect(stored()).toBeNull();
        cleanup();
        client.clear();
      }
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('a malformed anchor (#50%) breaks nothing: the page stands and does as with an unknown one (M4)', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      localStorage.clear();
      vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' })]);
      render(<Settings />, '/einstellungen#50%');
      expect(seen?.hash).toBe('#50%');
      expect(screen.getByRole('heading', { level: 1, name: 'Einstellungen' })).toBeInTheDocument();
      await rowOf('Erste Platte');
      expect(BAND_IDS.filter(isOpen)).toEqual(['ziele']);
      // Moving on to a good anchor still works.
      act(() => {
        void go('/einstellungen#konto');
      });
      await waitFor(() => expect(isOpen('konto')).toBe(true));
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  type LineCase = [band: string, when: string, setup: () => void, line: string, attention: 'error' | 'warning' | null];
  const LINES: LineCase[] = [
    ['ziele', 'it loads', () => vi.mocked(getTargets).mockReturnValue(never()), 'Lädt …', null],
    ['ziele', 'it fails', () => vi.mocked(getTargets).mockRejectedValue(new ApiFailure(0, 'network')), 'Die Ziele lassen sich gerade nicht laden.', 'error'],
    ['ziele', 'there is none', () => vi.mocked(getTargets).mockResolvedValue([]), 'Noch kein Ziel.', null],
    ['ziele', 'one is fine', () => vi.mocked(getTargets).mockResolvedValue([target()]), '1 Ziel', null],
    ['ziele', 'one of three lacks its USB-Platte', () => vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'A' }), target({ id: 'b', name: 'B' }), unplugged('c', 'C'),
    ]), '3 Ziele, 1 braucht dich', 'warning'],
    ['ziele', 'two of three need him, one badly', () => vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'A' }), unreachableBox('b', 'B'), unplugged('c', 'C'),
    ]), '3 Ziele, 2 brauchen dich', 'error'],
    ['ziele', 'a check found damage', () => vi.mocked(getTargets).mockResolvedValue([target({ check: damaged })]), '1 Ziel, 1 braucht dich', 'error'],
    ['ziele', 'another server took it over', () => vi.mocked(getTargets).mockResolvedValue([
      target({ takenOverAt: new Date(2026, 11, 9, 4, 0).toISOString() }),
    ]), '1 Ziel, 1 braucht dich', 'error'],
    ['ziele', 'another server still writes', () => vi.mocked(getTargets).mockResolvedValue([
      target({ otherWriter: { at: new Date(2026, 11, 9, 22, 5).toISOString() } }),
    ]), '1 Ziel, 1 braucht dich', 'warning'],
    ['ziele', 'a sign-in expired', () => vi.mocked(getTargets).mockResolvedValue([
      target({ kind: 'onedrive', signin: 'expired', reachable: false, takesUploadLimit: true }),
    ]), '1 Ziel, 1 braucht dich', 'error'],
    ['zeitplan', 'it loads', () => vi.mocked(getDefaultSchedule).mockReturnValue(never()), 'Lädt …', null],
    ['zeitplan', 'the schedule fails', () => vi.mocked(getDefaultSchedule).mockRejectedValue(new ApiFailure(0, 'network')), 'Der Zeitplan lässt sich gerade nicht laden.', 'error'],
    ['zeitplan', 'the switch fails', () => vi.mocked(getGeneralSettings).mockRejectedValue(new ApiFailure(0, 'network')), 'Der Zeitplan lässt sich gerade nicht laden.', 'error'],
    ['zeitplan', 'the schedule cannot be read', () => vi.mocked(getDefaultSchedule).mockResolvedValue({ schedule: null }),
      'nicht lesbar, bitte neu einstellen · verpasste Backups werden nachgeholt', 'warning'],
    ['zeitplan', 'missed backups are caught up', () => undefined, 'täglich 03:00 · verpasste Backups werden nachgeholt', null],
    ['zeitplan', 'missed backups are not caught up', () => vi.mocked(getGeneralSettings).mockResolvedValue({ catchUpMissed: false, language: 'de' }),
      'täglich 03:00 · verpasste Backups werden nicht nachgeholt', null],
    ['benachrichtigungen', 'it loads', () => vi.mocked(getNotify).mockReturnValue(never()), 'Lädt …', null],
    ['benachrichtigungen', 'it fails', () => vi.mocked(getNotify).mockRejectedValue(new ApiFailure(0, 'network')), 'Die Benachrichtigungen lassen sich gerade nicht laden.', 'error'],
    ['benachrichtigungen', 'nothing is set up', () => undefined, 'Noch nichts eingerichtet.', null],
    ['benachrichtigungen', 'e-mail is on', () => vi.mocked(getNotify).mockResolvedValue({ email, ha: null, telegram: null, ntfy: null, gotify: null, discord: null, demo: false }),
      'E-Mail an · Home Assistant nicht eingerichtet', null],
    ['benachrichtigungen', 'e-mail is off and Home Assistant on', () => vi.mocked(getNotify).mockResolvedValue({ email: { ...email, enabled: false }, ha, telegram: null, ntfy: null, gotify: null, discord: null, demo: false }),
      'E-Mail aus · Home Assistant an', null],
    ['benachrichtigungen', 'nothing arrives by Home Assistant', () => vi.mocked(getNotify).mockResolvedValue({
      email: null, ha: { ...ha, failingSince: new Date(2026, 11, 9, 4, 0).toISOString(), lastFailure: 'ha_unreachable' }, telegram: null, ntfy: null, gotify: null, discord: null, demo: false,
    }), 'E-Mail nicht eingerichtet · Home Assistant kommt nicht an', 'error'],
    // Telegram is named once it is set up; who does not use it reads the line as before.
    ['benachrichtigungen', 'only Telegram is set up', () => vi.mocked(getNotify).mockResolvedValue({ email: null, ha: null, telegram, ntfy: null, gotify: null, discord: null, demo: false }),
      'E-Mail nicht eingerichtet · Home Assistant nicht eingerichtet · Telegram an', null],
    ['benachrichtigungen', 'e-mail is on and Telegram off', () => vi.mocked(getNotify).mockResolvedValue({
      email, ha: null, telegram: { ...telegram, enabled: false }, ntfy: null, gotify: null, discord: null, demo: false,
    }), 'E-Mail an · Home Assistant nicht eingerichtet · Telegram aus', null],
    ['benachrichtigungen', 'nothing arrives by Telegram', () => vi.mocked(getNotify).mockResolvedValue({
      email, ha, telegram: { ...telegram, failingSince: new Date(2026, 11, 9, 4, 0).toISOString(), lastFailure: 'telegram_blocked' }, ntfy: null, gotify: null, discord: null, demo: false,
    }), 'E-Mail an · Home Assistant an · Telegram kommt nicht an', 'error'],
    ['sicherheit', 'all is set', () => undefined, 'Backup-Passwort gesetzt · Notfallschlüssel bestätigt', null],
    ['sicherheit', 'the key is not confirmed', () => { session = { ...SESSION, emergencyKeyConfirmed: false }; },
      'Backup-Passwort gesetzt · Notfallschlüssel noch nicht bestätigt', 'warning'],
    ['sicherheit', 'there is no password', () => { session = { ...SESSION, backupPasswordSet: false, emergencyKeyConfirmed: false }; },
      'Noch kein Backup-Passwort.', 'warning'],
    ['konto', 'a name is known', () => undefined, 'Angemeldet als chef · Version 0.1.0', null],
    ['konto', 'no name is known', () => { session = { ...SESSION, username: null }; }, 'Version 0.1.0', null],
    ['hilfe', 'always', () => undefined, 'Im Notfall, Passwort vergessen, Aktualisieren', null],
  ];

  it.each(LINES)('the line of %s when %s', async (band, _when, setup, line, attention) => {
    setup();
    render(<Settings />);
    await waitFor(() => expect(lineText(band)).toBe(line));
    expect(attentionOf(band)).toBe(attention);
  });

  it('the table Zeitplan je Art: nicht, the target with its times, a rhythm, nicht lesbar with StateIcon; a cell opens TargetWhenDialog of its target', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({
        id: 'a', name: 'Lokale Platte',
        kinds: {
          folders: { ...kindLikeTarget(), usedBy: ['Dokumente'], effectiveSchedule: { kind: 'daily', time: '03:00' } },
          docker: { ...kindLikeTarget(), usedBy: ['nextcloud'], schedule: { kind: 'daily', time: '04:00' }, effectiveSchedule: { kind: 'daily', time: '04:00' } },
          vms: kindLikeTarget(),
        },
      }),
      target({
        id: 'b', name: 'Zweite Platte',
        kinds: {
          folders: { ...kindLikeTarget(), usedBy: ['Fotos'], schedule: { kind: 'daily', time: '05:00' }, effectiveSchedule: null },
          docker: kindLikeTarget(),
          vms: kindLikeTarget(),
        },
      }),
    ]);
    render(<Settings />);
    const table = await within(bodyOf('ziele')).findByRole('table', { name: 'Zeitplan je Art' });
    expect(table).toHaveAttribute('id', 'zeitplan-je-art');
    // The table stands before the cards.
    expect(table.compareDocumentPosition(cardList()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Ziel', 'Ordner', 'Docker', 'VMs']);
    for (const th of within(table).getAllByRole('columnheader')) expect(th).toHaveAttribute('scope', 'col');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((row) => within(row).getByRole('rowheader').textContent)).toEqual(['Lokale Platte', 'Zweite Platte']);
    expect(within(rows[0]!).getByRole('rowheader')).toHaveAttribute('scope', 'row');
    const cells = (row: HTMLElement) => within(row).getAllByRole('cell');
    // Lokale Platte: Ordner at the times of the target (its name and those times), Docker its own rhythm, VMs not at
    // all (text, no button).
    expect(within(cells(rows[0]!)[0]!).getByRole('button')).toHaveTextContent('Lokale Platte · täglich 03:00');
    expect(within(cells(rows[0]!)[0]!).getByRole('button')).not.toHaveTextContent('wie das Ziel');
    expect(within(cells(rows[0]!)[1]!).getByRole('button')).toHaveTextContent('täglich 04:00');
    expect(within(cells(rows[0]!)[2]!).queryByRole('button')).not.toBeInTheDocument();
    expect(cells(rows[0]!)[2]).toHaveTextContent('nicht');
    // Zweite Platte: a schedule of its own that cannot be read, with the sign of a warning.
    const unreadable = within(cells(rows[1]!)[0]!).getByRole('button');
    expect(unreadable).toHaveTextContent('nicht lesbar, bitte neu einstellen');
    expect(unreadable.querySelector('.si-warning')).not.toBeNull();
    // A cell opens the window of the schedule of its target.
    await userEvent.click(within(cells(rows[1]!)[0]!).getByRole('button'));
    expect(await screen.findByRole('dialog', { name: 'Zweite Platte: Zeitplan' })).toBeInTheDocument();
  });

  it('a cell without an own plan whose effective schedule cannot be read warns as one with an unreadable own plan (M2)', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({
        id: 'a', name: 'Lokale Platte', schedule: { kind: 'daily', time: '05:00' }, effectiveSchedule: null,
        kinds: {
          folders: { ...kindLikeTarget(), usedBy: ['Dokumente'], effectiveSchedule: null },
          docker: { ...kindLikeTarget(), usedBy: ['nextcloud'], schedule: { kind: 'daily', time: '04:00' }, effectiveSchedule: { kind: 'daily', time: '04:00' } },
          vms: kindLikeTarget(),
        },
      }),
    ]);
    render(<Settings />);
    const table = await within(bodyOf('ziele')).findByRole('table', { name: 'Zeitplan je Art' });
    const folders = within(table).getByRole('button', { name: 'Ordner nach Lokale Platte: nicht lesbar, bitte neu einstellen' });
    expect(folders).toHaveTextContent('nicht lesbar, bitte neu einstellen');
    // Nothing of the target it follows: neither its name nor times that cannot be read.
    expect(folders).not.toHaveTextContent('Lokale Platte');
    expect(folders.querySelector('.si-warning')).not.toBeNull();
    // The kind with a readable own plan: no warning.
    const docker = within(table).getByRole('button', { name: 'Docker nach Lokale Platte: täglich 04:00' });
    expect(docker.querySelector('.si-warning')).toBeNull();
  });

  it('the table cell is named cell(area, target, text)', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({
        kinds: {
          folders: { ...kindLikeTarget(), usedBy: ['Dokumente'], effectiveSchedule: { kind: 'daily', time: '03:00' } },
          docker: { ...kindLikeTarget(), usedBy: ['nextcloud'], schedule: { kind: 'daily', time: '04:00' }, effectiveSchedule: { kind: 'daily', time: '04:00' } },
          vms: kindLikeTarget(),
        },
      }),
    ]);
    render(<Settings />);
    const table = await within(bodyOf('ziele')).findByRole('table', { name: 'Zeitplan je Art' });
    // Read out, the name of the target is said once: the times, and that they are the target's.
    expect(within(table).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Ordner nach Lokale Platte: täglich 03:00, die Zeiten des Ziels',
      'Docker nach Lokale Platte: täglich 04:00',
    ]);
    expect(within(table).getByRole('button', { name: 'Docker nach Lokale Platte: täglich 04:00' })).toHaveClass('sb-btn-text');
  });

  it('no table without a target', async () => {
    render(<Settings />);
    await within(bodyOf('ziele')).findByText('Noch kein Ziel.');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('the cards: SpaceRing 28 as aside, h3.st-name with tabIndex -1, the line kind · badge and the space sentence, the content of TargetRow unchanged', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({
        id: 'sb', name: 'Storage Box', kind: 'storagebox', takesUploadLimit: true, place: 'u1.example.org/backup',
        usedBytes: 400e9, freeBytes: 400e9, totalBytes: 1e12,
      }),
      target({ id: 's3', name: 'Eimer', kind: 's3', takesUploadLimit: true, place: 's3.example.org/eimer', usedBytes: 20e9 }),
    ]);
    render(<Settings />);
    const card = await rowOf('Storage Box');
    expect(card).toHaveAttribute('data-target-id', 'sb');
    const details = card.querySelector(':scope > details')!;
    expect(details).toHaveAttribute('id', 'ziel-sb');
    expect(details).toHaveClass('fold', 'fold-card');
    const summary = details.querySelector<HTMLElement>(':scope > summary')!;
    const ring = summary.querySelector('.fold-aside > .ring')!;
    expect(ring).toHaveAttribute('data-size', '28');
    expect(ring).toHaveAttribute('aria-hidden', 'true');
    // The small ring of the Unraid look (as in the map) draws only the arc; kind and percent stand in the line beside it.
    expect(ring.querySelector('circle.ring-arc')).not.toBeNull();
    expect(ring).not.toHaveTextContent('%');
    const heading = within(card).getByRole('heading', { level: 3, name: 'Storage Box' });
    expect(summary).toContainElement(heading);
    expect(heading).toHaveClass('st-name');
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(lineText('ziel-sb')).toBe(`Hetzner Storage Box · erreichbar${t.space.full(60, formatBytes(400e9), formatBytes(1e12))}`);
    expect(within(summary).getByText('erreichbar')).toHaveClass('st-state', 'st-state-ok');
    // S3 has no share: the ring shows the symbol of the kind, the sentence what it holds.
    expect(lineText('ziel-s3')).toBe(`S3-Speicher · erreichbar${t.space.used(formatBytes(20e9))}`);
    expect(foldOf('ziel-s3').querySelector('.ring')).not.toHaveTextContent('%');
    // Open: the place first, then the lines and the buttons, as before.
    const body = bodyOf('ziel-sb');
    expect(body.firstElementChild).toHaveClass('st-place');
    expect(body).toHaveTextContent('u1.example.org/backup');
    expect(within(body).getByRole('button', { name: 'Verbindung testen' })).toBeInTheDocument();
    expect(within(body).getByRole('button', { name: 'Zugang ändern' })).toBeInTheDocument();
    expect(within(body).getByRole('button', { name: 'Entfernen' })).toBeInTheDocument();
    expect(body).toHaveTextContent('Hochladen');
  });

  it('Mehr dazu holds usedNote under the cards and catchUpText under the switch, which stays described by it', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    await rowOf('Lokale Platte');
    const used = within(bodyOf('ziele')).getByText(t.settings.targets.usedNote);
    expect(used.closest('details')).toHaveClass('more');
    const catchUp = await within(bodyOf('zeitplan')).findByRole('switch', { name: 'Verpasste Backups nachholen' });
    const text = within(bodyOf('zeitplan')).getByText(t.settings.general.catchUpText);
    const more = text.closest('details')!;
    expect(more).toHaveClass('more');
    expect(more).not.toHaveAttribute('open');
    expect(within(more).getByText('Mehr dazu')).toBeInTheDocument();
    expect(catchUp).toHaveAccessibleDescription(t.settings.general.catchUpText);
    expect(catchUp.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // „Allgemein“ is gone; the switch, the overall schedule and the timeline are in „Zeitplan“ in this order.
    expect(screen.queryByRole('heading', { name: 'Allgemein' })).not.toBeInTheDocument();
    const overall = within(bodyOf('zeitplan')).getByRole('heading', { level: 3, name: 'Gesamtzeitplan' });
    expect(more.compareDocumentPosition(overall) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('state addTarget gdrive opens Ziele, then the dialog with Google Drive chosen, and replaces the state', async () => {
    localStorage.setItem(STORED, '{"open":[]}');
    render(<Settings />, { pathname: '/einstellungen', hash: '#ziele', state: { addTarget: 'gdrive' } });
    const dialog = await screen.findByRole('dialog', { name: 'Ziel hinzufügen' });
    expect(within(dialog).getByRole('radio', { name: 'Google Drive' })).toBeChecked();
    expect(isOpen('ziele')).toBe(true);
    await waitFor(() => expect(seen?.state).toBeNull());
    expect(seen?.pathname).toBe('/einstellungen');
    expect(seen?.hash).toBe('#ziele');
    // Closed and opened again by hand: the first kind, as always.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schließen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ziel hinzufügen' }));
    expect(within(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).getByRole('radio', { name: 'Lokaler Ordner' })).toBeChecked();
    cleanup();
    client.clear();

    // addTarget true: the dialog with its first kind.
    render(<Settings />, { pathname: '/einstellungen', state: { addTarget: true } });
    const plain = await screen.findByRole('dialog', { name: 'Ziel hinzufügen' });
    expect(within(plain).getByRole('radio', { name: 'Lokaler Ordner' })).toBeChecked();
    await waitFor(() => expect(seen?.state).toBeNull());
  });

  it('Timeline stands in the band Zeitplan with the targets of the page and failed of their query', async () => {
    vi.mocked(getTargets).mockResolvedValue([target({ id: 'a', name: 'Erste Platte' }), target({ id: 'b', name: 'Zweite Platte' })]);
    render(<Settings />);
    const timeline = within(bodyOf('zeitplan')).getByTestId('timeline');
    expect(timeline).toHaveAttribute('data-targets', 'none');
    expect(timeline).toHaveAttribute('data-failed', 'false');
    await rowOf('Zweite Platte');
    expect(timeline).toHaveAttribute('data-targets', '2');
    // After the overall schedule.
    const overall = within(bodyOf('zeitplan')).getByRole('heading', { level: 3, name: 'Gesamtzeitplan' });
    expect(overall.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    client.clear();

    vi.mocked(getTargets).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<Settings />);
    await waitFor(() => expect(within(bodyOf('zeitplan')).getByTestId('timeline')).toHaveAttribute('data-failed', 'true'));
    expect(within(bodyOf('zeitplan')).getByTestId('timeline')).toHaveAttribute('data-targets', 'none');
  });

  it('the real timeline in the page: the planned pair of a target, and still after a failed reload of the targets (M1, M8)', async () => {
    realTimeline = true;
    // Two hours from now, whatever the clock says: within the 24 hours.
    const due = new Date(Date.now() + 2 * 3_600_000).toISOString();
    vi.mocked(getTargets).mockResolvedValue([
      target({
        id: 'a', name: 'Erste Platte',
        kinds: {
          folders: { ...kindLikeTarget(), usedBy: ['Dokumente'], effectiveSchedule: { kind: 'daily', time: '03:00' }, nextDueAt: due },
          docker: kindLikeTarget(),
          vms: kindLikeTarget(),
        },
      }),
    ]);
    render(<Settings />);
    const band = bodyOf('zeitplan');
    const item = await within(band).findByText((_, node) => node?.classList.contains('tl-text') === true);
    expect(item).toHaveTextContent('Ordner → Erste Platte');
    expect(within(band).getByRole('heading', { level: 3, name: t.timeline.title })).toBeInTheDocument();

    // A reload of the targets fails once: the cards keep their data, and so does the timeline.
    vi.mocked(getTargets).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    await act(async () => {
      await client.refetchQueries({ queryKey: ['targets'] });
    });
    await waitFor(() => expect(client.getQueryState(['targets'])?.status).toBe('error'));
    expect(within(band).queryByText(t.timeline.error)).not.toBeInTheDocument();
    expect(within(band).getByText((_, node) => node?.classList.contains('tl-text') === true)).toHaveTextContent('Ordner → Erste Platte');
    expect(await rowOf('Erste Platte')).toBeInTheDocument();
  });

  it('Konto shows signedInAs and version and nothing more (L4), besides the row Sprache (Etappe 14)', () => {
    render(<Settings />);
    const konto = bodyOf('konto');
    expect([...konto.querySelectorAll('p:not(.st-language *)')].map((p) => p.textContent)).toEqual(['Angemeldet als chef.', 'Version 0.1.0']);
    expect(within(konto).queryByRole('button', { name: /^(?!Deutsch$|English$)/ })).not.toBeInTheDocument();
    expect(within(konto).queryByRole('link')).not.toBeInTheDocument();
    expect(within(konto).queryByRole('textbox')).not.toBeInTheDocument();
    // „Abmelden“ stands only in the top bar, never on this page.
    expect(screen.queryByRole('button', { name: 'Abmelden' })).not.toBeInTheDocument();
  });

  it('every row of T5.6 is found at its new place, also after closing every band and opening it with one click', async () => {
    vi.mocked(getTargets).mockResolvedValue([target()]);
    render(<Settings />);
    await rowOf('Lokale Platte');
    await within(bodyOf('benachrichtigungen')).findByRole('heading', { level: 3, name: 'E-Mail' });
    await within(bodyOf('zeitplan')).findByRole('switch', { name: 'Verpasste Backups nachholen' });

    /** Each row of T5.6: the band it is in now and how it is found there. */
    const ROWS: [row: string, band: string | null, find: (scope: ReturnType<typeof within>) => HTMLElement][] = [
      ['h1 Einstellungen, beside it Alle aufklappen', null, (s) => s.getByRole('heading', { level: 1, name: 'Einstellungen' }).parentElement!],
      ['TargetsPart, h2 Ziele', 'ziele', () => within(summaryOf('ziele')).getByRole('heading', { level: 2, name: 'Ziele' })],
      ['OverallLine (h3 Gesamtzeitplan)', 'zeitplan', (s) => s.getByRole('heading', { level: 3, name: 'Gesamtzeitplan' })],
      ['its ändern', 'zeitplan', (s) => s.getByRole('heading', { level: 3, name: 'Gesamtzeitplan' }).closest('.st-overall')!.querySelector('button')!],
      ['TargetList / TargetRow', 'ziele', (s) => s.getByRole('heading', { level: 3, name: 'Lokale Platte' })],
      ['usedNote under the list', 'ziele', (s) => s.getByText(t.settings.targets.usedNote)],
      ['Ziel hinzufügen', 'ziele', (s) => s.getByRole('button', { name: 'Ziel hinzufügen' })],
      ['NotifyPart: e-mail', 'benachrichtigungen', (s) => s.getByRole('heading', { level: 3, name: 'E-Mail' })],
      ['NotifyPart: Home Assistant', 'benachrichtigungen', (s) => s.getByRole('heading', { level: 3, name: 'Home Assistant' })],
      ['KeyPart: h3 Backup-Passwort', 'sicherheit', (s) => s.getByRole('heading', { level: 3, name: 'Backup-Passwort' })],
      ['KeyPart: its text', 'sicherheit', (s) => s.getByText(t.settings.key.text)],
      ['KeyPart: Notfallschlüssel anzeigen', 'sicherheit', (s) => s.getByRole('button', { name: 'Notfallschlüssel anzeigen' })],
      ['Konto: angemeldet als', 'konto', (s) => s.getByText('Angemeldet als chef.')],
      ['Konto: version', 'konto', (s) => s.getByText('Version 0.1.0')],
      ['GeneralPart: the switch', 'zeitplan', (s) => s.getByRole('switch', { name: 'Verpasste Backups nachholen' })],
      ['GeneralPart: catchUpText', 'zeitplan', (s) => s.getByText(t.settings.general.catchUpText)],
      ['the link Hilfe', 'hilfe', (s) => s.getByRole('link', { name: 'Alle Hilfethemen' })],
      ['new: the table', 'ziele', (s) => s.getByRole('table', { name: 'Zeitplan je Art' })],
      ['new: the timeline', 'zeitplan', (s) => s.getByTestId('timeline')],
      ['new: the ring', 'ziele', () => foldOf('ziel-t1').querySelector<HTMLElement>('.ring')!],
    ];
    const check = () => {
      for (const [row, band, find] of ROWS) {
        const scope = band === null ? screen : within(band === 'ziele' && row === 'TargetsPart, h2 Ziele' ? foldOf('ziele') : bodyOf(band));
        expect(find(scope as ReturnType<typeof within>), row).toBeInTheDocument();
      }
    };
    check();
    expect(screen.getByRole('button', { name: 'Alle zuklappen' })).toBeInTheDocument();

    // Closed: the content stays in the DOM (the browser's search finds it).
    await userEvent.click(screen.getByRole('button', { name: 'Alle zuklappen' }));
    expect(BAND_IDS.some(isOpen)).toBe(false);
    check();
    // One click on each summary opens its band.
    for (const id of BAND_IDS) {
      await userEvent.click(summaryOf(id));
      expect(isOpen(id), id).toBe(true);
    }
    check();
  });

  it('a closed band says its error in its line and keeps its content in the DOM; a focus wanted on a closed card opens the card first', async () => {
    localStorage.setItem(STORED, '{"open":[]}');
    vi.mocked(getTargets).mockRejectedValue(new ApiFailure(0, 'network'));
    vi.mocked(getNotify).mockRejectedValue(new ApiFailure(0, 'network'));
    render(<Settings />);
    await waitFor(() => expect(lineText('ziele')).toBe('Die Ziele lassen sich gerade nicht laden.'));
    expect(attentionOf('ziele')).toBe('error');
    expect(isOpen('ziele')).toBe(false);
    // The alert with „Erneut versuchen“ is there, inside the closed band.
    expect(within(bodyOf('ziele')).getByRole('alert')).toHaveTextContent('Der Server antwortet nicht.');
    await waitFor(() => expect(lineText('benachrichtigungen')).toBe('Die Benachrichtigungen lassen sich gerade nicht laden.'));
    expect(attentionOf('benachrichtigungen')).toBe('error');
    expect(within(bodyOf('benachrichtigungen')).getByRole('alert')).toBeInTheDocument();
    cleanup();
    client.clear();

    // The card of an unreachable target is closed by his choice; the target is found again while the focus is on the
    // page: the card opens (and its band), and its heading takes the focus.
    localStorage.setItem(STORED, '{"open":[]}');
    const box = unreachableBox('t1', 'Storage Box');
    vi.mocked(getTargets).mockResolvedValue([box]);
    render(<Settings />);
    await rowOf('Storage Box');
    expect(isOpen('ziel-t1')).toBe(false);
    expect(attentionOf('ziel-t1')).toBe('error');
    await act(async () => client.setQueryData(['targets'], [{ ...box, reachable: true }]));
    const heading = screen.getByRole('heading', { level: 3, name: 'Storage Box' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(isOpen('ziele')).toBe(true);
    expect(isOpen('ziel-t1')).toBe(true);
    expect(JSON.parse(stored()!)).toEqual({ open: ['ziele', 'ziel-t1'] });
  });
});

describe('a target that is checked again (Etappe 13, A4)', () => {
  const NOTE = 'wird neu geprüft …';

  it('the note stands only behind the state of a target whose check is out', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target({ id: 'a', name: 'Platte A', checking: true }),
      target({ id: 'b', name: 'Platte B', place: '/mnt/disk3/backup', checking: false }),
      target({ id: 'c', name: 'Platte C', place: '/mnt/disk4/backup', reachable: false, checking: true }),
    ]);
    render(<Settings />);
    expect(t.settings.targets.checkingAgain).toBe(NOTE);
    // Behind the state, in the line of the card: text, not only a colour; set apart like the kind before it.
    expect(within(await rowOf('Platte A')).getByText(NOTE).closest('.st-card-kind')).toHaveTextContent(`Lokaler Ordner · erreichbar · ${NOTE}`);
    expect(within(await rowOf('Platte B')).queryByText(NOTE)).not.toBeInTheDocument();
    expect(within(await rowOf('Platte C')).getByText(NOTE).closest('.st-card-kind')).toHaveTextContent(`Lokaler Ordner · nicht erreichbar · ${NOTE}`);
  });

  describe('the list follows the check', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      // Testing Library waits with setTimeout and moves "Jest" fake timers on by itself; for these it must be told about Vitest's.
      (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
    });

    afterEach(() => {
      vi.useRealTimers();
      delete (globalThis as { jest?: unknown }).jest;
    });

    it('asks again every 2 seconds while a target is checked, and stops once none is', async () => {
      vi.mocked(getTargets)
        .mockResolvedValueOnce([target({ checking: true })])
        .mockResolvedValueOnce([target({ checking: true })])
        .mockResolvedValue([target({ reachable: false, checking: false })]);
      render(<Settings />);
      await within(await rowOf('Lokale Platte')).findByText('wird neu geprüft …');
      expect(getTargets).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1_900));
      expect(getTargets).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(getTargets).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(getTargets).toHaveBeenCalledTimes(3);
      // The check has answered: not reachable now, without a reload by hand; no note, and no more asking.
      const row = await rowOf('Lokale Platte');
      await waitFor(() => expect(within(row).queryByText('wird neu geprüft …')).not.toBeInTheDocument());
      expect(within(row).getByText('nicht erreichbar')).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(getTargets).toHaveBeenCalledTimes(3);
    });

    it('does not ask again while no target is checked', async () => {
      vi.mocked(getTargets).mockResolvedValue([target({ checking: false })]);
      render(<Settings />);
      await rowOf('Lokale Platte');
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(getTargets).toHaveBeenCalledTimes(1);
    });
  });
});
