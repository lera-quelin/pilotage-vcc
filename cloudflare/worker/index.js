// Cloudflare Worker — Version KV (fusion : état + file de commandes dashboard)
const STALE_MS = 120_000; // 2 push sans nouvelle (PUSH_INTERVAL collector = 90 s)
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

    // ─── POST /push (Reçoit les données du collector) ───
    if (path === "/push" && request.method === "POST") {
      if (request.headers.get("X-API-Key") !== env.PUSH_API_KEY) {
        return json({ error: "unauthorized" }, 401, CORS);
      }
      try {
        const body = await request.json();
        await env.STATE_KV.put(KV_KEY, JSON.stringify(body));
        return json({ ok: true, ts: Date.now() }, 200, CORS);
      } catch (e) {
        return json({ error: "kv_error", message: String(e) }, 500, CORS);
      }
    }

    // ─── GET /state (Lu par le dashboard) ───
    if (path === "/state" && request.method === "GET") {
      try {
        const raw = await env.STATE_KV.get(KV_KEY, "text");
        if (!raw) return json({ connected: false, stale: true, error: "no_state" }, 503, CORS);

        const data = JSON.parse(raw);
        const lastScrape = Number(data.last_agent_scrape || 0) * 1000;
        const ageMs = Date.now() - lastScrape;
        const stale = ageMs > STALE_MS;
        const connected = !stale && data.connected !== false;

        return json({ ...data, connected, stale, age_s: Math.round(ageMs / 1000) }, 200, CORS);
      } catch (e) {
        return json({ connected: false, stale: true, error: "kv_error" }, 500, CORS);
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
      try {
        const body = await request.json();
        if (!body || !body.agent || !Array.isArray(body.changes)) {
          return json({ error: "bad body" }, 400, CORS);
        }
        const id = crypto.randomUUID().slice(0, 8);
        await kvAppend(env, CMDS_KEY, { id, agent: body.agent, changes: body.changes, ts: Date.now() });
        return json({ id, queued: true }, 200, CORS);
      } catch (e) {
        return json({ error: "bad json" }, 400, CORS);
      }
    }

    // ─── GET /action_batch/result?id=… (Dashboard : long-poll du résultat, ~25 s max) ───
    if (path === "/action_batch/result" && request.method === "GET") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ error: "missing id" }, 400, CORS);
      for (let i = 0; i < 25; i++) {
        const raw = await env.STATE_KV.get("res:" + id);
        if (raw) {
          await env.STATE_KV.delete("res:" + id);
          let result = raw;
          try { result = JSON.parse(raw); } catch (e) { /* texte brut */ }
          return json({ status: "done", result }, 200, CORS);
        }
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
      if (path === "/pull" && request.method === "GET") {
        const [cmds, flash_ops, automationRaw] = await Promise.all([
          kvTakeAll(env, CMDS_KEY),
          kvTakeAll(env, OPS_KEY),
          env.STATE_KV.get("vcc_automation_cfg"),
        ]);
        let automation_cfg = null;
        try { automation_cfg = JSON.parse(automationRaw || "null"); } catch (e) {}
        return json({ cmds, flash_ops, automation_cfg }, 200, CORS);
      }

      // POST /cmdresult : résultat d'une commande exécutée
      if (path === "/cmdresult" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !body.id) return json({ error: "bad body" }, 400, CORS);
        await env.STATE_KV.put("res:" + body.id, JSON.stringify(body.result || { ok: false }), { expirationTtl: RES_TTL });
        return json({ ok: true }, 200, CORS);
      }
    }

    // ─── Réglages du dashboard (publics, appliqués par le collector) ───

    // POST /automation : configuration d'automatisation
    if (path === "/automation" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "bad body" }, 400, CORS);
      await env.STATE_KV.put("vcc_automation_cfg", JSON.stringify(body));
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/manual : override manuel {comp, creneau_idx, field, value}
    if (path === "/flash_qs/manual" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b || !b.comp || b.creneau_idx === undefined || !b.field) return json({ error: "bad body" }, 400, CORS);
      await kvAppend(env, OPS_KEY, { op: "set", comp: b.comp, creneau_idx: b.creneau_idx, field: b.field, value: b.value });
      return json({ ok: true }, 200, CORS);
    }

    // DELETE /flash_qs/manual : supprime un override {comp, creneau_idx, field?}
    if (path === "/flash_qs/manual" && request.method === "DELETE") {
      const b = await request.json().catch(() => ({}));
      await kvAppend(env, OPS_KEY, { op: "clear", comp: b.comp, creneau_idx: b.creneau_idx, field: b.field || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/clear_all_manual : efface toutes les saisies manuelles
    if (path === "/flash_qs/clear_all_manual" && request.method === "POST") {
      await kvAppend(env, OPS_KEY, { op: "clear_all" });
      return json({ ok: true, cleared_count: 0 }, 200, CORS);
    }

    // POST /flash_qs/reset_all : RESET COMPLET — efface snapshots + cumuls + manuel + cache KV
    // Utilisé pour repartir à zéro quand les données d'hier persistent dans le dashboard
    if (path === "/flash_qs/reset_all" && request.method === "POST") {
      await kvAppend(env, OPS_KEY, { op: "reset_all" });
      return json({ ok: true, message: "Reset complet transmis au collector" }, 200, CORS);
    }

    // POST /flash_qs/prev_capa : prévisions/capacitaire {previsions?, capacitaire?}
    if (path === "/flash_qs/prev_capa" && request.method === "POST") {
      const b = await request.json().catch(() => null);
      if (!b) return json({ error: "bad body" }, 400, CORS);
      await kvAppend(env, OPS_KEY, { op: "prev_capa", previsions: b.previsions || null, capacitaire: b.capacitaire || null });
      return json({ ok: true }, 200, CORS);
    }

    // POST /flash_qs/reload : recharge les prévisions depuis le fichier
    if (path === "/flash_qs/reload" && request.method === "POST") {
      await kvAppend(env, OPS_KEY, { op: "reload" });
      return json({ ok: true }, 200, CORS);
    }

    // Tout le reste : assets statiques (le HTML) — revalidés à chaque visite (pas de cache navigateur/edge pérenne)
    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "no-store, must-revalidate");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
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
async function kvAppend(env, key, item, cap = 50) {
  let arr = [];
  try { arr = JSON.parse((await env.STATE_KV.get(key)) || "[]"); } catch (e) { arr = []; }
  if (!Array.isArray(arr)) arr = [];
  arr.push(item);
  if (arr.length > cap) arr = arr.slice(-cap);
  await env.STATE_KV.put(key, JSON.stringify(arr));
}

// Consomme une file KV. Pas d'écriture si vide (préservation du quota KV gratuit).
async function kvTakeAll(env, key) {
  let arr = [];
  try { arr = JSON.parse((await env.STATE_KV.get(key)) || "[]"); } catch (e) { arr = []; }
  if (!Array.isArray(arr)) arr = [];
  if (arr.length) await env.STATE_KV.put(key, "[]");
  return arr;
}
