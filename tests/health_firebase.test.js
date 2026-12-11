'use strict';

/**
 * C-007: /health reports Firebase Admin state and answers 503 when it failed
 * to initialise. Covers the handler and the state auth.js computes at load,
 * for every credential path. firebase-admin is mocked; no key is real.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHealthHandler } = require('../src/routes/health');

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe('health handler', () => {
  test('Firebase ok → 200 with project id; DB state does not fail the check', () => {
    const h = createHealthHandler({ dbConnected: () => false, firebaseStatus: () => ({ state: 'ok', projectId: 'dqueue-716ad' }) });
    const res = fakeRes();
    h({}, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'not_connected', firebase: 'ok', firebaseProjectId: 'dqueue-716ad' });
  });

  test('Firebase init failed → 503 degraded', () => {
    const h = createHealthHandler({ dbConnected: () => true, firebaseStatus: () => ({ state: 'init_failed', projectId: null }) });
    const res = fakeRes();
    h({}, res);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ status: 'degraded', db: 'connected', firebase: 'init_failed', firebaseProjectId: null });
  });
});

describe('auth.js getFirebaseStatus (computed once at module load)', () => {
  const ENV_KEYS = ['FIREBASE_SERVICE_ACCOUNT', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT'];
  let saved;
  let consoleSpies;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    ENV_KEYS.forEach((k) => delete process.env[k]);
    consoleSpies = [jest.spyOn(console, 'log').mockImplementation(() => {}), jest.spyOn(console, 'error').mockImplementation(() => {})];
  });
  afterEach(() => {
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    consoleSpies.forEach((s) => s.mockRestore());
    jest.resetModules();
  });

  function loadAuth({ certThrows = false } = {}) {
    let mod;
    jest.isolateModules(() => {
      jest.doMock('firebase-admin', () => ({
        apps: [],
        initializeApp: jest.fn(),
        credential: {
          cert: jest.fn(() => { if (certThrows) throw new Error('Failed to parse private key'); return {}; }),
          applicationDefault: jest.fn(() => ({})),
        },
        auth: jest.fn(),
      }));
      jest.doMock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
      mod = require('../src/middleware/auth');
    });
    return mod;
  }

  test('FIREBASE_SERVICE_ACCOUNT valid → ok + its project_id; startup line names the project, no key', () => {
    process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'dqueue-uat', private_key: 'SECRET-KEY-MATERIAL', client_email: 'x@y' });
    expect(loadAuth().getFirebaseStatus()).toEqual({ state: 'ok', projectId: 'dqueue-uat' });
    const logged = consoleSpies[0].mock.calls.flat().join(' ');
    expect(logged).toContain('project dqueue-uat');
    expect(logged).not.toContain('SECRET-KEY-MATERIAL');
  });

  test('FIREBASE_SERVICE_ACCOUNT malformed JSON → init_failed', () => {
    process.env.FIREBASE_SERVICE_ACCOUNT = '{not json';
    expect(loadAuth().getFirebaseStatus()).toEqual({ state: 'init_failed', projectId: null });
  });

  test('FIREBASE_SERVICE_ACCOUNT with an unusable key → init_failed', () => {
    process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'dqueue-uat', private_key: 'bad' });
    expect(loadAuth({ certThrows: true }).getFirebaseStatus()).toEqual({ state: 'init_failed', projectId: null });
  });

  test('no credentials at all → init_failed', () => {
    expect(loadAuth().getFirebaseStatus()).toEqual({ state: 'init_failed', projectId: null });
  });

  test('GOOGLE_APPLICATION_CREDENTIALS → ok, project id read from the key file', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dq-c007-')), 'key.json');
    fs.writeFileSync(file, JSON.stringify({ project_id: 'dqueue-dev', private_key: 'x' }));
    process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
    expect(loadAuth().getFirebaseStatus()).toEqual({ state: 'ok', projectId: 'dqueue-dev' });
  });

  test('GOOGLE_APPLICATION_CREDENTIALS with an unreadable file → ok, project from GOOGLE_CLOUD_PROJECT or null', () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(os.tmpdir(), 'dq-c007-missing.json');
    expect(loadAuth().getFirebaseStatus()).toEqual({ state: 'ok', projectId: null });
    jest.resetModules();
    process.env.GOOGLE_CLOUD_PROJECT = 'dqueue-local';
    expect(loadAuth().getFirebaseStatus()).toEqual({ state: 'ok', projectId: 'dqueue-local' });
  });
});
