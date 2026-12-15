/**
 * @fileoverview What this package says about itself to a host that collects capability
 * contributions: the closed list of names and the contributor that the module registers.
 *
 * The contract of `@bymax-one/nest-core` is declared here and not imported, so the `./nest` entry
 * depends on no core package, at run time or in its declarations. A spec holds these declarations
 * to the real ones.
 * @layer nest
 */
import { Injectable, SetMetadata } from '@nestjs/common'

import { currentHandle } from '../sdk/handle'
import { freeze } from '../sdk/primordials'

/** The version of this package, which the build writes in. */
declare const __PACKAGE_VERSION__: string

/** The version, read at load. */
const VERSION = __PACKAGE_VERSION__

/** Every capability name this package can contribute. The list is closed. */
export const BYMAX_TELEMETRY_CAPABILITIES = freeze(['telemetry'] as const)

/** The metadata key a host reads to find a contributor. */
const CONTRIBUTOR_METADATA = 'bymax-one:capability-contributor'

/** The revision of the contract the contribution is written against. */
const CONTRACT_VERSION = 1

/** One feature a package reports. */
export interface TelemetryCapabilityEntry {
  readonly name: string
  readonly isEnabled: boolean
  readonly isPublic?: boolean
}

/** What one contributor says about itself. */
export interface TelemetryCapabilityContribution {
  readonly contractVersion: typeof CONTRACT_VERSION
  readonly package: string
  readonly version: string
  readonly capabilities: readonly TelemetryCapabilityEntry[]
}

/** A provider that contributes capabilities. */
export interface TelemetryCapabilityContributor {
  contributeCapabilities(): TelemetryCapabilityContribution
}

/** Contributes the capabilities of this package. */
@SetMetadata(CONTRIBUTOR_METADATA, BYMAX_TELEMETRY_CAPABILITIES)
@Injectable()
export class TelemetryCapabilitiesContributor implements TelemetryCapabilityContributor {
  /**
   * Says what this package provides. It carries names and flags only: no option, endpoint or
   * value of the configuration. `isEnabled` is whether an SDK is registered in this process at the
   * time of the call.
   *
   * @returns A frozen contribution.
   */
  public contributeCapabilities(): TelemetryCapabilityContribution {
    const isEnabled = currentHandle() !== undefined
    const name = BYMAX_TELEMETRY_CAPABILITIES[0]
    return freeze({
      contractVersion: CONTRACT_VERSION,
      package: '@bymax-one/nest-telemetry',
      version: VERSION,
      capabilities: freeze([freeze({ name, isEnabled, isPublic: false })])
    })
  }
}
