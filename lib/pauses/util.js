import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

export const TIMEZONE = globalThis.process?.env?.TIMEZONE || 'Indian/Antananarivo';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

/**
 * Hashes a PIN/password with scrypt and a per-hash random salt.
 */
export function hashPin(pin) {
  const value = String(pin ?? '');
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(value, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

/**
 * Constant-time verification against a stored scrypt hash.
 */
export function verifyPinHash(pin, storedHash) {
  if (!pin || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (!salt.length || !expected.length) return false;
  const derived = crypto.scryptSync(String(pin), salt, expected.length, SCRYPT_PARAMS);
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Constant-time equality check for two arbitrary strings (used for env PIN check).
 */
export function safeEqualString(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Generates an opaque URL-safe random bearer token.
 */
export function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Cleans raw Unix timestamps (Date | number | string) to integer milliseconds.
 */
export function cleanUnix(rawUnix) {
  if (rawUnix instanceof Date) return rawUnix.getTime();
  if (typeof rawUnix === 'number' && Number.isFinite(rawUnix)) return Math.trunc(rawUnix);
  return parseInt(String(rawUnix ?? '').replace(/[^0-9]/g, ''), 10) || 0;
}

function tzOffsetMs(ts, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const p = {};
  dtf.formatToParts(new Date(ts)).forEach((x) => {
    p[x.type] = x.value;
  });
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ts;
}

function zonedTimeToMs(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset1 = tzOffsetMs(guess, tz);
  const offset2 = tzOffsetMs(guess - offset1, tz);
  return guess - offset2;
}

/**
 * Parses "dd/MM/yyyy HH:mm:ss" in TIMEZONE to a Date object.
 */
export function parseCustomDate(dateStr, tz = TIMEZONE) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const parts = dateStr.trim().split(' ');
  if (parts.length < 2) return null;
  const dateParts = parts[0].split('/');
  const timeParts = parts[1].split(':');
  if (dateParts.length < 3 || timeParts.length < 3) return null;
  const y = parseInt(dateParts[2], 10);
  const mo = parseInt(dateParts[1], 10);
  const d = parseInt(dateParts[0], 10);
  const h = parseInt(timeParts[0], 10);
  const mi = parseInt(timeParts[1], 10);
  const s = parseInt(timeParts[2], 10);
  if ([y, mo, d, h, mi, s].some((n) => Number.isNaN(n))) return null;
  const ms = zonedTimeToMs(y, mo, d, h, mi, s, tz);
  return Number.isNaN(ms) ? null : new Date(ms);
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Formats a Date as "dd/MM/yyyy HH:mm:ss" in TIMEZONE.
 */
export function formatDateTime(date, tz = TIMEZONE) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const p = {};
  dtf.formatToParts(date).forEach((x) => {
    p[x.type] = x.value;
  });
  return `${pad2(+p.day)}/${pad2(+p.month)}/${p.year} ${pad2(+p.hour)}:${pad2(+p.minute)}:${pad2(+p.second)}`;
}

/**
 * Formats a Date as "dd/MM/yyyy" in TIMEZONE.
 */
export function formatDate(date, tz = TIMEZONE) {
  return formatDateTime(date, tz).split(' ')[0];
}

/**
 * Validates and trims short user text input.
 */
export function sanitizeText(value, maxLen = 80) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Checks whether an email address is syntactically plausible.
 */
export function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (trimmed.length < 5 || trimmed.length > 160) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(trimmed);
}

/**
 * Derives display agent name from corporate email ("prenom.nom@..." -> "PRENOM NOM").
 */
export function emailToAgentName(email) {
  const local = sanitizeText(String(email ?? '').split('@')[0], 80);
  if (!local) return 'AGENT INCONNU';
  return local.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
}
