/**
 * @fileoverview Pins the gate that keeps the core package out of every entry but the listed one.
 * @layer scripts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'

import { CORE_ENTRIES, coreImportFailures } from './core-free-entries.mjs'

const made = []

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A `dist/` holding the listed entry, which imports the core package, and the given files. */
function dist(files) {
  const dir = mkdtempSync(join(tmpdir(), 'core-free-'))
  made.push(dir)
  const all = {
    'observability/index.mjs': "import { x } from '@bymax-one/nest-core/metrics'\n",
    ...files
  }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

// The list names exactly the one entry that reads the core package.
test('allows the observability entry alone', () => {
  assert.deepEqual(CORE_ENTRIES, ['observability'])
  assert.deepEqual(coreImportFailures(dist({ 'nest/index.mjs': 'export {}\n' })), [])
})

// Each way a built file can depend on the package is seen, in code and in declarations.
for (const [what, path, text] of [
  ['a static import', 'nest/index.mjs', "import { a } from '@bymax-one/nest-core'\n"],
  ['a dynamic import', 'sdk/index.mjs', "await import('@bymax-one/nest-core/capabilities')\n"],
  ['a require', 'register/index.mjs', 'require("@bymax-one/nest-core")\n'],
  ['a type import', 'admin/index.d.ts', "import type { A } from '@bymax-one/nest-core';\n"],
  ['a type reference', 'nest/index.d.ts', '/// <reference types="@bymax-one/nest-core" />\n'],
  ['a new entry', 'other/index.mjs', "export * from '@bymax-one/nest-core'\n"],
  ['a shared chunk', 'chunk-abc.d.ts', "export { A } from '@bymax-one/nest-core';\n"],
  ['a comment', 'nest/index.d.ts', '/** Collected by `@bymax-one/nest-core`. */\n']
]) {
  test(`refuses ${what} outside the list`, () => {
    assert.deepEqual(coreImportFailures(dist({ [path]: text })), [
      `dist/${path} names @bymax-one/nest-core`
    ])
  })
}

// The gate that sees no import where one must be says so, and does not pass by matching nothing.
test('fails when the listed entry no longer imports the package', () => {
  assert.deepEqual(coreImportFailures(dist({ 'observability/index.mjs': 'export {}\n' })), [
    'dist/observability is listed as naming @bymax-one/nest-core and does not'
  ])
})
