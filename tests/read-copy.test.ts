import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import * as pmView from 'prosemirror-view';
import type { Mark, Node as PMNode, ResolvedPos, Slice } from 'prosemirror-model';
import { AllSelection, TextSelection, type Selection } from 'prosemirror-state';
import { CellSelection } from 'prosemirror-tables';
import { createState, createView, markMap } from '../src/editor/editor';
import { commandOf } from '../src/editor/keymap';
import { MultiSelection } from '../src/editor/multi';
import { outlineOf } from '../src/editor/outline';
import { P, setPref } from '../src/editor/prefs';
import { toggleRead } from '../src/editor/read';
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
  });

  it('is what Read Doc saves when everything is selected, whatever Settings has Read mode show', () => {
    const doc = schema.node('doc', null, [
      p('normal', ['outside any card', hl()]),
      ...cards().content.content,
      p('undertag', 'my note'),
      p('normal', ['shaded', M.shading.create({ color: '#D9D9D9' })], ' and ', ['marked 3:15', M.color.create({ color: '#FF0000' })]),
      p('normal', 'x ', ['last', hl()], ' y'),
    ]);
    for (const on of [[], [P.readParas], [P.readWholeCite], [P.readUndertags], [P.readShading], [P.readParas, P.readWholeCite, P.readUndertags, P.readShading]]) {
      on.forEach((x) => setPref(x, true));
      const v = open(doc);
      choose(v, new AllSelection(v.state.doc));
      expect(pasted(copy(v)!.html)).toBe(markMap(readDoc(doc)!));
      on.forEach((x) => setPref(x, false));
    }
  });

  it("takes a card's table as the words read in it, and a table outside a card whole", () => {
    const doc = schema.node('doc', null, [
      p('block', 'Data'), table([p('normal', 'Year'), p('normal', 'Deaths')], [p('normal', '2024'), p('normal', '9,000')]),
      p('tag', 'Heat kills'), p('normal', ['Smith 24', M.cite.create()]),
      table([p('normal', 'Species'), p('normal', 'Mean')], [p('normal', 'Black soldier ', ['flies', hl()]), p('normal', ['0.07', hl()])], [p('normal', 'Pigs'), p('normal', 'unread')]),
      p('normal', 'so ', ['many die', hl()]),
    ]);
    const v = open(doc);
    choose(v, new AllSelection(v.state.doc));
    const all = copy(v)!;
    expect(all.text.split('\n\n')).toEqual(['Data', 'Year', 'Deaths', '2024', '9,000', 'Heat kills', 'Smith 24', 'flies 0.07 many die']);
    expect(all.html.match(/<table/g)).toHaveLength(1);
    drag(v, 'soldier', '0.07');
    expect(copy(v)!.text).toBe('flies 0.07');
    // cells selected before Read mode came on, last cell first
    choose(v, CellSelection.create(v.state.doc, at(v, 'unread') - 2, at(v, 'Black soldier') - 2));
    expect(copy(v)!.text).toBe('flies\n\n0.07');
    choose(v, CellSelection.create(v.state.doc, at(v, 'Year') - 2, at(v, 'Deaths') - 2));
    expect(copy(v)!.html).toBe(v.serializeForClipboard(v.state.selection.content()).dom.innerHTML);
    setPref(P.readParas, true);
    choose(v, new AllSelection(v.state.doc));
    expect(copy(v)!.text).toMatch(/Smith 24\n\nflies 0\.07\n\nmany die$/);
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
  });

  it('keeps the line break of a tag selected with it, so it still pastes as its own line', () => {
    const v = open(cards());
    choose(v, TextSelection.create(v.state.doc, at(v, 'Heat kills'), at(v, 'Smith')));
    expect(copy(v)!.html).toBe(v.serializeForClipboard(v.state.selection.content()).dom.innerHTML);
    // but two paragraphs that run together on the page have no break between them
    choose(v, TextSelection.create(v.state.doc, at(v, 'will vanish'), at(v, 'And so')));
    expect(copy(v)!.text).toBe('will vanish');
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
    const outline = createRoot(document.body.appendChild(document.createElement('div')));
    const none = () => {};
    await act(async () => {
      outline.render(createElement(OutlinePane, {
        active: 1, sections: null, shown: true, items: outlineOf(v.state.doc), depth: 4, cur: 1, numbers: [], getView: () => v,
        onDepth: none, onJump: none, onPeek: none, flash,
      }));
    });
    // jsdom has no document.execCommand: here it copies the way the browser's does, with a copy event on the editor
    let got: ReturnType<typeof copy> = null;
    Object.assign(document, { execCommand: () => { got = copy(v); return true; } });
    const fromOutline = async () => {
      const row = [...document.querySelectorAll('.sb-row.ol')].find((r) => r.textContent!.includes('Heat kills'))!;
      await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })); });
      await act(async () => { [...document.querySelectorAll<HTMLElement>('.ol-menu [role="menuitem"]')].find((b) => b.textContent === 'Copy')!.click(); });
      return got!.text;
    };
    const fromCommands = () => {
      choose(v, TextSelection.create(v.state.doc, at(v, 'Heat kills')));
      commandOf('copySection')!(v.state, v.dispatch, v);
      return got!.text;
    };
    try {
      const whole = cards().content.content.slice(1, 6).map((n) => n.textContent).join('\n');
      expect(await fromOutline()).toBe(whole);
      expect(flash).toHaveBeenLastCalledWith('Copied the heading and everything under it');
      expect(fromCommands()).toBe(whole);
      toggleRead(v.state, v.dispatch, v);
      const read = 'Heat kills\nSmith 24\ntwo percent will vanish everyone dies';
      expect(await fromOutline()).toBe(read);
      expect(flash).toHaveBeenLastCalledWith("Copied the heading and what's read under it");
      expect(fromCommands()).toBe(read);
    } finally {
      await act(async () => { outline.unmount(); });
      Reflect.deleteProperty(document, 'execCommand');
      vi.unstubAllGlobals();
    }
  });
});
