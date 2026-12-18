// What the app takes from the description of a VM (design 2), and nothing else: name, UUID, disks, NVRAM, TPM,
// passed-through devices, and the values of its passwords, which stay in memory only, so that every text of an
// error can be scrubbed of them (VD12). Whatever the reader does not know is `unreadable`, never guessed (VD3):
// a misread disk would stay unsaved without anyone seeing it. No error of this file carries a slice of the input.
import { UUID_PATTERN } from './types.ts';
import { XmlError, child, childrenOf, parseXml, type XmlElement } from './xml.ts';

/** Values of passwords shorter than this stay in a text (design 4: „mit mindestens 4 Zeichen“). */
const SCRUB_MIN_CHARS = 4;

export interface DomainDisk {
  target: string; device: string; type: string; format: string | null;
  /** file, dev, name oder protocol://name; null ohne source. */
  source: string | null; readonly: boolean;
}

export interface DomainTpm { backend: string; version: '2.0' | '1.2'; source: { type: 'dir' | 'file'; path: string } | null }

export interface DomainFacts {
  name: string; uuid: string; disks: DomainDisk[];
  nvram: { path: string } | { unreadable: true } | null;
  tpm: DomainTpm | null;
  hostdevs: { type: 'pci' | 'usb' | 'scsi' | 'other'; label: string }[];
  /** Jeder passwd-Wert, jeder Text von secret/passphrase; nur im Speicher. */
  secrets: string[];
  /** cdrom/floppy-Dateien, für den Hinweis und die Prüfung „fehlt heute" (Design 9 Prüfung 6). */
  isos: string[];
}

/** unreadable: the reader does not know the description (`at` the place of an XML error, else null); uuid_mismatch: another VM. */
export class DomainError extends Error {
  readonly reason: 'unreadable' | 'uuid_mismatch';
  readonly at: number | null;

  constructor(reason: 'unreadable' | 'uuid_mismatch', at: number | null = null) {
    super(
      reason === 'uuid_mismatch'
        ? 'Beschreibung gehört zu einer anderen VM'
        : at === null ? 'Beschreibung der VM nicht lesbar' : `Beschreibung der VM nicht lesbar an Stelle ${at}`,
    );
    this.name = 'DomainError';
    this.reason = reason;
    this.at = at;
  }
}

/** An attribute's value, with an empty value as missing. */
function attr(el: XmlElement | null, name: string): string | undefined {
  const value = el?.attrs[name];
  return value === undefined || value === '' ? undefined : value;
}

/** Where a disk's data lies, by the kind of the disk (libvirt: file, block, dir, network, volume). */
function sourceOf(type: string, source: XmlElement | null): string | null {
  if (source === null) return null;
  const file = attr(source, 'file');
  const dev = attr(source, 'dev');
  const name = attr(source, 'name');
  switch (type) {
    case 'file': return file ?? null;
    case 'block': return dev ?? null;
    case 'dir': return attr(source, 'dir') ?? null;
    case 'network': {
      const protocol = attr(source, 'protocol');
      return protocol !== undefined ? `${protocol}://${name ?? ''}` : name ?? null;
    }
    case 'volume': {
      const volume = attr(source, 'volume');
      const pool = attr(source, 'pool');
      return volume === undefined ? null : pool === undefined ? volume : `${pool}/${volume}`;
    }
    default: return file ?? dev ?? name ?? attr(source, 'path') ?? null;
  }
}

function diskOf(el: XmlElement): DomainDisk {
  // libvirt's own defaults when the attributes are missing (it always writes them).
  const type = attr(el, 'type') ?? 'file';
  const device = attr(el, 'device') ?? 'disk';
  const target = attr(child(el, 'target'), 'dev');
  if (target === undefined) throw new DomainError('unreadable');
  return {
    target,
    device,
    type,
    format: attr(child(el, 'driver'), 'type') ?? null,
    source: sourceOf(type, child(el, 'source')),
    readonly: child(el, 'readonly') !== null,
  };
}

/** `/domain/os/nvram`: the text (a path) or, since libvirt 8.5, type file with source/@file; any other type is unreadable. */
function nvramOf(root: XmlElement): DomainFacts['nvram'] {
  const os = child(root, 'os');
  const nvram = os === null ? null : child(os, 'nvram');
  if (nvram === null) return null;
  const type = nvram.attrs.type;
  const path = type === undefined ? nvram.text.trim() : type === 'file' ? attr(child(nvram, 'source'), 'file') ?? '' : '';
  return path === '' ? { unreadable: true } : { path };
}

/** `/domain/devices/tpm`: backend, version (missing: 2.0, VP7) and, for an emulator, backend/source (libvirt 10.10). */
function tpmOf(devices: XmlElement | null): DomainTpm | null {
  const tpms = devices === null ? [] : childrenOf(devices, 'tpm');
  if (tpms.length === 0) return null;
  if (tpms.length > 1) throw new DomainError('unreadable');
  const backend = child(tpms[0]!, 'backend');
  const kind = attr(backend, 'type');
  if (backend === null || kind === undefined) throw new DomainError('unreadable');
  const version = backend.attrs.version ?? '2.0';
  if (version !== '2.0' && version !== '1.2') throw new DomainError('unreadable');
  const source = kind === 'emulator' ? child(backend, 'source') : null;
  if (source === null) return { backend: kind, version, source: null };
  const type = source.attrs.type;
  const path = attr(source, 'path');
  if ((type !== 'dir' && type !== 'file') || path === undefined) throw new DomainError('unreadable');
  return { backend: kind, version, source: { type, path } };
}

/** A number libvirt writes as `0x…`, as lower-case hex of at least `width` digits; null for anything else. */
function hex(value: string | undefined, width: number): string | null {
  if (value === undefined || !/^0x[0-9a-fA-F]{1,8}$/.test(value)) return null;
  return value.slice(2).toLowerCase().padStart(width, '0');
}

function hostdevOf(el: XmlElement): DomainFacts['hostdevs'][number] {
  const type = el.attrs.type ?? '';
  const source = child(el, 'source');
  if (type === 'pci') {
    const address = source === null ? null : child(source, 'address');
    const parts = [hex(address?.attrs.domain, 4), hex(address?.attrs.bus, 2), hex(address?.attrs.slot, 2), hex(address?.attrs.function, 1)];
    const [domain, bus, slot, fn] = parts;
    return { type, label: parts.includes(null) ? 'PCI' : `PCI ${domain}:${bus}:${slot}.${fn}` };
  }
  if (type === 'usb') {
    const vendor = hex(source === null ? undefined : child(source, 'vendor')?.attrs.id, 4);
    const product = hex(source === null ? undefined : child(source, 'product')?.attrs.id, 4);
    return { type, label: vendor === null || product === null ? 'USB' : `USB ${vendor}:${product}` };
  }
  if (type === 'scsi') {
    const adapter = attr(source === null ? null : child(source, 'adapter'), 'name');
    return { type, label: adapter === undefined ? 'SCSI' : `SCSI ${adapter}` };
  }
  return { type: 'other', label: type };
}

/** Every value of a `passwd` attribute and every text of a `secret` or `passphrase` element, anywhere. */
function secretsOf(root: XmlElement): string[] {
  const found = new Set<string>();
  const todo: XmlElement[] = [root];
  for (let el = todo.pop(); el !== undefined; el = todo.pop()) {
    const passwd = el.attrs.passwd;
    if (passwd !== undefined && passwd !== '') found.add(passwd);
    const local = el.name.slice(el.name.lastIndexOf(':') + 1);
    if (local === 'secret' || local === 'passphrase') {
      const text = el.text.trim();
      if (text !== '') found.add(text);
    }
    todo.push(...el.children);
  }
  return [...found];
}

function read(xml: string, expectUuid: string | undefined): DomainFacts {
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (err) {
    throw new DomainError('unreadable', err instanceof XmlError ? err.at : null);
  }
  if (root.name !== 'domain') throw new DomainError('unreadable');
  const name = child(root, 'name')?.text.trim() ?? '';
  const uuid = child(root, 'uuid')?.text.trim() ?? '';
  if (name === '' || !UUID_PATTERN.test(uuid)) throw new DomainError('unreadable');
  if (expectUuid !== undefined && uuid !== expectUuid) throw new DomainError('uuid_mismatch');

  const devices = child(root, 'devices');
  const disks = devices === null ? [] : childrenOf(devices, 'disk').map(diskOf);
  return {
    name,
    uuid,
    disks,
    nvram: nvramOf(root),
    tpm: tpmOf(devices),
    hostdevs: devices === null ? [] : childrenOf(devices, 'hostdev').map(hostdevOf),
    secrets: secretsOf(root),
    isos: disks
      .filter((d) => (d.device === 'cdrom' || d.device === 'floppy') && d.type === 'file' && d.source !== null)
      .map((d) => d.source as string),
  };
}

/**
 * Reads the description of a VM. Throws DomainError `unreadable` for whatever the reader does not know and
 * `uuid_mismatch` when expectUuid (from `dominfo`) is given and differs.
 */
export function domainOf(xml: string, expectUuid?: string): DomainFacts {
  try {
    return read(xml, expectUuid);
  } catch (err) {
    if (err instanceof DomainError) throw err;
    // Nothing else is expected; whatever it is, its text could quote the description, so it never leaves here.
    throw new DomainError('unreadable');
  }
}

/** A value as it may stand in XML: with the five entities, and with only &, < and > escaped. */
function escapedForms(value: string): string[] {
  const basic = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const full = basic.replaceAll('"', '&quot;').replaceAll("'", '&apos;');
  return [basic, full];
}

/** Ersetzt jeden Wert aus secrets (≥ 4 Zeichen) durch ***. */
export function scrub(text: string, secrets: readonly string[]): string {
  const values = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < SCRUB_MIN_CHARS) continue;
    values.add(secret);
    for (const form of escapedForms(secret)) values.add(form);
  }
  let out = text;
  // The longest first, so that a value inside another leaves no part of the longer one behind.
  for (const value of [...values].sort((a, b) => b.length - a.length)) out = out.split(value).join('***');
  return out;
}
