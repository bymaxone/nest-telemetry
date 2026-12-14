/**
 * @fileoverview The SQL statement masking setting of the `mysql2` instrumentation.
 * @layer sdk
 */
import { assign, create } from './primordials'

/** The masking hook that records a statement as it was written. */
const keepStatement = (statement: string): string => statement

/**
 * The `instrumentation-mysql2` entry that keeps bound values out of `db.query.text`: with statement
 * masking on, the instrumentation passes the SQL text to the masking hook and never formats the values
 * into it. A host's own hook is the one called. A host that turns masking on and gives no hook keeps the
 * instrumentation's default hook.
 *
 * @param entry - The merged entry, the host's settings included.
 * @returns A copy with masking on.
 */
export function maskStatements(
  entry: Record<string, unknown> | undefined
): Record<string, unknown> {
  const masked: Record<string, unknown> = assign(create(null), entry, { maskStatement: true })
  if (typeof masked['maskStatementHook'] !== 'function' && !entry?.['maskStatement']) {
    masked['maskStatementHook'] = keepStatement
  }
  return masked
}
