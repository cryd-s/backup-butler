import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PROGRAM_RELEASE, PROGRAM_RELEASES_ADDRESS, PROGRAM_RELEASES_URL, programDownloadUrl } from '../program-downloads.ts';
import { ProgramDownloads } from './ProgramDownloads.tsx';

const LINKS: [string, 'windows' | 'mac-apple' | 'mac-intel' | 'linux'][] = [
  ['Windows', 'windows'],
  ['Mac mit Apple-Chip', 'mac-apple'],
  ['Mac mit Intel-Chip', 'mac-intel'],
  ['Linux', 'linux'],
];

describe('ProgramDownloads', () => {
  it('offers the restore program for each system as a download of its own', () => {
    render(<ProgramDownloads />);
    const group = screen.getByRole('group', { name: 'Das Programm für den PC herunterladen' });
    for (const [words, system] of LINKS) {
      const link = within(group).getByRole('link', { name: `${words} (öffnet einen neuen Tab)` });
      expect(link).toHaveAttribute('href', programDownloadUrl(system));
    }
    // Nothing else is offered as a system.
    expect(within(group).getAllByRole('listitem')).toHaveLength(4);
  });

  it('says which version it is, where it comes from and how large it is', () => {
    render(<ProgramDownloads />);
    const group = screen.getByRole('group', { name: 'Das Programm für den PC herunterladen' });
    expect(group).toHaveTextContent(
      `Version ${PROGRAM_RELEASE}, als ZIP von der Projektseite der App, je etwa 90 MB. Entpack das ZIP und lies die Anleitung darin.`,
    );
  });

  it('leads to all versions as well, with the address written out', () => {
    render(<ProgramDownloads />);
    const group = screen.getByRole('group', { name: 'Das Programm für den PC herunterladen' });
    expect(group).toHaveTextContent(`Alle Versionen: ${PROGRAM_RELEASES_ADDRESS}`);
    const all = screen.getByRole('link', { name: `${PROGRAM_RELEASES_ADDRESS} (öffnet einen neuen Tab)` });
    expect(all).toHaveAttribute('href', PROGRAM_RELEASES_URL);
  });

  it('opens every link in a new tab and tells the other site nothing about this one', () => {
    render(<ProgramDownloads />);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(5);
    for (const link of links) {
      expect(link).toHaveAttribute('target', '_blank');
      // noreferrer: the address of the server at home does not travel to GitHub.
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });
});
