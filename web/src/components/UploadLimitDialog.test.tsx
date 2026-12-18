import type { TargetView } from '@api';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, patchTarget } from '../api.ts';
import { targetExtras } from '../test/overview-fixture.ts';
import { UploadLimitDialog, parseLimit } from './UploadLimitDialog.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  patchTarget: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onClose = vi.fn();
const onSaved = vi.fn();

function box(partial: Partial<TargetView> = {}): TargetView {
  return {
    id: 'box1',
    name: 'Storage Box',
    kind: 'storagebox',
    lastPrunedAt: null,
    usedBytes: null,
    freeBytes: null,
    totalBytes: null,
    reachable: true,
    inUse: false,
    ...targetExtras('u123456.your-storagebox.de/unraid-backup'),
    takesUploadLimit: true,
    uploadLimitMbit: 20,
    ...partial,
  };
}

const dialog = () => screen.getByRole('dialog', { name: 'Storage Box: Hochladen höchstens' });
const field = () => within(dialog()).getByRole('textbox', { name: 'Hochladen höchstens, in Mbit/s' });

function open(target = box()) {
  return render(
    <main>
      <UploadLimitDialog target={target} onSaved={onSaved} onClose={onClose} />
    </main>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: false });
});

describe('UploadLimitDialog', () => {
  it('shows the stored limit and the sentence of the spec', () => {
    open();
    expect(field()).toHaveValue('20');
    expect(within(dialog()).getByText('Mbit/s')).toBeInTheDocument();
    expect(
      within(dialog()).getByText(
        'Gilt sofort für Backups. Lädt die App gerade ein Backup in das Ziel \u201eStorage Box\u201c hoch, hält sie kurz an und macht mit der neuen Grenze weiter. Das kostet jedes Mal ein paar Minuten Hochladen. Ein Aufräumen, das gerade läuft, macht mit der alten Grenze zu Ende. Leer lassen heißt: ohne Grenze.',
      ),
    ).toBeInTheDocument();
  });

  it('names a target of any name in a sentence that fits it', () => {
    open(box({ name: 'SFTP', kind: 'sftp' }));
    expect(
      within(screen.getByRole('dialog', { name: 'SFTP: Hochladen höchstens' })).getByText(
        'Gilt sofort für Backups. Lädt die App gerade ein Backup in das Ziel \u201eSFTP\u201c hoch, hält sie kurz an und macht mit der neuen Grenze weiter. Das kostet jedes Mal ein paar Minuten Hochladen. Ein Aufräumen, das gerade läuft, macht mit der alten Grenze zu Ende. Leer lassen heißt: ohne Grenze.',
      ),
    ).toBeInTheDocument();
  });

  it('sends the number and closes', async () => {
    open();
    await userEvent.clear(field());
    await userEvent.type(field(), '40');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { uploadLimitMbit: 40 });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('sends null for an empty field', async () => {
    open();
    await userEvent.clear(field());
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(patchTarget).toHaveBeenCalledExactlyOnceWith('box1', { uploadLimitMbit: null });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('starts with an empty field for a target without a limit', () => {
    open(box({ uploadLimitMbit: null }));
    expect(field()).toHaveValue('');
  });

  it.each(['0', '1.5', 'viel', '-3', '1e3', '20 Mbit'])('refuses %j with the sentence and sends nothing', async (text) => {
    open();
    await userEvent.clear(field());
    await userEvent.type(field(), text);
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Bitte eine ganze Zahl ab 1 eintragen oder das Feld leer lassen.',
    );
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(patchTarget).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refuses more than the server takes', async () => {
    open();
    await userEvent.clear(field());
    await userEvent.type(field(), '10001');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Bitte höchstens 10000 eintragen oder das Feld leer lassen.');
    expect(patchTarget).not.toHaveBeenCalled();
  });

  it('says that a running clean-up keeps the old limit, and stays until it is closed', async () => {
    vi.mocked(patchTarget).mockResolvedValue({ cleanUpRunning: true });
    open();
    await userEvent.clear(field());
    await userEvent.type(field(), '30');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog()).findByText('Gespeichert. Das Aufräumen, das gerade läuft, macht mit der alten Grenze zu Ende.')).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // The button that took the place of \u201eSpeichern\u201c has the focus.
    expect(within(dialog()).getAllByRole('button', { name: 'Schließen' }).at(-1)).toHaveFocus();
    // Nothing to save twice: only \u201eSchließen" is left.
    expect(within(dialog()).queryByRole('button', { name: 'Speichern' })).not.toBeInTheDocument();
    // The cross of the dialog has the same name; the button in the footer comes last.
    await userEvent.click(within(dialog()).getAllByRole('button', { name: 'Schließen' }).at(-1)!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says why saving failed and stays open', async () => {
    vi.mocked(patchTarget).mockRejectedValue(new ApiFailure(0, 'network'));
    open();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('loads the session again when saving finds it ended', async () => {
    vi.mocked(patchTarget).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    open();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('closes with Escape and sends nothing', async () => {
    open();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(patchTarget).not.toHaveBeenCalled();
  });
});

describe('parseLimit', () => {
  it('takes an empty text as no limit and a whole number from 1 to 10000 as itself', () => {
    expect(parseLimit('')).toEqual({ ok: true, value: null });
    expect(parseLimit('  ')).toEqual({ ok: true, value: null });
    expect(parseLimit('1')).toEqual({ ok: true, value: 1 });
    expect(parseLimit(' 10000 ')).toEqual({ ok: true, value: 10_000 });
  });
});
