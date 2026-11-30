// Packs a big .docx off the window's thread: turning the XML into bytes, its checksum and the compression take a
// few hundred ms on a 30 MB document, and the window would freeze for all of it (fflate's own zip() still does the
// first two on the calling thread). Same bytes as zipSync on the page.
import { strToU8, zipSync, type Zippable } from 'fflate';

self.onmessage = (e: MessageEvent<Record<string, string | Uint8Array>>) => {
  const files: Zippable = {};
  for (const [name, v] of Object.entries(e.data)) files[name] = typeof v === 'string' ? strToU8(v) : v;
  const out = zipSync(files);
  (self as unknown as Worker).postMessage(out, [out.buffer]);
};
