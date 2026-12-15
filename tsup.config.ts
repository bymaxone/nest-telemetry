import { defineConfig } from 'tsup'

import manifest from './package.json' with { type: 'json' }

// One bundle per published subpath. Every entry shares the same output shape; only the
// entry file and the externals differ.
const common = {
  format: ['esm'] as 'esm'[],
  dts: true,
  tsconfig: 'tsconfig.build.json',
  outDir: 'dist',
  outExtension: (): { js: string } => ({ js: '.mjs' }),
  // Peers are never bundled: a bundled copy would be a second instance of the package
  // the host already loaded (a different injection token, a different OTel global).
  external: [
    /^@nestjs\//,
    /^@opentelemetry\//,
    /^@bymax-one\/nest-core/,
    /^@prometheus-io\/client/,
    'reflect-metadata',
    'rxjs'
  ],
  target: 'node26' as const,
  define: { __PACKAGE_VERSION__: JSON.stringify(manifest.version) },
  clean: false,
  splitting: false,
  treeshake: true,
  sourcemap: false
}

export default defineConfig([
  // SDK entry (`.`) — programmatic start. Imports no `@nestjs/*` package.
  { ...common, entry: { 'sdk/index': 'src/sdk/index.ts' } },
  // Zero-config preload for `node --import`: the module is a bundle of `preload.mjs` and the
  // TypeScript it calls, and the declarations are empty.
  { ...common, dts: false, entry: { 'register/index': 'src/register/preload.mjs' } },
  { ...common, dts: { only: true }, entry: { 'register/index': 'src/register/index.ts' } },
  // NestJS module and shutdown provider.
  { ...common, entry: { 'nest/index': 'src/nest/index.ts' } },
  // Read-only trace query surface over the trace store; imports `@nestjs/*` and no OpenTelemetry package.
  { ...common, entry: { 'admin/index': 'src/admin/index.ts' } },
  // Metrics contributor for `@bymax-one/nest-core`; `@prometheus-io/client` and the core package are optional peers.
  { ...common, entry: { 'observability/index': 'src/observability/index.ts' } }
])
