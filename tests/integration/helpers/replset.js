'use strict';

/**
 * One in-memory MongoDB replica set per test file (transactions need a
 * replica set). Collections and indexes are created up front: an index
 * cannot be built inside a transaction.
 */

const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet;

async function startReplSet(models) {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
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

module.exports = { startReplSet, stopReplSet, clear };
