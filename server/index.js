// index.js — LibreCode server: REST + WebSocket + static frontend.
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { ensureDirs, PUBLIC_DIR, HOME } from './store.js';
import { loadConfig, saveConfig, deepMerge, publicConfig } from './config.js';
import { PersonaManager } from './personas.js';
import { TemplateManager } from './templates.js';
import { Runner } from './exec.js';
import { ConsentManager } from './consent.js';
import { createProviderManager, assertOpenModel } from './providers.js';
import { McpManager } from './mcp.js';
import { SessionManager, normalizeTranscript, BUILTIN_TOOLS } from './sessions.js';
import { AlarmManager } from './alarms.js';
import { BackgroundManager } from './background.js';
import { ApiError, tFor } from './i18n.js';

ensureDirs();
let config = loadConfig();

const app = express();
app.use(express.json({ limit: '64mb' }));
// one line per API call in the service log: the only way to tell, after the
// fact, whether a browser action ever reached the server — and what came back
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const t0 = Date.now();
  res.on('finish', () => console.log(`[http] ${req.method} ${req.path} -> ${res.statusCode} ${Date.now() - t0}ms`));
  next();
});

// ---- broadcast plumbing ----
const wss = new WebSocketServer({ noServer: true });
const broadcast = (obj) => {
  const data = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1) c.send(data);
};

// ---- managers ----
const personas = new PersonaManager();
personas.loadAll();
const templates = new TemplateManager();
templates.loadAll();
const runner = new Runner(config.execution);
const consent = new ConsentManager(broadcast);
const provider = createProviderManager();
provider.setConfig(config);
const mcp = new McpManager(broadcast);
const sessions = new SessionManager({ personas, provider, mcp, runner, consent, broadcast, defaults: config.defaults });
sessions.loadAll();
// alarm records ride the session docs (loaded above, saved with them); the
// scheduler is wired back into SessionManager here so the model-side alarm
// tool can reach it
const alarms = new AlarmManager(sessions);
sessions.alarms = alarms;
alarms.loadAll();
// background task records are in memory only (nothing to reload after a
// restart — old ids answer "no background task"); wired back onto
// SessionManager the same way so the model-side tools can reach it
const background = new BackgroundManager(sessions);
sessions.background = background;

// connect in the background so the UI comes up immediately; statuses stream over WS
mcp.connectAll(config.mcpServers).catch((e) => console.error('[mcp]', e));

console.log(`[librecode] home: ${HOME}`);
console.log(`[librecode] exec: ${runner.homeHint()} (workdir ${runner.workdir()})`);
console.log(`[librecode] personas: ${personas.list().length}, sessions: ${sessions.listMetas().length}`);

// ---- helpers ----
// wrap() is the i18n boundary: ApiError carries a key + params, and the
// message is rendered in the language the request asked for via
// Accept-Language (English by default). Plain errors pass through untouched.
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof ApiError) return res.status(e.status).json({ error: tFor(req, e.key, e.params), code: e.key });
    res.status(e?.status || 400).json({ error: String(e?.message || e) });
  }
};

function fullState() {
  return {
    config: publicConfig(config),
    personas: personas.list(),
    templates: templates.list(),
    sessions: sessions.listMetas(),
    mcp: mcp.statusMap(),
    consent: consent.listPending(),
    alarms: alarms.list(),
  };
}

// ---- state & config ----
app.get('/api/state', (req, res) => res.json(fullState()));

app.put('/api/config', wrap(async (req, res) => {
  const patch = req.body || {};
  // providers is a registry the UI sends whole: replace, don't deep-merge,
  // so removing an entry in Settings actually removes it. Masked or missing
  // apiKeys must never overwrite the stored real keys. Shape is validated
  // hard: one malformed request (array, scalar, reserved id, bad type) must
  // not be able to silently wipe the registry and its keys.
  if (patch.providers !== undefined) {
    if (typeof patch.providers !== 'object' || patch.providers === null || Array.isArray(patch.providers)) {
      throw new ApiError('err.config.providersShape');
    }
    const prev = config.providers || {};
    const next = {};
    for (const [id, entry] of Object.entries(patch.providers)) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
        throw new ApiError('err.config.badId', { id });
      }
      if (id === 'openai-compat') {
        throw new ApiError('err.config.reservedCompat');
      }
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new ApiError('err.config.mustBeObject', { id });
      }
      if (entry.type !== 'tinfoil' && entry.type !== 'openai-compat') {
        throw new ApiError('err.config.unknownType', { id, type: entry.type });
      }
      if (id === 'tinfoil' && entry.type !== 'tinfoil') {
        throw new ApiError('err.config.tinfoilReserved');
      }
      if (entry.type === 'openai-compat' && !String(entry.baseUrl || '').trim()) {
        throw new ApiError('err.config.needsBaseUrl', { id });
      }
      const merged = { ...entry };
      const key = String(merged.apiKey ?? '');
      if (!key || key.startsWith('••••')) merged.apiKey = prev[id]?.apiKey || '';
      next[id] = merged;
    }
    patch.providers = next;
    delete config.tinfoil; // legacy key, if any survived migration
  }
  // The rest of the config is checked on shape too. A bad value here does
  // not fail one request — it breaks every later one until someone saves the
  // settings again: a non-numeric timeoutMs reached setTimeout as 0 and
  // killed every shell command the instant it started.
  const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
  const positiveInt = (v) => Number.isInteger(v) && v > 0;
  const positiveOrNull = (v, field) => {
    if (v !== undefined && v !== null && !positiveInt(v)) throw new ApiError('err.config.badNumber', { field });
  };
  const stringOrNull = (v, field) => {
    if (v !== undefined && v !== null && typeof v !== 'string') throw new ApiError('err.config.badString', { field });
  };
  if (patch.server !== undefined) {
    if (!isObj(patch.server)) throw new ApiError('err.config.serverShape');
    if (patch.server.port !== undefined && !(Number.isInteger(patch.server.port) && patch.server.port > 0 && patch.server.port < 65536)) {
      throw new ApiError('err.config.badPort');
    }
    stringOrNull(patch.server.host, 'server.host');
  }
  if (patch.execution !== undefined) {
    if (!isObj(patch.execution)) throw new ApiError('err.config.executionShape');
    const x = patch.execution;
    if (x.mode !== undefined && x.mode !== null && !['sudo', 'direct', 'auto'].includes(x.mode)) {
      throw new ApiError('err.config.badMode', { mode: String(x.mode).slice(0, 40) });
    }
    positiveOrNull(x.timeoutMs, 'execution.timeoutMs');
    positiveOrNull(x.maxOutputChars, 'execution.maxOutputChars');
    positiveOrNull(x.maxBackgroundTasks, 'execution.maxBackgroundTasks');
    stringOrNull(x.user, 'execution.user');
    stringOrNull(x.workdir, 'execution.workdir');
  }
  if (patch.mcpServers !== undefined) {
    if (!isObj(patch.mcpServers)) throw new ApiError('err.config.mcpShape');
    for (const [id, def] of Object.entries(patch.mcpServers)) {
      if (!isObj(def)) throw new ApiError('err.config.mcpEntryShape', { id });
      if (def.transport !== 'stdio' && def.transport !== 'http') throw new ApiError('err.config.mcpTransport', { id });
      if (def.transport === 'stdio' && !String(def.command || '').trim()) throw new ApiError('err.config.mcpCommand', { id });
      if (def.transport === 'http' && !String(def.url || '').trim()) throw new ApiError('err.config.mcpUrl', { id });
    }
  }
  if (patch.defaults !== undefined) {
    if (!isObj(patch.defaults)) throw new ApiError('err.config.defaultsShape');
    positiveOrNull(patch.defaults.maxSteps, 'defaults.maxSteps');
  }
  config = deepMerge(config, patch);
  if (patch.providers) config.providers = patch.providers; // replace, never merge
  saveConfig(config);
  runner.cfg = config.execution;
  provider.setConfig(config);
  // MCP connections are rebuilt only when the server set changed, and in the
  // background: a settings save must never block on network I/O (per-server
  // connect timeouts run to 20s). Statuses stream over WS as each server lands.
  if (patch.mcpServers !== undefined) {
    mcp.reconnectAll(config.mcpServers).catch((e) => console.error('[mcp]', e));
  }
  broadcast({ type: 'config.updated', config: publicConfig(config) });
  res.json(publicConfig(config));
}));

// ---- personas ----
app.get('/api/personas', (req, res) => res.json(personas.list()));

// a persona's provider must resolve at save time: 'openai-compat', 'tinfoil',
// or an id that exists in the Settings registry. Catches typos and case slips
// ('Tinfoil') at creation instead of at the first chat turn.
const knownProvider = (pid) =>
  pid === 'openai-compat' || pid === 'tinfoil'
  || (config.providers ? Object.prototype.hasOwnProperty.call(config.providers, pid) : false);
const assertKnownProvider = (body) => {
  if (body?.provider !== undefined && !knownProvider(body.provider)) {
    throw new ApiError('err.persona.unknownProvider', { id: body.provider });
  }
};

app.post('/api/personas', wrap(async (req, res) => {
  if (!String(req.body?.model || '').trim()) {
    throw new ApiError('err.model.required');
  }
  try { assertOpenModel(req.body?.model || ''); } catch (e) { e.status = 400; throw e; }
  try { assertKnownProvider(req.body); } catch (e) { e.status = 400; throw e; }
  const p = personas.create(req.body || {});
  broadcast({ type: 'personas.updated', personas: personas.list() });
  res.json(p);
}));
app.put('/api/personas/:id', wrap(async (req, res) => {
  if (!String(req.body?.model || '').trim()) {
    throw new ApiError('err.model.required');
  }
  try { assertOpenModel(req.body?.model || ''); } catch (e) { e.status = 400; throw e; }
  try { assertKnownProvider(req.body); } catch (e) { e.status = 400; throw e; }
  const p = personas.update(req.params.id, req.body || {});
  if (!p) throw new ApiError('err.notFound', undefined, 404);
  broadcast({ type: 'personas.updated', personas: personas.list() });
  res.json(p);
}));
app.delete('/api/personas/:id', wrap((req, res) => {
  const inUse = sessions.listMetas().filter((s) => s.personaId === req.params.id);
  if (inUse.length) {
    throw new ApiError('err.persona.inUse', { n: inUse.length });
  }
  personas.remove(req.params.id);
  broadcast({ type: 'personas.updated', personas: personas.list() });
  res.json({ ok: true });
}));

// ---- templates ----
app.get('/api/templates', (req, res) => res.json(templates.list()));
const assertTemplateKind = (body) => {
  if (body?.kind !== undefined && body.kind !== 'reasoning' && body.kind !== 'system') {
    throw new ApiError('err.template.kind', { kind: body.kind });
  }
};
app.post('/api/templates', wrap((req, res) => {
  assertTemplateKind(req.body);
  const t = templates.create(req.body || {});
  broadcast({ type: 'templates.updated', templates: templates.list() });
  res.json(t);
}));
app.put('/api/templates/:id', wrap((req, res) => {
  assertTemplateKind(req.body);
  const t = templates.update(req.params.id, req.body || {});
  if (!t) throw new ApiError('err.notFound', undefined, 404);
  broadcast({ type: 'templates.updated', templates: templates.list() });
  res.json(t);
}));
app.delete('/api/templates/:id', (req, res) => {
  templates.remove(req.params.id);
  broadcast({ type: 'templates.updated', templates: templates.list() });
  res.json({ ok: true });
});

// ---- sessions ----
app.get('/api/sessions', (req, res) => res.json(sessions.listMetas()));

app.post('/api/sessions', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.personaId !== undefined && b.personaId !== null && String(b.personaId).trim() !== ''
    && !personas.get(b.personaId)) {
    throw new ApiError('err.session.personaNotFound', { id: b.personaId });
  }
  try { assertOpenModel(personas.get(b.personaId)?.model || personas.default()?.model || ''); } catch (e) { e.status = 400; throw e; }
  if (b.shoes && !String(b.goal ?? '').trim()) {
    throw new ApiError('err.shoes.goalRequired');
  }
  const s = sessions.create({
    personaId: b.personaId,
    name: b.name,
    group: b.group,
    transcript: b.transcript,
    // a shoes session is born from a goal (first user message, never auto-run);
    // a normal session from an optional opening message
    initialMessage: b.shoes === true ? undefined : b.message,
    goal: b.shoes === true ? String(b.goal) : undefined,
    shoes: b.shoes === true,
    cwd: b.cwd,
    autoRun: b.shoes === true ? false : b.autoRun,
  });
  res.json(sessions.meta(s));
}));

app.get('/api/sessions/:id', wrap((req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) throw new ApiError('err.notFound', undefined, 404);
  res.json(sessions.doc(s));
}));

app.put('/api/sessions/:id', wrap(async (req, res) => {
  // the clock value BEFORE this change — the interval a wind crosses (a
  // cron rings across it); captured before updateMeta overwrites the field
  const winding = (req.body || {}).simTime !== undefined;
  const prevSim = winding ? (sessions.get(req.params.id)?.simTime ?? null) : undefined;
  const s = sessions.updateMeta(req.params.id, req.body || {});
  if (!s) throw new ApiError('err.notFound', undefined, 404);
  // the simulated clock IS the session's clock: winding it (set, change,
  // clear) re-evaluates every alarm of the session against the clock now in
  // force — a wind onto or past an alarm's moment rings it
  if (winding) alarms.recheck(req.params.id, prevSim);
  res.json(sessions.meta(sessions.get(req.params.id) || s));
}));

app.put('/api/sessions/:id/transcript', wrap(async (req, res) => {
  const s = sessions.editTranscript(req.params.id, req.body?.transcript ?? req.body);
  res.json(sessions.meta(s));
}));

app.put('/api/sessions/:id/import', wrap(async (req, res) => {
  const payload = req.body;
  const transcript = Array.isArray(payload) ? payload : payload?.transcript;
  const s = sessions.importTranscript(req.params.id, transcript);
  res.json(sessions.meta(s));
}));

app.post('/api/sessions/:id/rollback', wrap(async (req, res) => {
  const r = sessions.rollback(req.params.id, String(req.body?.messageId || ''));
  res.json(r);
}));

// shoes file editor: open one file as the session's agent account. Opening
// an existing file records a real read_file turn immediately — journal
// causality: the "model" reads before it edits (SPEC-SHOES §4.6) — and the
// response content is that tool result's content. A missing file answers
// exists:false and records nothing. Writes still only ever happen through
// tool execution when a submitted turn runs edit_file / write_file.
app.post('/api/sessions/:id/file-open', wrap(async (req, res) => {
  const p = String(req.body?.path || '').trim();
  if (!p) throw new ApiError('err.pathRequired', undefined, 400);
  res.json(await sessions.openFileForEditor(req.params.id, p));
}));

app.post('/api/sessions/:id/restore', wrap(async (req, res) => {
  const r = sessions.restoreLastRollback(req.params.id);
  res.json(r);
}));

app.delete('/api/sessions/:id', wrap(async (req, res) => {
  const existed = sessions.remove(req.params.id);
  alarms.dropSession(req.params.id);
  // a deleted session's background tasks die with it; the records vanish
  // with the session and any pending notification is dropped silently
  background.dropSession(req.params.id);
  broadcast({ type: 'hello', state: fullState() });
  if (!existed) throw new ApiError('err.notFound', undefined, 404);
  res.json({ ok: true });
}));

app.post('/api/sessions/:id/message', wrap(async (req, res) => {
  const r = await sessions.send(req.params.id, String(req.body?.text ?? ''), {});
  res.json(r);
}));

// background tasks of one session: the read-only operator surface for a UI.
// Task records live in memory only, so this reflects the current server
// process's tasks (a restarted server starts with none). Kills go through
// the session's kill_background tool; this view carries no verbs.
app.get('/api/sessions/:id/background', wrap((req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
  res.json(background.list(req.params.id));
}));

// ---- alarms (records live in the session docs; these routes are the
// management page's surface — the model reaches the same scheduler through
// the alarm tool) ----
app.get('/api/alarms', wrap((req, res) => res.json(alarms.list())));

app.post('/api/alarms', wrap((req, res) => {
  res.json(alarms.set(String(req.body?.sessionId || ''), {
    schedule: req.body?.schedule, message: req.body?.message,
  }));
}));

app.delete('/api/alarms/:id', wrap((req, res) => res.json(alarms.cancel(req.params.id))));

app.post('/api/sessions/:id/continue', wrap(async (req, res) => {
  const r = await sessions.continueRun(req.params.id);
  res.json(r);
}));

app.post('/api/sessions/:id/stop', wrap((req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) throw new ApiError('err.notFound', undefined, 404);
  sessions.stop(req.params.id);
  res.json({ ok: true });
}));

// debug / power feature: run a tool directly, no model in the loop. A tool
// that throws (dead MCP server) answers like the agent loop would see it —
// {ok:false, text} — not an HTTP error: the endpoint's contract is a result.
app.post('/api/sessions/:id/tool', wrap(async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) throw new ApiError('err.notFound', undefined, 404);
  let r;
  try {
    r = await sessions.executeTool(s, req.body?.name, req.body?.args ?? {});
  } catch (e) {
    r = { ok: false, text: `tool error: ${e?.message || e}` };
  }
  res.json(r);
}));

// ---- shoes mode: the human is the LLM ----
// submit one hand-written (or LLM-drafted, user-edited) turn: validation is
// synchronous (4xx on a bad submission, transcript untouched), execution is
// async — tool results land over WS session.doc events, like message/continue.
app.post('/api/sessions/:id/shoes-turn', wrap((req, res) => {
  const r = sessions.shoesTurn(req.params.id, { blocks: req.body?.blocks, origin: req.body?.origin });
  res.json(r);
}));

// LLM 接续 / LLM 起草（含批评）: exactly one completion as a draft. Never
// writes the transcript; the draft streams over WS (shoes-draft.delta /
// .ready / .error). Body { critics: true } switches to the critics draft:
// the request carries the trailing rejected turns + reasons, and the session
// teacher model (persona model by default) runs the completion.
app.post('/api/sessions/:id/shoes-draft', wrap((req, res) => {
  const r = sessions.shoesDraft(req.params.id, { critics: !!(req.body?.critics) });
  res.json(r);
}));

// ---------------- turn quality labeling (shoes-only; SPEC-TURN-LABELING.md) ----------------
// Mark the open front's live turn bad (reason required): the unit becomes a
// dead-end leaf — kept in the transcript, excluded from the model's context,
// and paired against the position's good in the DPO export.
app.post('/api/sessions/:id/turns/:mid/bad', wrap((req, res) => {
  res.json(sessions.markTurnBad(req.params.id, req.params.mid, req.body?.reason));
}));
// the reason is the reviewer's judgment — editable any time
app.put('/api/sessions/:id/turns/:mid/bad', wrap((req, res) => {
  res.json(sessions.editTurnBadReason(req.params.id, req.params.mid, req.body?.reason));
}));
// unmark: any bad, at any position — context and DPO recompute from the
// transcript, so the turn simply returns to live
app.delete('/api/sessions/:id/turns/:mid/bad', wrap((req, res) => {
  res.json(sessions.unmarkTurnBad(req.params.id, req.params.mid));
}));
// the destroy exit: remove the whole bad unit (assistant + its tool results)
app.delete('/api/sessions/:id/turns/:mid', wrap((req, res) => {
  res.json(sessions.deleteTurnUnit(req.params.id, req.params.mid));
}));
// hand-author a bad turn: before = an assistant message id, live or bad
// (same position, lands before it) or null (the open front). Reason required.
app.post('/api/sessions/:id/turn-bad', wrap((req, res) => {
  res.json(sessions.appendTurnBad(req.params.id, req.body || {}));
}));
// DPO export: one JSONL line per (good, bad) pair at a position — the live
// prefix is the prompt, the good is chosen, each bad is a rejected sample.
app.get('/api/sessions/:id/export-dpo', wrap((req, res) => {
  const { filename, body } = sessions.exportDpo(req.params.id);
  res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="${filename}"`);
  res.send(body);
}));

// the one tool catalog behind autocomplete, the browser panel and server-side
// shoes-turn validation: builtins + every MCP server's tools with their
// sanitized call names, original names, schemas and live connection state.
// Disconnected servers stay listed with zero tools — that absence is itself
// the hint. Read-only, global, not shoes-specific.
app.get('/api/tools', (req, res) => {
  const statusMap = mcp.statusMap();
  const servers = {};
  for (const d of mcp.toolDefs()) {
    const srv = d._mcp.server;
    if (!servers[srv]) {
      servers[srv] = { state: statusMap[srv]?.state || 'error', error: statusMap[srv]?.error ?? null, tools: [] };
    }
    servers[srv].tools.push({
      name: d.name, // sanitized call name — what a submission must use
      originalName: d._mcp.tool,
      description: d.description,
      parameters: d.parameters,
    });
  }
  for (const [name, st] of Object.entries(statusMap)) {
    if (!servers[name]) servers[name] = { state: st.state, error: st.error ?? null, tools: [] };
  }
  res.json({ builtin: BUILTIN_TOOLS, servers });
});

app.get('/api/sessions/:id/export', wrap((req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) throw new ApiError('err.notFound', undefined, 404);
  res.setHeader('content-disposition', `attachment; filename="librecode-${s.id}.json"`);
  res.json(sessions.exportDoc(s));
}));

app.get('/api/sessions/:id/export.md', wrap((req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) throw new ApiError('err.notFound', undefined, 404);
  res.setHeader('content-disposition', `attachment; filename="librecode-${s.id}.md"`);
  res.type('text/markdown').send(sessions.toMarkdown(s));
}));

// ---- consent ----
app.post('/api/consent/:id', wrap((req, res) => {
  const ok = consent.finish(req.params.id, !!req.body?.approve, req.body?.approve ? 'approved' : 'denied');
  if (!ok) throw new ApiError('err.noConsent', undefined, 404);
  res.json({ ok: true });
}));

// ---- mcp ----
app.get('/api/mcp', (req, res) => res.json(mcp.statusMap()));
app.post('/api/mcp/reconnect', wrap(async (req, res) => {
  await mcp.reconnectAll(config.mcpServers);
  res.json(mcp.statusMap());
}));

// ---- static frontend ----
// unknown /api route: a JSON 404 matching the {error, code} contract, not the
// express default HTML page (the frontend's api() helper parses JSON)
app.use('/api', (req, res) => res.status(404).json({ error: tFor(req, 'err.noRoute'), code: 'err.noRoute' }));
// vendored browser builds (markdown rendering for assistant answers, the HTML
// sanitizer, and JSON syntax coloring for tool args and results)
const NODE_MODULES = path.resolve(PUBLIC_DIR, '..', 'node_modules');
app.get('/vendor/marked.umd.js', (req, res) => res.sendFile(path.join(NODE_MODULES, 'marked', 'lib', 'marked.umd.js')));
app.get('/vendor/purify.min.js', (req, res) => res.sendFile(path.join(NODE_MODULES, 'dompurify', 'dist', 'purify.min.js')));
// highlight.js ships no browser bundle in its npm package; @highlightjs/cdn-assets is the official package that does
app.get('/vendor/highlight.min.js', (req, res) => res.sendFile(path.join(NODE_MODULES, '@highlightjs', 'cdn-assets', 'highlight.min.js')));
// CodeMirror 5 (classic scripts) and jsdiff (ESM) for the shoes file editor,
// mounted from node_modules — package.json is the version record, same idea as
// the three single-file builds above. Mounted as directories because CM5 is
// core + one file per language mode, and jsdiff's ESM tree uses relative
// imports that must resolve inside the mount.
const noVendorCache = (res) => res.setHeader('Cache-Control', 'no-cache');
app.use('/vendor/cm', express.static(path.join(NODE_MODULES, 'codemirror'), { setHeaders: noVendorCache }));
app.use('/vendor/jsdiff', express.static(path.join(NODE_MODULES, 'diff', 'libesm'), { setHeaders: noVendorCache }));
// HTML is never stored (so UI changes can't be hidden behind a cache); assets
// revalidate on every load (ETag 304s keep it cheap)
app.use(express.static(PUBLIC_DIR, {
  setHeaders: (res, p) => res.setHeader('Cache-Control', p.endsWith('.html') ? 'no-store' : 'no-cache'),
}));
app.get(/^\/(?!api\/).*/, (req, res) => {
  const idx = path.join(PUBLIC_DIR, 'index.html');
  res.setHeader('Cache-Control', 'no-store');
  if (fs.existsSync(idx)) res.sendFile(idx);
  else res.status(500).send('frontend missing');
});

// ---- http + ws ----
const server = http.createServer(app);
server.on('upgrade', (req, socket, head) => {
  if (req.url === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', state: fullState() }));
  ws.on('error', () => { /* ignore */ });
});

// ---- error boundary ----
// malformed JSON bodies: express's default error handler would answer 500
// HTML for a body-parser SyntaxError; the API contract is JSON {error, code}.
// Everything else falls through to the default handler unchanged.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: tFor(req, 'err.badBody'), code: 'err.badBody' });
  }
  next(err);
});

const host = config.server?.host || '127.0.0.1';
const port = config.server?.port || 7788;
server.listen(port, host, () => {
  console.log(`[librecode] http://${host}:${port}`);
});
