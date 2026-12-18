// The search Search cards had before its index (electron/card-search.cjs): every card read, every time. Kept only so the
// tests can check the index gives exactly what this gives.
const WORD = /[\p{L}\p{N}]/u;
function atStart(text, w) {
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) {
    if (i === 0) return true;
    let c = text.charCodeAt(i - 1);
    if (c < 128) { if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90))) return true; continue; }
    if (c >= 0xdc00 && c <= 0xdfff && i >= 2) c = text.codePointAt(i - 2);
    if (!WORD.test(String.fromCodePoint(c))) return true;
  }
  return false;
}
/** hay: [{ path, i, mtime, tag, cite, heads, name }], all lowercase. */
function rank(hay, query, limit = 60) {
  const ws = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (ws.join('').length < 2) return [];
  const groups = new Map();
  for (const h of hay) {
    let k = 0;
    while (k < ws.length && (h.tag.includes(ws[k]) || h.cite.includes(ws[k]) || h.heads.includes(ws[k]) || h.name.includes(ws[k]))) k++;
    if (k < ws.length) continue;
    let score = 0;
    for (const w of ws) {
      let best = 0;
      if (h.tag.includes(w)) best = atStart(h.tag, w) ? 6 : 3;
      if (best < 6 && h.cite.includes(w)) best = Math.max(best, atStart(h.cite, w) ? 6 : 3);
      if (best < 2 && h.heads.includes(w)) best = Math.max(best, atStart(h.heads, w) ? 2 : 1);
      if (best < 2 && h.name.includes(w)) best = Math.max(best, atStart(h.name, w) ? 2 : 1);
      score += best + (h.cite.startsWith(w) ? 1 : 0);
    }
    const key = `${h.tag}\n${h.cite}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { h, score, copies: 1 });
    else { g.copies++; if (h.mtime > g.h.mtime) { g.h = h; g.score = Math.max(score, g.score); } }
  }
  return [...groups.values()]
    .sort((a, b) => b.score - a.score || !!b.h.cite - !!a.h.cite || b.copies - a.copies || b.h.mtime - a.h.mtime || a.h.tag.localeCompare(b.h.tag))
    .slice(0, limit);
}
module.exports = { rank };
