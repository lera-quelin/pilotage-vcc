// Test frontend audit.js : sync /api/audit, fusion concurrente, fallback offline, indicateur
const fs = require('fs');
const path = require('path');

let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : '')); if (!cond) fails++; };

const els = {};
function mkEl(id) { return { id, _html: '', set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; }, querySelectorAll: () => [], addEventListener() {}, contains: () => false, classList: { contains: () => true, toggle() {} } }; }
global.document = { addEventListener() {}, getElementById: (id) => (els[id] = els[id] || mkEl(id)), createElement: () => Object.assign(mkEl(''), { appendChild() {} }), head: { appendChild() {} }, activeElement: null };
global.window = global;
const ls = new Map();
global.localStorage = { getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, v), removeItem: (k) => ls.delete(k) };
global.confirm = () => true;
global.API_BASE = 'https://worker.test';

// Réseau simulé : échoue tant que NETWORK.ok === false
const NETWORK = { ok: false, posts: [], gets: [] };
global.fetch = async (url, init) => {
  if (!NETWORK.ok) throw new Error('network down');
  if (init && init.method === 'POST') { NETWORK.posts.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
  NETWORK.gets.push(url);
  return { ok: true, status: 200, json: async () => NETWORK.getResponse || { date: 'x', found: false } };
};
global.WebSocket = function (url) {
  const handlers = {};
  this.url = url;
  Object.defineProperty(this, 'onopen', { set: (f) => { handlers.open = f; } });
  Object.defineProperty(this, 'onmessage', { set: (f) => { handlers.msg = f; } });
  Object.defineProperty(this, 'onclose', { set: (f) => { handlers.close = f; } });
  this.close = () => { if (handlers.close) handlers.close(); };
  this._fireOpen = () => handlers.open && handlers.open();
  this._fireMsg = (m) => handlers.msg && handlers.msg({ data: JSON.stringify(m) });
  this._handlers = handlers;
  WS.last = this;
};
const WS = { last: null };

const code = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'public', 'audit.js'), 'utf8');
new Function('window', 'STATE', 'document', 'localStorage', 'confirm', 'API_BASE', 'fetch', 'WebSocket', code)(
  global, {}, global.document, global.localStorage, global.confirm, global.API_BASE, global.fetch, global.WebSocket);
const A = global.AUDIT;
A.S.built = true;
A.S.date = '2026-12-18';

(async () => {
  // 1. Fusion concurrente : l'entrée la plus récente (at) gagne
  A.ST.decisions = { 'late|2026-12-18|A': { requal: 'Autre', at: 100 } };
  const changed1 = A.mergeRemote('2026-12-18', { decisions: { 'late|2026-12-18|A': { requal: 'Vrai retard', at: 200 } } });
  check('Fusion : distant plus récent → appliqué', changed1 && A.ST.decisions['late|2026-12-18|A'].requal === 'Vrai retard');
  const changed2 = A.mergeRemote('2026-12-18', { decisions: { 'late|2026-12-18|A': { requal: 'Panne / Outage', at: 50 } } });
  check('Fusion : distant plus ancien → ignoré (pas d\'écrasement)', !changed2 && A.ST.decisions['late|2026-12-18|A'].requal === 'Vrai retard');

  // 2. sliceForDate : découpage par jour
  A.ST.decisions['late|2026-12-19|B'] = { at: 1 };
  A.ST.nice['abs|2026-12-18|C'] = { date: '2026-12-18', section: 'absence' };
  A.ST.nice['abs|2026-12-19|D'] = { date: '2026-12-19', section: 'absence' };
  A.ST.pannes['gap|2026-12-18|E'] = { date: '2026-12-18', type: 'Gap' };
  const sl = A.sliceForDate('2026-12-18');
  check('Slice : décisions du jour uniquement', Object.keys(sl.decisions).length === 1 && sl.decisions['late|2026-12-18|A'], JSON.stringify(Object.keys(sl.decisions)));
  check('Slice : nice du jour uniquement', Object.keys(sl.nice).length === 1 && sl.nice['abs|2026-12-18|C']);
  check('Slice : pannes du jour uniquement', Object.keys(sl.pannes).length === 1 && sl.pannes['gap|2026-12-18|E']);

  // 3. Coupure réseau : écriture en attente conservée en mémoire, puis récupération (flush).
  //    Plus AUCUN cache localStorage : l'état affiché vient toujours du serveur.
  A.S.date = '2026-12-18';
  A.ST.nice['abs|2026-12-18|C'].done = true; A.ST.nice['abs|2026-12-18|C'].at = 500;
  A.saveStore(false);
  await new Promise(r => setTimeout(r, 450));   // débouche le push (300 ms)
  check('Offline : statut Hors ligne après échec réseau', A.SYNC.status === 'off', A.SYNC.status);
  check('Offline : décision conservée en mémoire (pas de localStorage)', A.ST.nice['abs|2026-12-18|C'].done === true && ls.size === 0);
  check('Offline : écriture en attente conservée', A.SYNC.pending.has('2026-12-18'));
  NETWORK.ok = true;
  A.pushDate('2026-12-18');
  await new Promise(r => setTimeout(r, 50));
  check('Retour réseau : statut Synchronisé', A.SYNC.status === 'on', A.SYNC.status);
  check('Retour réseau : file d\'attente vidée', !A.SYNC.pending.has('2026-12-18'));
  const post = NETWORK.posts.find(p => p.body.date === '2026-12-18');
  check('POST /api/audit : payload {date, rev, state} sur la bonne route', !!post && post.url === 'https://worker.test/api/audit' && post.body.state.nice['abs|2026-12-18|C'].done === true, JSON.stringify(post && post.body).slice(0, 120));

  // 4. Chargement initial distant : GET /api/audit?date= puis fusion
  NETWORK.getResponse = { date: '2026-12-19', rev: 9, ts: 9, state: { decisions: {}, nice: { 'abs|2026-12-19|D': { date: '2026-12-19', section: 'absence', done: true, at: 999 } }, pannes: {} } };
  await A.remoteLoad('2026-12-19');
  check('remoteLoad : GET sur /api/audit?date=', NETWORK.gets.some(u => u.includes('/api/audit?date=2026-12-19')));
  check('remoteLoad : fusion de l\'état distant', A.ST.nice['abs|2026-12-19|D'].done === true);

  // 5. WebSocket : message AUDIT_UPDATED → fusion + rendu du jour affiché
  A.connectWS();
  await new Promise(r => setTimeout(r, 20));
  check('WebSocket ouverte sur /state/ws?channel=audit', WS.last && WS.last.url.includes('/state/ws?channel=audit'), WS.last && WS.last.url);
  A.S.date = '2026-12-18';
  WS.last._fireOpen();
  check('WS open → statut Synchronisé', A.SYNC.status === 'on');
  WS.last._fireMsg({ type: 'AUDIT_UPDATED', date: '2026-12-18', rev: 10, state: { decisions: { 'gap|2026-12-18|E': { requal: 'Panne / Outage', status: 'validated', at: 2000 } }, nice: {}, pannes: { 'gap|2026-12-18|E': { date: '2026-12-18', type: 'Gap', agent: 'X', at: 2000 } } } });
  check('WS AUDIT_UPDATED : état fusionné en temps réel', A.ST.pannes['gap|2026-12-18|E'].agent === 'X' && A.ST.decisions['gap|2026-12-18|E'].status === 'validated');
  WS.last._fireMsg({ type: 'autre_type', date: 'x' });
  check('WS : messages non-Audit ignorés sans erreur', A.SYNC.status === 'on');

  // 6. Indicateur visuel
  A.SYNC.status = 'on'; A.paintSync();
  check('Indicateur : « Synchronisé en temps réel »', (els['au-sync']._html || '').includes('Synchronisé en temps réel'));
  A.SYNC.status = 'off'; A.paintSync();
  check('Indicateur : « Hors ligne — reconnexion »', (els['au-sync']._html || '').includes('Hors ligne'));

  console.log(fails ? '\n' + fails + ' ÉCHEC(S)' : '\nTOUS LES TESTS SYNC PASSENT');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('ERREUR', e); process.exit(1); });
