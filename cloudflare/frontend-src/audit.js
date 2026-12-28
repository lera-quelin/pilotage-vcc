/* ═══════════════════════════════════════════════════════════════════════
   MODULE AUDIT - onglet « Audit » (8 sous-onglets)
   1. Planning et effectif      - incohérences RH (profils actifs) × plannings
   2. Audit écart               - retards / gaps / absences / départs anticipés
   3. Audit des pauses          - déjeuner, pause café, sans pause prise
   4. Audit saisie écart sur Nice - centralisation des écarts validés
   5. Pannes impactantes recensées - historique des requalifications « Panne / Outage »
   6. Retards & dépassements tolérés - retards / dépassements déjeuner < 1 minute
      (dépassements < 1 min : bascule AUTOMATIQUE, suit la date affichée)
   7. Récurrences des dépassements de pauses - déjeuner / café sur 7 jours, tri décroissant
   8. Audit manqués agent - « Non répondu » (mails / appels) et « Rejeté » sur 7 jours

   Calculs : 100 % serveur (GET /api/audit/compute - Worker, base + Timelines DO,
   horloge et fuseau serveur) → affichage iso entre tous les postes. Aucun
   repli local : pendant le calcul un overlay flou est affiché, en cas
   d'échec un message avec bouton « Réessayer » (jamais de calcul client).
   Décisions (coches, requalifications, commentaires, routage Nice/Pannes) :
   Worker /api/audit (KV dédiée audit_state:<date>, TTL 7 j) + WebSocket
   StateHub canal « audit » (AUDIT_UPDATED).
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
'use strict';

/* ───────────────────────── 1. UTILITAIRES ───────────────────────── */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const TZ = { paris: 'Europe/Paris', mada: 'Indian/Antananarivo' };
const tzName = () => TZ[(window.ASSIDUITE && window.ASSIDUITE.S && window.ASSIDUITE.S.cfg && window.ASSIDUITE.S.cfg.tz) || 'paris'] || TZ.paris;
const todayISO = (tz) => new Date().toLocaleDateString('sv-SE', { timeZone: tz || tzName() });
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
const fmtMin = (m) => (m == null || isNaN(m)) ? '-' : `${pad(Math.floor(((m % 1440) + 1440) % 1440 / 60))}:${pad(Math.round(((m % 1440) + 1440) % 1440 % 60))}:00`;
const fmtDurMs = (ms) => { if (ms == null || isNaN(ms) || ms < 0) return '-'; const s = Math.round(ms / 1000); return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`; };
const fmtDeltaSec = (sec) => (sec == null || isNaN(sec)) ? '-' : (sec < 0 ? '-' : '') + fmtDurMs(Math.abs(sec) * 1000);
const fmtShortDur = (sec) => {
  if (sec == null || !isFinite(sec) || sec <= 0) return '0s';
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m}m${pad(r)}` : `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  return `${h}h${pad(rm)}`;
};
const parseDurToSec = (v) => {
  if (v == null) return 0;
  if (typeof v === 'number' && isFinite(v)) return Math.max(0, v);
  const s = String(v).trim();
  const hms = s.match(/(\d+):(\d{1,2}):(\d{1,2})/);
  if (hms) return (+hms[1]) * 3600 + (+hms[2]) * 60 + (+hms[3]);
  const ms = s.match(/(\d+):(\d{1,2})/);
  if (ms) return (+ms[1]) * 60 + (+ms[2]);
  const n = parseFloat(s.replace(/[^\d.]/g, ''));
  return isFinite(n) ? n : 0;
};
const shortName = (name, max) => {
  const s = String(name || '').trim();
  const lim = max || 20;
  return s.length > lim ? s.slice(0, lim - 1) + '…' : s;
};

/* ───────────────────────── 2. SYNCHRONISATION TEMPS RÉEL ─────────────────────────
   Décisions (coches, requalifications, commentaires, routage) : Worker /api/audit
   (KV dédiée audit_state:<date>, TTL 7 j) + broadcast WebSocket StateHub
   « AUDIT_UPDATED » (canal ?channel=audit). Pas de stockage local : l'état
   affiché vient toujours du serveur → identique sur tous les postes.
   Fusion concurrente : chaque entrée est horodatée (`at`) - la plus récente gagne. */
const ST = { v: 1, decisions: {}, nice: {}, pannes: {}, tolere: {} };
const SYNC = { status: 'init', ws: null, wsRetry: 0, pushTimer: 0, pending: new Map() };
const apiBase = () => (typeof API_BASE !== 'undefined' && API_BASE) ? API_BASE : (window.API_BASE || '');
function decision(uid) { return ST.decisions[uid] || (ST.decisions[uid] = {}); }

/* Tranche du state limitée à un jour (les uids portent la date : kind|date|agent) */
function sliceForDate(date) {
  const dec = {}, nice = {}, pannes = {}, tolere = {};
  Object.entries(ST.decisions).forEach(([k, v]) => { if ((k.split('|')[1] || '') === date) dec[k] = v; });
  Object.entries(ST.nice).forEach(([k, v]) => { if ((v.date || '') === date) nice[k] = v; });
  Object.entries(ST.pannes).forEach(([k, v]) => { if ((v.date || '') === date) pannes[k] = v; });
  Object.entries(ST.tolere).forEach(([k, v]) => { if ((v.date || '') === date) tolere[k] = v; });
  return { decisions: dec, nice, pannes, tolere };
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
  take(ST.decisions, state.decisions); take(ST.nice, state.nice); take(ST.pannes, state.pannes); take(ST.tolere, state.tolere);
  return changed;
}
function paintSync() {
  const el = $('au-sync'); if (!el) return;
  const cfg = {
    init: ['au-wait', 'Sync…'],
    on: ['au-ok', 'Sync temps réel'],
    off: ['au-off', 'Hors ligne']
  }[SYNC.status] || ['au-wait', 'Sync…'];
  el.className = 'au-syncdot ' + cfg[0];
  el.innerHTML = `<i></i>${cfg[1]}`;
}
function saveStore(rerender) {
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
  if (typeof location !== 'undefined' && !location.hostname.endsWith('.workers.dev')) {
    SYNC.status = 'on'; paintSync(); return;
  }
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
   Les détections affichées sont TOUJOURS calculées par le Worker (GET /api/audit/compute)
   à partir de la base (planning parsé vcc_planning_parsed + Timelines du DO), avec
   l'horloge serveur et le fuseau Indian/Antananarivo : affichage iso entre tous les
   postes. Aucun calcul local de repli : tant que le calcul n'est pas disponible,
   un overlay flou couvre l'affichage ; en cas d'échec, message + bouton Réessayer. */
const COMPUTE = { cache: new Map(), pending: new Set() };
function computeFor(iso) { const c = COMPUTE.cache.get(iso); return (c && c.data) || null; }
function computeErr(iso) { const c = COMPUTE.cache.get(iso); return (c && c.err) || null; }
function computeStatus(iso) {
  const c = COMPUTE.cache.get(iso);
  if (c && c.data) return c.failed ? 'stale' : 'ok';
  if (c && c.failed) return 'failed';
  return 'loading';
}
function paintCalc() {
  const el = $('au-calc'); if (!el) return;
  const st = computeStatus(S.date);
  const cfg = {
    ok: ['au-ok', 'Serveur iso'],
    stale: ['au-off', 'Recalcul…'],
    failed: ['au-off', 'Calcul indispo'],
    loading: ['au-wait', 'Calcul…']
  }[st];
  el.className = 'au-syncdot ' + cfg[0];
  el.innerHTML = `<i></i>${cfg[1]}`;
}
/* Fetch avec garde-fou temporel : une requête qui pend ne bloque jamais
   l'affichage (retry automatique possible au tick suivant). */
function fetchT(url, ms) {
  const ctl = (typeof AbortController === 'function') ? new AbortController() : null;
  const t = ctl ? setTimeout(() => ctl.abort(), ms || 25000) : null;
  return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).finally(() => { if (t) clearTimeout(t); });
}
function fetchCompute(iso) {
  if (!iso || !apiBase() || COMPUTE.pending.has(iso)) return Promise.resolve(null);
  COMPUTE.pending.add(iso);
  return fetchT(apiBase() + '/api/audit/compute?date=' + encodeURIComponent(iso))
    .then(async r => {
      let j = null;
      try { j = await r.json(); } catch (e) { /* corps non JSON */ }
      if (!r.ok) { const err = new Error('HTTP ' + r.status); err.code = (j && j.error) || ('http_' + r.status); throw err; }
      return j;
    })
    .then(j => {
      if (j && j.date === iso && j.lates) COMPUTE.cache.set(iso, { data: j, failed: false, err: null });
      else { const prev = COMPUTE.cache.get(iso); COMPUTE.cache.set(iso, { data: (prev && prev.data) || null, failed: true, err: 'bad_payload' }); }
      paintCalc();
      if (iso === S.date || (S.range && rangeDays().indexOf(iso) !== -1)) render();
      return j || null;
    })
    .catch((e) => {
      const prev = COMPUTE.cache.get(iso);
      COMPUTE.cache.set(iso, { data: (prev && prev.data) || null, failed: true, err: e.code || 'network' });
      paintCalc();
      if (iso === S.date) render();
      return null;
    })
    .finally(() => COMPUTE.pending.delete(iso));
}
/* ── Récurrences (sous-onglets 7 et 8) : agrégat serveur sur N jours ── */
const RECC = { cache: new Map(), pending: new Set() };
function recDays() { return Math.min(31, Math.max(1, S.range ? periodLen() : 7)); }
function recFor(iso, days) { const c = RECC.cache.get(iso + '|' + (days || 7)); return (c && c.data) || null; }
function recStatus(iso, days) {
  const c = RECC.cache.get(iso + '|' + (days || 7));
  if (c && c.data) return c.failed ? 'stale' : 'ok';
  if (c && c.failed) return 'failed';
  return 'loading';
}
function fetchRecurrences(iso, days) {
  const n = Math.min(31, Math.max(1, parseInt(days || 7, 10) || 7));
  const key = iso + '|' + n;
  if (!iso || !apiBase() || RECC.pending.has(key)) return Promise.resolve(null);
  RECC.pending.add(key);
  return fetchT(apiBase() + '/api/audit/recurrences?date=' + encodeURIComponent(iso) + '&days=' + n)
    .then(async r => {
      let j = null;
      try { j = await r.json(); } catch (e) { /* corps non JSON */ }
      if (!r.ok) { const err = new Error('HTTP ' + r.status); err.code = (j && j.error) || ('http_' + r.status); throw err; }
      return j;
    })
    .then(j => {
      if (j && j.date === iso && j.window) RECC.cache.set(key, { data: j, failed: false, err: null });
      else { const prev = RECC.cache.get(key); RECC.cache.set(key, { data: (prev && prev.data) || null, failed: true, err: 'bad_payload' }); }
      if (iso === S.date) render();
      return j || null;
    })
    .catch((e) => {
      const prev = RECC.cache.get(key);
      RECC.cache.set(key, { data: (prev && prev.data) || null, failed: true, err: e.code || 'network' });
      if (iso === S.date) render();
      return null;
    })
    .finally(() => RECC.pending.delete(key));
}
/* Métadonnées de requalification/routage (côté client : elles pilotent l'UI, pas le calcul) */
const SRV_REQUAL = {
  late: { options: ['Vrai retard', 'Panne / Outage', 'Autre'], route: { 'Vrai retard': 'nice:retard', 'Panne / Outage': 'pannes:Retard' } },
  gap: { options: ['Consultation médicale', 'Formation Concentrix', 'Panne / Outage', 'Autre'], route: { 'Consultation médicale': 'nice:consultation', 'Panne / Outage': 'pannes:Gap' } },
  absence: { options: ['Absence confirmée', 'Anomalie planning'], route: { 'Absence confirmée': 'nice:absence' } },
  early: { options: ['Départ anticipé', 'Panne / Outage', 'Autre'], route: { 'Départ anticipé': 'nice:depart', 'Panne / Outage': 'pannes:Départ' } },
  lunch: { route: 'nice:retard' }
};
const SRV_REQUAL_KEY = { lates: 'late', gaps: 'gap', absences: 'absence', early: 'early', lunch: 'lunch' };
function srvList(iso, key) {
  const c = computeFor(iso);
  const l = c && c[key];
  if (!Array.isArray(l)) return null;
  const rq = SRV_REQUAL[SRV_REQUAL_KEY[key]];
  return l.map(x => {
    const o = Object.assign({}, x);
    if (rq && rq.options) o.requal = { options: rq.options, route: rq.route };
    else if (rq && rq.route) o.route = rq.route;   // lunch : validation directe → Nice (retards)
    return o;
  });
}
const latesFor = (iso) => srvList(iso, 'lates');
const gapsFor = (iso) => srvList(iso, 'gaps');
const absencesFor = (iso) => srvList(iso, 'absences');
const earlyFor = (iso) => srvList(iso, 'early');
const lunchFor = (iso) => srvList(iso, 'lunch');
const coffeeFor = (iso) => srvList(iso, 'coffee');
const nopauseFor = (iso) => srvList(iso, 'nopause');
const planAnomaliesFor = (iso) => {
  const c = computeFor(iso);
  return (c && c.plan) || null;
};
/* Agrégation sur la fenêtre (mode période) : chaque liste concatène les
   détections serveur de tous les jours de la fenêtre, avec leur date (_d). */
function listFor(key) {
  if (!S.range) { const l = srvList(S.date, key); return l ? l.map(x => Object.assign({ _d: S.date }, x)) : null; }
  const out = []; let any = false;
  for (const d of rangeDays()) { const l = srvList(d, key); if (l) { any = true; for (const x of l) out.push(Object.assign({ _d: d }, x)); } }
  return any ? out : null;
}
function planAnomaliesRange() {
  if (!S.range) return planAnomaliesFor(S.date);
  const agg = { noPlan: [], notInProfil: [], dup: [], overlap: [], ampli: [], hasProfil: false, planLoaded: false };
  let any = false;
  for (const d of rangeDays()) {
    const an = planAnomaliesFor(d); if (!an) continue;
    any = true;
    for (const k of ['noPlan', 'notInProfil', 'dup', 'overlap', 'ampli']) for (const it of (an[k] || [])) agg[k].push(Object.assign({ _d: (it.uid || '').split('|')[1] || d }, it));
    agg.hasProfil = agg.hasProfil || an.hasProfil;
    agg.planLoaded = agg.planLoaded || an.planLoaded;
  }
  return any ? agg : null;
}
/* Tolérés : union des routages manuels (ST.tolere) et auto-détections (< 1 min) */
function tolereData() {
  const inWin = (iso2) => S.range ? (iso2 >= S.range.from && iso2 <= S.range.to) : iso2 === S.date;
  const routed = Object.entries(ST.tolere).filter(([, v]) => inWin(v.date || ''));
  const routedUids = new Set(routed.map(([uid]) => uid));
  const auto = [];
  for (const d of rangeDays()) {
    const comp = computeFor(d);
    for (const it of ((comp && comp.lunchTolere) || [])) if (!routedUids.has(it.uid)) auto.push(Object.assign({ _d: d, _autoType: 'Dépassement pause déjeuner' }, it));
    for (const it of ((comp && comp.latesTolere) || [])) if (!routedUids.has(it.uid)) auto.push(Object.assign({ _d: d, _autoType: 'Retard arrivée' }, it));
  }
  auto.sort((x, y) => String(x.date || x._d || '').localeCompare(String(y.date || y._d || '')));
  return { routed, auto };
}

/* Overlay plein affichage pendant le calcul serveur (fond flouté) + état d'erreur. */
function computeOverlay(iso) {
  if (S.range) {
    const days = rangeDays();
    if (days.some(d => computeStatus(d) === 'loading')) { const main = $('au-main'); if (main) { const ov = document.createElement('div'); ov.className = 'au-overlay'; ov.innerHTML = `<div class="au-spin"></div><div class="au-ov-title">Calculs serveur en cours…</div>`; main.appendChild(ov); } return ''; }
    const noData = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) === 'no_timelines_for_date');
    const failed = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) !== 'no_timelines_for_date');
    const main = $('au-main');
    if (failed.length) { if (main) { const ov = document.createElement('div'); ov.className = 'au-overlay'; ov.innerHTML = `<div class="au-ov-warn">Calculs serveur indisponibles</div><div class="au-ov-desc">L'affichage reste identique sur tous les postes : aucun calcul local n'est effectué. Vérifiez la connexion puis réessayez.</div><button class="au-btn au-btn-pri" data-act="retry-calc">↻ Réessayer</button>`; main.appendChild(ov); } return ''; }
    if (noData.length === days.length) { if (main) { const ov = document.createElement('div'); ov.className = 'au-overlay'; ov.innerHTML = `<div class="au-ov-warn">Aucune donnée Timelines sur la période ${esc(S.range.from)} → ${esc(S.range.to)}</div><div class="au-ov-desc">Ni live ni archive dans la base pour ces journées - le collector les récupère à la demande. Réessayez dans quelques instants.</div><button class="au-btn au-btn-pri" data-act="retry-calc">↻ Réessayer</button>`; main.appendChild(ov); } return ''; }
    if (days.some(d => computeStatus(d) === 'stale')) return `<div class="au-banner au-banner-warn">Derniers calculs serveur affichés - nouveau calcul en cours ou indisponible (aucun calcul local).</div>`;
    return '';
  }
  const st = computeStatus(iso);
  if (st === 'ok') return '';
  if (st === 'stale') return `<div class="au-banner au-banner-warn">Derniers calculs serveur affichés - nouveau calcul en cours ou indisponible (aucun calcul local).</div>`;
  const main = $('au-main');
  const ov = document.createElement('div');
  ov.className = 'au-overlay';
  const errCode = computeErr(iso);
  ov.innerHTML = st === 'failed'
    ? (errCode === 'no_timelines_for_date'
      ? `<div class="au-ov-warn">Aucune donnée Timelines pour le ${esc(iso)}</div><div class="au-ov-desc">Ni live ni archive dans la base pour cette journée - le collector la récupère à la demande. Réessayez dans quelques instants.</div><button class="au-btn au-btn-pri" data-act="retry-calc">↻ Réessayer</button>`
      : errCode === 'month_not_parsed'
        ? `<div class="au-ov-warn">Planning du mois non chargé</div><div class="au-ov-desc">La base ne contient pas encore le planning parsé du mois concerné.</div><button class="au-btn au-btn-pri" data-act="retry-calc">↻ Réessayer</button>`
        : `<div class="au-ov-warn">Calculs serveur indisponibles</div><div class="au-ov-desc">L'affichage reste identique sur tous les postes : aucun calcul local n'est effectué. Vérifiez la connexion puis réessayez.</div><button class="au-btn au-btn-pri" data-act="retry-calc">↻ Réessayer</button>`)
    : `<div class="au-spin"></div><div class="au-ov-title">Calculs serveur en cours…</div>`;
  if (main) main.appendChild(ov);
  return '';
}
function tableEmptyFor(iso) {
  if (S.range) {
    const days = rangeDays();
    if (days.some(d => computeStatus(d) === 'loading')) return 'Calculs serveur en cours - les détections vont s\'afficher ici…';
    const noData = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) === 'no_timelines_for_date');
    const failed = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) !== 'no_timelines_for_date');
    if (failed.length) return 'Calculs serveur indisponibles pour une partie de la période - vérifiez la connexion puis « Réessayer ».';
    if (noData.length === days.length) return `Aucune donnée Timelines sur la période ${esc(S.range.from)} → ${esc(S.range.to)} (ni live ni archive) - le collector récupère les journées à la demande, réessayez.`;
    if (days.some(d => computeStatus(d) === 'stale')) return 'Derniers calculs serveur affichés - recalcul en cours ou indisponible.';
    return null;
  }
  const st = computeStatus(iso);
  if (st === 'loading') return 'Calculs serveur en cours - les détections vont s\'afficher ici…';
  if (st === 'failed') {
    const code = computeErr(iso);
    if (code === 'no_timelines_for_date') return `Aucune donnée Timelines pour le ${esc(iso)} (ni live ni archive) - le collector récupère la journée à la demande, réessayez.`;
    if (code === 'month_not_parsed') return 'Planning du mois non chargé dans la base - réessayez après chargement par le collector.';
    return 'Calculs serveur indisponibles - vérifiez la connexion puis « Réessayer ».';
  }
  if (st === 'stale') return 'Derniers calculs serveur affichés - recalcul en cours ou indisponible.';
  return null;
}

/* ───────────────────────── 3. ÉTAT UI ───────────────────────── */
const S = {
  date: null, sub: 'plan', built: false,
  period: 'day', range: null,
  search: '', filterMode: 'all',   // filtres visuels instantanés ('all' | 'todo' | 'done')
  timer: null
};

/* ── Périodes ── */
function mondayOf(iso) { const d = new Date(iso + 'T00:00:00Z'); const wd = (d.getUTCDay() + 6) % 7; return addDays(iso, -wd); }
function rangeDays() {
  if (!S.range) return [S.date];
  const out = [];
  for (let d = S.range.from; d <= S.range.to; d = addDays(d, 1)) { out.push(d); if (out.length >= 31) break; }
  return out.filter(d => d <= todayISO());
}
function periodLen() { return S.range ? Math.round((Date.parse(S.range.to) - Date.parse(S.range.from)) / 86400000) + 1 : 1; }
function applyPeriod(p) {
  S.period = p;
  const today = todayISO();
  const fi = $('au-from');
  if (fi && fi.style) fi.style.display = p === 'custom' ? '' : 'none';
  if (p === 'day') { S.range = null; }
  else {
    if (p === 'd7') S.range = { from: addDays(today, -6), to: today };
    else if (p === 'week') S.range = { from: mondayOf(today), to: today };
    else if (p === 'month') S.range = { from: today.slice(0, 8) + '01', to: today };
    else if (p === 'custom') {
      let from = (fi && fi.value) || addDays(today, -6);
      let to = S.date || today;
      if (from > to) { const t = from; from = to; to = t; }
      S.range = { from, to };
    }
    S.date = S.range.to;
  }
  syncPeriodUI();
  render();
  loadRangeData();
}
function syncPeriodUI() {
  const ps = $('au-period'); if (ps && ps.value !== S.period) ps.value = S.period;
  const fiWrap = $('au-from-wrap'); if (fiWrap && fiWrap.style) fiWrap.style.display = S.period === 'custom' ? 'inline-flex' : 'none';
  const fi = $('au-from'); if (fi && fi.style) fi.style.display = '';
  const di = $('au-date'); if (di && di.value !== S.date) di.value = S.date;
}
function loadRangeData() {
  const days = rangeDays();
  for (const d of days) { remoteLoad(d); fetchCompute(d); }
  if (S.sub === 'recurrences' || S.sub === 'manques') {
    for (const k of [...RECC.cache.keys()]) if (k.startsWith(S.date + '|')) RECC.cache.delete(k);
    fetchRecurrences(S.date, recDays());
  }
}

/* ───────────────────────── 7. ROUTAGE ───────────────────────── */
function routeItem(uid, item, requalValue) {
  const d = decision(uid);
  d.requal = requalValue; d.status = 'validated'; d.at = Date.now();
  let route = ((item.requal && item.requal.route && item.requal.route[requalValue]) || item.route || null);
  delete ST.nice[uid]; delete ST.pannes[uid]; delete ST.tolere[uid];
  /* Retards & dépassements < 1 minute : tolérés → sous-onglet 6 au lieu de Nice */
  const under1min = (item.kind === 'lunch' && item.durMs != null && item.durMs < 60000)
    || (item.kind === 'late' && requalValue === 'Vrai retard' && item.durSec != null && item.durSec < 60);
  if (under1min && (route || '').startsWith('nice:')) route = 'tolere';
  d.dest = route;
  if (route === 'nice:absence' || route === 'nice:retard' || route === 'nice:consultation' || route === 'nice:depart') {
    ST.nice[uid] = { section: route.split(':')[1], agent: item.agent, nice: item.nice, date: item.date, detail: niceDetail(item), done: false, at: Date.now() };
  } else if (route && route.startsWith('pannes:')) {
    ST.pannes[uid] = { agent: item.agent, nice: item.nice, date: item.date, type: route.split(':')[1], start: item.start || '', end: item.end || item.endReel || '', dur: item.durSec != null ? fmtDeltaSec(item.durSec) : (item.durMs != null ? fmtDurMs(item.durMs) : '-'), comment: '', at: Date.now() };
  } else if (route === 'tolere') {
    ST.tolere[uid] = { agent: item.agent, nice: item.nice, date: item.date, type: item.kind === 'lunch' ? 'Dépassement pause déjeuner' : 'Retard arrivée', start: item.start || '', end: item.end || '', dur: item.kind === 'lunch' ? fmtDurMs(item.durMs) : fmtDeltaSec(item.durSec), at: Date.now() };
  }
  saveStore(true);
}
function unrouteItem(uid) {
  delete ST.decisions[uid]; delete ST.nice[uid]; delete ST.pannes[uid]; delete ST.tolere[uid];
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

/* ───────────────────────── 8. VISUALISATIONS SVG ───────────────────────── */
function svgDonut(segments, opts) {
  opts = opts || {};
  const size = opts.size || 92;
  const r = (size - 16) / 2;
  const sw = opts.stroke || 10;
  const circ = 2 * Math.PI * r;
  const total = segments.reduce((s, g) => s + (g.value || 0), 0);
  const centerVal = opts.centerVal != null ? opts.centerVal : String(total);
  const centerLbl = opts.centerLbl != null ? opts.centerLbl : 'TOTAL';
  let acc = 0;
  const arcs = total > 0 ? segments.filter(g => g.value > 0).map(g => {
    const len = (g.value / total) * circ;
    const gap = total > g.value ? Math.min(2, len * 0.14) : 0;
    const dash = Math.max(1, len - gap);
    const svg = `<circle cx="${size/2}" cy="${size/2}" r="${r}" fill="none" stroke="${g.color}" stroke-width="${sw}"
      stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}" stroke-dashoffset="${(-acc).toFixed(2)}"
      transform="rotate(-90 ${size/2} ${size/2})"><title>${esc(g.label)} : ${g.value} (${Math.round(g.value / total * 100)}%)</title></circle>`;
    acc += len;
    return svg;
  }).join('') : '';
  const legend = segments.map(g => {
    const pct = total ? Math.round((g.value / total) * 100) : 0;
    return `<div class="au-leg-row">
      <span class="au-leg-lbl"><i class="au-swatch" style="background:${g.color}"></i><span>${esc(g.label)}</span></span>
      <span class="au-leg-val">${g.value} <span class="au-leg-pct">${pct}%</span></span>
    </div>`;
  }).join('');
  return `<div class="au-donut-wrap">
    <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="au-donut-svg" aria-hidden="true">
      <circle cx="${size/2}" cy="${size/2}" r="${r}" fill="none" stroke="var(--chart-track, var(--soft2))" stroke-width="${sw}"/>
      ${arcs}
      <text x="50%" y="46%" dominant-baseline="central" text-anchor="middle" font-size="16" font-weight="700" fill="var(--text)" class="au-svg-mono">${esc(centerVal)}</text>
      <text x="50%" y="63%" dominant-baseline="central" text-anchor="middle" font-size="7.5" font-weight="600" fill="var(--faint)">${esc(centerLbl)}</text>
    </svg>
    <div class="au-leg-list">${legend}</div>
  </div>`;
}

function svgRing(done, total, color, size) {
  const s = size || 58;
  const r = (s - 8) / 2;
  const c = 2 * Math.PI * r;
  const pct = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const off = c * (1 - pct);
  return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" class="au-ring-svg" aria-hidden="true">
    <circle cx="${s/2}" cy="${s/2}" r="${r}" fill="none" stroke="var(--chart-track, var(--soft2))" stroke-width="5"/>
    <circle cx="${s/2}" cy="${s/2}" r="${r}" fill="none" stroke="${color || '#10b981'}" stroke-width="5" stroke-linecap="round"
      stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}" transform="rotate(-90 ${s/2} ${s/2})"/>
    <text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)" class="au-svg-mono">${total > 0 ? Math.round(pct * 100) + '%' : '—'}</text>
  </svg>`;
}

function svgRankBars(items, opts) {
  opts = opts || {};
  if (!items || !items.length) return `<div class="au-chart-empty">${esc(opts.empty || 'Aucune donnée à visualiser.')}</div>`;
  const max = Math.max(1, ...items.map(i => i.value || 0));
  return `<div class="au-bars">${items.map(i => {
    const pct = Math.max(2, ((i.value || 0) / max) * 100);
    return `<div class="au-bar-row" title="${esc(i.tip || `${i.label} : ${i.display || i.value}`)}">
      <span class="au-bar-lbl">${esc(i.label)}</span>
      <div class="au-bar-track"><div class="au-bar-fill" style="width:${(i.value > 0 ? pct : 0).toFixed(1)}%;background:${i.color || opts.color || 'var(--accent)'}"></div></div>
      <span class="au-bar-val">${esc(i.display != null ? i.display : String(i.value))}</span>
    </div>`;
  }).join('')}</div>`;
}

function svgStackedBars(items, opts) {
  opts = opts || {};
  if (!items || !items.length) return `<div class="au-chart-empty">${esc(opts.empty || 'Aucune donnée à visualiser.')}</div>`;
  const max = Math.max(1, ...items.map(i => (i.a || 0) + (i.b || 0)));
  const colA = opts.colA || '#ef4444', colB = opts.colB || '#f59e0b';
  const lblA = opts.lblA || 'Non répondu', lblB = opts.lblB || 'Rejeté';
  return `<div class="au-bars">${items.map(i => {
    const tot = (i.a || 0) + (i.b || 0);
    const pA = tot ? (i.a / max) * 100 : 0;
    const pB = tot ? (i.b / max) * 100 : 0;
    return `<div class="au-bar-row" title="${esc(`${i.label} — ${lblA} : ${i.a} · ${lblB} : ${i.b}`)}">
      <span class="au-bar-lbl">${esc(i.label)}</span>
      <div class="au-bar-track au-bar-stack">
        ${i.a > 0 ? `<div class="au-bar-seg" style="width:${pA.toFixed(1)}%;background:${colA}"></div>` : ''}
        ${i.b > 0 ? `<div class="au-bar-seg" style="width:${pB.toFixed(1)}%;background:${colB}"></div>` : ''}
      </div>
      <span class="au-bar-val">${tot} <span class="au-leg-pct">${i.a}/${i.b}</span></span>
    </div>`;
  }).join('')}
  <div class="au-bar-key">
    <span><i class="au-swatch" style="background:${colA}"></i>${esc(lblA)}</span>
    <span><i class="au-swatch" style="background:${colB}"></i>${esc(lblB)}</span>
  </div></div>`;
}

/* ───────────────────────── 9. SHELL, GROUPES D'ONGLETS & STYLES ───────────────────────── */
const SUB_GROUPS = [
  {
    label: 'Contrôles quotidiens',
    items: [
      ['plan', '1. Planning & effectif', 'Planning et effectif'],
      ['ecart', '2. Écarts', 'Audit écart'],
      ['pauses', '3. Pauses', 'Audit des pauses']
    ]
  },
  {
    label: 'Routage & suivi',
    items: [
      ['nice', '4. Saisie Nice', 'Audit saisie écart sur Nice'],
      ['pannes', '5. Pannes', 'Pannes impactantes recensées'],
      ['tolere', '6. Tolérés (< 1m)', 'Retards & dépassements tolérés']
    ]
  },
  {
    label: 'Tendances & qualité',
    items: [
      ['recurrences', '7. Récurrences', 'Récurrences des dépassements de pauses'],
      ['manques', '8. Manqués agent', 'Audit manqués agent']
    ]
  }
];
const SUBS = SUB_GROUPS.flatMap(g => g.items.map(([k, , full]) => [k, full]));

function injectStyles() {
  if ($('au-styles')) return;
  if (!document.head) return;
  const st = document.createElement('style'); st.id = 'au-styles';
  st.textContent = `
  /* ─── Precision Ops Widescreen Audit System ─── */
  #audit-root{color:var(--text);font-family:'Plus Jakarta Sans',system-ui,sans-serif;display:flex;flex-direction:column;gap:8px}
  .au-mono,.au-svg-mono{font-family:'JetBrains Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
  .au-tnum{font-variant-numeric:tabular-nums}

  /* Command Toolbar */
  .au-topbar{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:7px 10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .au-title-blk{display:flex;align-items:baseline;gap:8px;margin-right:4px;white-space:nowrap}
  .au-title{font-size:12.5px;font-weight:700;color:var(--text);letter-spacing:-0.01em}
  .au-datelbl{font-size:10.5px;color:var(--muted2);white-space:nowrap;font-variant-numeric:tabular-nums}
  .au-datelbl b{color:var(--text-2);font-weight:600}
  .au-ctrl-grp{display:inline-flex;align-items:center;gap:3px;background:var(--soft);border:1px solid var(--border);border-radius:7px;padding:2px}
  .au-ctrl-grp .au-btn{border:none;background:transparent;padding:3px 7px;height:24px;border-radius:5px}
  .au-ctrl-grp .au-btn:hover{background:var(--soft2)}
  .au-ctrl-grp .au-input{border:none;background:transparent;padding:2px 6px;height:24px;font-size:11px}
  .au-search{height:28px;min-width:170px;max-width:230px;padding:0 9px;border-radius:6px;border:1px solid var(--border);background:var(--soft);color:var(--text);font-size:11px;font-weight:500;outline:none;transition:border-color 140ms ease,box-shadow 140ms ease}
  .au-search::placeholder{color:var(--faint)}
  .au-search:focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
  .au-btn{height:28px;padding:0 9px;border-radius:6px;border:1px solid var(--border);background:var(--soft);color:var(--text-2);font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:4px;transition:background 130ms ease,border-color 130ms ease,color 130ms ease}
  .au-btn:hover{background:var(--soft2);border-color:var(--border-strong);color:var(--text)}
  .au-btn-pri{background:var(--accent);border-color:var(--accent);color:#fff}
  .au-btn-pri:hover{background:var(--accent-strong);border-color:var(--accent-strong);color:#fff}
  .au-btn-danger{color:var(--err-tx);border-color:var(--err-bd);background:var(--err-bg)}
  .au-btn-danger:hover{filter:brightness(0.95);color:var(--err-tx);border-color:var(--err-bd)}
  .au-input{height:28px;background:var(--soft);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:0 7px;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;outline:none}
  .au-input:focus,.au-sel:focus,.au-inp:focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
  .au-syncdot{display:inline-flex;align-items:center;gap:5px;font-size:10px;font-weight:600;color:var(--muted);white-space:nowrap;padding:0 4px}
  .au-syncdot i{width:6.5px;height:6.5px;border-radius:50%;background:var(--faint);display:inline-block;flex:0 0 auto}
  .au-syncdot.au-ok{color:var(--ok-tx)}.au-syncdot.au-ok i{background:#10b981}
  .au-syncdot.au-off{color:var(--warn-tx)}.au-syncdot.au-off i{background:#f59e0b}
  .au-syncdot.au-wait i{animation:au-pulse 1.2s infinite}
  @keyframes au-pulse{0%,100%{opacity:1}50%{opacity:.35}}

  /* Executive KPI Strip */
  .au-kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:7px}
  .au-kpi{appearance:none;text-align:left;background:radial-gradient(125% 95% at 100% 0%,color-mix(in srgb,var(--kc,transparent) var(--wash-strength,8%),transparent) 0%,transparent 62%),var(--glass-sheen,none),var(--card);border:1px solid var(--border);border-radius:10px;padding:9px 11px;cursor:pointer;display:flex;flex-direction:column;gap:2.5px;box-shadow:var(--elev-card,none);transition:border-color 160ms cubic-bezier(0.16,1,0.3,1),box-shadow 160ms cubic-bezier(0.16,1,0.3,1),background-color 160ms ease}
  .au-kpi:hover{border-color:var(--border-strong);box-shadow:var(--elev-card-hover,none)}
  .au-kpi.on{border-color:color-mix(in srgb,var(--kc,var(--accent)) 52%,var(--border));background:radial-gradient(125% 95% at 100% 0%,color-mix(in srgb,var(--kc,var(--accent)) 14%,transparent) 0%,transparent 66%),color-mix(in srgb,var(--kc,var(--accent)) 6%,var(--card))}
  .au-kpi-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
  .au-kpi-l{font-size:10px;font-weight:600;color:var(--muted2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .au-kpi-v{font-size:18px;font-weight:700;line-height:1.15;color:var(--text);font-family:'JetBrains Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
  .au-kpi-s{font-size:9.5px;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}

  /* Grouped Enterprise Sub-Tab Navigation Ribbon */
  .au-ribbon{background:var(--card);border:1px solid var(--border);border-radius:9px;padding:4px 6px;display:flex;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:thin}
  .au-grp{display:inline-flex;align-items:center;gap:2px;flex-shrink:0}
  .au-grp-lbl{font-size:9px;font-weight:700;color:var(--faint);padding:0 6px 0 4px;white-space:nowrap}
  .au-grp-sep{width:1px;height:20px;background:var(--border);margin:0 4px;flex-shrink:0}
  .au-ribbon button{appearance:none;border:none;background:transparent;color:var(--muted);font-size:11px;font-weight:600;padding:5px 9px;border-radius:6px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:5px;transition:background 130ms ease,color 130ms ease}
  .au-ribbon button:hover{background:var(--soft2);color:var(--text)}
  .au-ribbon button.on{background:var(--accent-soft);color:var(--accent);font-weight:700}
  html[data-theme="dark"] .au-ribbon button.on{color:#2dd4bf}
  .au-tab-n{font-size:9.5px;font-weight:700;font-family:'JetBrains Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums;color:var(--faint)}
  .au-ribbon button.on .au-tab-n{color:inherit;opacity:0.9}
  .au-tab-n.hot{color:var(--warn-tx)}

  /* Layout Grids & Cards */
  #au-main{position:relative;min-height:260px;display:flex;flex-direction:column;gap:8px}
  .au-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:8px;align-items:stretch}
  .au-s12{grid-column:span 12}
  .au-s8{grid-column:span 8}
  .au-s7{grid-column:span 7}
  .au-s6{grid-column:span 6}
  .au-s5{grid-column:span 5}
  .au-s4{grid-column:span 4}
  .au-card{background:var(--card);border:1px solid var(--border);border-radius:9px;padding:9px 11px;color:var(--text);display:flex;flex-direction:column;min-width:0}
  .au-h-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;min-height:18px}
  .au-h{font-size:11px;font-weight:700;color:var(--text);display:inline-flex;align-items:center;gap:6px;min-width:0}
  .au-h-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .au-count{font-size:10px;font-weight:700;color:var(--muted);font-family:'JetBrains Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
  .au-h-sub{font-size:9.5px;color:var(--faint);font-weight:500;white-space:nowrap}
  .au-note{font-size:10px;color:var(--faint);margin-top:6px;line-height:1.4}
  .au-empty{color:var(--muted2);font-size:10.5px;padding:8px 2px}
  .au-banner{border-radius:8px;padding:7px 11px;font-size:10.5px;font-weight:600;border:1px solid}
  .au-banner-warn{background:var(--warn-bg);border-color:var(--warn-bd);color:var(--warn-tx)}
  .au-banner-info{background:var(--info-bg);border-color:var(--info-bd);color:var(--info-tx)}

  /* Segmented View Filter Bar */
  .au-segbar{display:inline-flex;align-items:center;gap:2px;background:var(--soft);border:1px solid var(--border);border-radius:6px;padding:2px}
  .au-segbar button{appearance:none;border:none;background:transparent;color:var(--muted2);font-size:10px;font-weight:600;padding:3px 9px;border-radius:4px;cursor:pointer;white-space:nowrap;transition:background 120ms ease,color 120ms ease}
  .au-segbar button:hover{color:var(--text)}
  .au-segbar button.on{background:var(--card);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.08)}

  /* Dense Enterprise Data Tables */
  .au-tbl-wrap{overflow:auto;max-height:390px;border:1px solid var(--border-soft);border-radius:6px}
  .au-table{width:100%;border-collapse:separate;border-spacing:0;font-size:10.5px;font-variant-numeric:tabular-nums}
  .au-table th{position:sticky;top:0;z-index:2;text-align:left;padding:5.5px 8px;color:var(--muted2);background:var(--soft);font-size:9.5px;font-weight:700;letter-spacing:0.02em;border-bottom:1px solid var(--border);white-space:nowrap}
  .au-table td{padding:4.5px 8px;border-bottom:1px solid var(--border-soft);vertical-align:middle;color:var(--text-2)}
  .au-table tbody tr:last-child td{border-bottom:none}
  .au-table tbody tr:hover td{background:var(--row-hover)}
  .au-table tr.au-ok td{background:var(--ok-bg)}
  .au-table td.au-agent{font-weight:600;color:var(--text);white-space:nowrap}
  .au-table td.au-mono{white-space:nowrap}
  .au-table td.au-dur{font-family:'JetBrains Mono',ui-monospace,monospace;font-weight:600;color:var(--text);white-space:nowrap}
  .au-table td.au-time{font-family:'JetBrains Mono',ui-monospace,monospace;font-size:10px;color:var(--muted);white-space:nowrap}
  .au-check{width:14px;height:14px;accent-color:#10b981;cursor:pointer;flex:none}
  .au-chk-lbl{display:inline-flex;align-items:center;gap:4px;justify-content:center;cursor:pointer;white-space:nowrap;font-size:10px;font-weight:600;color:var(--muted)}
  .au-sel,.au-inp{background:var(--soft);color:var(--text);border:1px solid var(--border);border-radius:5px;padding:2.5px 5px;font-size:10.5px;max-width:165px;outline:none;transition:border-color 120ms ease}
  .au-inp{min-width:115px;width:100%}
  .au-muted{color:var(--muted2)}

  /* Inline SVG Charts */
  .au-donut-wrap{display:flex;align-items:center;gap:14px;width:100%;min-height:92px}
  .au-donut-svg,.au-ring-svg{flex-shrink:0}
  .au-leg-list{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
  .au-leg-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;line-height:1.3}
  .au-leg-lbl{display:inline-flex;align-items:center;gap:6px;min-width:0;color:var(--text-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .au-leg-val{font-family:'JetBrains Mono',ui-monospace,monospace;font-weight:700;color:var(--text);white-space:nowrap;font-size:10.5px}
  .au-leg-pct{color:var(--faint);font-weight:500;font-size:9.5px;margin-left:2px}
  .au-swatch{width:7px;height:7px;border-radius:2px;display:inline-block;flex-shrink:0}
  .au-bars{display:flex;flex-direction:column;gap:5px;width:100%}
  .au-bar-row{display:grid;grid-template-columns:132px 1fr 66px;align-items:center;gap:8px}
  .au-bar-lbl{font-size:10.5px;font-weight:600;color:var(--text-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .au-bar-track{height:7px;border-radius:3px;background:var(--chart-track,var(--soft2));overflow:hidden}
  .au-bar-fill{height:100%;border-radius:3px;transition:width 260ms cubic-bezier(.16,1,.3,1)}
  .au-bar-stack{display:flex;gap:1px}
  .au-bar-seg{height:100%;transition:width 260ms cubic-bezier(.16,1,.3,1)}
  .au-bar-val{font-family:'JetBrains Mono',ui-monospace,monospace;font-size:10px;font-weight:700;color:var(--text);text-align:right;white-space:nowrap}
  .au-bar-key{display:flex;align-items:center;gap:12px;font-size:9.5px;color:var(--faint);margin-top:3px}
  .au-bar-key span{display:inline-flex;align-items:center;gap:4px}
  .au-chart-empty{font-size:10.5px;color:var(--faint);padding:16px 4px;text-align:center}
  .au-ring-row{display:flex;align-items:center;gap:12px;width:100%}
  .au-ring-stats{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px}

  /* Nice section progress grid */
  .au-nice-meta{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:10.5px;color:var(--muted)}
  .au-nice-meta b{color:var(--text);font-family:'JetBrains Mono',ui-monospace,monospace}

  /* Loading / Error Overlay */
  .au-overlay{position:absolute;inset:0;z-index:6;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);background:var(--overlay,rgba(15,23,42,.48));border-radius:9px;color:var(--text)}
  .au-ov-title{font-size:11.5px;font-weight:700;color:var(--text)}
  .au-ov-warn{font-size:12px;font-weight:700;color:var(--warn-tx)}
  .au-ov-desc{font-size:10.5px;color:var(--muted);max-width:380px;text-align:center;line-height:1.45}
  .au-spin{width:24px;height:24px;border-radius:50%;border:2.5px solid var(--border-strong);border-top-color:var(--accent);animation:au-rotate .8s linear infinite}
  @keyframes au-rotate{to{transform:rotate(360deg)}}

  /* Responsive Widescreen Breakpoints */
  @media (max-width:1280px){
    .au-kpis{grid-template-columns:repeat(3,minmax(0,1fr))}
    .au-s8,.au-s7,.au-s5,.au-s4{grid-column:span 12}
    .au-s6{grid-column:span 12}
  }
  @media (max-width:680px){
    .au-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
    .au-bar-row{grid-template-columns:100px 1fr 56px}
  }
  @media (prefers-reduced-motion:reduce){
    .au-bar-fill,.au-bar-seg,.au-spin,.au-syncdot.au-wait i{animation:none !important;transition:none !important}
  }
  `;
  document.head.appendChild(st);
}

function buildShell() {
  const root = $('audit-root'); if (!root || S.built) return;
  injectStyles();
  const ribbonHtml = SUB_GROUPS.map((g, gi) =>
    `${gi > 0 ? '<span class="au-grp-sep" aria-hidden="true"></span>' : ''}`
    + `<div class="au-grp"><span class="au-grp-lbl">${esc(g.label)}</span>`
    + g.items.map(([k, short]) =>
      `<button type="button" data-sub="${k}" class="${k === S.sub ? 'on' : ''}">${esc(short)} <span class="au-tab-n" data-tabcount="${k}"></span></button>`
    ).join('') + `</div>`
  ).join('');

  root.innerHTML = `
  <div class="au-topbar">
    <div class="au-title-blk">
      <span class="au-title">Audit WFM</span>
      <span class="au-datelbl" id="au-datelabel"></span>
    </div>
    <div class="au-ctrl-grp">
      <button type="button" class="au-btn" data-act="prev" title="Jour précédent (ou décaler la période)">◀</button>
      <input id="au-date" type="date" class="au-input" title="Journée affichée (fin de période)" />
      <button type="button" class="au-btn" data-act="next" title="Jour suivant (ou décaler la période)">▶</button>
    </div>
    <button type="button" class="au-btn" data-act="today">Aujourd'hui</button>
    <select id="au-period" class="au-input" title="Période affichée">
      <option value="day">Journée</option>
      <option value="d7">7 derniers jours</option>
      <option value="week">Cette semaine</option>
      <option value="month">Ce mois</option>
      <option value="custom">Personnalisé (du - au)</option>
    </select>
    <span id="au-from-wrap" class="vcc-date-nav" style="display:none"><button type="button" class="vcc-dn-btn" onclick="window.vccStepDate('au-from',-1)" title="Jour précédent" aria-label="Début de période : jour précédent">‹</button><input id="au-from" type="date" class="au-input" title="Début de période" /><button type="button" class="vcc-dn-btn" onclick="window.vccStepDate('au-from',1)" title="Jour suivant" aria-label="Début de période : jour suivant">›</button></span>
    <input id="au-search" type="search" class="au-search" placeholder="Filtrer agent, Nice ID, détail…" aria-label="Filtrer les tables d'audit" />
    <div style="flex:1;min-width:8px"></div>
    <span id="au-sync" class="au-syncdot au-wait"><i></i>Sync…</span>
    <span id="au-calc" class="au-syncdot au-wait"><i></i>Calcul…</span>
    <button type="button" class="au-btn au-btn-danger" data-act="resetday" title="Efface uniquement les décisions d'audit de la date affichée (coches, requalifications, commentaires, routages Nice/Pannes).">Effacer le jour</button>
  </div>
  <div id="au-kpis" class="au-kpis"></div>
  <div class="au-ribbon" id="au-ribbon" role="tablist">${ribbonHtml}</div>
  <div id="au-main"></div>`;
  S.built = true;

  if (typeof root.addEventListener !== 'function') return;
  root.addEventListener('click', (e) => {
    const kpi = e.target && e.target.closest ? e.target.closest('[data-jump]') : null;
    if (kpi && kpi.dataset.jump) {
      switchSub(kpi.dataset.jump, root);
      return;
    }
    const fbtn = e.target && e.target.closest ? e.target.closest('[data-filtermode]') : null;
    if (fbtn && fbtn.dataset.filtermode) {
      S.filterMode = fbtn.dataset.filtermode;
      renderMainOnly();
      return;
    }
    const b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!b) return;
    if (b.dataset.sub) { switchSub(b.dataset.sub, root); }
    else if (b.dataset.act === 'prev') {
      if (S.range) { S.range.from = addDays(S.range.from, -1); S.range.to = addDays(S.range.to, -1); S.period = 'custom'; syncPeriodUI(); S.date = S.range.to; render(); loadRangeData(); }
      else { S.date = addDays(S.date, -1); render(); remoteLoad(S.date); fetchCompute(S.date); }
    }
    else if (b.dataset.act === 'next') {
      if (S.range) { const today = todayISO(); const to = addDays(S.range.to, 1); if (to <= today) { S.range.from = addDays(S.range.from, 1); S.range.to = to; S.period = 'custom'; syncPeriodUI(); S.date = S.range.to; render(); loadRangeData(); } }
      else { S.date = addDays(S.date, 1); if (S.date > todayISO()) S.date = todayISO(); render(); remoteLoad(S.date); fetchCompute(S.date); }
    }
    else if (b.dataset.act === 'today') { S.period = 'day'; S.range = null; S.date = todayISO(); syncPeriodUI(); render(); remoteLoad(S.date); fetchCompute(S.date); }
    else if (b.dataset.act === 'retry-calc') { for (const d of rangeDays()) COMPUTE.cache.delete(d); paintCalc(); render(); for (const d of rangeDays()) fetchCompute(d); }
    else if (b.dataset.act === 'retry-rec') { for (const k of [...RECC.cache.keys()]) if (k.startsWith(S.date + '|')) RECC.cache.delete(k); render(); fetchRecurrences(S.date, recDays()); }
    else if (b.dataset.act === 'resetday') {
      const isos = S.range ? rangeDays() : [S.date];
      const inSet = new Set(isos);
      const periodeTxt = S.range ? `la période du ${S.range.from} au ${S.range.to}` : `le ${S.date}`;
      const countFor = (keys, valTest) => keys.filter(k => valTest(k)).length;
      const n = countFor(Object.keys(ST.decisions), k => inSet.has(k.split('|')[1] || ''))
        + countFor(Object.keys(ST.nice), k => inSet.has(ST.nice[k].date || ''))
        + countFor(Object.keys(ST.pannes), k => inSet.has(ST.pannes[k].date || ''))
        + countFor(Object.keys(ST.tolere), k => inSet.has(ST.tolere[k].date || ''));
      if (!n) { alert(`Aucune décision enregistrée pour ${periodeTxt} : rien à effacer.`); return; }
      if (confirm(`Effacer les ${n} décision(s) d'audit de ${periodeTxt} ?\n\nSont concernées UNIQUEMENT les décisions de ${periodeTxt} (coches, requalifications, commentaires, routages Nice / Pannes / tolérés). Les autres dates ne sont pas touchées.`)) {
        Object.keys(ST.decisions).filter(k => inSet.has(k.split('|')[1] || '')).forEach(k => delete ST.decisions[k]);
        Object.keys(ST.nice).filter(k => inSet.has(ST.nice[k].date || '')).forEach(k => delete ST.nice[k]);
        Object.keys(ST.pannes).filter(k => inSet.has(ST.pannes[k].date || '')).forEach(k => delete ST.pannes[k]);
        Object.keys(ST.tolere).filter(k => inSet.has(ST.tolere[k].date || '')).forEach(k => delete ST.tolere[k]);
        saveStore(true);
      }
    }
  });
  root.addEventListener('change', (e) => {
    const inp = e.target;
    if (inp.id === 'au-date') {
      const v = inp.value || todayISO();
      if (S.range) { S.range.to = v; if (S.range.from > v) S.range.from = v; S.date = v; S.period = 'custom'; syncPeriodUI(); render(); loadRangeData(); }
      else { S.date = v; render(); remoteLoad(S.date); fetchCompute(S.date); }
      return;
    }
    if (inp.id === 'au-period') { applyPeriod(inp.value); return; }
    if (inp.id === 'au-from') { if (S.period === 'custom') applyPeriod('custom'); return; }
    if (inp.classList && inp.classList.contains('au-check')) onCheck(inp);
  });
  root.addEventListener('input', (e) => {
    const inp = e.target;
    if (inp.id === 'au-search') {
      S.search = inp.value || '';
      renderMainOnly();
      return;
    }
    if (inp.dataset && inp.dataset.comment && ST.decisions[inp.dataset.comment]) { ST.decisions[inp.dataset.comment].comment = inp.value; saveStore(false); }
    else if (inp.dataset && inp.dataset.pcomment && ST.pannes[inp.dataset.pcomment]) { ST.pannes[inp.dataset.pcomment].comment = inp.value; saveStore(false); }
  });
}

function switchSub(sub, root) {
  S.sub = sub;
  if (root && typeof root.querySelectorAll === 'function') {
    root.querySelectorAll('#au-ribbon button').forEach(x => { if (x.classList) x.classList.toggle('on', x.dataset.sub === S.sub); });
  }
  render();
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
  const kind = uid.split('|')[0];
  const keyMap = { late: 'lates', gap: 'gaps', abs: 'absences', early: 'early', lunch: 'lunch', coffee: 'coffee', nopause: 'nopause' };
  const key = keyMap[kind];
  if (!key) return null;
  for (const d of rangeDays()) {
    const l = srvList(d, key);
    if (!l) continue;
    const hit = l.find(x => x.uid === uid);
    if (hit) return hit;
  }
  return null;
}

/* ───────────────────────── 10. HELPERS DE FILTRAGE & RENDU ───────────────────────── */
function matchSearch(parts) {
  const q = (S.search || '').trim().toLowerCase();
  if (!q) return true;
  return parts.some(p => String(p ?? '').toLowerCase().includes(q));
}
function card(title, count, inner, opts) {
  opts = opts || {};
  const cls = opts.span ? `au-card ${opts.span}` : 'au-card';
  const style = opts.accent ? ` style="background:radial-gradient(125% 90% at 100% 0%,color-mix(in srgb,${opts.accent} var(--wash-strength,8%),transparent) 0%,transparent 60%),var(--glass-sheen,none),var(--card);box-shadow:var(--elev-card,none)"` : '';
  const right = opts.right || (opts.sub ? `<span class="au-h-sub">${esc(opts.sub)}</span>` : '');
  const cnt = count != null ? `<span class="au-count">${count}</span>` : '';
  return `<div class="${cls}"${style}><div class="au-h-row"><div class="au-h"><span class="au-h-txt">${title}</span>${cnt}</div>${right}</div>${inner}${opts.note ? `<div class="au-note">${opts.note}</div>` : ''}</div>`;
}
function table(head, rowsHtml, emptyMsg, opts) {
  opts = opts || {};
  const mh = opts.maxH ? ` style="max-height:${opts.maxH}px"` : '';
  return `<div class="au-tbl-wrap"${mh}><table class="au-table"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rowsHtml || `<tr><td colspan="${head.length}" class="au-empty">${emptyMsg || 'Aucun élément détecté.'}</td></tr>`}</tbody></table></div>`;
}
function filterBar(todoCount, doneCount) {
  const total = todoCount + doneCount;
  const btn = (m, lbl, n) => `<button type="button" data-filtermode="${m}" class="${S.filterMode === m ? 'on' : ''}">${lbl} <span class="au-mono">${n}</span></button>`;
  return `<div class="au-segbar" role="group" aria-label="Filtrer par statut">${btn('all', 'Tous', total)}${btn('todo', 'À traiter', todoCount)}${btn('done', 'Traités', doneCount)}</div>`;
}

/* Ligne de checklist générique : cellules + requal + commentaire + case */
function checkRow(item, cells, opts) {
  opts = opts || {};
  const d = ST.decisions[item.uid] || {};
  const validated = !!d.status;
  const destElsewhere = validated && ((d.dest || '').startsWith('nice:') || d.dest === 'tolere');
  if (destElsewhere && !opts.keepRouted) return '';
  const niceDone = ST.nice[item.uid] && ST.nice[item.uid].done;
  const isDone = validated || niceDone;
  if (opts.useFilter) {
    if (S.filterMode === 'todo' && isDone) return '';
    if (S.filterMode === 'done' && !isDone) return '';
  }
  if (S.search && !matchSearch([item.agent, item.nice, item.detail, item.shift, d.comment, d.requal, item.start, item.end])) return '';
  const requalSel = (item.requal && Array.isArray(item.requal.options)) ? `<select class="au-sel" data-requal="${esc(item.uid)}">
      ${item.requal.options.map(o => `<option ${d.requal === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>` : '<span class="au-muted">-</span>';
  const comment = opts.comment !== false ? `<input class="au-inp" data-comment="${esc(item.uid)}" value="${esc(d.comment || '')}" placeholder="Commentaire…" />` : '<span class="au-muted">-</span>';
  const checkedAttr = isDone ? 'checked' : '';
  const checkLabel = opts.checkLabel || 'Valider';
  return `<tr class="${isDone ? 'au-ok' : ''}" data-uid="${esc(item.uid)}">
    ${cells.map(c => c).join('')}
    ${opts.requal !== false ? `<td>${requalSel}</td>` : ''}
    ${opts.comment !== false ? `<td>${comment}</td>` : ''}
    <td style="text-align:center"><label class="au-chk-lbl"><input type="checkbox" class="au-check" data-check="${esc(item.uid)}" data-requalof="1" ${checkedAttr} /> <span>${checkLabel}</span></label></td>
  </tr>`;
}
const td = (v, cls) => `<td${cls ? ` class="${cls}"` : ''}>${v}</td>`;

function bindRequal() {
  const main = $('au-main'); if (!main || typeof main.querySelectorAll !== 'function') return;
  main.querySelectorAll('select[data-requal]').forEach(sel => {
    sel.addEventListener('change', () => {
      const uid = sel.dataset.requal, d = decision(uid);
      d.requal = sel.value;
      if (d.status) {
        const item = findItem(uid);
        if (item) { const keep = d.comment; const done = ST.nice[uid] && ST.nice[uid].done; const pc = ST.pannes[uid] && ST.pannes[uid].comment; delete ST.decisions[uid]; delete ST.nice[uid]; delete ST.pannes[uid]; delete ST.tolere[uid]; routeItem(uid, item, sel.value); if (keep != null) ST.decisions[uid].comment = keep; if (ST.nice[uid] && done) ST.nice[uid].done = true; if (ST.pannes[uid] && pc != null) ST.pannes[uid].comment = pc; saveStore(true); }
      } else saveStore(true);
    });
  });
}

/* ── Bandeau KPI global & compteurs onglets (données live uniquement) ── */
function snapshotCounts() {
  const an = planAnomaliesRange() || { noPlan: [], notInProfil: [], dup: [], overlap: [], ampli: [] };
  const planArr = [...(an.noPlan || []), ...(an.notInProfil || []), ...(an.dup || []), ...(an.overlap || []), ...(an.ampli || [])];
  const planDone = planArr.filter(x => (ST.decisions[x.uid] || {}).status).length;

  const lates = listFor('lates') || [], gaps = listFor('gaps') || [], abs = listFor('absences') || [], early = listFor('early') || [];
  const ecartTotal = lates.length + gaps.length + abs.length + early.length;

  const lunch = listFor('lunch') || [], coffee = listFor('coffee') || [], nopause = listFor('nopause') || [];
  const pausesTotal = lunch.length + coffee.length + nopause.length;

  const niceEntries = Object.values(ST.nice);
  const niceDone = niceEntries.filter(v => v.done).length;
  const pannesTotal = Object.keys(ST.pannes).length;
  const tol = tolereData();
  const tolereTotal = tol.routed.length + tol.auto.length;

  const rec = recFor(S.date, recDays());
  const recTotal = rec ? ((rec.lunch || []).length + (rec.coffee || []).length) : null;
  const manqTotal = rec && rec.manques ? rec.manques.length : null;

  return {
    plan: planArr.length, planDone,
    ecart: ecartTotal, lates: lates.length, gaps: gaps.length, abs: abs.length, early: early.length,
    pauses: pausesTotal, lunch: lunch.length, coffee: coffee.length, nopause: nopause.length,
    nice: niceEntries.length, niceDone,
    pannes: pannesTotal,
    tolere: tolereTotal, tolAuto: tol.auto.length, tolManual: tol.routed.length,
    recurrences: recTotal, manques: manqTotal
  };
}

function paintKpisAndRibbon() {
  const c = snapshotCounts();
  const loaded = !!(computeFor(S.date) || (S.range && rangeDays().some(d => computeFor(d))));
  const dash = (n) => loaded ? String(n) : '—';
  const kpiHtml = (sub, label, val, subTxt, color) =>
    `<button type="button" data-jump="${sub}" class="au-kpi${S.sub === sub ? ' on' : ''}" style="--kc:${color}">
      <div class="au-kpi-top"><span class="au-kpi-l">${label}</span></div>
      <div class="au-kpi-v">${val}</div>
      <div class="au-kpi-s">${subTxt}</div>
    </button>`;
  const kpiEl = $('au-kpis');
  if (kpiEl) {
    kpiEl.innerHTML = [
      kpiHtml('plan', 'Anomalies planning', dash(c.plan), loaded ? `${c.planDone} vus · ${Math.max(0, c.plan - c.planDone)} restants` : 'en attente serveur', '#0ea5e9'),
      kpiHtml('ecart', 'Écarts détectés', dash(c.ecart), loaded ? `${c.lates} ret. · ${c.gaps} gaps · ${c.abs} abs. · ${c.early} dép.` : 'en attente serveur', '#ef4444'),
      kpiHtml('pauses', 'Pauses à contrôler', dash(c.pauses), loaded ? `${c.lunch} déj. · ${c.coffee} café · ${c.nopause} sans` : 'en attente serveur', '#f59e0b'),
      kpiHtml('nice', 'À saisir sur Nice', String(c.nice), `${c.niceDone} saisis · ${Math.max(0, c.nice - c.niceDone)} restants`, '#8b5cf6'),
      kpiHtml('pannes', 'Pannes impactantes', String(c.pannes), 'requalifiées Panne / Outage', '#f43f5e'),
      kpiHtml('tolere', 'Tolérés (< 1 min)', dash(c.tolere), loaded ? `${c.tolAuto} auto · ${c.tolManual} validés` : `${c.tolManual} validés`, '#64748b')
    ].join('');
  }
  const root = $('audit-root');
  if (root && typeof root.querySelectorAll === 'function') {
    const map = {
      plan: loaded ? c.plan : '',
      ecart: loaded ? c.ecart : '',
      pauses: loaded ? c.pauses : '',
      nice: c.nice,
      pannes: c.pannes,
      tolere: loaded ? c.tolere : '',
      recurrences: c.recurrences != null ? c.recurrences : '',
      manques: c.manques != null ? c.manques : ''
    };
    root.querySelectorAll('[data-tabcount]').forEach(el => {
      const k = el.dataset.tabcount;
      const v = map[k];
      el.textContent = v === '' ? '' : String(v);
      if (el.classList) el.classList.toggle('hot', typeof v === 'number' && v > 0 && k !== 'tolere');
    });
    root.querySelectorAll('#au-ribbon button').forEach(x => { if (x.classList) x.classList.toggle('on', x.dataset.sub === S.sub); });
  }
}

function renderMainOnly() {
  const main = $('au-main'); if (!main) return;
  const A = window.ASSIDUITE;
  if (!A || !A.S.plans.size) { main.innerHTML = card('Chargement…', null, `<div class="au-empty">Chargement du planning (Horaire Agent / Profil Agent) via le collector…</div>`); return; }
  if (S.sub === 'plan') renderPlan(main);
  else if (S.sub === 'ecart') renderEcart(main);
  else if (S.sub === 'pauses') renderPauses(main);
  else if (S.sub === 'nice') renderNice(main);
  else if (S.sub === 'tolere') renderTolere(main);
  else if (S.sub === 'recurrences') renderRecurrences(main);
  else if (S.sub === 'manques') renderManques(main);
  else renderPannes(main);
  if (S.sub === 'plan' || S.sub === 'ecart' || S.sub === 'pauses') {
    const staleBanner = computeOverlay(S.date);
    if (staleBanner) main.insertAdjacentHTML('afterbegin', staleBanner);
  }
}

function render() {
  if (!S.built) return;
  if (!S.date) S.date = todayISO();
  const di = $('au-date'); if (di && di.value !== S.date) di.value = S.date;
  const dl = $('au-datelabel');
  if (dl) dl.innerHTML = S.range
    ? `<b>${esc(S.range.from)} → ${esc(S.range.to)}</b> (${periodLen()} j) · ${esc(tzName())}`
    : `<b>${S.date === todayISO() ? "Aujourd'hui" : esc(S.date)}</b> · ${esc(tzName())}`;
  paintKpisAndRibbon();
  renderMainOnly();
}

/* ───────────────────────── 11. SOUS-ONGLETS (Widescreen + SVG Charts) ───────────────────────── */

/* ── 1. Planning et effectif ── */
function renderPlan(main) {
  const iso = S.date;
  const an = planAnomaliesRange() || { noPlan: [], notInProfil: [], dup: [], overlap: [], ampli: [] };
  const em = tableEmptyFor(iso);
  const H = (rest) => [...(S.range ? ['Date'] : []), ...rest];
  const C = (r, rest) => [...(S.range ? [td(esc(r._d || S.date), 'au-time')] : []), ...rest];
  const allItems = [...an.noPlan, ...an.notInProfil, ...an.dup, ...an.overlap, ...an.ampli];
  const doneCount = allItems.filter(x => (ST.decisions[x.uid] || {}).status).length;
  const todoCount = Math.max(0, allItems.length - doneCount);

  const viz = `<div class="au-grid">
    ${card('Répartition des anomalies planning', allItems.length,
      svgRankBars([
        { label: 'Sans planning', value: an.noPlan.length, color: '#0ea5e9' },
        { label: 'Hors profil agent', value: an.notInProfil.length, color: '#8b5cf6' },
        { label: 'Doublons journée', value: an.dup.length, color: '#f59e0b' },
        { label: 'Chevauchements', value: an.overlap.length, color: '#ef4444' },
        { label: 'Amplitudes > 12h', value: an.ampli.length, color: '#f43f5e' }
      ]), { span: 'au-s8', accent: '#0ea5e9', right: filterBar(todoCount, doneCount) })}
    ${card('Avancement vérification', `${doneCount}/${allItems.length}`,
      `<div class="au-ring-row">
        ${svgRing(doneCount, allItems.length, '#10b981', 64)}
        <div class="au-ring-stats">
          <div class="au-leg-row"><span class="au-leg-lbl">Anomalies vérifiées</span><span class="au-leg-val">${doneCount}</span></div>
          <div class="au-leg-row"><span class="au-leg-lbl">En attente de revue</span><span class="au-leg-val">${todoCount}</span></div>
          <div class="au-leg-row"><span class="au-leg-lbl">Profil agent chargé</span><span class="au-leg-val">${an.hasProfil === false ? 'Non' : 'Oui'}</span></div>
        </div>
      </div>`, { span: 'au-s4', accent: '#10b981' })}
  </div>`;

  const rowOpts = { requal: false, comment: false, checkLabel: 'Vu', useFilter: true };
  const cNoPlan = card('Agents des profils actifs sans planning attribué', an.noPlan.length,
    table(H(['Agent', 'Nice ID', 'Workday', 'Action']), an.noPlan.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.nice), 'au-mono'), td(esc(r.wd || '-'), 'au-muted')]), rowOpts)).join(''), em, { maxH: 300 }),
    { span: 'au-s6', accent: '#0ea5e9' });
  const cNotProfil = card('Agents présents au planning mais absents du profil agent', an.notInProfil.length,
    (an.hasProfil === false ? `<div class="au-empty">Fichier « Profil Agent » du mois non chargé - détection indisponible.</div>` : '') +
    table(H(['Agent', 'Nice ID', 'Shift prévu', 'Action']), an.notInProfil.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.nice), 'au-mono'), td(esc(r.shift), 'au-time')]), rowOpts)).join(''), em, { maxH: 300 }),
    { span: 'au-s6', accent: '#8b5cf6' });
  const cDup = card('Doublons de planning sur la journée', an.dup.length,
    table(H(['Agent', 'Nice ID', 'Nb', 'Shifts', 'Action']), an.dup.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.nice), 'au-mono'), td(String(r.n), 'au-dur'), td(esc(r.shifts), 'au-time')]), rowOpts)).join(''), em, { maxH: 250 }),
    { span: 'au-s4', accent: '#f59e0b' });
  const cOv = card('Chevauchements d\'horaires', an.overlap.length,
    table(H(['Agent', 'Nice ID', 'Détail', 'Action']), an.overlap.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.nice), 'au-mono'), td(esc(r.detail))]), rowOpts)).join(''), em, { maxH: 250 }),
    { span: 'au-s4', accent: '#ef4444' });
  const cAmpli = card('Amplitudes horaires anormales (&gt; 12h)', an.ampli.length,
    table(H(['Agent', 'Nice ID', 'Détail', 'Action']), an.ampli.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.nice), 'au-mono'), td(esc(r.detail))]), rowOpts)).join(''), em, { maxH: 250 }),
    { span: 'au-s4', accent: '#f43f5e' });

  main.innerHTML = `${viz}<div class="au-grid">${cNoPlan}${cNotProfil}${cDup}${cOv}${cAmpli}</div>`;
  bindRequal();
}

/* ── 2. Audit écart (4 checklists) ── */
function renderEcart(main) {
  const iso = S.date;
  const lates = listFor('lates') || [], gaps = listFor('gaps') || [], abs = listFor('absences') || [], early = listFor('early') || [];
  const em = tableEmptyFor(iso);
  const H = (rest) => [...(S.range ? ['Date'] : []), ...rest];
  const C = (r, rest) => [...(S.range ? [td(esc(r._d || S.date), 'au-time')] : []), ...rest];
  const all = [...lates, ...gaps, ...abs, ...early];
  const doneCount = all.filter(x => (ST.decisions[x.uid] || {}).status).length;
  const todoCount = Math.max(0, all.length - doneCount);

  const topDur = [
    ...lates.map(r => ({ label: shortName(r.agent, 18), value: Math.max(0, r.durSec || 0), display: fmtShortDur(r.durSec), color: '#ef4444', tip: `${r.agent} — Retard ${fmtDeltaSec(r.durSec)}` })),
    ...gaps.map(r => ({ label: shortName(r.agent, 18), value: Math.round((r.durMs || 0) / 1000), display: fmtShortDur((r.durMs || 0) / 1000), color: '#f59e0b', tip: `${r.agent} — Gap ${fmtDurMs(r.durMs)}` })),
    ...early.map(r => ({ label: shortName(r.agent, 18), value: Math.round((r.durMs || 0) / 1000), display: fmtShortDur((r.durMs || 0) / 1000), color: '#8b5cf6', tip: `${r.agent} — Départ anticipé ${fmtDurMs(r.durMs)}` }))
  ].filter(x => x.value > 0).sort((a, b) => b.value - a.value).slice(0, 6);

  const viz = `<div class="au-grid">
    ${card('Répartition des écarts', all.length,
      svgDonut([
        { label: 'Retards arrivée', value: lates.length, color: '#ef4444' },
        { label: 'Gaps shift', value: gaps.length, color: '#f59e0b' },
        { label: 'Absences', value: abs.length, color: '#f43f5e' },
        { label: 'Départs anticipés', value: early.length, color: '#8b5cf6' }
      ], { size: 92, stroke: 10, centerLbl: 'ÉCARTS' }),
      { span: 'au-s5', accent: '#ef4444', right: filterBar(todoCount, doneCount) })}
    ${card('Principaux impacts par durée', topDur.length,
      svgRankBars(topDur, { empty: 'Aucun écart horodaté sur la période.' }),
      { span: 'au-s7', accent: '#f59e0b', sub: 'Retards · Gaps · Départs anticipés' })}
  </div>`;

  const rowOpts = { useFilter: true };
  const cLates = card('A. Retards à l\'arrivée', lates.length, table(
    H(['Agent', 'Début Shift', 'Fin Shift', 'Heure début retard', 'Heure fin retard', 'Durée totale', 'Statut / Requalification', 'Commentaire', 'Action']),
    lates.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(fmtMin(r.shiftS), 'au-time'), td(fmtMin(r.shiftE), 'au-time'), td(esc(r.start), 'au-time'), td(esc(r.end), 'au-time'), td(fmtDeltaSec(r.durSec), 'au-dur')]), rowOpts)).join(''), em),
    { span: 'au-s12', accent: '#ef4444', note: "Les retards de moins d'une minute basculent automatiquement dans « Retards &amp; dépassements tolérés » sans coche · « Vrai retard » validé : &lt; 1 minute → « Retards &amp; dépassements tolérés », sinon → « Audit saisie écart sur Nice » (section Retards) · « Panne / Outage » → « Pannes impactantes recensées »." });

  const cGaps = card('B. Gaps - déconnexions en cours de shift', gaps.length, table(
    H(['Agent', 'Délogage', 'Relogage', 'Durée gap', 'Requalification', 'Commentaire', 'Action']),
    gaps.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.start), 'au-time'), td(esc(r.end), 'au-time'), td(fmtDurMs(r.durMs), 'au-dur')]), rowOpts)).join(''), em),
    { span: 'au-s7', accent: '#f59e0b', note: "Délogages (LoggedOut) ≥ 2 min bornés au shift planifié de l'agent sur la date concernée." });

  const cAbs = card('C. Absences détectées', abs.length, table(
    H(['Agent', 'Shift prévu', 'Statut', 'Action']),
    abs.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.shift), 'au-time')]), { requal: true, comment: false, useFilter: true })).join(''), em),
    { span: 'au-s5', accent: '#f43f5e' });

  const cEarly = card('D. Départs anticipés - déconnexion avant fin de shift', early.length, table(
    H(['Agent', 'Fin prévue', 'Départ réel', 'Durée manquante', 'Requalification', 'Commentaire', 'Action']),
    early.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.endPrevu), 'au-time'), td(esc(r.endReel), 'au-time'), td(fmtDurMs(r.durMs), 'au-dur')]), rowOpts)).join(''), em),
    { span: 'au-s12', accent: '#8b5cf6' });

  main.innerHTML = `${viz}<div class="au-grid">${cLates}${cGaps}${cAbs}${cEarly}</div>`;
  bindRequal();
}

/* ── 3. Audit des pauses ── */
function renderPauses(main) {
  const iso = S.date;
  const lunch = listFor('lunch') || [], coffee = listFor('coffee') || [], nopause = listFor('nopause') || [];
  const em = tableEmptyFor(iso);
  const H = (rest) => [...(S.range ? ['Date'] : []), ...rest];
  const C = (r, rest) => [...(S.range ? [td(esc(r._d || S.date), 'au-time')] : []), ...rest];
  const all = [...lunch, ...coffee, ...nopause];
  const doneCount = all.filter(x => (ST.decisions[x.uid] || {}).status).length;
  const todoCount = Math.max(0, all.length - doneCount);

  const topOver = [
    ...lunch.map(r => ({ label: shortName(r.agent, 18), value: Math.round((r.durMs || 0) / 1000), display: fmtShortDur((r.durMs || 0) / 1000), color: '#f59e0b', tip: `${r.agent} — Déjeuner +${fmtDurMs(r.durMs)}` })),
    ...coffee.map(r => ({ label: shortName(r.agent, 18), value: parseDurToSec(r.over), display: String(r.over || '-'), color: '#0ea5e9', tip: `${r.agent} — Pause café +${r.over}` }))
  ].filter(x => x.value > 0).sort((a, b) => b.value - a.value).slice(0, 6);

  const viz = `<div class="au-grid">
    ${card('Répartition des anomalies de pauses', all.length,
      svgDonut([
        { label: 'Déjeuner > 1h', value: lunch.length, color: '#f59e0b' },
        { label: 'Pause café', value: coffee.length, color: '#0ea5e9' },
        { label: 'Sans pause prise', value: nopause.length, color: '#ef4444' }
      ], { size: 92, stroke: 10, centerLbl: 'PAUSES' }),
      { span: 'au-s5', accent: '#f59e0b', right: filterBar(todoCount, doneCount) })}
    ${card('Principaux dépassements de pauses', topOver.length,
      svgRankBars(topOver, { empty: 'Aucun dépassement de pause sur la période.' }),
      { span: 'au-s7', accent: '#0ea5e9', sub: 'Déjeuner · Pause café' })}
  </div>`;

  const cLunch = card('A. Retards après pause « Déjeuner » (standard 01:00:00)', lunch.length, table(
    H(['Agent', 'Début pause', 'Durée pause', 'Début dépassement', 'Fin dépassement', 'Dépassement', 'Action']),
    lunch.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.pauseStart || '-'), 'au-time'), td(esc(r.pauseDur || '-'), 'au-time'), td(esc(r.start), 'au-time'), td(esc(r.end), 'au-time'), td(fmtDurMs(r.durMs), 'au-dur')]), { requal: false, comment: false, checkLabel: 'Confirmé', useFilter: true })).join(''), em),
    { span: 'au-s12', accent: '#f59e0b', note: "Temps de déjeuner &gt; 01:00:00 dans les Timelines. Confirmé : &lt; 1 minute → « Retards &amp; dépassements tolérés », sinon → « Audit saisie écart sur Nice » (section Retards)." });

  const cCoffee = card('B. Dépassements de « Pause café »', coffee.length, table(
    H(['Agent', 'Prod planifiée', 'Accordé', 'Pris', 'Dépassement', 'Action']),
    coffee.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.prod), 'au-time'), td(esc(r.alloted), 'au-time'), td(esc(r.pris), 'au-time'), td(esc(r.over), 'au-dur')]), { requal: false, comment: false, checkLabel: 'Vu', useFilter: true })).join(''), em),
    { span: 'au-s7', accent: '#0ea5e9', note: "Barème : 1h→5min · 2h→10min · 3h→15min · 4h→20min · 5h→25min · 6h à 8h→30min · 9h→35min · 10h→40min · 11h→45min · 12h→50min." });

  const cNoPause = card('C. Agents sans pause prise (&gt; 01:00:00 de travail effectif)', nopause.length, table(
    H(['Agent', 'Début shift', 'Travail effectif', 'Action']),
    nopause.map(r => checkRow(r, C(r, [td(esc(r.agent), 'au-agent'), td(esc(r.shift), 'au-time'), td(esc(r.work), 'au-dur')]), { requal: false, comment: false, checkLabel: 'Vu', useFilter: true })).join(''), em),
    { span: 'au-s5', accent: '#ef4444', note: "Aucune pause (Away) enregistrée depuis le début du shift - à accorder par le superviseur." });

  main.innerHTML = `${viz}<div class="au-grid">${cLunch}${cCoffee}${cNoPause}</div>`;
  bindRequal();
}

/* ── 4. Audit saisie écart sur Nice ── */
const NICE_SECTIONS = [
  ['absence', 'Absences', '#f43f5e'],
  ['retard', 'Retards (arrivée + après pause déjeuner)', '#ef4444'],
  ['consultation', 'Consultations médicales (gaps requalifiés)', '#0ea5e9'],
  ['depart', 'Départs anticipés', '#8b5cf6']
];
function resolveEntryNiceId(uid, v) {
  const direct = String((v && v.nice) || '').trim();
  if (direct && direct !== '-') return direct;
  const item = uid ? findItem(uid) : null;
  if (item && item.nice && String(item.nice).trim() !== '-') return String(item.nice).trim();
  const agent = String((v && v.agent) || '').trim();
  const A = window.ASSIDUITE;
  if (agent && A) {
    if (typeof A.listeActiveEntry === 'function') {
      const hit = A.listeActiveEntry({ name: agent });
      if (hit && hit.nice) return String(hit.nice).trim();
    }
    if (typeof A.resolveNiceId === 'function') {
      const resolved = A.resolveNiceId(agent);
      if (resolved) return String(resolved).trim();
    }
    const list = A.LISTE_ACTIVE_AGENTS;
    if (list && typeof list === 'object') {
      const normTxt = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
      const target = normTxt(agent);
      for (const [id, info] of Object.entries(list)) {
        if (info && normTxt(info.n) === target) return String(id).trim();
      }
    }
  }
  const uidSeg = String(uid || '').split('|')[2] || '';
  if (/^\d{4,}$/.test(uidSeg.trim())) return uidSeg.trim();
  return '';
}
function renderNice(main) {
  const entries = Object.entries(ST.nice);
  const doneAll = entries.filter(([, v]) => v.done).length;
  const todoAll = Math.max(0, entries.length - doneAll);
  const secBars = NICE_SECTIONS.map(([sec, lbl, col]) => {
    const rows = entries.filter(([, v]) => v.section === sec);
    const done = rows.filter(([, v]) => v.done).length;
    return { label: lbl.split('(')[0].trim(), value: rows.length, display: `${done}/${rows.length}`, color: col, tip: `${lbl} : ${done} saisis sur ${rows.length}` };
  });

  const viz = `<div class="au-grid">
    ${card('Progression de saisie Nice (WFM)', `${doneAll}/${entries.length}`,
      `<div class="au-ring-row">
        ${svgRing(doneAll, entries.length, '#8b5cf6', 64)}
        <div class="au-ring-stats">
          <div class="au-nice-meta"><span>Total : <b>${entries.length}</b></span><span>Saisis : <b>${doneAll}</b></span><span>Restants : <b>${todoAll}</b></span></div>
          <div class="au-empty" style="padding:2px 0">Alimenté automatiquement par les validations des sous-onglets « Audit écart » et « Audit des pauses ».</div>
        </div>
      </div>`, { span: 'au-s5', accent: '#8b5cf6', right: filterBar(todoAll, doneAll) })}
    ${card('Répartition par rubrique Nice', entries.length,
      svgRankBars(secBars), { span: 'au-s7', accent: '#10b981', sub: 'Saisis / total' })}
  </div>`;

  const secCards = NICE_SECTIONS.map(([sec, label, col]) => {
    const rows = entries
      .filter(([, v]) => v.section === sec)
      .map(([uid, v]) => [uid, v, resolveEntryNiceId(uid, v)])
      .filter(([, v, niceId]) => {
        if (S.filterMode === 'todo' && v.done) return false;
        if (S.filterMode === 'done' && !v.done) return false;
        return matchSearch([v.agent, niceId, v.date, v.detail]);
      });
    return card(label, rows.length, table(['Agent', 'ID NICE', 'Date', 'Détail de l\'écart', 'Saisi sur Nice'],
      rows.map(([uid, v, niceId]) => `<tr class="${v.done ? 'au-ok' : ''}">
        ${td(esc(v.agent), 'au-agent')}${td(esc(niceId || '-'), 'au-mono')}${td(esc(v.date || ''), 'au-time')}${td(esc(v.detail || ''))}
        <td style="text-align:center"><label class="au-chk-lbl"><input type="checkbox" class="au-check" data-check="${esc(uid)}" data-nice-done="1" ${v.done ? 'checked' : ''} /> <span>Saisi</span></label></td>
      </tr>`).join(''), 'Aucun écart en attente dans cette rubrique.', { maxH: 300 }),
    { span: 'au-s6', accent: col });
  }).join('');

  main.innerHTML = `${viz}<div class="au-grid">${secCards}</div>`;
}

/* ── 5. Pannes impactantes recensées ── */
function renderPannes(main) {
  const allRows = Object.entries(ST.pannes);
  const rows = allRows.filter(([, v]) => matchSearch([v.agent, v.type, v.date, v.comment, v.start, v.end]));
  const byType = (t) => allRows.filter(([, v]) => String(v.type || '').toLowerCase().includes(t)).length;
  const viz = `<div class="au-grid">
    ${card('Répartition par type d\'impact', allRows.length,
      svgDonut([
        { label: 'Retard', value: byType('retard'), color: '#ef4444' },
        { label: 'Gap', value: byType('gap'), color: '#f59e0b' },
        { label: 'Départ anticipé', value: byType('départ') + byType('depart'), color: '#8b5cf6' }
      ], { size: 88, stroke: 10, centerLbl: 'PANNES' }),
      { span: 'au-s5', accent: '#f43f5e' })}
    ${card('Synthèse incidents', allRows.length,
      `<div class="au-empty" style="padding:10px 2px">Alimenté automatiquement par les éléments requalifiés « Panne / Outage » depuis les checklists Retards, Gaps et Départs anticipés.</div>
       <div class="au-nice-meta"><span>Total recensé : <b>${allRows.length}</b></span><span>Affichés : <b>${rows.length}</b></span></div>`,
      { span: 'au-s7', accent: '#64748b' })}
  </div>`;
  const tbl = card('Pannes impactantes recensées', rows.length,
    table(['Agent', 'Type initial', 'Date', 'Heure début', 'Heure fin', 'Durée impact', 'Commentaire / Détail de la panne'],
      rows.map(([uid, v]) => `<tr>
        ${td(esc(v.agent), 'au-agent')}${td(esc(v.type || ''))}${td(esc(v.date || ''), 'au-time')}
        ${td(esc(v.start || ''), 'au-time')}${td(esc(v.end || ''), 'au-time')}${td(esc(v.dur || ''), 'au-dur')}
        <td><input class="au-inp" data-pcomment="${esc(uid)}" value="${esc(v.comment || '')}" placeholder="Détail de la panne…" /></td>
      </tr>`).join(''), 'Aucune panne requalifiée pour le moment.'),
    { span: 'au-s12', accent: '#f43f5e' });
  main.innerHTML = `${viz}<div class="au-grid">${tbl}</div>`;
}

/* ── 6. Retards & dépassements tolérés (< 1 minute) ── */
function renderTolere(main) {
  const { routed, auto } = tolereData();
  const rFiltered = routed.filter(([uid, v]) => matchSearch([v.agent, v.date, v.type, v.start, v.end, (ST.decisions[uid] || {}).comment]));
  const aFiltered = auto.filter(it => matchSearch([it.agent, it.date || it._d, it._autoType, it.start, it.end, (ST.decisions[it.uid] || {}).comment]));
  const total = routed.length + auto.length;

  const isLunch = (t) => String(t || '').toLowerCase().includes('déjeuner') || String(t || '').toLowerCase().includes('dejeuner');
  const lunchCnt = routed.filter(([, v]) => isLunch(v.type)).length + auto.filter(it => isLunch(it._autoType)).length;
  const lateCnt = total - lunchCnt;

  const viz = `<div class="au-grid">
    ${card('Origine des tolérés (< 1 min)', total,
      svgDonut([
        { label: 'Bascule auto (< 1m)', value: auto.length, color: '#64748b' },
        { label: 'Validés manuellement', value: routed.length, color: '#0ea5e9' }
      ], { size: 88, stroke: 10, centerLbl: 'TOLÉRÉS' }),
      { span: 'au-s6', accent: '#64748b' })}
    ${card('Nature des dépassements', total,
      svgRankBars([
        { label: 'Retard arrivée', value: lateCnt, color: '#f59e0b' },
        { label: 'Pause déjeuner', value: lunchCnt, color: '#0ea5e9' }
      ]), { span: 'au-s6', accent: '#0ea5e9' })}
  </div>`;

  const rows = rFiltered.map(([uid, v]) => `<tr>
        ${td(esc(v.agent), 'au-agent')}${td(esc(v.date || ''), 'au-time')}${td(esc(v.type || ''))}
        ${td(esc(v.start || ''), 'au-time')}${td(esc(v.end || ''), 'au-time')}${td(esc(v.dur || ''), 'au-dur')}
        <td><input class="au-inp" data-comment="${esc(uid)}" value="${esc((ST.decisions[uid] || {}).comment || '')}" placeholder="Commentaire…" /></td>
      </tr>`).join('')
    + aFiltered.map(it => `<tr>
        ${td(esc(it.agent), 'au-agent')}${td(esc(it.date || it._d || S.date), 'au-time')}
        <td>${esc(it._autoType)} <span class="au-muted">· auto</span></td>
        ${td(esc(it.start || '-'), 'au-time')}${td(esc(it.end || '-'), 'au-time')}
        ${td(it.durMs != null ? fmtDurMs(it.durMs) : (it.durSec != null ? fmtDurMs(it.durSec * 1000) : '-'), 'au-dur')}
        <td><input class="au-inp" data-comment="${esc(it.uid)}" value="${esc((ST.decisions[it.uid] || {}).comment || '')}" placeholder="Commentaire…" /></td>
      </tr>`).join('');

  const tbl = card('Retards & dépassements tolérés (&lt; 1 minute)', rFiltered.length + aFiltered.length,
    table(['Agent', 'Date', 'Type', 'Heure début', 'Heure fin', 'Durée', 'Commentaire'], rows, tableEmptyFor(S.date) || 'Aucun élément détecté.'),
    { span: 'au-s12', accent: '#64748b', note: "Alimenté automatiquement : retards à l'arrivée et dépassements de pause déjeuner &lt; 1 minute détectés sur la date affichée (tolérés, sans saisie Nice) + « Vrai retard » et dépassements confirmés de moins d'une minute." });
  main.innerHTML = `${viz}<div class="au-grid">${tbl}</div>`;
}

/* ── 7 & 8. Overlay récurrences ── */
function recOverlay(main, iso) {
  const n = recDays();
  const st = recStatus(iso, n);
  if (st === 'ok') return false;
  const ov = document.createElement('div');
  ov.className = 'au-overlay';
  ov.innerHTML = st === 'failed'
    ? `<div class="au-ov-warn">Calculs serveur indisponibles</div><div class="au-ov-desc">Les récurrences sont calculées serveur sur la fenêtre de ${n} jour(s) - aucun calcul local. Vérifiez la connexion puis réessayez.</div><button class="au-btn au-btn-pri" data-act="retry-rec">↻ Réessayer</button>`
    : `<div class="au-spin"></div><div class="au-ov-title">Calcul des récurrences serveur (${n} jour(s)) en cours…</div>`;
  main.appendChild(ov);
  if (st === 'loading') fetchRecurrences(iso, n);
  return true;
}

/* ── 7. Récurrences des dépassements de pauses ── */
function renderRecurrences(main) {
  const iso = S.date;
  const n = recDays();
  main.innerHTML = `<div class="au-banner au-banner-info">Fenêtre : <b>${n} jour(s)</b> se terminant le <b>${esc(iso)}</b> (date affichée incluse) · tri par récurrences décroissantes · somme des dépassements sur tous les jours de la fenêtre.</div>`;
  if (recOverlay(main, iso)) return;
  const rec = recFor(iso, n);
  const nd = (rec && rec.dates_no_data && rec.dates_no_data.length)
    ? `<div class="au-banner au-banner-warn">Aucune Timeline source dans la base pour : ${rec.dates_no_data.map(esc).join(', ')} — les récurrences de ces jours ne peuvent pas être comptées.</div>`
    : '';
  const datesOf = (a) => (a.dates || []).join(', ');
  const lunch = ((rec && rec.lunch) || []).filter(a => matchSearch([a.agent, datesOf(a)]));
  const coffee = ((rec && rec.coffee) || []).filter(a => matchSearch([a.agent, datesOf(a)]));

  const viz = `<div class="au-grid">
    ${card('Top récurrences — Pause Déjeuner', lunch.length,
      svgRankBars(lunch.slice(0, 8).map(a => ({ label: shortName(a.agent, 18), value: a.n, display: `${a.n}× · ${fmtShortDur((a.durMs || 0) / 1000)}`, color: '#f59e0b', tip: `${a.agent} : ${a.n} occurrences (${fmtDurMs(a.durMs)})` })),
        { empty: 'Aucune récurrence déjeuner sur la fenêtre.' }),
      { span: 'au-s6', accent: '#f59e0b' })}
    ${card('Top récurrences — Pause Café', coffee.length,
      svgRankBars(coffee.slice(0, 8).map(a => ({ label: shortName(a.agent, 18), value: a.n, display: `${a.n}× · ${fmtShortDur((a.durMs || 0) / 1000)}`, color: '#0ea5e9', tip: `${a.agent} : ${a.n} occurrences (${fmtDurMs(a.durMs)})` })),
        { empty: 'Aucune récurrence café sur la fenêtre.' }),
      { span: 'au-s6', accent: '#0ea5e9' })}
  </div>`;

  const cLunch = card('A. Pause « Déjeuner » - dépassements (&gt; 01:00:00)', lunch.length, table(
    ['Agent', 'Occ.', 'Durée cumulée', 'Dates concernées'],
    lunch.map(a => `<tr>${td(esc(a.agent), 'au-agent')}${td(`<b>${a.n}</b>`, 'au-dur')}${td(fmtDurMs(a.durMs), 'au-dur')}${td(esc(datesOf(a)), 'au-muted')}</tr>`).join('')),
    { span: 'au-s6', accent: '#f59e0b' });

  const cCoffee = card('B. « Pause café » - dépassements (barème heures de prod)', coffee.length, table(
    ['Agent', 'Occ.', 'Durée cumulée', 'Dates concernées'],
    coffee.map(a => `<tr>${td(esc(a.agent), 'au-agent')}${td(`<b>${a.n}</b>`, 'au-dur')}${td(fmtDurMs(a.durMs), 'au-dur')}${td(esc(datesOf(a)), 'au-muted')}</tr>`).join('')),
    { span: 'au-s6', accent: '#0ea5e9' });

  main.innerHTML = main.innerHTML + nd + viz + `<div class="au-grid">${cLunch}${cCoffee}</div>`;
}

/* ── 8. Audit manqués agent ── */
function renderManques(main) {
  const iso = S.date;
  const n = recDays();
  main.innerHTML = `<div class="au-banner au-banner-info">Audit manqués agent · fenêtre : <b>${n} jour(s)</b> se terminant le <b>${esc(iso)}</b> · « Rejetés » = <b>Rejected</b> · « Non répondu » = <b>Not accepted / NoAnswer</b>.</div>`;
  if (recOverlay(main, iso)) return;
  const rec = recFor(iso, n);
  const manques = (rec && rec.manques) || [];
  const datesOf = (a) => (a.dates || []).join(', ');
  const mails = manques.filter(a => (a.nrM || a.rejM) && matchSearch([a.agent, datesOf(a)])).sort((x, y) => y.nrM - x.nrM || y.rejM - x.rejM);
  const appels = manques.filter(a => (a.nrA || a.rejA) && matchSearch([a.agent, datesOf(a)])).sort((x, y) => y.nrA - x.nrA || y.rejA - x.rejA);
  const tNr = manques.reduce((s, a) => s + a.nrTotal, 0), tRej = manques.reduce((s, a) => s + a.rejTotal, 0);

  const summary = `<div class="au-card au-s12" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">
    <div class="au-nice-meta"><span>Total non répondu : <b>${tNr}</b></span><span>·</span><span>Total rejetés (Rejected) : <b>${tRej}</b></span><span>·</span><span>Agents concernés : <b>${manques.length}</b></span></div>
    <span class="au-h-sub">Appels : ${appels.length} agent(s) · Mails : ${mails.length} agent(s)</span>
  </div>`;

  const viz = `<div class="au-grid">
    ${card('Top manqués — Appels', appels.length,
      svgStackedBars(appels.slice(0, 8).map(a => ({ label: shortName(a.agent, 18), a: a.nrA || 0, b: a.rejA || 0 })),
        { colA: '#ef4444', colB: '#f59e0b', lblA: 'Non répondu', lblB: 'Rejeté', empty: 'Aucun appel manqué sur la fenêtre.' }),
      { span: 'au-s6', accent: '#ef4444' })}
    ${card('Top manqués — Mails (Case-SF)', mails.length,
      svgStackedBars(mails.slice(0, 8).map(a => ({ label: shortName(a.agent, 18), a: a.nrM || 0, b: a.rejM || 0 })),
        { colA: '#8b5cf6', colB: '#0ea5e9', lblA: 'Non répondu', lblB: 'Rejeté', empty: 'Aucun mail manqué sur la fenêtre.' }),
      { span: 'au-s6', accent: '#8b5cf6' })}
  </div>`;

  const cardAppels = card('A. Non répondu - Appels', appels.length, table(
    ['Agent', 'Non rép.', 'Rejetés', 'Total', 'Dates concernées'],
    appels.map(a => `<tr>${td(esc(a.agent), 'au-agent')}${td(`<b>${a.nrA}</b>`, 'au-dur')}${td(String(a.rejA), 'au-dur')}${td(`<b>${a.nrA + a.rejA}</b>`, 'au-dur')}${td(esc(datesOf(a)), 'au-muted')}</tr>`).join('')),
    { span: 'au-s6', accent: '#ef4444' });

  const cardMails = card('B. Non répondu - Mails (Case-SF)', mails.length, table(
    ['Agent', 'Non rép.', 'Rejetés', 'Total', 'Dates concernées'],
    mails.map(a => `<tr>${td(esc(a.agent), 'au-agent')}${td(`<b>${a.nrM}</b>`, 'au-dur')}${td(String(a.rejM), 'au-dur')}${td(`<b>${a.nrM + a.rejM}</b>`, 'au-dur')}${td(esc(datesOf(a)), 'au-muted')}</tr>`).join('')),
    { span: 'au-s6', accent: '#8b5cf6' });

  main.innerHTML = main.innerHTML + `<div class="au-grid">${summary}</div>` + viz + `<div class="au-grid">${cardAppels}${cardMails}</div>`;
}

/* ───────────────────────── 12. INITIALISATION ───────────────────────── */
function ensureAssiduite() {
  const A = window.ASSIDUITE;
  if (!A) return null;
  if (!A.S.built && typeof A.init === 'function') { try { A.init(); } catch (e) { /* module indisponible */ } }
  return A;
}
function init() {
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
    if (el && el.id !== 'au-date' && $('audit-root') && $('audit-root').contains(el)) return;
    render();
    for (const d of rangeDays()) {
      fetchCompute(d);
      if (computeStatus(d) === 'loading' && !COMPUTE.pending.has(d)) fetchCompute(d);
    }
    if ((S.sub === 'recurrences' || S.sub === 'manques') && recStatus(S.date, recDays()) === 'loading' && !RECC.pending.has(S.date + '|' + recDays())) fetchRecurrences(S.date, recDays());
  }, 15000);
}
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.querySelector('[data-tab="audit"]');
  if (btn) btn.addEventListener('click', () => { if (!S.built) init(); else render(); });
  if (location.hash.slice(1) === 'audit') init();
});
window.AUDIT = { init, render, S, ST, SYNC, COMPUTE, RECC, routeItem, unrouteItem, resolveEntryNiceId, saveStore, mergeRemote, sliceForDate, remoteLoad, pushDate, paintSync, paintCalc, connectWS, fetchCompute, computeStatus, computeFor, fetchRecurrences, recFor, recStatus, recDays,
  latesFor, gapsFor, absencesFor, earlyFor, lunchFor, coffeeFor, nopauseFor, planAnomaliesFor, listFor, planAnomaliesRange, rangeDays, periodLen, applyPeriod };
})();
