# ARCHITECTURE_KNOWLEDGE_BASE — pilotage-vcc

> Base de connaissance rédigée à l'occasion du module **Audit** (branche `feat/module-audit`).
> Elle décrit le dépôt **tel qu'il existe sur `main`**, sans aucune modification fonctionnelle.

---

## 1. Stack technique exacte

| Couche | Technologie | Fichiers |
| :--- | :--- | :--- |
| Frontend | HTML + Tailwind CSS (CDN) + JS vanilla (aucun bundler, aucun `package.json`) | `cloudflare/public/index.html` (~3450 lignes) |
| Modules JS frontend | IIFE classiques chargés par `<script src>` | `cloudflare/public/assiduite.js?v=32` (~2230 lignes) |
| Librairies CDN | Tailwind, SheetJS `xlsx.full.min.js` (lecture xlsx), html2canvas | `index.html` `<head>` + bas de page |
| Backend | **Cloudflare Worker** (JS unique, routes à la main sur `url.pathname`) | `cloudflare/worker/index.js` (~740 lignes) |
| Persistance serveur | **KV** (`STATE_KV`) pour archives/plannings + **Durable Object** `StateHub` (état live en mémoire + WebSocket `/state/ws`) | `cloudflare/worker/wrangler.toml` |
| Collecte de données | **Python** (Playwright headless + httpx + websockets) qui scrape le portail **Vonage** (WFM/contact) et pousse vers le Worker | `cloudflare/collector.py` (~2720 lignes) |
| Orchestration | **GitHub Actions** : cron `0 */5 * * *`, job long-lived de 4h50, tick 1 s | `.github/workflows/collector.yml` |
| Données métier | `Liste_Active.xlsx` à la racine (profils agents actifs, embarqué en dur dans `assiduite.js`) | racine du dépôt |

Pas de build step : le déploiement Cloudflare sert `cloudflare/public/` tel quel (`[assets] directory = "../public"` dans `wrangler.toml`).
« Vérifier que ça compile » = vérifier la **syntaxe JS** et la validité des pages servies.

### Endpoints Worker principaux (`cloudflare/worker/index.js`)

| Route | Méthode | Rôle |
| :--- | :--- | :--- |
| `/push` | POST | Collector → DO : état temps réel (agents, queues, flash QS…), clé API `X-API-Key` |
| `/state` | GET | Dashboard → DO : état complet temps réel (poll + WebSocket) |
| `/state/ws` | WS | Flux push temps réel vers les dashboards |
| `/timelines?date=` | GET | Canal dédié Timelines (fenêtre live D-2 → aujourd'hui) |
| `/planning` | GET/POST | Fichiers xlsx planning (horaire + profil) poussés par le collector, base64 |
| `/tl_arch?dates=` | GET / `/tl_arch` POST | Archives Timelines des jours ≤ D-3 Paris (KV, 60 jours) |
| `/kv`, `/arch`, `/dayarch`, `/result`, `/cmd`, `/op`, `/notify`… | divers | Outils auxiliaires (KV générique, archives, commandes dashboard → collector) |

---

## 2. Flux et format des données

### 2.1 Temps réel : `STATE` (mémoire du `StateHub`)

Le dashboard déclare `let STATE = {...}` dans `index.html` (ligne ~791) et le met à jour via
`GET /state` (poll ~2 s) + WebSocket + `GET /timelines`. Champs principaux :

- `STATE.agents[]` — snapshot des agents Vonage : `agentNumber` (= Nice ID), `name` (login Vonage),
  `agentState`, `skills[]`, interactions attachées.
- `STATE.agent_timelines` — **module Timelines** : `{ server_ts, agents: [{ agentId, name, timeline[], summary }] }` avec :
  - `timeline[]` : événements triés `{ s (ISO start), l (label), d (durée ms), p (pause?), w (travail?), lo (LoggedOut?), c (couleur), m, dir }`.
    - Pause = `type Presence` + `category "Away"` sauf `name == "Connexion"` (technique).
    - Les libellés (`l`) distinguent `Déjeuner`/`Lunch` des autres pauses (`Pause café`, `Assistance`…).
    - `LoggedOut` filtré par le collector sauf entre périodes de travail.
  - `summary` : `{ ready_ms, pause_ms, pause_count, has_pause, connected_ms, wrap_ms, connexion_ms, chat_ms, loggedout_ms, ringing_ms }` (ms, bornés à aujourd'hui).
- `STATE.agent_perf`, `STATE.queues`, `STATE.globals`, `STATE.flash_qs*`, `STATE.alerts`…

### 2.2 Plannings importés (xlsx) — module « Check assiduité »

Source de vérité planning : fichiers **`Horaire Agent`** (planning par jour/activité) et
**`Profil Agent`** (effectif actif, Workday ID), poussés par le collector sur `/planning`,
avec fallback listing GitHub. Le parsing vit dans `assiduite.js` (SheetJS) :

- `parseHoraireRows` / `buildPlan` → `S.plans : Map(monthKey "MMYYYY" → plan)`,
  `plan.byDate : Map(date "YYYY-MM-DD" → Map(nice → rec))` où
  `rec = { nice, name, proj, date, shiftS, shiftE, segs: [{act, s, e, fam, obs, com}], fam, planned, prodMin, flags }`
  (minutes locales depuis minuit ; shift à cheval sur minuit → `shiftE += 1440`).
- `parseProfilRows` → `S.profils : Map(monthKey → Map(nice → {nice, wd, name}))` (+ `S.profilAny` si profil non daté).
- `Liste_Active.xlsx` : indexée en dur dans `assiduite.js` (`LISTE_ACTIVE_AGENTS`, matching par
  Workday/nom/prénom, `resolveNiceId(vonageName)`, `listeActiveEntry(rec)`) — sert au rapprochement
  nom Vonage ↔ profil et à l'exclusion des managers.
- Comparaison planning ↔ réalité : `connStatus(rec, iso)` → statut `ONTIME / LATE (delta) / MISSING /
  DUE / UPCOMING / EARLYOUT / NODATA / NA`, via `toAbs(iso, minutes, tz)` (fuseau Paris ou Madagascar).
- Archives locales des connexions passées : `localStorage` clés `arc:<date>` → `{ [clé]: {f, l, t} }`.

### 2.3 Système de persistance (récapitulatif)

| Donnée | Mécanisme |
| :--- | :--- |
| État temps réel (agents, queues, perf, flash QS, timelines live) | Durable Object `StateHub` (mémoire) + WebSocket/poll |
| Archives Timelines jours passés (≤ D-3, 60 j) | KV Worker (`tl_arch:<jour>`) via `/tl_arch` |
| Fichiers planning xlsx du mois | KV Worker via `/planning` (base64) |
| Préférences UI, config assiduité (`assid_cfg_v1`), créneaux mail (`mail_creneaux`), archives connexions (`arc:<date>`) | **LocalStorage navigateur** |
| Paramètres collector / secrets | GitHub Actions secrets + `wrangler.toml` (`PUSH_API_KEY`, `account_id`) |

➡️ **Toute nouvelle donnée d'interface côté navigateur (état d'audit, coches, requalifications,
commentaires) suit la convention du projet : LocalStorage avec clé versionnée.**

---

## 3. Structure de la navigation actuelle

`index.html` :

- `<nav role="tablist">` (ligne ~403) : boutons `data-tab` →
  `agents`, `queues`, `comps`, `flash`, `alerts`, `perf`, `timelines`, `prev`, `assiduite`.
- Panneaux : `<div id="tab-<nom>" class="tab-panel [hidden]">` dans `<main>`.
- Routage : `showTab(name)` (ligne ~2104) — bascule `hidden` sur les `.tab-panel`, met
  `#<name>` dans l'URL (`history.replaceState`), écoute `hashchange`, retombe sur `agents`
  si le panneau n'existe pas. Les boutons branchent `onclick → showTab(dataset.tab)`.
- Modules à init paresseuse (pattern `assiduite.js`) : le module bâtit son DOM dans
  `#<préfixe>-root` à la **première ouverture de l'onglet** (clic + `hashchange` au chargement),
  et auto-rafraîchit via `setInterval` tant que l'onglet est visible.
- Styles réutilisables déjà définis dans le `<style>` inline de `index.html` :
  `.tab-btn`, `.tab-panel`, `.as-card`, `.as-btn`, `.as-input`, `.as-h`, `.as-fc` (chips),
  variables `--card`, `--border`, `--text`, `--muted`… + Tailwind pour la mise en page.
  Le thème clair/sombre passe par ces variables (`localStorage 'vcc_theme'`).

### Où s'insérer pour le module Audit (choix retenu, non destructif)

1. Un bouton `<button data-tab="audit">` ajouté à la fin de la `<nav>` (sans toucher aux autres).
2. Un panneau `<div id="tab-audit" class="tab-panel hidden"><div id="audit-root"></div></div>`.
3. Une inclusion `<script src="audit.js?v=1"></script>` après `assiduite.js`.
4. Le module `audit.js` (nouveau fichier, IIFE autonome) lit les données existantes en lecture
   seule : `window.ASSIDUITE` (S, plans, profils, matching Liste Active, connStatus, toAbs…),
   `STATE.agent_timelines`, `API_BASE`, et injecte ses propres styles `au-*` (aucune classe
   existante n'est modifiée).
