const GOOGLE_CHAT_WEBHOOK_URL = "https://chat.googleapis.com/v1/spaces/AAQAMPbffBo/messages?key=AIzaSyDdI0hCZtE6vySjMm-WEfRq3CPzqKqqsHI&token=LOSEprwqN35YQbgIoCRYcVTpnkGpVoM6_UyzRhNr0tE";

function doGet(e) {
  return HtmlService.createTemplateFromFile('index')
    .evaluate()
    .setTitle('Gestion des Pauses Agents')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// --- AUTO-REPARATION DU SHEET ---
function ensureSheetReady() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  if (sheet.getMaxColumns() < 14) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), 14 - sheet.getMaxColumns());
    sheet.getRange(1, 1, 1, 14).setValues([["ID", "Horodatage Demande", "Nom Agent", "Type de Pause", "Statut", "Thread Name", "Heure Départ (TXT)", "Heure Retour (TXT)", "Heure Départ (UNIX)", "Heure Retour (UNIX)", "Message Name", "Statut Agent", "Heure Validation (UNIX)", "Statut Expiration"]]);
  }
}
// --------------------------------

// --- FONCTIONS DE SÉCURITÉ DU PIN ---
function hashString(str) {
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str);
  let txt = '';
  for (let i = 0; i < raw.length; i++) {
    let b = raw[i];
    if (b < 0) b += 256;
    if (b < 16) txt += '0';
    txt += b.toString(16);
  }
  return txt;
}

function verifyManagerPin(pin) {
  if (!pin) return false;

  const props = PropertiesService.getScriptProperties();
  let storedHash = props.getProperty('MANAGER_PIN_HASH');

  if (!storedHash) {
    const initialPin = "202420252026";
    storedHash = hashString(initialPin);
    props.setProperty('MANAGER_PIN_HASH', storedHash);
  }

  if (hashString(pin) === storedHash) {
    const email = Session.getActiveUser().getEmail();
    if (email) {
      const sheet = getOrCreateStatusSheet();
      const data = sheet.getDataRange().getValues();
      let found = false;
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][0]).trim() === email.trim()) {
          sheet.getRange(i + 1, 3).setValue("Manager");
          found = true;
          break;
        }
      }
      if (!found) {
        const agentName = email.split("@")[0].replace(/\./g, " ").toUpperCase();
        sheet.appendRow([email, agentName, "Manager"]);
      }
    }
    return true;
  }
  return false;
}
// ------------------------------------

// ==================================================================
// GEL DES PAUSES PAR CANAL (Chat / Mail-Phone)
// Stoppe les nouvelles demandes en cas de hausse de flux.
// Le gel ne bloque PAS la validation des demandes déjà en attente.
// ==================================================================

function getPauseFreezeState() {
  const props = PropertiesService.getScriptProperties();
  return {
    chat: props.getProperty('PAUSE_FROZEN_CHAT') === 'true',
    mailPhone: props.getProperty('PAUSE_FROZEN_MAIL_PHONE') === 'true'
  };
}

function togglePauseFreeze(channel) {
  if (channel !== 'Chat' && channel !== 'Mail-Phone') {
    return { success: false, error: "invalid_channel" };
  }
  const props = PropertiesService.getScriptProperties();
  const key = channel === 'Chat' ? 'PAUSE_FROZEN_CHAT' : 'PAUSE_FROZEN_MAIL_PHONE';
  const current = props.getProperty(key) === 'true';
  const newState = !current;
  props.setProperty(key, newState ? 'true' : 'false');

  const label = channel === 'Chat' ? 'Chat' : 'Mail / Phone';
  const msg = newState
    ? "🚫 *Gel des pauses activé* pour le canal *" + label + "* — les nouvelles demandes sont suspendues (hausse de flux). Les demandes déjà en file restent validables."
    : "✅ *Gel des pauses levé* pour le canal *" + label + "* — les agents peuvent de nouveau demander des pauses.";
  try {
    UrlFetchApp.fetch(GOOGLE_CHAT_WEBHOOK_URL, {
      "method": "post", "contentType": "application/json",
      "payload": JSON.stringify({ "text": msg })
    });
  } catch (e) {}

  return { success: true, channel: channel, frozen: newState, state: getPauseFreezeState() };
}
// ------------------------------------

function cleanUnix(rawUnix) {
  if (rawUnix instanceof Date) return rawUnix.getTime();
  if (typeof rawUnix === 'number') return rawUnix;
  return parseInt(String(rawUnix).replace(/[^0-9]/g, ''), 10) || 0;
}

function parseCustomDate(dateStr) {
  if(!dateStr || typeof dateStr !== 'string') return null;
  const parts = dateStr.split(' ');
  if (parts.length < 2) return null;
  const dateParts = parts[0].split('/');
  const timeParts = parts[1].split(':');
  if (dateParts.length < 3 || timeParts.length < 3) return null;
  return new Date(dateParts[2], dateParts[1]-1, dateParts[0], timeParts[0], timeParts[1], timeParts[2]);
}

function deleteChatMessage(messageName) {
  if (!messageName || messageName.trim() === "") return;
  const keyMatch = GOOGLE_CHAT_WEBHOOK_URL.match(/key=([^&]*)/);
  const tokenMatch = GOOGLE_CHAT_WEBHOOK_URL.match(/token=([^&]*)/);
  if (keyMatch && tokenMatch) {
    const delUrl = `https://chat.googleapis.com/v1/${messageName}?key=${keyMatch[1]}&token=${tokenMatch[1]}`;
    try {
      UrlFetchApp.fetch(delUrl, { "method": "delete", "muteHttpExceptions": true });
    } catch (e) {}
  }
}

// --- GESTION DE LA FEUILLE DES STATUTS ---
function getOrCreateStatusSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName("Statuts Agents");
  if (!sheet) {
    sheet = ss.insertSheet("Statuts Agents");
    sheet.appendRow(["Email", "Nom Agent", "Statut Canal"]);
  }
  return sheet;
}

function setAgentStatus(status) {
  if (status !== 'Chat' && status !== 'Mail-Phone') return { success: false };
  const email = Session.getActiveUser().getEmail();
  if (!email) return { success: false };
  const sheet = getOrCreateStatusSheet();
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === email.trim()) {
      sheet.getRange(i + 1, 3).setValue(status);
      return { success: true };
    }
  }
  const agentName = email.split("@")[0].replace(/\./g, " ").toUpperCase();
  sheet.appendRow([email, agentName, status]);
  return { success: true };
}

function getAgentStatusFromSheet(email) {
  if (!email) return 'Chat';
  const sheet = getOrCreateStatusSheet();
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === email.trim()) {
      return data[i][2] || 'Chat';
    }
  }
  return 'Chat';
}
// -----------------------------------------

// --- GESTION DES EXPIRATIONS DE PAUSES ---
function processExpiredPauses(sheet, data) {
  const lock = LockService.getScriptLock();
  try {
    lock.tryLock(2000);
    if (!lock.hasLock()) return false;

    const now = new Date().getTime();
    let modified = false;
    for (let i = 1; i < data.length; i++) {
      if (!data[i] || data[i].length < 14) continue;
      if (data[i][4] === "VALIDÉ" && data[i][12]) {
        const valTime = Number(data[i][12]);
        const diff = now - valTime;
        const threadName = data[i][5];
        const pauseType = data[i][3];

        if (diff > 65 * 60 * 1000) {
          sheet.getRange(i + 1, 5).setValue("EN ATTENTE");
          sheet.getRange(i + 1, 14).setValue("EXPIRÉ");
          modified = true;
          data[i][4] = "EN ATTENTE";
          data[i][13] = "EXPIRÉ";
          try {
            if(threadName) {
              UrlFetchApp.fetch(GOOGLE_CHAT_WEBHOOK_URL + "&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", {
                "method": "post", "contentType": "application/json",
                "payload": JSON.stringify({ "text": "⚠️ *Pause expirée :* La pause de " + pauseType + " n'a pas été prise à temps. Elle a été remise en file d'attente de validation.", "thread": {"name": threadName} })
              });
            }
          } catch(e) {}
        } else if (diff > 60 * 60 * 1000 && data[i][13] !== "WARNED") {
          sheet.getRange(i + 1, 14).setValue("WARNED");
          data[i][13] = "WARNED";
          modified = true;
          try {
            if(threadName) {
              UrlFetchApp.fetch(GOOGLE_CHAT_WEBHOOK_URL + "&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", {
                "method": "post", "contentType": "application/json",
                "payload": JSON.stringify({ "text": "⏳ *Avertissement :* Votre pause est validée depuis plus d'une heure. Vous avez 5 minutes pour la prendre, sinon elle sera annulée et remise en file d'attente !", "thread": {"name": threadName} })
              });
            }
          } catch(e) {}
        }
      }
    }
    return modified;
  } catch(e) {
    console.error("processExpiredPauses Error:", e);
    return false;
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}
// -----------------------------------------

function requestPause(pauseType) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const email = Session.getActiveUser().getEmail() || "Agent Inconnu";
  const agentName = email.split("@")[0].replace(/\./g, " ").toUpperCase();
  const agentStatus = getAgentStatusFromSheet(email);
  const now = new Date().getTime();
  const requestId = "REQ_" + now;
  const timestamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");

  const data = sheet.getDataRange().getValues();
  processExpiredPauses(sheet, data);

  const match = pauseType.match(/(\d+)/);
  const duration = match ? parseInt(match[1]) : 0;
  let isAutoValidated = false;

  // ── Contrôle du gel des pauses par canal ──
  const freezeState = getPauseFreezeState();
  const isFrozen = (agentStatus === 'Chat' && freezeState.chat)
                || (agentStatus === 'Mail-Phone' && freezeState.mailPhone);
  if (isFrozen) {
    return {
      success: false,
      error: 'frozen',
      channel: agentStatus,
      message: "Les demandes de pause sont actuellement suspendues pour le canal " + agentStatus + " (hausse de flux). Réessayez dans quelques minutes."
    };
  }

  if (duration === 3 || duration === 5) {
    let countShortPausesLastHour = 0;
    let active5MinInProgress = 0;
    let activeOtherInProgress = 0;

    for(let i = data.length - 1; i >= 1; i--) {
      if(String(data[i][2]).toUpperCase() === agentName) {
        const status = data[i][4];
        const reqDate = parseCustomDate(data[i][1]);
        const m = String(data[i][3]).match(/(\d+)/);
        const dur = m ? parseInt(m[1]) : 0;

        if (status === "TERMINÉ" && reqDate) {
           if ((now - reqDate.getTime()) <= 3600000) {
              if (dur === 3 || dur === 5) countShortPausesLastHour++;
           }
        } else if (status === "EN COURS") {
           if (dur === 5) active5MinInProgress++;
           else activeOtherInProgress++;
        }
      }
    }
    let canAutoValidate = true;
    if (countShortPausesLastHour >= 1) canAutoValidate = false;
    if (active5MinInProgress >= 2) canAutoValidate = false;
    if (active5MinInProgress >= 1 && activeOtherInProgress >= 1) canAutoValidate = false;

    // ── NOUVEAU : Pour les pauses de 5 min, règles globales strictes ──
    // Valider uniquement si aucune Pause 5 n'est EN COURS (tous agents)
    // et au maximum 1 Pause 5 est VALIDÉ (en attente de prise).
    // → Donc 2 Pause 5 VALIDÉ simultanément au maximum.
    if (canAutoValidate && duration === 5) {
      let globalP5EnCours = 0;
      let globalP5Valide = 0;
      for (let j = 1; j < data.length; j++) {
        if (!data[j] || data[j].length < 5) continue;
        const mj = String(data[j][3]).match(/(\d+)/);
        const durj = mj ? parseInt(mj[1]) : 0;
        if (durj !== 5) continue;
        const stj = String(data[j][4]);
        if (stj === "EN COURS") globalP5EnCours++;
        else if (stj === "VALIDÉ") globalP5Valide++;
      }
      if (globalP5EnCours > 0) canAutoValidate = false;
      if (globalP5Valide > 1) canAutoValidate = false;
    }

    if (canAutoValidate) isAutoValidated = true;
  }

  let threadName = "";
  let messageName = "";
  try {
    const response = UrlFetchApp.fetch(GOOGLE_CHAT_WEBHOOK_URL, {
      "method": "post", "contentType": "application/json",
      "payload": JSON.stringify({ "text": "🕒 *" + agentName + " :* demande de " + pauseType })
    });
    const result = JSON.parse(response.getContentText());
    if (result && result.thread) threadName = result.thread.name;
    if (result && result.name) messageName = result.name;
  } catch (e) {}

  let initialStatus = isAutoValidated ? "VALIDÉ" : "EN ATTENTE";
  let validationUnix = isAutoValidated ? String(now) : "";

  sheet.appendRow([requestId, timestamp, agentName, pauseType, initialStatus, threadName, "", "", "", "", messageName, agentStatus, validationUnix, ""]);

  if (isAutoValidated) {
    const webhookReplyUrl = GOOGLE_CHAT_WEBHOOK_URL + "&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
    const validationMsg = { "text": "✅ *VALIDÉ :* " + pauseType + " pour " + agentName + ". Vous pouvez déclencher votre départ." };
    if (threadName) validationMsg.thread = { "name": threadName.trim() };
    try { UrlFetchApp.fetch(webhookReplyUrl, { "method": "post", "contentType": "application/json", "payload": JSON.stringify(validationMsg) }); } catch (e) {}
  }
  return { success: true, agentName: agentName, agentStatus: agentStatus };
}

function startPause(requestId) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();
  processExpiredPauses(sheet, data);

  const startTime = new Date();
  const formattedTime = Utilities.formatDate(startTime, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");
  const unixTime = startTime.getTime();

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      if (data[i][4] !== "VALIDÉ") return { success: false, error: "expired" };
      sheet.getRange(i + 1, 5).setValue("EN COURS");
      sheet.getRange(i + 1, 7).setValue(formattedTime);
      sheet.getRange(i + 1, 9).setValue(String(unixTime));
      return { success: true, startTime: unixTime };
    }
  }
  return { success: false };
}

function endPause(requestId) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();
  processExpiredPauses(sheet, data);

  const endTime = new Date();
  const formattedTime = Utilities.formatDate(endTime, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");
  const unixEndTime = endTime.getTime();

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      sheet.getRange(i + 1, 5).setValue("TERMINÉ");
      sheet.getRange(i + 1, 8).setValue(formattedTime);
      sheet.getRange(i + 1, 10).setValue(String(unixEndTime));
      let unixStart = cleanUnix(data[i][8]);
      let durationMs = unixStart > 0 ? unixEndTime - unixStart : 0;
      return { success: true, durationMs: durationMs };
    }
  }
  return { success: false };
}

function cancelPause(requestId) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();
  processExpiredPauses(sheet, data);

  for (let i = data.length - 1; i >= 1; i--) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      sheet.getRange(i + 1, 5).setValue("ANNULÉ");
      deleteChatMessage(data[i][10] ? String(data[i][10]) : "");
      break;
    }
  }
  return { success: true };
}

function undoValidation(requestId) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      if (data[i][4] === "VALIDÉ") {
        sheet.getRange(i + 1, 5).setValue("EN ATTENTE");
        sheet.getRange(i + 1, 13).setValue("");
        sheet.getRange(i + 1, 14).setValue("");
        return { success: true };
      }
      return { success: false };
    }
  }
  return { success: false };
}

function forceEndPause(requestId) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();
  const endTime = new Date();
  const formattedTime = Utilities.formatDate(endTime, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");
  const unixEndTime = endTime.getTime();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      if (data[i][4] === "EN COURS") {
        sheet.getRange(i + 1, 5).setValue("TERMINÉ");
        sheet.getRange(i + 1, 8).setValue(formattedTime);
        sheet.getRange(i + 1, 10).setValue(String(unixEndTime));
        return { success: true };
      }
      return { success: false };
    }
  }
  return { success: false };
}

// ======================================================
// FONCTIONS SÉCURISÉES POUR EVITER LES RETOURS NULL
// ======================================================

function managerSafeString_(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");
  return String(value);
}
function managerSafeUnix_(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return isNaN(value) || !isFinite(value) ? 0 : value;
  return parseInt(String(value).replace(/[^0-9]/g, ""), 10) || 0;
}
function managerJsonSafe_(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");
  if (typeof value === "number") return isNaN(value) || !isFinite(value) ? 0 : value;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(function (item) { return managerJsonSafe_(item); });
  if (typeof value === "object") {
    const output = {};
    Object.keys(value).forEach(function (key) { output[key] = managerJsonSafe_(value[key]); });
    return output;
  }
  return String(value);
}

function getManagerOverview(data) {
  const todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy");
  const cache = CacheService.getScriptCache();
  const agents = {};

  for (let i = data.length - 1; i >= 1; i--) {
    if (!data[i] || data[i].length < 5) continue;
    const agentName = managerSafeString_(data[i][2]).trim();
    if (!agentName) continue;
    const reqDateStr = managerSafeString_(data[i][1]).split(" ")[0];
    const status = managerSafeString_(data[i][4]);
    const isToday = reqDateStr === todayStr;
    const isActive = status === "EN ATTENTE" || status === "VALIDÉ" || status === "EN COURS";

    if (!agents[agentName]) {
      agents[agentName] = {
        name: agentName, currentStatus: "Disponible", totalTakenMs: 0, pauseCount: 0, overtimeMs: 0, hasActivityToday: false, currentPauseType: "", currentUnixStart: 0, currentReqId: managerSafeString_(data[i][0]), isOnline: false
      };
      if (isActive) {
        agents[agentName].currentStatus = status;
        agents[agentName].currentPauseType = managerSafeString_(data[i][3]);
        if (status === "EN COURS") agents[agentName].currentUnixStart = managerSafeUnix_(data[i][8]);
      }
    }
    if (isToday) {
      agents[agentName].hasActivityToday = true;
      if (status === "TERMINÉ") {
        const unixStart = managerSafeUnix_(data[i][8]);
        const unixEnd = managerSafeUnix_(data[i][9]);
        const duration = unixStart > 0 && unixEnd > 0 ? unixEnd - unixStart : 0;
        agents[agentName].totalTakenMs += duration;
        agents[agentName].pauseCount += 1;
      }
    }
  }
  const keys = Object.keys(agents).map(name => 'agent_online_' + name);
  const onlineStatus = cache.getAll(keys) || {};
  const result = [];
  const limitMs = 30 * 60 * 1000;
  for (let name in agents) {
    let agent = agents[name];
    if (agent.hasActivityToday || agent.currentStatus !== "Disponible") {
        agent.overtimeMs = Math.max(0, agent.totalTakenMs - limitMs);
        agent.isOnline = !!onlineStatus['agent_online_' + name];
        result.push(agent);
    }
  }
  return managerJsonSafe_(result);
}

function getManagerData() {
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    const data = sheet.getDataRange().getValues();
    const pending = [];
    const validated = [];
    const history = [];
    for (let i = 1; i < data.length; i++) {
      if (!data[i] || data[i].length < 5) continue;
      const row = {
        id: managerSafeString_(data[i][0]),
        timestamp: managerSafeString_(data[i][1]),
        agentName: managerSafeString_(data[i][2]),
        pauseType: managerSafeString_(data[i][3]),
        status: managerSafeString_(data[i][4]),
        agentStatus: managerSafeString_(data[i][11] || "Chat"),
        expired: managerSafeString_(data[i][13]) === "EXPIRÉ",
        validationUnix: managerSafeUnix_(data[i][12])
      };
      if (row.status === "EN ATTENTE") pending.push(row);
      else if (row.status === "VALIDÉ") validated.push(row);
      if (row.status !== "EN ATTENTE") history.push(row);
    }
    history.reverse();
    const response = { pending: pending, validated: validated, history: history.slice(0, 50), overview: getManagerOverview(data), freezeState: getPauseFreezeState(), error: null };
    return managerJsonSafe_(response);
  } catch(e) {
    console.error("getManagerData Error:", e);
    return managerJsonSafe_({ pending: [], validated: [], history: [], overview: [], freezeState: getPauseFreezeState(), error: e.toString() });
  }
}

function getDashboardData() {
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    const data = sheet.getDataRange().getValues();

    const dashboard = {
      pendingCount: 0,
      validatedNotTakenCount: 0,
      inProgressCount: 0,
      pendingAgents: [],
      inProgressAgents: [],
      validatedAgents: [],
      error: null
    };

    for (let i = 1; i < data.length; i++) {
      if (!data[i] || data[i].length < 5) continue;
      const row = {
        id: managerSafeString_(data[i][0]),
        timestamp: managerSafeString_(data[i][1]),
        agentName: managerSafeString_(data[i][2]),
        pauseType: managerSafeString_(data[i][3]),
        status: managerSafeString_(data[i][4]),
        unixStart: managerSafeUnix_(data[i][8]),
        validationUnix: managerSafeUnix_(data[i][12])
      };

      if (row.status === "EN ATTENTE") { dashboard.pendingCount++; dashboard.pendingAgents.push(row); }
      else if (row.status === "VALIDÉ") { dashboard.validatedNotTakenCount++; dashboard.validatedAgents.push(row); }
      else if (row.status === "EN COURS") { dashboard.inProgressCount++; dashboard.inProgressAgents.push(row); }
    }
    return managerJsonSafe_(dashboard);
  } catch(e) {
    console.error("getDashboardData Error:", e);
    return managerJsonSafe_({
      pendingCount: 0,
      validatedNotTakenCount: 0,
      inProgressCount: 0,
      pendingAgents: [],
      inProgressAgents: [],
      validatedAgents: [],
      error: e.toString()
    });
  }
}

function getAllPendingRequests() {
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    const data = sheet.getDataRange().getValues();
    const requests = [];
    for (let i = 1; i < data.length; i++) {
      if (!data[i] || data[i].length < 5) continue;
      if (managerSafeString_(data[i][4]) === "EN ATTENTE") {
        requests.push({
          timestamp: managerSafeString_(data[i][1]),
          agentName: managerSafeString_(data[i][2]),
          pauseType: managerSafeString_(data[i][3]),
          agentStatus: managerSafeString_(data[i][11] || "Chat")
        });
      }
    }
    return managerJsonSafe_(requests);
  } catch(e) {
    console.error("getAllPendingRequests Error:", e);
    return managerJsonSafe_([]);
  }
}

function getAgentRequests() {
  try {
    const email = Session.getActiveUser().getEmail() || "Agent Inconnu";
    const agentName = email.split("@")[0].replace(/\./g, " ").toUpperCase();
    const agentStatus = getAgentStatusFromSheet(email);

    const cache = CacheService.getScriptCache();
    try { cache.put('agent_online_' + agentName, 'true', 10); } catch(e) {}

    const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    const data = sheet.getDataRange().getValues();
    const agentRequests = [];
    let activePause = null;
    let isLatest = true;
    const todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy");
    let totalTakenMs = 0;

    for (let i = data.length - 1; i >= 1; i--) {
      if (!data[i] || data[i].length < 5) continue;
      if (String(data[i][2]).toUpperCase() === agentName) {
        let cleanUnixStart = cleanUnix(data[i][8]);
        let cleanUnixEnd = cleanUnix(data[i][9]);
        let validationUnix = cleanUnix(data[i][12]);

        const req = {
          id: managerSafeString_(data[i][0]),
          timestamp: managerSafeString_(data[i][1]),
          pauseType: managerSafeString_(data[i][3]),
          status: managerSafeString_(data[i][4]),
          unixStart: cleanUnixStart,
          validationUnix: validationUnix
        };

        agentRequests.push(req);

        const reqDateStr = managerSafeString_(data[i][1]).split(' ')[0];
        if (reqDateStr === todayStr && req.status === "TERMINÉ") {
          if (cleanUnixStart > 0 && cleanUnixEnd > 0) {
            totalTakenMs += (cleanUnixEnd - cleanUnixStart);
          } else {
            let dStart = parseCustomDate(data[i][6]);
            let dEnd = parseCustomDate(data[i][7]);
            if(dStart && dEnd) {
              totalTakenMs += (dEnd.getTime() - dStart.getTime());
            }
          }
        }

        if (isLatest) {
          isLatest = false;
          if (req.status === "VALIDÉ" || req.status === "EN COURS") {
            activePause = req;
          }
        }

        if (agentRequests.length >= 5) break;
      }
    }

    const response = {
      agentName: agentName,
      agentStatus: agentStatus,
      history: agentRequests,
      activePause: activePause,
      totalTakenMs: totalTakenMs,
      dailyLimitMs: 30 * 60 * 1000,
      error: null
    };

    return managerJsonSafe_(response);
  } catch(e) {
    console.error("getAgentRequests Error:", e);
    return managerJsonSafe_({
      agentName: "Erreur",
      agentStatus: 'Chat',
      history: [],
      activePause: null,
      totalTakenMs: 0,
      dailyLimitMs: 30 * 60 * 1000,
      error: e && e.message ? e.message : String(e)
    });
  }
}

// ==================================================================
// VALIDATION MANAGER — nouvelles règles
//
// Pause 5 :
//   Valider uniquement si aucune autre Pause 5 n'est EN COURS
//   et au maximum 1 autre Pause 5 est VALIDÉ (en attente de prise).
//   → Donc 2 Pause 5 VALIDÉ simultanément au maximum.
//
// Autres pauses (non-5) :
//   Valider uniquement si AUCUNE pause (tous types) n'est EN COURS
//   ou VALIDÉ. Dans ce cas, valide la plus ancienne demande non-5
//   en attente (FIFO), indépendamment de la ligne cliquée.
// ==================================================================
function validatePauseRequest(requestId, pauseType, agentName) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();

  const match = String(pauseType).match(/(\d+)/);
  const duration = match ? parseInt(match[1]) : 0;

  // Compteurs globaux et recherche de la plus ancienne non-5
  let pause5EnCours = 0;
  let pause5Valide = 0;
  let anyEnCours = 0;
  let anyValide = 0;
  let oldestNon5Row = -1;
  let oldestNon5Ts = Infinity;
  let threadName = "";
  let targetRow = -1;

  for (let i = 1; i < data.length; i++) {
    if (!data[i] || data[i].length < 5) continue;
    const st = String(data[i][4]);
    const m = String(data[i][3]).match(/(\d+)/);
    const dur = m ? parseInt(m[1]) : 0;

    if (String(data[i][0]).trim() === String(requestId).trim()) {
      targetRow = i;
    }

    if (st === "EN COURS") {
      anyEnCours++;
      if (dur === 5) pause5EnCours++;
    } else if (st === "VALIDÉ") {
      anyValide++;
      if (dur === 5) pause5Valide++;
    } else if (st === "EN ATTENTE" && dur !== 5) {
      const ts = parseCustomDate(data[i][1]);
      const tsTime = ts ? ts.getTime() : 0;
      if (tsTime > 0 && tsTime < oldestNon5Ts) {
        oldestNon5Ts = tsTime;
        oldestNon5Row = i;
      }
    }
  }

  if (targetRow === -1) {
    return { success: false, error: "not_found", message: "Demande introuvable." };
  }

  // ── Règle 1 : Pause 5 ──
  if (duration === 5) {
    if (pause5EnCours > 0) {
      return { success: false, error: "pause5_in_progress",
               message: "Impossible de valider : une Pause 5 est déjà en cours." };
    }
    if (pause5Valide > 1) {
      return { success: false, error: "too_many_pause5_validated",
               message: "Impossible de valider : deux Pause 5 sont déjà validées en attente de prise." };
    }
    // Valider la Pause 5 demandée
    sheet.getRange(targetRow + 1, 5).setValue("VALIDÉ");
    sheet.getRange(targetRow + 1, 13).setValue(String(new Date().getTime()));
    sheet.getRange(targetRow + 1, 14).setValue("");
    threadName = data[targetRow][5];
  }
  // ── Règle 2 : Pause non-5 ──
  else {
    if (anyEnCours > 0 || anyValide > 0) {
      return { success: false, error: "pause_active",
               anyEnCours: anyEnCours, anyValide: anyValide,
               message: "Impossible de valider : une pause est déjà en cours ou validée." };
    }
    if (oldestNon5Row === -1) {
      return { success: false, error: "no_pending_non5",
               message: "Aucune demande de pause (non-5) en attente." };
    }
    // Rediriger vers la plus ancienne non-5 (FIFO)
    sheet.getRange(oldestNon5Row + 1, 5).setValue("VALIDÉ");
    sheet.getRange(oldestNon5Row + 1, 13).setValue(String(new Date().getTime()));
    sheet.getRange(oldestNon5Row + 1, 14).setValue("");
    threadName = data[oldestNon5Row][5];
    pauseType = data[oldestNon5Row][3];
    agentName = data[oldestNon5Row][2];
  }

  const confirmationMessage = { "text": "✅ *VALIDÉ :* " + pauseType + " pour " + agentName + ". Vous pouvez déclencher votre départ." };
  if (threadName && threadName.trim() !== "") confirmationMessage.thread = { "name": threadName.trim() };
  try { UrlFetchApp.fetch(GOOGLE_CHAT_WEBHOOK_URL + "&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD", { "method": "post", "contentType": "application/json", "payload": JSON.stringify(confirmationMessage) }); } catch (e) {}
  return { success: true, pauseType: pauseType, agentName: agentName };
}

function deletePauseRequest(requestId) {
  ensureSheetReady();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  const data = sheet.getDataRange().getValues();
  for (let i = data.length - 1; i >= 1; i--) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      deleteChatMessage(data[i][10] ? String(data[i][10]) : "");
      sheet.deleteRow(i + 1);
      break;
    }
  }
  return { success: true };
}
