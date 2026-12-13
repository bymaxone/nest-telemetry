/**
 * @fileoverview Pins the whole value of every top-level `as const` table in `src/sdk`.
 * @layer sdk
 *
 * Stryker generates no mutant under `as const`, so a changed, dropped or reordered entry of these
 * tables passes the mutation run. Each table decides what is redacted, removed from a resource, or
 * read from a transport or a descriptor, so its exact content is asserted here.
 */
import { PROVIDERS } from './export-guard'
import { CONTENT, FLAGS } from './prototype-guard'
import { TARGET_ATTRIBUTES } from './redaction'
import { COMMAND_LINE_ATTRIBUTES, HOST_ID_ATTRIBUTES } from './resource-detectors'

describe('the top-level const tables of src/sdk', () => {
  it('lists the transport providers the export guard reads', () => {
    // Scenario: the guard visits each provider once; a dropped or renamed one is a provider left unguarded.
    expect(PROVIDERS).toStrictEqual(['headers', 'metadata', 'credentials'])
  })

  it('lists the descriptor flags and content fields the prototype guard compares', () => {
    // Scenario: a flag or field missing from these lists is a change to a prototype that goes unnoticed.
    expect(FLAGS).toStrictEqual(['writable', 'configurable'])
    expect(CONTENT).toStrictEqual(['value', 'get', 'set'])
  })

  it('lists the span attributes that carry a whole request target', () => {
    // Scenario: an attribute missing here keeps its query string in the exported span.
    expect(TARGET_ATTRIBUTES).toStrictEqual([
      'url.full',
      'http.url',
      'http.target',
      'url.path',
      'url.original'
    ])
  })

  it('lists the resource attributes dropped with the command line and with the host id', () => {
    // Scenario: an attribute missing here keeps a command line or a machine identifier in the resource.
    expect(COMMAND_LINE_ATTRIBUTES).toStrictEqual([
      'process.command_args',
      'process.command_line',
      'process.command'
    ])
    expect(HOST_ID_ATTRIBUTES).toStrictEqual(['host.id'])
  })
})
