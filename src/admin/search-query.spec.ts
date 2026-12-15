/**
 * @fileoverview Tests the validation of a search and the span filters built from it.
 * @layer admin
 */
import { resolveAdminOptions, type ResolvedAdminOptions } from './admin-options'
import { escapeTraceQlString, parseSearchQuery } from './search-query'
import { TraceQueryException } from './trace-query.exception'

let options: ResolvedAdminOptions
beforeAll(() => {
  options = resolveAdminOptions({ selector: { 'service.namespace': 'shop' } })
})
const HOUR = 3_600_000
const base = { from: 1_700_000_000_000, to: 1_700_000_000_000 + HOUR }

/** The exception a call throws, or undefined. */
function failure(run: () => unknown): TraceQueryException | undefined {
  try {
    run()
  } catch (error) {
    return error as TraceQueryException
  }
  return undefined
}

describe('escapeTraceQlString', () => {
  it('escapes a backslash and a double quote and nothing else', () => {
    // Scenario: only these two characters can end or bend a quoted TraceQL string.
    expect(escapeTraceQlString('a"b\\c}|`')).toBe('a\\"b\\\\c}|`')
  })
})

describe('parseSearchQuery', () => {
  it('builds ONE span filter with the selector and the caller conditions together', () => {
    // Scenario: a spanset AND without the selector would let an out-of-scope span answer a
    // condition; a single filter keeps both on the same span.
    const parsed = parseSearchQuery({ ...base, service: 'api', status: 'error', limit: 5 }, options)
    expect(parsed.filter).toBe(
      '{ resource.service.namespace="shop" && resource.service.name="api" && status=error }'
    )
    expect(parsed.limit).toBe(5)
    expect(parsed.startSeconds).toBe(1_700_000_000)
    expect(parsed.endSeconds).toBe(1_700_003_600)
  })

  it('asks for the name on the root span, apart from the service and status', () => {
    // Scenario: the failing span is usually not the root, so only the name is tied to the root,
    // and each span filter carries the selector.
    const parsed = parseSearchQuery(
      { ...base, service: 'api', name: 'GET /x', status: 'error' },
      options
    )
    expect(parsed.filter).toBe(
      '{ resource.service.namespace="shop" && resource.service.name="api" && status=error } && ' +
        '{ resource.service.namespace="shop" && nestedSetParent<0 && name=~".*GET /x.*" }'
    )
  })

  it('keeps the service condition beside a name when there is no status', () => {
    // Scenario: a search by service and name must not widen to every service.
    const parsed = parseSearchQuery({ ...base, service: 'api', name: 'GET /x' }, options)
    expect(parsed.filter).toBe(
      '{ resource.service.namespace="shop" && resource.service.name="api" } && ' +
        '{ resource.service.namespace="shop" && nestedSetParent<0 && name=~".*GET /x.*" }'
    )
  })

  it('emits an empty filter when there is no selector and no condition, and a default limit', () => {
    // Scenario: a bare range is valid; the default limit is 20.
    const parsed = parseSearchQuery(base, resolveAdminOptions({}))
    expect(parsed.filter).toBe('{ }')
    expect(parsed.limit).toBe(20)
    expect(parsed.minDurationMs).toBeUndefined()
  })

  it.each(['"', '\\', '}', '|', '`', '" } | { true', '\\"} || {'])(
    'keeps the value %j inside one string literal for name and service',
    (value) => {
      // Scenario: the injection characters stay inside the quotes, so the filter keeps its shape.
      const scope = '{ resource.service.namespace="shop" && '
      const root = `${scope}nestedSetParent<0 && `
      const service = parseSearchQuery({ ...base, service: value }, options).filter
      expect(service).toBe(`${scope}resource.service.name="${escapeTraceQlString(value)}" }`)
      const { filter } = parseSearchQuery({ ...base, name: value }, options)
      const literal = /^name=~"((?:[^"\\]|\\.)*)" \}$/.exec(filter.slice(root.length))?.[1] ?? ''
      // Unquoting the literal gives the pattern the store compiles: it matches the value as text.
      const pattern = new RegExp(`^${literal.replace(/\\(.)/g, '$1')}$`)
      expect(pattern.test(`before ${value} after`)).toBe(true)
      expect(pattern.test('before  after')).toBe(false)
    }
  )

  it('refuses a control character in a text and names the parameter', () => {
    // Scenario: a newline cannot be escaped portably, so it is refused.
    for (const key of ['name', 'service'] as const) {
      const error = failure(() => parseSearchQuery({ ...base, [key]: 'a\nb' }, options))
      expect(error?.code).toBe('telemetry.invalid_query')
      expect(error?.getResponse()).toMatchObject({ details: { parameter: key } })
    }
  })

  it('refuses a lone surrogate in a text and keeps U+FFFD and a pair', () => {
    // Scenario: the store is asked over UTF-8, where a lone surrogate becomes U+FFFD, so svc+U+D800,
    // svc+U+DC00 and svc+U+FFFD would be one query. Only a well-formed text is sent.
    for (const key of ['name', 'service'] as const) {
      for (const text of ['svc\ud800', 'svc\udc00', '\ud83d', 'a\ude00b']) {
        const error = failure(() => parseSearchQuery({ ...base, [key]: text }, options))
        expect(error?.code).toBe('telemetry.invalid_query')
        expect(error?.getResponse()).toMatchObject({ details: { parameter: key } })
      }
      for (const text of ['svc\ufffd', 'svc\u{1F600}']) {
        expect(failure(() => parseSearchQuery({ ...base, [key]: text }, options))).toBeUndefined()
      }
    }
  })

  it('refuses a text that is empty, too long or not a string', () => {
    // Scenario: name and service are short non-empty strings.
    expect(failure(() => parseSearchQuery({ ...base, name: '' }, options))?.code).toBe(
      'telemetry.invalid_query'
    )
    expect(failure(() => parseSearchQuery({ ...base, name: 5 as never }, options))?.code).toBe(
      'telemetry.invalid_query'
    )
    expect(failure(() => parseSearchQuery({ ...base, name: 'x'.repeat(129) }, options))?.code).toBe(
      'telemetry.limit_exceeded'
    )
    expect(
      failure(() => parseSearchQuery({ ...base, service: 'x'.repeat(201) }, options))?.code
    ).toBe('telemetry.limit_exceeded')
  })

  it('refuses a status other than error', () => {
    // Scenario: only the error filter exists.
    expect(failure(() => parseSearchQuery({ ...base, status: 'ok' as never }, options))?.code).toBe(
      'telemetry.invalid_query'
    )
  })

  it('refuses a bad range: non-finite, reversed, empty, or wider than the window', () => {
    // Scenario: the window bound is what sizes the store's work.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '1' as never, undefined as never]) {
      expect(failure(() => parseSearchQuery({ from: bad, to: base.to }, options))?.code).toBe(
        'telemetry.invalid_query'
      )
      expect(failure(() => parseSearchQuery({ from: base.from, to: bad }, options))?.code).toBe(
        'telemetry.invalid_query'
      )
    }
    expect(failure(() => parseSearchQuery({ from: base.to, to: base.from }, options))?.code).toBe(
      'telemetry.invalid_query'
    )
    expect(failure(() => parseSearchQuery({ from: 5, to: 5 }, options))?.code).toBe(
      'telemetry.invalid_query'
    )
    const wide = failure(() =>
      parseSearchQuery({ from: base.from, to: base.from + 6 * HOUR + 1 }, options)
    )
    expect(wide?.code).toBe('telemetry.limit_exceeded')
    expect(wide?.getResponse()).toMatchObject({ details: { parameter: 'to' } })
    expect(() =>
      parseSearchQuery({ from: base.from, to: base.from + 6 * HOUR }, options)
    ).not.toThrow()
  })

  it('refuses a limit that is not a positive integer, and one above the maximum', () => {
    // Scenario: refuse, never clamp.
    for (const bad of [0, -1, 1.5, Number.NaN, '5' as never]) {
      expect(failure(() => parseSearchQuery({ ...base, limit: bad }, options))?.code).toBe(
        'telemetry.invalid_query'
      )
    }
    expect(failure(() => parseSearchQuery({ ...base, limit: 101 }, options))?.code).toBe(
      'telemetry.limit_exceeded'
    )
    expect(parseSearchQuery({ ...base, limit: 100 }, options).limit).toBe(100)
  })

  it('validates the duration filters and ties each to the window', () => {
    // Scenario: a duration larger than the window can match nothing and only costs store work.
    const open = resolveAdminOptions({})
    const ok = parseSearchQuery({ ...base, minDurationMs: 10, maxDurationMs: 500 }, open)
    expect(ok.minDurationMs).toBe(10)
    expect(ok.maxDurationMs).toBe(500)
    for (const key of ['minDurationMs', 'maxDurationMs'] as const) {
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(failure(() => parseSearchQuery({ ...base, [key]: bad }, open))?.code).toBe(
          'telemetry.invalid_query'
        )
      }
      expect(failure(() => parseSearchQuery({ ...base, [key]: 6 * HOUR + 1 }, open))?.code).toBe(
        'telemetry.limit_exceeded'
      )
    }
    expect(
      failure(() => parseSearchQuery({ ...base, minDurationMs: 9, maxDurationMs: 5 }, open))?.code
    ).toBe('telemetry.invalid_query')
  })

  it('refuses a duration filter when a selector scopes the search', () => {
    // Scenario: the store applies the duration to the whole trace, so a scoped caller could read it back.
    const scoped = resolveAdminOptions({ selector: { 'service.namespace': 'shop' } })
    for (const key of ['minDurationMs', 'maxDurationMs'] as const) {
      const error = failure(() => parseSearchQuery({ ...base, [key]: 10 }, scoped))
      expect(error?.code).toBe('telemetry.invalid_query')
      expect(error?.getResponse()).toMatchObject({ details: { parameter: key } })
    }
    expect(parseSearchQuery(base, scoped).minDurationMs).toBeUndefined()
  })

  it('refuses a query that is not an object or has an unknown key', () => {
    // Scenario: a caller cannot slip raw TraceQL in through an extra field.
    expect(failure(() => parseSearchQuery(null as never, options))?.code).toBe(
      'telemetry.invalid_query'
    )
    const error = failure(() => parseSearchQuery({ ...base, q: '{ true }' } as never, options))
    expect(error?.code).toBe('telemetry.invalid_query')
    expect(error?.getResponse()).toMatchObject({ details: { parameter: 'query' } })
  })

  it('rounds the range outward to whole seconds', () => {
    // Scenario: the store takes seconds; a fraction must not shrink the asked range.
    const parsed = parseSearchQuery({ from: 1500, to: 3500 }, resolveAdminOptions({}))
    expect(parsed.startSeconds).toBe(1)
    expect(parsed.endSeconds).toBe(4)
  })
})

/** The parameter a refusal names, or undefined when the call did not throw. */
function parameterOf(run: () => unknown): unknown {
  const body = failure(run)?.getResponse() as { details?: { parameter?: string } } | undefined
  return body?.details?.parameter
}

describe('parseSearchQuery boundaries', () => {
  it('accepts a text of exactly the longest length and refuses one character more', () => {
    // Scenario: the text limit is inclusive; the refusal names the parameter.
    const lengths = { name: 128, service: 200 } as const
    for (const key of ['name', 'service'] as const) {
      const max = lengths[key]
      expect(() => parseSearchQuery({ ...base, [key]: 'x'.repeat(max) }, options)).not.toThrow()
      const over = failure(() => parseSearchQuery({ ...base, [key]: 'x'.repeat(max + 1) }, options))
      expect(over?.code).toBe('telemetry.limit_exceeded')
      expect(over?.getResponse()).toMatchObject({ details: { parameter: key } })
    }
  })

  it('accepts a duration of exactly the window and refuses one millisecond more', () => {
    // Scenario: the duration bound is inclusive and each refusal names its own parameter.
    const open = resolveAdminOptions({})
    for (const key of ['minDurationMs', 'maxDurationMs'] as const) {
      expect(parseSearchQuery({ ...base, [key]: 6 * HOUR }, open)[key]).toBe(6 * HOUR)
      const over = failure(() => parseSearchQuery({ ...base, [key]: 6 * HOUR + 1 }, open))
      expect(over?.code).toBe('telemetry.limit_exceeded')
      expect(parameterOf(() => parseSearchQuery({ ...base, [key]: 6 * HOUR + 1 }, open))).toBe(key)
      expect(parameterOf(() => parseSearchQuery({ ...base, [key]: 0 }, open))).toBe(key)
    }
  })

  it('accepts equal duration bounds and names minDurationMs when min is above max', () => {
    // Scenario: min equal to max is a valid exact match; only min above max is contradictory.
    const open = resolveAdminOptions({})
    const equal = parseSearchQuery({ ...base, minDurationMs: 7, maxDurationMs: 7 }, open)
    expect([equal.minDurationMs, equal.maxDurationMs]).toEqual([7, 7])
    const run = (): unknown =>
      parseSearchQuery({ ...base, minDurationMs: 8, maxDurationMs: 7 }, open)
    expect(failure(run)?.code).toBe('telemetry.invalid_query')
    expect(parameterOf(run)).toBe('minDurationMs')
  })

  it('names the parameter at fault for every other refusal', () => {
    // Scenario: the parameter is the only detail a caller gets, so each refusal must carry its own.
    const named = (input: unknown): unknown =>
      parameterOf(() => parseSearchQuery(input as never, options))
    expect(named(null)).toBe('query')
    expect(named([])).toBe('query')
    expect(named('x')).toBe('query')
    expect(named({ from: Number.NaN, to: base.to })).toBe('from')
    expect(named({ from: '1', to: base.to })).toBe('from')
    expect(named({ from: base.from, to: Number.NaN })).toBe('to')
    expect(named({ from: base.from, to: '2' })).toBe('to')
    expect(named({ from: base.to, to: base.from })).toBe('to')
    expect(named({ ...base, status: 'ok' })).toBe('status')
    expect(named({ ...base, limit: 0 })).toBe('limit')
    expect(named({ ...base, limit: 101 })).toBe('limit')
  })
})

describe('name filter', () => {
  it.each([
    ['plain text', 'users', 'users'],
    ['regex syntax', 'a.b*c+d?', String.raw`a\\.b\\*c\\+d\\?`],
    ['groups and classes', '(a)[b]{c}', String.raw`\\(a\\)\\[b\\]\\{c\\}`],
    ['anchors and alternation', '^a|b$', String.raw`\\^a\\|b\\$`],
    ['a backslash', String.raw`a\d`, String.raw`a\\\\d`],
    ['a quote', 'a"b', String.raw`a\"b`]
  ])('matches %s as literal text anywhere in the root span name', (_label, name, written) => {
    // Scenario: the caller gives a substring; none of it may act as a regular expression.
    const parsed = parseSearchQuery({ from: 0, to: 1000, name }, resolveAdminOptions({}))
    expect(parsed.filter).toBe(`{ nestedSetParent<0 && name=~".*${written}.*" }`)
  })
})
