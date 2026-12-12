/**
 * @fileoverview Tests how a store answer becomes a list of trace summaries and of service names:
 * padded ids, 19-digit start times, matched span counts, the fields a scoped search leaves out, and the service cap.
 * @layer admin
 */
import { normalizeSearch, normalizeServices } from './trace-normalize'

const TRACE = '0af7651916cd43dd8448eb211c80319c'
const T0 = 1_700_000_000_123_456_789n

describe('normalizeSearch', () => {
  it('maps a hit, pads its id and reports unreported fields as null', () => {
    // Scenario: spanCount and hasError are null when the store did not report them.
    const result = normalizeSearch(
      {
        traces: [
          {
            traceID: 'af7651916cd43dd8448eb211c80319c',
            rootServiceName: 'api',
            rootTraceName: 'GET /',
            startTimeUnixNano: T0.toString(),
            durationMs: 12
          }
        ]
      },
      false,
      false
    )
    expect(result).toEqual([
      {
        traceId: TRACE,
        rootService: 'api',
        rootName: 'GET /',
        startedAt: '2023-11-14T22:13:20.123Z',
        durationMs: 12,
        spanCount: null,
        hasError: null
      }
    ])
  })

  it('drops the trace root fields when the search is scoped by a selector', () => {
    // Scenario: the store names the root of the whole trace, which can sit in a service the selector excludes.
    const hit = {
      traceID: TRACE,
      rootServiceName: 'other',
      rootTraceName: 'GET /x',
      startTimeUnixNano: T0.toString()
    }
    expect(normalizeSearch({ traces: [hit] }, false, true)[0]).toMatchObject({
      rootService: null,
      rootName: null
    })
    expect(normalizeSearch({ traces: [hit] }, false, false)[0]).toMatchObject({
      rootService: 'other',
      rootName: 'GET /x'
    })
  })

  it('nulls every field computed over the whole trace when the search is scoped', () => {
    // Scenario: the store's start and duration cover spans outside the selector, so a scoped hit carries neither.
    const hit = {
      traceID: TRACE,
      rootServiceName: 'other',
      startTimeUnixNano: T0.toString(),
      durationMs: 12,
      spanSets: [{ matched: 2 }]
    }
    expect(normalizeSearch({ traces: [hit] }, false, true)[0]).toEqual({
      traceId: TRACE,
      rootService: null,
      rootName: null,
      startedAt: null,
      durationMs: null,
      spanCount: 2,
      hasError: null
    })
    expect(normalizeSearch({ traces: [hit] }, false, false)[0]).toMatchObject({
      startedAt: '2023-11-14T22:13:20.123Z',
      durationMs: 12
    })
  })

  it('sums matched spans from span sets and marks errors only for an error search', () => {
    // Scenario: spanCount comes from the store's own matched counts; hasError is a fact of the filter.
    const hit = {
      traceID: TRACE,
      startTimeUnixNano: T0.toString(),
      spanSets: [{ matched: 2 }, { matched: 3 }, { matched: 'x' }]
    }
    expect(normalizeSearch({ traces: [hit] }, true, false)[0]).toMatchObject({
      spanCount: 5,
      hasError: true,
      rootService: null,
      rootName: null,
      durationMs: null
    })
  })

  it('skips malformed hits and answers an empty list for a bad body', () => {
    // Scenario: nothing in a malformed answer is trusted.
    expect(normalizeSearch(undefined, false, false)).toEqual([])
    expect(normalizeSearch({ traces: 'x' }, false, false)).toEqual([])
    expect(
      normalizeSearch(
        {
          traces: [
            'junk',
            { traceID: 'zz' },
            { traceID: TRACE },
            { traceID: TRACE, startTimeUnixNano: '1' }
          ]
        },
        false,
        false
      )
    ).toHaveLength(1)
  })

  it('counts only finite matched numbers', () => {
    // Scenario: an infinite count is not a count, so no count is reported.
    const hit = {
      traceID: TRACE,
      startTimeUnixNano: T0.toString(),
      spanSets: [{ matched: Infinity }, { matched: Number.NaN }]
    }
    expect(normalizeSearch({ traces: [hit] }, false, false)[0]?.spanCount).toBeNull()
  })
})

describe('normalizeServices', () => {
  it('reads string values from the v2 shape, dedupes, sorts and caps', () => {
    // Scenario: a service list is bounded and stable.
    const body = {
      tagValues: [
        { type: 'string', value: 'b' },
        { type: 'string', value: 'a' },
        { type: 'string', value: 'a' },
        { type: 'int', value: '5' },
        { value: 5 },
        'junk'
      ]
    }
    expect(normalizeServices(body, 10)).toEqual(['a', 'b'])
    expect(normalizeServices(body, 1)).toEqual(['a'])
    expect(normalizeServices(undefined, 10)).toEqual([])
    expect(normalizeServices({ tagValues: 'x' }, 10)).toEqual([])
  })
})

describe('nanosecond times', () => {
  const startOf = (value: unknown): string | null | undefined =>
    normalizeSearch({ traces: [{ traceID: TRACE, startTimeUnixNano: value }] }, false, false)[0]
      ?.startedAt

  it.each([
    ['trailing junk', '12x'],
    ['leading junk', 'x12'],
    ['21 digits', '1'.repeat(21)],
    ['a bigint', 5_000_000n],
    ['a one-element array', ['5000000']],
    ['an unsafe integer', 2 ** 60],
    ['a fraction', 1.5],
    ['an empty string', '']
  ])('refuses %s', (_label, value) => {
    // Scenario: only a digit string, or a number that is exactly representable, is a time.
    expect(startOf(value)).toBeUndefined()
  })

  it('reads a safe integer number and a 20-digit string', () => {
    // Scenario: a store that sends the time as a JSON number still gets the exact value.
    expect(startOf(5_000_000)).toBe('1970-01-01T00:00:00.005Z')
    expect(startOf('12345678901234567890')).toBe(new Date(12_345_678_901_234).toISOString())
  })
})
