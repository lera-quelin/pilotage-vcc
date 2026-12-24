// Test du matching serveur des Timelines (auTlEntryFor) : parité avec la logique
// locale originale (tlLookupForRec). Deux cas qui renvoyaient MISSING à tort :
//   1. nom Liste Active au format 'NOM, Prénom' → fallback prénom APRÈS la virgule
//   2. byWd indexé par Nice ID résolu (pas par le WD du planning)
// Résultat attendu : conn.k = ONTIME (1ʳᵉ connexion exacte), jamais MISSING.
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

/* Agent A : nom 'NOM, Prénom' — ni WD ni log Vonage dans la Liste Active :
   seul le fallback prénom APRÈS la virgule (profilFirstname) peut le trouver.
   (Avant correctif : le serveur prenait le 1er token = nom de famille → MISSING.) */
/* Agent B : WD + log présents, agentId Vonage ≠ WD, rec.nice = clé LA :
   seul le lookup byWd par Nice ID (étape 3, parité tlLookupForRec) le trouve.
   (Avant correctif : byWd cherché avec la.w (WD) → toujours raté → MISSING.) */
const LA = {
  '3060001': { n: 'RAKOTO, Kanto', w: '', l: '', c: 'LOT UNIQUE' },
  '3060002': { n: 'ANDRIAMANAONA Feno', w: '102999001', l: 'Feno WEB_PST42_900', c: 'LOT UNIQUE' }
};
const mkRec = (nice, name, wd) => ({
  nice, name, proj: 'Auchan', date: iso, shiftS: 480, shiftE: 1020,
  segs: [{ act: 'Voice 1', key: 'voice 1', obs: 'PROD', com: 'PROD', fam: 'PROD', s: 480, e: 1020 }],
  fam: 'PROD', flags: [], obs: 'PROD', com: 'PROD', actMain: 'Voice 1', prodMin: 540, planned: true, wd: wd || ''
});
const parsed = {
  month: mk,
  months: {
    [mk]: {
      byDate: { [iso]: [mkRec('3060001', 'RAKOTO, Kanto'), mkRec('3060002', 'ANDRIAMANAONA Feno', '102999001')] },
      profils: Object.fromEntries(Object.entries(LA).map(([nice, v]) => [nice, { wd: v.w, name: v.n }]))
    }
  },
  liste_active: LA,
  ts: Date.now()
};
/* Timelines : agentId Vonage arbitraire (≠ WD), événement 1ʳᵉ connexion à 08:00 pile */
const agents = [
  { agentId: '888001', name: 'Kanto WEB_PST42_777', timeline: [{ s: isoOf(abs(480)), d: 9 * 3600e3, l: 'Voice 1' }] },
  { agentId: '888002', name: 'Feno WEB_PST42_900', timeline: [{ s: isoOf(abs(480)), d: 9 * 3600e3, l: 'Voice 1' }] }
];

(async () => {
  let r = await worker.fetch(req('POST', '/planning_parsed', parsed, { 'X-API-Key': 'k' }), env);
  check('POST /planning_parsed → ok', r.status === 200, String(r.status));
  r = await worker.fetch(req('POST', '/timelines', { agents, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /timelines → ok', r.status === 200, String(r.status));

  r = await worker.fetch(req('GET', '/api/assiduite/compute?date=' + iso), env);
  const j = await r.json();
  check('compute assiduité → 200 + src live', r.status === 200 && j.src === 'live', JSON.stringify(j).slice(0, 160));
  const rowA = (j.rows || []).find(x => x.nice === '3060001');
  const rowB = (j.rows || []).find(x => x.nice === '3060002');
  check('A (nom « NOM, Prénom ») trouvé via fallback prénom → ONTIME, pas MISSING', rowA && rowA.conn && rowA.conn.k === 'ONTIME' && rowA.conn.first != null, JSON.stringify(rowA && rowA.conn));
  check('B (agentId ≠ WD) trouvé via byWd/Nice ID → ONTIME, pas MISSING', rowB && rowB.conn && rowB.conn.k === 'ONTIME' && rowB.conn.first != null, JSON.stringify(rowB && rowB.conn));
  const missing = (j.rows || []).filter(x => x.conn && x.conn.k === 'MISSING').length;
  check('Aucun MISSING indu (2/2 agents connectés à l\'heure)', missing === 0, String(missing));

  r = await worker.fetch(req('GET', '/api/audit/compute?date=' + iso), env);
  const ja = await r.json();
  check('audit compute : A ni absent ni en retard', (ja.absences || []).length === 0 && (ja.lates || []).length === 0, JSON.stringify({ absences: ja.absences, lates: ja.lates }));

  console.log(fails ? `\n${fails} ÉCHEC(S)` : '\nTOUS LES TESTS MATCHING PASSENT');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERREUR TEST', e); process.exit(1); });
