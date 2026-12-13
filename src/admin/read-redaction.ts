/**
 * @fileoverview Redaction of span attributes read back from the store.
 * @layer admin
 *
 * The write side redacts what this library's own SDK exports, but a trace in the store can come
 * from any producer and from before redaction existed, so a read applies the same rules again and
 * masks client addresses. Of the SDK it shares the rule for a request target and the primordials.
 */

import { NativeSet } from '../sdk/primordials'
import { redactUrlTarget } from '../sdk/url-target'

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

/** A Redis command name, such as `SET` or `JSON.SET`. */
const COMMAND_NAME = /^[A-Za-z][\w.-]*$/

/** Characters an address or a name is written with, and the zone of an IPv6 address. */
const TOKEN = /[\w.:]+(?:%[\w.-]+)?/g
const ZONE = /%.*/
/** A dotted quad and its port; `host1.2.3.4` and a longer dotted number are left alone. */
const IPV4 = /(?<![\w.])(\d{1,3}(?:\.\d{1,3}){2})\.\d{1,3}(?::\d+)?(?!\w|\.\d)/g
/** Two hex groups in a row, each closed by a colon: what an IPv6 address has and a host does not. */
const IPV6 = /(?:^|:)[0-9a-f]*:[0-9a-f]*:/i
/** The last group, before a colon that only punctuates the end. */
const LAST_GROUP = /:[^:]*((?<!:):)?$/
/** `[token]` or `[token]:port` around a token that ends in a masked group. */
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
 * Replaces the last group of each IP address written in a value with `x` and drops the brackets and
 * port around one.
 *
 * @param value - The attribute value.
 * @returns The value with its addresses masked.
 */
export function maskClientAddress(value: string): string {
  return value.replace(TOKEN, maskToken).replace(BRACKETED, '$1')
}

/** The name of Redis, which producers write in more than one case. */
const REDIS_SYSTEM = /^redis$/i

/**
 * Tells whether a set of attributes declares Redis as its database system.
 *
 * @param all - String attributes by name.
 * @returns True when `db.system` or `db.system.name` is Redis, in any case.
 */
export function declaresRedis(all: Readonly<Record<string, string>>): boolean {
  return REDIS_SYSTEM.test(all['db.system'] ?? '') || REDIS_SYSTEM.test(all['db.system.name'] ?? '')
}

/**
 * Redacts one attribute value for a read.
 *
 * @param key - The attribute name.
 * @param value - The value as a string.
 * @param all - Every string attribute of the span, to tell a Redis statement from another.
 * @param isText - False when the store held the value as anything but a string. The rules for a
 *   target, a client address and a Redis statement read text, so such a value is not returned.
 * @param inRedis - True when what holds these attributes declares Redis: the span of an event.
 * @returns The value to return.
 */
export function redactReadAttribute(
  key: string,
  value: string,
  all: Readonly<Record<string, string>>,
  isText?: boolean,
  inRedis?: boolean
): string {
  if (key === 'url.query' || key === 'url.fragment') return REDACTED
  const isTarget = (TARGET_KEYS as readonly string[]).includes(key)
  const isAddress = CLIENT_ADDRESS_KEYS.has(key)
  const isRedisStatement = STATEMENT_KEYS.has(key) && (inRedis === true || declaresRedis(all))
  if (isText === false && (isTarget || isAddress || isRedisStatement)) return REDACTED
  if (isTarget) return redactUrlTarget(value)
  if (isAddress) return maskClientAddress(value)
  if (!isRedisStatement) return value
  const command = value.trim().replace(/\s[\s\S]*/, '')
  return command === '' || COMMAND_NAME.test(command) ? command : REDACTED
}
