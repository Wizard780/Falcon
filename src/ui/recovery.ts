import { Node as PMNode } from 'prosemirror-model';
import { COMMA, blockJson, utf8, type Pieces } from '../editor/json-bytes';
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

/**
 * The desktop file: the same JSON as packList, encoded once per unchanged paragraph. Picture indices are local to a
 * single backup, so a table or a paragraph with pictures is always packed again.
 */
export function* diskPieces(list: Backup[], all: Backup[], at?: { media: [number, number] }): Pieces {
  const media: string[] = [], index = new Map<string, number>();
  // all of the docs first: every one's pictures go on the first entry
  const bodies: Uint8Array[][] = [];
  for (const { doc } of list) {
    const body: Uint8Array[] = [];
    for (const block of doc.content.content) { body.push(blockJson(block, (b) => packDoc(b, media, index))); yield null; }
    bodies.push(body);
  }
  let size = 0; // bytes so far, to say where the pictures sit (the desktop app keeps them once, recovery-store.cjs)
  const out = (bytes: Uint8Array) => { size += bytes.length; return bytes; };
  yield out(utf8.encode('['));
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const head = JSON.stringify(header(b, all)).slice(0, -1);
    yield out(utf8.encode((i ? ',' : '') + head + ',"doc":{"type":"doc","attrs":' + JSON.stringify(b.doc.attrs) + ',"content":['));
    for (let j = 0; j < bodies[i].length; j++) {
      if (j) yield out(COMMA);
      yield out(bodies[i][j]);
    }
    yield out(utf8.encode(']}'));
    const from = size;
    if (!i && media.length) yield out(utf8.encode(',"media":' + JSON.stringify(media)));
    if (!i && at) at.media = [from, size];
    yield out(utf8.encode('}'));
  }
  yield out(utf8.encode(']'));
}
/** What a copy's header says about the docs it holds: which, and whether unsaved. When it changes, the desktop app
 *  writes the copy plain, as every version reads it (recovery-store.cjs). */
export const diskShape = (list: Backup[]) => JSON.stringify(list.map((b) => [b.meta.name, b.meta.path ?? null, !!b.dirty]));

/** diskPieces in one go. */
export function packDisk(list: Backup[], all: Backup[]): Uint8Array {
  const chunks = [...diskPieces(list, all)].filter((b) => b !== null);
  const out = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const bytes of chunks) { out.set(bytes, at); at += bytes.length; }
  return out;
}
