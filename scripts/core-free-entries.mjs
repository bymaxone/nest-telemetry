/**
 * @fileoverview Gate on the built package: only the entries listed here may import
 * `@bymax-one/nest-core`, in their code or their declarations. The core package is an optional
 * peer, so an application without it must load every other entry, and a new entry that imports it
 * fails until it is added to the list.
 * @layer scripts
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** The directories under `dist/` that may import the core package. The list is closed. */
export const CORE_ENTRIES = ['observability']

/** Any mention counts, a comment included, so no way of writing a reference is missed. */
const CORE_NAME = 'nest-core'

/**
 * Finds what breaks the rule in the built files of a package.
 *
 * @param {string} distDir - The `dist/` directory of the built or unpacked package.
 * @returns {string[]} One line per failure; none when only the listed entries name the core
 * package, and each of them does.
 */
export function coreImportFailures(distDir) {
  const importing = readdirSync(distDir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => readFileSync(path, 'utf8').includes(CORE_NAME))
    .map((path) => relative(distDir, path).split(sep))
  const outside = importing
    .filter((parts) => !CORE_ENTRIES.includes(parts[0]))
    .map((parts) => `dist/${parts.join('/')} names @bymax-one/nest-core`)
  // A listed entry with no mention means the list no longer describes the package.
  const unused = CORE_ENTRIES.filter((entry) => !importing.some((parts) => parts[0] === entry)).map(
    (entry) => `dist/${entry} is listed as naming @bymax-one/nest-core and does not`
  )
  return [...outside, ...unused]
}
