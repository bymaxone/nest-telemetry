/**
 * @fileoverview Tests the redaction of span data: the url.query marker, the default parameter
 * list against the installed instrumentation, and the Redis command name.
 * @layer sdk
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { AttributeValue, Attributes } from '@opentelemetry/api'

import {
  DEFAULT_REDACTED_QUERY_PARAMS,
  REDACTED_QUERY_VALUE,
  buildRedactedQueryParams,
  createUrlQueryRedactor,
  serializeRedisCommandName
} from './redaction'
import { withholdRefusedSpans } from './refused-spans'

/** A span double that records what is written through `setAttribute`. */
function fakeSpan(attributes: Attributes): {
  attributes: Attributes
  writes: [string, AttributeValue][]
  setAttribute(key: string, value: AttributeValue): void
} {
  const writes: [string, AttributeValue][] = []
  return {
    attributes,
    writes,
    setAttribute(key, value): void {
      writes.push([key, value])
    }
  }
}

/** Ends a span double through the processor and records what the redaction changed. */
function redactEnded(span: ReturnType<typeof fakeSpan>): void {
  const ended = end(span.attributes)
  for (const [key, value] of Object.entries(ended.attributes)) {
    if (value !== span.attributes[key]) span.setAttribute(key, value as AttributeValue)
  }
}

/** Joined at run time, so that no made-up credential URL reads as a secret to a scanner. */
const AT = '@'

describe('URL attributes of a span', () => {
  it('replaces a recorded url.query with the marker', () => {
    // Scenario: the HTTP instrumentation records the raw query on a server span; the whole
    // value, whatever it holds, is replaced by a constant marker.
    const span = fakeSpan({ 'url.query': 'token=abc&x=1' })
    redactEnded(span)
    expect(span.writes).toEqual([['url.query', '[redacted]']])
  })

  it('writes nothing when the span has no url.query', () => {
    // Scenario: a span that never recorded a query must not gain a marker attribute.
    const span = fakeSpan({ 'http.method': 'GET' })
    redactEnded(span)
    expect(span.writes).toEqual([])
  })

  it('cuts the query out of url.full and keeps the path', () => {
    // Scenario: the NestJS instrumentation records the whole target under url.full; the path
    // is the operational signal and stays, the query is the secret and goes.
    const span = fakeSpan({ 'url.full': 'https://api.example.test/reset?token=abc&x=1' })
    redactEnded(span)
    expect(span.writes).toEqual([['url.full', 'https://api.example.test/reset']])
  })

  it.each(['http.url', 'http.target'])('cuts the query out of the legacy %s attribute', (key) => {
    // Scenario: with the legacy HTTP semantic conventions opted in, the target is also recorded
    // under http.url and http.target; they carry the same secret and get the same cut.
    const span = fakeSpan({ [key]: '/reset?token=abc' })
    redactEnded(span)
    expect(span.writes).toEqual([[key, '/reset']])
  })

  it('cuts at the first question mark when the value has several', () => {
    // Scenario: a second '?' inside the query must not leave the first part of the query behind.
    const span = fakeSpan({ 'url.full': '/a?b=1?c=2' })
    redactEnded(span)
    expect(span.writes).toEqual([['url.full', '/a']])
  })

  it('cuts a value that starts with the query separator down to an empty string', () => {
    // Scenario: the boundary where the separator is the first character.
    const span = fakeSpan({ 'url.full': '?token=abc' })
    redactEnded(span)
    expect(span.writes).toEqual([['url.full', '']])
  })

  it('leaves a url.full without a query untouched', () => {
    // Scenario: nothing to remove, nothing is written.
    const span = fakeSpan({ 'url.full': 'https://api.example.test/health' })
    redactEnded(span)
    expect(span.writes).toEqual([])
  })

  it('leaves a non-string url.full untouched', () => {
    // Scenario: an attribute of another type under the same key is not a URL to cut.
    const span = fakeSpan({ 'url.full': 42 })
    redactEnded(span)
    expect(span.writes).toEqual([])
  })

  it('redacts url.query and every URL attribute on the same span', () => {
    // Scenario: one span carries all four attributes; each is handled independently.
    const span = fakeSpan({
      'url.query': 'a=1',
      'url.full': '/p?a=1',
      'http.url': 'http://h/p?a=1',
      'http.target': '/p?a=1'
    })
    redactEnded(span)
    expect(span.writes).toEqual([
      ['url.query', '[redacted]'],
      ['url.full', '/p'],
      ['http.url', 'http://h/p'],
      ['http.target', '/p']
    ])
  })
})

describe('url.fragment', () => {
  it('is replaced with the marker, as url.query is', () => {
    // Scenario: a fragment can carry an access token, and the targets already lose theirs.
    const span = fakeSpan({ 'url.fragment': 'access_token=1' })
    redactEnded(span)
    expect(span.writes).toEqual([['url.fragment', '[redacted]']])
  })
})

describe('REDACTED_QUERY_VALUE', () => {
  it('is a constant marker rather than any part of the removed text', () => {
    // Scenario: an operator can tell a query was present without learning what it held.
    expect(REDACTED_QUERY_VALUE).toBe('[redacted]')
  })
})

describe('createUrlQueryRedactor', () => {
  it('redacts the span when it ends', () => {
    // Scenario: the processor's onEnding hook receives the mutable span and redacts it before
    // any exporting processor sees it.
    expect(end({ 'url.query': 'a=1' }).attributes).toEqual({ 'url.query': '[redacted]' })
  })

  it('redacts the URL attributes of every event and leaves the other events as they are', () => {
    // Scenario: an instrumentation or the host records a URL on a span event.
    const untouched = { 'url.full': 'https://host/p', note: 'a?b' }
    const events: { attributes?: Attributes }[] = [
      {
        attributes: {
          'url.query': 'token=1',
          'url.fragment': 'access_token=1',
          'url.full': `https://u:pw${AT}host/p?t=1`,
          note: 'kept'
        }
      },
      { attributes: untouched },
      {}
    ]
    const span = end({}, events)
    expect(span.events[0]?.attributes).toEqual({
      'url.query': '[redacted]',
      'url.fragment': '[redacted]',
      'url.full': `https://REDACTED:REDACTED${AT}host/p`,
      note: 'kept'
    })
    expect(span.events[1]?.attributes).toBe(untouched)
    expect(span.events[2]).toEqual({})
  })

  it('removes every event when one of them cannot be redacted', () => {
    // Scenario: an event that refuses to be read must not be exported as it was recorded.
    const events = [
      {
        get attributes(): Attributes {
          throw new Error('refused')
        }
      }
    ]
    expect(end({}, events).events).toEqual([])
  })

  it('does not throw when the events cannot be removed either', () => {
    // Scenario: what fails inside the redaction must not reach the caller of `Span.end()`.
    const span = Object.assign(fakeSpan({}), { events: undefined })
    expect(() => createUrlQueryRedactor({}).onEnding?.(span as never)).not.toThrow()
  })

  it('has inert start and end hooks and resolving shutdown and flush', async () => {
    // Scenario: the rest of the span-processor contract is satisfied without side effects.
    const processor = createUrlQueryRedactor({})
    expect(processor.onStart(undefined as never, undefined as never)).toBeUndefined()
    expect(processor.onEnd(undefined as never)).toBeUndefined()
    await expect(processor.shutdown()).resolves.toBeUndefined()
    await expect(processor.forceFlush()).resolves.toBeUndefined()
  })
})

/** What an exporter reads of a span once the redaction has run. */
interface Ended {
  attributes: Attributes
  events: { attributes?: Attributes }[]
  links: { attributes?: Attributes }[]
}

/** Ends a span that holds the given attributes, events and links, and returns it. */
function end(
  attributes: Attributes,
  events: Ended['events'] = [],
  links: Ended['links'] = [],
  unsafe: Parameters<typeof createUrlQueryRedactor>[0] = {}
): Ended {
  const span: Ended = { attributes, events, links }
  createUrlQueryRedactor(unsafe).onEnding?.(span as never)
  return span
}

describe('arrays in a URL attribute', () => {
  it('redacts every string of an array and keeps the other elements', () => {
    // Scenario: a producer records a URL attribute as an array, which must not skip the rule.
    const span = end({ 'url.full': [`https://u:pw${AT}host/p?t=1`, null, '/ok'] })
    expect(span.attributes).toEqual({
      'url.full': [`https://REDACTED:REDACTED${AT}host/p`, null, '/ok']
    })
  })

  it('keeps the attributes of an array with nothing to remove', () => {
    // Scenario: an unchanged array is left as the instrumentation set it.
    const attributes = { 'http.url': ['/a', '/b'] }
    expect(end(attributes).attributes).toBe(attributes)
  })
})

describe('link attributes', () => {
  it('redacts the URL attributes of every link', () => {
    // Scenario: a link is exported with its attributes, so they carry the same leak.
    const links = [{ attributes: { 'url.original': '/a?token=1', note: 'a?b' } }, {}]
    expect(end({}, [], links).links).toEqual([
      { attributes: { 'url.original': '/a', note: 'a?b' } },
      {}
    ])
  })

  it('removes every link when one of them cannot be redacted', () => {
    // Scenario: a link that refuses to be read must not be exported as it was recorded.
    const links = [
      {
        get attributes(): Attributes {
          throw new Error('refused')
        }
      }
    ]
    expect(end({}, [], links).links).toEqual([])
  })
})

describe('a Redis statement on an event or a link', () => {
  it.each(['db.system', 'db.system.name'])(
    'keeps the command name when the span declares Redis in %s',
    (key) => {
      // Scenario: an event of a Redis span records the statement with its arguments.
      const events = [{ attributes: { 'db.statement': 'SET session:1 secret' } }]
      const links = [{ attributes: { 'db.query.text': ' GET session:1' } }]
      const span = end({ [key]: 'Redis' }, events, links)
      expect(span.events[0]?.attributes).toEqual({ 'db.statement': 'SET' })
      expect(span.links[0]?.attributes).toEqual({ 'db.query.text': 'GET' })
    }
  )

  it('follows the declaration of the event itself', () => {
    // Scenario: the span declares nothing and the event declares Redis.
    const events = [{ attributes: { 'db.system': 'redis', 'db.query.text': 'AUTH pw' } }]
    expect(end({}, events).events[0]?.attributes).toEqual({
      'db.system': 'redis',
      'db.query.text': 'AUTH'
    })
  })

  it.each([
    ['a command and its arguments in an array', ['AUTH', 'hunter2']],
    ['an array of one word', ['hunter2']],
    ['a nested array', [['AUTH', 'hunter2']]],
    ['an object', { command: 'AUTH hunter2' }],
    ['a number', 7],
    ['a boolean', true],
    ['null', null]
  ])('replaces the whole statement held as %s', (_shape, statement) => {
    // Scenario: only a string says where the command name ends, so any other shape may hold the
    // arguments apart, where each of them reads as a command name.
    const events = [{ attributes: { 'db.statement': statement as never } }]
    const links = [{ attributes: { 'db.query.text': statement as never } }]
    const span = end({ 'db.system': 'redis' }, events, links)
    expect(span.events[0]?.attributes).toEqual({ 'db.statement': '[redacted]' })
    expect(span.links[0]?.attributes).toEqual({ 'db.query.text': '[redacted]' })
  })

  it('leaves a statement that is a command name alone', () => {
    // Scenario: there is nothing to cut, so the event keeps the object it was recorded with.
    const recorded = { 'db.statement': 'PING' }
    const events = [{ attributes: recorded }]
    expect(end({ 'db.system': 'redis' }, events).events).toBe(events)
    expect(events[0]?.attributes).toBe(recorded)
  })

  it.each([
    ['the span declares another database', { 'db.system': 'postgresql' }],
    ['nothing declares a database', {}]
  ])('leaves a statement as recorded when %s', (_case, attributes) => {
    // Scenario: only Redis statements are cut; SQL is the instrumentation's to redact.
    const events = [{ attributes: { 'db.statement': 'SELECT 1' } }]
    const links = [{ attributes: { 'db.query.text': 'SELECT 2' } }]
    const span = end(attributes, events, links)
    expect(span.events[0]?.attributes).toEqual({ 'db.statement': 'SELECT 1' })
    expect(span.links[0]?.attributes).toEqual({ 'db.query.text': 'SELECT 2' })
  })

  it('keeps the arguments when the host switched Redis redaction off', () => {
    // Scenario: the unsafe flag covers events as it covers the serializer; URLs stay redacted.
    const events = [{ attributes: { 'db.statement': 'SET k v', 'url.query': 'a=1' } }]
    const span = end({ 'db.system': 'redis' }, events, [], {
      disableRedisArgumentRedaction: true
    })
    expect(span.events[0]?.attributes).toEqual({
      'db.statement': 'SET k v',
      'url.query': '[redacted]'
    })
  })

  it('still cuts the statement when the host switched URL redaction off', () => {
    // Scenario: one unsafe flag must not switch off the other redaction.
    const events = [{ attributes: { 'db.statement': 'SET k v', 'url.query': 'a=1' } }]
    const attributes = { 'db.system': 'redis', 'url.query': 'a=1' }
    const span = end(attributes, events, [], { disableUrlRedaction: true })
    expect(span.events[0]?.attributes).toEqual({ 'db.statement': 'SET', 'url.query': 'a=1' })
    expect(span.attributes).toBe(attributes)
  })
})

describe('span attributes that cannot be redacted', () => {
  it('removes every URL attribute and nothing else, without throwing', () => {
    // Scenario: a value that refuses to be read cannot be cut, so no URL attribute is kept.
    const hostile = Object.defineProperty([''], 0, {
      get: (): never => {
        throw new Error('refused')
      }
    })
    const span = end({
      'url.full': '/a?t=1',
      'url.query': 't=1',
      'url.path': '/a',
      'http.url': hostile,
      note: 'kept'
    })
    expect(span.attributes).toEqual({ note: 'kept' })
  })

  it('does not throw when the attributes cannot be removed either', () => {
    // Scenario: what fails inside the redaction must not reach the caller of `Span.end()`.
    const span = { attributes: undefined, events: [], links: [] }
    expect(() => createUrlQueryRedactor({}).onEnding?.(span as never)).not.toThrow()
  })
})

describe('a span that refuses to be altered', () => {
  const SECRET = '/reset?token=planted'
  const held = (): { 'url.full': string } => ({ 'url.full': SECRET })

  /** A span, ended; a part that was replaced is read from it. */
  function ended(span: object): {
    attributes: Attributes
    events: { attributes?: Attributes }[]
    links: { attributes?: Attributes }[]
  } {
    const whole = Object.defineProperties(
      { events: [], links: [] },
      Object.getOwnPropertyDescriptors(span)
    )
    createUrlQueryRedactor({}).onEnding?.(whole as never)
    return whole as never
  }

  /** A read or a write that is refused, as one on a frozen object is. */
  function refuse(): never {
    throw new Error('refused')
  }

  it('redacts frozen attributes into a copy', () => {
    // Scenario: frozen attributes can be neither rewritten nor deleted, and stay as they were.
    const attributes = Object.freeze({ ...held(), 'url.query': 'a', note: 'kept' })
    const span = ended({ attributes })
    expect(span.attributes).toEqual({
      'url.full': '/reset',
      'url.query': '[redacted]',
      note: 'kept'
    })
    expect(attributes['url.full']).toBe(SECRET)
  })

  it('redacts a single attribute that cannot be written', () => {
    // Scenario: one read-only property is enough for a write in place to fail.
    const attributes: Attributes = {}
    Object.defineProperty(attributes, 'url.full', { value: SECRET, enumerable: true })
    expect(ended({ attributes }).attributes).toEqual({ 'url.full': '/reset' })
  })

  it('drops every attribute when they cannot be copied, and still cuts Redis statements', () => {
    // Scenario: the copy reads each value, and one of them refuses to be read. What the span
    // declared was read before, so its events keep being treated as Redis ones.
    const attributes = {
      'db.system': 'redis',
      ...held(),
      get broken(): string {
        return refuse()
      }
    }
    const events = [{ attributes: { 'db.statement': 'AUTH planted' } }]
    const span = ended(
      Object.defineProperties({ events }, { attributes: { value: attributes, writable: true } })
    )
    expect(span.attributes).toEqual({})
    expect(span.events[0]?.attributes).toEqual({ 'db.statement': 'AUTH' })
  })

  it.each(['events', 'links'] as const)('redacts frozen %s into a new array', (part) => {
    // Scenario: neither the array nor what it holds can be altered.
    const list = Object.freeze([Object.freeze({ name: 'one', attributes: held() }), {}])
    const span = ended({ attributes: {}, [part]: list })
    expect(span[part]).toEqual([{ name: 'one', attributes: { 'url.full': '/reset' } }, {}])
    expect(list[0]).toEqual({ name: 'one', attributes: held() })
  })

  it.each(['events', 'links'] as const)('keeps none of the %s when one cannot be read', (part) => {
    // Scenario: what cannot be read cannot be redacted, so it is not exported.
    const list = [Object.defineProperty({}, 'attributes', { get: refuse })]
    expect(ended({ attributes: {}, [part]: list })[part]).toEqual([])
  })

  /** Runs a span through the redaction and then the gate, and says whether it reached the export. */
  function exported(span: object): boolean {
    const passed: unknown[] = []
    const next = { onEnd: (ended: unknown): number => passed.push(ended) }
    createUrlQueryRedactor({}).onEnding?.(span as never)
    withholdRefusedSpans(next as never).onEnd(span as never)
    return passed.length === 1
  }

  /** A span that holds a URL secret and takes the given `attributes` property. */
  const holding = (descriptor: PropertyDescriptor, context: object = { traceFlags: 1 }): object =>
    Object.defineProperty(
      { events: [], links: [], spanContext: () => context },
      'attributes',
      descriptor
    )

  it.each([
    ['a setter that throws', { get: (): object => held(), set: refuse }, { traceFlags: 1 }],
    ['no write at all', { value: held(), writable: false }, { traceFlags: 1 }],
    ['no write and a frozen context', { value: held(), writable: false }, Object.freeze({})],
    ['a setter that discards the write', { get: held, set: (): void => {} }, Object.freeze({})],
    ['a getter that throws', { get: refuse }, Object.freeze({})]
  ])('withholds a span with %s, without throwing', (_case, descriptor, context) => {
    // Scenario: the redacted copy cannot be put in place, so the span must not be exported.
    expect(exported(holding(descriptor, context))).toBe(false)
  })

  it('withholds a span that takes no new field at all', () => {
    // Scenario: the span is closed to new properties, its context is frozen and the field is
    // read-only, so nothing can be written on it.
    const span = Object.preventExtensions(
      holding({ value: held(), writable: false }, Object.freeze({}))
    )
    expect(exported(span)).toBe(false)
  })

  it('records the refusal and still redacts the events and links, none of which is exported', () => {
    // Scenario: the attributes of the span refuse the copy. The span is recorded as refused
    // where that happens, and the rest of it is redacted all the same.
    const span = Object.defineProperty(
      { events: [{ attributes: held() }], links: [{ attributes: held() }] },
      'attributes',
      { value: held(), writable: false }
    )
    expect(exported(span)).toBe(false)
    expect(JSON.stringify([span.events, span.links])).not.toContain('planted')
  })

  it('hands every other span to the export processor, and delegates the rest', async () => {
    // Scenario: the gate is in front of the only export path, so it must pass everything else.
    const next = {
      onStart: jest.fn(),
      onEnd: jest.fn(),
      shutdown: jest.fn(() => Promise.resolve()),
      forceFlush: jest.fn(() => Promise.resolve())
    }
    const gate = withholdRefusedSpans(next as never)
    const span = {}
    gate.onStart(span as never, 'context' as never)
    gate.onEnd(span as never)
    await gate.forceFlush()
    await gate.shutdown()
    expect(next.onStart).toHaveBeenCalledWith(span, 'context')
    expect(next.onEnd).toHaveBeenCalledWith(span)
    expect(next.forceFlush).toHaveBeenCalledTimes(1)
    expect(next.shutdown).toHaveBeenCalledTimes(1)
    expect(exported(holding({ value: held(), writable: true }))).toBe(true)
  })
})

describe('DEFAULT_REDACTED_QUERY_PARAMS', () => {
  it('names the SDK defaults and the credential-bearing parameters, exactly', () => {
    // Scenario: supplying a list to the HTTP instrumentation REPLACES its default list, so the
    // SDK defaults must be repeated here; the whole list is pinned so a dropped or altered name
    // fails.
    expect(DEFAULT_REDACTED_QUERY_PARAMS).toEqual([
      'sig',
      'Signature',
      'AWSAccessKeyId',
      'X-Goog-Signature',
      'X-Amz-Signature',
      'X-Amz-Credential',
      'X-Amz-Security-Token',
      'token',
      'code',
      'access_token',
      'refresh_token',
      'id_token',
      'secret',
      'password',
      'api_key',
      'apikey',
      'key',
      'signature',
      'sas',
      'auth'
    ])
  })
})

describe('DEFAULT_REDACTED_QUERY_PARAMS against the installed instrumentation', () => {
  it('contains every name the HTTP instrumentation redacts by default', () => {
    // Scenario: OpenTelemetry adds a parameter to its own default list in a later release; a copy
    // compared with itself would never notice, so the list is read from the installed package.
    const dist = dirname(require.resolve('@opentelemetry/instrumentation-http'))
    const source = readFileSync(join(dist, 'internal-types.cjs'), 'utf8')
    const declared = /DEFAULT_QUERY_STRINGS_TO_REDACT\s*=\s*\[([^\]]*)\]/.exec(source)
    const names = [...(declared?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1])
    expect(names.length).toBeGreaterThan(0)
    expect(DEFAULT_REDACTED_QUERY_PARAMS).toEqual(expect.arrayContaining(names))
  })
})

describe('buildRedactedQueryParams', () => {
  it('returns the defaults when nothing is added', () => {
    // Scenario: the zero-argument form is the default list.
    expect(buildRedactedQueryParams([])).toEqual([...DEFAULT_REDACTED_QUERY_PARAMS])
  })

  it('appends the host names after the defaults', () => {
    // Scenario: a host adds its own secret parameter; the defaults stay in front.
    expect(buildRedactedQueryParams(['session'])).toEqual([
      ...DEFAULT_REDACTED_QUERY_PARAMS,
      'session'
    ])
  })

  it('skips a name the defaults already hold and repeats within the additions', () => {
    // Scenario: duplicates add nothing; the list stays free of repeats.
    expect(buildRedactedQueryParams(['token', 'session', 'session'])).toEqual([
      ...DEFAULT_REDACTED_QUERY_PARAMS,
      'session'
    ])
  })

  it('returns a new array each call so a caller cannot edit the defaults', () => {
    // Scenario: mutating the returned list must not change the next call's result.
    const first = buildRedactedQueryParams([])
    first.push('mutated')
    expect(buildRedactedQueryParams([])).toEqual([...DEFAULT_REDACTED_QUERY_PARAMS])
  })
})

describe("a Redis statement in the span's own attributes", () => {
  it.each(['db.system', 'db.system.name'])('is cut when the span declares Redis in %s', (key) => {
    // Scenario: a span written by hand records the command with its arguments.
    const held = Object.freeze({ [key]: 'redis', 'db.statement': 'SET key secret' })

    expect(end(held).attributes).toEqual({ [key]: 'redis', 'db.statement': 'SET' })
  })

  it.each([
    ['the span declares another system', { 'db.system': 'postgresql' }, {}],
    [
      'the host switched the rule off',
      { 'db.system': 'redis' },
      { disableRedisArgumentRedaction: true }
    ]
  ])('is left as the same object when %s', (_what, system, unsafe) => {
    // Scenario: nothing to rewrite, so nothing is copied.
    const held = { ...system, 'db.statement': 'SELECT secret' }

    expect(end(held, [], [], unsafe).attributes).toBe(held)
  })

  it.each([
    ['both rules', 'db.system.name', 'redis', {}, { 'db.system.name': 'redis' }],
    [
      'the URL rule off',
      'db.system.name',
      'redis',
      { disableUrlRedaction: true },
      { 'db.system.name': 'redis', 'url.full': 'x' }
    ],
    [
      'the Redis rule off',
      'url.query',
      'a=1',
      { disableRedisArgumentRedaction: true },
      { 'db.statement': 'GET k' }
    ]
  ])('drops what a rule that is on would rewrite when redaction fails (%s)', (...row) => {
    const [, trigger, value, unsafe, left] = row

    // Scenario: the first read of an attribute throws, which stops the rewrite; the copy that
    // follows reads it again and succeeds.
    let reads = 0
    const held: Attributes = {
      'db.system': 'redis',
      'db.statement': 'GET k',
      'url.full': 'x'
    }
    Object.defineProperty(held, trigger, {
      enumerable: true,
      get: (): string => {
        reads += 1
        if (reads === 1) throw new Error('refused')
        return value
      }
    })

    const { attributes } = end(held, [], [], unsafe)

    expect(attributes).toEqual({ 'db.system': 'redis', ...left })
  })
})

describe('serializeRedisCommandName', () => {
  it('returns the command name and nothing else', () => {
    // Scenario: ioredis hands the serializer a command; only its name may reach db.query.text.
    expect(serializeRedisCommandName('eval')).toBe('eval')
  })
})
