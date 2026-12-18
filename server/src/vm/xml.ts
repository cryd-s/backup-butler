// A small XML reader for the descriptions libvirt writes (design 2, VD3). It knows exactly what libvirt writes:
// elements, attributes in single or double quotes, text, the five named entities and character references,
// comments, the XML declaration at the very start. Everything else (DTD, own entities, CDATA, processing
// instructions after the start, unclosed or mismatched elements, more than 1 MiB, more than 64 levels) is refused.
// A description carries passwords (`passwd`, `secret`, `passphrase`): an error names a place as a number, never a
// slice of the input, and nothing else of the input reaches a thrown value.
import { VM_DESCRIPTION_MAX_BYTES, VM_DESCRIPTION_MAX_DEPTH } from '../limits.ts';

export interface XmlElement {
  name: string;
  attrs: Readonly<Record<string, string>>;
  children: XmlElement[];
  /** The element's own character data (between its children), decoded; comments are no text. */
  text: string;
}

/** message `XML nicht lesbar an Stelle <at>`; nie ein Ausschnitt. `at` counts characters of the text from 0. */
export class XmlError extends Error {
  readonly at: number;

  constructor(at: number) {
    super(`XML nicht lesbar an Stelle ${at}`);
    this.name = 'XmlError';
    this.at = at;
  }
}

/** A name of an element or attribute as libvirt writes it (ASCII, a prefix with a colon allowed). */
const NAME = /[A-Za-z_][A-Za-z0-9._:-]*/y;
/** Characters XML does not allow anywhere, and halves of a surrogate pair without the other half. */
const FORBIDDEN_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const NAMED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isXmlChar(cp: number): boolean {
  return cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
}

function byteLengthAbove(text: string, max: number): boolean {
  // Every character is at least one byte in UTF-8; only a short enough text needs counting.
  return text.length > max || Buffer.byteLength(text, 'utf8') > max;
}

/** The text between start and end with its references decoded; in an attribute, a literal tab or line end is a space. */
function decode(text: string, start: number, end: number, inAttribute: boolean): string {
  const plain = (s: string) => (inAttribute ? s.replace(/[\t\n\r]/g, ' ') : s);
  let out = '';
  let i = start;
  for (;;) {
    const amp = text.indexOf('&', i);
    if (amp < 0 || amp >= end) return out + plain(text.slice(i, end));
    out += plain(text.slice(i, amp));
    const semi = text.indexOf(';', amp + 1);
    if (semi < 0 || semi >= end) throw new XmlError(amp);
    const ref = text.slice(amp + 1, semi);
    const named = Object.hasOwn(NAMED, ref) ? NAMED[ref] : undefined;
    if (named !== undefined) {
      out += named;
    } else if (/^#[0-9]{1,7}$/.test(ref) || /^#x[0-9A-Fa-f]{1,6}$/.test(ref)) {
      const cp = ref[1] === 'x' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      if (!isXmlChar(cp)) throw new XmlError(amp);
      out += String.fromCodePoint(cp);
    } else {
      throw new XmlError(amp);
    }
    i = semi + 1;
  }
}

interface Frame { el: XmlElement; text: string[] }

function parse(text: string, maxBytes: number, maxDepth: number): XmlElement {
  if (byteLengthAbove(text, maxBytes)) throw new XmlError(maxBytes);
  const forbidden = FORBIDDEN_CHAR.exec(text);
  if (forbidden !== null) throw new XmlError(forbidden.index);

  const length = text.length;
  const skipSpaces = (from: number) => {
    let p = from;
    while (p < length && isSpace(text.charCodeAt(p))) p++;
    return p;
  };

  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // The declaration, only at the very start.
  if (text.startsWith('<?xml', pos) && isSpace(text.charCodeAt(pos + 5))) {
    const end = text.indexOf('?>', pos + 5);
    if (end < 0) throw new XmlError(pos);
    pos = end + 2;
  }

  const stack: Frame[] = [];
  let root: XmlElement | null = null;

  while (pos < length) {
    const lt = text.indexOf('<', pos);
    const stop = lt < 0 ? length : lt;
    if (stop > pos) {
      const top = stack.at(-1);
      if (top === undefined) {
        // Outside the root only white space.
        const first = skipSpaces(pos);
        if (first < stop) throw new XmlError(first);
      } else {
        top.text.push(decode(text, pos, stop, false));
      }
    }
    if (lt < 0) break;
    pos = lt;

    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end < 0) throw new XmlError(pos);
      const body = text.slice(pos + 4, end);
      if (body.includes('--') || body.endsWith('-')) throw new XmlError(pos);
      pos = end + 3;
      continue;
    }
    // DTD, CDATA, a processing instruction after the start, anything else after `<!`.
    if (text.startsWith('<!', pos) || text.startsWith('<?', pos)) throw new XmlError(pos);

    if (text.startsWith('</', pos)) {
      const frame = stack.pop();
      if (frame === undefined) throw new XmlError(pos);
      NAME.lastIndex = pos + 2;
      const name = NAME.exec(text);
      if (name === null || name[0] !== frame.el.name) throw new XmlError(pos);
      const close = skipSpaces(NAME.lastIndex);
      if (text.charCodeAt(close) !== 0x3e /* > */) throw new XmlError(pos);
      frame.el.text = frame.text.join('');
      pos = close + 1;
      continue;
    }

    // A start tag.
    if (stack.length === 0 && root !== null) throw new XmlError(pos);
    if (stack.length + 1 > maxDepth) throw new XmlError(pos);
    NAME.lastIndex = pos + 1;
    const name = NAME.exec(text);
    if (name === null) throw new XmlError(pos + 1);
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let p = NAME.lastIndex;
    let selfClosing: boolean;
    for (;;) {
      const q = skipSpaces(p);
      if (q >= length) throw new XmlError(length);
      if (text.charCodeAt(q) === 0x3e /* > */) { selfClosing = false; p = q + 1; break; }
      if (text.startsWith('/>', q)) { selfClosing = true; p = q + 2; break; }
      if (q === p) throw new XmlError(q);
      NAME.lastIndex = q;
      const attr = NAME.exec(text);
      if (attr === null) throw new XmlError(q);
      if (Object.hasOwn(attrs, attr[0])) throw new XmlError(q);
      let r = skipSpaces(NAME.lastIndex);
      if (r >= length) throw new XmlError(length);
      if (text.charCodeAt(r) !== 0x3d /* = */) throw new XmlError(r);
      r = skipSpaces(r + 1);
      if (r >= length) throw new XmlError(length);
      const quote = text[r];
      if (quote !== '"' && quote !== "'") throw new XmlError(r);
      const end = text.indexOf(quote, r + 1);
      if (end < 0) throw new XmlError(r);
      const inner = text.slice(r + 1, end).indexOf('<');
      if (inner >= 0) throw new XmlError(r + 1 + inner);
      attrs[attr[0]] = decode(text, r + 1, end, true);
      p = end + 1;
    }

    const el: XmlElement = { name: name[0], attrs, children: [], text: '' };
    const parent = stack.at(-1);
    if (parent === undefined) root = el;
    else parent.el.children.push(el);
    if (!selfClosing) stack.push({ el, text: [] });
    pos = p;
  }

  if (stack.length > 0 || root === null) throw new XmlError(length);
  return root;
}

/** Reads a description; throws XmlError for everything the reader does not know. Defaults: 1 MiB, 64 levels. */
export function parseXml(text: string, limits?: { maxBytes?: number; maxDepth?: number }): XmlElement {
  const maxBytes = limits?.maxBytes ?? VM_DESCRIPTION_MAX_BYTES;
  const maxDepth = limits?.maxDepth ?? VM_DESCRIPTION_MAX_DEPTH;
  try {
    return parse(text, maxBytes, maxDepth);
  } catch (err) {
    if (err instanceof XmlError) throw err;
    // Nothing else is expected; whatever it is, its text could quote the input, so it never leaves the reader.
    throw new XmlError(0);
  }
}

/** The first direct child with this name, or null. */
export function child(el: XmlElement, name: string): XmlElement | null {
  return el.children.find((c) => c.name === name) ?? null;
}

/** Every direct child with this name, in order. */
export function childrenOf(el: XmlElement, name: string): XmlElement[] {
  return el.children.filter((c) => c.name === name);
}
