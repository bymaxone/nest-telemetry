/**
 * @fileoverview The shapes the trace query surface returns.
 * @layer admin
 */

/** How a span ended; `unset` is a span nobody marked, and is not `ok`. */
export type SpanStatus = 'unset' | 'ok' | 'error'

/** One event of a span. */
export interface SpanEventView {
  readonly name: string
  /** Milliseconds from the start of the trace. */
  readonly offsetMs: number
  readonly attributes: Readonly<Record<string, string>>
}

/** One span of a trace. */
export interface SpanView {
  /** 16 lowercase hex characters. */
  readonly spanId: string
  /** 16 lowercase hex characters, or null for a root span. */
  readonly parentSpanId: string | null
  readonly name: string
  /** `server`, `client`, `producer`, `consumer`, `internal` or `unspecified`. */
  readonly kind: string
  /** The `service.name` of the span's resource, the only resource attribute returned. */
  readonly service: string | null
  /** Milliseconds from the start of the trace. */
  readonly startOffsetMs: number
  readonly durationMs: number
  readonly status: SpanStatus
  /** Span attributes as strings, redacted and capped. */
  readonly attributes: Readonly<Record<string, string>>
  readonly events: readonly SpanEventView[]
}

/** One trace, as far as the host's scope and the configured bounds allow. */
export interface TraceView {
  /** 32 lowercase hex characters. */
  readonly traceId: string
  /** ISO 8601 instant of the earliest span returned, to the millisecond. */
  readonly startedAt: string
  /** From the earliest start to the latest end of the spans in scope. */
  readonly durationMs: number
  /** True when spans in scope were left out because of `maxSpans`. */
  readonly isPartial: boolean
  /** Spans in scope before the cap. */
  readonly totalSpans: number
  /** Ordered by start offset, then by name. */
  readonly spans: readonly SpanView[]
}

/** One search hit. */
export interface TraceSummary {
  /** 32 lowercase hex characters. */
  readonly traceId: string
  readonly rootService: string | null
  readonly rootName: string | null
  /** ISO 8601 start of the whole trace; null when a selector scopes the search. */
  readonly startedAt: string | null
  /** Duration of the whole trace; null when a selector scopes the search. */
  readonly durationMs: number | null
  /** Spans that matched, or null when the store did not report it. */
  readonly spanCount: number | null
  /** True only when the search asked for errors; null otherwise. */
  readonly hasError: boolean | null
}

/** What `describeConfig` reports: the configured bounds, and nothing secret. */
export interface AdminConfigView {
  readonly isStoreConfigured: boolean
  /** True when a store is configured and answered its readiness probe. */
  readonly isStoreReachable: boolean
  readonly selectorKeys: readonly string[]
  readonly retentionHours: number | null
  readonly maxWindowMs: number
  readonly maxLimit: number
  readonly defaultLimit: number
  readonly maxSpans: number
  readonly maxAttributes: number
  readonly maxAttributeValueChars: number
  readonly maxEvents: number
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly includeExceptionStacks: boolean
  readonly ceilings: Readonly<Record<string, number>>
}
