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
    init: ['au-wait', 'Synchronisation…'],
    on: ['au-ok', 'Synchronisé en temps réel'],
    off: ['au-off', 'Hors ligne - reconnexion…']
  }[SYNC.status] || ['au-wait', 'Synchronisation…'];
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
    ok: ['au-ok', 'Calculs serveur - iso'],
    stale: ['au-off', 'Calculs serveur - recalcul…'],
    failed: ['au-off', 'Calculs serveur indisponibles'],
    loading: ['au-wait', 'Calculs serveur…']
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
      /* Re-rendu dès qu'un calcul de la fenêtre affichée arrive (mode période
         inclus) : les checklists suivent la date sans attendre le tick 15 s. */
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
/* Overlay plein affichage pendant le calcul serveur (fond flouté) + état d'erreur.
   Trois états bien distincts : en cours (spinner), pas de données pour la date
   (404 no_timelines_for_date - le collector récupère à la demande), échec réel. */
function computeOverlay(iso) {
  if (S.range) {
    const days = rangeDays();
    if (days.some(d => computeStatus(d) === 'loading')) { const main = $('au-main'); if (main) { const ov = document.createElement('div'); ov.className = 'au-overlay'; ov.innerHTML = `<div class="au-spin"></div><div style="font-size:12px;font-weight:700;color:var(--muted)">Calculs serveur en cours…</div>`; main.appendChild(ov); } return ''; }
    const noData = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) === 'no_timelines_for_date');
    const failed = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) !== 'no_timelines_for_date');
    const main = $('au-main');
    if (failed.length) { if (main) { const ov = document.createElement('div'); ov.className = 'au-overlay'; ov.innerHTML = `<div style="font-size:12.5px;font-weight:800;color:#b45309">⚠ Calculs serveur indisponibles</div><div class="au-muted" style="font-size:11px;max-width:340px;text-align:center">L'affichage reste identique sur tous les postes : aucun calcul local n'est effectué. Vérifiez la connexion puis réessayez.</div><button class="au-btn" data-act="retry-calc">↻ Réessayer</button>`; main.appendChild(ov); } return ''; }
    if (noData.length === days.length) { if (main) { const ov = document.createElement('div'); ov.className = 'au-overlay'; ov.innerHTML = `<div style="font-size:12.5px;font-weight:800;color:#b45309">ℹ Aucune donnée Timelines sur la période ${esc(S.range.from)} → ${esc(S.range.to)}</div><div class="au-muted" style="font-size:11px;max-width:360px;text-align:center">Ni live ni archive dans la base pour ces journées - le collector les récupère à la demande. Réessayez dans quelques instants.</div><button class="au-btn" data-act="retry-calc">↻ Réessayer</button>`; main.appendChild(ov); } return ''; }
    if (days.some(d => computeStatus(d) === 'stale')) return `<div class="au-card" style="border-color:#f59e0b"><div class="au-empty" style="color:#b45309">⚠ Derniers calculs serveur affichés - nouveau calcul en cours ou indisponible (aucun calcul local).</div></div>`;
    return '';
  }
  const st = computeStatus(iso);
  if (st === 'ok') return '';
  if (st === 'stale') return `<div class="au-card" style="border-color:#f59e0b"><div class="au-empty" style="color:#b45309">⚠ Derniers calculs serveur affichés - nouveau calcul en cours ou indisponible (aucun calcul local).</div></div>`;
  const main = $('au-main');
  const ov = document.createElement('div');
  ov.className = 'au-overlay';
  const errCode = computeErr(iso);
  ov.innerHTML = st === 'failed'
    ? (errCode === 'no_timelines_for_date'
      ? `<div style="font-size:12.5px;font-weight:800;color:#b45309">ℹ Aucune donnée Timelines pour le ${esc(iso)}</div><div class="au-muted" style="font-size:11px;max-width:360px;text-align:center">Ni live ni archive dans la base pour cette journée - le collector la récupère à la demande. Réessayez dans quelques instants.</div><button class="au-btn" data-act="retry-calc">↻ Réessayer</button>`
      : errCode === 'month_not_parsed'
        ? `<div style="font-size:12.5px;font-weight:800;color:#b45309">ℹ Planning du mois non chargé</div><div class="au-muted" style="font-size:11px;max-width:360px;text-align:center">La base ne contient pas encore le planning parsé du mois concerné.</div><button class="au-btn" data-act="retry-calc">↻ Réessayer</button>`
        : `<div style="font-size:12.5px;font-weight:800;color:#b45309">⚠ Calculs serveur indisponibles</div><div class="au-muted" style="font-size:11px;max-width:340px;text-align:center">L'affichage reste identique sur tous les postes : aucun calcul local n'est effectué. Vérifiez la connexion puis réessayez.</div><button class="au-btn" data-act="retry-calc">↻ Réessayer</button>`)
    : `<div class="au-spin"></div><div style="font-size:12px;font-weight:700;color:var(--muted)">Calculs serveur en cours…</div>`;
  if (main) main.appendChild(ov);
  return '';
}
/* Message d'attente / d'erreur pour les tableaux (jamais « Aucun élément détecté »
   tant que le calcul serveur n'a pas abouti). */
function tableEmptyFor(iso) {
  if (S.range) {
    const days = rangeDays();
    if (days.some(d => computeStatus(d) === 'loading')) return '⏳ Calculs serveur en cours - les détections vont s\'afficher ici…';
    const noData = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) === 'no_timelines_for_date');
    const failed = days.filter(d => computeStatus(d) === 'failed' && computeErr(d) !== 'no_timelines_for_date');
    if (failed.length) return '⚠ Calculs serveur indisponibles pour une partie de la période - vérifiez la connexion puis « Réessayer ».';
    if (noData.length === days.length) return `ℹ Aucune donnée Timelines sur la période ${esc(S.range.from)} → ${esc(S.range.to)} (ni live ni archive) - le collector récupère les journées à la demande, réessayez.`;
    if (days.some(d => computeStatus(d) === 'stale')) return '⚠ Derniers calculs serveur affichés - recalcul en cours ou indisponible.';
    return null;
  }
  const st = computeStatus(iso);
  if (st === 'loading') return '⏳ Calculs serveur en cours - les détections vont s\'afficher ici…';
  if (st === 'failed') {
    const code = computeErr(iso);
    if (code === 'no_timelines_for_date') return `ℹ Aucune donnée Timelines pour le ${esc(iso)} (ni live ni archive) - le collector récupère la journée à la demande, réessayez.`;
    if (code === 'month_not_parsed') return 'ℹ Planning du mois non chargé dans la base - réessayez après chargement par le collector.';
    return '⚠ Calculs serveur indisponibles - vérifiez la connexion puis « Réessayer ».';
  }
  if (st === 'stale') return '⚠ Derniers calculs serveur affichés - recalcul en cours ou indisponible.';
  return null;
}

/* ───────────────────────── 3. ÉTAT UI ───────────────────────── */
const S = {
  date: null, sub: 'plan', built: false,
  period: 'day', range: null,   // range = { from, to } en mode période, sinon null (journée unique)
  timer: null
};

/* ── Périodes : fenêtre de dates (bornée à aujourd'hui - un jour futur n'a
   jamais de Timelines). Les checklists 1 à 6 s'agrègent sur la fenêtre avec
   leur colonne Date ; les sous-onglets 7/8 utilisent la fenêtre complète. */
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
  if (fi) fi.style.display = p === 'custom' ? '' : 'none';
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
  const fi = $('au-from'); if (fi) fi.style.display = S.period === 'custom' ? '' : 'none';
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

/* ───────────────────────── 8. UI - SHELL & STYLES ───────────────────────── */
const SUBS = [
  ['plan', 'Planning et effectif'],
  ['ecart', 'Audit écart'],
  ['pauses', 'Audit des pauses'],
  ['nice', 'Audit saisie écart sur Nice'],
  ['pannes', 'Pannes impactantes recensées'],
  ['tolere', 'Retards & dépassements tolérés'],
  ['recurrences', 'Récurrences des dépassements de pauses'],
  ['manques', 'Audit manqués agent']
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
  .au-2col{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:.75rem;align-items:start}
  .au-2col .au-card{margin-bottom:0}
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
  #au-main{position:relative;min-height:260px}
  .au-overlay{position:absolute;inset:0;z-index:6;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.55rem;backdrop-filter:blur(7px);-webkit-backdrop-filter:blur(7px);background:rgba(248,250,252,.55);border-radius:1rem}
  .au-spin{width:28px;height:28px;border-radius:50%;border:3px solid var(--border,#e2e8f0);border-top-color:var(--accent,#0ea5e9);animation:au-rotate .8s linear infinite}
  @keyframes au-rotate{to{transform:rotate(360deg)}}
  `;
  document.head.appendChild(st);
}
function buildShell() {
  const root = $('audit-root'); if (!root || S.built) return;
  injectStyles();
  root.innerHTML = `
  <div class="au-card">
    <div class="au-toolbar">
      <button class="au-btn" data-act="prev" title="Jour précédent (ou décaler la période)">◀</button>
      <input id="au-date" type="date" class="au-input" title="Journée affichée (fin de période)" />
      <button class="au-btn" data-act="next" title="Jour suivant (ou décaler la période)">▶</button>
      <button class="au-btn" data-act="today">Aujourd'hui</button>
      <select id="au-period" class="au-input" title="Période affichée">
        <option value="day">Journée</option>
        <option value="d7">7 derniers jours</option>
        <option value="week">Cette semaine</option>
        <option value="month">Ce mois</option>
        <option value="custom">Personnalisé (du - au)</option>
      </select>
      <input id="au-from" type="date" class="au-input" style="display:none" title="Début de période" />
      <div class="au-muted" id="au-datelabel" style="margin-left:.5rem"></div>
      <span id="au-sync" class="au-syncdot au-wait"><i></i>Synchronisation…</span>
      <span id="au-calc" class="au-syncdot au-wait"><i></i>Calculs serveur…</span>
      <div style="flex:1"></div>
      <button class="au-btn" data-act="resetday" title="Efface uniquement les décisions d'audit de la date affichée (coches, requalifications, commentaires, routages Nice/Pannes). Demande une confirmation, les autres dates ne sont pas touchées.">Effacer les décisions du jour</button>
    </div>
  </div>
  <div class="au-ribbon" id="au-ribbon">${SUBS.map(([k, l], i) => `<button data-sub="${k}" class="${k === S.sub ? 'on' : ''}">${i + 1}. ${esc(l)}</button>`).join('')}</div>
  <div id="au-main"></div>`;
  S.built = true;
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.sub) { S.sub = b.dataset.sub; root.querySelectorAll('#au-ribbon button').forEach(x => x.classList.toggle('on', x.dataset.sub === S.sub)); render(); }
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
      /* Efface UNIQUEMENT les décisions de la date affichée (ou de la période
         choisie) - jamais les autres jours. Le décompte est annoncé avant
         confirmation : aucune perte de données des autres dates n'est possible. */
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

/* ───────────────────────── 9. RENDU ───────────────────────── */
function card(title, count, inner) {
  return `<div class="au-card"><div class="au-h">${title} ${count != null ? `<span class="au-count">${count}</span>` : ''}</div>${inner}</div>`;
}
function table(head, rowsHtml, emptyMsg) {
  return `<div style="overflow:auto"><table class="au-table"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rowsHtml || `<tr><td colspan="${head.length}" class="au-empty">${emptyMsg || 'Aucun élément détecté.'}</td></tr>`}</tbody></table></div>`;
}
/* Ligne de checklist générique : cellules + requal + commentaire + case */
function checkRow(item, cells, opts) {
  opts = opts || {};
  const d = ST.decisions[item.uid] || {};
  const validated = !!d.status;
  const destElsewhere = validated && ((d.dest || '').startsWith('nice:') || d.dest === 'tolere');
  if (destElsewhere && !opts.keepRouted) return '';
  const niceDone = ST.nice[item.uid] && ST.nice[item.uid].done;
  const requalSel = (item.requal && Array.isArray(item.requal.options)) ? `<select class="au-sel" data-requal="${esc(item.uid)}">
      ${item.requal.options.map(o => `<option ${d.requal === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>` : '<span class="au-muted">-</span>';
  const comment = opts.comment !== false ? `<input class="au-inp" data-comment="${esc(item.uid)}" value="${esc(d.comment || '')}" placeholder="Commentaire…" />` : '<span class="au-muted">-</span>';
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
        if (item) { const keep = d.comment; const done = ST.nice[uid] && ST.nice[uid].done; const pc = ST.pannes[uid] && ST.pannes[uid].comment; delete ST.decisions[uid]; delete ST.nice[uid]; delete ST.pannes[uid]; delete ST.tolere[uid]; routeItem(uid, item, sel.value); if (keep != null) ST.decisions[uid].comment = keep; if (ST.nice[uid] && done) ST.nice[uid].done = true; if (ST.pannes[uid] && pc != null) ST.pannes[uid].comment = pc; saveStore(true); }
      } else saveStore(true);
    });
  });
}

function render() {
  if (!S.built) return;
  if (!S.date) S.date = todayISO();
  const di = $('au-date'); if (di && di.value !== S.date) di.value = S.date;
  const dl = $('au-datelabel');
  if (dl) dl.innerHTML = S.range
    ? `<b>du ${esc(S.range.from)} au ${esc(S.range.to)}</b> (${periodLen()} j) · fuseau ${esc(tzName())}`
    : `<b>${S.date === todayISO() ? "Aujourd'hui" : esc(S.date)}</b> · fuseau ${esc(tzName())}`;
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
  /* Calculs 100 % serveur : tant que le calcul n'est pas prêt, un overlay flou
     couvre l'affichage (plans/écart/pauses) ; en cas d'échec, erreur + réessai. */
  if (S.sub === 'plan' || S.sub === 'ecart' || S.sub === 'pauses') {
    const staleBanner = computeOverlay(S.date);
    if (staleBanner) main.insertAdjacentHTML('afterbegin', staleBanner);
  }
}

/* ── Sous-onglet 1 : Planning et effectif ── */
function renderPlan(main) {
  const iso = S.date;
  const an = planAnomaliesRange() || { noPlan: [], notInProfil: [], dup: [], overlap: [], ampli: [] };
  const em = tableEmptyFor(iso);
  const H = (rest) => [...(S.range ? ['Date'] : []), ...rest];
  const C = (r, rest) => [...(S.range ? [esc(r._d || S.date)] : []), ...rest];
  let html = '';
  html += card('Agents des profils actifs sans planning attribué', an.noPlan.length,
    table(H(['Agent', 'Nice ID', 'Workday']), an.noPlan.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.nice), esc(r.wd || '-')]), { requal: false, comment: false, checkLabel: 'Vu' })).join(''), em));
  html += card('Agents présents au planning mais absents du profil agent', an.notInProfil.length,
    (an.hasProfil === false ? `<div class="au-empty">Fichier « Profil Agent » du mois non chargé - détection indisponible.</div>` : '') +
    table(H(['Agent', 'Nice ID', 'Shift prévu']), an.notInProfil.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.nice), esc(r.shift)]), { requal: false, comment: false, checkLabel: 'Vu' })).join(''), em));
  html += card('Doublons de planning sur la journée', an.dup.length,
    table(H(['Agent', 'Nice ID', 'Nb lignes', 'Shifts']), an.dup.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.nice), String(r.n), esc(r.shifts)]), { requal: false, comment: false, checkLabel: 'Vu' })).join(''), em));
  html += card('Chevauchements d\'horaires', an.overlap.length,
    table(H(['Agent', 'Nice ID', 'Détail']), an.overlap.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.nice), esc(r.detail)]), { requal: false, comment: false, checkLabel: 'Vu' })).join(''), em));
  html += card('Amplitudes horaires anormales (&gt; 12h)', an.ampli.length,
    table(H(['Agent', 'Nice ID', 'Détail']), an.ampli.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.nice), esc(r.detail)]), { requal: false, comment: false, checkLabel: 'Vu' })).join(''), em));
  main.innerHTML = html;
  bindRequal();
}

/* ── Sous-onglet 2 : Audit écart (4 checklists) ── */
function renderEcart(main) {
  const iso = S.date;
  const lates = listFor('lates') || [], gaps = listFor('gaps') || [], abs = listFor('absences') || [], early = listFor('early') || [];
  const em = tableEmptyFor(iso);
  const H = (rest) => [...(S.range ? ['Date'] : []), ...rest];
  const C = (r, rest) => [...(S.range ? [esc(r._d || S.date)] : []), ...rest];
  let html = '';
  html += card('A. Retards à l\'arrivée', lates.length, table(
    H(['Agent', 'Début Shift', 'Fin Shift', 'Heure début retard', 'Heure fin retard', 'Durée totale', 'Statut / Requalification', 'Commentaire', 'Action']),
    lates.map(r => checkRow(r, C(r, [esc(r.agent), fmtMin(r.shiftS), fmtMin(r.shiftE), esc(r.start), esc(r.end), fmtDeltaSec(r.durSec)]))).join(''), em)
    + `<div class="au-empty">Les retards de moins d'une minute basculent automatiquement dans « Retards &amp; dépassements tolérés » sans coche · « Vrai retard » validé : &lt; 1 minute → « Retards &amp; dépassements tolérés », sinon → « Audit saisie écart sur Nice » (section Retards) · « Panne / Outage » → « Pannes impactantes recensées ».</div>`);
  html += card('B. Gaps - déconnexions en cours de shift', gaps.length, table(
    H(['Agent', 'Heure de délogage', 'Heure de relogage', 'Durée du gap', 'Requalification', 'Commentaire', 'Action']),
    gaps.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.start), esc(r.end), fmtDurMs(r.durMs)]))).join(''), em)
    + `<div class="au-empty">Délogages (LoggedOut) ≥ 2 min bornés au shift planifié de l'agent sur la date concernée.</div>`);
  html += card('C. Absences détectées', abs.length, table(
    H(['Agent', 'Shift prévu', 'Statut', 'Action']),
    abs.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.shift)]), { requal: true, comment: false })).join(''), em));
  html += card('D. Départs anticipés - déconnexion avant fin de shift', early.length, table(
    H(['Agent', 'Heure de fin prévue', 'Heure de départ réelle', 'Durée manquante', 'Requalification', 'Commentaire', 'Action']),
    early.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.endPrevu), esc(r.endReel), fmtDurMs(r.durMs)]))).join(''), em));
  main.innerHTML = html;
  bindRequal();
}

/* ── Sous-onglet 3 : Audit des pauses ── */
function renderPauses(main) {
  const iso = S.date;
  const lunch = listFor('lunch') || [], coffee = listFor('coffee') || [], nopause = listFor('nopause') || [];
  const em = tableEmptyFor(iso);
  const H = (rest) => [...(S.range ? ['Date'] : []), ...rest];
  const C = (r, rest) => [...(S.range ? [esc(r._d || S.date)] : []), ...rest];
  let html = '';
  html += card('A. Retards après pause « Déjeuner » (standard 01:00:00)', lunch.length, table(
    H(['Agent', 'Début pause déjeuner', 'Durée pause déjeuner', 'Heure début dépassement', 'Heure fin dépassement', 'Durée du dépassement', 'Action']),
    lunch.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.pauseStart || '-'), esc(r.pauseDur || '-'), esc(r.start), esc(r.end), fmtDurMs(r.durMs)]), { requal: false, comment: false, checkLabel: 'Retard confirmé' })).join(''), em)
    + `<div class="au-empty">Temps de déjeuner &gt; 01:00:00 dans les Timelines de la journée affichée. Une fois confirmé : dépassement &lt; 1 minute → « Retards &amp; dépassements tolérés », sinon → « Audit saisie écart sur Nice » (section Retards). Les dépassements de moins d'une minute (tolérés) basculent automatiquement dans « Retards &amp; dépassements tolérés » sans coche.</div>`);
  html += card('B. Dépassements de « Pause café »', coffee.length, table(
    H(['Agent', 'Heures de prod planifiées', 'Temps accordé', 'Temps pris', 'Dépassement', 'Action']),
    coffee.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.prod), esc(r.alloted), esc(r.pris), esc(r.over)]), { requal: false, comment: false, checkLabel: 'Vu / suivi' })).join(''), em)
    + `<div class="au-empty">Barème : 1h→5min · 2h→10min · 3h→15min · 4h→20min · 5h→25min · 6h à 8h→30min · 9h→35min · 10h→40min · 11h→45min · 12h→50min.</div>`);
  html += card('C. Agents sans pause prise (&gt; 01:00:00 de travail effectif)', nopause.length, table(
    H(['Agent', 'Début de shift', 'Travail effectif', 'Action']),
    nopause.map(r => checkRow(r, C(r, [esc(r.agent), esc(r.shift), esc(r.work)]), { requal: false, comment: false, checkLabel: 'Vu' })).join(''), em)
    + `<div class="au-empty">Aucune pause (Away) enregistrée depuis le début du shift - à accorder par le superviseur.</div>`);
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
/* ── Sous-onglet 6 : Retards & dépassements tolérés (< 1 minute) ──
   Alimentation double, filtrée sur la DATE AFFICHÉE ou la PÉRIODE (les boutons
   ◀ ▶ et le choix de date rechargent le calcul serveur → l'onglet suit) :
   1. bascules validées (routage « toléré » persisté, toutes dates via ST) ;
   2. dépassements de pause déjeuner < 1 minute détectés par le calcul serveur
      sur la fenêtre - bascule AUTOMATIQUE, sans coche ni saisie Nice. */
function renderTolere(main) {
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
  const rows = routed.map(([uid, v]) => `<tr>
        <td>${esc(v.agent)}</td><td>${esc(v.date || '')}</td><td>${esc(v.type || '')}</td>
        <td>${esc(v.start || '')}</td><td>${esc(v.end || '')}</td><td>${esc(v.dur || '')}</td>
        <td><input class="au-inp" data-comment="${esc(uid)}" value="${esc((ST.decisions[uid] || {}).comment || '')}" placeholder="Commentaire…" /></td>
      </tr>`).join('')
    + auto.map(it => `<tr>
        <td>${esc(it.agent)}</td><td>${esc(it.date || it._d || S.date)}</td><td>${esc(it._autoType)} <span class="au-muted">(toléré - auto)</span></td>
        <td>${esc(it.start || '-')}</td><td>${esc(it.end || '-')}</td><td>${it.durMs != null ? fmtDurMs(it.durMs) : (it.durSec != null ? fmtDurMs(it.durSec * 1000) : '-')}</td>
        <td><input class="au-inp" data-comment="${esc(it.uid)}" value="${esc((ST.decisions[it.uid] || {}).comment || '')}" placeholder="Commentaire…" /></td>
      </tr>`).join('');
  main.innerHTML = card('Retards & dépassements tolérés (&lt; 1 minute)', routed.length + auto.length,
    table(['Agent', 'Date', 'Type', 'Heure début', 'Heure fin', 'Durée', 'Commentaire'], rows, tableEmptyFor(S.date) || 'Aucun élément détecté.'))
    + `<div class="au-card"><div class="au-empty">Alimenté automatiquement : retards à l'arrivée et dépassements de pause déjeuner &lt; 1 minute détectés sur la date affichée (tolérés, sans saisie Nice) + « Vrai retard » et dépassements confirmés de moins d'une minute.</div></div>`;
}

/* ── Sous-onglets 7 et 8 : récurrences sur fenêtre glissante (calculs serveur) ── */
function recOverlay(main, iso) {
  const n = recDays();
  const st = recStatus(iso, n);
  if (st === 'ok') return false;
  const ov = document.createElement('div');
  ov.className = 'au-overlay';
  ov.innerHTML = st === 'failed'
    ? `<div class="au-spin" style="display:none"></div><div style="font-size:12.5px;font-weight:800;color:#b45309">⚠ Calculs serveur indisponibles</div><div class="au-muted" style="font-size:11px;max-width:340px;text-align:center">Les récurrences sont calculées serveur sur la fenêtre de ${n} jour(s) - aucun calcul local. Vérifiez la connexion puis réessayez.</div><button class="au-btn" data-act="retry-rec">↻ Réessayer</button>`
    : `<div class="au-spin"></div><div style="font-size:12px;font-weight:700;color:var(--muted)">Calcul des récurrences serveur (${n} jour(s)) en cours…</div>`;
  main.appendChild(ov);
  if (st === 'loading') fetchRecurrences(iso, n);
  return true;
}
function renderRecurrences(main) {
  const iso = S.date;
  const n = recDays();
  main.innerHTML = card('Récurrences des dépassements de pauses', null, `<div class="au-empty">Fenêtre : ${n} jour(s) se terminant le ${esc(iso)} (date affichée incluse). Chaque ligne agrège les occurrences de toute la fenêtre : « Dates concernées » liste les jours où des dépassements ont eu lieu (pas uniquement la date affichée) et la « Durée cumulée des dépassements » est la somme des dépassements sur ces jours. Tri par récurrences décroissantes.</div>`);
  if (recOverlay(main, iso)) return;
  const rec = recFor(iso, n);
  const nd = (rec && rec.dates_no_data && rec.dates_no_data.length) ? `<div class="au-card"><div class="au-empty">ℹ Aucune Timeline source dans la base pour : ${rec.dates_no_data.map(esc).join(', ')} - les récurrences de ces jours ne peuvent pas être comptées (le collector récupère chaque journée à la demande).</div></div>` : '';
  const datesOf = (a) => (a.dates || []).join(', ');
  const lunch = (rec && rec.lunch) || [], coffee = (rec && rec.coffee) || [];
  let html = nd;
  html += card('A. Pause « Déjeuner » - dépassements (&gt; 01:00:00)', lunch.length, table(
    ['Agent', 'Récurrences', 'Durée cumulée des dépassements', 'Dates concernées'],
    lunch.map(a => `<tr><td>${esc(a.agent)}</td><td><b>${a.n}</b></td><td>${fmtDurMs(a.durMs)}</td><td class="au-muted">${esc(datesOf(a))}</td></tr>`).join('')));
  html += card('B. « Pause café » - dépassements (barème selon heures de prod)', coffee.length, table(
    ['Agent', 'Récurrences', 'Durée cumulée des dépassements', 'Dates concernées'],
    coffee.map(a => `<tr><td>${esc(a.agent)}</td><td><b>${a.n}</b></td><td>${fmtDurMs(a.durMs)}</td><td class="au-muted">${esc(datesOf(a))}</td></tr>`).join('')));
  main.innerHTML = html;
}
function renderManques(main) {
  const iso = S.date;
  const n = recDays();
  main.innerHTML = card('Audit manqués agent', null, `<div class="au-empty">Statuts manqués tels que portés par les Timelines · fenêtre : ${n} jour(s) se terminant le ${esc(iso)} · tri par récurrences décroissantes. « Rejetés » = statut brut « Rejected » (rejet par le correspondant) ; « Non répondu » = « Not accepted » et autres non-réponses (NoAnswer…).</div>`);
  if (recOverlay(main, iso)) return;
  const rec = recFor(iso, n);
  const manques = (rec && rec.manques) || [];
  const mails = manques.filter(a => a.nrM || a.rejM).sort((x, y) => y.nrM - x.nrM || y.rejM - x.rejM);
  const appels = manques.filter(a => a.nrA || a.rejA).sort((x, y) => y.nrA - x.nrA || y.rejA - x.rejA);
  const datesOf = (a) => (a.dates || []).join(', ');
  const cardAppels = card('A. Non répondu - Appels', appels.length, table(
    ['Agent', 'Non répondu', 'Rejetés', 'Total', 'Dates concernées'],
    appels.map(a => `<tr><td>${esc(a.agent)}</td><td><b>${a.nrA}</b></td><td>${a.rejA}</td><td><b>${a.nrA + a.rejA}</b></td><td class="au-muted">${esc(datesOf(a))}</td></tr>`).join('')));
  const cardMails = card('B. Non répondu - Mails (Case-SF)', mails.length, table(
    ['Agent', 'Non répondu', 'Rejetés', 'Total', 'Dates concernées'],
    mails.map(a => `<tr><td>${esc(a.agent)}</td><td><b>${a.nrM}</b></td><td>${a.rejM}</td><td><b>${a.nrM + a.rejM}</b></td><td class="au-muted">${esc(datesOf(a))}</td></tr>`).join('')));
  const tNr = manques.reduce((s, a) => s + a.nrTotal, 0), tRej = manques.reduce((s, a) => s + a.rejTotal, 0);
  let html = `<div class="au-2col">${cardAppels}${cardMails}</div>`;
  html += card('Total sur la fenêtre', manques.length, `<div class="au-empty">Total non répondu : <b>${tNr}</b> · Total rejetés (Rejected) : <b>${tRej}</b> · Agents concernés : <b>${manques.length}</b></div>`);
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
    if (el && el.id !== 'au-date' && $('audit-root') && $('audit-root').contains(el)) return;   // ne pas écraser une saisie en cours
    render();
    for (const d of rangeDays()) {
      fetchCompute(d);
      if (computeStatus(d) === 'loading' && !COMPUTE.pending.has(d)) fetchCompute(d);
    }
    /* Reprise anti-blocage : si un calcul est attendu mais qu'aucune requête
       n'est en vol (timeout, onglet suspendu), on relance sans attendre 15 min. */
    if ((S.sub === 'recurrences' || S.sub === 'manques') && recStatus(S.date, recDays()) === 'loading' && !RECC.pending.has(S.date + '|' + recDays())) fetchRecurrences(S.date, recDays());
  }, 15000);
}
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.querySelector('[data-tab="audit"]');
  if (btn) btn.addEventListener('click', () => { if (!S.built) init(); else render(); });
  if (location.hash.slice(1) === 'audit') init();
});
window.AUDIT = { init, render, S, ST, SYNC, COMPUTE, RECC, routeItem, unrouteItem, saveStore, mergeRemote, sliceForDate, remoteLoad, pushDate, paintSync, paintCalc, connectWS, fetchCompute, computeStatus, computeFor, fetchRecurrences, recFor, recStatus, recDays,
  latesFor, gapsFor, absencesFor, earlyFor, lunchFor, coffeeFor, nopauseFor, planAnomaliesFor, listFor, planAnomaliesRange, rangeDays, periodLen, applyPeriod };
})();
