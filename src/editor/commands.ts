import { Fragment, Slice, type Mark, type MarkType, type Node as PMNode } from 'prosemirror-model';
import { Mapping, ReplaceStep, StepMap, Transform } from 'prosemirror-transform';
import { EditorState, Selection, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { LEVEL, levelOf, schema, type ParaStyle } from './schema';
import { P, pref, type CondenseMode } from './prefs';
import { lookupsFor, viaProseMirror, type Lookups } from './locate';
import type { FalconBridge } from './host';
import { repairPdfText, type IsWord } from './pdf-repair';
import { bulkMarks, type MarkEdit } from './bulk-marks';
import { bulkAttrs } from './bulk-attrs';
import { replaceEach } from './replace-ranges-step';
import { MultiSelection, normalize } from './multi';
import { EXACT_MAPPING } from './exact-mapping';

const M = schema.marks;
export const isHeading = (n: PMNode) => levelOf(n) > 0;
export const isCardHead = (n: PMNode) => n.attrs.style === 'tag' || n.attrs.style === 'analytic';

type Range = { from: number; to: number };

const WORD = /[\p{L}\p{N}_'’]/u;

/** The word around a collapsed cursor, or null when the cursor isn't touching a word. */
export function wordAt(state: EditorState, pos: number): Range | null {
  const $pos = state.doc.resolve(pos);
  const para = $pos.parent;
  if (!para.isTextblock) return null;
  const text = para.textBetween(0, para.content.size, '￼', '￼');
  const off = $pos.parentOffset;
  let a = off, b = off;
  while (a > 0 && WORD.test(text[a - 1])) a--;
  while (b < text.length && WORD.test(text[b])) b++;
  if (a === b) return null;
  const start = $pos.start();
  return { from: start + a, to: start + b };
}

/**
 * With the cursor on punctuation next to a word (right after "growth." at the end of a line), the stretch
 * of non-space text around it, so F9 or F10 there still takes the word instead of doing nothing.
 */
function tokenAt(state: EditorState, pos: number): Range | null {
  const $pos = state.doc.resolve(pos);
  if (!$pos.parent.isTextblock) return null;
  const text = $pos.parent.textBetween(0, $pos.parent.content.size, '￼', '￼');
  let a = $pos.parentOffset, b = a;
  // a line break (or a picture or footnote mark, all ￼ here) ends the stretch like a space: it's the next line's text
  const edge = /[\s￼]/;
  while (a > 0 && !edge.test(text[a - 1])) a--;
  while (b < text.length && !edge.test(text[b])) b++;
  if (a === b || !WORD.test(text.slice(a, b).replace(/[^\p{L}\p{N}]/gu, '') || ' ')) return null;
  return { from: $pos.start() + a, to: $pos.start() + b };
}

/** The ranges a formatting command acts on: the selection, else (optionally) the word at the cursor. */
function targetRanges(state: EditorState, fallback: 'word' | 'none'): Range[] {
  const { selection } = state;
  if (!selection.empty) return selection.ranges.map((r) => ({ from: r.$from.pos, to: r.$to.pos }));
  if (fallback === 'word') {
    const w = wordAt(state, selection.from) ?? tokenAt(state, selection.from);
    return w ? [w] : [];
  }
  return [];
}

/** Calls fn for each text node slice inside the ranges, with its paragraph, until `done` says to skip the rest. */
function eachText(doc: PMNode, ranges: Range[], fn: (node: PMNode, from: number, to: number, para: PMNode, pos: number) => void, done = () => false) {
  // ranges in order (nearly always): one walk, not one from the top of the doc for each
  if (ranges.length > 1 && ranges.every((r, i) => !i || r.from >= ranges[i - 1].to)) {
    let i = 0;
    doc.nodesBetween(ranges[0].from, ranges[ranges.length - 1].to, (node, pos, parent) => {
      if (done()) return false;
      const end = pos + node.nodeSize;
      while (i < ranges.length && ranges[i].to <= pos) i++;
      if (i === ranges.length || ranges[i].from >= end) return false;
      if (node.isText && parent) for (let k = i; k < ranges.length && ranges[k].from < end; k++) fn(node, Math.max(ranges[k].from, pos), Math.min(ranges[k].to, end), parent, pos);
      return true;
    });
    return;
  }
  for (const { from, to } of ranges) {
    if (!done()) doc.nodesBetween(from, to, (node, pos, parent) => {
      if (done()) return false;
      if (node.isText && parent) fn(node, Math.max(from, pos), Math.min(to, pos + node.nodeSize), parent, pos);
      return true;
    });
  }
}

/** Splits ranges so heading paragraphs are dropped (used by Cite when a selection mixes headings and body). */
function withoutHeadings(doc: PMNode, ranges: Range[]): Range[] {
  const out: Range[] = [], L = lookupsFor(ranges.length);
  let hasBody = false;
  for (const { from, to } of ranges) {
    L.nodesBetween(doc, from, to, (node, pos) => {
      if (!node.isTextblock) return true;
      if (!isHeading(node)) {
        hasBody = true;
        const a = Math.max(from, pos + 1), b = Math.min(to, pos + 1 + node.content.size);
        if (a < b) out.push({ from: a, to: b });
      }
      return false;
    });
  }
  return hasBody ? out : ranges;
}

const isWS = (c: string) => /\s/.test(c);

/** Drop whitespace at the edges of each range: F8/F9/F10 never mark the spaces around a selection. */
function trimRanges(doc: PMNode, ranges: Range[]): Range[] {
  const L = lookupsFor(ranges.length);
  return ranges
    .map(({ from, to }) => {
      while (from < to && isWS(L.textBetween(doc, from, from + 1, '\n', '\n') || 'x')) from++;
      while (to > from && isWS(L.textBetween(doc, to - 1, to, '\n', '\n') || 'x')) to--;
      return { from, to };
    })
    .filter((r) => r.from < r.to);
}

/** What a toggle marks: the trimmed ranges, or a selection of nothing but spaces as it stands, since those spaces are what was picked. */
const toggleRanges = (doc: PMNode, picked: Range[]) => {
  const trimmed = trimRanges(doc, picked);
  return trimmed.length ? trimmed : picked;
};

/** Underline cut into the middle of emphasis also takes the emphasized spaces next to it, so no box ends on a space. */
function growOverEmphasizedSpace(doc: PMNode, r: Range, L: Lookups = viaProseMirror): Range {
  let { from, to } = r;
  const emphSpace = (pos: number) => {
    if (pos < 0 || pos >= doc.content.size) return false;
    const $p = L.resolve(doc, pos + 1);
    if ($p.parent !== L.resolve(doc, pos).parent) return false;
    const ch = L.textBetween(doc, pos, pos + 1, '\n', '\n');
    return isWS(ch || 'x') && !!M.emphasis.isInSet(L.resolve(doc, pos + 1).marks());
  };
  while (emphSpace(from - 1)) from--;
  while (emphSpace(to)) to++;
  return { from, to };
}

function allHave(doc: PMNode, ranges: Range[], test: (marks: readonly Mark[]) => boolean): boolean {
  let any = false, all = true;
  eachText(doc, ranges, (node) => {
    any = true;
    if (!test(node.marks)) all = false;
  }, () => !all);
  return any && all;
}

function finish(state: EditorState, tr: Transaction, dispatch?: (tr: Transaction) => void) {
  if (dispatch) dispatch(tr.scrollIntoView());
  return true;
}

/** A style's own look wins, like CardMirror: applying cite, underline or emphasis drops hand formatting. Highlight stays. */
const STYLE_CLEARS = [M.size, M.color, M.bold, M.italic, M.strike, M.shading];
/** Edits that take marks off a range, for bulkMarks: the tools here collect every change and make it once. */
const strip = ({ from, to }: Range, types: MarkType[]): MarkEdit[] => types.map((mark) => ({ from, to, mark, add: false }));
/** Taking underline back off leaves plain text, highlight included (Settings can turn this off). */
const OFF_CLEARS = [...STYLE_CLEARS, M.unbold, M.highlight];

/**
 * Verbatim-style toggle: if every character in scope already carries the mark, remove it from the whole
 * selection, spaces included; otherwise apply it to all of it. With nothing selected, acts on the word at the cursor.
 */
export function toggleCharMark(type: MarkType, opts: { fallback?: 'word' | 'none'; skipHeadings?: boolean } = {}): Command {
  return (state, dispatch) => {
    let picked = targetRanges(state, opts.fallback ?? 'word');
    let ranges = toggleRanges(state.doc, picked);
    if (!ranges.length) return false;
    if (opts.skipHeadings) picked = ranges = withoutHeadings(state.doc, ranges);
    const has = allHave(state.doc, ranges, (ms) => !!type.isInSet(ms));
    const named = type === M.underline || type === M.cite;
    if (has) {
      const off = type === M.underline && pref(P.styleOffClears) ? [type, ...OFF_CLEARS] : [type];
      return finish(state, bulkMarks(state.tr, picked.flatMap((r) => strip(r, off))), dispatch);
    }
    const L = lookupsFor(ranges.length);
    const edits = ranges.flatMap((r): MarkEdit[] => {
      if (type === M.underline) r = growOverEmphasizedSpace(state.doc, r, L);
      return [{ ...r, mark: type.create(), add: true }, ...(named ? strip(r, STYLE_CLEARS) : [])];
    });
    return finish(state, bulkMarks(state.tr, edits), dispatch);
  };
}

/** Mod-U / Mod-B / Mod-I: with a selection toggle like F9; with none, toggle the mark for the text you type next. */
export function toggleTypingMark(type: MarkType): Command {
  return (state, dispatch) => {
    if (!state.selection.empty) return toggleCharMark(type, { fallback: 'none' })(state, dispatch);
    const stored = state.storedMarks ?? state.selection.$from.marks();
    if (dispatch) dispatch(state.tr.setStoredMarks(type.isInSet(stored) ? type.removeFromSet(stored) : type.create().addToSet(stored)));
    return true;
  };
}

/** F10: apply-only. Emphasis replaces underline (schema `excludes`) and takes the style's own look, so size and background color go. */
export const applyEmphasis: Command = (state, dispatch) => {
  const ranges = trimRanges(state.doc, targetRanges(state, 'word'));
  if (!ranges.length) return false;
  const edits = ranges.flatMap((r): MarkEdit[] => [{ ...r, mark: M.emphasis.create(), add: true }, ...strip(r, STYLE_CLEARS)]);
  return finish(state, bulkMarks(state.tr, edits), dispatch);
};

/**
 * With "Highlight underlined text only" on, the parts of the ranges a highlight or background color
 * lands on: underlined, emphasized or cited body text, and headings whole. Otherwise the ranges.
 */
function paintable(doc: PMNode, ranges: Range[], type: MarkType): Range[] {
  if ((type !== M.highlight && type !== M.shading) || !pref(P.hlUnderlined)) return ranges;
  const out: Range[] = [];
  eachText(doc, ranges, (node, from, to, para) => {
    if (isHeading(para) || node.marks.some((m) => m.type === M.underline || m.type === M.emphasis || m.type === M.cite)) out.push({ from, to });
  });
  return out;
}

/** F11 / Mod-F11 and the paintbrush: toggle a color mark. `null` color is the "no color" pen, which strips the mark. */
export function toggleColorMark(type: MarkType, color: string | null): Command {
  return (state, dispatch) => {
    const picked = targetRanges(state, 'none');
    const ranges = toggleRanges(state.doc, picked);
    if (!ranges.length) return false;
    const edits: MarkEdit[] = [];
    const paint = color === null ? [] : paintable(state.doc, ranges, type);
    // nothing paintable (or the no-color pen): clear the whole selection, so removal is never blocked
    if (!paint.length) {
      for (const r of picked) edits.push(...strip(r, [type]));
    } else {
      const has = allHave(state.doc, paint, (ms) => ms.some((m) => m.type === type && m.attrs.color === color));
      // taking this color off: the rest of the selection loses this color too, but keeps any other one
      // (with "Highlight underlined text only", the unread words between can carry a color of their own)
      if (has) eachText(state.doc, picked, (node, from, to) => { if (node.marks.some((m) => m.type === type && m.attrs.color === color)) edits.push({ from, to, mark: type, add: false }); });
      else for (const r of paint) edits.push({ ...r, mark: type.create({ color }), add: true });
    }
    return finish(state, bulkMarks(state.tr, edits), dispatch);
  };
}

/** Transaction meta: a bulk recolor or cleanup that the automatic gap bridging must leave as it is. */
export const NO_BRIDGE = 'falcon-no-bridge';

const CLEARED = Object.values(M).filter((t) => t !== M.highlight && t !== M.shading);

/**
 * F12, CardMirror's Clear to Normal: strip direct formatting, keep highlighting. A line the cursor is in, or one
 * the selection covers whole, also goes back to a normal line, so a tag, analytic or heading clears too. Part of
 * a line only loses its formatting. Never bridges gaps, as in CardMirror.
 */
export const clearFormatting: Command = (state, dispatch) => {
  let ranges = targetRanges(state, 'none');
  if (!ranges.length) {
    const $f = state.selection.$from;
    // a gap cursor beside a table sits in no line: its start() and end() would be the whole document's
    if (!$f.depth) return false;
    ranges = [{ from: $f.start(), to: $f.end() }];
  }
  const plain = new Map<number, PMNode>(), L = lookupsFor(ranges.length);
  for (const r of ranges) {
    L.nodesBetween(state.doc, r.from, r.to, (node, pos) => {
      if (!node.isTextblock) return true;
      const whole = r.from <= pos + 1 && r.to >= pos + 1 + node.content.size;
      if (whole && (node.attrs.style !== 'normal' || node.attrs.indent)) plain.set(pos, node);
      return false;
    });
  }
  const tr = bulkMarks(state.tr, ranges.flatMap((r) => strip(r, CLEARED)));
  bulkAttrs(tr, [...plain].sort((a, b) => a[0] - b[0]).map(([pos, node]) => ({ node, pos, attrs: { ...node.attrs, style: 'normal', indent: 0 } })));
  if (state.selection.empty) tr.setStoredMarks([]);
  return finish(state, tr.setMeta(NO_BRIDGE, true), dispatch);
};

/** Paragraphs touched by the selection, as [node, pos] pairs. */
export function selectedParas(state: EditorState): [PMNode, number][] {
  const out: [PMNode, number][] = [];
  const seen = new Set<number>(), L = lookupsFor(state.selection.ranges.length);
  // every stretch of a multi-selection, not just the last one
  for (const r of state.selection.ranges) {
    L.nodesBetween(state.doc, r.$from.pos, r.$to.pos, (node, pos) => {
      if (node.isTextblock) { if (!seen.has(pos)) { seen.add(pos); out.push([node, pos]); } return false; }
      return true;
    });
  }
  return out.sort((a, b) => a[1] - b[1]);
}

/** F4–F7, Mod-F7, Mod-F8: set the paragraph style. Re-applying a style resets indent and font-size overrides. */
export function setParaStyle(style: ParaStyle): Command {
  return (state, dispatch) => {
    const paras = selectedParas(state);
    if (!paras.length) return false;
    const edits: MarkEdit[] = [];
    for (const [node, pos] of paras) {
      const text = { from: pos + 1, to: pos + 1 + node.content.size };
      if (node.attrs.style === style && style !== 'undertag') edits.push(...strip(text, [M.size]));
      // analytic and undertag take their color from Settings; inline run color (Verbatim's navy, kept by .docx import) would hide it
      if (style === 'analytic' || style === 'undertag') edits.push(...strip(text, [M.color]));
    }
    const tr = bulkAttrs(state.tr, paras.map(([node, pos]) => ({ node, pos, attrs: { ...node.attrs, ...(node.attrs.style === style ? { indent: 0 } : { style }) } })));
    return finish(state, bulkMarks(tr, edits), dispatch);
  };
}

/** The card (or heading section) around a position: index range of paragraphs in the doc. */
export function cardAround(doc: PMNode, pos: number): { head: number; start: number; end: number } | null {
  // a position at the very end of the doc (e.g. select-all) resolves past the last paragraph
  const idx = Math.min(doc.resolve(Math.min(pos, doc.content.size)).index(0), doc.childCount - 1);
  let head = idx;
  while (head >= 0 && !isHeading(doc.child(head))) head--;
  if (head < 0) return null;
  const level = levelOf(doc.child(head));
  let end = head + 1;
  while (end < doc.childCount) {
    const n = doc.child(end);
    const l = levelOf(n);
    if (l > 0 && (level === 4 || l <= level)) break;
    end++;
  }
  return { head, start: head + 1, end };
}

const hasCite = (n: PMNode) => { let yes = false; n.forEach((c) => { if (M.cite.isInSet(c.marks)) yes = true; }); return yes; };

/**
 * The card (tag or analytic plus its body) around `pos`, as paragraph indexes; null under a pocket, hat or block.
 * Falcon has no cite node, so the cite line is the first non-empty body paragraph that isn't an undertag;
 * under an analytic, where that paragraph is often just the argument, only when it carries a cite mark.
 */
export function cardAt(doc: PMNode, pos: number) {
  const c = cardAround(doc, pos);
  if (!c) return null;
  const head = doc.child(c.head);
  if (!isCardHead(head)) return null;
  let cite: number | null = null;
  for (let i = c.start; i < c.end; i++) {
    const n = doc.child(i);
    if (n.attrs.style === 'undertag' || n.content.size === 0) continue;
    if (head.attrs.style === 'tag' || hasCite(n)) cite = i;
    break;
  }
  return { ...c, cite };
}

function posOfIndex(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** Card text: a body paragraph that isn't the cite line, an undertag or an analytic (CardMirror's shrink skips those). */
const isCardText = (n: PMNode) => !isHeading(n) && n.attrs.style === 'normal' && !hasCite(n);

/**
 * Body range of the card at the cursor (paragraphs after the tag), or the selection when there is one.
 * A selection with no card text in it (a word double-clicked in the tag or cite) counts as the cursor, so
 * Shrink works from anywhere in the card.
 */
function cardBodyRange(state: EditorState): Range | null {
  const { from, to, empty } = state.selection;
  if (!empty) {
    let text = false;
    // only paragraphs the selection covers some text of (Shift-Down from the tag ends at the body's very start)
    state.doc.nodesBetween(from, to, (n, pos) => {
      if (n.isTextblock && isCardText(n) && Math.min(to, pos + 1 + n.content.size) > Math.max(from, pos + 1)) text = true;
      return !text && !n.isTextblock;
    });
    if (text) return { from, to };
  }
  const c = cardAround(state.doc, from);
  if (!c || c.start >= c.end) return null;
  return { from: posOfIndex(state.doc, c.start), to: posOfIndex(state.doc, c.end) };
}

/** The sizes Mod-8 steps through, down to the smallest one set in Settings. */
const shrinkSteps = () => [8, 7, 6, 5, 4].filter((pt) => pt >= pref(P.shrinkMin));
const OMISSION = /[[<][^\]>]*omitted[^\]>]*[\]>]/gi;

const READ = (m: Mark) => m.type === M.underline || m.type === M.emphasis || m.type === M.cite || m.type === M.highlight;

/**
 * The unread (not underlined/emphasized/cited/highlighted) text in `r`, minus protected omission notes, tagged with its
 * size and whether its paragraph has any read text. `body`: card text only, like CardMirror (no cite line, analytic or undertag).
 */
function unreadPieces(doc: PMNode, r: Range, body = false) {
  const pieces: (Range & { marked: boolean; pt: number | null })[] = [];
  const protect = pref(P.shrinkProtect);
  let marked = false;
  doc.nodesBetween(r.from, r.to, (node, pos, parent) => {
    if (node.isTextblock) {
      if (isHeading(node)) return false;
      if (body && !isCardText(node)) return false;
      marked = false;
      node.forEach((c) => { if (c.marks.some(READ)) marked = true; });
      return true;
    }
    if (!node.isText || !parent) return false;
    if (node.marks.some(READ)) return false;
    const from = Math.max(r.from, pos), to = Math.min(r.to, pos + node.nodeSize);
    const pt: number | null = M.size.isInSet(node.marks)?.attrs.pt ?? null;
    // keep omission notes like [Table Omitted] at full size
    const text = node.text!.slice(from - pos, to - pos);
    let last = 0;
    if (protect) for (const m of text.matchAll(OMISSION)) {
      if (m.index! > last) pieces.push({ from: from + last, to: from + m.index!, marked, pt });
      last = m.index! + m[0].length;
    }
    if (last < text.length) pieces.push({ from: from + last, to, marked, pt });
    return false;
  });
  return pieces;
}

/**
 * Mod-8: cycle the unread text in the card through smaller sizes. Mixed sizes all go to 8 pt first, so
 * nothing steps smaller until everything unread is at 8 pt. With Smart Shrink on in Settings it
 * shrinks in one pass instead: a paragraph with nothing read in it drops to 5 pt, the unread words
 * between read ones to 8 pt (never below Shrink down to). Pressing it again changes nothing.
 */
export const shrink: Command = (state, dispatch) => {
  const r = cardBodyRange(state);
  if (!r) return false;
  const pieces = unreadPieces(state.doc, r, true);
  if (!pieces.length) return false;
  const sized = (pt: (p: (typeof pieces)[number]) => number) => pieces.map((p): MarkEdit => ({ from: p.from, to: p.to, mark: M.size.create({ pt: pt(p) }), add: true }));
  if (pref(P.smartShrink)) {
    const min = pref(P.shrinkMin);
    return finish(state, bulkMarks(state.tr, sized((p) => Math.max(min, p.marked ? 8 : 5))), dispatch);
  }
  const steps = shrinkSteps();
  const i = pieces.every((p) => p.pt === pieces[0].pt) ? steps.indexOf(pieces[0].pt!) : -1;
  const next = i + 1 < steps.length ? steps[i + 1] : null;
  return finish(state, bulkMarks(state.tr, next === null ? pieces.flatMap((p) => strip(p, [M.size])) : sized(() => next)), dispatch);
};

/**
 * Mod-Shift-8: regrow the card's shrunk text to normal size. Only the text Mod-8 shrinks (unread text outside
 * headings) changes: a tag's, a cite's or read text's own size stays, as it came from the file.
 */
export const regrow: Command = (state, dispatch) => {
  const r = cardBodyRange(state);
  if (!r) return false;
  const edits = unreadPieces(state.doc, r).filter((p) => p.pt !== null).flatMap((p) => strip(p, [M.size]));
  return finish(state, bulkMarks(state.tr, edits), dispatch);
};

/** Shift-F3: lowercase → UPPERCASE → Title Case → lowercase. */
export const toggleCase: Command = (state, dispatch) => {
  const ranges = targetRanges(state, 'word');
  if (!ranges.length) return false;
  const text = ranges.map((r) => state.doc.textBetween(r.from, r.to, ' ')).join(' ');
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (!letters) return false;
  const isUpper = letters === letters.toUpperCase();
  const words = text.split(/\s+/).filter((w) => /\p{L}/u.test(w));
  // a word's first letter, past any opening quote or paren
  const isTitle = !isUpper && words.every((w) => { const f = w.match(/\p{L}/u)![0]; return f === f.toUpperCase(); });
  // per character, so marks on each text node stay put
  const conv = (c: string, wordStart: boolean) => {
    const out = isUpper ? (wordStart ? c.toUpperCase() : c.toLowerCase()) : isTitle ? c.toLowerCase() : c.toUpperCase();
    return out.length === 1 ? out : c;
  };
  // conv keeps every length, so all the parts count positions in the doc as it is now
  const parts: ReplaceStep[] = [];
  for (const r of ranges) {
    let prev = r.from > 0 ? state.doc.textBetween(r.from - 1, r.from, ' ', ' ') : ' ';
    let line: PMNode | null = null;
    eachText(state.doc, [r], (node, from, to, para, pos) => {
      // a new paragraph starts a new word
      if (line && para !== line) prev = ' ';
      line = para;
      const piece = node.text!.slice(from - pos, to - pos);
      let out = '';
      for (const c of piece) { out += conv(c, prev === '' || /[\s\-–—"“([‘]/.test(prev)); prev = c; }
      if (out !== piece) parts.push(new ReplaceStep(from, to, new Slice(Fragment.from(schema.text(out, node.marks)), 0, 0)));
    });
  }
  return finish(state, replaceEach(state.tr, parts), dispatch);
};

/**
 * F3 family. `integrity` keeps paragraph breaks and only collapses whitespace;
 * `merge` joins the paragraphs; `pilcrows` joins them and marks each old break with ¶.
 */
export function condense(mode: CondenseMode): Command {
  return (state, dispatch) => {
    let range: Range | null;
    let citePos = -1;
    if (state.selection.empty) {
      const c = cardAround(state.doc, state.selection.from);
      if (!c || c.start >= c.end) return false;
      range = { from: posOfIndex(state.doc, c.start), to: posOfIndex(state.doc, c.end) };
      // a card's only paragraph is condensed, cite line or not
      const cite = c.end - c.start > 1 ? cardAt(state.doc, state.selection.from)?.cite : null;
      if (cite != null) citePos = posOfIndex(state.doc, cite);
    } else range = { from: state.selection.from, to: state.selection.to };

    const paras: [PMNode, number][] = [];
    state.doc.nodesBetween(range.from, range.to, (node, pos) => {
      if (node.isTextblock) { if (!isHeading(node) && pos !== citePos) paras.push([node, pos]); return false; }
      return true;
    });
    if (!paras.length) return false;
    if (!dispatch) return true; // the menus only ask if it can run

    // Today's edits, as the steps it made one by one: they map positions (the caret, other people's, footnotes) the same
    // way. First the whitespace inside each paragraph, paragraphs last to first and edits within one last to first, so
    // every offset still points at the original text (line breaks count as one placeholder char).
    const spaces: ReplaceStep[] = [], after: PMNode[] = [];
    let stored = state.storedMarks, typed = false; // insertText took stored marks only for the very first edit, if that typed
    for (const [node, pos] of [...paras].reverse()) {
      const text = node.textBetween(0, node.content.size, undefined, '\uFFFC');
      const edits: [number, number, string][] = [];
      for (const m of text.matchAll(/[ \t\u00a0]{2,}|\t|\u00a0/g)) edits.push([m.index!, m.index! + m[0].length, ' ']);
      const lead = text.match(/^[ \t\u00a0]+/), trail = text.match(/[ \t\u00a0]+$/);
      if (lead) { const e = edits.find((x) => x[0] === 0); if (e) e[2] = ''; else edits.push([0, lead[0].length, '']); }
      if (trail && trail.index! > 0) {
        const e = edits.find((x) => x[1] === text.length);
        if (e) e[2] = ''; else edits.push([trail.index!, text.length, '']);
      }
      edits.sort((x, y) => y[0] - x[0]);
      // the paragraph as those edits leave it, each edit's marks read off it as insertText read them off the doc
      let now = node;
      for (const [a, b, rep] of edits) {
        const slice = rep ? new Slice(Fragment.from(schema.text(rep, stored ?? now.resolve(a).marksAcross(now.resolve(b)))), 0, 0) : Slice.empty;
        if (rep) typed = true;
        spaces.push(new ReplaceStep(pos + 1 + a, pos + 1 + b, slice));
        stored = null;
        now = now.replace(a, b, slice);
      }
      after.push(now);
    }
    after.reverse();
    // Then the joins, last to first, never across a heading between two paragraphs: each a tr.join and the separator's
    // insertText, or deleting an empty paragraph, counted in the doc the whitespace edits left.
    const joins: ReplaceStep[] = [], marked = new Set<number>();
    if (mode !== 'integrity') {
      const at: number[] = [];
      let shift = 0;
      paras.forEach(([node, pos], i) => { at.push(pos + shift); shift += after[i].nodeSize - node.nodeSize; });
      const sep = mode === 'pilcrows' ? ' ¶ ' : ' ', small = mode === 'pilcrows' && pref(P.smallPilcrows);
      // the first node of paragraph i once it took in the ones after it (null: still empty)
      let head: PMNode | null = null;
      for (let i = paras.length - 1; i > 0; i--) {
        const cur: PMNode | null = after[i].firstChild ?? head;
        head = null;
        if (paras[i - 1][1] + paras[i - 1][0].nodeSize !== paras[i][1]) continue;
        if (!cur) { joins.push(new ReplaceStep(at[i], at[i] + 2, Slice.empty)); continue; }
        joins.push(new ReplaceStep(at[i] - 1, at[i] + 1, Slice.empty, true));
        const prev = after[i - 1].lastChild;
        if (prev) {
          // $from.marks() between the two joined paragraphs
          let marks: readonly Mark[] = prev.marks.filter((m) => m.type.spec.inclusive !== false || m.isInSet(cur.marks));
          const six = M.size.create({ pt: 6 });
          // addMark made its steps after the separator unless the 6 pt was there already
          if (small && !six.isInSet(marks)) { marks = six.addToSet(marks); marked.add(joins.length); }
          joins.push(new ReplaceStep(at[i] - 1, at[i] - 1, new Slice(Fragment.from(schema.text(sep, marks)), 0, 0)));
          typed = true;
        }
        head = cur;
      }
    }
    const steps = [...spaces, ...joins], last = paras[paras.length - 1];
    const { tr, bulk } = inSteps(state, steps, paras[0][1], last[1] + last[0].nodeSize);
    const sel = (typed && selectionAfter(state, steps, tr.doc, marked.has(joins.length - 1))) || (bulk ? state.selection.map(tr.doc, bulk) : null);
    return finish(state, sel ? tr.setSelection(sel) : tr, dispatch);
  };
}

/**
 * The selection after `edits` (steps in the order made, each counted in the doc as it was then), as insertText left it:
 * each one with text read the selection, which settles a MultiSelection's stretches, and left a caret where it ended at
 * the end of the text put in. Null where it simply maps through the edits, as the transaction's own does.
 */
function selectionAfter(state: EditorState, edits: readonly ReplaceStep[], doc: PMNode, markedLast: boolean): Selection | null {
  const sel = state.selection;
  let spans = sel instanceof MultiSelection ? sel.spans : null;
  if (!spans && !(sel instanceof TextSelection)) return null; // whole doc, a picture or table cells never end at typed text
  let { anchor, head } = sel, size = state.doc.content.size, caret = false, settledAt = -1;
  for (const [k, e] of edits.entries()) {
    const map = e.getMap();
    if (spans) spans = spans.map((s) => ({ from: map.map(s.from, 1), to: map.map(s.to, -1) }));
    else { anchor = map.map(anchor); head = map.map(head); }
    size += e.slice.size - (e.to - e.from);
    if (caret || !e.slice.size) continue;
    if (spans) {
      const clean = normalize(spans, size);
      if (clean.length > 1) spans = clean;
      else {
        [anchor, head] = clean.length ? [clean[0].from, clean[0].to] : [Math.min(spans[spans.length - 1]?.from ?? 1, size), Math.min(spans[spans.length - 1]?.from ?? 1, size)];
        spans = null;
        settledAt = k;
      }
    }
    if ((spans || anchor !== head) && (spans ? spans[0].to : Math.max(anchor, head)) === e.from + e.slice.size) {
      anchor = head = spans ? spans[0].to : Math.max(anchor, head);
      spans = null;
      caret = true;
    }
  }
  if (spans) return MultiSelection.create(doc, spans);
  if (sel instanceof TextSelection && !caret) return null;
  // stretches settled into a TextSelection by the very last step stay as made: nothing after it mapped them
  if (!caret && settledAt === edits.length - 1 && !markedLast) return TextSelection.create(doc, anchor, head);
  // TextSelection.map
  const $head = doc.resolve(head), $anchor = doc.resolve(anchor);
  return $head.parent.inlineContent ? new TextSelection($anchor.parent.inlineContent ? $anchor : $head, $head) : Selection.near($head);
}

/** Up to `after` edits stay today's steps: a card's few dozen cost less than the copy below. Tests lower it. */
export const asOne = { after: 32 };

/**
 * Today's `steps` (in the order made, each counted in the doc as it was then) for edits inside the top-level blocks
 * from..to. Each step copies the doc's whole list of paragraphs, so past a few dozen the ones between the first and the
 * last run on a copy of just those blocks, and go back in as one plain replace of the stretch they touched. The first and last stay
 * steps of their own, so undo groups quick typing around it as before. `bulk`: the mapping today's steps made, for the
 * selection, and (EXACT_MAPPING) what else holds a position someone can see. Anything unexpected: today's steps.
 */
function inSteps(state: EditorState, steps: readonly ReplaceStep[], from: number, to: number): { tr: Transaction; bulk: Mapping | null } {
  if (steps.length > asOne.after) {
    const tr = state.tr;
    try {
      const exact = new Mapping(steps.map((s) => s.getMap()));
      if (betweenAsOne(tr, steps, from, to)) return { tr: tr.setMeta(EXACT_MAPPING, exact), bulk: exact };
    } catch { /* today's steps */ }
  }
  const tr = state.tr;
  for (const s of steps) tr.step(s);
  return { tr, bulk: null };
}

function betweenAsOne(tr: Transaction, steps: readonly ReplaceStep[], from: number, to: number): boolean {
  const first = steps[0], last = steps[steps.length - 1];
  if (tr.doc.resolve(from).depth || tr.doc.resolve(to).depth || tr.maybeStep(first).failed) return false;
  const start = first.getMap().map(from, -1), end = first.getMap().map(to, 1);
  const sub = new Transform(tr.doc.type.create(null, tr.doc.content.cut(start, end)));
  const shift = new Mapping([new StepMap([0, start, 0])]); // counts from the copy's start
  // what the steps between touch: nothing before the lowest start yet, nor after the highest end (counted from the end)
  let lo = Infinity, tail = Infinity;
  for (let k = 1; k < steps.length - 1; k++) {
    const s = steps[k], moved = s.from >= start && s.to <= start + sub.doc.content.size && s.map(shift);
    if (!moved) return false;
    lo = Math.min(lo, moved.from);
    tail = Math.min(tail, sub.doc.content.size - moved.to);
    if (sub.maybeStep(moved).failed) return false;
  }
  if (lo !== Infinity) {
    const now = sub.doc.content.size;
    if (tr.maybeStep(new ReplaceStep(start + lo, end - tail, sub.doc.slice(lo, now - tail))).failed) return false;
    if (!tr.doc.content.cut(start, start + now).eq(sub.doc.content)) return false;
  }
  return !tr.maybeStep(last).failed;
}

/** F3 and the Card menu's Condense: the condense Settings picks. */
export const condenseBySettings: Command = (state, dispatch) => condense(pref(P.condense))(state, dispatch);

/** Mod-Alt-Shift-F3: split paragraphs at ¶ marks. */
export const uncondense: Command = (state, dispatch) => {
  const r = cardBodyRange(state);
  if (!r) return false;
  // today's steps for each mark, last to first: delete it, then tr.split there (two empty copies of its paragraph)
  const parts: ReplaceStep[] = [];
  state.doc.nodesBetween(r.from, r.to, (node, pos, parent) => {
    if (node.isText) for (const m of node.text!.matchAll(/ ?¶ ?/g)) {
      const at = pos + m.index!;
      if (at < r.from || at + m[0].length > r.to) continue;
      parts.push(new ReplaceStep(at, at, new Slice(Fragment.from([parent!.copy(), parent!.copy()]), 1, 1), true), new ReplaceStep(at, at + m[0].length, Slice.empty));
    }
    return true;
  });
  if (!parts.length) return false;
  const $a = state.doc.resolve(parts[0].from), $b = state.doc.resolve(parts[parts.length - 1].to);
  const { tr, bulk } = inSteps(state, [...parts].reverse(), $a.before(1), $b.after(1));
  return finish(state, bulk ? tr.setSelection(state.selection.map(tr.doc, bulk)) : tr, dispatch);
};

/** Alt-F8: copy the previous card's cite paragraph to the cursor. */
export const copyPreviousCite: Command = (state, dispatch) => {
  const doc = state.doc;
  if (state.selection.$from.depth < 1 || state.selection.$to.depth < 1) return false;
  const here = doc.resolve(state.selection.from).index(0);
  let tags = 0;
  for (let i = here; i >= 0; i--) {
    const n = doc.child(i);
    if (!isCardHead(n)) continue;
    tags++;
    if (tags < 2 && i <= here && cardAround(doc, state.selection.from)?.head === i) continue;
    const j = cardAt(doc, posOfIndex(doc, i))?.cite;
    if (j == null) return false;
    const cite = doc.child(j);
    // "nearest cite only" off: also the cite-marked lines right after it (a cite split over lines)
    const more: PMNode[] = [];
    if (!pref(P.citeNearest)) {
      for (let k = j + 1; k < doc.childCount; k++) {
        const n = doc.child(k);
        if (isHeading(n) || !n.content.size || !hasCite(n)) break;
        more.push(schema.nodes.paragraph.create(null, n.content));
      }
    }
    const $f = state.selection.$from;
    const tr = state.tr;
    if ($f.parent.content.size === 0 && !isHeading($f.parent)) {
      tr.replaceWith($f.start(), $f.end(), cite.content);
      if (more.length) tr.insert(tr.mapping.map($f.after(1)), more);
    } else tr.insert(state.selection.$to.after(1), [schema.nodes.paragraph.create(null, cite.content), ...more]);
    return finish(state, tr, dispatch);
  }
  return false;
};

/** Condense pasted plain text the way F3 condenses a card: collapse whitespace, and merge the lines unless `integrity`. */
export function condenseText(text: string, mode: CondenseMode): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim());
  if (mode === 'integrity') return lines.join('\n');
  return lines.filter(Boolean).join(mode === 'pilcrows' ? ' ¶ ' : ' ');
}

/** The spelling dictionary, or null without one (the web build, or a checker that calls gibberish a word). */
export function dictionary(): IsWord {
  const check = (globalThis as { falcon?: FalconBridge }).falcon?.isWordMisspelled; // not host's bridge: host imports this file
  if (!check) return null;
  try {
    if (!check('qzxvjkwq')) return null;
  } catch { return null; }
  return (w) => !check(w);
}

/** A plain paste, repaired when it came out of a PDF ("Repair PDF text on paste"). */
export const repairedText = (text: string) => (pref(P.pdfRepair) ? repairPdfText(text, dictionary()) : text);

/** Text from F2 (or a plain paste), repaired, then condensed when "Condense after Paste Text" is on (condensing loses the line ends the repair reads). */
export const pastedText = (raw: string) => {
  const text = repairedText(raw);
  return pref(P.pasteCondense) ? condenseText(text, pref(P.condense)) : text;
};

/** Insert plain text (F2 paste), keeping paragraph breaks and dropping all source styling. */
export function insertPlainText(text: string): Command {
  return (state, dispatch) => {
    const lines = pastedText(text).replace(/\r\n?/g, '\n').split('\n');
    // blank text the repair or condensing emptied: nothing to paste (and no empty text node to make)
    if (lines.length === 1 && !lines[0]) return false;
    const marks = state.selection.$from.marks().filter((m) => m.type === M.highlight || m.type === M.size);
    const tr = state.tr;
    if (lines.length === 1) {
      tr.replaceSelectionWith(schema.text(lines[0], marks), false);
    } else {
      // works for any selection, including select-all (whose ends sit outside every paragraph)
      tr.deleteSelection();
      let pos: number;
      if (tr.selection.$from.depth) pos = tr.selection.from;
      else if (tr.selection.empty) {
        // a gap cursor beside a table: the text starts a line of its own right there, not at the top of the file
        const at = tr.selection.from;
        tr.insert(at, schema.nodes.paragraph.create({ style: 'normal', indent: 0 }));
        pos = at + 1;
      } else pos = Selection.atStart(tr.doc).from;
      lines.forEach((line, i) => {
        if (i > 0) { tr.split(pos); pos += 2; tr.setNodeMarkup(pos - 1, undefined, { style: 'normal', indent: 0 }); }
        if (line) { tr.insert(pos, schema.text(line, marks)); pos += line.length; }
      });
      tr.setSelection(TextSelection.create(tr.doc, pos));
    }
    return finish(state, tr, dispatch);
  };
}

/** Tab / Shift-Tab: indent or outdent the selected paragraphs. */
export function indent(delta: number): Command {
  return (state, dispatch) => {
    const paras = selectedParas(state).map(([node, pos]) => ({ node, pos, attrs: { ...node.attrs, indent: Math.max(0, Math.min(8, node.attrs.indent + delta)) } }));
    return finish(state, bulkAttrs(state.tr, paras), dispatch);
  };
}

/** Mod-B inside a heading/tag/cite un-bolds (they are bold by default). */
export const toggleBold: Command = (state, dispatch) => {
  const $f = state.selection.$from;
  // a cite is inclusive, so $from.marks() reads the text before the selection: look at the selected text itself
  const cited = state.selection.empty
    ? !!M.cite.isInSet(state.storedMarks ?? $f.marks())
    : allHave(state.doc, toggleRanges(state.doc, targetRanges(state, 'none')), (ms) => !!M.cite.isInSet(ms));
  const boldByDefault = isHeading($f.parent) || cited;
  return toggleTypingMark(boldByDefault ? M.unbold : M.bold)(state, dispatch);
};
