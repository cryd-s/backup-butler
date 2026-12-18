import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmergencyKeyView } from './EmergencyKeyView.tsx';

const KEY = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0123-4567-89AB-CDEF-GHJ0';
const PURPOSE = 'Dieser Schlüssel öffnet deine Backups, falls du das Backup-Passwort vergisst.';
const EXACT = 'Gib ihn genau so ein, wie er hier steht, mit Großbuchstaben und Bindestrichen.';
const LOOK_ALIKES =
  'Ein rundes Zeichen ist immer die Ziffer Null, ein Strich immer die Ziffer Eins. Die Buchstaben O, I und L kommen im Schlüssel nicht vor.';

const originalUrls = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };

/** jsdom has no object URLs; these stand in and remember the Blob. */
function stubObjectUrls() {
  const blobs: Blob[] = [];
  const create = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return 'blob:http://localhost/schluessel';
  });
  const revoke = vi.fn();
  URL.createObjectURL = create;
  URL.revokeObjectURL = revoke;
  return { blobs, create, revoke };
}

/** A click on a link would ask jsdom to navigate; this notes what the link was instead. */
function catchLinkClicks() {
  const clicks: { href: string; download: string; inPage: boolean }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push({ href: this.href, download: this.download, inPage: this.isConnected });
  });
  return clicks;
}

function textOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob, 'utf-8');
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  URL.createObjectURL = originalUrls.create;
  URL.revokeObjectURL = originalUrls.revoke;
});

describe('EmergencyKeyView', () => {
  it('shows the key as one piece of text that breaks only between groups', () => {
    render(<EmergencyKeyView emergencyKey={KEY} />);
    const key = screen.getByText(KEY);
    expect(key.textContent).toBe(KEY);
    // A break may come after each hyphen, and nowhere else.
    const breaks = key.querySelectorAll('wbr');
    expect(breaks).toHaveLength(12);
    for (const place of breaks) expect(place.previousSibling?.textContent?.endsWith('-')).toBe(true);
  });

  it('says on screen how to type the key; what it is for, the title and the look-alike characters, only on paper', () => {
    render(<EmergencyKeyView emergencyKey={KEY} />);
    expect(screen.getByText(EXACT)).toBeVisible();
    expect(screen.getByText(PURPOSE)).not.toBeVisible();
    expect(screen.getByText(LOOK_ALIKES)).not.toBeVisible();
    expect(screen.getByText('Notfallschlüssel für Backup Butler')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Herunterladen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drucken' })).toBeInTheDocument();
  });

  it('removes the link and gives up the URL also when the download cannot start', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { revoke } = stubObjectUrls();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw new Error('Herunterladen gesperrt');
    });
    // The error still goes up as usual; here it is caught so the test can look afterwards.
    const reported: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      reported.push(event.error);
      event.preventDefault();
    };
    window.addEventListener('error', onError);
    try {
      render(<EmergencyKeyView emergencyKey={KEY} />);
      fireEvent.click(screen.getByRole('button', { name: 'Herunterladen' }));
    } finally {
      window.removeEventListener('error', onError);
    }
    expect(reported).toHaveLength(1);
    expect(document.querySelector('a[download]')).toBeNull();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:http://localhost/schluessel');
  });

  it('offers the key as a text file', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { blobs, revoke } = stubObjectUrls();
    const clicks = catchLinkClicks();
    render(<EmergencyKeyView emergencyKey={KEY} />);
    fireEvent.click(screen.getByRole('button', { name: 'Herunterladen' }));

    expect(clicks).toEqual([
      { href: 'blob:http://localhost/schluessel', download: 'unraid-backup-notfallschluessel.txt', inPage: true },
    ]);
    expect(blobs).toHaveLength(1);
    expect(blobs[0]!.type).toBe('text/plain;charset=utf-8');
    expect(await textOf(blobs[0]!)).toBe(`Notfallschlüssel für Backup Butler\n\n${KEY}\n\n${PURPOSE}\n${EXACT}\n${LOOK_ALIKES}\n`);
    // The link is gone again, and so is the URL once the browser had time to fetch it.
    expect(document.querySelector('a[download]')).toBeNull();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:http://localhost/schluessel');
  });

  it('writes the file as UTF-8', async () => {
    const { blobs } = stubObjectUrls();
    catchLinkClicks();
    render(<EmergencyKeyView emergencyKey={KEY} />);
    await userEvent.click(screen.getByRole('button', { name: 'Herunterladen' }));
    const bytes = new Uint8Array(await new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.readAsArrayBuffer(blobs[0]!);
    }));
    // No byte order mark; "Notfallschl" then "ü" as C3 BC in UTF-8.
    expect([...bytes.slice(0, 13)]).toEqual([0x4e, 0x6f, 0x74, 0x66, 0x61, 0x6c, 0x6c, 0x73, 0x63, 0x68, 0x6c, 0xc3, 0xbc]);
  });

  it('prints on request', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    render(<EmergencyKeyView emergencyKey={KEY} />);
    await userEvent.click(screen.getByRole('button', { name: 'Drucken' }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('puts the title, the key and the sentences on the printed sheet, without the buttons', () => {
    render(<EmergencyKeyView emergencyKey={KEY} />);
    const sheet = screen.getByText(KEY).closest('.ek-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet).toHaveTextContent('Notfallschlüssel für Backup Butler');
    expect(sheet).toContainElement(screen.getByText(PURPOSE));
    expect(sheet).toContainElement(screen.getByText(EXACT));
    // Shown on paper by the print rules, as the other hidden lines of the sheet.
    expect(screen.getByText(LOOK_ALIKES)).toHaveAttribute('hidden');
    expect(sheet).toContainElement(screen.getByText(LOOK_ALIKES));
    expect(sheet).not.toContainElement(screen.getByRole('button', { name: 'Drucken' }));
  });

  it('the sheet stands after the key, shown only in print', () => {
    const { container } = render(<EmergencyKeyView emergencyKey={KEY} />);
    const first = container.querySelector('.ek-sheet')!;
    const second = container.querySelector('.es-sheet')!;
    expect(second).not.toBeNull();
    // Its own block after the key's sheet, not inside it, and before the buttons.
    expect(first).not.toContainElement(second as HTMLElement);
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(second.compareDocumentPosition(container.querySelector('.ek-actions')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(second).toHaveAttribute('hidden');
    expect(second).toHaveTextContent('Im Notfall');
    // The key stays on the first sheet only.
    expect(second).not.toHaveTextContent(KEY);
  });
});
