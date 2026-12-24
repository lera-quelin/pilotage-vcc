'use strict';
/**
 * Utilitaires — portage fidèle des helpers Code.gs
 * (hashString, cleanUnix, parseCustomDate, formatage des dates, identité agent)
 */
const crypto = require('crypto');

const TIMEZONE = process.env.TIMEZONE || 'Europe/Paris';

/**
 * SHA-256 hexadécimal — équivalent exact de
 * Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str) + formatage Code.gs.
 */
function hashString(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');
}

/** Portage de cleanUnix() : Date | number | string -> entier (0 si vide/invalide). */
function cleanUnix(rawUnix) {
  if (rawUnix instanceof Date) return rawUnix.getTime();
  if (typeof rawUnix === 'number') return rawUnix;
  return parseInt(String(rawUnix).replace(/[^0-9]/g, ''), 10) || 0;
}

/** Décalage (ms) du fuseau tz à l'instant ts. */
function tzOffsetMs(ts, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  const p = {};
  dtf.formatToParts(new Date(ts)).forEach(x => { p[x.type] = x.value; });
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ts;
}

/**
 * Epoch (ms) correspondant à un horaire "murale" (composants locales) dans le fuseau tz.
 * Équivalent JS de new Date(y, mo-1, d, h, mi, s) construit dans la tz du script Apps Script.
 */
function zonedTimeToMs(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset1 = tzOffsetMs(guess, tz);
  const offset2 = tzOffsetMs(guess - offset1, tz);
  return guess - offset2;
}

/**
 * Portage de parseCustomDate() : "dd/MM/yyyy HH:mm:ss" -> Date,
 * construite dans le fuseau TIMEZONE (comme dans la tz du script Apps Script).
 */
function parseCustomDate(dateStr, tz) {
  tz = tz || TIMEZONE;
  if (!dateStr || typeof dateStr !== 'string') return null;
  const parts = dateStr.split(' ');
  if (parts.length < 2) return null;
  const dateParts = parts[0].split('/');
  const timeParts = parts[1].split(':');
  if (dateParts.length < 3 || timeParts.length < 3) return null;
  const ms = zonedTimeToMs(
    parseInt(dateParts[2], 10), parseInt(dateParts[1], 10), parseInt(dateParts[0], 10),
    parseInt(timeParts[0], 10), parseInt(timeParts[1], 10), parseInt(timeParts[2], 10), tz
  );
  return isNaN(ms) ? null : new Date(ms);
}

function pad2(n) { return n < 10 ? '0' + n : String(n); }

/**
 * Portage de Utilities.formatDate(date, tz, "dd/MM/yyyy HH:mm:ss").
 */
function formatDateTime(date, tz) {
  tz = tz || TIMEZONE;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  const p = {};
  dtf.formatToParts(date).forEach(x => { p[x.type] = x.value; });
  return pad2(+p.day) + '/' + pad2(+p.month) + '/' + p.year + ' ' + pad2(+p.hour) + ':' + pad2(+p.minute) + ':' + pad2(+p.second);
}

/** "dd/MM/yyyy" dans le fuseau — portage de Utilities.formatDate(..., "dd/MM/yyyy"). */
function formatDate(date, tz) {
  return formatDateTime(date, tz).split(' ')[0];
}

/** Portage de la dérivation du nom agent depuis l'email de session Apps Script. */
function emailToAgentName(email) {
  return String(email || '').split('@')[0].replace(/\./g, ' ').toUpperCase();
}

module.exports = {
  TIMEZONE,
  hashString,
  cleanUnix,
  parseCustomDate,
  formatDateTime,
  formatDate,
  emailToAgentName
};
