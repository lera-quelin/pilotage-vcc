/* ═══════════════════════════════════════════════════════════════════════
   MODULE AUDIT — onglet « Audit » (5 sous-onglets)
   1. Planning et effectif      — incohérences RH (profils actifs) × plannings
   2. Audit écart               — retards / gaps / absences / départs anticipés
   3. Audit des pauses          — déjeuner, pause café, sans pause prise
   4. Audit saisie écart sur Nice — centralisation des écarts validés
   5. Pannes impactantes recensées — historique des requalifications « Panne / Outage »

   Module isolé : lit en lecture seule les données existantes
   (window.ASSIDUITE : plans / profils / matching Liste Active / connStatus ;
   STATE.agent_timelines : Timelines Vonage) et n'altère aucun module existant.
   Synchronisation : Worker /api/audit (KV dédiée audit_state:<date>, TTL 7 j)
   + WebSocket StateHub canal « audit » (AUDIT_UPDATED) ; LocalStorage = repli.
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
'use strict';

/* ───────────────────────── 1. UTILITAIRES ───────────────────────── */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');
const TZ = { paris: 'Europe/Paris', mada: 'Indian/Antananarivo' };
const tzName = () => TZ[(window.ASSIDUITE && window.ASSIDUITE.S && window.ASSIDUITE.S.cfg && window.ASSIDUITE.S.cfg.tz) || 'paris'] || TZ.paris;
const todayISO = (tz) => new Date().toLocaleDateString('sv-SE', { timeZone: tz || tzName() });
const monthKeyOf = (iso) => iso.slice(5, 7) + iso.slice(0, 4);
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
/* Conversion minutes locales → timestamp absolu : déléguée à assiduite.js (même fuseau, même DST) */
function toAbs(iso, minutes, tz) {
  const A = window.ASSIDUITE;
  if (A && typeof A.toAbs === 'function') return A.toAbs(iso, minutes, tz || tzName());
  const [y, mo, d] = iso.split('-').map(Number);
  return new Date(`${y}-${pad(mo)}-${pad(d)}T00:00:00`).getTime() + minutes * 60000 - tzOffsetMs(tz || tzName());
}
function tzOffsetMs(tz) { try { return new Date(new Date().toLocaleString('sv-SE', { timeZone: tz })).getTime() - new Date(new Date().toLocaleString('sv-SE', { timeZone: 'UTC' })).getTime(); } catch (e) { return 0; } }
const fmtMin = (m) => (m == null || isNaN(m)) ? '—' : `${pad(Math.floor(((m % 1440) + 1440) % 1440 / 60))}:${pad(Math.round(((m % 1440) + 1440) % 1440 % 60))}`;
const fmtDurMs = (ms) => { if (ms == null || isNaN(ms) || ms < 0) return '—'; const s = Math.round(ms / 1000); return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`; };
const fmtDeltaSec = (sec) => (sec == null || isNaN(sec)) ? '—' : (sec < 0 ? '-' : '') + fmtDurMs(Math.abs(sec) * 1000);
const fmtAbsTime = (abs, tz) => (abs == null || isNaN(abs)) ? '—' : new Date(abs).toLocaleTimeString('fr-FR', { timeZone: tz || tzName(), hour: '2-digit', minute: '2-digit' });
const isLunchAct = (act) => /lunch|d[ée]jeuner/i.test(String(act || ''));
const isLunchEv = (ev) => /lunch|d[ée]jeuner/i.test(String((ev && ev.l) || ''));

/* ───────────────────────── 2. SYNCHRONISATION TEMPS RÉEL ─────────────────────────
   Source de vérité : Worker /api/audit (KV dédiée audit_state:<date>, TTL 7 j) +
   broadcast WebSocket StateHub « AUDIT_UPDATED » (canal ?channel=audit).
   LocalStorage = cache de repli en cas de coupure réseau temporaire uniquement.
   Fusion concurrente : chaque entrée est horodatée (`at`) — la plus récente gagne. */
const STORE_KEY = 'audit_state_v1';
const ST = { v: 1, decisions: {}, nice: {}, pannes: {} };
const SYNC = { status: 'init', ws: null, wsRetry: 0, pushTimer: 0, pending: new Map() };
const apiBase = () => (typeof API_BASE !== 'undefined' && API_BASE) ? API_BASE : (window.API_BASE || '');
function loadStore() { try { const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); if (s && s.v === 1) { ST.decisions = s.decisions || {}; ST.nice = s.nice || {}; ST.pannes = s.pannes || {}; } } catch (e) { /* stockage indisponible */ } }
function localMirror() { try { localStorage.setItem(STORE_KEY, JSON.stringify(ST)); } catch (e) { /* quota */ } }
function decision(uid) { return ST.decisions[uid] || (ST.decisions[uid] = {}); }

/* Tranche du state limitée à un jour (les uids portent la date : kind|date|agent) */
function sliceForDate(date) {
  const dec = {}, nice = {}, pannes = {};
  Object.entries(ST.decisions).forEach(([k, v]) => { if ((k.split('|')[1] || '') === date) dec[k] = v; });
  Object.entries(ST.nice).forEach(([k, v]) => { if ((v.date || '') === date) nice[k] = v; });
  Object.entries(ST.pannes).forEach(([k, v]) => { if ((v.date || '') === date) pannes[k] = v; });
  return { decisions: dec, nice, pannes };
}
/* Fusion d'un état distant : dernière écriture (at) gagne, jamais d'écrasement brutal */
function mergeRemote(date, state) {
  if (!state || typeof state !== 'object') return false;
  let changed = false;
  const take = (dst, src) => {
    Object.entries(src || {}).forEach(([k, v]) => {
      if (!v || typeof v !== 'object') return;
      const cur = dst[k];
      if (!cur || (v.at || 0) > (cur.at || 0)) { dst[k] = v; changed = true; }
    });
  };
  take(ST.decisions, state.decisions); take(ST.nice, state.nice); take(ST.pannes, state.pannes);
  if (changed) localMirror();
  return changed;
}
function paintSync() {
  const el = $('au-sync'); if (!el) return;
  const cfg = {
    init: ['au-wait', 'Synchronisation…'],
    on: ['au-ok', 'Synchronisé en temps réel'],
    off: ['au-off', 'Hors ligne — local']
  }[SYNC.status] || ['au-wait', 'Synchronisation…'];
  el.className = 'au-syncdot ' + cfg[0];
  el.innerHTML = `<i></i>${cfg[1]}`;
}
function saveStore(rerender) {
  localMirror();
  if (rerender) render();
  clearTimeout(SYNC.pushTimer);
  SYNC.pushTimer = setTimeout(() => pushDate(S.date), 300);
}
function pushDate(date) {
  if (!date || !apiBase()) return;
  const payload = { date, rev: Date.now(), state: sliceForDate(date) };
  SYNC.pending.set(date, payload);
  fetch(apiBase() + '/api/audit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); SYNC.pending.delete(date); if (SYNC.status !== 'on') { SYNC.status = 'on'; paintSync(); } })
    .catch(() => { SYNC.status = 'off'; paintSync(); scheduleRetry(); });
}
function scheduleRetry() {
  if (SYNC.wsRetry) return;
  SYNC.wsRetry = setTimeout(() => { SYNC.wsRetry = 0; flushPending(); connectWS(); }, 15000);
}
function flushPending() { SYNC.pending.forEach((p, date) => pushDate(date)); }
async function remoteLoad(date) {
  if (!date || !apiBase()) return;
  try {
    const r = await fetch(apiBase() + '/api/audit?date=' + encodeURIComponent(date), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    SYNC.status = 'on'; paintSync();
    if (j && j.found !== false && j.state && mergeRemote(date, j.state)) render();
  } catch (e) { SYNC.status = 'off'; paintSync(); }
}
function connectWS() {
  if (!apiBase() || SYNC.ws) return;
  try {
    const ws = new WebSocket(apiBase().replace(/^http/, 'ws') + '/state/ws?channel=audit');
    SYNC.ws = ws;
    ws.onopen = () => { SYNC.status = 'on'; paintSync(); flushPending(); };
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m && m.type === 'AUDIT_UPDATED' && m.date) {
          SYNC.status = 'on'; paintSync();
          if (mergeRemote(m.date, m.state) && m.date === S.date) render();
        }
      } catch (e) { /* message non Audit : ignoré */ }
    };
    ws.onclose = () => { SYNC.ws = null; SYNC.status = 'off'; paintSync(); scheduleRetry(); };
    ws.onerror = () => { try { ws.close(); } catch (e) { /* déjà fermé */ } };
  } catch (e) { SYNC.status = 'off'; paintSync(); scheduleRetry(); }
}

/* ───────────────────────── 2b. CALCUL SERVEUR (/api/audit/compute) ─────────────────────────
   Les détections affichées sont calculées par le Worker (GET /api/audit/compute) à partir
   de la base (planning parsé vcc_planning_parsed + Timelines du DO), avec l'horloge serveur
   et le fuseau Indian/Antananarivo : affichage iso entre tous les utilisateurs.
   Les détecteurs locaux (section 6) ne servent qu'au repli en cas d'indisponibilité. */
const COMPUTE = { cache: new Map(), pending: new Set() };
function computeFor(iso) { return COMPUTE.cache.get(iso) || null; }
function paintCalc() {
  const el = $('au-calc'); if (!el) return;
  const c = computeFor(S.date);
  if (c && c.data) { el.className = 'au-syncdot au-ok'; el.innerHTML = '<i></i>Calculs serveur — iso'; }
  else if (c && c.failed) { el.className = 'au-syncdot au-off'; el.innerHTML = '<i></i>Calculs locaux (serveur indispo)'; }
  else { el.className = 'au-syncdot au-wait'; el.innerHTML = '<i></i>Calculs serveur…'; }
}
function fetchCompute(iso) {
  if (!iso || !apiBase() || COMPUTE.pending.has(iso)) return Promise.resolve(null);
  COMPUTE.pending.add(iso);
  return fetch(apiBase() + '/api/audit/compute?date=' + encodeURIComponent(iso), { cache: 'no-store' })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(j => {
      if (j && j.date === iso && j.lates) COMPUTE.cache.set(iso, { data: j, failed: false });
      else COMPUTE.cache.set(iso, { data: null, failed: true });
      paintCalc();
      if (iso === S.date) render();
      return j || null;
    })
    .catch(() => {
      COMPUTE.cache.set(iso, { data: null, failed: true });
      paintCalc();
      if (iso === S.date) render();
      return null;
    })
    .finally(() => COMPUTE.pending.delete(iso));
}
/* Métadonnées de requalification/routage (côté client : elles pilotent l'UI, pas le calcul) */
const SRV_REQUAL = {
  late: { options: ['Vrai retard', 'Panne / Outage', 'Autre'], route: { 'Vrai retard': 'nice:retard', 'Panne / Outage': 'pannes:Retard' } },
  gap: { options: ['Consultation médicale', 'Formation Concentrix', 'Panne / Outage', 'Autre'], route: { 'Consultation médicale': 'nice:consultation', 'Panne / Outage': 'pannes:Gap' } },
  absence: { options: ['Absence confirmée', 'Anomalie planning'], route: { 'Absence confirmée': 'nice:absence' } },
  early: { options: ['Départ anticipé', 'Panne / Outage', 'Autre'], route: { 'Départ anticipé': 'nice:depart', 'Panne / Outage': 'pannes:Départ' } },
  lunch: { route: 'nice:retard' }
};
const SRV_REQUAL_KEY = { late: 'late', gaps: 'gap', absences: 'absence', early: 'early', lunch: 'lunch' };
function srvList(iso, key) {
  const c = computeFor(iso);
  const l = c && c.data && c.data[key];
  if (!Array.isArray(l)) return null;
  const rq = SRV_REQUAL[SRV_REQUAL_KEY[key]];
  return l.map(x => Object.assign({}, x, rq ? { requal: rq } : {}));
}
const latesFor = (iso) => srvList(iso, 'lates') || detectLates(iso);
const gapsFor = (iso) => srvList(iso, 'gaps') || detectGaps(iso);
const absencesFor = (iso) => srvList(iso, 'absences') || detectAbsences(iso);
const earlyFor = (iso) => srvList(iso, 'early') || detectEarlyOuts(iso);
const lunchFor = (iso) => srvList(iso, 'lunch') || detectLunchLate(iso);
const coffeeFor = (iso) => srvList(iso, 'coffee') || detectCoffee(iso);
const nopauseFor = (iso) => srvList(iso, 'nopause') || detectNoPause(iso);
const planAnomaliesFor = (iso) => {
  const c = computeFor(iso);
  if (c && c.data && c.data.plan) return c.data.plan;
  return detectPlanningAnomalies(iso);
};
const degradedBanner = (iso) => {
  const c = computeFor(iso);
  if (c && c.data) return '';
  return `<div class="au-card" style="border-color:#f59e0b"><div class="au-empty" style="color:#b45309">⚠ Calculs serveur indisponibles — affichage calculé localement, susceptible de différer d'un poste à l'autre.</div></div>`;
};

/* ───────────────────────── 3. ÉTAT UI ───────────────────────── */
const S = {
  date: null, sub: 'plan', built: false,
  archCache: new Map(), archPending: new Set(),   // Timelines archivées (/tl_arch) : parisKey → agents[]
  timer: null
};

/* ───────────────────────── 4. ACCÈS TIMELINES ───────────────────────── */
function liveAgents() {
  const T = (typeof STATE !== 'undefined' && STATE.agent_timelines);
  return (T && Array.isArray(T.agents)) ? T.agents : null;
}
function parisKeysOf(iso) {
  const tz = tzName();
  const keys = new Set();
  for (const mins of [0, 1439]) {
    try { keys.add(new Date(toAbs(iso, mins, tz)).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' })); } catch (e) { /* ignore */ }
  }
  return [...keys];
}
function liveWindowHas(iso) {
  /* Les Timelines temps réel couvrent 3 jours Paris (D-2 → aujourd'hui) :
     utilisables directement pour ces dates, sans dépendre des archives. */
  if (!liveAgents()) return false;
  const t = todayISO();
  for (let k = 0; k <= 2; k++) if (addDays(t, -k) === iso) return true;
  return false;
}
function tlAgentsFor(iso) {
  if (liveWindowHas(iso)) return liveAgents() || [];
  const keys = parisKeysOf(iso).filter(k => !S.archCache.has(k) && !S.archPending.has(k));
  if (keys.length && typeof API_BASE !== 'undefined') {
    keys.forEach(k => S.archPending.add(k));
    fetch(API_BASE + '/tl_arch?dates=' + encodeURIComponent(keys.join(',')))
      .then(r => r.ok ? r.json() : {})
      .then(j => { Object.entries((j && j.days) || {}).forEach(([k, v]) => S.archCache.set(k, (v && v.agents) || [])); })
      .catch(() => {})
      .finally(() => { keys.forEach(k => { if (!S.archCache.has(k)) S.archCache.set(k, []); S.archPending.delete(k); }); render(); });
    return [];
  }
  const out = [];
  parisKeysOf(iso).forEach(k => (S.archCache.get(k) || []).forEach(a => { if (!out.includes(a)) out.push(a); }));
  return out;
}
/* Archive Timelines absente pour cette date (hors fenêtre live) ? */
function archMissing(iso) {
  if (liveWindowHas(iso)) return false;
  const keys = parisKeysOf(iso);
  return keys.length > 0 && keys.every(k => S.archCache.has(k) && !(S.archCache.get(k) || []).length);
}
/* Index des timelines : agentId, WD résolu, prénom */
let tlIdx = { src: null, byId: new Map(), byWd: new Map(), byFn: new Map() };
function tlIndex(iso) {
  const agents = tlAgentsFor(iso);
  const src = liveWindowHas(iso) ? 'live:' + (((typeof STATE !== 'undefined') && STATE.agent_timelines && STATE.agent_timelines.server_ts) || 0) : 'arch:' + parisKeysOf(iso).map(k => S.archCache.has(k) ? 1 : 0).join('');
  if (tlIdx.src === src && tlIdx.byId.size) return tlIdx;
  const byId = new Map(), byWd = new Map(), byFn = new Map();
  const A = window.ASSIDUITE;
  for (const a of agents || []) {
    const evs = (a.timeline || []).filter(e => e && e.s && !e.lo);
    const loEvs = (a.timeline || []).filter(e => e && e.s && e.lo);
    if (!evs.length && !loEvs.length) continue;
    const entry = { name: a.name, evs, loEvs };
    byId.set(String(a.agentId), entry);
    const wd = (A && typeof A.resolveNiceId === 'function') ? A.resolveNiceId(a.name) : null;
    if (wd && !byWd.has(String(wd))) byWd.set(String(wd), entry);
    const fn = norm(String(a.name || '').split(/[\s,]/)[0] || '');
    if (fn && !byFn.has(fn)) byFn.set(fn, entry);
  }
  tlIdx = { src, byId, byWd, byFn };
  return tlIdx;
}
function tlEntryFor(rec, iso) {
  const idx = tlIndex(iso);
  const A = window.ASSIDUITE;
  const idKey = String((rec.wd || rec.nice || '') + '');
  if (idKey && idx.byId.has(idKey)) return idx.byId.get(idKey);
  if (idKey && idx.byWd.has(idKey)) return idx.byWd.get(idKey);
  const la = (A && typeof A.listeActiveEntry === 'function') ? A.listeActiveEntry(rec) : null;
  if (la) {
    if (idx.byId.has(String(la.nice))) return idx.byId.get(String(la.nice));
    if (idx.byWd.has(String(la.nice))) return idx.byWd.get(String(la.nice));
  }
  const fn = norm(String(rec.name || '').split(/[\s,]/)[0] || '');
  if (fn && idx.byFn.has(fn)) return idx.byFn.get(fn);
  return null;
}
/* Intervalles bornés au jour affiché (même logique que assiduite.syncTimelines) */
function tlIvs(entry, iso) {
  if (!entry) return [];
  const tz = tzName(), d0 = toAbs(iso, 0, tz), d1 = toAbs(iso, 1440, tz);
  const ivsAll = entry.evs.map(e => { const s = Date.parse(e.s); return (isNaN(s) || e.lo) ? null : [s, s + (e.d || 0)]; }).filter(Boolean);
  ivsAll.sort((x, y) => x[0] - y[0]);
  return ivsAll.filter(x => x[1] > d0 && x[0] < d1).map(x => [Math.max(x[0], d0), Math.min(x[1], d1)]);
}

/* ───────────────────────── 5. LIGNES DU JOUR (réplique allégée de dayRecords, en lecture seule) ───────────────────────── */
function ensureAssiduite() {
  const A = window.ASSIDUITE;
  if (!A) return null;
  if (!A.S.built && typeof A.init === 'function') { try { A.init(); } catch (e) { /* module indisponible */ } }
  return A;
}
function auditRecs(iso) {
  const A = ensureAssiduite(); if (!A) return [];
  const S2 = A.S, mk = monthKeyOf(iso), plan = S2.plans.get(mk), prof = S2.profils.get(mk) || S2.profilAny || null;
  const dm = plan ? plan.byDate.get(iso) : null;
  const out = [], used = new Set();
  if (dm) dm.forEach(rec => {
    const la = A.listeActiveEntry(rec);
    if (la && used.has(la.nice)) return;
    if (!la && used.has(rec.nice)) return;
    used.add(rec.nice); if (la) used.add(la.nice);
    const p = prof ? (prof.get(rec.nice) || (la && prof.get(la.nice)) || null) : null;
    out.push(Object.assign({}, rec, {
      inProfil: prof ? !!(prof.has(rec.nice) || (la && prof.has(la.nice))) : null,
      wd: (p && p.wd) || (la && la.w) || '', name: (la && la.n) || rec.name || rec.nice, laNice: la ? la.nice : null,
      conn: A.connStatus(Object.assign({}, rec, { wd: (p && p.wd) || (la && la.w) || '', name: (la && la.n) || rec.name || rec.nice }), iso)
    }));
  });
  return out;
}
/* Couverture « effectif » : agents des profils actifs sans planning ce jour */
function effectifSansPlanning(iso) {
  const A = ensureAssiduite(); if (!A) return { rows: [], hasProfil: false };
  const S2 = A.S, mk = monthKeyOf(iso), prof = S2.profils.get(mk) || S2.profilAny || null;
  const dm = (S2.plans.get(mk) || {}).byDate;
  const covered = new Set();
  if (dm && dm.get(iso)) dm.get(iso).forEach(rec => { const la = A.listeActiveEntry(rec); covered.add(rec.nice); if (la) covered.add(la.nice); });
  const rows = [];
  const pushRow = (nice, wd, name) => { if (!covered.has(nice)) rows.push({ nice, wd, name }); covered.add(nice); };
  if (prof) { prof.forEach((p) => { const la = A.listeActiveEntry(p); if (!la) return; pushRow(la.nice, p.wd || la.w, la.n); }); return { rows, hasProfil: true }; }
  const LA = A.LISTE_ACTIVE_AGENTS || {};
  Object.entries(LA).forEach(([nice, v]) => pushRow(nice, v.w, v.n));
  return { rows, hasProfil: false };
}

/* ───────────────────────── 6. DÉTECTEURS ───────────────────────── */
const COFFEE_BAR = { 1: 5, 2: 10, 3: 15, 4: 20, 5: 25, 6: 30, 7: 30, 8: 30, 9: 35, 10: 40, 11: 45, 12: 50 };
const coffeeAlloted = (prodMin) => { if (prodMin == null || prodMin < 60) return null; const h = Math.min(12, Math.floor(prodMin / 60)); return COFFEE_BAR[h] * 60000; };
const GAP_MIN_MS = 2 * 60000;
const LUNCH_STD_MS = 60 * 60000;
const NOPAUSE_WORK_MS = 60 * 60000;

function prodEndAbs(rec, iso) {
  const A = window.ASSIDUITE, tz = tzName();
  const prodEnds = (rec.segs || []).filter(s => s.fam === 'PROD' && s.e != null).map(s => toAbs(iso, s.e, tz));
  return prodEnds.length ? Math.max(...prodEnds) : (rec.shiftE != null ? toAbs(iso, rec.shiftE, tz) : null);
}

function detectLates(iso) {
  return auditRecs(iso).filter(r => r.planned && r.conn && r.conn.k === 'LATE').map(r => ({
    uid: `late|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice,
    kind: 'late', start: fmtMin(r.shiftS), end: fmtAbsTime(r.conn.first), durSec: r.conn.delta,
    requal: { options: ['Vrai retard', 'Panne / Outage', 'Autre'], route: { 'Vrai retard': 'nice:retard', 'Panne / Outage': 'pannes:Retard' } }
  }));
}
function detectGaps(iso) {
  /* Délogages réels : événements LoggedOut ≥ 2 min bornés au shift planifié de
     l'agent sur la date affichée (début = délogage, fin = relogage). Les simples
     silences entre activités (pauses, wrap, déjeuner, réunions) ne sont PAS des
     gaps : ils sont couverts par les checklists dédiées (pauses, retards…). */
  const tz = tzName(), out = [];
  for (const r of auditRecs(iso)) {
    if (!r.planned || r.shiftS == null) continue;
    const entry = tlEntryFor(r, iso); if (!entry) continue;
    const s0 = toAbs(iso, r.shiftS, tz), e0 = prodEndAbs(r, iso);
    if (e0 == null || e0 <= s0) continue;
    const loIvs = (entry.loEvs || [])
      .map(e => { const s = Date.parse(e.s); return isNaN(s) ? null : [s, s + (e.d || 0)]; }).filter(Boolean)
      .map(x => [Math.max(x[0], s0), Math.min(x[1], e0)])
      .filter(x => x[1] - x[0] >= GAP_MIN_MS)
      .sort((x, y) => x[0] - y[0]);
    for (const [a, b] of loIvs) {
      const uid = `gap|${iso}|${r.laNice || r.nice}|${a}`;
      if (out.some(g => g.uid === uid)) continue;
      out.push({
        uid, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: 'gap',
        start: fmtAbsTime(a), end: fmtAbsTime(b), durMs: b - a,
        requal: { options: ['Consultation médicale', 'Formation Concentrix', 'Panne / Outage', 'Autre'], route: { 'Consultation médicale': 'nice:consultation', 'Panne / Outage': 'pannes:Gap' } }
      });
    }
  }
  return out;
}
function detectAbsences(iso) {
  return auditRecs(iso).filter(r => r.planned && r.conn && r.conn.k === 'MISSING').map(r => ({
    uid: `abs|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: 'absence',
    shift: `${fmtMin(r.shiftS)} → ${fmtMin(r.shiftE)}`,
    requal: { options: ['Absence confirmée', 'Anomalie planning'], route: { 'Absence confirmée': 'nice:absence' } }
  }));
}
function detectEarlyOuts(iso) {
  const tz = tzName(), out = [];
  for (const r of auditRecs(iso)) {
    if (!r.planned || !r.conn || r.conn.k !== 'EARLYOUT') continue;
    const refEnd = prodEndAbs(r, iso);
    if (refEnd == null || r.conn.last == null) continue;
    out.push({
      uid: `early|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: 'early',
      endPrevu: fmtAbsTime(refEnd), endReel: fmtAbsTime(r.conn.last), durMs: refEnd - r.conn.last,
      requal: { options: ['Départ anticipé', 'Panne / Outage', 'Autre'], route: { 'Départ anticipé': 'nice:depart', 'Panne / Outage': 'pannes:Départ' } }
    });
  }
  return out;
}
function detectLunchLate(iso) {
  const out = [];
  for (const r of auditRecs(iso)) {
    if (!r.planned && r.shiftS == null) continue;
    const entry = tlEntryFor(r, iso); if (!entry) continue;
    const ivs = tlIvs(entry, iso);
    for (const ev of entry.evs) {
      if (!ev || ev.lo || !isLunchEv(ev)) continue;
      const s = Date.parse(ev.s); if (isNaN(s)) continue;
      const d = ev.d || 0;
      const iv = ivs.find(x => x[0] === s) || null;
      const e = iv ? iv[1] : s + d;
      if (e - s > LUNCH_STD_MS) {
        out.push({
          uid: `lunch|${iso}|${r.laNice || r.nice}|${s}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: 'lunch',
          start: fmtAbsTime(s + LUNCH_STD_MS), end: fmtAbsTime(e), durMs: Math.max(0, e - s - LUNCH_STD_MS),
          route: 'nice:retard'
        });
      }
    }
  }
  return out;
}
function detectCoffee(iso) {
  const out = [];
  for (const r of auditRecs(iso)) {
    if (!r.planned) continue;
    const alloted = coffeeAlloted(r.prodMin); if (alloted == null) continue;
    const entry = tlEntryFor(r, iso); if (!entry) continue;
    let pris = 0;
    for (const ev of entry.evs) { if (ev && !ev.lo && ev.p && !isLunchEv(ev)) pris += (ev.d || 0); }
    if (pris > alloted) {
      out.push({ uid: `coffee|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: 'coffee', prod: fmtDurMs(r.prodMin * 60000), alloted: fmtDurMs(alloted), pris: fmtDurMs(pris), over: fmtDurMs(pris - alloted) });
    }
  }
  return out;
}
function detectNoPause(iso) {
  const out = [];
  for (const r of auditRecs(iso)) {
    if (!r.planned && r.shiftS == null) continue;
    const entry = tlEntryFor(r, iso); if (!entry) continue;
    let work = 0, pause = 0;
    for (const ev of entry.evs) { if (!ev || ev.lo) continue; if (ev.p) pause += (ev.d || 0); else work += (ev.d || 0); }
    if (work > NOPAUSE_WORK_MS && pause === 0) {
      out.push({ uid: `nopause|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: 'nopause', work: fmtDurMs(work), shift: r.shiftS != null ? fmtMin(r.shiftS) : '—' });
    }
  }
  return out;
}
function detectPlanningAnomalies(iso) {
  const A = ensureAssiduite(); if (!A) return { noPlan: [], notInProfil: [], dup: [], overlap: [], ampli: [], hasProfil: false };
  const S2 = A.S, mk = monthKeyOf(iso), plan = S2.plans.get(mk), prof = S2.profils.get(mk) || S2.profilAny || null;
  const dm = plan ? plan.byDate.get(iso) : null;
  const recs = auditRecs(iso);
  const noPlan = effectifSansPlanning(iso).rows.map(r => ({ uid: `plan-noplan|${iso}|${r.nice}`, agent: r.name, nice: r.nice, wd: r.wd }));
  const notInProfil = prof ? recs.filter(r => r.laNice && !r.inProfil).map(r => ({ uid: `plan-noprofil|${iso}|${r.laNice}`, agent: r.name, nice: r.laNice, shift: r.shiftS != null ? `${fmtMin(r.shiftS)} → ${fmtMin(r.shiftE)}` : '—' })) : [];
  const groups = new Map();
  recs.forEach(r => { const k = r.laNice || r.nice; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  const dup = []; groups.forEach((arr, k) => { if (arr.length > 1) dup.push({ uid: `plan-dup|${iso}|${k}`, agent: arr[0].name, nice: k, n: arr.length, shifts: arr.map(r => r.shiftS != null ? `${fmtMin(r.shiftS)}→${fmtMin(r.shiftE)}` : '—').join(' + ') }); });
  const overlap = [], ampli = [];
  for (const r of recs) {
    const segs = (r.segs || []).filter(s => s.s != null && s.e != null).sort((a, b) => a.s - b.s);
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].s < segs[i - 1].e) { overlap.push({ uid: `plan-over|${iso}|${r.laNice || r.nice}|${i}`, agent: r.name, nice: r.laNice || r.nice, detail: `« ${segs[i - 1].act} » ${fmtMin(segs[i - 1].s)}–${fmtMin(segs[i - 1].e)} chevauche « ${segs[i].act} » ${fmtMin(segs[i].s)}–${fmtMin(segs[i].e)}` }); break; }
    }
    if (r.shiftS != null && r.shiftE != null && (r.shiftE - r.shiftS) > 720) ampli.push({ uid: `plan-ampli|${iso}|${r.laNice || r.nice}`, agent: r.name, nice: r.laNice || r.nice, detail: `Amplitude ${fmtDurMs((r.shiftE - r.shiftS) * 60000)} (${fmtMin(r.shiftS)} → ${fmtMin(r.shiftE)})` });
  }
  return { noPlan, notInProfil, dup, overlap, ampli, hasProfil: !!prof, planLoaded: !!plan };
}

/* ───────────────────────── 7. ROUTAGE ───────────────────────── */
function routeItem(uid, item, requalValue) {
  const d = decision(uid);
  d.requal = requalValue; d.status = 'validated'; d.at = Date.now();
  const route = ((item.requal && item.requal.route && item.requal.route[requalValue]) || item.route || null);
  d.dest = route;
  if (route === 'nice:absence' || route === 'nice:retard' || route === 'nice:consultation' || route === 'nice:depart') {
    ST.nice[uid] = { section: route.split(':')[1], agent: item.agent, nice: item.nice, date: item.date, detail: niceDetail(item), done: false, at: Date.now() };
  } else if (route && route.startsWith('pannes:')) {
    ST.pannes[uid] = { agent: item.agent, nice: item.nice, date: item.date, type: route.split(':')[1], start: item.start || '', end: item.end || item.endReel || '', dur: item.durSec != null ? fmtDeltaSec(item.durSec) : (item.durMs != null ? fmtDurMs(item.durMs) : '—'), comment: '', at: Date.now() };
  }
  saveStore(true);
}
function unrouteItem(uid) {
  delete ST.decisions[uid]; delete ST.nice[uid]; delete ST.pannes[uid];
  saveStore(true);
}
function niceDetail(item) {
  if (item.kind === 'late') return `Retard arrivée ${item.start} → ${item.end} (${fmtDeltaSec(item.durSec)})`;
  if (item.kind === 'gap') return `Gap ${item.start} → ${item.end} (${fmtDurMs(item.durMs)})`;
  if (item.kind === 'absence') return `Shift prévu ${item.shift}`;
  if (item.kind === 'early') return `Fin prévue ${item.endPrevu} · départ ${item.endReel} (${fmtDurMs(item.durMs)} manquants)`;
  if (item.kind === 'lunch') return `Retard retour déjeuner ${item.start} → ${item.end} (${fmtDurMs(item.durMs)})`;
  return '';
}

/* ───────────────────────── 8. UI — SHELL & STYLES ───────────────────────── */
const SUBS = [
  ['plan', 'Planning et effectif'],
  ['ecart', 'Audit écart'],
  ['pauses', 'Audit des pauses'],
  ['nice', 'Audit saisie écart sur Nice'],
  ['pannes', 'Pannes impactantes recensées']
];
function injectStyles() {
  if ($('au-styles')) return;
  const st = document.createElement('style'); st.id = 'au-styles';
  st.textContent = `
  .au-card{background:var(--card);border:1px solid var(--border);border-radius:1rem;padding:.8rem 1rem;box-shadow:var(--shadow-card);margin-bottom:.75rem;color:var(--text)}
  .au-ribbon{display:flex;flex-wrap:wrap;gap:.4rem;margin-bottom:.75rem}
  .au-ribbon button{padding:.45rem .9rem;border-radius:.7rem;border:1px solid var(--border);background:transparent;color:var(--muted);font-size:11.5px;font-weight:700;cursor:pointer}
  .au-ribbon button.on{background:var(--accent);border-color:var(--accent);color:#fff}
  .au-table{width:100%;border-collapse:collapse;font-size:11.5px}
  .au-table th{text-align:left;padding:.35rem .5rem;color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.04em;border-bottom:1px solid var(--border);white-space:nowrap}
  .au-table td{padding:.4rem .5rem;border-bottom:1px solid var(--border);vertical-align:middle}
  .au-table tr.au-ok td{background:rgba(16,185,129,.12)}
  .au-table tr.au-ok td:first-child{box-shadow:inset 3px 0 0 #10b981}
  .au-check{width:17px;height:17px;accent-color:#10b981;cursor:pointer}
  .au-sel,.au-inp{background:var(--card);color:var(--text);border:1px solid var(--border);border-radius:.5rem;padding:.25rem .4rem;font-size:11px;max-width:170px}
  .au-inp{min-width:120px}
  .au-muted{color:var(--muted)}
  .au-h{font-size:12px;font-weight:800;margin-bottom:.35rem;display:flex;align-items:center;gap:.5rem}
  .au-count{background:var(--soft2,#eef2f7);border-radius:999px;padding:.05rem .55rem;font-size:10px;color:var(--muted)}
  .au-empty{color:var(--muted);font-size:11.5px;padding:.5rem 0}
  .au-toolbar{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
  .au-btn{padding:.3rem .7rem;border-radius:.6rem;border:1px solid var(--border);background:transparent;color:var(--text);font-size:11px;font-weight:700;cursor:pointer}
  .au-btn.on{background:var(--accent);border-color:var(--accent);color:#fff}
  .au-input{background:var(--card);color:var(--text);border:1px solid var(--border);border-radius:.5rem;padding:.25rem .45rem;font-size:11px}
  .au-syncdot{display:inline-flex;align-items:center;gap:.35rem;font-size:10.5px;font-weight:700;color:var(--muted);white-space:nowrap}
  .au-syncdot i{width:8px;height:8px;border-radius:50%;background:#94a3b8;display:inline-block;flex:0 0 auto}
  .au-syncdot.au-ok{color:#059669}.au-syncdot.au-ok i{background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.15)}
  .au-syncdot.au-off{color:#b45309}.au-syncdot.au-off i{background:#f59e0b}
  .au-syncdot.au-wait i{animation:au-pulse 1.2s infinite}
  @keyframes au-pulse{0%,100%{opacity:1}50%{opacity:.3}}
  `;
  document.head.appendChild(st);
}
function buildShell() {
  const root = $('audit-root'); if (!root || S.built) return;
  injectStyles();
  root.innerHTML = `
  <div class="au-card">
    <div class="au-toolbar">
      <button class="au-btn" data-act="prev" title="Jour précédent">◀</button>
      <input id="au-date" type="date" class="au-input" />
      <button class="au-btn" data-act="next" title="Jour suivant">▶</button>
      <button class="au-btn" data-act="today">Aujourd'hui</button>
      <div class="au-muted" id="au-datelabel" style="margin-left:.5rem"></div>
      <span id="au-sync" class="au-syncdot au-wait"><i></i>Synchronisation…</span>
      <span id="au-calc" class="au-syncdot au-wait"><i></i>Calculs serveur…</span>
      <div style="flex:1"></div>
      <button class="au-btn" data-act="resetday" title="Efface les décisions d'audit de ce jour">Réinitialiser ce jour</button>
    </div>
  </div>
  <div class="au-ribbon" id="au-ribbon">${SUBS.map(([k, l], i) => `<button data-sub="${k}" class="${k === S.sub ? 'on' : ''}">${i + 1}. ${esc(l)}</button>`).join('')}</div>
  <div id="au-main"></div>`;
  S.built = true;
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.sub) { S.sub = b.dataset.sub; root.querySelectorAll('#au-ribbon button').forEach(x => x.classList.toggle('on', x.dataset.sub === S.sub)); render(); }
    else if (b.dataset.act === 'prev') { S.date = addDays(S.date, -1); render(); remoteLoad(S.date); fetchCompute(S.date); }
    else if (b.dataset.act === 'next') { S.date = addDays(S.date, 1); render(); remoteLoad(S.date); fetchCompute(S.date); }
    else if (b.dataset.act === 'today') { S.date = todayISO(); render(); remoteLoad(S.date); fetchCompute(S.date); }
    else if (b.dataset.act === 'resetday') { if (confirm(`Effacer toutes les décisions d'audit du ${S.date} ?`)) { Object.keys(ST.decisions).filter(k => (k.split('|')[1] || '') === S.date).forEach(k => delete ST.decisions[k]); Object.keys(ST.nice).filter(k => (ST.nice[k].date || '') === S.date).forEach(k => delete ST.nice[k]); Object.keys(ST.pannes).filter(k => (ST.pannes[k].date || '') === S.date).forEach(k => delete ST.pannes[k]); saveStore(true); } }
  });
  root.addEventListener('change', (e) => { const inp = e.target; if (inp.id === 'au-date') { S.date = inp.value || todayISO(); render(); remoteLoad(S.date); fetchCompute(S.date); return; } if (inp.classList && inp.classList.contains('au-check')) onCheck(inp); });
  root.addEventListener('input', (e) => {
    const inp = e.target;
    if (inp.dataset && inp.dataset.comment && ST.decisions[inp.dataset.comment]) { ST.decisions[inp.dataset.comment].comment = inp.value; saveStore(false); }
    else if (inp.dataset && inp.dataset.pcomment && ST.pannes[inp.dataset.pcomment]) { ST.pannes[inp.dataset.pcomment].comment = inp.value; saveStore(false); }
  });
}
function onCheck(inp) {
  const uid = inp.dataset.check; if (!uid) return;
  if (inp.dataset.niceDone != null) { if (ST.nice[uid]) { ST.nice[uid].done = inp.checked; ST.nice[uid].at = Date.now(); saveStore(true); } return; }
  if (inp.checked) {
    const item = findItem(uid);
    if (!item) return;
    const d = decision(uid);
    const requal = (inp.dataset.requalOf != null) ? (d.requal || (item.requal ? item.requal.options[0] : null)) : (item.requal ? item.requal.options[0] : null);
    if (item.requal && inp.dataset.requalOf != null && !d.requal) { d.requal = requal; }
    routeItem(uid, item, item.requal ? requal : null);
  } else unrouteItem(uid);
}
function findItem(uid) {
  const iso = S.date;
  const kind = uid.split('|')[0];
  if (kind === 'late') return latesFor(iso).find(x => x.uid === uid);
  if (kind === 'gap') return gapsFor(iso).find(x => x.uid === uid);
  if (kind === 'abs') return absencesFor(iso).find(x => x.uid === uid);
  if (kind === 'early') return earlyFor(iso).find(x => x.uid === uid);
  if (kind === 'lunch') return lunchFor(iso).find(x => x.uid === uid);
  if (kind === 'coffee') return coffeeFor(iso).find(x => x.uid === uid);
  if (kind === 'nopause') return nopauseFor(iso).find(x => x.uid === uid);
  return null;
}

/* ───────────────────────── 9. RENDU ───────────────────────── */
function card(title, count, inner) {
  return `<div class="au-card"><div class="au-h">${title} ${count != null ? `<span class="au-count">${count}</span>` : ''}</div>${inner}</div>`;
}
function table(head, rowsHtml) {
  return `<div style="overflow:auto"><table class="au-table"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rowsHtml || `<tr><td colspan="${head.length}" class="au-empty">Aucun élément détecté.</td></tr>`}</tbody></table></div>`;
}
/* Ligne de checklist générique : cellules + requal + commentaire + case */
function checkRow(item, cells, opts) {
  opts = opts || {};
  const d = ST.decisions[item.uid] || {};
  const validated = !!d.status;
  const destElsewhere = validated && (d.dest || '').startsWith('nice:');
  if (destElsewhere && !opts.keepRouted) return '';
  const niceDone = ST.nice[item.uid] && ST.nice[item.uid].done;
  const requalSel = item.requal ? `<select class="au-sel" data-requal="${esc(item.uid)}">
      ${item.requal.options.map(o => `<option ${d.requal === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>` : '<span class="au-muted">—</span>';
  const comment = opts.comment !== false ? `<input class="au-inp" data-comment="${esc(item.uid)}" value="${esc(d.comment || '')}" placeholder="Commentaire…" />` : '<span class="au-muted">—</span>';
  const checkedAttr = (validated || niceDone) ? 'checked' : '';
  const checkLabel = opts.checkLabel || 'Valider';
  return `<tr class="${(validated || niceDone) ? 'au-ok' : ''}" data-uid="${esc(item.uid)}">
    ${cells.map(c => `<td>${c}</td>`).join('')}
    ${opts.requal !== false ? `<td>${requalSel}</td>` : ''}
    ${opts.comment !== false ? `<td>${comment}</td>` : ''}
    <td style="text-align:center"><label style="display:flex;align-items:center;gap:.3rem;justify-content:center;cursor:pointer;white-space:nowrap">
      <input type="checkbox" class="au-check" data-check="${esc(item.uid)}" data-requalof="1" ${checkedAttr} /> <span class="au-muted" style="font-size:10px">${checkLabel}</span></label></td>
  </tr>`;
}
function bindRequal() {
  const main = $('au-main'); if (!main) return;
  main.querySelectorAll('select[data-requal]').forEach(sel => {
    sel.addEventListener('change', () => {
      const uid = sel.dataset.requal, d = decision(uid);
      d.requal = sel.value;
      if (d.status) {
        const item = findItem(uid);
        if (item) { const keep = d.comment; const done = ST.nice[uid] && ST.nice[uid].done; const pc = ST.pannes[uid] && ST.pannes[uid].comment; delete ST.decisions[uid]; delete ST.nice[uid]; delete ST.pannes[uid]; routeItem(uid, item, sel.value); if (keep != null) ST.decisions[uid].comment = keep; if (ST.nice[uid] && done) ST.nice[uid].done = true; if (ST.pannes[uid] && pc != null) ST.pannes[uid].comment = pc; saveStore(true); }
      } else saveStore(true);
    });
  });
}

function render() {
  if (!S.built) return;
  if (!S.date) S.date = todayISO();
  const di = $('au-date'); if (di && di.value !== S.date) di.value = S.date;
  const dl = $('au-datelabel');
  if (dl) dl.innerHTML = `<b>${S.date === todayISO() ? "Aujourd'hui" : esc(S.date)}</b> · fuseau ${esc(tzName())}`;
  const main = $('au-main'); if (!main) return;
  const A = window.ASSIDUITE;
  if (!A || !A.S.plans.size) { main.innerHTML = card('Chargement…', null, `<div class="au-empty">Chargement du planning (Horaire Agent / Profil Agent) via le collector…</div>`); return; }
  if (S.sub === 'plan') renderPlan(main);
  else if (S.sub === 'ecart') renderEcart(main);
  else if (S.sub === 'pauses') renderPauses(main);
  else if (S.sub === 'nice') renderNice(main);
  else renderPannes(main);
}

/* ── Sous-onglet 1 : Planning et effectif ── */
function renderPlan(main) {
  const iso = S.date, an = planAnomaliesFor(iso);
  let html = degradedBanner(iso);
  html += card('Agents des profils actifs sans planning attribué', an.noPlan.length,
    table(['Agent', 'Nice ID', 'Workday'], an.noPlan.map(r => checkRow(r, [esc(r.agent), esc(r.nice), esc(r.wd || '—')], { requal: false, comment: false, checkLabel: 'Vu' })).join('')));
  html += card('Agents présents au planning mais absents du profil agent', an.notInProfil.length,
    (an.hasProfil ? '' : `<div class="au-empty">Fichier « Profil Agent » du mois non chargé — détection indisponible.</div>`) +
    table(['Agent', 'Nice ID', 'Shift prévu'], an.notInProfil.map(r => checkRow(r, [esc(r.agent), esc(r.nice), esc(r.shift)], { requal: false, comment: false, checkLabel: 'Vu' })).join('')));
  html += card('Doublons de planning sur la journée', an.dup.length,
    table(['Agent', 'Nice ID', 'Nb lignes', 'Shifts'], an.dup.map(r => checkRow(r, [esc(r.agent), esc(r.nice), String(r.n), esc(r.shifts)], { requal: false, comment: false, checkLabel: 'Vu' })).join('')));
  html += card('Chevauchements d\'horaires', an.overlap.length,
    table(['Agent', 'Nice ID', 'Détail'], an.overlap.map(r => checkRow(r, [esc(r.agent), esc(r.nice), esc(r.detail)], { requal: false, comment: false, checkLabel: 'Vu' })).join('')));
  html += card('Amplitudes horaires anormales (&gt; 12h)', an.ampli.length,
    table(['Agent', 'Nice ID', 'Détail'], an.ampli.map(r => checkRow(r, [esc(r.agent), esc(r.nice), esc(r.detail)], { requal: false, comment: false, checkLabel: 'Vu' })).join('')));
  if (!an.planLoaded) html = `<div class="au-card"><div class="au-empty">Planning ${esc(monthKeyOf(iso))} en cours de chargement…</div></div>`;
  main.innerHTML = html;
  bindRequal();
}

/* ── Sous-onglet 2 : Audit écart (4 checklists) ── */
function renderEcart(main) {
  const iso = S.date;
  const lates = latesFor(iso), gaps = gapsFor(iso), abs = absencesFor(iso), early = earlyFor(iso);
  let html = degradedBanner(iso);
  if (archMissing(iso)) html += `<div class="au-card" style="border-color:#f59e0b"><div class="au-empty" style="color:#b45309">⚠ Archive Timelines indisponible pour le ${esc(iso)} (hors fenêtre temps réel D-2 → aujourd'hui) — détection impossible pour cette date.</div></div>`;
  html += card('A. Retards à l\'arrivée', lates.length, table(
    ['Agent', 'Début Shift', 'Fin Shift', 'Heure début retard', 'Heure fin retard', 'Durée totale', 'Statut / Requalification', 'Commentaire', 'Action'],
    lates.map(r => checkRow(r, [esc(r.agent), fmtMin(r.shiftS), fmtMin(r.shiftE), esc(r.start), esc(r.end), fmtDeltaSec(r.durSec)])).join('')));
  html += card('B. Gaps — déconnexions en cours de shift', gaps.length, table(
    ['Agent', 'Heure de délogage', 'Heure de relogage', 'Durée du gap', 'Requalification', 'Commentaire', 'Action'],
    gaps.map(r => checkRow(r, [esc(r.agent), esc(r.start), esc(r.end), fmtDurMs(r.durMs)])).join(''))
    + `<div class="au-empty">Délogages (LoggedOut) ≥ 2 min bornés au shift planifié de l'agent · ${liveWindowHas(iso) ? 'temps réel (fenêtre D-2 → aujourd\u2019hui)' : 'archive Timelines'}.</div>`);
  html += card('C. Absences détectées', abs.length, table(
    ['Agent', 'Shift prévu', 'Statut', 'Action'],
    abs.map(r => checkRow(r, [esc(r.agent), esc(r.shift)], { requal: true, comment: false })).join('')));
  html += card('D. Départs anticipés — déconnexion avant fin de shift', early.length, table(
    ['Agent', 'Heure de fin prévue', 'Heure de départ réelle', 'Durée manquante', 'Requalification', 'Commentaire', 'Action'],
    early.map(r => checkRow(r, [esc(r.agent), esc(r.endPrevu), esc(r.endReel), fmtDurMs(r.durMs)])).join('')));
  main.innerHTML = html;
  bindRequal();
}

/* ── Sous-onglet 3 : Audit des pauses ── */
function renderPauses(main) {
  const iso = S.date;
  const lunch = lunchFor(iso), coffee = coffeeFor(iso), nopause = nopauseFor(iso);
  let html = degradedBanner(iso);
  if (archMissing(iso)) html += `<div class="au-card" style="border-color:#f59e0b"><div class="au-empty" style="color:#b45309">⚠ Archive Timelines indisponible pour le ${esc(iso)} (hors fenêtre temps réel D-2 → aujourd'hui) — détection impossible pour cette date.</div></div>`;
  html += card('A. Retards après pause « Déjeuner » (standard 01:00:00)', lunch.length, table(
    ['Agent', 'Heure début dépassement', 'Heure fin dépassement', 'Durée du dépassement', 'Action'],
    lunch.map(r => checkRow(r, [esc(r.agent), esc(r.start), esc(r.end), fmtDurMs(r.durMs)], { requal: false, comment: false, checkLabel: 'Retard confirmé' })).join(''))
    + `<div class="au-empty">Temps de déjeuner &gt; 01:00:00 dans les Timelines. Une fois confirmé, l'élément bascule vers « Audit saisie écart sur Nice » (section Retards).</div>`);
  html += card('B. Dépassements de « Pause café »', coffee.length, table(
    ['Agent', 'Heures de prod planifiées', 'Temps accordé', 'Temps pris', 'Dépassement', 'Action'],
    coffee.map(r => checkRow(r, [esc(r.agent), esc(r.prod), esc(r.alloted), esc(r.pris), esc(r.over)], { requal: false, comment: false, checkLabel: 'Vu / suivi' })).join(''))
    + `<div class="au-empty">Barème : 1h→5min · 2h→10min · 3h→15min · 4h→20min · 5h→25min · 6h à 8h→30min · 9h→35min · 10h→40min · 11h→45min · 12h→50min.</div>`);
  html += card('C. Agents sans pause prise (&gt; 01:00:00 de travail effectif)', nopause.length, table(
    ['Agent', 'Début de shift', 'Travail effectif', 'Action'],
    nopause.map(r => checkRow(r, [esc(r.agent), esc(r.shift), esc(r.work)], { requal: false, comment: false, checkLabel: 'Vu' })).join(''))
    + `<div class="au-empty">Aucune pause (Away) enregistrée depuis le début du shift — à accorder par le superviseur.</div>`);
  main.innerHTML = html;
  bindRequal();
}

/* ── Sous-onglet 4 : Audit saisie écart sur Nice ── */
const NICE_SECTIONS = [
  ['absence', 'Absences'],
  ['retard', 'Retards (arrivée + après pause déjeuner)'],
  ['consultation', 'Consultations médicales (gaps requalifiés)'],
  ['depart', 'Départs anticipés']
];
function renderNice(main) {
  let html = card('Écarts validés à saisir sur Nice (WFM)', Object.keys(ST.nice).length,
    `<div class="au-empty">Alimenté automatiquement par les validations des sous-onglets « Audit écart » et « Audit des pauses ».</div>`);
  for (const [sec, label] of NICE_SECTIONS) {
    const rows = Object.entries(ST.nice).filter(([, v]) => v.section === sec);
    html += card(label, rows.length, table(['Agent', 'Date', 'Détail de l\'écart', 'Saisi sur Nice'],
      rows.map(([uid, v]) => `<tr class="${v.done ? 'au-ok' : ''}">
        <td>${esc(v.agent)}</td><td>${esc(v.date || '')}</td><td>${esc(v.detail || '')}</td>
        <td style="text-align:center"><label style="display:flex;align-items:center;gap:.3rem;justify-content:center;cursor:pointer;white-space:nowrap">
          <input type="checkbox" class="au-check" data-check="${esc(uid)}" data-nice-done="1" ${v.done ? 'checked' : ''} /> <span class="au-muted" style="font-size:10px">Saisi</span></label></td>
      </tr>`).join('')));
  }
  main.innerHTML = html;
}
/* ── Sous-onglet 5 : Pannes impactantes recensées ── */
function renderPannes(main) {
  const rows = Object.entries(ST.pannes);
  main.innerHTML = card('Pannes impactantes recensées', rows.length,
    table(['Agent', 'Type d\'impact initial', 'Date', 'Heure début', 'Heure fin', 'Durée totale d\'impact', 'Commentaire / Détail de la panne'],
      rows.map(([uid, v]) => `<tr>
        <td>${esc(v.agent)}</td><td>${esc(v.type || '')}</td><td>${esc(v.date || '')}</td>
        <td>${esc(v.start || '')}</td><td>${esc(v.end || '')}</td><td>${esc(v.dur || '')}</td>
        <td><input class="au-inp" data-pcomment="${esc(uid)}" value="${esc(v.comment || '')}" placeholder="Détail de la panne…" /></td>
      </tr>`).join('')))
    + `<div class="au-card"><div class="au-empty">Alimenté automatiquement par les éléments requalifiés « Panne / Outage » depuis les checklists Retards, Gaps et Départs anticipés.</div></div>`;
}

/* ───────────────────────── 10. INITIALISATION ───────────────────────── */
function init() {
  loadStore();
  S.date = todayISO();
  buildShell();
  paintSync();
  render();
  remoteLoad(S.date);
  fetchCompute(S.date);
  connectWS();
  ensureAssiduite();
  clearInterval(S.timer);
  S.timer = setInterval(() => {
    const tab = $('tab-audit');
    if (!tab || tab.classList.contains('hidden')) return;
    const el = document.activeElement;
    if (el && el.id !== 'au-date' && $('audit-root') && $('audit-root').contains(el)) return;   // ne pas écraser une saisie en cours
    render();
    fetchCompute(S.date);
  }, 15000);
}
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.querySelector('[data-tab="audit"]');
  if (btn) btn.addEventListener('click', () => { if (!S.built) init(); else render(); });
  if (location.hash.slice(1) === 'audit') init();
});
window.AUDIT = { init, render, S, ST, SYNC, COMPUTE, routeItem, unrouteItem, saveStore, mergeRemote, sliceForDate, remoteLoad, pushDate, paintSync, paintCalc, connectWS, fetchCompute,
  latesFor, gapsFor, absencesFor, earlyFor, lunchFor, coffeeFor, nopauseFor, planAnomaliesFor,
  detectLates, detectGaps, detectAbsences, detectEarlyOuts, detectLunchLate, detectCoffee, detectNoPause, detectPlanningAnomalies };
})();
