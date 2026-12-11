const admin = require('firebase-admin');
const logger = require('../utils/logger');

// ── Firebase Admin initialisation ─────────────────────────────────────────────
// Runs once at module load time. Never call initializeApp() elsewhere.
//
// Initialization is intentionally non-fatal in serverless environments.
// If credentials are missing or malformed, _firebaseInitFailed is set to true
// and all token verification returns null (unauthenticated) instead of crashing
// the worker process. Public resolvers continue to function; protected resolvers
// return UNAUTHENTICATED GraphQL errors instead of 500s.
let _firebaseInitFailed = false;
// Project of the configured credentials (C-007): shown by /health and the
// startup log so a key from the wrong Firebase project is visible at once.
// Only the project id, never key material.
let _firebaseProjectId = null;

/** project_id from the ADC key file, if it can be read; null otherwise. */
function _projectIdFromKeyFile(file) {
  try {
    return JSON.parse(require('fs').readFileSync(file, 'utf8')).project_id || null;
  } catch {
    return null;
  }
}

if (!admin.apps.length) {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      // Serverless / Azure / Render: JSON string in env var.
      // Must be a single-line minified JSON — private_key newlines as \n escapes.
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      _firebaseProjectId = serviceAccount.project_id || null;
      console.log(`[auth] Firebase Admin initialized via FIREBASE_SERVICE_ACCOUNT (project ${_firebaseProjectId ?? 'unknown'})`);
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      // Local development: file path in env var (set in .env)
      admin.initializeApp({ credential: admin.credential.applicationDefault() });
      _firebaseProjectId = _projectIdFromKeyFile(process.env.GOOGLE_APPLICATION_CREDENTIALS)
        || process.env.GOOGLE_CLOUD_PROJECT || null;
      console.log(`[auth] Firebase Admin initialized via GOOGLE_APPLICATION_CREDENTIALS (project ${_firebaseProjectId ?? 'unknown'})`);
    } else {
      // No credentials found — degrade gracefully instead of crashing.
      // Serverless workers must not call process.exit() during module init.
      _firebaseInitFailed = true;
      console.error('[auth] STARTUP WARNING: Firebase Admin not initialized.');
      console.error('[auth] Neither FIREBASE_SERVICE_ACCOUNT nor GOOGLE_APPLICATION_CREDENTIALS is set.');
      console.error('[auth] All authenticated requests will be rejected until this is resolved.');
      console.error('[auth] Fix: set FIREBASE_SERVICE_ACCOUNT in your deployment environment variables.');
    }
  } catch (err) {
    _firebaseInitFailed = true;
    console.error('[auth] Firebase Admin init FAILED:', err.message);
    if (err.message.includes('JSON')) {
      console.error('[auth] Hint: FIREBASE_SERVICE_ACCOUNT JSON is malformed.');
      console.error('[auth] Ensure private_key newlines are \\n escape sequences, not real line breaks.');
    }
    console.error('[auth] Degrading to unauthenticated-only mode. Protected resolvers will reject all requests.');
    // DO NOT call process.exit() — serverless workers must survive module initialization.
    // A crash here kills the worker and returns 500 for every request with zero diagnostics.
  }
}

// ── Error code classification ─────────────────────────────────────────────────
// Maps Firebase Admin SDK error codes to human-readable categories.
// Used only for logging — clients always receive UNAUTHENTICATED, never error details.
const FIREBASE_ERROR_TYPE = {
  'auth/id-token-expired':         'TOKEN_EXPIRED',
  'auth/id-token-revoked':         'TOKEN_REVOKED',
  'auth/user-disabled':            'USER_DISABLED',
  'auth/argument-error':           'TOKEN_MALFORMED',
  'auth/invalid-id-token':         'TOKEN_MALFORMED',
  'auth/network-request-failed':   'FIREBASE_NETWORK_ERROR',
  'auth/internal-error':           'FIREBASE_INTERNAL_ERROR',
};

/**
 * Extracts and verifies the Firebase JWT from the Authorization header.
 *
 * Returns a FirebaseUser object on success, null on any failure.
 * Null means the request is unauthenticated — resolvers that require auth
 * will throw UNAUTHENTICATED via requireAuth(). Public resolvers proceed.
 *
 * Verification includes revocation check (checkRevoked = true) so that
 * manually revoked tokens (e.g. when a staff member is removed) are rejected
 * within one request cycle instead of waiting up to 1 hour for expiry.
 *
 * @param {import('express').Request} req
 * @returns {Promise<{uid: string, email: string|null, phone: string|null}|null>}
 */
async function verifyToken(req) {
  if (_firebaseInitFailed) {
    logger.warn('[auth] verifyToken called but Firebase Admin failed to initialize — returning null');
    return null;
  }

  const authHeader = req.headers['authorization'] || '';

  // No header or wrong scheme — unauthenticated request, not an error
  if (!authHeader.startsWith('Bearer ')) return null;

  const token = authHeader.split('Bearer ')[1];
  if (!token) return null;

  try {
    // checkRevoked=true: rejects tokens manually revoked via Firebase Console
    // or Admin SDK revokeRefreshTokens(). Slight latency cost (~1 extra lookup)
    // only applies when the token is actually revoked.
    const decoded = await admin.auth().verifyIdToken(token, /* checkRevoked= */ true);

    return {
      uid:   decoded.uid,
      email: decoded.email         || null,
      phone: decoded.phone_number  || null,
    };

  } catch (err) {
    const errorType = FIREBASE_ERROR_TYPE[err.code] || 'UNKNOWN';

    if (errorType === 'TOKEN_EXPIRED') {
      logger.debug(`[auth] Expired token rejected (client will refresh and retry)`);
    } else if (errorType === 'FIREBASE_NETWORK_ERROR') {
      logger.warn(`[auth] Firebase network error during token verification — ${err.message}`);
    } else if (errorType === 'TOKEN_REVOKED') {
      logger.info(`[auth] Revoked token rejected [${errorType}]`);
    } else if (errorType === 'USER_DISABLED') {
      logger.info(`[auth] Disabled Firebase account rejected`);
    } else {
      logger.warn(`[auth] Token verification failed [${errorType} / ${err.code}]: ${err.message}`);
    }

    // Always return null — callers never see internal error details
    return null;
  }
}

/**
 * Firebase Admin state for /health and the startup log (C-007).
 * @returns {{ state: 'ok'|'init_failed', projectId: string|null }}
 */
function getFirebaseStatus() {
  return { state: _firebaseInitFailed ? 'init_failed' : 'ok', projectId: _firebaseProjectId };
}

module.exports = { verifyToken, getFirebaseStatus };
