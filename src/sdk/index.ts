export { DEFAULT_REDACTED_QUERY_PARAMS } from './redaction'
export { registerEsmHook } from './esm-hook'
export type { EsmHookOptions } from './esm-hook'
export { ignorePaths } from './ignore-paths'
export { shutdownTelemetry } from './handle'
export { startTelemetry } from './start'
export type {
  IncomingRequestTarget,
  InstrumentationOptions,
  TelemetryHandle,
  TelemetryOptionError,
  TelemetryOptions,
  UnsafeOptions
} from './types'
