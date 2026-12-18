import type { TargetView } from '@api';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, addKindTarget, testKindTarget } from '../api.ts';
import type { ConnectTargetInput } from '../api.ts';
import { ConnectHarness } from '../test/connect-harness.tsx';
import { t } from '../strings.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { S3TargetForm, offered } from './S3TargetForm.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  addKindTarget: vi.fn(),
  testKindTarget: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onAdded = vi.fn();
const onDone = vi.fn();
const onBusy = vi.fn();

/** The made-up key of the tests (Global Constraints): looked for wherever it must not be. */
const KEY_ID = 'UBTESTKENNUNG0000001';
const KEY_SECRET = 'ub-test-s3-geheim-0123456789abcdefghijklmnop';

function s3(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 's1',
    name: 'Hetzner Object Storage',
    kind: 's3',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: false,
    ...targetExtras('fsn1.your-objectstorage.com/mein-speicher/unraid-backup'),
    takesUploadLimit: true,
    ...partial,
  };
}

function open(targets: TargetView[] = [], note?: string) {
  return render(
    <main>
      <S3TargetForm targets={targets} note={note} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />
    </main>,
  );
}

/** A refusal of the server that names the field. */
function withField(failure: ApiFailure, name: string): ApiFailure {
  failure.field = name;
  return failure;
}

const words = t.s3Form;
const field = (label: string) => screen.getByLabelText(label);
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));
const provider = (name: string) => userEvent.click(within(screen.getByRole('radiogroup', { name: words.provider })).getByRole('radio', { name }));

/** Speicherbereich and key as the owner types them; with `address` for every provider but Hetzner. */
// The long values are typed without the pause between two keys (the pause made the file slow); typing is not what these tests pin.
const quick = userEvent.setup({ delay: null });
async function fill(address?: string) {
  if (address !== undefined) await quick.type(field(words.endpoint), address);
  await quick.type(field(words.bucket), ' mein-speicher');
  await quick.type(field(words.accessKeyId), KEY_ID);
  await quick.type(field(words.secretAccessKey), KEY_SECRET);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('S3TargetForm', () => {
  it('is offered', () => {
    expect(offered).toBe(true);
  });

  it('hetzner asks for the location, the others for the address, other also for the region under Erweitert', async () => {
    open();
    const providers = screen.getByRole('radiogroup', { name: words.provider });
    expect(within(providers).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual([
      'Hetzner Object Storage', 'Backblaze B2', 'Wasabi', 'Anderer Anbieter',
    ]);
    // Hetzner first: its location, Falkenstein chosen; no address and no region.
    expect(within(providers).getByRole('radio', { name: 'Hetzner Object Storage' })).toBeChecked();
    const locations = screen.getByRole('radiogroup', { name: words.location });
    expect(within(locations).getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual(['Falkenstein', 'Nürnberg', 'Helsinki']);
    expect(within(locations).getByRole('radio', { name: 'Falkenstein' })).toBeChecked();
    expect(screen.queryByLabelText(words.endpoint)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(words.region)).not.toBeInTheDocument();
    expect(screen.queryByText(words.advanced)).not.toBeInTheDocument();
    // The fields every provider has, with the defaults of the design.
    expect(field(t.targetForm.name)).toHaveValue('Hetzner Object Storage');
    expect(field(words.bucket)).toHaveAccessibleDescription(words.bucketHint);
    expect(field(words.path)).toHaveValue('unraid-backup');
    expect(field(words.secretAccessKey)).toHaveAttribute('type', 'password');
    expect(field(words.secretAccessKey)).toHaveAttribute('autocomplete', 'new-password');
    expect(field(t.remoteForm.uploadLimit)).toHaveValue('10');

    for (const name of ['Backblaze B2', 'Wasabi'] as const) {
      await provider(name);
      expect(screen.queryByRole('radiogroup', { name: words.location })).not.toBeInTheDocument();
      expect(field(words.endpoint)).toHaveValue('');
      expect(screen.queryByLabelText(words.region)).not.toBeInTheDocument();
      // The name follows the provider until he types one.
      expect(field(t.targetForm.name)).toHaveValue(name);
    }

    await provider('Anderer Anbieter');
    expect(field(words.endpoint)).toBeInTheDocument();
    expect(field(t.targetForm.name)).toHaveValue('S3');
    const region = field(words.region);
    expect(region.closest('details')).not.toBeNull();
    expect(within(region.closest('details')!).getByText(words.advanced)).toBeInTheDocument();
    expect(region).toHaveAccessibleDescription(words.regionHint);

    // A name typed stays when the provider changes.
    await userEvent.clear(field(t.targetForm.name));
    await userEvent.type(field(t.targetForm.name), 'Mein Speicher');
    await provider('Wasabi');
    expect(field(t.targetForm.name)).toHaveValue('Mein Speicher');
  });

  it('the hint under the key matches the provider', async () => {
    open();
    expect(field(words.accessKeyId)).toHaveAccessibleDescription(words.keyHelp.hetzner);
    expect(field(words.secretAccessKey)).toHaveAccessibleDescription(words.secretAccessKeyHint);
    await provider('Backblaze B2');
    expect(field(words.accessKeyId)).toHaveAccessibleDescription(words.keyHelp.b2);
    expect(screen.queryByText(words.keyHelp.hetzner)).not.toBeInTheDocument();
    await provider('Wasabi');
    expect(field(words.accessKeyId)).toHaveAccessibleDescription(words.keyHelp.wasabi);
    // Another provider: no sentence of a console it may not have.
    await provider('Anderer Anbieter');
    expect(field(words.accessKeyId)).not.toHaveAccessibleDescription();
    for (const help of Object.values(words.keyHelp)) expect(screen.queryByText(help)).not.toBeInTheDocument();
    expect(field(words.secretAccessKey)).toHaveAccessibleDescription(words.secretAccessKeyHint);
  });

  it('Verbindung testen sends the input and shows connectedNoSpace', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    open([s3({ uploadLimitMbit: 25, createdAt: '2026-11-02T00:00:00.000Z' })]);
    await userEvent.click(within(screen.getByRole('radiogroup', { name: words.location })).getByRole('radio', { name: 'Nürnberg' }));
    await fill();
    await press(t.remoteForm.test);
    // Hetzner: the location, never an address or a region; the key exactly as typed; the limit of the last target over the internet.
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 's3', provider: 'hetzner', location: 'nbg1', bucket: 'mein-speicher', accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET,
      path: 'unraid-backup', uploadLimitMbit: 25,
    });
    expect(await screen.findByText(words.connectedNoSpace)).toBeInTheDocument();
    expect(screen.getByText('Verbunden. Den freien Platz meldet ein S3-Speicher nicht; du zahlst, was du belegst.')).toBeInTheDocument();
    expect(addKindTarget).not.toHaveBeenCalled();
    // One typing serves the test and the set-up.
    expect(field(words.secretAccessKey)).toHaveValue(KEY_SECRET);
    // A change takes the answer back.
    await userEvent.type(field(words.bucket), '2');
    expect(screen.queryByText(words.connectedNoSpace)).not.toBeInTheDocument();

    // Another provider: the address, trimmed, and for „Anderer Anbieter" the region under „Erweitert"; an empty folder
    // and an empty limit as the remote form sends them.
    vi.mocked(testKindTarget).mockClear();
    await provider('Anderer Anbieter');
    await userEvent.type(field(words.endpoint), ' s3.example.test:9000 ');
    await userEvent.type(field(words.region), ' eu-central-1 ');
    await userEvent.clear(field(words.path));
    await userEvent.clear(field(t.remoteForm.uploadLimit));
    await press(t.remoteForm.test);
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 's3', provider: 'other', endpoint: 's3.example.test:9000', region: 'eu-central-1', bucket: 'mein-speicher2',
      accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, path: 'unraid-backup', uploadLimitMbit: null,
    });
    expect(field(words.path)).toHaveValue('unraid-backup');
    // Without a region typed, none is sent; B2 sends no region at all.
    vi.mocked(testKindTarget).mockClear();
    await userEvent.clear(field(words.region));
    await press(t.remoteForm.test);
    expect(vi.mocked(testKindTarget).mock.calls[0]![0]).not.toHaveProperty('region');
    vi.mocked(testKindTarget).mockClear();
    await provider('Backblaze B2');
    await userEvent.clear(field(words.endpoint));
    await userEvent.type(field(words.endpoint), 's3.eu-central-003.backblazeb2.com');
    await press(t.remoteForm.test);
    expect(testKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 's3', provider: 'b2', endpoint: 's3.eu-central-003.backblazeb2.com', bucket: 'mein-speicher2',
      accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, path: 'unraid-backup', uploadLimitMbit: null,
    });
  });

  it('a refusal at a field shows its sentence at that field', async () => {
    const cases: [string, string, string, string][] = [
      ['Backblaze B2', 'endpoint', words.endpoint, words.errors.endpointB2],
      ['Wasabi', 'endpoint', words.endpoint, words.errors.endpointWasabi],
      ['Anderer Anbieter', 'endpoint', words.endpoint, words.errors.endpoint],
      ['Hetzner Object Storage', 'bucket', words.bucket, words.errors.bucket],
      ['Hetzner Object Storage', 'accessKeyId', words.accessKeyId, words.errors.key],
      ['Wasabi', 'secretAccessKey', words.secretAccessKey, words.errors.key],
      ['Anderer Anbieter', 'region', words.region, words.errors.region],
      ['Hetzner Object Storage', 'name', t.targetForm.name, t.remoteForm.errors.name],
      ['Hetzner Object Storage', 'path', words.path, words.errors.path],
    ];
    for (const [name, refused, label, sentence] of cases) {
      vi.mocked(addKindTarget).mockRejectedValueOnce(withField(new ApiFailure(400, 'invalid_input'), refused));
      const view = open();
      await provider(name);
      await fill(name === 'Hetzner Object Storage' ? undefined : 'speicher.example.test');
      await press(t.remoteForm.submit);
      expect(await screen.findByText(sentence), `${name} ${refused}`).toBeInTheDocument();
      expect(field(label)).toHaveAttribute('aria-invalid', 'true');
      expect(field(label)).toHaveAccessibleDescription(expect.stringContaining(sentence));
      expect(field(label)).toHaveFocus();
      // The region stands under „Erweitert": it is opened for it.
      if (refused === 'region') expect(field(label).closest('details')).toHaveAttribute('open');
      // The form is open again for a change, and nothing stands under the button.
      expect(screen.getByRole('button', { name: t.remoteForm.submit })).not.toHaveAttribute('aria-disabled');
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
      view.unmount();
    }
    // The same at „Verbindung testen": under the field, nothing under the button.
    vi.mocked(testKindTarget).mockRejectedValue(withField(new ApiFailure(400, 'invalid_input'), 'bucket'));
    open();
    await fill();
    await press(t.remoteForm.test);
    expect(await screen.findByText(words.errors.bucket)).toBeInTheDocument();
    expect(field(words.bucket)).toHaveFocus();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    // The limit only stops a test that hangs: it opens nine forms in a row (about 2 s alone).
  }, 20_000);

  it('each of the four s3 codes shows its sentence', async () => {
    const codes = [
      ['s3_unreachable', 'Der Speicher antwortet nicht. Prüf die Adresse und die Internetverbindung.'],
      ['s3_key_refused', 'Der Anbieter kennt diesen Zugangsschlüssel nicht, oder der geheime Teil stimmt nicht. Kopiere beide noch einmal ganz.'],
      ['s3_bucket_missing', 'Diesen Speicherbereich gibt es unter dieser Adresse nicht. Prüf seinen Namen und ob er an diesem Standort liegt. Die App legt keinen an.'],
      ['s3_refused', 'Der Anbieter lehnt den Zugriff ab. Prüf, ob der Zugangsschlüssel diesen Speicherbereich lesen und schreiben darf.'],
    ] as const;
    for (const [code, sentence] of codes) {
      // „Verbindung testen": under its button.
      vi.mocked(testKindTarget).mockRejectedValueOnce(new ApiFailure(409, code));
      const view = open();
      await fill();
      await press(t.remoteForm.test);
      expect(await screen.findByRole('status')).toHaveTextContent(sentence);
      // „Ziel anlegen": above the button; the key stays for the next try, nothing is handed on.
      vi.mocked(addKindTarget).mockRejectedValueOnce(new ApiFailure(409, code));
      await press(t.remoteForm.submit);
      expect(await screen.findByRole('alert')).toHaveTextContent(sentence);
      expect(field(words.secretAccessKey)).toHaveValue(KEY_SECRET);
      expect(onAdded).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('Ziel anlegen sends the name as well and hands the new target on', async () => {
    const created = s3({ id: 'neu' });
    vi.mocked(addKindTarget).mockResolvedValue(created);
    open([], 'Sichert wie der Gesamtzeitplan (täglich 03:00).');
    expect(screen.getByText('Sichert wie der Gesamtzeitplan (täglich 03:00).')).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('radiogroup', { name: words.location })).getByRole('radio', { name: 'Helsinki' }));
    await fill();
    await userEvent.clear(field(words.path));
    await userEvent.type(field(words.path), 'server/unraid');
    await press(t.remoteForm.submit);
    expect(addKindTarget).toHaveBeenCalledExactlyOnceWith({
      kind: 's3', name: 'Hetzner Object Storage', provider: 'hetzner', location: 'hel1', bucket: 'mein-speicher',
      accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, path: 'server/unraid', uploadLimitMbit: 10,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(created);
    expect(testKindTarget).not.toHaveBeenCalled();
  });

  it('locks the form while the target is being made, and says so to its dialog', async () => {
    let answer: (value: TargetView) => void = () => undefined;
    vi.mocked(addKindTarget).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    open();
    await fill();
    await press(t.remoteForm.submit);
    expect(screen.getByRole('button', { name: t.remoteForm.busy })).toHaveAttribute('aria-disabled', 'true');
    expect(field(words.bucket)).toHaveAttribute('readonly');
    expect(onBusy).toHaveBeenLastCalledWith(true);
    await press(t.remoteForm.test);
    expect(testKindTarget).not.toHaveBeenCalled();
    await act(async () => answer(s3()));
    expect(onBusy).toHaveBeenLastCalledWith(false);
    expect(addKindTarget).toHaveBeenCalledTimes(1);
  });

  it('says a wrong upload limit under its field and sends nothing', async () => {
    open();
    await fill();
    await userEvent.clear(field(t.remoteForm.uploadLimit));
    await userEvent.type(field(t.remoteForm.uploadLimit), 'viel');
    await press(t.remoteForm.test);
    expect(await screen.findByText(t.settings.limit.error)).toBeInTheDocument();
    expect(field(t.remoteForm.uploadLimit)).toHaveFocus();
    expect(testKindTarget).not.toHaveBeenCalled();
  });

  it('loads the session again when it has ended', async () => {
    vi.mocked(testKindTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    open();
    await fill();
    await press(t.remoteForm.test);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('the key is sent only in the two requests and not kept after the form closes', async () => {
    vi.mocked(testKindTarget).mockResolvedValue({ folder: 'new', freeBytes: null, totalBytes: null });
    vi.mocked(addKindTarget).mockResolvedValue(s3());
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    const view = open();
    await fill();
    await press(t.remoteForm.test);
    await screen.findByText(words.connectedNoSpace);
    // Typed, it stands only in its two fields; the secret part is hidden.
    expect(document.body.textContent).not.toContain(KEY_SECRET);
    expect(document.body.textContent).not.toContain(KEY_ID);
    await press(t.remoteForm.submit);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    // Both requests carried it, nothing else did.
    for (const request of [vi.mocked(testKindTarget).mock.calls[0]![0], vi.mocked(addKindTarget).mock.calls[0]![0]]) {
      expect(request).toMatchObject({ accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET });
    }
    expect(onAdded.mock.calls.flat().map((one) => JSON.stringify(one)).join(' ')).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
    // Once the target is made the form forgets it: neither field holds it, nor the page.
    expect(field(words.accessKeyId)).toHaveValue('');
    expect(field(words.secretAccessKey)).toHaveValue('');
    for (const input of document.querySelectorAll('input')) {
      expect(input.value).not.toContain(KEY_SECRET);
      expect(input.value).not.toContain(KEY_ID);
    }
    expect(document.body.innerHTML).not.toContain(KEY_SECRET);
    expect(document.body.innerHTML).not.toContain(KEY_ID);
    view.unmount();
    expect(document.body.innerHTML).not.toContain(KEY_SECRET);
    expect(JSON.stringify([log.mock.calls, error.mock.calls, warn.mock.calls])).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/UBTESTKENNUNG|ub-test-s3-geheim/);
  });
});

describe('S3TargetForm in the mode connect (Etappe 7)', () => {
  it('has no Verbindung testen and no note, asks for the secret and hands over the input instead of adding', async () => {
    const connectOpen = vi.fn<(target: ConnectTargetInput) => Promise<boolean>>().mockResolvedValue(true);
    render(
      <main>
        <ConnectHarness open={connectOpen}>
          {(connect) => <S3TargetForm targets={[]} note="Notiz" connect={connect} onAdded={onAdded} onDone={onDone} onBusy={onBusy} />}
        </ConnectHarness>
      </main>,
    );
    expect(screen.queryByRole('button', { name: 'Verbindung testen' })).not.toBeInTheDocument();
    expect(screen.queryByText('Notiz')).not.toBeInTheDocument();
    await fill();
    await quick.type(screen.getByLabelText(t.connect.secretLabel), 'geheimnis');
    await press('Backup öffnen');
    await waitFor(() => expect(connectOpen).toHaveBeenCalledTimes(1));
    expect(connectOpen.mock.calls[0]![0]).toMatchObject({ kind: 's3', accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET });
    expect(addKindTarget).not.toHaveBeenCalled();
    expect(testKindTarget).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });
});
