/**
 * A PDF opened as a Falcon document. Debate PDFs are mostly Google Docs downloads, which keep what a card needs as
 * drawing: the paragraphs and their heading levels in the PDF's tags, bold and italics in the font names, highlights
 * as filled boxes behind the words and underlines as lines under them. Those are read back into paragraphs with
 * Falcon's marks, then Auto-Format gives the rest (cites, tags written as bold text) Verbatim's styles.
 * Text only: pictures and a scan's page images are left out.
 */
import { Mark, type Node as PMNode } from 'prosemirror-model';
import { HIGHLIGHTS, schema, type ParaStyle } from '../editor/schema';
import { inferVerbatim } from '../editor/doc-tools/verbatim';

const M = schema.marks;
type Matrix = number[];
type Box = { x0: number; y0: number; x1: number; y1: number };
type Fill = Box & { color: string };
type Line = { x0: number; x1: number; y: number };
type Link = Box & { href: string };
/** One piece of text as drawn: where its baseline starts, how wide and tall, its font, and which tagged paragraph holds it. */
export type Item = { str: string; x: number; y: number; w: number; size: number; font: string; para: object | null; role: string };
export type PageData = { items: Item[]; fills: Fill[]; lines: Line[]; boxes: Box[]; links: Link[] };

const HL_BY_HEX = new Map(Object.entries(HIGHLIGHTS).filter(([k]) => k !== 'deepTurquoise' && k !== 'black').map(([k, v]) => [v.toUpperCase(), k]));
const ROLE: Record<string, ParaStyle> = { H1: 'pocket', H2: 'hat', H3: 'block', H4: 'tag' };
/** Tags for words within a paragraph, not paragraphs. */
const INLINE_ROLES = new Set(['NonStruct', 'Span', 'Link', 'Annot', 'Quote', 'Code', 'Reference', 'BibEntry', 'Note', 'Em', 'Strong', 'Sub', 'Lbl', 'Ruby', 'Warichu', 'Formula']);
const EDGE = new Set([M.underline, M.emphasis, M.highlight, M.shading]);
const inside = (b: Box, x: number, y: number) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;
/**
 * Helvetica's widths (thousandths of an em) for printable ASCII: Arial, Google Docs' default, has the same ones, and
 * other sans fonts are close. A piece of text says only how wide it is all together, so these place each letter in it,
 * which is what decides where an underline or highlight that stops mid-piece starts and ends.
 */
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const glyphWidth = (ch: string) => { const c = ch.charCodeAt(0); return c >= 32 && c <= 126 ? HELV[c - 32] : /[‘’‚']/.test(ch) ? 222 : /[“”„]/.test(ch) ? 333 : 556; };

/** The marks on one character of `it`, centred at x. */
function charMarks(it: Item, x: number, page: PageData): Mark[] {
  const marks: Mark[] = [];
  const mid = it.y + it.size * 0.3; // halfway up a lowercase letter
  if (/bold|black|heavy|semibold|demi/i.test(it.font)) marks.push(M.bold.create());
  if (/italic|oblique/i.test(it.font)) marks.push(M.italic.create());
  const pt = Math.round(it.size * 2) / 2;
  if (pt !== 11 && pt >= 1 && pt <= 1638) marks.push(M.size.create({ pt })); // sizes Word can save
  const link = page.links.find((l) => inside(l, x, mid));
  if (link) marks.push(M.link.create({ href: link.href }));
  if (page.boxes.some((b) => inside(b, x, mid) && b.y1 - b.y0 < it.size * 2.2)) marks.push(M.emphasis.create());
  // a line under the baseline (a strikethrough runs through the letters instead); a link's own underline isn't one
  else if (!link && page.lines.some((l) => x >= l.x0 && x <= l.x1 && l.y <= it.y + it.size * 0.05 && l.y >= it.y - it.size * 0.35)) marks.push(M.underline.create());
  // the last box drawn behind the letter: highlighter colors are highlights, any other color a background color
  for (let k = page.fills.length - 1; k >= 0; k--) {
    const f = page.fills[k];
    if (!inside(f, x, mid) || f.y1 - f.y0 > it.size * 3) continue;
    const hl = HL_BY_HEX.get(f.color);
    marks.push(hl ? M.highlight.create({ color: hl }) : M.shading.create({ color: f.color }));
    break;
  }
  return Mark.setFrom(marks) as Mark[];
}

/** A paragraph as read; `full` when its last line ran to the right margin (it may go on over the page). */
type Built = { style: ParaStyle; runs: { text: string; marks: Mark[] }[]; endX: number; size: number; full: boolean };

/** Pages of drawn text into paragraphs: by the PDF's tags when it has them, else by line spacing and short lines. */
export function buildParagraphs(pages: PageData[]): Built[] {
  const out: Built[] = [];
  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi];
    const right = Math.max(0, ...page.items.map((it) => it.x + it.w));
    let cur: Built | null = null, key: object | null = null, last: Item | null = null;
    let pitch = 0; // the untagged paragraph's last line-to-line distance
    let lineSize = 0, prevLineSize = 0; // the biggest letters on this line and the one before
    const add = (text: string, marks: Mark[]) => {
      const r = cur!.runs[cur!.runs.length - 1];
      if (r && r.marks.length === marks.length && r.marks.every((m, i) => m.eq(marks[i]))) r.text += text;
      else cur!.runs.push({ text, marks });
    };
    for (const it of page.items) {
      if (!it.str) continue;
      const newLine = !!last && Math.abs(it.y - last.y) > Math.min(it.size, last.size) * 0.3;
      if (newLine) { prevLineSize = lineSize; lineSize = 0; }
      lineSize = Math.max(lineSize, it.size);
      let breakHere = !cur;
      if (cur && it.para && key) breakHere = it.para !== key;
      else if (cur && newLine) {
        // untagged: a line that stopped short of the margin with room for the next line's first word ends the paragraph
        // (a wrapped line would have taken it), and so does a gap well past the paragraph's line spacing. Google Docs
        // spaces each line by its biggest letters, so 8 pt lines can sit 20 pt apart
        const gap = last!.y - it.y, word = it.str.trimStart().split(/\s/)[0];
        const wordW = (it.w * [...word].reduce((x, ch) => x + glyphWidth(ch), 0)) / Math.max(1, [...it.str].reduce((x, ch) => x + glyphWidth(ch), 0));
        breakHere = gap < 0 || cur.endX + it.size * 0.3 + wordW < right - 1 || (pitch ? gap > pitch * 1.4 + 1 : gap > Math.max(it.size, prevLineSize) * 1.5);
        pitch = breakHere ? 0 : gap;
      }
      if (breakHere) {
        // a paragraph carried over from the last page: it ran to the margin and this one doesn't start a sentence
        const prev = out[out.length - 1];
        const carried = !cur && prev && prev.style === 'normal' && (ROLE[it.role] ?? 'normal') === 'normal' && prev.full && /^[a-z(,;]/.test(it.str.trimStart()) && !/[.?!:"”]\s*$/.test(prev.runs.map((r) => r.text).join(''));
        if (carried) { cur = prev; add(' ', cur.runs[cur.runs.length - 1]?.marks ?? []); }
        else { cur = { style: ROLE[it.role] ?? 'normal', runs: [], endX: 0, size: it.size, full: false }; out.push(cur); }
      } else if (last) {
        // a space where lines wrap or a gap between pieces stands for one
        const before = cur!.runs[cur!.runs.length - 1]?.text ?? '';
        const gap = it.x - (last.x + last.w);
        if ((newLine || gap > it.size * 0.15) && !/\s$/.test(before) && !/^\s/.test(it.str)) add(' ', charMarks(last, last.x + last.w, page));
      }
      key = it.para;
      const chars = [...it.str], widths = chars.map(glyphWidth), total = widths.reduce((x, y) => x + y, 0);
      let at = 0;
      chars.forEach((ch, k) => { add(ch, charMarks(it, it.x + (it.w * (at + widths[k] / 2)) / total, page)); at += widths[k]; });
      cur!.endX = it.x + it.w;
      cur!.size = it.size;
      last = it;
    }
    if (cur) cur.full = cur.endX >= right - cur.size * 4;
  }
  return out;
}

/** The paragraphs as a document, with Verbatim's styles found. */
export function paragraphsToDoc(paras: Built[]): PMNode {
  const nodes: PMNode[] = [];
  for (const p of paras) {
    const runs = p.runs.map((r) => ({ ...r, text: r.text.replace(/[\u0000-\u0008\u000b-\u001f]/g, '') })).filter((r) => r.text);
    // trim the edges, so a paragraph doesn't start or end with the spaces between drawn pieces
    while (runs.length && !runs[0].text.trimStart()) runs.shift();
    while (runs.length && !runs[runs.length - 1].text.trimEnd()) runs.pop();
    if (!runs.length) continue;
    runs[0].text = runs[0].text.trimStart();
    runs[runs.length - 1].text = runs[runs.length - 1].text.trimEnd();
    // a heading's style gives it its bold and size
    const heading = p.style !== 'normal';
    const chars = runs.flatMap((r) => [...r.text].map((ch) => ({ ch, marks: heading ? r.marks.filter((m) => m.type !== M.bold && m.type !== M.size) : r.marks })));
    // a space keeps an underline or highlight only when the words on both sides have it (where a drawn line or box
    // reaches past a word's edge, it shouldn't take the space with it)
    const word = (k: number, step: number) => { while (chars[k] && /\s/.test(chars[k].ch)) k += step; return chars[k]?.marks ?? []; };
    chars.forEach((c, k) => {
      if (!/\s/.test(c.ch)) return;
      const a = word(k, -1), b = word(k, 1);
      c.marks = c.marks.filter((m) => !EDGE.has(m.type) || (m.isInSet(a) && m.isInSet(b)));
    });
    const kids: PMNode[] = [];
    for (let k = 0; k < chars.length;) {
      let e = k + 1;
      while (e < chars.length && Mark.sameSet(chars[e].marks, chars[k].marks)) e++;
      kids.push(schema.text(chars.slice(k, e).map((c) => c.ch).join(''), chars[k].marks));
      k = e;
    }
    nodes.push(schema.nodes.paragraph.create({ style: p.style }, kids));
  }
  if (!nodes.length) throw new Error('this PDF has no text to read (a scan, maybe)');
  const raw = schema.nodes.doc.create(null, nodes);
  return schema.nodes.doc.create(null, inferVerbatim(raw));
}

const mul = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const apply = (m: Matrix, x: number, y: number) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

type PdfJs = typeof import('pdfjs-dist');
let pdfjsLoad: Promise<PdfJs> | null = null;
/** pdf.js, loaded the first time a PDF opens; in a page, its parsing runs in a worker. */
export function loadPdfJs(): Promise<PdfJs> {
  return (pdfjsLoad ??= (async () => {
    const pdfjs = await import('pdfjs-dist');
    if (typeof window !== 'undefined' && typeof Worker !== 'undefined' && !pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    }
    return pdfjs;
  })());
}

/** A page's text, boxes, lines and links, in the page's own coordinates (points, y up). */
async function readPage(pdfjs: PdfJs, page: Awaited<ReturnType<Awaited<ReturnType<PdfJs['getDocument']>['promise']>['getPage']>>): Promise<PageData> {
  const content = await page.getTextContent({ includeMarkedContent: true });
  // a page with no text (a scan, a picture): its drawing would only decode pictures for nothing
  if (!content.items.some((i) => 'str' in i && i.str.trim())) return { items: [], fills: [], lines: [], boxes: [], links: [] };
  const [ops, annots, tree] = await Promise.all([page.getOperatorList(), page.getAnnotations(), page.getStructTree().catch(() => null)]);
  // marked content id → the tagged paragraph it's in, and that paragraph's role. Words inside a paragraph can have
  // their own tags (a link, or each formatted stretch: Chrome tags every one), which belong to the paragraph
  const owner = new Map<string, { el: object; role: string }>();
  type SNode = { type?: string; id?: string; role?: string; children?: SNode[] };
  const walk = (n: SNode, block: SNode | null) => {
    for (const c of n.children ?? []) {
      if (c.type === 'content' && c.id && block?.role) owner.set(c.id, { el: block, role: block.role });
      else if (c.children) walk(c, c.role && !INLINE_ROLES.has(c.role) ? c : block);
    }
  };
  if (tree) walk(tree as SNode, null);
  const items: Item[] = [];
  const stack: (string | null)[] = [];
  const fontName = (f: string) => { try { return (page.commonObjs.get(f) as { name?: string })?.name ?? ''; } catch { return ''; } };
  for (const raw of content.items as ({ type?: string; id?: string; tag?: string } & { str?: string; transform?: number[]; width?: number; fontName?: string })[]) {
    if (raw.type === 'beginMarkedContentProps' || raw.type === 'beginMarkedContent') { stack.push(raw.tag === 'Artifact' ? 'artifact' : raw.id ?? stack[stack.length - 1] ?? null); continue; }
    if (raw.type === 'endMarkedContent') { stack.pop(); continue; }
    if (raw.str === undefined || !raw.transform) continue;
    const id = stack[stack.length - 1] ?? null;
    if (id === 'artifact') continue; // page numbers, running headers
    const t = raw.transform, own = id ? owner.get(id) : undefined;
    items.push({ str: raw.str, x: t[4], y: t[5], w: raw.width ?? 0, size: Math.hypot(t[2], t[3]) || 11, font: fontName(raw.fontName ?? ''), para: own?.el ?? null, role: own?.role ?? 'P' });
  }
  const fills: Fill[] = [], lines: Line[] = [], boxes: Box[] = [];
  const O = pdfjs.OPS;
  type G = { ctm: Matrix; fill: string | null; stroke: string | null };
  let g: G = { ctm: [1, 0, 0, 1, 0, 0], fill: null, stroke: null };
  const saved: G[] = [];
  const hex = (a: unknown) => (typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a) ? a.toUpperCase() : null);
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], a = ops.argsArray[i];
    if (fn === O.save) saved.push({ ...g });
    else if (fn === O.restore) g = saved.pop() ?? g;
    else if (fn === O.transform) g.ctm = mul(g.ctm, a);
    else if (fn === O.setFillRGBColor) g.fill = hex(a[0]);
    else if (fn === O.setStrokeRGBColor) g.stroke = hex(a[0]);
    else if (fn === O.constructPath) {
      const [op, , mm] = a as [number, unknown, number[] | null];
      if (!mm) continue;
      const [ax, ay] = apply(g.ctm, mm[0], mm[1]), [bx, by] = apply(g.ctm, mm[2], mm[3]);
      const b = { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
      const stroked = op === O.stroke || op === O.closeStroke, filled = op === O.fill || op === O.eoFill || op === O.fillStroke || op === O.eoFillStroke;
      const color = stroked ? g.stroke : g.fill;
      if (!color || color === '#FFFFFF') continue;
      if (b.y1 - b.y0 <= 1.5 && b.x1 - b.x0 > 1) lines.push({ x0: b.x0, x1: b.x1, y: (b.y0 + b.y1) / 2 });
      else if (stroked) boxes.push(b);
      else if (filled) fills.push({ ...b, color });
    }
  }
  const links: Link[] = [];
  for (const an of annots as { subtype?: string; url?: string; rect?: number[] }[]) {
    if (an.subtype === 'Link' && an.url && an.rect) links.push({ x0: Math.min(an.rect[0], an.rect[2]), y0: Math.min(an.rect[1], an.rect[3]), x1: Math.max(an.rect[0], an.rect[2]), y1: Math.max(an.rect[1], an.rect[3]), href: an.url });
  }
  return { items, fills, lines, boxes, links };
}

/** True for a PDF's bytes. */
export const isPdf = (data: Uint8Array) => data.length > 4 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46; // %PDF

export async function pdfToDoc(data: Uint8Array): Promise<PMNode> {
  return paragraphsToDoc(buildParagraphs(await readPdf(data)));
}

/** Each page's drawn text, boxes, lines and links. */
export async function readPdf(data: Uint8Array): Promise<PageData[]> {
  const pdfjs = await loadPdfJs();
  // pdf.js takes the buffer over: give it a copy so the caller's bytes stay usable
  const task = pdfjs.getDocument({ data: data.slice(), fontExtraProperties: true, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const pages: PageData[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      pages.push(await readPage(pdfjs, page));
      page.cleanup();
    }
    return pages;
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === 'PasswordException') throw new Error('this PDF is password protected');
    if (name === 'InvalidPDFException') throw new Error("this file isn't a PDF Falcon can read");
    throw e;
  } finally {
    void task.destroy();
  }
}
