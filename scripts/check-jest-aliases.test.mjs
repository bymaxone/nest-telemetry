/**
 * @fileoverview Tests that every Jest config at the root maps the package's import specifiers to the
 * same source files as `jest.config.ts`, so a spec resolves them alike under each of them.
 * @layer scripts
 */

import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE = 'jest.config.ts'
const configs = readdirSync(ROOT).filter((name) => /^jest\..*config\.ts$/.test(name))

/** The `moduleNameMapper` of one config, each target resolved against the config's `rootDir`. */
async function aliases(name) {
  const { default: config } = await import(pathToFileURL(join(ROOT, name)).href)
  const root = resolve(ROOT, config.rootDir ?? '.')
  return Object.fromEntries(
    Object.entries(config.moduleNameMapper ?? {}).map(([specifier, target]) => [
      specifier,
      target.replace('<rootDir>', root)
    ])
  )
}

describe('the module aliases of the Jest configs', () => {
  // Scenario: the comparison below is worth nothing over an empty mapping or a single config.
  it('has a mapping to compare and configs to compare it with', async () => {
    assert.ok(configs.includes(BASE))
    assert.ok(configs.length > 1)
    assert.ok(Object.keys(await aliases(BASE)).length > 0)
  })

  for (const name of configs.filter((config) => config !== BASE)) {
    // Scenario: an alias added to, removed from or repointed in one config and not the others.
    it(`${name} maps what ${BASE} maps`, async () => {
      assert.deepEqual(await aliases(name), await aliases(BASE))
    })
  }
})
