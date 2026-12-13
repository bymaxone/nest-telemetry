/**
 * @fileoverview Tests the bounded GET client: not configured, status mapping, the byte cap, the
 * timeout and the rule that no failure quotes the address or the credential.
 * @layer admin
 */
import { resolveAdminOptions, type AdminFetch } from './admin-options'
import { StoreClient } from './store-client'
import { TraceQueryException } from './trace-query.exception'

/** A fetch that answers with a fixed response and records how it was called. */
function respond(response: () => Response): { fetch: AdminFetch; calls: [string, unknown][] } {
  const calls: [string, unknown][] = []
  const fetch: AdminFetch = (url, init) => {
    calls.push([url, init])
    return Promise.resolve(response())
  }
  return { fetch, calls }
}

/** The exception a promise rejects with. */
async function rejection(run: Promise<unknown>): Promise<TraceQueryException> {
  try {
    await run
  } catch (error) {
    return error as TraceQueryException
  }
  throw new Error('expected a rejection')
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status })

describe('StoreClient', () => {
  it('refuses with not_configured and sends nothing when there is no store address', async () => {
    // Scenario: an unset storeUrl is a valid registration that refuses every read.
    const { fetch, calls } = respond(() => json({}))
    const client = new StoreClient(resolveAdminOptions({ fetch }))
    expect((await rejection(client.getJson('/ready', {}, {}))).code).toBe(
      'telemetry.not_configured'
    )
    expect(calls).toHaveLength(0)
  })

  it('requests the constant path with the query, the credential and a signal', async () => {
    // Scenario: the URL is the base plus the path plus an encoded query; the header is sent.
    const { fetch, calls } = respond(() => json({ ok: 1 }))
    const client = new StoreClient(
      resolveAdminOptions({ storeUrl: 'http://tempo:3200/', authorization: 'Bearer t', fetch })
    )
    await expect(
      client.getJson('/api/search', { q: '{ a="b c" }', limit: '5' }, {})
    ).resolves.toEqual({
      ok: 1
    })
    const [url, init] = calls[0] as [
      string,
      { headers: Record<string, string>; signal: AbortSignal }
    ]
    expect(url).toBe('http://tempo:3200/api/search?q=%7B+a%3D%22b+c%22+%7D&limit=5')
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer t' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect((init as { redirect?: string }).redirect).toBe('error')
  })

  it('serialises the query with the method captured at load, so a replaced toString cannot drop it', async () => {
    // Scenario: the selector travels in q=; a toString replaced afterwards must not widen the search.
    const { fetch, calls } = respond(() => json({}))
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch }))
    const original = URLSearchParams.prototype.toString
    URLSearchParams.prototype.toString = (): string => ''
    try {
      await client.getJson('/api/search', { q: '{ a="b" }' }, {})
    } finally {
      URLSearchParams.prototype.toString = original
    }
    expect(calls[0]?.[0]).toBe('http://t:1/api/search?q=%7B+a%3D%22b%22+%7D')
  })

  it('sends no Authorization header when none is configured', async () => {
    // Scenario: the header exists only when the host set a credential.
    const { fetch, calls } = respond(() => json({}))
    await new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch })).getJson(
      '/ready',
      {},
      {}
    )
    expect((calls[0]?.[1] as { headers: Record<string, string> }).headers).toEqual({
      Accept: 'application/json'
    })
  })

  it('uses the platform fetch, as read when the library loaded, when none is injected', async () => {
    // Scenario: with no injected fetch the global one runs; an aborted signal makes it reject before any socket.
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://127.0.0.1:9' }))
    const error = await rejection(
      client.getJson('/ready', {}, { signal: AbortSignal.abort(new Error('stop')) })
    )
    expect(error.code).toBe('telemetry.store_unavailable')
    expect((error.cause as Error).message).toBe('stop')
  })

  it.each([400, 401, 404, 422, 500, 503])(
    'maps status %i to store_unavailable and quotes neither the body nor the address',
    async (status) => {
      // Scenario: every non-2xx is the store's problem; its text never reaches the caller.
      const { fetch } = respond(
        () => new Response('secret tempo error at http://10.9.9.9:3200', { status })
      )
      const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://tempo:3200', fetch }))
      const error = await rejection(client.getJson('/ready', {}, {}))
      expect(error.code).toBe('telemetry.store_unavailable')
      expect(JSON.stringify(error.getResponse())).not.toMatch(/10\.9\.9\.9|tempo:3200|secret/)
    }
  )

  it('returns undefined for a 404 when the caller asks for it, and only then', async () => {
    // Scenario: only a trace read treats 404 as a typed not-found.
    const { fetch } = respond(() => new Response('', { status: 404 }))
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch }))
    await expect(client.getJson('/x', {}, { notFoundIsUndefined: true })).resolves.toBeUndefined()
    expect((await rejection(client.getJson('/x', {}, {}))).code).toBe('telemetry.store_unavailable')
  })

  it('maps a rejected fetch to store_unavailable and keeps the cause', async () => {
    // Scenario: a refused connection never leaks its address.
    const cause = new Error('connect ECONNREFUSED 10.1.1.1:3200')
    const fetch: AdminFetch = () => Promise.reject(cause)
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch }))
    const error = await rejection(client.getJson('/ready', {}, {}))
    expect(error.code).toBe('telemetry.store_unavailable')
    expect(error.cause).toBe(cause)
  })

  it('maps a body that is not JSON to store_unavailable', async () => {
    // Scenario: HTML from a proxy is not a trace.
    const { fetch } = respond(() => new Response('<html>', { status: 200 }))
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch }))
    expect((await rejection(client.getJson('/ready', {}, {}))).code).toBe(
      'telemetry.store_unavailable'
    )
  })

  it('maps a response with no body to store_unavailable', async () => {
    // Scenario: an empty 200 has no JSON to parse.
    const { fetch } = respond(() => new Response(null, { status: 200 }))
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch }))
    expect((await rejection(client.getJson('/ready', {}, {}))).code).toBe(
      'telemetry.store_unavailable'
    )
  })

  it('refuses a response whose declared length is above the cap, without reading it', async () => {
    // Scenario: content-length above maxResponseBytes fails before any byte is read.
    const body = new ReadableStream<Uint8Array>()
    const getReader = jest.spyOn(body, 'getReader')
    const { fetch } = respond(
      () => new Response(body, { status: 200, headers: { 'content-length': '5000000' } })
    )
    const client = new StoreClient(
      resolveAdminOptions({ storeUrl: 'http://t:1', fetch, maxResponseBytes: 1024 })
    )
    expect((await rejection(client.getJson('/x', {}, {}))).code).toBe('telemetry.store_unavailable')
    expect(getReader).not.toHaveBeenCalled()
  })

  it('cancels the body of a response declared above the cap', async () => {
    // Scenario: an unread body left open would hold the connection until the timeout.
    const cancel = jest.fn()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const response = new Response(body, { headers: { 'content-length': '41' } })
    const error = await rejection(capped(response, 40).getText('/x', {}, {}))
    expect(error.code).toBe('telemetry.store_unavailable')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('stops a streamed body at the cap even when it declares no length', async () => {
    // Scenario: a chunked body is counted as it arrives and the stream is cancelled.
    let cancelled = false
    const chunk = new Uint8Array(600)
    const body = new ReadableStream<Uint8Array>({
      pull(controller): void {
        controller.enqueue(chunk)
      },
      cancel(): void {
        cancelled = true
      }
    })
    const { fetch } = respond(() => new Response(body, { status: 200 }))
    const client = new StoreClient(
      resolveAdminOptions({ storeUrl: 'http://t:1', fetch, maxResponseBytes: 1024 })
    )
    expect((await rejection(client.getJson('/x', {}, {}))).code).toBe('telemetry.store_unavailable')
    expect(cancelled).toBe(true)
  })

  it('accepts a body of exactly the cap', async () => {
    // Scenario: the cap is inclusive.
    const text = JSON.stringify({ a: 'x'.repeat(20) })
    const { fetch } = respond(() => new Response(text, { status: 200 }))
    const client = new StoreClient(
      resolveAdminOptions({ storeUrl: 'http://t:1', fetch, maxResponseBytes: text.length })
    )
    await expect(client.getJson('/x', {}, {})).resolves.toEqual({ a: 'x'.repeat(20) })
  })

  it('aborts a request that exceeds the timeout', async () => {
    // Scenario: a store that never answers is cut off by the signal.
    const fetch: AdminFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason))
      })
    const client = new StoreClient(
      resolveAdminOptions({ storeUrl: 'http://t:1', fetch, timeoutMs: 20 })
    )
    expect((await rejection(client.getJson('/x', {}, {}))).code).toBe('telemetry.store_unavailable')
  })

  it('aborts when the caller signal aborts', async () => {
    // Scenario: a caller that gives up releases the request.
    const fetch: AdminFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason))
      })
    const client = new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch }))
    const controller = new AbortController()
    const pending = rejection(client.getJson('/x', {}, { signal: controller.signal }))
    controller.abort()
    expect((await pending).code).toBe('telemetry.store_unavailable')
  })
})

/** A body whose reader hands out `chunks` chunks of `size` bytes, then ends; it counts cancels. */
function streamOf(
  chunks: number,
  size: number
): { response: Response; cancel: jest.Mock; reads: () => number } {
  let reads = 0
  const cancel = jest.fn(() => Promise.resolve())
  const reader = {
    read: (): Promise<{ done: boolean; value?: Uint8Array }> => {
      reads += 1
      return Promise.resolve(
        reads > chunks ? { done: true } : { done: false, value: new Uint8Array(size).fill(0x20) }
      )
    },
    cancel
  }
  const response = {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: { getReader: (): typeof reader => reader }
  }
  return { response: response as never, cancel, reads: () => reads }
}

/** A client whose store answers with the given response and caps the body at `maxResponseBytes`. */
function capped(response: Response, maxResponseBytes: number): StoreClient {
  const fetch: AdminFetch = () => Promise.resolve(response)
  return new StoreClient(resolveAdminOptions({ storeUrl: 'http://t:1', fetch, maxResponseBytes }))
}

describe('StoreClient byte cap', () => {
  it('cancels the reader once and stops reading when the cap is crossed', async () => {
    // Scenario: a body one byte over the cap is cut off at once, with store_unavailable and a cause.
    const { response, cancel, reads } = streamOf(50, 10)
    const error = await rejection(capped(response, 99).getText('/x', {}, {}))
    expect(error.code).toBe('telemetry.store_unavailable')
    expect(error.cause).toBeInstanceOf(Error)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(reads()).toBe(10)
  })

  it('accepts a streamed body of exactly the cap without cancelling', async () => {
    // Scenario: the cap is inclusive for a streamed body, too; the whole body is read.
    const { response, cancel, reads } = streamOf(10, 10)
    await expect(capped(response, 100).getText('/x', {}, {})).resolves.toBe(' '.repeat(100))
    expect(cancel).not.toHaveBeenCalled()
    expect(reads()).toBe(11)
  })

  it('refuses a streamed body one byte over the cap', async () => {
    // Scenario: 101 bytes against a cap of 100 is refused on the chunk that crosses it.
    const { response, cancel } = streamOf(1, 101)
    const error = await rejection(capped(response, 100).getText('/x', {}, {}))
    expect(error.code).toBe('telemetry.store_unavailable')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('accepts a declared length exactly equal to the cap', async () => {
    // Scenario: content-length equal to the cap is not above it.
    const text = ' '.repeat(40)
    const response = new Response(text, { status: 200, headers: { 'content-length': '40' } })
    await expect(capped(response, 40).getText('/x', {}, {})).resolves.toBe(text)
  })

  it('returns an empty text for an answer with no body', async () => {
    // Scenario: no body is an empty text, not a placeholder.
    await expect(
      capped(new Response(null, { status: 200 }), 10).getText('/x', {}, {})
    ).resolves.toBe('')
  })
})
