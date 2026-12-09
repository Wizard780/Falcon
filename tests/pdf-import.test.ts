// @vitest-environment node
// pdf.js runs here without a worker; in the app it runs in one
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import type { Node as PMNode } from 'prosemirror-model';
import { isPdf, pdfToDoc } from '../src/pdf/import';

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
