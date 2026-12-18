import { describe, expect, it } from 'vitest';
import { emergencyFile } from './emergency-file.ts';
import { TEST_CLIENT } from './rclone/test-google.test-helper.ts';
import type { Target } from './store/targets.ts';

const NOW = new Date('2026-12-01T10:00:00.000Z');
const HOST_LINE = '[u123456.your-storagebox.de]:23 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKxj4EpgfnS+2b3C4/I6RCmu3udIuJYDfOJ6BnJDMODh';

function target(over: Partial<Target> & Pick<Target, 'id' | 'name' | 'kind' | 'repoId'>): Target {
  return {
    location: `${over.kind}:${over.id}`, createdAt: '2026-01-01T00:00:00.000Z', usedBytes: null, lastPrunedAt: null,
    expectedStates: null, settings: {}, chunkerFrom: null, uploadLimitMbit: null, ...over,
  } as Target;
}

describe('emergencyFile', () => {
  it('names every target with its repoId and the host keys of a target over the internet', async () => {
    const local = target({ id: 'l1', name: 'Lokale Platte', kind: 'local', repoId: '4f'.repeat(32), location: '/mnt/user/backup' });
    const usb = target({ id: 'u1', name: 'USB', kind: 'usb', repoId: 'ab'.repeat(32), location: '/mnt/disks/usb/b' });
    const box = target({
      id: 'b1', name: 'Storage Box', kind: 'storagebox', repoId: '9d'.repeat(32),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    const sftp = target({
      id: 's1', name: 'Mein Server', kind: 'sftp', repoId: 'cd'.repeat(32),
      settings: { host: 'sftp.example.org', port: 2222, user: 'sicher', path: 'a/b', auth: 'password' },
    });
    const asked: string[] = [];
    const file = await emergencyFile([local, usb, box, sftp], (id) => {
      asked.push(id);
      return id === 'b1' ? [HOST_LINE] : [];
    }, '0.1.0', NOW);
    expect(file).toEqual({
      format: 'unraid-backup-notfall', version: 1, createdAt: '2026-12-01T10:00:00.000Z', appVersion: '0.1.0',
      targets: [
        { name: 'Lokale Platte', kind: 'local', repoId: '4f'.repeat(32), path: '/mnt/user/backup' },
        { name: 'USB', kind: 'usb', repoId: 'ab'.repeat(32), path: '/mnt/disks/usb/b' },
        {
          name: 'Storage Box', kind: 'storagebox', repoId: '9d'.repeat(32), path: 'unraid-backup',
          host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', knownHosts: [HOST_LINE],
        },
        {
          name: 'Mein Server', kind: 'sftp', repoId: 'cd'.repeat(32), path: 'a/b',
          host: 'sftp.example.org', port: 2222, user: 'sicher', knownHosts: [],
        },
      ],
    });
    // Targets on a path are not asked for host keys.
    expect(asked).toEqual(['b1', 's1']);
  });

  it('gives up when the host keys of a target cannot be had, and never a file without them', async () => {
    const box = target({
      id: 'b1', name: 'Box', kind: 'storagebox', repoId: '9d'.repeat(32),
      settings: { host: 'h', port: 23, user: 'u', path: 'p', auth: 'key' },
    });
    await expect(emergencyFile([box], () => Promise.reject(new Error('x')), '0.1.0', NOW)).rejects.toThrow('x');
  });

  it('writes name, kind, repoId and path of a OneDrive target, nothing of its config file', async () => {
    const drive = target({
      id: 'o1', name: 'OneDrive', kind: 'onedrive', repoId: 'ef'.repeat(32),
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    const asked: string[] = [];
    const file = await emergencyFile([drive], (id) => {
      asked.push(id);
      return ['darf-nicht-gefragt-werden'];
    }, '0.1.0', NOW);
    expect(file.targets).toEqual([{ name: 'OneDrive', kind: 'onedrive', repoId: 'ef'.repeat(32), path: 'Unraid-Backup' }]);
    const json = JSON.stringify(file);
    expect(json).not.toContain('token');
    expect(json).not.toContain('abc123');
    expect(json).not.toContain('personal');
    // No host keys: the program reaches OneDrive with the sign-in its owner makes there.
    expect(asked).toEqual([]);
  });

  it('writes name, kind, repoId, path, clientId and clientSecret of a Google Drive target, nothing of its config file', async () => {
    const google = target({ id: 'g1', name: 'Google Drive', kind: 'gdrive', repoId: '0a'.repeat(32), settings: { path: 'Unraid-Backup' } });
    const asked: string[] = [];
    const file = await emergencyFile([google], (id) => {
      asked.push(id);
      return ['darf-nicht-gefragt-werden'];
    }, '0.1.0', NOW, TEST_CLIENT);
    // The access at Google the program needs to sign in (Spec G18), in this order; the client secret is the one secret.
    expect(file.targets).toEqual([{
      name: 'Google Drive', kind: 'gdrive', repoId: '0a'.repeat(32), path: 'Unraid-Backup',
      clientId: TEST_CLIENT.clientId, clientSecret: TEST_CLIENT.clientSecret,
    }]);
    expect(Object.keys(file.targets[0]!)).toEqual(['name', 'kind', 'repoId', 'path', 'clientId', 'clientSecret']);
    // Never a sign-in: nothing of the target's config file.
    const json = JSON.stringify(file);
    for (const word of ['token', 'access_token', 'refresh_token', 'R0', 'A0', 'darf-nicht']) expect(json, word).not.toContain(word);
    expect(asked).toEqual([]);

    // Without a stored client: without both fields.
    expect((await emergencyFile([google], () => [], '0.1.0', NOW)).targets).toEqual([
      { name: 'Google Drive', kind: 'gdrive', repoId: '0a'.repeat(32), path: 'Unraid-Backup' },
    ]);
    expect((await emergencyFile([google], () => [], '0.1.0', NOW, null)).targets[0]).not.toHaveProperty('clientSecret');

    // The client goes to a Google Drive target only.
    const drive = target({
      id: 'o1', name: 'OneDrive', kind: 'onedrive', repoId: 'ef'.repeat(32),
      settings: { path: 'Unraid-Backup', driveId: 'abc123', driveType: 'personal' },
    });
    const local = target({ id: 'l1', name: 'Lokale Platte', kind: 'local', repoId: '4f'.repeat(32), location: '/mnt/user/backup' });
    const box = target({
      id: 'b1', name: 'Storage Box', kind: 'storagebox', repoId: '9d'.repeat(32),
      settings: { host: 'u123456.your-storagebox.de', port: 23, user: 'u123456-sub1', path: 'unraid-backup', auth: 'key' },
    });
    const mixed = await emergencyFile([local, drive, box, google], (id) => (id === 'b1' ? [HOST_LINE] : []), '0.1.0', NOW, TEST_CLIENT);
    expect(mixed.targets.slice(0, 3)).toEqual((await emergencyFile([local, drive, box], () => [HOST_LINE], '0.1.0', NOW)).targets);
    expect(mixed.targets.filter((entry) => entry.clientSecret !== undefined).map((entry) => entry.name)).toEqual(['Google Drive']);
  });

  it('keeps the order of the targets it is given', async () => {
    const a = target({ id: 'a', name: 'B', kind: 'local', repoId: '1'.repeat(64), location: '/b' });
    const b = target({ id: 'b', name: 'A', kind: 'local', repoId: '2'.repeat(64), location: '/a' });
    expect((await emergencyFile([a, b], () => [], 'x', NOW)).targets.map((x) => x.name)).toEqual(['B', 'A']);
  });
});
