/**
 * @fileoverview Pins the configuration handed to the real auto-instrumentations: the safe
 * defaults and the host policy.
 * @layer e2e
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { context, propagation, trace } from '@opentelemetry/api'
import type { Context } from '@opentelemetry/api'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'

import { ignorePaths, shutdownTelemetry, startTelemetry } from '@bymax-one/nest-telemetry'
import type { TelemetryOptions } from '@bymax-one/nest-telemetry'
import { DEFAULT_REDACTED_QUERY_PARAMS } from '@bymax-one/nest-telemetry'

import { startCollector } from './fixtures/collector'
import type { Collector } from './fixtures/collector'
import { buildInstrumentationConfig, severFromRootPrototype } from '../../src/sdk/assembly'

import { allowRestart } from './fixtures/restart'

// The real function runs; the wrapper only records what the library passed it.
jest.mock('@opentelemetry/auto-instrumentations-node', () => {
  const actual = jest.requireActual<typeof import('@opentelemetry/auto-instrumentations-node')>(
    '@opentelemetry/auto-instrumentations-node'
  )
  return { ...actual, getNodeAutoInstrumentations: jest.fn(actual.getNodeAutoInstrumentations) }
})

const FS = '@opentelemetry/instrumentation-fs'
const HTTP = '@opentelemetry/instrumentation-http'
const IOREDIS = '@opentelemetry/instrumentation-ioredis'
const PINO = '@opentelemetry/instrumentation-pino'

let collector: Collector

beforeEach(async () => {
  // A start with no service name warns on the process; the suites that do not assert on it keep
  // the output quiet.
  jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  collector = await startCollector()
  process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = collector.endpoint
})

afterEach(async () => {
  await shutdownTelemetry()
  trace.disable()
  context.disable()
  propagation.disable()
  allowRestart()
  delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT']
  await collector.close()
})

/** Starts telemetry and returns the configuration the real auto-instrumentation function received. */
async function configFor(
  options: TelemetryOptions
): Promise<Record<string, Record<string, unknown>>> {
  await startTelemetry(options)
  const calls = jest.mocked(getNodeAutoInstrumentations).mock.calls
  return calls[calls.length - 1]?.[0] as unknown as Record<string, Record<string, unknown>>
}

/** Settings that a polluted realm could plant for the instrumentations that read one when they are built. */
const PLANTED_SETTINGS = {
  captureContent: 'span_only',
  dbStatementSerializer: (): string => 'planted',
  responseHook: (): void => undefined,
  lambdaHandler: 'planted.handler',
  metadataToSpanAttributes: { client: { requestMetadata: ['authorization'] } }
}

/**
 * Builds the real instrumentations while the settings above sit on the root prototype, and hands the
 * check an accessor for a built instrumentation by name.
 */
function withPlantedSettings(
  check: (instance: (name: string) => Record<string, unknown>) => void
): void {
  for (const [name, value] of Object.entries(PLANTED_SETTINGS)) {
    Object.defineProperty(Object.prototype, name, { value, configurable: true, writable: true })
  }
  try {
    const built = getNodeAutoInstrumentations(
      buildInstrumentationConfig({ unsafe: { disableRedisArgumentRedaction: true } }, {
        sendLogs: false
      } as never) as never
    ) as unknown as { instrumentationName: string }[]
    check(
      (name) =>
        built.find((candidate) => candidate.instrumentationName === name) as unknown as Record<
          string,
          unknown
        >
    )
  } finally {
    for (const name of Object.keys(PLANTED_SETTINGS)) {
      delete (Object.prototype as unknown as Record<string, unknown>)[name]
    }
  }
}

describe('the configuration handed to the real auto-instrumentations', () => {
  it('applies the safe defaults', async () => {
    // Scenario: a host that passes nothing gets file-system tracing off, URL and Redis redaction
    // on, and no log forwarding.
    const config = await configFor({ env: {} })
    expect(config[FS]).toEqual({ enabled: false })
    expect(config[HTTP]).toEqual({ redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS] })
    expect(typeof config[IOREDIS]?.['dbStatementSerializer']).toBe('function')
    expect(config[PINO]).toEqual({ disableLogSending: true })
  })

  it.each([
    ['no override', undefined, 'SELECT * FROM users WHERE token = ?'],
    ['masking turned off', { maskStatement: false }, 'SELECT * FROM users WHERE token = ?'],
    [
      'a host masking hook',
      { maskStatementHook: (statement: string): string => `host ${statement}` },
      'host SELECT * FROM users WHERE token = ?'
    ]
  ])(
    'records the SQL as written and never a bound value, with %s',
    async (_case, override, text) => {
      // Scenario: the instrumentation's own statement builder, given a query that carries a bound value,
      // gets the entry the library hands it.
      const name = '@opentelemetry/instrumentation-mysql2'
      const config = await configFor({
        env: {},
        instrumentations: { overrides: { [name]: override as never } }
      })
      const fromBundle = createRequire(require.resolve('@opentelemetry/auto-instrumentations-node'))
      const utils = join(dirname(fromBundle.resolve(name)), 'utils.cjs')
      const { getQueryText } = fromBundle(utils) as {
        getQueryText: (...args: unknown[]) => string
      }
      expect(
        getQueryText(
          { sql: 'SELECT * FROM users WHERE token = ?', values: ['bound-value'] },
          config[name]?.['maskStatement'],
          config[name]?.['maskStatementHook']
        )
      ).toBe(text)
    }
  )

  it('applies the host policy: fs, predicate, extra parameters and log forwarding', async () => {
    // Scenario: every host-policy option reaches the instrumentation it names.
    const predicate = ignorePaths([/^\/health$/])
    const config = await configFor({
      env: {},
      ignoreIncomingRequest: predicate,
      extraRedactedQueryParams: ['session'],
      instrumentations: { fs: true, sendLogs: true }
    })
    expect(config[FS]).toEqual({ enabled: true })
    expect(config[HTTP]).toEqual({
      redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS, 'session'],
      ignoreIncomingRequestHook: expect.any(Function)
    })
    const hook = config[HTTP]?.['ignoreIncomingRequestHook'] as typeof predicate
    expect([hook({ url: '/health' }), hook({ url: '/orders' })]).toEqual([true, false])
    expect(config[PINO]).toEqual({ disableLogSending: false })
  })

  it.each([
    ['otlp', false],
    ['console', false],
    ['none', true],
    ['zipkin', true]
  ])('derives log forwarding from OTEL_LOGS_EXPORTER=%s', async (exporter, disabled) => {
    // Scenario: only an exporter that exports logs makes pino's forwarding worth turning on.
    const config = await configFor({ env: { OTEL_LOGS_EXPORTER: exporter } })
    expect(config[PINO]).toEqual({ disableLogSending: disabled })
  })

  it('lets the environment ask for metrics and the host switch log forwarding off', async () => {
    // Scenario: with exporters named, the SDK keeps its own readers and processors.
    const config = await configFor({
      env: { OTEL_METRICS_EXPORTER: 'console', OTEL_LOGS_EXPORTER: 'otlp' },
      instrumentations: { sendLogs: false }
    })
    expect(config[PINO]).toEqual({ disableLogSending: true })
  })

  it('merges host overrides without letting them undo redaction', async () => {
    // Scenario: a host configures other instrumentations, adds to the HTTP one, tries to replace
    // the redaction list and the Redis serializer, and passes an explicitly undefined entry.
    const config = await configFor({
      env: {},
      instrumentations: {
        overrides: {
          '@opentelemetry/instrumentation-pg': { enhancedDatabaseReporting: true },
          '@opentelemetry/instrumentation-redis': undefined,
          [HTTP]: { redactedQueryParams: ['mine', 'token'] },
          [IOREDIS]: { dbStatementSerializer: () => 'leaked' }
        }
      }
    })
    expect(config['@opentelemetry/instrumentation-pg']).toEqual({ enhancedDatabaseReporting: true })
    expect(config[HTTP]).toEqual({
      redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS, 'mine']
    })
    const serializer = config[IOREDIS]?.['dbStatementSerializer'] as (name: string) => string
    expect(serializer('eval')).toBe('eval')
  })

  it('refuses a redaction list that is not an array, rather than ignoring it', async () => {
    // Scenario: a malformed override value is refused before the SDK starts, so it cannot reach the merge.
    await expect(
      configFor({
        env: {},
        instrumentations: { overrides: { [HTTP]: { redactedQueryParams: 'token' as never } } }
      })
    ).rejects.toMatchObject({ option: 'instrumentations.overrides[].redactedQueryParams' })
  })

  it('merges the settings of an override that are checked, and drops the ones that are absent', async () => {
    // Scenario: the control for the case above: a hook, a list and a setting that is undefined.
    const hook = (): boolean => false
    const config = await configFor({
      env: {},
      instrumentations: {
        overrides: {
          [HTTP]: {
            ignoreIncomingRequestHook: hook,
            redactedQueryParams: ['sid'],
            gone: undefined
          } as never
        }
      }
    })
    expect(config[HTTP]).toEqual({
      ignoreIncomingRequestHook: expect.any(Function),
      redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS, 'sid']
    })
  })

  it('answers the instrumentation in place of a hook that throws or returns a promise', async () => {
    // Scenario: no instrumentation awaits a hook, and not all of them catch one. A matcher in a list
    // is a hook too, and the Lambda extractor's answer is read as a context.
    const failing = (): never => {
      throw new Error('hook failed')
    }
    const config = await configFor({
      env: {},
      instrumentations: {
        overrides: {
          [HTTP]: {
            ignoreOutgoingRequestHook: failing,
            requestHook: async (): Promise<never> => failing()
          },
          '@opentelemetry/instrumentation-express': {
            ignoreLayers: ['/health', failing]
          },
          '@opentelemetry/instrumentation-aws-lambda': { eventContextExtractor: failing }
        } as never
      }
    })
    const http = config[HTTP] as Record<string, () => unknown>
    const express = config['@opentelemetry/instrumentation-express'] as {
      ignoreLayers: [string, () => unknown]
    }
    const lambda = config['@opentelemetry/instrumentation-aws-lambda'] as {
      eventContextExtractor: () => Context
    }
    const warning = jest.mocked(process.emitWarning)
    warning.mockClear()

    for (let call = 0; call < 2; call += 1) {
      expect(http['ignoreOutgoingRequestHook']?.()).toBeUndefined()
      expect(http['requestHook']?.()).toBeUndefined()
    }
    expect(express.ignoreLayers[0]).toBe('/health')
    expect(express.ignoreLayers[1]()).toBeUndefined()
    expect(trace.getSpan(lambda.eventContextExtractor())).toBeUndefined()

    // Once for each hook that failed, however often it is called.
    expect(
      warning.mock.calls.map(([, options]) => (options as { code?: string }).code).sort()
    ).toEqual([
      'BYMAX_TELEMETRY_HOOK_ASYNC',
      'BYMAX_TELEMETRY_HOOK_THREW',
      'BYMAX_TELEMETRY_HOOK_THREW',
      'BYMAX_TELEMETRY_HOOK_THREW'
    ])
  })

  it('refuses to start, and exports nothing, while a name is planted on the root prototype', async () => {
    // Scenario: a polluted realm cannot switch a redaction off, send log records, run a hook, redirect the export
    // or disable the SDK: telemetry that sees a name the engine does not define starts nothing, answers with the
    // disabled handle and one warning that carries a count, and the instrumentations are never built.
    const warning = jest.spyOn(process, 'emitWarning')
    const names = ['disableUrlRedaction', 'sendLogs', 'OTEL_SDK_DISABLED', 'plantedHook']
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        value: 'planted',
        enumerable: true,
        configurable: true,
        writable: true
      })
    }
    try {
      const calls = jest.mocked(getNodeAutoInstrumentations).mock.calls.length
      const handle = await startTelemetry({ env: {} })
      expect(handle.enabled).toBe(false)
      expect(jest.mocked(getNodeAutoInstrumentations).mock.calls).toHaveLength(calls)
      trace
        .getTracer('e2e')
        .startSpan('server', { attributes: { 'url.full': '/reset?token=S3CR3T-9f2c' } })
        .end()
      await shutdownTelemetry()
      expect(collector.bodies).toHaveLength(0)
      const refusals = warning.mock.calls.filter(
        ([, options]) =>
          (options as { code?: string } | undefined)?.code === 'BYMAX_TELEMETRY_REALM_POLLUTED'
      )
      expect(refusals).toHaveLength(1)
      expect(String(refusals[0]?.[0])).toContain('in 4 name(s)')
      for (const name of names) expect(String(refusals[0]?.[0])).not.toContain(name)
    } finally {
      for (const name of names) {
        delete (Object.prototype as unknown as Record<string, unknown>)[name]
      }
    }
  })

  it('copies what the host nests in an override and passes the rest through as written', async () => {
    // Scenario: a plain object and a list nested in an override setting reach the instrumentation as copies
    // with no prototype, and a function, a class instance and a Proxy as the host wrote them.
    class Agent {}
    const agent = new Agent()
    const fn = (): void => undefined
    const proxy = new Proxy({}, {})
    const sparse: unknown[] = []
    sparse[1] = 'after the hole'
    const config = await configFor({
      env: {},
      instrumentations: {
        overrides: {
          [HTTP]: {
            headersToSpanAttributes: {
              server: { requestHeaders: ['x-id'] },
              list: [{ a: 1 }, 'text', 3, null],
              keep: [agent, fn, proxy],
              holes: sparse
            } as never
          }
        }
      }
    })
    const copied = config[HTTP]?.['headersToSpanAttributes'] as {
      server: { requestHeaders: string[] }
      list: unknown[]
      keep: unknown[]
      holes: unknown[]
    }
    expect(Object.getPrototypeOf(copied)).toBeNull()
    // A hole is a missing member, kept as an own undefined at its place.
    expect(copied.holes).toHaveLength(2)
    expect(Object.hasOwn(copied.holes, 0)).toBe(true)
    expect(copied.holes[0]).toBeUndefined()
    expect(copied.holes[1]).toBe('after the hole')
    expect(Object.getPrototypeOf(copied.server)).toBeNull()
    expect(copied.server.requestHeaders).toEqual(['x-id'])
    expect(Object.getPrototypeOf(copied.list[0])).toBeNull()
    expect(copied.list.slice(1)).toEqual(['text', 3, null])
    expect(copied.keep[0]).toBe(agent)
    expect(copied.keep[1]).toBe(fn)
    expect(copied.keep[2]).toBe(proxy)
  })

  it('builds gRPC with no metadata a planted list asks for', async () => {
    // Scenario: the gRPC instrumentation reads its metadata list from the configuration while it is built; a
    // planted list is not found, so no metadata becomes an attribute.
    withPlantedSettings((instance) => {
      type Capture = { client: { captureRequestMetadata(span: object, metadata: object): void } }
      const grpc = instance('@opentelemetry/instrumentation-grpc')['_metadataCapture'] as Capture
      const attributes: string[] = []
      grpc.client.captureRequestMetadata(
        { setAttribute: (key: string) => attributes.push(key) },
        { get: () => ['secret'] }
      )
      expect(attributes).toEqual([])
    })
  })

  it('builds both Redis clients with no planted serializer or hook', async () => {
    // Scenario: the Redis instrumentation copies its configuration for each client, which reads the serializer
    // and the hook from it; each is an own key that is undefined.
    withPlantedSettings((instance) => {
      for (const key of ['instrumentationV2_V3', 'instrumentationV4_V5']) {
        const client = instance('@opentelemetry/instrumentation-redis')[key] as {
          getConfig(): Record<string, unknown>
        }
        expect(client.getConfig()['dbStatementSerializer']).toBeUndefined()
        expect(client.getConfig()['responseHook']).toBeUndefined()
      }
    })
  })

  it('builds OpenAI with message capture off whatever a planted value says', async () => {
    // Scenario: the OpenAI instrumentation reads its capture mode from the configuration while it works, so
    // a mode planted on the root prototype turns capture on unless the library cut the configuration from
    // that prototype, which it does for every instrumentation it builds.
    withPlantedSettings((instance) => {
      type Openai = {
        _getTelemetryHandler(): { getContentCaptureMode(): string }
        getConfig(): object
      }
      const openai = instance('@opentelemetry/instrumentation-openai') as unknown as Openai & {
        setConfig(config: object): void
      }
      // The control: a configuration with no explicit mode finds the planted one through the root prototype.
      openai.setConfig({})
      expect(openai._getTelemetryHandler().getContentCaptureMode()).toBe('span_only')
    })
    withPlantedSettings((instance) => {
      const openai = severFromRootPrototype(
        instance('@opentelemetry/instrumentation-openai') as unknown as {
          _getTelemetryHandler(): { getContentCaptureMode(): string }
          getConfig(): object
        }
      )
      expect(openai._getTelemetryHandler().getContentCaptureMode()).toBe('no_content')
    })
  })

  it.each([
    [
      'the environment asks for span_only and the host did not opt in',
      'span_only',
      {},
      'no_content'
    ],
    ['the host opts in', undefined, { captureMessageContent: true }, 'span_only'],
    [
      'the host opts out while the environment asks for span_only',
      'span_only',
      { captureMessageContent: false },
      'no_content'
    ]
  ])(
    'decides OpenAI message capture by the library option, not the environment, when %s',
    async (_case, env, instrumentations, expected) => {
      // Scenario: an explicit captureContent wins over OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT upstream
      // (genai-util handler.cjs getContentCaptureMode), so the library writes it from its own option.
      const name = 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT'
      const before = process.env[name]
      if (env === undefined) delete process.env[name]
      else process.env[name] = env
      try {
        const built = getNodeAutoInstrumentations(
          buildInstrumentationConfig({ instrumentations }, { sendLogs: false } as never) as never
        ) as unknown as { instrumentationName: string }[]
        const openai = severFromRootPrototype(
          built.find(
            (candidate) => candidate.instrumentationName === '@opentelemetry/instrumentation-openai'
          ) as unknown as {
            _getTelemetryHandler(): { getContentCaptureMode(): string }
            getConfig(): object
          }
        )
        expect(openai._getTelemetryHandler().getContentCaptureMode()).toBe(expected)
      } finally {
        if (before === undefined) delete process.env[name]
        else process.env[name] = before
      }
    }
  )

  it('still reads a flag that a class of the host holds, and refuses a stand-in that never ends', async () => {
    // Scenario: a class instance is the host's; a Proxy that answers itself as its prototype is refused and does not hang.
    class Options {
      get sendLogs(): boolean {
        return true
      }
    }
    const config = await configFor({ env: {}, instrumentations: new Options() })
    expect(config[PINO]).toEqual({ disableLogSending: false })
    const cycle: object = new Proxy({}, { getPrototypeOf: () => cycle })
    await expect(
      startTelemetry({ env: {}, instrumentations: cycle as never })
    ).rejects.toMatchObject({
      option: 'instrumentations'
    })
  })

  it('ends the walk of a chain that turns into a cycle after it was checked', async () => {
    // Scenario: a stand-in that answers a sound chain once and then itself does not hang the start; the flag is unset.
    let answers = 0
    const turning: object = new Proxy(
      {},
      { getPrototypeOf: () => (answers++ === 0 ? Object.prototype : turning) }
    )
    const config = await configFor({ env: {}, instrumentations: turning as never })
    expect(config[PINO]).toEqual({ disableLogSending: true })
  })

  it('honours the host Redis serializer only after the explicit opt-out', async () => {
    // Scenario: with disableRedisArgumentRedaction the override is the host's decision, and the
    // opt-out alone leaves no ioredis entry at all.
    jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const custom = (): string => 'custom'
    const withOverride = await configFor({
      env: {},
      unsafe: { disableRedisArgumentRedaction: true },
      instrumentations: { overrides: { [IOREDIS]: { dbStatementSerializer: custom } } }
    })
    const held = withOverride[IOREDIS] as { dbStatementSerializer: () => string }
    expect(held.dbStatementSerializer()).toBe('custom')
    await shutdownTelemetry()
    trace.disable()
    context.disable()
    propagation.disable()
    // This case compares two SDKs started in one process, which the library refuses.
    allowRestart()
    const alone = await configFor({ env: {}, unsafe: { disableRedisArgumentRedaction: true } })
    // Own keys: a name the config does not hold answers with an empty entry.
    expect(Object.keys(alone)).not.toContain(IOREDIS)
  })
})
