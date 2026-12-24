import { formatDateTime } from './util.js';

export const AUDIT_COFFEE_BAR = Object.freeze({
  1: 5,
  2: 10,
  3: 15,
  4: 20,
  5: 25,
  6: 30,
  7: 30,
  8: 30,
  9: 35,
  10: 40,
  11: 45,
  12: 50,
});

const AUDIT_TZ_OFFSET_MS = 3 * 3600 * 1000; // Indian/Antananarivo (UTC+3 fixed)
const DEFAULT_DAILY_LIMIT_MS = 30 * 60 * 1000;
export const DEFAULT_PAUSE_CAFE_PRESENCE_ID = 'f95ed16b-ace8-11ef-8730-0267ee5b37ba';
export const DEFAULT_READY_PRESENCE_ID = '734966bb-e646-46c3-a122-617765e92f89';
export const DEFAULT_CHAT_PRESENCE_ID = 'a0ff49ef-ace9-11ef-8730-0267ee5b37ba';
const LUNCH_RE = /lunch|d[ée]jeuner/i;
const COFFEE_RE = /caf[ée]|coffee/i;
const NON_COFFEE_WITHDRAWAL_RE = /coaching|r[ée]union|meeting|brief|panne|outage|incident|indisponib|formation|training|connexion|logged\s*out/i;

export function normText(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normCompact(s) {
  return normText(s).replace(/\s+/g, '');
}

function tokensOf(s) {
  return normText(s).split(/[^a-z0-9]+/).filter(Boolean);
}

function stateFirstname(name) {
  const s = String(name || '');
  const m = s.match(/^(.+?)\s+WEB_PST\d+_\d+/i);
  return m ? m[1].trim() : s.split(/\s+/)[0] || '';
}

export function todayAntananarivoISO(nowMs = Date.now()) {
  return new Date(nowMs + AUDIT_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export function dayBoundsAntananarivo(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  const start = Date.UTC(y, m - 1, d) - AUDIT_TZ_OFFSET_MS;
  return { start, end: start + 86400 * 1000 };
}

/**
 * Exact replica of worker/index.js AUDIT_COFFEE_BAR quota rule based on planned PROD minutes.
 */
export function computeGrantedPauseMs(prodMin, fallbackMs = DEFAULT_DAILY_LIMIT_MS) {
  const m = Number(prodMin);
  if (!Number.isFinite(m) || m < 60) return fallbackMs;
  const hrs = Math.min(12, Math.max(1, Math.floor(m / 60)));
  return (AUDIT_COFFEE_BAR[hrs] || 30) * 60 * 1000;
}

/**
 * Parses Vonage duration strings like "1h 12m", "4m 30s", "42s", "00:04:30".
 */
export function parseVonageDurationMs(txt) {
  const raw = String(txt || '').trim();
  if (!raw) return 0;
  let totalSec = 0;
  let matched = false;
  const unitRe = /(\d+)\s*(w|d|h|m|s)\b/gi;
  const mult = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  let m;
  while ((m = unitRe.exec(raw)) !== null) {
    const unit = m[2].toLowerCase();
    if (mult[unit]) {
      totalSec += Number(m[1]) * mult[unit];
      matched = true;
    }
  }
  if (matched) return totalSec * 1000;

  const colon = raw.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (colon) {
    return (Number(colon[1] || 0) * 3600 + Number(colon[2]) * 60 + Number(colon[3])) * 1000;
  }
  return 0;
}

export function isLunchLabel(label) {
  return LUNCH_RE.test(String(label || ''));
}

export function isPauseCafeLabel(label) {
  return COFFEE_RE.test(normText(label));
}

export function isAwayPausePresence(categoryType, presenceState) {
  const cat = normText(categoryType);
  const st = normText(presenceState);
  if (cat === 'loggedout' || st.includes('logged out') || st.includes('deconnex')) return false;
  if (st === 'connexion' || st === 'ready') return false;
  if (cat === 'away') return true;
  return COFFEE_RE.test(st) || LUNCH_RE.test(st) || st.includes('pause');
}

export function createVonageBridge({
  workerOrigin,
  directory = null,
  fetchImpl = (...args) => fetch(...args),
  nowFn = () => Date.now(),
  stateCacheMs = 2500,
  timelinesCacheMs = 6000,
  effCacheMs = 15000,
  resultWaitMs = 12000,
} = {}) {
  const origin = String(workerOrigin || '').replace(/\/+$/, '');
  const cache = {
    state: { ts: 0, data: null, pending: null },
    timelines: { ts: 0, date: '', data: null, pending: null },
    eff: { ts: 0, date: '', data: null, pending: null },
    presenceDefs: [],
    optimistic: new Map(),
    uniqueFirstnames: null,
  };

  function getUniqueFirstnameMap() {
    if (cache.uniqueFirstnames) return cache.uniqueFirstnames;
    const map = new Map();
    const agents = directory ? directory.listAgents('') : [];
    for (const a of agents) {
      for (const tok of tokensOf(a.name)) {
        const k = normCompact(tok);
        if (!k || k.length < 3) continue;
        if (!map.has(k)) map.set(k, String(a.id));
        else if (map.get(k) !== String(a.id)) map.set(k, null);
      }
    }
    cache.uniqueFirstnames = map;
    return map;
  }

  function matchAgentRecord(agentInfo, list, getNum, getName) {
    if (!agentInfo || !Array.isArray(list) || !list.length) return null;
    const aid = String(agentInfo.agentId || agentInfo.id || '').trim();
    const login = normText(agentInfo.login || '');
    const pst = login.match(/web_pst(\d+)_(\d+)/i);

    if (aid) {
      const byNum = list.find((item) => String(getNum(item) || '').trim() === aid);
      if (byNum) return byNum;
    }

    if (login) {
      const exact = list.find((item) => normText(getName(item)) === login);
      if (exact) return exact;
      const sub = list.find((item) => {
        const nm = normText(getName(item));
        return nm && (nm.includes(login) || login.includes(nm));
      });
      if (sub) return sub;
    }

    if (pst) {
      const pstRe = new RegExp(`web_pst${pst[1]}_${pst[2]}\\b`, 'i');
      const byPst = list.find((item) => pstRe.test(String(getName(item) || '')));
      if (byPst) return byPst;
    }

    if (aid) {
      const uniq = getUniqueFirstnameMap();
      for (const item of list) {
        const fn = normCompact(stateFirstname(getName(item) || ''));
        if (fn && uniq.get(fn) === aid) return item;
      }
    }

    const compactName = normCompact(agentInfo.name || '');
    if (compactName) {
      const byCivil = list.find((item) => normCompact(getName(item)) === compactName);
      if (byCivil) return byCivil;
    }

    return null;
  }

  async function safeJsonFetch(urlPath, init = {}, timeoutMs = 4500) {
    if (!origin) return null;
    try {
      const res = await fetchImpl(`${origin}${urlPath}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function getState(force = false) {
    const now = nowFn();
    if (!force && cache.state.data && now - cache.state.ts < stateCacheMs) {
      return cache.state.data;
    }
    if (cache.state.pending) return cache.state.pending;
    cache.state.pending = (async () => {
      const data = await safeJsonFetch('/state');
      if (data && Array.isArray(data.agents)) {
        if (Array.isArray(data.presence_defs) && data.presence_defs.length) {
          cache.presenceDefs = data.presence_defs;
        }
        cache.state.data = data;
        cache.state.ts = nowFn();
      }
      cache.state.pending = null;
      return data || cache.state.data;
    })();
    return cache.state.pending;
  }

  async function getTimelines(todayISO, force = false) {
    const now = nowFn();
    if (!force && cache.timelines.data && cache.timelines.date === todayISO && now - cache.timelines.ts < timelinesCacheMs) {
      return cache.timelines.data;
    }
    if (cache.timelines.pending && cache.timelines.date === todayISO) return cache.timelines.pending;
    cache.timelines.date = todayISO;
    cache.timelines.pending = (async () => {
      const data = await safeJsonFetch(`/timelines?date=${encodeURIComponent(todayISO)}`, {}, 5500);
      if (data && Array.isArray(data.agents)) {
        cache.timelines.data = data;
        cache.timelines.ts = nowFn();
      }
      cache.timelines.pending = null;
      return data || (cache.timelines.date === todayISO ? cache.timelines.data : null);
    })();
    return cache.timelines.pending;
  }

  async function getEfficiencyDay(todayISO, force = false) {
    const now = nowFn();
    if (!force && cache.eff.data && cache.eff.date === todayISO && now - cache.eff.ts < effCacheMs) {
      return cache.eff.data;
    }
    if (cache.eff.pending && cache.eff.date === todayISO) return cache.eff.pending;
    cache.eff.date = todayISO;
    cache.eff.pending = (async () => {
      const data = await safeJsonFetch(`/api/effisciency/compute?date=${encodeURIComponent(todayISO)}&days=1`, {}, 6000);
      if (data && Array.isArray(data.series)) {
        cache.eff.data = data;
        cache.eff.ts = nowFn();
      }
      cache.eff.pending = null;
      return data || (cache.eff.date === todayISO ? cache.eff.data : null);
    })();
    return cache.eff.pending;
  }

  function extractLiveState(agentInfo, stateJson, nowMs) {
    const empty = {
      matched: false,
      uuid: '',
      agentNumber: '',
      name: '',
      agentState: '',
      agentStateDuration: '',
      presenceState: '',
      presenceCategory: '',
      presenceStateDuration: '',
      presenceUpdated: '',
      isPause: false,
      isCoffeePause: false,
      isLunch: false,
      isLoggedOut: false,
      isReady: false,
      isOptimistic: false,
      startedAtMs: 0,
      elapsedMs: 0,
    };
    const agents = stateJson && Array.isArray(stateJson.agents) ? stateJson.agents : [];
    const matched = matchAgentRecord(agentInfo, agents, (a) => a?.agentNumber, (a) => a?.name);
    if (!matched) return empty;

    const uid = String(matched.uuid || '');
    let pState = String(matched.presenceState || '');
    let pCat = String(matched.presenceCategory || '');
    const pDurStr = String(matched.presenceStateDuration || '');
    const aState = String(matched.agentState || '');
    const aDurStr = String(matched.agentStateDuration || '');
    let pUpdated = String(matched.presenceUpdated || '');

    let pNorm = normText(pState);
    let isOptimistic = false;
    const opt = uid ? cache.optimistic.get(uid) : null;
    if (opt) {
      if (nowMs - opt.setAt >= 15000 || (pNorm && pNorm === normText(opt.description))) {
        cache.optimistic.delete(uid);
      } else {
        pState = opt.description;
        pCat = opt.categoryType || pCat;
        pUpdated = new Date(opt.setAt).toISOString();
        pNorm = normText(pState);
        isOptimistic = true;
      }
    }

    const catNorm = normText(pCat);
    const isLoggedOut = catNorm === 'loggedout' || pNorm.includes('logged out') || normText(aState).includes('logged out');
    const isReady = !isLoggedOut && (catNorm === 'ready' || pNorm === 'ready' || pNorm === 'pret');
    const isLunch = !isLoggedOut && isLunchLabel(pState);
    const isPause = isAwayPausePresence(pCat, pState);
    const isCoffeePause = isPause && !isLunch && !NON_COFFEE_WITHDRAWAL_RE.test(pNorm);

    let scrapeMs = Number(stateJson.last_agent_scrape || 0);
    if (scrapeMs > 0 && scrapeMs < 1e12) scrapeMs *= 1000;
    if (!Number.isFinite(scrapeMs) || scrapeMs <= 0) scrapeMs = nowMs;

    const parsedDurMs = parseVonageDurationMs(pDurStr || aDurStr);
    let startedAtMs = 0;
    const updParsed = pUpdated ? Date.parse(pUpdated) : NaN;
    if (!Number.isNaN(updParsed) && updParsed > 0) {
      startedAtMs = updParsed;
    } else if (parsedDurMs >= 0) {
      startedAtMs = Math.max(0, scrapeMs - parsedDurMs);
    }
    if (startedAtMs > nowMs) startedAtMs = nowMs;
    const elapsedMs = startedAtMs > 0 ? Math.max(0, nowMs - startedAtMs) : parsedDurMs;

    return {
      matched: true,
      uuid: uid,
      agentNumber: String(matched.agentNumber || ''),
      name: String(matched.name || ''),
      agentState: aState,
      agentStateDuration: aDurStr,
      presenceState: pState,
      presenceCategory: pCat,
      presenceStateDuration: pDurStr,
      presenceUpdated: pUpdated,
      isPause,
      isCoffeePause,
      isLunch,
      isLoggedOut,
      isReady,
      isOptimistic,
      startedAtMs,
      elapsedMs,
    };
  }

  function extractTimelineSummary(agentInfo, tlJson, todayISO, liveState, nowMs) {
    const empty = {
      matched: false,
      takenMs: 0,
      timelineBaseMs: 0,
      liveActiveCoffeeMs: 0,
      pauseEventsCount: 0,
    };
    const agents = tlJson && Array.isArray(tlJson.agents) ? tlJson.agents : [];
    const matched = matchAgentRecord(agentInfo, agents, (a) => a?.agentId, (a) => a?.name);
    if (!matched) {
      if (liveState && liveState.isCoffeePause && liveState.elapsedMs > 0) {
        return {
          matched: false,
          takenMs: liveState.elapsedMs,
          timelineBaseMs: 0,
          liveActiveCoffeeMs: liveState.elapsedMs,
          pauseEventsCount: 0,
        };
      }
      return empty;
    }

    const { start: dayS, end: dayE } = dayBoundsAntananarivo(todayISO);
    const tl = Array.isArray(matched.timeline) ? matched.timeline : [];

    // Replicate Worker audit rule (auComputeDetections coffee): !lo && p && !auIsLunchEv,
    // excluding explicit non-break work tags if any.
    let baseMs = 0;
    let pauseEventsCount = 0;
    let lastCoffeeEv = null;

    for (const ev of tl) {
      if (!ev || ev.lo || !ev.p) continue;
      if (isLunchLabel(ev.l)) continue;
      if (NON_COFFEE_WITHDRAWAL_RE.test(normText(ev.l))) continue;
      const s = Date.parse(ev.s);
      if (Number.isNaN(s) || s < dayS || s >= dayE) continue;
      const dur = Math.max(0, Number(ev.d) || 0);
      baseMs += dur;
      pauseEventsCount++;
      lastCoffeeEv = { s, d: dur, end: s + dur };
    }

    let takenMs = baseMs;
    let liveActiveCoffeeMs = 0;

    if (liveState && liveState.isCoffeePause && liveState.startedAtMs > 0) {
      const liveElapsed = Math.max(0, nowMs - liveState.startedAtMs);
      liveActiveCoffeeMs = liveElapsed;
      // Avoid double-counting if Timelines already recorded the currently open/latest pause segment.
      if (lastCoffeeEv && Math.abs(lastCoffeeEv.s - liveState.startedAtMs) <= 45000) {
        takenMs = baseMs - lastCoffeeEv.d + Math.max(lastCoffeeEv.d, liveElapsed);
      } else if (!lastCoffeeEv || lastCoffeeEv.end <= liveState.startedAtMs + 15000) {
        takenMs = baseMs + liveElapsed;
      }
    }

    return {
      matched: true,
      takenMs,
      timelineBaseMs: baseMs,
      liveActiveCoffeeMs,
      pauseEventsCount,
    };
  }

  function extractGrantedQuota(agentInfo, effJson, fallbackMs = DEFAULT_DAILY_LIMIT_MS) {
    const empty = {
      matched: false,
      planned: false,
      plannedMin: null,
      grantedMs: fallbackMs,
      source: 'default',
    };
    const series = effJson && Array.isArray(effJson.series) ? effJson.series : [];
    const dayEntry = series[0];
    const rows = dayEntry && Array.isArray(dayEntry.rows) ? dayEntry.rows : [];
    if (!rows.length) return empty;

    const aid = String(agentInfo?.agentId || agentInfo?.id || '').trim();
    const nm = normCompact(agentInfo?.name || '');
    const row = rows.find((r) => (aid && String(r.nice || '').trim() === aid))
      || (nm ? rows.find((r) => normCompact(r.name) === nm) : null);

    if (!row) return empty;

    const planned = Boolean(row.planned);
    const plannedMin = row.plannedMs != null ? Math.round(Number(row.plannedMs) / 60000) : 0;

    if (planned && plannedMin >= 60) {
      return {
        matched: true,
        planned: true,
        plannedMin,
        grantedMs: computeGrantedPauseMs(plannedMin, fallbackMs),
        source: 'planning',
      };
    }

    return {
      matched: true,
      planned,
      plannedMin,
      grantedMs: fallbackMs,
      source: 'default',
    };
  }

  async function getAgentVonageSummary(agentInfo, { force = false, fallbackLimitMs = DEFAULT_DAILY_LIMIT_MS } = {}) {
    const nowMs = nowFn();
    const todayISO = todayAntananarivoISO(nowMs);
    const [stateJson, tlJson, effJson] = await Promise.all([
      getState(force),
      getTimelines(todayISO, force),
      getEfficiencyDay(todayISO, force),
    ]);

    const liveState = extractLiveState(agentInfo, stateJson, nowMs);
    const timeline = extractTimelineSummary(agentInfo, tlJson, todayISO, liveState, nowMs);
    const granted = extractGrantedQuota(agentInfo, effJson, fallbackLimitMs);

    return {
      available: Boolean(stateJson || tlJson || effJson),
      hasTimelinesFeed: Boolean(tlJson && Array.isArray(tlJson.agents)),
      todayISO,
      serverNow: nowMs,
      liveState,
      timeline,
      granted,
    };
  }

  function findPresenceDef(defs = [], targetName = 'Pause cafe') {
    if (!Array.isArray(defs) || !defs.length) return null;
    const want = normText(targetName);
    const exact = defs.find((d) => normText(d?.description) === want);
    if (exact) return exact;
    if (COFFEE_RE.test(want)) {
      const partial = defs.find((d) => COFFEE_RE.test(normText(d?.description)));
      if (partial) return partial;
    }
    return null;
  }

  async function triggerPresenceSwitch(agentInfo, { targetName, defaultPresenceId, defaultCategoryType = '', release = false } = {}) {
    if (!origin) {
      return { attempted: false, ok: false, synced: false, error: 'worker_unconfigured' };
    }
    try {
      const stateJson = await getState(true);
      const agents = stateJson && Array.isArray(stateJson.agents) ? stateJson.agents : [];
      const matched = matchAgentRecord(agentInfo, agents, (a) => a?.agentNumber, (a) => a?.name);

      if (!matched) {
        return {
          attempted: true,
          ok: false,
          queued: false,
          synced: false,
          error: 'vonage_agent_not_found',
          message: 'Agent introuvable dans la session Vonage en cours.',
        };
      }

      const liveDefs = Array.isArray(stateJson?.presence_defs) && stateJson.presence_defs.length
        ? stateJson.presence_defs
        : cache.presenceDefs;
      const def = findPresenceDef(liveDefs, targetName);
      const targetDesc = (def && def.description) || targetName;
      const targetCat = (def && def.categoryType) || defaultCategoryType;
      const presenceIdPayload = (def && def.presenceId) || defaultPresenceId;

      const queued = await safeJsonFetch(
        '/api/presence',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            agent: matched.uuid || matched.name,
            agentName: matched.name,
            agentNumber: matched.agentNumber || '',
            presenceId: presenceIdPayload,
            presenceName: targetDesc,
            description: targetDesc,
            release: Boolean(release),
          }),
        },
        6000
      );

      if (!queued || !queued.id) {
        return {
          attempted: true,
          ok: false,
          queued: false,
          synced: false,
          error: 'worker_queue_failed',
          message: 'Impossible de transmettre la commande de statut à Vonage.',
        };
      }

      if (resultWaitMs <= 0) {
        return {
          attempted: true,
          ok: true,
          queued: true,
          synced: false,
          id: queued.id,
          agentName: matched.name,
          description: targetDesc,
        };
      }

      const deadline = nowFn() + resultWaitMs;
      const pollTimeout = Math.min(15000, Math.max(2000, resultWaitMs));
      const res = await safeJsonFetch(`/action_batch/result?id=${encodeURIComponent(queued.id)}`, {}, pollTimeout);
      if (res && res.status === 'done' && res.result) {
        cache.state.ts = 0; // force fresh scrape on next poll
        cache.timelines.ts = 0;
        const ok = Boolean(res.result.ok);
        const finalDesc = res.result.description || targetDesc;
        if (ok && matched.uuid) {
          cache.optimistic.set(String(matched.uuid), {
            description: finalDesc,
            categoryType: res.result.categoryType || targetCat,
            setAt: nowFn(),
          });
        }
        const errMsg = ok ? null : (res.result.error || 'vonage_patch_failed');
        return {
          attempted: true,
          ok,
          queued: true,
          synced: ok,
          id: queued.id,
          agentName: matched.name,
          description: finalDesc,
          released: res.result.released || null,
          error: errMsg,
          ...(errMsg ? { message: errMsg } : {}),
        };
      }

      return {
        attempted: true,
        ok: true,
        queued: true,
        synced: false,
        pending: nowFn() <= deadline,
        id: queued.id,
        agentName: matched.name,
        description: targetDesc,
      };
    } catch (err) {
      return {
        attempted: true,
        ok: false,
        queued: false,
        synced: false,
        error: err?.message || 'vonage_error',
      };
    }
  }

  function triggerStartPausePresence(agentInfo) {
    return triggerPresenceSwitch(agentInfo, {
      targetName: 'Pause cafe',
      defaultPresenceId: DEFAULT_PAUSE_CAFE_PRESENCE_ID,
      defaultCategoryType: 'Away',
      release: true,
    });
  }

  function triggerEndPausePresence(agentInfo) {
    const isChat = agentInfo?.canal
      ? normText(agentInfo.canal) === 'chat'
      : /^lot\s*4\b/i.test(normText(agentInfo?.lot || ''));
    return triggerPresenceSwitch(agentInfo, {
      targetName: isChat ? 'Chat' : 'Ready',
      defaultPresenceId: isChat ? DEFAULT_CHAT_PRESENCE_ID : DEFAULT_READY_PRESENCE_ID,
      defaultCategoryType: isChat ? 'ExtendedAway' : 'Ready',
      release: false,
    });
  }

  function resolveDirectoryAgent(rawName, rawId) {
    if (!directory) return null;
    const agents = directory.listAgents();
    if (!agents || !agents.length) return null;

    const idStr = String(rawId || '').trim();
    const rawStr = String(rawName || '').trim();
    const nRaw = normCompact(rawStr);
    const pstMatch = rawStr.match(/web_pst\d+_\d+/i);
    const pstStr = pstMatch ? normCompact(pstMatch[0]) : null;

    if (idStr) {
      const byId = agents.find((a) => String(a.id) === idStr);
      if (byId) return byId;
    }
    if (nRaw) {
      const byLogin = agents.find((a) => normCompact(a.login) === nRaw);
      if (byLogin) return byLogin;
    }
    if (pstStr) {
      const byPst = agents.find((a) => normCompact(a.login).includes(pstStr));
      if (byPst) return byPst;
    }
    if (nRaw) {
      const byCivil = agents.find((a) => normCompact(a.name) === nRaw);
      if (byCivil) return byCivil;
    }
    const fn = normCompact(stateFirstname(rawStr));
    if (fn && fn.length >= 3) {
      const uniq = getUniqueFirstnameMap();
      const uid = uniq.get(fn);
      if (uid) {
        const byUniq = agents.find((a) => String(a.id) === uid);
        if (byUniq) return byUniq;
      }
    }
    return null;
  }

  async function getManagerTimelinesOverview(todayISO, force = false) {
    const nowMs = nowFn();
    const [stateJson, tlJson, effJson] = await Promise.all([
      getState(force),
      getTimelines(todayISO, force),
      getEfficiencyDay(todayISO, force),
    ]);
    const { start: dayS, end: dayE } = dayBoundsAntananarivo(todayISO);
    const agentSummaries = new Map();

    const stateAgents = stateJson && Array.isArray(stateJson.agents) ? stateJson.agents : [];
    for (const sa of stateAgents) {
      const name = String(sa.name || '').trim();
      const num = String(sa.agentNumber || '').trim();
      const uuid = String(sa.uuid || '').trim();
      const pCat = normText(sa.presenceCategory || '');
      const pNorm = normText(sa.presenceState || '');
      const aState = normText(sa.agentState || '');
      const isLoggedOut = pCat === 'loggedout' || pNorm.includes('logged out') || aState.includes('logged out');

      const dirAgent = resolveDirectoryAgent(name, num);
      const canonicalName = dirAgent ? dirAgent.name : name;
      const canal = dirAgent ? dirAgent.canal : 'Chat';
      const lot = dirAgent ? dirAgent.lot : '';
      const agentId = dirAgent ? dirAgent.id : num;

      const live = !isLoggedOut
        ? extractLiveState({ agentId: dirAgent ? dirAgent.id : num, name: canonicalName, login: name }, stateJson, nowMs)
        : null;
      const initialLiveTakenMs = live && live.matched && live.isCoffeePause ? Math.max(0, Number(live.elapsedMs) || 0) : 0;

      const rec = {
        name: canonicalName,
        rawName: name,
        agentNumber: num,
        uuid,
        agentId,
        lot,
        canal,
        isLoggedOut,
        isOnline: !isLoggedOut,
        presenceState: String(sa.presenceState || ''),
        agentState: String(sa.agentState || ''),
        takenMs: initialLiveTakenMs,
        pauseCount: 0,
        live: live && live.matched ? live : null,
      };

      agentSummaries.set(canonicalName, rec);
      if (normCompact(canonicalName) !== normCompact(name)) {
        agentSummaries.set(name, rec);
      }
      if (num) {
        agentSummaries.set(num, rec);
      }
    }

    const tlAgents = tlJson && Array.isArray(tlJson.agents) ? tlJson.agents : [];
    const timelineEvents = [];

    for (const ta of tlAgents) {
      const aid = String(ta.agentId || '').trim();
      const name = String(ta.name || '').trim();
      const tl = Array.isArray(ta.timeline) ? ta.timeline : [];

      const dirAgent = resolveDirectoryAgent(name, aid);
      const canonicalName = dirAgent ? dirAgent.name : name;
      const canal = dirAgent ? dirAgent.canal : 'Chat';
      const lot = dirAgent ? dirAgent.lot : '';

      const matchingLive = matchAgentRecord(
        { agentId: dirAgent ? dirAgent.id : aid, name: canonicalName, login: name },
        stateAgents,
        (a) => a?.agentNumber,
        (a) => a?.name
      );
      const live = matchingLive
        ? extractLiveState({ agentId: dirAgent ? dirAgent.id : aid, name: canonicalName, login: name }, stateJson, nowMs)
        : null;

      let takenMs = 0;
      let pauseCount = 0;
      let lastTodayCoffeeEv = null;
      let openLiveEv = null;

      for (const ev of tl) {
        if (!ev || ev.lo || !ev.p) continue;
        if (isLunchLabel(ev.l)) continue;
        if (NON_COFFEE_WITHDRAWAL_RE.test(normText(ev.l))) continue;
        const s = Date.parse(ev.s);
        if (Number.isNaN(s)) continue;
        const dur = Math.max(0, Number(ev.d) || 0);
        const isToday = s >= dayS && s < dayE;

        // Open/ongoing live Pause cafe segment must NOT appear as TERMINÉ (—) in history or completedToday
        const isOpenLiveSeg = Boolean(
          isToday &&
          live &&
          live.isCoffeePause &&
          live.startedAtMs > 0 &&
          (
            (dur === 0 && Math.abs(s - live.startedAtMs) <= 180000) ||
            Math.abs(s - live.startedAtMs) <= 60000
          )
        );
        if (isOpenLiveSeg) {
          if (!openLiveEv || s >= openLiveEv.s) {
            openLiveEv = { s, d: dur, end: s + dur };
          }
          continue;
        }

        // Ignore sub-second/0ms Vonage artifacts that would render as '—' in TERMINÉ history
        if (dur <= 0) continue;

        if (isToday) {
          takenMs += dur;
          pauseCount++;
          lastTodayCoffeeEv = { s, d: dur, end: s + dur };
        }

        // Include events from today or within the last 24-48h window so history (50 dernières) shows faithful Vonage events
        if (s >= dayS - 86400 * 1000 && s < dayE) {
          timelineEvents.push({
            id: `TL_${s}_${aid || normCompact(canonicalName)}`,
            timestamp: formatDateTime(new Date(s), 'Indian/Antananarivo'),
            agentName: canonicalName,
            pauseType: String(ev.l || 'Pause cafe'),
            status: 'TERMINÉ',
            agentStatus: canal,
            lot,
            startUnix: String(s),
            endUnix: String(s + dur),
            startTxt: formatDateTime(new Date(s), 'Indian/Antananarivo'),
            endTxt: formatDateTime(new Date(s + dur), 'Indian/Antananarivo'),
            durationMs: dur,
            source: 'vonage_timeline',
          });
        }
      }

      if (live && live.isCoffeePause && live.startedAtMs > 0) {
        const liveElapsed = Math.max(0, nowMs - live.startedAtMs);
        if (openLiveEv) {
          takenMs += Math.max(openLiveEv.d, liveElapsed);
        } else if (!lastTodayCoffeeEv || lastTodayCoffeeEv.end <= live.startedAtMs + 15000) {
          takenMs += liveElapsed;
        }
      }

      let rec = agentSummaries.get(canonicalName) || agentSummaries.get(name) || (aid ? agentSummaries.get(aid) : null);
      if (rec) {
        rec.takenMs = takenMs;
        rec.pauseCount = pauseCount;
        if (live && live.matched) rec.live = live;
      } else {
        rec = {
          name: canonicalName,
          rawName: name,
          agentNumber: aid,
          uuid: '',
          agentId: dirAgent ? dirAgent.id : aid,
          lot,
          canal,
          isLoggedOut: true,
          isOnline: false,
          presenceState: 'Logged Out',
          agentState: 'Logged Out',
          takenMs,
          pauseCount,
          live,
        };
        agentSummaries.set(canonicalName, rec);
        if (canonicalName !== name) agentSummaries.set(name, rec);
        if (aid) agentSummaries.set(aid, rec);
      }
    }

    // Attach per-agent granted pause quota from today's planning (AUDIT_COFFEE_BAR)
    for (const rec of new Set(agentSummaries.values())) {
      const granted = extractGrantedQuota(
        { agentId: rec.agentId || rec.agentNumber, name: rec.name },
        effJson,
        DEFAULT_DAILY_LIMIT_MS
      );
      rec.grantedMs = granted.grantedMs;
      rec.plannedMin = granted.plannedMin;
      rec.quotaSource = granted.source;
    }

    timelineEvents.sort((a, b) => Number(b.startUnix) - Number(a.startUnix));

    return {
      available: Boolean(stateJson || tlJson),
      effAvailable: Boolean(effJson && Array.isArray(effJson.series)),
      todayISO,
      agentSummaries,
      timelineEvents,
    };
  }

  return {
    getState,
    getTimelines,
    getEfficiencyDay,
    matchAgentRecord,
    extractLiveState,
    extractTimelineSummary,
    extractGrantedQuota,
    getAgentVonageSummary,
    triggerStartPausePresence,
    triggerEndPausePresence,
    getManagerTimelinesOverview,
  };
}
