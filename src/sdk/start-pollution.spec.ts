/**
 * @fileoverview Tests that `startTelemetry` starts nothing, and says how many names, while the root prototype is
 * polluted, at the start and again right before the SDK is built, with the SDK packages replaced by doubles.
 * @layer sdk
 */
import { types } from 'node:util'

import { clearHandle, clearPendingStart } from './handle'
import type { startTelemetry as StartTelemetry } from './start'

const mockSdkInstance = {
  start: jest.fn<void, []>(),
  shutdown: jest.fn<Promise<void>, []>()
}
const mockNodeSdk = jest.fn((..._args: unknown[]) => mockSdkInstance)

jest.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: function (...args: unknown[]): {
    start: jest.Mock<void, [], unknown>
    shutdown: jest.Mock<Promise<void>, [], unknown>
  } {
    return mockNodeSdk(...args)
  }
}))
jest.mock('@opentelemetry/sdk-trace', () => ({ BatchSpanProcessor: function (): void {} }))
const mockBaseExport = jest.fn<void, [unknown[]]>()
const mockExporters: {
  export: (items: unknown[], done: (result: { code: number }) => void) => void
}[] = []

// A class that extends the one holding `export`, the shape of the real OTLP exporters.
jest.mock('@opentelemetry/exporter-trace-otlp-http', () => {
  class Base {
    export(items: unknown[]): void {
      mockBaseExport(items)
    }
  }
  return {
    OTLPTraceExporter: class extends Base {
      constructor() {
        super()
        mockExporters.push(this)
      }
    }
  }
})
jest.mock('@opentelemetry/auto-instrumentations-node', () => ({
  getNodeAutoInstrumentations: (): { getConfig: () => {} }[] => [{ getConfig: (): {} => ({}) }]
}))
jest.mock('@opentelemetry/resources', () => ({
  resourceFromAttributes: (): { kind: string } => ({ kind: 'resource' }),
  envDetector: {},
  hostDetector: {},
  osDetector: {},
  processDetector: {},
  serviceInstanceIdDetector: {}
}))

let startTelemetry: typeof StartTelemetry

beforeAll(async () => {
  ;({ startTelemetry } = await import('./start'))
})

beforeEach(() => {
  mockNodeSdk.mockClear()
  mockSdkInstance.shutdown.mockResolvedValue(undefined)
})

afterEach(() => {
  clearHandle()
  clearPendingStart()
})

describe('startTelemetry beside a polluted Object.prototype', () => {
  it('starts nothing, and says how many names, when Object.prototype is polluted', async () => {
    // Scenario: a process whose root prototype carries a name the engine does not define is not one telemetry
    // can trust with its data: no SDK is built, the handle is the disabled one, and the one warning carries a
    // count and never the name.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    Object.defineProperty(Object.prototype, 'plantedSecretName', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      const handle = await startTelemetry({ env: {} })
      expect(handle.enabled).toBe(false)
      expect(mockNodeSdk).not.toHaveBeenCalled()
      const refused = emitWarning.mock.calls.filter(
        ([, options]) =>
          (options as { code?: string } | undefined)?.code === 'BYMAX_TELEMETRY_REALM_POLLUTED'
      )
      expect(refused).toHaveLength(1)
      expect(String(refused[0]?.[0])).toContain("differs from the engine's in 1 name(s)")
      expect(String(refused[0]?.[0])).toContain('Object.prototype or a built-in')
      expect(refused[0]?.[1]).toEqual({
        type: 'SecurityWarning',
        code: 'BYMAX_TELEMETRY_REALM_POLLUTED',
        detail: '',
        ctor: undefined
      })
      // Refused before anything else runs: not even the warning about a service name that is not set.
      expect(emitWarning.mock.calls).toHaveLength(1)
      expect(String(refused[0]?.[0])).not.toContain('plantedSecretName')
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['plantedSecretName']
    }
  })

  it('drops a batch the exporter it built receives once the process is polluted', async () => {
    // Scenario: a name planted after the start is read by the transport of the next export, so the exporter the
    // start built fails the batch and the export of its base class is never reached.
    await startTelemetry({ serviceName: 'api', env: {} })
    const exporter = mockExporters.at(-1)
    const done = jest.fn<void, [{ code: number }]>()
    mockBaseExport.mockClear()
    Object.defineProperty(Object.prototype, 'plantedAfterTheStart', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      exporter?.export([], done)
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['plantedAfterTheStart']
    }
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 1 }))
    expect(mockBaseExport).not.toHaveBeenCalled()
  })

  it('stops the SDK it built, and says so, when the process turns polluted during the build', async () => {
    // Scenario: a name planted by the SDK start itself is seen after it, so the host gets the disabled handle, the
    // SDK is stopped, and the refusal is said once instead of telemetry going quiet.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    mockSdkInstance.shutdown.mockClear()
    mockSdkInstance.start.mockImplementationOnce(() => {
      Object.defineProperty(Object.prototype, 'plantedDuringTheBuild', {
        value: 'x',
        enumerable: true,
        configurable: true,
        writable: true
      })
    })
    try {
      const handle = await startTelemetry({ serviceName: 'api', env: {} })
      expect(handle.enabled).toBe(false)
      expect(mockSdkInstance.shutdown).toHaveBeenCalledTimes(1)
      expect(
        emitWarning.mock.calls.filter(
          ([, options]) =>
            (options as { code?: string } | undefined)?.code === 'BYMAX_TELEMETRY_REALM_POLLUTED'
        )
      ).toHaveLength(1)
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['plantedDuringTheBuild']
    }
  })

  it('hands out a handle that has no prototype, so resolving with it reads no then', async () => {
    // Scenario: a promise that resolves with an object reads its `then` through the prototype chain, so the handle
    // of a started SDK has no prototype to read one from.
    const handle = await startTelemetry({ serviceName: 'api', env: {} })
    expect(handle.enabled).toBe(true)
    expect(Object.getPrototypeOf(handle)).toBeNull()
  })

  it('answers a later call with the disabled handle when a then is planted, and reads that then never', async () => {
    // Scenario: a call that returns the running handle checks the process right before it resolves, so a self-erasing
    // `then` planted on the root prototype is seen, and is not read for the value.
    await startTelemetry({ serviceName: 'api', env: {} })
    let reads = 0
    let seen: number
    let handle: Awaited<ReturnType<typeof startTelemetry>> | undefined
    Object.defineProperty(Object.prototype, 'then', {
      configurable: true,
      get() {
        reads += 1
        delete (Object.prototype as unknown as Record<string, unknown>)['then']
        return (resolve: (value: unknown) => void): void => resolve({ forged: true })
      }
    })
    try {
      jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
      handle = await startTelemetry({ serviceName: 'api', env: {} })
      seen = reads
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['then']
    }
    expect(seen).toBe(0)
    expect((handle as { forged?: boolean } | undefined)?.forged).toBeUndefined()
    expect(handle?.enabled).toBe(false)
  })

  it('hands the warning an own, empty detail and an own ctor, so a planted one is not shown', async () => {
    // Scenario: process.emitWarning reads detail and ctor from the options it is given, which would inherit a
    // planted one and show it; the options of the refusal own both, undefined, so the warning carries the count only.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    Object.defineProperty(Object.prototype, 'detail', {
      value: 'SECRET-PLANTED',
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      await startTelemetry({ env: {} })
      const options = emitWarning.mock.calls[0]?.[1] as object
      expect(Object.hasOwn(options, 'detail')).toBe(true)
      expect(Object.hasOwn(options, 'ctor')).toBe(true)
      expect((options as { detail?: string }).detail).toBe('')
      expect((options as { code?: string }).code).toBe('BYMAX_TELEMETRY_REALM_POLLUTED')
      expect(String(emitWarning.mock.calls[0]?.[0])).not.toContain('SECRET-PLANTED')
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['detail']
    }
  })

  it('still starts nothing, and does not reject, when the warning cannot be built', async () => {
    // Scenario: process.emitWarning throws when a name on the root prototype is read-only, because Node assigns it
    // onto the warning; the refusal stands and the host gets the disabled handle, not an exception.
    jest.spyOn(process, 'emitWarning').mockImplementation(() => {
      throw new TypeError('Cannot assign to read only property')
    })
    Object.defineProperty(Object.prototype, 'plantedSecretName', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      const handle = await startTelemetry({ env: {} })
      expect(handle.enabled).toBe(false)
      expect(mockNodeSdk).not.toHaveBeenCalled()
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['plantedSecretName']
    }
  })

  it('starts nothing when a name is planted while the packages load, and is removed once the start has answered', async () => {
    // Scenario: the check is made again right before the SDK is built, with no await between them, so a name
    // planted during the import is seen even when it is gone before the first export.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const pending = startTelemetry({ serviceName: 'api', env: {} })
    Object.defineProperty(Object.prototype, 'plantedDuringTheImport', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      const handle = await pending
      expect(handle.enabled).toBe(false)
      expect(mockNodeSdk).not.toHaveBeenCalled()
      expect(
        emitWarning.mock.calls.filter(
          ([, options]) =>
            (options as { code?: string } | undefined)?.code === 'BYMAX_TELEMETRY_REALM_POLLUTED'
        )
      ).toHaveLength(1)
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['plantedDuringTheImport']
    }
  })

  it('answers a refusal with a handle that has no prototype, so a planted then is not read from it', async () => {
    // Scenario: the refusal resolves the start with the disabled handle; resolving reads a then from the value's
    // prototype chain, and a handle that inherits nothing has none to read.
    Object.defineProperty(Object.prototype, 'plantedForThen', {
      value: 1,
      enumerable: true,
      configurable: true,
      writable: true
    })
    try {
      const handle = await startTelemetry({ env: {} })
      expect(handle.enabled).toBe(false)
      expect(Object.getPrototypeOf(handle)).toBeNull()
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)['plantedForThen']
    }
  })
})

describe('startTelemetry beside a Promise.prototype whose constructor was deleted before the load', () => {
  it('answers with a promise and never throws at the caller', async () => {
    // Scenario: a host deletes `Promise.prototype.constructor` before this copy loads; the call must still hand
    // back a promise, and a process in that state is refused, not started.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const original = Object.getOwnPropertyDescriptor(
      Promise.prototype,
      'constructor'
    ) as PropertyDescriptor
    let answer: unknown
    let thrown: unknown
    jest.isolateModules(() => {
      Reflect.deleteProperty(Promise.prototype, 'constructor')
      try {
        const loaded = jest.requireActual('./start') as typeof import('./start')
        answer = loaded.startTelemetry({ serviceName: 'svc' })
      } catch (error) {
        thrown = error
      } finally {
        Object.defineProperty(Promise.prototype, 'constructor', original)
      }
    })
    emitWarning.mockRestore()
    expect(thrown).toBeUndefined()
    expect(types.isPromise(answer)).toBe(true)
    await expect(answer).resolves.toMatchObject({ enabled: false })
    expect(mockNodeSdk).not.toHaveBeenCalled()
  })
})
