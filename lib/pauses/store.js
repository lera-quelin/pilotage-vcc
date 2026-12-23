import fs from 'fs';
import path from 'path';

export const COLUMNS = [
  'id',
  'timestamp',
  'agentName',
  'pauseType',
  'status',
  'threadName',
  'startTxt',
  'endTxt',
  'startUnix',
  'endUnix',
  'messageName',
  'agentStatus',
  'validationUnix',
  'expirationStatus',
];

const ONLINE_TTL_MS = 10_000;

function defaultData() {
  return {
    requests: [],
    agents: {},
    sessions: {},
    agentSessions: {},
    props: {
      MANAGER_PIN_HASH: '',
      PAUSE_FROZEN_CHAT: false,
      PAUSE_FROZEN_MAIL_PHONE: false,
    },
  };
}

/**
 * Atomic JSON store for pause management (14-field rows + agents + persisted sessions + props + online presence).
 */
export function createStore(dataDir) {
  const resolvedDir = path.resolve(dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data'));
  const dataFile = path.join(resolvedDir, 'pauses.json');
  const bakFile = path.join(resolvedDir, 'pauses.json.bak');

  let state = null;
  const online = new Map(); // name -> expiresAt ms

  function load() {
    if (state) return state;
    try {
      if (fs.existsSync(dataFile)) {
        const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        const base = defaultData();
        state = {
          requests: Array.isArray(parsed?.requests) ? parsed.requests : [],
          agents: parsed?.agents && typeof parsed.agents === 'object' && !Array.isArray(parsed.agents) ? parsed.agents : {},
          sessions: parsed?.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions) ? parsed.sessions : {},
          agentSessions: parsed?.agentSessions && typeof parsed.agentSessions === 'object' && !Array.isArray(parsed.agentSessions) ? parsed.agentSessions : {},
          props: {
            ...base.props,
            ...(parsed?.props && typeof parsed.props === 'object' ? parsed.props : {}),
          },
        };
        return state;
      }
    } catch (err) {
      console.error('[pauses-store] pauses.json illisible, sauvegarde de secours :', err?.message || err);
      try {
        if (!fs.existsSync(resolvedDir)) fs.mkdirSync(resolvedDir, { recursive: true });
        fs.copyFileSync(dataFile, `${bakFile}.corrupt`);
      } catch (_copyErr) {}
    }
    state = defaultData();
    save();
    return state;
  }

  function save() {
    if (!state) return;
    try {
      if (!fs.existsSync(resolvedDir)) fs.mkdirSync(resolvedDir, { recursive: true });
      if (fs.existsSync(dataFile)) fs.copyFileSync(dataFile, bakFile);
      const tmp = `${dataFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, dataFile);
    } catch (err) {
      console.error('[pauses-store] save error:', err?.message || err);
    }
  }

  function newRow(fields = {}) {
    const row = {};
    for (const col of COLUMNS) row[col] = '';
    for (const col of COLUMNS) {
      if (Object.prototype.hasOwnProperty.call(fields, col) && fields[col] !== undefined) {
        row[col] = fields[col];
      }
    }
    return row;
  }

  function setOnline(name, nowMs = Date.now()) {
    const key = String(name || '').trim().toUpperCase();
    if (!key) return;
    online.set(key, nowMs + ONLINE_TTL_MS);
  }

  function isOnline(name, nowMs = Date.now()) {
    const key = String(name || '').trim().toUpperCase();
    const exp = online.get(key);
    if (!exp) return false;
    if (exp <= nowMs) {
      online.delete(key);
      return false;
    }
    return true;
  }

  function onlineCount(nowMs = Date.now()) {
    let count = 0;
    for (const [k, exp] of online.entries()) {
      if (exp > nowMs) count++;
      else online.delete(k);
    }
    return count;
  }

  return {
    COLUMNS,
    DATA_FILE: dataFile,
    load,
    save,
    newRow,
    setOnline,
    isOnline,
    onlineCount,
    get data() {
      return load();
    },
  };
}
