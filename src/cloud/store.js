// Hosted-mode storage. Everything lives in memory for fast webhook handling and is written
// behind to a backend: a JSON file (default, zero dependencies) or MongoDB (MONGODB_URI).
// Long-running server: one instance per database. Serverless (api/index.js): a fresh store per
// request, loaded from MongoDB, whose writes merge field by field so concurrent requests don't
// overwrite each other.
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
    this.pending = new Map(); // "field\u0000key" -> timestamp, or undefined to remove
  }
  record(field, key, value) {
    this.pending.set(`${field}\u0000${key}`, value);
    this.onChange();
  }
  /** Changes since the last save: [{ field, key, value }], value undefined means removed. */
  takeOps() {
    const ops = [...this.pending].map(([k, value]) => {
      const i = k.indexOf('\u0000');
      return { field: k.slice(0, i), key: k.slice(i + 1), value };
    });
    this.pending = new Map();
    return ops;
  }
  hasSeen(id) {
    return id in this.seen;
  }
  markSeen(id) {
    this.seen[id] = Date.now();
    this.record('seen', id, this.seen[id]);
  }
  unmarkSeen(id) {
    delete this.seen[id];
    this.record('seen', id, undefined);
  }
  onCooldown(key, minutes) {
    const at = this.cooldowns[key];
    return Boolean(at && minutes > 0 && Date.now() - at < minutes * 60 * 1000);
  }
  setCooldown(key) {
    this.cooldowns[key] = Date.now();
    this.record('cooldowns', key, this.cooldowns[key]);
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
    this.dirty = { accounts: new Set(), removed: new Set(), states: new Set(), activity: new Set(), deletions: new Set(), patches: new Set() };
    this.timer = null;
    this.flushing = null;
    this.added = new Map(); // account id -> activity events added since the last save
    this.patches = new Map(); // account id -> { inc, set } field updates since the last save
    this.replace = new Set(); // state/activity ids to write whole instead of merging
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
    this.dirty = { accounts: new Set(), removed: new Set(), states: new Set(), activity: new Set(), deletions: new Set(), patches: new Set() };
    const { added, patches, replace } = this;
    this.added = new Map();
    this.patches = new Map();
    this.replace = new Set();
    const work = (async () => {
      try {
        await this.backend.write({
          accounts: [...d.accounts].map((id) => this.accounts.get(id)).filter(Boolean),
          removed: [...d.removed],
          states: Object.fromEntries(
            [...d.states]
              .filter((id) => this.states.has(id))
              .map((id) => {
                const st = this.states.get(id);
                return [id, { full: st.toJSON(), ops: st.takeOps(), replace: replace.has(id) }];
              }),
          ),
          activity: Object.fromEntries(
            [...d.activity]
              .filter((id) => this.activity.has(id))
              .map((id) => [id, { full: this.activity.get(id), added: added.get(id) || [], replace: replace.has(id) }]),
          ),
          patches: Object.fromEntries([...d.patches].filter((id) => patches.has(id)).map((id) => [id, patches.get(id)])),
          deletions: Object.fromEntries([...d.deletions].map((c) => [c, this.deletions.get(c)])),
          snapshot: () => this.snapshot(),
        });
      } catch (err) {
        this.log?.error(`Saving data failed, will retry: ${err.message}`);
        // Merge operations were consumed; on retry write those documents whole instead.
        for (const id of [...d.states, ...d.activity]) this.replace.add(id);
        for (const [id, p] of patches) if (!this.patches.has(id)) this.patches.set(id, p);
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
    // A pending removal still runs first (see mongoBackend.write), so a moved account starts clean.
    this.accounts.set(account.id, account);
    this.mark('accounts', account.id);
    return account;
  }
  /** Field updates that must not overwrite a concurrent save of the same account (stats, token, status). */
  patchAccount(id, { inc = {}, set = {} } = {}) {
    const account = this.accounts.get(id);
    if (!account) return;
    for (const [path, n] of Object.entries(inc)) setPath(account, path, (getPath(account, path) || 0) + n);
    for (const [path, v] of Object.entries(set)) setPath(account, path, v);
    const p = this.patches.get(id) || { inc: {}, set: {} };
    for (const [path, n] of Object.entries(inc)) p.inc[path] = (p.inc[path] || 0) + n;
    Object.assign(p.set, set);
    this.patches.set(id, p);
    this.mark('patches', id);
  }
  removeAccount(id) {
    this.accounts.delete(id);
    this.states.delete(id);
    this.activity.delete(id);
    this.dirty.accounts.delete(id);
    this.dirty.states.delete(id);
    this.dirty.activity.delete(id);
    this.dirty.patches.delete(id);
    this.added.delete(id);
    this.patches.delete(id);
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
    const added = this.added.get(id) || [];
    added.unshift(event);
    this.added.set(id, added);
    this.mark('activity', id);
  }
  activityFor(id) {
    return this.activity.get(id) || [];
  }

  /** True the first time `key` is claimed (used for single-use sign-in tokens). */
  async claimOnce(key, expiresAt) {
    if (this.backend.claimOnce) return this.backend.claimOnce(key, expiresAt);
    this.once ??= new Map();
    for (const [k, exp] of this.once) if (exp < Date.now()) this.once.delete(k);
    if (this.once.has(key)) return false;
    this.once.set(key, expiresAt);
    return true;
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

  /** Rewrite every state document whole, dropping pruned entries (merging writes never delete them). */
  compact() {
    this.prune();
    for (const id of this.states.keys()) {
      this.replace.add(id);
      this.mark('states', id);
    }
  }
}

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  o[keys.at(-1)] = value;
}

// MongoDB field names can't be addressed by path when they contain "." or start with "$".
const encodeKey = (k) => String(k).replace(/%/g, '%25').replace(/\./g, '%2E').replace(/^\$/, '%24');
const decodeKey = (k) => (k.includes('%') ? k.replace(/%2E/g, '.').replace(/%24/g, '$').replace(/%25/g, '%') : k);
const encodeMap = (m = {}) => Object.fromEntries(Object.entries(m).map(([k, v]) => [encodeKey(k), v]));
const decodeMap = (m = {}) => Object.fromEntries(Object.entries(m).map(([k, v]) => [decodeKey(k), v]));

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
  const once = db.collection('autodm_once');
  await Promise.all([
    accounts.createIndex({ ownerId: 1 }),
    once.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);

  return {
    name: `MongoDB (${dbName})`,
    client,
    async load() {
      const out = { accounts: [], states: {}, activity: {}, deletions: {} };
      const [a, st, act, del] = await Promise.all([
        accounts.find({}).toArray(),
        states.find({}).toArray(),
        activity.find({}).toArray(),
        deletions.find({}).toArray(),
      ]);
      for (const doc of a) {
        const { _id, ...rest } = doc;
        out.accounts.push({ ...rest, id: String(_id) });
      }
      for (const doc of st) out.states[String(doc._id)] = { seen: decodeMap(doc.seen), cooldowns: decodeMap(doc.cooldowns) };
      for (const doc of act) out.activity[String(doc._id)] = doc.events || [];
      for (const doc of del) {
        const { _id, ...rest } = doc;
        out.deletions[String(_id)] = rest;
      }
      return out;
    },
    // Writes merge field by field, so two requests saving at once (serverless) don't undo each other.
    async write(change) {
      // Removals first: an account that was removed and connected again in the same save starts clean.
      await Promise.all(
        change.removed.flatMap((id) => [accounts.deleteOne({ _id: id }), states.deleteOne({ _id: id }), activity.deleteOne({ _id: id })]),
      );
      const ops = [];
      for (const a of change.accounts) {
        const { id, stats, ...rest } = a;
        // Stats are counted with $inc by patches; a page save must not reset them.
        ops.push(accounts.updateOne({ _id: id }, { $set: rest, $setOnInsert: { stats: stats || { sent: 0, failed: 0 } } }, { upsert: true }));
      }
      for (const [id, p] of Object.entries(change.patches || {})) {
        const update = {};
        if (Object.keys(p.inc).length) update.$inc = p.inc;
        if (Object.keys(p.set).length) update.$set = p.set;
        if (Object.keys(update).length) ops.push(accounts.updateOne({ _id: id }, update));
      }
      for (const [id, s] of Object.entries(change.states)) {
        if (s.replace) {
          ops.push(states.replaceOne({ _id: id }, { seen: encodeMap(s.full.seen), cooldowns: encodeMap(s.full.cooldowns) }, { upsert: true }));
          continue;
        }
        const $set = {};
        const $unset = {};
        for (const { field, key, value } of s.ops) {
          if (value === undefined) $unset[`${field}.${encodeKey(key)}`] = '';
          else $set[`${field}.${encodeKey(key)}`] = value;
        }
        const update = {};
        if (Object.keys($set).length) update.$set = $set;
        if (Object.keys($unset).length) update.$unset = $unset;
        if (Object.keys(update).length) ops.push(states.updateOne({ _id: id }, update, { upsert: true }));
      }
      for (const [id, a] of Object.entries(change.activity)) {
        if (a.replace) ops.push(activity.replaceOne({ _id: id }, { events: a.full }, { upsert: true }));
        else if (a.added.length) {
          ops.push(activity.updateOne({ _id: id }, { $push: { events: { $each: a.added, $position: 0, $slice: ACTIVITY_LIMIT } } }, { upsert: true }));
        }
      }
      for (const [code, d] of Object.entries(change.deletions)) ops.push(deletions.replaceOne({ _id: code }, d, { upsert: true }));
      await Promise.all(ops);
    },
    /** True the first time `key` is seen, across every instance. */
    async claimOnce(key, expiresAt) {
      try {
        await once.insertOne({ _id: key, expiresAt: new Date(expiresAt) });
        return true;
      } catch (err) {
        if (err?.code === 11000) return false;
        throw err;
      }
    },
    close: () => client.close(),
  };
}
