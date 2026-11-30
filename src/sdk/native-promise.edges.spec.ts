/**
 * @fileoverview Tests the edges of the native wait: a promise whose prototype is not the engine's, and the error of a
 * wait that cannot be made.
 * @layer sdk
 */
import { absorbHost, unconsumable } from './native-promise'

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

describe('a wait on a promise whose prototype is not the engine one', () => {
  it('attaches through the captured then, so a then the promise holds is not called', async () => {
    // Scenario: a promise of a subclass has no own constructor and a prototype that is not Promise.prototype, so a bare
    // await would read its constructor, find another function and call the then it holds; the wait goes through the
    // then captured at load, and the then planted on the promise is never called.
    class Derived<T> extends Promise<T> {}
    const host = Derived.resolve('real')
    const planted = jest.fn()
    Object.defineProperty(host, 'then', { value: planted, configurable: true })
    const got = await handedWithin((hand) => {
      expect(absorbHost(host, hand, hand)).toBe(true)
    })
    expect(got).toBe('real')
    expect(planted).not.toHaveBeenCalled()
  })
})

describe('the error of a wait that cannot be made', () => {
  it('says that the constructor of the promise was replaced, and carries the pollution code', () => {
    // Scenario: the caller of a refused wait fails with this text and a code of its own, not a generic error.
    const error = unconsumable()
    expect(error.message).toBe(
      'A promise of the host could not be waited for, because its constructor was replaced.'
    )
    expect(error).toMatchObject({ code: 'BYMAX_TELEMETRY_REALM_POLLUTED' })
  })
})
