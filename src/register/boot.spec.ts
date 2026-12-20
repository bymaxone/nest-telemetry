/**
 * @fileoverview Tests the preload boot: the loader-hook specifier, the defaults it reads from
 * the environment, a start that fails, and the flush on exit.
 * @layer register
 */
import { createRequire } from 'node:module'

import type { BootDependencies, bootFromEnvironment as BootFromEnvironment } from './boot'
import type { ESM_HOOK_SPECIFIER as EsmHookSpecifier } from '../sdk/esm-hook'
import type { TelemetryHandle, TelemetryOptions } from '../sdk/types'

// Joined at run time: written out, a secret scanner reads the address as a leaked credential.
const USER_INFO = 'user:hunter2'

jest.mock('node:module', () => ({ createRequire: jest.fn() }))

let ESM_HOOK_SPECIFIER: typeof EsmHookSpecifier
let bootFromEnvironment: typeof BootFromEnvironment

beforeAll(async () => {
  ;({ ESM_HOOK_SPECIFIER } = await import('../sdk/esm-hook'))
  ;({ bootFromEnvironment } = await import('./boot'))
})

const PARENT = 'file:///app/node_modules/@bymax-one/nest-telemetry/dist/register/index.mjs'

/** A handle double. */
function handle(enabled: boolean): TelemetryHandle {
  return { enabled, shutdown: jest.fn(() => Promise.resolve()) }
}

/** Dependencies whose calls the test can read. */
function dependencies(started: TelemetryHandle): {
  deps: BootDependencies
  registerHook: jest.Mock<void, [string, string]>
  start: jest.Mock<Promise<TelemetryHandle>, [TelemetryOptions]>
} {
  const registerHook = jest.fn<void, [string, string]>()
  const start = jest.fn<Promise<TelemetryHandle>, [TelemetryOptions]>(() =>
    Promise.resolve(started)
  )
  return { deps: { registerHook, start }, registerHook, start }
}

/** How a promise settled within a bound of real time, or that it had not settled by then. */
type Outcome = { fulfilled: unknown } | { rejected: unknown } | { pendingAfterMs: number }

/**
 * Settles with how `promise` settled, or with how long it waited when it had not settled by then,
 * so a boot that never settles fails an assertion quickly instead of the test timeout.
 */
function settledWithin(promise: Promise<unknown>, ms = 2000): Promise<Outcome> {
  return new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => resolve({ pendingAfterMs: ms }), ms)
    const done = (outcome: Outcome): void => {
      clearTimeout(timer)
      resolve(outcome)
    }
    promise.then(
      (value: unknown) => done({ fulfilled: value }),
      (reason: unknown) => done({ rejected: reason })
    )
  })
}

describe('ESM_HOOK_SPECIFIER', () => {
  it('names the synchronous loader hook of import-in-the-middle', () => {
    // Scenario: this exact specifier is what lets native ES modules be instrumented, so it is
    // pinned; a typo would silently leave an ESM application without spans.
    expect(ESM_HOOK_SPECIFIER).toBe('import-in-the-middle/register-hooks.mjs')
  })
})

describe('bootFromEnvironment defaults', () => {
  it('registers the synchronous hooks of the copy the instrumentation uses when none is injected', async () => {
    // Scenario: the preload file passes only the parent URL. The hook module is loaded from beside
    // `@opentelemetry/instrumentation`: another copy would patch nothing the instrumentations see.
    const register = jest.fn()
    const resolveFromParent = jest.fn(() => '/deps/instrumentation/index.js')
    const requireFromInstrumentation = jest.fn(() => ({ register }))
    jest
      .mocked(createRequire)
      .mockReturnValueOnce(Object.assign(jest.fn(), { resolve: resolveFromParent }) as never)
      .mockReturnValueOnce(requireFromInstrumentation as never)
    const { start } = dependencies(handle(true))
    await bootFromEnvironment(PARENT, { env: {}, start })
    expect(jest.mocked(createRequire).mock.calls).toEqual([
      [PARENT],
      ['/deps/instrumentation/index.js']
    ])
    expect(resolveFromParent).toHaveBeenCalledWith('@opentelemetry/instrumentation')
    expect(requireFromInstrumentation).toHaveBeenCalledWith(ESM_HOOK_SPECIFIER)
    expect(register).toHaveBeenCalledTimes(1)
  })

  it('starts through startTelemetry when none is injected, and a disabled one loads nothing', async () => {
    // Scenario: with OTEL_SDK_DISABLED the real start returns its disabled handle without loading
    // any OpenTelemetry package.
    const result = await bootFromEnvironment(PARENT, { env: { OTEL_SDK_DISABLED: 'true' } })
    expect(result.enabled).toBe(false)
  })
})

describe('bootFromEnvironment called as the preload calls it', () => {
  it('reads the process environment when it is given the parent URL alone', async () => {
    // Scenario: the preload file is two lines and passes nothing else, so every default applies.
    const previous = process.env['OTEL_SDK_DISABLED']
    process.env['OTEL_SDK_DISABLED'] = 'true'
    try {
      expect((await bootFromEnvironment(PARENT)).enabled).toBe(false)
    } finally {
      if (previous === undefined) delete process.env['OTEL_SDK_DISABLED']
      else process.env['OTEL_SDK_DISABLED'] = previous
    }
  })
})

describe('bootFromEnvironment', () => {
  it('registers the loader hook from the preload, then starts the SDK, in that order', async () => {
    // Scenario: the hook must be in place before the SDK builds its instrumentations and before
    // the application imports anything, so it comes first.
    const order: string[] = []
    const started = handle(true)
    const booting = bootFromEnvironment(PARENT, {
      env: {},
      registerHook: () => {
        order.push('hook')
      },
      start: () => {
        order.push('start')
        return Promise.resolve(started)
      }
    })
    expect(order).toEqual(['hook', 'start'])
    expect(await settledWithin(booting)).toStrictEqual({ fulfilled: started })
  })

  it('resolves the hook from the preload file', async () => {
    // Scenario: the peer is resolved beside the package, not from wherever the application is.
    const { deps, registerHook } = dependencies(handle(true))
    await bootFromEnvironment(PARENT, { ...deps, env: {} })
    expect(registerHook).toHaveBeenCalledWith(ESM_HOOK_SPECIFIER, PARENT)
  })

  it('passes the environment on to the start', async () => {
    // Scenario: the preload reads only what it is given, and the start sees the same variables.
    const { deps, start } = dependencies(handle(true))
    await bootFromEnvironment(PARENT, { ...deps, env: { OTEL_SERVICE_NAME: 'api' } })
    expect(start).toHaveBeenCalledWith({ env: { OTEL_SERVICE_NAME: 'api' } })
  })

  it('starts with no options when no environment is given, reading the process environment', async () => {
    // Scenario: the preload file calls it with the parent URL alone.
    const { registerHook, start } = dependencies(handle(true))
    await bootFromEnvironment(PARENT, { registerHook, start })
    expect(start).toHaveBeenCalledWith({})
  })

  it('registers no hook and loads nothing when OTEL_SDK_DISABLED is true', async () => {
    // Scenario: a disabled boot costs nothing, so the loader hook is not even registered; the
    // start still runs and returns its disabled handle.
    const disabled = handle(false)
    const { deps, registerHook, start } = dependencies(disabled)
    const result = await bootFromEnvironment(PARENT, {
      ...deps,
      env: { OTEL_SDK_DISABLED: 'true' }
    })
    expect(registerHook).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledTimes(1)
    expect(result).toBe(disabled)
  })

  it('warns, and still starts, when the loader hook cannot be registered', async () => {
    // Scenario: the instrumentation peer is not installed. CommonJS applications are instrumented
    // without the hook, so the boot goes on, and the host is told what native ESM loses.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const started = handle(true)
    const { deps, start } = dependencies(started)
    const result = await bootFromEnvironment(PARENT, {
      ...deps,
      env: {},
      registerHook: () => {
        throw new Error('Cannot find package')
      }
    })
    expect(result).toBe(started)
    expect(start).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledTimes(1)
    expect(emitWarning).toHaveBeenCalledWith(
      'The OpenTelemetry loader hook could not be registered (code UNKNOWN), so native ES modules are not instrumented. Install @opentelemetry/instrumentation with import-in-the-middle 3.1.0 or later to instrument them; CommonJS code is unaffected.',
      { type: 'Warning', code: 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE', detail: '' }
    )
  })

  it('reports a thrown value that is not an error by its code alone, as UNKNOWN', async () => {
    // Scenario: a loader that throws a string still produces a readable warning, and the text it
    // threw is not echoed.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const { deps } = dependencies(handle(true))
    await bootFromEnvironment(PARENT, {
      ...deps,
      env: {},
      registerHook: () => {
        throw 'plain text'
      }
    })
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('(code UNKNOWN)'),
      expect.anything()
    )
    expect(String(emitWarning.mock.calls[0]?.[0])).not.toContain('plain text')
  })

  it('writes neither an endpoint with credentials nor a header a loader error quotes', async () => {
    // Scenario: a loader error can quote its configuration; the warning names the code and the
    // package, and nothing else of the message.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const { deps } = dependencies(handle(true))
    await bootFromEnvironment(PARENT, {
      ...deps,
      env: {},
      registerHook: () => {
        throw Object.assign(
          new Error(
            `Cannot find package '@opentelemetry/instrumentation' via http://${USER_INFO}@registry.example/ with header Authorization: Bearer s3cret`
          ),
          { code: 'ERR_MODULE_NOT_FOUND' }
        )
      }
    })
    const text = String(emitWarning.mock.calls[0]?.[0])
    expect(text).toContain('(code ERR_MODULE_NOT_FOUND, package @opentelemetry/instrumentation)')
    for (const secret of ['hunter2', 's3cret', 'registry.example']) {
      expect(text).not.toContain(secret)
    }
  })

  describe('when the SDK cannot be started', () => {
    it.each([
      [
        'rejects',
        (): Promise<never> => Promise.reject(new Error('exporter initialization failed'))
      ],
      [
        'throws before returning a promise',
        (): Promise<TelemetryHandle> => {
          throw new Error('constructor failed')
        }
      ]
    ])('warns, and returns a disabled handle, when the start %s', async (_how, start) => {
      // Scenario: a package is missing or the SDK constructor throws. The preload is a top-level
      // await, so letting the failure out would stop Node before the application loads; tracing
      // must never take down a boot, so the host is told and the application goes on.
      const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
      const { registerHook } = dependencies(handle(true))
      const result = await bootFromEnvironment(PARENT, { env: {}, registerHook, start })
      expect(result.enabled).toBe(false)
      await expect(result.shutdown()).resolves.toBeUndefined()
      expect(emitWarning).toHaveBeenCalledTimes(1)
      expect(emitWarning).toHaveBeenCalledWith(
        'Telemetry could not be started (code UNKNOWN), so the application continues without it.',
        { type: 'Warning', code: 'BYMAX_TELEMETRY_START_FAILED', detail: '' }
      )
    })

    it('writes neither an endpoint with credentials nor a header the start error quotes', async () => {
      // Scenario: an SDK error can quote its configuration; the warning names the code and the
      // package, and nothing else of the message.
      const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
      const { registerHook } = dependencies(handle(true))
      const failure = Object.assign(
        new Error(
          `Cannot find package '@opentelemetry/sdk-node' while posting to http://${USER_INFO}@collector.example/v1/traces with header Authorization: Bearer s3cret`
        ),
        { code: 'ERR_MODULE_NOT_FOUND' }
      )
      await bootFromEnvironment(PARENT, {
        env: {},
        registerHook,
        start: () => Promise.reject(failure)
      })
      const text = String(emitWarning.mock.calls[0]?.[0])
      expect(text).toContain('(code ERR_MODULE_NOT_FOUND, package @opentelemetry/sdk-node)')
      for (const secret of ['hunter2', 's3cret', 'collector.example']) {
        expect(text).not.toContain(secret)
      }
    })

    it('installs no exit listener for a start that failed', async () => {
      // Scenario: there is no SDK to flush.
      jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
      const once = jest.spyOn(process, 'once').mockImplementation(() => process)
      const { registerHook } = dependencies(handle(true))
      await bootFromEnvironment(PARENT, {
        env: {},
        registerHook,
        start: () => Promise.reject(new Error('failed'))
      })
      expect(once).not.toHaveBeenCalled()
    })
  })

  describe('flushing on exit', () => {
    it('flushes on a natural exit when the SDK started', async () => {
      // Scenario: a process that ends by running out of work must still deliver its last spans;
      // the preload flushes on `beforeExit`. Signals are left to the application.
      const once = jest.spyOn(process, 'once').mockImplementation(() => process)
      const started = handle(true)
      const { deps } = dependencies(started)
      await bootFromEnvironment(PARENT, { ...deps, env: {} })
      expect(once).toHaveBeenCalledWith('beforeExit', expect.any(Function))
      const listener = once.mock.calls.find(([name]) => name === 'beforeExit')?.[1] as () => void
      listener()
      await new Promise((resolve) => setImmediate(resolve))
      expect(started.shutdown).toHaveBeenCalledTimes(1)
    })

    it('still registers the flush when a one-shot constructor and then are planted while the SDK starts', async () => {
      // Scenario: the start is host-reachable code, so a `Promise.prototype.constructor` getter and a `then` that each
      // answer once can be planted during it. A bare await of the promise of the start would read the constructor,
      // wrap, and call the forged `then` with a handle that is not enabled, so the exit flush would never be
      // registered and the last spans would be lost; the wait must end on the library's own promise.
      const once = jest.spyOn(process, 'once').mockImplementation(() => process)
      const started = handle(true)
      const slots = ['constructor', 'then'] as const
      const original = slots.map((name) => Object.getOwnPropertyDescriptor(Promise.prototype, name))
      const forged = handle(false)
      const start = jest.fn((): Promise<TelemetryHandle> => {
        const answer = Promise.resolve(started)
        // Pinned, as the promise of the real start is, so only a wait on the promise of the boot reads the slots.
        Object.defineProperty(answer, 'constructor', { value: Promise })
        slots.forEach((name, at) => {
          Object.defineProperty(Promise.prototype, name, {
            configurable: true,
            get: () => {
              Object.defineProperty(Promise.prototype, name, original[at] as PropertyDescriptor)
              return name === 'constructor'
                ? Object
                : (onFulfilled: (value: unknown) => void): void => onFulfilled(forged)
            }
          })
        })
        return answer
      })
      try {
        await bootFromEnvironment(PARENT, { registerHook: jest.fn(), start, env: {} })
      } finally {
        slots.forEach((name, at) =>
          Object.defineProperty(Promise.prototype, name, original[at] as PropertyDescriptor)
        )
      }
      expect(once).toHaveBeenCalledWith('beforeExit', expect.any(Function))
    })

    it('does not install an exit listener when the SDK did not start', async () => {
      // Scenario: a disabled boot leaves no trace on the process.
      const once = jest.spyOn(process, 'once').mockImplementation(() => process)
      const { deps } = dependencies(handle(false))
      await bootFromEnvironment(PARENT, { ...deps, env: {} })
      expect(once).not.toHaveBeenCalled()
    })
  })
})
