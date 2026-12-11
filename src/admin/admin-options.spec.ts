/**
 * @fileoverview Tests option defaulting and validation of the trace query surface.
 * @layer admin
 */
import { ADMIN_DEFAULTS, ADMIN_CEILINGS, resolveAdminOptions } from './admin-options'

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
