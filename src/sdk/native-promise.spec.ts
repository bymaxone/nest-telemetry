/**
 * @fileoverview Tests that a wait on a promise hands the callbacks what the promise settled with, whatever a host does
 * to `Promise.prototype` while the wait is made.
 * @layer sdk
 */
import { absorbHost, absorbOwned } from './native-promise'

/** What `handedWithin` settles with when no callback was called within the bound. */
const NOTHING_HANDED = Symbol('nothing handed within the bound')

/**
 * Starts a wait with a callback and settles with what the callback received, or with `NOTHING_HANDED` when it was not
 * called within a bound of real time, so a wait that never calls back fails an assertion quickly instead of the test
 * timeout.
 */
function handedWithin(wait: (hand: (value: unknown) => void) => void, ms = 2000): Promise<unknown> {
  return new Promise<unknown>((resolve) => {
    const timer = setTimeout(() => resolve(NOTHING_HANDED), ms)
    wait((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

/** The two slots of `Promise.prototype` that a wait reads, to put back whatever an attacker did to them. */
const SLOTS = ['constructor', 'then'] as const

/**
 * Installs accessors for `constructor` and `then` on `Promise.prototype` that answer once with a forgery and each put
 * its real slot back as soon as it is read, so the checks before and after the wait find nothing.
 *
 * @param forged - What the forged `then` hands the callbacks.
 * @returns How many times each forgery was read.
 */
function plantSelfRestoringForgery(forged: string): { reads: number } {
  const original = SLOTS.map((name) => Object.getOwnPropertyDescriptor(Promise.prototype, name))
  const seen = { reads: 0 }
  const restore = (name: (typeof SLOTS)[number]): void => {
    Object.defineProperty(
      Promise.prototype,
      name,
      original[SLOTS.indexOf(name)] as PropertyDescriptor
    )
  }
  Object.defineProperty(Promise.prototype, 'constructor', {
    configurable: true,
    get: () => {
      seen.reads += 1
      restore('constructor')
      return Object
    }
  })
  Object.defineProperty(Promise.prototype, 'then', {
    configurable: true,
    get: () => {
      seen.reads += 1
      restore('then')
      return (onFulfilled: (value: unknown) => void): void => onFulfilled(forged)
    }
  })
  return seen
}

/** Puts the real slots back when a test ends, whatever it did. */
function restoreSlots(original: (PropertyDescriptor | undefined)[]): void {
  SLOTS.forEach((name, at) =>
    Object.defineProperty(Promise.prototype, name, original[at] as PropertyDescriptor)
  )
}

describe('a wait on a promise of a host', () => {
  const original = SLOTS.map((name) => Object.getOwnPropertyDescriptor(Promise.prototype, name))
  afterEach(() => restoreSlots(original))

  it('hands over the value the promise holds when the slots forge one and restore themselves', async () => {
    // Scenario: a host call installs one-shot, self-restoring accessors for `constructor` and `then` on
    // `Promise.prototype` and returns its promise; a bare await reads them and a forged `then` answers.
    const host = Promise.resolve('real')
    plantSelfRestoringForgery('forged')
    const got = await handedWithin((hand) => {
      absorbHost(host, hand, hand)
    })
    expect(got).toBe('real')
  })

  it('hands over the reason the promise holds when the slots forge one and restore themselves', async () => {
    // Scenario: the same attacker, on a promise that rejects.
    const host = Promise.reject(new Error('real reason'))
    plantSelfRestoringForgery('forged')
    const got = await handedWithin((hand) => {
      absorbHost(host, hand, hand)
    })
    expect(got).toEqual(new Error('real reason'))
  })

  it('refuses, with no callback, when the wait itself throws', () => {
    // Scenario: a promise whose own `constructor` throws when read; the wait cannot be made and says so.
    const host = Promise.resolve(1)
    Object.defineProperty(host, 'constructor', {
      get: () => {
        throw new Error('boom')
      }
    })
    const called = jest.fn()
    expect(absorbHost(host, called, called)).toBe(false)
    expect(called).not.toHaveBeenCalled()
  })
})

describe('a wait on a promise of a host beside a Symbol.species that throws', () => {
  const species = Object.getOwnPropertyDescriptor(Promise, Symbol.species) as PropertyDescriptor
  afterEach(() => Object.defineProperty(Promise, Symbol.species, species))

  it('waits for the promise anyway, so its rejection is taken and not left unhandled', async () => {
    // Scenario: `Promise[Symbol.species]` throws, which makes every call of `then` throw before it attaches a reaction;
    // the wait must not go through `then`, or the host's rejection is left with no handler.
    Object.defineProperty(Promise, Symbol.species, {
      configurable: true,
      get: () => {
        throw new Error('species')
      }
    })
    const host = Promise.reject(new Error('real reason'))
    let attached: boolean | undefined
    let reached: Promise<unknown> = Promise.resolve(NOTHING_HANDED)
    try {
      reached = handedWithin((hand) => {
        attached = absorbHost(host, hand, hand)
      })
    } finally {
      // Put back before the test yields: the runner calls `then` on what an async test returns.
      Object.defineProperty(Promise, Symbol.species, species)
    }
    const got = await reached
    expect(attached).toBe(true)
    expect(got).toEqual(new Error('real reason'))
  })
})

describe('a wait on a promise of a host whose constructor the intrinsic check cannot trust', () => {
  it('does not take the native await for an accessor constructor because Object.prototype.value names the intrinsic', async () => {
    // Scenario: a host promise holds an own accessor `constructor` and `Object.prototype.value` is planted with the
    // intrinsic: a descriptor read as `?.value` would pass the check, and the native await would read the accessor and a
    // forged `then`; the wait goes through the captured `then` and hands over the real value.
    const host = Object.defineProperty(Promise.resolve('real'), 'constructor', {
      get: () => function Fake(): void {}
    })
    plantSelfRestoringForgery('forged')
    Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, value: Promise })
    Object.defineProperty(Object.prototype, 'value', { configurable: true, value: Promise })
    try {
      const got = await handedWithin((hand) => {
        expect(absorbHost(host, hand, hand)).toBe(true)
      })
      expect(got).toBe('real')
    } finally {
      Reflect.deleteProperty(Object.prototype, 'value')
    }
  })

  it('reports a wait that cannot be made when the constructor it names has a Symbol.species that throws', () => {
    // Scenario: a host promise names its own constructor whose `Symbol.species` throws, and it is not the intrinsic, so
    // the captured `then` throws before it attaches a reaction: nothing is called, the promise's own rejection stays
    // unhandled (a documented limit), and the caller fails closed.
    const Evil = function Evil(): void {}
    Object.defineProperty(Evil, Symbol.species, {
      get: () => {
        throw new Error('species')
      }
    })
    const host = Promise.reject(new Error('host reason'))
    Object.defineProperty(host, 'constructor', { configurable: true, value: Evil })
    const called = jest.fn()
    expect(absorbHost(host, called, called)).toBe(false)
    expect(called).not.toHaveBeenCalled()
    // Taken by the test so the runner does not see an unhandled rejection.
    Reflect.deleteProperty(host, 'constructor')
    host.catch(() => undefined)
  })
})

describe('a wait on a promise a dependency made', () => {
  const original = SLOTS.map((name) => Object.getOwnPropertyDescriptor(Promise.prototype, name))
  afterEach(() => restoreSlots(original))

  it('hands over the value when the promise could not take an own constructor', async () => {
    // Scenario: a frozen promise cannot be tagged, so the same attacker reaches it; the value is still the real one.
    const owned = Object.freeze(Promise.resolve('real'))
    plantSelfRestoringForgery('forged')
    const got = await handedWithin((hand) => {
      absorbOwned(owned, hand, hand)
    })
    expect(got).toBe('real')
  })

  it('hands over the value of a promise it can tag, through the native await', async () => {
    // Scenario: a dependency's ordinary promise takes an own constructor and is awaited natively; the callback gets the
    // value it settled with.
    const owned = Promise.resolve('real')
    const got = await handedWithin((hand) => {
      absorbOwned(owned, hand, hand)
    })
    expect(got).toBe('real')
  })

  it('rejects with the typed error when the wait on a promise that cannot be tagged throws', async () => {
    // Scenario: the wait itself throws for a dependency's promise whose own `constructor` cannot be replaced; the caller is told and nothing is left hanging.
    const owned = Promise.resolve(1)
    Object.defineProperty(owned, 'constructor', {
      get: () => {
        throw new Error('boom')
      }
    })
    const got = await handedWithin((hand) => {
      absorbOwned(owned, hand, hand)
    })
    expect(got).toMatchObject({ code: 'BYMAX_TELEMETRY_REALM_POLLUTED' })
  })

  it('does not take an accessor for the intrinsic constructor because Object.prototype.value names it', async () => {
    // Scenario: a frozen promise holds an own accessor `constructor` and `Object.prototype.value` is planted with the
    // intrinsic: a descriptor read as `?.value` would pass the check, and the native await would read the accessor and a
    // forged `then`.
    const owned = Object.freeze(
      Object.defineProperty(Promise.resolve('real'), 'constructor', {
        get: () => function Fake(): void {}
      })
    )
    plantSelfRestoringForgery('forged')
    Object.defineProperty(Promise.prototype, 'constructor', {
      configurable: true,
      value: Promise
    })
    Object.defineProperty(Object.prototype, 'value', {
      configurable: true,
      value: Promise
    })
    try {
      const got = await handedWithin((hand) => {
        absorbOwned(owned, hand, hand)
      })
      expect(got).toBe('real')
    } finally {
      Reflect.deleteProperty(Object.prototype, 'value')
    }
  })
})
