/**
 * @fileoverview Tests how a store answer becomes a trace view and a list of summaries: ids, 19-digit
 * nanoseconds, status, kinds, attribute flattening, scope, caps and ordering.
 * @layer admin
 */
import { resolveAdminOptions, type ResolvedAdminOptions } from './admin-options'
import {
  hexOfId,
  normalizeSearch,
  normalizeServices,
  normalizeTrace,
  padTraceId
} from './trace-normalize'

const TRACE = '0af7651916cd43dd8448eb211c80319c'
const b64 = (hex: string): string => Buffer.from(hex, 'hex').toString('base64')
const T0 = 1_700_000_000_123_456_789n

interface SpanInit {
  id?: string
  parent?: string
  name?: string
  kind?: string | number
  start?: bigint
  end?: bigint
  status?: unknown
  attributes?: unknown[]
  events?: unknown[]
}

const str = (key: string, value: string): unknown => ({ key, value: { stringValue: value } })

function span(init: SpanInit = {}): unknown {
  const start = init.start ?? T0
  return {
    traceId: b64(TRACE),
    spanId: b64(init.id ?? '00f067aa0ba902b7'),
    parentSpanId: init.parent === undefined ? '' : b64(init.parent),
    name: init.name ?? 'op',
    kind: init.kind ?? 'SPAN_KIND_SERVER',
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: (init.end ?? start + 5_000_000n).toString(),
    attributes: init.attributes ?? [],
    events: init.events ?? [],
    ...(init.status === undefined ? {} : { status: init.status })
  }
}

function body(resources: { attrs: unknown[]; spans: unknown[] }[], status?: string): unknown {
  return {
    trace: {
      resourceSpans: resources.map((r) => ({
        resource: { attributes: r.attrs },
        scopeSpans: [{ spans: r.spans }]
      }))
    },
    ...(status === undefined ? {} : { status })
  }
}

let open: ResolvedAdminOptions
beforeAll(() => {
  open = resolveAdminOptions({})
})
const svc = (name: string, extra: unknown[] = []): unknown[] => [
  str('service.name', name),
  ...extra
]

describe('ids', () => {
  it('pads a trace id to 32 lowercase hex characters', () => {
    // Scenario: the store drops leading zeros from a trace id in a search hit.
    expect(padTraceId('AF7651916CD43DD8448EB211C80319C')).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(padTraceId('1')).toBe('00000000000000000000000000000001')
    expect(padTraceId('')).toBeNull()
    expect(padTraceId('g'.repeat(32))).toBeNull()
    expect(padTraceId('1'.repeat(33))).toBeNull()
    expect(padTraceId(5)).toBeNull()
  })

  it('turns a base64 id into lowercase hex and keeps a hex id', () => {
    // Scenario: the store's JSON gives ids as base64; lengths tell the two spellings apart.
    expect(hexOfId(b64('00f067aa0ba902b7'), 8)).toBe('00f067aa0ba902b7')
    expect(hexOfId('00F067AA0BA902B7', 8)).toBe('00f067aa0ba902b7')
    expect(hexOfId(b64(TRACE), 16)).toBe(TRACE)
    expect(hexOfId('', 8)).toBeNull()
    expect(hexOfId('!!', 8)).toBeNull()
    expect(hexOfId(5, 8)).toBeNull()
    expect(hexOfId(b64('0011'), 8)).toBeNull()
  })
})

describe('normalizeTrace', () => {
  it('reads 19-digit nanoseconds exactly and reports offsets and durations in milliseconds', () => {
    // Scenario: a nanosecond epoch exceeds 2^53, so a float would lose the low digits.
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: [
            span({ id: 'aaaaaaaaaaaaaaaa', start: T0 }),
            span({ id: 'bbbbbbbbbbbbbbbb', parent: 'aaaaaaaaaaaaaaaa', start: T0 + 2_500_000n })
          ]
        }
      ]),
      TRACE,
      open
    )
    expect(view?.traceId).toBe(TRACE)
    expect(view?.startTimeMs).toBe(1_700_000_000_123)
    expect(view?.durationMs).toBe(7.5)
    expect(
      view?.spans.map((s) => [s.spanId, s.parentSpanId, s.startOffsetMs, s.durationMs])
    ).toEqual([
      ['aaaaaaaaaaaaaaaa', null, 0, 5],
      ['bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 2.5, 5]
    ])
  })

  it('does not report an unset span as ok, and maps a numeric or string status', () => {
    // Scenario: unset means nobody decided; only code 1 is ok.
    const statuses = [
      undefined,
      {},
      { code: 'STATUS_CODE_UNSET' },
      { code: 0 },
      { code: 'STATUS_CODE_OK' },
      { code: 1 },
      { code: 'STATUS_CODE_ERROR' },
      { code: 2 },
      { code: 'weird' }
    ]
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: statuses.map((status, index) =>
            span({ id: `00000000000000${String(index).padStart(2, '0')}`, status })
          )
        }
      ]),
      TRACE,
      open
    )
    expect(view?.spans.map((s) => s.status)).toEqual([
      'unset',
      'unset',
      'unset',
      'unset',
      'ok',
      'ok',
      'error',
      'error',
      'unset'
    ])
  })

  it('maps span kinds to lowercase words', () => {
    // Scenario: SPAN_KIND_SERVER becomes server; a number maps the same; anything else is unspecified.
    const kinds = ['SPAN_KIND_SERVER', 'SPAN_KIND_CLIENT', 2, 4, 5, 'SPAN_KIND_INTERNAL', 'x', 99]
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: kinds.map((kind, index) =>
            span({ id: `00000000000000${String(index).padStart(2, '0')}`, kind })
          )
        }
      ]),
      TRACE,
      open
    )
    expect(view?.spans.map((s) => s.kind)).toEqual([
      'server',
      'client',
      'server',
      'producer',
      'consumer',
      'internal',
      'unspecified',
      'unspecified'
    ])
  })

  it('orders spans by start offset, then by name, then by id', () => {
    // Scenario: the order is deterministic whatever the store sent.
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: [
            span({ id: '0000000000000003', name: 'b', start: T0 + 1_000_000n }),
            span({ id: '0000000000000002', name: 'b', start: T0 }),
            span({ id: '0000000000000001', name: 'b', start: T0 }),
            span({ id: '0000000000000004', name: 'a', start: T0 })
          ]
        }
      ]),
      TRACE,
      open
    )
    expect(view?.spans.map((s) => s.spanId)).toEqual([
      '0000000000000004',
      '0000000000000001',
      '0000000000000002',
      '0000000000000003'
    ])
  })

  it('flattens the attribute union to capped strings and survives a hostile key', () => {
    // Scenario: every OTLP value kind becomes a string; __proto__ is data, not a prototype.
    const small = resolveAdminOptions({ maxAttributes: 7, maxAttributeValueChars: 6 })
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: [
            span({
              attributes: [
                str('s', 'abcdefghij'),
                { key: 'i', value: { intValue: '12345678901234567' } },
                { key: 'd', value: { doubleValue: 1.5 } },
                { key: 'b', value: { boolValue: true } },
                {
                  key: 'a',
                  value: { arrayValue: { values: [{ stringValue: 'x' }, { intValue: '2' }] } }
                },
                { key: 'k', value: { kvlistValue: { values: [str('q', 'v')] } } },
                { key: '__proto__', value: { stringValue: 'p' } },
                { key: 'late', value: { stringValue: 'dropped' } },
                { key: 'n', value: {} },
                { value: { stringValue: 'nokey' } },
                'junk'
              ]
            })
          ]
        }
      ]),
      TRACE,
      small
    )
    const attributes = view?.spans[0]?.attributes
    expect(Object.keys(attributes ?? {})).toEqual(['s', 'i', 'd', 'b', 'a', 'k', '__proto__'])
    expect(attributes?.['s']).toBe('abcdef')
    expect(attributes?.['i']).toBe('123456')
    expect(attributes?.['d']).toBe('1.5')
    expect(attributes?.['b']).toBe('true')
    expect(attributes?.['a']).toBe('["x","')
    expect(attributes?.['k']).toBe('{"q":"')
    expect(Object.getPrototypeOf(attributes)).not.toEqual({ p: 'p' })
    expect(Object.hasOwn(attributes ?? {}, '__proto__')).toBe(true)
  })

  it('redacts and masks attributes on the way out', () => {
    // Scenario: query strings, client addresses and redis payloads never leave through a read.
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: [
            span({
              attributes: [
                str('url.query', 'token=1'),
                str('url.full', 'http://x/p?token=1'),
                str('client.address', '10.1.2.3'),
                str('db.system', 'redis'),
                str('db.statement', 'SET k v')
              ]
            })
          ]
        }
      ]),
      TRACE,
      open
    )
    expect(view?.spans[0]?.attributes).toEqual({
      'url.query': '[redacted]',
      'url.full': 'http://x/p',
      'client.address': '10.1.2.x',
      'db.system': 'redis',
      'db.statement': 'SET'
    })
  })

  it('judges a Redis statement by every attribute of the span, not only the ones kept', () => {
    // Scenario: with maxAttributes 1 the statement is kept and db.system is cut; the payload must still go.
    const capped = resolveAdminOptions({ maxAttributes: 1 })
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: [
            span({ attributes: [str('db.statement', 'SET key secret'), str('db.system', 'redis')] })
          ]
        }
      ]),
      TRACE,
      capped
    )
    expect(view?.spans[0]?.attributes).toEqual({ 'db.statement': 'SET' })
  })

  it('returns only the service name of the resource, never its other attributes', () => {
    // Scenario: resource attributes can carry hosts, pods and environment.
    const view = normalizeTrace(
      body([
        { attrs: svc('api', [str('host.name', 'h1'), str('k8s.pod.name', 'p1')]), spans: [span()] }
      ]),
      TRACE,
      open
    )
    expect(view?.spans[0]?.service).toBe('api')
    expect(JSON.stringify(view)).not.toMatch(/h1|p1|host\.name/)
  })

  it('has a null service when the resource names none', () => {
    // Scenario: a resource without service.name is still returned.
    const view = normalizeTrace(body([{ attrs: [], spans: [span()] }]), TRACE, open)
    expect(view?.spans[0]?.service).toBeNull()
  })

  it('drops exception events by default and keeps them, with the stack, when asked', () => {
    // Scenario: stack traces name files and can carry data.
    const events = [
      {
        name: 'exception',
        timeUnixNano: (T0 + 1_000_000n).toString(),
        attributes: [str('exception.stacktrace', 'at x')]
      },
      { name: 'retry', timeUnixNano: (T0 + 3_000_000n).toString(), attributes: [str('n', '1')] }
    ]
    const input = body([{ attrs: svc('api'), spans: [span({ events })] }])
    expect(normalizeTrace(input, TRACE, open)?.spans[0]?.events).toEqual([
      { name: 'retry', offsetMs: 3, attributes: { n: '1' } }
    ])
    const kept = normalizeTrace(input, TRACE, resolveAdminOptions({ includeExceptionStacks: true }))
    expect(kept?.spans[0]?.events.map((e) => e.name)).toEqual(['exception', 'retry'])
    expect(kept?.spans[0]?.events[0]?.attributes).toEqual({ 'exception.stacktrace': 'at x' })
  })

  it('caps events and skips malformed ones', () => {
    // Scenario: maxEvents bounds the output; an event without a name or time is dropped.
    const events = [
      { name: 'e1', timeUnixNano: T0.toString() },
      { name: 'e2', timeUnixNano: T0.toString() },
      { name: 'e3', timeUnixNano: T0.toString() },
      { timeUnixNano: T0.toString() },
      { name: 'x', timeUnixNano: 'abc' },
      'junk'
    ]
    const view = normalizeTrace(
      body([{ attrs: svc('api'), spans: [span({ events })] }]),
      TRACE,
      resolveAdminOptions({ maxEvents: 2 })
    )
    expect(view?.spans[0]?.events.map((e) => e.name)).toEqual(['e1', 'e2'])
  })

  it('keeps only spans in scope, and answers like a missing trace when none is', () => {
    // Scenario: a two-service trace; the selector hides the other tenant's spans completely.
    const input = body([
      {
        attrs: svc('api', [str('service.namespace', 'shop')]),
        spans: [span({ id: 'aaaaaaaaaaaaaaaa', name: 'mine' })]
      },
      {
        attrs: svc('billing', [str('service.namespace', 'other')]),
        spans: [span({ id: 'bbbbbbbbbbbbbbbb', name: 'theirs' })]
      }
    ])
    const scoped = resolveAdminOptions({ selector: { 'service.namespace': 'shop' } })
    const view = normalizeTrace(input, TRACE, scoped)
    expect(view?.spans.map((s) => s.name)).toEqual(['mine'])
    expect(view?.totalSpans).toBe(1)
    expect(JSON.stringify(view)).not.toMatch(/theirs|billing|bbbbbbbb/)
    const none = resolveAdminOptions({ selector: { 'service.namespace': 'nobody' } })
    expect(normalizeTrace(input, TRACE, none)).toBeUndefined()
    const sameNumber = resolveAdminOptions({ selector: { 'x.count': '5' } })
    const numeric = body([
      {
        attrs: [str('service.name', 'a'), { key: 'x.count', value: { intValue: '5' } }],
        spans: [span()]
      }
    ])
    expect(normalizeTrace(numeric, TRACE, sameNumber)?.spans).toHaveLength(1)
  })

  it('does not let a selector key match an inherited property', () => {
    // Scenario: the resource attribute map is read with hasOwn.
    const input = body([{ attrs: svc('api'), spans: [span()] }])
    const scoped = resolveAdminOptions({ selector: { constructor: 'Object' } })
    expect(normalizeTrace(input, TRACE, scoped)).toBeUndefined()
  })

  it('returns the first maxSpans in order with isPartial and the total', () => {
    // Scenario: the cap bounds the output; the count says how much was left out.
    const spans = [3, 1, 2].map((n) =>
      span({ id: `000000000000000${n}`, name: `s${n}`, start: T0 + BigInt(n) * 1_000_000n })
    )
    const view = normalizeTrace(
      body([{ attrs: svc('api'), spans }]),
      TRACE,
      resolveAdminOptions({ maxSpans: 2 })
    )
    expect(view?.spans.map((s) => s.name)).toEqual(['s1', 's2'])
    expect(view?.isPartial).toBe(true)
    expect(view?.totalSpans).toBe(3)
    expect(normalizeTrace(body([{ attrs: svc('api'), spans }]), TRACE, open)?.isPartial).toBe(false)
  })

  it.each([
    ['no body', undefined],
    ['a body that is not an object', 'x'],
    ['no trace', {}],
    ['no resource spans', { trace: {} }],
    ['an empty trace', { trace: { resourceSpans: [] } }],
    [
      'a trace still being ingested',
      { ...(body([{ attrs: svc('api'), spans: [span()] }]) as object), status: 'PARTIAL' }
    ]
  ])('answers undefined (not found) for %s', (_label, input) => {
    // Scenario: absent, empty and still-ingesting traces are indistinguishable to the caller.
    expect(normalizeTrace(input, TRACE, open)).toBeUndefined()
  })

  it('skips malformed spans and resources without failing', () => {
    // Scenario: one bad span does not hide the good ones.
    const input = {
      trace: {
        resourceSpans: [
          'junk',
          { resource: 5, scopeSpans: 'x' },
          {
            scopeSpans: [
              5,
              { spans: 'x' },
              {
                spans: [
                  'junk',
                  { spanId: b64('00f067aa0ba902b7') },
                  { spanId: '!!', startTimeUnixNano: '1', endTimeUnixNano: '2' },
                  {
                    spanId: b64('00f067aa0ba902b7'),
                    name: 5,
                    startTimeUnixNano: '1',
                    endTimeUnixNano: '2'
                  },
                  {
                    spanId: b64('00f067aa0ba902b7'),
                    name: 'ok',
                    startTimeUnixNano: '5',
                    endTimeUnixNano: '2'
                  },
                  span()
                ]
              }
            ]
          }
        ]
      }
    }
    expect(normalizeTrace(input, TRACE, open)?.spans).toHaveLength(1)
  })

  it('treats a missing parent id as a root and a bad one as a root too', () => {
    // Scenario: only a valid 8-byte parent id is kept.
    const view = normalizeTrace(
      body([{ attrs: svc('api'), spans: [{ ...(span() as object), parentSpanId: '!!' }] }]),
      TRACE,
      open
    )
    expect(view?.spans[0]?.parentSpanId).toBeNull()
  })
})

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
        startTimeMs: 1_700_000_000_123,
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
      startTimeMs: null,
      durationMs: null,
      spanCount: 2,
      hasError: null
    })
    expect(normalizeSearch({ traces: [hit] }, false, false)[0]).toMatchObject({
      startTimeMs: 1_700_000_000_123,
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

describe('id spellings', () => {
  it('accepts only whole hex ids and whole base64 ids', () => {
    // Scenario: junk before or after a valid-looking id must refuse the id, not be skipped over.
    const padded = b64('00f067aa0ba902b7')
    expect(padTraceId('g1')).toBeNull()
    expect(padTraceId('1g')).toBeNull()
    expect(hexOfId('zzzzzzzzzzzzzzz1', 8)).toBeNull()
    expect(hexOfId('1zzzzzzzzzzzzzzz', 8)).toBeNull()
    expect(hexOfId(`${padded}!`, 8)).toBeNull()
    expect(hexOfId(`!${padded}`, 8)).toBeNull()
    expect(hexOfId(padded, 8)).toBe('00f067aa0ba902b7')
  })

  it('does not take a hex string of the wrong length as an id', () => {
    // Scenario: hex that is not exactly bytes * 2 characters is read as base64 and has the wrong size.
    expect(hexOfId('abcd', 8)).toBeNull()
    expect(hexOfId('00f067aa0ba902b7', 16)).toBeNull()
    expect(hexOfId('', 0)).toBeNull()
  })
})

describe('nanosecond times', () => {
  const startOf = (value: unknown): number | null | undefined =>
    normalizeSearch({ traces: [{ traceID: TRACE, startTimeUnixNano: value }] }, false, false)[0]
      ?.startTimeMs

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
    expect(startOf(5_000_000)).toBe(5)
    expect(startOf('12345678901234567890')).toBe(12_345_678_901_234)
  })
})

describe('body shape guards', () => {
  const valid = body([{ attrs: svc('api'), spans: [span()] }]) as { trace: object }

  it('answers undefined unless the body and its trace are plain objects', () => {
    // Scenario: null, arrays and functions are not objects of the store's JSON, whatever they carry.
    expect(normalizeTrace(valid, TRACE, open)).toBeDefined()
    expect(normalizeTrace(null, TRACE, open)).toBeUndefined()
    expect(normalizeTrace({ trace: null }, TRACE, open)).toBeUndefined()
    expect(normalizeTrace(Object.assign([], valid), TRACE, open)).toBeUndefined()
    expect(normalizeTrace({ trace: Object.assign([], valid.trace) }, TRACE, open)).toBeUndefined()
    expect(
      normalizeTrace(
        Object.assign(() => undefined, valid),
        TRACE,
        open
      )
    ).toBeUndefined()
  })
})

describe('attribute unions', () => {
  const attributesOf = (attributes: unknown[]): Record<string, string> | undefined =>
    normalizeTrace(body([{ attrs: svc('api'), spans: [span({ attributes })] }]), TRACE, open)
      ?.spans[0]?.attributes

  it('reads bytes and empty containers, and drops a union that holds nothing', () => {
    // Scenario: bytesValue is kept as text; a missing list is an empty one; an unreadable value is no attribute.
    expect(
      attributesOf([
        { key: 'raw', value: { bytesValue: 'YWJj' } },
        { key: 'arr', value: { arrayValue: {} } },
        { key: 'arr2', value: { arrayValue: { values: 'x' } } },
        { key: 'none', value: {} },
        { key: 'badlist', value: { kvlistValue: 'x' } }
      ])
    ).toEqual({ raw: 'YWJj', arr: '[]', arr2: '[]' })
  })

  it('skips unusable pairs of a key-value list', () => {
    // Scenario: a pair without a string key or a readable value is left out and cannot erase another.
    expect(
      attributesOf([
        {
          key: 'kv',
          value: {
            kvlistValue: {
              values: [
                str('q', 'v'),
                str('k', 'a'),
                { value: { stringValue: 'nokey' } },
                { key: 5, value: { stringValue: 'num' } },
                { key: 'k', value: {} }
              ]
            }
          }
        }
      ])
    ).toEqual({ kv: '{"q":"v","k":"a"}' })
  })

  it('drops empty keys and keeps the first of a repeated key', () => {
    // Scenario: an attribute list names each key once; the first value wins.
    expect(
      attributesOf([str('', 'x'), str('dup', 'first'), str('dup', 'second'), str('after', '1')])
    ).toEqual({ dup: 'first', after: '1' })
  })
})

describe('kinds and ordering', () => {
  const orderOf = (spans: unknown[]): string[] | undefined =>
    normalizeTrace(body([{ attrs: svc('api'), spans }]), TRACE, open)?.spans.map((s) => s.name)

  it('reads kind 0 and refuses names that are not a prefixed kind', () => {
    // Scenario: only SPAN_KIND_ plus a known word is a kind; the prefix is not optional.
    const kinds = [
      0,
      'SPAN_KIND_BOGUS',
      'SPAN_KIND_UNSPECIFIED',
      'abcdefghijserver',
      'SPAN_KIND_CONSUMER'
    ]
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: kinds.map((kind, index) => span({ id: `000000000000000${index}`, kind }))
        }
      ]),
      TRACE,
      open
    )
    expect(view?.spans.map((s) => s.kind)).toEqual([
      'unspecified',
      'unspecified',
      'unspecified',
      'unspecified',
      'consumer'
    ])
  })

  it('orders by start before name, and by name whatever order the store sent', () => {
    // Scenario: an earlier start wins over a smaller name; equal starts fall back to the name.
    expect(
      orderOf([
        span({ id: '0000000000000001', name: 'a', start: T0 + 1_000_000n }),
        span({ id: '0000000000000002', name: 'z', start: T0 })
      ])
    ).toEqual(['z', 'a'])
    const named = ['a', 'b', 'c'].map((name, index) =>
      span({ id: `000000000000000${index}`, name })
    )
    expect(orderOf(named)).toEqual(['a', 'b', 'c'])
    expect(orderOf([...named].reverse())).toEqual(['a', 'b', 'c'])
  })

  it('keeps a span that ends the moment it starts, and measures to the latest end', () => {
    // Scenario: a zero-length span is valid; the trace lasts until the latest end, not the last start.
    const view = normalizeTrace(
      body([
        {
          attrs: svc('api'),
          spans: [
            span({ id: '0000000000000001', start: T0, end: T0 + 10_000_000n }),
            span({ id: '0000000000000002', start: T0 + 1_000_000n, end: T0 + 1_000_000n })
          ]
        }
      ]),
      TRACE,
      open
    )
    expect(view?.spans.map((s) => s.durationMs)).toEqual([10, 0])
    expect(view?.durationMs).toBe(10)
  })
})

describe('events and counts', () => {
  it('drops an event without a name', () => {
    // Scenario: an empty event name is as useless as a missing one.
    const events = [
      { name: '', timeUnixNano: T0.toString() },
      { name: 'ok', timeUnixNano: T0.toString() }
    ]
    const view = normalizeTrace(
      body([{ attrs: svc('api'), spans: [span({ events })] }]),
      TRACE,
      open
    )
    expect(view?.spans[0]?.events.map((e) => e.name)).toEqual(['ok'])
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
