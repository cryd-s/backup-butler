import type { TargetView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTargets } from '../api.ts';
import { t } from '../strings.ts';
import { EmergencySheet } from './EmergencySheet.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getTargets: vi.fn(),
}));

function target(id: string, name: string, place: string): TargetView {
  return { id, name, place, kind: 'local' } as TargetView;
}

function renderSheet() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <EmergencySheet />
    </QueryClientProvider>,
  );
}

describe('EmergencySheet', () => {
  beforeEach(() => vi.resetAllMocks());

  it('the sheet has the nine steps, each target with name and place and no password, and the sentence for no server', async () => {
    vi.mocked(getTargets).mockResolvedValue([
      target('a', 'Lokale Platte', '/mnt/disk2/backup'),
      target('b', 'Storage Box', 'box.example/unraid-backup'),
    ]);
    const { container } = renderSheet();
    expect(await screen.findByText('Lokale Platte: /mnt/disk2/backup')).toBeInTheDocument();
    expect(screen.getByText('Storage Box: box.example/unraid-backup')).toBeInTheDocument();
    expect(screen.getByText('Im Notfall')).toBeInTheDocument();
    const steps = [...container.querySelectorAll('.es-steps li')].map((li) => li.textContent);
    expect(steps).toHaveLength(9);
    expect(steps).toEqual(t.help.emergencySheet.steps);
    expect(screen.getByText('Deine Ziele')).toBeInTheDocument();
    expect(screen.getByText(t.help.emergencySheet.noServer)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/passwort:|schlüssel:/i);
    // Hidden on screen; the print rules show it on a page of its own.
    expect(container.querySelector('.es-sheet')).toHaveAttribute('hidden');
  });

  it('without targets the sheet has the steps and no list', async () => {
    vi.mocked(getTargets).mockResolvedValue([]);
    const { container } = renderSheet();
    await waitFor(() => expect(getTargets).toHaveBeenCalled());
    expect(container.querySelectorAll('.es-steps li')).toHaveLength(9);
    expect(screen.queryByText('Deine Ziele')).toBeNull();
    expect(container.querySelector('.es-targets')).toBeNull();
    expect(screen.getByText(t.help.emergencySheet.noServer)).toBeInTheDocument();
  });

  const NO_LIST =
    'Deine Ziele stehen hier noch nicht. Druck dieses Blatt später noch einmal unter „Einstellungen“ mit „Notfallschlüssel anzeigen“; dann stehen sie dabei.';

  it('without a list of targets the sheet says where to print it again, in the place of the list', async () => {
    vi.mocked(getTargets).mockResolvedValue([]);
    const { container } = renderSheet();
    // Once the (empty) list is known; while it loads the sheet says nothing about it (the test below).
    expect(await screen.findByText(NO_LIST)).toBeInTheDocument();
    // Before the sentence on the stick.
    expect(container.querySelector('.es-note')!.previousElementSibling).toHaveTextContent(NO_LIST);
  });

  it('while the list is still loading the sheet does not say that the targets are missing', async () => {
    vi.mocked(getTargets).mockReturnValue(new Promise(() => {}));
    const { container } = renderSheet();
    await waitFor(() => expect(getTargets).toHaveBeenCalled());
    expect(container.querySelectorAll('.es-steps li')).toHaveLength(9);
    expect(screen.queryByText(NO_LIST)).toBeNull();
  });

  it('a list that could not be loaded is not there either: the sheet says where to print it again', async () => {
    vi.mocked(getTargets).mockRejectedValue(new Error('offline'));
    renderSheet();
    expect(await screen.findByText(NO_LIST)).toBeInTheDocument();
  });

  it('with targets the sheet does not say it', async () => {
    vi.mocked(getTargets).mockResolvedValue([target('a', 'Lokale Platte', '/mnt/disk2/backup')]);
    renderSheet();
    await screen.findByText('Lokale Platte: /mnt/disk2/backup');
    expect(screen.queryByText(NO_LIST)).toBeNull();
  });

  // Beta, 20.12.2026: the app comes from the store since 19.12.2026 and needs no sign-in at a registry; the sheet is
  // printed and read in an emergency, so it must not send the reader looking for a sign-in that does not exist.
  it('step 1 names the tab „Apps“ and the name of the server, and no sign-in at a registry', () => {
    expect(t.help.emergencySheet.steps[0]).toBe(
      'Du installierst die App wie beim ersten Mal: in Unraid über den Reiter „Apps“. Gib dem neuen Server in Unraid am besten denselben Namen wie dem alten.',
    );
    for (const step of t.help.emergencySheet.steps) expect(step).not.toMatch(/ghcr|Anmeldung bei/);
  });

  it('a bare view without a query client still has the steps and no list, and says so', () => {
    const { container } = render(<EmergencySheet />);
    expect(container.querySelectorAll('.es-steps li')).toHaveLength(9);
    expect(container.querySelector('.es-targets')).toBeNull();
    expect(screen.getByText(NO_LIST)).toBeInTheDocument();
  });
});
