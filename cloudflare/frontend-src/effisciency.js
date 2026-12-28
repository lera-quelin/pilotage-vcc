/* ═══════════════════════════════════════════════════════════════════════════
   ONGLET « Analyse effisciency » — Precision Ops Widescreen
   7 taux WFM + KPIs de contexte, calculés à 100 % serveur :
   GET /api/effisciency/compute?date=YYYY-MM-DD&days=N
   - Aucun localStorage, aucun fallback local : en attendant le serveur → overlay,
     en cas d'erreur → message d'erreur distinct (jamais confondu avec « vide »).
   - Graphiques ApexCharts (chargé à la demande depuis le CDN ; les KPIs et le
     tableau détaillé restent entièrement utilisables si le CDN est indisponible).
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  "use strict";

  /* ── Constantes métier ── */
  const C = {
    primary: "#3B82F6", green: "#10B981", amber: "#F59E0B", red: "#EF4444",
    violet: "#8B5CF6", cyan: "#0EA5E9", indigo: "#6366F1", orange: "#F97316",
    slate: "#64748B", ink: "#0F172A"
  };
  const TARGETS = { occupation: 0.85, efficiency: 0.80, pauseCafe: 0.06, retraitAutre: 0.06, retraitGlobal: 0.12, absenteisme: 0.05, dmtSec: 600, acwPct: 0.30 };
  const KPI_META = [
    { key: "occupation", label: "Occupation", color: C.primary, cls: "eff-v-blue", icon: "M3 3v18h18" },
    { key: "efficiency", label: "Efficiency", color: C.green, cls: "eff-v-green", icon: "M9 11l3 3L22 4" },
    { key: "conge", label: "Congé", color: C.cyan, cls: "eff-v-cyan", icon: "M8 2v4M16 2v4M3 10h18" },
    { key: "pauseCafe", label: "Pause café", color: C.amber, cls: "eff-v-amber", icon: "M18 8h1a4 4 0 010 8h-1M2 8h16v9a4 4 0 01-4 4H6a4 4 0 01-4-4V8z" },
    { key: "retraitAutre", label: "Retrait autre", color: C.violet, cls: "eff-v-violet", icon: "M12 8v4l3 3" },
    { key: "retraitGlobal", label: "Retrait global", color: C.indigo, cls: "eff-v-indigo", icon: "M4 4v16M4 12h16" },
    { key: "absenteisme", label: "Absentéisme", color: C.red, cls: "eff-v-red", icon: "M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" }
  ];
  const CONTEXT_META = [
    { key: "adherence", label: "Adhérence planning", fmt: "pct", color: C.green, cls: "eff-v-green" },
    { key: "ready", label: "Taux Ready / Disponibilité", fmt: "pct", color: C.cyan, cls: "eff-v-cyan" },
    { key: "dmt", label: "DMT moyenne", fmt: "dur", color: C.primary, cls: "eff-v-blue" },
    { key: "acw", label: "ACW moyenne", color: C.violet, cls: "eff-v-violet" }
  ];
  const DIAG_ORDER = [
    "Performant", "Standard", "Sous-utilisé / Ready élevé", "DMT / ACW élevé",
    "Retraits à auditer", "Absences à auditer", "Absent", "Données insuffisantes"
  ];
  const COMP_PALETTE = {
    HYPER: "#10B981", AFR: "#F97316", DRIVE: "#EF4444", SAV: "#8B5CF6",
    BCN: "#06B6D4", MAIL: "#0EA5E9", AUTRE: "#64748B"
  };

  const S = {
    inited: false, loading: false, period: "today", date: null, days: 1,
    search: "", sortKey: "efficiency", sortDir: -1, selAgent: null, diagFilter: null,
    data: null, charts: {}, apexOk: null, sub: "global", cSort: { key: "totP", dir: -1 }
  };

  /* ── Helpers ── */
  const $ = (sel) => document.querySelector(sel);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pctTxt = (v) => (v == null || !isFinite(v)) ? "—" : (v * 100).toFixed(1).replace(".", ",") + " %";
  const ptsTxt = (v) => { const s = (Math.abs(v) * 100).toFixed(1).replace(".", ","); return (v >= 0 ? "+" : "−") + s + " pts"; };
  const fmtDur = (ms) => {
    if (ms == null || !isFinite(ms) || ms < 0) return "-";
    const s = Math.round(ms / 1000), p = (n) => String(n).padStart(2, "0");
    return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  };
  const todayISO = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
  const addDays = (iso, n) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n)).toISOString().slice(0, 10);
  const mondayOf = (iso) => { const d = new Date(iso + "T00:00:00Z"); const wd = (d.getUTCDay() + 6) % 7; return addDays(iso, -wd); };
  const frDate = (iso) => { try { return new Date(iso + "T12:00:00Z").toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" }); } catch (e) { return iso; } };

  /* Agrégat d'une période : sommes brutes + recalcul des 7 taux (même formule serveur) */
  function aggregate(series) {
    const ok = series.filter(d => d && d.global && !d.error);
    const rows = ok.flatMap(d => d.rows || []);
    const g = ok.map(d => d.global);
    const sum = (k) => g.reduce((a, x) => a + (x[k] || 0), 0);
    const sumQ = (k) => { const m = {}; for (const d of ok) for (const r of (d.rows || [])) for (const [q, n] of Object.entries(r[k] || {})) m[q] = (m[q] || 0) + n; return m; };
    const sumQMs = (k) => { const m = {}; for (const d of ok) for (const r of (d.rows || [])) for (const [q, ms] of Object.entries(r[k] || {})) m[q] = (m[q] || 0) + (ms || 0); return m; };
    const pc = (num, den) => (den > 0 ? num / den : null);
    const qTalk = sumQMs("qTalkMs"), qWrap = sumQMs("qWrapMs");
    const inTalkMs = Object.values(qTalk).reduce((a, x) => a + x, 0);
    const inWrapMs = Object.values(qWrap).reduce((a, x) => a + x, 0);
    const traites = sumQ("traitesPhone"), traitesM = sumQ("traitesMail");
    const nTraites = Object.values(traites).reduce((a, x) => a + x, 0) + Object.values(traitesM).reduce((a, x) => a + x, 0);
    return {
      dates: ok.map(d => d.date), rowsCount: rows.length,
      agents: sum("agents"), absents: sum("absents"),
      plannedMs: sum("plannedMs"), congeMs: sum("congeMs"), logNetMs: sum("logNetMs"), prodDispoMs: sum("prodDispoMs"), traitementMs: sum("traitementMs"),
      cafeMs: sum("cafeMs"), reunionMs: sum("reunionMs"), briefMs: sum("briefMs"), coachingMs: sum("coachingMs"), panneMs: sum("panneMs"), autresMs: sum("autresMs"), formationMs: sum("formationMs"), lunchMs: sum("lunchMs"), logoutMs: sum("logoutMs"), readyMs: sum("readyMs"),
      lunchOverMs: sum("lunchOverMs"), retardMs: sum("retardMs"), earlyMs: sum("earlyMs"), absMs: sum("absMs"),
      adherencePct: (() => {
        let due = 0, present = 0;
        for (const d of ok) for (const r of (d.rows || [])) {
          if (!["ONTIME", "LATE", "MISSING", "EARLYOUT"].includes(r.connK)) continue;
          due++; if (r.connK !== "MISSING") present++;
        }
        return due > 0 ? present / due : null;
      })(),
      dueShifts: (() => { let n = 0; for (const d of ok) for (const r of (d.rows || [])) if (["ONTIME", "LATE", "MISSING", "EARLYOUT"].includes(r.connK)) n++; return n; })(),
      missingShifts: (() => { let n = 0; for (const d of ok) for (const r of (d.rows || [])) if (r.connK === "MISSING") n++; return n; })(),
      dmtSec: nTraites > 0 ? Math.round((inTalkMs + inWrapMs) / 1000 / nTraites) : null,
      acwSec: nTraites > 0 ? Math.round(inWrapMs / 1000 / nTraites) : null,
      acwPct: (inTalkMs + inWrapMs) > 0 ? inWrapMs / (inTalkMs + inWrapMs) : null,
      nTraites,
      taux: {
        occupation: pc(sum("traitementMs"), sum("logNetMs")),
        efficiency: pc(sum("traitementMs"), sum("prodDispoMs")),
        conge: pc(sum("congeMs"), sum("plannedMs")),
        pauseCafe: pc(sum("cafeMs"), sum("logNetMs")),
        retraitAutre: pc(sum("reunionMs") + sum("coachingMs") + sum("briefMs"), sum("logNetMs")),
        retraitGlobal: pc(sum("reunionMs") + sum("coachingMs") + sum("briefMs") + sum("cafeMs"), sum("logNetMs")),
        absenteisme: pc(sum("absMs"), sum("plannedMs"))
      },
      traitesPhone: traites,
      traitesMail: traitesM,
      qTalkMs: qTalk,
      qWrapMs: qWrap
    };
  }
  const readyPctOf = (r) => (r.logNetMs > 0 ? r.readyMs / r.logNetMs : null);
  const inTalkOf = (r) => Object.values(r.qTalkMs || {}).reduce((a, x) => a + (x || 0), 0);
  const inWrapOf = (r) => Object.values(r.qWrapMs || {}).reduce((a, x) => a + (x || 0), 0);
  const acwSecOf = (r) => (r.nConnected > 0 ? Math.round(inWrapOf(r) / 1000 / r.nConnected) : null);
  const acwTxt = (sec) => (sec == null ? "" : `${sec}s`);
  const acwFull = (sec) => (sec == null ? "" : `${sec}s (${fmtDur(sec * 1000)})`);

  function diagnosticOf(r) {
    if (r.absent) return { label: "Absent", color: C.red };
    const t = r.taux || {};
    if (t.absenteisme != null && t.absenteisme >= 0.08) return { label: "Absences à auditer", color: C.red };
    if (t.retraitGlobal != null && t.retraitGlobal >= 0.20) return { label: "Retraits à auditer", color: C.amber };
    if (t.efficiency == null || r.logNetMs <= 0) return { label: "Données insuffisantes", color: C.slate };
    const inTalk = inTalkOf(r), inWrap = inWrapOf(r);
    const dmt = r.nConnected > 0 ? Math.round((inTalk + inWrap) / 1000 / r.nConnected) : null;
    const acw = (inTalk + inWrap) > 0 ? inWrap / (inTalk + inWrap) : null;
    if ((dmt != null && dmt >= 900) || (acw != null && acw >= 0.35)) return { label: "DMT / ACW élevé", color: C.violet };
    const rp = readyPctOf(r);
    if (rp != null && rp >= 0.40 && t.efficiency < 0.70) return { label: "Sous-utilisé / Ready élevé", color: C.cyan };
    if (t.efficiency >= TARGETS.efficiency) return { label: "Performant", color: C.green };
    return { label: "Standard", color: C.slate };
  }

  /* ── Chargement ApexCharts (CDN, à la demande) ── */
  function loadApex() {
    if (S.apexOk === true) return Promise.resolve(true);
    if (S.apexOk === false) return Promise.resolve(false);
    return new Promise((res) => {
      if (window.ApexCharts) { S.apexOk = true; return res(true); }
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/apexcharts@3.54.1/dist/apexcharts.min.js";
      s.onload = () => { S.apexOk = true; res(true); };
      s.onerror = () => { S.apexOk = false; res(false); };
      document.head.appendChild(s);
    });
  }

  /* ── CSS scopé Precision Ops Widescreen (.eff-*) ── */
  function injectCss() {
    if (document.getElementById("eff-css")) return;
    const st = document.createElement("style");
    st.id = "eff-css";
    st.textContent = `
.eff-root { display:flex; flex-direction:column; gap:8px; font-family:"Plus Jakarta Sans",system-ui,sans-serif; color:var(--text); min-height:360px; position:relative; }
.eff-root, .eff-root * { box-sizing:border-box; }
.eff-mono { font-variant-numeric:tabular-nums; font-family:"JetBrains Mono",ui-monospace,monospace; }
.eff-num { font-variant-numeric:tabular-nums; font-family:"JetBrains Mono",ui-monospace,monospace; }

/* Command Toolbar */
.eff-topbar { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:7px 10px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.eff-title-blk { display:flex; align-items:baseline; gap:8px; margin-right:2px; white-space:nowrap; min-width:0; }
.eff-title { font-size:12.5px; font-weight:700; color:var(--text); letter-spacing:-0.01em; margin:0; }
.eff-sub { font-size:10px; font-weight:500; color:var(--muted2); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.eff-spacer { flex:1 1 auto; min-width:4px; }
.eff-ctrl-grp { display:inline-flex; align-items:center; gap:3px; background:var(--soft); border:1px solid var(--border); border-radius:7px; padding:2px; flex-shrink:0; }
.eff-ctrl-grp .eff-inp { border:none; background:transparent; height:22px; padding:0 6px; font-size:11px; }
.eff-inp { height:28px; border:1px solid var(--border); border-radius:6px; padding:0 8px; font-size:11px; font-weight:500; background:var(--soft); color:var(--text); font-variant-numeric:tabular-nums; outline:none; transition:border-color 140ms ease,box-shadow 140ms ease; }
.eff-inp::placeholder { color:var(--faint); }
.eff-inp:focus { border-color:var(--accent); box-shadow:0 0 0 2px var(--accent-soft); }
.eff-search { min-width:160px; max-width:220px; }
.eff-btn { height:28px; padding:0 9px; border-radius:6px; border:1px solid var(--border); background:var(--soft); color:var(--text-2); font-size:10.5px; font-weight:600; cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:4px; transition:background 130ms ease,border-color 130ms ease,color 130ms ease; }
.eff-btn:hover { background:var(--soft2); border-color:var(--border-strong); color:var(--text); }
.eff-btn-clear { background:var(--accent-soft); border-color:color-mix(in srgb,var(--accent) 40%,var(--border)); color:var(--accent); }
html[data-theme="dark"] .eff-btn-clear { color:#2dd4bf; }
.eff-status { font-size:10px; font-weight:600; color:var(--muted2); display:inline-flex; align-items:center; gap:5px; white-space:nowrap; padding:0 3px; font-family:"JetBrains Mono",ui-monospace,monospace; }
.eff-status.ok { color:var(--ok-tx); }
.eff-status.err { color:var(--err-tx); }
.eff-dot { width:6px; height:6px; border-radius:50%; background:currentColor; display:inline-block; flex:0 0 auto; }

/* Banners */
.eff-banner { border-radius:8px; padding:8px 12px; font-size:11px; font-weight:600; }
.eff-banner.err { background:var(--err-bg); border:1px solid var(--err-bd); color:var(--err-tx); }
.eff-banner.empty { background:var(--warn-bg); border:1px solid var(--warn-bd); color:var(--warn-tx); }

/* Sub-Tabs Bar */
.eff-subtabs { background:var(--card); border:1px solid var(--border); border-radius:9px; padding:4px 6px; display:flex; align-items:center; gap:4px; overflow-x:auto; scrollbar-width:thin; }
.eff-subtab { appearance:none; border:none; background:transparent; font:inherit; font-size:11px; font-weight:600; color:var(--muted); padding:5px 10px; border-radius:6px; cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:6px; transition:background 130ms ease,color 130ms ease; }
.eff-subtab:hover { background:var(--soft2); color:var(--text); }
.eff-subtab.on { background:var(--accent-soft); color:var(--accent); font-weight:700; }
html[data-theme="dark"] .eff-subtab.on { color:#2dd4bf; }
.eff-tab-n { font-size:9.5px; font-weight:700; font-family:"JetBrains Mono",ui-monospace,monospace; font-variant-numeric:tabular-nums; color:var(--faint); }
.eff-subtab.on .eff-tab-n { color:inherit; opacity:.88; }

/* KPI Strips */
.eff-kpis { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:7px; }
.eff-ctx { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:7px; }
.eff-ccards { display:grid; grid-template-columns:repeat(auto-fill,minmax(160px,1fr)); gap:7px; }
.eff-kpi { background:radial-gradient(125% 95% at 100% 0%,color-mix(in srgb,var(--kc,transparent) var(--wash-strength,8%),transparent) 0%,transparent 62%),var(--glass-sheen,none),var(--card); border:1px solid var(--border); border-radius:10px; padding:9px 11px; display:flex; flex-direction:column; gap:2.5px; box-shadow:var(--elev-card,none); min-width:0; transition:border-color 160ms ease,box-shadow 160ms ease; }
.eff-kpi:hover { border-color:var(--border-strong); box-shadow:var(--elev-card-hover,none); }
.eff-kpi-t { font-size:9.5px; font-weight:600; color:var(--muted2); display:flex; align-items:center; gap:5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.eff-kpi-t svg { width:11px; height:11px; flex:0 0 auto; }
.eff-kpi-v { font-size:17px; font-weight:700; line-height:1.15; color:var(--kc,var(--text)); font-family:"JetBrains Mono",ui-monospace,monospace; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.eff-v-blue { color:#2563EB; }
.eff-v-green { color:#059669; }
.eff-v-cyan { color:#0284C7; }
.eff-v-amber { color:#D97706; }
.eff-v-violet { color:#7C3AED; }
.eff-v-indigo { color:#4F46E5; }
.eff-v-red { color:#DC2626; }
.eff-v-na { color:var(--faint); }
html[data-theme="dark"] .eff-v-blue { color:#60A5FA; }
html[data-theme="dark"] .eff-v-green { color:#34D399; }
html[data-theme="dark"] .eff-v-cyan { color:#38BDF8; }
html[data-theme="dark"] .eff-v-amber { color:#FBBF24; }
html[data-theme="dark"] .eff-v-violet { color:#A78BFA; }
html[data-theme="dark"] .eff-v-indigo { color:#818CF8; }
html[data-theme="dark"] .eff-v-red { color:#F87171; }
.eff-kpi-s { font-size:9.5px; color:var(--faint); font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.eff-delta { font-size:9.5px; font-weight:700; font-family:"JetBrains Mono",ui-monospace,monospace; font-variant-numeric:tabular-nums; margin-top:1px; }
.eff-delta.ok { color:var(--ok-tx); }
.eff-delta.err { color:var(--err-tx); }
.eff-ctx .eff-kpi-v { font-size:15px; }

/* Interactive Diagnostic Strip */
.eff-diagbar { background:var(--card); border:1px solid var(--border); border-radius:9px; padding:6px 10px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.eff-diagbar-lbl { font-size:10px; font-weight:700; color:var(--muted2); text-transform:uppercase; letter-spacing:.03em; margin-right:4px; white-space:nowrap; }
.eff-dchip { appearance:none; background:var(--soft); border:1px solid var(--border); color:var(--text-2); border-radius:6px; padding:3px 8px; font-size:10px; font-weight:600; cursor:pointer; display:inline-flex; align-items:center; gap:5px; white-space:nowrap; transition:border-color 130ms ease,background 130ms ease; }
.eff-dchip:hover { background:var(--soft2); border-color:var(--border-strong); color:var(--text); }
.eff-dchip.on { border-color:var(--dc,var(--accent)); background:color-mix(in srgb,var(--dc,var(--accent)) 12%,var(--card)); color:var(--text); font-weight:700; }
.eff-dchip i { width:6px; height:6px; border-radius:50%; background:var(--dc,var(--faint)); display:inline-block; }
.eff-dchip b { font-family:"JetBrains Mono",ui-monospace,monospace; font-variant-numeric:tabular-nums; color:var(--muted); font-size:9.5px; }
.eff-dchip.on b { color:var(--text); }

/* 12-Col Widescreen Panels */
.eff-view { display:flex; flex-direction:column; gap:8px; }
.eff-grid { display:grid; grid-template-columns:repeat(12,minmax(0,1fr)); gap:8px; align-items:stretch; }
.eff-s12 { grid-column:span 12; }
.eff-s6 { grid-column:span 6; }
.eff-s4 { grid-column:span 4; }
.eff-panel { background:var(--card); border:1px solid var(--border); border-radius:9px; padding:9px 11px; display:flex; flex-direction:column; min-width:0; }
.eff-p-head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; margin-bottom:4px; flex-wrap:wrap; }
.eff-panel h3 { font-size:11px; font-weight:700; color:var(--text); margin:0; white-space:nowrap; }
.eff-panel .hint { font-size:9.5px; color:var(--faint); font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.eff-chart { width:100%; min-height:200px; flex:1 1 auto; }
.eff-chart .apexcharts-canvas { width:100% !important; margin:0 auto; }
.eff-chart .apexcharts-legend-marker { width:8px !important; height:8px !important; border-radius:2px !important; flex:none; }
.eff-chart .apexcharts-legend-marker svg, .eff-chart .apexcharts-legend-marker rect { display:block; width:100%; height:100%; }
.eff-grp-ttl { font-size:10px; font-weight:700; color:var(--muted2); text-transform:uppercase; letter-spacing:.03em; margin:0 0 6px; }

/* Compact Sticky-Header Data Table */
.eff-tbl-card { background:var(--card); border:1px solid var(--border); border-radius:9px; padding:9px 11px; display:flex; flex-direction:column; gap:7px; min-width:0; }
.eff-tbl-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.eff-tbl-head-l { display:flex; align-items:baseline; gap:10px; flex-wrap:wrap; }
.eff-tbl-head h3 { font-size:11px; font-weight:700; margin:0; color:var(--text); }
.eff-link { font-size:10px; color:var(--accent); text-decoration:none; font-weight:600; white-space:nowrap; }
html[data-theme="dark"] .eff-link { color:#2dd4bf; }
.eff-link:hover { text-decoration:underline; }
.eff-tbl-cnt { font-size:10px; font-weight:700; color:var(--muted); font-family:"JetBrains Mono",ui-monospace,monospace; font-variant-numeric:tabular-nums; }
.eff-tbl-wrap { overflow:auto; max-height:460px; border:1px solid var(--border); border-radius:7px; background:var(--card); }
.eff-tbl-wrap.tall { max-height:66vh; }
.eff-table { width:100%; border-collapse:separate; border-spacing:0; font-size:10.5px; color:var(--text-2); font-variant-numeric:tabular-nums; }
.eff-table thead th { position:sticky; top:0; z-index:3; background:var(--soft); font-size:9.5px; font-weight:700; text-transform:uppercase; letter-spacing:.025em; color:var(--muted); text-align:right; padding:5.5px 7px; border-bottom:1px solid var(--border); cursor:pointer; user-select:none; white-space:nowrap; transition:color 120ms ease,background 120ms ease; }
.eff-table thead th:hover { color:var(--text); background:var(--soft2); }
.eff-table thead th.eff-sort-on { color:var(--accent); }
html[data-theme="dark"] .eff-table thead th.eff-sort-on { color:#2dd4bf; }
.eff-table thead th:first-child { text-align:left; position:sticky; left:0; z-index:5; border-right:1px solid var(--border); }
.eff-table tbody td { padding:4.5px 7px; border-bottom:1px solid var(--border-soft); text-align:right; white-space:nowrap; font-family:"JetBrains Mono",ui-monospace,monospace; font-size:10.5px; }
.eff-table tbody td:first-child { text-align:left; font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-weight:600; color:var(--text); position:sticky; left:0; z-index:1; background:var(--card); border-right:1px solid var(--border-soft); }
.eff-table tbody td.eff-q { font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-size:10px; color:var(--muted); text-align:left; }
.eff-table tbody tr { cursor:pointer; }
.eff-table tbody tr:hover td { background:var(--row-hover); }
.eff-table tbody tr:hover td:first-child { background:color-mix(in srgb,var(--accent) 6%,var(--card)); }
.eff-table tbody tr.eff-sel td { background:var(--accent-soft); }
.eff-table tbody tr.eff-sel td:first-child { background:color-mix(in srgb,var(--accent) 14%,var(--card)); }
.eff-table tbody tr:last-child td { border-bottom:none; }
.eff-bar { display:inline-block; vertical-align:middle; width:34px; height:4px; border-radius:99px; background:var(--chart-track,var(--soft3)); margin-left:5px; overflow:hidden; }
.eff-bar i { display:block; height:100%; border-radius:99px; }
.eff-dtag { display:inline-flex; align-items:center; gap:4px; font-family:"Plus Jakarta Sans",system-ui,sans-serif; font-size:9.5px; font-weight:700; border-radius:4px; padding:1.5px 6px; border:1px solid color-mix(in srgb,var(--dc) 38%,var(--border)); background:color-mix(in srgb,var(--dc) 12%,transparent); color:var(--dc); white-space:nowrap; }
html[data-theme="dark"] .eff-dtag { color:color-mix(in srgb,var(--dc) 82%,#ffffff); }
.eff-dtag-sm { font-size:8.5px; padding:0.5px 4.5px; margin-left:5px; vertical-align:middle; }
.eff-muted-sec { color:var(--faint); font-size:9.5px; font-weight:500; }

/* Loading Overlay */
.eff-overlay { position:absolute; inset:0; z-index:10; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; background:var(--overlay,rgba(15,23,42,.45)); backdrop-filter:blur(4px); border-radius:10px; }
.eff-overlay.hidden { display:none; }
.eff-spin { display:flex; gap:7px; }
.eff-spin i { width:9px; height:9px; border-radius:50%; background:var(--accent); animation:effb 1.1s infinite ease-in-out; }
.eff-spin i:nth-child(2) { animation-delay:.15s; background:${C.green}; }
.eff-spin i:nth-child(3) { animation-delay:.3s; background:${C.amber}; }
@keyframes effb { 0%,80%,100% { transform:scale(.6); opacity:.4; } 40% { transform:scale(1.15); opacity:1; } }
.eff-overlay .lbl { font-size:11.5px; font-weight:700; color:#fff; }

/* Responsive Breakpoints */
@media (max-width:1400px){
  .eff-kpis { grid-template-columns:repeat(4,minmax(0,1fr)); }
}
@media (max-width:1280px){
  .eff-s4, .eff-s6 { grid-column:span 12; }
  .eff-ctx { grid-template-columns:repeat(2,minmax(0,1fr)); }
}
@media (max-width:760px){
  .eff-kpis { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .eff-ctx { grid-template-columns:repeat(2,minmax(0,1fr)); }
}
@media (prefers-reduced-motion:reduce){
  .eff-btn, .eff-dchip, .eff-inp, .eff-subtab { transition:none; }
}
`;
    document.head.appendChild(st);
  }

  /* ── Squelette HTML ── */
  function skeleton() {
    const periodOpts = [
      ["today", "Aujourd'hui"], ["yesterday", "Hier"], ["d7", "7 derniers jours"],
      ["week", "Cette semaine"], ["month", "Ce mois"], ["custom", "Date précise"],
      ["range", "Personnalisé (du - au)"]
    ];
    return `
<div class="eff-topbar">
  <div class="eff-title-blk">
    <h2 class="eff-title">Analyse Effisciency</h2>
    <span class="eff-sub">7 taux WFM · adhérence · diagnostic · calculs serveur</span>
  </div>
  <div class="eff-spacer"></div>
  <div class="eff-ctrl-grp">
    <select id="eff-period" class="eff-inp" aria-label="Période">${periodOpts.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
    <span id="eff-from-wrap" class="vcc-date-nav" style="display:none"><button type="button" class="vcc-dn-btn" onclick="window.vccStepDate('eff-from',-1)" title="Jour précédent" aria-label="Début de période : jour précédent">‹</button><input id="eff-from" class="eff-inp" type="date" title="Début de période" /><button type="button" class="vcc-dn-btn" onclick="window.vccStepDate('eff-from',1)" title="Jour suivant" aria-label="Début de période : jour suivant">›</button></span>
    <span class="vcc-date-nav"><button type="button" class="vcc-dn-btn" onclick="window.vccStepDate('eff-date',-1)" title="Jour précédent" aria-label="Jour précédent">‹</button><input id="eff-date" class="eff-inp" type="date" value="${esc(S.date || todayISO())}" title="Date de fin / cible" /><button type="button" class="vcc-dn-btn" onclick="window.vccStepDate('eff-date',1)" title="Jour suivant" aria-label="Jour suivant">›</button></span>
  </div>
  <input id="eff-search" class="eff-inp eff-search" type="search" placeholder="Filtrer un agent…" autocomplete="off" />
  <button id="eff-clear-sel" type="button" class="eff-btn eff-btn-clear hidden">Réinitialiser filtre</button>
  <button id="eff-refresh" type="button" class="eff-btn">↻ Actualiser</button>
  <span id="eff-status" class="eff-status"></span>
</div>
<div id="eff-banner"></div>
<div class="eff-subtabs" role="tablist" aria-label="Vues effisciency">
  <button id="eff-sub-global" class="eff-subtab on" type="button" role="tab">Vue globale <span class="eff-tab-n" data-effcnt="global"></span></button>
  <button id="eff-sub-comp" class="eff-subtab" type="button" role="tab">Perf par compétences <span class="eff-tab-n" data-effcnt="comp"></span></button>
  <button id="eff-sub-table" class="eff-subtab" type="button" role="tab">Détail agents <span class="eff-tab-n" data-effcnt="table"></span></button>
</div>
<div id="eff-global" class="eff-view">
  <div id="eff-kpis" class="eff-kpis"></div>
  <div id="eff-ctx" class="eff-ctx"></div>
  <div id="eff-diagblock"></div>
  <div id="eff-charts-sec" class="eff-grid">
    <div class="eff-panel eff-s4" id="eff-gauges">
      <div class="eff-p-head"><h3>Jauges · global période</h3><span class="hint">Efficiency · Occupation · Absentéisme</span></div>
      <div id="eff-g" class="eff-chart"></div>
    </div>
    <div class="eff-panel eff-s4" id="eff-donutp">
      <div class="eff-p-head"><h3>Hors traitement</h3><span class="hint">Café · Réunion · Coaching · Brief · Panne · Déjeuner</span></div>
      <div id="eff-donut" class="eff-chart"></div>
    </div>
    <div class="eff-panel eff-s4" id="eff-areap">
      <div class="eff-p-head"><h3>Évolution dans le temps</h3><span class="hint">Efficiency / Occupation par jour</span></div>
      <div id="eff-area" class="eff-chart"></div>
    </div>
    <div class="eff-panel eff-s6" id="eff-barp">
      <div class="eff-p-head"><h3>Comparatif par agent</h3><span class="hint">Top 15 · Efficiency vs Occupation</span></div>
      <div id="eff-bar" class="eff-chart"></div>
    </div>
    <div class="eff-panel eff-s6" id="eff-absp">
      <div class="eff-p-head"><h3>Absentéisme &amp; Retraits</h3><span class="hint">Retards · Déjeuner · Départ anticipé · Absence</span></div>
      <div id="eff-abs" class="eff-chart"></div>
    </div>
  </div>
  <div id="eff-table-sec" class="eff-tbl-card">
    <div class="eff-tbl-head">
      <div class="eff-tbl-head-l">
        <h3>Détail par agent</h3>
        <a class="eff-link" href="#audit">Manqués agent → Audit (8)</a>
      </div>
      <span id="eff-tbl-cnt" class="eff-tbl-cnt"></span>
    </div>
    <div id="eff-table"></div>
  </div>
</div>
<div id="eff-comp" class="hidden eff-view"></div>
<div id="eff-overlay" class="eff-overlay hidden"><div class="eff-spin"><i></i><i></i><i></i></div><div class="lbl">Calcul serveur en cours…</div></div>`;
  }

  /* ── Fetch serveur ── */
  async function fetchCompute(opts) {
    const p = new URLSearchParams({ date: (opts && opts.date) || S.date, days: String((opts && opts.days) || S.days) });
    const r = await fetch(`/api/effisciency/compute?${p}`, { headers: { Accept: "application/json" } });
    let j = null;
    try { j = await r.json(); } catch (e) { /* corps non JSON */ }
    if (!r.ok || !j || j.error) {
      const err = new Error((j && j.error) || `HTTP ${r.status}`);
      err.code = (j && j.error) || "http_" + r.status;
      throw err;
    }
    return j;
  }

  const ERR_LABELS = {
    no_planning_parsed: "Base de planning indisponible (vcc_planning_parsed) - réessayez plus tard.",
    bad_date: "Date invalide.",
    http_503: "Serveur de calcul indisponible - réessayez plus tard.",
    http_404: "Aucune donnée pour cette période.",
    network: "Réseau indisponible - impossible de joindre le serveur de calcul."
  };

  function paintClearBtn() {
    const b = $("#eff-clear-sel");
    if (!b) return;
    b.classList.toggle("hidden", !S.selAgent && !S.diagFilter);
  }

  function paintTabCounts(g) {
    const sg = $('[data-effcnt="global"]');
    const st = $('[data-effcnt="table"]');
    const sc = $('[data-effcnt="comp"]');
    if (sg) sg.textContent = g ? String(g.rowsCount || 0) : "";
    if (st) st.textContent = g ? String(sortedRows().length) : "";
    if (sc && g) {
      const keys = new Set([...Object.keys(g.traitesPhone || {}), ...Object.keys(g.traitesMail || {})]);
      sc.textContent = String(keys.size);
    }
  }

  async function load() {
    if (S.loading) return;
    S.loading = true;
    const ov = $("#eff-overlay"), bn = $("#eff-banner"), st = $("#eff-status");
    if (ov) ov.classList.remove("hidden");
    if (bn) bn.innerHTML = "";
    if (st) { st.className = "eff-status"; st.textContent = "Calcul…"; }
    try {
      const j = await fetchCompute();
      S.data = j;
      await render();
      if (st) { st.className = "eff-status ok"; st.innerHTML = `<span class="eff-dot"></span>Serveur OK`; }
    } catch (e) {
      S.data = null;
      clearCharts();
      if ($("#eff-kpis")) $("#eff-kpis").innerHTML = "";
      if ($("#eff-ctx")) $("#eff-ctx").innerHTML = "";
      if ($("#eff-diagblock")) $("#eff-diagblock").innerHTML = "";
      if ($("#eff-table")) $("#eff-table").innerHTML = "";
      if ($("#eff-comp")) $("#eff-comp").innerHTML = "";
      const label = ERR_LABELS[e.code] || ERR_LABELS[e.message] || `Erreur serveur (${e.code || e.message}).`;
      if (bn) bn.innerHTML = `<div class="eff-banner err">${esc(label)}</div>`;
      if (st) { st.className = "eff-status err"; st.innerHTML = `<span class="eff-dot"></span>Erreur`; }
    } finally {
      S.loading = false;
      if (ov) ov.classList.add("hidden");
    }
  }

  /* ── Rendu complet ── */
  async function render() {
    const j = S.data;
    const bn = $("#eff-banner");
    if (!j || !Array.isArray(j.series)) return;
    const usable = j.series.filter(d => d && d.global && !d.error);
    if (!usable.length) {
      clearCharts();
      $("#eff-kpis").innerHTML = ""; $("#eff-ctx").innerHTML = ""; $("#eff-diagblock").innerHTML = ""; $("#eff-table").innerHTML = "";
      if ($("#eff-tbl-cnt")) $("#eff-tbl-cnt").textContent = "";
      const errs = j.series.filter(d => d && d.error).map(d => frDate(d.date));
      if (bn) bn.innerHTML = `<div class="eff-banner empty">Aucune donnée Timelines pour ${errs.length ? esc(errs.join(", ")) : "cette période"} — pas encore présente dans la base.</div>`;
      if (S.sub === "comp") renderCompView();
      return;
    }
    if (bn) bn.innerHTML = "";
    const g = aggregate(j.series);
    renderKpis(g);
    renderCtx(g);
    renderDiagBlock(g);
    renderTable();
    paintTabCounts(g);
    paintClearBtn();
    if (S.sub === "comp") { clearCharts(); renderCompView(); }
    else if (S.sub === "global") await renderCharts(j, g);
    else clearCharts();
  }

  /* ── Sous-onglets ── */
  function setSub(sub) {
    S.sub = sub;
    const gg = $("#eff-global"), cc = $("#eff-comp");
    const cSec = $("#eff-charts-sec"), kSec = $("#eff-kpis"), xSec = $("#eff-ctx"), dSec = $("#eff-diagblock");
    const tWrap = document.querySelector("#eff-table-sec .eff-tbl-wrap");
    const bg = $("#eff-sub-global"), bc = $("#eff-sub-comp"), bt = $("#eff-sub-table");
    [bg, bc, bt].forEach(b => { if (b) b.classList.remove("on"); });
    if (sub === "comp") {
      if (bc) bc.classList.add("on");
      if (gg) gg.classList.add("hidden");
      if (cc) cc.classList.remove("hidden");
      clearCharts();
      renderCompView();
    } else if (sub === "table") {
      if (bt) bt.classList.add("on");
      if (gg) gg.classList.remove("hidden");
      if (cc) cc.classList.add("hidden");
      if (kSec) kSec.classList.add("hidden");
      if (xSec) xSec.classList.add("hidden");
      if (cSec) cSec.classList.add("hidden");
      if (dSec) dSec.classList.remove("hidden");
      if (tWrap) tWrap.classList.add("tall");
      clearCharts();
      if (S.data) renderTable();
    } else {
      if (bg) bg.classList.add("on");
      if (gg) gg.classList.remove("hidden");
      if (cc) cc.classList.add("hidden");
      if (kSec) kSec.classList.remove("hidden");
      if (xSec) xSec.classList.remove("hidden");
      if (cSec) cSec.classList.remove("hidden");
      if (dSec) dSec.classList.remove("hidden");
      if (tWrap) tWrap.classList.remove("tall");
      if (S.data) render();
    }
  }

  /* ── Sous-onglet « Perf par compétences » ── */
  function compRowsFiltered() {
    let rows = effRowsFlat();
    if (S.search) {
      const q = S.search.toLowerCase();
      rows = rows.filter(r => String(r.name || "").toLowerCase().includes(q) || String(r.wd || "").toLowerCase().includes(q));
    }
    if (S.selAgent) rows = rows.filter(r => r.nice === S.selAgent);
    if (S.diagFilter) rows = rows.filter(r => diagnosticOf(r).label === S.diagFilter);
    return rows;
  }
  async function renderCompView() {
    const host = $("#eff-comp");
    if (!host) return;
    const j = S.data;
    const usable = j && Array.isArray(j.series) ? j.series.filter(d => d && d.global && !d.error) : [];
    if (!usable.length) { host.innerHTML = `<div class="eff-banner empty">Aucune donnée pour cette période.</div>`; return; }
    const rows = compRowsFiltered();
    const compsP = new Map(), compsM = new Map();
    const bump = (m, q, n, talk, wrap) => { let a = m.get(q); if (!a) { a = { n: 0, talk: 0, wrap: 0 }; m.set(q, a); } a.n += n || 0; a.talk += talk || 0; a.wrap += wrap || 0; };
    for (const r of rows) {
      const qt = r.qTalkMs || {}, qw = r.qWrapMs || {};
      for (const [q, n] of Object.entries(r.traitesPhone || {})) bump(compsP, q, n, qt[q] || 0, qw[q] || 0);
      for (const [q, n] of Object.entries(r.traitesMail || {})) bump(compsM, q, n, qt[q] || 0, qw[q] || 0);
    }
    const keep = (m) => [...m.entries()].filter(([, a]) => a.n > 0 || a.talk > 0).sort((x, y) => y[1].n - x[1].n);
    const phoneList = keep(compsP), mailList = keep(compsM);
    const compLabel = (q, canal) => {
      if (q === "AUTRE") return canal === "M" ? "Autre (Mail)" : "Autre";
      if (q === "MAIL") return "Mail";
      if (canal === "M") return q + " (Mail)";
      return q;
    };
    const cardOf = (canal) => ([q, a]) => {
      const dmt = a.n > 0 ? Math.round((a.talk + a.wrap) / 1000 / a.n) : null;
      const acw = a.n > 0 ? Math.round(a.wrap / 1000 / a.n) : null;
      const col = COMP_PALETTE[q] || (canal === "M" ? C.cyan : C.primary);
      return `<div class="eff-kpi" style="--kc:${col}">
        <div class="eff-kpi-t">${esc(compLabel(q, canal))}</div>
        <div class="eff-kpi-v">${a.n}</div>
        <div class="eff-kpi-s">DMT ${dmt != null ? dmt + "s" : "-"} · ACW ${acw != null ? acwTxt(acw) : "-"}</div>
      </div>`;
    };
    const group = (title, list, canal) => list.length
      ? `<div class="eff-panel"><div class="eff-grp-ttl">${title}</div><div class="eff-ccards">${list.map(cardOf(canal)).join("")}</div></div>`
      : "";
    const cards = group("Phone — appels entrants", phoneList, "P") + group("Mails — Case Salesforce", mailList, "M");

    const byAgent = new Map();
    for (const r of rows) {
      let a = byAgent.get(r.nice);
      if (!a) { a = { name: r.name, byP: {}, byM: {} }; byAgent.set(r.nice, a); }
      for (const [q, n] of Object.entries(r.traitesPhone || {})) { a.byP[q] = (a.byP[q] || 0) + (n || 0); }
      for (const [q, n] of Object.entries(r.traitesMail || {})) { a.byM[q] = (a.byM[q] || 0) + (n || 0); }
    }
    const agents = [...byAgent.values()];
    agents.forEach(a => {
      a.tot = Object.values(a.byP).reduce((x, n) => x + n, 0) + Object.values(a.byM).reduce((x, n) => x + n, 0);
    });
    agents.sort((x, y) => y.tot - x.tot);

    host.innerHTML = (cards || `<div class="eff-banner empty">Aucune compétence détectée pour cette période — les données collectées avant l'ajout du champ file n'ont pas la compétence par interaction.</div>`)
      + `<div class="eff-grid">
          <div class="eff-panel eff-s12">
            <div class="eff-p-head"><h3>Traités par agent et par compétence</h3><span class="hint">Top 15 · barres empilées canal + compétence · cliquer la légende pour isoler</span></div>
            <div id="eff-c-agent" class="eff-chart"></div>
          </div>
          <div class="eff-panel eff-s4">
            <div class="eff-p-head"><h3>DMT par compétence vs cible</h3><span class="hint">HYPER 300 · AFR 350 · DRIVE 343 · SAV 382 · Mail 514 s</span></div>
            <div id="eff-c-dmt" class="eff-chart"></div>
          </div>
          <div class="eff-panel eff-s4">
            <div class="eff-p-head"><h3>Temps de traitement</h3><span class="hint">Conversation + Wrap (minutes)</span></div>
            <div id="eff-c-time" class="eff-chart"></div>
          </div>
          <div class="eff-panel eff-s4">
            <div class="eff-p-head"><h3>Répartition Phone / Mail</h3><span class="hint">Volume total traité sur la période</span></div>
            <div id="eff-c-donut" class="eff-chart"></div>
          </div>
        </div>`;
    const ok = await loadApex();
    if (!ok) {
      host.insertAdjacentHTML("beforeend", `<div class="eff-banner err">Graphiques indisponibles (CDN ApexCharts inaccessible) — les cartes et le tableau restent calculés serveur.</div>`);
      return;
    }
    clearCharts();
    const dark = isDarkTheme();
    const cmp = [
      ...phoneList.map(([q]) => ({ q, canal: "P", a: compsP.get(q) })),
      ...mailList.map(([q]) => ({ q, canal: "M", a: compsM.get(q) }))
    ];
    const val = (v) => (v == null || !isFinite(v)) ? 0 : Math.round(v * 10) / 10;

    /* 1. Barres empilées : Top 15 agents × compétence */
    const top = agents.filter(a => a.tot > 0).slice(0, 15);
    const agEl = document.getElementById("eff-c-agent");
    if (agEl && top.length) {
      S.charts.cAgent = new ApexCharts(agEl, baseChart({
        chart: { type: "bar", height: Math.max(240, top.length * 24), stacked: true },
        series: [
          ...phoneList.map(([q]) => ({ name: compLabel(q, "P"), data: top.map(a => a.byP[q] || 0) })),
          ...mailList.map(([q]) => ({ name: compLabel(q, "M"), data: top.map(a => a.byM[q] || 0) }))
        ],
        xaxis: { categories: top.map(a => a.name), labels: { style: { fontSize: "10.5px" } } },
        colors: [C.primary, C.green, C.amber, C.violet, C.cyan, C.orange, "#14B8A6", "#6366F1", "#94A3B8", "#FB7185", "#84CC16", "#EAB308"],
        plotOptions: { bar: { horizontal: true, borderRadius: 2, barHeight: "68%" } },
        dataLabels: { enabled: false },
        legend: { position: "top", fontSize: "10.5px" },
        tooltip: { y: { formatter: (v) => String(Math.round(v)) + " traité(s)" } }
      }));
      S.charts.cAgent.render();
    } else if (agEl) {
      agEl.innerHTML = `<div class="hint" style="padding:20px 0;text-align:center">Aucune interaction traitée pour ce filtre.</div>`;
    }

    /* 2. DMT par compétence vs cible */
    const DMT_CIBLES = { HYPER: 300, AFR: 350, DRIVE: 343, SAV: 382, MAIL: 514 };
    const dmtEl = document.getElementById("eff-c-dmt");
    if (dmtEl && cmp.length) {
      S.charts.cDmt = new ApexCharts(dmtEl, baseChart({
        chart: { type: "bar", height: 255 },
        series: [
          { name: "DMT réel (s)", data: cmp.map(c => c.a && c.a.n > 0 ? Math.round((c.a.talk + c.a.wrap) / 1000 / c.a.n) : null) },
          { name: "Cible (s)", data: cmp.map(c => DMT_CIBLES[c.q] != null ? DMT_CIBLES[c.q] : null) }
        ],
        xaxis: { categories: cmp.map(c => compLabel(c.q, c.canal)), labels: { style: { fontSize: "10px" } } },
        colors: [C.primary, dark ? "#475569" : "#94A3B8"],
        plotOptions: { bar: { borderRadius: 3, columnWidth: "56%" } },
        dataLabels: { enabled: true, style: { fontSize: "9.5px" }, formatter: (v) => (v == null ? "" : String(Math.round(v))) },
        legend: { position: "top", fontSize: "10.5px" },
        tooltip: { y: { formatter: (v) => (v == null ? "" : String(Math.round(v)) + " s") } }
      }));
      S.charts.cDmt.render();
    }

    /* 3. Temps de traitement par compétence */
    const timeEl = document.getElementById("eff-c-time");
    if (timeEl && cmp.length) {
      S.charts.cTime = new ApexCharts(timeEl, baseChart({
        chart: { type: "bar", height: 255 },
        series: [
          { name: "Conversation", data: cmp.map(c => val((c.a ? c.a.talk : 0) / 60000)) },
          { name: "Wrap", data: cmp.map(c => val((c.a ? c.a.wrap : 0) / 60000)) }
        ],
        xaxis: { categories: cmp.map(c => compLabel(c.q, c.canal)), labels: { style: { fontSize: "10px" } } },
        colors: [C.primary, C.violet],
        plotOptions: { bar: { borderRadius: 3, columnWidth: "56%" } },
        yaxis: { labels: { formatter: (v) => Math.round(v) + "m" } },
        legend: { position: "top", fontSize: "10.5px" },
        tooltip: { y: { formatter: (v) => fmtDur(Number(v) * 60000) } }
      }));
      S.charts.cTime.render();
    }

    /* 4. Donut Phone / Mail */
    const totPhone = phoneList.reduce((x, [, a]) => x + a.n, 0);
    const totMail = mailList.reduce((x, [, a]) => x + a.n, 0);
    const dnEl = document.getElementById("eff-c-donut");
    if (dnEl) {
      S.charts.cDonut = new ApexCharts(dnEl, baseChart({
        chart: { type: "donut", height: 255 },
        series: [totPhone, totMail],
        labels: ["Phone", "Mail"],
        colors: [C.primary, C.green],
        stroke: { width: 1.5, colors: [dark ? "#101622" : "#ffffff"] },
        plotOptions: {
          pie: {
            donut: {
              size: "66%",
              labels: {
                show: true,
                name: { fontSize: "10.5px" },
                value: { fontSize: "15px", fontWeight: 700, color: dark ? "#f1f5f9" : "#0f172a" },
                total: { show: true, label: "Total", fontSize: "10px", color: dark ? "#94a3b8" : "#64748b", formatter: (w) => String(w.globals.series.reduce((a, b) => a + (b || 0), 0)) }
              }
            }
          }
        },
        legend: { position: "bottom", fontSize: "11px" },
        tooltip: { y: { formatter: (v) => String(Math.round(v)) + " traité(s)" } }
      }));
      S.charts.cDonut.render();
    }
  }

  function deltaBadge(key, val) {
    const tgt = TARGETS[key];
    if (tgt == null || val == null || !isFinite(val)) return "";
    const d = val - tgt;
    const good = key === "absenteisme" || key === "pauseCafe" || key === "retraitGlobal" || key === "retraitAutre" ? d <= 0 : d >= 0;
    return `<span class="eff-delta ${good ? "ok" : "err"}">${ptsTxt(d)} vs cible</span>`;
  }

  function renderKpis(g) {
    const t = g.taux || {};
    $("#eff-kpis").innerHTML = KPI_META.map((m) => {
      const v = t[m.key];
      let sub = "-";
      if (m.key === "occupation" || m.key === "efficiency") sub = `${fmtDur(g.traitementMs)} / ${fmtDur(m.key === "occupation" ? g.logNetMs : g.prodDispoMs)}`;
      else if (m.key === "conge") sub = `${fmtDur(g.congeMs)} / ${fmtDur(g.plannedMs)}`;
      else if (m.key === "pauseCafe") sub = `${fmtDur(g.cafeMs)} / ${fmtDur(g.logNetMs)}`;
      else if (m.key === "retraitAutre") sub = `${fmtDur(g.reunionMs + g.coachingMs + g.briefMs)} / ${fmtDur(g.logNetMs)}`;
      else if (m.key === "retraitGlobal") sub = `${fmtDur(g.reunionMs + g.coachingMs + g.briefMs + g.cafeMs)} / ${fmtDur(g.logNetMs)}`;
      else if (m.key === "absenteisme") sub = `${fmtDur(g.absMs)} / ${fmtDur(g.plannedMs)}`;
      const col = v == null ? C.slate : m.color;
      const vCls = v == null ? "eff-v-na" : (m.cls || "");
      return `<div class="eff-kpi" style="--kc:${col}">
        <div class="eff-kpi-t"><svg viewBox="0 0 24 24" fill="none" stroke="${col}" stroke-width="2" stroke-linecap="round"><path d="${m.icon}"/></svg>${esc(m.label)}</div>
        <div class="eff-kpi-v ${vCls}">${pctTxt(v)}</div>
        <div class="eff-kpi-s">${sub}</div>
        ${deltaBadge(m.key, v)}
      </div>`;
    }).join("");
  }

  function renderCtx(g) {
    const cells = [
      { v: g.adherencePct, k: "adherence" },
      { v: g.logNetMs > 0 ? g.readyMs / g.logNetMs : null, k: "ready" },
      { v: g.dmtSec != null ? g.dmtSec * 1000 : null, k: "dmt", dur: true },
      { v: g.acwSec, k: "acw" }
    ];
    $("#eff-ctx").innerHTML = CONTEXT_META.map((m, i) => {
      const c = cells[i];
      let val, sub = "";
      if (c.k === "acw") {
        val = c.v != null ? acwFull(c.v) : "—";
        sub = c.v != null ? "wrap moyen / contact entrant" : "0 contact traité";
      } else if (m.fmt === "pct") {
        val = pctTxt(c.v);
        sub = c.k === "adherence"
          ? `${g.dueShifts - g.missingShifts}/${g.dueShifts} shift(s) démarré(s) présent(s)`
          : "Ready / H_log_net";
        if (c.v == null) val = "—";
      } else {
        val = c.v != null ? fmtDur(c.v) : "—";
        sub = c.v != null ? `${g.nTraites || 0} contact(s) entrant(s)` : "0 contact traité";
      }
      const vCls = c.v == null ? "eff-v-na" : (m.cls || "");
      return `<div class="eff-kpi" style="--kc:${m.color}"><div class="eff-kpi-t">${esc(m.label)}</div><div class="eff-kpi-v ${vCls}">${val}</div><div class="eff-kpi-s">${sub}</div></div>`;
    }).join("");
  }

  function renderDiagBlock(g) {
    const host = $("#eff-diagblock");
    if (!host) return;
    const rows = (g && g.rowsCount && S.data) ? S.data.series.filter(d => d && d.rows).flatMap(d => d.rows) : [];
    if (!rows.length) { host.innerHTML = ""; return; }
    const counts = {}, colors = {};
    for (const r of rows) {
      const d = diagnosticOf(r);
      counts[d.label] = (counts[d.label] || 0) + 1;
      if (!colors[d.label]) colors[d.label] = d.color;
    }
    const chips = DIAG_ORDER.filter(l => counts[l]).map(l => {
      const active = S.diagFilter === l ? " on" : "";
      return `<button type="button" class="eff-dchip${active}" data-diag="${esc(l)}" style="--dc:${colors[l]}"><i></i>${esc(l)} <b>${counts[l]}</b></button>`;
    }).join("");
    host.innerHTML = `<div class="eff-diagbar"><span class="eff-diagbar-lbl">Diagnostic</span>${chips}</div>`;
    host.querySelectorAll("button[data-diag]").forEach(btn => {
      btn.onclick = () => {
        const lbl = btn.dataset.diag;
        S.diagFilter = S.diagFilter === lbl ? null : lbl;
        renderDiagBlock(g);
        renderTable();
        if (S.sub === "comp") renderCompView();
        paintTabCounts(g);
        paintClearBtn();
      };
    });
  }

  /* ── Tableau détaillé ── */
  const TAUX_COLS = [
    { k: "occupation", l: "Occup." }, { k: "efficiency", l: "Effic." }, { k: "conge", l: "Congé" },
    { k: "pauseCafe", l: "Café" }, { k: "retraitAutre", l: "Ret. autre" }, { k: "retraitGlobal", l: "Ret. glob." }, { k: "absenteisme", l: "Absent." }
  ];
  function effRowsFlat() {
    if (!S.data) return [];
    return S.data.series.filter(d => d && d.rows).flatMap(d => d.rows.map(r => Object.assign({ _date: d.date }, r)));
  }
  function sortedRows() {
    let rows = effRowsFlat();
    if (S.search) {
      const q = S.search.toLowerCase();
      rows = rows.filter(r => String(r.name || "").toLowerCase().includes(q) || String(r.wd || "").toLowerCase().includes(q));
    }
    if (S.selAgent) rows = rows.filter(r => r.nice === S.selAgent);
    if (S.diagFilter) rows = rows.filter(r => diagnosticOf(r).label === S.diagFilter);
    const k = S.sortKey, dir = S.sortDir;
    rows.sort((a, b) => {
      let va, vb;
      if (k === "acwSec") { va = acwSecOf(a); vb = acwSecOf(b); }
      else if (k === "_traitesPhone") { va = qSum(a.traitesPhone); vb = qSum(b.traitesPhone); }
      else if (k === "_traitesMail") { va = qSum(a.traitesMail); vb = qSum(b.traitesMail); }
      else if (k === "_diag") { va = diagnosticOf(a).label; vb = diagnosticOf(b).label; }
      else if (TAUX_COLS.some(c => c.k === k)) { va = a.taux ? a.taux[k] : null; vb = b.taux ? b.taux[k] : null; }
      else { va = a[k]; vb = b[k]; }
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === "string") return va.localeCompare(vb, "fr") * dir;
      return (va - vb) * dir;
    });
    return rows;
  }
  function tauxCell(v, color) {
    if (v == null || !isFinite(v)) return '<span class="eff-muted-sec">—</span>';
    const w = Math.max(0, Math.min(100, v * 100));
    return `<span>${(v * 100).toFixed(1).replace(".", ",")}%</span><span class="eff-bar"><i style="width:${w.toFixed(0)}%;background:${color}"></i></span>`;
  }
  const qSum = (q) => Object.entries(q || {}).reduce((a, [, n]) => a + n, 0);
  const qTxt = (q) => Object.entries(q || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k === "AUTRE" ? "Autre" : k} ${n}`).join(" · ");

  function renderTable() {
    const allCount = effRowsFlat().length;
    const rows = sortedRows();
    const cntEl = $("#eff-tbl-cnt");
    if (cntEl) cntEl.textContent = `${rows.length}${rows.length !== allCount ? " / " + allCount : ""} ligne(s)`;
    const st = $('[data-effcnt="table"]');
    if (st) st.textContent = String(rows.length);

    const th = (k, l) => `<th data-k="${k}" class="${S.sortKey === k ? "eff-sort-on" : ""}">${l}${S.sortKey === k ? (S.sortDir < 0 ? " ▼" : " ▲") : ""}</th>`;
    let html = `<div class="eff-tbl-wrap${S.sub === "table" ? " tall" : ""}"><table class="eff-table"><thead><tr>
      ${th("name", "Agent")}${th("_date", "Date")}${th("plannedMs", "Planifié")}${th("logNetMs", "Log net")}${th("prodDispoMs", "Prod dispo")}${th("traitementMs", "Traitem.")}
      ${TAUX_COLS.map(c => th(c.k, c.l)).join("")}${th("dmtSec", "DMT")}${th("acwSec", "ACW")}${th("_traitesPhone", "Phone")}${th("_traitesMail", "Mails")}${th("_diag", "Diagnostic")}
    </tr></thead><tbody>`;
    for (const r of rows) {
      const d = diagnosticOf(r);
      const inTalk = inTalkOf(r), inWrap = inWrapOf(r);
      const dmt = r.nConnected > 0 ? Math.round((inTalk + inWrap) / 1000 / r.nConnected) : null;
      const acw = acwSecOf(r);
      const t = r.taux || {};
      html += `<tr data-nice="${esc(r.nice)}" class="${S.selAgent === r.nice ? "eff-sel" : ""}">
        <td>${esc(r.name)}${r.absent ? ` <span class="eff-dtag eff-dtag-sm" style="--dc:${C.red}">Absent</span>` : ""}</td>
        <td>${esc(frDate(r._date))}</td>
        <td>${fmtDur(r.plannedMs)}</td><td>${fmtDur(r.logNetMs)}</td><td>${fmtDur(r.prodDispoMs)}</td><td>${fmtDur(r.traitementMs)}</td>
        <td>${tauxCell(t.occupation, C.primary)}</td><td>${tauxCell(t.efficiency, C.green)}</td><td>${tauxCell(t.conge, C.cyan)}</td>
        <td>${tauxCell(t.pauseCafe, C.amber)}</td><td>${tauxCell(t.retraitAutre, C.violet)}</td><td>${tauxCell(t.retraitGlobal, C.indigo)}</td><td>${tauxCell(t.absenteisme, C.red)}</td>
        <td>${dmt != null ? `${dmt}s` : '<span class="eff-muted-sec">—</span>'}</td>
        <td>${acw != null ? `${acw}s <span class="eff-muted-sec">${fmtDur(acw * 1000)}</span>` : '<span class="eff-muted-sec">—</span>'}</td>
        <td class="eff-q">${esc(qTxt(r.traitesPhone)) || '<span class="eff-muted-sec">·</span>'}</td>
        <td class="eff-q">${esc(qTxt(r.traitesMail)) || '<span class="eff-muted-sec">·</span>'}</td>
        <td><span class="eff-dtag" style="--dc:${d.color}">${esc(d.label)}</span></td>
      </tr>`;
    }
    if (!rows.length) html += `<tr><td colspan="18" style="text-align:center;color:var(--muted2);padding:20px;font-family:'Plus Jakarta Sans',sans-serif">Aucun agent — ${S.search || S.diagFilter ? "filtre sans résultat" : "aucune donnée pour la période"}</td></tr>`;
    html += `</tbody></table></div>`;
    $("#eff-table").innerHTML = html;
    $("#eff-table").querySelectorAll("th[data-k]").forEach((el) => {
      el.onclick = () => {
        const k = el.dataset.k;
        if (S.sortKey === k) S.sortDir = -S.sortDir;
        else { S.sortKey = k; S.sortDir = (["name", "_date", "_diag"].includes(k) ? 1 : -1); }
        renderTable();
      };
    });
    $("#eff-table").querySelectorAll("tbody tr[data-nice]").forEach((el) => {
      el.onclick = () => {
        S.selAgent = S.selAgent === el.dataset.nice ? null : el.dataset.nice;
        renderTable();
        paintClearBtn();
      };
    });
  }

  /* ── Graphiques ApexCharts ── */
  function clearCharts() {
    for (const k of Object.keys(S.charts)) { try { S.charts[k].destroy(); } catch (e) {} delete S.charts[k]; }
  }
  const isDarkTheme = () => document.documentElement.getAttribute("data-theme") === "dark";
  const baseChart = (opts) => {
    const dark = isDarkTheme();
    const o = Object.assign({
      dataLabels: { enabled: false },
      legend: { fontSize: "10.5px" },
      tooltip: { theme: dark ? "dark" : "light", style: { fontSize: "10.5px" } },
      grid: { borderColor: dark ? "#1e2736" : "#e2e8f0", strokeDashArray: 3 },
      theme: { mode: dark ? "dark" : "light" }
    }, opts);
    o.chart = Object.assign({
      width: "100%",
      background: "transparent",
      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
      foreColor: dark ? "#9aa9bf" : "#475569",
      toolbar: { show: false },
      animations: { duration: 240 }
    }, (opts && opts.chart) || {});
    o.legend = Object.assign({ fontSize: "10.5px", markers: { size: 6, shape: "circle", strokeWidth: 0 } }, o.legend || {});
    return o;
  };

  async function renderCharts(j, g) {
    const ok = await loadApex();
    if (!ok) {
      const p = $("#eff-gauges");
      if (p) p.insertAdjacentHTML("beforeend", `<div class="hint" style="color:var(--err-tx)">Graphiques indisponibles (CDN ApexCharts inaccessible) — les KPIs et le tableau restent calculés serveur.</div>`);
      return;
    }
    clearCharts();
    const dark = isDarkTheme();
    const t = g.taux || {};
    const val = (v) => (v == null || !isFinite(v)) ? 0 : Math.round(v * 1000) / 10;

    /* 1. Jauges radiales */
    const gg = document.getElementById("eff-g");
    if (gg) {
      gg.innerHTML = "";
      S.charts.gauge = new ApexCharts(gg, baseChart({
        chart: { type: "radialBar", height: 248, sparkline: { enabled: true } },
        series: [val(t.efficiency), val(t.occupation), val(t.absenteisme)],
        labels: ["Efficiency", "Occupation", "Absentéisme"],
        colors: [C.green, C.primary, C.red],
        plotOptions: {
          radialBar: {
            offsetY: -8, hollow: { size: "38%" },
            dataLabels: {
              name: { fontSize: "10.5px", offsetY: 16 },
              value: { fontSize: "14px", fontWeight: 700, offsetY: -12, color: dark ? "#f1f5f9" : "#0f172a", formatter: (v) => v.toFixed(1).replace(".", ",") + " %" },
              total: { show: false }
            },
            track: { background: dark ? "#182030" : "#e8edf3" }
          }
        },
        legend: { show: true, position: "bottom", fontSize: "10.5px" }
      }));
      S.charts.gauge.render();
    }

    /* 2. Donut hors-traitement */
    const gd = document.getElementById("eff-donut");
    if (gd) {
      gd.innerHTML = "";
      const donutSeries = [g.cafeMs, g.reunionMs, g.coachingMs, g.briefMs, g.panneMs, g.lunchMs, g.autresMs];
      const donutLabels = ["Café", "Réunion", "Coaching", "Brief", "Panne", "Déjeuner", "Autres"];
      S.charts.donut = new ApexCharts(gd, baseChart({
        chart: { type: "donut", height: 248 },
        series: donutSeries,
        labels: donutLabels,
        colors: [C.amber, C.violet, C.indigo, C.orange, C.red, C.cyan, C.slate],
        stroke: { width: 1.5, colors: [dark ? "#101622" : "#ffffff"] },
        plotOptions: {
          pie: {
            donut: {
              size: "64%",
              labels: {
                show: true,
                name: { fontSize: "10px" },
                value: { fontSize: "12.5px", fontWeight: 700, color: dark ? "#f1f5f9" : "#0f172a", formatter: (v) => fmtDur(Number(v)) },
                total: { show: true, label: "Total", fontSize: "10px", color: dark ? "#94a3b8" : "#64748b", formatter: (w) => fmtDur(w.globals.series.reduce((a, b) => a + (b || 0), 0)) }
              }
            }
          }
        },
        tooltip: { y: { formatter: (v) => fmtDur(v) } },
        legend: { position: "bottom", fontSize: "9.5px" }
      }));
      S.charts.donut.render();
    }

    /* 3. Évolution temporelle (auto-fenêtre 7 j si journée unique) */
    const ga = document.getElementById("eff-area");
    if (ga) {
      ga.innerHTML = "";
      let days = j.series.filter(d => d && d.global && !d.error);
      let trendNote = "";
      if (days.length < 2) {
        try {
          const j7 = await fetchCompute({ days: 7 });
          const days7 = (j7.series || []).filter(d => d && d.global && !d.error);
          if (days7.length > days.length) { days = days7; trendNote = " · 7j → " + frDate(S.date).slice(0, 5); }
        } catch (e) { /* fenêtre principale conservée */ }
      }
      if (days.length >= 2) {
        const pan = document.getElementById("eff-areap");
        const hint = pan && pan.querySelector(".hint");
        if (hint) hint.textContent = "Efficiency / Occupation par jour" + trendNote;
        const perDay = days.map(d => {
          const tg = d.global.taux || {};
          return { date: d.date, eff: val(tg.efficiency), occ: val(tg.occupation) };
        });
        S.charts.area = new ApexCharts(ga, baseChart({
          chart: { type: "area", height: 248 },
          series: [
            { name: "Efficiency", data: perDay.map(x => x.eff) },
            { name: "Occupation", data: perDay.map(x => x.occ) }
          ],
          xaxis: { categories: perDay.map(x => frDate(x.date).slice(0, 5)), labels: { style: { fontSize: "10px" } } },
          yaxis: { labels: { formatter: (v) => v + "%", style: { fontSize: "10px" } }, min: 0 },
          colors: [C.green, C.primary],
          stroke: { curve: "smooth", width: 2.2 },
          fill: { type: "gradient", gradient: { shadeIntensity: 0.4, opacityFrom: 0.28, opacityTo: 0.02 } },
          tooltip: { y: { formatter: (v) => (v == null ? "" : String(v).replace(".", ",") + " %") } },
          legend: { position: "bottom", fontSize: "10.5px" }
        }));
        S.charts.area.render();
      } else {
        ga.innerHTML = `<div class="hint" style="padding:36px 8px;text-align:center">Sélectionnez une période multi-jours pour afficher la courbe d'évolution.</div>`;
      }
    }

    /* 4. Barres horizontales : efficiency vs occupation par agent */
    const rows = effRowsFlat().filter(r => r.logNetMs > 0);
    const top = rows.map(r => ({ name: r.name, eff: r.taux ? r.taux.efficiency : null, occ: r.taux ? r.taux.occupation : null }))
      .filter(r => r.eff != null || r.occ != null)
      .sort((a, b) => ((b.eff || 0) - (a.eff || 0))).slice(0, 15);
    const gb = document.getElementById("eff-bar");
    if (gb) {
      gb.innerHTML = "";
      if (top.length) {
        S.charts.bar = new ApexCharts(gb, baseChart({
          chart: { type: "bar", height: Math.max(220, top.length * 22), stacked: false },
          plotOptions: { bar: { horizontal: true, borderRadius: 2, barHeight: "66%" } },
          series: [
            { name: "Efficiency", data: top.map(r => val(r.eff)) },
            { name: "Occupation", data: top.map(r => val(r.occ)) }
          ],
          xaxis: { categories: top.map(r => r.name), tickAmount: 5, labels: { formatter: (v) => v + "%", style: { fontSize: "10px" } } },
          yaxis: { labels: { style: { fontSize: "10px" } } },
          colors: [C.green, C.primary],
          fill: { opacity: 0.92 },
          tooltip: { y: { formatter: (v) => (v == null ? "" : String(v).replace(".", ",") + " %") } },
          legend: { position: "top", fontSize: "10.5px" }
        }));
        S.charts.bar.render();
      } else {
        gb.innerHTML = `<div class="hint" style="padding:28px 0;text-align:center">Aucun agent avec du temps logué sur la période.</div>`;
      }
    }

    /* 5. Décomposition absentéisme : top 12 agents concernés */
    const gab = document.getElementById("eff-abs");
    if (gab) {
      gab.innerHTML = "";
      const absRows = rows.filter(r => (r.lunchOverMs || 0) + (r.retardMs || 0) + (r.earlyMs || 0) + (r.absent ? r.plannedMs : 0) > 0)
        .sort((a, b) => ((b.absent ? b.plannedMs : 0) + (b.lunchOverMs || 0) + (b.retardMs || 0) + (b.earlyMs || 0)) - ((a.absent ? a.plannedMs : 0) + (a.lunchOverMs || 0) + (a.retardMs || 0) + (a.earlyMs || 0)))
        .slice(0, 12);
      if (absRows.length) {
        const ms2min = (ms) => Math.round((ms || 0) / 60000);
        S.charts.abs = new ApexCharts(gab, baseChart({
          chart: { type: "bar", height: Math.max(220, absRows.length * 22), stacked: true },
          plotOptions: { bar: { horizontal: true, borderRadius: 2, barHeight: "64%" } },
          series: [
            { name: "Retards", data: absRows.map(r => ms2min(r.retardMs)) },
            { name: "Déjeuner", data: absRows.map(r => ms2min(r.lunchOverMs)) },
            { name: "Départ ant.", data: absRows.map(r => ms2min(r.earlyMs)) },
            { name: "Absence", data: absRows.map(r => ms2min(r.absent ? r.plannedMs : 0)) }
          ],
          xaxis: { categories: absRows.map(r => r.name), tickAmount: 5, labels: { formatter: (v) => Math.round(Number(v) || 0) + "m", hideOverlappingLabels: true, style: { fontSize: "10px" } } },
          yaxis: { labels: { style: { fontSize: "10px" } } },
          colors: [C.amber, C.violet, C.orange, C.red],
          tooltip: { y: { formatter: (v) => v + " min" } },
          legend: { position: "top", fontSize: "10.5px" }
        }));
        S.charts.abs.render();
      } else {
        gab.innerHTML = `<div class="hint" style="padding:28px 0;text-align:center">Aucun écart d'absentéisme détecté sur la période.</div>`;
      }
    }
  }

  /* ── Périodes ── */
  function applyPeriod() {
    const today = todayISO();
    const fiWrap = $("#eff-from-wrap");
    if (fiWrap) fiWrap.style.display = S.period === "range" ? "inline-flex" : "none";
    const fi = $("#eff-from");
    if (fi) fi.style.display = "";
    if (S.period === "today") { S.date = today; S.days = 1; }
    else if (S.period === "yesterday") { S.date = addDays(today, -1); S.days = 1; }
    else if (S.period === "d7") { S.date = today; S.days = 7; }
    else if (S.period === "week") { S.date = addDays(mondayOf(today), 6); S.days = 7; }
    else if (S.period === "month") { const d = new Date(today + "T00:00:00Z"); S.date = today; S.days = d.getUTCDate(); }
    else if (S.period === "range") {
      let from = (fi && fi.value) || addDays(today, -6);
      let to = ($("#eff-date").value || today);
      if (from > to) { const t = from; from = to; to = t; }
      const len = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
      S.date = to; S.days = Math.max(1, Math.min(31, len));
    }
    else { S.date = $("#eff-date").value || today; S.days = 1; }
    const di = $("#eff-date");
    if (di) di.value = S.date;
  }

  /* ── Init ── */
  function init() {
    if (S.inited) return;
    const root = document.getElementById("eff-root");
    if (!root) return;
    S.inited = true;
    injectCss();
    root.classList.add("eff-root");
    root.innerHTML = skeleton();
    S.date = todayISO(); S.days = 1; S.period = "today";
    $("#eff-period").value = "today";
    $("#eff-sub-global").addEventListener("click", () => setSub("global"));
    $("#eff-sub-comp").addEventListener("click", () => setSub("comp"));
    $("#eff-sub-table").addEventListener("click", () => setSub("table"));
    $("#eff-refresh").addEventListener("click", () => load());
    $("#eff-clear-sel").addEventListener("click", () => {
      S.selAgent = null; S.diagFilter = null;
      if (S.data) { const g = aggregate(S.data.series || []); renderDiagBlock(g); renderTable(); paintTabCounts(g); if (S.sub === "comp") renderCompView(); }
      paintClearBtn();
    });
    setSub(S.sub || "global");
    $("#eff-period").addEventListener("change", () => { S.period = $("#eff-period").value; applyPeriod(); load(); });
    $("#eff-date").addEventListener("change", () => {
      if (S.period === "range") { applyPeriod(); load(); return; }
      S.period = "custom";
      $("#eff-period").value = "custom";
      S.date = $("#eff-date").value || todayISO();
      load();
    });
    $("#eff-from").addEventListener("change", () => { if (S.period === "range") { applyPeriod(); load(); } });
    let searchTimer = null;
    $("#eff-search").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        S.search = $("#eff-search").value.trim();
        if (!S.data) return;
        if (S.sub === "comp") renderCompView();
        else renderTable();
      }, 150);
    });
    load();
  }

  /* Ouverture via l'onglet / le hash */
  document.addEventListener("click", (e) => {
    const b = e.target && e.target.closest && e.target.closest('[data-tab="effisciency"]');
    if (b) init();
  });
  window.addEventListener("hashchange", () => { if (location.hash === "#effisciency") init(); });
  window.addEventListener("vcc-theme-change", () => {
    if (!S.inited || !S.data || !Array.isArray(S.data.series)) return;
    if (S.sub === "comp") renderCompView();
    else if (S.sub === "global") renderCharts(S.data, aggregate(S.data.series));
  });
  if (location.hash === "#effisciency") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }

  window.EFFISCIENCY = { init, S };
})();
