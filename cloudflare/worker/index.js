// Cloudflare Worker — État live + files + stockage portés par le Durable Object StateHub
const KV_KEY = "vcc_state";
const CMDS_KEY = "vcc_cmds";      // file des commandes skills du dashboard
const OPS_KEY = "vcc_flash_ops";  // file des ops Flash QS / réglages
const PLAN_KEY = "vcc_planning";  // fichiers xlsx du planning assiduité (mois courant)
// Module Audit : état des checklists par jour, clé KV dédiée (jamais partagée avec
// les autres données) + TTL 7 jours pour ne pas saturer le KV gratuit.
const AUDIT_KV_PREFIX = "audit_state:";
const AUDIT_TTL_S = 7 * 86400;        // expiration KV (secondes)
const AUDIT_TTL_MS = AUDIT_TTL_S * 1000;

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
    // Sauvegarde durable dans le SQLite du DO (throttlée ≥ 85 s) ; KV en lecture seule
    // sert uniquement de repli pour les données écrites avant la migration.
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

    // ─── Timelines live : canal dédié HORS WebSocket ───
    // POST /timelines (collector) : le DO garde les timelines en mémoire (diffusées
    // jamais via WS — 1-3 Mo à chaque push étaient le principal poids du canal).
    // GET /timelines (dashboard) : lecture à la demande, depuis la mémoire du DO.
    if (path === "/timelines" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      const raw = await request.text();
      if (!raw || raw.length < 2 || raw.length > 7 * 1024 * 1024) return json({ error: "bad_body" }, 400, CORS);
      try {
        const probe = JSON.parse(raw);
        if (!probe || !Array.isArray(probe.agents)) return json({ error: "bad_body" }, 400, CORS);
        if (!probe.agents.length) return json({ error: "empty_agents" }, 400, CORS);   // ne jamais remplacer une version bonne par du vide
      } catch (e) { return json({ error: "bad_json" }, 400, CORS); }
      try {
        const r = await hubFetch(env, "/tl_live", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw });
        if (!r.ok) throw new Error("hub /tl_live status " + r.status);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
      return json({ ok: true, ts: Date.now() }, 200, CORS);
    }
    if (path === "/timelines" && request.method === "GET") {
      try {
        const r = await hubFetch(env, "/tl_live" + (url.search || ""));
        if (r.ok) return new Response(r.body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
      } catch (e) { /* DO indisponible : erreur explicite ci-dessous */ }
      return json({ error: "no_timelines" }, 503, CORS);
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
        const r = await hubPost(env, "/arch", { date: d, agents: body.agents || [] });
        if (!r.ok) throw new Error("hub /arch status " + r.status);
        return json({ ok: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── GET /tl_arch?dates=2026-12-11,2026-12-12 (Dashboard : archives Timelines) ───
    if (path === "/tl_arch" && request.method === "GET") {
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 5);
      const days = {};
      try {
        const r = await hubFetch(env, "/arch?dates=" + encodeURIComponent(dates.join(",")));
        if (r.ok) {
          const data = await r.json();
          Object.assign(days, data.days || {});
        }
      } catch (e) { /* DO indisponible : fallback lecture KV */ }
      for (const d of dates) {
        if (days[d]) continue;
        try {
          const raw = await env.STATE_KV.get("tl_arch:" + d, "text");
          if (raw) days[d] = JSON.parse(raw);
        } catch (e) { /* journée ignorée */ }
      }
      return json({ days }, 200, CORS);
    }

    // ─── POST /day_arch (Collector : snapshot quotidien Flash QS / Perf pour export) ───
    if (path === "/day_arch" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      try {
        const body = await request.json();
        const kind = String(body.kind || "");
        const d = String(body.date || "");
        if (!["flash", "perf"].includes(kind)) return json({ error: "bad_kind" }, 400, CORS);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
        const r = await hubPost(env, "/dayarch", { kind, date: d, data: body.data || {} });
        if (!r.ok) throw new Error("hub /dayarch status " + r.status);
        return json({ ok: true }, 200, CORS);
      } catch (e) {
        return json({ error: "hub_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── GET /day_arch?kind=flash&dates=a,b,c (Dashboard : archives export) ───
    if (path === "/day_arch" && request.method === "GET") {
      const kind = url.searchParams.get("kind") || "";
      if (!["flash", "perf"].includes(kind)) return json({ error: "bad_kind" }, 400, CORS);
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 10);
      try {
        const r = await hubFetch(env, "/dayarch?kind=" + kind + "&dates=" + encodeURIComponent(dates.join(",")));
        if (r.ok) return new Response(r.body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
      } catch (e) { /* DO indisponible */ }
      return json({ days: {} }, 200, CORS);
    }

    // ─── GET /tl_arch_list (Collector : jours déjà archivés, pour ne pas re-fetcher) ───
    if (path === "/tl_arch_list" && request.method === "GET") {
      let dates = [];
      try {
        const r = await hubFetch(env, "/arch_dates");
        if (r.ok) dates = (await r.json()).dates || [];
      } catch (e) { /* DO indisponible : fallback lecture KV */ }
      const seen = new Set(dates);
      let cursor = undefined;
      try {
        do {
          const page = await env.STATE_KV.list({ prefix: "tl_arch:", cursor });
          for (const k of page.keys) {
            const d = k.name.slice("tl_arch:".length);
            if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !seen.has(d)) { dates.push(d); seen.add(d); }
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
      } catch (e) { /* lecture KV impossible : dates du DO seules */ }
      return json({ dates: dates.sort() }, 200, CORS);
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
      try {
        const r = await hubFetch(env, "/kv?key=" + PLAN_KEY);
        if (r.ok) {
          const raw = await r.text();
          return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", ...CORS } });
        }
      } catch (e) { /* DO indisponible : fallback lecture KV */ }
      const raw = await env.STATE_KV.get(PLAN_KEY, "text");
      if (!raw) return json({ error: "no_planning" }, 404, CORS);
      return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", ...CORS } });
    }

    // ─── Module Audit : état synchronisé (clé KV dédiée audit_state:<date>, TTL 7 j) ───
    // GET /api/audit?date=YYYY-MM-DD : lecture DO (SQLite audit:<date>) → repli KV.
    // POST /api/audit {date, rev, state} : écriture DO (source broadcast) + KV (TTL 7 j).
    // Aucune autre clé ni état existant n'est lu ou écrit par ces routes.
    if (path === "/api/audit" && request.method === "GET") {
      const d = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      try {
        const r = await hubFetch(env, "/audit_get?date=" + encodeURIComponent(d));
        if (r.ok) return new Response(r.body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
        if (r.status !== 404) throw new Error("hub /audit_get status " + r.status);
      } catch (e) { /* DO indisponible : repli lecture KV ci-dessous */ }
      let raw = null;
      try { raw = await env.STATE_KV.get(AUDIT_KV_PREFIX + d, "text"); } catch (e) { raw = null; }
      if (!raw) return json({ date: d, found: false }, 200, CORS);
      return new Response(raw, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    if (path === "/api/audit" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !b.state || typeof b.state !== "object") {
        return json({ error: "bad_body" }, 400, CORS);
      }
      const payload = {
        date: b.date,
        rev: Number(b.rev) || Date.now(),
        ts: Date.now(),
        state: {
          decisions: b.state.decisions || {},
          nice: b.state.nice || {},
          pannes: b.state.pannes || {}
        }
      };
      const raw = JSON.stringify(payload);
      if (raw.length > 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      let hubOk = false;
      try {
        const r = await hubPost(env, "/audit_set", payload);
        hubOk = r.ok;
      } catch (e) { hubOk = false; }
      let kvOk = false;
      try {
        await env.STATE_KV.put(AUDIT_KV_PREFIX + b.date, raw, { expirationTtl: AUDIT_TTL_S });
        kvOk = true;
      } catch (e) { kvOk = false; }   // quota KV épuisé : le DO reste la source de vérité
      if (!hubOk && !kvOk) return json({ error: "store_unavailable" }, 503, CORS);
      return json({ ok: true, stored: hubOk ? "hub+kv" : "kv", rev: payload.rev, ts: payload.ts }, 200, CORS);
    }

    // ─── Endpoints collector (protégés par X-API-Key) ───
    if (request.headers.get("X-API-Key") === env.PUSH_API_KEY) {

      // POST /planning : xlsx du planning (base64) téléchargés par le collector
      if (path === "/planning" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.month || !body.horaire || !body.horaire.b64) return json({ error: "bad body" }, 400, CORS);
        try {
          const r = await hubPost(env, "/kv", { key: PLAN_KEY, value: JSON.stringify(body) });
          if (!r.ok) throw new Error("hub /kv status " + r.status);
        } catch (e) {
          return json({ error: "hub_error", message: String(e) }, 500, CORS);
        }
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
      // lu par le dashboard via /action_batch/result)
      if (path === "/cmdresult" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.id) return json({ error: "bad body" }, 400, CORS);
        try {
          const r = await hubPost(env, "/result", { id: body.id, result: body.result || { ok: false } });
          if (!r.ok) throw new Error("hub /result status " + r.status);
        } catch (e) {
          return json({ error: "hub_error", detail: String(e).slice(0, 120) }, 500, CORS);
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

    // POST /mail_manual : override manuel d'un cumul mail Case-SF {hour, field, value}
    if (path === "/mail_manual" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || b.hour === undefined || !b.field) return json({ error: "bad body" }, 400, CORS);
      await hubOp(env, { op: "mail_set", hour: b.hour, field: b.field, value: b.value });
      return json({ ok: true }, 200, CORS);
    }

    // DELETE /mail_manual : supprime un override mail {hour, field?}
    if (path === "/mail_manual" && request.method === "DELETE") {
      const b = await request.json().catch(() => ({}));
      await hubOp(env, { op: "mail_clear", hour: b.hour, field: b.field || null });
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
// SQLite du DO = stockage durable (100k lignes/jour gratuites) ; KV = lecture seule (repli migration).
export class StateHub {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.raw = null; this.restored = false; this.lastPersist = 0;
    // Timelines live : canal dédié (mémoire mise à jour à chaque push collector,
    // SQLite throttlée 60 s pour survivre à un redémarrage du DO).
    this.tlRaw = null; this.tlRestored = false; this.lastTlPersist = 0;
    // Un dashboard qui lit GET /timelines marque une demande : le collector la
    // découvre dans la réponse de son /push (sans requête supplémentaire) et
    // passe les fetch Vonage en back-to-back tant que la demande est vivante.
    this.tlNeededUntil = 0;
    this.tlWantDate = "";   // jour affiché par le dashboard (GET /tl_live?date=) — fetch à la demande
    // Files hors quota KV : commandes skills, ops Flash QS, config automation,
    // résultats de commandes. Persistées dans le stockage SQLite du DO.
    this.cmds = []; this.ops = []; this.autoCfg = null;
    this.results = new Map();
    this.queuesRestored = false;
    // Table SQLite du DO : remplace TOUTES les écritures KV (état, planning,
    // archives Timelines). Limites gratuites : 100k lignes écrites/jour, 5 Go.
    this.sqlReady = false;
    try {
      this.state.blockConcurrencyWhile(() => {
        this.state.storage.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
        this.sqlReady = true;
      });
    } catch (e) { this.sqlReady = false; }
  }
  _ensureTable() {
    if (this.sqlReady) return true;
    try {
      this.state.storage.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
      this.sqlReady = true;
    } catch (e) { this.sqlReady = false; }
    return this.sqlReady;
  }
  _sqlSet(k, v) {
    this.state.storage.sql.exec(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
  _sqlGet(k) {
    const rows = this.state.storage.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray();
    return rows.length ? rows[0].v : null;
  }
  async _restore() {
    if (this.restored) return;
    this.restored = true;
    if (this.raw) return;
    try {
      if (this._ensureTable()) {
        const m = this._sqlGet("vcc_state_m");
        if (m) {
          const n = Math.min(8, (JSON.parse(m).n) || 1);
          let raw = "";
          for (let i = 0; i < n; i++) {
            const part = this._sqlGet("vcc_state_" + i);
            if (part == null) { raw = null; break; }
            raw += part;
          }
          if (raw) { this.raw = raw; return; }
        }
      }
    } catch (e) { /* SQL indisponible : fallback lecture KV ci-dessous */ }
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
  async _restoreTl() {
    if (this.tlRestored) return;
    this.tlRestored = true;
    try {
      if (!this._ensureTable()) return;
      const m = this._sqlGet("vcc_tl_m");
      if (!m) return;
      const n = Math.min(8, (JSON.parse(m).n) || 0);
      let raw = "";
      for (let i = 0; i < n; i++) {
        const part = this._sqlGet("vcc_tl_" + i);
        if (part == null) return;
        raw += part;
      }
      if (raw) {
        try {
          const p = JSON.parse(raw);
          if (p && Array.isArray(p.agents) && p.agents.length) this.tlRaw = raw;
        } catch (e) { /* version illisible : ignorée */ }
      }
    } catch (e) { /* SQL indisponible : mémoire seule */ }
  }
  async _persistTl(raw) {
    try {
      if (!this._ensureTable()) return;
      const CHUNK = 4 * 1024 * 1024;
      const n = Math.max(1, Math.ceil(raw.length / CHUNK));
      const prevM = this._sqlGet("vcc_tl_m");
      let prevN = 0;
      if (prevM) { try { prevN = (JSON.parse(prevM).n) || 0; } catch (e) {} }
      this._sqlSet("vcc_tl_m", JSON.stringify({ n }));
      for (let i = 0; i < n; i++) this._sqlSet("vcc_tl_" + i, raw.slice(i * CHUNK, (i + 1) * CHUNK));
      for (let i = n; i < prevN; i++) this.state.storage.sql.exec("DELETE FROM kv WHERE k = ?", "vcc_tl_" + i);
    } catch (e) { /* retenter au prochain push */ }
  }
  _wakeCollector() {
    for (const ws of this.state.getWebSockets("collector")) { try { ws.send('{"type":"wake"}'); } catch (e) {} }
  }
  async _persist(raw) {
    const now = Date.now();
    if (now - this.lastPersist < 85000) return;
    this.lastPersist = now;
    try {
      if (!this._ensureTable()) return;
      const CHUNK = 4 * 1024 * 1024;
      const n = Math.max(1, Math.ceil(raw.length / CHUNK));
      const prevM = this._sqlGet("vcc_state_m");
      let prevN = 0;
      if (prevM) { try { prevN = (JSON.parse(prevM).n) || 0; } catch (e) {} }
      this._sqlSet("vcc_state_m", JSON.stringify({ n }));
      for (let i = 0; i < n; i++) this._sqlSet("vcc_state_" + i, raw.slice(i * CHUNK, (i + 1) * CHUNK));
      for (let i = n; i < prevN; i++) this.state.storage.sql.exec("DELETE FROM kv WHERE k = ?", "vcc_state_" + i);
    } catch (e) { /* retenter au prochain push */ }
  }
  _broadcast(raw) {
    // 🔥 Les dashboards reçoivent l'état ; le collector n'est réveillé QUE par
    // /notify (commande/op écrite) — pas à chaque push, sinon /pull tourne à 2 s.
    for (const ws of this.state.getWebSockets("dash")) { try { ws.send(raw); } catch (e) {} }
  }
  _broadcastAudit(raw) {
    // Canal dédié module Audit : uniquement les WS ouverts avec ?channel=audit
    // (tag "audit", sans le tag "dash" → jamais d'état complet poussé dessus).
    for (const ws of this.state.getWebSockets("audit")) { try { ws.send(raw); } catch (e) {} }
  }
  async fetch(request) {
    const url = new URL(request.url);
    await this._restore();
    if (url.pathname === "/push" && request.method === "POST") {
      const raw = await request.text();
      if (raw && raw.length > 2) {
        this.raw = raw;
        // Push partiel (état agents rapide, X-Partial: 1) : diffusé mais PAS persisté —
        // la sauvegarde SQLite doit rester un push complet (flash_qs_internal inclus).
        if (request.headers.get("X-Partial") !== "1") {
          try { this.state.waitUntil(this._persist(raw)); } catch (e) { await this._persist(raw); }
        }
        this._broadcast(raw);
      }
      return json({ ok: true, ts: Date.now(), tl_needed: Date.now() < this.tlNeededUntil, tl_want: Date.now() < this.tlNeededUntil ? (this.tlWantDate || "") : "" }, 200, CORS);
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
    // ─── Stockage SQLite du DO (remplace les écritures KV) ───
    // POST /kv {key, value} — clés autorisées : vcc_planning, tl_arch:<date>
    if (url.pathname === "/kv" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.key || typeof b.value !== "string") return json({ error: "bad body" }, 400, CORS);
      if (!/^(vcc_planning|tl_arch:\d{4}-\d{2}-\d{2})/.test(b.key)) return json({ error: "bad key" }, 400, CORS);
      if (b.value.length > 7 * 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      this._sqlSet(b.key, b.value);
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/kv" && request.method === "GET") {
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const v = this._sqlGet(url.searchParams.get("key") || "");
      if (v == null) return json({ error: "not_found" }, 404, CORS);
      return new Response(v, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    // POST /arch {date, agents} : archive Timelines d'une journée (1 ligne par agent)
    if (url.pathname === "/arch" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !Array.isArray(b.agents)) return json({ error: "bad body" }, 400, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      for (const a of b.agents) {
        const aid = String((a && a.agentId) || "").slice(0, 64);
        if (!aid) continue;
        const v = JSON.stringify(a);
        if (v.length > 7 * 1024 * 1024) continue;
        this._sqlSet("tl_arch:" + b.date + ":" + aid, v);
      }
      let dates = [];
      const m = this._sqlGet("tl_arch_dates");
      if (m) { try { dates = JSON.parse(m) || []; } catch (e) {} }
      if (!dates.includes(b.date)) {
        dates.push(b.date); dates.sort();
        this._sqlSet("tl_arch_dates", JSON.stringify(dates));
      }
      return json({ ok: true }, 200, CORS);
    }
    // ─── Archives quotidiennes Flash QS / Perf (export multi-dates) ───
    // POST /dayarch {kind, date, data} — upsert (le collector réécrit la journée en cours)
    if (url.pathname === "/dayarch" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !["flash", "perf"].includes(b.kind || "") || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "")) return json({ error: "bad body" }, 400, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const v = JSON.stringify(b.data || {});
      if (v.length > 7 * 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      this._sqlSet(b.kind + "_arch:" + b.date, v);
      let dates = [];
      const m = this._sqlGet("dayarch_dates");
      if (m) { try { dates = JSON.parse(m) || []; } catch (e) {} }
      if (!dates.includes(b.date)) {
        dates.push(b.date); dates.sort();
        this._sqlSet("dayarch_dates", JSON.stringify(dates));
      }
      return json({ ok: true }, 200, CORS);
    }
    // GET /dayarch?kind=flash&dates=a,b : {days: {date: data}}
    if (url.pathname === "/dayarch" && request.method === "GET") {
      const kind = new URL(request.url).searchParams.get("kind") || "";
      if (!["flash", "perf"].includes(kind)) return json({ error: "bad_kind" }, 400, CORS);
      const dates = (new URL(request.url).searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 10);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const days = {};
      for (const d of dates) {
        const v = this._sqlGet(kind + "_arch:" + d);
        if (v) { try { days[d] = JSON.parse(v); } catch (e) {} }
      }
      return json({ days }, 200, CORS);
    }
    if (url.pathname === "/arch_dates" && request.method === "GET") {
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const m = this._sqlGet("tl_arch_dates");
      let dates = [];
      if (m) { try { dates = JSON.parse(m) || []; } catch (e) {} }
      return json({ dates }, 200, CORS);
    }
    // GET /arch?dates=a,b : archives Timelines réassemblées {days: {date: {date, agents}}}
    if (url.pathname === "/arch" && request.method === "GET") {
      const dates = (url.searchParams.get("dates") || "")
        .split(",").map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 5);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const days = {};
      for (const d of dates) {
        const rows = this.state.storage.sql.exec("SELECT v FROM kv WHERE k LIKE ?", "tl_arch:" + d + ":%").toArray();
        if (rows.length) {
          const agents = [];
          for (const r of rows) { try { agents.push(JSON.parse(r.v)); } catch (e) {} }
          days[d] = { date: d, agents };
        }
      }
      return json({ days }, 200, CORS);
    }
    // ─── Timelines live : POST (collector) met la mémoire à jour à chaque push ───
    if (url.pathname === "/tl_live" && request.method === "POST") {
      const raw = await request.text();
      if (raw && raw.length > 2) {
        let ok = true;
        try { const p = JSON.parse(raw); if (!p || !Array.isArray(p.agents) || !p.agents.length) ok = false; }
        catch (e) { ok = false; }
        if (ok) {
          this.tlRaw = raw;
          const now = Date.now();
          if (now - this.lastTlPersist >= 60000) {
            this.lastTlPersist = now;
            try { this.state.waitUntil(this._persistTl(raw)); } catch (e) { await this._persistTl(raw); }
          }
        }
      }
      return json({ ok: true }, 200, CORS);
    }
    if (url.pathname === "/tl_live" && request.method === "GET") {
      this.tlNeededUntil = Date.now() + 10000;   // demande vivante 10 s après le dernier poll dashboard
      const wantDate = url.searchParams.get("date") || "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(wantDate)) this.tlWantDate = wantDate;   // jour affiché par le dashboard : le collector fetch à la demande
      if (!this.tlRaw) await this._restoreTl();
      if (!this.tlRaw) return json({ error: "no_timelines" }, 404, CORS);
      return new Response(this.tlRaw, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }
    // ─── Module Audit : état des checklists (SQLite audit:<date>, TTL 7 j) ───
    // POST /audit_set : stockage + purge > 7 j + broadcast AUDIT_UPDATED aux WS "audit".
    if (url.pathname === "/audit_set" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !b.state || typeof b.state !== "object") return json({ error: "bad body" }, 400, CORS);
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const v = JSON.stringify(b);
      if (v.length > 1024 * 1024) return json({ error: "too_large" }, 413, CORS);
      this._sqlSet("audit:" + b.date, v);
      const now = Date.now();
      let idx = [];
      const m = this._sqlGet("audit_dates");
      if (m) { try { idx = JSON.parse(m) || []; } catch (e) { idx = []; } }
      const rec = idx.find(x => x && x.date === b.date);
      if (rec) rec.ts = now; else idx.push({ date: b.date, ts: now });
      const lim = now - AUDIT_TTL_MS;
      const keep = [];
      for (const x of idx) {
        if ((x.ts || 0) < lim) { try { this.state.storage.sql.exec("DELETE FROM kv WHERE k = ?", "audit:" + x.date); } catch (e) { /* purge retentée à la prochaine écriture */ } }
        else keep.push(x);
      }
      this._sqlSet("audit_dates", JSON.stringify(keep));
      this._broadcastAudit(JSON.stringify({ type: "AUDIT_UPDATED", date: b.date, rev: b.rev || now, ts: now, state: b.state }));
      return json({ ok: true }, 200, CORS);
    }
    // GET /audit_get?date= : lecture de l'état Audit d'un jour (404 si absent ou expiré)
    if (url.pathname === "/audit_get" && request.method === "GET") {
      if (!this._ensureTable()) return json({ error: "sql_unavailable" }, 500, CORS);
      const d = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad_date" }, 400, CORS);
      const v = this._sqlGet("audit:" + d);
      if (!v) return json({ error: "not_found" }, 404, CORS);
      try {
        const p = JSON.parse(v);
        if (p && p.ts && Date.now() - p.ts > AUDIT_TTL_MS) return json({ error: "expired" }, 404, CORS);
      } catch (e) { /* version illisible : renvoyée telle quelle */ }
      return new Response(v, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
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
      // Canal optionnel "audit" (module Audit) : tag dédié, aucune diffusion de
      // l'état complet — les clients existants (sans channel) ne changent pas.
      const channel = url.searchParams.get("channel") === "audit" ? "audit" : null;
      this.state.acceptWebSocket(pair[1], channel ? ["audit"] : [role]);
      if (role === "dash" && !channel && this.raw) { try { pair[1].send(this.raw); } catch (e) {} }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return json({ error: "not_found" }, 404, CORS);
  }
  webSocketClose(ws) { try { ws.close(1000, "closed"); } catch (e) {} }
  webSocketError(ws) { try { ws.close(1011, "error"); } catch (e) {} }
}
