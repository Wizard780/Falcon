/**
 * Live co-editing, the document half: one ProseMirror doc bound to a Loro CRDT doc through loro-prosemirror
 * (both MIT). This file knows nothing about sockets or keys; live.ts carries the Loro updates between peers.
 *
 * What it adds around the binding:
 * - the host's doc goes into Loro before the binding sees it (the binding empties an editor whose Loro doc is empty),
 *   and a joiner's editor is built from Loro after the first sync, never before (two peers each making the root would fight);
 * - prosemirror-history comes out of a live doc: it would undo other people's edits. Mod-Z goes to Loro's UndoManager,
 *   which only undoes this peer's own changes (editor/undo.ts routes it);
 * - two marks that exclude each other (underline and emphasis, sup and sub) can both land on the same text when two
 *   people format it at once. Every peer settles that the same way (the later mark in the schema stays), so they agree;
 * - the binding stops listening while its doc is out of the editor (another tab is showing): it would write that doc
 *   into whatever the editor holds now. Shown again, it rebuilds from Loro, so nothing that came in meanwhile is lost.
 */
import { validReferences } from '../editor/card-tools/reference';
import { Cursor, LoroDoc, LoroList, LoroMap, LoroText, UndoManager, type Container, type ContainerID, type LoroEventBatch } from 'loro-crdt';
import {
  CursorEphemeralStore, LoroEphemeralCursorPlugin, LoroSyncPlugin, LoroUndoPlugin, createNodeFromLoroObj, loroSyncPluginKey, loroUndoPluginKey,
  redo, undo, updateLoroToPmState, type LoroDocType, type LoroNodeMapping,
} from 'loro-prosemirror';
import { Fragment, Mark, Node as PMNode, Slice } from 'prosemirror-model';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { schema } from '../editor/schema';
import { repairNode } from '../editor/repair';
import { liveHooks } from '../editor/live-hooks';
import { READ_ALLOW_META } from '../editor/read';
import { forDecorations, ReplaceRangesStep } from '../editor/replace-ranges-step';
import { bulkMarks, type MarkEdit } from '../editor/bulk-marks';

export type Peer = { name: string; color: string };
/** One live doc on this peer: the CRDT, its undo stack (this peer's edits only) and everyone's carets. */
export type Binding = {
  doc: LoroDoc; undo: UndoManager; presence: CursorEphemeralStore;
  /** Whether this peer tidies up after remote changes (see guard). One peer does, so two never repair the same thing. */
  fixer: () => boolean;
  /**
   * Told when the doc goes into an editor (true) and out of one (false, with its state as it left). While it's out, whoever
   * set this keeps the tab's stored state up to date with remote changes (applyRemote), so edits to it are let through.
   */
  shown?: (shown: boolean, last: EditorState | null) => void;
  /** Every change goes the whole-doc way (the binding's own walk and rebuild), the way every change went before they were narrowed to what they touched: tests compare the two. */
  whole?: boolean;
  /** Every comparison in the binding's write of one paragraph reads Loro, as before `known` answered some from the old runs: tests compare the two. */
  allReads?: boolean;
};

/**
 * Which document shapes this Falcon knows: its node types, marks and their attrs. Two Falcons that differ (one has a mark
 * the other lacks) would each drop what they can't build, and the next edit would take it out for both, so a session
 * only runs between Falcons that agree (live.ts checks it in each person's name frame).
 */
export const SCHEMA_ID = (() => {
  // and the room's own parts: a Falcon from before End and Remove (live.ts T_END, T_REMOVE) would skip them and stay
  const text = 'proto2;' + [...Object.entries(schema.nodes), ...Object.entries(schema.marks)]
    .map(([name, t]) => `${name}(${Object.keys(t.spec.attrs ?? {}).sort().join(',')})`).sort().join(';');
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
})();

/** Remote carets that stopped moving stay shown this long; leaving the room removes them at once (live.ts). */
const PRESENCE_TIMEOUT = 10 * 60_000;

/**
 * The binding's caret store, minus one slip: when the text under someone else's caret is deleted, the binding's
 * cursor plugin writes that caret's new place into this peer's own state (the next frame would show my caret at theirs).
 * Only this peer's own caret, which the plugin sets with the `me` it was given, goes in.
 */
class Cursors extends CursorEphemeralStore {
  mine?: Peer;
  constructor(private readonly self: `${number}`, timeout: number) { super(self, timeout); }
  setLocal(s: Parameters<CursorEphemeralStore['setLocal']>[0]) {
    if ((s.anchor || s.focus) && s.user !== this.mine) return;
    super.setLocal(s);
  }
  /** Locally removing another peer's caret (left, disconnect, stop) still needs the cursor plugin to redraw:
   *  LoroEphemeralCursorPlugin ignores `by === 'local'` events. */
  subscribeBy(listener: (by: 'local' | 'import' | 'timeout') => void) {
    return this.subscribe((e) => listener(e.by === 'local' && e.removed.some((k) => k !== this.self) ? 'import' : e.by));
  }
  /** Everyone's carets, leaving out any whose bytes don't decode (another Falcon's frame can carry anything): the
   *  binding reads this on every remote change, and one bad entry would otherwise stop them all. */
  getAll() {
    const out: ReturnType<CursorEphemeralStore['getAll']> = {};
    for (const [peer, st] of Object.entries(this.getAllStates())) {
      if (!st) continue;
      try {
        const user = st.user && typeof st.user === 'object' ? { name: String(st.user.name ?? '').slice(0, 60), color: String(st.user.color ?? '') } : undefined;
        out[peer as `${number}`] = { anchor: st.anchor ? Cursor.decode(st.anchor) : undefined, focus: st.focus ? Cursor.decode(st.focus) : undefined, user };
      } catch { /* left out */ }
    }
    return out;
  }
}

/** Edits this close together (typing a word) undo together, as prosemirror-history's 500 ms did. */
const MERGE_MS = 500;

export function newBinding(doc = new LoroDoc()): Binding {
  styleMarks(doc);
  // The undo manager is made when first asked for (host, after its seed; liveState): a listener on the doc makes Loro work
  // out every change as an event, which doubled the seed and a joiner's first import on a big doc. Neither was ever an undo
  // step (the seed is sys:init, which the manager leaves out; an import is someone else's), so nothing it holds changes.
  let undo: UndoManager | undefined;
  return {
    doc,
    get undo() {
      if (!undo) { undo = new UndoManager(doc, { mergeInterval: MERGE_MS, maxUndoSteps: 200 }); undo.addExcludeOriginPrefix('sys:'); }
      return undo;
    },
    presence: new Cursors(doc.peerIdStr, PRESENCE_TIMEOUT), fixer: () => true,
  };
}

/**
 * How each mark grows when text is typed at its edge, which Loro must know before the first mark goes in (the binding
 * only sets it once an editor starts). The binding's own rule: inclusive marks grow at their end, the rest don't.
 */
function styleMarks(doc: LoroDoc) {
  doc.configTextStyle(Object.fromEntries(Object.entries(schema.marks).map(([name, t]) => [name, { expand: t.spec.inclusive !== false ? 'after' : 'none' }])));
}

/**
 * A doc that is exactly what Loro held at version `at`, with the node map made as it went in (seed) or came out (docOf),
 * kept for the live state of the tab it opens in: a join built the doc from Loro for ready, again for the tab, walked it
 * with an empty map in liveState and rebuilt it in the binding's attach. One use: liveState takes the map, which the
 * binding then keeps changing. `built`: it came out of Loro with nothing repaired, so the attach can be skipped.
 */
const kept = new WeakMap<Binding, { doc: PMNode; mapping: LoroNodeMapping; at: string; built: boolean }>();

/** Put the host's doc into an empty Loro doc. The commit is marked sys:init, so it isn't an undo step. */
export function seed(b: Binding, doc: PMNode) {
  const mapping: LoroNodeMapping = new Map();
  updateLoroToPmState(b.doc as LoroDocType, mapping, EditorState.create({ schema, doc }));
  kept.set(b, { doc, mapping, at: versionKey(b.doc.frontiers()), built: false });
}

/**
 * The doc Loro holds now (repaired: see repairDoc), or null when it holds none yet (nothing synced) or can't make one.
 * `keep`: the doc a joiner opens (live.ts, the first sync), kept until liveState so the tab and the live state reuse it.
 * Any doc kept that way is given again while Loro hasn't moved since.
 */
export function docOf(b: Binding, keep = false): PMNode | null {
  const root = (b.doc as LoroDocType).getMap('doc');
  if (!root.size) return null;
  const k = kept.get(b);
  if (k?.built && k.at === versionKey(b.doc.frontiers())) return k.doc;
  const mapping: LoroNodeMapping = new Map();
  const node = build(b, mapping);
  const doc = node?.type === schema.topNodeType ? repairDoc(node) : null;
  // the version after the build: a scrub commits
  if (keep && doc && !b.whole) kept.set(b, { doc, mapping, at: versionKey(b.doc.frontiers()), built: doc === node });
  return doc;
}

/**
 * Whether Loro holds a doc (a root doc node), without building it as docOf does: 0.4 s on a 16,000-paragraph doc. A doc a
 * modified Falcon damaged past repair passes and still builds to nothing; whoever gets it finds that out opening it.
 */
export function holdsDoc(b: Binding): boolean {
  const root = (b.doc as LoroDocType).getMap('doc');
  return root.size > 0 && root.get('nodeName') === schema.topNodeType.name;
}

/**
 * The binding's rebuild of the doc from Loro, which throws (it doesn't skip) on a node whose name isn't a string or a
 * child that is neither a node nor text: a modified Falcon could write those, and every rebuild after would throw, so
 * nothing more that came in would show. Those are taken out of Loro (an edit everyone gets) and it's built again.
 */
function build(b: Binding, mapping: LoroNodeMapping): PMNode | null {
  const root = (b.doc as LoroDocType).getMap('doc');
  try { return createNodeFromLoroObj(schema, root, mapping); } catch { /* scrubbed, then once more */ }
  if (!scrub(root as unknown as LoroMap)) return null;
  b.doc.commit({ origin: 'sys:scrub' });
  mapping.clear();
  try { return createNodeFromLoroObj(schema, root, mapping); } catch { return null; }
}
function scrub(node: LoroMap): boolean {
  if (typeof node.get('nodeName') !== 'string') return false; // the caller takes this one out
  const kids = node.get('children');
  if (!(kids instanceof LoroList)) return false;
  let changed = false;
  for (let i = kids.length - 1; i >= 0; i--) {
    const c = kids.get(i);
    if (c instanceof LoroText) continue;
    if (c instanceof LoroMap && typeof c.get('nodeName') === 'string') { if (scrub(c)) changed = true; continue; }
    kids.delete(i, 1);
    changed = true;
  }
  return changed;
}

/**
 * A doc built from Loro, made into one Falcon can lay out. Loro holds whatever the other people's Falcons put there, and a
 * modified one could put anything: a table cell spanning a billion columns, content a node can't hold, a paragraph style
 * that doesn't exist. Inline styles are safe whatever the attrs (the schema checks them as it draws). What's repaired
 * goes back into Loro as an edit, so everyone ends up with the same repaired doc. Nodes in `known` (the editor's own,
 * unchanged) are skipped, so a remote change costs a pass over what it touched.
 */
let repaired = false; // repairDoc changed something since the last remote change began (see wroteBack)
export function repairDoc(doc: PMNode, known?: Map<PMNode, number>): PMNode {
  const kids: PMNode[] = [];
  let changed = false;
  doc.forEach((c) => {
    const r = known?.has(c) ? c : c.isInline ? schema.nodes.paragraph.create(null, c.isText ? c : null) : repairNode(c);
    if (r !== c) changed = true;
    if (r) kids.push(r);
  });
  if (!kids.length) { kids.push(schema.nodes.paragraph.create()); changed = true; }
  if (changed) repaired = true;
  const result = changed ? schema.topNodeType.create(doc.attrs, kids) : doc;
  const links = result.attrs.references;
  if (Array.isArray(links) && !links.length) return result;
  const references = validReferences(result, links);
  if (Array.isArray(links) && references.length === links.length) return result;
  repaired = true;
  return result.type.create({ references }, result.content);
}
/**
 * An edit that starts its own undo step in a plain doc (closeHistory: a card inserted, a send to speech; or a paste or a
 * drop) starts one in a live doc too. Loro's UndoManager merges by time alone, so a card inserted within 500 ms of
 * typing went into the typing's step, and one Mod-Z took both. Placed after LoroSyncPlugin: in the transaction the
 * binding appends, its commit is made by the time this runs, and the merge window comes back.
 */
function newStep(b: Binding) {
  let open = false;
  return new Plugin({
    key: NEW_STEP,
    state: {
      init: () => null,
      apply(tr) {
        const ui = tr.getMeta('uiEvent');
        if (tr.docChanged && (tr.getMeta('closeHistory$') || ui === 'paste' || ui === 'drop')) { b.undo.setMergeInterval(0); open = true; }
        else if (open && tr.getMeta(loroSyncPluginKey)) { b.undo.setMergeInterval(MERGE_MS); open = false; }
        return null;
      },
    },
  });
}

const isHistory = (p: Plugin) => (p as unknown as { key: string }).key.startsWith('history$');
const isLive = (p: Plugin) => LIVE_KEYS.some((k) => (p as unknown as { key: string }).key.startsWith(k));
const LIVE_KEYS = ['loro-sync$', 'loro-undo$', 'loro-ephemeral-cursor$', 'falcon-live$', 'falcon-live-settle$', 'falcon-live-step$'];
const CARETS = 'loro-ephemeral-cursor$'; // the carets plugin's key (the binding doesn't export it)
const SETTLE = new PluginKey('falcon-live-settle'), ATTACHED = new PluginKey('falcon-live'), NEW_STEP = new PluginKey('falcon-live-step');

/** A remote caret: a thin bar in their color, their name on hover. No label riding along the text. */
function caret(b: Binding, peer: string) {
  const user = b.presence.getAll()[peer as `${number}`]?.user;
  const el = document.createElement('span');
  el.className = 'f-peer';
  el.style.setProperty('--peer', /^#[0-9a-f]{6}$/i.test(String(user?.color)) ? user!.color : '#888'); // their Falcon says it: only a plain color goes in
  el.title = user?.name ?? 'Someone';
  el.dataset.peer = peer; // Who's here lights this caret's name while their row is hovered (ui/Live.tsx)
  el.dataset.n = user?.name ?? 'Someone';
  el.append('⁠');
  return el;
}

const HEADS = ['tag', 'block', 'hat', 'pocket', 'analytic'];
/** The heading above another peer's caret (their tag, else their block…), or ''. From the caret's place in the doc:
 *  the page only draws the paragraphs near the screen. */
export function peerHeading(state: EditorState, peer: string): string {
  const carets = state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('loro-ephemeral-cursor$'))?.getState(state) as DecorationSet | undefined;
  // the binding gives its decorations no spec to look them up by: a caret is told by the element made for it (caret, above)
  const at = carets?.find().find((d) => ((d as unknown as { type: { toDOM?: HTMLElement } }).type.toDOM)?.dataset?.peer === peer)?.from;
  // past the end: a caret sent before its owner heard that its text was deleted here (the binding places it unchecked)
  if (at === undefined || at < 0 || at > state.doc.content.size) return '';
  const $at = state.doc.resolve(at);
  for (let i = $at.depth ? $at.index(0) : $at.index(0) - 1; i >= 0; i--) {
    const n = state.doc.child(i);
    if (!HEADS.includes(n.attrs.style)) continue;
    let t = '';
    n.forEach((c) => { t += c.text ?? ''; }); // not textContent, which has a character for each picture and footnote
    t = t.trim();
    if (t) return t.length > 40 ? `${t.slice(0, 39)}…` : t;
  }
  return '';
}

/** The state `state` becomes in a live session: same doc and selection, Loro's sync, undo and carets in place of history. */
export function liveState(state: EditorState, b: Binding, me: Peer): EditorState {
  (b.presence as Cursors).mine = me;
  void b.undo; // made before the walk below, as it always was: a repair that walk writes is an undo step of this peer's
  const keep = state.plugins.filter((p) => !isHistory(p) && !isLive(p)).map((p) => guard(p, b));
  // The binding's node map, filled for this doc now. The carets plugin reads it as soon as the state exists, before the
  // binding attaches: with it empty, each other person's caret (a joiner always has the host's) logged the whole doc
  // as JSON once per paragraph, and a 4,800-paragraph join froze the page for over a minute. Equal docs: nothing is written.
  // This very doc kept from the seed or the sync (see kept), Loro unmoved since: its map, so the walk skips every node.
  const k = kept.get(b), at = versionKey(b.doc.frontiers());
  kept.delete(b);
  const known = !!k && k.doc === state.doc && k.at === at;
  const mapping: LoroNodeMapping = known ? k.mapping : new Map();
  updateLoroToPmState(b.doc as LoroDocType, mapping, state);
  // built from Loro, nothing repaired and nothing written: Loro provably is this doc, so the binding's attach (a rebuild
  // of every node from Loro, then a walk) is skipped as for a tab shown again (attached). Not the host's own doc, which
  // can hold what Loro doesn't (marks on pictures), and which that rebuild takes out as it always did
  const first = known && k.built && versionKey(b.doc.frontiers()) === at ? { doc: state.doc, mapping, at } : null;
  const [sync, attach] = attached(b, LoroSyncPlugin({ doc: b.doc as LoroDocType, mapping }), first);
  return state.reconfigure({
    plugins: [
      ...keep,
      sync,
      LoroUndoPlugin({ doc: b.doc, undoManager: b.undo }),
      newStep(b),
      contained(LoroEphemeralCursorPlugin(b.presence, { user: me, createCursor: (peer) => caret(b, peer), createSelection: () => ({ class: 'f-peer-sel' }) }), b),
      settle,
      attach,
    ],
  });
}

/** Back to a plain doc: the live plugins out, `plugins` (what the doc had before, history included, empty) back in. */
export function localState(state: EditorState, plugins: readonly Plugin[]): EditorState {
  return state.reconfigure({ plugins: [...plugins] });
}

/**
 * The carets plugin, made so that a caret it can't place (another Falcon's frame can carry anything) drops the carets
 * instead of throwing: its state is worked out in every transaction, so a throw there would stop remote edits showing.
 * Same key, so the plugin's own lookups still find its state.
 */
function contained(p: Plugin<DecorationSet>, b: Binding): Plugin<DecorationSet> {
  const st = p.spec.state!;
  return new Plugin<DecorationSet>({
    ...p.spec,
    state: {
      init: (config, state) => { try { return st.init.call(p, config, state); } catch { return DecorationSet.empty; } },
      // the plugin maps the carets through `tr`, or places them all again after a change that came in or a caret moving
      apply: (tr, value, old, state) => {
        try {
          const redraw = loroSyncPluginKey.getState(state)?.changedBy !== 'local' || (tr.getMeta(CARETS) as { presenceUpdated?: boolean } | undefined)?.presenceUpdated;
          const placed = redraw ? carets(state, b, (ATTACHED.getState(old) ?? ATTACHED.getState(state)) as Synced | undefined) : null;
          return placed ?? st.apply.call(p, tr.steps.some((s) => s instanceof ReplaceRangesStep) ? Object.create(tr, { mapping: { value: forDecorations(tr.mapping) } }) : tr, value, old, state);
        } catch { return DecorationSet.empty; }
      },
    },
  });
}

/**
 * Everyone else's carets placed in `state`, as the binding's carets plugin places them (createDecorations), but without
 * reading every top-level child out of Loro for each caret on every change that comes in (cursorToAbsolutePosition: 10
 * of the 15 ms a remote key cost on a 16,000-paragraph doc). The top-level child a caret is in is found from its path,
 * and the children before it counted from `synced`'s doc, whose children are what the node map has for Loro's, in order:
 * the sizes the binding would add up. Null, for the binding's own way, when Loro isn't provably that doc.
 */
function carets(state: EditorState, b: Binding, synced: Synced | undefined): DecorationSet | null {
  const s = loroSyncPluginKey.getState(state);
  const top = s && s.doc === b.doc ? synced?.top(s.mapping) : null;
  if (!s || !top) return null;
  const store = b.presence, doc = b.doc, d: Decoration[] = [];
  for (const [peer, cursor] of Object.entries(store.getAll())) {
    if (peer === doc.peerIdStr || !cursor.anchor || !cursor.focus) continue;
    const [focus, focusUpdate] = caretAt(cursor.focus, doc, s.mapping, top);
    d.push(Decoration.widget(focus, caret(b, peer)));
    const local = () => store.getLocal()?.user;
    if (!cursorEq(cursor.anchor, cursor.focus)) {
      const [anchor, anchorUpdate] = caretAt(cursor.anchor, doc, s.mapping, top);
      d.push(Decoration.inline(Math.min(anchor, focus), Math.max(anchor, focus), { class: 'f-peer-sel' }));
      // as the binding does (Cursors.setLocal keeps it from landing in this peer's own caret)
      if (focusUpdate || anchorUpdate) store.setLocal({ ...(local() && { user: local() }), anchor: anchorUpdate || cursor.anchor, focus: focusUpdate || cursor.focus });
    } else if (focusUpdate) store.setLocal({ ...(local() && { user: local() }), focus: focusUpdate, anchor: focusUpdate });
  }
  return DecorationSet.create(state.doc, d);
}
function cursorEq(a?: Cursor, b?: Cursor) {
  if (!a || !b) return !a && !b;
  const x = a.pos(), y = b.pos();
  return x?.peer === y?.peer && x?.counter === y?.counter && a.containerId() === b.containerId();
}
/** The binding's cursorToAbsolutePosition, with the top level counted in `top` (see carets). */
function caretAt(cursor: Cursor, doc: LoroDoc, mapping: LoroNodeMapping, top: PMNode): [number, Cursor | undefined] {
  const id = cursor.containerId();
  let index = -1, target: ContainerID, node: Container | undefined, update: Cursor | undefined;
  if (id.endsWith('List')) {
    const parent = doc.getContainerById(id)?.parent();
    if (!parent) return [1, undefined];
    target = parent.id; node = parent.parent()?.parent(); index = 0;
  } else {
    const text = doc.getText(id); // first, as the binding does: it throws for a container not here yet, and no caret shows
    const pos = doc.getCursorPos(cursor);
    if (!pos) return [1, undefined];
    update = pos.update; index += pos.offset; target = text.id; node = text.parent()?.parent();
  }
  for (; node; target = node.id, node = node.parent()?.parent(), index += 1) {
    const kids = (node as LoroMap).get('children');
    if (!(kids instanceof LoroList)) throw new Error('Unreachable code');
    const path = node.parent() ? null : doc.getPathToContainer(target), j = path?.length === 3 && path[0] === 'doc' && path[1] === 'children' ? path[2] : null;
    // (a caret in a top-level child that's gone, the binding's way: not found, so it counts them all)
    if (typeof j === 'number' && j < top.childCount && (kids.get(j) as { id?: ContainerID } | undefined)?.id === target) { for (let i = 0; i < j; i++) index += top.child(i).nodeSize; continue; }
    for (const c of kids.toArray() as { id?: ContainerID }[]) {
      if (c.id === target) break;
      const m = c.id && mapping.get(c.id);
      if (Array.isArray(m)) for (const x of m) index += x.nodeSize;
      else if (m) index += m.nodeSize;
    }
  }
  return [index, update];
}

/**
 * Falcon's plugins that tidy the doc after a change (fixTables squaring up a table, the line kept after a table, gap
 * bridging) would each run on every peer for the same remote change, and their fixes would add up: two peers each
 * adding the missing cell to a ragged row makes it too long, and so on. On a remote change only the fixer runs them.
 */
function guard(p: Plugin, b: Binding): Plugin {
  const append = p.spec.appendTransaction;
  if (!append) return p;
  return new Plugin({
    ...p.spec,
    appendTransaction: (trs, old, state) => (!b.fixer() && trs.some(remote) ? null : append.call(p, trs, old, state)),
  });
}
const remote = (tr: Transaction) => { const t = (tr.getMeta(loroSyncPluginKey) as { type?: string } | undefined)?.type; return t === 'non-local-updates' || t === 'update-state'; };

export const isLiveState = (state: EditorState) => !!loroSyncPluginKey.getState(state);

/**
 * Settle marks that exclude each other on text a remote change touched. The rule only reads the doc, so every peer
 * that sees the same merged doc removes the same mark, and their removals agree.
 */
const settle = new Plugin({
  key: SETTLE,
  appendTransaction(trs, _old, state) {
    if (!trs.some(remote)) return null;
    const edits: MarkEdit[] = [];
    for (const [from, to] of touched(trs, state.doc)) {
      state.doc.nodesBetween(from, to, (n, pos) => {
        if (!n.isText || n.marks.length < 2) return;
        let ok = Mark.none;
        for (const m of n.marks) ok = m.addToSet(ok);
        if (Mark.sameSet(ok, n.marks)) return;
        for (const mark of n.marks) if (!mark.isInSet(ok)) edits.push({ from: pos, to: pos + n.nodeSize, mark, add: false });
      });
    }
    return edits.length ? bulkMarks(state.tr.setMeta(READ_ALLOW_META, true), edits) : null;
  },
});

/** The ranges of `doc` that the transactions changed. */
function touched(trs: readonly Transaction[], doc: PMNode): [number, number][] {
  const out: [number, number][] = [];
  trs.forEach((tr, i) => tr.mapping.maps.forEach((map, j) => map.forEach((_a, _b, from, to) => {
    let f = from, t = to;
    for (let k = j + 1; k < tr.mapping.maps.length; k++) { f = tr.mapping.maps[k].map(f, -1); t = tr.mapping.maps[k].map(t, 1); }
    for (const later of trs.slice(i + 1)) { f = later.mapping.map(f, -1); t = later.mapping.map(t, 1); }
    out.push([Math.max(0, f), Math.min(doc.content.size, t)]);
  })));
  return out;
}

/**
 * Whether `n` holds a mark on a picture, footnote reference or line break. The binding keeps marks on text only, so Loro
 * never has those: main's rebuild on a tab's return drops them from the view, and a doc holding one takes that rebuild
 * here too. Kept per block (a block nobody changed is the same object), so a return reads only the blocks changed since.
 */
const leafMarks = new WeakMap<PMNode, boolean>();
function hasLeafMarks(n: PMNode): boolean {
  let v = leafMarks.get(n);
  if (v === undefined) {
    v = false;
    for (let i = 0; i < n.childCount && !v; i++) { const c = n.child(i); v = c.isInline ? !c.isText && c.marks.length > 0 : hasLeafMarks(c); }
    leafMarks.set(n, v);
  }
  return v;
}

/**
 * Keeps the binding's Loro subscription only while its doc is in an editor. Plugin views are made when a state goes
 * into a view and destroyed when it leaves (a tab switch swaps states), so that is where to let go.
 *
 * Also, once the binding has attached: it builds a copy of every node from Loro and maps containers to those, while
 * the editor keeps its own (narrowLoroReplace finds them equal). Until the map points at the editor's nodes, nothing is
 * the same object, so each remote change looks like it touched everything (fixTables alone re-walks the whole doc).
 * One pass over the doc points it back; the docs are equal, so nothing is written to Loro.
 *
 * A doc shown again that is provably what Loro holds skips all that: the binding's attach rebuilt every node from Loro
 * and the pass above walked them all again, over half a second on a 16,000-paragraph doc on each tab switch, to end
 * with the doc and node map it already had. Proof: Loro is at the very version it was when the binding last made Loro
 * equal to this same doc (any change at all, here or from anyone, moves the version), and the state has the node map
 * that was kept up to date alongside. Anything else (a change nobody applied to the state, an older state, the first
 * time a doc goes in) takes the full rebuild. Returns the sync plugin to use in place of `sync`, and this one.
 */
function attached(b: Binding, sync: Plugin, first: { doc: PMNode; mapping: unknown; at: string } | null = null): [Plugin, Plugin] {
  // Whether this doc is as Loro has it, so an edit to it is safe to write into Loro. In an editor, not until the binding
  // has rebuilt it from Loro after the doc went in: until then it can be the one its tab held when it was put away,
  // without what came in since, and writing that would take out paragraphs others added (a timeout of 0, so nothing a
  // person types). Out of an editor, only while the session keeps the tab's state up to date (Binding.shown).
  let ready = false;
  // The doc Loro last matched exactly, with the node map then, at Loro's version then (see current). Its top-level
  // children are what the node map has for Loro's, in order, so the narrowed paths (writeOne, remoteChildren) diff against it.
  let synced: { doc: PMNode; mapping: unknown; at: string } | null = first;
  // An edit made while the binding was undoing, which it doesn't write (its flag stays up until a timeout of 0, so a key
  // typed in the same tick is skipped): Loro doesn't have it yet, so nothing may be taken as Loro's until it's written
  let pending = false;
  // Safety net, while the doc is away (the only time a record is used: its return): Loro is read back, a slice at a time
  // when the page is idle, and compared with the recorded doc. Any difference, or anything unexpected, drops the record,
  // so the return takes the full rebuild. It can only ever make a return slower, never change a doc.
  let away: EditorView | null = null, idleId: unknown, checked: { of: object; i: number; map: Map<ContainerID, PMNode | PMNode[]> } | null = null;
  const later = (f: (d?: IdleDeadline) => void) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(f, { timeout: 5000 }) : setTimeout(f, 20));
  const stop = () => {
    if (idleId !== undefined) (typeof cancelIdleCallback === 'function' ? cancelIdleCallback(idleId as number) : clearTimeout(idleId as ReturnType<typeof setTimeout>));
    idleId = undefined;
  };
  const check = (d?: IdleDeadline) => {
    idleId = undefined;
    const t = synced;
    // nothing to check: back, nobody keeping the put-away state (the session ended), the editor gone, or a moved version (no match anyway)
    if (!away || !b.shown || away.isDestroyed || !t || t.at !== version()) return;
    try {
      if (checked?.of !== t) checked = { of: t, i: 0, map: new Map() };
      const root = (b.doc as LoroDocType).getMap('doc') as unknown as LoroMap, kids = root.get('children');
      const attrs = (root.get('attributes') as LoroMap | undefined)?.toJSON() ?? {};
      if (!(kids instanceof LoroList) || kids.length !== t.doc.childCount || !t.doc.sameMarkup(t.doc.type.create(attrs))) throw 0;
      const until = performance.now() + Math.min(d?.timeRemaining() ?? 4, 4);
      for (; checked.i < kids.length && performance.now() < until; checked.i++) {
        const c = kids.get(checked.i);
        const n = c instanceof LoroMap ? (createNodeFromLoroObj(schema, c, checked.map) as PMNode | null) : null;
        if (!n || !n.eq(t.doc.child(checked.i))) throw 0;
      }
      if (checked.i < kids.length) idleId = later(check);
    } catch {
      if (synced === t) synced = null;
    }
  };
  const watch = () => { if (away && b.shown && idleId === undefined && synced) idleId = later(check); };
  const version = () => versionKey(b.doc.frontiers());
  const record = (state: EditorState) => {
    const s = loroSyncPluginKey.getState(state);
    synced = s && s.doc === b.doc ? { doc: state.doc, mapping: s.mapping, at: version() } : null;
    watch();
  };
  const current = (state: EditorState) => {
    const s = loroSyncPluginKey.getState(state);
    return !pending && !!s && !!synced && s.doc === b.doc && synced.doc === state.doc && synced.mapping === s.mapping && synced.at === version() && !hasLeafMarks(state.doc);
  };
  const holds: Synced = {
    holds: (doc, mapping, at) => !pending && !b.whole && !!synced && synced.doc === doc && synced.mapping === mapping && synced.at === at,
    set: (doc, mapping, at) => { synced = { doc, mapping, at }; },
    top: (mapping) => (!pending && !b.whole && synced && synced.mapping === mapping && synced.at === version() ? synced.doc : null),
  };
  /**
   * A local edit that changed one top-level child (a key typed, a word formatted) written into Loro alone. The binding
   * walks the whole doc for it, asking Loro for each top-level child up to the changed one from both ends: 17 ms a key on
   * a 16,000-paragraph doc. Its walk ends up writing just this child, the same way, when Loro is provably `synced.doc`
   * (Loro's version unmoved since, the same node map, as many children, the same doc attrs) and only that child differs;
   * anything else (Enter, a paste, a block deleted, two paragraphs formatted, a doc that isn't provably Loro's) is left to
   * the walk, as is everything while undoing. More than one child would be a commit each, so an undo step each.
   */
  const writeOne = (s: { doc: LoroDoc; mapping: LoroNodeMapping }, doc: PMNode): boolean => {
    if (pending || b.whole || !synced || s.doc !== b.doc || synced.mapping !== s.mapping || synced.at !== version()) return false;
    const was = synced.doc;
    if (was.childCount !== doc.childCount || !was.sameMarkup(doc)) return false;
    let i = 0, end = doc.childCount;
    while (i < end && was.child(i) === doc.child(i)) i++;
    while (end > i && was.child(end - 1) === doc.child(end - 1)) end--;
    if (end - i > 1) return false;
    const root = (b.doc as LoroDocType).getMap('doc') as unknown as LoroMap;
    if (end > i) {
      const kids = root.get('children');
      if (!(kids instanceof LoroList) || kids.length !== doc.childCount) return false;
      const c = kids.get(i);
      if (!(c instanceof LoroMap) || s.mapping.get(c.id) !== was.child(i) || c.get('nodeName') !== doc.child(i).type.name) return false;
      const write = () => updateLoroToPmState(b.doc as LoroDocType, s.mapping, { doc: doc.child(i) } as EditorState, c.id);
      let texts: Known | null = null;
      try { texts = b.allReads ? null : changedTexts(c, was.child(i), doc.child(i), s.mapping); } catch { /* every read to Loro, as before */ }
      if (texts) known(texts, s.mapping, write); else write();
    }
    s.mapping.set(root.id, doc); // as the walk leaves it (a caret right in the doc, between blocks, is looked up by it)
    return true;
  };
  let quick: EditorView | null = null; // the view whose doc went in current: the binding's attach is skipped for it
  const syncView = sync.spec.view!, syncState = sync.spec.state!;
  const wrapped = new Plugin({
    ...sync.spec,
    state: {
      ...syncState,
      apply: (tr, value, old, state) => {
        if ((tr.getMeta(loroSyncPluginKey) as { type?: string } | undefined)?.type === 'doc-changed' && !loroUndoPluginKey.getState(old)?.isUndoing.current && writeOne(value, state.doc)) {
          value.changedBy = 'local'; // as the binding sets it
          return value;
        }
        return syncState.apply.call(sync, tr, value, old, state);
      },
    },
    view: (view) => (quick = current(view.state) ? view : null) ? {} : syncView.call(sync, view),
  });
  const plugin = new Plugin({
    key: ATTACHED,
    filterTransaction: (tr) => ready || !tr.docChanged || !!tr.getMeta(loroSyncPluginKey),
    state: {
      init: () => holds,
      // the binding has just written this state's doc into Loro (it skips that while undoing: Loro's undo leads)
      apply: (tr, value, old, state) => {
        const undoing = !!loroUndoPluginKey.getState(old)?.isUndoing.current;
        if ((tr.getMeta(loroSyncPluginKey) as { type?: string } | undefined)?.type === 'doc-changed' && !undoing) { pending = false; record(state); }
        // an edit made then (a key typed in the undo's tick); not the undo's own change, nor what a plugin appends to it
        else if (undoing && tr.docChanged && !tr.getMeta(loroSyncPluginKey) && !tr.getMeta('appendedTransaction')) pending = true;
        return value;
      },
    },
    view(view) {
      ready = false;
      away = null;
      stop();
      // the binding's attach gives it a new node map: until then the state's map is the stale one it came in with
      let mapped: unknown = loroSyncPluginKey.getState(view.state)?.mapping, sub: (() => void) | null = null, last = view.state;
      let redraw: ReturnType<typeof setTimeout> | undefined; // a tab switch keeps the view: the timeout must go with this doc
      let flush: ReturnType<typeof setTimeout> | undefined;
      // the pending edit written once the binding's undo is over, as its write on the next edit would write it
      const write = () => {
        flush = undefined;
        if (!pending || view.isDestroyed || !ready) return;
        if (loroUndoPluginKey.getState(view.state)?.isUndoing.current) { flush = setTimeout(write, 0); return; }
        const s = loroSyncPluginKey.getState(view.state);
        if (!s || s.doc !== b.doc) return;
        updateLoroToPmState(b.doc as LoroDocType, s.mapping, view.state);
        pending = false;
        record(view.state);
      };
      const attach = () => {
        // the binding's own listener goes, and Falcon's takes its place (listen, below)
        sub?.();
        sub = listen(view, b, (state) => { if (!pending) record(state); });
        ready = true;
      };
      if (quick === view) {
        quick = null;
        attach();
        b.shown?.(true, null);
        // the others' carets drawn again (they moved, or left, while the tab was away: the plugin wasn't listening), and
        // this peer's own sent again, as the binding's attach did by dispatching
        redraw = setTimeout(() => { if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(CARETS, { presenceUpdated: true })); }, 0);
      }
      return {
        update: () => {
          last = view.state;
          if (pending && flush === undefined) flush = setTimeout(write, 0);
          const s = loroSyncPluginKey.getState(view.state);
          if (!s || s.doc !== b.doc || s.mapping === mapped) return;
          mapped = s.mapping;
          (s.docSubscription as (() => void) | null | undefined)?.();
          attach();
          updateLoroToPmState(b.doc as LoroDocType, s.mapping, view.state);
          pending = false;
          record(view.state);
          b.shown?.(true, null);
        },
        // view.state is the incoming doc by now: everything here comes from what update saw
        destroy: () => {
          clearTimeout(redraw);
          clearTimeout(flush);
          flush = undefined;
          sub?.();
          sub = null;
          b.presence.setLocal({}); // not in an editor: no caret to show the others
          b.shown?.(false, last);
          ready = !!b.shown;
          away = view;
          watch();
        },
      };
    },
  });
  return [wrapped, plugin];
}

/** The replace that brings `state` up to Loro after a change that came in (or an undo), or null for one that didn't. */
function remoteTr(state: EditorState, b: Binding, event: LoroEventBatch): Transaction | null {
  if (event.by === 'local' && event.origin !== 'undo') return null;
  const s = loroSyncPluginKey.getState(state);
  if (!s || s.doc !== b.doc) return null;
  const narrow = remoteChildren(state, b, s.mapping, event);
  if (narrow) return narrow;
  for (const e of event.events) {
    for (let c: Container | undefined = b.doc.getContainerById(e.target); c; c = c.parent()) s.mapping.delete(c.id);
  }
  const node = build(b, s.mapping);
  if (!node) return null; // nothing Falcon can show came of it: the doc stays as it is
  return state.tr.replace(0, state.doc.content.size, new Slice(Fragment.from(node), 0, 0)).setMeta(loroSyncPluginKey, { type: 'non-local-updates' }).setMeta('remoteReferences', node.attrs.references);
}

/** What `attached` knows of the doc Loro last matched (see its `synced`), as the live state's ATTACHED plugin state. */
type Synced = {
  /** Whether Loro was exactly `doc`, with `mapping` pointing its top-level containers at doc's children, at version `at` */
  holds(doc: PMNode, mapping: unknown, at: string): boolean;
  /** Loro is `doc` at version `at` (a change's own end: anything after it makes the record stale), its top-level containers mapped to doc's children */
  set(doc: PMNode, mapping: unknown, at: string): void;
  /** The doc whose children are what `mapping` has for Loro's top-level children now, in order, if that's provable */
  top(mapping: unknown): PMNode | null;
};
/** A Loro version as a string to compare: the same frontiers in any order give the same one. */
const versionKey = (f: readonly { peer: string; counter: number }[]) => f.map((x) => `${x.peer}:${x.counter}`).sort().join();
/** A remote change's replace already narrowed (remoteChildren): narrowLoroReplace leaves it as it is. */
const NARROWED = 'falcon-live-narrowed';

/**
 * A change that came in (or an undo) inside top-level children only, as typing and formatting are: just those children
 * rebuilt from Loro, and the replace narrowed as narrowLoroReplace would narrow the whole one. The whole rebuild reads
 * every top-level child out of Loro (16,000 of them on a big doc, 19 ms a key), then narrowLoroReplace walks them all to
 * find the one that changed. Only when Loro was provably `state.doc` just before the change (attached's `synced`) and
 * what came in needs no repair; a change to the doc's own list of children or its attrs, anything that can't be rebuilt
 * or needs repairing, and a doc that isn't provably Loro's take the whole rebuild (null). Loro then is the doc built here,
 * so the binding's write-back after it diffs to the changed children (writeOne) instead of walking the whole doc.
 */
function remoteChildren(state: EditorState, b: Binding, mapping: LoroNodeMapping, event: LoroEventBatch): Transaction | null {
  const synced = ATTACHED.getState(state) as Synced | undefined;
  if (!event.events.length || !synced?.holds(state.doc, mapping, versionKey(event.from))) return null;
  const links = state.doc.attrs.references;
  if (!Array.isArray(links)) return null;
  const kids = ((b.doc as LoroDocType).getMap('doc') as unknown as LoroMap).get('children');
  if (!(kids instanceof LoroList) || kids.length !== state.doc.childCount) return null;
  const at = new Map<number, LoroMap>(), gone: ContainerID[] = [];
  for (const e of event.events) {
    const [r, k, j] = e.path;
    if (r !== 'doc' || k !== 'children' || typeof j !== 'number' || j < 0 || j >= kids.length) return null;
    let c = at.get(j);
    if (!c) {
      const kid = kids.get(j);
      if (!(kid instanceof LoroMap) || mapping.get(kid.id) !== state.doc.child(j)) return null;
      at.set(j, c = kid);
    }
    // the changed container and those above it, up to this child: their nodes are rebuilt
    let x: Container | undefined = b.doc.getContainerById(e.target);
    for (; x && x.id !== c.id; x = x.parent()) gone.push(x.id);
    if (!x) return null;
  }
  for (const id of gone) mapping.delete(id);
  const order = [...at.keys()].sort((x, y) => x - y);
  let content = state.doc.content;
  for (const j of order) {
    mapping.delete(at.get(j)!.id);
    let n: unknown;
    try { n = createNodeFromLoroObj(schema, at.get(j)! as unknown as Parameters<typeof createNodeFromLoroObj>[1], mapping); } catch { return null; }
    if (!(n instanceof PMNode) || n.isInline || repairNode(n) !== n) return null;
    content = content.replaceChild(j, n);
  }
  const doc = state.doc.copy(content);
  if (links.length && validReferences(doc, links).length !== links.length) return null;
  // the runs of changed children, as position ranges before and after (gaps, for the whole rebuild)
  const runs: Run[] = [];
  let posA = 0, posB = 0, next = 0;
  for (const j of order) {
    for (; next < j; next++) { posA += state.doc.child(next).nodeSize; posB += doc.child(next).nodeSize; }
    const last = runs[runs.length - 1];
    const a1 = posA + state.doc.child(j).nodeSize, b1 = posB + doc.child(j).nodeSize;
    if (last && last.a1 === posA) { last.a1 = a1; last.b1 = b1; } else runs.push({ a0: posA, a1, b0: posB, b1 });
    posA = a1; posB = b1; next = j + 1;
  }
  const tr = replaceRuns(state, doc, runs, { type: 'non-local-updates' });
  if (!tr) return null;
  synced.set(doc, mapping, versionKey(event.to));
  mapping.set(((b.doc as LoroDocType).getMap('doc') as unknown as LoroMap).id, doc);
  return tr.setMeta(NARROWED, true);
}

/** A put-away tab's state brought up to Loro after a remote change (see Binding.shown), or null when nothing changed. */
export function applyRemote(state: EditorState, b: Binding, event: LoroEventBatch): EditorState | null {
  const tr = remoteTr(state, b, event);
  if (!tr) return null;
  repaired = false;
  const next = state.apply(narrowLoroReplace(state, tr));
  wroteBack(next, b);
  return next;
}

/**
 * Remote changes (and undo) into the editor, in the binding's place, telling `synced` once the doc is Loro's. It does what the binding's listener does (forget
 * the changed containers' nodes, rebuild the doc from Loro, replace it, which narrowLoroReplace narrows) but leaves the
 * caret to ProseMirror. The binding then also puts the caret back from Loro cursors, which it works out from the old
 * positions in the doc against Loro's text as the change has already left it: text typed ahead of the caret in the same
 * paragraph moved the caret a character or more off, so the next key landed early. Narrowed, ProseMirror maps the caret
 * through the change itself. (Undo still puts it back from the cursors the binding kept when the edit was made.)
 */
function listen(view: EditorView, b: Binding, synced: (state: EditorState) => void): () => void {
  return b.doc.subscribe((event) => {
    if (view.isDestroyed) return;
    const tr = remoteTr(view.state, b, event);
    if (!tr) return;
    repaired = false;
    const before = view.state;
    view.dispatch(tr);
    if (view.state === before) return; // turned away (a span an AI cite holds): the doc isn't Loro's, nothing to write back
    const wrote = wroteBack(view.state, b);
    // the doc is Loro's now, repairs included, and the node map points at its nodes (the binding's write-back after the
    // change, or wroteBack, pointed it there); not after an undo, when the binding writes back nothing (a clash settled),
    // nor after a change that came to nothing here (the map keeps the nodes rebuilt from Loro: remoteChildren's doc stays)
    if ((wrote || view.state.doc !== before.doc) && !loroUndoPluginKey.getState(view.state)?.isUndoing.current) synced(view.state);
  });
}

/**
 * A repair the editor made to what came in goes back into Loro, so everyone (and anyone joining) gets it. When the
 * repaired doc differs from what the editor showed, the binding writes it anyway; when it's the same (a bad value set
 * over a good one), nothing else would. Every peer writes the same values, so they agree.
 */
function wroteBack(state: EditorState, b: Binding): boolean {
  if (!repaired) return false;
  repaired = false;
  const s = loroSyncPluginKey.getState(state);
  if (s) updateLoroToPmState(b.doc as LoroDocType, s.mapping, state);
  return !!s;
}

/**
 * The binding answers every remote change by replacing the whole doc with one it rebuilt (unchanged paragraphs are the
 * same objects). Applied as is, that maps every decoration, kept height and caret through a replace of everything. This
 * turns it into a replace of each run of top-level nodes that differs, narrowed again inside it; the doc is the same.
 */
export function narrowLoroReplace(state: EditorState, tr: Transaction): Transaction {
  const meta = tr.getMeta(loroSyncPluginKey) as { type?: string } | undefined;
  if (!meta || (meta.type !== 'non-local-updates' && meta.type !== 'update-state') || tr.steps.length !== 1 || tr.getMeta(NARROWED)) return tr;
  const a = state.doc;
  const known = new Map<PMNode, number>();
  a.forEach((n, _o, i) => { if (!known.has(n)) known.set(n, i); });
  const links = tr.getMeta('remoteReferences') ?? tr.doc.attrs.references;
  const b = repairDoc(tr.doc.type.create({ references: links }, tr.doc.content), known); // what came from Loro, made layable: the editor's own nodes are skipped
  return replaceRuns(state, b, gaps(a, b, known), meta) ?? syncTransaction(state, b, meta).replace(0, a.content.size, new Slice(b.content, 0, 0));
}

type Run = { a0: number; a1: number; b0: number; b1: number };
function syncTransaction(state: EditorState, b: PMNode, meta: { type?: string }) {
  const t = state.tr.setMeta(loroSyncPluginKey, meta).setMeta('addToHistory', false).setMeta('remoteReferences', true);
  if (!state.doc.sameMarkup(b)) t.setDocAttribute('references', b.attrs.references);
  return t;
}
/** `state`'s doc made into `b` by a replace of each run where they differ, narrowed again inside it; null if that misses. */
function replaceRuns(state: EditorState, b: PMNode, runs: Run[], meta: { type?: string }): Transaction | null {
  const a = state.doc, out = syncTransaction(state, b, meta);
  try {
    for (const g of runs.reverse()) { // from the end, so the positions of earlier ones still hold
      const fa = a.content.cut(g.a0, g.a1), fb = b.content.cut(g.b0, g.b1);
      const startA = fa.findDiffStart(fb, g.a0);
      if (startA === null) continue;
      const startB = startA - g.a0 + g.b0;
      let { a: endA, b: endB } = fa.findDiffEnd(fb, g.a1, g.b1)!;
      const overlap = Math.max(0, startA - endA, startB - endB);
      endA += overlap; endB += overlap;
      out.replace(startA, endA, b.slice(startB, endB));
    }
    if (out.doc.eq(b)) return out;
  } catch { /* fall through */ }
  return null;
}

/**
 * The runs of top-level nodes where `b` differs from `a`, as position ranges in each. Unchanged nodes are the very same
 * objects in both, so they anchor the runs: the longest increasing chain found greedily, which is every node when the
 * change is edits in place (a moved card shows as a run deleted in one place and one inserted in another).
 */
function gaps(a: PMNode, b: PMNode, at: Map<PMNode, number>): Run[] {
  const offA: number[] = [], offB: number[] = [];
  let pos = 0;
  a.forEach((n) => { offA.push(pos); pos += n.nodeSize; });
  offA.push(pos);
  pos = 0;
  b.forEach((n) => { offB.push(pos); pos += n.nodeSize; });
  offB.push(pos);
  const out: Run[] = [];
  let i = 0, j = 0; // the next unmatched node in each
  b.forEach((n, _o, jj) => {
    const ii = at.get(n);
    if (ii === undefined || ii < i) return;
    if (ii > i || jj > j) out.push({ a0: offA[i], a1: offA[ii], b0: offB[j], b1: offB[jj] });
    i = ii + 1; j = jj + 1;
  });
  if (i < a.childCount || j < b.childCount) out.push({ a0: offA[i], a1: offA[a.childCount], b0: offB[j], b1: offB[b.childCount] });
  return out;
}

/**
 * The binding's write of one changed paragraph (writeOne) reads each changed text out of Loro (toDelta) four times: three
 * only to test it equal to the editor's new runs (from the left, from the right, before writing it), then once for the
 * styles it writes. Loro keeps every style anchor a text ever had, and each read pays for all of them, so on a card cut
 * and recut for hours a typed letter paid for them four times. Those three tests are answered from the old runs here:
 * Loro holds the old paragraph (writeOne's proof), and changedTexts lets in only a new text that those tests are sure to
 * see differ from it, however Loro holds it (other words, or a mark added, dropped or changed), so they answer "not equal"
 * read or not. The read whose result becomes ops is always Loro's own: a text's old runs are served only until the
 * binding starts writing it (it sets the text's node map entry first), and nothing is served once anything changes a text
 * or commits (Loro calls subscribers, the undo manager among them, inside commit). Ops, undo steps and protocol are as before.
 */
type Known = Map<string, { nodes: unknown; runs: PMNode[] }>;
let serving = false;
function known(texts: Known, mapping: LoroNodeMapping, write: () => void) {
  if (serving) { write(); return; } // not expected: nothing runs inside the write but the binding
  type Fn = (this: unknown, ...a: unknown[]) => unknown;
  const T = LoroText.prototype as unknown as Record<string, Fn>, D = LoroDoc.prototype as unknown as Record<string, Fn>;
  const changes = ['insert', 'delete', 'applyDelta', 'mark', 'unmark', 'insertUtf8', 'deleteUtf8', 'splice', 'push', 'update', 'updateByLine'].filter((k) => typeof T[k] === 'function');
  // what was there before (a test's spy, say), put back as it was
  const was: Record<string, Fn> = { toDelta: T.toDelta, commit: D.commit, ...Object.fromEntries(changes.map((k) => [k, T[k]])) };
  const close = () => { if (!serving) return; serving = false; T.toDelta = was.toDelta; D.commit = was.commit; for (const k of changes) T[k] = was[k]; };
  serving = true;
  T.toDelta = function (this: unknown) {
    const id = (this as LoroText).id, k = texts.get(id);
    if (!k || mapping.get(id) !== k.nodes) return was.toDelta.call(this);
    return k.runs.map((n) => ({ insert: n.text!, attributes: Object.fromEntries(n.marks.map((m) => [m.type.name, { ...m.attrs }])) }));
  };
  D.commit = function (this: unknown, ...a: unknown[]) { close(); return was.commit.apply(this, a); };
  for (const k of changes) T[k] = function (this: unknown, ...a: unknown[]) { close(); return was[k].apply(this, a); };
  try { write(); } finally { close(); }
}
/**
 * The texts that changed in a paragraph that otherwise kept its shape (the same pictures and footnotes in the same places),
 * with the old runs Loro holds for each, or null to leave every read to Loro. Each must be sure to read as changed to the
 * binding: its node map entry is the old runs (else it may find the new runs equal to that and never write the text), Loro
 * has as much text, and the new runs differ in a way the binding's equality test always sees. An unchanged text is left to
 * Loro: Loro may hand back runs split where ProseMirror's are joined, and the binding's answer for it depends on that.
 */
function changedTexts(c: LoroMap, was: PMNode, now: PMNode, mapping: LoroNodeMapping): Known | null {
  // the paragraph as the binding splits it into Loro children: runs of text, and the nodes between them
  const split = (p: PMNode) => { const out: (PMNode | PMNode[])[] = []; let cur: PMNode[] | null = null; p.forEach((n) => { if (n.isText) { if (!cur) out.push(cur = []); cur.push(n); } else { cur = null; out.push(n); } }); return out; };
  const a = split(was), b = split(now), kids = c.get('children');
  if (!(kids instanceof LoroList) || kids.length !== a.length || a.length !== b.length) return null;
  const texts: Known = new Map();
  for (let k = 0; k < a.length; k++) {
    const x = a[k], y = b[k];
    if (!Array.isArray(x) || !Array.isArray(y)) { if (x !== y) return null; continue; }
    if (x.length === y.length && x.every((n, j) => n.eq(y[j]))) continue;
    const t = kids.get(k), nodes = t instanceof LoroText ? mapping.get(t.id) : undefined;
    const text = x.map((n) => n.text).join('');
    if (!(t instanceof LoroText) || !Array.isArray(nodes) || nodes.length !== x.length || !nodes.every((n: PMNode, j) => n.eq(x[j])) || t.length !== text.length || !differs(x, text, y)) return null;
    texts.set(t.id, { nodes, runs: x });
  }
  return texts.size ? texts : null;
}
/** Whether runs `y` read as different from runs `x` (whose text is `text`) to the binding's equality test, however Loro holds `x`. */
function differs(x: PMNode[], text: string, y: PMNode[]): boolean {
  if (y.map((n) => n.text).join('') !== text) return true;
  // the same words: walk both, a stretch with the same marks on each side at a time
  for (let i = 0, j = 0, ui = 0, uj = 0; i < x.length && j < y.length;) {
    if (marksDiffer(x[i].marks, y[j].marks)) return true;
    const n = Math.min(x[i].text!.length - ui, y[j].text!.length - uj);
    ui += n; uj += n;
    if (ui === x[i].text!.length) { i++; ui = 0; }
    if (uj === y[j].text!.length) { j++; uj = 0; }
  }
  return false;
}
/**
 * Whether two sets of marks on the same text certainly differ to the binding (eqLoroTextNodes: one Loro attribute per mark
 * type, attrs compared leaving out null ones): a mark type on one side only, or an attr with two different plain values.
 */
function marksDiffer(m: readonly Mark[], n: readonly Mark[]): boolean {
  const a = new Set(m.map((k) => k.type)), b = new Set(n.map((k) => k.type));
  if (a.size !== m.length || b.size !== n.length) return false; // a mark type twice: Loro keeps one of them
  if (a.size !== b.size || [...a].some((k) => !b.has(k))) return true;
  return m.some((k) => {
    const o = n.find((q) => q.type === k.type)!;
    return Object.keys(k.attrs).some((key) => { const u = k.attrs[key], v = o.attrs[key]; return u != null && v != null && typeof u !== 'object' && typeof v !== 'object' && u !== v; });
  });
}

/** This peer's own change count in the live doc `state` is bound to (see liveHooks.mine). */
function mine(state: EditorState): number | undefined {
  const d = loroSyncPluginKey.getState(state)?.doc as LoroDoc | undefined;
  return d ? d.oplogVersion().get(d.peerId) ?? 0 : undefined;
}

Object.assign(liveHooks, { undo, redo, narrow: narrowLoroReplace, mine });
