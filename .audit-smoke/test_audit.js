// Smoke test hors navigateur du module audit.js (DOM + ASSIDUITE + STATE simulés)
const fs = require('fs');
const path = require('path');
const listeners = {};
const els = {};
function mkEl(id) {
  return { id, _html: '', set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
    querySelectorAll: () => [], addEventListener() {}, contains: () => false,
    classList: { contains: () => true, toggle() {} } };
}
global.document = {
  addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
  getElementById: (id) => (els[id] = els[id] || mkEl(id)),
  createElement: () => Object.assign(mkEl(''), { appendChild() {} }),
  head: { appendChild() {} },
  activeElement: null
};
global.window = global;
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
global.confirm = () => true;

const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
const isoToday = today;
const toAbs = (dateISO, minutes, tz) => {
  const d = new Date(new Date(dateISO + 'T00:00:00').toLocaleString('sv-SE', { timeZone: tz }));
  return d.getTime() + minutes * 60000;
};
const rec = { nice: '3031509', name: 'RAZAFIMINO Lalaina Faliana', proj: 'WEB', date: isoToday,
  shiftS: 8 * 60, shiftE: 17 * 60,
  segs: [
    { act: 'voice 1', key: 'voice 1', obs: 'PROD', com: 'PROD', fam: 'PROD', s: 8 * 60, e: 12 * 60 },
    { act: 'lunch', key: 'lunch', obs: 'PROD', com: 'PROD', fam: 'PROD', s: 12 * 60, e: 13 * 60 },
    { act: 'voice 1', key: 'voice 1', obs: 'PROD', com: 'PROD', fam: 'PROD', s: 13 * 60, e: 17 * 60 }
  ], fam: 'PROD', flags: [], obs: 'PROD', com: 'PROD', actMain: '', planned: true, prodMin: 480 };

const dayMap = new Map([[isoToday, new Map([['3031509', rec]])]]);
const monthKey = isoToday.slice(5, 7) + isoToday.slice(0, 4);
global.ASSIDUITE = {
  S: {
    built: false,
    plans: new Map([[monthKey, { byDate: dayMap }]]),
    profils: new Map(),
    profilAny: new Map([['3031509', { nice: '3031509', wd: '102544852', name: 'RAZAFIMINO Lalaina Faliana' }]]),
    cfg: { tz: 'paris', tol: 0 },
    tl: { ok: true, map: new Map(), wdMap: new Map(), nameMap: new Map() }
  },
  listeActiveEntry: () => ({ nice: '3031509', n: 'RAZAFIMINO Lalaina Faliana', w: '102544852', l: 'Lalaina WEB_PST42_254', c: 'LOT 1' }),
  connStatus: (r, isoC) => ({ k: global.__connK || 'LATE', delta: 900, first: toAbs(isoC, 8 * 60 + 15, 'Europe/Paris'), last: toAbs(isoC, 16 * 60, 'Europe/Paris'), startAbs: toAbs(isoC, 480, 'Europe/Paris'), endAbs: toAbs(isoC, 1020, 'Europe/Paris') }),
  toAbs,
  resolveNiceId: () => '3031509',
  LISTE_ACTIVE_AGENTS: { '3031509': { n: 'RAZAFIMINO Lalaina Faliana', w: '102544852' } }
};

const base = isoToday + 'T';
const mk = (h, m, dMin, l, p) => ({ s: base + String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':00.000Z', l, d: dMin * 60000, p: !!p, w: !p, lo: false, c: p ? 'amber' : 'green' });
const mkl = (h, m, dMin) => Object.assign(mk(h, m, dMin, 'LoggedOut'), { lo: true, c: 'gray', w: false });
global.STATE = { agent_timelines: { server_ts: Date.now(), agents: [{ agentId: '3031509', name: 'Lalaina WEB_PST42_254',
  timeline: [mk(8, 15, 1, 'Connexion'), mkl(9, 0, 10), mk(9, 15, 2, 'Pause café', true), mk(9, 17, 2, 'Ready'), mk(12, 0, 80, 'Déjeuner', true), mk(13, 20, 1, 'Ready'), mk(16, 0, 1, 'Connexion')], summary: {} }] } };

const code = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'public', 'audit.js'), 'utf8');
new Function('window', 'STATE', 'document', 'localStorage', 'confirm', code)(global, global.STATE, global.document, global.localStorage, global.confirm);
const A = global.AUDIT;
A.S.date = isoToday; A.S.built = true;

let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : '')); if (!cond) fails++; };

const lates = A.detectLates(isoToday), gaps = A.detectGaps(isoToday), abs = A.detectAbsences(isoToday),
  early = A.detectEarlyOuts(isoToday), lunch = A.detectLunchLate(isoToday), coffee = A.detectCoffee(isoToday),
  nopause = A.detectNoPause(isoToday), plan = A.detectPlanningAnomalies(isoToday);

check('retard détecté (connexion 08:15 vs shift 08:00)', lates.length === 1 && lates[0].durSec === 900, JSON.stringify(lates[0]));
// Délogage réel : événement LoggedOut 09:00→09:10 (10 min) dans le shift
check('délogage LoggedOut ≥2min détecté (10 min, dans le shift)', gaps.length === 1 && gaps[0].durMs === 10 * 60000, JSON.stringify(gaps.map(g => [g.start, g.end, g.durMs])));
// Un simple silence entre activités (08:16→09:00, sans LoggedOut) n'est PAS un gap
check('silence sans LoggedOut ≠ gap (08:16→09:00 non détecté)', !gaps.some(g => g.durMs > 10 * 60000 + 60000), JSON.stringify(gaps.map(g => [g.start, g.end])));
check('retard déjeuner détecté (80 min > 60)', lunch.length === 1 && lunch[0].durMs === 20 * 60000, JSON.stringify(lunch[0]));
check('pause café en dépassement (2 min pris > 30 alloués ? non)', coffee.length === 0, JSON.stringify(coffee));
check('sans pause prise : non (pauses présentes)', nopause.length === 0, JSON.stringify(nopause));
check('planning : agent absent du profil (profilAny chargé → inProfil true)', plan.notInProfil.length === 0, JSON.stringify(plan.notInProfil));

// Routing : retard → 'Vrai retard' → section retard de l'onglet Nice
const it = lates[0];
A.ST.decisions[it.uid] = {};
// simule onCheck via routeItem interne : utiliser l'API publique
A.ST.nice = A.ST.nice || {};
(function () {
  // accès interne : réutilise les fonctions exportées via window.AUDIT
  const d = A.ST.decisions[it.uid];
  d.requal = 'Vrai retard';
  // routeItem n'est pas exporté ; simuler par un check DOM : on passe par detect + state
  // → on valide la table Nice vide puis on fait un test via innerHTML du rendu
})();
check('état persistable (JSON)', (() => { try { JSON.stringify(A.ST); return true; } catch (e) { return false; } })());

// Rendus sans exception
A.S.sub = 'plan'; A.render();
check('render plan', els['au-main'] && els['au-main'].innerHTML.includes('Planning et effectif') || (els['au-main']._html || '').length > 0);
A.S.sub = 'ecart'; A.render();
check('render écart contient Retards', (els['au-main']._html || '').includes("Retards à l'arrivée"));
check('render écart : colonnes Début Shift / Fin Shift présentes', (els['au-main']._html || '').includes('Début Shift') && (els['au-main']._html || '').includes('Fin Shift'));
A.S.sub = 'pauses'; A.render();
check('render pauses contient Déjeuner', (els['au-main']._html || '').includes('Déjeuner'));
A.S.sub = 'nice'; A.render();
check('render nice', (els['au-main']._html || '').includes('Saisi sur Nice') || (els['au-main']._html || '').includes('Nice'));
A.S.sub = 'pannes'; A.render();
check('render pannes', (els['au-main']._html || '').includes('Pannes impactantes'));

// ── Tests de routage (règles métier inter-onglets) ──
const late2 = A.detectLates(isoToday)[0];
A.routeItem(late2.uid, late2, 'Vrai retard');
check('Vrai retard → onglet Nice section Retards', A.ST.nice[late2.uid] && A.ST.nice[late2.uid].section === 'retard', JSON.stringify(A.ST.nice[late2.uid]));
A.unrouteItem(late2.uid);
A.routeItem(late2.uid, late2, 'Panne / Outage');
check('Retard requalifié Panne → onglet Pannes', A.ST.pannes[late2.uid] && A.ST.pannes[late2.uid].type === 'Retard', JSON.stringify(A.ST.pannes[late2.uid]));
A.unrouteItem(late2.uid);
A.routeItem(late2.uid, late2, 'Autre');
check('Retard requalifié Autre → validé sans transfert', A.ST.decisions[late2.uid] && A.ST.decisions[late2.uid].status === 'validated' && !A.ST.nice[late2.uid] && !A.ST.pannes[late2.uid]);
A.unrouteItem(late2.uid);

const gap2 = A.detectGaps(isoToday)[0];
A.routeItem(gap2.uid, gap2, 'Consultation médicale');
check('Gap requalifié Consultation médicale → Nice section Consultations', A.ST.nice[gap2.uid] && A.ST.nice[gap2.uid].section === 'consultation');
A.unrouteItem(gap2.uid);

global.__connK = 'MISSING';
const abs2 = A.detectAbsences(isoToday)[0];
global.__connK = null;
check('Absence présente pour test routage', !!abs2, JSON.stringify(abs2));
if (abs2) {
  A.routeItem(abs2.uid, abs2, 'Absence confirmée');
  check('Absence confirmée → Nice section Absences', A.ST.nice[abs2.uid] && A.ST.nice[abs2.uid].section === 'absence');
  A.unrouteItem(abs2.uid);
  A.routeItem(abs2.uid, abs2, 'Anomalie planning');
  check('Anomalie planning → validé sans transfert', A.ST.decisions[abs2.uid] && !A.ST.nice[abs2.uid]);
  A.unrouteItem(abs2.uid);
}

global.__connK = 'EARLYOUT';
const early2 = A.detectEarlyOuts(isoToday)[0];
global.__connK = null;
check('Départ anticipé détecté (dernier événement 17:00+1min vs fin 18:00? stub last=16:00)', !!early2, JSON.stringify(early2));
if (early2) {
  A.routeItem(early2.uid, early2, 'Départ anticipé');
  check('Départ anticipé → Nice section Départs', A.ST.nice[early2.uid] && A.ST.nice[early2.uid].section === 'depart');
  A.unrouteItem(early2.uid);
  A.routeItem(early2.uid, early2, 'Panne / Outage');
  check('Départ requalifié Panne → onglet Pannes', A.ST.pannes[early2.uid] && A.ST.pannes[early2.uid].type === 'Départ');
  A.unrouteItem(early2.uid);
}

const lunch2 = A.detectLunchLate(isoToday)[0];
A.routeItem(lunch2.uid, lunch2, null);   // lunch : validation directe (route par défaut 'nice:retard')
check('Retard après déjeuner confirmé → Nice section Retards', A.ST.nice[lunch2.uid] && A.ST.nice[lunch2.uid].section === 'retard', JSON.stringify(A.ST.nice[lunch2.uid]));
A.unrouteItem(lunch2.uid);
check('unroute nettoie tout', !A.ST.decisions[late2.uid] && !A.ST.nice[late2.uid] && !A.ST.pannes[late2.uid]);

// Ligne validée disparaît de la checklist source (dest nice) : late 'Vrai retard'
A.routeItem(late2.uid, late2, 'Vrai retard');
const lateAgain = A.detectLates(isoToday)[0];
check('Élément routé reste détectable (le filtrage se fait au rendu)', !!lateAgain && !!A.ST.nice[late2.uid]);
A.unrouteItem(late2.uid);

console.log(fails ? '\n' + fails + ' ÉCHEC(S)' : '\nTOUS LES TESTS PASSENT');
process.exit(fails ? 1 : 0);
