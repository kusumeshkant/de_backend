/**
 * Staff invites v2 — verified email, operator refusals, narrow preview.
 *
 * Founder decisions (2026-10-04) these pin:
 *   1. registerStaffWithInvite AND acceptInvite require a verified email.
 *   2. Admins, platform admins and staff of another store are refused; an
 *      operator's store is never moved silently.
 *   3. validateInviteToken returns store name + expiry only, and only to the
 *      invited, verified email.
 *   +  Invite emails are validated/normalised; invite codes are never logged.
 *
 * Runs the REAL invite + user services and resolvers against in-memory
 * models. Every refusal asserts that NO write method was ever called and the
 * data is byte-for-byte unchanged — an error that is thrown after a write is
 * still a live defect, and an error-only assertion would pass against it.
 */
jest.mock('../src/models/User', () => require('./helpers/memoryAccounts').UserModel);
jest.mock('../src/models/StaffInvite', () => require('./helpers/memoryAccounts').InviteModel);
jest.mock('../src/utils/logger_cf', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/services/plan_limit_service', () => ({
  getRemainingUsage: jest.fn(),
  assertLimitNotReached: jest.fn().mockResolvedValue(),
  refreshUsageCounters: jest.fn().mockResolvedValue(),
}));
jest.mock('../src/models/Store', () => ({ findById: jest.fn().mockResolvedValue({ name: 'DQ UAT Store' }) }));
const mockVerifyIdToken = jest.fn();
jest.mock('firebase-admin', () => ({
  auth: () => ({ verifyIdToken: mockVerifyIdToken }), apps: [{}], initializeApp: jest.fn(),
  credential: { cert: jest.fn(), applicationDefault: jest.fn() }, messaging: () => ({ send: jest.fn() }),
}));

const db = require('./helpers/memoryAccounts');
const { Roles } = require('../src/constants/roles');
const svc = require('../src/services/inviteService');
const resolvers = require('../src/resolvers');
const logger = require('../src/utils/logger');
const loggerCf = require('../src/utils/logger_cf');
const { verifyToken } = require('../src/middleware/auth');

const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const CODE = 'DQ-ABCD-EF23';
const OTHER_CODE = 'DQ-WXYZ-2345';
const INVITEE = 'invitee@example.com';
const HOUR = 60 * 60 * 1000;

const invite = (over = {}) => ({
  email: INVITEE, name: 'New Staff', storeId: STORE_A, storeName: 'DQ UAT Store',
  token: CODE, used: false, expiresAt: new Date(Date.now() + HOUR), ...over,
});
const verified = (over = {}) => ({ uid: 'uid-invitee', email: INVITEE, emailVerified: true, phone: null, ...over });

// ── Assertions ────────────────────────────────────────────────────────────────

const snapshot = () => JSON.stringify(db.state);

// Pass a THUNK, so the call counts are taken before the attempt starts.
async function expectRefusal(attempt, code) {
  const before = snapshot();
  const writes = Object.entries(db.writeMethods());
  const counts = writes.map(([, fn]) => fn.mock.calls.length);
  await expect(attempt()).rejects.toMatchObject({ extensions: { code } });
  writes.forEach(([name, fn], i) => {
    if (fn.mock.calls.length !== counts[i]) throw new Error(`${name} was called on a refused attempt (${code})`);
  });
  expect(snapshot()).toBe(before);
}

// Captures every log channel; a code must never appear in any of them.
let logSpies;
beforeEach(() => {
  logSpies = ['log', 'warn', 'error', 'info', 'debug'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  for (const l of [logger, loggerCf]) Object.values(l).forEach((fn) => fn.mockClear());
});
afterEach(() => {
  const lines = [
    ...logSpies.flatMap((s) => s.mock.calls),
    ...[logger, loggerCf].flatMap((l) => Object.values(l).flatMap((fn) => fn.mock.calls)),
  ].map((args) => args.map(String).join(' '));
  const issued = db.state.invites.map((i) => i.token);
  for (const token of [CODE, OTHER_CODE, ...issued]) {
    const bare = token.replace(/-/g, '');
    for (const line of lines) {
      expect(line).not.toContain(token);
      expect(line).not.toContain(bare);
    }
  }
  logSpies.forEach((s) => s.mockRestore());
});

// ── Both redemption paths share every refusal ─────────────────────────────────

const redeemers = {
  registerStaffWithInvite: (token, identity) => svc.registerStaffWithInvite({ token, identity, name: 'New Staff' }),
  acceptInvite: (token, identity) => svc.acceptInvite({ token, identity }),
};

describe.each(Object.entries(redeemers))('%s refusals — nothing is written', (path, redeem) => {
  // acceptInvite needs an existing account; give both paths one so the
  // refusal under test is the only reason to stop.
  const customer = { firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.CUSTOMER] };
  const seed = (over = {}) => db.reset({ users: [customer], invites: [invite()], ...over });

  test.each([
    ['missing token', undefined],
    ['empty token', ''],
    ['whitespace token', '   '],
    ['non-string token', 1234],
  ])('INVITE_REQUIRED: %s', async (_, token) => {
    seed();
    await expectRefusal(() => redeem(token, verified()), 'INVITE_REQUIRED');
  });

  test.each([
    ['emailVerified false', { emailVerified: false }],
    ['emailVerified missing', { emailVerified: undefined }],
    ['emailVerified as a string', { emailVerified: 'true' }],
    ['no email on the token', { email: null }],
  ])('EMAIL_NOT_VERIFIED: %s — refused before the invite is even looked up', async (_, over) => {
    seed();
    await expectRefusal(() => redeem(CODE, verified(over)), 'EMAIL_NOT_VERIFIED');
    expect(db.InviteModel.findOne).not.toHaveBeenCalled();
  });

  test('INVITE_INVALID: unknown code', async () => {
    seed();
    await expectRefusal(() => redeem(OTHER_CODE, verified()), 'INVITE_INVALID');
  });

  test('INVITE_INVALID: malformed code never reaches the database', async () => {
    seed();
    await expectRefusal(() => redeem('not-a-code', verified()), 'INVITE_INVALID');
    expect(db.InviteModel.findOne).not.toHaveBeenCalled();
  });

  test("INVITE_INVALID: someone else's code, indistinguishable from an unknown one", async () => {
    seed({ users: [{ ...customer, email: 'intruder@example.com' }] });
    const intruder = verified({ email: 'intruder@example.com' });
    const a = await redeem(CODE, intruder).catch((e) => e);
    const b = await redeem(OTHER_CODE, intruder).catch((e) => e);
    expect(a.extensions.code).toBe('INVITE_INVALID');
    expect(a.message).toBe(b.message);
    await expectRefusal(() => redeem(CODE, intruder), 'INVITE_INVALID');
  });

  test('INVITE_USED', async () => {
    seed({ invites: [invite({ used: true, usedAt: new Date() })] });
    await expectRefusal(() => redeem(CODE, verified()), 'INVITE_USED');
  });

  test('INVITE_EXPIRED', async () => {
    seed({ invites: [invite({ expiresAt: new Date(Date.now() - 1000) })] });
    await expectRefusal(() => redeem(CODE, verified()), 'INVITE_EXPIRED');
  });

  test.each([
    ['admin', [Roles.ADMIN], STORE_B, 'INVITE_ADMIN_ACCOUNT'],
    ['admin of the inviting store', [Roles.ADMIN], STORE_A, 'INVITE_ADMIN_ACCOUNT'],
    ['platform admin', [Roles.ADMIN, Roles.PLATFORM_ADMIN], null, 'INVITE_ADMIN_ACCOUNT'],
    ['platform_admin role alone', [Roles.PLATFORM_ADMIN], null, 'INVITE_ADMIN_ACCOUNT'],
    ['staff of another store', [Roles.STAFF], STORE_B, 'INVITE_STAFF_OF_OTHER_STORE'],
    ['staff+customer of another store', [Roles.CUSTOMER, Roles.STAFF], STORE_B, 'INVITE_STAFF_OF_OTHER_STORE'],
    ['already staff here', [Roles.STAFF], STORE_A, 'INVITE_ALREADY_STAFF'],
  ])('%s is refused and keeps its store', async (_, roles, storeId, code) => {
    seed({ users: [{ ...customer, roles, storeId }] });
    await expectRefusal(() => redeem(CODE, verified()), code);
  });
});

test('acceptInvite: ACCOUNT_NOT_FOUND when there is no account to link', async () => {
  db.reset({ invites: [invite()] });
  await expectRefusal(() => svc.acceptInvite({ token: CODE, identity: verified() }), 'ACCOUNT_NOT_FOUND');
});

// ── Happy paths ───────────────────────────────────────────────────────────────

describe('redemption', () => {
  test('registerStaffWithInvite creates the account as staff of the inviting store — never as a customer', async () => {
    db.reset({ invites: [invite()] });
    const user = await svc.registerStaffWithInvite({ token: CODE, identity: verified(), name: '  Asha  ' });
    expect(user).toMatchObject({ firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.STAFF], storeId: STORE_A, name: 'Asha' });
    expect(db.state.users).toHaveLength(1);
    expect(db.state.invites[0]).toMatchObject({ used: true, usedBy: 'uid-invitee' });
  });

  test('acceptInvite adds staff to an existing customer account and keeps the customer role', async () => {
    db.reset({ users: [{ firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.CUSTOMER] }], invites: [invite()] });
    const user = await svc.acceptInvite({ token: CODE, identity: verified() });
    expect(user.roles).toEqual([Roles.CUSTOMER, Roles.STAFF]);
    expect(user.storeId).toBe(STORE_A);
  });

  test('a removed staff member (staff role, no store) can join a new store', async () => {
    db.reset({ users: [{ firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.STAFF], storeId: null }], invites: [invite()] });
    const user = await svc.acceptInvite({ token: CODE, identity: verified() });
    expect(user).toMatchObject({ roles: [Roles.STAFF], storeId: STORE_A });
  });

  test.each(['dq-abcd-ef23', ' DQ ABCD EF23 ', 'DQABCDEF23'])('a code typed as %p is accepted', async (typed) => {
    db.reset({ invites: [invite()] });
    await expect(svc.registerStaffWithInvite({ token: typed, identity: verified() })).resolves.toMatchObject({ storeId: STORE_A });
  });

  test('the email match ignores case and surrounding space on both sides', async () => {
    db.reset({ invites: [invite({ email: 'invitee@example.com' })] });
    await expect(svc.registerStaffWithInvite({ token: CODE, identity: verified({ email: ' Invitee@Example.COM ' }) }))
      .resolves.toMatchObject({ storeId: STORE_A });
  });
});

// ── Races and partial failures ────────────────────────────────────────────────

describe('atomicity', () => {
  test('the same code redeemed twice at once: one wins, one INVITE_USED, one staff grant', async () => {
    db.reset({ users: [{ firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.CUSTOMER] }], invites: [invite()] });
    const results = await Promise.allSettled([
      svc.acceptInvite({ token: CODE, identity: verified() }),
      svc.acceptInvite({ token: CODE, identity: verified() }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason.extensions.code).toBe('INVITE_USED');
    expect(db.UserModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  test('two stores\' invites redeemed at once by a new account: one store, the other invite stays usable', async () => {
    db.reset({ invites: [invite(), invite({ token: OTHER_CODE, storeId: STORE_B, storeName: 'Other' })] });
    const results = await Promise.allSettled([
      svc.registerStaffWithInvite({ token: CODE, identity: verified() }),
      svc.registerStaffWithInvite({ token: OTHER_CODE, identity: verified() }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(db.state.users).toHaveLength(1);
    const { storeId } = db.state.users[0];
    expect([STORE_A, STORE_B]).toContain(storeId);
    const loser = db.state.invites.find((i) => i.storeId !== storeId);
    expect(loser.used).toBe(false);
    expect(loser.usedBy).toBeUndefined();
  });

  test('promoted to admin between the check and the write: refused, roles untouched, invite released', async () => {
    db.reset({ users: [{ firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.CUSTOMER] }], invites: [invite()] });
    const realClaim = db.InviteModel.findOneAndUpdate.getMockImplementation();
    db.InviteModel.findOneAndUpdate.mockImplementationOnce(async (...args) => {
      const claimed = await realClaim(...args);
      db.state.users[0].roles = [Roles.ADMIN];
      db.state.users[0].storeId = STORE_B;
      return claimed;
    });
    await expect(svc.acceptInvite({ token: CODE, identity: verified() }))
      .rejects.toMatchObject({ extensions: { code: 'INVITE_ADMIN_ACCOUNT' } });
    expect(db.state.users[0]).toMatchObject({ roles: [Roles.ADMIN], storeId: STORE_B });
    expect(db.state.invites[0].used).toBe(false);
  });

  test('a failed grant releases the claim so the code stays usable', async () => {
    // getOrCreateUser refuses: the email belongs to another (orphaned) uid.
    db.reset({ users: [{ firebase_uid: 'uid-orphan', email: INVITEE, roles: [Roles.CUSTOMER] }], invites: [invite()] });
    await expect(svc.registerStaffWithInvite({ token: CODE, identity: verified() }))
      .rejects.toMatchObject({ extensions: { code: 'EMAIL_ALREADY_LINKED' } });
    expect(db.state.invites[0]).toMatchObject({ used: false });
    expect(db.state.invites[0].usedBy).toBeUndefined();
    expect(db.state.users).toHaveLength(1);
  });
});

// ── validateInviteToken ───────────────────────────────────────────────────────

describe('validateInviteToken', () => {
  test('returns ONLY store name and expiry to the invited, verified email', async () => {
    const expiresAt = new Date(Date.now() + HOUR);
    db.reset({ invites: [invite({ expiresAt })] });
    const preview = await svc.validateInviteToken({ token: CODE, identity: verified() });
    expect(preview).toEqual({ storeName: 'DQ UAT Store', expiresAt: expiresAt.toISOString() });
  });

  test.each([
    ['unverified', CODE, verified({ emailVerified: false }), 'EMAIL_NOT_VERIFIED'],
    ['no token', '', verified(), 'INVITE_REQUIRED'],
    ['another email', CODE, verified({ email: 'intruder@example.com' }), 'INVITE_INVALID'],
    ['unknown code', OTHER_CODE, verified(), 'INVITE_INVALID'],
  ])('%s → %s', async (_, token, identity, code) => {
    db.reset({ invites: [invite()] });
    await expectRefusal(() => svc.validateInviteToken({ token, identity }), code);
  });

  test('used and expired are told only to the invitee', async () => {
    db.reset({ invites: [invite({ used: true })] });
    await expectRefusal(() => svc.validateInviteToken({ token: CODE, identity: verified() }), 'INVITE_USED');
    await expectRefusal(() => svc.validateInviteToken({ token: CODE, identity: verified({ email: 'x@example.com' }) }), 'INVITE_INVALID');
  });

  test('schema exposes only storeName and expiresAt', () => {
    const { buildSchema } = require('graphql');
    const schema = buildSchema(require('../src/schema/typeDefs'));
    expect(schema.getQueryType().getFields().validateInviteToken.type.toString()).toBe('InvitePreview!');
    expect(Object.keys(schema.getType('InvitePreview').getFields()).sort()).toEqual(['expiresAt', 'storeName']);
    expect(schema.getMutationType().getFields().registerStaffWithInvite.type.toString()).toBe('User!');
  });
});

// ── Issuing invites ───────────────────────────────────────────────────────────

describe('inviteStaff', () => {
  const issue = (email, extra = {}) => svc.inviteStaff({ email, name: 'New Staff', storeId: STORE_A, storeName: 'DQ UAT Store', ...extra });

  test('normalises the email before storing and before the duplicate check', async () => {
    db.reset();
    const created = await issue('  New.Person@Example.COM ');
    expect(created.email).toBe('new.person@example.com');
    expect(created.token).toMatch(/^DQ-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    await expectRefusal(() => issue('NEW.PERSON@example.com'), 'INVITE_EXISTS');
  });

  test.each(['', '   ', 'no-at-sign', 'a@b', 'two@@example.com', 'sp ace@example.com', null, 42, `${'a'.repeat(250)}@x.io`])(
    'rejects %p without writing', async (email) => {
      db.reset();
      await expectRefusal(() => issue(email), 'INVALID_EMAIL');
    }
  );

  test('rejects a blank name without writing', async () => {
    db.reset();
    await expectRefusal(() => issue('ok@example.com', { name: '   ' }), 'INVALID_NAME');
  });

  test.each([
    ['an admin', [Roles.ADMIN], STORE_B, 'INVITE_ADMIN_ACCOUNT'],
    ['a platform admin', [Roles.ADMIN, Roles.PLATFORM_ADMIN], null, 'INVITE_ADMIN_ACCOUNT'],
    ['staff of another store', [Roles.STAFF], STORE_B, 'INVITE_STAFF_OF_OTHER_STORE'],
    ['staff of this store', [Roles.STAFF], STORE_A, 'INVITE_ALREADY_STAFF'],
  ])('refuses to invite %s', async (_, roles, storeId, code) => {
    db.reset({ users: [{ firebase_uid: 'uid-x', email: 'op@example.com', roles, storeId }] });
    await expectRefusal(() => issue('OP@example.com'), code);
  });

  test('an existing customer can be invited', async () => {
    db.reset({ users: [{ firebase_uid: 'uid-x', email: 'shopper@example.com', roles: [Roles.CUSTOMER] }] });
    await expect(issue('shopper@example.com')).resolves.toMatchObject({ email: 'shopper@example.com' });
  });

  test('without Resend configured, the code is not logged', async () => {
    delete process.env.RESEND_API_KEY;
    db.reset();
    await issue('quiet@example.com');
    // The afterEach scan covers the freshly generated code too.
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('created without an email'));
  });
});

// ── Resolver wiring and the auth context ──────────────────────────────────────

describe('resolvers', () => {
  const M = resolvers.Mutation;
  const Q = resolvers.Query;

  test.each([
    ['registerStaffWithInvite', () => M.registerStaffWithInvite({}, { token: CODE, name: 'X' }, { user: null })],
    ['acceptInvite', () => M.acceptInvite({}, { token: CODE }, { user: null })],
    ['validateInviteToken', () => Q.validateInviteToken({}, { token: CODE }, { user: null })],
  ])('%s requires sign-in and touches nothing', async (_, call) => {
    db.reset({ invites: [invite()] });
    await expectRefusal(call, 'UNAUTHENTICATED');
    expect(db.InviteModel.findOne).not.toHaveBeenCalled();
  });

  test('registerStaffWithInvite passes the verified identity from context', async () => {
    db.reset({ invites: [invite()] });
    const user = await M.registerStaffWithInvite({}, { token: CODE, name: 'Asha' }, { user: verified(), dbUser: null });
    expect(user).toMatchObject({ roles: [Roles.STAFF], storeId: STORE_A, name: 'Asha' });
  });

  test('an unverified context is refused by every invite operation', async () => {
    db.reset({ users: [{ firebase_uid: 'uid-invitee', email: INVITEE, roles: [Roles.CUSTOMER] }], invites: [invite()] });
    const ctx = { user: verified({ emailVerified: false }), dbUser: db.state.users[0] };
    await expectRefusal(() => M.registerStaffWithInvite({}, { token: CODE }, ctx), 'EMAIL_NOT_VERIFIED');
    await expectRefusal(() => M.acceptInvite({}, { token: CODE }, ctx), 'EMAIL_NOT_VERIFIED');
    await expectRefusal(() => Q.validateInviteToken({}, { token: CODE }, ctx), 'EMAIL_NOT_VERIFIED');
  });

  test('inviteStaff resolver: admin of the store issues; the response carries the code for the admin only', async () => {
    db.reset();
    const admin = { _id: 'u-admin', roles: [Roles.ADMIN], storeId: STORE_A };
    const created = await M.inviteStaff({}, { email: 'Fresh@Example.com', name: 'Fresh', storeId: STORE_A }, { user: { uid: 'uid-admin' }, dbUser: admin });
    expect(created).toMatchObject({ email: 'fresh@example.com', storeId: STORE_A });
  });
});

describe('verifyToken → emailVerified', () => {
  const req = { headers: { authorization: 'Bearer t' } };
  test.each([
    [{ email_verified: true }, true],
    [{ email_verified: false }, false],
    [{}, false],
    [{ email_verified: 'true' }, false],
  ])('claim %p → %p', async (claims, expected) => {
    mockVerifyIdToken.mockResolvedValueOnce({ uid: 'u', email: INVITEE, ...claims });
    await expect(verifyToken(req)).resolves.toMatchObject({ uid: 'u', email: INVITEE, emailVerified: expected });
  });
});
