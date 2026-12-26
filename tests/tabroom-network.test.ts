// @vitest-environment node
// Bad-network behaviour of the Tabroom lookups, against a real local HTTP server (never the live site).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { friendlyDebateError } from '../src/debate/state';

const require = createRequire(import.meta.url);
const tabroom = require('../electron/debate/tabroom.cjs');
const caselist = require('../electron/debate/caselist.cjs');
const { resolveTeamDecisionsFromTabroom, fetchJudgeParadigm, resetTabroomQueue, TABROOM_COOLDOWN_MS } = tabroom;
const { getTeam, resetRateLimiter } = caselist;
const { registerDebateIpc, formatError } = require('../electron/debate/ipc.cjs');

// The app gives each Tabroom request 20 s. The tests put a shorter limit on top of it, so a request
// that never gets an answer fails the same way (an AbortSignal TimeoutError), just sooner.
const LIMIT_MS = 400;

const PAGES: Record<string, string> = {
  search: `<table>
    <tr><td>Tournament</td><td><a href="/index/tourn/main.mhtml?tourn_id=35020">Glenbrooks Speech and Debate Tournament</a></td><td>IL</td><td>11/22/2025</td></tr>
  </table>`,
  events: `<select name="event_id"><option value="1002">Varsity Public Forum</option></select>`,
  entries: `<table><thead><tr><th>Wins</th><th>Name</th><th>Code</th><th>School</th></tr></thead><tbody><tr>
    <td>5</td>
    <td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=35020&entry_id=777">Fong &amp; Zhou</a></td>
    <td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=35020&entry_id=777">Cranbrook FZ</a></td>
    <td>Cranbrook</td></tr></tbody></table>`,
  record: `<h4>Results</h4><table>
    <tr class="yellowrow"><td colspan="10"></td></tr>
    <tr class="row"><td rowspan="1">Round 4</td><td rowspan="1">Aff</td><td rowspan="1">vs Lexington AB</td><td>Trufanov, Anthony</td><td>W</td></tr>
  </table>`,
  paradigm: `<h3>Jane Smith</h3><div class="paradigm">Tech over truth.</div>`,
};

function pageFor(url: string): string {
  if (url.includes('/index/search.mhtml')) return PAGES.search;
  if (url.includes('/results/index.mhtml')) return PAGES.events;
  if (url.includes('ranked_list.mhtml')) return PAGES.entries;
  if (url.includes('entry_record.mhtml')) return PAGES.record;
  if (url.includes('paradigm.mhtml')) return PAGES.paradigm;
  return '<html></html>';
}

type Mode = 'ok' | 'blackhole' | 'drop' | 'halfopen' | { slowMs: number };

let server: http.Server;
let base = '';
let sockets: Set<Socket>;
let requests: string[];
let modeFor: (url: string) => Mode;
let pageImpl: (url: string) => string;

beforeEach(async () => {
  resetTabroomQueue();
  resetRateLimiter();
  requests = [];
  sockets = new Set();
  modeFor = () => 'ok';
  pageImpl = pageFor;
  server = http.createServer((req, res) => {
    const url = req.url || '';
    requests.push(url);
    const mode = modeFor(url);
    if (mode === 'blackhole') return; // accept, never answer
    if (mode === 'drop') {
      req.socket.destroy();
      return;
    }
    if (mode === 'halfopen') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<html><body>'); // headers and a little body, then silence
      return;
    }
    const send = () => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body>${pageImpl(url)}</body></html>`);
    };
    if (typeof mode === 'object') setTimeout(send, mode.slowMs);
    else send();
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

const fetchImpl = (u: string, init: RequestInit = {}) => {
  const signals = [AbortSignal.timeout(LIMIT_MS), init.signal].filter(Boolean) as AbortSignal[];
  return fetch(String(u).replace('https://www.tabroom.com', base), { ...init, signal: AbortSignal.any(signals) });
};

const auth = { tabroomCookies: 'TabroomToken=x' };
const opts = () => ({ auth, fetchImpl, minGapMs: 0, retryBackoffMs: 0 });

// Four tournaments, like the 100 s hang in the report.
const query = {
  caselist: 'hspf26',
  school: 'Cranbrook',
  team: 'FoZh',
  debaters: ['Fong', 'Zhou'],
  rounds: [
    { id: 'g4', tournament: 'Glenbrooks', round: '4', side: 'A', opponent: 'Lexington AB', judge: 'Anthony Trufanov' },
    { id: 'h1', tournament: 'Harvard', round: '1', side: 'N', opponent: 'Opp AB', judge: 'J' },
    { id: 'b1', tournament: 'Blake', round: '1', side: 'A', opponent: 'Opp CD', judge: 'J' },
    { id: 'm1', tournament: 'Minneapple', round: '1', side: 'N', opponent: 'Opp EF', judge: 'J' },
  ],
};

const isSearch = (url: string, name: string) => url.includes('/index/search.mhtml') && url.includes(`search=${name}`);

describe('Tabroom lookups when Tabroom does not answer', () => {
  it('stops at the first request that never gets an answer and says Tabroom did not answer', async () => {
    modeFor = () => 'blackhole';
    const t0 = Date.now();
    const res = await resolveTeamDecisionsFromTabroom(query, opts());
    const ms = Date.now() - t0;
    expect(requests).toHaveLength(1);
    expect(ms).toBeLessThan(LIMIT_MS * 2);
    expect(res.tabroomChecked).toBe(false);
    expect(res.tabroomUnreachable).toBe(true);
    expect(res.authRequired).toBe(false);
    expect(res.decisions).toEqual({ g4: null, h1: null, b1: null, m1: null });
  });

  it('keeps the decisions it already found before Tabroom stopped answering', async () => {
    modeFor = (url) => (isSearch(url, 'Harvard') ? 'blackhole' : 'ok');
    const res = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(res.decisions.g4).toEqual(expect.objectContaining({ outcome: 'W' }));
    expect(res.decisions.h1).toBeNull();
    expect(res.tabroomUnreachable).toBe(true);
    // Blake and Minneapple are never asked for.
    expect(requests.some((u) => isSearch(u, 'Blake') || isSearch(u, 'Minneapple'))).toBe(false);
  });

  it('stops at the first dropped connection', async () => {
    modeFor = () => 'drop';
    const res = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(requests).toHaveLength(1);
    expect(res.tabroomUnreachable).toBe(true);
    expect(res.tabroomChecked).toBe(false);
  });

  it('stops when a page starts arriving and then stalls (half-open)', async () => {
    modeFor = () => 'halfopen';
    const t0 = Date.now();
    const res = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(Date.now() - t0).toBeLessThan(LIMIT_MS * 2);
    expect(requests).toHaveLength(1);
    expect(res.tabroomUnreachable).toBe(true);
  });

  it('a paradigm lookup queued behind a dead request fails fast instead of waiting its own turn to time out', async () => {
    modeFor = () => 'blackhole';
    const dec = resolveTeamDecisionsFromTabroom(query, opts());
    await new Promise((r) => setTimeout(r, 50));
    const t1 = Date.now();
    const par = fetchJudgeParadigm({ name: 'Jane Smith' }, opts()).then(
      () => 'ok',
      (e: Error) => e.message,
    );
    const [, p] = await Promise.all([dec, par]);
    expect(p).toBe('tabroom_unreachable');
    expect(Date.now() - t1).toBeLessThan(LIMIT_MS + 200);
    // The paradigm lookup never sent a request of its own to the dead server.
    expect(requests).toHaveLength(1);
  });

  it('waits out a short cool-down, then sends one quiet probe and resumes normal service', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    modeFor = () => 'blackhole';
    await resolveTeamDecisionsFromTabroom(query, opts());
    expect(requests).toHaveLength(1);

    // Tabroom is back, but during the cool-down nothing is sent.
    modeFor = () => 'ok';
    const during = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(during.tabroomUnreachable).toBe(true);
    await expect(fetchJudgeParadigm({ name: 'Jane Smith' }, opts())).rejects.toThrow('tabroom_unreachable');
    expect(requests).toHaveLength(1);

    // After the cool-down, the next request is the probe; it works, so everything after it goes too.
    now += TABROOM_COOLDOWN_MS + 1;
    const par = await fetchJudgeParadigm({ name: 'Jane Smith' }, opts());
    expect(par.cached).toBe(false);
    expect(requests).toHaveLength(2);
    const after = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(after.tabroomChecked).toBe(true);
    expect(after.tabroomUnreachable).toBe(false);
    expect(after.decisions.g4).toEqual(expect.objectContaining({ outcome: 'W' }));
  });

  it('during the cool-down, a saved paradigm is still shown, as on main', async () => {
    const mem = new Map<string, unknown>();
    const store = {
      getCache: async (b: string, k: string) => (mem.has(`${b}:${k}`) ? mem.get(`${b}:${k}`) : null),
      setCache: async (b: string, k: string, v: unknown) => void mem.set(`${b}:${k}`, v),
    };
    const saved = await fetchJudgeParadigm({ name: 'Jane Smith' }, { ...opts(), store });
    expect(saved.cached).toBe(false);
    modeFor = () => 'blackhole';
    await resolveTeamDecisionsFromTabroom(query, opts());
    const n = requests.length;
    const again = await fetchJudgeParadigm({ name: 'Jane Smith' }, { ...opts(), store });
    expect(again.cached).toBe(true);
    expect(requests).toHaveLength(n);
  });

  it('a probe that fails starts another cool-down without a burst of retries', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    modeFor = () => 'drop';
    await resolveTeamDecisionsFromTabroom(query, opts());
    now += TABROOM_COOLDOWN_MS + 1;
    await expect(fetchJudgeParadigm({ name: 'Jane Smith' }, opts())).rejects.toThrow();
    expect(requests).toHaveLength(2);
    await expect(fetchJudgeParadigm({ name: 'Jane Smith' }, opts())).rejects.toThrow('tabroom_unreachable');
    expect(requests).toHaveLength(2);
  });

  it('a slow but working Tabroom still answers in full and trips nothing', async () => {
    modeFor = () => ({ slowMs: LIMIT_MS * 0.6 });
    const res = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(res.tabroomChecked).toBe(true);
    expect(res.tabroomUnreachable).toBe(false);
    expect(res.decisions.g4).toEqual(expect.objectContaining({ outcome: 'W' }));
    // All four tournaments were searched, as today.
    for (const name of ['Glenbrooks', 'Harvard', 'Blake', 'Minneapple']) {
      expect(requests.some((u) => isSearch(u, name))).toBe(true);
    }
  });

  it('an ordinary error page for one tournament still moves on to the next, as today', async () => {
    modeFor = () => 'ok';
    const orig = server.listeners('request')[0] as http.RequestListener;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      if (isSearch(req.url || '', 'Harvard')) {
        requests.push(req.url || '');
        res.writeHead(500);
        res.end('oops');
        return;
      }
      orig(req, res);
    });
    const res = await resolveTeamDecisionsFromTabroom(query, opts());
    expect(res.tabroomChecked).toBe(true);
    expect(res.tabroomUnreachable).toBe(false);
    expect(requests.some((u) => isSearch(u, 'Minneapple'))).toBe(true);
  });
});

describe('saved Tabroom results when Tabroom stops answering', () => {
  // Four tournaments, each with its own pages, so each can be cached or not on its own.
  const TOURNS = ['Glenbrooks', 'Harvard', 'Blake', 'Minneapple'];
  const idOf = (name: string) => 41001 + TOURNS.indexOf(name);
  function multiPage(url: string): string {
    const q = new URL(url, 'http://x').searchParams;
    if (url.includes('/index/search.mhtml')) {
      const name = TOURNS.find((t) => (q.get('search') || '').startsWith(t)) || '';
      return `<table><tr><td>Tournament</td><td><a href="/index/tourn/main.mhtml?tourn_id=${idOf(name)}">${name} Invitational</a></td><td>IL</td><td>11/22/2025</td></tr></table>`;
    }
    const id = q.get('tourn_id') || '';
    if (url.includes('/results/index.mhtml')) return `<select name="event_id"><option value="1002">Varsity Public Forum</option></select>`;
    if (url.includes('ranked_list.mhtml')) {
      return `<table><thead><tr><th>Wins</th><th>Name</th><th>Code</th><th>School</th></tr></thead><tbody><tr><td>5</td>
        <td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=${id}&entry_id=7">Fong &amp; Zhou</a></td>
        <td><a href="/index/tourn/postings/entry_record.mhtml?tourn_id=${id}&entry_id=7">Cranbrook FZ</a></td><td>Cranbrook</td></tr></tbody></table>`;
    }
    if (url.includes('entry_record.mhtml')) {
      const n = Number(id) - 41000;
      return `<h4>Results</h4><table><tr class="yellowrow"><td colspan="10"></td></tr>
        <tr class="row"><td rowspan="1">Round 1</td><td rowspan="1">Aff</td><td rowspan="1">vs Opp ${n}</td><td>Judge, A</td><td>${n % 2 ? 'W' : 'L'}</td></tr></table>`;
    }
    return '<html></html>';
  }
  const roundIn = (t: string) => ({ id: t, tournament: t, round: '1', side: 'A', opponent: `Opp ${TOURNS.indexOf(t) + 1}`, judge: 'A Judge' });
  function memStore() {
    const mem = new Map<string, unknown>();
    return {
      getCache: async (b: string, k: string) => (mem.has(`${b}:${k}`) ? mem.get(`${b}:${k}`) : null),
      setCache: async (b: string, k: string, v: unknown) => void mem.set(`${b}:${k}`, v),
    };
  }
  const q4 = { caselist: 'hspf26', school: 'Cranbrook', team: 'FoZh', debaters: ['Fong', 'Zhou'] };

  it('cached, dead, cached, uncached: uses every saved result, waits for only the one dead request', async () => {
    pageImpl = multiPage;
    const store = memStore();
    // Glenbrooks and Blake were looked up earlier, so their pages are saved.
    const warm = await resolveTeamDecisionsFromTabroom({ ...q4, rounds: [roundIn('Glenbrooks'), roundIn('Blake')] }, { ...opts(), store });
    expect(warm.decisions).toEqual({
      Glenbrooks: expect.objectContaining({ outcome: 'W' }),
      Blake: expect.objectContaining({ outcome: 'W' }),
    });
    expect(warm.tabroomChecked).toBe(true);

    // Now Tabroom never answers.
    modeFor = () => 'blackhole';
    requests = [];
    const t0 = Date.now();
    const res = await resolveTeamDecisionsFromTabroom({ ...q4, rounds: TOURNS.map(roundIn) }, { ...opts(), store });
    const ms = Date.now() - t0;
    // Same decisions main finds offline: both saved wins, nothing for the two that need Tabroom.
    expect(res.decisions).toEqual({
      Glenbrooks: expect.objectContaining({ outcome: 'W' }),
      Harvard: null,
      Blake: expect.objectContaining({ outcome: 'W' }),
      Minneapple: null,
    });
    expect(res.tabroomUnreachable).toBe(true);
    expect(res.tabroomChecked).toBe(false);
    // One dead request (Harvard); Minneapple fails at once without a request of its own.
    expect(requests).toHaveLength(1);
    expect(ms).toBeLessThan(LIMIT_MS * 2);
  });
});

describe('openCaselist team cache after a failed request', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const round = { round_id: 1, tournament: 'TOC', round: '1', side: 'A', opponent: 'X', judge: 'J' };
  const cite = { cite_id: 2, round_id: 1, title: '1AC', cites: 'Smith 24', side: 'A' };

  // Same as the team bucket in store.cjs: entries expire after 5 minutes.
  function ttlStore() {
    const mem = new Map<string, { v: unknown; until: number }>();
    return {
      getCache: async (b: string, k: string) => {
        const e = mem.get(`${b}:${k}`);
        return e && Date.now() < e.until ? e.v : null;
      },
      setCache: async (b: string, k: string, v: unknown, ttl?: number) =>
        void mem.set(`${b}:${k}`, { v, until: Date.now() + (Number.isFinite(ttl) ? (ttl as number) : 5 * 60_000) }),
    };
  }
  type Part = 'team' | 'rounds' | 'cites';
  const PARTS: Part[] = ['team', 'rounds', 'cites'];
  const subsets: Part[][] = [[], ['team'], ['rounds'], ['cites'], ['team', 'rounds'], ['team', 'cites'], ['rounds', 'cites'], PARTS];
  const view = (r: { notes: string; rounds: Array<{ judge: string }>; cites: Array<{ title: string }> }) => ({
    team: r.notes,
    rounds: r.rounds.map((x) => x.judge),
    cites: r.cites.map((x) => x.title),
  });
  const valueOf = (part: Part, ver: 'old' | 'new') =>
    part === 'team' ? `${ver} notes` : part === 'rounds' ? [ver] : [`${ver} cite`];
  const emptyOf = (part: Part) => (part === 'team' ? '' : []);

  for (const warm of [false, true]) {
    for (const failed of subsets) {
      it(`${warm ? 'warm' : 'cold'} cache, ${failed.join('+') || 'nothing'} dropped: keeps what arrived and what was saved`, async () => {
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const store = ttlStore();
        let ver: 'old' | 'new' = 'old';
        let down: Part[] = [];
        const fetchImpl = async (url: string) => {
          const part: Part = url.endsWith('/rounds') ? 'rounds' : url.endsWith('/cites') ? 'cites' : 'team';
          if (down.includes(part)) throw new TypeError('fetch failed');
          if (part === 'rounds') return json([{ ...round, judge: ver }]);
          if (part === 'cites') return json([{ ...cite, title: `${ver} cite` }]);
          return json({ name: 'AB', notes: `${ver} notes` });
        };
        const open = async (refresh = false) => view(await getTeam('tok', 'hspf26', 'HM', 'AB', { store, fetchImpl, refresh }));

        if (warm) await open();
        now += 1000;
        ver = 'new';
        down = failed;
        const first = await open(warm);
        // Arrived parts are new. A dropped part keeps the saved value if there was one, else it is empty, as on main.
        const expected = Object.fromEntries(
          PARTS.map((p) => [p, failed.includes(p) ? (warm ? valueOf(p, 'old') : emptyOf(p)) : valueOf(p, 'new')]),
        );
        expect(first).toEqual(expected);

        // Reopen with the network down: never less than what the refresh showed (main shows the same or less).
        down = PARTS;
        now += 1000;
        expect(await open()).toEqual(expected);

        // A minute later, still down: still shown from the cache.
        now += 61_000;
        expect(await open()).toEqual(expected);

        // Network back once the saved team expires (5 minutes, as on main): everything is new.
        down = [];
        now += 5 * 60_000;
        expect(await open()).toEqual(Object.fromEntries(PARTS.map((p) => [p, valueOf(p, 'new')])));
      });
    }
  }

  it('an empty answer from a dropped request never replaces a saved list, even on refresh', async () => {
    const store = ttlStore();
    let drop = false;
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/cites')) {
        if (drop) throw new TypeError('fetch failed');
        return json([cite]);
      }
      if (url.endsWith('/rounds')) return json([round]);
      return json({ name: 'AB', notes: 'n' });
    };
    await getTeam('tok', 'hspf26', 'HM', 'AB', { store, fetchImpl });
    drop = true;
    const res = await getTeam('tok', 'hspf26', 'HM', 'AB', { store, fetchImpl, refresh: true });
    expect(res.cites).toHaveLength(1);
    const again = await getTeam('tok', 'hspf26', 'HM', 'AB', { store, fetchImpl });
    expect(again.cites).toHaveLength(1);
  });

  it('a dropped team request with empty saved notes still shows the notes from the team list, as on main', async () => {
    const store = ttlStore();
    let drop = false;
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/rounds')) return json([round]);
      if (url.endsWith('/cites')) return json([cite]);
      if (drop) throw new TypeError('fetch failed');
      return json({ name: 'AB', notes: '' });
    };
    await getTeam('tok', 'hspf26', 'HM', 'AB', { store, fetchImpl });
    drop = true;
    const res = await getTeam('tok', 'hspf26', 'HM', 'AB', {
      store,
      fetchImpl,
      refresh: true,
      fallbackTeam: { name: 'AB', notes: 'Email chain: ab@example.com' },
    });
    expect(res.notes).toBe('Email chain: ab@example.com');
  });

  it.each([
    ['newer list notes', '2026-12-26T11:00:00Z', 'Use new@example.com', 'Use new@example.com'],
    ['a newer list whose notes were cleared', '2026-12-26T11:00:00Z', '', ''],
    ['an older list', '2026-12-20T11:00:00Z', 'Older notes', 'Saved notes'],
  ])('a dropped team request keeps the newer of the saved details and the team list: %s', async (_what, updated_at, notes, want) => {
    const store = ttlStore();
    let drop = false;
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/teams')) return json([{ name: 'AB', updated_at, notes }]);
      if (url.endsWith('/teams/AB')) {
        if (drop) throw new TypeError('fetch failed');
        return json({ name: 'AB', updated_at: '2026-12-23T19:00:00Z', notes: 'Saved notes' });
      }
      return json([]);
    };
    const get = (refresh = false) => getTeam('tok', 'hspf26', 'HM', 'AB', { store, fetchImpl, refresh });
    await get();
    await caselist.listTeams('tok', 'hspf26', 'HM', { store, fetchImpl });
    drop = true;
    expect((await get(true)).notes).toBe(want);
    expect((await get()).notes).toBe(want); // and it's what gets saved
  });

  it('library sync does not count saved lists that did not arrive this time as enriched, as on main', async () => {
    const { syncRecentAndOpenEv } = caselist;
    const mem = new Map<string, unknown>();
    const store = {
      getCache: async (b: string, k: string) => (mem.has(`${b}:${k}`) ? mem.get(`${b}:${k}`) : null),
      setCache: async (b: string, k: string, v: unknown) => void mem.set(`${b}:${k}`, v),
      upsertLocalEntries: async () => ({ total: 0 }),
    };
    let drop = false;
    const teamBase = '/caselists/hspf26/schools/Cranbrook/teams/FoZh';
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/caselists/hspf26/recent')) {
        return json([{ round_id: 1, tournament: 'TOC', round: '1', side: 'A', opponent: 'X', school_name: 'Cranbrook', team_name: 'FoZh', updated_at: '2026-12-18T12:00:00Z' }]);
      }
      if (url.endsWith(`${teamBase}/rounds`) || url.endsWith(`${teamBase}/cites`)) {
        if (drop) throw new TypeError('fetch failed');
        return json(url.endsWith('/rounds') ? [round] : [cite]);
      }
      if (url.endsWith(teamBase)) return json({ name: 'FoZh', notes: '' });
      return json([]);
    };
    // Saved earlier; then a refresh where rounds and cites dropped keeps the saved lists.
    await getTeam('tok', 'hspf26', 'Cranbrook', 'FoZh', { store, fetchImpl });
    drop = true;
    const refreshed = await getTeam('tok', 'hspf26', 'Cranbrook', 'FoZh', { store, fetchImpl, refresh: true });
    expect(refreshed.rounds).toHaveLength(1);
    const res = await syncRecentAndOpenEv('tok', { caselists: ['hspf26'] }, { store, fetchImpl });
    expect(res.enrichedTeams).toBe(0);
    expect(await store.getCache('meta', 'enriched:hspf26/cranbrook/fozh')).toBeNull();
  });

  it('still caches a team whose rounds list the server answered with 404, as today', async () => {
    const store = ttlStore();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/rounds')) return json({ message: 'Not found' }, 404);
      if (url.endsWith('/cites')) return json([cite]);
      return json({ name: 'ErCh', notes: '' });
    });
    await getTeam('tok', 'hspf26', 'HM', 'ErCh', { store, fetchImpl });
    const calls = fetchImpl.mock.calls.length;
    await getTeam('tok', 'hspf26', 'HM', 'ErCh', { store, fetchImpl });
    expect(fetchImpl.mock.calls.length).toBe(calls);
  });
});

describe('what the app shows when Tabroom does not answer', () => {
  it('IPC passes tabroomUnreachable through and still fills decisions from caselist reports', async () => {
    modeFor = () => 'blackhole';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-tabroom-net-'));
    try {
      const handlers = new Map<string, (ev: unknown, payload: unknown) => Promise<unknown>>();
      const { store } = registerDebateIpc(
        { handle: (ch: string, fn: (ev: unknown, payload: unknown) => Promise<unknown>) => void handlers.set(ch, fn) },
        {
          userDataDir: dir,
          fetchImpl,
          safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: (p: string) => Buffer.from(p, 'utf8'),
            decryptString: (b: Buffer) => b.toString('utf8'),
          },
        },
      );
      await store.setAuth({ email: 'd@example.com', caselistToken: 'tok', tabroomCookies: 'TabroomToken=x' });
      const res = (await handlers.get('falcon:debate-resolve-decisions')!({}, {
        ...query,
        rounds: [
          { ...query.rounds[0], report: '1AC -- Econ\n[L]' },
          query.rounds[1],
        ],
      })) as { ok: boolean; tabroomChecked: boolean; tabroomUnreachable: boolean; decisions: Record<string, { source: string } | null> };
      expect(res.ok).toBe(true);
      expect(res.tabroomUnreachable).toBe(true);
      expect(res.tabroomChecked).toBe(false);
      expect(res.decisions.g4).toEqual(expect.objectContaining({ outcome: 'L', source: 'report' }));
      expect(res.decisions.h1).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failed paradigm lookup says Tabroom did not answer', () => {
    expect(formatError(new Error('tabroom_unreachable')).error).toBe('tabroom_unreachable');
    expect(friendlyDebateError('tabroom_unreachable')).toBe("Tabroom didn't answer. Try again in a minute.");
  });
});
