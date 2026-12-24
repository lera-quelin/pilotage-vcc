import crypto from 'node:crypto';
import {
  cleanUnix,
  emailToAgentName,
  formatDate,
  formatDateTime,
  generateSessionToken,
  hashPin,
  parseCustomDate,
  safeEqualString,
  sanitizeText,
  verifyPinHash,
} from './util.js';
import { dayBoundsAntananarivo, todayAntananarivoISO } from './vonage.js';

export const DAILY_LIMIT_MS = 30 * 60 * 1000;
const WARN_AFTER_MS = 60 * 60 * 1000;
const EXPIRE_AFTER_MS = 65 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const AGENT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_CANALS = new Set(['Chat', 'Mail-Phone']);
const MAX_DURATION_MIN = 180;
const MIN_PIN_LEN = 6;
const MAX_PIN_LEN = 64;
const AGENT_PIN_RE = /^\d{5}$/;

function parseDurationMinutes(pauseType) {
  const m = String(pauseType || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

function normCompactName(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function normalizePauseType(rawType) {
  const cleaned = sanitizeText(rawType, 40);
  const mins = parseDurationMinutes(cleaned);
  if (!Number.isInteger(mins) || mins < 1 || mins > MAX_DURATION_MIN) {
    return null;
  }
  const hasLabel = /^pause\s+/i.test(cleaned);
  if (hasLabel) return cleaned;
  return `Pause ${mins} min`;
}

/**
 * Pause management service implementing all agent & manager rules with scrypt PIN auth.
 */
export function createPauseService({ store, chat, directory = null, vonage = null, nowFn = () => Date.now(), envPin = undefined } = {}) {
  const getEnvPin = () => {
    const raw = envPin !== undefined ? envPin : globalThis.process?.env?.MANAGER_PIN;
    return typeof raw === 'string' ? raw.trim() : '';
  };

  function hashToken(token) {
    return crypto.createHash('sha256').update(String(token || '')).digest('hex');
  }

  function ensureSessionMaps() {
    const data = store.data;
    if (!data.sessions || typeof data.sessions !== 'object') data.sessions = {};
    if (!data.agentSessions || typeof data.agentSessions !== 'object') data.agentSessions = {};
    return data;
  }

  function pruneSessions(nowMs) {
    const data = ensureSessionMaps();
    let changed = false;
    for (const [k, sess] of Object.entries(data.sessions)) {
      if (!sess || sess.expiresAt <= nowMs) {
        delete data.sessions[k];
        changed = true;
      }
    }
    for (const [k, sess] of Object.entries(data.agentSessions)) {
      if (!sess || sess.expiresAt <= nowMs) {
        delete data.agentSessions[k];
        changed = true;
      }
    }
    if (changed) store.save();
  }

  function createSession(email = '', kind = 'manager') {
    const nowMs = nowFn();
    pruneSessions(nowMs);
    const data = ensureSessionMaps();
    if (kind === 'wfm') {
      const wfmEntries = Object.entries(data.sessions)
        .filter(([, s]) => s && s.kind === 'wfm')
        .sort((a, b) => (a[1].expiresAt || 0) - (b[1].expiresAt || 0));
      while (wfmEntries.length >= 25) {
        const [oldKey] = wfmEntries.shift();
        delete data.sessions[oldKey];
      }
    }
    const token = generateSessionToken();
    data.sessions[hashToken(token)] = {
      expiresAt: nowMs + SESSION_TTL_MS,
      email: sanitizeText(email, 160),
      kind,
    };
    store.save();
    return token;
  }

  function createWfmSession() {
    return createSession('', 'wfm');
  }

  function verifySession(token) {
    if (!token || typeof token !== 'string') return false;
    const nowMs = nowFn();
    pruneSessions(nowMs);
    const data = ensureSessionMaps();
    const key = hashToken(token);
    const sess = data.sessions[key];
    if (!sess) return false;
    if (sess.expiresAt <= nowMs) {
      delete data.sessions[key];
      store.save();
      return false;
    }
    return true;
  }

  function logoutManager(token) {
    if (token && typeof token === 'string') {
      const data = ensureSessionMaps();
      const key = hashToken(token);
      if (data.sessions[key]) {
        delete data.sessions[key];
        store.save();
      }
    }
    return { success: true };
  }

  function getAuthStatus(token = '') {
    const data = store.data;
    const envConfigured = Boolean(getEnvPin());
    const storedConfigured = Boolean(data.props.MANAGER_PIN_HASH);
    const source = envConfigured ? 'env' : storedConfigured ? 'stored' : 'none';
    return {
      configured: source !== 'none',
      source,
      authenticated: verifySession(token),
      chatConfigured: typeof chat.isConfigured === 'function' ? chat.isConfigured() : false,
    };
  }

  /**
   * One-time first-run PIN setup when neither MANAGER_PIN env var nor stored hash exist.
   */
  function setupManagerPin(pin, ctx = {}) {
    const envVal = getEnvPin();
    if (envVal) {
      return {
        success: false,
        error: 'env_pin_active',
        message: 'Le code PIN est déjà défini via la variable d’environnement MANAGER_PIN.',
      };
    }
    const data = store.data;
    if (data.props.MANAGER_PIN_HASH) {
      return {
        success: false,
        error: 'already_configured',
        message: 'Un code PIN manager est déjà configuré. Connectez-vous pour le modifier.',
      };
    }
    const cleanPin = String(pin ?? '').trim();
    if (cleanPin.length < MIN_PIN_LEN || cleanPin.length > MAX_PIN_LEN) {
      return {
        success: false,
        error: 'invalid_pin_length',
        message: `Le code PIN doit contenir entre ${MIN_PIN_LEN} et ${MAX_PIN_LEN} caractères.`,
      };
    }
    data.props.MANAGER_PIN_HASH = hashPin(cleanPin);
    store.save();

    const token = createSession(ctx.email || '');
    return { success: true, token, source: 'stored' };
  }

  function loginManager(pin, ctx = {}) {
    const cleanPin = String(pin ?? '');
    if (!cleanPin) {
      return { success: false, error: 'missing_pin', message: 'Veuillez saisir le code PIN manager.' };
    }
    const envVal = getEnvPin();
    const data = store.data;
    let valid = false;

    if (envVal) {
      valid = safeEqualString(cleanPin, envVal);
    } else if (data.props.MANAGER_PIN_HASH) {
      valid = verifyPinHash(cleanPin, data.props.MANAGER_PIN_HASH);
    } else {
      return {
        success: false,
        error: 'pin_not_configured',
        message: 'Aucun code PIN manager n’est encore configuré. Définissez-le pour commencer.',
      };
    }

    if (!valid) {
      return { success: false, error: 'invalid_pin', message: 'Code PIN incorrect.' };
    }

    const email = sanitizeText(ctx.email || '', 160);
    if (email && email.includes('@')) {
      const key = email.toLowerCase();
      const existing = data.agents[key];
      if (existing) {
        existing.canal = 'Manager';
        existing.name = existing.name || emailToAgentName(email);
      } else {
        data.agents[key] = { name: emailToAgentName(email), canal: 'Manager' };
      }
      store.save();
    }

    const token = createSession(email);
    return { success: true, token, source: envVal ? 'env' : 'stored' };
  }

  function changeManagerPin(currentPin, newPin) {
    if (getEnvPin()) {
      return {
        success: false,
        error: 'env_pin_active',
        message: 'Le code PIN est géré par la variable MANAGER_PIN et ne peut pas être modifié ici.',
      };
    }
    const data = store.data;
    if (!verifyPinHash(String(currentPin ?? ''), data.props.MANAGER_PIN_HASH)) {
      return { success: false, error: 'invalid_pin', message: 'Code PIN actuel incorrect.' };
    }
    const cleanNew = String(newPin ?? '').trim();
    if (cleanNew.length < MIN_PIN_LEN || cleanNew.length > MAX_PIN_LEN) {
      return {
        success: false,
        error: 'invalid_pin_length',
        message: `Le nouveau code PIN doit contenir entre ${MIN_PIN_LEN} et ${MAX_PIN_LEN} caractères.`,
      };
    }
    data.props.MANAGER_PIN_HASH = hashPin(cleanNew);
    store.save();
    return { success: true };
  }

  /* ─── Agent Directory & 5-digit PIN Auth (reusing LISTE_ACTIVE_AGENTS) ─── */
  function agentKey(agentId) {
    return `id:${String(agentId || '').trim()}`;
  }

  function listDirectory(query = '') {
    if (!directory) return [];
    const data = store.data;
    return directory.listAgents(query).map((a) => {
      const rec = data.agents[agentKey(a.id)];
      return {
        id: a.id,
        name: a.name,
        lot: a.lot,
        canal: a.canal,
        login: a.login,
        workId: a.workId,
        hasPin: Boolean(rec && rec.pinHash),
      };
    });
  }

  function createAgentSession(agentInfo) {
    const nowMs = nowFn();
    pruneSessions(nowMs);
    const data = ensureSessionMaps();
    const token = generateSessionToken();
    data.agentSessions[hashToken(token)] = {
      expiresAt: nowMs + AGENT_SESSION_TTL_MS,
      agentId: agentInfo.id,
      name: agentInfo.name,
      lot: agentInfo.lot,
      canal: agentInfo.canal,
      login: agentInfo.login || '',
    };
    store.save();
    return token;
  }

  function verifyAgentSession(token) {
    if (!token || typeof token !== 'string') return null;
    const nowMs = nowFn();
    pruneSessions(nowMs);
    const data = ensureSessionMaps();
    const key = hashToken(token);
    const sess = data.agentSessions[key];
    if (!sess || sess.expiresAt <= nowMs) {
      if (sess) {
        delete data.agentSessions[key];
        store.save();
      }
      return null;
    }
    const dirAgent = directory ? directory.getAgentById(sess.agentId) : null;
    const rec = data.agents[agentKey(sess.agentId)];
    const canal = rec && ALLOWED_CANALS.has(rec.canal)
      ? rec.canal
      : dirAgent
        ? dirAgent.canal
        : sess.canal;
    return {
      agentId: sess.agentId,
      name: dirAgent ? dirAgent.name : sess.name,
      lot: dirAgent ? dirAgent.lot : sess.lot,
      canal,
      login: dirAgent ? dirAgent.login : sess.login,
    };
  }

  function logoutAgent(token) {
    if (token && typeof token === 'string') {
      const data = ensureSessionMaps();
      const key = hashToken(token);
      if (data.agentSessions[key]) {
        delete data.agentSessions[key];
        store.save();
      }
    }
    return { success: true };
  }

  function setupAgentPin(agentId, pin) {
    if (!directory) {
      return { success: false, error: 'directory_unavailable', message: 'Base agents indisponible.' };
    }
    const agent = directory.getAgentById(agentId);
    if (!agent) {
      return { success: false, error: 'agent_not_found', message: 'Agent introuvable dans la base existante.' };
    }
    const cleanPin = String(pin ?? '').trim();
    if (!AGENT_PIN_RE.test(cleanPin)) {
      return { success: false, error: 'invalid_pin_format', message: 'Le code PIN doit contenir exactement 5 chiffres.' };
    }
    const data = store.data;
    const key = agentKey(agent.id);
    const existing = data.agents[key];
    if (existing && existing.pinHash) {
      return { success: false, error: 'pin_already_set', message: 'Un code PIN est déjà créé pour ce compte. Connectez-vous.' };
    }
    data.agents[key] = {
      agentId: agent.id,
      name: agent.name,
      lot: agent.lot,
      canal: agent.canal,
      login: agent.login,
      pinHash: hashPin(cleanPin),
      createdAt: formatDateTime(new Date(nowFn())),
    };
    store.save();
    store.setOnline(agent.name, nowFn());
    const token = createAgentSession(agent);
    return {
      success: true,
      token,
      agent: { id: agent.id, name: agent.name, lot: agent.lot, canal: agent.canal, login: agent.login },
    };
  }

  function loginAgent(agentId, pin) {
    if (!directory) {
      return { success: false, error: 'directory_unavailable', message: 'Base agents indisponible.' };
    }
    const agent = directory.getAgentById(agentId);
    if (!agent) {
      return { success: false, error: 'agent_not_found', message: 'Agent introuvable dans la base existante.' };
    }
    const cleanPin = String(pin ?? '').trim();
    if (!AGENT_PIN_RE.test(cleanPin)) {
      return { success: false, error: 'invalid_pin_format', message: 'Saisissez un code PIN de 5 chiffres.' };
    }
    const data = store.data;
    const key = agentKey(agent.id);
    const rec = data.agents[key];
    if (!rec || !rec.pinHash) {
      return { success: false, error: 'pin_not_set', message: 'Aucun code PIN n’est encore créé pour ce nom. Créez-en un d’abord.' };
    }
    if (!verifyPinHash(cleanPin, rec.pinHash)) {
      return { success: false, error: 'invalid_pin', message: 'Code PIN incorrect.' };
    }
    // Sync latest LOT from existing base on login; preserve any explicit valid canal override.
    rec.agentId = agent.id;
    rec.name = agent.name;
    rec.lot = agent.lot;
    rec.canal = ALLOWED_CANALS.has(rec.canal) ? rec.canal : agent.canal;
    rec.login = agent.login;
    store.save();
    store.setOnline(agent.name, nowFn());
    const token = createAgentSession({ ...agent, canal: rec.canal });
    return {
      success: true,
      token,
      agent: { id: agent.id, name: agent.name, lot: agent.lot, canal: rec.canal, login: agent.login },
    };
  }

  function changeAgentPin(agentId, currentPin, newPin) {
    const data = store.data;
    const key = agentKey(agentId);
    const rec = data.agents[key];
    if (!rec || !rec.pinHash) {
      return { success: false, error: 'pin_not_set', message: 'Aucun code PIN configuré.' };
    }
    if (!verifyPinHash(String(currentPin ?? '').trim(), rec.pinHash)) {
      return { success: false, error: 'invalid_pin', message: 'Code PIN actuel incorrect.' };
    }
    const cleanNew = String(newPin ?? '').trim();
    if (!AGENT_PIN_RE.test(cleanNew)) {
      return { success: false, error: 'invalid_pin_format', message: 'Le nouveau code PIN doit contenir exactement 5 chiffres.' };
    }
    rec.pinHash = hashPin(cleanNew);
    store.save();
    return { success: true };
  }

  function resetAgentPin(agentId) {
    const data = ensureSessionMaps();
    const targetId = String(agentId || '').trim();
    const key = agentKey(targetId);
    const rec = data.agents[key];
    if (!rec || !rec.pinHash) {
      return { success: false, error: 'not_found', message: 'Aucun code PIN à réinitialiser pour cet agent.' };
    }
    delete rec.pinHash;
    for (const [tokHash, sess] of Object.entries(data.agentSessions)) {
      if (sess && sess.agentId === targetId) delete data.agentSessions[tokHash];
    }
    store.save();
    return { success: true, name: rec.name };
  }

  function resolveCaller(ctx = {}) {
    if (ctx.agent && ctx.agent.name) {
      return {
        authenticated: true,
        agentId: ctx.agent.agentId || '',
        name: String(ctx.agent.name).trim(),
        displayName: String(ctx.agent.name).trim(),
        nameUpper: String(ctx.agent.name).trim().toUpperCase(),
        lot: String(ctx.agent.lot || '').trim(),
        login: String(ctx.agent.login || '').trim(),
        canal: ALLOWED_CANALS.has(ctx.agent.canal) ? ctx.agent.canal : 'Mail-Phone',
      };
    }
    const email = sanitizeText(ctx.email || '', 160);
    if (email && email.includes('@')) {
      const nameUpper = emailToAgentName(email);
      return {
        authenticated: true,
        agentId: '',
        name: nameUpper,
        displayName: nameUpper,
        nameUpper,
        lot: '',
        login: '',
        canal: getCanalForEmail(email),
      };
    }
    return { authenticated: false, agentId: '', name: '', displayName: 'AGENT INCONNU', nameUpper: '', lot: '', login: '', canal: 'Mail-Phone' };
  }

  function getCanalForEmail(email) {
    const data = store.data;
    const key = String(email || '').trim().toLowerCase();
    const rec = data.agents[key];
    return rec && ALLOWED_CANALS.has(rec.canal) ? rec.canal : 'Chat';
  }

  function getPauseFreezeState() {
    const props = store.data.props;
    return {
      chat: props.PAUSE_FROZEN_CHAT === true,
      mailPhone: props.PAUSE_FROZEN_MAIL_PHONE === true,
    };
  }

  async function setAgentStatus(status, ctx = {}) {
    if (!ALLOWED_CANALS.has(status)) {
      return { success: false, error: 'invalid_channel', message: 'Canal invalide.' };
    }
    const caller = resolveCaller(ctx);
    if (!caller.authenticated) {
      return { success: false, error: 'missing_identity', message: 'Identification requise.' };
    }
    const data = store.data;
    if (caller.agentId) {
      const key = agentKey(caller.agentId);
      const existing = data.agents[key] || { agentId: caller.agentId, name: caller.name, lot: caller.lot };
      existing.canal = status;
      data.agents[key] = existing;
      store.save();
      return { success: true, canal: status };
    }
    const key = sanitizeText(ctx.email || '', 160).toLowerCase();
    const existing = data.agents[key];
    if (existing) {
      existing.canal = status;
      existing.name = existing.name || caller.nameUpper;
    } else {
      data.agents[key] = { name: caller.nameUpper, canal: status };
    }
    store.save();
    return { success: true, canal: status };
  }

  async function processExpiredPauses(data = store.data) {
    const now = nowFn();
    let modified = false;
    for (let i = 0; i < data.requests.length; i++) {
      const row = data.requests[i];
      if (!row || row.status !== 'VALIDÉ' || !row.validationUnix) continue;
      const valTime = cleanUnix(row.validationUnix);
      if (!valTime) continue;
      const diff = now - valTime;
      const threadName = row.threadName;
      const pauseType = row.pauseType;

      if (diff > EXPIRE_AFTER_MS) {
        row.status = 'EN ATTENTE';
        row.expirationStatus = 'EXPIRÉ';
        modified = true;
        if (threadName) {
          try {
            await chat.postMessage(
              `⚠️ *Pause expirée :* La pause de ${pauseType} n'a pas été prise à temps. Elle a été remise en file d'attente de validation.`,
              { threadName, replyInThread: true }
            );
          } catch {}
        }
      } else if (diff > WARN_AFTER_MS && row.expirationStatus !== 'WARNED') {
        row.expirationStatus = 'WARNED';
        modified = true;
        if (threadName) {
          try {
            await chat.postMessage(
              `⏳ *Avertissement :* Votre pause est validée depuis plus d'une heure. Vous avez 5 minutes pour la prendre, sinon elle sera remise en file d'attente !`,
              { threadName, replyInThread: true }
            );
          } catch {}
        }
      }
    }
    if (modified) store.save();
    return modified;
  }

  function findRowById(data, requestId) {
    const target = String(requestId || '').trim();
    if (!target) return null;
    for (let i = 0; i < data.requests.length; i++) {
      if (String(data.requests[i]?.id || '').trim() === target) {
        return data.requests[i];
      }
    }
    return null;
  }

  async function requestPause(pauseTypeRaw, ctx = {}) {
    const data = store.data;
    await processExpiredPauses(data);

    const caller = resolveCaller(ctx);
    if (!caller.authenticated) {
      return { success: false, error: 'missing_identity', message: 'Veuillez vous identifier pour demander une pause.' };
    }

    const pauseType = normalizePauseType(pauseTypeRaw);
    if (!pauseType) {
      return { success: false, error: 'invalid_duration', message: `Durée de pause invalide (entre 1 et ${MAX_DURATION_MIN} min).` };
    }

    const agentName = caller.displayName;
    const agentNameUpper = caller.nameUpper;
    const agentStatus = caller.canal;
    const now = nowFn();
    const requestId = `REQ_${now}-${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = formatDateTime(new Date(now));
    const duration = parseDurationMinutes(pauseType);

    // 1. Freeze check per canal
    const freezeState = getPauseFreezeState();
    const isFrozen =
      (agentStatus === 'Chat' && freezeState.chat) ||
      (agentStatus === 'Mail-Phone' && freezeState.mailPhone);
    if (isFrozen) {
      return {
        success: false,
        error: 'frozen',
        channel: agentStatus,
        message: `Les demandes de pause sont actuellement suspendues pour le canal ${agentStatus} (hausse de flux). Réessayez dans quelques minutes.`,
      };
    }

    // 2. Short pauses (3 & 5 min) auto-validation rule
    let isAutoValidated = false;
    if (duration === 3 || duration === 5) {
      let countShortPausesLastHour = 0;
      let activeShortInProgress = 0;
      let activeOtherInProgress = 0;
      let globalShortEnCours = 0;
      let globalShortValide = 0;

      for (let i = data.requests.length - 1; i >= 0; i--) {
        const row = data.requests[i];
        if (!row) continue;
        const rowDuration = parseDurationMinutes(row.pauseType);
        const isShort = rowDuration === 3 || rowDuration === 5;
        if (isShort && row.status === 'EN COURS') globalShortEnCours++;
        if (isShort && row.status === 'VALIDÉ') globalShortValide++;
        if (String(row.agentName).toUpperCase() !== agentNameUpper) continue;
        const status = row.status;
        const reqDate = parseCustomDate(row.timestamp);

        if (status === 'TERMINÉ' && reqDate) {
          if (now - reqDate.getTime() <= ONE_HOUR_MS && isShort) {
            countShortPausesLastHour++;
          }
        } else if (status === 'EN COURS') {
          if (isShort) activeShortInProgress++;
          else activeOtherInProgress++;
        }
      }

      let canAutoValidate = true;
      if (countShortPausesLastHour >= 1) canAutoValidate = false;
      if (activeShortInProgress >= 2) canAutoValidate = false;
      if (activeShortInProgress >= 1 && activeOtherInProgress >= 1) canAutoValidate = false;
      if (globalShortEnCours > 0) canAutoValidate = false;
      if (globalShortValide > 2) canAutoValidate = false;

      if (canAutoValidate) isAutoValidated = true;
    }

    let threadName = '';
    let messageName = '';
    try {
      const result = await chat.postMessage(`🕒 *${agentName} :* demande de ${pauseType}`);
      threadName = result?.thread || '';
      messageName = result?.name || '';
    } catch {}

    const initialStatus = isAutoValidated ? 'VALIDÉ' : 'EN ATTENTE';
    const validationUnix = isAutoValidated ? String(now) : '';

    data.requests.push(
      store.newRow({
        id: requestId,
        timestamp,
        agentName,
        pauseType,
        status: initialStatus,
        threadName,
        messageName,
        agentStatus,
        validationUnix,
        expirationStatus: '',
      })
    );
    store.save();

    if (isAutoValidated) {
      const validationMsg = `✅ *VALIDÉ :* ${pauseType} pour ${agentName}. Vous pouvez déclencher votre départ.`;
      try {
        if (threadName) {
          await chat.postMessage(validationMsg, { threadName: threadName.trim(), replyInThread: true });
        } else {
          await chat.postMessage(validationMsg);
        }
      } catch {}
    }

    return {
      success: true,
      id: requestId,
      agentName,
      agentStatus,
      pauseType,
      status: initialStatus,
      autoValidated: isAutoValidated,
    };
  }

  async function startPause(requestId, ctx = {}) {
    const data = store.data;
    await processExpiredPauses(data);

    const row = findRowById(data, requestId);
    if (!row) return { success: false, error: 'not_found', message: 'Demande introuvable.' };

    const caller = resolveCaller(ctx);
    if (!ctx.isManager) {
      if (caller.authenticated && String(row.agentName).toUpperCase() !== caller.nameUpper) {
        return { success: false, error: 'forbidden', message: 'Cette pause ne vous appartient pas.' };
      }
    }

    if (row.status === 'EN COURS' && (row.startedBy === 'vonage' || row.vonageConfirmedPause)) {
      return { success: true, alreadyStarted: true, startTime: cleanUnix(row.startUnix) || nowFn() };
    }

    if (row.status !== 'VALIDÉ') {
      return { success: false, error: 'expired', message: 'Cette pause n’est plus validée (expirée ou annulée).' };
    }

    const unixTime = nowFn();
    row.status = 'EN COURS';
    row.startTxt = formatDateTime(new Date(unixTime));
    row.startUnix = String(unixTime);
    row.startedBy = 'agent';
    row.vonageConfirmedPause = false;
    store.save();

    let vonageSync = null;
    if (!ctx.skipVonage && vonage && caller.authenticated) {
      vonageSync = await vonage.triggerStartPausePresence(caller);
    }
    return { success: true, startTime: unixTime, ...(vonageSync ? { vonageSync } : {}) };
  }

  async function endPause(requestId, ctx = {}) {
    const data = store.data;
    await processExpiredPauses(data);

    const caller = resolveCaller(ctx);
    const reqId = String(requestId || '').trim();
    if (reqId.startsWith('LIVE_')) {
      if (!ctx.isManager && !caller.authenticated) {
        return { success: false, error: 'missing_identity', message: 'Identification requise.' };
      }
      let vonageSync = null;
      if (!ctx.skipVonage && !ctx.isManager && vonage && caller.authenticated) {
        vonageSync = await vonage.triggerEndPausePresence(caller);
      }
      return { success: true, liveOnly: true, durationMs: 0, ...(vonageSync ? { vonageSync } : {}) };
    }

    const row = findRowById(data, reqId);
    if (!row) return { success: false, error: 'not_found', message: 'Demande introuvable.' };

    if (!ctx.isManager) {
      if (caller.authenticated && String(row.agentName).toUpperCase() !== caller.nameUpper) {
        return { success: false, error: 'forbidden', message: 'Cette pause ne vous appartient pas.' };
      }
    }

    if (row.status === 'TERMINÉ' && row.endedBy === 'vonage') {
      const s = cleanUnix(row.startUnix);
      const e = cleanUnix(row.endUnix);
      return {
        success: true,
        alreadyEnded: true,
        durationMs: s > 0 && e > 0 ? Math.max(0, e - s) : 0,
      };
    }

    if (row.status !== 'EN COURS' && row.status !== 'VALIDÉ') {
      return { success: false, error: 'invalid_state', message: 'Cette pause est déjà terminée ou annulée.' };
    }

    const unixEndTime = nowFn();
    row.status = 'TERMINÉ';
    row.endTxt = formatDateTime(new Date(unixEndTime));
    row.endUnix = String(unixEndTime);
    row.endedBy = ctx.isManager ? 'manager' : 'agent';
    const unixStart = cleanUnix(row.startUnix);
    const durationMs = unixStart > 0 ? Math.max(0, unixEndTime - unixStart) : 0;
    store.save();

    let vonageSync = null;
    if (!ctx.skipVonage && !ctx.isManager && vonage && caller.authenticated) {
      vonageSync = await vonage.triggerEndPausePresence(caller);
    }
    return { success: true, durationMs, ...(vonageSync ? { vonageSync } : {}) };
  }

  async function cancelPause(requestId, ctx = {}) {
    const data = store.data;
    await processExpiredPauses(data);

    const target = String(requestId || '').trim();
    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (String(row?.id || '').trim() === target) {
        if (!ctx.isManager) {
          const caller = resolveCaller(ctx);
          if (caller.authenticated && String(row.agentName).toUpperCase() !== caller.nameUpper) {
            return { success: false, error: 'forbidden', message: 'Cette pause ne vous appartient pas.' };
          }
        }
        if (row.status === 'TERMINÉ' || row.status === 'ANNULÉ') {
          return { success: false, error: 'invalid_state', message: 'Impossible d’annuler une pause déjà clôturée.' };
        }
        row.status = 'ANNULÉ';
        await chat.deleteMessage(row.messageName ? String(row.messageName) : '');
        store.save();
        return { success: true };
      }
    }
    return { success: false, error: 'not_found', message: 'Demande introuvable.' };
  }

  function reconcileRowWithVonage(row, live, nowMs = nowFn()) {
    if (!row || !live || !live.matched || live.isOptimistic) return false;
    const status = String(row.status || '');
    const liveStartMs = Number(live.startedAtMs || 0);

    if (status === 'VALIDÉ') {
      if (live.isCoffeePause && !live.isLoggedOut) {
        const valTime = cleanUnix(row.validationUnix);
        const reqDate = parseCustomDate(row.timestamp);
        const reqCreatedMs = reqDate && !Number.isNaN(reqDate.getTime()) ? reqDate.getTime() : 0;
        const earliestOk = Math.min(valTime > 0 ? valTime : Infinity, reqCreatedMs > 0 ? reqCreatedMs : Infinity);
        const withinWindow = !liveStartMs || !Number.isFinite(earliestOk) || liveStartMs >= earliestOk - 2 * 60 * 1000;
        if (withinWindow) {
          const startMs = liveStartMs > 0 && liveStartMs <= nowMs ? liveStartMs : nowMs;
          row.status = 'EN COURS';
          row.startTxt = formatDateTime(new Date(startMs));
          row.startUnix = String(startMs);
          row.vonageConfirmedPause = true;
          row.startedBy = 'vonage';
          return true;
        }
      }
      return false;
    }

    if (status === 'EN COURS') {
      if (live.isCoffeePause && !live.isLoggedOut) {
        if (!row.vonageConfirmedPause) {
          row.vonageConfirmedPause = true;
          return true;
        }
        return false;
      }

      const startMs = cleanUnix(row.startUnix);
      const switchedAfterStart = liveStartMs > 0 && startMs > 0 && liveStartMs > startMs + 2000;
      if (row.vonageConfirmedPause || switchedAfterStart) {
        const endMs = liveStartMs > startMs && liveStartMs <= nowMs ? liveStartMs : nowMs;
        row.status = 'TERMINÉ';
        row.endTxt = formatDateTime(new Date(endMs));
        row.endUnix = String(endMs);
        row.endedBy = 'vonage';
        return true;
      }
    }
    return false;
  }

  function syncAgentWithVonage(agentCtx, summary) {
    const live = summary && summary.liveState;
    if (!live || !live.matched || live.isOptimistic) return false;
    const caller = resolveCaller({ agent: agentCtx });
    if (!caller.authenticated) return false;

    const data = store.data;
    const nowMs = Number(summary.serverNow || 0) || nowFn();
    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (!row) continue;
      if (String(row.agentName).toUpperCase() !== caller.nameUpper) continue;
      if (row.status === 'VALIDÉ' || row.status === 'EN COURS') {
        const changed = reconcileRowWithVonage(row, live, nowMs);
        if (changed) store.save();
        return changed;
      }
      if (row.status === 'EN ATTENTE' || row.status === 'TERMINÉ' || row.status === 'ANNULÉ') {
        break;
      }
    }
    return false;
  }

  function buildLocalAgentData(ctx = {}) {
    const data = store.data;
    const caller = resolveCaller(ctx);
    const agentName = caller.displayName;
    const agentNameUpper = caller.nameUpper;
    const agentStatus = caller.canal;
    const now = nowFn();

    if (caller.authenticated) {
      store.setOnline(agentName, now);
    }

    const agentRequests = [];
    let activePause = null;
    let isLatest = true;
    const todayStr = formatDate(new Date(now));
    let totalTakenMs = 0;

    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (!row) continue;
      if (String(row.agentName).toUpperCase() !== agentNameUpper) continue;

      const cleanUnixStart = cleanUnix(row.startUnix);
      const cleanUnixEnd = cleanUnix(row.endUnix);
      const validationUnix = cleanUnix(row.validationUnix);

      const req = {
        id: String(row.id),
        timestamp: String(row.timestamp),
        pauseType: String(row.pauseType),
        status: String(row.status),
        unixStart: cleanUnixStart,
        validationUnix,
        durationMs: cleanUnixStart > 0 && cleanUnixEnd > 0 ? Math.max(0, cleanUnixEnd - cleanUnixStart) : 0,
        expired: String(row.expirationStatus || '') === 'EXPIRÉ',
        warned: String(row.expirationStatus || '') === 'WARNED',
        ...(row.startedBy ? { startedBy: String(row.startedBy) } : {}),
        ...(row.endedBy ? { endedBy: String(row.endedBy) } : {}),
      };
      if (agentRequests.length < 5) agentRequests.push(req);

      const reqDateStr = String(row.timestamp || '').split(' ')[0];
      if (reqDateStr === todayStr && req.status === 'TERMINÉ') {
        if (cleanUnixStart > 0 && cleanUnixEnd > 0) {
          totalTakenMs += Math.max(0, cleanUnixEnd - cleanUnixStart);
        } else {
          const dStart = parseCustomDate(row.startTxt);
          const dEnd = parseCustomDate(row.endTxt);
          if (dStart && dEnd) totalTakenMs += Math.max(0, dEnd.getTime() - dStart.getTime());
        }
      }

      if (isLatest) {
        isLatest = false;
        if (req.status === 'VALIDÉ' || req.status === 'EN COURS' || req.status === 'EN ATTENTE') {
          activePause = req;
        }
      }
    }

    return {
      agentId: caller.agentId,
      agentName,
      lot: caller.lot,
      agentLot: caller.lot,
      agentStatus,
      history: agentRequests,
      activePause,
      totalTakenMs,
      dailyLimitMs: DAILY_LIMIT_MS,
      freezeState: getPauseFreezeState(),
      serverNow: now,
      error: null,
    };
  }

  async function enrichAgentWithVonage(baseData, agentCtx = {}, preloadedSummary = null) {
    if (!agentCtx) return baseData;
    const caller = resolveCaller({ agent: agentCtx });
    if (!caller.authenticated) return baseData;
    const summary = preloadedSummary !== null
      ? preloadedSummary
      : (vonage ? await vonage.getAgentVonageSummary(caller, { fallbackLimitMs: DAILY_LIMIT_MS }) : null);
    if (!summary || !summary.available) return baseData;

    const grantedMs = summary.granted?.grantedMs || DAILY_LIMIT_MS;
    const useTimelinesTaken = Boolean(summary.hasTimelinesFeed || summary.timeline?.matched || summary.liveState?.isCoffeePause);
    const totalTakenMs = useTimelinesTaken ? Math.max(0, Number(summary.timeline?.takenMs || 0)) : baseData.totalTakenMs;

    let activePause = baseData.activePause;
    const live = summary.liveState;
    if (
      live &&
      live.matched &&
      !live.isOptimistic &&
      live.isCoffeePause &&
      !live.isLoggedOut &&
      (!activePause || activePause.status === 'EN ATTENTE')
    ) {
      const nowMs = Number(summary.serverNow || baseData.serverNow || nowFn());
      const startedAtMs = Number(live.startedAtMs || 0) > 0 && Number(live.startedAtMs) <= nowMs
        ? Number(live.startedAtMs)
        : nowMs;
      activePause = {
        id: `LIVE_${caller.agentId || normCompactName(caller.name)}`,
        timestamp: formatDateTime(new Date(startedAtMs)),
        pauseType: String(live.presenceState || 'Pause cafe'),
        status: 'EN COURS',
        unixStart: startedAtMs,
        validationUnix: 0,
        durationMs: 0,
        expired: false,
        warned: false,
        source: 'vonage_live',
        startedBy: 'vonage',
        withoutValidation: true,
        ...(baseData.activePause && baseData.activePause.status === 'EN ATTENTE'
          ? { pendingRequest: baseData.activePause }
          : {}),
      };
    }

    return {
      ...baseData,
      activePause,
      totalTakenMs,
      dailyLimitMs: grantedMs,
      vonage: summary,
    };
  }

  async function getAgentRequests(ctx = {}) {
    await processExpiredPauses(store.data);
    const caller = resolveCaller(ctx);

    if (!ctx.skipVonage && vonage && caller.authenticated) {
      const agentCtx = ctx.agent || {
        agentId: caller.agentId,
        name: caller.name,
        lot: caller.lot,
        canal: caller.canal,
        login: caller.login,
      };
      const summary = await vonage.getAgentVonageSummary(caller, { fallbackLimitMs: DAILY_LIMIT_MS });
      syncAgentWithVonage(agentCtx, summary);
      const localData = buildLocalAgentData(ctx);
      return await enrichAgentWithVonage(localData, agentCtx, summary);
    }

    return buildLocalAgentData(ctx);
  }

  async function togglePauseFreeze(channel) {
    if (!ALLOWED_CANALS.has(channel)) {
      return { success: false, error: 'invalid_channel', message: 'Canal invalide.' };
    }
    const data = store.data;
    const key = channel === 'Chat' ? 'PAUSE_FROZEN_CHAT' : 'PAUSE_FROZEN_MAIL_PHONE';
    const newState = !(data.props[key] === true);
    data.props[key] = newState;
    store.save();

    const label = channel === 'Chat' ? 'Chat' : 'Mail / Phone';
    const msg = newState
      ? `🚫 *Gel des pauses activé* pour le canal *${label}* — les nouvelles demandes sont suspendues (hausse de flux). Les demandes déjà en file restent validables.`
      : `✅ *Gel des pauses levé* pour le canal *${label}* — les agents peuvent de nouveau demander des pauses.`;
    try {
      await chat.postMessage(msg);
    } catch {}

    return { success: true, channel, frozen: newState, state: getPauseFreezeState() };
  }

  function sanitNormalizedMatch(a, b) {
    const na = String(a || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const nb = String(b || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return na && nb && (na.includes(nb) || nb.includes(na));
  }

  async function getManagerOverview(data = store.data, vonageOverview = null) {
    const now = nowFn();
    const todayStr = formatDate(new Date(now));
    const agents = {};
    const compactToKey = new Map();

    const registerAgent = (ag) => {
      agents[ag.name] = ag;
      const ck = normCompactName(ag.name);
      if (ck && !compactToKey.has(ck)) compactToKey.set(ck, ag.name);
    };

    const resolveOverviewAgent = (rawName) => {
      if (agents[rawName]) return agents[rawName];
      const dRec = directory ? directory.getAgentByName(rawName) : null;
      if (dRec && agents[dRec.name]) return agents[dRec.name];
      const ck = normCompactName(dRec ? dRec.name : rawName);
      const mapped = ck ? compactToKey.get(ck) : null;
      return mapped ? agents[mapped] : null;
    };

    if (vonageOverview && vonageOverview.available && vonageOverview.agentSummaries) {
      for (const rec of new Set(vonageOverview.agentSummaries.values())) {
        const name = String(rec.name || '').trim();
        if (!name || resolveOverviewAgent(name)) continue;

        const isRunning = Boolean(rec.live && rec.live.isCoffeePause);
        const isLoggedOut = Boolean(rec.isLoggedOut);
        let currentStatus = 'Disponible';
        if (isRunning) {
          currentStatus = 'EN COURS';
        } else if (isLoggedOut) {
          currentStatus = 'Déconnecté';
        }

        const grantedMs = Number(rec.grantedMs) > 0 ? Number(rec.grantedMs) : DAILY_LIMIT_MS;
        registerAgent({
          name,
          canal: rec.canal || 'Chat',
          lot: rec.lot || '',
          agentId: rec.agentId || '',
          currentStatus,
          totalTakenMs: Number(rec.takenMs || 0),
          pauseCount: Number(rec.pauseCount || 0),
          dailyLimitMs: grantedMs,
          plannedMin: rec.plannedMin != null ? rec.plannedMin : null,
          quotaSource: rec.quotaSource || 'default',
          overtimeMs: Math.max(0, Number(rec.takenMs || 0) - grantedMs),
          hasActivityToday: (rec.takenMs || 0) > 0 || (rec.pauseCount || 0) > 0 || isRunning,
          currentPauseType: isRunning ? String(rec.live.presenceState || 'Pause cafe') : '',
          currentUnixStart: isRunning ? Number(rec.live.startedAtMs || 0) : 0,
          currentReqId: '',
          isOnline: !isLoggedOut,
          isLoggedOut,
        });
      }
    }

    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (!row) continue;
      const rawName = String(row.agentName || '').trim();
      if (!rawName) continue;
      const reqDateStr = String(row.timestamp || '').split(' ')[0];
      const status = String(row.status || '');
      const isToday = reqDateStr === todayStr;
      const isActive = status === 'EN ATTENTE' || status === 'VALIDÉ' || status === 'EN COURS';

      let ag = resolveOverviewAgent(rawName);
      if (!ag) {
        const dRec = directory ? directory.getAgentByName(rawName) : null;
        const canonicalName = dRec ? dRec.name : rawName;
        let isLoggedOut = false;
        let isOnline = store.isOnline(canonicalName, now);
        if (vonageOverview && vonageOverview.available) {
          isLoggedOut = true;
          isOnline = false;
        }
        ag = {
          name: canonicalName,
          canal: dRec ? dRec.canal : String(row.agentStatus || 'Chat'),
          lot: dRec ? dRec.lot : '',
          agentId: dRec ? dRec.id : '',
          currentStatus: isLoggedOut ? 'Déconnecté' : 'Disponible',
          totalTakenMs: 0,
          pauseCount: 0,
          dailyLimitMs: DAILY_LIMIT_MS,
          plannedMin: null,
          quotaSource: 'default',
          overtimeMs: 0,
          hasActivityToday: false,
          currentPauseType: '',
          currentUnixStart: 0,
          currentReqId: String(row.id || ''),
          isOnline,
          isLoggedOut,
        };
        registerAgent(ag);
      }

      if (isActive && !ag.currentPauseType) {
        ag.currentStatus = status;
        ag.currentPauseType = String(row.pauseType || '');
        if (status === 'EN COURS') ag.currentUnixStart = cleanUnix(row.startUnix);
        ag.currentReqId = String(row.id || '');
      }
      if (isToday) {
        ag.hasActivityToday = true;
        if (status === 'TERMINÉ' && (!vonageOverview || !vonageOverview.available)) {
          const unixStart = cleanUnix(row.startUnix);
          const unixEnd = cleanUnix(row.endUnix);
          const duration = unixStart > 0 && unixEnd > 0 ? Math.max(0, unixEnd - unixStart) : 0;
          ag.totalTakenMs += duration;
          ag.pauseCount += 1;
        }
      }
    }

    const result = [];
    for (const name of Object.keys(agents)) {
      const agent = agents[name];
      const isAvailableOnline = agent.currentStatus === 'Disponible' && agent.isOnline && !agent.isLoggedOut;
      const isSpecial = agent.currentStatus === 'EN ATTENTE' || agent.currentStatus === 'VALIDÉ' || agent.currentStatus === 'EN COURS';

      if (agent.hasActivityToday || isSpecial || isAvailableOnline) {
        const limitMs = Number(agent.dailyLimitMs) > 0 ? Number(agent.dailyLimitMs) : DAILY_LIMIT_MS;
        agent.dailyLimitMs = limitMs;
        agent.overtimeMs = Math.max(0, agent.totalTakenMs - limitMs);
        result.push(agent);
      }
    }
    return result;
  }

  async function getManagerData() {
    const data = store.data;
    await processExpiredPauses(data);
    const pending = [];
    const validated = [];
    const inProgress = [];
    let history = [];

    const now = nowFn();
    const todayStr = formatDate(new Date(now));
    const todayISO = todayAntananarivoISO(now);

    let vonageOverview = null;
    if (vonage) {
      try {
        vonageOverview = await vonage.getManagerTimelinesOverview(todayISO);
      } catch {}
    }

    const vonageSummaries = vonageOverview && vonageOverview.available && vonageOverview.agentSummaries
      ? [...new Set(vonageOverview.agentSummaries.values())]
      : [];
    const findDirectoryAgent = (name, canal) => {
      if (!directory) return null;
      const exact = directory.getAgentByName?.(name);
      if (exact) return exact;
      const agents = directory.listAgents?.() || [];
      const compact = normCompactName(name);
      const byCompact = agents.find((agent) => normCompactName(agent.name) === compact);
      if (byCompact) return byCompact;
      const tokens = String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 3);
      if (tokens.length < 2) return null;
      const candidates = agents.filter((agent) => {
        if (canal && agent.canal !== canal) return false;
        const agentTokens = String(agent.name || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .split(/[^a-z0-9]+/);
        return tokens.filter((token) => agentTokens.includes(token)).length >= 2;
      });
      return candidates.length === 1 ? candidates[0] : null;
    };
    const findVonageSummary = (row) => {
      const directoryRec = findDirectoryAgent(row.agentName, row.agentStatus);
      const keys = [row.agentName, directoryRec?.name, directoryRec?.login, directoryRec?.id]
        .map(normCompactName)
        .filter(Boolean);
      return vonageSummaries.find((rec) => {
        const recKeys = [rec.name, rec.rawName, rec.agentNumber, rec.agentId].map(normCompactName);
        return recKeys.some((key) => keys.includes(key))
          || (directoryRec?.id && String(rec.agentId || rec.agentNumber || '') === String(directoryRec.id));
      }) || null;
    };
    const hasLiveCoffeePause = (rec) => Boolean(
      rec?.live?.matched
      && !rec.live.isOptimistic
      && rec.live.isCoffeePause
      && !rec.live.isLoggedOut
    );

    // Reconcile local VALIDÉ / EN COURS rows against live Vonage presence so Manager & Agent stay aligned
    if (vonageOverview && vonageOverview.available && vonageOverview.agentSummaries) {
      let reconciledAny = false;
      const seenActiveAgent = new Set();
      for (let i = data.requests.length - 1; i >= 0; i--) {
        const row = data.requests[i];
        if (!row) continue;
        if (row.status !== 'VALIDÉ' && row.status !== 'EN COURS') continue;
        const ck = normCompactName(row.agentName);
        if (!ck || seenActiveAgent.has(ck)) continue;
        seenActiveAgent.add(ck);
        const rec = findVonageSummary(row);
        if (!rec) continue;
        const liveForSync = rec.live || (rec.isLoggedOut
          ? { matched: true, isOptimistic: false, isCoffeePause: false, isLoggedOut: true, startedAtMs: 0 }
          : null);
        if (liveForSync && reconcileRowWithVonage(row, liveForSync, now)) {
          reconciledAny = true;
        }
      }
      if (reconciledAny) store.save();
    }

    function getEventSortUnix(item) {
      const su = cleanUnix(item.startUnix);
      if (su > 0) return su;
      const vu = cleanUnix(item.validationUnix);
      if (vu > 0) return vu;
      const parsed = parseCustomDate(item.timestamp);
      if (parsed && !Number.isNaN(parsed.getTime())) return parsed.getTime();
      const m = String(item.id || '').match(/_(\d{10,13})/);
      if (m) return Number(m[1]);
      return 0;
    }

    for (let i = 0; i < data.requests.length; i++) {
      const row = data.requests[i];
      if (!row) continue;
      const unixStart = cleanUnix(row.startUnix);
      const unixEnd = cleanUnix(row.endUnix);
      const sortUnix = getEventSortUnix(row);
      const r = {
        id: String(row.id || ''),
        timestamp: String(row.timestamp || ''),
        agentName: String(row.agentName || ''),
        pauseType: String(row.pauseType || ''),
        status: String(row.status || ''),
        agentStatus: String(row.agentStatus || 'Chat'),
        expired: String(row.expirationStatus || '') === 'EXPIRÉ',
        warned: String(row.expirationStatus || '') === 'WARNED',
        validationUnix: cleanUnix(row.validationUnix),
        startUnix: unixStart > 0 ? unixStart : sortUnix,
        endUnix: unixEnd,
        startTxt: String(row.startTxt || ''),
        endTxt: String(row.endTxt || ''),
        durationMs: unixStart > 0 && unixEnd > 0 ? Math.max(0, unixEnd - unixStart) : 0,
      };
      if (r.status === 'EN ATTENTE') {
        if (!hasLiveCoffeePause(findVonageSummary(r))) pending.push(r);
      } else if (r.status === 'VALIDÉ') validated.push(r);
      else if (r.status === 'EN COURS') inProgress.push(r);
      if (r.status !== 'EN ATTENTE') history.push(r);
    }

    if (vonageOverview && vonageOverview.available && vonageOverview.agentSummaries) {
      for (const r of inProgress) {
        const rec = findVonageSummary(r);
        const live = rec?.live;
        if (!hasLiveCoffeePause(rec)) continue;
        r.liveVonage = true;
        const elapsedMs = Number(live.elapsedMs || 0);
        const startedMs = elapsedMs > 0 ? now - elapsedMs : Number(live.startedAtMs || 0);
        if (startedMs > 0 && startedMs <= now) {
          r.startUnix = startedMs;
          r.startTxt = formatDateTime(new Date(startedMs));
        }
      }
    }

    // Merge live Vonage Pause cafe agents into inProgress (without duplicating existing local EN COURS rows)
    if (vonageOverview && vonageOverview.available && vonageOverview.agentSummaries) {
      const seenInProgress = new Set();
      for (const r of inProgress) {
        seenInProgress.add(normCompactName(r.agentName));
        const rec = findVonageSummary(r);
        if (rec) seenInProgress.add(normCompactName(rec.name));
      }
      const validatedLiveAgents = new Set();
      for (const r of [...validated, ...inProgress]) {
        const rec = findVonageSummary(r);
        if (hasLiveCoffeePause(rec)) validatedLiveAgents.add(normCompactName(rec.name));
      }
      for (const rec of vonageSummaries) {
        if (!hasLiveCoffeePause(rec)) continue;
        const ck = normCompactName(rec.name);
        if (!ck || seenInProgress.has(ck)) continue;
        seenInProgress.add(ck);
        const liveElapsedMs = Number(rec.live.elapsedMs || 0);
        const startedMs = liveElapsedMs > 0 ? now - liveElapsedMs : Number(rec.live.startedAtMs || 0) || now;
        const startedTxt = formatDateTime(new Date(startedMs));
        inProgress.push({
          id: `LIVE_${rec.agentId || ck}`,
          timestamp: startedTxt,
          agentName: rec.name,
          pauseType: String(rec.live.presenceState || 'Pause cafe'),
          status: 'EN COURS',
          agentStatus: rec.canal || 'Chat',
          expired: false,
          warned: false,
          validationUnix: 0,
          startUnix: startedMs,
          endUnix: 0,
          startTxt: startedTxt,
          endTxt: '',
          durationMs: 0,
          source: 'vonage_live',
          liveVonage: true,
          withoutValidation: !validatedLiveAgents.has(ck),
        });
      }
    }

    if (vonageOverview && vonageOverview.available && Array.isArray(vonageOverview.timelineEvents)) {
      const tlEvs = vonageOverview.timelineEvents;
      const localNonCompleted = history.filter((h) => h.status !== 'TERMINÉ');
      history = [...tlEvs, ...localNonCompleted];
      history.sort((a, b) => getEventSortUnix(b) - getEventSortUnix(a));
    } else {
      history.sort((a, b) => getEventSortUnix(b) - getEventSortUnix(a));
    }

    const overview = await getManagerOverview(data, vonageOverview);
    // Attach LOT from directory to overview rows & build analytics
    if (directory) {
      for (const a of overview) {
        const dRec = directory.getAgentByName(a.name);
        if (dRec) {
          a.lot = dRec.lot;
          a.agentId = dRec.id;
          a.canal = dRec.canal;
        }
      }
    }

    // Active pauses split by channel (inProgress / agents currently on pause ONLY)
    const canalSplit = { chat: 0, mailPhone: 0 };
    for (const r of inProgress) {
      if (r.agentStatus === 'Chat') canalSplit.chat++;
      else canalSplit.mailPhone++;
    }

    const hourly = [];
    for (let h = 6; h <= 22; h++) {
      hourly.push({ hour: h, chat: 0, mailPhone: 0, total: 0 });
    }
    const typeSplit = { p3: 0, p5: 0, p10: 0, p15: 0, other: 0 };
    let totalTakenTodayMs = 0;
    let completedToday = 0;

    const bucketType = (durMin) => {
      if (durMin === 3) typeSplit.p3++;
      else if (durMin === 5) typeSplit.p5++;
      else if (durMin === 10) typeSplit.p10++;
      else if (durMin === 15) typeSplit.p15++;
      else typeSplit.other++;
    };

    const addHour = (tsStr, isChat) => {
      const parts = String(tsStr || '').split(' ');
      if (!parts[1]) return;
      const hh = parseInt(parts[1].split(':')[0], 10);
      const slot = hourly.find((x) => x.hour === hh);
      if (slot) {
        slot.total++;
        if (isChat) slot.chat++;
        else slot.mailPhone++;
      }
    };

    if (vonageOverview && vonageOverview.available && Array.isArray(vonageOverview.timelineEvents)) {
      const { start: dayS, end: dayE } = dayBoundsAntananarivo(todayISO);
      const localCompletedToday = [];
      for (const row of data.requests) {
        if (!row || row.status !== 'TERMINÉ') continue;
        const parts = String(row.timestamp || '').split(' ');
        if (parts[0] !== todayStr) continue;
        const su = cleanUnix(row.startUnix);
        const ck = normCompactName(row.agentName);
        if (ck && su > 0) {
          localCompletedToday.push({ ck, startUnix: su, pauseType: row.pauseType, used: false });
        }
      }

      for (const ev of vonageOverview.timelineEvents) {
        const s = cleanUnix(ev.startUnix);
        if (s < dayS || s >= dayE) continue;
        const dur = Math.max(0, Number(ev.durationMs) || 0);
        totalTakenTodayMs += dur;
        completedToday++;

        let durMin = parseDurationMinutes(ev.pauseType);
        if (durMin === 0 && s > 0) {
          const evCk = normCompactName(ev.agentName);
          let best = null;
          let bestDiff = 5 * 60 * 1000;
          for (const lr of localCompletedToday) {
            if (lr.used || lr.ck !== evCk) continue;
            const diff = Math.abs(lr.startUnix - s);
            if (diff <= bestDiff) {
              bestDiff = diff;
              best = lr;
            }
          }
          if (best) {
            best.used = true;
            durMin = parseDurationMinutes(best.pauseType);
          }
        }
        bucketType(durMin);
        addHour(ev.timestamp, ev.agentStatus === 'Chat');
      }
    } else {
      for (let i = 0; i < data.requests.length; i++) {
        const row = data.requests[i];
        if (!row) continue;
        const parts = String(row.timestamp || '').split(' ');
        if (parts[0] !== todayStr) continue;
        if (row.status !== 'TERMINÉ') continue;

        const s = cleanUnix(row.startUnix);
        const e = cleanUnix(row.endUnix);
        if (s > 0 && e > 0) totalTakenTodayMs += Math.max(0, e - s);
        completedToday++;

        bucketType(parseDurationMinutes(row.pauseType));
        addHour(row.timestamp, row.agentStatus === 'Chat');
      }
    }

    const registeredAgents = [];
    const vonagePresence = new Map();
    if (vonageOverview && vonageOverview.available && vonageOverview.agentSummaries) {
      for (const rec of new Set(vonageOverview.agentSummaries.values())) {
        const online = !rec.isLoggedOut && rec.isOnline !== false;
        for (const key of [rec.name, rec.rawName, rec.agentNumber, rec.agentId]) {
          const normalized = normCompactName(key);
          if (normalized) vonagePresence.set(normalized, online);
        }
      }
    }
    for (const [k, rec] of Object.entries(data.agents)) {
      if (!k.startsWith('id:') || !rec) continue;
      if (rec.pinHash) {
        const directoryRec = directory ? directory.getAgentById(rec.agentId || k.slice(3)) : null;
        const keys = [rec.name, rec.login, directoryRec?.name, directoryRec?.login, rec.agentId, directoryRec?.id]
          .map((key) => normCompactName(key))
          .filter(Boolean);
        let isOnline = store.isOnline(rec.name, now);
        if (vonageOverview && vonageOverview.available) {
          const vonageOnline = keys.map((key) => vonagePresence.get(key)).find((value) => value !== undefined);
          if (vonageOnline !== undefined) isOnline = vonageOnline;
        }
        registeredAgents.push({
          id: rec.agentId || k.slice(3),
          name: rec.name || '',
          lot: rec.lot || '',
          canal: rec.canal || 'Mail-Phone',
          isOnline,
        });
      }
    }
    registeredAgents.sort((a, b) => a.name.localeCompare(b.name, 'fr'));

    const overviewOnlineCount = overview.filter((a) => a.isOnline && !a.isLoggedOut).length;
    const effectiveOnlineCount = (vonageOverview && vonageOverview.available)
      ? overviewOnlineCount
      : Math.max(store.onlineCount(now), overviewOnlineCount);

    return {
      pending,
      validated,
      inProgress,
      history: history.slice(0, 50),
      overview,
      freezeState: getPauseFreezeState(),
      onlineCount: effectiveOnlineCount,
      serverNow: now,
      analytics: {
        hourly,
        canalSplit,
        typeSplit,
        totalTakenTodayMs,
        completedToday,
        avgDurationMs: completedToday > 0 ? Math.round(totalTakenTodayMs / completedToday) : 0,
        directoryTotal: directory ? directory.listAgents().length : 0,
        registeredCount: registeredAgents.length,
      },
      registeredAgents,
      error: null,
    };
  }

  async function getDashboardData() {
    const data = store.data;
    await processExpiredPauses(data);
    const dashboard = {
      pendingCount: 0,
      validatedNotTakenCount: 0,
      inProgressCount: 0,
      pendingAgents: [],
      inProgressAgents: [],
      validatedAgents: [],
      freezeState: getPauseFreezeState(),
      serverNow: nowFn(),
      error: null,
    };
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
        unixStart: cleanUnix(row.startUnix),
        validationUnix: cleanUnix(row.validationUnix),
      };
      if (r.status === 'EN ATTENTE') {
        dashboard.pendingCount++;
        dashboard.pendingAgents.push(r);
      } else if (r.status === 'VALIDÉ') {
        dashboard.validatedNotTakenCount++;
        dashboard.validatedAgents.push(r);
      } else if (r.status === 'EN COURS') {
        dashboard.inProgressCount++;
        dashboard.inProgressAgents.push(r);
      }
    }
    return dashboard;
  }

  async function getAllPendingRequests() {
    const data = store.data;
    await processExpiredPauses(data);
    const requests = [];
    for (let i = 0; i < data.requests.length; i++) {
      const row = data.requests[i];
      if (!row || String(row.status || '') !== 'EN ATTENTE') continue;
      requests.push({
        id: String(row.id || ''),
        timestamp: String(row.timestamp || ''),
        agentName: String(row.agentName || ''),
        pauseType: String(row.pauseType || ''),
        agentStatus: String(row.agentStatus || 'Chat'),
        expired: String(row.expirationStatus || '') === 'EXPIRÉ',
      });
    }
    return requests;
  }

  async function validatePauseRequest(requestId, pauseTypeArg = '', agentNameArg = '') {
    const data = store.data;
    await processExpiredPauses(data);

    const reqId = String(requestId || '').trim();
    const targetIndex = data.requests.findIndex((row) => row && String(row.id).trim() === reqId);
    if (!reqId || targetIndex === -1) {
      return { success: false, error: 'not_found', message: 'Demande introuvable.' };
    }

    const targetRow = data.requests[targetIndex];
    const duration = parseDurationMinutes(targetRow.pauseType || pauseTypeArg);
    const isShort = duration === 3 || duration === 5;
    const isChat = String(targetRow.agentStatus || '') === 'Chat';
    const isShortDuration = (row) => {
      const value = parseDurationMinutes(row.pauseType);
      return value === 3 || value === 5;
    };
    const personKey = (row) => normCompactName(row.agentName || '') || String(row.id || '');
    const oldestPending = (predicate) => {
      let oldest = null;
      let oldestTs = Infinity;
      for (const row of data.requests) {
        if (!row || row.status !== 'EN ATTENTE' || !predicate(row)) continue;
        const ts = parseCustomDate(row.timestamp);
        const tsTime = ts ? ts.getTime() : 0;
        if (tsTime > 0 && tsTime < oldestTs) {
          oldestTs = tsTime;
          oldest = row;
        }
      }
      return oldest;
    };

    let validatedRow = targetRow;
    if (isChat) {
      const chatRows = data.requests.filter((row) => row && String(row.agentStatus || '') === 'Chat');
      const chatEnCours = chatRows.filter((row) => row.status === 'EN COURS');
      const chatActive = chatRows.filter((row) => row.status === 'EN COURS' || row.status === 'VALIDÉ');
      const chat3Active = chatActive.filter((row) => parseDurationMinutes(row.pauseType) === 3);
      const chatNon3Active = chatActive.filter((row) => parseDurationMinutes(row.pauseType) !== 3);
      if (chatEnCours.length >= 2) {
        return {
          success: false,
          error: 'chat_two_in_progress',
          message: 'Impossible de valider : deux pauses Chat sont déjà EN COURS. Termine une pause avant une nouvelle validation.',
        };
      }
      if (duration === 3) {
        if (targetRow.status !== 'EN ATTENTE') {
          return { success: false, error: 'not_pending', message: 'Cette demande n’est plus en attente.' };
        }
        if (chat3Active.length > 0) {
          return {
            success: false,
            error: 'chat_short_already_active',
            message: 'Impossible de valider cette pause de 3 minutes : une pause de 3 minutes Chat est déjà validée ou en cours.',
          };
        }
        if (chatNon3Active.length > 1) {
          return {
            success: false,
            error: 'chat_non3_limit',
            message: 'Impossible de valider cette pause de 3 minutes : une seule pause non-3 Chat est autorisée avec elle.',
          };
        }
      } else {
        if (chatActive.length > 0) {
          return {
            success: false,
            error: 'pause_active',
            message: 'Impossible de valider cette pause Chat : une pause est déjà validée ou en cours. Une seule pause à la fois, sauf l’exception pause de 3 minutes.',
          };
        }
        validatedRow = oldestPending((row) => String(row.agentStatus || '') === 'Chat' && parseDurationMinutes(row.pauseType) !== 3);
        if (!validatedRow) {
          return { success: false, error: 'no_pending_non5', message: 'Aucune demande Chat non-3 en attente.' };
        }
      }
    } else if (isShort) {
      if (targetRow.status !== 'EN ATTENTE') {
        return { success: false, error: 'not_pending', message: 'Cette demande n’est plus en attente.' };
      }
      const shortEnCours = data.requests.filter((row) => row && row.status === 'EN COURS' && isShortDuration(row));
      const shortValide = data.requests.filter((row) => row && row.status === 'VALIDÉ' && isShortDuration(row));
      if (shortEnCours.length > 0) {
        return {
          success: false,
          error: duration === 5 ? 'pause5_in_progress' : 'pause_short_in_progress',
          message: `Impossible de valider cette pause : ${shortEnCours[0].agentName || 'un agent'} a déjà une pause de 3 ou 5 minutes EN COURS.`,
        };
      }
      if (shortValide.length >= 2) {
        return {
          success: false,
          error: duration === 5 ? 'too_many_pause5_validated' : 'too_many_short_validated',
          message: `Impossible de valider cette pause : deux pauses de 3 ou 5 minutes sont déjà validées (${shortValide.map((row) => row.agentName).join(', ')}).`,
        };
      }
    } else {
      const activePeople = new Set();
      let anyEnCours = 0;
      let anyValide = 0;
      for (const row of data.requests) {
        if (!row) continue;
        if (row.status === 'EN COURS') anyEnCours++;
        if (row.status === 'VALIDÉ') anyValide++;
        if (row.status === 'EN COURS' || row.status === 'VALIDÉ') activePeople.add(personKey(row));
      }
      if (activePeople.size >= 3) {
        return {
          success: false,
          error: 'pause_active',
          anyEnCours,
          anyValide,
          message: 'Impossible de valider cette pause : trois personnes ou plus ont déjà une pause EN COURS ou VALIDÉE.',
        };
      }
      validatedRow = oldestPending((row) => !isShortDuration(row));
      if (!validatedRow) {
        return { success: false, error: 'no_pending_non5', message: 'Aucune demande de pause non-3 et non-5 en attente.' };
      }
    }

    validatedRow.status = 'VALIDÉ';
    validatedRow.validationUnix = String(nowFn());
    validatedRow.expirationStatus = '';
    store.save();

    const confirmationMessage = `✅ *VALIDÉ :* ${validatedRow.pauseType} pour ${validatedRow.agentName}. Vous pouvez déclencher votre départ.`;
    try {
      await chat.postMessage(confirmationMessage, validatedRow.threadName ? { threadName: validatedRow.threadName, replyInThread: true } : {});
    } catch {}

    return {
      success: true,
      validatedId: validatedRow.id,
      pauseType: validatedRow.pauseType,
      agentName: validatedRow.agentName || agentNameArg,
      fifoRedirected: validatedRow.id !== targetRow.id,
    };
  }

  async function undoValidation(requestId) {
    const data = store.data;
    const row = findRowById(data, requestId);
    if (!row || row.status !== 'VALIDÉ') {
      return { success: false, error: 'invalid_state', message: 'Impossible de dévalider cette pause.' };
    }
    row.status = 'EN ATTENTE';
    row.validationUnix = '';
    row.expirationStatus = '';
    store.save();
    return { success: true };
  }

  async function forceEndPause(requestId) {
    const data = store.data;
    const row = findRowById(data, requestId);
    if (!row || row.status !== 'EN COURS') {
      return { success: false, error: 'invalid_state', message: 'Cette pause n’est pas en cours.' };
    }
    const unixEndTime = nowFn();
    row.status = 'TERMINÉ';
    row.endTxt = formatDateTime(new Date(unixEndTime));
    row.endUnix = String(unixEndTime);
    store.save();
    return { success: true };
  }

  async function deletePauseRequest(requestId) {
    const data = store.data;
    const target = String(requestId || '').trim();
    for (let i = data.requests.length - 1; i >= 0; i--) {
      const row = data.requests[i];
      if (String(row?.id || '').trim() === target) {
        await chat.deleteMessage(row.messageName ? String(row.messageName) : '');
        data.requests.splice(i, 1);
        store.save();
        return { success: true };
      }
    }
    return { success: false, error: 'not_found', message: 'Demande introuvable.' };
  }

  return {
    getAuthStatus,
    setupManagerPin,
    loginManager,
    changeManagerPin,
    createWfmSession,
    verifySession,
    logoutManager,
    listDirectory,
    setupAgentPin,
    loginAgent,
    changeAgentPin,
    resetAgentPin,
    verifyAgentSession,
    logoutAgent,
    getCanalForEmail,
    getPauseFreezeState,
    setAgentStatus,
    processExpiredPauses,
    requestPause,
    startPause,
    endPause,
    cancelPause,
    getAgentRequests,
    syncAgentWithVonage,
    enrichAgentWithVonage,
    togglePauseFreeze,
    getManagerOverview,
    getManagerData,
    getDashboardData,
    getAllPendingRequests,
    validatePauseRequest,
    undoValidation,
    forceEndPause,
    deletePauseRequest,
  };
}
