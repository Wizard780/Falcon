import { afterEach, describe, expect, it, vi } from 'vitest';

// Find in a PDF with more matches than fit in one call's arguments (a 200-page PDF has about 75,000 e's, and typing any
// word passes through its first letter): the highlight used to be built with every match as an argument, which threw
// "Maximum call stack size exceeded" and took the whole window down.
const pdf = vi.hoisted(() => ({ text: ['e'.repeat(100_000), 'a cat, e, a cat', 'e'.repeat(100_000)] }));
vi.mock('../src/pdf/import', () => ({
  loadPdfJs: async () => ({
    getDocument: () => ({
      destroy: () => {},
      promise: Promise.resolve({
        numPages: pdf.text.length,
        getPage: async (n: number) => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale, scale, rotation: 0 }),
          getTextContent: async () => ({ items: [{ str: pdf.text[n - 1], hasEOL: false }] }),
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

// jsdom ranges are slow by the hundred thousand. Resolve the page only for the ranges we inspect.
class TestRange {
  node!: Node;
  from = 0;
  to = 0;
  setStart(node: Node, offset: number) { this.node = node; this.from = offset; }
  setEnd(_: Node, offset: number) { this.to = offset; }
  getBoundingClientRect() { return document.body.getBoundingClientRect(); }
}
const position = (r: TestRange) => [r.node.parentElement!.closest<HTMLElement>('.pv-page')!.dataset.page, r.from, r.to].join(':');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('PDF Find with a great many matches', () => {
  let cleanup = async () => {};
  afterEach(async () => { await cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('lights every match in order and keeps the PDF open', async () => {
    const lit = new Map<string, Set<TestRange>>();
    // as the browser's: a set of ranges, any given to the constructor first. Chromium takes 50,000 of those and throws at
    // 80,000; Node's stack is bigger, so the limit is written out here.
    vi.stubGlobal('Highlight', class extends Set<TestRange> { constructor(...r: TestRange[]) { if (r.length >= 80_000) throw new RangeError('Maximum call stack size exceeded'); super(r); } });
    vi.stubGlobal('CSS', { ...globalThis.CSS, highlights: lit });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(document, 'createRange').mockImplementation(() => new TestRange() as unknown as Range);
    const { createElement, createRef } = await import('react');
    const { act } = await import('preact/test-utils');
    const { createRoot } = await import('react-dom/client');
    const { PdfView } = await import('../src/ui/PdfView');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => { root.render(createElement(PdfView, { file: { name: 'big.pdf', data: new Uint8Array(1) }, open: true, cmd: createRef() as never, onConvert: () => {} })); });
    cleanup = async () => { await act(async () => { root.unmount(); }); host.remove(); };
    for (let i = 0; i < 200 && document.querySelectorAll('.pv-page .textLayer span').length < pdf.text.length; i++) await act(async () => { await tick(5); });
    await act(async () => { document.querySelector<HTMLElement>('.pv-bar [aria-label="Find"]')!.click(); await tick(); });
    const input = document.querySelector<HTMLInputElement>('.pv-find input')!;
    const find = (q: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, q); input.dispatchEvent(new Event('input', { bubbles: true })); await tick(10); });
    const ranges = (name: string) => [...(lit.get(name) ?? [])];

    await find('e');
    expect(document.querySelector('.pv-find .count')!.textContent).toBe('1/200001');
    const all = ranges('pv-find');
    const pages = [...document.querySelectorAll<HTMLElement>('.pv-page')].map((p) => Number(p.dataset.page));
    expect(all).toHaveLength(200_001);
    expect([all[0], all[99_999], all[100_000], all[100_001], all[200_000]].map(position)).toEqual([`${pages[0]}:0:1`, `${pages[0]}:99999:100000`, `${pages[1]}:7:8`, `${pages[2]}:0:1`, `${pages[2]}:99999:100000`]);
    expect(ranges('pv-find-on').map(position)).toEqual([position(all[0])]);
    // and the next search still works
    await find('cat');
    expect(ranges('pv-find').map(position)).toEqual([`${pages[1]}:2:5`, `${pages[1]}:12:15`]);
    expect(document.querySelector('.pv-find .count')!.textContent).toBe('1/2');
  });
});
