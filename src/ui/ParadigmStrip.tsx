import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { JudgeCandidate, JudgeParadigm, ParadigmLookupResult, TabroomRound } from '../debate/types';
import { defaultSpeechForSide, formatSpeechDocName, normalizeSideLabel, speechPresetsForSide } from '../debate/naming';
import { formatDecisionBadge } from '../debate/decisions';
import { P, onPrefs, pref } from '../editor/prefs';
import { SvgIcon } from './icons';
import './debate.css';

export interface ParadigmStripProps {
  round: TabroomRound;
  paradigm: ParadigmLookupResult | null;
  loading: boolean;
  error: string | null;
  onSelectJudge: (judge: JudgeCandidate) => void;
  onRefreshParadigm: () => void;
  onOpenDrawer: (tab: 'round' | 'scout' | 'wiki' | 'disclose') => void;
  onScoutOpponent: (opponent: string) => void;
  onNewSpeechDoc: (speech: string) => void;
  onRenameSpeechDoc: (speech: string) => void;
  onHide: () => void;
  flash: (msg: string) => void;
}

const POP_EXIT_MS = 140;
const COPY_FEEDBACK_MS = 1500;
const MAX_INLINE_TAGS = 2;

function isMultiple(p: ParadigmLookupResult | null): p is { multiple: true; candidates: JudgeCandidate[] } {
  return !!p && 'multiple' in p && p.multiple === true;
}

function reducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('reduce-motion')) return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

interface RoundParts {
  roundLabel: string;
  side: string;
  opponent: string;
  room: string;
  fallback: string;
}

function parseRoundParts(r: TabroomRound): RoundParts {
  const rawRound = (r.round ?? '').trim();
  const roundLabel = rawRound ? (/^\d+$/.test(rawRound) ? `Rd ${rawRound}` : rawRound) : '';
  const side = normalizeSideLabel(r.side) || (r.side ?? '').trim();
  const opponent = (r.opponent ?? '').trim();
  const room = (r.room ?? '').trim();
  const hasAny = !!(roundLabel || side || opponent || room);
  const fallback = hasAny ? '' : (r.tournament?.trim() || 'Active Round');
  return { roundLabel, side, opponent, room, fallback };
}

/** Keeps a popover mounted briefly during its exit transition so close is smooth and interruptible. */
function usePresence(open: boolean, exitMs: number): { mounted: boolean; state: 'open' | 'closing' } {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    if (reducedMotion()) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitMs]);

  return { mounted: open || mounted, state: open ? 'open' : 'closing' };
}

/** Anchor a popover horizontally to its trigger button while keeping it inside the strip bounds. */
function computePopoverAnchor(
  wrap: HTMLElement | null,
  trigger: HTMLElement | null,
  maxWidth: number,
  align: 'left' | 'right',
): CSSProperties | undefined {
  if (!wrap || !trigger) return undefined;
  const wrapRect = wrap.getBoundingClientRect();
  const btnRect = trigger.getBoundingClientRect();
  if (wrapRect.width <= 0 || btnRect.width <= 0) return undefined;

  const pad = 12;
  const popWidth = Math.min(maxWidth, Math.max(0, wrapRect.width - pad * 2));
  const desiredLeft = align === 'left'
    ? btnRect.left - wrapRect.left
    : (btnRect.right - wrapRect.left) - popWidth;
  const maxLeft = Math.max(pad, wrapRect.width - popWidth - pad);
  const left = Math.max(pad, Math.min(desiredLeft, maxLeft));
  const triggerCenter = btnRect.left + btnRect.width / 2 - wrapRect.left;
  const originX = Math.max(16, Math.min(popWidth - 16, triggerCenter - left));

  return {
    left: `${Math.round(left)}px`,
    right: 'auto',
    width: `${Math.round(popWidth)}px`,
    '--jp-origin': `${Math.round(originX)}px 0px`,
  } as CSSProperties;
}

export const ParadigmStrip = memo(function ParadigmStrip({
  round,
  paradigm,
  loading,
  error,
  onSelectJudge,
  onRefreshParadigm,
  onOpenDrawer,
  onScoutOpponent,
  onNewSpeechDoc,
  onRenameSpeechDoc,
  onHide,
  flash,
}: ParadigmStripProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const judgeBtnRef = useRef<HTMLButtonElement>(null);
  const speechBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [expanded, setExpanded] = useState(false);
  const [speechOpen, setSpeechOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [judgePopStyle, setJudgePopStyle] = useState<CSSProperties | undefined>(undefined);
  const [speechPopStyle, setSpeechPopStyle] = useState<CSSProperties | undefined>(undefined);

  const presets = useMemo(() => speechPresetsForSide(round.side), [round.side]);
  const [chosenSpeech, setChosenSpeech] = useState(() => defaultSpeechForSide(round.side));
  const [speechTemplate, setSpeechTemplate] = useState(() => pref(P.speechNameTemplate));
  useEffect(() => onPrefs(() => setSpeechTemplate(pref(P.speechNameTemplate))), []);

  useEffect(() => {
    setChosenSpeech((cur) => (presets.includes(cur) ? cur : defaultSpeechForSide(round.side)));
  }, [round.side, presets]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  // Close popovers on outside click or Escape
  useEffect(() => {
    if (!expanded && !speechOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setExpanded(false);
        setSpeechOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setExpanded(false);
        setSpeechOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [expanded, speechOpen]);

  const multi = isMultiple(paradigm);
  const loaded: JudgeParadigm | null = paradigm && !multi ? paradigm : null;
  const judgeLabel = loaded?.name || round.judge?.trim() || '';
  // Close judge popover if the active round loses its judge
  useEffect(() => {
    if (!judgeLabel && expanded) setExpanded(false);
  }, [judgeLabel, expanded]);

  // Anchor popovers directly under their trigger buttons with origin-aware scaling
  useLayoutEffect(() => {
    if (!expanded) return;
    const update = () => {
      setJudgePopStyle(computePopoverAnchor(wrapRef.current, judgeBtnRef.current, 620, 'left'));
    };
    update();
    window.addEventListener('resize', update);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && wrapRef.current) {
      ro = new ResizeObserver(update);
      ro.observe(wrapRef.current);
    }
    return () => {
      window.removeEventListener('resize', update);
      ro?.disconnect();
    };
  }, [expanded, judgeLabel]);

  useLayoutEffect(() => {
    if (!speechOpen) return;
    const update = () => {
      setSpeechPopStyle(computePopoverAnchor(wrapRef.current, speechBtnRef.current, 340, 'right'));
    };
    update();
    window.addEventListener('resize', update);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && wrapRef.current) {
      ro = new ResizeObserver(update);
      ro.observe(wrapRef.current);
    }
    return () => {
      window.removeEventListener('resize', update);
      ro?.disconnect();
    };
  }, [speechOpen]);

  const judgePresence = usePresence(expanded && !!judgeLabel, POP_EXIT_MS);
  const speechPresence = usePresence(speechOpen, POP_EXIT_MS);

  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const roundParts = useMemo(() => parseRoundParts(round), [round]);
  const showStripDecision = Boolean(round.decision || !round.current);
  const stripDecision = useMemo(
    () => (showStripDecision ? formatDecisionBadge(round.decision, { isCurrent: round.current }) : null),
    [showStripDecision, round.decision, round.current],
  );
  const primaryEmail = loaded?.emails[0] ?? '';

  // Avoid repeating the "Email Chain" pill right next to the judge's actual email copy button
  const inlineTags = useMemo(() => {
    if (!loaded?.tags.length) return [];
    return loaded.tags.filter((t) => !(primaryEmail && t.label.toLowerCase() === 'email chain'));
  }, [loaded?.tags, primaryEmail]);

  const visibleInlineTags = inlineTags.slice(0, MAX_INLINE_TAGS);
  const extraTagCount = Math.max(0, inlineTags.length - visibleInlineTags.length);

  const speechPreview = speechPresence.mounted
    ? formatSpeechDocName(round, {
        speech: chosenSpeech,
        template: speechTemplate,
      })
    : '';

  const copyValue = useCallback(async (text: string, key: string, label?: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        copyTimerRef.current = null;
      }, COPY_FEEDBACK_MS);
      flash(`Copied ${label ?? text}`);
    } catch {
      flash('Could not copy to clipboard');
    }
  }, [flash]);

  const toggleExpanded = () => {
    setSpeechOpen(false);
    setExpanded((v) => !v);
  };
  const toggleSpeech = () => {
    setExpanded(false);
    setSpeechOpen((v) => !v);
  };

  const hasMatchup = !!(roundParts.side || roundParts.opponent);
  const hasRoundLead = !!(roundParts.roundLabel || hasMatchup);
  const roundMeta = [round.tournament?.trim(), stripDecision?.title].filter(Boolean).join(' — ');
  const roundTitle = roundMeta
    ? `Round details: ${roundMeta}`
    : 'Round details: Open in Debate drawer';

  return (
    <div ref={wrapRef} className="jp-wrap" role="region" aria-label="Active round and judge paradigm">
      <div className="jp-strip">
        <div className="jp-left">
          <button
            className="jp-round"
            title={roundTitle}
            onMouseDown={keepFocus}
            onClick={() => onOpenDrawer('round')}
          >
            {round.current && <i className="jp-live" aria-hidden="true" />}
            {stripDecision && (
              <span
                className={`db-badge ${stripDecision.tone}`}
                aria-label={stripDecision.ariaLabel}
              >
                {stripDecision.label}
              </span>
            )}
            <span className="jp-round-text">
              {roundParts.fallback ? (
                <span className="jp-round-emph">{roundParts.fallback}</span>
              ) : (
                <>
                  {roundParts.roundLabel && <span className="jp-round-emph">{roundParts.roundLabel}</span>}
                  {roundParts.roundLabel && hasMatchup && <span className="jp-dot-sep" aria-hidden="true">·</span>}
                  {roundParts.side && <span className="jp-round-emph">{roundParts.side}</span>}
                  {roundParts.side && roundParts.opponent && <span className="jp-round-dim"> vs </span>}
                  {!roundParts.side && roundParts.opponent && <span className="jp-round-dim">vs </span>}
                  {roundParts.opponent && <span className="jp-round-emph">{roundParts.opponent}</span>}
                  {roundParts.room && (
                    <span className={hasRoundLead ? 'jp-round-room' : 'jp-round-emph'}>
                      {hasRoundLead && <span className="jp-dot-sep" aria-hidden="true">·</span>}
                      {roundParts.room}
                    </span>
                  )}
                </>
              )}
            </span>
          </button>

          <span className="jp-sep" aria-hidden="true" />

          <div className="jp-judge-wrap">
            {!judgeLabel ? (
              <button
                className="jp-judge jp-judge-empty"
                title="Add judge: Edit active round in Debate drawer"
                onMouseDown={keepFocus}
                onClick={() => onOpenDrawer('round')}
              >
                <span className="jp-judge-nm">Add judge…</span>
              </button>
            ) : (
              <>
                <button
                  ref={judgeBtnRef}
                  className="jp-judge"
                  data-on={expanded || undefined}
                  aria-expanded={expanded}
                  aria-label={expanded ? `Collapse judge paradigm for ${judgeLabel}` : `Expand judge paradigm for ${judgeLabel}`}
                  title={expanded ? 'Judge paradigm: Collapse' : 'Judge paradigm: View full paradigm'}
                  onMouseDown={keepFocus}
                  onClick={toggleExpanded}
                >
                  <span className="jp-judge-nm">{judgeLabel}</span>
                  <span className="jp-chev" aria-hidden="true">
                    <SvgIcon name="chev" />
                  </span>
                </button>

                {loading && <span className="jp-muted">Loading paradigm…</span>}

                {!loading && multi && (
                  <button
                    className="jp-pill warn"
                    title="Select judge: Multiple Tabroom profiles match this name"
                    onMouseDown={keepFocus}
                    onClick={() => { setSpeechOpen(false); setExpanded(true); }}
                  >
                    Pick judge ({paradigm.candidates.length})
                  </button>
                )}

                {!loading && error && !loaded && !multi && (
                  <button
                    className="jp-err"
                    title={`No paradigm: ${error}`}
                    onMouseDown={keepFocus}
                    onClick={() => { setSpeechOpen(false); setExpanded(true); }}
                  >
                    No paradigm
                  </button>
                )}

                {!loading && loaded && (
                  <>
                    {visibleInlineTags.length > 0 && (
                      <span className="jp-pills">
                        {visibleInlineTags.map((t) => (
                          <span key={t.label} className={`jp-pill ${t.tone}`}>{t.label}</span>
                        ))}
                        {extraTagCount > 0 && (
                          <button
                            className="jp-pill neutral jp-pill-more"
                            title="More paradigm tags: View full judge paradigm"
                            aria-label={`${extraTagCount} more paradigm tags`}
                            onMouseDown={keepFocus}
                            onClick={() => { setSpeechOpen(false); setExpanded(true); }}
                          >
                            +{extraTagCount}
                          </button>
                        )}
                      </span>
                    )}

                    {primaryEmail && (
                      <button
                        className="jp-email jp-strip-email"
                        data-copied={copiedKey === 'strip-email' || undefined}
                        title={copiedKey === 'strip-email' ? `Copied: ${primaryEmail}` : `Copy judge email: ${primaryEmail}`}
                        aria-label={`Copy judge email ${primaryEmail}`}
                        onMouseDown={keepFocus}
                        onClick={() => void copyValue(primaryEmail, 'strip-email')}
                      >
                        <span className="jp-copy-ico" aria-hidden="true">
                          <span className="jp-ico-copy"><SvgIcon name="copy" /></span>
                          <span className="jp-ico-check"><SvgIcon name="check" /></span>
                        </span>
                        <span className="jp-email-addr">{primaryEmail}</span>
                      </button>
                    )}

                    {loaded.blurb && (
                      <span className="jp-blurb" title={loaded.blurb}>{loaded.blurb}</span>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </div>

        <div className="jp-actions">
          <button
            ref={speechBtnRef}
            className="jp-btn jp-btn-speech"
            data-on={speechOpen || undefined}
            aria-expanded={speechOpen}
            aria-label="Name Speech"
            title="Name Speech: Auto-name or create a speech doc for this round"
            onMouseDown={keepFocus}
            onClick={toggleSpeech}
          >
            <span className="jp-btn-lbl">Name Speech</span>
            <span className="jp-btn-lbl-short" aria-hidden="true">Speech</span>
            <span className="jp-caret" aria-hidden="true">
              <SvgIcon name="caret" />
            </span>
          </button>

          <button
            className="jp-btn jp-btn-scout"
            title={round.opponent ? `Scout opponent: Look up ${round.opponent} on openCaselist` : 'Scout opponent: Search openCaselist'}
            aria-label={round.opponent ? `Scout ${round.opponent}` : 'Scout opponent'}
            onMouseDown={keepFocus}
            onClick={() => onScoutOpponent(round.opponent || '')}
          >
            <SvgIcon name="search" />
            <span className="jp-btn-lbl">Scout</span>
          </button>

          <button
            className="jp-btn jp-btn-disclose"
            title="Disclose round: Upload this round to openCaselist"
            aria-label="Disclose round"
            onMouseDown={keepFocus}
            onClick={() => onOpenDrawer('disclose')}
          >
            <SvgIcon name="upload" />
            <span className="jp-btn-lbl">Disclose</span>
          </button>

          <span className="jp-sep jp-sep-act" aria-hidden="true" />

          <button
            className="jp-ico jp-close"
            aria-label="Hide active round bar"
            title="Hide round bar: Re-open anytime from the Debate drawer"
            onMouseDown={keepFocus}
            onClick={onHide}
          >
            <SvgIcon name="x" />
          </button>
        </div>
      </div>

      {judgePresence.mounted && judgeLabel && (
        <div
          className="jp-pop"
          data-state={judgePresence.state}
          style={judgePopStyle}
          role="dialog"
          aria-label={`Judge paradigm for ${judgeLabel}`}
        >
          <div className="jp-pop-head">
            <div className="jp-pop-title">
              <b>{judgeLabel}</b>
              {loaded?.certifications && loaded.certifications.length > 0 && (
                <div className="jp-pop-certs">
                  {loaded.certifications.map((c) => (
                    <span key={c} className="jp-pill neutral">{c}</span>
                  ))}
                </div>
              )}
            </div>

            <div className="jp-pop-tools">
              <button
                className="jp-ico"
                aria-label="Refresh judge paradigm"
                title="Refresh paradigm: Reload from Tabroom"
                disabled={loading}
                onMouseDown={keepFocus}
                onClick={onRefreshParadigm}
              >
                <span className={loading ? 'db-spin' : undefined}><SvgIcon name="refresh" /></span>
              </button>
              {loaded?.url && (
                <a className="jp-ext" href={loaded.url} target="_blank" rel="noreferrer" title="Tabroom: Open judge profile in browser">
                  <span>Tabroom</span>
                  <SvgIcon name="ext" />
                </a>
              )}
              <button
                className="jp-ico"
                aria-label="Close paradigm popover"
                title="Close (Esc)"
                onMouseDown={keepFocus}
                onClick={() => setExpanded(false)}
              >
                <SvgIcon name="x" />
              </button>
            </div>
          </div>

          {loading && <div className="jp-muted">Loading judge paradigm from Tabroom…</div>}

          {!loading && multi && (
            <>
              <div className="db-muted">Multiple judges matched “{round.judge}”. Pick the right judge:</div>
              <div className="jp-cands">
                {paradigm.candidates.map((c) => (
                  <button
                    key={c.id}
                    className="jp-cand"
                    onMouseDown={keepFocus}
                    onClick={() => onSelectJudge(c)}
                  >
                    <b>{c.name}</b>
                    <span>{c.schools.join(', ') || `Judge #${c.id}`}</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {!loading && error && !loaded && !multi && (
            <div className="db-banner err">
              <span>{error}</span>
              <div className="db-row" style={{ marginTop: 4 }}>
                <button className="db-btn sm" onMouseDown={keepFocus} onClick={onRefreshParadigm}>
                  <SvgIcon name="refresh" />Retry
                </button>
              </div>
            </div>
          )}

          {!loading && loaded && (
            <>
              {loaded.tags.length > 0 && (
                <div className="jp-pop-tags">
                  {loaded.tags.map((t) => (
                    <span key={t.label} className={`jp-pill ${t.tone}`}>{t.label}</span>
                  ))}
                </div>
              )}

              {loaded.emails.length > 0 && (
                <div className="jp-pop-emails">
                  <span className="jp-pop-emails-lbl">EMAIL CHAIN</span>
                  {loaded.emails.map((email) => {
                    const key = `pop-email:${email}`;
                    const copied = copiedKey === key;
                    return (
                      <button
                        key={email}
                        className="jp-email"
                        data-copied={copied || undefined}
                        title={copied ? `Copied: ${email}` : `Copy email: ${email}`}
                        onMouseDown={keepFocus}
                        onClick={() => void copyValue(email, key)}
                      >
                        <span className="jp-copy-ico" aria-hidden="true">
                          <span className="jp-ico-copy"><SvgIcon name="copy" /></span>
                          <span className="jp-ico-check"><SvgIcon name="check" /></span>
                        </span>
                        <span className="jp-email-addr">{email}</span>
                      </button>
                    );
                  })}
                  {loaded.emails.length > 1 && (
                    <button
                      className="db-btn sm ghost"
                      onMouseDown={keepFocus}
                      onClick={() => void copyValue(loaded.emails.join(', '), 'pop-email-all', 'all emails')}
                    >
                      {copiedKey === 'pop-email-all' ? 'Copied all' : 'Copy all'}
                    </button>
                  )}
                </div>
              )}

              <div className="jp-pop-text">
                {loaded.text?.trim() || 'This judge has not posted a paradigm on Tabroom.'}
              </div>
            </>
          )}
        </div>
      )}

      {speechPresence.mounted && (
        <div
          className="jp-speech-pop"
          data-state={speechPresence.state}
          style={speechPopStyle}
          role="dialog"
          aria-label="Auto-name speech document"
        >
          <div className="db-sec-head">
            <span className="db-sec-title">Auto-name Speech Doc</span>
            <button
              className="jp-ico"
              aria-label="Close speech picker"
              title="Close (Esc)"
              onMouseDown={keepFocus}
              onClick={() => setSpeechOpen(false)}
            >
              <SvgIcon name="x" />
            </button>
          </div>

          <div className="db-chips" role="group" aria-label="Speech">
            {presets.map((s) => (
              <button
                key={s}
                className="db-chip"
                data-on={chosenSpeech === s || undefined}
                onMouseDown={keepFocus}
                onClick={() => setChosenSpeech(s)}
              >
                {s}
              </button>
            ))}
          </div>

          <div className="db-preview" title={speechPreview}>{speechPreview}</div>

          <div className="db-row">
            <button
              className="db-btn primary sm"
              style={{ flex: 1 }}
              onMouseDown={keepFocus}
              onClick={() => {
                onNewSpeechDoc(chosenSpeech);
                setSpeechOpen(false);
              }}
            >
              New Speech Doc
            </button>
            <button
              className="db-btn sm"
              style={{ flex: 1 }}
              onMouseDown={keepFocus}
              onClick={() => {
                onRenameSpeechDoc(chosenSpeech);
                setSpeechOpen(false);
              }}
            >
              Rename Speech Doc
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
