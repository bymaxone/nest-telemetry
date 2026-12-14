/**
 * @fileoverview The shared case table of the URL target rule, run against the function, the read
 * side and the export side, so the two cannot drift.
 * @layer sdk
 */
import type { Attributes } from '@opentelemetry/api'

import { redactReadAttribute } from '../admin/read-redaction'

import { createUrlQueryRedactor } from './redaction'
import { redactUrlTarget } from './url-target'

/** Joined at run time, so that no made-up credential URL reads as a secret to a scanner. */
const AT = '@'

/** What a masked user info is followed by nothing of: the span that was masked held `?` or `#`. */
const DROPPED = `http://REDACTED:REDACTED${AT}`

/** Each case is what was recorded and what may be exported or returned. */
const CASES: readonly (readonly [string, string])[] = [
  [`https://user:pw${AT}host/p?x=1`, `https://REDACTED:REDACTED${AT}host/p`],
  ['https://user@host/p', `https://REDACTED:REDACTED${AT}host/p`],
  [`https://a${AT}b:pw${AT}host:8080/p`, `https://REDACTED:REDACTED${AT}host:8080/p`],
  [`//user:pw${AT}host/p`, `//REDACTED:REDACTED${AT}host/p`],
  [`  https://u:pw${AT}host/p`, `  https://REDACTED:REDACTED${AT}host/p`],
  [`\u0000https://u:pw${AT}host/p`, `\u0000https://REDACTED:REDACTED${AT}host/p`],
  [`https:\\\\u:pw${AT}host\\p`, `https:\\\\REDACTED:REDACTED${AT}host\\p`],
  [`http:///u:pw${AT}host/`, `http:///REDACTED:REDACTED${AT}host/`],
  [`https:/u:pw${AT}host/p`, `https:/REDACTED:REDACTED${AT}host/p`],
  [`https:\\u:pw${AT}host/p`, `https:\\REDACTED:REDACTED${AT}host/p`],
  [`https:///u:pw${AT}host/p`, `https:///REDACTED:REDACTED${AT}host/p`],
  [`https:u:pw${AT}host/p`, `https:REDACTED:REDACTED${AT}host/p`],
  ['HTTP:u@host', `HTTP:REDACTED:REDACTED${AT}host`],
  [`wss:u:pw${AT}host`, `wss:REDACTED:REDACTED${AT}host`],
  [`ftp:u:pw${AT}host/p`, `ftp:REDACTED:REDACTED${AT}host/p`],
  [`ws:u:pw${AT}host`, `ws:REDACTED:REDACTED${AT}host`],
  [`redis://u:pw${AT}host`, `redis://REDACTED:REDACTED${AT}host`],
  [`s3://u${AT}host/key`, `s3://REDACTED:REDACTED${AT}host/key`],
  // A URL inside the path of a relative target is path, not user info of the target.
  ['/go/https://a@b', '/go/https://a@b'],
  ['urn:a@b', 'urn:a@b'],
  [`http://u:pa#ss${AT}host/p`, DROPPED],
  [`http://u:12#34${AT}host`, DROPPED],
  [`http://u:pa?ss${AT}host`, DROPPED],
  [`http://u:pa?ss${AT}host/p q`, DROPPED],
  ['http://h?x=a@b&token=S', DROPPED],
  ['http://h#f@b', DROPPED],
  [`http://u:pw${AT}host?token=S`, `http://REDACTED:REDACTED${AT}host`],
  ['https://host/p#fragment', 'https://host/p'],
  ['https://host/p#a?b', 'https://host/p'],
  ['https://host/p?a=1#f', 'https://host/p'],
  ['https://host/p?q=a b', 'https://host/p'],
  ['https://host/@scope/package', 'https://host/@scope/package'],
  ['https://host/p?email=a@b', 'https://host/p'],
  ['/reset?token=1#x', '/reset'],
  ['/u:pw@host', '/u:pw@host'],
  ['?next=//a@b', ''],
  ['mailto:a@b', 'mailto:a@b'],
  ['', ''],
  // A URL parser drops ASCII tab, line feed and carriage return before it reads.
  [`ht\ttps://u:pw${AT}host/p`, `https://REDACTED:REDACTED${AT}host/p`],
  [`https:\n//u:pw${AT}host/p`, `https://REDACTED:REDACTED${AT}host/p`],
  [`https:/\r/u:pw${AT}host/p`, `https://REDACTED:REDACTED${AT}host/p`],
  [`/\t/u:pw${AT}host/p`, `//REDACTED:REDACTED${AT}host/p`],
  [`re\ndis://u${AT}host`, `redis://REDACTED:REDACTED${AT}host`],
  ['https://host/a\tb\r\n', 'https://host/ab'],
  // The stated limit: a value cut before its `@` reads as a host and a port.
  ['https://user:hunter2', 'https://user:hunter2'],
  // The stated limit: an unencoded `/` or `\` inside a password ends the span that is searched.
  [`http://u:pa/ss${AT}host`, `http://u:pa/ss${AT}host`],
  [`http://u:pa\\ss${AT}host`, `http://u:pa\\ss${AT}host`]
]

const KEYS = ['url.full', 'http.url', 'http.target', 'url.path', 'url.original'] as const

describe('the URL target rule', () => {
  it.each(CASES)('turns %j into %j', (recorded, expected) => {
    // Scenario: credentials, a query and a fragment are removed, and a second pass changes nothing.
    expect(redactUrlTarget(recorded)).toBe(expected)
    expect(redactUrlTarget(expected)).toBe(expected)
  })

  it.each(CASES)('reads %j back as %j under every target key', (recorded, expected) => {
    // Scenario: a trace of any producer is read through the same rule.
    for (const key of KEYS) expect(redactReadAttribute(key, recorded, {})).toBe(expected)
  })

  it.each(CASES)('exports %j as %j under every target key', (recorded, expected) => {
    // Scenario: the span-end redaction writes the same value, and nothing when nothing changes.
    for (const key of KEYS) {
      const attributes: Attributes = { [key]: recorded }
      const span = { attributes, events: [], links: [] }
      createUrlQueryRedactor({}).onEnding?.(span as never)
      // The same object stays when there is nothing to remove, and a copy takes its place.
      expect(span.attributes === attributes).toBe(recorded === expected)
      expect(span.attributes).toEqual({ [key]: expected })
    }
  })
})
