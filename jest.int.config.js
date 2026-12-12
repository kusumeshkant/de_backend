// Integration tests against an in-memory MongoDB replica set (19 §4.1.8):
// transactions, unique indexes and series allocation cannot be proven with mocks.
// Run: npm run test:int (downloads a mongod binary on first run).
module.exports = {
  testEnvironment: 'node',
  verbose: true,
  testMatch: ['**/tests/integration/**/*.int.test.js'],
  testTimeout: 120000,
};
