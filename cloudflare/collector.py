#!/usr/bin/env python3
"""
VCC Collector — Version Cloud (Basé à 100% sur pilot.py original)
Conserve : Flash QS complet, Automatisation avancée, DMT API, Warmup, Scraping.
Auth : Fonction login robuste de collector.py original (Azure AD, AngularJS).
"""

import asyncio, base64, json, logging, math, re, sys, time, uuid, os, unicodedata, calendar
from collections import deque
from datetime import datetime, timedelta, timezone, time as dtime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, parse_qsl, urlencode
try:
    from zoneinfo import ZoneInfo
    PARIS_TZ = ZoneInfo("Europe/Paris")
    MADA_TZ = ZoneInfo("Indian/Antananarivo")   # journal des actions (demande utilisateur)
except Exception:
    PARIS_TZ = timezone(timedelta(hours=1))
    MADA_TZ = timezone(timedelta(hours=3))

from playwright.async_api import async_playwright, Page
import httpx

# ═══ Config ═══
VONAGE_USER = os.environ.get("VONAGE_USER") or ""
VONAGE_PASS = os.environ.get("VONAGE_PASS") or ""
WORKER_URL = os.environ.get("CLOUDFLARE_API_URL") or ""
WS_WAKE: asyncio.Event = asyncio.Event()   # réveil instantané des commandes via WebSocket
PUSH_KEY = os.environ.get("PUSH_API_KEY") or ""
TICK_INTERVAL = float(os.environ.get("TICK_INTERVAL", "1"))
MAX_RUNTIME_S = int(os.environ.get("MAX_RUNTIME_S", "17400"))
COLLECT_WINDOW_PARIS = os.environ.get("COLLECT_WINDOW_PARIS", "08:00-24:00")   # ⏰ fenêtre de collecte, heure de Paris (le collector démarre ≥ début et s'arrête à la fin ; « 24:00 » = minuit)

def _collect_window_paris() -> tuple:
    """Bornes (début, fin) de la fenêtre de collecte en heure de Paris.
    Format HH:MM-HH:MM ; hors fenêtre le collector refuse de démarrer et
    s'arrête automatiquement à la borne de fin (coupure MAX_RUNTIME_S)."""
    try:
        a, b = COLLECT_WINDOW_PARIS.split("-")
        h1, m1 = (int(x) for x in a.split(":"))
        h2, m2 = (int(x) for x in b.split(":"))
    except Exception:
        h1, m1, h2, m2 = 8, 0, 24, 0
    n = datetime.now(PARIS_TZ)
    day0 = n.replace(hour=0, minute=0, second=0, microsecond=0)
    start = day0 + timedelta(hours=h1, minutes=m1)
    end = day0 + timedelta(hours=h2, minutes=m2)
    if end <= start:
        end += timedelta(days=1)
    return (start, end)
# 🔥 Temps réel : push quasi à chaque tick (limite KV ignorée volontairement)
PUSH_INTERVAL = float(os.environ.get("PUSH_INTERVAL", "2"))
# Identité unique de ce processus collector : le DO détecte ainsi deux instances
# qui pousseraient en parallèle (elles s'écraseraient mutuellement → clignotement).
INSTANCE_ID = os.environ.get("COLLECTOR_INSTANCE_ID") or uuid.uuid4().hex[:12]
# Tirage des commandes du dashboard : secours uniquement — le WebSocket StateHub
# réveille le collector instantanément à chaque commande (PULL_INTERVAL ≠ latence réelle)
PULL_INTERVAL = float(os.environ.get("PULL_INTERVAL", "60"))
# 🔥 Rechargement de l'iframe Team toutes les 5 s : les skills modifiées par
# quelqu'un d'autre dans l'admin apparaissent sans attendre notre propre action
BROWSER_RELOAD_INTERVAL = float(os.environ.get("BROWSER_RELOAD_INTERVAL", "20"))
# Archive des timelines des jours passés : suffit à quelques minutes
ARCHIVE_INTERVAL = float(os.environ.get("ARCHIVE_INTERVAL", "300"))
# Planning assiduité : xlsx téléchargés du dépôt de données et poussés au Worker
PLANNING_REPO = os.environ.get("PLANNING_REPO") or "lera-quelin/data_extractions"
PLANNING_PATH = os.environ.get("PLANNING_PATH") or "Planing_Extraction"
PRIVATE_REPO_TOKEN = os.environ.get("PRIVATE_REPO_TOKEN") or ""
PLANNING_INTERVAL = float(os.environ.get("PLANNING_INTERVAL", "1800"))

if not all([VONAGE_USER, VONAGE_PASS, WORKER_URL, PUSH_KEY]):
    print("❌ Secrets manquants"); sys.exit(1)

TEAM_URL = "https://emea.cc.vonage.com/CallCentre/portal/teamdashboards/2aafc04d-2682-453a-9a54-b2399ba04035?FilterSet=test&density=compact"
RTA_URL  = "https://emea.cc.vonage.com/CallCentre/portal/dashboards/438cbecf-3391-48c0-aace-51f0eccd8250?density=compact"
API_BASE = "https://emea.api.newvoicemedia.com"
CONTAINER_CACHE_TTL = 300

COMPETENCIES = {
    "HYPER": ["FNR","QUALITE","RED","SUPER","THYPER","TSUPER","UPROXY","A2PAS","MYAUCHAN","TQUALITE","HYPER","AUCHAN GO"],
    "AFR":   ["TAUCHANFR","AFR"],
    "DRIVE": ["TDRIVE","DRIVE"],
    "SAV":   ["RED SAV","SAV","SAVED","TSAV"],
    "BCN":   ["BARCELONE FR"],
    "MAIL":  ["C Case","C A320","C Auchan GO","C Defi Waaoh","C Repartition Auchan Drive","C Repartition Auchan FR","C Repartition Hyper","C Repartition SAV"],
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(name)s] %(levelname)s: %(message)s", handlers=[logging.StreamHandler(sys.stdout)])
log = logging.getLogger("collector")

FLASH_QUEUE_COMP = {"Hyper": "HYPER", "AFR": "AFR", "Drive": "DRIVE", "SAV": "SAV", "C2E": "HYPER", "SAM": "SAV"}
DMT_TARGETS = {"HYPER": 300, "AFR": 350, "DRIVE": 343, "SAV": 382, "MAIL": 514}
ALERT_QUEUE_COMP = {"Hyper": "HYPER", "AFR": "AFR", "Drive": "DRIVE", "SAV": "SAV", "C2E": "HYPER", "SAM": "SAV", "BCN FR": "BCN", "BCN EN": "BCN"}

STATS_HEADERS = {"accept": "application/vnd.newvoicemedia.v3+json", "content-type": "application/json", "x-external-id": "CC-Dashboards", "x-requested-with": "XMLHttpRequest"}
INTERACTIONS_HEADERS = {"accept": "application/vnd.newvoicemedia.v5+json", "x-nvm-application": "TeamDashboardsUI"}
PRESENCE_HEADERS = {"accept": "application/vnd.newvoicemedia.v1+json", "x-nvm-application": "TeamDashboardsUI"}

# ─── Présence : catalogue des états + présence live par agent (API Vonage) ───
# GET /agents/presence-definitions : catalogue complet (presenceId, description,
# catégorie, selectable) - alimente le sélecteur de changement de présence du dashboard.
# GET /agents/presences/users?userId=u1,u2,… : présence actuelle par agent (source
# officielle, identique Vonage) - remplace l'état scrapé (texte exact + catégorie).
_PRESENCE_DEFS: dict[str, Any] = {"data": [], "ts": 0.0}
_PRESENCE_DEFS_TTL = 600.0
_PRESENCE_LIVE: dict[str, Any] = {"data": {}, "ts": 0.0}
_PRESENCE_LIVE_TTL = 10.0

async def fetch_presence_defs(c) -> list:
    now = time.time()
    if _PRESENCE_DEFS["data"] and now - _PRESENCE_DEFS["ts"] < _PRESENCE_DEFS_TTL:
        return _PRESENCE_DEFS["data"]
    r = await _api_fetch(c, "/agents/presence-definitions", "GET", None, timeout=15, extra_headers=PRESENCE_HEADERS)
    items = []
    raw = r.get("data")
    # La doc Vonage montre {"presenceDefinitions": [...]} : on accepte aussi une liste
    # directe et un wrapper imprévu (clé contenant "presence").
    if r.get("ok"):
        rows = None
        if isinstance(raw, dict):
            rows = raw.get("presenceDefinitions")
            if rows is None:
                for v in raw.values():
                    if isinstance(v, list) and v and isinstance(v[0], dict) and v[0].get("presenceId"):
                        rows = v; break
        elif isinstance(raw, list):
            rows = raw
        for d in (rows or []):
            if not isinstance(d, dict) or not d.get("presenceId"): continue
            cat = d.get("category") or {}
            items.append({"presenceId": str(d.get("presenceId")), "description": str(d.get("description") or ""),
                "categoryType": str(cat.get("categoryType") or ""), "categoryDescription": str(cat.get("description") or ""),
                "selectable": bool(d.get("selectable", True)), "isCustomState": bool(d.get("isCustomState"))})
        if items:
            _PRESENCE_DEFS["data"] = items; _PRESENCE_DEFS["ts"] = now
            log.info("[PRESENCE] catalogue : %d états (%d sélectionnables)", len(items), sum(1 for x in items if x["selectable"]))
        elif now - _PRESENCE_DEFS.get("warn_ts", 0.0) > 60.0:
            _PRESENCE_DEFS["warn_ts"] = now
            STATE["presence_defs_debug"] = {"ts": now, "kind": "vide", "status": r.get("status"), "reponse": str(raw)[:400]}
    elif now - _PRESENCE_DEFS.get("warn_ts", 0.0) > 60.0:
        _PRESENCE_DEFS["warn_ts"] = now
        STATE["presence_defs_debug"] = {"ts": now, "kind": "echec", "status": r.get("status"), "erreur": str(r.get("error") or "")[:200]}
    return _PRESENCE_DEFS["data"]

async def fetch_presence_live(c, uuids: list) -> dict:
    """Présence actuelle par agent : uuid → {presenceId, description, categoryType, updated}."""
    now = time.time()
    if _PRESENCE_LIVE["data"] and now - _PRESENCE_LIVE["ts"] < _PRESENCE_LIVE_TTL:
        return _PRESENCE_LIVE["data"]
    out = dict(_PRESENCE_LIVE["data"])   # un échec partiel ne vide jamais les dernières valeurs
    for i in range(0, len(uuids), 50):
        chunk = [u for u in uuids[i:i + 50] if _is_uuid(u)]
        if not chunk: continue
        r = await _api_fetch(c, "/agents/presences/users?userId=" + ",".join(chunk), "GET", None, timeout=12, extra_headers=PRESENCE_HEADERS)
        if not r.get("ok") or not isinstance(r.get("data"), list): continue
        for row in r["data"]:
            if not isinstance(row, dict): continue
            uid = str(row.get("userId") or ""); pres = row.get("presence") or {}
            if uid and pres.get("presenceId"):
                out[uid] = {"presenceId": str(pres.get("presenceId")), "description": str(pres.get("description") or ""),
                    "categoryType": str((pres.get("category") or {}).get("categoryType") or ""), "updated": str(row.get("updated") or "")}
    if out:
        _PRESENCE_LIVE["data"] = out; _PRESENCE_LIVE["ts"] = now
    return _PRESENCE_LIVE["data"]

def _ns(s) -> str:
    t = unicodedata.normalize("NFD", str(s or "")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[\s_\-]+", " ", t).strip()

def _dur_s(txt) -> int | None:
    m = re.findall(r"(\d+)\s*([dhms])", str(txt or "").lower())
    if not m: return None
    mult = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    return sum(int(n) * mult[u] for n, u in m)

_DUR_COLON = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2})$")

def _aht_s(txt) -> int | None:
    """AHT affiché par le portail : « 6m 20s » (lettre) ou « 06:20 » / « 1:06:20 » (h:mm:ss).
    Un format non reconnu (N/A, %) → None ; ne jamais inventer une valeur."""
    t = str(txt or "").strip()
    v = _dur_s(t)
    if v is not None: return v
    c = _DUR_COLON.match(t)
    if not c: return None
    return int(c.group(1) or 0) * 3600 + int(c.group(2)) * 60 + int(c.group(3))

def _start_of_day_utc_iso(days_back: int = 0):
    n = datetime.now(PARIS_TZ)
    s = (n - timedelta(days=days_back)).replace(hour=0, minute=0, second=0, microsecond=0)
    return s.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")

# ═══════════════════════════════════════════════════════════════════════
#  FLASH QS (Code original complet)
# ═══════════════════════════════════════════════════════════════════════
class FlashQS:
    def __init__(self, prev_path: Path, manual_path: Path, snapshots_path: Path | None = None):
        self.prev_path = prev_path
        self.manual_path = manual_path
        self.snapshots_path = snapshots_path or (prev_path.parent / "flash_qs_snapshots.json")
        self.prev = self._load_prev()
        self.manual = self._load_manual()
        self._manual_date = self._today_paris()   # 🔥 les saisies manuelles sont valables 1 jour
        self.snapshots: dict[str, list] = {c: [None]*self.creneaux_count for c in self.competencies}
        self.last_snap_cre_idx = -1
        self.current_cumuls: dict[str, dict[str, int]] = {c: {"offered": 0, "answered": 0} for c in self.competencies}
        self.dmt_creneau_events: dict[str, dict[int, int]] = {c: {} for c in self.competencies}   # DMT par créneau calculé DIRECTEMENT depuis les événements du jour (rétroactif)
        self.last_queues_seen_at = 0.0
        self._dmt_api_last = 0.0
        self._load_snapshots()

    def _load_prev(self) -> dict:
        try: return json.loads(self.prev_path.read_text(encoding="utf-8"))
        except Exception as e:
            log.warning("[FLASH-QS] prévisions non chargées (%s)", e)
            return {"start_hour_paris": 8, "start_minute_paris": 0, "creneaux_count": 13, "creneau_minutes": 60, "competencies": ["HYPER","AFR","DRIVE","SAV"], "daily_previsions": {}, "weight_matrix": {"weekday": [], "sunday": []}, "capacitaire_slots": []}

    def _load_manual(self) -> dict:
        try:
            if self.manual_path.exists(): return json.loads(self.manual_path.read_text(encoding="utf-8"))
            return {}
        except: return {}

    def _save_manual(self):
        try: self.manual_path.write_text(json.dumps(self.manual, indent=2, ensure_ascii=False), encoding="utf-8")
        except: pass

    def _load_snapshots(self):
        try:
            if not self.snapshots_path.exists(): return
            d = json.loads(self.snapshots_path.read_text(encoding="utf-8"))
            if d.get("date") != self._today_paris(): return
            self.snapshots = {c: [None]*self.creneaux_count for c in self.competencies}
            self.last_snap_cre_idx = -1
            self.current_cumuls = {c: {"offered": 0, "answered": 0} for c in self.competencies}
            idx = int(d.get("last_snap_cre_idx", -1))
            if idx >= 0 and idx < self.creneaux_count: self.last_snap_cre_idx = idx
            cc = d.get("current_cumuls") or {}
            for comp in self.competencies:
                if comp in cc and isinstance(cc[comp], dict): self.current_cumuls[comp].update(cc[comp])
            snaps = d.get("snapshots") or {}
            for comp in self.competencies:
                if comp in snaps and isinstance(snaps[comp], list):
                    for i, s in enumerate(snaps[comp]):
                        if i < self.creneaux_count and isinstance(s, dict): self.snapshots[comp][i] = s
        except Exception as e:
            log.warning("[FLASH-QS] chargement snapshots échoué (%s)", e)

    def _save_snapshots(self):
        try:
            data = {"date": self._today_paris(), "saved_at": self._now_paris().isoformat(), "last_snap_cre_idx": self.last_snap_cre_idx, "current_cumuls": {c: dict(self.current_cumuls[c]) for c in self.competencies}, "snapshots": {c: self.snapshots[c] for c in self.competencies}}
            self.snapshots_path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        except: pass

    # ─── 🔥 Édition distante (index.html → Worker → collector) ───
    def set_manual(self, comp, creneau_idx, field, value):
        try:
            if comp not in self.competencies: return False
            if not (0 <= int(creneau_idx) < self.creneaux_count): return False
            if field not in ("offered", "answered", "answered_lt60"): return False
            self.manual.setdefault(comp, {}).setdefault(str(int(creneau_idx)), {})[field] = value
            self._save_manual()
            return True
        except Exception as e:
            log.warning("[FLASH-QS] set_manual KO: %s", str(e)[:80]); return False

    def clear_manual(self, comp, creneau_idx, field=None):
        try:
            if comp not in self.manual: return False
            removed = False
            if field:
                if str(creneau_idx) in self.manual.get(comp, {}) and field in self.manual[comp][str(creneau_idx)]:
                    del self.manual[comp][str(creneau_idx)][field]; removed = True
                    if not self.manual[comp][str(creneau_idx)]: del self.manual[comp][str(creneau_idx)]
            else:
                if str(creneau_idx) in self.manual.get(comp, {}):
                    del self.manual[comp][str(creneau_idx)]; removed = True
            if not self.manual.get(comp): self.manual.pop(comp, None)
            self._save_manual()
            return removed
        except Exception as e:
            log.warning("[FLASH-QS] clear_manual KO: %s", str(e)[:80]); return False

    def clear_all_manual(self) -> int:
        count = sum(len(v) for v in (self.manual or {}).values())
        self.manual = {}
        self._save_manual()
        return count

    def reset_all(self) -> dict:
        """♻️ RESET COMPLET : snapshots + cumuls live + saisies manuelles (repart à zéro).
        Les cumuls se reconstruisent ensuite à partir des compteurs live de Vonage."""
        self.manual = {}
        self._save_manual()
        self.snapshots = {c: [None]*self.creneaux_count for c in self.competencies}
        self.last_snap_cre_idx = -1
        self.current_cumuls = {c: {"offered": 0, "answered": 0} for c in self.competencies}
        self._save_snapshots()
        log.info("[FLASH-QS] ♻️ reset_all : snapshots + cumuls live + saisies manuelles effacés")
        return {"snapshots": True, "cumuls": True, "manual": True}

    def update_prev_capa(self, previsions=None, capacitaire=None) -> bool:
        changed = False
        if previsions and isinstance(previsions, dict):
            for comp, vals in previsions.items():
                if comp in self.competencies and isinstance(vals, list) and len(vals) == self.creneaux_count:
                    self.prev.setdefault("previsions", {})[comp] = [int(v) for v in vals]; changed = True
        if capacitaire and isinstance(capacitaire, dict):
            for comp, vals in capacitaire.items():
                if comp in self.competencies and isinstance(vals, list) and len(vals) == self.creneaux_count:
                    self.prev.setdefault("capacitaire", {})[comp] = [int(v) for v in vals]; changed = True
        if changed:
            try: self.prev_path.write_text(json.dumps(self.prev, indent=2, ensure_ascii=False), encoding="utf-8")
            except Exception as e: log.warning("[FLASH-QS] sauvegarde prévisions KO: %s", str(e)[:80])
        return changed

    def reload_prev(self):
        self.prev = self._load_prev()
        self.snapshots = {c: [None]*self.creneaux_count for c in self.competencies}
        self.last_snap_cre_idx = -1
        self._load_snapshots()

    @property
    def creneaux_count(self) -> int: return int(self.prev.get("creneaux_count", 13))
    @property
    def creneau_minutes(self) -> int: return int(self.prev.get("creneau_minutes", 60))
    @property
    def start_hour_paris(self) -> int: return int(self.prev.get("start_hour_paris", 8))
    @property
    def start_minute_paris(self) -> int: return int(self.prev.get("start_minute_paris", 0))
    @property
    def competencies(self) -> list[str]: return list(self.prev.get("competencies", ["HYPER","AFR","DRIVE","SAV"]))

    def _now_paris(self) -> datetime: return datetime.now(PARIS_TZ)
    def _today_paris(self) -> str: return self._now_paris().strftime('%Y-%m-%d')
    def _is_sunday(self) -> bool: return self._now_paris().weekday() == 6
    
    def _start_today_paris(self) -> datetime:
        n = self._now_paris(); return n.replace(hour=self.start_hour_paris, minute=self.start_minute_paris, second=0, microsecond=0)
        
    def creneau_start_paris(self, idx: int) -> datetime: return self._start_today_paris() + timedelta(minutes=self.creneau_minutes * idx)
    
    def current_creneau_idx(self) -> int:
        elapsed_min = (self._now_paris() - self._start_today_paris()).total_seconds() / 60.0
        if elapsed_min < 0: return -1
        return min(int(elapsed_min // self.creneau_minutes), self.creneaux_count - 1)

    def _get_daily_prev(self) -> dict:
        daily = self.prev.get("daily_previsions", {}); today = self._today_paris()
        if today in daily: return daily[today]
        if daily: return daily[min(daily.keys(), key=lambda d: abs(datetime.strptime(d, '%Y-%m-%d') - self._now_paris()))]
        return {c: 0 for c in self.competencies}

    def _get_weight_slots(self) -> list:
        wm = self.prev.get("weight_matrix", {}); return wm.get("sunday" if self._is_sunday() else "weekday", wm.get("weekday", []))

    def _compute_creneau_prev(self, comp: str, creneau_idx: int) -> int:
        daily_vol = self._get_daily_prev().get(comp, 0); slots = self._get_weight_slots()
        w1 = slots[creneau_idx * 2].get(comp, 0) if creneau_idx * 2 < len(slots) else 0
        w2 = slots[creneau_idx * 2 + 1].get(comp, 0) if creneau_idx * 2 + 1 < len(slots) else 0
        return round((daily_vol or 0) * ((w1 or 0) + (w2 or 0)))

    def _compute_creneau_capa(self, comp: str, creneau_idx: int) -> int:
        capa_slots = self.prev.get("capacitaire_slots", [])
        c1 = capa_slots[creneau_idx * 2].get(comp, 0) if creneau_idx * 2 < len(capa_slots) else 0
        c2 = capa_slots[creneau_idx * 2 + 1].get(comp, 0) if creneau_idx * 2 + 1 < len(capa_slots) else 0
        return (c1 or 0) + (c2 or 0)

    @property
    def previsions(self) -> dict[str, list[int]]:
        if "daily_previsions" not in self.prev and "previsions" in self.prev: return self.prev.get("previsions", {})
        return {comp: [self._compute_creneau_prev(comp, i) for i in range(self.creneaux_count)] for comp in self.competencies}

    @property
    def capacitaire(self) -> dict[str, list[int]]:
        if "capacitaire_slots" not in self.prev and "capacitaire" in self.prev: return self.prev.get("capacitaire", {})
        return {comp: [self._compute_creneau_capa(comp, i) for i in range(self.creneaux_count)] for comp in self.competencies}

    def update_from_queues(self, queues: list[dict]):
        if not queues: return
        # 🔥 Rollover jour : les saisies manuelles d'hier ne doivent jamais fuir sur aujourd'hui
        today = self._today_paris()
        if getattr(self, "_manual_date", today) != today:
            n = sum(len(v) for v in (self.manual or {}).values())
            log.info("[FLASH-QS] 📅 Changement de jour (%s → %s) : purge de %d saisie(s) manuelle(s) d'hier",
                     getattr(self, "_manual_date", "?"), today, n)
            self.manual = {}
            self._save_manual()
            self._manual_date = today
            for comp in self.competencies:
                self.current_cumuls[comp].pop("dmt_actual", None)
        self.last_queues_seen_at = time.time()
        for comp in self.competencies:
            queue_names = [k for k, v in FLASH_QUEUE_COMP.items() if v == comp]
            q = next((qq for qq in queues if (qq.get("name", "") or "").strip() in queue_names), None)
            if q:
                try:
                    off = int(q.get("offered", 0) or 0); ans = int(q.get("answered", 0) or 0)
                    self.current_cumuls[comp]["offered"] = off; self.current_cumuls[comp]["answered"] = ans
                except: off, ans = self.current_cumuls[comp].get("offered", 0), self.current_cumuls[comp].get("answered", 0)
                sl = q.get("serviceLevel"); sla_pct = None
                if sl is not None:
                    try:
                        sl_str = str(sl).strip().rstrip('%').replace(',', '.').replace(' ', '')
                        sla_pct = round(float(sl_str), 1) if sl_str else None
                        self.current_cumuls[comp]["sla"] = sla_pct
                    except: pass
                if sla_pct is not None: self.current_cumuls[comp]["answered_lt60"] = round(sla_pct * off / 100)
                aht = q.get("avgHandleTime")
                if aht is not None:
                    aht_secs = _aht_s(str(aht))
                    if aht_secs and aht_secs > 0 and ans > 0: self.current_cumuls[comp]["dmt_actual"] = aht_secs
        cur_idx = self.current_creneau_idx()
        if cur_idx < 0: return
        if cur_idx > self.last_snap_cre_idx:
            for comp in self.competencies:
                self.snapshots[comp][cur_idx] = {"ts": self._now_paris().isoformat(), "offered": self.current_cumuls[comp]["offered"], "answered": self.current_cumuls[comp]["answered"], "answered_lt60": self.current_cumuls[comp].get("answered_lt60", 0), "sla": self.current_cumuls[comp].get("sla"), "dmt_actual": self.current_cumuls[comp].get("dmt_actual")}
            missing = [i for i in range(self.last_snap_cre_idx + 1, cur_idx) if self.snapshots[self.competencies[0]][i] is None]
            if missing:
                # Pas de backfill fictif : les créneaux écoulés pendant un arrêt du
                # collector restent vides (affichés « – » côté dashboard). Remplir avec
                # le cumul courant écraserait l'historique par une valeur unique.
                log.warning("[FLASH-QS] créneau(x) %s non collecté(s) (collector arrêté) — laissés vides, affichés « – »", missing)
            self.last_snap_cre_idx = cur_idx
        self._save_snapshots()

    async def refresh_dmt_from_api(self, container) -> bool:
        now = time.time()
        if now - self._dmt_api_last < 10.0: return True
        self._dmt_api_last = now
        start_iso = _start_of_day_utc_iso()
        all_items = []
        for page in range(1, 4):
            path = f"/stats/agent-activities/interactions?include=Processed&start={start_iso}&limit=5000&page={page}"
            try: r = await _api_fetch(container, path, "GET", None, timeout=15, extra_headers=STATS_HEADERS)
            except: break
            if not r.get("ok") or not isinstance(r.get("data"), dict): break
            all_items.extend(r["data"].get("items") or [])
            if page >= int(r["data"].get("meta", {}).get("pageCount", 1) or 1): break
        
        agent_comp_map = {}
        for a in STATE.get("agents", []):
            aid = str(a.get("agentNumber") or "")
            skills = {str(x).strip() for x in (a.get("skills") or [])}
            for comp, req in COMPETENCIES.items():
                if comp in skills or any(s in req for s in skills):
                    agent_comp_map[aid] = comp; break
        comp_stats = {}
        cre_events: dict[str, dict[int, list]] = {c: {} for c in self.competencies}
        start_today = self._start_today_paris()
        for item in all_items:
            aid = str(item.get("agentId") or "")
            inter = item.get("interaction") or {}
            comp = _queue_comp_of(inter) or agent_comp_map.get(aid)
            if not comp: continue
            if (inter.get("direction") or "").lower() == "outbound": continue
            medium = (inter.get("medium") or "").lower(); mmgr = (inter.get("mediumManager") or "").lower()
            if "case" in medium or "salesforce" in mmgr: continue
            state = item.get("state") or item.get("category") or ""; dur = item.get("duration") or 0
            is_ans = state == "Connected" and item.get("status") == "Completed"
            is_wrap = state == "Wrap"
            if comp not in comp_stats: comp_stats[comp] = [0, 0]
            if is_ans:
                comp_stats[comp][0] += int(dur); comp_stats[comp][1] += 1
            elif is_wrap:
                comp_stats[comp][0] += int(dur)
            # DMT par créneau reconstruit DIRECTEMENT depuis les événements horodatés :
            # rétroactif — un créneau où la fetch DMT a échoué (snapshot manquant) est
            # recalculé ici à chaque passe au lieu de rester « - » toute la journée.
            st = str(item.get("start") or "")
            if (is_ans or is_wrap) and st:
                try:
                    dt = datetime.fromisoformat(st.replace("Z", "+00:00"))
                    if dt.tzinfo:
                        dt_par = dt.astimezone(PARIS_TZ)
                        if dt_par >= start_today:
                            idx = int((dt_par - start_today).total_seconds() // 60 // self.creneau_minutes)
                            if 0 <= idx < self.creneaux_count:
                                acc = cre_events[comp].setdefault(idx, [0, 0])
                                acc[0] += int(dur)
                                if is_ans: acc[1] += 1
                except Exception: pass
        for comp in self.competencies:
            for idx, (dur_ms, cnt) in cre_events[comp].items():
                if cnt > 0 and dur_ms > 0:
                    self.dmt_creneau_events[comp][idx] = int(round(dur_ms / 1000 / cnt))
        
        for comp in self.competencies:
            s = comp_stats.get(comp)
            if s and s[1] > 0:
                aht_s = int(round(s[0] / 1000 / s[1]))
                if aht_s > 0: self.current_cumuls[comp]["dmt_actual"] = aht_s
        return True

    def _creneau_cumul(self, comp: str, idx: int) -> dict:
        mo = self.manual.get(comp, {}).get(str(idx), {})
        cur_idx = self.current_creneau_idx()
        cum_off, cum_ans, cum_lt60 = mo.get("offered"), mo.get("answered"), mo.get("answered_lt60")
        if cum_off is not None and cum_ans is not None and cum_lt60 is not None:
            return {"offered": int(cum_off), "answered": int(cum_ans), "answered_lt60": int(cum_lt60)}
        snap_end = self.snapshots[comp][idx + 1] if idx + 1 < self.creneaux_count else None
        if snap_end is None and idx == cur_idx:
            snap_end = {"offered": self.current_cumuls[comp]["offered"], "answered": self.current_cumuls[comp]["answered"], "answered_lt60": self.current_cumuls[comp].get("answered_lt60", 0)}
        if snap_end:
            off, ans, lt60 = int(snap_end.get("offered", 0)), int(snap_end.get("answered", 0)), int(snap_end.get("answered_lt60", 0))
            if cum_off is not None: off = int(cum_off)
            if cum_ans is not None: ans = int(cum_ans)
            if cum_lt60 is not None: lt60 = int(cum_lt60)
            return {"offered": off, "answered": ans, "answered_lt60": lt60}
        snap_start = self.snapshots[comp][idx] if idx < len(self.snapshots[comp]) else None
        if snap_start:
            off, ans, lt60 = int(snap_start.get("offered", 0)), int(snap_start.get("answered", 0)), int(snap_start.get("answered_lt60", 0))
            if cum_off is not None: off = int(cum_off)
            if cum_ans is not None: ans = int(cum_ans)
            if cum_lt60 is not None: lt60 = int(cum_lt60)
            return {"offered": off, "answered": ans, "answered_lt60": lt60}
        return {"offered": int(cum_off) if cum_off is not None else 0, "answered": int(cum_ans) if cum_ans is not None else 0, "answered_lt60": int(cum_lt60) if cum_lt60 is not None else 0}

    def _creneau_delta(self, comp: str, idx: int) -> tuple[int, int, int]:
        end = self._creneau_cumul(comp, idx)
        start = {"offered": 0, "answered": 0, "answered_lt60": 0} if idx == 0 else self._creneau_cumul(comp, idx - 1)
        return max(0, end["offered"] - start["offered"]), max(0, end["answered"] - start["answered"]), max(0, end["answered_lt60"] - start["answered_lt60"])

    def _creneau_collected(self, comp: str, idx: int) -> bool:
        """True si le cumul de fin de créneau est réellement connu : saisie manuelle,
        créneau en cours (valeurs live), ou snapshot de fin (créneau suivant) existant.
        Un créneau écoulé pendant un arrêt du collector n'est PAS collecté → le
        dashboard affiche « – » au lieu d'une valeur inventée."""
        if self.manual.get(comp, {}).get(str(idx)): return True
        cur_idx = self.current_creneau_idx()
        if idx == cur_idx: return True
        return bool(self.snapshots[comp][idx + 1]) if 0 <= idx + 1 < self.creneaux_count else False

    def _creneau_sla(self, comp: str, idx: int) -> float | None:
        cur_idx = self.current_creneau_idx()
        if cur_idx < 0 or idx > cur_idx: return None
        if idx == cur_idx: return self.current_cumuls[comp].get("sla")
        if idx + 1 < self.creneaux_count:
            snap_end = self.snapshots[comp][idx + 1]
            if snap_end and snap_end.get("sla") is not None: return snap_end.get("sla")
        return self.current_cumuls[comp].get("sla")

    def _creneau_dmt_cumul(self, comp: str, idx: int) -> int | None:
        cur_idx = self.current_creneau_idx()
        if cur_idx < 0 or idx > cur_idx: return None
        if idx == cur_idx: return self.current_cumuls[comp].get("dmt_actual")
        if idx + 1 < self.creneaux_count:
            snap_end = self.snapshots[comp][idx + 1]
            if snap_end and snap_end.get("dmt_actual") is not None: return snap_end.get("dmt_actual")
        return None

    def _creneau_dmt(self, comp: str, idx: int) -> int | None:
        cur_idx = self.current_creneau_idx()
        ev = self.dmt_creneau_events.get(comp, {}).get(idx)
        dmt_end = self._creneau_dmt_cumul(comp, idx); vol_end = self._creneau_cumul(comp, idx)["answered"]
        # Créneau terminé : la mesure DIRECTE par événements prime (les snapshots
        # « backfillés » d'un redémarrage donnent des approximations ou du vide).
        if cur_idx >= 0 and idx < cur_idx and ev is not None: return ev
        if dmt_end is None or vol_end <= 0: return ev
        if idx == 0: return int(round(dmt_end))
        dmt_start = self._creneau_dmt_cumul(comp, idx - 1); vol_start = self._creneau_cumul(comp, idx - 1)["answered"]
        # Repli : sans point de départ (snapshot manquant) ni événements, on renvoie
        # la DMT cumulée de fin de créneau plutôt que « - » pour un créneau écoulé
        # ayant eu du trafic (approximation, jamais d'invention si vol_end = 0).
        approx = int(round(dmt_end)) if (idx < cur_idx and vol_end > 0) else ev
        if dmt_start is None or vol_start < 0: return approx
        vol_delta = vol_end - vol_start
        if vol_delta <= 0: return approx
        dmt_creneau = (dmt_end * vol_end - dmt_start * vol_start) / vol_delta
        return int(round(dmt_creneau)) if dmt_creneau >= 0 else approx

    def get_creneau_data(self, idx: int) -> dict:
        out = {}
        total_recus_creneau = sum(self._creneau_delta(c, idx)[0] for c in self.competencies)
        for comp in self.competencies:
            prev_list = self.previsions.get(comp, []); capa_list = self.capacitaire.get(comp, [])
            prev = prev_list[idx] if idx < len(prev_list) else 0; capa = capa_list[idx] if idx < len(capa_list) else 0
            cum_prev = sum(prev_list[:idx + 1]) if idx < len(prev_list) else (prev if prev else 0)
            recus, traites, lt60 = self._creneau_delta(comp, idx)
            qs = (traites / recus) if recus > 0 else None; qp = (recus / prev) if prev > 0 else None; tp = (traites / prev) if prev > 0 else None
            qs_60 = (lt60 / recus) if recus > 0 else None; qs_115 = (traites / (prev * 1.15)) if (prev > 0 and qp is not None and qp > 1.15) else None
            adh_pen = (0.92 * tp) if (qp is not None and qp > 1.15 and tp is not None) else qs
            t_capa = (traites / capa) if (capa > 0 and (recus > 0 or traites > 0)) else None
            r_capa = (recus / capa) if (capa > 0 and (recus > 0 or traites > 0)) else None
            poids = (recus / total_recus_creneau) if total_recus_creneau > 0 else None
            sla_vonage = self._creneau_sla(comp, idx); ecart = recus - prev; alerte_qp = abs(ecart) > 50
            cumuls = self._creneau_cumul(comp, idx); has_manual = bool(self.manual.get(comp, {}).get(str(idx), {}))
            dmt_actual = self.current_cumuls[comp].get("dmt_actual"); dmt_target = DMT_TARGETS.get(comp)
            dmt_ecart = (dmt_target - dmt_actual) if (dmt_target is not None and dmt_actual is not None) else None
            dmt_creneau = self._creneau_dmt(comp, idx)
            
            out[comp] = {
                "prev": prev, "capa": capa, "recus": recus, "traites": traites, "traites_lt60": lt60,
                "cum_off": cumuls["offered"], "cum_ans": cumuls["answered"], "cum_lt60": cumuls["answered_lt60"],
                "cum_prev": cum_prev, "has_manual": has_manual, "collected": self._creneau_collected(comp, idx),
                "qs": round(qs * 100, 1) if qs is not None else None, "qp": round(qp * 100, 1) if qp is not None else None,
                "tp": round(tp * 100, 1) if tp is not None else None, "qs_60": round(qs_60 * 100, 1) if qs_60 is not None else None,
                "qs_115": round(qs_115 * 100, 1) if qs_115 is not None else None, "adh_pen": round(adh_pen * 100, 1) if adh_pen is not None else None,
                "poids": round(poids * 100, 1) if poids is not None else None, "sla_vonage": sla_vonage,
                "t_capa": round(t_capa * 100, 1) if t_capa is not None else None, "r_capa": round(r_capa * 100, 1) if r_capa is not None else None,
                "ecart": ecart, "alerte_qp": alerte_qp, "dmt_target": dmt_target, "dmt_actual": dmt_actual,
                "dmt_ecart": dmt_ecart, "dmt_creneau": dmt_creneau,
            }
        return out

    def get_state(self) -> dict:
        cur_idx = self.current_creneau_idx()
        # Fin de journée : passé la fin du dernier créneau, plus aucun créneau
        # n'est « En cours » (sinon le dernier restait bloqué sur ce statut).
        elapsed_min = (self._now_paris() - self._start_today_paris()).total_seconds() / 60.0
        day_done = elapsed_min >= (self.creneaux_count * self.creneau_minutes)
        creneaux = [{"idx": i, "start": self.creneau_start_paris(i).strftime("%H:%M"), "end": (self.creneau_start_paris(i) + timedelta(minutes=self.creneau_minutes)).strftime("%H:%M"), "label": f"{self.creneau_start_paris(i).strftime('%Hh')} - {(self.creneau_start_paris(i) + timedelta(minutes=self.creneau_minutes)).strftime('%Hh')}", "data": self.get_creneau_data(i), "is_current": (i == cur_idx) and not day_done, "is_past": ((i < cur_idx) or (day_done and i == cur_idx)) if cur_idx >= 0 else False, "is_future": (i > cur_idx) if cur_idx >= 0 else True, "is_realisees": cur_idx >= 0 and (i < cur_idx or (day_done and i == cur_idx))} for i in range(self.creneaux_count)]
        totals = {}; last_idx = max(0, cur_idx) if cur_idx >= 0 else -1; grand_total_recus = 0; grand_total_lt60 = 0; comp_data_cache = {}
        for comp in self.competencies:
            cumul_recus = cumul_traites = cumul_lt60 = 0
            for i in range(self.creneaux_count):
                if i <= last_idx:
                    r, t, l = self._creneau_delta(comp, i); cumul_recus += r; cumul_traites += t; cumul_lt60 += l
            comp_data_cache[comp] = (cumul_recus, cumul_traites, cumul_lt60); grand_total_recus += cumul_recus; grand_total_lt60 += cumul_lt60
        for comp in self.competencies:
            prev_list = self.previsions.get(comp, []); capa_list = self.capacitaire.get(comp, [])
            cumul_prev = sum(prev_list[:last_idx + 1]) if last_idx >= 0 else 0; cumul_capa = sum(capa_list[:last_idx + 1]) if last_idx >= 0 else 0
            cumul_recus, cumul_traites, cumul_lt60 = comp_data_cache[comp]
            qs = (cumul_traites / cumul_recus) if cumul_recus > 0 else None; qp = (cumul_recus / cumul_prev) if cumul_prev > 0 else None; tp = (cumul_traites / cumul_prev) if cumul_prev > 0 else None
            qs_60 = (cumul_lt60 / cumul_recus) if cumul_recus > 0 else None; qs_115 = (cumul_traites / (cumul_prev * 1.15)) if (cumul_prev > 0 and qp is not None and qp > 1.15) else None
            adh_pen = (0.92 * tp) if (qp is not None and qp > 1.15 and tp is not None) else qs
            t_capa = (cumul_traites / cumul_capa) if (cumul_capa > 0 and (cumul_recus > 0 or cumul_traites > 0)) else None
            r_capa = (cumul_recus / cumul_capa) if (cumul_capa > 0 and (cumul_recus > 0 or cumul_traites > 0)) else None
            poids = (cumul_recus / grand_total_recus) if grand_total_recus > 0 else None
            sla_vonage = self.current_cumuls[comp].get("sla"); dmt_actual = self.current_cumuls[comp].get("dmt_actual")
            if cumul_traites <= 0: dmt_actual = None
            dmt_target = DMT_TARGETS.get(comp)
            dmt_ecart = (dmt_target - dmt_actual) if (dmt_target is not None and dmt_actual is not None) else None
            totals[comp] = {"prev": cumul_prev, "capa": cumul_capa, "recus": cumul_recus, "traites": cumul_traites, "traites_lt60": cumul_lt60, "qs": round(qs * 100, 1) if qs is not None else None, "qp": round(qp * 100, 1) if qp is not None else None, "tp": round(tp * 100, 1) if tp is not None else None, "qs_60": round(qs_60 * 100, 1) if qs_60 is not None else None, "qs_115": round(qs_115 * 100, 1) if qs_115 is not None else None, "adh_pen": round(adh_pen * 100, 1) if adh_pen is not None else None, "poids": round(poids * 100, 1) if poids is not None else None, "sla_vonage": sla_vonage, "t_capa": round(t_capa * 100, 1) if t_capa is not None else None, "r_capa": round(r_capa * 100, 1) if r_capa is not None else None, "dmt_target": dmt_target, "dmt_actual": dmt_actual, "dmt_ecart": dmt_ecart}
        return {"creneaux": creneaux, "totals": totals, "current_creneau_idx": cur_idx, "competencies": self.competencies, "current_cumuls": {c: dict(self.current_cumuls[c]) for c in self.competencies}, "dmt_targets": DMT_TARGETS, "grand_total_recus": grand_total_recus, "grand_total_lt60": grand_total_lt60, "now_paris": self._now_paris().strftime("%H:%M:%S"), "date_paris": self._now_paris().strftime("%Y-%m-%d"), "daily_previsions_today": self._get_daily_prev(), "is_sunday": self._is_sunday(), "weight_type": "sunday" if self._is_sunday() else "weekday", "available_dates": list(self.prev.get("daily_previsions", {}).keys()), "last_queues_seen_at": self.last_queues_seen_at}

# 🔥 CHARGEMENT DEPUIS LE BON DOSSIER (Path(__file__).parent)
HERE = Path(__file__).parent
FLASH_QS = FlashQS(HERE / "flash_qs_prev.json", HERE / "flash_qs_manual.json", HERE / "flash_qs_snapshots.json")
_FLASH_RESET_TOKEN = ""

STATE: dict[str, Any] = {"agents": [], "queues": [], "globals": {}, "last_agent_scrape": 0.0, "last_queue_scrape": 0.0, "connected": False, "mode": "starting", "errors": []}
_MAIL_HIST: dict[str, Any] = {"day": "", "buckets": {}}   # Case-SF par heure Paris : cumuls Offered/Answered (max vus) + dernier Backlog — poussé au DO chaque tick
_MAIL_HIST_PATH = HERE / "flash_mail_hist.json"
_MAIL_HIST_SAVE_TS = [0.0]

def _mail_hist_save():
    """Persistance locale de l'historique mails : un redémarrage du collector
    recharge les créneaux déjà comptés au lieu de repousser un historique tronqué
    (le DO fusionne de toute façon avec sa copie durable - double sécurité)."""
    try:
        _MAIL_HIST_PATH.write_text(json.dumps(_MAIL_HIST, ensure_ascii=False), encoding="utf-8")
    except Exception as e:
        log.warning("[MAIL-HIST] sauvegarde KO: %s", str(e)[:80])

def _mail_hist_load():
    try:
        if _MAIL_HIST_PATH.exists():
            d = json.loads(_MAIL_HIST_PATH.read_text(encoding="utf-8"))
            if isinstance(d, dict) and d.get("day"):
                if d["day"] != datetime.now(PARIS_TZ).strftime("%Y-%m-%d"):
                    return   # journée précédente : repart à zéro (les archives sont dans le DO)
                _MAIL_HIST["day"] = d["day"]
                _MAIL_HIST["buckets"] = d.get("buckets") if isinstance(d.get("buckets"), dict) else {}
                log.info("[MAIL-HIST] reprise : %s, %d créneaux rechargeés", _MAIL_HIST["day"], len(_MAIL_HIST["buckets"]))
    except Exception as e:
        log.warning("[MAIL-HIST] chargement KO: %s", str(e)[:80])

def _mail_hist_sample(sf: dict | None):
    """Historise la file mails Case-SF par créneau horaire Paris (fenêtre 08h-21h).
    Le widget « Media Type » expose des compteurs CUMULÉS sur le jour (Offered/Answered) :
    on garde le max vu par heure (= valeur de fin de créneau, monotone) et la dernière
    valeur de Backlog (instantanée). Tourné côté collector : continu 24/7, indépendant
    du dashboard ouvert — les deltas par créneau sont calculés au rendu."""
    if not sf:
        return
    now = datetime.now(PARIS_TZ)
    hour = now.hour
    if hour < 8 or hour >= 21:
        return
    day = now.strftime("%Y-%m-%d")
    if _MAIL_HIST["day"] != day:
        _MAIL_HIST["day"] = day
        _MAIL_HIST["buckets"] = {}
    b = _MAIL_HIST["buckets"].setdefault(str(hour), {"backlog": 0, "recu": 0, "trait": 0})
    of = int(sf.get("offered") or 0); an = int(sf.get("answered") or 0)
    if of > b["recu"]: b["recu"] = of
    if an > b["trait"]: b["trait"] = an
    b["backlog"] = int(sf.get("currentlyWaiting") or 0)
    now_ts = time.time()
    if now_ts - _MAIL_HIST_SAVE_TS[0] > 60:
        _MAIL_HIST_SAVE_TS[0] = now_ts
        _mail_hist_save()

def _mail_hist_raw_payload() -> dict:
    buckets = {}
    for hour, bucket in _MAIL_HIST["buckets"].items():
        clean = dict(bucket)
        clean.pop("manual", None)
        buckets[hour] = clean
    return {"day": _MAIL_HIST["day"], "buckets": buckets}

# ─── Saisies manuelles des cumuls mails Case-SF (éditables depuis le dash) ───
# {jour: {heure: {"recu": n, "trait": n}}} — persistées pour survivre aux
# redémarrages et visibles par tous les utilisateurs (source collector).
_MAIL_MANUAL_PATH = HERE / "flash_mail_manual.json"
_MAIL_MANUAL: dict[str, Any] = {"day": "", "data": {}}

def _mail_manual_load():
    try:
        if _MAIL_MANUAL_PATH.exists():
            d = json.loads(_MAIL_MANUAL_PATH.read_text(encoding="utf-8"))
            if d.get("day") == _MAIL_HIST.get("day") or d.get("day"):
                _MAIL_MANUAL["day"] = d.get("day", "")
                _MAIL_MANUAL["data"] = d.get("data") if isinstance(d.get("data"), dict) else {}
    except Exception as e:
        log.warning("[MAIL-MANUAL] chargement KO: %s", str(e)[:80])

def _mail_manual_save():
    try: _MAIL_MANUAL_PATH.write_text(json.dumps(_MAIL_MANUAL, ensure_ascii=False), encoding="utf-8")
    except Exception: pass

def _mail_manual_purge_old_day():
    today = datetime.now(PARIS_TZ).strftime("%Y-%m-%d")
    if _MAIL_MANUAL["day"] and _MAIL_MANUAL["day"] != today:
        log.info("[MAIL-MANUAL] 📅 changement de jour (%s → %s) : saisies manuelles mails purgées", _MAIL_MANUAL["day"], today)
        _MAIL_MANUAL["day"] = today; _MAIL_MANUAL["data"] = {}; _mail_manual_save()

def mail_manual_set(hour: int, field: str, value) -> bool:
    try:
        h = int(hour)
        if not (8 <= h < 21): return False
        if field not in ("recu", "trait"): return False
        _mail_manual_purge_old_day()
        _MAIL_MANUAL["day"] = datetime.now(PARIS_TZ).strftime("%Y-%m-%d")
        _MAIL_MANUAL["data"].setdefault(str(h), {})[field] = int(value)
        _mail_manual_save()
        return True
    except Exception as e:
        log.warning("[MAIL-MANUAL] set KO: %s", str(e)[:80]); return False

def mail_manual_clear(hour: int, field: str | None = None) -> bool:
    try:
        h = str(int(hour))
        if h in _MAIL_MANUAL["data"]:
            if field and field in _MAIL_MANUAL["data"][h]:
                del _MAIL_MANUAL["data"][h][field]
                if not _MAIL_MANUAL["data"][h]: del _MAIL_MANUAL["data"][h]
            else:
                del _MAIL_MANUAL["data"][h]
            _mail_manual_save(); return True
        return False
    except Exception as e:
        log.warning("[MAIL-MANUAL] clear KO: %s", str(e)[:80]); return False

def _mail_manual_payload() -> dict:
    _mail_manual_purge_old_day()
    today = datetime.now(PARIS_TZ).strftime("%Y-%m-%d")
    day = _MAIL_MANUAL["day"] or _MAIL_HIST.get("day") or today
    data = _MAIL_MANUAL["data"] if _MAIL_MANUAL["day"] == day else {}
    return {"day": day, "data": {str(h): dict(fields) for h, fields in data.items()}}

def _mail_hist_payload() -> dict:
    displayed = _mail_hist_raw_payload()
    manual = _mail_manual_payload()
    if manual["day"] != displayed["day"]:
        return displayed
    for hour, fields in manual["data"].items():
        bucket = displayed["buckets"].setdefault(str(hour), {"backlog": 0, "recu": 0, "trait": 0})
        for field, value in fields.items():
            if field in ("recu", "trait"):
                bucket[field] = int(value)
        bucket["manual"] = sorted(fields.keys())
    return displayed

_mail_manual_load()
_mail_hist_load()
TEAM_PAGE: Page | None = None
RTA_PAGE_REF: list[Page] = []
CONTAINER_CACHE: dict[str, tuple[Any, float]] = {}
TEAM_CONTAINER: Any = None
RTA_CONTAINER: Any = None
AUTH_STATE: dict[str, Any] = {"authorization": "", "headers": {}, "useradmin_headers": {}, "skills_headers": {}, "accepted_version": "", "ts": 0.0}

# ═══════════════ AUTOMATISATION ═══════════════
RELEASE_SKIP_PHASES = {"connected", "held", "alerting", "reserved", "dialing", "ringing", "consulting", "transferring"}
REJECTED_REASONS = {"NoAnswer", "CallRejected", "NumberBusy", "ConnectionUnavailable", "NumberUnobtainable"}
PRESENCE_READY_ID = "734966bb-e646-46c3-a122-617765e92f89"

AUTO_CFG = {"enabled": True, "wrap_enabled": True, "wrap_max_s": 90, "wrap_only_ready": True, "na_enabled": True, "na_delay_s": 10, "rejected_enabled": True, "rejected_delay_s": 5, "competencies": [], "max_per_min": 20}
AUTO_RT: dict[str, Any] = {"first_seen": {}, "cooldown": {}, "fails": {}, "acts": deque(maxlen=300), "paused": "", "consec_err": 0}
AUTO_LOG: deque = deque(maxlen=100)
AUTO_CFG_PATH = HERE / "automation_cfg.json"

def _auto_cfg_load() -> None:
    """⚙️ Réglages d'automatisation persistés localement : le collector retrouve
    ses réglages même si le Worker/DO est momentanément injoignable au démarrage."""
    try:
        if AUTO_CFG_PATH.exists():
            saved = json.loads(AUTO_CFG_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                AUTO_CFG.update({k: v for k, v in saved.items() if k in AUTO_CFG})
    except Exception as e:
        log.warning("[AUTO-CFG] chargement KO: %s", str(e)[:80])

def _auto_cfg_save() -> None:
    """Sauvegarde locale des réglages (à chaque changement appliqué depuis le dash)."""
    try:
        AUTO_CFG_PATH.write_text(json.dumps(AUTO_CFG, ensure_ascii=False))
    except Exception as e:
        log.warning("[AUTO-CFG] sauvegarde KO: %s", str(e)[:80])

_auto_cfg_load()
INTERACTIONS: dict[str, list] = {}

def _auto_status() -> dict:
    """Statut d'automatisation pour le panneau « Auto-Prêt » du dashboard (identique pilot.py)."""
    now = time.time()
    acts = AUTO_RT["acts"]
    while acts and now - acts[0] > 60: acts.popleft()
    n_na = n_wr = n_rej = 0
    for a in STATE.get("agents", []):
        if not _agent_in_scope(a): continue
        st = _ns(a.get("agentState")); d = _dur_s(a.get("agentStateDuration")) or 0
        if _is_rejected_state(st): n_rej += 1
        elif st.replace(" ", "").startswith("notaccepted"): n_na += 1
        elif st == "wrap" and d >= AUTO_CFG["wrap_max_s"]: n_wr += 1
    return {"config": AUTO_CFG, "paused": AUTO_RT["paused"], "actions_last_min": len(acts),
            "release_template": {"learned": True, "desc": "POST /interaction-control/channels/{guid}/end-wrap (API)", "source": "défaut"},
            "pending": {"wrap_over_limit": n_wr, "not_accepted": n_na, "rejected": n_rej},
            "competencies": list(COMPETENCIES.keys()), "log": list(AUTO_LOG)[:40]}
INTERACTIONS_TS = 0.0
_HEAVY_LAST = {"perf": 0.0, "tl": 0.0, "dmt": 0.0, "auto": 0.0}   # dernier lancement des tâches lourdes
_TL_PUSHED = {"data": None}   # dernière version de timelines poussée sur le canal dédié
_TL_NEED = {"flag": False, "ts": 0.0, "date": ""}   # drapeau + jour affiché renvoyés par /push : fetch à la demande
_TL_BACKOFF = {"until": 0.0}   # pause avant le prochain fetch : +2 s après un succès, progressive après un échec
_TL_FAILS = {"n": 0}           # échecs consécutifs : backoff 10·n s (cap 60 s) quand le portail est instable
_TL_WANT_FAIL = {"until": 0.0} # backoff du fetch « à la demande » : jamais de refetch back-to-back d'une journée en échec
INTERACTIONS_MAX_AGE = 60.0   # fraîcheur max des interactions pour autoriser une action auto (s)
_FORCE_REAUTH = False         # un 401 interactions → re-login au prochain tick (token API expiré)
_BG_TASKS: dict[str, bool] = {}

def _spawn_bg(name: str, coro_fn, *args) -> None:
    """Lance une tâche lourde en fond (archive, planning) sans bloquer le tick.
    Avant : archive_past_days s'exécutait DANS le tick (jusqu'à 2 journées × 16 pages × 15 s)
    → plus de scrape ni de push pendant des minutes → dashboards Team figés (Live > 700 s)."""
    if _BG_TASKS.get(name):
        return
    async def _runner():
        _BG_TASKS[name] = True
        t0 = time.time()
        try:
            await coro_fn(*args)
        except Exception as e:
            log.error("❌ %s (bg): %s", name, str(e)[:100])
        finally:
            _BG_TASKS[name] = False
            log.info("[BG %s] terminé en %.1fs", name, time.time() - t0)
    asyncio.create_task(_runner())

def _is_offline_state(s) -> bool:
    n = _ns(s); return n.startswith("deconnexion") or n in ("logout", "offline", "logged out")

def _is_rejected_state(s) -> bool:
    n = _ns(s)
    if n.startswith("rejected") or "callrejected" in n or "call rejected" in n: return True
    if n == "unexpected": return True
    if "noanswer" in n or "no answer" in n or "notaccepted" in n.replace(" ", ""): return True
    return False

def _agent_has_comp(agent: dict, comp: str) -> bool:
    required = COMPETENCIES.get(comp, [])
    if not required: return False
    ss = {str(x).strip() for x in agent.get("skills", [])}
    present = sum(1 for x in required if x in ss)
    n = len(required)
    if comp in ss: return True
    if n == 1 or comp == "MAIL": return present >= 1
    if n <= 2: return present == n
    if n <= 4: return present >= n - 1
    return present >= n // 2

def _agent_in_scope(a: dict) -> bool:
    comps = AUTO_CFG.get("competencies") or []
    return True if not comps else any(_agent_has_comp(a, c) for c in comps)

def _presence_ready_dom(a: dict) -> bool:
    if _ns(a.get("presenceCategory")) == "Ready": return True   # source API (presenceCategory), la plus fiable
    p = _ns(a.get("presenceState"))
    # Le scrapé : nom d'état (« Prêt » → _ns = "pret") ; la branche durée couvre les
    # données encore produites par un ancien collector (presenceState = durée).
    return bool(re.fullmatch(r"(\d+\s*[dhms]\s*)+", p)) or p in ("ready", "pret", "pret pour appel sortant")

def _smap_has_rejected(real: dict) -> bool:
    for inter in (real.get("interaction") or []):
        state = (inter.get("state") or "").lower(); reason = inter.get("reason") or ""
        if state == "unexpected" and reason in REJECTED_REASONS: return True
    return False

def _interactions_have_rejected(items: list) -> bool:
    for it in items:
        phase = _ns(it.get("phase")); act = _ns(it.get("activityName"))
        if phase == "concluding" and any(w in act for w in ("no answer", "noanswer", "rejected", "call rejected", "call transferred")): return True
    return False

def _auto_backoff(key, ok: bool, now: float):
    if ok:
        AUTO_RT["fails"].pop(key, None); AUTO_RT["cooldown"][key] = now + 20
    else:
        n = AUTO_RT["fails"][key] = AUTO_RT["fails"].get(key, 0) + 1
        AUTO_RT["cooldown"][key] = now + min(300, 20 * 2 ** n)

async def _automation_tick(c):
    if not AUTO_CFG.get("enabled", True): return
    now = time.time()
    acts = AUTO_RT["acts"]
    while acts and now - acts[0] > 60: acts.popleft()
    budget = int(AUTO_CFG["max_per_min"]) - len(acts)
    live, na, wr, rej = set(), [], [], []
    classified = set()

    for a in STATE.get("agents", []):
        u = a.get("uuid")
        if not u or _is_offline_state(a.get("agentState")): continue
        st = _ns(a.get("agentState")); kind = None
        if AUTO_CFG.get("rejected_enabled", True) and _is_rejected_state(st): kind = "rejected"
        elif AUTO_CFG["na_enabled"] and st.replace(" ", "").startswith("notaccepted"): kind = "na"
        elif AUTO_CFG["wrap_enabled"] and st == "wrap": kind = "wrap"
        if not kind: continue
        classified.add(u); key = (u, kind); live.add(key)
        fs = AUTO_RT["first_seen"].setdefault(key, now)
        dur = _dur_s(a.get("agentStateDuration")); age = dur if dur is not None else now - fs
        limit = AUTO_CFG.get("rejected_delay_s", 5) if kind == "rejected" else (AUTO_CFG["na_delay_s"] if kind == "na" else AUTO_CFG["wrap_max_s"])
        if age < limit or AUTO_RT["cooldown"].get(key, 0) > now or not _agent_in_scope(a): continue
        (rej if kind == "rejected" else (na if kind == "na" else wr)).append(a)

    smap = None
    if c: smap = await _agent_status_map(c)

    if AUTO_CFG.get("rejected_enabled", True) and smap:
        for a in STATE.get("agents", []):
            u = a.get("uuid")
            if not u or u in classified or _is_offline_state(a.get("agentState")): continue
            real = smap.get(str(a.get("agentNumber")))
            if not real: continue
            if (real.get("presence") or {}).get("name") == "LoggedOut": continue
            if _smap_has_rejected(real):
                kind = "rejected"; classified.add(u); key = (u, kind); live.add(key)
                fs = AUTO_RT["first_seen"].setdefault(key, now)
                dur = _dur_s(a.get("agentStateDuration")); age = dur if dur is not None else now - fs
                if age < AUTO_CFG.get("rejected_delay_s", 5) or AUTO_RT["cooldown"].get(key, 0) > now or not _agent_in_scope(a): continue
                rej.append(a)

    if AUTO_CFG.get("rejected_enabled", True) and INTERACTIONS_TS and now - INTERACTIONS_TS <= INTERACTIONS_MAX_AGE:
        for a in STATE.get("agents", []):
            u = a.get("uuid")
            if not u or u in classified or _is_offline_state(a.get("agentState")): continue
            items = INTERACTIONS.get(str(a.get("agentNumber")), [])
            if _interactions_have_rejected(items):
                kind = "rejected"; classified.add(u); key = (u, kind); live.add(key)
                fs = AUTO_RT["first_seen"].setdefault(key, now)
                dur = _dur_s(a.get("agentStateDuration")); age = dur if dur is not None else now - fs
                if age < AUTO_CFG.get("rejected_delay_s", 5) or AUTO_RT["cooldown"].get(key, 0) > now or not _agent_in_scope(a): continue
                rej.append(a)

    for key in [k for k in AUTO_RT["first_seen"] if k not in live]: AUTO_RT["first_seen"].pop(key, None)

    if budget <= 0 or not (na or wr or rej) or not c: return

    for kind, group in (("rejected", rej), ("na", na), ("wrap", wr)):
        for a in group:
            if budget <= 0 or AUTO_RT["paused"]: break
            key = (a["uuid"], kind)
            real = (smap or {}).get(str(a.get("agentNumber")))
            pres = (real or {}).get("presence") or {}
            if real and pres.get("name") == "LoggedOut":
                AUTO_RT["cooldown"][key] = now + 30; continue
            if kind == "wrap" and AUTO_CFG["wrap_only_ready"]:
                ready = (pres.get("name") == "Ready") if real else _presence_ready_dom(a)
                if not ready: AUTO_RT["cooldown"][key] = now + 30; continue
            if not INTERACTIONS_TS or now - INTERACTIONS_TS > INTERACTIONS_MAX_AGE: continue
            
            agent_num = str(a.get("agentNumber") or "")
            fresh_r = await _api_fetch(c, "/interaction-control/interactions", "POST", {"agents": [agent_num]}, timeout=8, extra_headers=INTERACTIONS_HEADERS)
            fresh_data = fresh_r.get("data") if fresh_r.get("ok") else None
            fresh_items = []
            if isinstance(fresh_data, list) and fresh_data:
                row = next((r for r in fresh_data if str(r.get("agentId")) == agent_num), None)
                if row and isinstance(row, dict): fresh_items = [_light_interaction(it) for it in (row.get("interactions") or [])]
            if not fresh_items: continue
            
            cands = [i for i in fresh_items if _ns(i.get("phase")) not in RELEASE_SKIP_PHASES and i.get("guid")]
            if not cands:
                AUTO_RT["cooldown"][key] = now + 15; continue
            
            it = cands[0]; cguid = it.get("channelGuid", "")
            if not cguid:
                AUTO_RT["cooldown"][key] = now + 30; continue
            
            path = f"/interaction-control/channels/{cguid}/end-wrap"
            r = await _api_fetch(c, path, "POST", None, timeout=10, extra_headers={"accept": "application/vnd.newvoicemedia.v5+json"})
            ok, status = bool(r.get("ok")), r.get("status")
            acts.append(now); budget -= 1
            AUTO_LOG.append({"t": datetime.now(MADA_TZ).strftime("%H:%M:%S"), "agent": a.get("name", "?"), "action": f"Release ({kind})", "ok": ok, "detail": f"HTTP {status}"})
            _auto_backoff(key, ok, now)
            if ok: AUTO_RT["consec_err"] = 0
            else: AUTO_RT["consec_err"] += 1

            user_uuid = (a.get("uuid") or "").strip()
            if ok and not _is_uuid(user_uuid):
                # Le scrape DOM laisse parfois uuid vide → résolution via state/re-scrape/cache API.
                # Sans uuid, pas de PATCH presence→Ready : l'agent RESTE en Rejected et on boucle.
                user_uuid = await _ensure_agent_uuid(a.get("name", ""), rid=f"auto-{agent_num}") or ""
            if ok and _is_uuid(user_uuid):
                await asyncio.sleep(1.0)
                pr = await _api_fetch(c, f"/agents/{user_uuid}/presence", "PATCH", {"presenceId": PRESENCE_READY_ID}, timeout=10, extra_headers=PRESENCE_HEADERS)
                AUTO_LOG.append({"t": datetime.now(MADA_TZ).strftime("%H:%M:%S"), "agent": a.get("name", "?"), "action": "Présence → Ready", "ok": bool(pr.get("ok")), "detail": f"HTTP {pr.get('status')}"})

# ═══════════════ SCRAPING & API ═══════════════
def _iter_frames(page: Page):
    seen, stack = set(), list(page.frames)
    while stack:
        fr = stack.pop()
        if id(fr) in seen: continue
        seen.add(id(fr)); yield fr
        try: stack.extend(fr.child_frames)
        except Exception: pass

def _dash_id(url: str) -> str:
    m = re.search(r"(?:dashboards|teamdashboards)/([a-f0-9-]{36})", url or "", re.I); return m.group(1) if m else ""

async def _score(frame, url: str, tid: str) -> int:
    if not url: return -1
    ul = url.lower()
    if any(b in ul for b in ("/auth/","checksession","about:blank","lightning.force.com","google","doubleclick","walkme.com","silentrenew","wsfed")): return -1
    score = 1000 if (tid and tid.lower() in ul) else 0
    if any(g in ul for g in ("newvoicemedia.com","dashboards-ui","team-monitoring-ui","team-dashboards-ui","wallboard")): score += 10
    if "dashboard" in ul: score += 5
    try:
        wc = await asyncio.wait_for(frame.locator("[data-widget-id], .widget-container, .dashboard-widget, [class*='widget-wrapper'], [class*='WidgetContainer'], [class*='widgetContainer'], [class*='widget']").count(), timeout=1.5)
        if wc: score += min(wc, 15)
    except Exception: pass
    try:
        if await asyncio.wait_for(frame.locator("table#agent-table").count(), timeout=1): score += 50
    except Exception: pass
    return score

async def find_container(page: Page, target_url: str, max_wait: int = 6):
    cache_key = f"{target_url}:{id(page)}"
    cached = CONTAINER_CACHE.get(cache_key)
    if cached and time.time() - cached[1] < CONTAINER_CACHE_TTL:
        try:
            if not cached[0].is_detached(): return cached[0]
        except Exception: pass
        CONTAINER_CACHE.pop(cache_key, None)
    tid = _dash_id(target_url)
    for attempt in range(max_wait):
        cands = []
        for fr in _iter_frames(page):
            if fr == page.main_frame: continue
            try: url = fr.url or ""
            except Exception: url = ""
            s = await _score(fr, url, tid)
            if s < 0: continue
            cands.append((s, fr, url))
        if cands:
            cands.sort(key=lambda x: x[0], reverse=True)
            if cands[0][0] >= 20:
                CONTAINER_CACHE[cache_key] = (cands[0][1], time.time()); return cands[0][1]
        await asyncio.sleep(0.3)
    return None

async def _get_team_container(max_wait: int = 5):
    global TEAM_CONTAINER
    if TEAM_CONTAINER is not None:
        try:
            if not TEAM_CONTAINER.is_detached() and await asyncio.wait_for(TEAM_CONTAINER.locator("table#agent-table").count(), timeout=0.5):
                return TEAM_CONTAINER
        except Exception: pass
        TEAM_CONTAINER = None; _purge_container_cache(TEAM_URL)
    if TEAM_PAGE is None: return None
    c = await find_container(TEAM_PAGE, TEAM_URL, max_wait=max_wait)
    if c: TEAM_CONTAINER = c
    return c

async def _get_rta_container(max_wait: int = 5):
    global RTA_CONTAINER
    if RTA_CONTAINER is not None:
        try:
            if not RTA_CONTAINER.is_detached() and await asyncio.wait_for(RTA_CONTAINER.locator(".widget[id]").count(), timeout=0.5):
                return RTA_CONTAINER
        except Exception: pass
        RTA_CONTAINER = None; _purge_container_cache(RTA_URL)
    if not RTA_PAGE_REF: return None
    c = await find_container(RTA_PAGE_REF[0], RTA_URL, max_wait=max_wait)
    if c: RTA_CONTAINER = c
    return c


# ═══════════════ RÉSILIENCE FRAME (anti "Frame was detached") ═══════════════
class SessionDead(Exception):
    """La frame Vonage est irrécupérable : il faut relancer navigateur + login."""

MAX_FRAME_FAILS = 3          # au-delà : redémarrage complet depuis le login
MAX_SESSION_RESTARTS = 5
_FRAME_LOST_MARKERS = ("detached", "context was destroyed", "target closed", "has been closed", "navigating")
_LAST_FRAME_LOG = {"t": 0.0}

def _is_frame_lost(err) -> bool:
    m = str(err).lower()
    return any(k in m for k in _FRAME_LOST_MARKERS)

def _purge_container_cache(url: str) -> None:
    for k in [k for k in CONTAINER_CACHE if k.startswith(url)]:
        CONTAINER_CACHE.pop(k, None)

def _log_frame_lost(what: str, err) -> None:
    # un seul log toutes les 10 s au lieu d'une ligne par tick
    if time.time() - _LAST_FRAME_LOG["t"] > 10:
        _LAST_FRAME_LOG["t"] = time.time()
        log.warning("[FRAME] %s : frame perdue (%s) — container invalidé", what, str(err)[:80])

async def _team_ready(timeout: float) -> bool:
    """Attend que la frame Team soit rattachée ET que le tableau contienne des lignes."""
    end = time.time() + timeout
    while time.time() < end:
        c = await _get_team_container(max_wait=1)
        if c is not None:
            try:
                n = await asyncio.wait_for(c.locator("table#agent-table tbody tr[data-testid^='row-']").count(), timeout=1.5)
                if n: return True
            except Exception: pass
        await asyncio.sleep(0.5)
    return False

async def refresh_team_dashboard(rid: str = "", hard: bool = False) -> bool:
    """Rafraîchit le Team Dashboard.
    soft : recharge seulement l'iframe du dashboard (pas le shell du portail) → plus rapide.
    hard (ou si soft échoue) : goto(TEAM_URL) sur la page.
    Dans les deux cas on invalide le container puis on ATTEND la nouvelle frame avant de rendre la main."""
    global TEAM_CONTAINER
    if TEAM_PAGE is None: return False
    t0 = time.time()
    old = TEAM_CONTAINER
    TEAM_CONTAINER = None
    _purge_container_cache(TEAM_URL)
    if not hard and old is not None:
        try:
            if not old.is_detached():
                el = await asyncio.wait_for(old.frame_element(), timeout=2)
                await el.evaluate("e => { e.src = e.src; }")      # relance la navigation de l'iframe seule
                if await _team_ready(20):
                    if rid != "auto": log.info("[RELOAD %s] ✅ iframe rechargée en %.1fs", rid, time.time() - t0)
                    return True
                log.warning("[RELOAD %s] iframe pas prête après 20s → reload page", rid)
        except Exception as e:
            log.warning("[RELOAD %s] reload iframe KO (%s) → reload page", rid, str(e)[:80])
        TEAM_CONTAINER = None; _purge_container_cache(TEAM_URL)
    try:
        await TEAM_PAGE.goto(TEAM_URL, timeout=60000, wait_until="domcontentloaded")
    except Exception as e:
        log.warning("[RELOAD %s] goto KO: %s", rid, str(e)[:80])
    ok = await _team_ready(30)
    log.info("[RELOAD %s] %s page rechargée en %.1fs", rid, "✅" if ok else "❌", time.time() - t0)
    return ok

async def _auto_reload_team_iframe() -> bool:
    """Reload auto « soft » de l'iframe Team uniquement : jamais de goto complet.
    Si l'iframe n'est pas prête rapidement, on invalide simplement le container —
    le tick suivant ré-acquiert, sans marteler le portail de navigations.
    🔥 Skip si un fetch API est en vol : un reload d'iframe détruit les fetchs en
    cours (« Failed to fetch » statut 0) — c'est ce qui rendait les timelines
    inatteignables quand le reload était déclenché toutes les 5 s."""
    global TEAM_CONTAINER
    if _API_INFLIGHT["n"] > 0: return False
    if TEAM_PAGE is None: return False
    old = TEAM_CONTAINER
    if old is None: return False
    try:
        if old.is_detached(): TEAM_CONTAINER = None; return False
        el = await asyncio.wait_for(old.frame_element(), timeout=2)
        await el.evaluate("e => { e.src = e.src; }")
    except Exception:
        TEAM_CONTAINER = None; _purge_container_cache(TEAM_URL); return False
    ok = await _team_ready(10)
    if not ok:
        TEAM_CONTAINER = None; _purge_container_cache(TEAM_URL)
    return ok

async def _recover_team(n: int) -> None:
    """Échelle de récupération : 1 = re-détection, 2 = reload iframe, 3 = reload page, >3 = SessionDead (login)."""
    global TEAM_CONTAINER
    if n > MAX_FRAME_FAILS:
        raise SessionDead(f"frame Team irrécupérable après {MAX_FRAME_FAILS} tentatives")
    log.warning("[RECOVER] frame Team perdue — tentative %d/%d", n, MAX_FRAME_FAILS)
    if n == 1:
        TEAM_CONTAINER = None; _purge_container_cache(TEAM_URL)
        await asyncio.sleep(1.5)
    else:
        await refresh_team_dashboard(rid=f"recover{n}", hard=(n >= 3))

_AGENTS_JS = r"""
() => {
    const table = document.querySelector('table#agent-table');
    if (!table) return [];
    const cleanPrefix = (s) => s.replace(/^(Groups|Skills|Agent state|Presence state|Interaction state|Current Media Type|Name)\s*:\s*/i, '');
    const extractCellText = (td) => {
        const parts = [];
        const add = (s) => { s = (s||'').trim(); if (s && !parts.includes(s)) parts.push(s); };
        try { (td.innerText||'').split('\n').forEach(add); } catch(e){}
        try { const a = (td.getAttribute('aria-label')||'').trim(); if (a) cleanPrefix(a).split(',').forEach(p => add(p)); } catch(e){}
        try { td.querySelectorAll('vvd3-badge').forEach(b => { const t = b.getAttribute('text'); if (t) add(t); }); } catch(e){}
        return parts.join(' | ');
    };
    const parseState = (text) => {
        /* Ordre-indépendant : la durée est le fragment "1h 41m" / "3w 2d" / "44s",
           l'état est tout le reste. L'ordre badge/durée varie selon la colonne
           (l'ancien parse inversait Présence : l'état « Prêt » était jeté et la
           durée finissait dans presenceState). */
        const parts = (text || '').split('|').map(s => s.trim()).filter(Boolean);
        if (!parts.length) return ['', ''];
        const DUR_RE = /^(?:\d+\s*(?:mo|y|[smhdw])\b)(?:\s+\d+\s*(?:mo|y|[smhdw])\b)*$/i;
        const dur = parts.find(p => DUR_RE.test(p)) || '';
        const st = parts.find(p => p !== dur) || '';
        return [st, dur];
    };
    const rows = table.querySelectorAll('tbody tr[data-testid^="row-"]');
    const agents = [];
    rows.forEach((tr, idx) => {
        const testId = tr.getAttribute('data-testid') || '';
        const rowUuid = testId.startsWith('row-') ? testId.slice(4) : '';
        const isUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(rowUuid);
        const cells = tr.querySelectorAll('td');
        if (!cells.length) return;
        const name = (cells[0].innerText||'').trim() || `Agent ${idx+1}`;
        const nameTestId = cells[0].getAttribute('data-testid') || '';
        const m = nameTestId.match(/name-column-(\d+)/);
        const agentNumber = m ? m[1] : '';
        const [st, stD] = parseState(cells[1] ? extractCellText(cells[1]) : '');
        const [pr, prD] = parseState(cells[2] ? extractCellText(cells[2]) : '');
        const [it, itD] = parseState(cells[3] ? extractCellText(cells[3]) : '');
        const skRaw = cells[4] ? extractCellText(cells[4]) : '';
        const skills = skRaw.split('|').map(s => s.trim()).filter(s => s && !s.startsWith('+'));
        const grRaw = cells[5] ? extractCellText(cells[5]) : '';
        const groups = grRaw.split('|').map(g => g.trim()).filter(g => g && !g.startsWith('+'));
        agents.push({ uuid: isUuid ? rowUuid : '', agentNumber, name, agentState: st||'Unknown', agentStateDuration: stD, presenceState: pr||'Unknown', presenceStateDuration: prD, interactionState: it||'No interaction', interactionDuration: itD, skills, groups });
    });
    return agents;
}
"""

_RTA_JS = r"""
() => {
    const KNOWN = new Set(['Global Appel', 'Global Mail', 'Hyper', 'SAV', 'AFR', 'Drive', 'C2E', 'SAM', 'BCN FR', 'BCN EN', 'Stock Hyper', 'Stock AFR', 'Stock Drive', 'Stock A320', 'Stock Defi Waaoh', 'Stock SAV', 'Stock C2E', 'Stock Direct', 'Stock BCN FR', 'Stock BCN EN', 'Stock SAM', 'Stock Go', 'Stock Auchan Go', 'Stock MYAUCHAN', 'Stock QUALITE', 'Stock SUPER', 'Stock RED', 'Stock UPROXY', 'Stock FNR', 'Stock TSUPER', 'Stock THYPER', 'Stock TQUALITE', 'Stock A2PAS']);
    const byTitle = {};
    document.querySelectorAll('.widget[id]').forEach(w => {
      const titleEl = w.querySelector(':scope > .widget__header > .widget__header__title > .titleText');
      if (!titleEl) return;
      const title = (titleEl.textContent || '').trim();
      if (!KNOWN.has(title)) return;
      const txt = (w.innerText || '').trim();
      if (!txt || txt.length < 5) return;
      if (!byTitle[title] || byTitle[title].length > txt.length) byTitle[title] = { titre: title, texte: txt, length: txt.length };
    });
    // Widget « Media Type » (sans titre, donc absent de byTitle) : file mails Case-SF
    // (Backlog = Currently Waiting, Reçu = Offered, Traité = Answered — compteurs cumulés du jour)
    let mt = null;
    document.querySelectorAll('.widget[id]').forEach(w => {
      const txt = (w.innerText || '');
      if (txt.includes('Media Type') && txt.includes('Currently Waiting') && (!mt || txt.length < mt.length)) mt = w;
    });
    if (mt) {
      let cw = null, of = null, an = null;
      const num = (el) => (el ? (parseInt((el.textContent || '').replace(/[^0-9]/g, ''), 10) || 0) : null);
      // 1) ReactTable (DOM réel du widget « Media Type ») : ids de cellules déterministes
      //    <widgetId>-CURRENTLY_WAITING-Case-SF / -OFFERED- / -ANSWERED-
      cw = num(mt.querySelector('[id$="-CURRENTLY_WAITING-Case-SF"]'));
      of = num(mt.querySelector('[id$="-OFFERED-Case-SF"]'));
      an = num(mt.querySelector('[id$="-ANSWERED-Case-SF"]'));
      // 2) table HTML classique
      if (cw == null) {
        const row = Array.from(mt.querySelectorAll('tr')).find(tr => {
          const c = tr.cells && tr.cells[0];
          return c && (c.textContent || '').trim() === 'Case-SF';
        });
        if (row && row.cells.length >= 4) { cw = num(row.cells[1]); of = num(row.cells[2]); an = num(row.cells[3]); }
      }
      // 3) lignes .rt-td sans id exploitable
      if (cw == null) {
        const rt = Array.from(mt.querySelectorAll('.rt-tbody .rt-tr')).find(tr => {
          const c = tr.querySelector('.rt-td');
          return c && (c.textContent || '').trim() === 'Case-SF';
        });
        if (rt) {
          const cells = rt.querySelectorAll('.rt-td');
          if (cells.length >= 4) { cw = num(cells[1]); of = num(cells[2]); an = num(cells[3]); }
        }
      }
      // 4) texte du widget (dernier recours ; échoue si l'innerText ressort collé)
      if (cw == null) {
        const m = ((mt.innerText) || '').match(/Case-SF\D+(\d+)\D+(\d+)\D+(\d+)/);
        if (m) { cw = parseInt(m[1], 10) || 0; of = parseInt(m[2], 10) || 0; an = parseInt(m[3], 10) || 0; }
      }
      if (cw != null) {
        byTitle['Media Type'] = { titre: 'Media Type', texte: 'Currently Waiting\n' + cw + '\nOffered\n' + of + '\nAnswered\n' + an, length: 60 };
      }
    }
    return Object.values(byTitle);
}
"""

def _parse_kpis(text: str) -> dict:
    k: dict[str, Any] = {}
    def find_after(label: str):
        m = re.search(rf"{re.escape(label)}\s*\n\s*([^\n]+)", text)
        return m.group(1).strip() if m else None
    for label, key in [("Answer Rate","answerRate"), ("Service Level","serviceLevel"), ("Average Wait Time","avgWaitTime"), ("Longest Wait Time","longestWaitTime"), ("Avg Time to Answer","avgTimeToAnswer"), ("Agents Availability","agentsAvailability"), ("Average Handle Time","avgHandleTime"), ("Avg Handle Time","avgHandleTime"), ("Average Talk Time","avgTalkTime"), ("AHT","avgHandleTime")]:
        v = find_after(label)
        if v: k[key] = v
    for label, key in [("Currently Waiting","currentlyWaiting"), ("Offered","offered"), ("Answered","answered")]:
        v = find_after(label)
        if v:
            try: k[key] = int(v)
            except ValueError: pass
    return k

async def scrape_agents(container, fast: bool = True) -> list[dict]:
    global TEAM_CONTAINER
    if container is None: return []
    if not fast:
        for _ in range(3):
            try:
                if await asyncio.wait_for(container.locator("table#agent-table").count(), timeout=0.5): break
            except Exception: pass
            await asyncio.sleep(0.2)
    try: return (await asyncio.wait_for(container.evaluate(_AGENTS_JS), timeout=5)) or []
    except Exception as e:
        if _is_frame_lost(e):
            TEAM_CONTAINER = None; _purge_container_cache(TEAM_URL)
            _log_frame_lost("scrape_agents", e)
        else:
            log.error("scrape_agents: %s", str(e)[:120])
        return []

async def scrape_rta(container) -> dict:
    global RTA_CONTAINER
    if container is None: return {"queues": [], "globals": {}}
    try: widgets = await asyncio.wait_for(container.evaluate(_RTA_JS), timeout=5)
    except Exception as e:
        if _is_frame_lost(e):
            RTA_CONTAINER = None; _purge_container_cache(RTA_URL)
            _log_frame_lost("scrape_rta", e)
        else:
            log.error("scrape_rta: %s", str(e)[:120])
        return {"queues": [], "globals": {}}
    queues, globals_ = [], {}
    for w in widgets or []:
        t, txt = w["titre"], w["texte"]
        if t.startswith("Stock ") or t in ["Hyper","SAV","AFR","Drive","C2E","SAM","BCN FR","BCN EN"]:
            k = _parse_kpis(txt)
            if k: queues.append({"name": t, **k})
        elif t == "Media Type":
            k = _parse_kpis(txt)
            if k and "currentlyWaiting" in k:
                globals_["Case-SF"] = {"currentlyWaiting": k["currentlyWaiting"], "offered": k.get("offered", 0), "answered": k.get("answered", 0)}
        elif t in ("Global Appel", "Global Mail"):
            globals_[t] = _parse_kpis(txt)
    return {"queues": queues, "globals": globals_}

def _light_interaction(it: dict) -> dict:
    chans = it.get("channels") or []
    me = next((c for c in chans if (c.get("party") or {}).get("role") == "ControllingAgent"), chans[0] if chans else {})
    ip = it.get("inboundProperties") or {}
    live = (it.get("liveness") or "").lower().replace("_", "-").replace(" ", "-"); media = (it.get("mediaType") or "").lower()
    if live == "live": kind = "phone"
    elif live == "non-live": kind = "mail"
    elif live == "semi-live": kind = "chat"
    elif media in ("phone", "voice"): kind = "phone"
    elif any(w in media for w in ("case", "mail")): kind = "mail"
    elif any(w in media for w in ("chat", "messag", "sms", "whatsapp")): kind = "chat"
    else: kind = "other"
    if (it.get("direction") or "").lower() == "internal": kind = "internal"
    act = me.get("agentActivity") or {}
    return {"kind": kind, "media": it.get("mediaType") or "", "direction": it.get("direction") or "", "phase": (me.get("lifeCycle") or {}).get("phase") or "", "since": (me.get("lifeCycle") or {}).get("since") or "", "held": bool(me.get("held")), "queue": ip.get("queueName") or "", "service": ip.get("serviceName") or "", "guid": it.get("guid") or "", "channelGuid": me.get("guid") or "", "activityName": act.get("name") or "", "activityCategory": act.get("category") or ""}

async def refresh_interactions(container) -> bool:
    global INTERACTIONS, INTERACTIONS_TS, _FORCE_REAUTH
    nums = [a.get("agentNumber") for a in STATE.get("agents", []) if a.get("agentNumber")]
    if not nums: return False
    # 2 tentatives : un « Failed to fetch » (iframe rechargée en plein appel) est
    # TRANSITOIRE — réacquisition du container puis retry, au lieu d'abandonner
    # et d'armer un re-login qui déstabilise la session à son tour.
    for attempt in range(2):
        if attempt:
            await asyncio.sleep(1.5)
            try: container = await _get_team_container(max_wait=8) or container
            except Exception: pass
        fresh: dict[str, list] = {}
        failed: dict | None = None
        for i in range(0, len(nums), 100):
            r = await _api_fetch(container, "/interaction-control/interactions", "POST", {"agents": nums[i:i + 100]}, timeout=10, extra_headers=INTERACTIONS_HEADERS)
            data = r.get("data")
            if not r.get("ok") or not isinstance(data, list):
                failed = r
                break
            for row in data:
                if isinstance(row, dict) and row.get("agentId") is not None:
                    fresh[str(row["agentId"])] = [_light_interaction(it) for it in (row.get("interactions") or [])]
        if failed is None:
            INTERACTIONS = fresh; INTERACTIONS_TS = time.time()
            log.info("[INTERACTIONS] %d agents interrogés, %d avec interaction(s), %d interactions", len(nums), sum(1 for v in fresh.values() if v), sum(len(v) for v in fresh.values()))
            return True
        log.warning("[INTERACTIONS] fetch KO status=%s err=%s body=%s", failed.get("status"), str(failed.get("error"))[:80], str(failed.get("data"))[:150])
        # Seul un vrai 401 prouve une session expirée : re-login. Un statut 0
        # (frame détachée / navigation en cours) ne doit PAS déclencher de login —
        # chaque login recharge le portail et fragilise les fetchs en cours.
        if failed.get("status") == 401:
            _FORCE_REAUTH = True
            break
    return False

def _attach_interactions(agents: list) -> None:
    """Recopie le cache INTERACTIONS sur chaque agent. À appeler à CHAQUE tick : STATE["agents"]
    est remplacé par un scrape DOM neuf (sans interactions) donc l'attache doit suivre."""
    for a in agents:
        items = INTERACTIONS.get(str(a.get("agentNumber")), [])
        kinds = sorted({i["kind"] for i in items})
        a["interactions"] = items
        a["interactionKinds"] = kinds
        a["interactionKind"] = "" if not kinds else (kinds[0] if len(kinds) == 1 else "multi")

def _build_headers(path: str, body: Any) -> dict:
    if "/useradmin/" in path:
        base = (AUTH_STATE.get("skills_headers") or AUTH_STATE.get("useradmin_headers") or {})
        hdrs = {"accept": base.get("accept", "application/json"), "authorization": AUTH_STATE.get("authorization") or ""}
        for k in ("x-nvm-application", "accept-version", "accept-language"):
            if base.get(k): hdrs[k] = base[k]
        if AUTH_STATE.get("accepted_version"): hdrs["accept-version"] = AUTH_STATE["accepted_version"]
    else:
        hdrs = {"accept": "application/json", "authorization": AUTH_STATE.get("authorization") or ""}
    if body is not None: hdrs["content-type"] = "application/json"
    return {k: v for k, v in hdrs.items() if k.lower() not in {"host", "connection", "content-length", "content-encoding", "user-agent", "referer", "origin", "cookie", "set-cookie", "accept-encoding"} and v}

async def _api_fetch(container, path: str, method: str = "GET", body: Any = None, timeout: int = 20, extra_headers: dict | None = None) -> dict:
    url = API_BASE + path
    hdrs = _build_headers(path, body)
    if extra_headers: hdrs.update(extra_headers)
    js = """async ([url, method, body, headers]) => {
        const opts = { method, credentials: 'include', headers: headers || {} };
        if (body !== null && body !== undefined) opts.body = JSON.stringify(body);
        try { const r = await fetch(url, opts); const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch(e) { data = text; } return { ok: r.ok, status: r.status, data }; } catch(e) { return { ok: false, error: String(e), status: 0 }; }
    }"""
    _API_INFLIGHT["n"] += 1
    try: return await asyncio.wait_for(container.evaluate(js, [url, method, body, hdrs]), timeout=timeout)
    except Exception as e: return {"ok": False, "error": str(e), "status": 0}
    finally: _API_INFLIGHT["n"] -= 1

async def _agent_status_map(c):
    r = await _api_fetch(c, "/stats/agent-status?limit=5000&page=1", "GET", None, timeout=12, extra_headers={"accept": "application/vnd.newvoicemedia.v3+json"})
    data = r.get("data"); items = data.get("items") if isinstance(data, dict) else None
    if not r.get("ok") or not isinstance(items, list): return None
    return {str(i.get("agentId")): i for i in items}

# ─── 🔥 Capture du token d'auth API (identique pilot.py) ───
# Sans ça, AUTH_STATE["authorization"] reste vide et tous les /stats/* renvoient HTTP 401.
KEEP_HEADER_KEYS = {"authorization", "accept", "content-type", "accept-version", "accept-language", "x-requested-with", "x-nvm-application"}
FORBIDDEN_FETCH_HEADERS = {"cookie", "referer", "origin", "host", "content-length", "connection", "accept-encoding", "user-agent", "set-cookie"}

def _filter_headers(hdrs: dict) -> dict:
    return {k: v for k, v in (hdrs or {}).items() if k.lower() in KEEP_HEADER_KEYS and v}

async def _capture_headers_async(req):
    try:
        u = (req.url or "").lower()
        if "newvoicemedia.com" not in u: return
        all_h = await req.all_headers()
        interesting = _filter_headers(all_h)
        if not interesting: return
        is_useradmin = "/useradmin/" in u
        is_skills = is_useradmin and "/skills" in u
        if is_skills: AUTH_STATE["skills_headers"] = interesting
        elif is_useradmin: AUTH_STATE["useradmin_headers"] = interesting
        else: AUTH_STATE["headers"] = interesting
        if interesting.get("authorization"): AUTH_STATE["authorization"] = interesting["authorization"]
        if interesting.get("accept-version"): AUTH_STATE["accepted_version"] = interesting["accept-version"]
        AUTH_STATE["ts"] = time.time()
    except Exception:
        pass

def install_auth_capture(page):
    """Écoute les requêtes sortantes des dashboards pour capter le Bearer token."""
    if not page: return
    def on_request(req):
        try:
            u = (req.url or "").lower()
            if "newvoicemedia.com" not in u: return
            asyncio.create_task(_capture_headers_async(req))
        except Exception:
            pass
    try:
        page.on("request", on_request)
        log.info("🔐 Capture d'auth installée sur une page.")
    except Exception as e:
        log.warning(f"⚠️ install_auth_capture: {str(e)[:80]}")

# ─── 🔥 Modification des skills (portage identique pilot.py) ───
_UUID_RE = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$', re.I)

def _is_uuid(s: str) -> bool:
    return bool(_UUID_RE.match(s or ""))

def _extract_list(data) -> list:
    if isinstance(data, list): return data
    if isinstance(data, dict):
        for k in ("users", "skills", "data", "items", "results", "content"):
            v = data.get(k)
            if isinstance(v, list): return v
    return []

def _pick_uuid(user: dict) -> str | None:
    for k in ('userId', 'id', 'uuid', 'user_id', 'contactWorldId', 'contactWorldUserId', 'agentId', 'userGuid'):
        v = user.get(k)
        if v and _is_uuid(str(v)): return str(v)
    return None

def _pick_skill_uuid(s: dict) -> str | None:
    for k in ('skillId', 'id', 'uuid', 'skillGuid', 'guid', 'value', 'skill_id', 'skillUUID', 'contactWorldSkillId'):
        v = s.get(k)
        if v and _is_uuid(str(v)): return str(v)
    for sub in ('skill', 'meta', 'data'):
        sub_obj = s.get(sub)
        if isinstance(sub_obj, dict):
            for k in ('id', 'uuid', 'skillId', 'guid'):
                v = sub_obj.get(k)
                if v and _is_uuid(str(v)): return str(v)
    return None

def _pick_skill_name(s: dict) -> str | None:
    n = (s.get("name") or s.get("skillName") or s.get("displayName") or s.get("label") or s.get("title"))
    if n: return str(n).strip()
    sub = s.get("skill") or s.get("meta")
    if isinstance(sub, dict):
        n = (sub.get("name") or sub.get("displayName") or sub.get("label"))
        if n: return str(n).strip()
    return None

SKILL_ENDPOINTS = [
    "/useradmin/skills?limit=500&page=1",
    "/useradmin/skills?limit=500",
    "/useradmin/skills",
    "/dashboards/skills",
    "/skills?limit=500&page=1",
    "/skills?limit=500",
    "/skills",
]

API_CACHE: dict[str, Any] = {"users": {}, "skills": {}, "ts": 0.0}
API_CACHE_TTL = 300.0
_API_INFLIGHT = {"n": 0}   # fetchs API en vol : le reload d'iframe les tuerait (« Failed to fetch »)

async def _api_fetch_any(containers, path: str, method: str = "GET", body: Any = None, timeout: int = 20, extra_headers: dict | None = None) -> dict:
    last: dict = {"ok": False, "status": 0, "error": "no container"}
    for c in containers:
        if c is None: continue
        r = await _api_fetch(c, path, method=method, body=body, timeout=timeout, extra_headers=extra_headers)
        if r.get("ok"): return r
        last = r
    return last

async def _refresh_skills_cache(container) -> bool:
    for path in SKILL_ENDPOINTS:
        r = await _api_fetch_any([container], path)
        if not r.get("ok"): continue
        items = _extract_list(r["data"]) or ([r["data"]] if isinstance(r["data"], dict) and _pick_skill_uuid(r["data"]) else [])
        if not items: continue
        smap: dict[str, str] = {}
        for it in items:
            if not isinstance(it, dict): continue
            name = _pick_skill_name(it); uuid = _pick_skill_uuid(it)
            if name and uuid: smap[name] = uuid
        if smap:
            log.info("[API] ✅ skills depuis %s : %d skills", path, len(smap))
            API_CACHE["skills"] = smap
            return True
    log.error("[API] ❌ aucun endpoint skill n'a retourné d'UUIDs valides")
    return False

async def _refresh_api_cache(container, force: bool = False) -> bool:
    now = time.time()
    if (not force and API_CACHE["users"] and API_CACHE["skills"] and now - API_CACHE["ts"] < API_CACHE_TTL):
        return True
    r = await _api_fetch(container, "/team-dashboards/users?include=Active")
    if not r.get("ok"):
        r = await _api_fetch(container, "/dashboards/users?limit=10000&page=1")
    if not r.get("ok"):
        log.warning("[API] users KO status=%s", r.get("status")); return False
    users = _extract_list(r["data"]); umap: dict[str, str] = {}
    for u in users:
        if not isinstance(u, dict): continue
        name = (u.get("name") or u.get("displayName") or u.get("fullName") or u.get("username"))
        if not name:
            name = f"{u.get('firstName','')} {u.get('lastName','')}".strip()
        if not name: continue
        uid = _pick_uuid(u)
        if uid: umap[name.strip()] = uid
    if not umap:
        log.warning("[API] users: 0 UUIDs extraits"); return False
    API_CACHE["users"] = umap
    if not await _refresh_skills_cache(container): return False
    API_CACHE["ts"] = now
    log.info("[API] cache final : %d users, %d skills", len(umap), len(API_CACHE.get("skills") or {}))
    return True

def _resolve_user_id(agent_name: str):
    n = (agent_name or "").strip(); umap = API_CACHE["users"]
    if n in umap: return umap[n]
    nl = n.lower()
    for k, v in umap.items():
        if k.lower() == nl: return v
    for k, v in umap.items():
        kl = k.lower()
        if nl and (nl in kl or kl in nl): return v
    return None

def _resolve_skill_id(skill_name: str):
    n = (skill_name or "").strip(); smap = API_CACHE["skills"]
    if n in smap: return smap[n]
    nl = n.lower()
    for k, v in smap.items():
        if k.lower() == nl: return v
    return None

def _find_uuid_in_state(agent_name: str) -> str | None:
    for a in STATE.get("agents", []):
        if a.get("name") == agent_name and a.get("uuid") and _is_uuid(a["uuid"]): return a["uuid"]
    nl = (agent_name or "").lower()
    for a in STATE.get("agents", []):
        if not a.get("uuid") or not _is_uuid(a["uuid"]): continue
        an = (a.get("name") or "").lower()
        if nl and (nl in an or an in nl): return a["uuid"]
    return None

async def _ensure_agent_uuid(agent_name: str, rid: str) -> str | None:
    uid = _find_uuid_in_state(agent_name)
    if uid:
        log.info("[DO_BATCH %s] uid=%s (state)", rid, uid); return uid
    try:
        c = await _get_team_container(max_wait=5)
        if c:
            fresh = await scrape_agents(c)
            if fresh:
                STATE["agents"] = fresh
                uid = _find_uuid_in_state(agent_name)
                if uid:
                    log.info("[DO_BATCH %s] uid=%s (re-scrape)", rid, uid); return uid
    except Exception:
        pass
    uid = _resolve_user_id(agent_name)
    if uid and _is_uuid(uid):
        log.info("[DO_BATCH %s] uid=%s (cache API)", rid, uid); return uid
    log.error("[DO_BATCH %s] uuid introuvable pour %r", rid, agent_name)
    return None

# ─── Gel du scraping pendant la synchro Vonage (anti-retour arrière des skills) ───
SKILLS_FREEZE_UNTIL = 0.0
SKILLS_FREEZE_SECONDS = 8.0
SKILLS_FREEZE_AGENT = None

def _apply_optimistic_skills(agent_name: str, added: list[str], removed: list[str]):
    try:
        for a in STATE.get("agents", []):
            if a.get("name") != agent_name: continue
            skills = list(a.get("skills") or [])
            rm = set(removed)
            skills = [s for s in skills if s not in rm]
            for s in added:
                if s not in skills: skills.append(s)
            a["skills"] = skills
            log.info("[OPTIMISTIC] %s → %d skills", agent_name, len(skills))
            return
    except Exception as e:
        log.warning("[OPTIMISTIC] KO: %s", str(e)[:100])

def _merge_frozen_skills(new_agents: list) -> None:
    """Pendant le gel post-modification, garde les skills confirmés de l'agent modifié."""
    if time.time() >= SKILLS_FREEZE_UNTIL or not SKILLS_FREEZE_AGENT: return
    old = next((a for a in STATE.get("agents", []) if a.get("name") == SKILLS_FREEZE_AGENT), None)
    if not old: return
    for a in new_agents or []:
        if a.get("name") == SKILLS_FREEZE_AGENT:
            a["skills"] = old.get("skills")
            log.info("[FREEZE] skills protégés pour %s (%d)", SKILLS_FREEZE_AGENT, len(old.get("skills") or []))
            break

# ─── 🔥 OVERRIDE durable : les skills confirmés par l'API Vonage sont ré-appliqués
# à CHAQUE scrape jusqu'à ce que le DOM les reflète (ou TTL 15 min). Sans ça, le DOM
# Vonage (lent à se synchroniser) ré-écrase les nouveaux skills dès la fin du gel de 8 s
# et le dashboard réaffiche l'ancienne compétence.
SKILLS_OVERRIDE_UNTIL = 0.0
SKILLS_OVERRIDE_AGENT = None
SKILLS_OVERRIDE_SKILLS = None
SKILLS_OVERRIDE_TTL = 900.0   # 15 min

def _set_skills_override(agent_name: str, skills: list):
    global SKILLS_OVERRIDE_UNTIL, SKILLS_OVERRIDE_AGENT, SKILLS_OVERRIDE_SKILLS
    SKILLS_OVERRIDE_UNTIL = time.time() + SKILLS_OVERRIDE_TTL
    SKILLS_OVERRIDE_AGENT = agent_name
    SKILLS_OVERRIDE_SKILLS = list(skills or [])
    log.info("[OVERRIDE] %s → %d skills confirmés protégés (%.0f min max)",
             agent_name, len(SKILLS_OVERRIDE_SKILLS), SKILLS_OVERRIDE_TTL / 60)

def _apply_skills_override(new_agents: list) -> None:
    global SKILLS_OVERRIDE_UNTIL, SKILLS_OVERRIDE_AGENT, SKILLS_OVERRIDE_SKILLS
    if not SKILLS_OVERRIDE_AGENT or time.time() >= SKILLS_OVERRIDE_UNTIL:
        if SKILLS_OVERRIDE_AGENT:
            log.warning("[OVERRIDE] TTL expiré pour %s sans synchro DOM", SKILLS_OVERRIDE_AGENT)
        SKILLS_OVERRIDE_AGENT = None; SKILLS_OVERRIDE_SKILLS = None; SKILLS_OVERRIDE_UNTIL = 0.0
        return
    for a in new_agents or []:
        if a.get("name") != SKILLS_OVERRIDE_AGENT: continue
        if sorted(map(str, a.get("skills") or [])) == sorted(map(str, SKILLS_OVERRIDE_SKILLS or [])):
            log.info("[OVERRIDE] ✅ DOM synchronisé pour %s — override retiré", SKILLS_OVERRIDE_AGENT)
            SKILLS_OVERRIDE_AGENT = None; SKILLS_OVERRIDE_SKILLS = None; SKILLS_OVERRIDE_UNTIL = 0.0
        else:
            a["skills"] = list(SKILLS_OVERRIDE_SKILLS)
            log.info("[OVERRIDE] skills confirmés ré-appliqués pour %s", SKILLS_OVERRIDE_AGENT)
        break

def _find_agent_row(agent_ref: str, agent_num: str = "") -> dict | None:
    ref = str(agent_ref or "").strip()
    num = str(agent_num or "").strip()
    rl = ref.lower()
    for a in STATE.get("agents", []):
        if num and str(a.get("agentNumber") or "") == num:
            return a
        if ref and (_is_uuid(ref) and a.get("uuid") == ref):
            return a
        if ref and a.get("name") == ref:
            return a
    if rl:
        for a in STATE.get("agents", []):
            an = str(a.get("name") or "").lower()
            if an and (rl in an or an in rl):
                return a
    return None

def _resolve_presence_id(defs: list, target_name: str) -> tuple[str, str]:
    want = _ns(target_name)
    if not want or not defs:
        return "", ""
    # Priority: exact normalized match -> prefix/substring match (ex: "pause cafe" / "pause café")
    for d in defs:
        if _ns(d.get("description")) == want:
            return str(d.get("presenceId") or ""), str(d.get("description") or "")
    for d in defs:
        desc_n = _ns(d.get("description"))
        if desc_n and (want in desc_n or desc_n in want):
            return str(d.get("presenceId") or ""), str(d.get("description") or "")
    return "", ""

async def do_presence_change(cmd: dict) -> dict:
    """Changement de présence d'un agent demandé par le dashboard ou Espace Agent :
    optionnellement release l'interaction (end-wrap, même logique qu'Auto-Prêt) puis
    PATCH /agents/{uuid}/presence (headers TeamDashboardsUI)."""
    rid = uuid.uuid4().hex[:8]
    pid = str(cmd.get("presenceId") or "").strip()
    pname = str(cmd.get("presenceName") or cmd.get("description") or "").strip()
    agent_ref = str(cmd.get("agent") or "").strip()
    agent_num = str(cmd.get("agentNumber") or "").strip()
    do_release = bool(cmd.get("release"))
    release_only = bool(cmd.get("releaseOnly"))
    if release_only:
        do_release = True

    if pid.startswith("release:"):
        do_release = True
        pid = pid[len("release:"):].strip()
    if pid.endswith(":release"):
        do_release = True
        pid = pid[:-len(":release")].strip()
    if pid.startswith("auto:"):
        auto_key = pid[len("auto:"):].replace("_", " ").strip()
        if auto_key and not pname:
            pname = auto_key
        pid = ""

    res = {"id": rid, "agent": agent_ref, "presenceId": pid, "ok": False, "released": None, "releaseOnly": release_only}
    c = await _get_team_container(max_wait=5)
    if not c:
        res["error"] = "session Vonage indisponible"; return res

    agent_row = _find_agent_row(agent_ref, agent_num)
    if not agent_num and agent_row:
        agent_num = str(agent_row.get("agentNumber") or "")
    uuid_v = agent_ref if _is_uuid(agent_ref) else ((agent_row or {}).get("uuid") or "")
    if not release_only:
        if not _is_uuid(uuid_v):
            uuid_v = await _ensure_agent_uuid(agent_ref or agent_num, rid=f"presence-{rid}") or ""
        if not _is_uuid(uuid_v):
            res["error"] = "uuid agent introuvable"; return res

        if not pid:
            defs = await fetch_presence_defs(c)
            resolved_id, resolved_desc = _resolve_presence_id(defs, pname or "Pause cafe")
            if resolved_id:
                pid = resolved_id
                res["presenceId"] = pid
                if not pname and resolved_desc:
                    pname = resolved_desc

        if not pid:
            res["error"] = f"presenceId introuvable ({pname or 'Pause cafe'})"; return res
    elif not agent_num:
        res["error"] = "numéro agent introuvable"; return res

    # Étape 1 (si demandée) : Release de l'interaction en cours (wrap / rejet / not accepted),
    # exactement comme _automation_tick (Auto-Prêt).
    if do_release and agent_num:
        try:
            fresh_r = await _api_fetch(c, "/interaction-control/interactions", "POST", {"agents": [agent_num]}, timeout=8, extra_headers=INTERACTIONS_HEADERS)
            fresh_data = fresh_r.get("data") if fresh_r.get("ok") else None
            fresh_items = []
            if isinstance(fresh_data, list) and fresh_data:
                row = next((r for r in fresh_data if str(r.get("agentId")) == agent_num), None)
                if row and isinstance(row, dict):
                    fresh_items = [_light_interaction(it) for it in (row.get("interactions") or [])]
            cands = [i for i in fresh_items if _ns(i.get("phase")) not in RELEASE_SKIP_PHASES and i.get("guid") and i.get("channelGuid")]
            if cands:
                it = cands[0]
                cguid = it.get("channelGuid", "")
                rel_r = await _api_fetch(c, f"/interaction-control/channels/{cguid}/end-wrap", "POST", None, timeout=10, extra_headers={"accept": "application/vnd.newvoicemedia.v5+json"})
                rel_ok = bool(rel_r.get("ok"))
                res["released"] = {"attempted": True, "ok": rel_ok, "status": rel_r.get("status"), "phase": it.get("phase")}
                rel_label = "Release (Manuel)" if release_only else "Release (Pause)"
                AUTO_LOG.append({"t": datetime.now(MADA_TZ).strftime("%H:%M:%S"), "agent": (agent_row or {}).get("name") or agent_ref, "action": rel_label, "ok": rel_ok, "detail": f"HTTP {rel_r.get('status')}"})
                if rel_ok and not release_only:
                    await asyncio.sleep(1.0)
            else:
                res["released"] = {"attempted": False, "reason": "no_releasable_interaction"}
        except Exception as rel_err:
            res["released"] = {"attempted": True, "ok": False, "error": str(rel_err)[:120]}

    # Release seul : ne pas toucher à la présence ni réinitialiser son compteur de durée
    if release_only:
        rel = res.get("released") or {}
        if rel.get("attempted") and rel.get("ok"):
            res["ok"] = True
            res["noop"] = False
        elif not rel.get("attempted") and rel.get("reason") == "no_releasable_interaction":
            res["ok"] = True
            res["noop"] = True
        else:
            res["ok"] = False
            res["error"] = str(rel.get("error") or f"HTTP {rel.get('status')}")[:160]
        _PRESENCE_LIVE["ts"] = 0.0
        log.info("[RELEASE %s] agent=%r → %s", rid, agent_ref, res.get("released"))
        return res

    # Étape 2 : PATCH /agents/{uuid}/presence vers la présence cible (ex. Pause Café)
    r = await _api_fetch(c, f"/agents/{uuid_v}/presence", "PATCH", {"presenceId": pid}, timeout=10, extra_headers=PRESENCE_HEADERS)
    ok = bool(r.get("ok"))
    res["ok"] = ok; res["status"] = r.get("status")
    if ok and isinstance(r.get("data"), dict):
        pres = r["data"].get("presence") or {}
        res["description"] = str(pres.get("description") or pname or "")
        res["categoryType"] = str((pres.get("category") or {}).get("categoryType") or "")
        if agent_row:
            if res["description"]: agent_row["presenceState"] = res["description"]
            if res["categoryType"]: agent_row["presenceCategory"] = res["categoryType"]
            agent_row["presenceUpdated"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        res["error"] = str(r.get("error") or f"HTTP {r.get('status')}")[:160]
    _PRESENCE_LIVE["ts"] = 0.0   # le prochain tick re-interroge l'API : le nouvel état s'affiche sans attendre le TTL
    log.info("[PRESENCE %s] agent=%r release=%s presenceId=%s → %s", rid, agent_ref, do_release, pid, "OK " + res.get("description", "") if ok else f"KO {res.get('error')}")
    return res

async def do_batch(agent_name: str, changes: list[dict]) -> dict:
    """Portage identique de pilot.py do_batch : GET skills → PUT delta → confirmation GET."""
    rid = uuid.uuid4().hex[:8]
    res = {"id": rid, "agent": agent_name, "ok": False, "changes": changes, "applied_add": [], "applied_remove": []}
    log.info("[DO_BATCH %s] ▶ agent=%r changes=%s", rid, agent_name, changes)
    if TEAM_PAGE is None:
        res["error"] = "no page"; return res
    try:
        container = await _get_team_container(max_wait=8)
        frames_to_try = [container, TEAM_PAGE.main_frame] if container else [TEAM_PAGE.main_frame]
        if not AUTH_STATE.get("authorization"):
            for _ in range(16):
                if AUTH_STATE.get("authorization"): break
                await asyncio.sleep(0.5)
        uid = await _ensure_agent_uuid(agent_name, rid)
        if not uid:
            res["error"] = f"uuid introuvable pour '{agent_name}'"; return res
        res["user_id"] = uid
        ok = await _refresh_api_cache(container)
        if not ok:
            for fr in frames_to_try:
                if fr is None: continue
                ok = await _refresh_api_cache(fr, force=True)
                if ok: break
        if not API_CACHE["skills"]:
            res["error"] = "cache skills vide"; return res

        path = f"/useradmin/users/{uid}/skills?limit=500&page=1"
        r = await _api_fetch_any(frames_to_try, path)
        if not r.get("ok"):
            res["error"] = f"GET skills KO status={r.get('status')}"
            log.error("[DO_BATCH %s] GET KO body=%s", rid, str(r.get("data") or r.get("error"))[:400]); return res
        cur = r["data"]
        cur_list = cur.get("agentSkills") if isinstance(cur, dict) else cur
        if not isinstance(cur_list, list): cur_list = _extract_list(cur) or []
        current_map: dict[str, int] = {}
        for e in cur_list:
            if not isinstance(e, dict): continue
            sid = e.get("skillId") or e.get("id")
            lvl = e.get("agentSkillLevel") or e.get("level") or 5
            if sid and _is_uuid(str(sid)):
                try: current_map[str(sid)] = int(lvl)
                except Exception: current_map[str(sid)] = 5
        log.info("[DO_BATCH %s] %d skills actifs", rid, len(current_map))

        mail_core = ["C Case"] + [s for s in COMPETENCIES.get("MAIL", []) if s.lower().startswith("c repartition")]
        wanted_add, wanted_rm = [], []
        seen: set[tuple[str, str]] = set()

        def _queue_skill(act: str, sn: str):
            if act not in ("add", "remove"): return
            key = (act, sn)
            if key in seen: return
            seen.add(key)
            sid = _resolve_skill_id(sn)
            if not sid or not _is_uuid(sid):
                log.warning("[DO_BATCH %s] skill ignoré: %r", rid, sn); return
            (wanted_add if act == "add" else wanted_rm).append((sn, sid))

        for ch in changes:
            act = (ch.get("action") or "").lower()
            comp = (ch.get("competency") or "").upper()
            if comp:
                for sn in COMPETENCIES.get(comp, []): _queue_skill(act, sn)
                if comp == "MAIL" and act == "add":
                    for sn in mail_core: _queue_skill("add", sn)
            sn = (ch.get("skill") or "").strip()
            if sn: _queue_skill(act, sn)

        added_names, removed_names = [], []
        for sn, sid in wanted_add:
            if sid not in current_map:
                current_map[sid] = 5; added_names.append(sn)
        for sn, sid in wanted_rm:
            if sid in current_map:
                del current_map[sid]; removed_names.append(sn)
        res["applied_add"] = added_names; res["applied_remove"] = removed_names
        log.info("[DO_BATCH %s] delta réel : +%d / −%d", rid, len(added_names), len(removed_names))
        if not added_names and not removed_names:
            res["ok"] = True; res["noop"] = True; return res

        payload = {"agentSkills": [{"skillId": sid, "agentSkillLevel": lvl} for sid, lvl in current_map.items()]}
        path = f"/useradmin/users/{uid}/skills"
        log.info("[DO_BATCH %s] PUT %s | %d skills", rid, path, len(payload["agentSkills"]))
        r = await _api_fetch_any(frames_to_try, path, method="PUT", body=payload)
        if not r.get("ok"):
            res["error"] = f"PUT KO status={r.get('status')} {(str(r.get('error') or r.get('data')))[:200]}"
            log.error("[DO_BATCH %s] PUT KO body=%s", rid, str(r.get("data") or r.get("error"))[:400]); return res
        res["ok"] = True
        log.info("[DO_BATCH %s] ✅ OK +%d / −%d (uid=%s)", rid, len(added_names), len(removed_names), uid[:8])

        # 🔥 Gel du scraping pendant la synchro Vonage (évite le retour arrière des skills)
        global SKILLS_FREEZE_UNTIL, SKILLS_FREEZE_AGENT
        SKILLS_FREEZE_UNTIL = time.time() + SKILLS_FREEZE_SECONDS
        SKILLS_FREEZE_AGENT = agent_name

        # Confirmation immédiate par GET : état Vonage réel → STATE
        confirmed = []
        try:
            confirm_r = await _api_fetch_any(frames_to_try, f"/useradmin/users/{uid}/skills?limit=500&page=1")
            if confirm_r.get("ok"):
                cd = confirm_r["data"]
                cl = cd.get("agentSkills") if isinstance(cd, dict) else cd
                if not isinstance(cl, list): cl = _extract_list(cd) or []
                for e in cl:
                    if not isinstance(e, dict): continue
                    sid = e.get("skillId") or e.get("id")
                    if sid and _is_uuid(str(sid)):
                        for sn, sv in (API_CACHE.get("skills") or {}).items():
                            if sv == str(sid): confirmed.append(sn); break
                if confirmed:
                    for a in STATE.get("agents", []):
                        if a.get("name") == agent_name:
                            a["skills"] = confirmed
                            log.info("[DO_BATCH %s] 🔄 skills confirmés par API: %d", rid, len(confirmed))
                            break
                else:
                    _apply_optimistic_skills(agent_name, added_names, removed_names)
            else:
                _apply_optimistic_skills(agent_name, added_names, removed_names)
        except Exception as conf_e:
            log.warning("[DO_BATCH %s] confirmation exception: %s", rid, str(conf_e)[:100])
            _apply_optimistic_skills(agent_name, added_names, removed_names)

        # 🔥 OVERRIDE durable : protège les skills confirmés jusqu'à synchro DOM (TTL 15 min)
        if confirmed:
            _set_skills_override(agent_name, confirmed)
        else:
            # pas de confirmation : protéger le résultat optimiste en relisant STATE
            for a in STATE.get("agents", []):
                if a.get("name") == agent_name:
                    _set_skills_override(agent_name, a.get("skills") or [])
                    break
    except Exception as e:
        log.error("[DO_BATCH %s] EXCEPTION: %s", rid, str(e)[:200])
        res["error"] = str(e)
    return res

# ─── 🔥 Synchronisation des commandes/réglages avec le Worker ───
async def pull_from_worker() -> dict | None:
    """Récupère les commandes en attente + réglages distants, et les consomme."""
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(f"{WORKER_URL}/pull", headers={"X-API-Key": PUSH_KEY})
            if r.status_code == 200: return r.json()
    except Exception as e:
        log.warning("pull KO: %s", str(e)[:80])
    return None

async def post_cmdresult(cid: str, result: dict):
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            await client.post(f"{WORKER_URL}/cmdresult", json={"id": cid, "result": result},
                              headers={"X-API-Key": PUSH_KEY, "Content-Type": "application/json"})
    except Exception as e:
        log.warning("cmdresult KO: %s", str(e)[:80])

def _apply_pulled(data: dict) -> bool:
    """Applique les réglages distants (automation, flash QS, prévisions).
    Retourne True si au moins une opération Flash QS a été appliquée → push immédiat."""
    global _FLASH_RESET_TOKEN
    applied = False
    try:
        cfg = data.get("automation_cfg")
        if isinstance(cfg, dict) and cfg:
            before = dict(AUTO_CFG)
            AUTO_CFG.update({k: v for k, v in cfg.items() if k in AUTO_CFG})
            if AUTO_CFG != before:
                _auto_cfg_save()
                log.info("[AUTO-CFG] réglages mis à jour depuis le dashboard et persistés localement")
        for op in (data.get("flash_ops") or []):
            kind = op.get("op")
            if kind == "set":
                FLASH_QS.set_manual(op.get("comp"), op.get("creneau_idx"), op.get("field"), op.get("value"))
            elif kind == "clear":
                FLASH_QS.clear_manual(op.get("comp"), op.get("creneau_idx"), op.get("field"))
            elif kind == "clear_all":
                n = FLASH_QS.clear_all_manual()
                log.info("[FLASH-OPS] 🧹 clear_all_manual : %d saisies effacées", n)
            elif kind == "reset_all":
                _FLASH_RESET_TOKEN = str(op.get("reset_token") or "")
                FLASH_QS.reset_all()
                log.info("[FLASH-OPS] ♻️ reset_all appliqué (push immédiat)")
            elif kind == "prev_capa":
                FLASH_QS.update_prev_capa(previsions=op.get("previsions"), capacitaire=op.get("capacitaire"))
            elif kind == "reload":
                FLASH_QS.reload_prev()
            elif kind == "mail_set":
                ok = mail_manual_set(op.get("hour"), op.get("field"), op.get("value"))
                log.info("[MAIL-MANUAL] set %s h%s=%s → %s", op.get("field"), op.get("hour"), op.get("value"), ok)
            elif kind == "mail_clear":
                ok = mail_manual_clear(op.get("hour"), op.get("field"))
                log.info("[MAIL-MANUAL] clear h%s/%s → %s", op.get("hour"), op.get("field"), ok)
            applied = True
    except Exception as e:
        log.warning("apply pulled KO: %s", str(e)[:80])
    return applied

async def process_commands(data: dict) -> tuple[bool, bool]:
    """Exécute commandes + ops. Retourne (commande_exécutée, ops_flash_appliquées)."""
    cmds = data.get("cmds") or []
    ops_applied = _apply_pulled(data)
    if not cmds: return (False, ops_applied)
    changed = False
    for cmd in cmds:
        cid = str(cmd.get("id") or "")
        try:
            if cmd.get("kind") == "presence":
                res = await do_presence_change(cmd)
            else:
                res = await do_batch(cmd.get("agent"), cmd.get("changes") or [])
        except Exception as e:
            res = {"ok": False, "error": str(e)[:200]}
        if res.get("ok") and not res.get("noop"): changed = True
        if cid: await post_cmdresult(cid, res)
    if changed:
        # une seule actualisation pour tout le lot ; la frame est ré-attendue avant de rendre la main
        await refresh_team_dashboard(rid="batch")
    return (True, ops_applied)

# ─── États de présence pour les timelines (identiques pilot.py) ───
PAUSE_CATEGORIES = {"Away"}           # category Away = pause (Pause cafe, Connexion, Assistance…)
PAUSE_NAMES_SKIP = {"Connexion"}      # "Connexion" = Away technique de connexion, pas une vraie pause
WORK_CATEGORIES = {"Ready"}           # category Ready = travail productif

_PERF_CACHE: dict[str, Any] = {"data": {}, "ts": 0.0}
_PERF_TTL = 10.0
_TL_CACHE: dict[str, Any] = {"data": {}, "ts": 0.0}
_TL_TTL = 20.0
_TL_PAST: dict[str, dict[str, Any]] = {}   # jours terminés (immuables) : clé = start ISO du jour → {items, ok}
ARCH_BACK_DAYS = 60                        # profondeur d'historique Timelines archivé (journées ≤ D-3 Paris)
_TL_ARCH: dict[str, Any] = {"loaded": False, "dates": set()}

def _fmt_duration(secs: int) -> str:
    """Formate des secondes en 'Xh Ym Zs' ou 'Ym Zs' ou 'Zs' (identique pilot.py)."""
    secs = max(0, int(secs))
    h, rem = divmod(secs, 3600)
    m, s = divmod(rem, 60)
    if h > 0: return f"{h}h {m}m {s}s"
    if m > 0: return f"{m}m {s}s"
    return f"{s}s"

async def fetch_agent_perf(page):
    """Identique pilot.py _fetch_agent_perf : stats par agent avec noms réels + filtre dashboard."""
    now = time.time()
    if now - _PERF_CACHE["ts"] < _PERF_TTL:
        return _PERF_CACHE["data"]
    start_iso = _start_of_day_utc_iso(); all_items = []; api_error = ""
    for pg in range(1, 4):
        try:
            r = await _api_fetch(page, f"/stats/agent-activities/interactions?include=Processed&start={start_iso}&limit=5000&page={pg}", "GET", None, timeout=15, extra_headers=STATS_HEADERS)
        except Exception as e:
            api_error = f"fetch exc: {str(e)[:80]}"; break
        if not r.get("ok") or not isinstance(r.get("data"), dict):
            api_error = ("HTTP " + str(r.get("status")) + " (page " + str(pg) + ")") if not r.get("ok") else "bad response type"
            break
        all_items.extend(r["data"].get("items") or []); meta = r["data"].get("meta") or {}
        if pg >= int(meta.get("pageCount", 1) or 1): break
    stats = {}
    for item in all_items:
        aid = str(item.get("agentId") or "")
        if not aid: continue
        inter = item.get("interaction") or {}; direction = (inter.get("direction") or "").lower(); medium = (inter.get("medium") or "").lower(); mmgr = (inter.get("mediumManager") or "").lower()
        is_mail = "case" in medium or "salesforce" in mmgr
        if direction == "outbound":
            if item.get("state") == "Connected" and item.get("status") == "Completed": stats.setdefault(aid, _new_stats())["outbound_calls"] += 1
            continue
        state = item.get("state") or ""; dur = item.get("duration") or 0; s = stats.setdefault(aid, _new_stats())
        if is_mail:
            if state == "Ringing": s["mail_offered"] += 1
            elif state == "Connected" and item.get("status") == "Completed": s["mail_answered"] += 1; s["mail_talk_ms"] += int(dur)
            elif state == "Wrap": s["mail_wrap_ms"] += int(dur)
        else:
            if state == "Ringing": s["call_offered"] += 1
            elif state == "Connected" and item.get("status") == "Completed": s["call_answered"] += 1; s["call_talk_ms"] += int(dur)
            elif state == "Wrap": s["call_wrap_ms"] += int(dur)
    # 🔥 Filtre : uniquement les agents visibles sur le dashboard + vrais noms (comme pilot.py)
    known_agent_ids = {str(a.get("agentNumber")) for a in STATE.get("agents", [])}
    name_map = {str(a.get("agentNumber")): a.get("name", "") for a in STATE.get("agents", [])}
    result = []
    for aid, s in stats.items():
        if aid not in known_agent_ids: continue
        ca, co, ma, mo = s["call_answered"], s["call_offered"], s["mail_answered"], s["mail_offered"]
        result.append({"agentId":aid,"name":name_map.get(aid, aid),"call_offered":co,"call_answered":ca,"call_dmt":int(round((s["call_talk_ms"]+s["call_wrap_ms"])/1000/ca)) if ca>0 else None,
            "call_qs":round(ca/co*100,1) if co>0 else None,"mail_offered":mo,"mail_answered":ma,"mail_dmt":int(round((s["mail_talk_ms"]+s["mail_wrap_ms"])/1000/ma)) if ma>0 else None,
            "mail_qs":round(ma/mo*100,1) if mo>0 else None,"outbound_calls":s["outbound_calls"],"qs":round((ca+ma)/(co+mo)*100,1) if (co+mo)>0 else None})
    result.sort(key=lambda x: x["call_answered"]+x["mail_answered"], reverse=True)
    _PERF_CACHE["data"] = {"agents": result, "server_ts": now, "total_events": len(all_items), "api_error": api_error, "start": start_iso, "date": datetime.now(PARIS_TZ).strftime("%Y-%m-%d")}
    _PERF_CACHE["ts"] = now
    log.info("[AGENT-PERF] %d agents, %d events (error=%s)", len(result), len(all_items), api_error or "none")
    return _PERF_CACHE["data"]

def _new_stats():
    return {"call_offered":0,"call_answered":0,"call_talk_ms":0,"call_wrap_ms":0,"mail_offered":0,"mail_answered":0,"mail_talk_ms":0,"mail_wrap_ms":0,"outbound_calls":0}

async def _tl_fetch_day(page, start_d: str, stop_at: str = None) -> tuple[list, str]:
    """Requête paginée /stats/agent-activities pour une journée (16 pages max = 80k événements).

    stop_at (start ISO de la borne de fin exclusive) : l'API n'a pas de paramètre
    de fin — sans borne, une journée D-2 déborde sur les jours suivants et la
    pagination atteint le cap 80k pour de mauvaises raisons. Les événements étant
    triés du plus ancien au plus récent, on s'arrête dès qu'une page déborde de
    la borne : la journée voulue est complète, sans erreur de cap.

    Chaque page est retentée ×3 avec réacquisition du container : le portail recharge
    souvent son iframe (scrape vide → reload) et une fetch en cours meurt avec
    « Failed to fetch » / « Frame was detached » — sans retry, la fetch complète
    n'aboutit jamais et aucune timeline n'est publiée."""
    items_d: list = []; err = ""; stopped = False; meta: dict = {}
    for pg in range(1, 17):
        r: dict = {}
        for attempt in range(3):
            # La page Team est la cible principale ; le container RTA (même origine
            # portail, même session) sert de relais quand l'iframe Team est en cours
            # de rechargement — un « Failed to fetch » ne tue plus tout le passage.
            frames = [page]
            try:
                c_rta = await _get_rta_container(max_wait=1)
                if c_rta: frames.append(c_rta)
            except Exception: pass
            try:
                r = await _api_fetch_any(frames, f"/stats/agent-activities?include=Processed&start={start_d}&limit=5000&page={pg}", "GET", None, timeout=15, extra_headers=STATS_HEADERS)
            except Exception as e:
                r = {"ok": False, "error": str(e)[:60], "status": 0}
            if r.get("ok") and isinstance(r.get("data"), dict):
                break
            if attempt < 2:
                await asyncio.sleep(2)
                try: page = await _get_team_container(max_wait=8) or page
                except Exception: pass
        if not r.get("ok") or not isinstance(r.get("data"), dict):
            # 200 non JSON (page de login après expiration de session) = PAS un succès :
            # traité comme vide, il faisait disparaître des journées entières du dash.
            err = ("HTTP " + str(r.get("status"))) if not r.get("ok") else "réponse 200 non JSON (session expirée ?)"
            break
        page_items = r["data"].get("items") or []
        if stop_at:
            items_d.extend(it for it in page_items if str(it.get("start") or "")[:19] < stop_at)
        else:
            items_d.extend(page_items)
        meta = r["data"].get("meta") or {}
        if stop_at and page_items and str(page_items[-1].get("start") or "")[:19] >= stop_at:
            stopped = True   # la page déborde de la borne : la suite ne concerne plus cette journée
        if stopped: break
        if pg >= int(meta.get("pageCount", 1) or 1): break
    if not err and not stopped:
        if pg >= 16 and int(meta.get("pageCount", 1) or 1) > 16:
            err = "cap 80k événements (16 pages)"   # troncature silencieuse → ne pas publier
        else:
            total = int(meta.get("total", 0) or 0)
            if total and len(items_d) < total:
                err = f"tronqué ({len(items_d)}/{total})"   # toute pagination incomplète → ne pas publier
    return items_d, err

def _tl_events_for(items, today_prefix=None):
    """items triés par start → (events, summary). LoggedOut filtré sauf entre périodes de travail.
    Summary cumulé sur les événements >= today_prefix (None → summary vide, utilisé par l'archive)."""
    first_work = last_work = None
    for i, it in enumerate(items):
        if it.get("type") == "Workload": continue
        if (it.get("category") or "") == "LoggedOut": continue
        if first_work is None: first_work = i
        last_work = i
    tl = []; sm = {"ready_ms":0,"pause_ms":0,"connected_ms":0,"wrap_ms":0,"connexion_ms":0,"chat_ms":0,"loggedout_ms":0,"ringing_ms":0,"pause_count":0,"has_pause":False}
    for i, it in enumerate(items):
        typ, cat, name, dur = it.get("type") or "", it.get("category") or "", it.get("name") or "", it.get("duration") or 0
        if typ == "Workload": continue
        is_lo = cat == "LoggedOut"
        if is_lo:
            if first_work is not None and last_work is not None:
                if i < first_work or i > last_work: continue
            else: continue
        is_pause = typ == "Presence" and cat in PAUSE_CATEGORIES and name not in PAUSE_NAMES_SKIP
        is_work = typ == "Presence" and cat in WORK_CATEGORIES
        is_conn = typ == "Presence" and cat == "Away" and name == "Connexion"
        label = (name or cat) if typ == "Presence" else ({"Ringing":"Sonnerie","Connected":"En appel","Wrap":"Wrap-up","Unexpected":"Non répondu"}.get(cat, cat) if typ == "Interaction" else (cat or typ))
        color = "gray" if is_lo else "amber" if is_pause else "green" if is_work else "blue" if cat=="Connected" else "violet" if cat=="Wrap" else "cyan" if cat=="Ringing" else "rose" if cat=="Unexpected" else "orange" if is_conn else "slate"
        ev = {"s":it.get("start") or "","l":label,"d":int(dur),"p":is_pause,"w":is_work,"lo":is_lo,"c":color,"m":(it.get("interaction") or {}).get("medium"),"dir":(it.get("interaction") or {}).get("direction")}
        if typ == "Interaction":
            inter = it.get("interaction") or {}
            # Compétence = file d'arrivée (mapping Flash/Alertes). Les mails
            # (medium Case-SF/Salesforce) ont leurs propres files, qui les
            # qualifient AFR/DRIVE/… via le même mapping ; sans file mappable
            # ils restent MAIL générique côté Worker. BCN FR/EN = appels (BCN).
            # Sinon repli sur la compétence skills de l'agent (mapping existant
            # utilisé dans les onglets Agents / Alertes) pour les appels.
            q = _queue_comp_of(inter)
            if not q:
                med = (inter.get("medium") or "").lower()
                mm = (inter.get("mediumManager") or "").lower()
                if "case" not in med and "salesforce" not in mm:
                    q = _tl_comp_map_cached().get(str(it.get("agentId") or ""))
            if q: ev["q"] = q
        if cat == "Unexpected":
            # Statut brut de l'interaction manquée : « Rejected » (rejeté par le
            # correspondant / CallRejected) vs « Not accepted » (agent) — le
            # dashboard Audit les sépare (colonnes « Rejetés » vs « Non répondu »).
            inter = it.get("interaction") or {}
            ev["rn"] = str(name or "")
            ev["rs"] = str(inter.get("state") or "")
            ev["rr"] = str(inter.get("reason") or "")
        tl.append(ev)
        if today_prefix is None: continue
        in_today = str(it.get("start") or "")[:19] >= today_prefix
        if is_pause:
            if in_today: sm["pause_ms"] += int(dur); sm["pause_count"] += 1; sm["has_pause"] = True
        elif is_conn:
            if in_today: sm["connexion_ms"] += int(dur)
        elif is_work:
            if in_today: sm["ready_ms"] += int(dur)
        elif is_lo:
            if in_today: sm["loggedout_ms"] += int(dur)
        elif typ == "Interaction" and in_today:
            if cat == "Connected": sm["connected_ms"] += int(dur)
            elif cat == "Wrap": sm["wrap_ms"] += int(dur)
            elif cat == "Ringing": sm["ringing_ms"] += int(dur)
    return tl, sm

async def _arch_push_day(date: str, lo: str, hi: str, items) -> None:
    """Historise une journée fetchée à la demande dans le Worker (tl_arch:<date>).
    Même format que archive_past_days : les routes compute (audit/assiduité)
    trouvent ensuite la journée dans /arch même après un redémarrage."""
    try:
        by_agent = {}
        for it in items:
            st = str(it.get("start") or "")[:19]
            if not (lo <= st < hi): continue
            aid = str(it.get("agentId") or "")
            if aid: by_agent.setdefault(aid, []).append(it)
        name_map = {str(a.get("agentNumber")): a.get("name", "") for a in STATE.get("agents", [])}
        agents = []
        for aid, its in by_agent.items():
            its.sort(key=lambda x: x.get("start") or "")
            tl, _ = _tl_events_for(its)
            if tl: agents.append({"agentId": aid, "name": name_map.get(aid, aid), "timeline": tl})
        if not agents: return
        async with httpx.AsyncClient(timeout=30) as c:
            r = await c.post(f"{WORKER_URL}/tl_arch", json={"date": date, "agents": agents}, headers={"Content-Type": "application/json", "X-API-Key": PUSH_KEY})
        if r.status_code == 200:
            _TL_ARCH["dates"].add(date)
            log.info("[TL-ARCH] journée %s historisée (fetch à la demande)", date)
    except Exception as e:
        log.warning("[TL-ARCH] push %s KO: %s", date, str(e)[:80])

async def archive_past_days(page):
    """Historise les journées terminées hors fenêtre live (≤ D-3 minuit Paris) dans le Worker (KV tl_arch:<jour>).
    Journées immuables → un seul fetch + POST par jour et par run ; 2 jours max par appel pour étaler la charge."""
    now_p = datetime.now(PARIS_TZ)
    if not _TL_ARCH["loaded"]:
        try:
            async with httpx.AsyncClient(timeout=15) as c:
                r = await c.get(f"{WORKER_URL}/tl_arch_list", headers={"X-API-Key": PUSH_KEY})
                if r.status_code == 200:
                    _TL_ARCH["dates"] = set(r.json().get("dates") or [])
                    _TL_ARCH["loaded"] = True
        except Exception:
            return
    missing = []
    for i in range(3, ARCH_BACK_DAYS + 1):
        d = (now_p - timedelta(days=i)).strftime("%Y-%m-%d")
        if d not in _TL_ARCH["dates"]: missing.append(d)
    for d in missing[:2]:
        sdt = datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=PARIS_TZ)
        lo = sdt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")[:19]
        hi = (sdt + timedelta(days=1)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")[:19]
        items, err = await _tl_fetch_day(page, lo, stop_at=hi)
        if err: continue
        by_agent = {}
        for it in items:
            st = str(it.get("start") or "")[:19]
            if not (lo <= st < hi): continue
            aid = str(it.get("agentId") or "")
            if aid: by_agent.setdefault(aid, []).append(it)
        name_map = {str(a.get("agentNumber")): a.get("name", "") for a in STATE.get("agents", [])}
        agents = []
        for aid, its in by_agent.items():
            its.sort(key=lambda x: x.get("start") or "")
            tl, _ = _tl_events_for(its)
            if tl: agents.append({"agentId": aid, "name": name_map.get(aid, aid), "timeline": tl})
        try:
            async with httpx.AsyncClient(timeout=30) as c:
                r = await c.post(f"{WORKER_URL}/tl_arch", json={"date": d, "agents": agents}, headers={"Content-Type": "application/json", "X-API-Key": PUSH_KEY})
            if r.status_code == 200: _TL_ARCH["dates"].add(d)
        except Exception:
            pass

def _agent_comp_map() -> dict:
    m = {}
    for a in STATE.get("agents", []):
        aid = str(a.get("agentNumber") or "")
        skills = {str(x).strip() for x in (a.get("skills") or [])}
        for comp, req in COMPETENCIES.items():
            if comp in skills or any(s in req for s in skills):
                m[aid] = comp; break
    return m

_QUEUE_COMP_NS = {_ns(k): v for k, v in {**FLASH_QUEUE_COMP, **ALERT_QUEUE_COMP}.items()}

_TL_COMP_CACHE: dict = {"ts": 0.0, "map": {}}

def _tl_comp_map_cached() -> dict:
    """Compétence skills par agent (mapping existant Agents / Alertes). BCN reste
    BCN : ce sont des appels (files BCN FR/EN), jamais des mails.
    Cache 60 s : _agent_comp_map relit l'état courant à chaque appel."""
    now = time.time()
    if now - _TL_COMP_CACHE["ts"] > 60:
        try:
            _TL_COMP_CACHE["map"] = dict(_agent_comp_map())
        except Exception:
            pass
        _TL_COMP_CACHE["ts"] = now
    return _TL_COMP_CACHE["map"]

def _queue_comp_of(inter) -> str | None:
    """Compétence d'après la file d'arrivée de l'interaction (queueName), si l'API
    l'expose. Les agents polyvalents (skills HYPER + DRIVE…) étaient sinon tous
    attribués à la 1re compétence de la liste — d'où une DMT DRIVE vide alors que
    la file Drive avait du trafic. None → repli sur le mappage skills (historique).
    queueName est cherché au 1er niveau ET dans inboundProperties (l'API
    interaction-control l'expose là) ; à défaut, correspondance par mot sur le nom
    normalisé (« Auchan Drive Partner » → DRIVE) : le nom exact de file ne colle
    pas toujours aux libellés du portail."""
    i = inter or {}
    q = (i.get("queueName") or i.get("queue")
         or (i.get("inboundProperties") or {}).get("queueName")
         or (i.get("inboundProperties") or {}).get("queue") or "")
    nq = _ns(q)
    if not nq: return None
    comp = _QUEUE_COMP_NS.get(nq)
    if comp: return comp
    for word, c in (("drive", "DRIVE"), ("sav", "SAV"), ("c2e", "HYPER"),
                    ("afr", "AFR"), ("hyper", "HYPER"), ("sam", "SAV"),
                    ("bcn", "BCN"), ("barcelone", "BCN"), ("mail", "MAIL")):
        if re.search(rf"\b{word}\b", nq): return c
    return None

_QUEUE_LOG = {"day": "", "names": None}

def _log_queue_names_once(items) -> None:
    """Diagnostic une fois par jour Paris : noms de files réellement présents dans
    les événements agent-activities (1er niveau et inboundProperties). Permet de
    vérifier dans les logs pourquoi une compétence resterait sans DMT attribuée."""
    today = FLASH_QS._today_paris()
    if _QUEUE_LOG["day"] == today and _QUEUE_LOG["names"] is not None: return
    names: set[str] = set()
    for it in items or []:
        inter = it.get("interaction") or {}
        ip = inter.get("inboundProperties") or {}
        q = inter.get("queueName") or inter.get("queue") or ip.get("queueName") or ip.get("queue")
        if q: names.add(str(q))
    _QUEUE_LOG.update(day=today, names=names)
    if names:
        log.info("[DMT-QUEUE] files vues dans agent-activities (%d) : %s", len(names), ", ".join(sorted(names))[:600])
    else:
        log.warning("[DMT-QUEUE] aucun queueName exposé dans agent-activities — attribution DMT par file inopérante, repli skills")
    for it in items or []:
        inter = it.get("interaction") or {}
        med = str(inter.get("medium") or "").lower()
        if "case" in med or "salesforce" in med:
            try:
                log.info("[DMT-QUEUE] exemple interaction mail (champs exposés par l'API) : %s", json.dumps(inter, default=str)[:900])
            except Exception:
                log.info("[DMT-QUEUE] interaction mail keys : %s", sorted(inter.keys()))
            break

def _dmt_acc_for_window(items, win_start_paris, cre_min: int, n_cre: int) -> dict:
    """Agrège (durée_ms, nb appels Connected) par (comp, idx créneau) pour une
    fenêtre démarrant à win_start_paris (grille = début de journée). APPELS
    uniquement : hors outbound et mails case/salesforce. Compétence = file
    d'arrivée si exposée, sinon skills de l'agent."""
    comp_map = _agent_comp_map()
    acc: dict = {}
    if not comp_map: return acc
    for it in items:
        s = str(it.get("start") or "")[:19]
        if not s: continue
        inter = it.get("interaction") or {}
        comp = _queue_comp_of(inter) or comp_map.get(str(it.get("agentId") or ""))
        if not comp: continue
        if (inter.get("direction") or "").lower() == "outbound": continue
        med = (inter.get("medium") or "").lower(); mm = (inter.get("mediumManager") or "").lower()
        if "case" in med or "salesforce" in mm: continue
        cat = it.get("category") or ""
        if cat not in ("Connected", "Wrap"): continue
        try: dt_par = datetime.fromisoformat(s).replace(tzinfo=timezone.utc).astimezone(PARIS_TZ)
        except Exception: continue
        if dt_par < win_start_paris: continue
        idx = int((dt_par - win_start_paris).total_seconds() // 60 // cre_min)
        if not (0 <= idx < n_cre): continue
        a = acc.setdefault((comp, idx), [0, 0])
        a[0] += int(it.get("duration") or 0)
        if cat == "Connected": a[1] += 1
    return acc

def _feed_dmt_creneaux(items) -> None:
    """DMT par créneau (APPELS uniquement : hors outbound et mails case/salesforce)
    calculé depuis les événements agent-activities du jour (start + category +
    duration). Rétroactif et indépendant des snapshots Flash QS : un créneau dont
    la fetch DMT a échoué est reconstruit au lieu de rester « - »."""
    _log_queue_names_once(items)
    start_today = FLASH_QS._start_today_paris()
    cre_min = FLASH_QS.creneau_minutes; n_cre = FLASH_QS.creneaux_count
    acc = _dmt_acc_for_window(items, start_today, cre_min, n_cre)
    for (comp, idx), (dur_ms, cnt) in acc.items():
        if cnt > 0 and dur_ms > 0:
            FLASH_QS.dmt_creneau_events.setdefault(comp, {})[idx] = int(round(dur_ms / 1000 / cnt))

_DMT_REPAIR = {"date": "", "done": False, "running": False}

async def _repair_dmt_yesterday(items) -> None:
    """Réparation J-1 : une compétence restée sans DMT mesurable hier (AHT de file
    non exposé + agents polyvalents attribués à une autre compétence — cas DRIVE du
    18/12) est reconstruite depuis les événements agent-activities de J-1, encore
    dans la fenêtre D-2..J, et le snapshot flash archivé (/day_arch) est re-poussé
    corrigé. Seules les mesures directes comblent les trous — jamais d'invention ;
    une valeur déjà présente n'est jamais écrasée."""
    today = FLASH_QS._today_paris()
    if _DMT_REPAIR["date"] != today:
        _DMT_REPAIR.update(date=today, done=False, running=False)
    if _DMT_REPAIR["done"] or _DMT_REPAIR["running"]: return
    _DMT_REPAIR["running"] = True
    try:
        yday = (datetime.strptime(today, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
        cre_min = FLASH_QS.creneau_minutes; n_cre = FLASH_QS.creneaux_count
        y_start = (datetime.strptime(yday, "%Y-%m-%d").replace(tzinfo=PARIS_TZ)
                   + timedelta(hours=FLASH_QS.start_hour_paris, minutes=FLASH_QS.start_minute_paris))
        acc = _dmt_acc_for_window(items, y_start, cre_min, n_cre)
        if not acc:
            _DMT_REPAIR["done"] = True; return
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.get(f"{WORKER_URL}/day_arch", params={"kind": "flash", "dates": yday}, headers={"X-API-Key": PUSH_KEY})
            day = ((r.json() or {}).get("days") or {}).get(yday) if r.status_code == 200 else None
        if not isinstance(day, dict) or not isinstance(day.get("creneaux"), list):
            _DMT_REPAIR["done"] = True; return
        comps = day.get("competencies") or []
        patched = 0
        for cre in day["creneaux"]:
            if not isinstance(cre, dict): continue
            idx = cre.get("idx")
            data = cre.get("data") if isinstance(cre.get("data"), dict) else None
            if data is None: continue
            for comp in comps:
                d = data.get(comp) if isinstance(data.get(comp), dict) else None
                ev = acc.get((comp, idx))
                if d is not None and ev and ev[1] > 0 and ev[0] > 0 and d.get("dmt_creneau") is None:
                    d["dmt_creneau"] = int(round(ev[0] / 1000 / ev[1])); patched += 1
        totals = day.get("totals") if isinstance(day.get("totals"), dict) else None
        if totals:
            day_acc: dict[str, list] = {}
            for (comp, _i), (dur_ms, cnt) in acc.items():
                a = day_acc.setdefault(comp, [0, 0]); a[0] += dur_ms; a[1] += cnt
            for comp, (dur_ms, cnt) in day_acc.items():
                t = totals.get(comp) if isinstance(totals.get(comp), dict) else None
                if t and cnt > 0 and dur_ms > 0 and t.get("dmt_actual") is None:
                    t["dmt_actual"] = int(round(dur_ms / 1000 / cnt))
                    tgt = DMT_TARGETS.get(comp)
                    t["dmt_ecart"] = (tgt - t["dmt_actual"]) if tgt is not None else None
                    patched += 1
        if not patched:
            _DMT_REPAIR["done"] = True; return
        ok = await push_day_arch("flash", yday, day)
        log.info("[DMT-REPAIR] %s : %d valeur(s) DMT reconstruite(s) depuis les événements (push %s)", yday, patched, "OK" if ok else "KO")
        if ok: _DMT_REPAIR["done"] = True
    except Exception as e:
        log.warning("[DMT-REPAIR] KO: %s", str(e)[:120])
    finally:
        _DMT_REPAIR["running"] = False

# ─── Backfill one-shot : cumuls mails Case-SF de journées passées dont l'archive
# est restée vide (mail_hist absent du snapshot), fournis manuellement par le
# superviseur. Jamais d'écrasement : si des mails existent déjà dans l'archive,
# la date est marquée « déjà remplie » et ignorée ; drapeau persistant par date.
_MAIL_BACKFILL_DATA: dict[str, dict[int, tuple[int, int, int]]] = {
    "2026-12-17": {
        8: (0, 110, 110), 9: (2, 124, 124), 10: (0, 141, 141), 11: (0, 167, 167),
        12: (12, 192, 192), 13: (14, 203, 203), 14: (14, 234, 234), 15: (17, 247, 246),
        16: (26, 270, 269), 17: (29, 278, 278), 18: (31, 289, 287), 19: (103, 292, 289),
        20: (118, 304, 301),
    },
    "2026-12-18": {
        8: (37, 158, 101), 9: (55, 160, 103), 10: (73, 168, 110), 11: (78, 198, 140),
        12: (82, 219, 161), 13: (86, 244, 185), 14: (82, 251, 230), 15: (65, 320, 260),
        16: (53, 370, 310), 17: (74, 382, 321), 18: (92, 406, 345), 19: (82, 444, 383),
        20: (46, 501, 440),
    },
}
_MAIL_BACKFILL_FLAG = HERE / "flash_mail_backfill_done.json"

def _backfill_flags() -> dict:
    try:
        return json.loads(_MAIL_BACKFILL_FLAG.read_text(encoding="utf-8")) if _MAIL_BACKFILL_FLAG.exists() else {}
    except Exception:
        return {}

async def _backfill_mail_hist_once() -> bool:
    try:
        flags = _backfill_flags()
        pending = [d for d in _MAIL_BACKFILL_DATA if not flags.get(d)]
        if not pending: return True
        async with httpx.AsyncClient(timeout=15) as c:
            for date in pending:
                r = await c.get(f"{WORKER_URL}/day_arch", params={"kind": "flash", "dates": date}, headers={"X-API-Key": PUSH_KEY})
                day = ((r.json() or {}).get("days") or {}).get(date) if r.status_code == 200 else None
                if not isinstance(day, dict) or not isinstance(day.get("creneaux"), list):
                    continue   # pas d'archive flash ce jour : retenté au prochain passage
                mh = day.get("mail_hist") if isinstance(day.get("mail_hist"), dict) else {}
                if (mh.get("buckets") or {}):
                    flags[date] = {"skipped": "deja_rempli"}
                    _MAIL_BACKFILL_FLAG.write_text(json.dumps(flags, ensure_ascii=False))
                    log.info("[MAIL-BACKFILL] %s : mails déjà présents dans l'archive, insertion ignorée", date)
                    continue
                day["mail_hist"] = {"day": date,
                                    "buckets": {str(h): {"backlog": b, "recu": rc, "trait": tr} for h, (b, rc, tr) in _MAIL_BACKFILL_DATA[date].items()}}
                ok = await push_day_arch("flash", date, day)
                if ok:
                    flags[date] = {"inserted": True}
                    _MAIL_BACKFILL_FLAG.write_text(json.dumps(flags, ensure_ascii=False))
                    log.info("[MAIL-BACKFILL] %s : %d créneaux mails insérés dans l'archive", date, len(_MAIL_BACKFILL_DATA[date]))
                else:
                    log.warning("[MAIL-BACKFILL] %s : push KO (retenté)", date)
        return not [d for d in _MAIL_BACKFILL_DATA if not _backfill_flags().get(d)]
    except Exception as e:
        log.warning("[MAIL-BACKFILL] KO: %s", str(e)[:120])
        return False

async def _backfill_mail_hist_retry() -> None:
    for _ in range(10):
        if await _backfill_mail_hist_once(): return
        await asyncio.sleep(60)

async def fetch_timelines(page, force=False):
    """Identique pilot.py /agent_timelines : chronologies de TOUS les agents du dashboard.
    Filtre LoggedOut sauf entre périodes de travail · pauses (Away ≠ Connexion) en jaune.
    force=True → ignore le cache TTL (mode back-to-back : le spawn cadence déjà).
    Méthode d'origine (celle qui fonctionnait) : on PUBLIE ce qu'on a, même si une
    journée a échoué (api_error renseigné dans le payload) — refuser de publier
    figeait le dash sur un 503 éternel quand une page Vonage échouait.
    Le jour affiché par le dashboard (_TL_NEED['date'], renvoyé par le DO) est
    fetché à la demande s'il est hors de la fenêtre D-2..aujourd'hui."""
    global _FORCE_REAUTH
    now = time.time()
    if not force and now - _TL_CACHE["ts"] < _TL_TTL:
        return _TL_CACHE["data"]
    starts = [_start_of_day_utc_iso(2), _start_of_day_utc_iso(1), _start_of_day_utc_iso()]
    today_prefix = starts[-1][:19]                # le summary (KPI "Aujourd'hui") reste borné à aujourd'hui
    # 🔥 Requête par jour séparé (3 jours : D-2 + D-1 + aujourd'hui) : l'API trie du plus ancien au plus
    #    récent et plafonne par requête ; en une seule requête multi-jours, les jours les plus récents
    #    étaient entièrement tronqués. Journée chargée ≈ 50k événements → 16 pages (80k) par passe ;
    #    les jours terminés (immuables) ne sont fetched qu'une fois par jour Paris (cache _TL_PAST).
    #    Au-delà de D-2 : historique via archive_past_days (KV) ou fetch à la demande (jour affiché).
    all_items = []; api_error = ""
    for i, si in enumerate(starts[:-1]):
        lo, hi = si[:19], starts[i + 1][:19]
        c = _TL_PAST.get(si)
        if c and c.get("ok"):
            items_d = c["items"]
        else:
            # container réacquis avant chaque journée : le spawn capture la page au tick T,
            # mais une fetch dure 30-50 s et le portail recharge son iframe entre-temps
            try: page = await _get_team_container(max_wait=8) or page
            except Exception: pass
            items_d, err = await _tl_fetch_day(page, si, stop_at=hi)
            if err:
                if not api_error: api_error = err
            elif not items_d:
                # une journée terminée ne peut pas être vide : réponse dégradée, pas une vérité terrain
                if not api_error: api_error = "journée " + si[:10] + " vide (réponse dégradée)"
            else:
                _TL_PAST[si] = {"items": items_d, "ok": True}
                for k in [k for k in _TL_PAST if k < si]: del _TL_PAST[k]
        all_items.extend(it for it in items_d if lo <= str(it.get("start") or "")[:19] < hi)
    try: page = await _get_team_container(max_wait=8) or page
    except Exception: pass
    t_items, err2 = await _tl_fetch_day(page, starts[-1])
    if err2 and not api_error: api_error = err2
    all_items += t_items
    # 🔥 Jour affiché par le dashboard, hors fenêtre D-2..J : fetch à la demande
    #    (jamais en auto — c'est l'affichage qui décide). Journée terminée = immuable,
    #    mise en cache _TL_PAST comme les autres (plafonné aux 7 derniers jours).
    #    Cette journée part UNIQUEMENT dans l'archive (POST /tl_arch → DO /arch) :
    #    elle ne rejoint JAMAIS le payload live — un échec ou un jour volumineux ne
    #    doit ni gonfler la publication ni geler le canal /timelines, et les routes
    #    compute (audit/assiduité) servent les dates passées depuis /arch.
    #    Backoff _TL_WANT_FAIL : une journée en échec est retentée au bout de 10 min
    #    (5 min si vide), jamais en back-to-back à chaque cycle.
    want = _TL_NEED.get("date") or ""
    if want and want < starts[0][:10] and now >= _TL_WANT_FAIL["until"]:
        try:
            sdt = datetime.strptime(want, "%Y-%m-%d").replace(tzinfo=PARIS_TZ)
            w_lo = sdt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")[:19]
            w_hi = (sdt + timedelta(days=1)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")[:19]
            c = _TL_PAST.get(w_lo)
            if c and c.get("ok"):
                pass   # journée déjà fetched et archivée lors d'un cycle précédent
            else:
                try: page = await _get_team_container(max_wait=8) or page
                except Exception: pass
                items_w, errw = await _tl_fetch_day(page, w_lo, stop_at=w_hi)
                if errw:
                    if not api_error: api_error = errw
                    _TL_WANT_FAIL["until"] = now + 600.0
                    log.warning("[AGENT-TIMELINES] journée %s en échec (%s) — retry dans 10 min, publication live sans elle", want, errw)
                elif not items_w:
                    if not api_error: api_error = "journée " + want + " vide (réponse dégradée)"
                    _TL_WANT_FAIL["until"] = now + 300.0
                    log.warning("[AGENT-TIMELINES] journée %s vide — retry dans 5 min, publication live sans elle", want)
                else:
                    _TL_PAST[w_lo] = {"items": items_w, "ok": True}
                    if len(_TL_PAST) > 7:
                        for k in sorted(_TL_PAST)[:-7]: del _TL_PAST[k]
                    _spawn_bg("tl_arch_want", _arch_push_day, want, w_lo, w_hi, items_w)
                    log.info("[AGENT-TIMELINES] journée %s archivée (%d événements) — servie par /arch", want, len(items_w))
        except Exception as e:
            _TL_WANT_FAIL["until"] = now + 600.0
            log.warning("[AGENT-TIMELINES] fetch à la demande %s en exception (%s) — retry dans 10 min", want, str(e)[:80])
    try: _feed_dmt_creneaux(all_items)   # DMT par créneau (appels) reconstruit depuis les événements
    except Exception: pass
    if all_items: _spawn_bg("dmt_repair", _repair_dmt_yesterday, list(all_items))
    if "401" in api_error or "session expirée" in api_error:
        _FORCE_REAUTH = True   # token/session API expirés : re-login au prochain tick (même mécanisme qu'interactions)
    by_agent = {}
    for it in all_items:
        aid = str(it.get("agentId") or "")
        if aid: by_agent.setdefault(aid, []).append(it)
    known_ids = {str(a.get("agentNumber")) for a in STATE.get("agents", [])}
    if not known_ids:
        # pas encore de scrape agents : publier maintenant figerait une version vide
        log.info("[AGENT-TIMELINES] aucun agent scrapé — publication reportée")
        return _TL_CACHE["data"]
    name_map = {str(a.get("agentNumber")): a.get("name", "") for a in STATE.get("agents", [])}
    result = []
    for aid in known_ids:
        items = by_agent.get(aid, [])
        if not items: continue
        items.sort(key=lambda x: x.get("start") or "")
        tl, sm = _tl_events_for(items, today_prefix)
        result.append({"agentId":aid,"name":name_map.get(aid, aid),"timeline":tl,"summary":sm})
    result.sort(key=lambda x: x["name"])
    if not result:
        # fenêtre sans AUCUN événement pour tous les agents = réponse dégradée
        # (le DO refuse empty_agents de toute façon) : on garde l'ancienne version
        _TL_FAILS["n"] += 1
        _TL_BACKOFF["until"] = time.time() + min(60.0, 10.0 * _TL_FAILS["n"])
        log.warning("[AGENT-TIMELINES] aucun événement pour %d agents connus (err=%s) — publication reportée, retry dans %.0f s", len(known_ids), api_error or "none", min(60.0, 10.0 * _TL_FAILS["n"]))
        return _TL_CACHE["data"]
    # Méthode d'origine : une erreur partielle (timeout, cap 80k, reload iframe…) ne
    # bloque PLUS la publication — le dash reçoit ce qu'on a, avec api_error.
    if api_error:
        _TL_FAILS["n"] += 1
        _TL_BACKOFF["until"] = time.time() + min(60.0, 10.0 * _TL_FAILS["n"])
        log.warning("[AGENT-TIMELINES] %d agents, %d events, erreur partielle (%s) — publié quand même", len(result), len(all_items), api_error)
    else:
        _TL_FAILS["n"] = 0
        _TL_BACKOFF["until"] = time.time() + 2.0   # petit souffle entre deux fetch back-to-back
        log.info("[AGENT-TIMELINES] %d agents, %d events (error=none)", len(result), len(all_items))
    _TL_CACHE["data"] = {"agents": result, "server_ts": now, "total_events": len(all_items), "api_error": api_error, "start": starts[0]}
    _TL_CACHE["ts"] = now
    return _TL_CACHE["data"]

async def fetch_alerts(agents):
    """Identique pilot.py /alerts : appels et mails longs dépassant le DMT cible par compétence.
    HYPER 300s | AFR 350s | DRIVE 343s | SAV 382s | MAIL 514s."""
    now = time.time()
    phone, mail = [], []
    for a in agents:
        if _is_offline_state(a.get("agentState")): continue
        name = a.get("name", "?"); st = a.get("agentState", "")
        st_dur = _dur_s(a.get("agentStateDuration"))
        agent_comps = [comp for comp in COMPETENCIES if _agent_has_comp(a, comp)]
        for it in (a.get("interactions") or []):
            kind = it.get("kind", "")
            if kind not in ("phone", "mail"): continue
            # Durée depuis le timestamp ISO "since" (fallback: agentStateDuration)
            since_str = it.get("since", "")
            duration_s = None
            if since_str:
                try:
                    dt_since = datetime.fromisoformat(since_str.replace("Z", "+00:00"))
                    if dt_since.tzinfo: duration_s = int(now - dt_since.timestamp())
                    else: duration_s = int(now - calendar.timegm(dt_since.timetuple()))
                except (ValueError, TypeError): pass
            if duration_s is None and st_dur is not None: duration_s = st_dur
            if duration_s is None: continue
            # DMT cible : priorité au mapping queue -> comp, sinon 1re comp de l'agent
            queue_name = (it.get("queue") or it.get("service") or "").strip()
            comp = ALERT_QUEUE_COMP.get(queue_name)
            if not comp:
                comp = "MAIL" if kind == "mail" else (agent_comps[0] if agent_comps else "HYPER")
            dmt_target = DMT_TARGETS.get(comp, 400)
            if duration_s <= dmt_target: continue
            entry = {"agent": name, "agentState": st, "duration_s": duration_s, "duration_str": _fmt_duration(duration_s),
                "kind": kind, "direction": it.get("direction", ""), "phase": it.get("phase", ""),
                "queue": it.get("queue", ""), "service": it.get("service", ""),
                "activityName": it.get("activityName", ""), "activityCategory": it.get("activityCategory", ""),
                "media": it.get("media", ""), "competency": comp, "dmt_target": dmt_target,
                "overtime_s": duration_s - dmt_target, "overtime_str": _fmt_duration(duration_s - dmt_target)}
            (phone if kind == "phone" else mail).append(entry)
    return {"phone_alerts": phone, "mail_alerts": mail, "total": len(phone) + len(mail),
            "dmt_targets": DMT_TARGETS, "server_ts": now}

async def push_to_worker(data, partial: bool = False):
    """partial=True → push d'état rapide (agents seulement) : le DO le diffuse mais ne le
    sauvegarde pas (X-Partial: 1), pour ne pas écraser la restauration flash_qs complète.
    Retourne la réponse JSON du DO (dict) ou None : la réponse porte le drapeau
    tl_needed (un dashboard lit les timelines) sans requête supplémentaire."""
    try:
        hdrs = {"Content-Type": "application/json", "X-API-Key": PUSH_KEY}
        if partial: hdrs["X-Partial"] = "1"
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.post(f"{WORKER_URL}/push", json=data, headers=hdrs)
            if r.status_code != 200:
                return None
            try: return r.json()
            except Exception: return {"ok": True}
    except Exception:
        return None

def _note_tl_need(resp):
    """Le /push (partiel ou complet) répond avec le drapeau tl_needed du DO (+ le jour affiché par le dashboard)."""
    if resp and "tl_needed" in resp:
        _TL_NEED["flag"] = bool(resp["tl_needed"])
        _TL_NEED["ts"] = time.time()
        d = str(resp.get("tl_want") or "")
        if re.match(r"^\d{4}-\d{2}-\d{2}$", d): _TL_NEED["date"] = d

async def _quick_push_tick():
    resp = await push_to_worker({
        "agents": STATE["agents"], "queues": STATE["queues"], "globals": STATE["globals"],
        "mail_hist": _mail_hist_raw_payload(),
        "mail_manual": _mail_manual_payload(),
        "connected": True, "mode": "cloud", "server_ts": time.time(),
        "last_agent_scrape": STATE["last_agent_scrape"],
        "last_queue_scrape": STATE["last_queue_scrape"],
        "instance_id": INSTANCE_ID,
        "partial": True,
    }, partial=True)
    _note_tl_need(resp)

async def push_day_arch(kind: str, date: str, data) -> bool:
    """Snapshot quotidien (Flash QS / Perf) vers le Worker pour l'export multi-dates.
    Upsert : la journée en cours est réécrite à chaque passe, la dernière version
    du jour (= cumuls finaux) reste disponible pour les exports."""
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            data = dict(data) if isinstance(data, dict) else data
            if kind == "flash" and isinstance(data, dict) and (_MAIL_HIST.get("day") or "") == date:
                # Historique mails Case-SF inclus dans le snapshot : le tableau
                # « MAILS TRAITÉS PAR CRÉNEAU » reste synchronisé avec la date
                # consultée en historique (sinon il resterait sur le live).
                # Uniquement pour le jour courant : la réparation DMT d'une
                # journée passée ne doit pas écraser ses mails archivés.
                data["mail_hist"] = _mail_hist_payload()
            r = await c.post(f"{WORKER_URL}/day_arch", json={"kind": kind, "date": date, "data": data},
                             headers={"Content-Type": "application/json", "X-API-Key": PUSH_KEY})
            return r.status_code == 200
    except Exception as e:
        log.warning("[DAY-ARCH %s] push KO: %s", kind, str(e)[:80])
        return False

async def archive_today_snapshots():
    """Archive le jour courant (Flash QS + Perf) toutes les ARCHIVE_INTERVAL secondes."""
    try:
        today = FLASH_QS._today_paris()
        await push_day_arch("flash", today, FLASH_QS.get_state())
        perf = _PERF_CACHE.get("data")
        if perf and isinstance(perf, dict) and perf.get("agents"):
            await push_day_arch("perf", today, perf)
    except Exception as e:
        log.warning("[DAY-ARCH] KO: %s", str(e)[:80])

async def push_timelines_to_worker(data) -> bool:
    """Canal dédié Timelines : POST /timelines → mémoire du DO (+ SQLite throttlée).
    Hors WebSocket : le dashboard fetch GET /timelines à la demande (onglets
    Timelines / assiduité, cadence 2 s) au lieu de recevoir 1-3 Mo dans chaque push."""
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.post(f"{WORKER_URL}/timelines", json=data,
                             headers={"Content-Type": "application/json", "X-API-Key": PUSH_KEY})
            if r.status_code != 200:
                log.warning("[TL-PUSH] POST /timelines KO HTTP %s", r.status_code)
                return False
            return True
    except Exception as e:
        log.warning("[TL-PUSH] POST /timelines exc: %s", str(e)[:80])
        return False

# ═══════════════ PLANNING PARSÉ (port assiduite.js — calcul audit côté serveur) ═══════════════
# Parse les xlsx Horaire/Profil + Liste_Active.xlsx puis pousse POST /planning_parsed
# (clé vcc_planning_parsed). Le Worker calcule ensuite les détections de l'audit
# (GET /api/audit/compute) pour un affichage iso entre tous les utilisateurs.
try:
    import openpyxl
except Exception:
    openpyxl = None

_PL_MAPPING_PATH = Path(__file__).resolve().parent / "planning_mapping.json"
_PL_FAM_PRIORITY_DEFAULT = ['CONGE', 'FERIE', 'ABS_NJ', 'ABS_J', 'DEMISSION', 'DEPART', 'RETARD', 'DO', 'RECUP', 'FORM', 'PROD', 'DEJ', 'NONPLAN', 'AUTRE']
try:
    _PL_MAPPING = json.loads(_PL_MAPPING_PATH.read_text(encoding="utf-8"))
except Exception:
    log.warning("[PLANNING-PARSED] planning_mapping.json introuvable: %s", _PL_MAPPING_PATH)
    _PL_MAPPING = {"FLASH_ABS_TAG_MAPPING": {}, "EXTRA_MAPPING": {}, "OBS_TO_FAM": {}, "FAM_PRIORITY": _PL_FAM_PRIORITY_DEFAULT}

_PL_MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre']


def _pl_norm(s) -> str:
    t = unicodedata.normalize("NFD", str(s if s is not None else "")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"\s+", " ", t).strip()


def _pl_classify(raw_name) -> dict:
    key = _pl_norm(raw_name)
    m = _PL_MAPPING["FLASH_ABS_TAG_MAPPING"].get(key) or _PL_MAPPING["EXTRA_MAPPING"].get(key)
    inferred = False
    if not m:
        if re.match(r"^(lunch|d[ée]jeuner|pause\s*d[ée]j)", key):
            m = {"obs": "DEJ", "com": "DEJ"}
        elif re.match(r"^(voice|chat|e-?mail|mail|back office|assistance|appel|call|wfo|coaching|sme|pause)", key):
            m = {"obs": "PROD", "com": "PROD"}
        elif re.match(r"^conge", key):
            m = {"obs": "CONGE", "com": re.sub(r"^conge\s*", "", key).upper() or "CONGE"}
        elif re.match(r"^(form|training|initiative)", key):
            m = {"obs": "FIM", "com": "FC"}
        elif re.match(r"^(absence|abs\b)", key):
            m = {"obs": "ABS", "com": "JUSTIFIE"}
        elif re.match(r"^retard", key):
            m = {"obs": "RE", "com": "RE"}
        if m:
            inferred = True
    if not m:
        return {"key": key, "obs": "INCONNU", "com": str(raw_name or "").upper(), "fam": "AUTRE", "mapped": False, "inferred": False}
    return {"key": key, "obs": m["obs"], "com": m["com"], "fam": _PL_MAPPING["OBS_TO_FAM"].get(m["obs"], "AUTRE"), "mapped": not inferred, "inferred": inferred}


def _pl_parse_date_cell(v) -> str | None:
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return f"{v.year:04d}-{v.month:02d}-{v.day:02d}"
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        if v < 20000:
            return None
        t = datetime(1970, 1, 1) + timedelta(days=float(v) - 25569)
        return f"{t.year:04d}-{t.month:02d}-{t.day:02d}"
    s = _pl_norm(v)
    m = re.search(r"(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})", s)
    if m:
        y = 2000 + int(m.group(3)) if len(m.group(3)) == 2 else int(m.group(3))
        return f"{y:04d}-{int(m.group(2)):02d}-{int(m.group(1)):02d}"
    m = re.search(r"(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m:
        return f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m = re.search(r"(\d{1,2})\s+([a-z]+)\.?\s+(\d{4})", s)
    if m:
        mi = next((i for i, x in enumerate(_PL_MONTHS_FR) if _pl_norm(x).startswith(m.group(2)[:3])), -1)
        if mi >= 0:
            return f"{int(m.group(3)):04d}-{mi + 1:02d}-{int(m.group(1)):02d}"
    return None


def _pl_parse_time_cell(v) -> int | None:
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return v.hour * 60 + v.minute
    if isinstance(v, dtime):
        return v.hour * 60 + v.minute
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        fr = v - math.floor(v)
        return round(fr * 1440) % 1440
    m = re.search(r"(\d{1,2})\s*[:hH]\s*(\d{2})", str(v))
    if m:
        return int(m.group(1)) * 60 + int(m.group(2))
    m2 = re.match(r"^\s*(\d{1,2})\s*[hH]\s*$", str(v))
    return int(m2.group(1)) * 60 if m2 else None


def _pl_cell_str(v):
    if v is None:
        return None
    if isinstance(v, str):
        return None if v.strip() == "" else v
    return str(v)


def _pl_parse_horaire_rows(rows, info=None) -> list:
    if info is None:
        info = {"shift": 0}
    off = 0
    for r in range(min(len(rows), 60)):
        row = rows[r] or []
        i_date = next((i for i, c in enumerate(row) if _pl_norm(c) == "date"), -1)
        if i_date >= 0 and any(_pl_norm(c) == "debut" for c in row[i_date + 1:i_date + 4]):
            off = i_date - 2
            break
    if off != 0:
        info["shift"] = off

    def col(row, n):
        i = n - 1 + off
        return row[i] if 0 <= i < len(row) else None

    out = []
    cur_date = None
    cur_c2 = None
    cur_proj = None
    for row in rows:
        if row is None:
            continue
        c2 = _pl_cell_str(col(row, 2))
        date_v = col(row, 3)
        ds = col(row, 4)
        fs = col(row, 5)
        act = _pl_cell_str(col(row, 7))
        da = col(row, 8)
        fa = col(row, 11)
        if _pl_norm(date_v) == "date":
            date_v = None
        if _pl_norm(ds) == "debut":
            ds = None
        if _pl_norm(fs) == "fin":
            fs = None
        if _pl_norm(da) == "debut":
            da = None
        if _pl_norm(fa) == "fin":
            fa = None
        if c2 and "Remarque:" in c2:
            cur_proj = re.sub(r"^.*?Remarque:\s*", "", c2).strip() or None
        elif c2:
            cur_c2 = c2
        d_parsed = _pl_parse_date_cell(date_v)
        if d_parsed:
            cur_date = d_parsed
        if cur_date is None or cur_c2 is None:
            continue
        if "Administration, IEX Platform" in cur_c2:
            continue
        if not act and isinstance(ds, str) and ds.strip() and _pl_parse_time_cell(ds) is None:
            act = ds.strip()
            ds = None
        ds_m = _pl_parse_time_cell(ds)
        fs_m = _pl_parse_time_cell(fs)
        da_m = _pl_parse_time_cell(da)
        fa_m = _pl_parse_time_cell(fa)
        if ds_m is None and fs_m is None and not act and da_m is None and fa_m is None:
            continue
        m = re.match(r"^(\D*)(\d+)(.*)$", cur_c2, re.S)
        if not m:
            continue
        out.append({"proj": cur_proj, "nice": str(int(m.group(2))),
                    "agent": re.sub(r"^[\s:\-\u2013]+", "", m.group(3)).strip(),
                    "date": cur_date, "ds": ds_m, "fs": fs_m, "act": act, "da": da_m, "fa": fa_m})
    return out


def _pl_parse_profil_rows(rows) -> list:
    out = []
    agent_line = None
    for row in rows:
        if row is None:
            continue
        cells = [_pl_cell_str(c) for c in row[:4]]
        id_cell = next((c for c in cells if c and "ID personnel:" in c), None)
        ag_cell = next((c for c in cells if c and "Agent:" in c), None)
        if ag_cell:
            agent_line = ag_cell
        if not id_cell or not agent_line:
            continue
        wdm = re.search(r"\d+", id_cell[id_cell.index("ID personnel:") + 13:])
        am = re.search(r"(\d+)(\D*)", agent_line[agent_line.index("Agent:") + 6:])
        if not am:
            continue
        if re.search(r"Administration, IEX Platform", agent_line, re.I):
            continue
        out.append({"nice": str(int(am.group(1))), "wd": wdm.group(0) if wdm else "",
                    "name": re.sub(r"[\s:\-\u2013]+$", "", (am.group(2) or "")).strip()})
    return out


def _pl_finalize_day(rec):
    rec["segs"].sort(key=lambda s: s["s"] if s["s"] is not None else 9999)
    dur = {}
    any_dur = False
    for s in rec["segs"]:
        if s["s"] is not None and s["e"] is not None:
            dur[s["fam"]] = dur.get(s["fam"], 0) + (s["e"] - s["s"])
            any_dur = True
    fams = []
    for s in rec["segs"]:
        if s["fam"] not in fams:
            fams.append(s["fam"])
    if not fams:
        primary = "NONPLAN"
    elif any_dur:
        maxv = max(dur.get(f, 0) for f in fams)
        cands = [f for f in fams if dur.get(f, 0) == maxv]
        primary = "PROD" if "PROD" in cands else next((f for f in _PL_MAPPING["FAM_PRIORITY"] if f in cands), cands[0])
    else:
        primary = next((f for f in _PL_MAPPING["FAM_PRIORITY"] if f in fams), fams[0])
    rec["fam"] = primary
    rec["flags"] = [f for f in fams if f not in (primary, "PROD", "DO", "DEJ")]
    pseg = [s for s in rec["segs"] if s["fam"] == primary]
    main_seg = None
    if pseg:
        main_seg = max(pseg, key=lambda s: (s["e"] if s["e"] is not None else 0) - (s["s"] if s["s"] is not None else 0))
    elif rec["segs"]:
        main_seg = rec["segs"][0]
    if primary == "PROD":
        sp = next((x for x in rec["segs"] if x["fam"] == "PROD" and x["com"] != "PROD"), None)
        rec["obs"] = "PROD"
        rec["com"] = sp["com"] if sp else "PROD"
    else:
        rec["obs"] = main_seg["obs"] if main_seg else "—"
        rec["com"] = main_seg["com"] if main_seg else "—"
    rec["actMain"] = main_seg["act"] if main_seg else ""
    prod_like = [s for s in rec["segs"] if s["fam"] in ("PROD", "FORM") and s["s"] is not None]
    if rec["shiftS"] is None and prod_like:
        rec["shiftS"] = min(s["s"] for s in prod_like)
    if rec["shiftE"] is None and prod_like:
        rec["shiftE"] = max((s["e"] if s["e"] is not None else 0) for s in prod_like)
    if rec["shiftS"] is not None and rec["shiftE"] is not None and rec["shiftE"] <= rec["shiftS"]:
        rec["shiftE"] += 1440
    rec["prodMin"] = dur.get("PROD", 0)
    rec["planned"] = primary == "PROD"


def _pl_build_plan(raw_rows) -> dict:
    seen = set()
    by_date = {}
    for r in raw_rows:
        k = "|".join("" if x is None else str(x) for x in (r["nice"], r["date"], r["ds"], r["fs"], r["act"], r["da"], r["fa"]))
        if k in seen:
            continue
        seen.add(k)
        dm = by_date.setdefault(r["date"], {})
        rec = dm.get(r["nice"])
        if not rec:
            rec = {"nice": r["nice"], "name": r["agent"], "proj": r["proj"], "date": r["date"], "shiftS": None, "shiftE": None, "segs": []}
            dm[r["nice"]] = rec
        if not rec["name"] and r["agent"]:
            rec["name"] = r["agent"]
        if not rec["proj"] and r["proj"]:
            rec["proj"] = r["proj"]
        if rec["shiftS"] is None and r["ds"] is not None:
            rec["shiftS"] = r["ds"]
        if rec["shiftE"] is None and r["fs"] is not None:
            rec["shiftE"] = r["fs"]
        if r["act"]:
            c = _pl_classify(r["act"])
            s_ = r["da"]
            e_ = r["fa"]
            if s_ is not None and e_ is not None and e_ <= s_:
                e_ += 1440
            rec["segs"].append({"act": r["act"], "key": c["key"], "obs": c["obs"], "com": c["com"], "fam": c["fam"], "s": s_, "e": e_})
    for dm in by_date.values():
        for rec in dm.values():
            _pl_finalize_day(rec)
    return by_date


def _pl_parse_liste_active(ws) -> dict:
    la = {}

    def clean(x):
        return "" if x is None else str(x).replace("\xa0", " ").strip()

    for row in ws.iter_rows(values_only=True):
        vals = list(row) + [None] * 8
        nice = vals[0]
        if nice is None:
            continue
        s = str(nice).strip()
        if not s.isdigit():
            continue
        la[s] = {"n": clean(vals[6]), "w": clean(vals[4]), "l": clean(vals[2]), "c": clean(vals[3])}
    return la


def _pl_load_workbook(b64_data):
    import io
    return openpyxl.load_workbook(io.BytesIO(base64.b64decode(b64_data)), data_only=True)


def _planning_parse_payload(horaire_b64, profil_b64):
    """xlsx Horaire (+Profil) + Liste_Active.xlsx → payload POST /planning_parsed."""
    if openpyxl is None:
        log.warning("[PLANNING-PARSED] openpyxl indisponible")
        return None
    try:
        mk = datetime.now(PARIS_TZ).strftime("%m%Y")
        wb_h = _pl_load_workbook(horaire_b64)
        info = {"shift": 0}
        raw_rows = []
        for ws in wb_h.worksheets:
            raw_rows.extend(_pl_parse_horaire_rows([list(r) for r in ws.iter_rows(values_only=True)], info))
        by_date = _pl_build_plan(raw_rows)
        months = {mk: {"byDate": {d: list(dm.values()) for d, dm in by_date.items()}, "profils": {}}}
        if profil_b64:
            wb_p = _pl_load_workbook(profil_b64)
            prof_rows = []
            for ws in wb_p.worksheets:
                prof_rows.extend([list(r) for r in ws.iter_rows(values_only=True)])
            months[mk]["profils"] = {p["nice"]: {"wd": p["wd"], "name": p["name"]} for p in _pl_parse_profil_rows(prof_rows)}
        liste_active = {}
        la_path = Path(__file__).resolve().parent.parent / "Liste_Active.xlsx"
        if la_path.exists():
            wb_la = openpyxl.load_workbook(str(la_path), data_only=True)
            ws_la = next((ws for ws in wb_la.worksheets if _pl_norm(ws.title).startswith("liste active")), wb_la.worksheets[0])
            liste_active = _pl_parse_liste_active(ws_la)
        return {"month": mk, "months": months, "liste_active": liste_active, "ts": time.time()}
    except Exception as e:
        log.warning("[PLANNING-PARSED] parse KO: %s", str(e)[:200])
        return None


async def push_planning_to_worker() -> bool:
    """Télécharge les xlsx du planning (mois courant) depuis PLANNING_REPO et les pousse au Worker.
    Le token GitHub reste côté collector : le dashboard lit ensuite GET /planning sans token."""
    if not PRIVATE_REPO_TOKEN:
        return False
    mk = datetime.now(PARIS_TZ).strftime("%m%Y")
    headers = {"Authorization": f"Bearer {PRIVATE_REPO_TOKEN}", "Accept": "application/vnd.github+json"}
    try:
        async with httpx.AsyncClient(timeout=60) as c:
            r = await c.get(f"https://api.github.com/repos/{PLANNING_REPO}/contents/{PLANNING_PATH.strip('/')}",
                            headers=headers, params={"ref": "main"})
            if r.status_code != 200:
                log.warning("[PLANNING] liste KO HTTP %s (%s/%s)", r.status_code, PLANNING_REPO, PLANNING_PATH); return False
            files = [f for f in r.json() if isinstance(f, dict) and f.get("type") == "file"
                     and str(f.get("name") or "").lower().endswith(".xlsx")]
            horaire = next((f for f in files if re.search("horaire", f["name"], re.I) and mk in f["name"]), None)
            profil = next((f for f in files if re.search("profil|profile", f["name"], re.I) and mk in f["name"]), None)
            if not horaire:
                log.warning("[PLANNING] aucun fichier « horaire » contenant la clé %s dans %s", mk, PLANNING_PATH); return False

            async def dl(f):
                rr = await c.get(f["url"], headers={**headers, "Accept": "application/vnd.github.raw+json"})
                if rr.status_code != 200:
                    raise RuntimeError(f"HTTP {rr.status_code} sur {f['name']}")
                return {"name": f["name"], "b64": base64.b64encode(rr.content).decode()}

            payload = {"month": mk, "horaire": await dl(horaire),
                       "profil": await dl(profil) if profil else None, "ts": time.time()}
            pr = await c.post(f"{WORKER_URL}/planning", json=payload,
                              headers={"X-API-Key": PUSH_KEY, "Content-Type": "application/json"})
            if pr.status_code != 200:
                log.warning("[PLANNING] push KO HTTP %s", pr.status_code); return False
            log.info("[PLANNING] ✅ %s poussé au Worker (profil: %s)", horaire["name"], (profil or {}).get("name", "absent"))

            # Planning parsé (port assiduite.js) → calcul audit serveur iso entre utilisateurs
            parsed = await asyncio.to_thread(_planning_parse_payload,
                                             payload["horaire"]["b64"], (payload.get("profil") or {}).get("b64"))
            if parsed:
                pr2 = await c.post(f"{WORKER_URL}/planning_parsed", json=parsed,
                                   headers={"X-API-Key": PUSH_KEY, "Content-Type": "application/json"})
                if pr2.status_code == 200:
                    n_days = len((parsed.get("months") or {}).get(mk, {}).get("byDate") or {})
                    log.info("[PLANNING-PARSED] ✅ poussé (%s, %d jours, %d agents LA)", mk, n_days, len(parsed.get("liste_active") or {}))
                else:
                    log.warning("[PLANNING-PARSED] push KO HTTP %s", pr2.status_code)
            return True
    except Exception as e:
        log.warning("[PLANNING] échec: %s", str(e)[:120]); return False

# ═══════════════ AUTHENTIFICATION (Fonction exacte de ton collector original) ═══════════════
async def login(context):
    """Authentification Vonage VCC via Playwright.
    Gère les différents types de login : Microsoft/Azure AD, formulaire direct, SAML.
    Prend un screenshot si échec pour debug."""
    page = await context.new_page()
    try:
        print(f"   → Navigation vers Vonage portal...")
        await page.goto("https://emea.cc.vonage.com/CallCentre/portal", timeout=30000, wait_until="domcontentloaded")
        await page.wait_for_load_state("networkidle", timeout=15000)

        # Si déjà connecté (session persistante), on est sur le portal
        current_url = page.url
        print(f"   → URL après redirect: {current_url}")

        if "/portal" in current_url and "/Auth/login" not in current_url and "microsoft" not in current_url.lower():
            print("   → Déjà connecté !")
            return True

        # Cas 1 : Microsoft / Azure AD (login.microsoftonline.com ou login.live.com)
        if "microsoftonline" in current_url or "login.live" in current_url or "login.microsoft" in current_url:
            print("   → Login Microsoft/Azure AD détecté")
            # Étape 1 : email
            try:
                email_input = page.locator('input[name="loginfmt"], input[type="email"], input[id="i0116"]')
                await email_input.wait_for(timeout=10000)
                await email_input.fill(VONAGE_USER)
                await page.click('input[type="submit"], #idSIButton9, button[type="submit"]')
                await page.wait_for_load_state("networkidle", timeout=10000)
                print(f"   → Email soumis, URL: {page.url}")
            except Exception as e:
                print(f"   → Erreur email: {str(e)[:80]}")

            # Étape 2 : mot de passe (peut être sur la même page ou une nouvelle)
            try:
                pass_input = page.locator('input[name="passwd"], input[type="password"], input[id="i0118"]')
                await pass_input.wait_for(timeout=10000)
                await pass_input.fill(VONAGE_PASS)
                await page.click('input[type="submit"], #idSIButton9, button[type="submit"]')
                await page.wait_for_load_state("networkidle", timeout=15000)
                print(f"   → Mot de passe soumis, URL: {page.url}")
            except Exception as e:
                print(f"   → Erreur password: {str(e)[:80]}")

            # Étape 3 : "Stay signed in?" — cliquer Non ou Oui
            try:
                await page.wait_for_timeout(2000)
                if "sts" in page.url.lower() or "login" in page.url.lower():
                    no_btn = page.locator('#idBtn_Back, #KmsiCheckboxTable button, input[value="No"]')
                    if await no_btn.count() > 0:
                        await no_btn.first.click()
                        await page.wait_for_load_state("networkidle", timeout=10000)
                        print(f"   → 'Stay signed in' géré, URL: {page.url}")
            except: pass

        # Cas 2 : formulaire de login direct Vonage (AngularJS)
        elif "login" in current_url.lower() or "saml" in current_url.lower():
            print("   → Login Vonage direct détecté (AngularJS)")
            try:
                for sel in ['input[name="username"]', 'input[type="email"]', '#username', 'input[ng-model="username"]', 'input[ng-model="userName"]']:
                    el = page.locator(sel)
                    if await el.count() > 0:
                        await el.first.fill(VONAGE_USER)
                        print(f"   → Username rempli via {sel}")
                        break
                for sel in ['input[name="password"]', 'input[type="password"]', '#password', 'input[ng-model="password"]', 'input[ng-model="passwd"]']:
                    el = page.locator(sel)
                    if await el.count() > 0:
                        await el.first.fill(VONAGE_PASS)
                        print(f"   → Password rempli via {sel}")
                        break
                submitted = False
                for sel in ['button[type="submit"]', 'input[type="submit"]', '#submit', '.login-btn', '#submitButton', 'button[ng-click*="login"]', 'button[ng-click*="submit"]', 'button[ng-click*="Login"]', 'a[ng-click*="login"]', '.btn-primary', 'button.btn', '.login-button']:
                    el = page.locator(sel)
                    if await el.count() > 0:
                        await el.first.click()
                        print(f"   → Submit via {sel}")
                        submitted = True
                        break
                if not submitted:
                    pass_input = page.locator('input[name="password"], input[type="password"]')
                    if await pass_input.count() > 0:
                        await pass_input.first.press("Enter")
                        submitted = True
                if not submitted:
                    form = page.locator('form')
                    if await form.count() > 0:
                        await form.first.press("Enter")
                        print("   → Enter sur form")
                await page.wait_for_timeout(5000)
                await page.wait_for_load_state("networkidle", timeout=15000)
                print(f"   → URL après submit: {page.url}")
            except Exception as e:
                print(f"   → Erreur login Vonage: {str(e)[:80]}")

        # Cas 3 : page inconnue — essayer quand même
        else:
            print(f"   → Page inconnue, tentative de login générique...")
            try:
                inputs = page.locator('input[type="email"], input[type="text"]')
                if await inputs.count() > 0: await inputs.first.fill(VONAGE_USER)
                pass_inputs = page.locator('input[type="password"]')
                if await pass_inputs.count() > 0: await pass_inputs.first.fill(VONAGE_PASS)
                submit = page.locator('button[type="submit"], input[type="submit"]')
                if await submit.count() > 0: await submit.first.click()
                await page.wait_for_load_state("networkidle", timeout=20000)
            except: pass

        await page.wait_for_timeout(3000)
        final_url = page.url
        print(f"   → URL finale: {final_url}")

        ok = "/portal" in final_url and "/Auth/login" not in final_url and "microsoft" not in final_url.lower()
        if not ok:
            try:
                await page.screenshot(path="/tmp/auth_debug.png", full_page=True)
                print(f"   → Screenshot sauvé: /tmp/auth_debug.png")
                html = await page.content()
                print(f"   → HTML title: {html[:500]}")
            except: pass
        return ok
    except Exception as e:
        print(f"   → Exception login: {str(e)[:100]}")
        return False
    finally:
        await page.close()

async def run_session(start_time: float, restore: bool = True):
    global _FORCE_REAUTH, _FLASH_RESET_TOKEN
    last_push_time = 0.0; tick_count = 0; rta_fail = 0; last_pull_time = 0.0; had_cmd = False; had_flash = False; team_fails = 0
    team_empty_fails = 0   # container Team OK mais scrape vide (frame sur page d'erreur, filtre modifié…)
    last_planning_time = 0.0
    last_browser_reload = 0.0; last_archive_time = 0.0; last_quick_push = 0.0
    last_login_ts = 0.0   # anti-tempête : jamais plus d'un login toutes les 180 s
    
    # 🔥 Chargement initial de l'état (snapshots) depuis le Worker — 3 tentatives :
    # un échec de restauration = historique Flash QS perdu pour la journée (créneaux « – »)
    if restore:
        for attempt in range(3):
            restored = False
            try:
                async with httpx.AsyncClient(timeout=10) as client:
                    prev_state = None
                    r = await client.get(f"{WORKER_URL}/cumul_state", headers={"X-API-Key": PUSH_KEY})
                    if r.status_code == 200:
                        try: prev_state = r.json()
                        except Exception: prev_state = None
                    if not isinstance(prev_state, dict):
                        r = await client.get(f"{WORKER_URL}/state", headers={"X-API-Key": PUSH_KEY})
                        if r.status_code == 200:
                            try: prev_state = r.json()
                            except Exception: prev_state = None
                    if isinstance(prev_state, dict):
                        today = FLASH_QS._today_paris()
                        fqi = prev_state.get("flash_qs_internal")
                        if isinstance(fqi, dict):
                            (HERE / "flash_qs_snapshots.json").write_text(json.dumps(fqi), encoding="utf-8")
                            FLASH_QS._load_snapshots()
                            manual_payload = prev_state.get("flash_qs_manual")
                            if isinstance(manual_payload, dict):
                                if (manual_payload.get("day") == today
                                        and isinstance(manual_payload.get("data"), dict)):
                                    FLASH_QS.manual = manual_payload["data"]
                                else:
                                    FLASH_QS.manual = {}
                            elif isinstance(fqi.get("manual"), dict) and fqi["manual"] and fqi.get("date") == today:
                                FLASH_QS.manual = fqi["manual"]
                            elif fqi.get("date") != today:
                                FLASH_QS.manual = {}
                            FLASH_QS._save_manual()
                            reset = prev_state.get("flash_qs_reset")
                            if isinstance(reset, dict) and reset.get("day") == today:
                                _FLASH_RESET_TOKEN = str(reset.get("token") or "")
                                if fqi.get("date") == today:
                                    try:
                                        reset_ts = datetime.fromisoformat(str(reset.get("at", "")).replace("Z", "+00:00"))
                                        saved_ts = datetime.fromisoformat(str(fqi.get("saved_at", "")).replace("Z", "+00:00"))
                                        if reset.get("pending") or saved_ts < reset_ts: FLASH_QS.reset_all()
                                    except Exception:
                                        if reset.get("pending"): FLASH_QS.reset_all()
                            else:
                                _FLASH_RESET_TOKEN = ""
                            log.info("✅ État Flash QS restauré depuis le Worker durable.")
                        mh = prev_state.get("mail_hist_raw")
                        if not isinstance(mh, dict): mh = prev_state.get("mail_hist")
                        if isinstance(mh, dict) and mh.get("day") == today and isinstance(mh.get("buckets"), dict):
                            raw_buckets = {}
                            for hour, bucket in mh["buckets"].items():
                                if isinstance(bucket, dict):
                                    clean = dict(bucket)
                                    clean.pop("manual", None)
                                    raw_buckets[str(hour)] = clean
                            _MAIL_HIST["day"] = mh["day"]
                            _MAIL_HIST["buckets"] = raw_buckets
                            _mail_hist_save()
                        mail_manual = prev_state.get("mail_manual")
                        if isinstance(mail_manual, dict):
                            if (mail_manual.get("day") == today
                                    and isinstance(mail_manual.get("data"), dict)):
                                _MAIL_MANUAL["day"] = mail_manual["day"]
                                _MAIL_MANUAL["data"] = mail_manual["data"]
                            else:
                                _MAIL_MANUAL["day"] = today
                                _MAIL_MANUAL["data"] = {}
                            _mail_manual_save()
                        elif isinstance(mh, dict) and mh.get("day") == today:
                            derived = {}
                            for hour, bucket in (mh.get("buckets") or {}).items():
                                if not isinstance(bucket, dict): continue
                                fields = {f: bucket[f] for f in (bucket.get("manual") or []) if f in ("recu", "trait") and f in bucket}
                                if fields: derived[str(hour)] = fields
                            if derived:
                                _MAIL_MANUAL["day"] = mh["day"]
                                _MAIL_MANUAL["data"] = derived
                                _mail_manual_save()
                        log.info("✅ Cumuls appels et mails restaurés depuis le Worker durable.")
                        restored = True
            except Exception as e:
                log.warning(f"⚠️ Restauration état ({attempt + 1}/3) : {e}")
            if restored:
                break
            await asyncio.sleep(2)

    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True)
            context = await browser.new_context(viewport={"width": 1920, "height": 1080}, user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
            
            for _attempt in range(3):
                if await login(context): break
                log.warning("⚠️ Login échoué (tentative %d/3)", _attempt + 1)
                await asyncio.sleep(3)
            else:
                raise SessionDead("login impossible après 3 tentatives")
            last_login_ts = time.time()
                
            log.info("✅ Authentifié")
            
            global TEAM_PAGE, RTA_PAGE_REF, RTA_CONTAINER, TEAM_CONTAINER
            TEAM_CONTAINER = None; RTA_CONTAINER = None; CONTAINER_CACHE.clear()   # session neuve
            TEAM_PAGE = await context.new_page()
            install_auth_capture(TEAM_PAGE)   # 🔥 capture le Bearer token dès les premières requêtes
            await TEAM_PAGE.goto(TEAM_URL, timeout=60000, wait_until="domcontentloaded")
            
            rta_page = await context.new_page()
            install_auth_capture(rta_page)    # 🔥 idem
            await rta_page.goto(RTA_URL, timeout=60000, wait_until="domcontentloaded")
            RTA_PAGE_REF = [rta_page]
            
            await asyncio.sleep(10)
            c_team = await _get_team_container(max_wait=20)
            c_rta = await _get_rta_container(max_wait=20)
            
            if not c_team or not c_rta:
                raise SessionDead("containers introuvables au démarrage")
                
            last_auth_check = time.time()

            while time.time() - start_time < MAX_RUNTIME_S:
                tick_start = time.time()
                tick_count += 1
                try:
                    if (_FORCE_REAUTH or time.time() - last_auth_check > 1800) and time.time() - last_login_ts >= 180:
                        # Un login recharge le portail et peut casser les fetchs en
                        # cours : espacé au minimum de 180 s, même si un 401 ré-arme
                        # _FORCE_REAUTH entre-temps (il sera tenté au prochain tick).
                        if await login(context):
                            last_auth_check = time.time()
                        last_login_ts = time.time()
                        _FORCE_REAUTH = False   # tenté une fois ; un nouveau 401 ré-armera
                    
                    # 🔥 Containers ré-résolus à CHAQUE tick (une frame rechargée/détachée change d'objet)
                    c_team = await _get_team_container(max_wait=8 if time.time() - last_browser_reload < 15 else 3)
                    agents = await scrape_agents(c_team) if c_team else []
                    if c_team is None or TEAM_CONTAINER is None:
                        if time.time() - last_browser_reload < 15:
                            continue          # navigation post-reload en cours : pas un échec de session
                        team_fails += 1
                        await _recover_team(team_fails)       # lève SessionDead au-delà de 3 échecs
                        continue
                    team_fails = 0
                    # 🔥 Container présent mais table absente/vide : sans ce garde-fou, le gel dure
                    # indéfiniment (pushes OK, données périmées → badge « Retard » qui monte sans fin).
                    if not agents:
                        team_empty_fails += 1
                        if team_empty_fails == 8:
                            log.warning("[TEAM] scrape vide x%d — reload iframe", team_empty_fails)
                            try: await _auto_reload_team_iframe()
                            except Exception as re_err: log.warning("reload Team (vide) KO: %s", str(re_err)[:80])
                        elif team_empty_fails == 30:
                            log.warning("[TEAM] scrape vide x%d — reload page complet", team_empty_fails)
                            await refresh_team_dashboard(rid="empty", hard=True)
                        elif team_empty_fails and team_empty_fails % 120 == 0:
                            log.warning("[TEAM] scrape vide depuis %d ticks — données gelées", team_empty_fails)
                    else:
                        team_empty_fails = 0
                    c_rta = await _get_rta_container(max_wait=3)
                    rta = await scrape_rta(c_rta) if c_rta else {"queues": [], "globals": {}}

                    # 🔥 Commandes du dashboard en ligne (skills, réglages) + réglages distants
                    had_cmd = False; had_flash = False
                    if WS_WAKE.is_set() or time.time() - last_pull_time >= PULL_INTERVAL:
                        WS_WAKE.clear()
                        last_pull_time = time.time()
                        pulled = await pull_from_worker()
                        had_cmd, had_flash = await process_commands(pulled or {})
                    if had_cmd:
                        c_team = await _get_team_container(max_wait=5) or c_team
                        agents = await scrape_agents(c_team)   # re-scrape post-commande (skills confirmés)

                    # 🔥 On n'écrase JAMAIS avec du vide : on garde les dernières bonnes données
                    if agents:
                        _merge_frozen_skills(agents)           # protège les skills tout juste modifiés
                        _apply_skills_override(agents)         # 🔥 ré-applique les skills confirmés jusqu'à synchro DOM
                        _attach_interactions(agents)           # sinon "En traitement" et Alertes sont vides au push
                        # Présence exacte (API bulk, source Vonage) : état textuel + catégorie.
                        # Jamais bloquant : un échec garde l'état scrapé (parse corrigé).
                        try:
                            p_uuids = [a.get("uuid") for a in agents if a.get("uuid")]
                            p_live = await fetch_presence_live(c_team, p_uuids) if (c_team and p_uuids) else {}
                            for a in agents:
                                lp = p_live.get(a.get("uuid") or "")
                                if lp:
                                    if lp.get("description"): a["presenceState"] = lp["description"]
                                    if lp.get("updated"): a["presenceUpdated"] = lp["updated"]
                                    a["presenceCategory"] = lp.get("categoryType") or ""
                                    # Un agent parti depuis des mois n'a qu'une durée dans la
                                    # cellule état (« 1mo 3w ») : la présence API fait foi.
                                    if a.get("presenceCategory") == "LoggedOut" and (not a.get("agentState") or a.get("agentState") == "Unknown"):
                                        a["agentState"] = "Logged Out"
                            p_defs = await fetch_presence_defs(c_team)
                            if p_defs: STATE["presence_defs"] = [d for d in p_defs if d.get("selectable")]
                        except Exception as p_err:
                            log.warning("[PRESENCE] enrich KO: %s", str(p_err)[:80])
                        STATE["agents"] = agents
                        STATE["last_agent_scrape"] = time.time()
                    if rta.get("queues") or rta.get("globals"):
                        STATE["queues"] = rta["queues"]
                        STATE["globals"] = rta["globals"]
                        _mail_hist_sample(rta["globals"].get("Case-SF"))
                        STATE["last_queue_scrape"] = time.time()
                        rta_fail = 0
                    else:
                        rta_fail += 1
                        if rta_fail >= 3:
                            log.warning("♻️ RTA vide %d ticks de suite — reload de la page RTA", rta_fail)
                            rta_fail = 0
                            try:
                                RTA_CONTAINER = None
                                if RTA_PAGE_REF:
                                    await RTA_PAGE_REF[0].reload(timeout=60000, wait_until="domcontentloaded")
                            except Exception as re_err:
                                log.warning("reload RTA KO: %s", str(re_err)[:80])
                            try:
                                c_rta = await _get_rta_container(max_wait=8)  # 🔥 réacquisition fraîche
                            except Exception as acq_err:
                                log.warning("réacquisition container RTA KO: %r", acq_err)
                    
                    # 🔥 Push partiel ultra-rapide (~1/s) : agents + frais de scrape seulement.
                    # Le badge « Live » mesure le SCRAPE — il ne doit jamais attendre perf/timelines.
                    if time.time() - last_quick_push >= 1.0:
                        last_quick_push = time.time()
                        asyncio.create_task(_quick_push_tick())

                    # 🔥 Canal dédié Timelines : chaque nouvelle version produite par un
                    # fetch part vers le DO dans la seconde (mais JAMAIS dans le push
                    # WebSocket — le dashboard la fetch à la demande).
                    tls_now = _TL_CACHE.get("data")
                    if tls_now and tls_now is not _TL_PUSHED["data"]:
                        _TL_PUSHED["data"] = tls_now
                        asyncio.create_task(push_timelines_to_worker(tls_now))

                    # 🔥 Fetch Timelines back-to-back quand un dashboard affiche un onglet
                    # qui en dépend (drapeau tl_needed renvoyé par /push) : une fetch Vonage
                    # prend 10-20 s physiques, on enchaîne dès que la précédente finit
                    # (+2 s de souffle) — c'est le maximum possible. Personne ne regarde →
                    # cadence 20 s. Un fetch échoué → backoff 10 s, version complète conservée.
                    tl_gap = 0.0 if (_TL_NEED["flag"] and time.time() - _TL_NEED["ts"] < 15) else _TL_TTL
                    if time.time() - _HEAVY_LAST["tl"] >= tl_gap and time.time() >= _TL_BACKOFF["until"]:
                        _HEAVY_LAST["tl"] = time.time()
                        _spawn_bg("timelines", fetch_timelines, c_team, True)

                    FLASH_QS.update_from_queues(STATE["queues"])
                    _spawn_bg("dmt", FLASH_QS.refresh_dmt_from_api, c_team)

                    if time.time() - last_planning_time >= PLANNING_INTERVAL:
                        last_planning_time = time.time()
                        _spawn_bg("planning", push_planning_to_worker)

                    if tick_count % 3 == 1 or (INTERACTIONS_TS and time.time() - INTERACTIONS_TS > 20):
                        _spawn_bg("interactions", refresh_interactions, c_team)
                    _attach_interactions(STATE["agents"])

                    if time.time() - _HEAVY_LAST["auto"] >= 5.0:
                        _HEAVY_LAST["auto"] = time.time()
                        _spawn_bg("auto", _automation_tick, c_team)
                        
                    if (time.time() - last_push_time >= PUSH_INTERVAL) or had_cmd or had_flash:
                        # 🔥 Perf : calculs lourds en tâche de fond (les timelines sont
                        # gérées à part, plus haut, sur leur canal dédié).
                        if time.time() - _HEAVY_LAST["perf"] >= _PERF_TTL:
                            _HEAVY_LAST["perf"] = time.time()
                            _spawn_bg("perf", fetch_agent_perf, c_team)
                        perf = _PERF_CACHE.get("data") or None
                        try: al = await fetch_alerts(STATE["agents"])
                        except Exception as e:
                            log.error(f"❌ alerts: {str(e)[:80]}"); al = None
                        prev_capa = {
                            "previsions": FLASH_QS.previsions,
                            "capacitaire": FLASH_QS.capacitaire,
                            "daily_totals": FLASH_QS._get_daily_prev(),
                            "competencies": FLASH_QS.competencies,
                            "creneaux_count": FLASH_QS.creneaux_count,
                            "creneaux_labels": [
                                f"{FLASH_QS.creneau_start_paris(i).strftime('%Hh')} - "
                                f"{(FLASH_QS.creneau_start_paris(i) + timedelta(minutes=FLASH_QS.creneau_minutes)).strftime('%Hh')}"
                                for i in range(FLASH_QS.creneaux_count)
                            ],
                        }
                        push_data = {
                            "agents": STATE["agents"],
                            "queues": STATE["queues"],
                            "globals": STATE["globals"],
                            "mail_hist": _mail_hist_raw_payload(),
                            "mail_manual": _mail_manual_payload(),
                            "connected": True,
                            "mode": "cloud",
                            "instance_id": INSTANCE_ID,
                            "competency_skills": COMPETENCIES,
                            "all_skills": sorted(set(list((API_CACHE.get("skills") or {}).keys()) + [s for v in COMPETENCIES.values() for s in v])),
                            "presence_defs": STATE.get("presence_defs") or [],
                            "presence_defs_debug": STATE.get("presence_defs_debug"),
                            "server_ts": time.time(),
                            "last_agent_scrape": STATE["last_agent_scrape"],
                            "last_queue_scrape": STATE["last_queue_scrape"],
                            "agent_perf": perf,
                            "alerts": al,
                            "automation": _auto_status(),
                            "flash_qs": FLASH_QS.get_state(),
                            "flash_prev_capa": prev_capa,
                            "flash_prev_all": {
                                "daily_previsions": FLASH_QS.prev.get("daily_previsions", {}),
                                "weight_matrix": FLASH_QS.prev.get("weight_matrix", {}),
                                "capacitaire_slots": FLASH_QS.prev.get("capacitaire_slots", []),
                                "start_hour_paris": FLASH_QS.start_hour_paris,
                                "start_minute_paris": FLASH_QS.start_minute_paris,
                                "creneaux_count": FLASH_QS.creneaux_count,
                                "creneau_minutes": FLASH_QS.creneau_minutes,
                                "competencies": FLASH_QS.competencies,
                            },
                            "flash_qs_internal": {
                                "date": FLASH_QS._today_paris(),
                                "saved_at": FLASH_QS._now_paris().isoformat(),
                                "last_snap_cre_idx": FLASH_QS.last_snap_cre_idx,
                                "current_cumuls": FLASH_QS.current_cumuls,
                                "snapshots": FLASH_QS.snapshots,
                                "manual": FLASH_QS.manual,
                                "reset_token": _FLASH_RESET_TOKEN or None
                            }
                        }
                        full_resp = await push_to_worker(push_data)
                        _note_tl_need(full_resp)
                        if full_resp:
                            last_push_time = time.time()
                            log.info(f"✅ Push Hub réussi (Tick #{tick_count})")
                            if time.time() - last_archive_time >= ARCHIVE_INTERVAL:
                                last_archive_time = time.time()
                                _spawn_bg("archive", archive_past_days, c_team)
                                _spawn_bg("dayarch", archive_today_snapshots)

                    # 🔥 Reload auto de l'iframe Team (soft uniquement) : les skills modifiées
                    # par d'autres utilisateurs apparaissent sans attendre une action locale.
                    # En fin de tick et seulement si le scrape est sain — sinon la récupération
                    # prime et on ne martèle pas le portail de navigations.
                    if agents and time.time() - last_browser_reload >= BROWSER_RELOAD_INTERVAL:
                        last_browser_reload = time.time()
                        try: await _auto_reload_team_iframe()
                        except Exception as re_err: log.warning("reload auto Team KO: %s", str(re_err)[:80])
                except SessionDead:
                    raise
                except Exception as e:
                    log.error(f"❌ Tick #{tick_count} erreur: {str(e)[:100]}")
                
                await asyncio.sleep(max(0, TICK_INTERVAL - (time.time() - tick_start)))
                
    finally:
        try: await push_to_worker({"connected": False, "last_agent_scrape": time.time()})
        except: pass


async def cmd_ws_loop():
    """WebSocket StateHub : réveil instantané quand une commande/op arrive (dashboard).
    Reconnexion auto avec backoff ; le pull périodique (PULL_INTERVAL) reste le filet de secours."""
    ws_url = WORKER_URL.replace("http://", "ws://").replace("https://", "wss://").rstrip("/") + "/state/ws?role=collector"
    backoff = 2.0
    while True:
        try:
            import websockets
        except ImportError:
            log.warning("[CMD-WS] lib websockets absente — pull périodique uniquement")
            return
        try:
            async with websockets.connect(ws_url, additional_headers={"X-API-Key": PUSH_KEY},
                                          open_timeout=10, ping_interval=20, ping_timeout=20) as ws:
                log.info("[CMD-WS] ✅ connecté — commandes en réveil instantané")
                backoff = 2.0
                async for _msg in ws:
                    WS_WAKE.set()
        except asyncio.CancelledError:
            return
        except Exception as e:
            log.warning("[CMD-WS] KO (%s) — reconnexion dans %.0fs", str(e)[:80], backoff)
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 2)

async def main():
    """Boucle externe : si la frame est irrécupérable, on ferme tout et on repart du login."""
    global MAX_RUNTIME_S
    force = "--force" in sys.argv or os.environ.get("COLLECT_FORCE") == "1"
    ws, we = _collect_window_paris()
    n = datetime.now(PARIS_TZ)
    if ws <= n < we:
        MAX_RUNTIME_S = max(60, min(MAX_RUNTIME_S, int((we - n).total_seconds())))
        log.info("⏰ Fenêtre de collecte %s → %s Paris — arrêt automatique dans %d min",
                 ws.strftime("%H:%M"), we.strftime("%H:%M"), MAX_RUNTIME_S // 60)
    elif force:
        log.info("⏰ Hors fenêtre %s (il est %s) — démarrage manuel forcé, arrêt après %d min",
                 COLLECT_WINDOW_PARIS, n.strftime("%H:%M"), MAX_RUNTIME_S // 60)
    else:
        log.info("⏰ Hors fenêtre de collecte %s Paris (il est %s) — collector arrêté (démarrez avec --force pour ignorer)",
                 COLLECT_WINDOW_PARIS, n.strftime("%H:%M"))
        return
    start_time = time.time(); restarts = 0
    ws_task = asyncio.create_task(cmd_ws_loop())
    asyncio.create_task(_backfill_mail_hist_retry())
    while time.time() - start_time < MAX_RUNTIME_S:
        try:
            await run_session(start_time, restore=(restarts == 0))
            return                                    # fin normale (MAX_RUNTIME_S atteint)
        except SessionDead as e:
            restarts += 1
            log.error("♻️ Session morte (%s) — redémarrage complet depuis le login (%d/%d)", e, restarts, MAX_SESSION_RESTARTS)
            if restarts > MAX_SESSION_RESTARTS:
                log.error("❌ Trop de redémarrages, abandon"); sys.exit(1)
            await asyncio.sleep(5)

if __name__ == "__main__":
    asyncio.run(main())
