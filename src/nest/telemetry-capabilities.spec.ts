/**
 * @fileoverview The capability contribution of this package, and its drift against the real
 * contract of `@bymax-one/nest-core`, which only the tests depend on for it.
 * @layer nest
 */
import 'reflect-metadata'

import {
  BYMAX_CAPABILITY_CONTRACT_VERSION,
  BYMAX_CAPABILITY_CONTRIBUTOR_METADATA,
  BymaxCapabilityContributor
} from '@bymax-one/nest-core/capabilities'
import type {
  CapabilityContribution,
  ICapabilityContributor
} from '@bymax-one/nest-core/capabilities'
import { Injectable } from '@nestjs/common'

import { version } from '../../package.json'
import { clearHandle, registerHandle } from '../sdk/handle'
import type { RunningHandle } from '../sdk/handle'
import { BYMAX_TELEMETRY_CAPABILITIES } from './index'
import { TelemetryCapabilitiesContributor } from './telemetry-capabilities'
import type {
  TelemetryCapabilityContribution,
  TelemetryCapabilityContributor
} from './telemetry-capabilities'

/** `true` when each type is assignable to the other and both list the same members. */
type SameShape<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? [keyof A] extends [keyof B]
      ? [keyof B] extends [keyof A]
        ? true
        : false
      : false
    : false
  : false

/** Compiles only while the local types and the real ones describe the same shapes. */
const SAME_SHAPES: [
  SameShape<TelemetryCapabilityContribution, CapabilityContribution>,
  SameShape<
    TelemetryCapabilityContribution['capabilities'][number],
    CapabilityContribution['capabilities'][number]
  >,
  SameShape<TelemetryCapabilityContributor, ICapabilityContributor>
] = [true, true, true]

/** A registered handle, which is what a started SDK leaves behind. */
const STARTED = { enabled: true, stopping: false } as RunningHandle

/** Every metadata entry a class carries, by key. */
function metadataOf(target: object): Map<unknown, unknown> {
  return new Map(
    Reflect.getMetadataKeys(target).map((key) => [key, Reflect.getMetadata(key, target)])
  )
}

afterEach(() => {
  clearHandle()
})

describe('the capability contract', () => {
  // The marker is what the real decorator writes, so the real core finds the contributor.
  it('marks the contributor with the metadata the real decorator writes', () => {
    class Twin {}
    Injectable()(Twin)
    BymaxCapabilityContributor(BYMAX_TELEMETRY_CAPABILITIES)(Twin)

    expect(metadataOf(TelemetryCapabilitiesContributor)).toEqual(metadataOf(Twin))
    expect(
      Reflect.getMetadata(BYMAX_CAPABILITY_CONTRIBUTOR_METADATA, TelemetryCapabilitiesContributor)
    ).toBe(BYMAX_TELEMETRY_CAPABILITIES)
  })

  // The contract version is a constant of the real package.
  it('is written against the contract version of the real package', () => {
    const { contractVersion } = new TelemetryCapabilitiesContributor().contributeCapabilities()

    expect(contractVersion).toBe(BYMAX_CAPABILITY_CONTRACT_VERSION)
  })

  // The type check of this file fails when the local shapes drift from the real ones.
  it('has the types of the real package', () => {
    expect(SAME_SHAPES).toEqual([true, true, true])
  })
})

describe('the contribution', () => {
  // Names and flags only: the whole answer is pinned, so nothing else can be added to it.
  it('lists exactly the names of the exported tuple, not public, and off with no SDK', () => {
    const contribution = new TelemetryCapabilitiesContributor().contributeCapabilities()

    expect(BYMAX_TELEMETRY_CAPABILITIES).toEqual(['telemetry'])
    expect(contribution).toStrictEqual({
      contractVersion: 1,
      package: '@bymax-one/nest-telemetry',
      version,
      capabilities: [{ name: 'telemetry', isEnabled: false, isPublic: false }]
    })
  })

  // The state is read on each call, so an SDK started after the provider was built is reported.
  it('reads whether an SDK is registered when it is called, not when it is built', () => {
    const contributor = new TelemetryCapabilitiesContributor()
    registerHandle(STARTED)
    const started = contributor.contributeCapabilities()
    clearHandle()
    const stopped = contributor.contributeCapabilities()

    expect(started.capabilities[0]?.isEnabled).toBe(true)
    expect(stopped.capabilities[0]?.isEnabled).toBe(false)
  })

  // A host that keeps the answer cannot have it changed under it.
  it('is frozen at every level, as the tuple is', () => {
    const contribution = new TelemetryCapabilitiesContributor().contributeCapabilities()

    expect(
      [
        BYMAX_TELEMETRY_CAPABILITIES,
        contribution,
        contribution.capabilities,
        contribution.capabilities[0]
      ].map((part) => Object.isFrozen(part))
    ).toEqual([true, true, true, true])
  })
})
