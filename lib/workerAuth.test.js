import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerAuth } from './workerAuth.js';

function mockRes({ ok = true, status = 200, body = {}, setCookies = [] } = {}) {
  const hdrs = new Headers();
  for (const c of setCookies) hdrs.append('set-cookie', c);
  return {
    ok,
    status,
    headers: hdrs,
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

test('workerAuth logs in with PIN, stores session cookie in memory, and never leaks it in status', async () => {
  const calls = [];
  const auth = createWorkerAuth({
    workerOrigin: 'https://worker.example.test',
    env: {},
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      if (url.endsWith('/api/dashboard/auth/login')) {
        const parsed = JSON.parse(opts.body);
        if (parsed.pin === '999999') {
          return mockRes({ ok: true, status: 200, body: { ok: true }, setCookies: ['dash_sess=tok_abc123; Path=/; HttpOnly; Secure'] });
        }
        return mockRes({ ok: false, status: 401, body: { message: 'Code PIN incorrect.' } });
      }
      return mockRes({ ok: true, status: 200, body: { ok: true, agents: [] } });
    },
  });

  assert.equal(auth.isAuthenticated(), false);
  assert.equal(auth.isConfigured(), false);

  const bad = await auth.login('000000');
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 401);
  assert.equal(auth.isAuthenticated(), false);

  const good = await auth.login('999999');
  assert.equal(good.ok, true);
  assert.equal(auth.isAuthenticated(), true);

  const statusJson = JSON.stringify(auth.getStatus());
  assert.equal(statusJson.includes('tok_abc123'), false);
  assert.equal(statusJson.includes('999999'), false);

  const r = await auth.authFetch('https://worker.example.test/state');
  assert.equal(r.status, 200);
  const stateCall = calls[calls.length - 1];
  assert.equal(stateCall.opts.headers.get('cookie'), 'dash_sess=tok_abc123');

  auth.logout();
  assert.equal(auth.isAuthenticated(), false);
});

test('workerAuth single-flights DASHBOARD_PIN login and retries once on 401', async () => {
  let loginCount = 0;
  let stateCalls = 0;
  const auth = createWorkerAuth({
    workerOrigin: 'https://worker.example.test',
    env: { DASHBOARD_PIN: '424242' },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/dashboard/auth/login')) {
        loginCount++;
        await new Promise((r) => setTimeout(r, 15));
        return mockRes({
          ok: true,
          status: 200,
          body: { ok: true },
          setCookies: [`dash_sess=tok_${loginCount}; Path=/; HttpOnly`],
        });
      }
      stateCalls++;
      if (stateCalls === 1) {
        return mockRes({ ok: false, status: 401, body: { error: 'expired' } });
      }
      return mockRes({ ok: true, status: 200, body: { ok: true } });
    },
  });

  assert.equal(auth.isConfigured(), true);
  const [a, b] = await Promise.all([auth.ensureEnvLogin(), auth.ensureEnvLogin()]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(loginCount, 1);

  const res = await auth.authFetch('https://worker.example.test/state');
  assert.equal(res.status, 200);
  assert.equal(loginCount, 2);
  assert.equal(stateCalls, 2);
});
