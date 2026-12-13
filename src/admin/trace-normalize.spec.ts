/**
 * @fileoverview Tests how a store answer becomes a trace view: ids, 19-digit
 * nanoseconds, status, kinds, attribute flattening, scope, caps and ordering.
 * @layer admin
 */
import { resolveAdminOptions, type ResolvedAdminOptions } from './admin-options'
import { hexOfId, normalizeTrace, padTraceId } from './trace-normalize'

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
    expect(view?.startedAt).toBe('2023-11-14T22:13:20.123Z')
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

  it('keeps the place of an array item it cannot read', () => {
    // Scenario: an item with no value field becomes null, so later items do not shift position.
    const value = { arrayValue: { values: [{ stringValue: 'a' }, {}, { intValue: '2' }] } }
    expect(attributesOf([{ key: 'mixed', value }])?.['mixed']).toBe('["a",null,"2"]')
  })

  const nested = (depth: number, wrap: (inner: unknown) => unknown): unknown => {
    let value: unknown = { stringValue: '"' }
    for (let level = 0; level < depth; level += 1) value = wrap(value)
    return value
  }
  const inArray = (inner: unknown): unknown => ({ arrayValue: { values: [inner] } })
  const inList = (inner: unknown): unknown => ({
    kvlistValue: { values: [{ key: 'k', value: inner }] }
  })
  const read = (value: unknown): string | undefined =>
    attributesOf([{ key: 'deep', value }])?.['deep']

  it('writes nested arrays and key-value lists as one JSON text', () => {
    // Scenario: a container inside a container is escaped once, not once per level.
    expect(read(inArray(inList(inArray({ stringValue: '"' }))))).toBe('[{"k":["\\""]}]')
  })

  it.each([
    [
      'arrays',
      inArray,
      '['.repeat(8) + '"\\""' + ']'.repeat(8),
      '['.repeat(8) + 'null' + ']'.repeat(8)
    ],
    [
      'key-value lists',
      inList,
      '{"k":'.repeat(8) + '"\\""' + '}'.repeat(8),
      '{"k":'.repeat(7) + '{}' + '}'.repeat(7)
    ]
  ])('reads eight levels of %s and nothing below them', (_kind, wrap, whole, cut) => {
    // Scenario: store data cannot choose how much work or stack a read takes.
    expect(read(nested(8, wrap))).toBe(whole)
    expect(read(nested(9, wrap))).toBe(cut)
    expect(read(nested(20, wrap))).toBe(cut)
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
})

describe('a structured value under a key that is redacted as text', () => {
  const list = { arrayValue: { values: [{ stringValue: 'SET' }, { stringValue: 'private-key' }] } }
  const pairs = { kvlistValue: { values: [str('query', 'token=private')] } }

  const read = (system: string, key: string, value: unknown): string | undefined => {
    const attributes = [str('db.system', system), { key, value }]
    const answer = body([{ attrs: svc('api'), spans: [span({ attributes })] }])
    return normalizeTrace(answer, TRACE, open)?.spans[0]?.attributes[key]
  }

  it.each([
    ['db.query.text', list],
    ['db.statement', pairs],
    ['db.statement', { bytesValue: 'U0VUIGsgdg' }],
    ['url.full', pairs],
    ['http.target', list],
    [
      'client.address',
      { arrayValue: { values: [{ stringValue: '203.0.113.7' }, { stringValue: '198.51.100.9' }] } }
    ],
    ['network.peer.address', { kvlistValue: { values: [str('ip', '203.0.113.7')] } }],
    ['net.peer.ip', { bytesValue: 'MjAzLjAuMTEzLjc=' }]
  ])('redacts %s held as %j', (key, value) => {
    // Scenario: the rules read text, so a value the store held as anything else is not returned.
    expect(read('redis', key, value)).toBe('[redacted]')
  })

  it('leaves a structured statement of another store and any other attribute as JSON', () => {
    // Scenario: only the keys with a text rule lose a structured value.
    expect(read('mongodb', 'db.query.text', list)).toBe('["SET","private-key"]')
    expect(read('redis', 'app.items', list)).toBe('["SET","private-key"]')
  })
})

describe('a statement on an event', () => {
  const read = (spanSystem: string, eventAttributes: unknown[]): string | undefined => {
    const events = [{ name: 'query', timeUnixNano: T0.toString(), attributes: eventAttributes }]
    const spans = [span({ attributes: [str('db.system', spanSystem)], events })]
    const view = normalizeTrace(body([{ attrs: svc('api'), spans }]), TRACE, open)
    return view?.spans[0]?.events[0]?.attributes['db.statement']
  }

  const statement = str('db.statement', 'SET k secret')

  it('is reduced when its span says Redis', () => {
    // Scenario: the event carries the statement and leaves the system to its span.
    expect(read('REDIS', [statement])).toBe('SET')
  })

  it('is reduced when the event says Redis and the span does not', () => {
    // Scenario: either declaration counts.
    expect(read('mysql', [str('db.system', 'redis'), statement])).toBe('SET')
  })

  it('is reduced when the span says Redis and the event says otherwise', () => {
    // Scenario: an event does not override a Redis span.
    expect(read('redis', [str('db.system', 'mysql'), statement])).toBe('SET')
  })

  it('is returned when neither says Redis', () => {
    // Scenario: a statement not known to be Redis is left as it is.
    expect(read('mysql', [statement])).toBe('SET k secret')
  })
})
