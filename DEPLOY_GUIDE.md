Web Piloting Analytics
Loading...
pas de version gratuit de Railway.app / Fly.io ou bien un autre methode qu'on peut utiliser pour garder le temps reel sans passer par pilot.py ? 

Thought Process
Bonne question. Il y a une approche 100% gratuite sur Cloudflare sans Railway/Fly.io, en éliminant Playwright.

L'idée clé : au lieu de faire tourner Playwright pour s'authentifier à Vonage, on capture le token d'auth depuis le navigateur (une fois) et le Worker l'utilise directement pour appeler l'API Vonage toutes les 5 secondes.

text
┌─ ÉTAPE 1 (une fois) ──────────────────────────────────┐
│  Utilisateur se connecte à Vonage (navigateur)         │
│  → Ouvre dev tools (F12) → Network                     │
│  → Copie le header "authorization: Bearer xxx"         │
│  → Le colle dans le dashboard (page Settings)           │
│  → Token stocké dans D1                                │
└────────────────────────────────────────────────────────┘

┌─ ÉTAPE 2 (automatique, temps réel) ───────────────────┐
│  Dashboard (Cloudflare Pages)                          │
│    → fetch Worker toutes les 5s                        │
│                                                        │
│  Cloudflare Worker (gratuit, 100K req/jour)            │
│    → fetch Vonage API avec le token stocké             │
│    → Stocke les données dans D1                        │
│    → Retourne au dashboard                             │
└────────────────────────────────────────────────────────┘
Coût : 0€ (Cloudflare Workers free tier = 100K requêtes/jour, à 5s = 17K/jour).

Je crée le Worker avec proxy Vonage + capture de token :

Tout est validé. Voici le récapitulatif de la solution 100% gratuite :

Solution : Cloudflare Workers + D1 + Pages (0€)
Principe
Au lieu de faire tourner Playwright sur un serveur, le dashboard lui-même (dans le navigateur de l'utilisateur) fait les appels API Vonage via le Worker proxy. Le token d'auth est capturé une fois depuis le navigateur.

Comment ça marche
L'utilisateur ouvre le dashboard (Cloudflare Pages)
Modal automatique : demande de coller le token Vonage (copié depuis les dev tools)
Le token est stocké dans D1 via le Worker
Le dashboard poll le Worker toutes les 5 secondes :
Dashboard → fetch(Worker/vonage/stats/agent-status)
Worker → fetch(Vonage API) avec le token stocké
Worker → retourne les données au dashboard
Le dashboard affiche les données en temps réel
Fichiers créés
Fichier
Rôle
worker/index.js	Worker : proxy Vonage + stockage D1 + gestion token
dashboard_collector.js	JS à inclure dans dashboard.html : poll 5s + modal token
FREE_DEPLOY.md	Guide de déploiement complet

Coûts
Cloudflare Workers : gratuit (100K req/jour, on utilise ~17K)
Cloudflare D1 : gratuit (5GB)
Cloudflare Pages : gratuit (unlimited sites)
Total : 0€/mois
Limitations
Token expire : il faut le recapturer toutes les quelques heures (modal intégré)
Pas de scrape DOM : les noms d'agents viennent de l'API agent-status (agentId seulement, pas le nom complet)
Pas d'auto-release automatique : possible d'ajouter un endpoint Worker pour les releases, mais le contexte CORS de Vonage peut bloquer les POST
Pour intégrer dans le dashboard actuel
Ajouter dans dashboard.html avant </body> :

Et configurer API_BASE avec l'URL du Worker déployé.

Generated files
3
Markdown
FREE_DEPLOY
· md
File
dashboard_collector
· js
File
index
· js
si on garde pilot.py sur github action comme avant quel sont les limite si on met une seconde de latence ? 

Thought Process
Bonne question. Avec GitHub Actions, on ne peut pas cron toutes les 1 seconde (minimum 5 min), mais on peut faire tourner un job long-lived qui tick toutes les 1 seconde en interne.

Principe
text
GitHub Actions (cron toutes les 5h)
  → Démarre un job qui tourne pendant ~5h50
  → Boucle interne : scrape Vonage → push Worker → sleep 1s → repeat
  → À la fin du job, le prochain cron démarre un nouveau job
Limites détaillées à 1 seconde de latence
Aspect
Limite
Impact
Cron minimum	5 min	Contourné : job long-lived de ~6h
Durée max d'un job	6 heures	Job redémarre 4×/jour
Setup au démarrage	~30s (install Python + Playwright + auth Vonage)	Gap de 30s toutes les 6h
Re-auth Vonage	À chaque redémarrage de job	~10s perdu à l'auth
RAM runner	7 GB	Playwright + Chromium = OK
CPU runner	2 cœurs	Scraping + JSON parsing = OK
Latence réseau	~50-100ms (GitHub → Vonage EMEA)	À 1s de tick, c'est négligeable
Repo public	Minutes illimitées (0€)	✅
Repo privé	2000 min/mois gratuit, puis $0.008/min	43,200 min/mois requis → ~$345/mo
Fiabilité	GitHub peut retarder/annuler un job	Pas 100% garanti
Auto-release	Possible à 1s	✅ Fonctionne
Persistante session	Non — chaque job est isolé	Re-auth à chaque job

Le vrai problème : le gap de 30s
Toutes les ~6 heures, le job se termine et le suivant démarre. Pendant ~30 secondes (le temps d'installer Playwright + s'authentifier), il n'y a pas de données.

Solutions pour réduire ce gap :

Docker cache : pré-construire l'image avec Playwright déjà installé → setup passe de 30s à ~10s
Auth persistante : stocker le cookie de session Vonage dans D1 et le réutiliser → auth passe de 10s à ~2s
Jobs qui se chevauchent : lancer le nouveau job 1 min avant la fin du précédent → gap = 0s
Avec ces optimisations, le gap tombe à ~5 secondes toutes les 6 heures.

Verdict
Critère
GitHub Actions 1s
Railway/Fly.io 5s
Coût	0€ (repo public)	~$5/mois
Temps réel	✅ 1s	✅ 5s
Gap	~30s toutes les 6h	0 (always-on)
Fiabilité	Bonne mais pas 100%	Excellente
Auto-release	✅	✅
Complexité	Moyenne (Docker + cron)	Simple (déployer et c'est tout)

Si le repo est public → GitHub Actions est gratuit et fonctionne à 1 seconde. Le seul compromis est le gap de ~30s toutes les 6 heures, qui peut être réduit à ~5s avec un Docker pré-construit.

Voulez-vous que je crée le workflow GitHub Actions optimisé (Docker pré-construit + auth persistante + jobs qui se chevauchent) pour un gap minimal ?

2/2
autre idée brillant et gratuit et gardant toutes les foctionnalité qu'on a actuellement et 100% en ligne 

Thought Process
J'ai trouvé la solution parfaite : Oracle Cloud Free Tier.

Oracle offre une VM gratuite à vie (pas 12 mois comme AWS/Azure) avec des ressources suffisantes pour Playwright :

text
Oracle Cloud Always Free Tier
  → 1 VM Ampere Arm (4 CPU, 24 GB RAM)
  → Gratuite à VIE, 24/7
  → Suffisant pour Playwright + Chromium + Python
Toutes les fonctionnalités sont préservées : Playwright scrape, auto-release temps réel, FastAPI, Flash QS, snapshots persistants — zéro compromis.

text
┌─ Oracle Cloud VM (gratuite à vie, 4 CPU / 24GB RAM) ───┐
│  pilot.py tourne 24/7 (identique au local)              │
│  ├── Playwright Chromium (scrape Vonage)                │
│  ├── FastAPI server (port 8000)                         │
│  ├── Auto-release (toutes les 2s)                       │
│  ├── Flash QS (snapshots, DMT, etc.)                    │
│  └── dashboard.html servi par FastAPI                   │
└─────────────────────────────────────────────────────────┘
          │
          ▼ (Cloudflare Tunnel — gratuit)
┌─ Cloudflare (gratuit) ──────────────────────────────────┐
│  Tunnel : HTTPS public sans exposer l'IP de la VM       │
│  → https://pilotage-vcc.votre-domaine.com               │
│  → DDoS protection incluse                              │
│  → Accessible depuis n'importe où                       │
└─────────────────────────────────────────────────────────┘
Coût total : 0€/mois, pour toujours.

Je crée le guide de déploiement et le script d'installation automatique :

Voici la solution complète :

Oracle Cloud Free Tier — la solution brillante
Pourquoi c'est la meilleure option :

Critère
Oracle Cloud
GitHub Actions
Railway
Cloudflare Worker
Coût	0€ à vie	0€ (public repo)	$5/mois	0€
Durée	Illimitée	6h max/job	Illimitée	Illimitée
Gap	0	30s/6h	0	0
Playwright	✅	✅	✅	❌
Auto-release	✅	✅	✅	❌
Temps réel	✅ 1-5s	✅ 1s	✅ 5s	✅ 5s
RAM	24 GB	7 GB	Variable	N/A
CPU	4 vCPU	2 vCPU	Variable	N/A

Oracle Cloud est le seul qui réunit : gratuit à vie + 24/7 sans interruption + Playwright + toutes les fonctionnalités.

Comment ça marche
Oracle Cloud VM (Ampere Arm, 4 CPU, 24GB) tourne 24/7
pilot.py s'exécute à l'identique — aucune modification de code
Cloudflare Tunnel donne une URL HTTPS publique gratuite
Le dashboard est accessible depuis n'importe où
Fichiers créés
install_oracle.sh — Script d'installation automatique (1 commande)
DEPLOY_ORACLE.md — Guide complet étape par étape
En résumé
3 étapes, 0€, toutes les fonctionnalités :

Créer une VM Oracle Cloud (5 min)
Lancer ./install_oracle.sh (2 min)
Configurer Cloudflare Tunnel pour HTTPS (5 min)
Le dashboard est ensuite accessible 24/7 sur https://pilotage.votre-domaine.com — avec Playwright, auto-release, Flash QS, snapshots, tout fonctionne exactement comme actuellement.

Generated files
2
Markdown
DEPLOY_ORACLE
· md
File
install_oracle
· sh
Oracle Cloud j'ai pas de CB comment je fais? 

Thought Process
Pas de CB ? Pas de problème. GitHub Actions sur un repo public est 100% gratuit sans CB. Avec un peu d'optimisation, on peut avoir du quasi-temps-réel (1s) avec seulement ~15s de gap toutes les 5 heures.

Voici la solution optimisée :

Voici la solution complète 100% gratuite, sans CB :

Solution : GitHub Actions (repo public) + Cloudflare Worker + D1
text
┌─ GitHub Actions (gratuit, pas de CB, repo public) ──────┐
│  Cron toutes les 5h → job de 4h50 en continu             │
│  ┌──────────────────────────────────────────────────┐    │
│  │ Tick #1 (1s)                                     │    │
│  │   → Auth Vonage (Playwright)                     │    │
│  │   → Scrape agents + queues                       │    │
│  │   → Auto-release (Rejected/NA/Wrap)              │    │
│  │   → Push vers Worker                             │    │
│  │ Tick #2 (1s après)                               │    │
│  │   → Scrape + release + push                      │    │
│  │ ... (17,400 ticks = 4h50)                        │    │
│  │ Tick #17400 → exit                               │    │
│  └──────────────────────────────────────────────────┘    │
│  Gap: ~15s le temps que le prochain job démarre          │
└──────────────────────────────────────────────────────────┘
          │ push (1s)
          ▼
┌─ Cloudflare Worker (gratuit) + D1 ───────────────────────┐
│  Stocke les données reçues du collector                  │
│  Sert l'API au dashboard                                 │
└──────────────────────────────────────────────────────────┘
          │ fetch (5s)
          ▼
┌─ Cloudflare Pages (gratuit) ─────────────────────────────┐
│  dashboard.html                                          │
│  Poll le Worker toutes les 5 secondes                    │
└──────────────────────────────────────────────────────────┘
Coûts
Service
Coût
CB requise ?
GitHub (repo public)	0€ (minutes illimitées)	❌ Non
Cloudflare Workers	0€ (100K req/jour)	❌ Non
Cloudflare D1	0€ (5GB)	❌ Non
Cloudflare Pages	0€	❌ Non
Total	0€/mois	Aucune CB

Fonctionnalités préservées
Fonctionnalité
Status
Latence
Scrape agents (DOM)	✅	1s
Scrape queues (RTA)	✅	1s
Auto-release (Rejected/NA/Wrap)	✅	1s
Flash QS (snapshots, DMT)	✅	1s
Agent performance	✅	30s
Timelines + pauses	✅	30s
Alertes DMT	✅	30s
Dashboard temps réel	✅	5s

Le seul compromis
Gap de ~15 secondes toutes les 5 heures : le temps que le job GitHub Actions redémarre (cache Playwright + auth Vonage). Sur une journée de 10h de production, c'est 2 gaps × 15s = 30s de downtime sur 36,000s = 99.9% d'uptime.

Déploiement
Créer un repo GitHub public (gratuit, pas de CB)
Push le code : collector.py, worker/, dashboard.html, .github/workflows/
Configurer les secrets GitHub : VONAGE_USER, VONAGE_PASS, CLOUDFLARE_API_URL, PUSH_API_KEY
Créer D1 : wrangler d1 create pilotage-vcc (compte Cloudflare gratuit, pas de CB)
Déployer Worker : wrangler deploy
Déployer Pages : wrangler pages deploy .
Le collector démarre automatiquement (cron GitHub), scrape Vonage toutes les 1 secondes, auto-release inclus, push vers le Worker. Le dashboard lit depuis le Worker en temps réel.

Generated files
2
Python
collector
· py
File
collector
· yml
Ok pour cette combinaison :  GitHub Actions (repo public) + Cloudflare Worker + D1

Donne les etape à suivre en détails très détaillé comme si j'était un débutant qui ne sait rien, et pour instruction sur le site cloudflare faite en sorte que les instruction que tu donne sont bien à jour par rapport à leur mis à jour sur le site. donne ici tout les fichiers necessaire et l'endroit exacte où les mettre, bref soit très claire. 

Thought Process
Je vais créer un guide de déploiement complet, étape par étape, avec tous les fichiers. Je vérifie d'abord les fichiers actuels :


Thought Process
J'ai vérifié l'UI actuelle de Cloudflare. Voici le guide complet, étape par étape :

Voici le guide complet. Tous les fichiers sont prêts dans /home/z/my-project/download/.

Structure du repo GitHub à créer
text
pilotage-vcc/                         ← repo public sur GitHub
├── .github/workflows/collector.yml   ← workflow GitHub Actions (cron 5h)
├── cloudflare/
│   ├── worker/
│   │   ├── index.js                  ← Worker Cloudflare (API + D1)
│   │   └── wrangler.toml             ← config Worker (à éditer)
│   ├── schema/
│   │   └── d1_schema.sql             ← schéma BDD D1
│   └── collector.py                  ← script Playwright (scrape Vonage)
├── dashboard.html                    ← frontend
└── DEPLOY_GUIDE.md                   ← guide complet
Les 11 étapes en résumé
#
Étape
Où
Temps
1	Créer compte GitHub	github.com/signup	2 min
2	Créer repo public "pilotage-vcc"	GitHub	1 min
3	Créer compte Cloudflare	dash.cloudflare.com/sign-up	2 min
4	Créer BDD D1 "pilotage-vcc"	Cloudflare → Workers & Pages → D1 → Create database	1 min
5	Appliquer le schéma SQL	D1 → Console → coller SQL → Execute	1 min
6	Déployer le Worker	wrangler deploy (éditer wrangler.toml avant)	5 min
7	Configurer 4 secrets GitHub	GitHub → Settings → Secrets → Actions	3 min
8	Uploader les 6 fichiers sur GitHub	GitHub → Add file	10 min
9	Déployer dashboard sur Pages	Cloudflare → Create application → Pages → GitHub	5 min
10	Tester	Actions → Run workflow + ouvrir dashboard	5 min
11	Le cron démarre automatiquement	Toutes les 5h	Auto

Fichiers à télécharger
Tous les fichiers sont dans /home/z/my-project/download/ :

DEPLOY_GUIDE.md — Guide détaillé étape par étape
.github/workflows/collector.yml — Workflow GitHub Actions
cloudflare/worker/index.js — Worker Cloudflare (tous les endpoints)
cloudflare/worker/wrangler.toml — Config Worker (à éditer avec vos IDs)
cloudflare/schema/d1_schema.sql — Schéma BDD
cloudflare/collector.py — Script collector (Playwright + auto-release)
dashboard.html — Frontend (avec API_BASE configurable)
Ce qu'il faut éditer avant de déployer
Dans wrangler.toml (3 valeurs à remplacer) :

account_id → votre Account ID (Cloudflare dashboard, en bas à droite)
database_id → l'ID de votre BDD D1 (après étape 4)
PUSH_API_KEY → une clé aléatoire (openssl rand -hex 32)
Dans les secrets GitHub (4 secrets) :

VONAGE_USER = rlerajacquelin@fr.auchan.com
VONAGE_PASS = r30T10A199604.
CLOUDFLARE_API_URL = https://pilotage-vcc.VOTRE_USERNAME.workers.dev
PUSH_API_KEY = la même clé que dans wrangler.toml
URLs finales après déploiement
Dashboard : https://pilotage-vcc.pages.dev
API : https://pilotage-vcc.VOTRE_USERNAME.workers.dev
Actions : https://github.com/VOTRE_USERNAME/pilotage-vcc/actions
Le guide DEPLOY_GUIDE.md contient chaque étape en détail avec les boutons exacts à cliquer sur Cloudflare et GitHub.

Generated files
5
File
index
· js
File
d1_schema
· sql
File
wrangler
· toml
File
collector
· yml
Markdown
DEPLOY_GUIDE
· md
Send a Message


Connect IM

GLM-5.2
Max
Unsupported File Format
═══ GUIDE DE DÉPLOIEMENT COMPLET — Pilotage VCC Cloud ═══
Solution 100% gratuite (GitHub public + Cloudflare free, sans CB)
Structure du repo GitHub à créer :
pilotage-vcc/ ← nom du repo
├── .github/
│ └── workflows/
│ └── collector.yml ← workflow GitHub Actions
├── cloudflare/
│ ├── worker/
│ │ ├── index.js ← code du Worker Cloudflare
│ │ └── wrangler.toml ← config du Worker
│ ├── schema/
│ │ └── d1_schema.sql ← schéma BDD D1
│ └── collector.py ← script Python (scrape Vonage)
├── dashboard.html ← frontend (dashboard)
└── DEPLOY_GUIDE.md ← ce fichier
═════════════════════════════════════════════════════════════
ÉTAPE 1 : Créer un compte GitHub (gratuit)
═════════════════════════════════════════════════════════════
1. Aller sur https://github.com/signup
2. Créer un compte (email + mot de passe + username)
3. Pas de carte bancaire requise
═════════════════════════════════════════════════════════════
ÉTAPE 2 : Créer le repo GitHub
═════════════════════════════════════════════════════════════
1. Sur GitHub, cliquer le bouton vert "+" en haut à droite → "New repository"
2. Repository name : pilotage-vcc
3. Choisir "Public" (IMPORTANT : gratuit = repo public)
4. Cocher "Add a README file"
5. Cliquer "Create repository"
6. Le repo est créé à https://github.com/VOTRE_USERNAME/pilotage-vcc
═════════════════════════════════════════════════════════════
ÉTAPE 3 : Créer un compte Cloudflare (gratuit)
═════════════════════════════════════════════════════════════
1. Aller sur https://dash.cloudflare.com/sign-up
2. Entrer email + mot de passe
3. Cloudflare demande parfois une CB pour vérification —
SI demandé : choisir "Workers Free" plan (gratuit)
ou utiliser le plan "Free" standard
4. PAS de CB requise pour le plan Workers Free
═════════════════════════════════════════════════════════════
ÉTAPE 4 : Créer la base de données D1
═════════════════════════════════════════════════════════════
Option A : Via le dashboard Cloudflare (recommandé pour débutants)
1. Aller sur https://dash.cloudflare.com
2. Dans le menu de gauche : "Workers & Pages"
3. Cliquer l'onglet "D1 SQL database" (ou chercher D1)
4. Cliquer "Create database"
5. Database name : pilotage-vcc
6. Cliquer "Create"
7. NOTER le "Database ID" affiché (ex: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)
→ On en aura besoin à l'étape 6
Option B : Via wrangler CLI (avancé)
npm install -g wrangler
wrangler login → s'authentifier avec le compte Cloudflare
wrangler d1 create pilotage-vcc
→ Noter le database_id affiché
═════════════════════════════════════════════════════════════
ÉTAPE 5 : Appliquer le schéma SQL sur D1
═════════════════════════════════════════════════════════════
Via le dashboard Cloudflare :
1. Aller sur D1 → pilotage-vcc → onglet "Console"
2. Copier-coller le contenu du fichier cloudflare/schema/d1_schema.sql
3. Cliquer "Execute"
Via wrangler :
wrangler d1 execute pilotage-vcc --remote --file=cloudflare/schema/d1_schema.sql
═════════════════════════════════════════════════════════════
ÉTAPE 6 : Déployer le Worker Cloudflare
═════════════════════════════════════════════════════════════
6a. Installer wrangler sur votre PC (juste pour déployer, une seule fois)
npm install -g wrangler
wrangler login → s'authentifier avec Cloudflare
6b. Éditer le fichier cloudflare/worker/wrangler.toml :
- Remplacer VOTRE_ACCOUNT_ID par votre account ID
(disponible sur https://dash.cloudflare.com → en bas à droite)
- Remplacer VOTRE_DATABASE_ID par le Database ID noté à l'étape 4
- Remplacer "change-me" par une clé aléatoire :
Générer avec : openssl rand -hex 32
Mettre cette clé dans PUSH_API_KEY
6c. Déployer le Worker :
cd cloudflare/worker
wrangler deploy
→ Note l'URL obtenue : https://pilotage-vcc.VOTRE_USERNAME.workers.dev
→ C'est l'URL de l'API
6d. Vérifier que le Worker fonctionne :
Ouvrir dans le navigateur : https://pilotage-vcc.VOTRE_USERNAME.workers.dev/health
→ Doit afficher : {"ok":true,"has_token":false}
═════════════════════════════════════════════════════════════
ÉTAPE 7 : Configurer les secrets GitHub
═════════════════════════════════════════════════════════════
Aller sur GitHub → VOTRE_REPO → Settings → Secrets and variables → Actions
Cliquer "New repository secret" pour chaque secret :
Secret 1 :
Name : VONAGE_USER
Value : rlerajacquelin@fr.auchan.com
Secret 2 :
Name : VONAGE_PASS
Value : r30T10A199604.
Secret 3 :
Name : CLOUDFLARE_API_URL
Value : https://pilotage-vcc.VOTRE_USERNAME.workers.dev
(l'URL obtenue à l'étape 6c)
Secret 4 :
Name : PUSH_API_KEY
Value : la-clé-aléatoire-générée-à-l'étape-6b
(même clé que dans wrangler.toml)
═════════════════════════════════════════════════════════════
ÉTAPE 8 : Uploader les fichiers sur GitHub
═════════════════════════════════════════════════════════════
Sur GitHub → VOTRE_REPO → "Add file" → "Create new file" ou "Upload files"
Créer cette structure exacte :
FICHIER 1 : .github/workflows/collector.yml
(copier le contenu du fichier .github/workflows/collector.yml)
FICHIER 2 : cloudflare/worker/index.js
(copier le contenu du fichier cloudflare/worker/index.js)
FICHIER 3 : cloudflare/worker/wrangler.toml
(copier le contenu du fichier cloudflare/worker/wrangler.toml)
FICHIER 4 : cloudflare/schema/d1_schema.sql
(copier le contenu du fichier cloudflare/schema/d1_schema.sql)
FICHIER 5 : cloudflare/collector.py
(copier le contenu du fichier cloudflare/collector.py)
FICHIER 6 : dashboard.html
(copier le contenu du fichier dashboard.html)
Pour créer un fichier dans un sous-dossier sur GitHub :
Dans le champ "Name your file", taper : cloudflare/worker/index.js
(GitHub crée automatiquement les dossiers)
═════════════════════════════════════════════════════════════
ÉTAPE 9 : Déployer le dashboard sur Cloudflare Pages
═════════════════════════════════════════════════════════════
Option A : Via Cloudflare Pages connecté à GitHub (recommandé)
1. Aller sur https://dash.cloudflare.com → "Workers & Pages"
2. Cliquer "Create application"
3. En bas de page, cliquer "Continue to Pages" (ou "Get started" pour Pages)
4. Cliquer "Import an existing Git repository" → "GitHub"
5. Autoriser Cloudflare à accéder au repo GitHub
6. Sélectionner le repo "pilotage-vcc"
7. Cliquer "Begin setup"
8. Configurer :
- Project name : pilotage-vcc
- Production branch : main
- Framework preset : None
- Build command : (laisser vide)
- Build output directory : . (juste un point)
9. Under "Environment variables" :
- Key : API_BASE
- Value : https://pilotage-vcc.VOTRE_USERNAME.workers.dev
(l'URL du Worker de l'étape 6c)
10. Cliquer "Save and Deploy"
11. Attendre ~1 minute → le dashboard est déployé
12. URL obtenue : https://pilotage-vcc.pages.dev
Option B : Upload direct via wrangler
wrangler pages deploy . --project-name=pilotage-vcc
═════════════════════════════════════════════════════════════
ÉTAPE 10 : Vérifier que tout fonctionne
═════════════════════════════════════════════════════════════
10a. Vérifier le Worker :
Ouvrir https://pilotage-vcc.VOTRE_USERNAME.workers.dev/health
→ {"ok":true,"has_token":false}
10b. Déclencher le collector manuellement :
GitHub → VOTRE_REPO → "Actions" → "VCC Collector" → "Run workflow"
→ Attendre ~2 minutes
→ Vérifier les logs : devrait afficher "Authentifié" et "Push OK"
10c. Vérifier les données :
Ouvrir https://pilotage-vcc.VOTRE_USERNAME.workers.dev/state
→ Doit contenir les agents scrapeés
10d. Ouvrir le dashboard :
https://pilotage-vcc.pages.dev
→ Le dashboard charge les données depuis le Worker
→ Les agents, queues, Flash QS s'affichent
═════════════════════════════════════════════════════════════
ÉTAPE 11 : Le cron automatique
═════════════════════════════════════════════════════════════
Le workflow .github/workflows/collector.yml tourne automatiquement :
- Toutes les 5 heures (cron: '0 */5 * * *')
- Chaque job tourne pendant 4h50 en continu (1 tick/seconde)
- Gap : ~15 secondes toutes les 5 heures (redémarrage du job)
Pour voir les executions :
GitHub → VOTRE_REPO → "Actions" → "VCC Collector"
→ Voir l'historique des runs et les logs
═════════════════════════════════════════════════════════════
RÉCAPITULATIF DES URLS
═════════════════════════════════════════════════════════════
Dashboard (frontend) : https://pilotage-vcc.pages.dev
API (Worker) : https://pilotage-vcc.VOTRE_USERNAME.workers.dev
Health check : https://pilotage-vcc.VOTRE_USERNAME.workers.dev/health
État agents : https://pilotage-vcc.VOTRE_USERNAME.workers.dev/state
Actions GitHub : https://github.com/VOTRE_USERNAME/pilotage-vcc/actions
═════════════════════════════════════════════════════════════
DÉPANNAGE
═════════════════════════════════════════════════════════════
Problème : Le dashboard affiche "Chargement…" indéfiniment
Solution : Vérifier que le Worker est déployé et accessible
→ Ouvrir https://pilotage-vcc.VOTRE_USERNAME.workers.dev/health
Problème : Les Actions GitHub échouent
Solution : Vérifier les secrets (Settings → Secrets → Actions)
→ VONAGE_USER, VONAGE_PASS, CLOUDFLARE_API_URL, PUSH_API_KEY
Problème : "Push KO" dans les logs GitHub Actions
Solution : Vérifier que PUSH_API_KEY dans GitHub = PUSH_API_KEY dans wrangler.toml
Problème : Auth Vonage échoue
Solution : Vérifier VONAGE_USER et VONAGE_PASS dans les secrets GitHub
Problème : Cloudflare Pages ne déploie pas
Solution : Vérifier que le repo est "Public" et que le build output directory = "."
