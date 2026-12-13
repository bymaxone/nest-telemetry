/**
 * @fileoverview The rule that redacts a whole request target, shared by the export side and the
 * read side so the two cannot drift.
 * @layer sdk
 *
 * It imports nothing.
 */

/**
 * What stands where a URL held user info: the marker the URL semantic conventions name, and the one
 * the HTTP and undici instrumentations write, so a value they redacted is not rewritten.
 */
const CREDENTIALS_MARKER = 'REDACTED:REDACTED@'

/**
 * A target with user info. Its parts are the start of the authority, everything up to the last `@`
 * before the next slash or backslash, and the rest. The authority starts where a URL parser starts
 * it: after `http`, `https`, `ws`, `wss` or `ftp` and any number of slashes or backslashes, none
 * included; after any other scheme and at least one; or after two or more with no scheme.
 */
const WITH_USER_INFO =
  /^([^!-~]*(?:(?:https?|wss?|ftp):[/\\]*|[a-z][a-z\d+.-]*:[/\\]+|[/\\]{2,}))([^/\\]*)@([\s\S]*)/i

/** What a URL parser drops from a URL before reading it: ASCII tab, line feed and carriage return. */
const TAB_AND_NEWLINE = /[\t\n\r]/g

/** The first character of a query or of a fragment. */
const QUERY_OR_FRAGMENT = /[?#]/

/** A query or a fragment, to the end of the text. */
const FROM_QUERY_OR_FRAGMENT = /[?#][\s\S]*/

/**
 * Writes a target with its user info masked. When what is masked held a `?` or a `#`, what follows
 * the `@` may be the tail of a query, so nothing of it is kept.
 */
function maskUserInfo(_match: string, start: string, userInfo: string, rest: string): string {
  return start + CREDENTIALS_MARKER + (QUERY_OR_FRAGMENT.test(userInfo) ? '' : rest)
}

/**
 * Removes the user info, the query and the fragment from a request target.
 *
 * Every ASCII tab, line feed and carriage return is removed first, as a URL parser removes them, so
 * none hides a scheme. A value cut before the `@` of its user info is not recognised: nothing tells
 * it from a host and a port.
 *
 * The user info is searched for up to the first slash or backslash, past any `?` and `#`, because a
 * password may hold one unencoded. A password that holds an unencoded slash or backslash is not
 * recognised.
 *
 * @param target - A whole URL or a request target.
 * @returns The target without them.
 */
export function redactUrlTarget(target: string): string {
  return target
    .replace(TAB_AND_NEWLINE, '')
    .replace(WITH_USER_INFO, maskUserInfo)
    .replace(FROM_QUERY_OR_FRAGMENT, '')
}
