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
    ? `<form id="pin-form">
  <label for="pin">Code PIN à 6 chiffres</label>
  <input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="current-password" required autofocus>
  <button type="submit">Accéder au dashboard</button>
  <p id="error" role="alert"></p>
</form>
<script>
document.getElementById('pin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = document.getElementById('error');
  error.textContent = '';
  const response = await fetch('/api/dashboard/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: document.getElementById('pin').value }),
  });
  if (response.ok) {
    window.location.reload();
    return;
  }
  const result = await response.json().catch(() => ({}));
  error.textContent = result.message || 'Code PIN incorrect.';
});
</script>`
    : `<p class="error">Le PIN du dashboard n’est pas configuré. Définissez la variable secrète <strong>DASHBOARD_PIN</strong> avec un code à 6 chiffres.</p>`;
  return new Response(`<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Accès Dashboard — Pilotage VCC</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7f6;color:#17352d;font-family:system-ui,sans-serif}
    main{width:min(92vw,380px);padding:30px;background:#fff;border:1px solid #d8e5df;border-radius:16px;box-shadow:0 12px 35px #17352d18}
    h1{font-size:21px;margin:0 0 8px} p{color:#58716a;line-height:1.5} label{display:block;font-size:13px;font-weight:700;margin:20px 0 7px}
    input{box-sizing:border-box;width:100%;padding:12px;font-size:22px;letter-spacing:5px;border:1px solid #9fb8ae;border-radius:9px}
    button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:9px;background:#087f5b;color:#fff;font-weight:800;cursor:pointer}
    #error,.error{color:#b42318;min-height:20px;font-size:13px}
  </style>
</head>
<body><main><h1>Pilotage VCC</h1><p>Accès réservé aux administrateurs WFM.</p>${form}</main></body>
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
