import type { OverviewArea } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, bulkEntries, getTargets, markVmsSeen, patchVm } from '../api.ts';
import { demoFixture, fixtureNow, targetExtras, vmArea, vmItem } from '../test/overview-fixture.ts';
import { rememberSectionsOpen } from '../test/sections.ts';
import { t } from '../strings.ts';
import { VmArea, VmHints } from './VmArea.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  patchVm: vi.fn(),
  markVmsSeen: vi.fn(),
  getTargets: vi.fn(),
  bulkEntries: vi.fn(),
  removeItem: vi.fn(),
  startRun: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

let client: QueryClient;
const onChanged = vi.fn();

function renderArea(area: OverviewArea) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <VmArea area={area} overview={demoFixture} onChanged={onChanged} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The texts of the entries and of the headings between them, in order of appearance. */
function rows(): string[] {
  const entries = screen.getAllByRole('listitem').filter((item) => item.classList.contains('it'));
  const nodes = [...entries, ...screen.queryAllByRole('heading', { level: 3 })];
  nodes.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return nodes.map((node) => node.textContent ?? '');
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ now: fixtureNow, toFake: ['Date'] });
  rememberSectionsOpen();
  vi.mocked(getTargets).mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  client.clear();
});

describe('VmArea', () => {
  it('head x von y counts present persistent VMs and switched-on ones with a success in each target', () => {
    renderArea(
      vmArea({
        items: [
          vmItem({ name: 'A' }),
          vmItem({ name: 'B', enabled: false, vm: { state: 'off' } }),
          // Switched on, but one of its two targets has no success yet.
          vmItem({
            name: 'C',
            pairs: [
              { targetId: 'x', targetName: 'x', kind: 'local', state: 'ok', lastSuccessAt: '2026-12-01T03:00:00.000Z', nextDueAt: null, overdueDays: null, upload: null, copiedFrom: null },
              { targetId: 'y', targetName: 'y', kind: 'local', state: 'waiting', lastSuccessAt: null, nextDueAt: null, overdueDays: null, upload: null, copiedFrom: null },
            ],
          }),
          // Not counted: gone, and one that exists only until the next restart.
          vmItem({ name: 'D', vm: { state: 'gone' } }),
          vmItem({ name: 'E', vm: { persistent: false } }),
        ],
      }),
    );
    expect(screen.getByText(t.vms.head(1, 3))).toBeInTheDocument();
    expect(screen.getByText('Lokale Platte täglich 03:00', { exact: false })).toBeInTheDocument();
    // „ändern" opens the band „Zeitplan" of the settings at the table of the kinds (B2-M7).
    expect(screen.getByRole('link', { name: 'ändern' })).toHaveAttribute('href', '/einstellungen#zeitplan-je-art');
  });

  it('rows by name, gone ones last under Nicht mehr vorhanden', async () => {
    renderArea(
      vmArea({
        items: [
          vmItem({ name: 'Zulu' }),
          vmItem({ name: 'Alt', vm: { state: 'gone' } }),
          vmItem({ name: 'alpha' }),
          vmItem({ name: 'Mike' }),
        ],
      }),
    );
    const texts = rows();
    const order = ['alpha', 'Mike', 'Zulu', 'Nicht mehr vorhanden', 'Alt'].map((name) => texts.findIndex((row) => row.startsWith(name)));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each entry has its switch in its opened part.
    for (const name of ['alpha', 'Mike', 'Zulu', 'Alt']) await userEvent.click(screen.getByRole('button', { name }));
    expect(screen.getAllByRole('switch', { name: / sichern$/ })).toHaveLength(4);
  });

  it('the area is a section with its heading and the VMs are list items', () => {
    renderArea(vmArea({ items: [vmItem({ name: 'Windows 11' }), vmItem({ name: 'Alt', vm: { state: 'gone' } })] }));
    const heading = screen.getByRole('heading', { level: 2, name: /^VMs/ });
    const area = heading.closest('section')!;
    expect(area).not.toBeNull();
    const list = within(area).getByRole('list', { name: 'VMs' });
    const [entry] = within(list).getAllByRole('listitem');
    expect(entry).toHaveAttribute('data-item-id', vmItem({ name: 'Windows 11' }).id);
    expect(entry!.querySelector('.it-size')).toHaveTextContent('42 GB');
    expect(within(area).getByRole('heading', { level: 3, name: t.vms.goneHeading })).toBeInTheDocument();
    expect(within(within(area).getByRole('list', { name: t.vms.goneHeading })).getByRole('button', { name: 'Alt' })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('the head says Bitte ansehen when a VM failed', () => {
    const failed = vmItem({ name: 'A' });
    renderArea(vmArea({ items: [{ ...failed, pairs: [{ ...failed.pairs[0]!, state: 'failed' }] }, vmItem({ name: 'B' })] }));
    const attention = within(screen.getByRole('heading', { level: 2, name: /^VMs/ })).getByText('Bitte ansehen');
    expect(attention).toHaveClass('sec-attention', 'ov-when-error');
    expect(attention.querySelector('svg[data-kind="error"]')).not.toBeNull();
    cleanup();
    client.clear();
    renderArea(vmArea({ items: [vmItem({ name: 'B' })] }));
    expect(screen.queryByText('Bitte ansehen')).not.toBeInTheDocument();
  });

  it('access no_socket shows the sentence and no switches', () => {
    renderArea(vmArea({ items: [vmItem({ name: 'A' })], vms: { access: 'no_socket' } }));
    expect(screen.getByText(t.vms.access.no_socket)).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByText(t.overview.empty.vms)).not.toBeInTheDocument();
  });

  it('shows the empty sentence when the access is fine and there is no VM', () => {
    renderArea(vmArea());
    expect(screen.getByText(t.overview.empty.vms)).toBeInTheDocument();
  });

  it('legacyMount shows the yellow note beside any access state and nothing in the status box', async () => {
    renderArea(vmArea({ items: [vmItem({ name: 'A' })], vms: { legacyMount: true } }));
    expect(screen.getByText(t.vms.legacyMount)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'A' }));
    expect(screen.getByRole('switch', { name: 'A sichern' })).toBeInTheDocument();
    cleanup();
    renderArea(vmArea({ vms: { legacyMount: true, access: 'unreachable' } }));
    expect(screen.getByText(t.vms.legacyMount)).toBeInTheDocument();
    expect(screen.getByText(t.vms.access.unreachable)).toBeInTheDocument();
    cleanup();
    renderArea(vmArea({ items: [vmItem({ name: 'A' })] }));
    expect(screen.queryByText(t.vms.legacyMount)).not.toBeInTheDocument();
  });

  it('a transient VM has no switch and says why', () => {
    renderArea(vmArea({ items: [vmItem({ name: 'Flüchtig', enabled: false, vm: { persistent: false } })] }));
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByText(t.vms.row.temporary)).toBeInTheDocument();
  });

  it('opens the targets dialog and asks before a new target without a state is ticked', async () => {
    const item = vmItem({ name: 'Win' });
    vi.mocked(getTargets).mockResolvedValue([
      { id: 'Lokale Platte', name: 'Lokale Platte', kind: 'local', ...targetExtras('/x') },
      { id: 'sb', name: 'Storage Box', kind: 'storagebox', ...targetExtras('/y'), takesUploadLimit: true },
    ] as never);
    const refusal = new ApiFailure(409, 'vm_confirm');
    refusal.estimates = [{ targetId: 'sb', seconds: 9 * 3600, remote: true, sizeBytes: 42_000_000_000, uploadLimitMbit: null }];
    vi.mocked(patchVm).mockRejectedValueOnce(refusal).mockResolvedValue(item);
    renderArea(vmArea({ items: [item] }));
    await userEvent.click(screen.getByRole('button', { name: 'Win' }));
    await userEvent.click(screen.getByRole('button', { name: t.overview.whereAndHowLong }));
    await userEvent.click(await screen.findByRole('checkbox', { name: /Storage Box/ }));
    await userEvent.click(screen.getByRole('button', { name: t.common.save }));
    const dialog = await screen.findByRole('dialog', { name: t.vms.confirm.title('Win') });
    expect(within(dialog).getAllByText(/Storage Box/, { selector: 'p' })).toHaveLength(2);
    await userEvent.click(within(dialog).getByRole('button', { name: t.vms.confirm.tickAnyway }));
    expect(patchVm).toHaveBeenLastCalledWith(item.vm!.uuid, expect.objectContaining({ confirmed: true, targetIds: expect.arrayContaining(['sb']) }));
    expect(onChanged).toHaveBeenCalled();
  });

  it('opens „Ist erledigt …“ only for an interrupted restore, with the name', async () => {
    renderArea(vmArea({ items: [vmItem({ name: 'Win', vm: { restoreIncompleteAt: '2026-12-01T03:00:00.000Z' } }), vmItem({ name: 'Ok' })] }));
    const buttons = screen.getAllByRole('button', { name: t.vms.restoreDone.button });
    expect(buttons).toHaveLength(1);
    await userEvent.click(buttons[0]!);
    expect(await screen.findByText(t.vms.restoreDone.text('Win'))).toBeInTheDocument();
  });
});

describe('VmArea, Mehrere auswählen', () => {
  const items = () => [
    vmItem({ name: 'Windows 11' }),
    vmItem({ name: 'Ubuntu', enabled: false, vm: { state: 'off' } }),
    // Made in Unraid only for a while, and one Unraid no longer has: no box (E9-14).
    vmItem({ name: 'Kurz', vm: { persistent: false } }),
    vmItem({ name: 'Weg', vm: { state: 'gone' } }),
  ];

  it('a box before the VMs that can be picked, not before a transient one or one under Nicht mehr vorhanden', async () => {
    renderArea(vmArea({ items: items() }));
    await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
    expect(screen.getAllByRole('checkbox').map((box) => box.getAttribute('aria-label'))).toEqual([null, 'Ubuntu auswählen', 'Windows 11 auswählen']);
  });

  it('while selecting there is one list item per VM and the tick stands inside it; transient and gone VMs have none', async () => {
    renderArea(vmArea({ items: items() }));
    const total = screen.getAllByRole('listitem').length;
    await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(total);
    expect(total).toBe(4);
    const item = (name: string) => screen.getAllByRole('listitem').find((li) => li.querySelector('.it-name')?.textContent === name)!;
    expect(within(item('Windows 11')).getByRole('checkbox', { name: 'Windows 11 auswählen' })).toBeInTheDocument();
    expect(within(item('Kurz')).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(item('Weg')).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('no button while the VM service does not answer', () => {
    renderArea(vmArea({ items: [], vms: { access: 'no_socket' } }));
    expect(screen.queryByRole('button', { name: 'Mehrere auswählen' })).not.toBeInTheDocument();
  });

  it('Einschalten of 2 VMs asks once with a line per VM; the yes sends the UUIDs with the fingerprint', async () => {
    const [windows, ubuntu] = items();
    const question = new ApiFailure(409, 'bulk_confirm');
    question.plan = {
      fingerprint: '7'.repeat(64), holds: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 2, unchanged: 0,
      shutdowns: [
        { name: 'Windows 11', targetName: 'Lokale Platte', seconds: 720, remote: false, sizeBytes: null, uploadLimitMbit: null },
        { name: 'Ubuntu', targetName: 'Lokale Platte', seconds: 240, remote: false, sizeBytes: null, uploadLimitMbit: null },
      ],
    };
    vi.mocked(bulkEntries).mockRejectedValueOnce(question).mockResolvedValueOnce({ changed: 2, unchanged: 0, skipped: [], working: false });
    renderArea(vmArea({ items: items() }));
    await userEvent.click(screen.getByRole('button', { name: 'Mehrere auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Einschalten' }));
    const dialog = await screen.findByRole('dialog', { name: '2 VMs einschalten' });
    expect(within(dialog).getAllByText(/^Das erste Backup zu Lokale Platte hält /)).toHaveLength(2);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Einschalten' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2 Einträge geändert.'));
    expect(bulkEntries).toHaveBeenLastCalledWith({
      changes: [
        { entry: { kind: 'vms', uuid: windows!.vm!.uuid }, enabled: true },
        { entry: { kind: 'vms', uuid: ubuntu!.vm!.uuid }, enabled: true },
      ],
      confirm: '7'.repeat(64),
    });
  });
});

describe('VmHints', () => {
  it('shows nothing without intro and new names', () => {
    const { container } = render(<VmHints area={vmArea()} onChanged={onChanged} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('hides the intro, and the new VMs by their UUIDs', async () => {
    vi.mocked(markVmsSeen).mockResolvedValue();
    const neu = vmItem({ name: 'Neue', enabled: false, vm: { isNew: true, configured: false } });
    render(<VmHints area={vmArea({ items: [neu], vms: { intro: true, newNames: ['Neue'] } })} onChanged={onChanged} />);
    const [intro, news] = screen.getAllByRole('button', { name: t.vms.hide });
    await userEvent.click(intro!);
    expect(markVmsSeen).toHaveBeenLastCalledWith({ uuids: [], intro: true });
    await userEvent.click(news!);
    expect(markVmsSeen).toHaveBeenLastCalledWith({ uuids: [neu.vm!.uuid] });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});

describe('hidden VMs', () => {
  const off = (name: string, vm: Partial<import('@api').VmFacts> = {}) =>
    vmItem({ name, enabled: false, pairs: [], vm: { state: 'off', ...vm } });
  const ids = () => screen.getAllByRole('listitem').filter((item) => item.classList.contains('it')).map((item) => item.textContent ?? '');

  it('leaves a hidden VM out of the list and the count, and says how many there are', () => {
    renderArea(vmArea({ items: [vmItem({ name: 'A' }), off('B'), off('C', { hidden: true })] }));
    expect(screen.getByText(t.vms.head(1, 2))).toBeInTheDocument();
    expect(ids().map((text) => text.slice(0, 1))).toEqual(['A', 'B']);
    expect(screen.getByText('1 ausgeblendet')).toBeInTheDocument();
  });

  it('„anzeigen“ unfolds „Ausgeblendet“; „Einblenden“ and „Alle einblenden“ send hidden false by the UUID', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem({ name: 'C' }));
    const c = off('C', { hidden: true });
    const d = off('D', { hidden: true });
    renderArea(vmArea({ items: [vmItem({ name: 'A' }), c, d] }));
    await userEvent.click(screen.getByRole('button', { name: 'anzeigen' }));
    expect(screen.getByRole('heading', { level: 3, name: 'Ausgeblendet' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'C einblenden' }));
    await waitFor(() => expect(patchVm).toHaveBeenCalledWith(c.vm!.uuid, { hidden: false }));
    await userEvent.click(screen.getByRole('button', { name: 'Alle einblenden' }));
    await waitFor(() => expect(patchVm).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: 'verbergen' }));
    expect(screen.queryByRole('heading', { level: 3, name: 'Ausgeblendet' })).not.toBeInTheDocument();
  });

  it('with every VM hidden the list is a sentence and the line', () => {
    renderArea(vmArea({ items: [off('C', { hidden: true })] }));
    expect(screen.getByText('Alle VMs sind ausgeblendet.')).toBeInTheDocument();
    expect(screen.getByText('1 ausgeblendet')).toBeInTheDocument();
  });

  it('„Ausgeschaltete ausblenden“ hides the VMs that are off and kept by Unraid, no other', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem({ name: 'x' }));
    const b = off('B');
    const e = off('E');
    renderArea(
      vmArea({
        items: [vmItem({ name: 'A' }), b, e, off('Gone', { state: 'gone' }), off('Flüchtig', { persistent: false }), off('H', { hidden: true })],
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Ausgeschaltete ausblenden' }));
    await waitFor(() => expect(patchVm).toHaveBeenCalledTimes(2));
    expect(vi.mocked(patchVm).mock.calls.map(([uuid]) => uuid).sort()).toEqual([b.vm!.uuid, e.vm!.uuid].sort());
    for (const [, patch] of vi.mocked(patchVm).mock.calls) expect(patch).toEqual({ hidden: true });
    expect(await screen.findByText('2 VMs ausgeblendet.')).toBeInTheDocument();
  });

  it('in „Mehrere auswählen“, „Ausblenden“ hides the switched-off ones and says the others stay', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem({ name: 'x' }));
    const b = off('B');
    renderArea(vmArea({ items: [vmItem({ name: 'A' }), b] }));
    await userEvent.click(screen.getByRole('button', { name: t.bulk.select }));
    await userEvent.click(screen.getByRole('checkbox', { name: t.bulk.selectAll }));
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden' }));
    await waitFor(() => expect(patchVm).toHaveBeenCalledTimes(1));
    expect(patchVm).toHaveBeenCalledWith(b.vm!.uuid, { hidden: true });
    expect(await screen.findByText('1 VM ausgeblendet. Einer ist eingeschaltet und bleibt sichtbar.')).toBeInTheDocument();
  });
});
