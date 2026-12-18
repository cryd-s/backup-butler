import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { QCOW2_CHAIN_MAX, QCOW2_HEADER_READ_BYTES } from '../limits.ts';
import { ChainError, chainOf, readQcow2Head } from './qcow2.ts';
import { qcow2Header } from './qcow2.test-helper.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'qcow2');
const DIR = '/mnt/user/domains/Test VM';

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

interface InfoEntry {
  filename: string;
  format: string;
  'virtual-size': number;
  'backing-filename'?: string;
  'backing-filename-format'?: string;
}

function info(name: string): InfoEntry[] {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.info.json`), 'utf8')) as InfoEntry[];
}

/** Reads `<DIR>/<file>` from the fixtures; anything else is missing. */
async function readFixture(path: string): Promise<Uint8Array> {
  if (!path.startsWith(`${DIR}/`)) throw new Error(`unknown path ${path}`);
  return fixture(path.slice(DIR.length + 1));
}

function readMap(files: Record<string, Uint8Array>): (path: string) => Promise<Uint8Array> {
  return async (path) => {
    const bytes = files[path];
    if (!bytes) throw new Error(`unknown path ${path}`);
    return bytes;
  };
}

async function reasonOf(promise: Promise<unknown>): Promise<ChainError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ChainError);
    return err as ChainError;
  }
  throw new Error('no error');
}

describe('readQcow2Head of the examples from qemu-img', () => {
  for (const name of ['v3-empty', 'v2-empty', 'base', 'over-rel', 'over-abs']) {
    it(`${name}: head against ${name}.info.json`, () => {
      const head = readQcow2Head(fixture(`${name}.qcow2`));
      const top = info(name)[0]!;
      expect(head).not.toBeNull();
      expect(head!.virtualBytes).toBe(top['virtual-size']);
      expect(head!.backingFormat).toBe(top['backing-filename-format'] ?? null);
      if (name !== 'over-abs') expect(head!.backing).toBe(top['backing-filename'] ?? null);
      expect(head!.externalData).toBe(false);
    });
  }

  it('v2 and v3', () => {
    expect(readQcow2Head(fixture('v3-empty.qcow2'))).toEqual({
      version: 3, virtualBytes: 1_048_576, backing: null, backingFormat: null, externalData: false,
    });
    expect(readQcow2Head(fixture('v2-empty.qcow2'))).toEqual({
      version: 2, virtualBytes: 1_048_576, backing: null, backingFormat: null, externalData: false,
    });
    expect(info('v2-empty')[0]!.format).toBe('qcow2');
  });

  it('raw has no head', () => {
    expect(readQcow2Head(fixture('base.raw'))).toBeNull();
    expect(readQcow2Head(new Uint8Array(0))).toBeNull();
    expect(readQcow2Head(new Uint8Array([0x51, 0x46, 0x49]))).toBeNull();
  });

  it('absolute backing kept as written', () => {
    expect(readQcow2Head(fixture('over-abs.qcow2'))!.backing).toBe('/mnt/user/domains/Test VM/base.qcow2');
  });

  it('external data file is refused', async () => {
    expect(readQcow2Head(fixture('ext-data.qcow2'))!.externalData).toBe(true);
    expect(readQcow2Head(qcow2Header({ externalDataBit: true }))!.externalData).toBe(true);
    expect(readQcow2Head(qcow2Header({ externalDataExtension: true }))!.externalData).toBe(true);
    const reason = await reasonOf(chainOf(`${DIR}/ext-data.qcow2`, 'qcow2', readFixture));
    expect(reason.reason).toBe('external_data');
    expect(reason.path).toBe(`${DIR}/ext-data.qcow2`);
  });

  it('json: and :// are remote_backing', async () => {
    for (const backing of ['json:{"file":{"driver":"nbd"}}', 'nbd://192.168.1.20/disk', 'https://example.test/a.qcow2']) {
      const bytes = qcow2Header({ backing });
      expect(() => readQcow2Head(bytes)).toThrowError(ChainError);
      const err = await reasonOf(chainOf(`${DIR}/a.qcow2`, 'qcow2', readMap({ [`${DIR}/a.qcow2`]: bytes })));
      expect(err.reason).toBe('remote_backing');
      expect(err.path).toBe(`${DIR}/a.qcow2`);
      expect(err.message).not.toContain('192.168');
    }
  });

  it('wrong versions and short heads are bad_header', () => {
    expect(() => readQcow2Head(qcow2Header({ version: 4 }))).toThrowError(ChainError);
    expect(() => readQcow2Head(qcow2Header({ version: 1 }))).toThrowError(ChainError);
    const short = qcow2Header().subarray(0, 40);
    expect(() => readQcow2Head(short)).toThrowError(ChainError);
  });

  it('offset beyond the read bytes is bad_header', () => {
    const past = qcow2Header({ backing: 'x.qcow2', backingOffset: QCOW2_HEADER_READ_BYTES + 10, length: QCOW2_HEADER_READ_BYTES * 2 });
    try {
      readQcow2Head(past);
      throw new Error('no error');
    } catch (err) {
      expect((err as ChainError).reason).toBe('bad_header');
    }
    const edge = qcow2Header({ backing: 'x.qcow2', backingOffset: QCOW2_HEADER_READ_BYTES - 3, length: QCOW2_HEADER_READ_BYTES * 2 });
    expect(() => readQcow2Head(edge)).toThrowError(ChainError);
    const big = qcow2Header({ backing: 'x.qcow2', backingSize: 1024 });
    expect(() => readQcow2Head(big)).toThrowError(ChainError);
  });

  it('size 0 is no backing', () => {
    const bytes = qcow2Header({ backing: 'x.qcow2', backingSize: 0 });
    expect(readQcow2Head(bytes)!.backing).toBeNull();
    expect(readQcow2Head(qcow2Header({ backing: 'x.qcow2', backingSize: 0, backingOffset: 999_999 }))!.backing).toBeNull();
  });

  it('reads at most QCOW2_HEADER_READ_BYTES', () => {
    const bytes = qcow2Header({ backing: 'x.qcow2', length: QCOW2_HEADER_READ_BYTES * 2 });
    expect(readQcow2Head(bytes)!.backing).toBe('x.qcow2');
  });
});

describe('chainOf', () => {
  it('v3-empty: one link', async () => {
    expect(await chainOf(`${DIR}/v3-empty.qcow2`, 'qcow2', readFixture)).toEqual([
      { path: `${DIR}/v3-empty.qcow2`, format: 'qcow2', virtualBytes: info('v3-empty')[0]!['virtual-size'] },
    ]);
  });

  it('raw has no chain and is not read', async () => {
    const read = async (): Promise<Uint8Array> => {
      throw new Error('must not be read');
    };
    expect(await chainOf(`${DIR}/vdisk1.img`, 'raw', read)).toEqual([{ path: `${DIR}/vdisk1.img`, format: 'raw', virtualBytes: null }]);
  });

  it('relative backing is relative to the naming file', async () => {
    const chain = await chainOf(`${DIR}/over-rel.qcow2`, 'qcow2', readFixture);
    const expected = info('over-rel');
    expect(chain.map((l) => l.path)).toEqual([`${DIR}/over-rel.qcow2`, `${DIR}/base.raw`]);
    expect(chain.map((l) => l.format)).toEqual(['qcow2', 'raw']);
    expect(chain[0]!.virtualBytes).toBe(expected[0]!['virtual-size']);
    expect(expected[0]!['backing-filename']).toBe('base.raw');
    expect(expected[1]!.format).toBe('raw');

    const nested = qcow2Header({ backing: '../base/disk.qcow2', backingFormat: 'qcow2' });
    const base = qcow2Header();
    const files = { '/a/top/t.qcow2': nested, '/a/base/disk.qcow2': base };
    expect((await chainOf('/a/top/t.qcow2', 'qcow2', readMap(files))).map((l) => l.path)).toEqual(['/a/top/t.qcow2', '/a/base/disk.qcow2']);
  });

  it('absolute backing kept as written', async () => {
    const chain = await chainOf(`${DIR}/over-abs.qcow2`, 'qcow2', readFixture);
    expect(chain.map((l) => l.path)).toEqual([`${DIR}/over-abs.qcow2`, `${DIR}/base.qcow2`]);
    expect(chain[1]!.virtualBytes).toBe(info('over-abs')[1]!['virtual-size']);
    // The name has a blank in it and is not changed.
    const other = { '/x/top.qcow2': qcow2Header({ backing: '/mnt/user/domains/Test VM/base.qcow2', backingFormat: 'qcow2' }) };
    const files = { ...other, [`${DIR}/base.qcow2`]: fixture('base.qcow2') };
    expect((await chainOf('/x/top.qcow2', 'qcow2', readMap(files))).map((l) => l.path)).toEqual(['/x/top.qcow2', `${DIR}/base.qcow2`]);
  });

  it('format from the extension, else by magic', async () => {
    // With the extension 'raw', the base is not read as qcow2 even if its bytes look like one.
    const files = {
      '/d/top.qcow2': qcow2Header({ backing: 'b.img', backingFormat: 'raw' }),
      '/d/b.img': qcow2Header(),
    };
    expect((await chainOf('/d/top.qcow2', 'qcow2', readMap(files))).map((l) => l.format)).toEqual(['qcow2', 'raw']);

    // Without the extension (qemu-img 11 always writes one): by the magic.
    const noFormat = { '/d/top.qcow2': qcow2Header({ backing: 'b.img' }), '/d/b.img': qcow2Header() };
    expect((await chainOf('/d/top.qcow2', 'qcow2', readMap(noFormat))).map((l) => l.format)).toEqual(['qcow2', 'qcow2']);
    const noMagic = { '/d/top.qcow2': qcow2Header({ backing: 'b.img' }), '/d/b.img': new Uint8Array(4096) };
    expect((await chainOf('/d/top.qcow2', 'qcow2', readMap(noMagic))).map((l) => l.format)).toEqual(['qcow2', 'raw']);
  });

  it('a top file without the magic is not_qcow2', async () => {
    const err = await reasonOf(chainOf('/d/a.qcow2', 'qcow2', readMap({ '/d/a.qcow2': new Uint8Array(4096) })));
    expect(err.reason).toBe('not_qcow2');
    expect(err.path).toBe('/d/a.qcow2');
  });

  it('a base in another format is not_qcow2', async () => {
    const files = { '/d/a.qcow2': qcow2Header({ backing: 'b.vmdk', backingFormat: 'vmdk' }) };
    expect((await reasonOf(chainOf('/d/a.qcow2', 'qcow2', readMap(files)))).reason).toBe('not_qcow2');
  });

  it('loop of two', async () => {
    const files = {
      '/d/a.qcow2': qcow2Header({ backing: 'b.qcow2', backingFormat: 'qcow2' }),
      '/d/b.qcow2': qcow2Header({ backing: 'a.qcow2', backingFormat: 'qcow2' }),
    };
    const err = await reasonOf(chainOf('/d/a.qcow2', 'qcow2', readMap(files)));
    expect(err.reason).toBe('loop');
    expect(err.path).toBe('/d/a.qcow2');
  });

  it('65 links is too_long', async () => {
    const files: Record<string, Uint8Array> = {};
    const build = (count: number): void => {
      for (let i = 0; i < count; i++) {
        files[`/d/l${i}.qcow2`] =
          i === count - 1 ? qcow2Header() : qcow2Header({ backing: `l${i + 1}.qcow2`, backingFormat: 'qcow2' });
      }
    };
    build(QCOW2_CHAIN_MAX);
    expect(await chainOf('/d/l0.qcow2', 'qcow2', readMap(files))).toHaveLength(QCOW2_CHAIN_MAX);
    build(QCOW2_CHAIN_MAX + 1);
    expect((await reasonOf(chainOf('/d/l0.qcow2', 'qcow2', readMap(files)))).reason).toBe('too_long');
    expect(await chainOf('/d/l0.qcow2', 'qcow2', readMap(files), 65)).toHaveLength(65);
  });

  it('a bad head names the file that has it', async () => {
    const files = {
      '/d/a.qcow2': qcow2Header({ backing: 'b.qcow2', backingFormat: 'qcow2' }),
      '/d/b.qcow2': qcow2Header({ version: 9 }),
    };
    const err = await reasonOf(chainOf('/d/a.qcow2', 'qcow2', readMap(files)));
    expect(err.reason).toBe('bad_header');
    expect(err.path).toBe('/d/b.qcow2');
  });
});
