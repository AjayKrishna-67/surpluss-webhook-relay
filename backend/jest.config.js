/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: '.',
  testMatch: ['<rootDir>/test/**/*.spec.ts'],
  setupFiles: ['<rootDir>/test/helpers/quiet-logs.ts'],
  // Integration tests wait on real leases, backoff timers and a real database.
  testTimeout: 30_000,
};
