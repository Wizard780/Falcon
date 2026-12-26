import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Node as PMNode } from 'prosemirror-model';
import { bridge } from '../editor/host';
import type { SaveMode } from '../editor/save-modes';
import { P, onPrefs, pref } from '../editor/prefs';
import type {
  CaselistCite,
  CaselistItem,
  CaselistRound,
  CaselistSchool,
  CaselistTarget,
  CaselistTeam,
  CaselistTeamData,
  DebateAuthStatus,
  JudgeCandidate,
  JudgeParadigm,
  ParadigmLookupResult,
  TabroomRound,
  WikiHit,
  WikiSearchProgress,
} from '../debate/types';
import {
  defaultSpeechForSide,
  displayCaselistSide,
  draftRoundReportFromDoc,
  exportDocForCaselist,
  formatSpeechDocName,
  isPfCaselist,
  normalizeSideCode,
  normalizeSideLabel,
  resolveCaselistFilename,
  speechPresetsForSide,
  type CaselistFilenameMissingField,
} from '../debate/naming';
import { formatDecisionBadge } from '../debate/decisions';
import {
  citePreviewText,
  filterCites,
  formatCiteForClipboard,
  formatCiteRoundMeta,
  groupCitesByRound,
  isLongTeamNote,
  parseCiteBlocks,
  tokenizeInlineText,
} from '../debate/scout-format';
import {
  formatDebateAccountLabel,
  formatCircuitLabel,
  friendlyDebateError,
  getCaselistTarget,
  getDemoRound,
  getScoutCaselist,
  getWikiScope,
  setCaselistTarget,
  setScoutCaselist,
  setWikiScope as persistWikiScope,
} from '../debate/state';
import {
  extractYearOptions,
  filterTabroomRounds,
  formatRoundDateHint,
  formatRoundLabel,
  getDefaultExpandedKeys,
  groupTabroomRounds,
  type RoundSideFilter,
} from '../debate/rounds';
import { Accordion, AccordionItem } from './Accordion';
import { SvgIcon } from './icons';
import {
  DB_PANEL_DEFAULT_W,
  DB_PANEL_DRAG_THRESHOLD,
  DB_PANEL_MAX_W,
  DB_PANEL_MIN_W,
  clampPanelWidth,
  detachRectForDrag,
  dragPanelRect,
  loadDebatePanelState,
  readPanelBounds,
  resizePanelRect,
  resolvePanelRect,
  saveDebatePanelState,
  type DebatePanelState,
  type PanelBounds,
  type PanelRect,
  type ResizeEdge,
} from './debate-panel';
import './debate.css';

export type DebateTab = 'round' | 'scout' | 'wiki' | 'disclose';

export interface OpenDocSummary {
  id: number;
  name: string;
  path?: string;
  dirty: boolean;
  speech: boolean;
}

export interface DebateDrawerProps {
  open: boolean;
  tab: DebateTab;
  onTab: (tab: DebateTab) => void;
  onClose: () => void;
  activeRound: TabroomRound | null;
  onSetActiveRound: (round: TabroomRound | null) => void;
  paradigm: ParadigmLookupResult | null;
  paradigmLoading: boolean;
  paradigmError: string | null;
  onSelectJudge: (judge: JudgeCandidate) => void;
  onRefreshParadigm: () => void;
  stripHidden: boolean;
  onToggleStrip: (hidden: boolean) => void;
  loggedIn: boolean;
  auth?: DebateAuthStatus;
  onAuthChange: (status: DebateAuthStatus) => void;
  scoutRequest: { opponent: string; nonce: number } | null;
  docs: OpenDocSummary[];
  activeDocId: number;
  speechDocId: number | null;
  getDocNode: (docId: number) => PMNode | null;
  onOpenBytes: (bytes: Uint8Array, filename: string) => Promise<void>;
  onNewSpeechDoc: (speech: string) => void;
  onRenameSpeechDoc: (speech: string) => void;
  flash: (msg: string) => void;
}

const FALLBACK_CASELISTS: CaselistItem[] = [
  { name: 'ndtceda26', label: 'College Policy 25–26', event: 'cx' },
  { name: 'hspolicy26', label: 'HS Policy 25–26', event: 'cx' },
  { name: 'hsld26', label: 'HS LD 25–26', event: 'ld' },
  { name: 'hspf26', label: 'HS Public Forum 25–26', event: 'pf' },
  { name: 'nfald26', label: 'NFA LD 25–26', event: 'ld' },
];

const OPENEV_CIRCUIT: CaselistItem = {
  name: 'openev',
  label: 'Open Evidence (Camp Files)',
};

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function wikiHitBadge(hit: WikiHit): { label: string; cls: string } | null {
  if (hit.type === 'openev' || hit.caselist.toLowerCase() === 'openev') {
    return hit.path ? { label: 'File', cls: 'doc' } : null;
  }
  switch (hit.type) {
    case 'file':
      return { label: 'Doc', cls: 'doc' };
    case 'cite':
      return { label: 'Cite', cls: 'cite' };
    case 'team':
      return { label: 'Team', cls: 'team' };
    case 'round':
    case 'recent':
      return hit.path ? { label: 'Doc', cls: 'doc' } : { label: 'Round', cls: 'round' };
    default:
      return null;
  }
}

const EXPORT_MODES: { id: SaveMode; label: string; hint: string }[] = [
  { id: 'send', label: 'Send', hint: 'Strips analytics and undertags (recommended for disclosure).' },
  { id: 'asis', label: 'As-Is', hint: 'Uploads the full document exactly as edited.' },
  { id: 'marked', label: 'Marked', hint: 'Only cards marked with red text.' },
  { id: 'read', label: 'Read', hint: 'Only underlined and highlighted text read aloud.' },
];

function isMultiple(p: ParadigmLookupResult | null): p is { multiple: true; candidates: JudgeCandidate[] } {
  return !!p && 'multiple' in p && p.multiple === true;
}

function formatMissingFields(fields: CaselistFilenameMissingField[]): string {
  if (fields.length === 0) return '';
  if (fields.length === 1) return fields[0];
  if (fields.length === 2) return `${fields[0]} and ${fields[1]}`;
  return `${fields.slice(0, -1).join(', ')}, and ${fields[fields.length - 1]}`;
}

const CITES_PAGE_SIZE = 30;

function sideLabelsForReport(side: string): [string, string] {
  const code = normalizeSideCode(side);
  if (code === 'A') return ['1AC', '2AR'];
  if (code === 'N') return ['1NC', '2NR'];
  return ['Args', 'Final'];
}

const DOCKED_EXTRA_EDGES: ResizeEdge[] = ['n', 's', 'nw', 'sw'];
const FLOAT_EXTRA_EDGES: ResizeEdge[] = ['e', 'ne', 'se'];
const INTERACTIVE_SEL = 'button, a, input, select, textarea, [data-no-drag]';

interface ActiveGesture {
  mode: 'docked' | 'floating';
  rect: PanelRect;
  tx: number;
  ty: number;
  interacting: boolean;
  cancel: () => void;
}

function applyDrawerRect(el: HTMLElement, mode: 'docked' | 'floating', rect: PanelRect, tx = 0, ty = 0) {
  if (mode === 'floating') {
    el.dataset.floating = '';
    el.style.left = `${rect.x}px`;
    el.style.top = `${rect.y}px`;
    el.style.width = `${rect.width}px`;
    el.style.height = `${rect.height}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.style.transform = tx !== 0 || ty !== 0 ? `translate3d(${tx}px, ${ty}px, 0)` : '';
  } else {
    delete el.dataset.floating;
    el.style.left = '';
    el.style.top = '';
    el.style.height = '';
    el.style.right = '';
    el.style.bottom = '';
    el.style.transform = '';
    el.style.width = `${rect.width}px`;
  }
}

function boundsEqual(a: PanelBounds, b: PanelBounds) {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

function useDebatePanel(open: boolean) {
  const drawerRef = useRef<HTMLElement>(null);
  const [panelState, setPanelState] = useState<DebatePanelState>(loadDebatePanelState);
  const [panelBounds, setPanelBounds] = useState<PanelBounds>(() => readPanelBounds());
  const panelStateRef = useRef(panelState);
  panelStateRef.current = panelState;
  const panelBoundsRef = useRef(panelBounds);
  panelBoundsRef.current = panelBounds;
  const activeRef = useRef<ActiveGesture | null>(null);

  const syncBounds = useCallback(() => {
    const next = readPanelBounds();
    setPanelBounds((prev) => (boundsEqual(prev, next) ? prev : next));
  }, []);

  useLayoutEffect(() => {
    if (open) syncBounds();
  }, [open, syncBounds]);

  useEffect(() => {
    window.addEventListener('resize', syncBounds);
    const strip = document.querySelector('.fstrip');
    const ro = strip && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncBounds) : null;
    if (ro && strip) ro.observe(strip);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncBounds) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    return () => {
      window.removeEventListener('resize', syncBounds);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [syncBounds]);

  useEffect(() => {
    if (!open) activeRef.current?.cancel();
  }, [open]);

  useEffect(() => () => activeRef.current?.cancel(), []);

  const commitState = useCallback((next: DebatePanelState, bounds: PanelBounds) => {
    setPanelBounds((prev) => (boundsEqual(prev, bounds) ? prev : bounds));
    setPanelState(next);
    saveDebatePanelState(next);
  }, []);

  const dockPanel = useCallback(() => {
    activeRef.current?.cancel();
    const bounds = readPanelBounds();
    const cur = panelStateRef.current;
    const next: DebatePanelState = {
      ...cur,
      mode: 'docked',
      width: clampPanelWidth(cur.width, bounds),
    };
    if (drawerRef.current) applyDrawerRect(drawerRef.current, 'docked', resolvePanelRect(next, bounds));
    commitState(next, bounds);
  }, [commitState]);

  const resetWidth = useCallback(() => {
    activeRef.current?.cancel();
    const bounds = readPanelBounds();
    const cur = panelStateRef.current;
    const width = clampPanelWidth(DB_PANEL_DEFAULT_W, bounds);
    let next: DebatePanelState;
    if (cur.mode === 'docked') {
      next = { ...cur, width };
    } else {
      const curRect = resolvePanelRect(cur, bounds);
      const rightEdge = curRect.x + curRect.width;
      const maxX = Math.max(bounds.left, bounds.right - width);
      const x = Math.round(Math.min(Math.max(rightEdge - width, bounds.left), maxX));
      next = { ...cur, width, x };
    }
    if (drawerRef.current) applyDrawerRect(drawerRef.current, next.mode, resolvePanelRect(next, bounds));
    commitState(next, bounds);
  }, [commitState]);

  const onHeaderDoubleClick = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement | null)?.closest(INTERACTIVE_SEL)) return;
    if (panelStateRef.current.mode === 'floating') dockPanel();
    else if (panelStateRef.current.width !== DB_PANEL_DEFAULT_W) resetWidth();
  }, [dockPanel, resetWidth]);

  const onHeaderPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0 || (e.pointerType === 'touch' && e.isPrimary === false)) return;
    if ((e.target as HTMLElement | null)?.closest(INTERACTIVE_SEL)) return;
    const el = drawerRef.current;
    if (!el) return;

    e.preventDefault();
    activeRef.current?.cancel();

    const bounds = readPanelBounds();
    const prevState = panelStateRef.current;
    const baseRect = prevState.mode === 'docked'
      ? detachRectForDrag(prevState, bounds)
      : resolvePanelRect(prevState, bounds);
    const startX = e.clientX;
    const startY = e.clientY;
    const handle = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    let moved = false;
    let currentRect = baseRect;

    try { handle.setPointerCapture?.(pointerId); } catch { /* synthetic events */ }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onFinish);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onFinish);
      window.removeEventListener('keydown', onKeyDown, true);
      try { handle.releasePointerCapture?.(pointerId); } catch { /* ignore */ }
      delete el.dataset.interacting;
      delete document.documentElement.dataset.dbDrag;
      el.style.transform = '';
      activeRef.current = null;
    };

    const onCancel = () => {
      cleanup();
      if (moved) applyDrawerRect(el, prevState.mode, resolvePanelRect(prevState, panelBoundsRef.current));
    };

    const onKeyDown = (k: KeyboardEvent) => {
      if (k.key === 'Escape') {
        k.preventDefault();
        k.stopPropagation();
        onCancel();
      }
    };

    const onMove = (m: PointerEvent) => {
      const rawDx = m.clientX - startX;
      const rawDy = m.clientY - startY;
      if (!moved) {
        if (Math.hypot(rawDx, rawDy) < DB_PANEL_DRAG_THRESHOLD) return;
        moved = true;
        el.dataset.interacting = '';
        document.documentElement.dataset.dbDrag = '';
        applyDrawerRect(el, 'floating', baseRect, 0, 0);
      }
      currentRect = dragPanelRect(baseRect, rawDx, rawDy, bounds);
      const tx = currentRect.x - baseRect.x;
      const ty = currentRect.y - baseRect.y;
      el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      activeRef.current = { mode: 'floating', rect: baseRect, tx, ty, interacting: true, cancel: onCancel };
    };

    const onFinish = () => {
      cleanup();
      if (!moved) return;
      applyDrawerRect(el, 'floating', currentRect, 0, 0);
      commitState({
        mode: 'floating',
        width: currentRect.width,
        height: currentRect.height,
        x: currentRect.x,
        y: currentRect.y,
      }, bounds);
    };

    activeRef.current = {
      mode: prevState.mode,
      rect: resolvePanelRect(prevState, bounds),
      tx: 0,
      ty: 0,
      interacting: false,
      cancel: onCancel,
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onFinish);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onFinish);
    window.addEventListener('keydown', onKeyDown, true);
  }, [commitState]);

  const onResizePointerDown = useCallback((edge: ResizeEdge) => (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.pointerType === 'touch' && e.isPrimary === false)) return;
    const el = drawerRef.current;
    if (!el) return;

    e.preventDefault();
    e.stopPropagation();
    activeRef.current?.cancel();

    const bounds = readPanelBounds();
    const prevState = panelStateRef.current;
    const staysDocked = prevState.mode === 'docked' && edge === 'w';
    const targetMode: 'docked' | 'floating' = staysDocked ? 'docked' : 'floating';
    const startRect = resolvePanelRect(prevState, bounds);
    const startX = e.clientX;
    const startY = e.clientY;
    const handle = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    let moved = false;
    let currentRect = startRect;

    try { handle.setPointerCapture?.(pointerId); } catch { /* synthetic events */ }

    el.dataset.interacting = '';
    handle.dataset.active = '';
    document.documentElement.dataset.dbResize = edge;

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onFinish);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onFinish);
      window.removeEventListener('keydown', onKeyDown, true);
      try { handle.releasePointerCapture?.(pointerId); } catch { /* ignore */ }
      delete el.dataset.interacting;
      delete handle.dataset.active;
      delete document.documentElement.dataset.dbResize;
      activeRef.current = null;
    };

    const onCancel = () => {
      cleanup();
      if (moved) applyDrawerRect(el, prevState.mode, resolvePanelRect(prevState, panelBoundsRef.current));
    };

    const onKeyDown = (k: KeyboardEvent) => {
      if (k.key === 'Escape') {
        k.preventDefault();
        k.stopPropagation();
        onCancel();
      }
    };

    const onMove = (m: PointerEvent) => {
      const dx = m.clientX - startX;
      const dy = m.clientY - startY;
      if (!moved && dx === 0 && dy === 0) return;
      moved = true;
      currentRect = resizePanelRect(startRect, edge, dx, dy, bounds);
      applyDrawerRect(el, targetMode, currentRect, 0, 0);
      activeRef.current = { mode: targetMode, rect: currentRect, tx: 0, ty: 0, interacting: true, cancel: onCancel };
    };

    const onFinish = () => {
      cleanup();
      if (!moved) return;
      const nextState: DebatePanelState = targetMode === 'docked'
        ? { ...prevState, mode: 'docked', width: currentRect.width }
        : {
          mode: 'floating',
          width: currentRect.width,
          height: currentRect.height,
          x: currentRect.x,
          y: currentRect.y,
        };
      commitState(nextState, bounds);
    };

    activeRef.current = { mode: prevState.mode, rect: startRect, tx: 0, ty: 0, interacting: true, cancel: onCancel };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onFinish);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onFinish);
    window.addEventListener('keydown', onKeyDown, true);
  }, [commitState]);

  const onWestKeyDown = useCallback((e: React.KeyboardEvent) => {
    const bounds = readPanelBounds();
    const cur = panelStateRef.current;
    const curRect = resolvePanelRect(cur, bounds);
    let nextRect: PanelRect | null = null;
    if (e.key === 'ArrowLeft') nextRect = resizePanelRect(curRect, 'w', -16, 0, bounds);
    else if (e.key === 'ArrowRight') nextRect = resizePanelRect(curRect, 'w', 16, 0, bounds);
    else if (e.key === 'Home') nextRect = resizePanelRect(curRect, 'w', curRect.width - DB_PANEL_MIN_W, 0, bounds);
    else if (e.key === 'End') nextRect = resizePanelRect(curRect, 'w', curRect.width - DB_PANEL_MAX_W, 0, bounds);
    if (!nextRect) return;
    e.preventDefault();
    const nextState: DebatePanelState = cur.mode === 'docked'
      ? { ...cur, width: nextRect.width }
      : { ...cur, width: nextRect.width, x: nextRect.x };
    if (drawerRef.current) applyDrawerRect(drawerRef.current, nextState.mode, resolvePanelRect(nextState, bounds));
    commitState(nextState, bounds);
  }, [commitState]);

  const effectiveRect = useMemo(
    () => resolvePanelRect(panelState, panelBounds),
    [panelState, panelBounds],
  );
  const live = activeRef.current;
  const renderMode = live ? live.mode : panelState.mode;
  const renderRect = live ? live.rect : effectiveRect;
  const isFloating = renderMode === 'floating';

  const drawerStyle: React.CSSProperties = isFloating
    ? {
      left: `${renderRect.x}px`,
      top: `${renderRect.y}px`,
      width: `${renderRect.width}px`,
      height: `${renderRect.height}px`,
      right: 'auto',
      bottom: 'auto',
      ...(live && (live.tx !== 0 || live.ty !== 0)
        ? { transform: `translate3d(${live.tx}px, ${live.ty}px, 0)` }
        : undefined),
    }
    : {
      width: `${renderRect.width}px`,
    };

  return {
    drawerRef,
    isFloating,
    isInteracting: !!live?.interacting,
    width: renderRect.width,
    drawerStyle,
    dockPanel,
    resetWidth,
    onHeaderPointerDown,
    onHeaderDoubleClick,
    onResizePointerDown,
    onWestKeyDown,
  };
}

function RichText({
  text,
  markdown = false,
  onCopyEmail,
}: {
  text: string;
  markdown?: boolean;
  onCopyEmail: (email: string) => void;
}) {
  const tokens = useMemo(() => tokenizeInlineText(text, { markdown }), [text, markdown]);
  return (
    <>
      {tokens.map((tok, idx) => {
        if (tok.type === 'link') {
          return (
            <a
              key={idx}
              className="db-inline-link"
              href={tok.href}
              target="_blank"
              rel="noreferrer"
            >
              {tok.label}
            </a>
          );
        }
        if (tok.type === 'email') {
          return (
            <button
              key={idx}
              type="button"
              className="db-inline-email"
              title={`Copy ${tok.value}`}
              onClick={() => onCopyEmail(tok.value)}
            >
              {tok.value}
            </button>
          );
        }
        if (tok.type === 'strong') return <strong key={idx}>{tok.value}</strong>;
        if (tok.type === 'em') return <em key={idx}>{tok.value}</em>;
        return <span key={idx}>{tok.value}</span>;
      })}
    </>
  );
}

function CiteContent({
  text,
  onCopyEmail,
}: {
  text: string;
  onCopyEmail: (email: string) => void;
}) {
  const blocks = useMemo(() => parseCiteBlocks(text), [text]);
  if (!blocks.length) return null;
  return (
    <div className="db-cite-body">
      {blocks.map((b, idx) => {
        if (b.kind === 'heading') {
          return (
            <div key={idx} className={`db-cite-h db-cite-h${b.level}`}>
              <RichText text={b.text} markdown onCopyEmail={onCopyEmail} />
            </div>
          );
        }
        if (b.kind === 'bullet') {
          return (
            <div key={idx} className="db-cite-bullet">
              <span className="db-cite-dot" aria-hidden="true">•</span>
              <span><RichText text={b.text} markdown onCopyEmail={onCopyEmail} /></span>
            </div>
          );
        }
        if (b.kind === 'rule') return <hr key={idx} className="db-cite-rule" />;
        return (
          <p key={idx} className="db-cite-p">
            <RichText text={b.text} markdown onCopyEmail={onCopyEmail} />
          </p>
        );
      })}
    </div>
  );
}

export const DebateDrawer = memo(function DebateDrawer(props: DebateDrawerProps) {
  const {
    open, tab, onTab, onClose,
    activeRound, onSetActiveRound,
    paradigm, paradigmLoading, paradigmError, onSelectJudge, onRefreshParadigm,
    stripHidden, onToggleStrip,
    onAuthChange, scoutRequest,
    docs, activeDocId, speechDocId, getDocNode, onOpenBytes,
    onNewSpeechDoc, onRenameSpeechDoc, flash,
  } = props;

  const debate = bridge.debate;
  const hasBridge = !!debate;
  const panel = useDebatePanel(open);

  // ---------- Auth & Local Library ----------
  const [auth, setAuth] = useState<DebateAuthStatus>(() => (
    props.auth ? { ...props.auth, loggedIn: props.loggedIn } : { loggedIn: props.loggedIn }
  ));
  useEffect(() => {
    setAuth((prev) => {
      if (props.auth) {
        if (
          prev.loggedIn === props.loggedIn &&
          prev.name === props.auth.name &&
          prev.email === props.auth.email &&
          prev.hasTabroomCookies === props.auth.hasTabroomCookies &&
          prev.hasCaselistToken === props.auth.hasCaselistToken
        ) {
          return prev;
        }
        return { ...props.auth, loggedIn: props.loggedIn };
      }
      return prev.loggedIn === props.loggedIn ? prev : { ...prev, loggedIn: props.loggedIn };
    });
  }, [props.loggedIn, props.auth]);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountWrapRef = useRef<HTMLDivElement>(null);
  const accountBtnRef = useRef<HTMLButtonElement>(null);
  const [showSignIn, setShowSignIn] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !auth.loggedIn) setAccountMenuOpen(false);
  }, [open, auth.loggedIn]);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!accountWrapRef.current?.contains(e.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAccountMenuOpen(false);
        accountBtnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [accountMenuOpen]);

  const [localIndexed, setLocalIndexed] = useState<number>(0);
  const [wikiWaitDeadline, setWikiWaitDeadline] = useState<number>(0);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const [speechTemplate, setSpeechTemplate] = useState(() => pref(P.speechNameTemplate));
  useEffect(() => onPrefs(() => setSpeechTemplate(pref(P.speechNameTemplate))), []);

  const [caselists, setCaselists] = useState<CaselistItem[]>(FALLBACK_CASELISTS);
  const caselistsLoadedRef = useRef(false);

  // ---------- Tab 1: Round ----------
  const [rounds, setRounds] = useState<TabroomRound[]>([]);
  const [roundsLoading, setRoundsLoading] = useState(false);
  const [roundsError, setRoundsError] = useState<string | null>(null);
  const [roundQuery, setRoundQuery] = useState('');
  const [roundYearFilter, setRoundYearFilter] = useState<string>('all');
  const [roundSideFilter, setRoundSideFilter] = useState<RoundSideFilter>('all');
  const [expandedYears, setExpandedYears] = useState<Set<string>>(() => new Set());
  const [expandedTournaments, setExpandedTournaments] = useState<Set<string>>(() => new Set());
  const preSearchExpandedRef = useRef<{ years: Set<string>; tournaments: Set<string> } | null>(null);
  const wasSearchingRef = useRef(false);
  const activeRoundIdRef = useRef<string | number | null>(activeRound?.id ?? null);
  activeRoundIdRef.current = activeRound?.id ?? null;

  const [editOpen, setEditOpen] = useState(false);
  const [draftRound, setDraftRound] = useState<{
    tournament: string; round: string; side: string; opponent: string; judge: string; room: string;
  }>({ tournament: '', round: '', side: 'Aff', opponent: '', judge: '', room: '' });

  const yearOptions = useMemo(() => extractYearOptions(rounds), [rounds]);
  const effectiveYearFilter = useMemo(
    () => (roundYearFilter === 'all' || yearOptions.some((o) => o.key === roundYearFilter) ? roundYearFilter : 'all'),
    [roundYearFilter, yearOptions],
  );
  const allGroupedRounds = useMemo(() => groupTabroomRounds(rounds), [rounds]);
  const filteredRounds = useMemo(
    () => filterTabroomRounds(rounds, {
      year: effectiveYearFilter,
      side: roundSideFilter,
      query: roundQuery,
    }),
    [rounds, effectiveYearFilter, roundSideFilter, roundQuery],
  );
  const groupedRounds = useMemo(
    () => groupTabroomRounds(filteredRounds, { allRounds: rounds }),
    [filteredRounds, rounds],
  );
  const hasActiveRoundFilters = effectiveYearFilter !== 'all' || roundSideFilter !== 'all' || roundQuery.trim().length > 0;

  // Reset default accordion expansion whenever the pulled rounds list changes
  useEffect(() => {
    const defaults = getDefaultExpandedKeys(allGroupedRounds, activeRoundIdRef.current);
    setExpandedYears(defaults.years);
    setExpandedTournaments(defaults.tournaments);
    preSearchExpandedRef.current = null;
    wasSearchingRef.current = false;
  }, [allGroupedRounds]);

  // Auto-expand matching groups while searching, and restore prior open state when search clears
  const trimmedRoundQuery = roundQuery.trim();
  useEffect(() => {
    const isSearching = trimmedRoundQuery.length > 0;
    if (isSearching) {
      if (!wasSearchingRef.current) {
        preSearchExpandedRef.current = {
          years: new Set(expandedYears),
          tournaments: new Set(expandedTournaments),
        };
        wasSearchingRef.current = true;
      }
      setExpandedYears(new Set(groupedRounds.map((y) => y.key)));
      setExpandedTournaments(new Set(groupedRounds.flatMap((y) => y.tournaments.map((t) => t.key))));
    } else if (wasSearchingRef.current) {
      wasSearchingRef.current = false;
      const saved = preSearchExpandedRef.current;
      preSearchExpandedRef.current = null;
      if (saved) {
        const nextYears = new Set(saved.years);
        const nextTourns = new Set(saved.tournaments);
        const hasVisibleOpen = groupedRounds.some(
          (y) => nextYears.has(y.key) && y.tournaments.some((t) => nextTourns.has(t.key)),
        );
        if (!hasVisibleOpen && groupedRounds[0]) {
          nextYears.add(groupedRounds[0].key);
          if (groupedRounds[0].tournaments[0]) nextTourns.add(groupedRounds[0].tournaments[0].key);
        }
        setExpandedYears(nextYears);
        setExpandedTournaments(nextTourns);
      }
    }
    // Intentionally react only to search text & matched groups (not manual accordion clicks)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmedRoundQuery, groupedRounds]);

  const handleRoundYearFilterChange = (nextYear: string) => {
    setRoundYearFilter(nextYear);
    if (nextYear === 'all') return;
    const matchYear = allGroupedRounds.find((y) => y.key === nextYear);
    if (!matchYear) return;
    setExpandedYears((prev) => {
      const next = new Set(prev);
      next.add(matchYear.key);
      return next;
    });
    setExpandedTournaments((prev) => {
      const hasOpenInYear = matchYear.tournaments.some((t) => prev.has(t.key));
      if (hasOpenInYear || !matchYear.tournaments[0]) return prev;
      const next = new Set(prev);
      next.add(matchYear.tournaments[0].key);
      return next;
    });
  };

  const handleRoundSideFilterChange = (nextSide: RoundSideFilter) => {
    setRoundSideFilter(nextSide);
    if (nextSide === 'all') return;
    const nextFiltered = filterTabroomRounds(rounds, {
      year: effectiveYearFilter,
      side: nextSide,
      query: roundQuery,
    });
    const nextGroups = groupTabroomRounds(nextFiltered, { allRounds: rounds });
    if (!nextGroups.length) return;
    const anyVisibleOpen = nextGroups.some(
      (y) => expandedYears.has(y.key) && y.tournaments.some((t) => expandedTournaments.has(t.key)),
    );
    if (!anyVisibleOpen) {
      const firstYear = nextGroups[0];
      setExpandedYears((prev) => new Set(prev).add(firstYear.key));
      if (firstYear.tournaments[0]) {
        setExpandedTournaments((prev) => new Set(prev).add(firstYear.tournaments[0].key));
      }
    }
  };

  const resetRoundFilters = () => {
    setRoundQuery('');
    setRoundYearFilter('all');
    setRoundSideFilter('all');
  };

  const visibleYearKeys = useMemo(() => groupedRounds.map((y) => y.key), [groupedRounds]);
  const visibleTournamentKeys = useMemo(
    () => groupedRounds.flatMap((y) => y.tournaments.map((t) => t.key)),
    [groupedRounds],
  );
  const allVisibleExpanded = visibleYearKeys.length > 0
    && visibleYearKeys.every((k) => expandedYears.has(k))
    && visibleTournamentKeys.every((k) => expandedTournaments.has(k));

  const toggleExpandAllRounds = () => {
    if (allVisibleExpanded) {
      setExpandedTournaments((prev) => {
        const next = new Set(prev);
        for (const k of visibleTournamentKeys) next.delete(k);
        return next;
      });
      if (visibleYearKeys.length > 1) {
        setExpandedYears((prev) => {
          const next = new Set(prev);
          for (const k of visibleYearKeys) next.delete(k);
          return next;
        });
      }
    } else {
      setExpandedYears((prev) => {
        const next = new Set(prev);
        for (const k of visibleYearKeys) next.add(k);
        return next;
      });
      setExpandedTournaments((prev) => {
        const next = new Set(prev);
        for (const k of visibleTournamentKeys) next.add(k);
        return next;
      });
    }
  };

  const presets = useMemo(() => speechPresetsForSide(activeRound?.side ?? ''), [activeRound?.side]);
  const [chosenSpeech, setChosenSpeech] = useState(() => defaultSpeechForSide(activeRound?.side ?? ''));
  useEffect(() => {
    setChosenSpeech((cur) => (presets.includes(cur) ? cur : defaultSpeechForSide(activeRound?.side ?? '')));
  }, [activeRound?.side, presets]);

  // ---------- Tab 2: Scout ----------
  const [scoutCaselist, setScoutCaselistState] = useState<string>(getScoutCaselist);
  const [scoutLoadedCaselist, setScoutLoadedCaselist] = useState<string>(getScoutCaselist);
  const [scoutInput, setScoutInput] = useState('');
  const [teamSuggestions, setTeamSuggestions] = useState<CaselistTeam[]>([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [scoutLoading, setScoutLoading] = useState(false);
  const [scoutError, setScoutError] = useState<string | null>(null);
  const [scoutMatch, setScoutMatch] = useState<CaselistTeam | null>(null);
  const [scoutCandidates, setScoutCandidates] = useState<CaselistTeam[]>([]);
  const [scoutRounds, setScoutRounds] = useState<CaselistRound[]>([]);
  const [scoutCites, setScoutCites] = useState<CaselistCite[]>([]);
  const [decisionsLoading, setDecisionsLoading] = useState(false);
  const [decisionsAuthRequired, setDecisionsAuthRequired] = useState(false);
  const [decisionsUnreachable, setDecisionsUnreachable] = useState(false);
  const [scoutTeamNotes, setScoutTeamNotes] = useState('');
  const [scoutNotesMeta, setScoutNotesMeta] = useState<{ updatedBy?: string | null; updatedAt?: string | null } | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [scoutSubtab, setScoutSubtab] = useState<'rounds' | 'cites'>('rounds');
  const [citeSideFilter, setCiteSideFilter] = useState<'all' | 'A' | 'N'>('all');
  const [citeQuery, setCiteQuery] = useState('');
  const [citesVisibleLimit, setCitesVisibleLimit] = useState(CITES_PAGE_SIZE);
  const [expandedCites, setExpandedCites] = useState<Record<string, boolean>>({});
  const [expandedRoundCites, setExpandedRoundCites] = useState<Record<string, boolean>>({});
  const [expandedReports, setExpandedReports] = useState<Record<string, boolean>>({});
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);

  // ---------- Tab 3: Wiki Search ----------
  const [wikiQuery, setWikiQuery] = useState('');
  const [wikiScope, setWikiScope] = useState<string[]>(getWikiScope);
  const [wikiFilter, setWikiFilter] = useState('');
  const [localHits, setLocalHits] = useState<WikiHit[]>([]);
  const [liveHits, setLiveHits] = useState<WikiHit[]>([]);
  const [wikiStatus, setWikiStatus] = useState<WikiSearchProgress['status'] | 'idle'>('idle');
  const [wikiHasSearched, setWikiHasSearched] = useState(false);
  const [wikiRateLimited, setWikiRateLimited] = useState(false);
  const [wikiError, setWikiError] = useState<string | null>(null);
  const [syncingIndex, setSyncingIndex] = useState(false);
  const syncingIndexRef = useRef(false);
  const wikiQueryRef = useRef(wikiQuery);
  wikiQueryRef.current = wikiQuery;
  const wikiScopeRef = useRef(wikiScope);
  wikiScopeRef.current = wikiScope;

  // ---------- Tab 4: Disclose ----------
  const [target, setTarget] = useState<CaselistTarget>(() => getCaselistTarget() ?? { caselist: getScoutCaselist(), school: '', team: '' });
  const [schools, setSchools] = useState<CaselistSchool[]>([]);
  const [schoolFilter, setSchoolFilter] = useState('');
  const [schoolsLoading, setSchoolsLoading] = useState(false);
  const [teams, setTeams] = useState<CaselistTeam[]>([]);
  const [teamsLoading, setTeamsLoading] = useState(false);

  const [discloseDocId, setDiscloseDocId] = useState<number>(() => speechDocId ?? activeDocId);
  const [exportMode, setExportMode] = useState<SaveMode>('send');
  const [discloseRound, setDiscloseRound] = useState({
    tournament: activeRound?.tournament ?? '',
    round: activeRound?.round ?? '',
    side: normalizeSideCode(activeRound?.side ?? '') === 'N' ? 'Neg' : 'Aff',
    opponent: activeRound?.opponent ?? '',
    judge: activeRound?.judge ?? '',
    report: '',
  });
  const [uploading, setUploading] = useState(false);
  const uploadingRef = useRef(false);
  const scoutSeqRef = useRef(0);
  const wikiSearchSeqRef = useRef(0);
  const wikiSearchActiveRef = useRef(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<{ filename: string; teamUrl: string } | null>(null);

  // Sync discloseDocId when open docs change
  useEffect(() => {
    if (!docs.some((d) => d.id === discloseDocId)) {
      setDiscloseDocId(speechDocId ?? activeDocId);
    }
  }, [docs, discloseDocId, speechDocId, activeDocId]);

  const selectedDoc = useMemo(
    () => docs.find((d) => d.id === discloseDocId) ?? docs.find((d) => d.id === activeDocId) ?? docs[0],
    [docs, discloseDocId, activeDocId],
  );

  const selectedCaselist = useMemo(
    () => caselists.find((c) => c.name === target.caselist),
    [caselists, target.caselist],
  );
  const targetEvent = selectedCaselist?.event ?? target.caselistEvent;
  const targetIsPf = isPfCaselist(target.caselist, targetEvent);
  const caselistFile = useMemo(
    () =>
      resolveCaselistFilename({
        caselist: target.caselist,
        event: targetEvent,
        school: target.school,
        team: target.team,
        side: discloseRound.side,
        tournament: discloseRound.tournament,
        round: discloseRound.round,
        fallback: selectedDoc?.name && selectedDoc.name !== 'Untitled' ? selectedDoc.name : undefined,
      }),
    [
      target.caselist,
      targetEvent,
      target.school,
      target.team,
      discloseRound.side,
      discloseRound.tournament,
      discloseRound.round,
      selectedDoc?.name,
    ],
  );

  // Sync draft editor when opening editor or switching to a different round (never clobber in-progress edits)
  const syncDraftFromRound = useCallback((r: TabroomRound | null) => {
    if (!r) return;
    setDraftRound({
      tournament: r.tournament ?? '',
      round: r.round ?? '',
      side: normalizeSideLabel(r.side) || r.side || 'Aff',
      opponent: r.opponent ?? '',
      judge: r.judge ?? '',
      room: r.room ?? '',
    });
  }, []);

  const editOpenRef = useRef(editOpen);
  editOpenRef.current = editOpen;
  const lastDraftRoundIdRef = useRef<string | number | null>(activeRound?.id ?? null);

  useEffect(() => {
    const nextId = activeRound?.id ?? null;
    const roundChanged = nextId !== lastDraftRoundIdRef.current;
    lastDraftRoundIdRef.current = nextId;
    if (activeRound && (!editOpenRef.current || roundChanged)) {
      syncDraftFromRound(activeRound);
    }
  }, [activeRound, syncDraftFromRound]);

  // Pre-fill Disclose round details when activeRound changes (if fields are empty or user clicks fill)
  const fillDiscloseFromActive = useCallback((r: TabroomRound | null) => {
    if (!r) return;
    setDiscloseRound((prev) => ({
      ...prev,
      tournament: r.tournament || prev.tournament,
      round: r.round || prev.round,
      side: normalizeSideLabel(r.side) === 'Neg' || normalizeSideLabel(r.side) === 'Con' ? 'Neg' : 'Aff',
      opponent: r.opponent || prev.opponent,
      judge: r.judge || prev.judge,
    }));
  }, []);

  useEffect(() => {
    if (activeRound) fillDiscloseFromActive(activeRound);
  }, [activeRound, fillDiscloseFromActive]);

  // Refresh local index count & auth when drawer opens
  const refreshIndexCount = useCallback(async () => {
    if (!debate) return;
    try {
      const r = await debate.rateLimitStatus();
      if (r.ok && Number.isFinite(r.rateLimit?.localIndexed)) {
        setLocalIndexed(r.rateLimit.localIndexed);
      }
    } catch { /* ignore */ }
  }, [debate]);

  const loadCaselists = useCallback(async () => {
    if (!debate || caselistsLoadedRef.current) return;
    try {
      const r = await debate.listCaselists();
      if (r.ok && r.caselists.length) {
        caselistsLoadedRef.current = true;
        setCaselists(r.caselists);
      }
    } catch { /* keep fallbacks */ }
  }, [debate]);

  useEffect(() => {
    if (!open || !debate) return;
    void debate.authStatus().then((r) => {
      if (r.ok) {
        setAuth(r);
        onAuthChange(r);
        if (r.loggedIn) void loadCaselists();
      }
    }).catch(() => {});
    void refreshIndexCount();
  }, [open, debate, onAuthChange, refreshIndexCount, loadCaselists]);

  // Live 1s countdown ticker ONLY while an active search is waiting on upstream pacing
  const wikiWaitSec = wikiStatus === 'waiting' && wikiWaitDeadline > nowTick
    ? Math.ceil((wikiWaitDeadline - nowTick) / 1000)
    : 0;

  useEffect(() => {
    if (!open || wikiStatus !== 'waiting' || wikiWaitDeadline <= Date.now()) return;
    setNowTick(Date.now());
    const t = window.setInterval(() => {
      const cur = Date.now();
      setNowTick(cur);
      if (cur >= wikiWaitDeadline) {
        window.clearInterval(t);
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [open, wikiStatus, wikiWaitDeadline]);

  // Focus email input imperatively (Preact autoFocus caveat)
  const showingSignInForm = hasBridge && (showSignIn || (!auth.loggedIn && tab !== 'round'));
  useEffect(() => {
    if (open && showingSignInForm) {
      requestAnimationFrame(() => emailRef.current?.focus());
    }
  }, [open, showingSignInForm]);

  // Subscribe to wiki search progress (ignore stale/cancelled search events)
  useEffect(() => {
    if (!debate) return;
    return debate.onSearchProgress((p) => {
      if (!wikiSearchActiveRef.current) return;
      setWikiStatus(p.status);
      if (p.status === 'waiting' && (p.waitingMs ?? 0) > 0) {
        const now = Date.now();
        setWikiWaitDeadline(now + (p.waitingMs ?? 0));
        setNowTick(now);
      } else {
        setWikiWaitDeadline(0);
      }
      if (p.rateLimit && Number.isFinite(p.rateLimit.localIndexed)) {
        setLocalIndexed(p.rateLimit.localIndexed);
      }
      if (p.localHits) setLocalHits(p.localHits);
      if (p.hits) setLiveHits(p.hits);
    });
  }, [debate]);

  // ---------- Auth Actions ----------
  const pullRounds = useCallback(async () => {
    if (!debate) return;
    setRoundsLoading(true);
    setRoundsError(null);
    try {
      const r = await debate.getRounds();
      if (!r.ok) {
        setRoundsError(friendlyDebateError(r.error, r.message));
        if (r.error === 'not_logged_in' || r.error === 'login_expired') {
          setAuth({ loggedIn: false });
          onAuthChange({ loggedIn: false });
          setShowSignIn(true);
        }
        return;
      }
      setRounds(r.rounds);
      if (r.rounds.length) {
        if (!activeRound) {
          const firstCurrent = r.rounds.find((x) => x.current) ?? r.rounds[0];
          onSetActiveRound(firstCurrent);
          onToggleStrip(false);
        } else {
          const refreshed = r.rounds.find((x) => String(x.id) === String(activeRound.id));
          if (refreshed) onSetActiveRound(refreshed);
        }
      }
      if (!r.rounds.length) {
        flash('No active or recent Tabroom rounds found.');
      }
    } catch (e) {
      setRoundsError((e as Error).message || 'Could not fetch rounds.');
    } finally {
      setRoundsLoading(false);
    }
  }, [debate, activeRound, onSetActiveRound, onToggleStrip, onAuthChange, flash]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!debate) return;
    if (!email.trim() || !password) {
      setAuthError('Enter your Tabroom email and password.');
      return;
    }
    setAuthBusy(true);
    setAuthError(null);
    try {
      const r = await debate.login({ email: email.trim(), password });
      if (!r.ok) {
        setAuthError(friendlyDebateError(r.error, r.message));
        return;
      }
      setPassword('');
      setAuth(r);
      onAuthChange(r);
      setShowSignIn(false);
      flash(`Signed in as ${formatDebateAccountLabel(r)}`);
      void loadCaselists();
      void refreshIndexCount();
      if (tab === 'round') void pullRounds();
    } catch (err) {
      setAuthError((err as Error).message || 'Sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLoginWindow = async () => {
    if (!debate) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const r = await debate.loginWindow();
      if (!r.ok) {
        setAuthError(friendlyDebateError(r.error, r.message));
        return;
      }
      if (r.cancelled) return;
      setAuth(r);
      onAuthChange(r);
      setShowSignIn(false);
      flash(`Signed in as ${formatDebateAccountLabel(r)}`);
      void loadCaselists();
      void refreshIndexCount();
      if (tab === 'round') void pullRounds();
    } catch (err) {
      setAuthError((err as Error).message || 'Browser sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    if (!debate) return;
    wikiSearchSeqRef.current++;
    wikiSearchActiveRef.current = false;
    scoutSeqRef.current++;
    setScoutLoading(false);
    setDecisionsLoading(false);
    setDecisionsAuthRequired(false);
    setDecisionsUnreachable(false);
    setWikiStatus('idle');
    setWikiWaitDeadline(0);
    try {
      await debate.logout();
      setAccountMenuOpen(false);
      setAuth({ loggedIn: false });
      onAuthChange({ loggedIn: false });
      setRounds([]);
      setRoundQuery('');
      setRoundYearFilter('all');
      setRoundSideFilter('all');
      flash('Signed out of Tabroom & openCaselist');
    } catch { /* ignore */ }
  };

  // ---------- Scout Actions ----------
  const copyText = useCallback((text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(
      () => flash(`Copied ${label}`),
      () => flash(`Could not copy ${label}`),
    );
  }, [flash]);

  const resolveScoutDecisions = useCallback(async (
    cl: string,
    team: CaselistTeam,
    loadedRounds: CaselistRound[],
    seq: number,
    refresh = false,
  ) => {
    if (!debate?.resolveDecisions || !loadedRounds.length) {
      if (scoutSeqRef.current === seq) {
        setDecisionsLoading(false);
        setDecisionsAuthRequired(false);
        setDecisionsUnreachable(false);
      }
      return;
    }
    setDecisionsLoading(true);
    setDecisionsAuthRequired(false);
    setDecisionsUnreachable(false);
    try {
      const r = await debate.resolveDecisions({
        caselist: cl,
        school: team.school,
        schoolLabel: team.schoolLabel,
        team: team.team,
        teamLabel: team.label,
        debaters: team.debaters,
        names: team.names,
        refresh,
        rounds: loadedRounds.map((rd) => ({
          id: rd.id,
          tournament: rd.tournament,
          round: rd.round,
          side: rd.side,
          opponent: rd.opponent,
          judge: rd.judge,
          report: rd.report,
        })),
      });
      if (scoutSeqRef.current !== seq) return;
      if (!r.ok) return;
      setDecisionsAuthRequired(Boolean(r.authRequired));
      setDecisionsUnreachable(Boolean(r.tabroomUnreachable));
      setScoutRounds((prev) =>
        prev.map((rd) => {
          const key = String(rd.id);
          if (!(key in r.decisions)) return rd;
          const resolved = r.decisions[key];
          return { ...rd, decision: resolved ?? rd.decision ?? null };
        }),
      );
    } catch {
      /* keep report-derived decisions and explicit N/A fallback */
    } finally {
      if (scoutSeqRef.current === seq) setDecisionsLoading(false);
    }
  }, [debate]);

  const applyTeamData = useCallback(
    (teamData: CaselistTeamData, baseTeam: CaselistTeam, opts: { preserveSubtab?: boolean } = {}) => {
      const mergedNotes = teamData.notes || '';
      const mergedTeam: CaselistTeam = teamData.team
        ? {
            ...baseTeam,
            ...teamData.team,
            schoolLabel: baseTeam.schoolLabel || teamData.team.schoolLabel,
            label: teamData.team.label || baseTeam.label,
            debaters: teamData.team.debaters?.length ? teamData.team.debaters : baseTeam.debaters,
            names: teamData.team.names?.length ? teamData.team.names : baseTeam.names,
            notes: mergedNotes || undefined,
          }
        : { ...baseTeam, notes: mergedNotes || undefined };

      setScoutMatch(mergedTeam);
      setScoutRounds(teamData.rounds ?? []);
      setScoutCites(teamData.cites ?? []);
      setScoutTeamNotes(mergedNotes);
      setScoutNotesMeta(
        teamData.notesUpdatedBy || teamData.notesUpdatedAt
          ? { updatedBy: teamData.notesUpdatedBy, updatedAt: teamData.notesUpdatedAt }
          : null,
      );

      if (!opts.preserveSubtab) {
        setNotesExpanded(false);
        setCiteSideFilter('all');
        setCiteQuery('');
        setCitesVisibleLimit(CITES_PAGE_SIZE);
        setExpandedCites({});
        setExpandedRoundCites({});
        setExpandedReports({});
        setScoutSubtab(
          (teamData.rounds?.length ?? 0) === 0 && (teamData.cites?.length ?? 0) > 0 ? 'cites' : 'rounds',
        );
      }
      return mergedTeam;
    },
    [],
  );

  const loadTeamDirect = useCallback(async (cl: string, team: CaselistTeam, refresh = false) => {
    if (!debate) return;
    const seq = ++scoutSeqRef.current;
    setScoutLoading(true);
    setDecisionsLoading(false);
    setDecisionsAuthRequired(false);
    setDecisionsUnreachable(false);
    setScoutError(null);
    setScoutLoadedCaselist(cl);
    if (!refresh) {
      setScoutMatch(team);
      setScoutRounds([]);
      setScoutCites([]);
      setScoutTeamNotes(team.notes ?? '');
      setScoutNotesMeta(null);
      setNotesExpanded(false);
      setCiteSideFilter('all');
      setCiteQuery('');
      setCitesVisibleLimit(CITES_PAGE_SIZE);
      setExpandedCites({});
      setExpandedRoundCites({});
      setExpandedReports({});
      setScoutSubtab('rounds');
    }
    setTeamSuggestions([]);
    try {
      const r = await debate.getTeam({ caselist: cl, school: team.school, team: team.team, refresh });
      if (scoutSeqRef.current !== seq) return;
      if (!r.ok) {
        setScoutError(friendlyDebateError(r.error, r.message));
        return;
      }
      const mergedTeam = applyTeamData(r, team, { preserveSubtab: refresh });
      void refreshIndexCount();
      void resolveScoutDecisions(cl, mergedTeam, r.rounds ?? [], seq, refresh);
    } catch (e) {
      if (scoutSeqRef.current !== seq) return;
      setScoutError((e as Error).message || 'Could not load team.');
    } finally {
      if (scoutSeqRef.current === seq) setScoutLoading(false);
    }
  }, [debate, refreshIndexCount, applyTeamData, resolveScoutDecisions]);

  const runScout = useCallback(async (opp: string, clOverride?: string) => {
    if (!debate) return;
    const query = opp.trim();
    if (!query) {
      scoutSeqRef.current++;
      setScoutLoading(false);
      setDecisionsLoading(false);
      setScoutError('Enter an opponent team name to scout.');
      return;
    }
    const seq = ++scoutSeqRef.current;
    const cl = clOverride || scoutCaselist;
    setScoutLoading(true);
    setDecisionsLoading(false);
    setDecisionsAuthRequired(false);
    setDecisionsUnreachable(false);
    setScoutError(null);
    setTeamSuggestions([]);
    try {
      const r = await debate.scout({ caselist: cl, opponent: query });
      if (scoutSeqRef.current !== seq) return;
      if (!r.ok) {
        setScoutError(friendlyDebateError(r.error, r.message));
        return;
      }
      setScoutCandidates(r.candidates);
      if (r.match) {
        const resolvedCl = r.caselist?.name || cl;
        setScoutLoadedCaselist(resolvedCl);
        if (r.teamData) {
          const mergedTeam = applyTeamData(r.teamData, r.match);
          void resolveScoutDecisions(resolvedCl, mergedTeam, r.teamData.rounds ?? [], seq);
        } else {
          setScoutMatch(r.match);
          setScoutRounds([]);
          setScoutCites([]);
          setScoutTeamNotes(r.match.notes ?? '');
          setScoutNotesMeta(null);
          setNotesExpanded(false);
          setScoutSubtab('rounds');
          const teamRes = await debate.getTeam({
            caselist: resolvedCl,
            school: r.match.school,
            team: r.match.team,
          });
          if (scoutSeqRef.current !== seq) return;
          if (!teamRes.ok) {
            setScoutError(friendlyDebateError(teamRes.error, teamRes.message));
            return;
          }
          const mergedTeam = applyTeamData(teamRes, r.match);
          void resolveScoutDecisions(resolvedCl, mergedTeam, teamRes.rounds ?? [], seq);
        }
      } else {
        setScoutMatch(null);
        setScoutRounds([]);
        setScoutCites([]);
        setScoutTeamNotes('');
        setScoutNotesMeta(null);
        if (!r.candidates.length) setScoutError(`No team matching “${query}” found in ${formatCircuitLabel(cl)}.`);
      }
      void refreshIndexCount();
    } catch (e) {
      if (scoutSeqRef.current !== seq) return;
      setScoutError((e as Error).message || 'Scouting failed.');
    } finally {
      if (scoutSeqRef.current === seq) setScoutLoading(false);
    }
  }, [debate, scoutCaselist, refreshIndexCount, applyTeamData, resolveScoutDecisions]);

  const citesByRound = useMemo(() => groupCitesByRound(scoutCites), [scoutCites]);
  const citeSideCounts = useMemo(() => {
    let aff = 0;
    let neg = 0;
    for (const c of scoutCites) {
      const code = normalizeSideCode(c.side);
      if (code === 'A') aff++;
      else if (code === 'N') neg++;
    }
    return { aff, neg };
  }, [scoutCites]);
  const filteredCites = useMemo(
    () => filterCites(scoutCites, { side: citeSideFilter, query: citeQuery }),
    [scoutCites, citeSideFilter, citeQuery],
  );
  const visibleCites = useMemo(
    () => filteredCites.slice(0, citesVisibleLimit),
    [filteredCites, citesVisibleLimit],
  );
  const noteIsLong = useMemo(() => isLongTeamNote(scoutTeamNotes), [scoutTeamNotes]);
  const allVisibleCitesOpen = visibleCites.length > 0 && visibleCites.every(
    (c) => expandedCites[String(c.id)] ?? filteredCites.length === 1,
  );

  // Respond to external scout request from ParadigmStrip
  const lastScoutNonce = useRef<number>(0);
  useEffect(() => {
    if (!scoutRequest || scoutRequest.nonce === lastScoutNonce.current) return;
    lastScoutNonce.current = scoutRequest.nonce;
    if (scoutRequest.opponent) {
      setScoutInput(scoutRequest.opponent);
      if (hasBridge && auth.loggedIn) {
        void runScout(scoutRequest.opponent);
      }
    }
  }, [scoutRequest, hasBridge, auth.loggedIn, runScout]);

  // Debounced zero-quota team search as user types in Scout tab
  useEffect(() => {
    if (!open || tab !== 'scout' || !debate || !auth.loggedIn) {
      setSuggestionsLoading(false);
      return;
    }
    const q = scoutInput.trim();
    if (q.length < 2) {
      setTeamSuggestions([]);
      setSuggestionsLoading(false);
      return;
    }
    let live = true;
    const t = window.setTimeout(async () => {
      if (!live) return;
      setSuggestionsLoading(true);
      try {
        const r = await debate.searchTeams({ caselist: scoutCaselist, query: q });
        if (live && r.ok) setTeamSuggestions(r.teams.slice(0, 8));
      } catch { /* ignore */ }
      finally {
        if (live) setSuggestionsLoading(false);
      }
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(t);
      setSuggestionsLoading(false);
    };
  }, [open, tab, debate, auth.loggedIn, scoutInput, scoutCaselist]);

  // Open a Caselist .docx directly in Falcon
  const openCaselistDocx = useCallback(async (opts: { caselist?: string; school?: string; team?: string; path: string }, key: string) => {
    if (!debate) return;
    setDownloadingKey(key);
    try {
      const r = await debate.downloadOpenSource(opts);
      if (!r.ok) {
        flash(friendlyDebateError(r.error, r.message));
        return;
      }
      await onOpenBytes(r.data, r.filename);
    } catch (e) {
      flash(`Couldn't open file: ${(e as Error).message}`);
    } finally {
      setDownloadingKey(null);
    }
  }, [debate, onOpenBytes, flash]);

  // ---------- Wiki Search Actions ----------
  const wikiCircuits = useMemo<CaselistItem[]>(() => {
    const base = caselists.slice(0, 7);
    const hasOpenEv = base.some((c) => c.name.toLowerCase() === 'openev');
    return hasOpenEv ? base : [...base, OPENEV_CIRCUIT];
  }, [caselists]);

  const syncWikiLibrary = useCallback(async (opts: { force?: boolean; silent?: boolean } = {}) => {
    if (!debate || syncingIndexRef.current) return;
    const scope = wikiScopeRef.current.length ? wikiScopeRef.current : [scoutCaselist, 'openev'];
    syncingIndexRef.current = true;
    setSyncingIndex(true);
    if (!opts.silent) setWikiError(null);
    try {
      const r = await debate.syncIndex({
        caselists: scope,
        enrichTeams: true,
        ifStale: !opts.force,
        force: opts.force === true,
      });
      if (!r.ok) {
        if (!opts.silent) flash(friendlyDebateError(r.error, r.message));
        return;
      }
      setLocalIndexed(r.totalIndexed);
      if (!opts.silent) {
        flash(`Library updated · ${r.totalIndexed.toLocaleString('en-US')} items ready for instant search`);
      }
      const q = wikiQueryRef.current.trim();
      if (!r.skipped && q.length >= 2) {
        const loc = await debate.searchLocal({ query: q, caselists: wikiScopeRef.current });
        if (loc.ok) setLocalHits(loc.hits);
      }
    } catch (e) {
      if (!opts.silent) flash(`Sync failed: ${(e as Error).message}`);
    } finally {
      syncingIndexRef.current = false;
      setSyncingIndex(false);
    }
  }, [debate, scoutCaselist, flash]);

  // Quietly auto-sync selected circuits + OpenEv when opening Wiki tab or adding a circuit
  useEffect(() => {
    if (!open || tab !== 'wiki' || !debate || !auth.loggedIn) return;
    void syncWikiLibrary({ silent: true });
  }, [open, tab, debate, auth.loggedIn, wikiScope, syncWikiLibrary]);

  // Debounced instant local search as the user types
  useEffect(() => {
    if (!open || tab !== 'wiki' || !debate) return;
    const q = wikiQuery.trim();
    if (q.length < 2) {
      setLocalHits([]);
      setLiveHits([]);
      setWikiHasSearched(false);
      setWikiRateLimited(false);
      if (!wikiSearchActiveRef.current) setWikiStatus('idle');
      return;
    }
    let live = true;
    const t = window.setTimeout(async () => {
      try {
        const r = await debate.searchLocal({ query: q, caselists: wikiScope.length ? wikiScope : undefined });
        if (live && r.ok) {
          setLocalHits(r.hits);
          setLocalIndexed(r.totalIndexed);
        }
      } catch { /* ignore */ }
    }, 120);
    return () => { live = false; window.clearTimeout(t); };
  }, [open, tab, debate, wikiQuery, wikiScope]);

  const handleWikiQueryChange = (value: string) => {
    setWikiQuery(value);
    setLiveHits([]);
    setWikiHasSearched(false);
    setWikiRateLimited(false);
    setWikiError(null);
    if (!wikiSearchActiveRef.current) setWikiStatus('idle');
  };

  const runWikiSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!debate) return;
    const q = wikiQuery.trim();
    if (!q) return;
    const seq = ++wikiSearchSeqRef.current;
    wikiSearchActiveRef.current = true;
    setWikiError(null);
    setWikiRateLimited(false);
    setWikiHasSearched(true);
    setWikiWaitDeadline(0);
    setWikiStatus('searching');
    try {
      const r = await debate.searchWiki({
        query: q,
        caselists: wikiScope.length ? wikiScope : [scoutCaselist, 'openev'],
        includeLocal: true,
      });
      if (wikiSearchSeqRef.current !== seq) return;
      wikiSearchActiveRef.current = false;
      setWikiWaitDeadline(0);
      if (!r.ok) {
        setWikiStatus('idle');
        setWikiError(friendlyDebateError(r.error, r.message));
        return;
      }
      setWikiStatus(r.status);
      setLocalHits(r.localHits ?? []);
      setLiveHits(r.hits ?? []);
      setWikiRateLimited(Boolean(r.rateLimited));
      if (r.rateLimit && Number.isFinite(r.rateLimit.localIndexed)) {
        setLocalIndexed(r.rateLimit.localIndexed);
      }
    } catch (err) {
      if (wikiSearchSeqRef.current !== seq) return;
      wikiSearchActiveRef.current = false;
      setWikiWaitDeadline(0);
      setWikiStatus('idle');
      setWikiError((err as Error).message || 'Wiki search failed.');
    }
  };

  const cancelWikiSearch = async () => {
    if (!debate) return;
    wikiSearchSeqRef.current++;
    wikiSearchActiveRef.current = false;
    setWikiWaitDeadline(0);
    setWikiStatus('stopped');
    try {
      await debate.cancelSearch();
    } catch { /* ignore */ }
  };

  const toggleWikiCircuit = (name: string) => {
    setWikiScope((prev) => {
      const next = prev.includes(name)
        ? (prev.length > 1 ? prev.filter((x) => x !== name) : prev)
        : [...prev, name];
      persistWikiScope(next);
      return next;
    });
  };

  // Merge live + local hits (deduped by path & id), scoped to active circuits and client-side filter
  const displayedWikiHits = useMemo(() => {
    const scopeSet = new Set(wikiScope.map((c) => c.toLowerCase()));
    const byKey = new Map<string, WikiHit>();
    const seenPaths = new Set<string>();
    const push = (h: WikiHit) => {
      if (scopeSet.size > 0 && h.caselist && !scopeSet.has(h.caselist.toLowerCase())) return;
      const normPath = h.path ? h.path.trim().toLowerCase() : '';
      if (normPath && seenPaths.has(normPath)) return;
      const key = normPath ? `p:${normPath}` : `id:${h.id.toLowerCase()}`;
      if (byKey.has(key)) return;
      byKey.set(key, h);
      if (normPath) seenPaths.add(normPath);
    };
    for (const h of liveHits) push(h);
    for (const h of localHits) push(h);
    const merged = Array.from(byKey.values());
    const f = wikiFilter.trim().toLowerCase();
    if (!f) return merged;
    return merged.filter((h) =>
      `${h.title} ${h.teamLabel} ${h.school} ${h.snippet} ${h.tournament ?? ''} ${h.caselistLabel} ${formatCircuitLabel(h.caselist, h.caselistLabel)}`.toLowerCase().includes(f),
    );
  }, [liveHits, localHits, wikiScope, wikiFilter]);

  // ---------- Disclose Target Cascading Pickers ----------
  useEffect(() => {
    if (!open || tab !== 'disclose' || !debate || !auth.loggedIn || !target.caselist) {
      setSchoolsLoading(false);
      return;
    }
    let live = true;
    setSchoolsLoading(true);
    void debate.listSchools(target.caselist).then((r) => {
      if (live && r.ok) setSchools(r.schools);
    }).catch(() => {}).finally(() => { if (live) setSchoolsLoading(false); });
    return () => { live = false; setSchoolsLoading(false); };
  }, [open, tab, debate, auth.loggedIn, target.caselist]);

  useEffect(() => {
    if (!open || tab !== 'disclose' || !debate || !auth.loggedIn || !target.caselist || !target.school) {
      setTeams([]);
      setTeamsLoading(false);
      return;
    }
    let live = true;
    setTeamsLoading(true);
    void debate.listTeams(target.caselist, target.school).then((r) => {
      if (live && r.ok) setTeams(r.teams);
    }).catch(() => {}).finally(() => { if (live) setTeamsLoading(false); });
    return () => { live = false; setTeamsLoading(false); };
  }, [open, tab, debate, auth.loggedIn, target.caselist, target.school]);

  const updateTarget = (next: CaselistTarget) => {
    setTarget(next);
    setCaselistTarget(next);
  };

  const filteredSchools = useMemo(() => {
    const q = schoolFilter.trim().toLowerCase();
    if (!q) return schools;
    return schools.filter((s) => s.label.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  }, [schools, schoolFilter]);

  const handleAutoDraftReport = () => {
    const doc = getDocNode(selectedDoc?.id ?? activeDocId);
    if (!doc) {
      flash('Selected document is empty or unavailable.');
      return;
    }
    const drafted = draftRoundReportFromDoc(doc, selectedDoc?.name);
    if (!drafted) {
      flash('No Pocket, Hat, or Block headings found to draft a report.');
      return;
    }
    setDiscloseRound((prev) => ({ ...prev, report: drafted }));
    flash('Drafted round report from document headings');
  };

  const handleUpload = async () => {
    if (!debate || uploadingRef.current) return;
    setUploadError(null);
    setUploadSuccess(null);
    if (!target.caselist || !target.school || !target.team) {
      setUploadError(friendlyDebateError('no_team'));
      return;
    }
    if (!discloseRound.tournament.trim() || !discloseRound.round.trim() || !discloseRound.side.trim()) {
      setUploadError(friendlyDebateError('bad_round'));
      return;
    }
    const pmDoc = getDocNode(selectedDoc?.id ?? activeDocId);
    if (!pmDoc) {
      setUploadError('Could not read the selected Falcon document.');
      return;
    }
    uploadingRef.current = true;
    setUploading(true);
    try {
      const { bytes, size } = await exportDocForCaselist(pmDoc, exportMode);
      if (size > MAX_UPLOAD_BYTES) {
        setUploadError(friendlyDebateError('too_large'));
        return;
      }
      const filename = caselistFile.filename;
      const r = await debate.uploadRound({
        caselist: target.caselist,
        event: targetEvent,
        school: target.school,
        team: target.team,
        tournament: discloseRound.tournament.trim(),
        round: discloseRound.round.trim(),
        side: normalizeSideCode(discloseRound.side) || discloseRound.side.trim(),
        opponent: discloseRound.opponent.trim(),
        judge: discloseRound.judge.trim(),
        report: discloseRound.report.trim(),
        filename,
        data: bytes,
      });
      if (!r.ok) {
        setUploadError(friendlyDebateError(r.error, r.message));
        return;
      }
      setUploadSuccess({ filename: r.filename, teamUrl: r.teamUrl });
      flash(`Uploaded ${r.filename} to openCaselist`);
      void refreshIndexCount();
    } catch (e) {
      setUploadError((e as Error).message || 'Upload failed.');
    } finally {
      uploadingRef.current = false;
      setUploading(false);
    }
  };

  // ---------- Derived Values ----------
  const multiParadigm = isMultiple(paradigm);
  const loadedParadigm: JudgeParadigm | null = paradigm && !multiParadigm ? paradigm : null;
  const speechPreview = activeRound
    ? formatSpeechDocName(activeRound, { speech: chosenSpeech, template: speechTemplate })
    : 'Speech';

  const finalFilename = caselistFile.filename;
  const discloseSideDisplay =
    displayCaselistSide(discloseRound.side, { caselist: target.caselist, event: targetEvent }) ||
    discloseRound.side ||
    '—';
  const exportModeMeta = EXPORT_MODES.find((m) => m.id === exportMode) ?? EXPORT_MODES[0];
  const destLabel = target.caselist && target.school && target.team
    ? `${target.caselist} / ${target.schoolLabel || target.school} / ${target.teamLabel || target.team}`
    : 'Select caselist, school & team';

  const canUpload = hasBridge && auth.loggedIn && !uploading
    && !!target.caselist && !!target.school && !!target.team
    && !!discloseRound.tournament.trim() && !!discloseRound.round.trim() && !!discloseRound.side.trim();

  const jumpToScoutFromHit = (hit: WikiHit) => {
    if (!hit.caselist || !hit.school || !hit.team) return;
    setScoutCaselistState(hit.caselist);
    setScoutCaselist(hit.caselist);
    setScoutInput(hit.teamLabel || hit.team);
    onTab('scout');
    void loadTeamDirect(hit.caselist, {
      school: hit.school,
      team: hit.team,
      label: hit.teamLabel || `${hit.school} ${hit.team}`,
    });
  };

  const accountLabel = formatDebateAccountLabel(auth);
  const accountEmail = (auth.email ?? '').trim();
  const hasRealName = Boolean((auth.name ?? '').trim() && !(auth.name ?? '').includes('@'));
  const accountConnectionLabel = auth.hasTabroomCookies && auth.hasCaselistToken
    ? 'Tabroom & Caselist connected'
    : auth.hasTabroomCookies
      ? 'Tabroom connected'
      : auth.hasCaselistToken
        ? 'Caselist connected'
        : 'Connected';
  const accountTooltip = hasRealName && accountEmail
    ? `${accountLabel} (${accountEmail}) — Account`
    : accountEmail
      ? `${accountEmail} — Account`
      : `${accountLabel} — Account`;

  return (
    <aside
      ref={panel.drawerRef}
      className="db-drawer"
      style={panel.drawerStyle}
      data-open={open || undefined}
      data-floating={panel.isFloating || undefined}
      data-interacting={panel.isInteracting || undefined}
      inert={!open}
      role="complementary"
      aria-label="Tabroom and openCaselist"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (accountMenuOpen) {
            setAccountMenuOpen(false);
            accountBtnRef.current?.focus();
            return;
          }
          onClose();
        }
      }}
    >
      {/* Primary left resize handle (keyboard-accessible, double-click resets width) */}
      <div
        className="db-resize db-resize-w"
        data-edge="w"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Tabroom panel width"
        aria-valuemin={DB_PANEL_MIN_W}
        aria-valuemax={DB_PANEL_MAX_W}
        aria-valuenow={panel.width}
        tabIndex={0}
        title="Drag to resize width, double-click to reset"
        onPointerDown={panel.onResizePointerDown('w')}
        onMouseDown={(e) => e.preventDefault()}
        onDoubleClick={panel.resetWidth}
        onKeyDown={panel.onWestKeyDown}
      />
      {DOCKED_EXTRA_EDGES.map((edge) => (
        <div
          key={edge}
          className={`db-resize db-resize-${edge}`}
          data-edge={edge}
          aria-hidden="true"
          onPointerDown={panel.onResizePointerDown(edge)}
          onMouseDown={(e) => e.preventDefault()}
        />
      ))}
      {panel.isFloating && FLOAT_EXTRA_EDGES.map((edge) => (
        <div
          key={edge}
          className={`db-resize db-resize-${edge}`}
          data-edge={edge}
          aria-hidden="true"
          onPointerDown={panel.onResizePointerDown(edge)}
          onMouseDown={(e) => e.preventDefault()}
        >
          {edge === 'se' && <span className="db-corner-cue" aria-hidden="true" />}
        </div>
      ))}

      <div className="db-surface">
      {/* Header */}
      <div className="db-head">
        <div
          className="db-head-top"
          title={panel.isFloating ? 'Drag to move, double-click to dock to right' : 'Drag to detach and move'}
          onPointerDown={panel.onHeaderPointerDown}
          onDoubleClick={panel.onHeaderDoubleClick}
        >
          <span className="db-drag-grip" aria-hidden="true"><SvgIcon name="grip" /></span>
          <span className="db-title">Tabroom &amp; Caselist</span>
          <div className="db-head-meta">
            {hasBridge && (
              auth.loggedIn ? (
                <div className="db-account-wrap" ref={accountWrapRef}>
                  <button
                    ref={accountBtnRef}
                    type="button"
                    className="db-account"
                    data-open={accountMenuOpen || undefined}
                    aria-haspopup="menu"
                    aria-expanded={accountMenuOpen}
                    title={accountTooltip}
                    onClick={() => setAccountMenuOpen((v) => !v)}
                  >
                    <i className="db-auth-dot" aria-hidden="true" />
                    <span className="db-account-name">{accountLabel}</span>
                    <SvgIcon name="caret" />
                  </button>
                  {accountMenuOpen && (
                    <div className="db-account-pop" role="menu" aria-label="Account" data-no-drag>
                      <div className="db-account-info">
                        <div className="db-account-pop-name">{accountLabel}</div>
                        {accountEmail && accountEmail !== accountLabel && (
                          <div className="db-account-pop-email" title={accountEmail}>{accountEmail}</div>
                        )}
                        <div className="db-account-pop-status">
                          <i className="db-auth-dot" aria-hidden="true" />
                          <span>{accountConnectionLabel}</span>
                        </div>
                      </div>
                      <div className="db-account-sep" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        className="db-account-action"
                        onClick={() => {
                          setAccountMenuOpen(false);
                          void handleLogout();
                        }}
                      >
                        Sign out
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  className="db-signin-btn"
                  data-on={showSignIn || undefined}
                  onClick={() => setShowSignIn((v) => !v)}
                >
                  {showSignIn ? 'Cancel' : 'Sign in'}
                </button>
              )
            )}
            {panel.isFloating && (
              <button
                type="button"
                className="sb-ico"
                aria-label="Dock Tabroom panel to right"
                title="Dock to right (or double-click header)"
                onClick={panel.dockPanel}
              >
                <SvgIcon name="dockRight" />
              </button>
            )}
            <button
              type="button"
              className="sb-ico db-close"
              aria-label="Close Tabroom drawer"
              title="Close (Esc)"
              onClick={onClose}
            >
              <SvgIcon name="x" />
            </button>
          </div>
        </div>

        <div className="db-tabs" role="tablist" aria-label="Tabroom and Caselist views">
          {([
            ['round', 'Round'],
            ['scout', 'Scout'],
            ['wiki', 'Wiki'],
            ['disclose', 'Disclose'],
          ] as [DebateTab, string][]).map(([id, label]) => (
            <button
              key={id}
              className="db-tab"
              role="tab"
              aria-selected={tab === id}
              data-on={tab === id || undefined}
              onClick={() => { setShowSignIn(false); setAccountMenuOpen(false); onTab(id); }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="db-body">
        {!hasBridge && (
          <div className="db-banner">
            <strong>Desktop app required for live sign-in</strong>
            <span>
              Tabroom &amp; openCaselist cookie auth requires the Falcon desktop app. You can still load a Demo Round and preview speech auto-naming below.
            </span>
          </div>
        )}

        {/* Inline Sign-In View */}
        {showingSignInForm && (
          <form className="db-card" onSubmit={(e) => void handleLogin(e)}>
            <div className="db-sec-head">
              <span className="db-sec-title">Sign in to Tabroom</span>
              {tab === 'round' && showSignIn && (
                <button type="button" className="db-btn sm ghost" onClick={() => setShowSignIn(false)}>Back</button>
              )}
            </div>
            <div className="db-muted">
              One sign-in unlocks Tabroom rounds, judge paradigms, openCaselist scouting, wiki search, and disclosure. Cookies stay in Electron&apos;s main process and your password is never stored.
            </div>
            {authError && <div className="db-banner err">{authError}</div>}
            <div className="db-field">
              <label htmlFor="db-email">Tabroom email</label>
              <input
                id="db-email"
                ref={emailRef}
                className="db-input"
                type="email"
                autoComplete="username"
                placeholder="you@school.edu"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={authBusy}
              />
            </div>
            <div className="db-field">
              <label htmlFor="db-pass">Password</label>
              <input
                id="db-pass"
                className="db-input"
                type="password"
                autoComplete="current-password"
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={authBusy}
              />
            </div>
            <button type="submit" className="db-btn primary full" disabled={authBusy}>
              {authBusy ? 'Signing in…' : 'Sign in to Tabroom & Caselist'}
            </button>
            <button type="button" className="db-btn full" disabled={authBusy} onClick={() => void handleLoginWindow()}>
              Sign in via Tabroom Window…
            </button>
          </form>
        )}

        {/* ==================== TAB 1: ROUND ==================== */}
        {tab === 'round' && !showSignIn && (
          <>
            <div className="db-row">
              {hasBridge && (
                <button
                  className="db-btn primary sm"
                  disabled={roundsLoading}
                  onClick={() => {
                    if (!auth.loggedIn) { setShowSignIn(true); return; }
                    void pullRounds();
                  }}
                >
                  <span className={roundsLoading ? 'db-spin' : undefined}><SvgIcon name="refresh" /></span>
                  <span>{auth.loggedIn ? 'Pull Tabroom Rounds' : 'Sign in to Pull'}</span>
                </button>
              )}
              <button
                className="db-btn sm"
                data-on={editOpen || undefined}
                onClick={() => {
                  setEditOpen((v) => {
                    const next = !v;
                    if (next && activeRound) syncDraftFromRound(activeRound);
                    return next;
                  });
                }}
              >
                {editOpen ? 'Close Editor' : 'Manual / Edit'}
              </button>
              <button
                className="db-btn sm ghost"
                onClick={() => {
                  const demo = getDemoRound();
                  onSetActiveRound(demo);
                  onToggleStrip(false);
                  flash(`Loaded demo round (${demo.tournament} Rd ${demo.round})`);
                }}
              >
                Load Demo Round
              </button>
            </div>

            {roundsError && <div className="db-banner err">{roundsError}</div>}

            {activeRound && stripHidden && (
              <div className="db-banner">
                <div className="db-row-between">
                  <span>Judge paradigm strip is hidden.</span>
                  <button className="db-btn sm" onClick={() => onToggleStrip(false)}>Show Strip</button>
                </div>
              </div>
            )}

            {/* Collapsible Manual / Active Round Editor */}
            {editOpen && (
              <div className="db-card">
                <div className="db-sec-head">
                  <span className="db-sec-title">Edit Active Round</span>
                  {activeRound && (
                    <button
                      className="db-btn sm ghost"
                      onClick={() => { onSetActiveRound(null); setEditOpen(false); }}
                    >
                      Clear Round
                    </button>
                  )}
                </div>

                <div className="db-grid2">
                  <div className="db-field">
                    <label htmlFor="db-ed-tourn">Tournament</label>
                    <input
                      id="db-ed-tourn"
                      className="db-input"
                      placeholder="TOC 2026"
                      value={draftRound.tournament}
                      onChange={(e) => setDraftRound((d) => ({ ...d, tournament: e.target.value }))}
                    />
                  </div>
                  <div className="db-field">
                    <label htmlFor="db-ed-rd">Round</label>
                    <input
                      id="db-ed-rd"
                      className="db-input"
                      placeholder="4 or Octas"
                      value={draftRound.round}
                      onChange={(e) => setDraftRound((d) => ({ ...d, round: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="db-field">
                  <label>Side</label>
                  <div className="db-seg" role="group" aria-label="Side">
                    {['Aff', 'Neg', 'Pro', 'Con'].map((s) => (
                      <button
                        key={s}
                        type="button"
                        data-on={draftRound.side === s || undefined}
                        onClick={() => setDraftRound((d) => ({ ...d, side: s }))}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="db-field">
                  <label htmlFor="db-ed-opp">Opponent</label>
                  <input
                    id="db-ed-opp"
                    className="db-input"
                    placeholder="Horace Mann ErCh"
                    value={draftRound.opponent}
                    onChange={(e) => setDraftRound((d) => ({ ...d, opponent: e.target.value }))}
                  />
                </div>

                <div className="db-grid2">
                  <div className="db-field">
                    <label htmlFor="db-ed-judge">Judge</label>
                    <input
                      id="db-ed-judge"
                      className="db-input"
                      placeholder="First Last"
                      value={draftRound.judge}
                      onChange={(e) => setDraftRound((d) => ({ ...d, judge: e.target.value }))}
                    />
                  </div>
                  <div className="db-field">
                    <label htmlFor="db-ed-room">Room</label>
                    <input
                      id="db-ed-room"
                      className="db-input"
                      placeholder="Rm 204"
                      value={draftRound.room}
                      onChange={(e) => setDraftRound((d) => ({ ...d, room: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="db-row">
                  <button
                    className="db-btn primary sm"
                    style={{ flex: 1 }}
                    onClick={() => {
                      const sameJudge = activeRound && activeRound.judge.trim().toLowerCase() === draftRound.judge.trim().toLowerCase();
                      const sameIdentity = Boolean(
                        activeRound &&
                        activeRound.tournament.trim().toLowerCase() === draftRound.tournament.trim().toLowerCase() &&
                        activeRound.round.trim().toLowerCase() === draftRound.round.trim().toLowerCase() &&
                        activeRound.opponent.trim().toLowerCase() === draftRound.opponent.trim().toLowerCase(),
                      );
                      onSetActiveRound({
                        id: activeRound?.id ?? `manual-${Date.now()}`,
                        tournament: draftRound.tournament.trim(),
                        round: draftRound.round.trim(),
                        side: draftRound.side,
                        opponent: draftRound.opponent.trim(),
                        judge: draftRound.judge.trim(),
                        judgeId: sameJudge ? activeRound?.judgeId : null,
                        room: draftRound.room.trim(),
                        current: activeRound?.current ?? true,
                        manual: true,
                        decision: sameIdentity ? (activeRound?.decision ?? null) : null,
                      });
                      onToggleStrip(false);
                      setEditOpen(false);
                    }}
                  >
                    Apply Round
                  </button>
                  <button className="db-btn sm" onClick={() => setEditOpen(false)}>Cancel</button>
                </div>
              </div>
            )}

            {/* Fetched Tabroom Rounds — grouped by Year -> Tournament with filters */}
            {rounds.length > 0 && (
              <div className="db-card db-rounds-card">
                <div className="db-sec-head">
                  <span className="db-sec-title">
                    Tabroom Rounds ({hasActiveRoundFilters ? `${filteredRounds.length} / ${rounds.length}` : rounds.length})
                  </span>
                  <div className="db-rounds-head-actions">
                    {hasActiveRoundFilters && (
                      <button
                        type="button"
                        className="db-btn sm ghost db-mini-action"
                        onClick={resetRoundFilters}
                      >
                        Reset
                      </button>
                    )}
                    {(visibleTournamentKeys.length > 1 || visibleYearKeys.length > 1) && (
                      <button
                        type="button"
                        className="db-btn sm ghost db-mini-action"
                        onClick={toggleExpandAllRounds}
                      >
                        {allVisibleExpanded ? 'Collapse all' : 'Expand all'}
                      </button>
                    )}
                  </div>
                </div>

                {/* Filter controls: search, year dropdown, side toggle */}
                <div className="db-rounds-filters">
                  <div className="db-search-wrap">
                    <span className="db-search-ico" aria-hidden="true"><SvgIcon name="search" /></span>
                    <input
                      type="search"
                      className="db-input db-search-input"
                      aria-label="Filter Tabroom rounds"
                      placeholder="Filter tournament, opponent, judge…"
                      value={roundQuery}
                      onChange={(e) => setRoundQuery(e.target.value)}
                    />
                    {roundQuery && (
                      <button
                        type="button"
                        className="db-search-clear"
                        aria-label="Clear round search"
                        onClick={() => setRoundQuery('')}
                      >
                        <SvgIcon name="x" />
                      </button>
                    )}
                  </div>

                  <div className="db-rounds-filter-row">
                    <div className="db-sel-wrap db-year-sel">
                      <select
                        className="db-select"
                        aria-label="Filter rounds by year"
                        value={effectiveYearFilter}
                        onChange={(e) => handleRoundYearFilterChange(e.target.value)}
                      >
                        <option value="all">All years ({rounds.length})</option>
                        {yearOptions.map((opt) => (
                          <option key={opt.key} value={opt.key}>
                            {opt.label} ({opt.count})
                          </option>
                        ))}
                      </select>
                      <SvgIcon name="chev" />
                    </div>

                    <div className="db-seg db-side-seg" role="group" aria-label="Filter rounds by side">
                      {([
                        ['all', 'All'],
                        ['aff', 'Aff'],
                        ['neg', 'Neg'],
                      ] as [RoundSideFilter, string][]).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          aria-pressed={roundSideFilter === val}
                          data-on={roundSideFilter === val || undefined}
                          onClick={() => handleRoundSideFilterChange(val)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Grouped Accordions: Years -> Tournaments -> Rounds */}
                {groupedRounds.length === 0 ? (
                  <div className="db-empty db-rounds-empty">
                    <span>No rounds match your current filters.</span>
                    <button type="button" className="db-btn sm" onClick={resetRoundFilters}>
                      Reset filters
                    </button>
                  </div>
                ) : (
                  <Accordion
                    variant="divided"
                    indicator="chevron"
                    allowsMultipleExpanded
                    expandedKeys={expandedYears}
                    onExpandedChange={setExpandedYears}
                    className="db-year-acc-group"
                    aria-label="Tabroom rounds grouped by year"
                  >
                    {groupedRounds.map((yearGroup) => {
                      const tournWord = yearGroup.tournamentCount === 1 ? 'tournament' : 'tournaments';
                      const rdWord = yearGroup.roundCount === 1 ? 'rd' : 'rds';
                      return (
                        <AccordionItem
                          key={yearGroup.key}
                          id={yearGroup.key}
                          headingLevel={3}
                          className="db-year-acc"
                          title={yearGroup.label}
                          badge={yearGroup.hasCurrent ? <span className="db-badge live">Live</span> : undefined}
                          meta={`${yearGroup.tournamentCount} ${tournWord} · ${yearGroup.roundCount} ${rdWord}`}
                        >
                          <Accordion
                            variant="contained"
                            indicator="chevron"
                            allowsMultipleExpanded
                            expandedKeys={expandedTournaments}
                            onExpandedChange={setExpandedTournaments}
                            className="db-tourn-acc-group"
                            aria-label={`Tournaments in ${yearGroup.label}`}
                          >
                            {yearGroup.tournaments.map((tournGroup) => {
                              const roundLabel = `${tournGroup.roundCount} ${tournGroup.roundCount === 1 ? 'round' : 'rounds'}`;
                              const desc = tournGroup.dateRange
                                ? `${tournGroup.dateRange} · ${roundLabel}`
                                : roundLabel;
                              return (
                                <AccordionItem
                                  key={tournGroup.key}
                                  id={tournGroup.key}
                                  headingLevel={4}
                                  className="db-tourn-acc"
                                  title={tournGroup.tournament}
                                  description={desc}
                                  badge={tournGroup.hasCurrent ? <span className="db-badge live">Live</span> : undefined}
                                >
                                  <div className="db-round-list">
                                    {tournGroup.rounds.map((r) => {
                                      const isActive = activeRound && String(activeRound.id) === String(r.id);
                                      const rdLabel = formatRoundLabel(r.round);
                                      const sideLabel = normalizeSideLabel(r.side) || r.side;
                                      const sideCode = normalizeSideCode(r.side);
                                      const sideTone = sideCode === 'A' ? 'aff' : sideCode === 'N' ? 'neg' : '';
                                      const dateHint = formatRoundDateHint(r);
                                      const badge = formatDecisionBadge(r.decision, {
                                        isCurrent: r.current,
                                        authRequired: auth.hasTabroomCookies === false && !r.decisionChecked,
                                      });
                                      return (
                                        <button
                                          key={String(r.id)}
                                          type="button"
                                          className="db-round-row"
                                          data-on={isActive || undefined}
                                          onClick={() => {
                                            onSetActiveRound(r);
                                            onToggleStrip(false);
                                          }}
                                        >
                                          <div className="db-round-row-top">
                                            {r.current && <span className="db-badge live">Live</span>}
                                            <span
                                              className={`db-badge ${badge.tone}`}
                                              title={badge.title}
                                              aria-label={badge.ariaLabel}
                                            >
                                              {badge.label}
                                            </span>
                                            <span className="db-round-num">{rdLabel}</span>
                                            {sideLabel && (
                                              <span className={`db-side-pill${sideTone ? ` ${sideTone}` : ''}`}>
                                                {sideLabel}
                                              </span>
                                            )}
                                            <span className="db-round-opp">
                                              {r.opponent ? `vs ${r.opponent}` : 'Opponent TBD'}
                                            </span>
                                            {r.room && <span className="db-item-mut db-round-room">{r.room}</span>}
                                          </div>
                                          {(r.judge || dateHint) && (
                                            <div className="db-round-row-sub">
                                              {r.judge && <span className="db-round-judge">Judge: {r.judge}</span>}
                                              {dateHint && <span className="db-round-date">{dateHint}</span>}
                                            </div>
                                          )}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </AccordionItem>
                              );
                            })}
                          </Accordion>
                        </AccordionItem>
                      );
                    })}
                  </Accordion>
                )}
              </div>
            )}

            {/* Active Round Speech Auto-Naming */}
            {activeRound ? (
              <>
                <div className="db-card">
                  <div className="db-sec-head">
                    <span className="db-sec-title">Speech Doc Auto-Naming</span>
                    <span className="db-item-mut">
                      {activeRound.tournament || 'Active Round'}
                    </span>
                  </div>

                  <div className="db-chips" role="group" aria-label="Speech preset">
                    {presets.map((s) => (
                      <button
                        key={s}
                        className="db-chip"
                        data-on={chosenSpeech === s || undefined}
                        onClick={() => setChosenSpeech(s)}
                      >
                        {s}
                      </button>
                    ))}
                  </div>

                  <div className="db-preview">{speechPreview}</div>

                  <div className="db-row">
                    <button
                      className="db-btn primary sm"
                      style={{ flex: 1 }}
                      onClick={() => onNewSpeechDoc(chosenSpeech)}
                    >
                      New Speech Doc
                    </button>
                    <button
                      className="db-btn sm"
                      style={{ flex: 1 }}
                      onClick={() => onRenameSpeechDoc(chosenSpeech)}
                    >
                      Rename Speech Doc
                    </button>
                  </div>
                </div>

                {/* Quick Judge Paradigm Preview */}
                {activeRound.judge?.trim() && (
                  <div className="db-card">
                    <div className="db-sec-head">
                      <span className="db-sec-title">Judge Paradigm</span>
                      <div className="db-row">
                        <button
                          className="db-btn sm ghost"
                          disabled={paradigmLoading}
                          onClick={onRefreshParadigm}
                          title="Refresh paradigm from Tabroom"
                        >
                          <span className={paradigmLoading ? 'db-spin' : undefined}><SvgIcon name="refresh" /></span>
                        </button>
                        <button
                          className="db-btn sm"
                          onClick={() => onToggleStrip(!stripHidden)}
                        >
                          {stripHidden ? 'Show Strip' : 'Hide Strip'}
                        </button>
                      </div>
                    </div>

                    <div className="db-row-between">
                      <strong>{loadedParadigm?.name || activeRound.judge}</strong>
                      {loadedParadigm?.url && (
                        <a className="jp-ext" href={loadedParadigm.url} target="_blank" rel="noreferrer">
                          Tabroom <SvgIcon name="ext" />
                        </a>
                      )}
                    </div>

                    {paradigmLoading && <div className="db-muted">Loading paradigm…</div>}
                    {!paradigmLoading && paradigmError && !loadedParadigm && !multiParadigm && (
                      <div className="db-banner err">{paradigmError}</div>
                    )}

                    {!paradigmLoading && multiParadigm && (
                      <div className="jp-cands">
                        {paradigm.candidates.map((c) => (
                          <button key={c.id} className="jp-cand" onClick={() => onSelectJudge(c)}>
                            <b>{c.name}</b>
                            <span>{c.schools.join(', ') || `Judge #${c.id}`}</span>
                          </button>
                        ))}
                      </div>
                    )}

                    {!paradigmLoading && loadedParadigm && (
                      <>
                        {loadedParadigm.tags.length > 0 && (
                          <div className="jp-pop-tags">
                            {loadedParadigm.tags.map((t) => (
                              <span key={t.label} className={`jp-pill ${t.tone}`}>{t.label}</span>
                            ))}
                          </div>
                        )}
                        {loadedParadigm.emails[0] && (
                          <div className="db-row">
                            {loadedParadigm.emails.map((em) => (
                              <button
                                key={em}
                                className="jp-email"
                                onClick={() => {
                                  void navigator.clipboard.writeText(em).then(
                                    () => flash(`Copied ${em}`),
                                    () => flash('Could not copy email'),
                                  );
                                }}
                              >
                                <SvgIcon name="copy" />
                                <span>{em}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        {loadedParadigm.blurb && <p className="db-blurb-preview">{loadedParadigm.blurb}</p>}
                      </>
                    )}
                  </div>
                )}
              </>
            ) : (
              !editOpen && !rounds.length && (
                <div className="db-empty">
                  No active round loaded yet.<br />
                  Pull your current rounds from Tabroom, enter one manually, or click <strong>Load Demo Round</strong> to try the Judge Paradigm Strip and speech auto-naming.
                </div>
              )
            )}
          </>
        )}

        {/* ==================== TAB 2: SCOUT ==================== */}
        {tab === 'scout' && !showingSignInForm && (
          !hasBridge ? (
            <div className="db-empty">Opponent scouting requires the Falcon desktop app.</div>
          ) : (
            <>
              <form
                className="db-card"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runScout(scoutInput);
                }}
              >
                <div className="db-sec-head">
                  <span className="db-sec-title">Opponent Scouting</span>
                </div>

                <div className="db-field">
                  <label htmlFor="db-scout-cl">Circuit</label>
                  <div className="db-sel-wrap">
                    <select
                      id="db-scout-cl"
                      className="db-select"
                      value={scoutCaselist}
                      onChange={(e) => {
                        scoutSeqRef.current++;
                        setScoutLoading(false);
                        setDecisionsLoading(false);
                        setDecisionsAuthRequired(false);
                        setDecisionsUnreachable(false);
                        setScoutCaselistState(e.target.value);
                        setScoutCaselist(e.target.value);
                        setTeamSuggestions([]);
                      }}
                    >
                      {caselists.map((c) => (
                        <option key={c.name} value={c.name}>{c.label || formatCircuitLabel(c.name)}</option>
                      ))}
                    </select>
                    <SvgIcon name="chev" />
                  </div>
                </div>

                <div className="db-field">
                  <label htmlFor="db-scout-opp">School or team code</label>
                  <div className="db-row" style={{ flexWrap: 'nowrap' }}>
                    <input
                      id="db-scout-opp"
                      className="db-input"
                      placeholder="e.g. Horace Mann ErCh"
                      value={scoutInput}
                      onChange={(e) => setScoutInput(e.target.value)}
                    />
                    <button type="submit" className="db-btn primary" disabled={scoutLoading}>
                      {scoutLoading ? '…' : 'Scout'}
                    </button>
                  </div>
                </div>

                {activeRound?.opponent && (
                  <div className="db-row">
                    <button
                      type="button"
                      className="db-chip"
                      onClick={() => {
                        setScoutInput(activeRound.opponent);
                        void runScout(activeRound.opponent);
                      }}
                    >
                      Scout Active: {activeRound.opponent}
                    </button>
                  </div>
                )}

                {/* Instant zero-quota team suggestions */}
                {(suggestionsLoading || teamSuggestions.length > 0) && (
                  <div className="db-list">
                    {suggestionsLoading && !teamSuggestions.length && (
                      <div className="db-muted">Finding teams…</div>
                    )}
                    {teamSuggestions.map((t) => (
                      <button
                        key={`${t.school}/${t.team}`}
                        type="button"
                        className="db-item"
                        onClick={() => void loadTeamDirect(scoutCaselist, t)}
                      >
                        <div className="db-item-top">
                          <span className="db-item-title">{t.label || `${t.schoolLabel || t.school} ${t.team}`}</span>
                          <span className="db-badge">{t.team}</span>
                        </div>
                        {t.debaters && t.debaters.length > 0 && (
                          <div className="db-item-mut">{t.debaters.join(' & ')}</div>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </form>

              {scoutError && <div className="db-banner err">{scoutError}</div>}

              {/* Candidate Switcher */}
              {scoutCandidates.length > 1 && (
                <div className="db-card">
                  <div className="db-sec-title">Matching teams ({scoutCandidates.length})</div>
                  <div className="db-chips">
                    {scoutCandidates.map((c) => {
                      const on = scoutMatch?.school === c.school && scoutMatch?.team === c.team;
                      return (
                        <button
                          key={`${c.school}/${c.team}`}
                          className="db-chip"
                          data-on={on || undefined}
                          onClick={() => void loadTeamDirect(scoutCaselist, c)}
                        >
                          {c.label || `${c.school} ${c.team}`}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Matched Team Notes, Rounds & Cites */}
              {scoutMatch && (
                <div className="db-card">
                  {/* Team Notes right above the team header (omitted cleanly when empty) */}
                  {scoutTeamNotes && (
                    <div
                      className="db-team-notes"
                      aria-label="Team notes"
                    >
                      <div className="db-team-notes-head">
                        <span
                          className="db-team-notes-lbl"
                          title={scoutNotesMeta?.updatedBy ? `Updated by ${scoutNotesMeta.updatedBy}` : undefined}
                        >
                          Team Notes
                        </span>
                        <div className="db-team-notes-actions">
                          <button
                            type="button"
                            className="db-note-btn"
                            title="Copy team notes"
                            onClick={() => copyText(scoutTeamNotes, 'team notes')}
                          >
                            <SvgIcon name="copy" />
                            <span>Copy</span>
                          </button>
                          {noteIsLong && (
                            <button
                              type="button"
                              className="db-note-btn"
                              aria-expanded={notesExpanded}
                              onClick={() => setNotesExpanded((v) => !v)}
                            >
                              <span>{notesExpanded ? 'Less' : 'More'}</span>
                              <SvgIcon name={notesExpanded ? 'up2' : 'chev'} />
                            </button>
                          )}
                        </div>
                      </div>
                      <div
                        className={`db-team-notes-body${noteIsLong ? (notesExpanded ? ' expanded' : ' clamped') : ''}`}
                      >
                        <RichText
                          text={scoutTeamNotes}
                          onCopyEmail={(em) => copyText(em, em)}
                        />
                      </div>
                    </div>
                  )}

                  {/* Team Header */}
                  <div className="db-team-head">
                    <div style={{ minWidth: 0 }}>
                      <div className="db-team-name">{scoutMatch.label || `${scoutMatch.school} ${scoutMatch.team}`}</div>
                      {((scoutMatch.debaters && scoutMatch.debaters.length > 0) || (scoutMatch.names && scoutMatch.names.length > 0)) && (
                        <div className="db-team-debaters">
                          {(scoutMatch.debaters?.length ? scoutMatch.debaters : scoutMatch.names)!.join(' & ')}
                        </div>
                      )}
                    </div>
                    <div className="db-team-head-actions">
                      {decisionsLoading && (
                        <span className="db-item-mut" title="Looking up Tabroom results for round decisions">
                          Checking Tabroom…
                        </span>
                      )}
                      <span className="db-badge">{formatCircuitLabel(scoutLoadedCaselist)}</span>
                      <button
                        type="button"
                        className="jp-ico"
                        disabled={scoutLoading}
                        title="Refresh team notes, rounds, and cites"
                        aria-label="Refresh team"
                        onClick={() => void loadTeamDirect(scoutLoadedCaselist, scoutMatch, true)}
                      >
                        <span className={scoutLoading ? 'db-spin' : undefined}><SvgIcon name="refresh" /></span>
                      </button>
                      <a
                        className="jp-ext"
                        href={`https://opencaselist.com/${encodeURIComponent(scoutLoadedCaselist)}/${encodeURIComponent(scoutMatch.school)}/${encodeURIComponent(scoutMatch.team)}`}
                        target="_blank"
                        rel="noreferrer"
                        title="Open team page on openCaselist"
                      >
                        <SvgIcon name="ext" />
                      </a>
                    </div>
                  </div>

                  {/* Rounds | Cites Subtabs */}
                  <div className="db-seg db-subtabs" role="tablist" aria-label="Team disclosure view">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={scoutSubtab === 'rounds'}
                      data-on={scoutSubtab === 'rounds' || undefined}
                      onClick={() => setScoutSubtab('rounds')}
                    >
                      Rounds ({scoutRounds.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={scoutSubtab === 'cites'}
                      data-on={scoutSubtab === 'cites' || undefined}
                      onClick={() => setScoutSubtab('cites')}
                    >
                      Cites ({scoutCites.length})
                    </button>
                  </div>

                  {scoutLoading && scoutRounds.length === 0 && scoutCites.length === 0 ? (
                    <div className="db-muted">Loading team rounds &amp; cites…</div>
                  ) : scoutSubtab === 'rounds' ? (
                    scoutRounds.length === 0 ? (
                      <div className="db-empty">
                        No rounds disclosed for this team yet.
                        {scoutCites.length > 0 && (
                          <div style={{ marginTop: 6 }}>
                            <button
                              type="button"
                              className="db-btn sm"
                              onClick={() => setScoutSubtab('cites')}
                            >
                              View {scoutCites.length} {scoutCites.length === 1 ? 'cite' : 'cites'}
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="db-list">
                        {scoutRounds.map((rd) => {
                          const [ownLbl, finalLbl] = sideLabelsForReport(rd.side);
                          const sideLabel = normalizeSideLabel(rd.side) || rd.side;
                          const dlKey = `scout-${rd.id}`;
                          const rdKey = String(rd.id);
                          const reportOpen = !!expandedReports[rdKey];
                          const roundCites = citesByRound.get(rdKey) ?? [];
                          const roundCitesOpen = !!expandedRoundCites[rdKey];
                          const hasParsed = rd.parsed.own.length > 0 || rd.parsed.final.length > 0;
                          const badge = formatDecisionBadge(rd.decision, {
                            legacyResult: rd.parsed.result,
                            checking: decisionsLoading && !rd.decision && !rd.parsed.result,
                            authRequired: decisionsAuthRequired,
                            unreachable: decisionsUnreachable,
                          });
                          return (
                            <div key={rdKey} className="db-item db-item-static">
                              <div className="db-item-top">
                                <span
                                  className={`db-badge ${badge.tone}`}
                                  title={badge.title}
                                  aria-label={badge.ariaLabel}
                                >
                                  {badge.label}
                                </span>
                                {sideLabel && <span className="db-badge">{sideLabel}</span>}
                                <span className="db-item-title">
                                  {[rd.tournament, rd.round ? `Rd ${rd.round}` : ''].filter(Boolean).join(' · ') || 'Round'}
                                </span>
                                {rd.opensource && (
                                  <button
                                    type="button"
                                    className="db-btn sm"
                                    disabled={downloadingKey === dlKey}
                                    onClick={() => void openCaselistDocx({
                                      caselist: scoutLoadedCaselist,
                                      school: scoutMatch.school,
                                      team: scoutMatch.team,
                                      path: rd.opensource!,
                                    }, dlKey)}
                                  >
                                    {downloadingKey === dlKey ? 'Opening…' : 'Open .docx'}
                                  </button>
                                )}
                              </div>

                              {(rd.opponent || rd.judge) && (
                                <div className="db-item-sub">
                                  {rd.opponent && <span>vs {rd.opponent}</span>}
                                  {rd.judge && <span>Judge: {rd.judge}</span>}
                                </div>
                              )}

                              {rd.parsed.own.length > 0 && (
                                <div className="db-arg-row">
                                  <span className="db-arg-lbl">{ownLbl}</span>
                                  <div className="db-arg-vals">
                                    {rd.parsed.own.map((a, i) => <span key={i} className="db-arg-tag">{a}</span>)}
                                  </div>
                                </div>
                              )}

                              {rd.parsed.final.length > 0 && (
                                <div className="db-arg-row">
                                  <span className="db-arg-lbl">{finalLbl}</span>
                                  <div className="db-arg-vals">
                                    {rd.parsed.final.map((a, i) => <span key={i} className="db-arg-tag">{a}</span>)}
                                  </div>
                                </div>
                              )}

                              {rd.report && (!hasParsed || reportOpen) && (
                                <p className={`db-snippet${reportOpen ? ' full' : ''}`}>
                                  {rd.report}
                                </p>
                              )}

                              {(roundCites.length > 0 || (rd.report && hasParsed)) && (
                                <div className="db-round-actions">
                                  {roundCites.length > 0 && (
                                    <button
                                      type="button"
                                      className="db-round-cite-btn"
                                      aria-expanded={roundCitesOpen}
                                      data-on={roundCitesOpen || undefined}
                                      onClick={() => setExpandedRoundCites((m) => ({ ...m, [rdKey]: !roundCitesOpen }))}
                                    >
                                      <span>Cites ({roundCites.length})</span>
                                      <SvgIcon name={roundCitesOpen ? 'up2' : 'chev'} />
                                    </button>
                                  )}
                                  {rd.report && hasParsed && (
                                    <button
                                      type="button"
                                      className="db-btn xs ghost"
                                      onClick={() => setExpandedReports((m) => ({ ...m, [rdKey]: !reportOpen }))}
                                    >
                                      {reportOpen ? 'Hide raw report' : 'Raw report'}
                                    </button>
                                  )}
                                </div>
                              )}

                              {roundCitesOpen && roundCites.length > 0 && (
                                <div className="db-round-cites">
                                  {roundCites.map((c) => (
                                    <div key={String(c.id)} className="db-round-cite-card">
                                      <div className="db-row-between">
                                        <span className="db-cite-title">{c.title || 'Cite'}</span>
                                        <button
                                          type="button"
                                          className="db-note-btn"
                                          title="Copy cite"
                                          onClick={() => copyText(formatCiteForClipboard(c), c.title || 'cite')}
                                        >
                                          <SvgIcon name="copy" />
                                          <span>Copy</span>
                                        </button>
                                      </div>
                                      {c.cites && (
                                        <CiteContent
                                          text={c.cites}
                                          onCopyEmail={(em) => copyText(em, em)}
                                        />
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )
                  ) : (
                    /* Cites Subtab */
                    scoutCites.length === 0 ? (
                      <div className="db-empty">No cites disclosed for this team yet.</div>
                    ) : (
                      <>
                        {/* Side filter + Expand/Collapse toolbar */}
                        {(citeSideCounts.aff > 0 || citeSideCounts.neg > 0 || filteredCites.length > 1) && (
                          <div className="db-cites-bar">
                            <div className="db-chips" role="group" aria-label="Filter cites by side">
                              {(citeSideCounts.aff > 0 || citeSideCounts.neg > 0) && (
                                <>
                                  <button
                                    type="button"
                                    className="db-chip"
                                    data-on={citeSideFilter === 'all' || undefined}
                                    onClick={() => { setCiteSideFilter('all'); setCitesVisibleLimit(CITES_PAGE_SIZE); }}
                                  >
                                    All ({scoutCites.length})
                                  </button>
                                  {citeSideCounts.aff > 0 && (
                                    <button
                                      type="button"
                                      className="db-chip"
                                      data-on={citeSideFilter === 'A' || undefined}
                                      onClick={() => { setCiteSideFilter('A'); setCitesVisibleLimit(CITES_PAGE_SIZE); }}
                                    >
                                      Aff ({citeSideCounts.aff})
                                    </button>
                                  )}
                                  {citeSideCounts.neg > 0 && (
                                    <button
                                      type="button"
                                      className="db-chip"
                                      data-on={citeSideFilter === 'N' || undefined}
                                      onClick={() => { setCiteSideFilter('N'); setCitesVisibleLimit(CITES_PAGE_SIZE); }}
                                    >
                                      Neg ({citeSideCounts.neg})
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                            {filteredCites.length > 1 && (
                              <button
                                type="button"
                                className="db-btn xs ghost"
                                onClick={() => {
                                  const nextOpen = !allVisibleCitesOpen;
                                  setExpandedCites((prev) => {
                                    const next = { ...prev };
                                    for (const c of visibleCites) next[String(c.id)] = nextOpen;
                                    return next;
                                  });
                                }}
                              >
                                {allVisibleCitesOpen ? 'Collapse all' : 'Expand all'}
                              </button>
                            )}
                          </div>
                        )}

                        {scoutCites.length > 3 && (
                          <input
                            className="db-input"
                            placeholder="Filter cites by title, text, or tournament…"
                            aria-label="Filter team cites"
                            value={citeQuery}
                            onChange={(e) => {
                              setCiteQuery(e.target.value);
                              setCitesVisibleLimit(CITES_PAGE_SIZE);
                            }}
                          />
                        )}

                        {filteredCites.length === 0 ? (
                          <div className="db-empty">
                            No cites match this filter.
                            <div style={{ marginTop: 6 }}>
                              <button
                                type="button"
                                className="db-btn sm"
                                onClick={() => { setCiteSideFilter('all'); setCiteQuery(''); }}
                              >
                                Clear filter
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="db-list">
                            {visibleCites.map((c) => {
                              const cKey = String(c.id);
                              const isOpen = expandedCites[cKey] ?? filteredCites.length === 1;
                              const sideLabel = normalizeSideLabel(c.side) || c.side;
                              const meta = formatCiteRoundMeta(c);
                              const preview = !isOpen ? citePreviewText(c.cites) : '';
                              return (
                                <div
                                  key={cKey}
                                  className="db-item db-item-static db-cite-card"
                                  data-open={isOpen || undefined}
                                >
                                  <div className="db-cite-head">
                                    <button
                                      type="button"
                                      className="db-cite-toggle"
                                      aria-expanded={isOpen}
                                      onClick={() => setExpandedCites((m) => ({ ...m, [cKey]: !isOpen }))}
                                    >
                                      <SvgIcon name={isOpen ? 'chev' : 'chevR'} />
                                      {sideLabel && <span className="db-badge">{sideLabel}</span>}
                                      <span className="db-cite-title">{c.title || 'Untitled cite'}</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="db-note-btn"
                                      title="Copy cite"
                                      aria-label={`Copy ${c.title || 'cite'}`}
                                      onClick={() => copyText(formatCiteForClipboard(c), c.title || 'cite')}
                                    >
                                      <SvgIcon name="copy" />
                                    </button>
                                  </div>
                                  {meta && <div className="db-cite-meta">{meta}</div>}
                                  {!isOpen && preview && <p className="db-cite-preview">{preview}</p>}
                                  {isOpen && (
                                    c.cites ? (
                                      <CiteContent
                                        text={c.cites}
                                        onCopyEmail={(em) => copyText(em, em)}
                                      />
                                    ) : (
                                      <div className="db-cite-meta">No cite body provided.</div>
                                    )
                                  )}
                                </div>
                              );
                            })}
                            {filteredCites.length > visibleCites.length && (
                              <button
                                type="button"
                                className="db-btn sm full"
                                onClick={() => setCitesVisibleLimit((n) => n + CITES_PAGE_SIZE)}
                              >
                                Show more cites ({filteredCites.length - visibleCites.length} remaining)
                              </button>
                            )}
                          </div>
                        )}
                      </>
                    )
                  )}
                </div>
              )}
            </>
          )
        )}

        {/* ==================== TAB 3: WIKI SEARCH ==================== */}
        {tab === 'wiki' && !showingSignInForm && (
          !hasBridge ? (
            <div className="db-empty">Wiki search requires the Falcon desktop app.</div>
          ) : (
            <>
              {/* Unified Search Card */}
              <form className="db-card" onSubmit={(e) => void runWikiSearch(e)}>
                <div className="db-row" style={{ flexWrap: 'nowrap' }}>
                  <input
                    className="db-input"
                    placeholder="Search cards, cites, affs, DAs, OpenEv…"
                    aria-label="Search openCaselist wiki"
                    value={wikiQuery}
                    onChange={(e) => handleWikiQueryChange(e.target.value)}
                  />
                  {wikiStatus === 'searching' || wikiStatus === 'waiting' ? (
                    <button type="button" className="db-btn" onClick={() => void cancelWikiSearch()}>
                      Stop
                    </button>
                  ) : (
                    <button type="submit" className="db-btn primary" disabled={!wikiQuery.trim()}>
                      Search
                    </button>
                  )}
                </div>

                <div className="db-field">
                  <label>Circuits</label>
                  <div className="db-chips" role="group" aria-label="Circuits to search">
                    {wikiCircuits.map((c) => (
                      <button
                        key={c.name}
                        type="button"
                        className="db-chip"
                        title={c.label || c.name}
                        data-on={wikiScope.includes(c.name) || undefined}
                        onClick={() => toggleWikiCircuit(c.name)}
                      >
                        {formatCircuitLabel(c.name, c.label)}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Compact library & search status footer */}
                <div className="db-wiki-bar">
                  <span className="db-wiki-status">
                    {wikiStatus === 'waiting' ? (
                      displayedWikiHits.length > 0
                        ? `Showing ${displayedWikiHits.length} instant matches · Deep search in ${Math.max(1, wikiWaitSec)}s…`
                        : `OpenCaselist is pacing requests · Resuming in ${Math.max(1, wikiWaitSec)}s…`
                    ) : wikiStatus === 'searching' ? (
                      displayedWikiHits.length > 0
                        ? `Showing ${displayedWikiHits.length} instant matches · Scanning full docs…`
                        : 'Searching openCaselist documents…'
                    ) : wikiRateLimited ? (
                      displayedWikiHits.length > 0
                        ? `Showing ${displayedWikiHits.length} instant matches · Deep search busy, retry shortly`
                        : 'OpenCaselist is busy right now — try again in a moment'
                    ) : wikiStatus === 'stopped' ? (
                      `Search stopped · ${displayedWikiHits.length} results`
                    ) : syncingIndex ? (
                      'Updating local library…'
                    ) : displayedWikiHits.length > 0 ? (
                      `${displayedWikiHits.length} ${displayedWikiHits.length === 1 ? 'result' : 'results'}${!wikiHasSearched ? ' · press Enter for full docs' : ''}`
                    ) : localIndexed > 0 ? (
                      `${localIndexed.toLocaleString('en-US')} indexed locally`
                    ) : (
                      'Ready to search'
                    )}
                  </span>
                  <button
                    type="button"
                    className="db-btn sm ghost"
                    disabled={syncingIndex}
                    onClick={() => void syncWikiLibrary({ force: true })}
                    title="Refresh recent disclosures, team cites, and OpenEv files for instant search"
                  >
                    <span className={syncingIndex ? 'db-spin' : undefined}><SvgIcon name="refresh" /></span>
                    <span>{syncingIndex ? 'Syncing' : 'Sync'}</span>
                  </button>
                </div>

                {/* Client-side result filter */}
                {(localHits.length > 0 || liveHits.length > 0) && (
                  <input
                    className="db-input"
                    placeholder={`Filter ${displayedWikiHits.length} results…`}
                    aria-label="Filter results"
                    value={wikiFilter}
                    onChange={(e) => setWikiFilter(e.target.value)}
                  />
                )}
              </form>

              {wikiError && <div className="db-banner err">{wikiError}</div>}

              {/* Results list */}
              {displayedWikiHits.length > 0 ? (
                <div className="db-list">
                  {displayedWikiHits.map((h) => {
                    const dlKey = `wiki-${h.id}`;
                    const kindBadge = wikiHitBadge(h);
                    const isOpenEv = h.caselist.toLowerCase() === 'openev' || h.type === 'openev';
                    const canScout = !isOpenEv && Boolean(h.caselist && h.school && h.team);
                    const circuitLabel = formatCircuitLabel(h.caselist, h.caselistLabel);
                    const metaText = isOpenEv
                      ? (h.caselistLabel || 'OpenEv')
                      : [h.tournament, h.round ? `Rd ${h.round}` : '', h.side].filter(Boolean).join(' · ')
                        || (h.type === 'team' ? 'Team page' : '');
                    return (
                      <div key={h.id} className="db-item db-item-static">
                        <div className="db-item-top">
                          {circuitLabel && (
                            <span className={`db-badge ${isOpenEv ? 'openev' : ''}`}>
                              {circuitLabel}
                            </span>
                          )}
                          {kindBadge && (
                            <span className={`db-badge ${kindBadge.cls}`}>
                              {kindBadge.label}
                            </span>
                          )}
                          {canScout ? (
                            <button
                              className="db-link"
                              title={`Scout ${h.teamLabel || `${h.school} ${h.team}`}`}
                              onClick={() => jumpToScoutFromHit(h)}
                            >
                              {h.teamLabel || `${h.school} ${h.team}`}
                            </button>
                          ) : h.teamLabel ? (
                            <span className="db-item-mut">{h.teamLabel}</span>
                          ) : null}
                        </div>

                        <div className="db-item-title">{h.title || h.path || 'Untitled'}</div>
                        {h.snippet && <p className="db-snippet">{h.snippet}</p>}

                        {(metaText || h.path || canScout) && (
                          <div className="db-row-between">
                            <span className="db-item-mut">{metaText}</span>
                            {h.path ? (
                              <button
                                className="db-btn sm"
                                disabled={downloadingKey === dlKey}
                                onClick={() => void openCaselistDocx({
                                  caselist: h.caselist,
                                  school: h.school,
                                  team: h.team,
                                  path: h.path!,
                                }, dlKey)}
                              >
                                {downloadingKey === dlKey ? 'Opening…' : 'Open in Falcon'}
                              </button>
                            ) : canScout ? (
                              <button
                                className="db-btn sm"
                                onClick={() => jumpToScoutFromHit(h)}
                              >
                                Scout Team
                              </button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="db-empty">
                  {wikiStatus === 'searching' || wikiStatus === 'waiting'
                    ? 'Searching openCaselist…'
                    : wikiHasSearched && wikiQuery.trim()
                      ? `No matches found for “${wikiQuery.trim()}” in the selected circuits. Try selecting more circuits or broadening your search.`
                      : wikiQuery.trim().length >= 2
                        ? 'No instant matches yet — press Enter or click Search to scan full openCaselist documents.'
                        : 'Search openCaselist disclosures, cites, and OpenEv files. Instant matches appear as you type; press Enter to search full document text.'}
                </div>
              )}
            </>
          )
        )}

        {/* ==================== TAB 4: DISCLOSE ==================== */}
        {tab === 'disclose' && !showingSignInForm && (
          !hasBridge ? (
            <div className="db-empty">Uploading to openCaselist requires the Falcon desktop app.</div>
          ) : (
            <>
              {/* Team Target Picker */}
              <div className="db-card">
                <div className="db-sec-title">Team Destination</div>

                <div className="db-field">
                  <label htmlFor="db-dis-cl">Caselist</label>
                  <div className="db-sel-wrap">
                    <select
                      id="db-dis-cl"
                      className="db-select"
                      value={target.caselist}
                      onChange={(e) => {
                        const cl = e.target.value;
                        const item = caselists.find((c) => c.name === cl);
                        setSchoolFilter('');
                        updateTarget({
                          caselist: cl,
                          caselistLabel: item?.label,
                          caselistEvent: item?.event,
                          school: '',
                          team: '',
                        });
                      }}
                    >
                      {caselists.map((c) => (
                        <option key={c.name} value={c.name}>{c.label || formatCircuitLabel(c.name)}</option>
                      ))}
                    </select>
                    <SvgIcon name="chev" />
                  </div>
                </div>

                <div className="db-field">
                  <label htmlFor="db-dis-sch-q">School {schoolsLoading ? '(loading…)' : `(${schools.length})`}</label>
                  <input
                    id="db-dis-sch-q"
                    className="db-input"
                    placeholder="Filter schools…"
                    value={schoolFilter}
                    onChange={(e) => setSchoolFilter(e.target.value)}
                  />
                  <div className="db-sel-wrap">
                    <select
                      aria-label="School"
                      className="db-select"
                      value={target.school}
                      onChange={(e) => {
                        const sc = e.target.value;
                        const item = schools.find((s) => s.name === sc);
                        updateTarget({ ...target, school: sc, schoolLabel: item?.label, team: '', teamLabel: undefined });
                      }}
                    >
                      <option value="">Select school…</option>
                      {target.school && !filteredSchools.some((s) => s.name === target.school) && (
                        <option value={target.school}>{target.schoolLabel || target.school}</option>
                      )}
                      {filteredSchools.map((s) => (
                        <option key={s.name} value={s.name}>{s.label || s.name}</option>
                      ))}
                    </select>
                    <SvgIcon name="chev" />
                  </div>
                </div>

                <div className="db-field">
                  <label htmlFor="db-dis-team">Team {teamsLoading ? '(loading…)' : ''}</label>
                  <div className="db-sel-wrap">
                    <select
                      id="db-dis-team"
                      className="db-select"
                      value={target.team}
                      disabled={!target.school}
                      onChange={(e) => {
                        const tm = e.target.value;
                        const item = teams.find((t) => t.team === tm);
                        updateTarget({ ...target, team: tm, teamLabel: item?.label || tm });
                      }}
                    >
                      <option value="">Select team…</option>
                      {target.team && !teams.some((t) => t.team === target.team) && (
                        <option value={target.team}>{target.teamLabel || target.team}</option>
                      )}
                      {teams.map((t) => (
                        <option key={t.team} value={t.team}>{t.label || t.team}</option>
                      ))}
                    </select>
                    <SvgIcon name="chev" />
                  </div>
                </div>
              </div>

              {/* Document to Disclose */}
              <div className="db-card">
                <div className="db-sec-title">Document &amp; Export Mode</div>

                <div className="db-field">
                  <label htmlFor="db-dis-doc">Open Falcon document</label>
                  <div className="db-sel-wrap">
                    <select
                      id="db-dis-doc"
                      className="db-select"
                      value={selectedDoc?.id ?? activeDocId}
                      onChange={(e) => {
                        setDiscloseDocId(Number(e.target.value));
                      }}
                    >
                      {docs.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}{d.speech ? ' [Speech]' : ''}{d.dirty ? ' •' : ''}
                        </option>
                      ))}
                    </select>
                    <SvgIcon name="chev" />
                  </div>
                </div>

                <div className="db-field">
                  <label>Export mode</label>
                  <div className="db-seg" role="group" aria-label="Export mode">
                    {EXPORT_MODES.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        data-on={exportMode === m.id || undefined}
                        onClick={() => setExportMode(m.id)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <span className="db-muted">{exportModeMeta.hint}</span>
                </div>

                <div className="db-field">
                  <div className="db-row-between">
                    <label htmlFor="db-dis-fn">Upload filename</label>
                    <span className="db-item-mut">Auto-named by openCaselist</span>
                  </div>
                  <input
                    id="db-dis-fn"
                    className="db-input db-input-ro"
                    readOnly
                    value={caselistFile.filename}
                    title={caselistFile.filename}
                    placeholder={`School-Team-${targetIsPf ? 'Pro' : 'Aff'}-Tournament-Round-1.docx`}
                  />
                  <div className="db-banner warn db-rename-warn" role="status">
                    {caselistFile.complete ? (
                      <>
                        <strong>File will be renamed: {caselistFile.filename}</strong>
                        <span>
                          openCaselist automatically renames uploaded files using your school, team, side, tournament, and round.
                        </span>
                      </>
                    ) : (
                      <>
                        <strong>openCaselist automatically renames uploaded files</strong>
                        <span>
                          Files are renamed to{' '}
                          <code>{`School-Team-${targetIsPf ? 'Pro' : 'Aff'}-Tournament-Round-1.docx`}</code>.
                          {' '}Fill in {formatMissingFields(caselistFile.missing)} to preview the exact filename.
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Round Details */}
              <div className="db-card">
                <div className="db-sec-head">
                  <span className="db-sec-title">Round Details</span>
                  {activeRound && (
                    <button
                      type="button"
                      className="db-btn sm ghost"
                      onClick={() => fillDiscloseFromActive(activeRound)}
                    >
                      Fill from Active Round
                    </button>
                  )}
                </div>

                <div className="db-grid2">
                  <div className="db-field">
                    <label htmlFor="db-dis-tourn">Tournament</label>
                    <input
                      id="db-dis-tourn"
                      className="db-input"
                      placeholder="TOC 2026"
                      value={discloseRound.tournament}
                      onChange={(e) => setDiscloseRound((r) => ({ ...r, tournament: e.target.value }))}
                    />
                  </div>
                  <div className="db-field">
                    <label htmlFor="db-dis-rd">Round</label>
                    <input
                      id="db-dis-rd"
                      className="db-input"
                      placeholder="4"
                      value={discloseRound.round}
                      onChange={(e) => setDiscloseRound((r) => ({ ...r, round: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="db-field">
                  <label>Side</label>
                  <div className="db-seg" role="group" aria-label="Round side">
                    {(['Aff', 'Neg'] as const).map((s) => (
                      <button
                        key={s}
                        type="button"
                        data-on={discloseRound.side === s || undefined}
                        onClick={() => setDiscloseRound((r) => ({ ...r, side: s }))}
                      >
                        {displayCaselistSide(s, { caselist: target.caselist, event: targetEvent }) || s}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="db-grid2">
                  <div className="db-field">
                    <label htmlFor="db-dis-opp">Opponent</label>
                    <input
                      id="db-dis-opp"
                      className="db-input"
                      placeholder="School Code"
                      value={discloseRound.opponent}
                      onChange={(e) => setDiscloseRound((r) => ({ ...r, opponent: e.target.value }))}
                    />
                  </div>
                  <div className="db-field">
                    <label htmlFor="db-dis-judge">Judge</label>
                    <input
                      id="db-dis-judge"
                      className="db-input"
                      placeholder="Judge Name"
                      value={discloseRound.judge}
                      onChange={(e) => setDiscloseRound((r) => ({ ...r, judge: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="db-field">
                  <div className="db-row-between">
                    <label htmlFor="db-dis-rep">Round report</label>
                    <button type="button" className="db-btn sm ghost" onClick={handleAutoDraftReport}>
                      Auto-Draft from Doc
                    </button>
                  </div>
                  <textarea
                    id="db-dis-rep"
                    className="db-textarea"
                    placeholder="1AC -- Advantage 1, Advantage 2"
                    value={discloseRound.report}
                    onChange={(e) => setDiscloseRound((r) => ({ ...r, report: e.target.value }))}
                  />
                </div>
              </div>

              {/* Show Before Send Confirmation Strip */}
              <div className="db-confirm" aria-label="Disclosure summary before upload">
                <div className="db-sec-title">Review Before Upload</div>
                <div className="db-confirm-row">
                  <span>DESTINATION</span>
                  <b title={destLabel}>{destLabel}</b>
                </div>
                <div className="db-confirm-row">
                  <span>FILE</span>
                  <b title={finalFilename}>{finalFilename} · {exportModeMeta.label}</b>
                </div>
                <div className="db-confirm-row">
                  <span>ROUND</span>
                  <b>
                    {[discloseRound.tournament || '—', discloseRound.round || '—', discloseSideDisplay].join(' · ')}
                  </b>
                </div>
              </div>

              {uploadError && <div className="db-banner err">{uploadError}</div>}
              {uploadSuccess && (
                <div className="db-banner ok">
                  <strong>Uploaded {uploadSuccess.filename}</strong>
                  {uploadSuccess.teamUrl && (
                    <a href={uploadSuccess.teamUrl} target="_blank" rel="noreferrer">
                      View team page on openCaselist →
                    </a>
                  )}
                </div>
              )}

              <button
                type="button"
                className="db-btn primary full"
                disabled={!canUpload}
                onClick={() => void handleUpload()}
              >
                <SvgIcon name="upload" />
                <span>{uploading ? 'Uploading to Caselist…' : 'Upload to Caselist'}</span>
              </button>
            </>
          )
        )}
      </div>
      </div>
    </aside>
  );
});
