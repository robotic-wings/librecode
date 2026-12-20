// i18n.js — server-side localization of API error messages. Reads the exact
// same JSON packs the frontend fetches from /locales, so both ends share one
// source of truth. Language is negotiated from the request's Accept-Language
// header; English is both the default and the fallback, so a missing key,
// missing pack, or missing header degrades to the pre-i18n English errors.
import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_DIR } from './store.js';

const LANGUAGES = ['en', 'zh-CN'];
const FALLBACK = 'en';

// packs load once at boot; a pack that fails to load is simply absent and the
// fallback chain covers it
const PACKS = new Map();
for (const id of LANGUAGES) {
  try {
    PACKS.set(id, JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'locales', `${id}.json`), 'utf8')));
  } catch { /* broken install: English fallback still works */ }
}

export function translate(lang, key, params) {
  const pack = PACKS.get(lang) || {};
  const fallback = PACKS.get(FALLBACK) || {};
  let text;
  if (key in pack) text = pack[key];
  else if (key in fallback) text = fallback[key];
  else return key;
  if (params) {
    text = String(text).replace(/\{(\w+)\}/g, (m, k) => (params[k] != null ? String(params[k]) : m));
  }
  return text;
}

// ApiError carries an i18n key (+ params) instead of a finished message. Its
// .message holds the English text, so any code that catches it without i18n in
// scope (transcript notes, logs, unit tests) still reads the original English
// string; the HTTP boundary (wrap in index.js) translates it per request.
export class ApiError extends Error {
  constructor(key, params, status = 400) {
    super(translate(FALLBACK, key, params));
    this.name = 'ApiError';
    this.key = key;
    this.params = params;
    this.status = status;
  }
}

// 'zh' / 'zh-cn' / 'zh-CN' -> zh-CN, 'en-GB' -> en; anything else -> null
function resolveTag(tag) {
  const t = String(tag || '').trim().toLowerCase();
  if (!t || t === '*') return null;
  const exact = LANGUAGES.find((l) => l.toLowerCase() === t);
  if (exact) return exact;
  const base = t.split('-')[0];
  return LANGUAGES.find((l) => l.toLowerCase().startsWith(`${base}-`))
    || LANGUAGES.find((l) => l.toLowerCase() === base)
    || null;
}

export function negotiateLang(req) {
  const header = String(req?.headers?.['accept-language'] || '');
  for (const part of header.split(',')) {
    const hit = resolveTag(part.split(';')[0]);
    if (hit) return hit;
  }
  return FALLBACK;
}

export function tFor(req, key, params) {
  return translate(negotiateLang(req), key, params);
}
