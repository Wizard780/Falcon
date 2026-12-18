import { memo, useEffect, useMemo, useRef, useState } from 'react';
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

function isMultiple(p: ParadigmLookupResult | null): p is { multiple: true; candidates: JudgeCandidate[] } {
  return !!p && 'multiple' in p && p.multiple === true;
}

function formatRoundChip(r: TabroomRound): string {
  const parts: string[] = [];
  const rawRound = (r.round ?? '').trim();
  if (rawRound) parts.push(/^\d+$/.test(rawRound) ? `Rd ${rawRound}` : rawRound);
  const side = normalizeSideLabel(r.side) || (r.side ?? '').trim();
  const opp = (r.opponent ?? '').trim();
  if (side && opp) parts.push(`${side} vs ${opp}`);
  else if (side) parts.push(side);
  else if (opp) parts.push(`vs ${opp}`);
  const room = (r.room ?? '').trim();
  if (room) parts.push(room);
  if (!parts.length && r.tournament?.trim()) parts.push(r.tournament.trim());
  return parts.join(' · ') || 'Active Round';
}

async function copyText(text: string, flash: (msg: string) => void, label?: string) {
  try {
    await navigator.clipboard.writeText(text);
    flash(`Copied ${label ?? text}`);
  } catch {
    flash('Could not copy to clipboard');
  }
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
  const [expanded, setExpanded] = useState(false);
  const [speechOpen, setSpeechOpen] = useState(false);
  const presets = useMemo(() => speechPresetsForSide(round.side), [round.side]);
  const [chosenSpeech, setChosenSpeech] = useState(() => defaultSpeechForSide(round.side));
  const [speechTemplate, setSpeechTemplate] = useState(() => pref(P.speechNameTemplate));
  useEffect(() => onPrefs(() => setSpeechTemplate(pref(P.speechNameTemplate))), []);

  useEffect(() => {
    setChosenSpeech((cur) => (presets.includes(cur) ? cur : defaultSpeechForSide(round.side)));
  }, [round.side, presets]);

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

  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const multi = isMultiple(paradigm);
  const loaded: JudgeParadigm | null = paradigm && !multi ? paradigm : null;
  const judgeLabel = loaded?.name || round.judge?.trim() || '';
  const roundSummary = useMemo(() => formatRoundChip(round), [round]);
  const showStripDecision = Boolean(round.decision || !round.current);
  const stripDecision = useMemo(
    () => (showStripDecision ? formatDecisionBadge(round.decision, { isCurrent: round.current }) : null),
    [showStripDecision, round.decision, round.current],
  );
  const speechPreview = speechOpen
    ? formatSpeechDocName(round, {
        speech: chosenSpeech,
        template: speechTemplate,
      })
    : '';

  const toggleExpanded = () => {
    setSpeechOpen(false);
    setExpanded((v) => !v);
  };
  const toggleSpeech = () => {
    setExpanded(false);
    setSpeechOpen((v) => !v);
  };

  return (
    <div ref={wrapRef} className="jp-wrap" role="region" aria-label="Active round and judge paradigm">
      <div className="jp-strip">
        <div className="jp-left">
          <button
            className="jp-round"
            title={`${round.tournament ? `${round.tournament} — ` : ''}${stripDecision ? `${stripDecision.title} — ` : ''}Open round details`}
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
            <span>{roundSummary}</span>
          </button>

          <span className="jp-sep" aria-hidden="true" />

          <div className="jp-judge-wrap">
            {!judgeLabel ? (
              <button
                className="jp-judge jp-judge-empty"
                onMouseDown={keepFocus}
                onClick={() => onOpenDrawer('round')}
              >
                Add judge…
              </button>
            ) : (
              <>
                <button
                  className="jp-judge"
                  aria-expanded={expanded}
                  title="Toggle full judge paradigm"
                  onMouseDown={keepFocus}
                  onClick={toggleExpanded}
                >
                  {judgeLabel}
                </button>

                {loading && <span className="jp-muted">Loading paradigm…</span>}

                {!loading && multi && (
                  <button
                    className="jp-pill warn"
                    onMouseDown={keepFocus}
                    onClick={() => { setSpeechOpen(false); setExpanded(true); }}
                  >
                    Pick judge ({paradigm.candidates.length})
                  </button>
                )}

                {!loading && error && !loaded && !multi && (
                  <button
                    className="jp-err"
                    title={error}
                    onMouseDown={keepFocus}
                    onClick={() => { setSpeechOpen(false); setExpanded(true); }}
                  >
                    No paradigm
                  </button>
                )}

                {!loading && loaded && (
                  <>
                    {loaded.tags.length > 0 && (
                      <span className="jp-pills">
                        {loaded.tags.slice(0, 4).map((t) => (
                          <span key={t.label} className={`jp-pill ${t.tone}`}>{t.label}</span>
                        ))}
                      </span>
                    )}

                    {loaded.emails[0] && (
                      <button
                        className="jp-email"
                        title={`Copy judge email: ${loaded.emails[0]}`}
                        onMouseDown={keepFocus}
                        onClick={() => void copyText(loaded.emails[0], flash)}
                      >
                        <SvgIcon name="copy" />
                        <span>{loaded.emails[0]}</span>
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
          {judgeLabel && (
            <button
              className="jp-ico"
              data-on={expanded || undefined}
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse judge paradigm' : 'Expand judge paradigm'}
              title={expanded ? 'Collapse paradigm' : 'Expand full paradigm'}
              onMouseDown={keepFocus}
              onClick={toggleExpanded}
            >
              <SvgIcon name={expanded ? 'up2' : 'chev'} />
            </button>
          )}

          <button
            className="jp-btn"
            data-on={speechOpen || undefined}
            aria-expanded={speechOpen}
            title="Auto-name or create a speech doc for this round"
            onMouseDown={keepFocus}
            onClick={toggleSpeech}
          >
            <span>Name Speech</span>
            <SvgIcon name="caret" />
          </button>

          <button
            className="jp-btn"
            title={round.opponent ? `Scout ${round.opponent} on openCaselist` : 'Scout opponent on openCaselist'}
            onMouseDown={keepFocus}
            onClick={() => onScoutOpponent(round.opponent || '')}
          >
            <span>Scout</span>
          </button>

          <button
            className="jp-btn"
            title="Disclose this round to openCaselist"
            onMouseDown={keepFocus}
            onClick={() => onOpenDrawer('disclose')}
          >
            <SvgIcon name="upload" />
            <span>Disclose</span>
          </button>

          <button
            className="jp-ico"
            aria-label="Hide judge paradigm strip"
            title="Hide strip (re-open anytime from Tabroom drawer)"
            onMouseDown={keepFocus}
            onClick={onHide}
          >
            <SvgIcon name="x" />
          </button>
        </div>
      </div>

      {expanded && judgeLabel && (
        <div className="jp-pop" role="dialog" aria-label={`Judge paradigm for ${judgeLabel}`}>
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
                title="Refresh paradigm from Tabroom"
                disabled={loading}
                onMouseDown={keepFocus}
                onClick={onRefreshParadigm}
              >
                <span className={loading ? 'db-spin' : undefined}><SvgIcon name="refresh" /></span>
              </button>
              {loaded?.url && (
                <a className="jp-ext" href={loaded.url} target="_blank" rel="noreferrer" title="Open on Tabroom">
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
                  {loaded.emails.map((email) => (
                    <button
                      key={email}
                      className="jp-email"
                      title={`Copy ${email}`}
                      onMouseDown={keepFocus}
                      onClick={() => void copyText(email, flash)}
                    >
                      <SvgIcon name="copy" />
                      <span>{email}</span>
                    </button>
                  ))}
                  {loaded.emails.length > 1 && (
                    <button
                      className="db-btn sm ghost"
                      onMouseDown={keepFocus}
                      onClick={() => void copyText(loaded.emails.join(', '), flash, 'all emails')}
                    >
                      Copy all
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

      {speechOpen && (
        <div className="jp-speech-pop" role="dialog" aria-label="Auto-name speech document">
          <div className="db-sec-head">
            <span className="db-sec-title">Auto-name Speech Doc</span>
            <button
              className="jp-ico"
              aria-label="Close speech picker"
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

          <div className="db-preview">{speechPreview}</div>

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
