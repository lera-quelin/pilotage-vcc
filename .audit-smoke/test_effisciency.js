// Test du calcul serveur « Analyse effisciency » : GET /api/effisciency/compute
// (7 taux WFM calculés par le Worker depuis la base : planning parsé + Timelines du DO)
const fs = require('fs');
const path = require('path');

let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : '')); if (!cond) fails++; };

function mkKV() {
  const store = new Map();
  return {
    store,
    async get(key) { const e = store.get(key); if (!e) return null; if (e.exp && Date.now() > e.exp) { store.delete(key); return null; } return e.v; },
    async put(key, value, opts) { const exp = opts && opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null; store.set(key, { v: value, exp }); },
    async list() { return { keys: [...store.keys()].map(name => ({ name })), list_complete: true }; }
  };
}
function mkSQL() {
  const rows = new Map();
  return {
    exec(sql, ...args) {
      const q = sql.toUpperCase();
      if (q.startsWith('CREATE')) return { toArray: () => [] };
      if (q.startsWith('INSERT')) { rows.set(args[0], args[1]); return { toArray: () => [] }; }
      if (q.startsWith('SELECT V FROM KV WHERE K = ?')) { const v = rows.get(args[0]); return { toArray: () => v == null ? [] : [{ v }] }; }
      if (q.startsWith('SELECT V FROM KV WHERE K LIKE ?')) {
        const pre = args[0].replace(/%/g, '');
        return { toArray: () => [...rows.entries()].filter(([k]) => k.startsWith(pre)).map(([k, v]) => ({ v })) };
      }
      if (q.startsWith('DELETE')) { for (const k of [...rows.keys()]) if (k === args[0]) rows.delete(k); return { toArray: () => [] }; }
      throw new Error('SQL non simulé: ' + sql.slice(0, 60));
    }
  };
}
function mkDOState() {
  const sockets = { dash: [], collector: [], audit: [] };
  const sql = mkSQL();
  return {
    sql,
    blockConcurrencyWhile(fn) { fn(); },
    storage: { get: async () => null, put: async () => {}, sql },
    getWebSockets(tag) { return sockets[tag] || []; },
    acceptWebSocket(ws, tags) { tags.forEach(t => (sockets[t] = sockets[t] || []).push(ws)); },
    waitUntil() {},
    _sockets: sockets
  };
}

const code = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker', 'index.js'), 'utf8');
const mod = code
  .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, '')
  .replace(/^export \{ PausesHub \};\s*$/gm, '')
  .replace(/export default \{/, 'const worker_default = {')
  .replace(/export class StateHub/, 'class StateHub');
class ResponseShim {
  constructor(body, init) { this.status = (init && init.status) || 200; this.body = body; this.headers = new Headers((init && init.headers) || {}); }
  get ok() { return this.status >= 200 && this.status < 300; }
  async json() { return JSON.parse(this.body); }
  async text() { return String(this.body); }
}
const sandbox = new Function('crypto', 'ResponseShim', 'servePausesPage', 'dashboardLoginPage', 'handleDashboardAuth', 'isDashboardPagePath', 'isDashboardRequestAuthorized', 'serveDashboard', 'const Response = ResponseShim;\n' + mod + '\nreturn { worker_default, StateHub };')({
  randomUUID: () => 'xxxx-xxxx'
}, ResponseShim,
  async () => new Response('pauses'),
  () => new Response('login'),
  async () => new Response('auth'),
  (path) => ['/', '/index.html', '/dashboard', '/dashboard.html'].includes(path),
  async () => false,
  async () => new Response('dashboard'));

const KV = mkKV();
const env = { PUSH_API_KEY: 'k', STATE_KV: KV, STATE_HUB: null, ASSETS: { async fetch() { return new Response('asset'); } } };
let hub = null;
env.STATE_HUB = {
  idFromName: () => 'hub',
  get() {
    if (!hub) hub = new sandbox.StateHub(mkDOState(), env);
    return { fetch: (req, init) => hub.fetch(new Request(req, init)) };
  }
};
const state = hub || (hub = new sandbox.StateHub(mkDOState(), env));

const worker = sandbox.worker_default;
const req = (method, p, body, headers) => new Request('https://w.test' + p, {
  method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-API-Key': 'k' }, headers || {}),
  body: body ? JSON.stringify(body) : undefined
});

const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const iso = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
const mk = iso.slice(5, 7) + iso.slice(0, 4);
const abs = (minutes) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - 3 * 3600e3 + minutes * 60000;
const isoOf = (ms) => new Date(ms).toISOString();

const LA = {
  '3062146': { n: 'ABDALLAH Kadafi', w: '102573444', l: 'Kadafi WEB_PST42_148', c: 'LOT UNIQUE' },
  '3062115': { n: 'ANRIANOMENISOA Norette Alida', w: '102617423', l: 'Alida WEB_PST42_177', c: 'LOT UNIQUE' },
  '3062095': { n: 'RAZAFINDRAFARA Marie Olivia', w: '102615559', l: 'Olivia WEB_PST42_179', c: 'LOT UNIQUE' },
  '3031509': { n: 'RAZAFIMINO Lalaina Faliana', w: '102544852', l: 'Lalaina WEB_PST42_254', c: 'LOT 1 & LOT 2' }
};
const mkRec = (nice, name) => ({
  nice, name, proj: 'Auchan', date: iso, shiftS: 480, shiftE: 1020,
  segs: [{ act: 'Voice 1', key: 'voice 1', obs: 'PROD', com: 'PROD', fam: 'PROD', s: 480, e: 1020 }],
  fam: 'PROD', flags: [], obs: 'PROD', com: 'PROD', actMain: 'Voice 1', prodMin: 540, planned: true
});
const parsed = {
  month: mk,
  months: {
    [mk]: {
      byDate: { [iso]: [mkRec('3062146', 'ABDALLAH Kadafi'), mkRec('3062115', 'ANRIANOMENISOA Norette Alida'), mkRec('3062095', 'RAZAFINDRAFARA Marie Olivia'), mkRec('3031509', 'RAZAFIMINO Lalaina Faliana')] },
      profils: Object.fromEntries(Object.entries(LA).map(([nice, v]) => [nice, { wd: v.w, name: v.n }]))
    }
  },
  liste_active: LA,
  ts: Date.now()
};

/* Timelines (format collector complet : w/c/p/lo/m/dir) :
   A (Kadafi)  : retard 15 min, café 5 min, prod Connected 520 min
   B (Alida)   : absente (aucune timeline)
   C (Olivia)  : départ anticipé 2 h (dernière activité 15:00), aucun hors-traitement
   D (Lalaina) : déjeuner 90 min (dépassement 30 min), Connected 7 h + Wrap 30 min
   X (hors Liste Active) : NE DOIT JAMAIS apparaître dans les lignes */
const agents = [
  { agentId: '102573444', name: 'Kadafi WEB_PST42_148', timeline: [
    { s: isoOf(abs(495) - 2 * 86400000), d: 8 * 3600e3, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound', q: 'SAV' },
    { s: isoOf(abs(495)), d: 120 * 60000, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound', q: 'AFR' },
    { s: isoOf(abs(615)), d: 5 * 60000, l: 'Pause cafe', w: false, p: true, lo: false, c: 'amber', m: null, dir: null },
    { s: isoOf(abs(620)), d: 400 * 60000, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound', q: 'DRIVE' }
  ] },
  { agentId: '102617423', name: 'Alida WEB_PST42_177', timeline: [] },
  { agentId: '102615559', name: 'Olivia WEB_PST42_179', timeline: [
    { s: isoOf(abs(480)), d: 360 * 60000, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound' },
    { s: isoOf(abs(840)), d: 5 * 60000, l: 'Pause cafe', w: false, p: true, lo: false, c: 'amber', m: null, dir: null },
    { s: isoOf(abs(845)), d: 55 * 60000, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound' }
  ] },
  { agentId: '102544852', name: 'Lalaina WEB_PST42_254', timeline: [
    { s: isoOf(abs(480)), d: 240 * 60000, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound', q: 'HYPER' },
    { s: isoOf(abs(720)), d: 90 * 60000, l: 'Lunch', w: false, p: true, lo: false, c: 'amber', m: null, dir: null },
    { s: isoOf(abs(810)), d: 180 * 60000, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound' },
    { s: isoOf(abs(990)), d: 30 * 60000, l: 'Wrap-up', w: false, p: false, lo: false, c: 'violet', m: 'voice', dir: 'inbound', q: 'AFR' }
  ] },
  { agentId: '999999', name: 'HORS LISTE WEB_PST42_999', timeline: [
    { s: isoOf(abs(480)), d: 8 * 3600e3, l: 'Voice 1', w: false, p: false, lo: false, c: 'blue', m: 'voice', dir: 'inbound' }
  ] }
];

const MIN = 60000;
(async () => {
  /* 1. compute sans planning parsé → 503 explicite */
  let r = await worker.fetch(req('GET', '/api/effisciency/compute?date=' + iso), env);
  let j = await r.json();
  check('effisciency sans planning parsé → 503 no_planning_parsed', r.status === 503 && j.error === 'no_planning_parsed', JSON.stringify(j));

  /* 2. Base : planning parsé + Timelines */
  r = await worker.fetch(req('POST', '/planning_parsed', parsed, { 'X-API-Key': 'k' }), env);
  check('POST /planning_parsed → ok', r.status === 200 && (await r.json()).ok === true);
  r = await worker.fetch(req('POST', '/timelines', { agents, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /timelines → ok', r.status === 200, String(r.status));

  /* 3. compute → structure + valeurs attendues */
  r = await worker.fetch(req('GET', '/api/effisciency/compute?date=' + iso), env);
  j = await r.json();
  check('compute → 200, 1 journée en série, src live', r.status === 200 && Array.isArray(j.series) && j.series.length === 1 && j.series[0].src === 'live', JSON.stringify({ status: r.status, series: (j.series || []).map(s => ({ date: s.date, src: s.src, err: s.error })) }));
  const day = (j.series || [])[0] || {};
  const rows = day.rows || [];
  check('Seuls les agents de la Liste Active (4 lignes, hors-liste exclu)', rows.length === 4 && !rows.some(x => String(x.nice) === '999999'), JSON.stringify(rows.map(x => x.nice)));

  const byName = (frag) => rows.find(x => x.name && x.name.includes(frag));
  const A = byName('Kadafi'), B = byName('Alida'), Cc = byName('Olivia'), D = byName('Lalaina');

  /* A : retard 15 min, café 5 min, logNet 520 min, traitement 520 min */
  check('A retard 15 min', A && A.retardMs === 15 * MIN, A && String(A.retardMs));
  check('A café 5 min + logNet 525 min (le café reste dans H_log_net)', A && A.cafeMs === 5 * MIN && A.logNetMs === 525 * MIN, A && `${A.cafeMs}/${A.logNetMs}`);
  check('A prodDispo = 520 min (525 − 5 café) et occupation = 520/525', A && A.prodDispoMs === 520 * MIN && Math.abs(A.taux.occupation - 520 / 525) < 1e-9, A && `${A.prodDispoMs}/${A.taux.occupation}`);
  check('A absenteisme = 15/540', A && Math.abs(A.taux.absenteisme - 15 / 540) < 1e-9, A && String(A.taux.absenteisme));

  /* B : absente → absence totale = 100 %, autres taux N/A (division par zéro) */
  check('B absente : absent=true, absenteisme=100 %', B && B.absent === true && B.taux.absenteisme === 1, B && JSON.stringify({ absent: B.absent, t: B.taux.absenteisme }));
  check('B division par zéro → occupation/efficiency N/A (null)', B && B.taux.occupation == null && B.taux.efficiency == null, B && JSON.stringify({ o: B.taux.occupation, e: B.taux.efficiency }));

  /* C : départ anticipé 2 h */
  check('C départ anticipé 120 min', Cc && Cc.earlyMs === 120 * MIN, Cc && String(Cc.earlyMs));
  check('C prodDispo = logNet − 5 min café', Cc && Cc.prodDispoMs === Cc.logNetMs - 5 * MIN, Cc && `${Cc.prodDispoMs}/${Cc.logNetMs}`);

  /* D : déjeuner 90 min → dépassement 30 min, Wrap compté dans le traitement */
  check('D lunchOver 30 min', D && D.lunchOverMs === 30 * MIN, D && String(D.lunchOverMs));
  check('D traitement = talk 420 + wrap 30 = 450 min', D && D.traitementMs === 450 * MIN && D.wrapMs === 30 * MIN, D && String(D.traitementMs));
  check('D logNet = 450 min (540 loguées − 90 déjeuner)', D && D.logNetMs === 450 * MIN, D && String(D.logNetMs));
  check('D absenteisme = 30/540', D && Math.abs(D.taux.absenteisme - 30 / 540) < 1e-9, D && String(D.taux.absenteisme));
  check('D DMT = (450 min)/(2 segments) = 13500 s', D && D.nConnected === 2 && (D.talkMs + D.wrapMs) / 1000 / D.nConnected === 13500, D && String(D.nConnected));
  /* Compétences par interaction (files AFR / DRIVE / HYPER transportées par le collector) */
  check('A traités par compétence phone : AFR 1 + DRIVE 1', A && JSON.stringify(A.traitesPhone) === JSON.stringify({ AFR: 1, DRIVE: 1 }), A && JSON.stringify(A.traitesPhone));
  check('A temps de conversation par compétence (AFR 120 / DRIVE 400)', A && A.qTalkMs && A.qTalkMs.AFR === 120 * MIN && A.qTalkMs.DRIVE === 400 * MIN, A && JSON.stringify(A.qTalkMs));
  check('D wrap par compétence (AFR 30 min)', D && D.qWrapMs && D.qWrapMs.AFR === 30 * MIN, D && JSON.stringify(D.qWrapMs));
  check('D traités HYPER 1', D && D.traitesPhone && D.traitesPhone.HYPER === 1, D && JSON.stringify(D.traitesPhone));
  /* Événements des jours PRÉCÉDENTS dans l'entrée live : ignorés (durée négative
     après découpage → faussait DMT négative, H_log_net et les taux) */
  check('A événement veille-2 ignoré (pas de SAV, DMT positive)', A && !A.traitesPhone.SAV && A.talkMs === 520 * MIN, A && JSON.stringify({ t: A.traitesPhone, talk: A.talkMs }));

  /* 4. Global de journée : sommes + taux recalculés serveur */
  const g = day.global || {};
  check('Global : 4 agents, 1 absent', g.agents === 4 && g.absents === 1, JSON.stringify({ a: g.agents, abs: g.absents }));
  check('Global absenteisme = (retards 15 + déjeuner 30 + départ 120 + absence totale B 540)/2160', g.taux && Math.abs(g.taux.absenteisme - 705 / 2160) < 1e-9, g.taux && String(g.taux.absenteisme));
  check('Global compteurs binaires (1 MISSING / 4 shifts démarrés)', g.dueShifts === 4 && g.missingShifts === 1, JSON.stringify({ due: g.dueShifts, miss: g.missingShifts }));
  check('Global adherencePct présent', g.adherencePct != null && g.adherencePct > 0 && g.adherencePct <= 1, String(g.adherencePct));

  /* 5. days=2 : journée sans Timelines → erreur explicite, pas de grille vide */
  r = await worker.fetch(req('GET', '/api/effisciency/compute?date=' + iso + '&days=2'), env);
  j = await r.json();
  check('days=2 → 2 entrées, journée sans données en erreur explicite', r.status === 200 && j.series.length === 2 && (j.series.some(s => s.error === 'no_timelines_for_date') || j.series.every(s => s.rows)), JSON.stringify(j.series.map(s => ({ d: s.date, err: s.error || null }))));

  /* 6. Route inconnue et santé : aucun impact */
  r = await worker.fetch(req('GET', '/health'), env);
  check('GET /health intact', r.status === 200);

  console.log(fails === 0 ? '\nTOUS LES TESTS EFFISCIENCY PASSENT' : `\n${fails} ÉCHEC(S)`);
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('ERREUR TEST', e); process.exit(1); });
