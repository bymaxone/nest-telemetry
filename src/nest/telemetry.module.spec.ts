/**
 * @fileoverview Tests the module declaration: what it provides and that it is global.
 * @layer nest
 */
import { TelemetryCapabilitiesContributor } from './telemetry-capabilities'
import { TelemetryModule } from './telemetry.module'
import { TelemetryShutdownHook } from './telemetry-shutdown.hook'

describe('TelemetryModule', () => {
  it('provides the shutdown hook and the capability contributor, and nothing else', () => {
    // Scenario: importing the module is all a host does; the hook is a provider, so Nest calls its
    // onApplicationShutdown when the application closes, and the core package finds the
    // contributor by its marker.
    expect(Reflect.getMetadata('providers', TelemetryModule)).toEqual([
      TelemetryShutdownHook,
      TelemetryCapabilitiesContributor
    ])
    expect(Reflect.getMetadata('imports', TelemetryModule)).toBeUndefined()
    expect(Reflect.getMetadata('exports', TelemetryModule)).toBeUndefined()
  })

  it('is global, so its hook shuts down among the last modules to close', () => {
    // Scenario: Nest runs shutdown hooks in reverse order of distance and gives a global module
    // the largest distance, so the span flush runs after the hooks of ordinary modules, whose
    // last spans it would otherwise drop.
    expect(Reflect.getMetadata('__module:global__', TelemetryModule)).toBe(true)
  })
})
