module.exports = {
  testEnvironment: 'node',
  verbose: true,
  collectCoverage: true,
  coverageDirectory: 'coverage',
  testMatch: ['**/tests/**/*.test.js'],
  // Integration tests need a MongoDB replica set: `npm run test:int` (19 §4.1.8).
  testPathIgnorePatterns: ['/node_modules/', '/tests/integration/'],
};