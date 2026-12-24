import test from 'node:test';
import assert from 'node:assert/strict';
import { PausesHub, servePausesPage, routePauses, createWorkerFetch } from './pauses.js';

const directorySource = `const LISTE_ACTIVE_AGENTS = {
  "123": { "n": "TEST Agent", "c": "LOT 4", "l": "Agent WEB_PST42_001", "w": "1" },
};`;

function createContext() {
  const values = new Map();
  return {
    values,
    storage: {
      async get(key) {
        return values.get(key);
      },
      async put(key, value) {
        values.set(key, value);
      },
    },
  };
}

function createEnv() {
  return {
    MANAGER_PIN: '',
    GCHAT_WEBHOOK_URL: '',
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/assiduite.js') return new Response(directorySource);
        if (path === '/pauses-agent.html') return new Response('<html>agent</html>', { headers: { 'Content-Type': 'text/html' } });
        if (path === '/pauses-admin.html') return new Response('<html>admin</html>', { headers: { 'Content-Type': 'text/html' } });
        return new Response('not found', { status: 404 });
      },
    },
  };
}

function request(path, init = {}) {
  return new Request(`https://worker.test${path}`, init);
}

async function call(hub, path, init = {}) {
  const response = await hub.fetch(request(path, init));
  return { response, body: await response.json() };
}

function post(body, token = '') {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  };
}

test('pauses pages are served through their public routes', async () => {
  const env = createEnv();
  const agent = await servePausesPage(env, request('/pauses'), 'pauses-agent.html');
  const admin = await servePausesPage(env, request('/admin'), 'pauses-admin.html');
  assert.equal(agent.status, 200);
  assert.equal(admin.status, 200);
  assert.match(await agent.text(), /agent/);
  assert.match(await admin.text(), /admin/);
});

test('manager PIN setup, login, and persisted session work in the Worker', async () => {
  const ctx = createContext();
  const hub = new PausesHub(ctx, createEnv());
  const setup = await call(hub, '/api/pauses/auth/setup-pin', post({ pin: 'TestPin123!' }));
  assert.equal(setup.response.status, 200);
  assert.equal(setup.body.ok, true);
  const token = setup.body.data.token;
  assert.ok(token);

  const status = await call(hub, '/api/pauses/auth/status', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(status.body.data.configured, true);
  assert.equal(status.body.data.authenticated, true);

  const wrong = await call(hub, '/api/pauses/auth/login', post({ pin: 'wrong-pin' }));
  assert.equal(wrong.response.status, 401);
  assert.equal(wrong.body.data.error, 'invalid_pin');

  const login = await call(hub, '/api/pauses/auth/login', post({ pin: 'TestPin123!' }));
  assert.equal(login.response.status, 200);
  assert.equal(login.body.data.success, true);

  const reloaded = new PausesHub(ctx, createEnv());
  const persisted = await call(reloaded, '/api/pauses/auth/status', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(persisted.body.data.authenticated, true);
});

test('agent 5-digit PIN setup and login use the existing directory', async () => {
  const hub = new PausesHub(createContext(), createEnv());
  const directory = await call(hub, '/api/pauses/directory');
  assert.equal(directory.body.data.length, 1);
  assert.equal(directory.body.data[0].canal, 'Chat');

  const setup = await call(hub, '/api/pauses/agent/setup-pin', post({ agentId: '123', pin: '12345' }));
  assert.equal(setup.response.status, 200);
  assert.equal(setup.body.data.agent.name, 'TEST Agent');
  assert.ok(setup.body.data.token);

  const wrong = await call(hub, '/api/pauses/agent/login', post({ agentId: '123', pin: '54321' }));
  assert.equal(wrong.response.status, 401);
  assert.equal(wrong.body.data.error, 'invalid_pin');

  const login = await call(hub, '/api/pauses/agent/login', post({ agentId: '123', pin: '12345' }));
  assert.equal(login.response.status, 200);
  assert.equal(login.body.data.success, true);
});


const routeLimiter = { isLimited: () => false, clear() {}, record() {} };
const routeAgent = { agentId: '123', name: 'TEST Agent', nameUpper: 'TEST AGENT' };

test('worker agent/me synchronizes Vonage before enriching local data', async () => {
  const summary = { available: true, liveState: { matched: true } };
  const calls = [];
  const service = {
    verifyAgentSession: () => routeAgent,
    syncAgentWithVonage: (agent, value) => { calls.push(['sync', agent, value]); },
    getAgentRequests: async (ctx) => { calls.push(['get', ctx]); return { local: true }; },
    enrichAgentWithVonage: async (localData, agent, value) => {
      calls.push(['enrich', localData, agent, value]);
      return { ...localData, vonage: value };
    },
  };
  const vonage = { getAgentVonageSummary: async () => summary };
  const response = await routePauses(
    request('/api/pauses/agent/me', post({}, 'agent-token')),
    service,
    vonage,
    routeLimiter,
    async () => false,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.data.vonage, summary);
  assert.deepEqual(calls.map(([name]) => name), ['sync', 'get', 'enrich']);
  assert.equal(calls[0][2], summary);
  assert.equal(calls[1][1].skipVonage, true);
  assert.equal(calls[2][3], summary);
});

test('worker agent/start does not retrigger Vonage when the pause already started', async () => {
  let triggerCount = 0;
  const service = {
    verifyAgentSession: () => routeAgent,
    startPause: async () => ({ success: true, alreadyStarted: true }),
  };
  const vonage = {
    triggerStartPausePresence: async () => { triggerCount++; return { ok: false }; },
  };
  const response = await routePauses(
    request('/api/pauses/agent/start', post({ requestId: 'REQ-1' }, 'agent-token')),
    service,
    vonage,
    routeLimiter,
    async () => false,
  );
  const body = await response.json();
  assert.equal(body.data.alreadyStarted, true);
  assert.equal(body.data.vonageSync.alreadyInPause, true);
  assert.equal(triggerCount, 0);
});

test('worker agent/end does not retrigger Vonage when the pause already ended', async () => {
  let triggerCount = 0;
  const service = {
    verifyAgentSession: () => routeAgent,
    endPause: async () => ({ success: true, alreadyEnded: true }),
  };
  const vonage = {
    triggerEndPausePresence: async () => { triggerCount++; return { ok: false }; },
  };
  const response = await routePauses(
    request('/api/pauses/agent/end', post({ requestId: 'REQ-1' }, 'agent-token')),
    service,
    vonage,
    routeLimiter,
    async () => false,
  );
  const body = await response.json();
  assert.equal(body.data.alreadyEnded, true);
  assert.equal(body.data.vonageSync.alreadyEndedOnVonage, true);
  assert.equal(triggerCount, 0);
});

test('worker Vonage fetch authenticates internal calls with API key or incoming session', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ input, headers: new Headers(init.headers) });
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const authenticatedFetch = createWorkerFetch({ PUSH_API_KEY: 'test-key' }, request('/api/pauses/manager/data'));
    await authenticatedFetch('https://worker.test/state');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.get('X-API-Key'), 'test-key');

    const fallbackFetch = createWorkerFetch({}, request('/api/pauses/manager/data', {
      headers: { Cookie: 'vcc_dashboard_session=abc', Authorization: 'Bearer token' },
    }));
    await fallbackFetch('https://worker.test/timelines');
    assert.equal(calls[1].headers.get('Cookie'), 'vcc_dashboard_session=abc');
    assert.equal(calls[1].headers.get('Authorization'), 'Bearer token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
