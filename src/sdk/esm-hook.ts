/**
 * @fileoverview The loader hook that lets OpenTelemetry instrument native ES modules, registered by the
 * `./register` preload and by a host that starts the SDK in code.
 * @layer sdk
 *
 * The preload and the SDK entry are separate bundles with no module state in common, so the fact that the
 * hook is registered lives on `globalThis` under a registry symbol, as the handle does: a host that loads the
 * preload with `--import` and also calls `registerEsmHook()` registers the hook once.
 */
import { createRequire } from 'node:module'

import { emitWarning } from './emit-warning'
import { readTelemetryEnvironment } from './environment'
import { describeFailure } from './error-code'
import { LIBRARY_URL } from './library-url.mjs'

/**
 * The loader hook that lets OpenTelemetry instrument native ES modules. It runs on the application
 * thread, through `module.registerHooks`, and ships since `import-in-the-middle` 3.1.0.
 */
export const ESM_HOOK_SPECIFIER = 'import-in-the-middle/register-hooks.mjs'

/** The code every warning about the loader hook carries, so an operator can filter on it. */
const HOOK_WARNING_CODE = 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE'

/** The registry symbol under which the fact that the hook is registered is published. */
const REGISTERED_KEY = Symbol.for('@bymax-one/nest-telemetry/esm-hook-registered')

/** What `ESM_HOOK_SPECIFIER` exports. */
interface SynchronousHooks {
  readonly register: () => void
}

/** `globalThis` seen as the store of the registration. */
const store = globalThis as typeof globalThis & { [REGISTERED_KEY]?: true }

/** Options of `registerEsmHook`. */
export interface EsmHookOptions {
  /** The environment to read. Defaults to the process environment. */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * Registers the loader hook that lets OpenTelemetry instrument native ES modules, for a host that starts
 * the SDK in code. Call it before any instrumented module is imported, and before `startTelemetry`.
 *
 * The hook is resolved from `@opentelemetry/instrumentation`, found from this library's own location, as the
 * preload does, so it is the copy of `import-in-the-middle` the instrumentations subscribe to. A hook that cannot be
 * registered is a warning (`BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE`), never an exception: CommonJS code is
 * instrumented without it, and an environment that cannot be read is reported the same way. It registers once
 * per process, whichever entry point calls it, and under `OTEL_SDK_DISABLED=true` it registers nothing and
 * loads nothing.
 *
 * @param options - The environment to read.
 */
export function registerEsmHook(options: EsmHookOptions = {}): void {
  registerLoaderHook((specifier, from) => {
    if (readTelemetryEnvironment(options.env).sdkDisabled) return
    registerModuleHook(specifier, from)
  }, LIBRARY_URL)
}

/**
 * Registers the loader hook, turning a failure into a warning.
 *
 * @param register - Registers a loader hook.
 * @param from - The file or URL the hook is resolved from.
 */
export function registerLoaderHook(
  register: (specifier: string, from: string) => void,
  from: string
): void {
  try {
    register(ESM_HOOK_SPECIFIER, from)
  } catch (error) {
    emitWarning(
      `The OpenTelemetry loader hook could not be registered (${describeFailure(error)}), so native ES modules are not instrumented. Install @opentelemetry/instrumentation with import-in-the-middle 3.1.0 or later to instrument them; CommonJS code is unaffected.`,
      { type: 'Warning', code: HOOK_WARNING_CODE }
    )
  }
}

/**
 * The default loader-hook registration, once per process. The hook is resolved from
 * `@opentelemetry/instrumentation`, so it is the copy of `import-in-the-middle` the instrumentations
 * subscribe to. The registration is recorded only after it succeeded, so a failed one can be retried.
 *
 * @param specifier - The hook module.
 * @param from - The file or URL `@opentelemetry/instrumentation` is resolved from.
 */
export function registerModuleHook(specifier: string, from: string): void {
  if (store[REGISTERED_KEY] === true) return
  const instrumentation = createRequire(from).resolve('@opentelemetry/instrumentation')
  const hooks: SynchronousHooks = createRequire(instrumentation)(specifier)
  hooks.register()
  store[REGISTERED_KEY] = true
}
