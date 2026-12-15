/**
 * @fileoverview Tests option defaulting and validation of the trace query surface.
 * @layer admin
 */
import { runInNewContext } from 'node:vm'

import { ADMIN_DEFAULTS, ADMIN_CEILINGS, isUnsafeText, resolveAdminOptions } from './admin-options'

describe('resolveAdminOptions', () => {
  it('applies every default when nothing is given and leaves the store unset', () => {
    // Scenario: an empty registration is valid; reads then refuse with not_configured.
    const resolved = resolveAdminOptions({})
    expect(resolved.storeUrl).toBeUndefined()
    expect(resolved.authorization).toBeUndefined()
    expect(resolved.selector).toEqual({})
    expect(resolved.maxWindowMs).toBe(ADMIN_DEFAULTS.maxWindowMs)
    expect(resolved.maxLimit).toBe(ADMIN_DEFAULTS.maxLimit)
    expect(resolved.maxSpans).toBe(ADMIN_DEFAULTS.maxSpans)
    expect(resolved.timeoutMs).toBe(ADMIN_DEFAULTS.timeoutMs)
    expect(resolved.maxResponseBytes).toBe(ADMIN_DEFAULTS.maxResponseBytes)
    expect(resolved.includeExceptionStacks).toBe(false)
  })

  it('normalises a store url to its origin and path without a trailing slash', () => {
    // Scenario: a trailing slash would double up when a constant path is appended.
    expect(resolveAdminOptions({ storeUrl: 'http://tempo:3200/' }).storeUrl).toBe(
      'http://tempo:3200'
    )
    expect(resolveAdminOptions({ storeUrl: 'https://t.example/tempo/' }).storeUrl).toBe(
      'https://t.example/tempo'
    )
  })

  it.each([
    ['not a url', 'not a url'],
    ['a file url', 'file:///etc/passwd'],
    ['credentials', 'http://user:pw@tempo:3200'],
    ['a query', 'http://tempo:3200/?x=1'],
    ['a fragment', 'http://tempo:3200/#x'],
    ['a non-string', 5]
  ])('refuses a store url with %s and names the option only', (_label, value) => {
    // Scenario: the address is the SSRF boundary; it is checked once, and never echoed.
    let message = ''
    try {
      resolveAdminOptions({ storeUrl: value as string })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('storeUrl')
    expect(message).not.toContain('passwd')
    expect(message).not.toContain('pw@')
  })

  it.each([
    'maxWindowMs',
    'maxLimit',
    'maxSpans',
    'maxAttributes',
    'maxAttributeValueChars',
    'maxEvents',
    'timeoutMs',
    'maxResponseBytes'
  ] as const)('refuses %s that is not a positive integer or exceeds its ceiling', (name) => {
    // Scenario: every bound is validated; zero, fractions, NaN and values above the ceiling fail.
    const ceiling = ADMIN_CEILINGS[name]
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, ceiling + 1, '5']) {
      expect(() => resolveAdminOptions({ [name]: bad })).toThrow(name)
    }
    expect(resolveAdminOptions({ [name]: ceiling })[name]).toBe(ceiling)
  })

  it('accepts a structured selector and refuses a raw string or bad keys and values', () => {
    // Scenario: the selector is equalities on resource attributes, never TraceQL text.
    expect(resolveAdminOptions({ selector: { 'service.namespace': 'shop' } }).selector).toEqual({
      'service.namespace': 'shop'
    })
    for (const bad of [
      '{ resource.a="b" }',
      null,
      [],
      { 'a b': 'x' },
      { a: 5 },
      { a: '' },
      { '': 'x' }
    ]) {
      expect(() => resolveAdminOptions({ selector: bad as never })).toThrow('selector')
    }
  })

  it('refuses a selector the copy would empty, which would leave every read unscoped', () => {
    // Scenario: a __proto__ key runs the prototype setter, and a Map or an instance has no own keys.
    class Scope {
      get tenant(): string {
        return 'a'
      }
    }
    for (const bad of [
      JSON.parse('{"__proto__":"a"}'),
      JSON.parse('{"tenant":"a","__proto__":"b"}'),
      new Map([['tenant', 'a']]),
      new Set(['tenant']),
      new Scope(),
      Object.create({ tenant: 'a' })
    ]) {
      expect(() => resolveAdminOptions({ selector: bad as never })).toThrow('selector')
    }
  })

  it('refuses a selector whose scope could be hidden from the copy', () => {
    // Scenario: inherited, hidden, computed or symbol-keyed equalities must fail the boot.
    let reads = 0
    for (const bad of [
      Object.create(Object.assign(Object.create(null), { tenant: 'a' })),
      Object.defineProperty({}, 'tenant', { value: 'a' }),
      {
        get tenant(): string {
          reads += 1
          return 'a'
        }
      },
      Object.defineProperty({}, 'tenant', { set: jest.fn(), enumerable: true }),
      { [Symbol('tenant')]: 'a' },
      { service: 'b', [Symbol('tenant')]: 'a' },
      runInNewContext("({ tenant: 'a' })")
    ]) {
      expect(() => resolveAdminOptions({ selector: bad as never })).toThrow(
        'selector must be a record of resource attribute equalities'
      )
    }
    expect(reads).toBe(0)
  })

  it('refuses a function, even one stripped down to look like an empty record', () => {
    // Scenario: with no prototype and no own property it would read as an unscoped selector.
    const bare = (): undefined => undefined
    Reflect.deleteProperty(bare, 'length')
    Reflect.deleteProperty(bare, 'name')
    Object.setPrototypeOf(bare, null)
    expect(Reflect.ownKeys(bare)).toEqual([])
    expect(() => resolveAdminOptions({ selector: bare as never })).toThrow(
      'selector must be a record of resource attribute equalities'
    )
  })

  it('refuses a selector behind a Proxy, which can answer the check and the copy differently', () => {
    // Scenario: a trap lists the key while it is validated and hides it from the copy.
    let listings = 0
    const shifting = new Proxy(
      { tenant: 'a' },
      { ownKeys: (): string[] => (++listings <= 2 ? ['tenant'] : []) }
    )
    const revoked = Proxy.revocable({ tenant: 'a' }, {})
    revoked.revoke()
    for (const bad of [shifting, new Proxy({ tenant: 'a' }, {}), revoked.proxy]) {
      expect(() => resolveAdminOptions({ selector: bad })).toThrow(
        'selector must be a record of resource attribute equalities'
      )
    }
    expect(listings).toBe(0)
  })

  it('accepts a record without a prototype', () => {
    // Scenario: configuration built on a null prototype is still a record.
    const good = Object.assign(Object.create(null), { tenant: 'a' })
    expect(resolveAdminOptions({ selector: good }).selector).toEqual({ tenant: 'a' })
  })

  it('copies the selector so later mutation by the host does not widen it', () => {
    // Scenario: the scope is frozen at registration.
    const input: Record<string, string> = { 'service.namespace': 'shop' }
    const resolved = resolveAdminOptions({ selector: input })
    input['service.namespace'] = 'other'
    expect(resolved.selector).toEqual({ 'service.namespace': 'shop' })
    expect(Object.isFrozen(resolved.selector)).toBe(true)
  })

  it('validates authorization, retentionHours, fetch and includeExceptionStacks', () => {
    // Scenario: wrong types are refused by option name; valid ones pass through.
    const fetchImpl = (): Promise<Response> => Promise.reject(new Error('unused'))
    const ok = resolveAdminOptions({
      authorization: 'Bearer x',
      retentionHours: 48,
      fetch: fetchImpl,
      includeExceptionStacks: true
    })
    expect(ok.authorization).toBe('Bearer x')
    expect(ok.retentionHours).toBe(48)
    expect(ok.fetch).toBe(fetchImpl)
    expect(ok.includeExceptionStacks).toBe(true)
    expect(() => resolveAdminOptions({ authorization: 'a\r\nb' })).toThrow('authorization')
    expect(() => resolveAdminOptions({ authorization: '' })).toThrow('authorization')
    expect(() => resolveAdminOptions({ retentionHours: 0 })).toThrow('retentionHours')
    expect(() => resolveAdminOptions({ fetch: 5 as never })).toThrow('fetch')
    expect(() => resolveAdminOptions({ includeExceptionStacks: 1 as never })).toThrow(
      'includeExceptionStacks'
    )
  })

  it('does not echo the authorization value when it is refused', () => {
    // Scenario: a secret in a refused option never reaches the message.
    let message = ''
    try {
      resolveAdminOptions({ authorization: 'Bearer s3cret\nx' })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).not.toContain('s3cret')
  })

  it('refuses a non-object options value', () => {
    // Scenario: forRoot(null) fails at registration.
    expect(() => resolveAdminOptions(null as never)).toThrow('options')
  })
})

const PREFIX = 'BymaxTelemetryAdminModule: '

/**
 * Resolves options and returns the thrown message, failing when nothing is thrown.
 *
 * @param options - The options to resolve.
 * @returns The message of the refusal.
 */
function refusalOf(options: unknown): string {
  try {
    resolveAdminOptions(options as never)
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError)
    return (error as Error).message
  }
  throw new Error('expected a refusal')
}

describe('numeric option refusals', () => {
  it('pins every default and ceiling to its documented value', () => {
    // Scenario: a changed ceiling or default would silently widen or shrink a bound.
    expect(ADMIN_CEILINGS.maxWindowMs).toBe(604_800_000)
    expect(ADMIN_DEFAULTS.maxWindowMs).toBe(21_600_000)
    expect(ADMIN_CEILINGS.maxResponseBytes).toBe(33_554_432)
    expect(ADMIN_DEFAULTS.maxResponseBytes).toBe(4_194_304)
  })

  it.each(Object.keys(ADMIN_CEILINGS) as (keyof typeof ADMIN_CEILINGS)[])(
    'words the %s refusals exactly and accepts one at the ceiling',
    (name) => {
      // Scenario: a non-integer and an over-ceiling value each name the option and the reason.
      const ceiling = ADMIN_CEILINGS[name]
      expect(refusalOf({ [name]: 0 })).toBe(`${PREFIX}${name} must be a positive integer`)
      expect(refusalOf({ [name]: '5' })).toBe(`${PREFIX}${name} must be a positive integer`)
      expect(refusalOf({ [name]: ceiling + 1 })).toBe(`${PREFIX}${name} must not exceed ${ceiling}`)
      expect(resolveAdminOptions({ [name]: 1 })[name]).toBe(1)
      expect(resolveAdminOptions({ [name]: ceiling })[name]).toBe(ceiling)
    }
  )
})

describe('isUnsafeText', () => {
  it.each([
    ['', false],
    ['a', false],
    [' ', false],
    ['~', false],
    ['\u0080', false],
    ['\u0000', true],
    ['\u001f', true],
    ['\u007f', true],
    ['ab\u0000', true],
    ['a\nb', true],
    ['\u{1F600}', false],
    ['\ud800', true],
    ['\udbff', true],
    ['\udc00', true],
    ['\udfff', true],
    ['a\ud83d', true],
    ['\ude00b', true],
    ['\ud83d\ud83d\ude00', true],
    ['\ude00\ud83d', true],
    ['\ud83d\ude00', false],
    ['\ud7ff', false],
    ['\ue000', false],
    ['\ufffd', false],
    ['a\ufffdb', false],
    ['\u{10ffff}', false],
    ['ok\u007fok', true]
  ])('classifies %j', (text, expected) => {
    // Scenario: codes below 32 and 127 are control characters and a lone surrogate is ill-formed
    // UTF-16, which UTF-8 turns into U+FFFD; a pair, a neighbour of the surrogate range and U+FFFD
    // itself are well formed and stay accepted.
    expect(isUnsafeText(text)).toBe(expected)
  })

  it('refuses exactly the texts with a control character or a lone surrogate, over a seeded sweep', () => {
    // Scenario: the rule is judged by a UTF-8 round trip, not by its own regex: a text the rule
    // lets through comes back unchanged, so it cannot share its bytes with another text.
    const units = [
      'a',
      ' ',
      '~',
      '\u0000',
      '\u007f',
      '\u0080',
      '\ud7ff',
      '\ud800',
      '\udbff',
      '\udc00',
      '\udfff',
      '\ue000',
      '\ufffd',
      '\ud83d\ude00'
    ]
    let state = 20_261_215
    const next = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
      return state
    }
    let refused = 0
    for (let round = 0; round < 2000; round += 1) {
      let text = ''
      for (let index = next() % 7; index > 0; index -= 1) text += units[next() % units.length]
      const hasControl = Array.from(text).some((ch) => ch.charCodeAt(0) < 32 || ch === '\u007f')
      const survivesUtf8 = Buffer.from(text, 'utf8').toString('utf8') === text
      const expected = hasControl || !survivesUtf8
      expect(isUnsafeText(text)).toBe(expected)
      if (expected) refused += 1
    }
    expect(refused).toBeGreaterThan(200)
  })
})

describe('storeUrl refusals', () => {
  it.each([
    [5, 'must be a string'],
    ['not a url', 'must be an absolute http or https address'],
    ['file:///etc/passwd', 'must use http or https'],
    ['http://user@tempo:3200', 'must not carry credentials'],
    ['http://:pw@tempo:3200', 'must not carry credentials'],
    ['http://tempo:3200?x=1', 'must not carry a query or a fragment'],
    ['http://tempo:3200#x', 'must not carry a query or a fragment'],
    ['http://tempo:3200/?', 'must not carry a query or a fragment'],
    ['http://tempo:3200/#', 'must not carry a query or a fragment']
  ])('words the refusal of %j', (value, reason) => {
    // Scenario: each rule has its own reason and names only the option.
    expect(refusalOf({ storeUrl: value })).toBe(`${PREFIX}storeUrl ${reason}`)
  })

  it('strips every trailing slash and keeps the rest of the path', () => {
    // Scenario: a run of slashes would double up when a constant path is appended.
    expect(resolveAdminOptions({ storeUrl: 'http://tempo:3200/a//' }).storeUrl).toBe(
      'http://tempo:3200/a'
    )
    expect(resolveAdminOptions({ storeUrl: 'http://tempo:3200//' }).storeUrl).toBe(
      'http://tempo:3200'
    )
    expect(resolveAdminOptions({ storeUrl: 'http://tempo:3200/a/b' }).storeUrl).toBe(
      'http://tempo:3200/a/b'
    )
  })
})

describe('selector refusals', () => {
  it.each([
    ['a string', 'x'],
    ['a number', 5],
    ['null', null],
    ['an array', []]
  ])('refuses %s as the whole selector with the exact reason', (_label, value) => {
    // Scenario: only a record is a selector.
    expect(refusalOf({ selector: value })).toBe(
      `${PREFIX}selector must be a record of resource attribute equalities`
    )
  })

  it.each(['1a', 'a b', '', '-a', 'a'.repeat(129)])('refuses the key %j', (key) => {
    // Scenario: a key must start with a letter or underscore and stay within 128 characters.
    expect(refusalOf({ selector: { [key]: 'x' } })).toBe(
      `${PREFIX}selector has a key that is not an attribute name`
    )
  })

  it.each(['a', 'ab', '_a', 'a.b-c_d9', 'a'.repeat(128)])('accepts the key %j', (key) => {
    // Scenario: dotted names and the 128-character limit are valid.
    expect(resolveAdminOptions({ selector: { [key]: 'x' } }).selector).toEqual({ [key]: 'x' })
  })

  it.each([5, '', 'a\nb', 'a\u007fb', 'a'.repeat(257), 't\ud800', 't\udc00', '\ud83d', 'x\ude00y'])(
    'refuses the value %j',
    (value) => {
      // Scenario: a value is a short single-line string.
      expect(refusalOf({ selector: { a: value } })).toBe(
        `${PREFIX}selector has a value that is not a short single-line string`
      )
    }
  )

  it('accepts U+FFFD and a surrogate pair as two distinct well-formed values', () => {
    // Scenario: only an unpaired surrogate is refused; U+FFFD and an emoji are real characters.
    expect(resolveAdminOptions({ selector: { a: 't\ufffd' } }).selector).toEqual({ a: 't\ufffd' })
    expect(resolveAdminOptions({ selector: { a: 't\u{1F600}' } }).selector).toEqual({
      a: 't\u{1F600}'
    })
  })

  it('never resolves two selector values that differ only in a lone surrogate', () => {
    // Scenario: the query goes to the store as UTF-8, where each lone surrogate becomes U+FFFD, so
    // t+U+D800, t+U+DC00 and t+U+FFFD would be one query. Only the real character may resolve.
    const variants = ['\ud800', '\udbff', '\udc00', '\udfff', '\ufffd']
    const resolved = variants.filter((tail) => {
      try {
        resolveAdminOptions({ selector: { tenant: `t${tail}` } })
        return true
      } catch {
        return false
      }
    })
    expect(resolved).toEqual(['\ufffd'])
  })

  it('accepts a value of exactly 256 characters', () => {
    // Scenario: the limit is inclusive.
    const value = 'v'.repeat(256)
    expect(resolveAdminOptions({ selector: { a: value } }).selector).toEqual({ a: value })
  })
})

describe('remaining option refusals', () => {
  it.each([
    ['authorization', 'a\r\nb', 'must be a non-empty single-line string'],
    ['authorization', '', 'must be a non-empty single-line string'],
    ['authorization', 'Bearer \ud800', 'must be a non-empty single-line string'],
    ['authorization', '\udc00', 'must be a non-empty single-line string'],
    ['authorization', 5, 'must be a non-empty single-line string'],
    ['retentionHours', 0, 'must be a positive integer'],
    ['retentionHours', -3, 'must be a positive integer'],
    ['retentionHours', 1.5, 'must be a positive integer'],
    ['retentionHours', '5', 'must be a positive integer'],
    ['includeExceptionStacks', 1, 'must be a boolean'],
    ['fetch', 5, 'must be a function'],
    ['isGlobal', 'yes', 'must be a boolean']
  ])('words the refusal of %s = %j', (name, value, reason) => {
    // Scenario: each option names itself and the reason.
    expect(refusalOf({ [name]: value })).toBe(`${PREFIX}${name} ${reason}`)
  })

  it.each([null, 5, 'x', undefined])('refuses %j as the whole options value', (value) => {
    // Scenario: forRoot with a non-object fails at registration.
    expect(refusalOf(value)).toBe(`${PREFIX}options must be an object`)
  })

  it('accepts a minimal retention, false flags and passes isGlobal through', () => {
    // Scenario: valid values are kept, and unset flags default to false.
    expect(resolveAdminOptions({ retentionHours: 1 }).retentionHours).toBe(1)
    expect(resolveAdminOptions({}).retentionHours).toBeUndefined()
    expect(resolveAdminOptions({}).fetch).toBeUndefined()
    expect(resolveAdminOptions({}).isGlobal).toBe(false)
    expect(resolveAdminOptions({ isGlobal: true }).isGlobal).toBe(true)
    expect(resolveAdminOptions({ isGlobal: false }).isGlobal).toBe(false)
    expect(resolveAdminOptions({ includeExceptionStacks: false }).includeExceptionStacks).toBe(
      false
    )
    expect(resolveAdminOptions({ authorization: 'Bearer x' }).authorization).toBe('Bearer x')
  })
})
