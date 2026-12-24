import test from 'node:test';
import assert from 'node:assert/strict';
import { PausesHub, servePausesPage } from './pauses.js';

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
