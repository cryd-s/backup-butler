import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientErrorCode } from '../api.ts';
import { formatTimeOfDay } from '../format.ts';
import { t } from '../strings.ts';
import { SIGN_IN_POLL_MS } from './api.ts';
import { kindOfTarget } from './Entry.tsx';
import { programErrorText } from './host.ts';
import { ProgramApp } from './ProgramApp.tsx';
import { fakeServer, json, never, NOTHING_OPEN, refusal, SESSION } from './test-server.ts';

const LOCAL_ID = '4f8c2d9e1b7a6053c4e8f2a1d9b7c6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9';
const BOX_ID = '9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5ef';
const BOX_KEY = '[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';
const LOCAL = { name: 'Lokale Platte', kind: 'local', repoId: LOCAL_ID, path: '/mnt/user/backup' };
const BOX = { name: 'Storage Box', kind: 'storagebox', repoId: BOX_ID, path: 'unraid-backup', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', knownHosts: [BOX_KEY] };
const fileOf = (targets: unknown[]) =>
  JSON.stringify({ format: 'unraid-backup-notfall', version: 1, createdAt: '2026-12-01T10:00:00.000Z', appVersion: '0.1.0', targets });

const PASSWORD = 'Unterkonto-Pw-4711';
const SECRET = 'Backup-Pw-0815';

let server: ReturnType<typeof fakeServer>;

beforeEach(() => {
  server = fakeServer();
  globalThis.fetch = server.fetchMock as unknown as typeof fetch;
  server.on('GET /api/state', json(SESSION));
  server.on('GET /api/program/state', json(NOTHING_OPEN));
  server.on('GET /api/restore/folders', json([]));
});

afterEach(() => {
  // Nothing of either password stays in either storage of the browser.
  for (const storage of [localStorage, sessionStorage]) {
    const kept = JSON.stringify({ ...storage });
    expect(kept).not.toContain(PASSWORD);
    expect(kept).not.toContain(SECRET);
  }
});

async function renderEntry() {
  const view = render(<ProgramApp />);
  await screen.findByRole('heading', { name: t.program.where });
  return view;
}

function fileInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('no file input');
  return input;
}

async function upload(container: HTMLElement, text: string, name = 'backup-notfall.json'): Promise<void> {
  await userEvent.upload(fileInput(container), new File([text], name, { type: 'application/json' }));
}

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('Entry', () => {
  it('fills everything but the passwords from the emergency file', async () => {
    const { container } = await renderEntry();
    expect(fileInput(container)).toHaveAttribute('accept', '.json,application/json');
    expect(screen.getByText(t.program.openFileHint)).toBeInTheDocument();
    await userEvent.type(field(t.program.password), 'schon getippt');
    await upload(container, fileOf([BOX]));
    expect(screen.getByRole('radio', { name: t.program.kindSftp })).toBeChecked();
    expect(field(t.program.host).value).toBe('u123456.your-storagebox.de');
    expect(field(t.program.port).value).toBe('23');
    expect(field(t.program.user).value).toBe('u123456-sub1');
    expect(field(t.program.folder).value).toBe('unraid-backup');
    // The passwords stay as the person typed them: the file has none.
    expect(field(t.program.password).value).toBe('schon getippt');
    expect(field(t.program.secret).value).toBe('');
    expect(screen.queryByRole('combobox', { name: t.program.fileTarget })).not.toBeInTheDocument();

    // A folder target: „Ordner" is chosen, and where it lay on the server is said.
    await upload(container, fileOf([LOCAL]));
    expect(screen.getByRole('radio', { name: t.program.kindFolder })).toBeChecked();
    expect(screen.getByText(t.program.fileFolderHint('/mnt/user/backup'))).toBeInTheDocument();
    expect(field(t.program.folderPath).value).toBe('');
    // No request went out for the file.
    expect(server.sent.filter((one) => one.method !== 'GET')).toEqual([]);
  });

  it('tells where a NAS of the file lay: its share, its device and the folder in the share', async () => {
    const { container } = await renderEntry();
    const nas = { name: 'NAS', kind: 'nas', repoId: LOCAL_ID, path: 'backup/unraid-backup/server', host: 'nas.heimnetz.test', user: 'sicherung' };
    await upload(container, fileOf([nas]));
    expect(screen.getByRole('radio', { name: t.program.kindFolder })).toBeChecked();
    expect(screen.getByText(t.program.nasFolderHint('backup', 'nas.heimnetz.test', 'unraid-backup/server'))).toBeInTheDocument();
    expect(screen.getByText(
      'Auf dem Server lag dieses Ziel in der Freigabe \u201ebackup\u201c auf dem Gerät \u201enas.heimnetz.test\u201c, im Ordner \u201eunraid-backup/server\u201c. Verbinde diese Freigabe auf diesem PC (im Explorer \u201eNetzlaufwerk verbinden\u201c) und wähle dann den Ordner.',
    )).toBeInTheDocument();
    expect(screen.queryByText(t.program.fileFolderHint('backup/unraid-backup/server'))).not.toBeInTheDocument();
    expect(field(t.program.folderPath).value).toBe('');
    // A NAS of the file without its device, or without a folder in the share, is told as any other folder.
    await upload(container, fileOf([{ ...nas, host: undefined }]));
    expect(screen.getByText(t.program.fileFolderHint('backup/unraid-backup/server'))).toBeInTheDocument();
    await upload(container, fileOf([{ ...nas, path: 'backup' }]));
    expect(screen.getByText(t.program.fileFolderHint('backup'))).toBeInTheDocument();
    // A USB-Platte keeps the sentence of a folder.
    await upload(container, fileOf([{ name: 'USB-Platte', kind: 'usb', repoId: LOCAL_ID, path: '/mnt/disks/usb/backup' }]));
    expect(screen.getByText(t.program.fileFolderHint('/mnt/disks/usb/backup'))).toBeInTheDocument();
  });

  it('refuses a file that is no emergency file', async () => {
    const { container } = await renderEntry();
    await upload(container, '{"format":"etwas anderes"}', 'irgendwas.json');
    expect(await screen.findByText(t.program.fileBad)).toBeInTheDocument();
    await upload(container, 'kein JSON');
    expect(screen.getByText(t.program.fileBad)).toBeInTheDocument();
    // Too large to be one: not even read.
    await upload(container, `${fileOf([BOX])}${' '.repeat(1_048_577)}`);
    expect(screen.getByText(t.program.fileBad)).toBeInTheDocument();
    expect(field(t.program.host).value).toBe('');
    // A file of the app without a target the program can open (since S3, every kind of the app opens: none at all).
    await upload(container, fileOf([]));
    expect(await screen.findByText(t.program.fileNone)).toBeInTheDocument();
    expect(screen.queryByText(t.program.fileBad)).not.toBeInTheDocument();
    // A good file takes the sentence away.
    await upload(container, fileOf([BOX]));
    expect(screen.queryByText(t.program.fileNone)).not.toBeInTheDocument();
    expect(field(t.program.host).value).toBe('u123456.your-storagebox.de');
  });

  it('asks which target when the file names several', async () => {
    const { container } = await renderEntry();
    await upload(container, fileOf([LOCAL, BOX]));
    const which = screen.getByRole('combobox', { name: t.program.fileTarget });
    expect([...(which as HTMLSelectElement).options].map((one) => one.textContent)).toEqual(['Lokale Platte', 'Storage Box']);
    expect(screen.getByRole('radio', { name: t.program.kindFolder })).toBeChecked();
    await userEvent.selectOptions(which, 'Storage Box');
    expect(screen.getByRole('radio', { name: t.program.kindSftp })).toBeChecked();
    expect(field(t.program.host).value).toBe('u123456.your-storagebox.de');
    expect(screen.queryByText(t.program.fileFolderHint('/mnt/user/backup'))).not.toBeInTheDocument();
  });

  it('follows the two choices with the file: the first target of the kind chosen, or none and a line', async () => {
    const { container } = await renderEntry();
    await upload(container, fileOf([LOCAL, BOX]));
    expect(screen.getByRole('radio', { name: t.program.kindFolder })).toBeChecked();
    // The other choice takes the file's first target of that kind, as if it had been chosen in „Welches Ziel?".
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindSftp }));
    expect(field(t.program.host).value).toBe('u123456.your-storagebox.de');
    expect((screen.getByRole('combobox', { name: t.program.fileTarget }) as HTMLSelectElement).value).toBe('1');
    expect(screen.queryByText(t.program.fileUnused)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.getByText(t.program.fileFolderHint('/mnt/user/backup'))).toBeInTheDocument();
    expect((screen.getByRole('combobox', { name: t.program.fileTarget }) as HTMLSelectElement).value).toBe('0');

    // A file with only a Storage Box: the folder choice puts it aside for this opening and says so.
    server.on('POST /api/program/open', never());
    await upload(container, fileOf([BOX]));
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.getByText('F\u00fcr dieses \u00d6ffnen wird die Notfalldatei nicht benutzt: Sie nennt kein Ziel dieser Art.')).toBeInTheDocument();
    expect(screen.queryByText(t.program.fileFolderHint('unraid-backup'))).not.toBeInTheDocument();
    await userEvent.type(field(t.program.folderPath), 'E:\\backup');
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([
      { kind: 'folder', name: null, path: 'E:\\backup', secret: SECRET, repoId: null },
    ]);
  });

  it('takes the line about the file put aside away when that file goes', async () => {
    const { container } = await renderEntry();
    await upload(container, fileOf([BOX]));
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.getByText(t.program.fileUnused)).toBeInTheDocument();
    // A file that is none: no file is loaded any more, and no line speaks of one.
    await upload(container, 'kein JSON');
    expect(await screen.findByText(t.program.fileBad)).toBeInTheDocument();
    expect(screen.queryByText(t.program.fileUnused)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindSftp }));
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.queryByText(t.program.fileUnused)).not.toBeInTheDocument();
    // The same for a file of the app without a target the program can open.
    await upload(container, fileOf([BOX]));
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.getByText(t.program.fileUnused)).toBeInTheDocument();
    await upload(container, fileOf([]));
    expect(await screen.findByText(t.program.fileNone)).toBeInTheDocument();
    expect(screen.queryByText(t.program.fileUnused)).not.toBeInTheDocument();
  });

  it('puts the focus on the heading „Wo liegen deine Backups?"', async () => {
    await renderEntry();
    await waitFor(() => expect(screen.getByRole('heading', { name: t.program.where })).toHaveFocus());
  });

  it('sends the open request with exactly the fields of the form', async () => {
    server.on('POST /api/program/open', never());
    const first = await renderEntry();
    await upload(first.container, fileOf([LOCAL, BOX]));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: t.program.fileTarget }), 'Storage Box');
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([{
      kind: 'storagebox', name: 'Storage Box', host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup',
      password: PASSWORD, secret: SECRET, knownHosts: [BOX_KEY], repoId: BOX_ID,
    }]);
    expect(screen.getByRole('button', { name: t.program.opening })).toHaveAttribute('aria-disabled', 'true');
    first.unmount();

    // Without the file: „sftp", and nothing the file would give.
    server.sent.length = 0;
    await renderEntry();
    await userEvent.type(field(t.program.host), 'sftp.example.org');
    await userEvent.clear(field(t.program.port));
    await userEvent.type(field(t.program.port), '2222');
    await userEvent.type(field(t.program.user), 'besitzer');
    await userEvent.type(field(t.program.folder), 'backups/Meine Bilder 2024');
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([{
      kind: 'sftp', name: null, host: 'sftp.example.org', port: 2222, user: 'besitzer', path: 'backups/Meine Bilder 2024',
      password: PASSWORD, secret: SECRET, knownHosts: null, repoId: null,
    }]);
  });

  it('sends a folder of this PC, chosen in the dialog, with the file and without', async () => {
    server.on('POST /api/program/open', never());
    server.on('GET /api/program/browse', (request) =>
      request.query.get('path') === null
        ? json({ root: 'pc', path: '', parent: null, entries: [{ name: 'E:\\', path: 'E:\\' }] })
        : json({ root: 'pc', path: 'E:\\', parent: null, entries: [{ name: 'backup', path: 'E:\\backup' }] }));
    const { container } = await renderEntry();
    await upload(container, fileOf([LOCAL]));
    await userEvent.click(screen.getByRole('button', { name: t.program.choose }));
    const dialog = within(await screen.findByRole('dialog', { name: t.program.chooseTitle }));
    expect(dialog.getByText(t.folderPicker.roots.pc)).toBeInTheDocument();
    await userEvent.click(await dialog.findByRole('button', { name: 'E:\\' }));
    await userEvent.click(await dialog.findByRole('button', { name: 'backup' }));
    await userEvent.click(dialog.getByRole('button', { name: t.folderPicker.take }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(field(t.program.folderPath).value).toBe('E:\\backup');
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([
      { kind: 'folder', name: 'Lokale Platte', path: 'E:\\backup', secret: SECRET, repoId: LOCAL_ID },
    ]);
  });

  it('says how to open a downloaded copy when the folder holds another target than the file names', async () => {
    server.on('POST /api/program/open', refusal('program_other_target'));
    const { container } = await renderEntry();
    await upload(container, fileOf([LOCAL]));
    expect(screen.getByRole('radio', { name: t.program.kindFolder })).toBeChecked();
    await userEvent.type(field(t.program.folderPath), 'E:\\Downloads\\Unraid-Backup');
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t.program.otherTargetFromFile);
    expect(screen.queryByText(t.errors.codes.program_other_target)).not.toBeInTheDocument();
    expect(server.to('POST /api/program/open').map((one) => (one.body as { repoId: string | null }).repoId)).toEqual([LOCAL_ID]);
    // The way the sentence names is there: „Beenden" at the top of the page.
    expect(t.program.otherTargetFromFile).toContain(`\u201e${t.program.quit}\u201c`);
    expect(screen.getByRole('button', { name: t.program.quit })).toBeInTheDocument();
  });

  it('says that another target lies there, as before, when no file named one', async () => {
    server.on('POST /api/program/open', refusal('program_other_target'));
    await renderEntry();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await userEvent.type(field(t.program.folderPath), 'E:\\backup');
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t.errors.codes.program_other_target);
    expect(screen.queryByText(t.program.otherTargetFromFile)).not.toBeInTheDocument();
  });

  it('empties the password fields after sending', async () => {
    server.on('POST /api/program/open', refusal('target_wrong_password'));
    await renderEntry();
    await userEvent.type(field(t.program.host), 'sftp.example.org');
    await userEvent.type(field(t.program.user), 'besitzer');
    await userEvent.type(field(t.program.folder), 'backups');
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByText(t.program.errors.target_wrong_password)).toBeInTheDocument();
    expect(field(t.program.password).value).toBe('');
    expect(field(t.program.secret).value).toBe('');
    // Everything else stays.
    expect(field(t.program.host).value).toBe('sftp.example.org');
    expect(document.body.innerHTML).not.toContain(PASSWORD);
    expect(document.body.innerHTML).not.toContain(SECRET);

    // A refused field is marked, and the sentence says so.
    server.on('POST /api/program/open', refusal('invalid_input', 400, { field: 'user' }));
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByText(t.program.fieldWrong(t.program.user))).toBeInTheDocument();
    expect(field(t.program.user)).toHaveAttribute('aria-invalid', 'true');
    expect(field(t.program.user)).toHaveFocus();
    expect(field(t.program.host)).not.toHaveAttribute('aria-invalid');
    expect(field(t.program.password).value).toBe('');
    expect(field(t.program.secret).value).toBe('');
  });

  it('names an empty field before anything is sent, marks it, puts the focus there and keeps both passwords', async () => {
    const { container } = await renderEntry();
    await userEvent.type(field(t.program.user), 'besitzer');
    await userEvent.type(field(t.program.folder), 'backups');
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    // The address is forgotten.
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(screen.getByText('Prüf das Feld „Adresse“.')).toBeInTheDocument();
    expect(field(t.program.host)).toHaveAttribute('aria-invalid', 'true');
    expect(field(t.program.host)).toHaveFocus();
    expect(field(t.program.host)).toHaveAccessibleDescription('Prüf das Feld „Adresse“.');
    expect(field(t.program.password).value).toBe(PASSWORD);
    expect(field(t.program.secret).value).toBe(SECRET);
    expect(server.to('POST /api/program/open')).toEqual([]);
    // The mark is the program's own: the app's forms stay as they are.
    expect(container.querySelector('.pg-entry')).not.toBeNull();

    // Typed: the mark goes; the next empty field (here the port) is named in its turn.
    await userEvent.type(field(t.program.host), 'sftp.example.org');
    expect(field(t.program.host)).not.toHaveAttribute('aria-invalid');
    await userEvent.clear(field(t.program.port));
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(screen.getByText('Prüf das Feld „Port“.')).toBeInTheDocument();
    expect(field(t.program.port)).toHaveFocus();
    expect(server.to('POST /api/program/open')).toEqual([]);

    // A folder of this PC: the field of the folder by its own label.
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(screen.getByText(`Prüf das Feld „${t.program.folderPath}“.`)).toBeInTheDocument();
    expect(field(t.program.folderPath)).toHaveFocus();
    expect(server.to('POST /api/program/open')).toEqual([]);
  });

  it('says why an opening failed in the words of the program', async () => {
    await renderEntry();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    const tryOnce = async (answer: Response, sentence: string) => {
      server.on('POST /api/program/open', answer);
      await userEvent.clear(field(t.program.folderPath));
      await userEvent.type(field(t.program.folderPath), 'E:\\backup');
      await userEvent.type(field(t.program.secret), SECRET);
      await userEvent.click(screen.getByRole('button', { name: t.program.open }));
      expect(await screen.findByText(sentence)).toBeInTheDocument();
    };
    await tryOnce(refusal('path_not_found', 404), t.program.errors.path_not_found);
    // The sentence of OneDrive is OneDrive's alone.
    expect(screen.queryByText(/in diesem OneDrive/)).not.toBeInTheDocument();
    await tryOnce(refusal('program_not_a_target'), t.errors.codes.program_not_a_target);
    // An opening's internal_error has no line in the text window (409); an unexpected error of the server has (500).
    await tryOnce(refusal('internal_error'), t.program.openFailed);
    await tryOnce(refusal('internal_error', 500), t.program.errors.internal_error);
    // A field of the file that the server refuses: the file is at fault, no field of the form.
    await tryOnce(refusal('invalid_input', 400, { field: 'knownHosts' }), t.program.fileBad);
    expect(screen.queryByText(/^Prüf das Feld/)).not.toBeInTheDocument();
  });

  it('shows the first host key sentence after opening without the file', async () => {
    server.on('POST /api/program/open', async () => {
      server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't1', name: 'sftp.example.org', kind: 'sftp' } }));
      return json({ targetId: 't1', name: 'sftp.example.org', kind: 'sftp', firstHostKeys: ['SHA256:abcDEF123', 'SHA256:xyz987'] });
    });
    await renderEntry();
    await userEvent.type(field(t.program.host), 'sftp.example.org');
    await userEvent.type(field(t.program.user), 'besitzer');
    await userEvent.type(field(t.program.folder), 'backups');
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    // Two keys: the plural, and „sie".
    expect(await screen.findByText(t.program.firstHostKeys)).toBeInTheDocument();
    expect(screen.getByText('SHA256:abcDEF123')).toBeInTheDocument();
    expect(screen.getByText('SHA256:xyz987')).toBeInTheDocument();
    expect(screen.getByText(t.program.firstHostKeysAfter)).toBeInTheDocument();
    expect(screen.queryByText(t.program.firstHostKey)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.firstHostKeyAfter)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: t.program.another })).toBeInTheDocument();

    // One key: the singular, and „ihn".
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    server.on('POST /api/program/open', async () => {
      server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't3', name: 'sftp.example.org', kind: 'sftp' } }));
      return json({ targetId: 't3', name: 'sftp.example.org', kind: 'sftp', firstHostKeys: ['SHA256:einer'] });
    });
    // A new form: every field the opening needs is filled in again (an empty one is named before anything is sent).
    await userEvent.type(field(t.program.host), 'sftp.example.org');
    await userEvent.type(field(t.program.user), 'besitzer');
    await userEvent.type(field(t.program.folder), 'backups');
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByText(t.program.firstHostKey)).toBeInTheDocument();
    expect(screen.getByText('SHA256:einer')).toBeInTheDocument();
    expect(screen.getByText(t.program.firstHostKeyAfter)).toBeInTheDocument();
    expect(screen.queryByText(t.program.firstHostKeys)).not.toBeInTheDocument();

    // With the file there is no such sentence.
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    server.on('POST /api/program/open', async () => {
      server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't2', name: 'Storage Box', kind: 'storagebox' } }));
      return json({ targetId: 't2', name: 'Storage Box', kind: 'storagebox', firstHostKeys: null });
    });
    await upload(document.body, fileOf([BOX]));
    await userEvent.type(field(t.program.password), PASSWORD);
    await userEvent.type(field(t.program.secret), SECRET);
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument());
    expect(screen.queryByText(t.program.firstHostKey)).not.toBeInTheDocument();
    expect(screen.queryByText('SHA256:abcDEF123')).not.toBeInTheDocument();
  });

  it('says under the form that the program belongs on the own PC', async () => {
    await renderEntry();
    expect(screen.getByText(t.program.ownPc)).toBeInTheDocument();
    expect(field(t.program.port).value).toBe('23');
    expect(field(t.program.password)).toHaveAttribute('type', 'password');
    expect(field(t.program.secret)).toHaveAttribute('type', 'password');
  });

  it('in the window it says ownPcWindow, else ownPc', async () => {
    const outside = await renderEntry();
    expect(screen.getByText(t.program.ownPc)).toBeInTheDocument();
    expect(screen.queryByText(t.program.ownPcWindow)).not.toBeInTheDocument();
    outside.unmount();

    (globalThis as { chrome?: unknown }).chrome = { webview: { postMessage: vi.fn() } };
    try {
      await renderEntry();
      expect(screen.getByText(t.program.ownPcWindow)).toBeInTheDocument();
      expect(screen.queryByText(t.program.ownPc)).not.toBeInTheDocument();
    } finally {
      delete (globalThis as { chrome?: unknown }).chrome;
    }
  });

  it('the five kinds are choice cards with a radio in each label', async () => {
    await renderEntry();
    const group = screen.getByRole('radiogroup', { name: t.program.where });
    expect(group).toHaveClass('ov-choices-cards');
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((radio) => radio.closest('label')?.textContent)).toEqual([
      t.program.kindSftp, t.program.kindFolder, t.program.kindOneDrive, t.program.kindGoogleDrive, t.program.kindS3,
    ]);
    for (const radio of radios) expect(radio.closest('label')).toHaveClass('ov-choice');
    // „Öffnen" is the big main button.
    expect(screen.getByRole('button', { name: t.program.open })).toHaveClass('sb-btn', 'sb-btn-main', 'sb-btn-big');
  });
});

const S3_ID = '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a';
/** An S3 target as the app writes it into the file (handler.emergency): never its key. */
const S3_TARGET = {
  name: 'Hetzner Object Storage', kind: 's3', repoId: S3_ID, path: 'server/unraid-backup',
  host: 'fsn1.your-objectstorage.com', bucket: 'mein-speicher', region: 'fsn1', bucketLookup: 'dns',
};
/** The made-up key of the tests. */
const KEY_ID = 'UBTESTKENNUNG0000001';
const KEY_SECRET = 'ub-test-s3-geheim-0123456789abcdefghijklmnop';

describe('Entry: S3', () => {
  const s3 = t.s3Form;

  // The long values are typed without the pause between two keys (the pause made this file slow); typing is not what these tests pin.
  const quick = userEvent.setup({ delay: null });
  async function typeKey() {
    await quick.type(field(s3.accessKeyId), KEY_ID);
    await quick.type(field(s3.secretAccessKey), KEY_SECRET);
    await quick.type(field(t.program.secret), SECRET);
  }

  it('S3-Speicher is a choice; the file fills address, bucket and folder, and s3FromFile shows', async () => {
    expect(kindOfTarget('s3')).toBe('s3');
    server.on('POST /api/program/open', never());
    const { container } = await renderEntry();
    // The fourth choice, after the three there were; its fields under the names of the app.
    const choices = screen.getAllByRole('radio').map((radio) => radio.closest('label')?.textContent);
    expect(choices).toEqual([t.program.kindSftp, t.program.kindFolder, t.program.kindOneDrive, t.program.kindGoogleDrive, 'S3-Speicher']);
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindS3 }));
    expect(field(s3.endpoint).value).toBe('');
    expect(field(s3.endpoint)).toHaveAccessibleDescription(t.program.s3EndpointHint);
    expect(field(s3.bucket).value).toBe('');
    expect(field(s3.path).value).toBe('unraid-backup');
    expect(field(s3.accessKeyId).value).toBe('');
    expect(field(s3.secretAccessKey)).toHaveAttribute('type', 'password');
    expect(field(t.program.secret)).toHaveAttribute('type', 'password');
    const region = field(s3.region);
    expect(region.closest('details')).not.toBeNull();
    expect(within(region.closest('details')!).getByText(s3.advanced)).toBeInTheDocument();
    // Without the file: no sentence of the file.
    expect(screen.queryByText(t.program.s3FromFile)).not.toBeInTheDocument();
    // Nothing of the other choices.
    for (const label of [t.program.host, t.program.password, t.program.folderPath, t.program.oneDrivePath]) {
      expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    }

    // The file: address, bucket, folder and region; the key is typed.
    await userEvent.type(field(s3.accessKeyId), 'schon getippt');
    await upload(container, fileOf([LOCAL, S3_TARGET]));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: t.program.fileTarget }), 'Hetzner Object Storage');
    expect(screen.getByRole('radio', { name: t.program.kindS3 })).toBeChecked();
    expect(field(s3.endpoint).value).toBe('fsn1.your-objectstorage.com');
    expect(field(s3.bucket).value).toBe('mein-speicher');
    expect(field(s3.path).value).toBe('server/unraid-backup');
    expect(field(s3.region).value).toBe('fsn1');
    expect(field(s3.accessKeyId).value).toBe('schon getippt');
    expect(field(s3.secretAccessKey).value).toBe('');
    expect(screen.getByText(t.program.s3FromFile)).toBeInTheDocument();
    expect(screen.queryByText(t.program.fileFolderHint('server/unraid-backup'))).not.toBeInTheDocument();
    // The folder choice takes the file's folder target, and the sentence of S3 goes.
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.queryByText(t.program.s3FromFile)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindS3 }));
    expect(screen.getByText(t.program.s3FromFile)).toBeInTheDocument();

    // Sent with the addressing of the file, its name and its id; the key as typed.
    await userEvent.clear(field(s3.accessKeyId));
    await typeKey();
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([{
      kind: 's3', name: 'Hetzner Object Storage', endpoint: 'fsn1.your-objectstorage.com', region: 'fsn1', bucket: 'mein-speicher',
      bucketLookup: 'dns', path: 'server/unraid-backup', accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, secret: SECRET, repoId: S3_ID,
    }]);
    // Sent once: the key and the password are gone from the page.
    expect(field(s3.accessKeyId).value).toBe('');
    expect(field(s3.secretAccessKey).value).toBe('');
    expect(field(t.program.secret).value).toBe('');
    expect(document.body.innerHTML).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
    // No request but the opening carried it.
    const others = server.sent.filter((one) => one.method !== 'POST' || one.path !== '/api/program/open');
    expect(JSON.stringify(others)).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
  });

  it('without a file the page sends region \'\' and bucketLookup auto', async () => {
    server.on('POST /api/program/open', refusal('target_wrong_password'));
    await renderEntry();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindS3 }));
    await userEvent.type(field(s3.endpoint), ' fsn1.your-objectstorage.com ');
    await userEvent.type(field(s3.bucket), ' mein-speicher ');
    await typeKey();
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByText(t.program.errors.target_wrong_password)).toBeInTheDocument();
    // The program fills region and addressing from the address (SD12); the page sends what is typed, trimmed but the key.
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([{
      kind: 's3', name: null, endpoint: 'fsn1.your-objectstorage.com', region: '', bucket: 'mein-speicher', bucketLookup: 'auto',
      path: 'unraid-backup', accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, secret: SECRET, repoId: null,
    }]);
    // A region under „Erweitert" goes as typed.
    await userEvent.type(field(s3.region), ' eu-central-1 ');
    await typeKey();
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    await waitFor(() => expect(server.to('POST /api/program/open')).toHaveLength(2));
    expect(server.to('POST /api/program/open')[1]!.body).toMatchObject({ region: 'eu-central-1', bucketLookup: 'auto' });
  });

  it('a file with only an s3 target opens it', async () => {
    server.on('POST /api/program/open', async () => {
      server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't9', name: 'Hetzner Object Storage', kind: 's3' } }));
      return json({ targetId: 't9', name: 'Hetzner Object Storage', kind: 's3', firstHostKeys: null });
    });
    const { container } = await renderEntry();
    await upload(container, fileOf([S3_TARGET]));
    // No longer „kein Ziel, das das Programm öffnen kann": the choice S3, filled from the file.
    expect(screen.queryByText(t.program.fileNone)).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: t.program.kindS3 })).toBeChecked();
    expect(field(s3.endpoint).value).toBe('fsn1.your-objectstorage.com');
    await typeKey();
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument());
    expect(server.to('POST /api/program/open')).toHaveLength(1);
    // Another choice with the file: it names no target of that kind.
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    await upload(document.body, fileOf([S3_TARGET]));
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindSftp }));
    expect(screen.getByText(t.program.fileUnused)).toBeInTheDocument();
  });

  it('names an empty field of S3 before anything is sent, and a refusal at its field or by its code', async () => {
    await renderEntry();
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindS3 }));
    await userEvent.type(field(s3.endpoint), 's3.example.test:9000');
    await typeKey();
    // The bucket is forgotten: named, marked, focused; nothing is sent and the key stays.
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(screen.getByText(t.program.fieldWrong(s3.bucket))).toBeInTheDocument();
    expect(field(s3.bucket)).toHaveAttribute('aria-invalid', 'true');
    expect(field(s3.bucket)).toHaveFocus();
    expect(field(s3.secretAccessKey).value).toBe(KEY_SECRET);
    expect(server.to('POST /api/program/open')).toEqual([]);
    await userEvent.type(field(s3.bucket), 'mein-speicher');

    // A refusal at a field: its label; the region under „Erweitert" opened for it.
    for (const [refused, label] of [['accessKeyId', s3.accessKeyId], ['region', s3.region], ['endpoint', s3.endpoint]] as const) {
      server.on('POST /api/program/open', refusal('invalid_input', 400, { field: refused }));
      if (field(s3.accessKeyId).value === '') await typeKey();
      await userEvent.click(screen.getByRole('button', { name: t.program.open }));
      expect(await screen.findByText(t.program.fieldWrong(label))).toBeInTheDocument();
      expect(field(label)).toHaveAttribute('aria-invalid', 'true');
      await waitFor(() => expect(field(label)).toHaveFocus());
      if (refused === 'region') expect(field(label).closest('details')).toHaveAttribute('open');
    }
    // The addressing is the file's: a refusal of it is one of the file.
    server.on('POST /api/program/open', refusal('invalid_input', 400, { field: 'bucketLookup' }));
    await typeKey();
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByText(t.program.fileBad)).toBeInTheDocument();

    // The four codes of S3, in the words of the program.
    for (const code of ['s3_unreachable', 's3_key_refused', 's3_bucket_missing', 's3_refused'] as const) {
      server.on('POST /api/program/open', refusal(code));
      await typeKey();
      await userEvent.click(screen.getByRole('button', { name: t.program.open }));
      expect(await screen.findByText(t.program.errors[code])).toBeInTheDocument();
      // The app's and the program's sentence are one, but for the two the program words by itself (it only reads).
      if (code === 's3_bucket_missing' || code === 's3_refused') expect(t.program.errors[code]).not.toBe(t.errors.codes[code]);
      else expect(t.program.errors[code]).toBe(t.errors.codes[code]);
    }
    // The limit only stops a test that hangs: it sends eight forms in a row (about 1 s alone, over 5 s under the load of a whole run).
  }, 20_000);
});

const OD_ID = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809';
const ONEDRIVE = { name: 'OneDrive', kind: 'onedrive', repoId: OD_ID, path: 'Unraid-Backup' };
const LOGIN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_1';
const LOGIN_URL_2 = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=b15665d9-eda6-4092-8539-0eec376afd59&state=Zustand_2';
const STATE_1 = 'GET /api/program/onedrive/signin/s1';
const STATE_2 = 'GET /api/program/onedrive/signin/s2';

describe('Entry: OneDrive', () => {
  // Only setTimeout and clearTimeout are faked: React's own scheduling and the promises keep running.
  const user = userEvent.setup({ delay: null });
  const advance = (ms = SIGN_IN_POLL_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const up = (container: HTMLElement, text: string) => user.upload(fileInput(container), new File([text], 'backup-notfall.json', { type: 'application/json' }));
  /** Answers one request after the other with the given ones; the last repeats. */
  const inTurn = (...answers: Response[]) => {
    let at = 0;
    return () => answers[Math.min(at++, answers.length - 1)]!;
  };
  const waiting = () => json({ phase: 'waiting', code: null });
  const done = () => json({ phase: 'signed_in', code: null });
  const failedWith = (code: string | null) => json({ phase: 'failed', code });
  const signInButton = () => screen.getByRole('button', { name: t.oneDrive.signIn });
  const openButton = () => screen.getByRole('button', { name: t.program.open });
  const polls = (route: string) => server.to(route).length;

  async function startedSignIn(url = LOGIN_URL, id = 's1') {
    server.on('POST /api/program/onedrive/signin', json({ signInId: id, loginUrl: url }, 201));
    await user.click(signInButton());
    return screen.findByRole('link', { name: t.oneDrive.openPage });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Testing Library waits with setTimeout and moves "Jest" fake timers on by itself; for these it must be told about Vitest's.
    (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
    server.on('DELETE /api/program/onedrive/signin/s1', new Response(null, { status: 204 }));
    server.on('DELETE /api/program/onedrive/signin/s2', new Response(null, { status: 204 }));
  });

  afterEach(async () => {
    // Nothing of ours keeps waiting: once the page is gone, no request goes out any more, however long the clock runs.
    cleanup();
    const before = server.sent.length;
    await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 5);
    expect(server.sent.length).toBe(before);
    vi.useRealTimers();
    delete (globalThis as { jest?: unknown }).jest;
  });

  it('does not take a OneDrive entry for a folder, nor a folder entry for OneDrive', async () => {
    const { container } = await renderEntry();
    await up(container, fileOf([ONEDRIVE, LOCAL]));
    // The file's first target is the one of OneDrive.
    await waitFor(() => expect(screen.getByRole('radio', { name: t.program.kindOneDrive })).toBeChecked());
    expect(field(t.program.oneDrivePath).value).toBe('Unraid-Backup');
    expect(screen.queryByText(t.program.fileFolderHint('/mnt/user/backup'))).not.toBeInTheDocument();

    // The folder choice: the local one, with its folder at the server and its id.
    server.on('POST /api/program/open', refusal('target_unreachable'));
    await user.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.getByText(t.program.fileFolderHint('/mnt/user/backup'))).toBeInTheDocument();
    expect((screen.getByRole('combobox', { name: t.program.fileTarget }) as HTMLSelectElement).value).toBe('1');
    await user.type(field(t.program.folderPath), 'E:\\backup');
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(await screen.findByText(t.program.errors.target_unreachable)).toBeInTheDocument();
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([
      { kind: 'folder', name: 'Lokale Platte', path: 'E:\\backup', secret: SECRET, repoId: LOCAL_ID },
    ]);

    // OneDrive again: the one of OneDrive, and the line of the folder is gone.
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect((screen.getByRole('combobox', { name: t.program.fileTarget }) as HTMLSelectElement).value).toBe('0');
    expect(field(t.program.oneDrivePath).value).toBe('Unraid-Backup');
    expect(screen.queryByText(t.program.fileFolderHint('/mnt/user/backup'))).not.toBeInTheDocument();

    // No target of the Storage Box kind in the file: it is put aside for this opening.
    await user.click(screen.getByRole('radio', { name: t.program.kindSftp }));
    expect(screen.getByText(t.program.fileUnused)).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect(screen.queryByText(t.program.fileUnused)).not.toBeInTheDocument();
  });

  it('knows the three kinds of a choice', () => {
    expect(kindOfTarget('storagebox')).toBe('sftp');
    expect(kindOfTarget('sftp')).toBe('sftp');
    expect(kindOfTarget('onedrive')).toBe('onedrive');
    for (const kind of ['local', 'usb', 'nas'] as const) expect(kindOfTarget(kind)).toBe('folder');
  });

  it('prefills the folder of OneDrive from the emergency file', async () => {
    const { container } = await renderEntry();
    // Without a file: the name the app proposes.
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect(field(t.program.oneDrivePath).value).toBe('Unraid-Backup');
    expect(screen.queryByLabelText(t.program.password)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.program.host)).not.toBeInTheDocument();
    expect(field(t.program.secret)).toHaveAttribute('type', 'password');
    await up(container, fileOf([{ ...ONEDRIVE, path: 'Meine Bilder 2024/Backups' }]));
    await waitFor(() => expect(field(t.program.oneDrivePath).value).toBe('Meine Bilder 2024/Backups'));
    expect(screen.getByRole('radio', { name: t.program.kindOneDrive })).toBeChecked();
  });

  it('polls the sign-in until it is done and only then opens', async () => {
    server.on(STATE_1, inTurn(waiting(), waiting(), done()));
    server.on('POST /api/program/open', never());
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect(screen.queryByRole('link', { name: t.oneDrive.openPage })).not.toBeInTheDocument();
    const link = await startedSignIn();
    // The address leads to Microsoft, in a new tab, and stands nowhere as text.
    expect(link).toHaveAttribute('href', LOGIN_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(document.body.textContent).not.toContain('login.microsoftonline');
    expect(document.body.textContent).not.toContain('Zustand_1');
    expect(screen.getByText(t.program.signInSteps)).toBeInTheDocument();
    expect(screen.getByText(t.program.signInWaiting)).toBeInTheDocument();
    expect(polls(STATE_1)).toBe(0);

    await advance();
    expect(polls(STATE_1)).toBe(1);
    expect(screen.getByText(t.program.signInWaiting)).toBeInTheDocument();
    await advance();
    expect(polls(STATE_1)).toBe(2);
    expect(screen.queryByText(t.program.signedIn)).not.toBeInTheDocument();
    await advance();
    expect(polls(STATE_1)).toBe(3);
    expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
    expect(screen.queryByText(t.program.signInWaiting)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: t.oneDrive.openPage })).not.toBeInTheDocument();
    // Once done, nothing asks again.
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(3);

    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([
      { kind: 'onedrive', name: null, signInId: 's1', path: 'Unraid-Backup', secret: SECRET, repoId: null },
    ]);
    expect(field(t.program.secret).value).toBe('');
    // The opening runs (the program reads the file of the sign-in): it is not given up meanwhile.
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toEqual([]);
  });

  it('gives the sign-in up once the opening has succeeded, never before', async () => {
    server.on(STATE_1, done());
    let answer: (response: Response) => void = () => undefined;
    server.on('POST /api/program/open', new Promise<Response>((resolve) => { answer = resolve; }));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toEqual([]);
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't9', name: 'OneDrive', kind: 'onedrive' } }));
    await act(async () => { answer(json({ targetId: 't9', name: 'OneDrive', kind: 'onedrive', firstHostKeys: null })); });
    await waitFor(() => expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1));
    await advance(SIGN_IN_POLL_MS * 3);
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1);
  });

  it.each(['target_wrong_password', 'path_not_found', 'target_unreachable', 'timed_out', 'program_busy'])(
    'keeps the sign-in for another try when the opening is refused with %s',
    async (code) => {
      server.on(STATE_1, done());
      server.on('POST /api/program/open', refusal(code, code === 'path_not_found' ? 404 : 409));
      await renderEntry();
      await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
      await startedSignIn();
      await advance();
      await user.type(field(t.program.secret), SECRET);
      await user.click(openButton());
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
      expect(server.to('DELETE /api/program/onedrive/signin/s1')).toEqual([]);
      await user.type(field(t.program.secret), SECRET);
      await user.click(openButton());
      await waitFor(() => expect(server.to('POST /api/program/open')).toHaveLength(2));
    },
  );

  it('names the Microsoft account when the folder is not in this OneDrive, and keeps the sign-in', async () => {
    server.on(STATE_1, done());
    server.on('POST /api/program/open', refusal('path_not_found', 404));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(await screen.findByText(
      'Diesen Ordner gibt es in diesem OneDrive nicht. Prüf den Ordner und ob du dich mit dem Microsoft-Konto angemeldet hast, in dessen OneDrive deine Backups liegen.',
    )).toBeInTheDocument();
    expect(screen.queryByText(t.program.errors.path_not_found)).not.toBeInTheDocument();
    // He may only have mistyped the folder: the sign-in stays; another account is one „Bei Microsoft anmelden" away.
    expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
    expect(signInButton()).toBeInTheDocument();
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toEqual([]);
    await user.clear(field(t.program.oneDrivePath));
    await user.type(field(t.program.oneDrivePath), 'Backups');
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    await waitFor(() => expect(server.to('POST /api/program/open')).toHaveLength(2));
    expect(server.to('POST /api/program/open')[1]!.body).toMatchObject({ kind: 'onedrive', signInId: 's1', path: 'Backups' });
  });

  it('sends the name and the id of the file with the opening', async () => {
    server.on(STATE_1, done());
    server.on('POST /api/program/open', never());
    const { container } = await renderEntry();
    await up(container, fileOf([{ ...ONEDRIVE, path: 'Meine Bilder 2024' }]));
    await waitFor(() => expect(field(t.program.oneDrivePath).value).toBe('Meine Bilder 2024'));
    await startedSignIn();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to('POST /api/program/open').map((one) => one.body)).toEqual([
      { kind: 'onedrive', name: 'OneDrive', signInId: 's1', path: 'Meine Bilder 2024', secret: SECRET, repoId: OD_ID },
    ]);
  });

  it('says that another target lies there, as before, for an opening of OneDrive with the file', async () => {
    server.on(STATE_1, done());
    server.on('POST /api/program/open', refusal('program_other_target'));
    const { container } = await renderEntry();
    await up(container, fileOf([ONEDRIVE]));
    await waitFor(() => expect(screen.getByRole('radio', { name: t.program.kindOneDrive })).toBeChecked());
    await startedSignIn();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.program_other_target));
    expect(screen.queryByText(t.program.otherTargetFromFile)).not.toBeInTheDocument();
    expect(server.to('POST /api/program/open').map((one) => (one.body as { repoId: string | null }).repoId)).toEqual([OD_ID]);
  });

  it.each([
    ['signin_port_busy', t.program.errors.signin_port_busy],
    ['signin_timed_out', t.program.errors.signin_timed_out],
    ['signin_not_found', t.program.errors.signin_not_found],
    [null, t.program.errors.signin_failed],
  ])('shows why a sign-in failed (%s) and lets him sign in again', async (code, sentence) => {
    server.on(STATE_1, inTurn(waiting(), failedWith(code)));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    await advance();
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText(t.program.signInWaiting)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: t.oneDrive.openPage })).not.toBeInTheDocument();
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(2);
    // Again: a new sign-in, and the sentence goes.
    server.on(STATE_2, waiting());
    const link = await startedSignIn(LOGIN_URL_2, 's2');
    expect(link).toHaveAttribute('href', LOGIN_URL_2);
    expect(screen.queryByText(sentence)).not.toBeInTheDocument();
    expect(screen.getByText(t.program.signInWaiting)).toBeInTheDocument();
  });

  it('gives up the old sign-in when a new one starts, and polls only the new one', async () => {
    server.on(STATE_1, done());
    server.on(STATE_2, waiting());
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
    // A failing drop blocks nothing and shows nothing.
    server.on('DELETE /api/program/onedrive/signin/s1', () => { throw new TypeError('Failed to fetch'); });
    await startedSignIn(LOGIN_URL_2, 's2');
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1);
    expect(screen.queryByText(t.program.signedIn)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.errors.network)).not.toBeInTheDocument();
    await advance(SIGN_IN_POLL_MS * 2);
    expect([polls(STATE_1), polls(STATE_2)]).toEqual([1, 2]);
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1);
  });

  it('says why a sign-in could not even be started', async () => {
    server.on('POST /api/program/onedrive/signin', refusal('signin_port_busy'));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await user.click(signInButton());
    expect(await screen.findByText(t.program.errors.signin_port_busy)).toBeInTheDocument();
    expect(signInButton()).toBeEnabled();
    expect(screen.queryByText(t.program.signInWaiting)).not.toBeInTheDocument();
  });

  it('does not open before the sign-in is done', async () => {
    server.on(STATE_1, waiting());
    server.on('POST /api/program/open', never());
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await user.type(field(t.program.secret), SECRET);
    // No sign-in at all.
    await user.click(openButton());
    expect(screen.getByText(t.program.signInFirst)).toBeInTheDocument();
    // One that waits.
    await startedSignIn();
    await user.click(openButton());
    expect(screen.getByText(t.program.signInFirst)).toBeInTheDocument();
    expect(server.to('POST /api/program/open')).toEqual([]);
    // Nothing is lost: the password stays.
    expect(field(t.program.secret).value).toBe(SECRET);
  });

  it('takes the line "sign in first" away once the sign-in is done', async () => {
    server.on(STATE_1, inTurn(waiting(), done()));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await user.type(field(t.program.secret), SECRET);
    await startedSignIn();
    await user.click(openButton());
    expect(screen.getByText(t.program.signInFirst)).toBeInTheDocument();
    await advance();
    await advance();
    expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
    expect(screen.queryByText(t.program.signInFirst)).not.toBeInTheDocument();
  });

  it('leaves no sentence of an earlier state on the page when the sign-in or the choice changes', async () => {
    server.on(STATE_1, done());
    server.on(STATE_2, waiting());
    server.on('POST /api/program/open', refusal('target_unreachable'));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    // The line of a refused opening goes when a new sign-in starts.
    await startedSignIn();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(await screen.findByText(t.program.errors.target_unreachable)).toBeInTheDocument();
    await startedSignIn(LOGIN_URL_2, 's2');
    expect(screen.queryByText(t.program.errors.target_unreachable)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.signedIn)).not.toBeInTheDocument();
    // "Sign in first" goes when the choice changes.
    await user.click(openButton());
    expect(screen.getByText(t.program.signInFirst)).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.queryByText(t.program.signInFirst)).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect(screen.queryByText(t.program.signInFirst)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.signInWaiting)).not.toBeInTheDocument();
  });

  it('names an empty folder before anything else', async () => {
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await user.clear(field(t.program.oneDrivePath));
    await user.click(openButton());
    expect(screen.getByText(t.program.fieldWrong(t.program.oneDrivePath))).toBeInTheDocument();
    expect(field(t.program.oneDrivePath)).toHaveFocus();
    expect(server.to('POST /api/program/open')).toEqual([]);
  });

  it('drops the sign-in and stops asking when the choice changes', async () => {
    server.on(STATE_1, waiting());
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    const base = vi.getTimerCount();
    await startedSignIn();
    await advance();
    expect(polls(STATE_1)).toBe(1);
    expect(vi.getTimerCount()).toBe(base + 1);
    await user.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await waitFor(() => expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1));
    expect(vi.getTimerCount()).toBe(base);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(1);
    // Back at OneDrive: as before the first sign-in.
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect(screen.queryByText(t.program.signInWaiting)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: t.oneDrive.openPage })).not.toBeInTheDocument();
  });

  it('drops a sign-in whose answer comes after the choice changed', async () => {
    let answer: (response: Response) => void = () => undefined;
    server.on('POST /api/program/onedrive/signin', new Promise<Response>((resolve) => { answer = resolve; }));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await user.click(signInButton());
    expect(screen.getByRole('button', { name: t.oneDrive.starting })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await act(async () => { answer(json({ signInId: 's1', loginUrl: LOGIN_URL }, 201)); });
    await waitFor(() => expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1));
    expect(server.to(STATE_1)).toEqual([]);
  });

  it('never polls two sign-ins: a second one ends the first', async () => {
    server.on(STATE_1, waiting());
    server.on(STATE_2, waiting());
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    const base = vi.getTimerCount();
    await startedSignIn();
    await advance();
    expect([polls(STATE_1), polls(STATE_2)]).toEqual([1, 0]);
    const link = await startedSignIn(LOGIN_URL_2, 's2');
    expect(link).toHaveAttribute('href', LOGIN_URL_2);
    expect(vi.getTimerCount()).toBe(base + 1);
    await advance(SIGN_IN_POLL_MS * 3);
    expect([polls(STATE_1), polls(STATE_2)]).toEqual([1, 3]);
  });

  it('changes nothing after the page is gone while it polls, and gives the sign-in up', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let answer: (response: Response) => void = () => undefined;
    server.on(STATE_1, () => new Promise<Response>((resolve) => { answer = resolve; }));
    const view = await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    // A poll is on its way when the form goes.
    await advance();
    expect(polls(STATE_1)).toBe(1);
    view.unmount();
    await waitFor(() => expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1));
    // A slow "waiting" for the old id must not start a second loop for it.
    await act(async () => { answer(waiting()); });
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(1);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('clears the timer when the page goes between two polls', async () => {
    server.on(STATE_1, waiting());
    const view = await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    const base = vi.getTimerCount();
    await startedSignIn();
    await advance();
    expect(vi.getTimerCount()).toBe(base + 1);
    view.unmount();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(base);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(1);
  });

  it('says so, in the words of the other requests, when the program does not answer a poll', async () => {
    server.on(STATE_1, () => { throw new TypeError('Failed to fetch'); });
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    expect(screen.getByText(t.program.errors.network)).toBeInTheDocument();
    expect(screen.queryByText(t.program.signInWaiting)).not.toBeInTheDocument();
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(1);
    expect(signInButton()).toBeEnabled();
  });

  it.each([
    'https://login.microsoftonline.com.example.org/x',
    'http://login.microsoftonline.com/x',
    'https://login.microsoftonline.com@example.org/x',
    'javascript:alert(1)',
    '',
  ])('makes no link of an address that is not Microsoft\u2019s (%s)', async (loginUrl) => {
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    server.on('POST /api/program/onedrive/signin', json({ signInId: 's1', loginUrl }, 201));
    await user.click(signInButton());
    expect(await screen.findByText(t.program.errors.signin_failed)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('javascript:');
    expect(document.body.innerHTML).not.toContain('example.org');
    await waitFor(() => expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1));
    expect(signInButton()).toBeEnabled();
  });

  it('lets him sign in again when the opening finds the sign-in gone', async () => {
    server.on(STATE_1, done());
    server.on(STATE_2, done());
    server.on('POST /api/program/open', refusal('signin_not_found', 404));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    // The sentence of the code, and the page as before the sign-in.
    expect(await screen.findByText(t.program.errors.signin_not_found)).toBeInTheDocument();
    expect(screen.queryByText(t.program.signedIn)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: t.oneDrive.openPage })).not.toBeInTheDocument();
    expect(signInButton()).toBeEnabled();
    expect(field(t.program.secret).value).toBe('');
    // The opening's answer decides, not another poll: the dead id is given up once and not asked for again.
    expect(server.to('DELETE /api/program/onedrive/signin/s1')).toHaveLength(1);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(STATE_1)).toBe(1);
    // Not signed in any more: no second request with the dead id.
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(screen.getByText(t.program.signInFirst)).toBeInTheDocument();
    expect(server.to('POST /api/program/open')).toHaveLength(1);
    // A new sign-in opens with its own id.
    await startedSignIn(LOGIN_URL_2, 's2');
    await advance();
    server.on('POST /api/program/open', never());
    await user.click(openButton());
    expect(server.to('POST /api/program/open').map((one) => (one.body as { signInId: string }).signInId)).toEqual(['s1', 's2']);
  });

  it('keeps the sign-in when the opening fails for another reason', async () => {
    server.on(STATE_1, done());
    server.on('POST /api/program/open', refusal('target_unreachable'));
    await renderEntry();
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await startedSignIn();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(await screen.findByText(t.program.errors.target_unreachable)).toBeInTheDocument();
    expect(screen.getByText(t.program.signedIn)).toBeInTheDocument();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    await waitFor(() => expect(server.to('POST /api/program/open')).toHaveLength(2));
    expect(server.to('POST /api/program/open').map((one) => (one.body as { signInId: string }).signInId)).toEqual(['s1', 's1']);
  });
});

const GD_ID = '7e6d5c4b3a2918f7e6d5c4b3a2918f7e6d5c4b3a2918f7e6d5c4b3a2918f7e6d';
// Made-up values, shaped like Google's but shorter on purpose; the secret is one like a password.
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0005';
const GDRIVE = { name: 'Google Drive', kind: 'gdrive', repoId: GD_ID, path: 'Meine Bilder 2024', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
const DEVICE_URL = 'https://www.google.com/device';
const EXPIRES = '2026-12-03T14:30:00.000Z';
const USER_CODES: Record<string, string> = { g1: 'WDJB-MJHT', g2: 'QXRT-PLMN', g3: 'HBNF-KDWS' };
const startOf = (id: string) => ({ signInId: id, userCode: USER_CODES[id], verificationUrl: DEVICE_URL, expiresAt: EXPIRES });
const G_START = 'POST /api/program/gdrive/signin';
const G_STATE_1 = 'GET /api/program/gdrive/signin/g1';
const G_STATE_2 = 'GET /api/program/gdrive/signin/g2';
const G_DROP_1 = 'DELETE /api/program/gdrive/signin/g1';
const G_DROP_2 = 'DELETE /api/program/gdrive/signin/g2';
const OPEN = 'POST /api/program/open';

describe('Entry: Google Drive', () => {
  // Only setTimeout and clearTimeout are faked: React's own scheduling and the promises keep running.
  const user = userEvent.setup({ delay: null });
  const advance = (ms = SIGN_IN_POLL_MS) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const up = (container: HTMLElement, text: string) => user.upload(fileInput(container), new File([text], 'backup-notfall.json', { type: 'application/json' }));
  /** Answers one request after the other with the given ones; the last repeats. */
  const inTurn = (...answers: Response[]) => {
    let at = 0;
    return () => answers[Math.min(at++, answers.length - 1)]!;
  };
  /** An answer that comes when the test says so. */
  const later = () => {
    let answer: (response: Response) => void = () => undefined;
    const promise = new Promise<Response>((resolve) => { answer = resolve; });
    return { promise, answer: (response: Response) => act(async () => { answer(response); }) };
  };
  const waiting = () => json({ phase: 'waiting', code: null });
  const done = () => json({ phase: 'signed_in', code: null });
  const failedWith = (code: string | null) => json({ phase: 'failed', code });
  const signInButton = () => screen.getByRole('button', { name: t.googleDrive.signIn });
  const openButton = () => screen.getByRole('button', { name: t.program.open });
  const signInPart = () => within(screen.getByRole('group', { name: t.googleDrive.signInHeading }));
  const polls = (route: string) => server.to(route).length;
  const waitingLine = t.googleDrive.waiting(formatTimeOfDay(EXPIRES));
  /** What only the waiting state shows: the code, the link, the steps, the line „Wartet …" and „Abbrechen". */
  const waitingShown = (id = 'g1') => [
    screen.queryByText(USER_CODES[id]!), screen.queryByRole('link', { name: DEVICE_URL }), screen.queryByText(t.googleDrive.step1),
    screen.queryByText(t.googleDrive.step2), screen.queryByText(t.program.gdriveStep3), screen.queryByText(waitingLine),
    screen.queryByRole('button', { name: t.googleDrive.cancel }),
  ].filter((one) => one !== null).length;
  const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

  async function chooseGoogle(withClient = true): Promise<void> {
    await user.click(screen.getByRole('radio', { name: t.program.kindGoogleDrive }));
    if (!withClient) return;
    await user.type(field(t.program.gdriveClientId), CLIENT_ID);
    await user.type(field(t.program.gdriveClientSecret), CLIENT_SECRET);
  }

  async function startedGoogle(id = 'g1'): Promise<HTMLElement> {
    server.on(G_START, json(startOf(id), 201));
    await user.click(signInButton());
    return screen.findByText(USER_CODES[id]!);
  }

  async function signedIn(): Promise<void> {
    server.on(G_STATE_1, done());
    await startedGoogle();
    await advance();
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Testing Library waits with setTimeout and moves "Jest" fake timers on by itself; for these it must be told about Vitest's.
    (globalThis as { jest?: unknown }).jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
    for (const id of ['g1', 'g2', 'g3']) server.on(`DELETE /api/program/gdrive/signin/${id}`, new Response(null, { status: 204 }));
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) consoleSpies.push(vi.spyOn(console, method));
  });

  afterEach(async () => {
    // Nothing of ours keeps waiting: once the page is gone, no request goes out any more, however long the clock runs.
    // What is checked is collected first and the timers, the shim and the spies are restored before any assertion: a
    // failing one leaves nothing of this block behind for the next test.
    let before = 0;
    let after = 0;
    let logged = '';
    try {
      cleanup();
      before = server.sent.length;
      await vi.advanceTimersByTimeAsync(SIGN_IN_POLL_MS * 5);
      after = server.sent.length;
    } finally {
      vi.useRealTimers();
      delete (globalThis as { jest?: unknown }).jest;
      logged = JSON.stringify(consoleSpies.map((spy) => spy.mock.calls.map((call: unknown[]) => call.map(String))));
      for (const spy of consoleSpies.splice(0)) spy.mockRestore();
    }
    expect(after).toBe(before);
    // The client secret is in no storage of the browser, in no line of the console, in no address and in no title.
    for (const storage of [localStorage, sessionStorage]) expect(JSON.stringify({ ...storage })).not.toContain(CLIENT_SECRET);
    expect(logged).not.toContain(CLIENT_SECRET);
    for (const one of server.sent) expect(`${one.path}?${one.query.toString()}`).not.toContain(CLIENT_SECRET);
    expect(document.title).not.toContain(CLIENT_SECRET);
  });

  it('prefills folder, client id and secret of Google Drive from the emergency file', async () => {
    const { container } = await renderEntry();
    // Without a file: the folder the app proposes, the client typed by hand.
    await chooseGoogle(false);
    expect(field(t.program.gdrivePath).value).toBe('Unraid-Backup');
    expect(field(t.program.gdriveClientId).value).toBe('');
    expect(field(t.program.gdriveClientSecret).value).toBe('');
    expect(screen.getByText(t.program.gdriveFromFile)).toBeInTheDocument();
    // The client secret is a secret like a password: its field is one, without autocomplete.
    expect(field(t.program.gdriveClientId)).toHaveAttribute('type', 'text');
    expect(field(t.program.gdriveClientSecret)).toHaveAttribute('type', 'password');
    expect(field(t.program.gdriveClientSecret)).toHaveAttribute('autocomplete', 'off');
    expect(field(t.program.secret)).toHaveAttribute('type', 'password');
    expect(screen.queryByLabelText(t.program.password)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.program.host)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(t.program.oneDrivePath)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.signInSteps)).not.toBeInTheDocument();

    await up(container, fileOf([GDRIVE]));
    await waitFor(() => expect(field(t.program.gdrivePath).value).toBe('Meine Bilder 2024'));
    expect(screen.getByRole('radio', { name: t.program.kindGoogleDrive })).toBeChecked();
    expect(field(t.program.gdriveClientId).value).toBe(CLIENT_ID);
    expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET);
    expect(field(t.program.secret).value).toBe('');
    // The secret stands nowhere on the page as text, and reading the file sent nothing.
    expect(document.body.textContent).not.toContain(CLIENT_SECRET);
    expect(server.sent.filter((one) => one.method !== 'GET')).toEqual([]);

    // Also from a file whose first target is another one: the Google Drive one, once that choice is made.
    cleanup();
    const second = await renderEntry();
    await up(second.container, fileOf([LOCAL, { ...GDRIVE, path: 'Unraid-Backup-2' }]));
    await waitFor(() => expect(screen.getByRole('radio', { name: t.program.kindFolder })).toBeChecked());
    await user.click(screen.getByRole('radio', { name: t.program.kindGoogleDrive }));
    expect(field(t.program.gdrivePath).value).toBe('Unraid-Backup-2');
    expect(field(t.program.gdriveClientId).value).toBe(CLIENT_ID);
    expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET);
  });

  it('polls the Google sign-in until it is done and only then opens', async () => {
    server.on(G_STATE_1, inTurn(waiting(), waiting(), done()));
    server.on(OPEN, never());
    const { container } = await renderEntry();
    await up(container, fileOf([GDRIVE]));
    await waitFor(() => expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET));
    expect(waitingShown()).toBe(0);

    // idle → starting: the button says so and cannot be pressed twice.
    const start = later();
    server.on(G_START, start.promise);
    await user.click(signInButton());
    expect(screen.getByRole('button', { name: t.googleDrive.starting })).toBeDisabled();
    // The client travels in this one request, and only in it.
    expect(server.to(G_START).map((one) => one.body)).toEqual([{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }]);

    // starting → waiting: the code, Google's page in a new tab, the steps (the program's third), until when, „Abbrechen".
    await start.answer(json(startOf('g1'), 201));
    expect(await screen.findByText('WDJB-MJHT')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: DEVICE_URL });
    expect(link).toHaveAttribute('href', DEVICE_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText(t.googleDrive.step1)).toBeInTheDocument();
    expect(screen.getByText(t.googleDrive.step2)).toBeInTheDocument();
    expect(screen.getByText(t.program.gdriveStep3)).toBeInTheDocument();
    // The three steps are a list that counts (as in the settings); the sentences carry no number of their own.
    const steps = screen.getByText(t.googleDrive.step1).closest('ol')!;
    expect(steps).toHaveClass('rf-steps');
    expect(within(steps).getAllByRole('listitem').map((item) => item.querySelector('.auth-hint')?.textContent)).toEqual([
      t.googleDrive.step1, t.googleDrive.step2, t.program.gdriveStep3,
    ]);
    expect(screen.getByText(waitingLine)).toBeInTheDocument();
    expect(signInPart().getByRole('button', { name: t.googleDrive.cancel })).toBeEnabled();
    expect(screen.queryByRole('button', { name: t.googleDrive.signIn })).not.toBeInTheDocument();
    expect(polls(G_STATE_1)).toBe(0);

    await advance();
    expect(polls(G_STATE_1)).toBe(1);
    expect(screen.getByText(waitingLine)).toBeInTheDocument();
    await advance();
    expect(polls(G_STATE_1)).toBe(2);
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
    // waiting → signed in: the code, the link, the steps and the line „Wartet …" go.
    await advance();
    expect(polls(G_STATE_1)).toBe(3);
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
    expect(waitingShown()).toBe(0);
    expect(signInButton()).toBeEnabled();
    // Once done, nothing asks again.
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(3);

    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to(OPEN).map((one) => one.body)).toEqual([
      { kind: 'gdrive', name: 'Google Drive', signInId: 'g1', path: 'Meine Bilder 2024', secret: SECRET, repoId: GD_ID },
    ]);
    expect(field(t.program.secret).value).toBe('');
    // The opening runs (the program reads the file of the sign-in): it is not given up meanwhile.
    expect(server.to(G_DROP_1)).toEqual([]);
    // The client secret went out in the start of the sign-in only.
    expect(server.sent.filter((one) => JSON.stringify(one.body ?? null).includes(CLIENT_SECRET)).map((one) => `${one.method} ${one.path}`)).toEqual([G_START]);
    expect(document.body.textContent).not.toContain(CLIENT_SECRET);
  });

  it.each([
    ['gdrive_signin_denied', t.program.errors.gdrive_signin_denied],
    ['gdrive_signin_timed_out', t.program.errors.gdrive_signin_timed_out],
    ['gdrive_client_refused', t.program.errors.gdrive_client_refused],
    ['gdrive_signin_failed', t.program.errors.gdrive_signin_failed],
    // How the program answers the state of a sign-in that is gone (200, failed), beside the 404 of the start.
    ['gdrive_signin_not_found', t.program.errors.gdrive_signin_not_found],
    [null, t.program.errors.gdrive_signin_failed],
  ])('removes the code when the Google sign-in fails and shows why (%s)', async (code, sentence) => {
    server.on(G_STATE_1, inTurn(waiting(), failedWith(code)));
    await renderEntry();
    await chooseGoogle();
    await startedGoogle();
    await advance();
    expect(waitingShown()).toBe(7);
    await advance();
    expect(signInPart().getByRole('alert')).toHaveTextContent(sentence);
    expect(waitingShown()).toBe(0);
    expect(signInButton()).toBeEnabled();
    // The failed sign-in is given up, and nothing asks again.
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(1));
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(2);
    // Again: a new sign-in, and the sentence goes.
    server.on(G_STATE_2, waiting());
    await startedGoogle('g2');
    expect(screen.queryByText(sentence)).not.toBeInTheDocument();
    expect(screen.getByText(waitingLine)).toBeInTheDocument();
  });

  it.each([
    ['gdrive_client_not_found', 409, t.program.errors.gdrive_client_not_found],
    ['gdrive_client_wrong_type', 409, t.program.errors.gdrive_client_wrong_type],
    ['gdrive_unreachable', 409, t.program.errors.gdrive_unreachable],
    // It was Google that did not answer in time, not the target or the folder.
    ['timed_out', 504, t.program.errors.gdrive_unreachable],
    ['gdrive_signin_failed', 500, t.program.errors.gdrive_signin_failed],
    // A start that a newer one, a drop or the end of the program overtook: no code that belongs to no sign-in.
    ['gdrive_signin_not_found', 404, t.program.errors.gdrive_signin_not_found],
  ])('says why a Google sign-in could not even be started (%s)', async (code, status, sentence) => {
    server.on(G_START, refusal(code, status));
    await renderEntry();
    await chooseGoogle();
    await user.click(signInButton());
    expect(await signInPart().findByRole('alert')).toHaveTextContent(sentence);
    expect(signInButton()).toBeEnabled();
    expect(waitingShown()).toBe(0);
    expect(server.sent.filter((one) => one.path.startsWith('/api/program/gdrive/signin/'))).toEqual([]);
    // The fields stay as they were: nothing typed is lost.
    expect(field(t.program.gdriveClientId).value).toBe(CLIENT_ID);
    expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET);
    // The next start takes the sentence away.
    const start = later();
    server.on(G_START, start.promise);
    await user.click(signInButton());
    expect(signInPart().queryByRole('alert')).not.toBeInTheDocument();
    await start.answer(json(startOf('g1'), 201));
    server.on(G_STATE_1, waiting());
    expect(await screen.findByText('WDJB-MJHT')).toBeInTheDocument();
  });

  it('goes back to the button when the program no longer knows the Google sign-in', async () => {
    server.on(G_STATE_1, inTurn(waiting(), refusal('gdrive_signin_not_found', 404)));
    await renderEntry();
    await chooseGoogle();
    await startedGoogle();
    await advance();
    await advance();
    expect(signInPart().getByRole('alert')).toHaveTextContent(t.program.errors.gdrive_signin_not_found);
    expect(waitingShown()).toBe(0);
    expect(signInButton()).toBeEnabled();
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(2);
  });

  it('says so, in the words of the other requests, when the program does not answer a poll of Google', async () => {
    server.on(G_STATE_1, () => { throw new TypeError('Failed to fetch'); });
    await renderEntry();
    await chooseGoogle();
    await startedGoogle();
    await advance();
    expect(signInPart().getByRole('alert')).toHaveTextContent(t.program.errors.network);
    expect(waitingShown()).toBe(0);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(1);
    expect(signInButton()).toBeEnabled();
  });

  it('cancels a waiting Google sign-in: no sentence, the sign-in dropped, a late answer changes nothing', async () => {
    const poll = later();
    server.on(G_STATE_1, () => poll.promise);
    await renderEntry();
    await chooseGoogle();
    const base = vi.getTimerCount();
    await startedGoogle();
    // A poll is on its way when „Abbrechen" is chosen.
    await advance();
    expect(polls(G_STATE_1)).toBe(1);
    await user.click(signInPart().getByRole('button', { name: t.googleDrive.cancel }));
    expect(waitingShown()).toBe(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(signInButton()).toBeEnabled();
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(1));
    expect(vi.getTimerCount()).toBe(base);
    // The slow answer says „signed in": too late, it changes nothing.
    await poll.answer(done());
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(1);
    expect(server.to(G_DROP_1)).toHaveLength(1);
  });

  it('drops the old Google sign-in when a new one starts, and polls only the new one', async () => {
    server.on(G_STATE_2, waiting());
    await renderEntry();
    await chooseGoogle();
    await signedIn();
    // A failing drop blocks nothing and shows nothing.
    server.on(G_DROP_1, () => { throw new TypeError('Failed to fetch'); });
    await startedGoogle('g2');
    expect(server.to(G_DROP_1)).toHaveLength(1);
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.errors.network)).not.toBeInTheDocument();
    expect(screen.getByText('QXRT-PLMN')).toBeInTheDocument();
    await advance(SIGN_IN_POLL_MS * 2);
    expect([polls(G_STATE_1), polls(G_STATE_2)]).toEqual([1, 2]);
  });

  it('drops a start whose answer comes after the kind, the client or the page changed', async () => {
    // The kind changes while the start is on its way.
    let start = later();
    server.on(G_START, start.promise);
    const view = await renderEntry();
    await chooseGoogle();
    await user.click(signInButton());
    await user.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await start.answer(json(startOf('g1'), 201));
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(1));
    await user.click(screen.getByRole('radio', { name: t.program.kindGoogleDrive }));
    expect(waitingShown()).toBe(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(server.to(G_STATE_1)).toEqual([]);

    // The client changes while the start is on its way: the button is back at once, the late answer is dropped.
    start = later();
    server.on(G_START, start.promise);
    await user.click(signInButton());
    await user.type(field(t.program.gdriveClientSecret), 'X');
    expect(signInButton()).toBeEnabled();
    await start.answer(json(startOf('g2'), 201));
    await waitFor(() => expect(server.to(G_DROP_2)).toHaveLength(1));
    expect(waitingShown('g2')).toBe(0);
    // A refusal that comes late says nothing either.
    start = later();
    server.on(G_START, start.promise);
    await user.click(signInButton());
    await user.type(field(t.program.gdriveClientSecret), 'Y');
    await start.answer(refusal('gdrive_unreachable'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // The page goes while the start is on its way.
    start = later();
    server.on(G_START, start.promise);
    await user.click(signInButton());
    view.unmount();
    await start.answer(json(startOf('g3'), 201));
    await waitFor(() => expect(server.to('DELETE /api/program/gdrive/signin/g3')).toHaveLength(1));
    expect(server.to('GET /api/program/gdrive/signin/g3')).toEqual([]);
  });

  it('gives the Google sign-in up when the page goes, waiting or done', async () => {
    server.on(G_STATE_1, waiting());
    const first = await renderEntry();
    await chooseGoogle();
    const base = vi.getTimerCount();
    await startedGoogle();
    await advance();
    expect(vi.getTimerCount()).toBe(base + 1);
    first.unmount();
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(1));
    expect(vi.getTimerCount()).toBeLessThanOrEqual(base);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(1);

    const second = await renderEntry();
    await chooseGoogle();
    await signedIn();
    second.unmount();
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(2));
  });

  it('drops the Google sign-in when the choice or the client changes, not when the folder or the password does', async () => {
    server.on(G_STATE_2, waiting());
    server.on(OPEN, never());
    await renderEntry();
    await chooseGoogle();
    await signedIn();
    await user.clear(field(t.program.gdrivePath));
    await user.type(field(t.program.gdrivePath), 'Backups');
    await user.type(field(t.program.secret), 'etwas');
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
    expect(server.to(G_DROP_1)).toEqual([]);
    // The sign-in was made with the old client: it falls, and „Öffnen" asks for a new one.
    await user.type(field(t.program.gdriveClientId), 'x');
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(1));
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
    await user.click(openButton());
    expect(screen.getByText(t.program.gdriveSignInFirst)).toBeInTheDocument();
    expect(server.to(OPEN)).toEqual([]);
    expect(field(t.program.secret).value).toBe('etwas');

    // A waiting one falls the same way, and nothing asks for it any more.
    await user.clear(field(t.program.gdriveClientId));
    await user.type(field(t.program.gdriveClientId), CLIENT_ID);
    await startedGoogle('g2');
    await user.type(field(t.program.gdriveClientSecret), 'z');
    await waitFor(() => expect(server.to(G_DROP_2)).toHaveLength(1));
    expect(waitingShown('g2')).toBe(0);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_2)).toBe(0);

    // Another choice drops it too; back at Google Drive, as before the first sign-in.
    await user.clear(field(t.program.gdriveClientSecret));
    await user.type(field(t.program.gdriveClientSecret), CLIENT_SECRET);
    server.on(G_STATE_1, waiting());
    await startedGoogle('g1');
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(2));
    await user.click(screen.getByRole('radio', { name: t.program.kindGoogleDrive }));
    expect(waitingShown()).toBe(0);
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
  });

  it('takes a sentence about the client away when the client changes, not when the folder does', async () => {
    await renderEntry();
    await chooseGoogle();
    for (const [code, which] of [
      ['gdrive_client_not_found', t.program.gdriveClientId], ['gdrive_client_wrong_type', t.program.gdriveClientSecret],
      ['gdrive_client_refused', t.program.gdriveClientId],
    ] as const) {
      server.on(G_START, refusal(code));
      await user.click(signInButton());
      expect(await signInPart().findByRole('alert')).toHaveTextContent(t.program.errors[code]);
      // The folder is not what the sentence is about: it stays.
      await user.type(field(t.program.gdrivePath), '2');
      expect(screen.getByText(t.program.errors[code])).toBeInTheDocument();
      // A new client id or secret: the sentence was said about the old one, it goes.
      await user.type(field(which), 'x');
      expect(screen.queryByText(t.program.errors[code])).not.toBeInTheDocument();
      expect(signInButton()).toBeEnabled();
    }
  });

  it('keeps the client typed and its sign-in when the file names none, and takes another one the file names', async () => {
    server.on(OPEN, never());
    const { container } = await renderEntry();
    await chooseGoogle();
    await signedIn();
    // A Google Drive target without a client: what he typed stays, and so does the sign-in made with it.
    const { clientId: _id, clientSecret: _secret, ...bare } = GDRIVE;
    expect([_id, _secret]).toEqual([CLIENT_ID, CLIENT_SECRET]);
    await up(container, fileOf([bare]));
    await waitFor(() => expect(field(t.program.gdrivePath).value).toBe('Meine Bilder 2024'));
    expect(field(t.program.gdriveClientId).value).toBe(CLIENT_ID);
    expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET);
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
    expect(screen.getByText(t.program.gdriveFromFile)).toBeInTheDocument();
    expect(server.to(G_DROP_1)).toEqual([]);
    // Away to OneDrive and back: the typed client is still there (the sign-in fell with the choice).
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    await user.click(screen.getByRole('radio', { name: t.program.kindGoogleDrive }));
    expect(field(t.program.gdriveClientId).value).toBe(CLIENT_ID);
    expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET);
    expect(server.to(G_DROP_1)).toHaveLength(1);

    // A file that names another client: it replaces the typed one, and a sign-in made with the old one falls.
    server.on(G_STATE_2, done());
    await startedGoogle('g2');
    await advance();
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
    const OTHER_ID = '210987654321-zyxwvutsrqponmlkjihgfedcba.apps.googleusercontent.com';
    await up(container, fileOf([{ ...GDRIVE, clientId: OTHER_ID, clientSecret: 'GOCSPX-Andere-Werte-1234567' }]));
    await waitFor(() => expect(field(t.program.gdriveClientId).value).toBe(OTHER_ID));
    expect(field(t.program.gdriveClientSecret).value).toBe('GOCSPX-Andere-Werte-1234567');
    await waitFor(() => expect(server.to(G_DROP_2)).toHaveLength(1));
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
  });

  it('gives the Google sign-in up once an opening ends after the page went, and changes nothing on screen', async () => {
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't1', name: 'Lokale Platte', kind: 'local' } }));
    // „Abbrechen" while the opening runs; the opening ends afterwards, opened or refused.
    for (const [index, answer] of [
      json({ targetId: 't9', name: 'Google Drive', kind: 'gdrive', firstHostKeys: null }),
      refusal('target_unreachable'),
    ].entries()) {
      render(<ProgramApp />);
      await user.click(await screen.findByRole('button', { name: t.program.another }));
      await screen.findByRole('heading', { name: t.program.where });
      await chooseGoogle();
      await signedIn();
      const open = later();
      server.on(OPEN, open.promise);
      await user.type(field(t.program.secret), SECRET);
      await user.click(openButton());
      await user.click(screen.getByRole('button', { name: t.common.cancel }));
      expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();
      await open.answer(answer);
      await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(index + 1));
      await advance(SIGN_IN_POLL_MS * 3);
      expect(server.to(G_DROP_1)).toHaveLength(index + 1);
      // The target open before stays shown; nothing of the late answer.
      expect(screen.getByRole('button', { name: t.program.another })).toBeInTheDocument();
      expect(screen.queryByText(t.program.errors.target_unreachable)).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();
      cleanup();
    }

    // The page goes without „Abbrechen" (the whole page): the same once the opening is refused.
    server.on('GET /api/program/state', json(NOTHING_OPEN));
    const view = await renderEntry();
    await chooseGoogle();
    await signedIn();
    const open = later();
    server.on(OPEN, open.promise);
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    view.unmount();
    expect(server.to(G_DROP_1)).toHaveLength(2);
    await open.answer(refusal('target_unreachable'));
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(3));
    await advance(SIGN_IN_POLL_MS * 3);
    expect(server.to(G_DROP_1)).toHaveLength(3);
  });

  it('does not open before the Google sign-in is done, and takes that line away once it is', async () => {
    server.on(G_STATE_1, inTurn(waiting(), done()));
    server.on(OPEN, never());
    await renderEntry();
    await chooseGoogle();
    await user.type(field(t.program.secret), SECRET);
    // No sign-in at all.
    await user.click(openButton());
    expect(screen.getByText(t.program.gdriveSignInFirst)).toBeInTheDocument();
    // One that waits.
    await startedGoogle();
    await user.click(openButton());
    expect(screen.getByText(t.program.gdriveSignInFirst)).toBeInTheDocument();
    expect(server.to(OPEN)).toEqual([]);
    // Nothing is lost: the password stays.
    expect(field(t.program.secret).value).toBe(SECRET);
    await advance();
    expect(screen.getByText(t.program.gdriveSignInFirst)).toBeInTheDocument();
    await advance();
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
    expect(screen.queryByText(t.program.gdriveSignInFirst)).not.toBeInTheDocument();
    // An empty folder is named before anything else.
    await user.clear(field(t.program.gdrivePath));
    await user.click(openButton());
    expect(screen.getByText(t.program.fieldWrong(t.program.gdrivePath))).toBeInTheDocument();
    expect(field(t.program.gdrivePath)).toHaveFocus();
    expect(server.to(OPEN)).toEqual([]);
  });

  it('gives the Google sign-in up once the opening has succeeded, never before', async () => {
    const open = later();
    server.on(OPEN, open.promise);
    await renderEntry();
    await chooseGoogle();
    await signedIn();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to(G_DROP_1)).toEqual([]);
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't9', name: 'Google Drive', kind: 'gdrive' } }));
    await open.answer(json({ targetId: 't9', name: 'Google Drive', kind: 'gdrive', firstHostKeys: null }));
    await waitFor(() => expect(server.to(G_DROP_1)).toHaveLength(1));
    await advance(SIGN_IN_POLL_MS * 3);
    expect(server.to(G_DROP_1)).toHaveLength(1);
  });

  it.each([
    ['target_wrong_password', 409], ['path_not_found', 404], ['target_unreachable', 409], ['timed_out', 504], ['program_busy', 409],
    ['gdrive_folder_twice', 409], ['gdrive_client_refused', 409], ['program_other_target', 409], ['internal_error', 500],
  ])('keeps the Google sign-in for another try when the opening is refused with %s', async (code, status) => {
    server.on(OPEN, refusal(code, status));
    await renderEntry();
    await chooseGoogle();
    await signedIn();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
    expect(server.to(G_DROP_1)).toEqual([]);
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    await waitFor(() => expect(server.to(OPEN)).toHaveLength(2));
    expect(server.to(OPEN).map((one) => (one.body as { signInId: string }).signInId)).toEqual(['g1', 'g1']);
  });

  it('names the Google account and the client when the folder is not found, and keeps the sign-in', async () => {
    server.on(OPEN, refusal('path_not_found', 404));
    await renderEntry();
    await chooseGoogle();
    await signedIn();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(await screen.findByText(t.program.gdrivePathNotFound)).toBeInTheDocument();
    expect(screen.queryByText(t.program.errors.path_not_found)).not.toBeInTheDocument();
    expect(screen.queryByText(t.program.oneDrivePathNotFound)).not.toBeInTheDocument();
    expect(screen.getByText(t.program.gdriveSignedIn)).toBeInTheDocument();
  });

  it('says that another target lies there, as before, for an opening of Google Drive with the file', async () => {
    server.on(G_STATE_1, done());
    server.on(OPEN, refusal('program_other_target'));
    const { container } = await renderEntry();
    await up(container, fileOf([GDRIVE]));
    await waitFor(() => expect(field(t.program.gdriveClientSecret).value).toBe(CLIENT_SECRET));
    await startedGoogle();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.program_other_target));
    expect(screen.queryByText(t.program.otherTargetFromFile)).not.toBeInTheDocument();
    expect(server.to(OPEN).map((one) => (one.body as { repoId: string | null }).repoId)).toEqual([GD_ID]);
  });

  it('lets him sign in again when the opening finds the Google sign-in gone', async () => {
    server.on(OPEN, refusal('gdrive_signin_not_found', 404));
    await renderEntry();
    await chooseGoogle();
    await signedIn();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(await screen.findByText(t.program.errors.gdrive_signin_not_found)).toBeInTheDocument();
    expect(screen.queryByText(t.program.gdriveSignedIn)).not.toBeInTheDocument();
    expect(signInButton()).toBeEnabled();
    expect(field(t.program.secret).value).toBe('');
    expect(server.to(G_DROP_1)).toHaveLength(1);
    await advance(SIGN_IN_POLL_MS * 3);
    expect(polls(G_STATE_1)).toBe(1);
    // Not signed in any more: no second request with the dead id.
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(screen.getByText(t.program.gdriveSignInFirst)).toBeInTheDocument();
    expect(server.to(OPEN)).toHaveLength(1);
  });

  it('answers only codes with a sentence of Google Drive in the program', async () => {
    // Not „der App": t.program.fileBad („keine Notfalldatei der App", a refused field of the file) rightly names the
    // file the app wrote. A fall-through to a sentence of the app is caught by the check of the program's own below.
    const FORBIDDEN = ['die App', 'Die App', 'Container', 'Protokoll', 'Microsoft', 'OneDrive', 'Der Server', 'der Server', 'des Servers'];
    /**
     * Codes of the list whose sentence deliberately comes from elsewhere than t.program.errors (the app's own, which says
     * nothing of the app, F5): every other code shown through programErrorText must have the program's own sentence.
     */
    const FROM_ELSEWHERE = ['invalid_input', 'program_other_target', 'program_busy'];
    for (const code of FROM_ELSEWHERE) expect({ code, own: Object.hasOwn(t.program.errors, code) }).toEqual({ code, own: false });
    const shown = new Map<string, string>();
    /** `code` is the one shown through programErrorText; null where the page has a sentence of its own for the case. */
    const look = (where: string, text: string | null | undefined, expected: string, code: string | null) => {
      expect({ where, text }).toEqual({ where, text: expected });
      if (code !== null) {
        expect(expected).toBe(programErrorText(code as ClientErrorCode));
        if (!FROM_ELSEWHERE.includes(code)) expect({ where, code, own: Object.hasOwn(t.program.errors, code) }).toEqual({ where, code, own: true });
      }
      shown.set(where, text ?? '');
    };
    /** The sentence the page shows for a refusal, and the code it is shown through (null: a sentence of the page). */
    const sentenceOf = (code: string, status: number, more: Record<string, unknown> | undefined, opening: boolean): [string, string | null] => {
      const fieldName = more?.field;
      if (code === 'invalid_input' && fieldName === 'clientId') return [t.program.gdriveClientIdError, null];
      if (code === 'invalid_input' && fieldName === 'clientSecret') return [t.program.gdriveClientSecretError, null];
      if (code === 'invalid_input' && fieldName === 'path') return [t.program.fieldWrong(t.program.gdrivePath), null];
      if (code === 'invalid_input' && fieldName === 'secret') return [t.program.fieldWrong(t.program.secret), null];
      if (code === 'invalid_input' && fieldName === 'repoId') return [t.program.fileBad, null];
      if (opening && code === 'path_not_found') return [t.program.gdrivePathNotFound, null];
      if (opening && code === 'internal_error' && status !== 500) return [t.program.openFailed, null];
      // At the start of a sign-in it was Google that did not answer in time.
      if (!opening && code === 'timed_out') return [programErrorText('gdrive_unreachable'), 'gdrive_unreachable'];
      return [programErrorText(code as ClientErrorCode), code];
    };
    await renderEntry();
    await chooseGoogle();

    // The start of a sign-in.
    const starts: [string, number, Record<string, unknown>?][] = [
      ['gdrive_client_not_found', 409], ['gdrive_client_wrong_type', 409], ['gdrive_unreachable', 409], ['timed_out', 504],
      ['gdrive_signin_failed', 500], ['gdrive_signin_not_found', 404], ['invalid_input', 400],
      ['invalid_input', 400, { field: 'clientId' }], ['invalid_input', 400, { field: 'clientSecret' }],
    ];
    for (const [code, status, more] of starts) {
      server.on(G_START, refusal(code, status, more));
      const before = server.to(G_START).length;
      await user.click(signInButton());
      await waitFor(() => expect(server.to(G_START)).toHaveLength(before + 1));
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      look(`start ${code} ${JSON.stringify(more ?? {})}`, screen.getByRole('alert').textContent, ...sentenceOf(code, status, more, false));
    }

    // The state of a sign-in that waits; a sign-in that is gone answers „failed" with its code (200), or 404.
    const states: [string, Response][] = [
      ...['gdrive_signin_denied', 'gdrive_signin_timed_out', 'gdrive_client_refused', 'gdrive_signin_failed', 'gdrive_signin_not_found']
        .map((code): [string, Response] => [code, failedWith(code)]),
      ['gdrive_signin_not_found', refusal('gdrive_signin_not_found', 404)],
    ];
    for (const [index, [code, answer]] of states.entries()) {
      server.on(G_STATE_1, answer);
      await startedGoogle();
      await advance();
      expect(polls(G_STATE_1)).toBe(index + 1);
      look(`state ${code} ${answer.status}`, signInPart().getByRole('alert').textContent, programErrorText(code as ClientErrorCode), code);
    }

    // The opening.
    const opens: [string, number, Record<string, unknown>?][] = [
      ['invalid_input', 400], ['invalid_input', 400, { field: 'path' }], ['invalid_input', 400, { field: 'secret' }],
      ['invalid_input', 400, { field: 'signInId' }], ['invalid_input', 400, { field: 'repoId' }],
      ['path_not_found', 404], ['gdrive_folder_twice', 409], ['gdrive_client_refused', 409], ['target_unreachable', 409],
      ['timed_out', 504], ['target_wrong_password', 409], ['program_other_target', 409], ['program_busy', 409],
      ['internal_error', 409], ['internal_error', 500],
      // Last: it ends the sign-in.
      ['gdrive_signin_not_found', 404],
    ];
    server.on(G_STATE_1, done());
    await startedGoogle();
    await advance();
    for (const [code, status, more] of opens) {
      server.on(OPEN, refusal(code, status, more));
      const before = server.to(OPEN).length;
      await user.type(field(t.program.secret), SECRET);
      await user.click(openButton());
      await waitFor(() => expect(server.to(OPEN)).toHaveLength(before + 1));
      await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
      look(`open ${code} ${status} ${JSON.stringify(more ?? {})}`, screen.getAllByRole('alert').map((one) => one.textContent).join(' '), ...sentenceOf(code, status, more, true));
    }

    // Every code of the list, each in its place, and no sentence of the app, of a server or of Microsoft.
    expect(shown.size).toBe(starts.length + states.length + opens.length);
    for (const [where, text] of shown) {
      for (const word of FORBIDDEN) expect({ where, word, found: text.includes(word) }).toEqual({ where, word, found: false });
    }
  });

  it('does not take a Google Drive entry for another kind', async () => {
    expect(kindOfTarget('gdrive')).toBe('gdrive');
    expect(kindOfTarget('onedrive')).toBe('onedrive');
    expect(kindOfTarget('storagebox')).toBe('sftp');
    expect(kindOfTarget('sftp')).toBe('sftp');
    for (const kind of ['local', 'usb', 'nas'] as const) expect(kindOfTarget(kind)).toBe('folder');

    server.on(OPEN, never());
    const { container } = await renderEntry();
    await up(container, fileOf([GDRIVE, ONEDRIVE, LOCAL, BOX]));
    // The file's first target is the one of Google Drive.
    await waitFor(() => expect(screen.getByRole('radio', { name: t.program.kindGoogleDrive })).toBeChecked());
    expect(field(t.program.gdrivePath).value).toBe('Meine Bilder 2024');
    // OneDrive: the one of OneDrive, not the folder of Google Drive.
    await user.click(screen.getByRole('radio', { name: t.program.kindOneDrive }));
    expect((screen.getByRole('combobox', { name: t.program.fileTarget }) as HTMLSelectElement).value).toBe('1');
    expect(field(t.program.oneDrivePath).value).toBe('Unraid-Backup');
    expect(screen.queryByLabelText(t.program.gdriveClientId)).not.toBeInTheDocument();
    // The folder and SFTP: their own.
    await user.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    expect(screen.getByText(t.program.fileFolderHint('/mnt/user/backup'))).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: t.program.kindSftp }));
    expect(field(t.program.host).value).toBe('u123456.your-storagebox.de');
    // Google Drive again: its own, with its name and id in the opening.
    await user.click(screen.getByRole('radio', { name: t.program.kindGoogleDrive }));
    expect((screen.getByRole('combobox', { name: t.program.fileTarget }) as HTMLSelectElement).value).toBe('0');
    expect(field(t.program.gdriveClientId).value).toBe(CLIENT_ID);
    await signedIn();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to(OPEN).map((one) => one.body)).toEqual([
      { kind: 'gdrive', name: 'Google Drive', signInId: 'g1', path: 'Meine Bilder 2024', secret: SECRET, repoId: GD_ID },
    ]);
    cleanup();

    // A file without a Google Drive target: put aside for this opening, and nothing of it in the opening.
    server.sent.length = 0;
    server.on(G_STATE_1, done());
    const second = await renderEntry();
    await up(second.container, fileOf([ONEDRIVE]));
    await waitFor(() => expect(screen.getByRole('radio', { name: t.program.kindOneDrive })).toBeChecked());
    await chooseGoogle();
    expect(screen.getByText(t.program.fileUnused)).toBeInTheDocument();
    expect(field(t.program.gdrivePath).value).toBe('Unraid-Backup');
    await startedGoogle();
    await advance();
    await user.type(field(t.program.secret), SECRET);
    await user.click(openButton());
    expect(server.to(OPEN).map((one) => one.body)).toEqual([
      { kind: 'gdrive', name: null, signInId: 'g1', path: 'Unraid-Backup', secret: SECRET, repoId: null },
    ]);
  });

  it('shows the restore\'s third step and a refusal at the field', async () => {
    server.on(G_STATE_1, waiting());
    await renderEntry();
    await chooseGoogle();
    await startedGoogle();
    // The program's third step (F32): of the Google account in which the backups lie, not „sollen".
    expect(screen.getByText(t.program.gdriveStep3)).toBeInTheDocument();
    expect(screen.queryByText(t.googleDrive.step3)).not.toBeInTheDocument();
    await user.click(signInPart().getByRole('button', { name: t.googleDrive.cancel }));

    // A refused client id stands at its field (F7); typing there takes it away.
    server.on(G_START, refusal('invalid_input', 400, { field: 'clientId' }));
    await user.click(signInButton());
    expect(await screen.findByText(t.program.gdriveClientIdError)).toBeInTheDocument();
    expect(field(t.program.gdriveClientId)).toHaveAttribute('aria-invalid', 'true');
    expect(field(t.program.gdriveClientId)).toHaveAccessibleDescription(t.program.gdriveClientIdError);
    expect(field(t.program.gdriveClientId)).toHaveFocus();
    expect(field(t.program.gdriveClientSecret)).not.toHaveAttribute('aria-invalid');
    expect(waitingShown()).toBe(0);
    expect(signInButton()).toBeEnabled();
    await user.type(field(t.program.gdriveClientId), 'x');
    expect(screen.queryByText(t.program.gdriveClientIdError)).not.toBeInTheDocument();
    expect(field(t.program.gdriveClientId)).not.toHaveAttribute('aria-invalid');

    // The same for the client secret.
    server.on(G_START, refusal('invalid_input', 400, { field: 'clientSecret' }));
    await user.click(signInButton());
    expect(await screen.findByText(t.program.gdriveClientSecretError)).toBeInTheDocument();
    expect(field(t.program.gdriveClientSecret)).toHaveAttribute('aria-invalid', 'true');
    expect(field(t.program.gdriveClientSecret)).toHaveFocus();
    await user.type(field(t.program.gdriveClientSecret), 'x');
    expect(screen.queryByText(t.program.gdriveClientSecretError)).not.toBeInTheDocument();

    // An empty one is named before anything is sent.
    const sentBefore = server.to(G_START).length;
    await user.clear(field(t.program.gdriveClientId));
    await user.click(signInButton());
    expect(screen.getByText(t.program.gdriveClientIdError)).toBeInTheDocument();
    expect(field(t.program.gdriveClientId)).toHaveFocus();
    await user.type(field(t.program.gdriveClientId), CLIENT_ID);
    await user.clear(field(t.program.gdriveClientSecret));
    await user.click(signInButton());
    expect(screen.getByText(t.program.gdriveClientSecretError)).toBeInTheDocument();
    expect(field(t.program.gdriveClientSecret)).toHaveFocus();
    expect(server.to(G_START)).toHaveLength(sentBefore);
  });
});
