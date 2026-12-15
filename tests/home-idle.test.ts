// Home sits open for hours between rounds: nothing on it may animate forever, or the GPU paints frames the whole time
// (a breathing glow behind the caption's blur cost a quarter of a core).
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { clock } from '../src/ui/home-fx';

const css = ['src/styles.css', ...fs.readdirSync('src/ui').filter((f) => f.endsWith('.css')).map((f) => `src/ui/${f}`)]
  .map((f) => fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');

describe('Home at rest', () => {
  it('replaces clock digits on a minute change without Web Animations', () => {
    vi.useFakeTimers({ now: new Date(2026, 0, 1, 9, 59, 59) });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const el = document.createElement('div');
    const stop = clock(el);
    try {
      const digits = el.querySelector('.mx')!;
      const before = digits.innerHTML;
      vi.advanceTimersByTime(1100);
      expect(digits.innerHTML).not.toBe(before);
      expect(digits.querySelectorAll('svg')).toHaveLength(5);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('has no endless animation', () => {
    const endless = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body]) => /animation[^;]*\binfinite\b/.test(body))
      .map(([, sel]) => sel.trim())
      .filter((sel) => /\.(home|hm-|cap-|falcon-)/.test(sel));
    expect(endless).toEqual([]);
  });
});
