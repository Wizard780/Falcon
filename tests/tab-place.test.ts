// @vitest-environment jsdom
// A tab comes back at the text it was left at, even when paragraph heights changed while it was away (a new window
// width or zoom): App.tsx finds the place by paragraph, in Read mode too. By pixels it came back at other text.
import { afterEach, expect, it, vi } from 'vitest';
import { freshStorage, mountApp, unmountAll } from './app-harness';

afterEach(async () => { await unmountAll(); vi.restoreAllMocks(); });

for (const reading of [false, true]) it(`comes back to the same paragraph after the page's width changed${reading ? ', in Read mode' : ''}`, async () => {
  await freshStorage();
  const { schema } = await import('../src/editor/schema');
  const { toggleRead } = await import('../src/editor/read');
  const app = await mountApp();
  const fill = (name: string) => app.act(() => { const v = app.view(); v.dispatch(v.state.tr.replaceWith(0, v.state.doc.content.size,
    Array.from({ length: 300 }, (_, i) => schema.nodes.paragraph.create({ style: 'tag' }, schema.text(`${name} ${i}`))))); });
  await fill('A');
  await app.menu('new');
  await fill('B');
  // a layout for jsdom: every paragraph `h` px high, one under the other
  let h = 20;
  const scroller = () => app.view().dom.closest('.f-scroll') as HTMLElement;
  const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 700, width: 700, x: 0, y: top, toJSON: () => ({}) });
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const dom = app.view().dom;
    if (this === scroller()) return rect(0, 600);
    return this.parentElement === dom ? rect([...dom.children].indexOf(this) * h - scroller().scrollTop, h) : real.call(this);
  });
  if (reading) await app.act(() => { const v = app.view(); toggleRead(v.state, v.dispatch); });
  expect(!!app.el.querySelector('.f-read')).toBe(reading);
  await app.act(() => { scroller().scrollTop = 150 * h + 5; });
  const tabs = () => [...app.el.querySelectorAll('.fs-docs .doc-nm')];
  await app.click(tabs()[0]);
  expect(app.text()).toContain('A 0');
  h = 30;
  await app.click(tabs()[1]);
  expect(app.text()).toContain('B 0');
  expect(scroller().scrollTop).toBe(150 * h + 5);
});
