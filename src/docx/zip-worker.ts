// Keep compression and archive assembly off the editor's thread.
import { zipSync, type Zippable } from 'fflate';

const te = new TextEncoder();
const DOCUMENT = 'word/document.xml';
const STORED = /\.(jpe?g|png|gif|webp)$/i;

type Req = { id: number; files: Record<string, string | Uint8Array> };

/** Gzip and ZIP use the same DEFLATE payload and CRC-32. The platform computes
 *  both in one pass. Only unwrap a plain gzip header with the expected size. */
async function compress(bytes: Uint8Array) {
  const input = new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.close(); },
  });
  const stream = input.pipeThrough(new CompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  const header = new DataView(buffer), n = buffer.byteLength;
  if (n <= 18 || header.getUint32(0) !== 0x1f8b0800 || header.getUint32(n - 4, true) !== bytes.length) return null;
  return { size: bytes.length, crc: header.getUint32(n - 8, true), data: new Uint8Array(buffer, 10, n - 18) };
}

/** zipSync writes complete local headers (streaming readers need the size of a
 *  stored image up front). Have it copy the precompressed payload verbatim, then
 *  set the method, CRC and original size in both of the document's ZIP headers.
 *  The compressed length and all offsets are already correct. */
function markDeflated(zip: Uint8Array, doc: { crc: number; size: number; data: Uint8Array }) {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.length);
  const u16 = (at: number) => v.getUint16(at, true), u32 = (at: number) => v.getUint32(at, true);
  const end = zip.length - 22; // zipSync writes a plain ZIP with no archive comment
  const td = new TextDecoder();
  if (u32(end) === 0x06054b50) {
    for (let dir = u32(end + 16); dir < end && u32(dir) === 0x02014b50;) {
      const name = dir + 46, next = name + u16(dir + 28);
      if (td.decode(zip.subarray(name, next)) === DOCUMENT) {
        const local = u32(dir + 42);
        if (u32(local) !== 0x04034b50 || u16(local + 8) !== 0 || u32(local + 18) !== doc.data.length) break;
        for (const method of [local + 8, dir + 10]) {
          v.setUint16(method, 8, true);
          v.setUint32(method + 6, doc.crc, true);
          v.setUint32(method + 14, doc.size, true);
        }
        return;
      }
      dir = next + u16(dir + 30) + u16(dir + 32);
    }
  }
  throw new Error('Unexpected ZIP layout'); // the caller retries without the worker
}

self.onmessage = async (e: MessageEvent<Req>) => {
  const { id, files } = e.data;
  try {
    const entries: Zippable = {};
    let packed = null;
    for (const [name, v] of Object.entries(files)) {
      const bytes = typeof v === 'string' ? te.encode(v) : v;
      if (name === DOCUMENT && typeof CompressionStream !== 'undefined') {
        packed = await compress(bytes).catch(() => null);
        if (packed) { entries[name] = [packed.data, { level: 0 }]; continue; }
      }
      entries[name] = [bytes, { level: STORED.test(name) ? 0 : 1 }];
    }
    const out = zipSync(entries, { mtime: Date.now() });
    if (packed) markDeflated(out, packed);
    (self as unknown as Worker).postMessage({ id, out }, [out.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: (err as Error)?.message ?? String(err) });
  }
};
