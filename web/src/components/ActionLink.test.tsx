import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { ActionLink } from './ActionLink.tsx';

function renderLink(node: ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>);
}

describe('ActionLink', () => {
  it('ActionLink is a link with sb-btn sb-btn-quiet sb-btn-accent and its icon before the words', () => {
    renderLink(
      <ActionLink to="/einstellungen/google" icon="cloud">
        Google Drive verbinden
      </ActionLink>,
    );
    const link = screen.getByRole('link', { name: 'Google Drive verbinden' });
    expect(link).toHaveAttribute('href', '/einstellungen/google');
    expect(link.className).toBe('sb-btn sb-btn-quiet sb-btn-accent');
    expect(link).not.toHaveAttribute('target');
    const icon = link.firstElementChild!;
    expect(icon.tagName.toLowerCase()).toBe('svg');
    expect(icon).toHaveAttribute('data-icon', 'cloud');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(link.lastChild?.textContent).toBe('Google Drive verbinden');
  });

  it('without icon it has only the words', () => {
    renderLink(<ActionLink to="/x">Weiter so</ActionLink>);
    expect(screen.getByRole('link', { name: 'Weiter so' }).querySelector('svg')).toBeNull();
  });

  it('external: target _blank, rel noopener noreferrer, icon external, and the hidden newTab in the name', () => {
    renderLink(
      <ActionLink to="https://console.cloud.google.com/" external>
        Seite bei Google öffnen
      </ActionLink>,
    );
    const link = screen.getByRole('link', { name: `Seite bei Google öffnen ${t.googleWay.newTab}` });
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', 'https://console.cloud.google.com/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.className).toBe('sb-btn sb-btn-quiet sb-btn-accent');
    expect(link.firstElementChild).toHaveAttribute('data-icon', 'external');
    const hidden = link.querySelector('.ov-visually-hidden')!;
    expect(hidden.textContent).toBe(t.googleWay.newTab);
  });
});
