/**
 * Quick cards in and out: Falcon's own export, and CardMirror's quick-cards export
 * ({ version: 1, cards: [{ name, tags, contentJson, sourceName }] }, contentJson being a ProseMirror slice of
 * CardMirror's schema). CardMirror's nodes become Falcon's paragraph styles and its marks Falcon's marks;
 * anything Falcon has no match for becomes plain text in a normal paragraph.
 */
import { Mark } from 'prosemirror-model';
import { HIGHLIGHTS, schema, type ParaStyle } from '../schema';
import { cleanCard, makeKey, newId, type QuickCard } from './store';

export type QuickCardsFile = { app: 'Falcon'; kind: 'quick-cards'; version: 1; cards: QuickCard[] };
export const exportFile = (cards: QuickCard[]): QuickCardsFile => ({ app: 'Falcon', kind: 'quick-cards', version: 1, cards });

type J = { type?: string; text?: string; attrs?: Record<string, unknown>; marks?: J[]; content?: J[] };

// CardMirror's heading and paragraph nodes, and the Falcon style each one is
const STYLE: Record<string, ParaStyle> = {
  pocket: 'pocket', hat: 'hat', block: 'block', tag: 'tag', analytic: 'analytic', undertag: 'undertag',
  cite_paragraph: 'normal', card_body: 'normal', paragraph: 'normal',
};
/** How deep CardMirror's containers go (a card in a table cell is 5): past this, a file is broken or built to hang us. */
const MAX_DEPTH = 32;
const hex = (v: unknown) => (typeof v === 'string' && /^#?[0-9a-f]{6}$/i.test(v) ? `#${v.replace('#', '').toUpperCase()}` : null);

/** One CardMirror mark as Falcon's, or null when Falcon has none like it. */
function markOf(m: J): J | null {
  const a = m.attrs ?? {};
  switch (m.type) {
    case 'cite_mark': return { type: 'cite' };
    case 'underline_mark': case 'underline_direct': return { type: 'underline' };
    case 'emphasis_mark': return { type: 'emphasis' };
    case 'bold': return { type: 'bold' };
    case 'bold_off': return { type: 'unbold' };
    case 'italic': return { type: 'italic' };
    case 'strikethrough': return { type: 'strike' };
    case 'superscript': return { type: 'sup' };
    case 'subscript': return { type: 'sub' };
    case 'link': return typeof a.href === 'string' && a.href ? { type: 'link', attrs: { href: a.href } } : null;
    case 'highlight': return typeof a.color === 'string' && Object.hasOwn(HIGHLIGHTS, a.color) ? { type: 'highlight', attrs: { color: a.color } } : null;
    case 'shading': { const c = hex(a.color); return c ? { type: 'shading', attrs: { color: c } } : null; }
    case 'font_color': { const c = hex(a.color); return c && c !== '#000000' ? { type: 'color', attrs: { color: c } } : null; }
    case 'font_size': {
      // half points, as Word keeps them; Word takes 1 to 1638 pt
      const pt = Number(a.halfPoints) / 2;
      return pt >= 1 && pt <= 1638 ? { type: 'size', attrs: { pt } } : null;
    }
    default: return null;
  }
}

/** A paragraph's inline content: text with Falcon's marks, line breaks kept; pictures and the rest dropped. */
function inline(nodes: unknown, depth = 0): J[] {
  const out: J[] = [];
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return out;
  for (const n of nodes as J[]) {
    if (!n || typeof n !== 'object') continue;
    if (n.type === 'text' && typeof n.text === 'string' && n.text) {
      // in Falcon's order, one of each (underline and emphasis replace each other)
      let set = Mark.none;
      for (const m of (Array.isArray(n.marks) ? n.marks : []).map((x) => (x && typeof x === 'object' ? markOf(x) : null))) if (m) set = schema.mark(m.type!, m.attrs).addToSet(set);
      out.push(set.length ? { type: 'text', text: n.text, marks: set.map((m) => m.toJSON()) } : { type: 'text', text: n.text });
    } else if (n.type === 'hard_break') out.push({ type: 'hard_break' });
    else if (n.content) out.push(...inline(n.content, depth + 1));
  }
  return out;
}

/** CardMirror's indent is in twentieths of a point; Falcon's in half-inch steps, 0 to 8. */
const indentOf = (v: unknown) => Math.max(0, Math.min(8, Math.round((Number(v) || 0) / 720)));

/** CardMirror blocks as Falcon paragraphs: containers (card, analytic unit, tables) open up into their paragraphs. */
function paragraphs(nodes: unknown, depth = 0): J[] {
  const out: J[] = [];
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return out;
  for (const n of nodes as J[]) {
    if (!n || typeof n !== 'object') continue;
    const kids = Array.isArray(n.content) ? n.content : [];
    const style = n.type ? STYLE[n.type] : undefined;
    // a known paragraph type, or an unknown one that holds text (it becomes a normal paragraph)
    if (style || kids.some((k) => k?.type === 'text' || k?.type === 'hard_break')) {
      const p: J = { type: 'paragraph', attrs: { style: style ?? 'normal', indent: indentOf(n.attrs && typeof n.attrs === 'object' ? n.attrs.indent : 0) } };
      const content = inline(kids);
      if (content.length) p.content = content;
      out.push(p);
    } else if (kids.length) out.push(...paragraphs(kids, depth + 1));
  }
  return out;
}

/** CardMirror's contentJson (an object, or its JSON text) as Falcon paragraph JSON, or null when nothing usable is in it. */
export function fromCardMirror(contentJson: unknown): object[] | null {
  let j = contentJson;
  if (typeof j === 'string') { try { j = JSON.parse(j); } catch { return null; } }
  const top = j && typeof j === 'object' ? (j as J).content : null;
  if (!Array.isArray(top)) return null;
  const paras = paragraphs(top);
  // the schema has the last word: anything that still won't build is dropped
  const ok = paras.filter((p) => { try { schema.nodeFromJSON(p).check(); return true; } catch { return false; } });
  return ok.length ? ok : null;
}

export type ImportResult = { ok: true; from: 'Falcon' | 'CardMirror'; cards: QuickCard[]; skipped: number } | { ok: false; error: string };

/**
 * Read an export file's text: Falcon's or CardMirror's. The cards come back new (fresh ids), each with a shortcut
 * of its own made from its name, unique among `existing` and each other; nothing is saved here.
 */
export function readImport(text: string, existing: QuickCard[], prefix: string): ImportResult {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return { ok: false, error: 'That file isn’t valid JSON.' }; }
  const o = data as { app?: unknown; kind?: unknown; cards?: unknown } | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.cards)) return { ok: false, error: 'That isn’t a quick cards file from Falcon or CardMirror.' };
  const falcon = o.app === 'Falcon';
  const taken: { key: string }[] = [...existing];
  const cards: QuickCard[] = [];
  let skipped = 0;
  const now = Date.now();
  for (const raw of o.cards as Record<string, unknown>[]) {
    // one broken card is left out, not the whole file
    let card: QuickCard | null = null;
    try { card = readOne(raw, falcon, now); } catch { card = null; }
    if (!card) { skipped++; continue; }
    // Falcon's own file keeps its shortcuts unless another card has it; everything else gets one from the name
    const own = falcon && typeof raw.key === 'string' ? raw.key.replace(/\s+/g, '') : '';
    card.key = own && !taken.some((t) => t.key.toLowerCase() === own.toLowerCase()) ? own : makeKey(card.name, prefix, taken);
    taken.push(card);
    cards.push(card);
  }
  return { ok: true, from: falcon ? 'Falcon' : 'CardMirror', cards, skipped };
}

function readOne(raw: Record<string, unknown>, falcon: boolean, now: number): QuickCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Untitled';
  // Falcon's content is checked and repaired by cleanCard, like a stored card's
  const content = falcon ? raw.content : fromCardMirror(raw.contentJson);
  if (!content) return null;
  return cleanCard({
    id: newId(), name, content, key: '',
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    source: typeof raw.source === 'string' ? raw.source : typeof raw.sourceName === 'string' ? raw.sourceName : '',
    createdAt: Number(raw.createdAt) || now, updatedAt: Number(raw.updatedAt) || now,
  });
}
