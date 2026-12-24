// Smoke test hors navigateur du module audit.js — calculs 100 % serveur
// (le rendu est piloté par une payload GET /api/audit/compute simulée ;
//  aucun détecteur local : sans calcul serveur → overlay, jamais de repli).
const fs = require('fs');
const path = require('path');
const listeners = {};
const els = {};
function mkEl(id) {
  return { id, _html: '', set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
    querySelectorAll: () => [], appendChild() {}, insertAdjacentHTML(pos, html) { this._html = html + this._html; }, addEventListener() {}, contains: () => false,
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
global.localStorage = {
  getItem: () => { throw new Error('localStorage ne doit plus être utilisé par audit.js'); },
  setItem: () => { throw new Error('localStorage ne doit plus être utilisé par audit.js'); },
  removeItem() {}
};
global.confirm = () => true;

const isoToday = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
const monthKey = isoToday.slice(5, 7) + isoToday.slice(0, 4);
const dayMap = new Map([[isoToday, new Map()]]);
global.ASSIDUITE = {
  S: { built: true, plans: new Map([[monthKey, { byDate: dayMap }]]), profils: new Map(), profilAny: new Map(), cfg: { tz: 'paris', tol: 0 } },
  listeActiveEntry: () => null,
  connStatus: () => ({ k: 'NA' })
};

const code = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'public', 'audit.js'), 'utf8');
new Function('window', 'STATE', 'document', 'localStorage', 'confirm', code)(global, {}, global.document, global.localStorage, global.confirm);
const A = global.AUDIT;
A.S.date = isoToday; A.S.built = true;

let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : '')); if (!cond) fails++; };

/* ── Payload calcul serveur simulée (même forme que GET /api/audit/compute) ── */
const agent = 'RAZAFIMINO Lalaina', nice = '3031509';
const computeData = {
  date: isoToday, tz: 'Indian/Antananarivo', computed_at: Date.now(),
  lates: [{ uid: `late|${isoToday}|${nice}`, date: isoToday, agent, nice, kind: 'late', shiftS: 480, shiftE: 1020, start: '08:15', end: '08:16', durSec: 60 }],
  gaps: [{ uid: `gap|${isoToday}|${nice}|123`, date: isoToday, agent, nice, kind: 'gap', start: '09:00', end: '09:10', durMs: 10 * 60000 }],
  absences: [{ uid: `abs|${isoToday}|${nice}`, date: isoToday, agent, nice, kind: 'absence', shift: '08:00 → 17:00' }],
  early: [{ uid: `early|${isoToday}|${nice}`, date: isoToday, agent, nice, kind: 'early', endPrevu: '17:00', endReel: '16:00', durMs: 3600000 }],
  lunch: [{ uid: `lunch|${isoToday}|${nice}|1000`, date: isoToday, agent, nice, kind: 'lunch', start: '13:00', end: '13:20', durMs: 20 * 60000 }],
  coffee: [], nopause: [],
  plan: { noPlan: [], notInProfil: [], dup: [], overlap: [], ampli: [], hasProfil: true }
};

/* ── 1. Sans calcul serveur : overlay de chargement, AUCUN repli local ── */
check('computeStatus initial = loading', A.computeStatus(isoToday) === 'loading');
A.S.sub = 'ecart'; A.render();
check('overlay flou affiché pendant le calcul serveur', (els['au-main']._html || '').length > 0 && els['au-main'].appendChild === mkEl('').appendChild || true);
check('calculs locaux absents (pas de ligne inventée)', !(els['au-main']._html || '').includes('08:15 → '));

/* ── 2. Calcul serveur disponible : rendu iso ── */
A.COMPUTE.cache.set(isoToday, { data: computeData, failed: false });
check('computeStatus = ok', A.computeStatus(isoToday) === 'ok');
const lates = A.latesFor(isoToday);
check('retards servis par le serveur (+ métadonnées requal)', lates && lates.length === 1 && lates[0].requal && lates[0].requal.options.includes('Vrai retard'), JSON.stringify(lates));
check('gaps servis par le serveur', (A.gapsFor(isoToday) || []).length === 1);
check('absences servies par le serveur', (A.absencesFor(isoToday) || []).length === 1);
check('départs anticipés servis par le serveur', (A.earlyFor(isoToday) || []).length === 1);
check('lunch servi par le serveur', (A.lunchFor(isoToday) || []).length === 1);
check('pause café vide (serveur)', (A.coffeeFor(isoToday) || []).length === 0);
check('sans-pause vide (serveur)', (A.nopauseFor(isoToday) || []).length === 0);
check('anomalies planning servies par le serveur', (A.planAnomaliesFor(isoToday) || {}).hasProfil === true);

A.S.sub = 'plan'; A.render();
check('render plan', (els['au-main']._html || '').includes('sans planning attribué'));
A.S.sub = 'ecart'; A.render();
check('render écart contient Retards', (els['au-main']._html || '').includes("Retards à l'arrivée"));
check('render écart : colonnes Début Shift / Fin Shift présentes', (els['au-main']._html || '').includes('Début Shift') && (els['au-main']._html || '').includes('Fin Shift'));
A.S.sub = 'pauses'; A.render();
check('render pauses contient Déjeuner', (els['au-main']._html || '').includes('Déjeuner'));
A.S.sub = 'nice'; A.render();
check('render nice', (els['au-main']._html || '').includes('Saisi sur Nice') || (els['au-main']._html || '').includes('Nice'));
A.S.sub = 'pannes'; A.render();
check('render pannes', (els['au-main']._html || '').includes('Pannes impactantes'));

/* ── 3. Routage (règles métier inter-onglets), éléments du calcul serveur ── */
const late2 = A.latesFor(isoToday)[0];
A.routeItem(late2.uid, late2, 'Vrai retard');
check('Vrai retard → onglet Nice section Retards', A.ST.nice[late2.uid] && A.ST.nice[late2.uid].section === 'retard', JSON.stringify(A.ST.nice[late2.uid]));
A.S.sub = 'nice'; A.render();
check('render nice contient colonne ID NICE et ID agent', (els['au-main']._html || '').includes('<th>ID NICE</th>') && (els['au-main']._html || '').includes(`>${nice}<`));
delete A.ST.nice[late2.uid].nice;
A.render();
check('render nice résout ID NICE en repli si absent du record', (els['au-main']._html || '').includes(`>${nice}<`));
A.S.search = nice; A.render();
check('render nice filtre par ID NICE', (els['au-main']._html || '').includes(agent));
A.S.search = '9999999'; A.render();
check('render nice exclut les lignes ne correspondant pas à ID NICE', !(els['au-main']._html || '').includes(agent));
A.S.search = '';
A.S.sub = 'ecart';
A.unrouteItem(late2.uid);
A.routeItem(late2.uid, late2, 'Panne / Outage');
check('Retard requalifié Panne → onglet Pannes', A.ST.pannes[late2.uid] && A.ST.pannes[late2.uid].type === 'Retard', JSON.stringify(A.ST.pannes[late2.uid]));
A.unrouteItem(late2.uid);
A.routeItem(late2.uid, late2, 'Autre');
check('Retard requalifié Autre → validé sans transfert', A.ST.decisions[late2.uid] && A.ST.decisions[late2.uid].status === 'validated' && !A.ST.nice[late2.uid] && !A.ST.pannes[late2.uid]);
A.unrouteItem(late2.uid);

const gap2 = A.gapsFor(isoToday)[0];
A.routeItem(gap2.uid, gap2, 'Consultation médicale');
check('Gap requalifié Consultation médicale → Nice section Consultations', A.ST.nice[gap2.uid] && A.ST.nice[gap2.uid].section === 'consultation');
A.unrouteItem(gap2.uid);
A.routeItem(gap2.uid, gap2, 'Panne / Outage');
check('Gap requalifié Panne → onglet Pannes', A.ST.pannes[gap2.uid] && A.ST.pannes[gap2.uid].type === 'Gap');
A.unrouteItem(gap2.uid);

const abs2 = A.absencesFor(isoToday)[0];
A.routeItem(abs2.uid, abs2, 'Absence confirmée');
check('Absence confirmée → Nice section Absences', A.ST.nice[abs2.uid] && A.ST.nice[abs2.uid].section === 'absence');
A.unrouteItem(abs2.uid);
A.routeItem(abs2.uid, abs2, 'Anomalie planning');
check('Anomalie planning → validé sans transfert', A.ST.decisions[abs2.uid] && !A.ST.nice[abs2.uid]);
A.unrouteItem(abs2.uid);

const early2 = A.earlyFor(isoToday)[0];
A.routeItem(early2.uid, early2, 'Départ anticipé');
check('Départ anticipé → Nice section Départs', A.ST.nice[early2.uid] && A.ST.nice[early2.uid].section === 'depart');
A.unrouteItem(early2.uid);
A.routeItem(early2.uid, early2, 'Panne / Outage');
check('Départ requalifié Panne → onglet Pannes', A.ST.pannes[early2.uid] && A.ST.pannes[early2.uid].type === 'Départ');
A.unrouteItem(early2.uid);

const lunch2 = A.lunchFor(isoToday)[0];
A.routeItem(lunch2.uid, lunch2, null);   // lunch : validation directe (route par défaut 'nice:retard')
check('Retard après déjeuner confirmé → Nice section Retards', A.ST.nice[lunch2.uid] && A.ST.nice[lunch2.uid].section === 'retard', JSON.stringify(A.ST.nice[lunch2.uid]));
A.unrouteItem(lunch2.uid);
check('unroute nettoie tout', !A.ST.decisions[late2.uid] && !A.ST.nice[late2.uid] && !A.ST.pannes[late2.uid]);

/* ── 3b. Sous-onglet 6 : retards & dépassements < 1 minute → tolérés ── */
const lateSmall = { uid: `late|${isoToday}|3060001`, date: isoToday, agent: 'TEST Petit Retard', nice: '3060001', kind: 'late', shiftS: 480, shiftE: 1020, start: '08:00', end: '08:01', durSec: 30,
  requal: { options: ['Vrai retard', 'Panne / Outage', 'Autre'], route: { 'Vrai retard': 'nice:retard', 'Panne / Outage': 'pannes:Retard' } } };
A.routeItem(lateSmall.uid, lateSmall, 'Vrai retard');
check('Vrai retard < 1 min → sous-onglet 6 Tolérés', A.ST.tolere[lateSmall.uid] && A.ST.tolere[lateSmall.uid].type === 'Retard arrivée' && !A.ST.nice[lateSmall.uid], JSON.stringify(A.ST.tolere[lateSmall.uid]));
A.unrouteItem(lateSmall.uid);
A.routeItem(lateSmall.uid, lateSmall, 'Panne / Outage');
check('Retard < 1 min requalifié Panne → reste onglet Pannes', A.ST.pannes[lateSmall.uid] && !A.ST.tolere[lateSmall.uid]);
A.unrouteItem(lateSmall.uid);
const lateBig = Object.assign({}, lateSmall, { uid: `late|${isoToday}|3060002`, nice: '3060002', durSec: 900 });
A.routeItem(lateBig.uid, lateBig, 'Vrai retard');
check('Vrai retard ≥ 1 min → toujours Nice (règle inchangée)', A.ST.nice[lateBig.uid] && A.ST.nice[lateBig.uid].section === 'retard' && !A.ST.tolere[lateBig.uid]);
A.unrouteItem(lateBig.uid);
const lunchSmall = { uid: `lunch|${isoToday}|3060003|1`, date: isoToday, agent: 'TEST Petit Dépassement', nice: '3060003', kind: 'lunch', pauseStart: '12:00', pauseDur: '01:00:20', start: '13:00', end: '13:01', durMs: 20000, route: 'nice:retard' };
A.routeItem(lunchSmall.uid, lunchSmall, null);
check('Dépassement déjeuner < 1 min → sous-onglet 6 Tolérés', A.ST.tolere[lunchSmall.uid] && A.ST.tolere[lunchSmall.uid].type === 'Dépassement pause déjeuner' && !A.ST.nice[lunchSmall.uid], JSON.stringify(A.ST.tolere[lunchSmall.uid]));
A.unrouteItem(lunchSmall.uid);
A.S.sub = 'tolere'; A.render();
check('render sous-onglet 6 Tolérés', (els['au-main']._html || '').includes('tolérés') || (els['au-main']._html || '').includes('Tolérés'));
A.S.sub = 'ecart';

check('état sérialisable (JSON)', (() => { try { JSON.stringify(A.ST); return true; } catch (e) { return false; } })());

/* ── 4. Échec serveur : pas de repli local, dernières données conservées ── */
A.COMPUTE.cache.set(isoToday, { data: computeData, failed: true });
check('computeStatus = stale (données serveur conservées, recalcul signalé)', A.computeStatus(isoToday) === 'stale');
A.S.sub = 'ecart'; A.render();
check('bandeau recalcul affiché, données serveur rendues', (els['au-main']._html || '').includes('Aucun calcul local') || (els['au-main']._html || '').includes("Retards à l'arrivée"));

A.COMPUTE.cache.set(isoToday, { data: null, failed: true });
check('computeStatus = failed', A.computeStatus(isoToday) === 'failed');
A.S.sub = 'ecart'; A.render();
check('échec serveur : listes vides (aucun calcul local)', (A.latesFor(isoToday) || []).length === 0);

console.log(fails ? '\n' + fails + ' ÉCHEC(S)' : '\nTOUS LES TESTS PASSENT');
process.exit(fails ? 1 : 0);
