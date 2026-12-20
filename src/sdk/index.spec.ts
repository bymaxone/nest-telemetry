/**
 * @fileoverview Pins the runtime exports of the SDK entry point and that they are the real
 * implementations.
 * @layer sdk
 */
import type * as Entry from './index'
import type { TelemetryOptionError } from './index'

describe('sdk entry point', () => {
  let entry: typeof Entry

  beforeAll(async () => {
    entry = await import('./index')
  })

  it('exposes exactly the public runtime API', () => {
    // Scenario: the barrel is loaded the way a consumer loads it; its export list is the public
    // surface of this subpath, so an added or dropped name must change this test.
    expect(Object.keys(entry).sort()).toEqual([
      'DEFAULT_REDACTED_QUERY_PARAMS',
      'ignorePaths',
      'registerEsmHook',
      'shutdownTelemetry',
      'startTelemetry'
    ])
  })

  it('re-exports the real implementations, not stand-ins', () => {
    // Scenario: calling the re-exports proves each getter resolves to the working function.
    expect(entry.ignorePaths([/^\/a$/])({ url: '/a' })).toBe(true)
    expect(entry.DEFAULT_REDACTED_QUERY_PARAMS).toContain('token')
    expect(() => entry.registerEsmHook({ env: { OTEL_SDK_DISABLED: 'true' } })).not.toThrow()
    expect(typeof entry.startTelemetry).toBe('function')
    expect(typeof entry.shutdownTelemetry).toBe('function')
  })

  it('types the error of a refused option, so a host reads its code and option', () => {
    // Scenario: a host recognizes the thrown error by its `code`, with no class to compare against,
    // and the declared type gives it `code` and `option`.
    const caught = ((): unknown => {
      try {
        entry.ignorePaths('/health' as unknown as RegExp[])
        return undefined
      } catch (error) {
        return error
      }
    })()
    const refused = caught as TelemetryOptionError
    const code: 'BYMAX_TELEMETRY_OPTION_INVALID' = refused.code
    const option: string = refused.option
    expect(refused).toBeInstanceOf(Error)
    expect(code).toBe('BYMAX_TELEMETRY_OPTION_INVALID')
    expect(option).toBe('ignorePaths patterns')
  })
})
