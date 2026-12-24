'use strict';
/**
 * Migration depuis Google Sheets : importe les exports CSV de l'ancienne base.
 * Usage :
 *   node scripts/import-csv.js <demandes.csv> [statuts.csv]
 *  - demandes.csv : export CSV de la feuille principale (14 colonnes)
 *  - statuts.csv  : export CSV de la feuille "Statuts Agents" (Email, Nom Agent, Statut Canal)
 * Les lignes sont fusionnées aux données existantes (doublons d'ID ignorés).
 */
const fs = require('fs');
const path = require('path');
const store = require(path.join(__dirname, '..', 'lib', 'store'));
const util = require(path.join(__dirname, '..', 'lib', 'util'));

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

const args = process.argv.slice(2);
if (!args[0]) {
  console.error('Usage : node scripts/import-csv.js <demandes.csv> [statuts.csv]');
  process.exit(1);
}

const data = store.load();
const demandes = parseCsv(fs.readFileSync(args[0], 'utf8'));
let imported = 0, skipped = 0;

const existingIds = new Set(data.requests.map(r => String(r.id).trim()));
demandes.forEach((cells, idx) => {
  if (idx === 0) return; // ligne d'entête
  const c = cells.map(v => (v === undefined ? '' : String(v)));
  if (!c[0] && !c[2]) return;
  const id = String(c[0] || '').trim();
  if (id && existingIds.has(id)) { skipped++; return; }
  data.requests.push(store.newRow({
    id: id,
    timestamp: c[1] || '',
    agentName: c[2] || '',
    pauseType: c[3] || '',
    status: c[4] || '',
    threadName: c[5] || '',
    startTxt: c[6] || '',
    endTxt: c[7] || '',
    startUnix: util.cleanUnix(c[8]),
    endUnix: util.cleanUnix(c[9]),
    messageName: c[10] || '',
    agentStatus: c[11] || 'Chat',
    validationUnix: util.cleanUnix(c[12]) ? String(util.cleanUnix(c[12])) : '',
    expirationStatus: c[13] || ''
  }));
  imported++;
});

if (args[1]) {
  const statuts = parseCsv(fs.readFileSync(args[1], 'utf8'));
  statuts.forEach((cells, idx) => {
    if (idx === 0) return;
    const c = cells.map(v => (v === undefined ? '' : String(v)));
    const email = (c[0] || '').trim().toLowerCase();
    if (!email) return;
    data.agents[email] = { name: c[1] || util.emailToAgentName(email), canal: c[2] || 'Chat' };
  });
}

store.save();
console.log('Import terminé : ' + imported + ' demande(s) importée(s), ' + skipped + ' doublon(s) ignoré(s).');
console.log('Base : ' + store.DATA_FILE);
