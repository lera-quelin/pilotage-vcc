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
    <span class="btn-label">Accéder au dashboard</span>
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
  <meta name="description" content="Portail d’accès sécurisé au tableau de bord Pilotage VCC.">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>🪁</text></svg>">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --canvas: #f1f5f9;
      --surface: #ffffff;
      --soft: #f8fafc;
      --navy-950: #031926;
      --navy-900: #07293c;
      --navy-800: #0d4059;
      --accent: #0f766e;
      --accent-hover: #0d665f;
      --mint: #29e3c6;
      --sky: #38bdf8;
      --text: #0f172a;
      --text-2: #334155;
      --muted: #64748b;
      --border: #e2e8f0;
      --error: #b91c1c;
      --ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);
      --ease-spring: cubic-bezier(0.22, 1, 0.36, 1);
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
      grid-template-columns: minmax(0, 1.14fr) minmax(0, 0.86fr);
    }

    /* ── Left Kinetic Topographic Stage ── */
    .ops-stage {
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 28px;
      padding: 40px 52px;
      color: #f8fafc;
      background:
        radial-gradient(920px circle at 12% 8%, rgba(41, 227, 198, .12), transparent 56%),
        radial-gradient(760px circle at 88% 82%, rgba(56, 189, 248, .13), transparent 58%),
        linear-gradient(156deg, var(--navy-950) 0%, var(--navy-900) 54%, var(--navy-800) 100%);
    }
    #kinetic-canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    .ops-astrolabe {
      position: absolute;
      right: -140px;
      top: -140px;
      width: 440px;
      height: 440px;
      pointer-events: none;
      opacity: .42;
      animation: astrolabeSpin 56s linear infinite;
    }
    @keyframes astrolabeSpin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .ops-grain {
      position: absolute;
      inset: 0;
      pointer-events: none;
      opacity: .032;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    }

    .ops-head, .ops-center, .ops-foot { position: relative; z-index: 2; }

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
    .brand-mark {
      width: 42px;
      height: 42px;
      flex: none;
      transition: transform .45s var(--ease-spring);
    }
    .brand-id:hover .brand-mark { transform: rotate(-12deg) scale(1.05); }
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
      max-width: 576px;
      margin: auto 0;
    }
    .stage-hero-slot {
      min-height: 158px;
      display: grid;
    }
    .stage-hero {
      grid-area: 1 / 1;
      opacity: 0;
      filter: blur(4px);
      transform: translateY(10px);
      pointer-events: none;
      transition: opacity .36s var(--ease-out-expo), transform .36s var(--ease-out-expo), filter .36s var(--ease-out-expo);
    }
    .stage-hero.is-active {
      opacity: 1;
      filter: blur(0);
      transform: translateY(0);
      pointer-events: auto;
    }
    .ops-kicker {
      color: var(--mint);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: .04em;
    }
    .ops-title {
      margin-top: 11px;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: clamp(28px, 2.8vw, 39px);
      font-weight: 800;
      line-height: 1.14;
      letter-spacing: -.028em;
      color: #ffffff;
      text-wrap: balance;
    }
    .ops-lead {
      margin-top: 12px;
      color: #cbd5e1;
      font-size: 15px;
      line-height: 1.6;
      max-width: 508px;
    }

    /* Morphing glider tab switcher */
    .stage-tabs {
      position: relative;
      display: inline-flex;
      gap: 2px;
      margin-top: 24px;
      padding: 4px;
      border-radius: 11px;
      background: rgba(3, 25, 38, .66);
      border: 1px solid rgba(255, 255, 255, .12);
      backdrop-filter: blur(12px);
    }
    .tab-glider {
      position: absolute;
      left: 0;
      top: 4px;
      bottom: 4px;
      border-radius: 8px;
      background: linear-gradient(135deg, rgba(41, 227, 198, .22), rgba(56, 189, 248, .16));
      box-shadow: inset 0 0 0 1px rgba(41, 227, 198, .42), 0 4px 14px rgba(3, 25, 38, .45);
      transition: transform .34s var(--ease-spring), width .34s var(--ease-spring);
      pointer-events: none;
    }
    .stage-tab {
      position: relative;
      z-index: 1;
      border: 0;
      background: transparent;
      color: #94a3b8;
      font-family: 'DM Sans', sans-serif;
      font-size: 12.5px;
      font-weight: 600;
      padding: 7px 14px;
      border-radius: 8px;
      cursor: pointer;
      white-space: nowrap;
      transition: color .2s ease;
    }
    .stage-tab:hover { color: #e2e8f0; }
    .stage-tab:focus-visible {
      outline: 2px solid var(--mint);
      outline-offset: 2px;
    }
    .stage-tab.is-active { color: #ffffff; }

    /* Interactive 3D tilt & pointer-spotlight telemetry card */
    .stage-perspective {
      margin-top: 14px;
      perspective: 1200px;
    }
    .stage-card {
      position: relative;
      overflow: hidden;
      padding: 20px 22px 22px;
      border-radius: 15px;
      background: rgba(4, 27, 40, .74);
      border: 1px solid rgba(255, 255, 255, .13);
      backdrop-filter: blur(18px) saturate(135%);
      box-shadow: 0 24px 48px rgba(2, 14, 22, .46), inset 0 1px 0 rgba(255, 255, 255, .08);
      min-height: 222px;
      transform-style: preserve-3d;
      transform: rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg));
      transition: transform .32s var(--ease-out-expo), border-color .25s ease;
      --mx: 50%;
      --my: 50%;
    }
    .stage-card::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      padding: 1px;
      background: radial-gradient(340px circle at var(--mx) var(--my), rgba(41, 227, 198, .58), rgba(56, 189, 248, .22) 38%, transparent 70%);
      -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
      -webkit-mask-composite: xor;
      mask-composite: exclude;
      pointer-events: none;
      opacity: var(--glow, 0);
      transition: opacity .28s ease;
    }
    .stage-card::after {
      content: '';
      position: absolute;
      inset: 0;
      background: radial-gradient(420px circle at var(--mx) var(--my), rgba(41, 227, 198, .065), transparent 60%);
      pointer-events: none;
      opacity: var(--glow, 0);
      transition: opacity .28s ease;
    }
    .stage-card:hover { --glow: 1; }

    .stage-progress {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 2px;
      background: linear-gradient(90deg, var(--mint), var(--sky));
      transform-origin: left center;
      transform: scaleX(0);
      opacity: .75;
    }
    .stage-progress.running {
      animation: stageProgress 6.5s linear forwards;
    }
    .stage-card.paused .stage-progress.running {
      animation-play-state: paused;
    }
    @keyframes stageProgress {
      from { transform: scaleX(0); }
      to { transform: scaleX(1); }
    }

    .stage-pane {
      position: relative;
      z-index: 1;
      display: none;
    }
    .stage-pane.is-active {
      display: block;
      animation: paneEnter .36s var(--ease-out-expo) both;
    }
    @keyframes paneEnter {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .pane-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, .09);
    }
    .pane-title-group {
      display: flex;
      align-items: center;
      gap: 12px;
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
      white-space: nowrap;
    }

    /* Pane 1: Live Spline Sparkline + Animated Spring Bars */
    .spark-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .spark-svg {
      width: 84px;
      height: 22px;
      overflow: visible;
    }
    .spark-line {
      fill: none;
      stroke: var(--mint);
      stroke-width: 1.75;
      stroke-linecap: round;
      stroke-linejoin: round;
      stroke-dasharray: 160;
      stroke-dashoffset: 160;
    }
    .stage-pane.is-active .spark-line {
      animation: drawStroke .95s var(--ease-out-expo) forwards;
    }
    .spark-area {
      opacity: 0;
    }
    .stage-pane.is-active .spark-area {
      animation: fadeIn .8s ease .2s forwards;
    }
    @keyframes drawStroke { to { stroke-dashoffset: 0; } }
    @keyframes fadeIn { to { opacity: 1; } }

    .comp-rows {
      display: grid;
      gap: 12px;
      margin-top: 15px;
    }
    .comp-row {
      display: grid;
      grid-template-columns: 114px 1fr minmax(92px, auto);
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
      background: rgba(255, 255, 255, .08);
      overflow: hidden;
    }
    .comp-fill {
      display: block;
      height: 100%;
      border-radius: 4px;
      transform-origin: left center;
      transform: scaleX(0);
    }
    .stage-pane.is-active .comp-fill {
      animation: fillSweep .72s var(--ease-out-expo) var(--d, 0ms) forwards;
    }
    @keyframes fillSweep {
      from { transform: scaleX(0); }
      to { transform: scaleX(1); }
    }
    .comp-val {
      text-align: right;
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 11.5px;
      color: #cbd5e1;
      white-space: nowrap;
    }

    /* Pane 2: Performance KPI Matrix with Animated Precision Arcs */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      margin-top: 10px;
    }
    .kpi-cell {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 13px 16px 13px 0;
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
      margin-top: 4px;
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 18px;
      font-weight: 700;
      color: #ffffff;
      white-space: nowrap;
    }
    .kpi-value.mint { color: var(--mint); }
    .kpi-ring {
      width: 34px;
      height: 34px;
      flex: none;
      transform: rotate(-90deg);
    }
    .kpi-ring-bg {
      fill: none;
      stroke: rgba(255, 255, 255, .10);
      stroke-width: 2.75;
    }
    .kpi-ring-fg {
      fill: none;
      stroke-width: 2.75;
      stroke-linecap: round;
      stroke-dasharray: 88;
      stroke-dashoffset: 88;
    }
    .stage-pane.is-active .kpi-ring-fg {
      animation: ringSweep .9s var(--ease-out-expo) var(--d, 80ms) forwards;
    }
    @keyframes ringSweep {
      to { stroke-dashoffset: var(--to, 12); }
    }

    /* Pane 3: Alertes + Concentric Radar Sweep SVG */
    .radar-badge {
      width: 24px;
      height: 24px;
      flex: none;
    }
    .radar-sweep {
      transform-origin: 12px 12px;
      animation: radarRot 3.6s linear infinite;
    }
    @keyframes radarRot {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .alert-list {
      display: grid;
      gap: 14px;
      margin-top: 16px;
    }
    .alert-row {
      display: grid;
      grid-template-columns: 1fr auto;
      align-items: center;
      gap: 14px;
      font-size: 12.5px;
      color: #e2e8f0;
      opacity: 0;
      transform: translateX(-8px);
    }
    .stage-pane.is-active .alert-row {
      animation: rowReveal .42s var(--ease-out-expo) var(--d, 0ms) forwards;
    }
    @keyframes rowReveal {
      to { opacity: 1; transform: translateX(0); }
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

    /* ── Right Auth Panel (Studio Precision) ── */
    .auth-panel {
      position: relative;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      padding: 44px 48px;
      background:
        radial-gradient(560px circle at 86% 12%, rgba(41, 227, 198, .08), transparent 60%),
        radial-gradient(480px circle at 10% 90%, rgba(15, 118, 110, .06), transparent 60%),
        var(--surface);
      border-left: 1px solid var(--border);
    }
    .auth-card {
      width: 100%;
      max-width: 416px;
    }
    .auth-stagger {
      opacity: 0;
      transform: translateY(10px);
      animation: staggerIn .46s var(--ease-out-expo) var(--stagger, 0ms) forwards;
    }
    @keyframes staggerIn {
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
      font-size: 31px;
      font-weight: 800;
      line-height: 1.16;
      letter-spacing: -.028em;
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
      transition: color .2s ease, transform .2s var(--ease-spring);
    }
    .input-wrap:focus-within .input-icon {
      color: var(--accent);
      transform: translateY(-50%) scale(1.06);
    }
    .input-wrap input {
      width: 100%;
      min-height: 52px;
      padding: 12px 48px 12px 44px;
      border: 1.5px solid #cbd5e1;
      border-radius: 11px;
      background: #ffffff;
      color: var(--text);
      font-family: 'JetBrains Mono', monospace;
      font-variant-numeric: tabular-nums;
      font-size: 19px;
      font-weight: 600;
      letter-spacing: .24em;
      outline: none;
      transition: border-color .18s ease, box-shadow .22s ease, background .18s ease;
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
      box-shadow: 0 0 0 4px rgba(15, 118, 110, .13);
    }
    .pin-toggle {
      position: absolute;
      right: 10px;
      top: 50%;
      transform: translateY(-50%);
      width: 34px;
      height: 34px;
      display: grid;
      place-items: center;
      border: 0;
      border-radius: 8px;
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
      position: relative;
      overflow: hidden;
      width: 100%;
      min-height: 48px;
      margin-top: 18px;
      padding: 12px 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 9px;
      border: 0;
      border-radius: 11px;
      background: linear-gradient(135deg, #0f766e 0%, #0b5d57 100%);
      color: #ffffff;
      font-family: 'Plus Jakarta Sans', sans-serif;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
      box-shadow: 0 6px 16px rgba(15, 118, 110, .20), inset 0 1px 0 rgba(255, 255, 255, .18);
      transition: transform .2s var(--ease-spring), box-shadow .2s ease, filter .2s ease;
    }
    .login-btn::after {
      content: '';
      position: absolute;
      inset: 0;
      background: linear-gradient(110deg, transparent 22%, rgba(255, 255, 255, .24) 48%, transparent 72%);
      transform: translateX(-115%);
      transition: transform .62s var(--ease-out-expo);
      pointer-events: none;
    }
    .login-btn:hover {
      transform: translateY(-1px);
      box-shadow: 0 12px 24px rgba(15, 118, 110, .26), inset 0 1px 0 rgba(255, 255, 255, .22);
      filter: brightness(1.04);
    }
    .login-btn:hover::after { transform: translateX(115%); }
    .login-btn:hover .btn-arrow { transform: translateX(3px); }
    .btn-arrow { transition: transform .2s var(--ease-spring); }
    .login-btn:active { transform: translateY(0); }
    .login-btn.loading { pointer-events: none; opacity: .82; }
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
      padding: 10px 13px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--soft);
      color: var(--text);
      text-decoration: none;
      font-size: 12.5px;
      font-weight: 600;
      white-space: nowrap;
      transition: border-color .18s ease, background .18s ease, color .18s ease, transform .18s var(--ease-spring);
    }
    .portal-link:hover {
      border-color: var(--accent);
      background: #f0fdfa;
      color: var(--accent);
      transform: translateY(-1px);
    }
    .pin-toggle:focus-visible,
    .login-btn:focus-visible,
    .portal-link:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .portal-link svg { color: var(--muted); flex: none; transition: transform .18s var(--ease-spring), color .18s ease; }
    .portal-link:hover svg { color: var(--accent); transform: translateX(3px); }

    body.success .auth-card { animation: successPulse .42s ease; }
    @keyframes successPulse { 50% { transform: scale(1.015); } }

    @media (max-width: 980px) {
      .welcome-shell { grid-template-columns: 1fr; }
      .ops-stage { display: none; }
      .auth-panel {
        min-height: 100vh;
        padding: 24px 18px;
        border-left: 0;
        background:
          radial-gradient(480px circle at 20% 10%, rgba(41, 227, 198, .12), transparent 55%),
          var(--canvas);
      }
      .auth-card {
        padding: 28px 24px;
        border: 1px solid var(--border);
        border-radius: 16px;
        background: #ffffff;
        box-shadow: 0 16px 36px rgba(9, 48, 69, .09);
      }
      .mobile-head { display: flex; }
      .portal-links { grid-template-columns: 1fr; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
      .ops-astrolabe, .radar-sweep { animation: none !important; }
      .auth-stagger, .stage-hero, .comp-fill, .alert-row { opacity: 1 !important; transform: none !important; filter: none !important; }
    }
  </style>
</head>
<body>
  <div class="welcome-shell">
    <aside class="ops-stage" aria-label="Présentation de la console de supervision">
      <canvas id="kinetic-canvas" aria-hidden="true"></canvas>
      <svg class="ops-astrolabe" viewBox="0 0 400 400" fill="none" aria-hidden="true">
        <circle cx="200" cy="200" r="190" stroke="rgba(41, 227, 198, 0.25)" stroke-width="1" stroke-dasharray="6 10"/>
        <circle cx="200" cy="200" r="146" stroke="rgba(56, 189, 248, 0.22)" stroke-width="1"/>
        <circle cx="200" cy="200" r="102" stroke="rgba(41, 227, 198, 0.16)" stroke-width="1" stroke-dasharray="2 8"/>
      </svg>
      <div class="ops-grain" aria-hidden="true"></div>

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
          <span class="tab-glider" aria-hidden="true"></span>
          <button type="button" class="stage-tab is-active" role="tab" aria-selected="true" data-stage="live">Files &amp; Agents</button>
          <button type="button" class="stage-tab" role="tab" aria-selected="false" data-stage="performance">Performance</button>
          <button type="button" class="stage-tab" role="tab" aria-selected="false" data-stage="alertes">Alertes</button>
        </div>

        <div class="stage-perspective">
          <div class="stage-card" id="stage-card">
            <section class="stage-pane is-active" data-pane="live" aria-label="Aperçu des files et des agents">
              <div class="pane-top">
                <div class="pane-title-group">
                  <span class="pane-title">Agents actifs</span>
                  <div class="spark-wrap" aria-hidden="true">
                    <svg class="spark-svg" viewBox="0 0 84 22">
                      <defs>
                        <linearGradient id="sparkGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stop-color="rgba(41, 227, 198, 0.32)"/>
                          <stop offset="100%" stop-color="rgba(41, 227, 198, 0)"/>
                        </linearGradient>
                      </defs>
                      <path class="spark-area" d="M2,18 C12,15 18,16 26,11 C34,6 42,13 50,8 C58,3 68,9 82,4 L82,22 L2,22 Z" fill="url(#sparkGrad)"/>
                      <path class="spark-line" d="M2,18 C12,15 18,16 26,11 C34,6 42,13 50,8 C58,3 68,9 82,4"/>
                    </svg>
                  </div>
                </div>
                <span class="pane-sub"><span data-count="48" data-suffix="">48</span> / 52 en ligne</span>
              </div>
              <div class="comp-rows">
                <div class="comp-row">
                  <span class="comp-name">Disponibles</span>
                  <span class="comp-track"><span class="comp-fill" style="width:76%;background:linear-gradient(90deg,#10b981,#29e3c6);--d:40ms"></span></span>
                  <span class="comp-val" data-count="14" data-suffix=" agents">14 agents</span>
                </div>
                <div class="comp-row">
                  <span class="comp-name">En appel</span>
                  <span class="comp-track"><span class="comp-fill" style="width:88%;background:linear-gradient(90deg,#3b82f6,#38bdf8);--d:90ms"></span></span>
                  <span class="comp-val" data-count="24" data-suffix=" appels">24 appels</span>
                </div>
                <div class="comp-row">
                  <span class="comp-name">En pause</span>
                  <span class="comp-track"><span class="comp-fill" style="width:30%;background:linear-gradient(90deg,#f59e0b,#fbbf24);--d:140ms"></span></span>
                  <span class="comp-val" data-count="5" data-suffix=" agents">5 agents</span>
                </div>
                <div class="comp-row">
                  <span class="comp-name">Taux de service</span>
                  <span class="comp-track"><span class="comp-fill" style="width:94%;background:linear-gradient(90deg,#14b8a6,#29e3c6);--d:190ms"></span></span>
                  <span class="comp-val" data-count="94.2" data-decimals="1" data-suffix=" %">94,2 %</span>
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
                  <div>
                    <div class="kpi-label">Efficacité globale</div>
                    <div class="kpi-value mint" data-count="87.5" data-decimals="1" data-suffix=" %">87,5 %</div>
                  </div>
                  <svg class="kpi-ring" viewBox="0 0 34 34" aria-hidden="true">
                    <circle class="kpi-ring-bg" cx="17" cy="17" r="14"/>
                    <circle class="kpi-ring-fg" cx="17" cy="17" r="14" stroke="#29e3c6" style="--to:11;--d:60ms"/>
                  </svg>
                </div>
                <div class="kpi-cell">
                  <div>
                    <div class="kpi-label">Assiduité</div>
                    <div class="kpi-value" data-count="98.1" data-decimals="1" data-suffix=" %">98,1 %</div>
                  </div>
                  <svg class="kpi-ring" viewBox="0 0 34 34" aria-hidden="true">
                    <circle class="kpi-ring-bg" cx="17" cy="17" r="14"/>
                    <circle class="kpi-ring-fg" cx="17" cy="17" r="14" stroke="#10b981" style="--to:3;--d:120ms"/>
                  </svg>
                </div>
                <div class="kpi-cell">
                  <div>
                    <div class="kpi-label">Temps moyen</div>
                    <div class="kpi-value">3m 24s</div>
                  </div>
                  <svg class="kpi-ring" viewBox="0 0 34 34" aria-hidden="true">
                    <circle class="kpi-ring-bg" cx="17" cy="17" r="14"/>
                    <circle class="kpi-ring-fg" cx="17" cy="17" r="14" stroke="#38bdf8" style="--to:24;--d:180ms"/>
                  </svg>
                </div>
                <div class="kpi-cell">
                  <div>
                    <div class="kpi-label">Taux de service</div>
                    <div class="kpi-value" data-count="94.2" data-decimals="1" data-suffix=" %">94,2 %</div>
                  </div>
                  <svg class="kpi-ring" viewBox="0 0 34 34" aria-hidden="true">
                    <circle class="kpi-ring-bg" cx="17" cy="17" r="14"/>
                    <circle class="kpi-ring-fg" cx="17" cy="17" r="14" stroke="#29e3c6" style="--to:6;--d:240ms"/>
                  </svg>
                </div>
              </div>
            </section>

            <section class="stage-pane" data-pane="alertes" aria-label="Points de vigilance">
              <div class="pane-top">
                <div class="pane-title-group">
                  <svg class="radar-badge" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle cx="12" cy="12" r="9.5" stroke="rgba(41, 227, 198, 0.25)" stroke-width="1.2"/>
                    <circle cx="12" cy="12" r="5.5" stroke="rgba(41, 227, 198, 0.18)" stroke-width="1"/>
                    <path class="radar-sweep" d="M12 12 L12 2.5 A9.5 9.5 0 0 1 20.2 7.2 Z" fill="rgba(41, 227, 198, 0.32)"/>
                    <circle cx="12" cy="12" r="1.5" fill="#29e3c6"/>
                  </svg>
                  <span class="pane-title">Points d’attention</span>
                </div>
                <span class="pane-sub">Veille continue</span>
              </div>
              <div class="alert-list">
                <div class="alert-row" style="--d:40ms">
                  <span class="alert-title"><span class="tl-swatch" style="background:#f59e0b"></span>Pause longue détectée</span>
                  <span class="alert-meta warn">+4 min</span>
                </div>
                <div class="alert-row" style="--d:110ms">
                  <span class="alert-title"><span class="tl-swatch" style="background:#10b981"></span>File prioritaire · taux de service stable</span>
                  <span class="alert-meta ok">Nominal</span>
                </div>
                <div class="alert-row" style="--d:180ms">
                  <span class="alert-title"><span class="tl-swatch" style="background:#06b6d4"></span>Appels en attente de prise en charge</span>
                  <span class="alert-meta">5 en file</span>
                </div>
              </div>
            </section>

            <div class="stage-progress running" id="stage-progress" aria-hidden="true"></div>
          </div>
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

        <div class="auth-kicker auth-stagger" style="--stagger:40ms">Accès sécurisé</div>
        <h1 class="auth-stagger" style="--stagger:80ms">Bienvenue dans votre espace</h1>
        <p class="auth-subtitle auth-stagger" style="--stagger:120ms">Saisissez votre code PIN pour ouvrir votre console de pilotage.</p>

        <div class="auth-stagger" style="--stagger:160ms">${form}</div>

        <div class="auth-footer auth-stagger" style="--stagger:210ms">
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
    const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const opsStage = document.querySelector('.ops-stage');
    const stageCard = document.getElementById('stage-card');
    const tabs = [...document.querySelectorAll('.stage-tab')];
    const glider = document.querySelector('.tab-glider');
    const heroes = [...document.querySelectorAll('.stage-hero')];
    const panes = [...document.querySelectorAll('.stage-pane')];
    const progressEl = document.getElementById('stage-progress');

    let currentMode = 'live';
    let idx = 0;
    let paused = false;

    function positionGlider(activeTab) {
      if (!glider || !activeTab) return;
      glider.style.width = activeTab.offsetWidth + 'px';
      glider.style.transform = 'translate3d(' + activeTab.offsetLeft + 'px, 0, 0)';
    }

    function animateCounts(pane) {
      if (!pane || reducedMotion) return;
      const counters = pane.querySelectorAll('[data-count]');
      counters.forEach((el) => {
        const target = parseFloat(el.dataset.count || '0');
        const decimals = parseInt(el.dataset.decimals || '0', 10);
        const suffix = el.dataset.suffix || '';
        const duration = 560;
        const start = performance.now();
        function step(now) {
          const t = Math.min(1, (now - start) / duration);
          const eased = 1 - Math.pow(1 - t, 3);
          const val = target * eased;
          const formatted = decimals > 0
            ? val.toFixed(decimals).replace('.', ',')
            : String(Math.round(val));
          el.textContent = formatted + suffix;
          if (t < 1) requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      });
    }

    function restartProgress() {
      if (!progressEl || reducedMotion) return;
      progressEl.classList.remove('running');
      void progressEl.offsetWidth;
      progressEl.classList.add('running');
    }

    function activate(target) {
      currentMode = target;
      let activeTab = tabs[0];
      tabs.forEach((t, i) => {
        const on = t.dataset.stage === target;
        t.classList.toggle('is-active', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) {
          idx = i;
          activeTab = t;
        }
      });
      positionGlider(activeTab);
      heroes.forEach((h) => h.classList.toggle('is-active', h.dataset.hero === target));
      panes.forEach((p) => {
        const on = p.dataset.pane === target;
        p.classList.toggle('is-active', on);
        if (on) animateCounts(p);
      });
      restartProgress();
    }

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        paused = true;
        if (stageCard) stageCard.classList.add('paused');
        activate(tab.dataset.stage);
      });
    });

    if (stageCard) {
      stageCard.addEventListener('mousemove', (e) => {
        if (reducedMotion) return;
        const r = stageCard.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width;
        const py = (e.clientY - r.top) / r.height;
        stageCard.style.setProperty('--mx', (px * 100).toFixed(1) + '%');
        stageCard.style.setProperty('--my', (py * 100).toFixed(1) + '%');
        stageCard.style.setProperty('--rx', ((0.5 - py) * 5.5).toFixed(2) + 'deg');
        stageCard.style.setProperty('--ry', ((px - 0.5) * 6.5).toFixed(2) + 'deg');
      });
      stageCard.addEventListener('mouseenter', () => {
        paused = true;
        stageCard.classList.add('paused');
      });
      stageCard.addEventListener('mouseleave', () => {
        stageCard.style.setProperty('--rx', '0deg');
        stageCard.style.setProperty('--ry', '0deg');
        paused = false;
        stageCard.classList.remove('paused');
      });
    }

    window.addEventListener('resize', () => {
      positionGlider(tabs.find((t) => t.classList.contains('is-active')));
    });

    requestAnimationFrame(() => {
      positionGlider(tabs[0]);
      animateCounts(panes[0]);
    });

    setInterval(() => {
      if (paused) return;
      idx = (idx + 1) % tabs.length;
      activate(tabs[idx].dataset.stage);
    }, 6500);

    // ── Kinetic Topographic Landscape & Constellation Canvas Engine ──
    const canvas = document.getElementById('kinetic-canvas');
    if (canvas && opsStage) {
      const ctx = canvas.getContext('2d');
      let w = 0;
      let h = 0;
      let dpr = 1;
      const pointer = { x: 0.65, y: 0.4, tx: 0.65, ty: 0.4 };
      const nodes = Array.from({ length: 34 }, (_, i) => ({
        i,
        x: Math.random(),
        y: Math.random(),
        vx: (Math.random() - 0.5) * 0.0004,
        vy: (Math.random() - 0.5) * 0.0004,
        r: 1.2 + (i % 3) * 0.65,
      }));

      function resizeCanvas() {
        const rect = opsStage.getBoundingClientRect();
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        w = Math.max(1, Math.floor(rect.width));
        h = Math.max(1, Math.floor(rect.height));
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      resizeCanvas();
      window.addEventListener('resize', resizeCanvas);

      opsStage.addEventListener('mousemove', (e) => {
        const r = opsStage.getBoundingClientRect();
        pointer.tx = (e.clientX - r.left) / Math.max(1, r.width);
        pointer.ty = (e.clientY - r.top) / Math.max(1, r.height);
      });

      const waves = [
        { amp: 24, freq: 0.0052, speed: 0.00055, baseY: 0.72, stroke: 'rgba(41, 227, 198, 0.28)', fillTop: 'rgba(41, 227, 198, 0.075)' },
        { amp: 32, freq: 0.0038, speed: -0.00042, baseY: 0.79, stroke: 'rgba(56, 189, 248, 0.22)', fillTop: 'rgba(56, 189, 248, 0.06)' },
        { amp: 19, freq: 0.0068, speed: 0.00072, baseY: 0.86, stroke: 'rgba(16, 185, 129, 0.24)', fillTop: 'rgba(16, 185, 129, 0.055)' },
        { amp: 15, freq: 0.0085, speed: -0.0006, baseY: 0.92, stroke: 'rgba(41, 227, 198, 0.16)', fillTop: 'rgba(41, 227, 198, 0.04)' },
      ];

      let rafId = 0;
      function drawFrame(now) {
        if (!w || !h) return;
        ctx.clearRect(0, 0, w, h);
        pointer.x += (pointer.tx - pointer.x) * 0.06;
        pointer.y += (pointer.ty - pointer.y) * 0.06;

        // 1. Subtle interactive horizon glow
        const gx = w * pointer.x;
        const gy = h * pointer.y;
        const gGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, Math.max(w, h) * 0.55);
        gGrad.addColorStop(0, 'rgba(41, 227, 198, 0.085)');
        gGrad.addColorStop(0.45, 'rgba(56, 189, 248, 0.035)');
        gGrad.addColorStop(1, 'rgba(3, 25, 38, 0)');
        ctx.fillStyle = gGrad;
        ctx.fillRect(0, 0, w, h);

        // 2. Mode-reactive geometric constellation / sonar field
        const cx = w * 0.8;
        const cy = h * 0.22;
        if (currentMode === 'alertes') {
          for (let k = 0; k < 3; k++) {
            const phase = ((now * 0.00028) + k / 3) % 1;
            const rad = 24 + phase * 190;
            const alpha = (1 - phase) * 0.26;
            ctx.beginPath();
            ctx.arc(cx, cy, rad, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(41, 227, 198, ' + alpha.toFixed(3) + ')';
            ctx.lineWidth = 1.1;
            ctx.stroke();
          }
        }

        const pts = [];
        for (const n of nodes) {
          let tx = n.x;
          let ty = n.y;
          if (currentMode === 'live') {
            const ang = (n.i / nodes.length) * Math.PI * 2 + now * 0.00018;
            const ring = 0.09 + (n.i % 3) * 0.055;
            tx = 0.78 + Math.cos(ang) * ring * 1.15;
            ty = 0.24 + Math.sin(ang) * ring * 0.82;
          } else if (currentMode === 'performance') {
            const col = n.i % 7;
            const row = Math.floor(n.i / 7);
            tx = 0.56 + col * 0.062 + Math.sin(now * 0.0006 + row) * 0.012;
            ty = 0.14 + row * 0.055 - Math.cos(now * 0.0007 + col) * 0.018;
          } else {
            const ang = (n.i / nodes.length) * Math.PI * 2 - now * 0.00022;
            const rad = 0.06 + ((n.i * 7) % 11) * 0.015;
            tx = 0.79 + Math.cos(ang) * rad;
            ty = 0.22 + Math.sin(ang) * rad * 0.9;
          }
          n.x += (tx - n.x) * 0.035 + n.vx;
          n.y += (ty - n.y) * 0.035 + n.vy;
          const px = n.x * w + (pointer.x - 0.5) * 26;
          const py = n.y * h + (pointer.y - 0.5) * 18;
          pts.push({ x: px, y: py, r: n.r });
        }

        // Constellation edges
        ctx.lineWidth = 0.8;
        for (let i = 0; i < pts.length; i++) {
          for (let j = i + 1; j < pts.length; j++) {
            const dx = pts[i].x - pts[j].x;
            const dy = pts[i].y - pts[j].y;
            const dist = Math.hypot(dx, dy);
            if (dist < 105) {
              const alpha = (1 - dist / 105) * 0.22;
              ctx.strokeStyle = 'rgba(41, 227, 198, ' + alpha.toFixed(3) + ')';
              ctx.beginPath();
              ctx.moveTo(pts[i].x, pts[i].y);
              ctx.lineTo(pts[j].x, pts[j].y);
              ctx.stroke();
            }
          }
        }
        for (const p of pts) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(165, 243, 252, 0.55)';
          ctx.fill();
        }

        // 3. Picturesque multi-harmonic topographic signal ridges
        waves.forEach((wv, idxW) => {
          const base = h * wv.baseY;
          const phase = now * wv.speed + idxW * 1.4;
          const pointerShift = (pointer.y - 0.5) * (10 + idxW * 4);
          ctx.beginPath();
          for (let x = 0; x <= w; x += 14) {
            const y = base
              + Math.sin(x * wv.freq + phase) * wv.amp
              + Math.sin(x * wv.freq * 2.15 - phase * 0.7) * (wv.amp * 0.42)
              + Math.cos(x * wv.freq * 0.55 + phase * 0.4) * (wv.amp * 0.35)
              + pointerShift;
            if (x === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = wv.stroke;
          ctx.lineWidth = 1.25;
          ctx.stroke();

          ctx.lineTo(w, h);
          ctx.lineTo(0, h);
          ctx.closePath();
          const wg = ctx.createLinearGradient(0, base - wv.amp, 0, h);
          wg.addColorStop(0, wv.fillTop);
          wg.addColorStop(1, 'rgba(3, 25, 38, 0)');
          ctx.fillStyle = wg;
          ctx.fill();
        });

        if (!reducedMotion && !document.hidden) {
          rafId = requestAnimationFrame(drawFrame);
        }
      }

      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && !reducedMotion) {
          cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(drawFrame);
        }
      });
      rafId = requestAnimationFrame(drawFrame);
    }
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
