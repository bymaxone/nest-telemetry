/**
 * @fileoverview Module that drains the OpenTelemetry SDK when the application shuts down.
 * @layer nest
 */
import { Global, Module } from '@nestjs/common'

import { TelemetryCapabilitiesContributor } from './telemetry-capabilities'
import { TelemetryShutdownHook } from './telemetry-shutdown.hook'

/**
 * List it first in the imports of the application module, before any module that is global or
 * imports a global module. Nest then awaits the SDK flush while closing the application, so
 * buffered spans are exported before the process exits.
 *
 * It also registers the capability contributor, which the Bymax core package collects when the
 * application bootstraps.
 */
@Global()
@Module({ providers: [TelemetryShutdownHook, TelemetryCapabilitiesContributor] })
export class TelemetryModule {}
