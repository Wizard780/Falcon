import type { Mark, MarkType, Node as PMNode } from 'prosemirror-model';
import { Plugin, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { isHistoryTransaction } from 'prosemirror-history';
import { schema } from '../schema';
import { NO_BRIDGE, wordAt } from '../commands';
import { spansOf, type Span } from '../multi';
import { isReading } from '../read';
import { readSetting, type SettingSpec } from '../tools';
import { bulkMarks, isMarkStep, markOps, type MarkEdit } from '../bulk-marks';
import { lookupsFor, viaProseMirror, type Lookups } from '../locate';

const M = schema.marks;

export const autoBridgeSetting: SettingSpec = {
  section: 'Formatting gaps', key: 'falcon.autoBridge', kind: 'toggle', default: true,
  label: 'Bridge formatting across gaps automatically',
  hint: 'Formatting a word next to a formatted word also formats the space between them. Fix Formatting Gaps in the Doc menu works either way.',
};
export const gapClassSetting: SettingSpec = {
  section: 'Formatting gaps', key: 'falcon.bridgeGaps', kind: 'choice', default: 'space', // a comma between two underlined words stays plain
  options: [['both', 'Spaces and punctuation'], ['space', 'Spaces only']],
  label: 'Bridge formatting across',
  hint: 'Which gaps between two formatted words get filled, by the automatic bridging and by Fix Formatting Gaps.',
};

// Bookends are word characters (quotes count, so a quoted word still bridges). Dashes are never gap
// characters: they join words, so a seam at a dash is one the user chose.
const WORD = "\\p{L}\\p{N}'\"‘’“”";
const WORD_CHAR_RE = new RegExp(`[${WORD}]`, 'u');
const GAP_RE_SPACE = new RegExp(`([${WORD}])([ ]+)(?=[${WORD}])`, 'gu');
const GAP_RE_BOTH = new RegExp(`([${WORD}])([.,;:?()! ]+)(?=[${WORD}])`, 'gu');
const isWordChar = (c: string) => WORD_CHAR_RE.test(c);
const gapChars = () => (readSetting(gapClassSetting) === 'space' ? ' ' : '.,;:?()! ');
const charAt = (doc: PMNode, pos: number, L: Lookups = viaProseMirror) => L.textBetween(doc, pos, pos + 1, '\n', '\n');
const isPunct = (doc: PMNode, pos: number, L: Lookups) => { const c = charAt(doc, pos, L); return !!c && !isWordChar(c) && !/\s/.test(c); };

/** `inside`: the marks of each run the gap covers. */
type Gap = { from: number; to: number; left: PMNode; right: PMNode; inside: (readonly Mark[])[] };

/**
 * `para.childAfter` for offsets that never go down, as a paragraph's gaps come: one walk over its runs, where
 * childAfter scans from the first run every time (gaps × runs over a long card). Any other offset gets childAfter's
 * own answer. An object so tests can check every lookup against childAfter.
 */
export const runWalk = {
  over(para: PMNode) {
    let index = 0, offset = 0, node: PMNode | null = null;
    return (off: number): { node: PMNode | null; index: number; offset: number } => {
      if (off < offset || off >= para.content.size) return para.childAfter(off);
      node ??= para.child(0);
      while (offset + node.nodeSize <= off) { offset += node.nodeSize; node = para.child(++index); }
      return { node, index, offset };
    };
  },
};

/** Every word-to-word gap whose bookends both lie in [from, to], in body paragraphs only (headings, tags, analytics and undertags never bridge). Paragraphs wholly inside `skip` are passed over,
 *  and so is a gap in the middle of one run: it already matches both sides. */
function eachGap(doc: PMNode, from: number, to: number, fn: (g: Gap) => void, skip?: Span, L: Lookups = viaProseMirror) {
  const re = readSetting(gapClassSetting) === 'space' ? GAP_RE_SPACE : GAP_RE_BOTH;
  L.nodesBetween(doc, from, to, (para, pos) => {
    if (!para.isTextblock) return true;
    if (para.attrs.style !== 'normal') return false;
    const start = pos + 1;
    if (skip && start >= skip.from && start + para.content.size <= skip.to) return false;
    const a = Math.max(from, start), b = Math.min(to, start + para.content.size);
    // a line break is one position and one '\n', so string offsets stay document offsets
    const text = para.textBetween(a - start, b - start, undefined, '\n');
    re.lastIndex = 0;
    const childAfter = runWalk.over(para);
    for (const m of text.matchAll(re)) {
      const gf = a + m.index! + m[1].length, gt = gf + m[2].length;
      const left = childAfter(gf - 1 - start), right = childAfter(gt - start);
      if (left.index === right.index) continue;
      const inside: Gap['inside'] = [];
      for (let i = left.offset + left.node!.nodeSize > gf - start ? left.index : left.index + 1; i <= right.index; i++) if (i < right.index || right.offset < gt - start) inside.push(para.child(i).marks);
      fn({ from: gf, to: gt, left: left.node!, right: right.node!, inside });
    }
    return false;
  });
}

const ptOf = (n: PMNode) => M.size.isInSet(n.marks)?.attrs.pt ?? (M.cite.isInSet(n.marks) ? 13 : 11);
const fullyHas = (doc: PMNode, from: number, to: number, type: MarkType, L: Lookups) => {
  let all = to > from;
  L.nodesBetween(doc, from, to, (n) => { if (n.isText && !type.isInSet(n.marks)) all = false; return all; });
  return all;
};

/**
 * Bring a gap's marks in line with its two bookends: a mark both carry spans the gap (the left one's color
 * wins), a mark they disagree on comes off it. `named` covers underline, emphasis and cite; the automatic
 * bridge after a highlight leaves those alone, since whatever the gap carries there was set on purpose.
 * Marks are added over `mod` and stripped over `strip` (both default to the whole gap). The changes go into `edits`.
 * `underlined`: where this pass has already underlined a gap, by its start. Two selected words side by side share the
 * gap between them, and the second look has to see what the first one did.
 */
function fixGap(doc: PMNode, edits: MarkEdit[], g: Gap, o: { auto: boolean; named: boolean; mod?: Span; strip?: Span; underlined?: Map<number, Span>; L?: Lookups }) {
  const mod = o.mod ?? g, strip = o.strip ?? mod;
  if (mod.from >= mod.to) return;
  const L = g.left.marks, R = g.right.marks;
  const add: Mark[] = [], off: MarkType[] = [];
  const both = (t: MarkType) => (t.isInSet(L) && t.isInSet(R) ? t.isInSet(L)! : null);
  let bridgedNamed = false;
  if (o.named) {
    const lu = !!(M.underline.isInSet(L) || M.emphasis.isInSet(L)), ru = !!(M.underline.isInSet(R) || M.emphasis.isInSet(R));
    const ee = !!both(M.emphasis);
    // Emphasis on both sides keeps a continuous emphasized phrase whole. Otherwise two read words are joined
    // with underline: always when applying a format (the read-aloud join), and for mixed underline/emphasis by hand.
    const before = o.underlined?.get(g.from), over = !!before && before.from < mod.to && before.to > mod.from;
    if (ee && (!o.auto || (!over && fullyHas(doc, mod.from, mod.to, M.emphasis, o.L ?? viaProseMirror)))) { add.push(M.emphasis.create()); bridgedNamed = true; }
    else if (lu && ru) { add.push(M.underline.create()); bridgedNamed = true; o.underlined?.set(g.from, mod); }
    else off.push(M.underline, M.emphasis);
    const cite = both(M.cite);
    if (cite) { add.push(cite); bridgedNamed = true; }
    else off.push(M.cite);
    if (bridgedNamed) {
      // Strip leftover hand formatting (e.g. italic or color from an unread run) that isn't shared by both
      // bookends so the bridged gap merges cleanly with the formatted words on either side.
      for (const t of [M.color, M.bold, M.italic, M.strike]) if (!both(t)) off.push(t);
    }
  }
  for (const t of [M.highlight, M.shading]) { const m = both(t); m ? add.push(m) : off.push(t); }
  if (!o.auto || bridgedNamed) {
    // size: the smaller bookend's explicit size, so the gap never looks bigger than either word
    const lp = ptOf(g.left), rp = ptOf(g.right), ls = M.size.isInSet(L), rs = M.size.isInSet(R);
    const size = lp < rp ? ls : rp < lp ? rs : ls && rs ? ls : undefined;
    size ? add.push(size) : off.push(M.size);
  }
  // a whole file has millions of gaps, and most already have what they should: only what changes goes in
  if (strip.from < strip.to) for (const mark of off) if (g.inside.some((ms) => mark.isInSet(ms))) edits.push({ from: strip.from, to: strip.to, mark, add: false });
  for (const mark of add) if (!g.inside.every((ms) => mark.isInSet(ms))) edits.push({ from: mod.from, to: mod.to, mark, add: true });
}

/** The selection's stretches, or the whole document when nothing is selected. */
export const scopeOf = (state: EditorState): Span[] => {
  const spans = spansOf(state.selection);
  return spans.length ? spans : [{ from: 0, to: state.doc.content.size }];
};

/** Doc menu: Fix Formatting Gaps, Verbatim's macro widened to every formatting family, over the selection or the whole document. */
export const fixFormattingGaps: Command = (state, dispatch) => {
  if (isReading(state)) return false;
  const edits: MarkEdit[] = [], scope = scopeOf(state), L = lookupsFor(scope.length);
  for (const r of scope) eachGap(state.doc, r.from, r.to, (g) => fixGap(state.doc, edits, g, { auto: false, named: true, L }), undefined, L);
  const tr = bulkMarks(state.tr, edits);
  if (!tr.docChanged) return false;
  dispatch?.(tr.setMeta(NO_BRIDGE, true));
  return true;
};

/** What a formatting command just acted on: the selection (minus edge spaces, as the commands trim them), else the word at the cursor. */
function operatingRanges(old: EditorState, tr: Transaction, L: Lookups): Span[] {
  const doc = old.doc;
  const out = spansOf(old.selection).map(({ from, to }) => {
    while (from < to && /\s/.test(charAt(doc, from, L) || 'x')) from++;
    while (to > from && /\s/.test(charAt(doc, to - 1, L) || 'x')) to--;
    return { from, to };
  }).filter((r) => r.to > r.from);
  if (out.length) return out;
  const w = old.selection.empty && wordAt(old, old.selection.from);
  if (w) return [w];
  const steps = tr.steps.filter(isMarkStep);
  return [{ from: Math.min(...steps.map((s) => s.from)), to: Math.max(...steps.map((s) => s.to)) }];
}

/** Widen r by the gap on each side and the word character past it, inside the paragraph. */
function withNeighbors(doc: PMNode, r: Span, L: Lookups): Span {
  const gap = gapChars(), isGap = (p: number) => gap.includes(charAt(doc, p, L) || 'x');
  const lo = L.resolve(doc, r.from).start(), hi = L.resolve(doc, r.to).end();
  let from = r.from, to = r.to;
  while (from > lo && isGap(from - 1)) from--;
  if (from > lo) from--;
  while (to < hi && isGap(to)) to++;
  if (to < hi) to++;
  return { from, to };
}

/**
 * Punctuation the user selected with the word keeps what the command gave it ("plan." with its period).
 * A selection that starts with punctuation and runs on into the next word keeps the space after it too.
 */
function writable(doc: PMNode, g: Gap, r: Span, L: Lookups): Span {
  const inSel = (p: number) => p >= r.from && p < r.to;
  let from = g.from, to = g.to;
  while (from < to && inSel(from) && isPunct(doc, from, L)) from++;
  if (from > g.from && from < g.to && g.to <= r.to) from = g.to;
  while (to > from && inSel(to - 1) && isPunct(doc, to - 1, L)) to--;
  return { from, to };
}

/** Punctuation stuck to the word outside the selection belongs to that word: a mark the bookends disagree on stays on it. */
function strippable(doc: PMNode, g: Gap, mod: Span, r: Span, L: Lookups): Span {
  let { from, to } = mod;
  if (g.from - 1 < r.from) { let p = g.from; while (p < g.to && isPunct(doc, p, L)) p++; from = Math.max(from, p); }
  if (g.to >= r.to) { let p = g.to; while (p > g.from && isPunct(doc, p - 1, L)) p--; to = Math.min(to, p); }
  return from < to ? { from, to } : { from: mod.from, to: mod.from };
}

const BRIDGED = new Set<MarkType>([M.underline, M.emphasis, M.cite, M.highlight, M.shading]);
// Marks stripped as a side effect of applying or removing a named style (STYLE_CLEARS / OFF_CLEARS in commands.ts).
const STYLE_CLEARED = new Set<MarkType>([M.size, M.color, M.bold, M.italic, M.strike, M.unbold]);

/**
 * Automatic gap bridging: after underline, emphasis, cite, highlight or background color lands on a word,
 * the gaps at the edges of what changed are brought in line with their bookends, so formatting a word next
 * to a formatted word reads as one stretch. Rides along in the same undo step. Gaps inside the selection
 * are left exactly as the command set them.
 */
export const autoBridgePlugin = new Plugin({
  appendTransaction(trs, old, state) {
    const tr = trs[0];
    if (trs.length !== 1 || !tr.docChanged || tr.getMeta(NO_BRIDGE) || isHistoryTransaction(tr) || !readSetting(autoBridgeSetting)) return null;
    let bridged = false, named = false;
    for (const s of tr.steps) {
      if (!isMarkStep(s)) return null;
      for (const { mark: { type }, add } of markOps(s)) {
        if (BRIDGED.has(type)) bridged = true;
        else if (add || !STYLE_CLEARED.has(type)) return null;
        if (BRIDGED.has(type) && type !== M.highlight && type !== M.shading) named = true;
      }
    }
    if (!bridged) return null;
    const doc = state.doc, edits: MarkEdit[] = [], underlined = new Map<number, Span>(), L = lookupsFor(spansOf(old.selection).length);
    for (const r of operatingRanges(old, tr, L)) {
      // only spaces or punctuation were picked: that was deliberate, leave it
      if (!WORD_CHAR_RE.test(L.textBetween(doc, r.from, r.to, ' ', ' '))) continue;
      const near = withNeighbors(doc, r, L);
      eachGap(doc, near.from, near.to, (g) => {
        if (g.from - 1 >= r.from && g.to < r.to) return;
        const mod = writable(doc, g, r, L);
        fixGap(doc, edits, g, { auto: true, named, mod, strip: strippable(doc, g, mod, r, L), underlined, L });
      }, r, L);
    }
    const out = bulkMarks(state.tr, edits);
    return out.docChanged ? out.setMeta(NO_BRIDGE, true) : null;
  },
});
