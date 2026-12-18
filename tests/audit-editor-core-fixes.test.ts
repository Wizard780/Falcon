import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fragment, Slice } from 'prosemirror-model';
import { GapCursor } from 'prosemirror-gapcursor';
import { TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { cleanPastedHTML } from '../src/editor/paste';
import { insertContent } from '../src/editor/linked-insert';
import { clearFormatting, insertPlainText, toggleBold, toggleCase } from '../src/editor/commands';
import { createState, docFromHTML, markMap, swapState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { topChildAt } from '../src/editor/window';
import { cardIndex } from '../src/editor/card-links';
import { onPrefs, P, pref, resetPrefs, setPref } from '../src/editor/prefs';
import { repairNode } from '../src/editor/repair';
import { readKey, toggleRead } from '../src/editor/read';
import { qcKey } from '../src/editor/quick-cards/ghost';
import { saveCards, type QuickCard } from '../src/editor/quick-cards/store';
import { at, caret, make, map, run, select } from './helpers';

const tableNode = () =>
  schema.nodes.table.create(null, [
    schema.nodes.table_row.create(null, [
      schema.nodes.table_cell.create(null, [schema.nodes.paragraph.create(null, [schema.text('cell')])]),
    ]),
  ]);

const docWithTable = () =>
  createState(
    schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('First tag')]),
      tableNode(),
      schema.node('paragraph', { style: 'normal' }, [schema.text('After table')]),
    ]),
  );

describe('EDT-1: inert HTML parsing & XSS stripping in linked-insert / paste', () => {
  it('strips scripts, iframes, on* handlers and javascript: URLs even on OWN fast path', () => {
    const dirty =
      '<p class="f-normal" onclick="window.__xss=1">' +
      '<img class="f-image" src="https://example.com/a.png" onerror="window.__xss=2">' +
      '<a href="javascript:alert(1)" onmouseover="window.__xss=3">link</a>' +
      '<script>window.__xss=4</script><iframe src="https://evil.example"></iframe>safe' +
      '</p>';
    const cleaned = cleanPastedHTML(dirty);
    expect(cleaned).not.toMatch(/on(click|error|mouseover)\s*=/i);
    expect(cleaned).not.toMatch(/javascript:/i);
    expect(cleaned).not.toMatch(/<script/i);
    expect(cleaned).not.toMatch(/<iframe/i);
    expect(cleaned).toContain('safe');
  });

  it('insertContent parses via inert DOMParser rather than live-document div.innerHTML', () => {
    const createSpy = vi.spyOn(document, 'createElement');
    const frag = insertContent(
      '<p class="f-tag" data-style="tag" onload="window.__xss=1">My Tag</p><p class="f-normal"><img src="https://example.com/x.png" onerror="window.__xss=2">Body</p>',
      '',
    );
    expect(createSpy).not.toHaveBeenCalledWith('div');
    createSpy.mockRestore();
    expect(frag).not.toBeNull();
    expect(frag!.childCount).toBe(2);
    expect(frag!.child(0).attrs.style).toBe('tag');
    expect(frag!.child(0).textContent).toBe('My Tag');
    expect(frag!.child(1).textContent).toContain('Body');
  });
});

describe('ECORE-1: topKids() excludes .qc-phantom widgets', () => {
  it('does not shift topChildAt indices when a .qc-phantom sibling sits inside view.dom', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [schema.text('First')]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('Second')]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('Third')]),
    ]);
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: createState(doc) });
    try {
      const paras = Array.from(view.dom.children) as HTMLElement[];
      expect(paras).toHaveLength(3);
      paras.forEach((el, i) => {
        el.getBoundingClientRect = () =>
          ({ top: i * 30, bottom: (i + 1) * 30, left: 0, right: 400, width: 400, height: 30, x: 0, y: i * 30, toJSON: () => ({}) }) as DOMRect;
      });
      // Mount a .qc-phantom directly inside view.dom after paragraph 0 (just like multi-para quick card preview)
      const phantom = document.createElement('div');
      phantom.className = 'qc-phantom';
      phantom.getBoundingClientRect = () =>
        ({ top: 30, bottom: 130, left: 0, right: 400, width: 400, height: 100, x: 0, y: 30, toJSON: () => ({}) }) as DOMRect;
      view.dom.insertBefore(phantom, paras[1]);

      // Paragraph 1 starts at doc pos 7 ("First" = 5 + 2), paragraph 2 starts at doc pos 15 ("Second" = 6 + 2)
      const pos0 = 0;
      const pos1 = doc.child(0).nodeSize;
      const pos2 = pos1 + doc.child(1).nodeSize;
      expect(topChildAt(view, 10)).toBe(pos0);
      expect(topChildAt(view, 40)).toBe(pos1);
      expect(topChildAt(view, 70)).toBe(pos2);
    } finally {
      view.destroy();
      host.remove();
    }
  });
});

describe('ECORE-2: clearFormatting (F12) guards depth-0 GapCursor', () => {
  it('returns false and leaves all headings and marks intact on a GapCursor beside a table', () => {
    const s0 = docWithTable();
    // Apply bold to the paragraph after the table so we verify marks survive too
    const boldStart = at(s0, 'After');
    const s1 = s0.apply(s0.tr.addMark(boldStart, boldStart + 5, schema.marks.bold.create()));
    const gapPos = s1.doc.child(0).nodeSize; // depth-0 boundary right before the table
    const onGap = s1.apply(s1.tr.setSelection(new GapCursor(s1.doc.resolve(gapPos))));
    expect(onGap.selection.$from.depth).toBe(0);

    const dispatched = vi.fn();
    expect(clearFormatting(onGap, dispatched)).toBe(false);
    expect(dispatched).not.toHaveBeenCalled();
    expect(onGap.doc.child(0).attrs.style).toBe('tag');
    expect(markMap(onGap.doc)).toContain('[After]{bold}');
  });
});

describe('ECORE-3: toggleBold checks actual selection marks and storedMarks', () => {
  const cite = schema.marks.cite.create();

  it('bolds normal text selected immediately after an inclusive cite', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('Smith 24', [cite]),
        schema.text(' qualifications here'),
      ]),
    ]);
    const s = select(createState(doc), ' qualifications');
    const after = run(s, toggleBold);
    expect(map(after)).toBe('normal: [Smith 24]{cite} [qualifications]{bold} here');
  });

  it('unbolds an inline cite preceded by normal text', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('See '),
        schema.text('Smith 24', [cite]),
        schema.text(' for details'),
      ]),
    ]);
    const s = select(createState(doc), 'Smith 24');
    const after = run(s, toggleBold);
    expect(map(after)).toBe('normal: See [Smith 24]{cite+unbold} for details');
  });

  it('respects storedMarks on a collapsed cursor right after a cite', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('Smith 24', [cite]),
        schema.text(' rest'),
      ]),
    ]);
    let s = caret(createState(doc), ' rest', 0);
    // Stored marks cleared (escaped cite) -> Mod-B should add bold, not unbold
    s = s.apply(s.tr.setStoredMarks([]));
    const after = run(s, toggleBold);
    expect(after.storedMarks?.some((m) => m.type === schema.marks.bold)).toBe(true);
    expect(after.storedMarks?.some((m) => m.type === schema.marks.unbold)).toBe(false);
  });
});

describe('ECORE-4: insertPlainText handles empty normalized text and GapCursor', () => {
  afterEach(() => resetPrefs());

  it('returns false without throwing RangeError when pastedText normalizes to empty string', () => {
    setPref(P.pasteCondense, true);
    setPref(P.condense, 'merge');
    const s = caret(make([['normal', 'hello']]), 'hello', 2);
    const dispatched = vi.fn();
    expect(() => insertPlainText('   ')(s, dispatched)).not.toThrow();
    expect(insertPlainText('   ')(s, dispatched)).toBe(false);
    expect(insertPlainText('   \n   ')(s, dispatched)).toBe(false);
    expect(insertPlainText('')(s, dispatched)).toBe(false);
    expect(dispatched).not.toHaveBeenCalled();
  });

  it('pastes multi-line plain text at a GapCursor beside a table instead of jumping to doc start', () => {
    setPref(P.pasteCondense, false);
    const s0 = docWithTable();
    const afterTablePos = s0.doc.child(0).nodeSize + s0.doc.child(1).nodeSize;
    const onGap = s0.apply(s0.tr.setSelection(new GapCursor(s0.doc.resolve(afterTablePos))));
    const after = run(onGap, insertPlainText('Line one\nLine two'));
    // First child is still "First tag", second is still the table, followed by the two inserted lines
    expect(after.doc.child(0).textContent).toBe('First tag');
    expect(after.doc.child(1).type.name).toBe('table');
    expect(after.doc.child(2).textContent).toBe('Line one');
    expect(after.doc.child(3).textContent).toBe('Line two');
    expect(after.doc.child(4).textContent).toBe('After table');
  });
});

describe('ECORE-5: async image guards & no refetch on tab switch', () => {
  const realFetch = globalThis.fetch;
  const realFileReader = globalThis.FileReader;
  const realImage = globalThis.Image;

  afterEach(() => {
    vi.stubGlobal('fetch', realFetch);
    vi.stubGlobal('FileReader', realFileReader);
    vi.stubGlobal('Image', realImage);
  });

  it('does not re-fetch pasted web images when switching tabs and back', () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      fetched.push(url);
      return Promise.resolve({ ok: false });
    });
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: createState(docFromHTML('<p>Tab A</p>')) });
    const tabB = createState(docFromHTML('<p>Tab B</p>'));
    try {
      view.dispatch(
        view.state.tr
          .replaceSelection(new Slice(Fragment.from(schema.nodes.image.create({ src: 'https://site.example/once.png' })), 0, 0))
          .setMeta('uiEvent', 'paste'),
      );
      expect(fetched).toEqual(['https://site.example/once.png']);
      const tabA = view.state;
      // Switch to Tab B and back to Tab A: must not re-fetch
      swapState(view, tabB);
      swapState(view, tabA);
      expect(fetched).toEqual(['https://site.example/once.png']);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('embedWebImages does not dispatch into a different tab or read mode after async fetch resolves', async () => {
    let resolveFetch!: (v: unknown) => void;
    vi.stubGlobal('fetch', () => new Promise((r) => { resolveFetch = r; }));
    vi.stubGlobal('FileReader', class {
      result = 'data:image/png;base64,AAAA';
      onload: (() => void) | null = null;
      readAsDataURL() { queueMicrotask(() => this.onload?.()); }
    });
    vi.stubGlobal('Image', class {
      naturalWidth = 100;
      naturalHeight = 50;
      onload: (() => void) | null = null;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    });

    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: createState(docFromHTML('<p>Tab A</p>')) });
    const tabB = createState(docFromHTML('<p>Tab B <img src="https://site.example/shared.png"></p>'));
    try {
      view.dispatch(
        view.state.tr
          .replaceSelection(new Slice(Fragment.from(schema.nodes.image.create({ src: 'https://site.example/shared.png' })), 0, 0))
          .setMeta('uiEvent', 'paste'),
      );
      // Switch to Tab B (which happens to have the same image URL) before fetch completes
      swapState(view, tabB);
      resolveFetch({ ok: true, blob: () => Promise.resolve(new Blob(['x'], { type: 'image/png' })) });
      await new Promise((r) => setTimeout(r, 20));
      // Tab B must remain untouched
      expect(view.state).toBe(tabB);
      let imgSrc = '';
      view.state.doc.descendants((n) => { if (n.type.name === 'image') imgSrc = n.attrs.src; });
      expect(imgSrc).toBe('https://site.example/shared.png');
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('insertFiles clamps dropped pos if doc shrinks mid-read, and aborts if read mode turns on', async () => {
    let finishRead!: () => void;
    vi.stubGlobal('FileReader', class {
      result = 'data:image/png;base64,AAAA';
      onload: (() => void) | null = null;
      readAsDataURL() { finishRead = () => this.onload?.(); }
    });
    vi.stubGlobal('Image', class {
      naturalWidth = 80;
      naturalHeight = 40;
      onload: (() => void) | null = null;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    });

    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: createState(docFromHTML('<p>Long paragraph text here for drop position</p>')) });
    try {
      const origEnd = view.state.doc.content.size - 1;
      view.posAtCoords = () => ({ pos: origEnd, inside: 0 });
      const file = new File(['x'], 'pic.png', { type: 'image/png' });
      const ev = { preventDefault: vi.fn(), clientX: 10, clientY: 10, dataTransfer: { files: [file] } } as unknown as DragEvent;
      view.someProp('handleDrop', (f) => f(view, ev, Slice.empty, false));
      // Shrink document while FileReader is pending so origEnd is now out of bounds
      view.dispatch(view.state.tr.delete(1, origEnd));
      expect(origEnd).toBeGreaterThan(view.state.doc.content.size);
      finishRead();
      await new Promise((r) => setTimeout(r, 20));
      let hasImg = false;
      view.state.doc.descendants((n) => { if (n.type.name === 'image') hasImg = true; });
      expect(hasImg).toBe(true);

      // Now turn on read mode mid-drop: must not dispatch an insert
      const beforeRead = view.state.doc;
      view.someProp('handleDrop', (f) => f(view, ev, Slice.empty, false));
      toggleRead(view.state, (tr) => view.dispatch(tr));
      expect(readKey.getState(view.state)?.on).toBe(true);
      finishRead();
      await new Promise((r) => setTimeout(r, 20));
      expect(view.state.doc.eq(beforeRead)).toBe(true);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('ImageView ownSize aborts cleanly if view is destroyed or enters read mode while loading', async () => {
    let finishImg!: () => void;
    vi.stubGlobal('Image', class {
      naturalWidth = 300;
      naturalHeight = 150;
      onload: (() => void) | null = null;
      set src(_v: string) { finishImg = () => this.onload?.(); }
    });

    const imgDoc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.nodes.image.create({ src: 'data:image/png;base64,AAAA', width: 100, height: 50 }),
      ]),
    ]);
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: createState(imgDoc) });
    try {
      const handle = view.dom.querySelector('.f-img-handle') as HTMLElement;
      expect(handle).not.toBeNull();
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      // Enter read mode while naturalSize is pending
      toggleRead(view.state, (tr) => view.dispatch(tr));
      finishImg();
      await new Promise((r) => setTimeout(r, 15));
      expect(view.state.doc.child(0).child(0).attrs.width).toBe(100);

      // Exit read mode, start ownSize again, then destroy view while pending
      toggleRead(view.state, (tr) => view.dispatch(tr));
      const handle2 = view.dom.querySelector('.f-img-handle') as HTMLElement;
      handle2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      view.destroy();
      expect(() => finishImg()).not.toThrow();
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      if (!view.isDestroyed) view.destroy();
      host.remove();
    }
  });
});

describe('ECORE-6: paraUnit guards depth-0 triple-click and drag', () => {
  it('triple-clicking below the last line selects only the last paragraph, not the whole document', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [schema.text('First paragraph')]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('Last paragraph')]),
    ]);
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: createState(doc) });
    try {
      // Simulate posAtCoords returning depth-0 end-of-doc position (below last line)
      view.posAtCoords = () => ({ pos: view.state.doc.content.size, inside: -1 });
      const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 3, clientX: 20, clientY: 200 });
      view.dom.dispatchEvent(ev);
      window.dispatchEvent(new MouseEvent('mouseup'));

      const { from, to } = view.state.selection;
      expect(view.state.doc.textBetween(from, to)).toBe('Last paragraph');
      expect(from).toBeGreaterThan(0);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('triple-clicking at a depth-0 table outer edge does not select the whole document', () => {
    const s0 = docWithTable();
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: s0 });
    try {
      const beforeTable = s0.doc.child(0).nodeSize; // depth-0 boundary between First tag and table
      view.posAtCoords = () => ({ pos: beforeTable, inside: -1 });
      view.dom.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 3, clientX: 5, clientY: 50 }));
      window.dispatchEvent(new MouseEvent('mouseup'));

      const { from, to } = view.state.selection;
      expect(to - from).toBeLessThan(view.state.doc.content.size);
      expect(view.state.doc.textBetween(from, to)).toBe('First tag');
    } finally {
      view.destroy();
      host.remove();
    }
  });
});

describe('ECORE-14: toggleCase (Shift-F3) punctuation prefix & paragraph breaks', () => {
  it('does not get stuck on punctuation-prefixed lowercase words', () => {
    const s0 = select(make([['normal', '“hello” (world)']]), '“hello” (world)');
    const s1 = run(s0, toggleCase);
    expect(s1.doc.textContent).toBe('“HELLO” (WORLD)');
    const s2 = run(s1, toggleCase);
    expect(s2.doc.textContent).toBe('“Hello” (World)');
    const s3 = run(s2, toggleCase);
    expect(s3.doc.textContent).toBe('“hello” (world)');
  });

  it('resets word-start tracking across paragraph breaks in Title Case', () => {
    const s0 = make([['normal', 'FIRST LINE'], ['normal', 'SECOND LINE']]);
    const sel = s0.apply(s0.tr.setSelection(TextSelection.create(s0.doc, 1, s0.doc.content.size - 1)));
    const titled = run(sel, toggleCase);
    expect(titled.doc.child(0).textContent).toBe('First Line');
    expect(titled.doc.child(1).textContent).toBe('Second Line');
  });
});

describe('ECORE-16: single storage listener in prefs.ts & image crop validation in repair.ts', () => {
  afterEach(() => resetPrefs());

  it('fires onPrefs exactly once per storage event (pref key, falcon.themes, and clear)', () => {
    const cb = vi.fn();
    const off = onPrefs(cb);
    try {
      window.dispatchEvent(new StorageEvent('storage', { key: P.smartPaste.key }));
      expect(cb).toHaveBeenCalledTimes(1);

      window.dispatchEvent(new StorageEvent('storage', { key: 'falcon.themes' }));
      expect(cb).toHaveBeenCalledTimes(2);

      // Generic Event('storage') with undefined key (used by test harness) clears cache and fires once
      setPref(P.reduceMotion, true);
      cb.mockClear();
      localStorage.removeItem(P.reduceMotion.key);
      window.dispatchEvent(new Event('storage'));
      expect(cb).toHaveBeenCalledTimes(1);
      expect(pref(P.reduceMotion)).toBe(false);
    } finally {
      off();
    }
  });

  it('repairNode rejects malformed image.attrs.crop and keeps valid crops', () => {
    const src = 'data:image/png;base64,AAAA';
    const bad1 = schema.nodes.image.create({ src, width: 100, height: 80, crop: { l: 0.6, t: 0, r: 0.4, b: 0 } });
    const bad2 = schema.nodes.image.create({ src, width: 100, height: 80, crop: { l: -0.1, t: 0, r: 0.2, b: 0 } });
    const bad3 = schema.nodes.image.create({ src, width: 100, height: 80, crop: { l: 0.1, t: Number.NaN, r: 0.1, b: 0 } });
    const good = schema.nodes.image.create({ src, width: 100, height: 80, crop: { l: 0.1, t: 0.1, r: 0.2, b: 0.2 } });

    expect(repairNode(bad1)?.attrs.crop).toBeNull();
    expect(repairNode(bad2)?.attrs.crop).toBeNull();
    expect(repairNode(bad3)?.attrs.crop).toBeNull();
    expect(repairNode(good)?.attrs.crop).toEqual({ l: 0.1, t: 0.1, r: 0.2, b: 0.2 });
  });
});

describe('EDT-6: card-links citeRun collects all cite-marked runs across a cite line', () => {
  const cite = schema.marks.cite.create();
  const bold = schema.marks.bold.create();

  it('indexes multi-author cites with bold co-authors between lead author and year', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Grid collapses')]),
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('Smith', [cite]),
        schema.text(' and Jones ', [bold]),
        schema.text('24', [cite]),
        schema.text(' (MIT Energy Initiative)'),
      ]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('Body text.')]),
    ]);
    const idx = cardIndex(doc);
    expect(idx.cards.has('smith 24')).toBe(true);
    expect(idx.cards.get('smith 24')![0].name).toBe('Smith 24');
  });

  it('indexes separately cite-marked author and year runs', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Compute governance works')]),
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('Clare', [cite]),
        schema.text(' '),
        schema.text('23', [cite]),
        schema.text(' (80,000 Hours)'),
      ]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('Body text.')]),
    ]);
    const idx = cardIndex(doc);
    expect(idx.cards.has('clare 23')).toBe(true);
  });
});

describe('EDT-11: quick-card qc-new accent wash clears after switching tabs within 1.4s', () => {
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('clears expired wash on Tab A when returning after >1.4s on Tab B without re-flashing', () => {
    vi.useFakeTimers();
    const PERM: QuickCard = {
      id: 'perm',
      key: '!perm',
      name: 'Perm do both',
      tags: [],
      content: [{ type: 'paragraph', attrs: { style: 'normal', indent: 0 }, content: [{ type: 'text', text: 'Perm do both' }] }],
      source: '',
      createdAt: 1,
      updatedAt: 1,
    };
    saveCards([PERM]);

    const docA = schema.node('doc', null, [schema.node('paragraph', { style: 'normal' }, [schema.text('!perm')])]);
    let stateA = createState(docA);
    stateA = stateA.apply(stateA.tr.setSelection(TextSelection.create(stateA.doc, stateA.doc.content.size - 1)));
    const stateB = createState(schema.node('doc', null, [schema.node('paragraph', { style: 'normal' }, [schema.text('Tab B')])]));

    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView(host, { state: stateA });
    try {
      // Trigger expansion on Space -> sets wash with 1400ms lifetime
      const ev = new KeyboardEvent('keydown', { key: ' ', cancelable: true });
      view.someProp('handleKeyDown', (f) => f(view, ev));
      expect(qcKey.getState(view.state)?.wash).not.toBeNull();
      expect(view.dom.querySelector('.qc-new')).not.toBeNull();

      // Switch to Tab B within 1.4s
      const washedA = view.state;
      vi.advanceTimersByTime(500);
      swapState(view, stateB);

      // Stay on Tab B past the 1.4s expiry
      vi.advanceTimersByTime(1500);

      // Return to Tab A: decoration must not re-flash and wash must clear immediately
      swapState(view, washedA);
      expect(view.dom.querySelector('.qc-new')).toBeNull();
      vi.advanceTimersByTime(10);
      expect(qcKey.getState(view.state)?.wash).toBeNull();
      expect(view.dom.querySelector('.qc-new')).toBeNull();
    } finally {
      view.destroy();
      host.remove();
    }
  });
});
