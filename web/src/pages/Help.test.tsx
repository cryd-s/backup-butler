import { cleanup, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PROGRAM_RELEASES_ADDRESS, programDownloadUrl } from '../program-downloads.ts';
import { t } from '../strings.ts';
import { Help } from './Help.tsx';

const TITLES = [
  'Im Notfall: ein neuer Server',
  'Im Notfall ohne Server: das Programm für den PC',
  'Wenn die Prüfung einen Schaden findet',
  'Aufräumen',
  'Passwort vergessen',
  'Aktualisieren',
  'Die App im Internet',
  'Wer deine Backups lesen kann',
  'Ein anderer Server hat ein Ziel übernommen',
];

describe('Help', () => {
  it('the help page shows the nine sections of Design 7.2 in order', () => {
    render(<Help />);
    expect(screen.getByRole('heading', { level: 1, name: 'Hilfe' })).toBeInTheDocument();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual(TITLES);
    // Each paragraph of a section is a paragraph of its own, under its heading.
    for (const [key, section] of Object.entries(t.help.sections)) {
      const box = document.querySelector(`[data-section="${key}"]`)!;
      expect([...box.querySelectorAll('p.hp-text')].map((p) => p.textContent)).toEqual(section.paragraphs);
    }
    // The nine steps of the emergency are numbered as the design has them.
    const steps = t.help.sections.emergencyServer.paragraphs.filter((p) => /^\d\. /.test(p));
    expect(steps).toHaveLength(9);
    expect(steps[0]).toMatch(/^1\. /);
    expect(steps[8]).toMatch(/^9\. /);
  });

  it('the section on damage has the text of Design 4.10 and the hint to restic repair', () => {
    render(<Help />);
    const box = document.querySelector('[data-section="damaged"]')!;
    expect(box).toHaveTextContent('Prüf zuerst, ob alle Platten deines Servers eingehängt sind');
    expect(box).toHaveTextContent('Reparieren kann die App ein Ziel nicht.');
    expect(box).toHaveTextContent('So fängst du neu an: Leg unter „Ziel hinzufügen“');
    expect(box).toHaveTextContent('restic selbst kennt den Befehl repair');
  });

  it('the emergency section: no clause on the name of the server, Google Drive asks for the Google-Zugang first', () => {
    render(<Help />);
    const box = document.querySelector('[data-section="emergencyServer"]')!;
    expect(box).toHaveTextContent('bei den entfernten Einträgen. Ordner, Haken und Zeitpläne richtest du dann neu ein.');
    expect(box).not.toHaveTextContent('so heißt wie der alte');
    const paragraphs = [...box.querySelectorAll('p')].map((p) => p.textContent);
    const google = 'Ist dein Ziel Google Drive, fragt die App zuerst nach deinem Google-Zugang, wie beim ersten Anlegen.';
    // Right after the nine steps.
    expect(paragraphs.indexOf(google)).toBe(10);
    expect(paragraphs[1]).toMatch(/^1\. Du installierst die App wie beim ersten Mal: in Unraid über den Reiter „Apps“\./);
    expect(box).not.toHaveTextContent('ghcr');
  });

  it('the section on damage: the monthly check of a target by hand, where the finding shows, where the chapter stands', () => {
    render(<Help />);
    const box = document.querySelector('[data-section="damaged"]')!;
    expect(box).toHaveTextContent(
      'wirklich vom Ziel. Ein Ziel über das Internet, das nur von Hand gesichert wird, prüft sie nur, wenn du dort „Jetzt prüfen“ wählst.',
    );
    expect(box).toHaveTextContent(
      'steht es unter „Einstellungen“ › „Ziele“ im roten Kasten des Ziels und, wenn ein eingeschalteter Eintrag dorthin sichert, auch in der Übersicht.',
    );
    expect(box).toHaveTextContent('steht in der Anleitung der App (README) unter „Backups ohne die App lesen“.');
  });

  it('the wording of the clean-up pause says So lange', () => {
    expect(t.errors.codes.clean_up_damaged).toBe(
      'Die letzte Prüfung hat in diesem Ziel einen Schaden gefunden. So lange räumt die App dort nicht auf.',
    );
    expect(t.errors.codes.connect_no_backup).toBe(
      'In diesem Ordner liegt kein Backup. Prüf den Ordner; er steht in der Notfalldatei oder auf dem Blatt „Im Notfall“, wenn du es aus den Einstellungen gedruckt hast.',
    );
  });

  it('every section has id={key}, and the page scrolls to the hash when it loads', () => {
    const scrolled: Element[] = [];
    const scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      window.history.replaceState(null, '', '/hilfe#password');
      render(<Help />);
      for (const key of Object.keys(t.help.sections)) {
        expect(document.getElementById(key)).toHaveAttribute('data-section', key);
      }
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrolled[0]).toBe(document.getElementById('password'));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    } finally {
      window.history.replaceState(null, '', '/');
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('without a hash, or with one that names no section, it scrolls nowhere', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(<Help />);
      cleanup();
      window.history.replaceState(null, '', '/hilfe#gibt-es-nicht');
      render(<Help />);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', '/');
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('a malformed anchor (#50%) breaks nothing: the page stands and scrolls nowhere (M4)', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const thrown: unknown[] = [];
    const caught = (event: ErrorEvent) => {
      thrown.push(event.error);
      event.preventDefault();
    };
    window.addEventListener('error', caught);
    try {
      window.history.replaceState(null, '', '/hilfe#50%');
      expect(window.location.hash).toBe('#50%');
      render(<Help />);
      expect(screen.getByRole('heading', { level: 1, name: 'Hilfe' })).toBeInTheDocument();
      expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(9);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(thrown).toEqual([]);
    } finally {
      window.removeEventListener('error', caught);
      window.history.replaceState(null, '', '/');
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  // Beta, 20.12.2026: the image is pulled without a sign-in; the old sentence sent a reader with a failed update to
  // look for a sign-in at a registry that the app from the store never needed.
  it('the section on updating says that no sign-in is needed, and what to check when Unraid reports an error', () => {
    render(<Help />);
    const box = document.querySelector('[data-section="update"]')!;
    expect(box).toHaveTextContent(
      'Du aktualisierst die App wie jeden anderen Container in Unraid; anmelden musst du dich dafür nirgends. Meldet Unraid einen Fehler, prüf zuerst, ob der Server eine Verbindung ins Internet hat.',
    );
    expect(box).not.toHaveTextContent('ghcr');
    expect(box).not.toHaveTextContent(/öffentlich/);
  });

  it('the section on the PC program says where the program comes from and offers its downloads (Etappe 19)', () => {
    render(<Help />);
    const box = document.querySelector<HTMLElement>('[data-section="emergencyPc"]')!;
    expect(box).toHaveTextContent(
      'über die Downloads am Ende dieses Abschnitts oder auf der Projektseite der App bei GitHub unter „Releases“',
    );
    // No address in the texts, which name nobody: the page writes it, once, as the link to all versions.
    for (const paragraph of box.querySelectorAll('p.hp-text')) expect(paragraph).not.toHaveTextContent(/https?:|github\.com/);
    const group = within(box).getByRole('group', { name: 'Das Programm für den PC herunterladen' });
    expect(group).toHaveTextContent(`Alle Versionen: ${PROGRAM_RELEASES_ADDRESS}`);
    expect(within(group).getByRole('link', { name: 'Windows (öffnet einen neuen Tab)' })).toHaveAttribute(
      'href',
      programDownloadUrl('windows'),
    );
    // After the paragraphs of the section, and in no other section.
    const paragraphs = box.querySelectorAll('p.hp-text');
    const last = paragraphs[paragraphs.length - 1]!;
    expect(last.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole('group', { name: 'Das Programm für den PC herunterladen' })).toHaveLength(1);
  });

  it('the last thing on the page is the line on the trademark, outside every section (Etappe 14, R23)', () => {
    render(<Help />);
    const note = document.querySelector('.hp-note')!;
    expect(note.textContent).toBe(
      'Unraid® ist eine eingetragene Marke von Lime Technology, Inc. Diese App steht in keiner Verbindung zu Lime Technology, Inc. und wird von ihr weder empfohlen noch gefördert.',
    );
    expect(note.textContent).toBe(t.help.trademark);
    expect(note.closest('[data-section]')).toBeNull();
    expect(document.querySelector('.hp')!.lastElementChild).toBe(note);
  });
});
