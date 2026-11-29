/**
 * @fileoverview Pins, in a real Node process, that a flush which fails after the shutdown deadline
 * passed leaves no unhandled rejection: the deadline answered the caller, so nobody waits on the
 * flush any more, and its failure must not end the host.
 * @layer e2e
 */
import { bundleSdk, runInRealProcess } from './fixtures/real-process'
import type { SdkBundle } from './fixtures/real-process'

let bundle: SdkBundle

beforeAll(() => {
  bundle = bundleSdk('src/sdk/handle.ts')
}, 120_000)

afterAll(() => {
  bundle.remove()
})

describe('a flush that fails after the shutdown deadline', () => {
  it('leaves no unhandled rejection, and the process lives to report', async () => {
    // Scenario: the stop of the SDK is still pending when the 50 ms deadline answers the caller; it
    // then rejects. The rejection is counted by a listener of the real process, which a spec's
    // process (Jest's copy of it) cannot have.
    const child = `
const { createHandle } = require(process.env.BUNDLE)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
;(async () => {
  let unhandled = 0
  process.on('unhandledRejection', () => { unhandled += 1 })
  // The deadline's timer does not hold the process open, so this one does until the end.
  const alive = setInterval(() => undefined, 1000)
  let fail
  const stop = () => new Promise((_resolve, reject) => { fail = reject })
  await createHandle(stop, 50).shutdown()
  fail(new Error('late'))
  await sleep(300)
  clearInterval(alive)
  console.log(JSON.stringify({ unhandled }))
})()
`
    const result = await runInRealProcess(child, { BUNDLE: bundle.file }, 30_000)
    expect(JSON.parse(result.lines[result.lines.length - 1] ?? '{}')).toEqual({ unhandled: 0 })
    expect(result.code).toBe(0)
  }, 60_000)
})
