/**
 * @fileoverview Pins the runtime exports of the ./nest entry point: the module, the shutdown
 * hook, the logger token, the three log keys and the capability names.
 * @layer nest
 */
import * as entry from './index'

describe('nest entry point', () => {
  it('exposes exactly the module, the hook, the logger token, the three log keys and the capability names', () => {
    // Scenario: the barrel is loaded the way a consumer loads it; its export list is the public
    // surface of this subpath, so an added or dropped name must change this test.
    expect(Object.keys(entry).sort()).toEqual([
      'BYMAX_TELEMETRY_CAPABILITIES',
      'TELEMETRY_EXPORT_FAILED_KEY',
      'TELEMETRY_FLUSH_FAILED_KEY',
      'TELEMETRY_LOGGER',
      'TELEMETRY_SHUTDOWN_TIMEOUT_KEY',
      'TelemetryModule',
      'TelemetryShutdownHook'
    ])
    // Reading every export resolves each re-export to the real value.
    expect(Object.values(entry)).toHaveLength(7)
  })
})
