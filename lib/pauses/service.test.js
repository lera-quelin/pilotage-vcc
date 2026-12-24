import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from './store.js';
import { createPauseService, DAILY_LIMIT_MS } from './service.js';
import { formatDateTime } from './util.js';
import { createDirectory, canalFromLot } from './directory.js';
import {
  AUDIT_COFFEE_BAR,
  DEFAULT_PAUSE_CAFE_PRESENCE_ID,
  DEFAULT_READY_PRESENCE_ID,
  DEFAULT_CHAT_PRESENCE_ID,
  computeGrantedPauseMs,
  parseVonageDurationMs,
  todayAntananarivoISO,
  createVonageBridge,
} from './vonage.js';

function makeEnv(startMs = Date.parse('2026-06-15T09:00:00Z')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-test-'));
  let now = startMs;
  const messages = [];
  const store = createStore(dir);
  const chat = {
    isConfigured: () => false,
    postMessage: async (text, opts = {}) => {
      messages.push({ text, opts });
      return { thread: `spaces/test/messages/t${messages.length}`, name: `spaces/test/messages/m${messages.length}` };
    },
    deleteMessage: async () => {},
  };
  const svc = createPauseService({ store, chat, nowFn: () => now, envPin: '' });
  return {
    dir,
    store,
    svc,
    messages,
    advanceMin: (m) => { now += m * 60 * 1000; },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function useMailPhone(env) {
  for (const row of env.store.data.requests) row.agentStatus = 'Mail-Phone';
}

test('PIN setup, login, change-pin, logout, and env override', () => {
  const env = makeEnv();
  try {
    assert.equal(env.svc.getAuthStatus().configured, false);
    assert.equal(env.svc.getAuthStatus().source, 'none');

    // Too short rejected
    const bad = env.svc.setupManagerPin('123');
    assert.equal(bad.success, false);
    assert.equal(bad.error, 'invalid_pin_length');

    // First-run setup succeeds & issues token
    const setup = env.svc.setupManagerPin('StrongPin99!');
    assert.equal(setup.success, true);
    assert.ok(setup.token);
    assert.equal(env.svc.verifySession(setup.token), true);
    assert.equal(env.svc.getAuthStatus(setup.token).authenticated, true);

    // Second setup refused
    assert.equal(env.svc.setupManagerPin('AnotherPin99!').success, false);

    // Wrong login refused
    assert.equal(env.svc.loginManager('WrongPin').success, false);

    // Right login succeeds
    const login = env.svc.loginManager('StrongPin99!', { email: 'lead.ops@auchan.fr' });
    assert.equal(login.success, true);
    assert.equal(env.store.data.agents['lead.ops@auchan.fr'].canal, 'Manager');

    // Change PIN
    assert.equal(env.svc.changeManagerPin('WrongOld', 'NewPin88!').success, false);
    assert.equal(env.svc.changeManagerPin('StrongPin99!', 'NewPin88!').success, true);
    assert.equal(env.svc.loginManager('StrongPin99!').success, false);
    assert.equal(env.svc.loginManager('NewPin88!').success, true);

    // Logout invalidates token
    env.svc.logoutManager(setup.token);
    assert.equal(env.svc.verifySession(setup.token), false);
  } finally {
    env.cleanup();
  }
});

test('Auto-validation 3/5 min with global short-pause limits and 1h cooldown', async () => {
  const env = makeEnv();
  try {
    const r1 = await env.svc.requestPause('Pause 5 min', { email: 'alice.dupont@auchan.fr' });
    const r2 = await env.svc.requestPause('Pause 5 min', { email: 'bob.martin@auchan.fr' });
    const r3 = await env.svc.requestPause('Pause 5 min', { email: 'carla.zen@auchan.fr' });
    assert.equal(r1.autoValidated, true);
    assert.equal(r2.autoValidated, true);
    assert.equal(r3.autoValidated, true);

    const r4 = await env.svc.requestPause('Pause 5 min', { email: 'dave.martin@auchan.fr' });
    assert.equal(r4.autoValidated, false);
    assert.equal(r4.status, 'EN ATTENTE');
    useMailPhone(env);
    const blockedManager = await env.svc.validatePauseRequest(r4.id);
    assert.equal(blockedManager.success, false);
    assert.equal(blockedManager.error, 'too_many_pause5_validated');

    const started = await env.svc.startPause(r1.id, { email: 'alice.dupont@auchan.fr' });
    assert.equal(started.success, true);
    const blockedByActive = await env.svc.requestPause('Pause 3 min', { email: 'eve.dupont@auchan.fr' });
    assert.equal(blockedByActive.autoValidated, false);
    assert.equal(blockedByActive.status, 'EN ATTENTE');

    env.advanceMin(6);
    const ended = await env.svc.endPause(r1.id, { email: 'alice.dupont@auchan.fr' });
    assert.equal(ended.success, true);
    assert.equal(ended.durationMs, 6 * 60 * 1000);
    const cooldown = await env.svc.requestPause('Pause 3 min', { email: 'alice.dupont@auchan.fr' });
    assert.equal(cooldown.autoValidated, false);

    env.advanceMin(61);
    const later = await env.svc.requestPause('Pause 3 min', { email: 'alice.dupont@auchan.fr' });
    assert.equal(later.autoValidated, true);
  } finally {
    env.cleanup();
  }
});

test('Non-short FIFO rule allows two active people and blocks the fourth', async () => {
  const env = makeEnv();
  try {
    const older = await env.svc.requestPause('Pause 10 min', { email: 'first.agent@auchan.fr' });
    env.advanceMin(2);
    const newer = await env.svc.requestPause('Pause 15 min', { email: 'second.agent@auchan.fr' });
    assert.equal(older.status, 'EN ATTENTE');
    assert.equal(newer.status, 'EN ATTENTE');

    useMailPhone(env);
    const firstValidation = await env.svc.validatePauseRequest(newer.id);
    assert.equal(firstValidation.success, true);
    assert.equal(firstValidation.validatedId, older.id);
    assert.equal(firstValidation.fifoRedirected, true);

    const third = await env.svc.requestPause('Pause 20 min', { email: 'third.agent@auchan.fr' });
    useMailPhone(env);
    const secondValidation = await env.svc.validatePauseRequest(newer.id);
    assert.equal(secondValidation.success, true);
    assert.equal(secondValidation.validatedId, newer.id);

    const fourth = await env.svc.requestPause('Pause 25 min', { email: 'fourth.agent@auchan.fr' });
    useMailPhone(env);
    const thirdValidation = await env.svc.validatePauseRequest(fourth.id);
    assert.equal(thirdValidation.success, true);
    assert.equal(thirdValidation.validatedId, third.id);

    const fifth = await env.svc.requestPause('Pause 30 min', { email: 'fifth.agent@auchan.fr' });
    useMailPhone(env);
    const blocked = await env.svc.validatePauseRequest(fifth.id);
    assert.equal(blocked.success, false);
    assert.equal(blocked.error, 'pause_active');

    const undo = await env.svc.undoValidation(older.id);
    assert.equal(undo.success, true);
  } finally {
    env.cleanup();
  }
});

test('Canal freeze blocks new requests for frozen canal only without blocking validation', async () => {
  const env = makeEnv();
  try {
    await env.svc.setAgentStatus('Chat', { email: 'chat.user@auchan.fr' });
    await env.svc.setAgentStatus('Mail-Phone', { email: 'mail.user@auchan.fr' });

    const queuedChat = await env.svc.requestPause('Pause 10 min', { email: 'chat.user@auchan.fr' });
    assert.equal(queuedChat.success, true);

    // Freeze Chat
    const fz = await env.svc.togglePauseFreeze('Chat');
    assert.equal(fz.frozen, true);

    // New Chat request blocked
    const blocked = await env.svc.requestPause('Pause 3 min', { email: 'chat.user@auchan.fr' });
    assert.equal(blocked.success, false);
    assert.equal(blocked.error, 'frozen');

    // Mail-Phone unaffected
    const allowedMail = await env.svc.requestPause('Pause 3 min', { email: 'mail.user@auchan.fr' });
    assert.equal(allowedMail.success, true);
    await env.svc.cancelPause(allowedMail.id, { email: 'mail.user@auchan.fr' });

    // Queued Chat pause still validable
    const val = await env.svc.validatePauseRequest(queuedChat.id);
    assert.equal(val.success, true);
  } finally {
    env.cleanup();
  }
});

test('Expiration warns at 60 min and expires back to EN ATTENTE at 65 min', async () => {
  const env = makeEnv();
  try {
    const req = await env.svc.requestPause('Pause 3 min', { email: 'slow.agent@auchan.fr' });
    assert.equal(req.status, 'VALIDÉ');

    env.advanceMin(61);
    const me1 = await env.svc.getAgentRequests({ email: 'slow.agent@auchan.fr' });
    assert.equal(me1.activePause.status, 'VALIDÉ');
    assert.equal(me1.activePause.warned, true);

    env.advanceMin(5);
    const me2 = await env.svc.getAgentRequests({ email: 'slow.agent@auchan.fr' });
    assert.equal(me2.activePause.status, 'EN ATTENTE');
    assert.equal(me2.activePause.expired, true);

    // Cannot start expired pause
    const st = await env.svc.startPause(req.id, { email: 'slow.agent@auchan.fr' });
    assert.equal(st.success, false);
    assert.equal(st.error, 'expired');
  } finally {
    env.cleanup();
  }
});

test('Ownership guard, forceEnd, overtime (>30 min), and delete', async () => {
  const env = makeEnv();
  try {
    const r = await env.svc.requestPause('Pause 15 min', { email: 'owner.agent@auchan.fr' });
    await env.svc.validatePauseRequest(r.id);

    // Another agent cannot start/cancel owner's pause
    const badStart = await env.svc.startPause(r.id, { email: 'other.agent@auchan.fr' });
    assert.equal(badStart.success, false);
    assert.equal(badStart.error, 'forbidden');

    await env.svc.startPause(r.id, { email: 'owner.agent@auchan.fr' });
    env.advanceMin(35);
    const fe = await env.svc.forceEndPause(r.id);
    assert.equal(fe.success, true);

    const mgr = await env.svc.getManagerData();
    const ov = mgr.overview.find((a) => a.name === 'OWNER AGENT');
    assert.ok(ov);
    assert.equal(ov.totalTakenMs, 35 * 60 * 1000);
    assert.equal(ov.overtimeMs, 35 * 60 * 1000 - DAILY_LIMIT_MS);

    const del = await env.svc.deletePauseRequest(r.id);
    assert.equal(del.success, true);
    assert.equal(env.store.data.requests.length, 0);
  } finally {
    env.cleanup();
  }
});

test('Directory loads existing agents with LOT 4 -> Chat and others -> Mail-Phone', () => {
  assert.equal(canalFromLot('LOT 4'), 'Chat');
  assert.equal(canalFromLot('lot 4 - web'), 'Chat');
  assert.equal(canalFromLot('LOT 1'), 'Mail-Phone');
  assert.equal(canalFromLot('LOT 1 & LOT 2'), 'Mail-Phone');
  assert.equal(canalFromLot('LOT 3 - Acte'), 'Mail-Phone');
  assert.equal(canalFromLot('LOT UNIQUE'), 'Mail-Phone');
  assert.equal(canalFromLot('HELPER'), 'Mail-Phone');

  const dir = createDirectory(path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js'));
  const all = dir.load();
  assert.equal(all.length, 105);
  const chatAgents = all.filter((a) => a.canal === 'Chat');
  const mailAgents = all.filter((a) => a.canal === 'Mail-Phone');
  assert.equal(chatAgents.length, 14);
  assert.equal(mailAgents.length, 91);
  assert.ok(chatAgents.every((a) => /^LOT\s*4\b/i.test(a.lot)));
  assert.ok(mailAgents.every((a) => !/^LOT\s*4\b/i.test(a.lot)));
});

test('5-digit agent PIN setup, login, change, manager reset, ctx.agent ownership & analytics', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-dir-test-'));
  let now = Date.parse('2026-06-15T10:15:00Z');
  try {
    const store = createStore(dirPath);
    const directory = createDirectory(path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js'));
    directory.load();
    const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };
    const svc = createPauseService({ store, chat, directory, nowFn: () => now, envPin: '' });

    const dirList = svc.listDirectory();
    const chatAgent = dirList.find((a) => a.canal === 'Chat');
    const mailAgent = dirList.find((a) => a.canal === 'Mail-Phone');
    assert.ok(chatAgent && mailAgent);
    assert.equal(chatAgent.hasPin, false);
    assert.equal('pinHash' in chatAgent, false);
    assert.ok('workId' in chatAgent);

    // Reject non-5-digit PINs
    assert.equal(svc.setupAgentPin(chatAgent.id, '1234').error, 'invalid_pin_format');
    assert.equal(svc.setupAgentPin(chatAgent.id, '123456').error, 'invalid_pin_format');
    assert.equal(svc.setupAgentPin(chatAgent.id, 'abcde').error, 'invalid_pin_format');

    // First-time setup issues session token with real name, lot, canal
    const sChat = svc.setupAgentPin(chatAgent.id, '48291');
    assert.equal(sChat.success, true);
    assert.ok(sChat.token);
    assert.equal(sChat.agent.name, chatAgent.name);
    assert.equal(sChat.agent.lot, chatAgent.lot);
    assert.equal(sChat.agent.canal, 'Chat');

    // Duplicate setup blocked
    assert.equal(svc.setupAgentPin(chatAgent.id, '11111').success, false);

    // Login wrong vs right
    assert.equal(svc.loginAgent(chatAgent.id, '99999').success, false);
    const lChat = svc.loginAgent(chatAgent.id, '48291');
    assert.equal(lChat.success, true);
    const sessionChat = svc.verifyAgentSession(lChat.token);
    assert.ok(sessionChat);
    assert.equal(sessionChat.canal, 'Chat');

    // Setup second agent (Mail-Phone)
    const sMail = svc.setupAgentPin(mailAgent.id, '73052');
    assert.equal(sMail.success, true);
    const sessionMail = svc.verifyAgentSession(sMail.token);
    assert.equal(sessionMail.canal, 'Mail-Phone');

    // Request pauses using verified agent sessions
    const rChat = await svc.requestPause('Pause 3 min', { agent: sessionChat });
    assert.equal(rChat.success, true);
    assert.equal(rChat.autoValidated, true);

    // Mail agent cannot start Chat agent's pause
    const crossStart = await svc.startPause(rChat.id, { agent: sessionMail });
    assert.equal(crossStart.success, false);
    assert.equal(crossStart.error, 'forbidden');

    const me = await svc.getAgentRequests({ agent: sessionChat });
    assert.equal(me.agentName, chatAgent.name);
    assert.equal(me.lot, chatAgent.lot);
    assert.equal(me.agentStatus, 'Chat');

    // While rChat is only VALIDÉ (not yet EN COURS), canalSplit tracks active inProgress pauses strictly (0)
    const mgrValidatedOnly = await svc.getManagerData();
    assert.equal(mgrValidatedOnly.validated.length, 1);
    assert.equal(mgrValidatedOnly.analytics.canalSplit.chat, 0);
    assert.equal(mgrValidatedOnly.analytics.canalSplit.mailPhone, 0);

    await svc.startPause(rChat.id, { agent: sessionChat });
    // While rChat is active (EN COURS), canalSplit tracks active pauses strictly (1)
    const mgrActive = await svc.getManagerData();
    assert.equal(mgrActive.analytics.canalSplit.chat, 1);
    assert.equal(mgrActive.analytics.canalSplit.mailPhone, 0);

    now += 4 * 60 * 1000;
    await svc.endPause(rChat.id, { agent: sessionChat });

    // Manager data includes analytics & registeredAgents (no pinHash!)
    const mgr = await svc.getManagerData();
    assert.equal(mgr.registeredAgents.length, 2);
    assert.ok(mgr.registeredAgents.every((a) => !('pinHash' in a)));
    assert.equal(mgr.analytics.directoryTotal, 105);
    assert.equal(mgr.analytics.registeredCount, 2);
    assert.equal(mgr.analytics.completedToday, 1);
    assert.equal(mgr.analytics.canalSplit.chat, 0);
    assert.equal(mgr.analytics.canalSplit.mailPhone, 0);
    assert.equal(mgr.analytics.typeSplit.p3, 1);
    assert.equal(mgr.analytics.totalTakenTodayMs, 4 * 60 * 1000);
    assert.equal(mgr.analytics.avgDurationMs, 4 * 60 * 1000);
    assert.equal(mgr.analytics.hourly.length, 17); // 06h..22h

    // Change agent PIN
    assert.equal(svc.changeAgentPin(chatAgent.id, '00000', '55555').success, false);
    assert.equal(svc.changeAgentPin(chatAgent.id, '48291', '55555').success, true);
    assert.equal(svc.loginAgent(chatAgent.id, '48291').success, false);
    assert.equal(svc.loginAgent(chatAgent.id, '55555').success, true);

    // Manager reset clears PIN and revokes active sessions
    const rst = svc.resetAgentPin(chatAgent.id);
    assert.equal(rst.success, true);
    assert.equal(svc.verifyAgentSession(lChat.token), null);
    assert.equal(svc.listDirectory().find((a) => a.id === chatAgent.id).hasPin, false);
    assert.equal(svc.setupAgentPin(chatAgent.id, '24680').success, true);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});

test('Persistent sessions survive store reload, preserve canal toggles, and enforce role isolation', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-persist-test-'));
  let now = Date.parse('2026-06-15T11:00:00Z');
  const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };
  const directory = createDirectory(path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js'));
  directory.load();

  try {
    const store1 = createStore(dirPath);
    const svc1 = createPauseService({ store: store1, chat, directory, nowFn: () => now, envPin: '' });

    // Setup Manager PIN and WFM session
    const mgrSetup = svc1.setupManagerPin('MgrSecret12');
    assert.equal(mgrSetup.success, true);
    const wfmToken = svc1.createWfmSession();
    assert.ok(wfmToken);

    // Setup Agent 5-digit PIN & override canal
    const mailAgent = svc1.listDirectory().find((a) => a.canal === 'Mail-Phone');
    assert.ok(mailAgent);
    const agSetup = svc1.setupAgentPin(mailAgent.id, '13579');
    assert.equal(agSetup.success, true);

    const agSessionBefore = svc1.verifyAgentSession(agSetup.token);
    await svc1.setAgentStatus('Chat', { agent: agSessionBefore });

    // Role isolation before restart
    assert.equal(svc1.verifySession(agSetup.token), false);
    assert.equal(svc1.verifyAgentSession(mgrSetup.token), null);
    assert.equal(svc1.verifyAgentSession(wfmToken), null);

    // Simulate server restart / new store & service instances reading disk
    const store2 = createStore(dirPath);
    store2.load();
    const svc2 = createPauseService({ store: store2, chat, directory, nowFn: () => now, envPin: '' });

    assert.equal(svc2.verifySession(mgrSetup.token), true);
    assert.equal(svc2.verifySession(wfmToken), true);
    assert.equal(svc2.verifySession(agSetup.token), false);

    const agRestored = svc2.verifyAgentSession(agSetup.token);
    assert.ok(agRestored);
    assert.equal(agRestored.agentId, mailAgent.id);
    assert.equal(agRestored.canal, 'Chat');

    // Logout removes session from disk too
    svc2.logoutAgent(agSetup.token);
    const store3 = createStore(dirPath);
    store3.load();
    const svc3 = createPauseService({ store: store3, chat, directory, nowFn: () => now, envPin: '' });
    assert.equal(svc3.verifyAgentSession(agSetup.token), null);

    // Advancing past 24h expires persisted manager/WFM sessions
    now += 25 * 60 * 60 * 1000;
    assert.equal(svc3.verifySession(mgrSetup.token), false);
    assert.equal(svc3.verifySession(wfmToken), false);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});

test('Vonage quota barème (AUDIT_COFFEE_BAR) and duration parsing', () => {
  assert.equal(AUDIT_COFFEE_BAR[4], 20);
  assert.equal(AUDIT_COFFEE_BAR[8], 30);
  assert.equal(AUDIT_COFFEE_BAR[10], 40);
  assert.equal(AUDIT_COFFEE_BAR[12], 50);

  assert.equal(computeGrantedPauseMs(240), 20 * 60 * 1000);   // 4h -> 20 min
  assert.equal(computeGrantedPauseMs(480), 30 * 60 * 1000);   // 8h -> 30 min
  assert.equal(computeGrantedPauseMs(600), 40 * 60 * 1000);   // 10h -> 40 min
  assert.equal(computeGrantedPauseMs(780), 50 * 60 * 1000);   // >12h -> capped 50 min
  assert.equal(computeGrantedPauseMs(30), DAILY_LIMIT_MS);    // <60m -> fallback 30 min
  assert.equal(computeGrantedPauseMs(null), DAILY_LIMIT_MS);  // missing -> fallback

  assert.equal(parseVonageDurationMs('1h 12m'), (3600 + 720) * 1000);
  assert.equal(parseVonageDurationMs('4m 30s'), 270 * 1000);
  assert.equal(parseVonageDurationMs('42s'), 42 * 1000);
  assert.equal(parseVonageDurationMs('00:05:15'), (5 * 60 + 15) * 1000);
  assert.equal(parseVonageDurationMs(''), 0);
});

test('Vonage bridge matches agents, aggregates Timelines + live countdown, and dispatches release + Pause cafe', async () => {
  const nowMs = Date.parse('2026-06-15T10:00:00Z'); // 13:00 Antananarivo
  const todayISO = todayAntananarivoISO(nowMs);
  const mockDirectory = {
    listAgents: () => [
      { id: '1001', name: 'ALICE DUPONT', lot: 'LOT 4', canal: 'Chat', login: 'WEB_PST12_1001' },
      { id: '1002', name: 'JEAN UNIQUE', lot: 'LOT 1', canal: 'Mail-Phone', login: '' },
      { id: '1003', name: 'MARC A', lot: 'LOT 2', canal: 'Mail-Phone', login: '' },
      { id: '1004', name: 'MARC B', lot: 'LOT 2', canal: 'Mail-Phone', login: '' },
    ],
  };

  const presenceCalls = [];
  let defsMode = 'populated';
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/state')) {
      return new Response(JSON.stringify({
        last_agent_scrape: Math.floor(nowMs / 1000),
        presence_defs: defsMode === 'populated'
          ? [{ presenceId: 'PRES_READY', description: 'Ready' }, { presenceId: 'PRES_CAFE', description: 'Pause cafe' }]
          : [],
        agents: [
          {
            uuid: 'uuid-1001',
            agentNumber: '1001',
            name: 'ALICE WEB_PST12_1001',
            agentState: 'Away',
            agentStateDuration: '3m 00s',
            presenceState: 'Pause cafe',
            presenceCategory: 'Away',
            presenceStateDuration: '3m 00s',
            presenceUpdated: new Date(nowMs - 60000).toISOString(),
          },
          {
            uuid: 'uuid-1002',
            agentNumber: '',
            name: 'JEAN',
            agentState: 'Ready',
            presenceState: 'Ready',
            presenceCategory: 'Ready',
            presenceStateDuration: '10m',
          },
          {
            uuid: 'uuid-1003',
            agentNumber: '',
            name: 'MARC',
            agentState: 'Ready',
            presenceState: 'Ready',
            presenceCategory: 'Ready',
          },
        ],
      }), { status: 200 });
    }
    if (u.includes('/timelines?')) {
      return new Response(JSON.stringify({
        agents: [
          {
            agentId: '1001',
            name: 'ALICE',
            timeline: [
              { s: '2026-06-15T06:00:00Z', d: 5 * 60000, l: 'Pause cafe', p: true, w: false, lo: false },
              { s: '2026-06-15T07:00:00Z', d: 30 * 60000, l: 'Lunch / Dejeuner', p: true, w: false, lo: false },
              { s: '2026-06-15T08:00:00Z', d: 15 * 60000, l: 'Réunion équipe', p: true, w: false, lo: false },
              { s: '2026-06-15T08:30:00Z', d: 10 * 60000, l: 'Logged Out', p: true, w: false, lo: true },
              // Open segment overlapping live Pause cafe (should not double count!)
              { s: new Date(nowMs - 180000).toISOString(), d: 120000, l: 'Pause cafe', p: true, w: false, lo: false },
            ],
          },
        ],
      }), { status: 200 });
    }
    if (u.includes('/api/effisciency/compute?')) {
      return new Response(JSON.stringify({
        series: [{
          date: todayISO,
          rows: [
            { nice: '1001', name: 'ALICE DUPONT', planned: true, plannedMs: 600 * 60000 }, // 10h -> 40 min
            { nice: '1002', name: 'JEAN UNIQUE', planned: true, plannedMs: 240 * 60000 },  // 4h -> 20 min
          ],
        }],
      }), { status: 200 });
    }
    if (u.endsWith('/api/presence')) {
      const body = JSON.parse(init.body || '{}');
      presenceCalls.push(body);
      return new Response(JSON.stringify({ ok: true, id: `cmd_${presenceCalls.length}` }), { status: 200 });
    }
    if (u.includes('/action_batch/result?')) {
      const last = presenceCalls[presenceCalls.length - 1] || {};
      return new Response(JSON.stringify({
        status: 'done',
        result: {
          ok: true,
          description: last.description || last.presenceName || 'Pause cafe',
          released: { attempted: last.release ? 1 : 0, released: last.release ? 1 : 0, ok: true },
        },
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const bridge = createVonageBridge({
    workerOrigin: 'https://worker.example.test',
    directory: mockDirectory,
    fetchImpl,
    nowFn: () => nowMs,
    stateCacheMs: 0,
    timelinesCacheMs: 0,
    effCacheMs: 0,
  });

  // 1. Summary for Alice: 5 min prior Pause cafe + 3 min live (not double-counted with 2m segment) = 8 min; 10h planned = 40 min granted
  const aliceSummary = await bridge.getAgentVonageSummary({ agentId: '1001', name: 'ALICE DUPONT', login: 'WEB_PST12_1001' });
  assert.equal(aliceSummary.available, true);
  assert.equal(aliceSummary.liveState.isCoffeePause, true);
  assert.equal(aliceSummary.liveState.startedAtMs, nowMs - 180000);
  assert.equal(aliceSummary.liveState.elapsedMs, 180000);
  assert.equal(aliceSummary.granted.grantedMs, 40 * 60 * 1000);
  assert.equal(aliceSummary.granted.plannedMin, 600);
  assert.equal(aliceSummary.timeline.matched, true);
  assert.equal(aliceSummary.timeline.takenMs, (5 + 3) * 60 * 1000);

  // 2. Unique firstname fallback matches JEAN UNIQUE; ambiguous firstname MARC must NOT match MARC A
  const jeanSummary = await bridge.getAgentVonageSummary({ agentId: '1002', name: 'JEAN UNIQUE', login: '' });
  assert.equal(jeanSummary.liveState.matched, true);
  assert.equal(jeanSummary.granted.grantedMs, 20 * 60 * 1000);

  const marcASummary = await bridge.getAgentVonageSummary({ agentId: '1003', name: 'MARC A', login: '' });
  assert.equal(marcASummary.liveState.matched, false);

  // 3. triggerStartPausePresence with populated presence_defs -> clean PRES_CAFE + release: true
  const sync1 = await bridge.triggerStartPausePresence({ agentId: '1001', name: 'ALICE DUPONT', login: 'WEB_PST12_1001' });
  assert.equal(sync1.ok, true);
  assert.equal(sync1.synced, true);
  assert.equal(presenceCalls[0].release, true);
  assert.equal(presenceCalls[0].presenceId, 'PRES_CAFE');
  assert.equal(presenceCalls[0].presenceName, 'Pause cafe');
  assert.equal(presenceCalls[0].agentNumber, '1001');

  // 4. Subsequent partial tick (empty presence_defs) reuses cached PRES_CAFE cleanly
  defsMode = 'empty';
  const sync2 = await bridge.triggerStartPausePresence({ agentId: '1001', name: 'ALICE DUPONT', login: 'WEB_PST12_1001' });
  assert.equal(sync2.ok, true);
  assert.equal(presenceCalls[1].release, true);
  assert.equal(presenceCalls[1].presenceId, 'PRES_CAFE');
  assert.equal(presenceCalls[1].presenceName, 'Pause cafe');

  // 5. Cold bridge receiving empty presence_defs falls back to clean DEFAULT_PAUSE_CAFE_PRESENCE_ID
  const coldBridge = createVonageBridge({
    workerOrigin: 'https://worker.example.test',
    directory: mockDirectory,
    fetchImpl,
    nowFn: () => nowMs,
    stateCacheMs: 0,
  });
  const sync3 = await coldBridge.triggerStartPausePresence({ agentId: '1001', name: 'ALICE DUPONT', login: 'WEB_PST12_1001' });
  assert.equal(sync3.ok, true);
  assert.equal(presenceCalls[2].release, true);
  assert.equal(presenceCalls[2].presenceId, DEFAULT_PAUSE_CAFE_PRESENCE_ID);
  assert.equal(presenceCalls[2].description, 'Pause cafe');

  // 6. triggerEndPausePresence: Mail-Phone -> Ready, LOT 4 / Chat -> Chat (and optimistic state stops live coffee immediately)
  const endChat = await coldBridge.triggerEndPausePresence({ agentId: '1001', name: 'ALICE DUPONT', lot: 'LOT 4', canal: 'Chat' });
  assert.equal(endChat.ok, true);
  assert.equal(endChat.synced, true);
  assert.equal(presenceCalls[3].release, false);
  assert.equal(presenceCalls[3].presenceId, DEFAULT_CHAT_PRESENCE_ID);
  assert.equal(presenceCalls[3].description, 'Chat');

  // Immediately after returning, even if Worker /state still says Pause cafe, optimistic state keeps isCoffeePause = false
  const postEndSummary = await coldBridge.getAgentVonageSummary({ agentId: '1001', name: 'ALICE DUPONT', lot: 'LOT 4', canal: 'Chat' });
  assert.equal(postEndSummary.liveState.isCoffeePause, false);
  assert.equal(postEndSummary.liveState.presenceState, 'Chat');

  const endMail = await coldBridge.triggerEndPausePresence({ agentId: '1002', name: 'JEAN UNIQUE', lot: 'LOT 1', canal: 'Mail-Phone' });
  assert.equal(endMail.ok, true);
  assert.equal(presenceCalls[4].release, false);
  assert.equal(presenceCalls[4].presenceId, DEFAULT_READY_PRESENCE_ID);
  assert.equal(presenceCalls[4].description, 'Ready');
});

test('Service startPause triggers Vonage sync gracefully and getAgentRequests adopts Timelines/planning quota when live', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-vonage-svc-'));
  let now = Date.parse('2026-06-15T10:00:00Z');
  try {
    const store = createStore(dirPath);
    const directory = createDirectory(path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js'));
    directory.load();
    const firstAgent = directory.listAgents()[0];
    const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };

    let syncMode = 'ok';
    const triggeredStart = [];
    const triggeredEnd = [];
    const mockVonage = {
      triggerStartPausePresence: async (caller) => {
        triggeredStart.push(caller);
        if (syncMode === 'fail') {
          return { attempted: true, ok: false, synced: false, error: 'worker_queue_failed' };
        }
        return { attempted: true, ok: true, synced: true, description: 'Pause cafe' };
      },
      triggerEndPausePresence: async (caller) => {
        triggeredEnd.push(caller);
        return { attempted: true, ok: true, synced: true, description: caller.canal === 'Chat' ? 'Chat' : 'Ready' };
      },
      getAgentVonageSummary: async () => {
        if (syncMode === 'offline') return { available: false };
        return {
          available: true,
          hasTimelinesFeed: true,
          todayISO: '2026-06-15',
          liveState: {
            matched: true,
            presenceState: 'Pause cafe',
            isPause: true,
            isCoffeePause: true,
            startedAtMs: now - 45000,
            elapsedMs: 45000,
          },
          timeline: {
            matched: true,
            takenMs: 12 * 60 * 1000 + 45000,
            timelineBaseMs: 12 * 60 * 1000,
            liveActiveCoffeeMs: 45000,
            pauseEventsCount: 2,
          },
          granted: {
            matched: true,
            planned: true,
            plannedMin: 600,
            grantedMs: 40 * 60 * 1000,
            source: 'planning',
          },
        };
      },
    };

    const svc = createPauseService({ store, chat, directory, vonage: mockVonage, nowFn: () => now, envPin: '' });
    const setup = svc.setupAgentPin(firstAgent.id, '54321');
    const session = svc.verifyAgentSession(setup.token);

    const req = await svc.requestPause('Pause 5 min', { agent: session });
    assert.equal(req.autoValidated, true);

    // startPause invokes Vonage and returns vonageSync
    const started = await svc.startPause(req.id, { agent: session });
    assert.equal(started.success, true);
    assert.equal(triggeredStart.length, 1);
    assert.equal(started.vonageSync.synced, true);

    // getAgentRequests adopts Timelines takenMs and 40 min granted quota
    const meLive = await svc.getAgentRequests({ agent: session });
    assert.equal(meLive.dailyLimitMs, 40 * 60 * 1000);
    assert.equal(meLive.totalTakenMs, 12 * 60 * 1000 + 45000);
    assert.equal(meLive.vonage.liveState.isCoffeePause, true);

    // endPause invokes triggerEndPausePresence -> Ready (Mail-Phone) or Chat (LOT 4)
    now += 2 * 60 * 1000;
    const ended = await svc.endPause(req.id, { agent: session });
    assert.equal(ended.success, true);
    assert.equal(triggeredEnd.length, 1);
    assert.equal(ended.vonageSync.synced, true);
    assert.equal(ended.vonageSync.description, session.canal === 'Chat' ? 'Chat' : 'Ready');

    // When Vonage feed is offline, getAgentRequests falls back cleanly to local store 30 min quota
    syncMode = 'offline';
    const meOffline = await svc.getAgentRequests({ agent: session });
    assert.equal(meOffline.dailyLimitMs, DAILY_LIMIT_MS);
    assert.equal(meOffline.totalTakenMs, 2 * 60 * 1000);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});

test('Manager overview excludes logged out agents from Disponibles and aligns history, active canalSplit, and analytics with Vonage Timelines', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-vonage-mgr-'));
  const now = Date.parse('2026-06-15T10:00:00Z'); // 13:00 Indian/Antananarivo
  const tlStartMs = Date.parse('2026-06-15T07:30:00Z'); // 10:30 Indian/Antananarivo
  try {
    const store = createStore(dirPath);
    const directory = createDirectory(path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js'));
    directory.load();
    const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };

    store.setOnline('RALIJAONA, HERINANDRASANA F. William', now);
    store.setOnline('ABDALLAH Kadafi', now);

    const mockVonage = {
      getManagerTimelinesOverview: async (todayISO) => ({
        available: true,
        todayISO,
        agentSummaries: new Map([
          ['RALIJAONA, HERINANDRASANA F. William', {
            name: 'RALIJAONA, HERINANDRASANA F. William',
            rawName: 'WILLIAM WEB_PST42_145',
            agentNumber: '20047',
            agentId: '3062133',
            lot: 'LOT UNIQUE',
            canal: 'Mail-Phone',
            isLoggedOut: true,
            isOnline: false,
            presenceState: 'Logged Out',
            takenMs: 539290,
            pauseCount: 3,
            live: null,
          }],
          ['Alice Ready', {
            name: 'Alice Ready',
            rawName: 'Alice Ready',
            agentNumber: '20001',
            agentId: '30001',
            lot: 'LOT 4',
            canal: 'Chat',
            isLoggedOut: false,
            isOnline: true,
            presenceState: 'Ready',
            takenMs: 300000,
            pauseCount: 1,
            live: null,
          }],
          ['Bob Live', {
            name: 'Bob Live',
            rawName: 'Bob Live',
            agentNumber: '20002',
            agentId: '30002',
            lot: 'LOT 1',
            canal: 'Mail-Phone',
            isLoggedOut: false,
            isOnline: true,
            presenceState: 'Pause cafe',
            takenMs: 120000,
            pauseCount: 1,
            live: { matched: true, isCoffeePause: true, presenceState: 'Pause cafe', startedAtMs: now - 120000 },
          }],
        ]),
        timelineEvents: [
          {
            id: `TL_${tlStartMs}_20047`,
            timestamp: '15/06/2026 10:30:00',
            agentName: 'RALIJAONA, HERINANDRASANA F. William',
            pauseType: 'Pause cafe',
            status: 'TERMINÉ',
            agentStatus: 'Mail-Phone',
            startUnix: String(tlStartMs),
            endUnix: String(tlStartMs + 463432),
            durationMs: 463432,
            source: 'vonage_timeline',
          },
        ],
      }),
    };

    // Historical completed, cancelled & pending rows in local store must NOT inflate active pauses (canalSplit)!
    store.data.requests.push(
      store.newRow({
        id: 'REQ_1781515800000-done',
        timestamp: '15/06/2026 10:29:00',
        agentName: 'RALIJAONA, HERINANDRASANA F. WILLIAM',
        pauseType: 'Pause 5 min',
        status: 'TERMINÉ',
        agentStatus: 'Mail-Phone',
        startUnix: String(tlStartMs - 60000),
        endUnix: String(tlStartMs + 240000),
      }),
      store.newRow({
        id: 'REQ_1781514000000-canc',
        timestamp: '15/06/2026 10:00:00',
        agentName: 'ABDALLAH Kadafi',
        pauseType: 'Pause 5 min',
        status: 'ANNULÉ',
        agentStatus: 'Mail-Phone',
      }),
      store.newRow({
        id: 'REQ_1781516400000-pend',
        timestamp: '15/06/2026 12:55:00',
        agentName: 'Carla Queue',
        pauseType: 'Pause 10 min',
        status: 'EN ATTENTE',
        agentStatus: 'Chat',
      })
    );

    const svc = createPauseService({ store, chat, directory, vonage: mockVonage, nowFn: () => now });
    const mgrData = await svc.getManagerData();

    // 1. History preserves cancelled requests and matches Vonage Timelines duration faithfully (excludes pending)
    assert.equal(mgrData.history.length, 2);
    const kadCancelled = mgrData.history.find((h) => h.agentName === 'ABDALLAH Kadafi');
    assert.ok(kadCancelled);
    assert.equal(kadCancelled.status, 'ANNULÉ');

    const willCompleted = mgrData.history.find((h) => h.agentName === 'RALIJAONA, HERINANDRASANA F. William');
    assert.ok(willCompleted);
    assert.equal(willCompleted.status, 'TERMINÉ');
    assert.equal(willCompleted.durationMs, 463432);

    // 2. William is not duplicated despite uppercase local row & is excluded from Disponibles
    const willRows = mgrData.overview.filter((a) => /RALIJAONA/i.test(a.name));
    assert.equal(willRows.length, 1);
    assert.equal(willRows[0].isLoggedOut, true);
    assert.equal(willRows[0].isOnline, false);
    assert.equal(willRows[0].currentStatus, 'Déconnecté');

    // 3. Live Vonage Pause cafe agent (Bob Live) appears in inProgress & active canalSplit strictly matches inProgress (excluding pending)
    assert.equal(mgrData.pending.length, 1);
    assert.equal(mgrData.inProgress.length, 1);
    assert.equal(mgrData.inProgress[0].agentName, 'Bob Live');
    assert.equal(mgrData.inProgress[0].source, 'vonage_live');
    assert.equal(mgrData.inProgress[0].liveVonage, true);
    assert.equal(mgrData.inProgress[0].withoutValidation, true);
    assert.equal(
      mgrData.analytics.canalSplit.chat + mgrData.analytics.canalSplit.mailPhone,
      mgrData.inProgress.length
    );
    assert.equal(mgrData.analytics.canalSplit.mailPhone, 1);
    assert.equal(mgrData.analytics.canalSplit.chat, 0);

    // 4. Online count matches Disponibles + En pause (Alice Ready + Bob Live = 2)
    const available = mgrData.overview.filter((a) => a.currentStatus === 'Disponible' && a.isOnline && !a.isLoggedOut);
    assert.equal(available.length, 1);
    assert.equal(available[0].name, 'Alice Ready');
    assert.equal(mgrData.onlineCount, available.length + mgrData.inProgress.length);

    // 5. Analytics completedToday / totalTakenTodayMs / typeSplit / hourly faithfully match today's Vonage Timelines
    assert.equal(mgrData.analytics.completedToday, 1);
    assert.equal(mgrData.analytics.totalTakenTodayMs, 463432);
    assert.equal(mgrData.analytics.avgDurationMs, 463432);
    assert.equal(mgrData.analytics.typeSplit.p5, 1); // matched local Pause 5 min request within ±5 min!
    assert.equal(mgrData.analytics.hourly.find((h) => h.hour === 10).mailPhone, 1);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});

test('getManagerTimelinesOverview omits open live Pause cafe (d:0) from completed timelineEvents while keeping live takenMs accurate', async () => {
  const nowMs = Date.parse('2026-06-15T10:00:00Z'); // 13:00 Antananarivo
  const todayISO = todayAntananarivoISO(nowMs);
  const mockDirectory = {
    listAgents: () => [
      { id: '2001', name: 'RASAMY Andréa Aline', lot: 'LOT 1', canal: 'Mail-Phone', login: '' },
      { id: '2002', name: 'BOTOU NO TL', lot: 'LOT 1', canal: 'Mail-Phone', login: '' },
    ],
  };

  const liveStartIso = new Date(nowMs - 433000).toISOString(); // 7m13s ago
  const liveNoTlStartIso = new Date(nowMs - 97000).toISOString(); // 1m37s ago
  const completedIso = '2026-06-15T06:30:00Z'; // 09:30 Antananarivo (4m30s completed)

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/state')) {
      return new Response(JSON.stringify({
        last_agent_scrape: Math.floor(nowMs / 1000),
        agents: [
          {
            uuid: 'u-2001',
            agentNumber: '2001',
            name: 'RASAMY Andréa Aline',
            agentState: 'Away',
            presenceState: 'Pause cafe',
            presenceCategory: 'Away',
            presenceUpdated: liveStartIso,
          },
          {
            uuid: 'u-2002',
            agentNumber: '2002',
            name: 'BOTOU NO TL',
            agentState: 'Away',
            presenceState: 'Pause cafe',
            presenceCategory: 'Away',
            presenceUpdated: liveNoTlStartIso,
          },
        ],
      }), { status: 200 });
    }
    if (u.includes('/timelines?')) {
      return new Response(JSON.stringify({
        agents: [
          {
            agentId: '2001',
            name: 'RASAMY Andréa Aline',
            timeline: [
              { s: completedIso, d: 270000, l: 'Pause cafe', p: true, w: false, lo: false },
              { s: '2026-06-15T07:00:00Z', d: 0, l: 'Pause cafe', p: true, w: false, lo: false }, // 0ms glitch
              { s: new Date(Date.parse(liveStartIso) + 1000).toISOString(), d: 0, l: 'Pause cafe', p: true, w: false, lo: false }, // open live seg
            ],
          },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const bridge = createVonageBridge({
    workerOrigin: 'https://worker.example.test',
    directory: mockDirectory,
    fetchImpl,
    nowFn: () => nowMs,
    stateCacheMs: 0,
    timelinesCacheMs: 0,
  });

  const ov = await bridge.getManagerTimelinesOverview(todayISO);
  assert.equal(ov.available, true);

  // Only the genuinely completed 4m30s pause is in timelineEvents (open d:0 live segment and 0ms glitch excluded)
  assert.equal(ov.timelineEvents.length, 1);
  assert.equal(ov.timelineEvents[0].durationMs, 270000);
  assert.equal(ov.timelineEvents[0].status, 'TERMINÉ');

  // Agent summary for RASAMY keeps 1 completed pauseCount and accurate takenMs = 270000 + 433000 (live)
  const rasamy = ov.agentSummaries.get('RASAMY Andréa Aline');
  assert.ok(rasamy);
  assert.equal(rasamy.pauseCount, 1);
  assert.equal(rasamy.takenMs, 270000 + 433000);
  assert.equal(rasamy.live.isCoffeePause, true);

  // Live agent not yet present in tlAgents still gets live elapsedMs in takenMs
  const botou = ov.agentSummaries.get('BOTOU NO TL');
  assert.ok(botou);
  assert.equal(botou.takenMs, 97000);
  assert.equal(botou.live.isCoffeePause, true);
});

test('Manager overtimeMs uses per-agent grantedMs from planning (AUDIT_COFFEE_BAR) instead of hardcoded 30 min', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-overtime-quota-'));
  const store = createStore(dirPath);
  const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };
  try {
    const nowMs = Date.parse('2026-06-15T10:00:00Z'); // 13:00 Antananarivo
    const todayISO = todayAntananarivoISO(nowMs);
    const mockDirectory = {
      listAgents: () => [
        { id: '3001', name: 'Short Shift', lot: 'LOT 1', canal: 'Mail-Phone', login: '' },
        { id: '3002', name: 'Long Shift', lot: 'LOT 4', canal: 'Chat', login: '' },
        { id: '3003', name: 'Unplanned Agent', lot: 'LOT 1', canal: 'Mail-Phone', login: '' },
      ],
      getAgentByName: (n) => mockDirectory.listAgents().find((a) => a.name.toLowerCase() === String(n).toLowerCase()) || null,
    };

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.endsWith('/state')) {
        return new Response(JSON.stringify({
          last_agent_scrape: Math.floor(nowMs / 1000),
          agents: [
            { uuid: 'u1', agentNumber: '3001', name: 'Short Shift', agentState: 'Ready', presenceState: 'Ready', presenceCategory: 'Ready' },
            { uuid: 'u2', agentNumber: '3002', name: 'Long Shift', agentState: 'Ready', presenceState: 'Ready', presenceCategory: 'Ready' },
            { uuid: 'u3', agentNumber: '3003', name: 'Unplanned Agent', agentState: 'Ready', presenceState: 'Ready', presenceCategory: 'Ready' },
          ],
        }), { status: 200 });
      }
      if (u.includes('/timelines?')) {
        return new Response(JSON.stringify({
          agents: [
            { agentId: '3001', name: 'Short Shift', timeline: [{ s: '2026-06-15T07:00:00Z', d: 25 * 60000, l: 'Pause cafe', p: true, w: false, lo: false }] },
            { agentId: '3002', name: 'Long Shift', timeline: [{ s: '2026-06-15T07:00:00Z', d: 35 * 60000, l: 'Pause cafe', p: true, w: false, lo: false }] },
            { agentId: '3003', name: 'Unplanned Agent', timeline: [{ s: '2026-06-15T07:00:00Z', d: 32 * 60000, l: 'Pause cafe', p: true, w: false, lo: false }] },
          ],
        }), { status: 200 });
      }
      if (u.includes('/api/effisciency/compute')) {
        return new Response(JSON.stringify({
          series: [{
            date: todayISO,
            rows: [
              { nice: '3001', name: 'Short Shift', planned: true, plannedMs: 4 * 3600000 }, // 4h -> 20 min granted
              { nice: '3002', name: 'Long Shift', planned: true, plannedMs: 10 * 3600000 }, // 10h -> 40 min granted
            ],
          }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const vonage = createVonageBridge({
      workerOrigin: 'https://worker.example.test',
      directory: mockDirectory,
      fetchImpl,
      nowFn: () => nowMs,
      stateCacheMs: 0,
      timelinesCacheMs: 0,
      effCacheMs: 0,
    });
    const svc = createPauseService({ store, chat, directory: mockDirectory, vonage, nowFn: () => nowMs });
    const mgrData = await svc.getManagerData();

    const shortAg = mgrData.overview.find((a) => a.name === 'Short Shift');
    const longAg = mgrData.overview.find((a) => a.name === 'Long Shift');
    const unplAg = mgrData.overview.find((a) => a.name === 'Unplanned Agent');

    // Short Shift: 20 min granted, 25 min taken -> +5 min overtime
    assert.equal(shortAg.dailyLimitMs, 20 * 60000);
    assert.equal(shortAg.quotaSource, 'planning');
    assert.equal(shortAg.overtimeMs, 5 * 60000);

    // Long Shift: 40 min granted, 35 min taken -> 0 overtime (even though > 30 min!)
    assert.equal(longAg.dailyLimitMs, 40 * 60000);
    assert.equal(longAg.quotaSource, 'planning');
    assert.equal(longAg.overtimeMs, 0);

    // Unplanned Agent: fallback 30 min granted, 32 min taken -> +2 min overtime
    assert.equal(unplAg.dailyLimitMs, DAILY_LIMIT_MS);
    assert.equal(unplAg.quotaSource, 'default');
    assert.equal(unplAg.overtimeMs, 2 * 60000);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});

test('Bidirectional Vonage <-> Espace Agent sync handles start/end from Vonage, stale scrapes, optimistic overrides, and LIVE_ pauses', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-bidir-test-'));
  let now = Date.parse('2026-06-15T10:00:00Z');
  try {
    const store = createStore(dirPath);
    const directory = createDirectory(path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js'));
    directory.load();
    const agent = directory.listAgents()[0];
    const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };

    let liveState = {
      matched: true,
      presenceState: 'Ready',
      presenceCategory: 'Ready',
      isPause: false,
      isCoffeePause: false,
      isLunch: false,
      isLoggedOut: false,
      isReady: true,
      isOptimistic: false,
      startedAtMs: now - 30 * 60 * 1000,
      elapsedMs: 30 * 60 * 1000,
    };
    const endCalls = [];
    const mockVonage = {
      triggerStartPausePresence: async () => ({ attempted: true, ok: true, synced: true, description: 'Pause cafe' }),
      triggerEndPausePresence: async (caller) => {
        endCalls.push(caller);
        return { attempted: true, ok: true, synced: true, description: caller.canal === 'Chat' ? 'Chat' : 'Ready' };
      },
      getAgentVonageSummary: async () => ({
        available: true,
        hasTimelinesFeed: false,
        todayISO: '2026-06-15',
        serverNow: now,
        liveState: { ...liveState },
        timeline: { matched: false, takenMs: 0, timelineBaseMs: 0, liveActiveCoffeeMs: 0, pauseEventsCount: 0 },
        granted: { matched: false, planned: false, plannedMin: null, grantedMs: DAILY_LIMIT_MS, source: 'default' },
      }),
      getManagerTimelinesOverview: async (todayISO) => ({
        available: true,
        todayISO,
        agentSummaries: new Map([[agent.name, {
          name: agent.name,
          rawName: agent.name,
          agentNumber: agent.id,
          agentId: agent.id,
          lot: agent.lot,
          canal: agent.canal,
          isLoggedOut: Boolean(liveState.isLoggedOut),
          isOnline: !liveState.isLoggedOut,
          presenceState: liveState.presenceState,
          takenMs: 0,
          pauseCount: 0,
          live: { ...liveState },
        }]]),
        timelineEvents: [],
      }),
    };

    const svc = createPauseService({ store, chat, directory, vonage: mockVonage, nowFn: () => now, envPin: '' });
    const setup = svc.setupAgentPin(agent.id, '11223');
    const session = svc.verifyAgentSession(setup.token);

    // 1. Agent requests 5 min (auto-validated -> VALIDÉ) and switches directly to Pause cafe on Vonage
    const req1 = await svc.requestPause('Pause 5 min', { agent: session });
    assert.equal(req1.status, 'VALIDÉ');

    // Optimistic Pause cafe must NOT promote VALIDÉ -> EN COURS
    now += 10000;
    liveState = { ...liveState, presenceState: 'Pause cafe', isPause: true, isCoffeePause: true, isReady: false, isOptimistic: true, startedAtMs: now };
    const meOpt = await svc.getAgentRequests({ agent: session });
    assert.equal(meOpt.activePause.status, 'VALIDÉ');

    // Real Vonage Pause cafe promotes VALIDÉ -> EN COURS with startedBy='vonage'
    liveState = { ...liveState, isOptimistic: false, startedAtMs: now - 5000 };
    const meStarted = await svc.getAgentRequests({ agent: session });
    assert.equal(meStarted.activePause.status, 'EN COURS');
    assert.equal(meStarted.activePause.startedBy, 'vonage');
    assert.equal(meStarted.activePause.unixStart, now - 5000);

    // Clicking "Je pars en pause" right after Vonage promotion succeeds idempotently
    const dupStart = await svc.startPause(req1.id, { agent: session });
    assert.equal(dupStart.success, true);
    assert.equal(dupStart.alreadyStarted, true);

    // 2. Agent ends pause directly on Vonage -> auto-closes EN COURS -> TERMINÉ with exact endUnix
    now += 4 * 60 * 1000;
    const endedAt = now - 3000;
    liveState = { ...liveState, presenceState: 'Ready', isPause: false, isCoffeePause: false, isReady: true, isOptimistic: false, startedAtMs: endedAt };
    const meEnded = await svc.getAgentRequests({ agent: session });
    assert.equal(meEnded.activePause, null);
    assert.equal(meEnded.history[0].status, 'TERMINÉ');
    assert.equal(meEnded.history[0].endedBy, 'vonage');
    assert.equal(meEnded.history[0].durationMs, 4 * 60 * 1000 + 2000);

    // Clicking "Je reviens de pause" right after Vonage closure succeeds idempotently
    const dupEnd = await svc.endPause(req1.id, { agent: session });
    assert.equal(dupEnd.success, true);
    assert.equal(dupEnd.alreadyEnded, true);

    // 3. Stale scrape guard: agent starts pause from Espace Agent while Vonage still shows stale Ready from 30 min ago
    now += 65 * 60 * 1000;
    const staleReadyAt = now - 30 * 60 * 1000;
    liveState = { ...liveState, presenceState: 'Ready', isPause: false, isCoffeePause: false, isReady: true, isOptimistic: false, startedAtMs: staleReadyAt };
    const req2 = await svc.requestPause('Pause 3 min', { agent: session });
    await svc.startPause(req2.id, { agent: session });
    now += 10 * 1000;
    const meStale = await svc.getAgentRequests({ agent: session });
    assert.equal(meStale.activePause.status, 'EN COURS'); // must NOT falsely close!

    // Once Vonage confirms Pause cafe, subsequent return to Ready immediately closes it
    liveState = { ...liveState, presenceState: 'Pause cafe', isPause: true, isCoffeePause: true, isReady: false, isOptimistic: false, startedAtMs: now };
    await svc.getAgentRequests({ agent: session });
    now += 90 * 1000;
    liveState = { ...liveState, presenceState: 'Ready', isPause: false, isCoffeePause: false, isReady: true, isOptimistic: false, startedAtMs: now - 1000 };
    const mgrReconciled = await svc.getManagerData();
    assert.equal(mgrReconciled.inProgress.length, 0);
    assert.equal(store.data.requests.find((r) => r.id === req2.id).status, 'TERMINÉ');

    // 4. No local row + Vonage Pause cafe -> synthetic LIVE_ activePause & endPause('LIVE_...') triggers Vonage return
    now += 10 * 60 * 1000;
    liveState = { ...liveState, presenceState: 'Pause cafe', isPause: true, isCoffeePause: true, isReady: false, isOptimistic: false, startedAtMs: now - 20000 };
    const meLiveOnly = await svc.getAgentRequests({ agent: session });
    assert.ok(meLiveOnly.activePause);
    assert.ok(meLiveOnly.activePause.id.startsWith('LIVE_'));
    assert.equal(meLiveOnly.activePause.status, 'EN COURS');
    assert.equal(meLiveOnly.activePause.source, 'vonage_live');
    assert.equal(meLiveOnly.activePause.unixStart, now - 20000);

    const endLiveRes = await svc.endPause(meLiveOnly.activePause.id, { agent: session });
    assert.equal(endLiveRes.success, true);
    assert.equal(endLiveRes.liveOnly, true);
    assert.equal(endCalls.length, 1);

    // 5. EN ATTENTE row + Vonage Pause cafe preserves EN ATTENTE in DB while surfacing LIVE_ pause + pendingRequest
    liveState = { ...liveState, presenceState: 'Ready', isPause: false, isCoffeePause: false, isReady: true, isOptimistic: false, startedAtMs: now };
    const reqPend = await svc.requestPause('Pause 10 min', { agent: session });
    assert.equal(reqPend.status, 'EN ATTENTE');
    now += 5000;
    liveState = { ...liveState, presenceState: 'Pause cafe', isPause: true, isCoffeePause: true, isReady: false, isOptimistic: false, startedAtMs: now };
    const mePendLive = await svc.getAgentRequests({ agent: session });
    assert.equal(store.data.requests.find((r) => r.id === reqPend.id).status, 'EN ATTENTE');
    assert.equal(mePendLive.activePause.source, 'vonage_live');
    assert.equal(mePendLive.activePause.withoutValidation, true);
    assert.equal(mePendLive.activePause.pendingRequest.id, reqPend.id);
    const mgrPendLive = await svc.getManagerData();
    assert.equal(mgrPendLive.pending.length, 0);
    assert.equal(mgrPendLive.inProgress.length, 1);
    assert.equal(mgrPendLive.inProgress[0].withoutValidation, true);
    assert.equal(store.data.requests.find((r) => r.id === reqPend.id).status, 'EN ATTENTE');

    // 6. Manager getManagerData() reconciles VALIDÉ -> EN COURS without duplicate LIVE_ entry
    await svc.cancelPause(reqPend.id, { agent: session });
    const req3 = await svc.requestPause('Pause 5 min', { agent: session });
    const r3Row = store.data.requests.find((r) => r.id === req3.id);
    r3Row.status = 'VALIDÉ';
    r3Row.validationUnix = String(now);
    const mgrStart = await svc.getManagerData();
    assert.equal(store.data.requests.find((r) => r.id === req3.id).status, 'EN COURS');
    const agentInProgress = mgrStart.inProgress.filter((r) => r.agentName.toUpperCase() === agent.name.toUpperCase());
    assert.equal(agentInProgress.length, 1);
    assert.equal(agentInProgress[0].id, req3.id);
    assert.equal(agentInProgress[0].withoutValidation, undefined);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});

test('Manager aligns active local pause with Vonage elapsed and fuzzy agent match', async () => {
  const env = makeEnv();
  const now = Date.parse('2026-06-15T10:00:00Z');
  try {
    const row = env.store.newRow({
      id: 'REQ_VONAGE_DURATION',
      timestamp: '15/06/2026 12:50:00',
      agentName: 'RAVONIARISOA Itrara Liantsoa',
      pauseType: 'Pause 15 min',
      status: 'EN COURS',
      agentStatus: 'Chat',
      startUnix: String(now - 4 * 60000),
      startTxt: '15/06/2026 12:56:00',
    });
    env.store.data.requests.push(row);
    const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };
    const directoryRec = {
      id: '3062137',
      name: 'RAVONIARISOA Iratra Liantsoa',
      login: 'Iratra WEB_PST42_169',
      lot: 'LOT 4',
      canal: 'Chat',
    };
    const directory = {
      getAgentByName: () => null,
      getAgentById: (id) => String(id) === directoryRec.id ? directoryRec : null,
      listAgents: () => [directoryRec],
    };
    const vonage = {
      getManagerTimelinesOverview: async () => ({
        available: true,
        agentSummaries: new Map([[directoryRec.name, {
          name: directoryRec.name,
          rawName: directoryRec.login,
          agentNumber: '169',
          agentId: directoryRec.id,
          canal: 'Chat',
          isLoggedOut: false,
          isOnline: true,
          live: {
            matched: true,
            isCoffeePause: true,
            isLoggedOut: false,
            isOptimistic: false,
            startedAtMs: now - 4 * 60000,
            elapsedMs: 10 * 60000,
          },
        }]]),
        timelineEvents: [],
      }),
    };
    const svc = createPauseService({ store: env.store, chat, directory, vonage, nowFn: () => now, envPin: '' });
    const data = await svc.getManagerData();
    assert.equal(data.inProgress.length, 1);
    assert.equal(data.inProgress[0].id, row.id);
    assert.equal(data.inProgress[0].liveVonage, true);
    assert.equal(data.inProgress[0].startUnix, now - 10 * 60000);
    assert.equal(data.inProgress[0].startTxt, formatDateTime(new Date(now - 10 * 60000)));
    assert.equal(env.store.data.requests[0].startUnix, String(now - 4 * 60000));
  } finally {
    env.cleanup();
  }
});

test('registered agents use Vonage presence when available', async () => {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-registered-presence-'));
  const now = Date.parse('2026-06-15T10:00:00Z');
  try {
    const store = createStore(dirPath);
    store.data.agents['id:1'] = { agentId: '1', name: 'Online Vonage', lot: 'LOT 1', canal: 'Chat', pinHash: 'hash' };
    store.data.agents['id:2'] = { agentId: '2', name: 'Offline Vonage', lot: 'LOT 1', canal: 'Chat', pinHash: 'hash' };
    store.setOnline('Offline Vonage', now);
    const chat = { isConfigured: () => false, postMessage: async () => ({}), deleteMessage: async () => {} };
    const vonage = {
      getManagerTimelinesOverview: async () => ({
        available: true,
        agentSummaries: new Map([
          ['Online Vonage', { name: 'Online Vonage', rawName: 'Online Vonage', agentNumber: '100', agentId: '1', isLoggedOut: false, isOnline: true, live: null }],
          ['Offline Vonage', { name: 'Offline Vonage', rawName: 'Offline Vonage', agentNumber: '101', agentId: '2', isLoggedOut: true, isOnline: false, live: null }],
        ]),
        timelineEvents: [],
      }),
    };
    const svc = createPauseService({ store, chat, vonage, nowFn: () => now });
    const data = await svc.getManagerData();
    assert.equal(data.registeredAgents.find((agent) => agent.id === '1').isOnline, true);
    assert.equal(data.registeredAgents.find((agent) => agent.id === '2').isOnline, false);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
});
