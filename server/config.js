// config.js — load / save / merge config.json, with first-run defaults
import { readJson, writeJson, CONFIG_PATH, ensureDirs } from './store.js';

export const DEFAULT_CONFIG = {
  server: { host: '127.0.0.1', port: 7788 },
  // Inference providers. Each entry: { label, type: 'tinfoil'|'openai-compat',
  // baseUrl, apiKey, models }. Personas reference a provider by its key here
  // ('fireworks', 'deepinfra', ...). Add or remove entries in Settings; the
  // registry is sent whole on save. 'openai-compat' as a persona provider value
  // keeps the old meaning: a per-persona baseUrl not managed here.
  providers: {
    tinfoil: {
      label: 'Tinfoil (attested)',
      type: 'tinfoil',
      apiKey: '',
      // All open-weight models served in Tinfoil's attested enclaves.
      // Catalog: https://docs.tinfoil.sh/models/chat — edit freely.
      verify: true,
      models: [
        'gpt-oss-120b',
        'deepseek-v4-1-flash',
        'glm-5-3',
        'kimi-k3-1-pro',
        'gemma4-31b',
        'llama3-3-70b',
      ],
    },
    fireworks: {
      label: 'Fireworks',
      type: 'openai-compat',
      baseUrl: 'https://api.fireworks.ai/inference/v1',
      apiKey: '',
      // Model ids from fireworks.ai (accounts/fireworks/models/...).
      // GLM 5.2 there is the batch-invariant route — deterministic at temperature 0.
      models: [],
    },
    deepinfra: {
      label: 'DeepInfra',
      type: 'openai-compat',
      baseUrl: 'https://api.deepinfra.com/v1/openai',
      apiKey: '',
      models: [],
    },
  },
  execution: {
    // 'sudo'  — run everything as the dedicated agent Unix account (the design principle)
    // 'direct'— run as this process' user (dev / testing)
    // 'auto'  — probe sudo, fall back to direct
    mode: 'auto',
    user: 'librecode',
    workdir: '',
    timeoutMs: 180000,
    maxOutputChars: 200000,
    // per-session cap of simultaneously running background shell tasks
    maxBackgroundTasks: 8,
  },
  mcpServers: {},
  defaults: { maxSteps: 32 },
};

export function deepMerge(base, extra) {
  if (Array.isArray(base) || Array.isArray(extra) || base === null || extra === null
    || typeof base !== 'object' || typeof extra !== 'object') {
    return extra === undefined ? base : extra;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

export function loadConfig() {
  ensureDirs();
  const existing = readJson(CONFIG_PATH);
  const cfg = existing ? deepMerge(DEFAULT_CONFIG, existing) : structuredClone(DEFAULT_CONFIG);
  migrateLegacyTinfoil(cfg);
  return cfg;
}

// Pre-registry configs kept the Tinfoil key at cfg.tinfoil. Fold it into
// cfg.providers.tinfoil once, then drop the legacy key so it is never saved back.
function migrateLegacyTinfoil(cfg) {
  const legacy = cfg.tinfoil;
  if (!legacy) return;
  cfg.providers = cfg.providers || {};
  cfg.providers.tinfoil = { ...cfg.providers.tinfoil };
  if (legacy.apiKey && !cfg.providers.tinfoil.apiKey) cfg.providers.tinfoil.apiKey = legacy.apiKey;
  if (Array.isArray(legacy.models) && legacy.models.length) cfg.providers.tinfoil.models = legacy.models;
  delete cfg.tinfoil;
}

export function saveConfig(cfg) {
  writeJson(CONFIG_PATH, cfg);
}

export function publicConfig(cfg) {
  const c = structuredClone(cfg);
  if (c.providers) {
    for (const entry of Object.values(c.providers)) {
      if (entry && entry.apiKey) {
        entry.apiKey = `••••${String(entry.apiKey).slice(-4)}`;
        entry.hasApiKey = true;
      } else if (entry) {
        entry.hasApiKey = false;
      }
    }
  }
  return c;
}
