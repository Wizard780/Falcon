// Makes the PDF fixtures: a small debate file laid out the way Google Docs downloads one (Chromium's PDF engine is the
// one Google Docs uses). Run with `node tests/fixtures/pdf/make.mjs`; the PDFs are committed, so tests don't need a browser.
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const long = Array.from({ length: 34 }, (_, i) => `Sentence ${i + 1} of the long card goes on about data centers and the grid.`).join(' ');
const html = `<!doctype html><meta charset="utf-8"><style>
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11pt; margin: 0; }
  p, h2, h4 { margin: 0 0 6pt; }
  h2 { font-size: 22pt; } h4 { font-size: 13pt; }
  .s { font-size: 8pt; } .u { text-decoration: underline; } .hl { background: #00ffff; } .b { font-weight: bold; }
</style>
<h2>1AC---Grid</h2>
<h4>Data centers strain the grid now.</h4>
<p><span class="b" style="font-size:13pt">Smith 24</span> [John Smith, professor of energy, 2024, "Grid Stress," <a href="https://example.com/grid">https://example.com/grid</a>]</p>
<p><span class="s">Analysts said that </span><span class="u hl">data centers will double</span><span class="s"> their load while </span><span class="u">utilities lag</span><span class="s"> and </span><span class="u b">blackouts follow</span><span class="s">.</span></p>
<p class="b" style="font-size:13pt">Blackouts cause cascading failure.</p>
<p><span class="b" style="font-size:13pt">Jones 23</span> [Ann Jones, analyst, 2023]</p>
<p><span class="s">The report found </span><span class="b">cascades spread fast</span><span class="s"> across regions.</span></p>
<p class="s">${long}</p>
<p>Page two starts here with the last paragraph.</p>`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(html);
for (const tagged of [true, false]) {
  await page.pdf({ path: path.join(dir, tagged ? 'card-tagged.pdf' : 'card-untagged.pdf'), tagged, printBackground: true, format: 'Letter', margin: { top: '1in', bottom: '7.4in', left: '1in', right: '1in' } });
}
// a page with no text layer, like a scan
await page.setContent('<div style="width:300px;height:200px;background:#888"></div>');
await page.pdf({ path: path.join(dir, 'no-text.pdf'), format: 'Letter' });
await browser.close();
