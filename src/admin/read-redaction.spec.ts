/**
 * @fileoverview Tests the redaction applied to attributes read back from the store.
 * @layer admin
 */
import { TARGET_ATTRIBUTES, REDACTED_QUERY_VALUE } from '../sdk/redaction'
import { maskClientAddress, redactReadAttribute, TARGET_KEYS, REDACTED } from './read-redaction'

describe('read-back redaction', () => {
  it('uses the same marker and target attributes as the write-side redaction', () => {
    // Scenario: the two sides must not drift apart.
    expect(REDACTED).toBe(REDACTED_QUERY_VALUE)
    expect([...TARGET_KEYS]).toEqual([...TARGET_ATTRIBUTES])
  })

  it('replaces url.query wholesale and cuts the query from a whole target', () => {
    // Scenario: a span stored before redaction existed is redacted when read.
    expect(redactReadAttribute('url.query', 'a=1&token=x', {})).toBe('[redacted]')
    for (const key of TARGET_KEYS) {
      expect(redactReadAttribute(key, '/p?token=x', {})).toBe('/p')
      expect(redactReadAttribute(key, '/p', {})).toBe('/p')
    }
  })

  it('reduces a redis statement to its command name', () => {
    // Scenario: command payloads carry user data.
    expect(redactReadAttribute('db.statement', 'SET user:1 secret', { 'db.system': 'redis' })).toBe(
      'SET'
    )
    expect(redactReadAttribute('db.query.text', 'GET k', { 'db.system.name': 'redis' })).toBe('GET')
    expect(redactReadAttribute('db.statement', '  ', { 'db.system': 'redis' })).toBe('')
    expect(redactReadAttribute('db.statement', 'select 1', { 'db.system': 'postgresql' })).toBe(
      'select 1'
    )
  })

  it('masks the last group of a client address', () => {
    // Scenario: a client address identifies a person; the network part stays for diagnosis.
    expect(maskClientAddress('10.1.2.3')).toBe('10.1.2.x')
    expect(maskClientAddress('2001:db8::1f')).toBe('2001:db8::x')
    expect(maskClientAddress('client.example')).toBe('client.example')
    expect(redactReadAttribute('client.address', '10.1.2.3', {})).toBe('10.1.2.x')
    for (const key of ['network.peer.address', 'http.client_ip', 'net.peer.ip', 'source.address']) {
      expect(redactReadAttribute(key, '1.2.3.4', {})).toBe('1.2.3.x')
    }
  })

  it('leaves every other attribute alone', () => {
    // Scenario: only the named attributes are changed.
    expect(redactReadAttribute('http.route', '/a/:id', {})).toBe('/a/:id')
  })

  it('masks only a whole dotted-quad address, in any group width', () => {
    // Scenario: the address pattern is anchored at both ends and each group is one to three digits.
    expect(maskClientAddress('10.20.30.456')).toBe('10.20.30.x')
    expect(maskClientAddress('10.20.30.40')).toBe('10.20.30.x')
    expect(maskClientAddress('host1.2.3.4')).toBe('host1.2.3.4')
    expect(maskClientAddress('1.2.3.4.5')).toBe('1.2.3.4.5')
    expect(maskClientAddress('1.2.3.4x')).toBe('1.2.3.4x')
  })

  it('cuts a redis statement at the first whitespace after trimming leading whitespace', () => {
    // Scenario: leading whitespace must not turn the command name into an empty string.
    const redis = { 'db.system': 'redis' }
    expect(redactReadAttribute('db.statement', '  GET k', redis)).toBe('GET')
    expect(redactReadAttribute('db.statement', 'GET\nk v', redis)).toBe('GET')
    expect(redactReadAttribute('db.statement', 'PING', redis)).toBe('PING')
  })
})
