/**
 * @fileoverview Proves that a bundled application keeps the preload. `./register` exports nothing,
 * so `import '@bymax-one/nest-telemetry/register'` survives tree shaking only when the package
 * declares that file as having side effects.
 * @layer scripts
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { build } from 'esbuild'

/** A text only the preload's own code carries into a bundle. */
const PRELOAD_MARK = 'BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE'

/**
 * Bundles an application that imports the preload for its effect alone.
 *
 * @param {{ consumerDir: string, packageName: string, failures: string[] }} options - Where the
 *   tarball is unpacked, and the list a failed assertion is added to.
 */
export async function runBundleProofs({ consumerDir, packageName, failures }) {
  writeFileSync(join(consumerDir, 'bundled-app.mjs'), `import '${packageName}/register'\n`)
  const result = await build({
    absWorkingDir: consumerDir,
    // The directory sits inside this repository, whose path aliases would resolve the package to its
    // sources instead of the unpacked tarball.
    tsconfigRaw: '{}',
    entryPoints: ['bundled-app.mjs'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'bundle',
    external: ['@opentelemetry/*'],
    write: false,
    logLevel: 'silent'
  })
  if (result.outputFiles[0].text.includes(PRELOAD_MARK)) {
    console.log('  ✓ bundled application: the preload import survives tree shaking')
  } else {
    failures.push('bundled application: the bundler dropped the preload import')
  }
}
