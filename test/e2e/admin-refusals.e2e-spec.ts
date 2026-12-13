/**
 * @fileoverview The `./admin` subpath refuses bad options at registration and bad queries before
 * any request, and names the parameter without echoing its value.
 * @layer e2e
 */
import { createServer, type Server } from 'node:http'

import 'reflect-metadata'

import { Test } from '@nestjs/testing'

import {
  ADMIN_CEILINGS,
  ADMIN_DEFAULTS,
  ADMIN_OPTIONS,
  BymaxTelemetryAdminModule,
  MAX_SERVICE_NAMES,
  TELEMETRY_ADMIN_ERROR_CODES,
  TraceQueryException,
  TraceQueryService
} from '@bymax-one/nest-telemetry/admin'

const TRACE_ID = '0123456789abcdef0123456789abcdef'
const calls: string[] = []
const fetchStub = (url: string | URL | Request): Promise<Response> => {
  calls.push(String(url))
  return Promise.resolve(new Response('{}', { status: 200 }))
}

const service = (options: Record<string, unknown> = {}): TraceQueryService => {
  const dynamic = BymaxTelemetryAdminModule.forRoot({
    storeUrl: 'http://s:1',
    fetch: fetchStub,
    ...options
  })
  const provider = (dynamic.providers ?? []).find(
    (entry) => (entry as { provide?: unknown }).provide === TraceQueryService
  ) as { useValue: TraceQueryService }
  return provider.useValue
}

async function failure(run: Promise<unknown>): Promise<TraceQueryException> {
  try {
    await run
  } catch (error) {
    return error as TraceQueryException
  }
  throw new Error('expected a rejection')
}

const refused = (options: unknown): string => {
  try {
    BymaxTelemetryAdminModule.forRoot(options as never)
  } catch (error) {
    return (error as Error).message
  }
  return 'accepted'
}

describe('a service list under a service.name selector', () => {
  it('matches the name against the listed data and leaves it out of the store query', async () => {
    // Scenario: the store echoes a service.name condition back without reading any data.
    const queried: URL[] = []
    const listed = (url: string | URL | Request): Promise<Response> => {
      queried.push(new URL(String(url)))
      return Promise.resolve(
        new Response(
          JSON.stringify({
            tagValues: [
              { type: 'string', value: 'billing' },
              { type: 'string', value: 'other' }
            ]
          })
        )
      )
    }
    const scoped = service({ selector: { 'service.name': 'billing' }, fetch: listed })
    await expect(scoped.listServices({ from: 0, to: 1000 })).resolves.toEqual(['billing'])
    const seen = service({ selector: { 'service.name': 'ghost' }, fetch: listed })
    await expect(seen.listServices({ from: 0, to: 1000 })).resolves.toEqual([])
    expect(
      queried.map((url) => [url.searchParams.get('q'), url.searchParams.get('limit')])
    ).toEqual([
      [null, null],
      [null, null]
    ])
  })
})

describe('a maxLimit below the default search limit', () => {
  it('asks for maxLimit when a search names no limit', async () => {
    // Scenario: lowering maxLimit must not refuse every search that names none.
    calls.length = 0
    await service({ maxLimit: 10 }).searchTraces({ from: 0, to: 1000 })
    expect(new URL(calls[0] ?? '').searchParams.get('limit')).toBe('10')
  })
})

describe('option validation at registration', () => {
  it.each([
    ['storeUrl', { storeUrl: 5 }],
    ['storeUrl', { storeUrl: 'not a url' }],
    ['storeUrl', { storeUrl: 'ftp://host' }],
    ['storeUrl', { storeUrl: 'http://user:pw@host' }],
    ['storeUrl', { storeUrl: 'http://host/?a=1' }],
    ['storeUrl', { storeUrl: 'http://host/#x' }],
    ['authorization', { authorization: '' }],
    ['authorization', { authorization: 'a\nb' }],
    ['authorization', { authorization: 4 }],
    ['selector', { selector: 'x' }],
    ['selector', { selector: ['a'] }],
    ['selector', { selector: null }],
    ['selector', { selector: { 'bad key!': 'v' } }],
    ['selector', { selector: JSON.parse('{"__proto__":"v"}') as unknown }],
    ['selector', { selector: new Map([['tenant', 'v']]) }],
    ['selector', { selector: Object.create(Object.assign(Object.create(null), { a: 'v' })) }],
    ['selector', { selector: Object.defineProperty({}, 'tenant', { value: 'v' }) }],
    [
      'selector',
      { selector: Object.defineProperty({}, 'a', { get: () => 'v', enumerable: true }) }
    ],
    ['selector', { selector: { [Symbol('tenant')]: 'v' } }],
    ['selector', { selector: new Proxy({ a: 'v' }, {}) }],
    ['selector', { selector: { key: '' } }],
    ['selector', { selector: { key: 4 } }],
    ['selector', { selector: { key: 'a\u0000b' } }],
    ['selector', { selector: { key: 'x'.repeat(500) } }],
    ['retentionHours', { retentionHours: 0 }],
    ['retentionHours', { retentionHours: 1.5 }],
    ['retentionHours', { retentionHours: '3' }],
    ['includeExceptionStacks', { includeExceptionStacks: 'yes' }],
    ['fetch', { fetch: 'nope' }],
    ['isGlobal', { isGlobal: 'yes' }],
    ['maxWindowMs', { maxWindowMs: -1 }],
    ['maxLimit', { maxLimit: 1.5 }],
    ['maxSpans', { maxSpans: ADMIN_CEILINGS.maxSpans + 1 }],
    ['timeoutMs', { timeoutMs: 'x' }]
  ])('names %s and never its value for %j', (option, given) => {
    // Scenario: each invalid option throws at registration with a message that names the option.
    const message = refused(given)
    expect(message).toContain(option)
    expect(message).not.toContain('pw@host')
  })

  it('registers with no options at all and reads as not configured', () => {
    // Scenario: forRoot() with no argument is valid; the service then has no store address.
    const dynamic = BymaxTelemetryAdminModule.forRoot()
    expect(dynamic.global).toBe(false)
    expect(new TraceQueryService(undefined as never)).toBeInstanceOf(TraceQueryService)
  })

  it('refuses options that are not an object', () => {
    // Scenario: null is not an options record.
    expect(refused(null)).toContain('options')
  })

  it('accepts a path on the store address and strips a trailing slash', async () => {
    // Scenario: a base path is kept so a store behind a proxy prefix still works.
    calls.length = 0
    await service({ storeUrl: 'https://proxy.example/tempo/' }).describeConfig()
    expect(calls).toEqual(['https://proxy.example/tempo/ready'])
  })

  it('exposes the documented tokens, bounds and error codes', async () => {
    // Scenario: the public values match what the module registers.
    const app = await Test.createTestingModule({
      imports: [BymaxTelemetryAdminModule.forRoot({ storeUrl: 'http://s:1', isGlobal: true })]
    }).compile()
    expect(app.get(ADMIN_OPTIONS)).toEqual({ storeUrl: 'http://s:1', isGlobal: true })
    expect(ADMIN_DEFAULTS.maxLimit).toBeLessThanOrEqual(ADMIN_CEILINGS.maxLimit)
    expect(MAX_SERVICE_NAMES).toBe(200)
    expect(JSON.stringify(TELEMETRY_ADMIN_ERROR_CODES)).toContain('telemetry.invalid_query')
    expect(new TraceQueryException('telemetry.trace_not_found').getStatus()).toBe(404)
    await app.close()
  })

  it('registers asynchronously with injected dependencies and global scope', async () => {
    // Scenario: forRootAsync passes injected values to the factory and honours isGlobal.
    const token = Symbol('seed')
    const dynamic = BymaxTelemetryAdminModule.forRootAsync({
      isGlobal: true,
      imports: [],
      inject: [token],
      useFactory: ((seed: string) => ({ storeUrl: seed, fetch: fetchStub })) as never
    })
    expect(dynamic.global).toBe(true)
    const app = await Test.createTestingModule({
      imports: [
        {
          module: class Seed {},
          providers: [{ provide: token, useValue: 'http://seed:1' }],
          exports: [token],
          global: true
        },
        dynamic
      ]
    }).compile()
    expect((await app.get(TraceQueryService).describeConfig()).isStoreReachable).toBe(true)
    await app.close()
  })
})

describe('store redirects', () => {
  const listen = (server: Server): Promise<string> =>
    new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
      })
    })

  it('does not follow a redirect from the store', async () => {
    // Scenario: a redirect would send a GET to a path or a host the library never chose.
    const reached: string[] = []
    const elsewhere = createServer((request, response) => {
      reached.push(request.url ?? '')
      response.end('{}')
    })
    const target = await listen(elsewhere)
    const store = createServer((_request, response) => {
      response.writeHead(302, { location: `${target}/elsewhere` })
      response.end()
    })
    const storeUrl = await listen(store)
    try {
      const error = await failure(service({ storeUrl, fetch: undefined }).getTrace(TRACE_ID))
      expect(error.code).toBe('telemetry.store_unavailable')
      expect(reached).toEqual([])
    } finally {
      store.close()
      elsewhere.close()
    }
  })
})

describe('query validation', () => {
  const NOW = 1_700_000_000_000
  it.each([
    ['query', null],
    ['query', []],
    ['query', { from: NOW, to: NOW + 1, extra: 1 }],
    ['from', { from: 'x', to: NOW }],
    ['to', { from: NOW, to: Number.NaN }],
    ['to', { from: NOW, to: NOW }],
    ['service', { from: NOW, to: NOW + 1000, service: '' }],
    ['service', { from: NOW, to: NOW + 1000, service: 'a\nb' }],
    ['name', { from: NOW, to: NOW + 1000, name: 4 }],
    ['status', { from: NOW, to: NOW + 1000, status: 'ok' }],
    ['minDurationMs', { from: NOW, to: NOW + 1000, minDurationMs: 0 }],
    ['maxDurationMs', { from: NOW, to: NOW + 1000, maxDurationMs: 1.5 }],
    ['minDurationMs', { from: NOW, to: NOW + 1000, minDurationMs: 9, maxDurationMs: 3 }],
    ['limit', { from: NOW, to: NOW + 1000, limit: 0 }]
  ])('refuses an invalid %s', async (parameter, query) => {
    // Scenario: an invalid search is refused as invalid_query before any request.
    calls.length = 0
    const error = await failure(service().searchTraces(query as never))
    expect(error.code).toBe('telemetry.invalid_query')
    expect(error.getStatus()).toBe(400)
    expect(JSON.stringify(error.getResponse())).toContain(parameter)
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['to', { from: 0, to: ADMIN_DEFAULTS.maxWindowMs + 1 }],
    ['service', { from: NOW, to: NOW + 1000, service: 'x'.repeat(201) }],
    ['name', { from: NOW, to: NOW + 1000, name: 'x'.repeat(129) }],
    ['minDurationMs', { from: NOW, to: NOW + 1000, minDurationMs: ADMIN_DEFAULTS.maxWindowMs + 1 }],
    ['limit', { from: NOW, to: NOW + 1000, limit: ADMIN_DEFAULTS.maxLimit + 1 }]
  ])('refuses an over-bound %s', async (parameter, query) => {
    // Scenario: a value above its bound is refused, never clamped.
    calls.length = 0
    const error = await failure(service().searchTraces(query))
    expect(error.code).toBe('telemetry.limit_exceeded')
    expect(JSON.stringify(error.getResponse())).toContain(parameter)
    expect(calls).toHaveLength(0)
  })

  it.each(['minDurationMs', 'maxDurationMs'])(
    'refuses %s when a selector scopes the search',
    async (parameter) => {
      // Scenario: the store times the whole trace, so a bound would leak spans outside the scope.
      calls.length = 0
      const scoped = service({ selector: { 'deployment.environment': 'prod' } })
      const error = await failure(
        scoped.searchTraces({ from: NOW, to: NOW + 1000, [parameter]: 5 })
      )
      expect(error.code).toBe('telemetry.invalid_query')
      expect(JSON.stringify(error.getResponse())).toContain(parameter)
      expect(calls).toHaveLength(0)
    }
  )

  it('quotes hostile text instead of letting it change the filter', async () => {
    // Scenario: quote, backslash, brace, pipe and backtick stay inside the string value.
    calls.length = 0
    await service().searchTraces({
      from: NOW,
      to: NOW + 1000,
      service: 'a"b\\c}|`',
      name: 'n"} || {'
    })
    const filter = new URL(calls[0] ?? '').searchParams.get('q') ?? ''
    expect(filter).toContain('resource.service.name="a\\"b\\\\c}|`"')
    expect(filter).toContain(String.raw`name=~".*n\"\\} \\|\\| \\{.*"`)
  })

  it('asks for a name on the root span, in a span filter of its own', async () => {
    // Scenario: a name alone is one filter; beside a status the failing span may be any other.
    calls.length = 0
    await service().searchTraces({ from: NOW, to: NOW + 1000, name: 'pay' })
    await service().searchTraces({ from: NOW, to: NOW + 1000, name: 'pay', status: 'error' })
    const [alone, beside] = calls.map((call) => new URL(call).searchParams.get('q') ?? '')
    expect(alone).toMatch(/^\{ [^{}]*nestedSetParent<0 && name=~"\.\*pay\.\*" \}$/)
    expect(beside).toMatch(
      /status=error \} && \{ [^{}]*nestedSetParent<0 && name=~"\.\*pay\.\*" \}$/
    )
  })

  it('lists services and refuses a list query with extra keys or the wrong shape', async () => {
    // Scenario: only from and to are accepted for a service list.
    expect(
      (await failure(service().listServices({ from: NOW, to: NOW + 1000, x: 1 } as never))).code
    ).toBe('telemetry.invalid_query')
    expect((await failure(service().listServices(null as never))).code).toBe(
      'telemetry.invalid_query'
    )
    expect((await failure(service().getTrace(4 as never))).code).toBe('telemetry.invalid_query')
    expect((await failure(service().getTrace(TRACE_ID.slice(1)))).code).toBe(
      'telemetry.invalid_query'
    )
  })
})
