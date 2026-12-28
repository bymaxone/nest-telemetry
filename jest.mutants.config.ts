/**
 * Jest configuration for `scripts/mutate-const-tables.mjs`: `jest.config.ts` with the type check of
 * ts-jest turned off. With the check on, a removed property that other code reads fails to compile,
 * and the script lists that mutant as LOAD-FAILURE, not as killed, which needs a proof by hand. With
 * the check off the suites run, and only a failed assertion kills a mutant. Keep the module mapping
 * in step with `jest.config.ts`.
 *
 * Layer: repository tooling.
 */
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
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/../tsconfig.jest.json', diagnostics: false }]
  },
  clearMocks: true,
  restoreMocks: true
}

export default config
