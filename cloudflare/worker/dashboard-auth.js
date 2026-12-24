import crypto from "node:crypto";

const COOKIE_NAME = "vcc_dashboard_session";
const SESSION_TTL_S = 8 * 60 * 60;
const SESSION_PREFIX = "dashboard_session:";
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const attempts = new Map();

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function configuredPin(env) {
  const pin = String(env.DASHBOARD_PIN || "").trim();
  return /^\d{6}$/.test(pin) ? pin : "";
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function pinsEqual(a, b) {
  const left = crypto.createHash("sha256").update(String(a || "")).digest();
  const right = crypto.createHash("sha256").update(String(b || "")).digest();
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function cookieValue(request, name) {
  const cookies = String(request.headers.get("cookie") || "").split(";");
  for (const entry of cookies) {
    const [key, ...rest] = entry.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

function bearerToken(request) {
  const auth = String(request.headers.get("authorization") || "");
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

export function getDashboardToken(request) {
  return cookieValue(request, COOKIE_NAME) || bearerToken(request);
}

function clientIp(request) {
  return String(request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown")
    .split(",")[0]
    .trim();
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  return Boolean(entry && entry.resetAt > now && entry.count >= LOGIN_MAX_FAILURES);
}

function recordFailure(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt <= now) attempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  else entry.count++;
}

function clearFailures(ip) {
  attempts.delete(ip);
}

export async function isDashboardSessionValid(env, token) {
  if (!token || !env.STATE_KV) return false;
  try {
    const raw = await env.STATE_KV.get(SESSION_PREFIX + hashToken(token), "text");
    if (!raw) return false;
    const session = JSON.parse(raw);
    return Number(session.expiresAt) > Date.now();
  } catch {
    return false;
  }
}

export async function isDashboardRequestAuthorized(env, request) {
  return isDashboardSessionValid(env, getDashboardToken(request));
}

async function createSession(env) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + SESSION_TTL_S * 1000;
  await env.STATE_KV.put(SESSION_PREFIX + hashToken(token), JSON.stringify({ expiresAt }), { expirationTtl: SESSION_TTL_S });
  return { token, expiresAt };
}

async function deleteSession(env, token) {
  if (!token || !env.STATE_KV) return;
  try {
    await env.STATE_KV.delete(SESSION_PREFIX + hashToken(token));
  } catch {}
}

function sessionCookie(token, maxAge = SESSION_TTL_S) {
  return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

export function isDashboardPagePath(path) {
  return ["/", "/index.html", "/dashboard", "/dashboard.html"].includes(path);
}

export function dashboardLoginPage(env) {
  const configured = Boolean(configuredPin(env));
  const form = configured
    ? `<form id="pin-form" class="login-form">
  <div class="field-head">
    <label for="pin">Code PIN</label>
  </div>
  <div class="input-wrap">
    <svg class="input-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4" y="11" width="16" height="9" rx="2.5" stroke="currentColor" stroke-width="1.75"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>
    <input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="current-password" required autofocus placeholder="Saisir le code" aria-describedby="error">
    <button type="button" id="pin-toggle" class="pin-toggle" aria-label="Afficher le code PIN" aria-pressed="false" title="Afficher / masquer">
      <svg class="eye-open" width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.75"/></svg>
      <svg class="eye-closed" width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m3 3 18 18M10.6 10.7a2.5 2.5 0 0 0 2.8 2.8M9.9 5.2A10.7 10.7 0 0 1 12 5c6.2 0 10 7 10 7a17.6 17.6 0 0 1-3.4 4.3M6.6 6.7A17.7 17.7 0 0 0 2 12s3.8 7 10 7c1.6 0 3.1-.4 4.4-1" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
  </div>
  <button type="submit" class="login-btn">
    <span>Accéder au dashboard</span>
    <svg class="btn-arrow" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>
  <p id="error" role="alert"></p>
</form>
<script>
(() => {
  const form = document.getElementById('pin-form');
  const pinInput = document.getElementById('pin');
  const toggleBtn = document.getElementById('pin-toggle');
  const error = document.getElementById('error');
  const btn = document.querySelector('.login-btn');

  pinInput.addEventListener('input', () => {
    error.textContent = '';
    const clean = pinInput.value.replace(/\\D+/g, '');
    if (clean !== pinInput.value) pinInput.value = clean;
  });

  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const show = pinInput.type === 'password';
      pinInput.type = show ? 'text' : 'password';
      toggleBtn.classList.toggle('visible', show);
      toggleBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
      toggleBtn.setAttribute('aria-label', show ? 'Masquer le code PIN' : 'Afficher le code PIN');
      pinInput.focus();
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    btn.classList.add('loading');
    try {
      const response = await fetch('/api/dashboard/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'pilotage-vcc',
        },
        body: JSON.stringify({ pin: pinInput.value }),
      });
      if (response.ok) {
        document.body.classList.add('success');
        setTimeout(() => window.location.reload(), 420);
        return;
      }
      const result = await response.json().catch(() => ({}));
      error.textContent = result.message || 'Code PIN incorrect.';
    } catch {
      error.textContent = 'Impossible de joindre le serveur.';
    }
    btn.classList.remove('loading');
    form.classList.add('shake');
    setTimeout(() => form.classList.remove('shake'), 480);
  });
})();
</script>`
    : `<p class="error">L’accès n’est pas encore configuré. Contactez votre administrateur WFM.</p>`;

  return new Response(`<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Bienvenue · Pilotage VCC</title>
  <meta name="description" content="Portail d’accès sécurisé au tableau de bord temps réel Pilotage VCC.">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>🪁</text></svg>">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --canvas: #f2f5f9;
      --surface: #ffffff;
      --soft: #f8fafc;
      --navy-950: #062130;
      --navy-900: #093045;
      --navy-800: #0d425c;
      --accent: #0f766e;
      --accent-hover: #0d665f;
      --mint: #29e3c6;
      --text: #0f172a;
      --text-2: #334155;
      --muted: #64748b;
      --border: #e2e8f0;
      --error: #b91c1c;
    }
    html, body { min-height: 100%; }
    body {
      min-height: 100vh;
      background: var(--canvas);
      color: var(--text);
      font-family: 'DM Sans', system-ui, -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }

    .welcome-shell {
      min-height: 100vh;
      display: grid;
      grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
    }

    /* ── Left Editorial Operations Showcase ── */
    .ops-stage {
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 32px;
      padding: 44px 52px;
      color: #f8fafc;
      background:
        radial-gradient(640px circle at 14% 10%, rgba(41, 227, 198, .13), transparent 55%),
        radial-gradient(520px circle at 92% 90%, rgba(15, 118, 110, .24), transparent 58%),
        linear-gradient(158deg, var(--navy-950) 0%, var(--navy-900) 56%, var(--navy-800) 100%);
    }
    .ops-grid {
      position: absolute;
      inset: 0;
      background-image:
        linear-gradient(rgba(255, 255, 255, .035) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255, 255, 255, .035) 1px, transparent 1px);
      background-size: 36px 36px;
      mask-image: linear-gradient(180deg, rgba(0, 0, 0, .9) 0%, rgba(0, 0, 0, .15) 100%);
      pointer-events: none;
    }
    .ops-ring {
      position: absolute;
      right: -130px;
      top: -130px;
      width: 420px;
      height: 420px;
      border-radius: 50%;
      border: 1px solid rgba(41, 227, 198, .14);
      box-shadow: inset 0 0 90px rgba(41, 227, 198, .06);
      pointer-events: none;
    }
    .ops-head, .ops-center, .ops-foot { position: relative; z-index: 1; }

    .brand-lockup {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .brand-id {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .brand-mark { width: 42px; height: 42px; flex: none; }
    .brand-title {
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -.015em;
      color: #ffffff;
      white-space: nowrap;
    }
    .brand-context {
      font-size: 12.5px;
      font-weight: 500;
      color: #94a3b8;
      letter-spacing: .01em;
      white-space: nowrap;
    }

    .ops-center {
      max-width: 560px;
      margin: auto 0;
    }
    .stage-hero-slot { min-height: 162px; }
    .stage-hero { display: none; animation: paneIn .24s cubic-bezier(.16, 1, .3, 1); }
    .stage-hero.is-active { display: block; }
    .ops-kicker {
      color: var(--mint);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: .04em;
    }
    .ops-title {
      margin-top: 12px;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: clamp(28px, 2.8vw, 38px);
      font-weight: 800;
      line-height: 1.15;
      letter-spacing: -.025em;
      color: #ffffff;
      text-wrap: balance;
    }
    .ops-lead {
      margin-top: 12px;
      color: #cbd5e1;
      font-size: 15px;
      line-height: 1.62;
      max-width: 500px;
    }

    /* Interactive 3-module switcher */
    .stage-tabs {
      display: inline-flex;
      gap: 4px;
      margin-top: 26px;
      padding: 4px;
      border-radius: 10px;
      background: rgba(255, 255, 255, .07);
      border: 1px solid rgba(255, 255, 255, .10);
    }
    .stage-tab {
      border: 0;
      background: transparent;
      color: #cbd5e1;
      font-family: 'DM Sans', sans-serif;
      font-size: 12.5px;
      font-weight: 600;
      padding: 7px 13px;
      border-radius: 7px;
      cursor: pointer;
      white-space: nowrap;
      transition: background .18s ease, color .18s ease;
    }
    .stage-tab:hover { color: #ffffff; }
    .stage-tab:focus-visible {
      outline: 2px solid var(--mint);
      outline-offset: 2px;
    }
    .stage-tab.is-active {
      background: rgba(41, 227, 198, .18);
      color: #ffffff;
      box-shadow: inset 0 0 0 1px rgba(41, 227, 198, .35);
    }

    .stage-card {
      margin-top: 14px;
      padding: 20px 22px;
      border-radius: 14px;
      background: rgba(6, 33, 48, .68);
      border: 1px solid rgba(255, 255, 255, .12);
      backdrop-filter: blur(10px);
      min-height: 196px;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
    }
    .stage-pane { display: none; animation: paneIn .24s cubic-bezier(.16, 1, .3, 1); }
    .stage-pane.is-active { display: block; }
    @keyframes paneIn {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .pane-top {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, .09);
    }
    .pane-title {
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 14px;
      font-weight: 700;
      color: #ffffff;
    }
    .pane-sub {
      font-size: 11.5px;
      color: #94a3b8;
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
    }

    /* Pane 1: Files & Agents */
    .comp-rows {
      display: grid;
      gap: 12px;
      margin-top: 16px;
    }
    .comp-row {
      display: grid;
      grid-template-columns: 112px 1fr minmax(94px, auto);
      align-items: center;
      gap: 14px;
      font-size: 12px;
    }
    .comp-name {
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-weight: 600;
      color: #e2e8f0;
      white-space: nowrap;
    }
    .comp-track {
      height: 7px;
      border-radius: 4px;
      background: rgba(255, 255, 255, .09);
      overflow: hidden;
    }
    .comp-fill {
      display: block;
      height: 100%;
      border-radius: 4px;
    }
    .comp-val {
      text-align: right;
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 11.5px;
      color: #cbd5e1;
      white-space: nowrap;
    }

    /* Pane 2: Performance KPIs (single-elevation hairline grid) */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      margin-top: 12px;
    }
    .kpi-cell {
      padding: 13px 14px 13px 0;
    }
    .kpi-cell:nth-child(even) {
      padding-left: 18px;
      padding-right: 0;
      border-left: 1px solid rgba(255, 255, 255, .09);
    }
    .kpi-cell:nth-child(n+3) {
      border-top: 1px solid rgba(255, 255, 255, .09);
    }
    .kpi-label {
      font-size: 11.5px;
      color: #94a3b8;
      white-space: nowrap;
    }
    .kpi-value {
      margin-top: 5px;
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 18px;
      font-weight: 700;
      color: #ffffff;
      white-space: nowrap;
    }
    .kpi-value.mint { color: var(--mint); }

    /* Pane 3: Alertes intelligentes */
    .alert-list {
      display: grid;
      gap: 13px;
      margin-top: 16px;
    }
    .alert-row {
      display: grid;
      grid-template-columns: 1fr auto;
      align-items: center;
      gap: 14px;
      font-size: 12.5px;
      color: #e2e8f0;
    }
    .alert-title {
      display: flex;
      align-items: center;
      gap: 9px;
      font-weight: 500;
      white-space: nowrap;
    }
    .tl-swatch {
      width: 8px;
      height: 8px;
      border-radius: 2px;
      flex: none;
    }
    .alert-meta {
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 11.5px;
      color: #94a3b8;
      white-space: nowrap;
    }
    .alert-meta.warn { color: #fbbf24; }
    .alert-meta.ok { color: var(--mint); }

    .ops-foot {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      color: #94a3b8;
      font-size: 12px;
    }
    .ops-foot .sep { color: rgba(148, 163, 184, .45); }

    /* ── Right Auth Panel ── */
    .auth-panel {
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      padding: 44px 48px;
      background: var(--surface);
    }
    .auth-card {
      width: 100%;
      max-width: 420px;
      animation: cardEnter .36s cubic-bezier(.16, 1, .3, 1) both;
    }
    @keyframes cardEnter {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .mobile-head {
      display: none;
      align-items: center;
      gap: 10px;
      margin-bottom: 24px;
    }
    .mobile-head .brand-mark { width: 38px; height: 38px; }
    .mobile-head-title {
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 16px;
      font-weight: 700;
      color: var(--navy-900);
    }
    .mobile-head-sub {
      font-size: 12px;
      color: var(--muted);
    }

    .auth-kicker {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--accent);
    }
    h1 {
      margin-top: 10px;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 30px;
      font-weight: 800;
      line-height: 1.18;
      letter-spacing: -.025em;
      color: var(--navy-950);
      text-wrap: balance;
    }
    .auth-subtitle {
      margin: 10px 0 28px;
      color: var(--muted);
      font-size: 14.5px;
      line-height: 1.6;
    }

    .field-head {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      margin-bottom: 8px;
    }
    .login-form label {
      color: var(--text-2);
      font-size: 13px;
      font-weight: 600;
    }

    .input-wrap { position: relative; }
    .input-icon {
      position: absolute;
      left: 14px;
      top: 50%;
      transform: translateY(-50%);
      color: #94a3b8;
      pointer-events: none;
    }
    .input-wrap input {
      width: 100%;
      min-height: 50px;
      padding: 12px 46px 12px 42px;
      border: 1.5px solid #cbd5e1;
      border-radius: 10px;
      background: #ffffff;
      color: var(--text);
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 19px;
      font-weight: 600;
      letter-spacing: .24em;
      outline: none;
      transition: border-color .16s ease, box-shadow .16s ease;
    }
    .input-wrap input::placeholder {
      font-family: 'DM Sans', system-ui, -apple-system, sans-serif;
      font-size: 14px;
      font-weight: 400;
      letter-spacing: normal;
      color: #94a3b8;
    }
    .input-wrap input:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(15, 118, 110, .14);
    }
    .pin-toggle {
      position: absolute;
      right: 10px;
      top: 50%;
      transform: translateY(-50%);
      width: 32px;
      height: 32px;
      display: grid;
      place-items: center;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: #64748b;
      cursor: pointer;
      transition: background .15s ease, color .15s ease;
    }
    .pin-toggle:hover { background: #f1f5f9; color: var(--text); }
    .pin-toggle .eye-closed { display: none; }
    .pin-toggle.visible .eye-open { display: none; }
    .pin-toggle.visible .eye-closed { display: block; }

    .login-btn {
      width: 100%;
      min-height: 46px;
      margin-top: 18px;
      padding: 12px 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      border: 0;
      border-radius: 10px;
      background: var(--accent);
      color: #ffffff;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
      transition: background .16s ease, transform .16s ease, box-shadow .16s ease;
    }
    .login-btn:hover {
      background: var(--accent-hover);
      box-shadow: 0 8px 18px rgba(15, 118, 110, .20);
      transform: translateY(-1px);
    }
    .login-btn:active { transform: translateY(0); }
    .login-btn.loading { pointer-events: none; opacity: .78; }
    .login-btn.loading .btn-arrow { display: none; }
    .login-btn.loading::before {
      content: '';
      width: 16px;
      height: 16px;
      border: 2px solid rgba(255, 255, 255, .32);
      border-top-color: #ffffff;
      border-radius: 50%;
      animation: spin .8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    #error, .error {
      min-height: 20px;
      margin-top: 10px;
      color: var(--error);
      font-size: 13px;
      font-weight: 500;
      line-height: 1.4;
    }
    .login-form.shake { animation: shake .42s ease; }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      22% { transform: translateX(-7px); }
      55% { transform: translateX(7px); }
      80% { transform: translateX(-4px); }
    }

    .auth-footer {
      margin-top: 22px;
      padding-top: 18px;
      border-top: 1px solid var(--border);
    }
    .auth-hint {
      margin: 0 0 14px;
      color: var(--muted);
      font-size: 12.5px;
      line-height: 1.5;
    }
    .auth-footer-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 10px;
    }
    .portal-links {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .portal-link {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 9px;
      background: var(--soft);
      color: var(--text);
      text-decoration: none;
      font-size: 12.5px;
      font-weight: 600;
      white-space: nowrap;
      transition: border-color .16s ease, background .16s ease, color .16s ease;
    }
    .portal-link:hover {
      border-color: var(--accent);
      background: #f0fdfa;
      color: var(--accent);
    }
    .pin-toggle:focus-visible,
    .login-btn:focus-visible,
    .portal-link:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .portal-link svg { color: var(--muted); flex: none; transition: transform .16s ease, color .16s ease; }
    .portal-link:hover svg { color: var(--accent); transform: translateX(2px); }

    body.success .auth-card { animation: successPulse .42s ease; }
    @keyframes successPulse { 50% { transform: scale(1.01); } }

    @media (max-width: 980px) {
      .welcome-shell { grid-template-columns: 1fr; }
      .ops-stage { display: none; }
      .auth-panel {
        min-height: 100vh;
        padding: 24px 18px;
        background: var(--canvas);
      }
      .auth-card {
        padding: 28px 24px;
        border: 1px solid var(--border);
        border-radius: 16px;
        background: #ffffff;
        box-shadow: 0 12px 32px rgba(9, 48, 69, .08);
      }
      .mobile-head { display: flex; }
      .portal-links { grid-template-columns: 1fr; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
    }
  </style>
</head>
<body>
  <div class="welcome-shell">
    <aside class="ops-stage" aria-label="Présentation de la console de supervision">
      <div class="ops-grid" aria-hidden="true"></div>
      <div class="ops-ring" aria-hidden="true"></div>

      <header class="ops-head">
        <div class="brand-lockup">
          <div class="brand-id">
            <svg class="brand-mark" viewBox="0 0 100 100" fill="none" aria-hidden="true">
              <circle cx="50" cy="50" r="50" fill="#0b3b54"/>
              <rect x="11" y="28" width="78" height="44" rx="22" fill="#29e3c6"/>
              <circle cx="67" cy="50" r="22" fill="#ffffff"/>
              <path d="M74 42.5A10.5 10.5 0 1 0 74 57.5" stroke="#0b3b54" stroke-width="6.5" stroke-linecap="round"/>
            </svg>
            <span class="brand-title">Pilotage VCC</span>
          </div>
          <span class="brand-context">Temps Réel</span>
        </div>
      </header>

      <div class="ops-center">
        <div class="stage-hero-slot">
          <div class="stage-hero is-active" data-hero="live">
            <div class="ops-kicker">Activité instantanée</div>
            <h2 class="ops-title">Vos files et vos agents, en un coup d’œil.</h2>
            <p class="ops-lead">Suivez l’activité en direct et repérez rapidement les files qui ont besoin d’attention.</p>
          </div>
          <div class="stage-hero" data-hero="performance">
            <div class="ops-kicker">Performance</div>
            <h2 class="ops-title">Transformez les indicateurs en décisions.</h2>
            <p class="ops-lead">Comparez l’efficacité, l’assiduité et les temps de traitement sans changer d’outil.</p>
          </div>
          <div class="stage-hero" data-hero="alertes">
            <div class="ops-kicker">Alertes intelligentes</div>
            <h2 class="ops-title">Anticipez les dépassements avant qu’ils ne surviennent.</h2>
            <p class="ops-lead">Visualisez les pauses longues, les files saturées et les agents à accompagner.</p>
          </div>
        </div>

        <div class="stage-tabs" role="tablist" aria-label="Aperçu des modules">
          <button type="button" class="stage-tab is-active" role="tab" aria-selected="true" data-stage="live">Files &amp; Agents</button>
          <button type="button" class="stage-tab" role="tab" aria-selected="false" data-stage="performance">Performance</button>
          <button type="button" class="stage-tab" role="tab" aria-selected="false" data-stage="alertes">Alertes</button>
        </div>

        <div class="stage-card">
          <section class="stage-pane is-active" data-pane="live" aria-label="Aperçu des files et des agents">
            <div class="pane-top">
              <span class="pane-title">Agents actifs</span>
              <span class="pane-sub">48 / 52 en ligne</span>
            </div>
            <div class="comp-rows">
              <div class="comp-row">
                <span class="comp-name">Disponibles</span>
                <span class="comp-track"><span class="comp-fill" style="width:76%;background:#10b981"></span></span>
                <span class="comp-val">14 agents</span>
              </div>
              <div class="comp-row">
                <span class="comp-name">En appel</span>
                <span class="comp-track"><span class="comp-fill" style="width:88%;background:#3b82f6"></span></span>
                <span class="comp-val">24 appels</span>
              </div>
              <div class="comp-row">
                <span class="comp-name">En pause</span>
                <span class="comp-track"><span class="comp-fill" style="width:30%;background:#f59e0b"></span></span>
                <span class="comp-val">5 agents</span>
              </div>
              <div class="comp-row">
                <span class="comp-name">Taux de service</span>
                <span class="comp-track"><span class="comp-fill" style="width:94%;background:#29e3c6"></span></span>
                <span class="comp-val">94,2 %</span>
              </div>
            </div>
          </section>

          <section class="stage-pane" data-pane="performance" aria-label="Indicateurs de performance">
            <div class="pane-top">
              <span class="pane-title">Indicateurs consolidés</span>
              <span class="pane-sub">Vue unifiée</span>
            </div>
            <div class="kpi-grid">
              <div class="kpi-cell">
                <div class="kpi-label">Efficacité globale</div>
                <div class="kpi-value mint">87,5 %</div>
              </div>
              <div class="kpi-cell">
                <div class="kpi-label">Assiduité</div>
                <div class="kpi-value">98,1 %</div>
              </div>
              <div class="kpi-cell">
                <div class="kpi-label">Temps moyen</div>
                <div class="kpi-value">3m 24s</div>
              </div>
              <div class="kpi-cell">
                <div class="kpi-label">Taux de service</div>
                <div class="kpi-value">94,2 %</div>
              </div>
            </div>
          </section>

          <section class="stage-pane" data-pane="alertes" aria-label="Points de vigilance">
            <div class="pane-top">
              <span class="pane-title">Points d’attention</span>
              <span class="pane-sub">Veille continue</span>
            </div>
            <div class="alert-list">
              <div class="alert-row">
                <span class="alert-title"><span class="tl-swatch" style="background:#f59e0b"></span>Pause longue détectée</span>
                <span class="alert-meta warn">+4 min</span>
              </div>
              <div class="alert-row">
                <span class="alert-title"><span class="tl-swatch" style="background:#10b981"></span>File prioritaire · taux de service stable</span>
                <span class="alert-meta ok">Nominal</span>
              </div>
              <div class="alert-row">
                <span class="alert-title"><span class="tl-swatch" style="background:#06b6d4"></span>Appels en attente de prise en charge</span>
                <span class="alert-meta">5 en file</span>
              </div>
            </div>
          </section>
        </div>
      </div>

      <footer class="ops-foot">
        <span>Accès réservé aux managers et à l’équipe WFM</span>
      </footer>
    </aside>

    <main class="auth-panel">
      <div class="auth-card">
        <div class="mobile-head">
          <svg class="brand-mark" viewBox="0 0 100 100" fill="none" aria-hidden="true">
            <circle cx="50" cy="50" r="50" fill="#0b3b54"/>
            <rect x="11" y="28" width="78" height="44" rx="22" fill="#29e3c6"/>
            <circle cx="67" cy="50" r="22" fill="#ffffff"/>
            <path d="M74 42.5A10.5 10.5 0 1 0 74 57.5" stroke="#0b3b54" stroke-width="6.5" stroke-linecap="round"/>
          </svg>
          <div>
            <div class="mobile-head-title">Pilotage VCC</div>
            <div class="mobile-head-sub">Temps Réel</div>
          </div>
        </div>

        <div class="auth-kicker">Accès sécurisé</div>
        <h1>Bienvenue dans votre espace</h1>
        <p class="auth-subtitle">Saisissez votre code PIN pour ouvrir votre console de pilotage.</p>

        ${form}

        <div class="auth-footer">
          <p class="auth-hint">Utilisez le code PIN fourni par votre administrateur WFM.</p>
          <div class="auth-footer-label">Portails de pauses</div>
          <div class="portal-links">
            <a class="portal-link" href="/pauses">
              <span>Espace Agent</span>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </a>
            <a class="portal-link" href="/admin">
              <span>Espace Manager</span>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </a>
          </div>
        </div>
      </div>
    </main>
  </div>

  <script>
  (() => {
    const tabs = [...document.querySelectorAll('.stage-tab')];
    const heroes = [...document.querySelectorAll('.stage-hero')];
    const panes = [...document.querySelectorAll('.stage-pane')];
    const stageCard = document.querySelector('.stage-card');
    if (!tabs.length || !panes.length) return;
    let idx = 0;
    let paused = false;

    function activate(target) {
      tabs.forEach((t, i) => {
        const on = t.dataset.stage === target;
        t.classList.toggle('is-active', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) idx = i;
      });
      heroes.forEach((h) => h.classList.toggle('is-active', h.dataset.hero === target));
      panes.forEach((p) => p.classList.toggle('is-active', p.dataset.pane === target));
    }

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        paused = true;
        activate(tab.dataset.stage);
      });
    });

    if (stageCard) {
      stageCard.addEventListener('mouseenter', () => { paused = true; });
      stageCard.addEventListener('mouseleave', () => { paused = false; });
    }

    setInterval(() => {
      if (paused) return;
      idx = (idx + 1) % tabs.length;
      activate(tabs[idx].dataset.stage);
    }, 6500);
  })();
  </script>
</body>
</html>`, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate" },
  });
}
export async function handleDashboardAuth(env, request) {
  const route = new URL(request.url).pathname.slice("/api/dashboard/auth/".length).replace(/^\/+/, "");
  if (request.method === "GET" && route === "status") {
    return json({ ok: true, data: { configured: Boolean(configuredPin(env)), authenticated: await isDashboardRequestAuthorized(env, request) } });
  }
  if (request.method === "POST" && route === "login") {
    const pin = configuredPin(env);
    if (!pin) return json({ ok: false, error: "dashboard_pin_not_configured", message: "Le PIN du dashboard n’est pas configuré." }, 503);
    const ip = clientIp(request);
    if (isRateLimited(ip)) return json({ ok: false, error: "rate_limited", message: "Trop de tentatives. Réessayez dans quelques minutes." }, 429);
    const raw = await request.text();
    if (raw.length > 4096) return json({ ok: false, error: "too_large", message: "Corps de requête trop volumineux." }, 413);
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json({ ok: false, error: "bad_json", message: "JSON invalide." }, 400); }
    const candidate = String(body.pin || "").trim();
    if (!/^\d{6}$/.test(candidate) || !pinsEqual(candidate, pin)) {
      recordFailure(ip);
      return json({ ok: false, error: "invalid_pin", message: "Code PIN incorrect." }, 401);
    }
    clearFailures(ip);
    let session;
    try {
      session = await createSession(env);
    } catch {
      return json({ ok: false, error: "store_unavailable", message: "Impossible de créer la session dashboard." }, 503);
    }
    return json({ ok: true, data: { authenticated: true, expiresAt: session.expiresAt } }, 200, { "Set-Cookie": sessionCookie(session.token) });
  }
  if (request.method === "POST" && route === "logout") {
    await deleteSession(env, getDashboardToken(request));
    return json({ ok: true, data: { authenticated: false } }, 200, { "Set-Cookie": sessionCookie("", 0) });
  }
  return json({ ok: false, error: "not_found", message: "Route dashboard introuvable." }, 404);
}

export async function serveDashboard(env, request) {
  const token = getDashboardToken(request);
  if (!await isDashboardSessionValid(env, token)) return dashboardLoginPage(env);
  const url = new URL(request.url);
  url.pathname = "/index.html";
  url.search = "";
  try {
    const asset = await env.ASSETS.fetch(new Request(url.toString()));
    if (!asset.ok) return json({ ok: false, error: "dashboard_not_found", message: "Dashboard introuvable." }, 404);
    const html = await asset.text();
    const meta = `<meta name="vcc-wfm-token" content="${token}">`;
    const stamped = html.includes("</head>") ? html.replace("</head>", `${meta}\n</head>`) : meta + html;
    const headers = new Headers(asset.headers);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
    return new Response(stamped, { status: 200, headers });
  } catch {
    return json({ ok: false, error: "assets_unavailable", message: "Dashboard indisponible." }, 503);
  }
}
