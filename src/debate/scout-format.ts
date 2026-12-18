import { normalizeSideCode } from './naming';
import type { CaselistCite } from './types';

export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'link'; label: string; href: string }
  | { type: 'email'; value: string }
  | { type: 'strong'; value: string }
  | { type: 'em'; value: string };

export type CiteBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'rule' }
  | { kind: 'paragraph'; text: string };

const LONG_NOTE_CHARS = 180;
const LONG_NOTE_LINES = 3;

export function isLongTeamNote(notes: string): boolean {
  const trimmed = notes.trim();
  if (!trimmed) return false;
  if (trimmed.length > LONG_NOTE_CHARS) return true;
  return trimmed.split('\n').length > LONG_NOTE_LINES;
}

export function isSafeHttpUrl(href: string): boolean {
  const s = href.trim();
  if (!/^https?:\/\//i.test(s)) return false;
  return !/[\s<>]/.test(s);
}

function countChar(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++;
  return n;
}

export function stripTrailingUrlPunct(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === ')') {
      if (countChar(url, ')') <= countChar(url, '(')) break;
    } else if (last === ']') {
      if (countChar(url, ']') <= countChar(url, '[')) break;
    } else if (!'.,;:!?\'">}'.includes(last)) {
      break;
    }
    trailing = last + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

const PLAIN_INLINE_RE =
  /(https?:\/\/[^\s<>]+)|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

const MARKDOWN_INLINE_RE =
  /(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+(?:\([^\s)]*\)[^\s)]*)*)\))|(https?:\/\/[^\s<>]+)|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})|(\*\*([^*\n]+?)\*\*)|(__([^_\n]+?)__)|(\*([^*\s\n](?:[^*\n]*?[^*\s\n])?)\*)/g;

export function tokenizeInlineText(text: string, opts: { markdown?: boolean } = {}): InlineToken[] {
  if (!text) return [];
  const markdown = opts.markdown === true;
  const re = markdown ? new RegExp(MARKDOWN_INLINE_RE.source, 'g') : new RegExp(PLAIN_INLINE_RE.source, 'g');
  const tokens: InlineToken[] = [];
  const pushText = (value: string) => {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === 'text') prev.value += value;
    else tokens.push({ type: 'text', value });
  };
  let lastIdx = 0;

  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index > lastIdx) {
      pushText(text.slice(lastIdx, m.index));
    }

    if (markdown) {
      const mdLabel = m[2];
      const mdHref = m[3];
      const bareUrl = m[4];
      const email = m[5];
      const boldStar = m[7];
      const boldUnder = m[9];
      const italicStar = m[11];

      if (mdLabel !== undefined && mdHref !== undefined && isSafeHttpUrl(mdHref)) {
        tokens.push({ type: 'link', label: mdLabel, href: mdHref });
      } else if (bareUrl !== undefined) {
        const { url, trailing } = stripTrailingUrlPunct(bareUrl);
        if (isSafeHttpUrl(url)) {
          tokens.push({ type: 'link', label: url, href: url });
        } else {
          pushText(url);
        }
        if (trailing) pushText(trailing);
      } else if (email !== undefined) {
        tokens.push({ type: 'email', value: email });
      } else if (boldStar !== undefined) {
        tokens.push({ type: 'strong', value: boldStar });
      } else if (boldUnder !== undefined) {
        tokens.push({ type: 'strong', value: boldUnder });
      } else if (italicStar !== undefined) {
        tokens.push({ type: 'em', value: italicStar });
      } else {
        pushText(m[0]);
      }
    } else {
      const bareUrl = m[1];
      const email = m[2];
      if (bareUrl !== undefined) {
        const { url, trailing } = stripTrailingUrlPunct(bareUrl);
        if (isSafeHttpUrl(url)) {
          tokens.push({ type: 'link', label: url, href: url });
        } else {
          pushText(url);
        }
        if (trailing) pushText(trailing);
      } else if (email !== undefined) {
        tokens.push({ type: 'email', value: email });
      } else {
        pushText(m[0]);
      }
    }

    lastIdx = m.index + m[0].length;
  }

  if (lastIdx < text.length) {
    pushText(text.slice(lastIdx));
  }
  return tokens;
}

export function cleanCiteMarkdown(raw: string): string {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\[bookmark:[^\]]*\]/gi, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseCiteBlocks(raw: string): CiteBlock[] {
  const cleaned = cleanCiteMarkdown(raw);
  if (!cleaned) return [];

  const blocks: CiteBlock[] = [];
  const paraLines: string[] = [];

  const flushParagraph = () => {
    if (!paraLines.length) return;
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
    paraLines.length = 0;
  };

  for (const rawLine of cleaned.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      continue;
    }

    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      flushParagraph();
      blocks.push({ kind: 'rule' });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      const depth = heading[1].length;
      const level: 1 | 2 | 3 = depth <= 2 ? 1 : depth === 3 ? 2 : 3;
      blocks.push({ kind: 'heading', level, text: heading[2].trim() });
      continue;
    }

    const bullet = /^\s*[-*•]\s+(.+)$/.exec(rawLine);
    if (bullet && !/^\s*\*\*[^*]/.test(rawLine)) {
      flushParagraph();
      blocks.push({ kind: 'bullet', text: bullet[1].trim() });
      continue;
    }

    paraLines.push(trimmed);
  }

  flushParagraph();
  return blocks;
}

export function citePreviewText(raw: string, maxLen = 140): string {
  const cleaned = cleanCiteMarkdown(raw)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/\*([^*\s\n](?:[^*\n]*?[^*\s\n])?)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function groupCitesByRound(cites: CaselistCite[]): Map<string, CaselistCite[]> {
  const map = new Map<string, CaselistCite[]>();
  for (const cite of cites) {
    if (cite.roundId == null) continue;
    const key = String(cite.roundId).trim();
    if (!key) continue;
    const list = map.get(key);
    if (list) list.push(cite);
    else map.set(key, [cite]);
  }
  return map;
}

export function filterCites(
  cites: CaselistCite[],
  opts: { side: 'all' | 'A' | 'N'; query: string },
): CaselistCite[] {
  const tokens = opts.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return cites.filter((c) => {
    if (opts.side !== 'all' && normalizeSideCode(c.side) !== opts.side) {
      return false;
    }
    if (!tokens.length) return true;
    const hay = `${c.title} ${c.cites} ${c.tournament} ${c.round} ${c.opponent ?? ''} ${c.judge ?? ''}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

export function formatCiteRoundMeta(cite: CaselistCite): string {
  const rd = (cite.round || '').trim();
  const rdLabel = rd ? (/^\d+$/.test(rd) ? `Rd ${rd}` : rd) : '';
  return [
    cite.tournament?.trim(),
    rdLabel,
    cite.opponent?.trim() ? `vs ${cite.opponent.trim()}` : '',
    cite.judge?.trim() ? `Judge: ${cite.judge.trim()}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function formatCiteForClipboard(cite: CaselistCite): string {
  const parts: string[] = [];
  if (cite.title?.trim()) parts.push(cite.title.trim());
  const meta = formatCiteRoundMeta(cite);
  if (meta) parts.push(meta);
  const body = cleanCiteMarkdown(cite.cites);
  if (body) parts.push(body);
  return parts.join('\n\n');
}
