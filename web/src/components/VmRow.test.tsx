import type { OverviewItem } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, patchVm, startRun } from '../api.ts';
import { t } from '../strings.ts';
import { okPair } from '../test/docker-fixture.ts';
import { fixtureNow, vmItem } from '../test/overview-fixture.ts';
import { VmRow } from './VmRow.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), patchVm: vi.fn(), startRun: vi.fn() }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

let client: QueryClient;
const onAsk = vi.fn();
const onRestoreDone = vi.fn();
const onTargets = vi.fn();
const onRemove = vi.fn();

function renderRow(item: OverviewItem, open = false) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ul className="it-list" aria-label="VMs">
          <VmRow
            item={item}
            vm={item.vm!}
            now={fixtureNow}
            hasRhythm
            onTargets={onTargets}
            onRemove={onRemove}
            onRestoreDone={onRestoreDone}
            onAsk={onAsk}
          />
        </ul>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return view;
}

const openRow = async (name = 'Windows 11') => userEvent.click(screen.getByRole('button', { name }));

beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  cleanup();
  client.clear();
});

describe('VmRow', () => {
  it('names its targets in the row, each with the shape of its state, without opening (Etappe 17)', () => {
    renderRow(vmItem({ pairs: [okPair(), okPair('Hetzner', { state: 'overdue', overdueDays: 3 })] }));
    const line = screen.getByRole('listitem').querySelector<HTMLElement>('.it-head > .it-targets')!;
    expect(line).toHaveTextContent('Ziele: Lokale Platte: in Ordnung, Hetzner: überfällig');
    const marks = [...line.querySelectorAll('.it-target')];
    expect(marks.map((mark) => mark.querySelector('svg.si')?.getAttribute('data-kind'))).toEqual(['ok', 'warning']);
  });

  it('size shows allocation with title von <virtual>; unknown is — with the title', () => {
    renderRow(vmItem());
    const size = screen.getByText('42 GB');
    expect(size).toHaveAttribute('title', t.vms.size.ofTitle('100\u00a0GB'));
    cleanup();
    renderRow(vmItem({ vm: { allocatedBytes: null } }));
    const dash = screen.getByTitle(t.vms.size.unknownTitle);
    expect(dash).toHaveTextContent('\u2013');
  });

  it('isNew shows neu', () => {
    renderRow(vmItem({ enabled: false, vm: { isNew: true, state: 'off' } }));
    expect(screen.getByText(t.vms.row.isNew)).toBeInTheDocument();
  });

  it('says behind the name whether the VM runs, backed up or not; nothing for one Unraid no longer has or does not tell of (beta 20.12.2026)', () => {
    const word = () => document.querySelector('.it-tags .dk-run')?.textContent ?? null;
    const states = [
      ['running', 'läuft'], ['off', 'gestoppt'], ['paused', 'pausiert'], ['suspended', 'schläft'], ['shutting_down', 'fährt herunter'], ['crashed', 'abgestürzt'],
    ] as const;
    for (const [state, text] of states) {
      renderRow(vmItem({ enabled: false, vm: { state } }));
      expect(word()).toBe(text);
      cleanup();
    }
    for (const state of ['gone', 'unknown'] as const) {
      renderRow(vmItem({ vm: { state } }));
      expect(word()).toBeNull();
      cleanup();
    }
    renderRow(vmItem({ vm: { state: 'running' } }));
    expect(document.querySelector('.dk-run')).not.toHaveClass('dk-run-off');
  });

  it('paused, suspended, managed save, start failed, restore incomplete sentences', async () => {
    renderRow(vmItem({ vm: { state: 'paused' } }));
    expect(screen.getByText(t.vms.row.paused)).toBeInTheDocument();
    cleanup();
    renderRow(vmItem({ vm: { state: 'suspended' } }));
    expect(screen.getByText(t.vms.row.suspended)).toBeInTheDocument();
    cleanup();
    renderRow(vmItem({ vm: { managedSave: true, state: 'off' } }));
    expect(screen.getByText(t.vms.row.managedSave)).toBeInTheDocument();
    cleanup();
    renderRow(vmItem({ vm: { startFailedAt: '2026-12-01T03:00:00.000Z' } }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.vms.row.startFailed);
    cleanup();
    renderRow(vmItem({ vm: { restoreIncompleteAt: '2026-12-01T03:00:00.000Z', state: 'off' } }));
    expect(screen.getByRole('alert')).toHaveTextContent(t.vms.row.restoreIncomplete);
    await userEvent.click(screen.getByRole('button', { name: t.vms.restoreDone.button }));
    expect(onRestoreDone).toHaveBeenCalledOnce();
  });

  it('a switched-on VM that is off says it is saved without shutting down', () => {
    renderRow(vmItem({ vm: { state: 'off' } }));
    expect(screen.getByText(t.vms.row.off)).toBeInTheDocument();
  });

  it('snapshots sentence', () => {
    renderRow(vmItem({ vm: { snapshots: 2 } }));
    expect(screen.getByText(t.vms.row.snapshots)).toBeInTheDocument();
  });

  it('no disk sentence', () => {
    renderRow(vmItem({ vm: { disks: [] } }));
    expect(screen.getByText(t.vms.row.noDisk)).toBeInTheDocument();
    cleanup();
    renderRow(vmItem());
    expect(screen.queryByText(t.vms.row.noDisk)).not.toBeInTheDocument();
  });

  it('estimate line when known', async () => {
    renderRow(vmItem({ lastDurationSeconds: 492, vm: { estimateSeconds: { a: 300, b: 540 } } }));
    await openRow();
    expect(screen.getByText(t.vms.estimate('Windows 11', '9 Minuten', '8 min 12'))).toBeInTheDocument();
    cleanup();
    renderRow(vmItem({ lastDurationSeconds: null, lastBackupAt: null, vm: { estimateSeconds: { a: 300 } } }));
    await openRow();
    expect(screen.getByText(t.vms.estimate('Windows 11', '5 Minuten'))).toBeInTheDocument();
    cleanup();
    renderRow(vmItem());
    await openRow();
    expect(screen.queryByText(/Ein Backup hält/)).not.toBeInTheDocument();
  });

  it('wait field shows minutes, sends seconds, and refuses 0 and 61 with the sentence', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem());
    renderRow(vmItem({ vm: { shutdownWaitSeconds: 300 } }));
    await openRow();
    const field = screen.getByRole('textbox', { name: t.vms.disks.waitLabel });
    expect(field).toHaveValue('5');
    expect(screen.getByText(t.vms.disks.waitUnit)).toBeInTheDocument();
    for (const bad of ['0', '61', 'x', '']) {
      await userEvent.clear(field);
      if (bad !== '') await userEvent.type(field, bad);
      await userEvent.tab();
      expect(await screen.findByText(t.vms.disks.waitError)).toBeInTheDocument();
      expect(patchVm).not.toHaveBeenCalled();
    }
    await userEvent.clear(field);
    await userEvent.type(field, '10{Enter}');
    expect(patchVm).toHaveBeenCalledWith(vmItem().vm!.uuid, { shutdownWaitSeconds: 600 });
    expect(screen.queryByText(t.vms.disks.waitError)).not.toBeInTheDocument();
  });

  it('force switch with its help', async () => {
    vi.mocked(patchVm).mockResolvedValue(vmItem());
    renderRow(vmItem());
    await openRow();
    expect(screen.getByText(t.vms.disks.forceHelp)).toBeInTheDocument();
    const toggle = screen.getByRole('switch', { name: new RegExp(t.vms.disks.forceLabel) });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(toggle);
    expect(patchVm).toHaveBeenCalledWith(vmItem().vm!.uuid, { forceOff: true });
  });

  it('Jetzt sichern starts a run of the item', async () => {
    vi.mocked(startRun).mockResolvedValue({ runId: 'r1' });
    const item = vmItem();
    renderRow(item);
    await openRow();
    await userEvent.click(screen.getByRole('button', { name: t.vms.backUpNow }));
    expect(startRun).toHaveBeenCalledWith({ kind: 'item', itemId: item.id });
  });

  it('offers no Jetzt sichern for a VM without a row, and no Entfernen for one that is on', async () => {
    renderRow(vmItem({ enabled: false, vm: { configured: false, state: 'off' } }));
    await openRow();
    expect(screen.queryByRole('button', { name: t.vms.backUpNow })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t.vms.remove })).not.toBeInTheDocument();
    cleanup();
    renderRow(vmItem());
    await openRow();
    expect(screen.queryByRole('button', { name: t.vms.remove })).not.toBeInTheDocument();
  });

  it('offers Entfernen for a VM that is off or gone', async () => {
    renderRow(vmItem({ enabled: false, vm: { state: 'off' } }));
    await openRow();
    await userEvent.click(screen.getByRole('button', { name: t.vms.remove }));
    expect(onRemove).toHaveBeenCalledOnce();
    cleanup();
    renderRow(vmItem({ vm: { state: 'gone' } }));
    await openRow();
    expect(screen.getByRole('button', { name: t.vms.remove })).toBeInTheDocument();
    expect(screen.getByText(t.vms.row.gone)).toBeInTheDocument();
  });

  it('sends the question of a refused switch-on to onAsk', async () => {
    const refusal = new ApiFailure(409, 'vm_confirm');
    vi.mocked(patchVm).mockRejectedValue(refusal);
    renderRow(vmItem({ enabled: false, vm: { state: 'off' } }));
    await openRow();
    await userEvent.click(screen.getByRole('switch', { name: 'Windows 11 sichern' }));
    expect(onAsk).toHaveBeenCalledWith({ enabled: true }, refusal);
  });

  it('shows another refusal at the row', async () => {
    vi.mocked(patchVm).mockRejectedValue(new ApiFailure(0, 'network'));
    renderRow(vmItem({ enabled: false, vm: { state: 'off' } }));
    await openRow();
    await userEvent.click(screen.getByRole('switch', { name: 'Windows 11 sichern' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onAsk).not.toHaveBeenCalled();
  });

  // Beta, 20.12.2026: the switch stands in the row, as in Docker and the folders.
  it('the switch stands before the name, in the head, without opening the entry; the opened part has none of it', async () => {
    renderRow(vmItem({ enabled: false, vm: { state: 'off' } }));
    const head = screen.getByRole('listitem').querySelector<HTMLElement>('.it-head')!;
    expect(within(head).getByRole('switch', { name: 'Windows 11 sichern' })).toHaveAttribute('aria-checked', 'false');
    await openRow();
    const part = document.getElementById(screen.getByRole('button', { name: 'Windows 11' }).getAttribute('aria-controls')!)!;
    expect(within(part).queryByRole('switch', { name: 'Windows 11 sichern' })).not.toBeInTheDocument();
  });

  it('is an entry whose head says the state in words, the last backup and the size; a restore cut short stays visible closed', () => {
    const item = vmItem({ vm: { restoreIncompleteAt: '2026-12-01T03:00:00.000Z', state: 'off' } });
    renderRow({ ...item, pairs: [{ ...item.pairs[0]!, state: 'overdue', overdueDays: 3 }] });
    const entry = screen.getByRole('listitem');
    // The words of the overdue pair, the shape of the error of the entry (review B1, minor 1).
    expect(entry.querySelector('.it-say svg[data-kind="error"]')).not.toBeNull();
    expect(within(entry).getByText(/^Lokale Platte .* nicht$/)).toHaveClass('ov-when-error');
    expect(entry.querySelector('.it-last')).toHaveTextContent(/^Letztes Backup /);
    expect(entry.querySelector('.it-size')).toHaveTextContent('42 GB');
    const box = screen.getByRole('alert');
    expect(box).toHaveClass('todo', 'todo-error');
    expect(within(box).getByRole('button', { name: t.vms.restoreDone.button })).toBeInTheDocument();
  });
});

describe('VmRow: copies', () => {
  it('a copied pair of a VM says kopiert aus the source', async () => {
    const stateAt = '2026-11-30T03:00:00.000Z';
    const item = vmItem();
    renderRow({
      ...item,
      pairs: [{ ...item.pairs[0]!, targetName: 'Storage Box', copiedFrom: { targetName: 'Lokale Platte', stateAt } }],
    });
    await openRow();
    expect(screen.getByText(/, kopiert aus Lokale Platte$/)).toBeInTheDocument();
    expect(screen.getByText(/^zuletzt /)).toBeInTheDocument();
  });
});
