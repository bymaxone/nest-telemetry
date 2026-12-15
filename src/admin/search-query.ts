/**
 * @fileoverview Validates a search and builds the span filters the store is asked for.
 * @layer admin
 *
 * A caller never supplies TraceQL. The service and the status are conditions of one span filter, and
 * a name is a condition on the root span, which is a filter of its own. Every filter carries the
 * host's selector, so each span that satisfies a condition is in scope; a filter without it, joined
 * by an AND, would be answered by a span outside the scope and leak it.
 */
import { NativeSet, entries, isArray, isInteger, keys } from '../sdk/primordials'
import { isUnsafeText, type ResolvedAdminOptions } from './admin-options'
import { isFiniteValue, isIntegerValue } from './number-guards'
import { ceil, floor, min } from './primordials'
import { TraceQueryException } from './trace-query.exception'

/** What a caller may ask a search for. */
export interface SearchTracesQuery {
  /** Start of the range, in epoch milliseconds. */
  readonly from: number
  /** End of the range, in epoch milliseconds. */
  readonly to: number
  /** Service name of the span. */
  readonly service?: string
  /** Text the root span name contains. */
  readonly name?: string
  /** Only `error` exists. */
  readonly status?: 'error'
  /** Shortest trace duration, in milliseconds. */
  readonly minDurationMs?: number
  /** Longest trace duration, in milliseconds. */
  readonly maxDurationMs?: number
  /** Most traces to return. */
  readonly limit?: number
}

/** A search that passed validation, in the units the store takes. */
export interface ParsedSearch {
  readonly filter: string
  readonly startSeconds: number
  readonly endSeconds: number
  readonly limit: number
  readonly minDurationMs: number | undefined
  readonly maxDurationMs: number | undefined
}

/** Limit used when the caller names none. */
export const DEFAULT_SEARCH_LIMIT = 20

/**
 * The limit of a search that names none: the default, or `maxLimit` when that is lower.
 *
 * @param maxLimit - The configured maximum.
 * @returns The limit to ask for.
 */
export function defaultSearchLimit(maxLimit: number): number {
  return min(maxLimit, DEFAULT_SEARCH_LIMIT)
}

/** Longest span name. */
export const MAX_NAME_CHARS = 128

/** Longest service name. */
export const MAX_SERVICE_CHARS = 200

const KNOWN_KEYS = new NativeSet([
  'from',
  'to',
  'service',
  'name',
  'status',
  'minDurationMs',
  'maxDurationMs',
  'limit'
])

/**
 * Joins filter conditions with `&&`; no condition is a filter that matches every span.
 *
 * @param conditions - The conditions.
 * @returns The conditions in one text.
 */
function joinConditions(conditions: readonly string[]): string {
  let joined = ''
  for (const condition of conditions)
    joined = joined === '' ? condition : `${joined} && ${condition}`
  return joined
}

/**
 * Escapes a value for a double-quoted TraceQL string.
 *
 * @param value - The text; control characters and lone surrogates are refused before this runs.
 * @returns The text with a backslash and a double quote escaped.
 */
export function escapeTraceQlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Escapes a value so a regular expression reads it as literal text.
 *
 * @param value - The text.
 * @returns The text with every RE2 metacharacter escaped.
 */
function escapeRegex(value: string): string {
  return value.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&')
}

/**
 * @param parameter - The parameter at fault.
 * @returns An invalid-query error.
 */
function invalid(parameter: string): TraceQueryException {
  return new TraceQueryException('telemetry.invalid_query', { parameter })
}

/**
 * @param parameter - The parameter at fault.
 * @returns A limit-exceeded error.
 */
function exceeded(parameter: string): TraceQueryException {
  return new TraceQueryException('telemetry.limit_exceeded', { parameter })
}

/**
 * Reads a short single-line text.
 *
 * @param parameter - The parameter name.
 * @param value - The given value.
 * @param max - The longest accepted length.
 * @returns The text.
 */
function readText(parameter: string, value: unknown, max: number): string {
  if (typeof value !== 'string' || value === '' || isUnsafeText(value)) {
    throw invalid(parameter)
  }
  if (value.length > max) throw exceeded(parameter)
  return value
}

/**
 * Reads a duration bound and ties it to the window.
 *
 * @param parameter - The parameter name.
 * @param value - The given value.
 * @param windowMs - The widest window.
 * @returns The duration in milliseconds, or undefined when not given.
 */
function readDuration(parameter: string, value: unknown, windowMs: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !isInteger(value) || value <= 0) throw invalid(parameter)
  if (value > windowMs) throw exceeded(parameter)
  return value
}

/**
 * Reads the two duration bounds and refuses them when a selector scopes the search.
 *
 * @param input - What the caller asked for.
 * @param options - The resolved options.
 * @returns The bounds in milliseconds, each undefined when not given.
 */
function readDurations(
  input: SearchTracesQuery,
  options: ResolvedAdminOptions
): { minDurationMs: number | undefined; maxDurationMs: number | undefined } {
  const minDurationMs = readDuration('minDurationMs', input.minDurationMs, options.maxWindowMs)
  const maxDurationMs = readDuration('maxDurationMs', input.maxDurationMs, options.maxWindowMs)
  // The store applies a duration bound to the whole trace, so under a selector it would answer for
  // spans outside the scope: the caller could read that duration back by bisecting the bound.
  if (keys(options.selector).length > 0) {
    if (minDurationMs !== undefined) throw invalid('minDurationMs')
    if (maxDurationMs !== undefined) throw invalid('maxDurationMs')
  }
  if (minDurationMs !== undefined && maxDurationMs !== undefined && minDurationMs > maxDurationMs) {
    throw invalid('minDurationMs')
  }
  return { minDurationMs, maxDurationMs }
}

/** One span filter over the given conditions. */
function spanFilter(conditions: string[]): string {
  return conditions.length === 0 ? '{ }' : `{ ${joinConditions(conditions)} }`
}

/**
 * Builds the TraceQL query of a search.
 *
 * The service and the status apply to one span, and the name to the root span, which is a span
 * filter of its own. Every span filter carries the selector, so the root must be in scope too:
 * the store's `trace:rootName` would answer for a root outside it.
 *
 * @param input - What the caller asked for.
 * @param options - The resolved options.
 * @returns The query.
 * @throws {TraceQueryException} `telemetry.invalid_query` or `telemetry.limit_exceeded`.
 */
function buildFilter(input: SearchTracesQuery, options: ResolvedAdminOptions): string {
  const scope = (): string[] =>
    entries(options.selector).map(
      ([key, value]) => `resource.${key}="${escapeTraceQlString(value)}"`
    )
  const conditions = scope()
  const root = scope()
  let isNarrowed = false
  if (input.service !== undefined) {
    const service = readText('service', input.service, MAX_SERVICE_CHARS)
    conditions.push(`resource.service.name="${escapeTraceQlString(service)}"`)
    isNarrowed = true
  }
  if (input.name !== undefined) {
    const name = readText('name', input.name, MAX_NAME_CHARS)
    // Escaped literal, RE2: the store matches it in linear time and the text is length-bounded.
    root.push('nestedSetParent<0', `name=~".*${escapeTraceQlString(escapeRegex(name))}.*"`)
  }
  if (input.status !== undefined) {
    if (input.status !== 'error') throw invalid('status')
    conditions.push('status=error')
    isNarrowed = true
  }
  if (input.name === undefined) return spanFilter(conditions)
  return isNarrowed ? `${spanFilter(conditions)} && ${spanFilter(root)}` : spanFilter(root)
}

/**
 * Validates a search against the options and builds its query.
 *
 * @param input - What the caller asked for.
 * @param options - The resolved options.
 * @returns The filter and the numbers to send.
 * @throws {TraceQueryException} `telemetry.invalid_query` or `telemetry.limit_exceeded`, before any
 *   request is made.
 */
export function parseSearchQuery(
  input: SearchTracesQuery,
  options: ResolvedAdminOptions
): ParsedSearch {
  if (typeof input !== 'object' || input === null || isArray(input)) throw invalid('query')
  if (keys(input).some((key) => !KNOWN_KEYS.has(key))) throw invalid('query')
  const { from, to } = input
  if (!isFiniteValue(from)) throw invalid('from')
  if (!isFiniteValue(to)) throw invalid('to')
  if (from >= to) throw invalid('to')
  if (to - from > options.maxWindowMs) throw exceeded('to')

  const filter = buildFilter(input, options)

  const { minDurationMs, maxDurationMs } = readDurations(input, options)

  const { limit = defaultSearchLimit(options.maxLimit) } = input
  if (!isIntegerValue(limit) || limit <= 0) throw invalid('limit')
  if (limit > options.maxLimit) throw exceeded('limit')

  return {
    filter,
    startSeconds: floor(from / 1000),
    endSeconds: ceil(to / 1000),
    limit,
    minDurationMs,
    maxDurationMs
  }
}
