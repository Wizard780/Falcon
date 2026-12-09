import { describe, expect, it } from 'vitest';
import { undo } from 'prosemirror-history';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { TextSelection } from 'prosemirror-state';
import { docToDocx } from '../src/docx/export';
import { docxToDoc } from '../src/docx/import';
import { createState } from '../src/editor/editor';
import { DOC_TOOLS } from '../src/editor/doc-tools';
import { autoFormatVerbatim, inferVerbatim, wantsVerbatim } from '../src/editor/doc-tools/verbatim';
import { schema, type ParaStyle } from '../src/editor/schema';
import { run } from './helpers';

const M = schema.marks;
type Run = [string, Mark[]?];
const p = (style: ParaStyle, ...runs: Run[]) => schema.node('paragraph', { style }, runs.map(([t, m]) => schema.text(t, m ?? [])));
const doc = (...ps: PMNode[]) => schema.node('doc', null, ps);
const b = () => M.bold.create(), u = () => M.underline.create(), sz = (pt: number) => M.size.create({ pt }), hl = () => M.highlight.create({ color: 'cyan' });
const fixed = (d: PMNode) => doc(...inferVerbatim(d));
const styles = (d: PMNode) => { const out: string[] = []; d.forEach((n) => out.push(n.attrs.style)); return out; };
const runs = (n: PMNode) => n.content.content.map((t) => `${t.text}|${t.marks.map((m) => m.type.name + (m.attrs.pt ?? '')).join(',')}`);

/** A card as a Google Docs download has it: no styles, the tag and cite in bold text at 13 pt. */
const gdocs = () => doc(
  p('normal', ['1AC', [b(), sz(22)]]),
  p('normal', ['Data centers strain the grid.', [b(), sz(13)]]),
  p('normal', ['Shipman 26.', [b(), sz(13)]], [' Senior Lecturer, The Open University, https://example.com']),
  p('normal', ['Analysts said ', [sz(8)]], ['load will double', [u(), hl()]], [' and ', [sz(8)]], ['blackouts follow', [b(), u()]]),
  p('normal', ['Blackouts cascade.', [b(), sz(13)]]),
  p('normal', ['Jones 23', [b(), sz(13)]], [' [Ann Jones, analyst]']),
  p('normal', ['The report found ', [sz(8)]], ['cascades spread fast', [b()]]),
);

describe('Auto-Format to Verbatim', () => {
  it('styles a Google Docs card: headings by size, tags over cites, cites, emphasis', () => {
    const d = fixed(gdocs());
    expect(styles(d)).toEqual(['hat', 'tag', 'normal', 'normal', 'tag', 'normal', 'normal']);
    expect(runs(d.child(1))).toEqual(['Data centers strain the grid.|']); // the style gives tags their bold and size
    expect(runs(d.child(2))).toEqual(['Shipman 26.|cite', ' Senior Lecturer, The Open University, https://example.com|']);
    expect(runs(d.child(3))).toEqual(['Analysts said |size8', 'load will double|underline,highlight', ' and |size8', 'blackouts follow|emphasis']);
    // a card marked only in bold: its bold is the underlining
    expect(runs(d.child(6))).toEqual(['The report found |size8', 'cascades spread fast|underline']);
  });

  it('never changes the text, and a second run changes nothing', () => {
    const once = fixed(gdocs());
    expect(once.textContent).toBe(gdocs().textContent);
    inferVerbatim(once).forEach((n, i) => expect(n).toBe(once.child(i)));
  });

  it('the card text\'s size becomes the normal size', () => {
    const d = fixed(doc(
      p('normal', ['Tag.', [b(), sz(14)]]),
      p('normal', ['Lee 21', [b(), sz(14)]], [' [Bo Lee]', [sz(12)]]),
      p('normal', ['read', [u(), sz(12)]], [' skipped', [sz(8)]]),
    ));
    expect(runs(d.child(2))).toEqual(['read|underline', ' skipped|size8']);
    inferVerbatim(d).forEach((n, i) => expect(n).toBe(d.child(i)));
  });

  it('leaves alone a file already in Verbatim styles (a Falcon .docx, opened again)', async () => {
    const styled = doc(
      p('hat', ['1AC']),
      p('tag', ['Data centers strain the grid.']),
      p('normal', ['Shipman 26', [M.cite.create()]], [' [Alan Shipman]']),
      p('normal', ['Analysts said ', [sz(8)]], ['load will double', [u(), hl()]], [' fast', [M.emphasis.create()]]),
      p('analytic', ['Extend it.']),
    );
    const back = await docxToDoc(await docToDocx(styled));
    inferVerbatim(back).forEach((n, i) => expect(n).toBe(back.child(i)));
    expect(wantsVerbatim(back)).toBe(false);
  });

  it('does not make highlighted or body-sized bold text a heading', () => {
    const d = fixed(doc(
      p('tag', ['Tag.']),
      p('normal', ['Lee 21', [b()]], [' [Bo Lee]']),
      p('normal', ['A whole read paragraph.', [b(), u(), hl(), sz(13)]]),
      p('normal', ['Bold at the card text\'s size.', [b()]]),
      p('normal', ['more text']),
    ));
    expect(styles(d)).toEqual(['tag', 'normal', 'normal', 'normal', 'normal']);
  });

  it('a short bold line over cards is a block; a bold sentence with nothing under it, an analytic', () => {
    const d = fixed(doc(
      p('normal', ['Contention 1', [b(), sz(13)]]),
      p('normal', ['Grid strain is real.', [b(), sz(13)]]),
      p('normal', ['Lee 21', [b()]], [' [Bo Lee]']),
      p('normal', ['card text']),
      p('normal', ['Our evidence is newer than theirs and they never answer it.', [b(), sz(13)]]),
    ));
    expect(styles(d)).toEqual(['block', 'tag', 'normal', 'normal', 'analytic']);
  });

  it('runs on the whole document in one undoable step, or only the selected paragraphs', () => {
    const s = createState(gdocs());
    const after = run(s, autoFormatVerbatim);
    expect(styles(after.doc)).toEqual(['hat', 'tag', 'normal', 'normal', 'tag', 'normal', 'normal']);
    let back = after;
    undo(after, (tr) => { back = after.apply(tr); });
    expect(back.doc.eq(s.doc)).toBe(true);
    // the selection covers the second card only
    const p4 = s.doc.child(0).nodeSize + s.doc.child(1).nodeSize + s.doc.child(2).nodeSize + s.doc.child(3).nodeSize;
    const sel = s.apply(s.tr.setSelection(TextSelection.create(s.doc, p4 + 1, s.doc.content.size - 1)));
    expect(styles(run(sel, autoFormatVerbatim).doc)).toEqual(['normal', 'normal', 'normal', 'normal', 'tag', 'normal', 'normal']);
    expect(autoFormatVerbatim(after, undefined)).toBe(false); // nothing left to do
  });

  it('offers itself for a file with no tags that it would give some', () => {
    expect(wantsVerbatim(gdocs())).toBe(true);
    expect(wantsVerbatim(doc(p('normal', ['just some notes'])))).toBe(false);
  });

  it('is in the Doc menu', () => {
    expect(DOC_TOOLS.flatMap((s) => s.items).some((i) => i.id === 'autoFormatVerbatim')).toBe(true);
  });
});
