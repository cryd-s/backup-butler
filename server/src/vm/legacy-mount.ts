// Whether the app's OWN container still has the old mount `/etc/libvirt` („VM-Einstellungen“), which leaves the
// Unraid template with this delivery (design 4, VD9). The app only looks at its own mount table; it never reads or
// writes anything below its own `/etc/libvirt`. A container that holds the mount keeps `libvirt.img` on its loop
// device after Unraid unmounts it, and the VM service then does not come back: the area „VMs“ shows a hint.
import fsp from 'node:fs/promises';

const MOUNT_POINT = '/etc/libvirt';

/** Einhängepunkt (5. Feld einer Zeile von /proc/self/mountinfo) genau /etc/libvirt. */
export function hasLegacyMount(mountinfo: string): boolean {
  return mountinfo.split('\n').some((line) => line.trim().split(/\s+/)[4] === MOUNT_POINT);
}

/**
 * Windows and demo: false, without reading. A read error: false; with `log`, one line without the error's text
 * (the caller passes its log).
 */
export async function readLegacyMount(options: {
  demo: boolean; platform?: NodeJS.Platform; read?: () => Promise<string>; log?: (line: string) => void;
}): Promise<boolean> {
  if (options.demo || (options.platform ?? process.platform) === 'win32') return false;
  const read = options.read ?? (() => fsp.readFile('/proc/self/mountinfo', 'utf8'));
  try {
    return hasLegacyMount(await read());
  } catch {
    options.log?.('VMs: /proc/self/mountinfo nicht lesbar; alte Einbindung /etc/libvirt nicht geprüft');
    return false;
  }
}
