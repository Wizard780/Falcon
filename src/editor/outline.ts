import type { Node as PMNode } from 'prosemirror-model';
import { levelOf, type ParaStyle } from './schema';
import { norm } from './find';

export type OutlineItem = { pos: number; level: number; text: string; style: ParaStyle; cards: number; hasKids: boolean };

const outlineCache = new WeakMap<PMNode, OutlineItem[]>();
const docWordsCache = new WeakMap<PMNode, number>();
const paraWordsCache = new WeakMap<PMNode, number>();

/** Headings in document order, each with the number of cards (tags/analytics) under it. */
export function buildOutline(doc: PMNode): OutlineItem[] {
  const hit = outlineCache.get(doc);
  if (hit) return hit;
  const items: OutlineItem[] = [];
  const stack: OutlineItem[] = [];
  doc.forEach((node, pos) => {
    const style = node.attrs.style as ParaStyle;
    const level = levelOf(node);
    if (!level) return;
    const item: OutlineItem = { pos, level, text: node.textContent.trim(), style, cards: 0, hasKids: false };
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    for (const s of stack) {
      s.hasKids = true;
      if (level === 4) s.cards++;
    }
    stack.push(item);
    items.push(item);
  });
  outlineCache.set(doc, items);
  return items;
}

/** Index of the outline item that contains pos (the last heading at or before it). */
export function currentItem(items: OutlineItem[], pos: number): number {
  let lo = 0, hi = items.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].pos <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Words a reader would say: tags and analytics, cites, and highlighted body text (not pockets/hats/blocks). */
export function readWords(doc: PMNode): number {
  const hit = docWordsCache.get(doc);
  if (hit !== undefined) return hit;
  let n = 0;
  doc.forEach((para) => {
    let w = paraWordsCache.get(para);
    if (w === undefined) {
      // a table's highlighted and cited text is read too
      if (!para.isTextblock) {
        let tw = 0;
        para.descendants((p) => { if (p.isTextblock) tw += bodyWords(p); return !p.isTextblock; });
        w = tw;
      } else {
        const level = levelOf(para);
        if (level === 4) w = count(para.textContent);
        else if (level > 0) w = 0;
        else w = bodyWords(para);
      }
      paraWordsCache.set(para, w);
    }
    n += w;
  });
  docWordsCache.set(doc, n);
  return n;
}
function bodyWords(para: PMNode): number {
  let buf = '';
  para.forEach((t) => {
    const read = t.marks.some((m) => m.type.name === 'highlight' || m.type.name === 'cite');
    buf += read ? (t.text ?? '') : ' ';
  });
  return count(buf);
}
const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu;
function count(s: string): number {
  let n = 0;
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128) return (s.match(WORD_RE) ?? []).length;
    const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (inWord) {
      if (!alnum && c !== 39 && c !== 45 && c !== 46) inWord = false;
    } else if (alnum) {
      n++;
      inWord = true;
    }
  }
  return n;
}

/**
 * Outline search: the rows whose heading text contains the query, limited to one level when `level`
 * isn't 0. With `content`, a heading also matches when text under it does, and the hit goes to the
 * heading of the chosen level that holds it (with no level, the nearest heading). Case and curly
 * quotes don't matter. Row indices, in order.
 */
export function searchOutline(items: OutlineItem[], doc: PMNode, query: string, level: number, content: boolean): number[] {
  const q = norm(query);
  if (!q) return [];
  const hits = new Set<number>();
  items.forEach((it, i) => { if ((!level || it.level === level) && norm(it.text).includes(q)) hits.add(i); });
  if (content) {
    let h = -1;
    const stack: { i: number; lv: number }[] = [];
    doc.forEach((node) => {
      const lv = levelOf(node);
      if (lv) {
        if (++h >= items.length) return;
        while (stack.length && stack[stack.length - 1].lv >= lv) stack.pop();
        stack.push({ i: h, lv });
        if (!level || lv === level) return; // its own text was checked above
      }
      const t = level ? stack.find((s) => s.lv === level)?.i : stack[stack.length - 1]?.i;
      if (t !== undefined && !hits.has(t) && norm(node.textContent).includes(q)) hits.add(t);
    });
  }
  return [...hits].sort((a, b) => a - b);
}
