/**
 * @fileoverview Reads the source files and fails on any read of the global binding of a guarded built-in that runs
 * after the library loaded: a call (`Number(x)`), a construction (`new Set(list)`), a static (`Object.keys(o)`), a
 * constant (`Number.NaN`) or the binding itself, by its name or through `globalThis`. The guard compares those
 * bindings when it runs, and a binding that is an accessor can answer the real object then and another one later,
 * so the code that runs after the check uses what primordials read when the library loaded. A read at module load
 * is allowed wherever it is, by its place in the file and not by the file: it runs before any host code can replace
 * a binding.
 * @layer repository
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import ts from 'typescript'

type Exemption = { file: string; scope: string; text: string; reason: string }

/** The global bindings the guard reads: the first name of each row of its table, once the guard loaded. */
let GUARDED_GLOBALS: ReadonlySet<string>

beforeAll(async () => {
  const { GUARDED_BUILTINS } = await import('./sdk/prototype-guard')
  GUARDED_GLOBALS = new Set(
    GUARDED_BUILTINS.map(([expression]) => /^\w+/.exec(expression)?.[0] ?? expression)
  )
})

/** The function whose reads are the check itself: it reads the bindings when it runs, by design. */
const CHECK = { file: 'sdk/prototype-guard.ts', scope: 'readBuiltins' }

/**
 * The reads that run after the load and are allowed, each with the reason. Only `Promise` statics that decide
 * nothing: the guard compares no member of `Promise` but its species, as SECURITY.md says under "Threat
 * model: same-process code".
 */
const EXEMPT: readonly Exemption[] = [
  {
    file: 'nest/telemetry-shutdown.hook.ts',
    scope: 'absorbRejection',
    text: 'Promise.resolve',
    reason:
      'Only attaches the fallback to what an application logger returned; the guard compares no member of Promise (SECURITY.md, Threat model).'
  },
  {
    file: 'register/boot.ts',
    scope: '<anonymous>',
    text: 'Promise.allSettled',
    reason:
      'Only keeps the flush on exit from becoming an unhandled rejection; the guard compares no member of Promise (SECURITY.md, Threat model).'
  }
]

/**
 * Every source file under `src`, tests excepted, relative to it.
 *
 * @param dir - A directory under `src`, relative to it.
 * @returns The paths of the source files.
 */
function sourceFiles(dir = ''): string[] {
  return readdirSync(join(__dirname, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir === '' ? entry.name : `${dir}/${entry.name}`
    if (entry.isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') && !path.endsWith('.d.ts')
      ? [path]
      : []
  })
}

/** Whether an identifier is a name and not a read: a member, a key, a declaration, an import or a type. */
function isNotARead(node: ts.Identifier): boolean {
  const parent = node.parent
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  )
    return true
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent))
    return true
  for (let at: ts.Node = parent; !ts.isSourceFile(at); at = at.parent) {
    if (ts.isTypeNode(at) || ts.isTypeAliasDeclaration(at) || ts.isInterfaceDeclaration(at))
      return true
    if (ts.isExpressionWithTypeArguments(at) && ts.isHeritageClause(at.parent))
      return at.parent.token === ts.SyntaxKind.ImplementsKeyword
  }
  return false
}

/**
 * The function a read runs in, or `undefined` when it runs at module load: outside every function, method,
 * accessor and instance field. A static field or block runs when its class is defined, which is at load here.
 */
function scopeOf(node: ts.Node): string | undefined {
  for (let at = node.parent; !ts.isSourceFile(at); at = at.parent) {
    if (ts.isFunctionLike(at)) {
      const name = (at as ts.SignatureDeclaration).name
      return name !== undefined && ts.isIdentifier(name) ? name.text : '<anonymous>'
    }
    if (
      ts.isPropertyDeclaration(at) &&
      !(at.modifiers ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
    )
      return '<field>'
  }
  return undefined
}

/** The text of a read with the member it reaches, if any: `Object.keys`, `Number`, `new Set`. */
function textOf(node: ts.Node, name: string): string {
  const parent = node.parent
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
    return `${name}.${parent.name.text}`
  if (ts.isNewExpression(parent) && parent.expression === node) return `new ${name}`
  return name
}

/**
 * The reads of a guarded global binding in one source that run after the load, as `scope|text` with the line.
 *
 * @param path - The name the source is reported under.
 * @param source - The text of the source.
 * @returns One entry per read, as `path:line scope|text`.
 */
function lateReads(path: string, source: string): string[] {
  const found: string[] = []
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const record = (node: ts.Node, name: string): void => {
    const scope = scopeOf(node)
    if (scope === undefined) return
    const { line } = file.getLineAndCharacterOfPosition(node.getStart())
    found.push(`${path}:${line + 1} ${scope}|${textOf(node, name)}`)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && GUARDED_GLOBALS.has(node.text) && !isNotARead(node))
      record(node, node.text)
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'globalThis' &&
      GUARDED_GLOBALS.has(node.name.text)
    )
      record(node, node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

/** Whether a read is the check's own or a listed exemption. */
function allowed(read: string): boolean {
  const [where, what] = read.split(' ') as [string, string]
  const file = where.slice(0, where.lastIndexOf(':'))
  const [scope, text] = what.split('|') as [string, string]
  if (file === CHECK.file && scope === CHECK.scope) return true
  return EXEMPT.some((entry) => entry.file === file && entry.scope === scope && entry.text === text)
}

/** Every late read in the sources. */
function scanned(): string[] {
  return sourceFiles().flatMap((path) =>
    lateReads(path, readFileSync(join(__dirname, path), 'utf8'))
  )
}

describe('the global bindings of the guarded built-ins in the sources', () => {
  it('reads none of them after the load, except in the check and the listed exemptions', () => {
    // Scenario: a call, a construction, a static or a constant read through a guarded global binding inside a
    // function runs after the check; a binding that changed since would stand in for the built-in there. Each
    // is read from primordials instead, and this lists any that is not.
    expect(scanned().filter((read) => !allowed(read))).toEqual([])
  })

  it('finds every listed exemption and the check, so none outlives the read it allows', () => {
    // Scenario: an exemption whose read is gone would allow the next read with the same text in that function
    // without anyone deciding it; each one must still match a read, and the check must still read the bindings.
    const reads = scanned()
    const unmatched = EXEMPT.filter(
      (entry) =>
        !reads.some(
          (read) =>
            read.endsWith(` ${entry.scope}|${entry.text}`) && read.startsWith(`${entry.file}:`)
        )
    ).map((entry) => `${entry.file} ${entry.text}`)
    expect(unmatched).toEqual([])
    expect(
      reads.some((read) => read.startsWith(`${CHECK.file}:`) && read.includes(` ${CHECK.scope}|`))
    ).toBe(true)
    for (const entry of EXEMPT) expect(entry.reason.length).toBeGreaterThan(40)
  })

  it('sees each kind of read inside a function and none at module load', () => {
    // Scenario: the rule is only as good as what it sees; a call, a construction, a static, a constant, a
    // value, a read through globalThis, an instance field and an arrow are each reported, while the same reads at
    // the top of a module, in a static field, as a type, a key, a member name or a declaration are not.
    const source = [
      'const atLoad = Object.create(null)',
      'const list = new Set([1])',
      'class Holder { static kept = Number.NaN; field = Number.NaN; typed: Array<number> = [] }',
      'function late(o: { Object: number }) {',
      '  Object.keys(o)',
      '  new RegExp("x")',
      '  Number("1")',
      '  const nan = Number.NaN',
      '  const ctor = Map',
      '  globalThis.Reflect',
      '  return o.Object',
      '}',
      'const arrow = (value: unknown): value is string[] => Array.isArray(value)',
      'export { atLoad, list, Holder, late, arrow }'
    ].join('\n')
    expect(lateReads('probe.ts', source)).toEqual([
      'probe.ts:3 <field>|Number.NaN',
      'probe.ts:5 late|Object.keys',
      'probe.ts:6 late|new RegExp',
      'probe.ts:7 late|Number',
      'probe.ts:8 late|Number.NaN',
      'probe.ts:9 late|Map',
      'probe.ts:10 late|Reflect',
      'probe.ts:13 <anonymous>|Array.isArray'
    ])
  })
})
