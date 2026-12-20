// store.js — paths and atomic JSON file storage
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// LIBRECODE_HOME lets tests / users relocate config.json + data/ elsewhere.
export const HOME = process.env.LIBRECODE_HOME
  ? path.resolve(process.env.LIBRECODE_HOME)
  : PROJECT_ROOT;

export const DATA_DIR = path.join(HOME, 'data');
export const CONFIG_PATH = path.join(HOME, 'config.json');

export const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

export function ensureDirs() {
  for (const d of [HOME, DATA_DIR,
    path.join(DATA_DIR, 'sessions'),
    path.join(DATA_DIR, 'personas'),
    path.join(DATA_DIR, 'templates')]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

export function listJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dir, f)))
    .filter((v) => v != null);
}

export function deleteFile(file) {
  try { fs.unlinkSync(file); } catch { /* ignore */ }
}
