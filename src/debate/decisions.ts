import type { RoundDecision, RoundDecisionSource } from './types';

export type DecisionBadgeTone = 'w' | 'l' | 'bye' | 'split' | 'na' | 'checking';

export interface DecisionBadgeView {
  tone: DecisionBadgeTone;
  label: string;
  ariaLabel: string;
  title: string;
}

function sourceCaption(source?: RoundDecisionSource): string {
  if (source === 'tabroom') return 'Detected from Tabroom';
  if (source === 'report') return 'From caselist report';
  if (source === 'manual') return 'Manual entry';
  return '';
}

function outcomeWord(decision: RoundDecision): string {
  switch (decision.outcome) {
    case 'W':
      return 'Win';
    case 'L':
      return 'Loss';
    case 'BYE':
      return 'Bye';
    case 'SPLIT':
      return 'Split decision';
  }
}

function scoreSuffix(decision: RoundDecision): string {
  const { ballotsWon, ballotsLost } = decision;
  if (
    typeof ballotsWon === 'number' &&
    typeof ballotsLost === 'number' &&
    ballotsWon + ballotsLost > 1
  ) {
    return ` (${ballotsWon}-${ballotsLost})`;
  }
  return '';
}

/**
 * Format a round's decision (or missing/loading state) into a clean badge view.
 * Always falls back to an explicit muted `N/A` ("No Decision") badge when unavailable
 * instead of returning blank or guessing.
 */
export function formatDecisionBadge(
  decision: RoundDecision | null | undefined,
  opts?: {
    legacyResult?: 'W' | 'L' | null;
    checking?: boolean;
    authRequired?: boolean;
    unreachable?: boolean;
    isCurrent?: boolean;
  },
): DecisionBadgeView {
  if (decision && decision.outcome) {
    const tone: DecisionBadgeTone =
      decision.outcome === 'W'
        ? 'w'
        : decision.outcome === 'L'
          ? 'l'
          : decision.outcome === 'BYE'
            ? 'bye'
            : 'split';
    const label = decision.label?.trim() || decision.outcome;
    const detail = `${outcomeWord(decision)}${scoreSuffix(decision)}`;
    const src = sourceCaption(decision.source);
    return {
      tone,
      label,
      ariaLabel: detail,
      title: src ? `${detail} · ${src}` : detail,
    };
  }

  if (opts?.legacyResult === 'W' || opts?.legacyResult === 'L') {
    const isWin = opts.legacyResult === 'W';
    const detail = isWin ? 'Win' : 'Loss';
    return {
      tone: isWin ? 'w' : 'l',
      label: opts.legacyResult,
      ariaLabel: detail,
      title: `${detail} · From caselist report`,
    };
  }

  if (opts?.checking) {
    return {
      tone: 'checking',
      label: '…',
      ariaLabel: 'Checking Tabroom for decision',
      title: 'Checking Tabroom for round decision…',
    };
  }

  if (opts?.unreachable) {
    return {
      tone: 'na',
      label: '?',
      ariaLabel: "Tabroom didn't answer",
      title: "Tabroom didn't answer. Reopen the team to try again.",
    };
  }

  const reason = opts?.authRequired
    ? 'No Decision — sign in to Tabroom to detect decisions'
    : opts?.isCurrent
      ? 'No Decision — ballot not released on Tabroom yet'
      : 'No Decision — unavailable on Tabroom';

  return {
    tone: 'na',
    label: 'N/A',
    ariaLabel: 'No Decision',
    title: reason,
  };
}
