/**
 * @fileoverview Tests whether log records are forwarded when the process environment, which the SDK
 * reads for itself, turns the logs exporter off.
 * @layer sdk
 */
import { forwardsLogRecords } from './assembly'
import { readTelemetryEnvironment } from './environment'

describe('forwardsLogRecords', () => {
  const held = process.env['OTEL_LOGS_EXPORTER']

  afterEach(() => {
    if (held === undefined) delete process.env['OTEL_LOGS_EXPORTER']
    else process.env['OTEL_LOGS_EXPORTER'] = held
  })

  it.each([
    ['otlp', true],
    ['none', false],
    ['otlp,none', false]
  ])('answers a host that asks, under OTEL_LOGS_EXPORTER=%s, with %s', (value, forwarded) => {
    // Scenario: with "none" there the SDK builds no log pipeline, whatever the host asked for.
    process.env['OTEL_LOGS_EXPORTER'] = value
    expect(forwardsLogRecords(true, readTelemetryEnvironment({}))).toBe(forwarded)
  })
})
