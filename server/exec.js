// exec.js — run agent work under a dedicated Unix account. No permission gates, ever.
// The OS account IS the sandbox. That is the design.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HOME } from './store.js';

const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`; // single-quote escape for bash

// ---- orphan safety for background tasks ----
// A background task outlives the turn that started it, so it must not
// outlive this process: after a crash (SIGKILL included) a restarted
// server knows nothing about the old task, and an orphaned command would
// run on unattended. Every background job gets a watchdog planted inside
// its own process group. The watchdog is deliberately DUMB — it blocks
// reading its holder socket and only two things can happen:
//   EOF  -> this process died (the kernel closed the socket) -> the
//           watchdog SIGKILLs the whole task process group, the same
//           group killTree() signals, so no child survives;
//   EXIT -> the harness decided the group needs no guarding -> exit 0.
// All the THINKING happens harness-side (release() below), because
// counting group members from inside the group is self-defeating: a
// `pgrep | wc` spawned by the watchdog joins the group and counts its own
// pipeline, so the count never drops to one. From here the counter runs
// in this process's group instead, and the count is true.
// The signal travels over a fresh connection rather than an inherited
// fd, so it survives sudo's fd scrubbing; if the connect fails (no
// /dev/tcp, no listener) the watchdog exits silently and only the
// protection is lost — the task itself is never harmed.
//
// One hub per Runner owns everything watchdog: the shared holder listener,
// the token -> socket registry, the script preamble, and the natural-end
// release protocol. The CALLER mints the token (the background manager
// uses the task id) and passes it as spawnJob's watchdog: { port, token }
// — omit the object and the job gets no watchdog at all and a noop
// releaseWatchdog() on its handle.
class WatchdogHub {
  constructor() {
    this._portPromise = null; // the listener's port, created lazily on first use
    this._socks = new Map(); // watchdog token -> its parked socket (a Map keeps unref'd sockets GC-safe)
    this._pending = new Map(); // watchdog token -> waiter to wake on registration
  }

  // the holder listener, created on first use: watchdogs connect back,
  // announce their token as the first line, then block reading. unref'd,
  // so parked watchdogs never hold this process open.
  port() {
    if (this._portPromise) return this._portPromise;
    this._portPromise = new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        sock.unref(); // a parked watchdog must not keep the server process alive
        sock.on('error', () => { /* reset when the watchdog is reaped: routine */ });
        // the watchdog announces its task's token as the first line; after
        // that the socket carries only this process's EXIT signal and EOF
        let buf = '';
        const onHello = (c) => {
          buf += c.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl === -1) return;
          const token = buf.slice(0, nl).trim();
          sock.off('data', onHello);
          sock._wdToken = token;
          if (token) {
            this._socks.set(token, sock);
            // wake a release already waiting for this watchdog (an instant
            // task's close event can beat the token line by a millisecond)
            const wake = this._pending.get(token);
            if (wake) { this._pending.delete(token); wake(); }
          }
        };
        sock.on('data', onHello);
        sock.on('close', () => {
          if (this._socks.get(sock._wdToken) === sock) this._socks.delete(sock._wdToken);
        });
      });
      server.unref();
      server.on('error', (e) => { this._portPromise = null; reject(e); });
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    return this._portPromise;
  }

  // Wait (bounded) for a watchdog's socket registration. Resolves as soon
  // as the token line lands — normally within a millisecond or two of the
  // spawn. A timeout means no watchdog exists at all: a failed connect
  // makes the subshell exit before announcing anything, so there is
  // nothing to wait for and nothing to leak.
  _awaitRegistration(token, timeoutMs = 2000) {
    if (this._socks.get(token)) return Promise.resolve();
    if (this._pending.has(token)) return Promise.resolve(); // another waiter owns the wake-up
    return new Promise((resolve) => {
      this._pending.set(token, () => resolve());
      setTimeout(() => {
        if (this._pending.get(token)) this._pending.delete(token);
        resolve();
      }, timeoutMs).unref();
    });
  }

  // the first lines of a watchdog-protected script: a backgrounded subshell
  // whose fds are all redirected away from the job's pipes (so the job's
  // close detection still fires when the main bash exits) and whose whole
  // protocol is: block reading the holder socket, exit on the EXIT line,
  // SIGKILL the process group on EOF. The group id is embedded here rather
  // than looked up with ps: the detached child IS the group leader (the
  // same invariant killTree's process.kill(-pid) rests on), and a `ps -p
  // $$` lookup races with the main bash's exit — by the time a short task's
  // watchdog runs it, the leader is gone and the lookup comes back empty.
  preamble(port, token, pgid) {
    return `( exec 3<>/dev/tcp/127.0.0.1/${port} 2>/dev/null || exit 0
  printf '%s\\n' '${token}' >&3
  pgid='${pgid}'
  while IFS= read -r wd <&3; do
    [ "$wd" = EXIT ] && exit 0
  done
  kill -9 -"$pgid" 2>/dev/null
) </dev/null >/dev/null 2>&1 &
`;
  }

  // Live members of a process group, counted asynchronously (the old
  // spawnSync blocked the event loop ~15ms per poll) and from THIS
  // process's context on purpose: the counter runs in the harness's own
  // process group, so it never counts itself. (A counter spawned by the
  // group's watchdog would join that group and inflate its own count —
  // never reaching one.) A failed or stalled counter resolves with
  // whatever it collected — zero lines for a pgrep that never ran — the
  // same result the synchronous implementation produced for those paths;
  // a 3 s stall kills the counter instead of waiting for it.
  _countMembers(pgid) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let out = '';
      const done = (v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(v);
      };
      let proc = null;
      try { proc = spawn('pgrep', ['-g', String(pgid)]); } catch { done(Number.POSITIVE_INFINITY); return; }
      timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* gone */ }
      }, 3000);
      timer.unref();
      proc.stdout.on('data', (c) => { out += c; });
      proc.on('error', () => done(0));
      proc.on('close', () => done(String(out).split('\n').filter((l) => l.trim() !== '').length));
    });
  }

  // The natural-end handoff for a background task. The command's own
  // backgrounded processes (nohup ... &) must survive the task but never
  // the server, so the watchdog stays as long as they do. Count the group
  // from here: one member left (the watchdog itself) means the command left
  // nothing behind — send EXIT. Otherwise re-check on a timer until the
  // leftovers are gone on their own, then send EXIT. A watchdog reaped with
  // its group (kill/timeout paths) simply never gets here, or its socket is
  // already gone.
  //
  // The registration race: an instant task's close event fires before its
  // watchdog's token line lands (measured: close at +20ms, token at +21ms
  // for `true`), so a first tick that treats "no socket" as "no watchdog"
  // cancels itself and leaks one idle watchdog per instant task until the
  // server dies. Two guards against that: the first tick WAITS for the
  // registration (_awaitRegistration) instead of guessing, and a socket
  // that is still missing afterwards is given a bounded grace period
  // rather than an instant self-cancel — after the grace the watchdog
  // genuinely does not exist (a failed connect exits before announcing),
  // and the poll stops.
  //
  // The recheck interval backs off 5s -> 60s: a leftover that lives for
  // hours must not cost one pgrep every 5 seconds until the server dies.
  // The first recheck stays at 5s, so a short-lived leftover is still
  // noticed promptly.
  release(token, pgid) {
    const started = Date.now();
    let stopped = false;
    const recheck = async () => {
      if (stopped) return;
      const sock = this._socks.get(token);
      if (!sock) {
        if (Date.now() - started > 30000) stopped = true; // no watchdog ever came: stop waiting
        return;
      }
      if (await this._countMembers(pgid) > 1) return; // leftovers still live: keep guarding
      stopped = true;
      try { sock.write('EXIT\n'); } catch { /* watchdog already gone */ }
    };
    let delay = 5000;
    const schedule = () => {
      if (stopped) return;
      setTimeout(async () => {
        await recheck();
        if (!stopped) {
          delay = Math.min(delay * 2, 60000);
          schedule();
        }
      }, delay).unref(); // a pending recheck must not hold the process open
    };
    this._awaitRegistration(token).then(async () => {
      await recheck();
      schedule();
    });
  }
}

// One job's stdout+stderr collector. Bytes accumulate under a cap*4 ceiling
// (a UTF-8 character is at most 4 bytes) and decode incrementally through a
// streaming TextDecoder, so a multi-byte character split across chunk
// boundaries stays intact in every view: the running partial() (which the
// old whole-buffer redecode could show as U+FFFD), the head-capped output
// (the synchronous shell convention) and the tail-capped text (the
// background completion notification: a task's end matters more than its
// beginning). ignoreBOM keeps a leading BOM as data — matching
// Buffer.toString('utf8'), which never strips it; invalid sequences still
// become U+FFFD.
const makeOutputSink = (cap) => {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let text = '';
  let bytes = 0;
  let cut = false; // the byte ceiling dropped everything past it
  return {
    record(buf) {
      if (bytes >= cap * 4) { cut = true; return; }
      bytes += buf.length;
      text += decoder.decode(buf, { stream: true });
    },
    // the running view: what has decoded so far (a character still waiting
    // for its last bytes simply does not show yet)
    partial() {
      if (text.length > cap) return { output: text.slice(0, cap), truncated: true };
      return { output: text, truncated: cut };
    },
    // the settled view: flush the decoder (a truncated stream still yields
    // its trailing U+FFFD, exactly like a whole-buffer decode would), then
    // append the runner's timeout/interrupt note — never inside the stream.
    // Returns both capped projections of the same text.
    final(note) {
      text += decoder.decode() + note;
      let head = text;
      let tail = text;
      let wasCut = cut;
      if (text.length > cap) {
        head = text.slice(0, cap);
        tail = text.slice(-cap);
        wasCut = true;
      }
      return { output: head, tail, truncated: wasCut };
    },
  };
};

export class Runner {
  constructor(execCfg) {
    this.cfg = execCfg || {};
    this.mode = this.cfg.mode || 'auto';
    if (this.mode === 'auto') this.mode = this.probe();
    // every background job's orphan watchdog — the shared listener, the
    // token registry and the release protocol, one unit (see WatchdogHub)
    this.watchdogs = new WatchdogHub();
  }

  probe() {
    const user = this.cfg.user || 'librecode';
    try {
      const r = spawnSync('sudo', ['-n', '-iu', user, 'true'], { timeout: 8000 });
      if (r.status === 0) return 'sudo';
    } catch { /* no sudo / no user */ }
    return 'direct';
  }

  user() { return this.cfg.user || 'librecode'; }
  workdir() {
    if (this.cfg.workdir) return this.cfg.workdir;
    if (this.mode === 'sudo') return `/home/${this.user()}/librecode`;
    return path.join(HOME, 'workspace');
  }

  // Launch a bash under the agent account, feed it a script on stdin.
  // detached: true makes the child its own process-group leader, so a timeout
  // (or a stop) can kill the whole tree (bash + everything it started), not
  // just bash itself. The script is the ONLY thing that ever goes on stdin:
  // bash reads whatever follows it as more commands, so data piped in after a
  // script used to run as commands whenever the script's own reader
  // (a `cat > file`) never ran.
  // `signal` (an AbortSignal) stops a running command the moment it fires —
  // the stop button must not wait for the command to finish or time out.
  //
  // spawnJob returns the live job handle; run() below just awaits its
  // completion. The background task manager keeps the handle instead: it
  // reads partial output, kills the tree on demand, and consumes the same
  // timeout and truncation rules — one execution path, two consumption
  // modes, so background and synchronous shell can never drift apart. The
  // two modes read two result channels: `done` resolves with the
  // synchronous consumer's view ({ code, output, truncated } — the shell
  // tool's shape), while job.report() returns the background consumer's
  // view of the same settled event ({ code, output, tail, truncated,
  // timedOut }) — valid only after `done` has resolved. Background jobs
  // also carry a watchdog: pass `watchdog: { port, token }` (port from
  // runner.watchdogs.port(), token minted by the caller — the background
  // manager uses the task id, and the hub maps it back to this job's
  // watchdog); omit the object and the job has no watchdog and a noop
  // releaseWatchdog() on its handle.
  spawnJob(script, { cwd, timeoutMs, signal, watchdog } = {}) {
    // the per-job timeout_ms may exceed every sane global; clamp so the
    // setTimeout delay can never pass Node's 2^31-1 ceiling (where it wraps
    // and fires immediately)
    const timeout = Math.min(timeoutMs || this.cfg.timeoutMs || 180000, 2147483647);
    const cap = this.cfg.maxOutputChars || 200000;
    const dir = cwd || this.workdir();
    const argv = this.mode === 'sudo'
      ? ['sudo', '-n', '-iu', this.user(), 'bash']
      : ['bash', '-l'];

    let settle;
    const done = new Promise((r) => { settle = r; });
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const sink = makeOutputSink(cap);
    child.stdout.on('data', sink.record);
    child.stderr.on('data', sink.record);

    let killed = false; // by the timeout
    let interrupted = false; // by the stop signal
    let marker = ''; // the timeout/interrupt note: appended after the decoded stream, never pushed into it
    // Two kinds of caller kill a tree through this, and they are the ONLY
    // ones: the job's own timeout timer / stop signal below (this closure),
    // and the job handle's killTree from outside — kill_background and
    // session deletion on the background side. Nothing kills on the
    // settled path: a finished job's processes are either already dead or
    // deliberately left alive, and no one reaps them afterwards.
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    };
    const timer = setTimeout(() => {
      killed = true;
      killTree(); // the tree dies HERE, at the trigger — nothing cleans it up later
      marker = `\n[timeout after ${timeout}ms, killed]`;
    }, timeout);
    const onAbort = () => {
      if (killed || interrupted) return;
      interrupted = true;
      clearTimeout(timer);
      killTree();
      marker = '\n[interrupted by user, killed]';
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let bgReport = null; // filled by the same close/error event that settles `done`
    const finish = (sync, bg) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      bgReport = bg;
      settle(sync);
    };

    child.on('error', (e) => {
      const sync = { code: 127, output: `runner error: ${e.message}`, truncated: false };
      finish(sync, { ...sync, tail: sync.output, timedOut: false });
    });
    child.on('close', (code) => {
      // 124 is the `timeout` utility's convention; 130 is 128+SIGINT, the
      // Ctrl-C that a stop stands for. timedOut lets the background manager
      // report a timeout honestly instead of guessing from the code.
      const exit = killed ? 124 : interrupted ? 130 : (code ?? 0);
      const v = sink.final(marker);
      finish(
        { code: exit, output: v.output, truncated: v.truncated },
        { code: exit, output: v.output, tail: v.tail, truncated: v.truncated, timedOut: killed },
      );
    });

    const feed = `cd ${q(dir)} || { echo "cannot cd into ${dir}"; exit 1; }\n`;
    child.stdin.on('error', () => { /* EPIPE if bash died early */ });
    child.stdin.write(feed + (watchdog ? this.watchdogs.preamble(watchdog.port, watchdog.token, child.pid) : '') + script);
    child.stdin.end();

    return {
      done,
      killTree,
      // live snapshot for background queries on a running task
      partial: () => sink.partial(),
      // the background consumer's settled result; call only after `done`
      report: () => bgReport,
      // the natural-end handoff (a noop for watchdog-less jobs): decide
      // whether this job's watchdog is still needed — see WatchdogHub.release
      releaseWatchdog: watchdog ? () => this.watchdogs.release(watchdog.token, child.pid) : () => {},
    };
  }

  // the synchronous entry point: run to completion, then resolve with the
  // synchronous consumer's result shape ({ code, output, truncated }).
  // Behavior (script-on-stdin, cwd feed, timeout/stop kill, output cap) is
  // exactly spawnJob's — see the contract's regression baseline.
  async run(script, opts = {}) {
    if (opts.signal?.aborted) return { code: 130, output: '[interrupted by user: not started]', truncated: false };
    return this.spawnJob(script, opts).done;
  }

  ensureDir(dir) {
    // best-effort workspace creation under the right account
    if (this.mode === 'sudo') {
      const r = spawnSync('sudo', ['-n', '-u', this.user(), 'mkdir', '-p', dir], { timeout: 8000 });
      return r.status === 0;
    }
    try { fs.mkdirSync(dir, { recursive: true }); return true; } catch { return false; }
  }

  // ---- agent-facing file helpers (all under the account, in the session cwd) ----
  // readFile returns the file's exact text. The stream is framed with a nonce
  // marker: anything the login shell prints before the command (profile output
  // on stdout or stderr) lands before the marker and is dropped, so content
  // that is later written back (edit_file, the shoes file editor) can never
  // pick it up. cat's own stderr is folded in after the marker, so a failed
  // read still carries its reason in `output`.
  async readFile(p, cwd, signal) {
    const tag = `__librecode_${randomUUID()}__`;
    const r = await this.run(`printf '%s\\n' '${tag}'; cat -- ${q(p)} 2>&1; st=$?; printf '\\n%s\\n' '${tag}'; echo "exit:$st"\n`, { cwd, signal });
    const head = `${tag}\n`;
    const i = r.output.indexOf(head);
    const body = i < 0 ? r.output : r.output.slice(i + head.length);
    // the closing frame must match THIS call's tag, not any uuid-shaped line
    // that happens to sit in the file content
    const m = i < 0 ? null : new RegExp(`\\n${tag}\\nexit:(\\d+)\\n?$`).exec(body);
    if (!m) {
      // no closing frame: the read was cut off (output cap, timeout, stop), so
      // the content is not whole — callers must treat it as unreadable
      return { code: r.code === 124 ? 124 : r.code === 130 ? 130 : -1, output: body, truncated: true };
    }
    const content = body.slice(0, m.index); // the "\n" before the closing marker is ours
    const code = Number(m[1]);
    return code === 0
      ? { code: 0, output: content, truncated: false }
      : { code, output: content.trim(), truncated: false };
  }

  // The content is an argument of the write command itself (a single-quoted
  // literal, exactly as q() escapes it), never data piped in behind the
  // script. When the write cannot happen — mkdir short-circuits, the target
  // is a directory — the command simply fails and nothing is left behind for
  // bash to read as a command. Piping the content used to do exactly that:
  // bash executed it as commands and, if they happened to succeed, the tool
  // still reported the file as written.
  async writeFile(p, content, cwd, signal) {
    if (content.includes('\u0000')) {
      return { code: 1, output: 'cannot write NUL bytes through the shell (encode with base64 and decode it in a shell command)', truncated: false };
    }
    const r = await this.run(`mkdir -p -- "$(dirname -- ${q(p)})" && printf '%s' ${q(content)} > ${q(p)}\n`, { cwd, signal });
    return r.code === 0
      ? { code: 0, output: `wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${p}`, truncated: false }
      : { code: r.code, output: r.output || `write failed`, truncated: false };
  }

  async listDir(p, cwd, signal) {
    const r = await this.run(`ls -la ${q(p)}\n`, { cwd, signal });
    return r;
  }

  homeHint() { return `${this.mode} mode, account ${this.mode === 'sudo' ? this.user() : os.userInfo().username}`; }
}
