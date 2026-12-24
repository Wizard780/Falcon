// A ZIP written from parts that are already compressed, so a save only compresses what changed.
// A DEFLATE stream that ends on a byte boundary without its last-block flag (a "sync flush") can be followed by
// another one: document.xml is stretches of the document compressed on their own, put end to end.

/** `data` is DEFLATE ending in a sync flush, or null when the bytes go in as they are. `size` and `crc` are the plain bytes'. */
export type Packed = { size: number; crc: number; data: Uint8Array | null };
export type Entry = { name: string; size: number; crc: number; deflated: boolean; data: Uint8Array[] };

const POLY = 0xedb88320;
let table: Uint32Array | null = null;
/** CRC-32 in plain JS, for the small parts. The big ones come with theirs, from native code. */
export function crc32(bytes: Uint8Array): number {
  table ??= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? POLY ^ (n >>> 1) : n >>> 1; return n; });
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** a × b modulo the CRC's polynomial, bits reflected (zlib's multmodp). */
function mul(a: number, b: number): number {
  let p = 0;
  for (let m = 0x80000000; m; m >>>= 1) {
    if (a & m) p ^= b;
    b = b & 1 ? (b >>> 1) ^ POLY : b >>> 1;
  }
  return p >>> 0;
}
let powers: number[] | null = null; // x^(2^n)
/** The CRC-32 of two stretches end to end, from each one's own (zlib's crc32_combine). `size` is the second one's length. */
export function joinCrc(a: number, b: number, size: number): number {
  if (!powers) { powers = [0x40000000]; for (let n = 1; n < 32; n++) powers.push(mul(powers[n - 1], powers[n - 1])); }
  let shift = 0x80000000; // x^(8 × size)
  for (let k = 3; size; size = Math.floor(size / 2), k++) if (size % 2) shift = mul(powers[k & 31], shift);
  return (mul(shift, a) ^ b) >>> 0;
}

/** Bytes as DEFLATE blocks that store them uncompressed: for a few hundred bytes between compressed stretches. */
export function storedBlocks(bytes: Uint8Array, last = false): Uint8Array {
  const n = Math.max(1, Math.ceil(bytes.length / 0xffff)), out = new Uint8Array(bytes.length + n * 5);
  for (let i = 0, at = 0; i < n; i++) {
    const part = bytes.subarray(i * 0xffff, (i + 1) * 0xffff), len = part.length;
    out.set([last && i === n - 1 ? 1 : 0, len & 255, len >> 8, ~len & 255, (~len >> 8) & 255], at);
    out.set(part, at + 5);
    at += 5 + len;
  }
  return out;
}
/** An empty last block: ends a stream that stopped at a sync flush. */
export const DEFLATE_END = Uint8Array.of(3, 0);

/** The archive, laid out as fflate's zipSync does: every size and CRC in the local header, no data descriptors. */
export function writeZip(entries: Entry[], now = new Date()): Uint8Array {
  const te = new TextEncoder();
  const time = (now.getFullYear() - 1980) << 25 | (now.getMonth() + 1) << 21 | now.getDate() << 16 | now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
  const all = entries.map((e) => ({ ...e, id: te.encode(e.name), packed: e.data.reduce((n, d) => n + d.length, 0), at: 0 }));
  const out = new Uint8Array(all.reduce((n, e) => n + 76 + 2 * e.id.length + e.packed, 22));
  const v = new DataView(out.buffer);
  let at = 0;
  // the fields both headers share, from "version needed" to the extra field's length
  const shared = (e: (typeof all)[number]) => {
    v.setUint16(at, 20, true);
    v.setUint16(at + 2, e.id.length === e.name.length ? 0 : 0x800, true); // UTF-8 name
    v.setUint16(at + 4, e.deflated ? 8 : 0, true);
    v.setUint32(at + 6, time, true);
    v.setUint32(at + 10, e.crc, true);
    v.setUint32(at + 14, e.packed, true);
    v.setUint32(at + 18, e.size, true);
    v.setUint16(at + 22, e.id.length, true);
    at += 26;
  };
  for (const e of all) {
    e.at = at;
    v.setUint32(at, 0x04034b50, true);
    at += 4;
    shared(e);
    out.set(e.id, at);
    at += e.id.length;
    for (const d of e.data) { out.set(d, at); at += d.length; }
  }
  const dir = at;
  for (const e of all) {
    v.setUint32(at, 0x02014b50, true);
    v.setUint16(at + 4, 20, true); // made by
    at += 6;
    shared(e);
    v.setUint32(at + 10, e.at, true); // after comment length, disk and attributes, all 0
    at += 14;
    out.set(e.id, at);
    at += e.id.length;
  }
  v.setUint32(at, 0x06054b50, true);
  v.setUint16(at + 8, all.length, true);
  v.setUint16(at + 10, all.length, true);
  v.setUint32(at + 12, at - dir, true);
  v.setUint32(at + 16, dir, true);
  return out;
}
