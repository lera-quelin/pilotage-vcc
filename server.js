import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createStore } from './lib/pauses/store.js';
import * as pauseChat from './lib/pauses/chat.js';
import { createDirectory } from './lib/pauses/directory.js';
import { createPauseService } from './lib/pauses/service.js';
import { createVonageBridge } from './lib/pauses/vonage.js';
import { createWorkerAuth } from './lib/workerAuth.js';
import {
  createDashboardAuth,
  formatSessionCookie,
  getDashboardToken,
  isDashboardPagePath,
  renderDashboardLoginPage,
} from './lib/dashboardAuth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'cloudflare', 'public');

const rawWorkerUrl = (process.env.WORKER_URL || 'https://pilotage-vcc.cnx-tmm.workers.dev').trim();
const WORKER_BASE = new URL(rawWorkerUrl);
if (WORKER_BASE.protocol !== 'https:' && WORKER_BASE.protocol !== 'http:') {
  throw new Error('WORKER_URL must use http or https protocol');
}
const WORKER_ORIGIN = WORKER_BASE.origin;

const workerAuth = createWorkerAuth({ workerOrigin: WORKER_ORIGIN });
const dashboardAuth = createDashboardAuth({ workerAuth });
const pauseStore = createStore(process.env.DATA_DIR || path.join(__dirname, 'data'));
pauseStore.load();
const pauseDirectory = createDirectory(path.join(PUBLIC_DIR, 'assiduite.js'));
pauseDirectory.load();
const pauseVonage = createVonageBridge({
  workerOrigin: WORKER_ORIGIN,
  directory: pauseDirectory,
  fetchImpl: workerAuth.authFetch,
});
const pauseService = createPauseService({ store: pauseStore, chat: pauseChat, directory: pauseDirectory, vonage: pauseVonage });

let pauseChain = Promise.resolve();
function runSerialized(fn) {
  const next = pauseChain.then(fn, fn);
  pauseChain = next.catch(() => {});
  return next;
}

function getBearerToken(req) {
  const auth = String(req.get('authorization') || '');
  if (!auth.startsWith('Bearer ')) return '';
  return auth.slice(7).trim();
}

// Lightweight in-memory brute-force limiter for manager PIN login (per IP).
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

function isLoginRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) return false;
  return entry.count >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count++;
  }
}

function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.get('/health', (_req, res) => {
  res.json({ ok: true, upstream: WORKER_ORIGIN, ts: Date.now() });
});

/* ═══════════════ GESTION DE PAUSES API (mounted BEFORE Worker /api proxy) ═══════════════ */
const pausesRouter = express.Router();
pausesRouter.use(express.json({ limit: '128kb' }));
pausesRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

function requireManager(req, res, next) {
  const token = getBearerToken(req);
  if (!pauseService.verifySession(token)) {
    return res.status(401).json({ ok: false, error: 'unauthorized', message: 'Session manager expirée ou requise.' });
  }
  req.managerToken = token;
  next();
}

function getAgentEmail(req) {
  const headerEmail = String(req.get('x-agent-email') || '').trim();
  const bodyEmail = req.body && typeof req.body.email === 'string' ? req.body.email.trim() : '';
  return headerEmail || bodyEmail;
}

// Auth & PIN management
pausesRouter.get('/auth/status', (req, res) => {
  const token = getBearerToken(req);
  res.json({ ok: true, data: pauseService.getAuthStatus(token) });
});

pausesRouter.post('/auth/setup-pin', (req, res) => {
  const pin = req.body?.pin;
  const email = getAgentEmail(req);
  runSerialized(async () => {
    const result = pauseService.setupManagerPin(pin, { email });
    const status = result.success ? 200 : result.error === 'invalid_pin_length' ? 400 : 409;
    return res.status(status).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] setup-pin error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (isLoginRateLimited(ip)) {
    return res.status(429).json({
      ok: false,
      data: { success: false, error: 'rate_limited', message: 'Trop de tentatives. Réessayez dans quelques minutes.' },
    });
  }
  const pin = req.body?.pin;
  const email = getAgentEmail(req);
  runSerialized(async () => {
    const result = pauseService.loginManager(pin, { email });
    if (result.success) clearLoginFailures(ip);
    else if (result.error === 'invalid_pin') recordLoginFailure(ip);
    const status = result.success ? 200 : result.error === 'pin_not_configured' ? 409 : 401;
    return res.status(status).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] login error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/auth/logout', (req, res) => {
  const token = getBearerToken(req);
  res.json({ ok: true, data: pauseService.logoutManager(token) });
});

pausesRouter.post('/auth/change-pin', requireManager, (req, res) => {
  const currentPin = req.body?.currentPin;
  const newPin = req.body?.newPin;
  runSerialized(async () => {
    const result = pauseService.changeManagerPin(currentPin, newPin);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] change-pin error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

// Public / shared read-only routes
pausesRouter.get('/freeze-state', (_req, res) => {
  res.json({ ok: true, data: pauseService.getPauseFreezeState() });
});

pausesRouter.get('/pending', (_req, res) => {
  runSerialized(async () => {
    const data = await pauseService.getAllPendingRequests();
    return res.json({ ok: true, data });
  }).catch((err) => {
    console.error('[pauses] pending error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.get('/dashboard', (_req, res) => {
  runSerialized(async () => {
    const data = await pauseService.getDashboardData();
    return res.json({ ok: true, data });
  }).catch((err) => {
    console.error('[pauses] dashboard error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

// Existing agent directory lookup (read-only public metadata, zero hashes)
pausesRouter.get('/directory', (req, res) => {
  const q = String(req.query?.q || '').trim().slice(0, 80);
  res.json({ ok: true, data: pauseService.listDirectory(q) });
});

function requireAgent(req, res, next) {
  const token = getBearerToken(req);
  const agent = pauseService.verifyAgentSession(token);
  if (agent) {
    req.agentSession = agent;
    req.agentToken = token;
    return next();
  }
  return res.status(401).json({ ok: false, error: 'agent_unauthorized', message: 'Session agent expirée ou requise.' });
}

// Agent 5-digit PIN setup / login / logout / change
pausesRouter.post('/agent/setup-pin', (req, res) => {
  const ip = `ag-setup:${req.ip || 'unknown'}`;
  if (isLoginRateLimited(ip)) {
    return res.status(429).json({
      ok: false,
      data: { success: false, error: 'rate_limited', message: 'Trop de tentatives. Réessayez dans quelques minutes.' },
    });
  }
  const agentId = String(req.body?.agentId || '').trim();
  const pin = req.body?.pin;
  runSerialized(async () => {
    const result = pauseService.setupAgentPin(agentId, pin);
    if (!result.success) recordLoginFailure(ip);
    const status = result.success ? 200 : result.error === 'invalid_pin_format' ? 400 : 409;
    return res.status(status).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] agent/setup-pin error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/agent/login', (req, res) => {
  const ip = `ag:${req.ip || 'unknown'}`;
  if (isLoginRateLimited(ip)) {
    return res.status(429).json({
      ok: false,
      data: { success: false, error: 'rate_limited', message: 'Trop de tentatives. Réessayez dans quelques minutes.' },
    });
  }
  const agentId = String(req.body?.agentId || '').trim();
  const pin = req.body?.pin;
  runSerialized(async () => {
    const result = pauseService.loginAgent(agentId, pin);
    if (result.success) clearLoginFailures(ip);
    else if (result.error === 'invalid_pin') recordLoginFailure(ip);
    const status = result.success ? 200 : result.error === 'pin_not_set' ? 409 : 401;
    return res.status(status).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] agent/login error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/agent/logout', (req, res) => {
  const token = getBearerToken(req);
  res.json({ ok: true, data: pauseService.logoutAgent(token) });
});

pausesRouter.post('/agent/change-pin', requireAgent, (req, res) => {
  const currentPin = req.body?.currentPin;
  const newPin = req.body?.newPin;
  runSerialized(async () => {
    const result = pauseService.changeAgentPin(req.agentSession.agentId, currentPin, newPin);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] agent/change-pin error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

// Agent authenticated routes (using verified Bearer token from 5-digit PIN login)
pausesRouter.post('/agent/me', requireAgent, async (req, res) => {
  try {
    const summary = await pauseVonage.getAgentVonageSummary(req.agentSession);
    const localData = await runSerialized(() => {
      pauseService.syncAgentWithVonage(req.agentSession, summary);
      return pauseService.getAgentRequests({ agent: req.agentSession, skipVonage: true });
    });
    const data = await pauseService.enrichAgentWithVonage(localData, req.agentSession, summary);
    return res.json({ ok: true, data });
  } catch (err) {
    console.error('[pauses] agent/me error:', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  }
});

pausesRouter.post('/agent/canal', requireAgent, (req, res) => {
  const canal = String(req.body?.canal || '');
  runSerialized(async () => {
    const result = await pauseService.setAgentStatus(canal, { agent: req.agentSession });
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] agent/canal error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/agent/request', requireAgent, (req, res) => {
  const pauseType = String(req.body?.pauseType || '');
  runSerialized(async () => {
    const result = await pauseService.requestPause(pauseType, { agent: req.agentSession });
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] agent/request error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/agent/start', requireAgent, async (req, res) => {
  const requestId = String(req.body?.requestId || '');
  try {
    const result = await runSerialized(() =>
      pauseService.startPause(requestId, { agent: req.agentSession, skipVonage: true })
    );
    if (!result.success) {
      const status = result.error === 'forbidden' ? 403 : 400;
      return res.status(status).json({ ok: false, data: result });
    }
    const vonageSync = result.alreadyStarted
      ? { attempted: false, ok: true, synced: true, alreadyInPause: true, description: 'Pause cafe' }
      : await pauseVonage.triggerStartPausePresence(req.agentSession);
    return res.status(200).json({
      ok: true,
      data: { ...result, vonageSync },
    });
  } catch (err) {
    console.error('[pauses] agent/start error:', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  }
});

pausesRouter.post('/agent/end', requireAgent, async (req, res) => {
  const requestId = String(req.body?.requestId || '');
  try {
    const result = await runSerialized(() =>
      pauseService.endPause(requestId, { agent: req.agentSession, skipVonage: true })
    );
    if (!result.success) {
      const status = result.error === 'forbidden' ? 403 : 400;
      return res.status(status).json({ ok: false, data: result });
    }
    const vonageSync = result.alreadyEnded
      ? { attempted: false, ok: true, synced: true, alreadyEndedOnVonage: true }
      : await pauseVonage.triggerEndPausePresence(req.agentSession);
    return res.status(200).json({
      ok: true,
      data: { ...result, vonageSync },
    });
  } catch (err) {
    console.error('[pauses] agent/end error:', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  }
});

pausesRouter.post('/agent/cancel', requireAgent, (req, res) => {
  const requestId = String(req.body?.requestId || '');
  runSerialized(async () => {
    const result = await pauseService.cancelPause(requestId, { agent: req.agentSession });
    const status = result.success ? 200 : result.error === 'forbidden' ? 403 : 400;
    return res.status(status).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] agent/cancel error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

// Manager protected routes (require valid Bearer token)
pausesRouter.post('/manager/data', requireManager, (_req, res) => {
  runSerialized(async () => {
    const data = await pauseService.getManagerData();
    return res.json({ ok: true, data });
  }).catch((err) => {
    console.error('[pauses] manager/data error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/manager/toggle-freeze', requireManager, (req, res) => {
  const channel = String(req.body?.channel || '');
  runSerialized(async () => {
    const result = await pauseService.togglePauseFreeze(channel);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] toggle-freeze error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/manager/validate', requireManager, (req, res) => {
  const requestId = String(req.body?.requestId || '');
  const pauseType = String(req.body?.pauseType || '');
  const agentName = String(req.body?.agentName || '');
  runSerialized(async () => {
    const result = await pauseService.validatePauseRequest(requestId, pauseType, agentName);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] validate error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/manager/undo', requireManager, (req, res) => {
  const requestId = String(req.body?.requestId || '');
  runSerialized(async () => {
    const result = await pauseService.undoValidation(requestId);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] undo error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/manager/force-end', requireManager, (req, res) => {
  const requestId = String(req.body?.requestId || '');
  runSerialized(async () => {
    const result = await pauseService.forceEndPause(requestId);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] force-end error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/manager/delete', requireManager, (req, res) => {
  const requestId = String(req.body?.requestId || '');
  runSerialized(async () => {
    const result = await pauseService.deletePauseRequest(requestId);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] delete error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

pausesRouter.post('/manager/reset-agent-pin', requireManager, (req, res) => {
  const agentId = String(req.body?.agentId || '').trim();
  runSerialized(async () => {
    const result = pauseService.resetAgentPin(agentId);
    return res.status(result.success ? 200 : 400).json({ ok: result.success, data: result });
  }).catch((err) => {
    console.error('[pauses] reset-agent-pin error:', err?.message || err);
    res.status(500).json({ ok: false, message: 'Erreur interne serveur.' });
  });
});

app.use('/api/pauses', pausesRouter);

/* ═══════════════ DASHBOARD AUTH (welcome page + PIN session) ═══════════════ */
function isAllowedSameOrigin(req) {
  if (req.get('x-requested-with') === 'pilotage-vcc') return true;
  const origin = req.get('origin');
  const host = req.get('x-forwarded-host') || req.get('host');
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const dashboardAuthRouter = express.Router();
dashboardAuthRouter.use(express.json({ limit: '16kb' }));
dashboardAuthRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

dashboardAuthRouter.get('/status', (req, res) => {
  res.json(dashboardAuth.getStatus(req));
});

dashboardAuthRouter.post('/login', async (req, res) => {
  if (!isAllowedSameOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'forbidden_origin', message: 'Requête refusée.' });
  }
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const result = await dashboardAuth.loginWithPin(pin, ip);
  if (!result.ok) {
    return res.status(result.status || 401).json({
      ok: false,
      error: result.error || 'auth_failed',
      message: result.message || 'Code PIN incorrect.',
    });
  }
  res.setHeader('Set-Cookie', formatSessionCookie(result.session.token, req));
  return res.json({
    ok: true,
    data: {
      authenticated: true,
      expiresAt: result.session.expiresAt,
    },
  });
});

dashboardAuthRouter.post('/logout', (req, res) => {
  if (!isAllowedSameOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'forbidden_origin', message: 'Requête refusée.' });
  }
  dashboardAuth.logout(req);
  res.setHeader('Set-Cookie', formatSessionCookie('', req, 0));
  return res.json({ ok: true, data: { authenticated: false } });
});

app.use('/api/dashboard/auth', dashboardAuthRouter);

// Backward-compatible safe status route (no secrets or cookie values exposed).
app.get('/api/worker-auth/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const st = workerAuth.getStatus();
  res.json({
    ...st,
    dashboardAuthenticated: dashboardAuth.isRequestAuthorized(req),
  });
});

// Proxy allowlisted same-origin requests to the deployed Cloudflare Worker,
// gated by a valid dashboard session and attaching the server-side Worker cookie.
const WORKER_PROXY_PREFIXES = [
  '/state',
  '/timelines',
  '/tl_arch',
  '/day_arch',
  '/action_batch',
  '/automation',
  '/mail_manual',
  '/mail_hist',
  '/flash_qs',
  '/alerts',
  '/previsions',
  '/api/',
];

function isProxiedWorkerPath(pathname) {
  if (!pathname || pathname === '/state/ws' || pathname.startsWith('/api/dashboard/auth')) return false;
  return WORKER_PROXY_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? pathname.startsWith(prefix) : (pathname === prefix || pathname.startsWith(prefix + '/'))
  );
}

/* Une déconnexion antérieure au début du shift n'est pas un départ anticipé
   (garde-fou tant que le Worker distant n'est pas redéployé). */
function fixEarlyOutBody(body) {
  try {
    const data = JSON.parse(body.toString('utf8'));
    for (const row of data.rows || []) {
      const c = row && row.conn;
      if (c && c.k === 'EARLYOUT' && c.last != null && c.startAbs != null && c.last < c.startAbs) {
        c.k = c.delta > 0 ? 'LATE' : 'ONTIME';
      }
    }
    return Buffer.from(JSON.stringify(data));
  } catch {
    return body;
  }
}

const rawProxyParser = express.raw({ type: '*/*', limit: '2mb' });
app.use((req, res, next) => {
  if (!isProxiedWorkerPath(req.path)) return next();
  return rawProxyParser(req, res, next);
}, async (req, res, next) => {
  if (!isProxiedWorkerPath(req.path)) return next();
  if (!dashboardAuth.isRequestAuthorized(req)) {
    return res.status(401).json({
      ok: false,
      error: 'dashboard_auth_required',
      message: 'Authentification dashboard requise.',
    });
  }
  try {
    const targetUrl = new URL(req.originalUrl, WORKER_ORIGIN);
    if (targetUrl.origin !== WORKER_ORIGIN) {
      return res.status(400).json({ error: 'invalid_upstream_path' });
    }

    const headers = {
      Accept: req.get('accept') || 'application/json',
    };
    const contentType = req.get('content-type');
    if (contentType) {
      headers['Content-Type'] = contentType;
    }

    const hasBody = !['GET', 'HEAD'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0;
    const upstream = await workerAuth.authFetch(targetUrl.toString(), {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      signal: AbortSignal.timeout(25000),
    });

    if (upstream.status === 401 && !workerAuth.isConfigured()) {
      dashboardAuth.deleteSession(getDashboardToken(req));
      res.setHeader('Set-Cookie', formatSessionCookie('', req, 0));
    }

    const upstreamContentType = upstream.headers.get('content-type') || 'application/json';
    let body = Buffer.from(await upstream.arrayBuffer());
    if (upstream.ok && targetUrl.pathname === '/api/assiduite/compute') body = fixEarlyOutBody(body);
    res.status(upstream.status);
    res.set('Content-Type', upstreamContentType);
    res.set('Cache-Control', 'no-store');
    res.send(body);
  } catch (err) {
    console.warn('[proxy] Upstream Worker error:', err?.message || err);
    res.status(502).json({
      error: 'upstream_unavailable',
      message: 'Impossible de joindre le serveur Cloudflare Worker.',
    });
  }
});

// Dedicated standalone agent & manager break pages (isolated from main WFM dashboard).
app.get(['/pauses', '/pauses-agent', '/pauses-agent.html'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'pauses-agent.html'));
});

app.get(['/admin', '/pauses/admin', '/pauses-admin', '/pauses-admin.html'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'pauses-admin.html'));
});

function sendWfmDashboard(req, res) {
  if (!dashboardAuth.isRequestAuthorized(req)) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.status(200).type('html').send(renderDashboardLoginPage({ configured: true }));
  }
  try {
    const htmlPath = path.join(PUBLIC_DIR, 'index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const token = pauseService.createWfmSession();
    const stamped = html.replace('</head>', `<meta name="vcc-wfm-token" content="${token}">\n</head>`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.type('html').send(stamped);
  } catch (err) {
    console.error('[wfm] send index.html error:', err?.message || err);
    res.status(500).send('Erreur chargement dashboard.');
  }
}

app.get(['/', '/index.html', '/dashboard', '/dashboard.html'], sendWfmDashboard);

// Serve static frontend assets from cloudflare/public (with index disabled so / goes through auth gate).
app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    },
  })
);

// SPA fallback for hash/path navigation.
app.get('*', (req, res, next) => {
  if (isDashboardPagePath(req.path) || String(req.get('accept') || '').includes('text/html')) {
    return sendWfmDashboard(req, res);
  }
  return next();
});

app.listen(PORT, HOST, () => {
  console.log(`Pilotage VCC server running on http://${HOST}:${PORT}`);
  if (!pauseChat.isConfigured()) {
    console.log('[pauses] GCHAT_WEBHOOK_URL non définie : notifications Google Chat désactivées.');
  }
  if (workerAuth.isConfigured()) {
    workerAuth.ensureEnvLogin().then((r) => {
      if (r.ok) console.log('[worker-auth] Session Worker initialisée depuis DASHBOARD_PIN.');
      else console.warn('[worker-auth] Échec connexion Worker depuis DASHBOARD_PIN:', r.message);
    }).catch(() => {});
  } else {
    console.log('[worker-auth] DASHBOARD_PIN non définie : saisie du PIN requise depuis l’interface.');
  }
});
