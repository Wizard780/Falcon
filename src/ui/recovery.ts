import { Node as PMNode } from 'prosemirror-model';
import { COMMA, blockJson, hasPicture, utf8, type Pieces } from '../editor/json-bytes';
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
type Packed = { meta: DocMeta; doc: Json; active: boolean; dirty?: boolean; speech?: boolean; at?: number; media?: string[]; rid?: string };
/** A backup, or the desktop file: a whole copy, then the lines diskRecord added to it since (kept beside it, in its .lines file). */
export function unpackList(text: string): Backup[] {
  const nl = text.indexOf('\n');
  const list = JSON.parse(nl < 0 ? text : text.slice(0, nl)) as Packed[];
  if (nl >= 0) replay(list, text.slice(nl + 1).split('\n'));
  const media = list[0]?.media;
  return list.map(({ media: _m, rid: _r, ...b }) => ({ ...b, doc: PMNode.fromJSON(schema, unpackDoc(b.doc, media)) }));
}

/**
 * The desktop file: the same JSON as packList, encoded once per unchanged paragraph. Picture indices are local to a
 * single backup, so a table or a paragraph with pictures is always packed again.
 */
export function* diskPieces(list: Backup[], all: Backup[], id?: string): Pieces {
  const media: string[] = [], index = new Map<string, number>();
  // all of the docs first: every one's pictures go on the first entry
  const bodies: Uint8Array[][] = [];
  for (const { doc } of list) {
    const body: Uint8Array[] = [];
    for (const block of doc.content.content) { body.push(blockJson(block, (b) => packDoc(b, media, index))); yield null; }
    bodies.push(body);
  }
  yield utf8.encode('[');
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const head = JSON.stringify(header(b, all)).slice(0, -1);
    yield utf8.encode((i ? ',' : '') + head + ',"doc":{"type":"doc","attrs":' + JSON.stringify(b.doc.attrs) + ',"content":[');
    for (let j = 0; j < bodies[i].length; j++) {
      if (j) yield COMMA;
      yield bodies[i][j];
    }
    // `rid` names the copy, for the lines that follow it: older versions keep the key and never read it
    yield utf8.encode(']}' + (!i && media.length ? ',"media":' + JSON.stringify(media) : '') + (!i && id ? ',"rid":' + JSON.stringify(id) : '') + '}');
  }
  yield utf8.encode(']');
}

/** diskPieces in one go. */
export function packDisk(list: Backup[], all: Backup[], id?: string): Uint8Array {
  const chunks = [...diskPieces(list, all, id)].filter((b) => b !== null);
  const out = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const bytes of chunks) { out.set(bytes, at); at += bytes.length; }
  return out;
}

/**
 * The desktop file gets a line per backup instead of being written whole (a big file is 14 MB of it, every typing
 * pause): each line holds every doc's header and the blocks that changed since the copy before, the copy it follows
 * (`rid`), and a checksum. Reading stops at the first line that is cut short, doesn't fit or follows another copy,
 * leaving the copy as of the line before. The lines go in a file of their own beside the whole copy, which stays
 * the JSON older versions read: they find every doc, without the lines' last edits.
 */
const LINES_MAX = 256 * 1024;
export type OnDisk = {
  /** names the whole copy the lines go after: the desktop app adds a line only to the copy it names */
  id: string; seq: number;
  /** bytes of the whole copy, and of the lines after it */
  size: number; tail: number;
  docs: { blocks: readonly PMNode[]; attrs: string }[];
  /** the whole copy's headers (diskShape) */
  shape: string;
};
/** Which docs a copy holds and how each stands (name, unsaved, open, speech, place in the rail). */
export const diskShape = (list: Backup[], all: Backup[]) => JSON.stringify(list.map((b) => header(b, all)));
/** The OnDisk for a whole copy of `list` (its size is counted as it's sent). */
export const onDisk = (list: Backup[], all: Backup[], id: string): OnDisk => ({ id, seq: 0, size: 0, tail: 0, shape: diskShape(list, all), docs: list.map((b) => ({ blocks: b.doc.content.content, attrs: JSON.stringify(b.doc.attrs) })) });

/**
 * The line that takes the file from `disk` to `list`, or null when only a whole copy will do: a doc came, went or
 * moved, a picture or a table changed (picture indices count across the whole file), or the lines would outgrow an
 * eighth of the copy or 256 KB (past that, reading them back at launch takes measurably longer than the copy alone).
 */
export function diskRecord(list: Backup[], all: Backup[], disk: OnDisk): { bytes: Uint8Array; disk: OnDisk } | null {
  if (list.length !== disk.docs.length) return null;
  const room = Math.min(disk.size / 8, LINES_MAX) - disk.tail;
  const parts: Uint8Array[] = [], docs: OnDisk['docs'] = [];
  let size = 0;
  const add = (bytes: Uint8Array) => { parts.push(bytes); size += bytes.length; };
  add(utf8.encode(`{"seq":${disk.seq + 1},"base":${JSON.stringify(disk.id)},"docs":[`));
  for (let i = 0; i < list.length; i++) {
    const b = list[i], was = disk.docs[i].blocks, now = b.doc.content.content, attrs = JSON.stringify(b.doc.attrs);
    if (attrs !== disk.docs[i].attrs) return null;
    // the changed run: what's left between the blocks that are the same at the start and at the end
    const most = Math.min(was.length, now.length);
    let from = 0, end = 0;
    while (from < most && was[from] === now[from]) from++;
    while (end < most - from && was[was.length - 1 - end] === now[now.length - 1 - end]) end++;
    add(utf8.encode((i ? ',' : '') + JSON.stringify(header(b, all)).slice(0, -1) + `,"n":${now.length}`));
    if (from + end < Math.max(was.length, now.length)) {
      for (let k = from; k < was.length - end; k++) if (hasPicture(was[k])) return null;
      for (let k = from; k < now.length - end; k++) if (hasPicture(now[k])) return null;
      add(utf8.encode(`,"from":${from},"to":${was.length - end},"blocks":[`));
      for (let k = from; k < now.length - end; k++) {
        if (k > from) add(COMMA);
        add(blockJson(now[k]));
        if (size > room) return null;
      }
      add(utf8.encode(']'));
    }
    add(utf8.encode('}'));
    docs.push({ blocks: now, attrs });
  }
  add(utf8.encode(']}'));
  const crc = crc32(parts);
  const line = new Uint8Array(size + 10);
  line[0] = 10; // \n
  let at = 1;
  for (const p of parts) { line.set(p, at); at += p.length; }
  line.set(utf8.encode(' ' + crc.toString(16).padStart(8, '0')), at);
  if (line.length > room) return null;
  return { bytes: line, disk: { ...disk, seq: disk.seq + 1, tail: disk.tail + line.length, docs } };
}

/** Applies the lines after a whole copy, in order, up to the first that is cut short, damaged or doesn't follow. */
function replay(list: Packed[], lines: string[]) {
  const rid = list[0]?.rid;
  if (rid === undefined) return; // a copy no line can follow (an older version wrote it)
  let seq = 0;
  for (const line of lines) {
    if (line.length < 10 || line[line.length - 9] !== ' ') return;
    const json = line.slice(0, -9);
    if (crc32([utf8.encode(json)]).toString(16).padStart(8, '0') !== line.slice(-8)) return;
    let r: { seq?: unknown; base?: unknown; docs?: { meta: DocMeta; active: boolean; dirty?: boolean; speech?: boolean; at?: number; n: number; from?: number; to?: number; blocks?: Json[] }[] };
    try { r = JSON.parse(json); } catch { return; }
    if (r.seq !== seq + 1 || r.base !== rid || !Array.isArray(r.docs) || r.docs.length !== list.length) return;
    // all of a line or none of it
    const fits = r.docs.every((d, i) => {
      const n = list[i].doc.content?.length ?? 0;
      if (d.blocks === undefined) return d.n === n;
      const { from, to } = d;
      return Number.isInteger(from) && Number.isInteger(to) && Array.isArray(d.blocks) && 0 <= from! && from! <= to! && to! <= n && n - (to! - from!) + d.blocks.length === d.n;
    });
    if (!fits) return;
    r.docs.forEach((d, i) => {
      const e = list[i];
      Object.assign(e, { meta: d.meta, active: d.active, dirty: d.dirty, speech: d.speech, at: d.at });
      if (d.blocks) (e.doc.content ??= []).splice(d.from!, d.to! - d.from!, ...d.blocks);
    });
    seq = r.seq as number;
  }
}

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
/** CRC-32 (zlib's) of the bytes, in order. */
export function crc32(parts: Uint8Array[]): number {
  let c = ~0;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
