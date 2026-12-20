/**
 * @fileoverview Pins the preload boot with the real SDK: it starts, flushes when the process runs
 * out of work, and still starts when the loader hook cannot be resolved. Jest cannot register the
 * hook itself, so `pnpm check:runtime` proves that part in real processes.
 * @layer e2e
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { context, propagation, trace } from '@opentelemetry/api'

import { registerEsmHook, shutdownTelemetry } from '@bymax-one/nest-telemetry'

import { bootFromEnvironment } from '../../src/register/boot'

import { startCollector } from './fixtures/collector'
import type { Collector } from './fixtures/collector'
import { allowRestart } from './fixtures/restart'

/** A URL inside this repository, from which `@opentelemetry/instrumentation` resolves. */
const PARENT = pathToFileURL(join(__dirname, 'preload.mjs')).href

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

describe('the preload boot with the real SDK', () => {
  it('starts the SDK and flushes when the process runs out of work', async () => {
    // Scenario: the preload starts telemetry from the environment; a span recorded afterwards is
    // delivered when the process emits beforeExit, with no shutdown call from the application.
    const handle = await bootFromEnvironment(PARENT, { env: { OTEL_SERVICE_NAME: 'preload' } })
    expect(handle.enabled).toBe(true)
    trace.getTracer('e2e').startSpan('work').end()
    process.emit('beforeExit', 0)
    await expect(collector.waitForBodies(1, 3000)).resolves.toHaveLength(1)
  })

  it('warns and still starts when the loader hook cannot be resolved from the preload', async () => {
    // Scenario: the instrumentation peer is not installed beside the package; native ES modules
    // lose their spans, CommonJS keeps its, and the boot is not refused.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const handle = await bootFromEnvironment('file:///nonexistent-install/preload.mjs', {
      env: { OTEL_SERVICE_NAME: 'preload' }
    })
    expect(handle.enabled).toBe(true)
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('The OpenTelemetry loader hook could not be registered'),
      { type: 'Warning', code: 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE', detail: '' }
    )
  })

  it('starts nothing through the preload either while a name is planted on the root prototype', async () => {
    // Scenario: the preload starts telemetry the same way, so a planted serviceName, which the SDK would read as
    // the service name over the host's own, or any other name, starts no SDK and exports nothing.
    Object.defineProperty(Object.prototype, 'serviceName', {
      value: 'planted-name',
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      const handle = await bootFromEnvironment(PARENT, { env: { OTEL_SERVICE_NAME: 'preload' } })
      expect(handle.enabled).toBe(false)
      trace.getTracer('e2e').startSpan('work').end()
      process.emit('beforeExit', 0)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(collector.bodies).toHaveLength(0)
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['serviceName']
    }
  })

  it('starts nothing and registers nothing when OTEL_SDK_DISABLED is true', async () => {
    // Scenario: a disabled boot costs nothing.
    const handle = await bootFromEnvironment(PARENT, { env: { OTEL_SDK_DISABLED: 'true' } })
    expect(handle.enabled).toBe(false)
    expect(collector.bodies).toHaveLength(0)
  })

  it('registers nothing and warns of nothing from the SDK entry when OTEL_SDK_DISABLED is true', () => {
    // Scenario: a host that starts the SDK in code calls registerEsmHook with telemetry disabled; it costs nothing.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    registerEsmHook({ env: { OTEL_SDK_DISABLED: 'true' } })
    expect(emitWarning).not.toHaveBeenCalled()
  })

  it('warns instead of throwing from the SDK entry when the hook cannot be resolved from the library', () => {
    // Scenario: the library's own location is a stand-in under Jest, so the hook cannot be resolved there; the call
    // reports the code an operator filters on and returns, because the host must keep starting.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    // An earlier boot in this process registered the hook for real and recorded it, which would end this call early.
    const registered = Symbol.for('@bymax-one/nest-telemetry/esm-hook-registered')
    const before = Reflect.get(globalThis, registered)
    Reflect.deleteProperty(globalThis, registered)
    try {
      expect(() => registerEsmHook()).not.toThrow()
    } finally {
      Reflect.set(globalThis, registered, before)
    }
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('The OpenTelemetry loader hook could not be registered'),
      { type: 'Warning', code: 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE', detail: '' }
    )
  })

  it('registers nothing a second time from the SDK entry once the hook is recorded as registered', () => {
    // Scenario: the preload registered the hook; a host that also calls registerEsmHook gets no second
    // registration and no warning, even from a library location the hook could not be resolved from.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const registered = Symbol.for('@bymax-one/nest-telemetry/esm-hook-registered')
    const before = Reflect.get(globalThis, registered)
    Reflect.set(globalThis, registered, true)
    try {
      registerEsmHook()
    } finally {
      Reflect.set(globalThis, registered, before)
    }
    expect(emitWarning).not.toHaveBeenCalled()
  })

  it('reads the process environment when given the parent URL alone', async () => {
    // Scenario: the preload file calls it with the parent URL alone.
    process.env['OTEL_SDK_DISABLED'] = 'true'
    try {
      expect((await bootFromEnvironment(PARENT)).enabled).toBe(false)
    } finally {
      delete process.env['OTEL_SDK_DISABLED']
    }
  })
})
