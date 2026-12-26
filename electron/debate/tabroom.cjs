// Tabroom authentication, Electron session cookie jar, polite rate-limited fetching, and HTML parsers.
const TABROOM_ORIGIN = 'https://www.tabroom.com';
const CASELIST_LOGIN_URL = 'https://api.opencaselist.com/v1/login';
const CASELIST_STUDENTS_URL = 'https://api.opencaselist.com/v1/tabroom/students';
const TABROOM_LOGIN_URL = `${TABROOM_ORIGIN}/user/login/login.mhtml`;
const TABROOM_LOGIN_SAVE_URL = `${TABROOM_ORIGIN}/user/login/login_save.mhtml`;
const TABROOM_PROFILE_URL = `${TABROOM_ORIGIN}/user/login/profile.mhtml`;
const TABROOM_STUDENT_URL = `${TABROOM_ORIGIN}/user/student/index.mhtml`;
const TABROOM_HISTORY_URL = `${TABROOM_ORIGIN}/user/student/history.mhtml`;
const TABROOM_PARADIGM_URL = `${TABROOM_ORIGIN}/index/paradigm.mhtml`;
const TABROOM_SEARCH_URL = `${TABROOM_ORIGIN}/index/search.mhtml`;
const TABROOM_TOURN_RESULTS_URL = `${TABROOM_ORIGIN}/index/tourn/results/index.mhtml`;
const TABROOM_RANKED_LIST_URL = `${TABROOM_ORIGIN}/index/tourn/results/ranked_list.mhtml`;
const TABROOM_FIELDS_URL = `${TABROOM_ORIGIN}/index/tourn/fields.mhtml`;
const TABROOM_ENTRY_RECORD_URL = `${TABROOM_ORIGIN}/index/tourn/postings/entry_record.mhtml`;
const TABROOM_LIFETIME_RECORD_URL = `${TABROOM_ORIGIN}/index/results/team_lifetime_record.mhtml`;
// Non-persistent (in-memory) partition: auth cookies are persisted exclusively in our encrypted
// debate store (local AES-256-GCM vault on macOS, safeStorage elsewhere) so Chromium's on-disk
// cookie store never prompts macOS Keychain for "<app> Safe Storage".
const TABROOM_PARTITION = 'falcon-tabroom';
const USER_AGENT = 'Falcon/0.1 (Debate Evidence Editor; polite-client)';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  bull: '•',
  middot: '·',
};

const KNOWN_EMAIL_DOMAINS = {
  gmail: 'gmail.com',
  googlemail: 'gmail.com',
  yahoo: 'yahoo.com',
  ymail: 'ymail.com',
  outlook: 'outlook.com',
  hotmail: 'hotmail.com',
  live: 'live.com',
  icloud: 'icloud.com',
  me: 'me.com',
  proton: 'proton.me',
  protonmail: 'protonmail.com',
  aol: 'aol.com',
};

const GENERIC_HEADINGS = new Set([
  'tabroom',
  'tabroom.com',
  'your tabroom.com account',
  'your account',
  'edit your details',
  'profile',
  'my profile',
  'profile information',
  'account',
  'account settings',
  'current entries',
  'current rounds',
  'current results',
  'upcoming tournaments',
  'upcoming rounds',
  'upcoming',
  'future tournaments',
  'past tournaments',
  'past rounds',
  'past results',
  'published results',
  'recent rounds',
  'recent results',
  'rounds w/o results',
  'results',
  'pairings',
  'rounds',
  'entries',
  'student',
  'students',
  'institutions',
  'judging',
  'notifications',
  'nsda',
  'nsda membership',
  'dashboard',
  'home',
  'my account',
  'sign in',
  'sign up',
  'login',
  'login to tabroom',
  'logout',
  'log out',
  'sign out',
]);

// ---- Cookie Helpers & Electron Partition ----

function getTabroomSession(electronSession) {
  if (!electronSession || typeof electronSession.fromPartition !== 'function') return null;
  try {
    return electronSession.fromPartition(TABROOM_PARTITION);
  } catch {
    return null;
  }
}

function parseCookieString(cookieStr) {
  if (!cookieStr || typeof cookieStr !== 'string') return [];
  const pairs = [];
  for (const part of cookieStr.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) pairs.push({ name, value });
  }
  return pairs;
}

function splitRawSetCookieHeader(header) {
  if (!header) return [];
  // Split commas that start a new cookie (not commas inside Expires=Wed, 21 Oct ...)
  return String(header).split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/g);
}

function extractSetCookies(headers) {
  if (!headers) return '';
  let rawList = [];
  if (typeof headers.getSetCookie === 'function') {
    rawList = headers.getSetCookie();
  } else if (typeof headers.get === 'function') {
    const single = headers.get('set-cookie');
    if (single) rawList = splitRawSetCookieHeader(single);
  } else if (Array.isArray(headers['set-cookie'])) {
    rawList = headers['set-cookie'];
  } else if (typeof headers['set-cookie'] === 'string') {
    rawList = splitRawSetCookieHeader(headers['set-cookie']);
  }

  const jar = new Map();
  for (const item of rawList) {
    const firstPart = String(item || '').split(';')[0].trim();
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    if (!name) continue;
    if (value === '' || value.toLowerCase() === 'deleted') jar.delete(name);
    else jar.set(name, value);
  }
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function extractCookieValue(cookieStr, targetName) {
  const lower = String(targetName || '').toLowerCase();
  for (const { name, value } of parseCookieString(cookieStr)) {
    if (name.toLowerCase() === lower) return value;
  }
  return '';
}

async function syncCookiesToPartition(sess, { tabroomCookies, caselistToken } = {}) {
  if (!sess || !sess.cookies || typeof sess.cookies.set !== 'function') return;
  const tabPairs = parseCookieString(tabroomCookies);
  for (const { name, value } of tabPairs) {
    try {
      await sess.cookies.set({
        url: TABROOM_ORIGIN,
        name,
        value,
        domain: '.tabroom.com',
        path: '/',
        secure: true,
        sameSite: 'lax',
      });
    } catch { /* ignore individual cookie errors */ }
  }
  if (caselistToken && typeof caselistToken === 'string') {
    for (const url of ['https://api.opencaselist.com', 'https://opencaselist.com']) {
      try {
        await sess.cookies.set({
          url,
          name: 'caselist_token',
          value: caselistToken,
          domain: '.opencaselist.com',
          path: '/',
          secure: true,
          sameSite: 'lax',
        });
      } catch { /* ignore */ }
    }
  }
}

async function clearPartitionCookies(sess) {
  if (!sess || !sess.cookies) return;
  try {
    if (typeof sess.cookies.get === 'function' && typeof sess.cookies.remove === 'function') {
      for (const domain of ['tabroom.com', 'opencaselist.com']) {
        const list = await sess.cookies.get({ domain });
        for (const c of list) {
          const host = c.domain && c.domain.startsWith('.') ? c.domain.slice(1) : (c.domain || domain);
          const url = `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`;
          await sess.cookies.remove(url, c.name).catch(() => {});
        }
      }
      return;
    }
    if (typeof sess.clearStorageData === 'function') {
      await sess.clearStorageData({ storages: ['cookies'] });
    }
  } catch { /* ignore */ }
}

// ---- HTML Decoding & Pure Parsers ----

function decodeEntities(s) {
  if (s == null) return '';
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    const lower = code.toLowerCase();
    if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
  });
}

function stripHtml(s, { preserveNewlines = false } = {}) {
  if (s == null) return '';
  let out = String(s)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  if (preserveNewlines) {
    out = out
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article|pre)>/gi, '\n')
      .replace(/<(hr)\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    out = decodeEntities(out)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return out;
  }

  out = out
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/td|\/th|\/h[1-6])\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(out).replace(/\s+/g, ' ').trim();
}

function extractDivByClass(html, classToken) {
  const re = new RegExp(`<div\\b[^>]*class=["'][^"']*\\b${classToken}\\b[^"']*["'][^>]*>`, 'i');
  const m = re.exec(html);
  if (!m) return null;
  const startInner = m.index + m[0].length;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = startInner;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].startsWith('</')) depth--;
    else if (!match[0].endsWith('/>')) depth++;
    if (depth === 0) {
      return html.slice(startInner, match.index);
    }
  }
  return html.slice(startInner);
}

function normalizeDisplaySide(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'a' || low === 'aff' || low === 'affirmative' || low === 'pro' || low === 'gov') return 'Aff';
  if (low === 'n' || low === 'neg' || low === 'negative' || low === 'con' || low === 'opp') return 'Neg';
  if (low === 'bye') return 'Bye';
  return s;
}

function parseTagAttributes(tagStr) {
  const attrs = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip opening tag name
  const spaceIdx = tagStr.search(/\s/);
  if (spaceIdx < 0) return attrs;
  const body = tagStr.slice(spaceIdx);
  let m;
  while ((m = attrRe.exec(body)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    if (!(key in attrs)) attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function extractInputValue(html, fieldName, { includeHidden = false } = {}) {
  const target = String(fieldName || '').trim().toLowerCase();
  if (!target || !html) return '';
  const inputRe = /<input\b[^>]*>/gi;
  let m;
  while ((m = inputRe.exec(String(html))) !== null) {
    const attrs = parseTagAttributes(m[0]);
    const type = String(attrs.type || 'text').trim().toLowerCase();
    if (!includeHidden && type === 'hidden') continue;
    const name = String(attrs.name || '').trim().toLowerCase();
    const id = String(attrs.id || '').trim().toLowerCase();
    if (name !== target && id !== target) continue;
    if (typeof attrs.value === 'string') {
      const val = attrs.value.trim();
      if (val) return val;
    }
  }
  return '';
}

function isValidDisplayName(raw) {
  const cleaned = String(raw || '')
    .replace(/^student\s*[:\-–]\s*/i, '')
    .replace(/\s+/g, ' ')
    .replace(/[:\-–]+$/, '')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 80) return '';
  if (cleaned.includes('@') || /^https?:\/\//i.test(cleaned)) return '';
  if (/^\d+$/.test(cleaned)) return '';
  const low = cleaned.toLowerCase();
  if (GENERIC_HEADINGS.has(low)) return '';
  if (/\btabroom\.com\b/.test(low)) return '';
  if (/\b(?:19|20)\d{2}\b/.test(cleaned)) return '';
  if (/\b(?:invitational|tournament|championships?|classic|nationals|prelims|elims|finals)\b/i.test(cleaned)) return '';
  return cleaned;
}

function isLoginRedirectHtml(html) {
  const source = String(html || '');
  if (!source) return false;
  if (/profile_save\.mhtml/i.test(source)) return false;
  const withoutPopup = source.replace(/<div\b[^>]*id=["']login-box["'][^>]*>[\s\S]*?<\/div>/gi, '');
  return (
    /\/user\/login\/login_save\.mhtml/i.test(withoutPopup) ||
    /<form[^>]*action\s*=\s*["'][^"']*login_save/i.test(withoutPopup) ||
    /please\s+log\s*in/i.test(withoutPopup) ||
    /you\s+must\s+(?:now\s+)?log\s*in/i.test(withoutPopup) ||
    /you\s+must\s+be\s+logged\s+in/i.test(withoutPopup) ||
    /account\s+does\s+not\s+appear\s+to\s+exist/i.test(withoutPopup)
  );
}

// ---- Decision Normalization & Parsing ----

function buildRoundDecision({ outcome, ballotsWon, ballotsLost, ballots, detail, source = 'tabroom' } = {}) {
  if (!['W', 'L', 'BYE', 'SPLIT'].includes(outcome)) return null;
  const cleanBallots = Array.isArray(ballots)
    ? ballots.map((b) => String(b).toUpperCase()).filter((b) => b === 'W' || b === 'L')
    : undefined;
  let won = Number.isFinite(Number(ballotsWon)) ? Number(ballotsWon) : undefined;
  let lost = Number.isFinite(Number(ballotsLost)) ? Number(ballotsLost) : undefined;
  if (cleanBallots && cleanBallots.length) {
    if (won === undefined) won = cleanBallots.filter((b) => b === 'W').length;
    if (lost === undefined) lost = cleanBallots.filter((b) => b === 'L').length;
  }

  let label = outcome;
  if (outcome === 'BYE') {
    label = 'BYE';
  } else if (outcome === 'SPLIT') {
    label = won !== undefined && lost !== undefined ? `${won}-${lost}` : 'Split';
  } else if (detail) {
    label = `${outcome} (${detail})`;
  } else if (won !== undefined && lost !== undefined && won + lost > 1) {
    label = `${outcome} ${won}-${lost}`;
  }

  const out = { outcome, label, source };
  if (won !== undefined) out.ballotsWon = won;
  if (lost !== undefined) out.ballotsLost = lost;
  if (cleanBallots && cleanBallots.length) out.ballots = cleanBallots;
  return out;
}

function decisionFromBallotLetters(input, { source = 'tabroom' } = {}) {
  const list = Array.isArray(input)
    ? input.map((b) => String(b || '').toUpperCase()).filter((b) => b === 'W' || b === 'L')
    : String(input || '').toUpperCase().split('').filter((b) => b === 'W' || b === 'L');
  if (!list.length) return null;
  const won = list.filter((b) => b === 'W').length;
  const lost = list.length - won;
  const outcome = won > lost ? 'W' : lost > won ? 'L' : 'SPLIT';
  return buildRoundDecision({ outcome, ballotsWon: won, ballotsLost: lost, ballots: list, source });
}

function decisionFromCounts(won, lost, { outcomeHint, ballots, source = 'tabroom' } = {}) {
  const w = Number(won);
  const l = Number(lost);
  if (!Number.isFinite(w) || !Number.isFinite(l) || w < 0 || l < 0 || w + l < 1 || w + l > 15) return null;
  let finalW = w;
  let finalL = l;
  let outcome;
  if (outcomeHint === 'W') {
    finalW = Math.max(w, l);
    finalL = Math.min(w, l);
    outcome = finalW === finalL ? 'SPLIT' : 'W';
  } else if (outcomeHint === 'L') {
    finalW = Math.min(w, l);
    finalL = Math.max(w, l);
    outcome = finalW === finalL ? 'SPLIT' : 'L';
  } else {
    outcome = finalW > finalL ? 'W' : finalL > finalW ? 'L' : 'SPLIT';
  }
  return buildRoundDecision({ outcome, ballotsWon: finalW, ballotsLost: finalL, ballots, source });
}

const NON_DECISION_RE = /^(?:-|–|—|--|n\/a|na|none|null|pending|tbd|tba|no\s+decision|not\s+released|unreleased|hidden|rfd(?:\s*(?:&|and)\s*comments?)?|comments?)$/i;

function parseDecisionText(raw, { side = '', source = 'tabroom' } = {}) {
  const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!text || NON_DECISION_RE.test(text)) return null;

  // Compact single-line representation for whole-value patterns
  const compact = text.replace(/\s+/g, ' ').trim();

  // Bye patterns
  if (
    /^(?:l|loss)\s*[-–:\s]*\(?\s*bye\s*\)?$/i.test(compact) ||
    /^\(?\s*bye\s*\)?\s*[-–:\s]*\(?\s*(?:l|loss)\s*\)?$/i.test(compact)
  ) {
    return buildRoundDecision({ outcome: 'L', ballotsWon: 0, ballotsLost: 1, detail: 'BYE', source });
  }
  if (/^(?:(?:w|win)\s*[-–:\s]*)?\(?\s*bye\s*\)?(?:\s*[-–:\s]*\(?\s*(?:w|win)\s*\)?)?$/i.test(compact)) {
    return buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source });
  }

  // Forfeit patterns (only valid inside a Decision/Result field, never a Side column)
  if (
    /^(?:w|win)\s*[-–:\s]*\(?\s*(?:fft|forfeit)\s*\)?$/i.test(compact) ||
    /^(?:fft|forfeit)\s*[-–:\s]*\(?\s*(?:w|win)\s*\)?$/i.test(compact)
  ) {
    return buildRoundDecision({ outcome: 'W', ballotsWon: 1, ballotsLost: 0, detail: 'FFT', source });
  }
  if (
    /^(?:l|loss)\s*[-–:\s]*\(?\s*(?:fft|forfeit)\s*\)?$/i.test(compact) ||
    /^(?:fft|forfeit)\s*[-–:\s]*\(?\s*(?:l|loss)\s*\)?$/i.test(compact)
  ) {
    return buildRoundDecision({ outcome: 'L', ballotsWon: 0, ballotsLost: 1, detail: 'FFT', source });
  }

  // Explicit W/L + ballot ratio: "W 2-1", "Win (3-0)", "L 1-2", "Loss 2-1"
  let m = /^(W|L|Win|Loss)\s*(?:[-–:]\s*)?\(?(\d{1,2})\s*[-–]\s*(\d{1,2})\)?(?:\s|$|[.,;])/i.exec(compact);
  if (m) {
    return decisionFromCounts(Number(m[2]), Number(m[3]), {
      outcomeHint: /^w/i.test(m[1]) ? 'W' : 'L',
      source,
    });
  }
  m = /^(\d{1,2})\s*[-–]\s*(\d{1,2})\s*\(?(W|L|Win|Loss)\)?(?:\s|$|[.,;])/i.exec(compact);
  if (m) {
    return decisionFromCounts(Number(m[1]), Number(m[2]), {
      outcomeHint: /^w/i.test(m[3]) ? 'W' : 'L',
      source,
    });
  }

  // Pure ballot ratio: "2-1", "3-0", "1-2", "1-1"
  m = /^(\d{1,2})\s*[-–]\s*(\d{1,2})$/.exec(compact);
  if (m) {
    return decisionFromCounts(Number(m[1]), Number(m[2]), { source });
  }

  // Pure word or ballot letter string: "Win", "Loss", "W", "L", "WWL", "[WLL]"
  if (/^(?:win|won)$/i.test(compact)) {
    return buildRoundDecision({ outcome: 'W', ballotsWon: 1, ballotsLost: 0, ballots: ['W'], source });
  }
  if (/^(?:loss|lost)$/i.test(compact)) {
    return buildRoundDecision({ outcome: 'L', ballotsWon: 0, ballotsLost: 1, ballots: ['L'], source });
  }
  m = /^\[?([WL]{1,9})\]?$/i.exec(compact);
  if (m) {
    return decisionFromBallotLetters(m[1], { source });
  }

  // Space-separated uppercase single ballots: "W W L" or "W L"
  if (/^[WL](?:\s+[WL]){1,8}$/.test(compact)) {
    return decisionFromBallotLetters(compact.replace(/\s+/g, ''), { source });
  }

  // Side-based winning label (e.g. round_results.mhtml "Win" column says "Aff", "Neg 2-1", "Pro")
  const normSide = normalizeDisplaySide(side);
  if (normSide === 'Aff' || normSide === 'Neg') {
    m = /^(aff|affirmative|pro|gov|neg|negative|con|opp)(?:\s+\(?(\d{1,2})\s*[-–]\s*(\d{1,2})\)?)?$/i.exec(compact);
    if (m) {
      const winnerSide = normalizeDisplaySide(m[1]);
      if (winnerSide === 'Aff' || winnerSide === 'Neg') {
        const wonRound = winnerSide === normSide;
        if (m[2] !== undefined && m[3] !== undefined) {
          return decisionFromCounts(Number(m[2]), Number(m[3]), {
            outcomeHint: wonRound ? 'W' : 'L',
            source,
          });
        }
        return buildRoundDecision({
          outcome: wonRound ? 'W' : 'L',
          ballotsWon: wonRound ? 1 : 0,
          ballotsLost: wonRound ? 0 : 1,
          ballots: [wonRound ? 'W' : 'L'],
          source,
        });
      }
    }
  }

  // Multi-line or prefix ballot with speaker points / RFD:
  // e.g. "W 29.5 - Fong\nW 29.0 - Fong\nL 28.5 - Fong" or "W 29.5 - Smith RFD"
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const collected = [];
  for (const line of lines) {
    if (NON_DECISION_RE.test(line)) continue;
    const lm = /^\[?([WL]{1,9})\]?(?:\s+(?:\d|\(|[-–—]|rfd\b)|$)/.exec(line);
    if (lm) {
      for (const ch of lm[1]) collected.push(ch);
      continue;
    }
    const wordM = /^(Win|Loss)\b(?:\s+\d|\s*[-–—:(]|$)/i.exec(line);
    if (wordM) {
      collected.push(/^w/i.test(wordM[1]) ? 'W' : 'L');
    }
  }
  if (collected.length) {
    return decisionFromBallotLetters(collected, { source });
  }

  return null;
}

function parseDecisionCellHtml(cellHtml, { side = '', source = 'tabroom', combinedJudgeCell = false } = {}) {
  const rawHtml = String(cellHtml || '');
  if (!rawHtml.trim()) return null;

  // Strip <a> tags (RFD links, paradigm links, etc.) before scanning for standalone ballot tokens
  // so link text or URLs never masquerade as ballot decisions.
  const withoutLinks = rawHtml.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');

  // 1. Scan leaf <span> / <div> / <b> / <strong> tags whose text is an exact ballot token.
  //    This handles BOTH classic Tabroom (<div class="smallish"><span class="sixth">W</span>...</div>)
  //    AND modern Tabroom's combined judge+ballot flex cells (<div><span>W</span><span>29.5</span></div>).
  const leafRe = /<(span|div|b|strong)\b([^>]*)>([^<>]+)<\/\1>/gi;
  const leafBallots = [];
  let leafBye = false;
  let leafForfeit = null;
  let lm;
  while ((lm = leafRe.exec(withoutLinks)) !== null) {
    const attrs = lm[2] || '';
    if (/\b(?:judge|paradigm|rfd|room|school|opp|opponent)\b/i.test(attrs)) continue;
    const token = decodeEntities(lm[3]).replace(/\s+/g, ' ').trim();
    if (!token) continue;
    if (/^\[?([WL]{1,9})\]?$/.test(token)) {
      const letters = token.replace(/[\[\]]/g, '');
      for (const ch of letters) leafBallots.push(ch);
    } else if (/^(?:win|won)$/i.test(token)) {
      leafBallots.push('W');
    } else if (/^(?:loss|lost)$/i.test(token)) {
      leafBallots.push('L');
    } else if (/^(?:(?:w|win)\s+)?bye$/i.test(token)) {
      leafBye = true;
    } else if (/^(?:w|win)\s*\(?(?:fft|forfeit)\)?$/i.test(token)) {
      leafForfeit = 'W';
    } else if (/^(?:l|loss)\s*\(?(?:fft|forfeit)\)?$/i.test(token)) {
      leafForfeit = 'L';
    }
  }

  if (leafBallots.length) {
    return decisionFromBallotLetters(leafBallots, { source });
  }
  if (leafBye) {
    return buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source });
  }
  if (leafForfeit) {
    return buildRoundDecision({
      outcome: leafForfeit,
      ballotsWon: leafForfeit === 'W' ? 1 : 0,
      ballotsLost: leafForfeit === 'L' ? 1 : 0,
      detail: 'FFT',
      source,
    });
  }

  // In a combined judge+ballot cell (no dedicated Result column), do NOT fall back to loose text
  // parsing so judge names or affiliations can never be misinterpreted.
  if (combinedJudgeCell) return null;

  return parseDecisionText(stripHtml(withoutLinks, { preserveNewlines: true }), { side, source });
}

// ---- Round & Tournament Normalization / Matching ----

function normalizeRoundName(raw) {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  // Check elimination rounds in specificity order so "quarterfinals" doesn't match "finals"
  if (/\b(?:quad(?:ruple)?(?:\s*octa(?:finals?|s|os)?)?|qd|qo|round\s*of\s*128|r128|128)\b/.test(s)) return 'quads';
  if (/\b(?:triple(?:\s*octa(?:finals?|s|os)?)?|triples?|trp|tof|round\s*of\s*64|r64|64)\b/.test(s)) return 'triples';
  if (/\b(?:double(?:\s*octa(?:finals?|s|os)?)?|doubles?|dbl|doub|dof|round\s*of\s*32|r32|32)\b/.test(s)) return 'doubles';
  if (/\b(?:octa(?:finals?|s)?|octo(?:finals?|s)?|oct|of|round\s*of\s*16|r16)\b/.test(s)) return 'octas';
  if (/\b(?:quarter(?:finals?|s)?|qrt|quars?|qf)\b/.test(s)) return 'quarters';
  if (/\b(?:semi(?:finals?|s)?|sf)\b/.test(s)) return 'semis';
  if (/\b(?:finals?|fin|championship|champ)\b/.test(s)) return 'finals';

  // Single-letter elim shorthands
  if (s === 'f') return 'finals';
  if (s === 's') return 'semis';
  if (s === 'q') return 'quarters';
  if (s === 'o') return 'octas';
  if (s === 'd' || s === 'do') return 'doubles';
  if (s === 't' || s === 'to') return 'triples';

  // Numeric prelim rounds: "Round 4", "Rd 4", "R4", "Prelim 4", "4"
  const numMatch = /^(?:(?:round|rd|r|prelim(?:inary)?|flight)\s*)?(\d{1,2})$/.exec(s);
  if (numMatch) return String(Number(numMatch[1]));

  return s.replace(/\s+/g, '');
}

const TOURN_STOP_WORDS = new Set([
  'the', 'of', 'at', 'and', 'for', 'in', 'to', 'a', 'an',
  'tournament', 'invitational', 'classic', 'speech', 'debate', 'forensics', 'forensic',
  'national', 'nationals', 'annual', 'high', 'school', 'hs', 'open', 'championship', 'championships',
  'memorial', 'cup', 'round', 'robin',
]);

const TOURN_ALIASES = [
  ['toc', 'tournament of champions'],
  ['uk', 'university of kentucky'],
  ['ukso', 'uk season opener'],
  ['nsda', 'national speech debate'],
  ['cal', 'berkeley'],
  ['uc berkeley', 'berkeley'],
  ['gds', 'georgetown day'],
  ['mba', 'montgomery bell'],
  ['ndt', 'national debate tournament'],
].map(([shortForm, longForm]) => [new RegExp(`\\b${shortForm.replace(/\s+/g, '\\s+')}\\b`), longForm]);

function extractYearFromText(str) {
  const m = /\b(20\d{2})\b/.exec(String(str || ''));
  return m ? Number(m[1]) : null;
}

function seasonYearFromCaselist(caselist) {
  const m = /(\d{2})$/.exec(String(caselist || '').trim());
  if (!m) return null;
  const yy = Number(m[1]);
  return yy >= 15 && yy <= 50 ? 2000 + yy : null;
}

function expandTournamentText(raw) {
  let s = String(raw || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/\b20\d{2}\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  for (const [re, longForm] of TOURN_ALIASES) {
    if (re.test(s) && !s.includes(longForm)) {
      s = `${s} ${longForm}`;
    }
  }
  return s.replace(/\s+/g, ' ').trim();
}

function tournamentCoreTokens(raw) {
  const expanded = expandTournamentText(raw);
  const toks = expanded.split(/\s+/).filter(Boolean);
  const core = toks.filter((t) => !TOURN_STOP_WORDS.has(t) && t.length >= 2);
  return core.length ? Array.from(new Set(core)) : Array.from(new Set(toks));
}

// Matching an opponent's rounds compares every caselist round with every Tabroom round, so the same few
// tournament names are scored against each other thousands of times. Clean each name up once. The main
// process runs for days, so the cache drops its oldest names past a fixed size.
const TOURN_NAME_CACHE_MAX = 2000;
const tournNameCache = new Map();

function tournamentNameInfo(raw) {
  let info = tournNameCache.get(raw);
  if (info) return info;
  const toks = Object.freeze(tournamentCoreTokens(raw));
  info = Object.freeze({
    year: extractYearFromText(raw),
    clean: raw.toLowerCase().replace(/\b20\d{2}\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim(),
    toks,
    joined: toks.join(' '),
  });
  if (tournNameCache.size >= TOURN_NAME_CACHE_MAX) tournNameCache.delete(tournNameCache.keys().next().value);
  tournNameCache.set(raw, info);
  return info;
}

function scoreTournamentName(query, candidate, { seasonYear = null, candidateDate = '' } = {}) {
  const rawQ = String(query || '').trim();
  const rawC = String(candidate || '').trim();
  if (!rawQ || !rawC) return 0;
  const q = tournamentNameInfo(rawQ);
  const c = tournamentNameInfo(rawC);

  const qYear = q.year;
  const cYear = c.year || extractYearFromText(candidateDate);

  // Explicit conflicting years (e.g. "TOC 2026" vs "TOC 2024")
  if (qYear && cYear && Math.abs(qYear - cYear) > 1) return 0;

  let score = 0;
  if (q.clean && c.clean && q.clean === c.clean) {
    score = 100;
  } else {
    const qToks = q.toks;
    const cToks = c.toks;
    if (!qToks.length || !cToks.length) return 0;

    const qJoined = q.joined;
    const cJoined = c.joined;
    if (qJoined === cJoined) {
      score = 96;
    } else if (qJoined.length >= 4 && cJoined.includes(qJoined)) {
      score = 86;
    } else if (cJoined.length >= 4 && qJoined.includes(cJoined)) {
      score = 84;
    } else {
      let matched = 0;
      for (const qt of qToks) {
        let best = 0;
        for (const ct of cToks) {
          if (qt === ct) { best = 1; break; }
          if (qt.length >= 4 && ct.length >= 4 && (ct.startsWith(qt) || qt.startsWith(ct))) {
            if (0.8 > best) best = 0.8;
          }
        }
        matched += best;
      }
      if (matched === 0) return 0;
      const recall = matched / qToks.length;
      const precision = matched / cToks.length;
      const f1 = (2 * recall * precision) / (recall + precision);
      score = Math.round(Math.max(recall * 78, f1 * 85));
    }
  }

  // Year / season bonus or penalty
  if (qYear && cYear) {
    if (qYear === cYear) score += 15;
    else score -= 30;
  } else if (seasonYear && cYear) {
    // Debate season e.g. hspf26 runs Aug 2025 – Jul 2026
    if (cYear === seasonYear || cYear === seasonYear - 1) score += 10;
    else score -= Math.min(40, Math.abs(cYear - seasonYear) * 15);
  }

  return Math.max(0, score);
}

function tournamentsLikelyMatch(a, b) {
  return scoreTournamentName(a, b) >= 55;
}

function isTabroomLoginWall(html, url = '') {
  const source = String(html || '');
  const u = String(url || '');
  if (/\/user\/login\//i.test(u)) return true;
  if (
    /you\s+must\s+(?:now\s+)?log\s*in\s+to\s+access/i.test(source) ||
    /please\s+log\s*in\s+to\s+view/i.test(source) ||
    /you\s+must\s+be\s+logged\s+in/i.test(source)
  ) {
    return true;
  }
  // Ignore the site-wide top-nav hidden login popup modal when checking for login form redirects.
  const withoutPopup = source.replace(/<div\b[^>]*id=["']login-box["'][^>]*>[\s\S]*?<\/div>/gi, '');
  if (/<form\b[^>]*action=["'][^"']*\/user\/login\/login_save\.mhtml/i.test(withoutPopup)) {
    return true;
  }
  return false;
}

function resolveTabroomUrl(href, basePath = '/') {
  const clean = decodeEntities(String(href || '')).trim();
  if (!clean) return '';
  try {
    return new URL(clean, `${TABROOM_ORIGIN}${basePath}`).toString();
  } catch {
    return '';
  }
}

function extractStudentName(html) {
  const source = String(html || '');
  if (!source || isLoginRedirectHtml(source)) return '';
  const candidates = [];
  const patterns = [
    /<a[^>]*class\s*=\s*["'][^"']*\b(?:username|account-name|user-name)\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i,
    /<span[^>]*class\s*=\s*["'][^"']*\b(?:username|account-name|user-name)\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    /<div[^>]*class\s*=\s*["'][^"']*\bmain\b[^"']*["'][^>]*>[\s\S]{0,400}?<h[123][^>]*>([\s\S]*?)<\/h[123]>/i,
    /<h2[^>]*>([\s\S]*?)<\/h2>/gi,
    /<h3[^>]*>([\s\S]*?)<\/h3>/gi,
  ];
  for (const re of patterns) {
    if (re.global) {
      let m;
      while ((m = re.exec(source)) !== null) candidates.push(stripHtml(m[1]));
    } else {
      const m = re.exec(source);
      if (m) candidates.push(stripHtml(m[1]));
    }
  }
  for (const c of candidates) {
    const valid = isValidDisplayName(c);
    if (valid) return valid;
  }
  return '';
}

function extractHeaderEmail(html) {
  const source = String(html || '');
  if (!source) return '';
  const homeLinkRe = /<a\b[^>]*href\s*=\s*["'][^"']*\/user\/home\.mhtml[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = homeLinkRe.exec(source)) !== null) {
    const txt = stripHtml(m[1]).trim();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(txt)) return txt;
  }
  return '';
}

function parseTabroomProfileHtml(html) {
  const source = String(html || '');
  if (!source || isLoginRedirectHtml(source)) {
    return { name: '', first: '', last: '', email: '' };
  }

  const first = extractInputValue(source, 'first');
  const last = extractInputValue(source, 'last');
  const rawEmail = extractInputValue(source, 'email') || extractHeaderEmail(source);
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';

  const combined = [first, last].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  let name = isValidDisplayName(combined);

  if (!name) {
    // Check explicit profile link label if it holds a real name (not "Profile" or an email)
    const profileLinkRe = /<a\b[^>]*href\s*=\s*["'][^"']*\/user\/login\/profile\.mhtml[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    let pm;
    while ((pm = profileLinkRe.exec(source)) !== null) {
      const valid = isValidDisplayName(stripHtml(pm[1]));
      if (valid) {
        name = valid;
        break;
      }
    }
  }

  if (!name) {
    name = extractStudentName(source);
  }

  return { name, first, last, email };
}

function parseCaselistStudentsName(data) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.students) ? data.students : []);
  if (!list.length) return '';
  const uniqueNames = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const combined = [item.first, item.last].filter((s) => typeof s === 'string' && s.trim()).join(' ');
    const valid = isValidDisplayName(combined) || isValidDisplayName(item.name);
    if (!valid) continue;
    const key = valid.toLowerCase();
    const prev = uniqueNames.get(key);
    const hasMixedCase = valid !== valid.toLowerCase() && valid !== valid.toUpperCase();
    const prevMixedCase = prev ? (prev !== prev.toLowerCase() && prev !== prev.toUpperCase()) : false;
    if (!prev || (hasMixedCase && !prevMixedCase)) {
      uniqueNames.set(key, valid);
    }
  }
  // Only adopt the student name when every linked student record shares one unambiguous name
  // (avoids picking a random student's name for coach accounts linked to multiple students).
  return uniqueNames.size === 1 ? Array.from(uniqueNames.values())[0] : '';
}

function extractLoginBodyName(body) {
  if (!body || typeof body !== 'object') return '';
  const user = body.user && typeof body.user === 'object' ? body.user : null;
  const candidates = [
    body.name,
    body.display_name,
    body.displayName,
    user?.name,
    user?.display_name,
    user?.displayName,
    [body.first ?? body.first_name ?? user?.first, body.last ?? body.last_name ?? user?.last]
      .filter((s) => typeof s === 'string' && s.trim())
      .join(' '),
  ];
  for (const c of candidates) {
    const valid = isValidDisplayName(c);
    if (valid) return valid;
  }
  return '';
}

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const YEAR_HEADING_RE = /^(?:199\d|20\d{2})(?:\s*[-–—/]\s*(?:(?:199\d|20)?\d{2}))?(?:\s+season)?$/i;

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatIsoDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function normalizeRoundDate(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 1990 && raw <= 2100) return null;
    const ms = raw > 1e12 ? raw : (raw >= 946684800 && raw <= 4102444800 ? raw * 1000 : NaN);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : formatIsoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  const s = String(raw).trim();
  if (!s) return null;

  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    const ms = s.length >= 13 ? n : n * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      const y = d.getUTCFullYear();
      if (y >= 1990 && y <= 2100) return formatIsoDate(y, d.getUTCMonth() + 1, d.getUTCDate());
    }
  }

  // YYYY-MM-DD or YYYY/MM/DD (Tabroom SQL datetime & ISO-8601 without timezone shift)
  let m = s.match(/(?:^|[^\d])((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])(?=$|[^\d])/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  // US MM/DD/YYYY or MM/DD/YY
  m = s.match(/(?:^|[^\d])(0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])[-/]((?:19|20)?\d{2})(?=$|[^\d])/);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    let y = Number(m[3]);
    if (m[3].length === 2) y += y <= 50 ? 2000 : 1900;
    if (isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  // Month Day, Year (e.g. "Nov 22, 2025")
  m = s.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?(?:,|\s)+\s*((?:19|20)\d{2})\b/i);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    const y = Number(m[3]);
    if (mo && isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  // Day Month Year (e.g. "22 Nov 2025")
  m = s.match(/\b(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:,|\s)+\s*((?:19|20)\d{2})\b/i);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_MAP[m[2].toLowerCase()];
    const y = Number(m[3]);
    if (mo && isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  return null;
}

function extractRoundYear(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const int = Math.trunc(raw);
    if (int >= 1990 && int <= 2100 && int === raw) return int;
    const normDate = normalizeRoundDate(raw);
    return normDate ? Number(normDate.slice(0, 4)) : null;
  }

  const s = String(raw).trim();
  if (!s) return null;

  const normDate = normalizeRoundDate(s);
  if (normDate) return Number(normDate.slice(0, 4));

  const m = s.match(/(?:^|[^\d])((?:199\d|20\d{2}))(?=$|[^\d])/);
  if (m) {
    const y = Number(m[1]);
    if (y >= 1990 && y <= 2100) return y;
  }
  return null;
}

function extractAttrDateHint(htmlChunk) {
  if (!htmlChunk) return '';
  const m = String(htmlChunk).match(/(?:datetime|data-sort|data-date|data-timestamp)=["']([^"']+)["']/i);
  return m ? decodeEntities(m[1]).trim() : '';
}

function mapRoundColumns(headerCells) {
  const cols = {
    tournament: -1,
    round: -1,
    side: -1,
    opponent: -1,
    judge: -1,
    room: -1,
    startTime: -1,
    date: -1,
    year: -1,
    result: -1,
    division: -1,
    code: -1,
  };
  headerCells.forEach((raw, idx) => {
    const h = raw.toLowerCase();
    if (cols.tournament < 0 && /\b(tourn|tournament)\b/.test(h)) cols.tournament = idx;
    else if (cols.round < 0 && /\b(round|rd|event)\b/.test(h)) cols.round = idx;
    else if (cols.side < 0 && /\b(side|aff|neg|pos|position)\b/.test(h)) cols.side = idx;
    else if (cols.opponent < 0 && /\b(opp|opponent|vs|versus|entries|entry|pairing)\b/.test(h)) cols.opponent = idx;
    else if (cols.judge < 0 && /\b(judge|judges|judging|panel|critic)\b/.test(h)) cols.judge = idx;
    else if (cols.room < 0 && /\b(room|loc|location|flight)\b/.test(h)) cols.room = idx;
    else if (cols.result < 0 && /\b(result|results|decision|decisions|ballot|ballots|win|wins|outcome|w\/l|wl)\b/.test(h)) cols.result = idx;
    else if (cols.year < 0 && /\b(year|season)\b/.test(h)) cols.year = idx;
    else if (cols.date < 0 && /\b(date|dates)\b/.test(h)) cols.date = idx;
    else if (cols.startTime < 0 && /\b(start|time|sched)\b/.test(h)) cols.startTime = idx;
    else if (cols.division < 0 && /\b(division|div)\b/.test(h)) cols.division = idx;
    else if (cols.code < 0 && /\b(code)\b/.test(h)) cols.code = idx;
  });
  // Fallback: if a round table used "Code" for the opponent column (and has a Round column)
  if (cols.opponent < 0 && cols.round >= 0 && cols.code >= 0) {
    cols.opponent = cols.code;
  }
  return cols;
}

function extractHistoryLinksFromTable(rows, headerRowIdx, cols) {
  const links = [];
  for (let i = headerRowIdx + 1; i < rows.length; i++) {
    const rowHtml = rows[i];
    if (/<th\b/i.test(rowHtml) && !/<td\b/i.test(rowHtml)) continue;
    const hrefMatch = rowHtml.match(/href=["']([^"']*(?:history\.mhtml|entry_record\.mhtml)[^"']*)["']/i);
    if (!hrefMatch) continue;
    const url = resolveTabroomUrl(hrefMatch[1], '/user/student/');
    if (!url) continue;

    const cellRaw = [];
    const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let dm;
    while ((dm = tdRe.exec(rowHtml)) !== null) cellRaw.push(dm[1]);
    const cellText = cellRaw.map((c) => stripHtml(c));
    const getText = (idx) => (idx >= 0 && idx < cellText.length ? cellText[idx] : '');

    let tournId = '';
    let studentId = '';
    let entryId = '';
    try {
      const u = new URL(url);
      tournId = u.searchParams.get('tourn_id') || '';
      studentId = u.searchParams.get('student_id') || '';
      entryId = u.searchParams.get('entry_id') || '';
    } catch { /* ignore */ }

    const tournament = getText(cols.tournament) || cellText.find((t) => t && !/^(record|results|view|\d{1,2}\/\d{1,2}\/\d{2,4})$/i.test(t)) || '';
    const date = getText(cols.date) || getText(cols.startTime);
    const code = getText(cols.code);
    const division = getText(cols.division);

    links.push({
      tournament,
      tournId,
      studentId,
      entryId,
      code,
      division,
      date,
      url,
    });
  }
  return links;
}

function extractJudgesFromCell(cellHtml) {
  const raw = String(cellHtml || '');
  const jidMatch = raw.match(/judge_person_id=(\d+)/i);
  const judgeId = jidMatch ? jidMatch[1] : null;

  // If cell contains nested judge+ballot structure, strip pure W/L/point tokens when reading judge text
  const stripped = stripHtml(raw, { preserveNewlines: true });
  const names = [];
  const seen = new Set();
  for (const line of stripped.split('\n')) {
    const clean = line
      .replace(/^\s*(?:W|L|Win|Loss|BYE)\s*$/i, '')
      .replace(/\s*\([^)]*\)\s*$/g, '')
      .replace(/\b\d{2}(?:\.\d+)?\b/g, '')
      .replace(/\b(?:RFD|Comments?)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 2) continue;
    if (/^(?:W|L|BYE|N\/A|-+)$/i.test(clean)) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      names.push(clean);
    }
  }
  return { judge: names.join(', '), judgeId };
}

function parseStudentRoundsHtml(html) {
  const source = String(html || '');
  const name = extractStudentName(source);
  const rounds = [];
  const historyLinks = [];
  const seen = new Set();
  const seenLinks = new Set();

  // Locate current-section spans if present
  const currentChunk = extractDivByClass(source, 'current');
  const currentStart = currentChunk ? source.indexOf(currentChunk) : -1;
  const currentEnd = currentStart >= 0 ? currentStart + currentChunk.length : -1;

  const tableRe = /<table\b([^>]*)>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(source)) !== null) {
    const tableAttrs = tm[1] || '';
    const tableInner = tm[2] || '';
    const tableIndex = tm.index;

    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm;
    while ((rm = trRe.exec(tableInner)) !== null) rows.push(rm[1]);
    if (rows.length < 2) continue;

    // Extract header cells from first row containing <th> (or first row inside <thead>)
    let headerRowIdx = rows.findIndex((r) => /<th\b/i.test(r));
    if (headerRowIdx < 0) headerRowIdx = 0;
    const headerCells = [];
    const hCellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let hm;
    while ((hm = hCellRe.exec(rows[headerRowIdx])) !== null) {
      headerCells.push(stripHtml(hm[1]));
    }
    const cols = mapRoundColumns(headerCells);

    // Detect Past Tournaments / Entry History table (links to history.mhtml or entry_record.mhtml, no Round column)
    const hasHistoryUrls = /(?:history\.mhtml|entry_record\.mhtml)\?/i.test(tableInner);
    if (cols.round < 0 && (hasHistoryUrls || (cols.tournament >= 0 && (cols.division >= 0 || cols.code >= 0)))) {
      for (const link of extractHistoryLinksFromTable(rows, headerRowIdx, cols)) {
        if (!seenLinks.has(link.url)) {
          seenLinks.add(link.url);
          historyLinks.push(link);
        }
      }
      continue;
    }

    const matchedCols = [cols.round, cols.side, cols.opponent, cols.judge, cols.room, cols.result].filter((i) => i >= 0).length;
    if (matchedCols < 2) continue;

    // Inspect preceding HTML for tournament heading, year/date cues, and current/past section cues.
    // Scan backwards so sibling sub-tables (e.g. Upcoming Rounds + Current Results under one tournament
    // heading) still inherit their shared tournament, while stopping before prior tournaments/sections
    // so an earlier tournament's year/date never bleeds into the next one.
    const beforeFull = source.slice(Math.max(0, tableIndex - 1500), tableIndex);
    const lastPrevTableEnd = beforeFull.toLowerCase().lastIndexOf('</table>');
    const before = lastPrevTableEnd >= 0 ? beforeFull.slice(lastPrevTableEnd + '</table>'.length) : beforeFull;

    const extractHeadings = (chunk) => {
      const list = [];
      const hRe = /<h[2-5][^>]*>([\s\S]*?)<\/h[2-5]>/gi;
      let hMatch;
      while ((hMatch = hRe.exec(chunk)) !== null) {
        list.push({ text: stripHtml(hMatch[1]), endIndex: hMatch.index + hMatch[0].length });
      }
      return list;
    };

    const headings = extractHeadings(before);
    const fullHeadings = lastPrevTableEnd >= 0 ? extractHeadings(beforeFull) : headings;
    let fallbackTournament = '';
    let fallbackDate = null;
    let fallbackYear = null;
    let seenYearHeading = false;
    for (let i = fullHeadings.length - 1; i >= 0; i--) {
      const h = fullHeadings[i].text;
      if (!h) continue;
      if (YEAR_HEADING_RE.test(h)) {
        if (fallbackYear == null) fallbackYear = extractRoundYear(h);
        seenYearHeading = true;
        continue;
      }
      if (GENERIC_HEADINGS.has(h.toLowerCase())) {
        // Stop before crossing an explicit section boundary once we have a tournament or year heading
        if (fallbackTournament || seenYearHeading) break;
        continue;
      }
      if (!fallbackTournament && !seenYearHeading) {
        fallbackTournament = h;
        if (!fallbackDate) fallbackDate = normalizeRoundDate(h);
        if (fallbackYear == null) fallbackYear = extractRoundYear(h);
      } else {
        // Another tournament heading earlier in the page — stop so its year/date never leaks
        break;
      }
    }
    if (!fallbackDate && headings.length > 0) {
      const afterLastHeading = before.slice(headings[headings.length - 1].endIndex);
      const attrHint = extractAttrDateHint(afterLastHeading);
      fallbackDate = normalizeRoundDate(attrHint) || normalizeRoundDate(stripHtml(afterLastHeading));
      if (fallbackYear == null && fallbackDate) fallbackYear = extractRoundYear(fallbackDate);
    }

    const insideCurrentDiv = currentStart >= 0 && tableIndex >= currentStart && tableIndex <= currentEnd;
    const attrCurrent = /\bcurrent\b/i.test(tableAttrs);
    const headingCurrent = headings.some((h) => /\bcurrent\b/i.test(h.text)) && !headings.some((h) => /\bpast\b/i.test(h.text));
    const headingPast = headings.some((h) => /\bpast\b/i.test(h.text));
    const isCurrent = Boolean(insideCurrentDiv || attrCurrent || (headingCurrent && !headingPast));

    for (let i = headerRowIdx + 1; i < rows.length; i++) {
      const rowHtml = rows[i];
      if (/<th\b/i.test(rowHtml) && !/<td\b/i.test(rowHtml)) continue;
      if (/\bfeedback\b/i.test(rowHtml)) continue;
      const cellRaw = [];
      const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
      let dm;
      while ((dm = tdRe.exec(rowHtml)) !== null) cellRaw.push(dm[1]);
      if (cellRaw.length < 2) continue;

      const cellText = cellRaw.map((c) => stripHtml(c));
      const getText = (idx) => (idx >= 0 && idx < cellText.length ? cellText[idx] : '');
      const getRaw = (idx) => (idx >= 0 && idx < cellRaw.length ? cellRaw[idx] : '');

      const tournament = getText(cols.tournament) || fallbackTournament;
      const round = getText(cols.round);
      const rawSide = getText(cols.side);
      const side = normalizeDisplaySide(rawSide);
      const opponent = getText(cols.opponent).replace(/^vs\.?\s+/i, '').trim();
      const rawJudgeCell = getRaw(cols.judge);
      const judgeText = getText(cols.judge);
      const room = getText(cols.room);
      const rawDateText = getText(cols.date);
      const rawDateAttr = extractAttrDateHint(getRaw(cols.date));
      const rawStartText = getText(cols.startTime);
      const rawStartAttr = extractAttrDateHint(getRaw(cols.startTime));
      const rawYearText = getText(cols.year);

      const startTime = rawStartText || rawDateText;
      const date = normalizeRoundDate(rawDateAttr)
        || normalizeRoundDate(rawDateText)
        || normalizeRoundDate(rawStartAttr)
        || normalizeRoundDate(rawStartText)
        || fallbackDate
        || null;
      const year = extractRoundYear(rawYearText)
        ?? extractRoundYear(date)
        ?? extractRoundYear(rawStartAttr)
        ?? extractRoundYear(rawStartText)
        ?? extractRoundYear(tournament)
        ?? fallbackYear
        ?? null;

      if (!round && !opponent && !judgeText && !room) continue;

      const judgeSource = rawJudgeCell || rowHtml;
      const jidMatch = judgeSource.match(/judge_person_id=(\d+)/i);
      const judgeId = jidMatch ? jidMatch[1] : null;
      const judge = rawJudgeCell && /<(?:div|span)\b/i.test(rawJudgeCell)
        ? (extractJudgesFromCell(rawJudgeCell).judge || judgeText)
        : judgeText;

      let decision = null;
      if (cols.result >= 0) {
        decision = parseDecisionCellHtml(getRaw(cols.result), { side, source: 'tabroom' });
      }
      if (!decision && cols.judge >= 0 && /<(?:div|span)\b/i.test(rawJudgeCell)) {
        decision = parseDecisionCellHtml(rawJudgeCell, { side, source: 'tabroom', combinedJudgeCell: true });
      }
      if (!decision && (side === 'Bye' || /^bye$/i.test(opponent))) {
        decision = buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
      }

      const dateKey = date || (year != null ? String(year) : '');
      const key = `${tournament}|${round}|${side}|${opponent}|${judge}|${room}${dateKey ? `|${dateKey}` : ''}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const id = `tr:${Buffer.from(key).toString('base64url').slice(0, 24)}`;
      rounds.push({
        id,
        tournament,
        round,
        side,
        opponent,
        judge,
        judgeId,
        room,
        startTime,
        date,
        year,
        current: isCurrent,
        decision,
      });
    }
  }

  return { name, rounds, historyLinks };
}

function cleanHistoryHeadingTournament(raw) {
  const cleaned = String(raw || '')
    .replace(/^your\s+/i, '')
    .replace(/\s+(?:published\s+results|rounds\s+w\/o\s+results|results|record)\s*$/i, '')
    .trim();
  if (!cleaned || GENERIC_HEADINGS.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

function parseStudentHistoryHtml(html, { tournament: fallbackTourn = '' } = {}) {
  const source = String(html || '');
  if (isTabroomLoginWall(source)) {
    throw new Error('login_expired');
  }

  let tournament = String(fallbackTourn || '').trim();
  if (!tournament) {
    const hRe = /<h[2-4][^>]*>([\s\S]*?)<\/h[2-4]>/gi;
    let hm;
    while ((hm = hRe.exec(source)) !== null) {
      const candidate = cleanHistoryHeadingTournament(stripHtml(hm[1]));
      if (candidate) {
        tournament = candidate;
        break;
      }
    }
  }

  const rounds = [];
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(source)) !== null) {
    const tableInner = tm[1] || '';
    const trMatches = [];
    const trRe = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
    let rm;
    while ((rm = trRe.exec(tableInner)) !== null) {
      trMatches.push({ attrs: rm[1] || '', inner: rm[2] || '' });
    }
    if (!trMatches.length) continue;

    let headerRowIdx = trMatches.findIndex((r) => /<th\b/i.test(r.inner));
    const headerCells = [];
    if (headerRowIdx >= 0) {
      const hCellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let hm;
      while ((hm = hCellRe.exec(trMatches[headerRowIdx].inner)) !== null) {
        headerCells.push(stripHtml(hm[1]));
      }
    }
    const cols = mapRoundColumns(headerCells);
    const hasHeader = headerRowIdx >= 0 && [cols.round, cols.side, cols.opponent, cols.judge, cols.result].filter((i) => i >= 0).length >= 2;

    const startIdx = hasHeader ? headerRowIdx + 1 : 0;
    for (let i = startIdx; i < trMatches.length; i++) {
      const row = trMatches[i];
      if (/\bfeedback\b/i.test(row.attrs)) continue;
      if (/<th\b/i.test(row.inner) && !/<td\b/i.test(row.inner)) continue;

      const cellRaw = [];
      const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
      let dm;
      while ((dm = tdRe.exec(row.inner)) !== null) cellRaw.push(dm[1]);
      if (cellRaw.length < 2) continue;

      const cellText = cellRaw.map((c) => stripHtml(c));
      const getText = (idx) => (idx >= 0 && idx < cellText.length ? cellText[idx] : '');
      const getRaw = (idx) => (idx >= 0 && idx < cellRaw.length ? cellRaw[idx] : '');

      let round = '';
      let startTime = '';
      let room = '';
      let side = '';
      let opponent = '';
      let judge = '';
      let judgeId = null;
      let decision = null;

      if (hasHeader) {
        round = getText(cols.round);
        startTime = getText(cols.startTime);
        room = getText(cols.room);
        side = normalizeDisplaySide(getText(cols.side));
        opponent = getText(cols.opponent).replace(/^vs\.?\s+/i, '').trim();
        const rawJudgeCell = getRaw(cols.judge);
        const judgeInfo = extractJudgesFromCell(rawJudgeCell || row.inner);
        judge = cols.judge >= 0 ? (judgeInfo.judge || getText(cols.judge)) : '';
        judgeId = judgeInfo.judgeId;

        if (cols.result >= 0) {
          decision = parseDecisionCellHtml(getRaw(cols.result), { side, source: 'tabroom' });
        }
        if (!decision && cols.judge >= 0 && /<(?:div|span)\b/i.test(rawJudgeCell)) {
          decision = parseDecisionCellHtml(rawJudgeCell, { side, source: 'tabroom', combinedJudgeCell: true });
        }
      } else if (/\brow\b/i.test(row.attrs) && cellRaw.length >= 6) {
        // Modern Tabroom history.mhtml tr.row layout:
        // [0] Round | [1] Start | [2] Room | [3] Side | [4] Opponent | [5] Share | [6] Judge+Ballot
        round = cellText[0] || '';
        startTime = cellText[1] || '';
        room = cellText[2] || '';
        side = normalizeDisplaySide(cellText[3] || '');
        opponent = (cellText[4] || '').replace(/^vs\.?\s+/i, '').trim();
        const ballotCell = cellRaw[6] || cellRaw[cellRaw.length - 1] || '';
        const judgeInfo = extractJudgesFromCell(ballotCell);
        judge = judgeInfo.judge;
        judgeId = judgeInfo.judgeId;
        decision = parseDecisionCellHtml(ballotCell, { side, source: 'tabroom', combinedJudgeCell: true });
      } else {
        continue;
      }

      if (!decision && (side === 'Bye' || /^bye$/i.test(opponent))) {
        decision = buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
      }

      if (!round && !opponent && !judge) continue;
      rounds.push({
        tournament,
        round,
        side,
        opponent,
        judge,
        judgeId,
        room,
        startTime,
        decision,
      });
    }
  }

  return { tournament, rounds };
}

function parseEntryRecordHtml(html, { tournament: fallbackTourn = '' } = {}) {
  const source = String(html || '');
  if (isTabroomLoginWall(source)) {
    throw new Error('login_expired');
  }

  let tournament = String(fallbackTourn || '').trim();
  let entryName = '';
  let entryCode = '';

  const h2 = source.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
  if (h2) {
    const t = stripHtml(h2[1]).replace(/\s+record\s*$/i, '').trim();
    if (t && !GENERIC_HEADINGS.has(t.toLowerCase())) entryName = t;
  }
  const h4 = source.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i);
  if (h4 && !entryName) entryName = stripHtml(h4[1]);

  const lifetimeMatch = source.match(/href=["']([^"']*team_lifetime_record\.mhtml[^"']*)["']/i);
  const lifetimeRecordUrl = lifetimeMatch ? resolveTabroomUrl(lifetimeMatch[1], '/index/results/') : '';

  const pairingRounds = [];
  const resultRounds = [];

  const tableRe = /<table\b([^>]*)>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(source)) !== null) {
    const tableInner = tm[2] || '';
    const tableIndex = tm.index;
    const before = source.slice(Math.max(0, tableIndex - 600), tableIndex);
    const sectionHeads = [];
    const hRe = /<h[2-5][^>]*>([\s\S]*?)<\/h[2-5]>/gi;
    let hm;
    while ((hm = hRe.exec(before)) !== null) sectionHeads.push(stripHtml(hm[1]).toLowerCase());
    const lastHead = sectionHeads[sectionHeads.length - 1] || '';

    const trMatches = [];
    const trRe = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi;
    let rm;
    while ((rm = trRe.exec(tableInner)) !== null) {
      trMatches.push({ attrs: rm[1] || '', inner: rm[2] || '' });
    }
    if (!trMatches.length) continue;

    // Check if table has explicit <th> headers
    const headerRowIdx = trMatches.findIndex((r) => /<th\b/i.test(r.inner));
    if (headerRowIdx >= 0) {
      const headerCells = [];
      const hCellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let hcm;
      while ((hcm = hCellRe.exec(trMatches[headerRowIdx].inner)) !== null) {
        headerCells.push(stripHtml(hcm[1]));
      }
      const cols = mapRoundColumns(headerCells);
      if (cols.round >= 0) {
        for (let i = headerRowIdx + 1; i < trMatches.length; i++) {
          const row = trMatches[i];
          if (/<th\b/i.test(row.inner) && !/<td\b/i.test(row.inner)) continue;
          const cellRaw = [];
          const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
          let dm;
          while ((dm = tdRe.exec(row.inner)) !== null) cellRaw.push(dm[1]);
          if (cellRaw.length < 2) continue;
          const cellText = cellRaw.map((c) => stripHtml(c));
          const getText = (idx) => (idx >= 0 && idx < cellText.length ? cellText[idx] : '');
          const getRaw = (idx) => (idx >= 0 && idx < cellRaw.length ? cellRaw[idx] : '');
          const round = getText(cols.round);
          const side = normalizeDisplaySide(getText(cols.side));
          const opponent = getText(cols.opponent).replace(/^vs\.?\s+/i, '').trim();
          const judge = getText(cols.judge);
          let decision = cols.result >= 0 ? parseDecisionCellHtml(getRaw(cols.result), { side, source: 'tabroom' }) : null;
          if (!decision && (side === 'Bye' || /^bye$/i.test(opponent))) {
            decision = buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
          }
          if (round) {
            const targetList = lastHead.includes('pairing') && !decision ? pairingRounds : resultRounds;
            targetList.push({ tournament, round, side, opponent, judge, decision });
          }
        }
        continue;
      }
    }

    // Headerless Tabroom entry_record.mhtml Results table (supports multi-judge rowspan!)
    const isResultsSection = lastHead.includes('result') || trMatches.some((r) => /rowspan=/i.test(r.inner));
    const isPairingsSection = lastHead.includes('pairing') && !isResultsSection;

    if (isPairingsSection) {
      for (const row of trMatches) {
        if (/\byellowrow\b/i.test(row.attrs)) continue;
        const cells = [];
        const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
        let dm;
        while ((dm = tdRe.exec(row.inner)) !== null) cells.push(stripHtml(dm[1]));
        if (cells.length < 4) continue;
        const round = cells[0] || '';
        const hasFlight = /^flight\s+\d+/i.test(cells[1] || '');
        const offset = hasFlight ? 1 : 0;
        const room = cells[1 + offset] || '';
        const side = normalizeDisplaySide(cells[2 + offset] || '');
        const opponent = (cells[3 + offset] || '').replace(/^vs\.?\s+/i, '').trim();
        const judge = cells[4 + offset] || '';
        const decision = (side === 'Bye' || /^bye$/i.test(opponent))
          ? buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' })
          : null;
        if (round) pairingRounds.push({ tournament, round, side, opponent, judge, room, decision });
      }
      continue;
    }

    if (isResultsSection) {
      let active = null;
      const flushActive = () => {
        if (!active) return;
        let decision = active.ballots.length
          ? decisionFromBallotLetters(active.ballots, { source: 'tabroom' })
          : active.fallbackDecision;
        if (!decision && (active.side === 'Bye' || /^bye$/i.test(active.opponent))) {
          decision = buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
        }
        resultRounds.push({
          tournament,
          round: active.round,
          side: active.side,
          opponent: active.opponent,
          judge: active.judges.filter(Boolean).join(', '),
          decision,
        });
        active = null;
      };

      for (const row of trMatches) {
        if (/\byellowrow\b/i.test(row.attrs)) {
          flushActive();
          continue;
        }
        const cells = [];
        const tdRe = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
        let dm;
        while ((dm = tdRe.exec(row.inner)) !== null) {
          const rsMatch = (dm[1] || '').match(/rowspan=["']?(\d+)["']?/i);
          cells.push({
            rowspan: rsMatch ? Math.max(1, Number(rsMatch[1])) : 1,
            raw: dm[2] || '',
            text: stripHtml(dm[2] || ''),
          });
        }
        if (cells.length < 2) continue;

        if (active && active.remainingRows > 0) {
          // Continuation row of a multi-judge panel: [0] Judge | [1] W/L | ...points
          const judge = cells[0].text;
          const dec = parseDecisionCellHtml(cells[1].raw, { side: active.side, source: 'tabroom' });
          if (judge) active.judges.push(judge);
          if (dec && dec.ballots) active.ballots.push(...dec.ballots);
          else if (dec && (dec.outcome === 'W' || dec.outcome === 'L')) active.ballots.push(dec.outcome);
          else if (dec && !active.fallbackDecision) active.fallbackDecision = dec;
          active.remainingRows--;
          if (active.remainingRows <= 0) flushActive();
          continue;
        }

        flushActive();
        if (cells.length < 4) continue;
        // Main result row: [0] Round | [1] Side | [2] vs Opponent | [3] Judge | [4] W/L | ...
        const span = Math.max(cells[0].rowspan, cells[1].rowspan, cells[2].rowspan);
        const round = cells[0].text;
        const side = normalizeDisplaySide(cells[1].text);
        const opponent = cells[2].text.replace(/^vs\.?\s+/i, '').trim();
        const judge = cells[3]?.text || '';
        const ballotCell = cells[4]?.raw || '';
        const dec = parseDecisionCellHtml(ballotCell, { side, source: 'tabroom' });

        active = {
          round,
          side,
          opponent,
          judges: judge ? [judge] : [],
          ballots: dec && dec.ballots ? [...dec.ballots] : (dec && (dec.outcome === 'W' || dec.outcome === 'L') ? [dec.outcome] : []),
          fallbackDecision: dec && !dec.ballots ? dec : null,
          remainingRows: span - 1,
        };
        if (active.remainingRows <= 0) flushActive();
      }
      flushActive();
    }
  }

  // Merge: Results override Pairings for the same normalized round
  const byRound = new Map();
  for (const r of pairingRounds) {
    const key = normalizeRoundName(r.round) || r.round.toLowerCase();
    byRound.set(key, r);
  }
  for (const r of resultRounds) {
    const key = normalizeRoundName(r.round) || r.round.toLowerCase();
    const prev = byRound.get(key);
    byRound.set(key, prev ? { ...prev, ...r, decision: r.decision ?? prev.decision } : r);
  }

  return {
    tournament,
    entryName,
    entryCode,
    lifetimeRecordUrl,
    rounds: Array.from(byRound.values()),
  };
}

function extractVarPanelsJson(html) {
  const source = String(html || '');
  const match = /\bvar\s+panels\s*=\s*\{/.exec(source);
  if (!match) return null;
  const start = match.index + match[0].length - 1;
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;

  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const jsonStr = source.slice(start, i + 1);
        try {
          return JSON.parse(jsonStr);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseLifetimeRecordHtml(html) {
  const source = String(html || '');
  if (isTabroomLoginWall(source)) {
    throw new Error('login_expired');
  }

  const nameMatch = source.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
  const name = nameMatch ? stripHtml(nameMatch[1]) : '';
  const rounds = [];

  // 1. Modern Tabroom embedded `var panels = {...}` JSON
  const panels = extractVarPanelsJson(source);
  if (panels && typeof panels === 'object') {
    for (const panel of Object.values(panels)) {
      if (!panel || typeof panel !== 'object') continue;
      const tournament = stripHtml(panel.tourn || panel.tournament || '');
      const round = String(panel.round_label || panel.round_name || panel.round || '').trim();
      const rawSide = String(panel.side || '').trim();
      const side = normalizeDisplaySide(rawSide);
      const opponent = stripHtml(panel.opponent || '').replace(/^vs\.?\s+/i, '').trim();
      const judge = stripHtml(panel.judge_raw || panel.judge || '').trim();

      let decision = null;
      if (side === 'Bye' || /^bye$/i.test(rawSide)) {
        decision = buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
      } else if (panel.decision_str != null && String(panel.decision_str).trim()) {
        decision = parseDecisionText(String(panel.decision_str), { side, source: 'tabroom' });
      }
      if (!decision) {
        const won = Number(panel.ballots_won);
        const lost = Number(panel.ballots_lost);
        const total = Number(panel.total_ballots);
        if (Number.isFinite(total) && total > 0 && Number.isFinite(won)) {
          const effLost = Number.isFinite(lost) ? lost : Math.max(0, total - won);
          decision = decisionFromCounts(won, effLost, { source: 'tabroom' });
        } else if (Number.isFinite(won) && Number.isFinite(lost) && won + lost > 0) {
          decision = decisionFromCounts(won, lost, { source: 'tabroom' });
        }
      }

      if (tournament || round) {
        rounds.push({ tournament, round, side, opponent, judge, decision });
      }
    }
    if (rounds.length) return { name, rounds };
  }

  // 2. Classic HTML tables per tournament: <h5>Tournament -- Event Date</h5> followed by <table>
  const tableRe = /<table\b([^>]*)>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(source)) !== null) {
    const tableInner = tm[2] || '';
    const tableIndex = tm.index;
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm;
    while ((rm = trRe.exec(tableInner)) !== null) rows.push(rm[1]);
    if (rows.length < 2) continue;

    let headerRowIdx = rows.findIndex((r) => /<th\b/i.test(r));
    if (headerRowIdx < 0) headerRowIdx = 0;
    const headerCells = [];
    const hCellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let hm;
    while ((hm = hCellRe.exec(rows[headerRowIdx])) !== null) headerCells.push(stripHtml(hm[1]));
    const cols = mapRoundColumns(headerCells);
    if (cols.round < 0 || cols.result < 0) continue;

    const before = source.slice(Math.max(0, tableIndex - 800), tableIndex);
    const h5s = [];
    const h5Re = /<h[45][^>]*>([\s\S]*?)<\/h[45]>/gi;
    let h5m;
    while ((h5m = h5Re.exec(before)) !== null) h5s.push(stripHtml(h5m[1]));
    const rawHeading = h5s[h5s.length - 1] || '';
    const tournament = rawHeading.split(/\s*--\s*/)[0].trim();

    for (let i = headerRowIdx + 1; i < rows.length; i++) {
      const rowHtml = rows[i];
      if (/<th\b/i.test(rowHtml) && !/<td\b/i.test(rowHtml)) continue;
      const cellRaw = [];
      const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
      let dm;
      while ((dm = tdRe.exec(rowHtml)) !== null) cellRaw.push(dm[1]);
      if (cellRaw.length < 2) continue;
      const cellText = cellRaw.map((c) => stripHtml(c));
      const getText = (idx) => (idx >= 0 && idx < cellText.length ? cellText[idx] : '');
      const getRaw = (idx) => (idx >= 0 && idx < cellRaw.length ? cellRaw[idx] : '');

      const round = getText(cols.round);
      const side = normalizeDisplaySide(getText(cols.side));
      const opponent = getText(cols.opponent).replace(/^vs\.?\s+/i, '').trim();
      const judge = getText(cols.judge);
      let decision = parseDecisionCellHtml(getRaw(cols.result), { side, source: 'tabroom' });
      if (!decision && (side === 'Bye' || /^bye$/i.test(opponent))) {
        decision = buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
      }
      if (round) rounds.push({ tournament, round, side, opponent, judge, decision });
    }
  }

  return { name, rounds };
}

function parseTournamentSearchHtml(html, finalUrl = '') {
  const source = String(html || '');
  const results = [];
  const seen = new Set();

  // Single-result redirect straight to /index/tourn/(index|main).mhtml?tourn_id=12345
  const urlMatch = String(finalUrl || '').match(/\/index\/tourn\/[^?]*\?[^#]*\btourn_id=(\d+)/i);
  if (urlMatch) {
    const tournId = urlMatch[1];
    const h2 = source.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const name = h2 ? stripHtml(h2[1]) : '';
    const dateMatch = source.match(/\b(20\d{2})\b/);
    results.push({
      tournId,
      name,
      date: dateMatch ? dateMatch[1] : '',
      circuit: '',
      url: `${TABROOM_ORIGIN}/index/tourn/index.mhtml?tourn_id=${tournId}`,
    });
    return results;
  }

  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm;
  while ((rm = trRe.exec(source)) !== null) {
    const rowHtml = rm[1];
    const linkMatch = rowHtml.match(/<a\b[^>]*href=["']([^"']*\/index\/tourn\/[^"']*tourn_id=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const tournId = linkMatch[2];
    if (seen.has(tournId)) continue;
    seen.add(tournId);

    const name = stripHtml(linkMatch[3]);
    if (!name || /^go$/i.test(name)) continue;

    const cells = [];
    const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let dm;
    while ((dm = tdRe.exec(rowHtml)) !== null) cells.push(stripHtml(dm[1]));

    const date = cells.find((c) => /\b20\d{2}\b/.test(c)) || '';
    const circuit = cells.find((c) => c && c !== name && c !== date && !/^(tournament|go)$/i.test(c)) || '';

    results.push({
      tournId,
      name,
      date,
      circuit,
      url: resolveTabroomUrl(linkMatch[1], '/index/tourn/'),
    });
  }

  return results;
}

function parseTournamentEventsHtml(html, tournId = '') {
  const source = String(html || '');
  if (isTabroomLoginWall(source)) {
    throw new Error('login_expired');
  }

  const events = [];
  const seen = new Set();
  const add = (eventId, name) => {
    const id = String(eventId || '').trim();
    const label = stripHtml(name || '').trim();
    if (!id || !/^\d+$/.test(id) || !label || seen.has(id)) return;
    seen.add(id);
    events.push({ eventId: id, name: label, tournId: String(tournId || '') });
  };

  // 1. <select name="event_id"><option value="123">Varsity PF</option></select>
  const selectMatch = source.match(/<select\b[^>]*name=["']event_id["'][^>]*>([\s\S]*?)<\/select>/i);
  if (selectMatch) {
    const optRe = /<option\b[^>]*value=["']?(\d+)["']?[^>]*>([\s\S]*?)<\/option>/gi;
    let om;
    while ((om = optRe.exec(selectMatch[1])) !== null) add(om[1], om[2]);
  }

  // 2. Links with event_id=... in sidenote / menu
  const linkRe = /<a\b[^>]*href=["'][^"']*event_id=(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(source)) !== null) {
    const label = stripHtml(lm[2]);
    if (!/^(?:prelim\s+records|cume\s+sheet|round\s+results|entries|paradigms|judges)$/i.test(label)) {
      add(lm[1], label);
    }
  }

  return events;
}

function parseEventEntriesHtml(html, tournId = '') {
  const source = String(html || '');
  if (isTabroomLoginWall(source)) {
    throw new Error('login_expired');
  }
  if (/please\s+do\s+not\s+try\s+to\s+access\s+information\s+tournaments\s+don'?t\s+want\s+published/i.test(source)) {
    return [];
  }

  const entries = [];
  const seen = new Set();
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let tm;
  while ((tm = tableRe.exec(source)) !== null) {
    const tableInner = tm[1] || '';
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm;
    while ((rm = trRe.exec(tableInner)) !== null) rows.push(rm[1]);
    if (rows.length < 2) continue;

    let headerRowIdx = rows.findIndex((r) => /<th\b/i.test(r));
    if (headerRowIdx < 0) headerRowIdx = 0;
    const headers = [];
    const hRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let hm;
    while ((hm = hRe.exec(rows[headerRowIdx])) !== null) headers.push(stripHtml(hm[1]).toLowerCase());

    const schoolCol = headers.findIndex((h) => /\bschool\b/.test(h));
    const codeCol = headers.findIndex((h) => /\bcode\b/.test(h));
    const nameCol = headers.findIndex((h) => /\b(name|entry)\b/.test(h));
    if (schoolCol < 0 && codeCol < 0 && nameCol < 0) continue;

    for (let i = headerRowIdx + 1; i < rows.length; i++) {
      const rowHtml = rows[i];
      if (/<th\b/i.test(rowHtml) && !/<td\b/i.test(rowHtml)) continue;
      const cellRaw = [];
      const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
      let dm;
      while ((dm = tdRe.exec(rowHtml)) !== null) cellRaw.push(dm[1]);
      if (!cellRaw.length) continue;

      const cellText = cellRaw.map((c) => stripHtml(c));
      const school = schoolCol >= 0 ? (cellText[schoolCol] || '') : '';
      const code = codeCol >= 0 ? (cellText[codeCol] || '') : '';
      const name = nameCol >= 0 ? (cellText[nameCol] || '') : '';

      const entryHref = rowHtml.match(/href=["']([^"']*entry_record\.mhtml[^"']*)["']/i);
      const lifetimeHref = rowHtml.match(/href=["']([^"']*team_lifetime_record\.mhtml[^"']*)["']/i);
      if (!entryHref && !lifetimeHref) continue;

      const entryRecordUrl = entryHref ? resolveTabroomUrl(entryHref[1], '/index/tourn/postings/') : '';
      const lifetimeRecordUrl = lifetimeHref ? resolveTabroomUrl(lifetimeHref[1], '/index/results/') : '';
      const eidMatch = entryRecordUrl.match(/entry_id=(\d+)/i);
      const entryId = eidMatch ? eidMatch[1] : '';

      const dedupKey = entryRecordUrl || lifetimeRecordUrl || `${school}|${code}|${name}`.toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      entries.push({
        tournId: String(tournId || ''),
        entryId,
        school,
        code,
        name,
        entryRecordUrl,
        lifetimeRecordUrl,
      });
    }
  }

  return entries;
}

function scoreEventMatch(caselist, eventName) {
  const ev = String(eventName || '').toLowerCase();
  if (!ev) return 0;
  const cl = String(caselist || '').toLowerCase();

  let score = 0;
  if (cl.includes('pf')) {
    if (/\b(?:public\s*forum|pf|puf)\b/.test(ev)) score = 100;
    else return 0;
  } else if (cl.includes('nfald')) {
    if (/\bnfa\b/.test(ev) || /\b(?:lincoln[\s-]*douglas|ld)\b/.test(ev)) score = 100;
    else return 0;
  } else if (cl.includes('ld')) {
    if (/\b(?:lincoln[\s-]*douglas|ld)\b/.test(ev) && !/\bnfa\b/.test(ev)) score = 100;
    else return 0;
  } else if (cl.includes('policy')) {
    if (/\b(?:policy|cx|cross[\s-]*ex(?:amination)?)\b/.test(ev)) score = 100;
    else return 0;
  } else if (cl.includes('ndt') || cl.includes('ceda')) {
    if (/\b(?:open|varsity|policy|cx|ndt|ceda|debate)\b/.test(ev) && !/\b(?:public\s*forum|pf|ld|lincoln|congress|speech)\b/.test(ev)) {
      score = 90;
    } else {
      return 0;
    }
  } else {
    // Unknown caselist: prefer debate events
    if (/\b(?:debate|policy|pf|ld|public\s*forum|lincoln)\b/.test(ev)) score = 60;
    else return 0;
  }

  // Prefer Varsity / Open / TOC / Gold / Champ divisions over Novice / JV / Middle School
  if (/\b(?:varsity|open|toc|gold|champ(?:ionship)?|senior)\b/.test(ev)) score += 20;
  if (/\b(?:jv|junior\s*varsity|silver)\b/.test(ev)) score -= 25;
  if (/\b(?:novice|middle|ms|rookie|frosh|freshman)\b/.test(ev)) score -= 45;
  return score;
}

const ENTRY_SCHOOL_STOP = new Set([
  'the', 'of', 'at', 'and', 'for', 'in',
  'hs', 'high', 'school', 'prep', 'preparatory', 'academy', 'college', 'university', 'univ',
  'debate', 'team', 'speech', 'forensics', 'senior', 'sr', 'charter', 'day', 'country',
  'public', 'regional', 'area', 'central', 'community',
]);

function normSchoolTokens(raw) {
  const toks = String(raw || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const core = toks.filter((t) => !ENTRY_SCHOOL_STOP.has(t));
  return core.length ? core : toks;
}

function quickSchoolScore(a, b) {
  const ta = normSchoolTokens(a);
  const tb = normSchoolTokens(b);
  if (!ta.length || !tb.length) return 0;
  const ja = ta.join(' ');
  const jb = tb.join(' ');
  if (ja === jb) return 100;
  const ca = ta.join('');
  const cb = tb.join('');
  if (ca === cb) return 96;
  if (ja.length >= 4 && jb.includes(ja)) return 85;
  if (jb.length >= 4 && ja.includes(jb)) return 83;
  let hits = 0;
  for (const x of ta) {
    if (tb.some((y) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x))))) hits++;
  }
  if (!hits) return 0;
  return Math.round(((2 * hits) / (ta.length + tb.length)) * 80);
}

function matchTeamToTabroomEntry(teamInfo, entries) {
  if (!teamInfo || !Array.isArray(entries) || !entries.length) return null;

  const schoolStr = String(teamInfo.schoolLabel || teamInfo.school || '').trim();
  const teamCodeRaw = String(teamInfo.team || '').trim();
  const teamCodeClean = teamCodeRaw.replace(/[^a-z0-9]/gi, '').toLowerCase();

  // Derive 2-letter initials + 2-char surname prefixes from 4-char CamelCase codes like "FoZh" / "ErCh"
  const camelMatch = /^([A-Z][a-z])([A-Z][a-z])$/.exec(teamCodeRaw);
  const derivedInitials = new Set();
  const derivedPrefixes = [];
  if (camelMatch) {
    const p1 = camelMatch[1].toLowerCase();
    const p2 = camelMatch[2].toLowerCase();
    derivedPrefixes.push(p1, p2);
    derivedInitials.add(p1[0] + p2[0]);
    derivedInitials.add(p2[0] + p1[0]);
  }

  // Extract debater last names
  const lastNames = new Set();
  const addLast = (s) => {
    const toks = String(s || '').trim().split(/\s+/).filter(Boolean);
    const last = (toks[toks.length - 1] || '').replace(/[^a-z]/gi, '').toLowerCase();
    if (last.length >= 2) lastNames.add(last);
  };
  if (Array.isArray(teamInfo.debaters)) teamInfo.debaters.forEach(addLast);
  if (Array.isArray(teamInfo.names)) teamInfo.names.forEach(addLast);
  const lastList = Array.from(lastNames);
  if (lastList.length >= 2) {
    derivedInitials.add(lastList[0][0] + lastList[1][0]);
    derivedInitials.add(lastList[1][0] + lastList[0][0]);
  }

  let best = null;
  let bestScore = 0;

  for (const entry of entries) {
    const sScore = Math.max(
      quickSchoolScore(schoolStr, entry.school),
      quickSchoolScore(schoolStr, entry.code),
    );

    // Extract trailing code token from entry.code (e.g. "Cranbrook FZ" -> "fz")
    const codeTokens = String(entry.code || '').trim().split(/\s+/).filter(Boolean);
    const trailingCode = (codeTokens[codeTokens.length - 1] || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    const entryCodeClean = String(entry.code || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    const entryNameTokens = String(entry.name || '')
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    let codeMatch = false;
    if (teamCodeClean && (trailingCode === teamCodeClean || entryCodeClean === teamCodeClean)) {
      codeMatch = true;
    } else if (trailingCode && derivedInitials.has(trailingCode)) {
      codeMatch = true;
    } else if (teamCodeClean.length === 2 && trailingCode === teamCodeClean.split('').reverse().join('')) {
      codeMatch = true;
    }

    let nameHits = 0;
    for (const ln of lastList) {
      if (entryNameTokens.some((et) => et === ln || (ln.length >= 3 && et.startsWith(ln)))) {
        nameHits++;
      }
    }

    let prefixHits = 0;
    if (derivedPrefixes.length === 2 && entryNameTokens.length >= 2) {
      const p1Ok = entryNameTokens.some((et) => et.startsWith(derivedPrefixes[0]));
      const p2Ok = entryNameTokens.some((et) => et.startsWith(derivedPrefixes[1]));
      if (p1Ok && p2Ok) prefixHits = 2;
    }

    // Require high confidence: never match solely on school when code & names don't corroborate
    const corroborated = codeMatch || nameHits >= 1 || prefixHits >= 2;
    if (!corroborated) continue;
    if (sScore < 50 && nameHits < 2) continue;

    let score = sScore;
    if (codeMatch) score += 65;
    score += nameHits * 45;
    score += prefixHits * 25;

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return bestScore >= 100 ? best : null;
}

function judgeLastNames(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const parts = s.split(/\s*(?:,|;|\/|\band\b|&)\s*/i).map((p) => p.trim()).filter(Boolean);
  const out = new Set();
  for (const p of parts) {
    const toks = p.replace(/[^a-z\s'-]/gi, ' ').trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    // Include both first and last tokens since Tabroom uses "Last, First" while Caselist uses "First Last"
    for (const tok of [toks[0], toks[toks.length - 1]]) {
      const clean = tok.toLowerCase();
      if (clean.length >= 3) out.add(clean);
    }
  }
  return Array.from(out);
}

function opponentOverlap(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return 0;
  const na = sa.toLowerCase().replace(/[^a-z0-9]/g, '');
  const nb = sb.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!na || !nb) return 0;
  if (na === nb) return 60;
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return 45;
  const sScore = quickSchoolScore(sa, sb);
  if (sScore >= 75) return 35;
  return 0;
}

function matchTabroomRoundDecision(targetRound, tabroomRounds, { sameTournamentContext = false } = {}) {
  if (!targetRound || !Array.isArray(tabroomRounds) || !tabroomRounds.length) return null;

  const targetRd = normalizeRoundName(targetRound.round);
  const targetSide = normalizeDisplaySide(targetRound.side);
  const targetJudges = judgeLastNames(targetRound.judge);

  let best = null;
  let bestScore = 0;

  for (const cand of tabroomRounds) {
    if (!cand) continue;

    // 1. Tournament check: if both have tournament names, they MUST match
    if (targetRound.tournament && cand.tournament) {
      if (!tournamentsLikelyMatch(targetRound.tournament, cand.tournament)) continue;
    }

    // 2. Round check: if both have round names, normalized round MUST match
    const candRd = normalizeRoundName(cand.round);
    if (targetRd && candRd && targetRd !== candRd) continue;
    if (!targetRd && !candRd) continue;

    let score = 0;
    if (targetRd && candRd && targetRd === candRd) score += 40;

    // 3. Side check
    const candSide = normalizeDisplaySide(cand.side);
    if (targetSide && candSide && targetSide !== 'Bye' && candSide !== 'Bye') {
      if (targetSide === candSide) score += 20;
      else score -= 25;
    }

    // 4. Opponent check
    const oppScore = opponentOverlap(targetRound.opponent, cand.opponent);
    score += oppScore;

    // 5. Judge overlap check
    const candJudges = judgeLastNames(cand.judge);
    if (targetJudges.length && candJudges.length) {
      const judgeHit = targetJudges.some((tj) => candJudges.includes(tj));
      if (judgeHit) score += 30;
    }

    // 6. Tournament match bonus (step 1 already skipped every candidate whose tournament doesn't match)
    if (targetRound.tournament && cand.tournament) {
      score += 20;
    } else if (sameTournamentContext) {
      score += 15;
    }

    // Prefer candidates that actually carry a decision when scores tie
    if (cand.decision) score += 5;

    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  // Require confident match: at least round + tournament/context (55+) or round + corroboration (60+)
  return bestScore >= 55 ? best : null;
}

function extractEmails(text) {
  const found = [];
  const seen = new Set();
  const add = (email) => {
    const norm = String(email || '').trim().replace(/[.,;:)>\]}]+$/, '').toLowerCase();
    if (!norm || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(norm)) return;
    if (!seen.has(norm)) {
      seen.add(norm);
      found.push(norm);
    }
  };

  // 1. Standard emails
  const stdRe = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
  let m;
  while ((m = stdRe.exec(text)) !== null) add(m[0]);

  // 2. Obfuscated emails with explicit dot + TLD:
  //    e.g. "jane.doe [at] gmail dot com", "jane {at} stanford (dot) edu", "jane at umich dot edu"
  const fullObfRe = /\b([a-zA-Z0-9._%+-]{2,})\s*(?:[\[\(\{]\s*at\s*[\]\)\}]|\bat\b)\s*([a-zA-Z0-9-]+(?:\s*(?:\.|[\[\(\{]?\s*dot\s*[\]\)\}]?)\s*[a-zA-Z0-9-]+)*)\s*(?:\.|[\[\(\{]?\s*dot\s*[\]\)\}]?)\s*(com|edu|org|net|gov|io|co|us|uk|ca|me|info|dev|ai)\b/gi;
  while ((m = fullObfRe.exec(text)) !== null) {
    const local = m[1];
    const dom = m[2].replace(/\s*(?:\.|[\[\(\{]?\s*dot\s*[\]\)\}]?)\s*/gi, '.');
    const tld = m[3];
    add(`${local}@${dom}.${tld}`);
  }

  // 3. Shorthand obfuscated emails with known provider & no TLD:
  //    e.g. "name {at} gmail", "name [at] yahoo", "name (at) icloud"
  const shortObfRe = /\b([a-zA-Z0-9._%+-]{2,})\s*[\[\(\{]\s*at\s*[\]\)\}]\s*(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|icloud|me|proton|protonmail|aol)\b(?![.\s]*(?:dot|\.)\s*[a-z]{2,})/gi;
  while ((m = shortObfRe.exec(text)) !== null) {
    const mapped = KNOWN_EMAIL_DOMAINS[m[2].toLowerCase()];
    if (mapped) add(`${m[1]}@${mapped}`);
  }

  // Also "name at gmail" without brackets when followed by whitespace/punctuation (not "dot")
  const bareShortRe = /\b([a-zA-Z0-9._%+-]{2,})\s+at\s+(gmail|yahoo|outlook|hotmail|icloud|protonmail)\b(?!\s*(?:dot|\.)\s*[a-z]{2,})/gi;
  while ((m = bareShortRe.exec(text)) !== null) {
    const mapped = KNOWN_EMAIL_DOMAINS[m[2].toLowerCase()];
    if (mapped) add(`${m[1]}@${mapped}`);
  }

  return found;
}

function summarizeParadigm(text) {
  const clean = String(text || '').trim();
  const emails = extractEmails(clean);
  const tags = [];
  const addTag = (label, tone = 'neutral') => {
    if (tags.length >= 6) return;
    if (!tags.some((t) => t.label === label)) tags.push({ label, tone });
  };

  if (clean) {
    // Judge style: Flay / Lay / Tech
    const hasFlay = /\bflay\b/i.test(clean);
    const hasLay = /\b(lay judge|i am a lay|parent judge|community judge|traditional judge|not a tech judge|don't flow|do not flow)\b/i.test(clean);
    const hasTech = /\b(tech\s*[>\/]\s*truth|flow judge|i(?:'ll|\s+will)\s+flow|vote\s+(?:strictly\s+)?(?:off|based\s+on)\s+(?:the|that)\s+flow|tabula rasa|tech judge|circuit judge|progressive debate|policy judge)\b/i.test(clean);
    if (hasFlay) addTag('Flay', 'neutral');
    else if (hasLay) addTag('Lay', 'warn');
    else if (hasTech) addTag('Tech/Flow', 'good');

    // Speed
    const noSpeed = /\b(no speed|don'?t spread|do not spread|no spreading|slow down|conversational speed|not\s+(?:good|great|comfortable)\s+with\s+speed|prefer\s+slower|clarity\s+over\s+speed)\b/i.test(clean);
    const speedOk = !noSpeed && /\b(speed\s+(?:is\s+)?(?:fine|ok|okay|good|welcome)|spread(?:ing)?\s+(?:is\s+)?(?:fine|ok|okay|good|welcome)|fast\s+as\s+you\s+want|i'?m\s+(?:fine|good|ok|okay)\s+with\s+speed|full\s+speed)\b/i.test(clean);
    if (noSpeed) addTag('Slow/Clear', 'warn');
    else if (speedOk) addTag('Speed OK', 'good');

    // Kritiks
    const noK = /\b(no\s+k(?:s|ritiks?)?\b|don'?t\s+(?:run|read)\s+(?:a\s+)?k(?:s|ritiks?)?\b|not\s+a\s+k\s+judge|hate\s+k(?:s|ritiks?)\b|avoid\s+k(?:s|ritiks?)\b)/i.test(clean);
    const kFriendly = !noK && /\b(k\s+friendly|love\s+(?:a\s+good\s+)?k(?:s|ritiks?)?\b|k\s+hack|kritiks?\s+(?:are\s+)?(?:fine|good|great|welcome)|enjoy\s+k(?:s|ritiks?)\b|comfortable\s+with\s+k(?:s|ritiks?)\b)/i.test(clean);
    if (noK) addTag('No K', 'warn');
    else if (kFriendly) addTag('K Friendly', 'good');

    // Theory
    const noTheory = /\b(no\s+theory\b|don'?t\s+(?:run|read)\s+theory\b|hate\s+theory\b|avoid\s+theory\b|not\s+a\s+theory\s+judge|frivolous\s+theory\s+is\s+(?:an\s+)?auto)/i.test(clean);
    const theoryOk = !noTheory && /\b(theory\s+(?:is\s+)?(?:fine|ok|okay|good|welcome)|love\s+theory|open\s+to\s+theory|comfortable\s+with\s+theory)\b/i.test(clean);
    if (noTheory) addTag('No Theory', 'warn');
    else if (theoryOk) addTag('Theory OK', 'good');

    // Tech vs Truth
    if (/\btech\s*(?:>|over)\s*truth\b/i.test(clean)) addTag('Tech > Truth', 'neutral');
    else if (/\btruth\s*(?:>|over)\s*tech\b/i.test(clean)) addTag('Truth > Tech', 'neutral');

    // Logistics: SpeechDrop / Email Chain / Prefers Docs
    if (/\bspeech\s*drop\b/i.test(clean)) addTag('SpeechDrop', 'neutral');
    if (/\bemail\s*chain\b/i.test(clean) || emails.length > 0) addTag('Email Chain', 'neutral');
    if (/\b(send\s+(?:a\s+)?(?:speech\s+)?doc|prefer(?:s)?\s+(?:a\s+)?doc|share\s+(?:the\s+)?doc|doc\s+if\s+(?:you\s+)?spread)\b/i.test(clean)) {
      addTag('Prefers Docs', 'neutral');
    }
  }

  // Blurb: first meaningful non-email sentence <= 160 chars
  let blurb = '';
  if (clean) {
    const lines = clean
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);

    const candidates = [];
    for (const line of lines) {
      // Skip pure email / header / short salutation lines
      if (line.length < 18) continue;
      if (/^(paradigm\s*statement|last\s+(?:reviewed|updated|edited)\b|email\s*chain|add\s+me\s+to\s+the\s+email\s+chain|tldr|tl;dr|affiliations?|pronouns?|key\s+things\s+to\s+know|background|about\s+me)\s*[:\-–]?$/i.test(line)) continue;
      if (/^last\s+(?:reviewed|updated|edited)\s+on\b/i.test(line)) continue;
      // Split into sentences
      const parts = line.split(/(?<=[.!?])\s+/);
      for (const p of parts) {
        const s = p.trim();
        if (s.length < 18) continue;
        // Skip sentences that are mostly an email address or "put me on the email chain: ..."
        if (/^(?:add|put|include)\s+me\s+(?:on|to)\s+(?:the\s+)?(?:email\s*)?chain\b/i.test(s) && s.length < 95) continue;
        if (/^[a-z0-9._%+-]+\s*(?:@|[\[\(\{]?\s*at\s*[\]\)\}]?)/i.test(s) && s.length < 80) continue;
        candidates.push(s);
      }
      if (candidates.length >= 2) break;
    }

    const picked = candidates[0] || lines.find((l) => l.length > 10) || lines[0] || '';
    if (picked.length <= 160) {
      blurb = picked;
    } else {
      const slice = picked.slice(0, 159);
      const cut = slice.lastIndexOf(' ');
      blurb = (cut > 90 ? slice.slice(0, cut) : slice).replace(/[.,;:\-–\s]+$/, '') + '…';
    }
  }

  return { emails, tags: tags.slice(0, 6), blurb };
}

function parseMultiJudgeTable(tableHtml) {
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm;
  while ((rm = trRe.exec(tableHtml)) !== null) rows.push(rm[1]);

  let headerIdx = rows.findIndex((r) => /<th\b/i.test(r));
  const headers = [];
  if (headerIdx >= 0) {
    const thRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let hm;
    while ((hm = thRe.exec(rows[headerIdx])) !== null) headers.push(stripHtml(hm[1]).toLowerCase());
  }

  const firstCol = headers.findIndex((h) => /\bfirst\b/.test(h));
  const lastCol = headers.findIndex((h) => /\blast\b/.test(h));
  const schoolCol = headers.findIndex((h) => /\b(school|affil|institution|chapter)\b/.test(h));

  const candidates = [];
  const seen = new Set();
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const rowHtml = rows[i];
    if (/<th\b/i.test(rowHtml) && !/<td\b/i.test(rowHtml)) continue;
    const tds = [];
    const tdRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let dm;
    while ((dm = tdRe.exec(rowHtml)) !== null) tds.push(stripHtml(dm[1], { preserveNewlines: true }));
    if (!tds.length) continue;

    const idMatch = rowHtml.match(/judge_person_id=(\d+)/i);
    const id = idMatch ? idMatch[1] : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const first = firstCol >= 0 ? (tds[firstCol] || '') : (tds[0] || '');
    const last = lastCol >= 0 ? (tds[lastCol] || '') : (tds[1] || '');
    const schoolsRaw = schoolCol >= 0
      ? (tds[schoolCol] || '')
      : tds.slice(2).filter((v) => v && !/^view$/i.test(v) && !/^paradigm$/i.test(v)).join('\n');
    const schools = [...new Set(
      schoolsRaw.split(/\n+/).map((s) => s.trim()).filter(Boolean)
    )];
    const name = `${first} ${last}`.replace(/\s+/g, ' ').trim();

    candidates.push({ id, first, last, name, schools });
  }
  return candidates;
}

function extractCertifications(html) {
  const certs = [];
  const seen = new Set();
  const add = (c) => {
    const clean = stripHtml(c).replace(/^judge\s+certifications?\s*[:\-–]?\s*/i, '').trim();
    if (!clean || clean.length < 2 || clean.length > 100) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      certs.push(clean);
    }
  };

  // Explicit Judge Certifications section
  const certSection = html.match(/judge\s+certifications?[\s\S]{0,1200}?(?=<div\b[^>]*class=["'][^"']*\bparadigm\b|<\/section>|<\/div>\s*<div\b|$)/i);
  if (certSection) {
    const itemRe = /<(?:li|span|div|a)[^>]*class=["'][^"']*(?:cert|badge|pill|tag|row)[^"']*["'][^>]*>([\s\S]*?)<\/(?:li|span|div|a)>/gi;
    let m;
    while ((m = itemRe.exec(certSection[0])) !== null) add(m[1]);
    if (!certs.length) {
      const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      while ((m = liRe.exec(certSection[0])) !== null) add(m[1]);
    }
  }

  // Standalone certification badges anywhere on the page
  if (!certs.length) {
    const badgeRe = /<(?:span|div|a)[^>]*class=["'][^"']*\b(?:cert|certification|judge-cert)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div|a)>/gi;
    let m;
    while ((m = badgeRe.exec(html)) !== null) add(m[1]);
  }

  return certs;
}

function parseParadigmHtml(html, url = '') {
  const source = String(html || '');

  // Detect login redirect / auth wall
  if (
    /\/user\/login\/login_save\.mhtml/i.test(source) ||
    /<form[^>]*action=["'][^"']*login/i.test(source) ||
    /please\s+log\s*in\s+to\s+view/i.test(source) ||
    /you\s+must\s+be\s+logged\s+in/i.test(source)
  ) {
    throw new Error('login_expired');
  }

  // Detect multi-judge search results table
  const multiMatch = source.match(/<table\b[^>]*id=["']paradigm_search["'][^>]*>([\s\S]*?)<\/table>/i);
  if (multiMatch) {
    return {
      multiple: true,
      candidates: parseMultiJudgeTable(multiMatch[1]),
    };
  }

  const urlIdMatch = String(url || '').match(/judge_person_id=(\d+)/i);
  const htmlIdMatch = source.match(/judge_person_id=(\d+)/i);
  const judgeId = urlIdMatch ? urlIdMatch[1] : (htmlIdMatch ? htmlIdMatch[1] : null);

  // Extract judge name from <h3> or <h2>
  let name = '';
  const headingMatches = [];
  const hRe = /<h([23])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let hm;
  while ((hm = hRe.exec(source)) !== null) {
    const txt = stripHtml(hm[2]).replace(/\s*(?:judge\s+)?paradigm\s*$/i, '').trim();
    if (!txt || txt.length < 2 || txt.length > 90) continue;
    if (/^(judge\s+certifications?|paradigm|search|tabroom\.com|login|recent\s+judging)$/i.test(txt)) continue;
    headingMatches.push({ level: Number(hm[1]), text: txt });
  }
  const preferredH3 = headingMatches.find((h) => h.level === 3);
  name = (preferredH3 || headingMatches[0])?.text || '';

  const certifications = extractCertifications(source);
  const paradigmHtml = extractDivByClass(source, 'paradigm');
  const text = paradigmHtml ? stripHtml(paradigmHtml, { preserveNewlines: true }) : '';
  const summary = summarizeParadigm(text);

  return {
    multiple: false,
    judgeId,
    name,
    url: String(url || ''),
    certifications,
    text,
    emails: summary.emails,
    tags: summary.tags,
    blurb: summary.blurb,
  };
}

// ---- Polite Tabroom Queue & Live Fetchers ----

const FETCH_TIMEOUT_MS = 20_000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createTimeoutSignal(timeoutMs = FETCH_TIMEOUT_MS) {
  if (!(timeoutMs > 0)) return { signal: undefined, cleanup: () => {} };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

let tabroomQueue = Promise.resolve();
let lastTabroomFetchAt = 0;

// After a request times out or the connection fails, Tabroom requests fail at once for this long instead of
// each waiting out its own timeout. The first request after it is a single probe through the normal queue.
const TABROOM_COOLDOWN_MS = 30_000;
let tabroomDownUntil = 0;

function isNetworkError(err) {
  if (!err) return false;
  if (err.message === 'tabroom_unreachable') return true;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (err.name === 'TypeError' && err.message === 'fetch failed') return true;
  const code = String(err.code || err.cause?.code || '');
  return /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR)/.test(code);
}

function noteTabroomFailure(err) {
  if (isNetworkError(err) && err.message !== 'tabroom_unreachable') {
    tabroomDownUntil = Date.now() + TABROOM_COOLDOWN_MS;
  }
}

function resetTabroomQueue() {
  tabroomQueue = Promise.resolve();
  lastTabroomFetchAt = 0;
  tabroomDownUntil = 0;
}

function enqueueTabroomFetch(fn, { minGapMs = 350 } = {}) {
  const run = tabroomQueue.then(async () => {
    if (Date.now() < tabroomDownUntil) throw new Error('tabroom_unreachable');
    const gap = Math.max(0, minGapMs - (Date.now() - lastTabroomFetchAt));
    if (gap > 0) await delay(gap);
    lastTabroomFetchAt = Date.now();
    return fn();
  });
  tabroomQueue = run.catch(() => {});
  return run;
}

async function fetchTabroomPage(
  url,
  { cookies = '', fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, timeoutMs = FETCH_TIMEOUT_MS } = {}
) {
  const doOnce = () => enqueueTabroomFetch(async () => {
    const headers = {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'User-Agent': USER_AGENT,
    };
    if (cookies) headers.Cookie = cookies;
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    try {
      const res = await fetchImpl(url, { method: 'GET', headers, redirect: 'follow', signal });
      tabroomDownUntil = 0;
      return res;
    } catch (err) {
      noteTabroomFailure(err);
      throw err;
    } finally {
      cleanup();
    }
  }, { minGapMs });

  let res = await doOnce();
  if (res.status === 429 || res.status === 503) {
    const retryAfterSec = Number(res.headers?.get?.('retry-after'));
    const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(retryAfterSec * 1000, 10000)
      : retryBackoffMs;
    if (waitMs > 0) await delay(waitMs);
    res = await doOnce();
  }
  return res;
}

function splitJudgeName(rawName) {
  const s = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!s) return { first: '', last: '' };
  if (s.includes(',')) {
    const [lastPart, ...rest] = s.split(',');
    const firstTokens = rest.join(' ').trim().split(/\s+/).filter(Boolean);
    return { first: firstTokens[0] || '', last: lastPart.trim() };
  }
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return { first: '', last: parts[0] };
  return { first: parts[0], last: parts[parts.length - 1] };
}

const inFlightParadigms = new Map();

async function fetchJudgeParadigm(
  { name, judgeId, refresh = false } = {},
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900 } = {}
) {
  const cleanId = judgeId != null && String(judgeId).trim() ? String(judgeId).trim() : '';
  const { first, last } = cleanId ? { first: '', last: '' } : splitJudgeName(name);
  if (!cleanId && !first && !last) {
    throw new Error('missing_judge_query');
  }

  const cacheKey = cleanId
    ? `id:${cleanId}`
    : `name:${first.toLowerCase()}|${last.toLowerCase()}`;

  if (!refresh && store && typeof store.getCache === 'function') {
    const cached = await store.getCache('paradigm', cacheKey);
    if (cached) return { ...cached, cached: true };
  }

  if (!refresh && inFlightParadigms.has(cacheKey)) {
    return inFlightParadigms.get(cacheKey);
  }

  const targetUrl = cleanId
    ? `${TABROOM_PARADIGM_URL}?judge_person_id=${encodeURIComponent(cleanId)}`
    : `${TABROOM_PARADIGM_URL}?search_first=${encodeURIComponent(first)}&search_last=${encodeURIComponent(last)}`;

  const task = (async () => {
    const res = await fetchTabroomPage(targetUrl, {
      cookies: auth?.tabroomCookies || '',
      fetchImpl,
      minGapMs,
      retryBackoffMs,
    });

    if (res.status === 429) throw new Error('rate_limited');
    if (res.status === 401 || res.status === 403) throw new Error('login_expired');
    if (!res.ok) throw new Error(`tabroom_http_${res.status}`);

    const html = await res.text().catch((err) => { noteTabroomFailure(err); throw err; });
    const finalUrl = res.url || targetUrl;
    const parsed = parseParadigmHtml(html, finalUrl);

    if (!parsed.multiple && store && typeof store.setCache === 'function') {
      await store.setCache('paradigm', cacheKey, parsed);
      if (parsed.judgeId && cacheKey !== `id:${parsed.judgeId}`) {
        await store.setCache('paradigm', `id:${parsed.judgeId}`, parsed);
      }
    }

    return { ...parsed, cached: false };
  })();

  inFlightParadigms.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inFlightParadigms.delete(cacheKey);
  }
}

// ---- User Profile Fetcher ----

async function fetchTabroomUserProfile(
  { tabroomCookies = '', caselistToken = '' } = {},
  { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}
) {
  let name = '';
  let email = '';

  const fetchHtml = async (url) => {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Cookie: tabroomCookies,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'User-Agent': USER_AGENT,
        },
        redirect: 'follow',
        signal,
      });
      if (!res || !res.ok) return '';
      return await res.text();
    } catch {
      return '';
    } finally {
      cleanup();
    }
  };

  // 1. Tabroom profile page (/user/login/profile.mhtml) has structured first/last/email inputs for all accounts
  if (tabroomCookies) {
    const html = await fetchHtml(TABROOM_PROFILE_URL);
    if (html) {
      const parsed = parseTabroomProfileHtml(html);
      if (parsed.name) name = parsed.name;
      if (parsed.email) email = parsed.email;
    }
  }

  // 2. openCaselist /v1/tabroom/students returns structured Tabroom student { first, last } even without Tabroom cookies
  if (!name && caselistToken) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    try {
      const res = await fetchImpl(CASELIST_STUDENTS_URL, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Cookie: `caselist_token=${caselistToken}`,
          Authorization: `Bearer ${caselistToken}`,
          'User-Agent': USER_AGENT,
        },
        redirect: 'follow',
        signal,
      });
      if (res && res.ok) {
        const data = await res.json();
        const studentName = parseCaselistStudentsName(data);
        if (studentName) name = studentName;
      }
    } catch { /* best-effort */ }
    finally { cleanup(); }
  }

  // 3. Fallback: Tabroom student home page (/user/student/index.mhtml)
  if ((!name || !email) && tabroomCookies) {
    const html = await fetchHtml(TABROOM_STUDENT_URL);
    if (html) {
      const parsed = parseTabroomProfileHtml(html);
      if (!name && parsed.name) name = parsed.name;
      if (!email && parsed.email) email = parsed.email;
    }
  }

  return { name, email };
}

// ---- Cached, Polite Tabroom Decision Fetchers ----

const inFlightTabroomResources = new Map();
const DECISIONS_COMPLETE_TTL_MS = 6 * 60 * 60 * 1000;
const DECISIONS_PENDING_TTL_MS = 5 * 60 * 1000;
const TABROOM_META_TTL_MS = 12 * 60 * 60 * 1000;
const TABROOM_EMPTY_TTL_MS = 15 * 60 * 1000;

async function fetchTabroomHtmlChecked(url, { auth, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900 } = {}) {
  const res = await fetchTabroomPage(url, {
    cookies: auth?.tabroomCookies || '',
    fetchImpl,
    minGapMs,
    retryBackoffMs,
  });
  if (res.status === 429) throw new Error('rate_limited');
  if (res.status === 401 || res.status === 403) throw new Error('login_expired');
  if (!res.ok) throw new Error(`tabroom_http_${res.status}`);
  const html = await res.text().catch((err) => { noteTabroomFailure(err); throw err; });
  const finalUrl = res.url || url;
  return { html, finalUrl };
}

async function cachedTabroomFetch(bucket, cacheKey, fetcher, { store, refresh = false, getTtl } = {}) {
  const fullKey = `${bucket}:${cacheKey}`;
  if (!refresh && store && typeof store.getCache === 'function') {
    const cached = await store.getCache(bucket, cacheKey);
    if (cached !== null && cached !== undefined) return cached;
  }
  if (!refresh && inFlightTabroomResources.has(fullKey)) {
    return inFlightTabroomResources.get(fullKey);
  }
  const task = (async () => {
    const value = await fetcher();
    if (store && typeof store.setCache === 'function') {
      const ttlMs = typeof getTtl === 'function' ? getTtl(value) : undefined;
      await store.setCache(bucket, cacheKey, value, ttlMs);
    }
    return value;
  })();
  inFlightTabroomResources.set(fullKey, task);
  try {
    return await task;
  } finally {
    inFlightTabroomResources.delete(fullKey);
  }
}

async function fetchStudentHistory(
  link,
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, refresh = false } = {}
) {
  const url = typeof link === 'string'
    ? resolveTabroomUrl(link, '/user/student/')
    : (link?.url || (link?.tournId ? `${TABROOM_HISTORY_URL}?tourn_id=${encodeURIComponent(link.tournId)}${link.studentId ? `&student_id=${encodeURIComponent(link.studentId)}` : ''}` : ''));
  if (!url) return { tournament: '', rounds: [] };

  const fallbackTournament = typeof link === 'object' && link?.tournament ? link.tournament : '';
  const isEntryRecord = /entry_record\.mhtml/i.test(url);
  const cacheKey = `history:${url}`;

  return cachedTabroomFetch(
    'decisions',
    cacheKey,
    async () => {
      const { html, finalUrl } = await fetchTabroomHtmlChecked(url, { auth, fetchImpl, minGapMs, retryBackoffMs });
      if (isTabroomLoginWall(html, finalUrl)) throw new Error('login_expired');
      return isEntryRecord
        ? parseEntryRecordHtml(html, { tournament: fallbackTournament })
        : parseStudentHistoryHtml(html, { tournament: fallbackTournament });
    },
    {
      store,
      refresh,
      getTtl: (parsed) => {
        const list = parsed?.rounds || [];
        if (list.length > 0 && list.every((r) => Boolean(r.decision))) return DECISIONS_COMPLETE_TTL_MS;
        return DECISIONS_PENDING_TTL_MS;
      },
    },
  );
}

async function searchTabroomTournaments(
  query,
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, refresh = false } = {}
) {
  const clean = String(query || '').trim().replace(/\b20\d{2}\b/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const cacheKey = `search:${clean.toLowerCase()}`;
  const url = `${TABROOM_SEARCH_URL}?search=${encodeURIComponent(clean)}`;

  return cachedTabroomFetch(
    'tabroom',
    cacheKey,
    async () => {
      const { html, finalUrl } = await fetchTabroomHtmlChecked(url, { auth, fetchImpl, minGapMs, retryBackoffMs });
      return parseTournamentSearchHtml(html, finalUrl);
    },
    {
      store,
      refresh,
      getTtl: (list) => (Array.isArray(list) && list.length > 0 ? TABROOM_META_TTL_MS : TABROOM_EMPTY_TTL_MS),
    },
  );
}

async function fetchTournamentEvents(
  tournId,
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, refresh = false } = {}
) {
  const id = String(tournId || '').trim();
  if (!id) return [];
  const cacheKey = `events:${id}`;

  return cachedTabroomFetch(
    'tabroom',
    cacheKey,
    async () => {
      const resultsUrl = `${TABROOM_TOURN_RESULTS_URL}?tourn_id=${encodeURIComponent(id)}`;
      const { html, finalUrl } = await fetchTabroomHtmlChecked(resultsUrl, { auth, fetchImpl, minGapMs, retryBackoffMs });
      if (isTabroomLoginWall(html, finalUrl)) throw new Error('login_expired');
      let events = parseTournamentEventsHtml(html, id);
      if (!events.length) {
        const fieldsUrl = `${TABROOM_FIELDS_URL}?tourn_id=${encodeURIComponent(id)}`;
        const fRes = await fetchTabroomHtmlChecked(fieldsUrl, { auth, fetchImpl, minGapMs, retryBackoffMs });
        if (isTabroomLoginWall(fRes.html, fRes.finalUrl)) throw new Error('login_expired');
        events = parseTournamentEventsHtml(fRes.html, id);
      }
      return events;
    },
    {
      store,
      refresh,
      getTtl: (list) => (Array.isArray(list) && list.length > 0 ? TABROOM_META_TTL_MS : TABROOM_EMPTY_TTL_MS),
    },
  );
}

async function fetchEventEntries(
  tournId,
  eventId,
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, refresh = false } = {}
) {
  const tid = String(tournId || '').trim();
  const eid = String(eventId || '').trim();
  if (!tid || !eid) return [];
  const cacheKey = `entries:${tid}:${eid}`;

  return cachedTabroomFetch(
    'tabroom',
    cacheKey,
    async () => {
      const rankedUrl = `${TABROOM_RANKED_LIST_URL}?event_id=${encodeURIComponent(eid)}&tourn_id=${encodeURIComponent(tid)}`;
      const { html, finalUrl } = await fetchTabroomHtmlChecked(rankedUrl, { auth, fetchImpl, minGapMs, retryBackoffMs });
      if (isTabroomLoginWall(html, finalUrl)) throw new Error('login_expired');
      let entries = parseEventEntriesHtml(html, tid);
      if (!entries.length) {
        const fieldsUrl = `${TABROOM_FIELDS_URL}?tourn_id=${encodeURIComponent(tid)}&event_id=${encodeURIComponent(eid)}`;
        const fRes = await fetchTabroomHtmlChecked(fieldsUrl, { auth, fetchImpl, minGapMs, retryBackoffMs });
        if (isTabroomLoginWall(fRes.html, fRes.finalUrl)) throw new Error('login_expired');
        entries = parseEventEntriesHtml(fRes.html, tid);
      }
      return entries;
    },
    {
      store,
      refresh,
      getTtl: (list) => (Array.isArray(list) && list.length > 0 ? DECISIONS_COMPLETE_TTL_MS : TABROOM_EMPTY_TTL_MS),
    },
  );
}

async function fetchEntryRecord(
  entryRecordUrl,
  { tournament = '', auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, refresh = false } = {}
) {
  const url = resolveTabroomUrl(entryRecordUrl, '/index/tourn/postings/');
  if (!url) return { tournament, rounds: [], lifetimeRecordUrl: '' };
  const cacheKey = `entry:${url}`;

  return cachedTabroomFetch(
    'decisions',
    cacheKey,
    async () => {
      const { html, finalUrl } = await fetchTabroomHtmlChecked(url, { auth, fetchImpl, minGapMs, retryBackoffMs });
      if (isTabroomLoginWall(html, finalUrl)) throw new Error('login_expired');
      return parseEntryRecordHtml(html, { tournament });
    },
    {
      store,
      refresh,
      getTtl: (parsed) => {
        const list = parsed?.rounds || [];
        if (list.length > 0 && list.every((r) => Boolean(r.decision))) return DECISIONS_COMPLETE_TTL_MS;
        return DECISIONS_PENDING_TTL_MS;
      },
    },
  );
}

async function fetchLifetimeRecord(
  lifetimeRecordUrl,
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, refresh = false } = {}
) {
  const url = resolveTabroomUrl(lifetimeRecordUrl, '/index/results/');
  if (!url) return { name: '', rounds: [] };
  const cacheKey = `lifetime:${url}`;

  return cachedTabroomFetch(
    'decisions',
    cacheKey,
    async () => {
      const { html, finalUrl } = await fetchTabroomHtmlChecked(url, { auth, fetchImpl, minGapMs, retryBackoffMs });
      if (isTabroomLoginWall(html, finalUrl)) throw new Error('login_expired');
      return parseLifetimeRecordHtml(html);
    },
    {
      store,
      refresh,
      getTtl: (parsed) => (parsed?.rounds?.length ? 30 * 60 * 1000 : DECISIONS_PENDING_TTL_MS),
    },
  );
}

async function resolveTeamDecisionsFromTabroom(
  { caselist = '', school = '', schoolLabel = '', team = '', teamLabel = '', debaters = [], names = [], rounds = [] } = {},
  { auth, store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, maxTournaments = 4, refresh = false } = {}
) {
  const roundList = Array.isArray(rounds) ? rounds : [];
  const decisions = {};
  for (const r of roundList) {
    if (r && r.id != null) decisions[String(r.id)] = null;
  }
  if (!roundList.length) {
    return { decisions, tabroomChecked: false, authRequired: false };
  }
  if (!auth || !auth.tabroomCookies) {
    return { decisions, tabroomChecked: false, authRequired: true };
  }

  const seasonYear = seasonYearFromCaselist(caselist);
  const teamInfo = { caselist, school, schoolLabel: schoolLabel || school, team, teamLabel, debaters, names };
  const uniqueTournaments = [];
  const seenTourn = new Set();
  for (const r of roundList) {
    const t = String(r?.tournament || '').trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (!seenTourn.has(key)) {
      seenTourn.add(key);
      uniqueTournaments.push(t);
    }
  }

  const collectedRounds = [];
  const fetchedLifetimes = new Set();
  const fetchedEntries = new Set();
  let authRequired = false;
  let unreachable = false;
  let checkedCount = 0;

  const opts = { auth, store, fetchImpl, minGapMs, retryBackoffMs, refresh };

  for (const tournName of uniqueTournaments) {
    if (checkedCount >= maxTournaments) break;
    // Skip searching this tournament if a previously fetched lifetime record already covers it
    if (collectedRounds.some((cr) => cr.tournament && tournamentsLikelyMatch(tournName, cr.tournament))) {
      continue;
    }

    checkedCount++;
    try {
      const candidates = await searchTabroomTournaments(tournName, opts);
      if (!candidates.length) continue;

      const rankedTourns = candidates
        .map((c) => ({
          c,
          score: scoreTournamentName(tournName, c.name, { seasonYear, candidateDate: c.date }),
        }))
        .filter((x) => x.score >= 55)
        .sort((a, b) => b.score - a.score);
      const bestTourn = rankedTourns[0]?.c;
      if (!bestTourn) continue;

      const events = await fetchTournamentEvents(bestTourn.tournId, opts);
      if (!events.length) continue;

      const rankedEvents = events
        .map((ev) => ({ ev, score: scoreEventMatch(caselist, ev.name) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 2);

      for (const { ev } of rankedEvents) {
        const entries = await fetchEventEntries(bestTourn.tournId, ev.eventId, opts);
        const matchedEntry = matchTeamToTabroomEntry(teamInfo, entries);
        if (!matchedEntry) continue;

        let gotTournamentData = false;
        if (matchedEntry.lifetimeRecordUrl && !fetchedLifetimes.has(matchedEntry.lifetimeRecordUrl)) {
          fetchedLifetimes.add(matchedEntry.lifetimeRecordUrl);
          const life = await fetchLifetimeRecord(matchedEntry.lifetimeRecordUrl, opts);
          if (life?.rounds?.length) {
            collectedRounds.push(...life.rounds);
            gotTournamentData = life.rounds.some(
              (lr) => lr.tournament && tournamentsLikelyMatch(tournName, lr.tournament),
            );
          }
        }

        if (!gotTournamentData && matchedEntry.entryRecordUrl && !fetchedEntries.has(matchedEntry.entryRecordUrl)) {
          fetchedEntries.add(matchedEntry.entryRecordUrl);
          const rec = await fetchEntryRecord(matchedEntry.entryRecordUrl, {
            ...opts,
            tournament: bestTourn.name || tournName,
          });
          if (rec?.rounds?.length) {
            collectedRounds.push(...rec.rounds);
          }
          if (rec?.lifetimeRecordUrl && !fetchedLifetimes.has(rec.lifetimeRecordUrl)) {
            fetchedLifetimes.add(rec.lifetimeRecordUrl);
            const life = await fetchLifetimeRecord(rec.lifetimeRecordUrl, opts).catch(() => null);
            if (life?.rounds?.length) {
              collectedRounds.push(...life.rounds);
            }
          }
        }

        break;
      }
    } catch (err) {
      if (err && err.message === 'login_expired') {
        authRequired = true;
        break;
      }
      if (err && err.message === 'rate_limited') {
        break;
      }
      // Timeout or dropped connection: say so, but go on. The cool-down makes every later uncached request fail
      // at once, while tournaments whose pages are saved still resolve from the cache.
      if (isNetworkError(err)) {
        unreachable = true;
        continue;
      }
      // Missing tournament or an error page is non-fatal; leave those rounds unresolved (N/A)
    }
  }

  for (const r of roundList) {
    if (!r || r.id == null) continue;
    const matched = matchTabroomRoundDecision(r, collectedRounds);
    decisions[String(r.id)] = matched?.decision ?? null;
  }

  return {
    decisions,
    tabroomChecked: !authRequired && !unreachable,
    tabroomUnreachable: unreachable,
    authRequired,
  };
}

// ---- Login Flows ----

async function loginTabroom({ email, password } = {}, { fetchImpl = fetch, sess } = {}) {
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  const cleanPassword = typeof password === 'string' ? password : '';
  if (!cleanEmail || !cleanPassword) throw new Error('bad_login');

  // 1. Authenticate against openCaselist v1
  const clRes = await fetchImpl(CASELIST_LOGIN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ username: cleanEmail, password: cleanPassword, remember: true }),
  });

  if (clRes.status === 400 || clRes.status === 401 || clRes.status === 403) {
    throw new Error('bad_login');
  }
  if (!clRes.ok) {
    throw new Error(`caselist_login_http_${clRes.status}`);
  }

  let clBody = {};
  try {
    clBody = await clRes.json();
  } catch {
    clBody = {};
  }

  const clSetCookies = extractSetCookies(clRes.headers);
  const caselistToken = String(
    clBody.token || clBody.caselist_token || extractCookieValue(clSetCookies, 'caselist_token') || ''
  ).trim();
  if (!caselistToken) throw new Error('bad_login');

  const caselistExpires = clBody.expires ?? clBody.exp ?? null;
  const userId = clBody.userId ?? clBody.user_id ?? clBody.id ?? null;

  // 2. Authenticate against Tabroom directly to obtain TabroomToken cookie
  let tabroomCookies = '';
  try {
    let salt = '';
    let sha = '';
    let preCookies = '';
    try {
      const { signal, cleanup } = createTimeoutSignal(FETCH_TIMEOUT_MS);
      try {
        const preRes = await fetchImpl(TABROOM_LOGIN_URL, {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'User-Agent': USER_AGENT,
          },
          redirect: 'follow',
          signal,
        });
        if (preRes && preRes.ok) {
          preCookies = extractSetCookies(preRes.headers);
          const preHtml = await preRes.text();
          salt = extractInputValue(preHtml, 'salt', { includeHidden: true });
          sha = extractInputValue(preHtml, 'sha', { includeHidden: true });
        }
      } finally {
        cleanup();
      }
    } catch { /* proceed without salt/sha if login form fetch fails */ }

    const form = new URLSearchParams(
      salt && sha
        ? {
            tourn_id: '',
            key: '',
            salt,
            sha,
            category_id: '',
            return: '',
            username: cleanEmail,
            password: cleanPassword,
          }
        : { username: cleanEmail, password: cleanPassword }
    );
    const trHeaders = {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
    };
    if (preCookies) trHeaders.Cookie = preCookies;
    const { signal: trSignal, cleanup: trCleanup } = createTimeoutSignal(FETCH_TIMEOUT_MS);
    try {
      const trRes = await fetchImpl(TABROOM_LOGIN_SAVE_URL, {
        method: 'POST',
        headers: trHeaders,
        body: form.toString(),
        redirect: 'manual',
        signal: trSignal,
      });
      tabroomCookies = extractSetCookies(trRes.headers);
    } finally {
      trCleanup();
    }
  } catch {
    // Non-fatal if Tabroom cookie fetch had a transient issue; openCaselist token still works
    tabroomCookies = '';
  }

  // 3. Sync cookies to Electron partition if present
  await syncCookiesToPartition(sess, { tabroomCookies, caselistToken });

  // 4. Best-effort fetch of Tabroom profile / openCaselist student record to get display name
  let name = extractLoginBodyName(clBody);
  if (!name && (tabroomCookies || caselistToken)) {
    const profile = await fetchTabroomUserProfile({ tabroomCookies, caselistToken }, { fetchImpl });
    if (profile.name) name = profile.name;
  }

  return {
    email: cleanEmail,
    name,
    userId,
    caselistToken,
    caselistExpires,
    tabroomCookies,
  };
}

function openInteractiveTabroomLogin({ BrowserWindow, sess, parent } = {}) {
  if (!BrowserWindow || !sess) {
    return Promise.reject(new Error('interactive_login_unavailable'));
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const loginWin = new BrowserWindow({
      width: 960,
      height: 720,
      title: 'Sign in to Tabroom',
      parent: parent || undefined,
      autoHideMenuBar: true,
      webPreferences: {
        partition: TABROOM_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const checkCookies = async (navUrl) => {
      if (settled) return;
      let parsedUrl;
      try {
        parsedUrl = new URL(navUrl);
      } catch {
        return;
      }
      if (!parsedUrl.hostname.endsWith('tabroom.com')) return;
      if (parsedUrl.pathname.startsWith('/user/login/')) return;

      try {
        const cookies = await sess.cookies.get({ domain: 'tabroom.com' });
        const hasToken = cookies.some(
          (c) => c.name.toLowerCase() === 'tabroomtoken' && c.value && c.value.length > 0
        );
        if (!hasToken) return;
        const tabroomCookies = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        finish({ cancelled: false, tabroomCookies });
        if (!loginWin.isDestroyed()) loginWin.close();
      } catch { /* retry on next navigation */ }
    };

    loginWin.webContents.on('did-navigate', (_e, url) => { void checkCookies(url); });
    loginWin.webContents.on('did-redirect-navigation', (_e, url) => { void checkCookies(url); });
    loginWin.on('closed', () => finish({ cancelled: true }));

    void loginWin.loadURL(TABROOM_LOGIN_URL);
  });
}

module.exports = {
  TABROOM_ORIGIN,
  TABROOM_PROFILE_URL,
  TABROOM_STUDENT_URL,
  TABROOM_HISTORY_URL,
  TABROOM_PARADIGM_URL,
  CASELIST_STUDENTS_URL,
  TABROOM_SEARCH_URL,
  TABROOM_TOURN_RESULTS_URL,
  TABROOM_RANKED_LIST_URL,
  TABROOM_FIELDS_URL,
  TABROOM_ENTRY_RECORD_URL,
  TABROOM_LIFETIME_RECORD_URL,
  TABROOM_PARTITION,
  getTabroomSession,
  parseCookieString,
  extractSetCookies,
  syncCookiesToPartition,
  clearPartitionCookies,
  decodeEntities,
  stripHtml,
  normalizeRoundDate,
  extractRoundYear,
  extractInputValue,
  isValidDisplayName,
  parseTabroomProfileHtml,
  parseCaselistStudentsName,
  normalizeDisplaySide,
  buildRoundDecision,
  decisionFromBallotLetters,
  decisionFromCounts,
  parseDecisionText,
  parseDecisionCellHtml,
  normalizeRoundName,
  scoreTournamentName,
  tournamentsLikelyMatch,
  isTabroomLoginWall,
  resolveTabroomUrl,
  parseStudentRoundsHtml,
  parseStudentHistoryHtml,
  parseEntryRecordHtml,
  extractVarPanelsJson,
  parseLifetimeRecordHtml,
  parseTournamentSearchHtml,
  parseTournamentEventsHtml,
  parseEventEntriesHtml,
  scoreEventMatch,
  matchTeamToTabroomEntry,
  matchTabroomRoundDecision,
  parseParadigmHtml,
  summarizeParadigm,
  splitJudgeName,
  fetchTabroomUserProfile,
  fetchJudgeParadigm,
  fetchStudentHistory,
  searchTabroomTournaments,
  fetchTournamentEvents,
  fetchEventEntries,
  fetchEntryRecord,
  fetchLifetimeRecord,
  resolveTeamDecisionsFromTabroom,
  TABROOM_COOLDOWN_MS,
  fetchTabroomPage,
  loginTabroom,
  openInteractiveTabroomLogin,
  resetTabroomQueue,
};
