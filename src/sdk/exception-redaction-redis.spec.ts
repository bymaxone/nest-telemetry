/**
 * @fileoverview Pins that the arguments a Redis error reply repeats leave the text of a Redis
 * span, and that the same text on any other span stays.
 * @layer sdk
 */
import type { Attributes, SpanStatus } from '@opentelemetry/api'

import { createExceptionTextRedactor } from './exception-redaction'

/** What the processor reads and writes of a span. */
interface FakeSpan {
  attributes: Attributes
  status: SpanStatus
  readonly events: { attributes?: Attributes }[]
  setStatus(status: SpanStatus): void
}

/** A span with a status message and one event per set of attributes. */
function fakeSpan(message: unknown, ...events: Attributes[]): FakeSpan {
  const span = {
    attributes: {} as Attributes,
    status: { code: 2, message } as SpanStatus,
    events: events.map((attributes) => ({ attributes })),
    setStatus(status: SpanStatus): void {
      span.status = status
    }
  }
  return span
}

/** Runs a span through the processor's ending hook. */
function end(span: FakeSpan, everyMessage: boolean): void {
  const processor = createExceptionTextRedactor(everyMessage, false)
  processor.onEnding?.(span as unknown as Parameters<NonNullable<typeof processor.onEnding>>[0])
}

describe('createExceptionTextRedactor on a Redis span', () => {
  const REPLY = "ERR unknown command 'SETT', with args beginning with: 'k' 'hunter2' "
  const CUT = "ERR unknown command 'SETT', with args beginning with: [redacted]"
  const REDIS_FRAMES = '    at parse (file:///app/redis.js:1:2)'

  /** A span that records the reply as status, exception message and stack. */
  function replySpan(system: Attributes): FakeSpan {
    const span = fakeSpan(REPLY, {
      'exception.type': 'ReplyError',
      'exception.message': REPLY,
      'exception.stacktrace': `ReplyError: ${REPLY}\n${REDIS_FRAMES}`
    })
    span.attributes = system
    return span
  }

  // Both names of the database system mark the span, and all three texts lose the arguments.
  it.each(['db.system', 'db.system.name'])('cuts the echoed arguments under %s', (key) => {
    const span = replySpan({ [key]: 'redis' })

    end(span, false)

    expect(span.status.message).toBe(CUT)
    expect(span.events[0]?.attributes).toEqual({
      'exception.type': 'ReplyError',
      'exception.message': CUT,
      'exception.stacktrace': `ReplyError: ${CUT}`
    })
  })

  // A span of the application's own, with the same text, is not a Redis span and stays.
  it.each([{}, { 'db.system': 'postgresql' }])(
    'leaves the text of a span with %j',
    (attributes) => {
      const span = replySpan(attributes)

      end(span, false)

      expect(span.status.message).toBe(REPLY)
      expect(span.events[0]?.attributes?.['exception.message']).toBe(REPLY)
    }
  )

  // The host that keeps Redis arguments keeps the ones a reply repeats.
  it('leaves the arguments when the host keeps Redis arguments', () => {
    const span = replySpan({ 'db.system': 'redis' })
    const processor = createExceptionTextRedactor(false, true)

    processor.onEnding?.(span as unknown as Parameters<NonNullable<typeof processor.onEnding>>[0])

    expect(span.status.message).toBe(REPLY)
  })

  // A list of texts is cleaned member by member.
  it('cuts each text of a list', () => {
    const span = fakeSpan('', { 'exception.message': [REPLY] })
    span.attributes = { 'db.system': 'redis' }

    end(span, false)

    expect(span.events[0]?.attributes?.['exception.message']).toEqual([CUT])
  })
})

describe('a Redis span whose reply and parse message share one text', () => {
  const SECRET = 'hunter2'
  const FRAMES = '    at parse (file:///app/redis.js:1:2)'
  const ECHO = "ERR unknown command 'SETT', with args beginning with: "

  /** The status message and the stack a Redis span is exported with. */
  function exported(reply: string): { message: unknown; stack: unknown } {
    const span = fakeSpan(reply, { 'exception.stacktrace': `ReplyError: ${reply}\n${FRAMES}` })
    span.attributes = { 'db.system': 'redis' }
    end(span, false)
    return {
      message: span.status.message,
      stack: span.events[0]?.attributes?.['exception.stacktrace']
    }
  }

  // An argument that holds the parse words must not hide the opening of the echo before it.
  it('leaves no argument when one holds the words of a parse message', () => {
    const result = exported(`${ECHO}'k' 'is not valid JSON' '${SECRET}' `)

    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(result.stack).toBe('ReplyError: [redacted]')
  })

  // A quoted input that holds a reply opening must not leave what was quoted before it.
  it('leaves no quoted input when it holds the opening of a reply', () => {
    const result = exported(`"${SECRET} No such user 'x" is not valid JSON`)

    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(result.stack).toBe('ReplyError: [redacted]')
  })

  // With no echo to cut, the parse message is redacted as on any other span.
  it('keeps the ending of a parse message that holds no echo', () => {
    const result = exported(`"${SECRET}" is not valid JSON`)

    expect(result.message).toBe('[redacted] is not valid JSON')
  })
})

describe('a Redis span with an error text shaped by whoever sent the arguments', () => {
  const SECRET = 'hunter2'
  const LEAKING_LINE = `\n    at ${SECRET}:1:2`
  const FRAMES = '\n    at real (file.js:1:2)'
  const ECHO = "ERR unknown command 'X', with args beginning with: "

  // One text per way a cut can end and a line written like a frame can follow: the echo cut alone
  // (its argument holds a line feed, or ends the text), the parse cut alone, both, and neither.
  const TEXTS: [string, string][] = [
    ['an echo whose argument holds a frame-like line', `Error: ${ECHO}'a${LEAKING_LINE}${FRAMES}`],
    ['an echo on one line', `Error: ${ECHO}'${SECRET}'${FRAMES}`],
    [
      'an echo that ends the text with a frame-like line',
      `ReplyError: ERR No such user '${SECRET}${LEAKING_LINE}`
    ],
    [
      'a parse message cut before its ending',
      `SyntaxError: Unexpected token 'x', "${SECRET}${LEAKING_LINE}`
    ],
    [
      'a whole parse message',
      `SyntaxError: Unexpected token 'x', "${SECRET}" is not valid JSON${FRAMES}`
    ],
    ['a text that neither cut changes', `Error: connection reset${FRAMES}`],
    [
      'a cut parse message that holds an echo opening',
      `SyntaxError: Unexpected token 'x', "No such user '${LEAKING_LINE}`
    ],
    [
      'an echoed argument that holds the parse ending',
      `Error: ${ECHO}'k' 'is not valid JSON' '${SECRET}'${FRAMES}`
    ],
    [
      'a quoted input that holds an echo opening',
      `SyntaxError: Unexpected token 'x', "No such user '${SECRET}" is not valid JSON${FRAMES}`
    ]
  ]

  // Each text is the status message, the exception message and the stack, and none keeps a byte of
  // what the sender wrote after its marker.
  it.each(TEXTS)('leaves no argument of %s', (_shape, text) => {
    const span = fakeSpan(text, {
      'exception.message': text,
      'exception.stacktrace': text
    })
    span.attributes = { 'db.system': 'redis' }

    end(span, false)

    const attributes = span.events[0]?.attributes
    expect(span.status.message).not.toContain(SECRET)
    expect(attributes?.['exception.message']).not.toContain(SECRET)
    expect(attributes?.['exception.stacktrace']).not.toContain(SECRET)
  })
})

describe('a Redis span, whatever the argument a reply repeats and wherever a length limit cuts it', () => {
  /** The openings of every shape of reply the cut recognises, with the code before each. */
  const MARKERS = [
    "unknown command 'SETT', with args beginning with: ",
    "unknown subcommand '",
    "subcommand or wrong number of arguments for '",
    "Unknown PFDEBUG subcommand '",
    "Error in ACL SETUSER modifier '",
    "in acl selector starting at '",
    "possibly related to argument '",
    "CONFIG SET - '",
    'Unsupported CONFIG parameter: ',
    "Unrecognized option '",
    "in HELLO option '",
    "Unrecognized XCLAIM option '",
    "Unknown client type '",
    "No such user '",
    "User '",
    "Unknown category '",
    "Command '",
    "unknown type name '",
    "No such key '",
    "consumer group '",
    "No samples available for event '",
    "Prefix '",
    "Invalid argument '",
    "Duplicate argument '",
    "Missing argument '",
    "Invalid value '",
    'Unknown option given: ',
    'Unknown node ',
    'Unsupported rdb-filter-only option: ',
    'Unrecognized REPLCONF option: ',
    'Invalid base port specified: ',
    'Invalid bus port specified: ',
    'Invalid node address specified: ',
    'Unknown lua shebang option: ',
    'Unexpected flag in script shebang: ',
    'Unexpected engine in script shebang: ',
    'Invalid metadata value given: ',
    "Engine '",
    "Library '",
    'Error compiling script (new function): ',
    'Error compiling function: ',
    'Error registering functions: ',
    'unknown argument: ',
    'Unknown argument '
  ]
  /** What an argument is built of: words, quotes, line breaks, frame-like lines, other replies' endings. */
  const PIECES = [
    'HUNTER',
    'hunter2',
    'Zq9x',
    '. Try ',
    ' HELP.',
    'HELP',
    "'",
    '"',
    '\n',
    '\n    at HUNTERx:1:2',
    ' is not valid JSON',
    "Unexpected token 'x', ",
    "No such user '",
    ' '
  ]
  /** What may follow the argument: nothing, the closing quote, a closing sentence, or frames. */
  const CLOSINGS = ['', "'", "'. Try ACL HELP.", "'\n    at real (file.js:1:2)"]
  const LENGTH = 4

  /** A fixed sequence, so a failure is the same on every run. */
  function sequence(seed: number): () => number {
    let state = seed
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state
    }
  }

  /** The three texts of a Redis span ending with `text`, as exported. */
  function exportedTexts(text: string): string[] {
    const span = fakeSpan(text, { 'exception.message': text, 'exception.stacktrace': text })
    span.attributes = { 'db.system': 'redis' }
    end(span, false)
    const attributes = span.events[0]?.attributes
    return [
      span.status.message,
      attributes?.['exception.message'],
      attributes?.['exception.stacktrace']
    ] as string[]
  }

  // The rule: after a recognised opening, nothing derived from the reply survives, so no run of
  // four characters of the argument is exported, in a whole reply or in one cut at any length.
  it('exports no four characters of an argument', () => {
    const next = sequence(20261215)
    const leaks: string[] = []
    for (const marker of MARKERS) {
      for (let round = 0; round < 12; round += 1) {
        let argument = ''
        for (let piece = 0; piece < 1 + (next() % 5); piece += 1) {
          argument += PIECES[next() % PIECES.length] as string
        }
        for (const closing of CLOSINGS) {
          const head = `ReplyError: ERR ${marker}`
          const text = `${head}${argument}${closing}`
          for (let length = head.length + LENGTH; length <= text.length; length += 1) {
            const written = argument.slice(0, length - head.length)
            const exported = exportedTexts(text.slice(0, length)).map((one) =>
              one.split('[redacted]').join('')
            )
            for (let at = 0; at + LENGTH <= written.length; at += 1) {
              const run = written.slice(at, at + LENGTH)
              if (!`${head}'`.includes(run) && exported.some((one) => one.includes(run))) {
                leaks.push(`${JSON.stringify(text.slice(0, length))} keeps ${JSON.stringify(run)}`)
              }
            }
          }
        }
      }
    }

    expect(leaks.slice(0, 5)).toEqual([])
  })
})
