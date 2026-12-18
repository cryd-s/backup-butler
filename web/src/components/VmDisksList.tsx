import type { VmDisk, VmFacts } from '@api';
import { formatBytes } from '../format.ts';
import { t } from '../strings.ts';
import '../styles/vms.css';

/** The last part of a path: the name of the file. */
function fileOf(path: string): string {
  return path.split('/').filter((part) => part !== '').at(-1) ?? path;
}

/** „vdisk1.img · 100 GB, davon 42 GB belegt · /mnt/…“; without the occupied size, or without any size, as far as it is known. */
function lineOf(disk: VmDisk): string {
  const texts = t.vms.disks;
  const file = fileOf(disk.path);
  const virtual = disk.virtualBytes ?? disk.allocatedBytes;
  if (virtual === null) return texts.lineNoAllocation(file, t.overview.unknownSize, disk.path);
  if (disk.virtualBytes === null || disk.allocatedBytes === null) return texts.lineNoAllocation(file, formatBytes(virtual), disk.path);
  return texts.line(file, formatBytes(disk.virtualBytes), formatBytes(disk.allocatedBytes), disk.path);
}

/**
 * What is inside a VM: each disk file with its path, size and occupation (a snapshot says which file it builds on; a file
 * the app cannot read says why, in red), what the app does not back up as grey notes, and that NVRAM and TPM state are read
 * when the backup runs.
 */
export function VmDisksList(props: { vm: VmFacts }) {
  const { vm } = props;
  const texts = t.vms.disks;
  return (
    <div className="vm-disks">
      {vm.disks.length > 0 && (
        <ul className="vm-disk-list">
          {vm.disks.map((disk) => (
            <li key={disk.path} className="vm-disk">
              <span className="vm-disk-line">{lineOf(disk)}</span>
              {disk.chain.length > 1 && <span className="vm-disk-note">{texts.chain(fileOf(disk.chain[1] as string))}</span>}
              {disk.status !== 'readable' && (
                <span className="ov-error vm-disk-note" role="alert">
                  {texts.status[disk.status]}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {(vm.notSaved.length > 0 || vm.nvram || vm.tpm) && (
        <ul className="vm-disk-list vm-disk-grey">
          {vm.notSaved.map((entry) => (
            <li key={`${entry.kind}:${entry.label}`}>
              {entry.kind === 'hostdev' ? texts.hostdev(entry.label) : `${entry.label}: ${texts.notSaved[entry.kind]}`}
            </li>
          ))}
          {vm.nvram && <li>{texts.nvram}</li>}
          {vm.tpm && <li>{texts.tpm}</li>}
        </ul>
      )}
      {vm.notSaved.some((entry) => entry.kind === 'hostdev' || entry.kind === 'passthrough') && <p className="vm-disk-grey vm-disk-hostdev">{texts.hostdevNote}</p>}
    </div>
  );
}
