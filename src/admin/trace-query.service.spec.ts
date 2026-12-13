/**
 * @fileoverview Tests the service: which paths it requests, the typed not-found, the id check and
 * describeConfig.
 * @layer admin
 */
import { resolveAdminOptions, ADMIN_CEILINGS, type AdminFetch } from './admin-options'
import { TraceQueryService } from './trace-query.service'
import { TraceQueryException } from './trace-query.exception'

const TRACE = '0af7651916cd43dd8448eb211c80319c'

function service(
  answers: (url: string) => Response,
  extra: Parameters<typeof resolveAdminOptions>[0] = {}
): { service: TraceQueryService; urls: string[] } {
  const urls: string[] = []
  const fetch: AdminFetch = (url) => {
    urls.push(url)
    return Promise.resolve(answers(url))
  }
  return {
    service: new TraceQueryService(
      resolveAdminOptions({ storeUrl: 'http://t:3200', fetch, ...extra })
    ),
    urls
  }
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status })

async function rejection(run: Promise<unknown>): Promise<TraceQueryException> {
  try {
    await run
  } catch (error) {
    return error as TraceQueryException
  }
  throw new Error('expected a rejection')
}

describe('TraceQueryService.searchTraces', () => {
  it('requests the search path with the one filter, the range and spss 1', async () => {
    // Scenario: the request carries only values this library built.
    const { service: svc, urls } = service(
      () => json({ traces: [{ traceID: TRACE, startTimeUnixNano: '1700000000000000000' }] }),
      {
        selector: { 'service.namespace': 'shop' }
      }
    )
    const hits = await svc.searchTraces({
      from: 1_700_000_000_000,
      to: 1_700_000_060_000,
      status: 'error'
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.hasError).toBe(true)
    const url = new URL(urls[0] ?? '')
    expect(url.pathname).toBe('/api/search')
    expect(url.searchParams.get('q')).toBe('{ resource.service.namespace="shop" && status=error }')
    expect(url.searchParams.get('start')).toBe('1700000000')
    expect(url.searchParams.get('end')).toBe('1700000060')
    expect(url.searchParams.get('limit')).toBe('20')
    expect(url.searchParams.get('spss')).toBe('1')
    expect(url.searchParams.has('minDuration')).toBe(false)
    expect(url.searchParams.has('maxDuration')).toBe(false)
  })

  it('sends the duration bounds when no selector scopes the search', async () => {
    // Scenario: without a selector the store's whole-trace duration is the caller's own data.
    const { service: svc, urls } = service(() => json({ traces: [] }))
    await svc.searchTraces({
      from: 1_700_000_000_000,
      to: 1_700_000_060_000,
      minDurationMs: 5,
      maxDurationMs: 90
    })
    const url = new URL(urls[0] ?? '')
    expect(url.searchParams.get('minDuration')).toBe('5ms')
    expect(url.searchParams.get('maxDuration')).toBe('90ms')
  })

  it('reports the trace root only when no selector narrows the search', async () => {
    // Scenario: the store names the root of the whole trace, so a scoped service withholds it.
    const body = {
      traces: [
        {
          traceID: TRACE,
          rootServiceName: 'api',
          rootTraceName: 'GET /',
          startTimeUnixNano: '1700000000000000000'
        }
      ]
    }
    const open = await service(() => json(body)).service.searchTraces({ from: 0, to: 1000 })
    const scoped = await service(() => json(body), {
      selector: { 'service.namespace': 'shop' }
    }).service.searchTraces({ from: 0, to: 1000 })
    expect(open[0]).toMatchObject({ rootService: 'api', rootName: 'GET /' })
    expect(scoped[0]).toMatchObject({ rootService: null, rootName: null })
  })

  it('sends maxDuration when asked and refuses before any request when the query is invalid', async () => {
    // Scenario: validation runs first; an invalid query costs the store nothing.
    const { service: svc, urls } = service(() => json({ traces: [] }))
    await svc.searchTraces({ from: 0, to: 1000, maxDurationMs: 9 })
    expect(new URL(urls[0] ?? '').searchParams.get('maxDuration')).toBe('9ms')
    expect((await rejection(svc.searchTraces({ from: 5, to: 1 }))).code).toBe(
      'telemetry.invalid_query'
    )
    expect(urls).toHaveLength(1)
  })
})

describe('TraceQueryService.listServices', () => {
  it('passes the same single filter as q and returns sorted names', async () => {
    // Scenario: the service list is narrowed by the selector in the store.
    const { service: svc, urls } = service(
      () =>
        json({
          tagValues: [
            { type: 'string', value: 'b' },
            { type: 'string', value: 'a' }
          ]
        }),
      { selector: { 'service.namespace': 'shop' } }
    )
    await expect(svc.listServices({ from: 0, to: 1000 })).resolves.toEqual(['a', 'b'])
    const url = new URL(urls[0] ?? '')
    expect(url.pathname).toBe('/api/v2/search/tag/resource.service.name/values')
    expect(url.searchParams.get('q')).toBe('{ resource.service.namespace="shop" }')
    expect(url.searchParams.get('limit')).toBe('200')
    expect(url.searchParams.get('start')).toBe('0')
    expect(url.searchParams.get('end')).toBe('1')
  })

  it('checks a selected service.name against listed data, never in the store query', async () => {
    // Scenario: the store echoes a service.name condition back without reading any data.
    const tagValues = [
      { type: 'string', value: 'billing' },
      { type: 'string', value: 'other' }
    ]
    for (const [selector, q] of [
      [{ tenant: 'a', 'service.name': 'billing' }, '{ resource.tenant="a" }'],
      [{ 'service.name': 'billing' }, null]
    ] as const) {
      const { service: svc, urls } = service(() => json({ tagValues }), { selector })
      await expect(svc.listServices({ from: 0, to: 1000 })).resolves.toEqual(['billing'])
      const url = new URL(urls[0] ?? '')
      expect(url.searchParams.get('q')).toBe(q)
      expect(url.searchParams.get('limit')).toBeNull()
    }
  })

  it('lists nothing when the selected service.name is not among the listed data', async () => {
    // Scenario: a tenant with no span of the selected service sees no service.
    const { service: svc } = service(
      () => json({ tagValues: [{ type: 'string', value: 'other' }] }),
      { selector: { tenant: 'a', 'service.name': 'billing' } }
    )
    await expect(svc.listServices({ from: 0, to: 1000 })).resolves.toEqual([])
  })

  it('validates its range like a search', async () => {
    // Scenario: a service list obeys the same window bound.
    const { service: svc } = service(() => json({}))
    expect((await rejection(svc.listServices({ from: 0, to: 7 * 24 * 3_600_000 }))).code).toBe(
      'telemetry.limit_exceeded'
    )
    expect((await rejection(svc.listServices(undefined as never))).code).toBe(
      'telemetry.invalid_query'
    )
  })
})

describe('TraceQueryService.getTrace', () => {
  const body = {
    trace: {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  spanId: '00f067aa0ba902b7',
                  name: 'op',
                  startTimeUnixNano: '1',
                  endTimeUnixNano: '2'
                }
              ]
            }
          ]
        }
      ]
    }
  }

  it('requests the trace path with the lowercase id and returns the view', async () => {
    // Scenario: an upper-case id is accepted and lowered.
    const { service: svc, urls } = service(() => json(body))
    const view = await svc.getTrace(TRACE.toUpperCase())
    expect(view.traceId).toBe(TRACE)
    expect(urls[0]).toBe(`http://t:3200/api/v2/traces/${TRACE}`)
  })

  it.each(['', 'abc', 'g'.repeat(32), `${TRACE}0`, '../etc', `${TRACE}?x=1`, 5])(
    'refuses the id %j before any request',
    async (id) => {
      // Scenario: only 32 hex characters can reach the path.
      const { service: svc, urls } = service(() => json(body))
      expect((await rejection(svc.getTrace(id as string))).code).toBe('telemetry.invalid_query')
      expect(urls).toHaveLength(0)
    }
  )

  it('answers trace_not_found for a 404, an empty trace and an out-of-scope trace alike', async () => {
    // Scenario: no existence oracle; the three failures have the same code, status and body.
    const missing = service(() => new Response('', { status: 404 })).service
    const empty = service(() => json({ trace: { resourceSpans: [] } })).service
    const hidden = service(() => json(body), {
      selector: { 'service.namespace': 'nobody' }
    }).service
    const errors = await Promise.all(
      [missing, empty, hidden].map((svc) => rejection(svc.getTrace(TRACE)))
    )
    for (const error of errors) {
      expect(error.code).toBe('telemetry.trace_not_found')
      expect(error.getStatus()).toBe(404)
      expect(error.getResponse()).toEqual(errors[0]?.getResponse())
    }
  })

  it('maps a store failure to store_unavailable, not to not-found', async () => {
    // Scenario: a 500 must not look like a missing trace.
    const { service: svc } = service(() => new Response('', { status: 500 }))
    expect((await rejection(svc.getTrace(TRACE))).code).toBe('telemetry.store_unavailable')
  })
})

describe('TraceQueryService.describeConfig', () => {
  it('probes readiness and answers a boolean without throwing', async () => {
    // Scenario: a probe never throws; configured-and-down differs from not configured.
    expect(await service(() => json({})).service.describeConfig()).toMatchObject({
      isStoreConfigured: true,
      isStoreReachable: true
    })
    const down = service(() => new Response('', { status: 503 })).service
    expect(await down.describeConfig()).toMatchObject({
      isStoreConfigured: true,
      isStoreReachable: false
    })
    const none = new TraceQueryService(resolveAdminOptions({}))
    expect(await none.describeConfig()).toMatchObject({
      isStoreConfigured: false,
      isStoreReachable: false
    })
  })

  it('reads readiness as text, not JSON', async () => {
    // Scenario: /ready answers plain text "ready".
    const { service: svc, urls } = service(() => new Response('ready', { status: 200 }))
    expect((await svc.describeConfig()).isStoreReachable).toBe(true)
    expect(urls[0]).toBe('http://t:3200/ready')
  })

  it('describes every bound and never the address or the credential', async () => {
    // Scenario: describeConfig is safe to expose.
    const svc = new TraceQueryService(
      resolveAdminOptions({
        storeUrl: 'http://secret-host:3200',
        authorization: 'Bearer s3cret',
        selector: { 'service.namespace': 'shop' },
        retentionHours: 48
      })
    )
    const config = await svc.describeConfig()
    expect(config).toMatchObject({
      isStoreConfigured: true,
      selectorKeys: ['service.namespace'],
      retentionHours: 48,
      maxWindowMs: 6 * 3_600_000,
      maxLimit: 100,
      defaultLimit: 20,
      maxSpans: 2000,
      includeExceptionStacks: false,
      ceilings: ADMIN_CEILINGS
    })
    expect(JSON.stringify(config)).not.toMatch(/secret|shop/)
    expect(await new TraceQueryService(resolveAdminOptions({})).describeConfig()).toMatchObject({
      isStoreConfigured: false,
      retentionHours: null,
      selectorKeys: []
    })
  })
})

describe('TraceQueryService default limit and maxLimit', () => {
  it.each([
    [5, 5],
    [50, 20]
  ])('reports %i as maxLimit with %i as the default limit', async (maxLimit, defaultLimit) => {
    // Scenario: the default is the smaller of the two, on either side of it.
    const svc = new TraceQueryService(resolveAdminOptions({ maxLimit }))
    expect(await svc.describeConfig()).toMatchObject({ maxLimit, defaultLimit })
  })

  it('asks for maxLimit when a search names no limit, and reports it as the default', async () => {
    // Scenario: a host that lowers maxLimit must not have every unsized search refused.
    const sent: string[] = []
    const fetch: AdminFetch = (url) => {
      sent.push(url)
      return Promise.resolve(new Response('{}', { status: 200 }))
    }
    const svc = new TraceQueryService(
      resolveAdminOptions({ storeUrl: 'http://t:3200', maxLimit: 10, fetch })
    )
    await svc.searchTraces({ from: 0, to: 1000 })
    expect(new URL(sent[0] ?? '').searchParams.get('limit')).toBe('10')
    expect((await svc.describeConfig()).defaultLimit).toBe(10)
    await expect(svc.searchTraces({ from: 0, to: 1000, limit: 11 })).rejects.toMatchObject({
      code: 'telemetry.limit_exceeded'
    })
  })
})

/** A service whose store records the signal it was sent and rejects when that signal is aborted. */
function signalled(): { service: TraceQueryService; signals: AbortSignal[] } {
  const signals: AbortSignal[] = []
  const fetch: AdminFetch = (_url, init) => {
    signals.push(init.signal)
    return init.signal.aborted
      ? Promise.reject(new Error('aborted'))
      : Promise.resolve(new Response('{}', { status: 200 }))
  }
  return {
    service: new TraceQueryService(resolveAdminOptions({ storeUrl: 'http://t:3200', fetch })),
    signals
  }
}

describe('TraceQueryService caller signal', () => {
  it('hands the caller signal to the store for every read', async () => {
    // Scenario: aborting the caller signal cancels the request instead of being dropped.
    const gone = AbortSignal.abort(new Error('stop'))
    const { service: svc, signals } = signalled()
    const range = { from: 0, to: 1000 }
    expect((await rejection(svc.searchTraces(range, gone))).code).toBe(
      'telemetry.store_unavailable'
    )
    expect((await rejection(svc.listServices(range, gone))).code).toBe(
      'telemetry.store_unavailable'
    )
    expect((await rejection(svc.getTrace(TRACE, gone))).code).toBe('telemetry.store_unavailable')
    expect((await svc.describeConfig(gone)).isStoreReachable).toBe(false)
    expect(signals).toHaveLength(4)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
  })
})

describe('TraceQueryService search and list shape', () => {
  it('leaves hasError unknown when the search is not for errors', async () => {
    // Scenario: only an error filter makes hasError a fact.
    const hit = { traceID: TRACE, startTimeUnixNano: '1700000000000000000' }
    const { service: svc } = service(() => json({ traces: [hit] }))
    const hits = await svc.searchTraces({ from: 0, to: 1000 })
    expect(hits[0]?.hasError).toBeNull()
  })

  it('sends no q for a service list without a selector, and refuses extra keys', async () => {
    // Scenario: an unscoped list asks for every service; an extra key is refused, not dropped.
    const { service: svc, urls } = service(() => json({ tagValues: [] }))
    await svc.listServices({ from: 0, to: 1000 })
    expect(new URL(urls[0] ?? '').searchParams.has('q')).toBe(false)
    for (const extra of [{ service: 'x' }, { limit: 5 }, { from2: 1 }]) {
      const error = await rejection(svc.listServices({ from: 0, to: 1000, ...extra } as never))
      expect(error.code).toBe('telemetry.invalid_query')
      expect(error.getResponse()).toMatchObject({ details: { parameter: 'query' } })
    }
    expect(urls).toHaveLength(1)
  })

  it('refuses a list query that is null or an array, naming query', async () => {
    // Scenario: only a plain object is a range.
    const { service: svc } = service(() => json({}))
    for (const bad of [null, [], [1, 2]]) {
      const error = await rejection(svc.listServices(bad as never))
      expect(error.code).toBe('telemetry.invalid_query')
      expect(error.getResponse()).toMatchObject({ details: { parameter: 'query' } })
    }
  })

  it('refuses an id object that prints as a valid trace id, naming traceId', async () => {
    // Scenario: only a string reaches the path, even when its text form would match.
    const { service: svc, urls } = service(() => json({}))
    const error = await rejection(svc.getTrace({ toString: () => TRACE } as never))
    expect(error.code).toBe('telemetry.invalid_query')
    expect(error.getResponse()).toMatchObject({ details: { parameter: 'traceId' } })
    expect(urls).toHaveLength(0)
  })
})
