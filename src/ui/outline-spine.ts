import { reducedMotion } from './motion';

/**
 * The outline's spine: one line down the pane's left edge that bends out beside the lit row, in the ink color.
 * When the lit row changes the bend straightens, slides along the line and bends out again; a hovered row
 * leans the line a little. Drawn as two SVG paths, redrawn only while something is moving.
 */

const AMP = 6, HALF = 16, HOVER = 2.5, X = 0.75; // HALF: a bend spans one 32px row, so neighbours' bends meet and never overlap

const easeIn = (t: number) => t * t;
const easeOut = (t: number) => 1 - (1 - t) ** 3;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeBack = (t: number) => { const c = 1.9; return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2; }; // a small overshoot

/** A number that tweens; reading it mid-tween gives the live value, so a new tween starts where the old one is. */
class Val {
  private tw: { from: number; to: number; t0: number; d: number; e: (t: number) => number } | null = null;
  constructor(private v: number) {}
  get(now: number) {
    const w = this.tw;
    if (!w) return this.v;
    if (now < w.t0) return w.from;
    const p = (now - w.t0) / w.d;
    if (p >= 1) { this.v = w.to; this.tw = null; return w.to; }
    return w.from + (w.to - w.from) * w.e(p);
  }
  get moving() { return this.tw !== null; }
  get target() { return this.tw ? this.tw.to : this.v; }
  to(to: number, d: number, e: (t: number) => number, now: number, delay = 0) {
    const from = this.get(now);
    if (from === to && !this.tw) return;
    this.tw = { from, to, t0: now + delay, d, e };
  }
  set(v: number) { this.v = v; this.tw = null; }
}

export interface Spine {
  /** The lit row's center, or null for no lit row. `glide` false places it without the slide (first placement). */
  lit(y: number | null, glide: boolean): void;
  hover(y: number | null): void;
  height(h: number): void;
  destroy(): void;
}

export function spine(svg: SVGSVGElement): Spine {
  const NS = 'http://www.w3.org/2000/svg';
  const base = document.createElementNS(NS, 'path'), ink = document.createElementNS(NS, 'path');
  base.classList.add('ol-spine-base'); ink.classList.add('ol-spine-ink');
  svg.replaceChildren(base, ink);

  const ay = new Val(0), amp = new Val(0), op = new Val(0), hy = new Val(0), hamp = new Val(0);
  let lit: number | null = null, hovered: number | null = null, h = 0;
  let rebendAt = -1; // when the slide ends and the bend comes back out
  let raf = 0;

  // straight down, with a smooth outward bump (two cubics) at each center
  const bumpPath = (y0: number, y1: number, bumps: { c: number; a: number }[]) => {
    let d = `M${X} ${y0}`;
    for (const { c, a } of bumps) {
      if (a < 0.05 || c + HALF < y0 || c - HALF > y1) continue;
      const top = Math.max(y0, c - HALF), bot = Math.min(y1, c + HALF);
      d += `L${X} ${top}C${X} ${c - HALF / 2} ${X + a} ${c - HALF / 2} ${X + a} ${c}C${X + a} ${c + HALF / 2} ${X} ${c + HALF / 2} ${X} ${bot}`;
    }
    return `${d}L${X} ${y1}`;
  };

  const draw = () => {
    raf = 0;
    const now = performance.now();
    if (rebendAt >= 0 && now >= rebendAt) { rebendAt = -1; if (lit !== null) amp.to(AMP, 300, easeBack, now); }
    const c = ay.get(now), a = amp.get(now), o = op.get(now);
    const hc = hy.get(now), ha = hamp.get(now);
    const top = 4, bot = Math.max(top, h - 4);
    // the hover lean gives way where it would run into the lit bend
    const bumps = [{ c, a }];
    if (Math.abs(hc - c) >= HALF * 2 || a < 0.05) bumps.push({ c: hc, a: ha });
    bumps.sort((p, q) => p.c - q.c);
    base.setAttribute('d', h > 8 ? bumpPath(top, bot, bumps) : '');
    ink.setAttribute('d', o > 0.01 && h > 8 ? bumpPath(Math.max(top, c - HALF), Math.min(bot, c + HALF), [{ c, a }]) : '');
    ink.style.opacity = String(o);
    if (ay.moving || amp.moving || op.moving || hy.moving || hamp.moving || rebendAt >= 0) raf = requestAnimationFrame(draw);
  };
  const kick = () => { if (!raf) raf = requestAnimationFrame(draw); };

  return {
    lit(y, glide) {
      const now = performance.now(), still = reducedMotion();
      if (y === null) {
        if (lit !== null) { if (still) { amp.set(0); op.set(0); } else { amp.to(0, 160, easeIn, now); op.to(0, 200, easeOut, now, 80); } }
        lit = null; rebendAt = -1; kick(); return;
      }
      if (lit === y && ay.target === y) return;
      if (still || !glide) { ay.set(y); amp.set(AMP); op.set(1); rebendAt = -1; }
      else if (lit === null) { ay.set(y); amp.set(0); op.to(1, 160, easeOut, now); amp.to(AMP, 320, easeBack, now, 60); rebendAt = -1; }
      else {
        // straighten, slide (longer for a longer way, within reason), bend back out just before it lands
        const d = Math.min(460, 200 + Math.abs(y - ay.get(now)) * 0.9);
        amp.to(0, 110, easeIn, now);
        ay.to(y, d, easeInOut, now, 60);
        op.to(1, 120, easeOut, now);
        rebendAt = now + 60 + d - 70;
      }
      lit = y;
      if (hovered !== null) this.hover(hovered); // the hovered row may have just stopped (or started) being the lit one
      kick();
    },
    hover(y) {
      const now = performance.now(), still = reducedMotion();
      const on = y !== null && y !== lit;
      if (on) {
        if (hovered === null || hovered === lit || still) hy.set(y); else hy.to(y, 180, easeOut, now);
        if (still) hamp.set(HOVER); else hamp.to(HOVER, 200, easeOut, now);
      } else if (still) hamp.set(0); else hamp.to(0, 180, easeOut, now);
      hovered = y;
      kick();
    },
    height(next) {
      if (next === h) return;
      h = next; svg.setAttribute('height', String(h)); kick();
    },
    destroy() { cancelAnimationFrame(raf); },
  };
}
