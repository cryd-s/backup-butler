import { NavLink } from 'react-router';
import { logout } from '../api.ts';
import { useSession } from '../session.tsx';
import { t } from '../strings.ts';
import { Brand } from './Brand.tsx';
import '../styles/shell.css';

const links = [
  { to: '/', label: t.nav.overview, end: true },
  { to: '/wiederherstellen', label: t.nav.restore, end: false },
  { to: '/protokoll', label: t.nav.log, end: false },
  { to: '/einstellungen', label: t.nav.settings, end: false },
];

/**
 * The bar at the top of the signed-in app (T2.8): logo and name, the four pages as pills, „Abmelden" as a quiet pill on
 * the right. Below 700 px the pills move into a line of their own under the logo and wrap, always in view: no menu to
 * open. „Einstellungen" stays current on the pages below it (/einstellungen/google): no `end` on that link.
 */
export function TopBar() {
  const { refresh } = useSession();

  async function signOut() {
    try {
      await logout();
      // The next sign-in starts at the overview. Changed past the router, so
      // the signed-in pages do not render once more before the login page.
      window.history.replaceState(null, '', '/');
    } catch {
      // Loading the state again shows the login page or the remaining session either way.
    }
    await refresh();
  }

  return (
    <header className="top">
      <Brand size={34} />
      <nav className="top-nav" aria-label={t.nav.label}>
        <ul className="top-links">
          {links.map((link) => (
            <li key={link.to}>
              <NavLink className="top-link" to={link.to} end={link.end}>
                {link.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <button type="button" className="sb-btn sb-btn-quiet top-logout" onClick={() => void signOut()}>
        {t.nav.logout}
      </button>
    </header>
  );
}
