/**
 * @fileoverview SQL statement masking: what the installed `mysql2` instrumentation records under the
 * entry the library builds.
 * @layer sdk
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { maskStatements } from './statement-masking'

const STATEMENT = 'SELECT * FROM users WHERE id = 42 AND token = ?'

/** The statement the installed instrumentation records under one entry, and how often it formatted. */
function record(entry: Record<string, unknown>): { text: unknown; formatted: number } {
  const fromBundle = createRequire(require.resolve('@opentelemetry/auto-instrumentations-node'))
  const dist = dirname(fromBundle.resolve('@opentelemetry/instrumentation-mysql2'))
  const { getQueryText } = fromBundle(join(dist, 'utils.cjs')) as {
    getQueryText: (...args: unknown[]) => unknown
  }
  let formatted = 0
  const format = (): string => {
    formatted += 1
    return 'formatted'
  }
  const text = getQueryText(
    STATEMENT,
    format,
    ['bound-value'],
    entry['maskStatement'],
    entry['maskStatementHook']
  )
  return { text, formatted }
}

describe('maskStatements', () => {
  it.each([
    ['no entry', undefined],
    ['masking turned off', { maskStatement: false }],
    ['a setting that is not the hook', { responseHook: (): void => undefined }]
  ])('records the statement as written and never formats, with %s', (_case, entry) => {
    // Scenario: the bound values are never formatted into the statement.
    expect(record(maskStatements(entry))).toEqual({ text: STATEMENT, formatted: 0 })
  })

  it("calls the host's own masking hook, and never formats", () => {
    // Scenario: a host masks statements its own way; its hook is the one called.
    const maskStatementHook = (statement: string): string => `host ${statement}`
    expect(record(maskStatements({ maskStatementHook }))).toEqual({
      text: `host ${STATEMENT}`,
      formatted: 0
    })
  })

  it.each([true, 1, 'true'])(
    "keeps the instrumentation's own hook for a host that turns masking on with %p",
    (maskStatement) => {
      // Scenario: a host asked for the default literal masking, which the library must not replace.
      // The instrumentation takes any truthy value as on, and a JavaScript host can pass one.
      expect(maskStatements({ maskStatement })).toEqual({ maskStatement: true })
    }
  )
})
