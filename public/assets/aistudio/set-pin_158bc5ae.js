'use strict';
/**
 * Change le PIN manager (stocké haché SHA-256 dans data/data.json).
 * Usage : node scripts/set-pin.js <nouveau_pin>
 */
const path = require('path');
const store = require(path.join(__dirname, '..', 'lib', 'store'));
const util = require(path.join(__dirname, '..', 'lib', 'util'));

const pin = String(process.argv[2] || '').trim();
if (!pin || pin.length < 4) {
  console.error('Usage : node scripts/set-pin.js <nouveau_pin>  (4 caractères minimum)');
  process.exit(1);
}
const data = store.load();
data.props.MANAGER_PIN_HASH = util.hashString(pin);
store.save();
console.log('PIN manager mis à jour (stocké uniquement haché SHA-256).');
