// Test du Worker : routes /api/audit (GET/POST) + DO /audit_set, /audit_get, /ws?channel=audit
// Simule : KV (TTL), SQLite DO (table kv), WebSockets, fetch global.
const fs = require('fs');
const path = require('path');

let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : '')); if (!cond) fails++; };

// ── Simulation KV avec expirationTtl ──
function mkKV() {
  const store = new Map();
  return {
    store,
    async get(key) { const e = store.get(key); if (!e) return null; if (e.exp && Date.now() > e.exp) { store.delete(key); return null; } return e.v; },
    async put(key, value, opts) { const exp = opts && opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null; store.set(key, { v: value, exp }); },
    async list() { return { keys: [...store.keys()].map(name => ({ name })), list_complete: true }; }
  };
}
// ── Simulation SQLite DO (table kv k,v) ──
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
// ── Simulation DO state ──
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
// Le DO est instancié une seule fois (idFromName('hub'))
let hub = null;
env.STATE_HUB = {
  idFromName: () => 'hub',
  get() {
    if (!hub) hub = new sandbox.StateHub(mkDOState(), env);
    return { fetch: (req, init) => hub.fetch(new Request(req, init)) };
  }
};
const state = hub || (hub = new sandbox.StateHub(mkDOState(), env));
const doState = state.state;   // accès aux sockets simulés

const worker = sandbox.worker_default;
const req = (method, p, body, headers) => new Request('https://w.test' + p, {
  method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-API-Key': 'k' }, headers || {}),
  body: body ? JSON.stringify(body) : undefined
});

(async () => {
  // 1. GET sans donnée → { found:false }
  let r = await worker.fetch(req('GET', '/api/audit?date=2026-12-18'), env);
  let j = await r.json();
  check('GET /api/audit sans donnée → found:false', r.status === 200 && j.found === false, JSON.stringify(j));

  // 2. POST écrit KV avec TTL 7 j + DO, broadcast AUDIT_UPDATED aux WS audit uniquement
  let auditMsg = null, dashMsg = null;
  doState._sockets.audit = [{ send: (m) => { auditMsg = m; } }];
  doState._sockets.dash = [{ send: (m) => { dashMsg = m; } }];
  const st = { decisions: { 'late|2026-12-18|3031509': { requal: 'Vrai retard', status: 'validated', at: 1 } }, nice: {}, pannes: {} };
  r = await worker.fetch(req('POST', '/api/audit', { date: '2026-12-18', rev: 42, state: st }), env);
  j = await r.json();
  check('POST /api/audit → ok + hub+kv', r.status === 200 && j.ok === true && j.stored === 'hub+kv', JSON.stringify(j));
  const kvEntry = KV.store.get('audit_state:2026-12-18');
  check('KV clé dédiée audit_state:<date>', !!kvEntry);
  check('KV TTL ≈ 7 jours', kvEntry && Math.abs(kvEntry.exp - Date.now() - 7 * 86400000) < 5000);
  const m2 = JSON.parse(auditMsg || '{}');
  check('Broadcast AUDIT_UPDATED sur canal audit', m2.type === 'AUDIT_UPDATED' && m2.date === '2026-12-18' && m2.rev === 42 && m2.state.decisions['late|2026-12-18|3031509'].requal === 'Vrai retard', auditMsg);
  check('WS dash existants NON pollués (aucun message)', dashMsg === null, String(dashMsg).slice(0, 80));

  // 3. GET relit depuis le DO
  r = await worker.fetch(req('GET', '/api/audit?date=2026-12-18'), env);
  j = await r.json();
  check('GET relit l\'état (DO)', r.status === 200 && j.state && j.state.decisions['late|2026-12-18|3031509'] && j.found !== false, JSON.stringify(j).slice(0, 120));

  // 4. Isolation : aucune autre clé KV touchée
  const kvKeys = [...KV.store.keys()];
  check('Aucune autre clé KV écrite', kvKeys.every(k => k.startsWith('audit_state:')), JSON.stringify(kvKeys));

  // 5. Validation des entrées
  r = await worker.fetch(req('POST', '/api/audit', { date: 'pas-une-date', state: {} }), env);
  check('POST date invalide → 400', r.status === 400);
  r = await worker.fetch(req('GET', '/api/audit?date=xxx'), env);
  check('GET date invalide → 400', r.status === 400);

  // 6. Expiration logique côté DO (> 7 j → 404) et purge
  state._sqlSet('audit:2026-01-01', JSON.stringify({ date: '2026-01-01', ts: Date.now() - 8 * 86400000, state: {} }));
  state._sqlSet('audit_dates', JSON.stringify([{ date: '2026-01-01', ts: Date.now() - 8 * 86400000 }, { date: '2026-12-18', ts: Date.now() }]));
  r = await worker.fetch(req('GET', '/api/audit?date=2026-01-01'), env);
  check('Entrée > 7 j → expirée (repli KV → absent)', r.status === 200 && (await r.json()).found === false);
  await worker.fetch(req('POST', '/api/audit', { date: '2026-12-19', rev: 1, state: { decisions: {}, nice: {}, pannes: {} } }), env);
  const gone = state._sqlGet('audit:2026-01-01');
  check('Purge DO des entrées > 7 j', gone == null);

  // 7. Non-régression des routes existantes clés
  r = await worker.fetch(req('GET', '/health'), env);
  check('GET /health intact', r.status === 200);
  r = await worker.fetch(req('POST', '/push', { agents: [] }, { 'X-API-Key': 'k' }), env);
  check('POST /push intact (partial vide accepté)', r.status === 200);
  r = await worker.fetch(req('POST', '/push', {}, { 'X-API-Key': 'bad' }), env);
  check('POST /push sans clé → 401 intact', r.status === 401);
  r = await worker.fetch(req('GET', '/planning'), env);
  check('GET /planning intact (404 sans donnée)', r.status === 404);
  r = await worker.fetch(req('GET', '/api/inexistant'), env);
  check('Route inconnue → assets (comportement inchangé)', r.status === 200 && (await r.text()) === 'asset');

  // 7b. Garde anti-double-collector : alternance de deux instance_id → collector_conflict
  r = await worker.fetch(req('POST', '/push', { agents: [1], server_ts: 1, instance_id: 'AAA' }, { 'X-API-Key': 'k' }), env);
  check('push instance A : pas de conflit', r.status === 200 && (await r.json()).collector_conflict === false);
  r = await worker.fetch(req('POST', '/push', { agents: [2], server_ts: 2, instance_id: 'BBB' }, { 'X-API-Key': 'k' }), env);
  check('une seule bascule = simple redémarrage : pas de conflit', (await r.json()).collector_conflict === false);
  r = await worker.fetch(req('POST', '/push', { agents: [1], server_ts: 3, instance_id: 'AAA' }, { 'X-API-Key': 'k' }), env);
  check('alternance A→B→A : conflit détecté', (await r.json()).collector_conflict === true);
  r = await worker.fetch(req('GET', '/state'), env);
  check('GET /state expose collector_conflict (deux collectors vivants)', (await r.json()).collector_conflict === true);
  state.collectorSwitches = [];   // les autres instances sont parties depuis > 120 s
  r = await worker.fetch(req('GET', '/state'), env);
  check('retour à un seul collector : plus de conflit', (await r.json()).collector_conflict !== true);

  // 8. Handshake WS : tags inchangés pour les clients existants, canal audit isolé
  const mkWSReq = (q) => new Request('https://w.test/state/ws' + q, { method: 'GET', headers: { Upgrade: 'websocket' } });
  // État live présent (POST /push) pour vérifier l'envoi initial
  await worker.fetch(req('POST', '/push', { agents: [{ agentNumber: '1' }], server_ts: 1 }, { 'X-API-Key': 'k' }), env);
  const openWS = async (q) => {
    const serverSock = { sent: [], send(m) { this.sent.push(m); } };
    const clientSock = {};
    global.WebSocketPair = function () { return [clientSock, serverSock]; };
    await state.fetch(mkWSReq(q));
    return serverSock;
  };
  const colSock = await openWS('?role=collector');
  check('WS collector : tag collector, pas de tag dash', doState._sockets.collector.includes(colSock) && !doState._sockets.dash.includes(colSock));
  check('WS collector : aucun état initial envoyé', colSock.sent.length === 0, JSON.stringify(colSock.sent).slice(0, 60));
  const dashSock = await openWS('?role=dash');
  check('WS dash existant : tag dash (inchangé)', doState._sockets.dash.includes(dashSock));
  check('WS dash : état initial envoyé (comportement inchangé)', dashSock.sent.length >= 1, JSON.stringify(dashSock.sent).slice(0, 60));
  const auditSock = await openWS('?channel=audit');
  check('WS canal audit : tag audit uniquement', doState._sockets.audit.includes(auditSock) && !doState._sockets.dash.includes(auditSock));
  check('WS canal audit : AUCUN état complet initial', auditSock.sent.length === 0, JSON.stringify(auditSock.sent).slice(0, 60));
  // Broadcast audit n'atteint pas les dash
  auditMsg = null; dashMsg = null;
  await worker.fetch(req('POST', '/api/audit', { date: '2026-12-20', rev: 7, state: { decisions: {}, nice: {}, pannes: {} } }), env);
  check('Après POST /api/audit : WS audit notifié', auditMsg !== null && JSON.parse(auditMsg).date === '2026-12-20', String(auditMsg).slice(0, 80));
  check('Après POST /api/audit : WS dash/collector non notifiés', dashMsg === null && colSock.sent.length === 0, String(dashMsg).slice(0, 60));

  console.log(fails ? '\n' + fails + ' ÉCHEC(S)' : '\nTOUS LES TESTS WORKER PASSENT');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERREUR', e); process.exit(1); });
