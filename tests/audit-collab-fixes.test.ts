// Regression tests for the collaboration audit fixes: CR-1 (card arrival broadcast id), CR-2 (post-sleep wake lets go
// of the dead socket), CR-3 (a drop never counts unsent edits as the room's), CR-7 (remote carets go on a drop).
import 'fake-indexeddb/auto';
import { freshStorage, mountApp, tick, unmountAll } from './app-harness';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { RELAY, fakeRelay } from './collab-relay-fake';
import { fakeRooms, ROOMS } from './live-relay-fake';

const { encodeCode, inboxId, parseCode } = await import('../src/collab/code');
const { makeIdentity, seal } = await import('../src/collab/crypto');
const collab = await import('../src/collab/service');
const { createState, createView, markMap } = await import('../src/editor/editor');
const { schema } = await import('../src/editor/schema');
const { docOf, liveState } = await import('../src/collab/live-doc');
const { host, join } = await import('../src/collab/live');
type LiveSession = import('../src/collab/live').LiveSession;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 6000, what = 'condition') {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(20); }
}

describe('CR-1: a card arrival is told to the other windows by the id their cards carry', () => {
  afterEach(async () => { await unmountAll(); vi.unstubAllGlobals(); });

  it('the broadcast id finds the card in another window', async () => {
    const relay = fakeRelay();
    relay.install();
    await new Promise<void>((r, j) => { const q = indexedDB.deleteDatabase('falcon-collab'); q.onsuccess = () => r(); q.onerror = () => j(q.error); });
    await freshStorage({ 'falcon.relayUrl': RELAY });
    await mountApp();
    await until(() => collab.current().status === 'ready', 3000, 'card sharing to load');
    await until(() => relay.proven() === 1, 3000, 'connected');
    // a second window listening on the same channel
    const other = new BroadcastChannel('falcon-collab');
    const heard: { t: string; id?: string }[] = [];
    other.onmessage = (e: MessageEvent) => heard.push(e.data);
    try {
      const me = parseCode(collab.current().code) as { pub: Uint8Array };
      const sam = await makeIdentity();
      const content = [{ type: 'paragraph', content: [{ type: 'text', text: 'Arrives in both windows' }] }];
      await relay.post(await inboxId(me.pub), await seal(sam, me.pub, { name: 'Sam', at: Date.now(), content, mid: 'sam-1' }));
      await until(() => heard.some((m) => m.t === 'card'), 3000, 'the card broadcast');
      const card = collab.current().cards[0];
      expect(card.id).toBe(`${encodeCode(sam.pub)}:sam-1`);
      expect(heard.find((m) => m.t === 'card')?.id).toBe(card.id);
    } finally { other.close(); }
  });
});

describe('live sessions after a drop or a sleep', { timeout: 30_000 }, () => {
  beforeAll(() => {
    Object.assign(document, { elementFromPoint: () => null });
    const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => zero as DOMRect;
    Element.prototype.scrollIntoView = () => {};
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  });

  type Sock = { readyState: number; drop(): void; close(): void; say(m: unknown): void };
  let relay: ReturnType<typeof fakeRooms>;
  let socks: Sock[] = [];
  let dropAsks = false;
  const open: { s: LiveSession; view?: EditorView }[] = [];
  /** The fake relay, with each socket recorded (in the order made) and asks to anyone dropped while `dropAsks`. */
  function rooms() {
    relay = fakeRooms();
    socks = [];
    dropAsks = false;
    const Base = globalThis.WebSocket as unknown as new (u: string) => Sock;
    class Recorded extends Base {
      static OPEN = 1;
      constructor(u: string) {
        super(u);
        socks.push(this);
        const say = this.say.bind(this);
        this.say = (m: unknown) => { if (dropAsks && m instanceof ArrayBuffer && new Uint8Array(m)[0] === 2) return; say(m); };
      }
    }
    vi.stubGlobal('WebSocket', Recorded);
  }
  afterEach(() => { for (const o of open.splice(0)) { o.s.stop(); o.view?.destroy(); } relay?.restore(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

  const P = (style: string, text: string) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
  const seedDoc = () => schema.node('doc', null, [P('tag', 'Growth is slowing'), P('normal', 'Smith 24, Professor at MIT'), P('normal', 'The rapid expansion of AI has pushed utilities to their limits.')]);
  function mount(s: LiveSession, doc: PMNode) {
    const el = document.createElement('div');
    document.body.append(el);
    const view = createView(el, () => {}, liveState(createState(doc), s.binding, s.me));
    const o = open.find((x) => x.s === s);
    if (o) o.view = view;
    return view;
  }
  function start(name: string) {
    const doc = seedDoc();
    const s = host({ relay: ROOMS, doc: 'Econ DA', name, onChange: () => {}, askWait: 300 }, doc);
    open.push({ s });
    return { s, view: mount(s, doc) };
  }
  async function enter(name: string, from: LiveSession) {
    const s = join({ relay: ROOMS, name, onChange: () => {}, askWait: 300 }, from.invite());
    open.push({ s });
    await s.ready;
    const view = mount(s, docOf(s.binding)!);
    await sleep(0);
    return { s, view };
  }
  const pos = (v: EditorView, text: string) => { let p = -1; v.state.doc.descendants((n, at) => { if (p < 0 && n.isTextblock) { const i = n.textContent.indexOf(text); if (i >= 0) p = at + 1 + i; } return p < 0; }); if (p < 0) throw new Error(text); return p; };
  const caret = (v: EditorView, text: string) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos(v, text))));
  const type = (v: EditorView, t: string) => { for (const ch of t) v.dispatch(v.state.tr.insertText(ch)); };
  const remote = (s: LiveSession) => [...s.binding.presence.keys()].filter((k) => k !== s.binding.doc.peerIdStr);

  /** A and B live in one room, each seeing the other's caret. A's socket is socks[0]. */
  async function pair() {
    const A = start('Avery');
    await until(() => A.s.status.kind === 'live', 6000, 'host live');
    const aSock = socks[0];
    const B = await enter('Blake', A.s);
    await until(() => B.s.status.kind === 'live' && A.s.members.some((m) => m.name === 'Blake'), 6000, 'B live');
    B.view.hasFocus = () => true; // the cursor plugin shares a caret only from a focused editor
    caret(B.view, 'Smith');
    caret(A.view, 'Growth');
    await until(() => remote(A.s).includes(B.s.binding.doc.peerIdStr) && A.view.dom.querySelectorAll('.f-peer').length === 1, 6000, "B's caret at A");
    return { A, B, aSock };
  }

  it("CR-7: a dropped socket takes the others' carets with it (store and DOM), and the rejoin brings them back", async () => {
    rooms();
    const { A, B, aSock } = await pair();
    aSock.drop(); // only A's connection goes
    await until(() => A.s.status.kind === 'retry', 3000, 'A retrying');
    expect(A.s.members).toEqual([]);
    expect(remote(A.s)).toEqual([]);
    await until(() => A.view.dom.querySelectorAll('.f-peer').length === 0, 3000, 'phantom caret removed from DOM');
    await until(() => A.s.status.kind === 'live' && remote(A.s).includes(B.s.binding.doc.peerIdStr) && A.view.dom.querySelectorAll('.f-peer').length === 1, 8000, 'caret back after rejoin');
  });

  it('CR-2: after a sleep, the dead socket is let go at once (not left showing Live), and edits made then arrive', async () => {
    const ticks: (() => void)[] = [];
    const si = window.setInterval.bind(window);
    vi.spyOn(window, 'setInterval').mockImplementation(((f: () => void, ms?: number) => { if (ms === 30_000) ticks.push(f); return si(f, ms); }) as typeof window.setInterval);
    rooms();
    const { A, B, aSock } = await pair();
    // a socket that slept: closing takes its time (here 2 s) to say so, and sends nothing meanwhile
    aSock.close = () => { aSock.readyState = 2; setTimeout(() => aSock.drop(), 2000); };
    const wake = ticks[0];
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + 200_000);
    wake();
    clock.mockRestore();
    expect(A.s.status.kind).not.toBe('live');
    expect(A.s.members).toEqual([]);
    expect(remote(A.s)).toEqual([]);
    await until(() => A.view.dom.querySelectorAll('.f-peer').length === 0, 3000, 'caret cleared on wake');
    type(A.view, 'Woke ');
    await until(() => A.s.status.kind === 'live' && markMap(B.view.state.doc).includes('Woke Growth'), 8000, 'edit after wake reaches B');
  });

  it("CR-3: an edit still queued when the socket drops reaches the room even when nobody answers the rejoin's ask", async () => {
    rooms();
    const { A, B, aSock } = await pair();
    await sleep(500); // A's last frame is well past, so its next edit goes out on the next turn
    dropAsks = true; // B is there but never answers: the rejoin falls back to sending what the room may lack
    type(A.view, 'Queued ');
    aSock.drop(); // before the frame with that edit could go
    await until(() => A.s.status.kind === 'live' && markMap(B.view.state.doc).includes('Queued Growth'), 8000, 'queued edit reaches B');
  });

  it("CR-3: an edit dropped mid-sealFrame reaches the room on rejoin even when nobody answers the ask", async () => {
    rooms();
    const { A, B, aSock } = await pair();
    await sleep(500);
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let holdSeal = true;
    let releaseSeal!: () => void;
    const sealEntered = new Promise<void>((r) => {
      vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
        if (holdSeal) {
          holdSeal = false;
          r();
          await new Promise<void>((res) => { releaseSeal = res; });
        }
        return realEncrypt(...args);
      });
    });
    dropAsks = true;
    type(A.view, 'Inflight ');
    await sealEntered; // flush() has already emptied pending and entered sealFrame()
    aSock.drop(); // socket drops before ws.send() can run
    releaseSeal();
    await until(() => A.s.status.kind === 'live' && markMap(B.view.state.doc).includes('Inflight Growth'), 8000, 'in-flight edit reaches B');
  });
});
