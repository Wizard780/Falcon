// A document as JSON bytes for the main process (crash copies, version history), made and sent a little at a time:
// a big file is 20 MB of it, and writing or copying that in one go stops the page for a tenth of a second.
import type { Node as PMNode } from 'prosemirror-model';
import { ReplaceStep, type Step } from 'prosemirror-transform';
import { bridge, type Parts } from './host';

export const utf8 = new TextEncoder();
/** Bytes to send, or null: a place to stop for a moment. */
export type Pieces = Generator<Uint8Array | null, void, void>;

const encoded = new WeakMap<PMNode, Uint8Array>();
export const hasPicture = (block: PMNode) => !block.isTextblock || block.content.content.some((n) => n.type.name === 'image');
/** A block's JSON, encoded once for as long as the block lives. One that can hold pictures is written by `other`, each time. */
export function blockJson(block: PMNode, other: (block: PMNode) => unknown = (b) => b.toJSON()): Uint8Array {
  const known = encoded.get(block);
  if (known) return known;
  if (hasPicture(block)) return utf8.encode(JSON.stringify(other(block)));
  const bytes = utf8.encode(JSON.stringify(block.toJSON()));
  encoded.set(block, bytes);
  return bytes;
}
export const COMMA = utf8.encode(',');

/** Steps as a JSON array, the text JSON.stringify gives. One that puts a whole document back is written block by block. */
export function* stepsJson(steps: readonly Step[]): Pieces {
  yield utf8.encode('[');
  for (let i = 0; i < steps.length; i++) {
    if (i) yield COMMA;
    const step = steps[i];
    if (step.constructor !== ReplaceStep || (step as ReplaceStep).slice.content.childCount < 100) { yield utf8.encode(JSON.stringify(step.toJSON())); continue; }
    const { from, to, slice } = step as ReplaceStep, { openStart, openEnd } = slice;
    yield utf8.encode(`{"stepType":"replace","from":${from},"to":${to},"slice":{"content":[`);
    for (let k = 0; k < slice.content.childCount; k++) {
      if (k) yield COMMA;
      yield blockJson(slice.content.child(k));
    }
    // `structure` is private to prosemirror-transform
    yield utf8.encode(`]${openStart > 0 ? `,"openStart":${openStart}` : ''}${openEnd > 0 ? `,"openEnd":${openEnd}` : ''}}${(step as unknown as { structure: boolean }).structure ? ',"structure":true' : ''}}`);
  }
  yield utf8.encode(']');
}

const TURN_MS = 5;
const PART = 1024 * 1024;
let lastId = 0;
export type Sending = { /** Do the rest now (the page is going away). */ finish: () => void; cancel: () => void };
const sending = new Set<Sending>();
/** Finish what's being sent, now: on pagehide. */
export const finishSending = () => { for (const s of [...sending]) s.finish(); };

/** Send `pieces` to the main process in turns of a few ms, then call `done` with what names them there; or `failed`, with nothing sent. */
export function sendPieces(pieces: Pieces, done: (parts: Parts) => void, failed: (e: unknown) => void = console.error): Sending {
  const id = ++lastId;
  let part = new Uint8Array(PART), at = 0, over = false, timer = 0;
  const add = (bytes: Uint8Array) => {
    for (let from = 0; from < bytes.length;) {
      const n = Math.min(PART - at, bytes.length - from);
      part.set(bytes.subarray(from, from + n), at);
      at += n; from += n;
      if (at === PART) { bridge.sendPart!(id, part); at = 0; } // sending copies it
    }
  };
  /** Runs until `until`; the piece that fills a part ends the turn too, as sending one takes a millisecond or so. */
  const turn = (until: number) => {
    timer = 0;
    try { run(until); } catch (e) { self.cancel(); failed(e); }
  };
  const run = (until: number) => {
    while (!over) {
      const before = at, next = pieces.next();
      if (next.done) {
        over = true;
        sending.delete(self);
        if (at) bridge.sendPart!(id, part.slice(0, at));
        done({ parts: id });
        return;
      }
      if (next.value) add(next.value);
      if ((at < before || performance.now() > until) && until !== Infinity) break;
    }
    if (!over) timer = window.setTimeout(() => turn(performance.now() + TURN_MS), 0);
  };
  const self: Sending = {
    finish: () => { clearTimeout(timer); if (!over) turn(Infinity); },
    cancel: () => { if (over) return; over = true; sending.delete(self); clearTimeout(timer); bridge.sendPart!(id, null); },
  };
  sending.add(self);
  timer = window.setTimeout(() => turn(performance.now() + TURN_MS), 0);
  return self;
}

/**
 * Copies that each replace the one before (the crash copy), one at a time: the one on its way always lands, however often
 * a newer one is asked for, and only the newest waits.
 */
export function copies(done: (parts: Parts) => void) {
  let now: Sending | null = null, next: Pieces | null = null;
  const start = (pieces: Pieces) => { now = sendPieces(pieces, (parts) => { done(parts); after(); }, (e) => { console.error(e); after(); }); };
  const after = () => { const pieces = next; now = next = null; if (pieces) start(pieces); };
  const cancel = () => { now?.cancel(); now = next = null; };
  return {
    send: (pieces: Pieces) => { if (now) next = pieces; else start(pieces); },
    /** The newest, now (the page is going away): one it replaces needn't be sent first. */
    finish: () => { const pieces = next; if (pieces) { cancel(); start(pieces); } now?.finish(); },
    cancel,
  };
}
