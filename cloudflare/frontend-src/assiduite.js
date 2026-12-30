/* ═══════════════════════════════════════════════════════════════════════
   CHECK ASSIDUITÉ - planning (Horaire Agent) × effectif (Profil Agent) × Timelines Vonage
   - Lit les 2 fichiers xlsx (racine GitHub ou import manuel), clé mensuelle MMYYYY
   - Reproduit la logique des requêtes Power Query de l'utilisateur
   - Compare l'heure de 1ère connexion (timelines du jour) à l'heure de début planifiée
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
'use strict';

/* ───────────────────────── 1. MAPPING DES TAGS ABSENCES ───────────────────────── */
const FLASH_ABS_TAG_MAPPING = {
  "training": { obs: "FIM", com: "FC" },
  "training i": { obs: "FIM", com: "FC" },
  "training 1": { obs: "FIM", com: "FC" },
  "initiative training": { obs: "FIM", com: "FC" },
  "initiative training 1": { obs: "FIM", com: "FC" },
  "libre": { obs: "DO", com: "DO" },
  "open time": { obs: "PROD", com: "PROD" },
  "email online": { obs: "PROD", com: "PROD" },
  "conge paye": { obs: "CONGE", com: "PLANIFIE" },
  "recherche emploi demission": { obs: "DO", com: "DEMISSIONNAIRE" },
  "demission": { obs: "DEMISSION", com: "DEMISSION" },
  "retard": { obs: "RE", com: "RE" },
  "no call/no show": { obs: "NON PRESENTE", com: "NON PRESENTE" },
  "depart anticipe autorise": { obs: "DA", com: "AUTORISE" },
  "maladie": { obs: "ABS JUST", com: "MALADIE" },
  "retard navette": { obs: "RE", com: "NAVETTE" },
  "extra hours": { obs: "PROD", com: "HEURE SUP" },
  "consultation medicale": { obs: "CONSULTATION MEDICALE", com: "CONSULTATION MEDICALE" },
  "conge enfant malade remunere": { obs: "CONGE", com: "ENFANT MALADE" },
  "absence justifiee": { obs: "ABS", com: "JUSTIFIE" },
  "conge allaitement": { obs: "CONGE", com: "ALLAITEMENT" },
  "absence remuneree": { obs: "ABS", com: "JUSTIFIE" },
  "conge sans solde": { obs: "CONGE", com: "SANS SOLDE" },
  "unscheduled": { obs: "NON PLANIFIE", com: "NON PLANIFIE" },
  "jour ferie": { obs: "FERIE", com: "PLANIFIE" },
  "back office 1": { obs: "PROD", com: "PROD" },
  "coaching 1:1": { obs: "PROD", com: "PROD" },
  "voice 1": { obs: "PROD", com: "PROD" },
  "email 3": { obs: "PROD", com: "PROD" },
  "conge maternite": { obs: "CONGE", com: "MATERNITE" },
  "conge exceptionnel remunere": { obs: "CONGE", com: "EXCEPTIONNEL" },
  "conge pour demenagement": { obs: "CONGE", com: "DEMENAGEMENT" },
  "conge proche aidant remunere": { obs: "CONGE", com: "PROCHE AIDANT" },
  "conge rentree scolaire": { obs: "CONGE", com: "RENTRE SCOLAIRE" },
  "voice 2": { obs: "PROD", com: "PROD" },
  "voice 3": { obs: "PROD", com: "PROD" },
  "voice 4": { obs: "PROD", com: "PROD" },
  "voice 5": { obs: "PROD", com: "PROD" },
  "voice 6": { obs: "PROD", com: "PROD" },
  "voice 9": { obs: "PROD", com: "PROD" },
  "voice 10": { obs: "PROD", com: "PROD" },
  "voice 11": { obs: "PROD", com: "PROD" },
  "voice 12": { obs: "PROD", com: "PROD" },
  "voice 13": { obs: "PROD", com: "PROD" },
  "voice 14": { obs: "PROD", com: "PROD" },
  "assistance": { obs: "PROD", com: "PROD" },
  "back office": { obs: "PROD", com: "PROD" },
  "depart anticipe non autorise": { obs: "DA", com: "NON AUTORISE" },
  "chat online": { obs: "PROD", com: "PROD" },
  "chat 1": { obs: "PROD", com: "PROD" },
  "email 1": { obs: "PROD", com: "PROD" },
  "wfo": { obs: "PROD", com: "PROD" },
  "recuperation": { obs: "RECUP", com: "RECUP" },
  "abandon de poste": { obs: "AP", com: "AP" },
  "form. initiale": { obs: "FIM", com: "FIM/FC" },
  "form initiale": { obs: "FIM", com: "FIM/FC" },
  "break": { obs: "PROD", com: "PROD" },
  "conge deces": { obs: "CONGE", com: "DECES" },
  "med w/o": { obs: "VISITE MEDICALE", com: "VISITE MEDICALE" },
  "retard non justifie": { obs: "RE", com: "NON JUSTIFIE" },
  "mise a pied": { obs: "MISE A PIED", com: "MISE A PIED" },
  "igh": { obs: "DESTAFFING", com: "DESTAFFING" },
  "disponibilite": { obs: "DISPONIBILITE", com: "DISPONIBILITE" },
  "conge exhumation": { obs: "CONGE", com: "EXHUMATION" },
  "conge circoncision": { obs: "CONGE", com: "CIRCONCISION" },
  "conge mariage salarie": { obs: "CONGE", com: "MARIAGE SALARIE" },
  "conge paternite": { obs: "CONGE", com: "PATERNITE" }
};

/* Activités rencontrées dans les fichiers réels mais absentes du mapping fourni (pauses / activités productives) */
const EXTRA_MAPPING = { "lunch": { obs: "DEJ", com: "DEJ" }, "sme support": { obs: "PROD", com: "PROD" } };

/* Familles de statut du jour (regroupement des tags OBS) */
const FAMILIES = {
  PROD:      { label: 'Planifié PROD',        short: 'Planifiés', color: '#10b981', soft: '#d1fae5', text: '#047857', order: 1 },
  DEJ:       { label: 'Pause déjeuner',       short: 'Déjeuner',  color: '#f97316', soft: '#ffedd5', text: '#c2410c', order: 1.5 },
  FORM:      { label: 'Formation',            short: 'Formation', color: '#8b5cf6', soft: '#ede9fe', text: '#6d28d9', order: 2 },
  DO:        { label: 'Day Off',              short: 'Day Off',   color: '#94a3b8', soft: '#e2e8f0', text: '#475569', order: 3 },
  CONGE:     { label: 'Congé',                short: 'Congés',    color: '#0ea5e9', soft: '#e0f2fe', text: '#0369a1', order: 4 },
  FERIE:     { label: 'Jour férié',           short: 'Fériés',    color: '#f59e0b', soft: '#fef3c7', text: '#b45309', order: 5 },
  RECUP:     { label: 'Récupération',         short: 'Récup',     color: '#14b8a6', soft: '#ccfbf1', text: '#0f766e', order: 6 },
  ABS_J:     { label: 'Absence justifiée',    short: 'Abs. just.', color: '#f97316', soft: '#ffedd5', text: '#c2410c', order: 7 },
  ABS_NJ:    { label: 'Absence non justifiée',short: 'Abs. non just.', color: '#ef4444', soft: '#fee2e2', text: '#b91c1c', order: 8 },
  RETARD:    { label: 'Retard (tag planning)',short: 'Retards',   color: '#eab308', soft: '#fef9c3', text: '#a16207', order: 9 },
  DEPART:    { label: 'Départ anticipé',      short: 'Départs ant.', color: '#d946ef', soft: '#fae8ff', text: '#a21caf', order: 10 },
  DEMISSION: { label: 'Démission',            short: 'Démission', color: '#78716c', soft: '#e7e5e4', text: '#44403c', order: 11 },
  NONPLAN:   { label: 'Non planifié',         short: 'Non planifié', color: '#64748b', soft: '#f1f5f9', text: '#334155', order: 12 },
  AUTRE:     { label: 'Autre',                short: 'Autre',     color: '#6366f1', soft: '#e0e7ff', text: '#4338ca', order: 13 },
  NOPLAN:    { label: 'Sans ligne de planning', short: 'Sans planning', color: '#cbd5e1', soft: '#f8fafc', text: '#64748b', order: 14 }
};
const OBS_TO_FAM = {
  'PROD': 'PROD', 'DEJ': 'DEJ', 'FIM': 'FORM', 'DO': 'DO', 'CONGE': 'CONGE', 'FERIE': 'FERIE', 'RECUP': 'RECUP',
  'ABS': 'ABS_J', 'ABS JUST': 'ABS_J', 'CONSULTATION MEDICALE': 'ABS_J', 'VISITE MEDICALE': 'ABS_J',
  'NON PRESENTE': 'ABS_NJ', 'AP': 'ABS_NJ', 'MISE A PIED': 'ABS_NJ',
  'RE': 'RETARD', 'DA': 'DEPART', 'DEMISSION': 'DEMISSION', 'NON PLANIFIE': 'NONPLAN',
  'DESTAFFING': 'AUTRE', 'DISPONIBILITE': 'AUTRE'
};
/* Priorité en cas d'égalité de durée / absence de durée */
const FAM_PRIORITY = ['CONGE', 'FERIE', 'ABS_NJ', 'ABS_J', 'DEMISSION', 'DEPART', 'RETARD', 'DO', 'RECUP', 'FORM', 'PROD', 'DEJ', 'NONPLAN', 'AUTRE'];

/* Statuts de connexion (comparaison planning ↔ timelines, jour courant) */
const CONN = {
  ONTIME:   { label: "À l'heure",       color: '#10b981', soft: '#d1fae5', text: '#047857' },
  LATE:     { label: 'En retard',       color: '#ef4444', soft: '#fee2e2', text: '#b91c1c' },
  MISSING:  { label: 'Non connecté',    color: '#be123c', soft: '#ffe4e6', text: '#9f1239' },
  DUE:      { label: 'Attendu',         color: '#f59e0b', soft: '#fef3c7', text: '#b45309' },
  UPCOMING: { label: 'À venir',         color: '#38bdf8', soft: '#e0f2fe', text: '#0369a1' },
  EARLYOUT: { label: 'Déconnecté avant fin de shift', color: '#d946ef', soft: '#fae8ff', text: '#a21caf' },
  NODATA:   { label: 'Timeline indispo', color: '#94a3b8', soft: '#f1f5f9', text: '#475569' },
  PENDING:  { label: 'En attente serveur', color: '#f59e0b', soft: '#fef3c7', text: '#b45309' },
  NA:       { label: '-',               color: '#cbd5e1', soft: '#f8fafc', text: '#94a3b8' }
};

/* ───────────────────────── 2. UTILITAIRES ───────────────────────── */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');
const fmtMin = (m) => (m == null || isNaN(m)) ? '-' : `${pad(Math.floor(((m % 1440) + 1440) % 1440 / 60))}:${pad(Math.round(((m % 1440) + 1440) % 1440 % 60))}`;
const fmtDur = (m) => { if (m == null || isNaN(m)) return '-'; const a = Math.abs(Math.round(m)); const h = Math.floor(a / 60), r = a % 60; return h ? `${h}h${r ? pad(r) : ''}` : `${r} min`; };
/* Écart en HH:MM signé : 1 → '+00:01', 75 → '+01:15', -3 → '-00:03' */
const fmtDelta = (sec) => { if (sec == null || isNaN(sec)) return ''; const s = sec < 0 ? '-' : '+'; const a = Math.abs(Math.round(sec)); return `${s}${pad(Math.floor(a / 3600))}:${pad(Math.floor(a / 60) % 60)}:${pad(a % 60)}`; };
const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const DAYS_FR = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const DAYS_SHORT = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];

const TZ = { paris: 'Europe/Paris', mada: 'Indian/Antananarivo' };

function tzOffset(tz, ms) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = {}; f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
}
/* Instant absolu (ms epoch) pour "dateISO + minutes depuis minuit" exprimé dans le fuseau tz */
function toAbs(dateISO, minutes, tz) {
  const [y, m, d] = dateISO.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) + minutes * 60000;
  let off = tzOffset(tz, guess);
  const t = guess - off;
  off = tzOffset(tz, t);
  return guess - off;
}
function todayISO(tz) { return new Date().toLocaleDateString('sv-SE', { timeZone: tz }); }
function addDays(iso, n) { const [y, m, d] = iso.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; }
function monthKeyOf(iso) { return iso.slice(5, 7) + iso.slice(0, 4); }               // "2026-12-12" → "122026"
function dowOf(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
function longDate(iso) { const [y, m, d] = iso.split('-').map(Number); return `${DAYS_FR[dowOf(iso)]} ${d} ${MONTHS_FR[m - 1]} ${y}`; }

/* ───────────────────────── 3. CLASSIFICATION DES ACTIVITÉS ───────────────────────── */
function classify(rawName) {
  const key = norm(rawName);
  let map = FLASH_ABS_TAG_MAPPING[key] || EXTRA_MAPPING[key], inferred = false;
  if (!map) {
    // Repli : activités non listées dans le mapping → déduction par préfixe (signalée dans les contrôles qualité)
    if (/^(lunch|d[ée]jeuner|pause\s*d[ée]j)/.test(key)) map = { obs: 'DEJ', com: 'DEJ' };
    else if (/^(voice|chat|e-?mail|mail|back office|assistance|appel|call|wfo|coaching|sme|pause)/.test(key)) map = { obs: 'PROD', com: 'PROD' };
    else if (/^conge/.test(key)) map = { obs: 'CONGE', com: key.replace(/^conge\s*/, '').toUpperCase() || 'CONGE' };
    else if (/^(form|training|initiative)/.test(key)) map = { obs: 'FIM', com: 'FC' };
    else if (/^(absence|abs\b)/.test(key)) map = { obs: 'ABS', com: 'JUSTIFIE' };
    else if (/^retard/.test(key)) map = { obs: 'RE', com: 'RE' };
    if (map) inferred = true;
  }
  if (!map) return { key, obs: 'INCONNU', com: String(rawName || '').toUpperCase(), fam: 'AUTRE', mapped: false, inferred: false };
  return { key, obs: map.obs, com: map.com, fam: OBS_TO_FAM[map.obs] || 'AUTRE', mapped: !inferred, inferred };
}

/* ───────────────────────── 4. PARSING (réplique des requêtes Power Query) ───────────────────────── */
function parseDateCell(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  if (typeof v === 'number') {
    if (v < 20000) return null;
    const t = new Date(Math.round((v - 25569) * 86400000));         // serial Excel → UTC
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  const s = norm(v);
  let m = s.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? 2000 + +m[3] : +m[3]; return `${y}-${pad(+m[2])}-${pad(+m[1])}`; }
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = s.match(/(\d{1,2})\s+([a-z]+)\.?\s+(\d{4})/);
  if (m) {
    const mi = MONTHS_FR.findIndex(x => norm(x).startsWith(m[2].slice(0, 3)));
    if (mi >= 0) return `${m[3]}-${pad(mi + 1)}-${pad(+m[1])}`;
  }
  return null;
}
function parseTimeCell(v) {                                           // → minutes depuis minuit | null
  if (v == null || v === '') return null;
  if (v instanceof Date && !isNaN(v)) return v.getHours() * 60 + v.getMinutes();
  if (typeof v === 'number') { const fr = v - Math.floor(v); return Math.round(fr * 1440) % 1440; }
  const m = String(v).match(/(\d{1,2})\s*[:hH]\s*(\d{2})/);
  if (m) return (+m[1]) * 60 + (+m[2]);
  const m2 = String(v).match(/^\s*(\d{1,2})\s*[hH]\s*$/);
  return m2 ? (+m2[1]) * 60 : null;
}
const cellStr = (v) => (v == null ? null : (typeof v === 'string' ? (v.trim() === '' ? null : v) : String(v)));

/* rows = tableau 2D (lignes × colonnes) d'une feuille. Retourne {rows, info} */
function parseHoraireRows(rows, info) {
  info = info || { shift: 0 };
  // Auto-calage des colonnes : "Date" attendu en 3ᵉ colonne (Column3 de la requête PQ)
  let off = 0;
  for (let r = 0; r < Math.min(rows.length, 60); r++) {
    const row = rows[r] || [];
    const iDate = row.findIndex(c => norm(c) === 'date');
    if (iDate >= 0 && row.slice(iDate + 1, iDate + 4).some(c => norm(c) === 'debut')) { off = iDate - 2; break; }
  }
  if (off !== 0) info.shift = off;
  const col = (row, n) => row[n - 1 + off];                            // n = numéro Column{n}
  const out = [];
  let curDate = null, curC2 = null, curProj = null;
  for (const row of rows) {
    if (!row) continue;
    let c2 = cellStr(col(row, 2));
    let date = col(row, 3), ds = col(row, 4), fs = col(row, 5), act = cellStr(col(row, 7)), da = col(row, 8), fa = col(row, 11);
    // Remplacements "Date" / "Début" / "Fin" (lignes d'en-tête) → null
    if (norm(date) === 'date') date = null;
    if (norm(ds) === 'debut') ds = null;
    if (norm(fs) === 'fin') fs = null;
    if (norm(da) === 'debut') da = null;
    if (norm(fa) === 'fin') fa = null;
    // Remarque → Projet (14 premiers caractères, comme le PQ), rempli vers le bas
    if (c2 && c2.includes('Remarque:')) { curProj = c2.replace(/^.*?Remarque:\s*/, '').trim() || null; }
    else if (c2) { curC2 = c2; }                                       // identité agent (remplie vers le bas)
    const dparsed = parseDateCell(date);
    if (dparsed) curDate = dparsed;
    else if (date != null && String(date).trim() !== '' && norm(date) !== 'date') { /* date illisible : ignorée */ }
    if (curDate == null || curC2 == null) continue;                    // Lignes filtrées : [Date] <> null
    if (curC2.includes('Administration, IEX Platform')) continue;
    // Ligne vide (aucun shift / activité) → supprimée
    // Cas réel : « Libre » (jour off) est écrit dans la colonne Début du shift, sans ligne d'activité
    if (!act && typeof ds === 'string' && ds.trim() && parseTimeCell(ds) == null) { act = ds.trim(); ds = null; }
    const dsM = parseTimeCell(ds), fsM = parseTimeCell(fs), daM = parseTimeCell(da), faM = parseTimeCell(fa);
    if (dsM == null && fsM == null && !act && daM == null && faM == null) continue;
    // Identité : texte avant le 1er chiffre ignoré, puis Nice ID (chiffres) puis nom
    const m = curC2.match(/^(\D*)(\d+)(.*)$/s);
    if (!m) continue;
    out.push({ proj: curProj, nice: String(+m[2]), agent: m[3].replace(/^[\s:\-–]+/, '').trim(), date: curDate, ds: dsM, fs: fsM, act, da: daM, fa: faM });
  }
  return out;
}

function parseProfilRows(rows) {
  const out = [];
  let agentLine = null;
  for (const row of rows) {
    if (!row) continue;
    const cells = row.slice(0, 4).map(cellStr);
    const idCell = cells.find(c => c && c.includes('ID personnel:'));
    const agCell = cells.find(c => c && c.includes('Agent:'));
    if (agCell) agentLine = agCell;
    if (!idCell || !agentLine) continue;
    const wdm = idCell.slice(idCell.indexOf('ID personnel:') + 13).match(/\d+/);
    const am = agentLine.slice(agentLine.indexOf('Agent:') + 6).match(/(\d+)(\D*)/);
    if (!am) continue;
    if (/Administration, IEX Platform/i.test(agentLine)) continue;
    out.push({ nice: String(+am[1]), wd: wdm ? wdm[0] : '', name: (am[2] || '').replace(/[\s:\-–]+$/, '').trim() });
  }
  return out;
}

/* Détection automatique du type de fichier d'après son contenu */
function detectKind(sheetsRows) {
  let prof = 0, hor = 0;
  for (const rows of sheetsRows) {
    for (let r = 0; r < Math.min(rows.length, 300); r++) {
      const row = rows[r] || [];
      for (let c = 0; c < Math.min(row.length, 6); c++) {
        const v = row[c]; if (typeof v !== 'string') continue;
        if (v.includes('ID personnel:')) prof++;
        if (norm(v) === 'date') { if ((row.slice(c + 1, c + 4) || []).some(x => norm(x) === 'debut')) hor++; }
      }
    }
  }
  if (prof > 0 && prof >= hor) return 'profil';
  if (hor > 0) return 'horaire';
  return 'inconnu';
}

/* ───────────────────────── 5. CONSTRUCTION DE L'INDEX JOURNALIER ───────────────────────── */
function buildPlan(rawRows, label) {
  const unmapped = new Map(), inferred = new Map();
  const seen = new Set(), byDate = new Map();
  let dup = 0;
  for (const r of rawRows) {
    const k = [r.nice, r.date, r.ds, r.fs, r.act, r.da, r.fa].join('|');
    if (seen.has(k)) { dup++; continue; } seen.add(k);
    let dm = byDate.get(r.date); if (!dm) { dm = new Map(); byDate.set(r.date, dm); }
    let rec = dm.get(r.nice);
    if (!rec) { rec = { nice: r.nice, name: r.agent, proj: r.proj, date: r.date, shiftS: null, shiftE: null, segs: [] }; dm.set(r.nice, rec); }
    if (!rec.name && r.agent) rec.name = r.agent;
    if (!rec.proj && r.proj) rec.proj = r.proj;
    if (rec.shiftS == null && r.ds != null) rec.shiftS = r.ds;
    if (rec.shiftE == null && r.fs != null) rec.shiftE = r.fs;
    if (r.act) {
      const c = classify(r.act);
      if (!c.mapped && !c.inferred) { const e = unmapped.get(c.key) || { name: r.act, n: 0 }; e.n++; unmapped.set(c.key, e); }
      if (c.inferred) { const e = inferred.get(c.key) || { name: r.act, n: 0, as: c.obs + '/' + c.com }; e.n++; inferred.set(c.key, e); }
      let s = r.da, e = r.fa;
      if (s != null && e != null && e <= s) e += 1440;                 // activité à cheval sur minuit
      rec.segs.push({ act: r.act, key: c.key, obs: c.obs, com: c.com, fam: c.fam, s, e });
    }
  }
  for (const dm of byDate.values()) for (const rec of dm.values()) finalizeDay(rec);
  return { byDate, unmapped, inferred, dup, label, rows: rawRows.length };
}

function finalizeDay(rec) {
  rec.segs.sort((a, b) => (a.s ?? 9999) - (b.s ?? 9999));
  const dur = {}; let any = false;
  for (const s of rec.segs) { if (s.s != null && s.e != null) { dur[s.fam] = (dur[s.fam] || 0) + (s.e - s.s); any = true; } }
  const fams = [...new Set(rec.segs.map(s => s.fam))];
  let primary;
  if (!fams.length) primary = 'NONPLAN';
  else if (any) {
    const maxv = Math.max(...fams.map(f => dur[f] || 0));
    const cands = fams.filter(f => (dur[f] || 0) === maxv);
    primary = cands.includes('PROD') ? 'PROD' : FAM_PRIORITY.find(f => cands.includes(f)) || cands[0];
  } else primary = FAM_PRIORITY.find(f => fams.includes(f)) || fams[0];
  rec.fam = primary;
  rec.flags = fams.filter(f => f !== primary && f !== 'PROD' && f !== 'DO' && f !== 'DEJ');   // familles partielles (ex. congé partiel)
  const pseg = rec.segs.filter(s => s.fam === primary);
  const mainSeg = pseg.slice().sort((a, b) => ((b.e ?? 0) - (b.s ?? 0)) - ((a.e ?? 0) - (a.s ?? 0)))[0] || rec.segs[0];
  if (primary === 'PROD') {                                              // activité principale = tag du premier segment non-PROD notable sinon "PROD"
    const sp = rec.segs.find(x => x.fam === 'PROD' && x.com !== 'PROD');   // ex. ALLAITEMENT, HEURE SUP
    rec.obs = 'PROD'; rec.com = sp ? sp.com : 'PROD';
  } else { rec.obs = mainSeg ? mainSeg.obs : '-'; rec.com = mainSeg ? mainSeg.com : '-'; }
  rec.actMain = mainSeg ? mainSeg.act : '';
  // Début / fin de shift : valeurs du fichier, sinon min/max des segments productifs
  const prodLike = rec.segs.filter(s => (s.fam === 'PROD' || s.fam === 'FORM') && s.s != null);
  if (rec.shiftS == null && prodLike.length) rec.shiftS = Math.min(...prodLike.map(s => s.s));
  if (rec.shiftE == null && prodLike.length) { rec.shiftE = Math.max(...prodLike.map(s => s.e)); }
  if (rec.shiftS != null && rec.shiftE != null && rec.shiftE <= rec.shiftS) rec.shiftE += 1440;
  rec.prodMin = dur.PROD || 0;
  rec.planned = primary === 'PROD';
}

/* ───────────────────────── 6. ÉTAT & CONFIG ───────────────────────── */
const CFG_KEY = 'assid_cfg_v1';
const DEFAULT_CFG = { owner: '', repo: 'pilotage-vcc', branch: 'main', path: '', token: '', tz: 'mada', tol: 0 };
function loadCfg() { try { return Object.assign({}, DEFAULT_CFG, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); } catch (e) { return Object.assign({}, DEFAULT_CFG); } }
function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(S.cfg)); } catch (e) { /* stockage indisponible */ } }

const S = {
  cfg: loadCfg(),
  date: null,
  plans: new Map(),        // monthKey → plan
  profils: new Map(),      // monthKey → Map(nice → {nice, wd, name})
  profilAny: null,         // profil importé manuellement (valable pour tous les mois sans profil dédié)
  src: new Map(),          // monthKey → {horaire:{name,at,from}, profil:{...}, error}
  loading: new Set(),
  filters: { q: '', fam: new Set(), act: new Set(), obs: new Set(), com: new Set(), proj: new Set(), conn: new Set(), from: '', to: '', flagged: false },
  view: 'table', sort: { k: 'start', d: 1 }, expanded: new Set(),
  tl: { ts: null, map: new Map(), wdMap: new Map(), nameMap: new Map(), ok: false, age: null, err: '' },
  built: false, lastRenderKey: ''
};
const tzName = () => TZ[S.cfg.tz] || TZ.paris;

/* ───────────────────────── 7. CHARGEMENT DES FICHIERS ───────────────────────── */
let xlsxPromise = null;
function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (xlsxPromise) return xlsxPromise;
  xlsxPromise = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
    s.onload = () => res(window.XLSX); s.onerror = () => { xlsxPromise = null; rej(new Error('Bibliothèque SheetJS inaccessible')); };
    document.head.appendChild(s);
  });
  return xlsxPromise;
}
async function workbookRows(buf) {
  const X = await loadXLSX();
  const wb = X.read(buf, { type: 'array', cellDates: false });
  return wb.SheetNames.map(n => {
    const ws = wb.Sheets[n];
    const ref = X.utils.decode_range(ws['!ref'] || 'A1:A1');
    return X.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, range: { s: { r: 0, c: 0 }, e: { r: ref.e.r, c: Math.max(ref.e.c, 12) } } });
  });
}
async function ingestBuffer(buf, name, mk, from) {
  const sheets = await workbookRows(buf);
  const kind = detectKind(sheets);
  if (kind === 'horaire') {
    const info = { shift: 0 }; let all = [];
    for (const rows of sheets) all = all.concat(parseHoraireRows(rows, info));
    const plan = buildPlan(all, name); plan.shift = info.shift;
    // mois réel d'après les dates si la clé n'est pas imposée
    const mks = {}; all.forEach(r => { const k = monthKeyOf(r.date); mks[k] = (mks[k] || 0) + 1; });
    const real = Object.keys(mks).sort((a, b) => mks[b] - mks[a])[0];
    const key = mk || real || monthKeyOf(S.date);
    S.plans.set(key, plan);
    setSrc(key, 'horaire', { name, from, at: Date.now(), rows: all.length });
    return { kind, key, n: all.length };
  }
  if (kind === 'profil') {
    const arr = []; sheets.forEach(rows => arr.push(...parseProfilRows(rows)));
    const map = new Map(); arr.forEach(p => map.set(p.nice, p));
    const m = String(name).match(/(\d{2})(\d{4})/);
    const key = mk || (m ? m[1] + m[2] : null);
    if (key) S.profils.set(key, map); else S.profilAny = map;
    setSrc(key || monthKeyOf(S.date), 'profil', { name, from, at: Date.now(), rows: map.size });
    return { kind, key, n: map.size };
  }
  throw new Error(`Structure non reconnue dans « ${name} » (ni horaire agent, ni profil agent)`);
}
function setSrc(key, kind, info) { const o = S.src.get(key) || {}; o[kind] = info; delete o.error; S.src.set(key, o); }

async function ghList() {
  const { owner, repo, branch, token, path } = S.cfg;
  if (!owner || !repo) throw new Error('Dépôt GitHub non configuré (⚙ Paramètres)');
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch || 'main')}`, { headers, cache: 'no-store' });
  if (!r.ok) throw new Error(r.status === 404 ? 'Dépôt introuvable (privé ? ajouter un token dans ⚙)' : r.status === 403 ? 'Limite API GitHub atteinte (réessayer plus tard ou ajouter un token)' : 'GitHub HTTP ' + r.status);
  return (await r.json()).filter(f => f.type === 'file' && /\.xlsx$/i.test(f.name));
}
async function ghDownload(item) {
  const { token } = S.cfg;
  let r;
  if (token) r = await fetch(item.url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
  else r = await fetch(item.download_url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`Téléchargement « ${item.name} » : HTTP ${r.status}`);
  return r.arrayBuffer();
}
async function workerPlanning(mk) {
  const base = (typeof API_BASE !== 'undefined') ? API_BASE : (window.API_BASE || '');
  if (!base) return null;
  const r = await fetch(base + '/planning', { cache: 'no-store' });
  if (!r.ok) return null;
  const d = await r.json();
  if (!d || d.month !== mk || !d.horaire || !d.horaire.b64) return null;
  const toBuf = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
  return {
    horaire: { name: d.horaire.name || 'horaire.xlsx', buf: toBuf(d.horaire.b64) },
    profil: (d.profil && d.profil.b64) ? { name: d.profil.name || 'profil.xlsx', buf: toBuf(d.profil.b64) } : null
  };
}
async function loadMonth(mk, force) {
  if (S.loading.has(mk)) return;
  if (!force && (S.plans.has(mk) || (S.src.get(mk) || {}).error)) return;
  S.loading.add(mk); paintStatus();
  try {
    let wp = null;
    try { wp = await workerPlanning(mk); } catch (e) { /* Worker indisponible → fallback GitHub */ }
    if (wp) {
      await ingestBuffer(wp.horaire.buf, wp.horaire.name, mk, 'Worker');
      if (wp.profil) await ingestBuffer(wp.profil.buf, wp.profil.name, mk, 'Worker');
      else { const o = S.src.get(mk) || {}; o.profilMissing = true; S.src.set(mk, o); }
      return;
    }
    const files = await ghList();
    const key = mk;
    const horaire = files.find(f => /horaire/i.test(f.name) && f.name.includes(key));
    const profil = files.find(f => /profil|profile/i.test(f.name) && f.name.includes(key));
    if (!horaire) throw new Error(`Aucun fichier « horaire » contenant la clé ${key} dans le dossier du dépôt`);
    await ingestBuffer(await ghDownload(horaire), horaire.name, key, 'GitHub');
    if (profil) await ingestBuffer(await ghDownload(profil), profil.name, key, 'GitHub');
    else { const o = S.src.get(key) || {}; o.profilMissing = true; S.src.set(key, o); }
  } catch (e) {
    const o = S.src.get(mk) || {}; o.error = e.message; S.src.set(mk, o);
  } finally { S.loading.delete(mk); render(); }
}


/* ──────────── MATCHING Liste_Active : Log Vonage → NICE ID (généré automatiquement) ──────────── */
const LISTE_ACTIVE_MATCHING = {
  "adlonne": "3062120",
  "adlonne web_pst42_162": "3062120",
  "aimée": "3039944",
  "aimée web_pst42_194": "3039944",
  "alida": "3062115",
  "alida web_pst42_177": "3062115",
  "aline": "3062118",
  "aline web_pst42_147": "3062118",
  "anahi": "3062144",
  "anahi web_pst42_175": "3062144",
  "andrea": "3062096",
  "andrea web_pst42_086": "3062096",
  "andriamahery zafindralambo": "3062092",
  "andriamahery zafindralambo web_pst42_123": "3062092",
  "anicia brigitte": "3062121",
  "anicia brigitte web_pst42_080": "3062121",
  "anjara": "3096375",
  "anjara web_pst42_213": "3096375",
  "annie": "3128466",
  "annie web_pst42_289": "3128466",
  "ariniaina": "3134094",
  "ariniaina web_pst42_304": "3134094",
  "ashley": "3127960",
  "ashley web_pst42_281": "3127960",
  "baldwing": "3128467",
  "baldwing web_pst42_287": "3128467",
  "briniellah": "3062136",
  "briniellah web_pst42_180": "3062136",
  "candhy": "3039580",
  "candhy web_pst42_243": "3039580",
  "carlos": "3110909",
  "carlos web_pst42_255": "3110909",
  "celah": "3134095",
  "celah web_pst42_295": "3134095",
  "chancia": "3128097",
  "chancia web_pst42_259": "3128097",
  "chrystelle": "3062114",
  "chrystelle web_pst42_178": "3062114",
  "claudia": "3123451",
  "claudia web_pst42_306": "3123451",
  "claudio": "3062113",
  "claudio web_pst42_153": "3062113",
  "cledo": "3059116",
  "cledo web_pst42_199": "3059116",
  "creticia": "3096421",
  "creticia web_pst42_212": "3096421",
  "davina": "3134091",
  "davina web_pst42_303": "3134091",
  "efraima": "3134089",
  "efraima web_pst42_299": "3134089",
  "elisa": "3039770",
  "elisa web_pst42_251": "3039770",
  "ella": "3128099",
  "ella web_pst42_286": "3128099",
  "elodie": "3039848",
  "elodie web_pst42_200": "3039848",
  "emma": "3083705",
  "emma web_pst42_203": "3083705",
  "ernest": "3062151",
  "ernest web_pst42_143": "3062151",
  "ertha": "3110915",
  "ertha web_pst42_305": "3110915",
  "esperance": "3062097",
  "esperance web_pst42_146": "3062097",
  "felantsoa": "3039652",
  "felantsoa web_pst42_252": "3039652",
  "francio": "3126953",
  "francio web_pst42_262": "3126953",
  "francky": "3062112",
  "francky web_pst42_074": "3062112",
  "guillaume": "3062153",
  "guillaume web_pst42_105": "3062153",
  "hanosca": "3109651",
  "hanosca web_pst42_260": "3109651",
  "harena": "3127957",
  "harena web_pst42_276": "3127957",
  "harilalao": "3062127",
  "harilalao web_pst42_094": "3062127",
  "henrielle": "3062145",
  "henrielle web_pst42_154": "3062145",
  "iratra": "3062137",
  "iratra web_pst42_169": "3062137",
  "jeanny": "3128101",
  "jeanny web_pst42_274": "3128101",
  "jeiel": "3037642",
  "jeiel web_pst42_226": "3037642",
  "jennia": "3062125",
  "jennia web_pst42_098": "3062125",
  "jessica": "3134090",
  "jessica web_pst42_294": "3134090",
  "jhonson": "3038054",
  "jhonson web_pst42_270": "3038054",
  "johan": "3127963",
  "johan web_pst42_283": "3127963",
  "juani": "3134092",
  "juani web_pst42_302": "3134092",
  "juliano": "3128465",
  "juliano web_pst42_288": "3128465",
  "kadafi": "3062146",
  "kadafi web_pst42_148": "3062146",
  "kanto": "3062131",
  "kanto web_pst42_110": "3062131",
  "kenny": "3114479",
  "kenny web_pst42_266": "3114479",
  "kevin": "3062679",
  "kevin web_pst42_187": "3062679",
  "lalaina": "3031509",
  "lalaina web_pst42_254": "3031509",
  "lalatiana": "3062116",
  "lalatiana web_pst42_030": "3062116",
  "lalatina": "3127958",
  "lalatina web_pst42_279": "3127958",
  "leoncin": "3044913",
  "leoncin web_pst42_280": "3044913",
  "lianah": "3128095",
  "lianah web_pst42_284": "3128095",
  "louisa": "3062150",
  "louisa web_pst42_087": "3062150",
  "lucie": "3062147",
  "lucie web_pst42_152": "3062147",
  "lucie web_pst42_268": "3126954",
  "marcelline": "3126955",
  "marcelline web_pst42_263": "3126955",
  "marie": "3062099",
  "marie louise": "3039397",
  "marie louise web_pst42_307": "3039397",
  "marie web_pst42_097": "3062099",
  "marius": "3109654",
  "marius web_pst42_297": "3109654",
  "matha": "3062106",
  "matha web_pst42_139": "3062106",
  "michaelah": "3062140",
  "michaelah web_pst42_174": "3062140",
  "minogie": "3063920",
  "minogie web_pst42_256": "3063920",
  "mirinda": "3062156",
  "mirinda web_pst42_100": "3062156",
  "mohamady": "3062135",
  "mohamady web_pst42_106": "3062135",
  "murielle": "3039484",
  "murielle web_pst42_250": "3039484",
  "nelly": "3039572",
  "nelly web_pst42_248": "3039572",
  "nicolas": "3039576",
  "nicolas web_pst42_245": "3039576",
  "nicolas web_pst42_277": "3127959",
  "nirina michella": "3062132",
  "nirina michella web_pst42_111": "3062132",
  "o shea": "3097848",
  "o shea web_pst42_234": "3097848",
  "olivia": "3062095",
  "olivia web_pst42_179": "3062095",
  "olivia web_pst42_267": "3086232",
  "oras": "3134096",
  "oras web_pst42_301": "3134096",
  "ornella": "3128100",
  "ornella web_pst42_285": "3128100",
  "rado": "3128814",
  "rado web_pst42_290": "3128814",
  "raphael": "3127961",
  "raphael web_pst42_275": "3127961",
  "rinaldi": "3062130",
  "rinaldi web_pst42_172": "3062130",
  "rivaldo": "3062094",
  "rivaldo web_pst42_168": "3062094",
  "rivaldo web_pst42_300": "3134086",
  "rovaniaina": "3062139",
  "rovaniaina web_pst42_119": "3062139",
  "saida": "3128094",
  "saida web_pst42_265": "3128094",
  "sandrine": "3111600",
  "sandrine web_pst42_298": "3111600",
  "sariaka": "3134097",
  "sariaka web_pst42_296": "3134097",
  "sarobidy": "3062128",
  "sarobidy web_pst42_025": "3062128",
  "shaiha": "3062142",
  "shaiha web_pst42_167": "3062142",
  "silvere": "3035987",
  "silvere web_pst42_239": "3035987",
  "sorayah": "3126956",
  "sorayah web_pst42_264": "3126956",
  "sorencine": "3039835",
  "sorencine web_pst42_215": "3039835",
  "stacy": "3111612",
  "stacy web_pst42_269": "3111612",
  "sylvandric": "3128096",
  "sylvandric web_pst42_282": "3128096",
  "waindi": "3128813",
  "waindi web_pst42_291": "3128813",
  "web_pst42_025": "3062128",
  "web_pst42_030": "3062116",
  "web_pst42_074": "3062112",
  "web_pst42_080": "3062121",
  "web_pst42_086": "3062096",
  "web_pst42_087": "3062150",
  "web_pst42_094": "3062127",
  "web_pst42_097": "3062099",
  "web_pst42_098": "3062125",
  "web_pst42_100": "3062156",
  "web_pst42_105": "3062153",
  "web_pst42_106": "3062135",
  "web_pst42_110": "3062131",
  "web_pst42_111": "3062132",
  "web_pst42_119": "3062139",
  "web_pst42_123": "3062092",
  "web_pst42_139": "3062106",
  "web_pst42_143": "3062151",
  "web_pst42_145": "3062133",
  "web_pst42_146": "3062097",
  "web_pst42_147": "3062118",
  "web_pst42_148": "3062146",
  "web_pst42_150": "3062126",
  "web_pst42_152": "3062147",
  "web_pst42_153": "3062113",
  "web_pst42_154": "3062145",
  "web_pst42_162": "3062120",
  "web_pst42_167": "3062142",
  "web_pst42_168": "3062094",
  "web_pst42_169": "3062137",
  "web_pst42_170": "3062119",
  "web_pst42_172": "3062130",
  "web_pst42_174": "3062140",
  "web_pst42_175": "3062144",
  "web_pst42_177": "3062115",
  "web_pst42_178": "3062114",
  "web_pst42_179": "3062095",
  "web_pst42_180": "3062136",
  "web_pst42_187": "3062679",
  "web_pst42_194": "3039944",
  "web_pst42_199": "3059116",
  "web_pst42_200": "3039848",
  "web_pst42_203": "3083705",
  "web_pst42_212": "3096421",
  "web_pst42_213": "3096375",
  "web_pst42_215": "3039835",
  "web_pst42_226": "3037642",
  "web_pst42_228": "3090275",
  "web_pst42_234": "3097848",
  "web_pst42_239": "3035987",
  "web_pst42_243": "3039580",
  "web_pst42_244": "3039679",
  "web_pst42_245": "3039576",
  "web_pst42_248": "3039572",
  "web_pst42_250": "3039484",
  "web_pst42_251": "3039770",
  "web_pst42_252": "3039652",
  "web_pst42_254": "3031509",
  "web_pst42_255": "3110909",
  "web_pst42_256": "3063920",
  "web_pst42_259": "3128097",
  "web_pst42_260": "3109651",
  "web_pst42_261": "3127356",
  "web_pst42_262": "3126953",
  "web_pst42_263": "3126955",
  "web_pst42_264": "3126956",
  "web_pst42_265": "3128094",
  "web_pst42_266": "3114479",
  "web_pst42_267": "3086232",
  "web_pst42_268": "3126954",
  "web_pst42_269": "3111612",
  "web_pst42_270": "3038054",
  "web_pst42_274": "3128101",
  "web_pst42_275": "3127961",
  "web_pst42_276": "3127957",
  "web_pst42_277": "3127959",
  "web_pst42_278": "3127962",
  "web_pst42_279": "3127958",
  "web_pst42_280": "3044913",
  "web_pst42_281": "3127960",
  "web_pst42_282": "3128096",
  "web_pst42_283": "3127963",
  "web_pst42_284": "3128095",
  "web_pst42_285": "3128100",
  "web_pst42_286": "3128099",
  "web_pst42_287": "3128467",
  "web_pst42_288": "3128465",
  "web_pst42_289": "3128466",
  "web_pst42_290": "3128814",
  "web_pst42_291": "3128813",
  "web_pst42_293": "3134087",
  "web_pst42_294": "3134090",
  "web_pst42_295": "3134095",
  "web_pst42_296": "3134097",
  "web_pst42_297": "3109654",
  "web_pst42_298": "3111600",
  "web_pst42_299": "3134089",
  "web_pst42_300": "3134086",
  "web_pst42_301": "3134096",
  "web_pst42_302": "3134092",
  "web_pst42_303": "3134091",
  "web_pst42_304": "3134094",
  "web_pst42_305": "3110915",
  "web_pst42_306": "3123451",
  "web_pst42_307": "3039397",
  "wendy": "3127356",
  "wendy web_pst42_261": "3127356",
  "william": "3062133",
  "william web_pst42_145": "3062133",
  "xavier": "3062126",
  "xavier web_pst42_150": "3062126",
  "yasmine": "3090275",
  "yasmine web_pst42_228": "3090275",
  "yoann": "3134087",
  "yoann web_pst42_293": "3134087",
  "yvette": "3039679",
  "yvette web_pst42_244": "3039679",
  "zefania": "3127962",
  "zefania web_pst42_278": "3127962",
  "zo": "3062119",
  "zo web_pst42_170": "3062119"
};


/* ──── Index Liste Active (généré depuis Liste_Active.xlsx) ────
   Liste Active = agents uniquement (jamais la liste de base : des agents partis
   du projet y figurent encore). Sert au matching IDs/noms et à exclure les
   managers des extractions (absents de la Liste Active). */
const LISTE_ACTIVE_AGENTS = {
  "3031509": {"n": "RAZAFIMINO Lalaina Faliana", "w": "102544852", "l": "Lalaina WEB_PST42_254", "c": "LOT 1 & LOT 2"},
  "3035987": {"n": "RAVELOMANANA SILVERE", "w": "102982447", "l": "Silvere WEB_PST42_239", "c": "LOT 3 - Acte"},
  "3037642": {"n": "NOMENTSITOHA JEIEL", "w": "103012646", "l": "Jeiel WEB_PST42_226", "c": "LOT 3 - Acte"},
  "3038054": {"n": "Jhonson Erica Randriananahary", "w": "102550241", "l": "Jhonson WEB_PST42_270", "c": "LOT 1"},
  "3039397": {"n": "Marie Louise Odette Razanamiaja", "w": "102545640", "l": "MARIE LOUISE WEB_PST42_307", "c": "LOT 1"},
  "3039484": {"n": "RAKOTOMAHEFARAIBE CHRISTIANA  Murielle", "w": "102555776", "l": "Murielle WEB_PST42_250", "c": "LOT 1 & LOT 2"},
  "3039572": {"n": "Gregoire Nelly Aline", "w": "102560090", "l": "Nelly WEB_PST42_248", "c": "LOT 1 & LOT 2"},
  "3039576": {"n": "LEKAMISY Nicolas", "w": "102553780", "l": "Nicolas WEB_PST42_245", "c": "LOT 1 & LOT 2"},
  "3039580": {"n": "Jeanne Harisoa Candhy Razafindrabe", "w": "102627123", "l": "Candhy WEB_PST42_243", "c": "LOT 1 & LOT 2"},
  "3039652": {"n": "Felantsoa Aimée Philippine Rabearisoa", "w": "102547323", "l": "Felantsoa WEB_PST42_252", "c": "LOT 1 & LOT 2"},
  "3039679": {"n": "RAMISY Yvette Francella", "w": "102545799", "l": "Yvette WEB_PST42_244", "c": "LOT 1 & LOT 2"},
  "3039770": {"n": "FANEVASOA Bakolimalala Elisa", "w": "102618417", "l": "Elisa WEB_PST42_251", "c": "LOT 1 & LOT 2"},
  "3039835": {"n": "Savavy Sorencine", "w": "103031058", "l": "Sorencine WEB_PST42_215", "c": "LOT 3 - Acte"},
  "3039848": {"n": "TOTO Fabricia Elodie", "w": "103031257", "l": "Elodie WEB_PST42_200", "c": "HELPER"},
  "3039944": {"n": "Zafinambinina Aimée Francisca", "w": "103031059", "l": "Aimée WEB_PST42_194", "c": "LOT UNIQUE"},
  "3044913": {"n": "Léoncin Tsilahosana", "w": "103052783", "l": "Leoncin WEB_PST42_280", "c": "LOT 1"},
  "3059116": {"n": "LEONARD Cledo Rica", "w": "103083172", "l": "Cledo WEB_PST42_199", "c": "LOT UNIQUE"},
  "3062092": {"n": "RAJAONARIVO Andriamahery Zafindralambo", "w": "102565268", "l": "Andriamahery Zafindralambo WEB_PST42_123", "c": "LOT 4"},
  "3062094": {"n": "TSIAMBANINA Dieu Donné Paul Rivaldo", "w": "102617405", "l": "Rivaldo WEB_PST42_168", "c": "LOT UNIQUE"},
  "3062095": {"n": "RAZAFINDRAFARA  Marie Olivia", "w": "102615559", "l": "Olivia WEB_PST42_179", "c": "LOT UNIQUE"},
  "3062096": {"n": "ANDRIAMIHAJA Andréa Lauriane", "w": "102547841", "l": "Andrea WEB_PST42_086", "c": "LOT 1 & LOT 2"},
  "3062097": {"n": "RANAIVOSON SAFIDINOMENA FITIA ESPÉRANCE", "w": "102561626", "l": "Esperance WEB_PST42_146", "c": "LOT UNIQUE"},
  "3062099": {"n": "RAZAFINDRAMIADANA Marie Kenia", "w": "102545588", "l": "Marie WEB_PST42_097", "c": "LOT 4"},
  "3062106": {"n": "RAZAFIARIMANITRA Minohasina Matha Mirantsoa", "w": "102549809", "l": "Matha WEB_PST42_139", "c": "LOT 3 - Acte"},
  "3062112": {"n": "MANUEL Harmely Francky", "w": "102572933", "l": "Francky WEB_PST42_074", "c": "HELPER"},
  "3062113": {"n": "RANDRIATSITOAINA AMBININTSOA CLAUDIO", "w": "102572433", "l": "Claudio WEB_PST42_153", "c": "LOT UNIQUE"},
  "3062114": {"n": "SABE Marie Chrystelle", "w": "102617420", "l": "Chrystelle WEB_PST42_178", "c": "LOT 1 & LOT 2"},
  "3062115": {"n": "ANRIANOMENISOA Norette Alida", "w": "102617423", "l": "Alida WEB_PST42_177", "c": "LOT UNIQUE"},
  "3062116": {"n": "RAHARISON Fanomezana Lalatiana", "w": "102572957", "l": "Lalatiana WEB_PST42_030", "c": "LOT 4"},
  "3062118": {"n": "RASAMY Andréa Aline", "w": "102553739", "l": "Aline WEB_PST42_147", "c": "LOT 1 & LOT 2"},
  "3062119": {"n": "RAKOTONDRASOA  Zo Fanoela Novak", "w": "102617406", "l": "Zo WEB_PST42_170", "c": "LOT 3 - Acte"},
  "3062120": {"n": "MARINELY Adlonne Jessica", "w": "102549707", "l": "Adlonne WEB_PST42_162", "c": "LOT 4"},
  "3062121": {"n": "HARINARIVO Anicia Brigitte", "w": "102568444", "l": "Anicia Brigitte WEB_PST42_080", "c": "LOT 3 - Acte"},
  "3062125": {"n": "NAMBININTSOA Jennia", "w": "102545589", "l": "Jennia WEB_PST42_098", "c": "LOT 4"},
  "3062126": {"n": "Begue Xavier Alberto", "w": "102560990", "l": "Xavier WEB_PST42_150", "c": "LOT UNIQUE"},
  "3062127": {"n": "RAKOTONDRASOA Harilalao", "w": "102569387", "l": "Harilalao WEB_PST42_094", "c": "HELPER"},
  "3062128": {"n": "RAVELONIAINA Sarobidy", "w": "102565468", "l": "Sarobidy WEB_PST42_025", "c": "LOT 3 - Acte"},
  "3062130": {"n": "GHIOUMA RINALDI", "w": "102557567", "l": "Rinaldi WEB_PST42_172", "c": "LOT 4"},
  "3062131": {"n": "ANDOLALAINA KANTO NOMENJANAHARY", "w": "102553660", "l": "Kanto WEB_PST42_110", "c": "LOT 4"},
  "3062132": {"n": "RANDRIANTSALAMA NIRINA MICHELLA", "w": "102545623", "l": "Nirina Michella WEB_PST42_111", "c": "LOT 4"},
  "3062133": {"n": "RALIJAONA, HERINANDRASANA F. William", "w": "102572024", "l": "William WEB_PST42_145", "c": "LOT UNIQUE"},
  "3062135": {"n": "NASSERDINNE MOHAMADY", "w": "102550054", "l": "Mohamady WEB_PST42_106", "c": "LOT 4"},
  "3062136": {"n": "RAMANANANDROVOLA Briniellah Joseph", "w": "102617418", "l": "Briniellah WEB_PST42_180", "c": "LOT 4"},
  "3062137": {"n": "RAVONIARISOA  Iratra Liantsoa", "w": "102617416", "l": "Iratra WEB_PST42_169", "c": "LOT 4"},
  "3062139": {"n": "RANAIVOHARIVELO Rovaniaina", "w": "102553755", "l": "Rovaniaina WEB_PST42_119", "c": "LOT 4"},
  "3062140": {"n": "RAZANATINA Henintsoa Sitraka Michaelah", "w": "102617391", "l": "Michaelah WEB_PST42_174", "c": "LOT 3 - Acte"},
  "3062142": {"n": "KOTO Shaiha", "w": "102617417", "l": "Shaiha WEB_PST42_167", "c": "HELPER"},
  "3062144": {"n": "RAZAFINANDRASANA Romina Anahi", "w": "102617386", "l": "Anahi WEB_PST42_175", "c": "LOT 4"},
  "3062145": {"n": "LAU Henrielle Laurène Alexina", "w": "102551807", "l": "Henrielle WEB_PST42_154", "c": "LOT 3 - Acte"},
  "3062146": {"n": "ABDALLAH Kadafi", "w": "102573444", "l": "Kadafi WEB_PST42_148", "c": "LOT UNIQUE"},
  "3062147": {"n": "MAROLAHY Lucie Leina Thomas", "w": "102547425", "l": "Lucie WEB_PST42_152", "c": "LOT UNIQUE"},
  "3062150": {"n": "FIADANA Fanirisoa Louisa", "w": "102552673", "l": "Louisa WEB_PST42_087", "c": "HELPER"},
  "3062151": {"n": "LENKANA Carimmy Ernest", "w": "102552385", "l": "Ernest WEB_PST42_143", "c": "LOT UNIQUE"},
  "3062153": {"n": "VELO GUILLAUME ERIC", "w": "102561331", "l": "Guillaume WEB_PST42_105", "c": "LOT UNIQUE"},
  "3062156": {"n": "RAKOTOARISON Mihajasoa Parida Mirindra", "w": "102545591", "l": "Mirinda WEB_PST42_100", "c": "LOT 4"},
  "3062679": {"n": "TAKIDY Kevin", "w": "102888024", "l": "Kevin WEB_PST42_187", "c": "LOT 3 - Acte"},
  "3063920": {"n": "RASOAMALALA Carine Edmina Minogie", "w": "102555846", "l": "Minogie WEB_PST42_256", "c": "LOT 1 & LOT 2"},
  "3083705": {"n": "TIANJARASOA Nadine Emma", "w": "103238933", "l": "Emma WEB_PST42_203", "c": "LOT 3 - Acte"},
  "3086232": {"n": "Nantenaina Herikanto Olivia RAZAFIARISOA", "w": "102949511", "l": "Olivia WEB_PST42_267", "c": "LOT 1"},
  "3090275": {"n": "BAYANT YASMINE", "w": "103282921", "l": "Yasmine WEB_PST42_228", "c": "LOT 1 & LOT 2"},
  "3096375": {"n": "Razafimanantsoa Anjara Tojoniaina", "w": "103326320", "l": "Anjara WEB_PST42_213", "c": "LOT UNIQUE"},
  "3096421": {"n": "Bako Harinirina Creticia Frindie", "w": "103326309", "l": "Creticia WEB_PST42_212", "c": "LOT 1 & LOT 2"},
  "3097848": {"n": "RALAIVOAVY O'SHÉA", "w": "103336079", "l": "O shea WEB_PST42_234", "c": "HELPER"},
  "3109651": {"n": "Hanosca Huguette Rakotondrazaka", "w": "103414366", "l": "Hanosca WEB_PST42_260", "c": "LOT 1"},
  "3109654": {"n": "Marius Andrianantenaina", "w": "103414381", "l": "MARIUS WEB_PST42_297", "c": "LOT 1"},
  "3110909": {"n": "VOUAVE Jerico Elio Carlos", "w": "103421206", "l": "Carlos WEB_PST42_255", "c": "LOT 1 & LOT 2"},
  "3110915": {"n": "Ertha Miandra", "w": "103421222", "l": "ERTHA WEB_PST42_305", "c": "LOT 1"},
  "3111600": {"n": "Sanrine Kalovao", "w": "103425224", "l": "SANDRINE WEB_PST42_298", "c": "LOT 1"},
  "3111612": {"n": "Stacy Jennia Rahelisoa", "w": "103424295", "l": "Stacy WEB_PST42_269", "c": "LOT 1"},
  "3114479": {"n": "Michel Kenny Urshel", "w": "103437229", "l": "Kenny WEB_PST42_266", "c": "LOT 1"},
  "3123451": {"n": "Hermannie Claudia RahJaoarisoa", "w": "103704152", "l": "CLAUDIA WEB_PST42_306", "c": "LOT 1"},
  "3126953": {"n": "Laibetandra Francio", "w": "103727003", "l": "Francio WEB_PST42_262", "c": "LOT 1"},
  "3126954": {"n": "Lucie Ella TOTOFENO RASOANANDRASANA", "w": "102950598", "l": "Lucie WEB_PST42_268", "c": "LOT 1"},
  "3126955": {"n": "Randrianirina Marcelline", "w": "103727016", "l": "Marcelline WEB_PST42_263", "c": "LOT 1"},
  "3126956": {"n": "Tovasika Rosette Sorayah", "w": "103726959", "l": "Sorayah WEB_PST42_264", "c": "LOT 1"},
  "3127356": {"n": "Juliana Wendy Bemanjakasoa", "w": "103073223", "l": "Wendy WEB_PST42_261", "c": "LOT 1"},
  "3127957": {"n": "Harena Nomenjanahary Rajaonarivelo", "w": "103733447", "l": "Harena WEB_PST42_276", "c": "LOT 1"},
  "3127958": {"n": "Jeannine Harisoa Remonde Lalatiana", "w": "103733421", "l": "Lalatina WEB_PST42_279", "c": "LOT 1"},
  "3127959": {"n": "Tidahy Philippe Nicolas", "w": "103733364", "l": "Nicolas WEB_PST42_277", "c": "LOT 1"},
  "3127960": {"n": "Chan Way Nambinintsoa Ashley", "w": "103733459", "l": "Ashley WEB_PST42_281", "c": "LOT 1"},
  "3127961": {"n": "Andriamirify Bevelo Raphael Josué", "w": "103733480", "l": "Raphael WEB_PST42_275", "c": "LOT 1"},
  "3127962": {"n": "Zefania Pamela Rafanomezantsoa", "w": "103733343", "l": "Zefania WEB_PST42_278", "c": "LOT 1"},
  "3127963": {"n": "Monja Ashley Johan", "w": "103733397", "l": "Johan WEB_PST42_283", "c": "LOT 1"},
  "3128094": {"n": "Ibrahim Saida", "w": "103734132", "l": "Saida WEB_PST42_265", "c": "LOT 1"},
  "3128095": {"n": "Djemine Fong Lianah Rafanomezantsoa", "w": "103734107", "l": "Lianah WEB_PST42_284", "c": "LOT 1"},
  "3128096": {"n": "Randriatsimiavona Celestin Sylvandric", "w": "103734099", "l": "Sylvandric WEB_PST42_282", "c": "LOT 1"},
  "3128097": {"n": "Rasoanjanahary Guilory Chancia", "w": "103734158", "l": "Chancia WEB_PST42_259", "c": "LOT 1"},
  "3128099": {"n": "Botou Ella Augustus", "w": "103734105", "l": "Ella WEB_PST42_286", "c": "LOT 1"},
  "3128100": {"n": "Razafindranala Bency Ornella", "w": "103734110", "l": "Ornella WEB_PST42_285", "c": "LOT 1"},
  "3128101": {"n": "Mahilo Jeanny Clarkson", "w": "103734125", "l": "Jeanny WEB_PST42_274", "c": "LOT 1"},
  "3128465": {"n": "Juliano Chariffe Abdoul", "w": "103736280", "l": "Juliano WEB_PST42_288", "c": "LOT 1"},
  "3128466": {"n": "Annie Fabricia HERINIAINA", "w": "103736270", "l": "Annie WEB_PST42_289", "c": "LOT 1"},
  "3128467": {"n": "Madiomanana Mc Baldwing", "w": "103736251", "l": "Baldwing WEB_PST42_287", "c": "LOT 1"},
  "3128813": {"n": "Lai-Waindi Dornellas Ravoniarisoa", "w": "103737028", "l": "Waindi WEB_PST42_291", "c": "LOT 1"},
  "3128814": {"n": "Randriambololona Rado Famonjena", "w": "103737042", "l": "Rado WEB_PST42_290", "c": "LOT 1"},
  "3134086": {"n": "Fils Rivaldo Steph Rajaona", "w": "103766419", "l": "RIVALDO WEB_PST42_300", "c": "LOT 1"},
  "3134087": {"n": "Njariny Yoann Rabenasolo", "w": "103766882", "l": "YOANN WEB_PST42_293", "c": "LOT 1"},
  "3134089": {"n": "Rakoto Harison Fiaroaina Efraima", "w": "103766427", "l": "EFRAIMA WEB_PST42_299", "c": "LOT 1"},
  "3134090": {"n": "Jessica Ny Harena", "w": "103766887", "l": "JESSICA WEB_PST42_294", "c": "LOT 1"},
  "3134091": {"n": "Siou Lane Davina Mong", "w": "103766440", "l": "DAVINA WEB_PST42_303", "c": "LOT 1"},
  "3134092": {"n": "Jaoriziky Juani Rostow Lagera", "w": "103766434", "l": "JUANI WEB_PST42_302", "c": "LOT 1"},
  "3134094": {"n": "Ariniaina Arimanana Manovosoa", "w": "103766932", "l": "ARINIAINA WEB_PST42_304", "c": "LOT 1"},
  "3134095": {"n": "Celah Baseline Ranaivoarison", "w": "103767220", "l": "CELAH WEB_PST42_295", "c": "LOT 1"},
  "3134096": {"n": "Rakotomahazo Valitia Oras", "w": "103766411", "l": "ORAS WEB_PST42_301", "c": "LOT 1"},
  "3134097": {"n": "Anjaratiana Sariaka Randriamalala", "w": "103766941", "l": "SARIAKA WEB_PST42_296", "c": "LOT 1"},
};
const LISTE_ACTIVE_BY_WD = {
  "102544852": "3031509",
  "102545588": "3062099",
  "102545589": "3062125",
  "102545591": "3062156",
  "102545623": "3062132",
  "102545640": "3039397",
  "102545799": "3039679",
  "102547323": "3039652",
  "102547425": "3062147",
  "102547841": "3062096",
  "102549707": "3062120",
  "102549809": "3062106",
  "102550054": "3062135",
  "102550241": "3038054",
  "102551807": "3062145",
  "102552385": "3062151",
  "102552673": "3062150",
  "102553660": "3062131",
  "102553739": "3062118",
  "102553755": "3062139",
  "102553780": "3039576",
  "102555776": "3039484",
  "102555846": "3063920",
  "102557567": "3062130",
  "102560090": "3039572",
  "102560990": "3062126",
  "102561331": "3062153",
  "102561626": "3062097",
  "102565268": "3062092",
  "102565468": "3062128",
  "102568444": "3062121",
  "102569387": "3062127",
  "102572024": "3062133",
  "102572433": "3062113",
  "102572933": "3062112",
  "102572957": "3062116",
  "102573444": "3062146",
  "102615559": "3062095",
  "102617386": "3062144",
  "102617391": "3062140",
  "102617405": "3062094",
  "102617406": "3062119",
  "102617416": "3062137",
  "102617417": "3062142",
  "102617418": "3062136",
  "102617420": "3062114",
  "102617423": "3062115",
  "102618417": "3039770",
  "102627123": "3039580",
  "102888024": "3062679",
  "102949511": "3086232",
  "102950598": "3126954",
  "102982447": "3035987",
  "103012646": "3037642",
  "103031058": "3039835",
  "103031059": "3039944",
  "103031257": "3039848",
  "103052783": "3044913",
  "103073223": "3127356",
  "103083172": "3059116",
  "103238933": "3083705",
  "103282921": "3090275",
  "103326309": "3096421",
  "103326320": "3096375",
  "103336079": "3097848",
  "103414366": "3109651",
  "103414381": "3109654",
  "103421206": "3110909",
  "103421222": "3110915",
  "103424295": "3111612",
  "103425224": "3111600",
  "103437229": "3114479",
  "103704152": "3123451",
  "103726959": "3126956",
  "103727003": "3126953",
  "103727016": "3126955",
  "103733343": "3127962",
  "103733364": "3127959",
  "103733397": "3127963",
  "103733421": "3127958",
  "103733447": "3127957",
  "103733459": "3127960",
  "103733480": "3127961",
  "103734099": "3128096",
  "103734105": "3128099",
  "103734107": "3128095",
  "103734110": "3128100",
  "103734125": "3128101",
  "103734132": "3128094",
  "103734158": "3128097",
  "103736251": "3128467",
  "103736270": "3128466",
  "103736280": "3128465",
  "103737028": "3128813",
  "103737042": "3128814",
  "103766411": "3134096",
  "103766419": "3134086",
  "103766427": "3134089",
  "103766434": "3134092",
  "103766440": "3134091",
  "103766882": "3134087",
  "103766887": "3134090",
  "103766932": "3134094",
  "103766941": "3134097",
  "103767220": "3134095"
};
const LISTE_ACTIVE_BY_CIVIL = {
  "abdallahkadafi": "3062146",
  "andolalainakantonomenjanahary": "3062131",
  "andriamihajaandrealauriane": "3062096",
  "andriamirifybeveloraphaeljosue": "3127961",
  "anjaratianasariakarandriamalala": "3134097",
  "anniefabriciaheriniaina": "3128466",
  "anrianomenisoanorettealida": "3062115",
  "ariniainaarimananamanovosoa": "3134094",
  "bakoharinirinacreticiafrindie": "3096421",
  "bayantyasmine": "3090275",
  "beguexavieralberto": "3062126",
  "botouellaaugustus": "3128099",
  "celahbaselineranaivoarison": "3134095",
  "chanwaynambinintsoaashley": "3127960",
  "djeminefonglianahrafanomezantsoa": "3128095",
  "erthamiandra": "3110915",
  "fanevasoabakolimalalaelisa": "3039770",
  "felantsoaaimeephilippinerabearisoa": "3039652",
  "fiadanafanirisoalouisa": "3062150",
  "filsrivaldostephrajaona": "3134086",
  "ghioumarinaldi": "3062130",
  "gregoirenellyaline": "3039572",
  "hanoscahuguetterakotondrazaka": "3109651",
  "harenanomenjanaharyrajaonarivelo": "3127957",
  "harinarivoaniciabrigitte": "3062121",
  "hermannieclaudiarahjaoarisoa": "3123451",
  "ibrahimsaida": "3128094",
  "jaorizikyjuanirostowlagera": "3134092",
  "jeanneharisoacandhyrazafindrabe": "3039580",
  "jeannineharisoaremondelalatiana": "3127958",
  "jessicanyharena": "3134090",
  "jhonsonericarandriananahary": "3038054",
  "julianawendybemanjakasoa": "3127356",
  "julianochariffeabdoul": "3128465",
  "kotoshaiha": "3062142",
  "laibetandrafrancio": "3126953",
  "laiwaindidornellasravoniarisoa": "3128813",
  "lauhenriellelaurenealexina": "3062145",
  "lekamisynicolas": "3039576",
  "lenkanacarimmyernest": "3062151",
  "leonardcledorica": "3059116",
  "leoncintsilahosana": "3044913",
  "lucieellatotofenorasoanandrasana": "3126954",
  "madiomananamcbaldwing": "3128467",
  "mahilojeannyclarkson": "3128101",
  "manuelharmelyfrancky": "3062112",
  "marielouiseodetterazanamiaja": "3039397",
  "marinelyadlonnejessica": "3062120",
  "mariusandrianantenaina": "3109654",
  "marolahylucieleinathomas": "3062147",
  "michelkennyurshel": "3114479",
  "monjaashleyjohan": "3127963",
  "nambinintsoajennia": "3062125",
  "nantenainaherikantooliviarazafiarisoa": "3086232",
  "nasserdinnemohamady": "3062135",
  "njarinyyoannrabenasolo": "3134087",
  "nomentsitohajeiel": "3037642",
  "raharisonfanomezanalalatiana": "3062116",
  "rajaonarivoandriamaheryzafindralambo": "3062092",
  "rakotoarisonmihajasoaparidamirindra": "3062156",
  "rakotoharisonfiaroainaefraima": "3134089",
  "rakotomahazovalitiaoras": "3134096",
  "rakotomahefaraibechristianamurielle": "3039484",
  "rakotondrasoaharilalao": "3062127",
  "rakotondrasoazofanoelanovak": "3062119",
  "ralaivoavyoshea": "3097848",
  "ralijaonaherinandrasanafwilliam": "3062133",
  "ramananandrovolabriniellahjoseph": "3062136",
  "ramisyyvettefrancella": "3039679",
  "ranaivoharivelorovaniaina": "3062139",
  "ranaivosonsafidinomenafitiaesperance": "3062097",
  "randriambololonaradofamonjena": "3128814",
  "randrianirinamarcelline": "3126955",
  "randriantsalamanirinamichella": "3062132",
  "randriatsimiavonacelestinsylvandric": "3128096",
  "randriatsitoainaambinintsoaclaudio": "3062113",
  "rasamyandreaaline": "3062118",
  "rasoamalalacarineedminaminogie": "3063920",
  "rasoanjanaharyguilorychancia": "3128097",
  "ravelomananasilvere": "3035987",
  "raveloniainasarobidy": "3062128",
  "ravoniarisoairatraliantsoa": "3062137",
  "razafiarimanitraminohasinamathamirantsoa": "3062106",
  "razafimanantsoaanjaratojoniaina": "3096375",
  "razafiminolalainafaliana": "3031509",
  "razafinandrasanarominaanahi": "3062144",
  "razafindrafaramarieolivia": "3062095",
  "razafindramiadanamariekenia": "3062099",
  "razafindranalabencyornella": "3128100",
  "razanatinahenintsoasitrakamichaelah": "3062140",
  "sabemariechrystelle": "3062114",
  "sanrinekalovao": "3111600",
  "savavysorencine": "3039835",
  "sioulanedavinamong": "3134091",
  "stacyjenniarahelisoa": "3111612",
  "takidykevin": "3062679",
  "tianjarasoanadineemma": "3083705",
  "tidahyphilippenicolas": "3127959",
  "totofabriciaelodie": "3039848",
  "tovasikarosettesorayah": "3126956",
  "tsiambaninadieudonnepaulrivaldo": "3062094",
  "veloguillaumeeric": "3062153",
  "vouavejericoeliocarlos": "3110909",
  "zafinambininaaimeefrancisca": "3039944",
  "zefaniapamelarafanomezantsoa": "3127962"
};
const LISTE_ACTIVE_BY_LAST = {
  "abdallah": "3062146",
  "andolalaina": "3062131",
  "andriamihaja": "3062096",
  "andriamirify": "3127961",
  "anjaratiana": "3134097",
  "annie": "3128466",
  "anrianomenisoa": "3062115",
  "ariniaina": "3134094",
  "bako": "3096421",
  "bayant": "3090275",
  "begue": "3062126",
  "botou": "3128099",
  "celah": "3134095",
  "chan": "3127960",
  "djemine": "3128095",
  "ertha": "3110915",
  "fanevasoa": "3039770",
  "felantsoa": "3039652",
  "fiadana": "3062150",
  "fils": "3134086",
  "ghiouma": "3062130",
  "gregoire": "3039572",
  "hanosca": "3109651",
  "harena": "3127957",
  "harinarivo": "3062121",
  "hermannie": "3123451",
  "ibrahim": "3128094",
  "jaoriziky": "3134092",
  "jeanne": "3039580",
  "jeannine": "3127958",
  "jessica": "3134090",
  "jhonson": "3038054",
  "juliana": "3127356",
  "juliano": "3128465",
  "koto": "3062142",
  "lai-waindi": "3128813",
  "laibetandra": "3126953",
  "lau": "3062145",
  "lekamisy": "3039576",
  "lenkana": "3062151",
  "leonard": "3059116",
  "leoncin": "3044913",
  "lucie": "3126954",
  "madiomanana": "3128467",
  "mahilo": "3128101",
  "manuel": "3062112",
  "marie": "3039397",
  "marinely": "3062120",
  "marius": "3109654",
  "marolahy": "3062147",
  "michel": "3114479",
  "monja": "3127963",
  "nambinintsoa": "3062125",
  "nantenaina": "3086232",
  "nasserdinne": "3062135",
  "njariny": "3134087",
  "nomentsitoha": "3037642",
  "raharison": "3062116",
  "rajaonarivo": "3062092",
  "rakoto": "3134089",
  "rakotoarison": "3062156",
  "rakotomahazo": "3134096",
  "rakotomahefaraibe": "3039484",
  "ralaivoavy": "3097848",
  "ralijaona,": "3062133",
  "ramananandrovola": "3062136",
  "ramisy": "3039679",
  "ranaivoharivelo": "3062139",
  "ranaivoson": "3062097",
  "randriambololona": "3128814",
  "randrianirina": "3126955",
  "randriantsalama": "3062132",
  "randriatsimiavona": "3128096",
  "randriatsitoaina": "3062113",
  "rasamy": "3062118",
  "rasoamalala": "3063920",
  "rasoanjanahary": "3128097",
  "ravelomanana": "3035987",
  "raveloniaina": "3062128",
  "ravoniarisoa": "3062137",
  "razafiarimanitra": "3062106",
  "razafimanantsoa": "3096375",
  "razafimino": "3031509",
  "razafinandrasana": "3062144",
  "razafindrafara": "3062095",
  "razafindramiadana": "3062099",
  "razafindranala": "3128100",
  "razanatina": "3062140",
  "sabe": "3062114",
  "sanrine": "3111600",
  "savavy": "3039835",
  "siou": "3134091",
  "stacy": "3111612",
  "takidy": "3062679",
  "tianjarasoa": "3083705",
  "tidahy": "3127959",
  "toto": "3039848",
  "tovasika": "3126956",
  "tsiambanina": "3062094",
  "velo": "3062153",
  "vouave": "3110909",
  "zafinambinina": "3039944",
  "zefania": "3127962"
};

/* Résout le Nice ID actuel d'un enregistrement planning via la Liste Active.
   Priorité aux clés stables : 1. Workday ID, 2. nom civil complet, 3. Nice ID
   (recyclé lors des recréations de comptes), 4. nom de famille unique avec
   garde sur l'initiale du prénom (évite les faux positifs managers). */
/* Tokens alphanumériques d'un nom : gère « Nom, Prénom » (planning Workday,
   souvent tronqué : « AndreaL ») comme « Prénom Nom » (Liste Active), les
   apostrophes, tirets et majuscules collées. */
function laToks(s) {
  return norm(s).split(/[^a-z0-9]+/).filter(Boolean);
}
function laLcp(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }
function laSubseq(a, b) { let i = 0; for (const ch of b) { if (ch === a[i]) i++; if (i >= a.length) return true; } return i >= a.length; }
/* Cohérence nom planning ↔ entrée Liste Active : le nom de famille du planning
   (parfois composé : « Bayantmadagascar ») doit recouper un token de l'entrée,
   et le reste du nom la troncature/sous-séquence du reste (Workday tronque et
   colle : « AndreaL », typos « HnintsoaS » / « Henintsoa »). */
function laCoheres(entryName, recName) {
  const toks = laToks(entryName);
  if (!toks.length) return true;
  const parts = norm(recName).split(',');
  const recLast = laToks(parts[0] || '').join('');
  if (!recLast) return true;
  const hit = toks.findIndex(t => t === recLast
    || (t.length >= 4 && recLast.startsWith(t))
    || (recLast.length >= 4 && t.startsWith(recLast)));
  if (hit < 0) return false;
  const rest = toks.filter((t, i) => i !== hit).join('');
  const recFirst = laToks(parts.slice(1).join(' ')).join('');
  if (!recFirst || !rest) return true;
  return rest.startsWith(recFirst) || recFirst.startsWith(rest)
    || toks.some((t, i) => i !== hit && (t.startsWith(recFirst) || recFirst.startsWith(t)))
    || laLcp(recFirst, rest) >= 3
    || laSubseq(recFirst, rest) || laSubseq(rest, recFirst);
}
/* Cohérence du NOM DE FAMILLE uniquement : les identités IEX tronquent les
   prénoms ou utilisent des alias (« Nore », « AlfaChr ») et comportent des
   fautes (« Andrianomenisoa » pour « ANRIANOMENISOA »). Le Nice ID est la clé
   forte ; on exige seulement que le nom de famille ne contredise pas l'entrée
   Liste Active (garde anti-ID-recyclé préservée). */
function laLastCoheres(entryName, recName) {
  const toks = laToks(entryName);
  if (!toks.length) return true;
  const recLast = laToks(norm(recName).split(',')[0] || '').join('');
  if (!recLast) return true;
  if (recLast.length < 4) return toks.some(t => t === recLast);
  return toks.some(t => t === recLast
    || (t.length >= 4 && recLast.startsWith(t))
    || (recLast.length >= 4 && t.startsWith(recLast))
    || (Math.min(t.length, recLast.length) >= 4 && (laSubseq(t, recLast) || laSubseq(recLast, t)))
    || laLcp(t, recLast) >= 5);
}
function niceFromListeActive(rec) {
  const wd = String((rec && rec.wd) || '').trim();
  if (wd && LISTE_ACTIVE_BY_WD[wd]) return LISTE_ACTIVE_BY_WD[wd];
  const full = normName(String((rec && rec.name) || ''));
  if (full && LISTE_ACTIVE_BY_CIVIL[full]) return LISTE_ACTIVE_BY_CIVIL[full];
  const nice = String((rec && rec.nice) || '');
  // Garde anti-ID-recyclé : si le nom du planning contredit l'entrée Liste
  // Active, ce Nice ID a été réattribué → on continue sur les autres clés.
  if (nice && LISTE_ACTIVE_AGENTS[nice] && laLastCoheres(LISTE_ACTIVE_AGENTS[nice].n, String((rec && rec.name) || ''))) return nice;
  const parts = norm(String((rec && rec.name) || '')).split(',');
  if (parts.length > 1) {
    const last = laToks(parts[0]).join('');
    const cand = last && LISTE_ACTIVE_BY_LAST[last];
    if (cand && laCoheres(LISTE_ACTIVE_AGENTS[cand].n, String((rec && rec.name) || ''))) return cand;
  }
  return null;
}

/* Entrée Liste Active d'un enregistrement planning, ou null si manager.
   Base de vérification = planning (horaire/profil) ; la Liste Active ne sert
   qu'au matching (WD / nom civil / Nice ID / nom de famille). */
function listeActiveEntry(rec) {
  if (!rec) return null;
  const la = niceFromListeActive(rec);
  return (la && LISTE_ACTIVE_AGENTS[la]) ? Object.assign({ nice: la }, LISTE_ACTIVE_AGENTS[la]) : null;
}
/* ──────────── Résolution NICE ID à partir du nom Vonage ──────────── */
function resolveNiceId(vonageName) {
    if (!vonageName) return null;
    const key = String(vonageName).trim().toLowerCase();

    // 1. Correspondance exacte
    if (LISTE_ACTIVE_MATCHING[key]) return LISTE_ACTIVE_MATCHING[key];

    // 2. Recherche partielle : clé contient le nom ou vice-versa
    for (const [k, v] of Object.entries(LISTE_ACTIVE_MATCHING)) {
        if (k.includes(key) || key.includes(k)) return v;
    }

    // 3. Fallback : si le nom contient WEB_PST, extraire le numéro et chercher dans les PST IDs
    const pstMatch = key.match(/web_pst(\d+)_(\d+)/i);
    if (pstMatch) {
        const pstId = 'web_pst' + pstMatch[1] + '_' + pstMatch[2];
        if (LISTE_ACTIVE_MATCHING[pstId]) return LISTE_ACTIVE_MATCHING[pstId];
    }

    return null;
}

/* ───────────────────────── 8. TIMELINES VONAGE (jour courant) ───────────────────────── */
/* Extrait le prénom d'un nom STATE Vonage : 'EMMA WEB_PST42_203' → 'EMMA',
   'ANICIA BRIGITTE WEB_PST42_080' → 'ANICIA BRIGITTE'.
   Le suffixe WEB_PST42_XXX est un ID interne Vonage, pas utile pour le matching. */
function stateFirstname(name) {
  const s = String(name || '');
  const m = s.match(/^(.+?)\s+WEB_PST42_\d+/);
  return m ? m[1].trim() : s.split(/\s+/)[0];
}

/* Extrait le prénom d'un nom PROFIL/horaires : 'Andolalaina, KantoNom' → 'KantoNom',
   'Andriamihaja, AndreaL' → 'AndreaL'. Si pas de virgule, prend le 1er token. */
function profilFirstname(name) {
  const s = String(name || '');
  if (s.includes(',')) return s.split(',', 2)[1].trim();
  return s.split(/\s+/)[0];
}

/* Normalisation aggressive pour le matching : minuscules, sans accents, sans espaces.
   'KantoNom' → 'kantonom', 'ANICIA BRIGITTE' → 'aniciciabrigitte' */
const normName = (s) => norm(s).replace(/\s+/g, '');

/* Garde anti-collision prénom (parité avec la garde serveur byFirst) : un
   prénom porté par plusieurs personnes de la Liste Active (ex. deux « Lucie »)
   ne doit jamais servir de clé de fallback Timelines/état live - l'une héritait
   des événements et de l'état de l'autre (EARLYOUT fantôme). Inconnu = refusé,
   même règle que le serveur. */
const laFirstNameAmbiguous = (() => {
  let cache = null;
  return (fn) => {
    if (!fn) return true;
    if (!cache) {
      cache = new Map();
      for (const v of Object.values(LISTE_ACTIVE_AGENTS || {})) {
        for (const tok of laToks(String((v && v.n) || ''))) {
          if (tok.length < 3) continue;
          cache.set(tok, (cache.get(tok) || 0) + 1);
        }
      }
    }
    const c = cache.get(fn);
    return c == null || c > 1;
  };
})();

function syncTimelines() {
  const T = (typeof STATE !== 'undefined') ? STATE.agent_timelines : null;
  // Correction : le collector pousse api_error (pas error). On l'accepte comme
  // erreur valide, sinon on garde le message par défaut.
  if (!T || !Array.isArray(T.agents)) {
    S.tl.ok = false;
    S.tl.err = (T && (T.api_error || T.error)) ? (T.api_error || T.error) : 'Timelines non reçues du collector';
    return false;
  }
  const stamp = T.server_ts || 0;
  S.tl.ok = true; S.tl.err = T.api_error || '';
  S.tl.age = stamp ? (Date.now() / 1000 - stamp) : null;
  if (S.tl.ts === stamp && S.tl.map.size) return false;
  S.tl.ts = stamp;
  // Bornes du jour courant (fuseau du dashboard) : une timeline ne doit jamais
  // mélanger des événements d'une autre date - un événement qui déborde de
  // minuit est borné au jour affiché (l'agent était déjà connecté à 00:00).
  const tz = tzName(), dISO = todayISO(tz);
  const d0 = toAbs(dISO, 0, tz), d1 = toAbs(dISO, 1440, tz);
  const map = new Map();        // clé = agentId (agentNumber Vonage, ex. "20090")
  const wdMap = new Map();      // clé = Workday ID résolu via LISTE_ACTIVE_MATCHING (ex. "3083705")
  const nameMap = new Map();    // clé = prénom normalisé (fallback ultime si pas dans la liste)
  for (const a of T.agents) {
    const evs = (a.timeline || []).filter(e => !e.lo && e.s);
    if (!evs.length) continue;
    const ivsAll = evs.map(e => { const s = Date.parse(e.s); return [s, s + (e.d || 0)]; }).filter(x => !isNaN(x[0]));
    if (!ivsAll.length) continue;
    ivsAll.sort((x, y) => x[0] - y[0]);
    const ivs = ivsAll.filter(x => x[1] > d0 && x[0] < d1).map(x => [Math.max(x[0], d0), Math.min(x[1], d1)]);
    if (ivs.length) {
      ivs.sort((x, y) => x[0] - y[0]);
      const dayEvs = (a.timeline || []).filter(e => {
        if (!e || !e.s) return false;
        const s = Date.parse(e.s);
        return !isNaN(s) && s < d1 && (s + (e.d || 0) > d0 || (s >= d0 && (e.d || 0) === 0));
      });
      const entry = { first: ivs[0][0], last: Math.max(...ivs.map(x => x[1])), ivs, sum: a.summary || {}, name: a.name, evs: dayEvs };
      map.set(String(a.agentId), entry);
      // Index secondaire : résoudre le WD depuis le nom Vonage via LISTE_ACTIVE_MATCHING
      // C'est nécessaire car agentNumber Vonage (20090) ≠ WD du PROFIL_AGENT (3083705)
      const wd = typeof resolveNiceId === 'function' ? resolveNiceId(a.name) : null;
      if (wd && !wdMap.has(String(wd))) wdMap.set(String(wd), entry);
      // Index tertiaire : prénom normalisé (ex. "emma") pour fallback
      const fn = normName(stateFirstname(a.name || ''));
      if (fn && !laFirstNameAmbiguous(fn) && !nameMap.has(fn)) nameMap.set(fn, entry);
    }
  }
  S.tl.map = map;
  S.tl.wdMap = wdMap;
  S.tl.nameMap = nameMap;
  // Correction : si api_error est set ET la map est vide → ok=false pour
  // que connStatus retourne NODATA au lieu de MISSING pour tous les agents.
  if (map.size === 0 && S.tl.err) S.tl.ok = false;
  return true;
}
/* Recherche robuste d'une entrée timeline pour un rec planning.
   Stratégie en 3 étapes :
   1. Lookup direct par agentNumber Vonage (agentNumber = WD si collector scrape la bonne équipe)
   2. Lookup par WD résolu via LISTE_ACTIVE_MATCHING (rec.nice = WD du planning XLSX)
   3. Lookup par prénom normalisé (fallback ultime si pas dans la liste) */
function tlLookupForRec(rec) {
  const idKey = String(rec.wd || rec.nice || '');
  if (idKey && S.tl.map.has(idKey)) return S.tl.map.get(idKey);
  if (idKey && S.tl.wdMap && S.tl.wdMap.has(idKey)) return S.tl.wdMap.get(idKey);
  // Résolution via la Liste Active : le Nice ID du planning peut être obsolète
  // (compte recréé, extraction ancienne) alors que le Workday/nom restent justes
  const la = typeof niceFromListeActive === 'function' ? niceFromListeActive(rec) : null;
  if (la) {
    if (S.tl.map.has(la)) return S.tl.map.get(la);
    if (S.tl.wdMap && S.tl.wdMap.has(la)) return S.tl.wdMap.get(la);
  }
  const fn = normName(profilFirstname(rec.name || ''));
  if (fn && !laFirstNameAmbiguous(fn) && S.tl.nameMap && S.tl.nameMap.has(fn)) return S.tl.nameMap.get(fn);
  return null;
}

function liveState(nice) {
      // MODIFIÉ : chercher aussi via resolveNiceId (matching Liste_Active)
    let a = (typeof STATE !== 'undefined' ? STATE.agents || [] : []).find(x => String(x.agentNumber) === String(nice));
    // Fallback: si pas trouvé par NICE ID, chercher par nom résolu
    if (!a && typeof STATE !== 'undefined' && STATE.agents) {
        // Chercher dans les agents Vonage par nom (le name dans STATE.agents contient le Log Vonage)
        // On compare le NICE ID résolu depuis le nom Vonage
        for (const agent of STATE.agents) {
            const resolved = resolveNiceId(agent.name);
            if (resolved && String(resolved) === String(nice)) {
                a = agent;
                break;
            }
        }
    }
    // Fallback ultime par prénom normalisé
    if (!a && arguments[1]) {
      const fn = normName(profilFirstname(arguments[1]));
      if (fn && !laFirstNameAmbiguous(fn)) a = (STATE.agents || []).find(x => normName(stateFirstname(x.name || '')) === fn);
    }
  if (!a) return null;
  return { state: a.agentState || '', off: typeof isOffline === 'function' ? isOffline(a.agentState) : false };
}

/* Statut de connexion d'une ligne (planning ↔ réalité) */
function connStatus(rec, iso) {
  if (!rec.planned || rec.shiftS == null) return { k: 'NA' };
  const tz = tzName(), tol = +S.cfg.tol || 0;
  const startAbs = toAbs(iso, rec.shiftS, tz), endAbs = rec.shiftE != null ? toAbs(iso, rec.shiftE, tz) : startAbs + 8 * 3600e3;
  // Référence "départ anticipé" = fin du dernier segment PROD planifié (une
  // absence planifiée en fin de shift n'est pas un départ anticipé)
  const prodEnds = (rec.segs || []).filter(s => s.fam === 'PROD' && s.e != null).map(s => toAbs(iso, s.e, tz));
  const refEnd = prodEnds.length ? Math.max(...prodEnds) : endAbs;
  const today = iso === todayISO(tz), now = Date.now();
  let first = null, last = null, live = null;
  const tlKey = String(rec.wd || rec.nice);
  const laNice = typeof niceFromListeActive === 'function' ? niceFromListeActive(rec) : null;
  if (today) {
    if (!S.tl.ok) return { k: 'NODATA', startAbs, endAbs };
    // Map vide (api_error ou journée sans connexion) → NODATA, pas MISSING
    if (S.tl.map.size === 0) return { k: 'NODATA', startAbs, endAbs, err: S.tl.err };
    // Lookup robuste : ID d'abord, puis WD résolu, puis Liste Active, puis prénom
    const t = tlLookupForRec(rec); if (t) { first = t.first; last = t.last; }
    live = liveState(laNice || tlKey, rec.name);
  } else {
    /* Jours passés : AUCUN calcul ni archive locale (localStorage supprimé) -
       les statuts proviennent exclusivement du calcul serveur
       (/api/assiduite/compute, appliqué juste après par applySrvConns).
       En attendant les données serveur : statut PENDING (attente animée),
       jamais une grille « tout le monde absent » calculée localement. */
    return { k: 'PENDING', startAbs, endAbs };
  }
  if (first != null) {
    const delta = Math.round((first - startAbs) / 1000);               // secondes : écart exact affiché HH:MM:SS (tolérance 0)
    let k = delta <= tol * 60 ? 'ONTIME' : 'LATE';
    if (last != null && last >= startAbs && last < refEnd - tol * 60000) {
      if (!today) k = (k === 'LATE' ? 'LATE' : 'EARLYOUT');
      else if (live && live.off && now < refEnd - tol * 60000 && last < now - 60000) k = (k === 'LATE' ? 'LATE' : 'EARLYOUT');
    }
    return { k, delta, first, last, startAbs, endAbs, live };
  }
  if (now < startAbs) return { k: 'UPCOMING', startAbs, endAbs, wait: Math.round((startAbs - now) / 60000) };
  if (now <= startAbs + tol * 60000) return { k: 'DUE', startAbs, endAbs };
  return { k: 'MISSING', startAbs, endAbs, late: Math.round((now - startAbs) / 1000), over: now > endAbs };
}

/* ───────────────────────── 9. DONNÉES DU JOUR ───────────────────────── */
function profilFor(mk) { return S.profils.get(mk) || S.profilAny || null; }
/* ── Calcul serveur des statuts de connexion (affichage iso entre utilisateurs) ──
   GET /api/assiduite/compute : le Worker calcule les statuts (ONTIME/LATE/…)
   avec son horloge et les Timelines du DO au moment de la requête. Le temps réel
   n'est pas affecté : les Timelines restent poussées en continu par le collector
   et les lignes brutes restent rendues localement. Repli : calcul local. */
const ASRV = { cache: new Map(), pending: new Set(), lastFetch: 0 };
const ASRV_MAX_ATTEMPTS = 6;   /* ~1 min de retry auto avant l'état d'erreur explicite */
/* Message humain distinguant « fetch fait mais pas de données » (no_data : la
   journée n'a pas encore été récupérée par le collector) d'une vraie erreur
   (réseau, HTTP, serveur) - les deux ne doivent jamais être confondus. */
function asrvErrLabel(err) {
  const e = String(err || '');
  if (e === 'no_data' || e === 'no_rows') return 'pas encore de données pour cette date (le collector les récupère à la demande)';
  if (/^HTTP\s*4\d\d/.test(e)) return 'requête refusée (' + e + ')';
  if (/^HTTP\s*5\d\d/.test(e) || /Failed to fetch|NetworkError|fetch/i.test(e)) return 'erreur réseau ou serveur (' + e + ')';
  return e || 'erreur inconnue';
}
function srvApiBase() { return (typeof API_BASE !== 'undefined' && API_BASE) ? API_BASE : (window.API_BASE || ''); }
function paintSrv() {
  const el = $('as-srv'); if (!el) return;
  const c = ASRV.cache.get(S.date);
  if (c && c.rows && c.stale && c.at && Date.now() - c.at > 60000) {
    /* Données conservées mais plus rafraîchies depuis > 1 min : on le dit, sans vider l'écran. */
    el.style.color = '#b45309'; el.style.cursor = ''; el.onclick = null;
    el.title = 'Le dernier calcul serveur a échoué (' + asrvErrLabel(c.staleErr) + ') - dernières valeurs valides conservées, nouvelle tentative automatique.';
    el.innerHTML = '<span style="background:#f59e0b"></span>Statuts serveur - MAJ il y a ' + Math.round((Date.now() - c.at) / 60000) + ' min';
  }
  else if (c && c.rows) { el.style.color = '#059669'; el.style.cursor = ''; el.onclick = null; el.title = ''; el.innerHTML = '<span style="background:#10b981"></span>Statuts serveur - iso'; }
  else if (c && c.failed && (c.attempts || 0) >= ASRV_MAX_ATTEMPTS) {
    /* Échec persistant (~1 min) : état d'erreur explicite + relance, jamais une attente infinie. */
    el.style.color = '#be123c'; el.style.cursor = 'pointer';
    const noData = c.err === 'no_data' || c.err === 'no_rows';
    el.title = noData
      ? 'Pas encore de données pour cette date (le collector les récupère à la demande). Cliquez pour relancer.'
      : 'Timelines indisponibles pour cette date (erreur réseau ou serveur). Cliquez pour relancer.';
    el.innerHTML = noData
      ? '<span style="background:#f59e0b"></span>Pas encore de données serveur pour cette date - cliquer pour relancer'
      : '<span style="background:#f43f5e"></span>⚠ Données serveur indisponibles - cliquer pour relancer';
    el.onclick = () => { ASRV.cache.delete(S.date); paintSrv(); fetchAssiduiteCompute(S.date, true); };
  }
  else {
    /* En attente du calcul serveur : animation (point pulsant + barre shimmer),
       jamais de texte figé ni de chiffres calculés localement. */
    el.style.color = 'var(--muted,#64748b)'; el.style.cursor = ''; el.onclick = null;
    el.title = 'Calcul serveur en cours - les chiffres s\'afficheront dès l\'arrivée des données';
    el.innerHTML = '<span style="background:#f59e0b;animation:au-pulse 1.2s infinite"></span><span class="wait-spin" style="width:10px;height:10px;border-width:2px;vertical-align:middle;display:inline-block"></span> Calcul serveur…';
  }
}
/* Échec d'un rafraîchissement : si des données serveur valides existent déjà, on les GARDE
   (marquées stale) au lieu de les remplacer par une entrée vide - sinon la carte KPI repasse
   en « calcul serveur en cours » + taux binaire incorrect à chaque requête ratée (clignotement).
   L'état d'erreur explicite ne concerne que les dates qui n'ont encore jamais reçu de données. */
function asrvFail(iso, prev, err) {
  if (prev && prev.rows) ASRV.cache.set(iso, Object.assign({}, prev, { stale: true, staleErr: err }));
  else ASRV.cache.set(iso, { rows: null, byKey: null, failed: true, attempts: ((prev && prev.attempts) || 0) + 1, err });
}
/* Garde-fou tant que le Worker distant n'est pas redéployé : une déconnexion
   antérieure au début du shift n'est pas un départ anticipé. */
function fixEarlyOut(conn) {
  if (conn && conn.k === 'EARLYOUT' && conn.last != null && conn.startAbs != null && conn.last < conn.startAbs) {
    return Object.assign({}, conn, { k: conn.delta > 0 ? 'LATE' : 'ONTIME' });
  }
  return conn;
}
function fetchAssiduiteCompute(iso, force) {
  if (!iso || !srvApiBase()) return Promise.resolve(null);
  if (ASRV.pending.has(iso)) return Promise.resolve(null);
  const prev = ASRV.cache.get(iso);
  /* Une journée passée doit être récupérée par le collector à la demande
     (1 à 2 cycles) : retry auto toutes les ~10 s. Après ~1 min d'échecs
     consécutifs on bascule sur un état d'erreur explicite (plus d'attente
     infinie), avec bouton de relance manuelle. */
  const giveUp = !!(prev && prev.failed && (prev.attempts || 0) >= ASRV_MAX_ATTEMPTS);
  if (giveUp && !force) return Promise.resolve(null);
  if (!force && Date.now() - (ASRV.lastFetch || 0) < 10000) return Promise.resolve(null);
  ASRV.lastFetch = Date.now();
  ASRV.pending.add(iso);
  return fetch(srvApiBase() + '/api/assiduite/compute?date=' + encodeURIComponent(iso), { cache: 'no-store' })
    .then(r => {
      if (!r.ok) return r.json().catch(() => ({})).then(j => { const e = new Error('HTTP ' + r.status); e.code = (j && j.error) || ''; throw e; });
      return r.json();
    })
    .then(j => {
      /* src absent = le serveur n'a pas (encore) de Timelines pour cette date :
         ne JAMAIS appliquer une grille « tout le monde absent » - on reste en
         récupération (le collector fetch la journée à la demande, retry auto). */
      if (j && j.date === iso && Array.isArray(j.rows) && (j.src || j.date === todayISO(tzName()))) {
        const byKey = new Map();
        j.rows.forEach(row => { if (row && row.conn) { row.conn = fixEarlyOut(row.conn); byKey.set(String(row.laNice || row.nice), row); byKey.set(String(row.nice), row); } });
        /* MAJ silencieuse : un kpi absent de la réponse ne doit pas effacer le dernier kpi valide. */
        ASRV.cache.set(iso, { rows: j.rows, byKey, kpi: j.kpi || (prev && prev.kpi) || null, failed: false, attempts: 0, at: Date.now() });
      } else asrvFail(iso, prev, (j && j.error) || 'no_data');
      paintSrv();
      if (iso === S.date) render();
      return j || null;
    })
    .catch(e => {
      asrvFail(iso, prev, e.code || e.message || 'error');
      paintSrv();
      if (iso === S.date) render();
      return null;
    })
    .finally(() => ASRV.pending.delete(iso));
}
/* Remplace les conn calculées localement par celles du serveur quand disponibles */
function applySrvConns(iso, recs) {
  const c = ASRV.cache.get(iso);
  if (!c || !c.byKey) return false;
  let hit = 0;
  recs.forEach(r => {
    const row = c.byKey.get(String(r.laNice || r.nice)) || c.byKey.get(String(r.nice));
    if (row && row.conn) { r.conn = fixEarlyOut(row.conn); r.real = row.real || []; hit++; }
  });
  return hit > 0;
}

function dayRecords(iso) {
  const mk = monthKeyOf(iso), plan = S.plans.get(mk), prof = profilFor(mk);
  const dm = plan ? plan.byDate.get(iso) : null;
  const out = [];
  const used = new Set();
  // Base de vérification = planning (horaire) ; la Liste Active ne sert qu'au
  // matching : nom complet à afficher et exclusion des managers (absents de la liste)
  if (dm) dm.forEach(rec => {
    const la = listeActiveEntry(rec);
    if (!la) return;                                                   // pas dans la Liste Active → manager, exclu
    if (used.has(la.nice)) return;                                     // déjà couvert (doublon d'ID obsolète + actuel)
    used.add(rec.nice); used.add(la.nice);                             // dédoublonnage même si le Nice ID planning est obsolète
    const p = prof ? prof.get(rec.nice) : null;
    out.push(Object.assign({}, rec, { inProfil: prof ? (prof.has(rec.nice) || prof.has(la.nice)) : null, wd: (p && p.wd) || la.w || '', name: la.n, laNice: la.nice }));
  });
  if (prof) prof.forEach(p => {
    if (used.has(p.nice)) return;
    const la = listeActiveEntry(p);
    if (!la) return;                                                   // manager → exclu
    if (used.has(la.nice)) return;                                     // déjà couvert par une ligne planning sous un autre ID
    used.add(p.nice); used.add(la.nice);
    out.push({ nice: p.nice, name: la.n, wd: p.wd || la.w || '', proj: null, date: iso, shiftS: null, shiftE: null, segs: [], fam: 'NOPLAN', flags: [], obs: '-', com: '-', actMain: '', planned: false, inProfil: true, prodMin: 0, laNice: la.nice });
  });
  out.forEach(r => { r.conn = connStatus(r, iso); });
  applySrvConns(iso, out);
  return out;
}

/* ───────────────────────── 10. FILTRES ───────────────────────── */
function matches(r, skip) {
  const f = S.filters;
  if (skip !== 'q' && f.q) { const q = norm(f.q); if (!(norm(r.name).includes(q) || String(r.nice).includes(q) || String(r.wd || '').includes(q))) return false; }
  if (skip !== 'fam' && f.fam.size) {
    const absSel = f.fam.has('ABS_J') || f.fam.has('ABS_NJ');
    if (!f.fam.has(r.fam) && !(absSel && r.conn && r.conn.k === 'MISSING')) return false;
  }
  if (skip !== 'act' && f.act.size && !r.segs.some(s => f.act.has(s.key)) ) return false;
  if (skip !== 'obs' && f.obs.size && !f.obs.has(r.obs)) return false;
  if (skip !== 'com' && f.com.size && !f.com.has(r.com)) return false;
  if (skip !== 'proj' && f.proj.size && !f.proj.has(r.proj || '-')) return false;
  if (skip !== 'conn' && f.conn.size && !f.conn.has(r.conn.k)) return false;
  if (skip !== 'time') {
    if (f.from) { const m = hm(f.from); if (r.shiftS == null || r.shiftS < m) return false; }
    if (f.to) { const m = hm(f.to); if (r.shiftS == null || r.shiftS > m) return false; }
  }
  if (skip !== 'flagged' && f.flagged) { if (!(r.flags.length || ['LATE', 'MISSING', 'EARLYOUT'].includes(r.conn.k) || ['ABS_J', 'ABS_NJ', 'RETARD', 'DEPART'].includes(r.fam) || r.inProfil === false)) return false; }
  return true;
}
const hm = (s) => { const m = String(s).match(/(\d{1,2}):(\d{2})/); return m ? +m[1] * 60 + +m[2] : 0; };
function activeFilterCount() { const f = S.filters; return (f.q ? 1 : 0) + f.fam.size + f.act.size + f.obs.size + f.com.size + f.proj.size + f.conn.size + (f.from ? 1 : 0) + (f.to ? 1 : 0) + (f.flagged ? 1 : 0); }

/* ───────────────────────── 11. RENDU ───────────────────────── */
const badge = (fam, txt) => { const F = FAMILIES[fam] || FAMILIES.AUTRE; return `<span class="as-badge" style="background:${F.soft};color:${F.text};border-color:${F.color}55">${esc(txt || F.label)}</span>`; };
const cbadge = (k, txt) => { const C = CONN[k] || CONN.NA; return `<span class="as-badge" style="background:${C.soft};color:${C.text};border-color:${C.color}66${k === 'PENDING' ? ';animation:au-pulse 1.2s infinite' : ''}">${esc(txt || C.label)}</span>`; };

function buildShell() {
  const root = $('as-root'); if (!root || S.built) return;
  root.innerHTML = `
  <div class="as-card as-card-top">
    <div class="as-toolbar">
      <div class="as-title-blk">
        <span class="as-title">Check assiduité</span>
      </div>
      <div class="as-datenav">
        <button class="as-btn as-btn-ico" data-act="prev" title="Jour précédent" aria-label="Jour précédent"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg></button>
        <input id="as-date" type="date" class="as-input as-mono" />
        <button class="as-btn as-btn-ico" data-act="next" title="Jour suivant" aria-label="Jour suivant"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></button>
        <button class="as-btn as-btn-dark" data-act="today">Aujourd'hui</button>
      </div>
      <div id="as-datelabel" class="as-datelabel"></div>
      <span id="as-srv" class="as-srv-inline"><span style="background:#94a3b8"></span>Statuts serveur…</span>
      <div class="flex-1"></div>
      <label class="as-lbl">Fuseau
        <select id="as-tz" class="as-input"><option value="paris">Paris</option><option value="mada">Madagascar</option></select></label>
      <button class="as-btn as-btn-exp" data-act="export"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>Export CSV</button>
    </div>
    <div id="as-strip" class="as-strip"></div>
    <div id="as-status" class="as-status"></div>
  </div>
  <div id="as-kpis"></div>
  <div class="as-bento">
    <div id="as-dist" class="as-card as-s5"></div>
    <div id="as-staffing" class="as-card as-s7"></div>
    <div id="as-cover" class="as-card as-s12"></div>
  </div>
  <div class="as-card">
    <div class="as-filterhead">
      <div class="as-search-wrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <input id="as-q" class="as-input as-search" placeholder="Nom, Nice ID, Workday ID…" />
      </div>
      <label class="as-lbl2">Shift entre <input id="as-from" type="time" class="as-input as-mono" /> et <input id="as-to" type="time" class="as-input as-mono" /></label>
      <label class="as-check"><input id="as-flagged" type="checkbox" /> Anomalies seulement</label>
      <div class="flex-1"></div>
      <span id="as-fcount" class="as-pill-count"></span>
      <button class="as-btn" data-act="togglefacets" id="as-facets-btn">Facettes</button>
      <button class="as-btn" data-act="clear"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>Réinitialiser</button>
    </div>
    <div id="as-qa"></div>
    <div id="as-facets-wrap" class="as-facets-wrap">
      <div id="as-facets" class="as-facets"></div>
    </div>
  </div>
  <div class="as-card">
    <div class="as-viewhead">
      <div class="as-tabs" id="as-views">
        <button data-view="table"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/></svg>Tableau</button>
        <button data-view="gantt"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="6" x2="14" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="6" y1="18" x2="16" y2="18"/></svg>Grille horaire</button>
        <button data-view="groups"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>Par catégorie</button>
        <button data-view="lunch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>Dej par créneau</button>
      </div>
      <div class="flex-1"></div>
      <span id="as-count" class="as-h2"></span>
    </div>
    <div id="as-main"></div>
  </div>`;
  const tzSel = $('as-tz');
  if (tzSel) tzSel.value = S.cfg.tz;   // défaut Madagascar (DEFAULT_CFG.tz) : le navigateur affichait sinon la 1re option (Paris)
  bind();
  S.built = true;
}

function bind() {
  const root = $('as-root');
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act],[data-view],[data-kpi],[data-facet],[data-day],[data-sort],[data-exp],[data-chip],[data-staff]');
    if (!b) return;
    if (b.dataset.staff) return openStaffModal(b.dataset.staff);
    if (b.dataset.act) return action(b.dataset.act);
    if (b.dataset.view) { S.view = b.dataset.view; return render(); }
    if (b.dataset.kpi) { toggleSet(S.filters.fam, b.dataset.kpi); return render(); }
    if (b.dataset.facet) { toggleSet(S.filters[b.dataset.facet], b.dataset.val); return render(); }
    if (b.dataset.day) { setDate(b.dataset.day); return; }
    if (b.dataset.sort) { const k = b.dataset.sort; S.sort = { k, d: S.sort.k === k ? -S.sort.d : 1 }; return render(); }
    if (b.dataset.exp) {
      const k = b.dataset.exp, wasOpen = S.expanded.has(k);
      /* Expand INLINE (comme la version d'origine) : la ligne de détail s'ouvre
         sous l'agent, les données sont répétées vers la DROITE (colonnes) et
         non vers le bas. Scroll préservé : repositionnement de la ligne après
         re-render (top à l'ouverture pour voir l'expansion, position conservée
         à la fermeture). */
      S.expanded.has(k) ? S.expanded.delete(k) : S.expanded.add(k);
      render();
      const row = document.querySelector('[data-exp="' + (window.CSS && CSS.escape ? CSS.escape(k) : k) + '"]');
      if (row) { try { row.scrollIntoView({ block: wasOpen ? 'nearest' : 'start' }); } catch (e) { row.scrollIntoView(); } }
      return;
    }
    if (b.dataset.chip) { applyQuick(b.dataset.chip); return; }
  });
  $('as-date').addEventListener('change', (e) => e.target.value && setDate(e.target.value));
  $('as-tz').addEventListener('change', (e) => { S.cfg.tz = e.target.value; saveCfg(); render(); });
  $('as-q').addEventListener('input', (e) => { S.filters.q = e.target.value; render(true); });
  $('as-from').addEventListener('change', (e) => { S.filters.from = e.target.value; render(); });
  $('as-to').addEventListener('change', (e) => { S.filters.to = e.target.value; render(); });
  $('as-flagged').addEventListener('change', (e) => { S.filters.flagged = e.target.checked; render(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAsModal(); });
}
function toggleSet(set, v) { set.has(v) ? set.delete(v) : set.add(v); }

function toast(m, t, d) { if (typeof window.toast === 'function') window.toast(m, t || 'info', d || 4000); else console.log(m); }

function setDate(iso) { S.date = iso; S.expanded.clear(); const el = $('as-date'); if (el) el.value = iso; loadMonth(monthKeyOf(iso)); render(); paintSrv(); fetchAssiduiteCompute(iso, true); }
function action(a) {
  if (a === 'prev') return setDate(addDays(S.date, -1));
  if (a === 'next') return setDate(addDays(S.date, 1));
  if (a === 'today') return setDate(todayISO(tzName()));
  if (a === 'export') return exportCSV();
  if (a === 'asretry') { ASRV.cache.delete(S.date); paintSrv(); render(); return fetchAssiduiteCompute(S.date, true); }
  if (a === 'togglefacets') {
    const fw = $('as-facets-wrap');
    if (fw) fw.classList.toggle('hidden');
    return;
  }
  if (a === 'clear') { Object.keys(S.filters).forEach(k => { const v = S.filters[k]; if (v instanceof Set) v.clear(); else if (typeof v === 'boolean') S.filters[k] = false; else S.filters[k] = ''; }); ['as-q', 'as-from', 'as-to'].forEach(i => $(i).value = ''); $('as-flagged').checked = false; return render(); }
}
function applyQuick(chip) {
  const f = S.filters;
  ['fam', 'act', 'obs', 'com', 'proj', 'conn'].forEach(k => f[k].clear());
  f.flagged = false; $('as-flagged').checked = false;
  const set = (k, ...v) => v.forEach(x => f[k].add(x));
  switch (chip) {
    case 'all': break;
    case 'prod': set('fam', 'PROD'); break;
    case 'conge': set('fam', 'CONGE'); break;
    case 'do': set('fam', 'DO'); break;
    case 'abs': set('fam', 'ABS_J', 'ABS_NJ'); break;
    case 'late': set('conn', 'LATE'); break;
    case 'missing': set('conn', 'MISSING'); break;
    case 'noplan': set('fam', 'NOPLAN'); break;
    case 'anom': f.flagged = true; $('as-flagged').checked = true; break;
  }
  render();
}

/* ── Barre de statut & contrôles qualité ── */
function paintStatus() {
  const el = $('as-status'); if (!el) return;
  const mk = monthKeyOf(S.date), src = S.src.get(mk) || {}, plan = S.plans.get(mk);
  const parts = [];
  if (S.loading.has(mk)) parts.push(`<span class="as-chip as-chip-info"><span class="spin">↻</span> Chargement ${mk}…</span>`);
  if (src.horaire) parts.push(`<span class="as-chip as-chip-ok" title="${esc(src.horaire.from)} · ${new Date(src.horaire.at).toLocaleTimeString('fr-FR')}">Horaire : ${esc(src.horaire.name)} (${src.horaire.rows} lignes)</span>`);
  if (src.profil) parts.push(`<span class="as-chip as-chip-ok">Profil : ${esc(src.profil.name)} (${src.profil.rows} agents)</span>`);
  else if (profilFor(mk)) parts.push(`<span class="as-chip as-chip-ok">Profil importé (${profilFor(mk).size} agents)</span>`);
  else if (plan) parts.push(`<span class="as-chip as-chip-warn">Profil absent — effectif déduit du planning</span>`);
  if (src.error) parts.push(`<span class="as-chip as-chip-err">${esc(src.error)}</span>`);
  const today = S.date === todayISO(tzName());
  if (today) {
    if (!S.tl.ok) parts.push(`<span class="as-chip as-chip-warn">Timelines indisponibles : ${esc(S.tl.err || 'en attente du collector')}</span>`);
    else if (S.tl.age != null && S.tl.age > 600) parts.push(`<span class="as-chip as-chip-warn">Timelines anciennes (${Math.round(S.tl.age / 60)} min)</span>`);
    else parts.push(`<span class="as-chip as-chip-ok">Timelines live · ${S.tl.map.size} connectés</span>`);
  } else {
    const c = ASRV.cache.get(S.date);
    if (c && c.failed && (c.attempts || 0) >= ASRV_MAX_ATTEMPTS) parts.push(`<span class="as-chip as-chip-err" title="Le collector n'a pas pu récupérer les Timelines de cette date - cliquez sur « Données serveur indisponibles » pour relancer">Connexions : données serveur indisponibles</span>`);
    else parts.push(c && c.byKey ? `<span class="as-chip as-chip-ok">Connexions : calcul serveur (iso)</span>` : `<span class="as-chip as-chip-warn" title="Calcul serveur en cours - aucun calcul local, les chiffres s'afficheront dès l'arrivée des données"><span class="as-srvwait-dot"></span> <span class="wait-spin" style="width:9px;height:9px;border-width:2px;vertical-align:middle;display:inline-block"></span></span>`);
  }
  if (plan && plan.shift) parts.push(`<span class="as-chip as-chip-muted">Colonnes décalées de ${plan.shift}</span>`);
  el.innerHTML = parts.join('');
}
function qualityHtml(recs) {
  const mk = monthKeyOf(S.date), plan = S.plans.get(mk), prof = profilFor(mk);
  if (!plan) return '';
  const notInProfil = prof ? recs.filter(r => r.inProfil === false) : [];
  const noPlan = recs.filter(r => r.fam === 'NOPLAN');
  const un = [...plan.unmapped.values()], inf = [...plan.inferred.values()];
  const items = [];
  if (un.length) items.push(`<b>${un.length} activité(s) absente(s) du mapping</b> (classées « Autre ») : ${un.map(u => `<code>${esc(u.name)}</code> ×${u.n}`).join(', ')}`);
  if (inf.length) items.push(`<b>${inf.length} activité(s) déduite(s) par préfixe</b> : ${inf.map(u => `<code>${esc(u.name)}</code> → ${esc(u.as)} ×${u.n}`).join(', ')}`);
  if (notInProfil.length) items.push(`<b>${notInProfil.length} agent(s) planifié(s) mais absents du Profil Agent</b> : ${notInProfil.slice(0, 15).map(r => esc(r.name || r.nice)).join(', ')}${notInProfil.length > 15 ? '…' : ''}`);
  if (noPlan.length) items.push(`<b>${noPlan.length} agent(s) du Profil sans ligne de planning ce jour</b>`);
  if (plan.dup) items.push(`${plan.dup} ligne(s) en double ignorée(s)`);
  if (!items.length) return '';
  return `<details class="as-quality"><summary>Contrôles qualité des données (${items.length})</summary><ul>${items.map(i => `<li>${i}</li>`).join('')}</ul></details>`;
}

/* ── Bandeau des jours autour de la date ── */
function paintStrip() {
  const el = $('as-strip'); if (!el) return;
  const tz = tzName(), today = todayISO(tz);
  const days = []; for (let i = -7; i <= 7; i++) days.push(addDays(S.date, i));
  el.innerHTML = days.map(d => {
    const mk = monthKeyOf(d), plan = S.plans.get(mk), dm = plan ? plan.byDate.get(d) : null;
    let prod = 0, off = 0, leave = 0;
    if (dm) dm.forEach(r => { if (r.fam === 'PROD') prod++; else if (r.fam === 'DO') off++; else if (r.fam === 'CONGE' || r.fam === 'FERIE') leave++; });
    const dow = dowOf(d), [, , dd] = d.split('-');
    return `<button data-day="${d}" class="as-day ${d === S.date ? 'sel' : ''} ${d === today ? 'today' : ''} ${(dow === 0 || dow === 6) ? 'we' : ''}">
      <span class="as-day-dow">${DAYS_SHORT[dow]}</span><span class="as-day-num">${dd}</span>
      <span class="as-day-n">${dm ? `<b>${prod}</b>` : '·'}</span></button>`;
  }).join('');
}

/* ── KPIs ── */
function kpiCard(label, value, sub, color, key, active, extra) {
  return `<button class="as-kpi ${active ? 'active' : ''}" ${key ? `data-kpi="${key}"` : ''} style="--c:${color}">
    <span class="as-kpi-l">${label}</span><span class="as-kpi-v">${value}</span><span class="as-kpi-s">${sub || ''}</span>${extra || ''}</button>`;
}
function paintKpis(recs, iso) {
  const eff = recs.length, cnt = (f) => recs.filter(r => r.fam === f).length;
  const pct = (n) => eff ? `${Math.round(n / eff * 100)}% de l'effectif` : '';
  const form = cnt('FORM'), dof = cnt('DO'), conge = cnt('CONGE'), ferie = cnt('FERIE'), recup = cnt('RECUP');
  const absj = cnt('ABS_J'), absnj = cnt('ABS_NJ'), noplan = cnt('NOPLAN'), other = cnt('DEMISSION') + cnt('NONPLAN') + cnt('AUTRE');
  const A = (k) => S.filters.fam.has(k);
  // Planifié + aucune connexion à l'heure du début (tolérance incluse) = absent
  const missingLive = recs.filter(r => r.planned && r.shiftS != null && r.conn.k === 'MISSING').length;
  const connPending = recs.some(r => r.conn && r.conn.k === 'PENDING');
  const missSub = connPending
    ? ` · <span class="wait-spin" style="width:9px;height:9px;border-width:2px;vertical-align:middle;display:inline-block" title="Non connectés : calcul serveur en cours"></span>`
    : (missingLive ? ` · ${missingLive} non connecté${missingLive > 1 ? 's' : ''}` : '');
  const absTotal = absj + absnj + missingLive;
  const absSub = `${absj} justif. · ${absnj} non justif.${missSub}`;
  // Référentiel unique « Planifiés PROD » (staffing, répartition, filtre) : les
  // absences planning (ABS_J / ABS_NJ) ne sont comptées que dans la carte Absences.
  const prod = cnt('PROD');
  let html = `<div class="as-kpis">
    ${kpiCard('Effectif', eff, prof(iso) ? 'Profil Agent' : 'déduit du planning', '#175b69', null, false)}
    ${kpiCard('Planifiés PROD', prod, pct(prod), FAMILIES.PROD.color, 'PROD', A('PROD'))}
    ${kpiCard('Formation', form, pct(form), FAMILIES.FORM.color, 'FORM', A('FORM'))}
    ${kpiCard('Day Off', dof, pct(dof), FAMILIES.DO.color, 'DO', A('DO'))}
    ${kpiCard('Congés', conge, pct(conge), FAMILIES.CONGE.color, 'CONGE', A('CONGE'))}
    ${kpiCard('Fériés / Récup', ferie + recup, `${ferie} férié · ${recup} récup`, FAMILIES.FERIE.color, 'FERIE', A('FERIE'))}
    ${kpiCard('Absences', absTotal, absSub, FAMILIES.ABS_NJ.color, 'ABS_NJ', A('ABS_NJ') || A('ABS_J'))}
    ${kpiCard('Sans planning', noplan, 'dans Profil, pas dans Horaire', FAMILIES.NOPLAN.color, 'NOPLAN', A('NOPLAN'))}
    ${other ? kpiCard('Autres', other, 'démission / non planifié…', FAMILIES.AUTRE.color, 'AUTRE', A('AUTRE')) : ''}
  </div>`;
  // Ligne live (assiduité réelle)
  const planned = recs.filter(r => r.planned && r.shiftS != null);
  const c = (k) => planned.filter(r => r.conn.k === k).length;
  const hasLive = planned.some(r => !['NA', 'NODATA', 'PENDING'].includes(r.conn.k));
  const isToday = iso === todayISO(tzName());
  /* Pendant l'attente du calcul serveur (ou de la réception des timelines du
     jour) : skeletons animés sur les chiffres - JAMAIS de compteurs faux. */
  const tlWait = isToday && (!S.tl.ok || S.tl.map.size === 0);
  const srvWait = !isToday && !hasLive;
  const asrvErr = !isToday && srvWait && (() => { const c = ASRV.cache.get(iso); return c && c.failed && (c.attempts || 0) >= ASRV_MAX_ATTEMPTS ? (c.err || 'error') : null; })();
  if ((tlWait || srvWait) && planned.length) {
    html += `<div class="as-h as-sec">Assiduité réelle vs planning <span class="as-sub">· ${asrvErr ? 'données serveur indisponibles' : (isToday ? 'timelines du jour en cours de réception' : 'calcul serveur en cours - aucun calcul local')}</span></div>
    <div class="as-kpis as-kpis-live">
      ${asrvErr
        ? `<div class="as-kpi" style="--c:#be123c;grid-column:1/-1;cursor:pointer" data-act="asretry" title="Relancer la récupération serveur"><span class="as-kpi-l">⚠ Timelines indisponibles pour cette date</span><span class="as-kpi-v" style="font-size:14px">Le collector n'a pas pu récupérer les connexions du ${esc(longDate(iso))} <b style="color:var(--err-tx)">- cliquer ici pour relancer</b></span><span class="as-kpi-s">raison : ${esc(asrvErrLabel(asrvErr))} · nouveaux tentatifs automatiques suspendus après ~1 min</span></div>`
        : '<div class="load-spin" style="grid-column:1/-1"><span class="wait-spin wait-spin-lg"></span>Calcul serveur en cours - les chiffres s\'afficheront à l\'arrivée des données</div>'}
    </div>`;
  }
  if (!tlWait && !srvWait && (hasLive || isToday)) {
    const due = planned.filter(r => ['ONTIME', 'LATE', 'MISSING', 'EARLYOUT'].includes(r.conn.k)).length;
    const present = c('ONTIME') + c('LATE') + c('EARLYOUT');
    const rate = due ? Math.round(present / due * 100) : null;
    /* Taux d'absentéisme = Heures absences / Heures planifiées (calcul serveur,
       même moteur que l'onglet Analyse efficiency) ; repli binaire pendant
       l'attente du calcul. */
    const kpiAbs = (ASRV.cache.get(iso) || {}).kpi;
    const hms = (ms) => { if (ms == null || !isFinite(ms) || ms < 0) return '-'; const t = Math.round(ms / 1000); return Math.floor(t / 3600) + ':' + pad(Math.floor((t % 3600) / 60)) + ':' + pad(t % 60); };
    const absPct = kpiAbs && kpiAbs.absencePct != null ? (kpiAbs.absencePct * 100).toFixed(1).replace('.', ',') + ' %' : null;
    /* Jamais de repli binaire (non connectés / agents) : il ne correspond pas au taux en temps - attente animée. */
    const absMain = absPct != null ? absPct : '<span class="wait-spin" style="width:10px;height:10px;border-width:2px;vertical-align:middle;display:inline-block"></span>';
    const absSub = absPct != null
      ? `${hms(kpiAbs.absMs)} absences / ${hms(kpiAbs.plannedMs)} planifiées · ${c('MISSING')}/${due} non connectés (shift démarré)`
      : `calcul serveur en cours · ${c('MISSING')}/${due} non connectés`;
    const delays = planned.filter(r => r.conn.k === 'LATE').map(r => r.conn.delta);
    const avgLate = delays.length ? Math.round(delays.reduce((a, b) => a + b, 0) / delays.length) : 0;
    const cardC = (k, label, v, sub) => `<button class="as-kpi ${S.filters.conn.has(k) ? 'active' : ''}" data-facet="conn" data-val="${k}" style="--c:${CONN[k].color}"><span class="as-kpi-l">${label}</span><span class="as-kpi-v">${v}</span><span class="as-kpi-s">${sub || ''}</span></button>`;
    html += `<div class="as-h as-sec">Assiduité réelle vs planning <span class="as-sub">· 1ʳᵉ connexion Vonage ≤ début planifié ${fmtDelta((+S.cfg.tol || 0) * 60)} · non connectés comptés absents${isToday && !hasLive ? ' · timelines du jour en attente' : ''}</span></div>
    <div class="as-kpis as-kpis-live">
      ${cardC('ONTIME', "À l'heure", c('ONTIME'), 'connectés à temps')}
      ${cardC('LATE', 'En retard', c('LATE'), delays.length ? `moy. ${fmtDelta(avgLate)} · max ${fmtDelta(Math.max(...delays))}` : 'connectés après la tolérance')}
      ${cardC('UPCOMING', 'À venir', c('UPCOMING'), 'shift pas encore commencé')}
      ${cardC('EARLYOUT', 'Déconnectés avant fin de shift', c('EARLYOUT'), 'départ anticipé constaté')}
      <div class="as-kpi" style="--c:#175b69"><span class="as-kpi-l">Taux d'adhérence au planning</span><span class="as-kpi-v">${rate == null ? '-' : rate + '%'}</span><span class="as-kpi-s">${present}/${due} agents dont le shift a démarré</span></div>
      <div class="as-kpi" style="--c:${CONN.MISSING.color}"><span class="as-kpi-l">Taux d'absentéisme</span><span class="as-kpi-v">${absMain}</span><span class="as-kpi-s">${absSub}</span></div>
      ${kpiAbs
        ? `<div class="as-kpi" style="--c:#175b69"><span class="as-kpi-l">Heures planifiées</span><span class="as-kpi-v">${hms(kpiAbs.plannedMs)}</span><span class="as-kpi-s">somme des heures planifiées (Prod)</span></div>
      <div class="as-kpi" style="--c:#b45309"><span class="as-kpi-l">Heures d'absences</span><span class="as-kpi-v">${hms(kpiAbs.absMs)}</span><span class="as-kpi-s">absences + retards + dépassements déjeuner${isToday ? ' · arrêté à l\'heure actuelle' : ''}</span></div>`
        : `<div class="as-kpi" style="--c:#175b69"><span class="as-kpi-l">Heures planifiées / Heures d'absences</span><span class="as-kpi-v"><span class="wait-spin" style="width:10px;height:10px;border-width:2px;vertical-align:middle;display:inline-block"></span></span><span class="as-kpi-s">calcul serveur en cours</span></div>`}
    </div>`;
  }
  $('as-kpis').innerHTML = html;
}
const prof = (iso) => !!profilFor(monthKeyOf(iso));

/* ── État du staffing : présence/absence global et par lot de compétences ── */
function lotOf(r) {
  const la = typeof listeActiveEntry === 'function' ? listeActiveEntry(r) : null;
  const c = la ? String(la.c || '').trim() : '';
  return c || '-';
}
function paintStaffing(recs, iso) {
  const el = $('as-staffing'); if (!el) return;
  const prod = recs.filter(r => r.fam === 'PROD' && r.planned);
  if (!prod.length) { el.innerHTML = ''; return; }
  /* Pendant l'attente du calcul serveur : skeletons animés, pas de 0 trompeurs.
     Après ~1 min d'échecs : erreur explicite + relance (pas de skeleton infini). */
  const sc = ASRV.cache.get(iso);
  if (prod.some(r => r.conn.k === 'PENDING')) {
    const serr = sc && sc.failed && (sc.attempts || 0) >= ASRV_MAX_ATTEMPTS;
    el.innerHTML = `<div class="as-h">État du staffing <span class="as-sub">· ${serr ? 'données serveur indisponibles' : 'calcul serveur en cours - aucun calcul local'}</span></div>
      ${serr
        ? `<div class="as-kpi" style="--c:#be123c;cursor:pointer;max-width:520px" data-act="asretry" title="Relancer la récupération serveur"><span class="as-kpi-l">⚠ Timelines indisponibles pour cette date</span><span class="as-kpi-v" style="font-size:14px"><b style="color:var(--err-tx)">Cliquer pour relancer la récupération serveur</b></span></div>`
        : `<div class="load-spin" style="margin-top:10px"><span class="wait-spin wait-spin-lg"></span>Calcul serveur en cours - aucun calcul local</div>`}`;
    return;
  }
  const stat = (arr) => ({
    plan: arr.length,
    pres: arr.filter(r => r.conn.k === 'ONTIME' || r.conn.k === 'EARLYOUT').length,
    late: arr.filter(r => r.conn.k === 'LATE').length,
    abs: arr.filter(r => r.conn.k === 'MISSING').length
  });
  const map = new Map();
  prod.forEach(r => { const l = lotOf(r); (map.get(l) || map.set(l, []).get(l)).push(r); });
  const ORDER = ['LOT 1', 'LOT 1 & LOT 2', 'LOT 3 - Acte', 'LOT 3 - Heure', 'LOT 4', 'LOT UNIQUE', 'HELPER'];
  const keys = [...map.keys()].sort((a, b) => ((ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99)) || a.localeCompare(b));
  const DC = { pres: '#10b981', late: '#f59e0b', abs: '#f43f5e' };
  const cell = (lot, col, v, bold, color) => `<td${v > 0 ? ` data-staff="${esc(lot)}|${col}" title="Voir les agents"` : ''}${color && v > 0 ? ` style="color:${color};font-weight:700"` : ''}>${bold ? `<b>${v}</b>` : v}</td>`;
  const barCell = (s) => {
    const den = s.plan || 1;
    const pP = (s.pres / den * 100).toFixed(1), pL = (s.late / den * 100).toFixed(1), pA = (s.abs / den * 100).toFixed(1);
    const rate = s.plan ? Math.round((s.pres + s.late) / s.plan * 100) : 0;
    return `<td><div style="display:flex;align-items:center;gap:6px;justify-content:flex-end"><div class="as-lot-bar" title="Présents ${s.pres} · Retards ${s.late} · Absents ${s.abs}"><i style="width:${pP}%;background:${DC.pres}"></i><i style="width:${pL}%;background:${DC.late}"></i><i style="width:${pA}%;background:${DC.abs}"></i></div><span class="as-rate-txt">${rate}%</span></div></td>`;
  };
  const row = (label, s) => `<tr><th>${esc(label)}</th>${cell(label, 'plan', s.plan, true)}${cell(label, 'pres', s.pres, false, 'var(--ok-tx)')}${cell(label, 'late', s.late, false, 'var(--warn-tx)')}${cell(label, 'abs', s.abs, false, 'var(--err-tx)')}${barCell(s)}</tr>`;
  const rows = keys.map(k => row(k, stat(map.get(k)))).join('');
  const g = stat(prod);
  const tot = g.plan || 1;
  const pct = v => (v / tot * 100);
  let acc = 0;
  const seg = (v, color) => {
    if (v <= 0) return '';
    const s = `<circle r="15.9155" cx="21" cy="21" fill="none" stroke="${color}" stroke-width="5.2" stroke-dasharray="${pct(v).toFixed(2)} ${(100 - pct(v)).toFixed(2)}" stroke-dashoffset="${(25 - acc).toFixed(2)}" stroke-linecap="butt"/>`;
    acc += pct(v);
    return s;
  };
  const ring = seg(g.pres, DC.pres) + seg(g.late, DC.late) + seg(g.abs, DC.abs);
  const legRow = (label, v, color) => `<div class="as-sl-row"><i style="background:${color}"></i><span>${label}</span><b>${v}</b></div>`;
  const presRate = g.plan ? Math.round((g.pres + g.late) / g.plan * 100) : 0;
  el.innerHTML = `<div class="as-h-row">
      <div class="as-h">État du staffing <span class="as-sub">· par lot · cliquer une cellule pour voir les agents</span></div>
      <span class="as-h2" style="color:${presRate >= 90 ? 'var(--ok-tx)' : presRate >= 75 ? 'var(--warn-tx)' : 'var(--err-tx)'}">${presRate}% présents</span>
    </div>
    <div class="as-staff-wrap">
      <div class="as-staff-gauge">
        <svg width="86" height="86" viewBox="0 0 42 42" role="img" aria-label="Répartition présents / retards / absents">
          <circle r="15.9155" cx="21" cy="21" fill="none" stroke="var(--chart-track)" stroke-width="5.2"/>
          ${ring}
          <text x="21" y="20.4" text-anchor="middle" style="fill:var(--text);font-family:'JetBrains Mono',ui-monospace,monospace;font-size:8.2px;font-weight:700">${g.plan}</text>
          <text x="21" y="26.2" text-anchor="middle" style="fill:var(--faint);font-size:3.3px;font-weight:600;letter-spacing:.3px">PLANIFIÉS</text>
        </svg>
        <div class="as-staff-leg">
          ${legRow('Présents', g.pres, DC.pres)}
          ${legRow('En retard', g.late, DC.late)}
          ${legRow('Absents', g.abs, DC.abs)}
        </div>
      </div>
      <div class="as-staff-tbl"><table class="as-staff">
        <thead><tr><th>Lot</th><th>Plan.</th><th>Prés.</th><th>Retard</th><th>Abs.</th><th>Couverture</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr><th>GLOBAL</th>${cell('GLOBAL', 'plan', g.plan, true)}${cell('GLOBAL', 'pres', g.pres, true, 'var(--ok-tx)')}${cell('GLOBAL', 'late', g.late, true, 'var(--warn-tx)')}${cell('GLOBAL', 'abs', g.abs, true, 'var(--err-tx)')}${barCell(g)}</tr></tfoot>
      </table></div>
    </div>`;
}

/* ── Modal détail staffing : agents derrière chaque case du tableau ── */
let asModalBg = null;
function openModalHtml(inner, wide) {
  if (!asModalBg) {
    asModalBg = document.createElement('div');
    asModalBg.id = 'as-modal'; asModalBg.className = 'as-modalbg';
    (document.body || $('as-root')).appendChild(asModalBg);
    asModalBg.addEventListener('click', (e) => { if (e.target === asModalBg) closeAsModal(); });
  }
  const boxStyle = wide ? 'width:min(96vw,1500px);max-height:86vh;overflow:auto' : '';
  asModalBg.innerHTML = `<div class="as-modalbox" style="${boxStyle}"><div style="display:flex;justify-content:flex-end;margin:-6px -6px 8px 0"><button class="as-btn" data-as-close title="Fermer">✕</button></div>${inner}</div>`;
  asModalBg.style.display = 'flex';
  const c = asModalBg.querySelector('[data-as-close]'); if (c) c.onclick = closeAsModal;
}
function closeAsModal() { if (asModalBg) { asModalBg.style.display = 'none'; asModalBg.innerHTML = ''; } }
function openStaffModal(key) {
  const [lot, col] = String(key).split('|');
  const prod = dayRecords(S.date).filter(r => r.fam === 'PROD' && r.planned);
  const inLot = lot === 'GLOBAL' ? prod : prod.filter(r => lotOf(r) === lot);
  const pick = { plan: () => true, pres: r => r.conn.k === 'ONTIME' || r.conn.k === 'EARLYOUT', late: r => r.conn.k === 'LATE', abs: r => r.conn.k === 'MISSING' }[col] || (() => true);
  const arr = inLot.filter(pick).sort((a, b) => String(a.name || a.nice).localeCompare(String(b.name || b.nice)));
  const colLabel = { plan: 'Planifiés PROD', pres: 'Présents', late: 'En retard', abs: 'Absents' }[col] || col;
  const tz = tzName();
  const lines = arr.map(r => {
    const C = CONN[r.conn.k] || CONN.NA;
    const first = r.conn.first != null ? new Date(r.conn.first).toLocaleTimeString('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit' }) : '';
    return `<div class="as-mrow"><div class="as-mname"><b>${esc(r.name || r.nice)}</b> <span class="as-muted">WD ${esc(r.wd || '-')}${r.shiftS != null ? ` · shift ${fmtMin(r.shiftS)}→${fmtMin(r.shiftE)}` : ''}</span></div>
      <span class="as-badge" style="background:${C.soft};color:${C.text};border-color:${C.color}66">${esc(C.label)}${r.conn.k === 'LATE' && r.conn.delta != null ? ` ${fmtDelta(r.conn.delta)}` : ''}${first ? ` · 1ère co ${first}` : ''}</span></div>`;
  }).join('');
  openModalHtml(`<div class="as-h" style="margin:0 0 10px">${esc(colLabel)} <span class="as-sub">· ${esc(lot)} · ${arr.length} agent${arr.length > 1 ? 's' : ''}</span></div>${lines || '<div class="as-muted">Aucun agent</div>'}`);
}

/* ── Répartition (donut SVG + barre empilée interactive) ── */
function paintDist(recs) {
  const el = $('as-dist'); if (!el) return;
  if (!recs.length) { el.innerHTML = ''; return; }
  const counts = {}; recs.forEach(r => { counts[r.fam] = (counts[r.fam] || 0) + 1; });
  const fams = Object.keys(counts).sort((a, b) => FAMILIES[a].order - FAMILIES[b].order);
  const total = recs.length;
  const r = 38, cx = 50, cy = 50, circ = 2 * Math.PI * r;
  let off = 0;
  const segs = fams.map(f => {
    const v = counts[f], len = (v / total) * circ;
    const html = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${FAMILIES[f].color}" stroke-width="11" stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" style="cursor:pointer;opacity:${S.filters.fam.size && !S.filters.fam.has(f) ? '0.35' : '1'}" data-kpi="${f}"><title>${esc(FAMILIES[f].label)} : ${v} (${Math.round(v / total * 100)}%)</title></circle>`;
    off += len;
    return html;
  }).join('');
  el.innerHTML = `<div class="as-h-row">
      <div class="as-h">Répartition de l'effectif <span class="as-sub">· cliquer pour filtrer</span></div>
      <span class="as-h2">${total} agents</span>
    </div>
    <div class="as-donut-layout">
      <svg viewBox="0 0 100 100" class="as-donut-svg" role="img" aria-label="Répartition de l'effectif">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--chart-track)" stroke-width="11"/>
        ${segs}
        <text x="${cx}" y="${cy - 1}" text-anchor="middle" fill="var(--text)" font-family="'JetBrains Mono',ui-monospace,monospace" font-size="16" font-weight="700">${total}</text>
        <text x="${cx}" y="${cy + 11}" text-anchor="middle" fill="var(--faint)" font-family="'Plus Jakarta Sans',system-ui,sans-serif" font-size="8" font-weight="600">AGENTS</text>
      </svg>
      <div class="as-dist-right">
        <div class="as-stack">${fams.map(f => `<button data-kpi="${f}" class="as-seg ${S.filters.fam.has(f) ? 'active' : ''}" style="flex:${counts[f]};background:${FAMILIES[f].color}" title="${esc(FAMILIES[f].label)} : ${counts[f]} (${Math.round(counts[f] / total * 100)}%)"></button>`).join('')}</div>
        <div class="as-legend">${fams.map(f => `<button data-kpi="${f}" class="as-leg ${S.filters.fam.has(f) ? 'active' : ''}"><i style="background:${FAMILIES[f].color}"></i><span class="as-leg-n">${esc(FAMILIES[f].short)}</span><b>${counts[f]}</b><span>${Math.round(counts[f] / total * 100)}%</span></button>`).join('')}</div>
      </div>
    </div>`;
}

/* ── Facettes de filtre ── */
function paintFacets(recs) {
  const el = $('as-facets'); if (!el) return;
  const groups = [];
  const mk = (title, key, getVals, fmt) => {
    const base = recs.filter(r => matches(r, key));
    const counts = new Map();
    base.forEach(r => { [...new Set(getVals(r))].forEach(v => counts.set(v, (counts.get(v) || 0) + 1)); });
    S.filters[key].forEach(v => { if (!counts.has(v)) counts.set(v, 0); });
    const arr = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
    if (!arr.length) return;
    groups.push(`<div class="as-fg"><div class="as-fgt">${title}</div><div class="as-fgc">${arr.map(([v, n]) => `<button class="as-fc ${S.filters[key].has(v) ? 'on' : ''}" data-facet="${key}" data-val="${esc(v)}">${esc(fmt ? fmt(v) : v)} <b>${n}</b></button>`).join('')}</div></div>`);
  };
  mk('Statut du jour', 'fam', r => [r.fam], v => FAMILIES[v] ? FAMILIES[v].label : v);
  mk('Tag OBS', 'obs', r => [r.obs]);
  mk('Tag COM', 'com', r => [r.com]);
  mk('Activité planifiée', 'act', r => r.segs.map(s => s.key), v => { const f = recs.flatMap(r => r.segs).find(s => s.key === v); return f ? f.act : v; });
  mk('Projet', 'proj', r => [r.proj || '-']);
  if (S.date === todayISO(tzName()) || (ASRV.cache.get(S.date) || {}).byKey) mk('Connexion vs planning', 'conn', r => ['NA', 'PENDING'].includes(r.conn.k) ? [] : [r.conn.k], v => CONN[v] ? CONN[v].label : v);
  el.innerHTML = groups.join('');
  const n = activeFilterCount(); $('as-fcount').textContent = n ? `${n} filtre${n > 1 ? 's' : ''} actif${n > 1 ? 's' : ''}` : 'Aucun filtre';
  $('as-fcount').className = 'as-pill-count' + (n ? ' on' : '');
}

/* ── Courbe de couverture : planifiés vs connectés (pas de 30 min) ── */
function paintCover(list, iso) {
  const el = $('as-cover'); if (!el) return;
  const prodRecs = list.filter(r => r.fam === 'PROD' && r.planned && r.segs.some(s => s.fam === 'PROD' && s.s != null));
  if (!prodRecs.length) { el.innerHTML = ''; return; }
  const tz = tzName(), today = iso === todayISO(tz), now = Date.now();
  let lo = 1440, hi = 0;
  prodRecs.forEach(r => r.segs.forEach(s => { if (s.fam === 'PROD' && s.s != null) { lo = Math.min(lo, s.s); hi = Math.max(hi, s.e); } }));
  lo = Math.floor(lo / 60) * 60; hi = Math.min(2880, Math.ceil(hi / 60) * 60);
  const slots = []; for (let m = lo; m < hi; m += 30) slots.push(m);
  const planned = slots.map(m => prodRecs.filter(r => r.segs.some(s => s.fam === 'PROD' && s.s != null && s.s <= m + 15 && s.e > m + 15)).length);
  const showAct = today && S.tl.ok;
  const actual = slots.map(m => {
    const mid = toAbs(iso, m + 15, tz);
    if (!showAct || mid > now) return null;
    let n = 0; for (const r of prodRecs) { const t = tlLookupForRec(r); if (t && t.ivs.some(iv => iv[0] <= mid && iv[1] > mid)) n++; }
    return n;
  });
  const max = Math.max(1, ...planned, ...actual.filter(x => x != null));
  const W = Math.max(760, slots.length * 28), H = 152, pl = 30, pt = 14, pb = 20, bw = (W - pl) / slots.length;
  const ch = H - pb - pt;
  const gridTicks = [0, Math.round(max * 0.5), max];
  const hGrid = gridTicks.map(v => {
    const y = pt + ch - (v / max) * ch;
    return `<line x1="${pl}" x2="${W}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" style="stroke:var(--border-soft)" stroke-dasharray="${v === 0 ? '' : '2 3'}"/>` +
      `<text x="${pl - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="8" font-family="'JetBrains Mono',ui-monospace,monospace" style="fill:var(--faint)">${v}</text>`;
  }).join('');
  const rTopPath = (x, y, w, h, r) => { r = Math.min(r, w / 2, h / 2); return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`; };
  const rBotPath = (x, y, w, h, r) => { r = Math.min(r, w / 2, h / 2); return `M${x},${y}H${x + w}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x + r}Q${x},${y + h} ${x},${y + h - r}Z`; };
  const bars = slots.map((m, i) => {
    const h = planned[i] / max * ch, x = pl + i * bw;
    const ah = actual[i] != null ? actual[i] / max * ch : null;
    const gap = actual[i] != null ? actual[i] - planned[i] : null;
    const miss = actual[i] != null ? Math.max(0, planned[i] - actual[i]) : 0;
    const mh = ah != null ? Math.max(0, h - ah) : 0;
    const ix = x + bw * .24, iw = Math.max(1.5, bw * .52);
    const box = (y, hh, v, op) => `<rect x="${ix.toFixed(1)}" y="${y.toFixed(1)}" width="${iw.toFixed(1)}" height="${hh.toFixed(1)}" style="fill:var(${v})" rx="2" opacity="${op}"/>`;
    let inner = '';
    if (ah > 0 && mh > 0) inner = `<path d="${rBotPath(ix, pt + ch - ah, iw, ah, 2)}" style="fill:var(--cov-conn)" opacity=".94"/><path d="${rTopPath(ix, pt + ch - h, iw, mh, 2)}" style="fill:var(--cov-short)" opacity=".92"/>`;
    else if (ah > 0) inner = box(pt + ch - ah, ah, '--cov-conn', '.94');
    else if (mh > 0) inner = box(pt + ch - h, h, '--cov-short', '.92');
    return `<g><title>${fmtMin(m)}–${fmtMin(m + 30)} · planifiés ${planned[i]}${actual[i] != null ? ` · connectés ${actual[i]} ${miss > 0 ? ` · absents ${miss}` : ''} (${gap >= 0 ? '+' : ''}${gap})` : ''}</title>
      <rect x="${(x + 1.5).toFixed(1)}" y="${(pt + ch - h).toFixed(1)}" width="${Math.max(2, bw - 3).toFixed(1)}" height="${h.toFixed(1)}" style="fill:var(--cov-plan)" rx="2"/>
      ${inner}
      ${planned[i] ? `<text x="${(x + bw / 2).toFixed(1)}" y="${(pt + ch - Math.max(h, ah || 0) - 3).toFixed(1)}" text-anchor="middle" font-size="7.5" font-family="'JetBrains Mono',ui-monospace,monospace" style="fill:var(--muted)">${planned[i]}</text>` : ''}
      ${m % 60 === 0 ? `<text x="${(x + 2).toFixed(1)}" y="${H - 6}" font-size="8" font-family="'JetBrains Mono',ui-monospace,monospace" style="fill:var(--muted2)">${pad((m / 60) % 24)}h</text>` : ''}</g>`;
  }).join('');
  let nowLine = '';
  if (today) { const nm = (now - toAbs(iso, 0, tz)) / 60000; if (nm >= lo && nm <= hi) { const x = pl + (nm - lo) / 30 * bw; nowLine = `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${pt - 6}" y2="${H - pb}" style="stroke:var(--cov-now)" stroke-width="1.5" stroke-dasharray="3 2"/><text x="${(x + 3).toFixed(1)}" y="${pt - 2}" font-size="7.5" style="fill:var(--cov-now)" font-weight="700">maintenant</text>`; } }
  const peak = Math.max(...planned), peakAt = slots[planned.indexOf(peak)];
  el.innerHTML = `<div class="as-covhead"><div class="as-h">Couverture planifiée${showAct ? ' vs connectés' : ''} <span class="as-sub">· pas de 30 min · selon filtres actifs · heures ${tz === TZ.mada ? 'Madagascar' : 'Paris'}</span></div>
    <div class="as-covleg"><i style="background:var(--cov-plan)"></i>Planifiés PROD${showAct ? '<i style="background:var(--cov-conn)"></i>Connectés (présents)<i style="background:var(--cov-short)"></i>Absents (sous-effectif)' : ''}<span class="as-sub">Pic : <b class="as-mono" style="color:var(--text)">${peak}</b> à ${fmtMin(peakAt)}</span></div></div>
    <div class="overflow-x-auto"><svg class="as-cov-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" style="min-width:${Math.min(W, 640)}px">
      ${hGrid}<line x1="${pl}" x2="${W}" y1="${H - pb}" y2="${H - pb}" style="stroke:var(--cov-axis)"/>${bars}${nowLine}</svg></div>`;
}

/* ── Tri ── */
function sortList(list) {
  const { k, d } = S.sort;
  const v = {
    name: r => norm(r.name || r.nice), nice: r => +r.nice, fam: r => FAMILIES[r.fam].order, start: r => r.shiftS ?? 99999, end: r => r.shiftE ?? 99999,
    conn: r => ({ MISSING: 0, LATE: 1, EARLYOUT: 2, DUE: 3, UPCOMING: 4, ONTIME: 5, NODATA: 6, PENDING: 6.5, NA: 7 }[r.conn.k] ?? 8),
    delta: r => r.conn.delta ?? -99999, first: r => r.conn.first ?? 9e15, out: r => (r.conn && r.conn.k === 'EARLYOUT' && r.conn.last != null) ? r.conn.last : 9e15, tag: r => norm(r.com), proj: r => norm(r.proj || '')
  }[k] || (r => 0);
  return list.slice().sort((a, b) => { const x = v(a), y = v(b); return (x < y ? -1 : x > y ? 1 : norm(a.name).localeCompare(norm(b.name))) * d; });
}

/* ── Vue TABLEAU ── */
function segPills(r) {
  if (!r.segs.length) return '<span class="as-muted">-</span>';
  // regroupe les segments contigus de même activité
  const g = []; r.segs.forEach(s => { const l = g[g.length - 1]; if (l && l.key === s.key && l.e === s.s) l.e = s.e; else g.push(Object.assign({}, s)); });
  return g.map(s => { const F = FAMILIES[s.fam]; return `<span class="as-seg-pill" style="background:${F.soft};color:${F.text};border-color:${F.color}55" title="${esc(s.act)} → ${esc(s.obs)}/${esc(s.com)}"><span>${esc(s.act)}</span>${s.s != null ? `<i>${fmtMin(s.s)}–${fmtMin(s.e)}</i>` : ''}</span>`; }).join('');
}
function connCell(r) {
  const c = r.conn, tz = tzName();
  const t = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
  const first = c.first != null ? t(c.first) : '-';
  let ecart = '<span class="as-muted">-</span>';
  if (c.delta != null) ecart = `<b style="color:${c.delta > (+S.cfg.tol || 0) * 60 ? 'var(--err-tx)' : c.delta < 0 ? 'var(--info-tx)' : 'var(--ok-tx)'}">${fmtDelta(c.delta)}</b>`;
  else if (c.k === 'PENDING') ecart = `<span class="as-srvwait" title="Calcul serveur en cours - aucun calcul local"><span class="as-srvwait-dot"></span><span class="wait-spin" style="width:9px;height:9px;border-width:2px;vertical-align:middle;display:inline-block"></span></span>`;
  else if (c.k === 'MISSING') ecart = `<b style="color:var(--err-tx)">${fmtDelta(c.late)}…</b>`;
  else if (c.k === 'UPCOMING') ecart = `<span class="as-muted">dans ${fmtDur(c.wait)}</span>`;
  let live = '<span class="as-muted">-</span>';
  if (c.live) live = c.live.off ? '<span class="as-dot off"></span>Hors ligne' : `<span class="as-dot on"></span>${esc(c.live.state)}`;
  /* Déconnexion : l'heure n'est affichée QUE pour un départ anticipé constaté
     (déconnecté avant fin de shift) ; congé, absence, à l'heure… → - */
  const out = (c.k === 'EARLYOUT' && c.last != null && (c.startAbs == null || c.last >= c.startAbs)) ? `<b style="color:#a21caf" title="Déconnecté avant fin de shift">${t(c.last)}</b>` : '<span class="as-muted">-</span>';
  return { first, ecart, live, out };
}
function paintTable(list, iso) {
  const showConn = list.some(r => r.conn.k !== 'NA');
  const th = (k, l, cls) => `<th class="${cls || ''}" data-sort="${k}">${l}${S.sort.k === k ? (S.sort.d > 0 ? ' ▲' : ' ▼') : ''}</th>`;
  const rows = sortList(list).map((r, i) => {
    const c = connCell(r), key = r.nice, open = S.expanded.has(key);
    const flags = r.flags.map(f => badge(f, FAMILIES[f].short + ' partiel')).join(' ');
    const warn = r.inProfil === false ? ' <span class="as-warn" title="Absent du Profil Agent">⚠ hors profil</span>' : '';
    const tag = (r.fam === 'PROD' && r.com === 'PROD') ? '' : `<div class="as-tags">${esc(r.obs)} <span>/</span> ${esc(r.com)}</div>`;
    return `<tr class="as-tr ${open ? 'open' : ''}" data-exp="${esc(key)}">
      <td class="as-n">${i + 1}</td>
      <td><div class="as-name">${esc(r.name || '-')}${warn}</div><div class="as-sid">${esc(r.nice)}${r.wd ? ` · WD ${esc(r.wd)}` : ''}${r.proj ? ` · ${esc(r.proj)}` : ''}</div></td>
      <td>${badge(r.fam)} ${flags}${tag}</td>
      <td class="as-c as-time"><b>${r.shiftS != null ? fmtMin(r.shiftS) : '-'}</b> <span class="as-muted">→</span> <b>${r.shiftE != null ? fmtMin(r.shiftE) : '-'}</b>${r.prodMin ? `<div class="as-sid">${fmtDur(r.prodMin)} PROD</div>` : ''}</td>
      <td class="as-segs">${segPills(r)}</td>
      ${showConn ? `<td class="as-c">${r.conn.k === 'NA' ? '<span class="as-muted">-</span>' : cbadge(r.conn.k)}</td><td class="as-c as-time">${c.first}</td><td class="as-c as-time">${c.out}</td><td class="as-c as-time">${c.ecart}</td><td class="as-c as-live">${c.live}</td>` : ''}
    </tr>${open ? `<tr class="as-detail"><td></td><td colspan="${showConn ? 9 : 4}">${detailHtml(r)}</td></tr>` : ''}`;
  }).join('');
  return `<div class="overflow-auto as-scroll"><table class="as-table"><thead><tr>
    <th class="as-n">#</th>${th('name', 'Agent')}${th('fam', 'Statut du jour')}${th('start', 'Shift', 'as-c')}<th>Activités planifiées</th>
    ${showConn ? `${th('conn', 'Connexion', 'as-c')}${th('first', '1ʳᵉ connexion', 'as-c')}${th('out', 'Déconnexion', 'as-c')}${th('delta', 'Écart', 'as-c')}<th class="as-c">État live</th>` : ''}
  </tr></thead><tbody>${rows || `<tr><td colspan="9" class="as-empty">Aucun agent pour ces filtres</td></tr>`}</tbody></table></div>`;
}
function detailHtml(r) {
  const tz = tzName(), isToday = S.date === todayISO(tz);
  const t = tlLookupForRec(r), s = t ? t.sum : null;
  const fmtMsShort = (ms) => {
    const v = Math.max(0, Number(ms) || 0);
    if (!v) return '0 min';
    if (v < 60000) return `${Math.max(1, Math.round(v / 1000))} s`;
    return fmtDur(v / 60000);
  };
  const segs = r.segs.map(x => { const F = FAMILIES[x.fam]; return `<tr><td class="as-time">${x.s != null ? fmtMin(x.s) + ' → ' + fmtMin(x.e) : '-'}</td><td>${esc(x.act)}</td><td>${badge(x.fam, x.obs)}</td><td>${esc(x.com)}</td></tr>`; }).join('');
  const live = (isToday && s) ? `<div class="as-detail-live">Aujourd'hui (Vonage) · 1ʳᵉ connexion <b>${new Date(t.first).toLocaleTimeString('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit' })}</b> · Prêt ${fmtMsShort(s.ready_ms)} · Appel ${fmtMsShort(s.connected_ms)} · Wrap ${fmtMsShort(s.wrap_ms)} · Pause ${s.has_pause ? fmtMsShort(s.pause_ms) + ' (' + s.pause_count + 'x)' : 'aucune'}</div>` : '';
  /* Panneau RÉALISÉ (Timelines, calcul serveur /api/assiduite/compute) : mêmes
     conventions que le panneau planning - ce que l'agent a réellement fait. */
  const RC = { green: '#22c55e', amber: '#f59e0b', blue: '#3b82f6', violet: '#8b5cf6', cyan: '#06b6d4', rose: '#f43f5e', crimson: '#dc2626', orange: '#f97316', gray: '#94a3b8', slate: '#64748b' };
  const isRejectedRow = (x) => /rejet|reject/i.test(`${x.l || ''} ${x.rn || ''} ${x.rs || ''} ${x.rr || ''}`);
  const realLabel = (x) => {
    const m = x.m || '', l = x.l || '', c = x.c || '';
    const meta = `${l} ${x.rn || ''} ${x.rs || ''} ${x.rr || ''}`;
    const isRejected = /rejet|reject/i.test(meta);
    const isNotAccepted = /non r[ée]pondu|not ?accepted|no ?answer/i.test(meta);
    const isRinging = /sonnerie|ring|alert/i.test(l) || c === 'cyan';
    const isWrap = /wrap|acw/i.test(l) || c === 'violet';

    if (m === 'Case-SF') {
      if (isRejected) return 'Rejeté (Mail)';
      if (isNotAccepted || c === 'rose') return 'Non répondu (Mail)';
      if (isRinging) return 'Sonnerie (Mail)';
      if (isWrap) return 'Wrap-up (Mail)';
      return 'En traitement mails';
    }
    if (isRejected) return 'Rejeté';
    if (isNotAccepted || c === 'rose') return 'Non répondu';
    if (isRinging) return 'Sonnerie';
    if (isWrap) return 'Wrap-up';
    if (m === 'Phone' || /^En appel/i.test(l)) {
      if (x.dir === 'Inbound') return 'En appel entrant';
      if (x.dir === 'Outbound') return 'En appel sortant';
      return l || 'En appel';
    }
    return l || (x.lo ? 'Déconnecté' : '-');
  };
  const realPrio = (e) => {
    if (!e || e.lo || e.c === 'gray') return 10;
    const c = e.c || '';
    const l = String(e.l || '');
    if (c === 'blue') return /case[\s-]*sf/i.test(String(e.m || '') + ' ' + String(e.q || '')) ? 85 : 90;
    if (c === 'violet') return 80;
    if (c === 'cyan') return 70;
    if (e.p || c === 'amber') return 60;
    if (c === 'orange') return 50;
    if (c === 'rose') return 40;
    if (e.w || c === 'green') return 30;
    if (/sonnerie|ring|alert/i.test(l)) return 70;
    if (/wrap|acw/i.test(l)) return 80;
    if (/non r[ée]pondu|not ?accepted|rejet|reject|no ?answer/i.test(l)) return 40;
    if (/en appel|connected|traitement/i.test(l)) return 85;
    if (/ready|pr[êe]t/i.test(l)) return 30;
    return 20;
  };
  const isInterEv = (e) => {
    if (!e || e.lo) return false;
    const c = e.c || '';
    if (c === 'cyan' || c === 'rose' || c === 'blue' || c === 'violet' || e.m) return true;
    return /sonnerie|ring|alert|non r[ée]pondu|not ?accepted|rejet|reject|no ?answer|en appel|connected|wrap|acw|traitement/i.test(String(e.l || ''));
  };
  const buildDetailedRealSegs = (rawEvs, d0, d1, nowMs, fmtHmsFn) => {
    const parsed = [];
    for (const e of (rawEvs || [])) {
      if (!e || !e.s) continue;
      const sMs = Date.parse(e.s);
      if (isNaN(sMs)) continue;
      const rawDur = Math.max(0, Number(e.d) || 0);
      parsed.push({ e, sMs, rawDur });
    }
    if (!parsed.length) return [];
    parsed.sort((x, y) => x.sMs - y.sMs);
    const evs = [];
    let lastPresIdx = -1, lastInterIdx = -1;
    parsed.forEach(({ e }, idx) => {
      if (e.lo) return;
      if (isInterEv(e)) lastInterIdx = idx;
      else lastPresIdx = idx;
    });
    parsed.forEach(({ e, sMs, rawDur }, idx) => {
      if (e.lo && rawDur === 0) return;
      const isLastTrack = isInterEv(e) ? idx === lastInterIdx : idx === lastPresIdx;
      const isLive = rawDur === 0 && isLastTrack && sMs <= nowMs;
      const endMs = rawDur > 0 ? sMs + rawDur : (isLive ? Math.max(sMs, nowMs) : sMs);
      const a = Math.max(sMs, d0), b = Math.min(endMs, d1);
      const minMs = isInterEv(e) ? 500 : 1000;
      if (!isLive && b - a < minMs) return;
      if (b < a) return;
      evs.push([a, b, e, isLive]);
    });
    const work = evs.filter(x => !x[2].lo);
    if (!work.length) return [];
    const fw = Math.min(...work.map(x => x[0])), lw = Math.max(...work.map(x => x[1]));
    for (let i = evs.length - 1; i >= 0; i--) {
      const x = evs[i];
      if (x[2].lo && !(x[0] < lw && x[1] > fw)) evs.splice(i, 1);
    }
    const cuts = [...new Set(evs.flatMap(x => [x[0], x[1]]))].sort((x, y) => x - y);
    const pieces = [];
    let active = [], nxt = 0;
    for (let k = 0; k < cuts.length - 1; k++) {
      const t0 = cuts[k], t1 = cuts[k + 1];
      while (nxt < evs.length && evs[nxt][0] <= t0) active.push(evs[nxt++]);
      active = active.filter(x => x[1] > t0);
      if (!active.length) continue;
      let best = active[0];
      for (const x of active) {
        const px = realPrio(x[2]), pb = realPrio(best[2]);
        if (px > pb || (px === pb && x[0] > best[0])) best = x;
      }
      const last = pieces[pieces.length - 1];
      if (last && last.ev === best && last.b === t0) last.b = t1;
      else pieces.push({ a: t0, b: t1, ev: best });
    }
    const out = [];
    const liveEdge = Math.min(nowMs, d1);
    for (const { a, b, ev } of pieces) {
      const e = ev[2];
      const pieceLive = !!ev[3] && b >= liveEdge;
      const inter = isInterEv(e);
      if (!pieceLive && b - a < (inter ? 500 : 1000)) continue;
      const p = out[out.length - 1];
      const l = e.l || (e.lo ? 'Déconnecté' : '');
      if (p) {
        const sameMeta = p.l === l && p.lo === !!e.lo && p.p === !!e.p && p.c === (e.c || '') &&
          p.m === (e.m || '') && p.dir === (e.dir || '') &&
          p.rn === (e.rn || '') && p.rs === (e.rs || '') && p.rr === (e.rr || '');
        const canMerge = inter ? (p._ev === ev && a <= p._e) : (sameMeta && a - p._e <= 10000);
        if (canMerge) { p._e = Math.max(p._e, b); p._live = pieceLive; continue; }
      }
      out.push({ _ev: ev, _s: a, _e: b, _live: pieceLive, l, p: !!e.p, lo: !!e.lo, c: e.c || '', m: e.m || '', dir: e.dir || '', rn: e.rn || '', rs: e.rs || '', rr: e.rr || '' });
      if (out.length >= 500) break;
    }
    return out.map(x => ({
      s: fmtHmsFn(x._s),
      e: x._live ? 'en cours' : fmtHmsFn(x._e),
      _durSec: Math.round((x._e - x._s) / 1000),
      _live: x._live,
      l: x.l, p: x.p, lo: x.lo, c: x.c, m: x.m, dir: x.dir, rn: x.rn, rs: x.rs, rr: x.rr,
    }));
  };
  /* Heures réalisées en HH:MM:SS (HH:MM toléré) → durée en h:mm:ss */
  const secOf = (hm) => { const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(hm || ''); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0)) : null; };
  const fmtSecs = (s) => { if (s == null || isNaN(s)) return '-'; const a = Math.abs(Math.round(s)); return `${Math.floor(a / 3600)}:${pad(Math.floor((a % 3600) / 60))}:${pad(a % 60)}`; };
  const fmtHms = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const nowMs = Date.now();
  let realList = (r.real || []).slice();

  /* Pour la journée en cours, reconstruire la chronologie séquentielle détaillée
     directement depuis les Timelines brutes (t.evs) : préserve les sonneries
     (cyan), non répondus (rose) et rejetés (rouge) séparément sans fusion
     grossière ni dépendance au déploiement serveur. */
  if (isToday && t && Array.isArray(t.evs) && t.evs.length) {
    const d0 = toAbs(S.date, 0, tz), d1 = toAbs(S.date, 1440, tz);
    const detailed = buildDetailedRealSegs(t.evs.concat(t.loEvs || []), d0, d1, nowMs, fmtHms);
    if (detailed.length) realList = detailed;
  }

  const realRows = realList.map(x => {
    let dur = '-';
    if (x._durSec != null) dur = fmtSecs(x._durSec);
    else {
      const a = secOf(x.s), b = secOf(x.e);
      dur = (a != null && b != null) ? fmtSecs(b >= a ? b - a : b + 86400 - a) : '-';
    }
    const endTxt = x._live ? '<span class="as-muted">en cours</span>' : esc(x.e);
    const dotColor = (isRejectedRow(x) && (x.c === 'rose' || !x.c)) ? RC.crimson : (RC[x.c] || '#94a3b8');
    return `<tr><td>${esc(x.s)} → ${endTxt}</td><td><span style="display:inline-block;width:7px;height:7px;border-radius:2px;background:${dotColor};margin-right:5px"></span>${esc(realLabel(x))}${x.p ? ' <span class="as-muted">· pause</span>' : ''}</td><td class="as-c">${dur}</td></tr>`;
  });
  const sc = ASRV.cache.get(S.date);
  const tlLoaded = (isToday && S.tl.ok) || !!(sc && sc.rows && !sc.failed) || !!t;
  /* Réalisé découpé en COLONNES côte à côte (15 segments par colonne, en-tête
     répété) : dans l'expand inline, les données se répètent vers la DROITE
     (flex-wrap) au lieu d'allonger la page vers le bas. Le découpage se fait
     sur le TABLEAU de lignes (jamais sur la chaîne HTML : trancher la chaîne
     tous les 15 caractères produisait des centaines de fragments cassés et
     figeait l'onglet). */
  const CHUNK = 15;
  const realCols = (() => {
    if (!realRows.length) return '';
    const chunks = [];
    for (let i = 0; i < realRows.length; i += CHUNK) chunks.push(realRows.slice(i, i + CHUNK));
    return chunks.map((ch, ci) => `<div class="as-detailbox"><table class="as-mini"><thead><tr><th>Créneau</th><th>Activité (réalisé)${ci > 0 ? ' (suite)' : ''}</th><th class="as-c">Durée</th></tr></thead><tbody>${ch.join('')}</tbody></table></div>`).join('');
  })();
  const emptyRealMsg = tlLoaded
    ? 'Aucun segment réalisé enregistré pour le moment'
    : 'Aucun réalisé (Timelines indisponibles pour cette date)';
  const realBody = realCols || ((sc && !sc.rows && !sc.failed)
    ? '<div class="as-detailbox"><table class="as-mini"><tbody><tr><td style="padding:8px 0"><span class="load-spin" style="justify-content:flex-start;padding:4px 0"><span class="wait-spin"></span>Réalisé (Timelines) en cours de récupération…</span></td></tr></tbody></table></div>'
    : `<div class="as-detailbox"><table class="as-mini"><tbody><tr><td class="as-muted">${emptyRealMsg}</td></tr></tbody></table></div>`);
  return `<div class="as-detail-cols"><div class="as-detailbox"><table class="as-mini"><thead><tr><th>Créneau</th><th>Activité (planning)</th><th>Tag OBS</th><th>Tag COM</th></tr></thead><tbody>${segs || '<tr><td colspan="4" class="as-muted">Aucune activité planifiée</td></tr>'}</tbody></table></div>${realBody}</div>${live}`;
}
/* ── Vue GRILLE HORAIRE (Gantt) ── */
function paintGantt(list, iso) {
  const tz = tzName(), today = iso === todayISO(tz), now = Date.now();
  const withSegs = list.filter(r => r.segs.some(s => s.s != null));
  if (!withSegs.length) return `<div class="as-empty">Aucune activité horodatée à afficher</div>`;
  let lo = 1440, hi = 0; withSegs.forEach(r => r.segs.forEach(s => { if (s.s != null) { lo = Math.min(lo, s.s); hi = Math.max(hi, s.e); } }));
  lo = Math.max(0, Math.floor(lo / 60) * 60 - 0); hi = Math.min(2880, Math.ceil(hi / 60) * 60);
  const PX = 0.75, W = (hi - lo) * PX;              // 45 px / heure
  const ticks = []; for (let m = lo; m <= hi; m += 60) ticks.push(m);
  const head = ticks.map((m, i) => `<div class="as-gt" style="left:${(m - lo) * PX}px${i === 0 ? ';transform:translateX(3px)' : ''}">${pad((m / 60) % 24)}h</div>`).join('');
  const grid = ticks.map(m => `<div class="as-gl" style="left:${(m - lo) * PX}px"></div>`).join('');
  const nowM = today ? (now - toAbs(iso, 0, tz)) / 60000 : null;
  const nowLine = nowM != null && nowM >= lo && nowM <= hi ? `<div class="as-gnow" style="left:${(nowM - lo) * PX}px"></div>` : '';
  const nameW = ganttNameWidth(sortList(withSegs).map(r => `${r.name || r.nice || ''}${r.conn.k === 'LATE' ? ' ' + fmtDelta(r.conn.delta) : r.conn.k === 'MISSING' ? ' ∅' : ''}`));
  const rows = sortList(withSegs).map(r => {
    const blocks = r.segs.filter(s => s.s != null).map(s => { const F = FAMILIES[s.fam]; const col = isLunch(s.act) ? '#f97316' : F.color; return `<div class="as-gb" style="left:${(s.s - lo) * PX}px;width:${Math.max(2, (s.e - s.s) * PX - 1)}px;background:${col}" title="${esc(s.act)} · ${fmtMin(s.s)}–${fmtMin(s.e)} (${s.obs}/${s.com})"></div>`; }).join('');
    let real = '';
    if (today && S.tl.ok) { const t = tlLookupForRec(r); if (t) { const base = toAbs(iso, 0, tz); real = t.ivs.map(iv => { const a = (iv[0] - base) / 60000, b = (iv[1] - base) / 60000; if (b < lo || a > hi) return ''; return `<div class="as-gr" style="left:${(Math.max(a, lo) - lo) * PX}px;width:${Math.max(1, (Math.min(b, hi) - Math.max(a, lo)) * PX)}px"></div>`; }).join(''); } }
    const ck = r.conn.k, late = ck === 'LATE' || ck === 'MISSING';
    return `<div class="as-grow"><div class="as-gname" style="flex:0 0 ${nameW}px" title="${esc(r.name)} (${r.nice})"><span class="as-gdot" style="background:${(CONN[ck] || CONN.NA).color}"></span>${esc(r.name || r.nice)}${late ? ` <b style="color:var(--err-tx)">${ck === 'LATE' ? fmtDelta(r.conn.delta) : '∅'}</b>` : ''}</div>
      <div class="as-gtrack" style="width:${W}px">${grid}${blocks}${real ? `<div class="as-greal">${real}</div>` : ''}${nowLine}</div></div>`;
  }).join('');
  const segsAll = withSegs.flatMap(r => r.segs);
  const hasLunch = segsAll.some(s => isLunch(s.act)), allLunch = segsAll.length && segsAll.every(s => isLunch(s.act));
  const legend = Object.keys(FAMILIES).filter(f => f !== 'DEJ' && !allLunch && withSegs.some(r => r.segs.some(s => s.fam === f))).map(f => `<span class="as-leg2"><i style="background:${FAMILIES[f].color}"></i>${FAMILIES[f].short}</span>`).join('')
    + (hasLunch ? '<span class="as-leg2"><i style="background:#f97316"></i>Lunch / Déjeuner</span>' : '')
    + (today && S.tl.ok ? '<span class="as-leg2"><i style="background:#0f766e;height:3px;margin-top:5px"></i>Connecté (Vonage)</span>' : '');
  return `<div class="as-legrow">${legend}</div><div class="overflow-auto as-scroll"><div style="min-width:${W + nameW}px">
    <div class="as-grow as-ghead"><div class="as-gname" style="flex:0 0 ${nameW}px">Agent <span class="as-muted">(trié : ${S.sort.k})</span></div><div class="as-gtrack" style="width:${W}px">${head}</div></div>${rows}</div></div>`;
}
const isLunch = (act) => /lunch|d[ée]jeuner/i.test(norm(act || ''));

/* Largeur de la colonne noms des grilles : mesurée au libellé le plus long
   (canvas si disponible, sinon estimation ~6,2 px/caractère) pour que les noms
   s'affichent en entier sans jamais déborder sur la zone des créneaux. */
function ganttNameWidth(labels) {
  if (!labels.length) return 250;
  let w = 0;
  try {
    const cv = document.createElement('canvas');
    const cx = cv.getContext && cv.getContext('2d');
    if (cx) { cx.font = '700 10.5px system-ui, -apple-system, "Segoe UI", sans-serif'; w = Math.ceil(Math.max(...labels.map(t => cx.measureText(t).width))); }
  } catch (e) { /* canvas indisponible */ }
  if (!w) w = Math.ceil(Math.max(...labels.map(t => t.length)) * 6.2);
  return Math.min(560, Math.max(250, w + 34));
}

/* ── Vue DEJ PAR CRÉNEAU : planifiés PROD groupés par horaire de Lunch identique ── */
function paintLunch(list, iso) {
  const prod = list.filter(r => r.fam === 'PROD' && r.planned && r.segs.some(s => isLunch(s.act) && s.s != null));
  if (!prod.length) return `<div class="as-empty">Aucun Lunch planifié pour ces filtres</div>`;
  const slot = (r) => r.segs.filter(s => isLunch(s.act) && s.s != null).sort((a, b) => a.s - b.s)[0];
  let lo = 1440, hi = 0; prod.forEach(r => { const s = slot(r); lo = Math.min(lo, s.s); hi = Math.max(hi, s.e); });
  lo = Math.max(0, Math.floor(lo / 60) * 60); hi = Math.min(2880, Math.ceil(hi / 60) * 60);
  const PX = 0.75, W = (hi - lo) * PX;              // 45 px / heure
  const ticks = []; for (let m = lo; m <= hi; m += 60) ticks.push(m);
  const head = ticks.map((m, i) => `<div class="as-gt" style="left:${(m - lo) * PX}px${i === 0 ? ';transform:translateX(3px)' : ''}">${pad((m / 60) % 24)}h</div>`).join('');
  const grid = ticks.map(m => `<div class="as-gl" style="left:${(m - lo) * PX}px"></div>`).join('');
  const groups = new Map();
  prod.forEach(r => { const s = slot(r); const k = s.s + '-' + s.e; (groups.get(k) || groups.set(k, []).get(k)).push({ r, s }); });
  const ordered = [...groups.entries()].map(([k, arr]) => ({ start: +k.split('-')[0], end: +k.split('-')[1], arr }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const nameW = ganttNameWidth(prod.map(r => `${r.name || r.nice || ''}${r.shiftS != null ? ` shift ${fmtMin(r.shiftS)}→${fmtMin(r.shiftE)}` : ''}`));
  const rows = ordered.map(g => {
    const items = g.arr.sort((a, b) => String(a.r.name || a.r.nice).localeCompare(String(b.r.name || b.r.nice))).map(({ r, s }) =>
      `<div class="as-grow"><div class="as-gname" style="flex:0 0 ${nameW}px" title="${esc(r.name)} (${r.nice})">${esc(r.name || r.nice)}${r.shiftS != null ? ` <i class="as-muted">shift ${fmtMin(r.shiftS)}→${fmtMin(r.shiftE)}</i>` : ''}</div>
        <div class="as-gtrack" style="width:${W}px">${grid}<div class="as-gb" style="left:${(s.s - lo) * PX}px;width:${Math.max(2, (s.e - s.s) * PX - 1)}px;background:#f97316" title="${esc(s.act)} · ${fmtMin(s.s)}–${fmtMin(s.e)}"></div></div></div>`).join('');
    return `<div class="as-grow as-ghead"><div class="as-gname" style="flex:0 0 ${nameW}px"><b style="color:var(--ink-orange)">${fmtMin(g.start)} → ${fmtMin(g.end)}</b> <span class="as-muted">· ${g.arr.length} agent${g.arr.length > 1 ? 's' : ''}</span></div><div class="as-gtrack" style="width:${W}px"></div></div>${items}`;
  }).join('');
  return `<div class="as-legrow"><span class="as-leg2"><i style="background:#f97316"></i>Lunch / Déjeuner</span><span class="as-muted">planifiés PROD uniquement · ${ordered.length} créneau${ordered.length > 1 ? 'x' : ''} · ${prod.length} agent${prod.length > 1 ? 's' : ''}</span></div><div class="overflow-auto as-scroll"><div style="min-width:${W + nameW}px">
    <div class="as-grow as-ghead"><div class="as-gname" style="flex:0 0 ${nameW}px">Agent <span class="as-muted">(groupé par horaire de Lunch)</span></div><div class="as-gtrack" style="width:${W}px">${head}</div></div>${rows}</div></div>`;
}

/* ── Vue PAR CATÉGORIE (listes de noms) ── */
function paintGroups(list) {
  const byFam = {}; list.forEach(r => { (byFam[r.fam] = byFam[r.fam] || []).push(r); });
  const fams = Object.keys(byFam).sort((a, b) => FAMILIES[a].order - FAMILIES[b].order);
  if (!fams.length) return `<div class="as-empty">Aucun agent pour ces filtres</div>`;
  return `<div class="as-groups">${fams.map(f => {
    const F = FAMILIES[f], arr = byFam[f];
    const sub = {}; arr.forEach(r => { const k = f === 'PROD' ? (r.conn.k !== 'NA' ? CONN[r.conn.k].label : 'Planifiés') : (r.com || '-'); (sub[k] = sub[k] || []).push(r); });
    const keys = Object.keys(sub).sort((a, b) => sub[b].length - sub[a].length);
    return `<div class="as-gcard" style="--gc:${F.color}"><div class="as-gch"><span style="color:${F.text}">${F.label}</span><b style="color:${F.text}">${arr.length}</b></div>
      ${keys.map(k => `<div class="as-gsub"><div class="as-gsubt">${esc(k)} <b>${sub[k].length}</b></div><div class="as-gnames">${sortList(sub[k]).map(r => `<span class="as-gn" title="${esc(r.nice)}${r.shiftS != null ? ' · ' + fmtMin(r.shiftS) + '→' + fmtMin(r.shiftE) : ''}${r.conn.delta != null ? ' · ' + fmtDelta(r.conn.delta) : ''}">${esc(r.name || r.nice)}${r.shiftS != null && f === 'PROD' ? ` <i>${fmtMin(r.shiftS)}</i>` : ''}${r.conn.k === 'LATE' ? ` <em>${fmtDelta(r.conn.delta)}</em>` : ''}</span>`).join('')}</div></div>`).join('')}</div>`;
  }).join('')}</div>`;
}

/* ── Accès rapides ── */
function paintQuick(recs) {
  const el = $('as-qa'); if (!el) return;
  const c = (fn) => recs.filter(fn).length;
  const chips = [
    ['all', 'Tous', recs.length], ['prod', 'Planifiés', c(r => r.fam === 'PROD')], ['conge', 'En congé', c(r => r.fam === 'CONGE')], ['do', 'Day Off', c(r => r.fam === 'DO')],
    ['abs', 'Absents', c(r => r.fam === 'ABS_J' || r.fam === 'ABS_NJ')], ['late', 'En retard', c(r => r.conn.k === 'LATE')], ['missing', 'Non connectés', c(r => r.conn.k === 'MISSING')],
    ['noplan', 'Sans planning', c(r => r.fam === 'NOPLAN')], ['anom', 'Anomalies', c(r => r.flags.length || ['LATE', 'MISSING', 'EARLYOUT'].includes(r.conn.k) || ['ABS_J', 'ABS_NJ', 'RETARD', 'DEPART'].includes(r.fam) || r.inProfil === false)]
  ];
  el.innerHTML = `<div class="as-quick-bar"><span class="as-quick-lbl">Accès rapides :</span><div class="as-quick">${chips.map(([k, l, n]) => `<button class="as-fc" data-chip="${k}">${l} <b>${n}</b></button>`).join('')}</div></div>${qualityHtml(recs)}`;
}

/* ── Export CSV ── */
function exportCSV() {
  const recs = sortList(dayRecords(S.date).filter(r => matches(r)));
  const head = ['Date', 'Nice ID', 'Workday ID', 'Agent', 'Projet', 'Statut', 'Tag OBS', 'Tag COM', 'Début shift', 'Fin shift', 'Activités', 'Connexion', '1ère connexion', 'Écart HH:MM'];
  const tz = tzName();
  const lines = recs.map(r => [S.date, r.nice, r.wd || '', r.name || '', r.proj || '', FAMILIES[r.fam].label, r.obs, r.com, fmtMin(r.shiftS), fmtMin(r.shiftE), r.segs.map(s => `${s.act}${s.s != null ? ' ' + fmtMin(s.s) + '-' + fmtMin(s.e) : ''}`).join(' | '), r.conn.k === 'NA' ? '' : CONN[r.conn.k].label, r.conn.first != null ? new Date(r.conn.first).toLocaleTimeString('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit' }) : '', r.conn.delta != null ? fmtDelta(r.conn.delta) : ''].map(v => `"${String(v).replace(/"/g, '""')}"`).join(';'));
  const blob = new Blob(['\ufeff' + [head.join(';'), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `check_assiduite_${S.date}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ── Rendu principal ── */
/* ── Stabilisation du scroll : render() reconstruit main.innerHTML (tick 5 s,
   calculs serveur…) ce qui recrée les conteneurs .as-scroll et remonte en haut.
   On capture la position de TOUS les conteneurs scrollables du document (le
   panel staffing #as-staffing est hors de #as-main - le limiter à main
   réinitialisait son scroll à chaque tick) + la page, puis on restaure. */
function captureScroll(root) {
  return { list: [...document.querySelectorAll('.as-scroll')].map(e => e.scrollTop), pageY: window.scrollY || 0 };
}
function restoreScroll(root, snap) {
  if (!snap) return;
  const els = [...document.querySelectorAll('.as-scroll')];
  els.forEach((e, i) => { if (snap.list[i] != null) e.scrollTop = snap.list[i]; });
  if ((window.scrollY || 0) !== snap.pageY && document.documentElement.scrollHeight >= snap.pageY) window.scrollTo(0, snap.pageY);
}
function render(light) {
  if (!S.built) return;
  syncTimelines();
  const iso = S.date, mk = monthKeyOf(iso), plan = S.plans.get(mk);
  $('as-datelabel').innerHTML = `<b>${longDate(iso)}</b>${iso === todayISO(tzName()) ? ' <span class="as-today">AUJOURD\'HUI</span>' : ''}`;
  paintStatus(); paintStrip();
  $('as-views').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.view === S.view));
  const main = $('as-main');
  if (!plan) {
    const src = S.src.get(mk) || {};
    $('as-kpis').innerHTML = ''; $('as-dist').innerHTML = ''; $('as-staffing').innerHTML = ''; $('as-cover').innerHTML = ''; $('as-facets').innerHTML = ''; $('as-qa').innerHTML = '';
    main.innerHTML = `<div class="as-empty fadein">
      <div style="font-size:26px"><span class="spin">↻</span></div>
      <b>${S.loading.has(mk) ? `Chargement du planning ${mk}…` : `Planning ${mk} en cours de récupération`}</b>
      <div class="as-muted" style="margin-top:4px">Chargement automatique : les fichiers Horaire Agent / Profil Agent du mois sont récupérés par le collector et servis par le Worker - aucune action requise.</div>
      <div style="max-width:640px;margin:12px auto 0;text-align:left">
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          <div class="load-spin" style="margin-top:12px"><span class="wait-spin wait-spin-lg"></span>Récupération du planning en cours…</div>
      </div>
      ${src.error ? `<div class="as-muted" style="margin-top:6px; color:var(--err-tx)">⚠ ${esc(src.error)} - nouveau tentatif automatique dans quelques instants.</div>` : ''}
    </div>`;
    $('as-count').textContent = '';
    return;
  }
  const recs = dayRecords(iso);
  paintKpis(recs, iso); paintDist(recs); paintStaffing(recs, iso);
  if (!light) paintFacets(recs); else { /* recherche : facettes conservées, comptage mis à jour */ paintFacets(recs); }
  const list = recs.filter(r => matches(r));
  paintCover(list, iso); paintQuick(recs);
  $('as-count').textContent = `${list.length} / ${recs.length} agents`;
  const snap = captureScroll(main);
  main.innerHTML = S.view === 'gantt' ? paintGantt(list, iso) : S.view === 'groups' ? paintGroups(list) : S.view === 'lunch' ? paintLunch(list, iso) : paintTable(list, iso);
  if (!recs.some(r => r.segs.length)) main.innerHTML = `<div class="as-empty"><b>Aucune ligne de planning pour le ${longDate(iso)}</b><div class="as-muted">Le fichier chargé couvre : ${[...plan.byDate.keys()].sort().slice(0, 1)} → ${[...plan.byDate.keys()].sort().slice(-1)}</div></div>` + main.innerHTML;
  restoreScroll(main, snap);
}

/* ───────────────────────── 12. INITIALISATION ───────────────────────── */
let timer = null;
function init() {
  S.date = todayISO(tzName());
  buildShell();
  render();
  paintSrv();
  fetchAssiduiteCompute(S.date);
  loadMonth(monthKeyOf(S.date));
  clearInterval(timer);
  timer = setInterval(() => {
    const tab = $('tab-assiduite');
    if (!tab || tab.classList.contains('hidden')) { syncTimelines(); return; }   // archive des connexions même hors onglet
    const mk = monthKeyOf(S.date);
    if (!S.plans.has(mk) && !S.loading.has(mk)) loadMonth(mk, true);             // réessai auto tant que le planning n'est pas arrivé
    /* Jours passés : retry auto tant que le calcul serveur n'a pas abouti
       (la journée est récupérée par le collector à la demande, 1-2 cycles).
       Entrée stale (dernières données valides conservées) : on continue de
       retenter pour rafraîchir, sinon « nouvelle tentative automatique »
       affiché par paintSrv serait faux. */
    const c = ASRV.cache.get(S.date);
    if (S.date === todayISO(tzName()) || !c || c.failed || c.stale) { render(); fetchAssiduiteCompute(S.date); }
  }, 5000);
}
window.ASSIDUITE = { init, S, parseHoraireRows, parseProfilRows, buildPlan, classify, connStatus, toAbs, detectKind, FAMILIES, _render: render,
  fetchAssiduiteCompute, ASRV,
  resolveNiceId, listeActiveEntry, LISTE_ACTIVE_AGENTS };
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.querySelector('[data-tab="assiduite"]');
  if (btn) btn.addEventListener('click', () => { if (!S.built) init(); else render(); });
  if (location.hash.slice(1) === 'assiduite') init();
  setInterval(syncTimelines, 2000);                                       // canal dédié : état frais même hors onglet
});
})();
