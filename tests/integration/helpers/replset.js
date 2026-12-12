'use strict';

/**
 * One in-memory MongoDB replica set per test file (transactions need a
 * replica set). Collections and indexes are created up front: an index
 * cannot be built inside a transaction.
 */

const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet;

// mongod's own start-up wait. The library default (10 s) is too short on a
// fresh CI runner (cold disk, first wiredTiger init right after the binary
// download): test-int flaked with "failed to start within 10000ms". The
// beforeAll that calls this has the 120 s testTimeout of jest.int.config.js.
// The library ignores values under 1000 ms (falls back to 10 s).
const LAUNCH_TIMEOUT_MS = Number(process.env.DQ_INT_MONGOD_LAUNCH_MS) || 60_000;

async function startReplSet(models) {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ launchTimeout: LAUNCH_TIMEOUT_MS }],
  });
  await mongoose.connect(replSet.getUri(), { dbName: 'dq_int' });
  for (const m of models) {
    await m.createCollection();
    await m.syncIndexes();
  }
}

async function stopReplSet() {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
}

async function clear(models) {
  for (const m of models) await m.collection.deleteMany({});
}

module.exports = { startReplSet, stopReplSet, clear, LAUNCH_TIMEOUT_MS };
