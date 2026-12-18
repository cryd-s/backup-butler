import type { TargetAccessInput, TargetAccessResponse, TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, changeTargetAccess } from '../api.ts';
import { errorText, t } from '../strings.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { AccessDialog } from './AccessDialog.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  changeTargetAccess: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const texts = t.settings.targets.access;
const PASSWORD = ' test-passwort-123 mit "Zeichen" # ';
const SECRET = 'test-schluessel-abc-0123456789';

const NAMES = { storagebox: 'Storage Box', sftp: 'SFTP', nas: 'NAS', s3: 'S3' } as const;

function target(kind: keyof typeof NAMES, partial: Partial<TargetView> = {}): TargetView {
  return {
    id: `id-${kind}`,
    name: NAMES[kind],
    kind,
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: false,
    inUse: false,
    ...targetExtras('ort'),
    user: kind === 's3' ? null : 'u123456',
    ...partial,
  };
}

let client: QueryClient;
const onClose = vi.fn();

function open(view: TargetView) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AccessDialog target={view} onClose={onClose} />
    </QueryClientProvider>,
  );
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const submit = () => userEvent.click(screen.getByRole('button', { name: texts.submit }));
const sent = () => vi.mocked(changeTargetAccess).mock.calls;

function answer(view: TargetView, over: Partial<TargetAccessResponse> = {}): TargetAccessResponse {
  return { target: view, keyFallback: false, userChanged: false, ...over };
}

/** A refusal of the server, with its field if it names one. */
function failure(code: string, fieldName?: string): ApiFailure {
  const made = new ApiFailure(409, code as ApiFailure['code']);
  if (fieldName !== undefined) made.field = fieldName;
  return made;
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AccessDialog', () => {
  it('fields per kind, the user filled in, password and secret part empty', () => {
    for (const kind of ['storagebox', 'sftp'] as const) {
      const view = open(target(kind));
      expect(screen.getByRole('dialog', { name: texts.title(NAMES[kind]) })).toBeTruthy();
      expect(screen.getByText(texts.intro)).toBeTruthy();
      expect(field(t.remoteForm.user).value).toBe('u123456');
      expect(field(t.remoteForm.password).value).toBe('');
      expect(field(t.remoteForm.password).type).toBe('password');
      expect(screen.queryByLabelText(t.s3Form.accessKeyId)).toBeNull();
      view.unmount();
    }
    const nas = open(target('nas', { user: 'unraid-app' }));
    expect(field(t.nasForm.user).value).toBe('unraid-app');
    expect(field(t.nasForm.password).value).toBe('');
    nas.unmount();
    open(target('s3'));
    expect(field(t.s3Form.accessKeyId).value).toBe('');
    expect(field(t.s3Form.secretAccessKey).value).toBe('');
    expect(field(t.s3Form.secretAccessKey).type).toBe('password');
    expect(screen.queryByLabelText(t.remoteForm.user)).toBeNull();
    expect(screen.queryByLabelText(t.nasForm.password)).toBeNull();
  });

  it('keyNote only for sftp with key, s3Note only for s3', () => {
    const cases: [TargetView, boolean, boolean][] = [
      [target('storagebox', { auth: 'key' }), true, false],
      [target('sftp', { auth: 'key' }), true, false],
      [target('storagebox', { auth: 'password' }), false, false],
      [target('nas'), false, false],
      [target('s3'), false, true],
    ];
    for (const [view, keyNote, s3Note] of cases) {
      const shown = open(view);
      expect(screen.queryByText(texts.keyNote) !== null, `${view.kind} ${view.auth}`).toBe(keyNote);
      expect(screen.queryByText(texts.s3Note) !== null, `${view.kind}`).toBe(s3Note);
      shown.unmount();
    }
  });

  it('Prüfen und speichern shows busy, then done; doneUser when userChanged; keyFallback when keyFallback', async () => {
    const view = target('storagebox', { auth: 'key' });
    const held = Promise.withResolvers<TargetAccessResponse>();
    vi.mocked(changeTargetAccess).mockReturnValueOnce(held.promise);
    open(view);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await userEvent.clear(field(t.remoteForm.user));
    await userEvent.type(field(t.remoteForm.user), ' u654321 ');
    await userEvent.type(field(t.remoteForm.password), PASSWORD);
    await submit();
    expect(sent()).toEqual([[view.id, { kind: 'storagebox', user: 'u654321', password: PASSWORD } satisfies TargetAccessInput]]);
    expect(screen.getByRole('status').textContent).toBe(texts.busy);
    held.resolve(answer(view, { userChanged: true, keyFallback: true }));
    await waitFor(() => expect(screen.getByText(texts.done)).toBeTruthy());
    expect(screen.getByText(texts.doneUser)).toBeTruthy();
    expect(screen.getByText(texts.keyFallback)).toBeTruthy();
    // The list of the targets and the overview are read again.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['targets'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['overview'] });
    // Done: only „Schließen" is left, and it closes.
    expect(screen.queryByRole('button', { name: texts.submit })).toBeNull();
    expect(sent()).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    const footerClose = screen.getAllByRole('button', { name: t.common.close }).find((button) => button.classList.contains('sb-btn-main'));
    if (footerClose === undefined) throw new Error('„Schließen" fehlt unten im Dialog');
    await userEvent.click(footerClose);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('done alone without userChanged and keyFallback; the S3 key is sent as typed', async () => {
    const view = target('s3');
    vi.mocked(changeTargetAccess).mockResolvedValueOnce(answer(view));
    open(view);
    await userEvent.type(field(t.s3Form.accessKeyId), 'UBTESTKENNUNG0000002');
    await userEvent.type(field(t.s3Form.secretAccessKey), SECRET);
    await submit();
    await waitFor(() => expect(screen.getByText(texts.done)).toBeTruthy());
    expect(sent()).toEqual([[view.id, { kind: 's3', accessKeyId: 'UBTESTKENNUNG0000002', secretAccessKey: SECRET }]]);
    expect(screen.queryByText(texts.doneUser)).toBeNull();
    expect(screen.queryByText(texts.keyFallback)).toBeNull();
  });

  it('each error shows its sentence, access_other_target too; password and secret part leave the state on sending', async () => {
    const view = target('nas');
    open(view);
    // Nothing typed: the fields say so, and nothing is sent.
    await userEvent.clear(field(t.nasForm.user));
    await submit();
    expect(screen.getByText(t.nasForm.errors.user)).toBeTruthy();
    expect(screen.getByText(t.nasForm.errors.password)).toBeTruthy();
    expect(sent()).toHaveLength(0);

    const codes = ['access_other_target', 'nas_logon_refused', 'busy', 'timed_out', 'upload_yielding'];
    for (const code of codes) {
      vi.mocked(changeTargetAccess).mockRejectedValueOnce(failure(code));
      await userEvent.clear(field(t.nasForm.user));
      await userEvent.type(field(t.nasForm.user), 'unraid-app');
      await userEvent.type(field(t.nasForm.password), PASSWORD);
      await submit();
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText(code as ApiFailure['code'])));
      // The password left the form when it was sent.
      expect(field(t.nasForm.password).value).toBe('');
      expect(document.body.innerHTML).not.toContain(PASSWORD.trim());
    }
    expect(errorText('access_other_target')).toBe(t.errors.codes.access_other_target);

    // A refusal at a field stands under it.
    vi.mocked(changeTargetAccess).mockRejectedValueOnce(failure('invalid_input', 'user'));
    await userEvent.type(field(t.nasForm.password), PASSWORD);
    await submit();
    await waitFor(() => expect(screen.getByText(t.nasForm.errors.user)).toBeTruthy());

    // The session ended: the login page comes.
    vi.mocked(changeTargetAccess).mockRejectedValueOnce(failure('not_logged_in'));
    await userEvent.type(field(t.nasForm.password), PASSWORD);
    await submit();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('the secret part of S3 leaves the state on sending, and a key with a space is refused before', async () => {
    const view = target('s3');
    vi.mocked(changeTargetAccess).mockRejectedValueOnce(failure('s3_key_refused'));
    open(view);
    await userEvent.type(field(t.s3Form.accessKeyId), 'mit leer');
    await userEvent.type(field(t.s3Form.secretAccessKey), SECRET);
    await submit();
    expect(screen.getByText(t.s3Form.errors.key)).toBeTruthy();
    expect(sent()).toHaveLength(0);
    await userEvent.clear(field(t.s3Form.accessKeyId));
    await userEvent.type(field(t.s3Form.accessKeyId), 'UBTESTKENNUNG0000002');
    await submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(errorText('s3_key_refused')));
    expect(field(t.s3Form.secretAccessKey).value).toBe('');
    expect(field(t.s3Form.accessKeyId).value).toBe('UBTESTKENNUNG0000002');
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it('draws the choice Anmeldung only for a NAS, chosen by target.guest', () => {
    for (const kind of ['storagebox', 'sftp', 's3'] as const) {
      const shown = open(target(kind));
      expect(screen.queryByRole('radiogroup'), kind).toBeNull();
      shown.unmount();
    }
    const login = open(target('nas', { user: 'unraid-app' }));
    expect(screen.getByRole('radiogroup', { name: t.nasForm.login })).toBeTruthy();
    expect((screen.getByRole('radio', { name: t.nasForm.loginUser }) as HTMLInputElement).checked).toBe(true);
    expect(field(t.nasForm.user).value).toBe('unraid-app');
    login.unmount();
    open(target('nas', { user: null, guest: true }));
    expect((screen.getByRole('radio', { name: t.nasForm.loginGuest }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText(t.nasForm.user)).toBeNull();
    expect(screen.queryByLabelText(t.nasForm.password)).toBeNull();
    expect(screen.getByText(t.nasForm.guestHint)).toBeTruthy();
    // The radiogroup is described by the hint.
    const hint = screen.getByText(t.nasForm.guestHint);
    expect(hint.id).not.toBe('');
    expect(screen.getByRole('radiogroup', { name: t.nasForm.login }).getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('a guest sends { kind: nas, guest: true } and, with userChanged, is told doneGuest, not doneUser', async () => {
    const view = target('nas', { user: 'unraid-app' });
    vi.mocked(changeTargetAccess).mockResolvedValueOnce(answer({ ...view, user: null, guest: true }, { userChanged: true }));
    open(view);
    await userEvent.type(field(t.nasForm.password), PASSWORD);
    await userEvent.click(screen.getByRole('radio', { name: t.nasForm.loginGuest }));
    expect(screen.queryByLabelText(t.nasForm.user)).toBeNull();
    await submit();
    await waitFor(() => expect(screen.getByText(texts.done)).toBeTruthy());
    expect(sent()).toEqual([[view.id, { kind: 'nas', guest: true } satisfies TargetAccessInput]]);
    expect(screen.getByText(texts.doneGuest)).toBeTruthy();
    expect(screen.queryByText(texts.doneUser)).toBeNull();
  });

  it('a guest that is not asked for a user or a password is not refused before sending', async () => {
    const view = target('nas', { user: null, guest: true });
    vi.mocked(changeTargetAccess).mockResolvedValueOnce(answer(view));
    open(view);
    await submit();
    await waitFor(() => expect(screen.getByText(texts.done)).toBeTruthy());
    expect(sent()).toEqual([[view.id, { kind: 'nas', guest: true }]]);
    expect(screen.queryByText(texts.doneGuest)).toBeNull();
  });

  it('from a guest back to a login sends user and password and no guest, and says doneUser', async () => {
    const view = target('nas', { user: null, guest: true });
    vi.mocked(changeTargetAccess).mockResolvedValueOnce(answer(target('nas', { user: 'unraid-app' }), { userChanged: true }));
    open(view);
    await userEvent.click(screen.getByRole('radio', { name: t.nasForm.loginUser }));
    await userEvent.type(field(t.nasForm.user), 'unraid-app');
    await userEvent.type(field(t.nasForm.password), PASSWORD);
    await submit();
    await waitFor(() => expect(screen.getByText(texts.done)).toBeTruthy());
    expect(sent()).toEqual([[view.id, { kind: 'nas', user: 'unraid-app', password: PASSWORD }]]);
    expect(screen.getByText(texts.doneUser)).toBeTruthy();
    expect(screen.queryByText(texts.doneGuest)).toBeNull();
  });
});
