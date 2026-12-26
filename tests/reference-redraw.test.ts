import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Schema } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { undo } from 'prosemirror-history';
import { createReference } from '../src/editor/card-tools/reference';
import { resetPrefs } from '../src/editor/prefs';
import { createView, keepDrawnDoc, swapState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { caret, make, run, select } from './helpers';

// A linked reference's positions live in the doc node's `references` attribute, so every edit above the copy changes
// the top node's attributes. ProseMirror redraws every paragraph when they change, which made each key above a link cost
// over a second in a 16k-paragraph file. These check that a paragraph the edit didn't touch keeps its element, through
// every way the main editor's state changes. If a ProseMirror upgrade turns the fast path off, they fail.

beforeEach(() => { localStorage.clear(); resetPrefs(); });
afterEach(() => { document.body.innerHTML = ''; });

/** A file with one linked copy at the end, its source above. */
async function linked() {
  let s = make([['tag', 'Transit'], ['normal', 'Smith 24'], ['normal', 'Trips rose 12% last year.'], ['normal', 'Untouched'], ['normal', 'Paste here']]);
  s = select(s, 'Smith 24');
  s = s.apply(s.tr.addMark(s.selection.from, s.selection.to, schema.marks.cite.create()));
  s = select(s, 'Trips rose 12%');
  let html = '';
  vi.stubGlobal('ClipboardItem', class { constructor(public data: Record<string, Blob>) {} });
  vi.stubGlobal('navigator', { clipboard: { write: async ([item]: { data: Record<string, Blob> }[]) => { html = await item.data['text/html'].text(); } } });
  try {
    s = run(s, createReference);
    await vi.waitFor(() => expect(html).toContain('data-falcon-reference'));
  } finally { vi.unstubAllGlobals(); }
  s = select(s, 'Paste here');
  const paster = new EditorView(document.createElement('div'), { state: s });
  const event = new Event('paste') as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => html } });
  paster.pasteHTML(html, event);
  s = paster.state;
  paster.destroy();
  expect(s.doc.attrs.references).toHaveLength(1);
  return caret(s, 'Transit');
}

function mount(state: EditorState) {
  const el = document.createElement('div');
  document.body.append(el);
  return createView(el, () => {}, state);
}

/** The element of the top-level paragraph holding `text`. */
function el(view: EditorView, text: string) {
  let found: Node | null = null;
  view.state.doc.forEach((n, pos) => { if (!found && n.textContent === text) found = view.nodeDOM(pos); });
  expect(found).toBeTruthy();
  return found!;
}

it('typing above a link keeps every other paragraph\'s element', async () => {
  const view = mount(await linked());
  const kept = el(view, 'Untouched'), copy = el(view, 'Trips rose 12%'), links = view.state.doc.attrs.references;
  view.dispatch(view.state.tr.insertText('x', 1));
  expect(view.state.doc.attrs.references).not.toBe(links); // the link moved: the doc's attributes changed
  expect(view.state.doc.attrs.references[0].start).toBe(links[0].start + 1);
  expect(el(view, 'Untouched')).toBe(kept);
  expect(el(view, 'Trips rose 12%')).toBe(copy);
  expect(el(view, 'xTransit').textContent).toBe('xTransit');
  // and the undo, which puts the old attribute back
  undo(view.state, view.dispatch);
  expect(view.state.doc.attrs.references).toEqual(links);
  expect(el(view, 'Untouched')).toBe(kept);
  expect(el(view, 'Transit').textContent).toBe('Transit');
  view.destroy();
});

it('a state put straight into the view (a live session starting or stopping) keeps them too', async () => {
  const view = mount(await linked());
  const kept = el(view, 'Untouched');
  view.updateState(view.state.apply(view.state.tr.insertText('y', 1)));
  expect(el(view, 'Untouched')).toBe(kept);
  // a link change alone, with no text change (a peer's links arriving)
  view.updateState(view.state.apply(view.state.tr.setDocAttribute('references', []).setMeta('remoteReferences', [])));
  expect(view.state.doc.attrs.references).toEqual([]);
  expect(el(view, 'Untouched')).toBe(kept);
  view.dispatch(view.state.tr.insertText('z', 1));
  expect(el(view, 'zyTransit').textContent).toBe('zyTransit');
  expect(el(view, 'Untouched')).toBe(kept);
  view.destroy();
});

it('switching to a tab whose links differ keeps the paragraphs both share', async () => {
  const a = await linked();
  const view = mount(a);
  const kept = el(view, 'Untouched');
  const b = a.apply(a.tr.setDocAttribute('references', []).setMeta('remoteReferences', []));
  swapState(view, b);
  expect(view.state).toBe(b);
  expect(el(view, 'Untouched')).toBe(kept);
  swapState(view, a);
  expect(el(view, 'Untouched')).toBe(kept);
  view.destroy();
});

it('any other change to the top node still draws the page again', () => {
  const s2 = new Schema({ nodes: { doc: { content: 'paragraph+', attrs: { references: { default: [] }, other: { default: 0 } } }, paragraph: { content: 'text*', toDOM: () => ['p', 0] }, text: {} } });
  const doc = s2.node('doc', null, [s2.node('paragraph', null, s2.text('one')), s2.node('paragraph', null, s2.text('two'))]);
  const view = new EditorView(document.createElement('div'), { state: EditorState.create({ doc }) });
  const drawn = (view as unknown as { docView: { node: unknown } }).docView;
  const was = drawn.node;
  keepDrawnDoc(view, s2.node('doc', { references: [1], other: 1 }, doc.content));
  expect(drawn.node).toBe(was); // left as it is, so ProseMirror redraws
  // a whole new doc (a restore, another file) draws faster from scratch: neither end paragraph is kept
  keepDrawnDoc(view, s2.node('doc', { references: [1] }, [s2.node('paragraph', null, s2.text('one')), s2.node('paragraph', null, s2.text('two'))]));
  expect(drawn.node).toBe(was);
  keepDrawnDoc(view, s2.node('doc', { references: [1], other: 0 }, doc.content));
  expect(drawn.node).not.toBe(was);
  expect((drawn.node as typeof doc).attrs.references).toEqual([1]);
  expect((drawn.node as typeof doc).content).toBe(doc.content); // still what is drawn: ProseMirror compares the paragraphs
  view.destroy();
  // a ProseMirror whose view isn't shaped as expected: left alone, no error
  const odd = (docView: unknown) => ({ docView }) as unknown as EditorView;
  for (const v of [odd(undefined), odd({}), odd({ node: {} }), odd({ node: { attrs: {} } })]) {
    const before = JSON.stringify((v as unknown as { docView: unknown }).docView);
    expect(() => keepDrawnDoc(v, doc)).not.toThrow();
    expect(JSON.stringify((v as unknown as { docView: unknown }).docView)).toBe(before);
  }
});
