import { describe, expect, it } from 'vitest';
import { VM_DESCRIPTION_MAX_BYTES } from '../limits.ts';
import { XmlError, child, childrenOf, parseXml } from './xml.ts';

const SECRET = 'ub-test-geheim-1';

/** The error parseXml throws for this text; fails the test when it throws none or another. */
function rejection(text: string, limits?: { maxBytes?: number; maxDepth?: number }): XmlError {
  try {
    parseXml(text, limits);
  } catch (err) {
    expect(err).toBeInstanceOf(XmlError);
    return err as XmlError;
  }
  throw new Error('parseXml accepted the text');
}

function nested(levels: number): string {
  return '<a>'.repeat(levels) + '</a>'.repeat(levels);
}

describe('parseXml', () => {
  it('reads elements, attributes in both quotes, text, the five entities and char refs, comments, the declaration', () => {
    const root = parseXml(
      "<?xml version='1.0' encoding='UTF-8'?>\n" +
        '<!-- vorne -->\n' +
        "<domain type='kvm' id=\"7\">\n" +
        '  <name>Windows &amp; Co &lt;1&gt; &quot;a&quot; &apos;b&apos;</name>\n' +
        '  <!-- mitten -->\n' +
        '  <title>&#65;&#x42;&#x1F600;</title>\n' +
        "  <disk type='file' device='disk'><source file='/mnt/user/a&amp;b.img'/><readonly/></disk>\n" +
        "  <disk type = \"block\"\n device='cdrom' ></disk >\n" +
        "  <graphics passwd='x&#9;y\ty'/>\n" +
        '</domain>\n' +
        '<!-- hinten -->\n',
    );
    expect(root.name).toBe('domain');
    expect(root.attrs).toEqual({ type: 'kvm', id: '7' });
    expect(child(root, 'name')?.text).toBe('Windows & Co <1> "a" \'b\'');
    expect(child(root, 'title')?.text).toBe('AB\u{1F600}');
    expect(child(root, 'missing')).toBeNull();
    const disks = childrenOf(root, 'disk');
    expect(disks).toHaveLength(2);
    expect(child(disks[0]!, 'source')?.attrs.file).toBe('/mnt/user/a&b.img');
    expect(child(disks[0]!, 'readonly')).toEqual({ name: 'readonly', attrs: {}, children: [], text: '' });
    expect(disks[1]!.attrs).toEqual({ type: 'block', device: 'cdrom' });
    // A literal tab in an attribute value becomes a space (XML 3.3.3); a character reference stays.
    expect(child(root, 'graphics')?.attrs.passwd).toBe('x\ty y');
    expect(root.children.map((c) => c.name)).toEqual(['name', 'title', 'disk', 'disk', 'graphics']);
    // The text of an element is its own text between its children; comments are no text.
    expect(root.text.trim()).toBe('');
  });

  it('reads a document without declaration and a byte order mark', () => {
    expect(parseXml('<a>x</a>').text).toBe('x');
    expect(parseXml('﻿<a/>').name).toBe('a');
    expect(parseXml('  \n<a/>  \n').name).toBe('a');
  });

  it('keeps the text of an element around its children together', () => {
    const root = parseXml('<a>eins<b>zwei</b>drei</a>');
    expect(root.text).toBe('einsdrei');
    expect(child(root, 'b')?.text).toBe('zwei');
  });

  it('reads names with a prefix as they are', () => {
    const root = parseXml("<domain><metadata><libosinfo:os xmlns:libosinfo='http://libosinfo.org/xmlns/libvirt/domain/1.0' id='x'/></metadata></domain>");
    expect(child(child(root, 'metadata')!, 'libosinfo:os')?.attrs.id).toBe('x');
  });

  it('reads 64 levels and exactly 1 MiB', () => {
    expect(() => parseXml(nested(64))).not.toThrow();
    const head = '<a>';
    const tail = '</a>';
    const full = head + 'x'.repeat(VM_DESCRIPTION_MAX_BYTES - head.length - tail.length) + tail;
    expect(Buffer.byteLength(full)).toBe(VM_DESCRIPTION_MAX_BYTES);
    expect(parseXml(full).text.length).toBe(VM_DESCRIPTION_MAX_BYTES - 7);
  });

  describe('rejects with a place', () => {
    it('DTD', () => {
      const err = rejection('<?xml version="1.0"?>\n<!DOCTYPE domain [<!ENTITY x "y">]>\n<domain/>');
      expect(err.at).toBe(22);
      expect(rejection('<domain><!DOCTYPE x></domain>').at).toBe(8);
    });

    it('own entity', () => {
      expect(rejection('<domain>a &geheim; b</domain>').at).toBe(10);
      expect(rejection("<domain x='&nbsp;'/>").at).toBe(11);
      expect(rejection('<domain>a & b</domain>').at).toBe(10);
      expect(rejection('<domain>&amp</domain>').at).toBe(8);
      expect(rejection('<domain>&#0;</domain>').at).toBe(8);
      expect(rejection('<domain>&#x110000;</domain>').at).toBe(8);
      expect(rejection('<domain>&#xD800;</domain>').at).toBe(8);
      expect(rejection('<domain>&#;</domain>').at).toBe(8);
      expect(rejection('<domain>&#12a;</domain>').at).toBe(8);
    });

    it('CDATA', () => {
      expect(rejection('<domain><![CDATA[x]]></domain>').at).toBe(8);
    });

    it('processing instruction after the start', () => {
      expect(rejection('<domain><?php x ?></domain>').at).toBe(8);
      expect(rejection(' <?xml version="1.0"?><domain/>').at).toBe(1);
      expect(rejection('<!-- a --><?xml version="1.0"?><domain/>').at).toBe(10);
      expect(rejection('<domain/><?x?>').at).toBe(9);
    });

    it('unclosed', () => {
      expect(rejection('<domain><name>x</name>').at).toBe(22);
      expect(rejection('<domain').at).toBe(7);
      expect(rejection("<domain a='x").at).toBe(10);
      expect(rejection('<domain><!-- x').at).toBe(8);
      expect(rejection('<?xml version="1.0"').at).toBe(0);
    });

    it('mismatched close', () => {
      expect(rejection('<domain><name>x</nam></domain>').at).toBe(15);
      expect(rejection('</domain>').at).toBe(0);
      expect(rejection('<domain></domain></domain>').at).toBe(17);
    });

    it('more than 1 MiB', () => {
      const text = '<a>' + 'x'.repeat(VM_DESCRIPTION_MAX_BYTES - 6) + '</a>';
      expect(Buffer.byteLength(text)).toBe(VM_DESCRIPTION_MAX_BYTES + 1);
      expect(rejection(text).at).toBe(VM_DESCRIPTION_MAX_BYTES);
      // Counted in bytes, not characters: 3 bytes each.
      const wide = '<a>' + '€'.repeat(VM_DESCRIPTION_MAX_BYTES / 3) + '</a>';
      expect(wide.length).toBeLessThan(VM_DESCRIPTION_MAX_BYTES);
      expect(rejection(wide).at).toBe(VM_DESCRIPTION_MAX_BYTES);
      expect(rejection('<a>xx</a>', { maxBytes: 8 }).at).toBe(8);
    });

    it('65 levels', () => {
      expect(rejection(nested(65)).at).toBe(64 * 3);
      expect(rejection(nested(3), { maxDepth: 2 }).at).toBe(6);
      expect(() => parseXml(nested(2), { maxDepth: 2 })).not.toThrow();
    });
  });

  it('rejects whatever else libvirt does not write', () => {
    const cases: [string, number][] = [
      ['', 0],
      ['   ', 3],
      ['text', 0],
      ['<a/>text', 4],
      ['<a/><b/>', 4],
      ["<a x='1' x='2'/>", 9],
      ["<a x='<'/>", 6],
      ['<a x=1/>', 5],
      ["<a x='1'y='2'/>", 8],
      ['<a x/>', 4],
      ['< a/>', 1],
      ['<1a/>', 1],
      ['<a>\u0000</a>', 3],
      ['<a>\uD800</a>', 3],
      ['<a><!-- a -- b --></a>', 3],
      ['<a><!x></a>', 3],
      ['<a></a >x</a>', 8],
      ['<a></ a>', 3],
    ];
    for (const [text, at] of cases) {
      expect({ text, at: rejection(text).at }).toEqual({ text, at });
    }
  });

  it('no error message contains a slice of the input', () => {
    const texts = [
      `<!DOCTYPE ${SECRET}><domain/>`,
      `<domain>&${SECRET};</domain>`,
      `<domain passwd='${SECRET}&${SECRET};'/>`,
      `<domain><![CDATA[${SECRET}]]></domain>`,
      `<domain><?${SECRET}?></domain>`,
      `<domain passwd='${SECRET}`,
      `<domain><${SECRET}>`,
      `<domain><secret>${SECRET}</${SECRET}></domain>`,
      `<domain passwd='${SECRET}' passwd='${SECRET}'/>`,
      `<domain>&#x${SECRET};</domain>`,
      `<domain>${SECRET}\u0001</domain>`,
      `${SECRET}<domain/>`,
      `<domain/>${SECRET}`,
      `<domain passwd='${SECRET}'>${'<a>'.repeat(70)}</domain>`,
      `<domain passwd='${SECRET}'>${'x'.repeat(100)}</domain>`,
    ];
    for (const text of texts) {
      const err = rejection(text, text.includes('x'.repeat(100)) ? { maxBytes: 64 } : undefined);
      expect(err.message).toMatch(/^XML nicht lesbar an Stelle \d+$/);
      expect(err.message).toBe(`XML nicht lesbar an Stelle ${err.at}`);
      for (const shown of [err.message, String(err), err.stack ?? '', JSON.stringify(err), JSON.stringify(Object.entries(err))]) {
        expect(shown).not.toContain(SECRET);
        expect(shown).not.toContain('ub-test');
      }
      expect(Object.keys(err).sort()).toEqual(['at', 'name']);
      expect(err.cause).toBeUndefined();
    }
  });
});

describe('child and childrenOf', () => {
  it('find only direct children by name', () => {
    const root = parseXml('<a><b n="1"><c/></b><c n="2"/><b n="3"/></a>');
    expect(child(root, 'b')?.attrs.n).toBe('1');
    expect(childrenOf(root, 'b').map((b) => b.attrs.n)).toEqual(['1', '3']);
    expect(childrenOf(root, 'c').map((c) => c.attrs.n)).toEqual(['2']);
    expect(childrenOf(root, 'd')).toEqual([]);
  });
});
