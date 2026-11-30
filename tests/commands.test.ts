import { afterEach, describe, expect, it } from 'vitest';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { GapCursor } from 'prosemirror-gapcursor';
import { Selection, TextSelection, type EditorState } from 'prosemirror-state';
import { falconKeys as K } from '../src/editor/keymap';
import { insertPlainText, NO_BRIDGE } from '../src/editor/commands';
import { createState, createView } from '../src/editor/editor';
import { schema, type ParaStyle } from '../src/editor/schema';
import { MultiSelection } from '../src/editor/multi';
import { at, caret, make, map, run, select } from './helpers';
import { P, resetPrefs, setPref } from '../src/editor/prefs';

const BODY = 'The rapid expansion of AI has pushed utilities to their limits.';
const card = () => make([['tag', 'Grid tag here'], ['normal', 'Smith 24, Professor at MIT'], ['normal', BODY]]);
const body = (s: ReturnType<typeof card>) => map(s).split('\n')[2];
/** Select from where `start` begins up to where `end` begins. */
const range = (s: EditorState, start: string, end: string) => s.apply(s.tr.setSelection(TextSelection.create(s.doc, at(s, start), at(s, end))));

describe('underline (F9)', () => {
  it('underlines the word at the cursor when nothing is selected', () => {
    expect(body(run(caret(card(), 'expansion', 3), K.F9))).toBe('normal: The rapid [expansion]{underline} of AI has pushed utilities to their limits.');
  });
  it('toggles off when all of the selection is underlined', () => {
    let s = run(select(card(), 'pushed utilities'), K.F9);
    s = run(s, K.F9);
    expect(body(s)).toBe(`normal: ${BODY}`);
  });
  it('extends to the whole selection when only part is underlined', () => {
    let s = run(select(card(), 'pushed utilities'), K.F9);
    s = run(select(s, 'utilities to their'), K.F9);
    expect(body(s)).toBe('normal: The rapid expansion of AI has [pushed utilities to their]{underline} limits.');
  });
  it('never underlines the spaces at the edges of the selection', () => {
    expect(body(run(select(card(), 'pushed utilities '), K.F9))).toBe('normal: The rapid expansion of AI has [pushed utilities]{underline} to their limits.');
  });
  // A space underlined on its own, as bridging would never leave it but an imported file can.
  const spaced = () => {
    const s = make([['normal', 'across the globe, had an impact.']]);
    return s.apply(s.tr.addMark(at(s, ' had'), at(s, 'impact', 6), schema.marks.underline.create()).setMeta(NO_BRIDGE, true));
  };
  for (const key of ['F9', 'Mod-u'] as const) {
    it(`${key} takes underline off a selected space, and a second press puts it back`, () => {
      const on = spaced();
      expect(map(on)).toBe('normal: across the globe,[ had an impact]{underline}.');
      const off = run(range(on, ' had', 'had'), K[key]);
      expect(map(off)).toBe('normal: across the globe, [had an impact]{underline}.');
      expect(map(run(off, K[key]))).toBe('normal: across the globe,[ had an impact]{underline}.');
    });
  }
  it('takes underline off a selected space between two underlined words', () => {
    let s = run(select(card(), 'pushed utilities'), K.F9);
    expect(body(run(range(s, ' utilities', 'utilities'), K.F9))).toBe('normal: The rapid expansion of AI has [pushed]{underline} [utilities]{underline} to their limits.');
  });
  it('takes underline off everything selected, spaces at the edges too', () => {
    const s = make([['normal', 'Cold, hard facts']]);
    const on = run(select(s, 'Cold, hard'), K.F9);
    expect(map(run(range(on, ', hard', 'hard'), K.F9))).toBe('normal: [Cold]{underline}, [hard]{underline} facts');
  });
  it('replaces emphasis, taking the boxed spaces next to it', () => {
    let s = run(select(card(), 'pushed utilities to'), K.F10);
    s = run(select(s, 'utilities'), K.F9);
    expect(body(s)).toBe('normal: The rapid expansion of AI has [pushed]{emphasis}[ utilities ]{underline}[to]{emphasis} their limits.');
  });
});

describe('emphasis (F10)', () => {
  it('is apply-only and replaces underline', () => {
    let s = run(select(card(), 'pushed utilities to'), K.F9);
    s = run(select(s, 'utilities'), K.F10);
    s = run(s, K.F10);
    expect(body(s)).toBe('normal: The rapid expansion of AI has [pushed ]{underline}[utilities]{emphasis}[ to]{underline} their limits.');
  });
});

describe('highlight (F11) and clear (F12)', () => {
  it('does nothing with no selection', () => {
    expect(body(run(caret(card(), 'pushed', 2), K.F11))).toBe(`normal: ${BODY}`);
  });
  it('comes off a selected space, and a second press puts it back', () => {
    const s = run(select(card(), 'pushed utilities'), K.F11);
    const off = run(range(s, ' utilities', 'utilities'), K.F11);
    expect(body(off)).toBe('normal: The rapid expansion of AI has [pushed]{highlight:yellow} [utilities]{highlight:yellow} to their limits.');
    expect(body(run(off, K.F11))).toBe('normal: The rapid expansion of AI has [pushed utilities]{highlight:yellow} to their limits.');
  });
  it('toggles, and F12 keeps it while clearing underline', () => {
    let s = run(select(card(), 'pushed utilities'), K.F9);
    s = run(s, K.F11);
    expect(body(s)).toBe('normal: The rapid expansion of AI has [pushed utilities]{highlight:yellow+underline} to their limits.');
    s = run(select(s, 'rapid', 'limits'), K.F12);
    expect(body(s)).toBe('normal: The rapid expansion of AI has [pushed utilities]{highlight:yellow} to their limits.');
    s = run(select(s, 'pushed utilities'), K.F11);
    expect(body(s)).toBe(`normal: ${BODY}`);
  });
});

describe('cite (F8)', () => {
  it('skips heading text in a mixed selection', () => {
    const s = run(select(card(), 'tag here', 'Smith'), K.F8);
    expect(map(s).split('\n').slice(0, 2)).toEqual(['tag: Grid tag here', 'normal: [Smith]{cite} 24, Professor at MIT']);
  });
});

describe('card edges', () => {
  it('Enter at the end of a tag starts body text', () => {
    const s = run(caret(card(), 'here', 4), K.Enter);
    expect(map(s).split('\n').slice(0, 2)).toEqual(['tag: Grid tag here', 'normal: ']);
  });
  it('Enter in the middle of a tag splits it into two tags', () => {
    const s = run(caret(make([['tag', 'Tag one two']]), 'two'), K.Enter);
    expect(map(s)).toBe('tag: Tag one \ntag: two');
  });
  it('Backspace at the start of the first body line does not merge into the tag', () => {
    const s = run(caret(card(), 'Smith'), K.Backspace);
    expect(map(s)).toBe(map(card()));
  });
  it('Backspace at the start of a tag removes a blank line above, else nothing', () => {
    const s0 = make([['normal', 'para'], ['normal', ''], ['tag', 'Tag one']]);
    const s1 = run(caret(s0, 'Tag'), K.Backspace);
    expect(map(s1)).toBe('normal: para\ntag: Tag one');
    expect(map(run(caret(s1, 'Tag'), K.Backspace))).toBe('normal: para\ntag: Tag one');
  });
  it('Backspace at the start of an analytic joins it to the line above, whatever that line is', () => {
    expect(map(run(caret(make([['normal', 'para '], ['analytic', 'Two']]), 'Two'), K.Backspace))).toBe('normal: para Two');
    expect(map(run(caret(make([['analytic', 'One '], ['analytic', 'Two']]), 'Two'), K.Backspace))).toBe('analytic: One Two');
    expect(map(run(caret(make([['tag', 'Tag '], ['analytic', 'Two']]), 'Two'), K.Backspace))).toBe('tag: Tag Two');
  });
  it('Backspace at the start of an analytic under a table leaves the table alone', () => {
    const p = (t: string, style: ParaStyle = 'normal') => schema.node('paragraph', { style }, [schema.text(t)]);
    const table = schema.node('table', null, [schema.node('table_row', null, [schema.node('table_cell', null, [p('cell')])])]);
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const view = createView(mount, () => {}, schema.node('doc', null, [p('above'), table, p('Two', 'analytic')]));
    try {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at(view.state, 'Two'))));
      const before = map(view.state);
      // the whole keydown chain, as a real key goes: Falcon's keys, then the editor's own
      for (let i = 0; i < 2; i++) view.someProp('handleKeyDown', (f) => f(view, new KeyboardEvent('keydown', { key: 'Backspace' })));
      expect(map(view.state)).toBe(before);
      expect(view.state.selection.empty).toBe(true);
    } finally { view.destroy(); mount.remove(); }
  });
  it('Backspace at the start of an analytic takes out a blank line above first', () => {
    expect(map(run(caret(make([['normal', 'para'], ['normal', ''], ['analytic', 'Two']]), 'Two'), K.Backspace))).toBe('normal: para\nanalytic: Two');
  });
  it('body text under an analytic still stays off it', () => {
    const s = make([['analytic', 'One'], ['normal', 'body']]);
    expect(map(run(caret(s, 'body'), K.Backspace))).toBe(map(s));
  });
  it('Delete at the end of a line pulls up an analytic, but not a tag', () => {
    const s = make([['normal', 'para '], ['analytic', 'Two']]);
    expect(map(run(caret(s, 'para ', 5), K.Delete))).toBe('normal: para Two');
    const t = make([['normal', 'para '], ['tag', 'Two']]);
    expect(map(run(caret(t, 'para ', 5), K.Delete))).toBe(map(t));
  });
  it('Backspace at the start of a tag joins it to a bare tag above, but never to a card with text', () => {
    expect(map(run(caret(make([['tag', 'Warming is real '], ['tag', 'and fast']]), 'and'), K.Backspace))).toBe('tag: Warming is real and fast');
    const card2 = make([['tag', 'One'], ['normal', 'body'], ['tag', 'Two']]);
    expect(map(run(caret(card2, 'Two'), K.Backspace))).toBe(map(card2));
    // a tag doesn't join an analytic or a heading either
    for (const style of ['analytic', 'block'] as ParaStyle[]) {
      const s = make([[style, 'Above'], ['tag', 'Two']]);
      expect(map(run(caret(s, 'Two'), K.Backspace))).toBe(map(s));
    }
  });
  it('Delete at the end of a tag joins a tag or analytic under it, nothing else', () => {
    expect(map(run(caret(make([['tag', 'One '], ['tag', 'Two']]), 'One ', 4), K.Delete))).toBe('tag: One Two');
    expect(map(run(caret(make([['tag', 'One '], ['analytic', 'Two']]), 'One ', 4), K.Delete))).toBe('tag: One Two');
    const s = make([['analytic', 'One '], ['tag', 'Two']]);
    expect(map(run(caret(s, 'One ', 4), K.Delete))).toBe(map(s));
  });
  it('a line of only spaces counts as blank at a card edge', () => {
    expect(map(run(caret(make([['normal', 'para'], ['normal', '   '], ['tag', 'Tag']]), 'Tag'), K.Backspace))).toBe('normal: para\ntag: Tag');
    const s = run(caret(make([['normal', 'para'], ['tag', '  ']]), '  ', 0), K.Backspace);
    expect(map(s)).toBe('normal: para');
    expect(s.selection.from).toBe(at(s, 'para', 4));
    expect(map(run(caret(make([['tag', 'Tag'], ['normal', '  '], ['normal', 'body']]), 'Tag', 3), K.Delete))).toBe('tag: Tag\nnormal: body');
    expect(map(run(caret(make([['normal', 'body'], ['tag', ' ']]), 'body', 4), K.Delete))).toBe('normal: body');
  });
  it('Backspace at the start of a tag leaves a table above alone', () => {
    const p = (t: string, style: ParaStyle = 'normal') => schema.node('paragraph', { style }, [schema.text(t)]);
    const table = schema.node('table', null, [schema.node('table_row', null, [schema.node('table_cell', null, [p('cell')])])]);
    const s = createState(schema.node('doc', null, [p('above'), table, p('Tag', 'tag')]));
    expect(map(run(caret(s, 'Tag'), K.Backspace))).toBe(map(s));
  });
  it('deleting a triple-clicked line takes the whole line, and the next one keeps its style', () => {
    const s = make([['tag', 'Tag'], ['normal', 'Smith 24'], ['normal', 'body']]);
    const tripled = s.apply(s.tr.setSelection(TextSelection.create(s.doc, at(s, 'Tag'), at(s, 'Smith'))));
    for (const key of [K.Backspace, K.Delete]) {
      const after = run(tripled, key);
      expect(map(after)).toBe('normal: Smith 24\nnormal: body');
      expect(after.selection.from).toBe(at(after, 'Smith'));
    }
  });
  it('Backspace on an empty line under a tag removes it', () => {
    const s = make([['tag', 'Tag'], ['normal', '']]);
    const after = run(s.apply(s.tr.setSelection(Selection.atEnd(s.doc))), K.Backspace);
    expect(map(after)).toBe('tag: Tag');
  });
});

describe('F12 clears to normal, like CardMirror', () => {
  it('a tag, analytic or heading with the cursor in it goes back to a normal line, highlight kept', () => {
    for (const style of ['tag', 'analytic', 'undertag', 'pocket'] as ParaStyle[]) {
      let s = make([[style, 'Warming is real']]);
      s = run(select(s, 'Warming is real'), K.F11);
      s = run(caret(s, 'real'), K.F12);
      expect(map(s)).toBe('normal: [Warming is real]{highlight:yellow}');
    }
  });
  it('lines a selection covers whole go normal; a line it only touches keeps its style', () => {
    const s = make([['tag', 'Tag one'], ['analytic', 'An analytic'], ['tag', 'Tag two']]);
    expect(map(run(select(s, 'Tag one', 'Tag two'), K.F12))).toBe('normal: Tag one\nnormal: An analytic\nnormal: Tag two');
    expect(map(run(select(s, 'one', 'An'), K.F12))).toBe('tag: Tag one\nanalytic: An analytic\ntag: Tag two');
  });
});

describe('F9 and F10 with the cursor next to punctuation', () => {
  it('take the word the punctuation hangs on, instead of doing nothing', () => {
    expect(map(run(caret(make([['normal', 'it grows growth.']]), 'growth.', 7), K.F9))).toBe('normal: it grows [growth.]{underline}');
    expect(map(run(caret(make([['normal', 'see (aside)']]), '(aside)', 7), K.F10))).toBe('normal: see [(aside)]{emphasis}');
    expect(map(run(caret(make([['normal', 'a. b']]), 'a.', 2), K.F9))).toBe('normal: [a.]{underline} b');
  });
  it("stop at a line break: the next line's words aren't part of it", () => {
    const br = () => schema.nodes.hard_break.create();
    const s = createState(schema.node('doc', null, [schema.node('paragraph', null, [schema.text('economic growth.'), br(), schema.text('Next words')])]));
    expect(map(run(caret(s, 'growth.', 7), K.F9))).toContain('[growth.]{underline}');
    expect(map(run(caret(s, 'growth.', 7), K.F9))).not.toMatch(/\[[^\]]*Next[^\]]*\]\{underline/);
    const s2 = createState(schema.node('doc', null, [schema.node('paragraph', null, [schema.text('the plan'), br(), schema.text('(aside) here')])]));
    expect(map(run(caret(s2, '(aside)'), K.F10))).toContain('[(aside)]{emphasis}');
    expect(map(run(caret(s2, '(aside)'), K.F10))).not.toMatch(/\[[^\]]*plan[^\]]*\]\{emphasis/);
  });
  it('still do nothing between spaces, or on a line of only punctuation', () => {
    const s = make([['normal', 'one  two'], ['normal', '...']]);
    expect(K.F9(caret(s, 'one ', 4))).toBe(false);
    expect(K.F9(caret(s, '...', 3))).toBe(false);
  });
});

describe('structure keys', () => {
  it('F6 in a body line converts it to a block', () => {
    expect(map(run(caret(card(), 'rapid'), K.F6)).split('\n')[2]).toBe(`block: ${BODY}`);
  });
});

describe('shrink, case, condense', () => {
  it('Mod-8 shrinks unread text in the card, then cycles smaller', () => {
    let s = run(select(card(), 'pushed utilities'), K.F9);
    s = run(caret(s, 'rapid'), K['Mod-8']);
    expect(body(s)).toBe('normal: [The rapid expansion of AI has ]{size:8pt}[pushed utilities]{underline}[ to their limits.]{size:8pt}');
    s = run(s, K['Mod-8']);
    expect(body(s)).toContain('{size:7pt}');
  });
  it('Mod-8 leaves the cite line, undertags and analytics alone, like CardMirror: only card text shrinks', () => {
    const c = createState(schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Tag')]),
      schema.node('paragraph', { style: 'undertag' }, [schema.text('a note')]),
      schema.node('paragraph', null, [schema.text('Smith 24', [schema.marks.cite.create()]), schema.text(', Professor at MIT')]),
      schema.node('paragraph', null, [schema.text('skipped '), schema.text('read', [schema.marks.underline.create()]), schema.text(' and '), schema.text('lit', [schema.marks.emphasis.create()])]),
      schema.node('paragraph', { style: 'analytic' }, [schema.text('they drop it')]),
    ]));
    expect(map(run(caret(c, 'skipped'), K['Mod-8']))).toBe([
      'tag: Tag', 'undertag: a note', 'normal: [Smith 24]{cite}, Professor at MIT',
      'normal: [skipped ]{size:8pt}[read]{underline}[ and ]{size:8pt}[lit]{emphasis}', 'analytic: they drop it',
    ].join('\n'));
  });
  it('Mod-8 shrinks the card text from a caret or a selection in the tag or cite, never the tag or cite', () => {
    const c = createState(schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Tag words')]),
      schema.node('paragraph', null, [schema.text('Smith 24', [schema.marks.cite.create()]), schema.text(', Professor at MIT')]),
      schema.node('paragraph', null, [schema.text('skipped '), schema.text('read', [schema.marks.underline.create()]), schema.text(' rest')]),
    ]));
    const want = 'tag: Tag words\nnormal: [Smith 24]{cite}, Professor at MIT\nnormal: [skipped ]{size:8pt}[read]{underline}[ rest]{size:8pt}';
    for (const w of ['words', 'Smith', 'Professor', 'skipped']) expect(map(run(caret(c, w), K['Mod-8']))).toBe(want);
    for (const w of ['Tag words', 'words', 'Smith 24', 'Professor']) expect(map(run(select(c, w), K['Mod-8']))).toBe(want);
    // a selection from the tag that ends right at the start of the card text (Shift-Down) still counts as the tag
    expect(map(run(c.apply(c.tr.setSelection(TextSelection.create(c.doc, at(c, 'Tag'), at(c, 'skipped')))), K['Mod-8']))).toBe(want);
    // a selection over card text still shrinks just that
    expect(map(run(select(c, 'skipped'), K['Mod-8'])).split('\n')[2]).toBe('normal: [skipped]{size:8pt} [read]{underline} rest');
  });
  it('A up and A down step every run from its own size, whatever its format', async () => {
    const { stepFontSize } = await import('../src/editor/font-size');
    const pt = (n: number) => schema.marks.size.create({ pt: n });
    const s0 = createState(schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Tag')]),
      schema.node('paragraph', null, [schema.text('Smith 24', [schema.marks.cite.create()]), schema.text(' quals')]),
      schema.node('paragraph', null, [schema.text('small', [pt(8)]), schema.text(' plain '), schema.text('read', [schema.marks.underline.create(), schema.marks.highlight.create({ color: 'yellow' })])]),
    ]));
    const all = s0.apply(s0.tr.setSelection(TextSelection.create(s0.doc, 0, s0.doc.content.size)));
    expect(map(run(all, stepFontSize(-1)))).toBe([
      'tag: [Tag]{size:12pt}', 'normal: [Smith 24]{cite+size:12pt}[ quals]{size:10pt}',
      'normal: [small]{size:7pt}[ plain ]{size:10pt}[read]{highlight:yellow+size:10pt+underline}',
    ].join('\n'));
    expect(map(run(all, stepFontSize(1))).split('\n')[2]).toBe('normal: [small]{size:9pt}[ plain ]{size:12pt}[read]{highlight:yellow+size:12pt+underline}');
  });
  it('Mod-8 takes every unread word to 8pt before anything goes smaller', () => {
    const s0 = make([['tag', 'Tag'], ['normal', 'Smith 24'], ['normal', 'first part'], ['normal', 'second part']]);
    // the card starts at 8pt and the rest is normal: it must not step to 7pt
    let s = run(select(s0, 'Smith 24'), K['Mod-8']);
    s = run(caret(s, 'first'), K['Mod-8']);
    expect(map(s)).toBe('tag: Tag\nnormal: [Smith 24]{size:8pt}\nnormal: [first part]{size:8pt}\nnormal: [second part]{size:8pt}');
    expect(map(run(s, K['Mod-8']))).toContain('[second part]{size:7pt}');
    // text already below 8pt comes back up to meet the rest, then they step down together
    s = run(select(s0, 'Smith 24'), K['Mod-8']);
    s = run(select(s, 'Smith 24'), K['Mod-8']);
    s = run(caret(s, 'first'), K['Mod-8']);
    expect(map(s)).toBe('tag: Tag\nnormal: [Smith 24]{size:8pt}\nnormal: [first part]{size:8pt}\nnormal: [second part]{size:8pt}');
  });
  it('Mod-8 goes by the text it shrinks: a protected omission note sets no size, highlighted text stays', () => {
    const note = make([['tag', 'Tag'], ['normal', 'Smith 24'], ['normal', '[Table Omitted] then the rest']]);
    setPref(P.shrinkProtect, false);
    let s = run(run(select(note, '[Table Omitted]'), K['Mod-8']), K['Mod-8']);
    resetPrefs();
    s = run(caret(s, 'rest'), K['Mod-8']);
    expect(map(s).split('\n')[2]).toBe('normal: [[Table Omitted]]{size:7pt}[ then the rest]{size:8pt}');
    const lit = run(select(card(), 'pushed utilities'), K.F11);
    expect(body(run(caret(lit, 'rapid'), K['Mod-8']))).toBe('normal: [The rapid expansion of AI has ]{size:8pt}[pushed utilities]{highlight:yellow}[ to their limits.]{size:8pt}');
  });
  it('Smart Shrink: unread paragraphs to 5pt, unread words around read ones to 8pt, and no cycling', () => {
    setPref(P.smartShrink, true);
    try {
      const s0 = make([['tag', 'Tag'], ['normal', 'Smith 24'], ['normal', 'skip all of this'], ['normal', BODY], ['normal', 'see [Table Omitted] here']]);
      let s = run(select(s0, 'pushed utilities'), K.F9);
      s = run(caret(s, 'skip'), K['Mod-8']);
      const lines = map(s).split('\n');
      expect(lines[2]).toBe('normal: [skip all of this]{size:5pt}');
      expect(lines[3]).toBe('normal: [The rapid expansion of AI has ]{size:8pt}[pushed utilities]{underline}[ to their limits.]{size:8pt}');
      expect(lines[4]).toBe('normal: [see ]{size:5pt}[Table Omitted][ here]{size:5pt}');
      expect(map(run(s, K['Mod-8']))).toBe(map(s));
      expect(map(run(s, K['Mod-Shift-8']))).toBe(map(run(select(s0, 'pushed utilities'), K.F9)));
      setPref(P.shrinkMin, 6);
      expect(map(run(caret(run(select(s0, 'pushed utilities'), K.F9), 'skip'), K['Mod-8'])).split('\n')[2]).toBe('normal: [skip all of this]{size:6pt}');
    } finally { resetPrefs(); }
  });
  it('Mod-Shift-8 regrows only what Mod-8 shrinks: a tag, read text and a cite keep their own sizes', () => {
    const pt = (n: number) => schema.marks.size.create({ pt: n });
    const s0 = createState(schema.node('doc', null, [
      schema.node('paragraph', { style: 'block' }, [schema.text('Block')]),
      schema.node('paragraph', { style: 'tag' }, [schema.text('Tag', [pt(13)])]),
      schema.node('paragraph', null, [schema.text('Smith 24', [schema.marks.cite.create(), pt(12)])]),
      schema.node('paragraph', null, [schema.text('skipped text '), schema.text('kept words', [pt(12), schema.marks.underline.create()])]),
    ]));
    // from the block (its whole section) and from a selection across the tag
    for (const s1 of [caret(s0, 'Block'), select(s0, 'Tag', 'kept words')]) {
      const shrunk = run(s1, K['Mod-8']);
      expect(map(shrunk)).toContain('[skipped text ]{size:8pt}');
      const back = run(shrunk, K['Mod-Shift-8']);
      expect(map(back)).toBe(map(s0));
    }
  });
  it('Shift-F3 cycles lower → UPPER → Title → lower', () => {
    let s = run(select(card(), 'rapid expansion'), K['Shift-F3']);
    expect(body(s)).toContain('RAPID EXPANSION');
    s = run(s, K['Shift-F3']);
    expect(body(s)).toContain('Rapid Expansion');
    s = run(s, K['Shift-F3']);
    expect(body(s)).toContain('rapid expansion');
  });
  it('F3 with integrity keeps paragraphs and collapses spaces; Alt-F3 merges', () => {
    const s0 = make([['tag', 'Tag'], ['normal', 'cite'], ['normal', 'one   two'], ['normal', 'three']]);
    expect(map(run(caret(s0, 'three', 1), K.F3))).toBe('tag: Tag\nnormal: cite\nnormal: one two\nnormal: three');
    expect(map(run(select(s0, 'one', 'three'), K['Alt-F3']))).toBe('tag: Tag\nnormal: cite\nnormal: one two three');
  });
});

describe('the cite line, for condense and Alt-F8', () => {
  it('condense leaves the cite alone after an undertag or a blank line, and keeps it in a one-paragraph card', () => {
    const under = make([['tag', 'Tag'], ['undertag', 'my note'], ['normal', 'Smith 24'], ['normal', 'one'], ['normal', 'two']]);
    expect(map(run(caret(under, 'two', 1), K['Alt-F3']))).toBe('tag: Tag\nundertag: my note\nnormal: Smith 24\nnormal: one two');
    const blank = make([['tag', 'Tag'], ['normal', ''], ['normal', 'Smith 24'], ['normal', 'one'], ['normal', 'two']]);
    expect(map(run(caret(blank, 'two', 1), K['Alt-F3']))).toBe('tag: Tag\nnormal: \nnormal: Smith 24\nnormal: one two');
    expect(map(run(caret(make([['tag', 'Tag'], ['normal', 'one   two']]), 'two'), K.F3))).toBe('tag: Tag\nnormal: one two');
  });
  it('condense merges an analytic\'s body, which has no cite line', () => {
    const s0 = make([['analytic', 'An'], ['normal', 'one'], ['normal', 'two']]);
    expect(map(run(caret(s0, 'two', 1), K['Alt-F3']))).toBe('analytic: An\nnormal: one two');
  });
  it('Alt-F8 copies the cite, not the undertag above it', () => {
    const s0 = make([['tag', 'Prev'], ['undertag', 'my note'], ['normal', 'Smith 24'], ['normal', 'body'], ['tag', 'New'], ['normal', '']]);
    const s = run(s0.apply(s0.tr.setSelection(Selection.atEnd(s0.doc))), K['Alt-F8']);
    expect(map(s).split('\n').slice(4)).toEqual(['tag: New', 'normal: Smith 24']);
  });
});

describe('multi-selection', () => {
  it('typing, F2 and paste all land at the last stretch, with the cursor after them', () => {
    let s0 = make([['normal', 'one two three four']]);
    s0 = s0.apply(s0.tr.setSelection(MultiSelection.create(s0.doc, [{ from: at(s0, 'two'), to: at(s0, 'two', 3) }, { from: at(s0, 'four'), to: at(s0, 'four', 4) }])));
    const view = createView(document.createElement('div'), () => {}, s0.doc);
    view.dispatch(view.state.tr.setSelection(MultiSelection.create(view.state.doc, (s0.selection as MultiSelection).spans)));
    view.dom.dispatchEvent(new KeyboardEvent('keypress', { charCode: 'Z'.charCodeAt(0), bubbles: true, cancelable: true }));
    const typed = view.state;
    const f2 = run(s0, insertPlainText('Z'));
    const pasted = s0.apply(s0.tr.replaceSelection(new Slice(Fragment.from(s0.schema.node('paragraph', null, [s0.schema.text('Z')])), 1, 1)));
    for (const s of [typed, f2, pasted]) {
      expect(map(s)).toBe('normal: one  three Z');
      expect([s.selection.empty, s.selection.from]).toEqual([true, at(s, 'Z', 1)]);
    }
  });
});

describe('moving around and moving cards', () => {
  const doc = () => make([['block', 'Block'], ['tag', 'Card A'], ['normal', 'a body'], ['tag', 'Card B'], ['normal', 'b body'], ['tag', 'Card C']]);
  it('Mod-Alt-Down moves the card below its neighbor, cursor along', () => {
    const s = run(caret(doc(), 'a body', 2), K['Mod-Alt-ArrowDown']);
    expect(map(s)).toBe('block: Block\ntag: Card B\nnormal: b body\ntag: Card A\nnormal: a body\ntag: Card C');
    expect(s.selection.$from.parent.textContent).toBe('a body');
  });
  it('Mod-Alt-Up moves it back', () => {
    const s = run(caret(doc(), 'b body'), K['Mod-Alt-ArrowUp']);
    expect(map(s)).toBe('block: Block\ntag: Card B\nnormal: b body\ntag: Card A\nnormal: a body\ntag: Card C');
  });
  it('a card does not move above its block', () => {
    const s = run(caret(doc(), 'Card A'), K['Mod-Alt-ArrowUp']);
    expect(map(s)).toBe(map(doc()));
  });
  describe('next to a table', () => {
    const p = (t: string, style: ParaStyle = 'normal') => schema.node('paragraph', { style }, [schema.text(t)]);
    const table = () => schema.node('table', null, [schema.node('table_row', null, ['c1', 'c2'].map((t) => schema.node('table_cell', null, [p(t)])))]);
    const where = (s: EditorState) => [s.selection.$head.parent.isTextblock, s.selection.$head.parent.textContent, s.selection.$head.parentOffset];
    it('selecting by paragraph into a table stops in its cell text', () => {
      const s0 = createState(schema.node('doc', null, [p('above'), table(), p('below')]));
      for (const key of ['Ctrl-Shift-ArrowDown', 'Alt-Shift-ArrowDown']) {
        const s = run(caret(s0, 'above', 5), K[key]);
        expect(s.selection.anchor).toBe(at(s0, 'above', 5));
        expect(where(s)).toEqual([true, 'c2', 2]);
      }
      // (from the very start of a line, prosemirror-tables would trim a selection ending there to the cell)
      for (const key of ['Ctrl-Shift-ArrowUp', 'Alt-Shift-ArrowUp']) {
        const s = run(run(caret(s0, 'below', 2), K[key]), K[key]);
        expect(s.selection.anchor).toBe(at(s0, 'below', 2));
        expect(where(s)).toEqual([true, 'c1', 0]);
      }
    });
    it('moving a card that ends in a table, from the cursor after the table, keeps the cursor in the table', () => {
      const s0 = createState(schema.node('doc', null, [p('Card A', 'tag'), p('a body'), p('Card B', 'tag'), table()]));
      const s = run(s0.apply(s0.tr.setSelection(new GapCursor(s0.doc.resolve(s0.doc.content.size)))), K['Mod-Alt-ArrowUp']);
      expect(map(s).split('\n').filter((l) => !l.startsWith('cell'))).toEqual(['tag: Card B', 'table 1 rows', 'tag: Card A', 'normal: a body']);
      expect(where(s)).toEqual([true, 'c2', 2]);
    });
  });
  it('PageDown/PageUp jump between headings', () => {
    let s = run(caret(doc(), 'a body', 1), K.PageDown);
    expect(s.selection.$from.parent.textContent).toBe('Card B');
    s = run(s, K.PageUp);
    expect(s.selection.$from.parent.textContent).toBe('Card A');
  });
});

describe('analytic (Mod-F7) over imported run color', () => {
  const navy = () => {
    const s = make([['tag', 'Switch sides solves'], ['normal', 'body']]);
    const end = 1 + 'Switch sides solves'.length;
    return s.apply(s.tr.addMark(1, end, schema.marks.color.create({ color: '#1F3864' })));
  };
  it('drops the inline color so the Settings analytic color shows', () => {
    expect(map(navy()).split('\n')[0]).toBe('tag: [Switch sides solves]{color}');
    expect(map(run(caret(navy(), 'sides', 1), K['Mod-F7'])).split('\n')[0]).toBe('analytic: Switch sides solves');
  });
  it('keeps inline color when the line becomes a hat', () => {
    expect(map(run(caret(navy(), 'sides', 1), K.F5)).split('\n')[0]).toBe('hat: [Switch sides solves]{color}');
  });
});

describe('applying a style, like CardMirror', () => {
  const small = (t: string) => schema.text(t, [schema.marks.size.create({ pt: 8 })]);
  const para = (...kids: PMNode[]) => createState(schema.node('doc', null, [schema.node('paragraph', { style: 'normal' }, kids)]));
  const hl = schema.marks.highlight.create({ color: 'cyan' });
  afterEach(() => setPref(P.styleOffClears, true));
  it('shrunk text goes back to full size when underlined, emphasized or cited', () => {
    for (const key of ['F9', 'F10', 'F8']) {
      const s = run(select(para(small('tiny words')), 'tiny words'), K[key]);
      expect(map(s)).not.toContain('size');
    }
  });
  it('hand formatting goes, highlight stays', () => {
    const marks = [schema.marks.bold.create(), schema.marks.italic.create(), schema.marks.shading.create(), schema.marks.color.create({ color: '#FF0000' }), hl];
    const s = run(select(para(schema.text('marked', marks)), 'marked'), K.F9);
    expect(map(s)).toBe('normal: [marked]{highlight:cyan+underline}');
  });
  it('taking underline off leaves plain text, unless Settings says keep it', () => {
    const under = () => para(schema.text('lit', [schema.marks.underline.create(), hl]));
    expect(map(run(select(under(), 'lit'), K.F9))).toBe('normal: lit');
    setPref(P.styleOffClears, false);
    expect(map(run(select(under(), 'lit'), K.F9))).toBe('normal: [lit]{highlight:cyan}');
  });
  it('bold and italic keys leave size alone', () => {
    const s = run(select(para(small('tiny')), 'tiny'), K['Mod-b']);
    expect(map(s)).toContain('size:8pt');
  });
});

describe('pasting an analytic', () => {
  /** Copy `from` to `to` in a doc and paste it through ProseMirror's real clipboard path, with the selection `pick` makes. */
  function pasteInto(src: EditorState, from: number, to: number, into: EditorState, pick: (s: EditorState) => EditorState) {
    const copy = createView(document.createElement('div'), () => {}, src.doc);
    const { dom } = copy.serializeForClipboard(copy.state.doc.slice(from, to, true));
    const view = createView(document.createElement('div'), () => {}, into.doc);
    view.updateState(pick(view.state));
    view.pasteHTML(dom.innerHTML, new Event('paste') as ClipboardEvent);
    const out = map(view.state);
    copy.destroy();
    view.destroy();
    return out;
  }
  const lines: [ParaStyle, string][] = [['analytic', 'Second point'], ['normal', 'next line']];
  const src = make(lines);
  const whole = [1, 13] as const;

  it('sits next to the words on the line it lands on', () => {
    expect(pasteInto(src, ...whole, make([['analytic', 'First point ']]), (s) => caret(s, 'First point ', 12))).toBe('analytic: First point Second point');
    expect(pasteInto(src, ...whole, make([['normal', 'one  two']]), (s) => caret(s, 'one ', 4))).toBe('normal: one Second point two');
  });
  it('works for a few words of it, and for a triple-clicked line', () => {
    expect(pasteInto(src, 8, 13, make([['analytic', 'A ']]), (s) => caret(s, 'A ', 2))).toBe('analytic: A point');
    expect(pasteInto(src, 1, 15, make([['analytic', 'A ']]), (s) => caret(s, 'A ', 2))).toBe('analytic: A Second point');
  });
  it('keeps its style on an empty line or over a whole line', () => {
    expect(pasteInto(src, ...whole, make([['normal', '']]), (s) => s)).toBe('analytic: Second point');
    expect(pasteInto(src, ...whole, make([['normal', 'old']]), (s) => select(s, 'old'))).toBe('analytic: Second point');
  });
  it('an undertag goes inline too, and so do a tag\'s words', () => {
    expect(pasteInto(make([['undertag', 'Note'], ['normal', 'x']]), 1, 5, make([['normal', 'A ']]), (s) => caret(s, 'A ', 2))).toBe('normal: A Note');
    expect(pasteInto(make([['tag', 'Tag'], ['normal', 'x']]), 1, 4, make([['normal', 'A ']]), (s) => caret(s, 'A ', 2))).toBe('normal: A Tag');
    const tag = make([['tag', 'Data centers cause blackouts'], ['normal', 'x']]);
    expect(pasteInto(tag, 6, 14, make([['normal', 'one two']]), (s) => caret(s, 'one ', 4))).toBe('normal: one centers two');
    expect(pasteInto(tag, 6, 14, make([['tag', 'one two']]), (s) => caret(s, 'one ', 4))).toBe('tag: one centers two');
    // triple-clicked (it brings its line break) and pasted mid-line: still on that line
    expect(pasteInto(tag, 1, 31, make([['normal', 'one two']]), (s) => caret(s, 'one ', 4))).toBe('normal: one Data centers cause blackoutstwo');
  });
  it('a whole tag line pasted at a line\'s start, or on an empty line, is its own tag line', () => {
    const tag = make([['tag', 'Tag'], ['normal', 'x']]);
    expect(pasteInto(tag, 1, 6, make([['normal', 'Smith 24']]), (s) => caret(s, '', 0)).split('\n')).toEqual(['tag: Tag', 'normal: Smith 24']);
    expect(pasteInto(tag, 1, 4, make([['normal', '']]), (s) => s)).toBe('tag: Tag');
  });
  it('two lines of analytics paste as two lines', () => {
    const two = make([['analytic', 'One'], ['analytic', 'Two'], ['normal', 'x']]);
    expect(pasteInto(two, 1, 9, make([['normal', '']]), (s) => s).split('\n').length).toBe(2);
  });
});
