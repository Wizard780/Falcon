// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const storeMod = require('../electron/debate/store.cjs');
const tabroomMod = require('../electron/debate/tabroom.cjs');
const caselistMod = require('../electron/debate/caselist.cjs');
const ipcMod = require('../electron/debate/ipc.cjs');

const { createDebateStore } = storeMod;
const {
  TABROOM_PARTITION,
  normalizeRoundDate,
  extractRoundYear,
  parseTabroomProfileHtml,
  parseCaselistStudentsName,
  parseStudentRoundsHtml,
  parseStudentHistoryHtml,
  parseEntryRecordHtml,
  parseLifetimeRecordHtml,
  parseDecisionText,
  parseDecisionCellHtml,
  normalizeRoundName,
  tournamentsLikelyMatch,
  resolveTeamDecisionsFromTabroom,
  parseParadigmHtml,
  summarizeParadigm,
  loginTabroom,
  resetTabroomQueue,
} = tabroomMod;
const {
  MAX_UPLOAD_BYTES,
  getRateLimitStatus,
  resetRateLimiter,
  updateRateLimitFromHeaders,
  parseOpponent,
  codeMatches,
  schoolScore,
  pickTeam,
  parseReport,
  decisionFromReport,
  getRounds,
  formatSearchQuery,
  parseOpenEvTags,
  humanizeFilename,
  compareCaselistRounds,
  sortCaselistRounds,
  searchTeamsZeroQuota,
  scoutOpponent,
  getTeam,
  syncRecentAndOpenEv,
  searchWiki,
  formatCaselistFilename,
  uploadRound,
} = caselistMod;
const { registerDebateIpc, formatError, toAuthStatus } = ipcMod;

function makeMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) =>
      Buffer.from(`MOCKENC:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const str = buf.toString('utf8');
      if (!str.startsWith('MOCKENC:')) throw new Error('bad_cipher');
      return Buffer.from(str.slice('MOCKENC:'.length), 'hex').toString('utf8');
    },
  };
}

function mockResponse(
  body: unknown,
  opts: { status?: number; headers?: Record<string, string>; url?: string; type?: string } = {},
) {
  const status = opts.status ?? 200;
  const headers = new Headers(opts.headers ?? {});
  const isBytes = body instanceof Uint8Array;
  const textBody = isBytes ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    url: opts.url ?? '',
    type: opts.type ?? 'basic',
    headers,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => textBody,
    arrayBuffer: async () =>
      isBytes
        ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
        : Buffer.from(textBody, 'utf8').buffer,
  };
}

let tempDirs: string[] = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-debate-test-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetRateLimiter();
  resetTabroomQueue();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('debate store (store.cjs)', () => {
  it('encrypts auth tokens/cookies at rest with enc: prefix and strips password fields', async () => {
    const dir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const store = createDebateStore(dir, { safeStorage });

    await store.setAuth({
      email: 'debater@example.com',
      name: 'Jane Doe',
      userId: 42,
      caselistToken: 'secret-jwt-token-123',
      caselistExpires: '2027-01-01T00:00:00Z',
      tabroomCookies: 'TabroomToken=super-secret-cookie',
      password: 'plain-password-never-save',
      unexpectedField: 'should-be-stripped',
    });

    const authFile = path.join(dir, 'debate-auth.json');
    const rawText = fs.readFileSync(authFile, 'utf8');
    const onDisk = JSON.parse(rawText);

    expect(onDisk.caselistToken).toMatch(/^enc:/);
    expect(onDisk.tabroomCookies).toMatch(/^enc:/);
    expect(rawText).not.toContain('secret-jwt-token-123');
    expect(rawText).not.toContain('super-secret-cookie');
    expect(rawText).not.toContain('plain-password-never-save');
    expect(rawText).not.toContain('password');
    expect(rawText).not.toContain('unexpectedField');

    // Fresh store instance reads and decrypts from disk
    const reloaded = createDebateStore(dir, { safeStorage });
    const auth = await reloaded.getAuth();
    expect(auth).toEqual(
      expect.objectContaining({
        email: 'debater@example.com',
        name: 'Jane Doe',
        userId: 42,
        caselistToken: 'secret-jwt-token-123',
        caselistExpires: '2027-01-01T00:00:00Z',
        tabroomCookies: 'TabroomToken=super-secret-cookie',
      }),
    );
    expect('password' in auth).toBe(false);

    await reloaded.clearAuth();
    expect(await reloaded.getAuth()).toBeNull();
    expect(fs.existsSync(authFile)).toBe(false);
  });

  it('supports TTL disk cache hits, expiry, and oldest-entry eviction', async () => {
    const dir = makeTempDir();
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    await store.setCache('search', 'k1', { hits: ['a'] }, 5_000, 2);

    // Hit before expiry from memory and from a fresh disk-reading store instance
    now += 1_000;
    expect(await store.getCache('search', 'k1')).toEqual({ hits: ['a'] });
    const freshStore = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    expect(await freshStore.getCache('search', 'k1')).toEqual({ hits: ['a'] });

    // Expired after TTL
    now += 5_000;
    expect(await store.getCache('search', 'k1')).toBeNull();

    // Eviction when exceeding maxEntries (oldest updatedAt evicted first)
    now = 1_700_000_100_000;
    await store.setCache('search', 'first', 1, 60_000, 2);
    now += 100;
    await store.setCache('search', 'second', 2, 60_000, 2);
    now += 100;
    await store.setCache('search', 'third', 3, 60_000, 2);

    expect(await store.getCache('search', 'first')).toBeNull();
    expect(await store.getCache('search', 'second')).toBe(2);
    expect(await store.getCache('search', 'third')).toBe(3);
  });

  it('indexes and searches local wiki entries with multi-token scoring and caselist filtering', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });

    const firstUpsert = await store.upsertLocalEntries([
      {
        id: 'round:hspf26/Cranbrook/FoZh/1',
        kind: 'round',
        caselist: 'hspf26',
        school: 'Cranbrook',
        schoolLabel: 'Cranbrook',
        team: 'FoZh',
        teamLabel: 'Cranbrook FoZh',
        title: 'Carbon Tax Advantage',
        snippet: 'Carbon tax cuts emissions rapidly.',
        tournament: 'TOC 2026',
        updatedAt: 1000,
      },
      {
        id: 'round:hspf26/Lexington/AB/2',
        kind: 'round',
        caselist: 'hspf26',
        school: 'Lexington',
        schoolLabel: 'Lexington',
        team: 'AB',
        teamLabel: 'Lexington AB',
        title: 'Energy Grid',
        snippet: 'Mentions carbon pricing and tax reform indirectly.',
        tournament: 'Glenbrooks',
        updatedAt: 2000,
      },
      {
        id: 'round:hsld26/Greenhill/XY/3',
        kind: 'round',
        caselist: 'hsld26',
        school: 'Greenhill',
        schoolLabel: 'Greenhill',
        team: 'XY',
        teamLabel: 'Greenhill XY',
        title: 'Carbon Tax LD Aff',
        snippet: 'Carbon tax framing.',
        tournament: 'TOC 2026',
        updatedAt: 3000,
      },
    ]);
    expect(firstUpsert).toEqual({ added: 3, updated: 0, total: 3 });

    // Upserting existing id updates instead of duplicating
    const secondUpsert = await store.upsertLocalEntries([
      {
        id: 'round:hspf26/Cranbrook/FoZh/1',
        kind: 'round',
        caselist: 'hspf26',
        school: 'Cranbrook',
        team: 'FoZh',
        title: 'Carbon Tax Advantage',
        snippet: 'Carbon tax cuts global emissions rapidly.',
        updatedAt: 4000,
      },
    ]);
    expect(secondUpsert).toEqual({ added: 0, updated: 1, total: 3 });

    // Multi-token scoring prefers title phrase match over snippet-only match
    const allRes = await store.searchLocalIndex({ query: 'carbon tax' });
    expect(allRes.totalIndexed).toBe(3);
    expect(allRes.hits.length).toBe(3);
    expect(allRes.hits[0].source).toBe('local');
    expect(allRes.hits[0].score).toBeGreaterThan(allRes.hits[2].score);
    expect(allRes.hits[2].id).toBe('round:hspf26/Lexington/AB/2');

    // Caselist filter excludes hsld26
    const pfOnly = await store.searchLocalIndex({ query: 'carbon tax', caselists: ['hspf26'] });
    expect(pfOnly.hits.map((h: { caselist: string }) => h.caselist)).toEqual(['hspf26', 'hspf26']);

    // Every token must match
    const miss = await store.searchLocalIndex({ query: 'carbon quantum' });
    expect(miss.hits).toEqual([]);

    // Stats report total and per-caselist breakdown
    expect(await store.localIndexStats()).toEqual({
      count: 3,
      caselists: { hspf26: 2, hsld26: 1 },
    });
  });
});

describe('Tabroom HTML parsers (tabroom.cjs)', () => {
  it('parses student rounds HTML including current round, room, opponent, side, judge, and judge_person_id', () => {
    const html = `
      <html>
        <body>
          <a class="username">Ryan Chan</a>
          <div class="current">
            <h3>TOC 2026</h3>
            <table>
              <thead>
                <tr><th>Round</th><th>Side</th><th>Opponent</th><th>Judge</th><th>Room</th><th>Start</th></tr>
              </thead>
              <tbody>
                <tr>
                  <td>4</td>
                  <td>Pro</td>
                  <td>Horace Mann ErCh</td>
                  <td><a href="/index/paradigm.mhtml?judge_person_id=15555">Anthony Trufanov</a></td>
                  <td>Rm 204</td>
                  <td>10:30 AM</td>
                </tr>
              </tbody>
            </table>
          </div>
          <h3>Past Results</h3>
          <h3>Glenbrooks</h3>
          <table>
            <thead>
              <tr><th>Round</th><th>Side</th><th>Opponent</th><th>Judge</th><th>Room</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>1</td>
                <td>Neg</td>
                <td>Cranbrook FZ</td>
                <td>Jane Doe</td>
                <td>Rm 101</td>
              </tr>
            </tbody>
          </table>
        </body>
      </html>
    `;

    const parsed = parseStudentRoundsHtml(html);
    expect(parsed.name).toBe('Ryan Chan');
    expect(parsed.rounds).toHaveLength(2);
    expect(parsed.rounds[0]).toEqual(
      expect.objectContaining({
        tournament: 'TOC 2026',
        round: '4',
        side: 'Aff',
        opponent: 'Horace Mann ErCh',
        judge: 'Anthony Trufanov',
        judgeId: '15555',
        room: 'Rm 204',
        startTime: '10:30 AM',
        year: 2026,
        current: true,
      }),
    );
    expect(parsed.rounds[1]).toEqual(
      expect.objectContaining({
        tournament: 'Glenbrooks',
        round: '1',
        side: 'Neg',
        opponent: 'Cranbrook FZ',
        judge: 'Jane Doe',
        judgeId: null,
        room: 'Rm 101',
        year: null,
        current: false,
      }),
    );
  });

  it('extracts date and year metadata from Tabroom HTML columns, <time> attrs, and year headings', () => {
    expect(normalizeRoundDate('2025-01-01 00:00:00')).toBe('2025-01-01');
    expect(normalizeRoundDate('Nov 22, 2025 10:30 AM')).toBe('2025-11-22');
    expect(normalizeRoundDate('11/15/2024')).toBe('2024-11-15');
    expect(extractRoundYear('2025-01-01 00:00:00')).toBe(2025);
    expect(extractRoundYear('TOC 2026')).toBe(2026);
    expect(extractRoundYear('Citron Debate + Speech Series 5')).toBeNull();

    const html = `
      <html>
        <body>
          <h2>2024–2025 Season</h2>
          <h3>Glenbrooks</h3>
          <table>
            <thead>
              <tr><th>Round</th><th>Side</th><th>Opponent</th><th>Judge</th><th>Date</th><th>Start</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>3</td>
                <td>Aff</td>
                <td>Lexington AB</td>
                <td>Patel</td>
                <td><time datetime="2024-11-23T14:00:00Z">11/23/2024</time></td>
                <td>2:00 PM</td>
              </tr>
              <tr>
                <td>4</td>
                <td>Neg</td>
                <td>Greenhill XY</td>
                <td>Lee</td>
                <td></td>
                <td>4:30 PM</td>
              </tr>
            </tbody>
          </table>
          <h3>2023</h3>
          <table>
            <thead>
              <tr><th>Tournament</th><th>Round</th><th>Side</th><th>Opponent</th><th>Year</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>Harvard</td>
                <td>Octas</td>
                <td>Aff</td>
                <td>Bronx Science KL</td>
                <td>2023</td>
              </tr>
            </tbody>
          </table>
        </body>
      </html>
    `;

    const parsed = parseStudentRoundsHtml(html);
    expect(parsed.rounds).toHaveLength(3);
    expect(parsed.rounds[0]).toEqual(
      expect.objectContaining({
        tournament: 'Glenbrooks',
        round: '3',
        date: '2024-11-23',
        year: 2024,
        startTime: '2:00 PM',
      }),
    );
    // Falls back to preceding season heading when cell date is blank
    expect(parsed.rounds[1]).toEqual(
      expect.objectContaining({
        tournament: 'Glenbrooks',
        round: '4',
        date: null,
        year: 2024,
      }),
    );
    // Year-only heading ("2023") is not used as tournament name; Year column sets year cleanly
    expect(parsed.rounds[2]).toEqual(
      expect.objectContaining({
        tournament: 'Harvard',
        round: 'Octas',
        year: 2023,
      }),
    );
  });

  it('preserves SQL start_time date/year in getRounds and avoids merging same tournament across different years', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/tabroom/rounds?current=true')) {
        return mockResponse([]);
      }
      if (url.includes('/tabroom/rounds')) {
        return mockResponse([
          {
            id: 101,
            tournament: 'John Lewis SVUDL',
            round: '1',
            side: 'A',
            opponent: 'Bergen SS',
            judge: 'Burke',
            start_time: '2025-10-18 09:00:00',
          },
          {
            id: 102,
            tournament: 'John Lewis SVUDL',
            round: '1',
            side: 'N',
            opponent: 'Bergen SS',
            judge: 'Smith',
            start_time: '2024-10-19 09:00:00',
          },
        ]);
      }
      if (url.includes('user/student/index.mhtml')) {
        return mockResponse(`
          <html><body>
            <h3>John Lewis SVUDL</h3>
            <table>
              <thead><tr><th>Round</th><th>Side</th><th>Opponent</th><th>Judge</th><th>Room</th><th>Date</th></tr></thead>
              <tbody>
                <tr>
                  <td>1</td><td>Aff</td><td>Bergen SS</td>
                  <td><a href="/index/paradigm.mhtml?judge_person_id=991">Burke</a></td>
                  <td>Rm 301</td>
                  <td>2025-10-18</td>
                </tr>
              </tbody>
            </table>
          </body></html>
        `);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await getRounds(
      { caselistToken: 'tok', tabroomCookies: 'TabroomToken=abc' },
      { fetchImpl, minGapMs: 0 },
    );

    expect(res.rounds).toHaveLength(2);
    expect(res.rounds[0]).toEqual(
      expect.objectContaining({
        id: '101',
        tournament: 'John Lewis SVUDL',
        date: '2025-10-18',
        year: 2025,
        room: 'Rm 301',
        judgeId: '991',
      }),
    );
    // 2024 round must NOT inherit 2025 round's room or judgeId
    expect(res.rounds[1]).toEqual(
      expect.objectContaining({
        id: '102',
        tournament: 'John Lewis SVUDL',
        date: '2024-10-19',
        year: 2024,
        room: '',
        judgeId: null,
      }),
    );
  });

  it('parses single judge paradigm HTML with obfuscated emails, tags, and blurb', () => {
    const html = `
      <html>
        <body>
          <h3>Anthony Trufanov</h3>
          <div class="paradigm">
            <p>Add me to the email chain: trufanov {at} gmail or anthony.t [at] stanford (dot) edu</p>
            <p>I am a flow judge who evaluates arguments on the line-by-line.</p>
            <p>Speed is fine as long as you send a doc. I am K friendly and enjoy well-warranted links.</p>
          </div>
        </body>
      </html>
    `;

    const parsed = parseParadigmHtml(
      html,
      'https://www.tabroom.com/index/paradigm.mhtml?judge_person_id=15555',
    );
    expect(parsed.multiple).toBe(false);
    expect(parsed.name).toBe('Anthony Trufanov');
    expect(parsed.judgeId).toBe('15555');
    expect(parsed.emails).toEqual(
      expect.arrayContaining(['trufanov@gmail.com', 'anthony.t@stanford.edu']),
    );
    const labels = parsed.tags.map((t: { label: string }) => t.label);
    expect(labels).toEqual(
      expect.arrayContaining(['Tech/Flow', 'Speed OK', 'K Friendly', 'Email Chain']),
    );
    expect(parsed.blurb).toBe('I am a flow judge who evaluates arguments on the line-by-line.');

    // Direct summarizeParadigm check for lay/warn tags and long blurb truncation
    const laySummary = summarizeParadigm(
      'I am a parent judge. Please no speed and avoid kritiks and no theory. ' +
        'Speak clearly and explain your impacts in plain language so everyone in the room can follow every step of the debate from start to finish without confusion.',
    );
    expect(laySummary.tags.map((t: { label: string }) => t.label)).toEqual(
      expect.arrayContaining(['Lay', 'Slow/Clear', 'No K', 'No Theory']),
    );
    expect(laySummary.blurb.length).toBeLessThanOrEqual(160);
  });

  it('parses multi-judge #paradigm_search results table', () => {
    const html = `
      <html>
        <body>
          <table id="paradigm_search">
            <thead>
              <tr><th>First</th><th>Last</th><th>Schools</th><th>View</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>John</td>
                <td>Smith</td>
                <td>Lexington</td>
                <td><a href="/index/paradigm.mhtml?judge_person_id=101">Paradigm</a></td>
              </tr>
              <tr>
                <td>Jane</td>
                <td>Smith</td>
                <td>Cranbrook</td>
                <td><a href="/index/paradigm.mhtml?judge_person_id=202">Paradigm</a></td>
              </tr>
            </tbody>
          </table>
        </body>
      </html>
    `;

    const parsed = parseParadigmHtml(html);
    expect(parsed).toEqual({
      multiple: true,
      candidates: [
        { id: '101', first: 'John', last: 'Smith', name: 'John Smith', schools: ['Lexington'] },
        { id: '202', first: 'Jane', last: 'Smith', name: 'Jane Smith', schools: ['Cranbrook'] },
      ],
    });
  });

  it('throws login_expired when paradigm HTML is a Tabroom login redirect', () => {
    const loginHtml = `
      <html><body>
        <form action="/user/login/login_save.mhtml" method="post">
          <p>Please log in to view this paradigm.</p>
        </form>
      </body></html>
    `;
    expect(() => parseParadigmHtml(loginHtml)).toThrow('login_expired');
  });

  it('parses Tabroom profile HTML inputs with multiline spaced attributes, entities, and email fallback', () => {
    const profileHtml = `
      <html>
        <body>
          <span id="toprow">
            <a href="/user/login/logout.mhtml">Logout</a>
            <a href="/user/login/profile.mhtml">Profile</a>
            <a href="/user/home.mhtml">alex.kim@example.com</a>
          </span>
          <div class="main">
            <h2>Your Tabroom.com Account</h2>
            <h4>Edit Your Details:</h4>
            <form action="profile_save.mhtml" method="post">
              <input
                type  = "text"
                name  = "email"
                value = "alex.kim@example.com"
                size  = "32"
              >
              <input
                value = "Alex"
                type  = "text"
                name  = "first"
              >
              <input
                type  = "text"
                name  = "last"
                value = "O&#39;Kim"
              >
            </form>
          </div>
        </body>
      </html>
    `;

    expect(parseTabroomProfileHtml(profileHtml)).toEqual({
      name: "Alex O'Kim",
      first: 'Alex',
      last: "O'Kim",
      email: 'alex.kim@example.com',
    });

    // Rejects login redirects and generic/tournament/email headings as display names
    const loginRedirectHtml = `
      <html><body>
        <form action="/user/login/login_save.mhtml" method="post">
          <input type="text" name="first" value="Should Not Read">
          <p>Please log in</p>
        </form>
      </body></html>
    `;
    expect(parseTabroomProfileHtml(loginRedirectHtml)).toEqual({
      name: '',
      first: '',
      last: '',
      email: '',
    });

    const headerOnlyHtml = `
      <html><body>
        <span id="toprow">
          <a href="/user/login/profile.mhtml">Profile</a>
          <a href="/user/home.mhtml">alex.kim@example.com</a>
        </span>
        <div class="main">
          <h2>Your Tabroom.com Account</h2>
          <h3>TOC 2026</h3>
        </div>
      </body></html>
    `;
    expect(parseTabroomProfileHtml(headerOnlyHtml)).toEqual({
      name: '',
      first: '',
      last: '',
      email: 'alex.kim@example.com',
    });
  });

  it('extracts an unambiguous display name from openCaselist /v1/tabroom/students while protecting coach accounts', () => {
    expect(parseCaselistStudentsName([{ id: 101, first: 'Alex', last: 'Kim' }])).toBe('Alex Kim');
    // Same student across two chapters/schools still resolves cleanly
    expect(
      parseCaselistStudentsName([
        { id: 101, first: 'Alex', last: 'Kim' },
        { id: 102, first: 'alex', last: 'kim' },
      ]),
    ).toBe('Alex Kim');
    // Multiple distinct students (e.g. coach account) returns empty instead of picking a random student
    expect(
      parseCaselistStudentsName([
        { id: 101, first: 'Alex', last: 'Kim' },
        { id: 102, first: 'Jane', last: 'Doe' },
      ]),
    ).toBe('');
    expect(parseCaselistStudentsName([])).toBe('');
  });

  it('submits Tabroom login salt/sha and fetches display name from profile.mhtml or /v1/tabroom/students on sign-in', async () => {
    let loginSaveBody = '';
    const fetchProfileFlow = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('api.opencaselist.com/v1/login')) {
        return mockResponse({ token: 'cl-tok-1', userId: 77 });
      }
      if (url.includes('/user/login/login.mhtml')) {
        return mockResponse(`
          <form action="/user/login/login_save.mhtml" method="post">
            <input type="hidden" name="salt" value="Salt123">
            <input type="hidden" name="sha" value="ShaHash456">
          </form>
        `);
      }
      if (url.includes('/user/login/login_save.mhtml')) {
        loginSaveBody = String(init?.body || '');
        return mockResponse('', {
          status: 302,
          headers: { 'set-cookie': 'TabroomToken=tab-tok-1; Path=/; Secure' },
        });
      }
      if (url.includes('/user/login/profile.mhtml')) {
        return mockResponse(`
          <form action="profile_save.mhtml" method="post">
            <input type="text" name="email" value="alex.kim@example.com">
            <input type="text" name="first" value="Alex">
            <input type="text" name="last" value="Kim">
          </form>
        `);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await loginTabroom(
      { email: 'alex.kim@example.com', password: 'secret' },
      { fetchImpl: fetchProfileFlow },
    );
    expect(res.name).toBe('Alex Kim');
    expect(res.tabroomCookies).toBe('TabroomToken=tab-tok-1');
    expect(loginSaveBody).toContain('salt=Salt123');
    expect(loginSaveBody).toContain('sha=ShaHash456');

    // Fallback to openCaselist /v1/tabroom/students when Tabroom cookie login yields no cookie
    const fetchApiFallback = vi.fn(async (url: string) => {
      if (url.includes('api.opencaselist.com/v1/login')) {
        return mockResponse({ token: 'cl-tok-2', userId: 88 });
      }
      if (url.includes('/user/login/')) {
        return mockResponse('', { status: 302 });
      }
      if (url.includes('api.opencaselist.com/v1/tabroom/students')) {
        return mockResponse([{ id: 88, first: 'Alex', last: 'Kim' }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const resFallback = await loginTabroom(
      { email: 'alex.kim@example.com', password: 'secret' },
      { fetchImpl: fetchApiFallback },
    );
    expect(resFallback.name).toBe('Alex Kim');
    expect(resFallback.tabroomCookies).toBe('');
  });
});

describe('openCaselist matching and report parsing (caselist.cjs)', () => {
  const teams = [
    {
      caselist: 'hspf26',
      school: 'Cranbrook',
      school_display_name: 'Cranbrook',
      name: 'FoZh',
      display_name: 'Cranbrook FoZh',
      debater1_first: 'Alex',
      debater1_last: 'Fong',
      debater2_first: 'Grace',
      debater2_last: 'Zhou',
    },
    {
      caselist: 'hspf26',
      school: 'MontgomeryBell',
      school_display_name: 'Montgomery Bell Academy',
      name: 'AB',
      display_name: 'Montgomery Bell AB',
      debater1_first: 'Sam',
      debater1_last: 'Adams',
      debater2_first: 'Ben',
      debater2_last: 'Brown',
    },
    {
      caselist: 'hspf26',
      school: 'ValleyDebateAcademy',
      school_display_name: 'Valley Debate Academy',
      name: 'KL',
      display_name: 'Valley Debate Academy KL',
      debater1_first: 'Mia',
      debater1_last: 'Kim',
      debater2_first: 'Leo',
      debater2_last: 'Lee',
    },
  ];

  it('parses opponents, matches Cranbrook FZ -> Cranbrook FoZh, matches acronyms, rejects single letters, and detects byes', () => {
    expect(parseOpponent('Cranbrook FZ')).toEqual({
      raw: 'Cranbrook FZ',
      school: 'Cranbrook',
      code: 'FZ',
      names: [],
      isBye: false,
    });
    expect(parseOpponent('BYE')).toEqual({
      raw: 'BYE',
      school: '',
      code: '',
      names: [],
      isBye: true,
    });

    expect(codeMatches('FZ', teams[0])).toBe(true);
    expect(codeMatches('ZF', teams[0])).toBe(true);
    expect(codeMatches('FoZh', teams[0])).toBe(true);
    // Single-letter code rejected against 2-person team
    expect(codeMatches('F', teams[0])).toBe(false);

    // Acronym matching & single-letter school rejection
    expect(schoolScore('MBA', 'Montgomery Bell Academy')).toBe(86);
    expect(schoolScore('VDA', 'Valley Debate Academy')).toBe(86);
    expect(schoolScore('M', 'Montgomery Bell Academy')).toBe(0);

    const cranbrookPick = pickTeam('Cranbrook FZ', teams);
    expect(cranbrookPick.best?.name).toBe('FoZh');
    expect(cranbrookPick.confidence).toBe('exact');

    const mbaPick = pickTeam('MBA AB', teams);
    expect(mbaPick.best?.school).toBe('MontgomeryBell');
    expect(mbaPick.confidence).toBe('exact');

    const vdaPick = pickTeam('VDA KL', teams);
    expect(vdaPick.best?.school).toBe('ValleyDebateAcademy');
    expect(vdaPick.confidence).toBe('exact');

    expect(pickTeam('BYE', teams)).toEqual({ best: null, candidates: [], confidence: 'none' });
  });

  it('parses openCaselist round reports for own/final speeches and W/L decisions', () => {
    expect(parseReport('1AC -- A, B\n2AR -- A\n[W]', 'Aff')).toEqual({
      own: ['A', 'B'],
      final: ['A'],
      result: 'W',
    });
    expect(parseReport('1NC -- Politics DA, Cap K\n2NR -- Cap K\n[WLL]', 'Neg')).toEqual({
      own: ['Politics DA', 'Cap K'],
      final: ['Cap K'],
      result: 'L',
    });
    expect(parseReport('1AC -- Warming (econ, ag), all\n[WWL]', 'A')).toEqual({
      own: ['Warming (econ, ag)'],
      final: [],
      result: 'W',
    });
  });
});

describe('openCaselist round & tournament ordering (caselist.cjs)', () => {
  it('orders tournaments canonically: special prefixes and 00--- before 01---, then 02---, 10---, and alphabetical names', () => {
    const input = [
      { round_id: 100, tournament: 'TOC', round: '1', updated_at: '2026-12-18T12:00:00Z' },
      { round_id: 99, tournament: '02---Mid America', round: '1', updated_at: '2026-12-18T11:00:00Z' },
      { round_id: 98, tournament: 'Berkeley', round: '1', updated_at: '2026-12-18T10:00:00Z' },
      { round_id: 1, tournament: '01---Season Opener', round: '1', updated_at: '2026-09-01T10:00:00Z' },
      { round_id: 2, tournament: '00---Overview', round: 'All', updated_at: '2026-08-20T10:00:00Z' },
      { round_id: 3, tournament: '---Read First', round: 'All', updated_at: '2026-08-15T10:00:00Z' },
      { round_id: 4, tournament: '!Important', round: 'All', updated_at: '2026-08-10T10:00:00Z' },
      { round_id: 5, tournament: '_Pre-Season', round: 'All', updated_at: '2026-08-05T10:00:00Z' },
      { round_id: 6, tournament: '000---Info', round: 'All', updated_at: '2026-08-01T10:00:00Z' },
      { round_id: 7, tournament: '10---Harvard', round: '1', updated_at: '2026-11-01T10:00:00Z' },
      { round_id: 8, tournament: '09---Stanford', round: '1', updated_at: '2026-10-15T10:00:00Z' },
      { round_id: 9, tournament: '', round: 'All', updated_at: '2026-08-01T00:00:00Z' },
    ];

    const snapshot = input.map((r) => r.tournament);
    const sorted = sortCaselistRounds(input);

    // Does not mutate caller array
    expect(input.map((r) => r.tournament)).toEqual(snapshot);

    const names = sorted.map((r: { tournament: string }) => r.tournament);
    expect(names).toEqual([
      '',
      '_Pre-Season',
      '---Read First',
      '!Important',
      '00---Overview',
      '000---Info',
      '01---Season Opener',
      '02---Mid America',
      '09---Stanford',
      '10---Harvard',
      'Berkeley',
      'TOC',
    ]);

    // Explicitly verify key invariants: anything before 01--- is earlier, 02--- is after 01---
    expect(names.indexOf('---Read First')).toBeLessThan(names.indexOf('01---Season Opener'));
    expect(names.indexOf('!Important')).toBeLessThan(names.indexOf('01---Season Opener'));
    expect(names.indexOf('_Pre-Season')).toBeLessThan(names.indexOf('01---Season Opener'));
    expect(names.indexOf('00---Overview')).toBeLessThan(names.indexOf('01---Season Opener'));
    expect(names.indexOf('01---Season Opener')).toBeLessThan(names.indexOf('02---Mid America'));
    expect(names.indexOf('02---Mid America')).toBeLessThan(names.indexOf('Berkeley'));
  });

  it('groups tournaments case-insensitively like MySQL collation so mixed-case entries stay sorted by round', () => {
    const sorted = sortCaselistRounds([
      { tournament: '02---mid america', round: 'Doubles' },
      { tournament: '02---Mid America', round: '6' },
      { tournament: '02---MID AMERICA', round: '4' },
      { tournament: '02---Mid America', round: 'Triples' },
      { tournament: '02---mid america', round: '5' },
    ]);

    expect(sorted.map((r: { round: string }) => r.round)).toEqual([
      '4',
      '5',
      '6',
      'Triples',
      'Doubles',
    ]);
  });

  it('orders prelims numerically, elim rounds in full progression, and byes/special labels matching openCaselist SQL', () => {
    const rounds = [
      { tournament: '02---Mid America', round: 'Runoff 10' },
      { tournament: '02---Mid America', round: 'Finals' },
      { tournament: '02---Mid America', round: 'Runoff 2' },
      { tournament: '02---Mid America', round: 'All' },
      { tournament: '02---Mid America', round: 'Semis' },
      { tournament: '02---Mid America', round: 'Quarters' },
      { tournament: '02---Mid America', round: '10' },
      { tournament: '02---Mid America', round: 'Octas' },
      { tournament: '02---Mid America', round: 'Bye' },
      { tournament: '02---Mid America', round: 'Doubles' },
      { tournament: '02---Mid America', round: 'Runoff 1' },
      { tournament: '02---Mid America', round: 'Triples', opponent: 'Bye', judge: 'Bye', report: 'Bye' },
      { tournament: '02---Mid America', round: 'Quads' },
      { tournament: '02---Mid America', round: '6' },
      { tournament: '02---Mid America', round: '2' },
      { tournament: '02---Mid America', round: 'Play-in' },
      { tournament: '02---Mid America', round: '1' },
      { tournament: '02---Mid America', round: '9' },
    ];

    const sorted = sortCaselistRounds(rounds);
    expect(sorted.map((r: { round: string }) => r.round)).toEqual([
      '1',
      '2',
      '6',
      '9',
      '10',
      'Quads',
      'Triples',
      'Doubles',
      'Octas',
      'Quarters',
      'Semis',
      'Finals',
      'All',
      'Bye',
      'Play-in',
      'Runoff 1',
      'Runoff 2',
      'Runoff 10',
    ]);
  });

  it('handles prefixed prelim labels and elim abbreviations/compound names accurately', () => {
    const prelimVariants = sortCaselistRounds([
      { tournament: 'T', round: 'Round #10' },
      { tournament: 'T', round: 'Rd. 2' },
      { tournament: 'T', round: 'R-5' },
      { tournament: 'T', round: 'Rd 1' },
      { tournament: 'T', round: '1' },
      { tournament: 'T', round: 'Round 3' },
      { tournament: 'T', round: 'R4' },
    ]);
    expect(prelimVariants.map((r: { round: string }) => r.round)).toEqual([
      '1',
      'Rd 1',
      'Rd. 2',
      'Round 3',
      'R4',
      'R-5',
      'Round #10',
    ]);

    // Compound elim names like "Double Octas" and "Octafinals" must match their true stage, not a later substring
    const elimVariants = sortCaselistRounds([
      { tournament: 'T', round: 'F' },
      { tournament: 'T', round: 'SF' },
      { tournament: 'T', round: 'Quarterfinals' },
      { tournament: 'T', round: 'QF' },
      { tournament: 'T', round: 'Octafinals' },
      { tournament: 'T', round: 'OF' },
      { tournament: 'T', round: 'Double Octas' },
      { tournament: 'T', round: 'DO' },
      { tournament: 'T', round: 'Dbl' },
      { tournament: 'T', round: 'Triple Octas' },
      { tournament: 'T', round: 'Quadoctas' },
      { tournament: 'T', round: 'Qtr' },
      { tournament: 'T', round: 'Semifinals' },
    ]);

    const idx = (label: string) =>
      elimVariants.findIndex((r: { round: string }) => r.round === label);
    expect(idx('Quadoctas')).toBeLessThan(idx('Triple Octas'));
    expect(idx('Triple Octas')).toBeLessThan(idx('Double Octas'));
    expect(idx('Double Octas')).toBeLessThan(idx('Octafinals'));
    expect(idx('DO')).toBeLessThan(idx('OF'));
    expect(idx('Dbl')).toBeLessThan(idx('OF'));
    expect(idx('Octafinals')).toBeLessThan(idx('Quarterfinals'));
    expect(idx('OF')).toBeLessThan(idx('QF'));
    expect(idx('Quarterfinals')).toBeLessThan(idx('Semifinals'));
    expect(idx('Qtr')).toBeLessThan(idx('SF'));
    expect(idx('QF')).toBeLessThan(idx('SF'));
    expect(idx('Semifinals')).toBeLessThan(idx('F'));
    expect(idx('SF')).toBeLessThan(idx('F'));
  });

  it('preserves stable order on identical tournament + round ties and handles empty/invalid inputs', () => {
    const ties = [
      { id: 'first', tournament: '01---Opener', round: 'All', side: 'A' },
      { id: 'second', tournament: '01---Opener', round: 'All', side: 'N' },
      { id: 'third', tournament: '01---Opener', round: 'All', side: 'A' },
    ];
    expect(compareCaselistRounds(ties[0], ties[1])).toBe(0);
    expect(sortCaselistRounds(ties).map((r: { id: string }) => r.id)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(sortCaselistRounds(null)).toEqual([]);
  });

  it('returns team rounds from getTeam and falcon:debate-team IPC in openCaselist order regardless of updated_at or round_id', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    await store.setAuth({ email: 'a@b.com', caselistToken: 'tok' });

    const apiRounds = [
      // Deliberately scrambled + newest updated_at on 02---Mid America Doubles
      {
        round_id: 205,
        tournament: '02---Mid America',
        round: 'Doubles',
        side: 'N',
        opponent: 'Marist MS',
        updated_at: '2026-12-18T17:50:00Z',
        report: '1NC -- DA Econ\n2NR -- DA Econ\n[L]',
      },
      {
        round_id: 204,
        tournament: '02---Mid America',
        round: 'Triples',
        side: 'N',
        opponent: 'Bye',
        judge: 'Bye',
        updated_at: '2026-12-18T17:40:00Z',
        report: 'Bye',
      },
      {
        round_id: 203,
        tournament: '02---Mid America',
        round: '6',
        side: 'A',
        opponent: 'Hunter CD',
        updated_at: '2026-12-18T17:30:00Z',
        report: '1AC -- NEW Efficiency\n[W]',
      },
      {
        round_id: 202,
        tournament: '02---Mid America',
        round: '5',
        side: 'N',
        opponent: 'Eden Prairie VD',
        updated_at: '2026-12-18T17:20:00Z',
        report: '1NC -- DA Econ\n[L]',
      },
      {
        round_id: 201,
        tournament: '02---Mid America',
        round: '4',
        side: 'N',
        opponent: 'Marist MS',
        updated_at: '2026-12-18T17:10:00Z',
        report: '1NC -- DA Econ\n[W]',
      },
      {
        round_id: 102,
        tournament: '01---Season Opener',
        round: 'Octas',
        side: 'A',
        updated_at: '2026-09-12T15:00:00Z',
        report: '',
      },
      {
        round_id: 101,
        tournament: '01---Season Opener',
        round: '1',
        side: 'A',
        updated_at: '2026-09-12T10:00:00Z',
        report: '',
      },
      {
        round_id: 50,
        tournament: '00---Pre-Season',
        round: 'All',
        side: 'A',
        updated_at: '2026-09-01T08:00:00Z',
        report: '',
      },
    ];

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/teams/ErCh/rounds')) return mockResponse(apiRounds);
      if (url.endsWith('/teams/ErCh/cites')) return mockResponse([]);
      throw new Error(`Unexpected URL: ${url}`);
    });

    const teamRes = await getTeam('tok', 'hspf26', 'HoraceMann', 'ErCh', { store, fetchImpl });
    expect(
      teamRes.rounds.map((r: { tournament: string; round: string }) => `${r.tournament} · ${r.round}`),
    ).toEqual([
      '00---Pre-Season · All',
      '01---Season Opener · 1',
      '01---Season Opener · Octas',
      '02---Mid America · 4',
      '02---Mid America · 5',
      '02---Mid America · 6',
      '02---Mid America · Triples',
      '02---Mid America · Doubles',
    ]);

    // Verify IPC handler preserves the exact order too
    const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    registerDebateIpc(
      {
        handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => {
          handlers.set(ch, fn);
        },
      },
      { userDataDir: dir, fetchImpl, safeStorage: makeMockSafeStorage() },
    );
    const ipcRes = (await handlers.get('falcon:debate-team')!(
      {},
      { caselist: 'hspf26', school: 'HoraceMann', team: 'ErCh' },
    )) as { ok: boolean; rounds: Array<{ tournament: string; round: string }> };
    expect(ipcRes.ok).toBe(true);
    expect(ipcRes.rounds.map((r) => `${r.tournament} · ${r.round}`)).toEqual([
      '00---Pre-Season · All',
      '01---Season Opener · 1',
      '01---Season Opener · Octas',
      '02---Mid America · 4',
      '02---Mid America · 5',
      '02---Mid America · 6',
      '02---Mid America · Triples',
      '02---Mid America · Doubles',
    ]);
  });
});

describe('rate-limit-proof search and upload (caselist.cjs)', () => {
  it('makes zero /v1/search calls during searchTeamsZeroQuota and scoutOpponent', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    const calledUrls: string[] = [];

    const fetchImpl = vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.endsWith('/caselists/hspf26/schools')) {
        return mockResponse([{ name: 'Cranbrook', display_name: 'Cranbrook' }]);
      }
      if (url.endsWith('/caselists/hspf26/schools/Cranbrook/teams')) {
        return mockResponse([
          {
            name: 'FoZh',
            display_name: 'Cranbrook FoZh',
            debater1_first: 'Alex',
            debater1_last: 'Fong',
            debater2_first: 'Grace',
            debater2_last: 'Zhou',
          },
        ]);
      }
      if (url.endsWith('/teams/FoZh/rounds')) {
        return mockResponse([
          { round_id: 1, tournament: 'TOC 2026', round: '4', side: 'A', report: '1AC -- Warming\n[W]' },
        ]);
      }
      if (url.endsWith('/teams/FoZh/cites')) {
        return mockResponse([{ cite_id: 10, title: 'Warming Cite', cites: 'Smith 24' }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const teamRes = await searchTeamsZeroQuota('tok', 'hspf26', 'Cranbrook FZ', { store, fetchImpl });
    expect(teamRes.zeroQuota).toBe(true);
    expect(teamRes.teams[0].name).toBe('FoZh');

    const scoutRes = await scoutOpponent(
      'tok',
      { caselist: 'hspf26', opponent: 'Cranbrook FZ', includeTeam: true },
      { store, fetchImpl },
    );
    expect(scoutRes.zeroQuota).toBe(true);
    expect(scoutRes.confidence).toBe('exact');
    expect(scoutRes.best?.name).toBe('FoZh');
    expect(scoutRes.team?.rounds).toHaveLength(1);

    expect(calledUrls.some((u) => u.includes('/search'))).toBe(false);
  });

  it('uses multi-shard OR in 1 call, normalizes download_path with source live, and serves repeats from 30m disk cache', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    const fetchImpl = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe('/v1/search');
      expect(parsed.searchParams.get('q')).toBe('"carbon tax"');
      expect(parsed.searchParams.get('shard')).toBe('(hspf25 OR hspf26)');
      return mockResponse(
        [
          {
            type: 'file',
            download_path: 'hspf26/Cranbrook/FoZh/CarbonTax.docx',
            school: 'Cranbrook',
            team: 'FoZh',
            title: 'Carbon Tax Aff',
            snippet: '<b>carbon tax</b> cuts emissions',
          },
        ],
        {
          headers: {
            'x-ratelimit-limit': '4',
            'x-ratelimit-remaining': '3',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
          },
        },
      );
    });

    const first = await searchWiki(
      'tok',
      { query: 'carbon tax', caselists: ['hspf26', 'hspf25'], includeLocal: false },
      { store, fetchImpl },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(first.fromCache).toBe(false);
    expect(first.hits).toHaveLength(1);
    expect(first.hits[0]).toEqual(
      expect.objectContaining({
        source: 'live',
        path: 'hspf26/Cranbrook/FoZh/CarbonTax.docx',
        caselist: 'hspf26',
        title: 'Carbon Tax Aff',
        snippet: 'carbon tax cuts emissions',
      }),
    );

    // Repeat query hits disk cache with 0 extra fetch calls
    const second = await searchWiki(
      'tok',
      { query: 'carbon tax', caselists: ['hspf25', 'hspf26'], includeLocal: false },
      { store, fetchImpl },
    );
    expect(second.fromCache).toBe(true);
    expect(second.hits).toEqual(first.hits);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('splits a multi-shard group when >= 100 rows are returned', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    const shardsSeen: string[] = [];
    const statuses: string[] = [];

    const fetchImpl = vi.fn(async (url: string) => {
      const shard = new URL(url).searchParams.get('shard') ?? '';
      shardsSeen.push(shard);
      if (shard === '(hspf25 OR hspf26)') {
        const hundred = Array.from({ length: 100 }, (_, i) => ({
          type: 'file',
          download_path: `hspf26/School/Team/File${i}.docx`,
          title: `File ${i}`,
        }));
        return mockResponse(hundred);
      }
      if (shard === 'hspf25') {
        return mockResponse([
          { type: 'file', download_path: 'hspf25/A/AB/One.docx', title: 'One' },
          { type: 'file', download_path: 'hspf25/A/AB/Shared.docx', title: 'Shared' },
        ]);
      }
      if (shard === 'hspf26') {
        return mockResponse([
          { type: 'file', download_path: 'hspf26/B/CD/Two.docx', title: 'Two' },
          { type: 'file', download_path: 'hspf25/A/AB/Shared.docx', title: 'Shared' },
        ]);
      }
      throw new Error(`Unexpected shard: ${shard}`);
    });

    const res = await searchWiki(
      'tok',
      {
        query: 'warming',
        caselists: ['hspf26', 'hspf25'],
        includeLocal: false,
        onProgress: (p: { status: string }) => statuses.push(p.status),
      },
      { store, fetchImpl },
    );

    expect(shardsSeen).toEqual(['(hspf25 OR hspf26)', 'hspf25', 'hspf26']);
    expect(statuses).toContain('splitting');
    expect(res.full).toBe(true);
    expect(res.capped).toBe(false);
    expect(res.hits.map((h: { path: string }) => h.path)).toEqual([
      'hspf25/A/AB/One.docx',
      'hspf25/A/AB/Shared.docx',
      'hspf26/B/CD/Two.docx',
    ]);
  });

  it('tracks x-ratelimit-remaining and x-ratelimit-reset headers and waits before next search', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    const progressEvents: Array<{ status: string; waitingMs?: number }> = [];

    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call++;
      if (call === 1) {
        return mockResponse(
          [{ type: 'file', download_path: 'hspf26/A/AB/First.docx', title: 'First' }],
          {
            headers: {
              'x-ratelimit-limit': '4',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Date.now() + 250),
            },
          },
        );
      }
      return mockResponse(
        [{ type: 'file', download_path: 'hspf26/A/AB/Second.docx', title: 'Second' }],
        {
          headers: {
            'x-ratelimit-limit': '4',
            'x-ratelimit-remaining': '3',
            'x-ratelimit-reset': String(Date.now() + 60_000),
          },
        },
      );
    });

    await searchWiki('tok', { query: 'first', caselists: ['hspf26'], includeLocal: false }, { store, fetchImpl });
    const rlAfterFirst = getRateLimitStatus();
    expect(rlAfterFirst.search.remaining).toBe(0);
    expect(rlAfterFirst.search.waitMs).toBeGreaterThan(0);

    await searchWiki(
      'tok',
      {
        query: 'second',
        caselists: ['hspf26'],
        includeLocal: false,
        onProgress: (p: { status: string; waitingMs?: number }) => progressEvents.push(p),
      },
      { store, fetchImpl },
    );
    expect(progressEvents.some((e) => e.status === 'waiting' && (e.waitingMs ?? 0) > 0)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('syncs multiple circuits, parses OpenEv camps/tags, humanizes filenames, enriches recent teams, and skips when fresh', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    const calledUrls: string[] = [];

    const fetchImpl = vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.endsWith('/caselists/hspf26/recent')) {
        return mockResponse([
          {
            round_id: 501,
            tournament: 'TOC 2026',
            round: '4',
            side: 'A',
            opponent: 'Horace Mann ErCh',
            school_name: 'Cranbrook',
            school_display_name: 'Cranbrook',
            team_name: 'FoZh',
            team_display_name: 'Cranbrook FoZh',
            opensource: 'hspf26/Cranbrook/FoZh/Cranbrook-FoZh-Aff-CarbonTax-TOC.docx',
            updated_at: '2026-12-18T12:00:00Z',
          },
        ]);
      }
      if (url.endsWith('/caselists/hsld26/recent')) {
        return mockResponse([]);
      }
      if (url.endsWith('/openev')) {
        return mockResponse([
          {
            openev_id: 88,
            name: 'Politics Elections DA',
            camp: 'UM7',
            lab: 'Lab A',
            year: 2026,
            tags: '{"da":true,"pol":true,"aff":false}',
            path: 'openev/2026/UM7/Politics_Elections_DA.docx',
            updated_at: '2026-08-01T00:00:00Z',
          },
        ]);
      }
      if (url.endsWith('/caselists/hspf26/schools/Cranbrook/teams/FoZh/rounds')) {
        return mockResponse([
          {
            round_id: 501,
            tournament: 'TOC 2026',
            round: '4',
            side: 'A',
            opponent: 'Horace Mann ErCh',
            judge: 'Anthony Trufanov',
            report: '1AC -- Carbon Tax Advantage, Grid Resilience\n2AR -- Carbon Tax Advantage\n[W]',
            opensource: 'hspf26/Cranbrook/FoZh/Cranbrook-FoZh-Aff-CarbonTax-TOC.docx',
            updated_at: '2026-12-18T12:00:00Z',
          },
        ]);
      }
      if (url.endsWith('/caselists/hspf26/schools/Cranbrook/teams/FoZh/cites')) {
        return mockResponse([
          {
            cite_id: 901,
            round_id: 501,
            title: 'Grid Resilience Impact',
            cites: 'Nordhaus 25 — decarbonization prevents tipping points',
            side: 'A',
            tournament: 'TOC 2026',
            round: '4',
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const first = await syncRecentAndOpenEv(
      'tok',
      { caselists: ['hspf26', 'hsld26', 'openev'], ifStale: true },
      { store, fetchImpl },
    );
    expect(first.skipped).toBe(false);
    expect(first.recentCount).toBe(1);
    expect(first.openevCount).toBe(1);
    expect(first.enrichedTeams).toBe(1);
    // 1 OpenEv + 1 deduplicated round (upgraded in place from /recent by getTeam) + 1 cite = 3 total
    expect(first.totalIndexed).toBe(3);
    expect(calledUrls.some((u) => u.includes('/search'))).toBe(false);

    // OpenEv JSON tags and camp codes are expanded into readable text, never raw JSON
    expect(parseOpenEvTags('{"da":true,"pol":true,"aff":false}')).toEqual(['Disadvantages', 'Politics']);
    expect(humanizeFilename('hspf26/Cranbrook/FoZh/Cranbrook-FoZh-Aff-CarbonTax.docx')).toBe(
      'Cranbrook Fo Zh Aff Carbon Tax',
    );
    const openEvHits = await store.searchLocalIndex({ query: 'Michigan Disadvantages', caselists: ['openev'] });
    expect(openEvHits.hits).toHaveLength(1);
    expect(openEvHits.hits[0].snippet).toContain('Michigan');
    expect(openEvHits.hits[0].snippet).toContain('Disadvantages');
    expect(openEvHits.hits[0].snippet).not.toContain('{"da"');

    // Enriched round report and cites are searchable locally without hitting /v1/search
    const citeHits = await store.searchLocalIndex({ query: 'Nordhaus tipping', caselists: ['hspf26'] });
    expect(citeHits.hits).toHaveLength(1);
    expect(citeHits.hits[0].title).toBe('Grid Resilience Impact');

    const roundHits = await store.searchLocalIndex({ query: 'Grid Resilience', caselists: ['hspf26'] });
    expect(roundHits.hits.length).toBeGreaterThanOrEqual(2); // both enriched round + cite

    // Subsequent stale-check sync skips all network calls while fresh
    const callsBeforeSkip = fetchImpl.mock.calls.length;
    const skipped = await syncRecentAndOpenEv(
      'tok',
      { caselists: ['hspf26', 'hsld26', 'openev'], ifStale: true },
      { store, fetchImpl },
    );
    expect(skipped.skipped).toBe(true);
    expect(skipped.totalIndexed).toBe(3);
    expect(fetchImpl.mock.calls.length).toBe(callsBeforeSkip);

    // Force re-syncing /recent does NOT downgrade enriched round snippet back to sparse stub
    await syncRecentAndOpenEv(
      'tok',
      { caselists: ['hspf26'], enrichTeams: false, force: true },
      { store, fetchImpl },
    );
    const afterRecent = await store.searchLocalIndex({ query: 'Carbon Tax Advantage', caselists: ['hspf26'] });
    expect(afterRecent.hits).toHaveLength(1);
    expect(afterRecent.hits[0].kind).toBe('round');
    expect(afterRecent.hits[0].snippet).toContain('Carbon Tax Advantage');
  });

  it('reuses full superset cache for narrower circuit scopes, maps openev shard, persists live hits locally, and sanitizes queries', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });

    expect(formatSearchQuery('US-China? trade + tariffs!')).toBe('"US-China trade tariffs"');
    expect(formatSearchQuery('warming')).toBe('warming');

    const shardsRequested: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      shardsRequested.push(parsed.searchParams.get('shard') ?? '');
      return mockResponse([
        {
          type: 'file',
          caselist: 'hspf26',
          school: 'Cranbrook',
          team: 'FoZh',
          team_display_name: 'Cranbrook FoZh',
          download_path: 'hspf26/Cranbrook/FoZh/NuclearDet.docx',
          title: 'Nuclear Deterrence Aff',
          snippet: '<b>nuclear</b> stability prevents escalation',
        },
        {
          type: 'team',
          caselist: 'hsld26',
          school: 'Greenhill',
          team: 'XY',
          team_display_name: 'Greenhill XY',
          path: 'hsld26/Greenhill/XY',
        },
        {
          type: 'file',
          shard: 'openev-2026',
          year: 2026,
          download_path: 'openev/2026/DDI/Nuclear_DA.docx',
          title: 'Nuclear DA',
          snippet: '<b>nuclear</b> war impact file',
        },
      ]);
    });

    const wide = await searchWiki(
      'tok',
      { query: 'nuclear', caselists: ['hspf26', 'hsld26', 'openev'], includeLocal: false },
      { store, fetchImpl },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(shardsRequested[0]).toMatch(/^\(hsld26 OR hspf26 OR openev-\d{4}\)$/);
    expect(wide.hits.find((h: { type: string }) => h.type === 'team')).toEqual(
      expect.objectContaining({ type: 'team', caselist: 'hsld26', school: 'Greenhill', team: 'XY', path: null }),
    );
    expect(wide.hits.find((h: { caselist: string }) => h.caselist === 'openev')).toEqual(
      expect.objectContaining({ type: 'openev', caselist: 'openev', title: 'Nuclear DA' }),
    );

    // Narrowing to a subset of circuits reuses the full superset cache with 0 network calls
    const pfSubset = await searchWiki(
      'tok',
      { query: 'nuclear', caselists: ['hspf26'], includeLocal: false },
      { store, fetchImpl },
    );
    expect(pfSubset.fromCache).toBe(true);
    expect(pfSubset.hits.map((h: { caselist: string }) => h.caselist)).toEqual(['hspf26']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const openEvSubset = await searchWiki(
      'tok',
      { query: 'nuclear', caselists: ['openev'], includeLocal: false },
      { store, fetchImpl },
    );
    expect(openEvSubset.fromCache).toBe(true);
    expect(openEvSubset.hits.map((h: { caselist: string }) => h.caselist)).toEqual(['openev']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Live hits were persisted into the local index for instant future lookups
    const localAfter = await store.searchLocalIndex({ query: 'stability escalation', caselists: ['hspf26'] });
    expect(localAfter.hits).toHaveLength(1);
    expect(localAfter.hits[0].path).toBe('hspf26/Cranbrook/FoZh/NuclearDet.docx');
  });

  it('deduplicates concurrent identical searches, respects server limits > 4, and degrades gracefully on persistent 429', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });

    // Missing rate-limit headers must not clobber remaining to 0 (Number(null) === 0 bug)
    updateRateLimitFromHeaders('api', new Headers());
    expect(getRateLimitStatus().api.remaining).toBe(1500);
    updateRateLimitFromHeaders('search', new Headers());
    expect(getRateLimitStatus().search.remaining).toBe(4);

    // Respect higher server-advertised x-ratelimit-limit without hard-clamping to 4
    updateRateLimitFromHeaders('search', new Headers({
      'x-ratelimit-limit': '10',
      'x-ratelimit-remaining': '9',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
    }));
    expect(getRateLimitStatus().search.limit).toBe(10);
    expect(getRateLimitStatus().search.remaining).toBe(9);
    resetRateLimiter();

    // Concurrent identical searchWiki calls coalesce into a single /v1/search request
    let resolveReq!: () => void;
    const gate = new Promise<void>((r) => { resolveReq = r; });
    const sharedFetch = vi.fn(async () => {
      await gate;
      return mockResponse([{ type: 'file', download_path: 'hspf26/A/AB/Coalesced.docx', title: 'Coalesced' }]);
    });
    const p1 = searchWiki('tok', { query: 'coalesce', caselists: ['hspf26'], includeLocal: false }, { store, fetchImpl: sharedFetch });
    const p2 = searchWiki('tok', { query: 'coalesce', caselists: ['hspf26'], includeLocal: false }, { store, fetchImpl: sharedFetch });
    resolveReq();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sharedFetch).toHaveBeenCalledTimes(1);
    expect(r1.hits).toEqual(r2.hits);

    // Persistent 429 preserves instant local hits instead of throwing them away
    resetRateLimiter();
    await store.upsertLocalEntries([
      {
        id: 'openev:77',
        kind: 'openev',
        caselist: 'openev',
        title: 'AI Governance Aff',
        snippet: 'Dartmouth DDI · Affirmatives · 2026',
        path: 'openev/2026/DDI/AI_Gov.docx',
      },
    ]);
    const always429 = vi.fn(async () =>
      mockResponse({ message: 'Too many requests' }, {
        status: 429,
        headers: { 'retry-after': '0.02', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Date.now() + 20) },
      }),
    );
    const degraded = await searchWiki(
      'tok',
      { query: 'AI Governance', caselists: ['openev'], includeLocal: true },
      { store, fetchImpl: always429 },
    );
    expect(degraded.rateLimited).toBe(true);
    expect(degraded.localHits).toHaveLength(1);
    expect(degraded.localHits[0].title).toBe('AI Governance Aff');
  });

  it('uploads JSON payload with base64 opensource and redirect: manual, and handles >10MB, 302, and 400 errors', async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      captured.push({ url, init });
      return mockResponse({ ok: true }, { status: 201 });
    });

    const bytes = new Uint8Array([80, 75, 3, 4]);
    const okRes = await uploadRound(
      'tok',
      {
        caselist: 'hspf26',
        school: 'Cranbrook',
        team: 'FoZh',
        tournament: 'TOC 2026',
        round: '4',
        side: 'Aff',
        opponent: 'Horace Mann ErCh',
        judge: 'Anthony Trufanov',
        report: '1AC -- Warming',
        filename: 'nested/dir/Rd 4 Aff.docx',
        data: bytes,
      },
      { fetchImpl },
    );

    expect(okRes).toEqual({
      ok: true,
      filename: 'Cranbrook-FoZh-Pro-TOC-2026-Round-4.docx',
      teamUrl: 'https://opencaselist.com/hspf26/Cranbrook/FoZh',
    });
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe(
      'https://api.opencaselist.com/v1/caselists/hspf26/schools/Cranbrook/teams/FoZh/rounds',
    );
    expect(captured[0].init.method).toBe('POST');
    expect(captured[0].init.redirect).toBe('manual');
    expect(JSON.parse(String(captured[0].init.body))).toEqual({
      tournament: 'TOC 2026',
      side: 'A',
      round: '4',
      opponent: 'Horace Mann ErCh',
      judge: 'Anthony Trufanov',
      report: '1AC -- Warming',
      opensource: Buffer.from(bytes).toString('base64'),
      filename: 'Cranbrook-FoZh-Pro-TOC-2026-Round-4.docx',
    });

    // Formats Policy/LD elim rounds, All rounds, explicit event overrides, and preserves allowed extensions
    expect(
      formatCaselistFilename({
        caselist: 'hspolicy26',
        school: 'HoraceMann',
        team: 'ErCh',
        side: 'Neg',
        tournament: 'Harvard / MIT',
        round: 'Octas',
        filename: 'Cutting Board.docx',
      }),
    ).toBe('HoraceMann-ErCh-Neg-Harvard-MIT-Octas.docx');
    expect(
      formatCaselistFilename({
        caselist: 'custom26',
        event: 'pf',
        school: 'Lexington',
        team: 'AB',
        side: 'N',
        tournament: 'All Tournaments',
        round: 'All',
        filename: 'speech.pdf',
      }),
    ).toBe('Lexington-AB-Con-All-Tournaments-All-Rounds.pdf');
    expect(
      formatCaselistFilename({
        caselist: 'hsld26',
        school: 'Greenhill',
        team: 'XY',
        side: 'A',
        tournament: 'Glenbrooks',
        round: '2',
        filename: 'bad.exe',
      }),
    ).toBe('Greenhill-XY-Aff-Glenbrooks-Round-2.docx');

    // Explicit event='cx' overrides caselist name and uses Aff/Neg in uploadRound
    const policyRes = await uploadRound(
      'tok',
      {
        caselist: 'hspolicy26',
        event: 'cx',
        school: 'HoraceMann',
        team: 'ErCh',
        tournament: 'Glenbrooks',
        round: 'Octas',
        side: 'Neg',
        filename: 'Cutting Board.docx',
        data: bytes,
      },
      { fetchImpl },
    );
    expect(policyRes.filename).toBe('HoraceMann-ErCh-Neg-Glenbrooks-Octas.docx');
    expect(JSON.parse(String(captured[1].init.body)).filename).toBe(
      'HoraceMann-ErCh-Neg-Glenbrooks-Octas.docx',
    );

    // Rejects >10MB before issuing any network request
    const tooBigFetch = vi.fn();
    await expect(
      uploadRound(
        'tok',
        {
          caselist: 'hspf26',
          school: 'Cranbrook',
          team: 'FoZh',
          tournament: 'TOC 2026',
          round: '4',
          side: 'Aff',
          filename: 'huge.docx',
          data: new Uint8Array(MAX_UPLOAD_BYTES + 1),
        },
        { fetchImpl: tooBigFetch },
      ),
    ).rejects.toThrow('file_too_large');
    expect(tooBigFetch).not.toHaveBeenCalled();

    // Treats 302 redirect as upload_unknown
    await expect(
      uploadRound(
        'tok',
        {
          caselist: 'hspf26',
          school: 'Cranbrook',
          team: 'FoZh',
          tournament: 'TOC 2026',
          round: '4',
          side: 'Aff',
        },
        { fetchImpl: vi.fn(async () => mockResponse('', { status: 302, headers: { location: '/login' } })) },
      ),
    ).rejects.toThrow('upload_unknown');

    // Maps 400 JSON message to caselist_rejected:...
    await expect(
      uploadRound(
        'tok',
        {
          caselist: 'hspf26',
          school: 'Cranbrook',
          team: 'FoZh',
          tournament: 'TOC 2026',
          round: '4',
          side: 'Aff',
        },
        {
          fetchImpl: vi.fn(async () =>
            mockResponse({ message: 'Duplicate round entry' }, { status: 400 }),
          ),
        },
      ),
    ).rejects.toThrow('caselist_rejected:Duplicate round entry');
  });
});

describe('debate IPC registration and error formatting (ipc.cjs)', () => {
  it('formats known errors, sanitizes auth status, and enforces auth on IPC channels', async () => {
    const rateErr = Object.assign(new Error('rate_limited'), { waitMs: 12_000 });
    expect(formatError(rateErr)).toEqual({
      ok: false,
      error: 'rate_limited',
      message: 'rate_limited',
      waitMs: 12_000,
    });
    expect(formatError(new Error('caselist_rejected:Bad side')).error).toBe(
      'caselist_rejected:Bad side',
    );
    expect(formatError(new Error('unexpected boom')).error).toBe('request_failed');

    const status = toAuthStatus({
      email: 'a@b.com',
      name: 'Alice',
      userId: 7,
      caselistToken: 'secret-token',
      tabroomCookies: 'TabroomToken=xyz',
    });
    expect(status).toEqual({
      loggedIn: true,
      email: 'a@b.com',
      name: 'Alice',
      userId: 7,
      expires: null,
      hasTabroomCookies: true,
      hasCaselistToken: true,
    });
    expect('caselistToken' in status).toBe(false);
    expect('tabroomCookies' in status).toBe(false);

    const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    const ipcMain = {
      handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => {
        handlers.set(ch, fn);
      },
    };
    const dir = makeTempDir();
    registerDebateIpc(ipcMain, { userDataDir: dir });

    expect(await handlers.get('falcon:debate-auth-status')!({}, {})).toEqual(
      expect.objectContaining({ ok: true, loggedIn: false }),
    );
    expect(await handlers.get('falcon:debate-caselists')!({}, {})).toEqual(
      expect.objectContaining({ ok: false, error: 'not_logged_in' }),
    );
  });

  it('uses a non-persistent Tabroom session partition so Chromium never prompts macOS Keychain', () => {
    expect(TABROOM_PARTITION).toBe('falcon-tabroom');
    expect(TABROOM_PARTITION.startsWith('persist:')).toBe(false);
  });

  it('stores macOS debate auth in a hardened local AES-256-GCM vault without touching safeStorage', async () => {
    const dir = makeTempDir();
    const machineA = () => 'darwin:53DC5032-1BB0-5C57-BC51-464CEA3F5902:501:alice';
    const machineB = () => 'darwin:99999999-AAAA-BBBB-CCCC-DDDDDDDDDDDD:501:alice';
    const otherUser = () => 'darwin:53DC5032-1BB0-5C57-BC51-464CEA3F5902:502:guest';
    const baseSs = makeMockSafeStorage();
    const ss = {
      isEncryptionAvailable: vi.fn(baseSs.isEncryptionAvailable),
      encryptString: vi.fn(baseSs.encryptString),
      decryptString: vi.fn(baseSs.decryptString),
    };

    const store = createDebateStore(dir, { safeStorage: ss, localKey: machineA });
    await store.setAuth({
      email: 'debater@example.com',
      name: 'Jane Doe',
      userId: 42,
      caselistToken: 'secret-jwt-token-123',
      tabroomCookies: 'TabroomToken=super-secret-cookie',
    });

    const authFile = path.join(dir, 'debate-auth.json');
    const vaultDir = path.join(dir, 'debate-secrets');
    const vaultKeyFile = path.join(vaultDir, '.vault-key');
    const raw1 = fs.readFileSync(authFile, 'utf8');
    const onDisk1 = JSON.parse(raw1);

    expect(onDisk1.caselistToken).toMatch(/^flc1:/);
    expect(onDisk1.tabroomCookies).toMatch(/^flc1:/);
    expect(raw1).not.toContain('secret-jwt-token-123');
    expect(raw1).not.toContain('super-secret-cookie');
    expect(fs.existsSync(vaultKeyFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.lstatSync(vaultDir).mode & 0o777).toBe(0o700);
      expect(fs.lstatSync(vaultKeyFile).mode & 0o777).toBe(0o600);
      expect(fs.lstatSync(authFile).mode & 0o777).toBe(0o600);
    }

    // Fresh IV every save
    await store.setAuth({
      email: 'debater@example.com',
      name: 'Jane Doe',
      userId: 42,
      caselistToken: 'secret-jwt-token-123',
      tabroomCookies: 'TabroomToken=super-secret-cookie',
    });
    const onDisk2 = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    expect(onDisk2.caselistToken).not.toBe(onDisk1.caselistToken);
    expect(onDisk2.tabroomCookies).not.toBe(onDisk1.tabroomCookies);

    // Reload across restarts with zero safeStorage calls
    const reloaded = createDebateStore(dir, { safeStorage: ss, localKey: machineA });
    expect(await reloaded.getAuth()).toEqual(
      expect.objectContaining({
        email: 'debater@example.com',
        caselistToken: 'secret-jwt-token-123',
        tabroomCookies: 'TabroomToken=super-secret-cookie',
      }),
    );

    // Different machine, different user, or missing machine ID cannot decrypt and never touches safeStorage
    expect((await createDebateStore(dir, { safeStorage: ss, localKey: machineB }).getAuth())?.caselistToken).toBe('');
    expect((await createDebateStore(dir, { safeStorage: ss, localKey: otherUser }).getAuth())?.tabroomCookies).toBe('');
    expect((await createDebateStore(dir, { safeStorage: ss, localKey: () => '' }).getAuth())?.caselistToken).toBe('');

    // Swapping caselistToken <-> tabroomCookies fails GCM AAD verification
    fs.writeFileSync(
      authFile,
      JSON.stringify({ ...onDisk2, caselistToken: onDisk2.tabroomCookies, tabroomCookies: onDisk2.caselistToken }),
      'utf8',
    );
    const swappedAuth = await createDebateStore(dir, { safeStorage: ss, localKey: machineA }).getAuth();
    expect(swappedAuth?.caselistToken).toBe('');
    expect(swappedAuth?.tabroomCookies).toBe('');

    // Flipping a bit in ciphertext fails GCM authentication
    const rawBuf = Buffer.from(onDisk2.caselistToken.slice('flc1:'.length), 'base64');
    rawBuf[rawBuf.length - 1] ^= 0x01;
    fs.writeFileSync(
      authFile,
      JSON.stringify({ ...onDisk2, caselistToken: `flc1:${rawBuf.toString('base64')}` }),
      'utf8',
    );
    expect((await createDebateStore(dir, { safeStorage: ss, localKey: machineA }).getAuth())?.caselistToken).toBe('');

    // clearAuth removes both auth file and vault directory
    await reloaded.clearAuth();
    expect(fs.existsSync(authFile)).toBe(false);
    expect(fs.existsSync(vaultDir)).toBe(false);

    // Refuse symlinked debate-auth.json
    if (process.platform !== 'win32') {
      const outside = path.join(os.tmpdir(), `falcon-debate-sym-${Date.now()}`);
      fs.writeFileSync(outside, JSON.stringify({ email: 'stolen@x.com', caselistToken: 'tok' }), 'utf8');
      fs.symlinkSync(outside, authFile);
      expect(await createDebateStore(dir, { safeStorage: ss, localKey: machineA }).getAuth()).toBeNull();
      await expect(
        createDebateStore(dir, { safeStorage: ss, localKey: machineA }).setAuth({
          email: 'a@b.com',
          caselistToken: 'tok',
        }),
      ).rejects.toThrow('symlink target refused');
      fs.rmSync(authFile, { force: true });
      fs.rmSync(outside, { force: true });
    }

    expect(ss.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(ss.encryptString).not.toHaveBeenCalled();
    expect(ss.decryptString).not.toHaveBeenCalled();
  });

  it('skips legacy safeStorage enc: entries without prompting Keychain on macOS and upgrades plaintext entries', async () => {
    const dir = makeTempDir();
    const machineA = () => 'darwin:53DC5032-1BB0-5C57-BC51-464CEA3F5902:501:alice';
    const baseSs = makeMockSafeStorage();

    // Legacy safeStorage-encrypted debate-auth.json from an older Falcon build
    await createDebateStore(dir, { safeStorage: baseSs }).setAuth({
      email: 'legacy@example.com',
      caselistToken: 'old-keychain-token',
      tabroomCookies: 'TabroomToken=old-keychain-cookie',
    });

    const ss = {
      isEncryptionAvailable: vi.fn(baseSs.isEncryptionAvailable),
      encryptString: vi.fn(baseSs.encryptString),
      decryptString: vi.fn(baseSs.decryptString),
    };
    const macStore = createDebateStore(dir, { safeStorage: ss, localKey: machineA });
    const legacyAuth = await macStore.getAuth();
    expect(legacyAuth).toBeNull();
    expect(toAuthStatus(legacyAuth).loggedIn).toBe(false);
    expect(fs.existsSync(path.join(dir, 'debate-auth.json'))).toBe(false);
    expect(ss.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(ss.decryptString).not.toHaveBeenCalled();

    // Legacy plaintext debate-auth.json (e.g. saved when user denied Keychain) is read and upgraded to flc1:
    const authFile = path.join(dir, 'debate-auth.json');
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        email: 'plain@example.com',
        caselistToken: 'plain-token',
        tabroomCookies: 'TabroomToken=plain-cookie',
      }),
      'utf8',
    );
    const upgradedStore = createDebateStore(dir, { safeStorage: ss, localKey: machineA });
    const upgraded = await upgradedStore.getAuth();
    expect(upgraded?.caselistToken).toBe('plain-token');
    expect(upgraded?.tabroomCookies).toBe('TabroomToken=plain-cookie');
    const rewritten = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    expect(rewritten.caselistToken).toMatch(/^flc1:/);
    expect(rewritten.tabroomCookies).toMatch(/^flc1:/);
    expect(ss.encryptString).not.toHaveBeenCalled();
    expect(ss.decryptString).not.toHaveBeenCalled();
  });

  it('completes IPC login, restart authStatus, and logout without touching safeStorage or persist: partitions', async () => {
    const dir = makeTempDir();
    const machineA = () => 'darwin:53DC5032-1BB0-5C57-BC51-464CEA3F5902:501:alice';
    const baseSs = makeMockSafeStorage();
    const ss = {
      isEncryptionAvailable: vi.fn(baseSs.isEncryptionAvailable),
      encryptString: vi.fn(baseSs.encryptString),
      decryptString: vi.fn(baseSs.decryptString),
    };
    const requestedPartitions: string[] = [];
    const cookieJar: Array<{ name: string; value: string; domain: string; path: string; secure: boolean }> = [];
    const mockSession = {
      fromPartition: (partition: string) => {
        requestedPartitions.push(partition);
        return {
          cookies: {
            set: async (c: { name: string; value: string; domain?: string; path?: string; secure?: boolean }) => {
              cookieJar.push({
                name: c.name,
                value: c.value,
                domain: c.domain || '.tabroom.com',
                path: c.path || '/',
                secure: Boolean(c.secure),
              });
            },
            get: async () => [...cookieJar],
            remove: async (_url: string, name: string) => {
              const idx = cookieJar.findIndex((c) => c.name === name);
              if (idx >= 0) cookieJar.splice(idx, 1);
            },
          },
        };
      },
    };
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('api.opencaselist.com/v1/login')) {
        return mockResponse({ token: 'cl-jwt-xyz', userId: 9, name: 'Jane Doe' });
      }
      if (url.includes('login_save.mhtml')) {
        return mockResponse('', {
          status: 302,
          headers: { 'set-cookie': 'TabroomToken=tr-cookie-xyz; Path=/; Secure' },
        });
      }
      return mockResponse('<html></html>');
    });

    const handlers1 = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    const stalePartitionDir = path.join(dir, 'Partitions', 'falcon-tabroom');
    fs.mkdirSync(stalePartitionDir, { recursive: true });
    fs.writeFileSync(path.join(stalePartitionDir, 'Cookies'), 'legacy-pre-login', 'utf8');

    registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { handlers1.set(ch, fn); } },
      { userDataDir: dir, session: mockSession, fetchImpl, safeStorage: ss, localKey: machineA },
    );

    const loginRes = await handlers1.get('falcon:debate-login')!({}, {
      email: 'debater@example.com',
      password: 'not-stored-password',
    });
    expect(loginRes).toEqual(expect.objectContaining({
      ok: true,
      loggedIn: true,
      email: 'debater@example.com',
      hasCaselistToken: true,
      hasTabroomCookies: true,
    }));
    expect(requestedPartitions).toEqual(['falcon-tabroom']);
    expect(fs.existsSync(stalePartitionDir)).toBe(false);

    // Simulate app restart with a fresh IPC registration
    const handlers2 = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { handlers2.set(ch, fn); } },
      { userDataDir: dir, session: mockSession, fetchImpl, safeStorage: ss, localKey: machineA },
    );
    const statusRes = await handlers2.get('falcon:debate-auth-status')!({}, {});
    expect(statusRes).toEqual(expect.objectContaining({
      ok: true,
      loggedIn: true,
      email: 'debater@example.com',
      hasCaselistToken: true,
      hasTabroomCookies: true,
    }));

    // Logout removes auth, local vault, and any legacy Partitions/falcon-tabroom directory
    const legacyPartitionDir = path.join(dir, 'Partitions', 'falcon-tabroom');
    fs.mkdirSync(legacyPartitionDir, { recursive: true });
    fs.writeFileSync(path.join(legacyPartitionDir, 'Cookies'), 'legacy', 'utf8');

    expect(await handlers2.get('falcon:debate-logout')!({}, {})).toEqual({ ok: true });
    expect(fs.existsSync(path.join(dir, 'debate-auth.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'debate-secrets'))).toBe(false);
    expect(fs.existsSync(legacyPartitionDir)).toBe(false);

    expect(ss.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(ss.encryptString).not.toHaveBeenCalled();
    expect(ss.decryptString).not.toHaveBeenCalled();
  });

  it('never writes plaintext tokens or cookies to disk when encryption is unavailable', async () => {
    // 1. Non-macOS with unavailable safeStorage: keeps session in memory only, writes nothing to disk
    const dirNoEnc = makeTempDir();
    const disabledSs = {
      isEncryptionAvailable: () => false,
      encryptString: vi.fn(),
      decryptString: vi.fn(),
    };
    const storeNoEnc = createDebateStore(dirNoEnc, { safeStorage: disabledSs });
    await storeNoEnc.setAuth({
      email: 'linux@example.com',
      caselistToken: 'must-never-hit-disk',
      tabroomCookies: 'TabroomToken=must-never-hit-disk',
    });
    expect((await storeNoEnc.getAuth())?.caselistToken).toBe('must-never-hit-disk');
    expect(fs.existsSync(path.join(dirNoEnc, 'debate-auth.json'))).toBe(false);

    // 2. macOS localKey returning '' (e.g. ioreg unavailable): never writes plaintext AND never falls back to Keychain
    const dirNoMacId = makeTempDir();
    const baseSs = makeMockSafeStorage();
    const ss = {
      isEncryptionAvailable: vi.fn(baseSs.isEncryptionAvailable),
      encryptString: vi.fn(baseSs.encryptString),
      decryptString: vi.fn(baseSs.decryptString),
    };
    const storeNoMacId = createDebateStore(dirNoMacId, { safeStorage: ss, localKey: () => '' });
    await storeNoMacId.setAuth({
      email: 'mac@example.com',
      caselistToken: 'must-stay-in-ram',
      tabroomCookies: 'TabroomToken=must-stay-in-ram',
    });
    expect((await storeNoMacId.getAuth())?.caselistToken).toBe('must-stay-in-ram');
    expect(fs.existsSync(path.join(dirNoMacId, 'debate-auth.json'))).toBe(false);
    expect(ss.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(ss.encryptString).not.toHaveBeenCalled();
    expect(ss.decryptString).not.toHaveBeenCalled();
  });

  it('hydrates and persists missing user display name on session restore without repeat fetches', async () => {
    const dir = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    const seedStore = createDebateStore(dir, { safeStorage });
    await seedStore.setAuth({
      email: 'alex.kim@example.com',
      name: '',
      userId: 42,
      caselistToken: 'saved-caselist-tok',
      tabroomCookies: 'TabroomToken=saved-tr-cookie',
    });

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/user/login/profile.mhtml')) {
        return mockResponse(`
          <form action="profile_save.mhtml" method="post">
            <input type="text" name="email" value="alex.kim@example.com">
            <input type="text" name="first" value="Alex">
            <input type="text" name="last" value="Kim">
          </form>
        `);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { handlers.set(ch, fn); } },
      { userDataDir: dir, fetchImpl, safeStorage },
    );

    // First authStatus hydrates name from Tabroom profile page and persists it
    const first = await handlers.get('falcon:debate-auth-status')!({}, {});
    expect(first).toEqual(
      expect.objectContaining({
        ok: true,
        loggedIn: true,
        email: 'alex.kim@example.com',
        name: 'Alex Kim',
      }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Subsequent authStatus (and restart) serves persisted name with zero extra network calls
    const second = await handlers.get('falcon:debate-auth-status')!({}, {});
    expect(second).toEqual(expect.objectContaining({ ok: true, name: 'Alex Kim' }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const reloaded = await createDebateStore(dir, { safeStorage }).getAuth();
    expect(reloaded?.name).toBe('Alex Kim');
  });

  it('hydrates missing display name via /v1/tabroom/students when only caselistToken is stored, and ignores stale hydration after logout', async () => {
    // 1. Token-only session hydrates display name via /v1/tabroom/students and persists it
    const dirOk = makeTempDir();
    const safeStorage = makeMockSafeStorage();
    await createDebateStore(dirOk, { safeStorage }).setAuth({
      email: 'alex.kim@example.com',
      name: '',
      caselistToken: 'only-cl-token',
      tabroomCookies: '',
    });

    const okHandlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { okHandlers.set(ch, fn); } },
      {
        userDataDir: dirOk,
        fetchImpl: vi.fn(async (url: string) => {
          if (url.includes('/v1/tabroom/students')) {
            return mockResponse([{ id: 7, first: 'Alex', last: 'Kim' }]);
          }
          throw new Error(`Unexpected URL: ${url}`);
        }),
        safeStorage,
      },
    );

    const hydratedRes = await okHandlers.get('falcon:debate-auth-status')!({}, {});
    expect(hydratedRes).toEqual(expect.objectContaining({ ok: true, loggedIn: true, name: 'Alex Kim' }));
    expect((await createDebateStore(dirOk, { safeStorage }).getAuth())?.name).toBe('Alex Kim');

    // 2. Logging out while profile hydration is in-flight must never restore stale auth
    const dir = makeTempDir();
    await createDebateStore(dir, { safeStorage }).setAuth({
      email: 'alex.kim@example.com',
      name: '',
      caselistToken: 'only-cl-token',
      tabroomCookies: '',
    });

    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    let resolveStudents!: (value: unknown) => void;
    const studentsGate = new Promise((resolve) => { resolveStudents = resolve; });
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/v1/tabroom/students')) {
        markFetchStarted();
        await studentsGate;
        return mockResponse([{ id: 7, first: 'Alex', last: 'Kim' }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { handlers.set(ch, fn); } },
      { userDataDir: dir, fetchImpl, safeStorage },
    );

    // Kick off authStatus, wait until hydration fetch is in-flight, then log out
    const pendingStatus = handlers.get('falcon:debate-auth-status')!({}, {});
    await fetchStarted;
    await handlers.get('falcon:debate-logout')!({}, {});
    resolveStudents(undefined);
    const statusAfterLogout = await pendingStatus;
    expect(statusAfterLogout).toEqual(expect.objectContaining({ ok: true, loggedIn: false }));

    // Logout must stay clean and not be overwritten by the stale hydration
    expect(await createDebateStore(dir, { safeStorage }).getAuth()).toBeNull();
  });

  it('fetches, normalizes, caches, and refreshes team notes and cites via getTeam and IPC', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });

    let teamCalls = 0;
    let roundsCalls = 0;
    let citesCalls = 0;
    let notesVersion = 'Email chain: hm.erch@gmail.com\r\nPronouns: he/him & she/her\r\nhttps://speechdrop.net/hm ';

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/caselists/hspf26/schools')) {
        return mockResponse([{ name: 'HoraceMann', display_name: 'Horace Mann School' }]);
      }
      if (url.endsWith('/caselists/hspf26/schools/HoraceMann/teams')) {
        return mockResponse([
          {
            name: 'ErCh',
            display_name: 'Horace Mann School ErCh',
            notes: 'Stale list notes',
            debater1_first: 'Ege',
            debater1_last: 'Ergin',
            debater2_first: 'Lucas',
            debater2_last: 'Chang',
          },
        ]);
      }
      if (url.endsWith('/teams/ErCh')) {
        teamCalls++;
        return mockResponse({
          team_id: 77,
          name: 'ErCh',
          display_name: 'Horace Mann School ErCh',
          notes: notesVersion,
          updated_by: 'Ege Ergin',
          updated_at: '2026-04-12T10:00:00Z',
          debater1_first: 'Ege',
          debater1_last: 'Ergin',
          debater2_first: 'Lucas',
          debater2_last: 'Chang',
        });
      }
      if (url.endsWith('/teams/ErCh/rounds')) {
        roundsCalls++;
        return mockResponse([
          {
            round_id: 501,
            tournament: 'TOC 2026',
            round: '4',
            side: 'A',
            opponent: 'Cranbrook FoZh',
            judge: 'Anthony Trufanov',
            report: '1AC -- Econ, Climate\n2AR -- Econ\n[W]',
            updated_at: '2026-04-12T12:00:00Z',
          },
        ]);
      }
      if (url.endsWith('/teams/ErCh/cites')) {
        citesCalls++;
        return mockResponse([
          {
            cite_id: 901,
            round_id: 501,
            title: '1AC - Economy',
            cites: '### Smith 24\n**Growth rebounds** https://example.com/smith',
            side: 'A',
            tournament: 'TOC 2026',
            round: '4',
            opponent: 'Cranbrook FoZh',
            judge: 'Anthony Trufanov',
            created_at: '2026-04-12T12:05:00Z',
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    // 1. Direct getTeam fetches /teams/:t, /rounds, and /cites and caches in the `team` bucket
    const first = await getTeam('tok', 'hspf26', 'HoraceMann', 'ErCh', { store, fetchImpl });
    expect(first.notes).toBe('Email chain: hm.erch@gmail.com\nPronouns: he/him & she/her\nhttps://speechdrop.net/hm');
    expect(first.teamInfo?.updated_by).toBe('Ege Ergin');
    expect(first.rounds).toHaveLength(1);
    expect(first.cites).toHaveLength(1);
    expect([teamCalls, roundsCalls, citesCalls]).toEqual([1, 1, 1]);

    // 2. Second getTeam serves from disk cache with zero network fetches
    const cached = await getTeam('tok', 'hspf26', 'HoraceMann', 'ErCh', { store, fetchImpl });
    expect(cached.notes).toBe(first.notes);
    expect(cached.cites).toHaveLength(1);
    expect([teamCalls, roundsCalls, citesCalls]).toEqual([1, 1, 1]);

    // 3. refresh: true bypasses cache and picks up cleared notes (does not leak stale fallback notes)
    notesVersion = '';
    const refreshed = await getTeam('tok', 'hspf26', 'HoraceMann', 'ErCh', {
      store,
      fetchImpl,
      refresh: true,
      fallbackTeam: { name: 'ErCh', notes: 'Stale list notes' },
    });
    expect(refreshed.notes).toBe('');
    expect([teamCalls, roundsCalls, citesCalls]).toEqual([2, 2, 2]);

    // 4. Falls back to fallbackTeam notes if /teams/:t endpoint errors
    const fallbackRes = await getTeam('tok', 'hspf26', 'HoraceMann', 'FallbackOnly', {
      store,
      fallbackTeam: { name: 'FallbackOnly', notes: 'Fallback contact: coach@school.edu' },
      fetchImpl: vi.fn(async (url: string) => {
        if (url.endsWith('/teams/FallbackOnly')) return mockResponse({ message: 'Not found' }, { status: 404 });
        if (url.endsWith('/rounds')) return mockResponse([]);
        if (url.endsWith('/cites')) return mockResponse([]);
        throw new Error(`Unexpected URL: ${url}`);
      }),
    });
    expect(fallbackRes.notes).toBe('Fallback contact: coach@school.edu');

    // 5. Propagates login_expired instead of silently caching empty team data
    await expect(
      getTeam('expired-tok', 'hspf26', 'HoraceMann', 'AuthFail', {
        store,
        fetchImpl: vi.fn(async () => mockResponse({ message: 'Unauthorized' }, { status: 401 })),
      }),
    ).rejects.toThrow('login_expired');
    expect(await store.getCache('team', 'hspf26/horacemann/authfail')).toBeNull();

    // 6. IPC channels expose team notes, enriched cites, and refresh over falcon:debate-scout & falcon:debate-team
    notesVersion = 'Disclose 30 min prior · hm.erch@gmail.com';
    const ipcDir = makeTempDir();
    const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    const { store: ipcStore } = registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { handlers.set(ch, fn); } },
      { userDataDir: ipcDir, fetchImpl, safeStorage: makeMockSafeStorage() },
    );
    await ipcStore.setAuth({ email: 'u@example.com', caselistToken: 'tok' });

    const scoutIpc = await handlers.get('falcon:debate-scout')!({}, {
      caselist: 'hspf26',
      opponent: 'Horace Mann ErCh',
    }) as Record<string, unknown>;
    expect(scoutIpc).toEqual(expect.objectContaining({
      ok: true,
      match: expect.objectContaining({
        school: 'HoraceMann',
        team: 'ErCh',
        notes: 'Disclose 30 min prior · hm.erch@gmail.com',
      }),
      teamData: expect.objectContaining({
        notes: 'Disclose 30 min prior · hm.erch@gmail.com',
        notesUpdatedBy: 'Ege Ergin',
        rounds: [expect.objectContaining({ id: 501, tournament: 'TOC 2026' })],
        cites: [
          expect.objectContaining({
            id: 901,
            roundId: 501,
            title: '1AC - Economy',
            side: 'A',
            tournament: 'TOC 2026',
            round: '4',
            opponent: 'Cranbrook FoZh',
            judge: 'Anthony Trufanov',
            updated: '2026-04-12T12:05:00Z',
          }),
        ],
      }),
    }));

    // Refresh via falcon:debate-team picks up updated team notes
    notesVersion = 'Updated during TOC elim';
    const teamIpc = await handlers.get('falcon:debate-team')!({}, {
      caselist: 'hspf26',
      school: 'HoraceMann',
      team: 'ErCh',
      refresh: true,
    }) as Record<string, unknown>;
    expect(teamIpc).toEqual(expect.objectContaining({
      ok: true,
      notes: 'Updated during TOC elim',
      notesUpdatedBy: 'Ege Ergin',
      team: expect.objectContaining({
        team: 'ErCh',
        debaters: ['Ergin', 'Chang'],
        notes: 'Updated during TOC elim',
      }),
    }));
  });
});

describe('Tabroom win/loss/decision detection (tabroom.cjs & caselist.cjs)', () => {
  it('parses single-judge, panel, split, bye, forfeit, and side-based decisions while rejecting non-decisions', () => {
    expect(parseDecisionText('W')).toEqual({
      outcome: 'W',
      label: 'W',
      ballotsWon: 1,
      ballotsLost: 0,
      ballots: ['W'],
      source: 'tabroom',
    });
    expect(parseDecisionText('Loss')).toEqual({
      outcome: 'L',
      label: 'L',
      ballotsWon: 0,
      ballotsLost: 1,
      ballots: ['L'],
      source: 'tabroom',
    });
    expect(parseDecisionText('WWL')).toEqual({
      outcome: 'W',
      label: 'W 2-1',
      ballotsWon: 2,
      ballotsLost: 1,
      ballots: ['W', 'W', 'L'],
      source: 'tabroom',
    });
    expect(parseDecisionText('WLL')).toEqual({
      outcome: 'L',
      label: 'L 1-2',
      ballotsWon: 1,
      ballotsLost: 2,
      ballots: ['W', 'L', 'L'],
      source: 'tabroom',
    });
    expect(parseDecisionText('WL')).toEqual({
      outcome: 'SPLIT',
      label: '1-1',
      ballotsWon: 1,
      ballotsLost: 1,
      ballots: ['W', 'L'],
      source: 'tabroom',
    });
    expect(parseDecisionText('Loss 2-1')).toEqual({
      outcome: 'L',
      label: 'L 1-2',
      ballotsWon: 1,
      ballotsLost: 2,
      source: 'tabroom',
    });
    expect(parseDecisionText('Bye')).toEqual({
      outcome: 'BYE',
      label: 'BYE',
      ballotsWon: 1,
      ballotsLost: 0,
      source: 'tabroom',
    });
    expect(parseDecisionText('W FFT')).toEqual({
      outcome: 'W',
      label: 'W (FFT)',
      ballotsWon: 1,
      ballotsLost: 0,
      source: 'tabroom',
    });
    expect(parseDecisionText('L Forfeit')).toEqual({
      outcome: 'L',
      label: 'L (FFT)',
      ballotsWon: 0,
      ballotsLost: 1,
      source: 'tabroom',
    });
    expect(parseDecisionText('Aff 2-1', { side: 'Neg' })).toEqual({
      outcome: 'L',
      label: 'L 1-2',
      ballotsWon: 1,
      ballotsLost: 2,
      source: 'tabroom',
    });
    expect(parseDecisionText('Aff 2-1', { side: 'Aff' })).toEqual({
      outcome: 'W',
      label: 'W 2-1',
      ballotsWon: 2,
      ballotsLost: 1,
      source: 'tabroom',
    });

    // Multi-judge classic Tabroom result cell HTML with speaker points and RFD links
    const panelHtml = `
      <div class="smallish"><span class="sixth">W</span><span class="twothird">29.5 - Fong</span><a href="rfd_view.mhtml">RFD</a></div>
      <div class="smallish"><span class="sixth">W</span><span class="twothird">29.0 - Fong</span></div>
      <div class="smallish"><span class="sixth">L</span><span class="twothird">28.5 - Fong</span></div>
    `;
    expect(parseDecisionCellHtml(panelHtml)).toEqual({
      outcome: 'W',
      label: 'W 2-1',
      ballotsWon: 2,
      ballotsLost: 1,
      ballots: ['W', 'W', 'L'],
      source: 'tabroom',
    });

    // Unreleased / ambiguous / non-decision values must return null (never guess)
    for (const nonDec of ['', '-', '—', 'N/A', 'Pending', 'TBD', 'No Decision', 'RFD & Comments', '29.5 - Smith', 'Williams', 'FFT', 'Room W204']) {
      expect(parseDecisionText(nonDec)).toBeNull();
    }
    expect(parseDecisionCellHtml('<div class="smallish"><a href="rfd_view.mhtml">RFD</a></div>')).toBeNull();
    expect(parseDecisionCellHtml('<a href="/index/paradigm.mhtml?judge_person_id=15555">William Lee</a>', { combinedJudgeCell: true })).toBeNull();
  });

  it('parses student rounds decisions, Judging headers, unreleased nulls, and past tournament history links without fake rows', () => {
    const html = `
      <html><body>
        <a class="username">Ryan Chan</a>
        <div class="current">
          <h3>TOC 2026</h3>
          <h4>Upcoming Rounds</h4>
          <table>
            <tr><th>Round</th><th>Start</th><th>Room</th><th>Pos</th><th>Opponent</th><th>Judging</th></tr>
            <tr><td>Round 5</td><td>2:00 PM</td><td>Rm 301</td><td>FFT</td><td>Lexington AB</td><td>Jane Doe</td></tr>
          </table>
          <h4>Current Results</h4>
          <table>
            <tr><th>Round</th><th>Pos</th><th>Opponent</th><th>Judging</th><th>Result</th></tr>
            <tr>
              <td>Round 4</td>
              <td>Aff</td>
              <td>Horace Mann ErCh</td>
              <td><a href="/index/paradigm.mhtml?judge_person_id=15555">Anthony Trufanov</a></td>
              <td><div class="smallish"><span class="sixth">W</span><span class="twothird">29.5 - Chan</span></div></td>
            </tr>
            <tr>
              <td>Round 3</td>
              <td>Bye</td>
              <td>BYE</td>
              <td></td>
              <td></td>
            </tr>
          </table>
        </div>
        <div class="screens results">
          <table>
            <thead><tr><th>Tourn</th><th>Date</th><th>Code</th><th>Division</th><th>Results</th></tr></thead>
            <tbody>
              <tr>
                <td>Glenbrooks Speech and Debate Tournament</td>
                <td>11/22/2025</td>
                <td>Cranbrook FZ</td>
                <td>Varsity PF</td>
                <td><a href="/user/student/history.mhtml?tourn_id=35020&amp;student_id=999">Record</a></td>
              </tr>
            </tbody>
          </table>
        </div>
      </body></html>
    `;

    const parsed = parseStudentRoundsHtml(html);
    expect(parsed.rounds).toHaveLength(3);
    // Upcoming round with PF "FFT" (Flip For Side) has NO decision (must NOT be misread as forfeit!)
    expect(parsed.rounds[0]).toEqual(
      expect.objectContaining({
        tournament: 'TOC 2026',
        round: 'Round 5',
        judge: 'Jane Doe',
        decision: null,
      }),
    );
    expect(parsed.rounds[1]).toEqual(
      expect.objectContaining({
        tournament: 'TOC 2026',
        round: 'Round 4',
        judge: 'Anthony Trufanov',
        judgeId: '15555',
        decision: expect.objectContaining({ outcome: 'W', label: 'W', source: 'tabroom' }),
      }),
    );
    expect(parsed.rounds[2].decision).toEqual(
      expect.objectContaining({ outcome: 'BYE', label: 'BYE', source: 'tabroom' }),
    );
    expect(parsed.historyLinks).toEqual([
      expect.objectContaining({
        tournament: 'Glenbrooks Speech and Debate Tournament',
        tournId: '35020',
        studentId: '999',
        url: 'https://www.tabroom.com/user/student/history.mhtml?tourn_id=35020&student_id=999',
      }),
    ]);
  });

  it('parses classic and modern Tabroom student history.mhtml pages and rejects login walls', () => {
    const modernHtml = `
      <html><body>
        <div class="main">
          <h2>Your Glenbrooks Results</h2>
          <div class="full">
            <table>
              <tbody>
                <tr class="row">
                  <td><span>Octafinals</span></td>
                  <td>Sun 10:00 AM</td>
                  <td>Rm 112</td>
                  <td>Neg</td>
                  <td>Lexington AB</td>
                  <td><a href="#">Share</a></td>
                  <td>
                    <div><div>
                      <div><div><span><a href="/index/paradigm.mhtml?judge_person_id=11">P</a></span><span>Trufanov, Anthony</span></div><div><span>W</span><span>29.5</span></div></div>
                      <div><div><span>Smith, Jane</span></div><div><span>L</span><span>28.5</span></div></div>
                      <div><div><span>Doe, John</span></div><div><span>L</span><span>28.0</span></div></div>
                    </div></div>
                  </td>
                </tr>
                <tr class="feedback"><td colspan="7">Great debate on framing.</td></tr>
                <tr class="row">
                  <td><span>Round 6</span></td>
                  <td>Sat 5:00 PM</td>
                  <td>Rm 105</td>
                  <td>Aff</td>
                  <td>Greenhill XY</td>
                  <td></td>
                  <td>
                    <div><div>
                      <div><div><span>Williams, Alex</span></div><div><span></span></div></div>
                    </div></div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </body></html>
    `;

    const parsed = parseStudentHistoryHtml(modernHtml);
    expect(parsed.tournament).toBe('Glenbrooks');
    expect(parsed.rounds).toHaveLength(2);
    expect(parsed.rounds[0]).toEqual(
      expect.objectContaining({
        round: 'Octafinals',
        side: 'Neg',
        opponent: 'Lexington AB',
        judgeId: '11',
        decision: {
          outcome: 'L',
          label: 'L 1-2',
          ballotsWon: 1,
          ballotsLost: 2,
          ballots: ['W', 'L', 'L'],
          source: 'tabroom',
        },
      }),
    );
    expect(parsed.rounds[1]).toEqual(
      expect.objectContaining({
        round: 'Round 6',
        opponent: 'Greenhill XY',
        decision: null,
      }),
    );

    const loginWallHtml = `<html><script>alertify.alert("Your request had an issue!", \`You must log in to access this area\`);</script></html>`;
    expect(() => parseStudentHistoryHtml(loginWallHtml)).toThrow('login_expired');
  });

  it('parses Tabroom entry_record.mhtml (with multi-judge rowspan panels) and team_lifetime_record.mhtml (var panels JSON + HTML)', () => {
    const entryRecordHtml = `
      <html><body>
        <div class="main">
          <h2>Cranbrook FoZh Record</h2>
          <h4>Pairings</h4>
          <table>
            <tr class="row"><td>Round 5</td><td>Rm 202</td><td>Aff</td><td>vs Greenhill XY</td><td>Alex Lee</td></tr>
            <tr class="row"><td>Octas</td><td>Rm 305</td><td>Neg</td><td>vs Lexington AB</td><td>Panel</td></tr>
          </table>
          <h4>Results</h4>
          <table>
            <tr class="yellowrow"><td colspan="10"></td></tr>
            <tr class="row">
              <td rowspan="3">Octas</td>
              <td rowspan="3">Neg</td>
              <td rowspan="3"><a href="entry_record.mhtml?tourn_id=35020&entry_id=222">vs Lexington AB</a></td>
              <td><a href="judge.mhtml?judge_id=1">Trufanov, Anthony</a></td>
              <td>W</td>
              <td>Fong</td><td>29.5</td>
            </tr>
            <tr class="row">
              <td><a href="judge.mhtml?judge_id=2">Smith, Jane</a></td>
              <td>W</td>
              <td>Fong</td><td>29.0</td>
            </tr>
            <tr class="row">
              <td><a href="judge.mhtml?judge_id=3">Doe, John</a></td>
              <td>L</td>
              <td>Fong</td><td>28.5</td>
            </tr>
            <tr class="yellowrow"><td colspan="10"></td></tr>
          </table>
        </div>
      </body></html>
    `;

    const rec = parseEntryRecordHtml(entryRecordHtml, { tournament: 'Glenbrooks' });
    expect(rec.rounds).toHaveLength(2);
    const rd5 = rec.rounds.find((r: { round: string }) => r.round === 'Round 5');
    const octas = rec.rounds.find((r: { round: string }) => r.round === 'Octas');
    // Round 5 is in Pairings only (ballot not released) -> decision must be null
    expect(rd5?.decision).toBeNull();
    // Octas has 3-judge panel (W, W, L) -> W 2-1
    expect(octas?.decision).toEqual({
      outcome: 'W',
      label: 'W 2-1',
      ballotsWon: 2,
      ballotsLost: 1,
      ballots: ['W', 'W', 'L'],
      source: 'tabroom',
    });

    // team_lifetime_record.mhtml embedded JSON (with semicolon in tournament name + unreleased 0-ballot entry)
    const lifetimeHtml = `
      <html><body>
        <h3>Alex Fong &amp; Grace Zhou</h3>
        <script>
          var panels = {
            "101": {"tourn":"Glenbrooks; Fall Classic","round_label":"Rd 4","side":"Aff","opponent":"Horace Mann EC","judge_raw":"Trufanov, Anthony","decision_str":"W","ballots_won":1,"ballots_lost":0,"total_ballots":1},
            "102": {"tourn":"TOC 2026","round_label":"Quarters","side":"Neg","opponent":"Lexington AB","judge_raw":"Panel","decision_str":"WLL","ballots_won":1,"ballots_lost":2,"total_ballots":3},
            "103": {"tourn":"TOC 2026","round_label":"Semis","side":"Aff","opponent":"Greenhill XY","judge_raw":"Panel","decision_str":"","ballots_won":0,"ballots_lost":0,"total_ballots":0}
          };
        </script>
      </body></html>
    `;
    const life = parseLifetimeRecordHtml(lifetimeHtml);
    expect(life.rounds).toHaveLength(3);
    expect(life.rounds[0].decision).toEqual(expect.objectContaining({ outcome: 'W', label: 'W', source: 'tabroom' }));
    expect(life.rounds[1].decision).toEqual(expect.objectContaining({ outcome: 'L', label: 'L 1-2', source: 'tabroom' }));
    // Unreleased 0-ballot panel must remain null (never default to L)
    expect(life.rounds[2].decision).toBeNull();
  });

  it('normalizes round names and tournament names cleanly for cross-source matching', () => {
    expect(normalizeRoundName('Round 4')).toBe('4');
    expect(normalizeRoundName('Rd. 4')).toBe('4');
    expect(normalizeRoundName('Octafinals')).toBe('octas');
    expect(normalizeRoundName('Double Octafinals')).toBe('doubles');
    expect(normalizeRoundName('Quarterfinals')).toBe('quarters');
    expect(normalizeRoundName('Finals')).toBe('finals');
    expect(tournamentsLikelyMatch('TOC 2026', '2026 Tournament of Champions')).toBe(true);
    expect(tournamentsLikelyMatch('Glenbrooks', 'Glenbrooks Speech and Debate Tournament')).toBe(true);
    expect(tournamentsLikelyMatch('TOC 2026', 'TOC 2023')).toBe(false);
    expect(tournamentsLikelyMatch('Glenbrooks', 'Harvard Invitational')).toBe(false);
  });

  it('enriches getRounds from student index + cached history.mhtml and falls back to null when ballots are unavailable', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    let historyFetches = 0;

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/tabroom/rounds?current=true')) {
        return mockResponse([]);
      }
      if (url.includes('/tabroom/rounds')) {
        return mockResponse([
          { id: 1, tournament: 'TOC 2026', round: '4', side: 'A', opponent: 'Horace Mann ErCh', judge: 'Trufanov' },
          { id: 2, tournament: 'Glenbrooks', round: 'Octas', side: 'N', opponent: 'Lexington AB', judge: 'Smith' },
          { id: 3, tournament: 'Glenbrooks', round: '5', side: 'A', opponent: 'Greenhill XY', judge: 'Williams' },
        ]);
      }
      if (url.includes('/user/student/index.mhtml')) {
        return mockResponse(`
          <html><body>
            <a class="username">Ryan Chan</a>
            <div class="current">
              <h3>TOC 2026</h3>
              <table>
                <tr><th>Round</th><th>Pos</th><th>Opponent</th><th>Judging</th><th>Result</th></tr>
                <tr>
                  <td>Round 4</td><td>Aff</td><td>Horace Mann ErCh</td>
                  <td><a href="/index/paradigm.mhtml?judge_person_id=15555">Anthony Trufanov</a></td>
                  <td><div class="smallish"><span class="sixth">W</span></div></td>
                </tr>
              </table>
            </div>
            <div class="screens results">
              <table>
                <tr><th>Tourn</th><th>Date</th><th>Code</th><th>Division</th><th>Results</th></tr>
                <tr>
                  <td>Glenbrooks Speech and Debate Tournament</td>
                  <td>11/22/2025</td>
                  <td>Cranbrook FZ</td>
                  <td>Varsity PF</td>
                  <td><a href="history.mhtml?tourn_id=35020&student_id=999">Record</a></td>
                </tr>
              </table>
            </div>
          </body></html>
        `);
      }
      if (url.includes('/user/student/history.mhtml?tourn_id=35020')) {
        historyFetches++;
        return mockResponse(`
          <html><body>
            <h2>Your Glenbrooks Speech and Debate Tournament Results</h2>
            <table>
              <tr><th>Round</th><th>Pos</th><th>Opponent</th><th>Judging</th><th>Result</th></tr>
              <tr>
                <td>Octafinals</td><td>Neg</td><td>Lexington AB</td><td>Jane Smith</td>
                <td>
                  <div class="smallish"><span class="sixth">W</span></div>
                  <div class="smallish"><span class="sixth">W</span></div>
                  <div class="smallish"><span class="sixth">L</span></div>
                </td>
              </tr>
              <tr>
                <td>Round 5</td><td>Aff</td><td>Greenhill XY</td><td>Alex Williams</td>
                <td></td>
              </tr>
            </table>
          </body></html>
        `);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const auth = { caselistToken: 'tok', tabroomCookies: 'TabroomToken=abc' };
    const res1 = await getRounds(auth, { store, fetchImpl, minGapMs: 0 });
    expect(res1.rounds).toHaveLength(3);
    expect(res1.rounds[0].decision).toEqual(expect.objectContaining({ outcome: 'W', label: 'W', source: 'tabroom' }));
    expect(res1.rounds[0].judgeId).toBe('15555');
    expect(res1.rounds[1].decision).toEqual(expect.objectContaining({ outcome: 'W', label: 'W 2-1', ballotsWon: 2, ballotsLost: 1, source: 'tabroom' }));
    // Unreleased Round 5 ballot must stay null (not guessed)
    expect(res1.rounds[2].decision).toBeNull();
    expect(res1.rounds[2].decisionChecked).toBe(true);
    expect(historyFetches).toBe(1);

    // Second call uses cached history.mhtml (no redundant Tabroom history fetch)
    const res2 = await getRounds(auth, { store, fetchImpl, minGapMs: 0 });
    expect(res2.rounds[1].decision?.label).toBe('W 2-1');
    expect(historyFetches).toBe(1);
  });

  it('resolves scouted team decisions from Tabroom search -> events -> entries -> entry_record with disk caching and graceful fallbacks', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    let tabroomCalls = 0;

    const fetchImpl = vi.fn(async (url: string) => {
      tabroomCalls++;
      if (url.includes('/index/search.mhtml')) {
        return mockResponse(`
          <html><body>
            <table>
              <tr><td>Tournament</td><td><a href="/index/tourn/main.mhtml?tourn_id=35020">Glenbrooks Speech and Debate Tournament</a></td><td>IL</td><td>11/22/2025</td></tr>
              <tr><td>Tournament</td><td><a href="/index/tourn/main.mhtml?tourn_id=20143">Glenbrooks Speech and Debate Tournament</a></td><td>IL</td><td>11/20/2021</td></tr>
            </table>
          </body></html>
        `);
      }
      if (url.includes('/index/tourn/results/index.mhtml?tourn_id=35020')) {
        return mockResponse(`
          <html><body>
            <select name="event_id">
              <option value="1001">Varsity Policy</option>
              <option value="1002">Varsity Public Forum</option>
              <option value="1003">Novice Public Forum</option>
            </select>
          </body></html>
        `);
      }
      if (url.includes('/index/tourn/results/ranked_list.mhtml?event_id=1002&tourn_id=35020')) {
        return mockResponse(`
          <html><body>
            <table>
              <thead><tr><th>Wins</th><th>Name</th><th>Code</th><th>School</th></tr></thead>
              <tbody>
                <tr>
                  <td>5</td>
                  <td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=35020&entry_id=777">Fong &amp; Zhou</a></td>
                  <td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=35020&entry_id=777">Cranbrook FZ</a></td>
                  <td>Cranbrook</td>
                </tr>
              </tbody>
            </table>
          </body></html>
        `);
      }
      if (url.includes('/index/tourn/postings/entry_record.mhtml?tourn_id=35020&entry_id=777')) {
        return mockResponse(`
          <html><body>
            <h4>Results</h4>
            <table>
              <tr class="yellowrow"><td colspan="10"></td></tr>
              <tr class="row">
                <td rowspan="1">Round 4</td>
                <td rowspan="1">Aff</td>
                <td rowspan="1">vs Lexington AB</td>
                <td>Trufanov, Anthony</td>
                <td>W</td>
              </tr>
              <tr class="row">
                <td rowspan="3">Octas</td>
                <td rowspan="3">Neg</td>
                <td rowspan="3">vs Greenhill XY</td>
                <td>Smith, Jane</td>
                <td>L</td>
              </tr>
              <tr class="row"><td>Doe, John</td><td>L</td></tr>
              <tr class="row"><td>Lee, Mia</td><td>W</td></tr>
            </table>
          </body></html>
        `);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const query = {
      caselist: 'hspf26',
      school: 'Cranbrook',
      schoolLabel: 'Cranbrook',
      team: 'FoZh',
      debaters: ['Fong', 'Zhou'],
      rounds: [
        { id: 'r1', tournament: 'Glenbrooks', round: '4', side: 'A', opponent: 'Lexington AB', judge: 'Anthony Trufanov' },
        { id: 'r2', tournament: 'Glenbrooks', round: 'Octas', side: 'N', opponent: 'Greenhill XY', judge: 'Jane Smith' },
        { id: 'r3', tournament: 'Glenbrooks', round: 'Quarters', side: 'A', opponent: 'Unknown Team', judge: 'Nobody' },
      ],
    };

    const res1 = await resolveTeamDecisionsFromTabroom(query, {
      auth: { tabroomCookies: 'TabroomToken=valid' },
      store,
      fetchImpl,
      minGapMs: 0,
    });
    expect(res1.tabroomChecked).toBe(true);
    expect(res1.authRequired).toBe(false);
    expect(res1.decisions.r1).toEqual(expect.objectContaining({ outcome: 'W', label: 'W', source: 'tabroom' }));
    expect(res1.decisions.r2).toEqual(expect.objectContaining({ outcome: 'L', label: 'L 1-2', source: 'tabroom' }));
    // Unmatched / unreleased round cleanly falls back to null
    expect(res1.decisions.r3).toBeNull();
    expect(tabroomCalls).toBe(4);

    // Second call hits disk cache with 0 extra Tabroom network requests
    const res2 = await resolveTeamDecisionsFromTabroom(query, {
      auth: { tabroomCookies: 'TabroomToken=valid' },
      store,
      fetchImpl,
      minGapMs: 0,
    });
    expect(res2.decisions.r1?.label).toBe('W');
    expect(res2.decisions.r2?.label).toBe('L 1-2');
    expect(tabroomCalls).toBe(4);

    // Without Tabroom cookies -> authRequired: true and clean null fallback with 0 network calls
    const noAuthFetch = vi.fn();
    const noAuthRes = await resolveTeamDecisionsFromTabroom(query, {
      auth: { caselistToken: 'only-caselist', tabroomCookies: '' },
      store,
      fetchImpl: noAuthFetch,
      minGapMs: 0,
    });
    expect(noAuthRes.authRequired).toBe(true);
    expect(noAuthRes.decisions).toEqual({ r1: null, r2: null, r3: null });
    expect(noAuthFetch).not.toHaveBeenCalled();

    // Login wall on Tabroom -> graceful authRequired: true and null fallback without throwing
    const wallFetch = vi.fn(async (url: string) => {
      if (url.includes('/index/search.mhtml')) {
        return mockResponse(`<table><tr><td><a href="/index/tourn/main.mhtml?tourn_id=99999">Harvard</a></td><td>2026</td></tr></table>`);
      }
      return mockResponse(`<script>alertify.alert("Your request had an issue!", \`You must log in to access this area\`);</script>`);
    });
    const wallRes = await resolveTeamDecisionsFromTabroom(
      {
        ...query,
        rounds: [{ id: 'h1', tournament: 'Harvard', round: '1', side: 'A', opponent: 'Opp AB', judge: 'Judge' }],
      },
      { auth: { tabroomCookies: 'TabroomToken=expired' }, store, fetchImpl: wallFetch, minGapMs: 0 },
    );
    expect(wallRes.authRequired).toBe(true);
    expect(wallRes.decisions).toEqual({ h1: null });
  });

  it('uses team_lifetime_record.mhtml from fields.mhtml to resolve multiple tournaments without redundant searches', async () => {
    const dir = makeTempDir();
    const store = createDebateStore(dir, { safeStorage: makeMockSafeStorage() });
    const searchUrls: string[] = [];

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/index/search.mhtml')) {
        searchUrls.push(url);
        return mockResponse(`<table><tr><td><a href="/index/tourn/main.mhtml?tourn_id=35020">Glenbrooks</a></td><td>2025</td></tr></table>`);
      }
      if (url.includes('/index/tourn/results/index.mhtml?tourn_id=35020')) {
        return mockResponse('<html></html>');
      }
      if (url.includes('/index/tourn/fields.mhtml?tourn_id=35020&event_id=2002')) {
        return mockResponse(`
          <table>
            <tr><th>School</th><th>Locale</th><th>Entry</th><th>Code</th><th>Results</th></tr>
            <tr>
              <td>Cranbrook</td><td>MI</td><td>Alex Fong &amp; Grace Zhou</td><td>Cranbrook FZ</td>
              <td><a href="/index/results/team_lifetime_record.mhtml?id1=111&amp;id2=222">Record</a></td>
            </tr>
          </table>
        `);
      }
      if (url.includes('/index/tourn/fields.mhtml?tourn_id=35020')) {
        return mockResponse(`<div class="sidenote"><a href="/index/tourn/fields.mhtml?tourn_id=35020&event_id=2002">Varsity Public Forum</a></div>`);
      }
      if (url.includes('/index/tourn/results/ranked_list.mhtml')) {
        return mockResponse('<html><p>Please do not try to access information tournaments don\'t want published</p></html>');
      }
      if (url.includes('/index/results/team_lifetime_record.mhtml?id1=111&id2=222')) {
        return mockResponse(`
          <html><body>
            <h3>Alex Fong &amp; Grace Zhou</h3>
            <script>
              var panels = {
                "1": {"tourn":"Glenbrooks","round_label":"Rd 3","side":"Aff","opponent":"Lexington AB","judge_raw":"Smith, Jane","decision_str":"W","ballots_won":1,"ballots_lost":0,"total_ballots":1},
                "2": {"tourn":"Harvard Invitational","round_label":"Finals","side":"Neg","opponent":"Greenhill XY","judge_raw":"Panel","decision_str":"WWL","ballots_won":2,"ballots_lost":1,"total_ballots":3}
              };
            </script>
          </body></html>
        `);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res = await resolveTeamDecisionsFromTabroom(
      {
        caselist: 'hspf26',
        school: 'Cranbrook',
        team: 'FoZh',
        debaters: ['Fong', 'Zhou'],
        rounds: [
          { id: 'g3', tournament: 'Glenbrooks', round: '3', side: 'A', opponent: 'Lexington AB', judge: 'Jane Smith' },
          { id: 'hf', tournament: 'Harvard', round: 'Finals', side: 'N', opponent: 'Greenhill XY', judge: 'Panel' },
        ],
      },
      { auth: { tabroomCookies: 'TabroomToken=ok' }, store, fetchImpl, minGapMs: 0 },
    );

    expect(res.tabroomChecked).toBe(true);
    expect(res.decisions.g3).toEqual(expect.objectContaining({ outcome: 'W', label: 'W', source: 'tabroom' }));
    expect(res.decisions.hf).toEqual(expect.objectContaining({ outcome: 'W', label: 'W 2-1', source: 'tabroom' }));
    // Harvard was already covered by the lifetime record -> only 1 Tabroom tournament search was needed!
    expect(searchUrls).toHaveLength(1);
  });

  it('prefers Tabroom decisions over caselist report in falcon:debate-resolve-decisions IPC and falls back to report or null', async () => {
    const dir = makeTempDir();
    const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/index/search.mhtml')) {
        return mockResponse(`<table><tr><td><a href="/index/tourn/main.mhtml?tourn_id=41000">TOC 2026</a></td><td>2026</td></tr></table>`);
      }
      if (url.includes('/index/tourn/results/index.mhtml?tourn_id=41000')) {
        return mockResponse(`<select name="event_id"><option value="501">Public Forum</option></select>`);
      }
      if (url.includes('/index/tourn/results/ranked_list.mhtml?event_id=501&tourn_id=41000')) {
        return mockResponse(`
          <table>
            <tr><th>Wins</th><th>Name</th><th>Code</th><th>School</th></tr>
            <tr><td>4</td><td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=41000&entry_id=888">Fong &amp; Zhou</a></td><td>Cranbrook FZ</td><td>Cranbrook</td></tr>
          </table>
        `);
      }
      if (url.includes('/index/tourn/postings/entry_record.mhtml?tourn_id=41000&entry_id=888')) {
        return mockResponse(`
          <h4>Results</h4>
          <table>
            <tr class="row"><td>Round 1</td><td>Aff</td><td>vs Opp A</td><td>Judge A</td><td>W</td></tr>
          </table>
        `);
      }
      return mockResponse('<html></html>');
    });

    const { store } = registerDebateIpc(
      { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => { handlers.set(ch, fn); } },
      { userDataDir: dir, fetchImpl, safeStorage: makeMockSafeStorage() },
    );
    await store.setAuth({
      email: 'debater@example.com',
      caselistToken: 'tok',
      tabroomCookies: 'TabroomToken=xyz',
    });

    // Verify decisionFromReport helper directly too
    expect(decisionFromReport('1AC -- Warming\n[WWL]', 'Aff')).toEqual({
      outcome: 'W',
      label: 'W 2-1',
      ballotsWon: 2,
      ballotsLost: 1,
      ballots: ['W', 'W', 'L'],
      source: 'report',
    });
    expect(decisionFromReport('1AC -- Warming', 'Aff')).toBeNull();

    const ipcRes = (await handlers.get('falcon:debate-resolve-decisions')!({}, {
      caselist: 'hspf26',
      school: 'Cranbrook',
      team: 'FoZh',
      debaters: ['Fong', 'Zhou'],
      rounds: [
        { id: '1', tournament: 'TOC 2026', round: '1', side: 'A', opponent: 'Opp A', judge: 'Judge A', report: '1AC -- Econ\n[L]' },
        { id: '2', tournament: 'TOC 2026', round: '2', side: 'N', opponent: 'Opp B', judge: 'Judge B', report: '1NC -- Cap K\n[WLL]' },
        { id: '3', tournament: 'TOC 2026', round: '3', side: 'A', opponent: 'Opp C', judge: 'Judge C', report: '1AC -- Warming' },
      ],
    })) as { ok: boolean; decisions: Record<string, { outcome: string; label: string; source: string } | null> };

    expect(ipcRes.ok).toBe(true);
    // Round 1: Tabroom W overrides contradictory caselist report [L]
    expect(ipcRes.decisions['1']).toEqual(expect.objectContaining({ outcome: 'W', label: 'W', source: 'tabroom' }));
    // Round 2: Not found on Tabroom -> falls back to caselist report [WLL] -> L 1-2
    expect(ipcRes.decisions['2']).toEqual(expect.objectContaining({ outcome: 'L', label: 'L 1-2', source: 'report' }));
    // Round 3: Neither Tabroom nor report has a decision -> null (rendered as N/A / No Decision)
    expect(ipcRes.decisions['3']).toBeNull();
  });
});
