// Home screen effects, ported from the prototype (prototypes/src/kit.js).
// The matrix clock is adapted from EasyUI (https://easyui.site, MIT, Suraj Maurya).

import { reducedMotion as reduced } from './motion';


// each character is a 5x7 dot glyph; the unlit dots stay faintly visible
const G: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'], '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'], '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'], '5': ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'], '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'], '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'], ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};
const R = 0.34;
const path = (ch: string | null) => [...Array(35).keys()].map((i) => ({ x: i % 5, y: Math.floor(i / 5) }))
  .filter(({ x, y }) => ch === null || G[ch][y][x] === '1')
  .map(({ x, y }) => `M${x - R},${y}a${R},${R} 0 1,0 ${R * 2},0a${R},${R} 0 1,0 ${-R * 2},0`).join('');
const OFF = path(null), ON = Object.fromEntries(Object.keys(G).map((k) => [k, path(k)]));
const glyph = (ch: string) => `<svg viewBox="-0.5 -0.5 5 7" aria-hidden="true"><path d="${OFF}" class="off"/><path d="${ON[ch] || ON[' ']}" class="on"/></svg>`;

/** Good morning until noon, afternoon until 5, evening after that. */
export const greeting = (h: number) => (h >= 5 && h < 12 ? 'Good morning' : h >= 12 && h < 17 ? 'Good afternoon' : 'Good evening');

/** The airport matrix clock: changed characters roll up into place. Returns a stop function. */
export function clock(el: HTMLElement): () => void {
  el.innerHTML = '<p class="hm-greet"></p><p class="hm-date"></p><div class="mx" aria-hidden="true"></div><p class="mx-l">Local time</p><span class="sr-only"></span>';
  const mx = el.querySelector('.mx') as HTMLElement, sr = el.querySelector('.sr-only') as HTMLElement;
  const greet = el.querySelector('.hm-greet') as HTMLElement, date = el.querySelector('.hm-date') as HTMLElement;
  let prev = '', day = '';
  const tick = () => {
    const d = new Date(), hh = String(d.getHours() % 12 || 12).padStart(2, ' '), mm = String(d.getMinutes()).padStart(2, '0');
    const t = `${hh}:${mm}`;
    if (t === prev) return;
    // the greeting and the date sit over the digits and roll with them (at noon, at five, at midnight)
    greet.textContent = greeting(d.getHours());
    const today = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    if (today !== day) { day = today; date.textContent = `It\u2019s ${today}`; }
    sr.textContent = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (!prev) mx.innerHTML = [...t].map((ch) => `<span class="mx-c">${glyph(ch)}</span>`).join('');
    else [...t].forEach((ch, i) => {
      if (ch === prev[i]) return;
      const cell = mx.children[i] as HTMLElement, old = cell.firstElementChild as SVGElement;
      cell.insertAdjacentHTML('beforeend', glyph(ch));
      const nu = cell.lastElementChild as SVGElement;
      if (typeof old.animate !== 'function' || reduced()) { old.remove(); return; }
      const o: KeyframeAnimationOptions = { duration: 320, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' };
      old.animate([{ transform: 'translateY(0)', opacity: 1 }, { transform: 'translateY(-72%)', opacity: 0 }], o).finished.then(() => old.remove());
      nu.animate([{ transform: 'translateY(72%)', opacity: 0.45 }, { transform: 'translateY(0)', opacity: 1 }], o);
    });
    prev = t;
  };
  // Align to the next minute boundary instead of waking up 60 times/minute while Home is open
  let timer = 0;
  let stopped = false;
  const schedule = () => {
    clearTimeout(timer);
    if (stopped) return;
    const delay = 60_000 - (Date.now() % 60_000) + 20;
    timer = window.setTimeout(() => {
      if (stopped) return;
      tick();
      schedule();
    }, delay);
  };
  const onVis = () => {
    if (!stopped && !document.hidden) {
      tick();
      schedule();
    }
  };
  tick();
  schedule();
  document.addEventListener('visibilitychange', onVis);
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVis);
  };
}
