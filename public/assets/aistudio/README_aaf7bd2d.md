# Gestion des Pauses - Centre d'appels Auchan (VCC)

Application de pilotage des pauses des agents de centre d'appels :
demande côté agent, validation côté manager (PIN), notifications Google Chat, historique et
gel des demandes en cas de hausse de flux.

Ce dépôt contient **uniquement la partie gestion de pause** (le pilotage Vonage VCC /
dashboard de supervision fait l'objet d'un dépôt séparé : `pilotage-vcc`).

---

## Portage Node.js — production indépendante de Google

L'application fonctionne désormais comme **serveur Node.js autonome** : plus de dépendance
à Google Apps Script ni Google Sheets. `Code.gs` et `index.html` à la racine sont conservés
comme référence historique de la version Apps Script (plus utilisés en production).

### Architecture

Composant | Rôle
---|---
`server.js` | Serveur Express : sert l'interface et l'API REST (`POST /api/<fonction>`, 16 fonctions) ; appels sérialisés par un mutex global (équivalent du `LockService`)
`lib/api-agent.js` | Logique côté agent : demande de pause (gel, auto-validation 3/5 min, règles globales Pause 5), départ, retour, annulation, expiration 60/65 min
`lib/api-manager.js` | Logique côté manager : PIN, validation Pause 5 (globale) et non-5 (FIFO strict), gel par canal, vues manager/dashboard, annulations
`lib/store.js` | Stockage JSON atomique (`data/data.json` + sauvegarde `.bak`) : remplace Google Sheets (14 colonnes), Script Properties et CacheService (présence agent, TTL 10 s)
`lib/chat.js` | Notifications Google Chat via `fetch` natif (fils de discussion, suppression de messages)
`lib/util.js` | Dates/fuseau horaire (`TIMEZONE`), SHA-256, helpers de portage
`index.html` | Interface (fichier du dépôt, **inchangé**) servie à `/`
`public/app-shim.js` | Shim injecté au serving : émule `google.script.run` via `fetch` sur `/api/*` + identification de l'agent (email, localStorage)
`scripts/import-csv.js` | Migration : importe les exports CSV de l'ancienne feuille Google
`scripts/set-pin.js` | Change le PIN manager (stocké haché SHA-256)

### Identité des agents

La version Apps Script identifiait les agents par la session Google
(`Session.getActiveUser().getEmail()`). La version Node.js remplace cela par une
**identification déclarée** : à la première ouverture, l'agent saisit son email
professionnel (stocké en `localStorage`), envoyé à chaque appel via l'entête
`X-Agent-Email`. Le nom d'agent en est dérivé exactement comme avant
(prénom.nom@… → `PRENOM NOM`). La confiance reste basée sur le PIN manager,
comme dans la version Apps Script.

### Stockage des données

`data/data.json` conserve le modèle des 14 colonnes de l'ancienne feuille :
`id`, `timestamp`, `agentName`, `pauseType`, `status` (EN ATTENTE / VALIDÉ /
EN COURS / TERMINÉ / ANNULÉ), `threadName`, `startTxt`, `endTxt`, `startUnix`,
`endUnix`, `messageName`, `agentStatus`, `validationUnix`, `expirationStatus`
+ table `agents` (email → nom, canal) + propriétés (hash du PIN, état de gel).
Écriture atomique (tmp + rename) avec copie `.bak` ; le fichier est ignoré par git.

### Notifications Google Chat

- Chaque demande publie un message dans l'espace configuré (fil dédié)
- La validation répond dans le fil : « ✅ VALIDÉ : … Vous pouvez déclencher votre départ »
- L'annulation d'une demande supprime le message Chat correspondant
- Le gel / dégel des pauses est annoncé dans l'espace
- Avertissement à 60 min puis expiration (remise en file) à 65 min d'une pause VALIDÉ non déclenchée

---

## Fonctionnement

### Vue Agent

- Identification par email professionnel (demandée à l'ouverture, modifiable via la pastille en bas à gauche)
- Sélection du canal : **Chat** ou **Mail-Phone**
- Demande de pause : boutons **3 min / 5 min / 10 min / 15 min** ou durée personnalisée
- Suivi en temps réel : statut de la demande (EN ATTENTE → VALIDÉ → EN COURS → TERMINÉ),
  boutons « Je pars » (départ) et « Je reviens » (retour), annulation possible
- Message explicite si les demandes sont gelées pour son canal

### Vue Manager (accès par PIN)

- File des demandes **EN ATTENTE** avec validation en un clic
- Vue des pauses **VALIDÉ** et **EN COURS**
- **Gel des pauses** par canal (Chat / Mail-Phone) : boutons dédiés pour suspendre les
  nouvelles demandes en cas de pic d'activité. Les demandes déjà en file restent validables.
- Historique (50 dernières demandes) et vue d'ensemble (dépassement du quota 30 min, présence agent)

---

## Règles de gestion

### 1. Pauses courtes (3 et 5 min) — auto-validation par agent

Une demande de 3 ou 5 min est **validée automatiquement** si, pour cet agent :
- aucune pause courte (3/5 min) TERMINÉE dans la dernière heure ;
- moins de 2 pauses 5 min EN COURS à son nom ;
- il n'a pas à la fois une pause 5 min et une pause d'un autre type EN COURS.

### 2. Pause 5 min — règles globales (tous agents)

Même en validation manuelle, une Pause 5 ne peut être validée que si :
- **aucune** Pause 5 n'est EN COURS (tous agents confondus) ;
- **au maximum 1** autre Pause 5 est déjà VALIDÉ (en attente de prise).

→ Jamais plus de **2 Pause 5 validées simultanément** (1 en cours + 2 validées = plafond absolu).

### 3. Pauses non-5 (10, 15, personnalisées…)

- Validables **uniquement si aucune pause** (tous types, tous agents) n'est EN COURS ni VALIDÉ ;
- La validation se fait en **FIFO strict** : cliquer sur « Valider » valide la demande
  **non-5 la plus ancienne** de la file, quel que soit le bouton cliqué ;
- Si une pause est déjà active, le manager reçoit un message d'erreur explicite.

### 4. Gel des pauses (freeze)

- Deux interrupteurs indépendants : canal **Chat** et canal **Mail-Phone** ;
- Gel actif → toute **nouvelle demande** de ce canal est refusée avec message dédié ;
- Ne bloque **pas** la validation / le départ / le retour des demandes déjà en file ;
- État persistant, affiché en temps réel dans la vue Manager.

### 5. Expiration automatique

Une pause VALIDÉ non déclenchée est **avertie à 60 minutes** puis **expirée à 65 minutes**
après sa validation (remise en file d'attente ; traitée à chaque opération, comme dans
la version Apps Script).

---

## Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port d'écoute du serveur |
| `GCHAT_WEBHOOK_URL` | *(vide)* | Webhook de l'espace Google Chat (notifications désactivées si vide) |
| `TIMEZONE` | `Europe/Paris` | Fuseau des horodatages affichés (ex. `Indian/Antananarivo`) |
| `MANAGER_PIN` | `202420252026` | PIN initial au tout premier démarrage (stocké haché ensuite) |
| `DATA_DIR` | `./data` | Répertoire du fichier de données |

## API REST

Toutes les fonctions de l'ancienne `Code.gs` sont exposées en `POST /api/<fonction>`
avec un corps `{"args": [...]}` et l'entête `X-Agent-Email` (identité). Réponse :
`{"ok": true, "data": <résultat>}` ou `{"ok": false, "message": ...}`.
Santé : `GET /healthz`.

Fonctions disponibles : `getAgentRequests`, `setAgentStatus`, `requestPause`,
`startPause`, `endPause`, `cancelPause`, `getPauseFreezeState`, `getManagerData`,
`getDashboardData`, `getAllPendingRequests`, `verifyManagerPin`, `validatePauseRequest`,
`undoValidation`, `forceEndPause`, `deletePauseRequest`, `togglePauseFreeze`.

---

## Déploiement via GitHub

### Render (recommandé — Blueprint prêt à l'emploi)

1. Sur Render : **New → Blueprint**, sélectionner le dépôt GitHub `Gestion-de-Pause`
   (`render.yaml` est détecté automatiquement).
2. Renseigner la variable `GCHAT_WEBHOOK_URL` (webhook de l'espace Chat dédié).
3. Déployer. Chaque `git push` sur `main` redéploie automatiquement.
4. L'URL de production est du type `https://gestion-de-pause.onrender.com`
   (affichée par Render après création).

Note : le plan gratuit de Render utilise un disque éphémère — les données
`data/data.json` sont réinitialisées à chaque redéploiement/redémarrage. Pour une
base persistante, utiliser Docker sur un serveur (ci-dessous) ou un plan avec disque.

### Docker (serveur VPS / machine interne)

```bash
docker build -t gestion-de-pause .
docker run -d --name gestion-de-pause -p 3000:3000 \
  -v gestion_data:/app/data \
  -e GCHAT_WEBHOOK_URL="https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…" \
  -e TIMEZONE="Indian/Antananarivo" \
  gestion-de-pause
```

### VPS / machine interne (sans Docker)

```bash
git clone https://github.com/lera-quelin/Gestion-de-Pause.git
cd Gestion-de-Pause
npm install --omit=dev
npm start           # ou : pm2 start server.js --name gestion-de-pause
```

## Lancer en local

```bash
npm install
npm start
# Interface : http://localhost:3000
```

## Migration des données Google Sheets (optionnel)

1. Ouvrir l'ancienne feuille : feuille principale → **Fichier → Télécharger → CSV** ;
   feuille « Statuts Agents » → CSV.
2. Avant le premier démarrage (ou hors production) :
   ```bash
   node scripts/import-csv.js <demandes.csv> [statuts_agents.csv]
   ```
Les doublons d'ID sont ignorés ; l'import est fusionnable plusieurs fois.

## PIN manager

PIN initial au premier démarrage : `202420252026` (stocké uniquement haché SHA-256).
**Le changer immédiatement après la mise en production :**

```bash
node scripts/set-pin.js <nouveau_pin>
```

---

## Notes de sécurité

- Le webhook Google Chat n'est plus en dur dans le code : uniquement la variable
  d'environnement `GCHAT_WEBHOOK_URL`. Ne jamais la commiter (`.env` est ignoré par git).
- Le PIN manager n'est jamais stocké en clair (SHA-256).
- L'identité agent est déclarée par le client (`X-Agent-Email`) : comme dans la version
  Apps Script, la protection des actions manager repose sur le PIN. Pour durcir,
  placer l'application derrière un SSO/proxy ou restreindre l'accès réseau.
- Ne jamais publier ce dépôt en public sans avoir renouvelé le webhook et le PIN.

## Annexe — version Apps Script historique

`Code.gs` et `index.html` à la racine correspondent à la version Google Apps Script
(Web App `doGet`, Google Sheets, `google.script.run`). Ils ne sont plus déployés ;
ils sont conservés pour référence et pour l'import de données
(`scripts/import-csv.js` accepte les exports CSV de la feuille Google).
