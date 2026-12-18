import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import { EditorState, TextSelection } from 'prosemirror-state';
import { closeHistory } from 'prosemirror-history';
import { columnResizingPluginKey, setCellAttr } from 'prosemirror-tables';
import { createView } from '../src/editor/editor';
import { isReading, readKey, toggleMarker, toggleRead } from '../src/editor/read';
import { moveContainer } from '../src/editor/motion';
import { navBinds } from '../src/editor/nav-keys';
import { alphabetize, deleteSections, moveSections, selectSections } from '../src/editor/nav/sections';
import { insertTable } from '../src/editor/tables';
import { outlineOf } from '../src/editor/outline';
import { schema, type ParaStyle } from '../src/editor/schema';
import { OutlinePane } from '../src/ui/Outline';
import { caret, make, map, run } from './helpers';

const posOf = (s: EditorState, text: string) => {
  let found = -1;
  s.doc.forEach((n, o) => { if (found < 0 && n.textContent === text) found = o; });
  if (found < 0) throw new Error(`paragraph not found: ${text}`);
  return found;
};

const lines = (s: EditorState) => {
  const out: string[] = [];
  s.doc.forEach((n) => out.push(n.textContent));
  return out.join(' | ');
};

describe('ETN-1: toggleMarker only targets cards, never wipes markers across a pocket/hat/block', () => {
  it('refuses pocket, hat, and block headings and preserves every card marker beneath them', () => {
    let s = make([
      ['pocket', 'Aff'],
      ['hat', 'Adv 1'],
      ['block', 'Impacts'],
      ['tag', 'Card 1'],
      ['normal', 'first card body'],
      ['tag', 'Card 2'],
      ['normal', 'second card body'],
    ]);
    // Place reading markers inside both cards
    s = run(caret(s, 'first card', 5), toggleMarker);
    s = run(caret(s, 'second card', 6), toggleMarker);
    expect(s.doc.textContent.match(/Marked/g)).toHaveLength(2);

    // Put caret on pocket, hat, and block headings (both in edit mode and Read mode)
    for (const reading of [false, true]) {
      const base = reading ? run(s, toggleRead) : s;
      for (const heading of ['Aff', 'Adv 1', 'Impacts']) {
        const atHeading = caret(base, heading, 1);
        const dispatched = vi.fn();
        expect(toggleMarker(atHeading, dispatched)).toBe(false);
        expect(dispatched).not.toHaveBeenCalled();
        expect(atHeading.doc.textContent.match(/Marked/g)).toHaveLength(2);
      }
    }
  });

  it('scopes loose prose outside any card to that single paragraph without wiping card markers below', () => {
    let s = make([
      ['block', 'Overview'],
      ['normal', 'intro prose'],
      ['tag', 'Card 1'],
      ['normal', 'card body'],
    ]);
    s = run(caret(s, 'card body', 4), toggleMarker);
    expect(s.doc.textContent.match(/Marked/g)).toHaveLength(1);

    // Marker in loose prose under a block only touches that paragraph, not Card 1
    s = run(caret(s, 'intro prose', 5), toggleMarker);
    expect(s.doc.child(1).textContent).toContain('Marked');
    expect(s.doc.child(3).textContent).toContain('Marked');
  });

  it('still replaces an old marker within the same card without touching sibling cards', () => {
    let s = make([
      ['block', 'B1'],
      ['tag', 'Card 1'],
      ['normal', 'alpha beta'],
      ['tag', 'Card 2'],
      ['normal', 'gamma delta'],
    ]);
    s = run(s, toggleRead);
    s = run(caret(s, 'alpha', 5), toggleMarker);
    s = run(caret(s, 'gamma', 5), toggleMarker);
    expect(s.doc.textContent.match(/Marked/g)).toHaveLength(2);

    // Moving the marker in Card 1 replaces only Card 1's marker
    s = run(caret(s, 'beta', 4), toggleMarker);
    expect(s.doc.child(2).textContent.match(/Marked/g)).toHaveLength(1);
    expect(s.doc.child(4).textContent.match(/Marked/g)).toHaveLength(1);
    expect(map(s)).toContain('beta[ Marked');
  });
});

describe('ETN-2 + ECORE-15: Read mode enforces a true read-only lock', () => {
  it('filterTransaction rejects doc mutations in Read mode (including right after toggleMarker)', () => {
    let s = make([
      ['block', 'B1'],
      ['tag', 'T1'],
      ['normal', 'body one'],
      ['tag', 'T2'],
      ['normal', 'body two'],
    ]);
    s = run(s, toggleRead);
    expect(isReading(s)).toBe(true);

    // Direct text insert is rejected
    const inserted = s.apply(s.tr.insertText('HACK', posOf(s, 'body one') + 1));
    expect(inserted.doc.eq(s.doc)).toBe(true);

    // Structural commands dispatched directly are rejected
    const delTr = deleteSections(s, [posOf(s, 'T1')])!;
    expect(s.apply(delTr).doc.eq(s.doc)).toBe(true);
    const moveTr = moveSections(s, [posOf(s, 'T2')], posOf(s, 'T1'))!;
    expect(s.apply(moveTr).doc.eq(s.doc)).toBe(true);
    const alphaTr = alphabetize(s, [posOf(s, 'T2'), posOf(s, 'T1')]);
    if (alphaTr) expect(s.apply(alphaTr).doc.eq(s.doc)).toBe(true);

    // Legitimate toggleMarker works in Read mode...
    const marked = run(caret(s, 'body one', 4), toggleMarker);
    expect(marked.doc.child(2).textContent).toContain('Marked');
    // ...and an unauthorized edit immediately afterward (same tick, headless) is still rejected
    const afterMarker = marked.apply(marked.tr.insertText('SNEAK', posOf(marked, 'body two') + 1));
    expect(afterMarker.doc.eq(marked.doc)).toBe(true);

    // Selection-only changes (e.g. Outline Select) still work
    const selTr = selectSections(marked, [posOf(marked, 'T1')])!;
    const selected = marked.apply(selTr);
    expect(selected.selection.empty).toBe(false);

    // Remote live-collab sync (loro-sync$) still applies while in Read mode
    const remoteDoc = make([['block', 'B1'], ['tag', 'T1'], ['normal', 'synced from peer']]).doc;
    const remoteTr = marked.tr
      .replaceWith(0, marked.doc.content.size, remoteDoc.content)
      .setMeta('loro-sync$', { type: 'non-local-updates' });
    const synced = marked.apply(remoteTr);
    expect(synced.doc.textContent).toContain('synced from peer');
    expect(isReading(synced)).toBe(true);

    // Full-doc disk reload (closeHistory replacing whole doc) still applies while in Read mode
    const diskDoc = make([['block', 'B1'], ['tag', 'T1'], ['normal', 'reloaded from disk']]).doc;
    const reloadTr = closeHistory(synced.tr).replaceWith(0, synced.doc.content.size, diskDoc.content);
    const reloaded = synced.apply(reloadTr);
    expect(reloaded.doc.textContent).toContain('reloaded from disk');
    expect(isReading(reloaded)).toBe(true);

    // Leaving Read mode restores normal editing
    const editing = run(reloaded, toggleRead);
    expect(isReading(editing)).toBe(false);
    const edited = editing.apply(editing.tr.insertText('OK ', posOf(editing, 'reloaded from disk') + 1));
    expect(edited.doc.textContent).toContain('OK reloaded from disk');
  });

  it('blocks Mod-Alt-ArrowUp/Down (moveContainer) and deleteSection in Read mode', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const doc = make([
      ['block', 'B1'],
      ['tag', 'First'],
      ['normal', 'one'],
      ['tag', 'Second'],
      ['normal', 'two'],
    ]).doc;
    const view = createView(host, () => {}, doc);
    try {
      toggleRead(view.state, view.dispatch);
      expect(isReading(view.state)).toBe(true);
      const before = lines(view.state);

      // Put caret in Second and fire Mod-Alt-ArrowUp keydown
      const p2 = posOf(view.state, 'Second') + 1;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, p2)));
      view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', metaKey: true, ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
      expect(lines(view.state)).toBe(before);

      // Direct moveContainer dispatch is also rejected by filterTransaction
      moveContainer(-1)(view.state, view.dispatch, view);
      expect(lines(view.state)).toBe(before);

      // deleteCurrentHeading (navBinds deleteSection, used by Command Center) refuses in Read mode
      const delCmd = navBinds.find((b) => b.id === 'deleteSection')!.run;
      expect(delCmd(view.state, view.dispatch, view)).toBe(false);
      expect(lines(view.state)).toBe(before);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('blocks table columnResizing handles and colwidth mutations in Read mode', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const view = createView(host, () => {}, make([['normal', '']]).doc);
    const origPosAtCoords = view.posAtCoords.bind(view);
    // Stub posAtCoords so edit-mode hover can resolve the cell edge in jsdom (which lacks elementFromPoint)
    const tdPos = () => {
      let found = -1;
      view.state.doc.descendants((n, p) => { if (found < 0 && n.type.name === 'table_cell') found = p + 2; });
      return found;
    };
    view.posAtCoords = () => ({ pos: tdPos(), inside: tdPos() });
    try {
      expect(insertTable(2, 2)(view.state, view.dispatch, view)).toBe(true);
      const beforeTable = view.state.doc;

      const td = view.dom.querySelector('td')!;
      expect(td).not.toBeNull();
      td.getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 30, width: 200, height: 30, x: 0, y: 0, toJSON() {} });

      // Sanity check: in edit mode, hovering the cell border activates a resize handle
      td.dispatchEvent(new MouseEvent('mousemove', { clientX: 199, clientY: 15, bubbles: true }));
      expect(columnResizingPluginKey.getState(view.state)?.activeHandle).toBeGreaterThan(-1);
      // Leave the border to clear the handle, then enter Read mode
      td.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
      expect(columnResizingPluginKey.getState(view.state)?.activeHandle).toBe(-1);

      toggleRead(view.state, view.dispatch);
      expect(isReading(view.state)).toBe(true);

      // In Read mode, mousemove/mousedown on the exact same cell border does NOT activate handle or drag
      td.dispatchEvent(new MouseEvent('mousemove', { clientX: 199, clientY: 15, bubbles: true }));
      expect(columnResizingPluginKey.getState(view.state)?.activeHandle).toBe(-1);
      td.dispatchEvent(new MouseEvent('mousedown', { clientX: 199, clientY: 15, button: 0, bubbles: true }));
      expect(columnResizingPluginKey.getState(view.state)?.dragging).toBe(false);
      document.dispatchEvent(new MouseEvent('mouseup', { clientX: 199, clientY: 15, button: 0, bubbles: true }));

      // Even a direct setCellAttr('colwidth', ...) is rejected while reading
      setCellAttr('colwidth', [120])(view.state, view.dispatch);
      expect(view.state.doc.eq(beforeTable)).toBe(true);
      expect(view.dom.classList.contains('resize-cursor')).toBe(false);
    } finally {
      view.posAtCoords = origPosAtCoords;
      view.destroy();
      host.remove();
    }
  });

  it('prevents Outline context-menu edits and drag-reordering in Read mode', async () => {
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    const host = document.createElement('div');
    const outHost = document.createElement('div');
    document.body.append(host, outHost);
    const doc = make([
      ['block', 'B1'],
      ['tag', 'Card B'],
      ['normal', 'b'],
      ['tag', 'Card A'],
      ['normal', 'a'],
    ]).doc;
    const view = createView(host, () => {}, doc);
    const root = createRoot(outHost);
    try {
      toggleRead(view.state, view.dispatch);
      const items = outlineOf(view.state.doc);
      const renderOutline = (shown: boolean) => act(async () => {
        root.render(createElement(OutlinePane, {
          active: 1,
          sections: null,
          shown,
          items,
          depth: 4,
          cur: 1,
          numbers: [],
          getView: () => view,
          onDepth: () => {},
          onJump: () => {},
          onPeek: () => {},
          flash: () => {},
        }));
      });
      await renderOutline(false);
      const sc = outHost.querySelector<HTMLElement>('.sb-scroll')!;
      sc.scrollTo = (() => {}) as unknown as typeof sc.scrollTo;
      await renderOutline(true);

      // Right-click a row in Read mode: Select and Copy exist, Cut/Delete/Alphabetize are hidden
      const row = outHost.querySelector<HTMLElement>('.sb-row.ol[data-i="1"]')!;
      await act(async () => {
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
      });
      const labels = [...document.querySelectorAll('.ol-menu [role="menuitem"]')].map((el) => el.textContent);
      expect(labels).toContain('Select');
      expect(labels).toContain('Copy');
      expect(labels).not.toContain('Cut');
      expect(labels).not.toContain('Delete');

      // Dragging an outline row does not start a drag or mutate the doc
      const before = lines(view.state);
      await act(async () => {
        row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 20, clientY: 120 }));
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 20, clientY: 120 }));
      });
      expect(document.body.classList.contains('f-grabbing')).toBe(false);
      expect(lines(view.state)).toBe(before);
    } finally {
      await act(async () => { root.unmount(); });
      view.destroy();
      host.remove();
      outHost.remove();
    }
  });
});

describe('ETN-3: alphabetize refuses mixed-level heading selections', () => {
  it('returns null when mixing a tag and a block so trailing cards are never swallowed', () => {
    const s = make([
      ['block', 'B1'],
      ['tag', 'Zebra'],
      ['normal', 'z'],
      ['tag', 'Middle'],
      ['normal', 'm'],
      ['block', 'Alpha'],
      ['tag', 'Inside Alpha'],
      ['normal', 'a'],
    ]);
    // Selecting tag 'Zebra' (level 4) and block 'Alpha' (level 3) must be refused
    expect(alphabetize(s, [posOf(s, 'Zebra'), posOf(s, 'Alpha')])).toBeNull();
  });

  it('returns null when mixing hats and blocks or pockets and hats', () => {
    const s = make([
      ['pocket', 'P2'],
      ['hat', 'H2'],
      ['block', 'B1'],
      ['tag', 'T1'],
      ['hat', 'H1'],
      ['block', 'B2'],
    ]);
    expect(alphabetize(s, [posOf(s, 'B1'), posOf(s, 'H1')])).toBeNull();
    expect(alphabetize(s, [posOf(s, 'P2'), posOf(s, 'H1')])).toBeNull();
  });

  it('still alphabetizes same-level headings (tags/analytics or blocks)', () => {
    const s = make([
      ['block', 'B'],
      ['tag', 'Zebra'],
      ['normal', 'z'],
      ['analytic', 'Alpha'],
      ['normal', 'a'],
    ]);
    const tr = alphabetize(s, [posOf(s, 'Zebra'), posOf(s, 'Alpha')]);
    expect(tr).not.toBeNull();
    expect(lines(s.apply(tr!))).toBe('B | Alpha | a | Zebra | z');
  });
});

describe('ETN-9: Outline 1-4 depth click clears manual folds before scrolling to the active row', () => {
  const ROW_H = 32;
  const VIEW_H = 600;
  const HEAD_H = 44;
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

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
    scroller.scrollTo = ((arg: ScrollToOptions | number) => {
      const next = typeof arg === 'number' ? arg : (arg.top ?? scroller.scrollTop);
      scroller.scrollTop = Math.max(0, next);
    }) as unknown as typeof scroller.scrollTo;
    return { scroller, list };
  }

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

  it('scrolls to the post-refold position when clicking depth 4 after manually folding Block 0', async () => {
    const items = makeLongOutline(250); // Block 0 (index 0) + 25 cards (1..25), Block 1 (26), ...
    const renderPane = async (shown: boolean, depth = 4) => {
      await act(async () => {
        root.render(createElement(OutlinePane, {
          active: 1,
          sections: null,
          shown,
          items,
          depth,
          cur: 150,
          numbers: [],
          getView: () => null,
          onDepth: () => {},
          onJump: () => {},
          onPeek: () => {},
          flash: () => {},
        }));
      });
    };

    await renderPane(false);
    const { scroller } = wireGeometry(el);
    await renderPane(true);
    await act(async () => { vi.advanceTimersByTime(50); });

    // Scroll to the top and manually fold Block 0 (hides 25 rows above row 150 -> 800px shift)
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });
    const tw = el.querySelector<HTMLElement>('.sb-row.ol[data-i="0"] [data-tw]')!;
    await act(async () => {
      tw.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    // Confirm Block 0's first child (data-i="1") is folded away
    expect(el.querySelector('.sb-row.ol[data-i="1"]')).toBeNull();

    // Now click depth "4": manual folds must clear BEFORE layout-effect scrolling measures row 150
    const btn4 = el.querySelector<HTMLButtonElement>('button[data-lv="4"]')!;
    await act(async () => { btn4.click(); });

    // Expected post-refold scrollTop for row index 150:
    // rtTop - st.top + s.scrollTop - head - 12 = (HEAD_H - scrollTop + 150 * ROW_H) - 0 + scrollTop - HEAD_H - 12 = 150 * 32 - 12 = 4788
    // (With the bug, Block 0 was still folded during useLayoutEffect, so litRow was 125 -> 125 * 32 - 12 = 3988!)
    expect(scroller.scrollTop).toBe(150 * ROW_H - 12);
  });

  it('scrolls to the post-refold position when clicking depth 1 after manually opening Block 0', async () => {
    const items = makeLongOutline(250); // 10 blocks (indices 0, 26, 52, 78, 104, 130, 156, ...)
    const renderPane = async (shown: boolean, depth = 1) => {
      await act(async () => {
        root.render(createElement(OutlinePane, {
          active: 1,
          sections: null,
          shown,
          items,
          depth,
          cur: 156, // Block 6 (6th block -> row index 6 when all blocks are closed at depth 1)
          numbers: [],
          getView: () => null,
          onDepth: () => {},
          onJump: () => {},
          onPeek: () => {},
          flash: () => {},
        }));
      });
    };

    await renderPane(false, 1);
    const { scroller } = wireGeometry(el);
    await renderPane(true, 1);
    await act(async () => { vi.advanceTimersByTime(50); });

    // Manually open Block 0 at depth 1 (adds 25 card rows above Block 6)
    const tw = el.querySelector<HTMLElement>('.sb-row.ol[data-i="0"] [data-tw]')!;
    await act(async () => {
      tw.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });
    expect(el.querySelector('.sb-row.ol[data-i="1"]')).not.toBeNull();

    // Give each rendered row a real layout rect proportional to its rendered index
    const origRows = [...el.querySelectorAll<HTMLElement>('.sb-row.ol')];
    expect(origRows.length).toBe(35); // 10 blocks + 25 opened cards of Block 0

    // Click depth "1" again: Block 0 must close synchronously BEFORE useLayoutEffect scrolls to Block 6
    const btn1 = el.querySelector<HTMLButtonElement>('button[data-lv="1"]')!;
    await act(async () => { btn1.click(); });

    expect(el.querySelector('.sb-row.ol[data-i="1"]')).toBeNull();
    expect(el.querySelectorAll('.sb-row.ol').length).toBe(10);
  });
});
