'use strict';

/**
 * POS constants (19 §4.1.9, 03 §6). APPEND-ONLY (20 §4): later work packages
 * add their own blocks at the end of this file; never edit or reorder a
 * published value, apps match on these strings.
 */

// ── WP-07: roles, devices, approvals, audit ────────────────────────────────

/** GraphQL `extensions.code` values (03 §6). */
const POS_ERROR = Object.freeze({
  DEVICE_REQUIRED:        'DEVICE_REQUIRED',
  DEVICE_REVOKED:         'DEVICE_REVOKED',
  APPROVAL_REQUIRED:      'APPROVAL_REQUIRED',
  APPROVAL_INVALID:       'APPROVAL_INVALID',
  /** Wrong manager PIN (attempt counted). */
  PIN_INVALID:            'PIN_INVALID',
  /** 5 wrong PINs: PIN entry locked for 15 min. `extensions.lockedUntil` is set. */
  PIN_LOCKED:             'PIN_LOCKED',
  /** Pairing code unknown, used or expired. */
  PAIRING_CODE_INVALID:   'PAIRING_CODE_INVALID',
  /** Store has used every counter prefix C1…C99. */
  DEVICE_LIMIT_REACHED:   'DEVICE_LIMIT_REACHED',
  RATE_LIMITED:           'RATE_LIMITED',
});

/**
 * Actions that need a manager approval grant (11 POS-SEC-004, checklist 1.28).
 * Sent by the client in requestApproval(action) and listed in
 * CartQuote.needsApproval / APPROVAL_REQUIRED extensions.actions.
 */
const APPROVAL_ACTION = Object.freeze({
  INVOICE_VOID:              'INVOICE_VOID',
  BILL_DISCOUNT_OVER_LIMIT:  'BILL_DISCOUNT_OVER_LIMIT',
  PRICE_OVERRIDE:            'PRICE_OVERRIDE',
  RETURN_OUTSIDE_POLICY:     'RETURN_OUTSIDE_POLICY',
  RETURN_WITHOUT_INVOICE:    'RETURN_WITHOUT_INVOICE',
  DRAWER_OPEN:               'DRAWER_OPEN',
  CASH_OUT_OVER_LIMIT:       'CASH_OUT_OVER_LIMIT',
  SHIFT_CLOSE_VARIANCE:      'SHIFT_CLOSE_VARIANCE',
  STOCK_ADJUST_OVER_LIMIT:   'STOCK_ADJUST_OVER_LIMIT',
});

const DEVICE_PLATFORM = Object.freeze({
  PWA_DESKTOP: 'pwa_desktop',
  PWA_MOBILE:  'pwa_mobile',
  ANDROID_APP: 'android_app',
});

/** Limits and lifetimes for WP-07 (11 §1, §4). */
const POS_SECURITY = Object.freeze({
  PAIRING_CODE_LENGTH:      8,
  /** No 0/O/1/I/L: read aloud and typed on a counter. 31 symbols. */
  PAIRING_CODE_ALPHABET:    'ABCDEFGHJKMNPQRSTUVWXYZ23456789',
  PAIRING_CODE_TTL_MS:      10 * 60 * 1000,
  /** Counter series prefixes C1…C99 (Device.seriesPrefix regex allows 3 chars). */
  DEVICE_PREFIX_LETTER:     'C',
  DEVICE_PREFIX_MAX:        99,
  /** lastSeenAt is written at most once per minute per device. */
  DEVICE_SEEN_THROTTLE_MS:  60 * 1000,
  PIN_MIN_LENGTH:           4,
  PIN_MAX_LENGTH:           6,
  PIN_BCRYPT_COST:          10,
  PIN_MAX_FAILURES:         5,
  PIN_LOCK_MS:              15 * 60 * 1000,
  /** setManagerPin: at most 5 tries per person per hour (PINs are unique per store, so a refusal is a hint). */
  PIN_SET_MAX_ATTEMPTS:     5,
  PIN_SET_WINDOW_MS:        60 * 60 * 1000,
  APPROVAL_GRANT_TTL_MS:    5 * 60 * 1000,
  /** Grants are deleted by TTL this long after expiresAt (02 §2.14). */
  APPROVAL_GRANT_KEEP_S:    24 * 60 * 60,
  /** canonical JSON of AuditEvent.data is capped: "small, no personal data". */
  AUDIT_DATA_MAX_BYTES:     2048,
});

/** AuditEvent.action values written by WP-07. Later WPs append their own. */
const AUDIT_ACTION = Object.freeze({
  DEVICE_PAIRING_CODE:  'device.pairing_code',
  DEVICE_PAIR:          'device.pair',
  DEVICE_REVOKE:        'device.revoke',
  APPROVAL_GRANTED:     'approval.granted',
  APPROVAL_DENIED:      'approval.denied',
  APPROVAL_USED:        'approval.used',
  PIN_SET:              'pin.set',
  PIN_SET_REFUSED:      'pin.set_refused',
  STAFF_REMOVED:        'staff.removed',
  PERMISSION_CHANGE:    'permission.change',
  ROLE_CHANGE:          'role.change',
  // WP-06
  INVOICE_ISSUED:       'invoice.issued',
});

module.exports = {
  POS_ERROR,
  APPROVAL_ACTION,
  DEVICE_PLATFORM,
  POS_SECURITY,
  AUDIT_ACTION,
};
