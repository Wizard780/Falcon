// @vitest-environment node
// pdf.js runs here without a worker; in the app it runs in one
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import type { Node as PMNode } from 'prosemirror-model';
import { buildParagraphs, glyphs, isPdf, paragraphOwners, pdfToDoc, type Item, type PageData, type StructNode } from '../src/pdf/import';

// CI's Node 22 lacks Promise.try and friends, which Electron's Chromium has; pdf.js's legacy build polyfills them for Node
vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

const fixture = (name: string) => new Uint8Array(fs.readFileSync(new URL(`./fixtures/pdf/${name}`, import.meta.url)));
const styles = (d: PMNode) => { const out: string[] = []; d.forEach((n) => out.push(n.attrs.style)); return out; };
const runs = (n: PMNode) => n.content.content.map((t) => `${t.text}|${t.marks.map((m) => m.type.name + (m.attrs.pt ?? '') + (m.attrs.color ?? '') + (m.attrs.href ? `>${m.attrs.href}` : '')).join(',')}`);

// tests/fixtures/pdf/make.mjs makes these: one small debate file, printed by Chrome the way Google Docs downloads one
describe.each(['card-tagged.pdf', 'card-untagged.pdf'])('opening %s', (name) => {
  it('gives the paragraphs Verbatim styles', async () => {
    const d = await pdfToDoc(fixture(name));
    expect(styles(d)).toEqual(['hat', 'tag', 'normal', 'normal', 'tag', 'normal', 'normal', 'normal', 'normal']);
    expect(d.child(0).textContent).toBe('1AC---Grid');
    expect(d.child(1).textContent).toBe('Data centers strain the grid now.');
  });

  it('keeps cites, links, underlines, highlights, emphasis and shrunk text, on the right words', async () => {
    const d = await pdfToDoc(fixture(name));
    expect(runs(d.child(2))).toEqual(['Smith 24 |cite', '[John Smith, professor of energy, 2024, "Grid Stress," |', 'https://example.com/grid|link>https://example.com/grid', ']|']);
    expect(runs(d.child(3))).toEqual([
      'Analysts said that |size8', 'data centers will double|underline,highlightcyan', ' |', 'their load while |size8',
      'utilities lag|underline', ' |', 'and |size8', 'blackouts follow|emphasis', '.|size8',
    ]);
    // read text marked only in bold becomes underlining
    expect(d.child(6).textContent).toBe('The report found cascades spread fast across regions.');
    expect(runs(d.child(6))[1]).toMatch(/^cascades spread fast ?\|underline$/);
  });

  it('keeps a paragraph that runs onto the next page whole', async () => {
    const d = await pdfToDoc(fixture(name));
    const long = d.child(7).textContent;
    expect(long.startsWith('Sentence 1 of')).toBe(true);
    expect(long.endsWith('Sentence 34 of the long card goes on about data centers and the grid.')).toBe(true);
    expect(long).not.toMatch(/ {2}|grid\.Sentence/); // one space where the lines and pages break
    expect(d.child(8).textContent).toBe('Page two starts here with the last paragraph.');
  });
});

describe('PDF import', () => {
  it('says so when a PDF has no text (a scan)', async () => {
    await expect(pdfToDoc(fixture('no-text.pdf'))).rejects.toThrow(/no text/);
  });

  it('says so when the file is not a PDF', async () => {
    await expect(pdfToDoc(new TextEncoder().encode('%PDF-1.7 not really'))).rejects.toThrow();
  });

  it('knows a PDF by its bytes', () => {
    expect(isPdf(fixture('card-tagged.pdf'))).toBe(true);
    expect(isPdf(new Uint8Array([0x50, 0x4b, 3, 4]))).toBe(false); // a .docx is a zip
  });
});

// Word's Save as PDF (and print-to-PDF from Word) lays a debate file out differently from Google Docs: these are its
// lines, as pdf.js reads them, in page points with y going up
describe('paragraphs from a Word PDF', () => {
  const R = 'Calibri', B = 'Calibri-Bold', RIGHT = 540;
  /** A line of pieces [text, size, font], one after another from the left margin, each as wide as Arial sets it. */
  const line = (y: number, ...pieces: [string, number, string?][]): Item[] => {
    let x = 72;
    return pieces.map(([str, size, font]) => { const w = (glyphs(str) * size) / 1000; const it = { str, x, y, w, size, font: font ?? R, para: null, role: 'P' }; x += w; return it; });
  };
  /** Words that fill a line to the right margin after `used` points, and the space after them Word hangs past it. */
  const fill = (size: number, used = 0) => 'x'.repeat(Math.floor(((RIGHT - 72 - used) * 1000) / (500 * size))) + ' ';
  const page = (...lines: Item[][]): PageData => ({ items: lines.flat(), fills: [], lines: [], boxes: [], links: [] });
  const texts = (pages: PageData[]) => buildParagraphs(pages).map((p) => p.runs.map((r) => r.text).join('').trim());

  it('keeps a card whole when its lines change size (8 pt lines sit closer than 11 pt ones)', () => {
    // a card that mixes 8 pt text with 11 pt read text: each line is spaced by its own biggest letters
    const got = texts([page(
      line(700, [fill(11), 11]),
      line(687.5, [fill(8), 8]),
      line(673.4, ['xxxxxxxxxx ', 8], [fill(11, (glyphs('xxxxxxxxxx ') * 8) / 1000), 11]),
      line(658, [fill(11), 11]),
      line(645.5, [fill(8), 8]),
      line(634.3, ['end.', 8]),
    )]);
    expect(got).toHaveLength(1);
  });

  it("measures the next line's first word across pieces (Word draws ligatures like fi on their own)", () => {
    // the line above stopped 30 pt short: room for "fi", not for "finger-pointing"
    const got = texts([page(
      line(700, [fill(8), 8]),
      line(688.8, [fill(8, 30), 8]),
      line(677.6, ['fi', 8], ['nger-pointing with no resolution.', 8]),
    )]);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatch(/ finger-pointing with no resolution\.$/);
  });

  it('measures the margin without the spaces Word lets hang past it', () => {
    // one line's run of trailing spaces reaches far past the margin: the lines that do reach the margin still wrapped
    const got = texts([page(
      line(700, [fill(8) + '          ', 8]),
      line(688.8, [fill(8), 8]),
      line(677.6, [fill(8), 8]),
      line(666.4, ['last words.', 8]),
    )]);
    expect(got).toHaveLength(1);
  });

  it('splits a tag from a cite right under it, and the cite from its card, with no paragraph spacing', () => {
    // the tag runs most of the way across, so the cite's first word wouldn't have fit after it
    const tag = 'Real deterrence is conventional---faster, less costly, less infrastructure. ';
    const got = texts([page(
      line(700, [tag, 14, B]),
      line(681.3, ['Schendzielorz 26 ', 13, B], ['[“Why There Might Be No Nuclear Plenty,” 08/14/2026, ', 11]),
      line(666.1, ['https://smallwarsjournal.com/2026/08/14/no-nuclear-plenty/ ]//ryna', 11]),
      line(651.6, [fill(8), 8]),
      line(641.1, ['the card goes on.', 8]),
    )]);
    expect(got).toEqual([
      tag.trim(),
      'Schendzielorz 26 [“Why There Might Be No Nuclear Plenty,” 08/14/2026, https://smallwarsjournal.com/2026/08/14/no-nuclear-plenty/ ]//ryna',
      expect.stringMatching(/^x+ the card goes on\.$/),
    ]);
  });

  it('splits a tag from a cite whose name is as big as the tag', () => {
    const got = texts([page(
      line(700, ['Russia’s top negotiator just vowed to reconquer every inch of Russian territory ', 14, B]),
      line(680, ['Zakharchenko 11/11 ', 14, B], ['--- [Kateryna Zakharchenko, 11-11-2026, "One Way or Another"', 11]),
    )]);
    expect(got).toHaveLength(2);
  });

  it('keeps a tag that wraps onto a second line whole', () => {
    const got = texts([page(
      line(700, ['Specifically, European nukes are escalating tensions with Russia. Removal ', 14, B]),
      line(677.9, ['creates stability.', 14, B]),
      line(636.5, ['Teslova 24 ', 13, B], ['[Elena Teslova, 05/19/24, Anadolu Agency] //ryna', 11]),
    )]);
    expect(got).toEqual(['Specifically, European nukes are escalating tensions with Russia. Removal creates stability.', 'Teslova 24 [Elena Teslova, 05/19/24, Anadolu Agency] //ryna']);
  });

  it('carries a cite that stops on a comma at the bottom of a page onto the next', () => {
    const got = texts([
      page(line(700, ['Cohen 22 ', 13, B], ['[Li Cohen, a senior social media producer at CBS News, ', 11])),
      page(line(700, ['CBS News, https://www.cbsnews.com/news/nuclear-war/]', 11])),
    ]);
    expect(got).toEqual(['Cohen 22 [Li Cohen, a senior social media producer at CBS News, CBS News, https://www.cbsnews.com/news/nuclear-war/]']);
  });

  it('keeps a card whole when a whole line of it is bold read text', () => {
    // a bold 11 pt line in the middle of a card, and a card that opens on one: no cite under them, so not tags
    expect(texts([page(
      line(700, [fill(8), 8]),
      line(685.9, [fill(11), 11, B]),
      line(673.4, [fill(8), 8]),
      line(662.2, ['end.', 8]),
    )])).toHaveLength(1);
    expect(texts([page(
      line(700, [fill(11), 11, B]),
      line(687.5, [fill(8), 8]),
      line(676.3, ['end.', 8]),
    )])).toHaveLength(1);
  });

  it('does not carry a tag back onto a card that stopped on a comma at the foot of the page', () => {
    const got = texts([
      page(line(700, [fill(8), 8]), line(688.8, ['the risk is high,', 8])),
      page(line(700, ['Deterrence fails now', 14, B]), line(683, ['Smith 24 ', 13, B], ['[Bob Smith, 2024]', 11])),
    ]);
    expect(got).toEqual([expect.stringMatching(/the risk is high,$/), 'Deterrence fails now', 'Smith 24 [Bob Smith, 2024]']);
  });

  it("ends the first word at a gap between pieces (some PDFs draw each word on its own, with no space)", () => {
    // the line above stopped 40 pt short: room for "Ne", and the next piece is another word
    const words = line(677.6, ['Ne', 8], ['wparagraphwordsgoingon', 8]);
    words[1].x += 1.5;
    const got = texts([page(line(700, [fill(8), 8]), line(688.8, [fill(8, 40), 8]), words)]);
    expect(got).toHaveLength(2);
  });
});

describe('PDF tags', () => {
  it('takes paragraphs from the tags, but not a group (Word wraps each page in one Figure)', () => {
    const tree: StructNode = { children: [
      { role: 'Figure', children: [{ type: 'content', id: 'a' }, { type: 'content', id: 'b' }] },
      { role: 'Sect', children: [{ role: 'P', children: [{ type: 'content', id: 'c' }, { role: 'Span', children: [{ type: 'content', id: 'd' }] }] }] },
    ] };
    const owners = paragraphOwners(tree);
    expect(owners.has('a')).toBe(false);
    expect(owners.has('b')).toBe(false);
    expect(owners.get('c')?.role).toBe('P');
    expect(owners.get('d')?.el).toBe(owners.get('c')?.el);
  });
});
