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

  it.each([
    ['an IPv4 with a port', '203.0.113.5:443', '203.0.113.x'],
    ['a forwarded list', '203.0.113.5, 198.51.100.7', '203.0.113.x, 198.51.100.x'],
    ['a list without spaces', '203.0.113.5,198.51.100.7', '203.0.113.x,198.51.100.x'],
    ['a bracketed IPv6 with a port', '[2001:db8::1]:443', '2001:db8::x'],
    ['a bracketed IPv6', '[2001:db8::1]', '2001:db8::x'],
    ['an IPv4-mapped IPv6', '::ffff:203.0.113.5', '::ffff:x'],
    ['a bracketed IPv4-mapped IPv6 with a port', '[::ffff:203.0.113.5]:443', '::ffff:x'],
    ['an IPv6 with a zone', 'fe80::1%eth0', 'fe80::x'],
    ['an address after a name', 'unknown, 203.0.113.5', 'unknown, 203.0.113.x'],
    [
      'a list written as JSON',
      '["203.0.113.5","[2001:db8::1]:443"]',
      '["203.0.113.x","2001:db8::x"]'
    ]
  ])('masks every address of %s', (_shape, value, masked) => {
    // Scenario: no full client address leaves the service, however the producer wrote it.
    expect(maskClientAddress(value)).toBe(masked)
  })

  it.each([
    ['for=2001:db8::1', 'for=2001:db8::x'],
    ['ip:2001:db8::1', 'ip:2001:db8::x'],
    ['2001:db8::1/64', '2001:db8::x/64'],
    ['/2001:db8:0:0:0:0:0:1', '/2001:db8:0:0:0:0:0:x'],
    ['(2001:db8::1)', '(2001:db8::x)'],
    ['2001:db8::1;', '2001:db8::x;'],
    ['2001:db8::1: refused', '2001:db8::x: refused'],
    ['for="[2001:db8::1]:443"', 'for="2001:db8::x"'],
    ["['::ffff:203.0.113.5']", "['::ffff:x']"],
    ['::ffff:203.0.113.5:443', '::ffff:x'],
    ['fe80::1%25eth0', 'fe80::x'],
    ['[203.0.113.5, 198.51.100.7]', '[203.0.113.x, 198.51.100.x]'],
    ['203.0.113.5;198.51.100.7', '203.0.113.x;198.51.100.x'],
    ['for=203.0.113.5;proto=https', 'for=203.0.113.x;proto=https'],
    ['/203.0.113.5:443', '/203.0.113.x'],
    ['203.0.113.5.', '203.0.113.x.']
  ])('masks an address inside other text: %j', (value, masked) => {
    // Scenario: a neighbouring separator does not carry an address out.
    expect(maskClientAddress(value)).toBe(masked)
  })

  it.each([
    'client.example',
    'client.example:443',
    '[client.example]:443',
    'a:b',
    'urn:client:svc',
    '[]',
    ''
  ])('passes %j unchanged, as it holds no address', (value) => {
    // Scenario: what is not an address is not rewritten.
    expect(maskClientAddress(value)).toBe(value)
  })

  it.each(['1', 'a', '1:', '1.', '1.1.1.1', '1:1:1:', '1 ', '1::2 ', '[1:', '[x', 'a%', '1:%'])(
    'masks a 64 KiB adversarial value of %j under 50 ms',
    (unit) => {
      // Scenario: an attribute comes from any producer; a pattern that backtracks would take
      // seconds here. The best of three leaves out the pauses of a loaded machine.
      const value = unit.repeat(Math.ceil(65_536 / unit.length))
      const times = [0, 1, 2].map(() => {
        const start = performance.now()
        maskClientAddress(value)
        return performance.now() - start
      })
      expect(Math.min(...times)).toBeLessThan(50)
    }
  )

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

  it('masks an IPv4 address written with a zone and drops the zone', () => {
    // Scenario: the zone goes with the mask; an address that was masked does not keep it.
    expect(maskClientAddress('192.168.1.5%eth0')).toBe('192.168.1.x')
    expect(maskClientAddress('peer 10.0.0.7%en0 down')).toBe('peer 10.0.0.x down')
  })

  it('keeps the text after a percent sign where there is no address', () => {
    // Scenario: only the zone of a masked address is dropped.
    expect(maskClientAddress('host%eth0')).toBe('host%eth0')
  })

  it('redacts a redis statement whose first word is not a command name', () => {
    // Scenario: a producer wrote no command name first: JSON text, or a colon-joined command.
    const redis = { 'db.system': 'redis' }
    for (const text of ['["SET","k","v"]', '{"cmd":"SET","key":"k"}', 'SET:k:v', '"SET k"']) {
      expect(redactReadAttribute('db.statement', text, redis)).toBe(REDACTED)
    }
    expect(redactReadAttribute('db.statement', 'JSON.SET k $ v', redis)).toBe('JSON.SET')
  })
})

describe('the Redis system, whatever its case', () => {
  it.each(['Redis', 'REDIS', 'rEdIs'])('reduces a statement of %s', (system) => {
    // Scenario: another producer writes the system name in another case.
    for (const key of ['db.system', 'db.system.name']) {
      expect(redactReadAttribute('db.statement', 'SET k secret', { [key]: system })).toBe('SET')
    }
  })

  it.each(['redis2', ' redis', 'valkey'])('leaves a statement of %j', (system) => {
    // Scenario: only the word itself names Redis.
    expect(redactReadAttribute('db.statement', 'SET k v', { 'db.system': system })).toBe('SET k v')
  })

  it('leaves a statement when no database system is declared', () => {
    // Scenario: neither system attribute is there, so the statement is not taken for Redis.
    expect(redactReadAttribute('db.statement', 'SET k v', {})).toBe('SET k v')
  })

  it('reduces a statement when what surrounds it says Redis', () => {
    // Scenario: an event carries a statement and its span says which system it is.
    expect(redactReadAttribute('db.statement', 'SET k secret', {}, true, true)).toBe('SET')
    expect(
      redactReadAttribute('db.statement', 'SET k secret', { 'db.system': 'mysql' }, true, true)
    ).toBe('SET')
    expect(redactReadAttribute('db.statement', 'SET k secret', {}, false, true)).toBe('[redacted]')
  })

  it('replaces url.fragment whole', () => {
    // Scenario: a fragment recorded on its own is not returned.
    expect(redactReadAttribute('url.fragment', 'access_token=1', {})).toBe('[redacted]')
  })
})
