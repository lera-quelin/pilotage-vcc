// Cloudflare Worker — Version KV (fusion : état + file de commandes dashboard)
const KV_KEY = "vcc_state";
const CMDS_KEY = "vcc_cmds";      // file des commandes skills du dashboard
const OPS_KEY = "vcc_flash_ops";  // file des ops Flash QS / réglages
const PLAN_KEY = "vcc_planning";  // fichiers xlsx du planning assiduité (mois courant)
const RES_TTL = 60;               // durée de vie d'un résultat de commande (s)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    // ─── GET /health ───
    if (path === "/health") return json({ ok: true, ts: Date.now() }, 200, CORS);

    // ─── Temps réel : état live porté par le Durable Object StateHub ───
    // /push (collector) et /state + /state/ws (dashboard) → mémoire du DO + WebSocket.
    // KV ne sert plus que de sauvegarde throttlée (≤ ~960 écritures/jour).
    if ((path === "/push" || path === "/state" || path === "/state/ws")) {
      if (path === "/push" && request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      // ⚠️ On passe la requête ORIGINALE au DO : une requête d'upgrade WebSocket
      // ne peut pas être copiée (new Request) — le handshake cassait, ce qui
      // polluait les connexions Edge (ERR_CONNECTION_CLOSED, bodies vides → "bad json").
      try {
        return await env.STATE_HUB.get(env.STATE_HUB.idFromName("hub")).fetch(request);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── POST /tl_arch (Collector : archive d'une journée terminée de Timelines) ───
    if (path === "/tl_arch" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      try {
        const body = await request.json();
        const d = String(body.date || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
        await env.STATE_KV.put("tl_arch:" + d, JSON.stringify({ date: d, agents: body.agents || [] }));
        return json({ ok: true }, 200, CORS);
      } catch (e) {
        return json({ error: "kv_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── GET /tl_arch?dates=2026-12-11,2026-12-12 (Dashboard : archives Timelines) ───
    if (path === "/tl_arch" && request.method === "GET") {
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 5);
      const days = {};
      for (const d of dates) {
        try {
          const raw = await env.STATE_KV.get("tl_arch:" + d, "text");
          if (raw) days[d] = JSON.parse(raw);
        } catch (e) { /* journée ignorée */ }
      }
      return json({ days }, 200, CORS);
    }

    // ─── GET /tl_arch_list (Collector : jours déjà archivés, pour ne pas re-fetcher) ───
    if (path === "/tl_arch_list" && request.method === "GET") {
      const out = [];
      let cursor = undefined;
      try {
        do {
          const page = await env.STATE_KV.list({ prefix: "tl_arch:", cursor });
          for (const k of page.keys) out.push(k.name.slice("tl_arch:".length));
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
      } catch (e) {
        return json({ error: "kv_error", message: String(e) }, 500, CORS);
      }
      return json({ dates: out.sort() }, 200, CORS);
    }

    // ─── POST /action_batch (Dashboard : commande de modification de skills) ───
    if (path === "/action_batch" && request.method === "POST") {
      let rawBody = "";
      let body = null;
      try {
        rawBody = await request.text();
        body = JSON.parse(rawBody);
      } catch (e) {
        // Diagnostic : on renvoie ce qui est réellement arrivé (longueur + début du body)
        return json({ error: "bad json", detail: String(e).slice(0, 80), len: rawBody.length, head: rawBody.slice(0, 120) }, 400, CORS);
      }
      if (!body || !body.agent || !Array.isArray(body.changes)) {
        return json({ error: "bad body", len: rawBody.length, head: rawBody.slice(0, 120) }, 400, CORS);
      }
      try {
        const id = crypto.randomUUID().slice(0, 8);
        // File de commandes portée par le DO (mémoire + stockage DO) : fonctionne
        // même quand le quota d'écritures KV du jour est épuisé.
        const r = await hubPost(env, "/cmd", { id, agent: body.agent, changes: body.changes, ts: Date.now() });
        if (!r.ok) throw new Error("hub /cmd status " + r.status);
        return json({ id, queued: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
      }
    }

    // ─── GET /action_batch/result?id=… (Dashboard : long-poll du résultat, ~25 s max) ───
    if (path === "/action_batch/result" && request.method === "GET") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ error: "missing id" }, 400, CORS);
      for (let i = 0; i < 25; i++) {
        try {
          const r = await hubFetch(env, "/result?id=" + encodeURIComponent(id));
          const data = await r.json().catch(() => null);
          if (data && data.status === "done") return json(data, 200, CORS);
        } catch (e) { /* DO momentanément indisponible : on réessaie */ }
        await sleep(1000);
      }
      return json({ status: "timeout" }, 200, CORS);
    }

    // ─── GET /planning (Dashboard : fichiers xlsx du planning poussés par le collector) ───
    if (path === "/planning" && request.method === "GET") {
      const raw = await env.STATE_KV.get(PLAN_KEY, "text");
      if (!raw) return json({ error: "no_planning" }, 404, CORS);
      return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", ...CORS } });
    }

    // ─── Endpoints collector (protégés par X-API-Key) ───
    if (request.headers.get("X-API-Key") === env.PUSH_API_KEY) {

      // POST /planning : xlsx du planning (base64) téléchargés par le collector
      if (path === "/planning" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.month || !body.horaire || !body.horaire.b64) return json({ error: "bad body" }, 400, CORS);
        await env.STATE_KV.put(PLAN_KEY, JSON.stringify(body));
        return json({ ok: true, month: body.month, ts: Date.now() }, 200, CORS);
      }

      // GET /pull : commandes + ops en attente (consommées par le collector)
      // File principale = DO (mémoire + stockage DO, hors quota KV) ; KV = fallback
      // pour consommer les vieilles files écrites avant la migration.
      if (path === "/pull" && request.method === "GET") {
        let cmds = [], flash_ops = [], automation_cfg = null;
        try {
          const r = await hubFetch(env, "/drain");
          const hub = await r.json();
          cmds = Array.isArray(hub.cmds) ? hub.cmds : [];
          flash_ops = Array.isArray(hub.flash_ops) ? hub.flash_ops : [];
          automation_cfg = hub.automation_cfg || null;
        } catch (e) { /* DO indisponible : fallback KV */ }
        if (!cmds.length && !flash_ops.length) {
          const [kc, ko, automationRaw] = await Promise.all([
            kvTakeAll(env, CMDS_KEY),
            kvTakeAll(env, OPS_KEY),
            env.STATE_KV.get("vcc_automation_cfg"),
          ]);
          if (!cmds.length) cmds = kc;
          if (!flash_ops.length) flash_ops = ko;
          if (automation_cfg == null) {
            try { automation_cfg = JSON.parse(automationRaw || "null"); } catch (e) {}
          }
        }
        return json({ cmds, flash_ops, automation_cfg }, 200, CORS);
      }

      // POST /cmdresult : résultat d'une commande exécutée (stocké dans le DO,
      // lu par le dashboard via /action_batch/result → fonctionne hors quota KV)
      if (path === "/cmdresult" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.id) return json({ error: "bad body" }, 400, CORS);
        try {
          const r = await hubPost(env, "/result", { id: body.id, result: body.result || { ok: false } });
          if (!r.ok) throw new Error("hub /result status " + r.status);
        } catch (e) {
          try { await env.STATE_KV.put("res:" + body.id, JSON.stringify(body.result || { ok: false }), { expirationTtl: RES_TTL }); } catch (e2) {}
        }
        return json({ ok: true }, 200, CORS);
      }
    }

    // ─── Réglages du dashboard (publics, appliqués par le collector) ───

    // POST /automation : configuration d'automatisation
    if (path === "/automation" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "bad body" }, 400, CORS);
      try {
        const r = await hubPost(env, "/autocfg", body);
        if (!r.ok) throw new Error("hub /autocfg status " + r.status);
      } catch (e) {
        return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
      }
      try { await env.STATE_KV.put("vcc_automation_cfg", JSON.stringify(body)); } catch (e) { /* quota : le DO porte la config */ }
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/manual : override manuel {comp, creneau_idx, field, value}
    if (path === "/flash_qs/manual" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.comp || b.creneau_idx === undefined || !b.field) return json({ error: "bad body" }, 400, CORS);
      await hubOp(env, { op: "set", comp: b.comp, creneau_idx: b.creneau_idx, field: b.field, value: b.value });
      return json({ ok: true }, 200, CORS);
    }

    // DELETE /flash_qs/manual : supprime un override {comp, creneau_idx, field?}
    if (path === "/flash_qs/manual" && request.method === "DELETE") {
      const b = await request.json().catch(() => ({}));
      await hubOp(env, { op: "clear", comp: b.comp, creneau_idx: b.creneau_idx, field: b.field || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/clear_all_manual : efface toutes les saisies manuelles
    if (path === "/flash_qs/clear_all_manual" && request.method === "POST") {
      await hubOp(env, { op: "clear_all" });
      return json({ ok: true, cleared_count: 0 }, 200, CORS);
    }

    // POST /flash_qs/reset_all : RESET COMPLET — efface snapshots + cumuls + manuel + cache KV
    // Utilisé pour repartir à zéro quand les données d'hier persistent dans le dashboard
    if (path === "/flash_qs/reset_all" && request.method === "POST") {
      await hubOp(env, { op: "reset_all" });
      return json({ ok: true, message: "Reset complet transmis au collector" }, 200, CORS);
    }

    // POST /flash_qs/prev_capa : prévisions/capacitaire {previsions?, capacitaire?}
    if (path === "/flash_qs/prev_capa" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b) return json({ error: "bad body" }, 400, CORS);
      await hubOp(env, { op: "prev_capa", previsions: b.previsions || null, capacitaire: b.capacitaire || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/reload : recharge les prévisions depuis le fichier
    if (path === "/flash_qs/reload" && request.method === "POST") {
      await hubOp(env, { op: "reload" });
      return json({ ok: true }, 200, CORS);
    }

    // Tout le reste : assets statiques (le HTML)
    return env.ASSETS.fetch(request);
  },
};

function json(obj, status, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ajout à une file KV (lecture → modification → écriture).
// Pas d'écriture au-delà de la capacité : les plus anciennes sont retirées.
// Transmet une requête au Durable Object StateHub (files cmd/op/résultats hors quota KV)
async function hubFetch(env, path, init) {
  return env.STATE_HUB.get(env.STATE_HUB.idFromName("hub")).fetch("https://hub" + path, init);
}

async function hubPost(env, path, item) {
  return hubFetch(env, path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item) });
}

// Op Flash QS → file du DO (lève si le DO échoue → 400/500 explicite côté dashboard)
async function hubOp(env, op) {
  const r = await hubPost(env, "/op", op);
  if (!r.ok) throw new Error("hub /op status " + r.status);
}

// Consomme une file KV. Pas d'écriture si vide (préservation du quota KV gratuit).
async function kvTakeAll(env, key) {
  let arr = [];
  try { arr = JSON.parse((await env.STATE_KV.get(key)) || "[]"); } catch (e) { arr = []; }
  if (!Array.isArray(arr)) arr = [];
  if (arr.length) { try { await env.STATE_KV.put(key, "[]"); } catch (e) { /* quota : les items ont été lus */ } }
  return arr;
}


// ═══ Durable Object StateHub : état live en mémoire + WebSocket (hibernation) ═══
// Le collector pousse (POST /push → mémoire), les dashboards reçoivent instantanément
// (WS "dash"), le collector est réveillé pour les commandes (WS "collector").
// KV = sauvegarde throttlée ≥ 85 s (≤ ~960 écritures/jour) + restauration au cold start.
export class StateHub {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.raw = null; this.restored = false; this.lastPersist = 0;
    // Files hors quota KV : commandes skills, ops Flash QS, config automation,
    // résultats de commandes. Persistées dans le stockage SQLite du DO.
    this.cmds = []; this.ops = []; this.autoCfg = null;
    this.results = new Map();
    this.queuesRestored = false;
  }
  async _restore() {
    if (this.restored) return;
    this.restored = true;
    if (this.raw) return;
    try { this.raw = await this.env.STATE_KV.get(KV_KEY, "text"); } catch (e) { this.raw = null; }
  }
  async _restoreQueues() {
    if (this.queuesRestored) return;
    this.queuesRestored = true;
    try {
      const saved = await this.state.storage.get("queues");
      if (saved && typeof saved === "object") {
        this.cmds = Array.isArray(saved.cmds) ? saved.cmds : [];
        this.ops = Array.isArray(saved.ops) ? saved.ops : [];
        this.autoCfg = saved.autoCfg || null;
      }
    } catch (e) { /* stockage indisponible : files en mémoire seule */ }
  }
  async _saveQueues() {
    try {
      await this.state.storage.put("queues", { cmds: this.cmds, ops: this.ops, autoCfg: this.autoCfg });
    } catch (e) { /* toléré : la mémoire du DO suffit si le storage échoue */ }
  }
  _wakeCollector() {
    for (const ws of this.state.getWebSockets("collector")) { try { ws.send('{"type":"wake"}'); } catch (e) {} }
  }
  async _persist(raw) {
    const now = Date.now();
    if (now - this.lastPersist < 85000) return;
    this.lastPersist = now;
    try { await this.env.STATE_KV.put(KV_KEY, raw); } catch (e) { /* quota : retenter au prochain push */ }
  }
  _broadcast(raw) {
    // 🔥 Les dashboards reçoivent l'état ; le collector n'est réveillé QUE par
    // /notify (commande/op écrite) — pas à chaque push, sinon /pull tourne à 2 s.
    for (const ws of this.state.getWebSockets("dash")) { try { ws.send(raw); } catch (e) {} }
  }
  async fetch(request) {
    const url = new URL(request.url);
    await this._restore();
    if (url.pathname === "/push" && request.method === "POST") {
      const raw = await request.text();
      if (raw && raw.length > 2) {
        this.raw = raw;
        try { this.state.waitUntil(this._persist(raw)); } catch (e) { await this._persist(raw); }
        this._broadcast(raw);
      }
      return json({ ok: true, ts: Date.now() }, 200, CORS);
    }
    if (url.pathname === "/state") {
      if (!this.raw) return json({ connected: false, stale: true, error: "no_state" }, 503, CORS);
      return new Response(this.raw, {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
      });
    }
    if (url.pathname === "/notify") {
      this._wakeCollector();
      return json({ ok: true }, 200, CORS);
    }
    // ─── Files hors quota KV (commandes skills, ops Flash QS, automation) ───
    if (url.pathname === "/cmd" && request.method === "POST") {
      const item = await request.json().catch(() => null);
      if (!item || !item.agent || !Array.isArray(item.changes)) return json({ error: "bad body" }, 400, CORS);
      await this._restoreQueues();
      this.cmds.push(item);
      if (this.cmds.length > 50) this.cmds = this.cmds.slice(-50);
      await this._saveQueues();
      this._wakeCollector();
      return json({ ok: true, queued: this.cmds.length }, 200, CORS);
    }
    if (url.pathname === "/op" && request.method === "POST") {
      const item = await request.json().catch(() => null);
      if (!item || !item.op) return json({ error: "bad body" }, 400, CORS);
      await this._restoreQueues();
      this.ops.push(item);
      if (this.ops.length > 100) this.ops = this.ops.slice(-100);
      await this._saveQueues();
      this._wakeCollector();
      return json({ ok: true, queued: this.ops.length }, 200, CORS);
    }
    if (url.pathname === "/autocfg" && request.method === "POST") {
      const cfg = await request.json().catch(() => null);
      if (!cfg || typeof cfg !== "object") return json({ error: "bad body" }, 400, CORS);
      await this._restoreQueues();
      this.autoCfg = cfg;
      await this._saveQueues();
      this._wakeCollector();
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/drain" && request.method === "GET") {
      await this._restoreQueues();
      const out = { cmds: this.cmds, flash_ops: this.ops, automation_cfg: this.autoCfg };
      this.cmds = []; this.ops = [];
      await this._saveQueues();
      return json(out, 200, CORS);
    }
    // ─── Résultats de commandes (éphémères, mémoire du DO) ───
    if (url.pathname === "/result" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.id) return json({ error: "bad body" }, 400, CORS);
      const now = Date.now();
      for (const [k, v] of this.results) { if (now - v.ts > 120000) this.results.delete(k); }
      this.results.set(String(b.id), { result: b.result || { ok: false }, ts: now });
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/result" && request.method === "GET") {
      const entry = this.results.get(url.searchParams.get("id") || "");
      if (!entry) return json({ status: "waiting" }, 200, CORS);
      this.results.delete(String(url.searchParams.get("id")));
      return json({ status: "done", result: entry.result }, 200, CORS);
    }
    if (url.pathname === "/ws" || url.pathname === "/state/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "expected_websocket" }, 426, CORS);
      const pair = new WebSocketPair();
      const role = url.searchParams.get("role") === "collector" ? "collector" : "dash";
      this.state.acceptWebSocket(pair[1], [role]);
      if (role === "dash" && this.raw) { try { pair[1].send(this.raw); } catch (e) {} }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return json({ error: "not_found" }, 404, CORS);
  }
  webSocketClose(ws) { try { ws.close(1000, "closed"); } catch (e) {} }
  webSocketError(ws) { try { ws.close(1011, "error"); } catch (e) {} }
}
