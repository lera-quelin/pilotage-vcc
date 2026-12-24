import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from './store.js';
import { createPauseService } from './service.js';

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pauses-rules-'));
  let now = Date.parse('2026-06-15T09:00:00Z');
  const store = createStore(dir);
  const chat = {
    isConfigured: () => false,
    postMessage: async () => ({}),
    deleteMessage: async () => {},
  };
  const svc = createPauseService({ store, chat, nowFn: () => now, envPin: '' });
  return {
    store,
    svc,
    advanceMin(minutes) { now += minutes * 60 * 1000; },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function seed(env, fields) {
  const row = env.store.newRow({
    id: fields.id,
    timestamp: fields.timestamp || '15/06/2026 09:00:00',
    agentName: fields.agentName,
    pauseType: fields.pauseType,
    status: fields.status,
    agentStatus: fields.agentStatus || 'Mail-Phone',
    validationUnix: fields.status === 'VALIDÉ' ? String(Date.parse('2026-06-15T09:00:00Z')) : '',
    startUnix: fields.status === 'EN COURS' ? String(Date.parse('2026-06-15T09:00:00Z')) : '',
    ...fields,
  });
  env.store.data.requests.push(row);
  env.store.save();
  return row;
}

test('a live 3 minute pause blocks automatic 5 minute validation globally', async () => {
  const env = makeEnv();
  try {
    const first = await env.svc.requestPause('Pause 3 min', { email: 'alice@auchan.fr' });
    assert.equal(first.autoValidated, true);
    assert.equal((await env.svc.startPause(first.id, { email: 'alice@auchan.fr' })).success, true);
    const blocked = await env.svc.requestPause('Pause 5 min', { email: 'bob@auchan.fr' });
    assert.equal(blocked.autoValidated, false);
    assert.equal(blocked.status, 'EN ATTENTE');
  } finally {
    env.cleanup();
  }
});

test('Chat manager exception allows one non-3 pause plus one 3 minute pause', async () => {
  const env = makeEnv();
  try {
    seed(env, { id: 'non3', agentName: 'Agent A', pauseType: 'Pause 10 min', status: 'VALIDÉ', agentStatus: 'Chat' });
    const target = seed(env, { id: 'three', agentName: 'Agent B', pauseType: 'Pause 3 min', status: 'EN ATTENTE', agentStatus: 'Chat', timestamp: '15/06/2026 09:01:00' });
    const validated = await env.svc.validatePauseRequest(target.id);
    assert.equal(validated.success, true);
    assert.equal(validated.validatedId, target.id);
    const second = seed(env, { id: 'three-bis', agentName: 'Agent C', pauseType: 'Pause 3 min', status: 'EN ATTENTE', agentStatus: 'Chat', timestamp: '15/06/2026 09:02:00' });
    const blocked = await env.svc.validatePauseRequest(second.id);
    assert.equal(blocked.success, false);
    assert.equal(blocked.error, 'chat_short_already_active');
  } finally {
    env.cleanup();
  }
});

test('Chat manager blocks every validation when two pauses are in progress', async () => {
  const env = makeEnv();
  try {
    seed(env, { id: 'live-non3', agentName: 'Agent A', pauseType: 'Pause 10 min', status: 'EN COURS', agentStatus: 'Chat' });
    seed(env, { id: 'live-3', agentName: 'Agent B', pauseType: 'Pause 3 min', status: 'EN COURS', agentStatus: 'Chat' });
    const target = seed(env, { id: 'pending-3', agentName: 'Agent C', pauseType: 'Pause 3 min', status: 'EN ATTENTE', agentStatus: 'Chat' });
    const blocked = await env.svc.validatePauseRequest(target.id);
    assert.equal(blocked.success, false);
    assert.equal(blocked.error, 'chat_two_in_progress');
  } finally {
    env.cleanup();
  }
});

test('Chat non-3 manager validation keeps FIFO and one active pause', async () => {
  const env = makeEnv();
  try {
    const older = seed(env, { id: 'older', agentName: 'Agent A', pauseType: 'Pause 10 min', status: 'EN ATTENTE', agentStatus: 'Chat', timestamp: '15/06/2026 09:00:00' });
    const newer = seed(env, { id: 'newer', agentName: 'Agent B', pauseType: 'Pause 15 min', status: 'EN ATTENTE', agentStatus: 'Chat', timestamp: '15/06/2026 09:01:00' });
    const validated = await env.svc.validatePauseRequest(newer.id);
    assert.equal(validated.success, true);
    assert.equal(validated.validatedId, older.id);
    assert.equal(validated.fifoRedirected, true);
    const another = seed(env, { id: 'another', agentName: 'Agent C', pauseType: 'Pause 20 min', status: 'EN ATTENTE', agentStatus: 'Chat', timestamp: '15/06/2026 09:02:00' });
    const blocked = await env.svc.validatePauseRequest(another.id);
    assert.equal(blocked.success, false);
    assert.equal(blocked.error, 'pause_active');
  } finally {
    env.cleanup();
  }
});

test('non-short manager cap counts people rather than request rows', async () => {
  const env = makeEnv();
  try {
    seed(env, { id: 'a-live', agentName: 'Agent A', pauseType: 'Pause 10 min', status: 'EN COURS' });
    seed(env, { id: 'a-valid', agentName: 'Agent A', pauseType: 'Pause 15 min', status: 'VALIDÉ' });
    const target = seed(env, { id: 'b-pending', agentName: 'Agent B', pauseType: 'Pause 20 min', status: 'EN ATTENTE', timestamp: '15/06/2026 09:01:00' });
    const allowed = await env.svc.validatePauseRequest(target.id);
    assert.equal(allowed.success, true);
    seed(env, { id: 'b-live', agentName: 'Agent B', pauseType: 'Pause 25 min', status: 'EN COURS' });
    seed(env, { id: 'c-live', agentName: 'Agent C', pauseType: 'Pause 30 min', status: 'EN COURS' });
    const blockedTarget = seed(env, { id: 'd-pending', agentName: 'Agent D', pauseType: 'Pause 35 min', status: 'EN ATTENTE', timestamp: '15/06/2026 09:02:00' });
    const blocked = await env.svc.validatePauseRequest(blockedTarget.id);
    assert.equal(blocked.success, false);
    assert.equal(blocked.error, 'pause_active');
  } finally {
    env.cleanup();
  }
});
