/**
 * @fileoverview Cuts the arguments a Redis error reply repeats out of its text.
 * @layer sdk
 *
 * The markers are the wordings of the replies in the Redis server source that write what the client
 * sent. What follows a marker is cut to the end of the text: a line break an argument holds, and a
 * line after it written like a stack frame, cannot be told from what the reply repeats.
 */
import { REDACTED_QUERY_VALUE as REDACTED } from './redaction'

/** A marker, then everything after it. */
const ECHO =
  /(with args beginning with: |unknown subcommand '|subcommand or wrong number of arguments for '|Unknown PFDEBUG subcommand '|Error in ACL SETUSER modifier '|in acl selector starting at '|possibly related to argument '|CONFIG SET - '|Unsupported CONFIG parameter: |Unrecognized option '|in HELLO option '|Unrecognized XCLAIM option '|Unknown client type '|No such user '|User '|Unknown category '|Command '|unknown type name '|No such key '|consumer group '|No samples available for event '|Prefix '|Invalid argument '|Duplicate argument '|Missing argument '|Invalid value '|[Uu]nknown argument:? |Unknown option given: |Unknown node |Unsupported rdb-filter-only option: |Unrecognized REPLCONF option: |Invalid base port specified: |Invalid bus port specified: |Invalid node address specified: |Unknown lua shebang option: |Unexpected flag in script shebang: |Unexpected engine in script shebang: |Invalid metadata value given: |Engine '|Library '|Error compiling script \(new function\): |Error compiling function: |Error registering functions: )[^]*/g

/**
 * Removes the echoed arguments from the text of a Redis error reply.
 *
 * The rule: after a recognised marker the output holds only constants, the marker itself, the
 * `[redacted]` token and the quote that closes a quoted argument. Nothing derived from the text after
 * the marker survives, since a text cut by a length limit, or one an argument has shaped, leaves
 * no way to tell what the reply wrote from what the client sent. The error code and the words
 * before the marker stay.
 *
 * @param text - A status message, an exception message or a stack.
 * @returns The text up to the first marker, then the marker and `[redacted]`.
 */
export function cutRedisEcho(text: string): string {
  return text.replace(ECHO, (_match: string, marker: string) => {
    const quote = marker.slice(-1) === "'" ? "'" : ''
    return `${marker}${REDACTED}${quote}`
  })
}
