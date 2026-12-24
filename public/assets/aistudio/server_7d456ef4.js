'use strict';
/**
 * Serveur Node.js autonome — remplace l'App Web Google Apps Script (doGet).
 * - Sert index.html (identique au fichier du dépôt) en injectant le shim
 *   /app-shim.js qui émule google.script.run via l'API REST /api/<fonction>.
 * - Expose les 16 fonctions de Code.gs sur POST /api/:fonction.
 * - Les appels sont sérialisés (mutex global) : équivalent du LockService.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');

const store = require('./lib/store');
const apiAgent = require('./lib/api-agent');
const apiManager = require('./lib/api-manager');

const API = Object.assign({}, apiAgent, apiManager);
const INDEX_FILE = path.join(__dirname, 'index.html');
const SHIM_TAG = '<script src="/app-shim.js"></script>';

store.load();

const app = express();
app.use(express.json({ limit: '256kb' }));

/* --- Santé (Render/Docker healthcheck) --- */
app.get('/healthz', (req, res) => res.json({ ok: true }));

/* --- Shim d'émulation google.script.run --- */
app.get('/app-shim.js', (req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, 'public', 'app-shim.js'));
});

/* --- Frontend : index.html du dépôt + injection du shim (index.html inchangé) --- */
function renderIndex() {
  let html = fs.readFileSync(INDEX_FILE, 'utf8');
  if (!html.includes('/app-shim.js')) {
    if (html.includes('</head>')) {
      html = html.replace('</head>', SHIM_TAG + '\n</head>');
    } else {
      html = SHIM_TAG + '\n' + html;
    }
  }
  return html;
}
app.get(['/', '/index.html'], (req, res) => {
  try {
    res.type('html').send(renderIndex());
  } catch (e) {
    res.status(500).send('index.html introuvable à la racine du projet : ' + e.message);
  }
});

/* --- API REST : POST /api/<fonction>  body {"args": [...]}  --- */
let chain = Promise.resolve(); // mutex global — équivaut au LockService Apps Script

app.post('/api/:fn', (req, res) => {
  const fn = String(req.params.fn);
  if (!Object.prototype.hasOwnProperty.call(API, fn)) {
    return res.status(404).json({ ok: false, message: 'Fonction inconnue : ' + fn });
  }
  const args = Array.isArray(req.body && req.body.args) ? req.body.args : [];
  const email = String(req.get('X-Agent-Email') || '').trim();

  chain = chain.then(async () => {
    try {
      const result = await API[fn](...args, { email: email });
      return res.json({ ok: true, data: result === undefined ? null : result });
    } catch (e) {
      console.error('[api]', fn, '->', e && e.message ? e.message : e);
      return res.json({ ok: false, message: e && e.message ? e.message : String(e) });
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Gestion des Pauses — serveur Node.js démarré (port ' + PORT + ', tz ' + (process.env.TIMEZONE || 'Europe/Paris') + ')');
  console.log('Données : ' + store.DATA_FILE);
  if (!process.env.GCHAT_WEBHOOK_URL) {
    console.log('GCHAT_WEBHOOK_URL non définie : notifications Google Chat désactivées.');
  }
});
