/**
 * @fileoverview The span double the redaction specs share: a complete `Span` the processor can end,
 * typed once, with the fields a spec rewrites left writable.
 * @layer sdk
 */
import { SpanKind } from '@opentelemetry/api'
import type { Attributes, SpanStatus } from '@opentelemetry/api'
import { emptyResource } from '@opentelemetry/resources'
import type { Span, SpanProcessor, TimedEvent } from '@opentelemetry/sdk-trace'

import { createExceptionTextRedactor } from '../exception-redaction'

/** A type with every `readonly` modifier removed. */
type Writable<T> = { -readonly [K in keyof T]: T[K] }

/** The span a spec builds: a `Span` whose fields can be rewritten. */
export type FakeSpan = Writable<Span>

const ZERO: [number, number] = [0, 0]

/** One event per set of attributes, built by index so the helper makes no call of a built-in. */
function timed(sets: (Attributes | undefined)[]): TimedEvent[] {
  const out: TimedEvent[] = []
  for (let at = 0; at < sets.length; at += 1) {
    const attributes = sets[at]
    out[at] =
      attributes === undefined
        ? { name: 'exception', time: ZERO }
        : { name: 'exception', time: ZERO, attributes }
  }
  return out
}

/**
 * A span with a status message and one event per set of attributes; an event given `undefined`
 * has no attributes.
 */
export function fakeSpan(message: unknown, ...events: (Attributes | undefined)[]): FakeSpan {
  const span: FakeSpan = {
    name: 'fake',
    kind: SpanKind.INTERNAL,
    spanContext: () => ({
      traceId: '00000000000000000000000000000000',
      spanId: '0000000000000000',
      traceFlags: 0
    }),
    startTime: ZERO,
    endTime: ZERO,
    status: { code: 2, message } as SpanStatus,
    attributes: {},
    links: [],
    events: timed(events),
    duration: ZERO,
    ended: false,
    resource: emptyResource(),
    instrumentationScope: { name: 'fake' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    setAttribute: () => span,
    setAttributes: () => span,
    addEvent: () => span,
    addLink: () => span,
    addLinks: () => span,
    setStatus(status: SpanStatus) {
      span.status = status
      return span
    },
    updateName: () => span,
    end: () => undefined,
    isRecording: () => true,
    recordException: () => undefined
  }
  return span
}

/** Runs a span through the ending hook of the exception text redactor. */
export function endSpan(span: FakeSpan, everyMessage: boolean, keepRedisArguments = false): void {
  const processor: SpanProcessor = createExceptionTextRedactor(everyMessage, keepRedisArguments)
  processor.onEnding?.(span)
}
