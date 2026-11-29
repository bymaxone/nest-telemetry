# Lint exceptions

The lint rules that are off for a reason of their own, why they are off, and what guards the risk
instead. `pnpm lint` runs with `--max-warnings 0`.

## `security/detect-object-injection` — off everywhere

The rule reports every computed access whose key is a variable (`object[name]`, `list[at]`). It has no
option and recognizes no form of that access as safe. The plugin's
[README](https://github.com/eslint-community/eslint-plugin-security) says the project "finds a lot of
false positives which need triage by a human". Its
[advice](https://github.com/eslint-community/eslint-plugin-security/blob/main/docs/the-dangers-of-square-bracket-notation.md)
is to keep user input out of property names or to filter names through a list, and doing either does
not silence the rule. A rewrite through `Reflect.get` or a type assertion would be the same access with
the report hidden, and `Array.prototype.at` adds a built-in call that
`src/builtin-calls.spec.ts` rejects unless it is listed.

Guards on prototype access in `src/sdk`:

- the configuration records `assembly.ts` merges by instrumentation name have no prototype;
- `readOwnOrClass` ignores a value planted on the root prototype, except behind a Proxy
  (`option-kinds.ts`);
- list entries are read behind an own-property check (`option-kinds.ts`);
- `pollutedNames` makes telemetry refuse to start, and its OTLP exporters refuse to send, beside a
  polluted `Object.prototype` (`prototype-guard.ts`).

The specs in `src/sdk` plant names and test those guards.

## `security/detect-non-literal-regexp` — off where a host's expression is copied

The rule is configured for the sources under `src/`, not for specs or scripts.

`src/sdk/ignore-paths.ts` and `src/sdk/option-kinds.ts` copy a regular expression that the host gave,
so that its `lastIndex` and later changes stay outside the library. The
[rule](https://github.com/eslint-community/eslint-plugin-security/blob/main/docs/rules/detect-non-literal-regexp.md)
reports a `new RegExp` whose source is not static. The source of a copy is the host's by
definition: it cannot be written as a literal, and escaping it would change what it matches. In both
files the only string compiled is the `source` of an expression that already exists.

## Other checks kept narrower than their default

| Setting                                                                                                                                                              | What it leaves out                                                                                                                                     | Why it stays                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typescriptChecker.prioritizePerformanceOverAccuracy: true` (`stryker.config.json`)                                                                                  | Some mutants that do not compile may get a status other than `CompileError`                                                                            | It is the [documented default](https://stryker-mutator.io/docs/stryker-js/typescript-checker/#typescriptcheckerprioritizeperformanceoveraccuracy-boolean); `false` is more accurate and may take much longer               |
| `testPathIgnorePatterns` (`jest.stryker.config.ts`)                                                                                                                  | `src/builtin-calls.spec.ts` under Stryker ([option](https://jestjs.io/docs/configuration#testpathignorepatterns-arraystring))                          | The spec reads the text of the sources, and Stryker [places its mutants into a copy of that code](https://stryker-mutator.io/blog/announcing-stryker-4-mutation-switching/). `pnpm test` and CI run it on the real sources |
| `diagnostics: false` (`jest.mutants.config.ts`)                                                                                                                      | The [`ts-jest` type check](https://kulshekhar.github.io/ts-jest/docs/getting-started/options/diagnostics) while `scripts/mutate-const-tables.mjs` runs | A removed property that other code reads would fail the type check and count as killed; only a failed assertion may kill a mutant                                                                                          |
| [Global `ignores`](https://eslint.org/docs/latest/use/configure/ignore) (`eslint.config.mjs`)                                                                        | Installed packages, generated output, and `scripts/**/*.d.ts`                                                                                          | The first two are not sources. No block gives `scripts/` a TypeScript parser; Prettier checks the declaration file and `check:published` compiles it                                                                       |
| Receipt check (`.husky/pre-push`)                                                                                                                                    | A clone without the local review runtime                                                                                                               | A `pre-push` hook that [exits with a non-zero status](https://git-scm.com/docs/githooks#_pre_push) aborts the push, so requiring the runtime would block every contributor who does not have it                            |
| Dependabot [`ignore`](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference) of majors (`.github/dependabot.yml`) | `@nestjs/*`, `reflect-metadata`, `rxjs`, `@opentelemetry/*`                                                                                            | They are peer dependencies: a new major changes the range consumers are supported on, which is decided by hand                                                                                                             |
| The same, for `@types/node`                                                                                                                                          | Its majors                                                                                                                                             | `engines` declares `>=24`; a newer major would let code compile against APIs the oldest supported runtime lacks                                                                                                            |

## Two lists that are checks, not exceptions

Neither list switches a check off. Each spec compares its list with what the sources contain, and
fails on a site that is missing from the list, on an entry that no longer exists and on an entry
without its reason.

- `scripts/builtin-calls.inventory.json`, read by `src/builtin-calls.spec.ts`: every built-in call
  and how often it occurs. An entry classed `inert` needs a reason.
- The `EXEMPT` list of `src/decision-awaits.spec.ts`: every wait in the sources. Each needs a reason
  why it decides nothing.
