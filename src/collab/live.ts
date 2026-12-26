/**
 * Live co-editing, the network half: a session is one room on the relay (relay/src/index.ts, Room), one Loro doc
 * (live-doc.ts) and everyone's carets. Every frame is sealed with the room key (crypto.ts sealFrame), so the relay
 * passes along bytes it can't read and stores none of them.
 *
 * Built for the Workers free plan (scripts/live-free-tier.mjs), where each frame a client sends is 1/20 of a request:
 * - this peer's own edits go out at most once every EDIT_MS, all of them in one frame, with its caret; a caret that only
 *   moved waits for CARET_MS, so clicking around costs little and never holds up the next key. Nothing it
 *   only received is sent on (that would multiply frames by the number of people), and an idle peer sends nothing;
 * - nobody stores the doc but the people in the room. Joining (or coming back after a drop) asks one peer for what's
 *   missing by version vector, and sends back what that peer lacks;
 * - when the relay's day is spent, or anything else drops the socket, the doc stays editable here and catches up once
 *   the room is reachable again.
 *
 * Plaintext of a frame: [msg u32][piece u16][pieces u16][slice of the message]. A message is parts, [tag u8][len u32][bytes]
 * each, cut into pieces of at most PIECE bytes (a whole block file, when someone joins).
 */
import { VersionVector } from 'loro-crdt';
import { b64url, BadEnvelope, newRoom, openFrame, roomKey, sealFrame, unb64url, type Invite } from './crypto';
import { docOf, holdsDoc, newBinding, SCHEMA_ID, seed, type Binding, type Peer } from './live-doc';
import { checkRooms, nextUtcMidnight } from './relay';
import { TYPING_MS } from './live-store';
import { canPreview, decodePreview, encodePreview } from './live-preview';
import type { Node as PMNode } from 'prosemirror-model';

/**
 * One frame of this peer's edits per EDIT_MS at most, so a key shows on the others' screens within about that (plus the
 * trip through the relay). A frame with only a caret move in it waits CARET_MS. scripts/live-free-tier.mjs is worked out
 * at these.
 */
export const EDIT_MS = 100, CARET_MS = 400;
const PIECE = 256 * 1024;
/** Messages being put back together at once, and pieces in one (a whole doc is far less): past them, they're dropped. */
const MAX_OPEN = 16, MAX_PIECES = 256;
/** No answer to an ask in this long: ask the next peer. */
const ASK_WAIT = 10_000;
const FIRST_RETRY = 1_000, MAX_RETRY = 30_000, STABLE = 60_000;
const TICK = 30_000, SLEPT = 150_000;
const FRAME_UPDATE = 1, FRAME_ASK = 2, FRAME_TO = 3;
/** T_END: whoever sent it ended the session for everyone. T_REMOVE: the peer id it holds is to leave. A Falcon that
 * doesn't know a tag skips it, so SCHEMA_ID counts these in: a session only runs between Falcons that know them.
 * T_CATCHUP marks a frame of edits made while away, not typed now. */
const T_UPDATE = 1, T_PRESENCE = 2, T_VERSION = 3, T_ME = 4, T_END = 5, T_REMOVE = 6, T_CATCHUP = 7;
/** T_PREVIEW_OK, in an ask: a joiner with no doc yet that can show a preview (live-preview.ts). T_PREVIEW, in a message of
 * its own to that joiner alone: one, sent before the answer. Unlike the tags above, SCHEMA_ID leaves these out: a Falcon
 * from before them skips the first in an ask and so is never sent the second, and an older peer never asks for one. */
const T_PREVIEW_OK = 8, T_PREVIEW = 9;
/** Caret colors, one per peer (chosen from its Loro peer id, so it's the same on every screen). */
const COLORS = ['#2563eb', '#db2777', '#16a34a', '#d97706', '#7c3aed', '#0891b2'];

export type LiveStatus =
  | { kind: 'connecting' }
  /** in the room, getting the doc (or what came in while away) from someone */
  | { kind: 'syncing' }
  /** in the room with no doc yet, and nobody in it has one to give */
  | { kind: 'waiting' }
  | { kind: 'live' }
  | { kind: 'retry'; at: number }
  /** the relay's free plan is spent for the day: nothing is tried until it resets */
  | { kind: 'paused'; until: number }
  | { kind: 'full' }
  /** the relay is older than live editing: whoever set it up redeploys it */
  | { kind: 'no_rooms' }
  /** someone in the room runs a Falcon whose documents differ from this one's: the session ends */
  | { kind: 'mismatch'; name: string }
  /** someone in it ended the session for everyone, or took this peer out of it (each keeps their copy) */
  | { kind: 'closed'; by: string }
  | { kind: 'removed'; by: string }
  | { kind: 'ended' };
/** `host`: started the session. `at`: when an edit of theirs last came in. */
export type Member = { slot: number; name: string; color: string; peer?: string; host?: boolean; at?: number };

const te = new TextEncoder(), td = new TextDecoder();
function parts(list: [number, Uint8Array][]): Uint8Array {
  const out = new Uint8Array(list.reduce((n, [, b]) => n + 5 + b.length, 0));
  const dv = new DataView(out.buffer);
  let at = 0;
  for (const [tag, b] of list) { out[at] = tag; dv.setUint32(at + 1, b.length); out.set(b, at + 5); at += 5 + b.length; }
  return out;
}
function unparts(b: Uint8Array): [number, Uint8Array][] {
  const out: [number, Uint8Array][] = [], dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = 0; at + 5 <= b.length;) {
    const len = dv.getUint32(at + 1);
    if (at + 5 + len > b.length) break;
    out.push([b[at], b.subarray(at + 5, at + 5 + len)]);
    at += 5 + len;
  }
  return out;
}
const colorOf = (peer: string) => COLORS[Number(BigInt(peer) % BigInt(COLORS.length))];

export type SessionOpts = { relay: string; room: string; key: Uint8Array; doc: string; name: string; onChange: () => void;
  /** this peer started the session */
  host?: boolean;
  /** how long an ask waits for its answer before trying the next peer (tests shorten it) */
  askWait?: number;
  /** this peer gives a joiner with nothing yet a preview, made from the session's own Loro doc: what the snapshot after it
   *  holds, never a tab's doc (a tab can come to hold another file, private to this peer) */
  preview?: boolean;
  /** a joiner shows this until ready (the top of the doc, then all of it); never called once Loro holds a doc */
  onPreview?: (doc: PMNode) => void };

export class LiveSession {
  readonly binding: Binding;
  readonly me: Peer;
  status: LiveStatus = { kind: 'connecting' };
  /** the others in the room now, longest in first */
  members: Member[] = [];
  /** frames this peer has sent (for the free-plan check in the journey) */
  sent = 0;
  /** resolves once there is a doc to show: at once for the host, after the first sync for someone joining */
  readonly ready: Promise<PMNode>;

  private key: Promise<CryptoKey>;
  private ws: WebSocket | null = null;
  private joined = false;
  private slot = 0;
  private earlier = new Set<number>(); // slots in before me: the one in longest tidies remote changes (Binding.fixer)
  private names = new Map<number, Member>();
  private pending: Uint8Array[] = [];
  private meDirty = true;
  private caretDirty = false;
  private timer = 0;
  private due = 0;
  private lastSent = 0;
  private retry = 0;
  private delay = FIRST_RETRY;
  private liveAt = 0;
  private everWelcomed = false;
  private stopped = false;
  private ask = { attempt: 0, timer: 0, peers: 0, longer: 0 };
  /** Loro's version when the socket last dropped: what's newer here than that, the room may lack (edits made offline) */
  private droppedAt: VersionVector | null = null;
  /** Loro's version as of the last frame of this peer's edits that went out whole: edits still queued (`pending`),
   *  being sealed, or refused by a closing socket are past it, so a drop never counts them as the room's */
  private sentAt = new VersionVector(null);
  private inFlight: { ws: WebSocket; upTo: VersionVector; done: boolean }[] = [];
  private msg = 1;
  private pieces = new Map<string, { n: number; got: Uint8Array[]; count: number }>();
  private chain = Promise.resolve();
  private resolveReady!: (d: PMNode) => void;
  /** `ready` has resolved: the doc a sync builds before then is the one the joiner opens (docOf's keep) */
  private hasDoc = false;
  private offs: (() => void)[] = [];
  private previews = Promise.resolve(); // decoded one after another, so the whole one comes after the top
  private previewBlocks = 0; // the blocks of the preview shown: one with no more (another peer's top, after a re-ask) isn't

  /** `doc`: what the host just seeded Loro with, so ready doesn't build it again */
  constructor(private o: SessionOpts, binding: Binding, doc?: PMNode) {
    this.binding = binding;
    this.me = { name: o.name.trim() || 'Someone', color: colorOf(binding.doc.peerIdStr) };
    this.key = roomKey(o.key);
    this.ready = new Promise((r) => { this.resolveReady = r; });
    binding.fixer = () => !this.joined || this.earlier.size === 0;
    const now = doc ?? docOf(binding);
    if (now) { this.hasDoc = true; this.resolveReady(now); }
    this.offs.push(binding.doc.subscribeLocalUpdates((u) => { this.pending.push(u); this.kick(); }));
    this.offs.push(binding.presence.subscribe((e) => {
      const mine = binding.doc.peerIdStr;
      if (e.by === 'local' && (e.added.includes(mine) || e.updated.includes(mine) || e.removed.includes(mine))) { this.caretDirty = true; this.kick(); }
      if (e.by !== 'local') o.onChange();
    }));
    // after a sleep the socket can look open and be dead: a local clock check, which costs the relay nothing
    let ticked = Date.now();
    const wake = window.setInterval(() => {
      const now = Date.now(), slept = now - ticked > SLEPT;
      ticked = now;
      if (!slept || !this.ws || this.stopped) return;
      // let go of it now, as relay.ts does: a closing socket can take a minute to say so, sending nothing meanwhile
      const ws = this.ws;
      this.detach();
      if (this.liveAt) this.delay = FIRST_RETRY;
      this.liveAt = 0;
      ws.close();
      this.connect();
    }, TICK);
    const online = () => { if (!this.ws && !this.stopped && this.status.kind === 'retry') { this.delay = FIRST_RETRY; this.connect(); } };
    addEventListener('online', online);
    this.offs.push(() => { clearInterval(wake); removeEventListener('online', online); });
    this.connect();
  }

  /** What an invite to this room carries: the room is on the host's relay, wherever the invitee's own is. */
  invite(): Invite { return { room: this.o.room, key: b64url(this.o.key), doc: this.o.doc, relay: this.o.relay }; }
  get room() { return this.o.room; }
  get relay() { return this.o.relay; }

  get hosting() { return !!this.o.host; }

  /** End it for everyone: they leave as this peer does, each keeping the doc as it is. What's unsent goes with it. */
  async end() {
    if (this.stopped) return;
    const list: [number, Uint8Array][] = this.pending.map((u) => [T_UPDATE, u]);
    this.pending = [];
    list.push([T_END, new Uint8Array()]);
    await this.send(FRAME_UPDATE, list);
    this.stop();
  }

  /** Ask one person to leave (by Loro peer id). Their Falcon does; anyone with the invite could still come back. */
  remove(peer: string) { void this.send(FRAME_UPDATE, [[T_REMOVE, te.encode(peer)]]); }

  /** Leave: the socket closes and the others see you go. The doc stays as it is here. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    window.clearTimeout(this.ask.timer);
    for (const f of this.offs) f();
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000);
    this.pieces.clear();
    // the others' carets go (an empty store also stops its expiry timer)
    this.dropCarets();
    this.set({ kind: 'ended' });
  }

  /** My caret again, newer: whoever (re)joined may have dropped it while away (detach), and keeps an older copy out. */
  private freshCaret() {
    const mine = this.binding.doc.peerIdStr as `${number}`, st = this.binding.presence.get(mine);
    if (st) this.binding.presence.set(mine, st); // the subscription marks it to go with the next frame
  }

  private dropCarets() {
    for (const k of this.binding.presence.keys()) if (k !== this.binding.doc.peerIdStr) this.binding.presence.delete(k as `${number}`);
  }

  /** Done with this socket (it closed, or a sleep left it dead): nothing more goes out on it, and the room is forgotten. */
  private detach() {
    this.ws = null;
    if (this.joined && !this.droppedAt) this.droppedAt = this.sentAt;
    this.inFlight = [];
    this.joined = false;
    this.pieces.clear(); // a half-sent message never finishes on another socket
    this.earlier.clear();
    this.names.clear();
    this.setMembers();
    window.clearTimeout(this.ask.timer);
    this.dropCarets(); // whoever leaves while this peer is away would otherwise keep a caret here
  }

  private set(s: LiveStatus) { this.status = s; this.o.onChange(); }
  private setMembers() {
    this.members = [...this.names.values()].sort((a, b) => a.slot - b.slot);
    this.o.onChange();
  }

  // ---------- the socket ----------

  private connect() {
    window.clearTimeout(this.retry);
    if (this.stopped) return;
    this.set({ kind: 'connecting' });
    let ws: WebSocket;
    try { ws = new WebSocket(`${this.o.relay.replace(/^http/, 'ws')}/v1/room/${this.o.room}`); } catch { this.later(); return; }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    let refused = false;
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join' }));
    ws.onmessage = (e) => {
      const data = e.data as string | ArrayBuffer;
      this.chain = this.chain.then(() => (ws === this.ws ? this.onMessage(data, () => { refused = true; }) : undefined)).catch(() => {});
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.detach();
      if (this.stopped || refused) return;
      if (this.liveAt && Date.now() - this.liveAt >= STABLE) this.delay = FIRST_RETRY;
      this.liveAt = 0;
      // never got in: an older relay answers a room with 404, which a socket shows as just a failure
      if (!this.everWelcomed) void checkRooms(this.o.relay).then((r) => { if (this.stopped) return; if (r === 'no_rooms') this.set({ kind: 'no_rooms' }); else if (r === 'daily_limit') this.pause(); else this.later(); });
      else this.later();
    };
  }

  /** The relay's free day is spent: nothing is tried until it resets (00:00 UTC), then it connects again. */
  private pause() {
    const until = nextUtcMidnight();
    this.set({ kind: 'paused', until });
    window.clearTimeout(this.retry);
    this.retry = window.setTimeout(() => { this.delay = FIRST_RETRY; this.connect(); }, until - Date.now() + 5_000);
  }

  private later() {
    if (this.stopped) return;
    const wait = Math.round(this.delay * (0.75 + Math.random() * 0.5));
    this.delay = Math.min(this.delay * 2, MAX_RETRY);
    this.set({ kind: 'retry', at: Date.now() + wait });
    this.retry = window.setTimeout(() => this.connect(), wait);
  }

  private async onMessage(data: string | ArrayBuffer, refuse: () => void) {
    if (typeof data === 'string') {
      let m: { t?: string; slot?: number; peers?: number[]; code?: string };
      try { m = JSON.parse(data); } catch { return; }
      if (m.t === 'welcome' && typeof m.slot === 'number') return this.welcome(m.slot, (m.peers ?? []).filter((x) => typeof x === 'number'));
      if (m.t === 'joined' && typeof m.slot === 'number') { this.names.set(m.slot, { slot: m.slot, name: '…', color: '#888' }); this.setMembers(); this.meDirty = true; this.freshCaret(); this.kick(); return; }
      if (m.t === 'left' && typeof m.slot === 'number') return this.left(m.slot);
      if (m.t === 'alone') { this.sentAt = this.binding.doc.oplogVersion(); return this.synced(); } // nobody here lacks anything
      if (m.t === 'error') {
        if (m.code === 'daily_limit') { refuse(); this.pause(); } else if (m.code === 'room_full') { refuse(); this.set({ kind: 'full' }); this.retry = window.setTimeout(() => this.connect(), MAX_RETRY); }
      }
      return;
    }
    const b = new Uint8Array(data);
    if (b.length < 6) return;
    const kind = b[0], from = new DataView(b.buffer, b.byteOffset).getUint32(1);
    let plain: Uint8Array;
    try { plain = await openFrame(await this.key, this.o.room, kind, b.subarray(5)); } catch (e) { if (e instanceof BadEnvelope) return; throw e; }
    if (plain.length < 8) return;
    const dv = new DataView(plain.buffer, plain.byteOffset);
    const id = dv.getUint32(0), i = dv.getUint16(4), n = dv.getUint16(6), slice = plain.subarray(8);
    let whole: Uint8Array | null = slice;
    if (n > MAX_PIECES || i >= n) return;
    if (n > 1) {
      const k = `${from}:${kind}:${id}`;
      if (!this.pieces.has(k) && this.pieces.size >= MAX_OPEN) this.pieces.clear();
      const p = this.pieces.get(k) ?? { n, got: [], count: 0 };
      if (!p.got[i]) { p.got[i] = slice.slice(); p.count++; }
      this.pieces.set(k, p);
      if (p.count < p.n) return;
      this.pieces.delete(k);
      whole = new Uint8Array(p.got.reduce((s, x) => s + x.length, 0));
      let at = 0;
      for (const x of p.got) { whole.set(x, at); at += x.length; }
    }
    this.onParts(kind, from, unparts(whole));
  }

  private welcome(slot: number, peers: number[]) {
    this.joined = true;
    this.everWelcomed = true;
    this.liveAt = Date.now();
    this.slot = slot;
    this.earlier = new Set(peers);
    for (const p of peers) this.names.set(p, { slot: p, name: '…', color: '#888' });
    this.setMembers();
    // what changed here while the socket was down goes with the sync, not as frames queued then
    this.pending = [];
    this.meDirty = true;
    this.caretDirty = true;
    this.ask = { attempt: 0, timer: 0, peers: peers.length, longer: 0 };
    this.previewBlocks = 0; // a new round of asking (joined, or back after a drop): a preview may show again
    if (peers.length) { this.set({ kind: 'syncing' }); this.sendAsk(); }
    else { this.sentAt = this.binding.doc.oplogVersion(); this.synced(); }
  }

  private left(slot: number) {
    for (const k of [...this.pieces.keys()]) if (k.startsWith(`${slot}:`)) this.pieces.delete(k); // the next to get this slot starts clean
    const m = this.names.get(slot);
    this.names.delete(slot);
    this.earlier.delete(slot);
    if (m?.peer) this.binding.presence.delete(m.peer as `${number}`); // their caret goes at once
    this.setMembers();
  }

  private sendAsk() {
    window.clearTimeout(this.ask.timer);
    const list: [number, Uint8Array][] = [[T_VERSION, this.binding.doc.oplogVersion().encode()], this.mePart()];
    if (this.o.onPreview && !holdsDoc(this.binding) && canPreview()) list.push([T_PREVIEW_OK, new Uint8Array()]);
    void this.send(FRAME_ASK, list, [this.ask.attempt]);
    this.ask.longer = 0;
    this.waitForAnswer();
  }

  /** A preview came in, so the answer is on its way behind it: the wait starts again, twice at most (the top, then all of it). */
  private answerComing() {
    if (!this.joined || this.status.kind !== 'syncing' || this.ask.longer >= 2) return;
    this.ask.longer++;
    this.waitForAnswer();
  }

  private waitForAnswer() {
    window.clearTimeout(this.ask.timer);
    this.ask.timer = window.setTimeout(() => {
      if (!this.joined || this.status.kind !== 'syncing') return;
      // no answer: ask the next one (the first may be asleep with its socket not yet known dead)
      if (++this.ask.attempt < Math.max(1, this.ask.peers)) { this.sendAsk(); return; }
      // nobody answered: the room still gets what was made here while the socket was down
      this.sendSince(this.droppedAt);
      this.synced();
    }, this.o.askWait ?? ASK_WAIT);
  }

  /** Send the room what this peer has beyond `from` (nothing when it has nothing more). */
  private sendSince(from: VersionVector | null) {
    if (!from) return;
    const upTo = this.binding.doc.oplogVersion(), cmp = upTo.compare(from);
    if (cmp !== undefined && cmp <= 0) { if (!this.inFlight.length) this.sentAt = upTo; return; } // they have it all
    this.lastSent = Date.now(); // it counts as this window's frame
    void this.send(FRAME_UPDATE, [[T_UPDATE, this.binding.doc.export({ mode: 'update', from })], this.mePart(), [T_CATCHUP, new Uint8Array()]], [], upTo);
  }

  /** Done syncing, with whatever there is. */
  private synced() {
    window.clearTimeout(this.ask.timer);
    this.droppedAt = null;
    // once there's a doc, only whether Loro still holds one: building it again cost the host 0.4 s on a big doc, at each reconnect
    const doc = this.hasDoc ? null : docOf(this.binding, true);
    if (doc) { this.hasDoc = true; this.resolveReady(doc); }
    this.set(doc || (this.hasDoc && holdsDoc(this.binding)) ? { kind: 'live' } : { kind: 'waiting' });
    this.kick();
  }

  private mePart(): [number, Uint8Array] { return [T_ME, te.encode(JSON.stringify({ peer: this.binding.doc.peerIdStr, name: this.me.name, color: this.me.color, schema: SCHEMA_ID, host: this.hosting }))]; }

  private onParts(kind: number, from: number, list: [number, Uint8Array][]) {
    // a preview is a message of its own: it touches nothing else here (an older Falcon skips the tag, and is never sent one)
    const preview = list.find(([t]) => t === T_PREVIEW);
    if (preview) { if (kind === FRAME_TO) { this.showPreview(preview[1]); this.answerComing(); } return; }
    const updates: Uint8Array[] = [];
    let version: Uint8Array | null = null;
    for (const [tag, bytes] of list) {
      // only from whoever said they started it. Everyone in a room holds its key and could rewrite the doc anyway, so
      // this keeps an ordinary Falcon honest rather than proving anything
      if ((tag === T_END || tag === T_REMOVE) && !this.names.get(from)?.host) continue;
      if (tag === T_END || (tag === T_REMOVE && td.decode(bytes) === this.binding.doc.peerIdStr)) {
        // what came with it goes in first: the doc is left as they had it
        this.take(updates);
        const by = this.names.get(from)?.name ?? 'Someone';
        this.stop();
        this.set({ kind: tag === T_END ? 'closed' : 'removed', by: by === '…' ? 'Someone' : by });
        return;
      }
      if (tag === T_UPDATE) updates.push(bytes.slice());
      else if (tag === T_VERSION) version = bytes;
      else if (tag === T_PRESENCE) { try { this.binding.presence.apply(bytes); } catch { /* not ours */ } }
      else if (tag === T_ME) {
        try {
          const j = JSON.parse(td.decode(bytes)) as { peer?: unknown; name?: unknown; color?: unknown; schema?: unknown; host?: unknown };
          if (j.schema !== SCHEMA_ID) {
            // their Falcon's documents differ from this one's: editing together would lose what either can't show
            this.stop();
            this.set({ kind: 'mismatch', name: typeof j.name === 'string' ? j.name.slice(0, 60) : 'Someone' });
            return;
          }
          if (typeof j.peer === 'string' && /^\d{1,20}$/.test(j.peer) && typeof j.name === 'string') {
            this.names.set(from, { slot: from, peer: j.peer, name: j.name.slice(0, 60) || 'Someone', color: COLORS.includes(String(j.color)) ? String(j.color) : colorOf(j.peer), host: j.host === true, at: this.names.get(from)?.at });
            this.setMembers();
          }
        } catch { /* skip */ }
      }
    }
    if (updates.length) {
      this.take(updates);
      // an edit as they make it (not the catch-up a sync carries): they're typing now
      const m = this.names.get(from);
      if (m && kind === FRAME_UPDATE && !list.some(([t]) => t === T_CATCHUP)) { const was = m.at ?? 0; m.at = Date.now(); if (m.at - was > TYPING_MS) this.setMembers(); } // the screens re-read `at` as they tick
    }
    if (kind === FRAME_ASK && version) this.answer(from, version, list.some(([t]) => t === T_PREVIEW_OK));
    else if (kind === FRAME_TO && this.status.kind === 'syncing' && !updates.length && !docOf(this.binding) && this.ask.attempt + 1 < this.ask.peers) {
      // they had no doc either (joined a moment ago themselves): ask the next one
      this.ask.attempt++;
      this.sendAsk();
    } else if (kind === FRAME_TO && this.status.kind === 'syncing') {
      // they sent what I lacked; now send everyone what they lack (edits made here while away)
      if (version) this.sendSince(VersionVector.decode(version));
      this.synced();
    } else if (this.status.kind === 'waiting' && docOf(this.binding, !this.hasDoc)) this.synced();
  }

  /**
   * Others' updates into the doc, one at a time. importBatch with more than one fires a checkout event, and Loro's
   * UndoManager clears its stacks on checkout: a frame carrying two of someone's edits took away this person's Mod-Z.
   */
  private take(updates: Uint8Array[]) {
    for (const u of updates) { try { this.binding.doc.import(u); } catch { /* one Loro can't read: the next sync covers it */ } }
  }

  /** A preview for this joiner, shown if it's still wanted once unzipped and checked (live-preview.ts decodePreview). */
  private showPreview(bytes: Uint8Array) {
    const show = this.o.onPreview;
    if (!show || this.hasDoc || holdsDoc(this.binding)) return;
    const copy = bytes.slice();
    this.previews = this.previews.then(async () => {
      const doc = await decodePreview(copy);
      // the live doc may have come in meanwhile: it wins
      if (doc && doc.childCount > this.previewBlocks && !this.stopped && !this.hasDoc && !holdsDoc(this.binding)) { this.previewBlocks = doc.childCount; show(doc); }
    }).catch(() => {});
  }

  /**
   * Someone asked for what they're missing: send it to them alone. Someone with nothing gets the whole doc as a snapshot,
   * and first, if they asked for one, a preview: the top of the doc, then all of it (live-preview.ts). The snapshot goes
   * out as it always did, after them; anything at all going wrong with a preview just leaves it out.
   */
  private answer(to: number, version: Uint8Array, wantsPreview = false) {
    const theirs = VersionVector.decode(version);
    let view: PMNode | null = null;
    try { view = wantsPreview && this.o.preview && !theirs.length() && holdsDoc(this.binding) && canPreview() ? docOf(this.binding) : null; } catch { /* no preview */ }
    if (!view) { this.answerNow(to, theirs); return; }
    // only to whoever asked: should they leave and someone else get their slot meanwhile, it goes to nobody
    const who = this.names.get(to)?.peer, still = () => !!who && this.names.get(to)?.peer === who && !this.stopped;
    const target = new Uint8Array(4);
    new DataView(target.buffer).setUint32(0, to);
    void (async () => {
      try {
        const { head, whole } = await encodePreview(view);
        if (head && still()) await this.send(FRAME_TO, [[T_PREVIEW, head]], [...target]);
        if (still()) await this.send(FRAME_TO, [[T_PREVIEW, whole]], [...target]);
      } catch { /* no preview */ }
      if (!this.stopped && (!who || this.names.get(to)?.peer === who)) this.answerNow(to, theirs);
    })();
  }

  private answerNow(to: number, theirs: VersionVector) {
    const doc = this.binding.doc;
    const list: [number, Uint8Array][] = [];
    if (holdsDoc(this.binding)) list.push([T_UPDATE, theirs.length() ? doc.export({ mode: 'update', from: theirs }) : doc.export({ mode: 'snapshot' })]);
    list.push([T_VERSION, doc.oplogVersion().encode()], this.mePart(), [T_PRESENCE, this.binding.presence.encodeAll()]);
    const target = new Uint8Array(4);
    new DataView(target.buffer).setUint32(0, to);
    void this.send(FRAME_TO, list, [...target]);
  }

  // ---------- sending ----------

  /** Something of mine to send: an edit EDIT_MS after the last frame, a caret move CARET_MS after it (now, if that's past). */
  private kick() {
    if (this.stopped) return;
    const due = this.lastSent + (this.pending.length ? EDIT_MS : CARET_MS);
    if (this.timer) { if (due >= this.due) return; window.clearTimeout(this.timer); } // an edit after a caret move goes sooner
    this.due = due;
    this.timer = window.setTimeout(() => { this.timer = 0; this.flush(); }, Math.max(0, due - Date.now()));
  }

  private flush() {
    if (!this.joined || this.status.kind === 'syncing') return; // the sync carries it
    if (!this.pending.length && !this.meDirty && !this.caretDirty) return;
    const hasUpdates = this.pending.length > 0;
    const list: [number, Uint8Array][] = this.pending.map((u) => [T_UPDATE, u]);
    if (this.caretDirty) { try { list.push([T_PRESENCE, this.binding.presence.encode(this.binding.doc.peerIdStr as `${number}`)]); } catch { /* no caret yet */ } }
    if (this.meDirty || this.caretDirty) list.push(this.mePart());
    const upTo = hasUpdates ? this.binding.doc.oplogVersion() : undefined; // every edit made so far is in `pending` or went out before
    this.pending = [];
    this.meDirty = this.caretDirty = false;
    this.lastSent = Date.now();
    void this.send(FRAME_UPDATE, list, [], upTo);
  }

  /** `upTo`: the version this frame brings the room up to, counted as sent once it and every earlier send on this socket have gone out whole. */
  private async send(kind: number, list: [number, Uint8Array][], extra: number[] = [], upTo?: VersionVector) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const rec = upTo ? { ws, upTo, done: false } : null;
    if (rec) this.inFlight.push(rec);
    const body = parts(list), id = this.msg++, n = Math.max(1, Math.ceil(body.length / PIECE)), key = await this.key;
    for (let i = 0; i < n; i++) {
      const slice = body.subarray(i * PIECE, (i + 1) * PIECE), plain = new Uint8Array(8 + slice.length), dv = new DataView(plain.buffer);
      dv.setUint32(0, id); dv.setUint16(4, i); dv.setUint16(6, n);
      plain.set(slice, 8);
      const sealed = await sealFrame(key, this.o.room, kind, plain);
      const frame = new Uint8Array(1 + extra.length + sealed.length);
      frame[0] = kind;
      frame.set(extra, 1);
      frame.set(sealed, 1 + extra.length);
      if (ws !== this.ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(frame);
      this.sent++;
    }
    if (rec) {
      rec.done = true;
      while (this.inFlight[0]?.done) {
        const head = this.inFlight.shift()!;
        if (head.ws === this.ws) this.sentAt = head.upTo;
      }
    }
  }
}

/** Start a session on this doc: a new room, the doc put into Loro. */
export function host(o: Omit<SessionOpts, 'room' | 'key'>, doc: PMNode): LiveSession {
  const b = newBinding();
  seed(b, doc);
  void b.undo; // after the seed (see newBinding)
  const { room, key } = newRoom();
  return new LiveSession({ ...o, room, key, host: true }, b, doc);
}

/** Join a room from an invite: the doc comes from whoever is in it (`ready`). */
export function join(o: Omit<SessionOpts, 'room' | 'key' | 'doc'>, invite: Invite): LiveSession {
  // the room is on the relay the invite names (the host's); `o.relay` is for an invite that names none
  return new LiveSession({ ...o, relay: invite.relay || o.relay, room: invite.room, key: unb64url(invite.key), doc: invite.doc }, newBinding());
}
