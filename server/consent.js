// consent.js — the single approval point in LibreCode: the birth of a new session.
import { randomUUID } from 'node:crypto';

export class ConsentManager {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.pending = new Map();
    this.timeoutMs = 180000;
  }

  request(payload) {
    const id = `c_${randomUUID().slice(0, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(id, false, 'timeout'), this.timeoutMs);
      this.pending.set(id, { payload, resolve, timer });
      this.broadcast({ type: 'consent.request', consentId: id, payload });
    });
  }

  finish(id, approved, reason = '') {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(!!approved);
    this.broadcast({ type: 'consent.resolved', consentId: id, approved: !!approved, reason });
    return true;
  }

  listPending() {
    return [...this.pending.entries()].map(([id, p]) => ({ id, payload: p.payload }));
  }
}
