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
  <label for="pin">Code PIN</label>
  <div class="input-wrap">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="8" cy="15" r="4" stroke="currentColor" stroke-width="1.8"/><path d="m11 12 8-8m-3 3 3 3m-6 0 3 3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" maxlength="6" required autofocus placeholder="••••••">
  </div>
  <button type="submit" class="login-btn">
    <span>Accéder au dashboard</span>
    <svg class="btn-arrow" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>
  <p id="error" role="alert"></p>
</form>
<script>
document.getElementById('pin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = document.getElementById('error');
  const btn = document.querySelector('.login-btn');
  error.textContent = '';
  btn.classList.add('loading');
  const response = await fetch('/api/dashboard/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: document.getElementById('pin').value }),
  });
  if (response.ok) {
    document.body.classList.add('success');
    setTimeout(() => window.location.reload(), 600);
    return;
  }
  btn.classList.remove('loading');
  const result = await response.json().catch(() => ({}));
  error.textContent = result.message || 'Code PIN incorrect.';
  document.querySelector('.login-form').classList.add('shake');
  setTimeout(() => document.querySelector('.login-form').classList.remove('shake'), 500);
});
</script>`
    : `<p class="error">L’accès n’est pas encore configuré. Contactez votre administrateur WFM.</p>`;
  return new Response(`<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Bienvenue — Pilotage VCC</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --canvas: #eef3f7;
      --surface: #ffffff;
      --navy: #0b3b54;
      --navy-dark: #072638;
      --mint: #29e3c6;
      --teal: #0d9488;
      --text: #0f172a;
      --muted: #64748b;
      --border: #e1ecf3;
      --error: #b42318;
    }
    html, body { min-height: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--canvas);
      color: var(--text);
      font-family: 'DM Sans', system-ui, sans-serif;
      overflow-x: hidden;
    }
    .login-shell { min-height: 100vh; display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); }
    .brand-panel {
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 40px;
      padding: 48px;
      color: #fff;
      background:
        radial-gradient(circle at 18% 18%, rgba(41,227,198,.14) 0%, transparent 45%),
        radial-gradient(circle at 86% 84%, rgba(20,184,166,.12) 0%, transparent 48%),
        linear-gradient(155deg, #072638 0%, #0b3b54 55%, #093045 100%);
    }
    .brand-grid {
      position: absolute;
      inset: 0;
      background-image: linear-gradient(rgba(255,255,255,.04) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.04) 1px, transparent 1px);
      background-size: 32px 32px;
      mask-image: linear-gradient(to bottom, black, transparent 92%);
    }
    .brand-glow {
      position: absolute;
      top: -100px;
      right: -100px;
      width: 320px;
      height: 320px;
      border-radius: 50%;
      background: rgba(41,227,198,.12);
      filter: blur(80px);
      animation: glowFloat 12s ease-in-out infinite alternate;
    }
    @keyframes glowFloat { to { transform: translate(-40px, 60px) scale(1.1); } }
    .brand-header, .brand-footer, .slideshow { position: relative; z-index: 1; }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-mark { width: 44px; height: 44px; flex: none; }
    .brand-name { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 18px; font-weight: 700; }
    .slideshow { min-height: 360px; }
    .slide {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 32px;
      opacity: 0;
      transform: translateY(14px);
      animation: slideCycle 18s ease-in-out infinite;
    }
    .slide:nth-child(2) { animation-delay: 6s; }
    .slide:nth-child(3) { animation-delay: 12s; }
    @keyframes slideCycle {
      0% { opacity: 0; transform: translateY(14px); }
      4%, 28% { opacity: 1; transform: translateY(0); }
      34%, 100% { opacity: 0; transform: translateY(-10px); }
    }
    .slide-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--mint);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: .12em;
      text-transform: uppercase;
    }
    .slide-eyebrow::before { content: ''; width: 20px; height: 2px; border-radius: 2px; background: var(--mint); }
    .slide h2 {
      max-width: 480px;
      margin: 16px 0 12px;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: clamp(26px, 3vw, 40px);
      line-height: 1.15;
      letter-spacing: -.02em;
    }
    .slide p { max-width: 460px; color: #cbd5e1; font-size: 15px; line-height: 1.7; }
    .slide-visual {
      max-width: 420px;
      margin-top: 24px;
      padding: 16px;
      border: 1px solid rgba(255,255,255,.12);
      border-radius: 14px;
      background: rgba(255,255,255,.06);
      backdrop-filter: blur(8px);
    }
    .visual-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .visual-label { color: #e2e8f0; font-size: 12px; }
    .visual-value { color: var(--mint); font-family: 'JetBrains Mono', monospace; font-size: 20px; font-weight: 700; }
    .bars { display: flex; align-items: flex-end; gap: 6px; height: 44px; margin-top: 14px; }
    .bars span { flex: 1; border-radius: 4px 4px 2px 2px; background: linear-gradient(to top, var(--teal), var(--mint)); opacity: .75; animation: barPulse 2.4s ease-in-out infinite; }
    .bars span:nth-child(1) { height: 35%; animation-delay: 0s; }
    .bars span:nth-child(2) { height: 55%; animation-delay: .15s; }
    .bars span:nth-child(3) { height: 45%; animation-delay: .3s; }
    .bars span:nth-child(4) { height: 75%; animation-delay: .45s; }
    .bars span:nth-child(5) { height: 60%; animation-delay: .6s; }
    .bars span:nth-child(6) { height: 95%; animation-delay: .75s; }
    @keyframes barPulse { 0%, 100% { transform: scaleY(.75); opacity: .45; } 50% { transform: scaleY(1); opacity: .95; } }
    .slide-meta { display: flex; gap: 16px; margin-top: 12px; color: #94a3b8; font-size: 11px; }
    .slide-meta strong { color: #fff; font-family: 'JetBrains Mono', monospace; }
    .metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; max-width: 420px; margin-top: 20px; }
    .metric { padding: 12px; border: 1px solid rgba(255,255,255,.12); border-radius: 10px; background: rgba(255,255,255,.06); }
    .metric span { display: block; color: #94a3b8; font-size: 11px; }
    .metric strong { display: block; margin-top: 4px; color: var(--mint); font-family: 'JetBrains Mono', monospace; font-size: 18px; }
    .alert-list { display: grid; gap: 8px; max-width: 420px; margin-top: 20px; }
    .alert-item { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid rgba(255,255,255,.12); border-radius: 10px; background: rgba(255,255,255,.06); color: #e2e8f0; font-size: 12px; }
    .alert-item i { width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--mint); box-shadow: 0 0 0 4px rgba(41,227,198,.12); animation: dotPulse 2s infinite; }
    .alert-item.warn i { background: #fbbf24; box-shadow: 0 0 0 4px rgba(251,191,36,.12); }
    @keyframes dotPulse { 50% { opacity: .45; } }
    .slide-dots { position: absolute; bottom: 0; left: 0; display: flex; gap: 6px; }
    .slide-dots span { width: 18px; height: 3px; border-radius: 3px; background: rgba(255,255,255,.2); animation: dotCycle 18s linear infinite; }
    .slide-dots span:nth-child(2) { animation-delay: 6s; }
    .slide-dots span:nth-child(3) { animation-delay: 12s; }
    @keyframes dotCycle { 0%, 28% { background: var(--mint); } 34%, 100% { background: rgba(255,255,255,.2); } }
    .brand-footer { display: flex; align-items: center; gap: 8px; color: #94a3b8; font-size: 12px; }
    .brand-footer svg { flex: none; color: var(--mint); }
    .form-panel { display: flex; align-items: center; justify-content: center; padding: 48px; background: var(--surface); }
    .form-card { width: 100%; max-width: 440px; animation: cardIn .5s ease both; }
    @keyframes cardIn { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
    .mobile-brand { display: none; align-items: center; gap: 10px; margin-bottom: 24px; color: var(--navy); font-family: 'Plus Jakarta Sans', sans-serif; font-weight: 700; }
    .mobile-brand .brand-mark { width: 40px; height: 40px; }
    .eyebrow { display: inline-flex; align-items: center; padding: 6px 10px; border: 1px solid #cbfbf1; border-radius: 999px; background: #f0fdfa; color: var(--teal); font-size: 11px; font-weight: 700; }
    h1 { margin: 18px 0 10px; color: var(--navy); font-family: 'Plus Jakarta Sans', sans-serif; font-size: 30px; line-height: 1.2; letter-spacing: -.02em; }
    .subtitle { margin: 0 0 28px; color: var(--muted); font-size: 15px; line-height: 1.6; }
    .login-form label { display: block; margin-bottom: 8px; color: #334155; font-size: 13px; font-weight: 600; }
    .input-wrap { position: relative; }
    .input-wrap svg { position: absolute; left: 14px; top: 50%; transform: translateY(-50%); color: #94a3b8; pointer-events: none; }
    .input-wrap input {
      width: 100%;
      padding: 13px 14px 13px 42px;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      background: #fff;
      color: var(--text);
      font-family: 'JetBrains Mono', monospace;
      font-size: 18px;
      letter-spacing: .35em;
      outline: none;
      transition: border-color .2s, box-shadow .2s;
    }
    .input-wrap input::placeholder { color: #94a3b8; }
    .input-wrap input:focus { border-color: var(--teal); box-shadow: 0 0 0 3px rgba(13,148,136,.15); }
    .login-btn {
      width: 100%;
      margin-top: 16px;
      padding: 12px 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      border: 0;
      border-radius: 10px;
      background: var(--mint);
      color: var(--navy);
      font-family: 'DM Sans', sans-serif;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      transition: background .2s, transform .2s, box-shadow .2s;
    }
    .login-btn:hover { background: #1fd3b5; box-shadow: 0 8px 20px rgba(41,227,198,.25); transform: translateY(-1px); }
    .login-btn:active { transform: translateY(0); }
    .login-btn.loading { pointer-events: none; opacity: .75; }
    .login-btn.loading .btn-arrow { display: none; }
    .login-btn.loading::before { content: ''; width: 16px; height: 16px; border: 2px solid rgba(11,59,84,.25); border-top-color: var(--navy); border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    #error, .error { min-height: 20px; margin: 12px 0 0; color: var(--error); font-size: 13px; line-height: 1.4; }
    .login-form.shake { animation: shake .4s ease; }
    @keyframes shake { 0%, 100% { transform: translateX(0); } 25% { transform: translateX(-8px); } 75% { transform: translateX(8px); } }
    .form-note { display: flex; align-items: flex-start; gap: 8px; margin-top: 24px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: #f8fafc; color: var(--muted); font-size: 12px; line-height: 1.5; }
    .form-note svg { flex: none; margin-top: 1px; color: var(--teal); }
    body.success .form-card { animation: successPulse .6s ease; }
    @keyframes successPulse { 50% { transform: scale(1.01); } }
    @media (max-width: 960px) {
      .login-shell { grid-template-columns: 1fr; }
      .brand-panel { display: none; }
      .form-panel { min-height: 100vh; padding: 32px 24px; background: var(--canvas); }
      .form-card { padding: 32px; border: 1px solid var(--border); border-radius: 16px; background: #fff; box-shadow: 0 12px 35px rgba(11,59,84,.08); }
      .mobile-brand { display: flex; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
      .slideshow { min-height: 0; }
      .slide { position: relative; inset: auto; margin-bottom: 24px; opacity: 1; transform: none; }
      .slide-dots { display: none; }
    }
  </style>
</head>
<body>
  <div class="login-shell">
    <aside class="brand-panel" aria-label="Présentation du pilotage">
      <div class="brand-grid" aria-hidden="true"></div>
      <div class="brand-glow" aria-hidden="true"></div>
      <div class="brand-header">
        <div class="brand">
          <svg class="brand-mark" viewBox="0 0 100 100" fill="none" aria-hidden="true"><circle cx="50" cy="50" r="50" fill="#0b3b54"/><rect x="11" y="28" width="78" height="44" rx="22" fill="#29e3c6"/><circle cx="67" cy="50" r="22" fill="#ffffff"/><path d="M74 42.5A10.5 10.5 0 1 0 74 57.5" stroke="#0b3b54" stroke-width="6.5" stroke-linecap="round"/></svg>
          <span class="brand-name">Pilotage VCC</span>
        </div>
      </div>
      <div class="slideshow" aria-label="Aperçu des fonctionnalités">
        <article class="slide">
          <span class="slide-eyebrow">Pilotage temps réel</span>
          <h2>Vos files et vos agents, en un coup d’œil.</h2>
          <p>Suivez l’activité en direct et repérez rapidement les files qui ont besoin d’attention.</p>
          <div class="slide-visual">
            <div class="visual-row"><span class="visual-label">Agents actifs</span><span class="visual-value">48 / 52</span></div>
            <div class="bars" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span></div>
            <div class="slide-meta"><span>Taux de service <strong>94,2 %</strong></span><span>Appels <strong>24</strong></span></div>
          </div>
        </article>
        <article class="slide">
          <span class="slide-eyebrow">Performance</span>
          <h2>Transformez les indicateurs en décisions.</h2>
          <p>Comparez l’efficacité, l’assiduité et les temps de traitement sans changer d’outil.</p>
          <div class="metric-grid">
            <div class="metric"><span>Efficacité globale</span><strong>87,5 %</strong></div>
            <div class="metric"><span>Assiduité</span><strong>98,1 %</strong></div>
            <div class="metric"><span>Temps moyen</span><strong>3m 24s</strong></div>
            <div class="metric"><span>Taux de service</span><strong>94,2 %</strong></div>
          </div>
        </article>
        <article class="slide">
          <span class="slide-eyebrow">Alertes intelligentes</span>
          <h2>Anticipez les dépassements avant qu’ils ne surviennent.</h2>
          <p>Visualisez les pauses longues, les files saturées et les agents à accompagner.</p>
          <div class="alert-list">
            <div class="alert-item warn"><i></i><span>Pause longue détectée · Lot 4</span></div>
            <div class="alert-item"><i></i><span>File Chat · taux de service stable</span></div>
            <div class="alert-item"><i></i><span>Callback · 5 appels en attente</span></div>
          </div>
        </article>
        <div class="slide-dots" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
      <div class="brand-footer">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8"/><path d="M12 7v5l3 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span>Données temps réel · Accès réservé aux managers</span>
      </div>
    </aside>
    <main class="form-panel">
      <div class="form-card">
        <div class="mobile-brand">
          <svg class="brand-mark" viewBox="0 0 100 100" fill="none" aria-hidden="true"><circle cx="50" cy="50" r="50" fill="#0b3b54"/><rect x="11" y="28" width="78" height="44" rx="22" fill="#29e3c6"/><circle cx="67" cy="50" r="22" fill="#ffffff"/><path d="M74 42.5A10.5 10.5 0 1 0 74 57.5" stroke="#0b3b54" stroke-width="6.5" stroke-linecap="round"/></svg>
          <span>Pilotage VCC</span>
        </div>
        <span class="eyebrow">Accès sécurisé · Code PIN</span>
        <h1>Bienvenue sur Pilotage VCC</h1>
        <p class="subtitle">Connectez-vous pour accéder à votre espace de pilotage temps réel.</p>
        ${form}
        <div class="form-note">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="10" width="14" height="10" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M8 10V7a4 4 0 0 1 8 0v3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          <span>Utilisez le code PIN fourni par votre administrateur WFM.</span>
        </div>
      </div>
    </main>
  </div>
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
