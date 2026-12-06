// Packs a .docx off the window's thread using one persistent worker: native TextEncoder + level-1 XML
// deflate + level-0 stored media cuts both main-thread freeze and total save time dramatically.
import { zipSync, type Zippable } from 'fflate';

const te = new TextEncoder();
const STORED = /\.(jpe?g|png|gif|webp)$/i;

type Req = { id: number; files: Record<string, string | Uint8Array> };

self.onmessage = (e: MessageEvent<Req>) => {
  const { id, files: raw } = e.data;
  try {
    const files: Zippable = {};
    for (const [name, v] of Object.entries(raw)) {
      const bytes = typeof v === 'string' ? te.encode(v) : v;
      files[name] = [bytes, { level: STORED.test(name) ? 0 : 1 }];
    }
    const out = zipSync(files);
    (self as unknown as Worker).postMessage({ id, out }, [out.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: (err as Error)?.message ?? String(err) });
  }
};
