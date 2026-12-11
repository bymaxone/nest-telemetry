/**
 * @fileoverview Spec-header gate: every spec file under `src` and `test` opens with a block comment
 * that states what the file tests and which layer it belongs to.
 * @layer scripts
 *
 * A reader opens a spec without the source beside it, and the header is the one place that says what
 * the file covers and where it sits. The comment must come before the first statement, carry a layer
 * marker (`@layer sdk` or `Layer: sdk.`) from the fixed list below, and say something besides the
 * marker.
 *
 * Usage: node scripts/check-spec-headers.mjs [root]
 *   root  repository root to check (default: the package root)
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Directories whose spec files are checked, relative to the root. */
const SPEC_ROOTS = ['src', 'test']

/** Spec files: unit (`*.spec.ts`) and end-to-end (`*.e2e-spec.ts`). */
const SPEC_FILE = /\.(?:e2e-)?spec\.ts$/

/** Shortest text, outside the layer marker, that can still state a purpose. */
const MIN_PURPOSE_LENGTH = 20

/** A `Layer: x` sentence or an `@layer x` tag; the first word after it names the layer. */
const LAYER_MARKER = /(?:\bLayer:|@layer)\s+([A-Za-z0-9-]+)/i

/**
 * The layers a spec may declare: the three subpaths of the package, the end-to-end suite, the
 * repository-level specs that read the source tree instead of running it, and the specs that run a
 * script of the repository as a child process (`tests`, the layer the shared script templates use).
 */
export const LAYERS = ['sdk', 'register', 'nest', 'admin', 'e2e', 'repository', 'tests']

/**
 * Why `source` has no valid header, or `null` when it has one.
 *
 * @param {string} source The spec file's text.
 * @returns {string | null} The problem in one sentence, or `null`.
 */
export function headerProblem(source) {
  const text = source.trimStart() // trimStart also drops a byte-order mark
  const end = text.startsWith('/**') ? text.indexOf('*/') : -1
  if (end === -1) {
    return 'does not open with a /** */ block comment'
  }
  const body = text
    .slice(3, end)
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, ''))
    .join(' ')
  const marker = LAYER_MARKER.exec(body)
  if (marker === null) {
    return 'header has no layer marker (`@layer <layer>` or `Layer: <layer>.`)'
  }
  const layer = (marker[1] ?? '').toLowerCase()
  if (!LAYERS.includes(layer)) {
    return `header names the layer "${layer}", which is not one of ${LAYERS.join(', ')}`
  }
  const purpose = body
    .replace(LAYER_MARKER, '')
    .replace(/@fileoverview/gi, '')
    .trim()
  if (purpose.length < MIN_PURPOSE_LENGTH) {
    return 'header states a layer but not what the file tests'
  }
  return null
}

/**
 * Every spec file below `dir`, depth first; a directory that does not exist has none.
 *
 * @param {string} dir Directory to walk.
 * @returns {string[]} Absolute paths, sorted.
 */
function specFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        return entry.name === 'node_modules' ? [] : specFiles(path)
      }
      return SPEC_FILE.test(entry.name) ? [path] : []
    })
    .sort()
}

/**
 * Runs the gate and exits non-zero when any header is bad, or when there is no spec to check.
 *
 * @param {string | undefined} rootArg Repository root to check; the package root when omitted.
 */
function main(rootArg) {
  const root = rootArg ?? join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const files = SPEC_ROOTS.flatMap((dir) => specFiles(join(root, dir)))
  if (files.length === 0) {
    console.error('No spec file found: the gate would pass on nothing.')
    process.exit(1)
  }
  const failures = files
    .map((file) => [relative(root, file), headerProblem(readFileSync(file, 'utf8'))])
    .filter(([, problem]) => problem !== null)
  if (failures.length > 0) {
    for (const [file, problem] of failures) {
      console.error(`${file}: ${problem}`)
    }
    console.error(`\n${failures.length} spec file(s) without a purpose and layer header.`)
    process.exit(1)
  }
  console.log(`Every spec file (${files.length}) opens with a purpose and layer header.`)
}

/**
 * Whether Node was started on this file. Both sides are resolved to real paths: a symlinked
 * spelling that compared unequal would skip the run and still exit 0.
 */
function isEntryPoint() {
  const entry = process.argv[1]
  return (
    entry !== undefined &&
    existsSync(entry) &&
    realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  )
}

if (isEntryPoint()) {
  main(process.argv[2])
}
