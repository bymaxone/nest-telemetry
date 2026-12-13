/**
 * @fileoverview Tests registration: the token, validation at registration, async options and the
 * isGlobal flag, through a real Nest testing module.
 * @layer admin
 */
import { Test } from '@nestjs/testing'

import { ADMIN_OPTIONS, BymaxTelemetryAdminModule } from './admin.module'
import { TraceQueryService } from './trace-query.service'

describe('BymaxTelemetryAdminModule', () => {
  it('uses a registry symbol for the options token', () => {
    // Scenario: a host in another copy of the package finds the same token.
    expect(ADMIN_OPTIONS).toBe(Symbol.for('@bymax-one/nest-telemetry:admin-options'))
  })

  it('registers with no options and answers not_configured on a read', async () => {
    // Scenario: an unconfigured store refuses reads instead of failing registration.
    const ref = await Test.createTestingModule({
      imports: [BymaxTelemetryAdminModule.forRoot()]
    }).compile()
    const service = ref.get(TraceQueryService)
    await expect(service.getTrace('a'.repeat(32))).rejects.toMatchObject({
      code: 'telemetry.not_configured'
    })
    expect(ref.get(ADMIN_OPTIONS)).toEqual({})
  })

  it('fails registration, naming the option and not its value', () => {
    // Scenario: a bad option stops the host at startup.
    expect(() => BymaxTelemetryAdminModule.forRoot({ storeUrl: 'ftp://secret-host' })).toThrow(
      /storeUrl/
    )
    expect(() => BymaxTelemetryAdminModule.forRoot({ storeUrl: 'ftp://secret-host' })).not.toThrow(
      /secret-host/
    )
  })

  it('exports the service from both registrations', () => {
    // Scenario: a host module that imports this one can inject TraceQueryService only if exported.
    expect(BymaxTelemetryAdminModule.forRoot().exports).toEqual([TraceQueryService])
    expect(BymaxTelemetryAdminModule.forRootAsync({ useFactory: () => ({}) }).exports).toEqual([
      TraceQueryService
    ])
  })

  it('is not global unless asked', () => {
    // Scenario: isGlobal defaults to false and follows the option.
    expect(BymaxTelemetryAdminModule.forRoot().global).toBe(false)
    expect(BymaxTelemetryAdminModule.forRoot({ isGlobal: true }).global).toBe(true)
  })

  it('builds the service from async options and validates them in the factory', async () => {
    // Scenario: forRootAsync resolves the options at module init, and a bad value rejects there.
    const ok = await Test.createTestingModule({
      imports: [
        BymaxTelemetryAdminModule.forRootAsync({
          useFactory: () => ({ storeUrl: 'http://t:3200' })
        })
      ]
    }).compile()
    expect((await ok.get(TraceQueryService).describeConfig()).isStoreConfigured).toBe(true)
    await expect(
      Test.createTestingModule({
        imports: [BymaxTelemetryAdminModule.forRootAsync({ useFactory: () => ({ maxSpans: -1 }) })]
      }).compile()
    ).rejects.toThrow(/maxSpans/)
    expect(BymaxTelemetryAdminModule.forRootAsync({ useFactory: () => ({}) }).global).toBe(false)
    expect(
      BymaxTelemetryAdminModule.forRootAsync({ useFactory: () => ({}), isGlobal: true }).global
    ).toBe(true)
  })

  it('passes imports and inject to the factory', async () => {
    // Scenario: the factory can depend on a provider of an imported module.
    const DEP = Symbol('dep')
    const Dep = {
      module: class DepModule {},
      providers: [{ provide: DEP, useValue: 'http://dep:3200' }],
      exports: [DEP]
    }
    const ref = await Test.createTestingModule({
      imports: [
        BymaxTelemetryAdminModule.forRootAsync({
          imports: [Dep],
          inject: [DEP],
          useFactory: (url: string) => ({ storeUrl: url })
        })
      ]
    }).compile()
    expect((await ref.get(TraceQueryService).describeConfig()).isStoreConfigured).toBe(true)
  })
})
