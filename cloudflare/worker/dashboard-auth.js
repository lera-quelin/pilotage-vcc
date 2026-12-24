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
    <input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" required autofocus placeholder="••••••">
    <span class="input-glow"></span>
  </div>
  <button type="submit" class="login-btn">
    <span>Accéder au dashboard</span>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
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
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --bg: #0a0f1a;
      --bg-2: #0d1420;
      --card: rgba(255,255,255,0.03);
      --card-border: rgba(255,255,255,0.08);
      --text: #f1f5f9;
      --text-2: #94a3b8;
      --muted: #64748b;
      --accent: #14b8a6;
      --accent-2: #0d9488;
      --accent-glow: rgba(20,184,166,0.15);
      --ok: #10b981;
      --warn: #f59e0b;
      --err: #f43f5e;
      --info: #3b82f6;
    }
    html, body { height: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: var(--bg);
      color: var(--text);
      font-family: 'Plus Jakarta Sans', system-ui, sans-serif;
      overflow: hidden;
      position: relative;
    }
    /* Animated mesh gradient background */
    .bg-mesh {
      position: fixed;
      inset: 0;
      z-index: 0;
      background:
        radial-gradient(at 20% 30%, rgba(20,184,166,0.12) 0%, transparent 50%),
        radial-gradient(at 80% 20%, rgba(59,130,246,0.08) 0%, transparent 50%),
        radial-gradient(at 40% 80%, rgba(139,92,246,0.06) 0%, transparent 50%),
        radial-gradient(at 90% 90%, rgba(20,184,166,0.08) 0%, transparent 50%);
      animation: meshMove 20s ease-in-out infinite alternate;
    }
    @keyframes meshMove {
      0% { transform: scale(1) rotate(0deg); }
      100% { transform: scale(1.1) rotate(2deg); }
    }
    /* Grid overlay */
    .bg-grid {
      position: fixed;
      inset: 0;
      z-index: 0;
      background-image:
        linear-gradient(rgba(255,255,255,0.02) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255,255,255,0.02) 1px, transparent 1px);
      background-size: 50px 50px;
      mask-image: radial-gradient(ellipse 80% 60% at 50% 40%, black 40%, transparent 100%);
    }
    /* Floating data cards */
    .float-cards {
      position: fixed;
      inset: 0;
      z-index: 0;
      pointer-events: none;
      overflow: hidden;
    }
    .float-card {
      position: absolute;
      background: var(--card);
      border: 1px solid var(--card-border);
      border-radius: 12px;
      padding: 14px 16px;
      backdrop-filter: blur(8px);
      opacity: 0.4;
      animation: floatCard 8s ease-in-out infinite;
    }
    .float-card .fc-label {
      font-size: 10px;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-bottom: 6px;
    }
    .float-card .fc-value {
      font-family: 'JetBrains Mono', monospace;
      font-size: 20px;
      font-weight: 700;
      color: var(--text);
    }
    .float-card .fc-delta {
      font-size: 11px;
      margin-top: 4px;
    }
    .fc-delta.up { color: var(--ok); }
    .fc-delta.down { color: var(--err); }
    .fc-card-1 { top: 12%; left: 8%; animation-delay: 0s; }
    .fc-card-2 { top: 20%; right: 10%; animation-delay: -2s; }
    .fc-card-3 { bottom: 18%; left: 12%; animation-delay: -4s; }
    .fc-card-4 { bottom: 25%; right: 8%; animation-delay: -6s; }
    @keyframes floatCard {
      0%, 100% { transform: translateY(0) rotate(0deg); }
      50% { transform: translateY(-12px) rotate(1deg); }
    }
    /* Mini bar chart animation */
    .float-bars {
      position: absolute;
      bottom: 8%;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      gap: 4px;
      align-items: flex-end;
      height: 40px;
      opacity: 0.3;
    }
    .float-bars span {
      width: 6px;
      background: var(--accent);
      border-radius: 2px 2px 0 0;
      animation: barPulse 2s ease-in-out infinite;
    }
    .float-bars span:nth-child(1) { height: 30%; animation-delay: 0s; }
    .float-bars span:nth-child(2) { height: 60%; animation-delay: 0.1s; }
    .float-bars span:nth-child(3) { height: 40%; animation-delay: 0.2s; }
    .float-bars span:nth-child(4) { height: 80%; animation-delay: 0.3s; }
    .float-bars span:nth-child(5) { height: 55%; animation-delay: 0.4s; }
    .float-bars span:nth-child(6) { height: 90%; animation-delay: 0.5s; }
    .float-bars span:nth-child(7) { height: 70%; animation-delay: 0.6s; }
    .float-bars span:nth-child(8) { height: 100%; animation-delay: 0.7s; }
    @keyframes barPulse {
      0%, 100% { transform: scaleY(1); opacity: 0.6; }
      50% { transform: scaleY(1.3); opacity: 1; }
    }
    /* Live ticker */
    .live-ticker {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 1;
      background: rgba(10,15,26,0.8);
      border-bottom: 1px solid var(--card-border);
      backdrop-filter: blur(8px);
      padding: 8px 0;
      overflow: hidden;
    }
    .ticker-track {
      display: flex;
      gap: 40px;
      white-space: nowrap;
      animation: tickerScroll 30s linear infinite;
      font-family: 'JetBrains Mono', monospace;
      font-size: 11px;
      color: var(--muted);
    }
    .ticker-track span { display: inline-flex; align-items: center; gap: 6px; }
    .ticker-track .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); animation: dotPulse 2s infinite; }
    .ticker-track .dot.warn { background: var(--warn); }
    .ticker-track .dot.info { background: var(--info); }
    @keyframes tickerScroll {
      0% { transform: translateX(0); }
      100% { transform: translateX(-50%); }
    }
    @keyframes dotPulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.4; }
    }
    /* Main login card */
    main {
      position: relative;
      z-index: 2;
      width: min(92vw, 420px);
      padding: 40px;
      background: rgba(255,255,255,0.04);
      border: 1px solid var(--card-border);
      border-radius: 20px;
      backdrop-filter: blur(20px);
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);
      animation: cardIn 0.6s cubic-bezier(0.16, 1, 0.3, 1) both;
    }
    @keyframes cardIn {
      from { opacity: 0; transform: translateY(20px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .logo {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 24px;
    }
    .logo-icon {
      width: 36px;
      height: 36px;
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      border-radius: 10px;
      display: grid;
      place-items: center;
      font-size: 18px;
      box-shadow: 0 4px 15px var(--accent-glow);
    }
    .logo-text {
      font-size: 15px;
      font-weight: 700;
      color: var(--text);
    }
    .logo-text span { color: var(--accent); }
    h1 {
      font-size: 24px;
      font-weight: 800;
      margin: 0 0 8px;
      background: linear-gradient(135deg, var(--text) 30%, var(--accent) 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
    }
    .subtitle {
      color: var(--text-2);
      font-size: 14px;
      line-height: 1.6;
      margin-bottom: 28px;
    }
    .login-form label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: var(--text-2);
      margin-bottom: 8px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .input-wrap { position: relative; margin-bottom: 16px; }
    .input-wrap input {
      box-sizing: border-box;
      width: 100%;
      padding: 16px 18px;
      font-size: 24px;
      font-family: 'JetBrains Mono', monospace;
      letter-spacing: 8px;
      text-align: center;
      background: rgba(0,0,0,0.2);
      border: 1px solid var(--card-border);
      border-radius: 12px;
      color: var(--text);
      outline: none;
      transition: border-color 0.2s, box-shadow 0.2s;
    }
    .input-wrap input::placeholder { color: var(--muted); letter-spacing: 8px; }
    .input-wrap input:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-glow);
    }
    .input-glow {
      position: absolute;
      inset: -2px;
      border-radius: 14px;
      background: linear-gradient(135deg, var(--accent), transparent, var(--accent));
      opacity: 0;
      z-index: -1;
      transition: opacity 0.3s;
      filter: blur(8px);
    }
    .input-wrap input:focus ~ .input-glow { opacity: 0.3; }
    .login-btn {
      width: 100%;
      padding: 16px;
      border: 0;
      border-radius: 12px;
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      color: #fff;
      font-family: inherit;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      transition: transform 0.2s, box-shadow 0.2s;
      box-shadow: 0 4px 20px var(--accent-glow);
    }
    .login-btn:hover { transform: translateY(-2px); box-shadow: 0 8px 30px var(--accent-glow); }
    .login-btn:active { transform: translateY(0); }
    .login-btn.loading { pointer-events: none; opacity: 0.7; }
    .login-btn.loading svg { animation: spin 1s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    #error, .error {
      color: var(--err);
      min-height: 20px;
      font-size: 13px;
      margin-top: 12px;
      text-align: center;
    }
    .login-form.shake { animation: shake 0.4s ease; }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      25% { transform: translateX(-8px); }
      75% { transform: translateX(8px); }
    }
    body.success main { animation: successPulse 0.6s ease; }
    @keyframes successPulse {
      0% { transform: scale(1); }
      50% { transform: scale(1.02); box-shadow: 0 0 60px var(--accent-glow); }
      100% { transform: scale(1); }
    }
    /* Stats row at bottom of card */
    .card-stats {
      display: flex;
      justify-content: center;
      gap: 24px;
      margin-top: 28px;
      padding-top: 20px;
      border-top: 1px solid var(--card-border);
    }
    .card-stat { text-align: center; }
    .card-stat .cs-value {
      font-family: 'JetBrains Mono', monospace;
      font-size: 18px;
      font-weight: 700;
      color: var(--accent);
    }
    .card-stat .cs-label {
      font-size: 10px;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-top: 2px;
    }
    @media (max-width: 640px) {
      .float-card { display: none; }
      .live-ticker { display: none; }
      main { padding: 28px; }
      h1 { font-size: 20px; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; }
    }
  </style>
</head>
<body>
  <div class="bg-mesh"></div>
  <div class="bg-grid"></div>
  <div class="live-ticker">
    <div class="ticker-track">
      <span><i class="dot"></i> Queue Appel — 12 agents actifs</span>
      <span><i class="dot info"></i> Mail — temps de traitement moyen 2m 34s</span>
      <span><i class="dot warn"></i> Pause longue détectée — Lot 4</span>
      <span><i class="dot"></i> Taux de service — 94.2%</span>
      <span><i class="dot"></i> Queue Callback — 5 en attente</span>
      <span><i class="dot info"></i> Efficacité globale — 87.5%</span>
      <span><i class="dot"></i> Assiduité — 98.1%</span>
      <span><i class="dot warn"></i> Dépassement SLA — File Chat</span>
      <span><i class="dot"></i> Queue Appel — 12 agents actifs</span>
      <span><i class="dot info"></i> Mail — temps de traitement moyen 2m 34s</span>
      <span><i class="dot warn"></i> Pause longue détectée — Lot 4</span>
      <span><i class="dot"></i> Taux de service — 94.2%</span>
      <span><i class="dot"></i> Queue Callback — 5 en attente</span>
      <span><i class="dot info"></i> Efficacité globale — 87.5%</span>
      <span><i class="dot"></i> Assiduité — 98.1%</span>
      <span><i class="dot warn"></i> Dépassement SLA — File Chat</span>
    </div>
  </div>
  <div class="float-cards">
    <div class="float-card fc-card-1">
      <div class="fc-label">Appels en cours</div>
      <div class="fc-value">24</div>
      <div class="fc-delta up">+12% vs hier</div>
    </div>
    <div class="float-card fc-card-2">
      <div class="fc-label">Taux de service</div>
      <div class="fc-value">94.2%</div>
      <div class="fc-delta up">Objectif 90%</div>
    </div>
    <div class="float-card fc-card-3">
      <div class="fc-label">Agents actifs</div>
      <div class="fc-value">48<span style="font-size:12px;color:var(--muted)">/52</span></div>
      <div class="fc-delta up">92% présence</div>
    </div>
    <div class="float-card fc-card-4">
      <div class="fc-label">Temps moyen</div>
      <div class="fc-value">3m 24s</div>
      <div class="fc-delta down">-8s vs moyenne</div>
    </div>
    <div class="float-bars">
      <span></span><span></span><span></span><span></span>
      <span></span><span></span><span></span><span></span>
    </div>
  </div>
  <main>
    <div class="logo">
      <div class="logo-icon">🪁</div>
      <div class="logo-text">Pilotage <span>VCC</span></div>
    </div>
    <h1>Bienvenue sur Pilotage VCC</h1>
    <p class="subtitle">Tableau de bord temps réel — supervision des queues, agents et performance.</p>
    ${form}
    <div class="card-stats">
      <div class="card-stat">
        <div class="cs-value">24/7</div>
        <div class="cs-label">Monitoring</div>
      </div>
      <div class="card-stat">
        <div class="cs-value">52</div>
        <div class="cs-label">Agents</div>
      </div>
      <div class="card-stat">
        <div class="cs-value">6</div>
        <div class="cs-label">Files</div>
      </div>
    </div>
  </main>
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
