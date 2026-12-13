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
import { NativeSet } from './primordials'
import { redactUrlTarget } from './url-target'

/** Marker a redacted query string is replaced with: it shows a query was present, not what it held. */
export const REDACTED_QUERY_VALUE = '[redacted]'

/** The attributes that hold nothing but a query or a fragment. */
const MARKED_URL_ATTRIBUTES = ['url.query', 'url.fragment'] as const

/**
 * Attributes that carry a whole request target, user info, query and fragment included. The stable conventions record
 * `url.full`; the legacy `http.url` and `http.target` appear when a host opts into them.
 */
export const TARGET_ATTRIBUTES = ['url.full', 'http.url', 'http.target'] as const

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
 * The mutable-span surface the redaction needs: the recorded attributes to read and the SDK's
 * supported `setAttribute` writer. A span processor's `onEnding` hook receives a span of this
 * shape, which is why redaction runs there and not in `onEnd`, whose `ReadableSpan` the SDK does
 * not intend to be written.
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

/** The writes that redact the URL attributes among `attributes`; none when there is nothing to do. */
function urlRedactions(attributes: Attributes): [string, string][] {
  const writes: [string, string][] = []
  for (const key of MARKED_URL_ATTRIBUTES) {
    if (key in attributes) writes.push([key, REDACTED_QUERY_VALUE])
  }
  for (const key of TARGET_ATTRIBUTES) {
    const target = attributes[key]
    if (typeof target !== 'string') continue
    const redacted = redactUrlTarget(target)
    if (redacted !== target) writes.push([key, redacted])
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

/** The events of a span as the ending hook receives them. */
type EndingEvents = Parameters<NonNullable<SpanProcessor['onEnding']>>[0]['events']

/**
 * Applies the same redaction to the attributes of every event. A new object takes the place of one
 * that changes. When that fails, every event is removed, and nothing reaches the caller of
 * `Span.end()`.
 */
function redactEventUrls(events: EndingEvents): void {
  try {
    for (const event of events) {
      const held = event.attributes
      if (held === undefined) continue
      const writes = urlRedactions(held)
      if (writes.length === 0) continue
      const next: Attributes = { ...held }
      for (const [key, value] of writes) next[key] = value
      event.attributes = next
    }
  } catch {
    try {
      events.length = 0
    } catch {
      // Nothing more can be removed, and the host must not see the failure.
    }
  }
}

/**
 * Creates the span processor that redacts every span as it ends, whichever instrumentation made it.
 *
 * @returns A span processor whose only effect is {@link redactSpanUrlQuery}, on the span and on the
 *   attributes of its events.
 */
export function createUrlQueryRedactor(): SpanProcessor {
  return {
    onStart: () => undefined,
    onEnding: (span): void => {
      redactSpanUrlQuery(span)
      redactEventUrls(span.events)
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
