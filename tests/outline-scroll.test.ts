// Virtualized outline scrolling: scrolling a long outline away from the active row must not snap
// back when the virtual window updates, while changing the active row or depth still scrolls to it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import { outlineOf } from '../src/editor/outline';
import { schema, type ParaStyle } from '../src/editor/schema';
import { OutlinePane } from '../src/ui/Outline';

const ROW_H = 32;
const VIEW_H = 600;
const HEAD_H = 44;

function makeLongOutline(n = 250) {
  const paras: [ParaStyle, string][] = [];
  for (let i = 0; i < n; i++) {
    if (i % 25 === 0) paras.push(['block', `Block ${i / 25}`]);
    paras.push(['tag', `Card ${i}`]);
  }
  return outlineOf(schema.node('doc', null, paras.map(([style, text]) => schema.node('paragraph', { style }, [schema.text(text)]))));
}

function wireGeometry(rootEl: HTMLElement) {
  const scroller = rootEl.querySelector<HTMLElement>('.sb-scroll')!;
  const list = rootEl.querySelector<HTMLElement>('.sb-list')!;
  const top = rootEl.querySelector<HTMLElement>('.ol-top')!;
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => VIEW_H });
  Object.defineProperty(top, 'offsetHeight', { configurable: true, get: () => HEAD_H });
  Object.defineProperty(list, 'offsetHeight', { configurable: true, get: () => 260 * ROW_H });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: VIEW_H, left: 0, right: 280, width: 280, height: VIEW_H, x: 0, y: 0, toJSON() {} });
  list.getBoundingClientRect = () => {
    const topY = HEAD_H - scroller.scrollTop;
    return { top: topY, bottom: topY + 260 * ROW_H, left: 0, right: 280, width: 280, height: 260 * ROW_H, x: 0, y: topY, toJSON() {} };
  };
  const scrollTo = vi.fn((arg: ScrollToOptions | number) => {
    const next = typeof arg === 'number' ? arg : (arg.top ?? scroller.scrollTop);
    scroller.scrollTop = Math.max(0, next);
  });
  scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo;
  return { scroller, list, scrollTo };
}

describe('OutlinePane scrolling on large virtualized outlines', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.useFakeTimers();
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    el.remove();
    vi.useRealTimers();
  });

  const renderPane = async (props: Partial<Parameters<typeof OutlinePane>[0]> & { items: ReturnType<typeof makeLongOutline>; cur: number; depth?: number }) => {
    const base = {
      active: 1,
      sections: null,
      shown: true,
      depth: props.depth ?? 4,
      numbers: [] as string[],
      getView: () => null,
      onDepth: () => {},
      onJump: () => {},
      onPeek: () => {},
      flash: () => {},
      ...props,
    };
    await act(async () => { root.render(createElement(OutlinePane, base)); });
  };

  it('does not snap back to the active row when scrolling a virtualized outline', async () => {
    const items = makeLongOutline(250);
    // Mount hidden first so we can wire jsdom layout geometry before virtualization measures
    await renderPane({ items, cur: 150, shown: false });
    const { scroller, scrollTo } = wireGeometry(el);
    await renderPane({ items, cur: 150, shown: true });
    await act(async () => { vi.advanceTimersByTime(50); });

    // Confirm virtualization is active (far fewer buttons rendered than total items)
    expect(el.querySelectorAll('.sb-row.ol').length).toBeLessThan(items.length);

    // User scrolls far up away from the active row (150)
    scrollTo.mockClear();
    scroller.scrollTop = 200;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });

    // Virtual window updated to the top, and the outline did NOT snap back to row 150
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(200);
    expect(el.querySelector('.sb-row.ol[data-i="5"]')).not.toBeNull();

    // User scrolls far down past row 150
    scroller.scrollTop = 7000;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(7000);
  });

  it('still scrolls to the active row when cur changes to an off-screen heading', async () => {
    const items = makeLongOutline(250);
    await renderPane({ items, cur: 5, shown: false });
    const { scroller, scrollTo } = wireGeometry(el);
    await renderPane({ items, cur: 5, shown: true });
    await act(async () => { vi.advanceTimersByTime(50); });

    scrollTo.mockClear();
    await renderPane({ items, cur: 180 });

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBeGreaterThan(4000);
  });

  it('does not snap back when toggling a fold after scrolling away from the active row', async () => {
    const items = makeLongOutline(250);
    await renderPane({ items, cur: 150, shown: false });
    const { scroller, scrollTo } = wireGeometry(el);
    await renderPane({ items, cur: 150, shown: true });
    await act(async () => { vi.advanceTimersByTime(50); });

    // Scroll to top where Block 0 (index 0) is visible
    scrollTo.mockClear();
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });

    // Click the twisty chevron on Block 0 to fold it
    const tw = el.querySelector<HTMLElement>('.sb-row.ol[data-i="0"] [data-tw]')!;
    expect(tw).not.toBeNull();
    await act(async () => {
      tw.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });

    expect(scrollTo).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(0);
  });

  it('restores the active row highlight when scrolling back to it', async () => {
    const items = makeLongOutline(250);
    await renderPane({ items, cur: 150, shown: false });
    const { scroller } = wireGeometry(el);
    await renderPane({ items, cur: 150, shown: true });
    await act(async () => { vi.advanceTimersByTime(50); });

    // Scroll away so row 150 is virtualized out
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });
    expect(el.querySelector('.sb-row.ol[data-i="150"]')).toBeNull();

    // Scroll back to row 150 and verify [data-on] is re-applied
    scroller.scrollTop = 150 * ROW_H - 100;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });
    const activeRow = el.querySelector('.sb-row.ol[data-i="150"]');
    expect(activeRow).not.toBeNull();
    expect(activeRow?.hasAttribute('data-on')).toBe(true);
  });

  it('still scrolls the active row to the top when clicking a 1-4 depth button', async () => {
    const items = makeLongOutline(250);
    await renderPane({ items, cur: 150, depth: 4, shown: false });
    const { scroller } = wireGeometry(el);
    await renderPane({ items, cur: 150, depth: 4, shown: true });
    await act(async () => { vi.advanceTimersByTime(50); });

    // Scroll away to the top of the outline
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });
    expect(scroller.scrollTop).toBe(0);

    // Click the "4" depth button again (bumps relevel even though depth stays 4)
    const btn4 = el.querySelector<HTMLButtonElement>('button[data-lv="4"]')!;
    await act(async () => { btn4.click(); });

    expect(scroller.scrollTop).toBeGreaterThan(4000);
  });
});
