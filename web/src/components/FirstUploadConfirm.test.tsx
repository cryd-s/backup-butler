import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, patchContainer } from '../api.ts';
import { containerItem } from '../test/docker-fixture.ts';
import { FirstUploadConfirm, firstUploadSeconds } from './FirstUploadConfirm.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), patchContainer: vi.fn() }));
const refresh = vi.fn();
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const onDone = vi.fn();
const onClose = vi.fn();

function refusal(sizeBytes: number | null, uploadLimitMbit: number | null, targetName = 'Storage Box'): ApiFailure {
  const failure = new ApiFailure(409, 'first_upload_confirm');
  failure.sizeBytes = sizeBytes;
  failure.uploadLimitMbit = uploadLimitMbit;
  failure.targetName = targetName;
  return failure;
}

function renderConfirm(failure: ApiFailure) {
  return render(
    <FirstUploadConfirm name="Nextcloud" patch={{ targetIds: ['a', 'b'] }} failure={failure} onDone={onDone} onClose={onClose} />,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('firstUploadSeconds', () => {
  it('counts size times 8 over the limit, rounded up to whole seconds, with 10 Mbit/s when there is none', () => {
    expect(firstUploadSeconds(12_000_000_000, 10)).toBe(9600);
    expect(firstUploadSeconds(12_000_000_000, null)).toBe(9600);
    expect(firstUploadSeconds(1, 10)).toBe(1);
    expect(firstUploadSeconds(12_000_000_000, 100)).toBe(960);
  });
});

describe('FirstUploadConfirm', () => {
  it('says „Trotzdem einschalten“ when the question came from the switch, „Trotzdem anhaken“ from a tick', () => {
    const view = render(<FirstUploadConfirm name="Nextcloud" patch={{ enabled: true }} failure={refusal(null, null)} onDone={onDone} onClose={onClose} />);
    expect(screen.getByRole('button', { name: 'Trotzdem einschalten' })).toBeInTheDocument();
    view.unmount();
    renderConfirm(refusal(null, null));
    expect(screen.getByRole('button', { name: 'Trotzdem anhaken' })).toBeInTheDocument();
  });

  it('names the time at the limit of the target', () => {
    renderConfirm(refusal(12_000_000_000, 10));
    expect(
      screen.getByText(
        'Das erste Backup von Nextcloud zu Storage Box hält Nextcloud etwa 3 Stunden an (12 GB bei höchstens 10 Mbit/s). Danach dauert es meist nur Minuten. Besser: Nextcloud zuerst auf ein Ziel im Haus sichern.',
      ),
    ).toBeInTheDocument();
  });

  it('counts with 10 Mbit/s and says so when the target has no limit', () => {
    renderConfirm(refusal(12_000_000_000, null));
    expect(
      screen.getByText(
        'Das erste Backup von Nextcloud zu Storage Box hält Nextcloud etwa 3 Stunden an (12 GB; wie schnell deine Leitung ist, weiß die App nicht, gerechnet ist mit 10 Mbit/s). Danach dauert es meist nur Minuten. Besser: Nextcloud zuerst auf ein Ziel im Haus sichern.',
      ),
    ).toBeInTheDocument();
  });

  it('sets the time as a fact above the sentence, and none without a size', () => {
    const view = renderConfirm(refusal(12_000_000_000, 10));
    const term = screen.getByText('Storage Box', { selector: 'dt' });
    expect(term.nextElementSibling).toHaveTextContent('etwa 3 Stunden');
    const sentence = screen.getByText(/^Das erste Backup von Nextcloud/);
    expect(term.compareDocumentPosition(sentence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    view.unmount();
    renderConfirm(refusal(null, null));
    expect(document.querySelector('dl')).toBeNull();
  });

  it('says that the time is not known without a size', () => {
    renderConfirm(refusal(null, null));
    expect(
      screen.getByText(
        'Das erste Backup von Nextcloud zu Storage Box hält Nextcloud an, und wie lange, weiß die App noch nicht. Danach dauert es meist nur Minuten. Pflicht ist ein Ziel im Haus nicht, aber besser: Dann steht Nextcloud nur, bis er dort gesichert ist, und hochgeladen wird danach, während er wieder läuft.',
      ),
    ).toBeInTheDocument();
  });

  it('sends the same change again with the confirmation', async () => {
    vi.mocked(patchContainer).mockResolvedValue(containerItem('Nextcloud'));
    renderConfirm(refusal(12_000_000_000, 10));
    await userEvent.click(screen.getByRole('button', { name: 'Trotzdem anhaken' }));
    expect(patchContainer).toHaveBeenCalledWith('Nextcloud', { targetIds: ['a', 'b'], confirmedFirstUpload: true });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it('sends nothing on „Abbrechen“', async () => {
    renderConfirm(refusal(12_000_000_000, 10));
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(patchContainer).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks the next question when a second target needs one, and shows another refusal', async () => {
    vi.mocked(patchContainer).mockRejectedValueOnce(refusal(null, null, 'Hetzner')).mockRejectedValueOnce(new ApiFailure(500, 'unknown'));
    renderConfirm(refusal(12_000_000_000, 10));
    await userEvent.click(screen.getByRole('button', { name: 'Trotzdem anhaken' }));
    expect(await screen.findByText(/zu Hetzner hält Nextcloud an, und wie lange, weiß die App noch nicht/)).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Trotzdem anhaken' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
