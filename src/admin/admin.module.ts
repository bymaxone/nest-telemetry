/**
 * @fileoverview Registration of the read-only trace query surface.
 * @layer admin
 */
import { Module, type DynamicModule, type ModuleMetadata } from '@nestjs/common'

import { resolveAdminOptions, type BymaxTelemetryAdminModuleOptions } from './admin-options'
import { symbolFor } from './primordials'
import { TraceQueryService } from './trace-query.service'

/** Injection token for the options the module was registered with. */
export const ADMIN_OPTIONS = symbolFor('@bymax-one/nest-telemetry:admin-options')

/** Async registration. */
export interface BymaxTelemetryAdminModuleAsyncOptions {
  readonly imports?: ModuleMetadata['imports']
  readonly inject?: readonly (symbol | string | (new (...args: never[]) => unknown))[]
  readonly useFactory: (
    ...args: never[]
  ) => BymaxTelemetryAdminModuleOptions | Promise<BymaxTelemetryAdminModuleOptions>
  /** Register globally; false by default. */
  readonly isGlobal?: boolean
}

/** Registers `TraceQueryService`. Options are validated at registration; a bad one throws. */
@Module({})
export class BymaxTelemetryAdminModule {
  /**
   * @param options - The surface options; every one is optional.
   * @returns The dynamic module.
   * @throws {TypeError} Naming the option that is invalid, never its value.
   */
  static forRoot(options: BymaxTelemetryAdminModuleOptions = {}): DynamicModule {
    const resolved = resolveAdminOptions(options)
    return {
      module: BymaxTelemetryAdminModule,
      global: resolved.isGlobal,
      providers: [
        { provide: ADMIN_OPTIONS, useValue: options },
        { provide: TraceQueryService, useValue: new TraceQueryService(resolved) }
      ],
      exports: [TraceQueryService]
    }
  }

  /**
   * @param options - Factory registration; the options are validated when the factory runs.
   * @returns The dynamic module.
   */
  static forRootAsync(options: BymaxTelemetryAdminModuleAsyncOptions): DynamicModule {
    return {
      module: BymaxTelemetryAdminModule,
      global: options.isGlobal === true,
      imports: options.imports ?? [],
      providers: [
        {
          provide: ADMIN_OPTIONS,
          useFactory: options.useFactory,
          inject: [...(options.inject ?? [])]
        },
        {
          provide: TraceQueryService,
          useFactory: (resolved: BymaxTelemetryAdminModuleOptions) =>
            new TraceQueryService(resolveAdminOptions(resolved)),
          inject: [ADMIN_OPTIONS]
        }
      ],
      exports: [TraceQueryService]
    }
  }
}
