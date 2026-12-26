import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// PdfView on a fake 300-page PDF, with a simple layout stub (pages stacked down a 900 px window), so a test can count
// how many pages' text a zoom rescales. Every page's text layer stays in the page; a zoom used to restyle all of it.
const N = 300;
vi.mock('../src/pdf/import', () => ({
  loadPdfJs: async () => ({
    getDocument: () => ({
      destroy: () => {},
      promise: Promise.resolve({
        numPages: N,
        getPage: async (n: number) => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale, scale, rotation: 0 }),
          getTextContent: async () => ({ items: [{ str: `marker-${n}-end`, hasEOL: false }] }),
          render: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
        }),
      }),
    }),
    TextLayer: class {
      textDivs: HTMLElement[] = [];
      constructor(private o: { container: HTMLElement; textContentSource: { items: { str: string }[] } }) {}
      async render() { for (const i of this.o.textContentSource.items) { const s = document.createElement('span'); s.textContent = i.str; this.o.container.append(s); this.textDivs.push(s); } }
      update() {}
    },
  }),
}));

const TOP = 52, H = 900, W = 1200, GAP = 16, PAD = 8;
const scrolls = new WeakMap<Element, number>();
const pagesEls = () => [...document.querySelectorAll<HTMLElement>('.pv-page')];
const pageTop = (el: HTMLElement) => { let y = PAD; for (const p of pagesEls()) { if (p === el) return y; y += parseFloat(p.style.height) + GAP; } return y; };
const colHeight = () => pagesEls().reduce((y, p) => y + parseFloat(p.style.height) + GAP, PAD + 48);
const rect = (top: number, h: number, w = W) => ({ top, bottom: top + h, left: 0, right: w, width: w, height: h, x: 0, y: top, toJSON() {} }) as DOMRect;
beforeAll(() => {
  const proto = HTMLElement.prototype;
  Object.defineProperty(proto, 'scrollTop', { configurable: true, get() { return scrolls.get(this) ?? 0; }, set(v: number) { const was = scrolls.get(this) ?? 0; scrolls.set(this, Math.max(0, v)); if (scrolls.get(this) !== was) setTimeout(() => this.dispatchEvent(new Event('scroll')), 0); } }); // as a browser fires scroll, before the next frame
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get() { return this.classList.contains('pv-scroll') ? H : 0; } });
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return this.classList.contains('pv-scroll') ? W : 0; } });
  Object.defineProperty(proto, 'scrollHeight', { configurable: true, get() { return this.classList.contains('pv-scroll') ? colHeight() : 0; } });
  proto.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains('pv-scroll')) return rect(TOP, H);
    const page = this.closest<HTMLElement>('.pv-page');
    if (!page) return rect(0, 0, 0);
    const sc = document.querySelector('.pv-scroll')!;
    return rect(TOP + pageTop(page) - sc.scrollTop, parseFloat(page.style.height), parseFloat(page.style.width));
  };
  Range.prototype.getBoundingClientRect = function () { return (this.startContainer.parentElement as HTMLElement).getBoundingClientRect(); };
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
});

/** The zoom a page's text layer is sized for: the nearest --total-scale-factor up from it, as CSS inherits it. */
const textScale = (page: HTMLElement) => {
  for (let el: HTMLElement | null = page.querySelector('.textLayer'); el; el = el.parentElement) {
    const v = el.style.getPropertyValue('--total-scale-factor');
    if (v) return Math.round(Number(v) * 72 / 96 * 100);
  }
  return 0;
};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('PdfView zoom', () => {
  let cleanup = async () => {};
  afterEach(async () => { await cleanup(); });

  async function mount() {
    const { createElement, createRef } = await import('react');
    const { act } = await import('preact/test-utils');
    const { createRoot } = await import('react-dom/client');
    const { PdfView } = await import('../src/ui/PdfView');
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const cmd = createRef<unknown>() as { current: unknown };
    await act(async () => { root.render(createElement(PdfView, { file: { name: 'big.pdf', data: new Uint8Array(1) }, open: true, cmd: cmd as never, onConvert: () => {} })); });
    for (let i = 0; i < 200 && pagesEls().length < N; i++) await act(async () => { await tick(5); });
    await act(async () => { await tick(20); });
    cleanup = async () => { await act(async () => { root.unmount(); }); host.remove(); };
    const sc = document.querySelector<HTMLElement>('.pv-scroll')!;
    return {
      act, sc,
      click: (label: string) => act(async () => { document.querySelector<HTMLElement>(`.pv-bar [aria-label="${label}"]`)!.click(); await tick(); }),
      scrollTo: (n: number) => act(async () => { sc.scrollTop = pageTop(pagesEls()[n - 1]); await tick(); }),
      scales: () => pagesEls().map(textScale),
      pct: () => parseInt(document.querySelector('.pv-pct')!.textContent!),
    };
  }

  it('rescales the text of the pages near the window only, and a page catches up as it scrolls near', async () => {
    const v = await mount();
    expect(pagesEls()).toHaveLength(N);
    const start = v.pct();
    expect(new Set(v.scales())).toEqual(new Set([start]));
    await v.click('Zoom in');
    const z = v.pct();
    expect(z).toBeGreaterThan(start);
    const changed = v.scales().filter((s) => s === z).length;
    expect(changed).toBeGreaterThan(0);
    expect(changed).toBeLessThanOrEqual(4); // a window and one more on each side, not all 300 pages
    // every page in or near the window is at the new zoom, so what shows lines up
    const near = (s: number[]) => pagesEls().map((p, i) => [p.getBoundingClientRect(), s[i]] as const).filter(([r]) => r.bottom > TOP - H && r.top < TOP + 2 * H);
    expect(near(v.scales()).every(([, s]) => s === z)).toBe(true);
    // scrolling far down: the pages there come to the new zoom before they show
    await v.scrollTo(200);
    expect(near(v.scales()).every(([, s]) => s === z)).toBe(true);
    expect(v.scales()[199]).toBe(z);
    expect(v.scales().filter((s) => s === z).length).toBeLessThanOrEqual(8);
    // zoom again from there: again only the pages around page 200
    await v.click('Zoom in');
    const z2 = v.pct();
    expect(v.scales().filter((s) => s === z2).length).toBeLessThanOrEqual(4);
    expect(near(v.scales()).every(([, s]) => s === z2)).toBe(true);
  });

  it('random zooms, scrolls and Finds: page boxes always at the zoom showing, as before; text too, near the window', async () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    for (let run = 0; run < 8; run++) {
      const v = await mount();
      await v.click('Find');
      const input = document.querySelector<HTMLInputElement>('.pv-find input')!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      for (let step = 0; step < 14; step++) {
        const k = rnd(6);
        let found = 0;
        if (k === 0 || k === 1) await v.click('Zoom in');
        else if (k === 2) await v.click('Zoom out');
        else if (k === 3) await v.act(async () => { document.querySelector<HTMLElement>('.pv-pct')!.click(); await tick(); });
        else if (k === 4) await v.scrollTo(1 + rnd(N));
        else { found = 1 + rnd(N); await v.act(async () => { setValue.call(input, `marker-${found}-end`); input.dispatchEvent(new Event('input', { bubbles: true })); await tick(5); }); }
        await v.act(async () => { await tick(5); }); // the next frame: the scroll event a jump queued has fired
        const z = v.pct(), what = `run ${run} step ${step} (action ${k}) at ${z}%`;
        // the page boxes: every one sized for the zoom showing, as the old code did
        expect(pagesEls().every((p) => Math.abs(parseFloat(p.style.width) - 612 * z / 100 * 96 / 72) < 0.01), what).toBe(true);
        // the text: every page in or within a window of the window at the zoom showing
        const s = v.scales();
        const stale = pagesEls().map((p, i) => [p.getBoundingClientRect(), s[i], i + 1] as const).filter(([r, sc]) => r.bottom > TOP - H && r.top < TOP + 2 * H && sc !== z);
        expect(stale.map(([, , n]) => n), what).toEqual([]);
        if (found) {
          expect(s[found - 1], what).toBe(z);
          const r = pagesEls()[found - 1].getBoundingClientRect();
          expect(r.bottom > TOP && r.top < TOP + H, what).toBe(true);
        }
      }
      await cleanup();
      cleanup = async () => {};
    }
  }, 30000);

  it('Find measures a far hit at the zoom showing', async () => {
    const v = await mount();
    await v.click('Zoom in');
    const z = v.pct();
    expect(v.scales()[279]).not.toBe(z);
    await v.click('Find');
    const input = document.querySelector<HTMLInputElement>('.pv-find input')!;
    await v.act(async () => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; set.call(input, 'marker-280-end'); input.dispatchEvent(new Event('input', { bubbles: true })); await tick(10); });
    expect(document.querySelector('.pv-find .count')!.textContent).toBe('1/1');
    expect(v.scales()[279]).toBe(z);
    // and it scrolled there: page 280 is in the window
    const r = pagesEls()[279].getBoundingClientRect();
    expect(r.bottom > TOP && r.top < TOP + H).toBe(true);
  });
});
