# Mutation Testing Results

> **Last run:** 2026-11-12, `pnpm mutation:full` semantics: cold, with no incremental baseline, run by the `Mutation (full)` workflow on `main` at `a590d9b`
> **Command:** Stryker 9, jest runner, `coverageAnalysis: perTest`, `ignoreStatic: true`, TypeScript checker
> **Report:** `reports/mutation/mutation.html`

## Summary

| Metric                                                   | Value                        |
| -------------------------------------------------------- | ---------------------------- |
| **Global mutation score**                                | **100.00 %**                 |
| Break threshold (`thresholds.break`)                     | 100 % → **PASS (exit 0)** ✅ |
| Aspirational target (`thresholds.high`)                  | 100 % → **reached**          |
| Mutants generated, in 10 source files                    | 463                          |
| Killed                                                   | 239                          |
| Survived                                                 | **0**                        |
| Timeout (counts as detected)                             | 0                            |
| No coverage                                              | **0**                        |
| Ignored: static mutants (`ignoreStatic: true`)           | 81                           |
| Ignored: a `// Stryker disable` comment                  | 0                            |
| Rejected by the TypeScript checker (they do not compile) | 143                          |

Score = `(killed + timeout) / (killed + timeout + survived)` = `239 / 239 = 100.00 %`.

The workflow then runs the inventory gate in `enforce` mode: every unit test must have run in the
mutation run.
Seven specs are exempt. None judges a mutant, and `scripts/mutation-inventory.exempt.json` records
the reason next to each file name:

| Spec                                         | What it does instead of judging a mutant                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `src/sdk/process-env-boundary.spec.ts`       | Reads the source text to check which file names `process.env`                       |
| `src/check-function-length.spec.ts`          | Runs `scripts/check-function-length.mjs` as a child process                         |
| `src/check-function-length.baseline.spec.ts` | Runs `scripts/check-function-length.mjs` as a child process                         |
| `src/check-function-length.key.spec.ts`      | Runs `scripts/function-length-key.mjs` in a child process                           |
| `src/readme-coverage.spec.ts`                | Reads the README, the subpath entry files and `src/sdk/environment.ts`              |
| `src/decision-awaits.spec.ts`                | Reads the source text with the TypeScript compiler                                  |
| `src/builtin-calls.spec.ts`                  | Reads the source text with the TypeScript compiler; imports only the table of names |

The first six import nothing from `src/`. The last imports `GUARDED_BUILTINS` from
`src/sdk/prototype-guard.ts`, and `jest.stryker.config.ts` leaves it out of the mutation run.

## What the number means

Line coverage proves a line _executed_ under test; mutation testing proves a test _would fail_ if
that line were wrong. A mutant is a small change to the source (a flipped condition, a removed
call, a swapped literal). It is **killed** when a test fails because of it, and it **survives** when
the whole suite still passes.

- **Static mutants** are changes to code that runs once at module load, such as a constant table.
  Stryker cannot attribute a test to them.
  `stryker.config.json` sets `ignoreStatic: false`, so they are judged like any other mutant. The
  run reported above had `ignoreStatic` on: its 81 ignored static mutants are counted there, not judged.
- **Compile errors** are mutants the TypeScript checker rejects. They cannot run, so they are
  excluded from the score, which is why the checker is enabled: a change that does not compile is not
  evidence about the tests.
- **No suppression comments.** The run has no `// Stryker disable` comment, so every mutant outside
  the two groups above was judged by a test. A suppression, if one is ever added, must name its
  reason on the same line, and `pnpm check:mutants` enforces that grammar.

## Reproducing the run

```bash
pnpm mutation:full   # deletes the incremental baseline, then runs Stryker cold
pnpm mutation        # the incremental run, which the CI workflow runs on a push to main
```

`stryker.config.json` sets `incremental: true`, so the incremental run re-tests only what changed. An
incremental run reuses stored verdicts, and reused verdicts for static mutants can be stale, which is
why the score is re-measured cold by the weekly `Mutation (full)` workflow.
