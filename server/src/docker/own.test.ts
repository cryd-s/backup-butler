import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { explainOwnLookup, findOwnId, ownIdFromHostname, ownIdFromMountinfo } from './own.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const ID_A = '0123456789abcdef'.repeat(4);
const ID_B = 'fedcba9876543210'.repeat(4);

describe('ownIdFromMountinfo', () => {
  it('reads the id with overlay2', () => expect(ownIdFromMountinfo(fixture('mountinfo-overlay2.txt'))).toBe(ID_A));
  it('reads the id with btrfs', () => expect(ownIdFromMountinfo(fixture('mountinfo-btrfs.txt'))).toBe(ID_B));
  it('finds none without a containers path', () => expect(ownIdFromMountinfo(fixture('mountinfo-none.txt'))).toBeNull());
  it('ignores other mounts that name a container', () => {
    expect(ownIdFromMountinfo(`1 2 0:1 /docker/containers/${ID_A}/hosts /etc/hosts rw - xfs /dev/x rw\n`)).toBeNull();
  });
});

describe('ownIdFromHostname', () => {
  it('takes the one id that starts with the short form', () => {
    expect(ownIdFromHostname('0123456789ab', [ID_A, ID_B])).toBe(ID_A);
  });
  it('is null with two hits', () => {
    expect(ownIdFromHostname('0123456789ab', [ID_A, `0123456789ab${'f'.repeat(52)}`])).toBeNull();
  });
  it('is null for 13 characters, none, a non-hex name and no hit', () => {
    expect(ownIdFromHostname('0123456789abc', [ID_A])).toBeNull();
    expect(ownIdFromHostname(undefined, [ID_A])).toBeNull();
    expect(ownIdFromHostname('my-server-01', [ID_A])).toBeNull();
    expect(ownIdFromHostname('aaaaaaaaaaaa', [ID_A])).toBeNull();
  });
});

describe('explainOwnLookup', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ub-own-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('says that mountinfo could not be read, and what HOSTNAME is', async () => {
    const line = await explainOwnLookup({ mountinfoPath: path.join(dir, 'missing'), hostname: 'fedcba987654', ids: [ID_A, ID_B] });
    expect(line).toContain('mountinfo ließ sich nicht lesen');
    expect(line).toContain('HOSTNAME sieht aus wie die kurze Kennung fedcba987654 und passt zu 1 der 2 aufgelisteten Container');
  });

  it('says that the id of mountinfo is not among the listed containers, with 12 characters only', async () => {
    const file = path.join(dir, 'mountinfo');
    await writeFile(file, fixture('mountinfo-overlay2.txt'));
    const line = await explainOwnLookup({ mountinfoPath: file, hostname: 'unraid-backup', ids: [ID_B] });
    expect(line).toContain('Zeile für /etc/hostname mit der Kennung 0123456789ab, sie steht nicht unter den 1 aufgelisteten Containern');
    expect(line).toContain('HOSTNAME sieht nicht aus wie eine kurze Kennung');
    expect(line).not.toContain(ID_A);
    expect(line).not.toContain(file);
    expect(line).not.toContain('unraid-backup');
  });

  it('says that mountinfo holds no line for /etc/hostname', async () => {
    const file = path.join(dir, 'mountinfo');
    await writeFile(file, fixture('mountinfo-none.txt'));
    expect(await explainOwnLookup({ mountinfoPath: file, hostname: undefined, ids: [ID_A] })).toContain('mountinfo gelesen, aber ohne Zeile für /etc/hostname');
  });
});

describe('findOwnId', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ub-own-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const write = async (text: string) => {
    const file = path.join(dir, 'mountinfo');
    await writeFile(file, text);
    return file;
  };

  it('takes mountinfo before HOSTNAME', async () => {
    const file = await write(fixture('mountinfo-overlay2.txt'));
    expect(await findOwnId({ mountinfoPath: file, hostname: 'fedcba987654', ids: [ID_A, ID_B] })).toBe(ID_A);
  });

  it('falls back to HOSTNAME when mountinfo has none or cannot be read', async () => {
    const file = await write(fixture('mountinfo-none.txt'));
    expect(await findOwnId({ mountinfoPath: file, hostname: 'fedcba987654', ids: [ID_A, ID_B] })).toBe(ID_B);
    expect(await findOwnId({ mountinfoPath: path.join(dir, 'missing'), hostname: '0123456789ab', ids: [ID_A] })).toBe(ID_A);
  });

  it('takes only an id that is in the list', async () => {
    const file = await write(fixture('mountinfo-overlay2.txt'));
    expect(await findOwnId({ mountinfoPath: file, hostname: undefined, ids: [ID_B] })).toBeNull();
  });
});
