import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, logout } from '../api.ts';
import { TopBar } from './TopBar.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  logout: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

function renderBar(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TopBar />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(logout).mockResolvedValue(undefined);
  refresh.mockResolvedValue(undefined);
});

describe('TopBar', () => {
  it('has four links in a navigation named Hauptmenü', () => {
    const { container } = renderBar();
    const header = container.querySelector('header.top')!;
    const nav = screen.getByRole('navigation', { name: 'Hauptmenü' });
    expect(header).toContainElement(nav);
    expect(nav).toHaveClass('top-nav');
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['Übersicht', 'Wiederherstellen', 'Protokoll', 'Einstellungen']);
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/', '/wiederherstellen', '/protokoll', '/einstellungen']);
    for (const link of links) expect(link).toHaveClass('top-link');
    expect(within(nav).getByRole('list')).toHaveClass('top-links');
    expect(within(nav).getAllByRole('listitem')).toHaveLength(4);
  });

  it('marks the active link with aria-current', () => {
    renderBar('/protokoll');
    expect(screen.getByRole('link', { name: 'Protokoll' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Übersicht', 'Wiederherstellen', 'Einstellungen'])
      expect(screen.getByRole('link', { name })).not.toHaveAttribute('aria-current');
  });

  it('marks the overview only on its own page', () => {
    renderBar('/einstellungen');
    expect(screen.getByRole('link', { name: 'Einstellungen' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Übersicht' })).not.toHaveAttribute('aria-current');
  });

  it('Abmelden signs out and replaces the history entry', async () => {
    window.history.replaceState(null, '', '/protokoll');
    const length = window.history.length;
    let pathWhenReloading: string | undefined;
    refresh.mockImplementation(async () => {
      pathWhenReloading = window.location.pathname;
    });
    renderBar('/protokoll');
    const button = screen.getByRole('button', { name: 'Abmelden' });
    expect(button).toHaveClass('sb-btn', 'sb-btn-quiet', 'top-logout');
    await userEvent.click(button);
    expect(logout).toHaveBeenCalled();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // Already changed when the state loads again, so the login page appears at "/"; replaced, not pushed.
    expect(pathWhenReloading).toBe('/');
    expect(window.location.pathname).toBe('/');
    expect(window.history.length).toBe(length);
  });

  it('loads the state again even when signing out fails, and keeps the address', async () => {
    window.history.replaceState(null, '', '/protokoll');
    vi.mocked(logout).mockRejectedValue(new ApiFailure(0, 'network'));
    renderBar('/protokoll');
    await userEvent.click(screen.getByRole('button', { name: 'Abmelden' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(window.location.pathname).toBe('/protokoll');
  });

  it('Abmelden is a quiet pill, and Einstellungen is current on /einstellungen/google', () => {
    const { container } = renderBar('/einstellungen/google');
    const button = screen.getByRole('button', { name: 'Abmelden' });
    expect(button.className).toBe('sb-btn sb-btn-quiet top-logout');
    expect(button).not.toHaveClass('sb-btn-text');
    // The bar: brand, navigation, Abmelden, in this order.
    const header = container.querySelector('header.top')!;
    expect([...header.children].map((child) => child.className)).toEqual(['shell-brand', 'top-nav', 'sb-btn sb-btn-quiet top-logout']);
    expect(screen.getByRole('link', { name: 'Einstellungen' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Übersicht', 'Wiederherstellen', 'Protokoll'])
      expect(screen.getByRole('link', { name })).not.toHaveAttribute('aria-current');
  });

  it('has no Menü button', () => {
    renderBar();
    expect(screen.queryByRole('button', { name: 'Menü' })).toBeNull();
    // Abmelden is the only button: the links are always in view.
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText('Menü')).toBeNull();
  });

  it('shows the logo with an empty alt and the name', () => {
    const { container } = renderBar();
    const brand = container.querySelector('header.top > .shell-brand')!;
    const logo = brand.querySelector('img.shell-brand-logo')!;
    expect(logo).toHaveAttribute('src', '/logo-128.png');
    expect(logo).toHaveAttribute('alt', '');
    expect(logo).toHaveAttribute('width', '34');
    expect(logo).toHaveAttribute('height', '34');
    expect(brand.querySelector('.shell-brand-name')).toHaveTextContent(/^Backup Butler$/);
    // The image is decoration: no image role for screen readers.
    expect(screen.queryByRole('img')).toBeNull();
  });
});
