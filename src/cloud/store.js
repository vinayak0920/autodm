// Hosted-mode storage. Everything lives in memory for fast webhook handling and is written
// behind to a backend: a JSON file (default, zero dependencies) or MongoDB (MONGODB_URI).
// Run one instance per database: the in-memory duplicate protection is not shared between processes.
import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const ACTIVITY_LIMIT = 100;

/** Same interface the shared handler uses (see src/store.js), for one Instagram account. */
class AccountState {
  constructor(data, onChange) {
    this.seen = data?.seen || {};
    this.cooldowns = data?.cooldowns || {};
    this.onChange = onChange;
  }
  hasSeen(id) {
    return id in this.seen;
  }
  markSeen(id) {
    this.seen[id] = Date.now();
    this.onChange();
  }
  unmarkSeen(id) {
    delete this.seen[id];
    this.onChange();
  }
  onCooldown(key, minutes) {
    const at = this.cooldowns[key];
    return Boolean(at && minutes > 0 && Date.now() - at < minutes * 60 * 1000);
  }
  setCooldown(key) {
    this.cooldowns[key] = Date.now();
    this.onChange();
  }
  prune() {
    const now = Date.now();
    for (const [k, t] of Object.entries(this.seen)) if (now - t > 8 * DAY) delete this.seen[k];
    for (const [k, t] of Object.entries(this.cooldowns)) if (now - t > 30 * DAY) delete this.cooldowns[k];
  }
  toJSON() {
    return { seen: this.seen, cooldowns: this.cooldowns };
  }
}

export class CloudStore {
  constructor(backend, { log } = {}) {
    this.backend = backend;
    this.log = log;
    this.accounts = new Map();
    this.states = new Map();
    this.activity = new Map();
    this.deletions = new Map();
    this.dirty = { accounts: new Set(), removed: new Set(), states: new Set(), activity: new Set(), deletions: new Set() };
    this.timer = null;
    this.flushing = null;
  }

  async load() {
    const data = await this.backend.load();
    for (const a of data.accounts || []) this.accounts.set(a.id, a);
    for (const [id, s] of Object.entries(data.states || {})) this.states.set(id, new AccountState(s, () => this.mark('states', id)));
    for (const [id, list] of Object.entries(data.activity || {})) this.activity.set(id, list);
    for (const [code, d] of Object.entries(data.deletions || {})) this.deletions.set(code, d);
    this.prune();
  }

  mark(kind, id) {
    this.dirty[kind].add(id);
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 800);
      this.timer.unref?.();
    }
  }

  async flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.flushing) await this.flushing;
    const d = this.dirty;
    this.dirty = { accounts: new Set(), removed: new Set(), states: new Set(), activity: new Set(), deletions: new Set() };
    const work = (async () => {
      try {
        await this.backend.write({
          accounts: [...d.accounts].map((id) => this.accounts.get(id)).filter(Boolean),
          removed: [...d.removed],
          states: Object.fromEntries([...d.states].filter((id) => this.states.has(id)).map((id) => [id, this.states.get(id).toJSON()])),
          activity: Object.fromEntries([...d.activity].filter((id) => this.activity.has(id)).map((id) => [id, this.activity.get(id)])),
          deletions: Object.fromEntries([...d.deletions].map((c) => [c, this.deletions.get(c)])),
          snapshot: () => this.snapshot(),
        });
      } catch (err) {
        this.log?.error(`Saving data failed, will retry: ${err.message}`);
        for (const k of Object.keys(d)) for (const id of d[k]) this.dirty[k].add(id);
        if (!this.timer) {
          this.timer = setTimeout(() => this.flush(), 5000);
          this.timer.unref?.();
        }
      }
    })();
    this.flushing = work;
    await work;
    this.flushing = null;
  }

  snapshot() {
    return {
      accounts: [...this.accounts.values()],
      states: Object.fromEntries([...this.states].map(([id, s]) => [id, s.toJSON()])),
      activity: Object.fromEntries(this.activity),
      deletions: Object.fromEntries(this.deletions),
    };
  }

  // Accounts
  getAccount(id) {
    return this.accounts.get(String(id));
  }
  accountsFor(ownerId) {
    return [...this.accounts.values()].filter((a) => a.ownerId === ownerId && a.status !== 'disconnected');
  }
  allAccounts() {
    return [...this.accounts.values()];
  }
  saveAccount(account) {
    account.updatedAt = Date.now();
    this.dirty.removed.delete(account.id);
    this.accounts.set(account.id, account);
    this.mark('accounts', account.id);
    return account;
  }
  removeAccount(id) {
    this.accounts.delete(id);
    this.states.delete(id);
    this.activity.delete(id);
    this.dirty.accounts.delete(id);
    this.dirty.states.delete(id);
    this.dirty.activity.delete(id);
    this.mark('removed', id);
  }

  // Per-account duplicate protection and cooldowns
  stateFor(id) {
    if (!this.states.has(id)) this.states.set(id, new AccountState(null, () => this.mark('states', id)));
    return this.states.get(id);
  }

  // Activity feed (newest first)
  addActivity(id, event) {
    const list = this.activity.get(id) || [];
    list.unshift(event);
    if (list.length > ACTIVITY_LIMIT) list.length = ACTIVITY_LIMIT;
    this.activity.set(id, list);
    this.mark('activity', id);
  }
  activityFor(id) {
    return this.activity.get(id) || [];
  }

  // Meta data deletion requests
  saveDeletion(code, record) {
    this.deletions.set(code, record);
    this.mark('deletions', code);
  }
  getDeletion(code) {
    return this.deletions.get(code);
  }

  prune() {
    for (const s of this.states.values()) s.prune();
  }
}

/** Whole state in one JSON file, written atomically. Fine for self-hosting and small installs. */
export function fileBackend(dir) {
  const file = path.join(dir, 'cloud.json');
  return {
    name: `file (${file})`,
    async load() {
      fs.mkdirSync(dir, { recursive: true });
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT') throw new Error(`Could not read ${file}: ${err.message}`);
        return {};
      }
    },
    async write({ snapshot }) {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot()));
      fs.renameSync(tmp, file);
    },
  };
}

/** MongoDB backend. `mongodb` is an optional dependency, loaded only when MONGODB_URI is set. */
export async function mongoBackend(uri, dbName, { client: injected } = {}) {
  let client = injected;
  if (!client) {
    let MongoClient;
    try {
      ({ MongoClient } = await import('mongodb'));
    } catch {
      throw new Error('MONGODB_URI is set but the "mongodb" package is not installed. Run: npm install mongodb');
    }
    client = new MongoClient(uri, { appName: 'autodm' });
    await client.connect();
  }
  const db = client.db(dbName);
  const accounts = db.collection('autodm_accounts');
  const states = db.collection('autodm_state');
  const activity = db.collection('autodm_activity');
  const deletions = db.collection('autodm_deletions');
  await accounts.createIndex({ ownerId: 1 });

  return {
    name: `MongoDB (${dbName})`,
    client,
    async load() {
      const out = { accounts: [], states: {}, activity: {}, deletions: {} };
      for (const doc of await accounts.find({}).toArray()) {
        const { _id, ...rest } = doc;
        out.accounts.push({ ...rest, id: String(_id) });
      }
      for (const doc of await states.find({}).toArray()) out.states[String(doc._id)] = { seen: doc.seen || {}, cooldowns: doc.cooldowns || {} };
      for (const doc of await activity.find({}).toArray()) out.activity[String(doc._id)] = doc.events || [];
      for (const doc of await deletions.find({}).toArray()) {
        const { _id, ...rest } = doc;
        out.deletions[String(_id)] = rest;
      }
      return out;
    },
    async write(change) {
      const ops = [];
      for (const a of change.accounts) {
        const { id, ...rest } = a;
        ops.push(accounts.replaceOne({ _id: id }, rest, { upsert: true }));
      }
      for (const id of change.removed) {
        ops.push(accounts.deleteOne({ _id: id }), states.deleteOne({ _id: id }), activity.deleteOne({ _id: id }));
      }
      for (const [id, s] of Object.entries(change.states)) ops.push(states.replaceOne({ _id: id }, s, { upsert: true }));
      for (const [id, events] of Object.entries(change.activity)) ops.push(activity.replaceOne({ _id: id }, { events }, { upsert: true }));
      for (const [code, d] of Object.entries(change.deletions)) ops.push(deletions.replaceOne({ _id: code }, d, { upsert: true }));
      await Promise.all(ops);
    },
    close: () => client.close(),
  };
}
