// quickTableEditing against the plugin it stands in for: whatever prosemirror-tables' own tableEditing does to a doc,
// a selection and the undo history, it must do too, in Falcon's real plugin list.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Fragment, Node as PMNode } from 'prosemirror-model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import { CellSelection, TableMap, fixTablesKey, tableEditing, tableEditingKey } from 'prosemirror-tables';
import type { EditorView } from 'prosemirror-view';
import { createState, createView } from '../src/editor/editor';
import { schema } from '../src/editor/schema';

const N = schema.nodes;
const P = (text = '', style = 'normal') => N.paragraph.create({ style }, text ? schema.text(text) : null);
const cell = (text = 'c', attrs: Record<string, unknown> | null = null) => N.table_cell.create(attrs, P(text));
const table = (...rows: PMNode[][]) => N.table.create(null, rows.map((r) => N.table_row.create(null, r)));
const good = () => table([cell('a'), cell('b')], [cell('c'), cell('d')]);
const ragged = () => table([cell('a'), cell('b'), cell('c')], [cell('d')]);
const paras = (n: number, name = 'p') => Array.from({ length: n }, (_, i) => P(`${name}${i}`));
const docOf = (...kids: PMNode[]) => N.doc.create(null, kids);

const falcon = createState().plugins;
const isTables = (p: { spec: { key?: unknown } }) => p.spec.key === tableEditingKey;
const library = falcon.map((p) => (isTables(p) ? tableEditing() : p));
/** The same doc under each plugin, not squared up first (as a live peer that leaves the fixing to another has it). */
const both = (doc: PMNode) => [library, falcon].map((plugins) => EditorState.create({ doc, plugins }));

type Step = (state: EditorState) => Transaction | null;
let clock = 1;
/** `step` on both states. The transactions that come of it, the docs and the selections must all be the same. */
function same(states: EditorState[], step: Step): EditorState[] {
  const time = (clock += 1000); // an undo step each, the same on both sides
  const [a, b] = states.map((state) => {
    try {
      const tr = step(state);
      if (!tr) return { state, log: 'nothing' };
      const { state: next, transactions } = state.applyTransaction(tr.setTime(time));
      return { state: next, log: transactions.map((t) => ({ steps: t.steps.map((s) => s.toJSON()), fix: !!t.getMeta(fixTablesKey) })) };
    } catch (e) { return { state, log: String(e) }; }
  });
  expect(b.log).toEqual(a.log);
  expect(b.state.doc.eq(a.state.doc)).toBe(true);
  expect(b.state.selection.toJSON()).toEqual(a.state.selection.toJSON());
  return [a.state, b.state];
}
const command = (cmd: typeof undo): Step => (state) => { let out: Transaction | null = null; cmd(state, (tr) => { out = tr; }); return out; };
const bad = (doc: PMNode) => { let n = 0; doc.forEach((t) => { if (t.type === N.table && TableMap.get(t).problems) n++; }); return n; };
const at = (doc: PMNode, i: number) => { let pos = 0; for (let k = 0; k < i; k++) pos += doc.child(k).nodeSize; return pos; };
const cut = (from: number, to: number): Step => ({ doc, tr }) => tr.delete(at(doc, from), at(doc, to));

describe('the table plugin matches prosemirror-tables', () => {
  it('stands in Falcon\'s plugin list once, and tables hold only paragraphs of text (it looks no deeper than the top level)', () => {
    expect(falcon.filter(isTables)).toHaveLength(1);
    for (const type of Object.values(N)) {
      if (type === N.doc) continue;
      expect(type.contentMatch.matchType(N.table), type.name).toBeNull();
      for (let i = 0; i < type.contentMatch.edgeCount; i++) {
        expect(type.contentMatch.edge(i).type, type.name).not.toBe(N.table);
        expect(type.contentMatch.edge(i).next.matchType(N.table), type.name).toBeNull();
      }
    }
  });

  it('on random edits, with and without tables', { timeout: 60_000 }, () => {
    let fixed = 0, edits = 0;
    for (let run = 1; run <= 120; run++) {
      let seed = run * 7919;
      const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
      const withTables = run % 4 > 0;
      const anyTable = () => {
        const w = 1 + rnd(3);
        return table(...Array.from({ length: 1 + rnd(3) }, () => Array.from({ length: rnd(3) ? w : 1 + rnd(4) }, () => cell('t', {
          colspan: rnd(6) ? 1 : 2, rowspan: rnd(6) ? 1 : 2, colwidth: null,
        }))));
      };
      const block = () => (withTables && !rnd(4) ? anyTable() : P(`w${rnd(99)}`));
      let states = both(docOf(...Array.from({ length: 12 + rnd(25) }, block), P('end')));
      for (let i = 0; i < 25; i++) {
        const { doc } = states[0];
        const kids = doc.childCount, size = doc.content.size;
        const cells: number[] = [], nodes: number[] = [];
        doc.descendants((n, pos) => {
          if (n.type.spec.tableRole) nodes.push(pos);
          if (n.type.spec.tableRole === 'cell') cells.push(pos);
          return n.type !== N.paragraph;
        });
        const kind = rnd(11), x = rnd(kids), y = Math.min(kids, x + 1 + rnd(9)), p = rnd(size + 1), q = rnd(size + 1);
        const c = cells[rnd(cells.length)], d = cells[rnd(cells.length)], node = nodes[rnd(nodes.length)];
        const some = Fragment.from(Array.from({ length: 1 + rnd(5) }, block));
        const span = 1 + rnd(3), tall = 1 + rnd(3), wide = rnd(2) ? null : Array.from({ length: span }, () => 40 + rnd(3) * 40);
        const step: Step = (state) => {
          const { doc, tr } = state;
          switch (kind) {
            case 0: case 1: return tr.delete(at(doc, x), at(doc, y));
            case 2: return tr.deleteRange(Math.min(p, q, p + 60), Math.min(size, Math.max(Math.min(p, q), Math.min(p, q) + 60)));
            case 3: return tr.insert(at(doc, x), some);
            case 4: return tr.replaceWith(at(doc, x), at(doc, y), some);
            case 5: return c === undefined ? null : tr.setNodeMarkup(c, null, { ...doc.nodeAt(c)!.attrs, colspan: span, rowspan: tall, colwidth: wide });
            case 6: return c === undefined ? null : tr.delete(c, c + doc.nodeAt(c)!.nodeSize);
            case 7: return node === undefined ? null : tr.setSelection(NodeSelection.create(doc, node));
            case 8: return tr.setSelection(TextSelection.between(doc.resolve(p), doc.resolve(q)));
            case 9: return command(undo)(state);
            default: return command(redo)(state);
          }
        };
        const before = states[0].doc;
        states = same(states, step);
        if (states[0].doc !== before) edits++;
        if (bad(before) && !bad(states[0].doc)) fixed++;
        // a cell or cells selected in the same change as an edit further up
        const pick = rnd(8);
        if (pick < 2 && c !== undefined) states = same(states, ({ doc, tr }) => {
          if (doc.nodeAt(c)?.type !== N.table_cell || doc.nodeAt(d)?.type !== N.table_cell) return null;
          const top = P('top'), by = top.nodeSize;
          tr.insert(0, top);
          return tr.setSelection(pick || doc.resolve(c).before(1) !== doc.resolve(d).before(1)
            ? NodeSelection.create(tr.doc, c + by) : CellSelection.create(tr.doc, c + by, d + by));
        });
      }
    }
    expect(edits).toBeGreaterThan(1000); // the edits land, and enough of them leave a table to square up
    expect(fixed).toBeGreaterThan(50);
  });

  it('a short row and a cell too wide, put in by an edit, are squared up', () => {
    for (const t of [ragged(), table([cell('a', { colspan: 3 }), cell('b')], [cell('c')]), table([cell('a', { rowspan: 4 }), cell('b')], [cell('c')])]) {
      const [, state] = same(both(docOf(...paras(8))), (s) => s.tr.insert(at(s.doc, 4), t));
      expect(bad(docOf(t))).toBe(1);
      expect(bad(state.doc)).toBe(0);
    }
  });

  it('deleting from the text above into a table, and from a table into the text below', () => {
    const doc = docOf(...paras(8), good(), ...paras(8, 'q'));
    const inTable = at(doc, 8) + 12; // past the first cell
    for (const [from, to] of [[at(doc, 2) + 1, inTable], [inTable, at(doc, 14) + 1], [at(doc, 1), at(doc, 9)], [at(doc, 2) + 1, at(doc, 13) + 1]]) {
      for (const how of ['delete', 'deleteRange'] as const) {
        let states = same(both(doc), (s) => s.tr[how](from, to));
        expect(states[1].doc.eq(doc)).toBe(false);
        expect(bad(states[1].doc)).toBe(0);
        states = same(states, command(undo));
        expect(states[1].doc.eq(doc)).toBe(true);
        same(states, command(redo));
      }
    }
  });

  it('a change to nothing but a cell\'s span or widths', () => {
    const wide = () => cell('x', { colwidth: [100] });
    const doc = docOf(...paras(6), table([wide(), wide()], [wide(), wide()], [wide(), wide()]), ...paras(6, 'q'));
    const first = at(doc, 6) + 2;
    for (const attrs of [{ colspan: 2, colwidth: [100, 100] }, { rowspan: 3 }, { rowspan: 9 }, { colwidth: [240] }, { colwidth: null }]) {
      const set: Step = (s) => s.tr.setNodeMarkup(first, null, { ...s.doc.nodeAt(first)!.attrs, ...attrs });
      const [, state] = same(both(doc), set);
      // widths taken off one cell come back from the rest of its column
      expect(state.doc.eq(doc), JSON.stringify(attrs)).toBe(attrs.colwidth === null);
      const attr: Step = (s) => { const { tr } = s; for (const [k, v] of Object.entries(attrs)) tr.setNodeAttribute(first, k, v); return tr; };
      same(both(doc), attr);
    }
  });

  it('undo and redo that bring a malformed table back', () => {
    const doc = docOf(...paras(8), ragged(), ...paras(8, 'q'));
    let states = both(doc);
    expect(bad(states[1].doc)).toBe(1);
    states = same(states, cut(6, 12)); // the table goes before anything squared it up
    expect(bad(states[1].doc)).toBe(0);
    states = same(states, command(undo));
    expect(states[1].doc.childCount).toBe(doc.childCount);
    expect(bad(states[1].doc)).toBe(0);
    states = same(states, command(undo));
    same(states, command(redo));
  });

  it('a malformed table nobody touched is squared up on the edits that did it before, and left alone on the rest', () => {
    const doc = docOf(...paras(20), ragged(), ...paras(20, 'q'));
    expect(bad(same(both(doc), cut(2, 12))[1].doc)).toBe(0);
    expect(bad(same(both(doc), (s) => s.tr.insertText('x', 1))[1].doc)).toBe(1);
  });

  it('selections of a cell, a row or a table are tidied, alone and with an edit elsewhere', () => {
    const doc = docOf(...paras(8), good(), ...paras(8, 'q'));
    const t = at(doc, 8);
    for (const edit of [false, true]) {
      const select = (make: (d: PMNode, off: number) => NodeSelection | TextSelection): Step => ({ doc: d, tr }) => {
        if (edit) tr.delete(at(d, 0), at(d, 6));
        return tr.setSelection(make(tr.doc, edit ? at(d, 6) : 0));
      };
      for (const node of [t, t + 1, t + 2]) {
        const [, state] = same(both(doc), select((d, off) => NodeSelection.create(d, node - off)));
        expect(state.selection).toBeInstanceOf(CellSelection);
      }
      // text dragged from one cell to the very start of the next stays in the first
      const next = t + 2 + good().child(0).child(0).nodeSize + 2;
      const [, state] = same(both(doc), select((d, off) => TextSelection.create(d, t + 4 - off, next - off)));
      expect(state.selection.$from.sameParent(state.selection.$to)).toBe(true);
    }
  });

  it('a big cut compares none of the paragraphs left with others', () => {
    const cutsAcross = (withTable: boolean) => both(docOf(...paras(1000), ...(withTable ? [good()] : []), ...paras(4000, 'q'))).map((state) => {
      const tr = state.tr.delete(at(state.doc, 100), at(state.doc, 900));
      const compared = vi.spyOn(PMNode.prototype, 'sameMarkup');
      state.apply(tr);
      const calls = compared.mock.calls.length;
      compared.mockRestore();
      return calls;
    });
    for (const withTable of [false, true]) {
      const [before, now] = cutsAcross(withTable);
      expect(before).toBeGreaterThan(4000);
      expect(now).toBeLessThan(50);
    }
  });
});

describe('pasting into the editor', () => {
  let view: EditorView | null = null;
  beforeAll(() => {
    // jsdom has no layout
    const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    Object.assign(document, { elementFromPoint: () => null });
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => zero as DOMRect;
    Element.prototype.scrollIntoView = () => {};
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  });
  afterEach(() => { view?.destroy(); view = null; document.body.innerHTML = ''; });

  it('a table with short rows and overlapping spans comes out square, over a selection of many paragraphs too', () => {
    const html = '<table><tr><td><p>a</p></td><td colspan="3"><p>b</p></td></tr><tr><td rowspan="5"><p>c</p></td></tr><tr><td><p>d</p></td><td><p>e</p></td></tr></table>';
    const results = [library, falcon].map((plugins) => [false, true].map((over) => {
      const mount = document.body.appendChild(document.createElement('div'));
      const doc = docOf(...paras(4), P(), ...paras(12, 'q'));
      view = createView(mount, () => {}, EditorState.create({ doc, plugins }));
      const start = at(doc, 4) + 1;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, start, over ? at(doc, 14) + 2 : start)));
      view.pasteHTML(html, new Event('paste') as ClipboardEvent);
      const out = view.state.doc;
      view.destroy();
      view = null;
      return out;
    }));
    results[1].forEach((doc, i) => {
      expect(doc.eq(results[0][i])).toBe(true);
      expect(doc.children.filter((n) => n.type === N.table)).toHaveLength(1);
      expect(bad(doc)).toBe(0);
      doc.check();
    });
  });
});
