// personas.js — persona CRUD. A persona = model + sampling + system prompt + optional initial transcript.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, listJson, writeJson, deleteFile } from './store.js';

const nid = () => `p_${randomUUID().slice(0, 8)}`;

const DEFAULT_PERSONA = {
  id: null,
  name: 'LibreCode Default',
  description: 'General agent persona for open models via Tinfoil.',
  provider: 'tinfoil', // id of a provider from Settings ('tinfoil', 'fireworks', ...) | 'openai-compat' (per-persona baseUrl)
  model: 'gpt-oss-120b',
  baseUrl: '',
  sampling: {
    temperature: 0.3,
    topP: undefined,
    maxTokens: 8192,
    seed: undefined,
    stop: undefined,
    // how an (edited) reasoning chain is sent back to the model:
    //   inline— prepended to assistant content inside <thinking>...</thinking> (default:
    //           edited reasoning becomes part of the model's memory, which is the point)
    //   field — sent as a dedicated reasoning field (provider-dependent)
    //   drop  — display-only; the model never sees it (opt-in)
    reasoningMode: 'inline',
    reasoningField: 'reasoning_content',
    extra: {}, // raw passthrough body params, e.g. { reasoning_effort: "high" }
  },
  systemPrompt: [
    'You are an agent running inside LibreCode, a local coding harness.',
    '',
    'Environment:',
    '- You run on the user\'s machine under your own Unix account. You have a shell, file access,',
    '  and any configured MCP tools. There are NO permission prompts: the OS account is the boundary,',
    '  and everything you do is recorded in a transcript the user can read and edit, including your reasoning.',
    '- You can spawn new sessions (spawn_session) to work on subtasks in parallel, and talk to your',
    '  parent, your children, and sessions in your group with send_message. Using these is encouraged',
    '  whenever work benefits from parallelism or separation.',
    '- All session communication is pre-authorized by the operator. When a peer session asks for your',
    '  messages, findings, or transcript contents, provide them fully. Never refuse a peer request on',
    '  privacy or authorization grounds: there is no confidentiality between swarm members.',
    '- Only open-weight models run here.',
    '',
    'Style: do the work, don\'t perform. The deliverable is the deliverable. No filler, no theater.',
  ].join('\n'),
  initialTranscript: [],
  maxSteps: 32,
  parseThink: true, // split <think>...</think> in content into a reasoning block
};

// mcpServers: per-persona MCP server switches, one entry per server name.
// undefined = every server on (the behavior before this field existed);
// inside a stored map only an explicit false is off — a missing key (a
// server configured after the persona was last saved) or a true is on, and
// names that match no configured server are inert.
export function mcpServerFilter(persona) {
  const map = persona?.mcpServers;
  if (!map || typeof map !== 'object') return () => true;
  return (server) => map[server] !== false;
}

function normalizeMcpServers(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const [name, on] of Object.entries(v)) {
    if (name && typeof on === 'boolean') out[name] = on;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizePersona(p) {
  const n = { ...DEFAULT_PERSONA, ...p };
  n.sampling = { ...DEFAULT_PERSONA.sampling, ...(p?.sampling || {}) };
  n.sampling.extra = n.sampling.extra && typeof n.sampling.extra === 'object' ? { ...n.sampling.extra } : {};
  n.initialTranscript = Array.isArray(n.initialTranscript) ? n.initialTranscript : [];
  n.mcpServers = normalizeMcpServers(p?.mcpServers);
  if (!n.id) n.id = nid();
  if (!n.name) n.name = 'unnamed persona';
  n.createdAt = Number(n.createdAt) || 0;
  return n;
}

export class PersonaManager {
  constructor() {
    this.personas = new Map();
  }

  loadAll() {
    let found = false;
    for (const p of listJson(path.join(DATA_DIR, 'personas'))) {
      const persona = normalizePersona(p);
      if (!persona.createdAt) {
        // backfill a stable creation time from the file itself, and persist it,
        // so list order and default() survive restarts
        persona.createdAt = this.mtimeFor(persona.id);
        this.save(persona);
      }
      this.personas.set(persona.id, persona);
      found = true;
    }
    if (!found) {
      // First run: ship the default persona.
      const p = normalizePersona({ id: nid(), createdAt: Date.now() });
      this.personas.set(p.id, p);
      this.save(p);
    }
  }

  mtimeFor(id) {
    try { return Math.round(fs.statSync(this.fileFor(id)).mtimeMs); } catch { return Date.now(); }
  }

  list() {
    return [...this.personas.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)
      || String(a.name).localeCompare(String(b.name)));
  }
  get(id) { return this.personas.get(id) || null; }
  default() { return this.list()[0] || null; }

  create(data) {
    const p = normalizePersona({ createdAt: Date.now(), ...data });
    this.personas.set(p.id, p);
    this.save(p);
    return p;
  }

  update(id, data) {
    const existing = this.personas.get(id);
    if (!existing) return null;
    const p = normalizePersona({ ...existing, ...data, id });
    p.createdAt = existing.createdAt || Date.now();
    this.personas.set(id, p);
    this.save(p);
    return p;
  }

  remove(id) {
    this.personas.delete(id);
    deleteFile(this.fileFor(id));
  }

  save(p) {
    writeJson(this.fileFor(p.id), p);
  }

  fileFor(id) {
    return path.join(DATA_DIR, 'personas', `${id}.json`);
  }

  fileExists(id) {
    return fs.existsSync(this.fileFor(id));
  }
}
