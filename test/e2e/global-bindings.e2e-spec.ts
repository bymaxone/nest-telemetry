/**
 * @fileoverview Pins, in a real Node process, that the library reads no global binding after it loaded, except
 * where the guard reads them to compare and `process`, which the guard does not compare: each binding that code
 * can assign over, `globalThis` and the timers included, is replaced by an accessor that answers the real object
 * and records every read the bundle makes outside the guard, so a binding that answers the real object while the
 * guard looks and another one when the code uses it would reach nothing.
 * @layer e2e
 */
import { startCollector } from './fixtures/collector'
import type { Collector } from './fixtures/collector'
import { bundleSdk, runInRealProcess } from './fixtures/real-process'
import type { SdkBundle } from './fixtures/real-process'

let collector: Collector
let bundle: SdkBundle

beforeAll(() => {
  bundle = bundleSdk()
}, 120_000)

afterAll(() => {
  bundle.remove()
})

beforeEach(async () => {
  collector = await startCollector()
})

afterEach(async () => {
  await collector.close()
})

/**
 * The child script. It loads the bundle, replaces the global bindings, then drives every path that runs after
 * the load: the options, the environment, the start, a second start, a recorded exception, the shutdown and a
 * start after it, which is refused. It prints the reads the bundle made outside the guard, by function and line
 * of the bundle.
 */
const CHILD = `
const { startTelemetry, shutdownTelemetry, ignorePaths } = require(process.env.BUNDLE)
const { trace } = require('@opentelemetry/api')
const file = process.env.BUNDLE
const StackError = Error
const defineProperty = Object.defineProperty
const log = console.log.bind(console)
const stringify = JSON.stringify
StackError.stackTraceLimit = 50
const reads = []
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor
const NAMES = Object.getOwnPropertyNames(globalThis).filter((name) => {
  const descriptor = getOwnPropertyDescriptor(globalThis, name)
  return name !== 'process' && (descriptor.writable !== false || descriptor.configurable)
})
const realGlobal = globalThis
for (const name of NAMES) {
  let real = realGlobal[name]
  defineProperty(realGlobal, name, {
    configurable: true,
    enumerable: false,
    get() {
      const caller = (new StackError().stack.split('\\n')[2] || '').trim()
      const frame = /^at (?:(\\S+) \\()?(.*):(\\d+):\\d+\\)?$/.exec(caller)
      if (frame !== null && frame[2] === file && frame[1] !== 'readBuiltins') {
        const read = name + ' ' + (frame[1] || '<anonymous>') + ':' + frame[3]
        if (!reads.includes(read)) reads.push(read)
      }
      return real
    },
    set(value) {
      real = value
    }
  })
}
;(async () => {
  const ignore = ignorePaths([/^\\/health/g])
  const handle = await startTelemetry({
    serviceName: 'host-api',
    ignoreIncomingRequest: ignore,
    extraRedactedQueryParams: ['k'],
    instrumentations: { overrides: { '@opentelemetry/instrumentation-http': { enabled: true } } },
    shutdownTimeoutMs: 2000
  })
  await startTelemetry({ serviceName: 'again' })
  const span = trace.getTracer('child').startSpan('work')
  span.recordException(new SyntaxError('Unexpected token \\'s\\', "secret" is not valid JSON'))
  span.end()
  await handle.shutdown()
  await shutdownTelemetry()
  const restart = await startTelemetry({ serviceName: 'after' }).then(
    () => 'started',
    (error) => (error instanceof StackError ? 'refused' : 'other')
  )
  log(stringify({ enabled: handle.enabled, restart, reads }))
})()
`

describe('the global bindings, in a real process', () => {
  it('reads none of them after the load outside the guard, so a binding that changes after the check reaches nothing', async () => {
    // Scenario: the guard compares what the global bindings hold when it runs; a binding that is an accessor can
    // answer the real object then and another one later, and one the guard does not compare, such as a timer or
    // globalThis, can be assigned over at any time. Every read the bundle makes after the load, other than the
    // guard's own and process, is recorded while the options are settled, the environment is read, the SDK starts
    // and a second start warns, an exception is recorded, the SDK shuts down and a start after it is refused;
    // there must be none.
    const result = await runInRealProcess(
      CHILD,
      {
        BUNDLE: bundle.file,
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
        OTEL_BSP_SCHEDULE_DELAY: '200',
        OTEL_BSP_MAX_QUEUE_SIZE: '100',
        OTEL_TRACES_SAMPLER: 'traceidratio',
        OTEL_TRACES_SAMPLER_ARG: '​2',
        OTEL_NODE_RESOURCE_DETECTORS: 'all'
      },
      60_000
    )
    const answer = JSON.parse(result.lines.at(-1) ?? '{}') as {
      enabled?: boolean
      restart?: string
      reads?: string[]
    }
    expect(answer.enabled).toBe(true)
    expect(answer.restart).toBe('refused')
    expect(answer.reads).toEqual([])
    expect(result.code).toBe(0)
  }, 120_000)
})
