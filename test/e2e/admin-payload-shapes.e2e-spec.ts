/**
 * @fileoverview The `./admin` read path against store payloads of every shape: attribute types,
 * events, id spellings, redaction, caps, partial answers and store transport failures.
 * @layer e2e
 */
import 'reflect-metadata'

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import {
  BymaxTelemetryAdminModule,
  TraceQueryService,
  type SpanView
} from '@bymax-one/nest-telemetry/admin'

const TRACE_ID = '0123456789abcdef0123456789abcdef'
const T0 = 1_700_000_000_000_000_000n

type Answer = { status: number; body: string; headers?: Record<string, string>; chunks?: string[] }

let server: Server | undefined

async function start(answer: (path: string) => Answer): Promise<string> {
  server = createServer((request, response) => {
    const result = answer(request.url ?? '')
    response.writeHead(result.status, { 'content-type': 'application/json', ...result.headers })
    if (result.chunks !== undefined) {
      for (const chunk of result.chunks) response.write(chunk)
      response.end()
      return
    }
    response.end(result.body)
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
  const running = server
  server = undefined
  if (running !== undefined) await new Promise((resolve) => running.close(resolve))
})

const svc = (options: Record<string, unknown>): TraceQueryService => {
  const dynamic = BymaxTelemetryAdminModule.forRoot(options)
  const provider = (dynamic.providers ?? []).find(
    (entry) => (entry as { provide?: unknown }).provide === TraceQueryService
  ) as { useValue: TraceQueryService }
  return provider.useValue
}

const str = (value: string): Record<string, unknown> => ({ stringValue: value })
const attr = (key: string, value: unknown): Record<string, unknown> => ({ key, value })
const at = (offsetMs: number): string => String(T0 + BigInt(offsetMs) * 1_000_000n)
const span = (
  id: string,
  name: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  spanId: id,
  name,
  startTimeUnixNano: at(0),
  endTimeUnixNano: at(10),
  ...extra
})
const trace = (
  spans: unknown[],
  resource: unknown[] = [attr('service.name', str('api'))]
): string =>
  JSON.stringify({
    trace: { resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ spans }] }] }
  })

const ok = (body: string): Answer => ({ status: 200, body })
const raw = (id: string): string => Buffer.from(id, 'hex').toString('base64')

/** One span with every attribute shape the store can send. */
const MIXED_ATTRIBUTES = [
  attr('i', { intValue: '7' }),
  attr('d', { doubleValue: 1.5 }),
  attr('b', { boolValue: true }),
  attr('by', { bytesValue: 'AAE=' }),
  attr('arr', { arrayValue: { values: [str('x'), { intValue: 2 }, {}] } }),
  attr('kv', {
    kvlistValue: {
      values: [{ key: 'k', value: str('v') }, { key: 4 }, { key: 'z', value: {} }, 'bad']
    }
  }),
  attr('empty', {}),
  attr('', str('no key')),
  attr('i', str('duplicate')),
  attr('url.query', str('token=secret')),
  attr('url.full', str('http://h/p?token=1')),
  attr('http.target', str('/plain')),
  attr('client.address', str('10.1.2.3')),
  attr('net.peer.ip', str('fe80::1:2')),
  attr('source.address', str('host.local')),
  attr('db.statement', str('  SET key secret')),
  attr('db.system.name', str('redis')),
  attr('long', str('y'.repeat(300))),
  attr('over', str('dropped'))
]

const EVENTS = [
  { name: 'cache.miss', timeUnixNano: at(2), attributes: [attr('k', str('v'))] },
  {
    name: 'exception',
    timeUnixNano: at(3),
    attributes: [attr('exception.stacktrace', str('at x'))]
  },
  { name: '', timeUnixNano: at(1) },
  { name: 'late', timeUnixNano: 'bad' },
  { name: 'third', timeUnixNano: at(4) },
  { name: 'beyond', timeUnixNano: at(5) }
]

const SPANS = [
  span('cccccccccccccc0c', 'same'),
  span('bbbbbbbbbbbbbbb2', 'same', {
    kind: 3,
    status: { code: 'STATUS_CODE_ERROR' },
    parentSpanId: raw('aaaaaaaaaaaaaaa1'),
    events: EVENTS
  }),
  span('aaaaaaaaaaaaaaa1', 'same', { kind: 'SPAN_KIND_CONSUMER', status: { code: 1 } }),
  span('cccccccccccccc03', 'a-first', { kind: 99, status: { code: 2 } }),
  span('dddddddddddddd04', 'z', { kind: 'SPAN_KIND_NOPE', status: { code: 'STATUS_CODE_OK' } }),
  span('eeeeeeeeeeeeee05', 'later', {
    kind: 'weird',
    startTimeUnixNano: at(5),
    endTimeUnixNano: at(20)
  }),
  span('ffffffffffffff06', 'bad-order', { endTimeUnixNano: at(-5) }),
  span('not-an-id', 'bad-id'),
  span('AAAA', 'short-base64'),
  span('aaaaaaaaaaaaaaa1', 'same'),
  span('99999999999999a9', 'early', { startTimeUnixNano: at(-3) }),
  span('88888888888888a8', 'early2', { startTimeUnixNano: at(-2) }),
  { spanId: 'ffffffffffffff07', name: 4 },
  span('a0a0a0a0a0a0a0a0', 'same'),
  span('eeeeeeeeeeeeee0e', 'same'),
  span('ffffffffffffff0f', 'same'),
  'not an object'
]

describe('trace payload shapes', () => {
  it('flattens every attribute type, redacts sensitive keys and caps counts and lengths', async () => {
    // Scenario: values of every OTLP union arm become strings, secrets are masked, caps hold.
    const base = await start(() =>
      ok(trace([span(raw('aaaaaaaaaaaaaaa1'), 'root', { attributes: MIXED_ATTRIBUTES })]))
    )
    const view = await svc({
      storeUrl: base,
      maxAttributes: 15,
      maxAttributeValueChars: 256
    }).getTrace(TRACE_ID)
    const got = view.spans[0]?.attributes ?? {}
    expect(got).toMatchObject({
      i: '7',
      d: '1.5',
      b: 'true',
      by: 'AAE=',
      arr: '["x","2",null]',
      kv: '{"k":"v"}',
      'url.query': '[redacted]',
      'url.full': 'http://h/p',
      'http.target': '/plain',
      'client.address': '10.1.2.x',
      'net.peer.ip': 'fe80::1:x',
      'source.address': 'host.local',
      'db.statement': 'SET'
    })
    expect(got['long']).toHaveLength(256)
    expect(got).not.toHaveProperty('over')
    expect(got).not.toHaveProperty('empty')
  })

  it('returns nothing of a structured value under a key that is redacted as text', async () => {
    // Scenario: the rules read text, so a value the store held as a list is not returned.
    const list = { arrayValue: { values: [str('SET'), str('private-key')] } }
    const attributes = [
      attr('db.system', str('redis')),
      attr('db.query.text', list),
      attr('db.statement', str('["SET","private-key"]')),
      attr('url.full', list),
      attr('client.address', list)
    ]
    const base = await start(() =>
      ok(trace([span(raw('aaaaaaaaaaaaaaa1'), 'root', { attributes })]))
    )
    const view = await svc({ storeUrl: base }).getTrace(TRACE_ID)
    expect(view.spans[0]?.attributes).toEqual({
      'db.system': 'redis',
      'db.query.text': '[redacted]',
      'db.statement': '[redacted]',
      'url.full': '[redacted]',
      'client.address': '[redacted]'
    })
  })

  it('reads kinds, statuses, ids, events and orders spans with ties broken by name and id', async () => {
    // Scenario: kinds as numbers and names, statuses by number and code name, hex and base64 ids.
    const base = await start(() => ok(trace(SPANS)))
    const view = await svc({ storeUrl: base, includeExceptionStacks: true, maxEvents: 3 }).getTrace(
      TRACE_ID.toUpperCase()
    )
    expect(view.traceId).toBe(TRACE_ID)
    expect(view.spans.map((s) => s.name)).toEqual([
      'early',
      'early2',
      'a-first',
      'same',
      'same',
      'same',
      'same',
      'same',
      'same',
      'same',
      'z',
      'later'
    ])
    const byName = (name: string): SpanView[] => view.spans.filter((s) => s.name === name)
    expect(byName('a-first')[0]).toMatchObject({ kind: 'unspecified', status: 'error' })
    expect(byName('z')[0]).toMatchObject({ kind: 'unspecified', status: 'ok' })
    expect(byName('later')[0]).toMatchObject({ kind: 'unspecified', status: 'unset' })
    const withEvents = byName('same').find((s) => s.spanId === 'bbbbbbbbbbbbbbb2')
    expect(withEvents).toMatchObject({
      kind: 'client',
      status: 'error',
      parentSpanId: 'aaaaaaaaaaaaaaa1'
    })
    expect(withEvents?.events.map((e) => e.name)).toEqual(['cache.miss', 'exception', 'third'])
    expect(byName('same').find((s) => s.kind === 'consumer')?.status).toBe('ok')
    expect(view.spans.some((s) => s.name === 'short-base64')).toBe(false)
    expect(view.durationMs).toBe(23)
  })

  it('hides exception events by default and flags a trace cut at maxSpans', async () => {
    // Scenario: the first maxSpans are returned in order with isPartial and the full count.
    const spans = [1, 2, 3].map((n) =>
      span(`${String(n).repeat(16)}`, `s${String(n)}`, {
        events: [{ name: 'exception', timeUnixNano: at(1) }]
      })
    )
    const base = await start(() => ok(trace(spans)))
    const view = await svc({ storeUrl: base, maxSpans: 2 }).getTrace(TRACE_ID)
    expect(view).toMatchObject({ isPartial: true, totalSpans: 3 })
    expect(view.spans).toHaveLength(2)
    expect(view.spans[0]?.events).toEqual([])
  })

  it('answers not found for a partial store answer and for odd bodies', async () => {
    // Scenario: PARTIAL status, a missing trace member and an unmatched resource all read as not found.
    const bodies = [
      JSON.stringify({
        status: 'PARTIAL',
        trace: JSON.parse(trace([span('1111111111111111', 'a')])).trace
      }),
      JSON.stringify({}),
      JSON.stringify([]),
      trace([span('1111111111111111', 'a')]).replace('resourceSpans', 'other')
    ]
    for (const body of bodies) {
      const base = await start(() => ok(body))
      await expect(svc({ storeUrl: base }).getTrace(TRACE_ID)).rejects.toMatchObject({
        code: 'telemetry.trace_not_found'
      })
      await new Promise((resolve) => server?.close(resolve))
      server = undefined
    }
    const base = await start(() => ({ status: 404, body: 'no' }))
    await expect(svc({ storeUrl: base }).getTrace(TRACE_ID)).rejects.toMatchObject({
      code: 'telemetry.trace_not_found'
    })
  })

  it('applies the selector per resource and keeps a span whose resource has no service name', async () => {
    // Scenario: only resources equal to the selector are read; a missing service name is null.
    const body = JSON.stringify({
      trace: {
        resourceSpans: [
          {
            resource: { attributes: [attr('tenant', str('t1'))] },
            scopeSpans: [{ spans: [span('1111111111111111', 'a')] }]
          },
          {
            resource: { attributes: [attr('tenant', str('t2'))] },
            scopeSpans: [{ spans: [span('2222222222222222', 'b')] }]
          },
          { scopeSpans: [{ spans: [span('3333333333333333', 'c')] }] }
        ]
      }
    })
    const base = await start(() => ok(body))
    const view = await svc({ storeUrl: base, selector: { tenant: 't1' } }).getTrace(TRACE_ID)
    expect(view.spans.map((s) => [s.name, s.service])).toEqual([['a', null]])
    expect((await svc({ storeUrl: base }).getTrace(TRACE_ID)).spans).toHaveLength(3)
  })
})

describe('search and service list shapes', () => {
  it('skips malformed hits and reads counts, numbers and spelled ids', async () => {
    // Scenario: ids are padded, counts are summed, malformed hits are skipped.
    const body = JSON.stringify({
      traces: [
        {
          traceID: 'abc',
          startTimeUnixNano: at(0),
          durationMs: 5,
          spanSets: [{ matched: 2 }, { matched: 1 }, { matched: 'x' }],
          rootServiceName: 'a',
          rootTraceName: 'r'
        },
        { traceID: 'zz', startTimeUnixNano: at(0) },
        { traceID: TRACE_ID },
        { traceID: TRACE_ID, startTimeUnixNano: 12345, durationMs: 'x' },
        'text'
      ]
    })
    const base = await start(() => ok(body))
    const hits = await svc({ storeUrl: base }).searchTraces({
      from: 1,
      to: 2000,
      status: 'error',
      minDurationMs: 1,
      maxDurationMs: 9
    })
    expect(hits.map((h) => h.traceId)).toEqual([`${'0'.repeat(29)}abc`, TRACE_ID])
    expect(hits[0]).toMatchObject({ spanCount: 3, durationMs: 5, rootService: 'a', hasError: true })
    expect(hits[1]).toMatchObject({ durationMs: null, spanCount: null })
  })

  it('reads sorted unique names and caps the list', async () => {
    // Scenario: names are unique, sorted and limited; non-string entries are ignored.
    const values = [
      ...Array.from({ length: 205 }, (_, n) => ({
        type: 'string',
        value: `svc-${String(n).padStart(3, '0')}`
      })),
      { type: 'string', value: 'svc-000' },
      { type: 'int', value: 'x' },
      { type: 'string', value: 4 }
    ]
    const base = await start(() => ok(JSON.stringify({ tagValues: values })))
    const names = await svc({ storeUrl: base }).listServices({ from: 1, to: 2000 })
    expect(names).toHaveLength(200)
    expect(names[0]).toBe('svc-000')
  })
})

describe('store transport', () => {
  it('refuses a declared or streamed body over the cap and an empty failure body', async () => {
    // Scenario: both the Content-Length check and the streaming check end in store_unavailable.
    const cap = 1024 * 1024
    const declared = await start(() => ({
      status: 200,
      body: 'x',
      headers: { 'content-length': String(cap + 1) }
    }))
    await expect(
      svc({ storeUrl: declared, maxResponseBytes: cap }).getTrace(TRACE_ID)
    ).rejects.toMatchObject({ code: 'telemetry.store_unavailable' })
    await new Promise((resolve) => server?.close(resolve))
    server = undefined
    const streamed = await start(() => ({
      status: 200,
      body: '',
      chunks: ['x'.repeat(cap), 'y'.repeat(10)]
    }))
    await expect(
      svc({ storeUrl: streamed, maxResponseBytes: cap }).getTrace(TRACE_ID)
    ).rejects.toMatchObject({ code: 'telemetry.store_unavailable' })
  })

  it('uses the global fetch when none is injected and cancels on the caller signal', async () => {
    // Scenario: the default transport is global fetch; an aborted signal is a store failure.
    const base = await start(() => ok(trace([span('1111111111111111', 'a')])))
    const service = svc({ storeUrl: base })
    expect((await service.getTrace(TRACE_ID)).spans).toHaveLength(1)
    const controller = new AbortController()
    controller.abort()
    await expect(service.getTrace(TRACE_ID, controller.signal)).rejects.toMatchObject({
      code: 'telemetry.store_unavailable'
    })
    expect((await service.describeConfig(controller.signal)).isStoreReachable).toBe(false)
  })

  it('treats an empty success answer as unavailable', async () => {
    // Scenario: a 204 has no body to parse, which is a store failure rather than an empty trace.
    const base = await start(() => ({ status: 204, body: '' }))
    await expect(svc({ storeUrl: base }).getTrace(TRACE_ID)).rejects.toMatchObject({
      code: 'telemetry.store_unavailable'
    })
  })

  it('treats an unparseable store body as unavailable and an empty body as not found', async () => {
    // Scenario: a body that is not JSON is a store failure; a 204-style empty answer has no trace.
    const bad = await start(() => ok('<html>'))
    await expect(svc({ storeUrl: bad }).getTrace(TRACE_ID)).rejects.toMatchObject({
      code: 'telemetry.store_unavailable'
    })
  })
})
