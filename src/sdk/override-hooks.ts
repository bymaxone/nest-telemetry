/**
 * @fileoverview The guard around every function a host passes through `instrumentations.overrides`: no
 * instrumentation awaits one, and not all of them catch one.
 * @layer sdk
 */
import { absorbThenable } from './ignore-hook'
import { apply, create, entries, freeze, isArray } from './primordials'
import { reportWarning } from './warning-sink'

/** A function of the host. */
type Hook = (...args: unknown[]) => unknown

/**
 * What an `eventContextExtractor` answers when it fails: a context holding nothing. The Lambda
 * instrumentation reads the answer as a context without checking that there is one.
 */
const NO_CONTEXT = freeze({ getValue: (): undefined => undefined })

/**
 * Wraps one hook so that the instrumentation receives neither its throw nor its promise. Each of the
 * two is reported the first time, naming no value of the host.
 *
 * @param hook - The host's hook.
 * @param failed - What the instrumentation is answered when the hook throws or returns a promise.
 * @returns The hook the instrumentation is given.
 */
function guardHook(hook: Hook, failed: unknown): Hook {
  let threw = false
  let promised = false
  return function guarded(this: unknown, ...args: unknown[]): unknown {
    try {
      const answer: unknown = apply(hook, this, args)
      if (!absorbThenable(answer)) return answer
      if (!promised) {
        promised = true
        reportWarning({
          code: 'BYMAX_TELEMETRY_HOOK_ASYNC',
          text: 'A hook of instrumentations.overrides returned a promise. No instrumentation awaits one, so its answer and any rejection are dropped. Make the hook synchronous. Warned once.'
        })
      }
    } catch {
      if (!threw) {
        threw = true
        reportWarning({
          code: 'BYMAX_TELEMETRY_HOOK_THREW',
          text: 'A hook of instrumentations.overrides threw, and what it threw is dropped. Warned once.'
        })
      }
    }
    return failed
  }
}

/** One setting, guarded if it is a function or a list holding some, such as a list of matchers. */
function guardSetting(setting: unknown, failed: unknown): unknown {
  if (typeof setting === 'function') return guardHook(setting as Hook, failed)
  if (!isArray(setting)) return setting
  const list: unknown[] = []
  for (let at = 0; at < setting.length; at += 1) {
    const member: unknown = setting[at]
    list[at] = typeof member === 'function' ? guardHook(member as Hook, failed) : member
  }
  return list
}

/**
 * Guards every function of one instrumentation's override entry, whatever the setting is called.
 *
 * @param entry - The settings of the entry, already copied from the host's.
 * @returns A copy with its functions guarded, with no prototype.
 */
export function guardOverrideHooks(entry: Record<string, unknown>): Record<string, unknown> {
  const guarded = create(null) as Record<string, unknown>
  const settings = entries(entry)
  for (let at = 0; at < settings.length; at += 1) {
    const pair = settings[at] as [string, unknown]
    const key = pair[0]
    const failed = key === 'eventContextExtractor' ? NO_CONTEXT : undefined
    guarded[key] = guardSetting(pair[1], failed)
  }
  return guarded
}
