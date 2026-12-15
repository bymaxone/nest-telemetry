/**
 * @fileoverview Pins span redaction through the real SDK: no byte of a planted secret reaches
 * the exporter, and the opt-out exports the attributes as recorded and warns.
 * @layer e2e
 */
import { context, propagation, trace } from '@opentelemetry/api'

import { shutdownTelemetry, startTelemetry } from '@bymax-one/nest-telemetry'
import type { TelemetryHandle } from '@bymax-one/nest-telemetry'

import { spanAttributes, startCollector } from './fixtures/collector'
import type { Collector } from './fixtures/collector'
import { allowRestart } from './fixtures/restart'

/** The secret every test plants; its bytes must not appear in anything exported. */
const SECRET = 'S3CR3T-VALUE-9f2c'
/** Joined at run time, so that no made-up credential URL reads as a secret to a scanner. */
const AT = '@'

let collector: Collector
let started: TelemetryHandle | undefined

beforeEach(async () => {
  // A start with no service name warns on the process; the suites that do not assert on it keep
  // the output quiet.
  jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  collector = await startCollector()
  process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = collector.endpoint
})

afterEach(async () => {
  await shutdownTelemetry()
  started = undefined
  // A started SDK leaves its global tracer provider, context manager and propagator registered, and
  // a second start in the same process cannot replace them, so each test releases them.
  trace.disable()
  context.disable()
  propagation.disable()
  allowRestart()
  delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT']
  await collector.close()
})

/** Records one finished span through the real SDK pipeline, as an instrumentation would. */
function recordSpan(name: string, attributes: Record<string, string | number>): void {
  const span = trace.getTracer('e2e').startSpan(name, { attributes })
  span.end()
}

describe('span redaction through the real SDK', () => {
  it('exports no byte of a secret planted in any URL attribute, and keeps the paths', async () => {
    // Scenario: instrumentations record the request target under four attribute names, one of
    // which a span of another kind leaves unset or non-string; whatever they set, the secret must
    // be absent from the whole exported body, not merely from two keys.
    started = await startTelemetry({ env: {} })
    recordSpan('server', {
      'url.query': `token=${SECRET}&x=1`,
      'url.full': `https://api.example.test/reset?token=${SECRET}`,
      'http.url': `http://api.example.test/reset?token=${SECRET}`,
      'http.target': `/reset?token=${SECRET}`
    })
    recordSpan('plain', { 'http.method': 'GET' })
    recordSpan('clean-target', { 'url.full': 'https://api.example.test/health' })
    recordSpan('numeric-target', { 'url.full': 42 })
    await started.shutdown()

    const body = collector.bodies.join('\n')
    expect(body).not.toContain(SECRET)
    const server = spanAttributes(collector.bodies[0] ?? '', 'server')
    expect(server['url.query']).toBe('[redacted]')
    expect(server['url.full']).toBe('https://api.example.test/reset')
    expect(server['http.url']).toBe('http://api.example.test/reset')
    expect(server['http.target']).toBe('/reset')
    expect(spanAttributes(collector.bodies[0] ?? '', 'clean-target')['url.full']).toBe(
      'https://api.example.test/health'
    )
    expect(spanAttributes(collector.bodies[0] ?? '', 'numeric-target')['url.full']).toBe(42)
  })

  it('exports no credential or fragment of a URL, on a span or on one of its events', async () => {
    // Scenario: a producer records user info, a fragment and a URL on an event.
    started = await startTelemetry({ env: {} })
    const span = trace.getTracer('e2e').startSpan('credentials', {
      attributes: {
        'url.full': `https://user:${SECRET}${AT}api.example.test/p#${SECRET}`,
        'url.fragment': SECRET
      }
    })
    span.addEvent('request', {
      'url.full': `https://user:pa#${SECRET}${AT}api.example.test/p`,
      'url.query': SECRET,
      'url.fragment': SECRET,
      'http.target': `/p?token=${SECRET}`
    })
    span.end()
    await started.shutdown()

    const body = collector.bodies.join('\n')
    expect(body).not.toContain(SECRET)
    expect(body).toContain(`https://REDACTED:REDACTED${AT}api.example.test/p`)
    expect(spanAttributes(collector.bodies[0] ?? '', 'credentials')['url.fragment']).toBe(
      '[redacted]'
    )
  })

  it('exports no secret from arrays, links or the Redis statement of an event', async () => {
    // Scenario: the places a value can sit besides a string attribute of the span, through the
    // real SDK, with the URL opt-out off and then on: the Redis rule has its own switch.
    for (const unsafe of [{}, { disableUrlRedaction: true as const }]) {
      started = await startTelemetry({ env: {}, unsafe })
      const tracer = trace.getTracer('e2e')
      const linked = tracer.startSpan('linked')
      const span = tracer.startSpan('redis', {
        attributes: { 'db.system.name': 'redis' },
        links: [
          {
            context: linked.spanContext(),
            attributes: { 'db.query.text': `GET ${SECRET}`, 'db.system.name': 'redis' }
          }
        ]
      })
      span.addEvent('command', { 'db.statement': `SET session ${SECRET}` })
      span.addEvent('unreadable command', { 'db.statement': `"${SECRET}"` })
      span.addEvent('split command', { 'db.statement': ['AUTH', SECRET] })
      span.addEvent('bare command', { 'db.statement': 'PING' })
      span.end()
      await started.shutdown()
      trace.disable()
      context.disable()
      propagation.disable()
      allowRestart()
    }
    expect(collector.bodies.join('\n')).not.toContain(SECRET)

    started = await startTelemetry({ env: {} })
    const span = trace.getTracer('e2e').startSpan('array', {
      attributes: {
        'url.full': [`/a?token=${SECRET}`],
        'url.path': `/b?token=${SECRET}`,
        'http.url': ['/health'],
        'url.original': ['/c#part', null]
      }
    })
    span.addLink({
      context: span.spanContext(),
      attributes: { 'url.original': `https://u:${SECRET}${AT}host/c` }
    })
    span.end()
    await started.shutdown()
    expect(collector.bodies.join('\n')).not.toContain(SECRET)
    expect(collector.bodies.join('\n')).toContain(`https://REDACTED:REDACTED${AT}host/c`)
  })

  it('exports no URL secret from a span that refuses to be rewritten', async () => {
    // Scenario: code in the process made a URL attribute refuse writes, so it must reach the
    // export as a redacted copy and never as it was recorded.
    started = await startTelemetry({ env: {} })
    const span = trace.getTracer('e2e').startSpan('read-only')
    const { attributes } = span as unknown as { attributes: object }
    Object.defineProperty(attributes, 'url.full', {
      get: (): string => `https://api.example.test/reset?token=${SECRET}`,
      set: (): never => {
        throw new Error('refused')
      },
      enumerable: true,
      configurable: true
    })

    expect(() => span.end()).not.toThrow()
    await started.shutdown()
    expect(collector.bodies.join('\n')).toContain('read-only')
    expect(collector.bodies.join('\n')).not.toContain(SECRET)
  })

  it('exports no URL secret from a span whose attributes, events and links are frozen', async () => {
    // Scenario: code in the process froze what the redaction rewrites.
    started = await startTelemetry({ env: {} })
    const tracer = trace.getTracer('e2e')
    const url = `https://api.example.test/reset?token=${SECRET}`
    const own = tracer.startSpan('frozen-attributes', { attributes: { 'url.full': url } })
    Object.freeze((own as unknown as { attributes: object }).attributes)
    const carried = tracer.startSpan('frozen-carriers')
    carried.addEvent('request', { 'url.full': url })
    carried.addLink({ context: own.spanContext(), attributes: { 'url.full': url } })
    const { events, links } = carried as unknown as { events: object[]; links: object[] }
    for (const held of [events, links]) {
      Object.freeze(held[0])
      Object.freeze(held)
    }

    own.end()
    carried.end()
    await started.shutdown()
    const exported = collector.bodies.join('\n')
    expect(exported).toContain('frozen-attributes')
    expect(exported).toContain('frozen-carriers')
    expect(exported).not.toContain(SECRET)
  })

  it.each(['db.system', 'db.system.name'])(
    'cuts the statement a span records itself when it declares Redis in %s',
    async (system) => {
      // Scenario: a span written by hand, or by another Redis client, records the whole command in
      // its own attributes; only the command name may leave. A SQL statement is left as recorded.
      started = await startTelemetry({ env: {} })
      recordSpan('own-redis', {
        [system]: 'redis',
        'db.statement': `SET session ${SECRET}`,
        'db.query.text': `AUTH ${SECRET}`
      })
      recordSpan('own-sql', { [system]: 'postgresql', 'db.statement': 'SELECT 1' })
      await started.shutdown()

      expect(collector.bodies.join('\n')).not.toContain(SECRET)
      const own = spanAttributes(collector.bodies[0] ?? '', 'own-redis')
      expect(own['db.statement']).toBe('SET')
      expect(own['db.query.text']).toBe('AUTH')
      expect(spanAttributes(collector.bodies[0] ?? '', 'own-sql')['db.statement']).toBe('SELECT 1')
    }
  )

  it('drops the Redis statement it cannot rewrite, and the events it cannot read', async () => {
    // Scenario: an attribute that cannot be read stops the rewrite of a Redis span, and an event
    // that cannot be read stops the rewrite of the events; neither may leave as recorded.
    started = await startTelemetry({ env: {} })
    const tracer = trace.getTracer('e2e')
    const refuse = (): never => {
      throw new Error('refused')
    }
    const own = tracer.startSpan('unreadable-redis', {
      attributes: { 'db.system': 'redis', 'db.statement': `SET key ${SECRET}` }
    })
    const { attributes } = own as unknown as { attributes: object }
    let reads = 0
    Object.defineProperty(attributes, 'url.query', {
      enumerable: true,
      get: (): string => {
        reads += 1
        if (reads === 1) refuse()
        return SECRET
      }
    })
    const evented = tracer.startSpan('unreadable-event')
    evented.addEvent('cache', { 'url.full': `/reset?token=${SECRET}` })
    const { events } = evented as unknown as { events: object[] }
    Object.defineProperty(events[0], 'attributes', { get: refuse, enumerable: true })

    expect(() => {
      own.end()
      evented.end()
    }).not.toThrow()
    await started.shutdown()

    const body = collector.bodies.join('\n')
    expect(body).toContain('unreadable-redis')
    expect(body).toContain('unreadable-event')
    expect(body).not.toContain(SECRET)
  })

  it('drops the statement it cannot rewrite with the URL rule switched off', async () => {
    // Scenario: the fallback removes what the Redis rule would have rewritten, and leaves the URL
    // attributes the host chose to keep.
    started = await startTelemetry({ env: {}, unsafe: { disableUrlRedaction: true } })
    const span = trace.getTracer('e2e').startSpan('unreadable-statement', {
      attributes: { 'db.system': 'redis', 'url.full': '/kept?x=1' }
    })
    const { attributes } = span as unknown as { attributes: object }
    let reads = 0
    Object.defineProperty(attributes, 'db.statement', {
      enumerable: true,
      get: (): string => {
        reads += 1
        if (reads === 1) throw new Error('refused')
        return `SET key ${SECRET}`
      }
    })

    span.end()
    await started.shutdown()

    const body = collector.bodies.join('\n')
    expect(body).toContain('/kept?x=1')
    expect(body).not.toContain(SECRET)
  })

  it('redacts a URL attribute that cannot be written', async () => {
    // Scenario: one read-only property is enough for a write in place to fail.
    started = await startTelemetry({ env: {} })
    const span = trace.getTracer('e2e').startSpan('one-read-only')
    const { attributes } = span as unknown as { attributes: object }
    Object.defineProperty(attributes, 'url.full', {
      value: `https://api.example.test/reset?token=${SECRET}`,
      enumerable: true,
      configurable: true
    })

    span.end()
    await started.shutdown()
    expect(collector.bodies.join('\n')).toContain('https://api.example.test/reset')
    expect(collector.bodies.join('\n')).not.toContain(SECRET)
  })

  it('keeps no value it cannot copy, and drops a span that takes no copy', async () => {
    // Scenario: what cannot be read is removed, and a span that will not take the redacted copy
    // is not exported at all.
    started = await startTelemetry({ env: {} })
    const tracer = trace.getTracer('e2e')
    const url = `https://api.example.test/reset?token=${SECRET}`
    const refuse = (): never => {
      throw new Error('refused')
    }
    const unreadable = tracer.startSpan('unreadable-url', { attributes: { 'url.full': url } })
    const uncopyable = tracer.startSpan('uncopyable', { attributes: { 'url.full': url } })
    const held = (span: unknown): object => (span as { attributes: object }).attributes
    Object.defineProperty(held(unreadable), 'http.url', {
      value: Object.defineProperty([''], 0, { get: refuse }),
      enumerable: true,
      configurable: true
    })
    Object.defineProperty(held(uncopyable), 'note', { get: refuse, enumerable: true })
    const kept = tracer.startSpan('refusing-copy', { attributes: { 'url.full': url } })
    Object.defineProperty(kept, 'attributes', { writable: false })
    Object.freeze(kept.spanContext())
    const trapped = tracer.startSpan('throwing-copy')
    const recorded = { 'url.full': url }
    Object.defineProperty(trapped, 'attributes', { get: () => recorded, set: refuse })

    for (const span of [unreadable, uncopyable, kept, trapped]) {
      expect(() => span.end()).not.toThrow()
    }
    await started.shutdown()
    const exported = collector.bodies.join('\n')
    expect(exported).not.toContain(SECRET)
    expect(exported).toContain('unreadable-url')
    expect(exported).toContain('uncopyable')
    expect(exported).not.toContain('refusing-copy')
    expect(exported).not.toContain('throwing-copy')
  })

  it.each([
    ['removes the events', false],
    ['removes them from a frozen array too', true]
  ])('%s when an event refuses to be read', async (_outcome, isFrozen) => {
    // Scenario: code in the process altered an event, so it cannot be redacted and must not be
    // exported as it was recorded.
    started = await startTelemetry({ env: {} })
    const span = trace.getTracer('e2e').startSpan('refusing')
    span.addEvent('request', { 'url.full': '/p' })
    const { events } = span as unknown as { events: object[] }
    Object.defineProperty(events[0], 'attributes', {
      get: (): never => {
        throw new Error('refused')
      }
    })
    if (isFrozen) Object.freeze(events)

    expect(() => span.end()).not.toThrow()
    await started.shutdown()
    expect(collector.bodies.join('\n')).toContain('refusing')
    expect(collector.bodies.join('\n')).not.toContain('url.full')
  })

  it('exports the URL attributes as recorded, and warns, when URL redaction is opted out', async () => {
    // Scenario: the explicit opt-out does something, which is what makes it an opt-out, and it
    // is loud: a process warning with the library code is emitted at boot.
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    started = await startTelemetry({ env: {}, unsafe: { disableUrlRedaction: true } })
    recordSpan('server', { 'url.full': `/reset?token=${SECRET}` })
    await started.shutdown()

    expect(collector.bodies.join('\n')).toContain(SECRET)
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('URL redaction is disabled'), {
      type: 'SecurityWarning',
      code: 'BYMAX_TELEMETRY_UNSAFE_REDACTION_DISABLED',
      detail: ''
    })
  })
})
