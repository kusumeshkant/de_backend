'use strict';

/**
 * Generic in-memory stand-in for a Mongoose model (WP-05 tests).
 *
 * Supports what the payment/webhook code uses: create / new + save, findOne,
 * findById, find (sort, limit, select, lean, session), findOneAndUpdate
 * (incl. upsert), updateOne, updateMany, countDocuments, distinct. Filters:
 * equality, null (= missing or null), $in, $nin, $ne, $lt, $lte, $gt, $gte,
 * $exists, $type: 'string', $or; an array field matches when any element does
 * (like MongoDB, for e.g. `roles`). Updates: $set, $unset, $inc, $pull, $addToSet.
 * Also findByIdAndUpdate. Unique keys
 * raise { code: 11000 } like MongoDB. (WP-07 added the extras.)
 *
 * Writes yield to the event loop first, then match + update in one synchronous
 * step (MongoDB's per-document atomicity), so concurrent callers interleave.
 */

const tick = () => new Promise((resolve) => setImmediate(resolve));
const get = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : String(a) === String(b));
const isOps = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
  && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$'));

function matchValue(actual, cond) {
  if (Array.isArray(actual) && !(isOps(cond) && ('$exists' in cond || '$type' in cond))) {
    if (isOps(cond) && '$nin' in cond) {
      const { $nin: nin, ...rest } = cond;
      if (actual.some((a) => nin.some((x) => same(a, x)))) return false;
      return Object.keys(rest).length === 0 || actual.some((a) => matchValue(a, rest));
    }
    return actual.some((a) => matchValue(a, cond));
  }
  if (isOps(cond)) {
    return Object.entries(cond).every(([op, v]) => {
      switch (op) {
        case '$in': return v.some((x) => (x === null ? actual == null : actual != null && same(actual, x)));
        case '$ne': return v === null ? actual != null : !(actual != null && same(actual, v));
        case '$nin': return !v.some((x) => (x === null ? actual == null : actual != null && same(actual, x)));
        case '$lt': return actual != null && actual < v;
        case '$lte': return actual != null && actual <= v;
        case '$gt': return actual != null && actual > v;
        case '$gte': return actual != null && actual >= v;
        case '$exists': return v ? actual !== undefined : actual === undefined;
        case '$type': return v === 'string' ? typeof actual === 'string' : false;
        default: throw new Error(`memoryModel: unsupported operator ${op}`);
      }
    });
  }
  if (cond === null) return actual == null;
  return actual != null && same(actual, cond);
}

function matches(doc, filter) {
  return Object.entries(filter).every(([k, v]) => (k === '$or' ? v.some((f) => matches(doc, f)) : matchValue(get(doc, k), v)));
}

function applyUpdate(doc, update) {
  for (const [op, fields] of Object.entries(update)) {
    if (op === '$set') Object.assign(doc, fields);
    else if (op === '$unset') Object.keys(fields).forEach((k) => { delete doc[k]; });
    else if (op === '$inc') Object.entries(fields).forEach(([k, n]) => { doc[k] = (doc[k] || 0) + n; });
    else if (op === '$addToSet') {
      Object.entries(fields).forEach(([k, v]) => {
        const arr = Array.isArray(doc[k]) ? doc[k] : [];
        if (!arr.some((x) => same(x, v))) arr.push(v);
        doc[k] = arr;
      });
    } else if (op === '$pull') {
      Object.entries(fields).forEach(([k, cond]) => {
        if (Array.isArray(doc[k])) doc[k] = doc[k].filter((x) => !matchValue(x, cond));
      });
    }
    else if (!op.startsWith('$')) doc[op] = fields;
    else throw new Error(`memoryModel: unsupported update ${op}`);
  }
}

// Deep copy that keeps Dates as Dates of this realm (structuredClone in Jest
// returns Dates from another realm, which fail toBeInstanceOf(Date)).
function deepClone(v) {
  if (v instanceof Date || Object.prototype.toString.call(v) === '[object Date]') return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(deepClone);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (typeof x !== 'function') out[k] = deepClone(x);
    return out;
  }
  return v;
}
const clone = (d) => (d ? deepClone(d) : null);

/**
 * @param {{name: string, unique?: Array<(doc) => string|null>, defaults?: () => Object}} opts
 */
function createModel({ name, unique = [], defaults = () => ({}) }) {
  const rows = [];
  let seq = 0;

  const conflict = (doc, except) => unique.some((keyOf) => {
    const k = keyOf(doc);
    return k != null && rows.some((r) => r !== except && keyOf(r) === k);
  });

  function insert(data) {
    seq += 1;
    const doc = { _id: `${name.toLowerCase()}-${seq}`, ...defaults(), ...deepClone(data) };
    if (conflict(doc)) {
      // Like MongoServerError: code 11000 + error labels (withTransaction reads them).
      const err = Object.assign(new Error(`E11000 duplicate key (${name})`), { code: 11000, errorLabels: [] });
      err.addErrorLabel = (l) => { err.errorLabels.push(l); };
      err.hasErrorLabel = (l) => err.errorLabels.includes(l);
      throw err;
    }
    rows.push(doc);
    return doc;
  }

  function chain(promiseFactory) {
    let p;
    let sortSpec = null;
    const run = () => { p = p || promiseFactory(sortSpec); return p; };
    const q = {
      select() { return q; },
      lean() { return q; },
      session() { return q; },
      sort(spec) { sortSpec = spec; return q; },
      then(res, rej) { return run().then(res, rej); },
      catch(rej) { return run().catch(rej); },
    };
    return q;
  }

  function Model(data) {
    Object.assign(this, deepClone(data));
    this.save = async () => {
      await tick();
      const doc = insert(this);
      this._id = doc._id;
      return this;
    };
  }

  Model.rows = rows;
  Model.reset = (seed = []) => { rows.length = 0; seq = 0; seed.forEach(insert); };
  Model.create = jest.fn(async (data) => { await tick(); return clone(insert(data)); });
  const sorted = (list, spec) => {
    if (!spec) return list;
    const [[k, dir]] = Object.entries(spec);
    return [...list].sort((a, b) => (get(a, k) > get(b, k) ? dir : get(a, k) < get(b, k) ? -dir : 0));
  };
  Model.findOne = jest.fn((filter) => chain(async (spec) => {
    await tick();
    return clone(sorted(rows.filter((r) => matches(r, filter)), spec)[0]);
  }));
  Model.findById = jest.fn((id) => chain(async () => { await tick(); return clone(rows.find((r) => same(r._id, id))); }));
  Model.find = jest.fn((filter) => {
    let out = rows.filter((r) => matches(r, filter));
    const q = {
      sort(spec) {
        const [[k, dir]] = Object.entries(spec);
        out = [...out].sort((a, b) => (get(a, k) > get(b, k) ? dir : get(a, k) < get(b, k) ? -dir : 0));
        return q;
      },
      limit(n) { out = out.slice(0, n); return q; },
      session() { return q; },
      select() { return q; },
      lean() { return q; },
      then(res, rej) { return Promise.resolve(out.map(clone)).then(res, rej); },
    };
    return q;
  });
  Model.findOneAndUpdate = jest.fn(async (filter, update, opts = {}) => {
    await tick();
    const doc = rows.find((r) => matches(r, filter));
    if (!doc) {
      if (!opts.upsert) return null;
      const seed = Object.fromEntries(Object.entries(filter).filter(([k, v]) => !k.startsWith('$') && !isOps(v)));
      const created = insert(seed);
      applyUpdate(created, update);
      return opts.new ? clone(created) : null;
    }
    const before = clone(doc);
    applyUpdate(doc, update);
    return opts.new ? clone(doc) : before;
  });
  Model.findByIdAndUpdate = jest.fn((id, update, opts) => Model.findOneAndUpdate({ _id: id }, update, opts));
  Model.updateOne = jest.fn(async (filter, update) => {
    await tick();
    const doc = rows.find((r) => matches(r, filter));
    if (doc) applyUpdate(doc, update);
    return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
  });
  Model.updateMany = jest.fn(async (filter, update) => {
    await tick();
    const hit = rows.filter((r) => matches(r, filter));
    hit.forEach((d) => applyUpdate(d, update));
    return { matchedCount: hit.length, modifiedCount: hit.length };
  });
  Model.countDocuments = jest.fn(async (filter) => rows.filter((r) => matches(r, filter)).length);
  Model.distinct = jest.fn(async (field) => [...new Set(rows.map((r) => String(get(r, field))))]);
  return Model;
}

module.exports = { createModel, matches, tick };
