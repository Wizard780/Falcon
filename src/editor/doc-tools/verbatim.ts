/**
 * Auto-Format to Verbatim: a file that came in without Verbatim's styles (a Google Docs download, a PDF) gets them
 * back from how its text looks. Only body paragraphs change, and never their text:
 * - a cite is a paragraph opening with a bold name and year ("Shipman 26 [Alan Shipman…"), or a short bold name right
 *   before its bracket ("ICAN […"); its bold opening becomes Cite
 * - a tag is a bold or bigger-than-card-text paragraph with a cite under it
 * - other bold lines bigger than the card text are headings: at tag size, a block over the cards below it or else an
 *   analytic; bigger, a block, hat or pocket by size
 * - card text: the size most of the read text is in becomes the normal size, bold underlined words become emphasis,
 *   and a card marked only in bold (no underlining anywhere) gets its bold as underlining
 */
import { Fragment, Mark, Slice, type Node as PMNode } from 'prosemirror-model';
import type { Command } from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import { isReading } from '../read';
import { replaceBlocks } from '../replace-ranges-step';
import { schema, type ParaStyle } from '../schema';

const M = schema.marks;
const NATURAL = 11;
/** Verbatim's heading sizes, for files whose headings are already near them. */
const VERBATIM_PT: [number, ParaStyle][] = [[16, 'block'], [22, 'hat'], [26, 'pocket']];

const ptOf = (marks: readonly Mark[]) => marks.find((m) => m.type === M.size)?.attrs.pt as number | undefined ?? NATURAL;
const isBold = (marks: readonly Mark[]) => marks.some((m) => m.type === M.bold || m.type === M.cite || m.type === M.emphasis);
const isRead = (marks: readonly Mark[]) => marks.some((m) => m.type === M.underline || m.type === M.emphasis || m.type === M.highlight || m.type === M.shading);
const solid = (s: string) => s.replace(/\s/g, '').length;

type Para = { node: PMNode; text: string; chars: number; boldFrac: number; litFrac: number; size: number; headBold: boolean; headCite: boolean; headYear: boolean; headBracket: boolean; citey: boolean };

/** Where a cite's name and date are: the start, up to a bracket or parenthesis, at most 100 characters. */
function headLength(text: string) {
  const m = text.search(/[[(]/);
  return Math.min(m < 0 ? text.length : m, 100);
}
const YEAR = /(?:^|[^\d])(?:'?\d{2}|(?:19|20)\d{2})(?:[^\d]|$)/;

function measure(node: PMNode): Para {
  const text = node.textContent;
  const head = headLength(text);
  let chars = 0, bold = 0, lit = 0, headBold = false, headCite = false, off = 0;
  const sizes = new Map<number, number>();
  node.forEach((c) => {
    const t = c.text ?? '', n = solid(t);
    chars += n;
    if (c.marks.some((m) => m.type === M.highlight || m.type === M.shading)) lit += n;
    if (isBold(c.marks)) { bold += n; if (off < head && solid(t.slice(0, head - off))) headBold = true; }
    if (off < head && c.marks.some((m) => m.type === M.cite)) headCite = true;
    const pt = ptOf(c.marks);
    sizes.set(pt, (sizes.get(pt) ?? 0) + n);
    off += t.length;
  });
  let size = NATURAL, most = -1;
  for (const [pt, n] of sizes) if (n > most) { most = n; size = pt; }
  const headYear = YEAR.test(text.slice(0, head));
  // a short name and then the bracket, with no date ("ICAN [Nuclear Weapons, xx-xx-xxxx…"): a cite's bracket runs on
  // with commas, where a card's alteration closes fast ("It [the NPT] fails")
  const headBracket = head <= 40 && text[head] === '[' && /\p{L}{2}/u.test(text.slice(0, head)) && /^\[[^\]]{30,}/.test(text.slice(head)) && text.slice(head, head + 60).includes(',');
  return {
    node, text, chars, boldFrac: chars ? bold / chars : 0, litFrac: chars ? lit / chars : 0, size, headBold, headCite, headYear, headBracket,
    // looks like a cite line even unbolded: a year, a link or a bracket early on
    citey: chars > 15 && (YEAR.test(text.slice(0, 200)) || /https?:\/\/|\[/.test(text.slice(0, 200))),
  };
}

/** The size most read text (underlined, highlighted) in body paragraphs is in; else most body text that isn't a bold line. */
function bodySize(paras: (Para | null)[]): number {
  const read = new Map<number, number>(), all = new Map<number, number>();
  for (const p of paras) {
    if (!p || p.node.attrs.style !== 'normal') continue;
    p.node.forEach((c) => {
      const n = solid(c.text ?? ''), pt = ptOf(c.marks);
      if (p.boldFrac < 0.9) all.set(pt, (all.get(pt) ?? 0) + n);
      if (isRead(c.marks)) read.set(pt, (read.get(pt) ?? 0) + n);
    });
  }
  const top = (m: Map<number, number>) => { let b = NATURAL, most = 0; for (const [k, v] of m) if (v > most) { most = v; b = k; } return most ? b : null; };
  return top(read) ?? top(all) ?? NATURAL;
}

/** A paragraph's runs, each one's marks rewritten by `f` (null: unchanged), joined back up. */
function remark(node: PMNode, f: (marks: readonly Mark[], from: number, to: number) => readonly Mark[] | null): PMNode {
  const kids: PMNode[] = [];
  let off = 0, changed = false;
  node.forEach((c) => {
    const len = c.isText ? c.text!.length : 1;
    const next = c.isText ? f(c.marks, off, off + len) : null;
    if (next && !(next.length === c.marks.length && next.every((m, i) => m.eq(c.marks[i])))) { changed = true; kids.push(c.mark(next as Mark[])); }
    else kids.push(c);
    off += len;
  });
  return changed ? node.type.create(node.attrs, kids, node.marks) : node;
}

const without = (marks: readonly Mark[], ...types: unknown[]) => marks.filter((m) => !types.includes(m.type));

/**
 * The document's top-level paragraphs with Verbatim styles inferred. Same number of children, same text; a child
 * that doesn't change is the same node. `only` limits the paragraphs that may change (by index).
 */
export function inferVerbatim(doc: PMNode, only?: (i: number) => boolean): PMNode[] {
  const nodes: PMNode[] = [];
  doc.forEach((n) => nodes.push(n));
  const paras = nodes.map((n) => (n.type === schema.nodes.paragraph ? measure(n) : null));
  const base = bodySize(paras);
  // a size as it is once the card text's size becomes the normal size, so a second run sees the sizes this one did
  const eff = (pt: number) => (Math.abs(pt - base) < 0.25 ? NATURAL : pt);
  const big = (p: Para) => eff(p.size) > NATURAL + 0.5;
  const style: ParaStyle[] = nodes.map((n) => (n.type === schema.nodes.paragraph ? n.attrs.style : 'normal'));
  const mayChange = (i: number) => !!paras[i] && paras[i]!.node.attrs.style === 'normal' && (!only || only(i));
  // the next paragraph with text
  const next = (i: number) => { for (let j = i + 1; j < paras.length; j++) if (!paras[j] || paras[j]!.chars) return j; return -1; };
  const prev = (i: number) => { for (let j = i - 1; j >= 0; j--) if (!paras[j] || paras[j]!.chars) return j; return -1; };
  const strongCite = (p: Para | null) => !!p && p.node.attrs.style === 'normal' && p.boldFrac < 0.7 && (p.headCite || (p.headBold && (p.headYear || p.headBracket)));
  // highlighted text is read card text, never a heading
  const heading = (p: Para) => p.chars > 0 && p.chars <= 400 && p.boldFrac >= 0.9 && p.litFrac < 0.3;

  // tags: bold paragraphs with a cite under them
  const tagSizes: number[] = [];
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    // a cite under a tag can be bigger than the card text (and a card's bold opening can look like a cite)
    if (!p || !mayChange(i) || p.chars > 400 || p.litFrac >= 0.3 || strongCite(p)) continue;
    const j = next(i), q = j < 0 ? null : paras[j];
    // bold over a cite; or, for files whose tags aren't bold, bigger than the card text over a cite
    const bold = p.boldFrac >= 0.9;
    if ((strongCite(q) && (bold || big(p))) || (bold && big(p) && q && q.node.attrs.style === 'normal' && q.citey)) { style[i] = 'tag'; tagSizes.push(eff(p.size)); }
  }
  const tagSize = tagSizes.length ? tagSizes.sort((a, b) => a - b)[tagSizes.length >> 1] : null;

  // other bold lines bigger than the card text: headings
  const rest: number[] = [];
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    if (p && mayChange(i) && style[i] === 'normal' && heading(p) && big(p) && p.chars <= 200) rest.push(i);
  }
  const floor = tagSize ?? Math.min(...rest.map((i) => eff(paras[i]!.size)));
  const bigger = [...new Set(rest.map((i) => Math.round(eff(paras[i]!.size))).filter((s) => s > floor + 0.75))].sort((a, b) => a - b);
  // sizes a point apart are one level
  const levels: number[][] = [];
  for (const s of bigger) { const l = levels[levels.length - 1]; if (l && s - l[l.length - 1] <= 1) l.push(s); else levels.push([s]); }
  const nearVerbatim = levels.every((l) => VERBATIM_PT.some(([pt]) => Math.abs(l[0] - pt) <= 1.5));
  const rank: ParaStyle[] = ['block', 'hat', 'pocket'];
  const levelStyle = (s: number): ParaStyle => {
    const k = levels.findIndex((l) => l.includes(s));
    if (nearVerbatim) return VERBATIM_PT.reduce((a, b) => (Math.abs(b[0] - s) < Math.abs(a[0] - s) ? b : a))[1];
    return rank[Math.max(0, k - Math.max(0, levels.length - 3))] ?? 'pocket';
  };
  // biggest first, so a heading at tag size knows whether a heading follows it
  for (const i of rest) { const s = Math.round(eff(paras[i]!.size)); if (s > floor + 0.75) style[i] = levelStyle(s); }
  for (const i of rest) {
    if (style[i] !== 'normal') continue;
    const j = next(i);
    // a short title over cards or headings is a block; a sentence is an argument
    style[i] = paras[i]!.chars <= 60 && j >= 0 && style[j] !== 'normal' && style[j] !== 'analytic' ? 'block' : 'analytic';
  }

  // cites: a strong cite right under a tag
  const cite = new Set<number>();
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    if (!p || !mayChange(i) || style[i] !== 'normal' || p.headCite || !strongCite(p)) continue;
    const h = prev(i);
    if (h >= 0 && (style[h] === 'tag' || style[h] === 'analytic')) cite.add(i);
  }

  // cards made only in bold (no underlining in them): their bold is the underlining
  const boldIsRead = new Set<number>();
  for (let i = 0; i < paras.length; i++) {
    if (style[i] !== 'tag' && style[i] !== 'analytic') continue;
    const body: number[] = [];
    let underlined = false, bolded = false;
    for (let j = i + 1; j < paras.length && paras[j] && style[j] === 'normal'; j++) {
      if (cite.has(j) || paras[j]!.headCite) continue;
      body.push(j);
      paras[j]!.node.forEach((c) => { if (c.marks.some((m) => m.type === M.underline || m.type === M.emphasis)) underlined = true; if (c.marks.some((m) => m.type === M.bold)) bolded = true; });
    }
    if (bolded && !underlined && body.length) for (const j of body) boldIsRead.add(j);
  }

  return nodes.map((n, i) => {
    const p = paras[i];
    if (!p || !mayChange(i)) return n;
    if (style[i] !== 'normal') {
      // the style gives headings their bold and size
      const out = remark(n, (marks) => without(marks, M.bold, M.unbold, M.size));
      return out.type.create({ ...n.attrs, style: style[i] }, out.content, out.marks);
    }
    const head = cite.has(i) ? headLength(p.text) : 0;
    return remark(n, (marks, from) => {
      let out = marks;
      if (from < head && out.some((m) => m.type === M.bold)) return M.cite.create().addToSet(without(out, M.bold, M.size));
      const pt = ptOf(out);
      if (out.some((m) => m.type === M.size) && Math.abs(pt - base) < 0.25) out = without(out, M.size);
      if (boldIsRead.has(i) && out.some((m) => m.type === M.bold) && !out.some((m) => m.type === M.underline)) out = without(out, M.bold).concat(M.underline.create());
      if (out.some((m) => m.type === M.bold) && out.some((m) => m.type === M.underline)) out = without(out, M.bold, M.underline).concat(M.emphasis.create());
      return out === marks ? null : Mark.setFrom(out as Mark[]);
    });
  });
}

/** The command: the selected paragraphs, or the whole document, in one undoable step. */
export const autoFormatVerbatim: Command = (state, dispatch) => {
  if (isReading(state)) return false;
  const doc = state.doc, sel = state.selection;
  let only: ((i: number) => boolean) | undefined;
  if (!sel.empty) { const a = doc.resolve(sel.from).index(0), b = doc.resolve(sel.to).index(0); only = (i) => i >= a && i <= b; }
  const out = inferVerbatim(doc, only);
  // each changed paragraph replaced whole, as tr.replaceWith on each would, but in one step: one step each copies the
  // doc's list of paragraphs every time, which took seconds on a long Google Docs download
  const parts: ReplaceStep[] = [];
  doc.forEach((old, pos, i) => { if (out[i] !== old) parts.push(new ReplaceStep(pos, pos + old.nodeSize, new Slice(Fragment.from(out[i]), 0, 0))); });
  if (!parts.length) return false;
  const tr = state.tr;
  replaceBlocks(tr, parts);
  dispatch?.(tr.scrollIntoView());
  return true;
};

/** A document with no tags that Auto-Format would give some (a Google Docs download, say): worth offering it. */
export function wantsVerbatim(doc: PMNode): boolean {
  let tagged = false;
  doc.forEach((n) => { if (n.attrs.style === 'tag') tagged = true; });
  return !tagged && inferVerbatim(doc).filter((n) => n.attrs.style === 'tag').length >= 2;
}
