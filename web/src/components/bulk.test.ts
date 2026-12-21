import type { BulkPlan } from '@api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, bulkEntries } from '../api.ts';
import { containerItem } from '../test/docker-fixture.ts';
import { folderItem, vmItem } from '../test/overview-fixture.ts';
import { bulkDoneText, bulkEntriesOf, bulkEntryOf, kindWord, planLines, sendBulk } from './bulk.ts';

/** The sentences with the protected spaces of the sizes and speeds as plain spaces. */
const linesOf = (plan: BulkPlan): string[] => planLines(plan).map((line) => line.replace(/\u00a0/g, ' '));

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), bulkEntries: vi.fn() }));

const emptyPlan: BulkPlan = {
  fingerprint: 'f'.repeat(64), holds: [], shutdowns: [], firstUploads: [], folderUploads: [], dropped: [], firstCopies: [], skipped: [], changed: 0, unchanged: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe('which entries can be picked (E9-14)', () => {
  it('not „diese App“, not „Nicht mehr vorhanden“, not a VM made only for a while', () => {
    expect(bulkEntryOf('docker', containerItem('unraid-backup', {}, { own: true }))).toBeNull();
    expect(bulkEntryOf('docker', containerItem('Alt', {}, { state: 'gone' }))).toBeNull();
    expect(bulkEntryOf('vms', vmItem({ name: 'Weg', vm: { state: 'gone' } }))).toBeNull();
    expect(bulkEntryOf('vms', vmItem({ name: 'Kurz', vm: { persistent: false } }))).toBeNull();
    expect(bulkEntryOf('docker', containerItem('Nextcloud'))?.ref).toEqual({ kind: 'docker', name: 'Nextcloud' });
    expect(bulkEntryOf('folders', folderItem({ id: 'f1', name: 'Dokumente' }))?.ref).toEqual({ kind: 'folders', id: 'f1' });
    const vm = vmItem({ name: 'Windows 11' });
    expect(bulkEntryOf('vms', vm)?.ref).toEqual({ kind: 'vms', uuid: vm.vm!.uuid });
  });

  it('a folder inside a share is named with its share: a question about several says which „2024“ is meant', () => {
    const inside = folderItem({ id: 'f2', name: '2024', parent: { name: 'Fotos', path: '/mnt/user/Fotos', rest: 'Reisen/2024' } });
    expect(bulkEntryOf('folders', inside)?.name).toBe('Fotos/Reisen/2024');
    // A share as a whole, a container and a VM keep their own name.
    expect(bulkEntryOf('folders', folderItem({ id: 'f1', name: 'Dokumente' }))?.name).toBe('Dokumente');
    expect(bulkEntryOf('docker', containerItem('Nextcloud'))?.name).toBe('Nextcloud');
  });

  it('a container without a row is held by its name and counts with the targets the server preselected', () => {
    const entry = bulkEntryOf('docker', containerItem('Plex', { targetIds: ['t1', 't2'] }, { configured: false }));
    expect(entry).toMatchObject({ key: 'Plex', enabled: false, targetIds: ['t1', 't2'] });
    expect(bulkEntriesOf('docker', [containerItem('A'), containerItem('B', {}, { own: true })]).map((e) => e.key)).toEqual(['A']);
  });

  it('names the kinds without a number', () => {
    expect([kindWord('folders'), kindWord('docker'), kindWord('vms')]).toEqual(['Ordner', 'Container', 'VMs']);
  });
});

describe('sendBulk', () => {
  it('answers done with the response', async () => {
    vi.mocked(bulkEntries).mockResolvedValue({ changed: 2, unchanged: 0, skipped: [], working: false });
    expect(await sendBulk({ changes: [] })).toEqual({ kind: 'done', response: { changed: 2, unchanged: 0, skipped: [], working: false } });
  });

  it('turns 409 bulk_confirm into ask with the plan, and throws every other failure', async () => {
    const asked = new ApiFailure(409, 'bulk_confirm');
    asked.plan = emptyPlan;
    vi.mocked(bulkEntries).mockRejectedValueOnce(asked);
    expect(await sendBulk({ changes: [] })).toEqual({ kind: 'ask', plan: emptyPlan });
    vi.mocked(bulkEntries).mockRejectedValueOnce(new ApiFailure(500, 'internal_error'));
    await expect(sendBulk({ changes: [] })).rejects.toMatchObject({ code: 'internal_error' });
  });
});

describe('bulkDoneText', () => {
  it('says how many were changed, what was not, and that a run works', () => {
    expect(bulkDoneText({ changed: 7, unchanged: 0, skipped: [], working: false })).toBe('7 Einträge geändert.');
    expect(bulkDoneText({ changed: 1, unchanged: 0, skipped: [], working: false })).toBe('1 Eintrag geändert.');
    expect(bulkDoneText({ changed: 5, unchanged: 0, skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }], working: false })).toBe(
      '5 Einträge geändert. Nicht geändert: Sonarr (Docker antwortet gerade nicht).',
    );
    expect(bulkDoneText({ changed: 7, unchanged: 0, skipped: [], working: true })).toBe(
      '7 Einträge geändert. Ein Backup läuft gerade. Was du eingeschaltet oder dazugenommen hast, gilt ab dem nächsten Backup. Was du ausgeschaltet hast, lässt schon das laufende aus, wenn es noch nicht dran war. Einen Ordner kann das laufende Backup noch einmal in ein Ziel sichern, das du ihm weggenommen hast.',
    );
  });

  it('says „Es war schon alles so.“ when nothing changed and nothing was skipped', () => {
    expect(bulkDoneText({ changed: 0, unchanged: 4, skipped: [], working: false })).toBe('Es war schon alles so.');
    expect(bulkDoneText({ changed: 0, unchanged: 0, skipped: [{ name: 'Sonarr', reason: 'not_found' }], working: false })).toBe(
      'Nicht geändert: Sonarr (gibt es nicht mehr).',
    );
  });
});

describe('planLines', () => {
  it('holds, with the ones held with them, the first upload and what is not changed, in this order', () => {
    const lines = linesOf({
      ...emptyPlan,
      holds: [{ targetName: 'Lokale Platte', names: ['Nextcloud', 'Plex', 'Jellyfin', 'Home Assistant'], with: ['MariaDB'] }],
      firstUploads: [{ name: 'Immich', targetName: 'Storage Box', sizeBytes: 42_000_000_000, uploadLimitMbit: 10 }],
      skipped: [{ name: 'Sonarr', reason: 'docker_unreachable' }],
    });
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('Für das Backup nach Lokale Platte hält die App diese Container kurz an und startet sie danach wieder: Nextcloud, Plex, Jellyfin und Home Assistant.');
    expect(lines[1]).toBe('Mit angehalten, weil ein anderer ihn braucht: MariaDB.');
    expect(lines[2]).toMatch(/^Das erste Backup von Immich zu Storage Box hält Immich etwa \d+ Stunden an \(42 GB bei höchstens 10.Mbit\/s\)/);
    expect(lines[3]).toBe('Nicht geändert: Sonarr (Docker antwortet gerade nicht).');
  });

  it('a hold without names of its own names the ones held along in one sentence; with neither it prints nothing', () => {
    const lines = linesOf({
      ...emptyPlan,
      holds: [
        { targetName: 'Lokale Platte', names: ['Plex'], with: ['MariaDB'] },
        { targetName: 'Storage Box', names: ['Plex'], with: [] },
        { targetName: 'USB-Platte', names: [], with: ['MariaDB', 'Redis'] },
        { targetName: 'NAS', names: [], with: ['MariaDB'] },
        { targetName: 'Leer', names: [], with: [] },
      ],
    });
    expect(lines).toEqual([
      'Für das Backup nach Lokale Platte hält die App diesen Container kurz an und startet ihn danach wieder: Plex.',
      'Mit angehalten, weil ein anderer ihn braucht: MariaDB.',
      'Für das Backup nach Storage Box hält die App diesen Container kurz an und startet ihn danach wieder: Plex.',
      'Für das Backup nach USB-Platte hält die App auch diese Container an, weil ein anderer sie braucht: MariaDB und Redis.',
      'Für das Backup nach NAS hält die App auch diesen Container an, weil ein anderer ihn braucht: MariaDB.',
    ]);
    expect(lines.filter((line) => line.endsWith(': .'))).toEqual([]);
  });

  it('one VM line per VM under the sentence of the target, and the upload when the target is over the internet', () => {
    const lines = linesOf({
      ...emptyPlan,
      shutdowns: [
        { name: 'Windows 11', targetName: 'Lokale Platte', seconds: 720, remote: false, sizeBytes: null, uploadLimitMbit: null },
        { name: 'Ubuntu Server', targetName: 'Lokale Platte', seconds: 240, remote: false, sizeBytes: null, uploadLimitMbit: null },
        { name: 'Ubuntu Server', targetName: 'Storage Box', seconds: 4 * 3600, remote: true, sizeBytes: 10_000_000_000, uploadLimitMbit: 20 },
      ],
    });
    expect(lines[0]).toBe('Für das Backup nach Lokale Platte fährt die App diese VMs herunter und startet sie danach wieder: Windows 11 und Ubuntu Server.');
    expect(lines[1]).toBe('Das erste Backup zu Lokale Platte hält Windows 11 etwa 12 Minuten aus (geschätzt; genau weiß es die App nach dem ersten Mal).');
    expect(lines[2]).toContain('Ubuntu Server etwa 4 Minuten aus');
    expect(lines[3]).toBe('Für das Backup nach Storage Box fährt die App diese VM herunter und startet sie danach wieder: Ubuntu Server.');
    expect(lines[4]).toContain('Das erste Backup zu Storage Box hält Ubuntu Server');
    expect(lines[5]).toMatch(/^Zu Storage Box kommt das Hochladen dazu: 10 GB bei höchstens 20.Mbit\/s/);
    expect(lines).toHaveLength(6);
  });

  it('folders: the sum and the time with a limit, no time without a size or without any speed', () => {
    const base = { targetName: 'Storage Box', names: ['Dokumente', 'Fotos', 'Musik', 'Filme', 'Bilder'], measuredBytesPerSecond: null };
    const [withTime] = linesOf({ ...emptyPlan, folderUploads: [{ ...base, sizeBytes: 320_000_000_000, uploadLimitMbit: 10 }] });
    expect(withTime).toMatch(/^Das erste Backup lädt Dokumente, Fotos und 3 weitere zu Storage Box hoch, zusammen 320 GB\. Bei höchstens 10.Mbit\/s dauert das etwa \d+ Tage am Stück\./);
    const [noSize] = linesOf({ ...emptyPlan, folderUploads: [{ ...base, sizeBytes: null, uploadLimitMbit: 10 }] });
    expect(noSize).toContain('Wie lange es dauert, hängt an deiner Leitung.');
    const [noSpeed] = linesOf({ ...emptyPlan, folderUploads: [{ ...base, sizeBytes: 5_000_000_000, uploadLimitMbit: null }] });
    expect(noSpeed).toContain('Wie lange es dauert, hängt an deiner Leitung.');
  });

  it('a measured speed that is below the limit is named with „etwa“', () => {
    const [line] = linesOf({
      ...emptyPlan,
      folderUploads: [{ targetName: 'Storage Box', names: ['Dokumente'], sizeBytes: 1_000_000_000, uploadLimitMbit: 100, measuredBytesPerSecond: 1_250_000 }],
    });
    expect(line).toMatch(/^Das erste Backup lädt Dokumente \(1 GB\) zu Storage Box hoch\. Bei etwa 10.Mbit\/s dauert das/);
  });

  it('first copies and dropped targets, then nothing for an empty plan', () => {
    const lines = linesOf({
      ...emptyPlan,
      firstCopies: [{ targetName: 'Storage Box', names: ['Nextcloud', 'Plex'] }],
      dropped: [{ targetName: 'USB-Platte', names: ['Fotos'] }],
    });
    expect(lines).toEqual([
      'Die erste Kopie nach Storage Box lädt Nextcloud und Plex einmal ganz hoch. Sie laufen dabei weiter.',
      'USB-Platte fällt weg bei: Fotos. Die Stände bleiben dort, und du kannst sie weiter zurückholen. Die App entfernt dort keine alten Stände mehr.',
    ]);
    expect(linesOf(emptyPlan)).toEqual([]);
  });
});
