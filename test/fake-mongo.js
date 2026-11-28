// Shared by the tests: an in-memory MongoDB stand-in, so no database is needed to run them.
/** In-memory stand-in for the MongoDB collections, with the update operators the backend uses. */
export function fakeMongo() {
  const docs = {};
  const getPath = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
  const setPath = (o, path, v) => {
    const keys = path.split('.');
    let x = o;
    for (const k of keys.slice(0, -1)) x = x[k] && typeof x[k] === 'object' ? x[k] : (x[k] = {});
    x[keys.at(-1)] = v;
  };
  const unsetPath = (o, path) => {
    const keys = path.split('.');
    const parent = getPath(o, keys.slice(0, -1).join('.')) ?? (keys.length === 1 ? o : undefined);
    if (parent) delete parent[keys.at(-1)];
  };
  const collection = (name) => {
    docs[name] = docs[name] || new Map();
    const m = docs[name];
    return {
      createIndex: async () => {},
      find: () => ({ toArray: async () => [...m.values()].map((d) => structuredClone(d)) }),
      replaceOne: async (q, doc) => m.set(q._id, { _id: q._id, ...structuredClone(doc) }),
      deleteOne: async (q) => m.delete(q._id),
      insertOne: async (doc) => {
        if (m.has(doc._id)) throw Object.assign(new Error('duplicate key'), { code: 11000 });
        m.set(doc._id, structuredClone(doc));
      },
      updateOne: async (q, u, opts = {}) => {
        let doc = m.get(q._id);
        if (!doc) {
          if (!opts.upsert) return;
          doc = { _id: q._id, ...structuredClone(u.$setOnInsert || {}) };
          m.set(q._id, doc);
        }
        for (const [k, v] of Object.entries(u.$set || {})) setPath(doc, k, structuredClone(v));
        for (const [k, n] of Object.entries(u.$inc || {})) setPath(doc, k, (getPath(doc, k) || 0) + n);
        for (const k of Object.keys(u.$unset || {})) unsetPath(doc, k);
        for (const [k, spec] of Object.entries(u.$push || {})) {
          const list = getPath(doc, k) || [];
          list.splice(spec.$position ?? list.length, 0, ...structuredClone(spec.$each));
          setPath(doc, k, spec.$slice === undefined ? list : list.slice(0, spec.$slice));
        }
      },
    };
  };
  return { docs, client: { db: () => ({ collection }), close: async () => {} } };
}
