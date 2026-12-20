#!/usr/bin/env node
/**
 * Dogfood smoke test — validates the published package shape before tagging.
 *
 * What this script validates:
 *   1. Build artifacts exist for every subpath (ES module and .d.ts)
 *   2. ESM import resolves all expected named exports
 *   3. `require` loads the same names, and refuses `./register`, which uses top-level await
 *   4. Tarball contents (the listing of `PACKAGE_TARBALL`, or `npm pack --dry-run` without it)
 *      contain only dist/ + meta files
 *   5. Scaffolds a minimal consumer in an OS temp dir (os.tmpdir()), installs
 *      via file: link (to the tarball, when `PACKAGE_TARBALL` is set), and verifies the
 *      package resolves from the consumer side through its published `exports` map
 *
 * Exit codes:
 *   0 — all assertions pass
 *   1 — one or more assertions failed (details printed to stderr)
 *   2 — build artifacts missing (run `pnpm build` first)
 *
 * Usage:
 *   pnpm build && node scripts/dogfood-smoke-test.mjs
 *   PACKAGE_TARBALL=/path/to/package.tgz node scripts/dogfood-smoke-test.mjs
 */

import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync, execSync, spawnSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// `PACKAGE_TARBALL` names the tarball a release gate has already packed: the package is inspected
// from that file and installed by the consumer from it, not read from the working tree. Without it
// the script inspects `dist/` and packs a dry run, for a run on a developer machine.
const TARBALL = process.env['PACKAGE_TARBALL'] ?? ''
let packageRoot = ROOT
if (TARBALL !== '') {
  // Inside the repository, so Node resolves the peer dependencies from its `node_modules`. It is
  // removed when the process exits, whatever the exit code.
  const extracted = mkdtempSync(join(ROOT, '.dogfood-package-'))
  process.on('exit', () => rmSync(extracted, { recursive: true, force: true }))
  execFileSync('tar', ['-xzf', TARBALL, '-C', extracted, '--strip-components=1'])
  packageRoot = extracted
}
// Created lazily inside section 6 (not at module load) so the earlier
// build-artifact check can `process.exit(2)` without leaking a temp dir.
let consumerDir

// Every published subpath and the names it must export; each list is the public API of
// its entry point.
const EXPECTED_EXPORTS = {
  sdk: [
    'startTelemetry',
    'shutdownTelemetry',
    'ignorePaths',
    'registerEsmHook',
    'DEFAULT_REDACTED_QUERY_PARAMS'
  ],
  register: [],
  nest: [
    'TelemetryModule',
    'TelemetryShutdownHook',
    'TELEMETRY_LOGGER',
    'TELEMETRY_FLUSH_FAILED_KEY'
  ],
  observability: ['TelemetryMetrics', 'SPAN_EXPORT_FAILURES_METRIC']
}
const SUBPATHS = Object.keys(EXPECTED_EXPORTS)

// Importing `./register` runs the preload, which starts the SDK unless the standard switch says
// otherwise; this script checks the shape of the package, not tracing.
process.env.OTEL_SDK_DISABLED = 'true'

// The preload awaits its start at the top level, so `require` cannot load it: `node --import` does.
const ASYNC_MODULES = ['register']

const EXPECTED_DIST_FILES = SUBPATHS.flatMap((sub) =>
  ['mjs', 'd.ts'].map((ext) => `dist/${sub}/index.${ext}`)
)

const ALLOWED_TARBALL_PATHS = ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'dist/']

let failures = 0

function fail(msg) {
  console.error(`  FAIL: ${msg}`)
  failures++
}

function pass(msg) {
  console.log(`  PASS: ${msg}`)
}

function section(title) {
  console.log(`\n── ${title}`)
}

// ── 1. Build artifact presence ──────────────────────────────────────────────

section('1. Build artifacts')
for (const f of EXPECTED_DIST_FILES) {
  const abs = resolve(packageRoot, f)
  if (!existsSync(abs)) {
    console.error(`Missing build artifact: ${f} — run \`pnpm build\` first.`)
    process.exit(2)
  }
  pass(f)
}

// ── 2. ESM named exports ────────────────────────────────────────────────────

section('2. ESM named exports')
for (const [sub, names] of Object.entries(EXPECTED_EXPORTS)) {
  const esm = await import(resolve(packageRoot, `dist/${sub}/index.mjs`))
  for (const name of names) {
    if (name in esm) {
      pass(`${sub}: export ${name}`)
    } else {
      fail(`${sub}: missing export ${name}`)
    }
  }
}

// ── 3. require of the ES modules ────────────────────────────────────────────

section('3. require of the ES modules')
const { createRequire } = await import('node:module')
const req = createRequire(import.meta.url)
for (const [sub, names] of Object.entries(EXPECTED_EXPORTS)) {
  const entry = resolve(packageRoot, `dist/${sub}/index.mjs`)
  if (ASYNC_MODULES.includes(sub)) {
    try {
      req(entry)
      fail(`${sub}: require loaded it, but a module with top-level await must refuse`)
    } catch (error) {
      if (error.code === 'ERR_REQUIRE_ASYNC_MODULE') pass(`${sub}: require is refused`)
      else fail(`${sub}: require failed with something else: ${String(error.message)}`)
    }
    continue
  }
  const required = req(entry)
  for (const name of names) {
    if (name in required) {
      pass(`${sub}: required export ${name}`)
    } else {
      fail(`${sub}: missing required export ${name}`)
    }
  }
}

// ── 5. Tarball contents ──────────────────────────────────────────────────────

section(TARBALL === '' ? '5. Tarball contents (npm pack --dry-run)' : '5. Tarball contents')
try {
  let contentLines
  if (TARBALL !== '') {
    // The member names of the file that is published, without the `package/` prefix npm adds.
    contentLines = execFileSync('tar', ['-tzf', TARBALL], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.replace(/^package\//, '').trim())
      .filter((line) => line !== '' && line !== 'package')
  } else {
    const packOut = execSync('npm pack --dry-run 2>&1', { cwd: ROOT, encoding: 'utf8' })
    // extract the paths listed under "Tarball Contents"
    // Lines with file sizes look like: "npm notice  2.4kB  CHANGELOG.md"
    // Match B, kB, KB, MB etc. Exclude metadata lines (shasum, integrity, total-files).
    const SIZE_RE = /\s+[\d.]+\s*(?:[Mm][Bb]|[Kk][Bb]?|[Bb])\s+\S+/
    const SIZE_STRIP_RE = /.*npm notice\s+[\d.]+\s*(?:[Mm][Bb]|[Kk][Bb]?|[Bb])\s+/
    contentLines = packOut
      .split('\n')
      .filter((l) => l.includes('npm notice') && SIZE_RE.test(l))
      .map((l) => l.replace(SIZE_STRIP_RE, '').trim())
      .filter((l) => Boolean(l) && !l.startsWith('npm notice') && !/^sha\d+:/i.test(l))
  }

  const unexpectedFiles = contentLines.filter(
    (f) => !ALLOWED_TARBALL_PATHS.some((prefix) => f === prefix || f.startsWith(prefix))
  )
  if (unexpectedFiles.length === 0) {
    pass(`Tarball contains only dist/ + meta files (${contentLines.length} entries)`)
  } else {
    for (const f of unexpectedFiles) {
      fail(`Unexpected file in tarball: ${f}`)
    }
  }
  // No cleanup needed: `npm pack --dry-run` never writes a .tgz to disk.
} catch (err) {
  fail(`Listing the tarball contents failed: ${String(err.message)}`)
}

// ── 6. Consumer file: link smoke ─────────────────────────────────────────────

section('6. Consumer file: link smoke (minimal resolution check)')
try {
  // Scaffold a minimal consumer in a unique, unpredictable temp dir (mkdtemp
  // appends random chars) — avoids the symlink/race hazards of a fixed /tmp
  // path. Created here, not at module load, so early exits leak nothing.
  consumerDir = mkdtempSync(join(tmpdir(), 'dogfood-consumer-'))
  const consumerPkgJson = {
    name: 'dogfood-consumer',
    version: '0.0.1',
    type: 'module',
    dependencies: {
      '@bymax-one/nest-telemetry': `file:${TARBALL === '' ? ROOT : TARBALL}`,
      // The peers `./nest` imports at load time; the consumer installs them as a Nest application would.
      '@nestjs/common': '^12.6.0',
      '@nestjs/core': '^12.6.0',
      // The two optional peers `./observability` imports at load time.
      '@bymax-one/nest-core': '^1.8.2',
      '@prometheus-io/client': '^0.16.1',
      'reflect-metadata': '^0.2.0',
      rxjs: '^7.8.0'
    }
  }
  writeFileSync(resolve(consumerDir, 'package.json'), JSON.stringify(consumerPkgJson, null, 2))

  // Install via pnpm (resolves the file: link)
  // `--ignore-scripts`: no install script of the package or of anything it pulls in runs here.
  const installResult = spawnSync('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], {
    cwd: consumerDir,
    encoding: 'utf8',
    timeout: 60_000
  })
  if (installResult.status !== 0) {
    fail(`pnpm install in consumer failed: ${installResult.stderr}`)
  } else {
    pass('pnpm install with file: link succeeded')

    // Verify every subpath resolves from the consumer's node_modules
    for (const sub of SUBPATHS) {
      const consumerPath = resolve(
        consumerDir,
        `node_modules/@bymax-one/nest-telemetry/dist/${sub}/index.mjs`
      )
      if (existsSync(consumerPath)) {
        pass(`${sub} subpath resolves from consumer node_modules`)
      } else {
        fail(`${sub} subpath missing from consumer node_modules`)
      }
    }

    // Import by PACKAGE SPECIFIER from the consumer's cwd (not an absolute
    // path) so this exercises the published `exports` map exactly as a real
    // consumer's import would resolve it.
    const expected = Object.entries(EXPECTED_EXPORTS).map(([sub, names]) => ({
      specifier: sub === 'sdk' ? '@bymax-one/nest-telemetry' : `@bymax-one/nest-telemetry/${sub}`,
      names
    }))
    const specifierProbe =
      `Promise.all(${JSON.stringify(expected)}.map(async ({ specifier, names }) => {` +
      ' const loaded = await import(specifier);' +
      ' return names.every((name) => name in loaded) })).then((all) => {' +
      ' if (!all.every(Boolean)) process.exit(3) })' +
      '.catch((e) => { console.error(e); process.exit(5) })'
    const importResult = spawnSync('node', ['--input-type=module', '-e', specifierProbe], {
      cwd: consumerDir,
      encoding: 'utf8',
      timeout: 30_000
    })
    if (importResult.status === 0) {
      pass('package specifiers resolve via exports map from consumer cwd')
    } else {
      fail(
        `Consumer-side specifier import failed (code ${importResult.status}): ${importResult.stderr}`
      )
    }

    // The same specifiers through `require`, which the `default` condition serves.
    const requireProbe =
      `for (const { specifier, names } of ${JSON.stringify(expected)}) {` +
      ' try { const loaded = require(specifier);' +
      " if (specifier.endsWith('/register') || !names.every((name) => name in loaded)) process.exit(3) }" +
      " catch (e) { if (!specifier.endsWith('/register') || e.code !== 'ERR_REQUIRE_ASYNC_MODULE')" +
      ' { console.error(e); process.exit(5) } } }'
    const requireResult = spawnSync('node', ['--input-type=commonjs', '-e', requireProbe], {
      cwd: consumerDir,
      encoding: 'utf8',
      timeout: 30_000
    })
    if (requireResult.status === 0) {
      pass('package specifiers load through require, and ./register refuses it')
    } else {
      fail(
        `Consumer-side specifier require failed (code ${requireResult.status}): ${requireResult.stderr}`
      )
    }
  }
} catch (err) {
  fail(`Consumer scaffolding failed: ${String(err.message)}`)
} finally {
  // Cleanup (only if the temp dir was actually created)
  if (consumerDir) {
    try {
      rmSync(consumerDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

// ── Result ───────────────────────────────────────────────────────────────────

console.log('')
if (failures === 0) {
  console.log('✓ All dogfood smoke assertions passed.')
  process.exit(0)
} else {
  console.error(`✗ ${failures} assertion(s) failed.`)
  process.exit(1)
}
