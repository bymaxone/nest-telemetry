/**
 * @fileoverview Tests for the admin read-only gate: it must exit non-zero and say why for every way
 * a write could reach the `./admin` subpath, and pass the code that is read-only.
 * @layer scripts
 *
 * A gate that never fails proves nothing, so each case runs the real command over a throwaway tree
 * of source files and reads its exit status and its output.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-admin-readonly.mjs')
const roots = []

const PATHS = "export const SEARCH_PATH = '/api/search'\nexport const READY_PATH = '/ready'\n"

/** A wrapper that is read-only; each case replaces one part of it. */
function wrapper({
  arrow = '(url, init) => globalFetch(url, init)',
  init = "{ headers, signal, redirect: 'error' }",
  extra = ''
} = {}) {
  return `
import { globalFetch } from './primordials'
export class StoreClient {
  constructor(private readonly options: Opts) {}
  async getJson(path: string) {
    return this.getText(path)
  }
  async getText(path: string) {
    const { storeUrl } = this.options
    const send = this.options.fetch ?? (${arrow})
    const headers: Record<string, string> = { Accept: 'application/json' }
    const signal = AbortSignal.timeout(1)
    const url = \`\${storeUrl}\${path}\`
    ${extra}
    return send(url, ${init})
  }
}
`
}

const SERVICE =
  "import { SEARCH_PATH } from './store-paths'\nexport const read = (c: C) => c.getJson(SEARCH_PATH)\n"

/**
 * Runs the gate over a temporary tree.
 *
 * @param files - Relative path to file text.
 * @returns The command's exit status and combined output.
 */
function run(files) {
  const root = mkdtempSync(join(tmpdir(), 'admin-readonly-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const result = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

const CAPTURE = 'export const globalFetch = fetch\n'

const tree = (overrides = {}) => ({
  'primordials.ts': CAPTURE,
  'store-paths.ts': PATHS,
  'store-client.ts': wrapper(),
  'service.ts': SERVICE,
  ...overrides
})

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('admin read-only gate', () => {
  // Scenario: the shape the real wrapper has.
  // Rule: it passes, and the gate reports how many files it read.
  it('passes the read-only wrapper', () => {
    const result = run(tree())
    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /passed \(4 files checked\)/)
  })

  // Scenario: the real source tree of the package.
  // Rule: the default directory passes.
  it('passes the real src/admin', () => {
    const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  })

  // Scenario: the six ways a write could be hidden, each one a fixture written to fail first.
  // Rule: each exits non-zero and the output names the file and the reason.
  for (const [label, files, reason] of [
    [
      'a quoted method key in the init',
      tree({ 'store-client.ts': wrapper({ init: "{ headers, signal, 'method': 'POST' }" }) }),
      /method|headers and signal/
    ],
    [
      'a computed fetch name',
      tree({ 'extra.ts': "export const f = (n: string) => globalThis[n]('http://x')\n" }),
      /computed name/
    ],
    [
      'an init.method assigned later',
      tree({
        'store-client.ts': wrapper({
          init: 'init',
          extra: "const init = { headers, signal }\n    init.method = 'POST'"
        })
      }),
      /method|object literal/
    ],
    [
      'process.getBuiltinModule',
      tree({ 'extra.ts': "export const h = process.getBuiltinModule('node:http')\n" }),
      /getBuiltinModule/
    ],
    [
      'a spread init',
      tree({
        'store-client.ts': wrapper({
          init: '{ ...extra, headers, signal }',
          extra: 'const extra = {}'
        })
      }),
      /headers and signal/
    ],
    [
      'a bare fetch call in the wrapper arrow',
      tree({ 'store-client.ts': wrapper({ arrow: '(url, init) => fetch(url, init)' }) }),
      /calls fetch/
    ],
    [
      'a second capture of fetch',
      tree({ 'extra.ts': 'export const globalFetch = fetch\n' }),
      /references fetch/
    ],
    [
      'a capture that is not the bare fetch',
      tree({ 'primordials.ts': 'export const globalFetch = other\n' }),
      /references globalFetch/
    ],
    [
      'a capture declared with let',
      tree({ 'primordials.ts': 'export let globalFetch = fetch\n' }),
      /references fetch/
    ],
    [
      'an alias of the captured fetch',
      tree({
        'extra.ts': "import { globalFetch } from './primordials'\nexport const g = globalFetch\n"
      }),
      /references globalFetch/
    ],
    [
      'a call of the captured fetch outside the wrapper',
      tree({
        'extra.ts':
          "import { globalFetch } from './primordials'\nexport const g = () => globalFetch('http://x')\n"
      }),
      /calls globalFetch outside/
    ],
    [
      'a renamed import of the captured fetch',
      tree({ 'extra.ts': "import { globalFetch as f } from './primordials'\nexport { f }\n" }),
      /references globalFetch/
    ],
    [
      'an import of the captured fetch from elsewhere',
      tree({ 'store-client.ts': wrapper().replace("'./primordials'", "'./elsewhere'") }),
      /references globalFetch/
    ],
    [
      'an alias of fetch',
      tree({ 'extra.ts': "const f = fetch\nexport const g = () => f('http://x')\n" }),
      /references fetch/
    ]
  ]) {
    it(`fails ${label}`, () => {
      const result = run(files)
      assert.notEqual(result.status, 0, result.output)
      assert.match(result.output, /\.ts:\d+/)
      assert.match(result.output, reason)
    })
  }

  // Scenario: other routes to a socket or to a changed request.
  // Rule: each fails.
  for (const [label, extra] of [
    ['an http import', "import http from 'node:http'\nexport const a = http\n"],
    ['an https import', "import { request } from 'https'\nexport const a = request\n"],
    ['a net import', "import net from 'node:net'\nexport const a = net\n"],
    ['an undici import', "export { fetch as f } from 'undici'\n"],
    ['a dynamic import of http', "export const a = () => import('node:http')\n"],
    ['a require of a computed module', 'declare const m: string\nexport const a = require(m)\n'],
    ['globalThis.fetch', "export const a = () => globalThis.fetch('http://x')\n"],
    ["globalThis['fetch']", "export const a = () => globalThis['fetch']('http://x')\n"],
    ['fetch.call', "export const a = () => fetch.call(undefined, 'http://x')\n"],
    ['a destructured fetch', 'const { fetch: f } = globalThis\nexport const a = f\n'],
    ['an aliased globalThis', "const g = globalThis\nexport const a = () => g['x' + 'y']\n"],
    ['an XMLHttpRequest', 'export const a = new XMLHttpRequest()\n'],
    ['a WebSocket', "export const a = new WebSocket('ws://x')\n"],
    ['a body key', "export const a = { body: 'x' }\n"],
    ['a body assignment', "export const a = (r: { body?: string }) => { r.body = 'x' }\n"],
    ['a redirect key', "export const a = { redirect: 'follow' }\n"],
    ['eval', "export const a = () => eval('1')\n"],
    ['Reflect.apply', 'export const a = () => Reflect.apply(Math.max, undefined, [1])\n'],
    [
      'a Reflect.get with a computed key',
      'export const a = (k: string) => Reflect.get(globalThis, k)\n'
    ]
  ]) {
    it(`fails ${label}`, () => {
      const result = run(tree({ 'extra.ts': extra }))
      assert.notEqual(result.status, 0, result.output)
    })
  }

  // Scenario: the wrapper changed beyond what the allowlist says.
  // Rule: each change fails.
  for (const [label, files] of [
    [
      'an arrow that does not pass its parameters through',
      tree({ 'store-client.ts': wrapper({ arrow: "(url, init) => fetch('http://other', init)" }) })
    ],
    [
      'a header written other than Accept or Authorization',
      tree({
        'store-client.ts': wrapper({ extra: "headers['X-Http-Method-Override'] = 'DELETE'" })
      })
    ],
    [
      'a url that is not built from storeUrl and path',
      tree({ 'store-client.ts': wrapper().replace('`${storeUrl}${path}`', "'http://other'") })
    ],
    [
      'a second send',
      tree({
        'store-client.ts': wrapper({
          extra: "await send(url, { headers, signal, redirect: 'error' })"
        })
      })
    ],
    [
      'a send that does not refuse redirects',
      tree({ 'store-client.ts': wrapper({ init: '{ headers, signal }' }) })
    ],
    [
      'a send that follows redirects',
      tree({ 'store-client.ts': wrapper({ init: "{ headers, signal, redirect: 'follow' }" }) })
    ],
    [
      'a redirect policy read from a variable',
      tree({ 'store-client.ts': wrapper({ init: '{ headers, signal, redirect }' }) })
    ],
    [
      'a path that is not a constant',
      tree({ 'service.ts': 'export const read = (c: C, p: string) => c.getJson(p)\n' })
    ],
    [
      'a path built from a string literal',
      tree({ 'service.ts': "export const read = (c: C) => c.getJson('/api/search')\n" })
    ],
    [
      'a reference to getJson without a call',
      tree({ 'service.ts': 'export const read = (c: C) => c.getJson\n' })
    ],
    [
      'a store-paths statement that is not a constant literal',
      tree({ 'store-paths.ts': 'export const SEARCH_PATH = `/a${1}`\n' })
    ]
  ]) {
    it(`fails ${label}`, () => {
      const result = run(files)
      assert.notEqual(result.status, 0, result.output)
    })
  }

  // Scenario: a spec file may name anything.
  // Rule: it is not read.
  it('does not read spec files', () => {
    const result = run(
      tree({ 'extra.spec.ts': "import http from 'node:http'\nexport const a = http\n" })
    )
    assert.equal(result.status, 0, result.output)
  })
})
