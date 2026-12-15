import { beforeEach, expect, it, vi } from 'vitest';
import { TextSelection, type EditorState } from 'prosemirror-state';
import { packDisk, packList, unpackList } from '../src/ui/recovery';
import { undo, redo, undoDepth } from 'prosemirror-history';
import { EditorView } from 'prosemirror-view';
import { createReference, validReferences } from '../src/editor/card-tools/reference';
import { P, resetPrefs, setPref } from '../src/editor/prefs';
import { createState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { docToDocx } from '../src/docx/export';
import { docxToDoc } from '../src/docx/import';
import { at, caret, make, run, select } from './helpers';

// The cite in the heading is what shows a copy following its card, so these tests turn it on.
beforeEach(() => {
  localStorage.clear();
  resetPrefs();
  localStorage.setItem('falcon.reference.format', 'custom');
  setPref(P.referenceTemplate, '<<%CITE% FOR REFERENCE>>');
});

async function pasteReference(mode: 'once' | 'twice' | 'split' | 'end' | 'triple' | 'plain' | 'multi' | 'same' = 'once') {
  let s = make([['tag', 'Transit'], ['normal', 'Smith 24'], ['normal', 'Trips rose 12% last year.'], ['normal', 'Paste here']]);
  s = select(s, 'Smith 24');
  s = s.apply(s.tr.addMark(s.selection.from, s.selection.to, schema.marks.cite.create()));
  if (mode === 'multi') s = s.apply(s.tr.insert(at(s, 'Paste here') - 1, schema.node('paragraph', null, schema.text('Next line'))));
  s = select(s, mode === 'split' || mode === 'same' ? 'Trips rose 12% last year.' : 'Trips rose 12%', mode === 'multi' ? 'Next line' : undefined);
  if (mode === 'triple') s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.selection.from, at(s, 'Paste here'))));
  return pasteSelected(s, mode);
}

async function pasteSelected(s: EditorState, mode = 'once') {
  let html = '';
  vi.stubGlobal('ClipboardItem', class { constructor(public data: Record<string, Blob>) {} });
  vi.stubGlobal('navigator', { clipboard: { write: async ([item]: { data: Record<string, Blob> }[]) => {
    html = await item.data['text/html'].text();
  } } });
  try {
    s = run(s, createReference);
    await vi.waitFor(() => expect(html).toContain('data-falcon-reference'));
  } finally { vi.unstubAllGlobals(); }
  if (mode === 'split') {
    s = caret(s, 'year.', 5);
    s = s.apply(s.tr.split(s.selection.from));
  } else if (mode === 'same') s = caret(s, 'year.', 5);
  else if (mode === 'end' || mode === 'triple') s = caret(s, 'Paste here', mode === 'end' ? 10 : 0);
  else s = select(s, 'Paste here');
  const view = new EditorView(document.createElement('div'), { state: s });
  try {
    const event = new Event('paste') as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => html } });
    if (mode === 'plain') {
      view.pasteText('Trips rose 12%', event);
      return view.state;
    }
    view.pasteHTML(html, event);
    expect(view.state.doc.attrs.references).toHaveLength(s.doc.attrs.references.length + 1);
    if (mode === 'twice') {
      view.updateState(caret(view.state, 'Transit'));
      view.pasteHTML(html, event);
      expect(view.state.doc.attrs.references).toHaveLength(2);
    }
    return view.state;
  } finally { view.destroy(); }
}

it('tracks a selected passage and cite, with undo, redo and manual detachment', async () => {
  let s = await pasteReference();
  const before = s;
  s = select(s, '12');
  s = s.apply(s.tr.insertText('184'));
  expect(s.doc.lastChild?.textContent).toBe('Trips rose 184%');
  expect(run(s, undo).doc.eq(before.doc)).toBe(true);
  expect(run(run(s, undo), redo).doc.eq(s.doc)).toBe(true);
  s = select(s, '24');
  s = s.apply(s.tr.insertText('25'));
  expect(s.doc.child(3).textContent).toBe('<<SMITH 25 FOR REFERENCE>>');
  s = s.apply(s.tr.insertText('!', s.doc.content.size - 1));
  expect(s.doc.attrs.references).toEqual([]);
  s = select(s, '184');
  expect(s.apply(s.tr.insertText('9')).doc.lastChild?.textContent).toBe('Trips rose 184%!');
});

it('keeps each copy on the heading it was made with when the format setting changes', async () => {
  let s = await pasteReference();
  localStorage.setItem('falcon.reference.format', '[');
  s = createState(await docxToDoc(await docToDocx(s.doc)));
  s = select(s, '24');
  s = s.apply(s.tr.insertText('25'));
  expect(s.doc.child(3).textContent).toBe('<<SMITH 25 FOR REFERENCE>>');
});

it('keeps links saved before heading formats, whose heading always carried the cite', async () => {
  let s = await pasteReference();
  const legacy = s.doc.attrs.references.map((l: Record<string, unknown>) => ({ ...l, heading: true }));
  expect(validReferences(s.doc, legacy)).toEqual(legacy);
  expect(validReferences(s.doc, [{ ...legacy[0], heading: 'x'.repeat(201) }])).toEqual([]);
  // As a live doc or an older peer hands them over: stored raw, never passed through validReferences.
  localStorage.setItem('falcon.reference.format', '[');
  s = s.apply(s.tr.setDocAttribute('references', legacy).setMeta('remoteReferences', legacy));
  expect(s.doc.attrs.references[0].heading).toBe(true);
  s = select(s, '24');
  s = s.apply(s.tr.insertText('25'));
  expect(s.doc.child(3).textContent).toBe('<<SMITH 25 FOR REFERENCE>>');
});

it('copies a whole card from its tag without linking the paste', async () => {
  let html = '';
  vi.stubGlobal('ClipboardItem', class { constructor(public data: Record<string, Blob>) {} });
  vi.stubGlobal('navigator', { clipboard: { write: async ([item]: { data: Record<string, Blob> }[]) => {
    html = await item.data['text/html'].text();
  } } });
  let s = make([['tag', 'Transit'], ['normal', 'Smith 24'], ['normal', 'Trips rose 12% last year.'], ['tag', 'Next'], ['normal', 'Paste here']]);
  try {
    s = run(caret(s, 'Transit'), createReference);
    await vi.waitFor(() => expect(html).toContain('Trips rose 12% last year.'));
  } finally { vi.unstubAllGlobals(); }
  expect(html).not.toContain('data-falcon-reference');
  expect(html).not.toContain('Paste here');
  const view = new EditorView(document.createElement('div'), { state: select(s, 'Paste here') });
  try {
    const event = new Event('paste') as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => html } });
    view.pasteHTML(html, event);
    expect(view.state.doc.textContent).toContain('Transit');
    expect(view.state.doc.attrs.references).toEqual([]);
  } finally { view.destroy(); }
});

it('keeps links through a Falcon docx round trip', async () => {
  const pasted = await pasteReference();
  const s = caret(createState(await docxToDoc(await docToDocx(pasted.doc))), '12');
  expect(s.apply(s.tr.insertText('0', at(s, '12', 2))).doc.lastChild?.textContent).toBe('Trips rose 120%');
});

it('updates copies on either side of the source as its length changes', async () => {
  let s = await pasteReference('twice');
  for (const value of ['100', '8']) {
    const from = s.doc.attrs.references[0].from;
    s = s.apply(s.tr.insertText('Trips rose ' + value + '%', from, s.doc.attrs.references[0].to));
    expect(s.doc.child(1).textContent).toBe('Trips rose ' + value + '%');
    expect(s.doc.lastChild?.textContent).toBe(s.doc.child(1).textContent);
  }
});

it('links a whole paragraph pasted on a new line after it', async () => {
  const s = select(await pasteReference('split'), '12');
  expect(s.apply(s.tr.insertText('18')).doc.child(4).textContent).toBe('Trips rose 18% last year.');
});

it('leaves a snapshot when the original passage is deleted, and undo restores the link', async () => {
  const s = select(await pasteReference(), 'Trips rose 12%');
  const deleted = s.apply(s.tr.deleteSelection());
  expect(deleted.doc.attrs.references).toEqual([]);
  expect(deleted.doc.lastChild?.textContent).toBe('Trips rose 12%');
  const restored = run(deleted, undo);
  expect(restored.apply(restored.tr.insertText('New text')).doc.lastChild?.textContent).toBe('New text');
});

it.each(['end', 'triple', 'same'] as const)('links a paste at a paragraph boundary (%s)', async mode => {
  const s = select(await pasteReference(mode), '12');
  const result = s.apply(s.tr.insertText('55'));
  expect(result.doc.textContent.match(/Trips rose 55%/g)).toHaveLength(2);
});

it('keeps a plain paste static', async () => {
  expect((await pasteReference('plain')).doc.attrs.references).toEqual([]);
});

it('tracks the last paragraph after clearing and retyping it', async () => {
  const s = select(await pasteReference('multi'), 'Next line');
  const cleared = s.apply(s.tr.deleteSelection());
  expect(cleared.apply(cleared.tr.insertText('New line')).doc.lastChild?.textContent).toBe('New line');
});

it('bridges adjacent highlights before refreshing the reference', async () => {
  let s = await pasteReference();
  for (const word of ['Trips', 'rose']) {
    s = select(s, word);
    s = s.apply(s.tr.addMark(s.selection.from, s.selection.to, schema.marks.highlight.create()));
  }
  expect(s.doc.lastChild?.firstChild?.text).toBe('Trips rose');
  expect(schema.marks.shading.isInSet(s.doc.lastChild!.firstChild!.marks)).toBeTruthy();
});

it('preserves links in both recovery formats and keeps background edits out of undo', async () => {
  const s = await pasteReference();
  const moved = s.apply(s.tr.insertText('A', 1).setMeta('addToHistory', false));
  expect(undoDepth(moved)).toBe(undoDepth(s));
  const list = [{ doc: moved.doc, meta: { name: 'Transit' }, active: true }];
  for (const data of [packList(list, list), new TextDecoder().decode(packDisk(list, list))]) {
    expect(unpackList(data)[0].doc.eq(moved.doc)).toBe(true);
  }
});

it('preserves links after adjacent tables with 14pt text shrunk to the normal 11pt', async () => {
  let s = select(await pasteReference(), 'Trips rose 12%');
  s = s.apply(s.tr.addMark(s.selection.from, s.selection.to, schema.marks.size.create({ pt: 14 })));
  const cell = schema.node('table_cell', null, schema.node('paragraph'));
  const table = schema.node('table', null, schema.node('table_row', null, cell));
  s = s.apply(s.tr.insert(0, [table, table]));
  const reopened = select(createState(await docxToDoc(await docToDocx(s.doc))), '12');
  expect(reopened.apply(reopened.tr.insertText('23')).doc.lastChild?.textContent).toBe('Trips rose 23%');
});

it('shifts links without formatting an unrelated excerpt again', async () => {
  const s = await pasteReference();
  const size = vi.spyOn(schema.marks.size, 'create');
  try {
    const shifted = s.apply(s.tr.insertText('New ', 1));
    expect(size).not.toHaveBeenCalled();
    const edit = select(shifted, '12');
    expect(edit.apply(edit.tr.insertText('99')).doc.lastChild?.textContent).toBe('Trips rose 99%');
    expect(size).toHaveBeenCalled();
  } finally { size.mockRestore(); }
});

it('keeps a repeated character edit small in history and restores both copies on undo', async () => {
  const s = caret(await pasteReference('twice'), 'Trips rose 12% last', 2);
  const { state, transactions } = s.applyTransaction(s.tr.insertText('rr'));
  expect(state.doc.child(1).textContent).toBe('Trrrips rose 12%');
  expect(state.doc.lastChild?.textContent).toBe('Trrrips rose 12%');
  const ranges: number[] = [];
  for (const tr of transactions) for (const map of tr.mapping.maps) {
    map.forEach((from, to) => ranges.push(to - from));
  }
  expect(ranges).toEqual([0, 0, 0]);
  expect(run(state, undo).doc.eq(s.doc)).toBe(true);
});

it('refreshes both copies on a split and join inside the excerpt', async () => {
  const s = caret(await pasteReference('twice'), 'Trips rose 12% last', 6);
  const split = s.apply(s.tr.split(s.selection.from));
  expect(split.doc.child(1).textContent).toBe('Trips ');
  expect(split.doc.lastChild?.textContent).toBe('rose 12%');
  const joined = split.apply(split.tr.join(at(split, 'rose 12% last') - 1));
  expect(joined.doc.eq(s.doc)).toBe(true);
});

it('keeps the citation current when filling an empty line above it', async () => {
  const s = await pasteReference();
  const line = at(s, 'Smith') - 1;
  const inserted = s.apply(s.tr.insert(line, schema.node('paragraph')));
  const changed = inserted.apply(inserted.tr.insertText('New source', line + 1));
  expect(changed.doc.child(4).textContent).toBe('<<FOR REFERENCE>>');
});

it('isolates identical cards and citations when either original changes, even after reopening', async () => {
  let s = await pasteReference();
  const second = make([['tag', 'Transit'], ['normal', 'Smith 24'], ['normal', 'Trips rose 12% last year.'], ['normal', 'Paste here']]);
  const offset = s.doc.content.size;
  s = s.apply(s.tr.insert(offset, second.doc.content));
  const cite = offset + at(second, 'Smith');
  s = s.apply(s.tr.addMark(cite, cite + 8, schema.marks.cite.create()));
  const start = offset + at(second, 'Trips');
  s = await pasteSelected(s.apply(s.tr.setSelection(TextSelection.create(s.doc, start, start + 'Trips rose 12%'.length))));
  s = createState(await docxToDoc(await docToDocx(s.doc)));
  expect(s.doc.attrs.references).toHaveLength(2);
  const untouched = s.doc.content.content.slice(5);
  s = select(s, '12');
  s = s.apply(s.tr.insertText('125'));
  s = select(s, 'Trips');
  s = s.apply(s.tr.addMark(s.selection.from, s.selection.to, schema.marks.highlight.create({ color: 'cyan' })));
  s = select(s, '24');
  s = s.apply(s.tr.insertText('2026'));
  expect(s.doc.child(3).textContent).toBe('<<SMITH 2026 FOR REFERENCE>>');
  expect(s.doc.child(4).textContent).toBe('Trips rose 125%');
  expect(schema.marks.shading.isInSet(s.doc.child(4).firstChild!.marks)).toBeTruthy();
  untouched.forEach((node, i) => expect(s.doc.child(5 + i)).toBe(node));

  const first = s.doc.content.content.slice(0, 5);
  const pos = s.doc.attrs.references[1].from + 'Trips rose '.length;
  s = s.apply(s.tr.insertText('9', pos, pos + 2));
  expect(s.doc.lastChild?.textContent).toBe('Trips rose 9%');
  first.forEach((node, i) => expect(s.doc.child(i)).toBe(node));
});
