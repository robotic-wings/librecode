// alarms.js — session alarms. An alarm is a message plus a schedule. The
// schedule is one field that takes either syntax: a cron expression (five
// fields, or six with a leading seconds field — repeats until cancelled) or
// a one-shot ISO 8601 timestamp in the future (removed after ringing). The
// two are syntactically disjoint — cron is always five or six space-
// separated fields, a timestamp never is — so one field covers both without
// ambiguity. When an alarm fires, the text lands in its session as a system
// message — unconditionally, even while a turn is running: an alarm is not
// a user request and never queues behind one. An idle non-shoes session
// wakes up; shoes sessions only receive the message. Records ride the
// session docs (they load, save and die with the session); the croner jobs
// live here. A one-shot whose moment passed while the server was down still
// delivers at boot — late, but delivered. Cron runs on server-local time.
//
// The clock an alarm runs on is the session's clock: the frozen simulated
// time when one is set, else the machine clock. A simulated time never
// advances on its own — a future alarm PARKS (no real timer) and rings when
// the operator winds the clock to its moment or past it; a cron rings when
// the clock crosses its next occurrence. The fired-at stamp in the injected
// message uses the same clock, so the transcript never leaks the real time
// into a simulated one.
import { Cron } from 'croner';
import { ApiError } from './i18n.js';
import { nid, effectiveTime } from './sessions.js';

// shared shape check: a nonempty message plus a nonempty schedule. Throws
// the ApiError the REST layer translates; the model-side tool path reuses
// the same rules and reads e.message (English by construction). `now` is
// the clock the session runs on — the "future" a one-shot must live in is
// measured on it, so a timestamp between the simulated time and the real
// clock is accepted when the simulated clock is in force.
export function checkAlarmInput({ schedule, message } = {}, now = Date.now()) {
  const raw = schedule == null ? '' : String(schedule).trim();
  const msg = String(message ?? '').trim();
  if (!msg) throw new ApiError('err.alarm.noMessage');
  if (!raw) throw new ApiError('err.alarm.needSchedule');
  const parts = raw.split(/\s+/);
  if (parts.length === 5 || parts.length === 6) {
    const v = Cron.validate(raw);
    if (!v?.valid) throw new ApiError('err.alarm.badSchedule', { value: raw });
    return { cron: raw, at: null, message: msg };
  }
  // one-shot: only a leading calendar date makes it a timestamp. Anything
  // else here — 7-field cron junk, prose — is a bad schedule, not something
  // V8's lenient date parser gets to guess at
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) throw new ApiError('err.alarm.badSchedule', { value: raw });
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) throw new ApiError('err.alarm.badSchedule', { value: raw });
  if (t <= now) throw new ApiError('err.alarm.past');
  return { cron: null, at: new Date(t).toISOString(), message: msg };
}

export class AlarmManager {
  // constructed after SessionManager (records live in session docs); the
  // model-side alarm tool on SessionManager calls back into this instance,
  // wired in index.js right after construction.
  constructor(sessions) {
    this.sessions = sessions;
    this.jobs = new Map(); // alarm id -> { job, sessionId }
  }

  // every alarm, or one session's. nextAt is the live job's next fire time
  // (the stored copy is only a fallback for before the first save).
  list(sessionId) {
    const out = [];
    for (const s of this.sessions.all()) {
      for (const a of s.alarms || []) {
        out.push({
          id: a.id,
          sessionId: a.sessionId,
          sessionName: s.name,
          schedule: a.cron || a.at,
          message: a.message,
          createdAt: a.createdAt,
          nextAt: this.jobs.get(a.id)?.job.nextRun()?.toISOString() ?? a.nextAt ?? a.at ?? null,
        });
      }
    }
    return sessionId ? out.filter((x) => x.sessionId === sessionId) : out;
  }

  broadcastList() {
    this.sessions.broadcast({ type: 'alarms.updated', alarms: this.list() });
  }

  // boot-time re-arm of every stored alarm
  loadAll() {
    for (const s of this.sessions.all()) {
      for (const a of [...(s.alarms || [])]) this.arm(s, a);
    }
    this.broadcastList();
  }

  set(sessionId, input) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new ApiError('err.session.noSuch', undefined, 404);
    const { cron, at, message } = checkAlarmInput(input, effectiveTime(s).getTime());
    const rec = { id: nid('a'), sessionId: s.id, message, createdAt: Date.now() };
    if (cron) rec.cron = cron;
    else rec.at = at;
    if (!Array.isArray(s.alarms)) s.alarms = [];
    s.alarms.push(rec);
    this.arm(s, rec);
    s.updatedAt = Date.now();
    this.sessions.save(s);
    this.sessions.broadcastDoc(s);
    this.broadcastList();
    return this.list(s.id).find((x) => x.id === rec.id);
  }

  // owner set = the model-side tool path (a session may only cancel its own
  // alarms); the management page cancels without one.
  cancel(alarmId, { owner } = {}) {
    for (const s of this.sessions.all()) {
      const i = (s.alarms || []).findIndex((a) => a.id === alarmId);
      if (i === -1) continue;
      if (owner && s.id !== owner) throw new ApiError('err.alarm.notYours', undefined, 403);
      s.alarms.splice(i, 1);
      this.stop(alarmId);
      s.updatedAt = Date.now();
      this.sessions.save(s);
      this.sessions.broadcastDoc(s);
      this.broadcastList();
      return { ok: true, id: alarmId };
    }
    throw new ApiError('err.alarm.noSuch', undefined, 404);
  }

  stop(alarmId) {
    const j = this.jobs.get(alarmId);
    if (j) { try { j.job.stop(); } catch { /* already stopped */ } }
    this.jobs.delete(alarmId);
  }

  // session deletion: records vanish with the doc, the jobs must follow
  dropSession(sessionId) {
    for (const id of [...this.jobs.keys()]) {
      if (this.jobs.get(id).sessionId === sessionId) this.stop(id);
    }
    this.broadcastList();
  }

  arm(s, rec, prevSim) {
    // the clock this session runs on: the frozen simulated time when one is
    // set, else the machine clock
    const sim = typeof s.simTime === 'string' && s.simTime.trim() && !Number.isNaN(new Date(s.simTime).getTime())
      ? new Date(s.simTime) : null;
    const now = sim ?? new Date();
    this.stop(rec.id);
    // catch-up: a one-shot whose moment passed on the session's clock
    // (server downtime, or a wound-forward simulated clock) still delivers
    // — late, but delivered
    if (rec.at && Date.parse(rec.at) <= now.getTime()) { this.fire(rec.id); return; }
    if (sim) {
      // a frozen clock never advances: a future alarm parks and waits for
      // the operator to wind the clock. A one-shot parks at its own
      // moment; a cron rings when the wind CROSSES its next occurrence.
      // The crossed interval is (previous clock, new clock] — the previous
      // value arrives with the wind (prevSim); an alarm that already rang
      // under this clock keeps its own cursor (its last ring), so rewinding
      // and winding forward again re-fires, which is the debugging use.
      // prevSim null = the clock was just enabled: nothing is crossed.
      if (rec.at) {
        rec.nextAt = rec.at;
      } else {
        const prev = rec.simCursor && !Number.isNaN(Date.parse(rec.simCursor))
          ? new Date(rec.simCursor)
          : (prevSim ? new Date(prevSim) : now);
        const next = new Cron(rec.cron).nextRun(prev);
        if (next && next.getTime() <= now.getTime()) { this.fire(rec.id); return; }
        rec.nextAt = next ? next.toISOString() : null;
      }
      return;
    }
    const fire = () => { try { this.fire(rec.id); } catch (e) { console.error('[alarm]', e); } };
    const job = rec.cron
      ? new Cron(rec.cron, fire)
      : new Cron(new Date(rec.at), fire);
    rec.nextAt = job.nextRun()?.toISOString() ?? null;
    this.jobs.set(rec.id, { job, sessionId: s.id });
  }

  // the operator wound the session's clock (set, changed, or cleared the
  // simulated time): every alarm of that session re-evaluates against the
  // clock now in force, with prevSim = the clock value before this wind (the
  // interval a cron rings across). Fires save their own docs; a wind with
  // no firing still persists the parked nextAt targets.
  recheck(sessionId, prevSim) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    for (const a of [...(s.alarms || [])]) this.arm(s, a, prevSim);
    s.updatedAt = Date.now();
    this.sessions.save(s);
    this.sessions.broadcastDoc(s);
    this.broadcastList();
  }

  // the fire path: the alarm text lands as a system message no matter what
  // the session is doing. Not a user request: never queued, and never a
  // second turn trigger for a session already running. An idle non-shoes
  // session wakes up; a shoes session just receives the message.
  fire(alarmId) {
    let s = null;
    let rec = null;
    for (const sess of this.sessions.all()) {
      rec = (sess.alarms || []).find((a) => a.id === alarmId);
      if (rec) { s = sess; break; }
    }
    if (!s || !rec) { this.stop(alarmId); return; }
    // the fired-at stamp rides the session's own clock: a simulated session
    // stamps the simulated time, so the injected message (which the model
    // reads) never leaks the real clock into a simulated one
    const when = effectiveTime(s).toISOString();
    // record bookkeeping first, so the save inside the shared injection
    // carries it: a cron moves its cursor (frozen clock) or reads its next
    // run; a one-shot's lifecycle is over
    if (rec.cron) {
      if (typeof s.simTime === 'string' && s.simTime.trim() && !Number.isNaN(new Date(s.simTime).getTime())) {
        // frozen clock: the cursor moves to the fire moment; the next ring
        // needs another wind past the next occurrence
        rec.simCursor = when;
        rec.nextAt = new Cron(rec.cron).nextRun(new Date(when))?.toISOString() ?? null;
      } else {
        rec.nextAt = this.jobs.get(alarmId)?.job.nextRun()?.toISOString() ?? null;
      }
    } else {
      // a one-shot has rung; its lifecycle is over
      const i = s.alarms.indexOf(rec);
      if (i >= 0) s.alarms.splice(i, 1);
      this.stop(alarmId);
    }
    this.sessions.injectSystemMessage(s,
      `[alarm ${rec.id}${rec.cron ? ` cron ${rec.cron}` : ''} fired at ${when}]\n\n${rec.message}`,
      { alarm: { id: rec.id, cron: rec.cron || null, at: rec.at || null } });
    this.broadcastList();
    this.sessions.wakeIfIdle(s, 'alarm');
  }
}
