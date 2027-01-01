import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import * as pmView from 'prosemirror-view';
import type { Mark, Node as PMNode, ResolvedPos, Slice } from 'prosemirror-model';
import { AllSelection, NodeSelection, TextSelection, type Selection } from 'prosemirror-state';
import { CellSelection } from 'prosemirror-tables';
import { createState, createView, markMap } from '../src/editor/editor';
import { IS_MAC, resetKey, setKey } from '../src/editor/keybinds';
import { commandOf } from '../src/editor/keymap';
import { MultiSelection } from '../src/editor/multi';
import { outlineOf } from '../src/editor/outline';
import { P, setPref } from '../src/editor/prefs';
import { isReading, toggleRead } from '../src/editor/read';
import { readDoc } from '../src/editor/save-modes';
import { schema, type ParaStyle } from '../src/editor/schema';
import { OutlinePane } from '../src/ui/Outline';

type View = pmView.EditorView;
// ProseMirror's own paste parser (exported for tests, not typed), so a paste here goes the way a real one does
const parseFromClipboard = (pmView as unknown as { __parseFromClipboard: (v: View, text: string, html: string, plain: boolean, $ctx: ResolvedPos) => Slice }).__parseFromClipboard;

const M = schema.marks;
const hl = (color = 'yellow') => M.highlight.create({ color });
const small = M.size.create({ pt: 8 });
type Run = string | [string, ...Mark[]];
const runs = (list: Run[]) => list.map((r) => (typeof r === 'string' ? schema.text(r) : schema.text(r[0], r.slice(1) as Mark[])));
const p = (style: ParaStyle, ...list: Run[]) => schema.node('paragraph', { style }, runs(list));
const table = (...rows: PMNode[][]) => schema.node('table', null, rows.map((cells) => schema.node('table_row', null, cells.map((c) => schema.node('table_cell', null, c)))));

/** Two cards as Verbatim files have them: small unread text, underlined and highlighted read text, a boxed word. */
const cards = () => schema.node('doc', null, [
  p('block', 'Warming'),
  p('tag', 'Heat kills'),
  p('normal', ['Smith 24', M.cite.create()], ', a professor at MIT, "Heat"'),
  p('normal', ['The report says ', small], ['two percent', M.underline.create(), hl()], [' of the growth, by most accounts, ', small], ['will vanish', M.emphasis.create(), hl('cyan')], ['.', small]),
  p('normal', ['Nobody reads this paragraph.', small]),
  p('normal', ['And so ', small], ['everyone', M.underline.create(), hl()], [' in the study', small], [' dies', M.bold.create(), hl()]),
  p('tag', 'Next card'),
  p('normal', ['Lee 25', M.cite.create()]),
]);

const views: View[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.innerHTML = '';
  for (const x of [P.readParas, P.readWholeCite, P.readUndertags, P.readShading]) setPref(x, false);
});

function open(doc: PMNode, reading = true) {
  const v = createView(document.body.appendChild(document.createElement('div')), () => {}, doc);
  views.push(v);
  if (reading) toggleRead(v.state, v.dispatch, v);
  return v;
}
/** Where `text` starts (tables included), plus `off`. */
function at(v: View, text: string, off = 0) {
  let found = -1;
  v.state.doc.descendants((n, pos) => {
    if (found >= 0 || !n.isTextblock) return found < 0;
    const i = n.textBetween(0, n.content.size, undefined, '￼').indexOf(text);
    if (i >= 0) found = pos + 1 + i + off;
    return false;
  });
  if (found < 0) throw new Error(`no ${text}`);
  return found;
}
const choose = (v: View, sel: Selection) => v.dispatch(v.state.tr.setSelection(sel));
/** Select from the start of `a` to the end of `b`, as a drag across the page does. */
const drag = (v: View, a: string, b = a) => choose(v, TextSelection.create(v.state.doc, at(v, a), at(v, b, b.length)));

/** Cmd-C, or Copy in a menu: what lands on the clipboard, or null when it keeps what it had. */
function copy(v: View) {
  const got = new Map<string, string>();
  const ev = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { clearData: () => got.set('text/plain', ''), setData: (type: string, s: string) => got.set(type, s) } });
  v.dom.dispatchEvent(ev);
  expect(ev.defaultPrevented).toBe(true); // or the browser copies the page itself
  return got.size ? { text: got.get('text/plain')!, html: got.get('text/html')! } : null;
}
/** The copy pasted into an empty document. */
function pasted(html: string) {
  const v = new pmView.EditorView(document.createElement('div'), { state: createState() });
  const slice = parseFromClipboard(v, '', html, false, v.state.doc.resolve(1));
  const doc = schema.node('doc', null, slice.content);
  v.destroy();
  return markMap(doc);
}

/** The copy pasted at `off` in a file whose one line is "existing line". */
function pastedInLine(html: string, off: number) {
  const v = open(schema.node('doc', null, [p('normal', 'existing line')]), false);
  choose(v, TextSelection.create(v.state.doc, 1 + off));
  v.pasteHTML(html, new Event('paste') as ClipboardEvent);
  return markMap(v.state.doc);
}

describe('copying in Read mode', () => {
  it('takes the words on the page and none of the hidden ones', () => {
    const v = open(cards());
    drag(v, 'Heat kills', ' dies');
    const got = copy(v)!;
    expect(got.text).toBe('Heat kills\n\nSmith 24\n\ntwo percent will vanish everyone dies');
    expect(got.html).not.toMatch(/professor|report|accounts|Nobody|study/);
  });

  it('keeps the formatting of what it takes, for Google Docs, Gmail and Word as much as for Falcon', () => {
    // each run with the inline styles over it, which is all those apps go by
    const looks = (html: string) => {
      const out = new Map<string, string[]>();
      const body = new DOMParser().parseFromString(html, 'text/html').body, walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const styles: string[] = [];
        for (let el = walk.currentNode.parentElement; el && el !== body; el = el.parentElement) styles.push(`${el.localName} ${el.getAttribute('style') ?? ''}`);
        out.set(walk.currentNode.textContent!, styles);
      }
      return out;
    };
    const v = open(cards(), false);
    choose(v, new AllSelection(v.state.doc));
    const plain = looks(copy(v)!.html);
    toggleRead(v.state, v.dispatch, v);
    const html = copy(v)!.html, read = looks(html);
    for (const text of ['Warming', 'Heat kills', 'Smith 24', 'two percent', 'will vanish', 'everyone', ' dies']) expect(read.get(text), text).toEqual(plain.get(text));
    expect(read.get('two percent')!.join()).toMatch(/mso-highlight:yellow;background-color:.*text-decoration:underline/);
    expect(read.get('will vanish')!.join()).toMatch(/mso-highlight:aqua;background-color:.*font-weight:bold;text-decoration:underline;border:1pt solid/);
    expect(pasted(html)).toBe([
      'block: Warming', 'tag: Heat kills', 'normal: [Smith 24]{cite}',
      'normal: [two percent]{highlight:yellow+underline} [will vanish]{emphasis+highlight:cyan} [everyone]{highlight:yellow+underline}[ dies]{bold+highlight:yellow}',
      'tag: Next card', 'normal: [Lee 25]{cite}',
    ].join('\n'));
  });

  it('takes just the part selected, with no stray space where the selection starts or ends in hidden text', () => {
    const v = open(cards());
    drag(v, 'percent', 'will');
    expect(copy(v)!.text).toBe('percent will');
    drag(v, 'report', 'of the');
    expect(copy(v)!.text).toBe('two percent');
    drag(v, 'kills', 'Smith');
    expect(copy(v)!.text).toBe('kills\n\nSmith');
  });

  it('leaves the clipboard alone when nothing selected is showing', () => {
    const v = open(cards());
    drag(v, 'by most');
    expect(copy(v)).toBeNull();
    drag(v, 'Nobody reads');
    expect(copy(v)).toBeNull();
    for (const next of ['And so', 'everyone']) { // up to where a line on the page starts
      choose(v, TextSelection.create(v.state.doc, at(v, 'Nobody'), at(v, next)));
      expect(copy(v), next).toBeNull();
    }
    choose(v, TextSelection.create(v.state.doc, at(v, 'kills', 5), at(v, 'Smith'))); // just the break between two lines
    expect(copy(v)).toBeNull();
    const picture = schema.node('image', { src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }), note = schema.node('footnote', { content: [{ type: 'text', text: 'private' }] });
    const tag = (...content: PMNode[]) => schema.node('paragraph', { style: 'tag' }, content);
    const w = open(schema.node('doc', null, [
      tag(schema.text('First'), picture), tag(note, schema.text('Second')), p('normal', 'unread'), p('tag', 'Third'), tag(schema.text('Two'), schema.node('hard_break'), schema.text('lines')),
      p('block', 'Data'), p('normal', 'nobody reads this'), table([schema.node('paragraph', null, [note, schema.text('9,000')])]),
    ]));
    for (const [from, to] of [[at(w, 'First', 5), at(w, 'Second')], [at(w, 'unread'), at(w, 'Third')], [at(w, 'Two', 3), at(w, 'lines')], [at(w, 'reads this'), at(w, '9,000')]]) {
      choose(w, TextSelection.create(w.state.doc, from, to));
      expect(copy(w)).toBeNull();
    }
  });

  it('takes what Settings has Read mode show', () => {
    const doc = schema.node('doc', null, [
      p('normal', ['outside any card', hl()]),
      p('tag', 'Heat kills'),
      p('normal', ['Smith 24', M.cite.create()], ', a professor'),
      p('normal', 'x ', ['one', hl()], ' y ', ['shaded', M.shading.create({ color: '#D9D9D9' })], ' z ', ['Marked 3:15', M.color.create({ color: '#FF0000' })]),
      p('undertag', 'my note'),
      p('normal', ['two', hl()], ' w'),
    ]);
    const body = 'one Marked 3:15 two';
    for (const [on, want] of [
      [[], ['Heat kills', 'Smith 24', body]],
      [[P.readParas], ['Heat kills', 'Smith 24', 'one Marked 3:15', 'two']],
      [[P.readWholeCite], ['Heat kills', 'Smith 24, a professor', body]],
      [[P.readUndertags], ['Heat kills', 'Smith 24', 'one Marked 3:15', 'my note', 'two']],
      [[P.readShading], ['Heat kills', 'Smith 24', 'one shaded Marked 3:15 two']],
    ] as const) {
      on.forEach((x) => setPref(x, true));
      const v = open(doc);
      choose(v, new AllSelection(v.state.doc));
      expect(copy(v)!.text.split('\n\n'), on.map((x) => x.key).join()).toEqual(want);
      on.forEach((x) => setPref(x, false));
    }
  });

  it("takes a card's table as the words read in it, and a table outside a card whole", () => {
    const doc = schema.node('doc', null, [
      p('block', 'Data'), table([p('normal', 'Year'), p('normal', 'Deaths')], [p('normal', '2024'), p('normal', '9,000')]),
      p('tag', 'Heat kills'), p('normal', ['Smith 24', M.cite.create()]),
      table([p('normal', 'Species'), p('normal', 'Mean')], [p('normal', 'Black soldier ', ['flies', hl()]), p('normal', ['0.07', hl()])], [p('normal', ['Pigs', hl()]), p('normal', 'unread')]),
      p('normal', 'so ', ['many die', hl()]),
    ]);
    const v = open(doc);
    choose(v, new AllSelection(v.state.doc));
    const all = copy(v)!;
    expect(all.text.split('\n\n')).toEqual(['Data', 'Year', 'Deaths', '2024', '9,000', 'Heat kills', 'Smith 24', 'flies 0.07 Pigs many die']);
    expect(all.html.match(/<table/g)).toHaveLength(1);
    drag(v, 'soldier', '0.07');
    expect(copy(v)!.text).toBe('flies 0.07');
    drag(v, 'lies', '0.0');
    expect(copy(v)!.text).toBe('lies 0.0');
    // a drag from one cell to another selects cells: next to each other they run on, as on the page, whichever is listed first
    const cells = (from: string, to: string) => { choose(v, CellSelection.create(v.state.doc, at(v, from) - 2, at(v, to) - 2)); return copy(v)!.text; };
    expect(cells('unread', 'Black soldier')).toBe('flies 0.07 Pigs');
    expect(cells('Black soldier', '0.07')).toBe('flies 0.07');
    expect(cells('Black soldier', 'Pigs'), 'a column: the page has other words between these').toBe('flies\n\nPigs');
    choose(v, CellSelection.create(v.state.doc, at(v, 'Year') - 2, at(v, 'Deaths') - 2));
    expect(copy(v)!.html).toBe(v.serializeForClipboard(v.state.selection.content()).dom.innerHTML);
    setPref(P.readParas, true);
    choose(v, new AllSelection(v.state.doc));
    expect(copy(v)!.text).toMatch(/Smith 24\n\nflies 0\.07\n\nPigs\n\nmany die$/);
    expect(cells('Black soldier', 'unread')).toBe('flies 0.07\n\nPigs');
  });

  it('takes a table with no words in it along with the words by it, and no line for the hidden text after one', () => {
    const v = open(schema.node('doc', null, [p('block', 'Data'), table([p('normal')], [p('normal')]), p('normal', 'unread')]));
    choose(v, TextSelection.create(v.state.doc, at(v, 'Data'), at(v, 'read')));
    expect(copy(v)!.html).toMatch(/Data<\/h3><table.*<\/table>$/);
    choose(v, NodeSelection.create(v.state.doc, v.state.doc.child(0).nodeSize));
    expect(copy(v)).toBeNull();
  });

  it("isn't got round by dragging the selection out with Option held", () => {
    const v = open(cards()), drags = () => v.dom.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true })); // false when it's stopped
    choose(v, new AllSelection(v.state.doc));
    expect(drags()).toBe(false);
    toggleRead(v.state, v.dispatch, v);
    expect(drags()).toBe(true);
  });

  it("keeps the style of a tag, analytic or undertag in a card's table, and has no blank line for an empty one", () => {
    setPref(P.readUndertags, true);
    const picture = schema.node('paragraph', { style: 'tag' }, [schema.node('image', { src: 'data:image/png;base64,iVBORw0KGgo=' })]);
    const v = open(schema.node('doc', null, [
      p('tag', 'Heat kills'), p('normal', ['Smith 24', M.cite.create()]),
      table([p('normal', ['one', hl()]), p('tag')], [picture, p('normal', ['two', hl()])], [p('tag', 'Cell tag'), p('undertag', 'my note')], [p('normal', 'unread'), p('normal', ['three', hl()])]),
      p('normal', ['four', hl()]),
    ]));
    choose(v, new AllSelection(v.state.doc));
    const hled = (...words: string[]) => `normal: ${words.map((w) => `[${w}]{highlight:yellow}`).join(' ')}`;
    expect(pasted(copy(v)!.html).split('\n')).toEqual(['tag: Heat kills', 'normal: [Smith 24]{cite}', hled('one', 'two'), 'tag: Cell tag', 'undertag: my note', hled('three', 'four')]);
    const cells = (from: string, to: string) => { choose(v, CellSelection.create(v.state.doc, at(v, from) - 2, at(v, to) - 2)); return copy(v)!.text; };
    expect(cells('unread', 'three')).toBe('three'); // just the last row
    expect(cells('Cell tag', 'unread'), 'no blank line for the unread cell after a tag').toBe('Cell tag');
  });

  it('keeps a line break the page shows between two read runs, in the plain text too', () => {
    const br = () => schema.node('hard_break');
    const v = open(schema.node('doc', null, [
      p('tag', 'Heat kills'),
      schema.node('paragraph', null, [...runs([['Smith 24', M.cite.create()]]), br(), ...runs([['Lee 25', M.cite.create()]])]),
      schema.node('paragraph', null, [...runs([['one', hl()], ' unread']), br(), ...runs([['two', hl()]]), br()]),
      schema.node('paragraph', null, [br(), ...runs([['three', hl()]])]),
    ]));
    choose(v, new AllSelection(v.state.doc));
    const got = copy(v)!;
    expect(got.text).toBe('Heat kills\n\nSmith 24\nLee 25\n\none two three');
    expect(got.html.match(/<br/g)).toHaveLength(1);
    expect(readDoc(v.state.doc)!.child(1).textContent, 'Read Doc has a space there, as it always did').toBe('Smith 24 Lee 25');
    drag(v, 'Lee 25');
    expect(copy(v)!.html).not.toContain('<br');
  });

  it('leaves out pictures and footnotes, which Read mode hides even in a tag or a whole table', () => {
    const extras = () => [
      schema.node('image', { src: 'data:image/png;base64,iVBORw0KGgo=' }),
      schema.node('footnote', { content: [{ type: 'text', text: 'a private note' }] }),
    ];
    const tag = schema.node('paragraph', { style: 'tag' }, [schema.text('Heat '), ...extras(), schema.text('kills')]);
    const cell = schema.node('paragraph', null, [schema.text('9,000'), ...extras()]);
    const v = open(schema.node('doc', null, [p('block', 'Data'), table([cell]), tag, p('normal', ['two percent', hl()])]));
    const clean = (got: ReturnType<typeof copy>) => { expect(got!.html).not.toMatch(/<img|f-footnote|private/); return got!.text; };
    choose(v, new AllSelection(v.state.doc));
    expect(clean(copy(v))).toBe('Data\n\n9,000\n\nHeat kills\n\ntwo percent');
    choose(v, TextSelection.create(v.state.doc, at(v, 'Heat'), at(v, 'kills', 5))); // nothing but a tag
    expect(clean(copy(v))).toBe('Heat kills');
    const cellAt = at(v, '9,000') - 2;
    choose(v, CellSelection.create(v.state.doc, cellAt, cellAt));
    expect(clean(copy(v))).toBe('9,000');
    choose(v, TextSelection.create(v.state.doc, at(v, 'Heat', 5), at(v, 'kills'))); // only the hidden two
    expect(copy(v)).toBeNull();
    toggleRead(v.state, v.dispatch, v);
    choose(v, new AllSelection(v.state.doc));
    expect(copy(v)!.html.match(/<img|class="f-footnote"/g)).toHaveLength(4);
  });

  it('takes each of several stretches in page order', () => {
    const v = open(cards());
    const span = (a: string, b = a) => ({ from: at(v, a), to: at(v, b, b.length) });
    choose(v, MultiSelection.create(v.state.doc, [span('And so', ' dies'), span('Heat'), span('two percent of the growth')]));
    expect(copy(v)!.text).toBe('Heat\n\ntwo percent\n\neveryone dies');
    // no blank line or empty tag from the line a stretch starts at the end of, or stops at the start of, as in any other copy
    const upTo = (a: string, b: string, off: number) => ({ from: at(v, a, a.length), to: at(v, b, off) });
    choose(v, MultiSelection.create(v.state.doc, [upTo('Heat kills', 'The report', 3), upTo('Next card', 'Lee 25', 6)]));
    expect(copy(v)!.text).toBe('Smith 24\n\nLee 25');
  });

  it('ends with a line break when the selection ends where the next line on the page starts', () => {
    const v = open(cards()), usual = () => v.serializeForClipboard(v.state.selection.content()).dom.innerHTML;
    const upTo = (a: string, b: string) => choose(v, TextSelection.create(v.state.doc, at(v, a), at(v, b)));
    upTo('Heat kills', 'Smith'); // a tag, so it still pastes as its own line
    expect(copy(v)!.html).toBe(usual());
    upTo('everyone', 'Next card');
    expect(copy(v)!.text).toBe('everyone dies\n\n');
    upTo('Smith', 'The report'); // Shift-Down from the cite: the body starts with unread words, and its line on the page after them
    expect(copy(v)!.text).toBe('Smith 24\n\n');
    upTo('Smith', 'two percent');
    expect(copy(v)!.text).toBe('Smith 24\n\n');
    upTo('will vanish', 'And so'); // runs on in the same line of the page
    expect(copy(v)!.text).toBe('will vanish');
    upTo('will vanish', 'Nobody'); // isn't on the page
    expect(copy(v)!.text).toBe('will vanish');
    v.destroy();
    const w = open(schema.node('doc', null, [p('tag', 'No cite'), p('normal', 'hidden'), p('normal', ['read', hl()])]));
    choose(w, TextSelection.create(w.state.doc, at(w, 'No cite'), at(w, 'read')));
    expect(copy(w)!.text).toBe('No cite\n\n');
  });

  it('starts with a line break when the selection starts at the end of a line on the page', () => {
    const v = open(cards()), after = (a: string, b: string) => choose(v, TextSelection.create(v.state.doc, at(v, a, a.length), at(v, b, b.length)));
    after(' dies', 'Next card'); // so the tag goes in below the line it's pasted at the end of, as ever
    expect(copy(v)!.text).toBe('\n\nNext card');
    expect(pastedInLine(copy(v)!.html, 13)).toBe('normal: existing line\ntag: Next card');
    after('Smith 24', 'two percent');
    expect(copy(v)!.text).toBe('\n\ntwo percent');
    after('will vanish', ' dies'); // runs on in the same line of the page
    expect(copy(v)!.text).toBe('everyone dies');
    const w = open(schema.node('doc', null, [p('tag', 'Heat kills'), table([p('undertag'), p('block', 'In a cell')]), p('tag', 'Next card')]));
    choose(w, TextSelection.create(w.state.doc, at(w, 'In a cell', 9), at(w, 'Next card', 9)));
    expect(copy(w)!.text).toBe('\n\nNext card');
    expect(pastedInLine(copy(w)!.html, 13)).toBe('normal: existing line\nblock: \ntag: Next card');
  });

  it('takes a tag as a whole line when the selection runs on past it, whatever is hidden there', () => {
    const v = open(schema.node('doc', null, [p('tag', 'Heat kills'), p('normal', 'nothing is read here'), p('tag', 'Next')]));
    choose(v, TextSelection.create(v.state.doc, at(v, 'Heat'), at(v, 'is read')));
    expect(copy(v)!.text).toBe('Heat kills\n\n');
    expect(pastedInLine(copy(v)!.html, 0)).toBe('tag: Heat kills\nnormal: existing line');
    drag(v, 'is read', 'Next'); // no line on the page before it
    expect(copy(v)!.text).toBe('Next');
    choose(v, new AllSelection(v.state.doc));
    expect(copy(v)!.text).toBe('Heat kills\n\nNext');
    drag(v, 'Heat kills'); // just its words: they take the style of the line they go into
    expect(pastedInLine(copy(v)!.html, 0)).toBe('normal: Heat killsexisting line');
  });

  it('is the ordinary copy outside Read mode, and where Read mode hides nothing', () => {
    const v = open(cards(), false), usual = () => { const { dom, text } = v.serializeForClipboard(v.state.selection.content()); return { text, html: dom.innerHTML }; };
    drag(v, 'Heat kills', ' dies');
    expect(copy(v)).toEqual(usual());
    toggleRead(v.state, v.dispatch, v);
    drag(v, 'arming', 'Heat');
    expect(copy(v)).toEqual(usual());
  });

  it("goes for copying a heading too, from the outline's menu or the command center", async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true })); // jsdom has none, nor scrolling
    Element.prototype.scrollTo ??= (() => {}) as typeof Element.prototype.scrollTo;
    const v = open(cards(), false), flash = vi.fn();
    v.dispatch(v.state.tr.replaceWith(at(v, 'Smith 24', 5), at(v, 'Smith 24', 6), schema.node('hard_break')));
    const outline = createRoot(document.body.appendChild(document.createElement('div')));
    const none = () => {};
    await act(async () => {
      outline.render(createElement(OutlinePane, {
        active: 1, sections: null, shown: true, items: outlineOf(v.state.doc), depth: 4, cur: 1, numbers: [], getView: () => v,
        onDepth: none, onJump: none, onPeek: none, flash,
      }));
    });
    // jsdom has no document.execCommand: here it copies the way the browser's does, with a copy event on the editor
    let got: ReturnType<typeof copy> = null, title = '';
    Object.assign(document, { execCommand: () => { got = copy(v); return true; } });
    const fromOutline = async () => {
      const row = [...document.querySelectorAll('.sb-row.ol')].find((r) => r.textContent!.includes('Heat kills'))!;
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })); });
      title = document.querySelector('.ol-menu .mn-h')!.textContent!;
      await act(async () => { [...document.querySelectorAll<HTMLElement>('.ol-menu [role="menuitem"]')].find((b) => b.textContent === 'Copy')!.click(); });
      return got!.text;
    };
    const fromCommands = () => {
      choose(v, TextSelection.create(v.state.doc, at(v, 'Heat kills')));
      commandOf('copySection')!(v.state, v.dispatch, v);
      return got!.text;
    };
    try {
      const whole = cards().content.content.slice(1, 6).map((n) => n.textContent).join('\n').replace('Smith 24', 'Smith\n24');
      expect(await fromOutline()).toBe(whole);
      expect(title).toBe('Heading, with everything under it');
      expect(flash).toHaveBeenLastCalledWith('Copied the heading and everything under it');
      expect(fromCommands()).toBe(whole);
      toggleRead(v.state, v.dispatch, v);
      const read = 'Heat kills\nSmith\n24\ntwo percent will vanish everyone dies';
      expect(await fromOutline()).toBe(read);
      expect(title).toBe('Heading');
      expect(flash).toHaveBeenLastCalledWith("Copied the heading and what's read under it");
      expect(fromCommands()).toBe(read);
      const press = (key: string, keyCode: number) => v.dom.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode, altKey: true, bubbles: true, cancelable: true }));
      got = null;
      press('ç', 67); // Option-C on a Mac
      expect(got!.text, 'its key works too').toBe(read);
      got = null;
      setKey('copySection', 'Alt-Enter');
      press('Enter', 13);
      resetKey('copySection');
      expect(got!.text, 'at the key Settings has, even one with Enter, which drops a marker by itself').toBe(read);
      choose(v, TextSelection.create(v.state.doc, at(v, 'two percent')));
      press('å', 65); // Option-A selects the card, for Cmd-C
      expect(copy(v)!.text).toBe(read.replace('kills\n', 'kills\n\n').replace('24\n', '24\n\n'));
      v.setProps({ handleScrollToSelection: () => true }); // the marker scrolls into view, and jsdom has no layout
      const mod = (key: string) => v.dom.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode: key.charCodeAt(0), ctrlKey: !IS_MAC, metaKey: IS_MAC, shiftKey: true, bubbles: true, cancelable: true }));
      mod('D');
      expect(markMap(v.state.doc), 'the marker and Read mode keep their keys').toContain('Marked ');
      mod('R');
      expect(isReading(v.state)).toBe(false);
      const w = open(schema.node('doc', null, [p('block'), p('normal', 'nobody reads this')]));
      const empty = () => { got = null; commandOf('copySection')!(w.state, w.dispatch, w); return got; };
      choose(w, TextSelection.create(w.state.doc, 1));
      expect(empty(), 'no words read there: the clipboard keeps what it had').toBeNull();
      toggleRead(w.state, w.dispatch, w);
      w.dispatch(w.state.tr.delete(2, w.state.doc.content.size));
      expect(empty(), 'outside Read mode an empty heading copies as ever, so Cut can take it').not.toBeNull();
    } finally {
      await act(async () => { outline.unmount(); });
      Reflect.deleteProperty(document, 'execCommand');
      vi.unstubAllGlobals();
    }
  });
});
