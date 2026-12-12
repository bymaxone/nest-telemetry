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

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/
/** Two or more colons among hex digits and dots, with an optional zone; a host name has none. */
const IPV6 = /^[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*(?:%[^%]*)?$/i
/** `[address]` or `[address]:port`. */
const BRACKETED = /^\[([^\]]*)\](?::\d+)?$/
/** `a.b.c.d:port`; an unbracketed IPv6 with a port cannot be told from an address. */
const IPV4_PORT = /^([\d.]+):\d+$/

/**
 * Masks one item of a value, dropping the brackets and port around an address.
 *
 * @param item - A run of the value with no comma, quote or space in it.
 * @returns The masked address, or the item as it was when it holds none.
 */
function maskItem(item: string): string {
  const address = item.replace(BRACKETED, '$1').replace(IPV4_PORT, '$1')
  if (IPV4.test(address)) return address.replace(/\.\d{1,3}$/, '.x')
  if (IPV6.test(address)) return address.replace(/:[^:]*$/, ':x')
  return item
}

/**
 * Replaces the last group of every IP address in a value with `x`. The value may be one address,
 * with or without brackets and a port, or a list of them; what is not an address is unchanged.
 *
 * @param value - The attribute value.
 * @returns The value with its addresses masked.
 */
export function maskClientAddress(value: string): string {
  return value.replace(/[^,\s"]+/g, maskItem)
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
