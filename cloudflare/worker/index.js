// ═══ Worker Cloudflare — API Pilotage VCC ═══
// Fichier à placer dans : cloudflare/worker/index.js
//
// Ce Worker :
// 1. Reçoit les données du collector (GitHub Actions) via POST /push
// 2. Sert les données au dashboard via GET /state, /agent_perf, etc.
// 3. Stocke tout dans D1 (table "state" key-value)

const VONAGE_API = 'https://emea.api.newvoicemedia.com';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-Key',
    };
    if (method === 'OPTIONS') return new Response(null, { headers: cors });

    try {
      // ═══ POST /push — reçoit les données du collector ═══
      if (path === '/push' && method === 'POST') {
        const apiKey = request.headers.get('X-API-Key');
        if (apiKey !== env.PUSH_API_KEY) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        const body = await request.json();
        const now = new Date().toISOString();
        for (const [key, value] of Object.entries(body)) {
          await env.DB.prepare(
            'INSERT OR REPLACE INTO state (key, value, updated_at) VALUES (?, ?, ?)'
          ).bind(key, JSON.stringify(value), now).run();
        }
        return json({ ok: true, pushed: Object.keys(body).length }, 200, cors);
      }

      // ═══ GET /state — retourne agents + queues + globals ═══
      if (path === '/state' && method === 'GET') {
        const keys = ['agents', 'queues', 'globals', 'connected', 'mode', 'last_agent_scrape', 'last_queue_scrape'];
        const data = await getState(env, keys);
        return json(data, 200, cors);
      }

      // ═══ GET /flash_qs — retourne Flash QS ═══
      if (path === '/flash_qs' && method === 'GET') {
        const data = await getState(env, ['flash_qs']);
        return json(data.flash_qs || { agents: [] }, 200, cors);
      }

      // ═══ GET /agent_perf — retourne performance agents ═══
      if (path === '/agent_perf' && method === 'GET') {
        const data = await getState(env, ['agent_perf']);
        return json(data.agent_perf || { agents: [] }, 200, cors);
      }

      // ═══ GET /agent_timelines — retourne timelines ═══
      if (path === '/agent_timelines' && method === 'GET') {
        const data = await getState(env, ['agent_timelines']);
        return json(data.agent_timelines || { agents: [] }, 200, cors);
      }

      // ═══ GET /agent_detail/:id — détail d'un agent ═══
      if (path.startsWith('/agent_detail/') && method === 'GET') {
        const agentId = path.split('/')[2];
        const all = await getState(env, ['agent_timelines']);
        const agents = all.agent_timelines?.agents || [];
        const found = agents.find(a => a.agentId === agentId);
        return json(found || { error: 'not found' }, found ? 200 : 404, cors);
      }

      // ═══ GET /alerts — retourne alertes DMT ═══
      if (path === '/alerts' && method === 'GET') {
        const data = await getState(env, ['alerts']);
        return json(data.alerts || { phone_alerts: [], mail_alerts: [], total: 0 }, 200, cors);
      }

      // ═══ GET /automation — config automation ═══
      if (path === '/automation' && method === 'GET') {
        const data = await getState(env, ['automation']);
        return json(data.automation || { enabled: false }, 200, cors);
      }

      // ═══ POST /automation — update config ═══
      if (path === '/automation' && method === 'POST') {
        const apiKey = request.headers.get('X-API-Key');
        if (apiKey !== env.PUSH_API_KEY) return json({ error: 'unauthorized' }, 401, cors);
        const body = await request.json();
        const now = new Date().toISOString();
        await env.DB.prepare(
          'INSERT OR REPLACE INTO state (key, value, updated_at) VALUES (?, ?, ?)'
        ).bind('automation', JSON.stringify(body), now).run();
        return json({ ok: true }, 200, cors);
      }

      // ═══ POST /flash_qs/manual — override manuel ═══
      if (path === '/flash_qs/manual' && method === 'POST') {
        const body = await request.json();
        const now = new Date().toISOString();
        const key = `manual_${body.comp}_${body.creneau_idx}_${body.field}`;
        await env.DB.prepare(
          'INSERT OR REPLACE INTO state (key, value, updated_at) VALUES (?, ?, ?)'
        ).bind(key, JSON.stringify(body), now).run();
        return json({ ok: true }, 200, cors);
      }

      // ═══ DELETE /flash_qs/manual — efface override ═══
      if (path === '/flash_qs/manual' && method === 'DELETE') {
        const body = await request.json();
        const key = `manual_${body.comp}_${body.creneau_idx}_${body.field}`;
        await env.DB.prepare('DELETE FROM state WHERE key = ?').bind(key).run();
        return json({ ok: true }, 200, cors);
      }

      // ═══ POST /flash_qs/clear_all_manual ═══
      if (path === '/flash_qs/clear_all_manual' && method === 'POST') {
        await env.DB.prepare("DELETE FROM state WHERE key LIKE 'manual_%'").run();
        return json({ ok: true }, 200, cors);
      }

      // ═══ POST /flash_qs/reload — recharge (no-op en cloud) ═══
      if (path === '/flash_qs/reload' && method === 'POST') {
        return json({ ok: true }, 200, cors);
      }

      // ═══ GET/POST /flash_qs/prev_capa — prévisions (stockées) ═══
      if (path === '/flash_qs/prev_capa' && method === 'GET') {
        const data = await getState(env, ['prev_capa']);
        return json(data.prev_capa || {}, 200, cors);
      }
      if (path === '/flash_qs/prev_capa' && method === 'POST') {
        const body = await request.json();
        const now = new Date().toISOString();
        await env.DB.prepare(
          'INSERT OR REPLACE INTO state (key, value, updated_at) VALUES (?, ?, ?)'
        ).bind('prev_capa', JSON.stringify(body), now).run();
        return json({ ok: true }, 200, cors);
      }

      // ═══ POST /refresh — no-op en cloud (le collector tourne en continu) ═══
      if (path === '/refresh' && method === 'POST') {
        return json({ ok: true, message: 'Cloud mode — collector runs continuously' }, 200, cors);
      }

      // ═══ POST /action_batch — no-op en cloud ═══
      if (path === '/action_batch' && method === 'POST') {
        return json({ ok: true, message: 'Cloud mode' }, 200, cors);
      }

      // ═══ GET /events — SSE non supporté en cloud, retourne état ═══
      if (path === '/events' && method === 'GET') {
        const data = await getState(env, ['agents', 'queues', 'globals']);
        return json({ type: 'state', state: data }, 200, cors);
      }

      // ═══ GET /health ═══
      if (path === '/health') {
        const r = await env.DB.prepare(
          "SELECT key, updated_at FROM state WHERE key NOT LIKE 'manual_%' ORDER BY updated_at DESC LIMIT 1"
        ).first();
        return json({ ok: true, last_update: r?.updated_at || 'never' }, 200, cors);
      }

      // ═══ GET / — sert le dashboard si présent ═══
      if (path === '/' || path === '/index.html') {
        return json({ ok: true, message: 'Pilotage VCC API. Dashboard on Cloudflare Pages.' }, 200, cors);
      }

      return json({ error: 'not found', path }, 404, cors);
    } catch (e) {
      return json({ error: e.message }, 500, cors);
    }
  }
};

async function getState(env, keys) {
  const placeholders = keys.map(() => '?').join(',');
  const r = await env.DB.prepare(
    `SELECT key, value FROM state WHERE key IN (${placeholders})`
  ).bind(...keys).all();
  const out = {};
  for (const row of r.results || []) {
    try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
  }
  return out;
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...cors },
  });
}
