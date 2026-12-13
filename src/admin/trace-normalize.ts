/**
 * @fileoverview Turns what the store answers into the views this surface returns.
 * @layer admin
 *
 * Nothing in a store answer is trusted: a value that is not the expected type is skipped, never
 * thrown on, and no field of the store reaches the output unless it is read here by name. Ids are
 * rebuilt as lowercase hex, 19-digit nanosecond times are handled as `BigInt`, and the host's
 * selector is evaluated on each span's own resource attributes before those are dropped.
 */
import {
  NativeSet,
  apply,
  entries,
  fromEntries,
  hasOwn,
  isArray,
  isFiniteNumber,
  stringify,
  toNumber,
  toText
} from '../sdk/primordials'
import { declaresRedis } from '../sdk/redis-statement'
import type { ResolvedAdminOptions } from './admin-options'
import {
  NativeDate,
  NativeMap,
  bufferFrom,
  isSafeInteger,
  toBigInt,
  toIsoString,
  NO_ARGUMENTS
} from './primordials'
import { redactReadAttribute } from './read-redaction'
import type { SpanEventView, SpanStatus, SpanView, TraceSummary, TraceView } from './trace-types'

type Dict = Readonly<Record<string, unknown>>

const NANOS = /^\d{1,20}$/
const HEX = /^[0-9a-fA-F]+$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
/** Arrays and key-value lists read inside one attribute value; a deeper one reads as nothing. */
const MAX_VALUE_DEPTH = 8

/**
 * @param value - Any value.
 * @returns The value when it is a plain object, otherwise undefined.
 */
function asDict(value: unknown): Dict | undefined {
  return typeof value === 'object' && value !== null && !isArray(value)
    ? (value as Dict)
    : undefined
}

/**
 * @param value - Any value.
 * @returns The value when it is an array, otherwise an empty array.
 */
function asList(value: unknown): readonly unknown[] {
  return isArray(value) ? (value as readonly unknown[]) : []
}

/**
 * Reads an own property, never an inherited one.
 *
 * @param dict - The object.
 * @param key - The property.
 * @returns Its value, or undefined.
 */
function own(dict: Dict | undefined, key: string): unknown {
  return dict !== undefined && hasOwn(dict, key) ? dict[key] : undefined
}

/**
 * Pads a trace id from a search hit, where the store drops leading zeros.
 *
 * @param value - The id as the store spelled it.
 * @returns 32 lowercase hex characters, or null when it is not a hex id.
 */
export function padTraceId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 32 || !HEX.test(value)) return null
  return value.toLowerCase().padStart(32, '0')
}

/**
 * Reads an id that the store spells as hex or as base64.
 *
 * @param value - The id.
 * @param bytes - How many bytes it holds, 8 for a span and 16 for a trace.
 * @returns Lowercase hex, or null when it is neither spelling of that length.
 */
export function hexOfId(value: unknown, bytes: number): string | null {
  if (typeof value !== 'string') return null
  if (value.length === bytes * 2 && HEX.test(value)) return value.toLowerCase()
  if (!BASE64.test(value)) return null
  const decoded = bufferFrom(value, 'base64')
  return decoded.length === bytes ? decoded.toString('hex') : null
}

/**
 * @param value - A nanosecond time as the store spells it.
 * @returns The exact value, or undefined when it is not 1 to 20 digits.
 */
function nanos(value: unknown): bigint | undefined {
  const text = isSafeInteger(value) ? toText(value) : value
  return typeof text === 'string' && NANOS.test(text) ? toBigInt(text) : undefined
}

/**
 * @param difference - A span of nanoseconds, small enough for a double.
 * @returns Milliseconds.
 */
function millis(difference: bigint): number {
  return toNumber(difference) / 1e6
}

/**
 * @param time - Nanoseconds since the epoch, at most 20 digits.
 * @returns The ISO 8601 instant, to the millisecond.
 */
function instant(time: bigint): string {
  return apply(toIsoString, new NativeDate(toNumber(time / 1_000_000n)), NO_ARGUMENTS)
}

/**
 * @param dict - The `{stringValue}`, `{intValue}`... union.
 * @returns The text of a single value, or undefined when the union holds none.
 */
function scalarText(dict: Dict | undefined): string | undefined {
  const text = own(dict, 'stringValue')
  if (typeof text === 'string') return text
  for (const key of ['intValue', 'doubleValue', 'boolValue']) {
    const scalar = own(dict, key)
    if (typeof scalar === 'string' || typeof scalar === 'number' || typeof scalar === 'boolean') {
      return toText(scalar)
    }
  }
  const bytes = own(dict, 'bytesValue')
  return typeof bytes === 'string' ? bytes : undefined
}

/**
 * Reads one OTLP attribute value into plain data, to a fixed depth.
 *
 * @param value - The value union.
 * @param depth - How many containers hold it.
 * @returns A string, an array or an object, or undefined when there is nothing readable: an empty
 *   union, or a container below {@link MAX_VALUE_DEPTH}.
 */
function plain(value: unknown, depth: number): unknown {
  const dict = asDict(value)
  const text = scalarText(dict)
  if (text !== undefined) return text
  if (depth === MAX_VALUE_DEPTH) return undefined
  const array = asDict(own(dict, 'arrayValue'))
  if (array !== undefined) {
    return asList(own(array, 'values')).map((item) => plain(item, depth + 1) ?? null)
  }
  const list = asDict(own(dict, 'kvlistValue'))
  if (list !== undefined) {
    return fromEntries(
      asList(own(list, 'values')).flatMap((item) => {
        const pair = asDict(item)
        const key = own(pair, 'key')
        const read = plain(own(pair, 'value'), depth + 1)
        return typeof key === 'string' && read !== undefined ? [[key, read]] : []
      })
    )
  }
  return undefined
}

/**
 * Flattens one OTLP attribute value to a string. A container is written as JSON once, whole:
 * writing each level on its own would escape the one below again and double it every time.
 *
 * @param value - The value union.
 * @returns The text, or undefined when the union holds nothing readable.
 */
function flatten(value: unknown): string | undefined {
  const read = plain(value, 0)
  return typeof read === 'string' ? read : stringify(read)
}

/**
 * Reads an attribute list into an ordered list of unique keys and full-length strings.
 *
 * @param list - The OTLP attribute list.
 * @returns The entries in store order, each with whether the store held it as a string.
 */
function readEntries(list: unknown): [string, string, boolean][] {
  const seen = new NativeSet<string>()
  const entries: [string, string, boolean][] = []
  for (const item of asList(list)) {
    const pair = asDict(item)
    const key = own(pair, 'key')
    const value = own(pair, 'value')
    const flat = flatten(value)
    if (typeof key !== 'string' || key === '' || flat === undefined || seen.has(key)) continue
    seen.add(key)
    entries.push([key, flat, typeof own(asDict(value), 'stringValue') === 'string'])
  }
  return entries
}

/**
 * Redacts and caps a list of attributes for output.
 *
 * @param list - The OTLP attribute list.
 * @param options - The resolved options.
 * @param inRedis - True when what holds this list declares Redis.
 * @returns The attributes as strings.
 */
function readAttributes(
  list: unknown,
  options: ResolvedAdminOptions,
  inRedis?: boolean
): Record<string, string> {
  // The redaction context is every attribute of the span: the cap bounds what is returned, and a
  // statement kept while its `db.system` was cut must still be recognised as a Redis payload.
  const every = readEntries(list)
  const all = fromEntries(every.map(([key, value]): [string, string] => [key, value]))
  return fromEntries(
    every
      .slice(0, options.maxAttributes)
      .map(([key, value, isText]) => [
        key,
        redactReadAttribute(key, value, all, isText, inRedis).slice(
          0,
          options.maxAttributeValueChars
        )
      ])
  )
}

const KIND_NAMES = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer']

/**
 * @param value - The store's kind, a name or a number.
 * @returns The lowercase kind word.
 */
function kindOf(value: unknown): string {
  if (typeof value === 'number') return KIND_NAMES[value] ?? 'unspecified'
  if (typeof value === 'string' && value.startsWith('SPAN_KIND_')) {
    const name = value.slice('SPAN_KIND_'.length).toLowerCase()
    return KIND_NAMES.includes(name) ? name : 'unspecified'
  }
  return 'unspecified'
}

/**
 * @param value - The store's span status object.
 * @returns `ok` and `error` only for those codes; everything else, absent included, is `unset`.
 */
function statusOf(value: unknown): SpanStatus {
  const code = own(asDict(value), 'code')
  if (code === 1 || code === 'STATUS_CODE_OK') return 'ok'
  if (code === 2 || code === 'STATUS_CODE_ERROR') return 'error'
  return 'unset'
}

interface RawSpan {
  readonly dict: Dict
  readonly spanId: string
  readonly name: string
  readonly start: bigint
  readonly end: bigint
  readonly service: string | null
}

/**
 * Reads one span object, or nothing when it is malformed.
 *
 * @param item - The store's span.
 * @param service - The service name of its resource.
 * @returns The span with exact times, or undefined.
 */
function readSpan(item: unknown, service: string | null): RawSpan | undefined {
  const dict = asDict(item)
  const spanId = hexOfId(own(dict, 'spanId'), 8)
  const name = own(dict, 'name')
  const start = nanos(own(dict, 'startTimeUnixNano'))
  const end = nanos(own(dict, 'endTimeUnixNano'))
  if (dict === undefined || spanId === null || typeof name !== 'string') return undefined
  if (start === undefined || end === undefined || end < start) return undefined
  return { dict, spanId, name, start, end, service }
}

/**
 * Collects the spans whose own resource satisfies the selector.
 *
 * @param trace - The store's trace object.
 * @param options - The resolved options.
 * @returns The spans in scope, with the service of their resource.
 */
function collectSpans(trace: Dict, options: ResolvedAdminOptions): RawSpan[] {
  const found: RawSpan[] = []
  const selector = entries(options.selector)
  for (const group of asList(own(trace, 'resourceSpans')).map(asDict)) {
    const attributes = new NativeMap<string, string>()
    for (const [key, value] of readEntries(own(asDict(own(group, 'resource')), 'attributes')))
      attributes.set(key, value)
    if (selector.some(([key, value]) => attributes.get(key) !== value)) continue
    const service = attributes.get('service.name') ?? null
    for (const scope of asList(own(group, 'scopeSpans')).map(asDict)) {
      for (const item of asList(own(scope, 'spans'))) {
        const span = readSpan(item, service)
        if (span !== undefined) found.push(span)
      }
    }
  }
  return found
}

/**
 * @param left - A value.
 * @param right - A value of the same kind.
 * @returns -1, 0 or 1.
 */
function order<T extends bigint | string>(left: T, right: T): number {
  if (left < right) return -1
  return left > right ? 1 : 0
}

/**
 * @param left - A span.
 * @param right - A span.
 * @returns Their order: start, then name, then id.
 */
function compareSpans(left: RawSpan, right: RawSpan): number {
  return (
    order(left.start, right.start) ||
    order(left.name, right.name) ||
    order(left.spanId, right.spanId)
  )
}

/**
 * Reads the events of a span.
 *
 * @param raw - The span.
 * @param origin - The trace start in nanoseconds.
 * @param options - The resolved options.
 * @returns The events kept, at most `maxEvents`.
 */
function readEvents(raw: RawSpan, origin: bigint, options: ResolvedAdminOptions): SpanEventView[] {
  const events: SpanEventView[] = []
  const spanEntries = readEntries(own(raw.dict, 'attributes'))
  const inRedis = declaresRedis(
    fromEntries(spanEntries.map(([key, value]): [string, string] => [key, value]))
  )
  for (const event of asList(own(raw.dict, 'events')).map(asDict)) {
    if (events.length >= options.maxEvents) break
    const name = own(event, 'name')
    const time = nanos(own(event, 'timeUnixNano'))
    if (typeof name !== 'string' || name === '' || time === undefined) continue
    if (name === 'exception' && !options.includeExceptionStacks) continue
    events.push({
      name,
      offsetMs: millis(time - origin),
      attributes: readAttributes(own(event, 'attributes'), options, inRedis)
    })
  }
  return events
}

/**
 * Normalises a trace answer.
 *
 * @param input - The parsed body of the trace read.
 * @param traceId - The 32-character id that was asked for.
 * @param options - The resolved options, whose selector scopes the spans.
 * @returns The trace in scope, or undefined when there is none: empty, still being ingested, or
 *   entirely out of scope, which a caller cannot tell apart.
 */
export function normalizeTrace(
  input: unknown,
  traceId: string,
  options: ResolvedAdminOptions
): TraceView | undefined {
  const root = asDict(input)
  const trace = asDict(own(root, 'trace'))
  if (trace === undefined || own(root, 'status') === 'PARTIAL') return undefined
  const spans = collectSpans(trace, options).sort(compareSpans)
  const first = spans[0]
  if (first === undefined) return undefined
  const origin = first.start
  let latest = first.end
  for (const item of spans) if (order(item.end, latest) === 1) latest = item.end
  const kept: SpanView[] = spans.slice(0, options.maxSpans).map((raw) => ({
    spanId: raw.spanId,
    parentSpanId: hexOfId(own(raw.dict, 'parentSpanId'), 8),
    name: raw.name,
    kind: kindOf(own(raw.dict, 'kind')),
    service: raw.service,
    startOffsetMs: millis(raw.start - origin),
    durationMs: millis(raw.end - raw.start),
    status: statusOf(own(raw.dict, 'status')),
    attributes: readAttributes(own(raw.dict, 'attributes'), options),
    events: readEvents(raw, origin, options)
  }))
  return {
    traceId,
    startedAt: instant(origin),
    durationMs: millis(latest - origin),
    isPartial: spans.length > kept.length,
    totalSpans: spans.length,
    spans: kept
  }
}

/**
 * Normalises a search answer.
 *
 * @param input - The parsed body of the search.
 * @param errorsOnly - Whether the search asked for error spans, which makes `hasError` a fact.
 * @param scoped - Whether a selector narrows the search; the store's root fields, start and duration
 *   then describe the whole trace and may reach a service outside the scope, so they are reported as null.
 * @returns The hits in store order; a malformed hit is skipped.
 */
export function normalizeSearch(
  input: unknown,
  errorsOnly: boolean,
  scoped: boolean
): TraceSummary[] {
  const summaries: TraceSummary[] = []
  for (const hit of asList(own(asDict(input), 'traces')).map(asDict)) {
    const traceId = padTraceId(own(hit, 'traceID'))
    const start = nanos(own(hit, 'startTimeUnixNano'))
    if (traceId === null || start === undefined) continue
    const duration = own(hit, 'durationMs')
    const rootService = own(hit, 'rootServiceName')
    const rootName = own(hit, 'rootTraceName')
    const counts = asList(own(hit, 'spanSets'))
      .map((set) => own(asDict(set), 'matched'))
      .filter((matched): matched is number => isFiniteNumber(matched))
    summaries.push({
      traceId,
      rootService: !scoped && typeof rootService === 'string' ? rootService : null,
      rootName: !scoped && typeof rootName === 'string' ? rootName : null,
      startedAt: !scoped ? instant(start) : null,
      durationMs:
        !scoped && typeof duration === 'number' && isFiniteNumber(duration) ? duration : null,
      spanCount: counts.length === 0 ? null : total(counts),
      hasError: errorsOnly ? true : null
    })
  }
  return summaries
}

/**
 * Adds up a list of counts.
 *
 * @param counts - The counts.
 * @returns Their sum.
 */
function total(counts: readonly number[]): number {
  let sum = 0
  for (const count of counts) sum += count
  return sum
}

/**
 * Normalises a service list.
 *
 * @param input - The parsed body of the tag values read.
 * @param max - The most names to return.
 * @param only - When given, the only name to keep.
 * @returns Sorted unique names, at most `max`.
 */
export function normalizeServices(input: unknown, max: number, only?: string): string[] {
  const names = new NativeSet<string>()
  for (const entry of asList(own(asDict(input), 'tagValues')).map(asDict)) {
    const value = own(entry, 'value')
    if (own(entry, 'type') !== 'string' || typeof value !== 'string') continue
    if (only === undefined || value === only) names.add(value)
  }
  return [...names].sort().slice(0, max)
}
