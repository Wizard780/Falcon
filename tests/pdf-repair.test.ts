import { afterEach, describe, expect, it } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { repairPdfText } from '../src/editor/pdf-repair';
import { repairPdf } from '../src/editor/card-tools/edit';
import { CARD_TOOLS } from '../src/editor/card-tools';
import { createView } from '../src/editor/editor';
import { insertPlainText } from '../src/editor/commands';
import { P, resetPrefs, setPref } from '../src/editor/prefs';
import { schema } from '../src/editor/schema';
import { caret, make, map, run, select } from './helpers';

const WORDS = new Set(['economic', 'efficient', 'today', 'international', 'understanding', 'deterrence', 'Economic']);
const dict = (w: string) => WORDS.has(w);

describe('repairPdfText', () => {
  it('rejoins a word hyphenated across lines when the joined word is in the dictionary', () => {
    expect(repairPdfText('slower eco-\nnomic growth hurts', dict)).toBe('slower economic growth hurts');
    expect(repairPdfText('the Eco-\nnomic Club', dict)).toBe('the Economic Club');
  });
  it('keeps the hyphen of a real compound, dropping only the line break', () => {
    expect(repairPdfText('a self-\ndefense claim', dict)).toBe('a self-defense claim');
    expect(repairPdfText('state-of-the-\nart missiles', dict)).toBe('state-of-the-art missiles');
  });
  it('keeps a compound hyphen even when the dictionary takes the joined word (a Mac takes selfdefense)', () => {
    const mac = (w: string) => ['selfdefense', 'longterm', 'defense', 'term', 'higher', 'high'].includes(w);
    expect(repairPdfText('a self-\ndefense claim and long-\nterm risk', mac)).toBe('a self-defense claim and long-term risk');
    expect(repairPdfText('prices go high-\ner', mac)).toBe('prices go higher');
    expect(repairPdfText('an ex-\nample', (w) => ['example', 'ample'].includes(w))).toBe('an example');
  });
  it('without a dictionary never cuts a hyphen', () => {
    expect(repairPdfText('slower eco-\nnomic growth', null)).toBe('slower eco-nomic growth');
  });
  it('always cuts a soft hyphen, and drops one mid-line', () => {
    expect(repairPdfText('deter\u00AD\nrence fails', null)).toBe('deterrence fails');
    expect(repairPdfText('deter\u00ADrence', null)).toBe('deterrence');
  });
  it('leaves a hyphen alone when the next line starts a new sentence or a capital', () => {
    expect(repairPdfText('the US-\nChina rivalry', dict)).toBe('the US-\nChina rivalry');
    expect(repairPdfText('a pause —\nthen war', dict)).toBe('a pause —\nthen war');
  });
  it('normalizes ligatures, before the dictionary sees the word', () => {
    expect(repairPdfText('the ﬁrst ﬂow of ﬀ, ﬃ, ﬄ', dict)).toBe('the first flow of ff, ffi, ffl');
    expect(repairPdfText('less eﬃ-\ncient', dict)).toBe('less efficient');
  });
  it('does not merge lines that were not hyphenated', () => {
    expect(repairPdfText('first line\nsecond line', dict)).toBe('first line\nsecond line');
  });
  it('strips a running header and page number that cut a sentence, rejoining the word across the page break', () => {
    const text = [
      'Deterrence works because the',
      'costs of war are high and the',
      'gains are low. Leaders know this',
      'and act on it, as the record of',
      'the Cold War shows over and over,',
      'with each crisis ending in inter-',
      '',
      '214',
      'INTERNATIONAL SECURITY 45:2',
      '',
      'national understanding rather than',
      'escalation, which is the norm and',
      'not the exception for these states.',
      'Each side holds back because the',
      'other side holds back too, and so',
      'the pattern repeats in each eco-',
      '215',
      'International Security 45:2',
      'nomic dispute as well.',
    ].join('\n');
    expect(repairPdfText(text, dict).split('\n')).toEqual([
      'Deterrence works because the',
      'costs of war are high and the',
      'gains are low. Leaders know this',
      'and act on it, as the record of',
      'the Cold War shows over and over,',
      'with each crisis ending in international understanding rather than',
      'escalation, which is the norm and',
      'not the exception for these states.',
      'Each side holds back because the',
      'other side holds back too, and so',
      'the pattern repeats in each economic dispute as well.',
    ]);
  });
  it('strips a lone page number that splits a hyphenated word, and a run of page numbers', () => {
    expect(repairPdfText('the costs of eco-\n12\nnomic war', dict)).toBe('the costs of economic war');
    const pages = ['a', 'b', 'c', 'd.', '12', 'e', 'f', 'g', 'h.', '13', 'i'].join('\n');
    expect(repairPdfText(pages, dict)).toBe('a\nb\nc\nd.\ne\nf\ng\nh.\ni');
  });
  it('keeps numbers that are not pages: list items, table cells, a figure mid-sentence', () => {
    const list = 'Reasons why.\n1\nThe first reason.\n2\nThe second reason.';
    expect(repairPdfText(list, dict)).toBe(list);
    expect(repairPdfText('US\n25\nChina\n18', dict)).toBe('US\n25\nChina\n18');
    expect(repairPdfText('reached\n300\nmissiles', dict)).toBe('reached\n300\nmissiles');
  });
  it('keeps repeated lines with no page number: speakers in a transcript, section and figure labels', () => {
    const talk = 'EZRA KLEIN\n\nSo what is it?\n\nJANE DOE\n\nWell, it is a thing.\n\nEZRA KLEIN\n\nRight.\n\nJANE DOE\n\nIndeed.';
    expect(repairPdfText(talk, dict)).toBe(talk);
    const sections = 'Section 1\nAlpha beta.\nGamma delta.\nEpsilon zeta.\nSection 2\nEta theta.';
    expect(repairPdfText(sections, dict)).toBe(sections);
  });
  it('strips a running header that carries its own page number', () => {
    const t = ['SMITH 213', 'one', 'two', 'three', 'four.', 'SMITH 214', 'five'].join('\n');
    expect(repairPdfText(t, dict)).toBe('one\ntwo\nthree\nfour.\nfive');
  });
  it('keeps a lone number that does not split a sentence, and short lines that repeat close together', () => {
    expect(repairPdfText('Reasons why.\n1\nThe first reason.', dict)).toBe('Reasons why.\n1\nThe first reason.');
    expect(repairPdfText('Yes\nYes\nmaybe', dict)).toBe('Yes\nYes\nmaybe');
  });
  it('keeps a paragraph break: a blank line stops a hyphen join', () => {
    expect(repairPdfText('ends with eco-\n\nnomic', dict)).toBe('ends with eco-\n\nnomic');
  });
  it('leaves ordinary text exactly as it was', () => {
    const t = 'Plain text.\r\nWith two lines, and a well-known compound.';
    expect(repairPdfText(t, dict)).toBe('Plain text.\nWith two lines, and a well-known compound.');
  });
});

// the desktop app's dictionary, as the preload hands it over: misspelled is anything not in WORDS
const g = globalThis as unknown as { falcon?: { isWordMisspelled?: (w: string) => boolean }; ClipboardEvent?: unknown };
const withDictionary = () => { g.falcon = { isWordMisspelled: (w) => !WORDS.has(w) }; };
afterEach(() => { delete g.falcon; resetPrefs(); });

describe('Repair PDF text (the Card menu command)', () => {
  const pdfCard = () => make([
    ['tag', 'Deterrence holds'],
    ['normal', 'Smith 24, Professor at MIT'],
    ['normal', 'the costs of eco-'],
    ['normal', '214'],
    ['normal', 'INTERNATIONAL SECURITY 45:2'],
    ['normal', 'nomic war are high and the'],
    ['normal', 'gains are low, so ﬁrms and'],
    ['normal', 'states hold back from a self-'],
    ['normal', 'defense spiral that ends in'],
    ['normal', 'a war nobody wanted to fight.'],
    ['normal', '215'],
    ['normal', 'International Security 45:2'],
    ['normal', 'Next page text.'],
    ['tag', 'Next tag'],
  ]);
  it('joins, strips and fixes the card at the cursor, keeping its tag, cite and the next card', () => {
    withDictionary();
    const out = run(caret(pdfCard(), 'gains'), repairPdf);
    expect(map(out)).toBe([
      'tag: Deterrence holds',
      'normal: Smith 24, Professor at MIT',
      'normal: the costs of economic war are high and the',
      'normal: gains are low, so firms and',
      'normal: states hold back from a self-defense spiral that ends in',
      'normal: a war nobody wanted to fight.',
      'normal: Next page text.',
      'tag: Next tag',
    ].join('\n'));
  });
  it('keeps the formatting on the words it joins', () => {
    withDictionary();
    let s = pdfCard();
    const sel = select(s, 'the costs of eco-', 'nomic war');
    s = s.apply(sel.tr.addMark(sel.selection.from, sel.selection.to, schema.marks.underline.create()));
    const out = run(caret(s, 'gains'), repairPdf);
    expect(map(out).split('\n')[2]).toBe('normal: [the costs of economic war]{underline} are high and the');
  });
  it('works on a selection with no heading above, and is in the Card menu', () => {
    const s = make([['normal', 'deter\u00AD'], ['normal', 'rence ﬂows']]);
    expect(map(run(select(s, 'deter', 'flows'.replace('fl', 'ﬂ')), repairPdf))).toBe('normal: deterrence flows');
    expect(CARD_TOOLS.flatMap((x) => x.items).some((i) => i.id === 'repairPdf')).toBe(true);
  });
  it('never touches a cite, in any card of the range', () => {
    const s = make([
      ['block', 'Block'],
      ['tag', 'A'], ['normal', 'Smith 21'], ['normal', 'body one.'], ['normal', 'and more.'], ['normal', 'and more still.'],
      ['tag', 'B'], ['normal', 'Smith 22'], ['normal', 'body two.'], ['normal', 'more.'], ['normal', 'still more.'],
      ['tag', 'C'], ['normal', 'Smith 23'], ['normal', 'body three.'],
    ]);
    const s2 = run(caret(s, 'Block'), repairPdf);
    expect(map(s2)).toBe(map(s));
  });
  it('does nothing when there is nothing to repair', () => {
    const s = caret(make([['tag', 'T'], ['normal', 'plain words']]), 'plain');
    expect(repairPdf(s)).toBe(false);
  });
});

describe('repair on paste', () => {
  let views: EditorView[] = [];
  afterEach(() => { views.forEach((v) => { v.destroy(); v.dom.parentElement?.remove(); }); views = []; });
  const view = () => {
    const mount = document.body.appendChild(document.createElement('div'));
    const v = createView(mount, () => {}, schema.node('doc', null, [schema.node('paragraph', { style: 'normal' })]));
    views.push(v);
    return v;
  };
  const PDF = 'slower eco-\n12\nnomic growth and ﬁrms\nthat fail';
  it('a plain text paste comes in repaired, one paragraph per line', () => {
    g.ClipboardEvent ??= class extends Event { clipboardData = null; };
    withDictionary();
    const v = view();
    v.pasteText(PDF);
    expect(map(v.state)).toBe('normal: slower economic growth and firms\nnormal: that fail');
  });
  it('F2 repairs before it condenses', () => {
    withDictionary();
    setPref(P.pasteCondense, true);
    setPref(P.condense, 'merge');
    const s = run(make([['normal', '']]), insertPlainText(PDF));
    expect(map(s)).toBe('normal: slower economic growth and firms that fail');
  });
  it('turned off in Settings, a paste comes in as it was', () => {
    g.ClipboardEvent ??= class extends Event { clipboardData = null; };
    withDictionary();
    setPref(P.pdfRepair, false);
    const v = view();
    v.pasteText('eco-\nnomic');
    expect(map(v.state)).toBe('normal: eco-\nnormal: nomic');
  });
  it('fails closed when the checker calls everything a word (no dictionary loaded)', () => {
    g.ClipboardEvent ??= class extends Event { clipboardData = null; };
    g.falcon = { isWordMisspelled: () => false };
    const v = view();
    v.pasteText('eco-\nnomic');
    expect(map(v.state)).toBe('normal: eco-nomic');
  });
});
