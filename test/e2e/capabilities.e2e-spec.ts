/**
 * @fileoverview Pins the capability contributor in an application with the real
 * `@bymax-one/nest-core`: the core package collects what `TelemetryModule` registers, and reads
 * the state of the SDK at the time it asks.
 * @layer e2e
 */
import 'reflect-metadata'

import { BymaxCoreModule } from '@bymax-one/nest-core'
import {
  BYMAX_CAPABILITY_CONTRACT_VERSION,
  BymaxCapabilityContributor
} from '@bymax-one/nest-core/capabilities'
import type { ICapabilityContributor } from '@bymax-one/nest-core/capabilities'
import { Injectable, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { TestingModule } from '@nestjs/testing'
import { context, propagation, trace } from '@opentelemetry/api'

import { shutdownTelemetry, startTelemetry } from '@bymax-one/nest-telemetry'
import { TelemetryModule } from '@bymax-one/nest-telemetry/nest'

import { TelemetryCapabilitiesContributor } from '../../src/nest/telemetry-capabilities'
import { startCollector } from './fixtures/collector'
import type { Collector } from './fixtures/collector'
import { allowRestart } from './fixtures/restart'

let collector: Collector

beforeEach(async () => {
  jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  collector = await startCollector()
  process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = collector.endpoint
})

afterEach(async () => {
  await shutdownTelemetry()
  trace.disable()
  context.disable()
  propagation.disable()
  allowRestart()
  delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT']
  await collector.close()
})

/** An application of the module and the real core package, built and not yet initialized. */
function application(extra: (new () => object)[] = []): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      TelemetryModule,
      BymaxCoreModule.forRoot({ capabilities: { enabled: true } }),
      ...extra
    ]
  }).compile()
}

/** Initializes the application, closes it, and returns what the core package was answered. */
async function collected(
  prepare: () => Promise<unknown> = () => Promise.resolve()
): Promise<unknown[]> {
  const asked = jest.spyOn(TelemetryCapabilitiesContributor.prototype, 'contributeCapabilities')
  const moduleRef = await application()
  await prepare()
  const app = moduleRef.createNestApplication({ logger: false })
  await app.init()
  const answers = asked.mock.results.map((result) => result.value as unknown)
  await app.close()
  return answers
}

/** The entry of the one capability, with its state. */
const entry = (isEnabled: boolean): unknown =>
  expect.objectContaining({
    package: '@bymax-one/nest-telemetry',
    capabilities: [{ name: 'telemetry', isEnabled, isPublic: false }]
  })

describe('the capability contributor with the real core package', () => {
  it('is asked once, and reports an SDK started after the module was built', async () => {
    // Scenario: the providers exist before the SDK does; the state is read when the core package
    // asks, at bootstrap, not when the contributor was built.
    const answers = await collected(() => startTelemetry({ env: {} }))

    expect(answers).toEqual([entry(true)])
  })

  it('is reported disabled, not left out, when no SDK was started', async () => {
    // Scenario: telemetry is off, and the core package still hears of the capability.
    const answers = await collected()

    expect(answers).toEqual([entry(false)])
  })

  it('claims its name, which the real core package refuses a second time', async () => {
    // Scenario: the core package did collect the contributor, since a rival claim of the name is
    // refused at bootstrap.
    @BymaxCapabilityContributor(['telemetry'])
    @Injectable()
    class Rival implements ICapabilityContributor {
      contributeCapabilities(): ReturnType<ICapabilityContributor['contributeCapabilities']> {
        return {
          contractVersion: BYMAX_CAPABILITY_CONTRACT_VERSION,
          package: 'rival',
          version: '1.0.0',
          capabilities: [{ name: 'telemetry', isEnabled: true }]
        }
      }
    }
    @Module({ providers: [Rival] })
    class RivalModule {}
    const moduleRef = await application([RivalModule])
    const app = moduleRef.createNestApplication({ logger: false })

    await expect(app.init()).rejects.toThrow('two capability contributors claim')
  })
})
