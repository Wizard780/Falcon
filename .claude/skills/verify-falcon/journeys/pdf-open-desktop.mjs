// The desktop app opens a PDF the OS hands it (double-click, Open With: the path on the command line), with pdf.js
// running in its worker, in Verbatim styles; the PDF doesn't become a recent, and Save asks for a .docx.
// Needs a current dist/ (npm run build). No window is shown.
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const out = path.join(process.env.FALCON_EVIDENCE ?? fs.mkdtempSync(`${os.tmpdir()}/falcon-pdf-`), 'pdf-open-desktop');
fs.mkdirSync(out, { recursive: true });
const results = [];
const want = (ok, msg) => { results.push(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); console.log(results[results.length - 1]); };

const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
env.FALCON_USER_DATA = fs.mkdtempSync(`${os.tmpdir()}/falcon-pdf-profile-`);
// a copy somewhere else, so nothing depends on the repo path
const pdf = path.join(fs.mkdtempSync(`${os.tmpdir()}/falcon-pdf-file-`), 'Grid card.pdf');
fs.copyFileSync(path.join(repo, 'tests/fixtures/pdf/card-tagged.pdf'), pdf);

const app = await electron.launch({ args: ['.', pdf], cwd: repo, env: { ...env, FALCON_HEADLESS: '1' } });
const win = await app.firstWindow();
const errors = [], workers = [];
win.on('pageerror', (e) => errors.push(e.message));
win.on('worker', (w) => workers.push(w.url()));
await win.waitForSelector('.ProseMirror', { state: 'attached' });
await win.waitForSelector('.doc-row .doc-nm[aria-label="Grid card"]', { state: 'attached', timeout: 30000 }).then(() => want(true, 'the PDF opened as a tab named "Grid card"'), () => want(false, 'the PDF opened as a tab'));
const map = await win.evaluate(() => window.__falconMarkMap());
fs.writeFileSync(path.join(out, 'desktop.markmap.txt'), map + '\n');
const lines = map.split('\n');
want(/^hat: .*1AC---Grid/.test(lines[0]) && /^tag: /.test(lines[1]), `hat and tag (${lines[0]} / ${lines[1]})`);
want(/highlight:cyan/.test(lines[3]) && /emphasis/.test(lines[3]), 'highlight and emphasis on the card text');
want(workers.some((u) => /pdf\.worker/.test(u)), `pdf.js ran in its worker (${workers.join(', ') || 'none'})`);
const recent = fs.existsSync(path.join(env.FALCON_USER_DATA, 'recent-paths.json')) ? fs.readFileSync(path.join(env.FALCON_USER_DATA, 'recent-paths.json'), 'utf8') : '[]';
want(!recent.includes('.pdf'), `the PDF is not a recent (${recent})`);
// a stray reopen of the same PDF by path is refused once it has been read
const again = await win.evaluate((p) => window.falcon.openPath(p).then(() => 'opened', (e) => 'refused'), pdf);
want(again === 'refused', `reading the PDF by path again is refused (${again})`);
await win.screenshot({ path: path.join(out, 'desktop-pdf.png') });
want(errors.length === 0, `no page errors (${errors.join(' | ')})`);
await app.close();
fs.writeFileSync(path.join(out, 'results.txt'), results.join('\n') + '\n');
console.log(`evidence: ${out}`);
process.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0);
