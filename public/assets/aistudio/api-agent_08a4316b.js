'use strict';
/**
 * API côté AGENT — portage fidèle de Code.gs
 * (getPauseFreezeState, setAgentStatus, getAgentRequests, requestPause,
 *  startPause, endPause, cancelPause + processExpiredPauses)
 * Le paramètre ctx = { email } remplace Session.getActiveUser().getEmail().
 */
const store = require('./store');
const util = require('./util');
const chat = require('./chat');

const DAILY_LIMIT_MS = 30 * 60 * 1000;

/* --- getAgentStatusFromSheet : canal de l'agent, 'Chat' par défaut --- */
function getCanalForEmail(email) {
  const data = store.data;
  const rec = data.agents[String(email || '').trim().toLowerCase()];
  return (rec && rec.canal) || 'Chat';
}

/* --- getPauseFreezeState --- */
function getPauseFreezeState() {
  const props = store.data.props;
  return {
    chat: props.PAUSE_FROZEN_CHAT === true,
    mailPhone: props.PAUSE_FROZEN_MAIL_PHONE === true
  };
}

/* --- setAgentStatus (feuille "Statuts Agents") --- */
async function setAgentStatus(status, ctx) {
  if (status !== 'Chat' && status !== 'Mail-Phone') return { success: false };
  const email = (ctx && ctx.email) || '';
  if (!email) return { success: false };
  const data = store.data;
  const key = String(email).trim().toLowerCase();
  const existing = data.agents[key];
  if (existing) {
    existing.canal = status;
    existing.name = existing.name || util.emailToAgentName(email);
  } else {
    data.agents[key] = { name: util.emailToAgentName(email), canal: status };
  }
  store.save();
  return { success: true };
}

/* --- processExpiredPauses : avertissement à 60 min, expiration à 65 min --- */
async function processExpiredPauses(data) {
  const now = Date.now();
  let modified = false;
  for (let i = 0; i < data.requests.length; i++) {
    const row = data.requests[i];
    if (!row || row.status !== 'VALIDÉ' || !row.validationUnix) continue;
    const valTime = Number(row.validationUnix);
    if (!valTime) continue;
    const diff = now - valTime;
    const threadName = row.threadName;
    const pauseType = row.pauseType;

    if (diff > 65 * 60 * 1000) {
      row.status = 'EN ATTENTE';
      row.expirationStatus = 'EXPIRÉ';
      modified = true;
      try {
        if (threadName) {
          await chat.postMessage(
            '⚠️ *Pause expirée :* La pause de ' + pauseType + " n'a pas été prise à temps. Elle a été remise en file d'attente de validation.",
            { threadName: threadName, replyInThread: true }
          );
        }
      } catch (e) {}
    } else if (diff > 60 * 60 * 1000 && row.expirationStatus !== 'WARNED') {
      row.expirationStatus = 'WARNED';
      modified = true;
      try {
        if (threadName) {
          await chat.postMessage(
            '⏳ *Avertissement :* Votre pause est validée depuis plus d\'une heure. Vous avez 5 minutes pour la prendre, sinon elle sera annulée et remise en file d\'attente !',
            { threadName: threadName, replyInThread: true }
          );
        }
      } catch (e) {}
    }
  }
  if (modified) store.save();
  return modified;
}

/* --- requestPause : gel + auto-validation 3/5 + règles globales Pause 5 --- */
async function requestPause(pauseType, ctx) {
  const data = store.data;
  await processExpiredPauses(data);

  const email = (ctx && ctx.email) || 'Agent Inconnu';
  const agentName = util.emailToAgentName(email);
  const agentStatus = getCanalForEmail(email);
  const now = Date.now();
  const requestId = 'REQ_' + now + '-' + Math.random().toString(36).slice(2, 6);
  const timestamp = util.formatDateTime(new Date());

  const match = String(pauseType).match(/(\d+)/);
  const duration = match ? parseInt(match[1], 10) : 0;
  let isAutoValidated = false;

  // ── Contrôle du gel des pauses par canal ──
  const freezeState = getPauseFreezeState();
  const isFrozen = (agentStatus === 'Chat' && freezeState.chat) ||
                   (agentStatus === 'Mail-Phone' && freezeState.mailPhone);
  if (isFrozen) {
    return {
      success: false,
      error: 'frozen',
      channel: agentStatus,
      message: 'Les demandes de pause sont actuellement suspendues pour le canal ' + agentStatus + ' (hausse de flux). Réessayez dans quelques minutes.'
    };
  }

  if (duration === 3 || duration === 5) {
    let countShortPausesLastHour = 0;
    let active5MinInProgress = 0;
    let activeOtherInProgress = 0;

    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (String(row.agentName).toUpperCase() === agentName) {
        const status = row.status;
        const reqDate = util.parseCustomDate(row.timestamp);
        const m = String(row.pauseType).match(/(\d+)/);
        const dur = m ? parseInt(m[1], 10) : 0;

        if (status === 'TERMINÉ' && reqDate) {
          if ((now - reqDate.getTime()) <= 3600000) {
            if (dur === 3 || dur === 5) countShortPausesLastHour++;
          }
        } else if (status === 'EN COURS') {
          if (dur === 5) active5MinInProgress++;
          else activeOtherInProgress++;
        }
      }
    }

    let canAutoValidate = true;
    if (countShortPausesLastHour >= 1) canAutoValidate = false;
    if (active5MinInProgress >= 2) canAutoValidate = false;
    if (active5MinInProgress >= 1 && activeOtherInProgress >= 1) canAutoValidate = false;

    // ── Règles globales strictes pour les pauses de 5 min ──
    // Valider uniquement si aucune Pause 5 n'est EN COURS (tous agents)
    // et au maximum 1 Pause 5 est VALIDÉ (en attente de prise).
    if (canAutoValidate && duration === 5) {
      let globalP5EnCours = 0;
      let globalP5Valide = 0;
      for (let j = 0; j < data.requests.length; j++) {
        const row = data.requests[j];
        const mj = String(row.pauseType).match(/(\d+)/);
        const durj = mj ? parseInt(mj[1], 10) : 0;
        if (durj !== 5) continue;
        const stj = String(row.status);
        if (stj === 'EN COURS') globalP5EnCours++;
        else if (stj === 'VALIDÉ') globalP5Valide++;
      }
      if (globalP5EnCours > 0) canAutoValidate = false;
      if (globalP5Valide > 1) canAutoValidate = false;
    }

    if (canAutoValidate) isAutoValidated = true;
  }

  let threadName = '';
  let messageName = '';
  try {
    const result = await chat.postMessage('🕒 *' + agentName + ' :* demande de ' + pauseType);
    threadName = result.thread || '';
    messageName = result.name || '';
  } catch (e) {}

  const initialStatus = isAutoValidated ? 'VALIDÉ' : 'EN ATTENTE';
  const validationUnix = isAutoValidated ? String(now) : '';

  data.requests.push(store.newRow({
    id: requestId, timestamp: timestamp, agentName: agentName, pauseType: pauseType,
    status: initialStatus, threadName: threadName, messageName: messageName,
    agentStatus: agentStatus, validationUnix: validationUnix, expirationStatus: ''
  }));
  store.save();

  if (isAutoValidated) {
    const validationMsg = '✅ *VALIDÉ :* ' + pauseType + ' pour ' + agentName + '. Vous pouvez déclencher votre départ.';
    if (threadName) {
      try {
        await chat.postMessage(validationMsg, { threadName: threadName.trim(), replyInThread: true });
      } catch (e) {}
    } else {
      try { await chat.postMessage(validationMsg); } catch (e) {}
    }
  }
  return { success: true, agentName: agentName, agentStatus: agentStatus };
}

/* --- startPause : VALIDÉ -> EN COURS --- */
async function startPause(requestId) {
  const data = store.data;
  await processExpiredPauses(data);

  const startTime = new Date();
  const formattedTime = util.formatDateTime(startTime);
  const unixTime = startTime.getTime();

  const row = findRowById(data, requestId);
  if (!row) return { success: false };
  if (row.status !== 'VALIDÉ') return { success: false, error: 'expired' };
  row.status = 'EN COURS';
  row.startTxt = formattedTime;
  row.startUnix = String(unixTime);
  store.save();
  return { success: true, startTime: unixTime };
}

/* --- endPause : -> TERMINÉ (durée calculée si départ connu) --- */
async function endPause(requestId) {
  const data = store.data;
  await processExpiredPauses(data);

  const endTime = new Date();
  const formattedTime = util.formatDateTime(endTime);
  const unixEndTime = endTime.getTime();

  const row = findRowById(data, requestId);
  if (!row) return { success: false };
  row.status = 'TERMINÉ';
  row.endTxt = formattedTime;
  row.endUnix = String(unixEndTime);
  const unixStart = util.cleanUnix(row.startUnix);
  const durationMs = unixStart > 0 ? unixEndTime - unixStart : 0;
  store.save();
  return { success: true, durationMs: durationMs };
}

/* --- cancelPause : -> ANNULÉ + suppression du message Chat --- */
async function cancelPause(requestId) {
  const data = store.data;
  await processExpiredPauses(data);

  for (let i = data.requests.length - 1; i >= 0; i--) {
    const row = data.requests[i];
    if (String(row.id).trim() === String(requestId).trim()) {
      row.status = 'ANNULÉ';
      await chat.deleteMessage(row.messageName ? String(row.messageName) : '');
      store.save();
      break;
    }
  }
  return { success: true };
}

/* --- getAgentRequests : écran agent (historique 5, pause active, total du jour) --- */
async function getAgentRequests(ctx) {
  try {
    const email = (ctx && ctx.email) || 'Agent Inconnu';
    const agentName = util.emailToAgentName(email);
    const agentStatus = getCanalForEmail(email);

    store.setOnline(agentName);

    const data = store.data;
    const agentRequests = [];
    let activePause = null;
    let isLatest = true;
    const todayStr = util.formatDate(new Date());
    let totalTakenMs = 0;

    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (String(row.agentName).toUpperCase() === agentName) {
        const cleanUnixStart = util.cleanUnix(row.startUnix);
        const cleanUnixEnd = util.cleanUnix(row.endUnix);
        const validationUnix = util.cleanUnix(row.validationUnix);

        const req = {
          id: String(row.id), timestamp: String(row.timestamp),
          pauseType: String(row.pauseType), status: String(row.status),
          unixStart: cleanUnixStart, validationUnix: validationUnix
        };
        agentRequests.push(req);

        const reqDateStr = String(row.timestamp || '').split(' ')[0];
        if (reqDateStr === todayStr && req.status === 'TERMINÉ') {
          if (cleanUnixStart > 0 && cleanUnixEnd > 0) {
            totalTakenMs += (cleanUnixEnd - cleanUnixStart);
          } else {
            const dStart = util.parseCustomDate(row.startTxt);
            const dEnd = util.parseCustomDate(row.endTxt);
            if (dStart && dEnd) totalTakenMs += (dEnd.getTime() - dStart.getTime());
          }
        }

        if (isLatest) {
          isLatest = false;
          if (req.status === 'VALIDÉ' || req.status === 'EN COURS') activePause = req;
        }

        if (agentRequests.length >= 5) break;
      }
    }

    return {
      agentName: agentName, agentStatus: agentStatus,
      history: agentRequests, activePause: activePause,
      totalTakenMs: totalTakenMs, dailyLimitMs: DAILY_LIMIT_MS, error: null
    };
  } catch (e) {
    console.error('getAgentRequests Error:', e);
    return {
      agentName: 'Erreur', agentStatus: 'Chat', history: [], activePause: null,
      totalTakenMs: 0, dailyLimitMs: DAILY_LIMIT_MS,
      error: e && e.message ? e.message : String(e)
    };
  }
}

/* --- Helpers partagés --- */
function findRowById(data, requestId) {
  for (let i = 0; i < data.requests.length; i++) {
    if (String(data.requests[i].id).trim() === String(requestId).trim()) return data.requests[i];
  }
  return null;
}

module.exports = {
  getPauseFreezeState, setAgentStatus, requestPause, startPause,
  endPause, cancelPause, getAgentRequests, processExpiredPauses, getCanalForEmail
};
