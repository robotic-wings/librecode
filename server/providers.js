// providers.js — model access. Any provider registered in Settings: Tinfoil
// (attested, private), or any OpenAI-compatible endpoint serving open-weight
// models (Fireworks / DeepInfra / vLLM / ollama / llama.cpp / LM Studio).
// Closed-source model families are hard-rejected, by design.
import { randomUUID } from 'node:crypto';
import { TinfoilAI } from 'tinfoil';
import { ApiError } from './i18n.js';

// Open-weight only. gpt-oss (OpenAI's open-weight release) is allowed; the closed
// GPT/ChatGPT/o-series, Claude, Gemini, Bard, Copilot families are not.
const CLOSED_PATTERNS = [
  /(^|[^a-z0-9])gpt-\d/i,
  /(^|[^a-z0-9])chatgpt/i,
  /(^|[^a-z0-9])o[134]([^a-z0-9]|$)/i,
  /(^|[^a-z0-9])claude([^a-z0-9]|$)/i,
  /(^|[^a-z0-9])gemini([^a-z0-9]|$)/i,
  /(^|[^a-z0-9])bard([^a-z0-9]|$)/i,
  /(^|[^a-z0-9])copilot([^a-z0-9]|$)/i,
];

export function assertOpenModel(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (CLOSED_PATTERNS.some((r) => r.test(m))) {
    throw new ApiError('err.model.closed', { model: modelId });
  }
}

// ---- chunk normalization shared by both providers ----
async function* yieldCompletionEvents(chunks) {
  // Tool calls are told apart by `index`, the way OpenAI streams them: the
  // chunks of one call repeat its index and only the first carries its id.
  // Two sloppier shapes must not merge two calls into one garbage block (the
  // model then retries forever on "invalid JSON args"): a provider that sends
  // no index at all, and one that reuses an index for its next call. An id
  // stays with one call for its whole life, so a NEW id on an index that
  // already carries one means a new call.
  const slots = []; // in order of first appearance: { id, name, args }
  const byIndex = new Map(); // index -> the slot currently receiving that index's chunks
  for await (const chunk of chunks) {
    const choice = chunk?.choices?.[0];
    if (!choice) continue;
    const d = choice.delta ?? choice.message ?? {};
    const reasoning = d.reasoning ?? d.reasoning_content ?? null;
    if (typeof reasoning === 'string' && reasoning) {
      yield { type: 'delta', kind: 'reasoning', text: reasoning };
    }
    if (typeof d.content === 'string' && d.content) {
      yield { type: 'delta', kind: 'text', text: d.content };
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const i = tc.index ?? 0;
        let acc = byIndex.get(i);
        if (!acc || (tc.id && acc.id && tc.id !== acc.id)) {
          acc = { id: '', name: '', args: '' };
          slots.push(acc);
          byIndex.set(i, acc);
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name = acc.name || tc.function.name;
        if (tc.function?.arguments) acc.args += tc.function.arguments;
      }
    }
  }
  for (const acc of slots) {
    let args;
    try { args = acc.args ? JSON.parse(acc.args) : {}; } catch { args = acc.args; }
    yield {
      type: 'tool_call',
      call: { id: acc.id || `call_${randomUUID().slice(0, 8)}`, name: acc.name, args },
    };
  }
  yield { type: 'done' };
}

function buildBody(persona, { messages, tools, toolChoice }) {
  const s = persona.sampling || {};
  const body = {
    model: persona.model,
    messages,
    stream: true,
    temperature: s.temperature,
    top_p: s.topP,
    max_tokens: s.maxTokens,
    seed: s.seed,
    stop: s.stop,
  };
  if (Array.isArray(s.stop)) body.stop = s.stop;
  if (tools?.length) body.tools = tools;
  // forced function calling (e.g. the shoes critics draft submits its turn
  // through one function) — the OpenAI object form: { type: 'function', function: { name } }
  if (tools?.length && toolChoice) body.tool_choice = toolChoice;
  Object.assign(body, s.extra || {});
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

export class TinfoilProvider {
  constructor(cfg) {
    this.cfg = cfg || {};
    this.client = null;
    this.error = null;
  }

  async getClient() {
    if (this.client) return this.client;
    const apiKey = this.cfg.apiKey || process.env.TINFOIL_API_KEY;
    if (!apiKey) throw new Error('No Tinfoil API key. Set it in Settings (or TINFOIL_API_KEY).');
    // TinfoilAI verifies the enclave's attestation on every connection and refuses
    // to send data if verification fails — this is the privacy backbone.
    this.client = new TinfoilAI({ apiKey });
    return this.client;
  }

  reset() { this.client = null; }

  async *chat(persona, { messages, tools, toolChoice, signal }) {
    assertOpenModel(persona.model);
    try {
      const stream = await this.createStream(persona, { messages, tools, toolChoice }, signal);
      yield* yieldCompletionEvents(stream);
    } catch (e) {
      // tinfoil SDK 1.4.0 bug: its KeyConfigMismatchError recovery re-attests and
      // rebuilds the transport (bound to a possibly different ATC router origin)
      // but never rebuilds its inner OpenAI client, whose baseURL still points at
      // the previous router. Every later request is then refused with
      // "bound to the verified enclave/proxy" until the client is recreated.
      // Recovery: drop the cached TinfoilAI entirely (fresh attestation on next
      // use) and retry the turn once.
      if (signal?.aborted || !this.isStaleBinding(e)) throw e;
      this.reset();
      const stream = await this.createStream(persona, { messages, tools, toolChoice }, signal);
      yield* yieldCompletionEvents(stream);
    }
  }

  isStaleBinding(e) {
    const cause = String(e?.cause?.message || '');
    const msg = String(e?.message || '');
    return /bound to the verified enclave/.test(cause) || /bound to the verified enclave/.test(msg);
  }

  async createStream(persona, { messages, tools, toolChoice }, signal) {
    const client = await this.getClient();
    const body = buildBody(persona, { messages, tools, toolChoice });
    // OpenAI-style client: create(body, requestOptions) supports abort signals.
    return client.chat.completions.create(body, signal ? { signal } : undefined);
  }
}

export class OpenAICompatProvider {
  async *chat(persona, { messages, tools, toolChoice, signal }) {
    assertOpenModel(persona.model);
    if (!persona.baseUrl) throw new Error('openai-compat persona needs a baseUrl (e.g. http://127.0.0.1:8000/v1)');
    const url = persona.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const headers = { 'content-type': 'application/json' };
    if (persona.apiKey || persona.sampling?.apiKey) {
      headers.authorization = `Bearer ${persona.apiKey || persona.sampling.apiKey}`;
    }
    const body = buildBody(persona, { messages, tools, toolChoice });
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`provider ${res.status}: ${text.slice(0, 2000)}`);
    }
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('application/json')) {
      // server ignored stream:true — single JSON completion
      const json = await res.json();
      yield* yieldCompletionEvents([json]);
      return;
    }
    // SSE stream
    yield* yieldCompletionEvents(sseLines(res));
  }
}

async function* sseLines(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      try { yield JSON.parse(payload); } catch { /* skip malformed frame */ }
    }
  }
}

export function createProviderManager() {
  const compat = new OpenAICompatProvider();
  let registry = {}; // provider id -> config entry from Settings
  // one TinfoilProvider per tinfoil-type entry, each with its own key/models;
  // a second tinfoil entry is a second account, not a view of the first
  const tinfoilById = new Map();
  // legacy: a persona may say provider 'tinfoil' when no registry entry exists
  const bareTinfoil = new TinfoilProvider(null);
  return {
    setConfig(cfg) {
      registry = cfg?.providers || {};
      tinfoilById.clear();
      for (const [id, pc] of Object.entries(registry)) {
        if (pc?.type === 'tinfoil') tinfoilById.set(id, new TinfoilProvider(pc));
      }
      bareTinfoil.reset();
    },
    // a provider id this hub can route: registry entry or one of the builtins.
    // Used by session-level teacher validation so a typo fails at save time
    // instead of surfacing as a provider error mid-draft.
    knownProvider(pid) {
      return pid === 'openai-compat' || pid === 'tinfoil' || !!registry[pid];
    },
    async *chat(persona, opts) {
      const pid = persona.provider || 'tinfoil';
      // legacy value: per-persona OpenAI-compatible endpoint, not managed in Settings
      if (pid === 'openai-compat') { yield* compat.chat(persona, opts); return; }
      if (pid === 'tinfoil') {
        // registry entry wins; without one, fall back to env-key tinfoil
        const tf = tinfoilById.get('tinfoil') || bareTinfoil;
        if (tf === bareTinfoil && !tf.cfg) tf.cfg = {};
        yield* tf.chat(persona, opts);
        return;
      }
      const pc = registry[pid];
      if (!pc) {
        throw new Error(
          `Unknown inference provider "${pid}". Add it in Settings (providers), or use "openai-compat" with a persona-level baseUrl.`,
        );
      }
      if (pc.type === 'tinfoil') { yield* tinfoilById.get(pid).chat(persona, opts); return; }
      // named OpenAI-compatible provider: registry supplies baseUrl; a persona-level
      // apiKey (if set) still wins so one entry can serve multiple keys
      if (!pc.baseUrl) {
        throw new Error(`Provider "${pid}" has no baseUrl. Set it in Settings, Inference providers.`);
      }
      const merged = { ...persona, baseUrl: pc.baseUrl };
      if (!merged.apiKey && !merged.sampling?.apiKey) merged.apiKey = pc.apiKey;
      yield* compat.chat(merged, opts);
    },
  };
}
