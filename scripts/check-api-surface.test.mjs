/**
 * @fileoverview Tests for how the public-declaration gate is started: it runs as a command, by any
 * spelling of its path, and stays silent when another module only imports it.
 * @layer scripts
 *
 * A skipped run exits 0, so a spelling that does not run the script passes the gate.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-api-surface.mjs')
const root = mkdtempSync(join(tmpdir(), 'api-surface-test-'))

after(() => rmSync(root, { recursive: true, force: true }))

describe('the public-declaration gate as a command', () => {
  it('runs when its path goes through a symlink', () => {
    // Scenario: reached through a linked directory, in a directory with no package.json.
    symlinkSync(dirname(SCRIPT), join(root, 'linked'), 'dir')
    const script = join(root, 'linked', 'check-api-surface.mjs')
    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /ENOENT.*package\.json/)
  })

  it('does not run when it is only imported', () => {
    // Scenario: another module imports the script where running it would fail.
    const importer = `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)})`
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', importer, 'no-such-file'],
      { cwd: root, encoding: 'utf8' }
    )
    assert.equal(result.status, 0)
    assert.equal(result.stdout + result.stderr, '')
  })
})
