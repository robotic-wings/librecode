// contract-background-shell.mjs — contract tests for background shell tasks.
// Run alone:  node test/contract-background-shell.mjs
// Ports: 7794 (harness) + 7795 (mock LLM). smoke.mjs owns 7790/7791 — do not collide.
// Round 1 (checks 1-24) is implemented and green. Round 2 (checks 25-32,
// appended below without touching 1-24) extends the contract: the per-task
// timeout_ms parameter and the process-tree fate by ending — those are red
// until implemented; check 31 is a regression guard that is green now and
// must stay green.
//
// ============================================================================
// CONTRACT — background shell tasks (the spec; implement against this only)
// ============================================================================
// Names. Aligned with opencode's CURRENT shell tool (verified 2026-12 against
// opencode v2.x): the background flag on the shell tool is a boolean named
// `background`, and opencode also has a native `background_output` query tool
// (the `run_in_background`/`kill_bash` pair the operator remembered is the
// older opencode-v1/Claude Code naming; opencode v1's kill tool was named
// after its `bash` tool, and librecode's tool is called `shell`, so the kill
// tool here is `kill_background`). librecode keeps one tool family:
//
//   shell               args { command: string (required),
//                               background?: boolean (optional),
//                               timeout_ms?: integer (optional) }
//   background_output   args { id: string (required) }
//   kill_background     args { id: string (required) }
//
// Task ids: nid('bg') => /^bg_[0-9a-f]{8}$/ (bg_ + 8 lowercase hex).
//
// --- shell ---
// background absent or false: EXACTLY today's synchronous behavior — runs to
// completion, returns "exit <code>\n<output>" (+" (output truncated)" when the
// runner cap cut it). This is the regression baseline; the flag must not
// change the sync path.
// background true: starts the command under the SAME Runner (bash -l, script
// on stdin, session cwd, process-group kill semantics) but detached from the
// call: the tool returns AT ONCE — long before the command's runtime — with
// ok:true and a text that contains the task id and the word "background"
// (recommended wording: "background <id> started" plus "you will be notified
// when it completes; do not poll"). Tests assert only: ok, id, the word
// "background", prompt return.
//
// timeout_ms — a per-task timeout in milliseconds, only meaningful with
// background: true. A SYNCHRONOUS call that carries it is REFUSED: ok:false,
// the text names timeout_ms and says it is for background tasks only, and the
// command is NOT executed. Values: positive integer, 1..86400000 (24 hours).
// The cap is deliberate: it must stay far below 2147483647, the ceiling of
// Node's setTimeout, so the timer can never overflow; 24 h is also longer
// than any sane command. A non-integer, non-positive, or over-cap value is
// refused the same way — no task starts, and the text names timeout_ms and
// the broken rule. Semantics: timeout_ms OVERRIDES execution.timeoutMs for
// that task, in both directions — it may be shorter or longer than the
// global. At expiry the whole process tree is killed: status timeout,
// exit 124, and the output carries the Runner's marker with the actual
// value ("[timeout after <ms>, killed]"). background_output's first line
// and the completion notification keep their existing format.
//
// --- background_output (query; scoped to the calling session) ---
// Known id, ok:true. First line:  background <id> <status>[, exit <code>][ (output truncated)]
// then the output so far on the following lines. Status words:
//   running   still executing; partial output; no exit code on the line
//   done      exited on its own; ", exit <code>" with the command's real code
//   killed    ended by kill_background
//   timeout   ended by the timeout; ", exit 124" (the runner's timeout code)
// Output past the runner cap (execution.maxOutputChars, default 200000) is
// truncated and flagged exactly like the sync shell. Unknown id — or an id
// owned by another session — answers ok:false with a text containing
// "no background task" and the id; never a crash, never an HTTP error.
//
// --- kill_background (scoped to the calling session) ---
// Kills the task's whole process tree (process-group SIGKILL, same as the
// runner's timeout path — no children survive). ok:true, text containing the
// id and "kill". Afterwards background_output reports status killed.
// A task that ALREADY ended answers ok:true, "background <id> already ended
// (<status>); nothing to kill", and touches nothing — not the record, not
// any process the command left behind. Unknown id answers like
// background_output's.
//
// --- process-tree fates by ending (round 2) ---
// natural done: the task's process group is LEFT ALONE. Processes the command
// deliberately backgrounded with their stdio redirected away from the task's
// pipes (nohup ... >/dev/null 2>&1 &) keep running for their own lifetime;
// the task turns done as soon as the main command's pipes close — never held
// up by such leftovers. (The orphan watchdog the runner plants still rides
// the group and still kills it if the server dies.)
// timeout — the task's own timeout_ms or the global one: the whole tree is
// SIGKILLed, every process the command started, zero survivors.
// kill_background: the same whole-tree SIGKILL, zero survivors.
//
// --- completion notification (alarm semantics; see server/alarms.js fire) ---
// When a task ends (done / killed / timeout) exactly ONE system-role message
// lands in the owning session's transcript, unconditionally — even while a
// turn is running (never queued behind it):
//   text:  "[background <id> <status>[, exit <code>]]\n\n<output tail>"
// i.e. the query's first line wrapped in brackets, then the output tail
// (capped like tool output). Wake rules, identical to alarms:
//   idle + not shoes   -> one sessions.run() round; the model's next request
//                         sees the message
//   shoes session      -> message only; nothing wakes (the human is the LLM)
//   running session    -> message lands immediately, never queued
// Recommended (not asserted): stamp the message with background: { id } the
// way alarms stamp alarm: { id }, so it survives transcript edits.
//
// --- limits and lifecycle ---
// Concurrency: PER-SESSION cap of simultaneously running background tasks.
// Default 8. Configurable: execution.maxBackgroundTasks (positive integer,
// validated like execution.timeoutMs; PUT /api/config). Over the cap the
// start is refused with ok:false and a text that names the limit (contains
// the word "limit"). A slot frees when the task ends (any ending).
// Timeout: the task's own timeout_ms when the call carries one, else the
// runner timeout in force at start (execution.timeoutMs, default 180000). A
// background task that outlives its timeout is killed and honestly reported:
// status timeout, exit 124.
// Restart: task records live in memory only. After a server restart every old
// id answers "no background task". (Killing orphaned processes on shutdown is
// the implementer's choice; not required by these tests.)
// Session deletion kills that session's background tasks (alarms'
// dropSession analog) and their records vanish with the session; a
// notification for an already-deleted session is dropped silently.
// The session stop button does NOT touch background tasks: they are not
// wired to the session's AbortSignal. Background means background.
//
// --- operator surface (read-only, for the UI) ---
// GET /api/sessions/:id/background -> 200 and a JSON ARRAY of task records:
//   { id, status, command, exitCode }   (exitCode null while running)
// Optional and NOT asserted: a WS event background.updated { sessionId,
// tasks } on every state change, and a REST kill (e.g. POST
// /api/background/:id/kill) for a UI stop button.
//
// --- catalog ---
// The three tool entries (shell gains the background param; background_output
// and kill_background join BUILTIN_TOOLS) appear in GET /api/tools builtin
// AND in every model request's tool definitions: English descriptions,
// readable JSON-schema parameters (id: string, required).
// ============================================================================
//
// Testing style follows test/smoke.mjs: isolated LIBRECODE_HOME, own config,
// empty mcpServers, own inline mock LLM (OpenAI-compatible SSE), poll-based
// waits, one line per check. Checks 1-3 are controls that are green TODAY;
// the rest are red until the feature exists.

import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'librecode-bgshell-'));
const WS_DIR = path.join(HOME, 'workspace');
fs.mkdirSync(WS_DIR, { recursive: true });

const PORT = 7794;
const MOCK_PORT = 7795;
const BASE = `http://127.0.0.1:${PORT}`;
const BG_ID = /bg_[0-9a-f]{8}/;

fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({
  server: { host: '127.0.0.1', port: PORT },
  execution: { mode: 'direct', user: 'librecode', workdir: WS_DIR, timeoutMs: 60000, maxOutputChars: 4096 },
  mcpServers: {},
  defaults: { maxSteps: 8 },
}, null, 2));

// ---- harness helpers (smoke.mjs conventions) ----
const results = [];
const check = (name, cond, extra = '') => {
  results.push([name, !!cond]);
  console.log(`${cond ? '  ok' : 'FAIL'}  ${name}${extra ? ` (${extra})` : ''}`);
  if (!cond) process.exitCode = 1;
};
const j = (r) => r.json;
const api = async (method, p, body) => {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const pollUntil = async (fn, timeoutMs = 10000, intervalMs = 150) => {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch (e) { last = `error: ${e?.message || e}`; }
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
};
const findBlock = (doc, type, pred = () => true) => {
  for (const m of doc?.transcript || []) {
    for (const b of m.blocks || []) if (b.type === type && pred(b)) return { m, b };
  }
  return null;
};
// [.] instead of . so the pattern never matches its own sh -c wrapper line
const pgrep = (pattern) => {
  try { return execSync(`pgrep -f '${pattern}' || true`).toString().trim(); } catch { return ''; }
};
const bgTool = (sid, name, args) => api('POST', `/api/sessions/${sid}/tool`, { name, args });
const startBg = async (sid, command) => {
  const t0 = Date.now();
  const r = await bgTool(sid, 'shell', { command, background: true });
  const text = String(r.json?.text || '');
  return { ok: r.json?.ok === true, text, id: BG_ID.exec(text)?.[0] || null, elapsed: Date.now() - t0 };
};
const queryBg = async (sid, id) => {
  const r = await bgTool(sid, 'background_output', { id });
  return { ok: r.json?.ok === true, text: String(r.json?.text || '') };
};
const killBg = async (sid, id) => {
  const r = await bgTool(sid, 'kill_background', { id });
  return { ok: r.json?.ok === true, text: String(r.json?.text || '') };
};
// the request-shape validator for the leak-probe / bg-echo requests: every
// assistant tool_call answered by exactly one tool message, no orphans
const pairingProblems = (msgs) => {
  const problems = [];
  const calls = new Map();
  for (const m of msgs || []) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        if (calls.has(c.id)) problems.push(`duplicate tool_call ${c.id}`);
        else calls.set(c.id, 0);
      }
    } else if (m.role === 'tool') {
      if (!calls.has(m.tool_call_id)) problems.push(`orphan tool result ${m.tool_call_id}`);
      else calls.set(m.tool_call_id, calls.get(m.tool_call_id) + 1);
    }
  }
  for (const [id, n] of calls) if (n !== 1) problems.push(`tool_call ${id} has ${n} results`);
  return problems;
};

// ---- the inline mock LLM (OpenAI-compatible SSE, like test/mock-llm.mjs) ----
// Branches, in order (a wake request has no new user message, so the
// [background] system-message check must come first):
//   any system message contains "[background" -> echo the whole request
//   last user message "leak-probe"  -> echo request + tool_names
//   last user message "bg-e2e"      -> issue shell background:true, then wait
//   last user message "bg-pair-setup" -> issue a sync shell call, then wrap up
//   last user message "slow-reply"  -> text reply after a 5 s delay
//   anything else                   -> "ack: noted."
function startContractMock(port) {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.includes('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = JSON.parse(body);
      const messages = json.messages || [];
      const anyUser = messages.filter((m) => m.role === 'user');
      const lastUserText = String(anyUser.at(-1)?.content || '');
      const sysHas = (s) => messages.some((m) => m.role === 'system' && String(m.content || '').includes(s));
      const hadTool = (id) => messages.some((m) => m.role === 'tool' && m.tool_call_id === id);

      let text = '';
      let slow = false;
      const toolCalls = [];
      if (sysHas('[background')) {
        text = JSON.stringify({ probe: 'bg-echo', messages });
      } else if (lastUserText.includes('leak-probe')) {
        text = JSON.stringify({ probe: 'leak-probe', messages, tool_names: (json.tools || []).map((t) => t.function?.name) });
      } else if (lastUserText.includes('bg-e2e')) {
        if (!hadTool('call_bg_e2e')) {
          toolCalls.push({ id: 'call_bg_e2e', name: 'shell', args: { command: 'echo bg-e2e-output', background: true } });
        } else {
          text = 'standing by for the background task.';
        }
      } else if (lastUserText.includes('bg-pair-setup')) {
        if (!hadTool('call_pair_1')) {
          toolCalls.push({ id: 'call_pair_1', name: 'shell', args: { command: 'echo bg-pair-setup-ran' } });
        } else {
          text = 'pair setup done.';
        }
      } else if (lastUserText.includes('slow-reply')) {
        slow = true;
        text = 'slow reply done.';
      } else {
        text = 'ack: noted.';
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish = null) => {
        res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      const send = () => {
        if (text) chunk({ content: text });
        for (const [i, tc] of toolCalls.entries()) {
          chunk({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] });
        }
        chunk({}, toolCalls.length ? 'tool_calls' : 'stop');
        res.write('data: [DONE]\n\n');
        res.end();
      };
      if (slow) setTimeout(send, 5000);
      else send();
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ---- processes & cleanup ----
let server = null;
let serverLog = '';
const spawnServer = () => {
  const p = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, LIBRECODE_HOME: HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (c) => { serverLog += c; });
  p.stderr.on('data', (c) => { serverLog += c; });
  return p;
};
const SLEEP_PATTERNS = [
  'sleep 3[.]1', 'sleep 3[.]2', 'sleep 3[.]41', 'sleep 5[.]31',
  'sleep 3[.]53', 'sleep 3[.]54', 'sleep 3[.]55', 'sleep 3[.]56',
  'sleep 30[.]7', 'sleep 3[.]37', 'sleep 8[.]17', 'sleep 5[.]23',
  // round 2 (timeout_ms + leftover-process checks)
  'sleep 4[.]4', 'sleep 3[.]3', 'sleep 4[.]31', 'sleep 300[.]23',
  'sleep 300[.]24', 'sleep 300[.]25', 'sleep 300[.]26',
];
const cleanup = () => {
  try { server?.kill('SIGKILL'); } catch { /* noop */ }
  try { mock?.close(); } catch { /* noop */ }
  for (const pat of SLEEP_PATTERNS) {
    try { execSync(`pkill -f '${pat}' 2>/dev/null || true`); } catch { /* noop */ }
  }
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* noop */ }
};
let mock = null;
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(1); });

try {
  mock = await startContractMock(MOCK_PORT);
  server = spawnServer();

  // 1. control: the stack under test boots
  const booted = await pollUntil(async () => {
    try { const r = await fetch(BASE + '/api/state'); return r.ok; } catch { return null; }
  }, 15000);
  check('control: isolated server boots', !!booted);

  const persona = j(await api('POST', '/api/personas', {
    name: 'bg-contract', provider: 'openai-compat', model: 'mock-model-7b',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    sampling: { temperature: 0.1, maxTokens: 512 },
    systemPrompt: 'You are the mock agent for the background shell contract tests.',
  }));

  // 2. control / contract: the sync shell default is untouched (req 2)
  const SB = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-sync-baseline' }));
  const sync = await bgTool(SB.id, 'shell', { command: 'echo bg-sync-baseline-output' });
  check('sync shell unchanged: exit code and output (regression baseline)',
    sync.status === 200 && sync.json?.ok === true
    && /exit 0/.test(String(sync.json?.text)) && /bg-sync-baseline-output/.test(String(sync.json?.text)));

  // 3. control: the shoes execution path works (baseline for req 10)
  const SC = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-shoes-control', shoes: true, goal: 'control: sync tool path' }));
  const scTurn = await api('POST', `/api/sessions/${SC.id}/shoes-turn`, {
    blocks: [{ type: 'tool_use', name: 'shell', args: { command: 'echo shoes-sync-control' } }],
  });
  const scDoc = await pollUntil(async () => {
    const d = j(await api('GET', `/api/sessions/${SC.id}`));
    return d.status === 'idle' && findBlock(d, 'tool_result', (b) => /shoes-sync-control/.test(String(b.text))) ? d : null;
  }, 15000);
  check('control: shoes turn executes a sync shell tool_use (shared execution path)',
    scTurn.status === 200 && !!scDoc
    && /exit 0/.test(String(findBlock(scDoc, 'tool_result', (b) => /shoes-sync-control/.test(String(b.text)))?.b?.text)));

  // 4. catalog (req 9)
  const cat = j(await api('GET', '/api/tools'));
  const byName = new Map((cat?.builtin || []).map((t) => [t.name, t]));
  const shellT = byName.get('shell');
  const qT = byName.get('background_output');
  const kT = byName.get('kill_background');
  const ascii = (s) => /^[\x00-\x7F]*$/.test(String(s || ''));
  check('GET /api/tools lists shell.background, background_output, kill_background (English, readable schema)',
    !!shellT?.parameters?.properties?.background && shellT.parameters.properties.background.type === 'boolean'
    && !(shellT.parameters?.required || []).includes('background')
    && !!qT && ascii(qT.description) && qT.parameters?.type === 'object'
    && qT.parameters?.properties?.id?.type === 'string' && (qT.parameters?.required || []).includes('id')
    && !!kT && ascii(kT.description) && kT.parameters?.type === 'object'
    && kT.parameters?.properties?.id?.type === 'string' && (kT.parameters?.required || []).includes('id'),
    `background_output present=${!!qT} kill_background present=${!!kT}`);

  // 5. start (req 1): prompt return with an id, and the command runs on its own
  const ST = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-start' }));
  const stFile = path.join(WS_DIR, 'bg-start.txt');
  const st = await startBg(ST.id, 'sleep 3.1; echo bg-start-late > bg-start.txt');
  let stPass = st.ok && BG_ID.test(st.id || '') && /background/i.test(st.text) && st.elapsed < 2500;
  let stDetail = `ok=${st.ok} id=${st.id} elapsed=${st.elapsed}ms`;
  if (stPass) {
    const absent = !fs.existsSync(stFile);
    const appeared = await pollUntil(() => (fs.existsSync(stFile) ? true : null), 8000);
    stPass = absent && !!appeared;
    stDetail += ` fileAbsentAtReturn=${absent}`;
  }
  check('shell background:true returns at once with a bg_ id; the command runs on its own (file appears after return)',
    stPass, stDetail);

  // 6/7/8. query (req 3): running with partial output, done with exit code, unknown id
  const SQ = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-query' }));
  const q1 = await startBg(SQ.id, 'echo bg-q-head; sleep 3.2; echo bg-q-tail');
  if (!q1.id) {
    check('background_output while running: status running, partial output, tail not yet there',
      false, `no task id (background flag ignored): ${q1.text.slice(0, 70)}`);
    check('background_output after completion: exit code and the full output', false, 'no task id');
  } else {
    const runningText = await pollUntil(async () => {
      const r = await queryBg(SQ.id, q1.id);
      return r.ok && /running/.test(r.text) && r.text.includes('bg-q-head') ? r.text : null;
    }, 4000);
    check('background_output while running: status running, partial output, tail not yet there',
      !!runningText && !runningText.includes('bg-q-tail'),
      runningText ? '' : 'never saw running + bg-q-head');
    const doneText = await pollUntil(async () => {
      const r = await queryBg(SQ.id, q1.id);
      return r.ok && /done/.test(r.text) && /exit 0/.test(r.text) && r.text.includes('bg-q-tail') ? r.text : null;
    }, 8000);
    check('background_output after completion: exit code and the full output',
      !!doneText, doneText ? '' : 'never reached done + exit 0 + bg-q-tail');
  }
  const unk = await queryBg(SQ.id, 'bg_00000000');
  const sqAlive = j(await api('GET', `/api/sessions/${SQ.id}`));
  check('background_output with an unknown id answers clearly (no crash, endpoint still alive)',
    unk.ok === false && /no background task/.test(unk.text) && unk.text.includes('bg_00000000') && !!sqAlive?.id,
    `answer: ${unk.text.slice(0, 70)}`);

  // 9. query truncation (req 3)
  const STRs = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-trunc' }));
  const tr = await startBg(STRs.id, 'yes bg-trunc-marker | head -c 60000');
  if (!tr.id) {
    check('background output over the runner cap is truncated and marked', false, `no task id: ${tr.text.slice(0, 70)}`);
  } else {
    const trText = await pollUntil(async () => {
      const r = await queryBg(STRs.id, tr.id);
      return r.ok && /done/.test(r.text) ? r.text : null;
    }, 8000);
    check('background output over the runner cap is truncated and marked',
      !!trText && /truncated/i.test(trText) && trText.includes('bg-trunc-marker') && trText.length < 9000,
      trText ? `len=${trText.length}` : 'task never reported done');
  }

  // 10. kill (req 4 + the killed state of req 3)
  const SK = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-kill' }));
  const k1 = await startBg(SK.id, 'sleep 3.41');
  if (!k1.id) {
    const probeKill = await killBg(SK.id, 'bg_00000000');
    check('kill_background terminates the process tree; the status reads killed',
      false, `no task id: ${k1.text.slice(0, 60)}; kill tool answers: ${probeKill.text.slice(0, 50)}`);
  } else {
    const kr = await killBg(SK.id, k1.id);
    const gone = await pollUntil(() => (pgrep('sleep 3[.]41') ? null : true), 4000);
    const after = await queryBg(SK.id, k1.id);
    check('kill_background terminates the process tree; the status reads killed',
      kr.ok === true && kr.text.includes(k1.id) && /kill/i.test(kr.text)
      && !!gone && after.ok === true && /killed/.test(after.text),
      `killOk=${kr.ok} treeGone=${!!gone} afterKill=${after.text.slice(0, 50)}`);
  }

  // 11/12/13. completion notification + idle wake + request shape (req 5, 11)
  const N1 = j(await api('POST', '/api/sessions', {
    personaId: persona.id, name: 'bg-notify', message: 'bg-pair-setup: model-side tool traffic first',
  }));
  const n1Setup = await pollUntil(async () => {
    const d = j(await api('GET', `/api/sessions/${N1.id}`));
    return d.status === 'idle' && findBlock(d, 'text', (b) => /pair setup done/.test(b.text))
      && findBlock(d, 'tool_result', (b) => /bg-pair-setup-ran/.test(String(b.text))) ? d : null;
  }, 20000);
  const c1 = n1Setup ? await startBg(N1.id, 'echo bg-notify-marker') : null;
  if (!n1Setup || !c1?.id) {
    const why = !n1Setup ? 'pair-setup turn never completed (mock path broken — scaffolding)'
      : `no task id: ${c1.text.slice(0, 70)}`;
    check('completion lands one system message with the id, exit status and output tail', false, why);
    check('an idle session wakes and the model request carries the notification', false, 'precondition failed');
    check('the woken request is well-formed: notification once, tool_call/result pairing intact', false, 'precondition failed');
  } else {
    const notifDoc = await pollUntil(async () => {
      const d = j(await api('GET', `/api/sessions/${N1.id}`));
      return d.transcript?.some((m) => m.role === 'system'
        && String((m.blocks || [])[0]?.text || '').includes(c1.id)) ? d : null;
    }, 8000);
    const notifText = notifDoc ? String((notifDoc.transcript.find((m) => m.role === 'system'
      && String((m.blocks || [])[0]?.text || '').includes(c1.id))?.blocks || [])[0]?.text || '') : '';
    check('completion lands one system message with the id, exit status and output tail',
      !!notifDoc && notifText.includes('[background') && /done/.test(notifText)
      && /exit 0/.test(notifText) && notifText.includes('bg-notify-marker'),
      notifDoc ? notifText.slice(0, 80) : 'no system message landed');

    const echoDoc = await pollUntil(async () => {
      const d = j(await api('GET', `/api/sessions/${N1.id}`));
      return d.status === 'idle' && findBlock(d, 'text', (b) => b.text.includes('"probe":"bg-echo"')) ? d : null;
    }, 20000);
    let echo = null;
    try { echo = JSON.parse(findBlock(echoDoc, 'text', (b) => b.text.includes('"probe":"bg-echo"'))?.b?.text || ''); } catch { /* asserted below */ }
    const echoMsgs = echo?.messages || null;
    const notifInRequest = (echoMsgs || []).filter((m) => m.role === 'system'
      && String(m.content || '').includes('[background') && String(m.content || '').includes(c1.id));
    check('an idle session wakes and the model request carries the notification',
      !!echoDoc && echoMsgs !== null && notifInRequest.length >= 1,
      echoMsgs ? '' : 'no bg-echo reply — the session never woke');
    const pairProblems = pairingProblems(echoMsgs);
    check('the woken request is well-formed: notification once, tool_call/result pairing intact',
      echoMsgs !== null && notifInRequest.length === 1 && pairProblems.length === 0,
      pairProblems.slice(0, 2).join('; '));
  }

  // 14/15. shoes mode (req 10 + the shoes no-wake rule of req 5)
  const S2 = j(await api('POST', '/api/sessions', {
    personaId: persona.id, name: 'bg-shoes', shoes: true, goal: 'background tool from a hand-written turn',
  }));
  const s2Turn = await api('POST', `/api/sessions/${S2.id}/shoes-turn`, {
    origin: 'human',
    blocks: [
      { type: 'text', text: 'starting a background task by hand' },
      { type: 'tool_use', name: 'shell', args: { command: 'echo bg-shoes-tool', background: true } },
    ],
  });
  const s2Doc = await pollUntil(async () => {
    const d = j(await api('GET', `/api/sessions/${S2.id}`));
    return d.status === 'idle' && (d.transcript || []).some((m) => m.role === 'tool') ? d : null;
  }, 15000);
  const s2Result = findBlock(s2Doc, 'tool_result', () => true);
  const s2Id = s2Result ? (BG_ID.exec(String(s2Result.b?.text))?.[0] || null) : null;
  check('a shoes turn executes a background shell tool_use through the shared path (bg_ id in the result)',
    s2Turn.status === 200 && !!s2Id,
    s2Id ? '' : `result text: ${String(s2Result?.b?.text || 'none').slice(0, 60)}`);
  if (!s2Id) {
    check('a shoes session only receives the notification message, never wakes', false, 'no task id from the shoes turn');
  } else {
    const s2Notified = await pollUntil(async () => {
      const d = j(await api('GET', `/api/sessions/${S2.id}`));
      return d.transcript?.some((m) => m.role === 'system'
        && String((m.blocks || [])[0]?.text || '').includes(s2Id)) ? d : null;
    }, 8000);
    let noWake = false;
    if (s2Notified) {
      const idx = s2Notified.transcript.findIndex((m) => m.role === 'system'
        && String((m.blocks || [])[0]?.text || '').includes(s2Id));
      noWake = s2Notified.status === 'idle'
        && !s2Notified.transcript.slice(idx + 1).some((m) => m.role === 'assistant');
    }
    check('a shoes session only receives the notification message, never wakes',
      !!s2Notified && noWake, s2Notified ? '' : 'notification never landed');
  }

  // 16/17. running session: mid-turn arrival (req 5) + stop button (req 8)
  const R1 = j(await api('POST', '/api/sessions', {
    personaId: persona.id, name: 'bg-midrun', message: 'slow-reply: hold the turn open',
  }));
  const a1 = await startBg(R1.id, 'echo bg-midrun-marker');
  if (!a1.id) {
    check('a notification lands while the session is running (never queued behind the turn)',
      false, `no task id: ${a1.text.slice(0, 70)}`);
    check('the stop button does not interrupt background tasks', false, 'no task id');
    await api('POST', `/api/sessions/${R1.id}/stop`);
    await pollUntil(async () => (j(await api('GET', `/api/sessions/${R1.id}`))).status === 'idle' ? true : null, 8000);
  } else {
    const b1 = await startBg(R1.id, 'sleep 5.31');
    const mid = await pollUntil(async () => {
      const d = j(await api('GET', `/api/sessions/${R1.id}`));
      return d.status === 'running' && d.transcript?.some((m) => m.role === 'system'
        && String((m.blocks || [])[0]?.text || '').includes(a1.id)) ? d : null;
    }, 4000);
    check('a notification lands while the session is running (never queued behind the turn)', !!mid);
    await api('POST', `/api/sessions/${R1.id}/stop`);
    await pollUntil(async () => (j(await api('GET', `/api/sessions/${R1.id}`))).status === 'idle' ? true : null, 8000);
    const bq = b1.id ? await queryBg(R1.id, b1.id) : null;
    check('the stop button does not interrupt background tasks',
      !!(bq && bq.ok && /running/.test(bq.text)),
      b1.id ? `after the stop: ${bq.text.slice(0, 50)}` : 'the second task started without an id');
    if (b1.id) await killBg(R1.id, b1.id);
  }

  // 18. concurrency cap (req 6): reject with a reason, freed slot reusable
  await api('PUT', '/api/config', { execution: { maxBackgroundTasks: 2 } });
  const LIM = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-limit' }));
  const l1 = await startBg(LIM.id, 'sleep 3.53');
  if (!l1.id) {
    check('per-session concurrency cap rejects the extra start and a freed slot is reusable',
      false, `no task id: ${l1.text.slice(0, 70)}`);
  } else {
    const l2 = await startBg(LIM.id, 'sleep 3.54');
    const l3 = await startBg(LIM.id, 'sleep 3.55');
    const rejected = l3.ok === false && /limit/i.test(l3.text);
    let released = null;
    if (rejected) {
      await killBg(LIM.id, l1.id);
      released = await pollUntil(async () => {
        const r = await startBg(LIM.id, 'sleep 3.56');
        return r.ok && BG_ID.test(r.id || '') ? r : null;
      }, 4000);
      if (released?.id) await killBg(LIM.id, released.id);
      if (l2.id) await killBg(LIM.id, l2.id);
    }
    check('per-session concurrency cap rejects the extra start and a freed slot is reusable',
      rejected && !!released,
      `thirdStart=${l3.ok ? 'accepted' : String(l3.text).slice(0, 60)} slotRefreed=${!!released}`);
  }

  // 19. timeout (req 7): killed at the runner timeout, reported honestly
  const TS = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-timeout' }));
  let tp = false;
  let tpDetail = '';
  try {
    await api('PUT', '/api/config', { execution: { timeoutMs: 1500 } });
    const t1 = await startBg(TS.id, 'sleep 30.7; echo never-bg-timeout');
    if (!t1.id) {
      tpDetail = `no task id: ${t1.text.slice(0, 70)}`;
    } else {
      const tText = await pollUntil(async () => {
        const r = await queryBg(TS.id, t1.id);
        return r.ok && /timeout/.test(r.text) && /exit 124/.test(r.text) ? r.text : null;
      }, 10000);
      tp = !!tText;
      if (!tText) tpDetail = 'never reached timeout + exit 124';
    }
  } finally {
    await api('PUT', '/api/config', { execution: { timeoutMs: 60000 } });
  }
  check('a background task is killed at the runner timeout and reported honestly (timeout, exit 124)', tp, tpDetail);

  // 20. operator surface (req 12): read-only REST listing
  const XL = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-rest' }));
  const x1 = await startBg(XL.id, 'sleep 3.37');
  const xl = await api('GET', `/api/sessions/${XL.id}/background`);
  let xlPass = false;
  if (x1.id) {
    const arr = xl.status === 200 ? xl.json : null;
    const entry = Array.isArray(arr) ? arr.find((t) => t?.id === x1.id) : null;
    xlPass = !!entry && entry.status === 'running' && String(entry.command || '').includes('sleep 3.37')
      && (entry.exitCode === null || entry.exitCode === undefined);
    await killBg(XL.id, x1.id);
  }
  check('GET /api/sessions/:id/background lists the session tasks with status (operator surface)',
    xlPass, `http=${xl.status} id=${x1.id}`);

  // 21. restart (req 8): in-memory only; old ids answer unknown
  const RS = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-restart' }));
  const rs1 = await startBg(RS.id, 'sleep 8.17');
  if (!rs1.id) {
    check('background tasks do not survive a server restart (the old id answers unknown)',
      false, `no task id: ${rs1.text.slice(0, 70)}`);
  } else {
    server.kill('SIGKILL');
    await new Promise((r) => { server.once('exit', r); const t = setTimeout(r, 2000); t.unref?.(); });
    server = spawnServer();
    const rebooted = await pollUntil(async () => {
      try { const r = await fetch(BASE + '/api/state'); return r.ok; } catch { return null; }
    }, 15000);
    const rq = rebooted ? await queryBg(RS.id, rs1.id) : null;
    check('background tasks do not survive a server restart (the old id answers unknown)',
      !!rebooted && rq?.ok === false && /no background task/.test(rq.text) && rq.text.includes(rs1.id),
      `rebooted=${!!rebooted} query=${rq ? rq.text.slice(0, 50) : 'n/a'}`);
  }

  // 22. session deletion kills its tasks (req 8)
  const D1 = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-delete' }));
  const d1 = await startBg(D1.id, 'sleep 5.23');
  if (!d1.id) {
    check('deleting a session kills its background tasks', false, `no task id: ${d1.text.slice(0, 70)}`);
    await api('DELETE', `/api/sessions/${D1.id}`);
  } else {
    await api('DELETE', `/api/sessions/${D1.id}`);
    const gone = await pollUntil(() => (pgrep('sleep 5[.]23') ? null : true), 5000);
    check('deleting a session kills its background tasks', !!gone,
      gone ? '' : 'the sleep survived the session deletion');
  }

  // 23. end-to-end, model side (req 9): the new tools are offered to the model
  const E1 = j(await api('POST', '/api/sessions', {
    personaId: persona.id, name: 'bg-e2e', message: 'leak-probe: background catalog',
  }));
  const e1EchoDoc = await pollUntil(async () => {
    const d = j(await api('GET', `/api/sessions/${E1.id}`));
    return d.status === 'idle' && findBlock(d, 'text', (b) => b.text.includes('"probe":"leak-probe"')) ? d : null;
  }, 20000);
  let e1Echo = null;
  try { e1Echo = JSON.parse(findBlock(e1EchoDoc, 'text', (b) => b.text.includes('"probe":"leak-probe"'))?.b?.text || ''); } catch { /* asserted below */ }
  const toolNames = e1Echo?.tool_names || null;
  check('the model is offered the background tools (leak-probe tool_names)',
    Array.isArray(toolNames) && toolNames.includes('shell')
    && toolNames.includes('background_output') && toolNames.includes('kill_background'),
    toolNames ? JSON.stringify(toolNames) : 'no leak-probe echo (mock path broken)');

  // 24. end-to-end, model side (req 1, 5, 11): the model issues the background
  // call, the notification wakes the session, the request stays well-formed
  await api('POST', `/api/sessions/${E1.id}/message`, { text: 'bg-e2e: run a command in the background' });
  const e1ToolDoc = await pollUntil(async () => {
    const d = j(await api('GET', `/api/sessions/${E1.id}`));
    const call = (d.transcript || []).flatMap((m) => m.blocks || [])
      .find((b) => b.type === 'tool_use' && b.name === 'shell' && b.args?.background === true);
    return call && findBlock(d, 'tool_result', (b) => b.toolUseId === call.callId) ? d : null;
  }, 15000);
  const bgCall = (e1ToolDoc?.transcript || []).flatMap((m) => m.blocks || [])
    .find((b) => b.type === 'tool_use' && b.name === 'shell' && b.args?.background === true);
  const bgResult = e1ToolDoc ? findBlock(e1ToolDoc, 'tool_result', (b) => b.toolUseId === bgCall?.callId) : null;
  const bgIdFromResult = bgResult ? (BG_ID.exec(String(bgResult.b?.text))?.[0] || null) : null;
  if (!bgIdFromResult) {
    check('end to end: the model starts a background task, is woken by the notification, request stays well-formed',
      false, `the model's background call returned without a task id: ${String(bgResult?.b?.text || 'no result').slice(0, 60)}`);
  } else {
    const e1FlowDoc = await pollUntil(async () => {
      const d = j(await api('GET', `/api/sessions/${E1.id}`));
      return d.status === 'idle' && findBlock(d, 'text', (b) => b.text.includes('"probe":"bg-echo"')) ? d : null;
    }, 30000);
    let flowEcho = null;
    try { flowEcho = JSON.parse(findBlock(e1FlowDoc, 'text', (b) => b.text.includes('"probe":"bg-echo"'))?.b?.text || ''); } catch { /* asserted below */ }
    const flowMsgs = flowEcho?.messages || null;
    const flowNotif = (flowMsgs || []).filter((m) => m.role === 'system'
      && String(m.content || '').includes('[background') && String(m.content || '').includes(bgIdFromResult));
    const notifContent = String(flowNotif[0]?.content || '');
    const flowPair = pairingProblems(flowMsgs);
    check('end to end: the model starts a background task, is woken by the notification, request stays well-formed',
      !!bgCall && flowMsgs !== null && flowNotif.length === 1
      && /exit 0/.test(notifContent) && /bg-e2e-output/.test(notifContent) && flowPair.length === 0,
      `call=${!!bgCall} notifCount=${flowNotif.length} pair=${flowPair.slice(0, 2).join('; ')}`);
  }

  // ==================================================================
  // ROUND 2 — appended contract checks. Everything above (1-24) is
  // untouched and must stay green. New behavior:
  //   A. shell gains timeout_ms (background-only, 1..86400000, overrides
  //      execution.timeoutMs in both directions).
  //   B. the process-tree fate by ending: natural done leaves the command's
  //      own backgrounded processes alive; timeout and kill_background still
  //      kill the whole tree.
  // ==================================================================

  // 25. (A) a synchronous call carrying timeout_ms is refused and never runs
  const TSY = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-tms-sync' }));
  const tmsFile = path.join(WS_DIR, 'tms-sync.txt');
  const syncTms = await bgTool(TSY.id, 'shell', { command: 'echo tms-sync-ran > tms-sync.txt', timeout_ms: 5000 });
  check('a sync shell call with timeout_ms is refused and the command never runs',
    syncTms.json?.ok === false
    && /timeout_ms/.test(String(syncTms.json?.text || '')) && /background/i.test(String(syncTms.json?.text || ''))
    && !fs.existsSync(tmsFile),
    `ok=${syncTms.json?.ok} text=${String(syncTms.json?.text || '').slice(0, 70)} fileCreated=${fs.existsSync(tmsFile)}`);

  // 26. (A) value validation: non-positive, non-integer, over cap — no task
  const badTms = [];
  for (const v of [0, -5, 'abc', 90000000]) {
    const s = j(await api('POST', '/api/sessions', {
      personaId: persona.id, name: `bg-tms-bad-${String(v).replace(/[^a-z0-9]/gi, '')}`,
    }));
    badTms.push({ v, r: await bgTool(s.id, 'shell', { command: 'echo tms-refused-probe', background: true, timeout_ms: v }) });
  }
  check('background timeout_ms validation: non-positive, non-integer and over-cap values are refused without starting a task',
    badTms.every((x) => x.r.json?.ok === false
      && !BG_ID.test(String(x.r.json?.text || '')) && /timeout_ms/.test(String(x.r.json?.text || ''))),
    badTms.filter((x) => !(x.r.json?.ok === false && !BG_ID.test(String(x.r.json?.text || ''))))
      .map((x) => `${JSON.stringify(x.v)} -> ok=${x.r.json?.ok}`).join(' | ').slice(0, 140));

  // 27. (A) short direction: timeout_ms 2000 overrides the 60000 global;
  // status timeout, exit 124, the Runner marker with the actual ms, and the
  // notification keeps its format
  const TS7 = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-tms-short' }));
  const t7 = await bgTool(TS7.id, 'shell', { command: 'sleep 4.4; echo never-tms-short', background: true, timeout_ms: 2000 });
  const id7 = BG_ID.exec(String(t7.json?.text || ''))?.[0] || null;
  if (!id7) {
    check('timeout_ms overrides the global timeout (short direction): killed at its own 2000ms, status timeout, exit 124, marker with the actual ms; the notification keeps its format',
      false, `no task id: ${String(t7.json?.text || '').slice(0, 70)}`);
  } else {
    const out7 = await pollUntil(async () => {
      const r = await queryBg(TS7.id, id7);
      if (r.ok && /timeout/.test(r.text) && /exit 124/.test(r.text)) return { kind: 'timeout', text: r.text };
      if (r.ok && /done/.test(r.text)) return { kind: 'done', text: r.text };
      return null;
    }, 10000);
    let notif7 = null;
    if (out7?.kind === 'timeout') {
      notif7 = await pollUntil(async () => {
        const d = j(await api('GET', `/api/sessions/${TS7.id}`));
        const m = (d.transcript || []).find((mm) => mm.role === 'system'
          && String((mm.blocks || [])[0]?.text || '').includes(id7));
        return m ? String((m.blocks || [])[0]?.text || '') : null;
      }, 8000);
    }
    check('timeout_ms overrides the global timeout (short direction): killed at its own 2000ms, status timeout, exit 124, marker with the actual ms; the notification keeps its format',
      out7?.kind === 'timeout' && out7.text.includes('timeout after 2000ms')
      && !!notif7 && notif7.includes('[background') && notif7.includes('exit 124'),
      out7?.kind === 'done' ? 'the task completed done — timeout_ms was ignored (the 60000ms global applied)'
        : (out7 ? '' : 'neither timeout nor done within 10s'));
  }

  // 28. (A) long direction: global 1500, timeout_ms 30000 — the task must
  // outlive the global timeout and complete done (the experimental proof)
  const TS8 = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-tms-long' }));
  let t8Pass = false;
  let t8Detail = '';
  try {
    await api('PUT', '/api/config', { execution: { timeoutMs: 1500 } });
    const t8 = await bgTool(TS8.id, 'shell', { command: 'echo tms-long-marker; sleep 3.3', background: true, timeout_ms: 30000 });
    const id8 = BG_ID.exec(String(t8.json?.text || ''))?.[0] || null;
    if (!id8) {
      t8Detail = `no task id: ${String(t8.json?.text || '').slice(0, 70)}`;
    } else {
      const out8 = await pollUntil(async () => {
        const r = await queryBg(TS8.id, id8);
        if (r.ok && /done/.test(r.text) && /exit 0/.test(r.text) && r.text.includes('tms-long-marker')) return { kind: 'done' };
        if (r.ok && /timeout/.test(r.text)) return { kind: 'timeout' };
        return null;
      }, 12000);
      if (out8?.kind === 'done') t8Pass = true;
      else if (out8?.kind === 'timeout') t8Detail = 'the task was killed by the 1500ms global timeout — timeout_ms was ignored';
      else t8Detail = 'neither done nor timeout within 12s';
    }
  } finally {
    await api('PUT', '/api/config', { execution: { timeoutMs: 60000 } });
  }
  check('timeout_ms overrides the global timeout (long direction): a 30000ms task outlives a 1500ms global and completes done',
    t8Pass, t8Detail);

  // 29 + 32. (B) natural done leaves the command's own background process
  // alive; kill_background on the done task answers already-ended and spares
  // it. One flow, two checks.
  const NB = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-done-orphan' }));
  const nb = await bgTool(NB.id, 'shell', {
    command: 'nohup sleep 4.31 >/dev/null 2>&1 & echo bg-orphan-started', background: true,
  });
  const idNb = BG_ID.exec(String(nb.json?.text || ''))?.[0] || null;
  if (!idNb) {
    check('a naturally done task turns done promptly and leaves the command\'s own background process alive for its own duration',
      false, `no task id: ${String(nb.json?.text || '').slice(0, 70)}`);
    check('kill_background on a done task answers already ended, nothing to kill, and spares the leftover process',
      false, 'no task id');
  } else {
    const tNb0 = Date.now();
    const doneNb = await pollUntil(async () => {
      const r = await queryBg(NB.id, idNb);
      return r.ok && /done/.test(r.text) && /exit 0/.test(r.text) && r.text.includes('bg-orphan-started') ? r.text : null;
    }, 8000);
    const promptNb = !!doneNb && (Date.now() - tNb0) < 3000; // the leftover sleeps 4.31s — a task held by it lands ~4.7s
    const aliveAtDone = !!doneNb && pgrep('sleep 4[.]31') !== '';
    const krNb = doneNb ? await killBg(NB.id, idNb) : null;
    const aliveAfterKill = !!krNb && pgrep('sleep 4[.]31') !== '';
    let naturalEnd = null;
    let naturalMs = -1;
    if (aliveAfterKill) {
      naturalEnd = await pollUntil(() => (pgrep('sleep 4[.]31') ? null : true), 9000);
      naturalMs = Date.now() - tNb0;
    }
    check('a naturally done task turns done promptly and leaves the command\'s own background process alive for its own duration',
      !!doneNb && promptNb && aliveAtDone && !!naturalEnd && naturalMs > 2500,
      `done=${!!doneNb} prompt=${promptNb} aliveAtDone=${aliveAtDone} naturalEnd=${!!naturalEnd} at=${naturalMs}ms`);
    check('kill_background on a done task answers already ended, nothing to kill, and spares the leftover process',
      !!krNb && krNb.ok === true && krNb.text.includes(idNb)
      && /already ended/.test(krNb.text) && /nothing to kill/.test(krNb.text) && aliveAfterKill,
      krNb ? `answer: ${krNb.text.slice(0, 70)}; leftoverAlive=${aliveAfterKill}` : 'the task never reached done');
  }

  // 30. (B + A) a timeout_ms expiry still kills the whole tree: two long
  // sleeps in the command, zero survivors
  const TB = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-tms-tree' }));
  const tb = await bgTool(TB.id, 'shell', { command: 'sleep 300.23 & sleep 300.24', background: true, timeout_ms: 2500 });
  const idTb = BG_ID.exec(String(tb.json?.text || ''))?.[0] || null;
  if (!idTb) {
    check('a timeout_ms expiry still kills the whole process tree: two sleeps, zero survivors',
      false, `no task id: ${String(tb.json?.text || '').slice(0, 70)}`);
  } else {
    const outTb = await pollUntil(async () => {
      const r = await queryBg(TB.id, idTb);
      if (r.ok && /timeout/.test(r.text) && /exit 124/.test(r.text)) return r.text;
      if (r.ok && /done/.test(r.text)) return 'DONE';
      return null;
    }, 7000);
    let treeGoneTb = false;
    if (outTb && outTb !== 'DONE') {
      treeGoneTb = !!(await pollUntil(() => ((pgrep('sleep 300[.]23') || pgrep('sleep 300[.]24')) ? null : true), 4000));
    }
    check('a timeout_ms expiry still kills the whole process tree: two sleeps, zero survivors',
      !!outTb && outTb !== 'DONE' && outTb.includes('timeout after 2500ms') && treeGoneTb,
      outTb === 'DONE' ? 'the task completed done — timeout_ms was ignored'
        : (outTb ? '' : 'no timeout within 7s (timeout_ms ignored, the 60000ms global applies)'));
    // hygiene: in the red state the task is still running — stop it; when
    // already ended this answers already-ended and harms nothing
    await killBg(TB.id, idTb);
  }

  // 31. (B) kill_background still kills the whole tree: two long sleeps,
  // zero survivors, status killed (regression guard for the round-2 change)
  const KB2 = j(await api('POST', '/api/sessions', { personaId: persona.id, name: 'bg-kill-tree' }));
  const kb = await bgTool(KB2.id, 'shell', { command: 'sleep 300.25 & sleep 300.26', background: true });
  const idKb = BG_ID.exec(String(kb.json?.text || ''))?.[0] || null;
  if (!idKb) {
    check('kill_background still kills the whole process tree: two sleeps, zero survivors, status killed',
      false, `no task id: ${String(kb.json?.text || '').slice(0, 70)}`);
  } else {
    const krKb = await killBg(KB2.id, idKb);
    const goneKb = await pollUntil(() => ((pgrep('sleep 300[.]25') || pgrep('sleep 300[.]26')) ? null : true), 5000);
    const afterKb = await queryBg(KB2.id, idKb);
    check('kill_background still kills the whole process tree: two sleeps, zero survivors, status killed',
      krKb.ok === true && !!goneKb && afterKb.ok === true && /killed/.test(afterKb.text),
      `killOk=${krKb.ok} treeGone=${!!goneKb} status=${afterKb.text.slice(0, 50)}`);
  }
} finally {
  await cleanup();
}

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('\nserver log tail:\n' + serverLog.split('\n').filter(Boolean).slice(-25).join('\n'));
}
process.exit(failed.length ? 1 : 0);
