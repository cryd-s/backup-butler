// Builds the head of a qcow2 file for tests (what qemu-img does not write, or what a test needs damaged).
export interface Qcow2HeaderFields {
  version?: number;
  virtualBytes?: number;
  /** The name of the backing file; null or '' writes none. */
  backing?: string | null;
  /** Written as the extension 0xe2792aca. */
  backingFormat?: string;
  /** Sets bit 2 of the incompatible features (version 3). */
  externalDataBit?: boolean;
  /** Writes the extension 0x44415441. */
  externalDataExtension?: boolean;
  /** Overrides the written offset / size of the backing name. */
  backingOffset?: number;
  backingSize?: number;
  /** Total length of the result; the rest is zero. Default: just enough. */
  length?: number;
}

export function qcow2Header(fields: Qcow2HeaderFields = {}): Uint8Array {
  const version = fields.version ?? 3;
  const name = fields.backing ? new TextEncoder().encode(fields.backing) : new Uint8Array(0);
  const headerLength = version === 3 ? 112 : 72;
  const exts: Uint8Array[] = [];
  const ext = (type: number, body: Uint8Array): void => {
    const padded = new Uint8Array(8 + Math.ceil(body.length / 8) * 8);
    const v = new DataView(padded.buffer);
    v.setUint32(0, type);
    v.setUint32(4, body.length);
    padded.set(body, 8);
    exts.push(padded);
  };
  if (fields.backingFormat !== undefined) ext(0xe2792aca, new TextEncoder().encode(fields.backingFormat));
  if (fields.externalDataExtension) ext(0x44415441, new Uint8Array(0));
  exts.push(new Uint8Array(8)); // end of the extensions
  const extLength = exts.reduce((n, e) => n + e.length, 0);
  const nameAt = headerLength + extLength;
  const total = Math.max(fields.length ?? 0, nameAt + name.length);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x51, 0x46, 0x49, 0xfb], 0);
  view.setUint32(4, version);
  view.setBigUint64(8, BigInt(fields.backingOffset ?? (name.length > 0 ? nameAt : 0)));
  view.setUint32(16, fields.backingSize ?? name.length);
  view.setUint32(20, 12); // cluster_bits
  view.setBigUint64(24, BigInt(fields.virtualBytes ?? 1_048_576));
  if (version === 3) {
    view.setBigUint64(72, fields.externalDataBit ? 4n : 0n);
    view.setUint32(96, 4); // refcount_order
    view.setUint32(100, headerLength);
  }
  let at = headerLength;
  for (const e of exts) {
    out.set(e, at);
    at += e.length;
  }
  out.set(name, nameAt);
  return out;
}
