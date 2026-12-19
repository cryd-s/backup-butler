import type { EmergencyFile, EmergencyTarget } from '@api';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmergencyTargets } from './EmergencyTargets.tsx';

const STORAGE_BOX_SENTENCE =
  'Für das Programm brauchst du später das Passwort des Unterkontos deiner Storage Box. Die App vergisst es, sobald ihr Schlüssel hinterlegt ist. Schreib es dir auf; in der Hetzner-Konsole kannst du es auch neu setzen.';

const STORAGE_BOX_PASSWORD_SENTENCE =
  'Für das Programm brauchst du später das Passwort des Unterkontos deiner Storage Box. Die App meldet sich selbst damit an. Schreib es dir auf und setz es in der Hetzner-Konsole nicht neu, solange es dieses Ziel gibt.';

const FILE_TEXT =
  'Die Notfalldatei sagt dem Programm für den PC, wo deine Ziele liegen. Sie enthält kein Passwort; für ein Ziel in Google Drive enthält sie den Clientschlüssel deines Google-Zugangs. Heb sie zusammen mit dem Notfallschlüssel und genauso sicher auf. Das Programm findest du bei den Releases dieses Projekts. Nimm für ein Ziel in Google Drive oder in einem S3-Speicher die neueste Version; ältere zeigen es nicht.';

const EMERGENCY_FILE: EmergencyFile = {
  format: 'unraid-backup-notfall', version: 1, createdAt: '2026-12-01T10:00:00.000Z', appVersion: '0.1.0',
  targets: [{ name: 'Lokale Platte', kind: 'local', repoId: '4f'.repeat(32), path: '/mnt/user/backup' }],
};

const originalUrls = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };

afterEach(() => {
  vi.restoreAllMocks();
  URL.createObjectURL = originalUrls.create;
  URL.revokeObjectURL = originalUrls.revoke;
});

describe('EmergencyTargets', () => {
  it('downloads backup-notfall.json from the answer it already has', async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return 'blob:http://localhost/notfall';
    });
    URL.revokeObjectURL = vi.fn();
    const clicks: { download: string; inPage: boolean }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ download: this.download, inPage: this.isConnected });
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      render(
        <EmergencyTargets targets={[{ name: 'Lokale Platte', kind: 'local', path: '/mnt/user/backup' }]} emergencyFile={EMERGENCY_FILE} />,
      );
      expect(screen.getByText(FILE_TEXT)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Notfalldatei herunterladen' }));
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(clicks).toEqual([{ download: 'backup-notfall.json', inPage: true }]);
      expect(blobs).toHaveLength(1);
      expect(blobs[0]!.type).toBe('application/json');
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blobs[0]!, 'utf-8');
      });
      expect(JSON.parse(text)).toEqual(EMERGENCY_FILE);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('says so instead of a button when the file is unavailable, and keeps the list', () => {
    render(
      <EmergencyTargets
        targets={[{ name: 'Lokale Platte', kind: 'local', path: '/mnt/user/backup' }]}
        emergencyFileUnavailable
      />,
    );
    expect(
      screen.getByText(
        'Die Notfalldatei lässt sich gerade nicht erstellen, weil die App eine ihrer eigenen Dateien nicht lesen konnte. Der Notfallschlüssel gilt trotzdem. Versuch es später noch einmal.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Notfalldatei herunterladen' })).not.toBeInTheDocument();
    expect(screen.queryByText(FILE_TEXT)).not.toBeInTheDocument();
    expect(screen.getByText('Lokale Platte')).toBeInTheDocument();
  });

  it('offers no emergency file when the answer has none', () => {
    render(<EmergencyTargets targets={[{ name: 'Lokale Platte', kind: 'local', path: '/mnt/user/backup' }]} />);
    expect(screen.queryByRole('button', { name: 'Notfalldatei herunterladen' })).not.toBeInTheDocument();
    expect(screen.queryByText(FILE_TEXT)).not.toBeInTheDocument();
    expect(screen.queryByText(/lässt sich gerade nicht erstellen/)).not.toBeInTheDocument();
  });

  it('lists kind, address, port, user and folder, and the storage box sentence', () => {
    render(
      <EmergencyTargets
        targets={[
          { name: 'Lokale Platte', kind: 'local', path: '/mnt/disk2/backup' },
          { name: 'Meine Box', kind: 'storagebox', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup', auth: 'key' },
          { name: 'Mein Server', kind: 'sftp', host: 'sftp.example.org', port: 2222, user: 'sicherung', path: 'sicherung/unraid' },
        ]}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Was du im Notfall brauchst' })).toBeInTheDocument();
    const [local, box, sftp] = screen.getAllByRole('listitem');
    // A target on a path: its folder, nothing else.
    expect(local).toHaveTextContent('Lokale Platte');
    expect(within(local!).getByText('Art').nextElementSibling).toHaveTextContent('Lokaler Ordner');
    expect(within(local!).getByText('Ordner').nextElementSibling).toHaveTextContent('/mnt/disk2/backup');
    expect(within(local!).queryByText('Adresse')).not.toBeInTheDocument();
    expect(within(local!).queryByText('Port')).not.toBeInTheDocument();
    expect(within(local!).queryByText('Benutzer')).not.toBeInTheDocument();

    expect(within(box!).getByText('Art').nextElementSibling).toHaveTextContent('Hetzner Storage Box');
    expect(within(box!).getByText('Adresse').nextElementSibling).toHaveTextContent('u123456.your-storagebox.de');
    expect(within(box!).getByText('Port').nextElementSibling).toHaveTextContent('23');
    expect(within(box!).getByText('Benutzer').nextElementSibling).toHaveTextContent('u123456');
    expect(within(box!).getByText('Ordner').nextElementSibling).toHaveTextContent('unraid-backup');

    expect(within(sftp!).getByText('Art').nextElementSibling).toHaveTextContent('SFTP');
    expect(within(sftp!).getByText('Port').nextElementSibling).toHaveTextContent('2222');
    expect(within(sftp!).getByText('Ordner').nextElementSibling).toHaveTextContent('sicherung/unraid');

    // The sentence is the Storage Box's: once, and no password anywhere.
    expect(screen.getAllByText(STORAGE_BOX_SENTENCE)).toHaveLength(1);
    expect(screen.queryByText(/Passwort:/)).not.toBeInTheDocument();
  });

  it('names the share of a NAS and the storage area of S3 in rows of their own, in their order', () => {
    render(
      <EmergencyTargets
        targets={[
          { name: 'NAS', kind: 'nas', host: 'nas.heimnetz.test', user: 'sicherung', share: 'backup', path: 'unraid-backup', auth: 'password' },
          { name: 'S3', kind: 's3', host: 's3.example.test', bucket: 'mein-speicher', path: 'unraid-backup' },
        ]}
      />,
    );
    const [nas, s3] = screen.getAllByRole('listitem');
    const labels = (item: HTMLElement) => within(item).getAllByRole('term').map((term) => term.textContent);
    expect(labels(nas!)).toEqual(['Art', 'Adresse', 'Benutzer', 'Freigabe', 'Ordner']);
    expect(within(nas!).getByText('Freigabe').nextElementSibling).toHaveTextContent('backup');
    expect(within(nas!).getByText('Art').nextElementSibling).toHaveTextContent('NAS');
    expect(labels(s3!)).toEqual(['Art', 'Adresse', 'Speicherbereich', 'Ordner']);
    expect(within(s3!).getByText('Speicherbereich').nextElementSibling).toHaveTextContent('mein-speicher');
    expect(within(s3!).getByText('Ordner').nextElementSibling).toHaveTextContent('unraid-backup');
    // Neither has the sentence of a Storage Box, and no password or key anywhere.
    expect(screen.queryByText(STORAGE_BOX_SENTENCE)).not.toBeInTheDocument();
    expect(screen.queryByText(STORAGE_BOX_PASSWORD_SENTENCE)).not.toBeInTheDocument();
  });

  it('names a NAS without login with the row „Benutzer“ and its own sentence, in the place of the user', () => {
    render(
      <EmergencyTargets
        targets={[
          { name: 'Gast-NAS', kind: 'nas', host: 'nas.heimnetz.test', guest: true, share: 'backup', path: 'unraid-backup', auth: 'password' },
          { name: 'NAS', kind: 'nas', host: 'nas.heimnetz.test', user: 'sicherung', share: 'backup', path: 'unraid-backup', auth: 'password' },
        ]}
      />,
    );
    const [guest, login] = screen.getAllByRole('listitem');
    const labels = (item: HTMLElement) => within(item).getAllByRole('term').map((term) => term.textContent);
    expect(labels(guest!)).toEqual(['Art', 'Adresse', 'Benutzer', 'Freigabe', 'Ordner']);
    expect(within(guest!).getByText('Benutzer').nextElementSibling).toHaveTextContent('keiner (ohne Anmeldung)');
    // A target with a login shows its user as before.
    expect(within(login!).getByText('Benutzer').nextElementSibling).toHaveTextContent('sicherung');
  });

  it('an S3 target shows address, Speicherbereich, folder and emergencyS3', () => {
    const S3_SENTENCE =
      'Für das Programm brauchst du später den Zugangsschlüssel deines S3-Speichers, Kennung und geheimen Teil. Die App zeigt ihn nicht wieder. Hast du ihn nicht aufgehoben, erzeugst du beim Anbieter einen neuen.';
    render(
      <EmergencyTargets
        targets={[
          { name: 'Hetzner Object Storage', kind: 's3', host: 'fsn1.your-objectstorage.com', bucket: 'mein-speicher', path: 'unraid-backup' },
          { name: 'Lokale Platte', kind: 'local', path: '/mnt/disk2/backup' },
          { name: 'Meine Box', kind: 'storagebox', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup', auth: 'key' },
        ]}
        emergencyFile={EMERGENCY_FILE}
      />,
    );
    const [s3, local, box] = screen.getAllByRole('listitem');
    expect(within(s3!).getAllByRole('term').map((term) => term.textContent)).toEqual(['Art', 'Adresse', 'Speicherbereich', 'Ordner']);
    expect(within(s3!).getByText('Art').nextElementSibling).toHaveTextContent(/^S3$/);
    expect(within(s3!).getByText('Adresse').nextElementSibling).toHaveTextContent(/^fsn1\.your-objectstorage\.com$/);
    expect(within(s3!).getByText('Speicherbereich').nextElementSibling).toHaveTextContent(/^mein-speicher$/);
    expect(within(s3!).getByText('Ordner').nextElementSibling).toHaveTextContent(/^unraid-backup$/);
    // The key is not in the file (SD2): the sentence under the S3 target, once, and under no other.
    expect(within(s3!).getByText(S3_SENTENCE)).toBeInTheDocument();
    expect(screen.getAllByText(S3_SENTENCE)).toHaveLength(1);
    expect(within(local!).queryByText(S3_SENTENCE)).not.toBeInTheDocument();
    expect(within(box!).queryByText(S3_SENTENCE)).not.toBeInTheDocument();
    expect(within(s3!).queryByText(STORAGE_BOX_SENTENCE)).not.toBeInTheDocument();
    // Two S3 targets: the sentence under each.
    render(
      <EmergencyTargets
        targets={[
          { name: 'A', kind: 's3', host: 's3.wasabisys.com', bucket: 'a-speicher', path: 'unraid-backup' },
          { name: 'B', kind: 's3', host: 's3.example.test:9000', bucket: 'b-speicher', path: 'backup' },
        ]}
      />,
    );
    expect(screen.getAllByText(S3_SENTENCE)).toHaveLength(3);
  });

  it('tells of a storage box that logs in with the password that the app keeps it, and not to set it anew', () => {
    render(
      <EmergencyTargets
        targets={[{ name: 'Meine Box', kind: 'storagebox', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456', path: 'unraid-backup', auth: 'password' }]}
      />,
    );
    expect(screen.getByText(STORAGE_BOX_PASSWORD_SENTENCE)).toBeInTheDocument();
    expect(screen.queryByText(STORAGE_BOX_SENTENCE)).not.toBeInTheDocument();
  });

  it('puts the sentence of each storage box under that box when they log in differently', () => {
    render(
      <EmergencyTargets
        targets={[
          { name: 'Box A', kind: 'storagebox', host: 'u1.your-storagebox.de', port: 23, user: 'u1', path: 'a', auth: 'key' },
          { name: 'Box B', kind: 'storagebox', host: 'u2.your-storagebox.de', port: 23, user: 'u2', path: 'b', auth: 'password' },
        ]}
      />,
    );
    const [a, b] = screen.getAllByRole('listitem');
    expect(within(a!).getByText(STORAGE_BOX_SENTENCE)).toBeInTheDocument();
    expect(within(a!).queryByText(STORAGE_BOX_PASSWORD_SENTENCE)).not.toBeInTheDocument();
    expect(within(b!).getByText(STORAGE_BOX_PASSWORD_SENTENCE)).toBeInTheDocument();
    expect(within(b!).queryByText(STORAGE_BOX_SENTENCE)).not.toBeInTheDocument();
  });

  it('names a OneDrive target with its folder as the program takes it, without OneDrive/ before it', () => {
    render(<EmergencyTargets targets={[{ name: 'OneDrive', kind: 'onedrive', path: 'Unraid-Backup' }]} />);
    const [drive] = screen.getAllByRole('listitem');
    expect(drive).toHaveTextContent('OneDrive');
    expect(within(drive!).getByText('Art').nextElementSibling).toHaveTextContent('OneDrive');
    // The label of the program's field, and the folder alone: typed as written down, the program opens it.
    expect(within(drive!).getByText('Ordner in OneDrive').nextElementSibling).toHaveTextContent(/^Unraid-Backup$/);
    expect(within(drive!).queryByText('Ordner')).not.toBeInTheDocument();
    expect(drive).not.toHaveTextContent('OneDrive/');
    expect(within(drive!).queryByText('Adresse')).not.toBeInTheDocument();
    expect(within(drive!).queryByText('Port')).not.toBeInTheDocument();
    expect(within(drive!).queryByText('Benutzer')).not.toBeInTheDocument();
    expect(screen.queryByText(STORAGE_BOX_SENTENCE)).not.toBeInTheDocument();
  });

  it('names a Google Drive target with its folder and client id', () => {
    const clientId = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
    const secret = 'GOCSPX-MadeUp-Secret-0004';
    // Even an answer that carried the secret would not put it on the page.
    const answered = { name: 'Google Drive', kind: 'gdrive', path: 'Unraid-Backup', clientId, clientSecret: secret } as EmergencyTarget;
    render(<EmergencyTargets targets={[answered]} emergencyFile={EMERGENCY_FILE} />);
    const [drive] = screen.getAllByRole('listitem');
    expect(within(drive!).getByText('Art').nextElementSibling).toHaveTextContent(/^Google Drive$/);
    expect(within(drive!).getByText('Ordner in Google Drive').nextElementSibling).toHaveTextContent(/^Unraid-Backup$/);
    expect(within(drive!).getByText('Client-ID').nextElementSibling).toHaveTextContent(new RegExp(`^${clientId.replace(/\./g, '\\.')}$`));
    expect(within(drive!).getByText('Clientschlüssel: steht in der Notfalldatei')).toBeInTheDocument();
    expect(within(drive!).queryByText('Ordner')).not.toBeInTheDocument();
    expect(drive).not.toHaveTextContent('Google Drive/');
    for (const label of ['Adresse', 'Port', 'Benutzer']) expect(within(drive!).queryByText(label)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(secret);
    expect(document.body.innerHTML).not.toContain(secret);
    expect(document.body.textContent).not.toMatch(/Microsoft|OneDrive|Der Server|Platte|Freigabe/);
  });

  it('names no client id of a Google Drive target when the answer has none', () => {
    render(<EmergencyTargets targets={[{ name: 'Google Drive', kind: 'gdrive', path: 'Unraid-Backup' }]} />);
    const [drive] = screen.getAllByRole('listitem');
    expect(within(drive!).queryByText('Client-ID')).not.toBeInTheDocument();
    expect(within(drive!).getByText('Ordner in Google Drive').nextElementSibling).toHaveTextContent(/^Unraid-Backup$/);
  });

  it('says that the client secret is in the emergency file only when the target names a client and a file can be made', () => {
    const SECRET_LINE = 'Clientschl\u00fcssel: steht in der Notfalldatei';
    const clientId = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
    const withClient: EmergencyTarget = { name: 'Google Drive', kind: 'gdrive', path: 'Unraid-Backup', clientId };
    // No file can be made: then the file holds nothing.
    const unavailable = render(<EmergencyTargets targets={[withClient]} emergencyFile={EMERGENCY_FILE} emergencyFileUnavailable />);
    expect(screen.getByText('Client-ID')).toBeInTheDocument();
    expect(screen.queryByText(SECRET_LINE)).not.toBeInTheDocument();
    unavailable.unmount();
    // No client id in the answer: the server put no client secret into the file.
    const noClient = render(
      <EmergencyTargets targets={[{ name: 'Google Drive', kind: 'gdrive', path: 'Unraid-Backup' }]} emergencyFile={EMERGENCY_FILE} />,
    );
    expect(screen.queryByText(SECRET_LINE)).not.toBeInTheDocument();
    noClient.unmount();
    // No file in the answer at all.
    const noFile = render(<EmergencyTargets targets={[withClient]} />);
    expect(screen.queryByText(SECRET_LINE)).not.toBeInTheDocument();
    noFile.unmount();
    // Both there: the line.
    render(<EmergencyTargets targets={[withClient]} emergencyFile={EMERGENCY_FILE} />);
    expect(screen.getByText(SECRET_LINE)).toBeInTheDocument();
  });

  it('says nothing about a storage box when there is none', () => {
    render(<EmergencyTargets targets={[{ name: 'Mein Server', kind: 'sftp', host: 'sftp.example.org', port: 22, user: 'a', path: 'b' }]} />);
    expect(screen.queryByText(STORAGE_BOX_SENTENCE)).not.toBeInTheDocument();
  });

  it('offers the program for the PC after the emergency file, also when no file can be made (Etappe 19)', () => {
    const targets: EmergencyTarget[] = [{ name: 'Lokale Platte', kind: 'local', path: '/mnt/user/backup' }];
    const { rerender } = render(<EmergencyTargets targets={targets} emergencyFile={EMERGENCY_FILE} />);
    const group = screen.getByRole('group', { name: 'Das Programm für den PC herunterladen' });
    // The four systems and the page of all versions.
    expect(within(group).getAllByRole('link')).toHaveLength(5);
    // First where the targets are, then the program that reads them.
    const button = screen.getByRole('button', { name: 'Notfalldatei herunterladen' });
    expect(button.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    rerender(<EmergencyTargets targets={targets} emergencyFileUnavailable />);
    expect(screen.getByRole('group', { name: 'Das Programm für den PC herunterladen' })).toBeInTheDocument();
  });

  it('shows nothing without targets', () => {
    const { container } = render(<EmergencyTargets targets={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
