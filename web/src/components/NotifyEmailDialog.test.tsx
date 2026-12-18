import type { EmailChannelView } from '@api';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, saveEmailChannel, testEmailChannel } from '../api.ts';
import { t } from '../strings.ts';
import { NotifyEmailDialog, sameMailServer } from './NotifyEmailDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  saveEmailChannel: vi.fn(),
  testEmailChannel: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: {}, refresh: vi.fn() }) }));

const texts = t.settings.notify;
const stored: EmailChannelView = {
  enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: true, lastOkAt: null, failingSince: null,
  lastFailure: null, waiting: 0, pinnedCert: null, provider: 'other', host: 'mail.example.org', port: 587, security: 'starttls',
  user: 'ich@example.org', from: 'ich@example.org', to: 'du@example.org', passwordSet: true,
};

function open(view: EmailChannelView | null = null, demo = false) {
  const onSaved = vi.fn();
  const onReload = vi.fn();
  const onClose = vi.fn();
  render(<NotifyEmailDialog view={view} demo={demo} onSaved={onSaved} onReload={onReload} onClose={onClose} />);
  return { onSaved, onReload, onClose, dialog: screen.getByRole('dialog') };
}
const field = (name: string) => screen.getByRole(name === 'Anbieter' || name === 'Verschlüsselung' ? 'combobox' : 'textbox', { name });

beforeEach(() => {
  vi.resetAllMocks();
});

describe('NotifyEmailDialog', () => {
  it('is titled by what it does', () => {
    open();
    expect(screen.getByRole('dialog', { name: 'E-Mail einrichten' })).toBeInTheDocument();
  });

  it('is titled „E-Mail ändern" for a channel that is set up', () => {
    open(stored);
    expect(screen.getByRole('dialog', { name: 'E-Mail ändern' })).toBeInTheDocument();
    expect(field('Server')).toHaveValue('mail.example.org');
  });

  it('a provider fills server, port and security and shows its hint', async () => {
    open();
    await userEvent.selectOptions(field('Anbieter'), 'Gmail');
    expect(field('Server')).toHaveValue('smtp.gmail.com');
    expect(field('Port')).toHaveValue('465');
    expect(field('Verschlüsselung')).toHaveValue('tls');
    expect(screen.getByText(texts.providers.gmail.hint)).toBeInTheDocument();
    await userEvent.selectOptions(field('Anbieter'), 'GMX');
    expect(field('Server')).toHaveValue('mail.gmx.net');
    expect(field('Port')).toHaveValue('587');
    expect(field('Verschlüsselung')).toHaveValue('starttls');
    expect(screen.queryByText(texts.providers.gmail.hint)).toBeNull();
    // All stays changeable.
    await userEvent.clear(field('Port'));
    await userEvent.type(field('Port'), '25');
    expect(field('Port')).toHaveValue('25');
  });

  it('the sender follows the user until one is typed', async () => {
    open();
    await userEvent.type(field('Benutzer'), 'ich@example.org');
    expect(field('Absender')).toHaveValue('ich@example.org');
    await userEvent.clear(field('Absender'));
    await userEvent.type(field('Absender'), 'app@example.org');
    await userEvent.type(field('Benutzer'), 'x');
    expect(field('Absender')).toHaveValue('app@example.org');
  });

  it('a stored password leaves the field empty and says so', async () => {
    vi.mocked(saveEmailChannel).mockResolvedValue(stored);
    const { onSaved, onClose } = open(stored);
    expect(screen.getByLabelText('Passwort')).toHaveValue('');
    expect(screen.getByText(texts.emailDialog.passwordStored)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    // Empty keeps the stored one: no password in the body.
    const sent = vi.mocked(saveEmailChannel).mock.calls[0]![0];
    expect(sent).not.toHaveProperty('password');
    expect(sent).toMatchObject({ host: 'mail.example.org', port: 587, security: 'starttls', to: 'du@example.org' });
    expect(onSaved).toHaveBeenCalledWith(stored);
    expect(onClose).toHaveBeenCalled();
  });

  it('a new password is sent as typed, and none is said to be stored in a new dialog', async () => {
    vi.mocked(saveEmailChannel).mockResolvedValue(stored);
    open();
    expect(screen.queryByText(texts.emailDialog.passwordStored)).toBeNull();
    await userEvent.type(field('Server'), 'mail.example.org');
    await userEvent.type(screen.getByLabelText('Passwort'), ' test-passwort-123 ');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(vi.mocked(saveEmailChannel).mock.calls[0]![0]).toMatchObject({ password: ' test-passwort-123 ' });
  });

  it('a field error of the server stands under its field', async () => {
    const refused = Object.assign(new ApiFailure(400, 'notify_address_invalid'), { field: 'to' });
    vi.mocked(saveEmailChannel).mockRejectedValue(refused);
    const { onClose } = open({ ...stored, to: 'kein umlaut ä' });
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent(t.errors.codes.notify_address_invalid);
    expect(field('Empfänger')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Empfänger').getAttribute('aria-describedby')).toContain(error.id);
    expect(field('Empfänger')).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('an empty server and a wrong port are refused before anything is sent', async () => {
    open();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.notify_host_missing);
    await userEvent.type(field('Server'), 'mail.example.org');
    await userEvent.clear(field('Port'));
    await userEvent.type(field('Port'), '70000');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.notify_port_invalid);
    expect(saveEmailChannel).not.toHaveBeenCalled();
    expect(testEmailChannel).not.toHaveBeenCalled();
  });

  it('Test senden sends the values of the dialog without saving', async () => {
    vi.mocked(testEmailChannel).mockResolvedValue({ ok: true });
    open();
    await userEvent.type(field('Server'), 'mail.example.org');
    await userEvent.type(field('Absender'), 'app@example.org');
    await userEvent.type(field('Empfänger'), 'du@example.org');
    await userEvent.type(screen.getByLabelText('Passwort'), 'test-passwort-123');
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testEmailChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'other', host: 'mail.example.org', port: 587, security: 'starttls', from: 'app@example.org',
        to: 'du@example.org', password: 'test-passwort-123',
      }),
    );
    expect(saveEmailChannel).not.toHaveBeenCalled();
    expect(await screen.findByText(texts.answers.emailSent)).toBeInTheDocument();
  });

  it('a failed test names its reason with the facts of the dialog', async () => {
    vi.mocked(testEmailChannel).mockResolvedValue({ ok: false, failure: { code: 'mail_recipient_refused' } });
    open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(await screen.findByText('mail.example.org nimmt du@example.org nicht als Empfänger an. Prüf die Adresse.')).toBeInTheDocument();
  });

  it('an untrusted certificate offers Diesem Zertifikat vertrauen and the next test sends the fingerprint', async () => {
    vi.mocked(testEmailChannel)
      .mockResolvedValueOnce({ ok: false, failure: { code: 'mail_cert_untrusted', certificate: { sha256: 'AB:CD:EF' } } })
      .mockResolvedValueOnce({ ok: true });
    open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(await screen.findByText(/Fingerabdruck: AB:CD:EF$/)).toBeInTheDocument();
    expect(vi.mocked(testEmailChannel).mock.calls[0]![0]).toMatchObject({ pinnedCert: null });
    await userEvent.click(screen.getByRole('button', { name: 'Diesem Zertifikat vertrauen' }));
    expect(screen.queryByRole('button', { name: 'Diesem Zertifikat vertrauen' })).toBeNull();
    // What happens next is said, and the focus stands on the button to press (review B1, I3).
    expect(screen.getByRole('status')).toHaveTextContent(
      'Die App vertraut diesem Zertifikat jetzt. Drück noch einmal „Test senden“. Gespeichert wird es mit „Speichern“.',
    );
    expect(screen.getByRole('button', { name: 'Test senden' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(vi.mocked(testEmailChannel).mock.calls[1]![0]).toMatchObject({ pinnedCert: 'AB:CD:EF' });
    expect(await screen.findByText(texts.answers.emailSent)).toBeInTheDocument();
  });

  it('a changed certificate offers Dem neuen Zertifikat vertrauen', async () => {
    vi.mocked(testEmailChannel).mockResolvedValue({ ok: false, failure: { code: 'mail_cert_changed', certificate: { sha256: '12:34' } } });
    open({ ...stored, pinnedCert: '99:99' });
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(await screen.findByRole('button', { name: 'Dem neuen Zertifikat vertrauen' })).toBeInTheDocument();
    expect(vi.mocked(testEmailChannel).mock.calls[0]![0]).toMatchObject({ pinnedCert: '99:99' });
  });

  it('the stored password counts for the stored server and port only', async () => {
    vi.mocked(testEmailChannel).mockResolvedValue({ ok: true });
    open({ ...stored, pinnedCert: '99:99' });
    const password = screen.getByLabelText('Passwort');
    // Another server: the other hint, the stored one gone, and an empty field is refused at once (review B1, I2).
    await userEvent.clear(field('Server'));
    await userEvent.type(field('Server'), 'smtp.example.org');
    expect(screen.queryByText(texts.emailDialog.passwordStored)).toBeNull();
    const other = screen.getByText(
      'Das gespeicherte Passwort gilt nur für den bisherigen Server und Port. Trag es für diesen Server neu ein.',
    );
    expect(password.getAttribute('aria-describedby')).toContain(other.id);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.notify_password_missing);
    expect(password).toHaveAttribute('aria-invalid', 'true');
    expect(password).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(testEmailChannel).not.toHaveBeenCalled();
    expect(saveEmailChannel).not.toHaveBeenCalled();
    // The stored server again, in other letters: the stored hint, and the test goes without a password.
    await userEvent.clear(field('Server'));
    await userEvent.type(field('Server'), ' Mail.Example.ORG ');
    expect(screen.getByText(texts.emailDialog.passwordStored)).toBeInTheDocument();
    expect(screen.queryByText(texts.emailDialog.passwordOtherServer)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testEmailChannel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(testEmailChannel).mock.calls[0]![0]).not.toHaveProperty('password');
    // Another port: the other hint again, and the trusted fingerprint of the stored server is not sent along.
    await userEvent.clear(field('Port'));
    await userEvent.type(field('Port'), '465');
    expect(screen.getByText(texts.emailDialog.passwordOtherServer)).toBeInTheDocument();
    await userEvent.type(password, 'test-passwort-123');
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(vi.mocked(testEmailChannel).mock.calls[1]![0]).toMatchObject({ port: 465, pinnedCert: null, password: 'test-passwort-123' });
    // The password is never shown nor said.
    expect(screen.getByRole('dialog')).not.toHaveTextContent('test-passwort-123');
  });

  it('a user without a password in a new dialog is refused at once, an encryption of „Keine" is left to the server', async () => {
    vi.mocked(testEmailChannel).mockResolvedValue({ ok: true });
    open();
    expect(screen.queryByText(texts.emailDialog.passwordOtherServer)).toBeNull();
    await userEvent.type(field('Server'), 'mail.example.org');
    await userEvent.type(field('Benutzer'), 'ich@example.org');
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.notify_password_missing);
    expect(testEmailChannel).not.toHaveBeenCalled();
    // Without encryption the server says why (notify_password_in_clear), not „fehlt".
    await userEvent.selectOptions(field('Verschlüsselung'), 'none');
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testEmailChannel).toHaveBeenCalledTimes(1);
  });

  it('sameMailServer: the host trimmed and in any case, the port as a number, never without a stored channel', () => {
    expect(sameMailServer(stored, 'mail.example.org', 587)).toBe(true);
    expect(sameMailServer(stored, '  MAIL.example.org ', 587)).toBe(true);
    expect(sameMailServer({ ...stored, host: ' Mail.Example.org ' }, 'mail.example.org', 587)).toBe(true);
    expect(sameMailServer(stored, 'mail.example.org.', 587)).toBe(false);
    expect(sameMailServer(stored, 'smtp.example.org', 587)).toBe(false);
    expect(sameMailServer(stored, 'mail.example.org', 465)).toBe(false);
    expect(sameMailServer(stored, 'mail.example.org', Number.NaN)).toBe(false);
    expect(sameMailServer(null, 'mail.example.org', 587)).toBe(false);
  });

  it('the demo hint stands in the demo', () => {
    const first = render(<div />);
    first.unmount();
    const { dialog } = open(null, true);
    expect(within(dialog).getByText('In der Vorführung schickt die App nur an 127.0.0.1.')).toBeInTheDocument();
  });

  it('no demo hint outside the demo', () => {
    open();
    expect(screen.queryByText(texts.demoHint)).toBeNull();
  });
});
