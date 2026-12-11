#!/usr/bin/env python3
"""VCC Collector — Tourne sur GitHub Actions (job long-lived 4h50).
Scrape Vonage toutes les 1 secondes, push vers Cloudflare Worker.

Optimisé pour :
- Cache Playwright (setup ~10s au lieu de 60s)
- Auth persistée (re-auth toutes les 30 min si besoin)
- Auto-release inclus (POST vers Vonage API)
- Push données vers Worker à chaque tick

Variables d'environnement :
- VONAGE_USER / VONAGE_PASS : credentials Vonage
- CLOUDFLARE_API_URL : URL du Worker (ex: https://pilotage-vcc.user.workers.dev)
- PUSH_API_KEY : clé API pour pousser vers le Worker
- TICK_INTERVAL : secondes entre chaque scrape (défaut: 1)
- MAX_RUNTIME_S : durée max avant exit (défaut: 17400 = 4h50)
"""

import asyncio, json, os, time, re, sys
from datetime import datetime, timezone, timedelta
from playwright.async_api import async_playwright
import httpx

# ═══ Config ═══
VONAGE_USER = os.environ.get("VONAGE_USER", "rlerajacquelin@fr.auchan.com")
VONAGE_PASS = os.environ.get("VONAGE_PASS", "r30T10A199604.")
WORKER_URL = os.environ.get("CLOUDFLARE_API_URL", "")
PUSH_KEY = os.environ.get("PUSH_API_KEY", "")
TICK_INTERVAL = float(os.environ.get("TICK_INTERVAL", "1"))
MAX_RUNTIME_S = int(os.environ.get("MAX_RUNTIME_S", "17400"))

PARIS_TZ = timezone(+1)
API_BASE = "https://emea.api.newvoicemedia.com"
TEAM_DASH = "https://emea.cc.vonage.com/CallCentre/portal/teamdashboards/2aafc04d-2682-453a-9a54-b2399ba04035?FilterSet=test&density=compact"
RTA_DASH = "https://emea.cc.vonage.com/CallCentre/portal/dashboards/438cbecf-3391-48c0-aace-51f0eccd8250?density=compact"
STATS_HEADERS = {
    "accept": "application/vnd.newvoicemedia.v3+json",
    "content-type": "application/json",
    "x-external-id": "CC-Dashboards",
    "x-requested-with": "XMLHttpRequest",
}

# Config automation (auto-release)
AUTO_CFG = {"enabled": True, "wrap_max_s": 45, "na_delay_s": 0, "rejected_delay_s": 5}
PAUSE_CATS = {"Away"}
PAUSE_SKIP = {"Connexion"}
WORK_CATS = {"Ready"}
RELEASE_SKIP = {"connected", "held", "alerting", "reserved", "dialing", "ringing", "consulting", "transferring"}
PRESENCE_READY_ID = "734966bb-e646-46c3-a122-617765e92f89"


def _now_paris(): return datetime.now(PARIS_TZ)
def _start_of_day_utc():
    n = _now_paris()
    s = n.replace(hour=0, minute=0, second=0, microsecond=0)
    return s.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")

def _dur_s(txt):
    m = re.findall(r"(\d+)\s*([dhms])", str(txt or "").lower())
    if not m: return None
    mult = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    return sum(int(n) * mult[u] for n, u in m)

def _ns(s):
    import unicodedata
    t = unicodedata.normalize("NFD", str(s or "")).encode("ascii","ignore").decode().lower()
    return re.sub(r"[\s_\-]+", " ", t).strip()

def _is_offline(s):
    n = _ns(s)
    return n.startswith("deconnexion") or n in ("logout", "offline", "logged out")

def _is_rejected(s):
    n = _ns(s)
    return n.startswith("rejected") or "callrejected" in n or n == "unexpected" or "noanswer" in n or "notaccepted" in n.replace(" ","")


async def api_fetch(page, path, method="GET", body=None):
    url = API_BASE + path
    js = """
    async ([url, method, body, headers]) => {
        const opts = {method, credentials: 'include', headers: headers || {}};
        if (body) opts.body = JSON.stringify(body);
        try {
            const r = await fetch(url, opts);
            const text = await r.text();
            let data = null; try { data = JSON.parse(text); } catch(e) { data = text; }
            return {ok: r.ok, status: r.status, data};
        } catch(e) { return {ok: false, error: String(e), status: 0}; }
    }
    """
    return await page.evaluate(js, [url, method, body, dict(STATS_HEADERS)])


async def login(context):
    page = await context.new_page()
    try:
        await page.goto("https://emea.cc.vonage.com/CallCentre/portal", timeout=30000)
        await page.wait_for_load_state("networkidle", timeout=15000)
        if "/portal/" in page.url and "login" not in page.url.lower():
            return True
        try:
            await page.fill('input[type="email"], input[name="username"], #username', VONAGE_USER, timeout=5000)
            await page.fill('input[type="password"], input[name="password"], #password', VONAGE_PASS, timeout=5000)
            await page.click('button[type="submit"], #submit, .login-btn', timeout=5000)
            await page.wait_for_load_state("networkidle", timeout=20000)
        except: pass
        ok = "portal" in page.url and "login" not in page.url.lower()
        return ok
    finally:
        await page.close()


async def scrape_agents(page):
    js = """
    () => {
        const trs = document.querySelectorAll('table#agent-table tbody tr[data-testid^="row-"]');
        const agents = [];
        trs.forEach(tr => {
            const rowUuid = tr.getAttribute('data-testid') || '';
            const isUuid = /^row-[0-9a-f]{8}-/.test(rowUuid);
            const cells = tr.querySelectorAll('td');
            if (cells.length < 5) return;
            function ext(td) {
                const cl = td.querySelectorAll('.clone');
                return cl.length > 1 ? cl[cl.length-1].textContent.trim() : td.textContent.trim();
            }
            function ps(t) {
                const p = t.split(/\\s+/); const d = p.length>1?p.slice(-1)[0]:''; 
                return [p.slice(0,-1).join(' ')||t, d];
            }
            const nm = ext(cells[0]); const name = nm.split(/\\s+/).slice(0,-1).join(' ')||nm;
            const [st,stD] = ps(ext(cells[1])); const [pr,prD] = ps(ext(cells[2]));
            const [it,itD] = ps(ext(cells[3]));
            const sk = ext(cells[4]).split('|').map(s=>s.trim()).filter(s=>s&&!s.startsWith('+'));
            agents.push({uuid:isUuid?rowUuid.replace('row-',''):'',agentNumber:'',name,agentState:st||'Unknown',
                agentStateDuration:stD,presenceState:pr||'Unknown',interactionState:it||'No interaction',
                interactionDuration:itD,skills:sk,groups:[]});
        });
        return agents;
    }
    """
    try: return await page.evaluate(js)
    except: return []


async def scrape_rta(page):
    js = """
    () => {
        const KNOWN = new Set(['Hyper','SAV','AFR','Drive','C2E','SAM','BCN FR','BCN EN',
            'Stock RED','Stock UPROXY','Stock FNR','Stock TSUPER','Stock THYPER',
            'Stock TQUALITE','Stock A2PAS','Global Appel','Global Mail']);
        const byT = {};
        document.querySelectorAll('.widget[id]').forEach(w => {
            const tEl = w.querySelector(':scope > .widget__header > .widget__header__title > .titleText');
            if (!tEl) return; const t = (tEl.textContent||'').trim(); if (!KNOWN.has(t)) return;
            const txt = (w.innerText||'').trim(); if (!txt) return;
            if (!byT[t] || byT[t].length > txt.length) byT[t] = {titre:t, texte:txt};
        });
        return Object.values(byT);
    }
    """
    try: ws = await page.evaluate(js)
    except: ws = []
    queues, globals_ = [], {}
    for w in ws:
        t, txt = w["titre"], w["texte"]
        k = {}
        for label, key in [("Average Handle Time","avgHandleTime"),("Service Level","serviceLevel"),
                           ("Offered","offered"),("Answered","answered")]:
            m = re.search(rf"{re.escape(label)}\s*\n\s*([^\n]+)", txt)
            if m:
                v = m.group(1).strip()
                try: k[key] = int(v) if key in ("offered","answered") else v
                except: k[key] = v
        if t.startswith("Stock ") or t in ["Hyper","SAV","AFR","Drive","C2E","SAM","BCN FR","BCN EN"]:
            queues.append({"name": t, **k})
        elif t in ("Global Appel","Global Mail"): globals_[t] = k
    return {"queues": queues, "globals": globals_}


async def fetch_interactions(page, agent_nums):
    """Fetch interactions per agent."""
    if not agent_nums: return {}
    fresh = {}
    for i in range(0, len(agent_nums), 100):
        batch = agent_nums[i:i+100]
        r = await api_fetch(page, "/interaction-control/interactions", "POST", {"agents": batch})
        if not r.get("ok"): continue
        data = r.get("data")
        if not isinstance(data, list): continue
        for row in data:
            if isinstance(row, dict) and row.get("agentId") is not None:
                items = []
                for it in (row.get("interactions") or []):
                    chans = it.get("channels") or []
                    me = next((c for c in chans if (c.get("party") or {}).get("role") == "ControllingAgent"), chans[0] if chans else {})
                    ip = it.get("inboundProperties") or {}
                    act = me.get("agentActivity") or {}
                    live = (it.get("liveness") or "").lower().replace("_","-").replace(" ","-")
                    media = it.get("mediaType") or ""
                    if live == "live": kind = "phone"
                    elif live == "non-live": kind = "mail"
                    elif live == "semi-live": kind = "chat"
                    elif "phone" in media.lower() or "voice" in media.lower(): kind = "phone"
                    elif "case" in media.lower() or "mail" in media.lower(): kind = "mail"
                    else: kind = "other"
                    if (it.get("direction") or "").lower() == "internal": kind = "internal"
                    items.append({"kind":kind,"media":media,"direction":it.get("direction",""),
                        "phase":(me.get("lifeCycle") or {}).get("phase",""),"since":(me.get("lifeCycle") or {}).get("since",""),
                        "held":bool(me.get("held")),"queue":ip.get("queueName",""),"service":ip.get("serviceName",""),
                        "guid":it.get("guid",""),"channelGuid":me.get("guid",""),
                        "activityName":act.get("name",""),"activityCategory":act.get("category","")})
                fresh[str(row["agentId"])] = items
    return fresh


async def auto_release(page, agents, interactions_map):
    """Auto-release agents in Rejected/Not Accepted/Wrap Up states."""
    if not AUTO_CFG["enabled"]: return []
    now = time.time()
    released = []
    for a in agents:
        u = a.get("uuid")
        if not u or _is_offline(a.get("agentState")): continue
        st = _ns(a.get("agentState"))
        kind = None
        if _is_rejected(a.get("agentState")): kind = "rejected"
        elif st == "not accepted": kind = "na"
        elif "wrap" in st: kind = "wrap"
        if not kind: continue
        if kind == "wrap" and AUTO_CFG.get("wrap_only_ready", True):
            pr = _ns(a.get("presenceState"))
            if pr != "ready": continue
        dur = _dur_s(a.get("agentStateDuration"))
        age = dur if dur is not None else 0
        if kind == "rejected": limit = AUTO_CFG.get("rejected_delay_s", 5)
        elif kind == "na": limit = AUTO_CFG.get("na_delay_s", 0)
        else: limit = AUTO_CFG.get("wrap_max_s", 45)
        if age < limit: continue
        items = interactions_map.get(str(a.get("agentNumber")), [])
        cands = [i for i in items if _ns(i.get("phase")) not in RELEASE_SKIP and i.get("channelGuid")]
        if not cands: continue
        it = cands[0]
        cguid = it.get("channelGuid")
        path = f"/interaction-control/channels/{cguid}/end-wrap"
        r = await api_fetch(page, path, "POST", None)
        ok = r.get("ok")
        released.append({"agent": a.get("name",""), "kind": kind, "ok": ok, "status": r.get("status")})
        if ok:
            # Also set to Prêt
            await asyncio.sleep(1)
            pres_path = f"/agents/{u}/presence"
            pres_r = await api_fetch(page, pres_path, "PATCH", {"presenceId": PRESENCE_READY_ID})
    return released


async def fetch_agent_perf(page):
    start_iso = _start_of_day_utc()
    all_items = []
    for pg in range(1, 4):
        path = f"/stats/agent-activities/interactions?include=Processed&start={start_iso}&limit=5000&page={pg}"
        r = await api_fetch(page, path, "GET")
        if not r.get("ok"): break
        data = r.get("data")
        if not isinstance(data, dict): break
        all_items.extend(data.get("items") or [])
        meta = data.get("meta") or {}
        if pg >= int(meta.get("pageCount", 1) or 1): break
    stats = {}
    for item in all_items:
        aid = str(item.get("agentId") or "")
        if not aid: continue
        inter = item.get("interaction") or {}
        direction = (inter.get("direction") or "").lower()
        medium = (inter.get("medium") or "").lower()
        mmgr = (inter.get("mediumManager") or "").lower()
        is_mail = "case" in medium or "salesforce" in mmgr
        if direction == "outbound":
            if (item.get("state") or "") == "Connected" and item.get("status") == "Completed":
                stats.setdefault(aid, _new_stats())["outbound_calls"] += 1
            continue
        state = item.get("state") or ""
        dur = item.get("duration") or 0
        s = stats.setdefault(aid, _new_stats())
        if is_mail:
            if state == "Ringing": s["mail_offered"] += 1
            elif state == "Connected" and item.get("status") == "Completed": s["mail_answered"] += 1; s["mail_talk_ms"] += dur
            elif state == "Wrap": s["mail_wrap_ms"] += dur
        else:
            if state == "Ringing": s["call_offered"] += 1
            elif state == "Connected" and item.get("status") == "Completed": s["call_answered"] += 1; s["call_talk_ms"] += dur
            elif state == "Wrap": s["call_wrap_ms"] += dur
    result = []
    for aid, s in stats.items():
        ca, co = s["call_answered"], s["call_offered"]
        ma, mo = s["mail_answered"], s["mail_offered"]
        result.append({"agentId":aid,"name":aid,
            "call_offered":co,"call_answered":ca,
            "call_dmt":int(round((s["call_talk_ms"]+s["call_wrap_ms"])/1000/ca)) if ca>0 else None,
            "call_qs":round(ca/co*100,1) if co>0 else None,
            "mail_offered":mo,"mail_answered":ma,
            "mail_dmt":int(round((s["mail_talk_ms"]+s["mail_wrap_ms"])/1000/ma)) if ma>0 else None,
            "mail_qs":round(ma/mo*100,1) if mo>0 else None,
            "outbound_calls":s["outbound_calls"],
            "qs":round((ca+ma)/(co+mo)*100,1) if (co+mo)>0 else None})
    result.sort(key=lambda x: x["call_answered"]+x["mail_answered"], reverse=True)
    return {"agents": result, "server_ts": time.time()}

def _new_stats():
    return {"call_offered":0,"call_answered":0,"call_talk_ms":0,"call_wrap_ms":0,
            "mail_offered":0,"mail_answered":0,"mail_talk_ms":0,"mail_wrap_ms":0,"outbound_calls":0}


async def fetch_timelines(page, known_ids):
    start_iso = _start_of_day_utc()
    all_items = []
    for pg in range(1, 4):
        path = f"/stats/agent-activities?include=Processed&start={start_iso}&limit=5000&page={pg}"
        r = await api_fetch(page, path, "GET")
        if not r.get("ok"): break
        data = r.get("data")
        if not isinstance(data, dict): break
        all_items.extend(data.get("items") or [])
        meta = data.get("meta") or {}
        if pg >= int(meta.get("pageCount", 1) or 1): break
    by_agent = {}
    for it in all_items:
        aid = str(it.get("agentId") or "")
        if aid: by_agent.setdefault(aid, []).append(it)
    result = []
    for aid in known_ids:
        items = by_agent.get(aid, [])
        if not items: continue
        items.sort(key=lambda x: x.get("start") or "")
        fw = lw = None
        for i, it in enumerate(items):
            if it.get("type") == "Workload": continue
            if (it.get("category") or "") == "LoggedOut": continue
            if fw is None: fw = i
            lw = i
        tl = []
        sm = {"ready_ms":0,"pause_ms":0,"connected_ms":0,"wrap_ms":0,"connexion_ms":0,"loggedout_ms":0,"pause_count":0,"has_pause":False}
        for i, it in enumerate(items):
            typ = it.get("type") or ""; cat = it.get("category") or ""; name = it.get("name") or ""; dur = it.get("duration") or 0
            if typ == "Workload": continue
            is_lo = cat == "LoggedOut"
            if is_lo:
                if fw is not None and lw is not None:
                    if i < fw or i > lw: continue
                else: continue
            is_pause = typ == "Presence" and cat in PAUSE_CATS and name not in PAUSE_SKIP
            is_work = typ == "Presence" and cat in WORK_CATS
            is_conn = typ == "Presence" and cat == "Away" and name == "Connexion"
            if typ == "Presence": label = name or cat
            elif typ == "Interaction": label = {"Ringing":"Sonnerie","Connected":"En appel","Wrap":"Wrap-up","Unexpected":"Non répondu"}.get(cat, cat)
            else: label = cat or typ
            color = "gray" if is_lo else "amber" if is_pause else "green" if is_work else "blue" if cat=="Connected" else "violet" if cat=="Wrap" else "cyan" if cat=="Ringing" else "rose" if cat=="Unexpected" else "orange" if is_conn else "slate"
            tl.append({"s":it.get("start") or "","l":label,"d":int(dur),"p":is_pause,"w":is_work,"lo":is_lo,"c":color,"m":(it.get("interaction") or {}).get("medium"),"dir":(it.get("interaction") or {}).get("direction")})
            if is_pause: sm["pause_ms"] += int(dur); sm["pause_count"] += 1; sm["has_pause"] = True
            elif is_conn: sm["connexion_ms"] += int(dur)
            elif is_work: sm["ready_ms"] += int(dur)
            elif is_lo: sm["loggedout_ms"] += int(dur)
            elif typ == "Interaction":
                if cat == "Connected": sm["connected_ms"] += int(dur)
                elif cat == "Wrap": sm["wrap_ms"] += int(dur)
        result.append({"agentId":aid,"name":aid,"timeline":tl,"summary":sm})
    result.sort(key=lambda x: x["name"])
    return {"agents": result, "server_ts": time.time()}


async def fetch_alerts(agents):
    phone, mail = [], []
    DMT_T = {"HYPER":300,"AFR":350,"DRIVE":343,"SAV":382,"MAIL":514}
    for a in agents:
        if _is_offline(a.get("agentState")): continue
        for it in (a.get("interactions") or []):
            kind = it.get("kind","")
            if kind not in ("phone","mail"): continue
            dur = _dur_s(it.get("since",""))
            if dur and dur > 300:
                alert = {"name":a.get("name",""),"state":a.get("agentState",""),"kind":kind,"duration_s":dur,"since":it.get("since",""),"queue":it.get("queue","")}
                (phone if kind=="phone" else mail).append(alert)
    return {"phone_alerts":phone,"mail_alerts":mail,"total":len(phone)+len(mail),"dmt_targets":DMT_T,"server_ts":time.time()}


async def push_to_worker(data):
    if not WORKER_URL or not PUSH_KEY: return False
    headers = {"Content-Type":"application/json","X-API-Key":PUSH_KEY}
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.post(f"{WORKER_URL}/push", json=data, headers=headers)
            return r.status_code == 200
    except: return False


async def main():
    start_time = time.time()
    print(f"🚀 VCC Collector démarré — {datetime.now().isoformat()}")
    print(f"   Tick: {TICK_INTERVAL}s | Max runtime: {MAX_RUNTIME_S}s ({MAX_RUNTIME_S//3600}h{(MAX_RUNTIME_S%3600)//60}m)")

    async with async_playwright() as p:
        browser = await p.chromium.launch_headless()
        context = await browser.new_context(viewport={"width":1920,"height":1080},
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")

        # Auth
        print("🔐 Auth Vonage...")
        if not await login(context):
            print("❌ Auth échouée — retry dans 30s")
            await asyncio.sleep(30)
            if not await login(context):
                print("❌ Auth échouée définitivement — exit")
                await browser.close()
                return
        print("✅ Authentifié")

        # Pages
        team_page = await context.new_page()
        await team_page.goto(TEAM_DASH, timeout=30000)
        await team_page.wait_for_load_state("networkidle", timeout=15000)

        rta_page = await context.new_page()
        await rta_page.goto(RTA_DASH, timeout=30000)
        await rta_page.wait_for_load_state("networkidle", timeout=15000)

        last_auth_check = time.time()
        tick_count = 0

        # ═══ Boucle principale (1 tick = 1 scrape + push) ═══
        while time.time() - start_time < MAX_RUNTIME_S:
            tick_start = time.time()
            tick_count += 1
            try:
                # Re-auth si nécessaire (toutes les 30 min)
                if time.time() - last_auth_check > 1800:
                    print("🔄 Re-auth...")
                    if await login(context):
                        last_auth_check = time.time()
                        print("✅ Re-auth OK")

                # Scrape agents
                agents = await scrape_agents(team_page)
                # Scrape queues
                rta = await scrape_rta(rta_page)
                # Fetch interactions
                nums = [a.get("agentNumber") for a in agents if a.get("agentNumber")]
                inter_map = await fetch_interactions(team_page, nums)
                for a in agents:
                    a["interactions"] = inter_map.get(str(a.get("agentNumber")), [])

                # Auto-release
                releases = await auto_release(team_page, agents, inter_map)
                if releases:
                    print(f"  🔄 {len(releases)} releases: {releases[0]['agent']}")

                # Fetch perf + timelines + alerts (moins fréquent = toutes les 30s)
                if tick_count % 30 == 1:
                    print("  📊 Fetch perf/timelines/alerts...")
                    perf = await fetch_agent_perf(team_page)
                    known_ids = {a.get("agentNumber") for a in agents if a.get("agentNumber")}
                    if not known_ids:
                        known_ids = {a.get("agentId") for a in perf.get("agents", [])}
                    timelines = await fetch_timelines(team_page, known_ids)
                    alerts = await fetch_alerts(agents)
                else:
                    perf = {"agents": [], "server_ts": time.time()}
                    timelines = {"agents": [], "server_ts": time.time()}
                    alerts = {"phone_alerts": [], "mail_alerts": [], "total": 0}

                # Push vers Worker
                push_data = {
                    "agents": agents,
                    "queues": rta.get("queues", []),
                    "globals": rta.get("globals", {}),
                    "connected": True,
                    "mode": "cloud",
                    "last_agent_scrape": time.time(),
                    "last_queue_scrape": time.time(),
                    "agent_perf": perf,
                    "agent_timelines": timelines,
                    "alerts": alerts,
                    "releases": releases,
                }
                ok = await push_to_worker(push_data)

                # Log
                elapsed = time.time() - tick_start
                if tick_count % 60 == 1:  # Log toutes les 60 ticks (~1 min)
                    print(f"  ✅ Tick #{tick_count} — {len(agents)} agents, {elapsed:.1f}s, push={'OK' if ok else 'KO'}")

            except Exception as e:
                print(f"  ❌ Tick #{tick_count} erreur: {str(e)[:100]}")

            # Sleep
            sleep_s = max(0, TICK_INTERVAL - (time.time() - tick_start))
            if sleep_s > 0:
                await asyncio.sleep(sleep_s)

    print(f"✅ Collector terminé — {tick_count} ticks en {int((time.time()-start_time)/60)}min")

    await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
