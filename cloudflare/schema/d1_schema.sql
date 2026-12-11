-- ═══ Schéma D1 — Pilotage VCC ═══
-- À exécuter dans Cloudflare D1 Console ou via wrangler

CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_state_key ON state(key);
