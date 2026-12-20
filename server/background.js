// background.js — background shell tasks. A task is a shell command started
// through the same Runner as the synchronous shell tool (same bash -l, same
// script-over-stdin, same session cwd, same process-group kill, same output
// cap), except the tool call returns at once with the task id and the
// command runs detached from the turn. When a task ends — by finishing, by
// kill_background, or by a timeout (its own timeout_ms or the global one) —
// exactly one system message lands in the owning session's transcript
// (alarm semantics: unconditional, never queued behind a running turn; an
// idle non-shoes session wakes for one round; a shoes session only receives
// the message). Records live in memory only: after a restart every old id
// answers "no background task", and no task ever outlives the server
// process (the runner plants an orphan watchdog in every background job;
// timeout and kill also SIGKILL the whole tree). The session stop button
// never touches a task — background tasks are not wired to the session's
// AbortSignal; background means background.
import { nid } from './sessions.js';

// the first line every background_output answer starts with:
//   background <id> <status>[, exit <code>][ (output truncated)]
// 'running' carries partial output and no exit code; 'done' the command's
// real code; 'timeout' exit 124 (the runner's timeout convention); 'killed'
// no code (the group was SIGKILLed).
export function backgroundHeadLine(task, { truncated }) {
  const exit = (task.status === 'done' || task.status === 'timeout') && task.exitCode != null
    ? `, exit ${task.exitCode}` : '';
  return `background ${task.id} ${task.status}${exit}${truncated ? ' (output truncated)' : ''}`;
}

export class BackgroundManager {
  // constructed after SessionManager and wired back onto it
  // (sessions.background = this), exactly like the alarm scheduler: the
  // model-side tools live in SessionManager.executeTool and call back here.
  constructor(sessions) {
    this.sessions = sessions;
    this.tasks = new Map(); // task id -> record (in memory only, never persisted)
  }

  // per-session cap of simultaneously running tasks; validated like
  // execution.timeoutMs at the PUT /api/config boundary, defaulted here
  limit() {
    const n = this.sessions.runner?.cfg?.maxBackgroundTasks;
    return Number.isInteger(n) && n > 0 ? n : 8;
  }

  // this session's task records, running and ended (records live until the
  // session is deleted). Task counts stay small, so a linear scan reads
  // better than any index would.
  sessionTasks(sessionId) {
    return [...this.tasks.values()].filter((t) => t.sessionId === sessionId);
  }

  // Start a task for a session. Throws a plain Error with an English message
  // when the session is over its concurrency cap (the model-facing tool
  // path reads e.message, like the alarm tool path does). opts.timeoutMs is
  // the call's timeout_ms, already validated by the tool layer: it
  // overrides the runner timeout for this task in either direction.
  async start(session, command, { timeoutMs } = {}) {
    const running = this.sessionTasks(session.id)
      .filter((t) => t.status === 'running').length;
    const max = this.limit();
    if (running >= max) {
      throw new Error(`background task limit reached: ${running} of ${max} tasks already running in this session — wait for one to end or kill one with kill_background`);
    }
    // the task id doubles as the watchdog token: spawnJob's watchdog
    // { port, token } carries it, and the hub maps it back to this job's
    // watchdog for the natural-end handoff. Without opts.timeoutMs the
    // runner timeout in force at start time governs the task (the same
    // live config object the synchronous runner reads).
    const id = nid('bg');
    const job = this.sessions.runner.spawnJob(`${String(command)}\n`, {
      cwd: session.cwd, timeoutMs,
      watchdog: { port: await this.sessions.runner.watchdogs.port(), token: id },
    });
    const task = {
      id, sessionId: session.id, command: String(command),
      status: 'running', exitCode: null, output: '', truncated: false,
      job,
    };
    this.tasks.set(task.id, task);
    job.done.then(() => {
      try { this.finish(task, job); } catch (e) { console.error('[background]', e); }
    });
    return task;
  }

  // A task ended (bash closed, timeout kill, or kill_background): settle the
  // record and deliver the one completion notification. Every ending funnels
  // through here, so the message lands exactly once per task. The settled
  // result comes from job.report() (the background consumer's view; done
  // resolves only after it is filled).
  //
  // Process-tree fates, by ending:
  //   done    — the group is LEFT ALONE. The command's own backgrounded
  //             processes (nohup ... &, stdio away from the task's pipes)
  //             keep running for their own lifetime; the watchdog is handed
  //             the natural-end protocol (releaseWatchdog) and stays only
  //             while such processes exist — nothing the command left
  //             behind is killed here.
  //   timeout / killed — the whole tree is already SIGKILLed by the trigger
  //             itself: the runner's timer (whichever timeout applied), or
  //             kill()/dropSession() calling job.killTree(). finish()
  //             settles the record and never kills anything — each kill
  //             trigger owns its tree.
  finish(task, job) {
    if (!this.tasks.has(task.id)) return; // the session was deleted: record and notification are gone with it
    const r = job.report();
    if (task.status === 'running') {
      if (r.timedOut) { task.status = 'timeout'; task.exitCode = 124; }
      else { task.status = 'done'; task.exitCode = r.code; }
      if (task.status === 'done') job.releaseWatchdog();
    }
    // status 'killed' was set synchronously by kill()/dropSession(); the
    // close event only confirms it, and no exit code is reported for it
    task.output = task.status === 'killed'
      ? `${r.output}\n[killed by kill_background]`
      : r.output;
    task.truncated = r.truncated;
    task.job = null;
    this.notify(task, r.tail);
  }

  // the query tool (scoped to the calling session): first line per
  // backgroundHeadLine, then the output so far
  output(sessionId, id) {
    const t = this.tasks.get(id);
    if (!t || t.sessionId !== sessionId) {
      return { ok: false, text: `no background task "${id}" in this session` };
    }
    if (t.status === 'running') {
      const p = t.job.partial();
      return { ok: true, text: `${backgroundHeadLine(t, { truncated: p.truncated })}\n${p.output}` };
    }
    return { ok: true, text: `${backgroundHeadLine(t, { truncated: t.truncated })}\n${t.output}` };
  }

  // the kill tool (scoped to the calling session): SIGKILL the task's whole
  // process group — the runner's timeout path semantics, so no children
  // survive. THE TREE DIES HERE: this is the killed-ending's one and only
  // kill trigger (finish() only settles the record; nothing reaps the
  // group afterwards). The record reads 'killed' from this moment; the
  // close event finalizes output and delivers the notification.
  kill(sessionId, id) {
    const t = this.tasks.get(id);
    if (!t || t.sessionId !== sessionId) {
      return { ok: false, text: `no background task "${id}" in this session` };
    }
    if (t.status === 'running') {
      t.status = 'killed';
      t.job.killTree();
      return { ok: true, text: `kill sent: background ${t.id} process tree SIGKILLed` };
    }
    return { ok: true, text: `background ${t.id} already ended (${t.status}); nothing to kill` };
  }

  // the read-only operator surface (GET /api/sessions/:id/background)
  list(sessionId) {
    return this.sessionTasks(sessionId)
      .map((t) => ({ id: t.id, status: t.status, command: t.command, exitCode: t.exitCode }));
  }

  // session deletion kills that session's tasks and the records vanish with
  // the session — the alarm scheduler's dropSession analog. THE TREE DIES
  // HERE: like kill(), this is a kill trigger that owns its own group
  // (finish() never kills). finish() no-ops for a deleted record, so no
  // notification is sent for a dead session.
  dropSession(sessionId) {
    for (const t of this.sessionTasks(sessionId)) {
      if (t.status === 'running') {
        t.status = 'killed';
        t.job.killTree();
      }
      this.tasks.delete(t.id);
    }
  }

  // the completion notification: the query's first line wrapped in brackets,
  // then the output tail (capped like tool output). Alarm wake rules (the
  // shared injectSystemMessage/wakeIfIdle pair): the message lands
  // unconditionally — even mid-turn, never queued; an idle non-shoes
  // session wakes for one round; a shoes session only receives it.
  notify(task, tail) {
    const s = this.sessions.get(task.sessionId);
    if (!s) return; // the session was deleted: drop silently
    const text = `[${backgroundHeadLine(task, { truncated: task.truncated })}]\n\n${tail}`;
    this.sessions.injectSystemMessage(s, text, { background: { id: task.id } });
    this.sessions.wakeIfIdle(s, 'background');
  }
}
