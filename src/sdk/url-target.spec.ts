/**
 * @fileoverview The shared case table of the URL target rule, run against the function, the read
 * side and the export side, so the two cannot drift.
 * @layer sdk
 */
import type { Attributes } from '@opentelemetry/api'

import { redactReadAttribute } from '../admin/read-redaction'

import { redactSpanUrlQuery } from './redaction'
import { redactUrlTarget } from './url-target'

/** What a masked user info is followed by nothing of: the span that was masked held `?` or `#`. */
const DROPPED = 'http://REDACTED:REDACTED@'

/** Each case is what was recorded and what may be exported or returned. */
const CASES: readonly (readonly [string, string])[] = [
  ['https://user:pw@host/p?x=1', 'https://REDACTED:REDACTED@host/p'],
  ['https://user@host/p', 'https://REDACTED:REDACTED@host/p'],
  ['https://a@b:pw@host:8080/p', 'https://REDACTED:REDACTED@host:8080/p'],
  ['//user:pw@host/p', '//REDACTED:REDACTED@host/p'],
  ['  https://u:pw@host/p', '  https://REDACTED:REDACTED@host/p'],
  ['\u0000https://u:pw@host/p', '\u0000https://REDACTED:REDACTED@host/p'],
  ['https:\\\\u:pw@host\\p', 'https:\\\\REDACTED:REDACTED@host\\p'],
  ['http:///u:pw@host/', 'http:///REDACTED:REDACTED@host/'],
  ['https:/u:pw@host/p', 'https:/REDACTED:REDACTED@host/p'],
  ['https:\\u:pw@host/p', 'https:\\REDACTED:REDACTED@host/p'],
  ['https:///u:pw@host/p', 'https:///REDACTED:REDACTED@host/p'],
  ['https:u:pw@host/p', 'https:REDACTED:REDACTED@host/p'],
  ['HTTP:u@host', 'HTTP:REDACTED:REDACTED@host'],
  ['wss:u:pw@host', 'wss:REDACTED:REDACTED@host'],
  ['ftp:u:pw@host/p', 'ftp:REDACTED:REDACTED@host/p'],
  ['urn:a@b', 'urn:a@b'],
  ['http://u:pa#ss@host/p', DROPPED],
  ['http://u:12#34@host', DROPPED],
  ['http://u:pa?ss@host', DROPPED],
  ['http://h?x=a@b&token=S', DROPPED],
  ['http://h#f@b', DROPPED],
  ['http://u:pw@host?token=S', 'http://REDACTED:REDACTED@host'],
  ['https://host/p#fragment', 'https://host/p'],
  ['https://host/p#a?b', 'https://host/p'],
  ['https://host/p?a=1#f', 'https://host/p'],
  ['https://host/@scope/package', 'https://host/@scope/package'],
  ['https://host/p?email=a@b', 'https://host/p'],
  ['/reset?token=1#x', '/reset'],
  ['/u:pw@host', '/u:pw@host'],
  ['?next=//a@b', ''],
  ['mailto:a@b', 'mailto:a@b'],
  ['', ''],
  // The stated limit: an unencoded `/` or `\` inside a password ends the span that is searched.
  ['http://u:pa/ss@host', 'http://u:pa/ss@host'],
  ['http://u:pa\\ss@host', 'http://u:pa\\ss@host']
]

const KEYS = ['url.full', 'http.url', 'http.target'] as const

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
      const writes: unknown[] = []
      redactSpanUrlQuery({
        attributes,
        setAttribute: (name: string, value: unknown) => writes.push([name, value])
      })
      expect(writes).toEqual(recorded === expected ? [] : [[key, expected]])
    }
  })
})
