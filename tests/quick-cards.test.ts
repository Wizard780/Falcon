import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { undo } from 'prosemirror-history';
import { TextSelection, type EditorState } from 'prosemirror-state';
import { DOMSerializer } from 'prosemirror-model';
import { schema } from '../src/editor/schema';
import { markMap } from '../src/editor/editor';
import { P, setPref, clearPref } from '../src/editor/prefs';
import { CARDS_KEY, QC_ERROR_EVENT, addCard, cardContent, deleteCards, keyNote, loadCards, makeKey, saveCards, updateCard, type QuickCard } from '../src/editor/quick-cards/store';
import { exactCard, qcPrefix, rankCards, triggerWord } from '../src/editor/quick-cards/match';
import { landCard, today } from '../src/editor/quick-cards/land';
import { exportFile, readImport } from '../src/editor/quick-cards/transfer';
import { caret, make, map, run } from './helpers';

const para = (style: string, text: string, marks?: object[]) => ({ type: 'paragraph', attrs: { style, indent: 0 }, ...(text ? { content: [{ type: 'text', text, ...(marks ? { marks } : {}) }] } : {}) });
let t = 0;
const qc = (key: string, name: string, content: object[], extra: Partial<QuickCard> = {}): QuickCard =>
  ({ id: `id-${key}`, key, name, tags: [], content, source: 'Impact File.docx', createdAt: ++t, updatedAt: t, ...extra });

const NUKE = qc('!nuke', 'Nuclear war causes extinction', [para('tag', 'Nuclear war causes extinction'), para('normal', 'Reyes 24, Professor'), para('normal', 'soot kills billions')], { tags: ['impact'] });
const NUKEWAR = qc('!nukewar', 'Nuclear war — escalation is fast', [para('tag', 'Escalation is fast'), para('normal', 'Okafor 23'), para('normal', 'leaders have minutes')]);
const WARMING = qc('!warming', 'Warming causes extinction', [para('tag', 'Warming causes extinction'), para('normal', 'tipping points cascade')], { tags: ['impact'] });
const PERM = qc('!perm', 'Perm do both', [para('normal', 'Perm do both: {cursor} not exclusive.')]);
const UPD = qc('!upd', 'Dated note', [para('normal', 'Updated {date}')]);
const CARDS = [NUKE, NUKEWAR, WARMING, PERM, UPD];

/** Type `text` at the caret, one transaction like a keystroke run. */
const typed = (s: EditorState, text: string) => s.apply(s.tr.insertText(text));
const lines = (s: EditorState) => map(s).split('\n');
function expand(s: EditorState, card: QuickCard, prefix = '!', space = false): EditorState {
  const w = triggerWord(s, prefix) ?? { from: s.selection.from, to: s.selection.from };
  const tr = landCard(s, card, w.from, w.to, space);
  if (!tr) throw new Error('nothing landed');
  return s.apply(tr);
}

describe('which cards a shortcut matches', () => {
  it('ranks the exact shortcut first, then shortcuts it starts (shorter first)', () => {
    expect(rankCards(CARDS, '!nuke', '!').map((c) => c.key)).toEqual(['!nuke', '!nukewar']);
    expect(rankCards(CARDS, '!nu', '!').map((c) => c.key)).toEqual(['!nuke', '!nukewar']);
    expect(rankCards(CARDS, '!nukew', '!').map((c) => c.key)).toEqual(['!nukewar']);
    expect(exactCard(CARDS, '!NUKE')).toBe(NUKE);
  });
  it('then name and tag matches, then text matches, newest first on a tie', () => {
    const hits = rankCards(CARDS, '!extinction', '!').map((c) => c.key);
    expect(hits).toEqual(['!warming', '!nuke']); // both names hold it: newer first
    expect(rankCards(CARDS, '!impact', '!').map((c) => c.key)).toEqual(['!warming', '!nuke']);
    expect(rankCards(CARDS, '!minutes', '!').map((c) => c.key)).toEqual(['!nukewar']);
    expect(rankCards(CARDS, '!zzz', '!')).toEqual([]);
  });
  it('just the prefix lists everything, newest first', () => {
    expect(rankCards(CARDS, '!', '!').map((c) => c.key)).toEqual(['!upd', '!perm', '!warming', '!nukewar', '!nuke']);
  });
});

describe('the trigger word', () => {
  const at = (text: string, prefix = '!') => triggerWord(caret(make([['normal', text]]), text, text.length), prefix)?.word ?? null;
  it('starts a word: at the line start or after whitespace', () => {
    expect(at('!nu')).toBe('!nu');
    expect(at('the !nu')).toBe('!nu');
  });
  it('never mid-word', () => {
    expect(at('war!')).toBe(null);
    expect(at('war!nu')).toBe(null);
  });
  it('follows a custom prefix', () => {
    expect(at(';;nu', ';;')).toBe(';;nu');
    expect(at(';nu', ';;')).toBe(null);
    expect(at('!nu', ';;')).toBe(null);
  });
  it('reads the prefix from Settings, falling back to ! when it is not 1 to 3 characters', () => {
    setPref(P.qcPrefix, ';');
    expect(qcPrefix()).toBe(';');
    setPref(P.qcPrefix, 'abcd');
    expect(qcPrefix()).toBe('!');
    setPref(P.qcPrefix, 'a b');
    expect(qcPrefix()).toBe('!');
    clearPref(P.qcPrefix);
    expect(qcPrefix()).toBe('!');
  });
});

describe('where a card lands', () => {
  const file = () => make([
    ['block', 'Deterrence DA'],
    ['tag', 'Uniqueness'], ['normal', 'Marsh 24'], ['normal', 'deterrence holds now'],
    ['tag', 'Link'], ['normal', 'Ito 25'], ['normal', 'cuts read as retreat'],
    ['tag', 'Impact'], ['normal', ''],
  ]);
  it('replaces an empty line that held only the shortcut', () => {
    let s = file();
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.doc.content.size - 1)));
    s = expand(typed(s, '!nuke'), NUKE);
    // and a line to keep typing on, since the card ends the file
    expect(lines(s).slice(-5)).toEqual(['tag: Impact', 'tag: Nuclear war causes extinction', 'normal: Reyes 24, Professor', 'normal: soot kills billions', 'normal: ']);
    expect(map(s)).not.toContain('!nuke');
  });
  it('typed mid-card, lands after that card and takes the shortcut (and its doubled space) out', () => {
    let s = caret(file(), 'deterrence holds', 'deterrence '.length);
    s = typed(s, '!warming '); // typed in the middle of the line: "deterrence !warming holds now"
    s = expand(s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.selection.from - 1))), WARMING); // typed in the middle of the line: "deterrence !warming holds now"

    expect(lines(s).slice(1, 7)).toEqual([
      'tag: Uniqueness', 'normal: Marsh 24', 'normal: deterrence holds now',
      'tag: Warming causes extinction', 'normal: tipping points cascade', 'tag: Link',
    ]);
  });
  it('a caret on a heading lands after the paragraphs under it, before the next heading', () => {
    let s = caret(file(), 'Link', 4);
    s = expand(typed(s, ' !nukewar'), NUKEWAR);
    expect(lines(s).slice(4, 10)).toEqual(['tag: Link', 'normal: Ito 25', 'normal: cuts read as retreat', 'tag: Escalation is fast', 'normal: Okafor 23', 'normal: leaders have minutes']);
  });
  it('lands before blank lines that end the section, not after them', () => {
    let s = make([['tag', 'A'], ['normal', 'body'], ['normal', ''], ['normal', ''], ['tag', 'B']]);
    s = caret(s, 'body', 4);
    s = expand(typed(s, ' !nukewar'), NUKEWAR);
    expect(lines(s)).toEqual(['tag: A', 'normal: body', 'tag: Escalation is fast', 'normal: Okafor 23', 'normal: leaders have minutes', 'normal: ', 'normal: ', 'tag: B']);
  });
  it('an insert at the caret (no shortcut) keeps the spaces around it', () => {
    let s = caret(make([['tag', 'A'], ['normal', 'foo ']]), 'foo ', 4);
    s = s.apply(landCard(s, WARMING, s.selection.from, s.selection.from)!);
    expect(lines(s).slice(0, 3)).toEqual(['tag: A', 'normal: foo ', 'tag: Warming causes extinction']);
  });
  it('a line holding a footnote besides the shortcut is not replaced', () => {
    let s = caret(make([['tag', 'A'], ['normal', '']]), '', 0);
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.doc.content.size - 1)));
    s = s.apply(s.tr.replaceSelectionWith(schema.nodes.footnote.create({ content: [{ type: 'text', text: 'n' }] })));
    s = expand(typed(s, ' !warming'), WARMING);
    expect(lines(s)).toEqual(['tag: A', 'normal: [^n]', 'tag: Warming causes extinction', 'normal: tipping points cascade', 'normal: ']);
  });
  it('a text snippet goes in at the caret, the caret where {cursor} was', () => {
    let s = caret(make([['normal', 'Answer: ']]), 'Answer: ', 8);
    s = expand(typed(s, '!perm'), PERM);
    expect(lines(s)).toEqual(['normal: Answer: Perm do both:  not exclusive.']);
    expect(s.selection.from).toBe(1 + 'Answer: Perm do both: '.length);
  });
  it('fills in {date}, and an expanding space stays after the words', () => {
    let s = caret(make([['normal', '']]), '', 0);
    s = expand(typed(s, '!upd'), UPD, '!', true);
    expect(lines(s)).toEqual([`normal: Updated ${today()} `]);
  });
  it('keeps the marks the card was saved with', () => {
    const marked = qc('!m', 'Marked', [para('tag', 'T'), para('normal', 'body', [{ type: 'underline' }, { type: 'highlight', attrs: { color: 'cyan' } }])]);
    let s = caret(make([['normal', '']]), '', 0);
    s = expand(typed(s, '!m'), marked);
    expect(lines(s)).toEqual(['tag: T', 'normal: [body]{highlight:cyan+underline}', 'normal: ']);
  });
});

describe('undo', () => {
  it('one Mod-Z takes the card back out and leaves the shortcut', () => {
    let s = caret(make([['tag', 'Impact'], ['normal', '']]), '', 0);
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.doc.content.size - 1)));
    for (const ch of '!nuke') s = typed(s, ch); // typed key by key, inside one history group
    const before = map(s);
    s = expand(s, NUKE);
    expect(map(s)).not.toEqual(before);
    s = run(s, undo);
    expect(map(s)).toBe(before);
    expect(lines(s)).toEqual(['tag: Impact', 'normal: !nuke']);
  });
  it('typing right after the card is its own step', () => {
    let s = caret(make([['normal', 'x ']]), 'x ', 2);
    s = expand(typed(s, '!perm'), PERM);
    s = typed(s, 'and more');
    s = run(s, undo);
    expect(lines(s)).toEqual(['normal: x Perm do both:  not exclusive.']);
    s = run(s, undo);
    expect(lines(s)).toEqual(['normal: x !perm']);
  });
});

describe('shortcuts', () => {
  it('a new shortcut is the prefix and the first meaningful word, made unique', () => {
    expect(makeKey('Nuclear war causes extinction', '!', [])).toBe('!nuclear');
    expect(makeKey('The impact', '!', [])).toBe('!impact');
    expect(makeKey('Nuclear war', '!', [{ key: '!nuclear' }])).toBe('!nuclearwar');
    expect(makeKey('Nuclear', '!', [{ key: '!nuclear' }])).toBe('!nuclear2');
    // placeholders aren't meaningful, digits are
    expect(makeKey('XXX---1NC---XXX', ';', [])).toBe(';1nc');
    expect(makeKey('XXX---AT: AFF', '!', [])).toBe('!aff');
  });
  it('says why a shortcut is refused, and notes a prefix of another one', () => {
    expect(keyNote('', CARDS, '!')?.bad).toBe(true);
    expect(keyNote('!a b', CARDS, '!')?.bad).toBe(true);
    expect(keyNote('!NUKE', CARDS, '!')).toEqual({ text: 'Nuclear war causes extinction already uses !nuke.', bad: true });
    expect(keyNote('!nuke', CARDS, '!', NUKE.id)?.bad).toBe(false); // its own shortcut, next to !nukewar
    expect(keyNote('!nu', CARDS, '!')).toEqual({ text: 'Fine next to !nuke: the whole word plus space picks which.', bad: false });
    expect(keyNote('!fresh', CARDS, '!')).toBe(null);
  });
});

describe('storage', () => {
  beforeEach(() => { localStorage.clear(); saveCards([]); });
  it('round trips through localStorage, and drops a card whose content would not build', () => {
    const a = addCard({ name: 'A', key: '!a', tags: ['x'], content: [para('tag', 'A tag')], source: 'f.docx' })!;
    expect(loadCards()).toEqual([a]);
    const raw = JSON.parse(localStorage.getItem(CARDS_KEY)!);
    raw.push({ id: 'bad', name: 'B', key: '!b', tags: [], content: [{ type: 'nope' }] });
    localStorage.setItem(CARDS_KEY, JSON.stringify(raw));
    dispatchEvent(new StorageEvent('storage', { key: CARDS_KEY })); // another window wrote it
    expect(loadCards().map((c) => c.id)).toEqual([a.id]);
    updateCard(a.id, { name: 'A2', key: '!a2' });
    expect(loadCards()[0]).toMatchObject({ name: 'A2', key: '!a2' });
    deleteCards([a.id]);
    expect(loadCards()).toEqual([]);
  });
  it('a full store says so and keeps the list as it was', () => {
    const said = vi.fn();
    addEventListener(QC_ERROR_EVENT, said);
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(addCard({ name: 'A', key: '!a', tags: [], content: [para('normal', 'x')], source: '' })).toBe(null);
    spy.mockRestore();
    removeEventListener(QC_ERROR_EVENT, said);
    expect(said).toHaveBeenCalledOnce();
    expect(loadCards()).toEqual([]);
  });
});

describe('content that would not lay out', () => {
  beforeEach(() => { localStorage.clear(); saveCards([]); });
  it('a stored card is repaired: unknown styles, huge spans, pictures from outside the page', () => {
    const cell = (colspan: number) => ({ type: 'table_cell', attrs: { colspan, rowspan: 1, colwidth: null, background: null }, content: [para('normal', 'c')] });
    const bad = {
      id: 'bad', name: 'Bad', key: '!bad', tags: [], source: '', createdAt: 1, updatedAt: 1,
      content: [
        { type: 'paragraph', attrs: { style: 'cite_line', indent: 99 }, content: [{ type: 'text', text: 'odd style' }] },
        { type: 'table', attrs: { borders: true }, content: [{ type: 'table_row', content: [cell(1e9)] }] },
        { type: 'paragraph', attrs: { style: 'normal', indent: 0 }, content: [
          { type: 'image', attrs: { src: 'file:///etc/passwd' } }, { type: 'image', attrs: { src: 'http://example.com/x.png' } },
          { type: 'image', attrs: { src: 'data:image/png;base64,AAAA' } }, { type: 'text', text: 'pics' }] },
      ],
    };
    localStorage.setItem(CARDS_KEY, JSON.stringify([bad]));
    dispatchEvent(new StorageEvent('storage', { key: CARDS_KEY }));
    const [c] = loadCards();
    const f = cardContent(c)!;
    expect(f.child(0).attrs).toEqual({ style: 'normal', indent: 0 });
    expect(f.child(1).firstChild!.firstChild!.attrs.colspan).toBe(1);
    const srcs: string[] = [];
    f.child(2).forEach((n) => { if (n.type.name === 'image') srcs.push(n.attrs.src); });
    expect(srcs).toEqual(['data:image/png;base64,AAAA']);
    expect(() => DOMSerializer.fromSchema(schema).serializeFragment(f)).not.toThrow();
    expect(cardContent(c)).toBe(f); // parsed once per card
  });
});

describe('import', () => {
  const file = readFileSync('tests/fixtures/cardmirror-quick-cards.json', 'utf8');
  const docOf = (c: QuickCard) => markMap(schema.node('doc', null, (c.content as object[]).map((j) => schema.nodeFromJSON(j))));
  it('reads CardMirror\'s export: styles, marks, containers opened up, unknown lines as normal text', () => {
    const r = readImport(file, [], '!');
    if (!r.ok) throw new Error(r.error);
    expect(r.from).toBe('CardMirror');
    expect(r.skipped).toBe(1); // the empty one
    expect(r.cards.map((c) => [c.name, c.key, c.source])).toEqual([
      ['XXX---AT: AFF', '!aff', 'Toolbox!.docx'],
      ['Nuclear war causes extinction', '!nuclear', 'Impact File.docx'],
      ['Condo bad', '!condo', ''],
    ]);
    expect(r.cards.every((c) => !c.id.startsWith('cm-'))).toBe(true);
    expect(docOf(r.cards[0])).toBe(['pocket: XXX---AT: AFF', 'hat: Topshelf', 'block: XXX---T/L---2NC'].join('\n'));
    expect((r.cards[0].content[2] as { attrs: { indent: number } }).attrs.indent).toBe(1);
    expect(docOf(r.cards[1])).toBe([
      'tag: Nuclear war causes extinction',
      'normal: [Reyes 24]{cite+size:13pt}, Professor',
      'normal: [lofts soot]{highlight:cyan+underline} and [worldwide]{emphasis}[ famine]{color+shading}',
      'undertag: read this last',
    ].join('\n'));
    expect(r.cards[1].tags).toEqual(['impact', 'neg']);
    expect(docOf(r.cards[2])).toBe(['analytic: Condo is a voting issue', 'normal: [It splits the 2AC.]{italic+unbold}', 'normal: Unknown kind of line', 'normal: cell text'].join('\n'));
  });
  it('keeps shortcuts unique against the cards already there', () => {
    const r = readImport(file, [qc('!aff', 'x', [para('normal', 'x')])], '!');
    expect(r.ok && r.cards[0].key).toBe('!aff2');
  });
  it('reads Falcon\'s own export back, keeping its shortcuts', () => {
    const r = readImport(JSON.stringify(exportFile([NUKE, PERM])), [], '!');
    expect(r.ok && r.cards.map((c) => [c.name, c.key, c.content])).toEqual([[NUKE.name, '!nuke', NUKE.content], [PERM.name, '!perm', PERM.content]]);
  });
  it('a malformed CardMirror card is left out, never thrown', () => {
    // 5000 levels deep, written as text: JSON.stringify of a nested object that deep overflows the smaller stack CI runs with
    const deep = '{"type":"card","content":['.repeat(5000) + '{"type":"text","text":"x"}' + ']}'.repeat(5000);
    const file = JSON.stringify({ version: 1, cards: [
      { name: 'a', contentJson: { content: [null] } },
      { name: 'b', contentJson: { content: 'x' } },
      { name: 'c', contentJson: { content: [{ type: 'card_body', content: [{ type: 'text', text: 'ok', marks: 'bad' }] }] } },
      { name: 'd', contentJson: { content: ['DEEP'] } },
      null,
      { name: 'e', contentJson: { content: [{ type: 'tag', attrs: null, content: [null, { type: 'text', text: 'T', marks: [null, { type: 'cite_mark' }] }] }] } },
    ] }).replace('"DEEP"', deep);
    const r = readImport(file, [], '!');
    if (!r.ok) throw new Error(r.error);
    expect(r.cards.map((c) => c.name)).toEqual(['c', 'e']);
    expect(r.skipped).toBe(4);
  });
  it('a Falcon export with an unknown style or node imports repaired, or is skipped', () => {
    const file = JSON.stringify({ app: 'Falcon', cards: [
      { name: 'x', key: '!x', content: [{ type: 'paragraph', attrs: { style: 'cite_line' }, content: [{ type: 'text', text: 'y' }] }] },
      { name: 'z', key: '!z', content: [{ type: 'mystery' }] },
    ] });
    const r = readImport(file, [], '!');
    expect(r.ok && r.cards.map((c) => (c.content[0] as { attrs: { style: string } }).attrs.style)).toEqual(['normal']);
    expect(r.ok && r.skipped).toBe(1);
  });
  it('refuses what is not a quick cards file', () => {
    expect(readImport('nope', [], '!')).toMatchObject({ ok: false });
    expect(readImport('{"settings":{}}', [], '!')).toMatchObject({ ok: false });
  });
});
