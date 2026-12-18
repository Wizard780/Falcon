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
  parseTabroomProfileHtml,
  parseCaselistStudentsName,
  parseStudentRoundsHtml,
  parseParadigmHtml,
  summarizeParadigm,
  loginTabroom,
} = tabroomMod;
const {
  MAX_UPLOAD_BYTES,
  getRateLimitStatus,
  resetRateLimiter,
  parseOpponent,
  codeMatches,
  schoolScore,
  pickTeam,
  parseReport,
  searchTeamsZeroQuota,
  scoutOpponent,
  searchWiki,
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
        current: false,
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
      filename: 'Rd 4 Aff.docx',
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
      filename: 'Rd 4 Aff.docx',
    });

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
});
