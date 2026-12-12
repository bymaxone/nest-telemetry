/**
 * @fileoverview Tests the typed error of the trace query surface: its body, its status and the
 * rule that a library message never quotes a caller value.
 * @layer admin
 */
import { HttpException } from '@nestjs/common'

import { TELEMETRY_ADMIN_ERROR_CODES, TraceQueryException } from './trace-query.exception'

describe('TraceQueryException', () => {
  it.each([
    ['INVALID_QUERY', 'telemetry.invalid_query', 400],
    ['LIMIT_EXCEEDED', 'telemetry.limit_exceeded', 400],
    ['STORE_UNAVAILABLE', 'telemetry.store_unavailable', 503],
    ['NOT_CONFIGURED', 'telemetry.not_configured', 503],
    ['TRACE_NOT_FOUND', 'telemetry.trace_not_found', 404]
  ] as const)('maps %s to its dotted code and status', (key, code, status) => {
    // Scenario: each failure kind has one stable code and one HTTP status a host can switch on.
    expect(TELEMETRY_ADMIN_ERROR_CODES[key]).toBe(code)
    const error = new TraceQueryException(code)
    expect(error).toBeInstanceOf(HttpException)
    expect(error.getStatus()).toBe(status)
    expect(error.code).toBe(code)
  })

  it('carries a body of code and library message, and the parameter name when given', () => {
    // Scenario: the body names the parameter at fault and never a value the caller sent.
    const error = new TraceQueryException('telemetry.invalid_query', { parameter: 'limit' })
    expect(error.getResponse()).toEqual({
      code: 'telemetry.invalid_query',
      message: 'The query is not valid.',
      details: { parameter: 'limit' }
    })
  })

  it('omits details when no parameter is named and keeps the original error on cause', () => {
    // Scenario: a store failure has no parameter; the underlying error stays on `cause` only.
    const cause = new Error('connect ECONNREFUSED 10.0.0.1:3200')
    const error = new TraceQueryException('telemetry.store_unavailable', undefined, cause)
    expect(error.getResponse()).toEqual({
      code: 'telemetry.store_unavailable',
      message: 'The trace store is unavailable.'
    })
    expect(error.cause).toBe(cause)
    expect(JSON.stringify(error.getResponse())).not.toContain('10.0.0.1')
  })

  it.each([
    ['telemetry.invalid_query', 'The query is not valid.'],
    ['telemetry.limit_exceeded', 'The query exceeds a configured limit.'],
    ['telemetry.store_unavailable', 'The trace store is unavailable.'],
    ['telemetry.not_configured', 'The trace store is not configured.'],
    ['telemetry.trace_not_found', 'The trace was not found.']
  ] as const)('gives %s its library message, with no details', (code, message) => {
    // Scenario: each code has one fixed library text; absent details leave no key behind.
    const error = new TraceQueryException(code)
    expect(error.getResponse()).toStrictEqual({ code, message })
    expect(Object.keys(error.getResponse() as object)).toEqual(['code', 'message'])
    expect(error.cause).toBeUndefined()
  })

  it('keeps a falsy-looking but defined cause and details', () => {
    // Scenario: a cause or details that is given is kept, not dropped.
    const cause = new Error('boom')
    const error = new TraceQueryException('telemetry.invalid_query', { parameter: 'p' }, cause)
    expect(error.cause).toBe(cause)
    expect(Object.keys(error.getResponse() as object)).toEqual(['code', 'message', 'details'])
  })
})
