/**
 * @fileoverview Tests the loader-hook registration shared by the preload and the SDK entry: where the hook
 * is resolved from, that it registers once per process, that a failure is a warning, and that a disabled
 * SDK loads nothing.
 * @layer sdk
 */
import { LIBRARY_URL } from './library-url.mjs'
import { createRequire } from 'node:module'

import type { EsmHookOptions, registerEsmHook as RegisterEsmHook } from './esm-hook'

jest.mock('node:module', () => ({ createRequire: jest.fn() }))

const REGISTERED_KEY = Symbol.for('@bymax-one/nest-telemetry/esm-hook-registered')
const store = globalThis as typeof globalThis & { [REGISTERED_KEY]?: true }

let registerEsmHook: typeof RegisterEsmHook
let registerLoaderHook: typeof import('./esm-hook').registerLoaderHook
let registerModuleHook: typeof import('./esm-hook').registerModuleHook

beforeAll(async () => {
  ;({ registerEsmHook, registerLoaderHook, registerModuleHook } = await import('./esm-hook'))
})

beforeEach(() => {
  delete store[REGISTERED_KEY]
  jest.mocked(createRequire).mockReset()
})

afterAll(() => {
  delete store[REGISTERED_KEY]
})

/** Makes `createRequire` answer as the two lookups of the default registration do. */
function installHooks(register: () => void): { resolveFrom: jest.Mock; load: jest.Mock } {
  const resolveFrom = jest.fn(() => '/deps/instrumentation/index.js')
  const load = jest.fn(() => ({ register }))
  jest
    .mocked(createRequire)
    .mockReturnValueOnce(Object.assign(jest.fn(), { resolve: resolveFrom }) as never)
    .mockReturnValueOnce(load as never)
  return { resolveFrom, load }
}

describe('registerModuleHook', () => {
  it('loads the hook from beside @opentelemetry/instrumentation and registers it', () => {
    // Scenario: another copy of import-in-the-middle would patch nothing the instrumentations see.
    const register = jest.fn()
    const { resolveFrom, load } = installHooks(register)
    registerModuleHook('import-in-the-middle/register-hooks.mjs', '/app/main.js')
    expect(jest.mocked(createRequire).mock.calls).toEqual([
      ['/app/main.js'],
      ['/deps/instrumentation/index.js']
    ])
    expect(resolveFrom).toHaveBeenCalledWith('@opentelemetry/instrumentation')
    expect(load).toHaveBeenCalledWith('import-in-the-middle/register-hooks.mjs')
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('registers once per process, however many entry points ask', () => {
    // Scenario: the preload and the SDK entry are separate bundles, and the flag is on globalThis so
    // a host that uses both does not register the hook twice.
    const register = jest.fn()
    installHooks(register)
    registerModuleHook('hooks', '/app/main.js')
    registerModuleHook('hooks', '/app/main.js')
    expect(register).toHaveBeenCalledTimes(1)
    expect(jest.mocked(createRequire)).toHaveBeenCalledTimes(2)
  })

  it('registers once across two copies of the module, as the preload and the SDK entry are', () => {
    // Scenario: the preload and the SDK entry are separate bundles, each with its own copy of this module
    // and so of any module-level flag; the process-wide key is what keeps the hook from registering twice.
    const register = jest.fn()
    installHooks(register)
    let preloadCopy: typeof registerModuleHook | undefined
    let entryCopy: typeof registerModuleHook | undefined
    jest.isolateModules(() => {
      preloadCopy = require('./esm-hook').registerModuleHook
    })
    jest.isolateModules(() => {
      entryCopy = require('./esm-hook').registerModuleHook
    })
    expect(preloadCopy).not.toBe(entryCopy)
    preloadCopy?.('hooks', '/app/main.js')
    entryCopy?.('hooks', '/app/main.js')
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('does not record a registration that failed, so it can be retried', () => {
    // Scenario: the instrumentation peer is installed after the first attempt.
    const register = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('not yet')
      })
      .mockImplementationOnce(() => undefined)
    installHooks(register)
    expect(() => registerModuleHook('hooks', '/app/main.js')).toThrow('not yet')
    expect(store[REGISTERED_KEY]).toBeUndefined()
    installHooks(register)
    registerModuleHook('hooks', '/app/main.js')
    expect(register).toHaveBeenCalledTimes(2)
    expect(store[REGISTERED_KEY]).toBe(true)
  })
})

describe('registerLoaderHook', () => {
  it('turns a failure into the BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE warning', () => {
    // Scenario: CommonJS code is instrumented without the hook, so the host is told and goes on.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    registerLoaderHook(() => {
      throw new Error('Cannot find package')
    }, '/app/main.js')
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'The OpenTelemetry loader hook could not be registered (code UNKNOWN), so native ES modules are not instrumented. Install @opentelemetry/instrumentation with import-in-the-middle 3.1.0 or later to instrument them; CommonJS code is unaffected.',
      { type: 'Warning', code: 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE', detail: '' }
    )
    emitWarning.mockRestore()
  })

  it('passes the specifier and the lookup start to the registration', () => {
    // Scenario: the hook module name is pinned, since a typo leaves an ESM application with no spans.
    const register = jest.fn()
    registerLoaderHook(register, '/app/main.js')
    expect(register).toHaveBeenCalledWith('import-in-the-middle/register-hooks.mjs', '/app/main.js')
  })
})

describe('registerEsmHook', () => {
  const originalArgv = process.argv

  afterEach(() => {
    process.argv = originalArgv
  })

  it('registers the hook, resolved from the library and not from the application entry', () => {
    // Scenario: a host starts the SDK in code and calls this first, before it imports instrumented modules.
    // The lookup starts at the library, as the preload's does, whatever the process was started from: a
    // copy of the instrumentation package at the application root is not the one the SDK's instrumentations use.
    process.argv = ['node', '-e']
    const register = jest.fn()
    installHooks(register)
    registerEsmHook({ env: {} })
    expect(jest.mocked(createRequire).mock.calls[0]).toEqual([LIBRARY_URL])
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('registers nothing and loads nothing when OTEL_SDK_DISABLED is true', () => {
    // Scenario: a disabled boot must not load a package.
    const options: EsmHookOptions = { env: { OTEL_SDK_DISABLED: 'true' } }
    registerEsmHook(options)
    expect(createRequire).not.toHaveBeenCalled()
    expect(store[REGISTERED_KEY]).toBeUndefined()
  })

  it('reads the process environment when it is given no options', () => {
    // Scenario: the plain call a host makes.
    const previous = process.env.OTEL_SDK_DISABLED
    process.env.OTEL_SDK_DISABLED = 'true'
    try {
      registerEsmHook()
    } finally {
      if (previous === undefined) delete process.env.OTEL_SDK_DISABLED
      else process.env.OTEL_SDK_DISABLED = previous
    }
    expect(createRequire).not.toHaveBeenCalled()
  })

  it('warns instead of throwing when the environment cannot be read', () => {
    // Scenario: the host passes an environment whose getter throws; registering the hook is telemetry, so it is
    // reported as a warning and the host goes on, as it does for a hook that cannot be loaded.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const env = {
      get OTEL_SERVICE_NAME(): string {
        throw new Error('config unavailable')
      }
    }
    expect(() => registerEsmHook({ env })).not.toThrow()
    expect(createRequire).not.toHaveBeenCalled()
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('could not be registered'),
      expect.objectContaining({ code: 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE' })
    )
    emitWarning.mockRestore()
  })

  it('warns instead of throwing when the hook cannot be loaded', () => {
    // Scenario: the instrumentation peer is not installed.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    jest.mocked(createRequire).mockImplementation(() => {
      throw new Error('Cannot find module')
    })
    expect(() => registerEsmHook({ env: {} })).not.toThrow()
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('could not be registered'),
      expect.objectContaining({ code: 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE' })
    )
    emitWarning.mockRestore()
  })
})
