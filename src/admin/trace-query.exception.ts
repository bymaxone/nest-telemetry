/**
 * @fileoverview The one error type of the trace query surface.
 * @layer admin
 *
 * Every failure is a library code with library text. A caller value, a store response body or the
 * store address never reaches the message or the body; the original error stays on `cause`.
 */
import { HttpException } from '@nestjs/common'

/** The dotted codes a host can switch on. */
export const TELEMETRY_ADMIN_ERROR_CODES = {
  INVALID_QUERY: 'telemetry.invalid_query',
  LIMIT_EXCEEDED: 'telemetry.limit_exceeded',
  STORE_UNAVAILABLE: 'telemetry.store_unavailable',
  NOT_CONFIGURED: 'telemetry.not_configured',
  TRACE_NOT_FOUND: 'telemetry.trace_not_found'
} as const

/** One of the dotted codes. */
export type TelemetryAdminErrorCode =
  (typeof TELEMETRY_ADMIN_ERROR_CODES)[keyof typeof TELEMETRY_ADMIN_ERROR_CODES]

/** The HTTP status and the library message of each code. */
const DESCRIPTIONS: Readonly<
  Record<TelemetryAdminErrorCode, { readonly status: number; readonly message: string }>
> = {
  'telemetry.invalid_query': { status: 400, message: 'The query is not valid.' },
  'telemetry.limit_exceeded': { status: 400, message: 'The query exceeds a configured limit.' },
  'telemetry.store_unavailable': { status: 503, message: 'The trace store is unavailable.' },
  'telemetry.not_configured': { status: 503, message: 'The trace store is not configured.' },
  'telemetry.trace_not_found': { status: 404, message: 'The trace was not found.' }
}

/** What a response body may name besides the code: the parameter at fault. */
export interface TraceQueryErrorDetails {
  readonly parameter: string
}

/** Thrown by every read of the trace query surface. */
export class TraceQueryException extends HttpException {
  /** The dotted code, also present in the body. */
  readonly code: TelemetryAdminErrorCode

  /**
   * @param code - The failure kind.
   * @param details - The parameter at fault, never its value.
   * @param cause - The original error, kept for the host's logs and absent from the body.
   */
  constructor(code: TelemetryAdminErrorCode, details?: TraceQueryErrorDetails, cause?: unknown) {
    const { status, message } = DESCRIPTIONS[code]
    super(
      details === undefined ? { code, message } : { code, message, details },
      status,
      cause === undefined ? undefined : { cause }
    )
    this.code = code
  }
}
