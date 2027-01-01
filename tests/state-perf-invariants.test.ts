import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { Plugin, TextSelection, type EditorState } from 'prosemirror-state';
import { EditorView, type Decoration, type DecorationSet } from 'prosemirror-view';
import { undo } from 'prosemirror-history';
import { createState } from '../src/editor/editor';
import { schema, type ParaStyle } from '../src/editor/schema';
import {
  findInfo,
  findPlugin,
  findRequest,
  replaceAll,
  replaceOne,
  requestFind,
  setQuery,
  step,
} from '../src/editor/find';
import {
  isReading,
  READ_ALLOW_META,
  readPlugin,
  readView,
  toggleMarker,
  toggleRead,
} from '../src/editor/read';
import { childOffsets, windowKey } from '../src/editor/window';
import { deleteSections } from '../src/editor/nav/sections';
import { numberMarks, outlineNumbers, toggleRole } from '../src/editor/nav/numbering';
import { buildOutline, readWords } from '../src/editor/outline';
import { selectionRead, selectionState } from '../src/ui/selection-state';
import { packDocForHistory, unpackDocFromHistory } from '../src/editor/version-history';
import { caret, make, run, select } from './helpers';

const require = createRequire(import.meta.url);
const { createDebateStore } = require('../electron/debate/store.cjs');
const { codeMatches } = require('../electron/debate/caselist.cjs');

const decoClass = (d: Decoration): string =>
  (d as unknown as { type: { attrs?: { class?: string } } }).type.attrs?.class ?? '';

function viewOf(paras: [ParaStyle, string, boolean?][]) {
  const doc = schema.node(
    'doc',
    null,
    paras.map(([style, text, cite]) =>
      schema.node('paragraph', { style }, text ? [schema.text(text, cite ? [schema.marks.cite.create()] : [])] : []),
    ),
  );
  return new EditorView(document.createElement('div'), { state: createState(doc) });
}

function paraPos(state: EditorState, text: string): number {
  let found = -1;
  state.doc.forEach((n, off) => {
    if (found < 0 && n.textContent === text) found = off;
  });
  if (found < 0) throw new Error(`missing paragraph: ${text}`);
  return found;
}

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-invariants-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  Object.assign(findRequest, { replace: undefined, byPosition: undefined });
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('state-machine & performance invariants', () => {
  it('1. requestFind clones its payload so FindBar clearing findRequest does not mutate shared callers', () => {
    const sharedReplace: { replace?: boolean; byPosition?: boolean } = { replace: true };
    const sharedPos: { replace?: boolean; byPosition?: boolean } = { byPosition: true };
    const sharedBoth: { replace?: boolean; byPosition?: boolean } = { replace: true, byPosition: true };

    let events = 0;
    const onFind = () => { events++; };
    window.addEventListener('falcon-find', onFind);
    try {
      requestFind(sharedReplace);
      expect(findRequest).toEqual({ replace: true });
      expect(findRequest).not.toBe(sharedReplace);
      // Mirror FindBar.tsx clearing findRequest in place
      Object.assign(findRequest, { replace: undefined, byPosition: undefined });
      expect(sharedReplace).toEqual({ replace: true });

      requestFind(sharedReplace);
      expect(findRequest).toEqual({ replace: true });

      requestFind(sharedPos);
      expect(findRequest).toEqual({ byPosition: true });
      Object.assign(findRequest, { replace: undefined, byPosition: undefined });
      expect(sharedPos).toEqual({ byPosition: true });
      requestFind(sharedPos);
      expect(findRequest).toEqual({ byPosition: true });

      requestFind(sharedBoth);
      Object.assign(findRequest, { replace: undefined, byPosition: undefined });
      expect(sharedBoth).toEqual({ replace: true, byPosition: true });
      requestFind(sharedBoth);
      expect(findRequest).toEqual({ replace: true, byPosition: true });

      expect(events).toBe(6);
    } finally {
      window.removeEventListener('falcon-find', onFind);
    }
  });

  it('2. replaceAll returns 0 and leaves doc unchanged in read mode or when a transaction is rejected', () => {
    const v = viewOf([
      ['tag', 'Nuclear tag'],
      ['normal', 'nuclear body text'],
    ]);
    try {
      setQuery(v, 'nuclear');
      expect(findInfo(v.state)!.matches).toHaveLength(2);

      toggleRead(v.state, v.dispatch);
      expect(isReading(v.state)).toBe(true);
      const beforeRead = v.state.doc;
      expect(replaceAll(v, 'atomic')).toBe(0);
      expect(v.state.doc).toBe(beforeRead);
      expect(v.state.doc.textContent).toBe('Nuclear tagnuclear body text');

      // Exit read mode and attach a plugin that rejects doc-changing transactions
      toggleRead(v.state, v.dispatch);
      expect(isReading(v.state)).toBe(false);
      const blocker = new Plugin({ filterTransaction: (tr) => !tr.docChanged });
      v.updateState(v.state.reconfigure({ plugins: [...v.state.plugins, blocker] }));
      const beforeBlocked = v.state.doc;
      expect(replaceAll(v, 'atomic')).toBe(-1);
      expect(v.state.doc).toBe(beforeBlocked);
    } finally {
      v.destroy();
    }
  });

  it('3. readPlugin filterTransaction blocks ordinary edits in read mode while allowing toggleMarker (READ_ALLOW_META)', () => {
    const v = viewOf([
      ['tag', 'Climate advantage'],
      ['normal', 'Highlighted card body text'],
    ]);
    try {
      // Place cursor inside body paragraph
      const bodyStart = paraPos(v.state, 'Highlighted card body text') + 1;
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, bodyStart + 5)));
      toggleRead(v.state, v.dispatch);
      expect(isReading(v.state)).toBe(true);

      const lockedDoc = v.state.doc;
      v.dispatch(v.state.tr.insertText('BLOCKED', v.state.selection.from));
      expect(v.state.doc).toBe(lockedDoc);
      expect(v.state.doc.textContent).not.toContain('BLOCKED');

      // Explicit READ_ALLOW_META and toggleMarker are permitted in read mode
      expect(toggleMarker(v.state, v.dispatch)).toBe(true);
      expect(v.state.doc).not.toBe(lockedDoc);
      expect(v.state.doc.textContent).toMatch(/Marked/);
      expect(isReading(v.state)).toBe(true);

      // Calling toggleMarker again while on the marker removes it cleanly
      expect(toggleMarker(v.state, v.dispatch)).toBe(true);
      expect(v.state.doc.textContent).not.toMatch(/Marked/);

      // Direct READ_ALLOW_META transaction also passes filterTransaction
      const beforeAllow = v.state.doc;
      v.dispatch(v.state.tr.insertText('!', bodyStart).setMeta(READ_ALLOW_META, true));
      expect(v.state.doc).not.toBe(beforeAllow);
      expect(v.state.doc.child(1).textContent.startsWith('!')).toBe(true);
    } finally {
      v.destroy();
    }
  });

  it('4. numbering removes ghost entry on revive so removing a revived number stays removed after delete + undo', () => {
    const labels = (s: EditorState) => outlineNumbers(s).join(',');

    // Path A: among multiple numbered cards (non-empty marks remap + revive)
    let s = make([
      ['block', 'B1'],
      ['tag', 'T1'], ['normal', 'body one'],
      ['tag', 'T2'], ['normal', 'body two'],
      ['tag', 'T3'],
    ]);
    s = run(select(s, 'T1', 'T3'), toggleRole('number'));
    expect(labels(s)).toBe(',1.,2.,3.');

    s = s.apply(deleteSections(s, [paraPos(s, 'T2')])!);
    expect(labels(s)).toBe(',1.,2.');

    s = run(s, undo);
    expect(labels(s)).toBe(',1.,2.,3.');

    // Remove the revived number from T2, delete T2 again, and undo
    s = run(select(s, 'T2'), toggleRole('number'));
    expect(labels(s)).toBe(',1.,,2.');

    s = s.apply(deleteSections(s, [paraPos(s, 'T2')])!);
    expect(labels(s)).toBe(',1.,2.');

    s = run(s, undo);
    expect(labels(s)).toBe(',1.,,2.');
    expect(numberMarks(s).has(paraPos(s, 'T2'))).toBe(false);

    // Path B: sole numbered card (empty-marks revive branch)
    let solo = make([
      ['block', 'B1'],
      ['tag', 'Only'],
    ]);
    solo = run(caret(solo, 'Only'), toggleRole('number'));
    expect(labels(solo)).toBe(',1.');

    solo = solo.apply(deleteSections(solo, [paraPos(solo, 'Only')])!);
    expect(numberMarks(solo).size).toBe(0);

    solo = run(solo, undo);
    expect(labels(solo)).toBe(',1.');

    solo = run(caret(solo, 'Only'), toggleRole('number'));
    expect(numberMarks(solo).size).toBe(0);

    solo = solo.apply(deleteSections(solo, [paraPos(solo, 'Only')])!);
    solo = run(solo, undo);
    expect(numberMarks(solo).size).toBe(0);
    expect(outlineNumbers(solo)).toEqual([]);
  });

  it('5. large-doc windowed find (>400 matches) and windowed read (>250 paragraphs) match readView parity on a 450-paragraph doc', () => {
    const hl = schema.marks.highlight.create({ color: 'yellow' });
    const cite = schema.marks.cite.create();
    const paras = [];
    // 112 cards x 4 paragraphs = 448, plus 1 tag + 1 cite = 450 paragraphs, each containing "alpha"
    for (let i = 0; i < 112; i++) {
      paras.push(schema.node('paragraph', { style: 'tag' }, [schema.text(`Card ${i} alpha`)]));
      paras.push(schema.node('paragraph', { style: 'normal' }, [schema.text(`Smith ${i} alpha`, [cite])]));
      paras.push(
        schema.node('paragraph', { style: 'normal' }, [
          schema.text('lead '),
          schema.text('alpha key', [hl]),
          schema.text(' mid '),
          schema.text('end', [hl]),
          schema.text(' tail'),
        ]),
      );
      paras.push(schema.node('paragraph', { style: 'normal' }, [schema.text(`unread body alpha ${i}`)]));
    }
    paras.push(schema.node('paragraph', { style: 'tag' }, [schema.text('Final alpha tag')]));
    paras.push(schema.node('paragraph', { style: 'normal' }, [schema.text('Jones 26 alpha', [cite])]));

    const doc = schema.node('doc', null, paras);
    expect(doc.childCount).toBe(450);

    const v = new EditorView(document.createElement('div'), { state: createState(doc) });
    const findDecos = (st: EditorState) => findPlugin.props.decorations!.call(findPlugin, st) as DecorationSet;
    const readDecos = (st: EditorState) => readPlugin.props.decorations!.call(readPlugin, st) as DecorationSet;
    try {
      // --- Windowed find (>400 matches) ---
      setQuery(v, 'alpha', false);
      let fi = findInfo(v.state)!;
      expect(fi.matches).toHaveLength(450);
      expect(fi.index).toBe(0);
      const initialFindDecos = findDecos(v.state).find();
      expect(initialFindDecos.length).toBeGreaterThan(0);
      expect(initialFindDecos.length).toBeLessThan(450);

      // Step forward to match 1
      step(v, 1);
      fi = findInfo(v.state)!;
      expect(fi.index).toBe(1);
      const m1 = fi.matches[fi.order[1]];
      expect(v.state.doc.textBetween(m1.from, m1.to)).toBe('alpha');
      expect(v.state.doc.resolve(m1.from).parent.textContent).toBe('Smith 0 alpha');
      expect(findDecos(v.state).find(m1.from, m1.to).some((d) => decoClass(d) === 'f-find f-find-cur')).toBe(true);

      // Wrap backwards to match 449 (far outside the initial [0, 80) window) — current highlight still drawn
      step(v, -1);
      step(v, -1);
      fi = findInfo(v.state)!;
      expect(fi.index).toBe(449);
      const mLast = fi.matches[fi.order[449]];
      expect(v.state.doc.resolve(mLast.from).parent.textContent).toBe('Jones 26 alpha');
      expect(findDecos(v.state).find(mLast.from, mLast.to).some((d) => decoClass(d) === 'f-find f-find-cur')).toBe(true);

      // Step back to match 0 and replaceOne
      step(v, 1);
      expect(findInfo(v.state)!.index).toBe(0);
      replaceOne(v, 'beta');
      fi = findInfo(v.state)!;
      expect(fi.matches).toHaveLength(449);
      expect(v.state.doc.child(0).textContent).toBe('Card 0 beta');
      const nextCur = fi.matches[fi.order[fi.index]];
      expect(v.state.doc.resolve(nextCur.from).parent.textContent).toBe('Smith 0 alpha');

      // --- Windowed read (>250 paragraphs) + readView(doc) parity ---
      const curDoc = v.state.doc;
      const rv = readView(curDoc);
      expect(rv).toHaveLength(450);
      expect(rv[0]).toEqual({ heading: true, shown: [], flow: false });
      expect(rv[1]).toEqual({ heading: false, shown: [true], flow: false });
      expect(rv[2]).toEqual({ heading: false, shown: [false, true, false, true, false], flow: true });
      expect(rv[3]).toEqual({ heading: false, shown: [false], flow: false });

      toggleRead(v.state, v.dispatch);
      expect(isReading(v.state)).toBe(true);

      const offsets = childOffsets(curDoc);
      const expectedInlineClasses = (idx: number): string[] => {
        const { heading, shown } = rv[idx];
        if (heading || !shown.some(Boolean)) return [];
        const lastShown = shown.lastIndexOf(true);
        return shown.map((isShown, i) =>
          isShown ? 'f-read-shown' : i > 0 && shown[i - 1] && i < lastShown ? 'f-read-hidden f-read-gap' : 'f-read-hidden',
        );
      };
      const actualInlineClasses = (idx: number): string[] => {
        const from = offsets[idx] + 1;
        const to = offsets[idx + 1] - 1;
        return readDecos(v.state)
          .find(from, to)
          .filter((d) => d.from >= from && d.to <= to)
          .sort((a, b) => a.from - b.from)
          .map(decoClass);
      };
      const actualNodeClasses = (idx: number): string[] => {
        const from = offsets[idx];
        const to = offsets[idx + 1];
        return readDecos(v.state)
          .find(from, to)
          .filter((d) => d.from === from && d.to === to)
          .map(decoClass);
      };

      // In-window mixed paragraph (idx 2) matches readView parity exactly
      expect(actualNodeClasses(2)).toEqual(['f-read-flow']);
      expect(actualInlineClasses(2)).toEqual(expectedInlineClasses(2));
      expect(actualInlineClasses(2)).toEqual([
        'f-read-hidden',
        'f-read-shown',
        'f-read-hidden f-read-gap',
        'f-read-shown',
        'f-read-hidden',
      ]);

      // Out-of-window unread paragraph (idx 443) has f-read-hidden; out-of-window mixed paragraph (idx 442) defers inline decos
      expect(actualNodeClasses(443)).toEqual(['f-read-hidden']);
      expect(actualInlineClasses(442)).toEqual([]);

      // Moving the visible window to cover paragraphs 400..450 materializes exact inline decos
      v.dispatch(v.state.tr.setMeta(windowKey, { from: 400, to: 450 }));
      expect(actualNodeClasses(443)).toEqual(['f-read-hidden']);
      expect(actualNodeClasses(442)).toEqual(['f-read-flow']);
      expect(actualInlineClasses(442)).toEqual(expectedInlineClasses(442));
    } finally {
      v.destroy();
    }
  });

  it('6. the selection counts split-mark words as 1, cross-paragraph words as 2, intersects marks, and caches accurately', () => {
    const bold = schema.marks.bold.create();
    const underline = schema.marks.underline.create();
    const hl = schema.marks.highlight.create({ color: 'yellow' });
    const sz10 = schema.marks.size.create({ pt: 10 });
    const sz12 = schema.marks.size.create({ pt: 12 });

    // Adjacent differently-marked text runs inside one word: [hel]{bold}[lo]{underline}
    const splitWordDoc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('hel', [bold]),
        schema.text('lo', [underline]),
      ]),
    ]);
    let s1 = createState(splitWordDoc);
    s1 = s1.apply(s1.tr.setSelection(TextSelection.create(s1.doc, 1, 6)));
    const info1 = selectionState(s1);
    expect(selectionRead(s1)).toEqual({ cards: 0, tags: 0 }); // nothing read aloud
    expect([...info1.marks]).toEqual([]);
    expect(info1.style).toBe('normal');

    // Cached call returns exact same object and matches a fresh EditorState computation
    expect(selectionState(s1)).toBe(info1);
    let fresh1 = createState(splitWordDoc);
    fresh1 = fresh1.apply(fresh1.tr.setSelection(TextSelection.create(fresh1.doc, 1, 6)));
    expect(selectionState(fresh1)).toEqual(info1);

    // Common mark + size intersection vs mismatched sizes
    const sharedMarkDoc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('hel', [bold, hl, sz10]),
        schema.text('lo', [underline, hl, sz10]),
      ]),
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('world', [hl, sz12]),
      ]),
    ]);
    let s2 = createState(sharedMarkDoc);
    s2 = s2.apply(s2.tr.setSelection(TextSelection.create(s2.doc, 1, 6)));
    const info2 = selectionState(s2);
    expect(selectionRead(s2)).toEqual({ cards: 1, tags: 0 });
    expect([...info2.marks].sort()).toEqual(['highlight', 'size']);
    expect(info2.size).toBe(10);

    // Selection across two paragraphs: "hello" + "world" = 2 words, mixed sizes -> size null
    const s3 = s2.apply(s2.tr.setSelection(TextSelection.create(s2.doc, 1, 13)));
    const info3 = selectionState(s3);
    expect(selectionRead(s3)).toEqual({ cards: 2, tags: 0 });
    expect(selectionRead(s3.apply(s3.tr.setSelection(TextSelection.create(s3.doc, 3, 10))))).toEqual({ cards: 2, tags: 0 }); // part of each: "llo", "wo"
    expect([...info3.marks].sort()).toEqual(['highlight', 'size']);
    expect(info3.size).toBeNull();

    // Two adjacent paragraphs with no spaces still count as 2 words
    const twoParaDoc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [schema.text('hel', [hl])]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('lo', [hl])]),
    ]);
    let s4 = createState(twoParaDoc);
    s4 = s4.apply(s4.tr.setSelection(TextSelection.create(s4.doc, 1, 8)));
    expect(selectionRead(s4)).toEqual({ cards: 2, tags: 0 });
  });

  it('6b. a big selection shares a mark or size only if its last run has it too', () => {
    const [underline, sz10, sz12] = [schema.marks.underline.create(), schema.marks.size.create({ pt: 10 }), schema.marks.size.create({ pt: 12 })];
    const all = (runs: Parameters<typeof schema.text>[1][]) => {
      const s = createState(schema.node('doc', null, runs.map((m) => schema.node('paragraph', { style: 'normal' }, [schema.text('word', m)]))));
      return selectionState(s.apply(s.tr.setSelection(TextSelection.create(s.doc, 1, s.doc.content.size - 1))));
    };
    const many = Array.from({ length: 50 }, () => [underline, sz10]);
    expect(all(many)).toMatchObject({ marks: new Set(['underline', 'size']), size: 10 });
    expect(all([...many, [underline, sz12]])).toMatchObject({ marks: new Set(['underline', 'size']), size: null });
    expect(all([...many, [sz10]])).toMatchObject({ marks: new Set(['size']), size: 10 });
    expect(all([[], ...many])).toMatchObject({ marks: new Set(), size: null });
  });

  it('7. outline readWords & buildOutline handle highlights, cites, tags, punctuation, Unicode apostrophes, and single-paragraph edits', () => {
    const hl = schema.marks.highlight.create({ color: 'yellow' });
    const cite = schema.marks.cite.create();

    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'block' }, [schema.text('Block Heading Excluded')]), // 0 read words
      schema.node('paragraph', { style: 'tag' }, [schema.text("Can't stop two-percent growth")]), // 4 words
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('Smith 24', [cite]), // 2 words
        schema.text(' unread author bio'), // 0 words
      ]),
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('ignored '),
        schema.text('don’t', [hl]), // 1 word (Unicode right single quote)
        schema.text(' middle '),
        schema.text('two-percent', [hl]), // 1 word
        schema.text(' tail'),
      ]),
      schema.node('paragraph', { style: 'analytic' }, [schema.text('Analytic 3.5')]), // 2 words
    ]);

    expect(readWords(doc)).toBe(10);
    const initialOutline = buildOutline(doc);
    expect(initialOutline.map((o) => [o.style, o.text, o.cards])).toEqual([
      ['block', 'Block Heading Excluded', 2],
      ['tag', "Can't stop two-percent growth", 0],
      ['analytic', 'Analytic 3.5', 0],
    ]);

    // Single-paragraph edit: add a word to the tag, leaving other paragraph nodes cached
    const st = createState(doc);
    const tagEnd = paraPos(st, "Can't stop two-percent growth") + 1 + "Can't stop two-percent growth".length;
    const edited1 = st.apply(st.tr.insertText(' now', tagEnd));
    const fresh1 = schema.nodeFromJSON(edited1.doc.toJSON());

    expect(readWords(edited1.doc)).toBe(11);
    expect(readWords(edited1.doc)).toBe(readWords(fresh1));
    expect(buildOutline(edited1.doc)).toEqual(buildOutline(fresh1));

    // Single-paragraph edit: highlight an existing unread word in the body paragraph
    const bodyParaPos = edited1.doc.child(0).nodeSize + edited1.doc.child(1).nodeSize + edited1.doc.child(2).nodeSize;
    const tailFrom = bodyParaPos + 1 + 'ignored don’t middle two-percent '.length;
    const tailTo = tailFrom + 'tail'.length;
    const edited2 = edited1.apply(edited1.tr.addMark(tailFrom, tailTo, hl));
    const fresh2 = schema.nodeFromJSON(edited2.doc.toJSON());

    expect(readWords(edited2.doc)).toBe(12);
    expect(readWords(edited2.doc)).toBe(readWords(fresh2));
    expect(buildOutline(edited2.doc)).toEqual(buildOutline(fresh2));
  });

  it('8. version-history packDocForHistory / unpackDocFromHistory caches repeated images, round-trips, and strips missing media refs', () => {
    const imgData = `data:image/png;base64,${'A'.repeat(256)}`;
    const webUrl = 'https://example.com/chart.png';
    const doc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('first '),
        schema.node('image', { src: imgData, width: 120, height: 80 }),
        schema.text(' second '),
        schema.node('image', { src: imgData, width: 60, height: 40 }),
        schema.node('image', { src: webUrl, width: 50, height: 50 }),
      ]),
    ]);

    const sent = new Set<string>();
    const packed1 = packDocForHistory(doc, sent);
    expect(packed1.mediaRefs).toHaveLength(1);
    expect(Object.keys(packed1.media)).toEqual(packed1.mediaRefs);
    expect(JSON.stringify(packed1.doc)).toContain(`falcon-vh-media:${packed1.mediaRefs[0]}`);
    expect(JSON.stringify(packed1.doc)).not.toContain(imgData);

    // Second pack with the same sentMedia set hits media hash cache & skips re-sending bytes
    const packed2 = packDocForHistory(doc, sent);
    expect(packed2.mediaRefs).toEqual(packed1.mediaRefs);
    expect(Object.keys(packed2.media)).toEqual([]);

    // Round-trip restores exact ProseMirror doc without mutating packed1.doc
    const packedSnapshot = JSON.stringify(packed1.doc);
    const unpacked = unpackDocFromHistory(packed1.doc, packed1.media);
    expect(unpacked.eq(doc)).toBe(true);
    expect(JSON.stringify(packed1.doc)).toBe(packedSnapshot);

    // Unpacking with undefined media strips falcon-vh-media: refs cleanly to '' while keeping web URLs
    const stripped = unpackDocFromHistory(packed1.doc, undefined);
    const srcs: string[] = [];
    stripped.descendants((n) => {
      if (n.type.name === 'image') srcs.push(String(n.attrs.src));
      return true;
    });
    expect(srcs).toEqual(['', '', webUrl]);
    expect(JSON.stringify(stripped.toJSON())).not.toContain('falcon-vh-media:');
  });

  it('9. debate/store.cjs coalesces 20 rapid upserts on flush() and never leaks _norm to disk or search hits', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { flushDelayMs: 500 });

    for (let i = 0; i < 20; i++) {
      const res = await store.upsertLocalEntries([
        {
          id: `round:hspf26/Cranbrook/FoZh/${i}`,
          kind: 'round',
          caselist: 'hspf26',
          school: 'Cranbrook',
          schoolLabel: 'Cranbrook',
          team: 'FoZh',
          teamLabel: 'Cranbrook FoZh',
          title: `Grid Resilience Advantage ${i}`,
          snippet: `Coalesced entry uniqueToken${i} cuts outage risk.`,
          tournament: 'TOC 2026',
          updatedAt: 10_000 + i,
        },
      ]);
      expect(res.added).toBe(1);
      expect(res.total).toBe(i + 1);
    }

    const indexFile = path.join(dir, 'debate-cache', 'local-wiki-index.json');
    // Writes are coalesced behind the 500ms timer until flush()
    expect(fs.existsSync(indexFile)).toBe(false);

    await store.flush();
    expect(fs.existsSync(indexFile)).toBe(true);

    const rawDisk = fs.readFileSync(indexFile, 'utf8');
    expect(rawDisk).not.toContain('_norm');
    const parsedDisk = JSON.parse(rawDisk) as { version: number; entries: Record<string, unknown>[] };
    expect(parsedDisk.entries).toHaveLength(20);
    for (const entry of parsedDisk.entries) {
      expect('_norm' in entry).toBe(false);
    }

    // Live store and freshly reloaded store return identical search results without _norm
    const reloaded = createDebateStore(dir, { flushDelayMs: 500 });
    const liveAll = await store.searchLocalIndex({ query: 'grid resilience', limit: 30 });
    const diskAll = await reloaded.searchLocalIndex({ query: 'grid resilience', limit: 30 });
    expect(liveAll.totalIndexed).toBe(20);
    expect(liveAll.hits).toHaveLength(20);
    expect(diskAll).toEqual(liveAll);

    for (const hit of [...liveAll.hits, ...diskAll.hits] as Record<string, unknown>[]) {
      expect('_norm' in hit).toBe(false);
      expect(Object.getOwnPropertyNames(hit)).not.toContain('_norm');
    }

    const liveSingle = await store.searchLocalIndex({ query: 'uniqueToken17' });
    const diskSingle = await reloaded.searchLocalIndex({ query: 'uniqueToken17' });
    expect(liveSingle.hits).toHaveLength(1);
    expect(liveSingle.hits[0].id).toBe('round:hspf26/Cranbrook/FoZh/17');
    expect(diskSingle).toEqual(liveSingle);
  });

  it('10. caselist.cjs codeMatches handles non-object team inputs safely and reflects mutated team names', () => {
    expect(() => codeMatches('ab', 123 as unknown)).not.toThrow();
    expect(codeMatches('ab', 123 as unknown)).toBe(false);
    expect(codeMatches('ab', null as unknown)).toBe(false);
    expect(codeMatches('ab', true as unknown)).toBe(false);

    const team = {
      name: 'AB',
      display_name: 'Cranbrook AB',
      school: 'Cranbrook',
    };
    expect(codeMatches('ab', team)).toBe(true);
    expect(codeMatches('xy', team)).toBe(false);

    // Mutating the team object between calls must be reflected immediately
    team.name = 'XY';
    team.display_name = 'Cranbrook XY';
    expect(codeMatches('ab', team)).toBe(false);
    expect(codeMatches('xy', team)).toBe(true);
  });

  it('11. windowPlugin preserves .f-near decorations across Enter (split), Backspace (join), paste, and full replaceWith (restore)', () => {
    let s = make([['normal', 'Hello world']]);
    const nearCount = (st: EditorState) => windowKey.getState(st)!.decos.find().length;
    expect(nearCount(s)).toBe(1);

    // Split (Enter)
    s = s.apply(s.tr.split(6));
    expect(s.doc.childCount).toBe(2);
    expect(nearCount(s)).toBe(2);

    // Join (Backspace at paragraph start)
    s = s.apply(s.tr.join(s.doc.child(0).nodeSize));
    expect(s.doc.childCount).toBe(1);
    expect(nearCount(s)).toBe(1);

    // Insert new paragraphs (Paste)
    s = s.apply(s.tr.insert(s.doc.content.size, [
      schema.node('paragraph', { style: 'normal' }, [schema.text('Second')]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('Third')]),
    ]));
    expect(s.doc.childCount).toBe(3);
    expect(nearCount(s)).toBe(3);

    // Full-doc replaceWith (Version History restore with same childCount)
    const restored = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [schema.text('R1')]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('R2')]),
      schema.node('paragraph', { style: 'normal' }, [schema.text('R3')]),
    ]);
    s = s.apply(s.tr.replaceWith(0, s.doc.content.size, restored.content));
    expect(s.doc.childCount).toBe(3);
    expect(nearCount(s)).toBe(3);
  });
});
