// Test du calcul serveur de l'Assiduité : GET /api/assiduite/compute
// (statuts de connexion calculés par le Worker — affichage iso, temps réel préservé)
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

/* Hier (fenêtre live D-2→J, hors "today") */
const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const iso = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
const mk = iso.slice(5, 7) + iso.slice(0, 4);
const abs = (minutes) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - 3 * 3600e3 + minutes * 60000;
const isoOf = (ms) => new Date(ms).toISOString();

const LA = {
  '3062146': { n: 'ABDALLAH Kadafi', w: '102573444', l: 'Kadafi WEB_PST42_148', c: 'LOT UNIQUE' },
  '3062115': { n: 'ANRIANOMENISOA Norette Alida', w: '102617423', l: 'Alida WEB_PST42_177', c: 'LOT UNIQUE' },
  '3062095': { n: 'RAZAFINDRAFARA Marie Olivia', w: '102615559', l: 'Olivia WEB_PST42_179', c: 'LOT UNIQUE' },
  '3031509': { n: 'RAZAFIMINO Lalaina Faliana', w: '102544852', l: 'Lalaina WEB_PST42_254', c: 'LOT 1 & LOT 2' },
  '3039397': { n: 'Marie Louise Odette Razanamiaja', w: '102545640', l: 'MARIE LOUISE WEB_PST42_307', c: 'LOT 1' }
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
      byDate: {
        [iso]: [mkRec('3062146', 'ABDALLAH Kadafi'), mkRec('3062115', 'ANRIANOMENISOA Norette Alida'), mkRec('3062095', 'RAZAFINDRAFARA Marie Olivia'), mkRec('3031509', 'RAZAFIMINO Lalaina Faliana')],
        [today]: [mkRec('3062146', 'ABDALLAH Kadafi'), mkRec('3062115', 'ANRIANOMENISOA Norette Alida'), mkRec('3062095', 'RAZAFINDRAFARA Marie Olivia'), mkRec('3031509', 'RAZAFIMINO Lalaina Faliana')]
      },
      profils: Object.fromEntries(Object.entries(LA).map(([nice, v]) => [nice, { wd: v.w, name: v.n }]))
    }
  },
  liste_active: LA,
  ts: Date.now()
};
/* A retard 15 min · B absent · C départ anticipé 15:00 · D à l'heure · E (Marie Louise) au profil sans ligne planning */
const agents = [
  { agentId: '102573444', name: 'Kadafi WEB_PST42_148', timeline: [{ s: isoOf(abs(495)), d: 2 * 3600e3, l: 'Voice 1' }] },
  { agentId: '102617423', name: 'Alida WEB_PST42_177', timeline: [] },
  { agentId: '102615559', name: 'Olivia WEB_PST42_179', timeline: [{ s: isoOf(abs(480)), d: 6 * 3600e3, l: 'Voice 1' }, { s: isoOf(abs(840)), d: 5 * 60000, l: 'Break', p: true }, { s: isoOf(abs(845)), d: 55 * 60000, l: 'Voice 1' }] },
  { agentId: '102544852', name: 'Lalaina WEB_PST42_254', timeline: [{ s: isoOf(abs(480)), d: 9 * 3600e3, l: 'Voice 1' }] }
];

(async () => {
  /* 1. Sans planning parsé → 503 */
  let r = await worker.fetch(req('GET', '/api/assiduite/compute?date=' + iso), env);
  let j = await r.json();
  check('compute assiduité sans planning → 503 no_planning_parsed', r.status === 503 && j.error === 'no_planning_parsed', JSON.stringify(j));

  /* 2. Planning parsé + Timelines */
  r = await worker.fetch(req('POST', '/planning_parsed', parsed, { 'X-API-Key': 'k' }), env);
  check('POST /planning_parsed → ok', r.status === 200, String(r.status));
  r = await worker.fetch(req('POST', '/timelines', { agents, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /timelines → ok', r.status === 200, String(r.status));

  /* 3. compute → lignes + statuts serveur */
  r = await worker.fetch(req('GET', '/api/assiduite/compute?date=' + iso), env);
  j = await r.json();
  check('compute → 200 + tz Antananarivo', r.status === 200 && j.tz === 'Indian/Antananarivo', JSON.stringify(j).slice(0, 120));
  check('kpi absentéisme en temps exposé (absMs, plannedMs, absencePct, compteurs)', j.kpi && j.kpi.absMs > 0 && j.kpi.plannedMs > 0 && j.kpi.absencePct > 0 && j.kpi.dueShifts === 4 && j.kpi.missingShifts === 1, JSON.stringify(j.kpi));
  check('5 lignes (4 planning + 1 NOPLAN profil sans ligne)', j.rows.length === 5, 'rows=' + j.rows.length);
  const byNice = {};
  j.rows.forEach(row => { byNice[row.nice] = row; });
  check('Kadafi LATE, écart 900 s, 1ère co 08:15 (05:15 UTC)', byNice['3062146'].conn.k === 'LATE' && byNice['3062146'].conn.delta === 900 && byNice['3062146'].conn.first === abs(495), JSON.stringify(byNice['3062146'].conn));
  check('Alida MISSING (timeline vide, shift dépassé)', byNice['3062115'].conn.k === 'MISSING', JSON.stringify(byNice['3062115'].conn));
  check('Olivia EARLYOUT (dernière co 15:00 < fin PROD 17:00)', byNice['3062095'].conn.k === 'EARLYOUT' && new Date(byNice['3062095'].conn.last).toISOString() === isoOf(abs(900)), JSON.stringify(byNice['3062095'].conn));
  check('Lalaina ONTIME', byNice['3031509'].conn.k === 'ONTIME', JSON.stringify(byNice['3031509'].conn));
  check('Marie Louise : ligne NOPLAN, conn NA', byNice['3039397'] && byNice['3039397'].fam === 'NOPLAN' && byNice['3039397'].conn.k === 'NA', JSON.stringify(byNice['3039397']));
  check('Champs table présents (name, wd, shiftS/E, fam, inProfil)', byNice['3062146'].name === 'ABDALLAH Kadafi' && byNice['3062146'].wd === '102573444' && byNice['3062146'].shiftS === 480 && byNice['3062146'].inProfil === true, JSON.stringify(byNice['3062146']));

  /* 4. Aujourd'hui sans timelines → NODATA (parité avec la logique client) */
  r = await worker.fetch(req('GET', '/api/assiduite/compute?date=' + today), env);
  j = await r.json();
  check("aujourd'hui sans timelines → conn NODATA sur les planifiés", r.status === 200 && j.rows.filter(x => x.planned).every(x => x.conn.k === 'NODATA'), JSON.stringify(j.rows.map(x => [x.nice, x.conn.k])));

  /* 5. Erreurs */
  r = await worker.fetch(req('GET', '/api/assiduite/compute?date=bad'), env);
  check('date invalide → 400', r.status === 400);
  r = await worker.fetch(req('GET', '/api/assiduite/compute?date=2020-01-01'), env);
  j = await r.json();
  check('mois non parsé → 404 month_not_parsed', r.status === 404 && j.error === 'month_not_parsed', JSON.stringify(j));

  /* 6. Non-régression */
  r = await worker.fetch(req('GET', '/health'), env);
  check('GET /health intact', r.status === 200);
  r = await worker.fetch(req('GET', '/api/audit/compute?date=' + iso), env);
  check('/api/audit/compute intact (200)', r.status === 200, String(r.status));

  console.log(fails ? '\n' + fails + ' ÉCHEC(S)' : '\nTOUS LES TESTS ASSIDUITÉ-SERVEUR PASSENT');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERREUR', e); process.exit(1); });
