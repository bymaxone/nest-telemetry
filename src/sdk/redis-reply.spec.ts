/**
 * @fileoverview Pins what is cut from a Redis error reply, one case per reply that repeats what the
 * client sent, and what stays.
 * @layer sdk
 */
import { cutRedisEcho } from './redis-reply'

const SECRET = 'hunter2'

describe('cutRedisEcho', () => {
  // Each reply keeps its code and the command it names, and loses what the client sent.
  it.each([
    [
      "ERR unknown command 'SETT', with args beginning with: 'k' 'hunter2' ",
      "ERR unknown command 'SETT', with args beginning with: [redacted]"
    ],
    [
      'ERR unknown command `SETT`, with args beginning with: `hunter2`, ',
      'ERR unknown command `SETT`, with args beginning with: [redacted]'
    ],
    ["ERR unknown subcommand 'hunter2'. Try ACL HELP.", "ERR unknown subcommand '[redacted]'"],
    [
      "ERR unknown subcommand or wrong number of arguments for 'hunter2'. Try CLIENT HELP.",
      "ERR unknown subcommand or wrong number of arguments for '[redacted]'"
    ],
    [
      "ERR Unknown subcommand or wrong number of arguments for 'hunter2'",
      "ERR Unknown subcommand or wrong number of arguments for '[redacted]'"
    ],
    ["ERR Unknown PFDEBUG subcommand 'hunter2'", "ERR Unknown PFDEBUG subcommand '[redacted]'"],
    [
      "ERR Error in ACL SETUSER modifier '>hunter2': Syntax error",
      "ERR Error in ACL SETUSER modifier '[redacted]'"
    ],
    [
      "ERR Unmatched parenthesis in acl selector starting at '(hunter2'.",
      "ERR Unmatched parenthesis in acl selector starting at '[redacted]'"
    ],
    [
      "ERR CONFIG SET failed (possibly related to argument 'hunter2') - argument must be a number",
      "ERR CONFIG SET failed (possibly related to argument '[redacted]'"
    ],
    [
      "ERR Unknown option or number of arguments for CONFIG SET - 'hunter2'",
      "ERR Unknown option or number of arguments for CONFIG SET - '[redacted]'"
    ],
    ['ERR Unsupported CONFIG parameter: hunter2', 'ERR Unsupported CONFIG parameter: [redacted]'],
    ["ERR Unrecognized option 'hunter2'", "ERR Unrecognized option '[redacted]'"],
    ["ERR Syntax error in HELLO option 'hunter2'", "ERR Syntax error in HELLO option '[redacted]'"],
    ["ERR Unrecognized XCLAIM option 'hunter2'", "ERR Unrecognized XCLAIM option '[redacted]'"],
    ["ERR Unknown client type 'hunter2'", "ERR Unknown client type '[redacted]'"],
    ["ERR No such user 'hunter2'", "ERR No such user '[redacted]'"],
    ["ERR User 'hunter2' not found", "ERR User '[redacted]'"],
    ["ERR Unknown category 'hunter2'", "ERR Unknown category '[redacted]'"],
    ["ERR Command 'hunter2' not found", "ERR Command '[redacted]'"],
    ["ERR unknown type name 'hunter2'", "ERR unknown type name '[redacted]'"],
    [
      "NOGROUP No such key 'hunter2' or consumer group 'hunter2'",
      "NOGROUP No such key '[redacted]'"
    ],
    ["NOGROUP No such consumer group 'hunter2'", "NOGROUP No such consumer group '[redacted]'"],
    [
      "ERR No samples available for event 'hunter2'",
      "ERR No samples available for event '[redacted]'"
    ],
    ["ERR Prefix 'hunter2' overlaps with an existing prefix 'x'.", "ERR Prefix '[redacted]'"],
    ["ERR Invalid argument 'hunter2' to SENTINEL CONFIG SET", "ERR Invalid argument '[redacted]'"],
    [
      "ERR Duplicate argument 'hunter2' to SENTINEL CONFIG SET",
      "ERR Duplicate argument '[redacted]'"
    ],
    ["ERR Missing argument 'hunter2' value", "ERR Missing argument '[redacted]'"],
    ["ERR Invalid value 'hunter2' to SENTINEL CONFIG SET 'x'", "ERR Invalid value '[redacted]'"],
    ['ERR unknown argument: hunter2', 'ERR unknown argument: [redacted]'],
    ['ERR Unknown argument hunter2', 'ERR Unknown argument [redacted]'],
    ['ERR Unknown option given: hunter2', 'ERR Unknown option given: [redacted]'],
    ['ERR Unknown node hunter2', 'ERR Unknown node [redacted]'],
    [
      'ERR Unsupported rdb-filter-only option: hunter2',
      'ERR Unsupported rdb-filter-only option: [redacted]'
    ],
    ['ERR Unrecognized REPLCONF option: hunter2', 'ERR Unrecognized REPLCONF option: [redacted]'],
    ['ERR Invalid base port specified: hunter2', 'ERR Invalid base port specified: [redacted]'],
    ['ERR Invalid bus port specified: hunter2', 'ERR Invalid bus port specified: [redacted]'],
    [
      'ERR Invalid node address specified: hunter2:1',
      'ERR Invalid node address specified: [redacted]'
    ],
    ['ERR Unknown lua shebang option: hunter2', 'ERR Unknown lua shebang option: [redacted]'],
    [
      'ERR Unexpected flag in script shebang: hunter2',
      'ERR Unexpected flag in script shebang: [redacted]'
    ],
    [
      'ERR Unexpected engine in script shebang: hunter2',
      'ERR Unexpected engine in script shebang: [redacted]'
    ],
    ['ERR Invalid metadata value given: hunter2', 'ERR Invalid metadata value given: [redacted]'],
    ["ERR Engine 'hunter2' not found", "ERR Engine '[redacted]'"],
    ["ERR Library 'hunter2' already exists", "ERR Library '[redacted]'"],
    [
      "ERR Error compiling script (new function): user_script:1: near 'hunter2'",
      'ERR Error compiling script (new function): [redacted]'
    ],
    [
      "ERR Error compiling function: user_function:1: near 'hunter2'",
      'ERR Error compiling function: [redacted]'
    ],
    ['ERR Error registering functions: hunter2', 'ERR Error registering functions: [redacted]'],
    ['ERR Unknown direction hunter2', 'ERR Unknown direction [redacted]'],
    ['ERR Unsupported option hunter2', 'ERR Unsupported option [redacted]'],
    [
      "ERR Wrong number of arguments for the 'hunter2' subcommand",
      "ERR Wrong number of arguments for the '[redacted]'"
    ],
    ['ERR Library hunter2 already exists', 'ERR Library [redacted]'],
    ['ERR Function hunter2 already exists', 'ERR Function [redacted]'],
    ["ERR I don't know about node hunter2", "ERR I don't know about node [redacted]"],
    [
      'ERR Error running script f_hunter2, user_script:1: near hunter2',
      'ERR Error running script [redacted]'
    ],
    [
      "IOERR Target instance replied with error: ERR unknown subcommand 'hunter2'. Try ACL HELP.",
      'IOERR Target instance replied with error: [redacted]'
    ],
    ['ERR Unknown option hunter2', 'ERR Unknown option [redacted]'],
    // An argument that starts like the arity phrase is still an argument.
    ['ERR Unknown option or number hunter2', 'ERR Unknown option [redacted]'],
    [
      'ERR Unknown option or number of arguments for CONFIG SET hunter2',
      'ERR Unknown option [redacted]'
    ],
    [
      "ERR Unknown option or number of arguments for SENTINEL SET 'hunter2'",
      "ERR Unknown option or number of arguments for SENTINEL SET '[redacted]'"
    ],
    [
      "ERR Unknown option or number of arguments for SENTINEL DEBUG 'hunter2'",
      "ERR Unknown option or number of arguments for SENTINEL DEBUG '[redacted]'"
    ],
    ["ERR Unrecognized XNACK option 'hunter2'", "ERR Unrecognized XNACK option '[redacted]'"],
    ['ERR Destination node hunter2 is not a master', 'ERR Destination node [redacted]'],
    ['ERR Invalid slot info: hunter2', 'ERR Invalid slot info: [redacted]'],
    ['ERR No ASM task found for id: hunter2', 'ERR No ASM task found for id: [redacted]'],
    [
      'ERR No suitable ASM task found for id: hunter2, task_state: x',
      'ERR No suitable ASM task found for id: [redacted]'
    ]
  ])('cuts what %j repeats', (reply, expected) => {
    const cut = cutRedisEcho(reply)

    expect(cut).toBe(expected)
    expect(cut).not.toContain(SECRET)
  })

  // A reply that repeats nothing the client sent is left as the server wrote it.
  it.each([
    "ERR wrong number of arguments for 'set' command",
    'WRONGTYPE Operation against a key holding the wrong kind of value',
    'NOAUTH Authentication required.',
    'ERR syntax error',
    'ERR value is not an integer or out of range',
    'ERR Target node is not a master',
    'ERR unknown option hunter2'
  ])('leaves %j as it is', (reply) => {
    expect(cutRedisEcho(reply)).toBe(reply)
  })

  // Nothing tells the frames of a stack from an argument that holds a line written like a frame, so
  // what follows a marker goes, to the end of the text.
  it('cuts the frames that follow an echo', () => {
    const frames = '    at parse (file:///app/redis.js:1:2)\n    at read (file:///app/redis.js:3:4)'
    const stack = `ReplyError: ERR unknown command 'x', with args beginning with: 'hunter2' \n${frames}`

    expect(cutRedisEcho(stack)).toBe(
      "ReplyError: ERR unknown command 'x', with args beginning with: [redacted]"
    )
  })

  // An argument that holds a line feed and a line written like a frame is cut with the rest.
  it('cuts a frame-like line that an argument holds', () => {
    expect(cutRedisEcho("ReplyError: ERR No such user 'hunter2\n    at hunter2:1:2")).toBe(
      "ReplyError: ERR No such user '[redacted]'"
    )
  })

  // A pipeline's abort repeats the reply that caused it, on the same line.
  it('cuts the reply a transaction abort repeats', () => {
    expect(
      cutRedisEcho(
        "EXECABORT Transaction discarded because of: unknown command 'x', with args beginning with: 'hunter2' "
      )
    ).toBe(
      "EXECABORT Transaction discarded because of: unknown command 'x', with args beginning with: [redacted]"
    )
  })

  // An argument may hold a line separator that is not a CR or LF; the cut goes past it.
  it('cuts past a line separator that is not a line feed', () => {
    expect(cutRedisEcho("ERR unknown subcommand 'a\u2028hunter2'. Try ACL HELP.")).toBe(
      "ERR unknown subcommand '[redacted]'"
    )
  })

  // A length limit can end the text inside the argument, where a sentence the argument writes looks
  // like the closing one of the reply. No part of what follows a marker is kept.
  it('keeps no closing sentence, whole or cut inside the argument', () => {
    expect(cutRedisEcho("ERR unknown subcommand 'a. Try HUNTER HELP.")).toBe(
      "ERR unknown subcommand '[redacted]'"
    )
    expect(cutRedisEcho("ERR unknown subcommand 'a. Try HUNTER HELP.'. Try ACL HELP.")).toBe(
      "ERR unknown subcommand '[redacted]'"
    )
  })
})
