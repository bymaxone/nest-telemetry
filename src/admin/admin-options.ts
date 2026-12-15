/**
 * @fileoverview Options of the trace query surface: defaults, hard ceilings and validation.
 * @layer admin
 *
 * Every rule here is a registration invariant: a misconfigured surface fails to start rather than
 * answering with a bound nobody chose. A refusal names the option and never its value, so a secret
 * or an address cannot reach a log through it.
 */
import {
  entries,
  freeze,
  fromEntries,
  getOwnPropertyDescriptors,
  getPrototypeOf,
  hasOwn,
  isInteger,
  isProxy,
  ownKeys,
  rootPrototype
} from '../sdk/primordials'
import { isIntegerValue } from './number-guards'
import { NativeTypeError, NativeURL } from './primordials'

/**
 * The platform `fetch` as this surface calls it: a constant URL, headers, an abort signal and a
 * refusal of redirects.
 */
export type AdminFetch = (
  url: string,
  init: {
    readonly headers: Readonly<Record<string, string>>
    readonly signal: AbortSignal
    readonly redirect: 'error'
  }
) => Promise<Response>

/** What a host passes to register the surface. Every field is optional. */
export interface BymaxTelemetryAdminModuleOptions {
  /** Base address of the trace store (http or https, no credentials, query or fragment). */
  readonly storeUrl?: string
  /** Value of the `Authorization` header sent to the store; never logged, errored or returned. */
  readonly authorization?: string
  /** Resource-attribute equalities that scope every read; the host's tenant boundary. */
  readonly selector?: Readonly<Record<string, string>>
  /** How long the store keeps traces, in hours; reported by `describeConfig` only. */
  readonly retentionHours?: number
  /** Widest `to - from` a search may ask for, in milliseconds. */
  readonly maxWindowMs?: number
  /** Most traces a search may ask for. */
  readonly maxLimit?: number
  /** Most spans one trace read returns. */
  readonly maxSpans?: number
  /** Most attributes kept on one span. */
  readonly maxAttributes?: number
  /** Most characters kept of one attribute value. */
  readonly maxAttributeValueChars?: number
  /** Most events kept on one span. */
  readonly maxEvents?: number
  /** Time one store request may take, in milliseconds. */
  readonly timeoutMs?: number
  /** Most bytes read from one store response. */
  readonly maxResponseBytes?: number
  /** Keep exception stack traces on span events; off by default. */
  readonly includeExceptionStacks?: boolean
  /** Replacement for the platform `fetch`. */
  readonly fetch?: AdminFetch
  /** Register the module globally; false by default. */
  readonly isGlobal?: boolean
}

/** The numeric options, which share one validation. */
export type NumericAdminOption =
  | 'maxWindowMs'
  | 'maxLimit'
  | 'maxSpans'
  | 'maxAttributes'
  | 'maxAttributeValueChars'
  | 'maxEvents'
  | 'timeoutMs'
  | 'maxResponseBytes'

/** Values used when an option is not given. */
export const ADMIN_DEFAULTS: Readonly<Record<NumericAdminOption, number>> = freeze({
  maxWindowMs: 6 * 3_600_000,
  maxLimit: 100,
  maxSpans: 2000,
  maxAttributes: 64,
  maxAttributeValueChars: 256,
  maxEvents: 32,
  timeoutMs: 10_000,
  maxResponseBytes: 4 * 1024 * 1024
})

/** The largest value each numeric option accepts; a host cannot raise a bound past it. */
export const ADMIN_CEILINGS: Readonly<Record<NumericAdminOption, number>> = freeze({
  maxWindowMs: 7 * 24 * 3_600_000,
  maxLimit: 200,
  maxSpans: 10_000,
  maxAttributes: 256,
  maxAttributeValueChars: 4096,
  maxEvents: 128,
  timeoutMs: 60_000,
  maxResponseBytes: 32 * 1024 * 1024
})

/** The options after defaults are merged and validated. */
export interface ResolvedAdminOptions {
  readonly storeUrl: string | undefined
  readonly authorization: string | undefined
  readonly selector: Readonly<Record<string, string>>
  readonly retentionHours: number | undefined
  readonly maxWindowMs: number
  readonly maxLimit: number
  readonly maxSpans: number
  readonly maxAttributes: number
  readonly maxAttributeValueChars: number
  readonly maxEvents: number
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly includeExceptionStacks: boolean
  readonly fetch: AdminFetch | undefined
  readonly isGlobal: boolean
}

const NUMERIC: readonly NumericAdminOption[] = [
  'maxWindowMs',
  'maxLimit',
  'maxSpans',
  'maxAttributes',
  'maxAttributeValueChars',
  'maxEvents',
  'timeoutMs',
  'maxResponseBytes'
]

/** What a selector key may look like: a dotted attribute name. */
const SELECTOR_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/

/** Longest selector value. */
const SELECTOR_VALUE_MAX = 256

/**
 * One code point that is not allowed in a single-line text: a code below 32, 127, or a lone surrogate.
 * A pair is one code point under the `u` flag and stays allowed, as does U+FFFD.
 */
const UNSAFE_CHARACTER = /[^\u0020-\u007e\u0080-\ud7ff\ue000-\u{10ffff}]/u

/**
 * Whether a text cannot be sent as one distinct single-line value: it holds a control character or an
 * unpaired surrogate. UTF-8 turns each lone surrogate into U+FFFD, so two texts that differ only in
 * one would reach the trace store as the same query. The class is written as what is allowed, since a
 * control character in a pattern is a lint error and a suppression is not allowed.
 *
 * @param text - The text to scan.
 * @returns True for a code below 32, 127, or a surrogate that is not half of a pair.
 */
export function isUnsafeText(text: string): boolean {
  return UNSAFE_CHARACTER.test(text)
}

/**
 * Refuses an option, naming it and never its value.
 *
 * @param option - The option name.
 * @param problem - What is wrong with it.
 */
function refuse(option: string, problem: string): never {
  throw new NativeTypeError(`BymaxTelemetryAdminModule: ${option} ${problem}`)
}

/**
 * Validates a number option against its ceiling.
 *
 * @param name - The option.
 * @param value - The given value, or undefined.
 * @returns The value, or the default.
 */
function resolveNumber(name: NumericAdminOption, value: unknown): number {
  if (value === undefined) return ADMIN_DEFAULTS[name]
  if (typeof value !== 'number' || !isInteger(value) || value <= 0) {
    refuse(name, 'must be a positive integer')
  }
  if (value > ADMIN_CEILINGS[name]) refuse(name, `must not exceed ${ADMIN_CEILINGS[name]}`)
  return value
}

/**
 * Validates the store address and strips a trailing slash.
 *
 * @param value - The given address, or undefined.
 * @returns The normalised address, or undefined when none was given.
 */
function resolveStoreUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') refuse('storeUrl', 'must be a string')
  let parsed: URL
  try {
    parsed = new NativeURL(value)
  } catch {
    return refuse('storeUrl', 'must be an absolute http or https address')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    refuse('storeUrl', 'must use http or https')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    refuse('storeUrl', 'must not carry credentials')
  }
  if (value.includes('?') || value.includes('#')) {
    refuse('storeUrl', 'must not carry a query or a fragment')
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
}

/**
 * Validates the authorization header value.
 *
 * @param value - The given value, or undefined.
 * @returns The value, or undefined.
 */
function resolveAuthorization(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '' || isUnsafeText(value)) {
    refuse('authorization', 'must be a non-empty single-line string')
  }
  return value
}

/**
 * The own properties of a selector, when what they hold is all there is to it: not a Proxy, the
 * prototype `Object.prototype` or null, and only enumerable, string-keyed data properties.
 * Anything else can hold a scope the copy would not see, which would leave every read unscoped.
 * The properties are read once and no accessor runs, so what is validated is what is copied.
 *
 * @param value - The given value.
 * @returns The keys with their descriptors, or undefined when the value is refused.
 */
function ownDataProperties(value: unknown): [string, PropertyDescriptor][] | undefined {
  // A Proxy answers each read as it likes, so no check on it would bind the copy.
  if (typeof value !== 'object' || value === null || isProxy(value)) return undefined
  const prototype: object | null = getPrototypeOf(value)
  if (prototype !== null && prototype !== rootPrototype) return undefined
  const descriptors: Record<PropertyKey, PropertyDescriptor> = getOwnPropertyDescriptors(value)
  const properties = entries(descriptors)
  // `entries` lists no symbol key, so one leaves the two counts apart.
  if (ownKeys(descriptors).length !== properties.length) return undefined
  for (const [, descriptor] of properties) {
    if (!descriptor.enumerable || !hasOwn(descriptor, 'value')) return undefined
  }
  return properties
}

/**
 * Validates the selector and returns a frozen copy.
 *
 * @param value - The given selector, or undefined.
 * @returns A frozen record of attribute equalities.
 */
function resolveSelector(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return freeze({})
  const properties = ownDataProperties(value)
  if (properties === undefined) {
    refuse('selector', 'must be a record of resource attribute equalities')
  }
  const copy: Record<string, string> = {}
  for (const [key, descriptor] of properties) {
    const entry: unknown = descriptor.value
    // Assigning `__proto__` would run the prototype setter and drop the equality.
    if (key === '__proto__' || !SELECTOR_KEY.test(key)) {
      refuse('selector', 'has a key that is not an attribute name')
    }
    if (
      typeof entry !== 'string' ||
      entry === '' ||
      entry.length > SELECTOR_VALUE_MAX ||
      isUnsafeText(entry)
    ) {
      refuse('selector', 'has a value that is not a short single-line string')
    }
    copy[key] = entry
  }
  return freeze(copy)
}

/**
 * Merges defaults into the options and validates every one.
 *
 * @param options - What the host passed.
 * @returns The resolved options.
 * @throws {TypeError} When an option is invalid; the message names the option, never its value.
 */
export function resolveAdminOptions(
  options: BymaxTelemetryAdminModuleOptions
): ResolvedAdminOptions {
  if (typeof options !== 'object' || options === null) refuse('options', 'must be an object')
  const numbers = fromEntries(
    NUMERIC.map((name) => [name, resolveNumber(name, options[name])])
  ) as Record<NumericAdminOption, number>
  const { retentionHours, includeExceptionStacks, isGlobal } = options
  const injected = options.fetch
  if (retentionHours !== undefined && (!isIntegerValue(retentionHours) || retentionHours <= 0)) {
    refuse('retentionHours', 'must be a positive integer')
  }
  if (includeExceptionStacks !== undefined && typeof includeExceptionStacks !== 'boolean') {
    refuse('includeExceptionStacks', 'must be a boolean')
  }
  if (injected !== undefined && typeof injected !== 'function')
    refuse('fetch', 'must be a function')
  if (isGlobal !== undefined && typeof isGlobal !== 'boolean')
    refuse('isGlobal', 'must be a boolean')
  return freeze({
    ...numbers,
    storeUrl: resolveStoreUrl(options.storeUrl),
    authorization: resolveAuthorization(options.authorization),
    selector: resolveSelector(options.selector),
    retentionHours,
    includeExceptionStacks: includeExceptionStacks ?? false,
    fetch: injected,
    isGlobal: isGlobal ?? false
  })
}
