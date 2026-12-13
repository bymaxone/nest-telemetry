#!/usr/bin/env node
/**
 * @fileoverview Read-only gate for the `./admin` subpath: an allowlist over the syntax tree.
 * @layer scripts
 *
 * The subpath reads a trace store and must never write to it. A comment saying so is an assertion
 * nobody re-checks, so the rules are read from the TypeScript syntax tree of every non-spec source
 * file, never from its text: quoting, layout and comments do not matter. Parentheses and the `as`,
 * `satisfies`, `!` and `<T>` wrappers around an expression are looked through.
 *
 * What is allowed is listed; everything else fails.
 *
 *   1. One network call. The method `getText` of the class `StoreClient` in `store-client.ts` is
 *      the only place a request is made. In it, the only call is to the local `send`, bound once as
 *      the host's injected `fetch` or an arrow `(url, init) => fetch(url, init)` that passes both
 *      parameters through. The call is `send(url, { headers, signal })`: `url` is the local template
 *      `${storeUrl}${path}...`, and the init is an object literal written at the call with only
 *      `headers`, `signal` and a literal `redirect: 'error'`. A spread, a variable, a computed or quoted-away key, or any
 *      other key fails.
 *   2. The name `fetch` is plumbing. Outside that arrow it may only be declared as an option in
 *      `admin-options.ts`, or read as `options.fetch` or `this.options.fetch`. Referencing it any
 *      other way fails: an alias (`const f = fetch`, `{ fetch: f } = globalThis`), `fetch.call`,
 *      `globalThis.fetch`, `globalThis['fetch']`, a call of it anywhere else.
 *   3. The path comes from constants. Every call of `getJson` or `getText` passes a path that is an
 *      identifier imported from `./store-paths`, a template or concatenation that starts with one,
 *      or, inside `store-client.ts`, the wrapper's own `path` parameter. `store-paths.ts` holds only
 *      `export const NAME = '/literal'` statements. Referencing either method without calling it
 *      fails.
 *   4. Nothing names a way to change the request: a member or key named `method`, `body`,
 *      `agent`, `dispatcher` or `redirect`, whether dotted, quoted, computed from a literal or
 *      assigned later (`init.method = 'POST'`). The one exception is a literal `redirect: 'error'`. Writes to `headers` use only the keys `Accept` and
 *      `Authorization`.
 *   5. Nothing reads a name it cannot show: an element access or a destructuring with a computed
 *      name, `Reflect.get`/`has`/`set` with a non-literal key, `Reflect.apply`/`construct`, `eval`,
 *      `Function`, `Proxy`, `createRequire`, a `require` or `import()` of anything but a literal.
 *   6. No other way to a socket: `process.getBuiltinModule`, `process.binding`, `process.dlopen`,
 *      `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, and any import (a value, a
 *      re-export, `require` or `import()`) of `http`, `https`, `http2`, `net`, `tls`, `dgram`,
 *      `dns`, `undici`, `child_process`, `cluster`, `module`, `vm`, `worker_threads` or
 *      `inspector`, with or without `node:` and under any subpath.
 *
 * The gate reads syntax, not types. It is a tripwire for the routes it lists, not a proof; what keeps
 * a write out is that the one wrapper is fixed to a GET with constant paths.
 *
 * Run as `pnpm check:admin-readonly`, optionally with a directory to read instead of `src/admin`
 * (the tests do).
 */

import { readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ADMIN_DIR = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'src', 'admin')

const WRAPPER_FILE = 'store-client.ts'
const CAPTURE_FILE = 'primordials.ts'
const FETCH_NAME = 'globalFetch'
const OPTIONS_FILE = 'admin-options.ts'
const PATHS_FILE = 'store-paths.ts'
const WRAPPER_CLASS = 'StoreClient'
const WRAPPER_METHOD = 'getText'
const STORE_CALLS = new Set(['getJson', 'getText'])
const INIT_KEYS = new Set(['headers', 'signal', 'redirect'])
const HEADER_KEYS = new Set(['Accept', 'Authorization'])
const REQUEST_SHAPERS = new Set(['method', 'body', 'agent', 'dispatcher', 'redirect'])
const GLOBAL_ROOTS = new Set(['globalThis', 'global', 'self', 'window', 'process'])
const NETWORK_NAMES = new Set(['XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon'])
const PROCESS_ESCAPES = new Set(['getBuiltinModule', 'binding', 'dlopen', '_linkedBinding'])
const DYNAMIC_LOADERS = new Set(['createRequire', 'eval', 'Function', 'Proxy'])
const DENIED_MODULES = [
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'dns',
  'undici',
  'child_process',
  'cluster',
  'module',
  'vm',
  'worker_threads',
  'inspector'
]

/** Whether a module specifier is a denied module or anything under it. */
const isDeniedModule = (specifier) => {
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier
  return DENIED_MODULES.some((name) => bare === name || bare.startsWith(`${name}/`))
}

/** Source files of the subpath, excluding specs. */
function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : []
  })
}

/** The text of a string literal or a template literal without substitutions, else `null`. */
function literalText(node) {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null
}

/** Strips parentheses and the `as`, `satisfies`, `!` and `<T>` wrappers around an expression. */
function unwrap(node) {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

/** Whether an identifier only names a property or a member, and so reads no binding. */
function isNameOnly(node) {
  const parent = node.parent
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent)) &&
      parent.name === node)
  )
}

/** Whether the node is the object of a member access whose name is a literal. */
function isLiteralMemberObject(node) {
  const parent = node.parent
  return (
    (ts.isPropertyAccessExpression(parent) && parent.expression === node) ||
    (ts.isElementAccessExpression(parent) &&
      parent.expression === node &&
      literalText(parent.argumentExpression) !== null)
  )
}

/** The global root a member chain starts from, or `null` when it starts elsewhere. */
function rootName(node) {
  let current = unwrap(node)
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = unwrap(current.expression)
  }
  return ts.isIdentifier(current) && GLOBAL_ROOTS.has(current.text) ? current.text : null
}

/** Whether the node is written to: the left side of an assignment, or an increment target. */
function isAssignmentTarget(node) {
  const parent = node.parent
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  )
}

/** The member name a property or element access spells out, or `null` when computed. */
function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression)
  return null
}

/** The name a declaration, key or destructured element is given, or `null` when computed. */
function declaredName(name) {
  if (!name) return null
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text
  }
  return ts.isComputedPropertyName(name) ? literalText(name.expression) : null
}

const failures = []
const fail = (file, source, node, detail) => {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
  failures.push(`${relative(ROOT, file)}:${line + 1}: ${detail}`)
}

/** Whether a node is inside the wrapper method. */
function insideWrapper(node, file) {
  if (basename(file) !== WRAPPER_FILE) return false
  for (let current = node.parent; current; current = current.parent) {
    if (
      ts.isMethodDeclaration(current) &&
      current.name.getText() === WRAPPER_METHOD &&
      ts.isClassDeclaration(current.parent) &&
      current.parent.name?.text === WRAPPER_CLASS
    ) {
      return true
    }
  }
  return false
}

/** Whether `node` is the arrow `(url, init) => globalFetch(url, init)` that passes both through. */
function isPassThroughArrow(node) {
  if (!ts.isArrowFunction(node) || node.parameters.length !== 2) return false
  const [first, second] = node.parameters.map((parameter) => parameter.name)
  const body = unwrap(node.body)
  return (
    ts.isIdentifier(first) &&
    ts.isIdentifier(second) &&
    ts.isCallExpression(body) &&
    ts.isIdentifier(body.expression) &&
    body.expression.text === FETCH_NAME &&
    body.arguments.length === 2 &&
    ts.isIdentifier(body.arguments[0]) &&
    body.arguments[0].text === first.text &&
    ts.isIdentifier(body.arguments[1]) &&
    body.arguments[1].text === second.text
  )
}

/** Whether a path argument is built from an imported constant, or the wrapper's own parameter. */
function isConstantPath(node, constants, file) {
  const expr = unwrap(node)
  if (ts.isIdentifier(expr)) {
    return constants.has(expr.text) || (basename(file) === WRAPPER_FILE && expr.text === 'path')
  }
  if (ts.isTemplateExpression(expr)) {
    return (
      expr.head.text === '' && isConstantPath(expr.templateSpans[0].expression, constants, file)
    )
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isConstantPath(expr.left, constants, file)
  }
  return false
}

/** Whether a declaration can only refuse redirects: `redirect: 'error'`, as a value or a type. */
function isRefusedRedirect(node) {
  if (ts.isPropertyAssignment(node)) {
    const value = unwrap(node.initializer)
    return ts.isStringLiteral(value) && value.text === 'error'
  }
  const type = ts.isPropertySignature(node) ? node.type : undefined
  return (
    type !== undefined &&
    ts.isLiteralTypeNode(type) &&
    ts.isStringLiteral(type.literal) &&
    type.literal.text === 'error'
  )
}

/** Checks the `send(url, init)` call and the `url` it is given. */
function checkSend(file, source, call, wrapper) {
  const [url, init, ...rest] = call.arguments
  if (rest.length > 0 || !url || !init) {
    fail(file, source, call, 'calls the sender with other than (url, init)')
    return
  }
  const initNode = unwrap(init)
  if (!ts.isObjectLiteralExpression(initNode)) {
    fail(file, source, init, 'passes an init that is not an object literal written at the call')
  } else {
    for (const property of initNode.properties) {
      const key =
        ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
          ? declaredName(property.name)
          : null
      if (key === null || !INIT_KEYS.has(key)) {
        fail(file, source, property, 'puts something other than headers and signal in the init')
      }
    }
    const refuses = initNode.properties.some(
      (property) => declaredName(property.name) === 'redirect' && isRefusedRedirect(property)
    )
    if (!refuses) fail(file, source, init, "does not set `redirect: 'error'` in the init")
  }
  if (!ts.isIdentifier(unwrap(url)) || unwrap(url).text !== 'url') {
    fail(file, source, url, 'sends to something other than the local url')
    return
  }
  const declaration = findLocal(wrapper, 'url')
  const template = declaration?.initializer && unwrap(declaration.initializer)
  const spans = template && ts.isTemplateExpression(template) ? template.templateSpans : []
  const names = spans.slice(0, 2).map((span) => unwrap(span.expression))
  const ok =
    template &&
    ts.isTemplateExpression(template) &&
    template.head.text === '' &&
    names.length === 2 &&
    names.every((name) => ts.isIdentifier(name)) &&
    names[0].text === 'storeUrl' &&
    names[1].text === 'path'
  if (!ok) fail(file, source, call, 'builds the url from something other than `${storeUrl}${path}`')
}

/** The variable declaration named `name` inside a node, if any. */
function findLocal(root, name) {
  let found
  const walk = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      found ??= node
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

/** Checks one source file against every rule. */
function check(file, constants) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const name = basename(file)
  let sends = 0

  const visit = (node) => {
    const inWrapper = insideWrapper(node, file)

    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      const member = memberName(callee)
      if (ts.isIdentifier(callee) && callee.text === 'send' && inWrapper) {
        sends += 1
        checkSend(file, source, node, node.parent && findWrapper(node))
      } else if (ts.isIdentifier(callee) && callee.text === 'fetch') {
        fail(file, source, node, `calls fetch; only the captured ${FETCH_NAME} may be called`)
      } else if (ts.isIdentifier(callee) && callee.text === FETCH_NAME) {
        if (name !== WRAPPER_FILE || !isPassThroughArrow(unwrap(node.parent))) {
          fail(
            file,
            source,
            node,
            `calls ${FETCH_NAME} outside the one pass-through arrow of the wrapper`
          )
        }
      } else if (member === 'fetch' || (ts.isElementAccessExpression(callee) && member === null)) {
        fail(
          file,
          source,
          node,
          member === null ? 'calls a member whose name is computed' : 'calls a fetch member'
        )
      }
      if (member !== null && STORE_CALLS.has(member)) {
        if (!node.arguments[0] || !isConstantPath(node.arguments[0], constants, file)) {
          fail(file, source, node, `passes ${member} a path that is not a store-paths constant`)
        }
      }
      if (ts.isIdentifier(callee) && callee.text === 'require') {
        const target = literalText(node.arguments[0])
        if (target === null)
          fail(file, source, node, 'loads a module whose name is not a string literal')
        else if (isDeniedModule(target))
          fail(file, source, node, `loads "${target}", which the subpath must not use`)
      }
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const target = literalText(node.arguments[0])
        if (target === null)
          fail(file, source, node, 'loads a module whose name is not a string literal')
        else if (isDeniedModule(target))
          fail(file, source, node, `loads "${target}", which the subpath must not use`)
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'Reflect'
      ) {
        const method = callee.name.text
        const key = literalText(node.arguments[1])
        if (method === 'apply' || method === 'construct') {
          fail(
            file,
            source,
            node,
            `uses Reflect.${method}, which calls what it is given by reference`
          )
        } else if (['get', 'has', 'set'].includes(method) && key === null) {
          fail(file, source, node, `uses Reflect.${method} with a key that is not a string literal`)
        } else if (key !== null && (key === 'fetch' || REQUEST_SHAPERS.has(key))) {
          fail(file, source, node, `reaches "${key}" through Reflect.${method}`)
        }
      }
    }

    if (ts.isIdentifier(node)) {
      if (
        node.text === 'require' &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      ) {
        if (!ts.isExternalModuleReference(node.parent)) {
          fail(file, source, node, 'uses require other than as a direct call')
        }
      }
      if (GLOBAL_ROOTS.has(node.text) && !isNameOnly(node) && !isLiteralMemberObject(node)) {
        fail(file, source, node, `uses ${node.text} other than to read a named member`)
      }
      if (DYNAMIC_LOADERS.has(node.text)) {
        fail(
          file,
          source,
          node,
          `uses "${node.text}", which runs or loads what the gate cannot read`
        )
      }
      if (NETWORK_NAMES.has(node.text)) {
        fail(file, source, node, `uses "${node.text}", another way to open a connection`)
      }
      if (node.text === FETCH_NAME && !capturedFetchReferenceAllowed(node, name)) {
        fail(
          file,
          source,
          node,
          `references ${FETCH_NAME} other than as the wrapper arrow's callee, its import or its capture`
        )
      }
      if (node.text === 'fetch' && !fetchReferenceAllowed(node, name)) {
        fail(
          file,
          source,
          node,
          'references fetch other than as the injected option or the wrapper arrow'
        )
      }
    }

    const member = memberName(node)
    if (member !== null) {
      const parent = node.parent
      const called = ts.isCallExpression(parent) && unwrap(parent.expression) === node
      if (member === 'fetch' && !injectedFetchRead(node, name)) {
        fail(file, source, node, 'reads a member named fetch other than the injected option')
      }
      if (STORE_CALLS.has(member) && !called) {
        fail(
          file,
          source,
          node,
          `references ${member} without calling it, so its path is out of view`
        )
      }
      if (REQUEST_SHAPERS.has(member) && (member !== 'body' || isAssignmentTarget(node))) {
        fail(file, source, node, `names "${member}", a way to change the request`)
      }
      if (
        PROCESS_ESCAPES.has(member) &&
        ts.isPropertyAccessExpression(node) &&
        unwrap(node.expression).text === 'process'
      ) {
        fail(
          file,
          source,
          node,
          `uses process.${member}, which reaches a module without importing it`
        )
      }
      if (member === 'apply' || member === 'bind' || member === 'call') {
        const target = unwrap(node.expression)
        if (ts.isIdentifier(target) && (target.text === 'fetch' || target.text === 'send')) {
          fail(file, source, node, `uses ${target.text}.${member}, which calls it by reference`)
        }
      }
    }
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression
      if (literalText(key) === null && rootName(node.expression) !== null) {
        fail(
          file,
          source,
          node,
          `reads a member of ${rootName(node.expression)} by a computed name`
        )
      }
    }
    if (ts.isBindingElement(node)) {
      if (
        node.propertyName &&
        ts.isComputedPropertyName(node.propertyName) &&
        literalText(node.propertyName.expression) === null
      ) {
        fail(file, source, node, 'destructures a member by a computed name')
      }
      const bound = declaredName(node.propertyName ?? node.name)
      if (bound !== null && (bound === 'fetch' || REQUEST_SHAPERS.has(bound))) {
        fail(file, source, node, `destructures "${bound}"`)
      }
    }
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isPropertySignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isMethodSignature(node)
    ) {
      const declared = declaredName(node.name)
      const refusal = declared === 'redirect' && isRefusedRedirect(node)
      if (declared !== null && REQUEST_SHAPERS.has(declared) && !refusal) {
        fail(file, source, node, `declares "${declared}", a way to change the request`)
      }
      if (declared === 'fetch' && name !== OPTIONS_FILE) {
        fail(file, source, node, 'declares fetch outside the options')
      }
      if (
        ts.isPropertyAssignment(node) &&
        ts.isComputedPropertyName(node.name) &&
        declared === null
      ) {
        fail(file, source, node, 'builds an object key by a computed name')
      }
    }
    if (
      inWrapper &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      memberName(node.left) !== null &&
      ts.isIdentifier(unwrap(node.left.expression)) &&
      unwrap(node.left.expression).text === 'headers' &&
      !HEADER_KEYS.has(memberName(node.left))
    ) {
      fail(file, source, node, 'writes a header other than Accept and Authorization')
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const target = literalText(node.moduleSpecifier)
      if (target !== null && isDeniedModule(target)) {
        fail(file, source, node, `imports "${target}", which the subpath must not use`)
      }
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const target = literalText(node.moduleReference.expression)
      if (target === null || isDeniedModule(target)) {
        fail(file, source, node, 'imports a module the subpath must not use (import = require)')
      }
    }

    ts.forEachChild(node, visit)
  }
  visit(source)

  if (name === WRAPPER_FILE && sends !== 1) {
    fail(
      file,
      source,
      source,
      `expected exactly one send(url, init) call in ${WRAPPER_METHOD}, found ${sends}`
    )
  }
  if (name === PATHS_FILE) checkPaths(file, source)
}

/** The wrapper method that contains `node`. */
function findWrapper(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isMethodDeclaration(current)) return current
  }
  return node
}

/** Whether the bare identifier `fetch` is the arrow's callee or a declared option name. */
function fetchReferenceAllowed(node, fileName) {
  const parent = node.parent
  if (ts.isCallExpression(parent) && parent.expression === node) return false
  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === node &&
    ts.isIdentifier(parent.name) &&
    parent.name.text === FETCH_NAME
  ) {
    return fileName === CAPTURE_FILE && isConstDeclaration(parent)
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
  if (
    (ts.isPropertySignature(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isShorthandPropertyAssignment(parent)) &&
    parent.name === node
  ) {
    return fileName === OPTIONS_FILE
  }
  return false
}

/** Whether a variable declaration belongs to a `const` statement. */
function isConstDeclaration(declaration) {
  return (
    ts.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0
  )
}

/**
 * Whether an identifier spelling the captured fetch is its one call in the wrapper arrow, the
 * import of it into the wrapper, or its capture as `const globalFetch = fetch` in the capture file.
 */
function capturedFetchReferenceAllowed(node, fileName) {
  const parent = node.parent
  if (ts.isCallExpression(parent) && parent.expression === node) {
    return fileName === WRAPPER_FILE && isPassThroughArrow(unwrap(parent.parent))
  }
  if (ts.isImportSpecifier(parent)) {
    const declaration = parent.parent.parent.parent
    return (
      fileName === WRAPPER_FILE &&
      parent.propertyName === undefined &&
      ts.isStringLiteral(declaration.moduleSpecifier) &&
      declaration.moduleSpecifier.text === './primordials'
    )
  }
  if (ts.isVariableDeclaration(parent) && parent.name === node) {
    return (
      fileName === CAPTURE_FILE &&
      isConstDeclaration(parent) &&
      parent.initializer !== undefined &&
      ts.isIdentifier(parent.initializer) &&
      parent.initializer.text === 'fetch'
    )
  }
  return false
}

/** Whether a `.fetch` member read is `options.fetch` or `this.options.fetch` in a plumbing file. */
function injectedFetchRead(node, fileName) {
  if (!ts.isPropertyAccessExpression(node)) return false
  if (fileName !== WRAPPER_FILE && fileName !== OPTIONS_FILE) return false
  const target = unwrap(node.expression)
  return (
    (ts.isIdentifier(target) && target.text === 'options') ||
    (ts.isPropertyAccessExpression(target) &&
      target.expression.kind === ts.SyntaxKind.ThisKeyword &&
      target.name.text === 'options')
  )
}

/** `store-paths.ts` holds only `export const NAME = '/literal'`. */
function checkPaths(file, source) {
  for (const statement of source.statements) {
    const declarations = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations
      : []
    const ok =
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
      statement.declarationList.flags & ts.NodeFlags.Const &&
      declarations.every((declaration) => {
        const text = declaration.initializer && literalText(unwrap(declaration.initializer))
        return typeof text === 'string' && text.startsWith('/')
      })
    if (!ok && !ts.isEmptyStatement(statement)) {
      fail(file, source, statement, 'holds something other than `export const NAME = "/literal"`')
    }
  }
}

/** The names `store-paths` exports, as the constants a path may be built from. */
function pathConstants(files) {
  const names = new Set()
  for (const file of files.filter((candidate) => basename(candidate) === PATHS_FILE)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text)
      }
    }
  }
  return names
}

const files = sourceFiles(ADMIN_DIR)
const constants = pathConstants(files)
for (const file of files) check(file, constants)

if (failures.length > 0) {
  console.error('admin read-only gate FAILED:\n')
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  console.error(
    '\nThe ./admin subpath is read-only by contract. If a write genuinely belongs\n' +
      'here, that is a design decision to make deliberately — not by editing this list.'
  )
  process.exit(1)
}

console.log(`admin read-only gate passed (${files.length} files checked)`)
