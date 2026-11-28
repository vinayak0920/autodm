// Tiny JSON-file state: which events we've handled, per-user cooldowns, refreshed token.
import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;

export class Store {
  constructor(dir, { log } = {}) {
    this.file = dir ? path.join(dir, 'state.json') : null; // null = in-memory only
    this.log = log;
    this.state = { seen: {}, cooldowns: {}, token: null };
    this.timer = null;
    if (this.file) {
      fs.mkdirSync(dir, { recursive: true });
      try {
        this.state = { ...this.state, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
      } catch (err) {
        if (err.code !== 'ENOENT') log?.warn(`Could not read ${this.file}, starting fresh: ${err.message}`);
      }
    }
    this.prune();
  }

  hasSeen(id) {
    return id in this.state.seen;
  }

  markSeen(id) {
    this.state.seen[id] = Date.now();
    this.save();
  }

  unmarkSeen(id) {
    delete this.state.seen[id];
    this.save();
  }

  onCooldown(key, minutes) {
    const at = this.state.cooldowns[key];
    return Boolean(at && minutes > 0 && Date.now() - at < minutes * 60 * 1000);
  }

  setCooldown(key) {
    this.state.cooldowns[key] = Date.now();
    this.save();
  }

  getToken() {
    return this.state.token;
  }

  setToken(token) {
    this.state.token = token;
    this.save();
  }

  // Comments can only get a private reply for 7 days, so 8 days of history is plenty.
  prune() {
    const now = Date.now();
    for (const [k, t] of Object.entries(this.state.seen)) if (now - t > 8 * DAY) delete this.state.seen[k];
    for (const [k, t] of Object.entries(this.state.cooldowns)) if (now - t > 30 * DAY) delete this.state.cooldowns[k];
  }

  save() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 500);
    this.timer.unref?.();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.file) return;
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log?.error(`Failed to save state: ${err.message}`);
    }
  }
}
