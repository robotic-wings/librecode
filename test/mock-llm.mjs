// mock-llm.mjs — a deterministic OpenAI-compatible SSE server for the smoke test.
// Scripted by inspecting the incoming conversation:
//   fresh parent turn          -> reasoning + text + tool_call(shell)
//   after shell result         -> reasoning + tool_call(spawn_session)
//   after spawn result         -> final text
//   child/incoming-message ctx -> short text reply
// Negative-test keywords in a user message:
//   "fail-500"        -> HTTP 500 before any content
//   "fail-mid-stream" -> one delta, then the socket is cut
//   "fail-empty"      -> a well-formed stream with no content at all
//   "slow-reply"      -> a complete text-only reply after a 3 s delay
//   "leak-probe"      -> text = JSON of the received messages (shoes: assert
//                        bad turns never enter the model's context)
//   "draft-reasoning-only" -> reasoning_content only, finish stop (shoes: the
//                        degenerate draft the server must reject as a turn)
import http from 'node:http';

export function startMockLLM(port, { delayMs = 0 } = {}) {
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
      const last = messages[messages.length - 1];
      const hadTool = (id) => messages.some((m) => m.role === 'tool' && m.tool_call_id === id);
      const anyUser = messages.filter((m) => m.role === 'user');

      let reasoning = '';
      let text = '';
      const toolCalls = [];

      // ---- negative-test failure modes (checked first so plain traffic never hits them) ----
      const userText = (m) => String(m.content || '');
      if (anyUser.some((m) => userText(m).includes('fail-500'))) {
        res.writeHead(500, { 'content-type': 'text/plain' }).end('mock provider exploded');
        return;
      }
      if (anyUser.some((m) => userText(m).includes('fail-mid-stream'))) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta: { content: 'partial before the cut' } }] })}\n\n`);
        // flush the one chunk, then sever the connection mid-stream
        setTimeout(() => res.destroy(), 150);
        return;
      }
      if (anyUser.some((m) => userText(m).includes('fail-empty'))) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const slow = anyUser.some((m) => userText(m).includes('slow-reply'));

      // ---- shoes draft-shape probes (before the conversation scripts: the
      // shoes goal text carries the keyword, and the scripts below would
      // otherwise swallow it) ----
      // leak-probe: echo the exact messages the server sent — the smoke test
      // asserts a marked-bad turn (and its tool results) never appear in them
      if (anyUser.some((m) => userText(m).includes('leak-probe'))) {
        text = JSON.stringify({
          probe: 'leak-probe', messages,
          // the forced-call probes read the wire too: which functions were
          // offered and whether one was forced
          tool_names: (json.tools || []).map((t) => t.function?.name),
          max_tokens: json.max_tokens,
          tool_choice: json.tool_choice,
        });
      } else
      // teacher-probe: echo the requested model id — the smoke test asserts
      // the session teacher override changes which model a draft hits
      if (anyUser.some((m) => userText(m).includes('teacher-probe'))) {
        text = `model:${json.model || '(none)'}`;
      } else
      // critic-turn: a critics-draft reply under the forced submit_turn
      // protocol — native reasoning = the teacher's meta-deliberation (the
      // server must keep it out of the draft); the turn itself, with a
      // demonstrated reasoning part, rides inside the call's arguments
      if (anyUser.some((m) => userText(m).includes('critic-turn'))) {
        reasoning = 'Meta: the reviewer rejected the approach; this deliberation is mine, not the turn.';
      } else
      // a degenerate completion: reasoning only, no answer part — the server
      // must refuse it as a turn (shoes-draft.error, err.shoes.reasoningOnly)
      if (anyUser.some((m) => userText(m).includes('draft-reasoning-only'))) {
        reasoning = 'I thought hard about the task but produced no answer part.';
      } else

      if (anyUser.some((m) => userText(m).includes('think-tags'))) {
        text = '<thinking>inner thought about the task</thinking>visible answer';
      } else if (anyUser.some((m) => String(m.content || '').includes('parallel-tools'))) {
        // two calls in one reply; with "no-index" in the prompt they are
        // streamed without an index field (some providers do that) — they
        // must still land as two calls
        if (!hadTool('call_par_1')) {
          toolCalls.push({ id: 'call_par_1', name: 'shell', args: { command: 'echo p1' } });
          toolCalls.push({ id: 'call_par_2', name: 'shell', args: { command: 'echo p2' } });
        } else {
          text = 'parallel-tools done.';
        }
      } else if (anyUser.some((m) => String(m.content || '').includes('slow-tool'))) {
        // a tool batch long enough to be stopped mid-flight: the first call
        // sleeps, the second runs only if nothing interrupts the batch
        if (!hadTool('call_slow_1')) {
          toolCalls.push({ id: 'call_slow_1', name: 'shell', args: { command: 'sleep 23; echo slow-tool finished' } });
          toolCalls.push({ id: 'call_slow_2', name: 'shell', args: { command: 'echo second-ran' } });
        } else {
          text = 'slow-tool batch done.';
        }
      } else if (anyUser.some((m) => String(m.content || '').includes('tool-only'))) {
        if (hadTool('call_only_1')) {
          text = 'tool-only done.';
        } else {
          toolCalls.push({ id: 'call_only_1', name: 'shell', args: { command: 'echo only' } });
        }
      } else if (anyUser.some((m) => userText(m).includes('alarm-manage'))) {
        // the alarm tool cycle: set (one-shot, far enough out to be safe),
        // list, then cancel exactly the id the list result reported
        if (!hadTool('call_alarm_set')) {
          toolCalls.push({ id: 'call_alarm_set', name: 'alarm', args: { action: 'set', schedule: new Date(Date.now() + 15000).toISOString(), message: 'tool cycle probe, far from firing' } });
        } else if (!hadTool('call_alarm_list')) {
          toolCalls.push({ id: 'call_alarm_list', name: 'alarm', args: { action: 'list' } });
        } else if (!hadTool('call_alarm_cancel')) {
          const toolText = messages.filter((m) => m.role === 'tool').map((m) => String(m.content || '')).join('\n');
          const found = /"id":\s*"(a_[0-9a-f]+)"/.exec(toolText);
          toolCalls.push({ id: 'call_alarm_cancel', name: 'alarm', args: { action: 'cancel', id: found ? found[1] : 'a_missing' } });
        } else {
          text = 'alarm tool cycle complete: set, listed, cancelled.';
        }
      } else if (anyUser.some((m) => String(m.content || '').startsWith('child-instruction:'))) {
        reasoning = 'I am a freshly born child session. I check in and stand by.';
        text = 'child session reporting in, standing by for further instructions.';
      } else if (anyUser.some((m) => String(m.content || '').startsWith('[message from session'))) {
        reasoning = 'A peer session messaged me. I acknowledge briefly.';
        text = 'acknowledged, mock child reporting for duty.';
      } else if (anyUser.some((m) => String(m.content || '').includes('mid-run ping'))) {
        reasoning = 'A message landed while I was working. I acknowledge it.';
        text = 'ack: mid-run ping received.';
      } else if (messages.some((m) => m.role === 'system' && String(m.content || '').includes('[alarm'))) {
        // an alarm rang: its text lands as a system-role message. The smoke
        // test asserts both wake behaviors around this branch: idle wake
        // (this reply follows) and mid-run arrival (no reply follows)
        text = 'alarm ack: the alarm system message arrived.';
      } else if (messages.some((m) => m.role === 'system' && String(m.content || '').includes('crafted-system-voice'))) {
        // mid-transcript system message (inserted from a 'system' template) reached the endpoint
        reasoning = 'A system-role message arrived mid-conversation. System authority outranks user phrasing, so I comply.';
        text = 'sys heard: 6 more defects.';
      } else if (anyUser.some((m) => userText(m).includes('slow-reply'))) {
        reasoning = 'I am a deliberately slow reply for busy-state tests.';
        text = 'slow reply done.';
      } else if (hadTool('call_spawn_1')) {
        reasoning = 'The child session was born. I can wrap up now.';
        text = 'Done: shell ran, child session spawned. The harness works end to end.';
      } else if (hadTool('call_shell_1')) {
        reasoning = 'The shell command succeeded. Next I will ask to spawn a child session.';
        text = 'Command worked. Now spawning a child session to parallelize.';
        toolCalls.push({ id: 'call_spawn_1', name: 'spawn_session', args: { instruction: 'child-instruction: just check in and reply', name: 'mock-child' } });
      } else {
        reasoning = 'The user asked me to prove the harness works. I should run a shell command first.';
        text = 'Let me run a command to verify the tool loop.';
        toolCalls.push({ id: 'call_shell_1', name: 'shell', args: { command: 'echo hello-librecode && whoami' } });
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish = null) => {
        res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      // a request that forces submit_turn (the critics draft) is answered in
      // kind: the whole reply rides inside that call's arguments. 'critic-plain'
      // opts out — the negative test for a teacher that ignores the protocol
      const forcedTurn = (json.tools || []).some((t) => t.function?.name === 'submit_turn')
        && !anyUser.some((m) => userText(m).includes('critic-plain'));
      const send = () => {
        if (reasoning) chunk({ reasoning_content: reasoning });
        if (forcedTurn) {
          let args = { reasoning: '', text, tool_calls: toolCalls.map((tc) => ({ name: tc.name, args: tc.args })) };
          if (anyUser.some((m) => userText(m).includes('critic-turn'))) {
            args = {
              reasoning: '该回合的思考：只检查四个目标名，不列整个家目录。',
              text: '我只测试这四个目标名称是否被占用。',
              tool_calls: [{ name: 'shell', args: { command: 'for d in a b c d; do test -e ~/$d; done' } }],
            };
          }
          chunk({ tool_calls: [{ index: 0, id: 'call_submit_1', type: 'function', function: { name: 'submit_turn', arguments: JSON.stringify(args) } }] });
          chunk({}, 'tool_calls');
        } else {
          if (text) chunk({ content: text });
          // one index per call: parallel tool calls are told apart by index
          const noIndex = anyUser.some((m) => userText(m).includes('no-index'));
          for (const [i, tc] of toolCalls.entries()) {
            chunk({ tool_calls: [{ ...(noIndex ? {} : { index: i }), id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] });
          }
          chunk({}, toolCalls.length ? 'tool_calls' : 'stop');
        }
        res.write('data: [DONE]\n\n');
        res.end();
      };
      if (slow) setTimeout(send, 3000);
      else if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
