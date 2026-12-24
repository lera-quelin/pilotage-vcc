import crypto from 'node:crypto';
import { renderWelcomePage } from './welcomePage.js';

export const DASHBOARD_COOKIE_NAME = 'vcc_dashboard_session';
const SESSION_TTL_S = 8 * 60 * 60;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function pinsEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a || '')).digest();
  const right = crypto.createHash('sha256').update(String(b || '')).digest();
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function cookieValue(req, name) {
  const raw = String(req.get?.('cookie') || req.headers?.cookie || '');
  for (const entry of raw.split(';')) {
    const idx = entry.indexOf('=');
    if (idx <= 0) continue;
    if (entry.slice(0, idx).trim() === name) {
      return entry.slice(idx + 1).trim();
    }
  }
  return '';
}

function bearerToken(req) {
  const auth = String(req.get?.('authorization') || req.headers?.authorization || '');
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

export function getDashboardToken(req) {
  return cookieValue(req, DASHBOARD_COOKIE_NAME) || bearerToken(req);
}

export function isDashboardPagePath(pathname) {
  return ['/', '/index.html', '/dashboard', '/dashboard.html'].includes(pathname);
}

function isHttpsRequest(req) {
  const proto = String(req.get?.('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.secure || proto === 'https');
}

export function formatSessionCookie(token, req, maxAge = SESSION_TTL_S) {
  if (isHttpsRequest(req)) {
    return `${DASHBOARD_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${maxAge}`;
  }
  return `${DASHBOARD_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function renderDashboardLoginPage(options = {}) {
  return renderWelcomePage(options);
}

/**
 * In-memory session store + rate limiter for dashboard PIN authentication.
 * Only SHA-256 hashes of session tokens are stored.
 */
export function createDashboardAuth({ workerAuth, env = process.env } = {}) {
  const sessions = new Map();
  const attempts = new Map();

  function configuredEnvPin() {
    const pin = String(env?.DASHBOARD_PIN || '').trim();
    return /^\d{6}$/.test(pin) ? pin : '';
  }

  function isRateLimited(ip) {
    const now = Date.now();
    const entry = attempts.get(ip);
    return Boolean(entry && entry.resetAt > now && entry.count >= LOGIN_MAX_FAILURES);
  }

  function recordFailure(ip) {
    const now = Date.now();
    const entry = attempts.get(ip);
    if (!entry || entry.resetAt <= now) {
      attempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      entry.count++;
    }
  }

  function clearFailures(ip) {
    attempts.delete(ip);
  }

  function pruneExpired() {
    const now = Date.now();
    for (const [k, s] of sessions.entries()) {
      if (Number(s.expiresAt) <= now) sessions.delete(k);
    }
  }

  function createSession() {
    pruneExpired();
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + SESSION_TTL_S * 1000;
    sessions.set(hashToken(token), { expiresAt });
    return { token, expiresAt };
  }

  function isSessionValid(token) {
    if (!token) return false;
    const entry = sessions.get(hashToken(token));
    if (!entry) return false;
    if (Number(entry.expiresAt) <= Date.now()) {
      sessions.delete(hashToken(token));
      return false;
    }
    return true;
  }

  function isRequestAuthorized(req) {
    return isSessionValid(getDashboardToken(req));
  }

  function deleteSession(token) {
    if (!token) return;
    sessions.delete(hashToken(token));
  }

  async function loginWithPin(rawPin, ip = 'unknown') {
    if (isRateLimited(ip)) {
      return { ok: false, status: 429, error: 'rate_limited', message: 'Trop de tentatives. Réessayez dans quelques minutes.' };
    }
    const candidate = String(rawPin ?? '').trim();
    if (!/^\d{6}$/.test(candidate)) {
      recordFailure(ip);
      return { ok: false, status: 401, error: 'invalid_pin', message: 'Code PIN incorrect.' };
    }

    const envPin = configuredEnvPin();
    if (envPin) {
      if (!pinsEqual(candidate, envPin)) {
        recordFailure(ip);
        return { ok: false, status: 401, error: 'invalid_pin', message: 'Code PIN incorrect.' };
      }
      if (workerAuth) {
        const upstream = await workerAuth.login(candidate);
        if (!upstream.ok) {
          if (upstream.status === 401) {
            recordFailure(ip);
            return { ok: false, status: 401, error: 'invalid_pin', message: upstream.message || 'Code PIN incorrect.' };
          }
          return { ok: false, status: upstream.status || 502, error: 'upstream_auth_failed', message: upstream.message || 'Connexion Worker impossible.' };
        }
      }
    } else {
      if (!workerAuth) {
        return { ok: false, status: 503, error: 'dashboard_pin_not_configured', message: 'Le PIN du dashboard n’est pas configuré.' };
      }
      const upstream = await workerAuth.login(candidate);
      if (!upstream.ok) {
        if (upstream.status === 401) recordFailure(ip);
        return { ok: false, status: upstream.status || 401, error: upstream.status === 401 ? 'invalid_pin' : 'upstream_auth_failed', message: upstream.message || 'Code PIN incorrect.' };
      }
    }

    clearFailures(ip);
    const session = createSession();
    return { ok: true, status: 200, session };
  }

  function logout(req) {
    deleteSession(getDashboardToken(req));
    if (workerAuth && typeof workerAuth.logout === 'function' && sessions.size === 0) {
      workerAuth.logout();
    }
  }

  return {
    createSession,
    isSessionValid,
    isRequestAuthorized,
    deleteSession,
    loginWithPin,
    logout,
    getStatus(req) {
      return {
        ok: true,
        data: {
          configured: true,
          configuredFromEnv: Boolean(configuredEnvPin()),
          authenticated: isRequestAuthorized(req),
        },
      };
    },
  };
}
