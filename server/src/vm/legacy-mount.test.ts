import { describe, expect, it } from 'vitest';
import { hasLegacyMount, readLegacyMount } from './legacy-mount.ts';

// Lines of /proc/self/mountinfo as a container on Unraid shows them; the fifth field is the mount point.
const ROOT = '612 540 0:52 / / rw,relatime master:301 - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/ub-test,upperdir=/var/lib/docker/overlay2/ub-test/diff';
const RUN = '640 612 0:24 /libvirt /var/run/libvirt rw,nosuid,nodev - tmpfs tmpfs rw,size=32768k,mode=755';
const DATA = '641 612 0:45 /user /mnt rw,noatime - fuse.shfs shfs rw,user_id=0,group_id=0,allow_other';
const LIBVIRT = '642 612 7:2 / /etc/libvirt rw,noatime - btrfs /dev/loop2 rw,space_cache=v2,subvolid=5,subvol=/';
const mountinfo = (...lines: string[]): string => `${lines.join('\n')}\n`;

describe('legacy mount /etc/libvirt', () => {
  it('a mountinfo line with mount point /etc/libvirt counts', () => {
    expect(hasLegacyMount(mountinfo(ROOT, RUN, LIBVIRT, DATA))).toBe(true);
    expect(hasLegacyMount(mountinfo(ROOT, RUN, DATA))).toBe(false);
    expect(hasLegacyMount('')).toBe(false);
  });

  it('/etc/libvirt-alt and /etc/libvirt/qemu do not', () => {
    const alt = LIBVIRT.replace(' /etc/libvirt ', ' /etc/libvirt-alt ');
    const below = LIBVIRT.replace(' /etc/libvirt ', ' /etc/libvirt/qemu ');
    const asRoot = '643 612 7:2 /etc/libvirt /srv rw - btrfs /dev/loop2 rw';
    const slash = LIBVIRT.replace(' /etc/libvirt ', ' /etc/libvirt/ ');
    expect(hasLegacyMount(mountinfo(ROOT, alt, below, asRoot, slash))).toBe(false);
  });

  it('reads /proc/self/mountinfo on Linux', async () => {
    expect(await readLegacyMount({ demo: false, platform: 'linux', read: async () => mountinfo(ROOT, LIBVIRT) })).toBe(true);
    expect(await readLegacyMount({ demo: false, platform: 'linux', read: async () => mountinfo(ROOT) })).toBe(false);
  });

  it('windows and demo: never', async () => {
    let reads = 0;
    const read = async (): Promise<string> => { reads += 1; return mountinfo(LIBVIRT); };
    expect(await readLegacyMount({ demo: false, platform: 'win32', read })).toBe(false);
    expect(await readLegacyMount({ demo: true, platform: 'linux', read })).toBe(false);
    expect(reads).toBe(0);
  });

  it('a read error is false and one log line without the error', async () => {
    const lines: string[] = [];
    const read = async (): Promise<string> => { throw new Error('EACCES: ub-test-fehlertext'); };
    expect(await readLegacyMount({ demo: false, platform: 'linux', read, log: (line) => lines.push(line) })).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('ub-test-fehlertext');
    expect(await readLegacyMount({ demo: false, platform: 'linux', read })).toBe(false);
  });
});
