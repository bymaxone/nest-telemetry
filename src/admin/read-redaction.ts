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

/**
 * Replaces the last group of an IP address with `x`; a name that is not an address is unchanged.
 *
 * @param value - The address.
 * @returns The masked address.
 */
export function maskClientAddress(value: string): string {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) {
    return value.replace(/\.\d{1,3}$/, '.x')
  }
  if (value.includes(':')) return value.replace(/:[^:]*$/, ':x')
  return value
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
    return value.trim().replace(/\s[\s\S]*$/, '')
  }
  return value
}
