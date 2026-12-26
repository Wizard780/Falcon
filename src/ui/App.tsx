import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { flashToast, Toaster, type ToastAction, type ToastOptions } from './toast';
import type { EditorView } from 'prosemirror-view';
import type { Command } from 'prosemirror-state';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { Fragment, Node as PMNode, Slice } from 'prosemirror-model';
import { createState, createView, brushKey, emptyDoc, swapState } from '../editor/editor';
import { blockRect, drawNear, topChildAt } from '../editor/window';
import { leftSince, markOf, undo, untouched, type Mark } from '../editor/live-hooks';
import { closeHistory } from 'prosemirror-history';
import { commandOf } from '../editor/keymap';
import { useSmoothZoom } from './smooth-zoom';
import { IS_MAC, bindingOf, isRecording, keyLabel, keyOf, keyText, norm, pressed, pressedId, recordKey, titled } from '../editor/keybinds';
import { activeColors, bridge, setActiveColor, type CardHit, type CardSpot, type HistoryVersionMeta, type UpdateInfo, type WindowStart } from '../editor/host';
import { copies, finishSending } from '../editor/json-bytes';
import { historyManager } from '../editor/version-history';
import { cardContent, findCard } from './card-search';
import { ago, releaseNotes } from './update';
import { HIGHLIGHTS, HIGHLIGHT_NAMES, SHADES, schema, type ParaStyle } from '../editor/schema';
import { outlineOf, currentItem, readSeconds, readSplit, type OutlineItem, type ReadSplit } from '../editor/outline';
import { toggleColorMark } from '../editor/commands';
import { fontSizeOf, setFontSize, stepFontSize } from '../editor/font-size';
import { FONT_COLORS } from './swatches';
import { TIMER_EVENT, type TimerRequest } from './timer-event';
import { TimerWindow, useRoundClocks } from './TimerWindow';
import { insertIntoSpeech, sendContent } from '../editor/speech';
import { insertContent, insertLabel } from '../editor/linked-insert';
import { selectionRead, selectionState } from './selection-state';
import { Stopwatch, SvgIcon } from './icons';
import { decodeIn } from './decode';
import { diskPieces, mediaSize, packDisk, packList, unpackList, type Backup } from './recovery';
import { newFileName, openBytes, openDocument, speechFileName, openPath, openPathFile, saveDocument, type DocMeta, type Opened } from './files';
import { DropZone } from './DropZone';
import { trimSoon } from './quiet';
import type { Ctx } from './cc-sources';
import type { FileHit } from './file-search';
import { clearFind, findInfo, requestFind, setQuery as setFindQuery } from '../editor/find';
import { readSetting } from '../editor/tools';
import { findOrderSetting } from '../editor/nav-keys';
import { READ_ALLOW_META, hiddenReadSelection, isReading, toggleRead } from '../editor/read';
import { canGoBack, linkBack } from '../editor/card-links';
import { Home } from './Home';
import type { SdTab } from './SpeechDrop';
import type { PageCmd, PdfFile } from './PdfView';
import './display'; // the display settings (fonts, sizes, root classes) apply at startup
import './theme'; // so does the saved theme (Settings and the command center, which also import it, load later)
import { aiService, formatCite, reformatCites, reformatCount, usePreset } from '../editor/ai-cite';
import { Confirm, nameList, type Ask } from './Confirm';
import { SlotAsk, SlotStack } from './Slots';
import { DiskPill, useDisk } from './DiskPill';
import { QC_ADD_EVENT, QC_MANAGE_EVENT, type AddRequest } from '../editor/quick-cards/commands';
import { QC_ERROR_EVENT } from '../editor/quick-cards/store';
import { SendCard, linkLine, useCollab } from './Collab';
import { WAITS, WhoHere, useLiveSessions } from './Live';
import type { ShareTab } from './Sharing';
import * as collab from '../collab/service';
import { copySlice } from '../editor/nav/clipboard';
import { COMPARE_EVENT, selectionText } from '../editor/doc-tools/compare';
import { NewSpeech, SaveAs } from './SaveAs';
import { CreateMenu, type CreateItem } from './CreateMenu';
import FileText from 'lucide-react/icons/file-text';
import Mic from 'lucide-react/icons/mic';
import { copyName, docForMode, type SaveMode } from '../editor/save-modes';
import { Tips, parseTip } from './Tips';
import { OutlinePane, type OutlineSectionData } from './Outline';
import { FindBar } from './FindBar';
import { outlineNumbers } from '../editor/nav/numbering';
import { DOC_TOOLS } from '../editor/doc-tools';
import { autoFormatVerbatim, wantsVerbatim } from '../editor/doc-tools/verbatim';
import { CARD_TOOLS } from '../editor/card-tools';
import type { ToolSection } from '../editor/tools';
import { RECENTS_KEY, loadRecents, noteRecent, peekHtml, saveRecents, tidy, type Recent } from './recents';
import { P, onPrefs, pref, setPref } from '../editor/prefs';
import { track, type DocSource } from './analytics';
import { pathName, templateName, type Template } from './templates';
import { readJson, safeSet } from './storage';
import { RAIL_MAX, RAIL_MIN, RAIL_NAMES, loadRail, railMax, railWidth, saveRail } from './rail';
import { reducedMotion } from './motion';
import { Switcher, holdMods, recentOrder, type Mod } from './Switcher';
import type { TourCtx } from './tutorial-steps';
import { ParadigmStrip } from './ParadigmStrip';
import type { DebateTab } from './DebateDrawer';
import type { DebateAuthStatus, JudgeCandidate, ParadigmLookupResult, TabroomRound } from '../debate/types';
import { defaultSpeechForSide, formatSpeechDocName } from '../debate/naming';
import {
  friendlyDebateError,
  getActiveRound,
  getParadigmStripHidden,
  setActiveRound as persistActiveRound,
  setParadigmStripHidden as persistParadigmStripHidden,
} from '../debate/state';

const SHOW_EVENT = 'falcon:sd-show';
const LAUNCH_KEYS = ['falcon.zoom', 'falcon.outline', 'falcon.recents.v1'];
const shouldAutoStart = () => !navigator.webdriver && !pref(P.tourSeen) && LAUNCH_KEYS.every((k) => localStorage.getItem(k) === null);

// Non-startup dialogs & views load on first open so startup parses/downloads much less JS and CSS.
// While closed a panel keeps the props it closed with, so typing never re-renders a hidden panel that is memoized (most
// are). That is done here rather than with memo(): a memo that skips renders leaves its child pointing at the page's
// render from just before the skips ended, and a few of those, one per open, chain every old page together in memory.
export function later<T extends object>(
  load: () => Promise<ComponentType<T>>,
  isOpen: (p: T) => boolean = (p) => Boolean((p as { open?: unknown }).open),
) {
  let C: ComponentType<T> | null = null, loading: Promise<void> | null = null;
  // a failed load (offline, a newer build's chunk names) is tried again on the next open
  const preload = () => (loading ??= load().then((c) => { C = c; }, (e) => { loading = null; throw e; }));
  /** Mounts the component the first time `isOpen(props)` is true, and keeps it after (its closing animation needs it). */
  function Later(props: T) {
    const ever = useRef(false), shown = useRef(props), [, loaded] = useState(0);
    if (isOpen(props)) ever.current = true;
    if (isOpen(props) || isOpen(shown.current)) shown.current = props;
    // tried on the renders a panel is open or closing in, not on every App render while closed (a failed load waits for the next open)
    useEffect(() => { if (ever.current && !C) preload().then(() => loaded((n) => n + 1), () => {}); }, [shown.current]);
    return ever.current && C ? <C {...shown.current} /> : null;
  }
  return Object.assign(Later, { preload });
}
const Settings = later(() => import('./Settings').then((m) => m.Settings));
const CommandCenter = later(() => import('./CommandCenter').then((m) => m.CommandCenter));
const Palette = later(() => import('./Palette').then((m) => m.Palette));
const CardSearch = later(() => import('./CardSearch').then((m) => m.CardSearch));
// these two draw their hidden tab while closed: memo() skips that, as nothing changes for them until they're shown again
const SpeechDrop = later(() => import('./SpeechDrop').then((m) => memo(m.SpeechDrop)));
const PdfView = later(() => import('./PdfView').then((m) => memo(m.PdfView)));
const ComparePanel = later(() => import('./ComparePanel').then((m) => m.ComparePanel));
const QuickCardsManager = later(() => import('./QuickCards').then((m) => m.QuickCardsManager));
const AddQuickCard = later(() => import('./QuickCards').then((m) => m.AddQuickCard), (p) => p.req !== null);
const SharingPanel = later(() => import('./Sharing').then((m) => m.SharingPanel), (p) => p.tab !== null);
const Tutorial = later(() => import('./Tutorial').then((m) => m.Tutorial), (p) => p.on);
const VersionHistory = later(() => import('./VersionHistory').then((m) => m.VersionHistory));
const DebateDrawer = later(() => import('./DebateDrawer').then((m) => m.DebateDrawer));
let tourStepsMod: typeof import('./tutorial-steps') | null = null;
const loadTourSteps = () => (tourStepsMod ? Promise.resolve(tourStepsMod) : import('./tutorial-steps').then((m) => (tourStepsMod = m)));
export const prefetch = () => Promise.all([
  Settings.preload(), CommandCenter.preload(), Palette.preload(), CardSearch.preload(),
  SpeechDrop.preload(), ComparePanel.preload(), QuickCardsManager.preload(), AddQuickCard.preload(),
  SharingPanel.preload(), Tutorial.preload(), DebateDrawer.preload(), loadTourSteps(),
  import('../docx/import'), import('../docx/export'),
]).catch(() => {}); // a miss loads again when used

const NO_ITEMS: OutlineItem[] = [], NO_NUMS: string[] = [];
const MODE_NAME: Record<SaveMode, string> = { asis: '', send: 'send doc', read: 'read doc', marked: 'marked doc' };
const MODE_PREFIX = { send: P.prefixSend, read: P.prefixRead, marked: P.prefixMarked };
const AUTOSAVE_KEY = 'falcon.autosave.v2'; // [{ meta, doc, active, dirty, speech }]: the open doc and every unsaved one
const OLD_AUTOSAVE_KEY = 'falcon.autosave.v1'; // one doc, before several could be open
let windowSlot = ''; // which recovery file is this window's ('' for the first window: see electron/main.cjs)
/** The keys that swap the document out, which read mode and Settings hold back. */
const SWAPS = ['home', 'new', 'newSpeech', 'open', 'close', 'nextDoc', 'prevDoc', 'recentDoc', 'recentDocBack', 'speechdrop'];
/** The commands the app runs itself (the editor's keymap runs the rest). */
/** Does this keydown send to speech? A changed key matches the way Settings recorded it (Shift-` is ~), an AltGr-typed character counts,
 *  and ` still counts on layouts where it's a dead accent key (US International). */
function sendPressed(e: KeyboardEvent) {
  const k = keyOf('sendToSpeech');
  if (!k) return false;
  return pressed(e, k) || (k !== bindingOf('sendToSpeech')?.key && norm(recordKey(e) ?? '') === norm(k)) || (!!e.getModifierState?.('AltGraph') && e.key === k)
    || (k === '`' && e.key === 'Dead' && e.code === 'Backquote' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey);
}
const APP_IDS = ['markSpeech', 'maxPane', 'tutorial', 'guide', 'aiCite', 'reformatCites', ...Array.from({ length: 11 }, (_, i) => `aiPreset${i}`), 'search', 'searchCards', 'commands', 'save', 'saveAs', 'find', 'open', 'new', 'newSpeech', 'close', 'nextDoc', 'prevDoc', 'recentDoc', 'recentDocBack', 'speechdrop', 'sendCard', 'sendStarred', 'collab', 'live', 'liveStart', 'liveStop', 'home', 'settings', 'outline', 'zoomIn', 'zoomOut', 'zoomReset', 'versionHistory'];

// Above this size the JSON copy takes tens of ms and won't fit in browser storage anyway.
const AUTOSAVE_MAX = 400_000;

// Pictures (data URLs) are counted in characters; browser storage holds about 5M of them in all.
const AUTOSAVE_MEDIA_MAX = 3_000_000;

// The desktop app keeps the docs browser storage can't hold in a file instead (bridge.recovery), up to this
// size: a 30 MB backfile with pictures is about 6.5M and takes ~60 ms to copy; a block file is under 1M (~7 ms).
const DISK_MAX = 10_000_000;

const WARM_MS = 250;

let diskHeld = true; // the desktop recovery file may hold docs (from the last run, until the first backup)
/** Crash-recovery copy of the open doc and every unsaved one. Docs too big for browser storage go to the
 *  desktop app's recovery file, or are left out on the web; returns false when the active doc was left out. */
function autosave(list: Backup[]): boolean {
  if (!pref(P.crashRecovery)) { clearStorage(); clearDisk(); return true; } // turned off in Settings
  // Browser storage reaches disk seconds late, and later still with several windows writing to it, so a crash
  // can take the last edits. With a window per file, every copy goes straight to that window's recovery file
  const toDisk = !!bridge.recovery && (!!windowSlot || pref(P.fileWindows));
  // a doc whose pictures don't fit is left out whole: a copy without its pictures, saved, would lose them
  const kept = toDisk ? [] : list.filter((b) => b.doc.content.size <= AUTOSAVE_MAX && mediaSize(b.doc) <= AUTOSAVE_MEDIA_MAX);
  for (;;) {
    if (!kept.length) { clearStorage(); break; }
    try { localStorage.setItem(AUTOSAVE_KEY, packList(kept, list)); break; }
    catch { // storage full: let go of the biggest copy that isn't the open doc, the open doc last
      const drop = kept.filter((b) => !b.active).sort((a, b) => b.doc.content.size - a.doc.content.size)[0] ?? kept[0];
      kept.splice(kept.indexOf(drop), 1);
    }
  }
  localStorage.removeItem(OLD_AUTOSAVE_KEY);
  const disk = bridge.recovery ? list.filter((b) => !kept.includes(b) && b.doc.content.size <= DISK_MAX) : [];
  if (disk.length) writeDisk(disk, list); else clearDisk();
  return kept.some((b) => b.active) || disk.some((b) => b.active);
}
const diskCopy = copies((parts) => bridge.recovery!.write(parts)); // on its way to the desktop app; the file keeps the last whole copy until then
function writeDisk(disk: Backup[], list: Backup[]) {
  if (bridge.sendPart) diskCopy.send(diskPieces(disk, list)); else bridge.recovery!.write(packDisk(disk, list));
  diskHeld = true;
}
/** The first window's copy in browser storage. The others have none, and this one isn't theirs to touch. */
function clearStorage() {
  if (!windowSlot) localStorage.removeItem(AUTOSAVE_KEY);
}
function clearDisk() {
  diskCopy.cancel();
  if (diskHeld && bridge.recovery) bridge.recovery.write(new Uint8Array());
  diskHeld = false;
}
/** What windows that closed or crashed left behind: their unsaved docs and the speech doc. Taken once, by the only window left. */
function orphanBackups(): Backup[] {
  return (bridge.recovery?.orphans?.() ?? []).flatMap((t) => {
    try { return unpackList(t).filter((b) => b.dirty || b.speech).map((b) => ({ ...b, active: false })); }
    catch { return []; } // corrupt: skip it
  });
}
function loadBackups(start: WindowStart): Backup[] {
  diskHeld = true; // a new page: the file may hold the last run's docs
  if (start.backup) { // a doc handed to this new window, not a crash copy: it comes whatever Crash recovery says
    try { return unpackList(start.backup); } catch { return []; }
  }
  const orphans = start.alone ? orphanBackups() : []; // taking them removes them, so this comes after the return above
  if (!pref(P.crashRecovery)) { clearStorage(); clearDisk(); return []; } // turned off in Settings
  const out: Backup[] = [];
  try {
    const v2 = windowSlot ? null : localStorage.getItem(AUTOSAVE_KEY);
    const v1 = v2 || windowSlot ? null : localStorage.getItem(OLD_AUTOSAVE_KEY);
    if (v2) out.push(...unpackList(v2));
    else if (v1) out.push({ meta: readJson<DocMeta>('falcon.meta', { name: 'Untitled' }), doc: PMNode.fromJSON(schema, JSON.parse(v1)), active: true });
  } catch { /* corrupt autosave: start blank */ }
  try {
    const disk = bridge.recovery?.read();
    if (disk) out.push(...unpackList(disk));
  } catch { /* corrupt recovery file: skip it */ }
  // the two stores split one rail: put it back in order
  return [...(out.some((b) => b.at != null) ? out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0)) : out), ...orphans];
}
const whenIdle = (f: () => void) => ('requestIdleCallback' in window ? requestIdleCallback(f, { timeout: 3000 }) : setTimeout(f, 0));

/** Smooth-scroll the page so `pos` sits just below the top. Paragraphs off screen have estimated
 *  heights (window.ts), so the target moves as they render: the animation re-reads it every frame. */
let stopScroll = () => {};
/** Where a scrollToPos is headed while it runs: the outline marks that heading the whole way, not each one passed. */
let scrollGoal: { view: EditorView; pos: number } | null = null;
/** `below`: an element the target must land under (the command center's box, when peeking), else 16px from the top. */
function scrollToPos(view: EditorView, pos: number, below?: Element | null) {
  const sc = view.dom.closest('.f-scroll') as HTMLElement | null;
  // looked up each frame: a far paragraph's placeholder is replaced by the real one as the page nears it (window.ts).
  // Null once that paragraph is gone (another file shown, the paragraph edited, the pane closed), which ends the scroll
  const want = view.state.doc.nodeAt(pos);
  const node = () => (!view.isDestroyed && view.state.doc.nodeAt(pos) === want ? view.nodeDOM(pos) as HTMLElement | null : null);
  if (!sc || !node()) return;
  stopScroll();
  const gap = () => Math.max(16, below?.isConnected ? below.getBoundingClientRect().bottom - sc.getBoundingClientRect().top + 16 : 16);
  const target = () => {
    const el = node();
    return Math.max(0, Math.min(sc.scrollHeight - sc.clientHeight, (el ? blockRect(el).top : 0) - sc.getBoundingClientRect().top + sc.scrollTop - gap()));
  };
  if (reducedMotion()) { for (let i = 0; i < 4; i++) { sc.scrollTop = target(); drawNear(view); } return; }
  // For a long jump, animate the last screen. Drawing every intervening page can
  // otherwise spend the whole animation building paragraphs that flash by in one frame.
  const distance = target() - sc.scrollTop, t0 = performance.now();
  const travel = Math.sign(distance) * Math.min(Math.abs(distance), sc.clientHeight);
  const dur = Math.min(220, 140 + Math.abs(travel) / 10);
  let raf = 0, still = 0;
  const step = (now: number) => {
    if (!node()) { stopScroll(); return; }
    const t = Math.max(0, Math.min(1, (now - t0) / dur));
    const goal = target();
    sc.scrollTop = goal - travel * Math.pow(1 - t, 3);
    // drawn in this frame, before it's painted (the scroll event only comes next frame): a long jump stays drawn the whole way
    drawNear(view);
    // keep going after the curve ends until the target stops moving
    if (t === 1) still = Math.abs(sc.scrollTop - goal) < 1 ? still + 1 : 0;
    if (still < 3) raf = requestAnimationFrame(step); else stopScroll();
  };
  // the user's own scrolling wins
  const cancel = () => stopScroll();
  stopScroll = () => { cancelAnimationFrame(raf); sc.removeEventListener('wheel', cancel); sc.removeEventListener('pointerdown', cancel); scrollGoal = null; stopScroll = () => {}; };
  scrollGoal = { view, pos };
  sc.addEventListener('wheel', cancel, { passive: true });
  sc.addEventListener('pointerdown', cancel);
  raf = requestAnimationFrame(step);
}


/** One open document. The active one lives in the editor view; the others keep their state (undo history included) here. */
/** Reformat Cites' running line: one toast that counts up, no close button, until the result replaces it. */
const CITES_RUNNING: ToastOptions = { id: 'cites', duration: Infinity, dismissible: false };
/** Send to speech: the next send replaces the last one's toast instead of stacking during a round. */
const SENT: ToastOptions = { id: 'sent' };

type OpenDoc = { id: number; meta: DocMeta; dirty: boolean; state: EditorState | null; scroll: number };
let nextDocId = 2;
/** A joined file's editor, side by side with the others (Join in the rail). */
type Pane = { view: EditorView; el: HTMLElement; scroll: HTMLDivElement; head: HTMLElement };
type Held = { state: EditorState; scroll: number };
const setTestView = (v: EditorView | null) => { (window as unknown as Record<string, unknown>).__falconView = v; };

export function App() {
  const appRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  // the main editor, which docs swap in and out of; joined files each get their own (panes). viewRef and
  // scrollRef are whichever one has focus: the toolbar, outline, find and keys act on it
  const mainView = useRef<EditorView | null>(null);
  const mainScroll = useRef<HTMLDivElement>(null);
  // Decode on open (Labs): set by an open, played once React has put the file on the page and before it paints,
  // so the box is measured after Home, splits and slots have settled and the file never shows undecoded first
  const decodeNext = useRef(false);
  useLayoutEffect(() => {
    if (!decodeNext.current) return;
    decodeNext.current = false;
    // the file's own page: with Slots or joined files it's a pane's, and the main one is hidden (0 wide)
    const sc = [scrollRef.current, mainScroll.current].find((el) => el?.isConnected && el.getBoundingClientRect().width > 0);
    if (sc) decodeIn(sc);
  });
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const panes = useRef(new Map<number, Pane>());
  // read before anything touches the crash-recovery copy: it says which copy is this window's
  const [start] = useState<WindowStart>(() => { const s = bridge.windowStart?.() ?? { slot: '' }; windowSlot = s.slot; return s; });
  // read on the first render, before the app stores anything: a profile Falcon has never run in gets the tutorial (the first window only)
  const autoTour = useRef<boolean | null>(null);
  autoTour.current ??= !start.slot && shouldAutoStart();
  const splitBox = useRef<HTMLDivElement>(null);
  // the joined files, in rail order (one group at a time); shown side by side while one of them is the open doc
  const [group, setGroupState] = useState<number[] | null>(null);
  const groupRef = useRef(group);
  const setGroup = (g: number[] | null) => { groupRef.current = g; setGroupState(g); };
  const [splitOn, setSplitOn] = useState(false);
  // one split file blown up to the whole window (the others just hide, still joined), like CardMirror's full screen button
  const [maxed, setMaxedState] = useState<number | null>(null);
  const maxRef = useRef<number | null>(null);
  const paneTops = useRef(new Map<number, number>());
  // Slots (Settings > Workspace): three slots, each a stack of open files, top first. The filled slots' top
  // files show side by side (a lone one still gets its pane, for its name and stack button)
  const slotsRef = useRef<number[][]>([[], [], []]);
  const [slots, setSlotsState] = useState<number[][]>(slotsRef.current);
  const slotsOnRef = useRef(false);
  const slotWhere = useRef<number | null>(null); // the slot the next new file goes in (the Open into… answer)
  const [slotAsk, setSlotAsk] = useState<{ name: string; done: (slot: number | null) => void } | null>(null);
  /** The editor holding doc `id` right now (the focused one or another pane), or null when it's put away. */
  const liveView = (id: number) => (id === activeRef.current ? viewRef.current : panes.current.get(id)?.view ?? null);
  const liveState = (id: number) => liveView(id)?.state ?? docsRef.current.find((d) => d.id === id)?.state ?? null;
  /** Version history: an edit to doc `id` goes to its crash journal (src/editor/version-history.ts; nothing when the setting is off). */
  const journal = (id: number, tr: Transaction) => historyManager.recordTransaction(id, tr, () => liveState(id)?.doc ?? null, () => {
    const m = docsRef.current.find((d) => d.id === id)?.meta;
    return { name: m?.name || 'Untitled', path: m?.path };
  });
  const [tick, setTick] = useState(0);
  const [docVersion, setDocVersion] = useState(0);
  const [showOutline, setShowOutline] = useState(() => localStorage.getItem('falcon.outline') !== 'off');
  const [depth, setDepth] = useState(() => Number(localStorage.getItem('falcon.depth')) || 3);
  const depthRef = useRef(depth);
  depthRef.current = depth;
  // split files: each file's outline has its own 1-4, starting from the usual depth (setting that resets them all)
  const [paneDepth, setPaneDepth] = useState<Record<number, number>>({});
  useEffect(() => setPaneDepth({}), [depth]);
  const [zoom, setZoom] = useState(() => Number(localStorage.getItem('falcon.zoom')) || 1);
  const [speechMin, setSpeechMin] = useState(() => Number(localStorage.getItem('falcon.speech')) || 8);
  const [docs, setDocs] = useState<OpenDoc[]>(() => [{ id: 1, meta: { name: 'Untitled' }, dirty: false, state: null, scroll: 0 }]);
  const [activeId, setActiveId] = useState(1);
  const activeRef = useRef(1);
  // Functions in here read docsRef.current, never `docs`: every function made in one render shares that render's
  // variables, so one reading `docs` made each kept hook (an effect last re-run at an open) hold that render's tab list,
  // closed files' documents and all, until the next open (tests/close-frees.test.ts)
  const docsRef = useRef(docs);
  docsRef.current = docs;
  const active = docs.find((d) => d.id === activeId) ?? docs[0];
  const meta = active.meta, dirty = active.dirty;
  // the open file on disk: the pill at the bottom right, like CardMirror's
  const { disk, settle, busy: diskBusy } = useDisk(active.id, meta.path);
  const [diskAsk, setDiskAsk] = useState(0); // Save on a file that changed on disk asks first
  // the one open doc that Send to speech sends to; null until the first send or the Speech doc button
  const [speechId, setSpeechId] = useState<number | null>(null);
  const speechRef = useRef(speechId);
  speechRef.current = speechId;
  const otherSpeech = useRef<string | null>(null); // the speech doc's name, when another window holds it
  const sentAway = useRef(new Map<string, () => string | undefined>()); // Undo for sends from other windows
  const nextSent = useRef(1);
  const [findOpen, setFindOpen] = useState(false);
  const [homeOpen, setHomeOpen] = useState(() => pref(P.openHome) && !start.slot);
  // the SpeechDrop tabs, one per room (or the lobby), each a row in the rail after the docs; `sdLit` is the one
  // covering the page, as Home does. Home and it never both show. A PDF opened to read is one of these tabs too (`pdf`).
  const [sdTabs, setSdTabs] = useState<{ key: number; info: SdTab; pdf?: PdfFile }[]>([]);
  const [sdLit, setSdLit] = useState<number | null>(null);
  const sdOn = sdLit !== null;
  const sdTabsRef = useRef(sdTabs), sdLitRef = useRef(sdLit), sdOnRef = useRef(sdOn), sdLast = useRef<number | null>(null), sdNext = useRef(0);
  sdTabsRef.current = sdTabs;
  sdLitRef.current = sdLit;
  sdOnRef.current = sdOn;
  useEffect(() => { if (homeOpen) setSdLit(null); }, [homeOpen]);
  // Home covers the outline and the page: once it has faded in, they stop being drawn (each was a window-sized layer
  // the GPU kept, ~34 MB in all). Shown again in the same render that closes Home, so its fade-out shows them.
  const [homeCovers, setHomeCovers] = useState(false);
  useEffect(() => {
    if (!homeOpen) { setHomeCovers(false); return; }
    const t = window.setTimeout(() => setHomeCovers(true), 400);
    return () => window.clearTimeout(t);
  }, [homeOpen]);
  const underHome = homeOpen && homeCovers;
  const showSd = useCallback((key: number) => { sdLast.current = key; setSdLit(key); setHomeOpen(false); }, []);
  const newSd = useCallback(() => {
    const key = sdNext.current++;
    setSdTabs((t) => [...t, { key, info: { room: null, fresh: 0 } }]);
    showSd(key);
  }, [showSd]);
  /** The SpeechDrop tab last shown, else the last one, else a new one. */
  const openSd = useCallback(() => {
    const t = sdTabsRef.current.filter((x) => !x.pdf);
    const key = t.some((x) => x.key === sdLast.current) ? sdLast.current : t.at(-1)?.key;
    if (key === undefined || key === null) newSd(); else showSd(key);
  }, [newSd, showSd]);
  /** A PDF to read, in a tab of its own; Find and zoom keys go to it while it shows (`pageCmd`). */
  const openPdf = useCallback((pdf: PdfFile) => {
    const key = sdNext.current++;
    setSdTabs((t) => [...t, { key, info: { room: null, fresh: 0 }, pdf }]);
    showSd(key);
  }, [showSd]);
  const pageCmd = useRef<PageCmd | null>(null);
  /** Before acting on the open doc: take Home or SpeechDrop off it, so the change is seen. */
  const showEditor = () => { setHomeOpen(false); setSdLit(null); };
  const closeSd = useCallback((key = sdLitRef.current) => {
    if (key === null) return;
    setSdTabs((t) => t.filter((x) => x.key !== key));
    if (sdLitRef.current === key) { setSdLit(null); viewRef.current?.focus(); }
  }, []);
  const sdInfo = useCallback((key: number, info: SdTab) => setSdTabs((t) => t.map((x) => (x.key === key ? { ...x, info } : x))), []);
  /** A room open in another SpeechDrop tab: that tab shows instead, and the lobby that asked closes. */
  const sdElsewhere = useCallback((key: number, code: string) => {
    const o = sdTabsRef.current.find((x) => x.key !== key && x.info.room?.code === code);
    if (!o) return false;
    setSdTabs((t) => t.filter((x) => x.key !== key));
    showSd(o.key);
    return true;
  }, [showSd]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<string | undefined>();
  // Search files (Cmd-K) or Search cards: one box at a time
  const [paletteOpen, setPaletteOpen] = useState<false | 'files' | 'cards'>(false);
  const [ccOpen, setCcOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyInit, setHistoryInit] = useState<{ versionId?: string | null; nameNow?: boolean }>({});
  const openVersionHistory = useCallback((opts?: { versionId?: string | null; nameNow?: boolean }) => {
    setHomeOpen(false);
    setHistoryInit(opts ?? {});
    setHistoryOpen(true);
  }, []);
  const closeHistoryPanel = useCallback(() => { setHistoryOpen(false); setHistoryInit({}); }, []);
  // Cmd-K's Search blocks: the file the command center opens into
  const [ccStart, setCcStart] = useState<FileHit | null>(null);
  const [settingsQuery, setSettingsQuery] = useState<string | undefined>();
  // closing from any path (Esc, shortcut, rail, tour) clears one-shot targets so the next open starts fresh
  const closeSettings = useCallback(() => { setSettingsOpen(false); setSettingsPage(undefined); setSettingsQuery(undefined); }, []);
  const closeCc = useCallback(() => { setCcOpen(false); setCcStart(null); }, []);
  // Tabroom & openCaselist integration state
  const [activeRound, setActiveRoundState] = useState<TabroomRound | null>(getActiveRound);
  const activeRoundRef = useRef(activeRound);
  activeRoundRef.current = activeRound;
  const [stripHidden, setStripHiddenState] = useState<boolean>(getParadigmStripHidden);
  const [debateOpen, setDebateOpen] = useState(false);
  const [debateTab, setDebateTab] = useState<DebateTab>('round');
  const [debateAuth, setDebateAuth] = useState<DebateAuthStatus>({ loggedIn: false });
  const debateLoggedIn = debateAuth.loggedIn;
  const [scoutRequest, setScoutRequest] = useState<{ opponent: string; nonce: number } | null>(null);
  const [activeParadigm, setActiveParadigm] = useState<ParadigmLookupResult | null>(null);
  const [paradigmLoading, setParadigmLoading] = useState(false);
  const [paradigmError, setParadigmError] = useState<string | null>(null);
  const [paradigmNonce, setParadigmNonce] = useState(0);
  const paradigmRefreshRef = useRef(false);

  const updateActiveRound = useCallback((r: TabroomRound | null) => {
    setActiveRoundState(r);
    persistActiveRound(r);
  }, []);
  const updateStripHidden = useCallback((h: boolean) => {
    setStripHiddenState(h);
    persistParadigmStripHidden(h);
  }, []);
  const handleDebateAuthChange = useCallback((status: DebateAuthStatus) => {
    setDebateAuth({
      loggedIn: !!status.loggedIn,
      email: status.email,
      name: status.name,
      userId: status.userId,
      expires: status.expires,
      hasTabroomCookies: status.hasTabroomCookies,
      hasCaselistToken: status.hasCaselistToken,
    });
  }, []);
  useEffect(() => {
    if (!bridge.debate) return;
    void bridge.debate.authStatus().then((r) => {
      if (r.ok) handleDebateAuthChange(r);
    }).catch(() => {});
  }, [handleDebateAuthChange]);
  useEffect(() => {
    const judgeName = activeRound?.judge?.trim() ?? '';
    const judgeId = activeRound?.judgeId ?? undefined;
    if (!activeRound || (!judgeName && !judgeId)) {
      setActiveParadigm(null);
      setParadigmError(null);
      setParadigmLoading(false);
      return;
    }
    if (!bridge.debate) {
      setActiveParadigm(null);
      setParadigmError(null);
      setParadigmLoading(false);
      return;
    }
    let live = true;
    const refresh = paradigmRefreshRef.current;
    paradigmRefreshRef.current = false;
    setParadigmLoading(true);
    setParadigmError(null);
    void bridge.debate.getParadigm({ name: judgeName || undefined, judgeId, refresh }).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setActiveParadigm(null);
        setParadigmError(friendlyDebateError(r.error, r.message));
      } else {
        setActiveParadigm(r.paradigm);
        setParadigmError(null);
      }
    }).catch((e) => {
      if (!live) return;
      setActiveParadigm(null);
      setParadigmError((e as Error).message || 'Could not load judge paradigm.');
    }).finally(() => {
      if (live) setParadigmLoading(false);
    });
    return () => { live = false; };
  }, [activeRound?.judge, activeRound?.judgeId, paradigmNonce]);
  const selectJudgeCandidate = useCallback((c: JudgeCandidate) => {
    const cur = activeRoundRef.current;
    if (!cur) return;
    updateActiveRound({ ...cur, judge: c.name, judgeId: c.id });
  }, [updateActiveRound]);
  const refreshParadigm = useCallback(() => {
    paradigmRefreshRef.current = true;
    setParadigmNonce((n) => n + 1);
  }, []);
  const closeDebate = useCallback(() => setDebateOpen(false), []);
  const onDebateToggle = useCallback(() => { setDebateOpen((o) => { if (!o) showEditor(); return !o; }); }, []);
  const onHideStrip = useCallback(() => updateStripHidden(true), [updateStripHidden]);
  // the open warning dialog, if any: everything else waits for it
  const [ask, setAsk] = useState<Ask | null>(null);
  // Sharing (src/ui/Sharing.tsx), open on its Cards or Live tab; Send Card to… with the label of what it sends (its content waits in sendingRef)
  const [shareTab, setShareTab] = useState<ShareTab | null>(null);
  const [sendLabel, setSendLabel] = useState<string | null>(null);
  const sendingRef = useRef<Fragment | null>(null);
  const collabRef = useRef(false);
  // a live session's doc closing ends it (liveClosed, set once the sessions hook is up)
  const liveClosed = useRef((_id: number) => {});
  collabRef.current = shareTab !== null || sendLabel !== null;
  const [compareWith, setCompareWith] = useState<string | null>(null); // Compare Text is open, Text 1 from this selection
  const [qcAdd, setQcAdd] = useState<AddRequest | null>(null); // Add quick card is open, with what it captured
  const [qcManage, setQcManage] = useState(false); // the quick cards manager is open
  const [speechAsk, setSpeechAsk] = useState(false); // the New speech doc dialog is up
  const [newAsk, setNewAsk] = useState(false); // the + button's New Document menu is open
  const [saveAsName, setSaveAsName] = useState<string | null>(null); // the Save As dialog is up, offering this name
  const askRef = useRef(ask);
  askRef.current = ask;
  const confirmAsk = useCallback((a: Omit<Ask, 'done'>) => new Promise<boolean>((resolve) => {
    askRef.current?.done(false);
    setAsk({ ...a, done: (yes) => { setAsk(null); resolve(yes); } });
  }), []);
  const [recents, setRecents] = useState<Recent[]>(loadRecents);
  const [curItem, setCurItem] = useState(-1); // the outline row to light (see measureRead)
  const findRef = useRef<HTMLInputElement>(null);
  const lastDocs = useRef(new WeakMap<EditorView, PMNode>()); // each editor's doc at its last change
  // each doc as it was last opened or saved: an edit that puts it back the same makes it clean again
  const savedDocs = useRef(new Map<number, PMNode>());
  // the tutorial's sample doc (null when no tour runs), and what was showing before it opened
  const tourDoc = useRef<number | null>(null);
  const tourFrom = useRef<{ id: number; home: boolean; sd: number | null }>({ id: 1, home: false, sd: null });
  const isDirty = (id: number, doc: PMNode, hintIdx = -1) => {
    if (id === tourDoc.current) return false; // nothing saves it, so nothing asks about it
    const saved = savedDocs.current.get(id);
    if (!saved) return true;
    if (saved === doc) return false;
    if (saved.content.size !== doc.content.size || saved.childCount !== doc.childCount) return true;
    if (hintIdx >= 0 && hintIdx < doc.childCount && !saved.child(hintIdx).eq(doc.child(hintIdx))) return true;
    return !saved.eq(doc);
  };

  const patch = useCallback((id: number, p: Partial<OpenDoc>) => setDocs((ds) => ds.map((d) => (d.id === id ? { ...d, ...p } : d))), []);

  const warnedBig = useRef(false);
  const warnBig = () => {
    if (warnedBig.current) return;
    warnedBig.current = true;
    flashRef.current?.(`This file is too big for crash recovery. Save often (${keyLabel('save')}).`);
  };
  const flashRef = useRef<((m: string) => void) | null>(null);
  /** A toast (src/ui/toast.tsx), from one line: its status and second line are worked out from the words. */
  const flash = useCallback((msg: string, action?: ToastAction, o?: ToastOptions) => { flashToast(msg, action, o); }, []);
  flashRef.current = flash;

  /** Back up the active doc and every unsaved one (state is read from refs, so call it after renders). */
  const mounted = useRef(true);
  const backup = useCallback(() => !mounted.current || autosave(docsRef.current.flatMap((d) => {
    if (d.id === tourDoc.current) return []; // the tutorial's sample isn't kept; the doc it covers counts as the open one
    const isActive = d.id === (activeRef.current === tourDoc.current ? tourFrom.current.id : activeRef.current);
    const doc = liveState(d.id)?.doc;
    const speech = d.id === speechRef.current;
    // the speech doc is kept even when saved, so its marker comes back after a crash
    return doc && (isActive || d.dirty || speech) ? [{ meta: d.meta, doc, active: isActive, dirty: d.dirty, speech: speech || undefined }] : [];
  })), []);
  const backupSoon = useRef(() => {});
  const viewChanged = useRef<(v: EditorView, id: number) => void>(() => {});
  const measureRef = useRef(() => {}); // measureRead, for the panes' scroll listeners
  const paneDrag = useRef((_id: number, _e: PointerEvent) => {}); // dragPane, for the panes' name bars
  useEffect(() => {
    const backups = loadBackups(start);
    const first = backups.find((b) => b.active) ?? backups[0];
    const doc = first?.doc;
    // a recovered doc with unsaved changes must ask before closing; the file you last had open, untouched
    // since its save, comes back clean (backups from before the flag guess: anything with text is unsaved)
    const restored: OpenDoc[] = backups.map((b) => ({ id: b === first ? 1 : nextDocId++, meta: b.meta, dirty: b.dirty ?? (b !== first || !!b.doc.textContent.trim()), state: b === first ? null : createState(b.doc), scroll: 0 }));
    restored.forEach((d, i) => { if (!d.dirty) savedDocs.current.set(d.id, backups[i].doc); });
    if (restored.length) {
      setDocs(restored);
      const spoken = backups.findIndex((b) => b.speech);
      if (spoken >= 0) { speechRef.current = restored[spoken].id; setSpeechId(restored[spoken].id); }
    }
    let saveTimer = 0, outlineTimer = 0, warmTimer = 0;
    let lastTickSig = '';
    let lastNumsRef: readonly string[] | null = null;
    const tickSignature = (v: EditorView) => {
      const st = v.state, sel = st.selection;
      const paraIdx = sel.$head.depth >= 1 ? sel.$head.index(0) : -1;
      const brushK = brushKey.getState(st)?.kind ?? '';
      const rd = isReading(st) ? '1' : '0';
      const back = canGoBack(st) ? '1' : '0';
      const fi = findInfo(st);
      const fSig = fi?.query ? `${fi.query}:${fi.matches.length}:${fi.index}:${fi.grouped ? 1 : 0}` : '';
      const nums = outlineNumbers(st);
      const numsChanged = nums !== lastNumsRef;
      lastNumsRef = nums;
      if (numsChanged || !sel.empty) return `${Math.random()}`; // always re-render on range selection or numbering change
      const style = sel.$from.parent.attrs.style as string;
      const ms = st.storedMarks ?? sel.$from.marks();
      let mk = '', sz = '';
      for (let i = 0; i < ms.length; i++) {
        const name = ms[i].type.name;
        mk += name + ',';
        if (name === 'size') sz = String(ms[i].attrs.pt ?? '');
      }
      return `${style}|${mk}|${sz}|${brushK}|${rd}|${back}|${paraIdx}|${fSig}`;
    };
    backupSoon.current = () => { window.clearTimeout(saveTimer); saveTimer = window.setTimeout(() => whenIdle(() => { if (!backup()) warnBig(); }), 800); };
    // an editor changed: `id` is the doc it holds. Only re-render App when toolbar/selection/find/outline-row state actually changed
    viewChanged.current = (v, id) => {
      const focused = v === viewRef.current;
      if (focused) {
        const sig = tickSignature(v);
        if (sig !== lastTickSig) { lastTickSig = sig; setTick((t) => t + 1); }
      }
      if (v.state.doc === lastDocs.current.get(v)) return;
      lastDocs.current.set(v, v.state.doc);
      const hi = v.state.selection.$head.depth >= 1 ? v.state.selection.$head.index(0) : -1;
      const dirty = isDirty(id, v.state.doc, hi);
      setDocs((ds) => (ds.some((d) => d.id === id && d.dirty !== dirty) ? ds.map((d) => (d.id === id ? { ...d, dirty } : d)) : ds));
      // split files each show an outline, so any of them changing refreshes it
      if (focused || panes.current.has(id)) {
        // the outline and word count walk the whole doc: refresh them when typing pauses, not per keystroke
        window.clearTimeout(outlineTimer);
        outlineTimer = window.setTimeout(() => setDocVersion((n) => n + 1), 150);
      }
      backupSoon.current();
      // a file's next Save: compress what changed at the first pause, so the key only has to write it
      window.clearTimeout(warmTimer);
      if (!docsRef.current.find((d) => d.id === id)?.meta.path) return;
      const doc = v.state.doc, stale = () => v.isDestroyed || v.state.doc !== doc;
      warmTimer = window.setTimeout(() => whenIdle(() => { if (!stale()) void import('../docx/export').then((m) => m.warmDocx(doc, stale)).catch(() => {}); }), WARM_MS);
    };
    // the main editor sits empty and hidden while joined files show: a settings redraw there isn't an edit
    const view = createView(mountRef.current!, (v) => { if (v === viewRef.current) viewChanged.current(v, activeRef.current); }, doc,
      (tr, v) => { if (v === viewRef.current) journal(activeRef.current, tr); });
    lastDocs.current.set(view, view.state.doc);
    if (!restored.length) savedDocs.current.set(1, view.state.doc);
    mainView.current = viewRef.current = view;
    if (start.caretEnd) view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc))); // a new speech doc: typing starts under the pocket
    scrollRef.current = mainScroll.current;
    setTick(1);
    mounted.current = true;
    // leaving the page (reload, window closed) with a backup still waiting: write it now, or the last edits are lost
    const flush = () => { window.clearTimeout(saveTimer); backup(); diskCopy.finish(); historyManager.flushAllJournals(); finishSending(); };
    addEventListener('pagehide', flush);
    // a backup still waiting for idle time must not write over storage the next page (or test) starts from
    return () => {
      mounted.current = false; removeEventListener('pagehide', flush); window.clearTimeout(saveTimer); window.clearTimeout(outlineTimer); window.clearTimeout(warmTimer); historyManager.pauseAll(); view.destroy();
      for (const p of panes.current.values()) p.view.destroy();
      panes.current.clear();
    };
  }, []);

  useEffect(() => { document.documentElement.style.setProperty('--zoom', String(zoom)); safeSet('falcon.zoom', String(zoom)); }, [zoom]);
  useEffect(() => { safeSet('falcon.outline', showOutline ? 'on' : 'off'); }, [showOutline]);
  useEffect(() => { safeSet('falcon.depth', String(depth)); }, [depth]);
  useEffect(() => { safeSet('falcon.speech', String(speechMin)); }, [speechMin]);
  useEffect(() => { saveRecents(recents); }, [recents]);
  // the list changed (switch, open, close, saved): refresh the crash-recovery copy once React has settled
  useEffect(() => { if (viewRef.current) whenIdle(() => { backup(); }); }, [docs, activeId, speechId, backup]);
  // a file closed or another one shows: what it held (its old page, the import, the backup's copy) can go
  const shown = useRef('');
  useEffect(() => { const k = `${activeId} ${docsRef.current.length}`; if (k !== shown.current) { shown.current = k; trimSoon(); } }, [docs.length, activeId]);
  // nothing clears the crash-recovery copy on the way out, so with it on these changes come back
  const unsavedFate = () => (pref(P.crashRecovery) ? "They won't be saved to the file, but Falcon brings them back next time it opens." : "They'll be lost.");
  // quitting or closing the window with unsaved docs: the page blocks it, the main process passes
  // the question back here, and Falcon's own dialog asks it
  useEffect(() => bridge.onConfirmClose?.((quit) => {
    if (!pref(P.confirmClose)) { bridge.forceClose?.(quit); return; }
    const names = docsRef.current.filter((d) => d.dirty).map((d) => d.meta.name || 'Untitled');
    const what = quit ? 'Quit' : 'Close';
    void confirmAsk({
      title: `${what} Falcon without saving?`,
      body: `${nameList(names)} ${names.length > 1 ? 'have' : 'has'} unsaved changes. ${unsavedFate()}`,
      ok: `${what} Without Saving`,
    }).then((yes) => { if (yes) bridge.forceClose?.(quit); });
  }), [confirmAsk]);
  // a newer Falcon: the button in the rail shows its download, then installs it and restarts
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const updateRef = useRef(update);
  useEffect(() => bridge.onUpdate?.((u) => {
    if (!u && updateRef.current?.state === 'downloading') flash("The update didn't finish downloading. Try again when you're online.");
    if (u?.state === 'ready' && updateRef.current?.state !== 'ready') flash(`Falcon ${u.version} is ready`, { label: u.manual ? 'Open' : 'Restart', run: () => void installRef.current() }, { id: 'update', duration: Infinity });
    if (u?.state === 'error' && updateRef.current?.state !== 'error') flash(`The update didn't install: ${u.error || 'something went wrong'}`, undefined, { id: 'update' });
    updateRef.current = u;
    setUpdate(u);
  }), [flash]);
  const installUpdate = useCallback(async () => {
    if (!update) return;
    if (!update.manual) { // manual only opens the disk image: nothing restarts
      // the restart closes every window, so the unsaved docs in the others count too
      const names = [...docsRef.current.filter((d) => d.dirty).map((d) => d.meta.name || 'Untitled'), ...(bridge.unsavedElsewhere?.() ?? [])];
      if (!(await confirmAsk({
        title: `Install Falcon ${update.version} and restart?`,
        body: names.length ? `${nameList(names)} ${names.length > 1 ? 'have' : 'has'} unsaved changes. ${unsavedFate()}` : 'Falcon will close and reopen on the new version.',
        ok: names.length ? 'Restart Without Saving' : 'Install and Restart',
      }))) return;
    }
    void bridge.installUpdate?.(update.version);
  }, [confirmAsk, update]);
  const installRef = useRef(installUpdate);
  installRef.current = installUpdate;
  // no update waiting: the same spot in the rail checks now
  const [checking, setChecking] = useState(false);
  const checkUpdate = useCallback(async () => {
    setChecking(true);
    const r = await bridge.checkUpdate!().catch(() => 'failed' as const);
    setChecking(false);
    if (r === 'none') flash('Falcon is up to date');
    else if (r === 'failed') flash("Couldn't check for updates. Try again when you're online.");
  }, [flash]);
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => { if (docsRef.current.some((d) => d.dirty)) { e.preventDefault(); e.returnValue = ''; } };
    addEventListener('beforeunload', onUnload);
    return () => removeEventListener('beforeunload', onUnload);
  }, []);
  const view = viewRef.current;
  // home covers the editor: the editor gives up the keyboard while it shows, and gets it back after
  const hasView = tick > 0;
  useLayoutEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    if (homeOpen || sdOn) (v.dom as HTMLElement).blur(); else v.focus();
  }, [homeOpen, sdOn, hasView]);

  const run = useCallback((cmd: Command) => {
    const v = viewRef.current;
    if (!v) return;
    cmd(v.state, v.dispatch, v);
    v.focus();
  }, []);

  /** Where the page on screen starts: the doc position at the top of the view, for the switcher's previews. */
  const topPos = () => {
    const v = viewRef.current, sc = scrollRef.current;
    if (!v || !sc) return 0;
    const box = sc.getBoundingClientRect(), pm = v.dom.getBoundingClientRect();
    try { return v.posAtCoords({ left: pm.left + 4, top: Math.min(Math.max(box.top + 4, pm.top + 2), pm.bottom - 2) })?.pos ?? 0; } catch { return 0; }
  };
  const tops = useRef(new Map<number, number>());
  // Rebuilding placeholders can change the estimated height above the page. Keep the
  // paragraph at the top in place when returning to exactly the state we stashed.
  const scrollAnchors = useRef(new WeakMap<EditorState, { pos: number; offset: number }>());
  const saveAnchor = (v: EditorView, sc: HTMLElement | null) => {
    scrollAnchors.current.delete(v.state);
    // Read can flow several paragraphs onto one line. Keep the scroll offset for that layout.
    if (sc && sc.scrollTop > 0 && !isReading(v.state)) {
      const top = sc.getBoundingClientRect().top, pos = topChildAt(v, top);
      if (pos !== null && pos < v.state.doc.content.size) {
        const el = v.nodeDOM(pos);
        if (el instanceof Element) scrollAnchors.current.set(v.state, { pos, offset: blockRect(el).top - top });
      }
    }
  };
  const restoreScroll = (v: EditorView, sc: HTMLElement, scroll: number) => {
    const anchor = scrollAnchors.current.get(v.state);
    const el = anchor && v.nodeDOM(anchor.pos);
    sc.scrollTop = anchor && el instanceof Element
      ? sc.scrollTop + blockRect(el).top - sc.getBoundingClientRect().top - anchor.offset
      : scroll;
  };
  /** Leave the find box, which runs the search still waiting on its last letter: on the file it was typed for, before that file goes. */
  const settleFind = () => { if (findRef.current && document.activeElement === findRef.current) findRef.current.blur(); };
  const holdView = (v: EditorView, sc: HTMLElement | null): Held => {
    if (v === viewRef.current) settleFind();
    if (findInfo(v.state)?.query) clearFind(v);
    saveAnchor(v, sc);
    return { state: v.state, scroll: sc?.scrollTop ?? 0 };
  };
  /** Put `state` in the editor as document `id`. The caller has already stashed the outgoing doc. */
  const show = useCallback((id: number, state: EditorState, scroll: number) => {
    const v = viewRef.current!;
    settleFind();
    stopScroll();
    swapState(v, state);
    lastDocs.current.set(v, v.state.doc);
    activeRef.current = id;
    setActiveId(id);
    setDocVersion((n) => n + 1);
    if (scrollRef.current) restoreScroll(v, scrollRef.current, scroll);
    setFindOpen(false); // find state belongs to the outgoing doc
    const backedUp = v.state.doc.content.size <= (bridge.recovery ? DISK_MAX : AUTOSAVE_MAX);
    warnedBig.current = !backedUp; // the open message carries the warning
    if (!keepCover.current) {
      setHomeOpen(false);
      setSdLit(null);
      v.focus();
    }
    setTick((t) => t + 1);
    return backedUp;
  }, []);
  /** The outgoing doc, ready to stash: its state and where it was scrolled to. */
  const stash = () => {
    tops.current.set(activeRef.current, topPos());
    setFindOpen(false);
    return holdView(viewRef.current!, scrollRef.current);
  };

  // ---- joined files: one editor per file, side by side ----
  // Hiding a pane loses its scroll. Adding or dropping a column also
  // rewraps every surviving pane, even when its own DOM is untouched.
  const savePanes = (skip?: Pane) => {
    for (const [id, p] of panes.current) if (p !== skip && !p.el.hasAttribute('data-hide')) {
      saveAnchor(p.view, p.scroll);
      paneTops.current.set(id, p.scroll.scrollTop);
    }
  };
  const restorePanes = () => {
    for (const [id, p] of panes.current) if (!p.el.hasAttribute('data-hide')) {
      restoreScroll(p.view, p.scroll, paneTops.current.get(id) ?? 0);
    }
  };
  /** Full screen pane `id` (null: back to side by side). */
  const setMax = useCallback((id: number | null) => {
    if (id !== null && !panes.current.has(id)) id = null;
    if (maxRef.current === id) return;
    savePanes();
    maxRef.current = id;
    setMaxedState(id);
    splitBox.current?.toggleAttribute('data-max', id !== null);
    for (const [k, p] of panes.current) {
      p.el.toggleAttribute('data-hide', id !== null && k !== id);
      p.el.toggleAttribute('data-max', k === id);
    }
    restorePanes();
    measureRef.current();
  }, []);
  /** Up while Slots rearranges its panes on its own (launch, a closed last file): Home or a SpeechDrop tab left open stays open. */
  const keepCover = useRef(false);
  /** Make pane `id` the one the toolbar, outline, find and keys act on; `take` moves the keyboard into it too. */
  const focusPane = useCallback((id: number, take = true) => {
    const p = panes.current.get(id);
    if (!p) return;
    if (maxRef.current !== null && maxRef.current !== id) setMax(null);
    if (viewRef.current !== p.view) {
      const old = viewRef.current;
      settleFind();
      if (old && !old.isDestroyed && findInfo(old.state)?.query) clearFind(old); // find belongs to the file it searched
      setFindOpen(false);
      stopScroll();
      viewRef.current = p.view;
      scrollRef.current = p.scroll;
      activeRef.current = id;
      setTestView(p.view);
      for (const [k, q] of panes.current) q.el.toggleAttribute('data-on', k === id);
      setActiveId(id);
      setDocVersion((n) => n + 1);
      setTick((t) => t + 1);
    }
    if (keepCover.current) return;
    setHomeOpen(false);
    setSdLit(null);
    if (take) p.view.focus();
  }, []);
  /** Take pane `id` down; returns its doc as it was, to keep. */
  const dropPane = (id: number): Held | null => {
    const p = panes.current.get(id);
    if (!p) return null;
    if (p.el.hasAttribute('data-hide')) setMax(null);
    const held = holdView(p.view, p.scroll);
    if (maxRef.current !== null) setMax(null);
    savePanes(p);
    paneTops.current.delete(id);
    p.view.destroy();
    p.el.remove();
    panes.current.delete(id);
    restorePanes();
    return held;
  };
  /** Take every pane down and hand the keyboard back to the main editor; returns each doc as it was. */
  const releasePanes = () => {
    const held = new Map<number, Held>();
    // Capture every pane before removing one changes the others' widths.
    if (maxRef.current !== null) setMax(null);
    for (const [id, p] of panes.current) held.set(id, holdView(p.view, p.scroll));
    for (const p of panes.current.values()) { p.view.destroy(); p.el.remove(); }
    panes.current.clear();
    paneTops.current.clear();
    delete appRef.current?.dataset.split;
    viewRef.current = mainView.current;
    scrollRef.current = mainScroll.current;
    setTestView(mainView.current);
    setSplitOn(false);
    setFindOpen(false);
    return held;
  };
  /**
   * Show `ids` side by side with `focus` focused, or with `ids` null, `focus` alone in the main editor.
   * Docs leaving an editor keep their state (undo history and scroll) in the tab list. `keepMain` false:
   * the doc in the main editor is being closed, so it isn't kept.
   */
  const arrange = useCallback((ids: number[] | null, focus: number, keepMain = true) => {
    const held = new Map<number, Held>();
    const fromMain = !panes.current.size;
    if (fromMain && keepMain) held.set(activeRef.current, stash());
    const want = new Set(ids ?? []);
    if (!ids) for (const [id, h] of releasePanes()) held.set(id, h);
    else for (const id of [...panes.current.keys()]) if (!want.has(id)) held.set(id, dropPane(id)!);
    const stateOf = (id: number): Held | null => {
      const d = docsRef.current.find((x) => x.id === id);
      return held.get(id) ?? (d?.state ? { state: d.state, scroll: d.scroll } : null);
    };
    const keep = (ds: OpenDoc[], live: Set<number>) => ds.map((d) => (live.has(d.id) ? { ...d, state: null } : held.has(d.id) ? { ...d, ...held.get(d.id)! } : d));
    if (!ids) {
      const s = stateOf(focus)!;
      setDocs((ds) => keep(ds, new Set([focus])));
      show(focus, s.state, s.scroll);
      return;
    }
    const box = splitBox.current!;
    if (fromMain) {
      // the main editor lets go of its doc (it would hold a second, stale copy) and hides
      const m = mainView.current!;
      swapState(m, createState(emptyDoc()));
      lastDocs.current.set(m, m.state.doc);
      appRef.current!.dataset.split = '';
    }
    const adding = ids.some(id => !panes.current.has(id));
    if (adding) {
      if (maxRef.current !== null) setMax(null);
      savePanes();
    }
    ids.forEach((id, i) => {
      let p = panes.current.get(id);
      const s = p ? null : stateOf(id);
      if (!p && s) {
        const el = document.createElement('section'), head = document.createElement('div'), scroll = document.createElement('div'), page = document.createElement('div'), mount = document.createElement('div');
        el.className = 'pane';
        head.className = 'pane-h';
        scroll.className = 'f-scroll';
        page.className = 'page';
        page.append(mount);
        scroll.append(page);
        el.append(head, scroll);
        box.append(el);
        const view = createView(mount, (v) => viewChanged.current(v, id), s.state, (tr) => journal(id, tr));
        lastDocs.current.set(view, view.state.doc);
        // clicking into a pane focuses it; a click in its margin puts the caret in it, as the main page does
        el.addEventListener('focusin', () => { if (activeRef.current !== id) focusPane(id, false); });
        el.addEventListener('mousedown', (e) => { if (e.target === scroll || head.contains(e.target as Node)) { e.preventDefault(); focusPane(id); } });
        head.addEventListener('pointerdown', (e) => paneDrag.current(id, e));
        scroll.addEventListener('scroll', () => { if (scrollRef.current === scroll) measureRef.current(); }, { passive: true });
        p = { view, el, scroll, head };
        panes.current.set(id, p);
        paneTops.current.set(id, s.scroll);
      }
      // in group order; a pane already in place isn't moved (taking it out of the page would lose its scroll)
      if (p && box.children[i] !== p.el) { const top = p.scroll.scrollTop; box.insertBefore(p.el, box.children[i] ?? null); p.scroll.scrollTop = top; }
    });
    // Only measure once all columns have their final width.
    if (adding) restorePanes();
    setDocs((ds) => keep(ds, new Set(panes.current.keys())));
    setSplitOn(true);
    focusPane(panes.current.has(focus) ? focus : panes.current.keys().next().value!);
    setTestView(viewRef.current); // createView points it at the newest pane
  }, [focusPane]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Slots: keep `st` and show each filled slot's top file side by side, `focus` focused. The rail lists files slot by slot. */
  const applySlots = useCallback((st: number[][], focus: number) => {
    slotsRef.current = st;
    setSlotsState(st);
    // grouped by slot, but in the rail's own order within a slot: bringing a file to the top of its stack
    // mustn't move its row out from under the pointer that clicked it
    const slot = new Map(st.flatMap((x, i) => x.map((id) => [id, i] as const)));
    setDocs((ds) => {
      if (ds.length !== slot.size || !ds.every((d) => slot.has(d.id))) return ds;
      const n = [...ds].sort((a, b) => slot.get(a.id)! - slot.get(b.id)!);
      return n.every((d, i) => d === ds[i]) ? ds : n;
    });
    const tops = st.filter((x) => x.length).map((x) => x[0]);
    if (!tops.length) return;
    setGroup(tops);
    arrange(tops, tops.includes(focus) ? focus : tops[0]);
  }, [arrange]);

  const switchTo = useCallback((id: number) => {
    if (id === activeRef.current) { setHomeOpen(false); setSdLit(null); viewRef.current?.focus(); return; }
    // Slots: a file under another one comes to the top of its slot
    const st = slotsRef.current, at = st.findIndex((x) => x.includes(id));
    if (slotsOnRef.current && at >= 0 && st[at][0] !== id) { applySlots(st.map((x, i) => (i === at ? [id, ...x.filter((y) => y !== id)] : x)), id); return; }
    if (panes.current.has(id)) { focusPane(id); return; }
    const target = docsRef.current.find((d) => d.id === id);
    if (!target?.state) return;
    // a joined file shows its group side by side; any other file shows alone (the group stays joined)
    if (groupRef.current?.includes(id)) { arrange(groupRef.current, id); return; }
    if (panes.current.size) { arrange(null, id); return; }
    const out = stash(), cur = activeRef.current;
    setDocs((ds) => ds.map((d) => (d.id === cur ? { ...d, ...out } : d.id === id ? { ...d, state: null } : d)));
    show(id, target.state, target.scroll);
  }, [show, arrange, focusPane, applySlots]);

  /** The window shows an untouched blank Untitled, which a new file takes the place of. */
  const isBlank = useCallback(() => {
    const v = viewRef.current!, cur = docsRef.current.find((d) => d.id === activeRef.current)!;
    return !panes.current.size && !cur.dirty && !cur.meta.path && v.state.doc.childCount <= 1 && !v.state.doc.textContent.trim() && cur.id !== speechRef.current;
  }, []);
  /** An untouched blank Untitled, wherever it is showing. */
  const slotBlank = (id: number) => {
    const d = docsRef.current.find((x) => x.id === id), doc = liveState(id)?.doc;
    return !!d && !!doc && !d.dirty && !d.meta.path && id !== speechRef.current && doc.childCount <= 1 && !doc.textContent.trim();
  };
  /** Slots: open into a slot, asking which when there's a choice (some slot has a file that isn't a blank Untitled).
   *  Asks wait their turn, one dialog at a time. Resolves true once `go` has run, false on Cancel. */
  const askQueue = useRef<{ name: string; go: () => void; settle: (ok: boolean) => void }[]>([]);
  const nextAsk = () => {
    const a = askQueue.current[0];
    if (!a) { setSlotAsk(null); return; }
    const d = docsRef.current;
    if (!slotsOnRef.current || !slotsRef.current.some((x) => x.length) || (d.length === 1 && slotBlank(d[0].id))) { askQueue.current.shift(); a.go(); a.settle(true); nextAsk(); return; }
    setSlotAsk({ name: a.name, done: (slot) => {
      askQueue.current.shift();
      if (slot === null) { a.settle(false); viewRef.current?.focus(); } else { slotWhere.current = slot; a.go(); a.settle(true); }
      nextAsk();
    } });
  };
  const intoSlot = (name: string, go: () => void) => new Promise<boolean>((settle) => {
    askQueue.current.push({ name, go, settle });
    if (askQueue.current.length === 1) nextAsk();
  });
  /** Open files in new windows is on, and this window has its file already. */
  const wantsWindow = useCallback(() => !!bridge.openWindow && pref(P.fileWindows) && !isBlank(), [isBlank]);
  /** A new tab for `doc`, after the current one. An untouched blank Untitled is replaced instead, unless `alongside`. */
  const addDoc = useCallback((doc: PMNode, m: DocMeta, alongside = false) => {
    const cur = docsRef.current.find((d) => d.id === activeRef.current)!;
    // joined files showing: the new one opens alone in the main editor, after the group, which stays joined
    const split = panes.current.size > 0;
    const blank = !alongside && isBlank();
    const id = blank ? cur.id : nextDocId++;
    const fresh: OpenDoc = { id, meta: m, dirty: false, state: null, scroll: 0 };
    savedDocs.current.set(id, doc);
    if (slotsOnRef.current && split) {
      // Slots: the new file goes on top of a slot (the one asked for, else the one you're in) and is the
      // focused file before this returns, as show() leaves it. An untouched blank Untitled, the only file open, makes way for it
      const was = docsRef.current.length === 1 && !alongside && slotBlank(cur.id) ? cur.id : null;
      const home = slotWhere.current ?? Math.max(0, slotsRef.current.findIndex((x) => x.includes(activeRef.current)));
      slotWhere.current = null;
      const st = slotsRef.current.map((x, i) => (i === home ? [id, ...x] : x).filter((y) => y !== was));
      const added = { ...fresh, state: createState(doc) };
      if (was !== null) savedDocs.current.delete(was);
      docsRef.current = [...docsRef.current.filter((d) => d.id !== was), added]; // arrange reads it before the next render
      setDocs((ds) => [...ds.filter((d) => d.id !== was), added]);
      applySlots(st, id);
      const backedUp = doc.content.size <= (bridge.recovery ? DISK_MAX : AUTOSAVE_MAX);
      warnedBig.current = !backedUp;
      setHomeOpen(false);
      setSdLit(null);
      return backedUp;
    }
    if (blank) setDocs((ds) => ds.map((d) => (d.id === id ? fresh : d)));
    else if (split) {
      const held = releasePanes(), g = groupRef.current ?? [];
      setDocs((ds) => {
        const n = ds.map((d) => (held.has(d.id) ? { ...d, ...held.get(d.id)! } : d));
        n.splice(Math.max(...n.map((d, i) => (g.includes(d.id) ? i : -1))) + 1, 0, fresh);
        return n;
      });
    }
    else {
      const out = stash();
      setDocs((ds) => { const i = ds.findIndex((d) => d.id === cur.id); const n = ds.map((d) => (d.id === cur.id ? { ...d, ...out } : d)); n.splice(i + 1, 0, fresh); return n; });
    }
    return show(id, createState(doc), 0);
  }, [show, isBlank, applySlots]); // eslint-disable-line react-hooks/exhaustive-deps

  const dropDoc = useCallback((id: number) => {
    const list = docsRef.current, i = list.findIndex((d) => d.id === id);
    if (i < 0) return;
    historyManager.onClose(id);
    liveClosed.current(id);
    setSpeechId((s) => (s === id ? null : s));
    savedDocs.current.delete(id);
    const rest = list.filter((x) => x.id !== id);
    if (slotsOnRef.current && panes.current.has(id)) {
      // Slots: the next file down that slot shows in its place; an emptied slot goes, the others widen
      const st = slotsRef.current.map((x) => x.filter((y) => y !== id)), at = slotsRef.current.findIndex((x) => x[0] === id);
      dropPane(id);
      if (st.some((x) => x.length)) {
        if (!panes.current.size) { viewRef.current = mainView.current; scrollRef.current = mainScroll.current; }
        setDocs(rest);
        keepCover.current = homeRef.current || sdLitRef.current !== null;
        try { applySlots(st, id === activeRef.current ? (st[at]?.[0] ?? st.find((x) => x.length)![0]) : activeRef.current); }
        finally { keepCover.current = false; }
        return;
      }
      slotsRef.current = [[], [], []]; // the last file: on as for any last file
      releasePanes();
      setGroup(null);
    }
    // a joined file closing: the group shrinks, and comes apart below two
    const g = groupRef.current, left = g?.filter((x) => x !== id) ?? null;
    if (g?.includes(id)) setGroup(left!.length >= 2 ? left : null);
    if (panes.current.has(id)) {
      dropPane(id);
      if (left!.length >= 2) {
        setDocs(rest);
        if (id === activeRef.current) focusPane(left![Math.min(g!.indexOf(id), left!.length - 1)]);
        return;
      }
      // one file left: it goes back to the main editor on its own
      const held = releasePanes(), [only] = left!;
      const h = held.get(only)!;
      setDocs(rest.map((x) => (x.id === only ? { ...x, state: null } : held.has(x.id) ? { ...x, ...held.get(x.id)! } : x)));
      show(only, h.state, h.scroll);
      return;
    }
    if (id !== activeRef.current) { setDocs(rest); return; }
    if (!rest.length) {
      if (pref(P.fileWindows) && bridge.leaveWindow?.()) { // its doc is gone on purpose, so nothing is left to recover
        mounted.current = false;
        clearStorage();
        clearDisk();
        return;
      }
      const nid = nextDocId++, blankDoc = emptyDoc();
      savedDocs.current.set(nid, blankDoc);
      setDocs([{ id: nid, meta: { name: 'Untitled' }, dirty: false, state: null, scroll: 0 }]);
      show(nid, createState(blankDoc), 0);
      setHomeOpen(true);
      return;
    }
    const next = rest[Math.min(i, rest.length - 1)];
    // the next file is joined: its group shows, side by side (the closed file's doc isn't kept)
    const ng = groupRef.current;
    if (ng?.includes(next.id)) { setDocs(rest); arrange(ng, next.id, false); return; }
    setDocs(rest.map((x) => (x.id === next.id ? { ...x, state: null } : x)));
    show(next.id, next.state!, next.scroll);
  }, [show, arrange, focusPane, applySlots]);
  // dragging a file in the rail or the files panel moves it to slot `to`
  const moveDoc = useCallback((id: number, to: number) => {
    setDocs((ds) => {
      const i = ds.findIndex((d) => d.id === id);
      if (i < 0 || i === to) return ds;
      const n = [...ds];
      n.splice(to, 0, ...n.splice(i, 1));
      return n;
    });
    backupSoon.current();
  }, []);
  const closeDoc = useCallback((id: number) => {
    const d = docsRef.current.find((x) => x.id === id);
    if (!d) return;
    if (!d.dirty || !pref(P.confirmClose)) { dropDoc(id); return; }
    const name = d.meta.name || 'Untitled';
    void confirmAsk({ title: `Close ${name} without saving?`, body: 'Your changes will be lost.', ok: 'Close Without Saving' })
      .then((yes) => { if (yes) dropDoc(id); });
  }, [dropDoc, confirmAsk]);

  // ---- the tutorial: it runs in a sample doc of its own, opened beside what you had and closed without a question ----
  const [touring, setTouring] = useState(false);
  const tourGate = useRef<((e: KeyboardEvent) => boolean) | null>(null);
  const startTour = useCallback(() => {
    if (tourDoc.current !== null || !viewRef.current) return;
    setPref(P.tourSeen, true);
    closeSettings(); closeCc(); setPaletteOpen(false); setShareTab(null);
    const launch = (mod: typeof import('./tutorial-steps')) => {
      if (tourDoc.current !== null || !viewRef.current) return;
      tourFrom.current = { id: activeRef.current, home: homeRef.current, sd: sdLitRef.current };
      const doc = mod.sampleDoc();
      tourDoc.current = nextDocId; // before addDoc, so the new tab is never unsaved or backed up
      addDoc(doc, { name: mod.SAMPLE.name }, true);
      setTouring(true);
    };
    if (tourStepsMod) launch(tourStepsMod);
    else void Promise.all([loadTourSteps(), Tutorial.preload()]).then(([mod]) => launch(mod));
  }, [addDoc]);
  const endTour = useCallback(() => {
    const id = tourDoc.current;
    if (id === null) return;
    setTouring(false);
    closeCc();
    const from = tourFrom.current;
    // back to the doc you had, with its undo history and unsaved state as they were (it was only stashed)
    if (activeRef.current === id && docsRef.current.some((d) => d.id === from.id)) switchTo(from.id);
    else if (activeRef.current === id) { dropDoc(id); tourDoc.current = null; return; }
    setDocs((ds) => ds.filter((d) => d.id !== id));
    savedDocs.current.delete(id);
    tourDoc.current = null;
    if (from.home) setHomeOpen(true);
    if (from.sd !== null && sdTabsRef.current.some((x) => x.key === from.sd)) setSdLit(from.sd);
    backupSoon.current();
  }, [switchTo, dropDoc]);
  // the guide the tour runs in, as an ordinary file: it stays open after the tour, to read at your own pace
  const openGuide = useCallback(() => {
    closeSettings();
    void loadTourSteps().then((mod) => addDoc(mod.sampleDoc(), { name: 'Falcon guide' }, true));
  }, [addDoc, closeSettings]);
  const tourCtx = useMemo<TourCtx>(() => ({
    view: () => (activeRef.current === tourDoc.current ? viewRef.current : null),
    ccOpen: () => ccRef.current,
    closeCc,
    depth: () => depthRef.current,
    setDepth,
    openSettings: (page) => { setSettingsPage(page); setSettingsQuery(undefined); setSettingsOpen(true); },
    closeSettings,
  }), [closeCc, closeSettings]);
  // the tour only acts on its sample: anything that puts another doc in front of it ends the tour
  useEffect(() => { if (touring && activeId !== tourDoc.current) endTour(); }, [touring, activeId, endTour]);
  const ready = tick > 0;
  // the first run starts it by itself, once the falcon has landed on Home (Falcon on launch)
  useEffect(() => {
    if (!ready || !autoTour.current) return;
    const wait = window.setInterval(() => { if (!document.querySelector('.falcon-flight')) { clearInterval(wait); autoTour.current = false; startTour(); } }, 200);
    return () => clearInterval(wait);
  }, [ready, startTour]);

  /** Join: show these files side by side (in rail order, gathered where the first one sits in the rail). */
  const join = useCallback((ids: number[]) => {
    const order = docsRef.current.map((d) => d.id).filter((x) => ids.includes(x));
    if (order.length < 2) return;
    const max = pref(P.joinMax);
    if (order.length > max) { flash(`You can join up to ${max} files. Change it in Settings > Appearance.`); return; }
    if (viewRef.current && isReading(viewRef.current.state)) { flash('Leave read mode to join files.'); return; }
    setDocs((ds) => {
      const at = ds.findIndex((d) => order.includes(d.id));
      const n = ds.filter((d) => !order.includes(d.id));
      n.splice(at, 0, ...order.map((x) => ds.find((d) => d.id === x)!));
      return n;
    });
    setGroup(order);
    arrange(order, order.includes(activeRef.current) ? activeRef.current : order[0]);
  }, [arrange, flash]);
  /** A pane's X: that file leaves the split (it stays open, just after the group in the rail); below two, the split comes apart. */
  const leave = useCallback((id: number) => {
    const g = groupRef.current;
    if (!g?.includes(id)) return;
    if (viewRef.current && isReading(viewRef.current.state)) { flash('Leave read mode to unjoin files.'); return; }
    const left = g.filter((x) => x !== id), keep = left.length >= 2;
    setDocs((ds) => {
      const n = ds.filter((d) => d.id !== id);
      n.splice(Math.max(...n.map((d, i) => (left.includes(d.id) ? i : -1))) + 1, 0, ds.find((d) => d.id === id)!);
      return n;
    });
    const focus = id === activeRef.current ? left[Math.min(g.indexOf(id), left.length - 1)] : activeRef.current;
    setGroup(keep ? left : null);
    arrange(keep ? left : null, focus);
    backupSoon.current();
  }, [arrange, flash]);
  /** Dragging a pane by its name onto another swaps the two, in the split and in the rail. */
  paneDrag.current = (id, e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.pane-x, .pane-max, .pane-stk')) return;
    const src = panes.current.get(id)?.el, x0 = e.clientX, y0 = e.clientY;
    if (!src) return;
    let on = false, to: number | null = null;
    const move = (m: PointerEvent) => {
      if (!on) {
        if (Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
        on = true;
        src.toggleAttribute('data-drag', true);
        document.documentElement.classList.add('f-dragging');
      }
      m.preventDefault();
      to = null;
      for (const [k, p] of panes.current) {
        const b = p.el.getBoundingClientRect(), hit = k !== id && m.clientX >= b.left && m.clientX < b.right;
        p.el.toggleAttribute('data-drop', hit);
        if (hit) to = k;
      }
    };
    const end = (ok: boolean) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', cancel);
      removeEventListener('keydown', key, true);
      document.documentElement.classList.remove('f-dragging');
      for (const p of panes.current.values()) { p.el.removeAttribute('data-drag'); p.el.removeAttribute('data-drop'); }
      if (ok && to !== null && slotsOnRef.current) { // Slots: the two slots trade places, stacks and all
        const st = [...slotsRef.current], a = st.findIndex((x) => x[0] === id), b = st.findIndex((x) => x[0] === to);
        if (a >= 0 && b >= 0) { [st[a], st[b]] = [st[b], st[a]]; applySlots(st, activeRef.current); }
        return;
      }
      const g = groupRef.current;
      if (!ok || to === null || !g?.includes(id) || !g.includes(to)) return;
      if (viewRef.current && isReading(viewRef.current.state)) { flash('Leave read mode to move files.'); return; }
      const a = g.indexOf(id), b = g.indexOf(to), n = [...g];
      [n[a], n[b]] = [n[b], n[a]];
      // the rail keeps the group's slots, filled in the new order
      setDocs((ds) => { const slot = n.map((x) => ds.find((d) => d.id === x)!); let k = 0; return ds.map((d) => (g.includes(d.id) ? slot[k++] : d)); });
      setGroup(n);
      arrange(n, activeRef.current);
      backupSoon.current();
    };
    const up = () => end(true), cancel = () => end(false);
    const key = (k: KeyboardEvent) => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); end(false); } };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', cancel);
    addEventListener('keydown', key, true);
  };
  /** Shift-click on a file in the rail: it joins the files on screen, or leaves them if it's one of them. */
  const splitWith = useCallback((id: number) => {
    if (slotsOnRef.current) { switchTo(id); return; } // Slots places files by slot, not by Shift-click
    const g = groupRef.current, showing = panes.current.size > 0 && !!g;
    if (showing && g.includes(id)) { leave(id); return; }
    join([...(showing ? g : [activeRef.current]), id]);
    if (panes.current.has(id)) focusPane(id); // the file you brought in is the one you're on
  }, [join, leave, focusPane, switchTo]);
  /** Unjoin: the files go back to one at a time, the focused one staying on screen. */
  const unjoin = useCallback(() => {
    if (viewRef.current && isReading(viewRef.current.state)) { flash('Leave read mode to unjoin files.'); return; }
    setGroup(null);
    if (panes.current.size) arrange(null, activeRef.current);
  }, [arrange, flash]);

  // Ctrl-Tab's order: docs by when you were last on them
  const mru = useRef<number[]>([]);
  useEffect(() => { mru.current = [activeId, ...mru.current.filter((x) => x !== activeId)]; }, [activeId]);
  // the switcher: up while its keys are held (it draws after a moment, so a quick tap just flips to the last doc)
  type Sw = { ids: number[]; sel: number; shown: boolean; mods: Mod[] };
  const [sw, setSwState] = useState<Sw | null>(null);
  const swRef = useRef<Sw | null>(null);
  const swTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const setSw = (s: Sw | null) => { swRef.current = s; setSwState(s); };
  /** Recent docs, one step `dir` from this one; with `mods` held, the switcher stays up until they're let go. */
  const recent = useCallback((dir: 1 | -1, mods: Mod[] = []) => {
    if (sdOnRef.current) { switchTo(activeRef.current); return; } // from the SpeechDrop tab: back to the doc you were in
    const ids = recentOrder(docsRef.current.map((d) => d.id), mru.current, activeRef.current);
    if (ids.length < 2) { bridge.cycleWindow?.(dir); return; } // one doc in this window: on to the next window
    const sel = dir > 0 ? 1 : ids.length - 1;
    if (!mods.length) { switchTo(ids[sel]); return; }
    tops.current.set(activeRef.current, topPos());
    setSw({ ids, sel, shown: false, mods });
    clearTimeout(swTimer.current);
    swTimer.current = setTimeout(() => { if (swRef.current) setSw({ ...swRef.current, shown: true }); }, 150);
  }, [switchTo]);
  const endSw = useCallback((go: boolean, at?: number) => {
    const s = swRef.current;
    if (!s) return;
    clearTimeout(swTimer.current);
    setSw(null);
    const i = at ?? s.sel;
    if (go && s.ids[i] !== undefined && s.ids[i] !== activeRef.current) switchTo(s.ids[i]); else viewRef.current?.focus();
  }, [switchTo]);
  // a doc opened, closed or switched to some other way under the switcher: its list is stale, so it closes
  useEffect(() => { if (swRef.current && swRef.current.ids[0] !== activeId) endSw(false); }, [activeId, endSw]);
  useEffect(() => { if (swRef.current && swRef.current.ids.length !== docsRef.current.length) endSw(false); }, [docs.length, endSw]);
  useEffect(() => {
    const up = (e: KeyboardEvent) => { const s = swRef.current; if (s && !s.mods.some((m) => e[m])) endSw(true); };
    const blur = () => endSw(false);
    addEventListener('keyup', up, true);
    addEventListener('blur', blur);
    return () => { removeEventListener('keyup', up, true); removeEventListener('blur', blur); };
  }, [endSw]);

  // the SpeechDrop tabs (-1 - key; doc ids are positive) come after the docs, as their rows do in the rail
  const cycle = useCallback((dir: 1 | -1) => {
    const ring = [...docsRef.current.map((d) => d.id), ...sdTabsRef.current.map((x) => -1 - x.key)];
    if (ring.length < 2) { bridge.cycleWindow?.(dir); return; }
    const lit = sdLitRef.current;
    const i = ring.indexOf(lit !== null ? -1 - lit : activeRef.current);
    const next = ring[(i + dir + ring.length) % ring.length];
    if (next < 0) showSd(-1 - next); else switchTo(next);
  }, [switchTo, showSd]);

  const openedPath = (p?: string) => (p ? docsRef.current.find((d) => d.meta.path === p) : undefined);
  /** `path` opens in another window: the one that has it, or a new one when Open files in new windows wants that. */
  const elsewhere = useCallback((path?: string, card?: CardSpot) => !!path && !openedPath(path) && !!bridge.openWindow?.({ path, card, alone: wantsWindow() }), [wantsWindow]);
  /** Resolves false only when Slots' Open into… was cancelled. */
  const opened = useCallback((r: Opened, source: DocSource): Promise<boolean> => {
    if ('pdf' in r) { track('doc_opened', { source, pdf: true }); openPdf(r.pdf); flash(`Opened ${r.pdf.name}`); return Promise.resolve(true); }
    setRecents((list) => noteRecent(list, r.doc, r.meta));
    if (elsewhere(r.meta.path)) return Promise.resolve(true);
    const already = openedPath(r.meta.path);
    if (already) { switchTo(already.id); flash(`${r.meta.name} is already open`); return Promise.resolve(true); }
    const go = () => {
      if (source !== 'restore') track('doc_opened', { source }); // reopening last session's files isn't a user action
      if (pref(P.openDepth)) setDepth(pref(P.openDepth));
      const fits = addDoc(r.doc, r.meta);
      if (source !== 'restore' && source !== 'template') decodeNext.current = true; // a file you opened, not last session's or a template's set
      // a file with its tags and cites only in bold (a Google Docs download): offer to style it
      if (fits && source !== 'restore' && wantsVerbatim(r.doc)) {
        // the button styles this file, even if another one is in front by the time it's clicked
        const id = activeRef.current;
        const format = () => { const v = viewRef.current; if (v && activeRef.current === id) autoFormatVerbatim(v.state, v.dispatch); };
        flash(`Opened ${r.meta.name}. It has no Verbatim styles`, { label: 'Auto-Format', run: () => { if (activeRef.current === id) format(); else { switchTo(id); setTimeout(format); } } });
      } else flash(fits ? `Opened ${r.meta.name}` : `Opened ${r.meta.name}. It's too big for crash recovery, so save often (${keyLabel('save')}).`);
      // version history: the opened file's baseline, and edits a crash left in its journal come back as a version
      const openedId = activeRef.current;
      void historyManager.onOpen(openedId, r.doc, r.meta, () => liveState(openedId)?.doc ?? null).then((hit) => {
        if (hit && mounted.current) flash(`Recovered ${hit.appliedSteps} unsaved ${hit.appliedSteps === 1 ? 'edit' : 'edits'} from a crashed session`,
          { label: 'View history', run: () => { if (activeRef.current !== openedId) switchTo(openedId); openVersionHistory({ versionId: hit.version.id }); } });
      });
    };
    // a restore or a template's set of files stacks up without a question each
    if (source === 'restore' || source === 'template') { go(); return Promise.resolve(true); }
    return intoSlot(r.meta.name, go);
  }, [addDoc, switchTo, flash, elsewhere, openPdf, openVersionHistory]); // eslint-disable-line react-hooks/exhaustive-deps
  /** A PDF being read, read into a Falcon document (Verbatim styles) to cut cards from. */
  const pdfReading = useRef(new Set<PdfFile>()); // a second click while it reads makes no second document
  const editPdf = useCallback(async (pdf: PdfFile) => {
    if (pdfReading.current.has(pdf)) return;
    pdfReading.current.add(pdf);
    flash(`Reading ${pdf.name} into a document…`);
    try {
      const doc = await (await import('../pdf/import')).pdfToDoc(pdf.data);
      showEditor();
      void opened({ doc, meta: { name: pdf.name } }, 'dialog');
    } catch (e) { flash(`Couldn't read ${pdf.name} into a document: ${(e as Error).message}`); }
    finally { pdfReading.current.delete(pdf); }
  }, [opened, flash]); // eslint-disable-line react-hooks/exhaustive-deps
  const fileNew = useCallback(() => {
    track('doc_new');
    if (wantsWindow()) bridge.openWindow!({ alone: true }); else void intoSlot('Untitled', () => addDoc(emptyDoc(), { name: 'Untitled' }));
  }, [addDoc, wantsWindow]); // eslint-disable-line react-hooks/exhaustive-deps
  /** New speech doc: a file that opens on a pocket with the speech's name, already marked as the speech doc. */
  const fileNewSpeech = useCallback(() => {
    if (viewRef.current && isReading(viewRef.current.state)) { flash('Leave read mode to make a new speech doc.'); return; }
    setSpeechAsk(true);
  }, [flash]);
  const closeNewSpeech = useCallback(() => setSpeechAsk(false), []);
  const autoSpeechName = useCallback((speech?: string) => {
    const r = activeRoundRef.current;
    if (pref(P.autoNameSpeech) && r) {
      return formatSpeechDocName(r, { speech, template: pref(P.speechNameTemplate) });
    }
    return 'Speech';
  }, []);

  const uniqueDocName = (base: string, excludeId?: number) => {
    const names = new Set(docsRef.current.filter((d) => d.id !== excludeId).map((d) => d.meta.name));
    let candidate = base || 'Speech';
    for (let n = 2; names.has(candidate); n++) candidate = `${base} ${n}`;
    return candidate;
  };

  const makeSpeech = useCallback((speech: string) => {
    setSpeechAsk(false);
    track('doc_new', { speech: true });
    const p = (style: string, text = '') => schema.node('paragraph', { style }, text ? schema.text(text) : undefined);
    const doc = schema.node('doc', null, speech ? [p('pocket', speech), p('normal')] : [p('normal')]);
    const name = pref(P.autoNameSpeech) && activeRoundRef.current
      ? uniqueDocName(autoSpeechName(speech || undefined))
      : speechFileName(speech);
    if (wantsWindow()) {
      const b = [{ meta: { name }, doc, active: true, dirty: false, speech: true }];
      bridge.openWindow!({ alone: true, backup: packList(b, b), speech: name, caretEnd: true });
      return;
    }
    addDoc(doc, { name });
    const v = viewRef.current!;
    v.dispatch(v.state.tr.setSelection(TextSelection.atEnd(v.state.doc))); // typing starts under the pocket
    speechRef.current = activeRef.current;
    setSpeechId(activeRef.current);
  }, [addDoc, wantsWindow, autoSpeechName]);
  const fileOpen = useCallback(async () => {
    try {
      const r = await openDocument();
      if (r) opened(r, 'dialog');
    } catch (e) { flash(`Couldn't open: ${(e as Error).message}`); }
  }, [opened, flash]);
  /** Opening `path` failed (moved, deleted): say so, and stop listing it in the recents. */
  const openFailed = useCallback((name: string, path: string, e: unknown) => {
    setRecents((list) => list.filter((r) => r.path !== path));
    flash(`Couldn't open ${name}: ${(e as Error).message}`);
  }, [flash]);
  // recents saved before they kept a preview: read each once, the first time Home shows it
  const peeked = useRef(new Set<string>());
  const peekRecent = useCallback(async (r: Recent) => {
    if (!r.path || !bridge.openPath || peeked.current.has(r.path)) return;
    peeked.current.add(r.path);
    try {
      const preview = peekHtml((await openPath(r.path)).doc);
      setRecents((list) => list.map((x) => (x.path === r.path ? { ...x, preview } : x)));
    } catch { /* moved or deleted: the page shows its name, and opening it says why */ }
  }, []);
  const openRecent = useCallback(async (r: Recent) => {
    const already = openedPath(r.path) ?? (!r.path ? docsRef.current.find((d) => !d.meta.path && d.meta.name === r.name) : undefined);
    if (already) { switchTo(already.id); return; }
    if (!r.path || !bridge.openPath) { void fileOpen(); return; }
    try { if (!elsewhere(r.path)) opened(await openPath(r.path), 'recent'); }
    catch (e) { openFailed(r.name, r.path, e); }
  }, [opened, fileOpen, switchTo, openFailed, elsewhere]);
  // Cmd-K: an open doc switches to it; anything else opens by path (indexed folders and recents are allowed)
  const openHit = useCallback(async (h: FileHit): Promise<boolean> => {
    showEditor();
    if (h.docId !== undefined && docsRef.current.some((d) => d.id === h.docId)) { switchTo(h.docId); return true; }
    const already = openedPath(h.path);
    if (already) { switchTo(already.id); return true; }
    if (!h.path || !bridge.openPath) { void fileOpen(); return false; }
    try { return elsewhere(h.path) || await opened(await openPath(h.path), 'search'); } // false: Open into… cancelled, so no jump
    catch (e) { openFailed(h.name, h.path, e); return false; }
  }, [opened, fileOpen, switchTo, openFailed, elsewhere]);
  /** Search blocks reads a file that's open (with its unsaved edits) or, on the desktop, any file by its path. */
  const openId = (h: FileHit) => (h.docId !== undefined && docsRef.current.some((d) => d.id === h.docId) ? h.docId : openedPath(h.path)?.id);
  const blocksReadable = (h: FileHit) => openId(h) !== undefined || (!!h.path && !!bridge.openPath);
  const blocksDoc = async (h: FileHit): Promise<PMNode | null> => {
    const id = openId(h);
    if (id !== undefined) return liveState(id)?.doc ?? null;
    return h.path ? (await openPath(h.path)).doc : null;
  };
  /** Put the caret on a card in the file on screen. */
  const gotoCard = useCallback((c: CardSpot) => {
    const v = viewRef.current!;
    const pos = findCard(v.state.doc, c.tag, c.ordinal);
    if (pos === null) { flash(`Couldn't find “${c.tag}” in ${c.file}. It may have changed since it was indexed.`); return; }
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos + 1)));
    (v.dom as HTMLElement).focus({ preventScroll: true });
    requestAnimationFrame(() => scrollToPos(v, pos)); // once the page has laid the new file out
  }, [flash]);
  // Search cards: Enter opens the card's file at the card; Mod-Enter puts a copy of the card into the open document
  const pickCard = useCallback(async (h: CardHit, insert: boolean) => {
    const open = openedPath(h.path);
    if (insert) {
      if (viewRef.current && isReading(viewRef.current.state)) return;
      showEditor();
      const into = activeRef.current;
      let doc: PMNode | undefined;
      try { doc = open ? liveState(open.id)?.doc : (await openPath(h.path)).doc; }
      catch (e) { flash(`Couldn't open ${h.file}: ${(e as Error).message}`); return; }
      const pos = doc ? findCard(doc, h.tag, h.ordinal, true) : null; // a copy has to be the right card, not just the right spot
      const content = doc && pos !== null ? cardContent(doc, pos) : null;
      const v = viewRef.current;
      if (activeRef.current !== into) { flash('Switched documents while the card loaded. Try again.'); return; }
      if (!content || !v) { flash(`Couldn't find “${h.tag}” in ${h.file}. It may have changed since it was indexed.`); return; }
      v.dispatch(insertIntoSpeech(v.state, content).scrollIntoView());
      v.focus();
      return;
    }
    const spot = { tag: h.tag, ordinal: h.ordinal, file: h.file };
    if (elsewhere(h.path, spot)) return; // that window goes to the card
    if (!(await openHit({ key: `c:${h.path}`, name: h.file, folder: '', path: h.path, kind: 'file', when: 0 }))) return; // openHit said why
    gotoCard(spot); // it shows the file now
  }, [openHit, flash, elsewhere, gotoCard]);
  /**
   * Write the active doc. As-Is is the document itself, so the open file takes its new name and path;
   * Send, Read and Marked docs are copies and the open file stays as it was.
   */
  const savingDocsRef = useRef(new Set<number>());
  const pendingSaveRef = useRef(new Set<number>());
  const writeDoc = useCallback(async (meta: DocMeta, mode: SaveMode, as: boolean, id = activeRef.current, overwrite = false) => {
    if (savingDocsRef.current.has(id)) {
      if (mode === 'asis' && !as) pendingSaveRef.current.add(id);
      else flash('Still saving…');
      return;
    }
    const saved = liveState(id)?.doc;
    if (!saved) { flash('That file closed, so nothing was saved.'); return; }
    const out = docForMode(saved, mode);
    if (!out) { flash(mode === 'marked' ? 'No marked cards: mark one with red text first' : 'Nothing to save'); return; }
    // someone else changed the file since: ask whose changes to keep instead of saving over theirs
    const inPlace = mode === 'asis' && !as && !!meta.path;
    if (inPlace && !overwrite && diskRef.current?.changedAt && diskRef.current.path === meta.path) { setDiskAsk((n) => n + 1); return; }
    savingDocsRef.current.add(id);
    let savedOk = false;
    let nextMeta: DocMeta | null = null;
    // Save As (As-Is) can overwrite the open file's own path; settle it under diskBusy so useDisk doesn't flag our own write
    const trackDisk = mode === 'asis';
    if (trackDisk) diskBusy.current++;
    try {
      const m = await saveDocument(out, meta, as);
      if (trackDisk && m?.path) await settle(id, m.path);
      if (!m) return;
      savedOk = true;
      track('doc_saved', { mode, save_as: as });
      // another tab on this file would overwrite it on Save: close it if clean, else keep its edits but unbind it.
      // dropDoc sets the tab list from a snapshot, so this runs before patch(id) below or it would undo the new path
      for (const o of docsRef.current) {
        if (o.id === id || !m.path || o.meta.path !== m.path) continue;
        if (o.dirty) patch(o.id, { meta: { name: o.meta.name } }); else dropDoc(o.id);
      }
      if (mode !== 'asis') { flash(`Saved ${MODE_NAME[mode]} ${m.name}`); return; }
      nextMeta = m;
      // typing during the save keeps the doc marked unsaved
      const now = liveState(id)?.doc;
      savedDocs.current.set(id, saved);
      patch(id, { meta: m, dirty: !!now && isDirty(id, now) });
      setRecents((list) => noteRecent(list, saved, m));
      historyManager.onSave(id, () => liveState(id)?.doc ?? saved, m); // the doc when the snapshot is taken: edits typed since stay in line with the journal
      flash(`Saved ${m.name}`);
    } catch (e) { flash(`Couldn't save: ${(e as Error).message}`); }
    finally {
      if (trackDisk) diskBusy.current--;
      savingDocsRef.current.delete(id);
      const queued = pendingSaveRef.current.delete(id);
      if (queued && savedOk) {
        const d = docsRef.current.find((x) => x.id === id);
        if (d) void writeDoc(nextMeta ?? d.meta, 'asis', false, id);
      }
    }
  }, [patch, flash, dropDoc, settle, diskBusy]);
  const diskRef = useRef(disk);
  diskRef.current = disk;
  /** Keep their changes: the file as it is on disk replaces what's open, as one step Undo can take back. */
  const diskTheirs = useCallback(async () => {
    const id = activeRef.current, d = docsRef.current.find((x) => x.id === id), v = liveView(id);
    if (!d?.meta.path || !v) return;
    diskBusy.current++;
    try {
      const r = await openPath(d.meta.path);
      const cur = docsRef.current.find((x) => x.id === id);
      if (!cur || cur.meta.path !== d.meta.path) return;
      const now = liveView(id);
      if (now && !now.isDestroyed) {
        now.dispatch(closeHistory(now.state.tr).replaceWith(0, now.state.doc.content.size, r.doc.content).setMeta(READ_ALLOW_META, true).scrollIntoView()); // its own undo step
        savedDocs.current.set(id, now.state.doc);
        patch(id, { dirty: false });
        await settle(id, d.meta.path);
        if (id === activeRef.current && !now.isDestroyed) now.focus(); // so Undo brings yours straight back
      } else if (cur.state) {
        // switched away while loading: update the stashed tab without touching whatever is on screen now
        const next = cur.state.apply(closeHistory(cur.state.tr).replaceWith(0, cur.state.doc.content.size, r.doc.content).setMeta(READ_ALLOW_META, true));
        savedDocs.current.set(id, next.doc);
        patch(id, { state: next, dirty: false });
        await settle(id, d.meta.path);
      } else return;
      flash(`Loaded ${d.meta.name} as it is on disk`);
    } catch (e) { flash(`Couldn't load it from disk: ${(e as Error).message}`); }
    finally { diskBusy.current--; }
  }, [patch, flash, settle, diskBusy]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Keep both: your version goes beside the original as a conflicted copy, and this tab carries on in it. */
  const diskBoth = useCallback(async () => {
    const id = activeRef.current, d = docsRef.current.find((x) => x.id === id), doc = liveState(id)?.doc;
    if (!d?.meta.path || !doc || !bridge.saveCopyBeside) return;
    try {
      const data = await (await import('../docx/export')).docToDocx(doc);
      const r = await bridge.saveCopyBeside({ path: d.meta.path, data });
      const m = { name: r.name.replace(/\.docx$/i, ''), path: r.path };
      savedDocs.current.set(id, doc);
      patch(id, { meta: m, dirty: !!liveState(id) && isDirty(id, liveState(id)!.doc) });
      setRecents((list) => noteRecent(list, doc, m));
      await settle(id, r.path, d.meta.path);
      liveView(id)?.focus();
      flash(`Saved your version as ${m.name}. ${d.meta.name} keeps their changes.`);
    } catch (e) { flash(`Couldn't save a copy: ${(e as Error).message}`); }
  }, [patch, flash, settle]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Save writes the open file; Save As opens the dialog, which calls `saveCopy`. A file opening meanwhile can change the active doc, so the dialog keeps the one it was opened on. */
  const saveAsDoc = useRef(0);
  const fileSave = useCallback(async (as = false) => {
    const d = docsRef.current.find((x) => x.id === activeRef.current)!;
    if (d.id === tourDoc.current) { flash("The tutorial's sample isn't saved anywhere"); return; } // never written anywhere
    if (as) { saveAsDoc.current = d.id; setSaveAsName(!d.meta.path && (d.meta.name || 'Untitled') === 'Untitled' ? newFileName() : d.meta.name); return; }
    await writeDoc(d.meta, 'asis', false);
  }, [writeDoc]);
  const saveCopy = (mode: SaveMode, name: string) => {
    setSaveAsName(null);
    const prefix = mode !== 'asis' && pref(P.savePrefix) ? pref(MODE_PREFIX[mode]) : '';
    void writeDoc({ name: copyName(mode, name, prefix) }, mode, true, saveAsDoc.current);
  };
  const closeSaveAs = useCallback(() => setSaveAsName(null), []);

  const closeCompare = useCallback(() => { setCompareWith(null); viewRef.current?.focus(); }, []);
  const readSelection = useCallback(() => (viewRef.current ? selectionText(viewRef.current.state) : ''), []);
  // quick cards: Add (from the Card menu or its key), Manage, and a write storage refused
  useEffect(() => {
    const add = (e: Event) => setQcAdd((e as CustomEvent<AddRequest>).detail);
    const manage = () => setQcManage(true);
    const failed = (e: Event) => flashRef.current?.((e as CustomEvent<string>).detail);
    addEventListener(QC_ADD_EVENT, add); addEventListener(QC_MANAGE_EVENT, manage); addEventListener(QC_ERROR_EVENT, failed);
    return () => { removeEventListener(QC_ADD_EVENT, add); removeEventListener(QC_MANAGE_EVENT, manage); removeEventListener(QC_ERROR_EVENT, failed); };
  }, []);
  const closeQcAdd = useCallback(() => setQcAdd(null), []);
  const closeQcManage = useCallback(() => setQcManage(false), []);
  useEffect(() => {
    const on = (e: Event) => setCompareWith((e as CustomEvent<string>).detail);
    addEventListener(COMPARE_EVENT, on);
    return () => removeEventListener(COMPARE_EVENT, on);
  }, []);
  const openFind = useCallback(() => { showEditor(); setFindOpen(true); setTimeout(() => { findRef.current?.focus(); findRef.current?.select(); }, 0); }, []);
  const getScroller = useCallback(() => scrollRef.current, []);
  const { zoomTo, zoomBy, zoomWheel } = useSmoothZoom(zoom, setZoom, getScroller);

  const openBytesAsDoc = useCallback(async (bytes: Uint8Array, filename: string) => {
    const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!/\.docx$/i.test(filename) || !isZip) {
      flash(`"${filename}" is not a .docx file and can't open in the editor.`);
      return;
    }
    const { docxToDoc } = await import('../docx/import');
    const doc = await docxToDoc(bytes);
    const cleanName = filename.replace(/\.docx$/i, '') || 'Caselist Document';
    showEditor();
    if (pref(P.openDepth)) setDepth(pref(P.openDepth));
    if (addDoc(doc, { name: cleanName })) flash(`Opened ${cleanName}`);
    else flash(`Opened ${cleanName}. It's too big for crash recovery, so save often (${keyLabel('save')}).`);
    const openedId = activeRef.current;
    void historyManager.onOpen(openedId, doc, { name: cleanName }, () => liveState(openedId)?.doc ?? null);
  }, [addDoc, flash]);

  const createNamedSpeechDoc = useCallback((speech?: string) => {
    const r = activeRoundRef.current;
    const sp = speech ?? (r ? defaultSpeechForSide(r.side) : undefined);
    const name = uniqueDocName(autoSpeechName(sp));
    showEditor();
    addDoc(emptyDoc(), { name });
    const id = activeRef.current;
    speechRef.current = id;
    setSpeechId(id);
    flash(`Created speech doc: ${name}`);
  }, [addDoc, autoSpeechName, flash]);

  const renameSpeechDoc = useCallback((speech?: string) => {
    const r = activeRoundRef.current;
    const sp = speech ?? (r ? defaultSpeechForSide(r.side) : undefined);
    const targetId = speechRef.current ?? activeRef.current;
    const targetDoc = docsRef.current.find((d) => d.id === targetId);
    if (!targetDoc) return;
    const name = uniqueDocName(autoSpeechName(sp), targetId);
    patch(targetId, { meta: { ...targetDoc.meta, name } });
    flash(`Renamed to ${name}`);
  }, [autoSpeechName, patch, flash]);

  const openDocSnapshot = useCallback((docId: number): PMNode | null => liveState(docId)?.doc ?? null, []);

  const openDebate = useCallback((tab?: DebateTab) => {
    if (tab) setDebateTab(tab);
    showEditor();
    setDebateOpen(true);
  }, []);

  const scoutOpponent = useCallback((opponent: string) => {
    setDebateTab('scout');
    showEditor();
    setDebateOpen(true);
    setScoutRequest({ opponent, nonce: Date.now() });
  }, []);

  const toggleParadigmStrip = useCallback(() => {
    if (!activeRoundRef.current) {
      openDebate('round');
      flash('Pick or load a round first to show the Judge Paradigm Strip.');
      return;
    }
    updateStripHidden(!stripHidden);
  }, [openDebate, stripHidden, updateStripHidden, flash]);

  /** Undo a send, only while the doc is still exactly as the send left it, so it can't undo later typing. Says so when it can't. */
  const takeBack = useCallback((id: number, sent: Mark, name: string): string | undefined => {
    const on = liveView(id);
    const now = on?.state ?? docsRef.current.find((d) => d.id === id)?.state;
    if (!now) return undefined;
    if (leftSince(now, sent)) return `The live session on ${name} has ended, so the card stays. Delete it there if you don't want it.`;
    if (!untouched(now, sent)) return `${name} has changed since. Undo it there with ${keyText('Mod-z')}.`;
    undo(now, (t) => { t.setMeta(READ_ALLOW_META, true); if (on) on.dispatch(t); else patch(id, { state: now.apply(t), dirty: true }); });
    return undefined;
  }, [patch]);
  /** The speech doc is in another window (or, with Open files in new windows, the first send makes it there, behind this one). */
  const sendAway = useCallback(async (sent: { content: Fragment; label: string }) => {
    if (!otherSpeech.current) {
      const speechName = autoSpeechName();
      const b = [{ meta: { name: speechName }, doc: emptyDoc(), active: true, dirty: false, speech: true }];
      bridge.openWindow!({ alone: true, inactive: true, backup: packList(b, b), speech: speechName });
      otherSpeech.current = speechName;
    }
    const a = await bridge.speechAsk!('speech-send', { content: sent.content.toJSON() }).catch(() => ({ ok: false as const, error: 'unreachable', docTitle: '' }));
    if (!a.ok) { flash(a.error === 'doc-readonly' ? `${a.docTitle} is in read mode. Leave it to send.` : "Couldn't reach the speech doc."); return; }
    flash(`Sent “${sent.label}” to ${a.docTitle}`, { label: 'Undo', run: () => { void bridge.speechAsk!('speech-undo', { undo: a.undo }).then((u) => { if (u.note) flash(u.note); }, () => flash("Couldn't reach the speech doc to undo it.")); } }, SENT);
  }, [flash, autoSpeechName]);
  /** Send to speech: copy the selection (or the card or section at the caret) into the speech doc without leaving this file. */
  const sendToSpeech = useCallback(() => {
    const v = viewRef.current;
    if (!v) return;
    if (speechRef.current === activeRef.current) { flash('This is the speech doc. Switch to a file to send from it.'); return; }
    const sent = sendContent(v.state);
    if (!sent) { flash('Nothing to send. Put the caret in a card or select some text.'); return; }
    let target = docsRef.current.find((d) => d.id === speechRef.current);
    if (!target && bridge.speechAsk && (otherSpeech.current || pref(P.fileWindows))) { void sendAway(sent); return; }
    let base = target ? liveState(target.id) : null; // it may be showing beside this file, joined
    if (!target || !base) {
      // the speech doc is made on the first send, beside this file, and stays in the background
      const name = uniqueDocName(autoSpeechName());
      target = { id: nextDocId++, meta: { name }, dirty: false, state: null, scroll: 0 };
      base = createState(emptyDoc());
      const made = target;
      // after this file, or after its group when files are joined, so the group stays together in the rail
      const g = panes.current.size ? groupRef.current ?? [] : [];
      setDocs((ds) => { const i = Math.max(ds.findIndex((d) => d.id === activeRef.current), ...ds.map((d, j) => (g.includes(d.id) ? j : -1))); const n = [...ds]; n.splice(i + 1, 0, made); return n; });
      speechRef.current = made.id;
      setSpeechId(made.id);
    }
    const { id } = target, speechName = target.meta.name || 'Speech';
    const tr = insertIntoSpeech(base, sent.content).setMeta(READ_ALLOW_META, true), shown = liveView(id);
    let next: EditorState;
    if (shown) { shown.dispatch(tr.scrollIntoView()); next = shown.state; } // joined: you see the card land
    else { next = base.apply(tr); patch(id, { state: next, dirty: true }); }
    const mark = markOf(next);
    flash(`Sent “${sent.label}” to ${speechName}`, { label: 'Undo', run: () => { const note = takeBack(id, mark, speechName); if (note) flash(note); } }, SENT);
  }, [flash, sendAway, takeBack, patch, autoSpeechName]);
  /** Send Card to…: what Send to speech would send (the card at the caret, or the selection), to a contact. */
  const openSendCard = useCallback(() => {
    const v = viewRef.current;
    if (!v) return;
    const sent = sendContent(v.state);
    if (!sent) { flash('Nothing to send. Put the caret in a card or select some text.'); return; }
    sendingRef.current = sent.content;
    setSendLabel(sent.label);
  }, [flash]);
  const closeSendCard = useCallback(() => { setSendLabel(null); sendingRef.current = null; viewRef.current?.focus(); }, []);
  /** Send Card to starred recipient: the same card, straight to the one starred in Settings > Sharing (hidden or not). */
  const starSending = useRef(false); // a second press while one is going would send the card twice
  const sendStarred = useCallback(async () => {
    const v = viewRef.current, to = collab.starred(), cs = collab.current();
    if (!v || starSending.current) return;
    if (cs.status !== 'ready') { flash(cs.status === 'unavailable' ? linkLine(cs) : 'Card sharing is still loading. Try again in a moment.'); return; }
    if (!to) { flash('No one is starred. Star a recipient in Settings > Sharing first.'); return; }
    const sent = sendContent(v.state);
    if (!sent) { flash('Nothing to send. Put the caret in a card or select some text.'); return; }
    starSending.current = true;
    const id = flashToast(`Sending to ${to.name}…`);
    try { flash((await collab.send(to, sent.content)).message, undefined, { id }); } finally { starSending.current = false; }
  }, [flash]);
  const sendCardTo = useCallback(async (c: collab.Contact) => {
    const content = sendingRef.current;
    closeSendCard();
    if (!content) return;
    const id = flashToast(`Sending to ${c.name}…`);
    flash((await collab.send(c, content)).message, undefined, { id });
  }, [flash, closeSendCard]);
  const closeSharing = useCallback(() => { setShareTab(null); viewRef.current?.focus(); }, []);
  const live = useLiveSessions({
    active: () => { const d = docsRef.current.find((x) => x.id === activeRef.current); return d ? { id: d.id, name: d.meta.name || 'Untitled' } : null; },
    viewOf: liveView,
    stored: (id) => docsRef.current.find((d) => d.id === id)?.state ?? null,
    setStored: (id, st) => patch(id, { state: st, dirty: isDirty(id, st.doc) }),
    // a joined doc is in no file here yet: it counts as unsaved, so closing it asks first
    openDoc: (doc, docName) => { showEditor(); addDoc(doc, { name: docName }); const id = activeRef.current; savedDocs.current.delete(id); patch(id, { dirty: true }); return id; },
    flash,
    confirm: confirmAsk,
    openPanel: () => setShareTab('live'),
    busy: () => !!locked(),
    // the main editor's scroller, for a joiner's preview to show in while the live doc comes in; null when something else
    // shows there (Home, SpeechDrop, files joined side by side), or something else has their keys and clicks: a dialog (the
    // Sharing one they joined from too) or a field (the preview holds every key and click while it shows)
    previewBox: () => {
      const sc = mainScroll.current, at = document.activeElement;
      const field = at instanceof HTMLElement && !sc?.contains(at) && (at.isContentEditable || at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement || at instanceof HTMLSelectElement);
      return sc?.isConnected && !homeRef.current && !sdOnRef.current && !panes.current.size && scrollRef.current === sc && sc.getBoundingClientRect().width > 0 && !locked() && !field ? sc : null;
    },
  });
  liveClosed.current = live.closed;
  // everything that puts a doc in the editor goes through show(), which bumps docVersion (so does an edit to the doc shown)
  useEffect(() => {
    // the preview was over the editor, which now shows another doc: it has the keys, as when no preview had been there
    if (live.mainChanged() && !homeRef.current && !sdOnRef.current && (!document.activeElement || document.activeElement === document.body)) viewRef.current?.focus();
  }, [docVersion, homeOpen, sdLit, splitOn, group, live.mainChanged]); // eslint-disable-line react-hooks/exhaustive-deps
  // a dialog up over a joiner's preview that no key or click brought (closing the window asks first): the preview goes, so the
  // dialog has their keys and clicks (the preview holds them all while it shows)
  useEffect(() => { if (live.previewing() && locked()) live.dismiss(); });
  /** A card that came in, into the open document below the caret's paragraph; why not, or null. */
  const insertReceived = useCallback((c: collab.Received): string | null => {
    const v = viewRef.current, content = collab.cardFragment(c.content);
    if (!v) return 'Open a document to insert it into.';
    if (!content) return "That card can't go into a document.";
    if (isReading(v.state)) return `${docsRef.current.find((d) => d.id === activeRef.current)?.meta.name || 'This document'} is in read mode. Leave it to insert.`;
    v.dispatch(insertIntoSpeech(v.state, content).scrollIntoView());
    flash(`Inserted “${c.label}”`);
    return null;
  }, [flash]);
  const copyReceived = useCallback(async (c: collab.Received) => {
    const content = collab.cardFragment(c.content);
    return !!content && copySlice(new Slice(content, 0, 0));
  }, []);
  // every window loads card sharing; one per launch holds the relay socket. A card coming in is a toast, never a focus change
  useEffect(() => collab.start(true), []);
  // a card or an invite while Falcon is behind other apps: the Dock or taskbar says so (the rail's Sharing count stays)
  useEffect(() => { const cue = () => bridge.attention?.(); const a = collab.onArrive(cue), b = collab.onInvited(cue); return () => { a(); b(); }; }, []);
  useEffect(() => collab.onArrive((c, who) => {
    flash(`Card from ${collab.fromWho(who, c.claimed)}: “${c.label}”`, { label: 'Show', run: () => { if (locked()) flash(WAITS); else setShareTab('cards'); } });
  }), [flash]); // eslint-disable-line react-hooks/exhaustive-deps
  // Nimbus and other debate apps send cards in over the bridge (electron/editor-bridge.cjs), the way they do
  // into CardMirror: they list the open docs, then insert into one (usually the speech doc) without taking focus
  // the main process stopped waiting for a consent answer: an Allow clicked now would go nowhere
  const consentAsk = useRef<Ask | null>(null);
  useEffect(() => bridge.onBridgeExpired?.(() => { if (askRef.current === consentAsk.current) askRef.current?.done(false); }), []);
  useEffect(() => bridge.onBridge?.(async (kind, p) => {
    const target = (d: OpenDoc) => `falcon-${start.slot ? `${start.slot}-` : ''}${d.id}`;
    const name = typeof p.name === 'string' && p.name ? p.name[0].toUpperCase() + p.name.slice(1) : 'An app';
    if (kind === 'ping') return { hasActiveDoc: !!viewRef.current };
    if (kind === 'docs') return { docs: docsRef.current.map((d) => ({ target: target(d), title: d.meta.name || 'Untitled', focusedWindow: d.id === activeRef.current, isSpeech: d.id === speechRef.current })) };
    // everything after reads or edits a doc, or asks them something: a joiner's preview over the page goes first, as for a key
    if (live.previewing()) live.dismiss();
    if (kind === 'consent') {
      if (askRef.current) return { answer: null }; // another question is up: it asks again next time
      return new Promise((resolve) => {
        const a = {
        title: `Let ${name} send cards to Falcon?`,
        body: `${name} wants to put cards into your open docs, the way it does with CardMirror. You can change this in Settings > General > Linked apps.`,
        ok: 'Allow', done: (yes: boolean) => { setAsk(null); resolve({ answer: yes ? 'allow' : null }); },
        };
        consentAsk.current = a;
        setAsk(a);
      });
    }
    if (kind === 'jump') return { ok: false, error: 'not-found' }; // nothing hands out source tokens yet
    // another window asked for a file this one has: show it
    if (kind === 'shown') {
      const d = openedPath(p.path as string);
      if (d) switchTo(d.id);
      if (p.card) gotoCard(p.card as CardSpot); else if (d) flash(`${d.meta.name} is already open`);
      return { ok: true };
    }
    if (kind === 'speech-undo') {
      const back = sentAway.current.get(String(p.undo));
      return back ? { ok: true, note: back() } : { ok: false };
    }
    const fromWindow = kind === 'speech-send';
    if (kind !== 'insert' && !fromWindow) return { ok: false, error: 'bad-request' };
    const want = typeof p.target === 'string' ? p.target : null;
    // no target: the speech doc, else the doc on screen (CardMirror's fallback is the focused doc)
    const doc = want ? docsRef.current.find((d) => target(d) === want) : docsRef.current.find((d) => d.id === speechRef.current) ?? docsRef.current.find((d) => d.id === activeRef.current);
    if (!doc || (fromWindow && doc.id !== speechRef.current)) return { ok: false, error: 'target-not-found' };
    const shown = liveView(doc.id);
    const base = shown?.state ?? doc.state;
    if (!base) return { ok: false, error: 'no-target-doc' };
    if (isReading(base)) return { ok: false, error: 'doc-readonly', docTitle: doc.meta.name };
    const content = fromWindow ? Fragment.fromJSON(schema, p.content as object[]) : insertContent(p.html, p.text);
    if (!content) return { ok: false, error: 'bad-request' };
    const tr = insertIntoSpeech(base, content);
    let next = base.apply(tr);
    if (shown) { shown.dispatch(fromWindow ? tr.scrollIntoView() : tr); next = shown.state; } else patch(doc.id, { state: next, dirty: true });
    const docName = doc.meta.name || 'Untitled', mark = markOf(next);
    if (fromWindow) {
      const undoId = String(nextSent.current++);
      sentAway.current.set(undoId, () => takeBack(doc.id, mark, docName));
      return { ok: true, docTitle: docName, undo: undoId };
    }
    flash(`${name} sent “${insertLabel(content)}” to ${docName}`, { label: 'Undo', run: () => { const note = takeBack(doc.id, mark, docName); if (note) flash(note); } });
    return { ok: true, docTitle: docName };
  }), [flash, patch, takeBack, switchTo, gotoCard, start.slot]);
  const toggleSpeech = useCallback(() => {
    const here = activeRef.current;
    speechRef.current = speechRef.current === here ? null : here;
    setSpeechId(speechRef.current);
  }, []);

  // ---------- version history ----------
  const getCurrentDoc = useCallback(() => viewRef.current?.state.doc ?? null, []);
  /** A version replaces the open doc as one undo step of its own, so Mod-Z takes back the restore and nothing else. */
  const handleRestoreVersion = useCallback((restoredDoc: PMNode, version: HistoryVersionMeta) => {
    const v = viewRef.current;
    if (!v) return;
    if (isReading(v.state)) { flash('Leave read mode to restore a version.'); return; }
    v.dispatch(closeHistory(v.state.tr));
    const tr = closeHistory(v.state.tr.replaceWith(0, v.state.doc.content.size, restoredDoc.content).setMeta(READ_ALLOW_META, true));
    tr.setSelection(TextSelection.atStart(tr.doc));
    v.dispatch(tr.scrollIntoView());
    v.focus();
    flash(version.name ? `Restored “${version.name}”` : 'Restored previous version');
  }, [flash]);
  const handleCopyVersionToTab = useCallback((copiedDoc: PMNode, label: string) => {
    addDoc(copiedDoc, { name: label }, true);
    flash(`Opened “${label}” in a new tab`);
  }, [addDoc, flash]);

  // the Mac File menu (its shortcuts are labels only: the keys arrive here as usual)
  const menuRef = useRef<(c: string) => void>(() => {});
  // nothing swaps the document out behind Settings or during a read-mode speech
  const locked = () => historyRef.current || tourDoc.current !== null || compareRef.current !== null || qcRef.current || collabRef.current || settingsRef.current || paletteRef.current || ccRef.current || !!askRef.current || saveAsRef.current !== null || speechAskRef.current || newAskRef.current || (!!viewRef.current && isReading(viewRef.current.state));
  menuRef.current = (c) => {
    if (live.previewing()) { live.dismiss(); return; } // a joiner's preview hides the doc: the command only takes it away, as a key does
    if (swRef.current) { endSw(false); return; } // a menu key or click while Ctrl-Tab is held: the switcher closes on the current doc
    if (askRef.current || saveAsRef.current || speechAskRef.current || newAskRef.current || historyRef.current) return; // Version history, or a warning, Save As, New speech doc or New Document is up: it gets answered first
    if (paletteRef.current || ccRef.current) return; // file search or the command center is up: it gets closed first
    if (c === 'settings') { setSettingsOpen(true); return; }
    if (locked() && c !== 'save' && c !== 'saveAs') return;
    if (c === 'new') fileNew(); else if (c === 'newSpeech') fileNewSpeech(); else if (c === 'open') void fileOpen(); else if (c === 'save') void fileSave(false);
    else if (c === 'saveAs') void fileSave(true); else if (c === 'close') { if (sdOnRef.current) closeSd(); else closeDoc(activeRef.current); } else if (c === 'settings') setSettingsOpen(true);
  };
  useEffect(() => bridge.onMenu?.((c) => menuRef.current(c)), []);
  // the Mac menu shows the keys Settings > Keybindings has for its items
  useEffect(() => {
    const send = () => bridge.setMenuKeys?.(Object.fromEntries(['settings', 'new', 'newSpeech', 'open', 'save', 'saveAs', 'close'].map((id) => [id, keyOf(id)])));
    send();
    return onPrefs(send);
  }, []);

  // one pass per doc is plenty; Esc stops it after the cite in flight
  const citePass = useRef<{ stop: boolean } | null>(null);
  const clearedRecents = useRef<Recent[]>([]); // what Home's Clear took, for its Undo
  const reformatAll = async () => {
    const view = viewRef.current;
    if (!view) return;
    if (citePass.current) { flash('Cites are already being reformatted. Esc stops it.'); return; }
    const n = reformatCount(view);
    if (typeof n === 'string') { flash(n); return; }
    if (!n) { flash('No cites in this document.'); return; }
    const yes = await confirmAsk({ title: 'Reformat every cite with AI?', body: `${n} ${n === 1 ? 'cite goes' : 'cites go'} to ${aiService()} one at a time and get rewritten, so this makes ${n} ${n === 1 ? 'request' : 'requests'} on your API key. Each one is its own undo step.`, ok: 'Reformat' });
    if (!yes) return;
    const pass = { stop: false };
    citePass.current = pass;
    let r;
    try { r = await reformatCites(view, { stopped: () => pass.stop, progress: (i, total) => flash(`Reformatting cite ${i + 1} of ${total}. Esc stops.`, undefined, CITES_RUNNING) }); }
    catch (e) { flash(`Couldn't reformat cites: ${(e as Error).message}`, undefined, { id: 'cites' }); return; } // the running line never hangs
    finally { citePass.current = null; }
    const tail = [r.failed && `${r.failed} failed`, r.unmarked && `${r.unmarked} left unmarked`].filter(Boolean).join(', ');
    flash(`${r.stopped ? 'Stopped. ' : ''}${r.done} ${r.done === 1 ? 'cite' : 'cites'} reformatted${tail ? `, ${tail}` : ''}.${r.failed && r.error ? ` ${r.error}` : ''}`, undefined, { id: 'cites', status: r.failed ? 'error' : 'success' });
  };

  const readBlocked = (id: string) => SWAPS.includes(id) || id === 'sendToSpeech' || id === 'searchCards' || id === 'aiCite' || id === 'reformatCites';

  /** The app's own commands, by binding id: its keys and the command center both run them here. */
  const appCommand = useCallback((id: string) => {
    if (sdOnRef.current && pageCmd.current?.(id)) return; // a PDF showing: Find and zoom are its own
    if (viewRef.current && isReading(viewRef.current.state) && readBlocked(id)) return;
    if (id === 'nextDoc' || id === 'prevDoc') cycle(id === 'nextDoc' ? 1 : -1);
    else if (id === 'recentDoc' || id === 'recentDocBack') recent(id === 'recentDoc' ? 1 : -1);
    else if (id === 'save' || id === 'saveAs') void fileSave(id === 'saveAs');
    else if (id === 'find') openFind();
    else if (id === 'open') void fileOpen();
    else if (id === 'new') fileNew();
    else if (id === 'newSpeech') fileNewSpeech();
    else if (id === 'maxPane') { if (panes.current.size > 1) setMax(maxRef.current === null ? activeRef.current : null); else flash('Full screen is for files side by side'); }
    else if (id === 'markSpeech') { toggleSpeech(); flash(speechRef.current === activeRef.current ? `${docsRef.current.find((d) => d.id === activeRef.current)?.meta.name || 'Untitled'} is the speech doc now` : 'No speech doc now'); }
    else if (id === 'close') { if (sdOnRef.current) closeSd(); else closeDoc(activeRef.current); }
    else if (id === 'speechdrop') openSd();
    else if (id === 'aiCite') { if (viewRef.current) void formatCite(viewRef.current, flash); }
    else if (id === 'reformatCites') void reformatAll();
    else if (id.startsWith('aiPreset')) { const n = Number(id.slice(8)); const name = usePreset(n); flash(name ? `Cites now use ${name}.` : `There's no prompt preset ${n}.`); }
    else if (id === 'home') setHomeOpen((h) => !h);
    else if (id === 'settings') { if (settingsRef.current) closeSettings(); else setSettingsOpen(true); }
    else if (id === 'outline') setShowOutline((o) => !o);
    else if (id === 'zoomIn') zoomBy(0.1);
    else if (id === 'zoomOut') zoomBy(-0.1);
    else if (id === 'zoomReset') zoomTo(1);
    else if (id === 'commands') { if (ccRef.current) closeCc(); else setCcOpen(true); }
    else if (id === 'versionHistory') openVersionHistory();
    else if (id === 'searchCards') setPaletteOpen('cards');
    else if (id === 'sendToSpeech') sendToSpeech();
    else if (id === 'sendCard') openSendCard();
    else if (id === 'sendStarred') void sendStarred();
    else if (id === 'collab') setShareTab('cards');
    else if (id === 'live') setShareTab('live');
    else if (id === 'liveStart') void live.start();
    else if (id === 'liveStop') live.stop();
    else if (id === 'tutorial') startTour();
    else if (id === 'guide') openGuide();
  }, [startTour, openGuide, fileSave, fileOpen, fileNew, fileNewSpeech, openFind, closeDoc, cycle, recent, zoomBy, zoomTo, sendToSpeech, openSd, closeSd, openSendCard, sendStarred, live.start, live.stop, openVersionHistory]);

  // app-level shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // the tutorial is up: Esc, its card's keys and the step's own shortcut, nothing else
      if (tourGate.current && !tourGate.current(e)) { e.preventDefault(); e.stopPropagation(); return; }
      // Settings is listening for a new shortcut: every key goes to it
      if (isRecording()) return;
      // the switcher is up: Tab (its keys) and the arrows move, Enter opens, Esc stays put; nothing reaches the page
      const s = swRef.current;
      if (s) {
        e.preventDefault(); e.stopPropagation();
        const hit = pressedId(e, ['recentDoc', 'recentDocBack']), n = s.ids.length;
        const step = hit ? (hit === 'recentDoc' ? 1 : -1) : /^Arrow(Right|Down)$/.test(e.key) ? 1 : /^Arrow(Left|Up)$/.test(e.key) ? -1 : 0;
        if (step) setSw({ ...s, sel: (s.sel + step + n) % n });
        else if (e.key === 'Escape') endSw(false);
        else if (e.key === 'Enter') endSw(true);
        return;
      }
      // a warning is up: its own keys (Tab, Enter, Esc) and nothing else
      if (askRef.current) { if (e.ctrlKey || e.metaKey) e.preventDefault(); return; }
      // Version history is modal: its own fields keep text editing keys, nothing reaches the app
      if (historyRef.current) { if ((e.ctrlKey || e.metaKey) && !/^[acvxz]$/i.test(e.key)) e.preventDefault(); return; }
      // Save As is up: its name field keeps text editing keys, nothing else
      if (saveAsRef.current) { if ((e.ctrlKey || e.metaKey) && !/^[acvxz]$/i.test(e.key)) e.preventDefault(); return; }
      // Add quick card or the quick cards manager is up: its fields and its card editor keep their keys (the editor's
      // formatting keys included); nothing reaches the app (Save, Send to speech...)
      if (qcRef.current) { if ((e.ctrlKey || e.metaKey) && !(e.target as Element | null)?.closest?.('.qcm, .qca') && !/^[acvxz]$/i.test(e.key)) e.preventDefault(); return; }
      // Compare Text is up: text editing keys and its own (Mod-Enter), nothing else
      // (inside the panel its text boxes keep every editing key: word jumps, AltGr characters)
      if (compareRef.current !== null) { if ((e.ctrlKey || e.metaKey) && !(e.target as Element | null)?.closest?.('.cmp') && !/^([acvxz]|Enter)$/i.test(e.key)) e.preventDefault(); return; }
      // Sharing and Send Card to…: their own fields and keys, nothing else
      if (collabRef.current) { if ((e.ctrlKey || e.metaKey) && !/^[acvxz]$/i.test(e.key)) e.preventDefault(); return; }
      // so are New speech doc and New Document (their own Esc and Enter included)
      if (speechAskRef.current || newAskRef.current) { if ((e.ctrlKey || e.metaKey) && !/^[acvxz]$/i.test(e.key)) e.preventDefault(); return; }
      // Send to speech (` unless changed in Settings), so the page can't type that key (AltGr layouts too: their character arrives with Ctrl+Alt held). Boxes with their own text field keep it.
      if (sendPressed(e) && !settingsRef.current && !e.isComposing && !homeRef.current && !sdOnRef.current && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) && !(viewRef.current && isReading(viewRef.current.state))) {
        e.preventDefault(); e.stopPropagation();
        if (!e.repeat) sendToSpeech();
        return;
      }
      // AltGr types characters (it arrives as Ctrl+Alt on Windows: AltGr+ß is "\\"), never shortcuts
      if (e.getModifierState?.('AltGraph') || (!IS_MAC && e.ctrlKey && e.altKey)) return;
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      // Mod-Shift-] and [ also switch documents
      const bracket = mod && e.shiftKey && !e.altKey && (e.code === 'BracketRight' || e.code === 'BracketLeft');
      // Mod-+ (Shift-=) zooms in too, the way every other app does it
      const plus = mod && e.key === '+' && !e.altKey && keyOf('zoomIn') === 'Mod-=';
      const id = bracket ? (e.code === 'BracketRight' ? 'nextDoc' : 'prevDoc') : plus ? 'zoomIn' : pressedId(e, APP_IDS);
      const v = viewRef.current;
      // read mode locks the keyboard: nothing that swaps the document out
      if (id && SWAPS.includes(id) && v && isReading(v.state)) return;
      // Search files opens the palette (or closes it); while it's up, only its own keys get through
      if (id === 'search' || id === 'searchCards') {
        e.preventDefault(); e.stopPropagation();
        const want = id === 'search' ? 'files' : 'cards';
        if (paletteRef.current) setPaletteOpen(paletteRef.current === want ? false : want); else if (!locked()) setPaletteOpen(want);
        return;
      }
      if (paletteRef.current) { if (mod && !/^[acvxz]$/i.test(e.key)) e.preventDefault(); return; }
      // the command center opens over anything but Settings (or closes); while it's up, its box gets the keys
      if (id === 'commands') { e.preventDefault(); e.stopPropagation(); if (ccRef.current) closeCc(); else if (!settingsRef.current) { setHomeOpen(false); setCcOpen(true); } return; }
      if (ccRef.current) { if (mod && !/^[acvxyz]$/i.test(e.key)) e.preventDefault(); return; }
      // Settings is modal: only its own keys (Esc, its shortcut) get through
      // (its text boxes keep copy, cut, paste, select all and undo, like every other box over the page)
      if (settingsRef.current && !(e.key === 'Escape' || id === 'settings')) { if (mod && !(/^[acvxz]$/i.test(e.key) && (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement))) e.preventDefault(); return; }
      // Esc in a filled Settings search clears the search before it closes Settings, and in a half-typed number puts it back
      if (e.key === 'Escape' && settingsRef.current && e.target instanceof HTMLInputElement && ((e.target.closest('.st-search') || e.target.classList.contains('st-find')) && e.target.value || 'draft' in e.target.dataset)) return;
      // a dialog inside Settings (the relay guide) closes itself on Esc, leaving Settings open
      if (e.key === 'Escape' && settingsRef.current && (e.target as Element | null)?.closest?.('[data-own-esc]')) return;
      if (e.key === 'Escape' && settingsRef.current) { e.preventDefault(); e.stopPropagation(); closeSettings(); return; }
      if (e.key === 'Escape' && citePass.current && !citePass.current.stop) { e.preventDefault(); e.stopPropagation(); citePass.current.stop = true; flash('Stopping after this cite…', undefined, CITES_RUNNING); return; }
      if (e.key === 'Escape' && homeRef.current) { e.preventDefault(); e.stopPropagation(); setHomeOpen(false); return; }
      if (!id) return;
      e.preventDefault();
      if (id === 'nextDoc' || id === 'prevDoc') { e.stopPropagation(); if (locked()) return; }
      if (id === 'recentDoc' || id === 'recentDocBack') { e.stopPropagation(); if (!locked() && !e.repeat) recent(id === 'recentDoc' ? 1 : -1, holdMods(keyOf(id))); return; }
      appCommand(id);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [appCommand, sendToSpeech, recent, endSw]);
  const homeRef = useRef(homeOpen);
  homeRef.current = homeOpen;
  const settingsRef = useRef(settingsOpen);
  const saveAsRef = useRef(saveAsName);
  const compareRef = useRef(compareWith);
  compareRef.current = compareWith;
  const qcRef = useRef(false);
  qcRef.current = qcManage || qcAdd !== null;
  saveAsRef.current = saveAsName;
  const speechAskRef = useRef(speechAsk);
  speechAskRef.current = speechAsk;
  const newAskRef = useRef(newAsk);
  newAskRef.current = newAsk;
  settingsRef.current = settingsOpen;
  const paletteRef = useRef(paletteOpen);
  paletteRef.current = paletteOpen;
  const ccRef = useRef(ccOpen);
  ccRef.current = ccOpen;
  const historyRef = useRef(historyOpen);
  historyRef.current = historyOpen;
  useLayoutEffect(() => { if (!settingsOpen && !historyOpen && !ask && saveAsName === null && !speechAsk && !newAsk && !paletteOpen && !ccOpen && !qcManage && !qcAdd && !homeRef.current) viewRef.current?.focus(); }, [settingsOpen, historyOpen, ask, saveAsName, speechAsk, newAsk, paletteOpen, ccOpen, qcManage, qcAdd]);

  // these read viewRef, as `view` read in here would keep a closed pane's editor in every old render (see docsRef)
  const sel = useMemo(() => { const v = viewRef.current; return v ? selectionState(v.state) : null; }, [view, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const outline = useMemo(() => { const v = viewRef.current; return v ? outlineOf(v.state.doc) : NO_ITEMS; }, [view, docVersion]);
  const outlineRef = useRef(outline);
  outlineRef.current = outline;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const split = useMemo(() => { const v = viewRef.current; return v ? readSplit(v.state.doc) : { cards: 0, tags: 0 }; }, [view, docVersion]);
  const words = split.cards + split.tags;
  // each reader reads cards at one speed, and tags, analytics and cites at another (Settings, Speech and timers)
  const r1 = (r: ReadSplit) => clock(readSeconds(r, pref(P.wpm1), pref(P.wpm1Tags))), r2 = (r: ReadSplit) => clock(readSeconds(r, pref(P.wpm2), pref(P.wpm2Tags)));
  const brush = view ? brushKey.getState(view.state)?.kind ?? null : null;

  // The outline marks the block holding the cursor while the cursor is on screen (so an outline click
  // or a click in the page marks what you clicked); scrolled away from it, the outline follows the
  // scroll: the last heading above the reading line.
  const measureRead = useCallback(() => {
    const v = viewRef.current, sc = scrollRef.current;
    if (!v || !sc || v.isDestroyed) return; // a frame queued before its pane closed
    // stores the row index, not the position, so typing within a block doesn't re-render the app
    const mark = (pos: number) => setCurItem(currentItem(outlineRef.current, pos));
    // on the way to a heading (an outline click, a card link): that heading, not each one the page passes
    if (scrollGoal?.view === v) { mark(scrollGoal.pos); return; }
    const box = sc.getBoundingClientRect(), head = v.state.selection.head;
    const caret = hiddenReadSelection(v.state) ? null : v.coordsAtPos(head);
    if (caret && caret.bottom > box.top && caret.top < box.bottom) { mark(head); return; }
    const pm = v.dom.getBoundingClientRect(), top = box.top + 90;
    if (pm.top > top) { mark(0); return; }
    const y = Math.min(top, pm.bottom - 2), at = topChildAt(v, y); // outline rows are top-level paragraphs: which one is enough
    mark(at ?? v.posAtCoords({ left: pm.left + 4, top: y })?.pos ?? v.state.doc.content.size);
  }, []);
  measureRef.current = measureRead;
  useEffect(() => {
    const sc = mainScroll.current!;
    let raf = 0;
    const on = () => { if (scrollRef.current !== sc) return; cancelAnimationFrame(raf); raf = requestAnimationFrame(measureRead); };
    sc.addEventListener('scroll', on, { passive: true });
    return () => { sc.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [measureRead]);
  useEffect(() => { requestAnimationFrame(measureRead); }, [docVersion, zoom, tick, measureRead]);
  const cur = outline.length ? Math.max(0, Math.min(curItem, outline.length - 1)) : -1;

  const jump = useCallback((stale: OutlineItem, index: number) => {
    const v = viewRef.current!;
    const item = outlineOf(v.state.doc)[index] ?? stale;
    // lit now, in this click's render: otherwise that render still lights the old row, and the outline scrolls off to it
    setCurItem(index);
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, item.pos + 1)));
    (v.dom as HTMLElement).focus({ preventScroll: true });
    scrollToPos(v, item.pos);
  }, []);
  const getView = useCallback(() => viewRef.current, []);
  // split files: the outline stacks one section per file, in the split's order. Each pane's items and
  // getView keep their identity until its doc changes, so the other sections don't redraw as you scroll
  const paneViews = useRef(new Map<number, () => EditorView | null>());
  const paneView = (id: number) => { let f = paneViews.current.get(id); if (!f) paneViews.current.set(id, (f = () => liveView(id))); return f; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sections = useMemo((): OutlineSectionData[] | null => {
    if (!splitOn || !group) return null;
    return group.filter((id) => panes.current.has(id)).map((id) => {
      const v = panes.current.get(id)!.view, focused = id === activeId, d = docsRef.current.find((x) => x.id === id);
      const items = outlineOf(v.state.doc), nums = outlineNumbers(v.state);
      return {
        active: id, name: tidy(d?.meta.name || 'Untitled'), focused, items, depth: paneDepth[id] ?? depth,
        // only the file you're in lights a row. `cur` is clamped to `outline`, which catches up when typing pauses,
        // but these items are read now: backspacing away the last heading leaves `cur` one past their end
        cur: focused ? Math.min(cur, items.length - 1) : -1,
        numbers: nums.length ? nums : NO_NUMS, getView: paneView(id),
        onFocus: () => focusPane(id, false),
        onDepth: (n: number) => setPaneDepth((p) => ({ ...p, [id]: n })),
        onJump: (item: OutlineItem, i: number) => { if (activeRef.current !== id) focusPane(id, false); jump(item, i); },
        onPeek: (item: OutlineItem) => { const pv = liveView(id); if (pv) scrollToPos(pv, item.pos); },
      };
    });
  }, [splitOn, group, activeId, docs, cur, depth, paneDepth, docVersion, tick, jump, focusPane]); // tick: numbering changes without a doc change
  // outline search: Up/Down scroll the page to a match without leaving the search box
  const peek = useCallback((item: OutlineItem) => { const v = viewRef.current; if (v) scrollToPos(v, item.pos); }, []);
  // Find and Replace and find-by-position keys live in the editor keymap and ask for the bar here
  useEffect(() => { addEventListener('falcon-find', openFind); return () => removeEventListener('falcon-find', openFind); }, [openFind]);
  // a card link's jump (card-links.ts) scrolls the way an outline click does
  useEffect(() => {
    const go = (e: Event) => { const { view: v, pos } = (e as CustomEvent<{ view: EditorView; pos: number }>).detail; e.preventDefault(); scrollToPos(v, pos); };
    addEventListener('falcon-scroll-to', go);
    return () => removeEventListener('falcon-scroll-to', go);
  }, []);

  const colorButton = (kind: 'highlight' | 'shading') => {
    const v = viewRef.current;
    if (!v) return;
    if (v.state.selection.empty) {
      // nothing selected: arm (or disarm) the paintbrush
      v.dispatch(v.state.tr.setMeta(brushKey, brush === kind ? null : kind));
      v.focus();
    } else run(commandOf(kind));
  };

  const ink = activeColors.highlight === null ? '#00e5ff' : HIGHLIGHTS[activeColors.highlight] ?? activeColors.highlight;
  const reading = view ? isReading(view.state) : false;
  const linkedFrom = view ? canGoBack(view.state) : false;
  const name = meta.name || 'Untitled';
  const docList = useMemo(
    () => docsRef.current.map((d) => ({ id: d.id, name: d.meta.name || 'Untitled', path: d.meta.path, dirty: d.dirty, speech: d.id === speechId })),
    [docs, speechId],
  );

  // ---- settings that act on the app (the rest act through CSS or in the editor) ----
  const [prefTick, setPrefTick] = useState(0);
  useEffect(() => onPrefs(() => setPrefTick((t) => t + 1)), []); // redraw: word-count speeds, recents, the timer
  useEffect(() => { if (!start.slot) track('app_opened'); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const recentLimit = pref(P.recentCount);
  const recentsRef = useRef(recents);
  recentsRef.current = recents;
  const homeRecents = useMemo(() => recents.slice(0, recentLimit), [recents, recentLimit]);
  const homeOpenFile = useCallback(() => void fileOpen(), [fileOpen]);
  const homeOpenRecent = useCallback((r: Recent) => void openRecent(r), [openRecent]);
  const homeClearRecents = useCallback((undo: boolean) => {
    if (!undo) { clearedRecents.current = recentsRef.current; setRecents([]); return; }
    setRecents((cur) => [...cur, ...clearedRecents.current.filter((k) => !cur.some((c) => c.name === k.name && c.path === k.path))]);
  }, []);
  // Opens by path run one at a time: two at once both read the tab list before either adds its tab,
  // and one is lost (or the same file opens twice). Last session's files and OS opens share the queue.
  const pathQueue = useRef(Promise.resolve());
  const queueOpens = useCallback((paths: string[], quiet: boolean, source: DocSource = 'os') => {
    pathQueue.current = pathQueue.current.then(async () => {
      for (const p of paths) {
        if (quiet && openedPath(p)) continue;
        try { if (!elsewhere(p)) opened(await openPathFile(p), quiet ? 'restore' : source); }
        catch (e) { if (!quiet) flash(`Couldn't open ${p.split(/[\\/]/).pop()}: ${(e as Error).message}`); }
      }
    });
  }, [opened, flash, elsewhere]);
  // a template's files, in its order, then back to the first; ones already open stay put, and one that won't open doesn't stop the rest
  const openTemplate = useCallback((t: Template) => {
    pathQueue.current = pathQueue.current.then(async () => {
      showEditor();
      const failed: string[] = [];
      for (const p of t.paths) {
        if (openedPath(p) || elsewhere(p)) continue;
        // drawn before the next step: docsRef only catches up on a render, and switchTo reads it
        try { const r = await openPath(p); flushSync(() => opened(r, 'template')); }
        catch { failed.push(pathName(p)); }
      }
      const first = t.paths.map(openedPath).find(Boolean);
      if (first) switchTo(first.id);
      flash(failed.length ? `${templateName(t)}: couldn't open ${failed.join(', ')}` : `Opened ${templateName(t)}`);
    });
  }, [opened, switchTo, flash]);
  // .docx files dropped on the window: by path on the desktop (so Save goes back to them), from their bytes on the web
  const dropOpen = useCallback((files: File[]) => {
    const bytes = (fs: File[]) => { pathQueue.current = pathQueue.current.then(async () => {
      for (const f of fs) {
        try { await opened(await openBytes(f.name, new Uint8Array(await f.arrayBuffer())), 'drop'); }
        catch (e) { flash(`Couldn't open ${f.name}: ${(e as Error).message}`); }
      }
    }); };
    if (!bridge.openDropped) { bytes(files); return; }
    void bridge.openDropped(files).then((paths) => {
      queueOpens(paths.filter((p): p is string => !!p), false, 'drop');
      bytes(files.filter((_, i) => !paths[i])); // no path on disk (some apps' attachments): its bytes, and Save asks where
    }, (e: unknown) => flash(`Couldn't open: ${(e as Error).message}`));
  }, [queueOpens, opened, flash]);
  const queueRef = useRef(queueOpens);
  queueRef.current = queueOpens;
  // reopen last files: the files open at the last quit, read before the list below is rewritten
  const [lastSession] = useState(() => readJson<string[]>('falcon.session', []));
  const reopened = useRef(false);
  useEffect(() => {
    if (!hasView || reopened.current) return;
    reopened.current = true;
    if ((pref(P.reopen) || start.restore) && bridge.openPath && !start.slot) queueOpens(lastSession, true); // moved or deleted since: skipped
    if (start.path && !start.backup) {
      queueOpens([start.path], false);
      void pathQueue.current.then(() => {
        loadingPath.current = undefined;
        if (start.card && openedPath(start.path)) gotoCard(start.card);
        reportRef.current();
      });
    }
  }, [hasView]); // eslint-disable-line react-hooks/exhaustive-deps
  // files double-clicked in Finder/Explorer (or Open With): open each, or switch to it if it's already open
  useEffect(() => (hasView ? bridge.onOpenPaths?.((ps) => queueRef.current(ps, false)) : undefined), [hasView]);
  // Restore open files keeps every window's files, so the main process gathers them and each page hears the list.
  // The file this window is still reading counts, so it can't be opened a second time meanwhile
  const loadingPath = useRef(start.backup ? undefined : start.path);
  const reportRef = useRef(() => {});
  reportRef.current = () => {
    const paths = docsRef.current.flatMap((d) => (d.meta.path ? [d.meta.path] : []));
    if (!bridge.reportWindow) { safeSet('falcon.session', JSON.stringify(paths)); return; }
    bridge.reportWindow({ paths: loadingPath.current ? [loadingPath.current, ...paths] : paths, speech: docsRef.current.find((d) => d.id === speechId) ? docsRef.current.find((d) => d.id === speechId)!.meta.name || 'Speech' : null, unsaved: docsRef.current.filter((d) => d.dirty).map((d) => d.meta.name || 'Untitled') });
  };
  useEffect(() => { if (hasView) reportRef.current(); }, [docs, speechId, hasView]);
  useEffect(() => bridge.onWindows?.((w) => {
    safeSet('falcon.session', JSON.stringify(w.session));
    otherSpeech.current = w.speech;
    if (w.speech && speechRef.current !== null) { speechRef.current = null; setSpeechId(null); } // marked in another window: there's one speech doc
  }), []);
  // a file opened in another window belongs in this one's recents too, or the next save here writes over it
  useEffect(() => {
    const on = (e: StorageEvent) => { if (e.key === RECENTS_KEY) setRecents(loadRecents()); };
    addEventListener('storage', on);
    return () => removeEventListener('storage', on);
  }, []);
  // Open files in new windows: every doc past the first moves to a window of its own, unsaved edits and all
  const spreading = !!bridge.openWindow && pref(P.fileWindows);
  useEffect(() => {
    if (!spreading || !hasView || docsRef.current.length < 2) return;
    if (panes.current.size) { setGroup(null); arrange(null, activeRef.current); return; } // comes back here once they've come apart
    const moved = new Set<number>();
    for (const d of docsRef.current) {
      const doc = d.id === activeRef.current ? null : liveState(d.id)?.doc;
      if (!doc) continue;
      const speech = d.id === speechRef.current, b = [{ meta: d.meta, doc, active: true, dirty: d.dirty, speech: speech || undefined }];
      bridge.openWindow!({ alone: true, inactive: true, backup: packList(b, b), path: d.meta.path, speech: speech ? d.meta.name || 'Speech' : undefined });
      moved.add(d.id);
      savedDocs.current.delete(d.id);
      if (speech) { speechRef.current = null; setSpeechId(null); }
    }
    setDocs((ds) => ds.filter((d) => !moved.has(d.id)));
  }, [spreading, hasView, docs.length, group]); // eslint-disable-line react-hooks/exhaustive-deps
  // Slots: every open file sits in a slot. addDoc places new files itself; any other file that turns up
  // (a send's new speech doc, a restore) goes under the one you're on. Turning Slots on puts the split's files in slots 1-3 and the rest under the file you're on
  const slotsOn = pref(P.slots) && !spreading;
  slotsOnRef.current = slotsOn;
  useEffect(() => {
    if (!hasView) return;
    if (!slotsOn) {
      if (!slotsRef.current.some((x) => x.length)) return;
      slotsRef.current = [[], [], []];
      setSlotsState(slotsRef.current);
      setGroup(null);
      if (panes.current.size) {
        keepCover.current = homeRef.current || sdLitRef.current !== null;
        try { arrange(null, activeRef.current); } finally { keepCover.current = false; }
      }
      return;
    }
    const ids = docsRef.current.map((d) => d.id), was = slotsRef.current;
    const st = was.map((x) => x.filter((y) => ids.includes(y)));
    if (!st.some((x) => x.length) && groupRef.current && panes.current.size) groupRef.current.slice(0, 3).forEach((id, i) => st[i].push(id));
    const home = Math.max(0, st.findIndex((x) => x.includes(activeRef.current)));
    for (const id of ids) if (!st.some((x) => x.includes(id))) { if (id === activeRef.current) st[home].unshift(id); else st[home].push(id); }
    const shown = groupRef.current && panes.current.size ? groupRef.current.join() : '';
    if (JSON.stringify(st) === JSON.stringify(was) && shown === st.filter((x) => x.length).map((x) => x[0]).join()) return;
    // nobody picked a file here: Home (on launch, after the last file closed) or a SpeechDrop tab stays up over the slots
    keepCover.current = homeRef.current || sdLitRef.current !== null;
    try { applySlots(st, activeRef.current); } finally { keepCover.current = false; }
  }, [slotsOn, hasView, docs]); // eslint-disable-line react-hooks/exhaustive-deps
  // the window list and Mission Control tell one file's window from another by its title
  const activeName = docs.find((d) => d.id === activeId)?.meta.name;
  useEffect(() => { if (bridge.openWindow) document.title = spreading && activeName ? activeName : 'Falcon'; }, [spreading, activeName]);
  // a trackpad pinch zooms smoothly, always. it shows up as a wheel event with ctrlKey set while Ctrl isn't
  // actually down, so a held Ctrl (or Cmd) plus a real wheel only zooms with the setting on
  useEffect(() => {
    let ctrlDown = false;
    const onKey = (e: KeyboardEvent) => { ctrlDown = e.ctrlKey; };
    const onBlur = () => { ctrlDown = false; };
    const onWheel = (e: WheelEvent) => {
      const pinch = e.ctrlKey && !ctrlDown && !e.metaKey;
      if (!pinch && !((e.ctrlKey || e.metaKey) && pref(P.wheelZoom))) return;
      e.preventDefault();
      if (settingsRef.current || !(e.target as Element | null)?.closest?.('.f-scroll')) return;
      // a mouse wheel notch is ~100, way more than a pinch frame
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomWheel(pinch ? dy : Math.max(-12, Math.min(12, dy)), e.clientX, e.clientY);
    };
    addEventListener('keydown', onKey, true);
    addEventListener('keyup', onKey, true);
    addEventListener('blur', onBlur);
    addEventListener('wheel', onWheel, { passive: false });
    return () => { removeEventListener('keydown', onKey, true); removeEventListener('keyup', onKey, true); removeEventListener('blur', onBlur); removeEventListener('wheel', onWheel); };
  }, [zoomWheel]);

  // what the command center can reach: every app action, the editor, and the state Settings shows
  const openSettingsAt = useCallback((page: string, query?: string) => { setSettingsPage(page); setSettingsQuery(query); setSettingsOpen(true); }, []);
  const ccCtx: Ctx = {
    view, zoom, setZoom, depth, setDepth, showOutline, setShowOutline, speechMin, setSpeechMin,
    run: (cmd) => { const v = viewRef.current; if (!v) return false; showEditor(); return cmd(v.state, v.dispatch, v); },
    app: appCommand,
    blocked: (id) => readBlocked(id) && reading,
    highlight: activeColors.highlight, setHighlight: (c) => { setActiveColor('highlight', c); setTick((t) => t + 1); },
    isSpeech: speechId === activeId, toggleSpeech,
    jump: (i) => { const v = viewRef.current; const it = v && outlineOf(v.state.doc)[i]; if (it) { showEditor(); jump(it, i); } },
    peek: (i) => { const v = viewRef.current, it = outlineRef.current[i]; if (v && it && it.pos < v.state.doc.content.size) scrollToPos(v, it.pos, document.querySelector('.cc')); },
    find: (text, replace) => {
      const v = viewRef.current;
      if (!v) return;
      setFindQuery(v, text, readSetting(findOrderSetting) === 'grouped');
      if (replace) requestFind({ replace: true }); else openFind();
      // an open find bar keeps what it had typed: give it the new text
      requestAnimationFrame(() => { if (findRef.current) findRef.current.value = text; });
    },
    openSettings: openSettingsAt,
    openVersionHistory,
    openDebate,
    newRoundSpeechDoc: () => createNamedSpeechDoc(),
    toggleParadigmStrip,
    activeDocId: activeId,
    docs: docList, recents,
    openFile: (h) => { if (viewRef.current && isReading(viewRef.current.state)) return; void openHit(h); },
    openTemplate: bridge.openPath ? (t) => { if (viewRef.current && isReading(viewRef.current.state)) return; void openTemplate(t); } : undefined,
    readable: blocksReadable, fileDoc: blocksDoc,
  };
  const saveScroll = useCallback(() => {
    const sc = scrollRef.current, top = sc?.scrollTop ?? 0, docId = activeRef.current;
    return () => {
      if (activeRef.current !== docId) return;
      stopScroll();
      if (sc) sc.scrollTop = top;
    };
  }, []);

  // SpeechDrop's Upload sends the doc you came from, as it is now; a .docx from the room opens as a tab
  const exportActive = useCallback(async () => (await import('../docx/export')).docToDocx(viewRef.current!.state.doc), []);
  const openFromSd = useCallback(async (p: string) => {
    try { if (!elsewhere(p)) opened(await openPath(p), 'speechdrop'); }
    catch (e) { flash(`Couldn't open it: ${(e as Error).message}`); }
  }, [opened, flash, elsewhere]);
  useEffect(() => {
    addEventListener(SHOW_EVENT, openSd);
    return () => removeEventListener(SHOW_EVENT, openSd);
  }, [openSd]);

  const sharing = collab.waiting(useCollab());
  const modal = settingsOpen || historyOpen || !!paletteOpen || ccOpen || !!ask || saveAsName !== null || speechAsk; // not the + menu: it lives in the tools row this inerts
  return (
    <div ref={appRef} className={`app${showOutline ? '' : ' no-outline'}`} style={{ '--ink': ink } as React.CSSProperties}>
      <div className="covered" inert={modal}>
      <Rail home={homeOpen} settings={settingsOpen} debate={debateOpen}
        docs={docList} active={activeId} onSwitch={switchTo} onClose={closeDoc} onMove={moveDoc}
        group={slotsOn ? null : group} onSplit={splitWith} onUnjoin={unjoin} flash={flash}
        sd={sdTabs.map((x) => ({ key: x.key, on: sdLit === x.key, name: x.pdf?.name ?? x.info.room?.name ?? 'SpeechDrop', fresh: x.info.fresh, pdf: !!x.pdf }))} onSd={showSd} onSdClose={closeSd}
        onHome={() => setHomeOpen((h) => !h)} onSettings={() => (settingsRef.current ? closeSettings() : setSettingsOpen(true))} onDebate={onDebateToggle} cards={sharing.cards} invites={sharing.invites}
        onSharing={() => { if (locked()) return; setShareTab(!sharing.cards && sharing.invites ? 'live' : 'cards'); }} update={update} onUpdate={installUpdate} checking={checking} onCheck={bridge.checkUpdate && checkUpdate} />
      </div>

      <div className="covered" inert={homeOpen || sdOn || modal} data-under-home={underHome || undefined}>
      <Toolbar
        who={<WhoHere docId={activeId} />}
        sel={sel}
        run={run}
        brush={brush}
        onColor={colorButton}
        onSend={sendToSpeech}
        onPick={(kind, c) => { setActiveColor(kind, c); setTick((t) => t + 1); const v = viewRef.current; if (v && !v.state.selection.empty) run(commandOf(kind)); }}
        flash={flash}
        speechSeconds={speechMin * 60}
      />
      </div>

      {/* After the toolbar on purpose: Electron applies drag regions in document order, so the toolbar's
          drag area (which runs under these buttons) would swallow their clicks if they came first. */}
      <div className="covered" inert={sdOn || modal}>
      <Tools outline={showOutline} reading={reading} prefTick={prefTick}
        newOpen={newAsk} onNewOpen={setNewAsk} onNewBlank={fileNew} onNewSpeech={fileNewSpeech} onOpen={() => void fileOpen()} onSave={(as) => void fileSave(as)}
        onFind={openFind} onOutline={() => { showEditor(); setShowOutline((s) => !s); }}
        onRead={() => { showEditor(); run(toggleRead); }}
        speech={speechId === activeId} onSpeech={toggleSpeech} />
      </div>

      <div className="covered" inert={homeOpen || sdOn || modal} data-under-home={underHome || undefined}>

      <OutlinePane active={activeId} sections={sections}
        shown={showOutline} items={outline} depth={depth} cur={cur}
        numbers={view ? outlineNumbers(view.state) : []} getView={getView} onPeek={peek} flash={flash}
        onDepth={setDepth} onJump={jump} />

      <div className="editor-col">
        {activeRound && !stripHidden && !reading && !homeOpen && !sdOn && (
          <ParadigmStrip
            round={activeRound}
            paradigm={activeParadigm}
            loading={paradigmLoading}
            error={paradigmError}
            onSelectJudge={selectJudgeCandidate}
            onRefreshParadigm={refreshParadigm}
            onOpenDrawer={openDebate}
            onScoutOpponent={scoutOpponent}
            onNewSpeechDoc={createNamedSpeechDoc}
            onRenameSpeechDoc={renameSpeechDoc}
            onHide={onHideStrip}
            flash={flash}
          />
        )}
        <div ref={mainScroll} className="f-scroll f-main" onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); viewRef.current?.focus(); } }}>
          <div className="page"><div ref={mountRef} /></div>
        </div>
        {/* joined files: arrange() builds a pane per file in here, each with its own editor; React draws their names */}
        <div ref={splitBox} className="split" />
      </div>
      {splitOn && [...panes.current].map(([id, p]) => {
        const d = docsRef.current.find((x) => x.id === id);
        if (!d) return null;
        const stack = slotsOn ? slots.find((x) => x[0] === id) : undefined, name = tidy(d.meta.name || 'Untitled');
        return createPortal(<>{stack && stack.length > 1 && <SlotStack files={stack.map((x) => ({ id: x, name: tidy(docsRef.current.find((y) => y.id === x)?.meta.name || 'Untitled') }))} onPick={switchTo} onClose={closeDoc} />}
          <span className="nm">{name}</span>{d.dirty && <i className="dot" aria-label="unsaved" />}{id === speechId && <i className="spk" aria-hidden="true">S</i>}
          {panes.current.size > 1 && <button className="pane-max" aria-pressed={maxed === id} title={titled(maxed === id ? 'Back to side by side' : 'Full screen this file', 'maxPane', maxed === id ? 'show the split again' : 'hide the other files for now')} aria-label={maxed === id ? 'Back to side by side' : `Full screen ${name}`} onClick={() => { focusPane(id); setMax(maxed === id ? null : id); }}><SvgIcon name={maxed === id ? 'shrink' : 'expand'} /></button>}
          {stack ? <button className="pane-x" title={titled('Close', 'close', 'close this file')} aria-label={`Close ${name}`} onClick={() => closeDoc(id)}><SvgIcon name="x" /></button>
            : <button className="pane-x" title="Take out of the split (the file stays open)" aria-label={`Take ${name} out of the split`} onClick={() => leave(id)}><SvgIcon name="x" /></button>}</>, p.head, String(id));
      })}
      {findOpen && view && <FindBar view={view} inputRef={findRef} flash={flash} onClose={() => setFindOpen(false)} />}

      <footer className="status">
        <span>Σ</span>
        <span>Doc: {words.toLocaleString('en-US')} · Reader 1: {r1(split)} · Reader 2: {r2(split)}</span>
        <SelCount view={view} tick={tick} speeds={(r) => `${r1(r)} / ${r2(r)}`} />
        {brush && <span className="lit">Paintbrush on · Esc to stop</span>}
        {reading && <span className="lit">Read mode · keyboard locked · Space drops a marker</span>}
        {linkedFrom && <button className="back" title={titled('Back', 'linkBack', 'to where you clicked the card link')}
          onClick={() => { const v = viewRef.current; if (v) linkBack(v.state, v.dispatch, v); }}>← Back{keyLabel('linkBack') && <kbd>{keyLabel('linkBack')}</kbd>}</button>}
        <span className="grow" />
        <DiskPill disk={disk} name={meta.name || 'Untitled'} dirty={dirty} ask={diskAsk}
          onTheirs={() => void diskTheirs()} onMine={() => { void writeDoc(meta, 'asis', false, activeRef.current, true); viewRef.current?.focus(); }} onBoth={() => void diskBoth()}
          onOriginal={(p) => void openPath(p).then((r) => opened(r, 'recent'), (e) => openFailed(p.split(/[\\/]/).pop()!, p, e))} />
        <button title={titled('Zoom out', 'zoomOut', 'make the page smaller')} onClick={() => zoomBy(-0.1)}>−</button>
        <button className="zoom" title={titled('Actual size', 'zoomReset', 'back to 100%')} onClick={() => zoomTo(1)}>{Math.round(zoom * 100)}%</button>
        <button title={titled('Zoom in', 'zoomIn', 'make the page bigger')} onClick={() => zoomBy(0.1)}>+</button>
      </footer>
      <DebateDrawer
        open={debateOpen}
        tab={debateTab}
        onTab={setDebateTab}
        onClose={closeDebate}
        activeRound={activeRound}
        onSetActiveRound={updateActiveRound}
        paradigm={activeParadigm}
        paradigmLoading={paradigmLoading}
        paradigmError={paradigmError}
        onSelectJudge={selectJudgeCandidate}
        onRefreshParadigm={refreshParadigm}
        stripHidden={stripHidden}
        onToggleStrip={updateStripHidden}
        loggedIn={debateLoggedIn}
        auth={debateAuth}
        onAuthChange={handleDebateAuthChange}
        scoutRequest={scoutRequest}
        docs={docList}
        activeDocId={activeId}
        speechDocId={speechId}
        getDocNode={openDocSnapshot}
        onOpenBytes={openBytesAsDoc}
        onNewSpeechDoc={createNamedSpeechDoc}
        onRenameSpeechDoc={renameSpeechDoc}
        flash={flash}
      />
      </div>

      <div className="covered" inert={modal}>
      {sdTabs.map((x) => x.pdf ? (
        <PdfView key={x.key} file={x.pdf} open={sdLit === x.key} cmd={pageCmd} onConvert={() => void editPdf(x.pdf!)} />
      ) : (
        <SpeechDrop key={x.key} open={sdLit === x.key} docName={name} exportDoc={exportActive} onOpenDocx={openFromSd} onTab={(t) => sdInfo(x.key, t)} flash={flash} confirm={confirmAsk}
          onShow={() => showSd(x.key)} onAnother={newSd} openElsewhere={(code) => sdElsewhere(x.key, code)} />
      ))}
      </div>
      <div className="covered" inert={!!ask}>
      <Home open={homeOpen} recents={homeRecents}
        onNew={fileNew} onNewSpeech={fileNewSpeech} onOpen={homeOpenFile} onSpeechDrop={openSd} onRecent={homeOpenRecent} onPeek={peekRecent}
        onClear={homeClearRecents} />
      <Palette open={paletteOpen === 'files'} onClose={() => setPaletteOpen(false)} docs={docList} recents={recents} onPick={(h) => void openHit(h)}
        canBlocks={blocksReadable} onBlocks={(h) => { setPaletteOpen(false); setCcStart(h); setCcOpen(true); }}
        onSettings={() => { setSettingsPage('search'); setSettingsQuery(undefined); setSettingsOpen(true); }} />
      <CardSearch open={paletteOpen === 'cards'} onClose={() => setPaletteOpen(false)} onPick={(h, insert) => void pickCard(h, insert)}
        onSettings={() => { setSettingsPage('search'); setSettingsQuery(undefined); setSettingsOpen(true); }} />
      {sw?.shown && <Switcher sel={sw.sel} onHover={(i) => { if (swRef.current) setSw({ ...swRef.current, sel: i }); }} onPick={(i) => endSw(true, i)} onCancel={() => endSw(false)}
        docs={sw.ids.flatMap((id) => {
          const d = docsRef.current.find((x) => x.id === id), doc = liveState(id)?.doc;
          return d && doc ? [{ id, name: d.meta.name || 'Untitled', dirty: d.dirty, doc, top: tops.current.get(id) ?? 0 }] : [];
        })} />}
      <CommandCenter open={ccOpen} onClose={closeCc} ctx={ccCtx} flash={flash} saveScroll={saveScroll} start={ccStart} />
      <Settings open={settingsOpen} onClose={closeSettings} startPage={settingsPage} startQuery={settingsQuery} flash={flash}
        zoom={zoom} onZoom={setZoom} speechMin={speechMin} onSpeechMin={setSpeechMin}
        showOutline={showOutline} onShowOutline={setShowOutline} depth={depth} onDepth={setDepth}
        highlight={activeColors.highlight} onHighlight={(c) => { setActiveColor('highlight', c); setTick((t) => t + 1); }} onReplay={startTour} onGuide={openGuide}
        onManageQuickCards={() => setQcManage(true)} />
      <QuickCardsManager open={qcManage} onClose={closeQcManage} flash={flash} />
      <VersionHistory open={historyOpen} onClose={closeHistoryPanel} docId={activeId} docName={name} docPath={meta.path} dirty={dirty}
        getCurrentDoc={getCurrentDoc} initialVersionId={historyInit.versionId} initialNameMode={historyInit.nameNow}
        onRestore={handleRestoreVersion} onCopyToTab={handleCopyVersionToTab} flash={flash} />
      <AddQuickCard req={qcAdd} source={meta.path || meta.name !== 'Untitled' ? `${meta.name}.docx` : ''} onClose={closeQcAdd} flash={flash} />
      </div>
      <SharingPanel tab={shareTab} onTab={setShareTab} onClose={closeSharing} flash={flash} confirm={confirmAsk} onInsert={insertReceived} onCopy={copyReceived} docName={name} />
      <SendCard label={sendLabel} onClose={closeSendCard} onSend={(c) => void sendCardTo(c)} onManage={() => { closeSendCard(); setShareTab('cards'); }} />
      <Confirm ask={ask} />
      {slotAsk && <SlotAsk name={tidy(slotAsk.name)} done={slotAsk.done}
        slots={slots.map((x) => ({ top: x.length ? tidy(docsRef.current.find((d) => d.id === x[0])?.meta.name || 'Untitled') : null, under: Math.max(0, x.length - 1) }))} />}
      <SaveAs name={saveAsName} onSave={saveCopy} onClose={closeSaveAs} />
      <ComparePanel open={compareWith} onClose={closeCompare} readSelection={readSelection} />
      <NewSpeech open={speechAsk} onMake={makeSpeech} onClose={closeNewSpeech} />
      <Toaster />
      <DropZone onFiles={dropOpen} />
      <Tips />
      <Tutorial on={touring} ctx={tourCtx} gate={tourGate} onEnd={endTour} />
    </div>
  );
}

/** The status bar's count for the selection. Only what's read aloud counts, the same rule as Doc: highlighted text, tags, analytics and cites.
 *  Counted once the selection is on screen: all of a big file that was just reformatted takes longer than a frame. */
function SelCount({ view, tick, speeds }: { view: EditorView | null; tick: number; speeds: (r: ReadSplit) => string }) {
  const [read, setRead] = useState<ReadSplit | null>(null);
  useEffect(() => setRead(view && !view.isDestroyed && !view.state.selection.empty ? selectionRead(view.state) : null), [view, tick]);
  const words = read && !view?.state.selection.empty ? read.cards + read.tags : 0;
  if (!read || !words) return null;
  return <span className="sel" title="Words you'd read aloud in the selection (highlighted text, tags, analytics and cites), and how long Reader 1 and Reader 2 take">Sel: {words.toLocaleString('en-US')} {words === 1 ? 'word' : 'words'} · {speeds(read)}</span>;
}

/** Time's up, out loud: two short tones (Settings, Speech and timers). */
function beep() {
  try {
    const ctx = new AudioContext();
    for (const at of [0, 0.3]) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.value = 0.2;
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 0.18);
    }
    setTimeout(() => void ctx.close(), 1000);
  } catch { /* no audio device */ }
}

/** Seconds as m:ss. */
const clock = (sec: number) => { const s = Math.round(sec); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

// ---------- the rail: Home, one button per open document, and Settings, down the far left ----------

type DocRow = { id: number; name: string; path?: string; dirty: boolean; speech: boolean };
/** A SpeechDrop tab's row: lit or not, the room's name, and how many files came that you haven't seen. */
type SdRow = { key: number; on: boolean; name: string; fresh: number; pdf?: boolean };
function Rail(props: { home: boolean; settings: boolean; debate: boolean; docs: DocRow[]; active: number; onSwitch: (id: number) => void; onClose: (id: number) => void; onMove: (id: number, to: number) => void;
  group: number[] | null; onSplit: (id: number) => void; onUnjoin: () => void; flash: (m: string) => void; sd: SdRow[]; onSd: (key: number) => void; onSdClose: (key: number) => void; onHome: () => void; onSettings: () => void; onDebate: () => void; cards: number; invites: number; onSharing: () => void; update: UpdateInfo | null; onUpdate: () => void; checking: boolean; onCheck?: () => void }) {
  // hovering the file icons slides the files panel out beside the rail, its rows level with the
  // icons, so it reads as the rail widening to show every name
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState({ head: 0, list: 0 });
  const timer = useRef(0);
  const logo = useRef<HTMLButtonElement>(null), strip = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const show = () => {
    clearTimeout(timer.current);
    if (open) return;
    // the panel sits 8px from the window's top
    setAt({ head: logo.current!.getBoundingClientRect().top - 8, list: strip.current!.getBoundingClientRect().top - 8 });
    setOpen(true);
  };
  const hide = () => { clearTimeout(timer.current); if (!moving.current) timer.current = window.setTimeout(() => setOpen(false), 180); };
  useEffect(() => () => clearTimeout(timer.current), []);

  // press a file and drag it up or down to reorder, the way the outline's rows go: a line marks the gap it
  // will land in, letting go moves it there, Escape puts it back. A press that doesn't move 5px stays a
  // click, and the click after a real drag is swallowed
  const moving = useRef(false);
  const [dragId, setDragId] = useState<number | null>(null);
  // a class, not `:root:has([data-drag])`: with :has, every element added anywhere restyles the whole page
  useEffect(() => { document.documentElement.classList.toggle('f-dragging', dragId !== null); return () => document.documentElement.classList.remove('f-dragging'); }, [dragId]);
  const [gap, setGap] = useState<number | null>(null); // the gap the line sits in: before row `gap`, or after the last
  // after a drop, the rows that moved glide from where they were into their new slots instead of jumping there
  const settle = useRef<{ box: HTMLElement; tops: Map<string, number> } | null>(null);
  useLayoutEffect(() => {
    const s = settle.current;
    settle.current = null;
    if (!s || reducedMotion()) return;
    const easing = getComputedStyle(document.documentElement).getPropertyValue('--u-ease').trim() || 'ease-out';
    for (const r of s.box.children as HTMLCollectionOf<HTMLElement>) {
      const was = r.dataset.id ? s.tops.get(r.dataset.id) : undefined;
      const dy = was === undefined ? 0 : was - r.getBoundingClientRect().top;
      if (Math.abs(dy) >= 1) r.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 200, easing });
    }
  }, [props.docs]);
  const reorder = (id: number) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.doc-x, .files-x')) return;
    const box = e.currentTarget.parentElement!, x0 = e.clientX, y0 = e.clientY;
    let y = y0, at: number | null = null, raf = 0;
    const rows = () => ([...box.children] as HTMLElement[]).filter((r) => r.dataset.id); // docs only: the SpeechDrop row stays last
    // the gap nearest the pointer; the two beside the file itself change nothing
    const aim = () => {
      const rs = rows(), from = rs.findIndex((r) => r.dataset.id === String(id));
      let g = rs.findIndex((r) => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; });
      if (g < 0) g = rs.length;
      at = g === from || g === from + 1 ? null : g;
      setGap(at);
    };
    // near the top or bottom of a scrolling list, it scrolls on
    const tick = () => {
      const r = box.getBoundingClientRect();
      const dy = y < r.top + 24 ? y - (r.top + 24) : y > r.bottom - 24 ? y - (r.bottom - 24) : 0;
      if (dy) { box.scrollTop += Math.max(-12, Math.min(12, dy / 2)); aim(); }
      raf = requestAnimationFrame(tick);
    };
    const move = (m: PointerEvent) => {
      y = m.clientY;
      if (!moving.current) {
        if (Math.hypot(m.clientX - x0, y - y0) < 5) return;
        moving.current = true;
        setDragId(id);
        raf = requestAnimationFrame(tick);
      }
      m.preventDefault();
      aim();
    };
    const end = (ok: boolean) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', cancel);
      removeEventListener('blur', cancel);
      removeEventListener('keydown', key, true);
      cancelAnimationFrame(raf);
      if (!moving.current) return;
      setDragId(null);
      setGap(null);
      if (ok && at !== null) {
        const rs = rows(), from = rs.findIndex((r) => r.dataset.id === String(id));
        settle.current = { box, tops: new Map(rs.map((r) => [r.dataset.id!, r.getBoundingClientRect().top])) };
        props.onMove(id, at > from ? at - 1 : at);
      }
      // the click that ends a drag isn't a switch; clear the flag after it would have fired
      addEventListener('click', swallow, true);
      setTimeout(() => {
        removeEventListener('click', swallow, true);
        moving.current = false;
        // dropped outside both lists: the leave that would have shut the panel was skipped mid-drag
        if (!strip.current?.matches(':hover') && !list.current?.parentElement?.matches(':hover')) hide();
      }, 0);
    };
    const up = () => end(true), cancel = () => end(false);
    const key = (k: KeyboardEvent) => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); end(false); } };
    const swallow = (c: MouseEvent) => { c.stopPropagation(); c.preventDefault(); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', cancel);
    addEventListener('blur', cancel);
    addEventListener('keydown', key, true);
  };
  // both lists scroll together, so each row stays level with its icon
  useLayoutEffect(() => { if (open && list.current && strip.current) list.current.scrollTop = strip.current.scrollTop; }, [open, props.docs.length]);

  // the right edge drags the rail wider; wide enough, the names show in the rail and the hover panel stays shut
  // off (Settings > Appearance > Resizable rail), it stays icons only; the dragged width is kept for when it's back on
  const resizable = pref(P.railResize);
  const [dragged, setWidth] = useState(loadRail);
  const width = resizable ? dragged : RAIL_MIN;
  const wide = width >= RAIL_NAMES;
  useLayoutEffect(() => { document.documentElement.style.setProperty('--rail-w', `${width}px`); }, [width]);
  useEffect(() => { if (wide) setOpen(false); }, [wide]);
  const resize = (w: number) => { setWidth(w); saveRail(w); };
  const grab = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const from = e.clientX - width, root = document.documentElement;
    let w = width, raf = 0;
    root.dataset.railDrag = '';
    const move = (m: PointerEvent) => { w = railWidth(m.clientX - from, railMax()); cancelAnimationFrame(raf); raf = requestAnimationFrame(() => setWidth(w)); };
    const up = () => {
      cancelAnimationFrame(raf);
      delete root.dataset.railDrag;
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      resize(w);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };
  const step = (e: React.KeyboardEvent) => {
    const to = { ArrowLeft: width - 16 < RAIL_NAMES ? RAIL_MIN : width - 16, ArrowRight: wide ? width + 16 : RAIL_NAMES, Home: RAIL_MIN, End: RAIL_MAX }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    resize(railWidth(to, railMax()));
  };

  // Shift-click splits: the file joins what's on screen (side by side), and Shift-click on a joined one takes it out
  const [menu, setMenu] = useState<{ x: number; y: number; id: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pick = (id: number) => (e: React.MouseEvent) => {
    const onDoc = props.docs.some((d) => d.id === props.active) && !props.home && !props.sd.some((s) => s.on);
    if (!e.shiftKey || !onDoc) { props.onSwitch(id); return; }
    e.preventDefault();
    props.onSplit(id);
  };
  const member = !!menu && !!props.group?.includes(menu.id);
  const openMenu = (id: number) => (e: React.MouseEvent) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, id }); };
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !menu) return;
    el.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - el.offsetHeight - 8))}px`;
    requestAnimationFrame(() => el.classList.add('in'));
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    const close = () => setMenu(null);
    document.addEventListener('pointerdown', down, true);
    addEventListener('keydown', key);
    addEventListener('resize', close);
    addEventListener('blur', close);
    return () => { document.removeEventListener('pointerdown', down, true); removeEventListener('keydown', key); removeEventListener('resize', close); removeEventListener('blur', close); };
  }, [menu]);
  // joined files read as one capsule in both lists, where they sit together
  const joinAt = (i: number) => {
    const g = props.group, d = props.docs;
    if (!g?.includes(d[i].id)) return undefined;
    const up = i > 0 && g.includes(d[i - 1].id), down = i < d.length - 1 && g.includes(d[i + 1].id);
    return up && down ? 'mid' : up ? 'last' : down ? 'first' : 'solo';
  };

  const isOn = (d: DocRow) => d.id === props.active && !props.home && !props.sd.some((s) => s.on);
  const sdLabel = (sd: SdRow) => sd.pdf ? `PDF: ${sd.name}` : `SpeechDrop${sd.name !== 'SpeechDrop' ? `: ${sd.name}` : ''}${sd.fresh ? ` (${sd.fresh} new)` : ''}`;
  const sdTip = titled('SpeechDrop', 'speechdrop', 'the room\'s files, live. Middle-click to close');
  return (
    <nav className="fstrip" aria-label="Open documents" data-wide={wide || undefined}>
      <button ref={logo} className="sb-logo" title={titled('Home', 'home', 'recent files and new documents')} aria-label="Home" data-on={props.home || undefined} onClick={props.onHome}><SvgIcon name="logo" /><span className="lbl">Falcon</span></button>
      <div ref={strip} className="fs-docs" role="tablist" aria-label="Open documents" onPointerEnter={wide ? undefined : show} onPointerLeave={wide ? undefined : hide}
        onScroll={(e) => { if (list.current) list.current.scrollTop = e.currentTarget.scrollTop; }}>
        {props.docs.map((d, i) => (
          <div key={d.id} className="doc-row" data-id={d.id} data-on={isOn(d) || undefined} data-drag={dragId === d.id || undefined} data-drop={gap === i ? 'before' : gap === props.docs.length && i === props.docs.length - 1 ? 'after' : undefined} data-join={joinAt(i)}
            onPointerDown={reorder(d.id)} onContextMenu={openMenu(d.id)}>
            <button className="fs-b doc-nm" role="tab" aria-selected={isOn(d)} aria-label={d.speech ? `${d.name} (speech doc)` : d.name} data-on={isOn(d) || undefined}
              onClick={pick(d.id)} onAuxClick={(e) => { if (e.button === 1) props.onClose(d.id); }}>
              <SvgIcon name="doc" />{wide && <span className="lbl">{tidy(d.name)}</span>}{d.dirty && <i className="dot" aria-label="unsaved" />}{d.speech && <i className="spk" aria-hidden="true">S</i>}
            </button>
            {wide && <button tabIndex={-1} className="doc-x" title={titled('Close', 'close', 'close this file')} onClick={() => props.onClose(d.id)}><SvgIcon name="x" /></button>}
          </div>
        ))}
        {props.sd.map((sd) => (
          <div key={`sd${sd.key}`} className="doc-row sd-tab" data-on={sd.on || undefined}>
            <button className="fs-b doc-nm" role="tab" aria-selected={sd.on} aria-label={sdLabel(sd)} title={sd.pdf ? `${sd.name} (PDF). Middle-click to close` : sdTip} data-on={sd.on || undefined}
              onClick={() => props.onSd(sd.key)} onAuxClick={(e) => { if (e.button === 1) props.onSdClose(sd.key); }}>
              <SvgIcon name={sd.pdf ? 'book' : 'inbox'} />{wide && <span className="lbl">{sd.name}</span>}{sd.fresh > 0 && <i className="dot new" aria-hidden="true" />}
            </button>
            {wide && <button tabIndex={-1} className="doc-x" title={sd.pdf ? 'Close' : 'Close SpeechDrop'} onClick={() => props.onSdClose(sd.key)}><SvgIcon name="x" /></button>}
          </div>
        ))}
      </div>
      {/* mouse-only: the tabs in the rail are what the keyboard and screen readers use; inert while
          closed so its rows can't take clicks */}
      <aside className="files" data-open={open || undefined} inert={!open} aria-hidden="true" onPointerEnter={show} onPointerLeave={hide}>
        <div className="files-h" style={{ top: at.head }}><b>Falcon</b><span>{props.docs.length} open</span></div>
        <div ref={list} className="files-l" style={{ top: at.list }}
          onScroll={(e) => { if (strip.current) strip.current.scrollTop = e.currentTarget.scrollTop; }}>
          {props.docs.map((d, i) => (
            <div key={d.id} className="files-r" data-id={d.id} data-on={isOn(d) || undefined} data-drag={dragId === d.id || undefined} data-drop={gap === i ? 'before' : gap === props.docs.length && i === props.docs.length - 1 ? 'after' : undefined} data-join={joinAt(i)}
              onPointerDown={reorder(d.id)} onContextMenu={openMenu(d.id)}>
              <button tabIndex={-1} className="files-b" onClick={pick(d.id)} onAuxClick={(e) => { if (e.button === 1) props.onClose(d.id); }}>
                <SvgIcon name="doc" /><span className="nm">{tidy(d.name)}</span>{d.speech && <i className="spk" aria-hidden="true">S</i>}{d.dirty && <i className="dot" />}
              </button>
              <button tabIndex={-1} className="files-x" title={titled('Close', 'close', 'close this file')} onClick={() => props.onClose(d.id)}><SvgIcon name="x" /></button>
            </div>
          ))}
          {props.sd.map((sd) => (
            <div key={`sd${sd.key}`} className="files-r" data-on={sd.on || undefined}>
              <button tabIndex={-1} className="files-b" onClick={() => props.onSd(sd.key)} onAuxClick={(e) => { if (e.button === 1) props.onSdClose(sd.key); }}>
                <SvgIcon name={sd.pdf ? 'book' : 'inbox'} /><span className="nm">{sd.name}</span>{sd.fresh > 0 && <i className="dot new" />}
              </button>
              <button tabIndex={-1} className="files-x" title={sd.pdf ? 'Close' : 'Close SpeechDrop'} onClick={() => props.onSdClose(sd.key)}><SvgIcon name="x" /></button>
            </div>
          ))}
        </div>
      </aside>
      {menu && member && (
        <div ref={menuRef} className="pop menu rail-menu" role="menu" aria-label="File">
          <button className="mn-i" role="menuitem" onClick={() => { setMenu(null); props.onUnjoin(); }}><span>Unjoin</span></button>
        </div>
      )}
      <div className="grow" />
      <DebateButton on={props.debate} onClick={props.onDebate} />
      <SharingButton cards={props.cards} invites={props.invites} onClick={props.onSharing} />
      {props.update ? <UpdateButton u={props.update} onInstall={props.onUpdate} />
        : props.onCheck && <CheckButton checking={!!props.checking} onCheck={props.onCheck} />}
      <button className="fs-b gear-b" title={titled('Settings', 'settings', 'highlight color, speech time, keys and more')} aria-label="Settings" data-on={props.settings || undefined} onClick={props.onSettings}><SvgIcon name="gear" /><span className="lbl">Settings</span></button>
      {resizable && <div className="rail-grip" role="separator" aria-orientation="vertical" aria-label="Rail width" tabIndex={0}
        aria-valuemin={RAIL_MIN} aria-valuemax={RAIL_MAX} aria-valuenow={width}
        title="Rail width: drag to show file names, double-click to reset"
        onPointerDown={grab} onDoubleClick={() => resize(RAIL_MIN)} onKeyDown={step} />}
    </nav>
  );
}

/** Tabroom & Caselist: the globe tilts onto its axis and turns its meridians once on hover (debate.css: .debate-b). */
function DebateButton({ on, onClick }: { on: boolean; onClick: () => void }) {
  const [spin, setSpin] = useState(false);
  return (
    <button className="fs-b debate-b" title="Tabroom & Caselist: rounds, judge paradigms, scouting, wiki search and disclosure"
      aria-label="Tabroom & Caselist" data-on={on || undefined} data-spin={spin || undefined}
      onMouseEnter={() => { if (!reducedMotion()) setSpin(true); }}
      onAnimationEnd={(e) => { if (!e.animationName || e.animationName === 'globe-cross') setSpin(false); }}
      onClick={onClick}>
      <SvgIcon name="globe" /><span className="lbl">Tabroom</span>
    </button>
  );
}

/** "2 cards and 1 invite": what waits for you on the Sharing button, in words. */
export function waitingWords(cards: number, invites: number): string {
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
  return [cards && n(cards, 'card'), invites && n(invites, 'invite')].filter(Boolean).join(' and ');
}
/** Sharing, always on the rail above the update button: a count while cards or invites to you wait, until they're dealt with.
 *  Opens Sharing on Cards, or on Live when only invites wait. */
function SharingButton({ cards, invites, onClick }: { cards: number; invites: number; onClick: () => void }) {
  const n = cards + invites, what = waitingWords(cards, invites);
  // a click launches the plane (collab.css: share-fly); a click mid-flight starts it over on a fresh svg (its key)
  const [fly, setFly] = useState({ n: 0, on: false });
  const title = !n ? 'Sharing: send cards to recipients and edit live with them'
    : `${what} waiting for you. Show ${cards ? 'card sharing' : 'live editing'}`;
  return (
    <button className="fs-b share-b" title={title} aria-label={n ? `Sharing, ${what} waiting` : 'Sharing'} data-waiting={n || undefined} data-fly={fly.on || undefined}
      onClick={() => { if (!reducedMotion()) setFly((f) => ({ n: f.n + 1, on: true })); onClick(); }} onAnimationEnd={() => setFly((f) => ({ ...f, on: false }))}>
      <SvgIcon key={fly.n} name="send" /><span className="lbl">{n ? `${what[0].toUpperCase()}${what.slice(1)} waiting` : 'Sharing'}</span>
      {n > 0 && <i className="share-n" aria-hidden="true">{n > 99 ? '99+' : n}</i>}
    </button>
  );
}

/** Check for updates: the arrows turn once on hover, and keep turning while it looks (styles.css: .chk). */
function CheckButton({ checking, onCheck }: { checking: boolean; onCheck: () => void }) {
  const [turn, setTurn] = useState(false);
  useEffect(() => { if (checking) setTurn(false); }, [checking]); // the spin takes over, and no turn is left to replay after it
  return (
    <button className="fs-b chk" title={checking ? 'Checking for updates' : 'Check for updates'} aria-label="Check for updates"
      aria-busy={checking || undefined} data-busy={checking || undefined} data-turn={(turn && !checking) || undefined}
      onMouseEnter={() => { if (!checking && !reducedMotion()) setTurn(true); }} onAnimationEnd={() => setTurn(false)} onClick={() => { if (!checking) onCheck(); }}>
      <SvgIcon name="refresh" /><span className="lbl">{checking ? 'Checking' : 'Check for updates'}</span></button>
  );
}

// the update button: a ring while the update downloads, lit once it's ready; hovering it shows what's new
function UpdateButton({ u, onInstall }: { u: UpdateInfo; onInstall: () => void }) {
  const [open, setOpen] = useState(false);
  const [bottom, setBottom] = useState(0);
  const btn = useRef<HTMLButtonElement>(null);
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = () => { clearTimeout(timer.current); setBottom(innerHeight - btn.current!.getBoundingClientRect().bottom); setOpen(true); };
  const hide = () => { clearTimeout(timer.current); timer.current = window.setTimeout(() => setOpen(false), 180); };
  const { items, more } = useMemo(() => releaseNotes(u.notes), [u.notes]);
  const downloading = u.state === 'downloading';
  const busy = downloading || u.state === 'installing';
  const title = downloading ? 'Downloading the update' : busy ? 'Installing the update' : u.state === 'error' ? "The update didn't install" : 'Update ready to install';
  const mb = (n = 0) => Math.round(n / 1e6);
  const action = downloading ? `${mb(u.done)} of ${mb(u.total)} MB. You can keep working.`
    : busy ? 'Falcon restarts when it\'s done.'
    : u.state === 'error' ? `${u.error ?? 'Something went wrong'}. Click to try again.`
    : u.manual ? 'Click to open the installer, then drag Falcon onto Applications.' : 'Click to restart and update.';
  return (
    <>
      <button ref={btn} className="fs-b upd" aria-label={`${title}: Falcon ${u.version}`} aria-disabled={busy || undefined} data-state={u.state}
        style={downloading ? { '--p': `${u.total ? (u.done ?? 0) / u.total * 100 : 0}%` } as React.CSSProperties : undefined}
        onClick={() => { if (!busy) onInstall(); }} onPointerEnter={show} onPointerLeave={hide} onFocus={show} onBlur={hide}>
        <SvgIcon name="download" /><i className="upd-dot" />
      </button>
      <div className="upd-card" data-open={open || undefined} role="tooltip" style={{ bottom }} onPointerEnter={show} onPointerLeave={hide}>
        <b>{title}</b>
        <span className="upd-v">{u.version}{u.date && ` · ${ago(u.date)}`}</span>
        {items.length > 0 && <ul>{items.map((n, i) => <li key={i}>{n.lead && <strong>{n.lead} </strong>}{n.rest}</li>)}</ul>}
        {more > 0 && <p className="upd-more">Plus {more} more {more === 1 ? 'change' : 'changes'}.</p>}
        <p className="upd-act">{action}</p>
        {u.url && <a href={u.url} target="_blank" rel="noreferrer">Full release notes</a>}
      </div>
    </>
  );
}

// ---------- the tools: file and view buttons in a row above the outline ----------

const Tools = memo(function Tools(props: { outline: boolean; reading: boolean; speech: boolean; prefTick: number; newOpen: boolean; onNewOpen: (open: boolean) => void; onNewBlank: () => void; onNewSpeech: () => void; onOpen: () => void; onSave: (as: boolean) => void; onFind: () => void; onOutline: () => void; onRead: () => void; onSpeech: () => void }) {
  const b = (icon: string, title: string, onClick: (e: React.MouseEvent) => void, on = false) => (
    <button className="fs-b" title={title} aria-label={parseTip(title).label} data-on={on || undefined} aria-pressed={on || undefined} onClick={onClick}><SvgIcon name={icon} /></button>
  );
  const newItems = useMemo<CreateItem[]>(() => [
    { icon: FileText, label: 'Blank Doc', onPick: props.onNewBlank },
    { icon: Mic, label: 'Speech Doc', onPick: props.onNewSpeech },
  ], [props.onNewBlank, props.onNewSpeech]);
  return (
    <div className="tools" role="toolbar" aria-label="File and view">
      <CreateMenu className="tl-new" ariaLabel="New document" items={newItems} open={props.newOpen} onOpenChange={props.onNewOpen} shut={{ w: 28, h: 32, r: 8 }}
        title={titled('New document', 'new', 'choose a blank file or a speech doc. Shift-click goes straight to a speech doc')} onShiftPress={props.onNewSpeech} />
      {b('open', titled('Open…', 'open', 'open a .docx or PDF'), props.onOpen)}
      {b('save', titled('Save', 'save', 'save this file. Shift-click for Save As'), (e) => props.onSave(e.shiftKey))}
      {b('saveAs', titled('Save As…', 'saveAs', 'save a copy, as-is or as a send, read or marked doc'), () => props.onSave(true))}
      <span className="sep" />
      {b('search', titled('Find', 'find', 'search this file'), props.onFind)}
      {b('list', titled('Outline', 'outline', 'show or hide the list of pockets, hats, blocks and tags'), props.onOutline, props.outline)}
      {b('eye', titled('Read mode', 'read', 'show only what\'s read aloud. Typing is locked and Space drops a marker'), props.onRead, props.reading)}
      {b('mic', `Speech doc: make this file the speech doc, where ${keyOf('sendToSpeech') ? keyText(keyOf('sendToSpeech')) : 'Send'} sends the selection. Click again to unmark it`, props.onSpeech, props.speech)}
    </div>
  );
});

// ---------- the top bar: the Classic layout, a two-row grid where each button previews its style ----------

type SelState = ReturnType<typeof selectionState>;
type PopKind = 'highlight' | 'shading' | 'font' | 'size' | 'doc' | 'card';
const SIZES = [8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48];

function Toolbar(props: { who: React.ReactNode; sel: SelState | null; run: (c: Command) => void; brush: string | null; onColor: (k: 'highlight' | 'shading') => void; onPick: (k: 'highlight' | 'shading', c: string | null) => void; flash: (m: string) => void; onSend: () => void; speechSeconds: number }) {
  const { sel, run } = props;
  const SPEECH_SECONDS = props.speechSeconds;
  const [pop, setPop] = useState<{ kind: PopKind; x: number; y: number; origin: number } | null>(null);
  const [fontColor, setFontColor] = useState<string | null>(() => localStorage.getItem('falcon.fontColor'));
  useEffect(() => onPrefs(() => setFontColor(localStorage.getItem('falcon.fontColor'))), []); // Import settings
  const popRef = useRef<HTMLDivElement>(null);

  // each button runs its key's command, and its tip shows the key Settings has for it now
  const style = (s: ParaStyle, label: string, cls: string, desc: string) => (
    <button className="b" data-tour={s} data-on={sel?.style === s || undefined} title={titled(label, s, desc)} onMouseDown={(e) => { e.preventDefault(); run(commandOf(s)); }}>
      <span className={cls}>{label}</span>
    </button>
  );
  const mark = (name: string, label: string, cls: string, desc: string) => (
    <button className="b" data-tour={name} data-on={sel?.marks.has(name) || undefined} title={titled(label, name, desc)} onMouseDown={(e) => { e.preventDefault(); run(commandOf(name)); }}>
      <span className={cls}>{label}</span>
    </button>
  );
  const openPop = (kind: PopKind, t: HTMLElement) => {
    if (pop?.kind === kind) { setPop(null); return; }
    const r = t.getBoundingClientRect();
    // the Doc and Card menus open below the whole bar, so the open Doc menu doesn't cover the Card button
    const below = kind === 'doc' || kind === 'card' ? t.closest('.toolbar')!.getBoundingClientRect().bottom : r.bottom;
    setPop({ kind, x: r.left + r.width / 2, y: below + 6, origin: 0 });
  };
  // center the popover under its caret, inside the window
  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el || !pop) return;
    const w = el.offsetWidth, x = Math.max(8, Math.min(pop.x - w / 2, innerWidth - w - 8));
    el.style.left = `${x}px`;
    el.style.transformOrigin = `${pop.x - x}px 0`;
    requestAnimationFrame(() => el.classList.add('in'));
  }, [pop]);
  useEffect(() => {
    if (!pop) return;
    const down = (e: PointerEvent) => { if (!popRef.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('[data-pop]')) setPop(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setPop(null); };
    const close = () => setPop(null);
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); removeEventListener('resize', close); };
  }, [pop]);

  const swatch = (kind: 'highlight' | 'shading') => {
    const c = activeColors[kind];
    return c === null ? undefined : kind === 'highlight' ? HIGHLIGHTS[c] ?? c : c;
  };
  const pair = (kind: PopKind, glyph: React.ReactNode, label: string, onMain: () => void, bar: string | undefined, armed = false) => (
    <span className="pair">
      <button className="b ic" data-tour={kind} data-on={armed || undefined} aria-label={parseTip(label).label} title={label} onMouseDown={(e) => { e.preventDefault(); onMain(); }}>
        <span className="glyph">{glyph}<i className={bar === undefined ? 'none' : ''} style={{ background: bar }} /></span>
      </button>
      <button className="b cr" data-pop={kind} aria-label={`${parseTip(label).label} options`} title={`${parseTip(label).label} colors: pick the color`} aria-haspopup="menu" aria-expanded={pop?.kind === kind}
        onMouseDown={(e) => { e.preventDefault(); openPop(kind, e.currentTarget); }}><SvgIcon name="caret" /></button>
    </span>
  );
  const applyFont = (c: string | null) => run(toggleColorMark(schema.marks.color, c));
  const menuBtn = (kind: 'doc' | 'card', label: string, tip: string) => (
    <button className="b mn" data-pop={kind} title={tip} aria-haspopup="menu" aria-expanded={pop?.kind === kind}
      onMouseDown={(e) => { e.preventDefault(); openPop(kind, e.currentTarget); }}>{label}<SvgIcon name="caret" /></button>
  );
  const toolMenu = (sections: ToolSection[]) => sections.length === 0
    ? <p className="mn-none">Nothing here yet</p>
    : sections.map((sec) => (
      <div key={sec.title} className="mn-sec" role="group" aria-label={sec.title}>
        <div className="mn-h">{sec.title}</div>
        {sec.items.map((it) => (
          <button key={it.label} className="mn-i" role="menuitem" title={it.hint}
            onMouseDown={(e) => { e.preventDefault(); setPop(null); run(it.run); }}>
            <span>{it.label}</span>{keyOf(it.id) && <kbd>{keyText(keyOf(it.id))}</kbd>}
          </button>
        ))}
      </div>
    ));

  const fontSize = fontSizeOf(sel);
  // with nothing selected the size applies to what you type next
  const setSize = (pt: number) => run(setFontSize(pt));
  const bump = (d: number) => run(stepFontSize(d));

  // the round's clocks: the speech timer opens the timer window (speech, our prep, their prep); right-click resets it.
  // The prep button, when Settings shows it, is our prep: click to start or pause, right-click to reset
  const showPrep = pref(P.showPrep);
  const lowSec = pref(P.lowTime);
  const rc = useRoundClocks(pref(P.round), SPEECH_SECONDS / 60, pref(P.prepMin), (id) => {
    props.flash(id === 'speech' ? 'Time is up' : id === 'our' ? 'Prep is up' : 'Their prep is up');
    if (pref(P.beep)) beep();
  });
  const [timerReq, setTimerReq] = useState(0); // each click asks the window to open, or come forward
  const [timerOpen, setTimerOpen] = useState(false);
  // the command center starts, pauses and resets the clocks the same way a click does, and opens the window
  const rcRef = useRef(rc);
  rcRef.current = rc;
  useEffect(() => {
    const on = (e: Event) => {
      const { which, op } = (e as CustomEvent<TimerRequest>).detail;
      if (op === 'open') { setTimerReq((n) => n + 1); return; }
      const id = which === 'prep' ? 'our' : which;
      if (op === 'reset') rcRef.current.reset(id); else rcRef.current.toggle(id);
    };
    addEventListener(TIMER_EVENT, on);
    return () => removeEventListener(TIMER_EVENT, on);
  }, []);
  const { clocks } = rc;
  const low = (id: 'speech' | 'our') => (clocks.on === id && lowSec > 0 && clocks[id] <= lowSec ? ' low' : '');

  return (
    <header className="toolbar">
      <div className="bar">
        <div className="g" data-tour="styles">
          {style('pocket', 'Pocket', 'pv box', 'turn this line into a pocket, the biggest heading')}{style('tag', 'Tag', 'pv', 'turn this line into a card tag')}
          {style('hat', 'Hat', 'pv uu', 'turn this line into a hat, the heading above blocks')}{style('block', 'Block', 'pv u', 'turn this line into a block heading')}
          {style('analytic', 'Analytic', 'pv an', 'turn this line into an analytic, a tag with no card')}{style('undertag', 'Undertag', 'ut', 'turn this line into an undertag, the note under a tag')}
        </div>
        <div className="g">
          {mark('cite', 'Cite', 'pv', 'mark the selection as the cite')}{mark('underline', 'Underline', 'u', 'underline the selection')}
          {mark('emphasis', 'Emphasis', 'pv u box', 'bold, underline and box the selection')}
          <button className="b" title={titled('Clear', 'clear', 'remove formatting from the selection, or this line')} onMouseDown={(e) => { e.preventDefault(); run(commandOf('clear')); }}>Clear</button>
        </div>
        <div className="g">
          {pair('highlight', <SvgIcon name="pen" />, titled('Highlight', 'highlight', 'highlight the selection. With nothing selected, turns on a paintbrush'), () => props.onColor('highlight'), swatch('highlight'), props.brush === 'highlight')}
          {pair('shading', <SvgIcon name="bucket" />, titled('Background color', 'shading', 'shade the selection'), () => props.onColor('shading'), swatch('shading'), props.brush === 'shading')}
          {pair('font', <b className="fa">A</b>, 'Font color: color the selection\'s text', () => applyFont(fontColor), fontColor ?? 'var(--u-tx)')}
          <button className="b sm" data-tour="shrink" title={titled('Shrink', 'shrink', pref(P.smartShrink) ? 'Smart Shrink: unread paragraphs to 5 pt, unread words between read ones to 8 pt' : 'make the text you don\'t read smaller. Press again to shrink more')} onMouseDown={(e) => { e.preventDefault(); run(commandOf('shrink')); }}>Shrink</button>
          <button className="b fsz" data-pop="size" title="Font size: pick a size for the selection" aria-label={`Font size ${fontSize ?? 11} pt`} aria-haspopup="menu" aria-expanded={pop?.kind === 'size'}
            onMouseDown={(e) => { e.preventDefault(); openPop('size', e.currentTarget); }}>{fontSize ?? 11}<SvgIcon name="caret" /></button>
          <button className="b sz" title={`Bigger: one point bigger (now ${fontSize ?? 11} pt)`} onMouseDown={(e) => { e.preventDefault(); bump(1); }}>A<SvgIcon name="up" /></button>
          <button className="b sz" title={`Smaller: one point smaller (now ${fontSize ?? 11} pt)`} onMouseDown={(e) => { e.preventDefault(); bump(-1); }}>A<SvgIcon name="caret" /></button>
        </div>
        <div className="g tl">
          {menuBtn('doc', 'Doc', 'Doc tools: cleanup for the whole document')}
          {menuBtn('card', 'Card', 'Card tools: condense, extract and convert the card at the cursor')}
        </div>
        <div className="end">
          <button className={`b timer clock${low('speech')}`} data-on={clocks.on === 'speech' || undefined} aria-haspopup="dialog" aria-expanded={timerOpen}
            title={`Timer: ${rc.speeches[clocks.idx].name}. Click to open the timer window, with both sides' prep. Right-click to reset`}
            onMouseDown={(e) => { e.preventDefault(); if (e.button === 0) setTimerReq((n) => n + 1); }}
            onContextMenu={(e) => { e.preventDefault(); rc.reset('speech'); }}>
            <Stopwatch left={clocks.speech / rc.speeches[clocks.idx].sec} />{clock(clocks.speech)}
          </button>
          <TimerWindow req={timerReq} onOpen={setTimerOpen} rc={rc} low={lowSec} />
          {props.who}
          {pref(P.showSend) && (
            <button className="b" title={titled('Send to speech', 'sendToSpeech', 'copy the selection, or the card or section at the caret, into the speech doc. The file isn\'t changed. Change the key in Settings > Keybindings')} onMouseDown={(e) => { e.preventDefault(); props.onSend(); }}>Send</button>
          )}
          {showPrep && (
            <button className={`b timer prep${low('our')}`} data-on={clocks.on === 'our' || undefined} title="Our prep: click to start or pause. Right-click to reset"
              onMouseDown={(e) => { e.preventDefault(); if (e.button === 0) rc.toggle('our'); }}
              onContextMenu={(e) => { e.preventDefault(); rc.reset('our'); }}>
              Prep {clock(clocks.our)}
            </button>
          )}
        </div>
      </div>
      {pop && (
        <div ref={popRef} key={pop.kind} className={`pop${pop.kind === 'size' ? ' sizes' : pop.kind === 'doc' || pop.kind === 'card' ? ' menu' : ''}`} role="menu" aria-label={pop.kind === 'doc' ? 'Doc tools' : pop.kind === 'card' ? 'Card tools' : undefined} style={{ top: pop.y }}>
          {pop.kind === 'doc' ? toolMenu(DOC_TOOLS)
            : pop.kind === 'card' ? toolMenu(CARD_TOOLS)
            : pop.kind === 'size'
            ? SIZES.map((n) => (
              <button key={n} className="szi" role="menuitem" aria-current={(fontSize ?? 11) === n || undefined}
                onMouseDown={(e) => { e.preventDefault(); setPop(null); setSize(n); }}>{n}</button>
            ))
            : pop.kind === 'font'
            ? FONT_COLORS.map(([c, n]) => (
              <button key={n} className="sw" role="menuitem" aria-label={n} title={n} aria-current={fontColor === c || undefined} style={{ background: c ?? '#222222' }}
                onMouseDown={(e) => { e.preventDefault(); setFontColor(c); if (c) safeSet('falcon.fontColor', c); else localStorage.removeItem('falcon.fontColor'); setPop(null); applyFont(c); }} />
            ))
            : <>
              <button className="sw none" role="menuitem" aria-label={pop.kind === 'highlight' ? 'No highlight' : 'No background'} title={pop.kind === 'highlight' ? 'No highlight' : 'No background'}
                aria-current={activeColors[pop.kind] === null || undefined} onMouseDown={(e) => { e.preventDefault(); props.onPick(pop.kind as 'highlight', null); setPop(null); }} />
              {(pop.kind === 'highlight' ? Object.entries(HIGHLIGHTS).map(([n, css]) => [n, css, HIGHLIGHT_NAMES[n]]) : SHADES.map(([c, name]) => [c, c, name])).map(([n, css, name]) => (
                <button key={n} className="sw" role="menuitem" aria-label={name} title={name} aria-current={activeColors[pop.kind as 'highlight'] === n || undefined} style={{ background: css }}
                  onMouseDown={(e) => { e.preventDefault(); props.onPick(pop.kind as 'highlight', n); setPop(null); }} />
              ))}
            </>}
        </div>
      )}
    </header>
  );
}
