/**
 * @fileoverview Tests how the SDK is assembled from the options and the environment: signals,
 * resource, instrumentation config, the warnings about unsafe options, a missing service name
 * and oversized timers, and the log-sending keys of the installed instrumentations.
 * @layer sdk
 */
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import {
  buildInstrumentationConfig,
  buildResourceAttributes,
  planSignals,
  warnAboutMissingServiceName,
  warnAboutOversizedTimers,
  warnAboutSamplerName,
  warnAboutSamplerRatio,
  warnAboutUnsafeOptions
} from './assembly'
import type { SignalPlan } from './assembly'
import { readRatioSampler, readSamplerNearMiss, readTelemetryEnvironment } from './environment'
import type { RatioSampler, TelemetryEnvironment } from './environment'
import { DEFAULT_REDACTED_QUERY_PARAMS, serializeRedisCommandName } from './redaction'
import { maskStatements } from './statement-masking'
import type { TelemetryOptions, UnsafeOptions } from './types'

const FS = '@opentelemetry/instrumentation-fs'
const HTTP = '@opentelemetry/instrumentation-http'
const IOREDIS = '@opentelemetry/instrumentation-ioredis'
const BUNYAN = '@opentelemetry/instrumentation-bunyan'
const PINO = '@opentelemetry/instrumentation-pino'
const REDIS = '@opentelemetry/instrumentation-redis'
const WINSTON = '@opentelemetry/instrumentation-winston'

/** The parsed environment for a map of raw variables. */
function environment(raw: NodeJS.ProcessEnv = {}): TelemetryEnvironment {
  return readTelemetryEnvironment(raw)
}

/** The ignore hook the HTTP instrumentation was configured with. */
function ignoreHookOf(config: object): (request: object) => unknown {
  const entry = (config as Record<string, Record<string, unknown>>)[HTTP]
  return entry?.['ignoreIncomingRequestHook'] as (request: object) => unknown
}

describe('planSignals', () => {
  it('keeps metrics and logs off when no exporter is named', () => {
    // Scenario: the OTel default for both is otlp, which would send them a second time; with
    // nothing named, the SDK is told to register neither.
    expect(planSignals(environment())).toEqual({
      overrides: { metricReaders: [], logRecordProcessors: [] },
      sendLogs: false
    })
  })

  it('leaves metrics to the SDK when OTEL_METRICS_EXPORTER names an exporter', () => {
    // Scenario: the operator asked for metrics, so no override is emitted for them.
    const plan = planSignals(environment({ OTEL_METRICS_EXPORTER: 'otlp' }))
    expect(plan.overrides).toEqual({ logRecordProcessors: [] })
  })

  it.each(['otlp', 'console'])('forwards pino logs when OTEL_LOGS_EXPORTER is %s', (name) => {
    // Scenario: only an exporter that actually exports logs makes log forwarding worth it.
    const plan = planSignals(environment({ OTEL_LOGS_EXPORTER: name }))
    expect(plan).toEqual({ overrides: { metricReaders: [] }, sendLogs: true })
  })

  it.each(['none', 'otlp,none', 'zipkin'])('does not forward pino logs for %s', (value) => {
    // Scenario: "none" anywhere, or a name that exports no logs, leaves pino's records with
    // nowhere to go.
    expect(planSignals(environment({ OTEL_LOGS_EXPORTER: value })).sendLogs).toBe(false)
  })
})

describe('buildResourceAttributes', () => {
  it('falls back to the specification default when nothing names a service', () => {
    // Scenario: the SDK applies no default name of its own, so the library applies the one the
    // OpenTelemetry specification defines.
    expect(buildResourceAttributes({}, environment())).toEqual({
      'service.name': 'unknown_service:node'
    })
  })

  it('uses the host name and version', () => {
    // Scenario: the host passes its identity.
    expect(
      buildResourceAttributes({ serviceName: 'api', serviceVersion: '1.2.3' }, environment())
    ).toEqual({ 'service.name': 'api', 'service.version': '1.2.3' })
  })

  it('lets OTEL_SERVICE_NAME override the host name', () => {
    // Scenario: the operator's standard override wins over what the code passed.
    expect(
      buildResourceAttributes({ serviceName: 'api' }, environment({ OTEL_SERVICE_NAME: 'billing' }))
    ).toEqual({ 'service.name': 'billing' })
  })

  it('treats blank names and versions as absent', () => {
    // Scenario: an empty string must not undercut a real name or produce an empty attribute.
    expect(
      buildResourceAttributes(
        { serviceName: '', serviceVersion: '' },
        environment({ OTEL_SERVICE_NAME: 'billing' })
      )
    ).toEqual({ 'service.name': 'billing' })
    expect(buildResourceAttributes({ serviceName: '' }, environment())).toEqual({
      'service.name': 'unknown_service:node'
    })
    expect(
      buildResourceAttributes({ serviceName: '  ', serviceVersion: '  ' }, environment())
    ).toEqual({ 'service.name': 'unknown_service:node' })
  })
})

describe('buildInstrumentationConfig', () => {
  // Built in beforeAll, not in the describe body: a throw here then fails the cases instead of
  // failing the file before any case runs.
  let noLogs: SignalPlan
  let logs: SignalPlan
  beforeAll(() => {
    noLogs = planSignals(environment())
    logs = planSignals(environment({ OTEL_LOGS_EXPORTER: 'otlp' }))
  })

  it('applies the safe defaults', () => {
    // Scenario: a host that passes nothing gets fs tracing off, redaction on, no log forwarding.
    expect(buildInstrumentationConfig({}, noLogs)).toEqual({
      [BUNYAN]: { disableLogSending: true },
      [FS]: { enabled: false },
      // The settings an instrumentation reads while it is built are own keys that are undefined.
      '@opentelemetry/instrumentation-aws-lambda': { lambdaHandler: undefined },
      '@opentelemetry/instrumentation-grpc': { metadataToSpanAttributes: undefined },
      '@opentelemetry/instrumentation-socket.io': {
        emitIgnoreEventList: undefined,
        onIgnoreEventList: undefined
      },
      [HTTP]: {
        headersToSpanAttributes: undefined,
        redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS]
      },
      [IOREDIS]: { dbStatementSerializer: serializeRedisCommandName },
      '@opentelemetry/instrumentation-mysql2': maskStatements(undefined),
      '@opentelemetry/instrumentation-openai': { captureContent: 'no_content' },
      [PINO]: { disableLogSending: true },
      [REDIS]: {
        dbStatementSerializer: serializeRedisCommandName,
        requireParentSpan: undefined,
        responseHook: undefined
      },
      [WINSTON]: { disableLogSending: true }
    })
  })

  it("gives an instrumentation that reads nothing while it is built no key of its own beyond the library's", () => {
    // Scenario: the entries of the logging instrumentations hold exactly the setting the library gives them.
    const config = buildInstrumentationConfig({}, noLogs)
    expect(Object.keys(config[PINO] as object)).toEqual(['disableLogSending'])
    expect(Object.keys(config[FS] as object)).toEqual(['enabled'])
  })

  it('turns file-system instrumentation on when the host asks', () => {
    // Scenario: fs tracing is the host's call.
    expect(buildInstrumentationConfig({ instrumentations: { fs: true } }, noLogs)[FS]).toEqual({
      enabled: true
    })
  })

  it('adds the host query parameters to the defaults', () => {
    // Scenario: a derived backend invents a secret parameter name.
    const config = buildInstrumentationConfig({ extraRedactedQueryParams: ['session'] }, noLogs)
    expect(config[HTTP]).toEqual({
      redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS, 'session']
    })
  })

  it('passes the host predicate to the HTTP instrumentation', () => {
    // Scenario: probe paths are the host's policy, handed over as a predicate.
    const predicate = jest.fn(() => true)
    const config = buildInstrumentationConfig({ ignoreIncomingRequest: predicate }, noLogs)
    expect(config[HTTP]).toEqual({
      redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS],
      ignoreIncomingRequestHook: expect.any(Function)
    })
    expect(ignoreHookOf(config)({ url: '/health' })).toBe(true)
    expect(predicate).toHaveBeenCalledWith({ url: '/health' })
  })

  it('does not let an asynchronous predicate ignore a request', () => {
    // Scenario: a promise is truthy, so it must not reach the instrumentation.
    jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const predicate = (async () => true) as unknown as () => boolean
    const config = buildInstrumentationConfig({ ignoreIncomingRequest: predicate }, noLogs)
    expect(ignoreHookOf(config)({ url: '/health' })).toBe(false)
  })

  it('forwards pino logs when the environment exports logs and the host is silent', () => {
    // Scenario: the default follows the signal plan.
    expect(buildInstrumentationConfig({}, logs)[PINO]).toEqual({ disableLogSending: false })
  })

  it.each([BUNYAN, PINO, WINSTON])(
    'sends the records of %s only when the logs pipeline is on',
    (name) => {
      // Scenario: sendLogs is one option for every logging library the SDK instruments, so a host
      // that sets it to false keeps winston and bunyan records off OTLP as well as pino's.
      const keyOf = (options: TelemetryOptions, plan: SignalPlan): unknown =>
        (buildInstrumentationConfig(options, plan) as Record<string, unknown>)[name]
      expect(keyOf({}, logs)).toEqual({ disableLogSending: false })
      expect(keyOf({}, noLogs)).toEqual({ disableLogSending: true })
      expect(keyOf({ instrumentations: { sendLogs: false } }, logs)).toEqual({
        disableLogSending: true
      })
      expect(keyOf({ instrumentations: { sendLogs: true } }, noLogs)).toEqual({
        disableLogSending: false
      })
    }
  )

  it('lets a host override replace the log-sending key of one library', () => {
    // Scenario: the per-instrumentation override still has the last word for its own library.
    const config = buildInstrumentationConfig(
      {
        instrumentations: {
          sendLogs: false,
          overrides: { [WINSTON]: { disableLogSending: false } }
        }
      },
      logs
    )
    expect(config[WINSTON]).toEqual({ disableLogSending: false })
    expect(config[BUNYAN]).toEqual({ disableLogSending: true })
  })

  it('lets the host switch pino log forwarding off or on regardless of the environment', () => {
    // Scenario: the explicit option beats the environment-derived default in both directions.
    expect(
      buildInstrumentationConfig({ instrumentations: { sendLogs: false } }, logs)[PINO]
    ).toEqual({
      disableLogSending: true
    })
    expect(
      buildInstrumentationConfig({ instrumentations: { sendLogs: true } }, noLogs)[PINO]
    ).toEqual({
      disableLogSending: false
    })
  })

  it('keeps the outgoing-URL parameter redaction when the span-end redaction is opted out', () => {
    // Scenario: disableUrlRedaction switches off the span-end redaction only; the parameter list
    // for outgoing request URLs stays on, and the predicate still applies.
    const predicate = jest.fn(() => false)
    const config = buildInstrumentationConfig(
      { unsafe: { disableUrlRedaction: true }, ignoreIncomingRequest: predicate },
      noLogs
    )
    expect(config[HTTP]).toEqual({
      redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS],
      ignoreIncomingRequestHook: expect.any(Function)
    })
    expect(ignoreHookOf(config)({})).toBe(false)
    expect(predicate).toHaveBeenCalledWith({})
  })

  it('drops the Redis serializer only when the host opts out explicitly', () => {
    // Scenario: with disableRedisArgumentRedaction no entry is emitted for either Redis client.
    const config = buildInstrumentationConfig(
      { unsafe: { disableRedisArgumentRedaction: true } },
      noLogs
    )
    // Own keys: every other name answers with an empty entry with no prototype.
    expect(Object.keys(config)).not.toContain(IOREDIS)
    expect(config[REDIS]?.['dbStatementSerializer']).toBeUndefined()
  })

  describe('host overrides', () => {
    it('merges an override of another instrumentation through untouched', () => {
      // Scenario: the host configures an instrumentation the library has no opinion on.
      const config = buildInstrumentationConfig(
        {
          instrumentations: {
            overrides: { '@opentelemetry/instrumentation-pg': { enhancedDatabaseReporting: true } }
          }
        },
        noLogs
      )
      expect(config['@opentelemetry/instrumentation-pg']).toEqual({
        enhancedDatabaseReporting: true
      })
    })

    it('merges an override of an instrumentation the library configures', () => {
      // Scenario: the host adds a setting to the HTTP instrumentation; the library's settings stay.
      const config = buildInstrumentationConfig(
        { instrumentations: { overrides: { [HTTP]: { requireParentforIncomingSpans: true } } } },
        noLogs
      )
      expect(config[HTTP]).toEqual({
        redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS],
        requireParentforIncomingSpans: true
      })
    })

    it('lets the host decide the policy settings the library only defaults', () => {
      // Scenario: fs and pino forwarding are policy, so an explicit override beats the default.
      const config = buildInstrumentationConfig(
        {
          instrumentations: {
            overrides: { [FS]: { enabled: true }, [PINO]: { disableLogSending: false } }
          }
        },
        noLogs
      )
      expect(config[FS]).toEqual({ enabled: true })
      expect(config[PINO]).toEqual({ disableLogSending: false })
    })

    it('keeps the default query parameters when an override supplies its own list', () => {
      // Scenario: supplying redactedQueryParams replaces the instrumentation's list, so the
      // library re-applies its own on top; a host can add names but not drop the defaults.
      const config = buildInstrumentationConfig(
        { instrumentations: { overrides: { [HTTP]: { redactedQueryParams: ['mine', 'token'] } } } },
        noLogs
      )
      expect(config[HTTP]).toEqual({
        redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS, 'mine']
      })
    })

    it.each([IOREDIS, REDIS] as const)(
      'does not let an override replace the serializer of %s',
      (name) => {
        // Scenario: a host override cannot silently put Redis arguments back into spans, whichever
        // client the application uses.
        const config = buildInstrumentationConfig(
          {
            instrumentations: { overrides: { [name]: { dbStatementSerializer: () => 'leaked' } } }
          },
          noLogs
        )
        expect(config[name]).toEqual({ dbStatementSerializer: serializeRedisCommandName })
      }
    )

    it('keeps another setting of a Redis client override next to the library serializer', () => {
      // Scenario: the override is merged, not replaced: only the serializer is the library's.
      const config = buildInstrumentationConfig(
        { instrumentations: { overrides: { [REDIS]: { requireParentSpan: true } } } },
        noLogs
      )
      expect(config[REDIS]).toEqual({
        requireParentSpan: true,
        dbStatementSerializer: serializeRedisCommandName
      })
    })

    it('uses an override predicate unless the option names one', () => {
      // Scenario: the host may pass the predicate through either door; the dedicated option wins.
      const viaOverride = (): boolean => true
      const viaOption = (): boolean => false
      const overrides = { [HTTP]: { ignoreIncomingRequestHook: viaOverride } }
      const alone = buildInstrumentationConfig({ instrumentations: { overrides } }, noLogs)
      expect(ignoreHookOf(alone)({})).toBe(true)
      const both = buildInstrumentationConfig(
        { instrumentations: { overrides }, ignoreIncomingRequest: viaOption },
        noLogs
      )
      expect(ignoreHookOf(both)({})).toBe(false)
    })

    it.each([IOREDIS, REDIS] as const)(
      'honours the host serializer of %s once the Redis redaction is opted out',
      (name) => {
        // Scenario: with the explicit opt-out, the override is the host's decision.
        const serializer = (): string => 'custom'
        const config = buildInstrumentationConfig(
          {
            unsafe: { disableRedisArgumentRedaction: true },
            instrumentations: { overrides: { [name]: { dbStatementSerializer: serializer } } }
          },
          noLogs
        )
        const held = config[name] as { dbStatementSerializer: () => string }
        expect(held.dbStatementSerializer()).toBe('custom')
      }
    )

    it('keeps the library lists when the override holds the redaction list and the host adds more', () => {
      // Scenario: the override list and the extra option are both added to the defaults, once each.
      const config = buildInstrumentationConfig(
        {
          extraRedactedQueryParams: ['extra', 'mine'],
          instrumentations: { overrides: { [HTTP]: { redactedQueryParams: ['mine'] } } }
        },
        noLogs
      )
      expect(config[HTTP]).toEqual({
        redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS, 'mine', 'extra']
      })
    })

    it('ignores an override entry that is explicitly undefined', () => {
      // Scenario: a host spreads an optional config into the map and one entry is undefined; an
      // entry for an instrumentation the library does not configure must not appear as an empty
      // configuration.
      const config = buildInstrumentationConfig(
        {
          instrumentations: {
            overrides: { [HTTP]: undefined, '@opentelemetry/instrumentation-mysql': undefined }
          }
        },
        noLogs
      )
      expect(config[HTTP]).toEqual({ redactedQueryParams: [...DEFAULT_REDACTED_QUERY_PARAMS] })
      expect(Object.keys(config)).not.toContain('@opentelemetry/instrumentation-mysql')
    })

    it('refuses a host list that is not an array, rather than ignoring it', () => {
      // Scenario: a malformed override value for the list is refused at the copy of the options, so
      // the merge never sees it and the library's names cannot be lost to it.
      expect(() =>
        buildInstrumentationConfig(
          {
            instrumentations: { overrides: { [HTTP]: { redactedQueryParams: 'token' as never } } }
          },
          noLogs
        )
      ).toThrow(
        expect.objectContaining({ option: 'instrumentations.overrides[].redactedQueryParams' })
      )
    })
  })
})

describe('warnAboutUnsafeOptions', () => {
  let emitWarning: jest.SpyInstance

  beforeEach(() => {
    emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  })

  const options = (unsafe: UnsafeOptions): TelemetryOptions => ({ unsafe })

  it('stays silent when no redaction is turned off', () => {
    // Scenario: the default configuration has nothing to warn about.
    warnAboutUnsafeOptions({})
    warnAboutUnsafeOptions(options({}))
    expect(emitWarning).not.toHaveBeenCalled()
  })

  it('warns once, with the library code, when URL redaction is off', () => {
    // Scenario: turning a redaction off is loud, and carries a code an operator can filter on.
    warnAboutUnsafeOptions(options({ disableUrlRedaction: true }))
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'URL redaction is disabled: url.query, url.fragment, url.full, http.url, http.target, url.path and url.original are exported as recorded.',
      { type: 'SecurityWarning', code: 'BYMAX_TELEMETRY_UNSAFE_REDACTION_DISABLED', detail: '' }
    )
  })

  it('warns once, with the library code, when the host id is exported', () => {
    // Scenario: keeping host.id, the machine identifier, in the resource is loud, like the others.
    warnAboutUnsafeOptions(options({ exportHostId: true }))
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'Host id redaction is disabled: host.id, the machine identifier, is exported in the resource, and it identifies the machine to every collector and backend.',
      { type: 'SecurityWarning', code: 'BYMAX_TELEMETRY_UNSAFE_REDACTION_DISABLED', detail: '' }
    )
  })

  it('warns once, with the library code, when Redis argument redaction is off', () => {
    // Scenario: the second flag has its own message.
    warnAboutUnsafeOptions(options({ disableRedisArgumentRedaction: true }))
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'Redis argument redaction is disabled: command arguments, EVAL and EVALSHA payloads included, are exported in db.query.text and db.statement.',
      { type: 'SecurityWarning', code: 'BYMAX_TELEMETRY_UNSAFE_REDACTION_DISABLED', detail: '' }
    )
  })

  it('warns once, with the library code, when the process command line is exported', () => {
    // Scenario: keeping process.command_args in the resource is loud, like the other opt-outs.
    warnAboutUnsafeOptions(options({ exportProcessCommandArgs: true }))
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'Process command-line redaction is disabled: process.command_args, process.command_line and process.command are exported in the resource, and command-line arguments can carry secrets.',
      { type: 'SecurityWarning', code: 'BYMAX_TELEMETRY_UNSAFE_REDACTION_DISABLED', detail: '' }
    )
  })

  it('warns for each flag when all are set', () => {
    // Scenario: three opt-outs, three warnings.
    warnAboutUnsafeOptions(
      options({
        disableUrlRedaction: true,
        disableRedisArgumentRedaction: true,
        exportProcessCommandArgs: true
      })
    )
    expect(emitWarning).toHaveBeenCalledTimes(3)
  })
})

describe('warnAboutMissingServiceName', () => {
  let emitWarning: jest.SpyInstance

  beforeEach(() => {
    emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  })

  it('warns once, with the library code, when no service name is set', () => {
    // Scenario: every span would be exported as unknown_service:node, which groups unrelated
    // services under one name; the host is told how to fix it, and the start is not refused.
    warnAboutMissingServiceName({}, environment())
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'No service name is set, so spans are exported as unknown_service:node. Set OTEL_SERVICE_NAME or the serviceName option.',
      { type: 'Warning', code: 'BYMAX_TELEMETRY_SERVICE_NAME_MISSING', detail: '' }
    )
  })

  it.each([
    ['the serviceName option', { serviceName: 'api' }, {}],
    ['OTEL_SERVICE_NAME', {}, { OTEL_SERVICE_NAME: 'api' }],
    ['both', { serviceName: 'api' }, { OTEL_SERVICE_NAME: 'billing' }]
  ] satisfies [string, TelemetryOptions, NodeJS.ProcessEnv][])(
    'stays silent when the name comes from %s',
    (_source, options, raw) => {
      // Scenario: a name from either source means the specification default is not used.
      warnAboutMissingServiceName(options, environment(raw))
      expect(emitWarning).not.toHaveBeenCalled()
    }
  )

  it.each([{ serviceName: '' }, { serviceName: '   ' }])(
    'warns when the host name is blank: %p',
    (options) => {
      // Scenario: a blank name counts as absent, exactly as it does for the resource.
      warnAboutMissingServiceName(options, environment({ OTEL_SERVICE_NAME: '  ' }))
      expect(emitWarning).toHaveBeenCalledTimes(1)
    }
  )
})

describe('warnAboutSamplerName', () => {
  let emitWarning: jest.SpyInstance

  beforeEach(() => {
    emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  })

  it.each([
    ['TraceIdRatio', 'traceidratio'],
    [' traceidratio ', 'traceidratio'],
    ['ALWAYS_OFF', 'always_off'],
    ['Always_On', 'always_on'],
    ['ParentBased_TraceIdRatio\n', 'parentbased_traceidratio'],
    ['\tparentbased_always_off', 'parentbased_always_off'],
    ['PARENTBASED_ALWAYS_ON', 'parentbased_always_on']
  ])('warns once, naming %p as the sampler %p that was meant', (value, meant) => {
    // Scenario: the SDK compares the name exactly, so each of these is an unknown name that it
    // replaces with its default and samples every trace, with a note only on the diagnostic channel.
    warnAboutSamplerName(readSamplerNearMiss({ OTEL_TRACES_SAMPLER: value }))
    expect(emitWarning).toHaveBeenCalledTimes(1)
    const [text, options] = emitWarning.mock.calls[0] as [string, { code: string }]
    expect(options.code).toBe('BYMAX_TELEMETRY_SAMPLER_NAME_UNKNOWN')
    expect(text).toContain('OTEL_TRACES_SAMPLER')
    expect(text).toContain(`Write it as "${meant}"`)
    expect(text).toContain('samples every trace')
  })

  it('does not repeat the value it was given, only the name that was meant', () => {
    // Scenario: the value is the operator's, so a control character in it cannot reach the log.
    warnAboutSamplerName(readSamplerNearMiss({ OTEL_TRACES_SAMPLER: 'TraceIdRatio\n' }))
    const text = String(emitWarning.mock.calls[0]?.[0])
    expect(text).not.toContain('TraceIdRatio')
    expect(text).not.toContain('\n')
  })

  it.each([
    undefined,
    'always_on',
    'traceidratio',
    'parentbased_traceidratio',
    'jaeger_remote',
    'on',
    ''
  ])('stays silent for %p', (value) => {
    // Scenario: an exact name, an unset or empty variable, and a name that is not close to a known
    // one are not a case or whitespace slip, so there is nothing to say.
    warnAboutSamplerName(readSamplerNearMiss({ OTEL_TRACES_SAMPLER: value }))
    expect(emitWarning).not.toHaveBeenCalled()
  })
})

describe('warnAboutSamplerRatio', () => {
  let emitWarning: jest.SpyInstance

  beforeEach(() => {
    emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  })

  const ratio = (name: string, arg: string | undefined): RatioSampler | undefined =>
    readRatioSampler({ OTEL_TRACES_SAMPLER: name, OTEL_TRACES_SAMPLER_ARG: arg })

  it.each([
    ['1.5', 'is above 1'],
    ['3', 'is above 1'],
    ['-1', 'is below 0'],
    ['-0.0001', 'is below 0'],
    ['NaN', 'is not a number'],
    ['Infinity', 'is infinite'],
    ['-Infinity', 'is infinite'],
    ['10%', 'is not a number'],
    ['abc', 'is not a number'],
    [undefined, 'is not set']
  ])('warns for a ratio sampler whose argument is %p (%s)', (arg, _reason) => {
    // Scenario: the SDK falls back to a ratio of 1 for each of these and logs it only to the
    // diagnostic channel, so every trace is sampled without a word.
    warnAboutSamplerRatio(ratio('traceidratio', arg))
    expect(emitWarning).toHaveBeenCalledTimes(1)
    const [text, options] = emitWarning.mock.calls[0] as [string, { code: string }]
    expect(options.code).toBe('BYMAX_TELEMETRY_SAMPLER_ARG_INVALID')
    expect(text).toContain('OTEL_TRACES_SAMPLER_ARG')
    expect(text).toContain('traceidratio')
    expect(text).toContain('every trace')
  })

  it.each(['', '   ', '\t\n'])(
    'says a blank argument %p is blank and not that it is unset',
    (arg) => {
      // Scenario: a variable that is present but empty or only whitespace, as a template leaves it, is
      // there, so telling the operator it is "not set" sends them looking for a variable that exists.
      warnAboutSamplerRatio(ratio('parentbased_traceidratio', arg))
      expect(emitWarning).toHaveBeenCalledTimes(1)
      const text = String(emitWarning.mock.calls[0]?.[0])
      expect(text).toContain('OTEL_TRACES_SAMPLER_ARG is blank')
      expect(text).not.toContain('not set')
    }
  )

  it('says an unset argument is not set', () => {
    // Scenario: the control for the blank case above: with the variable absent the text differs.
    warnAboutSamplerRatio(ratio('traceidratio', undefined))
    const text = String(emitWarning.mock.calls[0]?.[0])
    expect(text).toContain('OTEL_TRACES_SAMPLER_ARG is not set')
    expect(text).not.toContain('blank')
  })

  it.each(['0', '1', '0.5', '0.01', '1e-1', '0x1', ' 0.5 ', '.5', '-0'])(
    'stays silent for the usable argument %p',
    (arg) => {
      // Scenario: a number from 0 to 1 inclusive, in any form `Number` reads, is the SDK's ratio.
      warnAboutSamplerRatio(ratio('traceidratio', arg))
      warnAboutSamplerRatio(ratio('parentbased_traceidratio', arg))
      expect(emitWarning).not.toHaveBeenCalled()
    }
  )

  it.each([
    undefined,
    'always_on',
    'always_off',
    'parentbased_always_on',
    'parentbased_always_off'
  ])('stays silent whatever the argument when the sampler is %p', (name) => {
    // Scenario: only a ratio sampler reads the argument, so a bad one beside another sampler is
    // not this check's business.
    warnAboutSamplerRatio(ratio(name as string, '1.5'))
    expect(emitWarning).not.toHaveBeenCalled()
  })

  it('echoes the value so the operator sees which one was read, and no more than 40 characters of it', () => {
    // Scenario: the value is operator configuration, so it may be shown; a very long one is cut, and
    // control characters are escaped by the quoting.
    warnAboutSamplerRatio(ratio('traceidratio', '10%'))
    expect(String(emitWarning.mock.calls[0]?.[0])).toContain('"10%"')
    emitWarning.mockClear()
    warnAboutSamplerRatio(ratio('traceidratio', '1\n5%'))
    const escaped = String(emitWarning.mock.calls[0]?.[0])
    expect(escaped).toContain('"1\\n5%"')
    expect(escaped).not.toContain('\n')
    emitWarning.mockClear()
    warnAboutSamplerRatio(ratio('traceidratio', 'x'.repeat(100) + '\nINJECTED'))
    const text = String(emitWarning.mock.calls[0]?.[0])
    expect(text).toContain('x'.repeat(40))
    expect(text).not.toContain('x'.repeat(41))
    expect(text).not.toContain('INJECTED')
  })

  it.each([
    ['the delete control', 0x7f],
    ['a C1 control, next line', 0x85],
    ['the line separator', 0x2028],
    ['the paragraph separator', 0x2029],
    ['a zero-width space', 0x200b],
    ['a right-to-left mark', 0x200f],
    ['the word joiner', 0x2060],
    ['the byte order mark', 0xfeff],
    ['a left-to-right embedding', 0x202a],
    ['a right-to-left override', 0x202e],
    ['a left-to-right isolate', 0x2066],
    ['a pop directional isolate', 0x2069],
    ['the soft hyphen', 0xad],
    ['the arabic letter mark', 0x61c],
    ['the function application operator', 0x2061],
    ['the invisible plus', 0x2064],
    ['the inhibit symmetric swapping mark', 0x206a],
    ['the nominal digit shapes mark', 0x206f],
    ['a language tag character, beyond the first plane', 0xe0001],
    ['a musical begin beam, beyond the first plane', 0x1d173]
  ])('writes %s in the value as an escape, never as the character', (_what, code) => {
    // Scenario: `JSON.stringify` leaves these characters as they are, so an operator's value could
    // reorder, hide or break the warning line; each must reach the log as its \\uXXXX escape.
    const char = String.fromCodePoint(code)
    warnAboutSamplerRatio(ratio('traceidratio', `1${char}5%`))
    const text = String(emitWarning.mock.calls[0]?.[0])
    const hex = code.toString(16)
    const escape = hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`
    expect(text).not.toContain(char)
    expect(text).toContain(`"1${escape}5%"`)
  })

  it.each([
    ['a lone high surrogate in the value', `1${String.fromCharCode(0xd800)}5%`, '\\ud800'],
    [
      'an emoji that the cut of 40 characters splits in half',
      `${'a'.repeat(39)}\u{1f600}`,
      '\\ud83d'
    ]
  ])('writes %s as an escape, never as a lone surrogate', (_what, arg, escape) => {
    // Scenario: a lone surrogate is not valid text and would be replaced in the log line, or break
    // the line in a consumer that decodes strictly; `JSON.stringify` writes it as an escape, and the
    // category class after it must keep it that way.
    warnAboutSamplerRatio(ratio('traceidratio', arg))
    const text = String(emitWarning.mock.calls[0]?.[0])
    expect(text).toContain(escape)
    expect(/[\ud800-\udfff]/.test(text)).toBe(false)
  })

  it('keeps a character it must escape out of the 40 that are shown, never splitting its escape', () => {
    // Scenario: the cut is made before the escape, so a value of 39 letters and a format character
    // shows the whole escape, and a 41st character is not shown.
    warnAboutSamplerRatio(ratio('traceidratio', `${'a'.repeat(39)}\u202e${'b'.repeat(10)}`))
    const text = String(emitWarning.mock.calls[0]?.[0])
    expect(text).toContain(`"${'a'.repeat(39)}\\u202e"`)
    expect(text).not.toContain('bbb')
  })

  it('leaves ordinary text, accents included, as it was written', () => {
    // Scenario: only the listed characters are escaped; a value in another script is still readable.
    warnAboutSamplerRatio(ratio('traceidratio', 'dez por cento: 10 %, café'))
    expect(String(emitWarning.mock.calls[0]?.[0])).toContain('"dez por cento: 10 %, café"')
  })
})

describe('warnAboutOversizedTimers', () => {
  let emitWarning: jest.SpyInstance

  beforeEach(() => {
    emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  })

  it('stays silent when no timer value is too long', () => {
    // Scenario: the default configuration, and a configuration inside the ceiling, say nothing.
    warnAboutOversizedTimers(environment())
    warnAboutOversizedTimers(environment({ OTEL_BSP_SCHEDULE_DELAY: '2147483647' }))
    expect(emitWarning).not.toHaveBeenCalled()
  })

  it('warns once per ignored variable, naming it and the ceiling', () => {
    // Scenario: an ignored timer variable is reported, so the operator learns why the default applies.
    warnAboutOversizedTimers(
      environment({ OTEL_BSP_SCHEDULE_DELAY: '3000000000', OTEL_BSP_EXPORT_TIMEOUT: '3000000000' })
    )
    expect(emitWarning).toHaveBeenCalledTimes(2)
    expect(emitWarning).toHaveBeenCalledWith(
      'OTEL_BSP_SCHEDULE_DELAY is above 2147483647 ms, which a timer cannot hold, so the default applies. Set a value up to 2147483647.',
      { type: 'Warning', code: 'BYMAX_TELEMETRY_BSP_VALUE_IGNORED', detail: '' }
    )
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('OTEL_BSP_EXPORT_TIMEOUT is above 2147483647 ms'),
      { type: 'Warning', code: 'BYMAX_TELEMETRY_BSP_VALUE_IGNORED', detail: '' }
    )
  })
})

describe('the log-sending keys of the installed instrumentations', () => {
  it.each([BUNYAN, PINO, WINSTON])('%s reads disableLogSending', (name) => {
    // Scenario: OpenTelemetry renames the key in a later release, or a library moves; a copied
    // name would never notice, so the installed package is read and must still know the key.
    const fromBundle = createRequire(require.resolve('@opentelemetry/auto-instrumentations-node'))
    const dist = dirname(fromBundle.resolve(name))
    const source = readdirSync(dist)
      .filter((file) => file.endsWith('.cjs') && !file.endsWith('.d.cts'))
      .map((file) => readFileSync(join(dist, file), 'utf8'))
      .join('\n')
    expect(source).toContain('disableLogSending')
  })
})
