/**
 * Server-side session manager for the authenticated Cloudflare Worker.
 * Keeps DASHBOARD_PIN and upstream session cookies strictly in server memory;
 * never logs or exposes credentials or upstream cookies to browsers.
 */
export function createWorkerAuth({
  workerOrigin,
  env = process.env,
  fetchImpl = (...args) => fetch(...args),
  loginTimeoutMs = 10000,
} = {}) {
  if (!workerOrigin) {
    throw new Error('createWorkerAuth requires workerOrigin');
  }
  const baseUrl = new URL(workerOrigin);
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new Error('workerOrigin must use http or https protocol');
  }
  const origin = baseUrl.origin;

  const cookies = new Map();
  let lastAuthAt = 0;
  let lastError = null;
  let inFlightEnvLogin = null;

  function envPin() {
    return String(env?.DASHBOARD_PIN || '').trim();
  }

  function isConfigured() {
    return envPin().length > 0;
  }

  function cookieHeader() {
    if (cookies.size === 0) return '';
    return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function isAuthenticated() {
    return cookies.size > 0;
  }

  function parseAndStoreSetCookies(headers) {
    if (!headers) return 0;
    let rawList = [];
    if (typeof headers.getSetCookie === 'function') {
      rawList = headers.getSetCookie();
    } else {
      const single = headers.get('set-cookie');
      if (single) rawList = [single];
    }
    let stored = 0;
    for (const raw of rawList) {
      const firstPart = String(raw || '').split(';')[0] || '';
      const eq = firstPart.indexOf('=');
      if (eq <= 0) continue;
      const name = firstPart.slice(0, eq).trim();
      const val = firstPart.slice(eq + 1).trim();
      if (!name) continue;
      if (!val || /max-age=0/i.test(raw)) {
        cookies.delete(name);
      } else {
        cookies.set(name, val);
        stored++;
      }
    }
    return stored;
  }

  async function login(rawPin) {
    const pin = String(rawPin ?? '').trim();
    if (!pin || pin.length > 64) {
      return { ok: false, status: 400, message: 'Code PIN requis.' };
    }
    try {
      const res = await fetchImpl(`${origin}/api/dashboard/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ pin }),
        signal: AbortSignal.timeout(loginTimeoutMs),
      });
      if (!res.ok) {
        let message = 'Code PIN incorrect.';
        try {
          const j = await res.json();
          if (j && typeof j.message === 'string' && j.message.trim()) {
            message = j.message.trim();
          }
        } catch {
          // ignore non-JSON error body
        }
        lastError = message;
        return { ok: false, status: res.status === 401 ? 401 : 400, message };
      }
      cookies.clear();
      const stored = parseAndStoreSetCookies(res.headers);
      if (stored === 0) {
        lastError = 'Session non retournée par le Worker.';
        return { ok: false, status: 502, message: lastError };
      }
      lastAuthAt = Date.now();
      lastError = null;
      return { ok: true };
    } catch (err) {
      const msg = err?.name === 'TimeoutError'
        ? 'Délai dépassé lors de la connexion au Worker.'
        : 'Impossible de joindre le Worker pour la connexion.';
      lastError = msg;
      return { ok: false, status: 502, message: msg };
    }
  }

  async function ensureEnvLogin() {
    if (isAuthenticated()) return { ok: true };
    const pin = envPin();
    if (!pin) return { ok: false, status: 401, message: 'Authentification dashboard requise.' };
    if (!inFlightEnvLogin) {
      inFlightEnvLogin = login(pin).finally(() => {
        inFlightEnvLogin = null;
      });
    }
    return inFlightEnvLogin;
  }

  function logout() {
    cookies.clear();
    lastAuthAt = 0;
    lastError = null;
  }

  function getStatus() {
    return {
      ok: true,
      authenticated: isAuthenticated(),
      configuredFromEnv: isConfigured(),
      lastAuthAt: lastAuthAt || null,
      lastError: isAuthenticated() ? null : lastError,
    };
  }

  function buildHeaders(inputHeaders) {
    const out = new Headers(inputHeaders || {});
    const ck = cookieHeader();
    if (ck) out.set('Cookie', ck);
    return out;
  }

  async function authFetch(url, options = {}) {
    if (!isAuthenticated() && isConfigured()) {
      await ensureEnvLogin();
    }
    const headers = buildHeaders(options.headers);
    let res = await fetchImpl(url, { ...options, headers });
    if (res.status === 401) {
      const hadCookie = cookies.size > 0;
      cookies.clear();
      if (isConfigured()) {
        const retry = await ensureEnvLogin();
        if (retry.ok) {
          const retryHeaders = buildHeaders(options.headers);
          res = await fetchImpl(url, { ...options, headers: retryHeaders });
          if (res.status === 401) {
            cookies.clear();
            lastError = 'Code PIN serveur refusé par le Worker.';
          }
        }
      } else if (hadCookie) {
        lastError = 'Session expirée, veuillez saisir le code PIN.';
      }
    }
    return res;
  }

  return {
    origin,
    isConfigured,
    isAuthenticated,
    login,
    ensureEnvLogin,
    logout,
    getStatus,
    authFetch,
  };
}
