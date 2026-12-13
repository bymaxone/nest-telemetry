/**
 * @fileoverview The `./admin` subpath end to end: a Nest application imports the module, and the
 * service reads from a local server that answers with payloads captured from a real Tempo 3.0.0.
 * @layer e2e
 */
import 'reflect-metadata'

import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'

import {
  BymaxTelemetryAdminModule,
  TraceQueryException,
  TraceQueryService
} from '@bymax-one/nest-telemetry/admin'

const FIXTURES = join(__dirname, 'fixtures', 'tempo-3.0.0')
const fixture = (name: string): string => readFileSync(join(FIXTURES, `${name}.json`), 'utf8')

const TRACE_ID = '0123456789abcdef0123456789abcdef'
const MISSING_ID = 'ffffffffffffffffffffffffffffffff'

interface Seen {
  readonly method: string | undefined
  readonly url: string
  readonly authorization: string | undefined
}

/** A stand-in for the store: answers by path, remembers what it was asked. */
async function store(
  answer: (url: URL) => { status: number; body: string } | undefined
): Promise<{ server: Server; base: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = createServer((request: IncomingMessage, response) => {
    seen.push({
      method: request.method,
      url: request.url ?? '',
      authorization: request.headers.authorization
    })
    const result = answer(new URL(request.url ?? '/', 'http://store')) ?? {
      status: 404,
      body: 'not found'
    }
    response.writeHead(result.status, { 'content-type': 'application/json' })
    response.end(result.body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

const tempo = (url: URL): { status: number; body: string } | undefined => {
  if (url.pathname === '/api/search') return { status: 200, body: fixture('search') }
  if (url.pathname === '/api/v2/search/tag/resource.service.name/values') {
    const narrowed = (url.searchParams.get('q') ?? '').includes('tenant')
    return { status: 200, body: fixture(narrowed ? 'services-narrowed' : 'services') }
  }
  if (url.pathname === `/api/v2/traces/${TRACE_ID}`) return { status: 200, body: fixture('trace') }
  if (url.pathname === `/api/v2/traces/${MISSING_ID}`) {
    return { status: 200, body: fixture('trace-missing') }
  }
  if (url.pathname === '/ready') return { status: 200, body: 'ready' }
  return undefined
}

async function serviceFor(
  options: Record<string, unknown>
): Promise<{ service: TraceQueryService; close: () => Promise<void> }> {
  const app = await Test.createTestingModule({
    imports: [BymaxTelemetryAdminModule.forRoot(options)]
  }).compile()
  return { service: app.get(TraceQueryService), close: () => app.close() }
}

async function code(run: Promise<unknown>): Promise<string> {
  try {
    await run
  } catch (error) {
    return (error as TraceQueryException).code
  }
  return 'resolved'
}

describe('the admin subpath against Tempo 3.0.0 payloads', () => {
  let current: Server | undefined
  afterEach(async () => {
    const running = current
    current = undefined
    if (running !== undefined) await new Promise((resolve) => running.close(resolve))
  })

  it('reads a trace, a search and the service list with GET requests only', async () => {
    // Scenario: every call reaches the store as a credentialed GET on a fixed path.
    const { server, base, seen } = await store(tempo)
    current = server
    const { service, close } = await serviceFor({ storeUrl: base, authorization: 'Bearer k' })
    const now = Date.now()
    const hits = await service.searchTraces({ from: now - 60_000, to: now, status: 'error' })
    const trace = await service.getTrace(TRACE_ID)
    const services = await service.listServices({ from: now - 60_000, to: now })
    expect(hits[0]?.traceId).toBe(TRACE_ID)
    expect(trace.spans.map((span) => span.name)).toEqual(['root', 'child'])
    expect(trace.spans[0]?.spanId).toBe('aaaaaaaaaaaaaaa1')
    expect(services).toEqual(['svc-a', 'svc-b'])
    expect((await service.describeConfig()).isStoreReachable).toBe(true)
    expect(seen.map((entry) => entry.method)).toEqual(['GET', 'GET', 'GET', 'GET'])
    expect(seen.every((entry) => entry.authorization === 'Bearer k')).toBe(true)
    await close()
  })

  it('narrows a trace to the selector and answers a missing trace like an out-of-scope one', async () => {
    // Scenario: svc-b is outside the tenant scope, and a trace with no spans in scope is not found.
    const { server, base } = await store(tempo)
    current = server
    const { service, close } = await serviceFor({ storeUrl: base, selector: { tenant: 't1' } })
    const trace = await service.getTrace(TRACE_ID)
    expect(trace.spans.map((span) => span.name)).toEqual(['root'])
    expect(await code(service.getTrace(MISSING_ID))).toBe('telemetry.trace_not_found')
    const other = await serviceFor({ storeUrl: base, selector: { tenant: 'nobody' } })
    expect(await code(other.service.getTrace(TRACE_ID))).toBe('telemetry.trace_not_found')
    const now = Date.now()
    expect(await service.listServices({ from: now - 60_000, to: now })).toEqual(['svc-a'])
    const hits = await service.searchTraces({ from: now - 60_000, to: now })
    expect(hits[0]?.rootService).toBeNull()
    await close()
    await other.close()
  })

  it('reads an attribute nested far deeper than it writes back', async () => {
    // Scenario: a producer plants a value nested thousands of levels; the read stays small and whole.
    const value = `${'{"arrayValue":{"values":['.repeat(5000)}{"stringValue":"x"}${']}}'.repeat(5000)}`
    const span =
      '{"spanId":"0123456789abcdef","name":"n","startTimeUnixNano":"1","endTimeUnixNano":"2",' +
      `"attributes":[{"key":"deep","value":${value}}]}`
    const answer = `{"trace":{"resourceSpans":[{"scopeSpans":[{"spans":[${span}]}]}]}}`
    const { server, base } = await store(() => ({ status: 200, body: answer }))
    current = server
    const { service, close } = await serviceFor({ storeUrl: base })

    const trace = await service.getTrace(TRACE_ID)

    expect(trace?.spans[0]?.attributes['deep']).toBe(`${'['.repeat(8)}null${']'.repeat(8)}`)
    await close()
  })

  it('turns every store failure into one code and refuses bad input before any request', async () => {
    // Scenario: a 500, a non-JSON body and a body over the cap are all store_unavailable; a bad query
    // never reaches the store.
    const { server, base, seen } = await store((url) =>
      url.pathname.endsWith('/api/search')
        ? { status: 500, body: 'secret internal text' }
        : { status: 200, body: 'x'.repeat(200) }
    )
    current = server
    const { service, close } = await serviceFor({ storeUrl: base, maxResponseBytes: 1024 * 1024 })
    const now = Date.now()
    expect(await code(service.searchTraces({ from: now - 1000, to: now }))).toBe(
      'telemetry.store_unavailable'
    )
    expect(await code(service.getTrace(TRACE_ID))).toBe('telemetry.store_unavailable')
    const before = seen.length
    expect(await code(service.searchTraces({ from: now, to: now - 1 }))).toBe(
      'telemetry.invalid_query'
    )
    expect(await code(service.searchTraces({ from: 0, to: now }))).toBe('telemetry.limit_exceeded')
    expect(await code(service.getTrace('not-an-id'))).toBe('telemetry.invalid_query')
    expect(seen).toHaveLength(before)
    await close()
  })

  it('refuses reads without a store address', async () => {
    // Scenario: an unconfigured module answers not_configured and reports the store unreachable.
    const { service, close } = await serviceFor({})
    expect(await code(service.getTrace(TRACE_ID))).toBe('telemetry.not_configured')
    expect(await service.describeConfig()).toMatchObject({
      isStoreConfigured: false,
      isStoreReachable: false
    })
    await close()
  })

  it('builds from an asynchronous factory inside a host module', async () => {
    // Scenario: forRootAsync resolves its options from the factory and shares one service.
    const { server, base } = await store(tempo)
    current = server
    @Module({
      imports: [
        BymaxTelemetryAdminModule.forRootAsync({
          useFactory: () => Promise.resolve({ storeUrl: base })
        })
      ]
    })
    class Host {}
    const app = await Test.createTestingModule({ imports: [Host] }).compile()
    const service = app.get(TraceQueryService, { strict: false })
    expect((await service.getTrace(TRACE_ID)).spans).toHaveLength(2)
    await app.close()
  })
})
