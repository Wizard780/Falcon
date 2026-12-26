// Seeded random formatting sessions over random documents, for proving a change leaves every result as it was:
// each run is a log of the doc, selection and stored marks after every command, edit, undo and redo.
import { Fragment, Slice, type Mark, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import { createState } from '../src/editor/editor';
import { schema, PARA_STYLES } from '../src/editor/schema';
import { falconKeys } from '../src/editor/keymap';
import { selectSimilar } from '../src/editor/doc-tools';
import { fixFormattingGaps } from '../src/editor/doc-tools/gaps';
import { MultiSelection, multiSelectionPlugin, type Span } from '../src/editor/multi';
import { P, setPref } from '../src/editor/prefs';

const M = schema.marks, N = schema.nodes;

export function rng(seed: number) {
  let s = (seed * 2654435761) >>> 0 || 1;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(a: readonly T[]) => a[Math.floor(next() * a.length)], chance: (p: number) => next() < p };
}
type R = ReturnType<typeof rng>;

const WORDS = ['plan', 'growth', 'war', 'a', 'I', 'it’s', "don't", '"quoted"', '“curly”', '1990', 'x', 'Économie', 'ok'];
const SEPS = [' ', ' ', ' ', '  ', ', ', '. ', '; ', ': ', ' (', ') ', '! ', '? ', '-', ' — ', '–', '.', ',', '\t', ' . '];
const COLORS = ['yellow', 'green', 'cyan'];

function marks(r: R): readonly Mark[] {
  let set: readonly Mark[] = [];
  const add = (m: Mark) => { set = m.addToSet(set); };
  if (r.chance(0.45)) add(r.chance(0.75) ? M.underline.create() : M.emphasis.create());
  if (r.chance(0.35)) add(M.highlight.create({ color: r.pick(COLORS) }));
  if (r.chance(0.1)) add(M.shading.create({ color: r.pick(['#D9D9D9', '#FFFF00']) }));
  if (r.chance(0.12)) add(M.cite.create());
  if (r.chance(0.15)) add(M.size.create({ pt: r.pick([8, 11, 13]) }));
  if (r.chance(0.08)) add(M.bold.create());
  if (r.chance(0.05)) add(M.italic.create());
  if (r.chance(0.04)) add(M.color.create({ color: '#1F3864' }));
  if (r.chance(0.05)) add(M.link.create({ href: 'https://example.com/' + r.int(3) }));
  return set;
}

function inline(r: R, n: number): PMNode[] {
  const out: PMNode[] = [];
  // a few runs share one mark set, as Select Similar's matches do
  const palette = Array.from({ length: 1 + r.int(4) }, () => marks(r));
  for (let i = 0; i < n; i++) {
    const roll = r.next();
    if (roll < 0.04) out.push(N.hard_break.create());
    else if (roll < 0.06) out.push(N.footnote.create({ content: [] }, null, r.pick(palette)));
    else if (roll < 0.07) out.push(N.image.create({ src: 'data:image/png;base64,AA==' }));
    else {
      let t = '';
      for (let w = 1 + r.int(4); w > 0; w--) t += r.pick(WORDS) + (w > 1 || r.chance(0.5) ? r.pick(SEPS) : '');
      if (r.chance(0.08)) t = r.pick([' ', '  ', ', ', '.']);
      out.push(schema.text(t, r.pick(palette)));
    }
  }
  return out;
}

/** `wide`: now and then a paragraph of 35 or more runs, as long cards have, and the odd huge one. */
function para(r: R, wide = false): PMNode {
  const style = r.chance(0.7) ? 'normal' : r.pick(PARA_STYLES);
  const runs = wide && r.chance(0.02) ? 300 + r.int(200) : wide && r.chance(0.3) ? 35 + r.int(30) : 1 + r.int(9);
  return N.paragraph.create({ style }, r.chance(0.06) ? [] : inline(r, runs));
}

/** `wide`: long paragraphs, and tables of 33 rows or more, so lookups inside a node with many children are exercised too. */
export function randomDoc(r: R, size: number, wide = false): PMNode {
  const kids: PMNode[] = [];
  for (let i = 0; i < size; i++) {
    if (r.chance(wide ? 0.08 : 0.04)) {
      const cell = () => N.table_cell.create(null, Array.from({ length: 1 + r.int(2) }, () => para(r, wide)));
      const rows = wide && r.chance(0.4) ? 33 + r.int(10) : 1 + r.int(3);
      kids.push(N.table.create(null, Array.from({ length: rows }, () => N.table_row.create(null, Array.from({ length: 1 + r.int(3) }, cell)))));
    } else kids.push(para(r, wide));
  }
  return N.doc.create(null, kids);
}

/** Positions inside text, so random spans look like what people select; some land on boundaries too. */
function points(doc: PMNode): number[] {
  const out: number[] = [];
  doc.descendants((n, pos) => { if (n.isText) for (let i = 0; i <= n.nodeSize; i++) out.push(pos + i); else if (n.isInline) out.push(pos, pos + 1); return true; });
  return out.length ? out : [1];
}

function randomSpans(r: R, doc: PMNode, n: number): Span[] {
  const pts = points(doc), spans: Span[] = [], starts: number[] = [];
  doc.forEach((_, pos) => { starts.push(pos); });
  for (let i = 0; i < n; i++) {
    const k = r.int(pts.length);
    const roll = r.next();
    // short, word-sized, touching the last one, or the odd long one across paragraphs
    const len = roll < 0.6 ? 1 + r.int(8) : roll < 0.9 ? 1 + r.int(30) : 1 + r.int(200);
    let from = pts[k], to = pts[Math.min(pts.length - 1, k + len)];
    if (spans.length && r.chance(0.2)) { const last = spans[spans.length - 1]; from = r.chance(0.5) ? last.to : last.to + 1; to = from + 1 + r.int(10); }
    if (r.chance(0.05)) { from = r.int(doc.content.size + 1); to = from + r.int(20); }
    // from just before a paragraph or table into it, or across it
    if (r.chance(0.08)) { from = Math.max(0, r.pick(starts) - r.int(3)); to = from + 1 + r.int(80); }
    spans.push({ from: Math.min(from, to), to: Math.min(doc.content.size, Math.max(from, to)) });
  }
  return spans;
}

const KEYS = ['F4', 'F5', 'F6', 'F7', 'Mod-F7', 'Mod-F8', 'F8', 'F9', 'F9', 'F10', 'F11', 'F11', 'F11', 'Mod-F11', 'F12', 'Mod-8', 'Mod-Shift-8', 'Mod-b', 'Mod-i', 'Mod-u', 'Mod-Shift-=', 'Alt-F8'];

export type Settings = { bridge: boolean; gaps: 'space' | 'both'; hlUnderlined: boolean };

export function applySettings(s: Settings) {
  localStorage.setItem('falcon.autoBridge', s.bridge ? 'on' : 'off');
  localStorage.setItem('falcon.bridgeGaps', s.gaps);
  setPref(P.hlUnderlined, s.hlUnderlined);
}

/**
 * One session: a random doc, settings, a selection made one of several ways, then a few formatting keys and edits,
 * then undo all the way back and redo all the way forward. Returns the log of every state.
 */
export function runScenario(seed: number, opts: { size?: number; ops?: number; wide?: boolean } = {}): string {
  const r = rng(seed);
  const settings: Settings = { bridge: r.chance(0.7), gaps: r.chance(0.5) ? 'space' : 'both', hlUnderlined: r.chance(0.2) };
  applySettings(settings);
  let state: EditorState = createState(randomDoc(r, opts.size ?? 3 + r.int(25), opts.wide));
  let time = 1e9;
  const log: string[] = [JSON.stringify(settings)];
  const note = (what: string) => log.push(what + ' ' + JSON.stringify({ doc: state.doc.toJSON(), sel: state.selection.toJSON(), stored: state.storedMarks?.map((m) => m.toJSON()) ?? null }));
  // every transaction, the plugins' appended ones (auto-bridge) included: its steps and how it maps positions
  const dispatch = (tr: Transaction) => {
    const { state: next, transactions } = state.applyTransaction(tr.setTime((time += 10000)));
    for (const t of transactions) log.push('steps ' + JSON.stringify(t.steps.map((st) => st.toJSON())) + ' maps ' + t.mapping.maps.map(String).join(';'));
    state = next;
  };
  const runCmd = (name: string, cmd: Command) => {
    let ok: boolean | string;
    try { ok = cmd(state, dispatch); } catch (e) { ok = 'threw ' + (e as Error).message; }
    note(`${name}:${ok}`);
    return ok === true;
  };
  const select = () => {
    const kind = r.int(8);
    if (kind === 0) {
      // Select Similar from a caret in some text
      const pts = points(state.doc);
      dispatch(state.tr.setSelection(TextSelection.create(state.doc, pts[r.int(pts.length)])));
      runCmd('similar', selectSimilar);
    } else if (kind === 1) {
      // Ctrl/Cmd-click one stretch at a time, in any order, sometimes taking one back out (mouse.ts)
      for (const s of randomSpans(r, state.doc, 2 + r.int(8))) {
        const base = state.selection instanceof MultiSelection ? state.selection.spans : state.selection.empty ? [] : [{ from: state.selection.from, to: state.selection.to }];
        const rest = base.length > 1 && r.chance(0.15) ? base.filter((_, i) => i !== r.int(base.length)) : [...base, s];
        dispatch(state.tr.setSelection(MultiSelection.create(state.doc, rest)));
      }
      note('clicks');
    } else if (kind === 2) {
      dispatch(state.tr.setSelection(MultiSelection.create(state.doc, randomSpans(r, state.doc, 2 + r.int(40)))));
      note('multi');
    } else if (kind === 3) {
      // a plain selection, or a caret (formatting keys then take the word)
      const [s] = randomSpans(r, state.doc, 1), caret = r.chance(0.4);
      try { dispatch(state.tr.setSelection(TextSelection.create(state.doc, s.from, caret ? s.from : s.to))); } catch { /* a node position */ }
      note('single');
    } else if (kind === 4) {
      // select similar inside a selection
      const [s] = randomSpans(r, state.doc, 1);
      try { dispatch(state.tr.setSelection(TextSelection.create(state.doc, s.from, Math.min(state.doc.content.size, s.to + 40)))); } catch { /* a node position */ }
      runCmd('similar-in', selectSimilar);
    } else if (kind === 5) {
      dispatch(state.tr.setSelection(MultiSelection.create(state.doc, randomSpans(r, state.doc, 1 + r.int(3)))));
      note('few');
    } else {
      // more stretches than an ordinary selection has: past where the lookups go by halves
      dispatch(state.tr.setSelection(MultiSelection.create(state.doc, randomSpans(r, state.doc, 65 + r.int(250)))));
      note('many');
    }
  };
  const fakeView = { get state() { return state; }, dispatch };
  const key = (k: string) => multiSelectionPlugin.props.handleKeyDown!.call(multiSelectionPlugin, fakeView as never, { key: k } as KeyboardEvent);
  select();
  let done = 0;
  for (let ops = opts.ops ?? 2 + r.int(5); ops > 0; ops--) {
    const roll = r.next();
    if (roll < 0.62) { const k = r.pick(KEYS); if (runCmd(k, falconKeys[k])) done++; }
    else if (roll < 0.66) { if (runCmd('fixGaps', fixFormattingGaps)) done++; }
    else if (roll < 0.71) { dispatch(state.tr.insertText(r.pick(['x', 'new words', ' ']))); note('type'); done++; }
    else if (roll < 0.75) {
      const slice = r.chance(0.5) ? new Slice(Fragment.from(schema.text('pasted', [M.underline.create()])), 0, 0)
        : new Slice(Fragment.from([N.paragraph.create(null, schema.text('one')), N.paragraph.create(null, schema.text('two'))]), 1, 1);
      try { dispatch(state.tr.replaceSelection(slice)); done++; } catch (e) { log.push('paste threw ' + (e as Error).message); }
      note('paste');
    } else if (roll < 0.79) { const k = r.pick(['Backspace', 'Delete']); if (key(k)) done++; else { dispatch(state.tr.deleteSelection()); done++; } note(k); }
    else if (roll < 0.83) { key(r.pick(['Escape', 'ArrowLeft', 'End'])); note('leave'); }
    else if (roll < 0.9) {
      // an edit somewhere else maps the selection through it
      const pts = points(state.doc), p = pts[r.int(pts.length)];
      try { dispatch(r.chance(0.5) ? state.tr.insertText('ab', p) : state.tr.delete(p, Math.min(state.doc.content.size, p + 1 + r.int(5)))); done++; } catch (e) { log.push('edit threw ' + (e as Error).message); }
      note('elsewhere');
    } else select();
  }
  for (let i = 0; i <= done; i++) runCmd('undo', undo);
  for (let i = 0; i <= done; i++) runCmd('redo', redo);
  return log.join('\n');
}
