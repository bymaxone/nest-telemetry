/**
 * @fileoverview The one record of the spans a redaction refused, and the gate that keeps them from
 * the export processor. Every redaction adds to it, so a refusal has one meaning.
 * @layer sdk
 *
 * Nothing here imports an OpenTelemetry package at runtime; the type import is erased.
 */
import type { SpanProcessor } from '@opentelemetry/sdk-trace'

import { apply, NativeWeakSet, weakSetAdd, weakSetHas } from './primordials'

/** Spans a redaction could not finish: none of them reaches the export processor. */
const refusedSpans = new NativeWeakSet<object>()

/**
 * Records that a span must not be exported.
 *
 * @param span - The span, as the ending hook received it.
 */
export function refuseSpan(span: object): void {
  apply(weakSetAdd, refusedSpans, [span])
}

/**
 * Stands in front of the export processor and keeps from it every span a redaction refused. It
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
