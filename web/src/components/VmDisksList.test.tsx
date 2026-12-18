import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { vmFacts } from '../test/overview-fixture.ts';
import { VmDisksList } from './VmDisksList.tsx';

afterEach(cleanup);

const GB = 1_000_000_000;
const path = '/mnt/user/domains/Windows 11/vdisk1.img';

describe('VmDisksList', () => {
  it('disk line with chain note', () => {
    render(
      <VmDisksList
        vm={vmFacts({
          disks: [{ target: 'vda', path, format: 'qcow2', chain: [path, '/mnt/user/domains/Windows 11/base.qcow2'], virtualBytes: 100 * GB, allocatedBytes: 42 * GB, status: 'readable' }],
        })}
      />,
    );
    expect(screen.getByText(t.vms.disks.line('vdisk1.img', '100 GB', '42 GB', path))).toBeInTheDocument();
    expect(screen.getByText(t.vms.disks.chain('base.qcow2'))).toBeInTheDocument();
  });

  it('a disk line without the occupied size says only what is known', () => {
    render(
      <VmDisksList vm={vmFacts({ disks: [{ target: 'vda', path, format: 'raw', chain: [path], virtualBytes: 100 * GB, allocatedBytes: null, status: 'readable' }] })} />,
    );
    expect(screen.getByText(t.vms.disks.lineNoAllocation('vdisk1.img', '100 GB', path))).toBeInTheDocument();
    expect(screen.queryByText(/Snapshot/)).not.toBeInTheDocument();
  });

  it('iso, passthrough, elsewhere, hostdev as grey notes with the hostdev note', () => {
    render(
      <VmDisksList
        vm={vmFacts({
          notSaved: [
            { kind: 'iso', label: '/mnt/user/isos/Win11.iso' },
            { kind: 'passthrough', label: '/dev/disk/by-id/ata-x' },
            { kind: 'elsewhere', label: '/boot/x.img' },
            { kind: 'hostdev', label: 'Grafikkarte' },
          ],
        })}
      />,
    );
    expect(screen.getByText(`/mnt/user/isos/Win11.iso: ${t.vms.disks.notSaved.iso}`)).toBeInTheDocument();
    expect(screen.getByText(`/dev/disk/by-id/ata-x: ${t.vms.disks.notSaved.passthrough}`)).toBeInTheDocument();
    expect(screen.getByText(`/boot/x.img: ${t.vms.disks.notSaved.elsewhere}`)).toBeInTheDocument();
    expect(screen.getByText(t.vms.disks.hostdev('Grafikkarte'))).toBeInTheDocument();
    expect(screen.getByText(t.vms.disks.hostdevNote)).toBeInTheDocument();
    // Quiet lines of the list, no class of the old table row (design A7: the row became an entry).
    expect(screen.getByText(t.vms.disks.hostdevNote)).toHaveClass('vm-disk-grey');
    expect(document.querySelector('.ov-detail')).toBeNull();
  });

  it('no hostdev note without a passed-through drive or device', () => {
    render(<VmDisksList vm={vmFacts({ notSaved: [{ kind: 'iso', label: '/mnt/user/isos/a.iso' }] })} />);
    expect(screen.queryByText(t.vms.disks.hostdevNote)).not.toBeInTheDocument();
  });

  it('nvram and tpm lines', () => {
    render(<VmDisksList vm={vmFacts({ nvram: true, tpm: true })} />);
    expect(screen.getByText(t.vms.disks.nvram)).toBeInTheDocument();
    expect(screen.getByText(t.vms.disks.tpm)).toBeInTheDocument();
    cleanup();
    render(<VmDisksList vm={vmFacts()} />);
    expect(screen.queryByText(t.vms.disks.nvram)).not.toBeInTheDocument();
    expect(screen.queryByText(t.vms.disks.tpm)).not.toBeInTheDocument();
  });

  it('a red disk status names why', () => {
    render(
      <VmDisksList vm={vmFacts({ disks: [{ target: 'vda', path, format: 'raw', chain: [path], virtualBytes: null, allocatedBytes: null, status: 'outside' }] })} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(t.vms.disks.status.outside);
  });
});
