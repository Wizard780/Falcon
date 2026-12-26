import { Fragment, Slice, type Node as PMNode, type Schema } from 'prosemirror-model';
import { Selection, type Transaction } from 'prosemirror-state';
import { MapResult, Mapping, ReplaceStep, Step, StepMap, StepResult, type Mappable } from 'prosemirror-transform';
import { BulkAttrsStep } from './bulk-attrs';
import { BulkMarkStep } from './bulk-marks';

type Range = { from: number; to: number };

/** A StepMap recovery token keeps the range's index in its low 16 bits, so one step has to stay under 65,536 ranges. */
const PER_STEP = 16_384;

// StepMap's own flags and token (prosemirror-transform keeps both private).
const BEFORE = 1, AFTER = 2, ACROSS = 4, SIDE = 8, INDEX = 0x10000;
const result = (pos: number, flags: number, token: number | null) =>
  new (MapResult as unknown as new (pos: number, flags: number, token: number | null) => MapResult)(pos, flags, token);

/**
 * The map of many replacements at once. It answers as one map per replacement, run in turn, would: StepMap stops at
 * the first range touching a position, which is wrong where two touch each other. It also finds that range by halves,
 * since plugins map thousands of positions (every numbered heading) through a replace of 100,000 matches.
 */
class RangesMap extends StepMap {
  /** How far the ranges before each one moved the text (and, last, all of them). */
  private readonly shift: Int32Array;
  /** Ranges whose undo an outside edit took away: see ReplaceRangesStep.map. */
  readonly gone = new Set<number>();
  /**
   * The ranges run from the last one back, as each ReplaceStep of a replaceEach did; `first`: from the first one on, as
   * the undo of those steps did. Only a position where two ranges touch tells the two apart. Inverted, the order turns.
   */
  constructor(private readonly flat: readonly number[], private readonly back = false, private readonly first = false) {
    super(flat, back);
    this.shift = new Int32Array(flat.length / 3 + 1);
    for (let i = 0; i < flat.length; i += 3) this.shift[i / 3 + 1] = this.shift[i / 3] + this.size(i / 3, true) - this.size(i / 3, false);
  }
  private size(i: number, after: boolean) { return this.flat[i * 3 + (after === this.back ? 1 : 2)]; }
  private get upward() { return this.first !== this.back; }
  /** Where range i is as it runs: the ones run before it moved the text before it, or no text before it ran yet. */
  private at(i: number) { return this.flat[i * 3] + (this.first ? (this.back ? -1 : 1) * this.shift[i] : 0); }
  /** Where range i is in the doc mapped from. */
  private start(i: number) { return this.at(i) - (this.upward ? this.shift[i] : 0); }

  map(pos: number, assoc = 1) { return this.run(pos, assoc).pos; }
  mapResult(pos: number, assoc = 1) {
    const r = this.run(pos, assoc);
    return result(r.pos, r.flags, r.token);
  }
  invert() { return new RangesMap(this.flat, !this.back, this.first); }
  /** StepMap's own adds up every range before this one, for each position it recovers. */
  recover(token: number) {
    const i = token % INDEX;
    return this.flat[i * 3] + (this.back ? 0 : this.shift[i]) + (token - i) / INDEX;
  }
  /** The same map as one per range, to run in turn. */
  split(): StepMap[] {
    const out: StepMap[] = [], n = this.shift.length - 1;
    for (let k = 0; k < n; k++) { const i = this.upward ? k : n - 1 - k; out.push(new StepMap([this.at(i), this.size(i, false), this.size(i, true)])); }
    return out;
  }

  private run(pos: number, assoc: number) {
    const n = this.shift.length - 1;
    let lo = 0, hi = n; // the first range that ends at or after pos
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.start(mid) + this.size(mid, false) < pos) lo = mid + 1; else hi = mid;
    }
    let flags = 0, token: number | null = null;
    const one = (i: number, pos: number) => {
      const start = this.at(i), old = this.size(i, false), end = start + old, now = this.size(i, true);
      if (pos > end) return pos + now - old; // a later insertion here already carried it past
      const side = !old ? assoc : pos === start ? -1 : pos === end ? 1 : assoc;
      if (old) flags |= (pos === start ? AFTER : pos === end ? BEFORE : ACROSS) | (pos === (assoc < 0 ? start : end) ? 0 : SIDE);
      if (token === null && pos !== (assoc < 0 ? start : end) && !this.gone.has(i)) token = i + (pos - start) * INDEX;
      return start + (side < 0 ? 0 : now);
    };
    if (this.upward) {
      // each range counts positions after the ones before it ran: one ending where the next starts hands pos on to it
      pos += this.shift[lo];
      for (let i = lo; i < n && this.at(i) <= pos; i++) pos = one(i, pos);
      return { pos, flags, token };
    }
    // and ones ending where it starts: the range after can bring pos back to their end (an insert before a deletion)
    while (lo > 0 && lo < n && this.start(lo - 1) + this.size(lo - 1, false) === this.start(lo)) lo--;
    let last = lo;
    while (last < n && this.start(last) <= pos) last++;
    // from the last one back, so the ranges still to come sit where they did
    for (let i = last - 1; i >= lo; i--) pos = one(i, pos);
    return { pos: pos + this.shift[lo], flags, token };
  }
}

/**
 * `mapping` for DecorationSet.map, which loses its place inside a table when one map holds many ranges. It goes over every
 * range for every block with a decoration, so this is for a few of them.
 */
export const forDecorations = (mapping: Mapping) => new Mapping(mapping.maps.flatMap((m) => (m instanceof RangesMap ? m.split() : [m])));

/**
 * Calls `edit` once for each textblock holding some of the sorted `ranges`, and puts what it returns in that block's
 * place. Untouched blocks stay the same objects. Null when a range isn't inside one textblock.
 */
function eachBlock(doc: PMNode, ranges: readonly Range[], edit: (block: PMNode, start: number, lo: number, hi: number) => PMNode): PMNode | null {
  let at = 0;
  const walk = (node: PMNode, start: number): PMNode => {
    if (node.isTextblock) {
      const lo = at, end = start + node.content.size;
      while (at < ranges.length && ranges[at].from >= start && ranges[at].to <= end) at++;
      return at > lo ? edit(node, start, lo, at) : node;
    }
    let kids: PMNode[] | null = null;
    node.forEach((child, off, i) => {
      if (at >= ranges.length || ranges[at].from >= start + off + child.nodeSize) return;
      const next = walk(child, start + off + 1);
      if (next !== child) (kids ??= node.content.content.slice())[i] = next;
    });
    return kids ? node.copy(Fragment.from(kids)) : node;
  };
  const out = walk(doc, 0);
  return at === ranges.length ? out : null;
}

/**
 * Whether every range starts and ends between two of the doc's own blocks (whole paragraphs, Auto-Format's), so the
 * doc can take them all the way a paragraph takes ranges of its text: the doc's content counts from position 0.
 */
function betweenBlocks(doc: PMNode, ranges: readonly Range[]) {
  const cuts = cutsOf(ranges, 0, 0, ranges.length);
  let c = 0;
  doc.forEach((_, off) => { while (c < cuts.length && cuts[c] === off) c++; });
  while (c < cuts.length && cuts[c] === doc.content.size) c++;
  return c === cuts.length;
}

/** Parts that each put in whole blocks (whole paragraphs, Auto-Format's), not text inside one. */
const blocksOnly = (parts: readonly ReplaceStep[]) => parts.every((p) => p.slice.content.firstChild?.isBlock && !p.slice.openStart && !p.slice.openEnd);

/** The nodes of `content` between each two cuts (sorted offsets), in one pass. */
function pieces(content: Fragment, cuts: readonly number[]): PMNode[][] {
  let piece: PMNode[] = [], c = 0;
  const out = [piece];
  const cut = () => { out.push(piece = []); c++; };
  content.forEach((node, off) => {
    let done = 0;
    while (c < cuts.length && cuts[c] < off + node.nodeSize) {
      const at = cuts[c] - off;
      if (at > done) { piece.push(node.cut(done, at)); done = at; }
      cut();
    }
    piece.push(done ? node.cut(done) : node);
  });
  while (c < cuts.length) cut();
  return out;
}
const cutsOf = (ranges: readonly Range[], start: number, lo: number, hi: number) => {
  const cuts: number[] = [];
  for (let i = lo; i < hi; i++) cuts.push(ranges[i].from - start, ranges[i].to - start);
  return cuts;
};

/**
 * The doc with every part put in at once, for parts the other paths don't take: one may also run from inside a paragraph
 * to inside a later one beside it (Condense joining them), sit between blocks, or put in a slice open one level at either
 * end (splitting a paragraph: uncondense, and the undo of a join). Each touched paragraph is rebuilt once and the rest stay
 * the same objects. The result is ProseMirror's own for each of these shapes; anything else is null, and apply falls back
 * to one part at a time. `old`, when given, gets what each part replaces, as doc.slice gives it.
 */
function across(doc: PMNode, parts: readonly ReplaceStep[], old?: Slice[]): PMNode | null {
  let at = 0;
  const level = (node: PMNode, start: number): PMNode | null => {
    const end = start + node.content.size, out: PMNode[] = [];
    // child i starts at cs; everything before pos is in out, or in the paragraph being rebuilt
    let i = 0, cs = start, pos = start;
    let open: { node: PMNode; content: PMNode[] } | null = null;
    const close = () => {
      const content = Fragment.from(open!.content);
      if (!open!.node.type.validContent(content)) return false;
      out.push(open!.node.copy(content));
      open = null;
      return true;
    };
    const copy = (to: number) => {
      while (pos < to) {
        const child = node.child(i), ce = cs + child.nodeSize;
        if (pos === cs && !open && to >= ce) { out.push(child); pos = cs = ce; i++; continue; }
        if (!child.isTextblock || (pos === cs) === !!open) return false;
        if (pos === cs) { open = { node: child, content: [] }; pos++; }
        const stop = Math.min(to, ce - 1);
        if (stop > pos) child.content.cut(pos - cs - 1, stop - cs - 1).forEach((n) => { open!.content.push(n); });
        pos = stop;
        if (to < ce) break;
        if (!close()) return false;
        pos = cs = ce;
        i++;
      }
      return true;
    };
    const put = (slice: Slice) => {
      const { content, openStart, openEnd } = slice, n = content.childCount;
      if (!n) return !openStart && !openEnd;
      if (!openStart && !openEnd && content.firstChild!.isInline) {
        if (!open) return false;
        content.forEach((c) => { open!.content.push(c); });
        return true;
      }
      for (let k = 0; k < n; k++) {
        const b = content.child(k), first = k === 0 && openStart > 0, last = k === n - 1 && openEnd > 0;
        if (b.isInline || ((first || last) && !b.isTextblock) || !open !== !first) return false;
        // the open first block's text goes on the end of the paragraph it lands in, the open last one starts a paragraph
        if (!first && last) open = { node: b, content: [] };
        if (first || last) b.content.forEach((c) => { open!.content.push(c); });
        else out.push(b);
        if (first && !last && !close()) return false;
      }
      return true;
    };
    while (at < parts.length && parts[at].from >= start && parts[at].to <= end) {
      const p = parts[at];
      // (one starting inside a table the level above already rebuilt: ProseMirror decides that one)
      if (p.from < pos || p.slice.openStart > 1 || p.slice.openEnd > 1) return null;
      // the child holding p.from, or starting at it
      let j = i, s = cs;
      while (j < node.childCount && s + node.child(j).nodeSize <= p.from) s += node.child(j++).nodeSize;
      const holder = j < node.childCount && s < p.from ? node.child(j) : null;
      if (holder && !holder.isTextblock) {
        // inside a table: its own level takes this part and the ones after it there
        if (p.to >= s + holder.nodeSize || !copy(s) || open) return null;
        const kid = level(holder, s + 1);
        if (!kid) return null;
        out.push(kid);
        pos = cs = s + holder.nodeSize;
        i = j + 1;
        continue;
      }
      if (!copy(p.from)) return null;
      // where p.to falls: the child holding it, or past the last one it covers
      let k = i, e = cs;
      while (k < node.childCount && e + node.child(k).nodeSize <= p.to) e += node.child(k++).nodeSize;
      const into = k < node.childCount && e < p.to ? node.child(k) : null;
      if (into && !into.isTextblock) return null;
      const fromIn = pos > cs ? 1 : 0, toIn = into ? 1 : 0;
      if (fromIn - p.slice.openStart !== toIn - p.slice.openEnd) return null;
      // a join today's tr.join made only goes between two paragraphs side by side, with nothing between
      if ((p as unknown as { structure: boolean }).structure && p.from < p.to && !(fromIn && toIn && k === i + 1 && p.from === e - 1 && p.to === e + 1)) return null;
      if (old) {
        const sameBlock = fromIn && toIn && k === i;
        if (sameBlock) old[at] = new Slice(node.child(i).content.cut(p.from - cs - 1, p.to - cs - 1), 0, 0);
        else {
          const nodes: PMNode[] = [];
          for (let m = i, ms = cs; m < node.childCount && ms < p.to; ms += node.child(m++).nodeSize) {
            const c = node.child(m), me = ms + c.nodeSize;
            if (me > p.from) nodes.push(c.cut(Math.max(0, p.from - ms - 1), Math.min(c.content.size, p.to - ms - 1)));
          }
          old[at] = new Slice(Fragment.from(nodes), fromIn, toIn);
        }
      }
      if (!put(p.slice)) return null;
      i = k;
      cs = e;
      pos = p.to;
      at++;
    }
    if (!copy(end) || open) return null;
    const content = Fragment.from(out);
    return node.type.validContent(content) ? node.copy(content) : null;
  };
  const out = level(doc, 0);
  return out && at === parts.length ? out : null;
}

/** One object for each of the few slices that keep coming up: a replace keeps one per match for undo, and journals them. */
function sharer() {
  const seen: Slice[] = [];
  return (nodes: PMNode[]) => {
    if (!nodes.length) return Slice.empty;
    const slice = new Slice(Fragment.from(nodes), 0, 0);
    for (const s of seen) if (s.eq(slice)) return s;
    if (seen.length < 16) seen.push(slice);
    return slice;
  };
}

/** `parts` (sorted, counting positions in the doc they're made on) one at a time as they run, each where it is as it runs. */
function runs(parts: readonly ReplaceStep[], first: boolean): ReplaceStep[] {
  if (!first) return parts.slice().reverse();
  let shift = 0;
  return parts.map((p) => { const q = new ReplaceStep(p.from + shift, p.to + shift, p.slice); shift += p.slice.size - (p.to - p.from); return q; });
}
/** The other way: parts for a ReplaceRangesStep, and its order, or null when they don't run from one end to the other. */
function unrun(run: readonly ReplaceStep[]): { parts: ReplaceStep[]; first: boolean } | null {
  if (run.every((p, k) => !k || p.to <= run[k - 1].from)) return { parts: run.slice().reverse(), first: false };
  if (!run.every((p, k) => !k || p.from >= run[k - 1].from + run[k - 1].slice.size)) return null;
  let shift = 0;
  return { parts: run.map((p) => { const q = new ReplaceStep(p.from - shift, p.to - shift, p.slice); shift += p.slice.size - (p.to - p.from); return q; }), first: true };
}
/**
 * `run` (as it runs) joined where the history joins the undo of one ReplaceStep each (ReplaceStep.merge): it goes over
 * them in the order the steps undone were made, the reverse of this, and joins each with what came before it.
 */
function fold(run: readonly ReplaceStep[]): ReplaceStep[] {
  const out: ReplaceStep[] = [];
  let acc = run[run.length - 1];
  for (let k = run.length - 2; k >= 0; k--) {
    const m = run[k].merge(acc) as ReplaceStep | null;
    if (m) acc = m; else { out.push(acc); acc = run[k]; }
  }
  out.push(acc);
  return out.reverse();
}

/**
 * Many replacements in one step: `parts` are sorted, don't overlap and all count positions in the doc before the step.
 * One ReplaceStep each copies the doc's list of paragraphs once per match, and undo does it again: replacing "the" in a
 * long file ran out of memory.
 */
export class ReplaceRangesStep extends Step {
  private made?: RangesMap;
  /**
   * `undoes` is the map of the step this one is the inverse of; `dead` the parts an outside edit emptied (see map).
   * `joins`: the history joins touching parts' undo into one, as when each was a ReplaceStep of its own (see merge).
   * `'seams'`: each part was a ReplaceStep of its own, and the history joins the undo of two only where they touch.
   * `first`: the parts map from the first one on, as the undo of one step each did (see RangesMap); an inverse turns it.
   */
  constructor(readonly parts: readonly ReplaceStep[], private readonly undoes?: RangesMap, private readonly dead: ReadonlySet<number> = new Set(), readonly joins: boolean | 'seams' = false, readonly first = false) { super(); }

  apply(doc: PMNode) {
    let ok = this.parts.every((p) => !p.slice.openStart && !p.slice.openEnd);
    const fill = (block: PMNode, start: number, lo: number, hi: number) => {
      const kept = pieces(block.content, cutsOf(this.parts, start, lo, hi)), nodes = kept[0];
      for (let i = lo; i < hi; i++) {
        this.parts[i].slice.content.forEach((n) => { nodes.push(n); });
        for (const n of kept[(i - lo) * 2 + 2]) nodes.push(n);
      }
      const content = Fragment.from(nodes);
      ok &&= block.type.validContent(content);
      return block.copy(content);
    };
    const next = ok && (eachBlock(doc, this.parts, fill) ?? (betweenBlocks(doc, this.parts) ? fill(doc, 0, 0, this.parts.length) : null));
    if (ok && next) return StepResult.ok(next);
    const joined = across(doc, this.parts);
    if (joined) return StepResult.ok(joined);
    // an edit undo skips over split a paragraph inside one of the ranges: replace them one at a time
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const r = this.parts[i].apply(doc);
      if (!r.doc) return r;
      doc = r.doc;
    }
    return StepResult.ok(doc);
  }

  // kept: the history holds on to this very map, and `map` below marks it
  getMap() { return (this.made ??= new RangesMap(this.parts.flatMap((p) => [p.from, p.to - p.from, p.slice.size]), false, this.first)); }

  invert(doc: PMNode) {
    const old: Slice[] = [];
    const keep = (share: (nodes: PMNode[]) => Slice) => (block: PMNode, start: number, lo: number, hi: number) => {
      const cut = pieces(block.content, cutsOf(this.parts, start, lo, hi));
      for (let i = lo; i < hi; i++) old[i] = share(cut[(i - lo) * 2 + 1]);
      return block;
    };
    // whole paragraphs are seldom the same as each other, and undo puts back the very nodes doc.slice would
    const whole = eachBlock(doc, this.parts, keep(sharer())) ??
      (betweenBlocks(doc, this.parts) ? keep((nodes) => new Slice(Fragment.from(nodes), 0, 0))(doc, 0, 0, this.parts.length) : null) ??
      (across(doc, this.parts, old) ? doc : null);
    let shift = 0;
    const parts = this.parts.map((p, i) => {
      const from = p.from + shift;
      shift += p.slice.size - (p.to - p.from);
      return new ReplaceStep(from, from + p.slice.size, whole ? old[i] : doc.slice(p.from, p.to));
    });
    // a part per ReplaceStep: the history would have joined the undo of ones that touch
    const joined = this.joins === 'seams' && !this.dead.size && parts.length > 1 ? unrun(fold(runs(parts, !this.first))) : null;
    if (joined && joined.parts.length < parts.length) return new ReplaceRangesStep(joined.parts, undefined, undefined, this.joins, joined.first);
    return new ReplaceRangesStep(parts, this.getMap(), this.dead, this.joins, !this.first);
  }

  /**
   * Undo maps its steps through edits it doesn't cover. A match such an edit deleted has nothing left to undo, but it
   * keeps its place as an empty part: the history pairs this step's map with the first one's by the index of the range.
   * The first one's is told, so an older edit inside that match counts as deleted too, instead of coming back.
   */
  map(mapping: Mappable) {
    const dead = new Set(this.dead);
    const parts = this.parts.map((p, i) => {
      const to = dead.has(i) ? null : p.map(mapping);
      if (to) return to;
      dead.add(i);
      this.undoes?.gone.add(i);
      const pos = mapping.map(p.from);
      return new ReplaceStep(pos, pos, Slice.empty);
    });
    return dead.size < parts.length ? new ReplaceRangesStep(parts, undefined, dead, this.joins, this.first) : null;
  }

  /**
   * The history joins the undo of whole paragraphs that touch, as it did when each was a ReplaceStep of its own
   * (ReplaceStep.merge): `other` comes after this step, and a position inside such a run goes to the run's edge.
   * Only for parts of whole blocks (Auto-Format's) and steps that `join` (replaceEach's, which also take in a plain
   * ReplaceStep after them): Replace All's matches stay apart, as they always have.
   */
  merge(step: Step): ReplaceRangesStep | null {
    if (this.joins === 'seams') return this.seam(step);
    const plain = this.joins && step instanceof ReplaceStep && !step.slice.openStart && !step.slice.openEnd && !(step as unknown as { structure: boolean }).structure;
    const other = plain ? new ReplaceRangesStep([step], undefined, undefined, true) : step;
    if (!(other instanceof ReplaceRangesStep) || this.dead.size || other.dead.size) return null;
    // the order only shows where parts touch, and one part has none: two of several must agree
    if (this.first !== other.first && this.parts.length > 1 && other.parts.length > 1) return null;
    const first = this.parts.length > 1 ? this.first : other.first;
    const joins = this.joins && other.joins;
    if (!joins && (!blocksOnly(this.parts) || !blocksOnly(other.parts))) return null;
    // other's parts count positions after this step: count them before it, where none may fall inside one of this step's
    const all: ReplaceStep[] = [];
    let i = 0, shift = 0;
    for (const p of other.parts) {
      for (let q = this.parts[i]; q && q.from + shift + q.slice.size <= p.from; q = this.parts[++i]) { all.push(q); shift += q.slice.size - (q.to - q.from); }
      if (i < this.parts.length && this.parts[i].from + shift < p.to) return null;
      all.push(new ReplaceStep(p.from - shift, p.to - shift, p.slice));
    }
    while (i < this.parts.length) all.push(this.parts[i++]);
    const parts: ReplaceStep[] = [];
    for (const p of all) {
      const last = parts[parts.length - 1];
      if (last && last.to === p.from && !last.slice.openEnd && !p.slice.openStart) parts[parts.length - 1] = new ReplaceStep(last.from, p.to, new Slice(last.slice.content.append(p.slice.content), last.slice.openStart, p.slice.openEnd));
      else parts.push(p);
    }
    return parts.length < INDEX ? new ReplaceRangesStep(parts, undefined, undefined, joins, first) : null;
  }

  /** merge for 'seams': this step's part that runs last joins `step`'s that runs first, as two ReplaceSteps' undo did. */
  private seam(step: Step): ReplaceRangesStep | null {
    const other = step instanceof ReplaceStep ? [step] : step instanceof ReplaceRangesStep && step.joins === 'seams' && !step.dead.size ? runs(step.parts, step.first) : null;
    if (!other || this.dead.size) return null;
    const mine = runs(this.parts, this.first);
    const m = mine[mine.length - 1].merge(other[0]) as ReplaceStep | null;
    const joined = m && unrun([...mine.slice(0, -1), m, ...other.slice(1)]);
    return joined && joined.parts.length < INDEX ? new ReplaceRangesStep(joined.parts, undefined, undefined, 'seams', joined.first) : null;
  }

  /** `at` is [from, to, index into slices] for each part: most of them put in the same few slices. */
  toJSON() {
    const index = new Map<Slice, number>(), at: number[] = [];
    for (const p of this.parts) {
      let i = index.get(p.slice);
      if (i === undefined) index.set(p.slice, (i = index.size));
      at.push(p.from, p.to, i);
    }
    return { stepType: 'falconReplaceRanges', slices: [...index.keys()].map((s) => s.toJSON()), at, ...(this.first ? { first: true } : {}) };
  }
  static fromJSON(schema: Schema, json: { slices?: unknown; at?: unknown; first?: unknown }) {
    const { slices: raw, at } = json;
    if (!Array.isArray(raw) || !Array.isArray(at) || !at.length || at.length % 3 || at.length / 3 >= INDEX) throw new RangeError('Invalid input for ReplaceRangesStep.fromJSON');
    const slices = raw.map((s) => Slice.fromJSON(schema, s)), parts: ReplaceStep[] = [];
    for (let i = 0, end = 0; i < at.length; i += 3) {
      const [from, to, s] = [at[i], at[i + 1], at[i + 2]];
      if (![from, to, s].every(Number.isSafeInteger) || from < end || to < from || !slices[s]) throw new RangeError('Invalid range for ReplaceRangesStep.fromJSON');
      parts.push(new ReplaceStep(from, to, slices[s]));
      end = to;
    }
    return new ReplaceRangesStep(parts, undefined, undefined, false, json.first === true);
  }
}
try { Step.jsonID('falconReplaceRanges', ReplaceRangesStep); } catch { /* this file ran twice (a test that resets its modules): the first one stays */ }

/** How many edits a step stands for. */
export const editsIn = (step: Step) => (step instanceof ReplaceRangesStep ? step.parts.length : step instanceof BulkMarkStep ? step.ops.length : step instanceof BulkAttrsStep ? step.edits.length : 1);

/**
 * Put `text` in place of every range (sorted, each of plain text inside one paragraph), or delete them when it is
 * empty. The same result as `tr.insertText(text, from, to)` or `tr.delete(from, to)` on each, from the last one back.
 */
export function replaceRanges(tr: Transaction, ranges: readonly Range[], text: string, perStep = PER_STEP) {
  const parts: ReplaceStep[] = new Array(ranges.length), share = sharer();
  const stored = tr.storedMarks, end = tr.selection.to;
  let collapse = false;
  eachBlock(tr.doc, ranges, (block, start, lo, hi) => {
    // the node each range starts in, and the one after its end
    const around: [PMNode, PMNode | null][] = [];
    if (text) {
      const cuts = cutsOf(ranges, start, lo, hi), at: PMNode[] = [];
      block.forEach((n, off) => { while (at.length < cuts.length && cuts[at.length] < off + n.nodeSize) at.push(n); });
      for (let i = 0; i < cuts.length; i += 2) around.push([at[i], at[i + 1] ?? null]);
    }
    for (let i = hi - 1; i >= lo; i--) {
      const { from, to } = ranges[i];
      let slice = Slice.empty;
      if (text) {
        // $from.marksAcross($to), with the match just after this one already replaced
        const [first, after] = around[i - lo];
        const next = i + 1 < hi && ranges[i + 1].from === to ? parts[i + 1].slice.content.firstChild : after;
        const marks = (i === ranges.length - 1 && stored) || first.marks.filter((m) => m.type.spec.inclusive !== false || (next && m.isInSet(next.marks)));
        slice = share([block.type.schema.text(text, marks)]);
        if (end > from && end <= to) collapse = true;
      }
      parts[i] = new ReplaceStep(from, to, slice);
    }
    return block;
  });
  stepParts(tr, parts, perStep);
  // insertText leaves a caret where a selection ended in or at the end of what it replaced
  if (collapse && !tr.selection.empty) tr.setSelection(Selection.near(tr.selection.$to));
}

/**
 * Puts sorted, non-overlapping `parts` (positions in `tr.doc`) in as few steps as hold them, with the same result and
 * mapping as one ReplaceStep each from the last one back. The first part gets a plain step of its own, last: typing
 * next to what the last step of an undo changed soon enough joins that undo, so typing by any other part would.
 */
export function stepParts(tr: Transaction, parts: readonly ReplaceStep[], perStep = PER_STEP) {
  for (let i = parts.length; i > 1; i -= perStep) tr.step(new ReplaceRangesStep(parts.slice(Math.max(1, i - perStep), i)));
  if (parts.length) tr.step(parts[0]);
}

/**
 * Puts in sorted, non-overlapping `parts` that each replace whole top-level blocks (positions in `tr.doc`), with the
 * mapping and undo of one ReplaceStep each from the last one back. The last part and the first get steps of their
 * own: typing right before the edit joins its undo only beside the last one, and typing right after only beside the
 * first, as with one step each.
 */
export function replaceBlocks(tr: Transaction, parts: readonly ReplaceStep[]) {
  const n = parts.length;
  if (n > 1) tr.step(new ReplaceRangesStep([parts[n - 1]]));
  for (let i = n - 1; i > 1; i -= PER_STEP) tr.step(new ReplaceRangesStep(parts.slice(Math.max(1, i - PER_STEP), i)));
  if (n) tr.step(new ReplaceRangesStep([parts[0]]));
}

/** This many replacements or fewer stay ProseMirror's own steps, as with bulkMarks. */
const PLAIN_MAX = 8;
/** The most touching parts at the end that replaceEach makes as plain steps (see there). */
const TAIL_MAX = 64;

/**
 * tr.step for each of `parts`, in order (stepParts is for parts made from the last one back): ReplaceSteps that don't
 * overlap, each inside one paragraph and counting positions in tr.doc as it is now. The same doc and the same undo,
 * but one step for most of them when there are many.
 * - Undo history joins an edit to the one before it by comparing the first change of one with the last of the other,
 *   so the first part is a plain step made first, and the last one made last.
 * - It also joins the undo of touching parts into one run, through ReplaceStep.merge, which takes only plain steps:
 *   the joining steps here do the same (ReplaceRangesStep.merge), and the run of touching parts at the end, up to
 *   TAIL_MAX of them, stays plain so typing right after it joins as before.
 */
export function replaceEach(tr: Transaction, parts: readonly ReplaceStep[], perStep = PER_STEP): Transaction {
  const start = tr.mapping.maps.length;
  const moved = (p: ReplaceStep) => p.map(tr.mapping.slice(start));
  const put = (p: ReplaceStep) => { const s = moved(p); if (s) tr.step(s); };
  const n = parts.length, touch = (a: ReplaceStep, b: ReplaceStep) => a.to === b.from || b.to === a.from;
  let tail = n - 1;
  while (tail > 1 && n - tail < TAIL_MAX && touch(parts[tail - 1], parts[tail])) tail--;
  // past TAIL_MAX the run goes on into the joining steps, and only the last part is its own (joining) step
  const capped = tail > 1 && touch(parts[tail - 1], parts[tail]);
  if (capped) tail = n - 1;
  const first = parts[0], middle = parts.slice(1, tail).sort((a, b) => a.from - b.from), end = parts.slice(tail);
  const apart = (a: ReplaceStep, b: ReplaceStep) => a.to <= b.from || b.to <= a.from;
  const sorted = [first, ...middle, ...end].sort((a, b) => a.from - b.from);
  if (n <= PLAIN_MAX || middle.length < 2 || sorted.some((p, i) => i && !apart(sorted[i - 1], p))) {
    parts.forEach(put);
    return tr;
  }
  put(first);
  // a part that keeps its size moves nothing after it, so the rest need no mapping (changing case keeps every size)
  const kept = first.slice.size === first.to - first.from && middle.every((p) => p.slice.size === p.to - p.from);
  for (let i = middle.length; i > 0; i -= perStep) {
    const chunk = middle.slice(Math.max(0, i - perStep), i);
    tr.step(new ReplaceRangesStep(kept ? chunk : chunk.map((p) => moved(p)!), undefined, undefined, true));
  }
  if (capped) tr.step(new ReplaceRangesStep([moved(end[0])!], undefined, undefined, true));
  else end.forEach(put);
  return tr;
}

/**
 * Up to this many edits stay plain steps in stepGroups: a joining step costs a few walks over the whole doc, and the
 * plugins look over all of it after one, which was slower than a card's few dozen plain steps in a big file.
 */
const GROUPS_PLAIN = 32;

/**
 * Edits made in `groups`, one after another. Each group is sorted, as stepParts takes it, and counts positions in the doc
 * as that group starts; the same doc and mapping as one ReplaceStep each, every group from its last part back (where two
 * parts touch, the later one in the list goes first). The very first and very last of those get plain steps of their own,
 * with every part touching them, so quick edits around this join its undo or don't, as before. The steps between are
 * 'seams': their undo joins where two parts touch, as the history did with one ReplaceStep each.
 */
export function stepGroups(tr: Transaction, groups: readonly (readonly ReplaceStep[])[], perStep = PER_STEP, plain = GROUPS_PLAIN): Transaction {
  const all = groups.filter((g) => g.length);
  const first = all[0], last = all[all.length - 1];
  // the ends stay plain with every part touching them: the history joins those parts' undo with each other and with typing
  let a = first ? first.length - 1 : 0, b = 0;
  while (a > 0 && first[a - 1].to === first[a].from) a--;
  while (last && b < last.length - 1 && last[b].to === last[b + 1].from) b++;
  if (all.reduce((n, g) => n + g.length, 0) <= plain || (all.length === 1 && a <= b + 1)) {
    for (const g of all) for (let i = g.length - 1; i >= 0; i--) tr.step(g[i]);
    return tr;
  }
  for (let i = first.length - 1; i >= a; i--) tr.step(first[i]);
  for (const g of all) {
    const middle = g.slice(g === last ? b + 1 : 0, g === first ? a : g.length);
    for (let i = middle.length; i > 0; i -= perStep) tr.step(new ReplaceRangesStep(middle.slice(Math.max(0, i - perStep), i), undefined, undefined, 'seams'));
  }
  for (let i = b; i >= 0; i--) tr.step(last[i]);
  return tr;
}
