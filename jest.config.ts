import type { Config } from 'jest'

import manifest from './package.json' with { type: 'json' }

const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // What the build writes into the sources, as `tsup.config.ts` does.
  globals: { __PACKAGE_VERSION__: manifest.version },
  rootDir: 'src',
  testMatch: ['**/*.spec.ts', '**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // A unit spec opens no socket: the resolver refuses `supertest` and the setup stops `listen`, for
  // a spec under `src/` only, whatever way the spec spells it.
  resolver: '<rootDir>/../scripts/jest-no-sockets.resolver.cjs',
  setupFilesAfterEnv: ['<rootDir>/../scripts/jest-no-sockets.setup.cjs'],
  // Mirror the subpath aliases declared in tsconfig.json "paths" so that tests
  // exercise the exact same import specifiers that consumers and the tsup
  // bundler use. Without this, tests would need relative imports while build
  // uses package specifiers — an easy source of drift.
  moduleNameMapper: {
    // `import.meta` cannot be compiled to CommonJS: the SDK's library-url module is a stand-in here.
    '^\\./library-url\\.mjs$': '<rootDir>/sdk/__tests__/library-url.jest.ts',
    '^@bymax-one/nest-telemetry$': '<rootDir>/sdk/index.ts',
    '^@bymax-one/nest-telemetry/register$': '<rootDir>/register/index.ts',
    '^@bymax-one/nest-telemetry/nest$': '<rootDir>/nest/index.ts',
    '^@bymax-one/nest-telemetry/admin$': '<rootDir>/admin/index.ts',
    '^@bymax-one/nest-telemetry/observability$': '<rootDir>/observability/index.ts'
  },
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/../tsconfig.jest.json'
      }
    ]
  },
  collectCoverageFrom: [
    '**/*.ts',
    '!**/*.spec.ts',
    '!**/*.test.ts',
    '!**/__tests__/**',
    '!**/*.d.ts'
  ],
  coverageThreshold: {
    global: {
      branches: 100,
      functions: 100,
      lines: 100,
      statements: 100
    }
  },
  coverageReporters: ['text', 'lcov', 'clover'],
  clearMocks: true,
  restoreMocks: true,
  // Only skip "no tests" error in local dev — CI must always have tests
  passWithNoTests: false
}

export default config
