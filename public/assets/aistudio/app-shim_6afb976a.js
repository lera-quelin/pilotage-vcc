/**
 * Shim d'émulation google.script.run — injecté dans index.html au serving.
 * Le frontend Apps Script d'origine reste inchangé : chaque appel
 *   google.script.run.withSuccessHandler(f).withFailureHandler(g).fn(args)
 * est converti en POST /api/fn {"args":[...]} avec l'entête X-Agent-Email.
 * L'identité agent (email) est demandée une fois et stockée en localStorage.
 */
(function () {
  'use strict';

  var KEY = 'gdp_agent_email';
  var IDENTITY_FNS = ['getAgentRequests', 'setAgentStatus', 'requestPause'];

  function getEmail() {
    try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; }
  }
  function setEmail(v) {
    try { localStorage.setItem(KEY, v); } catch (e) {}
  }
  window.GDP_setIdentity = function (email) {
    setEmail(String(email || '').trim());
  };

  /* --- Overlay d'identification (construit à la demande) --- */
  var overlayEl = null;
  var inputEl = null;
  var errorEl = null;
  var waiters = [];

  function ensureOverlay() {
    if (overlayEl) return;
    overlayEl = document.createElement('div');
    overlayEl.style.cssText = 'position:fixed;inset:0;z-index:99999;display:none;align-items:center;justify-content:center;background:rgba(2,6,23,.75);backdrop-filter:blur(2px)';
    overlayEl.innerHTML =
      '<div style="background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:16px;padding:24px;width:320px;max-width:90vw;font-family:inherit;box-shadow:0 20px 50px rgba(0,0,0,.5)">' +
      '<div style="font-weight:700;font-size:15px;margin-bottom:6px">Identification</div>' +
      '<div style="font-size:12px;color:#94a3b8;margin-bottom:12px">Entrez votre email professionnel — votre nom d\'agent en est dérivé (comme avec le compte Google).</div>' +
      '<input id="gdp-email-input" type="text" placeholder="prenom.nom@exemple.fr" autocomplete="off" ' +
      'style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #475569;background:#1e293b;color:#e2e8f0;font-size:13px;outline:none" />' +
      '<div id="gdp-email-error" style="color:#f87171;font-size:11px;margin-top:6px;display:none"></div>' +
      '<button id="gdp-email-ok" type="button" ' +
      'style="width:100%;margin-top:12px;padding:10px;border-radius:10px;border:0;background:#2563eb;color:#fff;font-weight:700;font-size:13px;cursor:pointer">Valider</button>' +
      '</div>';
    document.body.appendChild(overlayEl);
    inputEl = overlayEl.querySelector('#gdp-email-input');
    errorEl = overlayEl.querySelector('#gdp-email-error');
    overlayEl.querySelector('#gdp-email-ok').addEventListener('click', submitIdentity);
    inputEl.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') submitIdentity(); });
  }

  function submitIdentity() {
    var v = String(inputEl.value || '').trim();
    if (!v) {
      errorEl.textContent = 'Email requis.';
      errorEl.style.display = 'block';
      return;
    }
    setEmail(v);
    overlayEl.style.display = 'none';
    var list = waiters; waiters = [];
    list.forEach(function (cb) { try { cb(); } catch (e) {} });
  }

  function askIdentity(cb) {
    ensureOverlay();
    if (cb) waiters.push(cb);
    errorEl.style.display = 'none';
    inputEl.value = getEmail();
    overlayEl.style.display = 'flex';
    try { inputEl.focus(); } catch (e) {}
  }

  /* --- Pastille d'identité (bas gauche) : clic pour changer d'identité --- */
  document.addEventListener('DOMContentLoaded', function () {
    try {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99998;padding:3px 8px;border-radius:999px;border:1px solid rgba(148,163,184,.4);background:rgba(15,23,42,.6);color:#94a3b8;font-size:10px;cursor:pointer;opacity:.75';
      function refresh() { chip.textContent = getEmail() ? ('Identité : ' + getEmail()) : 'Identité non définie'; }
      chip.addEventListener('click', function () {
        askIdentity(function () { location.reload(); });
      });
      refresh();
      document.body.appendChild(chip);
    } catch (e) {}
  });

  /* --- Appel REST --- */
  function post(fn, args, email) {
    return fetch('/api/' + fn, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Email': email || '' },
      body: JSON.stringify({ args: args })
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.ok) return { ok: true, data: j.data };
        return { ok: false, message: (j && j.message) || ('Erreur ' + fn) };
      })
      .catch(function (e) {
        return { ok: false, message: (e && e.message) || 'Réseau indisponible' };
      });
  }

  /* --- Émulation de google.script.run (chaînage identique à l'API Google) --- */
  function makeRunner(state) {
    return new Proxy({}, {
      get: function (t, prop) {
        if (prop === 'withSuccessHandler') {
          return function (f) { return makeRunner(Object.assign({}, state, { success: f })); };
        }
        if (prop === 'withFailureHandler') {
          return function (f) { return makeRunner(Object.assign({}, state, { failure: f })); };
        }
        if (prop === 'withUserObject') {
          return function (u) { return makeRunner(Object.assign({}, state, { user: u })); };
        }
        return function () {
          var args = Array.prototype.slice.call(arguments);
          var fnName = String(prop);
          var run = function () {
            return post(fnName, args, getEmail()).then(function (r) {
              if (r.ok) {
                if (state.success) state.success(r.data, state.user);
              } else {
                if (state.failure) state.failure(new Error(r.message), state.user);
              }
            });
          };
          if (IDENTITY_FNS.indexOf(fnName) !== -1 && !getEmail()) {
            askIdentity(run);
            return;
          }
          run();
        };
      }
    });
  }

  window.google = { script: { run: makeRunner({}) } };
})();
