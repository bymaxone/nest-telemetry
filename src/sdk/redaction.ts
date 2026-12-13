/**
 * @fileoverview Redaction of span data: the span-end processor logic, the query-parameter list
 * for outgoing requests, and the Redis command serializer.
 * @layer sdk
 *
 * Nothing here imports an OpenTelemetry package at runtime; the type imports are erased. A boot
 * with telemetry disabled loads this module, so it must not pull the SDK graph in.
 */
import type { AttributeValue, Attributes } from '@opentelemetry/api'
import type { SpanProcessor } from '@opentelemetry/sdk-trace'

import { resolvedPromise } from './native-promise'
import {
  NativeSet,
  NativeWeakSet,
  apply,
  isArray,
  reflectDelete,
  reflectSet,
  weakSetAdd,
  weakSetHas
} from './primordials'
import { STATEMENT_KEYS, declaresRedis, redisCommandName } from './redis-statement'
import { redactUrlTarget } from './url-target'

/** Marker a redacted query string is replaced with: it shows a query was present, not what it held. */
export const REDACTED_QUERY_VALUE = '[redacted]'

/** The attributes that hold nothing but a query or a fragment. */
const MARKED_URL_ATTRIBUTES = ['url.query', 'url.fragment'] as const

/**
 * Attributes that carry a whole request target, user info, query and fragment included. The stable conventions record
 * `url.full`; the legacy `http.url` and `http.target` appear when a host opts into them.
 */
export const TARGET_ATTRIBUTES = [
  'url.full',
  'http.url',
  'http.target',
  'url.path',
  'url.original'
] as const

/**
 * Query-parameter names redacted from the URL of outgoing requests. Supplying a list to the HTTP
 * instrumentation REPLACES the names it redacts by default, so those are repeated here, first, ahead
 * of the credential-bearing names added on top. A test compares the first seven with the installed
 * instrumentation's own list, so a name it adds later is caught.
 */
export const DEFAULT_REDACTED_QUERY_PARAMS: readonly string[] = [
  'sig',
  'Signature',
  'AWSAccessKeyId',
  'X-Goog-Signature',
  'X-Amz-Signature',
  'X-Amz-Credential',
  'X-Amz-Security-Token',
  'token',
  'code',
  'access_token',
  'refresh_token',
  'id_token',
  'secret',
  'password',
  'api_key',
  'apikey',
  'key',
  'signature',
  'sas',
  'auth'
]

/**
 * The surface {@link redactSpanUrlQuery} needs: the attributes to read and a writer that takes each
 * redacted value.
 */
export interface MutableSpanAttributes {
  /** Attributes recorded so far. */
  readonly attributes: Attributes
  /** Writes one attribute. */
  setAttribute(key: string, value: AttributeValue): unknown
}

/**
 * Builds the list of query-parameter names redacted from outgoing request URLs.
 *
 * @param extra - Names the host adds to the defaults.
 * @returns The defaults followed by the names in `extra` they do not already contain.
 */
export function buildRedactedQueryParams(extra: readonly string[]): string[] {
  return [...new NativeSet([...DEFAULT_REDACTED_QUERY_PARAMS, ...extra])]
}

/**
 * Applies a rule to a string, or to every string of an array. Any other value, and a value the rule
 * leaves as it is, is returned itself.
 */
function redactText<T>(value: T, rule: (text: string) => string): T {
  if (typeof value === 'string') return rule(value) as T
  if (!isArray(value)) return value
  let changed = false
  const next = (value as readonly unknown[]).map((item) => {
    const redacted = typeof item === 'string' ? rule(item) : item
    changed ||= redacted !== item
    return redacted
  })
  return changed ? (next as T) : value
}

/** The writes that apply `rule` to the named attributes; none when there is nothing to do. */
function rewrites(
  attributes: Attributes,
  keys: Iterable<string>,
  rule: (text: string) => string
): [string, AttributeValue][] {
  const writes: [string, AttributeValue][] = []
  for (const key of keys) {
    const held = attributes[key]
    const redacted = redactText(held, rule)
    if (redacted !== held) writes.push([key, redacted as AttributeValue])
  }
  return writes
}

/** The writes that redact the URL attributes among `attributes`. */
function urlRedactions(attributes: Attributes): [string, AttributeValue][] {
  const writes: [string, AttributeValue][] = []
  for (const key of MARKED_URL_ATTRIBUTES) {
    if (key in attributes) writes.push([key, REDACTED_QUERY_VALUE])
  }
  return [...writes, ...rewrites(attributes, TARGET_ATTRIBUTES, redactUrlTarget)]
}

/**
 * The writes that cut each Redis statement to its command name. A statement that is not a string, or
 * does not start with a command name, is replaced by the marker.
 */
function statementRedactions(attributes: Attributes): [string, AttributeValue][] {
  const writes: [string, AttributeValue][] = []
  for (const key of STATEMENT_KEYS) {
    const held: unknown = attributes[key]
    if (held === undefined) continue
    const name = typeof held === 'string' ? redisCommandName(held) : undefined
    const redacted = name ?? REDACTED_QUERY_VALUE
    if (redacted !== held) writes.push([key, redacted])
  }
  return writes
}

/**
 * Redacts the URL attributes of a span.
 *
 * `url.query` and `url.fragment` are replaced wholesale by {@link REDACTED_QUERY_VALUE}, and every
 * attribute that carries a whole target loses its user info, query and fragment, keeping the path.
 * The whole query goes rather than named parameters, because the library cannot enumerate every
 * secret parameter name a host will invent.
 *
 * @param span - The mutable span, read for its URL attributes and written through `setAttribute`.
 */
export function redactSpanUrlQuery(span: MutableSpanAttributes): void {
  for (const [key, value] of urlRedactions(span.attributes)) span.setAttribute(key, value)
}

/** The unsafe switches that turn a rule of the span-end redaction off. */
export interface RedactionSwitches {
  /** Keeps URL attributes as recorded. */
  readonly disableUrlRedaction?: boolean | undefined
  /** Keeps Redis statements on events and links as recorded. */
  readonly disableRedisArgumentRedaction?: boolean | undefined
}

/** A span as the ending hook receives it, and the parts of it the redaction replaces. */
type EndingSpan = Parameters<NonNullable<SpanProcessor['onEnding']>>[0]
type HeldPart = 'attributes' | 'events' | 'links'

/** An event or a link of a span. */
interface Carrier {
  attributes?: Attributes | undefined
}

/** Spans the redaction could not finish: none of them reaches the export processor. */
const refusedSpans = new NativeWeakSet<object>()

/**
 * Stands in front of the export processor and keeps from it every span the redaction refused. It
 * holds its own record of them, so it does not depend on anything being written on the span.
 *
 * @param exporting - The processor that exports spans.
 * @returns A span processor that hands `exporting` every span but the refused ones.
 */
export function withholdRefusedSpans(exporting: SpanProcessor): SpanProcessor {
  return {
    onStart: (span, context): void => {
      exporting.onStart(span, context)
    },
    onEnd: (span): void => {
      if (apply(weakSetHas, refusedSpans, [span]) !== true) exporting.onEnd(span)
    },
    shutdown: () => exporting.shutdown(),
    forceFlush: () => exporting.forceFlush()
  }
}

/** Puts a redacted copy in the place of what the span holds. A span that does not take it is refused. */
function replaceHeld(span: EndingSpan, part: HeldPart, copy: unknown): void {
  // A setter can report a write it did not keep, so the field is read back.
  if (!reflectSet(span, part, copy) || span[part] !== copy) {
    apply(weakSetAdd, refusedSpans, [span])
  }
}

/** A copy of the attributes without the URL ones, or an empty one when they cannot be copied. */
function withoutUrlAttributes(held: Attributes): Attributes {
  try {
    const kept: Attributes = { ...held }
    for (const key of MARKED_URL_ATTRIBUTES) reflectDelete(kept, key)
    for (const key of TARGET_ATTRIBUTES) reflectDelete(kept, key)
    return kept
  } catch {
    return {}
  }
}

/**
 * Redacts the URL attributes of the span itself, into a copy. When that fails, the copy holds no
 * URL attribute.
 */
function redactOwnUrls(span: EndingSpan): void {
  const held = span.attributes
  try {
    let copy: Attributes | undefined
    redactSpanUrlQuery({
      attributes: held,
      setAttribute: (key, value) => {
        copy ??= { ...held }
        copy[key] = value
      }
    })
    if (copy !== undefined) replaceHeld(span, 'attributes', copy)
  } catch {
    replaceHeld(span, 'attributes', withoutUrlAttributes(held))
  }
}

/** An event or a link with its attributes redacted: itself when there is nothing to do. */
function redactedCarrier(
  carrier: Carrier,
  inRedis: boolean,
  urls: boolean,
  redis: boolean
): Carrier {
  const held = carrier.attributes
  if (held === undefined) return carrier
  const writes = [
    ...(urls ? urlRedactions(held) : []),
    ...(redis && (inRedis || declaresRedis(held)) ? statementRedactions(held) : [])
  ]
  if (writes.length === 0) return carrier
  const next: Attributes = { ...held }
  for (const [key, value] of writes) next[key] = value
  return { ...carrier, attributes: next }
}

/**
 * Redacts the attributes of every event, or of every link, into a new array. When that fails, the
 * span is left with none of them.
 */
function redactCarriers(
  span: EndingSpan,
  part: 'events' | 'links',
  spanAttributes: Attributes,
  urls: boolean,
  redis: boolean
): void {
  try {
    const inRedis = declaresRedis(spanAttributes)
    const copies: Carrier[] = []
    let changed = false
    for (const carrier of span[part]) {
      const copy = redactedCarrier(carrier, inRedis, urls, redis)
      changed ||= copy !== carrier
      copies.push(copy)
    }
    if (changed) replaceHeld(span, part, copies)
  } catch {
    replaceHeld(span, part, [])
  }
}

/**
 * Creates the span processor that redacts every span as it ends, whichever instrumentation made it.
 *
 * @param unsafe - The switches the host turned on; each rule stays on unless its own is `true`.
 * @returns A span processor that redacts the URL attributes of the span, of its events and of its
 *   links, and the Redis statements of its events and links. What the span holds is not altered: a
 *   redacted copy takes its place, so frozen input neither leaks nor makes `Span.end()` throw.
 */
export function createUrlQueryRedactor(unsafe: RedactionSwitches | undefined): SpanProcessor {
  const urls = unsafe?.disableUrlRedaction !== true
  const redis = unsafe?.disableRedisArgumentRedaction !== true
  return {
    onStart: () => undefined,
    onEnding: (span): void => {
      try {
        // Read first: a copy that drops every attribute would also drop what declares Redis.
        const recorded = span.attributes
        if (urls) redactOwnUrls(span)
        redactCarriers(span, 'events', recorded, urls, redis)
        redactCarriers(span, 'links', recorded, urls, redis)
      } catch {
        // Whatever a span throws here, it is not exported and `Span.end()` does not throw.
        apply(weakSetAdd, refusedSpans, [span])
      }
    },
    onEnd: () => undefined,
    shutdown: resolvedPromise,
    forceFlush: resolvedPromise
  }
}

/**
 * Serializes a Redis command to its name alone.
 *
 * The default serializer keeps the arguments of many commands, and `EVAL` and `EVALSHA` carry their
 * `KEYS` and `ARGV` payloads there, so the default would export whatever a host stores in Redis.
 *
 * @param commandName - The Redis command name.
 * @returns The command name with every argument dropped.
 */
export function serializeRedisCommandName(commandName: string): string {
  return commandName
}
