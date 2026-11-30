import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { undo } from 'prosemirror-history';
import { createState, markMap } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { P, clearPref, setPref } from '../src/editor/prefs';
import { qcKey } from '../src/editor/quick-cards/ghost';
import { saveCards, type QuickCard } from '../src/editor/quick-cards/store';

const para = (style: string, text: string) => ({ type: 'paragraph', attrs: { style, indent: 0 }, content: [{ type: 'text', text }] });
const card = (key: string, name: string, at: number, content: object[]): QuickCard => ({ id: key, key, name, tags: [], content, source: '', createdAt: at, updatedAt: at });
const NUKE = card('!nuke', 'Nuclear war causes extinction', 1, [para('tag', 'Nuclear war causes extinction'), para('normal', 'Reyes 24')]);
const NUKEWAR = card('!nukewar', 'Escalation is fast', 2, [para('tag', 'Escalation is fast'), para('normal', 'Okafor 23')]);
const PERM = card('!perm', 'Perm do both', 3, [para('normal', 'Perm do both')]);

let view: EditorView;
beforeEach(() => {
  localStorage.clear();
  saveCards([NUKE, NUKEWAR, PERM]);
  const doc = schema.node('doc', null, [schema.node('paragraph', { style: 'tag' }, [schema.text('Impact')]), schema.node('paragraph')]);
  let s = createState(doc);
  s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.doc.content.size - 1)));
  view = new EditorView(document.body.appendChild(document.createElement('div')), { state: s });
});
afterEach(() => { view.destroy(); clearPref(P.qcPrefix); clearPref(P.qcSpace); });

/** A key as the page gets it: the plugins' keydown handlers first, then (for a character) the typed text. */
function key(k: string) {
  const e = new KeyboardEvent('keydown', { key: k, cancelable: true });
  const handled = view.someProp('handleKeyDown', (f) => f(view, e));
  if (!handled && k.length === 1) view.dispatch(view.state.tr.insertText(k));
}
const type = (s: string) => { for (const ch of s) key(ch); };
const lines = () => markMap(view.state.doc).split('\n');
const session = () => qcKey.getState(view.state)!.session;
const ghost = () => view.dom.querySelector('.qc-ghost');

describe('the ghost', () => {
  it('shows the rest of the best shortcut, the name with i/n, and the card faintly where it lands', () => {
    type('!nu');
    expect(session()!.list.map((c) => c.key)).toEqual(['!nuke', '!nukewar']);
    expect(ghost()?.querySelector('.qc-rest')?.textContent).toBe('ke');
    expect(ghost()?.querySelector('.qc-label')?.textContent).toBe('Nuclear war causes extinction1/2tab');
    expect(view.dom.querySelector('.qc-phantom')?.textContent).toBe('Nuclear war causes extinctionReyes 24');
    expect(markMap(view.state.doc)).not.toContain('Reyes'); // drawn, not in the doc
  });
  it('↓ cycles, Tab takes the one showing', () => {
    type('!nu');
    key('ArrowDown');
    expect(ghost()?.querySelector('.qc-rest')?.textContent).toBe('kewar');
    key('Tab');
    expect(lines()).toEqual(['tag: Impact', 'tag: Escalation is fast', 'normal: Okafor 23', 'normal: ']);
    expect(ghost()).toBe(null);
  });
  it('Enter takes it too, and one undo puts the shortcut back', () => {
    type('!nuk');
    key('Enter');
    expect(lines()[1]).toBe('tag: Nuclear war causes extinction');
    undo(view.state, view.dispatch);
    expect(lines()).toEqual(['tag: Impact', 'normal: !nuk']);
  });
  it('Esc leaves the word alone until the caret leaves it', () => {
    type('!nu');
    key('Escape');
    expect(ghost()).toBe(null);
    type('k');
    expect(ghost()).toBe(null);
    key('Tab'); // not taken: Tab indents as usual
    expect(lines()[1]).not.toContain('Nuclear');
  });
  it('Enter on a card found only by its text is a new line; Tab still takes it', () => {
    type('!okafor');
    expect(session()!.list[0].key).toBe('!nukewar');
    key('Tab');
    expect(lines()[1]).toBe('tag: Escalation is fast');
    undo(view.state, view.dispatch);
    key('Enter'); // the editor's own Enter: a new line, no card
    expect(lines()).toEqual(['tag: Impact', 'normal: !okafor', 'normal: ']);
  });
  it('a word Esc dismissed does not expand on space either', () => {
    type('!nuke');
    key('Escape');
    type(' ');
    expect(lines()).toEqual(['tag: Impact', 'normal: !nuke ']);
  });
  it('Enter after a bare prefix is a new line', () => {
    type('!');
    expect(session()).not.toBe(null); // the ghost shows the newest card
    key('Enter');
    expect(lines()).toEqual(['tag: Impact', 'normal: !', 'normal: ']);
  });
  it('the arrow-picked card stays picked when another window saves the cards', () => {
    type('!nu');
    key('ArrowDown');
    expect(session()!.list[session()!.i].id).toBe('!nukewar');
    saveCards(JSON.parse(JSON.stringify([NUKE, NUKEWAR, PERM]))); // fresh objects, the same cards
    expect(session()!.list[session()!.i].id).toBe('!nukewar');
  });
  it('works out where the faint card goes once per change, in the session', () => {
    type('!nu');
    const s = session()!;
    expect(s.phantom).toBe(view.state.doc.content.size); // after the empty line it replaces: the end of the doc
    expect(view.dom.querySelector('.qc-phantom')).not.toBe(null);
  });
  it('mid-word never triggers', () => {
    type('war!nu');
    expect(session()).toBe(null);
  });
  it('a whole shortcut and space expands it, and a longer one can still be typed', () => {
    type('!nuke ');
    expect(lines()[1]).toBe('tag: Nuclear war causes extinction');
    undo(view.state, view.dispatch);
    type('war ');
    expect(lines()).toEqual(['tag: Impact', 'tag: Escalation is fast', 'normal: Okafor 23', 'normal: ']);
  });
  it('expand on space works without a ghost, and can be turned off', () => {
    saveCards([{ ...PERM, key: 'pdb' }]);
    view.dispatch(view.state.tr.insertText('see '));
    type('pdb ');
    expect(lines()[1]).toBe('normal: see Perm do both ');
    setPref(P.qcSpace, false);
    type('pdb ');
    expect(lines()[1]).toBe('normal: see Perm do both pdb ');
  });
  it('follows the prefix in Settings', () => {
    setPref(P.qcPrefix, ';');
    saveCards([{ ...NUKE, key: ';nuke' }]);
    type('!nu');
    expect(session()).toBe(null);
    type(' ;nu');
    expect(session()!.list[0].key).toBe(';nuke');
  });
});
