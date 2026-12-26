/**
 * A joiner's preview in the whole App: it only ever shows the session's doc (never another file that took a tab's place),
 * and while it shows, nothing reaches the doc hidden under it: keys, clicks, clipboard, drops, menu commands, linked apps.
 * The first of them only takes the preview away, and the page as it was comes back.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import { freshStorage, mountApp, docxBytes, unmountAll, tick } from './app-harness';
import { fakeRooms, ROOMS } from './live-relay-fake';
import { schema } from '../src/editor/schema';

let relay: ReturnType<typeof fakeRooms> | null = null;
const stops: (() => void)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) s(); await unmountAll(); relay?.restore(); relay = null; vi.restoreAllMocks(); });

async function closePanel(app: Awaited<ReturnType<typeof mountApp>>) {
  const close = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === 'Close' && x.closest('.cf-back'));
  if (close) await app.click(close);
}
/** Shares the open doc from the App (A), invites, and joins from outside as B, collecting B's previews (each one's text) */
async function shareThenJoin(app: Awaited<ReturnType<typeof mountApp>>, before?: () => Promise<void>) {
  const collab = await import('../src/collab/service');
  const { liveActions } = await import('../src/collab/live-store');
  const { join } = await import('../src/collab/live');
  const capture = vi.spyOn(collab, 'sendInvite').mockResolvedValue({ message: 'ok' } as never);
  await app.act(() => liveActions.start!(), 250);
  await app.act(() => liveActions.invite!({ name: 'Other' } as never));
  const invite = capture.mock.calls[0][1];
  await closePanel(app);
  await before?.();
  // the host's frames to one peer after the first (its preview) go out a moment later, as over a real link (Astra's way)
  const send = WebSocket.prototype.send;
  let n = 0;
  WebSocket.prototype.send = function (this: WebSocket, data: never) { if ((data as Uint8Array)[0] === 3 && ++n >= 2) setTimeout(() => send.call(this, data), 300); else send.call(this, data); };
  stops.push(() => { WebSocket.prototype.send = send; });
  const previews: string[] = [];
  const peer = join({ relay: ROOMS, name: 'Other', onChange: () => {}, onPreview: (d) => previews.push(d.textContent) }, invite);
  stops.push(() => peer.stop());
  const real = await peer.ready;
  await tick(100);
  expect(previews.length).toBeGreaterThan(0); // a preview came, so what it showed is checked
  return { previews, real: real.textContent };
}

describe('a preview shows only the session’s doc', { timeout: 20_000 }, () => {
  it('a shared blank Untitled whose tab a private file then takes: the joiner never sees that file', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const bytes = await docxBytes('PRIVATE FILE 12345');
    const app = await mountApp({ openFile: async () => ({ name: 'Private.docx', path: '/Private.docx', data: bytes }) } as never);
    const { previews, real } = await shareThenJoin(app, () => app.menu('open', 300));
    expect(app.text()).toBe('PRIVATE FILE 12345');
    expect(real).toBe('');
    expect(previews.join(' ')).not.toContain('PRIVATE');
  });

  it('the shared tab put away behind a private one: the preview is the shared doc', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const app = await mountApp();
    await app.type('SHARED TEXT', 300);
    const { previews, real } = await shareThenJoin(app, async () => { await app.menu('new', 300); await app.type('PRIVATE NEW', 300); });
    expect(real).toBe('SHARED TEXT');
    expect(previews.join(' ')).not.toContain('PRIVATE');
    expect(previews.every((p) => p === 'SHARED TEXT')).toBe(true);
  });

  it('the shared tab’s doc replaced in place (as a restored version or another file does): the preview is still the session’s doc', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const app = await mountApp();
    await app.type('SHARED TEXT', 300);
    const { createState } = await import('../src/editor/editor');
    const priv = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('PRIVATE RESTORED')])]);
    const { previews } = await shareThenJoin(app, async () => { await app.act(() => app.view().updateState(createState(priv)), 200); });
    expect(previews.join(' ')).not.toContain('PRIVATE');
  });

  it('a doc whose tab was reused twice (a private file opened into it, then another doc put in its place): neither shows', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const bytes = await docxBytes('PRIVATE FILE A');
    const app = await mountApp({ openFile: async () => ({ name: 'A.docx', path: '/A.docx', data: bytes }) } as never);
    const { createState } = await import('../src/editor/editor');
    const b = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('PRIVATE DOC B')])]);
    const { previews, real } = await shareThenJoin(app, async () => {
      await app.menu('open', 300);
      expect(app.text()).toBe('PRIVATE FILE A');
      await app.act(() => app.view().updateState(createState(b)), 200);
    });
    expect(real).toBe('');
    expect(previews.join(' ')).not.toContain('PRIVATE');
  });

  it('the shared tab closed, and a private file opened in the blank one that takes its place: the session is over, nothing goes out', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const bytes = await docxBytes('PRIVATE FILE 12345');
    const app = await mountApp({ openFile: async () => ({ name: 'Private.docx', path: '/Private.docx', data: bytes }) } as never);
    const collab = await import('../src/collab/service');
    const { liveActions } = await import('../src/collab/live-store');
    const { join } = await import('../src/collab/live');
    const capture = vi.spyOn(collab, 'sendInvite').mockResolvedValue({ message: 'ok' } as never);
    await app.act(() => liveActions.start!(), 250);
    await app.act(() => liveActions.invite!({ name: 'Other' } as never));
    const invite = capture.mock.calls[0][1];
    await closePanel(app);
    await app.menu('close', 300);
    await app.menu('open', 300);
    expect(app.text()).toBe('PRIVATE FILE 12345');
    const seen: string[] = [];
    const peer = join({ relay: ROOMS, name: 'Other', onChange: () => {}, onPreview: (d) => seen.push(d.textContent) }, invite);
    stops.push(() => peer.stop());
    void peer.ready.then((d) => seen.push(d.textContent), () => {});
    await tick(1500);
    expect(seen.join(' ')).not.toContain('PRIVATE');
    expect(relay.frames.filter((f) => f.kind === 3)).toEqual([]); // nothing at all went to the joiner
  });

  it('a version restored in the shared tab (an edit to the shared doc, sent on main too): the preview is what the live doc is', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const app = await mountApp();
    await app.type('SHARED TEXT', 300);
    const restored = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('RESTORED VERSION')])]);
    const { previews, real } = await shareThenJoin(app, async () => {
      // what Version history's Restore does (handleRestoreVersion): one transaction replacing the doc
      await app.act(() => { const v = app.view(); v.dispatch(v.state.tr.replaceWith(0, v.state.doc.content.size, restored.content)); }, 200);
    });
    expect(real).toBe('RESTORED VERSION');
    expect(previews.every((p) => p === real)).toBe(true);
  });

  it('a session ended and another started on another doc: the preview is the new session’s doc only', async () => {
    relay = fakeRooms();
    await freshStorage({ 'falcon.relayUrl': ROOMS });
    const app = await mountApp();
    const { liveActions } = await import('../src/collab/live-store');
    await app.type('FIRST DOC', 300);
    await app.act(() => liveActions.start!(), 250);
    await closePanel(app); // the share panel open holds the File menu
    await app.act(() => liveActions.stop!(), 250);
    await app.menu('new', 300);
    await app.type('SECOND DOC', 300);
    const { previews, real } = await shareThenJoin(app);
    expect(real).toBe('SECOND DOC');
    expect(previews.every((p) => p === 'SECOND DOC')).toBe(true);
  });
});

/** A: own doc with PRIVATE TEXT selected; a session hosted outside the App with a PUBLIC CARD; the App joins it and shows the preview */
async function previewShowing(bridge: Record<string, unknown> = {}, before?: (app: Awaited<ReturnType<typeof mountApp>>) => Promise<void>) {
  relay = fakeRooms();
  const collab = await import('../src/collab/service');
  const { liveActions } = await import('../src/collab/live-store');
  const { host } = await import('../src/collab/live');
  await freshStorage({ 'falcon.relayUrl': ROOMS, 'falcon.key.sendStarred': 'Mod-Shift-F2' });
  const sent = vi.spyOn(collab, 'send').mockResolvedValue({ message: 'mock' } as never);
  const app = await mountApp(bridge as never);
  const doc = schema.node('doc', null, [schema.node('paragraph', { style: 'tag' }, [schema.text('PUBLIC CARD')])]);
  const s = host({ relay: ROOMS, doc: 'Public', name: 'Peer', onChange: () => {}, preview: () => doc } as never, doc); // a function: the released API took one, and any truthy value turns it on now
  stops.push(() => s.stop());
  await app.type('PRIVATE TEXT', 350);
  const v = app.view();
  await app.act(() => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 1, v.state.doc.content.size - 1))), 200);
  const sc = v.dom.closest('.f-scroll') as HTMLElement;
  sc.getBoundingClientRect = () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 }) as DOMRect;
  const o = s as unknown as { answerNow: (...a: unknown[]) => void }, now = o.answerNow.bind(s);
  let lost = false; // answers due now are lost with the connection (a dropped link)
  o.answerNow = (...a) => { setTimeout(() => { if (!lost) now(...a); }, 1500); }; // the live doc comes a moment after the preview
  vi.spyOn(collab, 'starred').mockReturnValue({ name: 'Mock recipient', code: 'mock', starred: true } as never);
  vi.spyOn(collab, 'current').mockReturnValue({ ...collab.current(), status: 'ready' });
  await before?.(app);
  await app.act(() => liveActions.join!({ invite: s.invite(), id: 'x' } as never), 300);
  const preview = () => document.querySelector('.f-live-preview');
  // the preview, however slow a busy machine is to bring it (the live doc waits 1.5 s behind it)
  for (let i = 0; i < 12 && !before && !preview(); i++) await app.act(() => {}, 100);
  if (!before) expect(preview()?.textContent).toContain('PUBLIC CARD');
  const hidden = v.state.doc;
  const sentText = () => sent.mock.calls.map((c) => { const f = c[1] as unknown as { size: number; textBetween: (a: number, b: number) => string }; return f.textBetween(0, f.size); });
  return { app, v, hidden, preview, sentText, sc, loseAnswers: () => { lost = true; } };
}

describe('a dropped connection while the preview shows', { timeout: 20_000 }, () => {
  it('the preview goes while the link is down, and shows again once it is back (they had not taken it away)', async () => {
    let mine: { drop: () => void } | undefined;
    const { app, preview, loseAnswers } = await previewShowing({}, async () => {
      // the joiner's socket: the one that asks (the host outside the App never does); the relay's own WebSocket by now
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (this: WebSocket, data: never) { if (typeof data !== 'string' && (data as Uint8Array)[0] === 2) mine = this as never; send.call(this, data); };
      stops.push(() => { WebSocket.prototype.send = send; });
    });
    expect(preview()?.textContent).toContain('PUBLIC CARD');
    expect(mine).toBeTruthy();
    // the host's answer to the first ask goes with the link (the relay may give the joiner its old slot back, and an answer
    // landing after that would open the live doc first, which is fine but not what this checks); the new ask's previews
    // come in before the live doc, as they always do
    loseAnswers();
    await app.act(() => mine!.drop(), 300);
    expect(preview()).toBeNull();
    const end = Date.now() + 5000;
    while (!preview() && Date.now() < end) await app.act(() => {}, 100);
    expect(preview()?.textContent).toContain('PUBLIC CARD');
  });
});

describe('no preview goes up over something that has their keys and clicks', { timeout: 20_000 }, () => {
  it('joined from the Sharing dialog, which stays open: no preview, and its Close works on the first click', async () => {
    const { app, preview } = await previewShowing({}, async (a) => { await a.click(document.querySelector('.share-b') as HTMLElement); });
    const close = () => [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === 'Close' && x.closest('.cf-back'));
    expect(close()).toBeTruthy();
    await tick(400);
    expect(preview()).toBeNull();
    await app.click(close()!);
    expect(close()).toBeUndefined();
  });

  it('a field outside the editor has the keys (a search box): no preview, so nothing typed there is held', async () => {
    let field: HTMLInputElement | undefined;
    const { preview } = await previewShowing({}, async () => { field = document.createElement('input'); document.body.append(field); field.focus(); });
    await tick(400);
    expect(preview()).toBeNull();
    field!.remove();
  });
});

describe('while a preview shows, nothing reaches the doc hidden under it', { timeout: 20_000 }, () => {
  it('the starred-recipient shortcut sends nothing, and only takes the preview away', async () => {
    const { app, v, hidden, preview, sentText } = await previewShowing();
    await app.act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'F2', ctrlKey: true, shiftKey: true })); }, 300);
    expect(sentText()).toEqual([]);
    expect(preview()).toBeNull();
    expect(v.state.doc.eq(hidden)).toBe(true);
  });

  it('a key takes the preview away and gives the keys back to the editor that had them, as on main', async () => {
    const { app, v, preview } = await previewShowing();
    expect(v.dom.contains(document.activeElement)).toBe(false); // nothing hidden has the keys meanwhile
    await app.act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' })); }, 300);
    expect(preview()).toBeNull();
    expect(v.dom.contains(document.activeElement)).toBe(true);
  });

  // each with a preview of its own: the first key or clipboard event takes the preview away, and the next reach the page shown again
  for (const [what, key, init] of [['a typed letter', 'x', {}], ['Enter', 'Enter', {}], ['Backspace', 'Backspace', {}], ['Tab', 'Tab', {}],
    ['the command-center key', ' ', { ctrlKey: true, shiftKey: true }], ['Bold', 'b', { ctrlKey: true }], ['Escape', 'Escape', {}]] as const) {
    it(`${what} changes nothing and opens nothing, and only takes the preview away`, async () => {
      const { app, v, hidden, preview } = await previewShowing();
      await app.press(key, init, 100);
      expect(v.state.doc.eq(hidden)).toBe(true);
      expect(document.querySelector('.cc input')).toBeNull();
      expect(preview()).toBeNull();
    });
  }

  for (const t of ['paste', 'cut', 'copy']) {
    it(`a ${t} reaches nothing, and only takes the preview away`, async () => {
      const { app, v, hidden, preview } = await previewShowing();
      const seen: string[] = [];
      const note = () => seen.push(t);
      document.addEventListener(t, note);
      try { await app.act(() => { (document.activeElement ?? document.body).dispatchEvent(new Event(t, { bubbles: true, cancelable: true })); }, 50); } finally { document.removeEventListener(t, note); }
      expect(seen).toEqual([]);
      expect(preview()).toBeNull();
      expect(v.state.doc.eq(hidden)).toBe(true);
    });
  }

  it('a toolbar button pressed changes nothing (its click only takes the preview away)', async () => {
    const { app, v, hidden, preview } = await previewShowing();
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Hat') as HTMLElement;
    expect(btn).toBeTruthy();
    await app.act(() => { for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) btn.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true })); btn.click(); }, 200);
    expect(preview()).toBeNull();
    expect(v.state.doc.eq(hidden)).toBe(true);
  });

  it('a right-click takes the preview away; a button then worked from the keyboard acts (nothing of that press is left to eat it)', async () => {
    const { app, v, hidden, preview } = await previewShowing();
    const gear = document.querySelector('.fstrip [aria-label="Settings"]') as HTMLElement;
    expect(gear).toBeTruthy();
    // a right-click on it: no click follows, only contextmenu and auxclick
    await app.act(() => { for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'contextmenu', 'auxclick']) gear.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 2 })); }, 200);
    expect(preview()).toBeNull();
    expect(v.state.doc.eq(hidden)).toBe(true);
    expect(document.querySelector('[aria-label="Search settings"]')).toBeNull();
    await app.act(() => gear.click(), 300); // Space or Enter on the focused button: a click with no press before it
    expect(document.querySelector('[aria-label="Search settings"]')).not.toBeNull();
  });

  it('a file menu command (Save, Close) does nothing but take the preview away', async () => {
    const saveFile = vi.fn(async () => ({ ok: true }));
    const { app, v, hidden, preview } = await previewShowing({ saveFile, saveFileAs: saveFile });
    await app.menu('save', 200);
    expect(saveFile).not.toHaveBeenCalled();
    expect(preview()).toBeNull();
    await app.menu('close', 200);
    expect(app.tabs().length).toBe(1);
    expect(v.state.doc.eq(hidden)).toBe(true);
  });

  it('a linked app inserting a card: the preview goes first, so it lands in a doc they can see', async () => {
    let ask: ((kind: string, p: Record<string, unknown>) => Promise<unknown>) | undefined;
    const { app, v, preview } = await previewShowing({ onBridge: (f: typeof ask) => { ask = f; return () => {}; } });
    // whether the preview was still up at the moment the card went into the doc
    const upWhenChanged: boolean[] = [], dispatch = v.dispatch.bind(v);
    v.dispatch = (tr) => { if (tr.docChanged) upWhenChanged.push(!!preview()); dispatch(tr); };
    await app.act(async () => { await ask!('insert', { text: 'LINKED CARD', name: 'plugin' }); }, 200);
    expect(upWhenChanged).toEqual([false]);
    expect(preview()).toBeNull();
    expect(app.text()).toContain('LINKED CARD');
  });

  it('a linked app asking to send cards: the preview goes first, so the question is seen', async () => {
    let ask: ((kind: string, p: Record<string, unknown>) => Promise<unknown>) | undefined;
    const { app, preview } = await previewShowing({ onBridge: (f: typeof ask) => { ask = f; return () => {}; } });
    void ask!('consent', { name: 'plugin' });
    await app.act(() => {}, 200);
    expect(document.body.textContent).toContain('Let Plugin send cards to Falcon?');
    expect(preview()).toBeNull();
  });

  it('a linked app showing a card in the doc open here: the preview goes first', async () => {
    let ask: ((kind: string, p: Record<string, unknown>) => Promise<unknown>) | undefined;
    const { app, preview } = await previewShowing({ onBridge: (f: typeof ask) => { ask = f; return () => {}; } });
    await app.act(async () => { await ask!('shown', { path: '/nowhere.docx', card: { tag: 'PRIVATE TEXT', ordinal: 0, file: 'Untitled' } }); }, 200);
    expect(preview()).toBeNull();
  });

  it('closing the window asks first: the preview goes, so the question gets the first click', async () => {
    let close: ((quit: boolean) => void) | undefined;
    const { app, preview } = await previewShowing({ onConfirmClose: (f: typeof close) => { close = f; return () => {}; }, forceClose: () => {} });
    await app.act(() => close!(false), 200);
    expect(document.body.textContent).toContain('Close Falcon without saving?');
    expect(preview()).toBeNull();
  });

  it('a file dropped on the window: the preview goes before it lands', async () => {
    const { app, preview } = await previewShowing();
    await app.act(() => { window.dispatchEvent(new Event('dragenter', { bubbles: true })); }, 50);
    expect(preview()).toBeNull();
  });

  it('a file opened from Finder while the preview shows opens at its own place, with the editor focused', async () => {
    let open: ((paths: string[]) => void) | undefined;
    const bytes = await docxBytes('FROM FINDER');
    const { app, sc, preview } = await previewShowing({ onOpenPaths: (f: typeof open) => { open = f; return () => {}; }, openPath: async () => ({ name: 'Finder.docx', path: '/Finder.docx', data: bytes }) });
    sc.scrollTop = 0;
    // where the page under the preview was scrolled to, kept to put back if the preview is just dismissed
    (document.querySelector('.f-live-preview') as HTMLElement | null);
    await app.act(() => open!(['/Finder.docx']), 400);
    expect(preview()).toBeNull();
    expect(app.text()).toBe('FROM FINDER');
    expect(app.view().dom.contains(document.activeElement)).toBe(true);
  });
});
