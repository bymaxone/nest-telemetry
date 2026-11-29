/**
 * @fileoverview Tests the aggregate job of the CI workflow, the single check a merge can require:
 * it runs the job's own shell script against dependency results. A job with no condition of its own
 * must have succeeded; only the conditional `security` and `full-mutation` may be skipped.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const WORKFLOW = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
const JOB = WORKFLOW.split('\n  ci-pass:\n')[1] ?? ''

/** The jobs the aggregate waits for. */
const NEEDS = (/\n {4}needs: \[([^\]]+)\]\n/.exec(JOB)?.[1] ?? '').split(',').map((n) => n.trim())

/** The jobs with a condition of their own, the only ones that may be skipped. */
const CONDITIONAL = ['security', 'full-mutation']

/** The shell script of the aggregate's last step: the one that decides. */
function script() {
  const body = JOB.split('\n        run: |\n').at(-1)
  assert.ok(body, 'the aggregate ends in a script')
  return body.replace(/^ {10}/gm, '')
}

/** The variable of the last step that receives each job's result. */
function variables() {
  const pairs = [...JOB.matchAll(/\n {10}([A-Z_]+): \$\{\{ needs\.([a-z-]+)\.result \}\}/g)]
  return new Map(pairs.map((pair) => [pair[2], pair[1]]))
}

/** The exit status of the deciding script for the given results; every other job succeeded. */
function decide(results) {
  const env = { PATH: process.env.PATH }
  for (const [job, name] of variables()) env[name] = results[job] ?? 'success'
  return spawnSync('bash', ['-e', '-c', script()], { env }).status
}

describe('CI aggregate', () => {
  // A condition on the job or on the deciding step would stop the script below from running at all.
  it('always runs, and so does its deciding step', () => {
    assert.match(JOB, /\n {4}if: always\(\)\n/)
    const step = JOB.split(/\n {6}- /).at(-1)
    assert.doesNotMatch(step, /^ {8}if:|^if:/m)
  })

  // A job added to `needs` without a result variable would be waited for and never judged.
  it('reads the result of every job it needs', () => {
    assert.ok(NEEDS.length > 1, 'the needs list was found')
    assert.deepEqual([...variables().keys()].sort(), [...NEEDS].sort())
  })

  // A job left out of `needs` cannot fail the aggregate, so a failed dispatch would stay green.
  it('waits for the dispatch of the full mutation run', () => {
    assert.ok(NEEDS.includes('full-mutation'), 'full-mutation is in needs')
  })

  // The ordinary green run, with and without each conditional job.
  it('passes when every job succeeded, or only conditional jobs were skipped', () => {
    assert.equal(decide({}), 0)
    for (const job of CONDITIONAL) assert.equal(decide({ [job]: 'skipped' }), 0, job)
    assert.equal(decide(Object.fromEntries(CONDITIONAL.map((job) => [job, 'skipped']))), 0)
  })

  // A skip of an unconditional job means the graph is broken, and a skip reports success.
  it('fails on any other result', () => {
    for (const job of NEEDS) {
      for (const result of ['failure', 'cancelled', 'skipped']) {
        if (CONDITIONAL.includes(job) && result === 'skipped') continue
        assert.notEqual(decide({ [job]: result }), 0, `${job} ${result}`)
      }
    }
  })
})
