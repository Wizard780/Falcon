// IPC registration for Tabroom + openCaselist debate integration (falcon:debate-* channels).
const fs = require('node:fs/promises');
const path = require('node:path');
const { createDebateStore } = require('./store.cjs');
const {
  getTabroomSession,
  syncCookiesToPartition,
  clearPartitionCookies,
  loginTabroom,
  openInteractiveTabroomLogin,
  fetchTabroomUserProfile,
  fetchJudgeParadigm,
  isValidDisplayName,
  resolveTeamDecisionsFromTabroom,
} = require('./tabroom.cjs');
const {
  getRateLimitStatus,
  getRounds,
  decisionFromReport,
  listCaselists,
  listSchools,
  listTeams,
  listTeamsDetailed,
  searchTeamsZeroQuota,
  scoutOpponent,
  getTeam,
  syncRecentAndOpenEv,
  searchWiki,
  cancelSearch,
  downloadOpenSource,
  uploadRound,
} = require('./caselist.cjs');

const KNOWN_ERROR_CODES = new Set([
  'bad_login',
  'not_logged_in',
  'login_expired',
  'rate_limited',
  'tabroom_unreachable',
  'missing_judge_query',
  'missing_caselist',
  'missing_school',
  'missing_team_params',
  'bad_download_path',
  'file_too_large',
  'bad_upload_request',
  'upload_unknown',
  'interactive_login_unavailable',
]);

function formatError(err) {
  const msg = err && typeof err.message === 'string' ? err.message : String(err || 'unknown_error');
  let code = 'request_failed';
  if (
    KNOWN_ERROR_CODES.has(msg) ||
    msg.startsWith('caselist_rejected:') ||
    msg.startsWith('caselist_http_') ||
    msg.startsWith('caselist_login_http_') ||
    msg.startsWith('tabroom_http_') ||
    msg.startsWith('download_http_')
  ) {
    code = msg;
  } else if (err && typeof err.code === 'string' && err.code) {
    code = err.code;
  }
  const out = { ok: false, error: code, message: msg };
  if (err && Number.isFinite(err.waitMs)) out.waitMs = err.waitMs;
  return out;
}

function toAuthStatus(auth) {
  const hasCaselistToken = Boolean(auth && auth.caselistToken);
  const hasTabroomCookies = Boolean(auth && auth.tabroomCookies);
  return {
    loggedIn: hasCaselistToken || hasTabroomCookies,
    email: auth?.email || '',
    name: auth?.name || '',
    userId: auth?.userId ?? null,
    expires: auth?.caselistExpires ?? null,
    hasTabroomCookies,
    hasCaselistToken,
  };
}

const PROFILE_RETRY_COOLDOWN_MS = 60_000;
const PROFILE_HYDRATE_TIMEOUT_MS = 6_000;

function registerDebateIpc(ipcMain, { getWin, userDataDir, session, BrowserWindow, fetchImpl, flushDelayMs = 1500, safeStorage, localKey } = {}) {
  const store = createDebateStore(userDataDir, { flushDelayMs, safeStorage, localKey });
  const fetchOpt = fetchImpl ? { fetchImpl } : {};
  let partitionSynced = false;
  let legacyPartitionCleaned = false;
  let activeSearchSeq = 0;
  let authEpoch = 0;
  let profileHydration = null;
  let lastProfileAttempt = { key: '', at: 0 };

  const getSess = () => getTabroomSession(session);

  function resetProfileHydration() {
    authEpoch++;
    profileHydration = null;
    lastProfileAttempt = { key: '', at: 0 };
  }

  function needsProfileHydration(auth) {
    if (!auth || (!auth.caselistToken && !auth.tabroomCookies)) return false;
    const hasValidName = Boolean(isValidDisplayName(auth.name));
    const missingEmail = !auth.email && Boolean(auth.tabroomCookies);
    return !hasValidName || missingEmail;
  }

  async function hydrateAuthProfile(auth, startEpoch = authEpoch) {
    if (startEpoch !== authEpoch) return null;
    if (!needsProfileHydration(auth)) return auth;
    const key = `${startEpoch}:${auth.updatedAt || 0}:${auth.email || ''}:${Boolean(auth.tabroomCookies)}:${Boolean(auth.caselistToken)}`;
    if (profileHydration && profileHydration.key === key) {
      return profileHydration.promise;
    }
    const now = Date.now();
    if (lastProfileAttempt.key === key && now - lastProfileAttempt.at < PROFILE_RETRY_COOLDOWN_MS) {
      return auth;
    }

    const promise = (async () => {
      try {
        const profile = await fetchTabroomUserProfile(
          { tabroomCookies: auth.tabroomCookies, caselistToken: auth.caselistToken },
          { ...fetchOpt, timeoutMs: PROFILE_HYDRATE_TIMEOUT_MS },
        );
        if (startEpoch !== authEpoch) return null;

        const nextName = isValidDisplayName(auth.name) || profile.name || '';
        const nextEmail = auth.email || profile.email || '';
        if (nextName !== (auth.name || '') || nextEmail !== (auth.email || '')) {
          const merged = {
            ...auth,
            name: nextName,
            email: nextEmail,
          };
          if (startEpoch !== authEpoch) return null;
          await store.setAuth(merged);
          return merged;
        }
        lastProfileAttempt = { key, at: Date.now() };
        return auth;
      } catch {
        if (startEpoch === authEpoch) {
          lastProfileAttempt = { key, at: Date.now() };
        }
        return auth;
      }
    })().finally(() => {
      if (profileHydration && profileHydration.promise === promise) {
        profileHydration = null;
      }
    });

    profileHydration = { key, promise };
    return promise;
  }

  // Remove any legacy persisted Chromium partition left behind by older Falcon builds.
  async function cleanupLegacyPartition(force = false) {
    if (!userDataDir || (!force && legacyPartitionCleaned)) return;
    legacyPartitionCleaned = true;
    await fs.rm(path.join(userDataDir, 'Partitions', 'falcon-tabroom'), { recursive: true, force: true }).catch(() => {});
  }

  async function loadAuthSynced() {
    void cleanupLegacyPartition();
    const auth = await store.getAuth();
    if (auth && (auth.caselistToken || auth.tabroomCookies) && !partitionSynced) {
      partitionSynced = true;
      await syncCookiesToPartition(getSess(), auth).catch(() => {});
    }
    return auth;
  }

  async function requireCaselistToken() {
    const auth = await loadAuthSynced();
    if (!auth || !auth.caselistToken) throw new Error('not_logged_in');
    return auth.caselistToken;
  }

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, payload) => {
      try {
        const res = await fn(payload ?? {}, event);
        if (res && typeof res === 'object' && 'ok' in res) return res;
        return { ok: true, ...(res && typeof res === 'object' ? res : {}) };
      } catch (err) {
        return formatError(err);
      }
    });
  };

  // ---- Auth ----
  handle('falcon:debate-auth-status', async () => {
    const startEpoch = authEpoch;
    const auth = await loadAuthSynced();
    if (startEpoch !== authEpoch) return toAuthStatus(await loadAuthSynced());
    const hydrated = await hydrateAuthProfile(auth, startEpoch);
    if (startEpoch !== authEpoch) return toAuthStatus(await loadAuthSynced());
    return toAuthStatus(hydrated);
  });

  handle('falcon:debate-login', async ({ email, password }) => {
    await cleanupLegacyPartition();
    resetProfileHydration();
    const sess = getSess();
    const result = await loginTabroom({ email, password }, { sess, ...fetchOpt });
    const saved = await store.setAuth(result);
    partitionSynced = true;
    return toAuthStatus(saved);
  });

  handle('falcon:debate-login-window', async () => {
    const sess = getSess();
    const existing = await loadAuthSynced();
    const res = await openInteractiveTabroomLogin({
      BrowserWindow,
      sess,
      parent: typeof getWin === 'function' ? getWin() : null,
    });
    if (res.cancelled) {
      return { cancelled: true, ...toAuthStatus(existing) };
    }

    resetProfileHydration();
    let name = isValidDisplayName(existing?.name) || '';
    let email = existing?.email || '';
    if ((!name || !email) && (res.tabroomCookies || existing?.caselistToken)) {
      try {
        const profile = await fetchTabroomUserProfile(
          { tabroomCookies: res.tabroomCookies, caselistToken: existing?.caselistToken || '' },
          { ...fetchOpt },
        );
        if (!name && profile.name) name = profile.name;
        if (!email && profile.email) email = profile.email;
      } catch { /* best-effort */ }
    }

    const saved = await store.setAuth({
      ...(existing || {}),
      email,
      name,
      tabroomCookies: res.tabroomCookies,
      updatedAt: Date.now(),
    });
    partitionSynced = true;
    return { cancelled: false, ...toAuthStatus(saved) };
  });

  handle('falcon:debate-logout', async () => {
    activeSearchSeq++;
    resetProfileHydration();
    cancelSearch();
    await store.clearAuth();
    await clearPartitionCookies(getSess());
    await cleanupLegacyPartition(true);
    await store.clearCache();
    partitionSynced = false;
    return {};
  });

function toCaselistItem(c) {
  const name = String(c?.name ?? c?.slug ?? '').trim();
  return {
    name,
    label: String(c?.display_name ?? c?.label ?? name),
    event: c?.event ? String(c.event) : undefined,
    year: c?.year != null ? Number(c.year) : undefined,
    archived: Boolean(c?.archived),
  };
}

function toSchoolItem(s) {
  const name = String(s?.name ?? s?.slug ?? '').trim();
  return { name, label: String(s?.display_name ?? s?.label ?? name) };
}

function normalizeNotesText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n?/g, '\n').trim();
}

function toTeamItem(t, fallbackSchool = '') {
  const school = String(t?.school ?? t?.school_name ?? fallbackSchool ?? '').trim();
  const team = String(t?.team ?? t?.name ?? '').trim();
  const slots = [1, 2, 3, 4];
  const debaters = Array.isArray(t?.debaters)
    ? t.debaters
    : slots.map((n) => t?.[`debater${n}_last`]).filter(Boolean).map(String);
  const names = Array.isArray(t?.names)
    ? t.names
    : slots.map((n) => [t?.[`debater${n}_first`], t?.[`debater${n}_last`]].filter(Boolean).join(' ')).filter(Boolean);
  const notes = normalizeNotesText(t?.notes);
  return {
    school,
    schoolLabel: String(t?.schoolLabel ?? t?.school_display_name ?? school),
    team,
    label: String(t?.teamLabel ?? t?.display_name ?? t?.label ?? `${school} ${team}`.trim()),
    debaters,
    names,
    ...(notes ? { notes } : {}),
  };
}

function toRoundItem(r) {
  return {
    id: r.round_id ?? r.id ?? `${r.tournament || ''}:${r.round || ''}:${r.side || ''}`,
    side: String(r.side ?? ''),
    tournament: String(r.tournament ?? ''),
    round: String(r.round ?? ''),
    opponent: String(r.opponent ?? ''),
    judge: String(r.judge ?? ''),
    report: String(r.report ?? ''),
    opensource: r.opensource || null,
    video: r.video || null,
    updated: r.updated_at || r.created_at || r.updated || null,
    parsed: r.parsedReport || r.parsed || { own: [], final: [], result: null },
    decision: r.decision ?? decisionFromReport(r.report, r.side) ?? null,
  };
}

function toCiteItem(c) {
  return {
    id: c.cite_id ?? c.id ?? `${c.round_id || ''}:${c.title || ''}`,
    roundId: c.round_id ?? c.roundId ?? null,
    title: String(c.title ?? ''),
    cites: String(c.cites ?? c.text ?? ''),
    side: String(c.side ?? ''),
    tournament: String(c.tournament ?? ''),
    round: String(c.round ?? ''),
    opponent: String(c.opponent ?? ''),
    judge: String(c.judge ?? ''),
    updated: c.updated_at || c.created_at || c.updated || null,
  };
}

function toTeamData(res, fallbackSchool = '', fallbackTeam = '') {
  const notes = normalizeNotesText(
    typeof res?.notes === 'string' ? res.notes : res?.teamInfo?.notes
  );
  const teamMeta = res?.teamInfo
    ? toTeamItem(
        {
          ...res.teamInfo,
          school: res.teamInfo.school ?? res.teamInfo.school_name ?? res.school ?? fallbackSchool,
          team: res.teamInfo.team ?? res.teamInfo.name ?? res.team ?? fallbackTeam,
          notes,
        },
        res.school || fallbackSchool
      )
    : null;
  return {
    notes,
    notesUpdatedBy: res?.teamInfo?.updated_by ? String(res.teamInfo.updated_by) : null,
    notesUpdatedAt: res?.teamInfo?.updated_at ? String(res.teamInfo.updated_at) : null,
    team: teamMeta,
    rounds: (res?.rounds || []).map(toRoundItem),
    cites: (res?.cites || []).map(toCiteItem),
  };
}

function toLocalWikiHit(h) {
  const kind = h.kind || h.type || 'round';
  const type = ['file', 'cite', 'round', 'recent', 'openev', 'team'].includes(kind) ? kind : 'round';
  return {
    id: String(h.id || ''),
    type,
    source: 'local',
    caselist: String(h.caselist || ''),
    caselistLabel: String(h.caselistLabel || h.caselist || ''),
    school: String(h.school || ''),
    team: String(h.team || ''),
    teamLabel: String(h.teamLabel || `${h.schoolLabel || h.school || ''} ${h.team || ''}`.trim()),
    title: String(h.title || ''),
    snippet: String(h.snippet || ''),
    path: h.path ? String(h.path) : null,
    tournament: h.tournament ? String(h.tournament) : undefined,
    round: h.round ? String(h.round) : undefined,
    side: h.side ? String(h.side) : undefined,
    updatedAt: h.updatedAt ? new Date(h.updatedAt).toISOString() : null,
  };
}

function formatRateLimit(localIndexed = 0) {
  const rl = getRateLimitStatus();
  return {
    search: rl.search,
    api: rl.api,
    localIndexed,
  };
}

  // ---- Tabroom Rounds, Decisions & Judge Paradigms ----
  handle('falcon:debate-rounds', async ({ refresh } = {}) => {
    const auth = await loadAuthSynced();
    if (!auth || (!auth.caselistToken && !auth.tabroomCookies)) {
      throw new Error('not_logged_in');
    }
    return getRounds(auth, { store, refresh: refresh === true, ...fetchOpt });
  });

  handle('falcon:debate-resolve-decisions', async (payload) => {
    const auth = await loadAuthSynced();
    const res = await resolveTeamDecisionsFromTabroom(payload, {
      auth,
      store,
      refresh: payload?.refresh === true,
      ...fetchOpt,
    });
    const decisions = { ...(res.decisions || {}) };
    const rounds = Array.isArray(payload?.rounds) ? payload.rounds : [];
    for (const r of rounds) {
      if (!r || r.id == null) continue;
      const key = String(r.id);
      if (!decisions[key] && r.report) {
        const fromRep = decisionFromReport(r.report, r.side);
        if (fromRep) decisions[key] = fromRep;
      }
      if (!(key in decisions)) decisions[key] = null;
    }
    return {
      decisions,
      tabroomChecked: Boolean(res.tabroomChecked),
      tabroomUnreachable: Boolean(res.tabroomUnreachable),
      authRequired: Boolean(res.authRequired),
    };
  });

  handle('falcon:debate-paradigm', async ({ name, judgeId, refresh }) => {
    const auth = await loadAuthSynced();
    const paradigm = await fetchJudgeParadigm({ name, judgeId, refresh: refresh === true }, { auth, store, ...fetchOpt });
    return { paradigm };
  });

  // ---- Caselist Hierarchy & Zero-Quota Scouting ----
  handle('falcon:debate-caselists', async ({ archived }) => {
    const token = await requireCaselistToken();
    const raw = await listCaselists(token, { archived: archived === true }, { store, ...fetchOpt });
    const caselists = raw.map(toCaselistItem).filter((c) => c.name);
    return { caselists };
  });

  handle('falcon:debate-schools', async ({ caselist }) => {
    const token = await requireCaselistToken();
    const raw = await listSchools(token, caselist, { store, ...fetchOpt });
    const schools = raw.map(toSchoolItem).filter((s) => s.name);
    return { schools };
  });

  handle('falcon:debate-teams', async ({ caselist, school, detailed }) => {
    const token = await requireCaselistToken();
    const raw = detailed
      ? await listTeamsDetailed(token, caselist, school, { store, ...fetchOpt })
      : await listTeams(token, caselist, school, { store, ...fetchOpt });
    const teams = raw.map((t) => toTeamItem(t, school)).filter((t) => t.team);
    return { teams };
  });

  handle('falcon:debate-scout', async ({ caselist, opponent, includeTeam = true }) => {
    const token = await requireCaselistToken();
    const res = await scoutOpponent(
      token,
      { caselist, opponent, includeTeam: includeTeam !== false },
      { store, ...fetchOpt }
    );
    const caselistName = res.best?.caselist || caselist || '';
    const teamData = res.team
      ? toTeamData(res.team, res.best?.school, res.best?.name)
      : null;
    const baseMatch = res.best ? toTeamItem(res.best) : null;
    let match = baseMatch;
    if (baseMatch && teamData) {
      match = {
        ...baseMatch,
        ...(teamData.team?.debaters?.length && !baseMatch.debaters?.length ? { debaters: teamData.team.debaters } : {}),
        ...(teamData.team?.names?.length && !baseMatch.names?.length ? { names: teamData.team.names } : {}),
      };
      if (teamData.notes) match.notes = teamData.notes;
      else delete match.notes;
    }
    const candidates = (res.candidates || []).map((t) => toTeamItem(t));
    return {
      caselist: caselistName ? { name: caselistName, label: caselistName } : null,
      match,
      candidates,
      teamData,
    };
  });

  handle('falcon:debate-team', async ({ caselist, school, team, refresh }) => {
    const token = await requireCaselistToken();
    const res = await getTeam(token, caselist, school, team, {
      store,
      refresh: refresh === true,
      ...fetchOpt,
    });
    return toTeamData(res, school, team);
  });

  handle('falcon:debate-search-teams', async ({ caselist, query }) => {
    const token = await requireCaselistToken();
    const res = await searchTeamsZeroQuota(token, caselist, query, { store, ...fetchOpt });
    return {
      teams: (res.teams || []).map((t) => toTeamItem(t)),
    };
  });

  // ---- Local Index & Live Wiki Search ----
  handle('falcon:debate-search-local', async ({ query, caselists, limit }) => {
    const res = await store.searchLocalIndex({ query, caselists, limit });
    return {
      hits: (res.hits || []).map(toLocalWikiHit),
      totalIndexed: res.totalIndexed || 0,
    };
  });

  handle('falcon:debate-sync-index', async ({ caselist, caselists, year, enrichTeams, maxEnrichTeams, ifStale, force }) => {
    const token = await requireCaselistToken();
    return syncRecentAndOpenEv(
      token,
      {
        caselist,
        caselists,
        year,
        enrichTeams: enrichTeams !== false,
        maxEnrichTeams,
        ifStale: ifStale === true,
        force: force === true,
      },
      { store, ...fetchOpt }
    );
  });

  handle('falcon:debate-search-wiki', async ({ query, caselists, includeLocal = true, forceRefresh = false }, event) => {
    const token = await requireCaselistToken();
    const mySeq = ++activeSearchSeq;
    let localIndexedCount = (await store.localIndexStats()).count;
    const mapStatus = (s) => (s === 'cancelled' ? 'stopped' : s === 'splitting' ? 'searching' : s);
    const sendProgress = (p) => {
      if (mySeq !== activeSearchSeq) return;
      const target = (event && event.sender && !event.sender.isDestroyed())
        ? event.sender
        : (typeof getWin === 'function' ? getWin()?.webContents : null);
      if (target && !target.isDestroyed()) {
        target.send('falcon:debate-search-progress', {
          status: mapStatus(p.status),
          hits: p.hits || [],
          localHits: (p.localHits || []).map(toLocalWikiHit),
          rateLimit: formatRateLimit(localIndexedCount),
          done: p.done || 0,
          total: p.total || 0,
          waitingMs: p.waitingMs || 0,
          fromCache: Boolean(p.fromCache),
        });
      }
    };
    const res = await searchWiki(
      token,
      {
        query,
        caselists,
        includeLocal: includeLocal !== false,
        forceRefresh: forceRefresh === true,
        onProgress: sendProgress,
      },
      { store, ...fetchOpt }
    );
    localIndexedCount = (await store.localIndexStats()).count;
    return {
      status: res.stopped ? 'stopped' : 'done',
      hits: res.hits || [],
      localHits: (res.localHits || []).map(toLocalWikiHit),
      rateLimit: formatRateLimit(localIndexedCount),
      done: 1,
      total: 1,
      fromCache: Boolean(res.fromCache),
      full: Boolean(res.full),
      capped: res.capped ? (Array.isArray(caselists) ? caselists : []) : [],
      rateLimited: Boolean(res.rateLimited),
      waitMs: res.waitMs || 0,
    };
  });

  handle('falcon:debate-search-cancel', async () => {
    activeSearchSeq++;
    return { cancelled: cancelSearch() };
  });

  handle('falcon:debate-rate-limit', async () => {
    const stats = await store.localIndexStats();
    return { rateLimit: formatRateLimit(stats.count) };
  });

  // ---- Download & Upload ----
  handle('falcon:debate-download', async ({ path: filePath }) => {
    const token = await requireCaselistToken();
    return downloadOpenSource(token, filePath, fetchOpt);
  });

  handle('falcon:debate-upload', async ({
    caselist,
    event,
    school,
    team,
    tournament,
    round,
    side,
    opponent,
    judge,
    report,
    filename,
    data,
  }) => {
    const token = await requireCaselistToken();
    return uploadRound(
      token,
      { caselist, event, school, team, tournament, round, side, opponent, judge, report, filename, data },
      fetchOpt
    );
  });

  return { store };
}

module.exports = {
  registerDebateIpc,
  formatError,
  toAuthStatus,
};
