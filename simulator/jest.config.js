/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testRegex: '.*\\.spec\\.ts$',
  // Run in-process. The tests leave no open handles, but under the parallel
  // `pnpm -r test` load Jest's worker processes were slow to exit and were
  // force-killed ("failed to exit gracefully").
  maxWorkers: 1,
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
};
