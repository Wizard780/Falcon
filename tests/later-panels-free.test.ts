import { describe, expect, it } from 'vitest';
import v8 from 'node:v8';
import vm from 'node:vm';
import { tick } from './app-harness';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;

// later() in App.tsx: the panels that load on first open (Version history, the debate drawer, Settings...).
describe('panels that load on first open', () => {
  it('let go of the page as it was before each open, and still skip renders while closed', async () => {
    const { createElement: h, memo, useEffect, useState } = await import('react');
    const { act } = await import('preact/test-utils');
    const { createRoot } = await import('react-dom/client');
    const { later } = await import('../src/ui/App');

    // Panel: memoized, as most real panels are. Sibling: a memoized part of the page that redraws on edits, as the outline
    // does. Keeper: holds on to one element from the first render, as a window listener's closure can.
    let panelRenders = 0;
    const Panel = later(async () => memo((p: { open: boolean; edits: number }) => { panelRenders++; return p.open ? h('div', { className: 'panel' }, p.edits) : null; }));
    const Sibling = memo((p: { edits: number }) => h('div', null, p.edits));
    let kept: unknown = null;
    const Keeper = (p: { el: unknown }) => { useEffect(() => { kept ??= p.el; }, []); return h('div', null, p.el as never); };
    const renders: WeakRef<object>[] = [];
    let set!: (f: (s: { edits: number; open: boolean }) => { edits: number; open: boolean }) => void;
    function Page() {
      const [s, setS] = useState({ edits: 0, open: false });
      set = setS;
      const doc = { words: new Array(1000).fill(s.edits) }; // what one render of the page holds on to, like a document
      renders.push(new WeakRef(doc));
      return h('div', null, h('i', { doc }), h(Keeper, { el: h('b', null) }), h(Sibling, { edits: s.edits }), h(Panel, { open: s.open, edits: s.edits }));
    }
    const el = document.createElement('div');
    const root = createRoot(el);
    await act(async () => { root.render(h(Page, null)); });
    for (let i = 0; i < 8; i++) {
      await act(async () => { set((s) => ({ ...s, edits: s.edits + 1 })); }); // an edit, with the panel closed
      await act(async () => { set((s) => ({ ...s, open: true })); });
      await act(async () => { await tick(0); }); // the first open loads the panel
      expect(el.querySelector('.panel')?.textContent).toBe(String(i + 1));
      await act(async () => { set((s) => ({ ...s, open: false })); });
    }
    const before = panelRenders;
    for (let i = 0; i < 5; i++) await act(async () => { set((s) => ({ ...s, edits: s.edits + 1 })); });
    expect(panelRenders).toBe(before); // closed, it isn't drawn again however often the page is

    for (let i = 0; i < 3; i++) { gc(); await tick(10); }
    expect(kept).not.toBeNull();
    // the first render is the Keeper's to hold and the last one is on screen; every one between can go
    expect(renders.slice(1, -1).filter((r) => r.deref()).length).toBe(0);
    await act(async () => { root.unmount(); });
  });
});
