'use strict';

/**
 * withTransaction (19 §4.1.7): runs `fn(session)` in a MongoDB transaction,
 * retrying the whole unit of work on TransientTransactionError (write
 * conflicts, a series or audit-chain race labelled transient by the service)
 * and retrying the commit on UnknownTransactionCommitResult.
 *
 * Retries are bounded by time, not by a small count: 200 bills racing for one
 * series document conflict on the same counter, and each round lets one win.
 * Spec 05 §2.2 said "up to 3 times"; that cannot meet its own acceptance test
 * (200 / 1,000 parallel issues), so the bound is maxMs (default 60 s).
 *
 * `fn` must be safe to run more than once: it gets a fresh transaction each
 * time and every write must pass `session`.
 */

const mongoose = require('mongoose');

const hasLabel = (err, label) => Boolean(err && typeof err.hasErrorLabel === 'function' && err.hasErrorLabel(label));
const MAX_BACKOFF_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @template T
 * @param {(session: import('mongoose').ClientSession) => Promise<T>} fn
 * @param {{maxMs?: number, connection?: import('mongoose').Connection}} [opts]
 * @returns {Promise<T>}
 */
async function withTransaction(fn, { maxMs = 60_000, connection = mongoose.connection } = {}) {
  const deadline = Date.now() + maxMs;
  const session = await connection.startSession();
  try {
    for (let attempt = 1; ; attempt += 1) {
      session.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      let result;
      try {
        result = await fn(session);
      } catch (err) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => {});
        if (err instanceof AbortWithResult) return err.result;
        if (hasLabel(err, 'TransientTransactionError') && Date.now() < deadline) {
          // Full-jitter exponential backoff: losers of a race spread out
          // instead of all retrying at once against the same counter.
          await sleep(Math.random() * Math.min(MAX_BACKOFF_MS, 5 * 2 ** Math.min(attempt, 10)));
          continue;
        }
        throw err;
      }
      // Commit, retrying only the commit when its outcome is unknown.
      for (;;) {
        try {
          await session.commitTransaction();
          return result;
        } catch (err) {
          if (hasLabel(err, 'UnknownTransactionCommitResult') && Date.now() < deadline) continue;
          if (hasLabel(err, 'TransientTransactionError') && Date.now() < deadline) break; // rerun fn
          throw err;
        }
      }
    }
  } finally {
    await session.endSession();
  }
}

/** Thrown inside `fn` to abort the transaction (nothing is written) and return `result`. */
class AbortWithResult extends Error {
  constructor(result) {
    super('transaction aborted with a result');
    this.name = 'AbortWithResult';
    this.result = result;
  }
}
const abortWith = (result) => new AbortWithResult(result);

/** Marks an error so withTransaction reruns the unit of work (e.g. an upsert race, E11000). */
function markTransient(err) {
  if (err && typeof err.addErrorLabel === 'function') err.addErrorLabel('TransientTransactionError');
  else if (err) {
    const labels = new Set(err.errorLabels || []);
    labels.add('TransientTransactionError');
    err.errorLabels = [...labels];
    err.hasErrorLabel = (l) => labels.has(l);
  }
  return err;
}

module.exports = { withTransaction, markTransient, abortWith, AbortWithResult };
