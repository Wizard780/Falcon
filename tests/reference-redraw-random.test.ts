import { beforeEach, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { referenceNodes, validReferences } from '../src/editor/card-tools/reference';
import { resetPrefs } from '../src/editor/prefs';
import { createState, createView, swapState } from '../src/editor/editor';
import { isReading } from '../src/editor/read';
import { insertFootnote } from '../src/editor/footnotes';
import { numberMarks, toggleRole } from '../src/editor/nav/numbering';
import { IS_MAC } from '../src/editor/keybinds';
import { schema } from '../src/editor/schema';

// Seeded random edits on two main editors given the same file: one as shipped, one with ProseMirror's own update methods
// put back, which draws the whole page again whenever the links move (as before). After every step both must hold the
// same doc and selection and draw the same HTML. One thing is normalised: the order of an element's attributes and classes,
// as ProseMirror adds a decoration's classes after the ones already there when it patches an element in place, the way it
// does for every edit in a file without links. Nothing else is reset or ignored.
// Every 25th step switches tabs to another file and back. Once no copy is left, the file is opened again, so a link keeps
// moving; each run must move a live link 60+ times with the page kept, and every kind of step must change something.

beforeEach(() => { localStorage.clear(); resetPrefs(); });

const S = schema, m = schema.marks;
const P = (style: string, content: PMNode[] = []) => S.nodes.paragraph.create({ style }, content);
const t = (s: string, marks = [] as ReturnType<typeof m.underline.create>[]) => S.text(s, marks);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Cards with footnotes, pictures and tables, the last `links` of them followed by a linked copy of part of their body. */
function file(cards: number, links: number) {
  const kids: PMNode[] = [], bodies: number[] = [];
  for (let i = 0; i < cards; i++) {
    kids.push(P('tag', [t(`Tag ${i} on the policy`)]));
    kids.push(P('normal', [t(`Smith ${i}`, [m.cite.create()]), t(' (Professor, Journal, 2024)')]));
    const extra = [...(i % 3 === 0 ? [S.nodes.footnote.create({ content: [{ type: 'text', text: `Note ${i}` }] })] : []),
      ...(i % 4 === 1 ? [S.nodes.image.create({ src: PNG, width: 8, height: 8 })] : [])];
    kids.push(P('normal', [t('the plan would increase investment in renewable energy ', [m.underline.create()]), ...extra,
      t('which reduces emissions and strengthens the grid across regions over decades', [m.underline.create(), m.highlight.create({ color: 'cyan' })])]));
    if (i >= cards - links) { bodies.push(kids.length - 1); kids.push(P('normal', [t('placeholder')])); }
    if (i % 5 === 2) kids.push(S.nodes.table.create(null, [0, 1].map((r) => S.nodes.table_row.create(null, [0, 1].map((c) => S.nodes.table_cell.create(null, P('normal', [t(`r${r}c${c}`)])))))), P('normal'));
  }
  let doc = S.nodes.doc.create(null, kids);
  const at = (d: PMNode) => { const s: number[] = []; d.forEach((_n, p) => s.push(p)); return s; };
  const opts = { by: 3, hl: 'shading', heading: '' };
  const st = at(doc), nk = [...kids];
  for (let i = 0; i < links; i++) nk[bodies[i] + 1] = referenceNodes({ doc, selection: TextSelection.create(doc, st[bodies[i]] + 5, st[bodies[i]] + 40) }, opts, false)![0];
  doc = S.nodes.doc.create(null, nk);
  const s2 = at(doc);
  const refs = bodies.map((b) => ({ from: s2[b] + 5, to: s2[b] + 40, start: s2[b + 1], end: s2[b + 1] + doc.child(b + 1).nodeSize, ...opts }));
  doc = S.nodes.doc.create({ references: refs }, doc.content);
  expect(validReferences(doc, refs)).toHaveLength(links);
  return doc;
}

function rng(seed: number) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
}

/** A text position: in a top-level paragraph, or in a table cell's. */
function textPos(doc: PMNode, r: number, r2: number, below = Infinity) {
  const spots: [number, number][] = [];
  doc.descendants((n, pos) => { if (n.isTextblock && pos + n.nodeSize < below) spots.push([pos + 1, n.content.size]); return !n.isTextblock && pos < below; });
  const [start, size] = spots[Math.floor(r * spots.length)];
  return start + Math.floor(r2 * (size + 1));
}

function key(view: EditorView, k: string, mod = false, shift = false) {
  view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, shiftKey: shift, metaKey: mod && IS_MAC, ctrlKey: mod && !IS_MAC }));
}

const OPS = ['type', 'type', 'enter', 'backspace', 'paste', 'underline', 'style', 'undo', 'undo', 'redo', 'deleteCopy', 'editSource', 'editCopy',
  'read', 'cell', 'footnote', 'picture', 'number', 'remoteLinks'] as const;

/** One random step; `top` keeps it within the doc's first `top` top-level blocks. */
function step(view: EditorView, op: (typeof OPS)[number], r: number[], top = Infinity) {
  const st = view.state, doc = st.doc, links = doc.attrs.references as { from: number; to: number; start: number; end: number }[];
  const caretAt = (pos: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  let below = Infinity;
  if (top < doc.childCount) { below = 0; for (let k = 0; k < top; k++) below += doc.child(k).nodeSize; }
  const pos = textPos(doc, r[0], r[1], below);
  switch (op) {
    case 'type': caretAt(pos); view.dispatch(view.state.tr.insertText('ab')); break;
    case 'enter': caretAt(pos); key(view, 'Enter'); break;
    case 'backspace': { caretAt(pos); const d0 = view.state.doc; key(view, 'Backspace');
      // a key no handler took is the browser's own deletion, which jsdom doesn't do: delete the character the way it would
      const $p = view.state.selection.$from;
      if (view.state.doc === d0 && view.state.selection.empty && $p.parentOffset > 0) view.dispatch(view.state.tr.delete($p.pos - 1, $p.pos));
      break; }
    case 'paste': { caretAt(pos); const html = '<p>pasted <b>bold</b> and <u>under</u></p><p>second line</p>', ev = new Event('paste') as ClipboardEvent;
      Object.defineProperty(ev, 'clipboardData', { value: { getData: (type: string) => (type === 'text/html' ? html : '') } });
      view.pasteHTML(html, ev); break; }
    case 'underline': { const b = Math.min(doc.content.size, below, pos + Math.floor(r[2] * 30)); view.dispatch(st.tr.addMark(pos, b, m.underline.create())); break; }
    case 'style': { const i = Math.floor(r[2] * Math.min(top, doc.childCount)), n = doc.child(i); let p = 0; for (let k = 0; k < i; k++) p += doc.child(k).nodeSize;
      if (n.type === S.nodes.paragraph) view.dispatch(st.tr.setNodeMarkup(p, undefined, { ...n.attrs, style: n.attrs.style === 'tag' ? 'normal' : 'tag' })); break; }
    case 'undo': key(view, 'z', true); break;
    case 'redo': key(view, 'z', true, true); break;
    case 'deleteCopy': if (links.length) { const l = links[Math.floor(r[2] * links.length)]; view.dispatch(st.tr.delete(l.start, l.end)); } break;
    case 'editSource': if (links.length) { const l = links[Math.floor(r[2] * links.length)]; view.dispatch(st.tr.insertText('S', l.from + Math.floor(r[3] * (l.to - l.from)))); } break;
    case 'editCopy': if (links.length) { const l = links[Math.floor(r[2] * links.length)]; view.dispatch(st.tr.insertText('C', l.start + 1 + Math.floor(r[3] * (l.end - l.start - 2)))); } break;
    case 'read': key(view, 'r', true, true); break;
    case 'cell': { let cell = -1; doc.descendants((n, p) => { if (cell < 0 && n.type === S.nodes.table_cell) cell = p + 2; return cell < 0; });
      if (cell > 0) view.dispatch(st.tr.insertText('t', cell)); break; }
    case 'footnote': caretAt(pos); insertFootnote(view.state, view.dispatch); break;
    case 'picture': caretAt(pos); view.dispatch(view.state.tr.replaceSelectionWith(S.nodes.image.create({ src: PNG, width: 8, height: 8 }))); break;
    case 'number': { let tag = -1; doc.forEach((n, p) => { if (tag < 0 && n.attrs.style === 'tag' && r[2] < 0.5) tag = p + 1; });
      if (tag > 0) { caretAt(tag); toggleRole('number')(view.state, view.dispatch); } break; }
    case 'remoteLinks': { // a peer's links, with no text change: the same ones again, or one fewer
      const next = validReferences(doc, r[2] < 0.5 && links.length > 1 ? links.slice(1) : links);
      view.dispatch(st.tr.setDocAttribute('references', next).setMeta('remoteReferences', next).setMeta('addToHistory', false)); break; }
  }
  // a footnote just inserted is selected as a node: move off it so the note editor closes the same way in both
  if (view.state.selection instanceof NodeSelection) caretAt(Math.min(view.state.selection.to, view.state.doc.content.size - 1));
}

/** The page's HTML with each element's attributes, and its classes, in one order. */
function html(view: EditorView) {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) { out.push(JSON.stringify(n.nodeValue)); return; }
    if (!(n instanceof Element)) return;
    const attrs = [...n.attributes].map((a) => a.name === 'class' ? `class=${[...n.classList].sort().join(' ')}` : `${a.name}=${a.value}`).sort();
    out.push(`<${n.tagName} ${attrs.join(' ')}>`);
    n.childNodes.forEach(walk);
    out.push(`</${n.tagName}>`);
  };
  view.dom.childNodes.forEach(walk);
  return out.join('\n');
}

function mount(doc: PMNode | EditorState, rebuilds: boolean) {
  const el = document.createElement('div');
  document.body.append(el);
  const view = createView(el, () => {}, doc instanceof EditorState ? doc : createState(doc));
  if (rebuilds) { delete (view as Partial<EditorView>).updateState; delete (view as Partial<EditorView>).update; } // ProseMirror's own
  return view;
}

const LINK_OPS = new Set(['deleteCopy', 'editSource', 'editCopy', 'remoteLinks']);
const positions = (d: PMNode) => JSON.stringify(d.attrs.references);

for (const links of [0, 1, 100]) {
  it(`random edits draw the same page as a full redraw, ${links} links`, () => {
    const worked = new Map<string, number>();
    const doc = file(links === 100 ? 100 : 30, links), other = createState(file(10, links ? 1 : 0)), start = createState(doc);
    for (const seed of [7, 31]) {
      const fast = mount(start, false), ref = mount(start, true), next = rng(seed * 101 + links);
      let moved = 0, kept = 0;
      const same = (where: string) => {
        expect(fast.state.doc.eq(ref.state.doc), where).toBe(true);
        expect(fast.state.selection.eq(ref.state.selection), where).toBe(true);
        // Only sort attributes and classes when the DOM trees aren't already identical.
        if (!fast.dom.isEqualNode(ref.dom)) expect(html(fast), where).toBe(html(ref));
      };
      for (let i = 0; i < 150; i++) {
        const op = i % 25 === 24 ? 'swap' : OPS[Math.floor(next() * OPS.length)], r = [next(), next(), next(), next()];
        const where = `seed ${seed} step ${i} ${op}`;
        const was = fast.state, firstEl = fast.dom.firstChild;
        if (op === 'swap') {
          // a tab switch to another file with other links, and back (swapState: ProseMirror's update)
          const back = [fast.state, ref.state];
          swapState(fast, other); swapState(ref, other); same(where + ' away');
          swapState(fast, back[0]); swapState(ref, back[1]);
          worked.set(op, (worked.get(op) ?? 0) + 1);
        } else if (op === 'read') {
          // Read mode refuses edits: compare the page in it, then leave it
          step(fast, op, r); step(ref, op, r); same(where + ' reading');
          if (isReading(fast.state) !== isReading(was)) worked.set(op, (worked.get(op) ?? 0) + 1);
          step(fast, op, r); step(ref, op, r);
        } else { step(fast, op, r); step(ref, op, r); }
        same(where);
        if (op !== 'swap' && op !== 'read' && (fast.state.doc !== was.doc || numberMarks(fast.state) !== numberMarks(was))) worked.set(op, (worked.get(op) ?? 0) + 1);
        const live = was.doc.attrs.references.length && fast.state.doc.attrs.references.length;
        if (live && positions(fast.state.doc) !== positions(was.doc)) {
          moved++;
          // the first paragraph's element stays when the edit was below it
          if (fast.state.doc.child(0) === was.doc.child(0) && fast.dom.firstChild === firstEl) kept++;
        }
        // keep a link to move: once every copy is gone, open the file again (a tab switch)
        if (links && !fast.state.doc.attrs.references.length) { swapState(fast, start); swapState(ref, start); same(where + ' reopened'); }
      }
      // and a view built fresh from the final state draws the same page too
      const fresh = mount(fast.state, false);
      expect(html(fresh)).toBe(html(fast));
      if (links) {
        expect(moved, `seed ${seed}: live links moved`).toBeGreaterThanOrEqual(60);
        expect(kept, `seed ${seed}: kept the page while links moved`).toBeGreaterThanOrEqual(50);
      }
      for (const v of [fast, ref, fresh]) { v.destroy(); v.dom.parentElement?.remove(); }
    }
    // every kind of step did something at least once (a key that went nowhere would prove nothing)
    for (const op of [...OPS, 'swap']) if (links || !LINK_OPS.has(op)) expect(worked.get(op), op).toBeGreaterThan(0);
  }, 120_000);
}

it('above the drawing window\'s grouping threshold, a file with a link draws exactly what the same file without it draws', () => {
  // window.ts groups off-screen placeholders in files of 1,000+ paragraphs and keeps the groups in place across edits.
  // The view used to rebuild them all whenever a link moved; now a link's file must keep them exactly as a file without
  // links does. jsdom has no layout, so heights are estimates and the HTML is compared as it is, nothing normalised.
  const doc = file(360, 1);
  expect(doc.childCount).toBeGreaterThan(1000);
  const linked = mount(doc, false), plain = mount(doc.type.create({ references: [] }, doc.content), false), next = rng(2024);
  const ops = OPS.filter((o) => !LINK_OPS.has(o) && o !== 'read'); // Read mode refuses edits: the other test covers it
  let moved = 0;
  for (let i = 0; i < 160; i++) {
    const op = ops[Math.floor(next() * ops.length)], r = [next(), next(), next(), next()], was = linked.state.doc.attrs.references;
    const top = linked.state.doc.childCount - 40; // well above the source and its copy, at the end
    step(linked, op, r, top); step(plain, op, r, top);
    const where = `step ${i} ${op}`;
    expect(linked.state.doc.content.eq(plain.state.doc.content), where).toBe(true);
    expect(linked.state.selection.eq(plain.state.selection), where).toBe(true);
    expect(linked.dom.innerHTML, where).toBe(plain.dom.innerHTML);
    if (linked.state.doc.attrs.references !== was) moved++;
  }
  expect(linked.state.doc.attrs.references).toHaveLength(1);
  expect(moved).toBeGreaterThan(40);
  for (const v of [linked, plain]) { v.destroy(); v.dom.parentElement?.remove(); }
}, 120_000);
