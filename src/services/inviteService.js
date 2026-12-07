const crypto = require('crypto');
const { GraphQLError } = require('graphql');
const { Resend } = require('resend');
const StaffInvite = require('../models/StaffInvite');
const User = require('../models/User');
const { Roles, RoleGroups } = require('../constants/roles');
const { getOrCreateUser, normalizeEmail } = require('./userService');

// ── Invite code generator ─────────────────────────────────────────────────────
// Format: DQ-XXXX-XXXX (e.g. DQ-A3FX-9K2M) — easy to read, easy to type
function generateInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I,O,0,1 (confusing)
  const part = (len) => Array.from({ length: len }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `DQ-${part(4)}-${part(4)}`;
}

// ── Resend client ─────────────────────────────────────────────────────────────
function getResend() {
  return new Resend(process.env.RESEND_API_KEY);
}

// ── Email template ────────────────────────────────────────────────────────────
function buildInviteEmail({ name, storeName, token, expiresAt }) {
  const expiryStr = new Date(expiresAt).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'long', year: 'numeric',
  });

  return {
    subject: `You've been invited to join ${storeName} on DQ`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"/></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:40px 16px;">
      <table width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;">

        <!-- Header -->
        <tr>
          <td style="background:#1B5E20;padding:32px;text-align:center;">
            <div style="font-size:28px;font-weight:bold;color:#ffffff;letter-spacing:2px;">DQ</div>
            <div style="color:#A5D6A7;font-size:13px;margin-top:4px;">Digital Queue — Smart Retail</div>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="padding:32px;">
            <p style="margin:0 0 8px;font-size:16px;color:#111827;">Hi <strong>${name}</strong>,</p>
            <p style="margin:0 0 24px;font-size:15px;color:#374151;line-height:1.6;">
              You've been invited to join <strong>${storeName}</strong> as a staff member on the DQ platform.
            </p>

            <p style="margin:0 0 12px;font-size:14px;color:#6B7280;">Your invite code:</p>

            <!-- Invite Code Box -->
            <div style="background:#F0FDF4;border:2px dashed #4CAF50;border-radius:10px;padding:20px;text-align:center;margin-bottom:24px;">
              <div style="font-size:28px;font-weight:bold;color:#1B5E20;letter-spacing:4px;">${token}</div>
              <div style="font-size:12px;color:#6B7280;margin-top:8px;">Valid until ${expiryStr}</div>
            </div>

            <p style="margin:0 0 8px;font-size:14px;color:#374151;font-weight:600;">How to join:</p>
            <ol style="margin:0 0 24px;padding-left:20px;color:#374151;font-size:14px;line-height:2;">
              <li>Download the <strong>DQ Staff</strong> app on your Android phone</li>
              <li>Sign up or log in with this email address</li>
              <li>Enter the invite code above when prompted</li>
              <li>You're in — start managing orders!</li>
            </ol>

            <p style="margin:0;font-size:12px;color:#9CA3AF;">
              This invite expires on ${expiryStr}. If you did not expect this email, you can safely ignore it.
            </p>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#F9FAFB;padding:20px;text-align:center;border-top:1px solid #E5E7EB;">
            <p style="margin:0;font-size:12px;color:#9CA3AF;">
              Sent by DQ Store · <a href="https://dqstore.in" style="color:#4CAF50;text-decoration:none;">dqstore.in</a>
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`,
  };
}

// ── Refusals ──────────────────────────────────────────────────────────────────
// Every invite refusal carries its reason in extensions.code, so clients
// switch on the code and never on the message text.
function refusal(code, message) {
  return new GraphQLError(message, { extensions: { code } });
}

// ── Input normalisation ───────────────────────────────────────────────────────

// Deliberately loose (one @, no whitespace, a dot in the domain). The real
// proof that an address works is its owner verifying it in Firebase.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeInviteEmail(raw) {
  const email = normalizeEmail(raw);
  if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email)) {
    throw refusal('INVALID_EMAIL', 'Enter a valid email address for the invite.');
  }
  return email;
}

/**
 * Canonical DQ-XXXX-XXXX form of a typed code. Case, spaces and dashes are
 * forgiven; anything that cannot be a code comes back null.
 */
function normalizeInviteCode(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^DQ[A-Z0-9]{8}$/.test(s)) return null;
  return `DQ-${s.slice(2, 6)}-${s.slice(6)}`;
}

const cleanName = (name) =>
  (typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : null);

// ── Who may join a store ──────────────────────────────────────────────────────

const isAdminAccount = (user) =>
  (user.roles ?? []).some((r) => r === Roles.ADMIN || r === Roles.PLATFORM_ADMIN);

const staffStoreOf = (user) =>
  ((user.roles ?? []).includes(Roles.STAFF) && user.storeId ? String(user.storeId) : null);

/**
 * Admins and platform admins never become staff through an invite, and an
 * operator's store is never moved silently: staff of another store must be
 * removed there first. Checked when the invite is issued (so the admin finds
 * out early) and again when it is redeemed (the account may have changed).
 */
function assertCanJoinStore(user, storeId) {
  if (!user) return;
  if (isAdminAccount(user)) {
    throw refusal('INVITE_ADMIN_ACCOUNT',
      'Admin accounts cannot join a store as staff. Use a separate email address for staff work.');
  }
  const current = staffStoreOf(user);
  if (current && current === String(storeId)) {
    throw refusal('INVITE_ALREADY_STAFF', 'This account is already staff at this store.');
  }
  if (current) {
    throw refusal('INVITE_STAFF_OF_OTHER_STORE',
      "This account is staff at another store. That store's admin must remove it before it can join a new one.");
  }
}

/**
 * The write-side twin of assertCanJoinStore. The role grant only lands if the
 * account is STILL joinable at the moment of the write, so a promotion or a
 * store assignment that happens between our read and our write can never be
 * overwritten.
 */
const joinableAccount = (uid) => ({
  firebase_uid: uid,
  roles: { $nin: [Roles.ADMIN, Roles.PLATFORM_ADMIN] },
  $or: [{ roles: { $ne: Roles.STAFF } }, { storeId: null }],
});

const isStaffOf = (user, storeId) => staffStoreOf(user) === String(storeId);

// ── Service functions ─────────────────────────────────────────────────────────

async function inviteStaff({ email: rawEmail, name: rawName, storeId, storeName }) {
  const email = normalizeInviteEmail(rawEmail);
  const name = cleanName(rawName);
  if (!name) throw refusal('INVALID_NAME', "Enter the staff member's name.");

  assertCanJoinStore(await User.findOne({ email }), storeId);

  // Check for existing unused invite for same email+store
  const existing = await StaffInvite.findOne({ email, storeId, used: false, expiresAt: { $gt: new Date() } });
  if (existing) {
    throw refusal('INVITE_EXISTS',
      `An active invite already exists for ${email}. It expires on ${existing.expiresAt.toLocaleDateString('en-IN')}.`);
  }

  const token = generateInviteCode();
  const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000); // 48 hours

  const invite = await StaffInvite.create({ email, name, storeId, storeName, token, expiresAt });

  // Send via Resend — must be awaited in serverless (Vercel kills the process
  // immediately after the response is sent, so fire-and-forget never completes).
  // Invite codes are never logged: whoever reads the logs could redeem them.
  if (process.env.RESEND_API_KEY) {
    try {
      const resend = getResend();
      const { subject, html } = buildInviteEmail({ name, storeName, token, expiresAt });
      const { data, error } = await resend.emails.send({
        from: 'DQ Store <noreply@dqstore.in>',
        to: email,
        subject,
        html,
      });
      if (error) {
        console.error(`[Invite] Email FAILED to ${email}:`, error.message ?? JSON.stringify(error));
      } else {
        console.log(`[Invite] Email sent to ${email}: id=${data?.id}`);
      }
    } catch (err) {
      console.error('[Invite] Email exception:', err.message);
    }
  } else {
    console.log(`[Invite] Resend not configured; invite for ${email} created without an email.`);
  }

  return invite;
}

async function bulkInviteStaff({ invites, storeId, storeName }) {
  const results = [];
  for (const { email, name } of invites) {
    try {
      const invite = await inviteStaff({ email, name, storeId, storeName });
      results.push(invite);
    } catch (err) {
      // Skip duplicates, continue with rest
      console.warn(`Skipped invite for ${email}: ${err.message}`);
    }
  }
  return results;
}

/** The caller must hold a code and a verified email before any lookup runs. */
function assertInviteCaller(token, identity) {
  if (typeof token !== 'string' || !token.trim()) {
    throw refusal('INVITE_REQUIRED', 'An invite code is required. Ask your store admin to send you one.');
  }
  if (!identity?.email || identity.emailVerified !== true) {
    throw refusal('EMAIL_NOT_VERIFIED',
      'Verify your email address first: open the link we emailed you, then try again.');
  }
}

/**
 * The invite behind a code, but only for the address it was issued to.
 * An unknown code and someone else's code get the same answer, so a code
 * reveals nothing (store, expiry, used or not) to anyone but its invitee.
 */
async function findInviteFor(token, email) {
  const code = normalizeInviteCode(token);
  const invite = code ? await StaffInvite.findOne({ token: code }) : null;
  if (!invite || normalizeEmail(invite.email) !== normalizeEmail(email)) {
    throw refusal('INVITE_INVALID',
      'This invite code is not valid for the email you signed in with. ' +
      'Check the code, or sign in with the address your admin invited.');
  }
  if (invite.used) throw refusal('INVITE_USED', 'This invite code has already been used.');
  if (invite.expiresAt <= new Date()) {
    throw refusal('INVITE_EXPIRED', 'This invite code has expired. Ask your store admin to send a new one.');
  }
  return invite;
}

/** Preview for the invitee: which store, and until when. Nothing else. */
async function validateInviteToken({ token, identity }) {
  assertInviteCaller(token, identity);
  const invite = await findInviteFor(token, identity.email);
  return { storeName: invite.storeName ?? null, expiresAt: new Date(invite.expiresAt).toISOString() };
}

/**
 * Redeem an invite for the signed-in caller. Shared by acceptInvite (existing
 * account) and registerStaffWithInvite (creates the account if missing).
 *
 * Order matters: every refusal happens before anything is written; the invite
 * is then claimed atomically BEFORE staff is granted (two requests with one
 * code cannot both win), and the claim is released if the grant fails.
 */
async function redeemInvite({ token, identity, name: rawName, createAccount }) {
  assertInviteCaller(token, identity);
  const invite = await findInviteFor(token, identity.email);
  const { uid } = identity;
  const name = cleanName(rawName);

  const existing = await User.findOne({ firebase_uid: uid });
  if (!existing && !createAccount) {
    throw refusal('ACCOUNT_NOT_FOUND', 'No DQ account found for this sign-in. Register in the DQ Staff app with your invite code.');
  }
  assertCanJoinStore(existing, invite.storeId);

  const claimed = await StaffInvite.findOneAndUpdate(
    { _id: invite._id, used: false, expiresAt: { $gt: new Date() } },
    { $set: { used: true, usedAt: new Date(), usedBy: uid } },
    { new: true }
  );
  if (!claimed) throw refusal('INVITE_USED', 'This invite code has already been used.');

  try {
    let user = existing ? null : await getOrCreateUser(
      { uid, email: identity.email, phone: identity.phone ?? null },
      { roles: [Roles.STAFF], storeId: invite.storeId, name }
    );
    // An existing account — or one created concurrently, which getOrCreateUser
    // returns as it found it — gets staff only if it is still joinable.
    if (!user || !isStaffOf(user, invite.storeId)) {
      user = await User.findOneAndUpdate(
        joinableAccount(uid),
        { $addToSet: { roles: Roles.STAFF }, $set: { storeId: invite.storeId, ...(name ? { name } : {}) } },
        { new: true }
      );
      if (!user) {
        assertCanJoinStore(await User.findOne({ firebase_uid: uid }), invite.storeId);
        throw refusal('ACCOUNT_CHANGED', 'Your account changed while joining the store. Please try again.');
      }
    }
    return user;
  } catch (err) {
    // Release our claim so the code stays usable after a failed grant.
    await StaffInvite.findOneAndUpdate(
      { _id: invite._id, usedBy: uid },
      { $set: { used: false }, $unset: { usedAt: 1, usedBy: 1 } }
    ).catch(() => {});
    throw err;
  }
}

const acceptInvite = ({ token, identity }) =>
  redeemInvite({ token, identity, createAccount: false });

const registerStaffWithInvite = ({ token, identity, name }) =>
  redeemInvite({ token, identity, name, createAccount: true });

async function getStoreStaff(storeId) {
  return User.find({ storeId, roles: { $in: RoleGroups.STORE_OPERATORS } }).sort({ name: 1 });
}

async function removeStaff(userId) {
  // Pull staff role, keep customer role, clear storeId
  await User.findByIdAndUpdate(userId, {
    $pull: { roles: Roles.STAFF },
    $set: { storeId: null },
  });
  return true;
}

async function getPendingInvites(storeId) {
  return StaffInvite.find({ storeId, used: false, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 });
}

async function cancelInvite(inviteId) {
  await StaffInvite.findByIdAndDelete(inviteId);
  return true;
}

module.exports = {
  inviteStaff,
  bulkInviteStaff,
  validateInviteToken,
  acceptInvite,
  registerStaffWithInvite,
  normalizeInviteCode,
  getStoreStaff,
  removeStaff,
  getPendingInvites,
  cancelInvite,
};
