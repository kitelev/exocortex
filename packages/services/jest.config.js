const {
  esmDependencyTransform,
  esmDependenciesIgnorePattern,
} = require('../test-utils/src/jest/esmDependencyTransform.cjs');

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFiles: ['reflect-metadata'],
  globalSetup: '<rootDir>/../test-utils/src/jest/stripRepoGitEnv.cjs',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/?(*.)+(spec|test).ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/index.ts',
  ],
  // ESM-only dependencies (uuid >= 12) are compiled to CommonJS.
  transformIgnorePatterns: [esmDependenciesIgnorePattern()],
  transform: {
    ...esmDependencyTransform,
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.test.json' }],
  },
  moduleNameMapper: {
    '^@kitelev/exocortex-core$': '<rootDir>/../core/src/index.ts',
  },
};
