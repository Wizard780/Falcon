import { deflateSync, zipSync, type Zippable } from 'fflate';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { TableMap } from 'prosemirror-tables';
import { HIGHLIGHTS, DEEP_TURQUOISE_UNDER, colWidths, schema } from '../editor/schema';
import { hasNoFootnotes } from '../editor/footnotes';
import type { FalconBridge } from '../editor/host';
import { STYLES_XML } from './styles';
import { DEFLATE_END, crc32, joinCrc, storedBlocks, writeZip, type Entry, type Packed } from './zip';

const te = new TextEncoder();
/** The desktop app's native DEFLATE. Not through host.ts, which needs a page: scripts and workers load this file too. */
const nativeDeflate = () => (globalThis as { falcon?: FalconBridge }).falcon?.deflate;
const STORED = /\.(jpe?g|png|gif|webp)$/i;

/** Paragraph style → Word style id (Verbatim uses the built-in headings for Pocket/Hat/Block/Tag). */
export const PSTYLE: Record<string, string | null> = {
  normal: null, pocket: 'Heading1', hat: 'Heading2', block: 'Heading3', tag: 'Heading4', analytic: 'Analytic', undertag: 'Undertag',
};

// characters XML 1.0 forbids (control codes, lone surrogates) are dropped so Word can always open the file
const NEEDS_ESC = /[&<>"\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/;
const ESC_RE = /[&<>"]|[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ESC_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: string) => (!NEEDS_ESC.test(s) ? s : s.replace(ESC_RE, (ch) => ESC_MAP[ch] ?? ''));
const HEX6_RE = /^#?([0-9a-f]{6})$/i;
const RGB_RE = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/;
const hex2 = (s: string) => Number(s).toString(16).padStart(2, '0');
const hex = (c: string) => {
  const m = HEX6_RE.exec(c.trim());
  if (m) return m[1].toUpperCase();
  const rgb = RGB_RE.exec(c);
  if (rgb) return (hex2(rgb[1]) + hex2(rgb[2]) + hex2(rgb[3])).toUpperCase();
  return 'auto';
};

const rPrCache = new WeakMap<readonly Mark[], string>();
function rPr(marks: readonly Mark[]): string {
  if (!marks.length) return '';
  const hit = rPrCache.get(marks);
  if (hit !== undefined) return hit;
  let cite = false, emphasis = false, underline = false, bold = false, unbold = false, italic = false, strike = false, sup = false, sub = false;
  let color: Mark | null = null, size: Mark | null = null, hl: Mark | null = null, shd: Mark | null = null;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    switch (m.type.name) {
      case 'cite': cite = true; break;
      case 'emphasis': emphasis = true; break;
      case 'underline': underline = true; break;
      case 'bold': bold = true; break;
      case 'unbold': unbold = true; break;
      case 'italic': italic = true; break;
      case 'strike': strike = true; break;
      case 'color': color = m; break;
      case 'size': size = m; break;
      case 'highlight': hl = m; break;
      case 'shading': shd = m; break;
      case 'sup': sup = true; break;
      case 'sub': sub = true; break;
    }
  }
  // one character-style slot: cite keeps it and underline/emphasis are then written as direct formatting
  const style = cite ? 'Style13ptBold' : emphasis ? 'Emphasis' : underline ? 'StyleUnderline' : '';
  let out = '';
  if (style) out += `<w:rStyle w:val="${style}"/>`;
  if (bold || (cite && emphasis)) out += '<w:b/><w:bCs/>';
  if (unbold) out += '<w:b w:val="0"/><w:bCs w:val="0"/>';
  if (italic) out += '<w:i/><w:iCs/>';
  if (strike) out += '<w:strike/>';
  if (color) out += `<w:color w:val="${hex(color.attrs.color)}"/>`;
  const pt = size ? size.attrs.pt : null;
  if (pt) {
    const hpt = Math.round(pt * 2);
    out += `<w:sz w:val="${hpt}"/><w:szCs w:val="${hpt}"/>`;
  }
  const deep = hl?.attrs.color === 'deepTurquoise';
  if (hl) out += `<w:highlight w:val="${esc(deep ? DEEP_TURQUOISE_UNDER : hl.attrs.color)}"/>`;
  if (cite && (underline || emphasis)) out += '<w:u w:val="single"/>';
  if (cite && emphasis) out += '<w:bdr w:val="single" w:sz="8" w:space="0" w:color="auto"/>';
  // a real background color wins the one fill slot; deep turquoise then comes back as turquoise
  if (shd || deep) out += `<w:shd w:val="clear" w:color="auto" w:fill="${shd ? hex(shd.attrs.color) : hex(HIGHLIGHTS.deepTurquoise)}"/>`;
  if (sup) out += '<w:vertAlign w:val="superscript"/>';
  else if (sub) out += '<w:vertAlign w:val="subscript"/>';
  const res = out ? `<w:rPr>${out}</w:rPr>` : '';
  rPrCache.set(marks, res);
  return res;
}

function runText(text: string): string {
  // tabs become <w:tab/>; fast path when there are none (99%+ of runs)
  if (text.indexOf('\t') < 0) return text ? `<w:t xml:space="preserve">${esc(text)}</w:t>` : '';
  const parts = text.split('\t');
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) out += '<w:tab/>';
    const t = parts[i];
    if (t) out += `<w:t xml:space="preserve">${esc(t)}</w:t>`;
  }
  return out;
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** What the whole package collects while parts are written: picture files and footnotes. */
class Package {
  media = new Map<string, { name: string; own: { w: number; h: number } | null; node: PMNode }>(); // data URL -> its file under word/media/
  files: Record<string, Uint8Array> = {};
  notes: string[] = []; // footnote XML; a note's id is its index + 1
  pics = 0; // drawing ids, unique across the file
  notesPart: Part | null = null;
}

type Numbered = { make: (part: Part) => string; xml: string };
/** One XML part (document.xml or footnotes.xml) and the relationships (links, pictures) it numbers for itself. */
class Part {
  rels = new Map<string, { id: string; type: string; target: string; external: boolean }>();
  /** While a stretch of the document is written (buildRun): the pieces of XML in it that depend on what came before. */
  log: Numbered[] | null = null;
  constructor(private first: number, readonly pkg: Package) {}
  rel(type: string, target: string, external: boolean): string {
    const key = `${type} ${target}`;
    if (!this.rels.has(key)) this.rels.set(key, { id: `rId${this.rels.size + this.first}`, type, target, external });
    return this.rels.get(key)!.id;
  }
  /** XML with a number the whole part shares (a link's id, a picture's, a footnote's), noted so it can be checked again. */
  numbered(make: Numbered['make']): string {
    const xml = make(this);
    this.log?.push({ make, xml });
    return xml;
  }
  relsXml(fixed = ''): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${fixed}${
  [...this.rels.values()].map((r) => `<Relationship Id="${r.id}" Type="${REL}/${r.type}" Target="${esc(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`).join('')
}</Relationships>`;
  }
}
const newPart = () => new Part(2, new Package());

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/tiff': 'tiff', 'image/x-emf': 'emf', 'image/x-wmf': 'wmf' };
const EXT_TO_MIME: Record<string, string> = Object.fromEntries(Object.entries(EXT).map(([k, v]) => [v, k]));
const EMU_PX = 9525; // 914400 EMU per inch, 96 px per inch
const DATA_URL_RE = /^data:([\w/.+-]+)(?:;[^,;]*)*;base64,(.*)$/s;
const WS_RE = /\s/;
const WS_GLOBAL_RE = /\s/g;

const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
function bytesOf(dataUrl: string): { bytes: Uint8Array; ext: string } | null {
  const m = DATA_URL_RE.exec(dataUrl);
  const mime = m ? m[1].toLowerCase() : '';
  const ext = EXT[mime === 'image/jpg' ? 'image/jpeg' : mime];
  if (!m || !ext) return null;
  const b64 = m[2];
  if (fromBase64) {
    try { return { bytes: fromBase64(b64), ext }; } catch { /* fall through */ }
  }
  const cleanB64 = WS_RE.test(b64) ? b64.replace(WS_GLOBAL_RE, '') : b64;
  let bin: string;
  try { bin = atob(cleanB64); } catch { return null; } // bad data: that picture is left out, the save goes on
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, ext };
}

/** A picture's own pixel size from its header (PNG, GIF, JPEG), for pictures that never had a size set. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const u32 = (i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  if (b[0] === 0x89 && b[1] === 0x50 && b.length > 24) return { w: u32(16), h: u32(20) };
  if (b[0] === 0x47 && b[1] === 0x49 && b.length > 10) return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: (b[i + 7] << 8) | b[i + 8], h: (b[i + 5] << 8) | b[i + 6] };
      i += 2 + len;
    }
  }
  return null;
}

const cropXml = (c: { l: number; t: number; r: number; b: number } | null) => {
  if (!c) return '';
  let out = '<a:srcRect';
  if (c.l) out += ` l="${Math.round(c.l * 100000)}"`;
  if (c.t) out += ` t="${Math.round(c.t * 100000)}"`;
  if (c.r) out += ` r="${Math.round(c.r * 100000)}"`;
  if (c.b) out += ` b="${Math.round(c.b * 100000)}"`;
  return `${out}/>`;
};

/** An in-line picture: embedded (word/media) for data URLs, a linked picture for a web address. */
function pictureXml(node: PMNode, part: Part): string {
  const src: string = node.attrs.src;
  const pkg = part.pkg;
  let blip: string;
  let own: { w: number; h: number } | null = null;
  if (src.startsWith('data:')) {
    // each picture is decoded once, however many times the document uses it
    let file = pkg.media.get(src);
    if (!file) {
      const data = bytesOf(src);
      if (!data) return '';
      file = { name: `image${pkg.media.size + 1}.${data.ext}`, own: imageSize(data.bytes), node };
      pkg.media.set(src, file);
      pkg.files[`word/media/${file.name}`] = data.bytes;
    }
    blip = `r:embed="${part.rel('image', `media/${file.name}`, false)}"`;
    if (!node.attrs.width || !node.attrs.height) own = file.own;
  } else blip = `r:link="${part.rel('image', src, true)}"`;
  const w: number = node.attrs.width ?? own?.w ?? 200;
  const h: number = node.attrs.height ?? (own ? Math.round((w * own.h) / own.w) : w);
  const cx = Math.round(w * EMU_PX), cy = Math.round(h * EMU_PX);
  const id = ++pkg.pics;
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="Picture ${id}" descr="${esc(node.attrs.alt ?? '')}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip ${blip}/>${cropXml(node.attrs.crop)}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

/** A footnote reference run; the note itself (Word's number mark, a space, then its runs) goes to footnotes.xml. */
function footnoteRun(node: PMNode, part: Part): string {
  const pkg = part.pkg;
  let content: PMNode[] = [];
  try { content = (node.attrs.content as Record<string, unknown>[]).map((j) => schema.nodeFromJSON(j)).filter((n) => n.isText || n.type.name === 'hard_break'); } catch { content = []; }
  pkg.notesPart ??= new Part(1, pkg);
  const id = pkg.notes.push('');
  pkg.notes[id - 1] = `<w:footnote w:id="${id}"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>${runsXml(schema.nodes.paragraph.create(null, content), pkg.notesPart).xml}</w:p></w:footnote>`;
  return `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
}

/** Cached XML for paragraphs that don't depend on Part relationships (no links, images, or footnotes). */
const paraXmlCache = new WeakMap<PMNode, string | Uint8Array>();
const td = new TextDecoder();

function runsXml(para: PMNode, part: Part): { xml: string; pure: boolean } {
  let runs = '';
  let open: string | null = null; // href of the hyperlink the runs are inside
  let pure = true;
  const nKids = para.childCount;
  for (let i = 0; i < nKids; i++) {
    const n = para.child(i);
    let href: string | null = null;
    const ms = n.marks;
    for (let j = 0; j < ms.length; j++) {
      if (ms[j].type.name === 'link') { href = ms[j].attrs.href; break; }
    }
    if (href !== open) {
      pure = false;
      if (open !== null) runs += '</w:hyperlink>';
      if (href !== null) { const to = href; runs += `<w:hyperlink r:id="${part.numbered((p) => p.rel('hyperlink', to, true))}">`; }
      open = href;
    }
    if (n.isText) runs += `<w:r>${rPr(ms)}${runText(n.text!)}</w:r>`;
    else if (n.type.name === 'hard_break') runs += '<w:r><w:br/></w:r>';
    else if (n.type.name === 'image') { pure = false; runs += part.numbered((p) => pictureXml(n, p)); }
    else if (n.type.name === 'footnote') { pure = false; runs += part.numbered((p) => footnoteRun(n, p)); }
  }
  if (open !== null) runs += '</w:hyperlink>';
  return { xml: runs, pure };
}

export function paragraphXml(para: PMNode, part: Part = newPart()): string {
  const cached = paraXmlCache.get(para);
  if (cached !== undefined) return typeof cached === 'string' ? cached : td.decode(cached);
  const ps = PSTYLE[para.attrs.style as string];
  const indent = para.attrs.indent;
  const ppr = (ps ? `<w:pStyle w:val="${ps}"/>` : '') + (indent ? `<w:ind w:left="${indent * 720}"/>` : '');
  const { xml, pure } = runsXml(para, part);
  const out = `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${xml}</w:p>`;
  if (pure && !part.log) paraXmlCache.set(para, out); // a run keeps its XML compressed instead
  return out;
}

const PAGE_TWIPS = 9360; // 6.5in of text width at 1in margins; 15 twips per CSS pixel
const BORDERS_ON = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`).join('');
const BORDERS_OFF = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="nil"/>`).join('');
const borders = (on: boolean) => (on ? BORDERS_ON : BORDERS_OFF);

/** A table: column widths in tblGrid, gridSpan for column spans, vMerge for row spans, shading per cell. */
function tableXml(table: PMNode, part: Part): string {
  const map = TableMap.get(table);
  const px = colWidths(table);
  const known = px.reduce<number>((a, w) => a + (w ?? 0) * 15, 0), missing = px.filter((w) => w === null).length;
  const each = missing ? Math.max(720, Math.round((PAGE_TWIPS - known) / missing)) : 0;
  const twips = px.map((w) => (w !== null ? Math.round(w * 15) : each));
  let rows = '';
  for (let r = 0; r < map.height; r++) {
    const row = table.child(r);
    let header = row.childCount > 0;
    row.forEach((c) => { if (c.type.name !== 'table_header') header = false; });
    let cells = '';
    for (let c = 0; c < map.width;) {
      const pos = map.map[r * map.width + c];
      const cell = table.nodeAt(pos)!;
      const rect = map.findCell(pos);
      const span = rect.right - rect.left;
      const top = rect.top === r;
      const w = twips.slice(c, c + span).reduce((a, x) => a + x, 0);
      const merge = rect.bottom - rect.top > 1 ? (top ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>') : '';
      const shd = cell.attrs.background ? `<w:shd w:val="clear" w:color="auto" w:fill="${hex(cell.attrs.background)}"/>` : '';
      let body = '';
      if (top) cell.forEach((p) => { body += paragraphXml(p, part); });
      cells += `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}${merge}${shd}</w:tcPr>${body || '<w:p/>'}</w:tc>`;
      c += span;
    }
    rows += `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells}</w:tr>`;
  }
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${borders(table.attrs.borders !== false)}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${twips.map((t) => `<w:gridCol w:w="${t}"/>`).join('')}</w:tblGrid>${rows}</w:tbl>`;
}

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

function docHead(doc: PMNode) {
  let links = doc.attrs.references;
  if (links?.length) {
    // Word needs an empty paragraph between adjacent tables. Count it in the saved positions.
    const gaps: number[] = [];
    doc.forEach((node, pos, i) => {
      if (i && node.type.name === 'table' && doc.child(i - 1).type.name === 'table') gaps.push(pos);
    });
    const shift = (pos: number) => pos + 2 * gaps.filter(gap => gap < pos).length;
    if (gaps.length) links = links.map((l: Record<string, number>) => ({
      ...l, from: shift(l.from), to: shift(l.to), start: shift(l.start), end: shift(l.end),
    }));
  }
  const extra = links?.length ? ` xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:f="urn:falcon:references" mc:Ignorable="f" f:links="${esc(JSON.stringify(links))}"` : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}${extra}><w:body>`;
}
const DOC_TAIL = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>';

export function documentXml(doc: PMNode, part: Part = newPart()): string {
  const nKids = doc.childCount;
  const body = new Array<string>(nKids + 2);
  let k = 0;
  body[k++] = docHead(doc);
  let prevTable = false;
  for (let i = 0; i < nKids; i++) {
    const n = doc.child(i);
    const isTable = n.type.name === 'table';
    // two tables in a row would merge into one in Word: a paragraph keeps them apart
    if (isTable && prevTable) body[k++] = '<w:p/>';
    body[k++] = isTable ? tableXml(n, part) : paragraphXml(n, part);
    prevTable = isTable;
  }
  // Word wants a paragraph after a table that ends the document
  if (prevTable) body[k++] = '<w:p/>';
  body[k++] = DOC_TAIL;
  body.length = k;
  return body.join('');
}

/** Time-sliced XML build + UTF-8 encode for large docs in the browser so first-save never freezes the UI thread
 *  and the encoded Uint8Array transfers zero-copy to the zip worker (avoiding a 10-30 MB string structured clone). */
async function documentXmlBytesAsync(doc: PMNode, part: Part): Promise<Uint8Array> {
  const nKids = doc.childCount;
  const chunks: Uint8Array[] = [te.encode(docHead(doc))];
  const gap = te.encode('<w:p/>'), tail = te.encode(DOC_TAIL);
  let total = chunks[0].length + tail.length;
  let prevTable = false;
  let sliceStart = performance.now();
  for (let i = 0; i < nKids; i++) {
    const n = doc.child(i), isTable = n.type.name === 'table';
    if (isTable && prevTable) { chunks.push(gap); total += gap.length; }
    const cached = paraXmlCache.get(n);
    let bytes: Uint8Array;
    if (cached instanceof Uint8Array) bytes = cached;
    else {
      bytes = te.encode(isTable ? tableXml(n, part) : paragraphXml(n, part));
      // Only pure paragraphs enter the cache. Keep bytes instead of a second
      // copy as XML. Tables and relationships are rebuilt with the current IDs.
      if (paraXmlCache.has(n)) paraXmlCache.set(n, bytes);
    }
    chunks.push(bytes);
    total += bytes.length;
    prevTable = isTable;
    if ((i & 127) === 127 && performance.now() - sliceStart > 4) {
      await new Promise<void>((r) => setTimeout(r, 0));
      sliceStart = performance.now();
    }
  }
  if (prevTable) { chunks.push(gap); total += gap.length; }
  chunks.push(tail);
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
    if ((i & 255) === 255 && performance.now() - sliceStart > 4) {
      await new Promise<void>((r) => setTimeout(r, 0));
      sliceStart = performance.now();
    }
  }
  return out;
}

const footnotesXml = (notes: string[]) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes ${NS}><w:footnote w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>${notes.join('')}</w:footnotes>`;
const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr></w:settings>`;

const contentTypes = (exts: string[], notes: boolean) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${
  exts.map((e) => `<Default Extension="${e}" ContentType="${EXT_TO_MIME[e]}"/>`).join('')
}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${
  notes ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' : ''
}</Types>`;
const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

export async function docToDocx(doc: PMNode): Promise<Uint8Array> {
  if (nativeDeflate()) {
    try { return writeZip(await packedEntries(doc)); } catch { /* the page can still do it alone */ }
  }
  return packageDoc(doc, typeof Worker !== 'undefined');
}

// ---------- The desktop app: only what changed since the last save is written and compressed ----------

/**
 * A run of blocks with its XML compressed on its own (zip.ts). It's found again by its first block, and stands for as
 * long as the document holds the same blocks and they'd get the same numbers.
 */
type Run = { nodes: PMNode[]; length: number; gap: boolean; log: Numbered[]; packed: Promise<Packed> };
const runs = new WeakMap<PMNode, Run>();
const picturePacks = new WeakMap<PMNode, Promise<Packed>>();
/** XML in a run. Bigger compresses better, smaller makes a small edit cheaper: at this size the file grows by 0 to 2%. */
const RUN_XML = 512 * 1024;
const isTable = (n: PMNode) => n.type.name === 'table';

function pack(bytes: Uint8Array, stored = false): Promise<Packed> {
  const size = bytes.length; // the bytes themselves aren't kept
  return nativeDeflate()!(bytes, stored).then((r) => ({ ...r, size }));
}

/** The run starting at block `i`, if it still holds. */
function knownRun(doc: PMNode, i: number, gap: boolean, part: Part): Run | null {
  const run = runs.get(doc.child(i));
  if (!run || run.gap !== gap || i + run.nodes.length > doc.childCount) return null;
  for (let k = 1; k < run.nodes.length; k++) if (doc.child(i + k) !== run.nodes[k]) return null;
  const { pkg } = part, pics = pkg.pics, notes = pkg.notes.length;
  if (run.log.every((x) => x.make(part) === x.xml)) return run;
  // written again from here: links and files keep the ids they just got, these count up
  pkg.pics = pics;
  pkg.notes.length = notes;
  return null;
}

/** `edited`: a run was here, so it may grow past the usual size to end where it did. */
function buildRun(doc: PMNode, i: number, gap: boolean, part: Part, edited: boolean): Run {
  const nodes: PMNode[] = [];
  const log: Numbered[] = part.log = [];
  let xml = '', prevTable = gap, most = edited ? RUN_XML * 1.5 : RUN_XML;
  try {
    for (; i < doc.childCount && xml.length < most; i++) {
      const n = doc.child(i), table = isTable(n);
      const next = nodes.length ? runs.get(n) : undefined;
      if (next) {
        // the next run, as it was before this edit: stop there, unless that leaves a crumb it has room for
        if (xml.length > RUN_XML / 4 || xml.length + next.length > RUN_XML * 2) break;
        runs.delete(n);
        most = RUN_XML * 2;
      }
      if (table && prevTable) xml += '<w:p/>';
      xml += table ? tableXml(n, part) : paragraphXml(n, part);
      prevTable = table;
      nodes.push(n);
    }
  } finally { part.log = null; }
  const packed = pack(te.encode(xml));
  const run = { nodes, length: xml.length, gap, log, packed };
  packed.catch(() => { if (runs.get(nodes[0]) === run) runs.delete(nodes[0]); });
  return run;
}

/** The parts of the .docx, compressed. `stop` (nobody is waiting): in small turns, and null once it says so. */
async function packedEntries(doc: PMNode): Promise<Entry[]>;
async function packedEntries(doc: PMNode, stop: () => boolean): Promise<Entry[] | null>;
async function packedEntries(doc: PMNode, stop?: () => boolean): Promise<Entry[] | null> {
  const hasNotes = holdsNotes(doc);
  const pkg = new Package(), part = new Part(hasNotes ? 4 : 2, pkg);
  const waits: Promise<Packed>[] = [];
  let turn = performance.now(), prevTable = false, found = false; // the run before this one held
  for (let i = 0; i < doc.childCount;) {
    const gap = prevTable && isTable(doc.child(i));
    let run = knownRun(doc, i, gap, part);
    if (!run) {
      run = buildRun(doc, i, gap, part, i > 0 ? found : runs.has(doc.child(0)));
      runs.set(run.nodes[0], run);
      found = false;
      if (stop && waits.length) await waits[waits.length - 1]; // two at a time
      if (stop) turn = 0;
    } else found = true;
    if (performance.now() - turn > 4) { await nextTurn(); turn = performance.now(); if (stop?.()) return null; } // a run that held can hold big pictures
    waits.push(run.packed);
    i += run.nodes.length;
    prevTable = isTable(run.nodes[run.nodes.length - 1]);
  }
  const entries: Entry[] = [];
  for (const [name, v] of Object.entries(packageParts(pkg, part, hasNotes))) {
    if (v === null) { // word/document.xml
      const head = te.encode(docHead(doc)), tail = te.encode((prevTable ? '<w:p/>' : '') + DOC_TAIL);
      const e: Entry = { name, size: head.length, crc: crc32(head), deflated: true, data: [storedBlocks(head)] };
      for (const p of await Promise.all(waits)) { e.crc = joinCrc(e.crc, p.crc, p.size); e.size += p.size; e.data.push(p.data!); }
      e.crc = joinCrc(e.crc, crc32(tail), tail.length); e.size += tail.length; e.data.push(storedBlocks(tail, true));
      entries.push(e);
    } else if (typeof v === 'string') {
      const bytes = te.encode(v);
      entries.push({ name, size: bytes.length, crc: crc32(bytes), deflated: true, data: [deflateSync(bytes, { level: 1 })] });
    } else {
      const { node } = [...pkg.media.values()].find((m) => name === `word/media/${m.name}`)!;
      let packed = picturePacks.get(node);
      if (!packed) {
        picturePacks.set(node, (packed = pack(v, STORED.test(name))));
        packed.catch(() => picturePacks.delete(node));
        if (stop) { await packed; if (stop()) return null; }
      }
      const { size, crc, data } = await packed;
      entries.push({ name, size, crc, deflated: !!data, data: data ? [data, DEFLATE_END] : [v] });
    }
  }
  return entries;
}

/** Compress ahead what the next save of `doc` needs, while nothing else is going on. `stale` ends it early. */
export async function warmDocx(doc: PMNode, stale: () => boolean): Promise<void> {
  if (nativeDeflate()) await packedEntries(doc, stale).catch(() => { /* the save does it */ });
}

const nextTurn = () => {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return s?.yield ? s.yield() : new Promise<void>((r) => setTimeout(r, 0)); // a chain of timeouts waits 4 ms each
};

function holdsNotes(doc: PMNode): boolean {
  let found = false;
  if (!hasNoFootnotes(doc)) doc.descendants((n) => { if (n.type.name === 'footnote') found = true; return !found; });
  return found;
}

/** Every part of the package in its order, with null where document.xml goes. */
function packageParts(pkg: Package, part: Part, hasNotes: boolean): Record<string, string | Uint8Array | null> {
  const fixed = `<Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/>${hasNotes ? `<Relationship Id="rId2" Type="${REL}/footnotes" Target="footnotes.xml"/><Relationship Id="rId3" Type="${REL}/settings" Target="settings.xml"/>` : ''}`;
  const exts = [...new Set([...pkg.media.values()].map((m) => m.name.split('.').pop()!))];
  const notes: Record<string, string> = hasNotes ? { 'word/footnotes.xml': footnotesXml(pkg.notes), 'word/settings.xml': SETTINGS } : {};
  if (pkg.notesPart?.rels.size) notes['word/_rels/footnotes.xml.rels'] = pkg.notesPart.relsXml();
  return {
    '[Content_Types].xml': contentTypes(exts, hasNotes),
    '_rels/.rels': RELS,
    'word/document.xml': null,
    'word/_rels/document.xml.rels': part.relsXml(fixed),
    'word/styles.xml': STYLES_XML,
    ...notes,
    ...pkg.files,
  };
}

async function packageDoc(doc: PMNode, worker: boolean): Promise<Uint8Array> {
  const hasNotes = holdsNotes(doc);
  // rId1 is styles.xml; with footnotes, rId2 and rId3 are footnotes.xml and settings.xml
  const pkg = new Package();
  const part = new Part(hasNotes ? 4 : 2, pkg);
  const useWorker = worker && doc.childCount >= 400;
  const docPart: string | Uint8Array = useWorker ? await documentXmlBytesAsync(doc, part) : documentXml(doc, part);
  const docLen = typeof docPart === 'string' ? docPart.length : docPart.byteLength;
  const files = { ...packageParts(pkg, part, hasNotes), 'word/document.xml': docPart } as Record<string, string | Uint8Array>;
  // Pack medium/large files in one persistent worker so the window never freezes while saving
  if (worker && docLen >= ASYNC_ZIP_MIN) {
    // Transfer detaches the XML and image buffers, including on a worker error.
    // Retry once from the immutable document, with fresh bytes.
    return inWorker(files).catch(() => packageDoc(doc, false));
  }
  const bytes: Zippable = {};
  for (const [name, v] of Object.entries(files)) {
    const raw = typeof v === 'string' ? te.encode(v) : v;
    bytes[name] = [raw, { level: STORED.test(name) ? 0 : 1 }];
  }
  return zipSync(bytes, { mtime: Date.now() });
}

let zipWorkerPromise: Promise<Worker> | null = null;
let zipJobId = 0;
const zipJobs = new Map<number, { resolve: (b: Uint8Array) => void; reject: (e: Error) => void }>();

function getZipWorker(): Promise<Worker> {
  return (zipWorkerPromise ??= import('./zip-worker?worker&inline').then(({ default: ZipWorker }) => {
    const w = new ZipWorker();
    w.onmessage = (e: MessageEvent<{ id: number; out?: Uint8Array; error?: string }>) => {
      const job = zipJobs.get(e.data.id);
      if (!job) return;
      zipJobs.delete(e.data.id);
      if (e.data.error || !e.data.out) job.reject(new Error(e.data.error ?? 'zip failed'));
      else job.resolve(e.data.out);
    };
    w.onerror = w.onmessageerror = (e: ErrorEvent | MessageEvent) => {
      const err = new Error(('message' in e && e.message) || 'zip worker error');
      w.onerror = w.onmessageerror = null;
      for (const job of zipJobs.values()) job.reject(err);
      zipJobs.clear();
      w.terminate();
      zipWorkerPromise = null;
    };
    return w;
  }).catch((e) => {
    zipWorkerPromise = null;
    throw e;
  }));
}

async function inWorker(files: Record<string, string | Uint8Array>): Promise<Uint8Array> {
  const pending = getZipWorker();
  const w = await pending;
  // Another save might have terminated the worker while we waited. Sending
  // to a terminated worker silently drops the message, leaving this save stuck.
  if (pending !== zipWorkerPromise) throw new Error('zip worker stopped');
  const id = ++zipJobId;
  return await new Promise<Uint8Array>((resolve, reject) => {
    const transfer: Transferable[] = [];
    for (const v of Object.values(files)) {
      if (v instanceof Uint8Array && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength) {
        transfer.push(v.buffer);
      }
    }
    zipJobs.set(id, { resolve, reject });
    try { w.postMessage({ id, files }, transfer); }
    catch (err) { zipJobs.delete(id); reject(err); }
  });
}
const ASYNC_ZIP_MIN = 250_000;
