/**
 * Quick cards: cards and snippets you keep to drop into any file by typing their shortcut (the ghost, ghost.ts),
 * from the command center (q then a space), or from the manager. Kept in localStorage under one key, like templates,
 * outside the prefs: Restore defaults and Settings export leave them alone. A change in another window arrives
 * through the `storage` event.
 */
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { schema } from '../schema';
import { repairNode } from '../repair';

export type QuickCard = {
  id: string;
  name: string;
  /** the shortcut: one word, no whitespace, unique ignoring case */
  key: string;
  tags: string[];
  /** Falcon paragraphs as ProseMirror JSON */
  content: object[];
  /** the file it came from ('' when that file was never saved) */
  source: string;
  createdAt: number;
  updatedAt: number;
};

export const CARDS_KEY = 'falcon.qc.cards';
const EVENT = 'falcon-qc';
/** Sent with the reason when the cards couldn't be written (storage full or off), for the app to say so. */
export const QC_ERROR_EVENT = 'falcon-qc-error';

/** The card's paragraphs, repaired the way a live session's are (repair.ts), or null when nothing usable is in it. */
function parse(content: unknown): Fragment | null {
  if (!Array.isArray(content) || !content.length) return null;
  const nodes: PMNode[] = [];
  for (const j of content) {
    let n: PMNode | null;
    try { n = schema.nodeFromJSON(j); } catch { continue; } // unknown types, bad marks, nesting too deep: that block is left out
    if (n.isInline) n = n.isText ? schema.nodes.paragraph.create(null, n) : null;
    else n = repairNode(n, true);
    if (n) nodes.push(n);
  }
  if (!nodes.length) return null;
  try { const f = Fragment.from(nodes); schema.node('doc', null, f).check(); return f; } catch { return null; }
}
const parsed = new WeakMap<object, Fragment | null>();
/** The card's paragraphs, parsed once per card object (the ghost asks on every keystroke). */
export function cardContent(c: { content: unknown }): Fragment | null {
  if (parsed.has(c)) return parsed.get(c)!;
  const f = parse(c.content);
  parsed.set(c, f);
  return f;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
/** A stored or imported card made safe: right types, a key without whitespace, content that parses. Null when it can't be. */
export function cleanCard(v: unknown): QuickCard | null {
  const o = v as Partial<QuickCard> | null;
  const f = o && typeof o === 'object' && typeof o.id === 'string' ? parse(o.content) : null;
  if (!o || !f) return null;
  const now = Date.now();
  return {
    id: o.id as string, name: str(o.name).trim() || 'Untitled', key: str(o.key).replace(/\s+/g, ''),
    tags: Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim()) : [],
    content: f.toJSON() as object[], source: str(o.source), // what's kept is the repaired content
    createdAt: Number.isFinite(o.createdAt) ? o.createdAt! : now, updatedAt: Number.isFinite(o.updatedAt) ? o.updatedAt! : now,
  };
}

let cache: QuickCard[] | null = null;
/** Every quick card. Cached: the ghost reads this on each keystroke. */
export function loadCards(): QuickCard[] {
  if (cache) return cache;
  let raw: unknown = [];
  try { raw = JSON.parse((typeof localStorage === 'undefined' ? null : localStorage.getItem(CARDS_KEY)) ?? '[]'); } catch { /* cut off by a crash: start empty */ }
  cache = Array.isArray(raw) ? raw.map(cleanCard).filter((c): c is QuickCard => !!c) : [];
  return cache;
}

const changed = () => dispatchEvent(new Event(EVENT));
/** Write the whole list. False (and an error event) when storage refused it: the list stays as it was. */
export function saveCards(list: QuickCard[]): boolean {
  try { localStorage.setItem(CARDS_KEY, JSON.stringify(list)); } catch (e) {
    const full = (e as DOMException)?.name === 'QuotaExceededError';
    dispatchEvent(new CustomEvent(QC_ERROR_EVENT, { detail: full ? "Quick cards are full: storage has no room. Delete some, or export them first." : "Couldn't save quick cards: storage is turned off." }));
    return false;
  }
  cache = list;
  changed();
  return true;
}

/** Run `f` whenever the cards change, here or in another window. Returns an unsubscribe. */
export function onCards(f: () => void): () => void {
  addEventListener(EVENT, f);
  return () => removeEventListener(EVENT, f);
}
if (typeof addEventListener === 'function') addEventListener('storage', (e) => { if (e.key === null || e.key === CARDS_KEY) { cache = null; changed(); } });

export const newId = () => `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Add a card (newest first). False when it couldn't be saved. */
export function addCard(c: Omit<QuickCard, 'id' | 'createdAt' | 'updatedAt'>): QuickCard | null {
  const now = Date.now();
  const card: QuickCard = { ...c, id: newId(), createdAt: now, updatedAt: now };
  return saveCards([card, ...loadCards()]) ? card : null;
}
export function updateCard(id: string, change: Partial<Pick<QuickCard, 'name' | 'key' | 'tags' | 'content'>>): boolean {
  return saveCards(loadCards().map((c) => (c.id === id ? { ...c, ...change, updatedAt: Date.now() } : c)));
}
export function deleteCards(ids: Iterable<string>): boolean {
  const gone = new Set(ids);
  return saveCards(loadCards().filter((c) => !gone.has(c.id)));
}

// ---------- shortcuts ----------

const lc = (s: string) => s.toLowerCase();
/** Why `key` can't be a shortcut (bad: true), or a note about it; null when there's nothing to say. */
export function keyNote(key: string, cards: QuickCard[], prefix: string, editing?: string): { text: string; bad: boolean } | null {
  const k = key.trim();
  if (!k) return { text: 'A shortcut is one word.', bad: true };
  if (/\s/.test(k)) return { text: 'No spaces: space is what expands it.', bad: true };
  const others = cards.filter((c) => c.id !== editing);
  const dup = others.find((c) => lc(c.key) === lc(k));
  if (dup) return { text: `${dup.name} already uses ${dup.key}.`, bad: true };
  const near = others.find((c) => c.key && (lc(c.key).startsWith(lc(k)) || lc(k).startsWith(lc(c.key))));
  if (near) return { text: `Fine next to ${near.key}: the whole word plus space picks which.`, bad: false };
  if (!k.startsWith(prefix)) return { text: `Doesn't start with ${prefix}, so no ghost shows, but ${k} then space still drops it in.`, bad: false };
  return null;
}

const FILLER = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'is', 'are', 'at', 'for', 'now', 'vs', 'xxx', 'xx', 'tbd', 'todo', 'insert', 'placeholder']);
/** The words of a name worth a shortcut: letters and digits, lowercased, minus filler and placeholders (XXX). */
export function keyWords(name: string): string[] {
  return (lc(name).match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !FILLER.has(w) && !/^x+$/.test(w));
}
/** A shortcut made from a name: prefix + its first meaningful word, adding the next words (then a number) until it's unique. */
export function makeKey(name: string, prefix: string, cards: { key: string }[]): string {
  const taken = new Set(cards.map((c) => lc(c.key)));
  const ws = keyWords(name);
  if (!ws.length) ws.push('card');
  let k = prefix + ws[0];
  for (let i = 1; i < ws.length && taken.has(lc(k)); i++) k += ws[i];
  if (!taken.has(lc(k))) return k;
  for (let n = 2; ; n++) if (!taken.has(lc(`${k}${n}`))) return `${k}${n}`;
}

/** All the text of a card, for search. */
export function cardText(c: QuickCard): string {
  const f = cardContent(c);
  const out: string[] = [];
  f?.forEach((n: PMNode) => out.push(n.textContent));
  return out.join('\n');
}
