/**
 * @fileoverview Reads the source files and fails on any read of a global binding that runs after the library
 * loaded: a call (`Number(x)`, `setTimeout(f)`), a construction (`new Set(list)`), a static (`Object.keys(o)`), a
 * constant (`Number.NaN`) or the binding itself, `globalThis` included. Any of them can be assigned over by code
 * that runs later, and a binding that is an accessor can answer the real object when the guard compares it and
 * another one afterwards, so the code that runs after the load uses what primordials read when the library loaded.
 * A read at module load is allowed wherever it is, by its place in the file and not by the file: it runs before any
 * host code can replace a binding.
 * @layer repository
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import ts from 'typescript'

/**
 * The global bindings the code may read after the load, each with the reason: `process`, which the guard does not
 * compare because tracing agents wrap it by design (SECURITY.md, "Threat model: same-process code").
 */
const UNCOMPARED: Readonly<Record<string, string>> = {
  process:
    'The guard does not compare process; tracing agents wrap it by design (SECURITY.md, Threat model).'
}

/**
 * Every global binding that code can assign over: each own property of the global object that is writable or
 * configurable, which leaves out only `undefined`, `NaN` and `Infinity`. `globalThis` is one of them.
 */
const REPLACEABLE: ReadonlySet<string> = new Set(
  Object.getOwnPropertyNames(globalThis).filter((name) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    return descriptor?.writable !== false || descriptor.configurable
  })
)

/** The global bindings the guard reads: the first name of each row of its table, once the guard loaded. */
let GUARDED_GLOBALS: readonly string[]

beforeAll(async () => {
  const { GUARDED_BUILTINS } = await import('./sdk/prototype-guard')
  GUARDED_GLOBALS = GUARDED_BUILTINS.map(
    ([expression]) => /^\w+/.exec(expression)?.[0] ?? expression
  )
})

/** The function whose reads are the check itself: it reads the bindings when it runs, by design. */
const CHECK = { file: 'sdk/prototype-guard.ts', scope: 'readBuiltins' }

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
      ts.isTypeParameterDeclaration(parent) ||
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
 * The names a source declares anywhere in it, so a local that shares the name of a global is not read as the
 * global.
 */
function declaredNames(file: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  const visit = (node: ts.Node): void => {
    const parent = node.parent as ts.Node | undefined
    if (
      ts.isIdentifier(node) &&
      parent !== undefined &&
      (ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isImportSpecifier(parent) ||
        ts.isImportClause(parent) ||
        ts.isNamespaceImport(parent)) &&
      parent.name === node
    )
      names.add(node.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return names
}

/**
 * The reads of a replaceable global binding in one source that run after the load, as `scope|text` with the line.
 *
 * @param path - The name the source is reported under.
 * @param source - The text of the source.
 * @returns One entry per read, as `path:line scope|text`.
 */
function lateReads(path: string, source: string): string[] {
  const found: string[] = []
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const local = declaredNames(file)
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      REPLACEABLE.has(node.text) &&
      !local.has(node.text) &&
      !isNotARead(node)
    ) {
      const scope = scopeOf(node)
      if (scope !== undefined) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart())
        found.push(`${path}:${line + 1} ${scope}|${textOf(node, node.text)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

/** Whether a read is the check's own or of a binding the guard does not compare. */
function allowed(read: string): boolean {
  const [where, what] = read.split(' ') as [string, string]
  const file = where.slice(0, where.lastIndexOf(':'))
  const [scope, text] = what.split('|') as [string, string]
  if (file === CHECK.file && scope === CHECK.scope) return true
  return Object.hasOwn(UNCOMPARED, /^\w+/.exec(text)?.[0] ?? text)
}

/** Every late read in the sources. */
function scanned(): string[] {
  return sourceFiles().flatMap((path) =>
    lateReads(path, readFileSync(join(__dirname, path), 'utf8'))
  )
}

describe('the global bindings in the sources', () => {
  it('reads none of them after the load, except in the check and the bindings the guard does not compare', () => {
    // Scenario: a call, a construction, a static, a constant or the binding itself read through a global binding
    // inside a function runs after the load; a binding that changed since would stand in for the built-in there.
    // Each is read from primordials instead, and this lists any that is not.
    expect(scanned().filter((read) => !allowed(read))).toEqual([])
  })

  it('covers every binding the guard compares, and the check still reads them', () => {
    // Scenario: the set of scanned names comes from the global object of the realm; a guarded binding missing
    // from it would never be reported, and a check that no longer reads the bindings would leave the allowance
    // for it unused.
    expect(GUARDED_GLOBALS.filter((name) => !REPLACEABLE.has(name))).toEqual([])
    expect(REPLACEABLE.has('globalThis')).toBe(true)
    expect(
      scanned().some(
        (read) => read.startsWith(`${CHECK.file}:`) && read.includes(` ${CHECK.scope}|`)
      )
    ).toBe(true)
    for (const reason of Object.values(UNCOMPARED)) expect(reason.length).toBeGreaterThan(40)
  })

  it('sees each kind of read inside a function and none at module load', () => {
    // Scenario: the rule is only as good as what it sees; a call, a construction, a static, a constant, a
    // value, globalThis, a timer, an instance field and an arrow are each reported, while the same reads at the
    // top of a module, in a static field, as a type, a key, a member name, a declaration or a local that shares
    // a global's name are not.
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
      '  setTimeout(() => undefined, 1)',
      '  return o.Object',
      '}',
      'const arrow = (value: unknown): value is string[] => Array.isArray(value)',
      'function shadowed<Request>(Proxy: number, request: Request) { return [Proxy, request] }',
      'export { atLoad, list, Holder, late, arrow, shadowed }'
    ].join('\n')
    expect(lateReads('probe.ts', source)).toEqual([
      'probe.ts:3 <field>|Number.NaN',
      'probe.ts:5 late|Object.keys',
      'probe.ts:6 late|new RegExp',
      'probe.ts:7 late|Number',
      'probe.ts:8 late|Number.NaN',
      'probe.ts:9 late|Map',
      'probe.ts:10 late|globalThis.Reflect',
      'probe.ts:11 late|setTimeout',
      'probe.ts:14 <anonymous>|Array.isArray'
    ])
  })
})
