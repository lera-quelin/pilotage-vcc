import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dashboardLoginPage,
  handleDashboardAuth,
  isDashboardRequestAuthorized,
  serveDashboard,
} from './dashboard-auth.js';
import { PausesHub } from './pauses.js';

const directorySource = `const LISTE_ACTIVE_AGENTS = {
  "123": { "n": "TEST Agent", "c": "LOT 4", "l": "Agent WEB_PST42_001", "w": "1" },
};`;

function createKV() {
  const values = new Map();
  return {
    values,
    async get(key) {
      return values.get(key) || null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
}

function createEnv(pin = '123456') {
  return {
    DASHBOARD_PIN: pin,
    MANAGER_PIN: '',
    GCHAT_WEBHOOK_URL: '',
    STATE_KV: createKV(),
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/index.html') return new Response('<html><head></head><body>dashboard</body></html>', { headers: { 'Content-Type': 'text/html' } });
        if (path === '/assiduite.js') return new Response(directorySource);
        return new Response('not found', { status: 404 });
      },
    },
  };
}

function request(path, init = {}) {
  return new Request(`https://worker.test${path}`, init);
}

function post(body, ip = '127.0.0.1') {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify(body),
  };
}

async function login(env, pin = '123456', ip = '127.0.0.1') {
  const response = await handleDashboardAuth(env, request('/api/dashboard/auth/login', post({ pin }, ip)));
  return { response, body: await response.json() };
}

function cookieFrom(response) {
  return String(response.headers.get('set-cookie') || '').split(';')[0];
}

test('dashboard fails closed when DASHBOARD_PIN is missing or invalid', async () => {
  const env = createEnv('');
  const page = dashboardLoginPage(env);
  const html = await page.text();
  assert.match(html, /administrateur WFM/);
  assert.doesNotMatch(html, /6 chiffres/);
  const result = await login(env);
  assert.equal(result.response.status, 503);
  assert.equal(result.body.error, 'dashboard_pin_not_configured');
});

test('dashboard PIN login creates an HttpOnly session and protects the dashboard HTML', async () => {
  const env = createEnv();
  const wrong = await login(env, '12345', '127.0.0.2');
  assert.equal(wrong.response.status, 401);
  assert.equal(wrong.body.error, 'invalid_pin');

  const result = await login(env, '123456', '127.0.0.3');
  assert.equal(result.response.status, 200);
  const setCookie = String(result.response.headers.get('set-cookie'));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = cookieFrom(result.response);
  assert.ok(cookie.startsWith('vcc_dashboard_session='));

  assert.equal(await isDashboardRequestAuthorized(env, request('/', { headers: { Cookie: cookie } })), true);
  assert.equal(await isDashboardRequestAuthorized(env, request('/', { headers: { Cookie: 'vcc_dashboard_session=invalid' } })), false);

  const protectedPage = await serveDashboard(env, request('/'));
  const loginHtml = await protectedPage.text();
  assert.match(loginHtml, /Bienvenue dans votre espace/);
  assert.match(loginHtml, /Code PIN/);
  assert.doesNotMatch(loginHtml, /6 chiffres/);
  const authenticatedPage = await serveDashboard(env, request('/', { headers: { Cookie: cookie } }));
  const html = await authenticatedPage.text();
  assert.match(html, /vcc-wfm-token/);
  assert.match(html, /dashboard/);

  const status = await handleDashboardAuth(env, request('/api/dashboard/auth/status', { headers: { Cookie: cookie } }));
  assert.equal((await status.json()).data.authenticated, true);

  const logout = await handleDashboardAuth(env, request('/api/dashboard/auth/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: '{}',
  }));
  assert.match(String(logout.headers.get('set-cookie')), /Max-Age=0/);
  assert.equal(await isDashboardRequestAuthorized(env, request('/', { headers: { Cookie: cookie } })), false);
});

test('dashboard session is accepted as WFM manager without a second PIN', async () => {
  const env = createEnv();
  const result = await login(env, '123456', '127.0.0.4');
  const token = cookieFrom(result.response).split('=')[1];
  const values = new Map();
  const hub = new PausesHub({
    storage: {
      async get(key) { return values.get(key) || null; },
      async put(key, value) { values.set(key, value); },
    },
  }, env);

  const anonymousStatus = await hub.fetch(request('/api/pauses/auth/status'));
  assert.equal((await anonymousStatus.json()).data.authenticated, false);
  const anonymousManager = await hub.fetch(request('/api/pauses/manager/toggle-freeze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'Chat' }),
  }));
  assert.equal(anonymousManager.status, 401);

  const status = await hub.fetch(request('/api/pauses/auth/status', { headers: { Authorization: `Bearer ${token}` } }));
  const statusBody = await status.json();
  assert.equal(statusBody.data.authenticated, true);
  assert.equal(statusBody.data.source, 'wfm');

  const manager = await hub.fetch(request('/api/pauses/manager/toggle-freeze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel: 'Chat' }),
  }));
  assert.equal(manager.status, 200);
  assert.equal((await manager.json()).ok, true);
});
