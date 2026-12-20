import type { StateResponse } from '@api';
import { QueryObserver } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getGoogleClient, getOverview, getState } from './api.ts';
import { App, createQueryClient } from './App.tsx';
import { t } from './strings.ts';
import { SUPPORT_URL } from './support.ts';
import { demoFixture, emptyFixture } from './test/overview-fixture.ts';
import { rememberSectionsOpen } from './test/sections.ts';

vi.mock('./api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api.ts')>()),
  getState: vi.fn(),
  getOverview: vi.fn(),
  getGoogleClient: vi.fn(),
  logout: vi.fn(),
}));

const signedIn: StateResponse = {
  setupDone: true, loggedIn: true, demo: true, username: 'chef', version: '0.1.0',
  setupCodeNeeded: false,
  backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
};
const demoHint = 'Demo-Modus: Alles hier ist Beispiel. Deine echten Daten bleiben unberührt.';

describe('App when signed in', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.history.replaceState(null, '', '/');
    rememberSectionsOpen();
    vi.mocked(getOverview).mockResolvedValue(demoFixture);
  });

  it('shows the top bar and the main area, no rail', async () => {
    vi.mocked(getState).mockResolvedValue(signedIn);
    const { container } = render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Übersicht' })).toBeInTheDocument();
    const banner = screen.getByRole('banner');
    expect(banner).toHaveClass('top');
    expect(banner).toContainElement(screen.getByRole('navigation', { name: 'Hauptmenü' }));
    expect(banner).toContainElement(screen.getByRole('button', { name: 'Abmelden' }));
    const main = screen.getByRole('main');
    expect(main).toHaveClass('shell-main');
    expect(main).toContainElement(screen.getByRole('heading', { level: 1, name: 'Übersicht' }));
    // The demo hint stands between the bar and the page; after the page the link „Projekt unterstützen“.
    const shell = container.querySelector('.shell')!;
    expect([...shell.children].map((child) => child.className)).toEqual(['top', 'shell-demo', 'shell-main', 'shell-support']);
    expect(screen.getByRole('link', { name: 'Projekt unterstützen (öffnet einen neuen Tab)' })).toHaveAttribute('href', SUPPORT_URL);
    expect(screen.getByText(demoHint)).toHaveClass('shell-demo');
    expect(container.querySelector('.shell-rail, .shell-content')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Menü' })).toBeNull();
    expect(await screen.findByText('Dokumente')).toBeInTheDocument();
  });

  it('shows no demo hint outside the demo', async () => {
    vi.mocked(getState).mockResolvedValue({ ...signedIn, demo: false });
    vi.mocked(getOverview).mockResolvedValue(emptyFixture);
    render(<App />);
    expect(await screen.findByText('Noch nichts gesichert')).toBeInTheDocument();
    expect(screen.queryByText(demoHint)).not.toBeInTheDocument();
  });

  it('moves between the pages and keeps the demo hint', async () => {
    vi.mocked(getState).mockResolvedValue(signedIn);
    render(<App />);
    await userEvent.click(await screen.findByRole('link', { name: 'Protokoll' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Protokoll' })).toBeInTheDocument();
    expect(screen.getByText(demoHint)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Einstellungen' }));
    expect(screen.getByText('Angemeldet als chef.')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/einstellungen');
  });
});

async function failWith(error: Error, onUnauthorized: () => void) {
  const client = createQueryClient(onUnauthorized);
  await client.fetchQuery({ queryKey: ['x'], queryFn: () => Promise.reject(error), retry: false }).catch(() => undefined);
}

describe('App help route', () => {
  it('/hilfe shows the help page', async () => {
    vi.mocked(getState).mockResolvedValue(signedIn);
    window.history.replaceState(null, '', '/hilfe');
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Hilfe' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Im Notfall: ein neuer Server' })).toBeInTheDocument();
  });

  it('/einstellungen/google shows the Google page and keeps Einstellungen current', async () => {
    vi.mocked(getState).mockResolvedValue(signedIn);
    vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
    window.history.replaceState(null, '', '/einstellungen/google');
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: t.googleWay.title })).toBeInTheDocument();
    expect(await screen.findByRole('list', { name: t.googleWay.track })).toBeInTheDocument();
    const menu = screen.getByRole('navigation', { name: 'Hauptmenü' });
    expect(within(menu).getByRole('link', { name: 'Einstellungen' })).toHaveAttribute('aria-current', 'page');
    expect(within(menu).getAllByRole('link').filter((link) => link.hasAttribute('aria-current'))).toHaveLength(1);
    // The way back leads to the targets of the settings.
    await userEvent.click(screen.getByRole('link', { name: t.googleWay.back }));
    expect(window.location.pathname).toBe('/einstellungen');
    expect(window.location.hash).toBe('#ziele');
  });
});

describe('createQueryClient', () => {
  it('refreshes the session on a 401', async () => {
    const refresh = vi.fn();
    await failWith(new ApiFailure(401, 'not_logged_in'), refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('ignores other failures', async () => {
    const refresh = vi.fn();
    await failWith(new ApiFailure(500, 'internal_error'), refresh);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('createQueryClient defaults', () => {
  async function runObserved(error: Error) {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const client = createQueryClient(refresh);
    const queryFn = vi.fn(() => Promise.reject(error));
    const observer = new QueryObserver(client, { queryKey: ['y'], queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    unsubscribe();
    client.clear();
    vi.useRealTimers();
    return { refresh, queryFn };
  }

  it('does not retry a 401 and refreshes after one request', async () => {
    const { refresh, queryFn } = await runObserved(new ApiFailure(401, 'not_logged_in'));
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('retries other failures a small number of times', async () => {
    const { queryFn } = await runObserved(new ApiFailure(500, 'internal_error'));
    expect(queryFn).toHaveBeenCalledTimes(4);
  });

  it.each(['timed_out', 'target_timed_out'] as const)('does not retry a 504 (%s): the disk is still busy with the first', async (code) => {
    const { refresh, queryFn } = await runObserved(new ApiFailure(504, code));
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });
});
