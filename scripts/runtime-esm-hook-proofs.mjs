/**
 * @fileoverview Real-process proofs for `registerEsmHook()`: a native-ESM application whose host starts
 * the SDK in code, and not through the preload, exports the HTTP and the Redis spans only when the host
 * registered the loader hook first, and the hook registers once when the preload and the call both ask.
 * @layer scripts
 *
 * Their negative control is the same application started the same way without the call, which the main
 * proofs already run as `native-ESM app, SDK started with no loader hook`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const HTTP_SCOPE = '@opentelemetry/instrumentation-http'
const IOREDIS_SCOPE = '@opentelemetry/instrumentation-ioredis'
const HOOK_SPECIFIER = 'import-in-the-middle/register-hooks.mjs'
/** What the counting preload prints when the process ends. */
const COUNT_MARK = 'HOOK_REQUIRES='

/**
 * Writes an application directory of its own whose `node_modules` holds a different copy of
 * `@opentelemetry/instrumentation`, one that carries a loader hook which registers nothing. A hook looked
 * up from this application's entry file lands on that copy, which no instrumentation subscribes to; one looked
 * up from the library lands on the copy the instrumentations use.
 */
function writeDecoyApplication(consumerDir) {
  const app = join(consumerDir, 'decoy-app')
  const instrumentation = join(app, 'node_modules', '@opentelemetry', 'instrumentation')
  const hooks = join(app, 'node_modules', 'import-in-the-middle')
  mkdirSync(instrumentation, { recursive: true })
  mkdirSync(hooks, { recursive: true })
  writeFileSync(
    join(instrumentation, 'package.json'),
    JSON.stringify({ name: '@opentelemetry/instrumentation', version: '0.0.0', main: 'index.js' })
  )
  writeFileSync(join(instrumentation, 'index.js'), 'module.exports = {}\n')
  writeFileSync(join(hooks, 'register-hooks.mjs'), 'export function register() {}\n')
  writeFileSync(join(app, 'app.mjs'), readFileSync(join(consumerDir, 'app.mjs')))
}

/** Writes the preloads these proofs use. */
function writeFixtures(consumerDir, packageName) {
  writeDecoyApplication(consumerDir)
  // A host that starts the SDK in code: the hook first, then the start, from its own preload. It flushes as
  // the process runs out of work, as the preload does, so the spans leave when there are any.
  writeFileSync(
    join(consumerDir, 'code-start-preload.mjs'),
    `const { registerEsmHook, startTelemetry } = await import('${packageName}')\nregisterEsmHook({ env: process.env })\nconst handle = await startTelemetry({ env: process.env })\nprocess.once('beforeExit', () => void handle.shutdown())\n`
  )
  // A host that only registers the hook, after the preload has already done so.
  writeFileSync(
    join(consumerDir, 'hook-only-preload.mjs'),
    `const { registerEsmHook } = await import('${packageName}')\nregisterEsmHook({ env: process.env })\n`
  )
  // A host that registers the hook twice from one place.
  writeFileSync(
    join(consumerDir, 'hook-twice-preload.mjs'),
    `const { registerEsmHook } = await import('${packageName}')\nregisterEsmHook({ env: process.env })\nregisterEsmHook({ env: process.env })\n`
  )
  // Counts how often the hook module is required, which is once for each registration the library
  // attempts. The count is taken at `createRequire`, because the module cache and the hook's own flag
  // would hide a second attempt from anything further down.
  writeFileSync(
    join(consumerDir, 'count-hook-requires.mjs'),
    `import Module, { syncBuiltinESMExports } from 'node:module'
let requires = 0
const createRequire = Module.createRequire
Module.createRequire = (...args) => {
  const load = createRequire(...args)
  return Object.assign((id) => {
    if (id === '${HOOK_SPECIFIER}') requires += 1
    return load(id)
  }, load)
}
syncBuiltinESMExports()
process.on('exit', () => console.log('${COUNT_MARK}' + requires))
`
  )
}

/**
 * Runs the proofs of the exported hook registration.
 *
 * @param {{ consumerDir: string, packageName: string, run: Function, failures: string[] }} options - The
 *   consumer, and the runner of the main proofs.
 * @returns {Promise<void>} Resolves when every proof ran; a failed one is pushed onto `failures`.
 */
export async function runEsmHookProofs({ consumerDir, packageName, run, failures }) {
  writeFixtures(consumerDir, packageName)
  const register = `${packageName}/register`

  const inCode = await run(['--import', './code-start-preload.mjs', 'app.mjs'])
  const before = failures.length
  if (inCode.code !== 0)
    failures.push(`registerEsmHook: exited ${inCode.code}: ${inCode.output.trim().slice(0, 300)}`)
  if (!inCode.body.includes(HTTP_SCOPE))
    failures.push(
      `registerEsmHook: a native-ESM app that starts the SDK in code exported no HTTP span: ${inCode.output.trim().slice(0, 400)}`
    )
  if (!inCode.body.includes(IOREDIS_SCOPE))
    failures.push(
      'registerEsmHook: a native-ESM app that starts the SDK in code exported no ioredis span'
    )
  if (inCode.output.includes('BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE'))
    failures.push('registerEsmHook: the hook was reported unavailable')
  if (failures.length === before)
    console.log(
      '  ✓ native-ESM app, SDK started in code after registerEsmHook(): HTTP and ioredis spans exported'
    )

  const decoy = await run(['--import', './code-start-preload.mjs', 'decoy-app/app.mjs'])
  if (!decoy.body.includes(HTTP_SCOPE))
    failures.push(
      `registerEsmHook: an application with its own, different @opentelemetry/instrumentation exported no HTTP span: ${decoy.output.trim().slice(0, 300)}`
    )
  else
    console.log(
      '  ✓ registerEsmHook() from an application holding another @opentelemetry/instrumentation copy: HTTP span exported'
    )

  const disabled = await run(['--import', './code-start-preload.mjs', 'app.mjs'], {
    OTEL_SDK_DISABLED: 'true'
  })
  if (
    disabled.body.includes(HTTP_SCOPE) ||
    disabled.output.includes('BYMAX_TELEMETRY_ESM_HOOK_UNAVAILABLE')
  )
    failures.push('registerEsmHook: with OTEL_SDK_DISABLED=true it exported a span or warned')
  else console.log('  ✓ registerEsmHook() with OTEL_SDK_DISABLED=true: no span, no warning')

  const requires = async (label, args) => {
    const result = await run(args)
    const count = Number(new RegExp(`${COUNT_MARK}(\\d+)`).exec(result.output)?.[1] ?? Number.NaN)
    if (count !== 1)
      failures.push(`registerEsmHook with ${label}: the hook was loaded ${count} time(s), not once`)
    else console.log(`  ✓ ${label}: the loader hook is registered once`)
  }
  await requires('the preload and then registerEsmHook()', [
    '--import',
    './count-hook-requires.mjs',
    '--import',
    register,
    '--import',
    './hook-only-preload.mjs',
    'app.mjs'
  ])
  await requires('registerEsmHook() called twice', [
    '--import',
    './count-hook-requires.mjs',
    '--import',
    './hook-twice-preload.mjs',
    'app.mjs'
  ])
}
