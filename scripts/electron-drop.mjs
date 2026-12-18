// Dragging a .docx from Finder or Explorer onto the window opens it by its path, so Save writes back to it.
// Launches the real app hidden; a file input hands the page a File backed by a real path (as a drag does), and
// a drop event carries it. A File the page makes up has no path, so the main process is never asked about it.
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
env.FALCON_USER_DATA = fs.mkdtempSync(`${os.tmpdir()}/falcon-drop-`);
const dir = fs.mkdtempSync(`${os.tmpdir()}/falcon-drop-docs-`);
const file = path.join(dir, 'Dragged In.docx');
fs.copyFileSync('.claude/skills/verify-falcon/fixtures/seed.docx', file);
const exe = process.env.FALCON_EXE;
const opts = { env: { ...env, FALCON_HEADLESS: '1' } };
const app = await electron.launch(exe ? { ...opts, executablePath: exe } : { ...opts, args: ['.'] });
const win = await app.firstWindow();
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
await win.waitForSelector('.ProseMirror', { state: 'attached' });
await win.keyboard.press('Escape');
await win.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = 'drop-src'; i.style.display = 'none'; document.body.append(i); });
await win.setInputFiles('#drop-src', file);
const taken = await win.evaluate(() => {
  const dt = new DataTransfer();
  dt.items.add(document.getElementById('drop-src').files[0]);
  const at = { clientX: innerWidth / 2, clientY: 400, bubbles: true, cancelable: true, dataTransfer: dt };
  const el = document.elementFromPoint(at.clientX, at.clientY);
  el.dispatchEvent(new DragEvent('dragover', at));
  return !el.dispatchEvent(new DragEvent('drop', at));
});
const opened = await win.waitForFunction(() => [...document.querySelectorAll('.doc-nm')].some((b) => b.getAttribute('aria-label') === 'Dragged In'), null, { timeout: 8000 }).then(() => true, () => false);
// Save goes back to the dropped file itself
const before = fs.statSync(file).mtimeMs;
await win.evaluate(() => { const v = window.__falconView; v.dispatch(v.state.tr.insertText('dropped ', 1)); });
await win.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
const saved = await (async () => { for (let i = 0; i < 40; i++) { if (fs.statSync(file).mtimeMs > before) return true; await win.waitForTimeout(100); } return false; })();
// a File the page builds itself has no path, so main allows nothing for it
const fake = await win.evaluate(() => window.falcon.openDropped([new File(['x'], '/etc/hosts.docx')]));
// a dropped .docx with no path on disk (some apps' attachments) still opens, from its bytes
const seedBytes = [...fs.readFileSync('.claude/skills/verify-falcon/fixtures/seed.docx')];
await win.evaluate((b) => {
  const dt = new DataTransfer();
  dt.items.add(new File([new Uint8Array(b)], 'No Path.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
  const at = { clientX: innerWidth / 2, clientY: 400, bubbles: true, cancelable: true, dataTransfer: dt };
  document.elementFromPoint(at.clientX, at.clientY).dispatchEvent(new DragEvent('drop', at));
}, seedBytes);
const pathless = await win.waitForFunction(() => [...document.querySelectorAll('.doc-nm')].some((b) => b.getAttribute('aria-label') === 'No Path'), null, { timeout: 8000 }).then(() => true, () => false);
await app.close();

const want = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exitCode = 1; } };
want(taken, 'the window takes a dropped .docx');
want(opened, 'the dropped file opens as a tab');
want(saved, 'Save writes back to the dropped file on disk');
want(JSON.stringify(fake) === '[null]', `a made-up File yields no path (${JSON.stringify(fake)})`);
want(pathless, 'a dropped .docx with no path on disk opens from its bytes');
want(!errors.length, `page errors: ${errors.join('; ')}`);
if (!process.exitCode) console.log('drop: all checks pass');
