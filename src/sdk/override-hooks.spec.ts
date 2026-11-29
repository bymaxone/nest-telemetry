/**
 * @fileoverview The hooks a host passes through `instrumentations.overrides`: whatever one does, an
 * instrumentation receives neither its throw nor its promise.
 * @layer sdk (test)
 */
import { trace, type Context } from '@opentelemetry/api'

import { buildInstrumentationConfig } from './assembly'

const PREFIX = '@opentelemetry/instrumentation-'
const NO_LOGS = { sendLogs: false } as Parameters<typeof buildInstrumentationConfig>[1]

/** Every function setting the bundled instrumentations declare, and what a failed call answers. */
const HOOKS: readonly (readonly [string, string, unknown])[] = [
  ['amqplib', 'publishHook', undefined],
  ['amqplib', 'publishConfirmHook', undefined],
  ['amqplib', 'consumeHook', undefined],
  ['amqplib', 'consumeEndHook', undefined],
  ['aws-lambda', 'requestHook', undefined],
  ['aws-lambda', 'responseHook', undefined],
  ['aws-lambda', 'eventContextExtractor', expect.anything()],
  ['aws-sdk', 'preRequestHook', undefined],
  ['aws-sdk', 'responseHook', undefined],
  ['aws-sdk', 'exceptionHook', undefined],
  ['aws-sdk', 'dynamoDBStatementSerializer', undefined],
  ['bunyan', 'logHook', undefined],
  ['cassandra-driver', 'responseHook', undefined],
  ['express', 'spanNameHook', undefined],
  ['express', 'requestHook', undefined],
  ['fs', 'createHook', undefined],
  ['fs', 'endHook', undefined],
  ['graphql', 'responseHook', undefined],
  ['http', 'ignoreIncomingRequestHook', undefined],
  ['http', 'ignoreOutgoingRequestHook', undefined],
  ['http', 'applyCustomAttributesOnSpan', undefined],
  ['http', 'requestHook', undefined],
  ['http', 'responseHook', undefined],
  ['http', 'startIncomingSpanHook', undefined],
  ['http', 'startOutgoingSpanHook', undefined],
  ['ioredis', 'requestHook', undefined],
  ['ioredis', 'responseHook', undefined],
  ['kafkajs', 'producerHook', undefined],
  ['kafkajs', 'consumerHook', undefined],
  ['koa', 'requestHook', undefined],
  ['mongodb', 'responseHook', undefined],
  ['mongodb', 'dbStatementSerializer', undefined],
  ['mongoose', 'responseHook', undefined],
  ['mongoose', 'dbStatementSerializer', undefined],
  ['mysql2', 'maskStatementHook', undefined],
  ['mysql2', 'responseHook', undefined],
  ['oracledb', 'requestHook', undefined],
  ['oracledb', 'responseHook', undefined],
  ['pg', 'requestHook', undefined],
  ['pg', 'connectionHook', undefined],
  ['pg', 'responseHook', undefined],
  ['pino', 'logHook', undefined],
  ['restify', 'requestHook', undefined],
  ['runtime-node', 'applyCustomExceptionAttributes', undefined],
  ['socket.io', 'emitHook', undefined],
  ['socket.io', 'onHook', undefined],
  ['undici', 'ignoreRequestHook', undefined],
  ['undici', 'requestHook', undefined],
  ['undici', 'responseHook', undefined],
  ['undici', 'startSpanHook', undefined],
  ['winston', 'logHook', undefined],
  // A name no instrumentation declares yet: the guard goes by what the setting is, not by its name.
  ['http', 'addedLaterHook', undefined],
  ['redis', 'responseHook', undefined]
]

/** A setting of one instrumentation as the configuration hands it over. */
function configured(name: string, key: string, value: unknown): unknown {
  const overrides = { [`${PREFIX}${name}`]: { [key]: value } }
  const config = buildInstrumentationConfig({ instrumentations: { overrides } }, NO_LOGS) as Record<
    string,
    Record<string, unknown>
  >
  return config[`${PREFIX}${name}`]?.[key]
}

type Hook = (this: unknown, ...args: unknown[]) => unknown

describe('a hook passed through the overrides', () => {
  let emitWarning: jest.SpyInstance

  beforeEach(() => {
    emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  /** The codes of the process warnings emitted so far. */
  function codes(): unknown[] {
    return emitWarning.mock.calls.map(([, options]) => (options as { code?: string }).code)
  }

  it.each(HOOKS)('keeps a throw of %s %s from the instrumentation', (name, key, failed) => {
    // Scenario: not every instrumentation catches its hook, and one that does not would hand the
    // throw to the application's own call.
    const hook = configured(name, key, () => {
      throw new Error('broken')
    }) as Hook

    expect(hook()).toEqual(failed)
    expect(hook()).toEqual(failed)
    expect(codes()).toEqual(['BYMAX_TELEMETRY_HOOK_THREW'])
  })

  it.each(HOOKS)('takes the rejection of %s %s', async (name, key, failed) => {
    // Scenario: no instrumentation awaits a hook, so a rejection would reach nobody and end the
    // process.
    const hook = configured(name, key, () => Promise.reject(new Error('rejected'))) as Hook

    expect(hook()).toEqual(failed)
    expect(hook()).toEqual(failed)
    expect(codes()).toEqual(['BYMAX_TELEMETRY_HOOK_ASYNC'])
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('passes its receiver, its arguments and a synchronous answer through', () => {
    // Scenario: a hook that behaves must not be able to tell it is guarded.
    const seen: unknown[] = []
    const hook = configured(
      'http',
      'ignoreOutgoingRequestHook',
      function (this: unknown, ...args: unknown[]) {
        seen.push(this, ...args)
        return 'answer'
      }
    ) as Hook
    const receiver = {}

    expect(hook.call(receiver, 1, 2)).toBe('answer')
    expect(seen).toEqual([receiver, 1, 2])
    expect(codes()).toEqual([])
  })

  it('guards the ignore predicate too, so an asynchronous one ignores no request', () => {
    // Scenario: the instrumentation reads this answer as the decision, and a promise is truthy.
    const rejected = Promise.reject(new Error('lookup failed'))
    const hook = configured('http', 'ignoreIncomingRequestHook', () => rejected) as Hook

    expect(hook({})).toBeFalsy()
    expect(codes()).toEqual(['BYMAX_TELEMETRY_HOOK_ASYNC'])
  })

  it('answers a failed context extractor with a context that holds no span', () => {
    // Scenario: the Lambda instrumentation reads a span from the answer without checking it is there.
    const hook = configured('aws-lambda', 'eventContextExtractor', () => {
      throw new Error('broken')
    }) as Hook

    expect(trace.getSpan(hook() as Context)).toBeUndefined()
  })

  it.each([
    [
      'rejects',
      (): Promise<never> => Promise.reject(new Error('rejected')),
      'A hook of instrumentations.overrides returned a promise. No instrumentation awaits one, so its answer and any rejection are dropped. Make the hook synchronous. Warned once.'
    ],
    [
      'throws',
      (): never => {
        throw new Error('broken')
      },
      'A hook of instrumentations.overrides threw, and what it threw is dropped. Warned once.'
    ]
  ])('says what a hook that %s costs the host', async (_case, broken, text) => {
    // Scenario: the warning is all the host sees, so it has to say what happened and name no value.
    const hook = configured('http', 'requestHook', broken) as Hook

    hook()

    expect(emitWarning.mock.calls.map(([message]) => message)).toEqual([text])
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('hands an empty list over empty', () => {
    // Scenario: a host that clears a list of matchers must not get a member it never wrote.
    expect(configured('express', 'ignoreLayers', [])).toEqual([])
  })

  it.each([
    [
      'rejects',
      (): Promise<never> => Promise.reject(new Error('rejected')),
      'A hook of instrumentations.overrides returned a promise. No instrumentation awaits one, so its answer and any rejection are dropped. Make the hook synchronous. Warned once.'
    ],
    [
      'throws',
      (): never => {
        throw new Error('broken')
      },
      'A hook of instrumentations.overrides threw, and what it threw is dropped. Warned once.'
    ]
  ])('says what a hook that %s costs the host', async (_case, broken, text) => {
    // Scenario: the warning is all the host sees, so it has to say what happened and name no value.
    const hook = configured('http', 'requestHook', broken) as Hook

    hook()

    expect(emitWarning.mock.calls.map(([message]) => message)).toEqual([text])
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('hands an empty list over empty', () => {
    // Scenario: a host that clears a list of matchers must not get a member it never wrote.
    expect(configured('express', 'ignoreLayers', [])).toEqual([])
  })

  it.each(['express', 'koa', 'dns'])('guards a matcher in a list of %s', (name) => {
    // Scenario: a matcher is a hook too, and a promise would be truthy and ignore everything.
    const pattern = /health/
    const list = configured(name, 'ignoreLayers', [
      'literal',
      pattern,
      (): Promise<never> => Promise.reject(new Error('rejected'))
    ]) as unknown[]

    expect(list.slice(0, 2)).toEqual(['literal', pattern])
    expect((list[2] as Hook)('layer')).toBeUndefined()
  })
})
