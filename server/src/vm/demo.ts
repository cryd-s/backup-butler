import path from 'node:path';
import { FakeVm } from './fake.ts';
import type { FakeVmInit } from './fake.ts';

/** Invented, fixed UUIDs of the four VMs of the demo. */
export const DEMO_UUIDS = {
  windows: '3f1a7c52-8d1e-4b6a-9c3d-5e2f7a9b1c01',
  homeAssistant: '7b2e9d14-0a6c-4f38-b5d1-2c8e4a6f3d02',
  ubuntu: 'c4d8e6a0-1b3f-4a79-8e5c-9d0b2f7a6e03',
  stur: 'e9a5b3c7-6d2f-4c18-a4e0-1f8b7d3c5a04',
} as const;

export const DEMO_NVRAM_WINDOWS = `/etc/libvirt/qemu/nvram/${DEMO_UUIDS.windows}_VARS-pure-efi-tpm.fd`;
export const DEMO_NVRAM_HOME_ASSISTANT = `/etc/libvirt/qemu/nvram/${DEMO_UUIDS.homeAssistant}_VARS-pure-efi.fd`;
export const DEMO_TPM_WINDOWS = `/etc/libvirt/qemu/swtpm/tpm-states/${DEMO_UUIDS.windows}/tpm2/tpm2-00.permall`;

/** The disk files the demo needs below `<dataRoot>/cache/domains`, with their kind. */
export const DEMO_DISK_FILES: { vm: string; file: string; kind: 'raw' | 'qcow2-base' | 'qcow2-top' }[] = [
  { vm: 'Windows 11', file: 'vdisk1.img', kind: 'raw' },
  { vm: 'Home Assistant', file: 'haos-base.qcow2', kind: 'qcow2-base' },
  { vm: 'Home Assistant', file: 'haos.qcow2', kind: 'qcow2-top' },
  { vm: 'Ubuntu Server', file: 'vdisk1.img', kind: 'raw' },
  { vm: 'Stur', file: 'vdisk1.img', kind: 'raw' },
];

/**
 * The folder of a demo VM's disks: on a drive way (`<dataRoot>/cache/domains/<name>`), as many Unraid set-ups name
 * them. The demo has no shfs: a file only below `<dataRoot>/user` would lie on no drive, and the whole restore, which
 * replaces a file on its drive, would refuse it.
 */
export function demoDiskDir(dataRoot: string, name: string): string { return path.join(dataRoot, 'cache', 'domains', name); }

function fileDisk(file: string, format: 'raw' | 'qcow2', target: string, bus = 'virtio'): string {
  return `    <disk type='file' device='disk'>
      <driver name='qemu' type='${format}' cache='writeback'/>
      <source file='${file}'/>
      <target dev='${target}' bus='${bus}'/>
    </disk>
`;
}

function domain(options: { name: string; uuid: string; os: string; disks: string; extra?: string; vncPassword?: string }): string {
  const passwd = options.vncPassword === undefined ? '' : ` passwd='${options.vncPassword}'`;
  return `<domain type='kvm'>
  <name>${options.name}</name>
  <uuid>${options.uuid}</uuid>
  <memory unit='KiB'>4194304</memory>
  <currentMemory unit='KiB'>4194304</currentMemory>
  <vcpu placement='static'>2</vcpu>
${options.os}  <features>
    <acpi/>
    <apic/>
  </features>
  <on_poweroff>destroy</on_poweroff>
  <on_reboot>restart</on_reboot>
  <on_crash>restart</on_crash>
  <devices>
    <emulator>/usr/local/sbin/qemu</emulator>
${options.disks}${options.extra ?? ''}    <graphics type='vnc' port='-1' autoport='yes' websocket='-1' listen='0.0.0.0'${passwd}>
      <listen type='address' address='0.0.0.0'/>
    </graphics>
  </devices>
</domain>
`;
}

function efiOs(nvram: string, withTpm: boolean): string {
  const code = withTpm ? 'OVMF_CODE-pure-efi-tpm.fd' : 'OVMF_CODE-pure-efi.fd';
  return `  <os>
    <type arch='x86_64' machine='pc-q35-7.1'>hvm</type>
    <loader readonly='yes' type='pflash'>/usr/share/qemu/ovmf-x64/${code}</loader>
    <nvram>${nvram}</nvram>
  </os>
`;
}

/**
 * The four VMs of the demo (design 12): the descriptions are written as libvirt writes them.
 * The disks lie below `<dataRoot>/cache/domains/<name>/` (`prepareDemo` makes the files); NVRAM and TPM state
 * lie in the view of the server below `serverRoot`. `scratchRoot` (main: META_ROOT) as the real engine's: define,
 * vol-download and vol-upload refuse a local file outside it.
 */
export function demoVms(options: {
  dataRoot: string; serverRoot: string; now?: () => Date; requireListed?: { has(kind: 'vm', unitId: string): boolean };
  scratchRoot?: string;
}): FakeVm {
  const dir = (name: string): string => demoDiskDir(options.dataRoot, name);
  const windows = domain({
    name: 'Windows 11', uuid: DEMO_UUIDS.windows, os: efiOs(DEMO_NVRAM_WINDOWS, true),
    disks: fileDisk(path.join(dir('Windows 11'), 'vdisk1.img'), 'raw', 'hdc'),
    extra: `    <tpm model='tpm-tis'>
      <backend type='emulator' version='2.0' persistent_state='yes'/>
    </tpm>
`,
    vncPassword: 'demo-geheim-vnc',
  });
  const homeAssistant = domain({
    name: 'Home Assistant', uuid: DEMO_UUIDS.homeAssistant, os: efiOs(DEMO_NVRAM_HOME_ASSISTANT, false),
    disks: fileDisk(path.join(dir('Home Assistant'), 'haos.qcow2'), 'qcow2', 'hdc'),
  });
  const ubuntu = domain({
    name: 'Ubuntu Server', uuid: DEMO_UUIDS.ubuntu,
    os: `  <os>
    <type arch='x86_64' machine='pc-q35-7.1'>hvm</type>
  </os>
`,
    disks: fileDisk(path.join(dir('Ubuntu Server'), 'vdisk1.img'), 'raw', 'hdc')
      + `    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='/mnt/user/isos/ubuntu.iso'/>
      <target dev='hda' bus='sata'/>
      <readonly/>
    </disk>
    <disk type='block' device='disk'>
      <driver name='qemu' type='raw' cache='none'/>
      <source dev='/dev/disk/by-id/ata-EXAMPLE_DISK_1'/>
      <target dev='hdd' bus='sata'/>
    </disk>
`,
  });
  const stur = domain({
    name: 'Stur', uuid: DEMO_UUIDS.stur,
    os: `  <os>
    <type arch='x86_64' machine='pc-q35-7.1'>hvm</type>
  </os>
`,
    disks: fileDisk(path.join(dir('Stur'), 'vdisk1.img'), 'raw', 'hdc'),
  });
  const vms: FakeVmInit[] = [
    { uuid: DEMO_UUIDS.windows, name: 'Windows 11', state: 'running', xml: windows, shutdownAfterMs: 1500 },
    { uuid: DEMO_UUIDS.homeAssistant, name: 'Home Assistant', state: 'running', autostart: true, xml: homeAssistant, shutdownAfterMs: 1500 },
    { uuid: DEMO_UUIDS.ubuntu, name: 'Ubuntu Server', state: 'shut off', xml: ubuntu, shutdownAfterMs: 1500 },
    { uuid: DEMO_UUIDS.stur, name: 'Stur', state: 'running', xml: stur, shutdownAfterMs: 'never' },
  ];
  return new FakeVm({
    vms, serverRoot: options.serverRoot, now: options.now, requireListed: options.requireListed,
    ...(options.scratchRoot === undefined ? {} : { scratchRoot: options.scratchRoot }),
  });
}
