import { createPauseService } from "../../lib/pauses/service.js";
import { createVonageBridge } from "../../lib/pauses/vonage.js";
import { isDashboardSessionValid } from "./dashboard-auth.js";

const STATE_KEY = "pauses_state_v1";
const ONLINE_TTL_MS = 10_000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const MAX_BODY_BYTES = 128 * 1024;
const SAFE_MESSAGE_NAME_RE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/;
const COLUMNS = [
  "id",
  "timestamp",
  "agentName",
  "pauseType",
  "status",
  "threadName",
  "startTxt",
  "endTxt",
  "startUnix",
  "endUnix",
  "messageName",
  "agentStatus",
  "validationUnix",
  "expirationStatus",
];

function defaultData() {
  return {
    requests: [],
    agents: {},
    sessions: {},
    agentSessions: {},
    props: {
      MANAGER_PIN_HASH: "",
      PAUSE_FROZEN_CHAT: false,
      PAUSE_FROZEN_MAIL_PHONE: false,
    },
  };
}

function normalizeData(value) {
  const base = defaultData();
  if (!value || typeof value !== "object") return base;
  return {
    requests: Array.isArray(value.requests) ? value.requests : [],
    agents: value.agents && typeof value.agents === "object" && !Array.isArray(value.agents) ? value.agents : {},
    sessions: value.sessions && typeof value.sessions === "object" && !Array.isArray(value.sessions) ? value.sessions : {},
    agentSessions: value.agentSessions && typeof value.agentSessions === "object" && !Array.isArray(value.agentSessions) ? value.agentSessions : {},
    props: { ...base.props, ...(value.props && typeof value.props === "object" ? value.props : {}) },
  };
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function getBearerToken(request) {
  const auth = String(request.headers.get("authorization") || "");
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

function getClientIp(request) {
  return String(request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown")
    .split(",")[0]
    .trim();
}

function getAgentEmail(request, body) {
  const headerEmail = String(request.headers.get("x-agent-email") || "").trim();
  const bodyEmail = body && typeof body.email === "string" ? body.email.trim() : "";
  return headerEmail || bodyEmail;
}

function normalizeSearch(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function canalFromLot(lot) {
  return /^LOT\s*4\b/i.test(String(lot || "").trim()) ? "Chat" : "Mail-Phone";
}

function extractObjectLiteral(source, name) {
  const match = String(source || "").match(new RegExp(`\\b${name}\\s*=\\s*\\{`));
  if (!match) return null;
  const start = match.index + match[0].lastIndexOf("{");
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function parseDirectory(source) {
  const objectSource = extractObjectLiteral(source, "LISTE_ACTIVE_AGENTS");
  if (!objectSource) return null;
  try {
    const raw = JSON.parse(objectSource.replace(/,\s*([}\]])/g, "$1"));
    const byId = new Map();
    const list = [];
    for (const [id, record] of Object.entries(raw)) {
      if (!record || !record.n) continue;
      const cleanId = String(id).trim();
      const item = {
        id: cleanId,
        name: String(record.n).replace(/\s+/g, " ").trim(),
        lot: String(record.c || "").replace(/\s+/g, " ").trim(),
        login: String(record.l || "").replace(/\s+/g, " ").trim(),
        workId: String(record.w || "").trim(),
      };
      item.canal = canalFromLot(item.lot);
      item._search = normalizeSearch(`${item.name} ${item.lot} ${item.login} ${cleanId}`);
      list.push(item);
      byId.set(cleanId, item);
    }
    list.sort((a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" }));
    const publicAgent = ({ id, name, lot, canal, login, workId }) => ({ id, name, lot, canal, login, workId });
    return {
      listAgents(query = "") {
        const q = normalizeSearch(query);
        return list.filter((item) => !q || item._search.includes(q)).map(publicAgent);
      },
      getAgentById(id) {
        const item = byId.get(String(id || "").trim());
        return item ? publicAgent(item) : null;
      },
      getAgentByName(name) {
        const target = normalizeSearch(name);
        const item = target ? list.find((entry) => normalizeSearch(entry.name) === target) : null;
        return item ? publicAgent(item) : null;
      },
    };
  } catch {
    return null;
  }
}

async function loadDirectory(env, origin) {
  const assetUrl = new URL("/assiduite.js", origin).toString();
  try {
    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(new Request(assetUrl));
      if (response.ok) return parseDirectory(await response.text());
    }
  } catch {}
  try {
    const response = await fetch(assetUrl, { signal: AbortSignal.timeout(5000) });
    if (response.ok) return parseDirectory(await response.text());
  } catch {}
  return null;
}

function createChat(env) {
  function webhookUrl() {
    const raw = String(env.GCHAT_WEBHOOK_URL || "").trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" && parsed.hostname === "chat.googleapis.com" ? parsed : null;
    } catch {
      return null;
    }
  }
  return {
    isConfigured() {
      return Boolean(webhookUrl());
    },
    async postMessage(text, opts = {}) {
      const webhook = webhookUrl();
      if (!webhook) return { thread: "", name: "", skipped: true };
      const target = new URL(webhook.toString());
      const payload = { text: String(text || "").slice(0, 4000) };
      if (opts.threadName && opts.replyInThread) {
        target.searchParams.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
        payload.thread = { name: String(opts.threadName).trim() };
      }
      try {
        const response = await fetch(target.toString(), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        });
        const result = await response.json().catch(() => null);
        return { thread: result?.thread?.name || "", name: result?.name || "" };
      } catch {
        return { thread: "", name: "" };
      }
    },
    async deleteMessage(messageName) {
      const name = String(messageName || "").trim();
      const webhook = webhookUrl();
      if (!name || !SAFE_MESSAGE_NAME_RE.test(name) || !webhook) return;
      const key = webhook.searchParams.get("key");
      const token = webhook.searchParams.get("token");
      if (!key || !token) return;
      const target = new URL(`https://chat.googleapis.com/v1/${name}`);
      target.searchParams.set("key", key);
      target.searchParams.set("token", token);
      try {
        await fetch(target.toString(), { method: "DELETE", signal: AbortSignal.timeout(8000) });
      } catch {}
    },
  };
}

function createStore(ctx, initial) {
  let data = normalizeData(initial);
  let dirty = false;
  const online = new Map();
  return {
    get data() {
      return data;
    },
    save() {
      dirty = true;
    },
    async flush() {
      if (!dirty) return;
      await ctx.storage.put(STATE_KEY, data);
      dirty = false;
    },
    newRow(fields = {}) {
      const row = {};
      for (const column of COLUMNS) row[column] = "";
      for (const column of COLUMNS) {
        if (Object.prototype.hasOwnProperty.call(fields, column) && fields[column] !== undefined) row[column] = fields[column];
      }
      return row;
    },
    setOnline(name, nowMs = Date.now()) {
      const key = String(name || "").trim().toUpperCase();
      if (key) online.set(key, nowMs + ONLINE_TTL_MS);
    },
    isOnline(name, nowMs = Date.now()) {
      const key = String(name || "").trim().toUpperCase();
      const expiresAt = online.get(key);
      if (!expiresAt) return false;
      if (expiresAt <= nowMs) {
        online.delete(key);
        return false;
      }
      return true;
    },
    onlineCount(nowMs = Date.now()) {
      let count = 0;
      for (const [key, expiresAt] of online.entries()) {
        if (expiresAt > nowMs) count++;
        else online.delete(key);
      }
      return count;
    },
  };
}

function createRateLimiter() {
  const attempts = new Map();
  return {
    isLimited(key) {
      const now = Date.now();
      const entry = attempts.get(key);
      return Boolean(entry && entry.resetAt > now && entry.count >= LOGIN_MAX_FAILURES);
    },
    record(key) {
      const now = Date.now();
      const entry = attempts.get(key);
      if (!entry || entry.resetAt <= now) attempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      else entry.count++;
    },
    clear(key) {
      attempts.delete(key);
    },
  };
}

async function readBody(request) {
  if (request.method === "GET" || request.method === "HEAD") return { value: {} };
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { error: json({ ok: false, error: "too_large", message: "Corps de requête trop volumineux." }, 413) };
  if (!raw) return { value: {} };
  try {
    const value = JSON.parse(raw);
    return { value: value && typeof value === "object" ? value : {} };
  } catch {
    return { error: json({ ok: false, error: "bad_json", message: "JSON invalide." }, 400) };
  }
}

function resultResponse(result, successStatus = 200, failureStatus = 400) {
  return json({ ok: result.success, data: result }, result.success ? successStatus : failureStatus);
}

function unauthorizedManager() {
  return json({ ok: false, error: "unauthorized", message: "Session manager expirée ou requise." }, 401);
}

function unauthorizedAgent() {
  return json({ ok: false, error: "agent_unauthorized", message: "Session agent expirée ou requise." }, 401);
}

export async function routePauses(request, service, vonage, limiter, isDashboardTokenValid) {
  const url = new URL(request.url);
  const route = url.pathname.slice("/api/pauses".length).replace(/^\/+/, "");
  const method = request.method;
  const token = getBearerToken(request);
  const parsedBody = await readBody(request);
  if (parsedBody.error) return parsedBody.error;
  const body = parsedBody.value;
  const ip = getClientIp(request);

  if (method === "GET" && route === "auth/status") {
    const status = service.getAuthStatus(token);
    if (await isDashboardTokenValid(token)) {
      status.authenticated = true;
      status.source = "wfm";
    }
    return json({ ok: true, data: status });
  }
  if (method === "POST" && route === "auth/setup-pin") {
    const result = service.setupManagerPin(body.pin, { email: getAgentEmail(request, body) });
    return resultResponse(result, 200, result.error === "invalid_pin_length" ? 400 : 409);
  }
  if (method === "POST" && route === "auth/login") {
    if (limiter.isLimited(ip)) return json({ ok: false, data: { success: false, error: "rate_limited", message: "Trop de tentatives. Réessayez dans quelques minutes." } }, 429);
    const result = service.loginManager(body.pin, { email: getAgentEmail(request, body) });
    if (result.success) limiter.clear(ip);
    else if (result.error === "invalid_pin") limiter.record(ip);
    return resultResponse(result, 200, result.error === "pin_not_configured" ? 409 : 401);
  }
  if (method === "POST" && route === "auth/logout") return json({ ok: true, data: service.logoutManager(token) });
  if (method === "POST" && route === "auth/change-pin") {
    if (!await service.verifySession(token)) return unauthorizedManager();
    return resultResponse(service.changeManagerPin(body.currentPin, body.newPin));
  }

  if (method === "GET" && route === "freeze-state") return json({ ok: true, data: service.getPauseFreezeState() });
  if (method === "GET" && route === "pending") return json({ ok: true, data: await service.getAllPendingRequests() });
  if (method === "GET" && route === "dashboard") return json({ ok: true, data: await service.getDashboardData() });
  if (method === "GET" && route === "directory") return json({ ok: true, data: service.listDirectory(url.searchParams.get("q") || "") });

  if (method === "POST" && route === "agent/setup-pin") {
    const key = `ag-setup:${ip}`;
    if (limiter.isLimited(key)) return json({ ok: false, data: { success: false, error: "rate_limited", message: "Trop de tentatives. Réessayez dans quelques minutes." } }, 429);
    const result = service.setupAgentPin(String(body.agentId || "").trim(), body.pin);
    if (!result.success) limiter.record(key);
    return resultResponse(result, 200, result.error === "invalid_pin_format" ? 400 : 409);
  }
  if (method === "POST" && route === "agent/login") {
    const key = `ag:${ip}`;
    if (limiter.isLimited(key)) return json({ ok: false, data: { success: false, error: "rate_limited", message: "Trop de tentatives. Réessayez dans quelques minutes." } }, 429);
    const result = service.loginAgent(String(body.agentId || "").trim(), body.pin);
    if (result.success) limiter.clear(key);
    else if (result.error === "invalid_pin") limiter.record(key);
    return resultResponse(result, 200, result.error === "pin_not_set" ? 409 : 401);
  }
  if (method === "POST" && route === "agent/logout") return json({ ok: true, data: service.logoutAgent(token) });

  const agent = service.verifyAgentSession(token);
  if (["agent/change-pin", "agent/me", "agent/canal", "agent/request", "agent/start", "agent/end", "agent/cancel"].includes(route)) {
    if (!agent) return unauthorizedAgent();
  }
  if (method === "POST" && route === "agent/change-pin") return resultResponse(service.changeAgentPin(agent.agentId, body.currentPin, body.newPin));
  if (method === "POST" && route === "agent/me") {
    const summary = vonage ? await vonage.getAgentVonageSummary(agent) : null;
    service.syncAgentWithVonage(agent, summary);
    const localData = await service.getAgentRequests({ agent, skipVonage: true });
    return json({ ok: true, data: await service.enrichAgentWithVonage(localData, agent, summary) });
  }
  if (method === "POST" && route === "agent/canal") return resultResponse(await service.setAgentStatus(String(body.canal || ""), { agent }));
  if (method === "POST" && route === "agent/request") return resultResponse(await service.requestPause(String(body.pauseType || ""), { agent }));
  if (method === "POST" && route === "agent/start") {
    const result = await service.startPause(String(body.requestId || ""), { agent, skipVonage: true });
    if (!result.success) return resultResponse(result, 200, result.error === "forbidden" ? 403 : 400);
    const vonageSync = result.alreadyStarted
      ? { attempted: false, ok: true, synced: true, alreadyInPause: true, description: "Pause cafe" }
      : vonage ? await vonage.triggerStartPausePresence(agent) : null;
    return json({ ok: true, data: { ...result, vonageSync } });
  }
  if (method === "POST" && route === "agent/end") {
    const result = await service.endPause(String(body.requestId || ""), { agent, skipVonage: true });
    if (!result.success) return resultResponse(result, 200, result.error === "forbidden" ? 403 : 400);
    const vonageSync = result.alreadyEnded
      ? { attempted: false, ok: true, synced: true, alreadyEndedOnVonage: true }
      : vonage ? await vonage.triggerEndPausePresence(agent) : null;
    return json({ ok: true, data: { ...result, vonageSync } });
  }
  if (method === "POST" && route === "agent/cancel") {
    const result = await service.cancelPause(String(body.requestId || ""), { agent });
    return resultResponse(result, 200, result.error === "forbidden" ? 403 : 400);
  }

  const managerRoutes = ["manager/data", "manager/toggle-freeze", "manager/validate", "manager/undo", "manager/force-end", "manager/delete", "manager/reset-agent-pin"];
  if (managerRoutes.includes(route) && !await service.verifySession(token)) return unauthorizedManager();
  if (method === "POST" && route === "manager/data") return json({ ok: true, data: await service.getManagerData() });
  if (method === "POST" && route === "manager/toggle-freeze") return resultResponse(await service.togglePauseFreeze(String(body.channel || "")));
  if (method === "POST" && route === "manager/validate") return resultResponse(await service.validatePauseRequest(String(body.requestId || ""), String(body.pauseType || ""), String(body.agentName || "")));
  if (method === "POST" && route === "manager/undo") return resultResponse(await service.undoValidation(String(body.requestId || "")));
  if (method === "POST" && route === "manager/force-end") return resultResponse(await service.forceEndPause(String(body.requestId || "")));
  if (method === "POST" && route === "manager/delete") return resultResponse(await service.deletePauseRequest(String(body.requestId || "")));
  if (method === "POST" && route === "manager/reset-agent-pin") return resultResponse(service.resetAgentPin(String(body.agentId || "").trim()));

  return json({ ok: false, error: "not_found", message: "Route pauses introuvable." }, 404);
}

export function createWorkerFetch(env, request) {
  return (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (env.PUSH_API_KEY) {
      headers.set("X-API-Key", env.PUSH_API_KEY);
    } else {
      const cookie = request.headers.get("cookie");
      const authorization = request.headers.get("authorization");
      if (cookie) headers.set("Cookie", cookie);
      if (authorization) headers.set("Authorization", authorization);
    }
    return fetch(input, { ...init, headers });
  };
}

export class PausesHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.queue = Promise.resolve();
    this.limiter = createRateLimiter();
    this.directory = null;
    this.directoryPromise = null;
  }

  fetch(request) {
    const run = this.queue.then(() => this.handle(request));
    this.queue = run.catch(() => {});
    return run;
  }

  async getDirectory(origin) {
    if (this.directory) return this.directory;
    if (!this.directoryPromise) {
      this.directoryPromise = loadDirectory(this.env, origin).then((directory) => {
        if (directory) this.directory = directory;
        else this.directoryPromise = null;
        return directory;
      });
    }
    return this.directoryPromise;
  }

  async handle(request) {
    let store;
    try {
      const stored = await this.ctx.storage.get(STATE_KEY);
      store = createStore(this.ctx, stored);
      const origin = new URL(request.url).origin;
      const directory = await this.getDirectory(origin);
      const chat = createChat(this.env);
      const vonage = createVonageBridge({ workerOrigin: origin, directory, fetchImpl: createWorkerFetch(this.env, request) });
      const service = createPauseService({ store, chat, directory, vonage, envPin: this.env.MANAGER_PIN ?? "" });
      const verifyPauseSession = service.verifySession;
      service.verifySession = async (token) => {
        if (verifyPauseSession(token)) return true;
        return isDashboardSessionValid(this.env, token);
      };
      let response;
      try {
        response = await routePauses(request, service, vonage, this.limiter, (token) => isDashboardSessionValid(this.env, token));
      } catch {
        response = json({ ok: false, error: "internal_error", message: "Erreur interne serveur." }, 500);
      }
      try {
        await store.flush();
      } catch {
        response = json({ ok: false, error: "store_unavailable", message: "Impossible de sauvegarder l’état des pauses." }, 500);
      }
      return response;
    } catch {
      return json({ ok: false, error: "store_unavailable", message: "Impossible de lire l’état des pauses." }, 500);
    }
  }
}

export async function servePausesPage(env, request, file) {
  const url = new URL(request.url);
  url.pathname = `/${file}`;
  url.search = "";
  try {
    const response = await env.ASSETS.fetch(new Request(url.toString()));
    if (!response.ok) return json({ ok: false, error: "page_not_found", message: "Page introuvable." }, 404);
    const headers = new Headers(response.headers);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
    return new Response(response.body, { status: 200, headers });
  } catch {
    return json({ ok: false, error: "assets_unavailable", message: "Pages pauses indisponibles." }, 503);
  }
}
