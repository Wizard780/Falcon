/**
 * What a joiner sees before the live doc is in: the doc as the answering peer's editor has it, as gzipped ProseMirror JSON,
 * first the top of it (about a screen, PREVIEW_HEAD bytes of JSON), then all of it. The live doc (live.ts, the snapshot)
 * replaces it; a preview is never edited, saved or kept (ui/Live.tsx shows it in a view of its own, outside the tabs).
 *
 * A preview comes from another Falcon and could be anything, so it goes through what docOf's doc does (the schema, then
 * repairDoc) with caps on its size, compressed and unzipped; anything wrong at all and there is no preview, as before.
 * Pictures are left out: each keeps its size, with a blank in place of the picture, so nothing below it moves.
 */
import { Node as PMNode } from 'prosemirror-model';
import { schema } from '../editor/schema';
import { repairDoc } from './live-doc';

/** About the first screen of a doc, in bytes of JSON: cut by size, as 150 condensed cards are 170 KB where 150 tags are 7 KB. */
export const PREVIEW_HEAD = 24 * 1024;
/** Past these, a preview is dropped: what a peer sends gzipped, and what it may unzip to (a zip bomb stops here). */
export const MAX_PREVIEW_GZ = 8 * 1024 * 1024, MAX_PREVIEW_JSON = 64 * 1024 * 1024;
/** A transparent 1x1 picture: a picture's place, at the size it has. */
export const BLANK_PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const te = new TextEncoder(), td = new TextDecoder();
export const canPreview = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

type Json = { type?: unknown; attrs?: Record<string, unknown>; content?: Json[] };
/** For JSON.stringify: every picture with a blank src, in an object of its own. Never written into what's read: a node's
 *  toJSON hands out the node's own attrs object, so blanking it there blanked the sharer's pictures in their live doc. */
const noPictures = (_k: string, v: unknown) => {
  const j = v as Json | null;
  return j && typeof j === 'object' && j.type === 'image' && j.attrs ? { ...j, attrs: { ...j.attrs, src: BLANK_PICTURE } } : v;
};

async function gzip(s: string): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Response(te.encode(s)).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
}

/** The doc's top and the whole of it, gzipped, pictures left out; the top is null when it's already the whole. */
export async function encodePreview(doc: PMNode): Promise<{ head: Uint8Array | null; whole: Uint8Array }> {
  const attrs = JSON.stringify(doc.attrs);
  const kids: string[] = [];
  let headCount = 0, size = 0;
  doc.forEach((c) => {
    const k = JSON.stringify(c.toJSON(), noPictures);
    kids.push(k);
    size += k.length + 1;
    if (size <= PREVIEW_HEAD || headCount === 0) headCount = kids.length;
  });
  const json = (n: number) => `{"type":"doc","attrs":${attrs},"content":[${kids.slice(0, n).join(',')}]}`;
  const whole = await gzip(json(kids.length));
  return { head: headCount < kids.length ? await gzip(json(headCount)) : null, whole };
}

/** A preview another Falcon sent, made into a doc this one can lay out, or null for anything unexpected. */
export async function decodePreview(bytes: Uint8Array): Promise<PMNode | null> {
  try {
    if (!canPreview() || bytes.length > MAX_PREVIEW_GZ) return null;
    // read as it unzips, stopping at the cap (never unzipped whole first and measured after)
    const reader = new Response(bytes.slice()).body!.pipeThrough(new DecompressionStream('gzip')).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_PREVIEW_JSON) { await reader.cancel().catch(() => {}); return null; }
      parts.push(value);
    }
    const all = new Uint8Array(total);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    const j = JSON.parse(td.decode(all)) as Json;
    if (!j || typeof j !== 'object' || j.type !== 'doc') return null;
    let doc = repairDoc(PMNode.fromJSON(schema, j));
    // pictures blanked in the doc as read, not in what came in: the schema reads names that aren't strings (['image'])
    let pictures = false;
    doc.descendants((n) => { if (n.type === schema.nodes.image && n.attrs.src !== BLANK_PICTURE) pictures = true; return !pictures; });
    if (pictures) doc = PMNode.fromJSON(schema, JSON.parse(JSON.stringify(doc.toJSON(), noPictures)));
    doc.check();
    return doc.type === schema.topNodeType ? doc : null;
  } catch {
    return null;
  }
}
