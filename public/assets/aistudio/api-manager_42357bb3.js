'use strict';
/**
 * API côté MANAGER — portage fidèle de Code.gs
 * (verifyManagerPin, togglePauseFreeze, validatePauseRequest, undoValidation,
 *  forceEndPause, deletePauseRequest, getManagerData, getDashboardData,
 *  getAllPendingRequests + getManagerOverview)
 */
const store = require('./store');
const util = require('./util');
const chat = require('./chat');
const agentApi = require('./api-agent');

/* --- verifyManagerPin : SHA-256, PIN initial historique 202420252026 --- */
async function verifyManagerPin(pin, ctx) {
  if (!pin) return false;
  const data = store.data;
  let storedHash = data.props.MANAGER_PIN_HASH;
  if (!storedHash) {
    const initialPin = '202420252026';
    storedHash = util.hashString(initialPin);
    data.props.MANAGER_PIN_HASH = storedHash;
    store.save();
  }
  if (util.hashString(pin) === storedHash) {
    const email = (ctx && ctx.email) || '';
    if (email) {
      const key = String(email).trim().toLowerCase();
      const existing = data.agents[key];
      if (existing) {
        existing.canal = 'Manager';
        existing.name = existing.name || util.emailToAgentName(email);
      } else {
        data.agents[key] = { name: util.emailToAgentName(email), canal: 'Manager' };
      }
      store.save();
    }
    return true;
  }
  return false;
}

/* --- togglePauseFreeze : gel/dégel par canal + annonce Chat --- */
async function togglePauseFreeze(channel) {
  if (channel !== 'Chat' && channel !== 'Mail-Phone') {
    return { success: false, error: 'invalid_channel' };
  }
  const data = store.data;
  const key = channel === 'Chat' ? 'PAUSE_FROZEN_CHAT' : 'PAUSE_FROZEN_MAIL_PHONE';
  const current = data.props[key] === true;
  const newState = !current;
  data.props[key] = newState;
  store.save();

  const label = channel === 'Chat' ? 'Chat' : 'Mail / Phone';
  const msg = newState
    ? '🚫 *Gel des pauses activé* pour le canal *' + label + '* — les nouvelles demandes sont suspendues (hausse de flux). Les demandes déjà en file restent validables.'
    : '✅ *Gel des pauses levé* pour le canal *' + label + '* — les agents peuvent de nouveau demander des pauses.';
  try {
    await chat.postMessage(msg);
  } catch (e) {}

  return { success: true, channel: channel, frozen: newState, state: getPauseFreezeState() };
}

function getPauseFreezeState() {
  return agentApi.getPauseFreezeState();
}

/* --- getManagerOverview : synthèse agents (statut courant, cumul du jour, dépassement) --- */
function getManagerOverview(data) {
  const todayStr = util.formatDate(new Date());
  const agents = {};

  for (let i = data.requests.length - 1; i >= 0; i--) {
    const row = data.requests[i];
    if (!row) continue;
    const agentName = String(row.agentName || '').trim();
    if (!agentName) continue;
    const reqDateStr = String(row.timestamp || '').split(' ')[0];
    const status = String(row.status || '');
    const isToday = reqDateStr === todayStr;
    const isActive = status === 'EN ATTENTE' || status === 'VALIDÉ' || status === 'EN COURS';

    if (!agents[agentName]) {
      agents[agentName] = {
        name: agentName, currentStatus: 'Disponible', totalTakenMs: 0, pauseCount: 0,
        overtimeMs: 0, hasActivityToday: false, currentPauseType: '', currentUnixStart: 0,
        currentReqId: String(row.id || ''), isOnline: false
      };
      if (isActive) {
        agents[agentName].currentStatus = status;
        agents[agentName].currentPauseType = String(row.pauseType || '');
        if (status === 'EN COURS') agents[agentName].currentUnixStart = util.cleanUnix(row.startUnix);
      }
    }
    if (isToday) {
      agents[agentName].hasActivityToday = true;
      if (status === 'TERMINÉ') {
        const unixStart = util.cleanUnix(row.startUnix);
        const unixEnd = util.cleanUnix(row.endUnix);
        const duration = unixStart > 0 && unixEnd > 0 ? unixEnd - unixStart : 0;
        agents[agentName].totalTakenMs += duration;
        agents[agentName].pauseCount += 1;
      }
    }
  }
  const result = [];
  const limitMs = 30 * 60 * 1000;
  for (const name in agents) {
    const agent = agents[name];
    if (agent.hasActivityToday || agent.currentStatus !== 'Disponible') {
      agent.overtimeMs = Math.max(0, agent.totalTakenMs - limitMs);
      agent.isOnline = store.isOnline(name);
      result.push(agent);
    }
  }
  return result;
}

/* --- getManagerData : files + historique 50 + vue d'ensemble + état de gel --- */
async function getManagerData() {
  try {
    const data = store.data;
    const pending = [];
    const validated = [];
    const history = [];
    for (let i = 0; i < data.requests.length; i++) {
      const row = data.requests[i];
      if (!row) continue;
      const r = {
        id: String(row.id || ''),
        timestamp: String(row.timestamp || ''),
        agentName: String(row.agentName || ''),
        pauseType: String(row.pauseType || ''),
        status: String(row.status || ''),
        agentStatus: String(row.agentStatus || 'Chat'),
        expired: String(row.expirationStatus || '') === 'EXPIRÉ',
        validationUnix: util.cleanUnix(row.validationUnix)
      };
      if (r.status === 'EN ATTENTE') pending.push(r);
      else if (r.status === 'VALIDÉ') validated.push(r);
      if (r.status !== 'EN ATTENTE') history.push(r);
    }
    history.reverse();
    return {
      pending: pending, validated: validated,
      history: history.slice(0, 50),
      overview: getManagerOverview(data),
      freezeState: getPauseFreezeState(),
      error: null
    };
  } catch (e) {
    console.error('getManagerData Error:', e);
    return { pending: [], validated: [], history: [], overview: [], freezeState: getPauseFreezeState(), error: e.toString() };
  }
}

/* --- getDashboardData : compteurs pour la vue d'ensemble manager --- */
async function getDashboardData() {
  try {
    const data = store.data;
    const dashboard = {
      pendingCount: 0, validatedNotTakenCount: 0, inProgressCount: 0,
      pendingAgents: [], inProgressAgents: [], validatedAgents: [], error: null
    };
    for (let i = 0; i < data.requests.length; i++) {
      const row = data.requests[i];
      if (!row) continue;
      const r = {
        id: String(row.id || ''), timestamp: String(row.timestamp || ''),
        agentName: String(row.agentName || ''), pauseType: String(row.pauseType || ''),
        status: String(row.status || ''), unixStart: util.cleanUnix(row.startUnix),
        validationUnix: util.cleanUnix(row.validationUnix)
      };
      if (r.status === 'EN ATTENTE') { dashboard.pendingCount++; dashboard.pendingAgents.push(r); }
      else if (r.status === 'VALIDÉ') { dashboard.validatedNotTakenCount++; dashboard.validatedAgents.push(r); }
      else if (r.status === 'EN COURS') { dashboard.inProgressCount++; dashboard.inProgressAgents.push(r); }
    }
    return dashboard;
  } catch (e) {
    console.error('getDashboardData Error:', e);
    return {
      pendingCount: 0, validatedNotTakenCount: 0, inProgressCount: 0,
      pendingAgents: [], inProgressAgents: [], validatedAgents: [], error: e.toString()
    };
  }
}

/* --- getAllPendingRequests : file publique (écran d'accueil) --- */
async function getAllPendingRequests() {
  try {
    const data = store.data;
    const requests = [];
    for (let i = 0; i < data.requests.length; i++) {
      const row = data.requests[i];
      if (!row) continue;
      if (String(row.status || '') === 'EN ATTENTE') {
        requests.push({
          timestamp: String(row.timestamp || ''),
          agentName: String(row.agentName || ''),
          pauseType: String(row.pauseType || ''),
          agentStatus: String(row.agentStatus || 'Chat')
        });
      }
    }
    return requests;
  } catch (e) {
    console.error('getAllPendingRequests Error:', e);
    return [];
  }
}

/* --- validatePauseRequest : règles Pause 5 (globale) et non-5 (FIFO strict) ---
 * Pause 5 : valider uniquement si aucune autre Pause 5 EN COURS et au
 * maximum 1 autre Pause 5 VALIDÉ (en attente de prise) → 2 VALIDÉ max.
 * Autres : valider uniquement si AUCUNE pause EN COURS ou VALIDÉ ; dans ce
 * cas valide la plus ancienne demande non-5 en attente (FIFO), peu importe
 * la ligne cliquée.
 */
async function validatePauseRequest(requestId, pauseType, agentName) {
  const data = store.data;

  const match = String(pauseType).match(/(\d+)/);
  const duration = match ? parseInt(match[1], 10) : 0;

  let pause5EnCours = 0;
  let pause5Valide = 0;
  let anyEnCours = 0;
  let anyValide = 0;
  let oldestNon5Row = -1;
  let oldestNon5Ts = Infinity;
  let threadName = '';
  let targetIndex = -1;

  for (let i = 0; i < data.requests.length; i++) {
    const row = data.requests[i];
    if (!row) continue;
    const st = String(row.status);
    const m = String(row.pauseType).match(/(\d+)/);
    const dur = m ? parseInt(m[1], 10) : 0;

    if (String(row.id).trim() === String(requestId).trim()) {
      targetIndex = i;
    }
    if (st === 'EN COURS') {
      anyEnCours++;
      if (dur === 5) pause5EnCours++;
    } else if (st === 'VALIDÉ') {
      anyValide++;
      if (dur === 5) pause5Valide++;
    } else if (st === 'EN ATTENTE' && dur !== 5) {
      const ts = util.parseCustomDate(row.timestamp);
      const tsTime = ts ? ts.getTime() : 0;
      if (tsTime > 0 && tsTime < oldestNon5Ts) {
        oldestNon5Ts = tsTime;
        oldestNon5Row = i;
      }
    }
  }

  if (targetIndex === -1) {
    return { success: false, error: 'not_found', message: 'Demande introuvable.' };
  }

  // ── Règle 1 : Pause 5 ──
  if (duration === 5) {
    if (pause5EnCours > 0) {
      return { success: false, error: 'pause5_in_progress', message: 'Impossible de valider : une Pause 5 est déjà en cours.' };
    }
    if (pause5Valide > 1) {
      return { success: false, error: 'too_many_pause5_validated', message: 'Impossible de valider : deux Pause 5 sont déjà validées en attente de prise.' };
    }
    const target = data.requests[targetIndex];
    target.status = 'VALIDÉ';
    target.validationUnix = String(Date.now());
    target.expirationStatus = '';
    threadName = target.threadName;
  }
  // ── Règle 2 : Pause non-5 (FIFO) ──
  else {
    if (anyEnCours > 0 || anyValide > 0) {
      return {
        success: false, error: 'pause_active',
        anyEnCours: anyEnCours, anyValide: anyValide,
        message: 'Impossible de valider : une pause est déjà en cours ou validée.'
      };
    }
    if (oldestNon5Row === -1) {
      return { success: false, error: 'no_pending_non5', message: 'Aucune demande de pause (non-5) en attente.' };
    }
    const oldest = data.requests[oldestNon5Row];
    oldest.status = 'VALIDÉ';
    oldest.validationUnix = String(Date.now());
    oldest.expirationStatus = '';
    threadName = oldest.threadName;
    pauseType = oldest.pauseType;
    agentName = oldest.agentName;
  }
  store.save();

  const confirmationMessage = '✅ *VALIDÉ :* ' + pauseType + ' pour ' + agentName + '. Vous pouvez déclencher votre départ.';
  try {
    await chat.postMessage(confirmationMessage, { threadName: threadName, replyInThread: true });
  } catch (e) {}
  return { success: true, pauseType: pauseType, agentName: agentName };
}

/* --- undoValidation : VALIDÉ -> EN ATTENTE (remise en file) --- */
async function undoValidation(requestId) {
  const data = store.data;
  const row = data.requests.find(r => String(r.id).trim() === String(requestId).trim());
  if (row) {
    if (row.status === 'VALIDÉ') {
      row.status = 'EN ATTENTE';
      row.validationUnix = '';
      row.expirationStatus = '';
      store.save();
      return { success: true };
    }
    return { success: false };
  }
  return { success: false };
}

/* --- forceEndPause : EN COURS -> TERMINÉ (forcer le retour) --- */
async function forceEndPause(requestId) {
  const data = store.data;
  const endTime = new Date();
  const formattedTime = util.formatDateTime(endTime);
  const unixEndTime = endTime.getTime();
  const row = data.requests.find(r => String(r.id).trim() === String(requestId).trim());
  if (row) {
    if (row.status === 'EN COURS') {
      row.status = 'TERMINÉ';
      row.endTxt = formattedTime;
      row.endUnix = String(unixEndTime);
      store.save();
      return { success: true };
    }
    return { success: false };
  }
  return { success: false };
}

/* --- deletePauseRequest : suppression de la ligne + message Chat --- */
async function deletePauseRequest(requestId) {
  const data = store.data;
  for (let i = data.requests.length - 1; i >= 0; i--) {
    const row = data.requests[i];
    if (String(row.id).trim() === String(requestId).trim()) {
      await chat.deleteMessage(row.messageName ? String(row.messageName) : '');
      data.requests.splice(i, 1);
      store.save();
      break;
    }
  }
  return { success: true };
}

module.exports = {
  verifyManagerPin, togglePauseFreeze, getPauseFreezeState, getManagerOverview,
  getManagerData, getDashboardData, getAllPendingRequests, validatePauseRequest,
  undoValidation, forceEndPause, deletePauseRequest
};
