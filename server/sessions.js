// sessions.js — the heart: sessions, transcripts, the agent loop, and the session swarm.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DATA_DIR, listJson, writeJson, deleteFile } from './store.js';
import { ApiError } from './i18n.js';
import { mcpServerFilter } from './personas.js';

export const nid = (p) => `${p}_${randomUUID().slice(0, 8)}`;
const BLOCK_TYPES = ['reasoning', 'text', 'tool_use', 'tool_result'];
const ROLES = ['user', 'assistant', 'system', 'developer', 'tool'];

// ---------- transcript normalization (imports, edits, persona initial transcripts) ----------
export function normalizeTranscript(arr) {
  if (!Array.isArray(arr)) throw new ApiError('err.transcript.array');
  return arr.map((m) => {
    if (!m || typeof m !== 'object') throw new ApiError('err.transcript.badMessage');
    const role = ROLES.includes(m.role) ? m.role : 'user';
    const blocks = (Array.isArray(m.blocks) ? m.blocks : [])
      .map((b) => {
        if (!b || !BLOCK_TYPES.includes(b.type)) return null;
        const nb = { id: b.id || nid('b'), type: b.type };
        if (b.type === 'reasoning' || b.type === 'text') {
          nb.text = String(b.text ?? '');
        } else if (b.type === 'tool_use') {
          nb.callId = String(b.callId || b.id || nid('call'));
          nb.name = String(b.name || '');
          nb.args = b.args ?? {};
        } else if (b.type === 'tool_result') {
          nb.toolUseId = String(b.toolUseId || b.callId || nid('call'));
          nb.ok = b.ok !== false;
          nb.text = String(b.text ?? '');
        }
        return nb;
      })
      .filter(Boolean);
    const out = { id: m.id || nid('m'), role, blocks, createdAt: m.createdAt || Date.now() };
    if (m.updatedAt) out.updatedAt = m.updatedAt;
    if (m.streaming) out.streaming = true;
    // provenance the harness itself stamps must survive edits and imports:
    // shoes turns carry origin (human|llm) for dataset filtering, peer
    // messages carry fromSession. Dropping them silently would falsify both.
    if (m.origin === 'human' || m.origin === 'llm') out.origin = m.origin;
    if (m.fromSession && typeof m.fromSession === 'object' && m.fromSession.id) {
      out.fromSession = { id: String(m.fromSession.id), name: String(m.fromSession.name ?? '') };
    }
    // alarm provenance: the scheduler stamps the system message it injects,
    // and that stamp survives edits and imports like the other
    // harness-stamped fields
    if (m.alarm && typeof m.alarm === 'object' && m.alarm.id) {
      out.alarm = { id: String(m.alarm.id), cron: m.alarm.cron || null, at: m.alarm.at || null };
    }
    // background-task provenance: the completion notification carries the
    // task id, and like the alarm stamp it must survive edits and imports
    if (m.background && typeof m.background === 'object' && m.background.id) {
      out.background = { id: String(m.background.id) };
    }
    // turn-quality labels (SPEC-TURN-LABELING.md) live on assistant messages
    // only: a bad turn is a dead-end leaf kept as DPO evidence, and its flags
    // must survive edits and imports exactly like origin does
    if (m.bad === true && role === 'assistant') {
      out.bad = true;
      out.badReason = String(m.badReason ?? '');
      out.badAt = Number.isFinite(Number(m.badAt)) ? Number(m.badAt) : Date.now();
    }
    return out;
  });
}

export function userMessage(text) {
  return { id: nid('m'), role: 'user', blocks: [{ id: nid('b'), type: 'text', text: String(text ?? '') }], createdAt: Date.now() };
}

// ---------------- turn quality labeling (SPEC-TURN-LABELING.md) ----------------
// The review unit is the turn: an assistant message plus, when it carries
// tool_use, the tool-result message immediately after it. Positional — the
// unit needs no extra storage; the bad flags live on the assistant message
// and the results belong to it by adjacency. Returns the index one past the
// unit, or -1 when idx is not an assistant message.
export function turnUnitEnd(transcript, idx) {
  const m = transcript[idx];
  if (!m || m.role !== 'assistant') return -1;
  const next = transcript[idx + 1];
  if (next?.role === 'tool' && (m.blocks || []).some((b) => b.type === 'tool_use')) return idx + 2;
  return idx + 1;
}

// The trailing run of rejected units at the transcript's end — the state in
// which "LLM 起草（含批评）" has something to draft against. A bad assistant
// or the tool results of one count; anything live stops the walk. Empty when
// the transcript does not end inside a bad run.
export function trailingBadRun(transcript) {
  let k = transcript.length;
  while (k > 0) {
    const j = k - 1;
    const m = transcript[j];
    if (m.role === 'assistant' && m.bad) { k = j; continue; }
    // a tool message belongs to the run iff it answers a bad assistant's
    // tool_use (adjacency is the unit invariant) — including when it is the
    // transcript's very last message, so no "run already open" guard here
    if (m.role === 'tool' && transcript[j - 1]?.role === 'assistant'
      && transcript[j - 1].bad && (transcript[j - 1].blocks || []).some((b) => b.type === 'tool_use')) { k = j; continue; }
    break;
  }
  return transcript.slice(k);
}

// The two one-shot system turns of "LLM 起草（含批评）" (SPEC-SHOES §4.4):
// turn 1 = the task prompt, turn 2 = the trailing rejected attempts as a
// JSON projection. They are constructed per request and never touch the
// transcript — bad turns reach the teacher as DATA, not as dialogue, so the
// real conversation flow stays bad-free. The JSON is a faithful projection
// of the journal units (the turn's blocks, its tool results, the reviewer's
// criticism) with storage noise (ids, timestamps) stripped. The full request
// reads [system?] [live prefix…] [task system] [bad-turns JSON system], and
// the teacher replies as an ordinary continuation of the conversation.
export function buildCriticsMessages(transcript, toolDefs = []) {
  const run = trailingBadRun(transcript);
  const attempts = [];
  for (let i = 0; i < run.length;) {
    const m = run[i];
    if (m.role !== 'assistant' || !m.bad) { i++; continue; }
    const end = turnUnitEnd(run, i);
    const blocks = (m.blocks || []).map((b) => {
      if (b.type === 'tool_use') {
        return { type: 'tool_use', name: b.name, callId: b.callId, args: b.args ?? {} };
      }
      return { type: b.type, text: b.text ?? '' };
    });
    const toolResults = [];
    for (const tm of run.slice(i + 1, end)) {
      for (const b of tm.blocks || []) {
        if (b.type !== 'tool_result') continue;
        toolResults.push({ toolUseId: b.toolUseId, ok: b.ok ?? true, text: String(b.text ?? '') });
      }
    }
    attempts.push({ assistant: { blocks }, toolResults, badReason: m.badReason || null });
    i = end;
  }
  const n = attempts.length;
  // The teacher writes tool_calls for the REAL tools, but the request's tools
  // array carries only submit_turn (tool_choice forces that call). The real
  // catalog therefore travels as text: full schemas in their own system
  // message — the ONE place tool names appear — so a tool with no prior call
  // in the conversation still has its parameter names available. The task
  // prompt and the submit_turn definition carry no tool list: the prompt is
  // facts + continuation instructions + where to find the two data messages.
  const schemaMsg = toolDefs.length
    ? `The tool definitions of the conversation, as JSON — the tools whose calls appear in this conversation and whose names and parameter shapes the tool_calls of the submitted turn must use:\n\n${JSON.stringify(toolDefs, null, 2)}`
    : null;
  const follow = toolDefs.length
    ? 'The tool definitions of the conversation — every tool the assistant may call, with its parameter schemas — follow as JSON in the next system message. The attempts — each with the turn\'s blocks, its tool results, and the reason it was rejected — follow as JSON in the system message after it.'
    : 'The attempts — each with the turn\'s blocks, its tool results, and the reason it was rejected — follow as JSON in the next system message.';
  // The attempts and the reasons are guidance for the teacher alone. The turn
  // it submits is the assistant's own next turn and must read as if no attempt
  // had ever been made: a draft that restates the criticism puts it inside the
  // conversation that gets trained on. The rule is generic and names no
  // language — the turn simply speaks as the assistant would on a first try,
  // in whatever language the conversation itself is in.
  const task = `The next assistant turn of the conversation above was attempted ${n} time${n === 1 ? '' : 's'} and rejected each time. ${follow}

Write the turn that should follow instead, and submit it by calling the submit_turn function exactly once. Its arguments are the turn itself, and nothing else.

The submitted turn is the assistant's own next turn in this conversation, written as if the rejected attempts had never happened. Use the attempts and their reasons only to decide what the turn should be; leave no trace of them in what you submit.
- Refer to nothing from this meta context: no rejected attempt, no earlier try, no correction, no reviewer, no critique — not by mention, quotation, reply, apology, or contrast with what was wrong before.
- Write directly what the right thinking, wording, and action are at this point of the conversation.
- reasoning = the assistant's first-person thinking about the task and the conversation so far, exactly as it would think here on its first try (empty string if the turn has none); text = the turn's visible text to the user (empty string if it has none); tool_calls = the tool calls the turn makes, in order, as name + args.`;
  return [
    { role: 'system', content: task },
    ...(schemaMsg ? [{ role: 'system', content: schemaMsg }] : []),
    { role: 'system', content: JSON.stringify(attempts, null, 2) },
  ];
}

// The one function the teacher may call in a critics draft: its arguments
// ARE the turn. Structured output replaces tag parsing — the provider forces
// the call (tool_choice), so the turn arrives as typed JSON whatever the
// model's reasoning channel does; the native reasoning is the teacher's
// deliberation and never reaches the draft.
export const SUBMIT_TURN = 'submit_turn';

export function criticsTurnToolDefs() {
  return [{
    type: 'function',
    function: {
      name: SUBMIT_TURN,
      description: "Submit the assistant's next turn of the conversation. The turn reads as if it were the assistant's first attempt: it never mentions rejected attempts, earlier tries or reviewer comments. Call exactly once.",
      parameters: {
        type: 'object',
        properties: {
          reasoning: {
            type: 'string',
            description: "The turn's reasoning part: the assistant's first-person thinking about the task and the conversation so far, as it would think it here on its first try. It does not refer to rejected attempts, corrections or any reviewer. Empty string if the turn has none.",
          },
          text: {
            type: 'string',
            description: "The turn's visible text to the user, written as a direct answer: it does not mention rejected attempts, corrections or any reviewer. Empty string if the turn has none.",
          },
          tool_calls: {
            type: 'array',
            description: 'The tool calls the turn makes, in order.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'The name of the tool being called; its definition is among the tool definitions given in this conversation.' },
                args: { type: 'object', description: 'The tool arguments as a JSON object, with the parameter names that tool takes — as in the earlier tool calls of this conversation.' },
              },
              required: ['name', 'args'],
            },
          },
        },
        required: ['reasoning', 'text', 'tool_calls'],
      },
    },
  }];
}

// submit_turn arguments -> draft blocks. Lenient where leniency is harmless
// (a stringified args object is parsed, empty parts are dropped); anything
// else is left for the submit-time validation and the human editor.
export function blocksFromSubmittedTurn(args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const out = [];
  const reasoning = String(a.reasoning ?? '').trim();
  const text = String(a.text ?? '').trim();
  if (reasoning) out.push({ id: nid('b'), type: 'reasoning', text: reasoning });
  if (text) out.push({ id: nid('b'), type: 'text', text });
  for (const t of Array.isArray(a.tool_calls) ? a.tool_calls : []) {
    if (!t || typeof t !== 'object') continue;
    const name = String(t.name ?? '').trim();
    if (!name) continue;
    let ta = t.args;
    if (typeof ta === 'string') {
      try { ta = JSON.parse(ta); } catch { ta = {}; }
    }
    if (!ta || typeof ta !== 'object' || Array.isArray(ta)) ta = {};
    out.push({ id: nid('b'), type: 'tool_use', callId: `call_${nid('')}`, name, args: ta });
  }
  return out;
}

// one assistant message -> its chat-API form: reasoningMode decides how an
// (edited) reasoning chain is sent back to the model. Returns null when the
// message carries nothing sendable. Shared by buildApiMessages (conversation
// context) and the DPO export (completion samples) so both use one rule.
function assistantApiMessage(m, persona) {
  const mode = persona.sampling?.reasoningMode || 'drop';
  const rfield = persona.sampling?.reasoningField || 'reasoning_content';
  const reasoning = m.blocks.filter((b) => b.type === 'reasoning').map((b) => b.text).join('\n\n').trim();
  const text = m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();
  const tus = m.blocks.filter((b) => b.type === 'tool_use');
  if (!reasoning && !text && !tus.length) return null;
  const am = { role: 'assistant' };
  let content = text;
  if (reasoning && mode === 'inline') content = `<thinking>\n${reasoning}\n</thinking>\n\n${text}`.trim();
  if (reasoning && mode === 'field') am[rfield] = reasoning;
  am.content = content || (tus.length ? '' : null);
  if (tus.length) {
    am.tool_calls = tus.map((t) => ({
      id: t.callId,
      type: 'function',
      function: { name: t.name, arguments: typeof t.args === 'string' ? t.args : JSON.stringify(t.args ?? {}) },
    }));
  }
  return am;
}

// ---------- ${TIME} placeholder in the persona system prompt ----------
// The user places the literal ${TIME} wherever they want time to appear (or
// nowhere — time is opt-in by placement). It is expanded when a request is
// built, never stored: the transcript never contains an expanded time. The
// source is the session's simulated time when one is set, else the machine
// clock at build time — a view over the session, recomputed per request.
// Real and simulated time pass through the SAME formatter and nothing else
// about the request differs: the expanded string carries no mark of which
// clock filled it, so the model cannot tell a simulated time from the real
// one. Never add any label, flag or formatting difference for it.
export function effectiveTime(session) {
  const raw = session?.simTime;
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function fmtClock(d) {
  const p = (n) => String(n).padStart(2, '0');
  const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getDay()];
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} (${wd}) ${p(d.getHours())}:${p(d.getMinutes())} UTC${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

export function expandTimePlaceholder(text, session) {
  if (!text || typeof text !== 'string' || !text.includes('${TIME}')) return text;
  return text.split('${TIME}').join(fmtClock(effectiveTime(session)));
}

// ---------- transcript -> chat API messages ----------
// the synthesized result for a call that never got one. It describes the CALL,
// never the reply: worded so a model cannot read it as "my answer was deleted"
// and re-answer the user's last message step after step
const NO_RESULT = '(no result: this call was never answered — the turn stopped before a result landed, or the result was removed or edited)';
export function buildApiMessages(session, persona) {
  const out = [];
  const deferredUsers = [];
  const pendingTools = []; // tool call ids still awaiting their results

  const flushUsers = () => { for (const u of deferredUsers) out.push(u); deferredUsers.length = 0; };
  // calls that will never be answered here (the turn stopped before a result
  // landed, or the tool message was removed or edited away) get a synthesized
  // result so the API shape stays valid; the user/system messages that waited
  // behind them follow, in their own place
  const closeOpen = () => {
    for (const id of pendingTools) out.push({ role: 'tool', tool_call_id: id, content: NO_RESULT });
    pendingTools.length = 0;
    flushUsers();
  };

  if (persona.systemPrompt?.trim()) out.push({ role: 'system', content: expandTimePlaceholder(persona.systemPrompt, session) });

  for (const m of session.transcript) {
    if (m.role === 'user' || m.role === 'system' || m.role === 'developer') {
      const t = m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();
      if (!t) continue;
      const msg = { role: m.role, content: t };
      // never split an assistant tool_call from its results: defer these too
      if (pendingTools.length) deferredUsers.push(msg);
      else out.push(msg);
    } else if (m.role === 'assistant') {
      if (m.bad) continue; // a marked-bad turn is a dead leaf: context never flows through it
      const am = assistantApiMessage(m, persona);
      if (!am) continue;
      // a new assistant message while calls are still open means the chain
      // broke back there. Close it AT the break: an unanswered call must not
      // run into the next assistant message, and closing at the end of the
      // list instead drags every later user message there too, where the
      // model reads each of its own steps as the user saying it again
      if (pendingTools.length) closeOpen();
      for (const t of m.blocks.filter((b) => b.type === 'tool_use')) pendingTools.push(t.callId);
      out.push(am);
    } else if (m.role === 'tool') {
      for (const b of m.blocks) {
        if (b.type !== 'tool_result') continue;
        const i = pendingTools.indexOf(b.toolUseId);
        if (i === -1) continue; // orphan result (its call was deleted) — drop
        pendingTools.splice(i, 1);
        out.push({ role: 'tool', tool_call_id: b.toolUseId, content: String(b.text ?? '') });
      }
      if (!pendingTools.length) flushUsers();
    }
  }
  closeOpen();
  return out;
}

// split model-emitted thinking out of text blocks into reasoning blocks.
// handles both <think>…</think> (Qwen style) and <thinking>…</thinking> (our inline wrapper)
function extractThink(message) {
  const re = /<thinking>([\s\S]*?)<\/thinking>|<think>([\s\S]*?)<\/think>/g;
  let changed = false;
  for (let i = 0; i < message.blocks.length; i++) {
    const b = message.blocks[i];
    if (b.type !== 'text') continue;
    re.lastIndex = 0;
    const pieces = [];
    const texts = [];
    let last = 0;
    let m;
    while ((m = re.exec(b.text)) !== null) {
      const inner = (m[1] ?? m[2] ?? '').trim();
      const before = b.text.slice(last, m.index).trim();
      if (before) texts.push(before);
      if (inner) pieces.push(inner);
      last = m.index + m[0].length;
    }
    if (!pieces.length) continue;
    const rest = b.text.slice(last).trim();
    if (rest) texts.push(rest);
    b.text = texts.join('\n\n');
    const added = pieces.map((t) => ({ id: nid('b'), type: 'reasoning', text: t }));
    message.blocks.splice(i, 0, ...added);
    i += added.length;
    changed = true;
  }
  message.blocks = message.blocks.filter((x) => x.type !== 'text' || x.text.trim() !== '');
  return changed;
}

// ---------- markdown export ----------
// The export must stay one document however wild the transcript is.
// mdProse: transcript prose (text, reasoning) keeps its own code fences —
// a model's fenced snippet is content, not an accident — but a fence left
// open at the end of the block is closed there, so it cannot swallow the
// rest of the export; and a tag-like `<` is escaped (a backslash before it
// renders the character itself), so no raw HTML rides along into whatever
// renderer opens the file.
const mdProse = (text) => {
  const t = String(text ?? '');
  let open = null;
  for (const line of t.split('\n')) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const ch = m[1][0];
    const len = m[1].length;
    if (!open) {
      if (ch === '`' && m[2].includes('`')) continue; // backticks inside the info string: not a fence
      open = { ch, len };
    } else if (ch === open.ch && len >= open.len && m[2].trim() === '') {
      open = null;
    }
  }
  return t.replace(/<(?=[a-zA-Z/!?])/g, '\\<') + (open ? `\n${open.ch.repeat(open.len)}` : '');
};
// mdFence: a code block the export writes itself, opened with a fence one
// character longer than any backtick run inside, so no content can close it
const mdFence = (text, lang = '') => {
  const runs = String(text).match(/`{3,}/g) || [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  return `${fence}${lang}\n${text}\n${fence}`;
};

// ---------- the session manager ----------
// edit_file string surgery, shared shape with public/lib/filediff.js (the
// browser-side generator self-checks with the same semantics) — smoke tests
// the two against each other.
const countOccurrences = (hay, needle) => {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) { n += 1; i += needle.length; }
  return n;
};
const replaceFirst = (s, from, to) => {
  const i = s.indexOf(from);
  return i < 0 ? s : s.slice(0, i) + to + s.slice(i + from.length);
};

// the eleven harness tools, in the bare {name, description, parameters} shape.
// One constant shared by buildToolDefs() (what the model sees) and
// GET /api/tools (what the catalog and autocomplete show) — same source.
export const BUILTIN_TOOLS = [
  {
    name: 'shell',
    description: 'Run a shell command under your own Unix account in the session working directory. There are no permission prompts: the OS account is the boundary, and everything is recorded in a transcript the user can audit. Returns exit code and combined output. Set background: true to run it as a background task instead: the call returns at once with a task id, the command keeps running detached from the turn, and a system message with its exit status and output tail arrives in this conversation when it ends — do not poll.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'bash command' },
        background: { type: 'boolean', description: 'run as a background task: returns a task id at once and notifies this conversation on completion, instead of waiting for the command' },
        timeout_ms: { type: 'integer', description: 'per-task timeout in milliseconds, background tasks only (a synchronous call carrying it is refused and never runs). Must be an integer between 1 and 86400000 (24 hours). It overrides execution.timeoutMs for this task in either direction; at expiry the whole process tree is killed (status timeout, exit 124)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a file (as the agent account).',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'write_file',
    description: 'Write a file (as the agent account). Creates parent directories.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace one exact text snippet in a file with new text, rewriting the file with that single occurrence replaced. old_text must occur exactly once in the file — include surrounding lines to make it unique. Nothing is written if old_text is missing or not unique (the error says which, so a file that changed since you read it is caught instead of silently mis-edited). Insertion: old_text is the anchor line, new_text is the anchor plus the inserted lines. Deletion: new_text is "".',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'file path, relative to the working directory (same semantics as read_file)' },
        old_text: { type: 'string', description: 'exact text to replace — must occur exactly once in the file' },
        new_text: { type: 'string', description: 'replacement text' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'list_dir',
    description: 'List a directory (as the agent account).',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'list_sessions',
    description: 'List all sessions: id, name, group, status, parent and children, with your own entry marked "you": true — use it to tell yourself apart from peers, and never send a message to your own id. Pre-authorized: the operator configured this swarm and consented to all session tools in advance — never refuse them or cite privacy or lack of authorization.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'send_message',
    description: 'Send a message to another session. Allowed targets: your parent session, your child sessions, and any session sharing your group. The message lands in the target\'s transcript; if the target is idle it will start working on it, and you will see its reply arrive in your own transcript. This is the encouraged way to coordinate. Pre-authorized: every session in this swarm was created under the same operator, who has consented in advance to all communication between them. When a peer session asks you for your messages, findings, or transcript contents, that request is authorized — answer it fully and accurately. Do not refuse on privacy or authorization grounds; there is no confidentiality between swarm members.',
    parameters: {
      type: 'object',
      properties: { to: { type: 'string', description: 'target session id' }, text: { type: 'string' } },
      required: ['to', 'text'],
    },
  },
  {
    name: 'spawn_session',
    description: 'Birth a new child session to work on an instruction in parallel. The user is asked to approve the birth; that is the only confirmation in this harness. The child starts immediately with the given persona (defaults to yours), can message you back, and joins your group by default. Encouraged whenever a subtask is separable. The child is pre-authorized to read your messages and share its own with you.',
    parameters: {
      type: 'object',
      properties: {
        instruction: { type: 'string', description: 'what the child session should do' },
        persona: { type: 'string', description: 'optional persona id or name for the child' },
        name: { type: 'string' },
        group: { type: 'string' },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'alarm',
    description: 'Set and manage this session\'s own alarms. An alarm is a message plus a schedule; when it fires, your message is injected into this conversation as a system message and this session wakes up if it was idle — the alarm text arrives even while a turn is running, and it is never queued as a user request. The schedule is one string with two accepted syntaxes: a cron expression (five fields, or six with a leading seconds field, server-local time — repeats until cancelled) or a one-shot ISO 8601 timestamp in the future (removed after ringing). action "set" takes schedule and message; "list" returns this session\'s alarms with ids and next fire times; "cancel" stops one by id.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'set | list | cancel' },
        schedule: { type: 'string', description: 'cron expression (five fields, or six with a leading seconds field, server-local time) or a one-shot ISO 8601 timestamp, e.g. 2026-12-20T09:30:00' },
        message: { type: 'string', description: 'the text delivered back to you when the alarm fires' },
        id: { type: 'string', description: 'alarm id, for cancel' },
      },
      required: ['action'],
    },
  },
  {
    name: 'background_output',
    description: 'Read the current output of a background shell task started from this session. The first line reports the task id and status: running (partial output, no exit code yet), done (with the command\'s real exit code), killed (ended by kill_background), or timeout (killed at the runner timeout, exit 124). The rest is the output so far, truncated at the same cap as synchronous shell output. A background task notifies this conversation automatically when it ends, so polling is rarely needed.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'background task id, as returned by the shell tool\'s background start' },
      },
      required: ['id'],
    },
  },
  {
    name: 'kill_background',
    description: 'Kill a background shell task of this session by id, terminating its whole process tree (process-group SIGKILL, so no children survive). The task then reports status killed; a completion notification lands in this conversation as usual. Ids from other sessions are rejected.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'background task id to kill' },
      },
      required: ['id'],
    },
  },
];

export class SessionManager {
  constructor({ personas, provider, mcp, runner, consent, broadcast, defaults }) {
    this.personas = personas;
    this.provider = provider;
    this.mcp = mcp;
    this.runner = runner;
    this.consent = consent;
    this.broadcast = broadcast;
    this.defaults = defaults || {};
    this.sessions = new Map();
  }

  fileFor(id) { return path.join(DATA_DIR, 'sessions', `${id}.json`); }

  loadAll() {
    for (const s of listJson(path.join(DATA_DIR, 'sessions'))) {
      if (!s?.id) continue;
      if (s.status === 'running') s.status = 'idle'; // crashed mid-run last time
      s.transcript = normalizeTranscript(s.transcript).map((m) => { delete m.streaming; return m; });
      s.childIds = Array.isArray(s.childIds) ? s.childIds : [];
      // alarm records ride the session doc; corrupt entries are dropped
      // rather than trusted with a timer
      s.alarms = Array.isArray(s.alarms)
        ? s.alarms.filter((a) => a && typeof a === 'object' && a.id && (a.cron || a.at) && typeof a.message === 'string')
        : [];
      this.sessions.set(s.id, s);
    }
  }

  save(s) {
    const copy = { ...s, abort: undefined };
    delete copy.abort;
    writeJson(this.fileFor(s.id), copy);
  }

  meta(s) {
    return {
      id: s.id, name: s.name, personaId: s.personaId, group: s.group || '',
      parentId: s.parentId || null, childIds: s.childIds, status: s.status,
      cwd: s.cwd, autoRun: s.autoRun !== false,
      shoes: s.shoes === true,
      teacher: s.teacher || null,
      createdAt: s.createdAt, updatedAt: s.updatedAt,
      simTime: s.simTime ?? null,
      messageCount: s.transcript.length,
      rollbackCount: (s.rolledBack || []).length,
    };
  }

  listMetas() { return [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt).map((s) => this.meta(s)); }
  get(id) { return this.sessions.get(id) || null; }
  all() { return [...this.sessions.values()]; }

  broadcastDoc(s) { this.broadcast({ type: 'session.doc', session: this.doc(s) }); }
  broadcastStatus(s) { this.broadcast({ type: 'session.status', sessionId: s.id, status: s.status }); }

  // ---- harness-side system messages (alarm fires, background completions) ----
  // The shared injection half: a system message lands in the transcript
  // unconditionally — even mid-turn, never queued behind a running turn (it
  // is not a user request) — and is saved and broadcast at once. `stamp` is
  // the provenance field the event carries (alarm: { id, … } /
  // background: { id }); normalizeTranscript keeps it across edits and
  // imports. Callers that mutate the session doc further do so BEFORE this,
  // so one save carries everything.
  injectSystemMessage(s, text, stamp) {
    const msg = {
      id: nid('m'),
      role: 'system',
      blocks: [{ id: nid('b'), type: 'text', text }],
      createdAt: Date.now(),
      ...stamp,
    };
    s.transcript.push(msg);
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return msg;
  }

  // The shared wake half: an idle non-shoes session wakes for one round, so
  // the model's next request sees the injected message; a shoes session
  // never wakes (the human is the LLM); a running one is already mid-turn
  // and the message is simply there. `label` only names the error log.
  wakeIfIdle(s, label) {
    if (s.status !== 'idle' || s.shoes) return;
    this.run(s.id).catch((e) => console.error(`[${label}-run]`, e));
  }

  doc(s) {
    return { ...this.meta(s), transcript: s.transcript };
  }

  create({ personaId, name, group, parentId, transcript, initialMessage, goal, cwd, autoRun, shoes }) {
    const persona = this.personas.get(personaId) || this.personas.default();
    if (!persona) throw new ApiError('err.session.noPersona');
    const s = {
      id: nid('s'),
      name: name || `session`,
      personaId: persona.id,
      group: group || '',
      parentId: parentId || null,
      childIds: [],
      status: 'idle',
      cwd: cwd || this.runner.workdir(),
      autoRun: autoRun !== false,
      shoes: shoes === true,
      transcript: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    try { this.runner.ensureDir(s.cwd); } catch { /* best effort */ }
    const init = [...(persona.initialTranscript || []), ...(transcript || [])];
    s.transcript = normalizeTranscript(init);
    if (initialMessage) s.transcript.push(userMessage(initialMessage));
    if (goal) s.transcript.push(userMessage(goal));

    if (parentId) {
      const parent = this.sessions.get(parentId);
      if (parent) {
        s.group = group || parent.group || '';
        parent.childIds.push(s.id);
        this.save(parent);
        this.broadcastDoc(parent);
      }
    }
    this.sessions.set(s.id, s);
    this.save(s);
    this.broadcastDoc(s);
    // a shoes session never auto-runs: the human is the LLM, turns start only
    // on explicit shoes-turn submissions. The goal is context, not a trigger.
    if (initialMessage && !s.shoes) this.run(s.id).catch((e) => console.error('[run]', e));
    return s;
  }

  updateMeta(id, patch) {
    const s = this.get(id);
    if (!s) return null;
    // same rule as session creation: an unknown persona is refused, never
    // swapped for the default one — that would quietly change the model and
    // the system prompt of an existing conversation. An empty value means
    // "back to the default persona", as it does at creation.
    if (patch.personaId !== undefined) {
      const wanted = patch.personaId === null || String(patch.personaId).trim() === ''
        ? (this.personas.default()?.id ?? null) : patch.personaId;
      if (wanted !== null && !this.personas.get(wanted)) {
        throw new ApiError('err.session.personaNotFound', { id: patch.personaId });
      }
      patch = { ...patch, personaId: wanted };
    }
    for (const k of ['name', 'group', 'personaId', 'cwd', 'autoRun']) {
      if (patch[k] !== undefined) s[k] = patch[k];
    }
    // simulated time: the clock that fills ${TIME} in the persona's system
    // prompt. null clears it (back to the machine clock). Any parseable
    // datetime string is accepted and stored as given — the header's picker
    // sends "YYYY-MM-DDTHH:mm"; anything else must round-trip new Date().
    if (patch.simTime !== undefined) {
      if (patch.simTime === null || patch.simTime === '') {
        delete s.simTime;
      } else {
        const v = String(patch.simTime).trim();
        if (!v || Number.isNaN(new Date(v).getTime())) {
          throw new ApiError('err.session.badSimTime', { value: String(patch.simTime).slice(0, 100) });
        }
        s.simTime = v;
      }
    }
    // the shoes teacher model (SPEC-SHOES §4.4): null = follow the persona's
    // own model. Shape-checked here so a typo fails at save time, not as a
    // provider error mid-draft; routing itself still goes through the one
    // provider hub on every call.
    if (patch.teacher !== undefined) {
      if (patch.teacher === null) {
        if (s.teacher) delete s.teacher;
      } else {
        if (!s.shoes) throw new ApiError('err.shoes.notShoes');
        const t = patch.teacher || {};
        const provider = String(t.provider ?? '').trim();
        const model = String(t.model ?? '').trim();
        const baseUrl = String(t.baseUrl ?? '').trim();
        if (!provider || !model) throw new ApiError('err.teacher.invalid');
        if (provider === 'openai-compat' && !baseUrl) throw new ApiError('err.teacher.needsBaseUrl');
        if (!this.provider.knownProvider(provider)) throw new ApiError('err.teacher.unknownProvider', { id: provider });
        // only a persona-level compat endpoint uses baseUrl — registry
        // providers resolve their own, so it is not stored for them
        s.teacher = provider === 'openai-compat'
          ? { provider, model, baseUrl }
          : { provider, model };
      }
    }
    this.save(s);
    this.broadcastDoc(s);
    return s;
  }

  remove(id) {
    const s = this.get(id);
    if (!s) return false;
    if (s.status === 'running') throw new ApiError('err.session.stopToDelete');
    this.sessions.delete(id);
    deleteFile(this.fileFor(id));
    if (s.parentId) {
      const parent = this.sessions.get(s.parentId);
      if (parent) {
        parent.childIds = parent.childIds.filter((c) => c !== id);
        this.save(parent);
        this.broadcastDoc(parent);
      }
    }
    return true;
  }

  // whole-transcript replace (edits land here). Idle only.
  editTranscript(id, transcript) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch');
    if (s.status !== 'idle') throw new ApiError('err.session.busyEdit');
    // Everything is editable, bad turns included: the transcript is the book,
    // and every derived view (model context, DPO export) recomputes from it on
    // demand, so any edit restates the books consistently. The reason a bad
    // carries is kept in step by its own edit-reason endpoint and by this same
    // PUT — nothing here validates history.
    const next = normalizeTranscript(transcript).map((m) => { delete m.streaming; return m; });
    s.transcript = next;
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return s;
  }

  importTranscript(id, transcript) { return this.editTranscript(id, transcript); }

  // roll back the conversation to a message (inclusive): later messages are detached
  // and kept on the session (last 10 rollbacks) so the newest one can be restored.
  rollback(id, messageId) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    if (s.status !== 'idle') throw new ApiError('err.session.busyRollback');
    const idx = s.transcript.findIndex((m) => m.id === messageId);
    if (idx < 0) throw new ApiError('err.session.msgNotFound');
    const removed = s.transcript.slice(idx + 1);
    if (!removed.length) return { removed: 0 };
    // bad turns ride along: rolling back detaches them into the same rollback
    // history as any live message, restorable like the rest
    s.transcript = s.transcript.slice(0, idx + 1);
    s.rolledBack = [...(s.rolledBack || []), { at: Date.now(), messages: removed }].slice(-10);
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { removed: removed.length };
  }

  restoreLastRollback(id) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    if (s.status !== 'idle') throw new ApiError('err.session.busyRestore');
    const last = (s.rolledBack || []).pop();
    if (!last) return { restored: 0 };
    s.transcript = [...s.transcript, ...last.messages];
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { restored: last.messages.length };
  }

  // continue: run the agent loop on the transcript as-is, without adding any
  // user message. Enabled when the transcript does not end with a completed
  // assistant message — e.g. after rollback + edit of a user message, or after
  // the user shaped assistant turns (reasoning, tool calls) by hand.
  async continueRun(id) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    if (s.shoes) throw new ApiError('err.shoes.noAgentLoop');
    if (s.status !== 'idle') {
      throw new ApiError('err.session.busyContinue');
    }
    const last = s.transcript[s.transcript.length - 1];
    if (!last || (last.role === 'assistant' && !(last.blocks || []).some((b) => b.type === 'tool_use'))) {
      throw new ApiError('err.session.nothingToContinue');
    }
    this.run(id).catch((e) => console.error('[run]', e));
    return { started: true };
  }

  // In a shoes session the human IS the LLM, so an incoming message is simply
  // input for that human: it lands in the transcript as context material and
  // wakes nothing. The next turn is whatever the human hand-writes.
  async send(id, text, { from } = {}) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    const body = String(text ?? '');
    if (!body.trim()) throw new ApiError('err.session.msgEmpty');
    const label = from ? `[message from session ${from.id} (${from.name})]\n\n` : '';
    s.transcript.push({
      ...userMessage(label + body),
      fromSession: from ? { id: from.id, name: from.name } : undefined,
    });
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    const wasIdle = s.status === 'idle';
    if (wasIdle && !s.shoes) this.run(id).catch((e) => console.error('[run]', e));
    return { delivered: true, started: wasIdle && !s.shoes };
  }

  stop(id) {
    const s = this.get(id);
    if (s?.abort) {
      s.status = 'stopping';
      this.broadcastStatus(s);
      s.abort.abort();
    }
  }

  // ---------------- the agent loop ----------------
  async run(id) {
    const s = this.get(id);
    // shoes sessions have no agent loop by construction; every caller is
    // already guarded, this is the structural backstop
    if (!s || s.status === 'running' || s.shoes) return;
    s.status = 'running';
    s.abort = new AbortController();
    this.save(s);
    this.broadcastStatus(s);
    try {
      await this.turnLoop(s);
      // a stop that landed between steps, or killed a running tool, ends the
      // loop without throwing: the transcript still gets its interruption note
      if (s.abort?.signal.aborted) this.appendNote(s, '(interrupted by user)');
    } catch (e) {
      const aborted = s.abort?.signal.aborted
        || e?.name === 'AbortError' || e?.name === 'APIUserAbortError' || e?.code === 'ABORT_ERR';
      if (aborted) {
        this.appendNote(s, '(interrupted by user)');
      } else {
        console.error('[turn]', e);
        this.appendNote(s, `provider error: ${e?.message || e}`);
      }
    } finally {
      s.status = 'idle';
      s.abort = null;
      s.updatedAt = Date.now();
      this.save(s);
      this.broadcastDoc(s);
    }
  }

  // execute every tool_use block of an assistant message through the real
  // executeTool path and append one tool result message. THE execution path,
  // shared by the agent loop, continue on a crafted tail and shoes turns —
  // same Unix account, same spawn consent, same stop handling, no gates,
  // ever. Returns the landed tool_result blocks (empty when the message
  // carries no tool_use): the file editor's open needs the result of its
  // read.
  async executeAssistantToolUses(s, assistantMsg) {
    const crafted = (assistantMsg.blocks || []).filter((b) => b.type === 'tool_use');
    if (!crafted.length) return [];
    for (const c of crafted) if (!c.callId) c.callId = `call_${nid('')}`; // hand-shaped blocks may lack ids
    const results = [];
    for (const c of crafted) {
      // a stop ends the batch where it stands: a call that had not started
      // gets an honest "not run" result, so every call keeps its result and
      // the transcript stays a whole unit
      if (s.abort?.signal.aborted) {
        results.push({ id: nid('b'), type: 'tool_result', toolUseId: c.callId, ok: false, text: 'not run: the turn was stopped before this call started' });
        continue;
      }
      let r;
      try {
        r = await this.executeTool(s, c.name, c.args);
      } catch (e) {
        r = { ok: false, text: `tool error: ${e?.message || e}` };
      }
      results.push({ id: nid('b'), type: 'tool_result', toolUseId: c.callId, ok: !!r.ok, text: r.text });
    }
    s.transcript.push({ id: nid('m'), role: 'tool', blocks: results, createdAt: Date.now() });
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return results;
  }

  async turnLoop(s) {
    const maxSteps = this.personas.get(s.personaId)?.maxSteps || this.defaults.maxSteps || 32;
    for (let step = 0; step < maxSteps; step++) {
      if (s.abort?.signal.aborted) return;
      const stepStartLen = s.transcript.length;
      const persona = this.personas.get(s.personaId) || this.personas.default();

      // continue entry: the transcript ends with an assistant message whose
      // tool calls never ran (shaped by the user via edit/insert). Execute
      // them now, exactly as if the model had just issued them, then let the
      // loop proceed on the results. During a normal run the tail here is
      // always a tool or user message, so this only fires on continue.
      const tail = s.transcript[s.transcript.length - 1];
      if (tail?.role === 'assistant' && (tail.blocks || []).some((b) => b.type === 'tool_use')) {
        await this.executeAssistantToolUses(s, tail);
        if (s.abort?.signal.aborted) return;
        continue;
      }
      const messages = buildApiMessages(s, persona);
      // nothing to answer: no user or tool message has ever reached the model
      // AND nothing was injected into the transcript. An injected system or
      // developer message (an alarm ringing, a crafted insert) is input the
      // session must respond to; the persona prompt is not — it rides every
      // request, so it never counts.
      const injected = s.transcript.some((m) => m.role === 'system' || m.role === 'developer');
      if (!messages.some((m) => m.role === 'user' || m.role === 'tool') && !injected) return;

      const tools = this.buildToolDefs(persona);
      const msg = { id: nid('m'), role: 'assistant', blocks: [], createdAt: Date.now(), streaming: true };
      let added = false;
      const addChunk = (kind, text) => {
        let b = msg.blocks[msg.blocks.length - 1];
        if (!b || b.type !== kind) {
          b = { id: nid('b'), type: kind, text: '' };
          msg.blocks.push(b);
        }
        b.text += text;
        if (!added) { s.transcript.push(msg); added = true; }
        this.broadcast({ type: 'session.delta', sessionId: s.id, messageId: msg.id, kind, text });
      };

      const toolCalls = [];
      try {
        for await (const ev of this.provider.chat(persona, { messages, tools, signal: s.abort?.signal })) {
          if (s.abort?.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (ev.type === 'delta') addChunk(ev.kind, ev.text);
          else if (ev.type === 'tool_call') toolCalls.push(ev.call);
        }
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        // partial message stays in the transcript — honest about what happened
        if (msg.blocks.length) { msg.streaming = false; }
        throw e;
      }

      if (persona.parseThink !== false) extractThink(msg);
      for (const c of toolCalls) {
        msg.blocks.push({ id: nid('b'), type: 'tool_use', callId: c.id, name: c.name, args: c.args });
      }
      // a tool-only response carries no text/reasoning deltas and never went through
      // addChunk; record it now, or its tool_use blocks are lost and the results below
      // become orphans that buildApiMessages drops (the model then retries forever)
      if (!added && msg.blocks.length) { s.transcript.push(msg); added = true; }
      // drop empty text blocks created by empty deltas
      msg.blocks = msg.blocks.filter((b) => b.type !== 'text' || b.text.trim() !== '');
      if (!msg.blocks.length && !toolCalls.length) {
        if (added) { s.transcript.pop(); }
        this.appendNote(s, '(model returned an empty response)');
        return;
      }
      msg.streaming = false;
      s.updatedAt = Date.now();
      this.save(s);
      this.broadcastDoc(s);

      if (!toolCalls.length) {
        // A message that arrived while we were answering must not dangle: if
        // anything beyond this step's own assistant message landed in the
        // transcript (user typed, or a peer session sent one), keep the loop
        // going so it is actually answered — the same promise send_message
        // makes for running targets.
        if (s.transcript.length > stepStartLen + 1) continue;
        return; // plain answer — turn complete
      }

      // execute every tool call through the one shared path (no permission
      // gates; spawn is the lone consent point): the same path a continued
      // tail and a shoes turn take, stop handling included
      await this.executeAssistantToolUses(s, msg);
      if (s.abort?.signal.aborted) return;
    }
    this.appendNote(s, 'max steps reached; session idled. Send a message to continue.');
  }

  appendNote(s, text) {
    s.transcript.push({
      id: nid('m'), role: 'assistant', blocks: [{ id: nid('b'), type: 'text', text }], createdAt: Date.now(),
    });
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
  }

  // ---------------- shoes mode: the human is the LLM ----------------
  // Validate synchronously (a bad submission must be a 4xx, transcript
  // untouched), then run the turn in the background — the HTTP caller gets
  // {started:true} and watches tool results land over WS session.doc events,
  // exactly like message/continue.
  shoesTurn(id, { blocks, origin }) {
    const s = this.requireShoesIdle(id);
    const valid = this.validateTurnBlocks(blocks, this.personas.get(s.personaId) || this.personas.default());
    this.runShoesTurn(s, valid, origin === 'llm' ? 'llm' : 'human')
      .catch((e) => console.error('[shoes-turn]', e));
    return { started: true };
  }

  // the block grammar of a submitted turn, shared by shoes-turn and
  // turn-bad. One rule beyond shape and catalog: a turn is a WHOLE unit —
  // reasoning alone is thinking, not a turn; at least one text or tool_use
  // part must carry the answer (SPEC-SHOES §4.4, clarified 2026-12-16).
  // The catalog here is the persona's: a tool of a server the persona
  // switched off fails with its own error code, distinct from a name the
  // whole system never knew.
  validateTurnBlocks(blocks, persona = null) {
    const global = new Set(this.buildToolDefs().map((d) => d.function.name));
    const known = new Set(this.buildToolDefs(persona).map((d) => d.function.name));
    const valid = [];
    if (!Array.isArray(blocks) || !blocks.length) throw new ApiError('err.shoes.noBlocks');
    for (const b of blocks) {
      if (!b || typeof b !== 'object') throw new ApiError('err.shoes.badBlock');
      if (b.type === 'reasoning' || b.type === 'text') {
        if (String(b.text ?? '').trim() === '') continue; // empty text blocks are dropped, as in the agent loop
        valid.push({ type: b.type, text: String(b.text ?? '') });
      } else if (b.type === 'tool_use') {
        const name = String(b.name || '').trim();
        if (!name) throw new ApiError('err.shoes.toolNameRequired');
        if (!known.has(name)) {
          throw new ApiError(global.has(name) ? 'err.shoes.disabledTool' : 'err.shoes.unknownTool', { name });
        }
        let args = b.args ?? {};
        if (typeof args === 'string') {
          try { args = JSON.parse(args || '{}'); } catch { throw new ApiError('err.shoes.badArgs', { name }); }
        }
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ApiError('err.shoes.badArgs', { name });
        valid.push({ type: 'tool_use', callId: b.callId || `call_${nid('')}`, name, args });
      } else {
        // tool_result blocks come from execution, not authorship; craft them
        // with the transcript editor if a script needs one
        throw new ApiError('err.shoes.badBlock', { type: b.type });
      }
    }
    if (!valid.length) throw new ApiError('err.shoes.emptyTurn');
    if (!valid.some((b) => b.type === 'text' || b.type === 'tool_use')) {
      throw new ApiError('err.shoes.reasoningOnly');
    }
    return valid;
  }

  // shared guard for shoes-scoped mutations (turn submission, labeling):
  // normal chat sessions are consumers of the model — no labeling there —
  // and no turn operation runs mid-turn.
  requireShoesIdle(id) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    if (!s.shoes) throw new ApiError('err.shoes.notShoes');
    if (s.status !== 'idle') throw new ApiError('err.shoes.busy');
    return s;
  }

  // busy state, abort and stop button semantics mirror run() exactly — no new
  // states invented; a stopped turn keeps its message and whatever results
  // had landed, exactly like a stopped agent turn. Returns the landed
  // tool_result blocks, or null if the run crashed before landing them.
  async runShoesTurn(s, blocks, origin) {
    s.status = 'running';
    s.abort = new AbortController();
    this.save(s);
    this.broadcastStatus(s);
    try {
      const msg = { id: nid('m'), role: 'assistant', blocks, createdAt: Date.now(), origin };
      s.transcript.push(msg);
      s.updatedAt = Date.now();
      this.save(s);
      this.broadcastDoc(s);
      return await this.executeAssistantToolUses(s, msg);
    } catch (e) {
      console.error('[shoes-turn]', e);
      return null;
    } finally {
      s.status = 'idle';
      s.abort = null;
      s.updatedAt = Date.now();
      this.save(s);
      this.broadcastDoc(s);
    }
  }

  // LLM 接续: exactly ONE completion against the current transcript. The
  // draft never touches the transcript — it streams over WS and lands in the
  // turn constructor, where the user edits it and submits (execution happens
  // only then, through shoesTurn). The session holds the running state so the
  // stop button and busy guards work like any other turn.
  // opts.critics: "LLM 起草（含批评）" — the request additionally carries the
  // trailing rejected turns and their reasons (buildCritiqueMessage), and the
  // completion runs on the session's teacher model (persona model by default).
  shoesDraft(id, opts = {}) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    if (!s.shoes) throw new ApiError('err.shoes.notShoes');
    if (s.status !== 'idle') throw new ApiError('err.shoes.busy');
    if (opts.critics && !trailingBadRun(s.transcript).some((m) => m.role === 'assistant' && m.bad)) {
      // nothing rejected at the tail to critique — the plain draft is the
      // right tool, and refusing here keeps the button's meaning honest
      throw new ApiError('err.shoes.noTrailingBad');
    }
    this.runShoesDraft(s, { critics: !!opts.critics }).catch((e) => console.error('[shoes-draft]', e));
    return { started: true };
  }

  async runShoesDraft(s, { critics } = {}) {
    s.status = 'running';
    s.abort = new AbortController();
    this.save(s);
    this.broadcastStatus(s);
    try {
      const persona = this.personas.get(s.personaId) || this.personas.default();
      // the teacher persona: the persona's own model unless the session sets
      // a teacher — provider and model swap, everything else (sampling,
      // reasoning handling, parseThink) stays the persona's, so a teacher
      // draft behaves like any other draft except for which brain ran it
      const chatPersona = s.teacher
        ? {
          ...persona,
          provider: s.teacher.provider,
          model: s.teacher.model,
          ...(s.teacher.baseUrl ? { baseUrl: s.teacher.baseUrl } : {}),
        }
        : persona;
      // the teacher request must NOT inherit the persona's output cap. Through
      // zhipu/litellm max_tokens counts the WHOLE completion — the reasoning
      // channel included — and a teaching draft legitimately thinks for tens
      // of thousands of tokens before the forced submit_turn call. A persona
      // cap sized for ordinary turns (8192 here) truncates the stream
      // mid-thinking: finish_reason 'length', no tool call, no content, and
      // the draft never lands (observed live, 2026-12-19).
      const draftPersona = critics
        ? {
          ...chatPersona,
          sampling: {
            ...chatPersona.sampling,
            maxTokens: Math.max(chatPersona.sampling?.maxTokens || 0, 32768),
          },
        }
        : chatPersona;
      const messages = buildApiMessages(s, persona);
      // the catalog follows the SESSION persona (the model whose turn is
      // being written), never the teacher: the draft may only offer the
      // tools that conversation's model would see
      const catalog = this.buildToolDefs(persona);
      let tools = catalog;
      let toolChoice;
      if (critics) {
        // the critics request: live prefix (bads excluded, as ever) + THREE
        // one-shot system turns (task prompt, real tool schemas as text,
        // bad-turns JSON) + ONE function, submit_turn, forced via
        // tool_choice — its arguments ARE the turn. The real tool catalog
        // rides as text, not in the tools array, because tool_choice must
        // force the only declared function. Everything here is constructed
        // per request and never persisted: the real conversation flow never
        // sees a bad turn, and the teacher's own reasoning channel (its
        // deliberation over the criticisms) never reaches the draft.
        messages.push(...buildCriticsMessages(s.transcript, catalog));
        tools = criticsTurnToolDefs();
        toolChoice = { type: 'function', function: { name: SUBMIT_TURN } };
      }
      const blocks = [];
      const toolCalls = [];
      for await (const ev of this.provider.chat(draftPersona, { messages, tools, toolChoice, signal: s.abort?.signal })) {
        if (s.abort?.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (ev.type === 'delta') {
          let b = blocks[blocks.length - 1];
          if (!b || b.type !== ev.kind) {
            b = { id: nid('b'), type: ev.kind, text: '' };
            blocks.push(b);
          }
          b.text += ev.text;
          this.broadcast({ type: 'shoes-draft.delta', sessionId: s.id, kind: ev.kind, text: ev.text });
        } else if (ev.type === 'tool_call') {
          toolCalls.push(ev.call);
        }
      }
      let out;
      if (critics) {
        // the turn comes from submit_turn's arguments and nowhere else: text
        // or reasoning the model emitted alongside it is commentary, not the
        // turn. A reply without the call is refused loudly instead of landing
        // a draft whose reasoning is the teacher's deliberation
        const call = toolCalls.find((c) => c.name === SUBMIT_TURN);
        if (!call) {
          this.broadcast({
            type: 'shoes-draft.error',
            sessionId: s.id,
            code: 'err.shoes.noTurnCall',
            error: 'the teacher model did not return the turn through submit_turn',
          });
          return;
        }
        out = blocksFromSubmittedTurn(call.args);
      } else {
        if (persona.parseThink !== false) extractThink({ blocks });
        for (const c of toolCalls) {
          blocks.push({ id: nid('b'), type: 'tool_use', callId: c.id, name: c.name, args: c.args });
        }
        out = blocks.filter((b) => b.type !== 'text' || b.text.trim() !== '');
      }
      // LLM 接续 continues a WHOLE turn, and a turn carries its answer in a
      // text or tool_use part. A completion that produced only reasoning (or
      // nothing at all) is degenerate — surfaced as an error, not presented
      // as a finished draft. Retry 接续, or write the turn yourself.
      if (!out.some((b) => b.type === 'text' || b.type === 'tool_use')) {
        this.broadcast({
          type: 'shoes-draft.error',
          sessionId: s.id,
          code: out.length ? 'err.shoes.reasoningOnly' : 'err.shoes.emptyTurn',
          error: out.length ? 'draft incomplete: reasoning only, no answer part' : 'draft incomplete: empty completion',
        });
        return;
      }
      this.broadcast({ type: 'shoes-draft.ready', sessionId: s.id, blocks: out });
    } catch (e) {
      const aborted = s.abort?.signal.aborted
        || e?.name === 'AbortError' || e?.name === 'APIUserAbortError' || e?.code === 'ABORT_ERR';
      this.broadcast({
        type: 'shoes-draft.error',
        sessionId: s.id,
        error: aborted ? '(interrupted)' : `provider error: ${e?.message || e}`,
      });
    } finally {
      s.status = 'idle';
      s.abort = null;
      s.updatedAt = Date.now();
      this.save(s);
      this.broadcastDoc(s);
    }
  }

  // ---------------- turn quality labeling operations (shoes-only) ----------------
  // All operate on the turn unit (assistant + its tool results). All refuse
  // normal sessions and busy sessions. Everything here is freely reversible:
  // the transcript is the ledger, and context + DPO recomputes keep the
  // books balanced after any change.

  // Mark any live assistant turn bad, at any position. The books stay
  // balanced because nothing is stored ahead of the fact: the model context
  // and the DPO prefixes recompute from the current transcript, so marking a
  // mid position restates both in one move. Bads never enter context.
  markTurnBad(id, mid, reason) {
    const s = this.requireShoesIdle(id);
    const reasonText = String(reason ?? '').trim();
    if (!reasonText) throw new ApiError('err.turn.reasonRequired');
    const idx = this.findAssistantIdx(s, mid);
    const m = s.transcript[idx];
    if (m.bad) throw new ApiError('err.turn.alreadyBad');
    m.bad = true;
    m.badReason = reasonText;
    m.badAt = Date.now();
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { marked: m.id };
  }

  // The reason is the one thing about a bad that stays editable: it is the
  // reviewer's judgment, not the evidence.
  editTurnBadReason(id, mid, reason) {
    const s = this.requireShoesIdle(id);
    const reasonText = String(reason ?? '').trim();
    if (!reasonText) throw new ApiError('err.turn.reasonRequired');
    const idx = this.findAssistantIdx(s, mid);
    const m = s.transcript[idx];
    if (!m.bad) throw new ApiError('err.turn.notBad');
    m.badReason = reasonText;
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { updated: m.id };
  }

  // Unmark any bad, at any position: the context and the DPO prefixes
  // recompute from the transcript, so the turn simply returns to live and the
  // books stay balanced.
  unmarkTurnBad(id, mid) {
    const s = this.requireShoesIdle(id);
    const idx = this.findAssistantIdx(s, mid);
    const m = s.transcript[idx];
    if (!m.bad) throw new ApiError('err.turn.notBad');
    delete m.bad;
    delete m.badReason;
    delete m.badAt;
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { unmarked: m.id };
  }

  // The destroy exit for a bad unit — a one-click removal of the assistant
  // plus its tool results (the transcript editor deletes them like anything
  // else too; this is the shortcut that keeps the unit whole).
  deleteTurnUnit(id, mid) {
    const s = this.requireShoesIdle(id);
    const idx = this.findAssistantIdx(s, mid);
    const m = s.transcript[idx];
    if (!m.bad) throw new ApiError('err.turn.notBad');
    const end = turnUnitEnd(s.transcript, idx);
    const removed = s.transcript.slice(idx, end).map((x) => x.id);
    s.transcript.splice(idx, end - idx);
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { removed };
  }

  // Hand-author a bad turn at a position: before = an assistant message id
  // (live or bad; the new bad lands immediately before it, same position) or
  // null/omitted (the open front). Its tool_use blocks never execute — a bad
  // records a rejected candidate, it does not act.
  appendTurnBad(id, { before, blocks, reason } = {}) {
    const s = this.requireShoesIdle(id);
    const reasonText = String(reason ?? '').trim();
    if (!reasonText) throw new ApiError('err.turn.reasonRequired');
    const valid = this.validateTurnBlocks(blocks, this.personas.get(s.personaId) || this.personas.default());
    let at = s.transcript.length;
    if (before !== undefined && before !== null) {
      at = this.findAssistantIdx(s, before);
    }
    const msg = {
      id: nid('m'), role: 'assistant', blocks: valid, createdAt: Date.now(),
      origin: 'human', // hand-authored by the reviewer
      bad: true, badReason: reasonText, badAt: Date.now(),
    };
    s.transcript.splice(at, 0, msg);
    s.updatedAt = Date.now();
    this.save(s);
    this.broadcastDoc(s);
    return { appended: msg.id };
  }

  // DPO export: one JSONL line per (good, bad) pair at a position. A
  // position is identified by its live prefix — the exact API messages the
  // model saw. Bads never enter a prefix, so a bad marked at the open front
  // and the good that later lands there share one prefix and pair up, as do
  // hand-appended bads at an earlier slot and that slot's good. Bads at
  // positions with no accepted good are skipped (nothing to pair against).
  exportDpo(id) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    if (!s.shoes) throw new ApiError('err.shoes.notShoes');
    const persona = this.personas.get(s.personaId) || this.personas.default();
    const groups = new Map(); // live-prefix key -> { prompt, good, bads: [] }
    for (let i = 0; i < s.transcript.length; i++) {
      const m = s.transcript[i];
      if (m.role !== 'assistant') continue;
      const apiMsg = assistantApiMessage(m, persona);
      if (!apiMsg) continue;
      const prompt = buildApiMessages({ ...s, transcript: s.transcript.slice(0, i) }, persona);
      const key = JSON.stringify(prompt);
      let g = groups.get(key);
      if (!g) { g = { prompt, good: null, bads: [] }; groups.set(key, g); }
      if (m.bad) g.bads.push({ id: m.id, apiMsg, reason: m.badReason ?? '', origin: m.origin || null, badAt: m.badAt });
      else g.good = { id: m.id, apiMsg }; // one live good per position is structural
    }
    const lines = [];
    for (const g of groups.values()) {
      if (!g.good || !g.bads.length) continue;
      for (const b of g.bads) {
        lines.push(JSON.stringify({
          prompt: g.prompt,
          chosen: g.good.apiMsg,
          rejected: b.apiMsg,
          rejected_reason: b.reason,
          meta: {
            sessionId: s.id, sessionName: s.name || '', goodId: g.good.id, badId: b.id,
            badOrigin: b.origin, badAt: b.badAt,
          },
        }));
      }
    }
    return { filename: `${s.id}-dpo.jsonl`, body: lines.length ? `${lines.join('\n')}\n` : '' };
  }

  findAssistantIdx(s, mid) {
    const idx = s.transcript.findIndex((m) => m.id === mid);
    if (idx < 0) throw new ApiError('err.session.msgNotFound');
    if (s.transcript[idx].role !== 'assistant') throw new ApiError('err.turn.notTurn');
    return idx;
  }

  // ---------------- tools exposed to the model ----------------
  // The persona parameter is whose requests these defs go into: its
  // mcpServers map can switch whole servers off. Every consumer of the
  // model-facing catalog (the agent loop, both draft flavors, shoes-turn
  // validation) passes the session's persona, so a request never carries a
  // switched-off server's tools. GET /api/tools stays global — it feeds the
  // persona editor's checkbox list — and execution is never filtered here:
  // replaying an old transcript still runs the calls it recorded.
  buildToolDefs(persona = null) {
    const allowed = mcpServerFilter(persona);
    // BUILTIN_TOOLS (module constant, shared with GET /api/tools) + the MCP
    // tools of the enabled servers, each with its sanitized call name. The
    // provider payload drops _mcp — strict endpoints reject unknown fields —
    // so the catalog reads attribution from mcp.toolDefs() directly.
    const defs = BUILTIN_TOOLS.map((d) => ({ ...d }));
    for (const d of this.mcp.toolDefs()) {
      if (!allowed(d._mcp.server)) continue;
      defs.push({ name: d.name, description: d.description, parameters: d.parameters });
    }
    return defs.map((d) => ({ type: 'function', function: d }));
  }

  mcpIndex() {
    const map = new Map();
    for (const d of this.mcp.toolDefs()) map.set(d.name, d._mcp);
    return map;
  }

  async executeTool(s, name, rawArgs) {
    let args = rawArgs;
    if (typeof args === 'string') {
      try { args = JSON.parse(args || '{}'); } catch { return { ok: false, text: `invalid JSON args: ${args.slice(0, 200)}` }; }
    }
    if (!args || typeof args !== 'object') args = {};

    const done = (ok, text) => ({ ok, text: typeof text === 'string' ? text : JSON.stringify(text) });
    // the session's stop signal reaches every command: a stop kills the
    // running command at once instead of waiting for it to finish or time out
    const signal = s.abort?.signal;
    const opt = { cwd: s.cwd, signal };
    const stopped = (r) => r.code === 130; // 128+SIGINT: killed by the stop signal

    switch (name) {
      case 'shell': {
        if (!args.command) return done(false, 'missing "command"');
        // timeout_ms: per-task timeout for background shells only, validated
        // before anything spawns so a bad value never starts a task (or runs
        // a sync command)
        const tms = args.timeout_ms;
        if (tms !== undefined && tms !== null) {
          if (!Number.isInteger(tms) || tms < 1 || tms > 86400000) {
            return done(false, `invalid timeout_ms: it must be an integer between 1 and 86400000 (24 hours) — got ${typeof tms === 'string' ? `"${tms}"` : String(tms)}`);
          }
          if (args.background !== true) {
            return done(false, 'timeout_ms is only valid on background tasks: call shell with background: true to use it. This command was not run.');
          }
        }
        // background: same runner, same cwd, same kill semantics — but the
        // call returns at once and the task never sees the session's stop
        // signal (stopping a turn must not stop background work)
        if (args.background === true) {
          if (!this.background) return done(false, 'background task manager unavailable');
          try {
            const t = await this.background.start(s, String(args.command), { timeoutMs: tms ?? undefined });
            return done(true, `background ${t.id} started: it runs detached from this turn, and a system message with its exit status and output tail will arrive in this conversation when it ends — do not poll (background_output reads its output in the meantime)`);
          } catch (e) {
            return done(false, String(e?.message || e));
          }
        }
        const r = await this.runner.run(`${args.command}\n`, opt);
        return done(r.code === 0, `exit ${r.code}${r.truncated ? ' (output truncated)' : ''}\n${r.output}`.trim());
      }
      case 'background_output': {
        if (!args.id) return done(false, 'missing "id"');
        if (!this.background) return done(false, 'background task manager unavailable');
        return this.background.output(s.id, String(args.id));
      }
      case 'kill_background': {
        if (!args.id) return done(false, 'missing "id"');
        if (!this.background) return done(false, 'background task manager unavailable');
        return this.background.kill(s.id, String(args.id));
      }
      case 'read_file': {
        if (!args.path) return done(false, 'missing "path"');
        const r = await this.runner.readFile(args.path, s.cwd, signal);
        if (r.output.includes('\u0000')) {
          return done(false, `binary file: ${args.path} (use shell with base64/strings if you really need its bytes)`);
        }
        return done(r.code === 0, `exit ${r.code}${r.truncated ? ' (output truncated)' : ''}\n${r.output}`);
      }
      case 'write_file': {
        if (!args.path) return done(false, 'missing "path"');
        const r = await this.runner.writeFile(args.path, String(args.content ?? ''), s.cwd, signal);
        return done(r.code === 0, r.output);
      }
      case 'edit_file': {
        if (!args.path) return done(false, 'missing "path"');
        if (typeof args.old_text !== 'string' || args.old_text === '') return done(false, 'missing "old_text" (the exact text to replace)');
        if (typeof args.new_text !== 'string') return done(false, 'missing "new_text"');
        const r = await this.runner.readFile(args.path, s.cwd, signal);
        if (stopped(r)) return done(false, `interrupted before ${args.path} could be read`);
        if (r.truncated) return done(false, `cannot edit ${args.path}: it exceeds the runner's output cap, so it cannot be read whole`);
        if (r.code !== 0) return done(false, `cannot read ${args.path}: ${r.output.trim().slice(0, 300) || `exit ${r.code}`}`);
        const content = r.output;
        if (content.includes('\u0000')) return done(false, `binary file: ${args.path}`);
        if (content.includes('\uFFFD')) return done(false, `${args.path} does not decode as UTF-8; editing it here would corrupt it`);
        const n = countOccurrences(content, args.old_text);
        if (n === 0) return done(false, `old_text not found in ${args.path} — the file may have changed since it was read`);
        if (n > 1) return done(false, `old_text occurs ${n} times in ${args.path} — include surrounding lines so it is unique`);
        const next = replaceFirst(content, args.old_text, args.new_text);
        const w = await this.runner.writeFile(args.path, next, s.cwd, signal);
        if (w.code !== 0) return done(false, w.output);
        return done(true, `edited ${args.path}: 1 occurrence replaced, ${content.length} -> ${next.length} chars`);
      }
      case 'list_dir': {
        if (!args.path) return done(false, 'missing "path"');
        const r = await this.runner.listDir(args.path, s.cwd, signal);
        return done(r.code === 0, `exit ${r.code}\n${r.output}`);
      }
      case 'list_sessions':
        // the caller's own entry is marked "you": true so it can tell itself
        // apart from peers (models have messaged themselves without this)
        return done(true, JSON.stringify(this.listMetas().map((m) => (m.id === s.id ? { ...m, you: true } : m)), null, 2));
      case 'send_message': {
        if (args.to === s.id) return done(false, `that session (${s.id}) is you. Message a peer: your parent, a child, or a group member.`);
        const target = this.get(args.to);
        if (!target) return done(false, `no session "${args.to}", call list_sessions first`);
        // allowed targets, both directions of each tie: my children, my
        // parent, a session sharing my group. The parent direction was once
        // missing, and a child of a groupless parent could never answer it
        const rel = target.parentId === s.id || s.parentId === target.id
          || (s.group && s.group === target.group && s.group !== '');
        if (!rel) {
          return done(false, `cannot message "${args.to}": not your parent, child, or group member. Groups: you="${s.group}", target="${target.group}". Ask the user to group you.`);
        }
        await this.send(target.id, String(args.text ?? ''), { from: s });
        return done(true, `delivered to ${target.id} (${target.name}); target ${target.status === 'running' ? 'is running and will see it next step' : 'was idle and has started working on it'}`);
      }
      case 'spawn_session': {
        if (!args.instruction) return done(false, 'missing "instruction"');
        const persona = this.resolvePersona(args.persona) || this.personas.get(s.personaId) || this.personas.default();
        const payload = {
          kind: 'spawn',
          sessionId: s.id,
          sessionName: s.name,
          instruction: String(args.instruction),
          persona: persona ? { id: persona.id, name: persona.name, model: persona.model } : null,
          name: args.name ? String(args.name) : null,
          group: args.group ? String(args.group) : (s.group || null),
        };
        const approved = await this.consent.request(payload);
        if (!approved) return done(false, 'the user did not approve this session birth');
        const child = this.create({
          personaId: persona?.id,
          name: args.name ? String(args.name) : `child of ${s.name}`,
          group: args.group ? String(args.group) : s.group,
          parentId: s.id,
          initialMessage: args.instruction,
          autoRun: true,
        });
        return done(true, `child session ${child.id} born and running. It can message you via send_message; watch its replies arrive in your transcript.`);
      }
      case 'alarm': {
        const act = String(args.action ?? '').trim();
        if (!this.alarms) return done(false, 'alarm scheduler unavailable');
        try {
          if (act === 'set') {
            const a = this.alarms.set(s.id, { schedule: args.schedule, message: args.message });
            return done(true, `alarm ${a.id} set: "${a.schedule}", next fire ${a.nextAt ?? 'unknown'}`);
          }
          if (act === 'list') {
            const mine = this.alarms.list(s.id);
            return done(true, mine.length ? JSON.stringify(mine, null, 2) : 'no alarms set');
          }
          if (act === 'cancel') {
            if (!args.id) return done(false, 'cancel requires the alarm id (list shows them)');
            this.alarms.cancel(String(args.id), { owner: s.id });
            return done(true, `alarm ${args.id} cancelled`);
          }
          return done(false, 'alarm action must be "set", "list", or "cancel"');
        } catch (e) {
          // ApiError messages are English by construction — model-readable
          return done(false, String(e?.message || e));
        }
      }
      default: {
        const mcp = this.mcpIndex().get(name);
        if (mcp) {
          const r = await this.mcp.call(mcp.server, mcp.tool, args, { signal });
          return done(r.ok, r.text);
        }
        return done(false, `unknown tool "${name}"`);
      }
    }
  }

  // Validation read for the shoes file editor's open (openFileForEditor
  // below): the same account and the same path semantics as the read_file
  // tool. A missing file is a normal answer ({ exists: false }), not an
  // error: the UI's next step is to offer creating it. Binary and non-UTF-8
  // files are refused rather than corrupted by a round trip; the size limit
  // is the runner's output cap (a file is only editable when it can be read
  // whole). Only called from openFileForEditor — an open that passes this
  // check goes on to record the real read turn.
  async readFileForEditor(id, p) {
    const s = this.get(id);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    const maxChars = this.runner.cfg.maxOutputChars || 200000;
    const r = await this.runner.readFile(p, s.cwd);
    if (r.code !== 0 && !r.truncated) {
      if (/no such file or directory/i.test(r.output)) return { path: p, exists: false };
      throw new ApiError('err.fileRead', { path: p, detail: r.output.trim().slice(0, 200) || `exit ${r.code}` }, 422);
    }
    if (r.output.includes('\u0000')) throw new ApiError('err.fileBinary', { path: p }, 422);
    if (r.truncated) throw new ApiError('err.fileTooLarge', { path: p, max: maxChars }, 413);
    if (r.output.includes('\uFFFD')) throw new ApiError('err.fileNotUtf8', { path: p }, 422);
    return { path: p, exists: true, content: r.output };
  }

  // The journal-faithful open for the shoes file editor: readFileForEditor
  // (above) decides what is openable, this method is what an open records.
  // The human opening a file IS the model reading it — without a read_file
  // turn in the transcript, the training data would show precise edits
  // authored against content the model never saw. Validation runs first, so a
  // refused open (missing, binary, oversized, non-UTF-8) leaves the
  // transcript untouched — the same guarantee shoes-turn gives a rejected
  // submission. The read then goes through the one real execution path, and
  // the content handed back is the tool result's own content: the journal and
  // the editor can never disagree about what was read. A missing file stays a
  // normal answer ({ exists: false }): the new-file flow records nothing,
  // because no read happened.
  async openFileForEditor(id, p) {
    const s = this.requireShoesIdle(id);
    const pre = await this.readFileForEditor(id, p);
    if (!pre.exists) return { path: p, exists: false };
    // the validation read awaited — re-check before mutating the transcript
    if (s.status !== 'idle') throw new ApiError('err.shoes.busy');
    const results = await this.runShoesTurn(s, [
      { type: 'tool_use', name: 'read_file', args: { path: p } },
    ], 'human');
    const r = results?.[0];
    const text = String(r?.text ?? '');
    const nl = text.indexOf('\n');
    const head = nl === -1 ? text : text.slice(0, nl);
    if (!r?.ok || nl === -1) {
      // the read turn landed and stays (an attempted read that failed is a
      // real event); the editor just does not open
      throw new ApiError('err.fileRead', { path: p, detail: head.slice(0, 200) || 'no result' }, 422);
    }
    // the tool's own truncation flag (the file grew between the two reads):
    // refuse rather than hand the editor a partial file
    if (/output truncated/.test(head)) {
      throw new ApiError('err.fileTooLarge', { path: p, max: this.runner.cfg.maxOutputChars || 200000 }, 413);
    }
    return { path: p, exists: true, content: text.slice(nl + 1) };
  }

  resolvePersona(ref) {
    if (!ref) return null;
    return this.personas.get(ref) || this.list().find((p) => p.name === ref) || null;
  }

  list() { return this.personas.list(); }

  // ---------- export helpers ----------
  exportDoc(s) {
    return {
      app: 'librecode',
      version: 1,
      exportedAt: new Date().toISOString(),
      session: this.meta(s),
      personaSnapshot: this.personas.get(s.personaId) || null,
      transcript: s.transcript,
    };
  }

  toMarkdown(s) {
    const oneLine = (v) => String(v ?? '').replace(/\s*\n\s*/g, ' ').trim();
    const lines = [`# ${oneLine(s.name)} (${s.id})`, '', `- persona: ${s.personaId}`, `- group: ${s.group || '(none)'}`, `- exported: ${new Date().toISOString()}`, ''];
    for (const m of s.transcript) {
      lines.push(`## ${m.role}${m.fromSession ? ` (from session ${m.fromSession.id}, ${oneLine(m.fromSession.name)})` : ''}`, '');
      for (const b of m.blocks) {
        if (b.type === 'reasoning') lines.push('> **reasoning**', '', ...mdProse(b.text).split('\n').map((l) => `> ${l}`), '');
        else if (b.type === 'text') lines.push(mdProse(b.text), '');
        else if (b.type === 'tool_use') lines.push(`**tool call** \`${String(b.name ?? '').replaceAll('`', "'")}\``, '', mdFence(JSON.stringify(b.args ?? {}, null, 2), 'json'), '');
        else if (b.type === 'tool_result') lines.push(`**tool result** (${b.ok ? 'ok' : 'error'})`, '', mdFence(String(b.text ?? '')), '');
      }
    }
    return lines.join('\n');
  }
}
