import fs from 'fs';
import path from 'path';

/**
 * Derives the pause channel strictly from the existing LOT field:
 * - LOT 4 -> 'Chat'
 * - Every other LOT -> 'Mail-Phone'
 */
export function canalFromLot(lot) {
  return /^LOT\s*4\b/i.test(String(lot || '').trim()) ? 'Chat' : 'Mail-Phone';
}

function normalizeSearch(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function extractObjectLiteral(source, name) {
  const match = String(source || '').match(new RegExp(`\\b${name}\\s*=\\s*\\{`));
  if (!match) return null;
  const start = match.index + match[0].lastIndexOf('{');
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Loads the existing agent directory directly from cloudflare/public/assiduite.js
 * (LISTE_ACTIVE_AGENTS) so pause management reuses the existing base with zero duplication.
 */
export function createDirectory(sourcePath = path.join(process.cwd(), 'cloudflare', 'public', 'assiduite.js')) {
  let byId = new Map();
  let list = [];
  let loaded = false;

  function load() {
    if (loaded) return list;
    loaded = true;
    try {
      const src = fs.readFileSync(sourcePath, 'utf8');
      const objectSource = extractObjectLiteral(src, 'LISTE_ACTIVE_AGENTS');
      if (!objectSource) {
        console.warn('[pauses-directory] LISTE_ACTIVE_AGENTS introuvable dans', sourcePath);
        return list;
      }
      // Strip trailing commas before closing braces/brackets so JSON.parse works safely without eval.
      const cleanJson = objectSource.replace(/,\s*([}\]])/g, '$1');
      const raw = JSON.parse(cleanJson);
      const entries = [];
      for (const [id, rec] of Object.entries(raw)) {
        if (!rec || !rec.n) continue;
        const cleanId = String(id).trim();
        const name = String(rec.n).replace(/\s+/g, ' ').trim();
        const lot = String(rec.c || '').replace(/\s+/g, ' ').trim();
        const login = String(rec.l || '').replace(/\s+/g, ' ').trim();
        const workId = String(rec.w || '').trim();
        const canal = canalFromLot(lot);
        const item = {
          id: cleanId,
          name,
          lot,
          canal,
          login,
          workId,
          _search: normalizeSearch(`${name} ${lot} ${login} ${cleanId}`),
        };
        entries.push(item);
        byId.set(cleanId, item);
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
      list = entries;
    } catch (err) {
      console.error('[pauses-directory] Erreur de chargement :', err?.message || err);
    }
    return list;
  }

  function listAgents(query = '') {
    load();
    const q = normalizeSearch(query);
    const filtered = q ? list.filter((a) => a._search.includes(q)) : list;
    return filtered.map(({ id, name, lot, canal, login, workId }) => ({
      id,
      name,
      lot,
      canal,
      login,
      workId,
    }));
  }

  function getAgentById(id) {
    load();
    const found = byId.get(String(id || '').trim());
    if (!found) return null;
    const { id: aid, name, lot, canal, login, workId } = found;
    return { id: aid, name, lot, canal, login, workId };
  }

  function getAgentByName(name) {
    load();
    const target = normalizeSearch(name);
    if (!target) return null;
    const found = list.find((a) => normalizeSearch(a.name) === target);
    if (!found) return null;
    const { id, name: n, lot, canal, login, workId } = found;
    return { id, name: n, lot, canal, login, workId };
  }

  return { load, listAgents, getAgentById, getAgentByName };
}
