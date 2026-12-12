import type { Config } from 'jest'

// Explicit `.ts` extension: Stryker loads this config in its sandbox under Node,
// where native-TS ESM requires the extension on relative imports (an extensionless
// './jest.config' throws ERR_MODULE_NOT_FOUND and aborts the whole mutation run).
import base from './jest.config.ts'

/**
 * Stryker-only Jest configuration.
 *
 * Wraps the base unit-test config (`jest.config.ts`) with Stryker's
 * instrumented Node test environment so that `coverageAnalysis: "perTest"`
 * can map every mutant to the exact tests that cover it. The base config is
 * left untouched (its `testEnvironment` stays the plain `'node'`) so that a
 * normal `pnpm test` never depends on the mutation-testing toolchain.
 *
 * Only used by `stryker run` through `jest.configFile` in `stryker.config.json`.
 */
const config: Config = {
  ...base,
  testEnvironment: '@stryker-mutator/jest-runner/jest-env/node',
  // A mutant that leaves a promise unsettled makes every test awaiting it hang until this timeout;
  // at Jest's default 5 s, the hangs of one mutant outlast Stryker's own budget and the mutant is a
  // Timeout although a bounded test already failed on it. At 2 s they end inside that budget. The
  // slowest test that covers any source file measured 194 ms (start-load.checks.spec.ts, three
  // concurrent runs, load5 8-10), so 2 s is more than 5 times it and no healthy covering test fails
  // by time.
  testTimeout: 2_000,
  // Watchman can stall on its cookie file, and a killed mutant is then reported as a Timeout.
  watchman: false,
  // The built-in call scan parses the text of src/**/*.ts. Inside the Stryker sandbox that text
  // is instrumented, so its call counts can never match the inventory. The scan runs no code and
  // kills no mutant; `pnpm test` and CI still run it against the real source. The global binding
  // scan parses the same text, and the function Stryker adds to every instrumented file reads
  // `globalThis`, `Math` and `Function`, so it would report that function; it is left out likewise.
  testPathIgnorePatterns: [
    ...(base.testPathIgnorePatterns ?? ['/node_modules/']),
    '/builtin-calls\\.spec\\.ts$',
    '/global-bindings\\.spec\\.ts$'
  ]
}

export default config
