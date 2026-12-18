import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTAINER_META_MAX_BYTES } from '../limits.ts';
import {
  clearMetaRoot,
  findTemplate,
  isTmpfs,
  META_FILE,
  MetaError,
  type MetaPlace,
  metaDirOf,
  removeMeta,
  TEMPLATE_FILE,
  writeMeta,
} from './meta.ts';

const posix = process.platform !== 'win32';
const SECRET = 'ub-test-geheim-1';
const xml = (name: string, extra = '') => `<?xml version="1.0"?>\n<Container>\n  <Name>${name}</Name>\n${extra}</Container>\n`;

describe('docker meta', () => {
  let tmp: string;
  let root: string;
  let place: MetaPlace;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ub-meta-')));
    root = path.join(tmp, 'container');
    place = { root, checkTmpfs: false };
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('writes container.json byte for byte and the template, 0700/0600 (not on Windows)', async () => {
    const raw = `{"Config":{"Env":["PW=${SECRET}"]}}\n  `;
    const bytes = Buffer.from(xml('nextcloud', `<Config>${SECRET}</Config>\n`));
    const dir = await writeMeta(place, 'nextcloud', raw, { kind: 'found', bytes });
    expect(dir).toBe(path.join(root, 'nextcloud'));
    expect(fs.readFileSync(path.join(dir, META_FILE), 'utf8')).toBe(raw);
    expect(fs.readFileSync(path.join(dir, TEMPLATE_FILE)).equals(bytes)).toBe(true);
    if (posix) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, META_FILE)).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(dir, TEMPLATE_FILE)).mode & 0o777).toBe(0o600);
    }
  });

  it('writes no template when none was found and drops an old one', async () => {
    await writeMeta(place, 'a', '{}', { kind: 'found', bytes: Buffer.from('<x/>') });
    const dir = await writeMeta(place, 'a', '{"n":2}', { kind: 'none' });
    expect(fs.readdirSync(dir)).toEqual([META_FILE]);
    const dir2 = await writeMeta(place, 'b', '{}', { kind: 'not_mounted' });
    expect(fs.readdirSync(dir2)).toEqual([META_FILE]);
  });

  describe('findTemplate', () => {
    let templates: string;
    beforeEach(() => {
      templates = path.join(tmp, 'templates');
      fs.mkdirSync(templates);
    });
    const find = (name: string, max = CONTAINER_META_MAX_BYTES) => findTemplate(templates, name, max);

    it('finds my-<Name>.xml first, else the first my-*.xml whose first <Name> is the name', async () => {
      fs.writeFileSync(path.join(templates, 'my-a-wrong.xml'), xml('nextcloud', 'A'));
      fs.writeFileSync(path.join(templates, 'my-nextcloud.xml'), xml('nextcloud', 'EXACT'));
      let found = await find('nextcloud');
      expect(found.kind === 'found' && found.bytes.toString()).toContain('EXACT');

      fs.rmSync(path.join(templates, 'my-nextcloud.xml'));
      found = await find('nextcloud');
      expect(found.kind === 'found' && found.bytes.toString()).toContain('A</Container>');
    });

    it('does not count a second <Name> in the same file, nor an attribute, nor another case', async () => {
      fs.writeFileSync(path.join(templates, 'my-x.xml'), `<Container><Name>other</Name><Name>wanted</Name></Container>`);
      fs.writeFileSync(path.join(templates, 'my-y.xml'), `<Container><Config Name="wanted"/></Container>`);
      expect((await find('wanted')).kind).toBe('none');
      fs.writeFileSync(path.join(templates, 'my-z.xml'), xml('Wanted'));
      expect((await find('wanted')).kind).toBe('none');
      expect((await find('Wanted')).kind).toBe('found');
    });

    it('the first of several matching templates wins (sorted)', async () => {
      fs.writeFileSync(path.join(templates, 'my-b.xml'), xml('dup', 'SECOND'));
      fs.writeFileSync(path.join(templates, 'my-a.xml'), xml('dup', 'FIRST'));
      const found = await find('dup');
      expect(found.kind === 'found' && found.bytes.toString()).toContain('FIRST');
    });

    it('a file of exactly maxBytes is taken, one byte more is skipped, and the search goes on', async () => {
      const text = xml('edge');
      fs.writeFileSync(path.join(templates, 'my-edge.xml'), text);
      expect((await find('edge', Buffer.byteLength(text))).kind).toBe('found');
      expect((await find('edge', Buffer.byteLength(text) - 1)).kind).toBe('none');
      fs.writeFileSync(path.join(templates, 'my-zz.xml'), xml('edge'));
      fs.writeFileSync(path.join(templates, 'my-edge.xml'), text + ' '.repeat(50));
      const found = await find('edge', Buffer.byteLength(text));
      expect(found.kind).toBe('found');
    });

    it('a template that cannot be read is skipped; a folder that cannot be listed is unreadable', async () => {
      fs.mkdirSync(path.join(templates, 'my-dir.xml')); // not a regular file
      fs.writeFileSync(path.join(templates, 'my-ok.xml'), xml('ok'));
      expect((await find('ok')).kind).toBe('found');
      const aFile = path.join(tmp, 'eine-datei');
      fs.writeFileSync(aFile, '');
      expect((await findTemplate(aFile, 'ok', 100)).kind).toBe('not_mounted'); // ENOTDIR counts as missing
    });

    it('treats a template above 1 MB as none', async () => {
      fs.writeFileSync(path.join(templates, 'my-big.xml'), xml('big', 'x'.repeat(CONTAINER_META_MAX_BYTES)));
      expect((await find('big')).kind).toBe('none');
      fs.writeFileSync(path.join(templates, 'my-ok.xml'), xml('ok'));
      expect((await find('ok', 10)).kind).toBe('none');
      expect((await find('ok')).kind).toBe('found');
    });

    it('reports none without a template and not_mounted when templatesDir is missing', async () => {
      expect((await find('nichts')).kind).toBe('none');
      expect((await findTemplate(path.join(tmp, 'fehlt'), 'a', 100)).kind).toBe('not_mounted');
    });

    it('never builds a file name from a bad name', async () => {
      fs.writeFileSync(path.join(tmp, 'secret.xml'), xml('x'));
      expect((await find('../secret')).kind).toBe('none');
    });
  });

  it('refuses a name outside CONTAINER_NAME and never builds a path from it', () => {
    for (const bad of ['../x', '..', '', '.a', 'a/b', 'a\\b', '-a', 'a b']) {
      expect(() => metaDirOf(place, bad)).toThrow(MetaError);
    }
    expect(() => metaDirOf(place, '../x')).toThrowError(expect.objectContaining({ reason: 'name', message: 'name' }));
    expect(metaDirOf(place, 'a.b_c-1')).toBe(path.join(root, 'a.b_c-1'));
  });

  it('gives Nextcloud and nextcloud their own folders', async (ctx) => {
    if (!posix) return ctx.skip();
    const a = await writeMeta(place, 'Nextcloud', 'A', { kind: 'none' });
    const b = await writeMeta(place, 'nextcloud', 'B', { kind: 'none' });
    expect(a).not.toBe(b);
    expect(fs.readFileSync(path.join(a, META_FILE), 'utf8')).toBe('A');
    expect(fs.readFileSync(path.join(b, META_FILE), 'utf8')).toBe('B');
  });

  it('refuses to write when the root is no tmpfs', async (ctx) => {
    if (!posix || (await isTmpfs(os.tmpdir()))) return ctx.skip();
    await expect(writeMeta({ root, checkTmpfs: true }, 'a', SECRET, { kind: 'none' })).rejects.toMatchObject({
      reason: 'not_tmpfs',
    });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('isTmpfs is true on Windows and answers for a real folder elsewhere', async () => {
    expect(typeof (await isTmpfs(tmp))).toBe('boolean');
    if (!posix) expect(await isTmpfs(tmp)).toBe(true);
  });

  it('removeMeta never throws and leaves no file', async () => {
    const dir = await writeMeta(place, 'a', SECRET, { kind: 'found', bytes: Buffer.from(SECRET) });
    await removeMeta(place, 'a');
    expect(fs.existsSync(dir)).toBe(false);
    await removeMeta(place, 'a'); // already gone
    const lines: string[] = [];
    await removeMeta(place, '../x', (l) => lines.push(l)); // bad name
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('x');
    await expect(removeMeta(place, 'a', () => { throw new Error('log broke'); })).resolves.toBeUndefined();
    await expect(removeMeta(place, '../x', () => { throw new Error('log broke'); })).resolves.toBeUndefined();
  });

  it('writeMeta starts from a fresh folder (nothing that lay there stays)', async () => {
    const dir = await writeMeta(place, 'a', '{}', { kind: 'none' });
    fs.writeFileSync(path.join(dir, 'fremd.txt'), 'x');
    await writeMeta(place, 'a', '{"n":2}', { kind: 'none' });
    expect(fs.readdirSync(dir)).toEqual([META_FILE]);
  });

  it('clearMetaRoot goes on after one failing entry', async (ctx) => {
    if (!posix || process.getuid?.() === 0) return ctx.skip();
    await writeMeta(place, 'a', SECRET, { kind: 'none' });
    await writeMeta(place, 'b', SECRET, { kind: 'none' });
    fs.chmodSync(path.join(root, 'a'), 0o500);
    const lines: string[] = [];
    try {
      await clearMetaRoot(root, (l) => lines.push(l));
    } finally {
      fs.chmodSync(path.join(root, 'a'), 0o700);
    }
    expect(fs.existsSync(path.join(root, 'b'))).toBe(false);
    expect(lines).toHaveLength(1);
  });

  it('clearMetaRoot empties the root', async () => {
    await writeMeta(place, 'a', SECRET, { kind: 'found', bytes: Buffer.from(SECRET) });
    await writeMeta(place, 'b', SECRET, { kind: 'none' });
    await clearMetaRoot(tmp);
    expect(fs.readdirSync(tmp)).toEqual([]);
    await clearMetaRoot(path.join(tmp, 'gibt-es-nicht'));
  });

  it('no error message carries the content', async () => {
    // The root lies below a file, so nothing can be written there.
    const blocker = path.join(tmp, 'datei');
    fs.writeFileSync(blocker, '');
    const bad: MetaPlace = { root: path.join(blocker, 'container'), checkTmpfs: false };
    const secretRaw = `{"Env":["PW=${SECRET}"]}`;
    const err = await writeMeta(bad, 'a', secretRaw, { kind: 'found', bytes: Buffer.from(SECRET) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaError);
    const e = err as MetaError;
    expect(e.reason).toBe('write_failed');
    expect(e.message).toBe('write_failed');
    expect(JSON.stringify([e.message, e.stack, e.cause])).not.toContain(SECRET);
  });

  it('a failed write leaves nothing behind (a template that cannot be written)', async () => {
    const bad = { kind: 'found', bytes: 42 } as unknown as Parameters<typeof writeMeta>[3];
    await expect(writeMeta(place, 'a', SECRET, bad)).rejects.toMatchObject({ reason: 'write_failed' });
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false);
  });
});
