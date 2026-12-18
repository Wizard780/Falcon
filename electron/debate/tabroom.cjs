// Tabroom authentication, Electron session cookie jar, polite rate-limited fetching, and HTML parsers.
const TABROOM_ORIGIN = 'https://www.tabroom.com';
const CASELIST_LOGIN_URL = 'https://api.opencaselist.com/v1/login';
const TABROOM_LOGIN_URL = `${TABROOM_ORIGIN}/user/login/login.mhtml`;
const TABROOM_LOGIN_SAVE_URL = `${TABROOM_ORIGIN}/user/login/login_save.mhtml`;
const TABROOM_STUDENT_URL = `${TABROOM_ORIGIN}/user/student/index.mhtml`;
const TABROOM_PARADIGM_URL = `${TABROOM_ORIGIN}/index/paradigm.mhtml`;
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
  'current entries',
  'current rounds',
  'upcoming tournaments',
  'upcoming',
  'past tournaments',
  'past results',
  'results',
  'pairings',
  'rounds',
  'entries',
  'student',
  'dashboard',
  'my account',
  'sign in',
  'login',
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
  return s;
}

function extractStudentName(html) {
  const candidates = [];
  const patterns = [
    /<a[^>]*class=["'][^"']*\busername\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i,
    /<span[^>]*class=["'][^"']*\busername\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    /<div[^>]*class=["'][^"']*\bmain\b[^"']*["'][^>]*>[\s\S]{0,400}?<h[123][^>]*>([\s\S]*?)<\/h[123]>/i,
    /<h2[^>]*>([\s\S]*?)<\/h2>/gi,
    /<h3[^>]*>([\s\S]*?)<\/h3>/gi,
  ];
  for (const re of patterns) {
    if (re.global) {
      let m;
      while ((m = re.exec(html)) !== null) candidates.push(stripHtml(m[1]));
    } else {
      const m = re.exec(html);
      if (m) candidates.push(stripHtml(m[1]));
    }
  }
  for (const c of candidates) {
    const cleaned = c.replace(/^student\s*[:\-–]\s*/i, '').trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 80) continue;
    if (GENERIC_HEADINGS.has(cleaned.toLowerCase())) continue;
    if (/^\d+$/.test(cleaned)) continue;
    return cleaned;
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
  };
  headerCells.forEach((raw, idx) => {
    const h = raw.toLowerCase();
    if (cols.tournament < 0 && /\b(tourn|tournament)\b/.test(h)) cols.tournament = idx;
    else if (cols.round < 0 && /\b(round|rd|event)\b/.test(h)) cols.round = idx;
    else if (cols.side < 0 && /\b(side|aff|neg|pos|position)\b/.test(h)) cols.side = idx;
    else if (cols.opponent < 0 && /\b(opp|opponent|vs|versus|entries|entry|pairing|code)\b/.test(h)) cols.opponent = idx;
    else if (cols.judge < 0 && /\b(judge|judges|panel|critic)\b/.test(h)) cols.judge = idx;
    else if (cols.room < 0 && /\b(room|loc|location|flight)\b/.test(h)) cols.room = idx;
    else if (cols.year < 0 && /\b(year|season)\b/.test(h)) cols.year = idx;
    else if (cols.date < 0 && /\b(date|dates)\b/.test(h)) cols.date = idx;
    else if (cols.startTime < 0 && /\b(start|time|sched)\b/.test(h)) cols.startTime = idx;
  });
  return cols;
}

function parseStudentRoundsHtml(html) {
  const source = String(html || '');
  const name = extractStudentName(source);
  const rounds = [];
  const seen = new Set();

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
    const matchedCols = [cols.round, cols.side, cols.opponent, cols.judge, cols.room].filter((i) => i >= 0).length;
    if (matchedCols < 2) continue;

    // Inspect preceding HTML for tournament heading, year/date cues, and current/past section cues.
    // Restrict tournament-level headings to text after any previous </table> so prior tables never bleed into this one.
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
    let fallbackTournament = '';
    let fallbackDate = null;
    let fallbackYear = null;
    for (let i = headings.length - 1; i >= 0; i--) {
      const h = headings[i].text;
      if (!h) continue;
      if (YEAR_HEADING_RE.test(h)) {
        if (fallbackYear == null) fallbackYear = extractRoundYear(h);
        continue;
      }
      if (GENERIC_HEADINGS.has(h.toLowerCase())) {
        // Stop before crossing an explicit section boundary (e.g. "Past Results" -> previous section)
        if (fallbackTournament) break;
        continue;
      }
      if (!fallbackTournament) {
        fallbackTournament = h;
        if (!fallbackDate) fallbackDate = normalizeRoundDate(h);
        if (fallbackYear == null) fallbackYear = extractRoundYear(h);
      }
    }
    // Allow an outer season/year-only heading above multiple tables (stopping at generic section headings)
    if (fallbackYear == null && lastPrevTableEnd >= 0) {
      const fullHeadings = extractHeadings(beforeFull);
      for (let i = fullHeadings.length - 1; i >= 0; i--) {
        const h = fullHeadings[i].text;
        if (!h) continue;
        if (YEAR_HEADING_RE.test(h)) {
          fallbackYear = extractRoundYear(h);
          break;
        }
        if (GENERIC_HEADINGS.has(h.toLowerCase())) break;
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
      const side = normalizeDisplaySide(getText(cols.side));
      const opponent = getText(cols.opponent);
      const judge = getText(cols.judge);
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

      if (!round && !opponent && !judge && !room) continue;

      const judgeSource = getRaw(cols.judge) || rowHtml;
      const jidMatch = judgeSource.match(/judge_person_id=(\d+)/i);
      const judgeId = jidMatch ? jidMatch[1] : null;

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
      });
    }
  }

  return { name, rounds };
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

function resetTabroomQueue() {
  tabroomQueue = Promise.resolve();
  lastTabroomFetchAt = 0;
}

function enqueueTabroomFetch(fn, { minGapMs = 350 } = {}) {
  const run = tabroomQueue.then(async () => {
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
      return await fetchImpl(url, { method: 'GET', headers, redirect: 'follow', signal });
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

    const html = await res.text();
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
    const form = new URLSearchParams({ username: cleanEmail, password: cleanPassword });
    const trRes = await fetchImpl(TABROOM_LOGIN_SAVE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: form.toString(),
      redirect: 'manual',
    });
    tabroomCookies = extractSetCookies(trRes.headers);
  } catch {
    // Non-fatal if Tabroom cookie fetch had a transient issue; openCaselist token still works
    tabroomCookies = '';
  }

  // 3. Sync cookies to Electron partition if present
  await syncCookiesToPartition(sess, { tabroomCookies, caselistToken });

  // 4. Best-effort fetch of student dashboard to get account display name
  let name = typeof clBody.name === 'string' ? clBody.name.trim() : '';
  if (!name && tabroomCookies) {
    const { signal, cleanup } = createTimeoutSignal(FETCH_TIMEOUT_MS);
    try {
      const stuRes = await fetchImpl(TABROOM_STUDENT_URL, {
        method: 'GET',
        headers: {
          Cookie: tabroomCookies,
          Accept: 'text/html',
          'User-Agent': USER_AGENT,
        },
        redirect: 'follow',
        signal,
      });
      if (stuRes.ok) {
        const html = await stuRes.text();
        const parsed = parseStudentRoundsHtml(html);
        if (parsed.name) name = parsed.name;
      }
    } catch { /* best-effort */ }
    finally { cleanup(); }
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
  TABROOM_STUDENT_URL,
  TABROOM_PARADIGM_URL,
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
  parseStudentRoundsHtml,
  parseParadigmHtml,
  summarizeParadigm,
  splitJudgeName,
  fetchJudgeParadigm,
  fetchTabroomPage,
  loginTabroom,
  openInteractiveTabroomLogin,
  resetTabroomQueue,
};
