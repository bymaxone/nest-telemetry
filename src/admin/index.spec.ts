/**
 * @fileoverview Pins the runtime exports of the ./admin entry point.
 * @layer admin
 */
import * as entry from './index'

describe('admin entry point', () => {
  it('exposes exactly the module, the service, the exception, the token and the constants', () => {
    // Scenario: the barrel's export list is the public surface of this subpath, so an added or
    // dropped name must change this test.
    expect(Object.keys(entry).sort()).toEqual([
      'ADMIN_CEILINGS',
      'ADMIN_DEFAULTS',
      'ADMIN_OPTIONS',
      'BymaxTelemetryAdminModule',
      'MAX_SERVICE_NAMES',
      'TELEMETRY_ADMIN_ERROR_CODES',
      'TraceQueryException',
      'TraceQueryService'
    ])
    // Reading every export resolves each re-export to the real value.
    expect(Object.values(entry)).toHaveLength(8)
  })
})
