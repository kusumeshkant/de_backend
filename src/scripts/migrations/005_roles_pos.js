'use strict';

/**
 * M05: POS roles and permission keys (02 §4, 11 POS-SEC-001/002).
 *
 * MongoDB has no enum, so the new roles `cashier` and `manager` need no schema
 * change; this migration:
 *   1. reports how many users already hold cashier/manager (expected 0) and how
 *      many hold one WITHOUT staff: such an account cannot open the staff app,
 *      so it is listed for the admin to fix (never changed here);
 *   2. writes the 13 POS permission keys as false on every StaffPermission that
 *      lacks them, so reports and the admin screen see explicit values. No key
 *      is ever set true here: POS rights come only from the store admin.
 *
 * Dry run is the default:
 *   node src/scripts/migrations/005_roles_pos.js [--dry-run]   # count only
 *   node src/scripts/migrations/005_roles_pos.js --apply       # write
 * Idempotent: a second run finds nothing to change.
 */

const { Roles, RoleGroups } = require('../../constants/roles');
const { POS_PERMISSION_KEYS } = require('../../utils/permissions');

const MISSING_ANY_KEY = Object.freeze({ $or: POS_PERMISSION_KEYS.map((k) => ({ [k]: { $exists: false } })) });

/**
 * @param {{apply: boolean, User: import('mongoose').Model,
 *          StaffPermission: import('mongoose').Model, log?: Function}} opts
 * @returns {Promise<{posRoleUsers: number, posRoleWithoutStaff: string[],
 *                    permissionsMissingKeys: number, modified: number}>}
 */
async function run({ apply, User, StaffPermission, log = console.log }) {
  log(`=== M05 POS roles + permission keys (${apply ? 'APPLY' : 'DRY RUN'}) ===`);

  const posRoleUsers = await User.countDocuments({ roles: { $in: RoleGroups.POS_ROLES } });
  const orphans = await User.find({
    roles: { $in: RoleGroups.POS_ROLES, $nin: [Roles.STAFF] },
  }).select('_id').lean();
  const posRoleWithoutStaff = orphans.map((u) => String(u._id));
  log(`  users holding cashier/manager: ${posRoleUsers}`);
  log(`  of those WITHOUT staff (cannot open the staff app; fix by hand): ${posRoleWithoutStaff.length}`
    + (posRoleWithoutStaff.length ? ` → ${posRoleWithoutStaff.join(', ')}` : ''));

  const permissionsMissingKeys = await StaffPermission.countDocuments(MISSING_ANY_KEY);
  log(`  StaffPermission documents missing POS keys: ${permissionsMissingKeys}`);

  if (!apply) {
    log('  DRY RUN: nothing written. Re-run with --apply to write.');
    return { posRoleUsers, posRoleWithoutStaff, permissionsMissingKeys, modified: 0 };
  }

  let modified = 0;
  for (const key of POS_PERMISSION_KEYS) {
    const res = await StaffPermission.updateMany({ [key]: { $exists: false } }, { $set: { [key]: false } });
    modified += res.modifiedCount ?? res.nModified ?? 0;
  }
  log(`  key writes: ${modified} (${POS_PERMISSION_KEYS.length} keys × documents missing them)`);
  return { posRoleUsers, posRoleWithoutStaff, permissionsMissingKeys, modified };
}

/* istanbul ignore next -- CLI wrapper */
async function main(argv) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const { connectDB } = require('../../db/connection');
  const User = require('../../models/User');
  const StaffPermission = require('../../models/StaffPermission');
  const apply = argv.includes('--apply') && !argv.includes('--dry-run'); // dry run unless --apply alone
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI environment variable is not set');
  await connectDB(process.env.MONGO_URI);
  try {
    await run({ apply, User, StaffPermission });
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`M05 failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { MISSING_ANY_KEY, run };
