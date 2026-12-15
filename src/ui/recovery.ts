import { Node as PMNode } from 'prosemirror-model';
import { schema } from '../editor/schema';
import type { DocMeta } from './files';

export type Backup = { meta: DocMeta; doc: PMNode; active: boolean; dirty?: boolean; speech?: boolean; at?: number };
type Json = { type?: string; attrs?: Record<string, unknown>; content?: Json[] };
const MEDIA_REF = 'falcon-media:';
/** A doc's JSON with each picture's data kept once in `media` (a file can use one logo hundreds of times). */
function packDoc(doc: PMNode, media: string[], index: Map<string, number>): Json {
  const walk = (n: Json) => {
    if (n.type === 'image' && typeof n.attrs?.src === 'string' && n.attrs.src.startsWith('data:')) {
      let i = index.get(n.attrs.src);
      if (i === undefined) { i = media.push(n.attrs.src) - 1; index.set(n.attrs.src, i); }
      n.attrs = { ...n.attrs, src: `${MEDIA_REF}${i}` };
    }
    n.content?.forEach(walk);
  };
  const json = doc.toJSON() as Json;
  walk(json);
  return json;
}
function unpackDoc(json: Json, media: string[] | undefined): Json {
  if (!media) return json;
  const walk = (n: Json) => {
    const src = n.attrs?.src;
    if (n.type === 'image' && typeof src === 'string' && src.startsWith(MEDIA_REF)) n.attrs = { ...n.attrs, src: media[Number(src.slice(MEDIA_REF.length))] ?? '' };
    n.content?.forEach(walk);
  };
  walk(json);
  return json;
}
/** Characters of picture data a doc holds, each picture counted once. */
export function mediaSize(doc: PMNode): number {
  const seen = new Set<string>();
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === 'image' && !seen.has(node.attrs.src)) { seen.add(node.attrs.src); n += node.attrs.src.length; }
    return true;
  });
  return n;
}
const header = (b: Backup, all: Backup[]) => ({ meta: b.meta, active: b.active, dirty: b.dirty, speech: b.speech, at: all.indexOf(b) });

/** Backups as JSON, each picture's data kept once (on the first entry), each with its place in the rail. */
export function packList(list: Backup[], all: Backup[]): string {
  const media: string[] = [], index = new Map<string, number>();
  const docs = list.map((b) => ({ ...header(b, all), doc: packDoc(b.doc, media, index) }));
  return JSON.stringify(media.length ? docs.map((d, i) => (i === 0 ? { ...d, media } : d)) : docs);
}
export function unpackList(text: string): Backup[] {
  const list = JSON.parse(text) as { meta: DocMeta; doc: Json; active: boolean; dirty?: boolean; speech?: boolean; at?: number; media?: string[] }[];
  const media = list[0]?.media;
  return list.map(({ media: _m, ...b }) => ({ ...b, doc: PMNode.fromJSON(schema, unpackDoc(b.doc, media)) }));
}

// The desktop file is the same JSON as packList, encoded once per unchanged paragraph.
// Picture indices are local to a single backup. A table or a paragraph with pictures
// must always be repacked, even when the node is unchanged and its picture is repeated.
const encoded = new WeakMap<PMNode, Uint8Array>();
const utf8 = new TextEncoder();
const comma = utf8.encode(',');

export function packDisk(list: Backup[], all: Backup[]): Uint8Array {
  const media: string[] = [], index = new Map<string, number>();
  const bodies = list.map(({ doc }) => doc.content.content.map(block => {
    const known = encoded.get(block);
    if (known) return known;
    const bytes = utf8.encode(JSON.stringify(packDoc(block, media, index)));
    if (block.isTextblock && !block.content.content.some(n => n.type.name === 'image')) encoded.set(block, bytes);
    return bytes;
  }));

  const chunks: Uint8Array[] = [utf8.encode('[')];
  list.forEach((b, i) => {
    if (i) chunks.push(comma);
    // The root in Falcon's schema is always a doc with block content and no attributes.
    const head = JSON.stringify(header(b, all)).slice(0, -1);
    chunks.push(utf8.encode(head + ',"doc":{"type":"doc","content":['));
    bodies[i].forEach((bytes, j) => {
      if (j) chunks.push(comma);
      chunks.push(bytes);
    });
    const pictures = !i && media.length ? ',"media":' + JSON.stringify(media) : '';
    chunks.push(utf8.encode(']}' + pictures + '}'));
  });
  chunks.push(utf8.encode(']'));
  const out = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const bytes of chunks) { out.set(bytes, at); at += bytes.length; }
  return out;
}
