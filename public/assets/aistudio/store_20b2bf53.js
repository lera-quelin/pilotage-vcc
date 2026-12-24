'use strict';
/**
 * Stockage JSON — remplace Google Sheets + Script Properties + CacheService.
 * Structure de data/data.json :
 *   requests : lignes de la feuille principale (14 colonnes -> objets), ordre d'append conservé
 *   agents   : feuille "Statuts Agents" (Email -> { name, canal })
 *   props    : Script Properties (MANAGER_PIN_HASH, PAUSE_FROZEN_CHAT, PAUSE_FROZEN_MAIL_PHONE)
 * Écriture atomique (tmp + rename) avec copie .bak, comme un appendRow Sheets.
 * Le cache en mémoire (Map à TTL) remplace CacheService (clé agent_online_<nom>, TTL 10 s).
 */
const fs = require('fs');
const path = require('path');
const util = require('./util');

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const BAK_FILE = path.join(DATA_DIR, 'data.json.bak');

const COLUMNS = [
  'id', 'timestamp', 'agentName', 'pauseType', 'status', 'threadName',
  'startTxt', 'endTxt', 'startUnix', 'endUnix', 'messageName', 'agentStatus',
  'validationUnix', 'expirationStatus'
];

function defaultData() {
  return {
    requests: [],
    agents: {},
    props: {
      MANAGER_PIN_HASH: util.hashString(process.env.MANAGER_PIN || '202420252026'),
      PAUSE_FROZEN_CHAT: false,
      PAUSE_FROZEN_MAIL_PHONE: false
    }
  };
}

let data = null;

function load() {
  if (data) return data;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      data = Object.assign(defaultData(), parsed);
      data.props = Object.assign(defaultData().props, parsed.props || {});
      if (!Array.isArray(data.requests)) data.requests = [];
      if (!data.agents || typeof data.agents !== 'object') data.agents = {};
      return data;
    }
  } catch (e) {
    console.error('[store] data.json illisible, réinitialisation :', e && e.message);
    try { fs.copyFileSync(DATA_FILE, BAK_FILE + '.corrupt'); } catch (e2) {}
  }
  data = defaultData();
  save();
  return data;
}

/** Écriture atomique + backup de la version précédente. */
function save() {
  if (!data) return;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, BAK_FILE);
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('[store] save error:', e && e.message ? e.message : e);
  }
}

/** Ligne vierge aux 14 colonnes ("" par défaut, comme les appendRow de Code.gs). */
function newRow(fields) {
  const row = {};
  COLUMNS.forEach(col => { row[col] = ''; });
  Object.keys(fields || {}).forEach(k => { row[k] = fields[k]; });
  return row;
}

/* --- CacheService.getScriptCache() : agent_online_<nom>, TTL 10 secondes --- */
const online = new Map(); // name -> expiresAt (ms)

function setOnline(name) {
  online.set(String(name), Date.now() + 10000);
}
function isOnline(name) {
  const t = online.get(String(name));
  return !!(t && t > Date.now());
}

module.exports = {
  COLUMNS, DATA_FILE,
  load, save, newRow,
  setOnline, isOnline,
  get data() { return load(); }
};
