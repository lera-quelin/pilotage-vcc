// Test du calcul serveur de l'Audit : POST /planning_parsed, GET /api/audit/compute
// (détections calculées par le Worker depuis la base : planning parsé + Timelines du DO)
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

/* Dates : fuseau Audit (Antananarivo, UTC+3) — hier = fenêtre live D-2→J, hors "today" */
const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const iso = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
const mk = iso.slice(5, 7) + iso.slice(0, 4);
const abs = (minutes) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - 3 * 3600e3 + minutes * 60000;
const isoOf = (ms) => new Date(ms).toISOString();

/* Planning parsé : 4 agents planifiés PROD 08:00-17:00 (tel que le collector les pousse) */
const LA = {
  '3062146': { n: 'ABDALLAH Kadafi', w: '102573444', l: 'Kadafi WEB_PST42_148', c: 'LOT UNIQUE' },
  '3062115': { n: 'ANRIANOMENISOA Norette Alida', w: '102617423', l: 'Alida WEB_PST42_177', c: 'LOT UNIQUE' },
  '3062095': { n: 'RAZAFINDRAFARA Marie Olivia', w: '102615559', l: 'Olivia WEB_PST42_179', c: 'LOT UNIQUE' },
  '3031509': { n: 'RAZAFIMINO Lalaina Faliana', w: '102544852', l: 'Lalaina WEB_PST42_254', c: 'LOT 1 & LOT 2' },
  '3069999': { n: 'TEST Tolera', w: '102999999', l: 'Tolera WEB_PST42_999', c: 'LOT UNIQUE' }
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
      byDate: { [iso]: [mkRec('3062146', 'ABDALLAH Kadafi'), mkRec('3062115', 'ANRIANOMENISOA Norette Alida'), mkRec('3062095', 'RAZAFINDRAFARA Marie Olivia'), mkRec('3031509', 'RAZAFIMINO Lalaina Faliana'), mkRec('3069999', 'TEST Tolera')] },
      profils: Object.fromEntries(Object.entries(LA).map(([nice, v]) => [nice, { wd: v.w, name: v.n }]))
    }
  },
  liste_active: LA,
  ts: Date.now()
};

/* Timelines (format collector) : A retard 15 min, B absent, C départ anticipé 15:00, D déjeuner 90 min */
const agents = [
  { agentId: '102573444', name: 'Kadafi WEB_PST42_148', timeline: [{ s: isoOf(abs(495)), d: 2 * 3600e3, l: 'Voice 1' }, { s: isoOf(abs(600)), d: 5 * 60000, l: 'Break', p: true }] },
  { agentId: '102617423', name: 'Alida WEB_PST42_177', timeline: [] },
  { agentId: '102615559', name: 'Olivia WEB_PST42_179', timeline: [{ s: isoOf(abs(480)), d: 6 * 3600e3, l: 'Voice 1' }, { s: isoOf(abs(840)), d: 5 * 60000, l: 'Break', p: true }, { s: isoOf(abs(845)), d: 55 * 60000, l: 'Voice 1' }] },
  { agentId: '102544852', name: 'Lalaina WEB_PST42_254', timeline: [
    { s: isoOf(abs(480)), d: 4 * 3600e3, l: 'Voice 1' },
    { s: isoOf(abs(720)), d: 90 * 60000, l: 'Lunch' },
    { s: isoOf(abs(810)), d: 3.5 * 3600e3, l: 'Voice 1' }
  ] },
  { agentId: '102999999', name: 'Tolera WEB_PST42_999', timeline: [{ s: isoOf(abs(480) + 45000), d: 2 * 3600e3 - 45000, l: 'Voice 1' }, { s: isoOf(abs(600)), d: 10 * 60000, l: 'Break', p: true }, { s: isoOf(abs(610)), d: 6 * 3600e3 - 10 * 60000, l: 'Voice 1' }] }
];

(async () => {
  /* 1. compute sans planning parsé → 503 explicite */
  let r = await worker.fetch(req('GET', '/api/audit/compute?date=' + iso), env);
  let j = await r.json();
  check('compute sans planning parsé → 503 no_planning_parsed', r.status === 503 && j.error === 'no_planning_parsed', JSON.stringify(j));

  /* 2. POST /planning_parsed (clé collector) → fusion par mois dans le DO */
  r = await worker.fetch(req('POST', '/planning_parsed', parsed, { 'X-API-Key': 'k' }), env);
  j = await r.json();
  check('POST /planning_parsed → ok', r.status === 200 && j.ok === true, JSON.stringify(j));
  r = await worker.fetch(req('POST', '/planning_parsed', { months: { '012027': { byDate: {}, profils: {} } }, liste_active: LA }, { 'X-API-Key': 'k' }), env);
  check('POST /planning_parsed autre mois → ok', r.status === 200);
  const stored = JSON.parse(state._sqlGet('vcc_planning_parsed'));
  check('Fusion par mois : 122026 et 012027 présents', stored && stored.months && stored.months[mk] && stored.months['012027'], Object.keys((stored && stored.months) || {}));
  r = await worker.fetch(req('POST', '/planning_parsed', parsed, { 'X-API-Key': 'bad' }), env);
  check('POST /planning_parsed sans clé valide → 401 authentification requise', r.status === 401, String(r.status));

  /* 3. Timelines poussées via /timelines (route collector existante) */
  r = await worker.fetch(req('POST', '/timelines', { agents, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /timelines → ok', r.status === 200, String(r.status));

  /* 4. compute → détections attendues */
  r = await worker.fetch(req('GET', '/api/audit/compute?date=' + iso), env);
  j = await r.json();
  check('compute → 200 + src live', r.status === 200 && j.src === 'live', JSON.stringify(j).slice(0, 160));
  check('compute → champ tz = Antananarivo', j.tz === 'Indian/Antananarivo', String(j.tz));
  check('A. Retard 15 min pour Kadafi (uid iso)', j.lates.length === 1 && j.lates[0].uid === `late|${iso}|3062146` && j.lates[0].durSec === 900, JSON.stringify(j.lates));
  check('A. Colonnes Début/Fin Shift présentes', j.lates[0].debutShift === '08:00:00' && j.lates[0].finShift === '17:00:00', JSON.stringify(j.lates[0]));
  check('A. Retard 45 s de Tolera → bascule AUTO en latesTolere (hors checklist)', j.latesTolere && j.latesTolere.length === 1 && j.latesTolere[0].uid === `late|${iso}|3069999` && j.latesTolere[0].durSec === 45, JSON.stringify(j.latesTolere));
  check('A. latesTolere : Tolera absent de la checklist des retards', !j.lates.some(x => x.nice === '3069999'), JSON.stringify(j.lates));
  check('C. Absence détectée pour Alida', j.absences.length === 1 && j.absences[0].uid === `abs|${iso}|3062115`, JSON.stringify(j.absences));
  check('D. Départ anticipé pour Olivia (15:00 vs 17:00)', j.early.length === 1 && j.early[0].uid === `early|${iso}|3062095` && j.early[0].endReel === '15:00:00' && j.early[0].durMs === 2 * 3600e3, JSON.stringify(j.early));
  check('Pause A. Déjeuner 90 min → dépassement 30 min pour Lalaina', j.lunch.length === 1 && j.lunch[0].uid.startsWith(`lunch|${iso}|3031509`) && j.lunch[0].durMs === 30 * 60000, JSON.stringify(j.lunch));
  check('Pause B/C : pas de café excessif ; sans-pause = Lalaina uniquement (Lunch ≠ pause Away)', j.coffee.length === 0 && j.nopause.length === 1 && j.nopause[0].uid === `nopause|${iso}|3031509`, JSON.stringify({ coffee: j.coffee, nopause: j.nopause }));
  check('Gaps : aucun (aucun LoggedOut)', j.gaps.length === 0, JSON.stringify(j.gaps));
  check('Sous-onglet 1 : plan renvoyé (4 recs, 0 anomalie)', j.plan && j.plan.planLoaded === true && j.plan.noPlan.length === 0 && j.plan.dup.length === 0, JSON.stringify(j.plan).slice(0, 200));
  check('Pause A. Déjeuner : colonnes Début pause / Durée pause présentes', j.lunch.length === 1 && j.lunch[0].pauseStart === '12:00:00' && j.lunch[0].pauseDur === '01:30:00', JSON.stringify(j.lunch[0]));

  /* 4b. Événements d'une AUTRE journée dans l'entrée Timelines live : ignorés
     (pas de dépassement/pause comptée sur une date qui n'a pas commencé) */
  const yIso = new Date(Date.parse(iso + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const prevAgents = [
    { agentId: '102573444', name: 'Kadafi WEB_PST42_148', timeline: [
      { s: isoOf(abs(720) - 86400000), d: 100 * 60000, l: 'Lunch' },
      { s: isoOf(abs(720) - 86400000), d: 100 * 60000, l: 'Break', p: true },
      { s: isoOf(abs(480) - 86400000), d: 8 * 3600e3, l: 'Voice 1' }
    ] }
  ];
  r = await worker.fetch(req('POST', '/timelines', { agents: prevAgents, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /timelines (événements veille) → ok', r.status === 200, String(r.status));
  r = await worker.fetch(req('GET', '/api/audit/compute?date=' + iso), env);
  j = await r.json();
  const lunchPoll = j.lunch.filter(x => x.uid.startsWith(`lunch|${iso}|3062146`));
  const coffeePoll = j.coffee.filter(x => x.uid === `coffee|${iso}|3062146`);
  const nopausePoll = j.nopause.filter(x => x.uid === `nopause|${iso}|3062146`);
  check('Événements de la veille ignorés : pas de déjeuner/café/sans-pause pollués pour le jour affiché', lunchPoll.length === 0 && coffeePoll.length === 0 && nopausePoll.length === 0, JSON.stringify({ lunch: lunchPoll, coffee: coffeePoll, nopause: nopausePoll }));
  r = await worker.fetch(req('GET', '/api/audit/compute?date=' + yIso), env);
  const jy = await r.json();
  check('La veille reste calculable (200) sans planning ce jour → détections vides', r.status === 200 && (jy.lunch || []).length === 0, JSON.stringify(jy.lunch || []).slice(0, 120));

  /* 5. compute date sans données → 404 explicite */
  const old = new Date(Date.parse(today + 'T00:00:00Z') - 30 * 86400000).toISOString().slice(0, 10);
  r = await worker.fetch(req('GET', '/api/audit/compute?date=' + old), env);
  j = await r.json();
  check('compute date hors mois parsé → 404 month_not_parsed', r.status === 404 && j.error === 'month_not_parsed', JSON.stringify(j));
  r = await worker.fetch(req('GET', '/api/audit/compute?date=bad'), env);
  check('compute date invalide → 400', r.status === 400);

  /* 6. POST /planning (xlsx bruts) toujours intact + /planning_parsed isolé */
  r = await worker.fetch(req('POST', '/planning', { month: mk, horaire: { name: 'h.xlsx', b64: Buffer.from('x').toString('base64') }, ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /planning intact', r.status === 200);
  const stored2 = JSON.parse(state._sqlGet('vcc_planning_parsed'));
  check('vcc_planning_parsed non écrasé par /planning', stored2 && stored2.months && stored2.months[mk] && stored2.months[mk].byDate, Object.keys((stored2 && stored2.months) || {}));

  /* 7. Routes existantes clés inchangées */
  r = await worker.fetch(req('GET', '/health'), env);
  check('GET /health intact', r.status === 200);
  r = await worker.fetch(req('POST', '/push', { agents: [] }, { 'X-API-Key': 'k' }), env);
  check('POST /push intact', r.status === 200);

  console.log(fails ? '\n' + fails + ' ÉCHEC(S)' : '\nTOUS LES TESTS COMPUTE PASSENT');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERREUR', e); process.exit(1); });
