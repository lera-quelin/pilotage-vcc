// Test /api/audit/recurrences (sous-onglets 7 et 8) : classification
// « Rejetés » = statut brut Rejected (rn/rs/rr transportés par le collector)
// vs « Non répondu » = Not accepted / autres ; + déjeuner / café agrégés 7 jours.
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

const LA = { '3062146': { n: 'ABDALLAH Kadafi', w: '102573444', l: 'Kadafi WEB_PST42_148', c: 'LOT UNIQUE' } };
const mkRec = (nice, name) => ({
  nice, name, proj: 'Auchan', date: iso, shiftS: 480, shiftE: 1020,
  segs: [{ act: 'Voice 1', key: 'voice 1', obs: 'PROD', com: 'PROD', fam: 'PROD', s: 480, e: 1020 }],
  fam: 'PROD', flags: [], obs: 'PROD', com: 'PROD', actMain: 'Voice 1', prodMin: 540, planned: true
});
const parsed = {
  month: mk,
  months: { [mk]: { byDate: { [iso]: [mkRec('3062146', 'ABDALLAH Kadafi')] }, profils: { '3062146': { wd: LA['3062146'].w, name: LA['3062146'].n } } } },
  liste_active: LA,
  ts: Date.now()
};

/* Timelines : 3 manqués - un Rejected (appels, rr=CallRejected), un Not accepted
   (appels, rs=NotAccepted), un Non répondu sans statut brut (mails, archives
   anciennes) + un déjeuner 100 min (dépassement 40 min) */
const agents = [
  { agentId: '102573444', name: 'Kadafi WEB_PST42_148', timeline: [
    { s: isoOf(abs(510)), d: 100 * 60000, l: 'Lunch', w: false, p: true, lo: false, c: 'amber', m: null, dir: null },
    { s: isoOf(abs(540)), d: 0, l: 'Non répondu', w: false, p: false, lo: false, c: 'rose', m: 'Phone', dir: 'Inbound', rn: 'Unexpected', rs: 'Unexpected', rr: 'CallRejected' },
    { s: isoOf(abs(600)), d: 0, l: 'Non répondu', w: false, p: false, lo: false, c: 'rose', m: 'Phone', dir: 'Inbound', rn: 'Unexpected', rs: 'NotAccepted', rr: '' },
    { s: isoOf(abs(660)), d: 0, l: 'Non répondu', w: false, p: false, lo: false, c: 'rose', m: 'Case-SF', dir: 'Inbound' }
  ] }
];

(async () => {
  let r = await worker.fetch(req('POST', '/planning_parsed', parsed, { 'X-API-Key': 'k' }), env);
  check('POST /planning_parsed → ok', r.status === 200);
  r = await worker.fetch(req('POST', '/timelines', { agents, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  check('POST /timelines → ok', r.status === 200, String(r.status));

  r = await worker.fetch(req('GET', '/api/audit/recurrences?date=' + iso + '&days=7'), env);
  const j = await r.json();
  check('recurrences → 200, fenêtre 7 jours', r.status === 200 && Array.isArray(j.window) && j.window.length === 7, JSON.stringify({ status: r.status, w: j.window }));
  check('Fenêtre se terminant à la date affichée', j.window[j.window.length - 1] === iso, JSON.stringify(j.window.slice(-2)));
  const m = (j.manques || [])[0] || {};
  check('Rejetés = Rejected uniquement (1 appel rejeté, 0 mail rejeté)', m.rejA === 1 && m.rejM === 0, JSON.stringify({ rejA: m.rejA, rejM: m.rejM }));
  check('Non répondu = Not accepted + sans statut (1 appel + 1 mail)', m.nrA === 1 && m.nrM === 1, JSON.stringify({ nrA: m.nrA, nrM: m.nrM }));
  check('Dates concernées = jour des occurrences', Array.isArray(m.dates) && m.dates.includes(iso), JSON.stringify(m.dates));
  const lunch = (j.lunch || [])[0] || {};
  check('Déjeuner 100 min → 1 récurrence, 40 min cumulées', lunch.n === 1 && lunch.durMs === 40 * 60000, JSON.stringify(lunch));

  /* Sans statut brut du tout (event label « Rejeté » en dur) → compté Rejeté (repli) */
  const agents2 = [
    { agentId: '102573444', name: 'Kadafi WEB_PST42_148', timeline: [
      { s: isoOf(abs(700)), d: 0, l: 'Rejeté', w: false, p: false, lo: false, c: 'slate', m: 'Phone', dir: 'Inbound' }
    ] }
  ];
  r = await worker.fetch(req('POST', '/timelines', { agents: agents2, server_ts: Date.now() }, { 'X-API-Key': 'k' }), env);
  r = await worker.fetch(req('GET', '/api/audit/recurrences?date=' + iso + '&days=7'), env);
  const j2 = await r.json();
  const m2 = (j2.manques || [])[0] || {};
  check('Repli archives anciennes : label « Rejeté » → rejA (sans statut brut)', m2.rejA === 1 && m2.nrA === 0, JSON.stringify({ rejA: m2.rejA, nrA: m2.nrA }));

  /* Fenêtre paramétrable (mode période côté dashboard) : days=20 et cap à 31 */
  r = await worker.fetch(req('GET', '/api/audit/recurrences?date=' + iso + '&days=20'), env);
  const j3 = await r.json();
  check('recurrences days=20 → fenêtre de 20 jours', r.status === 200 && Array.isArray(j3.window) && j3.window.length === 20, JSON.stringify({ status: r.status, w: j3.window && j3.window.length }));
  r = await worker.fetch(req('GET', '/api/audit/recurrences?date=' + iso + '&days=99'), env);
  const j4 = await r.json();
  check('recurrences days=99 → plafonné à 31 jours', r.status === 200 && Array.isArray(j4.window) && j4.window.length === 31 && j4.days === 31, JSON.stringify({ days: j4.days, w: j4.window && j4.window.length }));

  console.log(fails === 0 ? '\nTOUS LES TESTS RECURRENCES PASSENT' : `\n${fails} ÉCHEC(S)`);
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('ERREUR TEST', e); process.exit(1); });
