module.exports = {
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/tests/env.js'],
  testMatch: ['<rootDir>/tests/**/*.test.js'],
  testTimeout: 30000,
  // Ningún test lee el .env real.
  moduleNameMapper: { '^dotenv$': '<rootDir>/tests/stubs/dotenv.js' },
};
