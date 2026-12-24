import { P, pref } from '../editor/prefs';
import { reducedMotion } from './motion';
import { DECODE_TIMELINE } from './decode-timeline';

/** The measured grid and the frames played: from just before the wave (0.5s in) to fully decoded (2s). */
export const ROWS = 27, COLS = 96, START = 30, END = 120;
const NOISE = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz[](){}<>=:;,._', GLYPH = 'abcdefghijklmnopqrstuvwxyz{}[]()<>=:;,._@%#';
const BLUE = ['#4a8ef0', '#5f9eff'], CW = 11.8, CH = 22;

export type Cell = { f: number[]; st: number[]; front: number };
let cells: Cell[] | null = null;
/** Parsed once, on the first open. `front` is the first frame the wave reached the cell. */
export function timeline(): Cell[] {
  return (cells ??= DECODE_TIMELINE.split(',').map((s) => {
    const f: number[] = [], st: number[] = [];
    for (let j = 0; j < s.length; j += 3) { f.push(parseInt(s.slice(j, j + 2), 36)); st.push(+s[j + 2]); }
    const k = st.findIndex((v) => v === 1 || v === 3 || v === 5);
    return { f, st, front: k < 0 ? Infinity : f[k] };
  }));
}
/** The cell's state at `fr`, and the frame it entered it. */
export function stateAt(c: Cell, fr: number): [number, number] {
  let k = 0;
  while (k + 1 < c.f.length && c.f[k + 1] <= fr) k++;
  return [c.st[k], c.f[k]];
}

const hash = (a: number, b: number) => { let x = (a * 374761393 + b * 668265263) | 0; x = Math.imul(x ^ (x >>> 13), 1274126177); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };
const pick = (s: string, a: number, b: number) => s[(hash(a, b) * s.length) | 0];
/** Channels of a computed `rgb()`/`rgba()`; anything else (a `color()` or `oklch()` page) is null, for the caller's fallback. */
const rgb = (c: string) => (/^rgba?\(/.test(c) ? c.match(/[\d.]+/g)!.slice(0, 3).map(Number) : null);
const mix = (a: number[], b: number[], k: number) => `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(',')})`;
function paperOf(el: HTMLElement | null): number[] {
  for (; el; el = el.parentElement) { const c = getComputedStyle(el).backgroundColor; if (c && !/rgba\(.*,\s*0\)$|transparent/.test(c)) return rgb(c) ?? [255, 255, 255]; }
  return [255, 255, 255];
}

let stopLast: (() => void) | null = null;
/**
 * The page under `scroll` decodes in from a wall of characters, on the clip's own timing: a blue front sweeps
 * down and the file shows through behind it. Any key, click, scroll or resize finishes it at once.
 * Off with reduced motion or the "Decode on open" setting. Returns a stop function.
 */
export function decodeIn(scroll: HTMLElement): () => void {
  stopLast?.();
  const box = scroll.getBoundingClientRect();
  if (!pref(P.decodeOpen) || reducedMotion() || document.hidden || box.width < 40 || box.height < 40) return () => {};
  const bg = paperOf(scroll), ink = rgb(getComputedStyle(scroll.querySelector('.page') ?? scroll).color) ?? [34, 34, 34];
  const T = {
    bg: mix(bg, ink, 0), dot: mix(bg, ink, 0.19), glitch: mix(bg, ink, 0.75), inv: [mix(bg, ink, 1), mix(bg, ink, 0)],
    grays: [0.12, 0.12, 0.19, 0.19, 0.26, 0.32].map((k) => mix(bg, ink, k)),
  };
  const dpr = Math.min(devicePixelRatio || 1, 2), w = box.width, h = box.height;
  const cv = document.createElement('canvas');
  cv.className = 'decode-in';
  cv.style.cssText = `left:${box.left}px;top:${box.top}px;width:${w}px;height:${h}px`;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d');
  if (!ctx) return () => {};
  ctx.scale(dpr, dpr);
  ctx.font = `16.5px ${getComputedStyle(document.documentElement).getPropertyValue('--mono') || 'monospace'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const tl = timeline(), cols = Math.ceil(w / CW), rows = Math.ceil(h / CH);
  // each on-screen cell plays the measured cell at the same spot, so the wave keeps the clip's shape and speed
  const src = Array.from({ length: rows * cols }, (_, i) => tl[Math.min(ROWS - 1, ((((i / cols) | 0) / rows) * ROWS) | 0) * COLS + Math.min(COLS - 1, (((i % cols) / cols) * COLS) | 0)]);

  const draw = (fr: number) => {
    ctx.clearRect(0, 0, w, h);
    const tick = (fr / 4) | 0;
    for (let i = 0; i < src.length; i++) {
      const c = src[i], [s, e] = stateAt(c, fr);
      if (s === 3 || (s === 2 && fr >= c.front)) continue; // decoded, or a half-shown cell behind the front: the page shows
      const x = (i % cols) * CW, y = ((i / cols) | 0) * CH, cx = x + CW / 2, cy = y + CH / 2 + 1;
      ctx.fillStyle = T.bg; ctx.fillRect(x, y, CW + 0.5, CH + 0.5);
      if (s === 0) { ctx.fillStyle = T.grays[(hash(i, 7) * 6) | 0]; ctx.fillText(pick(NOISE, i, 1), cx, cy); }
      else if (s === 2) { const dot = hash(i, e) < 0.45; ctx.fillStyle = dot ? T.dot : T.grays[(hash(i, e) * 6) | 0]; ctx.fillText(dot ? '.' : pick(NOISE, i, e), cx, cy); }
      else if (s === 1) { ctx.fillStyle = BLUE[hash(i, 3) < 0.6 ? 0 : 1]; ctx.fillText(pick(GLYPH, i, tick), cx, cy); }
      else if (s === 5) {
        const v = hash(i, tick);
        if (v < 0.2) { ctx.fillStyle = T.inv[0]; ctx.fillRect(x, y, CW + 0.5, CH + 0.5); ctx.fillStyle = T.inv[1]; ctx.fillText('@', cx, cy); }
        else if (v < 0.55) { ctx.fillStyle = T.glitch; ctx.fillText(pick(GLYPH, i, tick), cx, cy); }
        else ctx.clearRect(x, y, CW + 0.5, CH + 0.5);
      } // 4: blank
    }
  };

  let raf = 0;
  // only a real change of the page's size ends it: a window still settling its size at launch doesn't
  const resized = () => { const b = scroll.getBoundingClientRect(); if (Math.abs(b.width - w) > 4 || Math.abs(b.height - h) > 4) stop(); };
  const stop = () => {
    cancelAnimationFrame(raf);
    cv.remove();
    cv.width = cv.height = 0; // its pictures go now (55 MB at full size), not at some later GC
    for (const ev of ['keydown', 'pointerdown', 'wheel'] as const) removeEventListener(ev, stop, true);
    removeEventListener('resize', resized);
    if (stopLast === stop) stopLast = null;
  };
  draw(START); // drawn before the first paint, so the file never flashes in undecoded
  document.body.appendChild(cv);
  const t0 = performance.now();
  const step = () => {
    const fr = START + Math.floor(((performance.now() - t0) / 1000) * 60);
    if (fr >= END) { stop(); return; }
    try { draw(fr); } catch { stop(); return; } // never leave the page covered
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  for (const ev of ['keydown', 'pointerdown', 'wheel'] as const) addEventListener(ev, stop, true);
  addEventListener('resize', resized);
  stopLast = stop;
  return stop;
}
