/**
 * @fileoverview Tests that startTelemetry hands the Redis argument opt-out to the exception text
 * redactor, the first span processor, with the SDK packages replaced by doubles.
 * @layer sdk
 */
import { clearHandle, clearPendingStart } from './handle'
import type { startTelemetry as StartTelemetry } from './start'

const mockSdkInstance = {
  start: jest.fn<void, []>(),
  shutdown: jest.fn<Promise<void>, []>()
}
const mockNodeSdk = jest.fn((..._args: [Record<string, unknown>]) => mockSdkInstance)

jest.mock('./winston-transport', () => ({
  warnAboutMissingWinstonTransport: (): undefined => undefined
}))
jest.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: function (...args: [Record<string, unknown>]): typeof mockSdkInstance {
    return mockNodeSdk(...args)
  }
}))
jest.mock('@opentelemetry/sdk-trace', () => ({
  BatchSpanProcessor: function (): { kind: string } {
    return { kind: 'batch' }
  }
}))
jest.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: function (): { kind: string } {
    return { kind: 'exporter' }
  }
}))
jest.mock('@opentelemetry/auto-instrumentations-node', () => ({
  getNodeAutoInstrumentations: (): { getConfig: () => {} }[] => [{ getConfig: (): {} => ({}) }]
}))
jest.mock('@opentelemetry/resources', () => {
  const detector = (name: string): { name: string; detect: () => { attributes: object } } => ({
    name,
    detect: () => ({ attributes: {} })
  })
  return {
    resourceFromAttributes: (): { kind: string } => ({ kind: 'resource' }),
    envDetector: detector('env'),
    hostDetector: detector('host'),
    osDetector: detector('os'),
    processDetector: detector('process'),
    serviceInstanceIdDetector: detector('serviceinstance')
  }
})

let startTelemetry: typeof StartTelemetry

beforeAll(async () => {
  ;({ startTelemetry } = await import('./start'))
})

beforeEach(() => {
  mockSdkInstance.shutdown.mockResolvedValue(undefined)
})

afterEach(() => {
  clearHandle()
  clearPendingStart()
})

describe('startTelemetry Redis argument opt-out', () => {
  it.each([
    [true, "ERR unknown command 'x', with args beginning with: 'hunter2'"],
    [false, "ERR unknown command 'x', with args beginning with: [redacted]"]
  ])('hands the opt-out %s to the exception text redactor', async (disable, expected) => {
    // Scenario: only unsafe.disableRedisArgumentRedaction === true keeps the arguments a Redis
    // reply repeats; an unset opt-out cuts them.
    jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    await startTelemetry({
      serviceName: 'api',
      env: {},
      unsafe: disable ? { disableRedisArgumentRedaction: true } : {}
    })
    const [[options]] = mockNodeSdk.mock.calls as [[Record<string, unknown>]]
    const [redactor] = options['spanProcessors'] as { onEnding(span: object): void }[]
    const span = {
      attributes: { 'db.system': 'redis' },
      status: { code: 2, message: "ERR unknown command 'x', with args beginning with: 'hunter2'" },
      events: []
    }
    redactor?.onEnding(span)
    expect(span.status.message).toBe(expected)
  })
})
