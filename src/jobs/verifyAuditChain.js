'use strict';

/**
 * Audit hash-chain check (11 POS-SEC-014; spec name scripts/verify_audit_chain.js).
 *
 *   node src/jobs/verifyAuditChain.js              # every store with audit events
 *   node src/jobs/verifyAuditChain.js <storeId>    # one store
 *
 * Logs one line per store and an ALERT line for every broken chain (first
 * broken seq and why). Exit code 1 when any chain is broken or the job fails,
 * so a Render cron run shows red. No cron block is added yet: the nightly
 * schedule is P1 and costs a Render cron service (founder decision).
 */

/**
 * @param {Object} deps
 * @param {Object} deps.AuditEvent       model (distinct)
 * @param {Object} deps.auditService     verifyChain
 * @param {string[]} [deps.storeIds]     default: every store with events
 * @param {Function} [deps.log]          (level, message)
 * @returns {Promise<{stores: number, broken: Array<{storeId: string, brokenAtSeq: number, reason: string}>}>}
 */
async function verifyAll({ AuditEvent, auditService, storeIds = null, log = () => {} }) {
  const ids = storeIds ?? (await AuditEvent.distinct('storeId')).map(String);
  const broken = [];
  for (const storeId of ids) {
    const r = await auditService.verifyChain(storeId);
    if (r.ok) {
      log('info', `[audit-chain] store=${storeId} ok events=${r.count}`);
    } else {
      broken.push({ storeId, brokenAtSeq: r.brokenAtSeq, reason: r.reason });
      log('error', `[audit-chain] ALERT store=${storeId} broken at seq ${r.brokenAtSeq}: ${r.reason}`);
    }
  }
  return { stores: ids.length, broken };
}

/* istanbul ignore next -- CLI wrapper */
async function main(argv) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const logger = require('../utils/logger');
  const AuditEvent = require('../models/AuditEvent');
  const auditService = require('../services/auditService');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI environment variable is not set');
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const res = await verifyAll({
      AuditEvent,
      auditService,
      storeIds: argv[0] ? [argv[0]] : null,
      log: (level, msg) => logger[level](msg),
    });
    return res.broken.length === 0;
  } finally {
    await mongoose.disconnect();
  }
}

/* istanbul ignore next */
if (require.main === module) {
  main(process.argv.slice(2)).then((ok) => process.exit(ok ? 0 : 1)).catch((err) => {
    console.error(`[audit-chain] failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { verifyAll };
