import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'preact/test-utils';
import { TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { redo, undo } from 'prosemirror-history';
import { schema, type ParaStyle } from '../src/editor/schema';
import { createState } from '../src/editor/editor';
import { findInfo, findKey, replaceAll, replaceOne, setGrouped, setQuery, step } from '../src/editor/find';
import { toggleRead } from '../src/editor/read';
import { hasNoFootnotes } from '../src/editor/footnotes';
import { falconKeys as K } from '../src/editor/keymap';
import { FindBar } from '../src/ui/FindBar';

function viewOf(paras: [ParaStyle, string, boolean?][]) {
  const doc = schema.node('doc', null, paras.map(([style, text, cite]) => schema.node('paragraph', { style }, [schema.text(text, cite ? [schema.marks.cite.create()] : [])])));
  const view = new EditorView(document.createElement('div'), { state: createState(doc) });
  return view;
}
/** The paragraph text holding each match, in the order Enter visits them. */
const visits = (v: EditorView) => {
  const f = findInfo(v.state)!;
  return f.order.map((k) => v.state.doc.resolve(f.matches[k].from).parent.textContent);
};

const PARAS: [ParaStyle, string, boolean?][] = [
  ['normal', 'body nuclear war'], ['tag', 'Nuclear war tag'], ['normal', 'Smith 24 nuclear', true], ['block', 'Nuclear block'], ['undertag', 'under “nuclear”'], ['analytic', 'nuclear analytic'],
];

describe('find', () => {
  it('groups matches by type by default, or orders them by position', () => {
    const v = viewOf(PARAS);
    setQuery(v, 'NUCLEAR', true);
    expect(visits(v)).toEqual(['Nuclear block', 'Nuclear war tag', 'nuclear analytic', 'under “nuclear”', 'Smith 24 nuclear', 'body nuclear war']);
    setGrouped(v, false);
    expect(visits(v)).toEqual(PARAS.map((p) => p[1]));
  });

  it('finds the same letter by letter, back again, and in table cells as a first search of the whole word', () => {
    const P = (t: string) => schema.node('paragraph', null, [schema.text(t)]), cell = (t: string) => schema.nodes.table_cell.create(null, [P(t), P('statistic')]);
    const doc = () => schema.node('doc', null, [P('state of the state'), P('a stat, aaaa'), schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell('state'), cell('none')])]), P('st st'), P('nothing')]);
    const view = () => new EditorView(document.createElement('div'), { state: createState(doc()) });
    const typed = view();
    for (const q of ['s', 'st', 'sta', 'stat', 'state', 'stat', 'st', 'a', 'aa', 'aaa', 'zz', 'zzz', 'z', 'no', '']) {
      const fresh = view(), at = (v: EditorView) => findInfo(v.state)!.matches.map((m) => [m.from, m.to]);
      setQuery(typed, q);
      setQuery(fresh, q);
      expect(at(typed)).toEqual(at(fresh));
      for (const [a, b] of at(typed)) expect(typed.state.doc.textBetween(a, b)).toBe(q);
      const f = findInfo(typed.state)!, m = f.matches[f.order[f.index]];
      if (m) expect([typed.state.selection.from, typed.state.selection.to]).toEqual([m.from, m.to]);
    }
  });

  it('ignores case and curly quotes', () => {
    const v = viewOf(PARAS);
    setQuery(v, '"nuclear"');
    expect(findInfo(v.state)!.matches).toHaveLength(1);
  });

  it('replaces one match and moves to the next, keeping its formatting', () => {
    const v = viewOf(PARAS);
    setQuery(v, 'nuclear', false);
    step(v, 1); step(v, 1); // the cite line
    replaceOne(v, 'atomic');
    expect(v.state.doc.child(2).textContent).toBe('Smith 24 atomic');
    expect(v.state.doc.child(2).lastChild!.marks.map((m) => m.type.name)).toEqual(['cite']);
    const f = findInfo(v.state)!;
    expect(v.state.doc.resolve(f.matches[f.order[f.index]].from).parent.textContent).toBe('Nuclear block');
  });

  it('replacing with text that still matches moves on instead of looping', () => {
    const v = viewOf([['normal', 'a a']]);
    setQuery(v, 'a', false);
    replaceOne(v, 'aa');
    expect(v.state.doc.textContent).toBe('aa a');
    const f = findInfo(v.state)!;
    expect(f.matches[f.order[f.index]].from).toBe(4);
  });

  it('replacing with nothing goes on to the next match of the same kind', () => {
    const v = viewOf([['tag', 'foo one'], ['tag', 'foo two'], ['tag', 'foo three'], ['normal', 'Smith foo', true]]);
    setQuery(v, 'foo', true);
    replaceOne(v, '');
    const f = findInfo(v.state)!;
    expect(v.state.doc.resolve(f.matches[f.order[f.index]].from).parent.textContent).toBe('foo two');
  });

  it('replace all is one undo step', () => {
    const v = viewOf(PARAS);
    setQuery(v, 'nuclear');
    expect(replaceAll(v, 'atomic')).toBe(6);
    expect(v.state.doc.textContent).not.toMatch(/nuclear/i);
    undo(v.state, v.dispatch);
    expect(v.state.doc.textContent).toBe(PARAS.map((p) => p[1]).join(''));
  });

  it('undoing twice cannot revive an earlier edit erased outside history', () => {
    const tail = ' xy'.repeat(38);
    const v = viewOf([['normal', 'a AB!xy b' + tail]]);
    try {
      v.dispatch(v.state.tr.insertText('xy', 3, 5));
      setQuery(v, 'xy');
      expect(replaceAll(v, 'Z')).toBe(40);
      v.dispatch(v.state.tr.delete(2, 5).setMeta('addToHistory', false));
      expect(undo(v.state, v.dispatch)).toBe(true);
      expect(undo(v.state, v.dispatch)).toBe(true);
      expect(v.state.doc.textContent).toBe('axy b' + tail);
    } finally { v.destroy(); }
  });

  it('keeps the caret on redo when outside edits join two earlier hits', () => {
    const v = viewOf([['normal', 'xy!xy.....xy' + ' xy'.repeat(37)]]);
    try {
      setQuery(v, 'xy');
      expect(replaceAll(v, 'Z')).toBe(40);
      const tr = v.state.tr.delete(2, 4);
      v.dispatch(tr.setSelection(TextSelection.create(tr.doc, 7)).setMeta('addToHistory', false));
      expect(undo(v.state, v.dispatch)).toBe(true);
      v.dispatch(v.state.tr.insertText('?', 1).setMeta('addToHistory', false));
      expect(redo(v.state, v.dispatch)).toBe(true);
      expect(v.state.selection.from).toBe(8);
    } finally { v.destroy(); }
  });

  it('recognizes a footnote restored on redo after an outside edit', () => {
    const v = viewOf([['normal', 'xy '.repeat(40)]]);
    try {
      setQuery(v, 'xy');
      expect(replaceAll(v, 'longer')).toBe(40);
      v.dispatch(v.state.tr.insert(4, schema.nodes.footnote.create()).setMeta('addToHistory', false));
      expect(undo(v.state, v.dispatch)).toBe(true);
      expect(redo(v.state, v.dispatch)).toBe(true);
      expect(v.state.doc.nodeAt(4)?.type).toBe(schema.nodes.footnote);
      expect(hasNoFootnotes(v.state.doc)).toBe(false);
    } finally { v.destroy(); }
  });

  it('undo maps a lock after adjacent deletions past the entire restored text', () => {
    const v = viewOf([['normal', 'ababSmith 24 ' + 'ab '.repeat(38)]]);
    try {
      setQuery(v, 'ab');
      expect(replaceAll(v, '')).toBe(40);
      expect(undo(v.state, tr => {
        const from = tr.mapping.map(1, 1), to = tr.mapping.map(9, -1);
        expect([from, to]).toEqual([5, 13]);
        expect(tr.doc.textBetween(from, to)).toBe('Smith 24');
        v.dispatch(tr);
      })).toBe(true);
    } finally { v.destroy(); }
  });

  it('a match covers its own text after letters that lowercase to two characters', () => {
    const v = viewOf([['normal', 'İİİ foo bar İ']]);
    setQuery(v, 'foo');
    const m = findInfo(v.state)!.matches[0];
    expect(v.state.doc.textBetween(m.from, m.to)).toBe('foo');
    setQuery(v, 'bar İ');
    const n = findInfo(v.state)!.matches[0];
    expect(v.state.doc.textBetween(n.from, n.to)).toBe('bar İ');
  });

  it('replace and replace all change nothing in read mode', () => {
    const v = viewOf(PARAS);
    toggleRead(v.state, v.dispatch);
    setQuery(v, 'nuclear');
    replaceOne(v, 'atomic');
    expect(replaceAll(v, 'atomic')).toBe(0);
    expect(v.state.doc.textContent).toBe(PARAS.map((p) => p[1]).join(''));
  });

  it('scrolls the page to a far match while the caret stays in the find box', () => {
    // jsdom has no layout: each paragraph is 20px tall, the page shows 800px
    const sc = document.body.appendChild(document.createElement('div'));
    sc.className = 'f-scroll';
    let top = 0;
    Object.defineProperty(sc, 'scrollTop', { get: () => top, set: (y: number) => { top = Math.max(0, y); } });
    sc.getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800 }) as DOMRect;
    const doc = schema.node('doc', null, Array.from({ length: 2000 }, (_, i) => schema.node('paragraph', null, [schema.text(i === 1500 ? 'needle' : `para ${i}`)])));
    const v = new EditorView(sc, { state: createState(doc) });
    v.coordsAtPos = (pos) => { const y = v.state.doc.resolve(pos).index(0) * 20 - top; return { top: y, bottom: y + 20, left: 0, right: 0 }; };
    const input = document.body.appendChild(document.createElement('input'));
    input.focus();
    setQuery(v, 'needle');
    const r = v.coordsAtPos(v.state.selection.from);
    expect(r.top).toBeGreaterThanOrEqual(0);
    expect(r.bottom).toBeLessThanOrEqual(800);
    v.destroy(); sc.remove(); input.remove();
  });
});

describe('find while editing', () => {
  /** What the page shows: the line of every highlight, which highlight is the current one, the count, and the order Enter visits. */
  const shown = (v: EditorView) => {
    const f = findInfo(v.state)!;
    const runs = [...v.dom.querySelectorAll('.f-find')];
    return {
      lines: runs.map((e) => e.closest('p, h1, h2, h3, h4')?.textContent),
      cur: runs.flatMap((e, i) => (e.classList.contains('f-find-cur') ? [i] : [])),
      count: `${f.index + 1}/${f.matches.length}`,
      visits: visits(v),
    };
  };
  /** The same document searched afresh from the same starting point. */
  const fresh = (v: EditorView) => {
    const f = findInfo(v.state)!;
    const w = new EditorView(document.createElement('div'), { state: createState(v.state.doc) });
    w.dispatch(w.state.tr.setMeta(findKey, { query: f.query, index: f.index, anchor: f.anchor, grouped: f.grouped }));
    return shown(w);
  };
  const textAt = (v: EditorView, text: string) => {
    let pos = -1;
    v.state.doc.descendants((n, p) => { if (pos < 0 && n.isText && n.text!.includes(text)) pos = p + n.text!.indexOf(text); return pos < 0; });
    return pos;
  };

  it('keeps the highlights, count and order right through typing, deleting, splitting, joining, restyling, moving and undo', () => {
    const v = viewOf([['tag', 'the tag'], ['normal', 'the cat'], ['normal', 'the dog and the'], ['tag', 'next the'], ['normal', 'other words']]);
    setQuery(v, 'the');
    step(v, 1);
    expect(shown(v)).toEqual(fresh(v));
    const edits: [string, () => void][] = [
      ['type a match', () => v.dispatch(v.state.tr.insertText('the ', textAt(v, 'words')))],
      ['delete a match', () => v.dispatch(v.state.tr.delete(textAt(v, 'the cat'), textAt(v, 'the cat') + 4))],
      ['split a line', () => v.dispatch(v.state.tr.split(textAt(v, 'and')))],
      ['join two lines', () => { const p = textAt(v, 'and'); v.dispatch(v.state.tr.join(p - 1)); }],
      ['make a cite line', () => { const p = textAt(v, 'cat'); v.dispatch(v.state.tr.addMark(p, p + 3, schema.marks.cite.create())); }],
      ['step on', () => step(v, 1)],
      ['move a card down', () => { v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, textAt(v, 'cat')))); K['Mod-Alt-ArrowDown'](v.state, v.dispatch); expect(v.state.doc.firstChild!.textContent).toBe('next the'); }],
      ['undo the move', () => undo(v.state, v.dispatch)],
    ];
    for (const [what, edit] of edits) {
      edit();
      expect({ what, ...shown(v) }).toEqual({ what, ...fresh(v) });
    }
  });

  it('reuses untouched lines when typing and keeps the match list and order when stepping', () => {
    const BODY = 'The rapid expansion of the grid has pushed the utilities to their limits and the rest of the text here. ';
    const paras: [ParaStyle, string][] = Array.from({ length: 2000 }, (_, i) => (i % 10 ? ['normal', BODY.repeat(3)] : ['tag', `Tag ${i}`]));
    const v = viewOf(paras);
    setQuery(v, 'the');
    const start = findInfo(v.state)!.matches[0].from;
    const read = vi.spyOn(v.state.doc.lastChild!, 'textBetween');
    v.dispatch(v.state.tr.insertText('x', 3));
    const edited = findInfo(v.state)!;
    expect(edited.matches).toHaveLength(1800 * 18);
    expect(edited.matches[0].from).toBe(start + 1);
    expect(read).not.toHaveBeenCalled();

    step(v, 1);
    const next = findInfo(v.state)!;
    expect(next.index).toBe(edited.index + 1);
    expect(next.matches).toBe(edited.matches);
    expect(next.order).toBe(edited.order);
    v.destroy();
  });
});

describe('find bar: a letter shows before its search runs', () => {
  const open = async () => {
    const view = viewOf([['normal', 'plain'], ['normal', 's one'], ['normal', 'st two'], ['normal', 'st three']]);
    const el = document.body.appendChild(document.createElement('div')), root = createRoot(el);
    const show = (v: EditorView) => act(() => root.render(createElement(FindBar, { view: v, inputRef: { current: null }, onClose: () => {}, flash: () => {} })));
    await show(view);
    const input = el.querySelector('input')!;
    const type = (q: string) => { input.value = q; input.dispatchEvent(new Event('input', { bubbles: true })); };
    const key = (k: string) => input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    const order = () => act(() => { el.querySelector('.fb-txt')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); });
    return { view, input, show, type, key, order, at: (v = view) => v.state.selection.$from.parent.textContent, close: () => { root.unmount(); el.remove(); view.destroy(); } };
  };
  const later = () => new Promise((r) => setTimeout(r, 80));

  it('searches on its own a moment later', async () => {
    const f = await open();
    f.type('st');
    expect(findInfo(f.view.state)?.query ?? '').toBe('');
    await later();
    expect([findInfo(f.view.state)!.query, findInfo(f.view.state)!.matches.length, f.at()]).toEqual(['st', 2, 'st two']);
    f.close();
  });
  it('typed in one pane, then in another: each search goes to its own', async () => {
    const f = await open(), other = viewOf([['normal', 'beta target']]);
    f.type('st');
    await f.show(other);
    f.type('beta');
    await later();
    expect([findInfo(f.view.state)?.query ?? '', findInfo(other.state)!.query]).toEqual(['', 'beta']);
    f.close(); other.destroy();
  });
  it('Enter, Escape and leaving the box act on what was typed, not the search before it', async () => {
    let f = await open();
    f.type('s'); f.type('st'); f.key('Enter');
    expect([findInfo(f.view.state)!.query, f.at()]).toEqual(['st', 'st three']);
    f.close();
    f = await open();
    f.type('st'); f.key('Escape');
    expect([findInfo(f.view.state)?.query ?? '', f.at()]).toEqual(['', 'st two']);
    await later();
    expect(findInfo(f.view.state)?.query ?? '').toBe('');
    f.close();
    f = await open();
    f.input.focus(); f.type('st'); f.input.blur();
    expect(f.at()).toBe('st two');
    f.view.dispatch(f.view.state.tr.setSelection(TextSelection.atStart(f.view.state.doc)));
    await later();
    expect(f.at()).toBe('plain'); // the click's caret stays
    f.close();
  });
  it('changing the order between two letters keeps the new order', async () => {
    const f = await open();
    f.type('s');
    f.order();
    const now = findInfo(f.view.state)!.grouped;
    f.type('st');
    await later();
    expect([findInfo(f.view.state)!.query, findInfo(f.view.state)!.grouped]).toEqual(['st', now]);
    f.close();
  });
  it('never searches a file switched to meanwhile', async () => {
    const f = await open(), other = viewOf([['normal', 'plain'], ['normal', 'st other']]);
    f.type('st');
    await f.show(other);
    await later();
    expect([findInfo(other.state)?.query ?? '', f.at(other)]).toEqual(['', 'plain']);
    f.close();
    other.destroy();
  });
});
