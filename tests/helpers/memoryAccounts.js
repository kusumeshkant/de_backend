/**
 * In-memory stand-ins for the User and StaffInvite models, for invite tests.
 *
 * Filters match the way MongoDB matches them for the operators the invite and
 * user services use — including array fields (`roles: 'staff'` matches an
 * array containing it; `$ne`/`$nin` require no element to match). Like
 * memoryOrders, findOneAndUpdate yields to the event loop and then matches +
 * updates in one synchronous step, so concurrent calls genuinely interleave
 * and only the filter can stop a second writer. User.save enforces the unique
 * firebase_uid index.
 *
 * Every write method is a jest.fn, so a test can assert it was never called.
 *
 * Use from a test file:
 *   jest.mock('../src/models/User', () => require('./helpers/memoryAccounts').UserModel);
 *   jest.mock('../src/models/StaffInvite', () => require('./helpers/memoryAccounts').InviteModel);
 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

const state = { users: [], invites: [] };
let seq = 0;
const newId = () => `id${String(++seq).padStart(22, '0')}`;

const same = (a, b) =>
  (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : String(a) === String(b));

const isOps = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
  && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$'));

// Scalar condition against one value.
function scalar(actual, cond) {
  if (cond === null) return actual == null;
  return actual != null && same(actual, cond);
}

function matchValue(actual, cond) {
  const values = Array.isArray(actual) ? actual : [actual];
  if (isOps(cond)) {
    return Object.entries(cond).every(([op, v]) => {
      switch (op) {
        case '$in': return v.some((x) => values.some((a) => scalar(a, x)));
        case '$nin': return !v.some((x) => values.some((a) => scalar(a, x)));
        case '$ne': return !values.some((a) => scalar(a, v));
        case '$gt': return actual != null && actual > v;
        default: throw new Error(`memoryAccounts: unsupported operator ${op}`);
      }
    });
  }
  return values.some((a) => scalar(a, cond)) || (cond === null && values.length === 0);
}

const matches = (doc, filter) => Object.entries(filter).every(([k, v]) =>
  (k === '$or' ? v.some((f) => matches(doc, f)) : matchValue(doc[k], v)));

function applyUpdate(doc, update) {
  for (const [op, fields] of Object.entries(update)) {
    for (const [k, v] of Object.entries(fields)) {
      if (op === '$set') doc[k] = v;
      else if (op === '$unset') delete doc[k];
      else if (op === '$addToSet') { doc[k] = doc[k] ?? []; if (!doc[k].some((x) => same(x, v))) doc[k].push(v); }
      else throw new Error(`memoryAccounts: unsupported update ${op}`);
    }
  }
}

const clone = (doc) => (doc ? structuredClone(doc) : null);

function model(key) {
  const rows = () => state[key];
  return {
    findOne: jest.fn(async (filter) => { await tick(); return clone(rows().find((d) => matches(d, filter))); }),
    find: jest.fn(async (filter) => { await tick(); return rows().filter((d) => matches(d, filter)).map(clone); }),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      await tick();
      const doc = rows().find((d) => matches(d, filter));
      if (!doc) return null;
      applyUpdate(doc, update);
      return clone(doc);
    }),
    findByIdAndUpdate: jest.fn(async (id, update) => {
      await tick();
      const doc = rows().find((d) => same(d._id, id));
      if (!doc) return null;
      applyUpdate(doc, update);
      return clone(doc);
    }),
    create: jest.fn(async (doc) => {
      await tick();
      const row = { _id: newId(), used: false, ...structuredClone(doc) };
      rows().push(row);
      return clone(row);
    }),
    findByIdAndDelete: jest.fn(async (id) => { state[key] = rows().filter((d) => !same(d._id, id)); }),
  };
}

const userStatics = model('users');
const save = jest.fn(async function save() {
  await tick();
  if (state.users.some((u) => u.firebase_uid === this.firebase_uid)) {
    const err = new Error('E11000 duplicate key error collection: users index: firebase_uid_1');
    err.code = 11000;
    throw err;
  }
  const row = structuredClone({ ...this, _id: this._id });
  state.users.push(row);
});
function UserModel(doc) {
  Object.assign(this, { _id: newId(), roles: [], storeId: null, ...doc });
}
UserModel.prototype.save = save;
Object.assign(UserModel, userStatics);

const InviteModel = model('invites');

function reset({ users = [], invites = [] } = {}) {
  state.users = users.map((u) => ({ _id: newId(), storeId: null, ...structuredClone(u) }));
  state.invites = invites.map((i) => ({ _id: newId(), used: false, ...structuredClone(i) }));
  for (const fn of [...Object.values(userStatics), ...Object.values(InviteModel), save]) fn.mockClear();
}

/** Every method that can persist anything, across both models. */
const writeMethods = () => ({
  'User.save': save,
  'User.findOneAndUpdate': userStatics.findOneAndUpdate,
  'User.findByIdAndUpdate': userStatics.findByIdAndUpdate,
  'StaffInvite.create': InviteModel.create,
  'StaffInvite.findOneAndUpdate': InviteModel.findOneAndUpdate,
  'StaffInvite.findByIdAndUpdate': InviteModel.findByIdAndUpdate,
  'StaffInvite.findByIdAndDelete': InviteModel.findByIdAndDelete,
});

module.exports = { UserModel, InviteModel, state, reset, writeMethods };
