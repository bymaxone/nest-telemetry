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
  /(with args beginning with: |unknown subcommand '|subcommand or wrong number of arguments for '|Unknown PFDEBUG subcommand '|Error in ACL SETUSER modifier '|in acl selector starting at '|possibly related to argument '|CONFIG SET - '|Unsupported CONFIG parameter: |Unrecognized option '|in HELLO option '|Unrecognized XCLAIM option '|Unknown client type '|No such user '|User '|Unknown category '|Command '|unknown type name '|No such key '|consumer group '|No samples available for event '|Prefix '|Invalid argument '|Duplicate argument '|Missing argument '|Invalid value '|[Uu]nknown argument:? |Unknown option given: |Unknown node |Unsupported rdb-filter-only option: |Unrecognized REPLCONF option: |Invalid base port specified: |Invalid bus port specified: |Invalid node address specified: |Unknown lua shebang option: |Unexpected flag in script shebang: |Unexpected engine in script shebang: |Invalid metadata value given: |Engine '|Library '|Error compiling script \(new function\): |Error compiling function: |Error registering functions: )([^]*)/g

/** What opens the sentence a subcommand reply ends with, which names only the command. */
const HELP_OPENING = '. Try '
/** The rest of that sentence, which must end the line. */
const HELP_COMMAND = /^[A-Z][A-Z |]{0,40} HELP\.$/

/** The closing sentence of a subcommand reply, or nothing when the line does not end with one. */
function helpTail(rest: string): string {
  const parts = rest.split(HELP_OPENING)
  const last = parts.length > 1 ? (parts[parts.length - 1] as string) : ''
  return HELP_COMMAND.test(last) ? `${HELP_OPENING}${last}` : ''
}

/**
 * Removes the echoed arguments from the text of a Redis error reply. The error code and the command
 * the reply names before its echo stay; the lines of a stack that follow the echo go with it.
 *
 * @param text - A status message, an exception message or a stack.
 * @returns The text with what follows each marker replaced by `[redacted]`.
 */
export function cutRedisEcho(text: string): string {
  return text.replace(ECHO, (_match: string, marker: string, rest: string) => {
    const quote = marker.slice(-1) === "'" ? "'" : ''
    const tail = marker.includes('subcommand') ? helpTail(rest) : ''
    return `${marker}${REDACTED}${quote}${tail}`
  })
}
