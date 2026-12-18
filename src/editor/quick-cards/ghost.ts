/**
 * The ghost: type the quick-card prefix at the start of a word and the best match finishes itself in gray after the
 * caret, with a small label (the card's name, i/n, tab). A card of more than one paragraph is drawn faintly where it
 * will land. Tab or Enter takes it, ↑/↓ cycle the matches, Esc leaves this word alone. With Expand on space, a whole
 * shortcut then space drops its card in, ghost or not (Raycast's snippet rule).
 * Everything drawn is decorations: none of it is in the document.
 */
import { DOMSerializer } from 'prosemirror-model';
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { P, pref } from '../prefs';
import { isReading } from '../read';
import { schema } from '../schema';
import { WASH_META, isSnippet, landCard, landing, type Wash } from './land';
import { exactCard, qcPrefix, rankCards, triggerWord, wordBefore } from './match';
import { cardContent, loadCards, onCards, type QuickCard } from './store';
import './quick-cards.css';

/** `phantom`: where the picked card is drawn faintly (null for a snippet), worked out once per change, not per redraw. */
type Session = { from: number; to: number; word: string; after: boolean; list: QuickCard[]; i: number; phantom: number | null };
type State = { session: Session | null; dismissed: number | null; wash: (Wash & { id: number; until: number }) | null };
type Meta = { step?: number; dismiss?: boolean; unwash?: boolean; redraw?: boolean };
export const qcKey = new PluginKey<State>('quickCards');
const WASH_MS = 1400;
let washes = 0;

function sessionFor(state: EditorState, prev: State, meta: Meta | undefined, dismissed: number | null): Session | null {
  if (isReading(state)) return null;
  const w = triggerWord(state, qcPrefix());
  if (!w || dismissed === w.from) return null;
  const list = rankCards(loadCards(), w.word, qcPrefix());
  if (!list.length) return null;
  const old = prev.session;
  let i = 0;
  if (old && old.from === w.from) {
    const was = old.list[old.i];
    if (meta?.step) i = (old.i + meta.step + list.length) % list.length;
    // the card picked with the arrows stays picked while it still matches (by id: a save in another window makes new objects)
    else if (was) i = Math.max(0, list.findIndex((c) => c.id === was.id));
  }
  const card = list[i];
  let phantom: number | null = null;
  if (!isSnippet(card)) {
    const land = landing(state, w.from, w.to);
    phantom = land.kind === 'replace' ? land.pos + state.doc.nodeAt(land.pos)!.nodeSize : land.pos;
  }
  return { ...w, list, i, phantom };
}

const serializer = () => DOMSerializer.fromSchema(schema);

function ghostDom(s: Session): HTMLElement {
  const card = s.list[s.i];
  const box = document.createElement('span');
  box.className = `qc-ghost${s.after ? ' up' : ''}`;
  const rest = document.createElement('span');
  rest.className = 'qc-rest';
  rest.textContent = card.key.toLowerCase().startsWith(s.word.toLowerCase()) ? card.key.slice(s.word.length) : '';
  const label = document.createElement('span');
  label.className = 'qc-label';
  const name = document.createElement('span');
  name.textContent = card.name;
  label.append(name);
  if (s.list.length > 1) { const n = document.createElement('span'); n.className = 'qc-n'; n.textContent = `${s.i + 1}/${s.list.length}`; label.append(n); }
  const kbd = document.createElement('kbd');
  kbd.textContent = 'tab';
  label.append(kbd);
  box.append(rest, label);
  return box;
}

function phantomDom(card: QuickCard): HTMLElement {
  const box = document.createElement('div');
  box.className = 'qc-phantom';
  box.setAttribute('aria-hidden', 'true');
  const f = cardContent(card);
  if (f) box.append(serializer().serializeFragment(f));
  return box;
}

function decorations(state: EditorState): DecorationSet {
  const st = qcKey.getState(state);
  if (!st) return DecorationSet.empty;
  const decos: Decoration[] = [];
  const s = st.session;
  if (s) {
    const card = s.list[s.i];
    decos.push(Decoration.widget(s.to, () => ghostDom(s), { side: 1, marks: [], ignoreSelection: true, key: `qc-g:${card.id}:${s.word}:${s.i}/${s.list.length}:${s.after}` }));
    if (s.phantom !== null) {
      decos.push(Decoration.widget(s.phantom, () => phantomDom(card), { side: -1, marks: [], ignoreSelection: true, key: `qc-p:${card.id}:${card.updatedAt}` }));
    }
  }
  const w = st.wash;
  if (w && w.to <= state.doc.content.size && Date.now() < w.until) {
    if (w.inline) { if (w.to > w.from) decos.push(Decoration.inline(w.from, w.to, { class: 'qc-new' })); }
    else state.doc.nodesBetween(w.from, w.to, (n, pos) => { if (pos >= w.from && pos + n.nodeSize <= w.to) decos.push(Decoration.node(pos, pos + n.nodeSize, { class: 'qc-new' })); return false; });
  }
  return DecorationSet.create(state.doc, decos);
}

const take = (view: EditorView, card: QuickCard, from: number, to: number, space = false) => {
  const tr = landCard(view.state, card, from, to, space);
  if (!tr) return false;
  view.dispatch(tr);
  return true;
};

export const quickCardsPlugin = new Plugin<State>({
  key: qcKey,
  state: {
    init: () => ({ session: null, dismissed: null, wash: null }),
    apply(tr, prev, _old, state) {
      const meta = tr.getMeta(qcKey) as Meta | undefined;
      const fresh = tr.getMeta(WASH_META) as Wash | undefined;
      let wash: State['wash'] = fresh ? { ...fresh, id: ++washes, until: Date.now() + WASH_MS } : (prev.wash && !meta?.unwash ? { ...prev.wash, from: tr.mapping.map(prev.wash.from, 1), to: tr.mapping.map(prev.wash.to, -1) } : null);
      if (wash && wash.to < wash.from) wash = null;
      let dismissed = prev.dismissed === null ? null : tr.mapping.map(prev.dismissed);
      if (meta?.dismiss && prev.session) dismissed = prev.session.from;
      // dismissed stays only while the caret is still in that word
      const w = dismissed === null ? null : wordBefore(state);
      if (!w || w.from !== dismissed) dismissed = null;
      if (!tr.docChanged && !tr.selectionSet && !meta && !tr.getMeta('falconPrefs') && prev.session === null && dismissed === prev.dismissed && wash === prev.wash) return prev;
      return { session: sessionFor(state, prev, meta, dismissed), dismissed, wash };
    },
  },
  view(view) {
    let timer = 0, washed = 0;
    const off = onCards(() => view.dispatch(view.state.tr.setMeta(qcKey, { redraw: true } satisfies Meta).setMeta('addToHistory', false)));
    const sync = (v: EditorView) => {
      const w = qcKey.getState(v.state)?.wash;
      const id = w?.id ?? 0;
      // a new wash fades out on its own (CSS): drop its decoration once that's over; switching tabs resets the timer to whatever's left
      if (id !== washed) {
        washed = id;
        clearTimeout(timer);
        if (w) {
          timer = window.setTimeout(() => {
            if (!v.isDestroyed && qcKey.getState(v.state)?.wash?.id === id) {
              v.dispatch(v.state.tr.setMeta(qcKey, { unwash: true } satisfies Meta).setMeta('addToHistory', false));
            }
          }, Math.max(0, w.until - Date.now()));
        }
      }
    };
    // a tab switched back into the view mounts a fresh plugin view and may already carry an expired wash
    sync(view);
    return {
      update: sync,
      destroy() { off(); clearTimeout(timer); },
    };
  },
  props: {
    decorations,
    handleKeyDown(view, e) {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false;
      const { state } = view;
      if (isReading(state)) return false;
      // Expand on space: a whole shortcut, whatever it starts with
      if (e.key === ' ' && !e.shiftKey && pref(P.qcSpace)) {
        const w = wordBefore(state), hit = w && exactCard(loadCards(), w.word);
        // a word Esc dismissed stays as typed, space included
        if (w && hit && qcKey.getState(state)?.dismissed !== w.from) return take(view, hit, w.from, w.to, true);
      }
      const s = qcKey.getState(state)?.session;
      if (!s || e.shiftKey) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (s.list.length < 2) return false; // one match: the arrows move the caret as usual
        view.dispatch(state.tr.setMeta(qcKey, { step: e.key === 'ArrowDown' ? 1 : -1 } satisfies Meta));
        return true;
      }
      // Enter takes a shortcut being typed; a card found only by name or text needs Tab, so Enter stays a new line
      // (and not the bare prefix: a line ending in "!" then Enter is just a new line)
      const typing = s.word.length > qcPrefix().length && s.list[s.i].key.toLowerCase().startsWith(s.word.toLowerCase());
      if (e.key === 'Tab' || (e.key === 'Enter' && typing)) return take(view, s.list[s.i], s.from, s.to);
      if (e.key === 'Escape') { view.dispatch(state.tr.setMeta(qcKey, { dismiss: true } satisfies Meta)); return true; }
      return false;
    },
  },
});
