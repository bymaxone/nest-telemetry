/**
 * @fileoverview Redaction of span attributes read back from the store.
 * @layer admin
 *
 * The write side redacts what this library's own SDK exports, but a trace in the store can come
 * from any producer and from before redaction existed, so a read applies the same rules again and
 * masks client addresses. It imports nothing from the SDK.
 */

import { NativeSet } from '../sdk/primordials'

/** Marker a redacted query string is replaced with; equal to the write side's. */
export const REDACTED = '[redacted]'

/** Attributes that carry a whole request target; equal to the write side's list. */
export const TARGET_KEYS = ['url.full', 'http.url', 'http.target'] as const

const CLIENT_ADDRESS_KEYS = new NativeSet([
  'client.address',
  'network.peer.address',
  'http.client_ip',
  'net.peer.ip',
  'source.address'
])

const STATEMENT_KEYS = new NativeSet(['db.statement', 'db.query.text'])

/** Characters an address or a name is written with, and the zone of an IPv6 address. */
const TOKEN = /[\w.:]+(?:%[\w.-]+)?/g
const ZONE = /%.*$/
/** A dotted quad that no letter or dot joins to a name or a version, with its port. */
const IPV4 = /(?<![\w.])(\d{1,3}(?:\.\d{1,3}){2})\.\d{1,3}(?::\d+)?(?!\w|\.\d)/g
/** Two hex groups in a row, each closed by a colon: what an IPv6 address has and a host does not. */
const IPV6 = /(?:^|:)[0-9a-f]*:[0-9a-f]*:/i
/** The last group, before a colon that only punctuates the end. */
const LAST_GROUP = /:[^:]*((?<!:):)?$/
/** `[address]` or `[address]:port` around an address that has been masked. */
const BRACKETED = /\[([\w.:]*[.:]x)\](?::\d+)?/g

/**
 * Masks the addresses in one token, dropping the zone of a masked one.
 *
 * @param token - A run of the characters of `TOKEN`.
 * @returns The token with its addresses masked, or the token as it was when it holds none.
 */
function maskToken(token: string): string {
  const address = token.replace(ZONE, '')
  const quads = address.replace(IPV4, '$1.x')
  const masked = IPV6.test(quads) ? quads.replace(LAST_GROUP, ':x$1') : quads
  return masked === address ? token : masked
}

/**
 * Replaces the last group of each IP address written in a value with `x`, whatever text surrounds
 * it, and drops the brackets and port around one.
 *
 * @param value - The attribute value.
 * @returns The value with its addresses masked.
 */
export function maskClientAddress(value: string): string {
  return value.replace(TOKEN, maskToken).replace(BRACKETED, '$1')
}

/**
 * Redacts one attribute value for a read.
 *
 * @param key - The attribute name.
 * @param value - The value as a string.
 * @param all - Every string attribute of the span, to tell a Redis statement from another.
 * @returns The value to return.
 */
export function redactReadAttribute(
  key: string,
  value: string,
  all: Readonly<Record<string, string>>
): string {
  if (key === 'url.query') return REDACTED
  if ((TARGET_KEYS as readonly string[]).includes(key)) {
    const cut = value.indexOf('?')
    return cut === -1 ? value : value.slice(0, cut)
  }
  if (CLIENT_ADDRESS_KEYS.has(key)) return maskClientAddress(value)
  if (
    STATEMENT_KEYS.has(key) &&
    (all['db.system'] === 'redis' || all['db.system.name'] === 'redis')
  ) {
    return value.trim().replace(/\s[\s\S]*/, '')
  }
  return value
}
