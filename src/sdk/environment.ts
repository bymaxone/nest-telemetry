/**
 * @fileoverview The one place the library reads environment variables.
 * @layer sdk
 *
 * Every other module receives its environment as a parameter. The OTel SDK reads
 * `OTEL_EXPORTER_OTLP_*`, `OTEL_TRACES_SAMPLER*` and `OTEL_RESOURCE_ATTRIBUTES` itself, and the
 * library acts on none of them. It reads the two sampler variables only to say when the SDK will
 * ignore the ratio, and reads them from the process environment because that is where the SDK does,
 * whatever environment the host hands to `startTelemetry`.
 */
import { readOwnOrClass } from './option-kinds'
import { isFiniteNumber, toNumber } from './primordials'

/**
 * Reads one variable of an environment, as the host wrote it: a key that only the root prototype of the
 * realm holds is not a variable, so a polluted `Object.prototype` cannot set one.
 *
 * @param source - The environment.
 * @param name - The variable name.
 * @returns The value, or `undefined` when the environment has no such variable of its own or holds
 * something other than text there: a host `env` object can carry any value, and the process
 * environment never carries one that is not a string.
 */
function read(source: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = readOwnOrClass(source, name, 'env')
  return typeof value === 'string' ? value : undefined
}

/** Batch-span-processor tuning, present only for the variables that hold a usable value. */
export interface BatchSpanProcessorTuning {
  /** Spans held before new ones are dropped (`OTEL_BSP_MAX_QUEUE_SIZE`). */
  maxQueueSize?: number
  /** Milliseconds between two exports (`OTEL_BSP_SCHEDULE_DELAY`). */
  scheduledDelayMillis?: number
  /** Milliseconds an export may run before it times out (`OTEL_BSP_EXPORT_TIMEOUT`). */
  exportTimeoutMillis?: number
  /** Spans sent in one export (`OTEL_BSP_MAX_EXPORT_BATCH_SIZE`). */
  maxExportBatchSize?: number
}

/** The longest delay a timer holds, in milliseconds. Node clamps a longer one to 1 ms. */
const MAX_TIMER_MS = 2_147_483_647

/** The names under which the SDK selects a sampler that needs a ratio. */
const RATIO_SAMPLERS = ['traceidratio', 'parentbased_traceidratio']

/** Every name the SDK selects a sampler by; it compares them exactly and falls back to its default otherwise. */
const SAMPLER_NAMES = [
  'always_on',
  'always_off',
  'parentbased_always_on',
  'parentbased_always_off',
  ...RATIO_SAMPLERS
]

/** A ratio sampler the environment selects, and the argument it gave for the ratio. */
export interface RatioSampler {
  /** `OTEL_TRACES_SAMPLER`, one of the two ratio samplers. */
  readonly name: string
  /** `OTEL_TRACES_SAMPLER_ARG` as written, or `undefined` when it is unset. Empty and blank values are kept. */
  readonly arg: string | undefined
}

/** The environment values the library acts on. */
export interface TelemetryEnvironment {
  /** Whether `OTEL_SDK_DISABLED` is the word `true`, in any letter case and ignoring surrounding whitespace. */
  readonly sdkDisabled: boolean
  /** `OTEL_SERVICE_NAME`, or `undefined` when it is unset or blank. */
  readonly serviceName: string | undefined
  /** Names in `OTEL_METRICS_EXPORTER`. */
  readonly metricsExporters: readonly string[]
  /** Names in `OTEL_LOGS_EXPORTER`. */
  readonly logsExporters: readonly string[]
  /** The `OTEL_BSP_*` values mapped onto the batch span processor. */
  readonly batchSpanProcessor: BatchSpanProcessorTuning
  /** The timer variables ignored because their value is longer than a timer holds. */
  readonly oversizedTimers: readonly string[]
  /** Names in `OTEL_NODE_RESOURCE_DETECTORS`, or `undefined` when it is unset or blank. */
  readonly resourceDetectors: readonly string[] | undefined
  /** Whether `BYMAX_TELEMETRY_REDACT_EXCEPTION_TEXT` is exactly `true` or `1`. */
  readonly redactExceptionText: boolean
  /** Whether that variable holds a value other than `true`, `1`, `false`, `0` or nothing. */
  readonly redactExceptionTextUnknown: boolean
}

/** The values of `BYMAX_TELEMETRY_REDACT_EXCEPTION_TEXT` that turn it on. */
const ON_VALUES = ['true', '1']

/** Its values that leave it off and are not a mistake. */
const OFF_VALUES = ['', 'false', '0']

/**
 * Splits an exporter-list variable the way the SDK does: comma-separated, trimmed, blanks dropped.
 *
 * @param raw - The unparsed variable.
 * @returns The exporter names.
 */
function readExporterList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
}

/**
 * Reads one `OTEL_BSP_*` value: blank, non-numeric, non-positive and infinite values are ignored,
 * so the SDK default applies.
 *
 * @param raw - The unparsed variable.
 * @returns The positive finite number, or `undefined` when the value is unusable.
 */
function readPositiveNumber(raw: string | undefined): number | undefined {
  // `Number` maps an unset or blank value to `NaN` or `0`, so the one guard covers every case.
  const value = toNumber(raw)
  return isFiniteNumber(value) && value > 0 ? value : undefined
}

/**
 * Reads one `OTEL_BSP_*` value that feeds a timer. A value longer than a timer holds is ignored like
 * an unusable one, and its variable is added to `oversized`.
 *
 * @param name - The variable name.
 * @param raw - The unparsed variable.
 * @param oversized - Collects the names of the variables ignored for being too long.
 * @returns The usable number, or `undefined`.
 */
function readTimerMillis(
  name: string,
  raw: string | undefined,
  oversized: string[]
): number | undefined {
  const value = readPositiveNumber(raw)
  if (value !== undefined && value > MAX_TIMER_MS) {
    oversized.push(name)
    return undefined
  }
  return value
}

/**
 * Reads the environment values the library acts on.
 *
 * @param source - The environment to read. Defaults to the process environment.
 * @returns The parsed values.
 */
export function readTelemetryEnvironment(
  source: NodeJS.ProcessEnv = process.env
): TelemetryEnvironment {
  const tuning: BatchSpanProcessorTuning = {}
  const maxQueueSize = readPositiveNumber(read(source, 'OTEL_BSP_MAX_QUEUE_SIZE'))
  if (maxQueueSize !== undefined) tuning.maxQueueSize = maxQueueSize
  const oversizedTimers: string[] = []
  const scheduledDelayMillis = readTimerMillis(
    'OTEL_BSP_SCHEDULE_DELAY',
    read(source, 'OTEL_BSP_SCHEDULE_DELAY'),
    oversizedTimers
  )
  if (scheduledDelayMillis !== undefined) tuning.scheduledDelayMillis = scheduledDelayMillis
  const exportTimeoutMillis = readTimerMillis(
    'OTEL_BSP_EXPORT_TIMEOUT',
    read(source, 'OTEL_BSP_EXPORT_TIMEOUT'),
    oversizedTimers
  )
  if (exportTimeoutMillis !== undefined) tuning.exportTimeoutMillis = exportTimeoutMillis
  const maxExportBatchSize = readPositiveNumber(read(source, 'OTEL_BSP_MAX_EXPORT_BATCH_SIZE'))
  if (maxExportBatchSize !== undefined) tuning.maxExportBatchSize = maxExportBatchSize
  const serviceName = read(source, 'OTEL_SERVICE_NAME')?.trim()
  const detectors = read(source, 'OTEL_NODE_RESOURCE_DETECTORS')
  const toggle = read(source, 'BYMAX_TELEMETRY_REDACT_EXCEPTION_TEXT') ?? ''
  return {
    redactExceptionText: ON_VALUES.includes(toggle),
    redactExceptionTextUnknown: !ON_VALUES.includes(toggle) && !OFF_VALUES.includes(toggle),
    sdkDisabled: read(source, 'OTEL_SDK_DISABLED')?.trim().toLowerCase() === 'true',
    serviceName: serviceName === '' ? undefined : serviceName,
    metricsExporters: readExporterList(read(source, 'OTEL_METRICS_EXPORTER')),
    logsExporters: readExporterList(read(source, 'OTEL_LOGS_EXPORTER')),
    batchSpanProcessor: tuning,
    oversizedTimers,
    resourceDetectors:
      detectors === undefined || detectors.trim() === '' ? undefined : readExporterList(detectors)
  }
}

/**
 * Reads the ratio sampler the SDK will build, from the same environment the SDK reads.
 *
 * @param source - The environment to read. Defaults to the process environment, which is where the SDK
 * reads `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` whatever the host passed to the start.
 * @returns The ratio sampler and the argument it was given, or `undefined` when the sampler is not one.
 */
export function readRatioSampler(
  source: NodeJS.ProcessEnv = process.env
): RatioSampler | undefined {
  const name = read(source, 'OTEL_TRACES_SAMPLER')
  const arg = read(source, 'OTEL_TRACES_SAMPLER_ARG')
  // The SDK compares the name exactly, so a different spelling selects no ratio sampler.
  return name !== undefined && RATIO_SAMPLERS.includes(name) ? { name, arg } : undefined
}

/**
 * Reads the sampler name the SDK will not recognise only because of its letter case or surrounding
 * whitespace.
 *
 * @param source - The environment to read. Defaults to the process environment, where the SDK reads it.
 * @returns The sampler name that was meant, or `undefined` when the name is unset, exact, or not close
 * to any sampler name.
 */
export function readSamplerNearMiss(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = read(source, 'OTEL_TRACES_SAMPLER')
  if (name === undefined || SAMPLER_NAMES.includes(name)) return undefined
  const folded = name.trim().toLowerCase()
  return SAMPLER_NAMES.find((known) => known === folded)
}

/**
 * Reads the exporter names the SDK builds its log pipeline from.
 *
 * @param source - The environment to read. Defaults to the process environment, which is where the SDK
 * reads `OTEL_LOGS_EXPORTER` whatever the host passed to the start.
 * @returns The exporter names, empty when the variable names none.
 */
export function readSdkLogsExporters(source: NodeJS.ProcessEnv = process.env): readonly string[] {
  return readExporterList(read(source, 'OTEL_LOGS_EXPORTER'))
}
