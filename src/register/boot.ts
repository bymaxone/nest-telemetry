/**
 * @fileoverview The logic of the `node --import` preload, kept in TypeScript so it is measured and
 * mutation-tested; the preload file itself is two lines that call it.
 * @layer register
 */
import { createRequire } from 'node:module'

import { emitWarning } from '../sdk/emit-warning'
import { readTelemetryEnvironment } from '../sdk/environment'
import { describeFailure } from '../sdk/error-code'
import { absorbOwned, ownConstructor } from '../sdk/native-promise'
import { NativePromise } from '../sdk/primordials'
import { DISABLED_HANDLE, startTelemetry } from '../sdk/start'
import type { TelemetryHandle, TelemetryOptions } from '../sdk/types'

/**
 * The loader hook that lets OpenTelemetry instrument native ES modules. It runs on the application
 * thread, through `module.registerHooks`, and ships since `import-in-the-middle` 3.1.0.
 */
export const ESM_HOOK_SPECIFIER = 'import-in-the-middle/register-hooks.mjs'

/** What `ESM_HOOK_SPECIFIER` exports. */
interface SynchronousHooks {
  readonly register: () => void
}

/** What the boot depends on, injectable so a test can drive it without a loader or an SDK. */
export interface BootDependencies {
  /** The environment to read. Defaults to the process environment. */
  readonly env?: NodeJS.ProcessEnv
  /** Registers a module loader hook. Defaults to the synchronous hooks of `import-in-the-middle`. */
  readonly registerHook?: (specifier: string, parentUrl: string) => void
  /** Starts the SDK. Defaults to `startTelemetry`. */
  readonly start?: (options: TelemetryOptions) => Promise<TelemetryHandle>
}

/** The code every warning about the loader hook carries, so an operator can filter on it. */
const HOOK_WARNING_CODE = 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE'

/**
 * Starts telemetry from the standard `OTEL_*` variables, for a `node --import` preload.
 *
 * The loader hook is registered first, so native ES modules loaded later are instrumented; a hook
 * that cannot be registered is a warning, not a failure, because CommonJS code is instrumented
 * without it, and so is an SDK that cannot start: tracing must never take down a boot. A disabled
 * boot registers no hook and loads nothing. When the SDK starts, it is flushed as the process runs out of work; signals are the
 * application's to handle.
 *
 * @param parentUrl - URL of the module the loader hook is resolved from.
 * @param dependencies - Replacements for the loader and the SDK start.
 * @returns The handle of the SDK, or a disabled one.
 */
export async function bootFromEnvironment(
  parentUrl: string,
  dependencies: BootDependencies = {}
): Promise<TelemetryHandle> {
  const env = readTelemetryEnvironment(dependencies.env)
  if (!env.sdkDisabled) {
    registerLoaderHook(dependencies.registerHook ?? registerModuleHook, parentUrl)
  }
  const handle = await startOrWarn(
    dependencies.start ?? startTelemetry,
    dependencies.env === undefined ? {} : { env: dependencies.env }
  )
  if (handle.enabled) {
    process.once('beforeExit', () => {
      // Settled, not awaited for its value: a failed flush on exit has nowhere useful to go.
      void NativePromise.allSettled([handle.shutdown()])
    })
  }
  return handle
}

/**
 * Starts the SDK, turning a failure into a warning and a disabled handle.
 *
 * The preload is a top-level `await`: a failure that escaped here, such as an optional peer that is
 * not installed, would stop Node before the application loads. Tracing must never take down a
 * boot, so the host is told and the application goes on; the programmatic `startTelemetry` keeps
 * its rejection for callers that want it.
 *
 * @param start - Starts the SDK.
 * @param options - The start options.
 * @returns The handle of the SDK, or a disabled one.
 */
function startOrWarn(
  start: (options: TelemetryOptions) => Promise<TelemetryHandle>,
  options: TelemetryOptions
): Promise<TelemetryHandle> {
  // No `async`: the caller waits for a promise of the library's own, with its own `constructor`, so a `constructor`
  // and a `then` that the start planted for a single read cannot forge the handle and skip the flush on exit.
  return ownConstructor(
    new NativePromise<TelemetryHandle>((resolve) => {
      const failed = (error: unknown): void => {
        emitWarning(
          `Telemetry could not be started (${describeFailure(error)}), so the application continues without it.`,
          { type: 'Warning', code: 'BYMAX_TELEMETRY_START_FAILED' }
        )
        // The handle that has no prototype: resolving with an object reads a `then` from the root one.
        resolve(DISABLED_HANDLE)
      }
      try {
        absorbOwned(start(options), (handle) => resolve(handle as TelemetryHandle), failed)
      } catch (error) {
        failed(error)
      }
    })
  )
}

/**
 * Registers the loader hook, turning a failure into a warning.
 *
 * @param register - Registers a loader hook.
 * @param parentUrl - URL of the module the hook is resolved from.
 */
function registerLoaderHook(
  register: (specifier: string, parentUrl: string) => void,
  parentUrl: string
): void {
  try {
    register(ESM_HOOK_SPECIFIER, parentUrl)
  } catch (error) {
    emitWarning(
      `The OpenTelemetry loader hook could not be registered (${describeFailure(error)}), so native ES modules are not instrumented. Install @opentelemetry/instrumentation with import-in-the-middle 3.1.0 or later to instrument them; CommonJS code is unaffected.`,
      { type: 'Warning', code: HOOK_WARNING_CODE }
    )
  }
}

/**
 * The default loader-hook registration. The hook is resolved from `@opentelemetry/instrumentation`,
 * so it is the copy of `import-in-the-middle` the instrumentations subscribe to.
 *
 * @param specifier - The hook module.
 * @param parentUrl - URL `@opentelemetry/instrumentation` is resolved from.
 */
function registerModuleHook(specifier: string, parentUrl: string): void {
  const instrumentation = createRequire(parentUrl).resolve('@opentelemetry/instrumentation')
  const hooks: SynchronousHooks = createRequire(instrumentation)(specifier)
  hooks.register()
}
