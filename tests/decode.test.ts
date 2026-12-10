import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { P, resetPrefs, setPref } from '../src/editor/prefs';
import { COLS, END, ROWS, START, decodeIn, stateAt, timeline } from '../src/ui/decode';

describe('decode timeline', () => {
  const tl = timeline();
  const at = (fr: number, s: number) => tl.filter((c) => stateAt(c, fr)[0] === s).length;
  it('covers the measured grid', () => expect(tl).toHaveLength(ROWS * COLS));
  it('starts as noise and ends fully decoded', () => {
    expect(at(START, 0) + at(START, 2)).toBeGreaterThan(0.95 * tl.length);
    expect(at(END, 3)).toBe(tl.length);
  });
  it('sweeps top to bottom', () => {
    const rowFront = (r: number) => tl.slice(r * COLS, (r + 1) * COLS).reduce((a, c) => a + Math.min(c.front, END), 0) / COLS;
    const top = [0, 1, 2, 3].map(rowFront), bottom = [23, 24, 25, 26].map(rowFront);
    expect(Math.max(...top)).toBeLessThan(Math.min(...bottom));
  });
});

describe('decodeIn', () => {
  let scroll: HTMLElement, reduce = false;
  beforeEach(() => {
    resetPrefs();
    setPref(P.decodeOpen, true);
    reduce = false;
    window.matchMedia = ((q: string) => ({ matches: reduce && q.includes('reduce'), addEventListener() {} })) as unknown as typeof window.matchMedia;
    // jsdom has no canvas or layout: a do-nothing 2D context and a page-sized box
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(new Proxy({}, { get: () => () => {}, set: () => true }) as never);
    scroll = document.createElement('div');
    scroll.getBoundingClientRect = () => ({ left: 336, top: 88, width: 1104, height: 784, right: 1440, bottom: 872, x: 336, y: 88, toJSON() {} });
    document.body.append(scroll);
  });
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });
  const layer = () => document.querySelector<HTMLCanvasElement>('canvas.decode-in');

  it('lays a canvas over the page and drops it at the first key', () => {
    decodeIn(scroll);
    expect(layer()?.style.width).toBe('1104px');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(layer()).toBeNull();
  });
  it('a click or a scroll finishes it too', () => {
    decodeIn(scroll); window.dispatchEvent(new Event('pointerdown')); expect(layer()).toBeNull();
    decodeIn(scroll); window.dispatchEvent(new Event('wheel')); expect(layer()).toBeNull();
  });
  it('a resize ends it only when the page actually changed size', () => {
    decodeIn(scroll); window.dispatchEvent(new Event('resize')); expect(layer()).not.toBeNull();
    scroll.getBoundingClientRect = () => ({ left: 336, top: 88, width: 900, height: 784, right: 1236, bottom: 872, x: 336, y: 88, toJSON() {} });
    window.dispatchEvent(new Event('resize')); expect(layer()).toBeNull();
  });
  it('a second open replaces the first', () => {
    decodeIn(scroll); decodeIn(scroll);
    expect(document.querySelectorAll('canvas.decode-in')).toHaveLength(1);
  });
  it('is off by default', () => {
    resetPrefs(); decodeIn(scroll); expect(layer()).toBeNull();
  });
  it('stays off with the setting off or reduced motion', () => {
    setPref(P.decodeOpen, false); decodeIn(scroll); expect(layer()).toBeNull();
    setPref(P.decodeOpen, true); setPref(P.reduceMotion, true); decodeIn(scroll); expect(layer()).toBeNull();
    setPref(P.reduceMotion, false); reduce = true; decodeIn(scroll); expect(layer()).toBeNull();
  });
});
