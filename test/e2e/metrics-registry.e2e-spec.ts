/**
 * @fileoverview Pins that the counter lands on the registry `BymaxCoreModule` serves, and that both
 * packages build it from the same metrics client.
 * @layer e2e
 */
import 'reflect-metadata'

import { Test } from '@nestjs/testing'
import { Counter, Registry } from '@prometheus-io/client'

import { BYMAX_METRICS_REGISTRY, BymaxCoreModule } from '@bymax-one/nest-core'
import {
  SPAN_EXPORT_FAILURES_METRIC,
  TelemetryMetrics
} from '@bymax-one/nest-telemetry/observability'

describe('TelemetryMetrics in an application that runs BymaxCoreModule', () => {
  it('registers its counter on the registry the module serves', async () => {
    // Scenario: the application only provides the contributor. The module finds it and hands it its
    // own registry; a registry or a counter from another copy of the client would fail the checks.
    const app = await Test.createTestingModule({
      imports: [BymaxCoreModule.forRoot({ metrics: { enabled: true } })],
      providers: [TelemetryMetrics]
    }).compile()
    await app.init()
    const registry = app.get<Registry>(BYMAX_METRICS_REGISTRY, { strict: false })
    expect(registry).toBeInstanceOf(Registry)
    expect(registry.getSingleMetric(SPAN_EXPORT_FAILURES_METRIC)).toBeInstanceOf(Counter)
    expect(await registry.metrics()).toContain(`${SPAN_EXPORT_FAILURES_METRIC} 0`)
    await app.close()
  })
})
