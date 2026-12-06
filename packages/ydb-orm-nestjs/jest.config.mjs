/** @type {import('jest').Config} */
export default {
  moduleFileExtensions: ['js', 'json', 'ts', 'mts'],
  testRegex: '.*\\.spec\\.ts$',
  extensionsToTreatAsEsm: ['.ts', '.mts'],
  moduleNameMapper: {
    '^@ycforge/ydb-orm/internal$': '<rootDir>/../ydb-orm/src/internal.ts',
    '^@ycforge/ydb-orm$': '<rootDir>/../ydb-orm/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.(m?ts|js)$': [
      'ts-jest',
      { useESM: true, tsconfig: 'tsconfig.test.json' },
    ],
  },
  collectCoverageFrom: ['src/**/*.(t|j)s'],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
};
