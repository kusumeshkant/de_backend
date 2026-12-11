'use strict';

/**
 * GET /health (and /graphql/health), C-007.
 *
 *   200 { status: 'ok',       db, firebase: 'ok',          firebaseProjectId }
 *   503 { status: 'degraded', db, firebase: 'init_failed', firebaseProjectId }
 *
 * db is reported but never fails the check: the server listens before MongoDB
 * connects, and Render's startup probe must pass meanwhile. Firebase Admin is
 * initialised once at load; if that failed, every signed-in request is
 * rejected, so the instance answers 503 and Render does not put a deploy with
 * broken credentials live. Only the project id is shown, never key material.
 *
 * @param {{ dbConnected: () => boolean,
 *           firebaseStatus: () => { state: 'ok'|'init_failed', projectId: string|null } }} deps
 * @returns {import('express').RequestHandler}
 */
function createHealthHandler({ dbConnected, firebaseStatus }) {
  return (req, res) => {
    const fb = firebaseStatus();
    const ok = fb.state === 'ok';
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded',
      db: dbConnected() ? 'connected' : 'not_connected',
      firebase: fb.state,
      firebaseProjectId: fb.projectId ?? null,
    });
  };
}

module.exports = { createHealthHandler };
