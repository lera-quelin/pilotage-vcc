// Cloudflare Worker - État live + files + stockage portés par le Durable Object StateHub
import { PausesHub, servePausesPage } from "./pauses.js";
import {
  dashboardLoginPage,
  handleDashboardAuth,
  isDashboardPagePath,
  isDashboardRequestAuthorized,
  serveDashboard,
} from "./dashboard-auth.js";

export { PausesHub };

const KV_KEY = "vcc_state";
const CMDS_KEY = "vcc_cmds";      // file des commandes skills du dashboard
const OPS_KEY = "vcc_flash_ops";  // file des ops Flash QS / réglages
const PLAN_KEY = "vcc_planning";  // fichiers xlsx du planning assiduité (mois courant)
// Module Audit : état des checklists par jour, clé KV dédiée (jamais partagée avec
// les autres données) + TTL 7 jours pour ne pas saturer le KV gratuit.
const AUDIT_KV_PREFIX = "audit_state:";
const AUDIT_TTL_S = 7 * 86400;        // expiration KV (secondes)
const AUDIT_TTL_MS = AUDIT_TTL_S * 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key, Authorization",
};

// ═══════════════ Module Audit : moteur de calcul serveur ═══════════════
// Port serveur des détections (audit.js + assiduite.js) : retards, gaps
// (délogages LoggedOut), absences, départs anticipés, pauses. Calculé ICI,
// depuis la base (planning parsé vcc_planning_parsed + Timelines du DO),
// pour un affichage strictement identique pour tous les utilisateurs.
// Fuseau fixe du projet (Indian/Antananarivo, UTC+3 sans DST) : aucune
// dépendance à l'horloge ni au fuseau du navigateur.
const AUDIT_TZ = "Indian/Antananarivo";
const AUDIT_TZ_OFFSET_MS = 3 * 3600e3;   // Antananarivo : UTC+3 toute l'année
const AUDIT_GAP_MIN_MS = 2 * 60000;
const AUDIT_LUNCH_STD_MS = 60 * 60000;
const AUDIT_NOPAUSE_WORK_MS = 60 * 60000;
const AUDIT_COFFEE_BAR = { 1: 5, 2: 10, 3: 15, 4: 20, 5: 25, 6: 30, 7: 30, 8: 30, 9: 35, 10: 40, 11: 45, 12: 50 };
const AUDIT_LUNCH_RE = /lunch|d[ée]jeuner/i;

function auNorm(s) { return String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim(); }
function auNormName(s) { return auNorm(s).replace(/\s+/g, ""); }
function auToks(s) { return auNorm(s).split(/[^a-z0-9]+/).filter(Boolean); }
function auLcp(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }
function auSubseq(a, b) { let i = 0; for (const ch of b) { if (ch === a[i]) i++; if (i >= a.length) return true; } return i >= a.length; }
function auDayAbs(iso, minutes) { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d) - AUDIT_TZ_OFFSET_MS + minutes * 60000; }
function auTodayISO() { return new Date(Date.now() + AUDIT_TZ_OFFSET_MS).toISOString().slice(0, 10); }
function auAddDays(iso, n) { const t = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n)); return t.toISOString().slice(0, 10); }
function auFmtTime(abs) { return (abs == null || isNaN(abs)) ? "-" : new Date(abs).toLocaleTimeString("fr-FR", { timeZone: AUDIT_TZ, hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
function auFmtDur(ms) { if (ms == null || isNaN(ms) || ms < 0) return "-"; const s = Math.round(ms / 1000); const p = (n) => String(n).padStart(2, "0"); return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`; }
function auIsOffline(s) { const t = String(s || "").toLowerCase(); return t.includes("éconnexion") || t.includes("deconnexion") || t.includes("logged out") || t.includes("logout") || t === "offline"; }
function auStateFirstname(name) { const s = String(name || ""); const m = s.match(/^(.+?)\s+WEB_PST42_\d+/); return m ? m[1].trim() : s.split(/\s+/)[0]; }
/* Prénom d'un nom PROFIL/Liste Active : 'Andolalaina, KantoNom' → 'KantoNom'
   (port de profilFirstname côté client - le fallback prénom de auTlEntryFor
   doit prendre le prénom APRÈS la virgule, pas le nom de famille). */
function auProfilFirstname(name) { const s = String(name || ""); return s.includes(",") ? s.split(",", 2)[1].trim() : s.split(/\s+/)[0]; }
function auIsLunchEv(ev) { return AUDIT_LUNCH_RE.test(String((ev && ev.l) || "")); }
function auMonthKeyOf(iso) { return iso.slice(5, 7) + iso.slice(0, 4); }

function auLaLcp(a, b) { return auLcp(a, b); }
function auLaSubseq(a, b) { return auSubseq(a, b); }
function auLaCoheres(entryName, recName) {
  const toks = auToks(entryName);
  if (!toks.length) return true;
  const parts = auNorm(recName).split(",");
  const recLast = auToks(parts[0] || "").join("");
  if (!recLast) return true;
  const hit = toks.findIndex(t => t === recLast || (t.length >= 4 && recLast.startsWith(t)) || (recLast.length >= 4 && t.startsWith(recLast)));
  if (hit < 0) return false;
  const rest = toks.filter((t, i) => i !== hit).join("");
  const recFirst = auToks(parts.slice(1).join(" ")).join("");
  if (!recFirst || !rest) return true;
  return rest.startsWith(recFirst) || recFirst.startsWith(rest)
    || toks.some((t, i) => i !== hit && (t.startsWith(recFirst) || recFirst.startsWith(t)))
    || auLcp(recFirst, rest) >= 3
    || auSubseq(recFirst, rest) || auSubseq(rest, recFirst);
}
function auLaLastCoheres(entryName, recName) {
  const toks = auToks(entryName);
  if (!toks.length) return true;
  const recLast = auToks(auNorm(recName).split(",")[0] || "").join("");
  if (!recLast) return true;
  if (recLast.length < 4) return toks.some(t => t === recLast);
  return toks.some(t => t === recLast
    || (t.length >= 4 && recLast.startsWith(t))
    || (recLast.length >= 4 && t.startsWith(recLast))
    || (Math.min(t.length, recLast.length) >= 4 && (auSubseq(t, recLast) || auSubseq(recLast, t)))
    || auLcp(t, recLast) >= 5);
}
/* Index Liste Active : matching vonage → nice, wd → nice, nom civil, famille */
function auBuildLAIndex(liste) {
  const byWd = {}, byCivil = {}, byLast = {}, byLog = {}, byPst = {}, byFirst = {};
  for (const [nice, v] of Object.entries(liste || {})) {
    if (v && v.w) byWd[String(v.w)] = nice;
    if (v && v.n) {
      byCivil[auNormName(v.n)] = nice; const t = auToks(v.n); if (t[0]) byLast[t[0].length >= 4 ? t[0] : t.join("")] = nice;
      /* Index par token de nom civil unique (parité avec le fallback « prénom nu »
         de la table du client) : un token ne matche que s'il désigne UNE seule
         personne de la Liste Active - sinon ignoré (aucun risque de confusion). */
      for (const tok of t) { const k = auNormName(tok); if (!k || k.length < 3) continue; if (byFirst[k] === undefined) byFirst[k] = nice; else if (byFirst[k] !== nice) byFirst[k] = null; }
    }
    if (v && v.l) {
      byLog[String(v.l).trim().toLowerCase()] = nice;
      /* Index par ID de session Vonage (WEB_PST42_xxx) : stable même quand le
         prénom du log diffère du login attendu (parité avec la table de matching
         du client - ex. « FANOMEZANA WEB_PST42_030 » → LA « Lalatiana WEB_PST42_030 »). */
      const m = String(v.l).match(/web_pst(\d+)_(\d+)/i);
      if (m && !byPst[m[1] + "_" + m[2]]) byPst[m[1] + "_" + m[2]] = nice;
    }
  }
  return { byWd, byCivil, byLast, byLog, byPst, byFirst, liste: liste || {} };
}
function auResolveNiceId(vonageName, LA) {
  if (!vonageName) return null;
  const key = String(vonageName).trim().toLowerCase();
  if (LA.byLog[key]) return LA.byLog[key];
  for (const [k, v] of Object.entries(LA.byLog)) { if (k.includes(key) || key.includes(k)) return v; }
  const pst = key.match(/web_pst(\d+)_(\d+)/i);
  if (pst) {
    const k2 = "web_pst" + pst[1] + "_" + pst[2];
    if (LA.byLog[k2]) return LA.byLog[k2];
    if (LA.byPst && LA.byPst[pst[1] + "_" + pst[2]]) return LA.byPst[pst[1] + "_" + pst[2]];
  }
  if (LA.byFirst) { const fn = LA.byFirst[auNormName(auStateFirstname(vonageName))]; if (fn) return fn; }
  return null;
}
function auLaEntry(rec, LA) {
  if (!rec) return null;
  const wd = String(rec.wd || "").trim();
  let nice = (wd && LA.byWd[wd]) || null;
  const full = auNormName(rec.name || "");
  if (!nice && full && LA.byCivil[full]) nice = LA.byCivil[full];
  const nid = String(rec.nice || "");
  if (!nice && nid && LA.liste[nid] && auLaLastCoheres(LA.liste[nid].n, String(rec.name || ""))) nice = nid;
  if (!nice) {
    const parts = auNorm(String(rec.name || "")).split(",");
    if (parts.length > 1) {
      const last = auToks(parts[0]).join("");
      const cand = last && LA.byLast[last];
      if (cand && auLaCoheres(LA.liste[cand].n, String(rec.name || ""))) nice = cand;
    }
  }
  return (nice && LA.liste[nice]) ? Object.assign({ nice }, LA.liste[nice]) : null;
}
/* Index Timelines (par agentId / wd / prénom) pour la date demandée */
function auTlIndex(agents, LA) {
  const byId = new Map(), byWd = new Map(), byFn = new Map();
  for (const a of agents || []) {
    const evs = (a.timeline || []).filter(e => e && e.s && !e.lo);
    const loEvs = (a.timeline || []).filter(e => e && e.s && e.lo);
    if (!evs.length && !loEvs.length) continue;
    const entry = { name: a.name, evs, loEvs };
    byId.set(String(a.agentId), entry);
    const wd = auResolveNiceId(a.name, LA);
    if (wd && !byWd.has(String(wd))) byWd.set(String(wd), entry);
    /* Repli par prénom : indexé seulement si le prénom désigne UNE seule
       personne de la Liste Active (byFirst[k] = null si le token est ambigu).
       Deux agents partageant le même prénom (deux « Lucie ») ne doivent jamais
       se partager la même Timelines : l'une héritait des événements de l'autre
       (EARLYOUT fantôme alors qu'elle n'était pas connectée). */
    const fn = auNormName(auStateFirstname(a.name || ""));
    if (fn && LA.byFirst && LA.byFirst[fn] !== null && LA.byFirst[fn] !== undefined && !byFn.has(fn)) byFn.set(fn, entry);
  }
  return { byId, byWd, byFn };
}
function auTlEntryFor(rec, idx, LA) {
  const idKey = String((rec.wd || rec.nice || "") + "");
  if (idKey && idx.byId.has(idKey)) return idx.byId.get(idKey);
  if (idKey && idx.byWd.has(idKey)) return idx.byWd.get(idKey);
  const la = auLaEntry(rec, LA);
  if (la) {
    /* Parité avec le client (tlLookupForRec) : byId et byWd sont cherchés avec
       le Nice ID de la Liste Active (byWd est indexé par Nice ID résolu du nom
       Vonage, pas par le WD du planning). */
    if (idx.byId.has(String(la.nice))) return idx.byId.get(String(la.nice));
    if (idx.byWd.has(String(la.nice))) return idx.byWd.get(String(la.nice));
  }
  const fn = auNormName(auProfilFirstname(rec.name || "") || "");
  if (fn && idx.byFn.has(fn)) return idx.byFn.get(fn);
  return null;
}
function auIvsDay(entry, d0, d1) {
  if (!entry) return [];
  const ivsAll = entry.evs.map(e => { const s = Date.parse(e.s); return (isNaN(s) || e.lo) ? null : [s, s + (e.d || 0)]; }).filter(Boolean);
  ivsAll.sort((x, y) => x[0] - y[0]);
  return ivsAll.filter(x => x[1] > d0 && x[0] < d1).map(x => [Math.max(x[0], d0), Math.min(x[1], d1)]);
}
function auFirstLast(entry, d0, d1) {
  const ivs = auIvsDay(entry, d0, d1);
  if (!ivs.length) return null;
  ivs.sort((x, y) => x[0] - y[0]);
  return { first: ivs[0][0], last: Math.max(...ivs.map(x => x[1])) };
}
/* Segments réalisés d'un agent pour une journée (Timelines) : événements du jour
   regroupés par activité contiguë (PROD, pause, déconnexion…) - alimente le
   panneau « réalisé » de l'onglet Assiduité (calcul serveur, affichage iso). */
function auRealPrio(e) {
  if (!e || e.lo || e.c === "gray") return 10;
  const c = e.c || "";
  const l = String(e.l || "");
  if (c === "blue") return /case[\s-]*sf/i.test(String(e.m || "") + " " + String(e.q || "")) ? 85 : 90;
  if (c === "violet") return 80;
  if (c === "cyan") return 70;
  if (e.p || c === "amber") return 60;
  if (c === "orange") return 50;
  if (c === "rose") return 40;
  if (e.w || c === "green") return 30;
  if (/sonnerie|ring|alert/i.test(l)) return 70;
  if (/wrap|acw/i.test(l)) return 80;
  if (/non r[ée]pondu|not ?accepted|rejet|reject|no ?answer/i.test(l)) return 40;
  if (/en appel|connected|traitement/i.test(l)) return 85;
  if (/ready|pr[êe]t/i.test(l)) return 30;
  return 20;
}
function auIsInterEv(e) {
  if (!e || e.lo) return false;
  const c = e.c || "";
  if (c === "cyan" || c === "rose" || c === "blue" || c === "violet" || e.m) return true;
  return /sonnerie|ring|alert|non r[ée]pondu|not ?accepted|rejet|reject|no ?answer|en appel|connected|wrap|acw|traitement/i.test(String(e.l || ""));
}
function auRealSegs(entry, d0, d1, max) {
  if (!entry) return [];
  const evs = [];
  for (const e of (entry.evs || []).concat(entry.loEvs || [])) {
    const s = Date.parse(e.s || "");
    if (isNaN(s)) continue;
    const minMs = auIsInterEv(e) ? 500 : 1000;
    const a = Math.max(s, d0), b = Math.min(s + (e.d || 0), d1);
    if (b - a < minMs) continue;
    evs.push([a, b, e]);
  }
  evs.sort((x, y) => x[0] - y[0]);
  /* LoggedOut hors temps travaillés (avant la 1re activité du jour / après la
     dernière) non affiché - même règle que la vue Timelines : un agent qui
     n'est pas encore connecté à 00:00 n'est pas « déconnecté » à afficher. */
  const work = evs.filter(x => !x[2].lo);
  if (!work.length) return [];
  const fw = Math.min(...work.map(x => x[0])), lw = Math.max(...work.map(x => x[1]));
  for (let i = evs.length - 1; i >= 0; i--) { const x = evs[i]; if (x[2].lo && !(x[0] < lw && x[1] > fw)) evs.splice(i, 1); }
  /* Chronologie SÉQUENTIELLE (jamais de chevauchement) : même hiérarchie que
     l'onglet Timelines : En appel (90/85) > Wrap-up (80) > Sonnerie (70) >
     Pause (60) > Connexion (50) > Non répondu / Rejeté (40) > Ready (30) >
     Autre (20) > Déconnecté (10). Ainsi la sonnerie n'est JAMAIS masquée par
     un événement Unexpected (Non répondu / Rejeté) qui se chevauche. */
  const cuts = [...new Set(evs.flatMap(x => [x[0], x[1]]))].sort((x, y) => x - y);
  const pieces = [];
  let active = [], nxt = 0;
  for (let k = 0; k < cuts.length - 1; k++) {
    const t0 = cuts[k], t1 = cuts[k + 1];
    while (nxt < evs.length && evs[nxt][0] <= t0) active.push(evs[nxt++]);
    active = active.filter(x => x[1] > t0);
    if (!active.length) continue;
    let best = active[0];
    for (const x of active) { const px = auRealPrio(x[2]), pb = auRealPrio(best[2]); if (px > pb || (px === pb && x[0] > best[0])) best = x; }
    const last = pieces[pieces.length - 1];
    if (last && last.ev === best && last.b === t0) last.b = t1; else pieces.push({ a: t0, b: t1, ev: best });
  }
  const out = [];
  const cap = max || 500;
  for (const { a, b, ev } of pieces) {
    const e = ev[2];
    const isInter = auIsInterEv(e);
    if (b - a < (isInter ? 500 : 1000)) continue;
    const p = out[out.length - 1];
    const l = e.l || (e.lo ? "Déconnecté" : "");
    /* Les interactions (Sonnerie, Non répondu, Rejeté, En appel, Wrap-up) ne
       sont JAMAIS fusionnées à travers un trou ni entre deux événements distincts.
       Les états de fond (Ready, Pause…) tolèrent un micro-trou <= 10 s. */
    if (p) {
      const sameMeta = p.l === l && p.lo === !!e.lo && p.p === !!e.p && p.c === (e.c || "") &&
        p.m === (e.m || "") && p.dir === (e.dir || "") &&
        p.rn === (e.rn || "") && p.rs === (e.rs || "") && p.rr === (e.rr || "");
      const canMerge = isInter ? (p._ev === ev && a <= p._e) : (sameMeta && a - p._e <= 10000);
      if (canMerge) { p._e = Math.max(p._e, b); continue; }
    }
    out.push({ _ev: ev, _e: b, l, p: !!e.p, lo: !!e.lo, c: e.c || "", m: e.m || "", dir: e.dir || "", rn: e.rn || "", rs: e.rs || "", rr: e.rr || "", s: a });
    if (out.length >= cap) break;
  }
  return out.map(x => {
    const row = { s: auFmtTime(x.s), e: auFmtTime(x._e), l: x.l, p: x.p, lo: x.lo, c: x.c, m: x.m, dir: x.dir };
    if (x.rn) row.rn = x.rn;
    if (x.rs) row.rs = x.rs;
    if (x.rr) row.rr = x.rr;
    return row;
  });
}
/* Lignes du jour : planning parsé + matching Liste Active (exclut les managers) */
function auAuditRecs(parsed, iso) {
  const month = (parsed.months || {})[auMonthKeyOf(iso)];
  const dm = month && month.byDate && month.byDate[iso];
  const prof = (month && month.profils) || {};
  const LA = auBuildLAIndex(parsed.liste_active);
  const out = [], used = new Set();
  for (const rec of (dm || [])) {
    const la = auLaEntry(rec, LA);
    if (!la || used.has(la.nice)) continue;
    used.add(rec.nice); used.add(la.nice);
    const p = prof[rec.nice] || null;
    out.push(Object.assign({}, auNormalizeLunch(rec), {
      inProfil: p ? !!(prof[rec.nice] || prof[la.nice]) : null,
      wd: (p && p.wd) || la.w || "", name: la.n, laNice: la.nice
    }));
  }
  return out;
}
/* Plannings déjà en KV : le déjeuner encore classé PROD est reclassé DEJ. */
function auNormalizeLunch(rec) {
  const isOld = s => AUDIT_LUNCH_RE.test(String(s.act || "")) && (s.fam === "PROD" || s.obs === "PROD");
  if (!(rec.segs || []).some(isOld)) return rec;
  const segs = rec.segs.map(s => isOld(s) ? { ...s, obs: "DEJ", com: "DEJ", fam: "DEJ" } : s);
  const prodMin = segs.reduce((n, s) => n + (s.fam === "PROD" && s.s != null && s.e != null ? s.e - s.s : 0), 0);
  return { ...rec, segs, prodMin, flags: (rec.flags || []).filter(f => f !== "DEJ") };
}
function auProdEndAbs(rec, iso) {
  const prodEnds = (rec.segs || []).filter(s => s.fam === "PROD" && s.e != null).map(s => auDayAbs(iso, s.e));
  return prodEnds.length ? Math.max(...prodEnds) : (rec.shiftE != null ? auDayAbs(iso, rec.shiftE) : null);
}
/* liveStateOf : état live d'une ligne planning depuis /state (comptes Vonage).
   Appariement : agentNumber = Nice ID, sinon nom Vonage résolu dans la Liste
   Active, sinon prénom - ce dernier refusé si ambigu dans la Liste Active
   (byFirst[k] = null) : deux agents partageant le même prénom ne doivent jamais
   hériter de l'état live l'un de l'autre. */
function auLiveStateOfFn(ags, LA) {
  return (rec) => {
    const laNice = rec.laNice || rec.nice;
    let a = ags.find(x => String(x.agentNumber) === String(laNice));
    if (!a) { for (const ag of ags) { const res = auResolveNiceId(ag.name, LA); if (res && String(res) === String(laNice)) { a = ag; break; } } }
    if (!a) { const s = String(rec.name || ""); const pf = s.includes(",") ? s.split(",")[1].trim() : s.split(/\s+/)[0]; const fn = auNormName(pf); if (fn && LA.byFirst && LA.byFirst[fn] !== null && LA.byFirst[fn] !== undefined) a = ags.find(x => auNormName(auStateFirstname(x.name || "")) === fn); }
    return a ? { state: a.agentState || "", off: auIsOffline(a.agentState) } : null;
  };
}
/* Statut de connexion (port connStatus) - horloge serveur, tolérance 0 fixe */
function auConnStatus(r, iso, idx, LA, now, liveStateOf) {
  if (!r.planned || r.shiftS == null) return { k: "NA" };
  const startAbs = auDayAbs(iso, r.shiftS);
  const endAbs = r.shiftE != null ? auDayAbs(iso, r.shiftE) : startAbs + 8 * 3600e3;
  const refEnd = auProdEndAbs(r, iso) ?? endAbs;
  const today = iso === auTodayISO();
  const d0 = auDayAbs(iso, 0), d1 = auDayAbs(iso, 1440);
  let first = null, last = null, live = null;
  const entry = auTlEntryFor(r, idx, LA);
  if (entry) { const fl = auFirstLast(entry, d0, d1); if (fl) { first = fl.first; last = fl.last; } }
  if (today && liveStateOf) live = liveStateOf(r);
  if (first != null) {
    const delta = Math.round((first - startAbs) / 1000);
    let k = delta <= 0 ? "ONTIME" : "LATE";
    if (last != null && last >= startAbs && last < refEnd) {
      if (!today) k = (k === "LATE" ? "LATE" : "EARLYOUT");
      else if (live && live.off && now < refEnd && last < now - 60000) k = (k === "LATE" ? "LATE" : "EARLYOUT");
    }
    return { k, delta, first, last, startAbs, endAbs };
  }
  if (now < startAbs) return { k: "UPCOMING", startAbs, endAbs, wait: Math.round((startAbs - now) / 60000) };
  if (now <= startAbs) return { k: "DUE", startAbs, endAbs };
  return { k: "MISSING", startAbs, endAbs, late: Math.round((now - startAbs) / 1000), over: now > endAbs };
}
/* Détections (port audit.js - mêmes uid que les décisions déjà persistées) */
/* Anomalies planning/effectif (sous-onglet 1) - calculées depuis la base (planning parsé + Liste Active) */
function auPlanAnomalies(parsed, iso) {
  const month = (parsed.months || {})[auMonthKeyOf(iso)];
  const dm = (month && month.byDate && month.byDate[iso]) || [];
  const prof = (month && month.profils) || {};
  const LA = auBuildLAIndex(parsed.liste_active);
  const recs = auAuditRecs(parsed, iso);
  const covered = new Set();
  for (const rec of dm) { covered.add(String(rec.nice)); const la = auLaEntry(rec, LA); if (la) covered.add(la.nice); }
  const noPlan = [];
  const pushRow = (nice, wd, name) => { if (!covered.has(nice)) noPlan.push({ uid: `plan-noplan|${iso}|${nice}`, agent: name, nice, wd: wd || "" }); covered.add(nice); };
  for (const [nice, p] of Object.entries(prof)) { const la = LA.liste[nice] ? Object.assign({ nice }, LA.liste[nice]) : null; if (!la) continue; pushRow(la.nice, p.wd || la.w, la.n); }
  const hasProfil = Object.keys(prof).length > 0;
  const notInProfil = hasProfil ? recs.filter(r => r.laNice && !r.inProfil).map(r => ({ uid: `plan-noprofil|${iso}|${r.laNice}`, agent: r.name, nice: r.laNice, shift: r.shiftS != null ? `${auFmtTime(auDayAbs(iso, r.shiftS))} → ${auFmtTime(auDayAbs(iso, r.shiftE))}` : "-" })) : [];
  const groups = new Map();
  for (const r of recs) { const k = r.laNice || r.nice; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const dup = [];
  for (const [k, arr] of groups) if (arr.length > 1) dup.push({ uid: `plan-dup|${iso}|${k}`, agent: arr[0].name, nice: k, n: arr.length, shifts: arr.map(r => r.shiftS != null ? `${auFmtTime(auDayAbs(iso, r.shiftS))}→${auFmtTime(auDayAbs(iso, r.shiftE))}` : "-").join(" + ") });
  const overlap = [], ampli = [];
  for (const r of recs) {
    const segs = (r.segs || []).filter(s => s.s != null && s.e != null).sort((a, b) => a.s - b.s);
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].s < segs[i - 1].e) { overlap.push({ uid: `plan-over|${iso}|${r.laNice || r.nice}|${i}`, agent: r.name, nice: r.laNice || r.nice, detail: `« ${segs[i - 1].act} » ${auFmtTime(auDayAbs(iso, segs[i - 1].s))}–${auFmtTime(auDayAbs(iso, segs[i - 1].e))} chevauche « ${segs[i].act} » ${auFmtTime(auDayAbs(iso, segs[i].s))}–${auFmtTime(auDayAbs(iso, segs[i].e))}` }); break; }
    }
    if (r.shiftS != null && r.shiftE != null && (r.shiftE - r.shiftS) > 720) ampli.push({ uid: `plan-ampli|${iso}|${r.laNice || r.nice}`, agent: r.name, nice: r.laNice || r.nice, detail: `Amplitude ${auFmtDur((r.shiftE - r.shiftS) * 60000)} (${auFmtTime(auDayAbs(iso, r.shiftS))} → ${auFmtTime(auDayAbs(iso, r.shiftE))})` });
  }
  return { noPlan, notInProfil, dup, overlap, ampli, hasProfil, planLoaded: !!month };
}
/* Au moins un agent a une connexion dans la journée ? (parité avec la map client
   assiduite.js : vide → NODATA, pas MISSING) */
function auTlHasDay(idx, d0, d1) {
  if (!idx) return false;
  for (const e of idx.byId.values()) { if (auIvsDay(e, d0, d1).length) return true; }
  return false;
}
/* Lignes de l'onglet Assiduité : planning parsé + Listes + statut de connexion
   calculés serveur (affichage iso entre utilisateurs, temps réel préservé : le
   Worker lit les Timelines du DO au moment de la requête). */
function auAssiduiteRows(parsed, iso, agents, now, liveStateOf, src, tlErr) {
  const LA = auBuildLAIndex(parsed.liste_active);
  const idx = auTlIndex(agents || [], LA);
  const today = iso === auTodayISO();
  const isLive = [0, 1, 2].some(k => auAddDays(auTodayISO(), -k) === iso);
  const d0 = auDayAbs(iso, 0), d1 = auDayAbs(iso, 1440);
  const noTlToday = today && isLive && (!agents || !agents.length || !auTlHasDay(idx, d0, d1));
  const realOf = (r) => auRealSegs(auTlEntryFor(r, idx, LA), d0, d1);
  const rows = auAuditRecs(parsed, iso).map(r => {
    let conn;
    if (noTlToday && r.planned && r.shiftS != null) conn = { k: "NODATA", startAbs: auDayAbs(iso, r.shiftS), endAbs: r.shiftE != null ? auDayAbs(iso, r.shiftE) : auDayAbs(iso, r.shiftS) + 8 * 3600e3, err: tlErr || "" };
    else if (!src && r.planned && r.shiftS != null) conn = { k: now > (r.shiftE != null ? auDayAbs(iso, r.shiftE) : auDayAbs(iso, r.shiftS) + 8 * 3600e3) ? "MISSING" : "NA", startAbs: auDayAbs(iso, r.shiftS), endAbs: r.shiftE != null ? auDayAbs(iso, r.shiftE) : auDayAbs(iso, r.shiftS) + 8 * 3600e3, noArchive: true };
    else conn = auConnStatus(r, iso, idx, LA, now, today ? liveStateOf : null);
    return { nice: r.nice, laNice: r.laNice || null, name: r.name, wd: r.wd || "", proj: r.proj || null, fam: r.fam, flags: r.flags || [], obs: r.obs, com: r.com, shiftS: r.shiftS, shiftE: r.shiftE, prodMin: r.prodMin, planned: r.planned, inProfil: r.inProfil, conn, real: realOf(r) };
  });
  const month = (parsed.months || {})[auMonthKeyOf(iso)];
  const prof = (month && month.profils) || {};
  const used = new Set(rows.map(r => String(r.laNice || r.nice)));
  for (const [nice, p] of Object.entries(prof)) {
    const la = LA.liste[nice] ? Object.assign({ nice }, LA.liste[nice]) : null;
    if (!la || used.has(la.nice)) continue;
    used.add(la.nice);
    rows.push({ nice, laNice: la.nice, name: la.n, wd: p.wd || la.w || "", proj: null, fam: "NOPLAN", flags: [], obs: "-", com: "-", shiftS: null, shiftE: null, prodMin: 0, planned: false, inProfil: true, conn: { k: "NA" }, real: realOf({ nice, laNice: la.nice, name: la.n, wd: p.wd || la.w || "" }) });
  }
  return rows;
}
function auComputeDetections(parsed, iso, agents, now, liveAgentsRaw) {
  const LA = auBuildLAIndex(parsed.liste_active);
  const idx = auTlIndex(agents, LA);
  const recs = auAuditRecs(parsed, iso).map(r => Object.assign(r, { conn: auConnStatus(r, iso, idx, LA, now, liveAgentsRaw) }));
  const tzAbs = (iso, m) => auDayAbs(iso, m);
  const lates = [], latesTolere = [];
  for (const r of recs.filter(x => x.planned && x.conn && x.conn.k === "LATE")) {
    const item = {
    uid: `late|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "late",
    shiftS: r.shiftS, shiftE: r.shiftE, debutShift: auFmtTime(tzAbs(iso, r.shiftS)), finShift: auFmtTime(tzAbs(iso, r.shiftE)),
    start: auFmtTime(tzAbs(iso, r.shiftS)), end: auFmtTime(r.conn.first), durSec: r.conn.delta
    };
    /* Retard < 1 minute = toléré : bascule automatique dans le sous-onglet 6
       (Retards & dépassements tolérés), sans coche ni saisie Nice - même règle
       que les dépassements de pause déjeuner < 1 minute. */
    if (item.durSec != null && item.durSec < 60) latesTolere.push(item); else lates.push(item);
  }
  const gaps = [];
  for (const r of recs) {
    if (!r.planned || r.shiftS == null) continue;
    const entry = auTlEntryFor(r, idx, LA); if (!entry) continue;
    const s0 = tzAbs(iso, r.shiftS), e0 = auProdEndAbs(r, iso);
    if (e0 == null || e0 <= s0) continue;
    /* Un gap est une déconnexion SUR le shift : strictement entre la première et
       la dernière activité de la journée. Sinon le LoggedOut qui précède la
       première connexion (un retard) ou qui suit la dernière activité (un départ
       anticipé, déjà checklisté) était compté comme gap. */
    const fl = auFirstLast(entry, tzAbs(iso, 0), tzAbs(iso, 1440));
    const loIvs = (entry.loEvs || []).map(e => { const s = Date.parse(e.s); return isNaN(s) ? null : [s, s + (e.d || 0)]; }).filter(Boolean)
      .map(x => [Math.max(x[0], s0), Math.min(x[1], e0)]).filter(x => x[1] - x[0] >= AUDIT_GAP_MIN_MS)
      .filter(x => fl && x[1] > fl.first && x[0] < fl.last)
      .sort((x, y) => x[0] - y[0]);
    for (const [a, b] of loIvs) {
      const uid = `gap|${iso}|${r.laNice || r.nice}|${a}`;
      if (gaps.some(g => g.uid === uid)) continue;
      gaps.push({ uid, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "gap", start: auFmtTime(a), end: auFmtTime(b), durMs: b - a });
    }
  }
  const absences = recs.filter(r => r.planned && r.conn && r.conn.k === "MISSING").map(r => ({
    uid: `abs|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "absence",
    shift: `${auFmtTime(tzAbs(iso, r.shiftS))} → ${auFmtTime(tzAbs(iso, r.shiftE))}`
  }));
  const early = [];
  for (const r of recs) {
    if (!r.planned || !r.conn || r.conn.k !== "EARLYOUT") continue;
    const refEnd = auProdEndAbs(r, iso);
    if (refEnd == null || r.conn.last == null || (r.conn.startAbs != null && r.conn.last < r.conn.startAbs)) continue;
    early.push({ uid: `early|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "early", endPrevu: auFmtTime(refEnd), endReel: auFmtTime(r.conn.last), durMs: refEnd - r.conn.last });
  }
  const lunch = [], lunchTolere = [];
  for (const r of recs) {
    if (!r.planned && r.shiftS == null) continue;
    const entry = auTlEntryFor(r, idx, LA); if (!entry) continue;
    const dayS = tzAbs(iso, 0), dayE = tzAbs(iso, 1440);
    const ivs = auIvsDay(entry, dayS, dayE);
    for (const ev of entry.evs) {
      if (!ev || ev.lo || !auIsLunchEv(ev)) continue;
      const s = Date.parse(ev.s); if (isNaN(s)) continue;
      /* Événements de la SEULE journée affichée : l'entrée Timelines live peut
         encore contenir les événements des jours précédents (après redémarrage
         du collector ou bascule de minuit) - sans ce filtre, des dépassements
         d'hier apparaissent sur une date qui n'a pas encore commencé. */
      if (s < dayS || s >= dayE) continue;
      const d = ev.d || 0;
      const iv = ivs.find(x => x[0] === s) || null;
      const e = iv ? iv[1] : s + d;
      if (e - s > AUDIT_LUNCH_STD_MS) {
        const item = { uid: `lunch|${iso}|${r.laNice || r.nice}|${s}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "lunch", pauseStart: auFmtTime(s), pauseDur: auFmtDur(e - s), start: auFmtTime(s + AUDIT_LUNCH_STD_MS), end: auFmtTime(e), durMs: Math.max(0, e - s - AUDIT_LUNCH_STD_MS) };
        /* Dépassement < 1 minute = toléré : bascule automatique dans le
           sous-onglet 6 (Retards & dépassements tolérés), sans coche ni saisie
           Nice - il ne figure plus dans la checklist des retards à confirmer. */
        if (item.durMs < 60000) lunchTolere.push(item); else lunch.push(item);
      }
    }
  }
  const coffee = [], nopause = [];
  for (const r of recs) {
    if (!r.planned) continue;
    const entry = auTlEntryFor(r, idx, LA);
    const prodMin = r.prodMin != null ? r.prodMin : 0;
    if (prodMin >= 60 && entry) {
      const alloted = AUDIT_COFFEE_BAR[Math.min(12, Math.floor(prodMin / 60))] * 60000;
      const dayS = tzAbs(iso, 0), dayE = tzAbs(iso, 1440);
      let pris = 0;
      for (const ev of entry.evs) {
        if (!ev || ev.lo || !ev.p) continue;
        if (auIsLunchEv(ev)) continue;
        const s = Date.parse(ev.s); if (isNaN(s) || s < dayS || s >= dayE) continue;
        pris += (ev.d || 0);
      }
      if (pris > alloted) coffee.push({ uid: `coffee|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "coffee", prod: auFmtDur(prodMin * 60000), alloted: auFmtDur(alloted), pris: auFmtDur(pris), over: auFmtDur(pris - alloted), overMs: Math.max(0, pris - alloted) });
    }
    if (entry) {
      const dayS = tzAbs(iso, 0), dayE = tzAbs(iso, 1440);
      let work = 0, pause = 0;
      for (const ev of entry.evs) {
        if (!ev || ev.lo) continue;
        const s = Date.parse(ev.s); if (isNaN(s) || s < dayS || s >= dayE) continue;
        if (ev.p) pause += (ev.d || 0); else work += (ev.d || 0);
      }
      if (work > AUDIT_NOPAUSE_WORK_MS && pause === 0) nopause.push({ uid: `nopause|${iso}|${r.laNice || r.nice}`, date: iso, agent: r.name, nice: r.laNice || r.nice, kind: "nopause", work: auFmtDur(work), shift: r.shiftS != null ? auFmtTime(tzAbs(iso, r.shiftS)) : "-" });
    }
  }
  return { lates, latesTolere, gaps, absences, early, lunch, lunchTolere, coffee, nopause, plan: auPlanAnomalies(parsed, iso) };
}
/* ─── Récurrences (sous-onglets 7 et 8) : agrégat serveur sur N jours ───
   Pour chaque date de la fenêtre [date-days+1 .. date] : détections déjeuner /
   pause café (même moteur que /api/audit/compute) + compteurs « Non répondu »
   (catégorie Unexpected des Timelines) et « Rejeté » par agent, appels (medium
   Phone) vs mails (medium Case-SF). Un seul fetch tl_live + un fetch arch
   multi-dates ; une date sans aucun événement est signalée, jamais inventée. */
async function auRecurrences(env, parsed, iso, days) {
  const LA = auBuildLAIndex(parsed.liste_active);
  const window = []; for (let i = days - 1; i >= 0; i--) window.push(auAddDays(iso, -i));
  let liveAgents = null;
  try { const r = await hubFetch(env, "/tl_live"); if (r.ok) { const j = await r.json(); if (Array.isArray(j.agents) && j.agents.length) liveAgents = j.agents; } } catch (e) { /* indisponible */ }
  /* Archives par lots de 10 dates : au-delà, on ne dépend pas d'une limite
     éventuelle du DO et chaque lot est indépendant (une erreur ne prive pas
     toute la fenêtre). */
  let archDays = {};
  for (let i = 0; i < window.length; i += 10) {
    const lot = window.slice(i, i + 10);
    try { const r = await hubFetch(env, "/arch?dates=" + encodeURIComponent(lot.join(","))); if (r.ok) { const j = await r.json(); Object.assign(archDays, (j && j.days) || {}); } } catch (e) { /* indisponible */ }
  }
  const lunchAgg = new Map(), coffeeAgg = new Map(), manqAgg = new Map();
  const bump = (map, it, d, durMs) => {
    const k = String(it.nice || it.agent || "");
    let a = map.get(k); if (!a) { a = { agent: it.agent, nice: it.nice, n: 0, durMs: 0, dates: [] }; map.set(k, a); }
    a.n++; if (durMs) a.durMs += durMs; if (!a.dates.includes(d)) a.dates.push(d);
  };
  const datesNoData = [];
  for (const d of window) {
    const d0 = auDayAbs(d, 0), d1 = auDayAbs(d, 1440);
    const day = archDays[d];
    let agents = (day && Array.isArray(day.agents) && day.agents.length) ? day.agents : null;
    if (agents) { const idx = auTlIndex(agents, LA); if (!auTlHasDay(idx, d0, d1)) agents = null; }
    if (!agents && liveAgents) { const idx = auTlIndex(liveAgents, LA); if (auTlHasDay(idx, d0, d1)) agents = liveAgents; }
    if (!agents) { datesNoData.push(d); continue; }
    const det = auComputeDetections(parsed, d, agents, Date.now(), null);
    for (const it of det.lunch || []) bump(lunchAgg, it, d, it.durMs);
    for (const it of det.coffee || []) bump(coffeeAgg, it, d, it.overMs);
    const idx = auTlIndex(agents, LA);
    for (const rec of auAuditRecs(parsed, d)) {
      const entry = auTlEntryFor(rec, idx, LA); if (!entry) continue;
      const nice = String(rec.laNice || rec.nice || "");
      let nrA = 0, nrM = 0, rejA = 0, rejM = 0;
      for (const ev of entry.evs) {
        const s = Date.parse(ev.s); if (isNaN(s) || s < d0 || s >= d1) continue;
        const lab = String(ev.l || ""), m = String(ev.m || "");
        const isMail = /case|mail/i.test(m);
        /* Deux statuts bruts distincts dans les données Vonage pour les
           interactions manquées (catégorie Unexpected) : « Rejected » (rejeté)
           et « Not accepted » - le collector transporte le statut brut (rn/rs/rr,
           champ raison). « Rejetés » = Rejected uniquement ; tout le reste
           (Not accepted, NoAnswer…) compte en « Non répondu ». Sans statut brut
           (archives anciennes), repli sur le libellé historique. */
        const raw = [ev.rn, ev.rs, ev.rr].map(x => String(x || "")).join(" ");
        const hasRaw = ev.rn != null || ev.rs != null || ev.rr != null;
        const isRejected = /rejet|reject/i.test(hasRaw ? raw : lab);
        if (isRejected) { if (isMail) rejM++; else rejA++; }
        else if (lab === "Non répondu" || ev.c === "rose") { if (isMail) nrM++; else nrA++; }
        else if (/rejet|reject/i.test(lab)) { if (isMail) rejM++; else rejA++; }
      }
      if (!nrA && !nrM && !rejA && !rejM) continue;
      let a = manqAgg.get(nice); if (!a) { a = { agent: rec.name, nice, nrA: 0, nrM: 0, rejA: 0, rejM: 0, dates: [] }; manqAgg.set(nice, a); }
      a.nrA += nrA; a.nrM += nrM; a.rejA += rejA; a.rejM += rejM;
      if ((nrA || nrM || rejA || rejM) && !a.dates.includes(d)) a.dates.push(d);
    }
  }
  const lunch = [...lunchAgg.values()].sort((x, y) => y.n - x.n || y.durMs - x.durMs || String(x.agent).localeCompare(String(y.agent)));
  const coffee = [...coffeeAgg.values()].sort((x, y) => y.n - x.n || y.durMs - x.durMs || String(x.agent).localeCompare(String(y.agent)));
  const manques = [...manqAgg.values()].map(a => Object.assign(a, { nrTotal: a.nrA + a.nrM, rejTotal: a.rejA + a.rejM, total: a.nrA + a.nrM + a.rejA + a.rejM }))
    .sort((x, y) => y.total - x.total || y.nrTotal - x.nrTotal || String(x.agent).localeCompare(String(y.agent)));
  return { window, dates_no_data: datesNoData, lunch, coffee, manques };
}

/* ═══ Module Analyse effisciency : calcul serveur des 7 taux WFM (affichage iso) ═══
   Formules demandées :
   - H_log_net      = Heures loguées totales − Pause Déjeuner − LogOut
   - H_prod_dispo   = H_log_net − Pause Café − Réunion − Brief − Panne (− Coaching si présent)
   - Taux d'occupation   = Temps de traitement / H_log_net
   - Taux d'efficiency   = Temps de traitement / H_prod_dispo
   - Taux de congé       = Heures de congé / Heures planifiées
   - Taux de pause café  = Pause Café / H_log_net
   - Taux de retrait autre  = (Réunion + Coaching + Brief) / H_log_net
   - Taux de retrait global = (Réunion + Coaching + Brief + Pause Café) / H_log_net
   - Taux d'absentéisme  = (Dépassement Déjeuner + Retards + Départ anticipé OU
                            Absence totale si absent toute la journée) / Heures planifiées
   NB : aucune catégorie structurée « Réunion / Brief / Coaching / Panne » n'existe
   dans les Timelines - seuls les libellés libres des pauses Away les portent
   éventuellement. Classification par libellé, fallback « autres retraits ». */
const EFF_RE = {
  coaching: /coaching/i,
  reunion: /r[ée]union|meeting/i,
  brief: /brief/i,
  panne: /panne|outage|incident|indisponib/i,
  formation: /formation|training/i,
  cafe: /caf[ée]|coffee/i
};
function auEffPauseBucket(label) {
  const s = String(label || "");
  if (auIsLunchEv({ l: s })) return "lunch";
  for (const k of ["coaching", "reunion", "brief", "panne", "formation", "cafe"]) if (EFF_RE[k].test(s)) return k;
  return "autres";
}
function auEffRows(parsed, iso, agents, now, liveStateOf) {
  const LA = auBuildLAIndex(parsed.liste_active);
  const idx = auTlIndex(agents, LA);
  const dayS = auDayAbs(iso, 0), dayE = auDayAbs(iso, 1440);
  const rows = auAuditRecs(parsed, iso).map(r => {
    const conn = auConnStatus(r, iso, idx, LA, now, liveStateOf);
    const entry = auTlEntryFor(r, idx, LA);
    const b = { logged: 0, logout: 0, lunch: 0, cafe: 0, reunion: 0, brief: 0, coaching: 0, panne: 0, formation: 0, autres: 0, connexion: 0, ready: 0, talk: 0, wrap: 0, ringing: 0, unexpected: 0, nConnected: 0, nUnexpected: 0, lunchOver: 0, qPhone: {}, qMail: {}, qTalk: {}, qWrap: {} };
    if (entry) {
      const evs = [];
      for (const e of (entry.evs || []).concat(entry.loEvs || [])) {
        const s = Date.parse(e.s || "");
        if (isNaN(s)) continue;
        const a = Math.max(s, dayS), z = Math.min(s + (e.d || 0), dayE);
        /* Événements hors de la journée affichée (l'entrée Timelines live peut
           contenir les jours précédents) : après découpage z <= a → durée
           négative qui faussait DMT, ACW, H_log_net et tous les taux. */
        if (z <= a) continue;
        /* Les interactions (talk/wrap/sonnerie/non-répondu) sont toujours
           comptées, même < 30 s : le filtre 30 s ne doit s'appliquer qu'aux
           autres buckets, sinon les courts appels et les wrap-ups sont perdus
           (DMT et ACW faussées). */
        if (z - a < 30000 && !["blue", "violet", "cyan", "rose"].includes(e.c || "")) continue;
        evs.push([a, z, e]);
      }
      evs.sort((x, y) => x[0] - y[0]);
      const work = evs.filter(x => !x[2].lo);
      const fw = work.length ? Math.min(...work.map(x => x[0])) : null;
      const lw = work.length ? Math.max(...work.map(x => x[1])) : null;
      for (const [a, z, e] of evs) {
        const d = z - a;
        if (e.lo) { if (fw != null && a < lw && z > fw) b.logout += d; continue; }
        b.logged += d;
        if (e.p) {
          const k = auEffPauseBucket(e.l);
          if (k === "lunch") { b.lunch += d; if (d > AUDIT_LUNCH_STD_MS) b.lunchOver += d - AUDIT_LUNCH_STD_MS; }
          else b[k] = (b[k] || 0) + d;
          continue;
        }
        if (String(e.l || "") === "Connexion") { b.connexion += d; continue; }
        if (e.w) { b.ready += d; continue; }
        const c = e.c || "";
        if (c === "blue") {
          b.talk += d;
          /* Appels sortants exclus des traités, des compétences et du nb de
             contacts (DMT/ACW) - même règle que les stats par compétence du
             collector : un appel sortant n'est pas un contact entrant traité.
             Le temps reste compté dans talk (production réelle). */
          if (String(e.dir || "").toLowerCase() === "outbound") continue;
          b.nConnected++;
          const isMail = (e.m || "") === "Case-SF";
          const q = e.q || (isMail ? "MAIL" : "AUTRE");
          if (isMail) b.qMail[q] = (b.qMail[q] || 0) + 1; else b.qPhone[q] = (b.qPhone[q] || 0) + 1;
          b.qTalk[q] = (b.qTalk[q] || 0) + d;
          continue;
        }
        if (c === "violet") {
          b.wrap += d;
          if (String(e.dir || "").toLowerCase() !== "outbound" && e.q) b.qWrap[e.q] = (b.qWrap[e.q] || 0) + d;
          continue;
        }
        if (c === "cyan") { b.ringing += d; continue; }
        if (c === "rose") { b.unexpected += d; b.nUnexpected++; continue; }
        b.autres += d;
      }
    }
    const plannedMs = (r.prodMin != null ? r.prodMin : 0) * 60000;
    let congeMs = 0;
    for (const s of (r.segs || [])) if (s.fam === "CONGE" && s.s != null && s.e != null) congeMs += Math.max(0, s.e - s.s) * 60000;
    const refEnd = auProdEndAbs(r, iso);
    const startAbs = r.shiftS != null ? auDayAbs(iso, r.shiftS) : null;
    let adherenceMs = null;
    if (entry && startAbs != null && refEnd != null && plannedMs > 0) {
      const ivs = (entry.evs || []).map(e => { const s = Date.parse(e.s); return (isNaN(s) || e.lo) ? null : [Math.max(s, startAbs), Math.min(s + (e.d || 0), refEnd)]; })
        .filter(x => x && x[1] > x[0]).sort((x, y) => x[0] - y[0]);
      let tot = 0, curS = null, curE = null;
      for (const iv of ivs) {
        if (curE != null && iv[0] <= curE) curE = Math.max(curE, iv[1]);
        else { if (curE != null) tot += curE - curS; curS = iv[0]; curE = iv[1]; }
      }
      if (curE != null) tot += curE - curS;
      adherenceMs = tot;
    }
    const logNetMs = b.logged - b.lunch - b.logout;
    const prodDispoMs = logNetMs - b.cafe - b.reunion - b.brief - b.coaching - b.panne;
    const traitementMs = b.talk + b.wrap;
    const pc = (num, den) => (den > 0 ? num / den : null);
    const absent = !!(r.planned && conn && conn.k === "MISSING");
    const retardMs = (conn && conn.k === "LATE" && conn.delta > 0) ? conn.delta * 1000 : 0;
    const earlyMs = (conn && conn.k === "EARLYOUT" && conn.last != null && refEnd != null && (conn.startAbs == null || conn.last >= conn.startAbs)) ? Math.max(0, refEnd - conn.last) : 0;
    /* Absence = heures planifiées non travaillées. Aujourd'hui, l'absence est
       plafonnée à l'heure courante (« heure d'arrêt ») : un agent absent depuis
       2 h sur un shift de 8 h compte 2 h d'absence, pas 8 h. Jours passés :
       absence totale (journée terminée). */
    const absMs = absent
      ? ((iso === auTodayISO() && startAbs != null && plannedMs > 0) ? Math.min(plannedMs, Math.max(0, now - startAbs)) : plannedMs)
      : Math.min(plannedMs, retardMs + b.lunchOver + earlyMs);
    const taux = {
      occupation: pc(traitementMs, logNetMs),
      efficiency: pc(traitementMs, prodDispoMs),
      conge: pc(congeMs, plannedMs),
      pauseCafe: pc(b.cafe, logNetMs),
      retraitAutre: pc(b.reunion + b.coaching + b.brief, logNetMs),
      retraitGlobal: pc(b.reunion + b.coaching + b.brief + b.cafe, logNetMs),
      absenteisme: pc(absMs, plannedMs)
    };
    return {
      nice: r.laNice || r.nice, name: r.name, wd: r.wd || "", planned: !!r.planned,
      plannedMs, congeMs, loggedMs: b.logged, logoutMs: b.logout, lunchMs: b.lunch, lunchOverMs: b.lunchOver,
      cafeMs: b.cafe, reunionMs: b.reunion, briefMs: b.brief, coachingMs: b.coaching, panneMs: b.panne,
      formationMs: b.formation, autresMs: b.autres, connexionMs: b.connexion,
      readyMs: b.ready, talkMs: b.talk, wrapMs: b.wrap, ringingMs: b.ringing,
      unexpectedMs: b.unexpected, nConnected: b.nConnected, nUnexpected: b.nUnexpected,
      traitementMs, logNetMs, prodDispoMs, adherenceMs,
      absent, connK: conn ? conn.k : "NA", retardMs, earlyMs, absMs, taux, traitesPhone: b.qPhone, traitesMail: b.qMail, qTalkMs: b.qTalk, qWrapMs: b.qWrap
    };
  });
  return rows;
}
function auEffGlobal(rows) {
  const sum = k => rows.reduce((a, r) => a + (r[k] || 0), 0);
  const plannedMs = sum("plannedMs"), congeMs = sum("congeMs"), logNetMs = sum("logNetMs"), prodDispoMs = sum("prodDispoMs"), traitementMs = sum("traitementMs");
  const cafeMs = sum("cafeMs"), reunionMs = sum("reunionMs"), briefMs = sum("briefMs"), coachingMs = sum("coachingMs"), panneMs = sum("panneMs"), autresMs = sum("autresMs"), formationMs = sum("formationMs"), lunchMs = sum("lunchMs"), logoutMs = sum("logoutMs"), readyMs = sum("readyMs");
  const lunchOverMs = sum("lunchOverMs"), retardMs = sum("retardMs"), earlyMs = sum("earlyMs"), absMs = sum("absMs");
  const talkMs = sum("talkMs"), wrapMs = sum("wrapMs"), nConnected = sum("nConnected");
  /* Adhérence planning = même définition binaire que Check assiduité :
     agents présents (ONTIME+LATE+EARLYOUT) / agents dont le shift a démarré
     (ONTIME+LATE+MISSING+EARLYOUT). L'ancien calcul durée présente / durée
     planifiée était écrasé par les lignes « À venir » (adherenceMs = 0). */
  const dueRows = rows.filter(r => ["ONTIME", "LATE", "MISSING", "EARLYOUT"].includes(r.connK));
  const presentRows = dueRows.filter(r => r.connK !== "MISSING");
  const adherencePct = dueRows.length ? presentRows.length / dueRows.length : null;
  /* DMT / ACW : calculées sur les temps entrants par compétence (qTalk/qWrap)
     et le nb de contacts entrants (traités phone + mails) - les appels sortants
     n'entrent ni dans les traités ni dans la DMT. */
  let inTalkMs = 0, inWrapMs = 0, nTraites = 0;
  for (const r of rows) {
    for (const ms of Object.values(r.qTalkMs || {})) inTalkMs += ms || 0;
    for (const ms of Object.values(r.qWrapMs || {})) inWrapMs += ms || 0;
    for (const n of Object.values(r.traitesPhone || {})) nTraites += n || 0;
    for (const n of Object.values(r.traitesMail || {})) nTraites += n || 0;
  }
  const pc = (num, den) => (den > 0 ? num / den : null);
  /* Absentéisme global = Heures d'absences / Heures planifiées (retards +
     dépassements déjeuner + départs anticipés + absence totale). Compteur
     binaire également exposé (dueShifts/missingShifts) pour la carte
     « non connectés » de l'onglet Assiduité. */
  const dueShifts = rows.filter(r => ["ONTIME", "LATE", "MISSING", "EARLYOUT"].includes(r.connK)).length;
  const missingShifts = rows.filter(r => r.connK === "MISSING").length;
  return {
    agents: rows.length,
    absents: rows.filter(r => r.absent).length,
    dueShifts, missingShifts,
    plannedMs, congeMs, logNetMs, prodDispoMs, traitementMs,
    cafeMs, reunionMs, briefMs, coachingMs, panneMs, autresMs, formationMs, lunchMs, logoutMs, readyMs,
    lunchOverMs, retardMs, earlyMs, absMs, adherencePct,
    dmtSec: nTraites > 0 ? Math.round((inTalkMs + inWrapMs) / 1000 / nTraites) : null,
    acwSec: nTraites > 0 ? Math.round(inWrapMs / 1000 / nTraites) : null,
    acwPct: (inTalkMs + inWrapMs) > 0 ? inWrapMs / (inTalkMs + inWrapMs) : null,
    taux: {
      occupation: pc(traitementMs, logNetMs),
      efficiency: pc(traitementMs, prodDispoMs),
      conge: pc(congeMs, plannedMs),
      pauseCafe: pc(cafeMs, logNetMs),
      retraitAutre: pc(reunionMs + coachingMs + briefMs, logNetMs),
      retraitGlobal: pc(reunionMs + coachingMs + briefMs + cafeMs, logNetMs),
      absenteisme: pc(absMs, plannedMs)
    }
  };
}


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    // ─── GET /health ───
    if (path === "/health") return json({ ok: true, ts: Date.now() }, 200, CORS);

    // ─── Authentification du dashboard et pages de pauses indépendantes ───
    if (path.startsWith("/api/dashboard/auth/")) {
      return handleDashboardAuth(env, request);
    }
    if (["/pauses", "/pauses-agent", "/pauses-agent.html"].includes(path)) {
      return servePausesPage(env, request, "pauses-agent.html");
    }
    if (["/admin", "/pauses/admin", "/pauses-admin", "/pauses-admin.html"].includes(path)) {
      return servePausesPage(env, request, "pauses-admin.html");
    }
    if (isDashboardPagePath(path)) return serveDashboard(env, request);
    if (path === "/api/pauses" || path.startsWith("/api/pauses/")) {
      try {
        const response = await env.PAUSES_HUB.get(env.PAUSES_HUB.idFromName("pauses")).fetch(request);
        const headers = new Headers(response.headers);
        for (const [key, value] of Object.entries(CORS)) headers.set(key, value);
        return new Response(response.body, { status: response.status, headers });
      } catch (e) {
        return json({ ok: false, error: "pauses_hub_error", message: String(e) }, 500, CORS);
      }
    }

    const collectorAuthorized = Boolean(env.PUSH_API_KEY) && request.headers.get("X-API-Key") === env.PUSH_API_KEY;
    if (!collectorAuthorized && !await isDashboardRequestAuthorized(env, request)) {
      if (String(request.headers.get("accept") || "").includes("text/html")) return dashboardLoginPage(env);
      return json({ ok: false, error: "dashboard_auth_required", message: "Authentification dashboard requise." }, 401, CORS);
    }

    // ─── Temps réel : état live porté par le Durable Object StateHub ───
    // /push (collector) et /state + /state/ws (dashboard) → mémoire du DO + WebSocket.
    // Sauvegarde durable dans le SQLite du DO (throttlée ≥ 85 s) ; KV en lecture seule
    // sert uniquement de repli pour les données écrites avant la migration.
    if ((path === "/push" || path === "/state" || path === "/state/ws" || path === "/cumul_state")) {
      if (path === "/push" && request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      // ⚠️ On passe la requête ORIGINALE au DO : une requête d'upgrade WebSocket
      // ne peut pas être copiée (new Request) - le handshake cassait, ce qui
      // polluait les connexions Edge (ERR_CONNECTION_CLOSED, bodies vides → "bad json").
      try {
        return await env.STATE_HUB.get(env.STATE_HUB.idFromName("hub")).fetch(request);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── Timelines live : canal dédié HORS WebSocket ───
    // POST /timelines (collector) : le DO garde les timelines en mémoire (diffusées
    // jamais via WS - 1-3 Mo à chaque push étaient le principal poids du canal).
    // GET /timelines (dashboard) : lecture à la demande, depuis la mémoire du DO.
    if (path === "/timelines" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      const raw = await request.text();
      if (!raw || raw.length < 2 || raw.length > 7 * 1024 * 1024) return json({ error: "bad_body" }, 400, CORS);
      try {
        const probe = JSON.parse(raw);
        if (!probe || !Array.isArray(probe.agents)) return json({ error: "bad_body" }, 400, CORS);
        if (!probe.agents.length) return json({ error: "empty_agents" }, 400, CORS);   // ne jamais remplacer une version bonne par du vide
      } catch (e) { return json({ error: "bad_json" }, 400, CORS); }
      try {
        const r = await hubFetch(env, "/tl_live", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw });
        if (!r.ok) throw new Error("hub /tl_live status " + r.status);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
      return json({ ok: true, ts: Date.now() }, 200, CORS);
    }
    if (path === "/timelines" && request.method === "GET") {
      try {
        const r = await hubFetch(env, "/tl_live" + (url.search || ""));
        if (r.ok) return new Response(r.body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
      } catch (e) { /* DO indisponible : erreur explicite ci-dessous */ }
      return json({ error: "no_timelines" }, 503, CORS);
    }

    // ─── POST /tl_arch (Collector : archive d'une journée terminée de Timelines) ───
    if (path === "/tl_arch" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      try {
        const body = await request.json();
        const d = String(body.date || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
        const r = await hubPost(env, "/arch", { date: d, agents: body.agents || [] });
        if (!r.ok) throw new Error("hub /arch status " + r.status);
        return json({ ok: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── GET /tl_arch?dates=2026-12-11,2026-12-12 (Dashboard : archives Timelines) ───
    if (path === "/tl_arch" && request.method === "GET") {
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 31);
      const days = {};
      try {
        const r = await hubFetch(env, "/arch?dates=" + encodeURIComponent(dates.join(",")));
        if (r.ok) {
          const data = await r.json();
          Object.assign(days, data.days || {});
        }
      } catch (e) { /* DO indisponible : fallback lecture KV */ }
      for (const d of dates) {
        if (days[d]) continue;
        try {
          const raw = await env.STATE_KV.get("tl_arch:" + d, "text");
          if (raw) days[d] = JSON.parse(raw);
        } catch (e) { /* journée ignorée */ }
      }
      return json({ days }, 200, CORS);
    }

    // ─── POST /day_arch (Collector : snapshot quotidien Flash QS / Perf pour export) ───
    if (path === "/day_arch" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      try {
        const body = await request.json();
        const kind = String(body.kind || "");
        const d = String(body.date || "");
        if (!["flash", "perf"].includes(kind)) return json({ error: "bad_kind" }, 400, CORS);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
        const r = await hubPost(env, "/dayarch", { kind, date: d, data: body.data || {} });
        if (!r.ok) throw new Error("hub /dayarch status " + r.status);
        return json({ ok: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── GET /day_arch?kind=flash&dates=a,b,c (Dashboard : archives export) ───
    if (path === "/day_arch" && request.method === "GET") {
      const kind = url.searchParams.get("kind") || "";
      if (!["flash", "perf"].includes(kind)) return json({ error: "bad_kind" }, 400, CORS);
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 10);
      try {
        const r = await hubFetch(env, "/dayarch?kind=" + kind + "&dates=" + encodeURIComponent(dates.join(",")));
        if (r.ok) return new Response(r.body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
      } catch (e) { /* DO indisponible */ }
      return json({ days: {} }, 200, CORS);
    }

    // ─── GET /tl_arch_list (Collector : jours déjà archivés, pour ne pas re-fetcher) ───
    if (path === "/tl_arch_list" && request.method === "GET") {
      let dates = [];
      try {
        const r = await hubFetch(env, "/arch_dates");
        if (r.ok) dates = (await r.json()).dates || [];
      } catch (e) { /* DO indisponible : fallback lecture KV */ }
      const seen = new Set(dates);
      let cursor = undefined;
      try {
        do {
          const page = await env.STATE_KV.list({ prefix: "tl_arch:", cursor });
          for (const k of page.keys) {
            const d = k.name.slice("tl_arch:".length);
            if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !seen.has(d)) { dates.push(d); seen.add(d); }
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
      } catch (e) { /* lecture KV impossible : dates du DO seules */ }
      return json({ dates: dates.sort() }, 200, CORS);
    }

    // ─── POST /action_batch (Dashboard : commande de modification de skills) ───
    if (path === "/action_batch" && request.method === "POST") {
      let rawBody = "";
      let body = null;
      try {
        rawBody = await request.text();
        body = JSON.parse(rawBody);
      } catch (e) {
        // Diagnostic : on renvoie ce qui est réellement arrivé (longueur + début du body)
        return json({ error: "bad json", detail: String(e).slice(0, 80), len: rawBody.length, head: rawBody.slice(0, 120) }, 400, CORS);
      }
      if (!body || !body.agent || !Array.isArray(body.changes)) {
        return json({ error: "bad body", len: rawBody.length, head: rawBody.slice(0, 120) }, 400, CORS);
      }
      try {
        const id = crypto.randomUUID().slice(0, 8);
        // File de commandes portée par le DO (mémoire + stockage DO) : fonctionne
        // même quand le quota d'écritures KV du jour est épuisé.
        const r = await hubPost(env, "/cmd", { id, agent: body.agent, changes: body.changes, ts: Date.now() });
        if (!r.ok) throw new Error("hub /cmd status " + r.status);
        return json({ id, queued: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
      }
    }

    // ─── POST /api/presence (Dashboard : commande de changement de présence) ───
    // Même file que les skills (kind: "presence") ; le collector l'exécute par
    // PATCH /agents/{uuid}/presence et publie le résultat via /cmdresult.
    if (path === "/api/presence" && request.method === "POST") {
      let body = null;
      try { body = await request.json(); } catch (e) { return json({ error: "bad json" }, 400, CORS); }
      if (!body || !body.agent || (!body.presenceId && !body.presenceName && !body.releaseOnly)) return json({ error: "bad body" }, 400, CORS);
      try {
        const id = crypto.randomUUID().slice(0, 8);
        const r = await hubPost(env, "/cmd", {
          id,
          kind: "presence",
          agent: body.agent,
          agentName: body.agentName || "",
          agentNumber: body.agentNumber || "",
          presenceId: body.presenceId || "",
          presenceName: body.presenceName || "",
          description: body.description || "",
          release: Boolean(body.release || body.releaseOnly),
          releaseOnly: Boolean(body.releaseOnly),
          ts: Date.now(),
        });
        if (!r.ok) throw new Error("hub /cmd status " + r.status);
        return json({ id, queued: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
      }
    }

    // ─── GET /action_batch/result?id=… (Dashboard : long-poll du résultat, ~25 s max) ───
    if (path === "/action_batch/result" && request.method === "GET") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ error: "missing id" }, 400, CORS);
      for (let i = 0; i < 25; i++) {
        try {
          const r = await hubFetch(env, "/result?id=" + encodeURIComponent(id));
          const data = await r.json().catch(() => null);
          if (data && data.status === "done") return json(data, 200, CORS);
        } catch (e) { /* DO momentanément indisponible : on réessaie */ }
        await sleep(1000);
      }
      return json({ status: "timeout" }, 200, CORS);
    }

    // ─── GET /planning (Dashboard : fichiers xlsx du planning poussés par le collector) ───
    if (path === "/planning" && request.method === "GET") {
      try {
        const r = await hubFetch(env, "/kv?key=" + PLAN_KEY);
        if (r.ok) {
          const raw = await r.text();
          return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", ...CORS } });
        }
      } catch (e) { /* DO indisponible : fallback lecture KV */ }
      const raw = await env.STATE_KV.get(PLAN_KEY, "text");
      if (!raw) return json({ error: "no_planning" }, 404, CORS);
      return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", ...CORS } });
    }

    // ─── Module Audit : état synchronisé (clé KV dédiée audit_state:<date>, TTL 7 j) ───
    // GET /api/audit?date=YYYY-MM-DD : lecture DO (SQLite audit:<date>) → repli KV.
    // POST /api/audit {date, rev, state} : écriture DO (source broadcast) + KV (TTL 7 j).
    // Aucune autre clé ni état existant n'est lu ou écrit par ces routes.
    if (path === "/api/audit" && request.method === "GET") {
      const d = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      try {
        const r = await hubFetch(env, "/audit_get?date=" + encodeURIComponent(d));
        if (r.ok) return new Response(r.body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
        if (r.status !== 404) throw new Error("hub /audit_get status " + r.status);
      } catch (e) { /* DO indisponible : repli lecture KV ci-dessous */ }
      let raw = null;
      try { raw = await env.STATE_KV.get(AUDIT_KV_PREFIX + d, "text"); } catch (e) { raw = null; }
      if (!raw) return json({ date: d, found: false }, 200, CORS);
      return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    if (path === "/api/audit" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !b.state || typeof b.state !== "object") {
        return json({ error: "bad_body" }, 400, CORS);
      }
      const payload = {
        date: b.date,
        rev: Number(b.rev) || Date.now(),
        ts: Date.now(),
        state: {
          decisions: b.state.decisions || {},
          nice: b.state.nice || {},
          pannes: b.state.pannes || {},
          tolere: b.state.tolere || {}
        }
      };
      const raw = JSON.stringify(payload);
      if (raw.length > 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      let hubOk = false;
      try {
        const r = await hubPost(env, "/audit_set", payload);
        hubOk = r.ok;
      } catch (e) { hubOk = false; }
      let kvOk = false;
      try {
        await env.STATE_KV.put(AUDIT_KV_PREFIX + b.date, raw, { expirationTtl: AUDIT_TTL_S });
        kvOk = true;
      } catch (e) { kvOk = false; }   // quota KV épuisé : le DO reste la source de vérité
      if (!hubOk && !kvOk) return json({ error: "store_unavailable" }, 503, CORS);
      return json({ ok: true, stored: hubOk ? "hub+kv" : "kv", rev: payload.rev, ts: payload.ts }, 200, CORS);
    }

    // ─── Module Audit : calcul serveur des détections (affichage iso entre utilisateurs) ───
    // GET /api/audit/compute?date=YYYY-MM-DD - lit la base (planning parsé
    // vcc_planning_parsed + Timelines du DO : live D-2→J ou archives) et renvoie
    // les checklists calculées (mêmes uid que les décisions /api/audit).
    if (path === "/api/audit/compute" && request.method === "GET") {
      const d = url.searchParams.get("date") || auTodayISO();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      let parsed = null;
      try { const r = await hubFetch(env, "/kv?key=vcc_planning_parsed"); if (r.ok) parsed = await r.json(); } catch (e) { /* repli KV */ }
      if (!parsed) { try { const raw = await env.STATE_KV.get("vcc_planning_parsed", "text"); if (raw) parsed = JSON.parse(raw); } catch (e) { parsed = null; } }
      if (!parsed || !parsed.months) return json({ error: "no_planning_parsed", date: d }, 503, CORS);
      const month = (parsed.months || {})[auMonthKeyOf(d)];
      if (!month) return json({ error: "month_not_parsed", date: d, months: Object.keys(parsed.months || {}) }, 404, CORS);
      const today = auTodayISO();
      let agents = null, src = null;
      const isLive = [0, 1, 2].some(k => auAddDays(today, -k) === d);
      // ?date= déclenche le fetch à la demande côté collector (tlWantDate) :
      // la journée affichée est récupérée par le collector même hors fenêtre live.
      try { const r = await hubFetch(env, "/tl_live?date=" + encodeURIComponent(d)); if (r.ok) { const j = await r.json(); if (Array.isArray(j.agents) && j.agents.length) { agents = j.agents; src = "live"; } } } catch (e) { /* repli archive */ }
      if (agents && !isLive) {
        /* La fenêtre live (D-2→J) renvoie presque toujours un tableau d'agents,
           mais elle peut ne contenir AUCUN événement de la journée affichée :
           dans ce cas elle ne doit pas bloquer le repli archive. */
        const idx = auTlIndex(agents, auBuildLAIndex((parsed.liste_active || [])));
        if (!auTlHasDay(idx, auDayAbs(d, 0), auDayAbs(d, 1440))) { agents = null; src = null; }
      }
      if (!agents) {
        try {
          const r = await hubFetch(env, "/arch?dates=" + encodeURIComponent(d));
          if (r.ok) { const j = await r.json(); const day = (j.days && j.days[d]) || null; const rows = day && Array.isArray(day.agents) ? day.agents : []; if (rows.length) { agents = rows; src = "archive"; } }
        } catch (e) { /* indisponible */ }
      }
      if (agents && !isLive) {
        /* Source live ou archive : si aucun événement n'existe pour la journée
           affichée, ce n'est pas une absence générale - les données ne sont pas
           (encore) disponibles. */
        const idx = auTlIndex(agents, auBuildLAIndex((parsed.liste_active || [])));
        if (!auTlHasDay(idx, auDayAbs(d, 0), auDayAbs(d, 1440))) agents = null;
      }
      if (!agents) return json({ error: "no_timelines_for_date", date: d, live_window: isLive }, 404, CORS);
      let liveStateOf = null;
      if (src === "live") {
        try { const r = await hubFetch(env, "/state"); if (r.ok) { const st = await r.json(); const ags = Array.isArray(st.agents) ? st.agents : []; const LA = auBuildLAIndex(parsed.liste_active); liveStateOf = auLiveStateOfFn(ags, LA); } } catch (e) { /* état live indisponible : EARLYOUT sans ce raffinement */ }
      }
      const result = auComputeDetections(parsed, d, agents, Date.now(), liveStateOf);
      return json({ date: d, tz: AUDIT_TZ, src, computed_at: Date.now(), ...result }, 200, CORS);
    }

    // GET /api/audit/recurrences?date=YYYY-MM-DD&days=7 - sous-onglets 7 et 8 :
    // récurrences des dépassements de pauses (déjeuner / café) et des statuts
    // « Non répondu » / « Rejeté » par agent, agrégées serveur sur N jours
    // (fenêtre se terminant à la date affichée). Calculs 100 % serveur.
    if (path === "/api/audit/recurrences" && request.method === "GET") {
      const d = url.searchParams.get("date") || auTodayISO();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      let days = parseInt(url.searchParams.get("days") || "7", 10);
      if (!Number.isFinite(days) || days < 1) days = 7; if (days > 31) days = 31;
      let parsed = null;
      try { const r = await hubFetch(env, "/kv?key=vcc_planning_parsed"); if (r.ok) parsed = await r.json(); } catch (e) { /* repli KV */ }
      if (!parsed) { try { const raw = await env.STATE_KV.get("vcc_planning_parsed", "text"); if (raw) parsed = JSON.parse(raw); } catch (e) { parsed = null; } }
      if (!parsed || !parsed.months) return json({ error: "no_planning_parsed", date: d }, 503, CORS);
      const month = (parsed.months || {})[auMonthKeyOf(d)];
      if (!month) return json({ error: "month_not_parsed", date: d, months: Object.keys(parsed.months || {}) }, 404, CORS);
      const res = await auRecurrences(env, parsed, d, days);
      return json({ date: d, days, tz: AUDIT_TZ, computed_at: Date.now(), ...res }, 200, CORS);
    }

    // ─── Onglet Assiduité : statuts de connexion calculés serveur (affichage iso) ───
    // GET /api/assiduite/compute?date=YYYY-MM-DD - même moteur que /api/audit/compute
    // mais renvoie les lignes complètes avec leur statut de connexion. Le temps
    // réel n'est pas affecté : les Timelines restent poussées/poussées en continu
    // par le collector et lues dans le DO au moment de la requête.
    if (path === "/api/assiduite/compute" && request.method === "GET") {
      const d = url.searchParams.get("date") || auTodayISO();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      let parsed = null;
      try { const r = await hubFetch(env, "/kv?key=vcc_planning_parsed"); if (r.ok) parsed = await r.json(); } catch (e) { /* repli KV */ }
      if (!parsed) { try { const raw = await env.STATE_KV.get("vcc_planning_parsed", "text"); if (raw) parsed = JSON.parse(raw); } catch (e) { parsed = null; } }
      if (!parsed || !parsed.months) return json({ error: "no_planning_parsed", date: d }, 503, CORS);
      const month = (parsed.months || {})[auMonthKeyOf(d)];
      if (!month) return json({ error: "month_not_parsed", date: d, months: Object.keys(parsed.months || {}) }, 404, CORS);
      const today = auTodayISO();
      let agents = null, src = null, tlErr = "";
      const isLive = [0, 1, 2].some(k => auAddDays(today, -k) === d);
      // ?date= déclenche le fetch à la demande côté collector (tlWantDate).
      try { const r = await hubFetch(env, "/tl_live?date=" + encodeURIComponent(d)); if (r.ok) { const j = await r.json(); if (Array.isArray(j.agents) && j.agents.length) { agents = j.agents; src = "live"; } } } catch (e) { tlErr = "tl_live indisponible"; }
      if (agents && !isLive) {
        /* La fenêtre live (D-2→J) renvoie presque toujours un tableau d'agents,
           mais elle peut ne contenir AUCUN événement de la journée affichée :
           dans ce cas elle ne doit pas bloquer le repli archive. */
        const idx = auTlIndex(agents, auBuildLAIndex((parsed.liste_active || [])));
        if (!auTlHasDay(idx, auDayAbs(d, 0), auDayAbs(d, 1440))) { agents = null; src = null; }
      }
      if (!agents) {
        try {
          const r = await hubFetch(env, "/arch?dates=" + encodeURIComponent(d));
          if (r.ok) { const j = await r.json(); const day = (j.days && j.days[d]) || null; const rows = day && Array.isArray(day.agents) ? day.agents : []; if (rows.length) { agents = rows; src = "archive"; } }
        } catch (e) { /* indisponible */ }
      }
      if (agents && !isLive) {
        /* Source live ou archive : aucun événement pour la journée affichée =
           données pas (encore) récupérées - 404 pour que le dashboard réessaie,
           JAMAIS une grille « tout le monde absent » avec le badge vert. */
        const idx = auTlIndex(agents, auBuildLAIndex((parsed.liste_active || [])));
        if (!auTlHasDay(idx, auDayAbs(d, 0), auDayAbs(d, 1440))) agents = null;
      }
      if (!agents) return json({ error: "no_timelines_for_date", date: d, live_window: isLive }, 404, CORS);
      let liveStateOf = null;
      if (d === today) {
        try { const r = await hubFetch(env, "/state"); if (r.ok) { const st = await r.json(); const ags = Array.isArray(st.agents) ? st.agents : []; const LA = auBuildLAIndex(parsed.liste_active); liveStateOf = auLiveStateOfFn(ags, LA); } } catch (e) { /* état live indisponible */ }
      }
      const rows = auAssiduiteRows(parsed, d, agents, Date.now(), liveStateOf, src, tlErr);
      /* Taux d'absentéisme en temps (Heures absences / Heures planifiées),
         même moteur que /api/effisciency/compute - affiché iso sur les deux onglets. */
      const kpi = auEffGlobal(auEffRows(parsed, d, agents, Date.now(), d === today ? liveStateOf : null));
      return json({ date: d, tz: AUDIT_TZ, src, computed_at: Date.now(), rows, kpi: { absMs: kpi.absMs, plannedMs: kpi.plannedMs, absencePct: kpi.taux.absenteisme, dueShifts: kpi.dueShifts, missingShifts: kpi.missingShifts } }, 200, CORS);
    }

    // ─── Onglet Analyse effisciency : 7 taux WFM calculés serveur (affichage iso) ───
    // GET /api/effisciency/compute?date=YYYY-MM-DD&days=N - N jours terminés à `date`.
    // Même moteur Timelines que /api/audit/compute : live D-2→J, repli archives
    // multi-dates puis KV ; jamais de calcul local côté dashboard.
    if (path === "/api/effisciency/compute" && request.method === "GET") {
      const d = url.searchParams.get("date") || auTodayISO();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      let nDays = parseInt(url.searchParams.get("days") || "1", 10);
      if (!isFinite(nDays) || nDays < 1) nDays = 1;
      if (nDays > 31) nDays = 31;
      let parsed = null;
      try { const r = await hubFetch(env, "/kv?key=vcc_planning_parsed"); if (r.ok) parsed = await r.json(); } catch (e) { /* repli KV */ }
      if (!parsed) { try { const raw = await env.STATE_KV.get("vcc_planning_parsed", "text"); if (raw) parsed = JSON.parse(raw); } catch (e) { parsed = null; } }
      if (!parsed || !parsed.months) return json({ error: "no_planning_parsed", date: d }, 503, CORS);
      const today = auTodayISO();
      const dates = [];
      for (let k = nDays - 1; k >= 0; k--) dates.push(auAddDays(d, -k));
      const isLiveDate = (x) => [0, 1, 2].some(k => auAddDays(today, -k) === x);
      let liveAgents = null;
      if (dates.some(isLiveDate)) {
        try { const r = await hubFetch(env, "/tl_live"); if (r.ok) { const j = await r.json(); if (Array.isArray(j.agents) && j.agents.length) liveAgents = j.agents; } } catch (e) { /* repli archive */ }
      }
      const archDates = dates.filter(x => !isLiveDate(x));
      let archDays = {};
      for (let i = 0; i < archDates.length; i += 10) {
        const lot = archDates.slice(i, i + 10);
        try {
          const r = await hubFetch(env, "/arch?dates=" + encodeURIComponent(lot.join(",")));
          if (r.ok) { const j = await r.json(); Object.assign(archDays, (j && j.days) || {}); }
        } catch (e) { /* repli KV ci-dessous */ }
      }
      for (const x of archDates) {
        if (archDays[x] && Array.isArray(archDays[x].agents) && archDays[x].agents.length) continue;
        try { const raw = await env.STATE_KV.get("tl_arch:" + x, "text"); if (raw) { const j = JSON.parse(raw); if (j && Array.isArray(j.agents) && j.agents.length) archDays[x] = j; } } catch (e) { /* journée ignorée */ }
      }
      let liveStateOf = null;
      if (liveAgents && dates.includes(today)) {
        try { const r = await hubFetch(env, "/state"); if (r.ok) { const st = await r.json(); const ags = Array.isArray(st.agents) ? st.agents : []; const LA = auBuildLAIndex(parsed.liste_active); liveStateOf = auLiveStateOfFn(ags, LA); } } catch (e) { /* état live indisponible */ }
      }
      const series = [];
      for (const x of dates) {
        let agents = null, src = null;
        if (liveAgents && isLiveDate(x)) {
          const idx = auTlIndex(liveAgents, auBuildLAIndex(parsed.liste_active || []));
          if (auTlHasDay(idx, auDayAbs(x, 0), auDayAbs(x, 1440))) { agents = liveAgents; src = "live"; }
        }
        if (!agents) {
          const day = archDays[x];
          const rows = day && Array.isArray(day.agents) ? day.agents : [];
          if (rows.length) {
            const idx = auTlIndex(rows, auBuildLAIndex(parsed.liste_active || []));
            if (auTlHasDay(idx, auDayAbs(x, 0), auDayAbs(x, 1440))) { agents = rows; src = "archive"; }
          }
        }
        if (!agents) { series.push({ date: x, error: "no_timelines_for_date" }); continue; }
        const rows = auEffRows(parsed, x, agents, Date.now(), x === today ? liveStateOf : null);
        series.push({ date: x, src, rows, global: auEffGlobal(rows) });
      }
      return json({ date: d, days: nDays, tz: AUDIT_TZ, computed_at: Date.now(), series }, 200, CORS);
    }

    // ─── Endpoints collector (protégés par X-API-Key) ───
    if (request.headers.get("X-API-Key") === env.PUSH_API_KEY) {

      // POST /planning : xlsx du planning (base64) téléchargés par le collector
      if (path === "/planning" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.month || !body.horaire || !body.horaire.b64) return json({ error: "bad body" }, 400, CORS);
        try {
          const r = await hubPost(env, "/kv", { key: PLAN_KEY, value: JSON.stringify(body) });
          if (!r.ok) throw new Error("hub /kv status " + r.status);
        } catch (e) {
          return json({ error: "hub_error", message: String(e) }, 500, CORS);
        }
        return json({ ok: true, month: body.month, ts: Date.now() }, 200, CORS);
      }

      // POST /planning_parsed : planning parsé par le collector (JSON {months, liste_active})
      // → clé vcc_planning_parsed (fusion par mois côté DO) pour le calcul serveur de l'audit.
      if (path === "/planning_parsed" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.months || typeof body.months !== "object" || !body.liste_active) return json({ error: "bad body" }, 400, CORS);
        try {
          const r = await hubPost(env, "/kv", { key: "vcc_planning_parsed", value: JSON.stringify({ months: body.months, liste_active: body.liste_active, ts: body.ts || Date.now() }) });
          if (!r.ok) throw new Error("hub /kv status " + r.status);
          const j = await r.json().catch(() => ({}));
          return json({ ok: true, month: body.month, merged_months: j.merged_months || null, ts: Date.now() }, 200, CORS);
        } catch (e) {
          return json({ error: "hub_error", message: String(e) }, 500, CORS);
        }
      }

      // GET /pull : commandes + ops en attente (consommées par le collector)
      // File principale = DO (mémoire + stockage DO, hors quota KV) ; KV = fallback
      // pour consommer les vieilles files écrites avant la migration.
      if (path === "/pull" && request.method === "GET") {
        let cmds = [], flash_ops = [], automation_cfg = null;
        try {
          const r = await hubFetch(env, "/drain");
          const hub = await r.json();
          cmds = Array.isArray(hub.cmds) ? hub.cmds : [];
          flash_ops = Array.isArray(hub.flash_ops) ? hub.flash_ops : [];
          automation_cfg = hub.automation_cfg || null;
        } catch (e) { /* DO indisponible : fallback KV */ }
        if (!cmds.length && !flash_ops.length) {
          const [kc, ko, automationRaw] = await Promise.all([
            kvTakeAll(env, CMDS_KEY),
            kvTakeAll(env, OPS_KEY),
            env.STATE_KV.get("vcc_automation_cfg"),
          ]);
          if (!cmds.length) cmds = kc;
          if (!flash_ops.length) flash_ops = ko;
          if (automation_cfg == null) {
            try { automation_cfg = JSON.parse(automationRaw || "null"); } catch (e) {}
          }
        }
        return json({ cmds, flash_ops, automation_cfg }, 200, CORS);
      }

      // POST /cmdresult : résultat d'une commande exécutée (stocké dans le DO,
      // lu par le dashboard via /action_batch/result)
      if (path === "/cmdresult" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.id) return json({ error: "bad body" }, 400, CORS);
        try {
          const r = await hubPost(env, "/result", { id: body.id, result: body.result || { ok: false } });
          if (!r.ok) throw new Error("hub /result status " + r.status);
        } catch (e) {
          return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
        }
        return json({ ok: true }, 200, CORS);
      }
    }

    // ─── Réglages du dashboard (publics, appliqués par le collector) ───

    // POST /automation : configuration d'automatisation
    if (path === "/automation" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "bad body" }, 400, CORS);
      try {
        const r = await hubPost(env, "/autocfg", body);
        if (!r.ok) throw new Error("hub /autocfg status " + r.status);
      } catch (e) {
        return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
      }
      // Copie KV de repli (lue par /pull quand le DO est indisponible) - elle
      // n'était jamais écrite : après une perte du storage DO, les réglages
      // d'automatisation revenaient aux défauts au lieu d'être durables.
      try { await env.STATE_KV.put("vcc_automation_cfg", JSON.stringify(body)); } catch (e) { /* repli KV indisponible */ }
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/manual : override manuel {comp, creneau_idx, field, value}
    if (path === "/flash_qs/manual" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.comp || b.creneau_idx === undefined || !b.field) return json({ error: "bad body" }, 400, CORS);
      await hubOp(env, { op: "set", comp: b.comp, creneau_idx: b.creneau_idx, field: b.field, value: b.value });
      return json({ ok: true }, 200, CORS);
    }

    // DELETE /flash_qs/manual : supprime un override {comp, creneau_idx, field?}
    if (path === "/flash_qs/manual" && request.method === "DELETE") {
      const b = await request.json().catch(() => ({}));
      await hubOp(env, { op: "clear", comp: b.comp, creneau_idx: b.creneau_idx, field: b.field || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /mail_manual : override manuel d'un cumul mail Case-SF {hour, field, value}
    if (path === "/mail_manual" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || b.hour === undefined || !b.field) return json({ error: "bad body" }, 400, CORS);
      await hubOp(env, { op: "mail_set", hour: b.hour, field: b.field, value: b.value });
      return json({ ok: true }, 200, CORS);
    }

    // DELETE /mail_manual : supprime un override mail {hour, field?}
    if (path === "/mail_manual" && request.method === "DELETE") {
      const b = await request.json().catch(() => ({}));
      await hubOp(env, { op: "mail_clear", hour: b.hour, field: b.field || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/clear_all_manual : efface toutes les saisies manuelles
    if (path === "/flash_qs/clear_all_manual" && request.method === "POST") {
      await hubOp(env, { op: "clear_all" });
      return json({ ok: true, cleared_count: 0 }, 200, CORS);
    }

    // POST /flash_qs/reset_all : RESET COMPLET - efface snapshots + cumuls + manuel + cache KV
    // Utilisé pour repartir à zéro quand les données d'hier persistent dans le dashboard
    if (path === "/flash_qs/reset_all" && request.method === "POST") {
      await hubOp(env, { op: "reset_all" });
      return json({ ok: true, message: "Reset complet transmis au collector" }, 200, CORS);
    }

    // POST /flash_qs/prev_capa : prévisions/capacitaire {previsions?, capacitaire?}
    if (path === "/flash_qs/prev_capa" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b) return json({ error: "bad body" }, 400, CORS);
      await hubOp(env, { op: "prev_capa", previsions: b.previsions || null, capacitaire: b.capacitaire || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/reload : recharge les prévisions depuis le fichier
    if (path === "/flash_qs/reload" && request.method === "POST") {
      await hubOp(env, { op: "reload" });
      return json({ ok: true }, 200, CORS);
    }

    // Tout le reste : assets statiques (le HTML)
    return env.ASSETS.fetch(request);
  },
};

function json(obj, status, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Transmet une requête au Durable Object StateHub (files cmd/op/résultats hors quota KV)
async function hubFetch(env, path, init) {
  return env.STATE_HUB.get(env.STATE_HUB.idFromName("hub")).fetch("https://hub" + path, init);
}

async function hubPost(env, path, item) {
  return hubFetch(env, path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item) });
}

// Op Flash QS → file du DO (lève si le DO échoue → 400/500 explicite côté dashboard)
async function hubOp(env, op) {
  const r = await hubPost(env, "/op", op);
  if (!r.ok) throw new Error("hub /op status " + r.status);
}

// Consomme une file KV. Pas d'écriture si vide (préservation du quota KV gratuit).
async function kvTakeAll(env, key) {
  let arr = [];
  try { arr = JSON.parse((await env.STATE_KV.get(key)) || "[]"); } catch (e) { arr = []; }
  if (!Array.isArray(arr)) arr = [];
  if (arr.length) { try { await env.STATE_KV.put(key, "[]"); } catch (e) { /* quota : les items ont été lus */ } }
  return arr;
}


// ═══ Durable Object StateHub : état live en mémoire + WebSocket (hibernation) ═══
// Le collector pousse (POST /push → mémoire), les dashboards reçoivent instantanément
// (WS "dash"), le collector est réveillé pour les commandes (WS "collector").
// SQLite du DO = stockage durable (100k lignes/jour gratuites) ; KV = lecture seule (repli migration).
function cumulClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function cumulParisDay() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
}

function cumulTimestamp(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function emptyFlashInternal(day, savedAt) {
  return {
    date: day || cumulParisDay(),
    saved_at: savedAt || new Date().toISOString(),
    last_snap_cre_idx: -1,
    current_cumuls: {},
    snapshots: {},
    manual: {},
  };
}

function normalizeLastSnapshot(internal) {
  let last = -1;
  for (const list of Object.values(internal.snapshots || {})) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && typeof list[i] === "object") last = Math.max(last, i);
    }
  }
  internal.last_snap_cre_idx = last;
  return internal;
}

function mailManualFromHist(hist) {
  const data = {};
  for (const [hour, bucket] of Object.entries((hist && hist.buckets) || {})) {
    if (!bucket || typeof bucket !== "object" || !Array.isArray(bucket.manual)) continue;
    for (const field of bucket.manual) {
      if (!['recu', 'trait'].includes(field) || bucket[field] == null) continue;
      data[hour] = data[hour] || {};
      data[hour][field] = Number(bucket[field]) || 0;
    }
  }
  return { day: String((hist && hist.day) || ""), data };
}

function mailHistWithManual(hist, manual) {
  const source = hist && typeof hist === "object" ? hist : { day: "", buckets: {} };
  const buckets = cumulClone(source.buckets || {});
  for (const bucket of Object.values(buckets)) {
    if (bucket && typeof bucket === "object") delete bucket.manual;
  }
  if (manual && manual.day === source.day && manual.data && typeof manual.data === "object") {
    for (const [hour, fields] of Object.entries(manual.data)) {
      if (!fields || typeof fields !== "object") continue;
      const bucket = buckets[hour] || { backlog: 0, recu: 0, trait: 0 };
      for (const field of ['recu', 'trait']) {
        if (fields[field] != null) bucket[field] = Number(fields[field]) || 0;
      }
      bucket.manual = Object.keys(fields).filter(field => ['recu', 'trait'].includes(field)).sort();
      buckets[hour] = bucket;
    }
  }
  return { day: String(source.day || ""), buckets };
}

export class StateHub {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.raw = null; this.restored = false; this.lastPersist = 0;
    // Timelines live : canal dédié (mémoire mise à jour à chaque push collector,
    // SQLite throttlée 60 s pour survivre à un redémarrage du DO).
    this.tlRaw = null; this.tlRestored = false; this.lastTlPersist = 0;
    // Un dashboard qui lit GET /timelines marque une demande : le collector la
    // découvre dans la réponse de son /push (sans requête supplémentaire) et
    // passe les fetch Vonage en back-to-back tant que la demande est vivante.
    this.tlNeededUntil = 0;
    this.tlWantDate = "";   // jour affiché par le dashboard (GET /tl_live?date=) - fetch à la demande
    // Garde anti-double-collector : si deux instances de collector.py poussent en
    // alternance, elles s'écrasent mutuellement (clignotement des données). Le DO
    // détecte deux instance_id distincts vivants et expose collector_conflict.
    this.collectorId = ""; this.collectorTs = 0;
    this.collectorSwitches = [];   // horodatages des bascules d'instance (fenêtre 120 s)
    // Files hors quota KV : commandes skills, ops Flash QS, config automation,
    // résultats de commandes. Persistées dans le stockage SQLite du DO.
    this.cmds = []; this.ops = []; this.autoCfg = null;
    this.results = new Map();
    // Historique mails Case-SF : copie durable du DO (fusionnée à chaque push,
    // survit aux redémarrages collector ET du DO).
    this.mailHist = null; this.mailHistRestored = false;
    this.flashQsInternal = null; this.flashQsInternalRestored = false;
    this.durableCache = new Map(); this.durableRestored = new Set();
    this.queuesRestored = false;
    // Table SQLite du DO : remplace TOUTES les écritures KV (état, planning,
    // archives Timelines). Limites gratuites : 100k lignes écrites/jour, 5 Go.
    this.sqlReady = false;
    try {
      this.state.blockConcurrencyWhile(() => {
        this.state.storage.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
        this.sqlReady = true;
      });
    } catch (e) { this.sqlReady = false; }
  }
  _ensureTable() {
    if (this.sqlReady) return true;
    try {
      this.state.storage.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
      this.sqlReady = true;
    } catch (e) { this.sqlReady = false; }
    return this.sqlReady;
  }
  _sqlSet(k, v) {
    this.state.storage.sql.exec(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
  _sqlGet(k) {
    const rows = this.state.storage.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray();
    return rows.length ? rows[0].v : null;
  }
  async _restore() {
    if (this.restored) return;
    this.restored = true;
    if (this.raw) return;
    try {
      if (this._ensureTable()) {
        const m = this._sqlGet("vcc_state_m");
        if (m) {
          const n = Math.min(8, (JSON.parse(m).n) || 1);
          let raw = "";
          for (let i = 0; i < n; i++) {
            const part = this._sqlGet("vcc_state_" + i);
            if (part == null) { raw = null; break; }
            raw += part;
          }
          if (raw) { this.raw = raw; return; }
        }
      }
    } catch (e) { /* SQL indisponible : fallback lecture KV ci-dessous */ }
    try { this.raw = await this.env.STATE_KV.get(KV_KEY, "text"); } catch (e) { this.raw = null; }
  }
  async _durableGet(key) {
    if (this.durableRestored.has(key)) return this.durableCache.get(key) ?? null;
    this.durableRestored.add(key);
    let value = null;
    try {
      const saved = await this.state.storage.get(key);
      if (saved != null) value = typeof saved === "string" ? JSON.parse(saved) : saved;
    } catch (e) {}
    if (value == null) {
      try {
        if (this._ensureTable()) {
          const raw = this._sqlGet(key);
          if (raw != null) value = JSON.parse(raw);
        }
      } catch (e) {}
    }
    this.durableCache.set(key, value);
    return value;
  }
  async _durableSet(key, value) {
    this.durableCache.set(key, value);
    this.durableRestored.add(key);
    try {
      await this.state.storage.put(key, value);
      return true;
    } catch (e) {}
    try {
      if (this._ensureTable()) this._sqlSet(key, JSON.stringify(value));
      return true;
    } catch (e) { return false; }
  }
  async _restoreFlashQsInternal() {
    if (this.flashQsInternalRestored) return this.flashQsInternal;
    this.flashQsInternalRestored = true;
    const saved = await this._durableGet("flash_qs_internal");
    if (saved && typeof saved === "object") this.flashQsInternal = normalizeLastSnapshot(saved);
    if (!this.flashQsInternal && this.raw) {
      try {
        const parsed = JSON.parse(this.raw);
        if (parsed.flash_qs_internal && typeof parsed.flash_qs_internal === "object") {
          this.flashQsInternal = normalizeLastSnapshot(parsed.flash_qs_internal);
          await this._durableSet("flash_qs_internal", this.flashQsInternal);
        }
      } catch (e) {}
    }
    return this.flashQsInternal;
  }
  async _restoreQueues() {
    if (this.queuesRestored) return;
    this.queuesRestored = true;
    try {
      const saved = await this.state.storage.get("queues");
      if (saved && typeof saved === "object") {
        this.cmds = Array.isArray(saved.cmds) ? saved.cmds : [];
        this.ops = Array.isArray(saved.ops) ? saved.ops : [];
        this.autoCfg = saved.autoCfg || null;
      }
    } catch (e) { /* stockage indisponible : files en mémoire seule */ }
  }
  async _saveQueues() {
    try {
      await this.state.storage.put("queues", { cmds: this.cmds, ops: this.ops, autoCfg: this.autoCfg });
    } catch (e) { /* toléré : la mémoire du DO suffit si le storage échoue */ }
  }
  async _restoreTl() {
    if (this.tlRestored) return;
    this.tlRestored = true;
    try {
      if (!this._ensureTable()) return;
      const m = this._sqlGet("vcc_tl_m");
      if (!m) return;
      const n = Math.min(8, (JSON.parse(m).n) || 0);
      let raw = "";
      for (let i = 0; i < n; i++) {
        const part = this._sqlGet("vcc_tl_" + i);
        if (part == null) return;
        raw += part;
      }
      if (raw) {
        try {
          const p = JSON.parse(raw);
          if (p && Array.isArray(p.agents) && p.agents.length) this.tlRaw = raw;
        } catch (e) { /* version illisible : ignorée */ }
      }
    } catch (e) { /* SQL indisponible : mémoire seule */ }
  }
  async _persistTl(raw) {
    try {
      if (!this._ensureTable()) return;
      const CHUNK = 4 * 1024 * 1024;
      const n = Math.max(1, Math.ceil(raw.length / CHUNK));
      const prevM = this._sqlGet("vcc_tl_m");
      let prevN = 0;
      if (prevM) { try { prevN = (JSON.parse(prevM).n) || 0; } catch (e) {} }
      this._sqlSet("vcc_tl_m", JSON.stringify({ n }));
      for (let i = 0; i < n; i++) this._sqlSet("vcc_tl_" + i, raw.slice(i * CHUNK, (i + 1) * CHUNK));
      for (let i = n; i < prevN; i++) this.state.storage.sql.exec("DELETE FROM kv WHERE k = ?", "vcc_tl_" + i);
    } catch (e) { /* retenter au prochain push */ }
  }
  _wakeCollector() {
    for (const ws of this.state.getWebSockets("collector")) { try { ws.send('{"type":"wake"}'); } catch (e) {} }
  }
  async _persist(raw) {
    const now = Date.now();
    if (now - this.lastPersist < 85000) return;
    this.lastPersist = now;
    try {
      if (!this._ensureTable()) return;
      const CHUNK = 4 * 1024 * 1024;
      const n = Math.max(1, Math.ceil(raw.length / CHUNK));
      const prevM = this._sqlGet("vcc_state_m");
      let prevN = 0;
      if (prevM) { try { prevN = (JSON.parse(prevM).n) || 0; } catch (e) {} }
      this._sqlSet("vcc_state_m", JSON.stringify({ n }));
      for (let i = 0; i < n; i++) this._sqlSet("vcc_state_" + i, raw.slice(i * CHUNK, (i + 1) * CHUNK));
      for (let i = n; i < prevN; i++) this.state.storage.sql.exec("DELETE FROM kv WHERE k = ?", "vcc_state_" + i);
    } catch (e) { /* retenter au prochain push */ }
  }
  _broadcast(raw) {
    // 🔥 Les dashboards reçoivent l'état ; le collector n'est réveillé QUE par
    // /notify (commande/op écrite) - pas à chaque push, sinon /pull tourne à 2 s.
    for (const ws of this.state.getWebSockets("dash")) { try { ws.send(raw); } catch (e) {} }
  }
  /* ── Historique mails Case-SF : stocké durablement dans le DO ──
     Le collector garde son historique en mémoire : un redémarrage repart avec un
     historique tronqué (seul le créneau courant). Le DO fusionne alors chaque
     push avec sa copie durable (max des cumuls par créneau, backlog = dernier
     vu, overrides manuels = valeur entrante) et réinjecte l'historique complet
     dans l'état diffusé : les créneaux déjà comptés ne sont jamais perdus. */
  async _restoreMailHist() {
    if (this.mailHistRestored) return this.mailHist;
    this.mailHistRestored = true;
    const saved = await this._durableGet("mail_hist");
    if (saved && typeof saved === "object" && saved.buckets) this.mailHist = saved;
    if (!this.mailHist && this.raw) {
      try {
        const parsed = JSON.parse(this.raw);
        const candidate = parsed.mail_hist_raw || parsed.mail_hist;
        if (candidate && typeof candidate === "object" && candidate.buckets) {
          this.mailHist = candidate;
          await this._durableSet("mail_hist", this.mailHist);
        }
      } catch (e) {}
    }
    if (this.mailHist) {
      const legacyManual = mailManualFromHist(this.mailHist);
      if (Object.keys(legacyManual.data).length) {
        const existing = await this._durableGet("mail_manual");
        if (!existing || existing.day !== legacyManual.day) await this._durableSet("mail_manual", legacyManual);
        const clean = cumulClone(this.mailHist);
        for (const bucket of Object.values(clean.buckets || {})) {
          if (bucket && typeof bucket === "object") delete bucket.manual;
        }
        this.mailHist = clean;
        await this._durableSet("mail_hist", clean);
      }
    }
    return this.mailHist;
  }
  async _mergeFlashQsInternal(incoming) {
    if (!incoming || typeof incoming !== "object") return await this._restoreFlashQsInternal();
    const current = await this._restoreFlashQsInternal();
    const reset = await this._durableGet("flash_qs_reset");
    const incomingDay = String(incoming.date || "");
    const incomingTime = cumulTimestamp(incoming.saved_at);
    if (reset?.day && (!incomingDay || incomingDay === reset.day)) {
      if (incoming.reset_token !== reset.token) return current || emptyFlashInternal(reset.day, reset.at);
      if (reset.pending) await this._durableSet("flash_qs_reset", { ...reset, pending: false });
    }
    if (current?.date && incomingDay && incomingDay < current.date) return current;
    let merged;
    if (!current || !current.date || (incomingDay && incomingDay !== current.date)) {
      merged = cumulClone(incoming);
    } else {
      merged = cumulClone(current);
      const snapshots = cumulClone(current.snapshots || {});
      const comps = new Set([...Object.keys(current.snapshots || {}), ...Object.keys(incoming.snapshots || {})]);
      for (const comp of comps) {
        const oldList = (current.snapshots || {})[comp] || [];
        const newList = (incoming.snapshots || {})[comp] || [];
        const list = Array.from({ length: Math.max(oldList.length, newList.length) }, (_, i) => cumulClone(oldList[i] || null));
        for (let i = 0; i < list.length; i++) {
          const oldSnap = oldList[i], newSnap = newList[i];
          if (!oldSnap && newSnap) list[i] = cumulClone(newSnap);
          else if (oldSnap && newSnap) {
            const oldTime = cumulTimestamp(oldSnap.ts), newTime = cumulTimestamp(newSnap.ts);
            if (newTime && (!oldTime || newTime < oldTime)) list[i] = cumulClone(newSnap);
          }
        }
        snapshots[comp] = list;
      }
      merged.snapshots = snapshots;
      const currentCumuls = cumulClone(current.current_cumuls || {});
      for (const [comp, incomingCum] of Object.entries(incoming.current_cumuls || {})) {
        if (!incomingCum || typeof incomingCum !== "object") continue;
        const old = currentCumuls[comp] || {};
        const out = Object.assign({}, old);
        for (const field of ["offered", "answered", "answered_lt60"]) {
          out[field] = Math.max(Number(old[field]) || 0, Number(incomingCum[field]) || 0);
        }
        for (const field of ["sla", "dmt_actual"]) {
          if (incomingCum[field] != null && (incomingTime >= cumulTimestamp(current.saved_at) || old[field] == null)) out[field] = incomingCum[field];
        }
        currentCumuls[comp] = out;
      }
      merged.current_cumuls = currentCumuls;
      merged.saved_at = incomingTime >= cumulTimestamp(current.saved_at) ? incoming.saved_at : current.saved_at;
      merged.date = incomingDay || current.date;
    }
    normalizeLastSnapshot(merged);
    if (!merged.date) merged.date = cumulParisDay();
    if (!merged.saved_at) merged.saved_at = new Date().toISOString();
    let manual = await this._durableGet("flash_qs_manual");
    if (!manual || manual.day !== merged.date) {
      const incomingHasManual = incoming.manual && typeof incoming.manual === "object" && Object.keys(incoming.manual).length > 0;
      const currentHasManual = current?.date === merged.date && current.manual && typeof current.manual === "object" && Object.keys(current.manual).length > 0;
      const source = incomingHasManual ? incoming.manual : currentHasManual ? current.manual : (incoming.manual || {});
      manual = { day: merged.date, data: cumulClone(source) };
      await this._durableSet("flash_qs_manual", manual);
    }
    merged.manual = cumulClone(manual.data || {});
    await this._durableSet("flash_qs_internal", merged);
    this.flashQsInternal = merged;
    return merged;
  }
  async _mergeMailHist(mh, manualPayload = null) {
    const incoming = mh && typeof mh === "object" ? mh : {};
    const incomingDay = String(incoming.day || "");
    const manualDay = String(manualPayload?.day || "");
    const incomingBuckets = incoming.buckets && typeof incoming.buckets === "object" ? incoming.buckets : {};
    const cur = await this._restoreMailHist();
    const rollover = manualDay && manualDay !== incomingDay && manualDay > (incomingDay || cur?.day || "");
    const day = rollover ? manualDay : (incomingDay || manualDay || cur?.day || cumulParisDay());
    const buckets = rollover ? {} : incomingBuckets;
    if (cur?.day && day && day < cur.day) {
      const manual = await this._durableGet("mail_manual");
      const display = mailHistWithManual(cur, manual?.day === cur.day ? manual : null);
      mh.day = display.day; mh.buckets = display.buckets; mh.mail_hist_raw = cumulClone(cur);
      if (manual) mh.mail_manual = cumulClone(manual);
      return manual;
    }
    let raw;
    if (!cur || !cur.day || (day && day !== cur.day)) {
      raw = { day, buckets: {} };
      for (const [hour, bucket] of Object.entries(buckets)) {
        if (!bucket || typeof bucket !== "object") continue;
        raw.buckets[hour] = cumulClone(bucket);
        delete raw.buckets[hour].manual;
      }
    } else {
      raw = cumulClone(cur);
      raw.day = day;
      for (const [hour, bucket] of Object.entries(buckets)) {
        if (!bucket || typeof bucket !== "object") continue;
        const prev = raw.buckets[hour] || {};
        const out = Object.assign({}, prev);
        out.backlog = bucket.backlog != null ? bucket.backlog : (prev.backlog || 0);
        const manualFields = new Set(Array.isArray(bucket.manual) ? bucket.manual : []);
        for (const field of ["recu", "trait"]) {
          if (manualFields.has(field) && prev[field] != null) out[field] = prev[field];
          else out[field] = Math.max(Number(prev[field]) || 0, Number(bucket[field]) || 0);
        }
        delete out.manual;
        raw.buckets[hour] = out;
      }
    }
    let manual = await this._durableGet("mail_manual");
    if (!manual || manual.day !== raw.day) {
      let data = {};
      if (manualPayload && manualPayload.day === raw.day && manualPayload.data && typeof manualPayload.data === "object") {
        data = cumulClone(manualPayload.data);
      } else {
        data = mailManualFromHist({ day: raw.day, buckets }).data;
        if (!Object.keys(data).length && cur?.day === raw.day) data = mailManualFromHist(cur).data;
      }
      manual = { day: raw.day, data };
      await this._durableSet("mail_manual", manual);
    }
    this.mailHist = raw;
    await this._durableSet("mail_hist", raw);
    const display = mailHistWithManual(raw, manual.day === raw.day ? manual : null);
    mh.day = display.day; mh.buckets = display.buckets; mh.mail_hist_raw = cumulClone(raw);
    mh.mail_manual = cumulClone(manual);
    return manual;
  }
  async _applyDurableOp(item) {
    if (!item || typeof item !== "object") return false;
    if (["set", "clear", "clear_all", "reset_all"].includes(item.op)) {
      const internal = await this._restoreFlashQsInternal();
      const day = cumulParisDay();
      if (item.op === "reset_all") {
        const now = new Date().toISOString();
        const token = crypto.randomUUID();
        const empty = emptyFlashInternal(day, now);
        item.reset_token = token;
        await this._durableSet("flash_qs_internal", empty);
        await this._durableSet("flash_qs_manual", { day, data: {} });
        await this._durableSet("flash_qs_reset", { day, at: now, token, pending: true });
        this.flashQsInternal = empty;
        return true;
      }
      let manual = await this._durableGet("flash_qs_manual");
      if (!manual || manual.day !== day) {
        const source = internal?.date === day && internal.manual ? internal.manual : {};
        manual = { day, data: cumulClone(source) };
      }
      let data = manual.data && typeof manual.data === "object" ? manual.data : {};
      if (item.op === "set") {
        const idx = Number(item.creneau_idx), value = Number(item.value);
        if (!item.comp || !Number.isInteger(idx) || idx < 0 || !["offered", "answered", "answered_lt60"].includes(item.field) || !Number.isFinite(value) || value < 0) return false;
        data[item.comp] = data[item.comp] || {};
        data[item.comp][String(idx)] = data[item.comp][String(idx)] || {};
        data[item.comp][String(idx)][item.field] = value;
      } else if (item.op === "clear") {
        if (!item.comp || !Number.isInteger(Number(item.creneau_idx))) return false;
        const idx = String(Number(item.creneau_idx));
        if (data[item.comp]) {
          if (item.field) {
            if (!["offered", "answered", "answered_lt60"].includes(item.field)) return false;
            delete data[item.comp][idx]?.[item.field];
            if (!Object.keys(data[item.comp][idx] || {}).length) delete data[item.comp][idx];
          } else delete data[item.comp][idx];
          if (!Object.keys(data[item.comp]).length) delete data[item.comp];
        }
      } else if (item.op === "clear_all") data = {};
      manual.data = data;
      await this._durableSet("flash_qs_manual", manual);
      const base = internal?.date === day ? internal : emptyFlashInternal(day, new Date().toISOString());
      base.date = day; base.manual = cumulClone(data); base.saved_at = new Date().toISOString();
      await this._durableSet("flash_qs_internal", base);
      this.flashQsInternal = base;
      return true;
    }
    if (item.op === "mail_set" || item.op === "mail_clear") {
      let hist = await this._restoreMailHist();
      const day = cumulParisDay();
      if (!hist || hist.day !== day) {
        hist = { day, buckets: {} };
        this.mailHist = hist;
        await this._durableSet("mail_hist", hist);
      }
      let manual = await this._durableGet("mail_manual");
      if (!manual || manual.day !== day) {
        const source = hist?.day === day ? mailManualFromHist(hist).data : {};
        manual = { day, data: cumulClone(source) };
      }
      const data = manual.data && typeof manual.data === "object" ? manual.data : {};
      const hour = Number(item.hour);
      if (!Number.isInteger(hour) || hour < 8 || hour >= 21) return false;
      if (item.op === "mail_set") {
        const value = Number(item.value);
        if (!["recu", "trait"].includes(item.field) || !Number.isFinite(value) || value < 0) return false;
        data[hour] = data[hour] || {};
        data[hour][item.field] = value;
      } else {
        if (item.field && !["recu", "trait"].includes(item.field)) return false;
        if (data[hour]) {
          if (item.field) {
            delete data[hour][item.field];
            if (!Object.keys(data[hour]).length) delete data[hour];
          } else delete data[hour];
        }
      }
      manual.data = data;
      await this._durableSet("mail_manual", manual);
      return true;
    }
    return true;
  }
  async _withDurableCumul(raw) {
    let obj = {};
    if (raw) {
      try { obj = JSON.parse(raw); } catch (e) { return raw; }
    }
    const internal = await this._restoreFlashQsInternal();
    const manual = await this._durableGet("flash_qs_manual");
    const hist = await this._restoreMailHist();
    const mailManual = await this._durableGet("mail_manual");
    const reset = await this._durableGet("flash_qs_reset");
    if (internal) {
      obj.flash_qs_internal = cumulClone(internal);
      if (manual?.day === obj.flash_qs_internal.date) obj.flash_qs_internal.manual = cumulClone(manual.data || {});
    }
    if (manual) obj.flash_qs_manual = cumulClone(manual);
    if (hist) {
      obj.mail_hist_raw = cumulClone(hist);
      obj.mail_hist = mailHistWithManual(hist, mailManual?.day === hist.day ? mailManual : null);
    }
    if (mailManual) obj.mail_manual = cumulClone(mailManual);
    if (reset) obj.flash_qs_reset = cumulClone(reset);
    return JSON.stringify(obj);
  }
  _broadcastAudit(raw) {
    // Canal dédié module Audit : uniquement les WS ouverts avec ?channel=audit
    // (tag "audit", sans le tag "dash" → jamais d'état complet poussé dessus).
    for (const ws of this.state.getWebSockets("audit")) { try { ws.send(raw); } catch (e) {} }
  }
  async fetch(request) {
    const url = new URL(request.url);
    await this._restore();
    if (url.pathname === "/push" && request.method === "POST") {
      let raw = await request.text();
      let conflict = false;
      if (raw && raw.length > 2) {
        let peek = null;
        try { peek = JSON.parse(raw); } catch (e) { /* payload non JSON : ignoré */ }
        if (peek) {
          if (peek.instance_id && typeof peek.instance_id === "string") {
            const now = Date.now();
            while (this.collectorSwitches.length && now - this.collectorSwitches[0] > 120000) this.collectorSwitches.shift();
            if (peek.instance_id === this.collectorId) {
              this.collectorTs = now;
            } else {
              if (this.collectorId) this.collectorSwitches.push(now);   // "" → id = premier collector, pas une bascule
              this.collectorId = peek.instance_id;
              this.collectorTs = now;
            }
            /* Une bascule = simple redémarrage ; deux bascules en 120 s = deux
               collectors qui alternent (clignotement des données côté dashboards). */
            conflict = this.collectorSwitches.length >= 2;
          }
          let durableMerge = false;
          if (peek.flash_qs_internal && typeof peek.flash_qs_internal === "object") {
            try {
              const merged = await this._mergeFlashQsInternal(peek.flash_qs_internal);
              if (merged) { peek.flash_qs_internal = merged; durableMerge = true; }
            } catch (e) {}
          }
          if ((peek.mail_hist && typeof peek.mail_hist === "object") || peek.mail_manual) {
            try {
              const mail = peek.mail_hist && typeof peek.mail_hist === "object" ? peek.mail_hist : {};
              await this._mergeMailHist(mail, peek.mail_manual || null);
              peek.mail_hist = mail;
              durableMerge = true;
            } catch (e) {}
          }
          if (durableMerge) raw = JSON.stringify(peek);
        }
        this.raw = raw;
        // Push partiel (état agents rapide, X-Partial: 1) : diffusé mais PAS persisté -
        // la sauvegarde SQLite doit rester un push complet (flash_qs_internal inclus).
        if (request.headers.get("X-Partial") !== "1") {
          try { this.state.waitUntil(this._persist(raw)); } catch (e) { await this._persist(raw); }
        }
        this._broadcast(raw);
      }
      return json({ ok: true, ts: Date.now(), collector_conflict: conflict, tl_needed: Date.now() < this.tlNeededUntil, tl_want: Date.now() < this.tlNeededUntil ? (this.tlWantDate || "") : "" }, 200, CORS);
    }
    if (url.pathname === "/state" || url.pathname === "/cumul_state") {
      let body = await this._withDurableCumul(this.raw);
      if (!this.raw && body === "{}") return json({ connected: false, stale: true, error: "no_state" }, 503, CORS);
      const now = Date.now();
      while (this.collectorSwitches.length && now - this.collectorSwitches[0] > 120000) this.collectorSwitches.shift();
      if (this.collectorSwitches.length >= 2) {
        try { const o = JSON.parse(body); o.collector_conflict = true; body = JSON.stringify(o); } catch (e) {}
      }
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
      });
    }
    if (url.pathname === "/notify") {
      this._wakeCollector();
      return json({ ok: true }, 200, CORS);
    }
    // ─── Files hors quota KV (commandes skills, ops Flash QS, automation) ───
    if (url.pathname === "/cmd" && request.method === "POST") {
      const item = await request.json().catch(() => null);
      const isSkills = item && item.agent && Array.isArray(item.changes);
      const isPresence = item && item.kind === "presence" && item.agent && (item.presenceId || item.presenceName);
      if (!isSkills && !isPresence) return json({ error: "bad body" }, 400, CORS);
      await this._restoreQueues();
      this.cmds.push(item);
      if (this.cmds.length > 50) this.cmds = this.cmds.slice(-50);
      await this._saveQueues();
      this._wakeCollector();
      return json({ ok: true, queued: this.cmds.length }, 200, CORS);
    }
    if (url.pathname === "/op" && request.method === "POST") {
      const item = await request.json().catch(() => null);
      if (!item || !item.op) return json({ error: "bad body" }, 400, CORS);
      if (!await this._applyDurableOp(item)) return json({ error: "invalid_operation" }, 400, CORS);
      await this._restoreQueues();
      this.ops.push(item);
      if (this.ops.length > 100) this.ops = this.ops.slice(-100);
      await this._saveQueues();
      const enriched = await this._withDurableCumul(this.raw);
      if (enriched !== "{}") this._broadcast(enriched);
      this._wakeCollector();
      return json({ ok: true, queued: this.ops.length }, 200, CORS);
    }
    if (url.pathname === "/autocfg" && request.method === "POST") {
      const cfg = await request.json().catch(() => null);
      if (!cfg || typeof cfg !== "object") return json({ error: "bad body" }, 400, CORS);
      await this._restoreQueues();
      this.autoCfg = cfg;
      await this._saveQueues();
      this._wakeCollector();
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/drain" && request.method === "GET") {
      await this._restoreQueues();
      const out = { cmds: this.cmds, flash_ops: this.ops, automation_cfg: this.autoCfg };
      this.cmds = []; this.ops = [];
      await this._saveQueues();
      return json(out, 200, CORS);
    }
    // ─── Stockage SQLite du DO (remplace les écritures KV) ───
    // POST /kv {key, value} - clés autorisées : vcc_planning, vcc_planning_parsed, tl_arch:<date>
    if (url.pathname === "/kv" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.key || typeof b.value !== "string") return json({ error: "bad body" }, 400, CORS);
      if (!/^(vcc_planning|vcc_planning_parsed|tl_arch:\d{4}-\d{2}-\d{2})/.test(b.key)) return json({ error: "bad key" }, 400, CORS);
      if (b.value.length > 7 * 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      if (b.key === "vcc_planning_parsed") {
        // Fusion par mois : un push ne remplace que son mois (jamais les autres)
        try {
          const inc = JSON.parse(b.value);
          if (inc && inc.months && inc.liste_active) {
            let prev = {};
            try { const m = this._sqlGet("vcc_planning_parsed"); if (m) prev = JSON.parse(m) || {}; } catch (e) { prev = {}; }
            const months = Object.assign({}, (prev && prev.months) || {}, inc.months);
            const merged = { months, liste_active: inc.liste_active, ts: inc.ts || Date.now() };
            if (JSON.stringify(merged).length > 7 * 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
            this._sqlSet(b.key, JSON.stringify(merged));
            return json({ ok: true, merged_months: Object.keys(months) }, 200, CORS);
          }
        } catch (e) { /* payload non fusionnable : stocké tel quel */ }
      }
      this._sqlSet(b.key, b.value);
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/kv" && request.method === "GET") {
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const v = this._sqlGet(url.searchParams.get("key") || "");
      if (v == null) return json({ error: "not_found" }, 404, CORS);
      return new Response(v, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    // POST /arch {date, agents} : archive Timelines d'une journée (1 ligne par agent)
    if (url.pathname === "/arch" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !Array.isArray(b.agents)) return json({ error: "bad body" }, 400, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      for (const a of b.agents) {
        const aid = String((a && a.agentId) || "").slice(0, 64);
        if (!aid) continue;
        const v = JSON.stringify(a);
        if (v.length > 7 * 1024 * 1024) continue;
        this._sqlSet("tl_arch:" + b.date + ":" + aid, v);
      }
      let dates = [];
      const m = this._sqlGet("tl_arch_dates");
      if (m) { try { dates = JSON.parse(m) || []; } catch (e) {} }
      if (!dates.includes(b.date)) {
        dates.push(b.date); dates.sort();
        this._sqlSet("tl_arch_dates", JSON.stringify(dates));
      }
      return json({ ok: true }, 200, CORS);
    }
    // ─── Archives quotidiennes Flash QS / Perf (export multi-dates) ───
    // POST /dayarch {kind, date, data} - upsert (le collector réécrit la journée en cours)
    if (url.pathname === "/dayarch" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !["flash", "perf"].includes(b.kind || "") || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "")) return json({ error: "bad body" }, 400, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const v = JSON.stringify(b.data || {});
      if (v.length > 7 * 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      this._sqlSet(b.kind + "_arch:" + b.date, v);
      let dates = [];
      const m = this._sqlGet("dayarch_dates");
      if (m) { try { dates = JSON.parse(m) || []; } catch (e) {} }
      if (!dates.includes(b.date)) {
        dates.push(b.date); dates.sort();
        this._sqlSet("dayarch_dates", JSON.stringify(dates));
      }
      return json({ ok: true }, 200, CORS);
    }
    // GET /dayarch?kind=flash&dates=a,b : {days: {date: data}}
    if (url.pathname === "/dayarch" && request.method === "GET") {
      const kind = new URL(request.url).searchParams.get("kind") || "";
      if (!["flash", "perf"].includes(kind)) return json({ error: "bad_kind" }, 400, CORS);
      const dates = (new URL(request.url).searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 10);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const days = {};
      for (const d of dates) {
        const v = this._sqlGet(kind + "_arch:" + d);
        if (v) { try { days[d] = JSON.parse(v); } catch (e) {} }
      }
      return json({ days }, 200, CORS);
    }
    if (url.pathname === "/arch_dates" && request.method === "GET") {
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const m = this._sqlGet("tl_arch_dates");
      let dates = [];
      if (m) { try { dates = JSON.parse(m) || []; } catch (e) {} }
      return json({ dates }, 200, CORS);
    }
    // GET /arch?dates=a,b : archives Timelines réassemblées {days: {date: {date, agents}}}
    if (url.pathname === "/arch" && request.method === "GET") {
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 31);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const days = {};
      for (const d of dates) {
        const rows = this.state.storage.sql.exec("SELECT v FROM kv WHERE k LIKE ?", "tl_arch:" + d + ":%").toArray();
        if (rows.length) {
          const agents = [];
          for (const r of rows) { try { agents.push(JSON.parse(r.v)); } catch (e) {} }
          days[d] = { date: d, agents };
        }
      }
      return json({ days }, 200, CORS);
    }
    // ─── Timelines live : POST (collector) met la mémoire à jour à chaque push ───
    if (url.pathname === "/tl_live" && request.method === "POST") {
      const raw = await request.text();
      if (raw && raw.length > 2) {
        let ok = true;
        try { const p = JSON.parse(raw); if (!p || !Array.isArray(p.agents) || !p.agents.length) ok = false; }
        catch (e) { ok = false; }
        if (ok) {
          this.tlRaw = raw;
          const now = Date.now();
          if (now - this.lastTlPersist >= 60000) {
            this.lastTlPersist = now;
            try { this.state.waitUntil(this._persistTl(raw)); } catch (e) { await this._persistTl(raw); }
          }
        }
      }
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/tl_live" && request.method === "GET") {
      this.tlNeededUntil = Date.now() + 10000;   // demande vivante 10 s après le dernier poll dashboard
      const wantDate = url.searchParams.get("date") || "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(wantDate)) this.tlWantDate = wantDate;   // jour affiché par le dashboard : le collector fetch à la demande
      if (!this.tlRaw) await this._restoreTl();
      if (!this.tlRaw) return json({ error: "no_timelines" }, 404, CORS);
      return new Response(this.tlRaw, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    // ─── Module Audit : état des checklists (SQLite audit:<date>, TTL 7 j) ───
    // POST /audit_set : stockage + purge > 7 j + broadcast AUDIT_UPDATED aux WS "audit".
    if (url.pathname === "/audit_set" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !b.state || typeof b.state !== "object") return json({ error: "bad body" }, 400, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const v = JSON.stringify(b);
      if (v.length > 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      this._sqlSet("audit:" + b.date, v);
      const now = Date.now();
      let idx = [];
      const m = this._sqlGet("audit_dates");
      if (m) { try { idx = JSON.parse(m) || []; } catch (e) { idx = []; } }
      const rec = idx.find(x => x && x.date === b.date);
      if (rec) rec.ts = now; else idx.push({ date: b.date, ts: now });
      const lim = now - AUDIT_TTL_MS;
      const keep = [];
      for (const x of idx) {
        if ((x.ts || 0) < lim) { try { this.state.storage.sql.exec("DELETE FROM kv WHERE k = ?", "audit:" + x.date); } catch (e) { /* purge retentée à la prochaine écriture */ } }
        else keep.push(x);
      }
      this._sqlSet("audit_dates", JSON.stringify(keep));
      this._broadcastAudit(JSON.stringify({ type: "AUDIT_UPDATED", date: b.date, rev: b.rev || now, ts: now, state: b.state }));
      return json({ ok: true }, 200, CORS);
    }
    // GET /audit_get?date= : lecture de l'état Audit d'un jour (404 si absent ou expiré)
    if (url.pathname === "/audit_get" && request.method === "GET") {
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const d = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      const v = this._sqlGet("audit:" + d);
      if (!v) return json({ error: "not_found" }, 404, CORS);
      try {
        const p = JSON.parse(v);
        if (p && p.ts && Date.now() - p.ts > AUDIT_TTL_MS) return json({ error: "expired" }, 404, CORS);
      } catch (e) { /* version illisible : renvoyée telle quelle */ }
      return new Response(v, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    // ─── Résultats de commandes (éphémères, mémoire du DO) ───
    if (url.pathname === "/result" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.id) return json({ error: "bad body" }, 400, CORS);
      const now = Date.now();
      for (const [k, v] of this.results) { if (now - v.ts > 120000) this.results.delete(k); }
      this.results.set(String(b.id), { result: b.result || { ok: false }, ts: now });
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/result" && request.method === "GET") {
      const entry = this.results.get(url.searchParams.get("id") || "");
      if (!entry) return json({ status: "waiting" }, 200, CORS);
      this.results.delete(String(url.searchParams.get("id")));
      return json({ status: "done", result: entry.result }, 200, CORS);
    }
    if (url.pathname === "/ws" || url.pathname === "/state/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "expected_websocket" }, 426, CORS);
      const pair = new WebSocketPair();
      const role = url.searchParams.get("role") === "collector" ? "collector" : "dash";
      // Canal optionnel "audit" (module Audit) : tag dédié, aucune diffusion de
      // l'état complet - les clients existants (sans channel) ne changent pas.
      const channel = url.searchParams.get("channel") === "audit" ? "audit" : null;
      this.state.acceptWebSocket(pair[1], channel ? ["audit"] : [role]);
      if (role === "dash" && !channel) {
        const initial = await this._withDurableCumul(this.raw);
        if (initial !== "{}") { try { pair[1].send(initial); } catch (e) {} }
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return json({ error: "not_found" }, 404, CORS);
  }
  webSocketClose(ws) { try { ws.close(1000, "closed"); } catch (e) {} }
  webSocketError(ws) { try { ws.close(1011, "error"); } catch (e) {} }
}
