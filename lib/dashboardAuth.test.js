import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDashboardAuth,
  DASHBOARD_COOKIE_NAME,
  formatSessionCookie,
  getDashboardToken,
  isDashboardPagePath,
  renderDashboardLoginPage,
} from './dashboardAuth.js';

function fakeReq({ cookie = '', auth = '', proto = 'http', secure = false } = {}) {
  return {
    secure,
    get(name) {
      const k = name.toLowerCase();
      if (k === 'cookie') return cookie;
      if (k === 'authorization') return auth;
      if (k === 'x-forwarded-proto') return proto;
      return '';
    },
  };
}

test('renderDashboardLoginPage adopts upstream showcase copy while omitting client/vendor/skill names and PIN length hints', () => {
  const html = renderDashboardLoginPage({ configured: true });
  assert.match(html, /Bienvenue dans votre espace/);
  assert.match(html, /Vos files et vos agents, en un coup d’œil\./);
  assert.match(html, /Transformez les indicateurs en décisions\./);
  assert.match(html, /Anticipez les dépassements avant qu’ils ne surviennent\./);
  assert.match(html, /Utilisez le code PIN fourni par votre administrateur WFM\./);
  assert.equal((html.match(/Pilotage VCC/g) || []).length <= 4, true);
  assert.equal((html.match(/Temps Réel/g) || []).length <= 2, true);
  assert.match(html, /\/api\/dashboard\/auth\/login/);
  assert.match(html, /X-Requested-With/);
  assert.match(html, /href="\/pauses"/);
  assert.match(html, /href="\/admin"/);
  assert.doesNotMatch(html, /Auchan|Vonage/i);
  assert.doesNotMatch(html, /Centre de Contacts/i);
  assert.doesNotMatch(html, /\b(HYPER|DRIVE|SAV|MAIL)\b|Lot 4|File Chat|Callback|comp[eé]tences/i);
  assert.doesNotMatch(html, /6 chiffres|maxlength="6"|pin-slots|0 \/ 6|—|••••••/i);
  assert.equal(isDashboardPagePath('/'), true);
  assert.equal(isDashboardPagePath('/dashboard'), true);
  assert.equal(isDashboardPagePath('/pauses'), false);
  assert.equal(isDashboardPagePath('/admin'), false);
});

test('formatSessionCookie uses SameSite=None; Partitioned; Secure on HTTPS iframe', () => {
  const httpsCk = formatSessionCookie('tok123', fakeReq({ proto: 'https' }));
  assert.match(httpsCk, /vcc_dashboard_session=tok123/);
  assert.match(httpsCk, /HttpOnly/);
  assert.match(httpsCk, /Secure/);
  assert.match(httpsCk, /SameSite=None/);
  assert.match(httpsCk, /Partitioned/);

  const httpCk = formatSessionCookie('tok123', fakeReq({ proto: 'http' }));
  assert.match(httpCk, /SameSite=Lax/);
  assert.equal(/Secure/.test(httpCk), false);
});

test('dashboardAuth validates PIN via env, delegates to Worker, rate-limits, and logs out cleanly', async () => {
  let upstreamLogins = 0;
  let upstreamLogouts = 0;
  const mockWorkerAuth = {
    async login(pin) {
      upstreamLogins++;
      return pin === '654321' ? { ok: true } : { ok: false, status: 401, message: 'Code PIN incorrect.' };
    },
    logout() {
      upstreamLogouts++;
    },
  };

  // Delegated mode (no env DASHBOARD_PIN)
  const auth = createDashboardAuth({ workerAuth: mockWorkerAuth, env: {} });
  const badFormat = await auth.loginWithPin('abc', '1.1.1.1');
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.status, 401);
  assert.equal(upstreamLogins, 0);

  const wrong = await auth.loginWithPin('111111', '1.1.1.1');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.status, 401);
  assert.equal(upstreamLogins, 1);

  const ok = await auth.loginWithPin('654321', '1.1.1.1');
  assert.equal(ok.ok, true);
  assert.equal(upstreamLogins, 2);

  const tok = ok.session.token;
  assert.equal(getDashboardToken(fakeReq({ cookie: `${DASHBOARD_COOKIE_NAME}=${tok}` })), tok);
  assert.equal(auth.isRequestAuthorized(fakeReq({ cookie: `${DASHBOARD_COOKIE_NAME}=${tok}` })), true);
  assert.equal(auth.isRequestAuthorized(fakeReq({ auth: `Bearer ${tok}` })), true);
  assert.equal(auth.isRequestAuthorized(fakeReq({ cookie: `${DASHBOARD_COOKIE_NAME}=wrong` })), false);

  auth.logout(fakeReq({ cookie: `${DASHBOARD_COOKIE_NAME}=${tok}` }));
  assert.equal(auth.isRequestAuthorized(fakeReq({ cookie: `${DASHBOARD_COOKIE_NAME}=${tok}` })), false);
  assert.equal(upstreamLogouts, 1);

  // Rate limit after 10 failures on same IP
  const envAuth = createDashboardAuth({ workerAuth: mockWorkerAuth, env: { DASHBOARD_PIN: '654321' } });
  for (let i = 0; i < 10; i++) {
    const r = await envAuth.loginWithPin('000000', '2.2.2.2');
    assert.equal(r.status, 401);
  }
  const limited = await envAuth.loginWithPin('654321', '2.2.2.2');
  assert.equal(limited.ok, false);
  assert.equal(limited.status, 429);
});
