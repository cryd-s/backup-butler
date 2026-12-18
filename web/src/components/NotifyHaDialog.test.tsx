import type { HaChannelView } from '@api';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadHaServices, saveHaChannel, testHaChannel } from '../api.ts';
import { t } from '../strings.ts';
import { NotifyHaDialog, sameHaAddress } from './NotifyHaDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  saveHaChannel: vi.fn(),
  testHaChannel: vi.fn(),
  loadHaServices: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ state: {}, refresh: vi.fn() }) }));

const texts = t.settings.notify;
const stored: HaChannelView = {
  enabled: true, onErrors: true, onWarnings: true, afterRuns: false, weekly: false, lastOkAt: null, failingSince: null,
  lastFailure: null, waiting: 0, pinnedCert: null, address: 'https://ha.example.org:8123', service: 'mobile_app_handy',
  serviceLabel: 'Handy-App: handy', tokenSet: true,
};

function open(view: HaChannelView | null = null, demo = false) {
  const onSaved = vi.fn();
  const onReload = vi.fn();
  const onClose = vi.fn();
  render(<NotifyHaDialog view={view} demo={demo} onSaved={onSaved} onReload={onReload} onClose={onClose} />);
  return { onSaved, onReload, onClose };
}
const address = () => screen.getByRole('textbox', { name: 'Adresse' });
const service = () => screen.getByRole('combobox', { name: 'Wohin' });
const optionsOf = (select: HTMLElement) => [...select.querySelectorAll('option')].map((option) => option.textContent);

beforeEach(() => {
  vi.resetAllMocks();
});

describe('NotifyHaDialog', () => {
  it('http:// shows the hint in the warning shape, not as an error', async () => {
    open();
    expect(screen.queryByText(texts.haDialog.httpHint)).toBeNull();
    await userEvent.type(address(), 'http://127.0.0.1:8123');
    const hint = screen.getByText(texts.haDialog.httpHint);
    expect(hint.querySelector('svg[data-kind="warning"]')).not.toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(address()).not.toHaveAttribute('aria-invalid');
    expect(address().getAttribute('aria-describedby')).toContain(hint.id);
  });

  it('https:// has no such hint', async () => {
    open();
    await userEvent.type(address(), 'https://ha.example.org:8123');
    expect(screen.queryByText(texts.haDialog.httpHint)).toBeNull();
  });

  it('Liste laden fills the choice with the labels, mobile apps first', async () => {
    vi.mocked(loadHaServices).mockResolvedValue({
      ok: true,
      services: [
        { service: 'persistent_notification', label: 'Hinweis in Home Assistant' },
        { service: 'mobile_app_tablet', label: 'Handy-App: tablet' },
        { service: 'notify', label: 'notify' },
        { service: 'mobile_app_handy', label: 'Handy-App: handy' },
      ],
    });
    open();
    expect(optionsOf(service())).toEqual(['']);
    await userEvent.type(address(), 'http://127.0.0.1:8123');
    await userEvent.type(screen.getByLabelText('Zugangsschlüssel'), 'test-schluessel-abc');
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    expect(loadHaServices).toHaveBeenCalledWith({ address: 'http://127.0.0.1:8123', pinnedCert: null, token: 'test-schluessel-abc' });
    expect(await screen.findByText('4 Ziele für Nachrichten gefunden.')).toBeInTheDocument();
    expect(optionsOf(service())).toEqual(['Handy-App: tablet', 'Handy-App: handy', 'Hinweis in Home Assistant', 'notify']);
    expect(service()).toHaveValue('mobile_app_tablet');
  });

  it('Liste laden names a failure with the address', async () => {
    vi.mocked(loadHaServices).mockResolvedValue({ ok: false, failure: { code: 'ha_unreachable' } });
    open();
    await userEvent.type(address(), 'http://127.0.0.1:8123');
    await userEvent.type(screen.getByLabelText('Zugangsschlüssel'), 'test-schluessel-abc');
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    expect(await screen.findByText('Unter http://127.0.0.1:8123 antwortet nichts. Prüf Adresse und Port, meist 8123.')).toBeInTheDocument();
  });

  it('a stored service stands alone until the list is loaded', async () => {
    vi.mocked(loadHaServices).mockResolvedValue({
      ok: true,
      services: [{ service: 'persistent_notification', label: 'Hinweis in Home Assistant' }, { service: 'mobile_app_handy', label: 'Handy-App: handy' }],
    });
    open(stored);
    expect(optionsOf(service())).toEqual(['Handy-App: handy']);
    expect(service()).toHaveValue('mobile_app_handy');
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    // No key typed: the stored one is used by the server.
    expect(loadHaServices).toHaveBeenCalledWith({ address: 'https://ha.example.org:8123', pinnedCert: null });
    expect(await screen.findByText('2 Ziele für Nachrichten gefunden.')).toBeInTheDocument();
    expect(optionsOf(service())).toEqual(['Handy-App: handy', 'Hinweis in Home Assistant']);
    expect(service()).toHaveValue('mobile_app_handy');
  });

  it('a stored token leaves the field empty and says so', async () => {
    vi.mocked(saveHaChannel).mockResolvedValue(stored);
    const { onSaved, onClose } = open(stored);
    expect(screen.getByLabelText('Zugangsschlüssel')).toHaveValue('');
    expect(screen.getByText(texts.haDialog.tokenStored)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    const sent = vi.mocked(saveHaChannel).mock.calls[0]![0];
    expect(sent).not.toHaveProperty('token');
    expect(sent).toMatchObject({ address: 'https://ha.example.org:8123', service: 'mobile_app_handy', serviceLabel: 'Handy-App: handy' });
    expect(onSaved).toHaveBeenCalledWith(stored);
    expect(onClose).toHaveBeenCalled();
  });

  it('no token is said to be stored in a new dialog', () => {
    open();
    expect(screen.queryByText(texts.haDialog.tokenStored)).toBeNull();
  });

  it('the hint to the access key names the menus of Home Assistant', () => {
    open();
    const hint = screen.getByText(texts.haDialog.tokenHint);
    expect(hint).toHaveTextContent('„Sicherheit“');
    expect(hint).toHaveTextContent('„Langlebige Zugangs-Token“');
    expect(screen.getByLabelText('Zugangsschlüssel').getAttribute('aria-describedby')).toContain(hint.id);
  });

  it('an empty address, no key and no chosen target are refused before anything is sent', async () => {
    open();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
      expect.stringContaining(t.errors.codes.notify_ha_address_invalid),
      expect.stringContaining('Trag den Zugangsschlüssel aus Home Assistant ein.'),
      expect.stringContaining(t.errors.codes.notify_service_missing),
    ]);
    await userEvent.type(address(), 'http://127.0.0.1:8123');
    await userEvent.type(screen.getByLabelText('Zugangsschlüssel'), 'test-schluessel-abc');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.errors.codes.notify_service_missing);
    expect(saveHaChannel).not.toHaveBeenCalled();
    // Liste laden without a key: the same sentence at the key, nothing asked.
    await userEvent.clear(screen.getByLabelText('Zugangsschlüssel'));
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    expect(screen.getByRole('alert')).toHaveTextContent(texts.haDialog.tokenMissing);
    expect(screen.getByLabelText('Zugangsschlüssel')).toHaveFocus();
    expect(loadHaServices).not.toHaveBeenCalled();
  });

  it('a save the server could not finish says so and has the channels read again; another failure does not', async () => {
    const { ApiFailure } = await import('../api.ts');
    vi.mocked(saveHaChannel).mockRejectedValueOnce(new ApiFailure(500, 'internal_error')).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    const { onReload, onClose } = open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t.errors.codes.internal_error);
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText(t.errors.network)).toBeInTheDocument();
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('is titled „Home Assistant ändern" for a channel that is set up', () => {
    open(stored);
    expect(screen.getByRole('dialog', { name: 'Home Assistant ändern' })).toBeInTheDocument();
  });

  it('the stored key counts for the stored address only', async () => {
    vi.mocked(loadHaServices).mockResolvedValue({ ok: true, services: [{ service: 'mobile_app_handy', label: 'Handy-App: handy' }] });
    open({ ...stored, pinnedCert: '99:99' });
    const token = screen.getByLabelText('Zugangsschlüssel');
    // Another address: the other hint, the stored one gone, an empty key refused at once (review B1, I2).
    await userEvent.clear(address());
    await userEvent.type(address(), 'https://ha.example.org');
    expect(screen.queryByText(texts.haDialog.tokenStored)).toBeNull();
    const other = screen.getByText('Der gespeicherte Zugangsschlüssel gilt nur für die bisherige Adresse. Trag ihn für diese Adresse neu ein.');
    expect(token.getAttribute('aria-describedby')).toContain(other.id);
    for (const button of ['Liste laden', 'Test senden', 'Speichern']) {
      await userEvent.click(screen.getByRole('button', { name: button }));
      expect(screen.getByRole('alert'), button).toHaveTextContent('Trag den Zugangsschlüssel aus Home Assistant ein.');
      expect(token).toHaveAttribute('aria-invalid', 'true');
    }
    expect(loadHaServices).not.toHaveBeenCalled();
    expect(testHaChannel).not.toHaveBeenCalled();
    expect(saveHaChannel).not.toHaveBeenCalled();
    // The stored address again, as the browser writes it: the stored hint, and the list is asked without a key.
    await userEvent.clear(address());
    await userEvent.type(address(), ' HTTPS://HA.example.org:8123/ ');
    expect(screen.getByText(texts.haDialog.tokenStored)).toBeInTheDocument();
    expect(screen.queryByText(texts.haDialog.tokenOtherAddress)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    // The trusted fingerprint went with the first change of the address.
    expect(loadHaServices).toHaveBeenCalledWith({ address: 'HTTPS://HA.example.org:8123/', pinnedCert: null });
  });

  it('a refusal of the server at the key says what to do, not „Bitte prüfe deine Eingaben."', async () => {
    const { ApiFailure } = await import('../api.ts');
    vi.mocked(testHaChannel).mockRejectedValue(Object.assign(new ApiFailure(400, 'invalid_input'), { field: 'token' }));
    open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(texts.haDialog.tokenMissing);
    expect(screen.getByRole('alert')).not.toHaveTextContent(t.errors.codes.invalid_input);
  });

  it('a certificate trusted after Liste laden says to load the list again, and the list sends the fingerprint', async () => {
    vi.mocked(loadHaServices)
      .mockResolvedValueOnce({ ok: false, failure: { code: 'ha_cert_untrusted', certificate: { sha256: 'AB:CD' } } })
      .mockResolvedValueOnce({ ok: true, services: [{ service: 'mobile_app_handy', label: 'Handy-App: handy' }] });
    open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Diesem Zertifikat vertrauen' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Die App vertraut diesem Zertifikat jetzt. Drück noch einmal „Liste laden“. Gespeichert wird es mit „Speichern“.',
    );
    expect(screen.getByRole('button', { name: 'Liste laden' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Liste laden' }));
    expect(vi.mocked(loadHaServices).mock.calls[1]![0]).toMatchObject({ pinnedCert: 'AB:CD' });
  });

  it('a certificate trusted after Test senden says to send the test again, and the test sends the fingerprint', async () => {
    vi.mocked(testHaChannel)
      .mockResolvedValueOnce({ ok: false, failure: { code: 'ha_cert_changed', certificate: { sha256: '12:34' } } })
      .mockResolvedValueOnce({ ok: true });
    open({ ...stored, pinnedCert: '99:99' });
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Dem neuen Zertifikat vertrauen' }));
    expect(screen.getByRole('status')).toHaveTextContent(texts.answers.trustedTest);
    expect(screen.getByRole('button', { name: 'Test senden' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(vi.mocked(testHaChannel).mock.calls[1]![0]).toMatchObject({ pinnedCert: '12:34' });
  });

  it('sameHaAddress: protocol and host as the server normalizes them, never a text that is no address', () => {
    const at = (address: string) => ({ ...stored, address });
    expect(sameHaAddress(stored, 'https://ha.example.org:8123')).toBe(true);
    expect(sameHaAddress(stored, '  HTTPS://HA.Example.org:8123/ ')).toBe(true);
    expect(sameHaAddress(at('https://ha.example.org'), 'https://ha.example.org:443')).toBe(true);
    expect(sameHaAddress(at('http://127.0.0.1'), 'http://127.0.0.1:80/')).toBe(true);
    expect(sameHaAddress(stored, 'http://ha.example.org:8123')).toBe(false);
    expect(sameHaAddress(stored, 'https://ha.example.org')).toBe(false);
    expect(sameHaAddress(at('http://localhost:8123'), 'http://127.0.0.1:8123')).toBe(false);
    expect(sameHaAddress(stored, 'ha.example.org:8123')).toBe(false);
    expect(sameHaAddress(stored, 'kein Ort')).toBe(false);
    expect(sameHaAddress(stored, '')).toBe(false);
    expect(sameHaAddress(null, 'https://ha.example.org:8123')).toBe(false);
  });

  it('Test senden sends the values of the dialog without saving', async () => {
    vi.mocked(testHaChannel).mockResolvedValue({ ok: true });
    open(stored);
    await userEvent.click(screen.getByRole('button', { name: 'Test senden' }));
    expect(testHaChannel).toHaveBeenCalledWith({
      address: 'https://ha.example.org:8123', service: 'mobile_app_handy', serviceLabel: 'Handy-App: handy', pinnedCert: null,
    });
    expect(saveHaChannel).not.toHaveBeenCalled();
    expect(await screen.findByText(texts.answers.haSent('Handy-App: handy'))).toBeInTheDocument();
  });

  it('the demo hint stands in the demo only', () => {
    open(null, true);
    expect(screen.getByText(texts.demoHint)).toBeInTheDocument();
  });
});
