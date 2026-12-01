import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { baseKeymap } from 'prosemirror-commands';
import { history } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { DOMSerializer, Fragment } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { falconKeymap } from '../editor/keymap';
import { keyText } from '../editor/keybinds';
import { schema } from '../editor/schema';
import type { AddRequest } from '../editor/quick-cards/commands';
import { qcPrefix } from '../editor/quick-cards/match';
import { addCard, cardContent, cardText, deleteCards, keyNote, loadCards, makeKey, onCards, saveCards, updateCard, type QuickCard } from '../editor/quick-cards/store';
import { exportFile, readImport } from '../editor/quick-cards/transfer';
import { SvgIcon } from './icons';
import './quick-cards.css';

const tagList = (s: string) => [...new Set(s.split(',').map((t) => t.trim()).filter(Boolean))];
/** A card's paragraphs drawn the way the page draws them, not editable. */
function Paper({ content, className = '' }: { content: Fragment | null; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (ref.current) ref.current.replaceChildren(content ? DOMSerializer.fromSchema(schema).serializeFragment(content) : ''); }, [content]);
  return <div className={`qc-paper ${className}`}><div ref={ref} className="ProseMirror qc-doc" /></div>;
}

/** Add quick card: name, shortcut, tags, and the captured paragraphs. Nothing is kept until Add. */
export function AddQuickCard(props: { req: AddRequest | null; source: string; onClose: () => void; flash: (m: string) => void }) {
  // a fresh form for each request, filled in from its first render
  return props.req ? <AddForm {...props} req={props.req} /> : null;
}

function AddForm({ req, source, onClose, flash }: { req: AddRequest; source: string; onClose: () => void; flash: (m: string) => void }) {
  const [name, setName] = useState(req.name);
  const [key, setKey] = useState(() => makeKey(req.name, qcPrefix(), loadCards()));
  const [tags, setTags] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameRef.current?.select();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);
  const content = useMemo(() => cardContent(req), [req]);
  const note = keyNote(key, loadCards(), qcPrefix());
  const add = () => {
    if (note?.bad) return;
    const card = addCard({ name: name.trim() || req.name || 'Untitled', key: key.trim(), tags: tagList(tags), content: req.content, source });
    if (!card) return; // the app already said why
    onClose();
    flash(`Added. Type ${card.key} then space to drop it in.`);
  };
  return (
    <div className="cf-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cf qca" role="dialog" aria-modal="true" aria-labelledby="qca-t" data-own-esc
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); add(); } }}>
        <h2 id="qca-t">Add quick card</h2>
        <div className="qc-fields">
          <label htmlFor="qca-name">Name</label>
          <input id="qca-name" ref={nameRef} className="st-text" spellCheck={false} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          <label htmlFor="qca-key">Shortcut</label>
          <input id="qca-key" className="st-text qc-mono" spellCheck={false} maxLength={40} value={key} onChange={(e) => setKey(e.target.value)} />
          <small className="qc-why" data-bad={note?.bad || undefined} role="status">{note?.text ?? `Type ${key.trim()} then space anywhere to drop it in.`}</small>
          <label htmlFor="qca-tags">Tags</label>
          <input id="qca-tags" className="st-text" spellCheck={false} maxLength={200} placeholder="aff, impact" value={tags} onChange={(e) => setTags(e.target.value)} />
        </div>
        <Paper content={content} className="qc-mini" />
        <div className="cf-btns">
          <button onClick={onClose}>Cancel</button>
          <button className="pe-save" disabled={!!note?.bad} onClick={add}>Add</button>
        </div>
      </div>
    </div>
  );
}

/** A small editor for a card's content: Falcon's schema and its formatting keys, nothing else of the page's. */
function CardEditor({ card, onDirty, viewRef }: { card: QuickCard; onDirty: (d: boolean) => void; viewRef: React.MutableRefObject<EditorView | null> }) {
  const mount = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const f = cardContent(card) ?? Fragment.from(schema.node('paragraph'));
    const start = schema.node('doc', null, f);
    const view = new EditorView(mount.current!, {
      state: EditorState.create({ doc: start, plugins: [falconKeymap(), keymap(baseKeymap), history()] }),
      attributes: { class: 'qc-doc', 'aria-label': 'Content' },
      dispatchTransaction(tr) { view.updateState(view.state.apply(tr)); onDirty(!view.state.doc.eq(start)); },
    });
    viewRef.current = view;
    return () => { view.destroy(); viewRef.current = null; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, card.updatedAt]);
  return <div className="qc-paper qc-edit" ref={mount} />;
}

type Sort = 'updated' | 'name' | 'source';
const SORTS: [Sort, string][] = [['updated', 'Recently updated'], ['name', 'Name'], ['source', 'Source']];

function download(cards: QuickCard[], name: string) {
  const blob = new Blob([JSON.stringify(exportFile(cards), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/**
 * Manage quick cards: the list on the left (filter, sort, check some to export or delete them), the picked card on the
 * right (name, shortcut, tags, and its content to edit). Import reads Falcon's export or CardMirror's.
 */
export function QuickCardsManager({ open, onClose, flash }: { open: boolean; onClose: () => void; flash: (m: string) => void }) {
  const [cards, setCards] = useState<QuickCard[]>(loadCards);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<Sort>('updated');
  const [picked, setPicked] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState({ name: '', key: '', tags: '' });
  const [dirty, setDirty] = useState(false); // the content was edited
  const [armed, setArmed] = useState(false); // Delete clicked once: it takes two
  const [bulkArmed, setBulkArmed] = useState(false); // the same for the checked cards' Delete
  const viewRef = useRef<EditorView | null>(null);
  const closeRef = useRef(onClose);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const sync = () => setCards(loadCards());
    sync();
    setFilter(''); setChecked(new Set()); setArmed(false); setBulkArmed(false);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.qca')) { e.preventDefault(); e.stopPropagation(); closeRef.current(); } };
    addEventListener('keydown', onKey);
    const off = onCards(sync);
    return () => { removeEventListener('keydown', onKey); off(); };
  }, [open, onClose]);

  const card = cards.find((c) => c.id === picked) ?? null;
  // the fields follow the picked card (and its saved version)
  useEffect(() => {
    if (card) setDraft({ name: card.name, key: card.key, tags: card.tags.join(', ') });
    setDirty(false); setArmed(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card?.id, card?.updatedAt]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const hit = (c: QuickCard) => !q || [c.name, c.key, c.source, c.tags.join(' ')].some((s) => s.toLowerCase().includes(q)) || cardText(c).toLowerCase().includes(q);
    const by: Record<Sort, (a: QuickCard, b: QuickCard) => number> = {
      updated: (a, b) => b.updatedAt - a.updatedAt,
      name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
      source: (a, b) => (a.source || '￿').localeCompare(b.source || '￿') || a.name.localeCompare(b.name),
    };
    return cards.filter(hit).sort(by[sort]);
  }, [cards, filter, sort]);
  // something is always picked while there are cards to show
  useEffect(() => { if (open && (!picked || !cards.some((c) => c.id === picked)) && shown.length) setPicked(shown[0].id); }, [open, picked, cards, shown]);

  if (!open) return null;
  const note = card ? keyNote(draft.key, cards, qcPrefix(), card.id) : null;
  const changed = !!card && (dirty || draft.name.trim() !== card.name || draft.key.trim() !== card.key || tagList(draft.tags).join(',') !== card.tags.join(','));
  const save = () => {
    if (!card || note?.bad) return false;
    const content = viewRef.current ? viewRef.current.state.doc.content.toJSON() as object[] : card.content;
    if (!updateCard(card.id, { name: draft.name.trim() || 'Untitled', key: draft.key.trim(), tags: tagList(draft.tags), content })) return false;
    flash(`Saved ${draft.name.trim() || 'Untitled'}`);
    return true;
  };
  // closing keeps what you changed when it can be kept (a refused shortcut stays open to fix)
  const close = () => { if (!changed || save()) onClose(); };
  closeRef.current = close;
  // picking another card keeps what you changed here when it can be kept
  const pick = (id: string) => { if (id === picked) return; if (changed && !save()) return; setPicked(id); };
  const remove = (ids: string[]) => { if (deleteCards(ids)) { setChecked((s) => new Set([...s].filter((id) => !ids.includes(id)))); setArmed(false); setBulkArmed(false); flash(ids.length === 1 ? 'Deleted 1 quick card' : `Deleted ${ids.length} quick cards`); } };
  const importFile = async (f: File) => {
    let r: ReturnType<typeof readImport>;
    try { r = readImport(await f.text(), loadCards(), qcPrefix()); } catch (e) { flash(`Couldn't read ${f.name}: ${(e as Error).message}`); return; }
    if (!r.ok) { flash(r.error); return; }
    if (!r.cards.length) { flash('That file has no quick cards Falcon can read.'); return; }
    if (!saveCards([...r.cards, ...loadCards()])) return;
    setPicked(r.cards[0].id);
    const n = r.cards.length;
    flash(`Imported ${n} quick ${n === 1 ? 'card' : 'cards'} from ${r.from}${r.skipped ? ` (${r.skipped} empty or unreadable left out)` : ''}.`);
  };
  const sel = cards.filter((c) => checked.has(c.id));
  const toggle = (id: string) => {
    setBulkArmed(false);
    setChecked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  };

  return (
    <div className="cf-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="qcm" role="dialog" aria-modal="true" aria-label="Quick cards" data-own-esc>
        <div className="qcm-side">
          <h2>Quick cards</h2>
          <div className="qcm-find">
            <input className="st-text" aria-label="Filter quick cards" placeholder="Filter" spellCheck={false} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <span className="st-sel">
              <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                {SORTS.map(([v, n]) => <option key={v} value={v}>{n}</option>)}
              </select>
              <SvgIcon name="chev" />
            </span>
          </div>
          <div className="qcm-list" role="listbox" aria-label="Quick cards list">
            {shown.map((c) => (
              <div key={c.id} className="qcm-row" role="option" aria-selected={c.id === picked} data-on={c.id === picked || undefined} onClick={() => pick(c.id)}>
                <input type="checkbox" aria-label={`Check ${c.name}`} checked={checked.has(c.id)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(c.id)} />
                <span className="qcm-txt">
                  <span className="qcm-nm">{c.name}</span>
                  <span className="qcm-sub">{c.source || 'Not from a saved file'}{c.tags.length ? ` · ${c.tags.join(', ')}` : ''}</span>
                </span>
                <span className="qcm-key">{c.key}</span>
              </div>
            ))}
            {!shown.length && <p className="qcm-none">{cards.length ? `Nothing matches “${filter.trim()}”.` : `No quick cards yet. Add one from the Card menu (${keyText('Mod-Shift-e')}), or import some.`}</p>}
          </div>
          {sel.length > 0 && (
            <div className="qcm-bulk">
              <span>{sel.length} checked</span>
              <button className="st-btn" onClick={() => download(sel, 'falcon-quick-cards.json')}>Export</button>
              <button className="st-btn" onClick={() => { if (bulkArmed) remove(sel.map((c) => c.id)); else setBulkArmed(true); }}>{bulkArmed ? 'Really delete?' : 'Delete'}</button>
            </div>
          )}
        </div>
        <div className="qcm-main">
          <div className="qcm-head">
            <button className="st-btn" onClick={() => fileRef.current?.click()}>Import…</button>
            <button className="st-btn" disabled={!cards.length} onClick={() => download(cards, 'falcon-quick-cards.json')}>Export all</button>
            <button className="sb-ico" aria-label="Close quick cards" title="Close (Esc)" onClick={close}><SvgIcon name="x" /></button>
            <input ref={fileRef} type="file" accept=".json,application/json" hidden aria-label="Quick cards file"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f).catch((err: Error) => flash(`Couldn't import ${f.name}: ${err.message}`)); }} />
          </div>
          {card ? (
            <div className="qcm-det" onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); } }}>
              <div className="qc-fields">
                <label htmlFor="qcm-name">Name</label>
                <input id="qcm-name" className="st-text" spellCheck={false} maxLength={120} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                <label htmlFor="qcm-key">Shortcut</label>
                <input id="qcm-key" className="st-text qc-mono" spellCheck={false} maxLength={40} value={draft.key} onChange={(e) => setDraft({ ...draft, key: e.target.value })} />
                <small className="qc-why" data-bad={note?.bad || undefined} role="status">{note?.text ?? `Type ${draft.key.trim()} then space to drop it in.`}</small>
                <label htmlFor="qcm-tags">Tags</label>
                <input id="qcm-tags" className="st-text" spellCheck={false} maxLength={200} placeholder="Add a tag" value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
              </div>
              <span className="qc-lab">Content</span>
              <CardEditor card={card} onDirty={setDirty} viewRef={viewRef} />
              <div className="cf-btns">
                <button className="qcm-del" onClick={() => { if (armed) remove([card.id]); else setArmed(true); }}>{armed ? 'Really delete?' : 'Delete'}</button>
                <button className="pe-save" disabled={!changed || !!note?.bad} onClick={save} title={`Save (${keyText('Mod-Enter')})`}>Save</button>
              </div>
            </div>
          ) : <p className="qcm-none">Pick a quick card to see it here.</p>}
        </div>
      </div>
    </div>
  );
}
