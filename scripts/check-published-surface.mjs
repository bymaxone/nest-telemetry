/**
 * @fileoverview Published-surface gate — proves the README, the CHANGELOG and the exported
 * types describe the package that is actually about to ship.
 * @layer scripts
 *
 * Three failures reach npm without it, and each has a check here:
 *
 * - A README link that returns 404: nothing else reads the links.
 * - An exported type that rejects the snippet the README shows. `test:types` compiles
 *   `src` through a `paths` mapping, so it never sees what a consumer resolving through
 *   `exports` sees; these snippets compile against `dist/` through the `exports` map.
 * - A `## [x.y.z]` heading deleted while the next one is added, which leaves the release
 *   workflow with no section to publish and stops it.
 *
 * The README snippets are compiled under four constraints:
 *
 * 1. Syntactic and semantic diagnostics are collected together, through the TypeScript
 *    API: the `tsc` command stops after syntax errors. Every diagnostic fails the gate.
 * 2. Every snippet is compiled. One that does not import the package has its public
 *    names imported for it, so a `forRoot({ ... })` shown without its import is still
 *    checked against the real options.
 * 3. The names a snippet takes from the surrounding prose are typed in
 *    `scripts/readme-prelude.d.ts`. An undeclared name is an error, and a typed one is
 *    checked instead of resolving to `any`.
 * 4. A relative import resolves to the README snippet whose first line names the file
 *    (`// app.module.ts`), so what it imports is checked against what that snippet
 *    exports. One that resolves to no snippet is an error. A header names a file as one
 *    plain segment and never as one the gate wrote, because the gate directory holds a
 *    symlink to the repository and a generated module must not replace a snippet.
 *
 * Portable between packages: everything here is generic except `readme-prelude.d.ts`,
 * the `SnippetContext` it declares, and the `dist/sdk/index.d.ts` entry that
 * `publicNames` reads.
 *
 * Run after `pnpm build` — the snippets compile against `dist/`.
 */

import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkLinks } from './readme-links.mjs'
import { writeShownModules } from './readme-snippet-modules.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')
const CHANGELOG = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')

/** A throwaway consumer built by this script. Nothing outside it is touched, and
 * it is portable: the sibling libraries have no consumer fixture to borrow.
 *
 * The package is symlinked into its own `node_modules` so TypeScript resolves it
 * through the published `exports` map into `dist/` — exactly what a consumer
 * sees — while peers still resolve by walking up to the repository's own
 * `node_modules`. */
const GATE_DIR = join(ROOT, '.docs-gate')

/** The published type tests, compiled here against `dist/` as well. Empty when a
 * library has none — the check then covers only the README snippets. */
const TYPE_TESTS_GLOB = existsSync(join(ROOT, 'test', 'types')) ? '../test/types/**/*.ts' : '*.ts'

/** The repository's pinned compiler, loaded as a library: the `tsc` command stops
 * after the syntax errors and never reports the semantic ones, so a single
 * unparsable snippet would hide every wrong option name in every other snippet
 * and in the type tests. */
const ts = createRequire(join(ROOT, 'package.json'))('typescript')

/** Every name the package exports, read from the built declaration file so it cannot
 * drift from `dist/`, with whether it is a value or only a type. */
function publicNames() {
  const entry = join(ROOT, 'dist', 'sdk', 'index.d.ts')
  const program = ts.createProgram({ rootNames: [entry], options: {} })
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(entry)
  const moduleSymbol = source && checker.getSymbolAtLocation(source)
  const symbols = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []
  return symbols.map((symbol) => {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    return { name: symbol.name, isValue: Boolean(target.flags & ts.SymbolFlags.Value) }
  })
}

/** `import { values, type Types } from '<pkg>'` for the public names a snippet does
 * not declare itself: importing a name the snippet re-declares would be a conflict. */
function publicImports(declared) {
  const parts = publicNames()
    .filter(({ name }) => !declared.has(name))
    .map(({ name, isValue }) => (isValue ? name : `type ${name}`))
  return `import { ${parts.join(', ')} } from '${PKG.name}'\n`
}

/** Names a snippet declares at its top level. */
function declaredNames(code) {
  const pattern =
    /^(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum|function|const)\s+(\w+)/gm
  return new Set([...code.matchAll(pattern)].map((m) => m[1]))
}

/**
 * Turns a README fragment into something a compiler can check without changing what
 * it claims. A snippet that does not import the package gets the public names it does
 * not declare imported. A block of statements is put in an async function whose `this`
 * is `SnippetContext`, so `await` and `this.service` mean what the prose means. Imports
 * are hoisted out of the wrapper. A snippet that declares classes or types is left as
 * written.
 */
function prepareSnippet(code, importsPkg) {
  const importPattern = /^import\s[\s\S]*?from\s+['"][^'"]+['"]\s*;?\n/gm
  const imports = code.match(importPattern) ?? []
  // `{ ... }` is how a snippet says "the usual arguments". Left alone it is a parse
  // error, and a parse error in a call hides every semantic error around it.
  const body = code.replace(importPattern, '').replaceAll('{ ... }', '{} as never')
  const header = `${importsPkg ? '' : publicImports(declaredNames(body))}${imports.join('')}`
  const declares = /^(export\s+)?(abstract\s+)?(class|interface|type|enum|function)\s/m.test(body)
  if (declares) return `${header}${body}`
  return `${header}async function snippet(this: SnippetContext) {\n${body}}\n`
}

/** Compiles the consumer project and returns every diagnostic as a `tsc`-shaped
 * line, syntactic and semantic together. */
function compileGate() {
  const config = ts.readConfigFile(join(GATE_DIR, 'tsconfig.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, GATE_DIR)
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, ' ')
    if (!d.file) return `error TS${String(d.code)}: ${text}`
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start ?? 0)
    const where = relative(ROOT, d.file.fileName).split(sep).join('/')
    return `${where}(${String(line + 1)},${String(character + 1)}): error TS${String(d.code)}: ${text}`
  })
}

const failures = []
/** Record a failure without stopping, so one run reports every problem. */
const fail = (check, detail) => failures.push(`${check}: ${detail}`)

// ---------------------------------------------------------------------------
// 2. The release notes for this version are extractable.
// ---------------------------------------------------------------------------

/** Mirrors the awk in `release.yml`: everything between this version's heading
 * (matched as a literal prefix, as the workflow does) and the next one. Kept
 * deliberately identical — a check that reads the file differently from the
 * workflow proves nothing about the workflow. */
function releaseNotes(version) {
  const lines = CHANGELOG.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`))
  if (start === -1) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^## \[/.test(l))
  // `.replace(/\s+$/, '')` and not `.trim()`: the awk prints each line verbatim
  // and only command substitution drops the trailing newline. Trimming the left
  // side too would report a different body from the one the release publishes.
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').replace(/\s+$/, '')
}

function checkChangelog() {
  const notes = releaseNotes(PKG.version)
  if (notes === null) {
    fail(
      'changelog',
      `no "## [${PKG.version}]" heading — the release workflow would stop at its notes step`
    )
    return
  }
  if (notes.length < 40) {
    fail(
      'changelog',
      `the "${PKG.version}" section is ${notes.length} characters — almost certainly an empty heading`
    )
  }
  const headings = [...CHANGELOG.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1])
  const documented = new Set(headings.filter((h) => /^\d+\.\d+\.\d+$/.test(h)))
  for (const v of documented) {
    const n = releaseNotes(v)
    if (!n || n.length < 40) fail('changelog', `the "${v}" section is empty or missing`)
  }

  // Every version heading is reference-link syntax, so it renders as plain text
  // unless a `[x.y.z]: url` definition exists. Three headings had one and three
  // did not, which is invisible until someone reads the rendered file.
  const defined = new Set([...CHANGELOG.matchAll(/^\[(\d+\.\d+\.\d+)\]: /gm)].map((m) => m[1]))
  for (const v of documented) {
    if (!defined.has(v)) {
      fail(
        'changelog',
        `the "${v}" heading is a reference link with no \`[${v}]: …\` definition, so it renders as plain text`
      )
    }
  }

  // Checking only the versions the file happens to list cannot notice one that
  // is ABSENT, such as a heading deleted while adding the next one. The tags are the
  // outside source of truth for what was released, so they are what the file is
  // measured against.
  // `actions/checkout` clones with depth 1 and no tags, so `git tag --list`
  // returns an empty set with exit code 0 — the cross-check would pass by
  // finding nothing to check. Fetch them first, and if they still are not there
  // while the changelog claims released versions, say so instead of passing:
  // a silent no-op is the failure mode this whole gate exists to prevent.
  try {
    // Bounded: an unreachable remote must not hang a publish. On timeout the
    // local tags below are all there is, and the shallow guard still fires.
    execFileSync('git', ['fetch', '--tags', '--quiet'], {
      cwd: ROOT,
      stdio: 'ignore',
      timeout: 20_000
    })
  } catch {
    // No network or no remote — the local tags below are then all there is.
  }
  let released = []
  try {
    released = execFileSync('git', ['tag', '--list', 'v*.*.*'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .map((t) => t.trim().replace(/^v/, ''))
      .filter((t) => /^\d+\.\d+\.\d+$/.test(t))
  } catch {
    fail('changelog', 'could not list git tags, so no version could be cross-checked')
    return
  }
  // No tags is the normal state of a package that has never been released, so
  // the absence alone proves nothing. What must not pass quietly is a SHALLOW
  // checkout, where the tags exist but were not fetched — there the check would
  // find nothing and report success.
  let shallow = false
  try {
    shallow =
      execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
        cwd: ROOT,
        encoding: 'utf8'
      }).trim() === 'true'
  } catch {
    // Not a git repository at all; the tag list below is simply empty.
  }
  if (released.length === 0 && shallow) {
    fail(
      'changelog',
      'the checkout is shallow and carries no tags, so the cross-check cannot run. ' +
        'In CI, check out with `fetch-depth: 0` or `fetch-tags: true`.'
    )
    return
  }
  const missing = released.filter((v) => !documented.has(v))
  for (const v of missing) {
    fail(
      'changelog',
      `v${v} is tagged but has no "## [${v}]" section — its release notes could not be extracted`
    )
  }
  console.log(
    `  changelog: ${documented.size} sections, cross-checked against ${released.length} tag(s)`
  )
}

// ---------------------------------------------------------------------------
// A throwaway consumer, so everything below resolves through `exports` → dist/.
// ---------------------------------------------------------------------------

/** Create `.docs-gate/` with the package symlinked into its own `node_modules`.
 * `paths` is emptied: the repository tsconfig maps the package name to `./src`,
 * which is precisely the mapping that has to be out of the way here. */
function scaffoldConsumer() {
  rmSync(GATE_DIR, { recursive: true, force: true })
  const scope = join(GATE_DIR, 'node_modules', ...PKG.name.split('/').slice(0, -1))
  mkdirSync(scope, { recursive: true })
  // 'junction' rather than 'dir': a directory symlink needs elevation or Developer
  // Mode on Windows, where a junction does not. Node ignores the type on POSIX.
  symlinkSync(ROOT, join(GATE_DIR, 'node_modules', PKG.name), 'junction')
  writeFileSync(
    join(GATE_DIR, 'tsconfig.json'),
    `${JSON.stringify(
      {
        extends: '../tsconfig.json',
        compilerOptions: {
          noEmit: true,
          rootDir: '..',
          baseUrl: '.',
          paths: {},
          noUnusedLocals: false,
          // A README snippet may name a handler parameter it does not use; that is
          // prose, not an API defect.
          noUnusedParameters: false,
          // A React snippet is JSX; without this it fails to parse for a reason
          // that says nothing about the published API. Inert when there is none.
          jsx: 'react-jsx'
        },
        include: ['*.ts', '*.tsx', TYPE_TESTS_GLOB]
      },
      null,
      2
    )}\n`
  )
  // The names a snippet uses without introducing them, typed for real so a call
  // made through one is checked instead of resolving to `any`. Copied with a `.ts`
  // extension so it is diagnosed whatever `skipLibCheck` says: a prelude type that
  // stopped resolving would turn into `any` without a word.
  copyFileSync(join(ROOT, 'scripts', 'readme-prelude.d.ts'), join(GATE_DIR, 'prelude.ts'))
}

// ---------------------------------------------------------------------------
// 3. The README's own snippets compile against the built package.
// ---------------------------------------------------------------------------

function checkSnippets() {
  // `tsx` too, and the fence language is kept: a React example has to be written
  // to a .tsx file or it does not parse, and a package with a React subpath
  // documents its surface in exactly those blocks.
  const blocks = [...README.matchAll(/^```(ts|typescript|tsx)\n([\s\S]*?)^```$/gm)].map((m) => ({
    ext: m[1] === 'tsx' ? 'tsx' : 'ts',
    code: m[2]
  }))
  const importsPackage = (code) => new RegExp(`from ['"]${PKG.name}`).test(code)
  if (!blocks.some((b) => importsPackage(b.code))) {
    fail('snippets', 'no README snippet imports the package — the gate would be vacuous')
    return
  }
  // Every snippet is compiled, not only the ones that import the package: a snippet
  // that shows a `forRoot({ ... })` call without repeating the import still makes a
  // claim about the options. One that does not import the package gets the public
  // names imported for it, so it is checked against the real types.
  const subjects = blocks.map((b) => ({
    ...b,
    raw: b.code,
    code: prepareSnippet(b.code, importsPackage(b.code))
  }))

  scaffoldConsumer()
  subjects.forEach(({ ext, code }, i) => {
    writeFileSync(join(GATE_DIR, `snippet-${String(i + 1).padStart(2, '0')}.${ext}`), code)
  })
  // A relative import resolves to the README snippet whose first line names the file.
  const modules = subjects.map(({ raw }, i) => ({
    raw,
    snippet: `snippet-${String(i + 1).padStart(2, '0')}`
  }))
  for (const problem of writeShownModules(GATE_DIR, modules)) fail('snippets', problem)

  // The names a snippet uses without introducing them are declared, typed, in
  // `readme-prelude.d.ts`, so a call through one of them is checked and an
  // undeclared name is an error. Every diagnostic fails the gate.
  try {
    const lines = compileGate()
    if (process.env['GATE_DEBUG']) console.log(lines.join('\n'))
    if (lines.length > 0) {
      fail(
        'snippets',
        `${lines.length} README snippet error(s) about the published API:\n${lines.map((l) => `      ${l}`).join('\n')}`
      )
    }
    console.log(`  snippets: ${subjects.length} README snippets compiled against dist/`)
  } finally {
    rmSync(GATE_DIR, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 4. README blocks that RE-DECLARE an exported type match the shipped one.
// ---------------------------------------------------------------------------

/** Names the package exports, read from the single `export { … }` clause tsup
 * emits at the end of each subpath's `.d.ts`. */
function exportedNames() {
  const names = new Set()
  for (const sub of ['sdk', 'register', 'nest']) {
    const dts = join(ROOT, 'dist', sub, 'index.d.ts')
    if (!existsSync(dts)) continue
    for (const clause of readFileSync(dts, 'utf8').matchAll(/^export (?:type )?\{([^}]*)\};/gm)) {
      for (const raw of clause[1].split(',')) {
        const m = /(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(raw.trim())
        if (m) names.add(m[2] ?? m[1])
      }
    }
  }
  return names
}

/**
 * Build the probe for one re-declared type: the README's own declaration, renamed
 * so it can sit beside the shipped one, and the two assertions that compare them.
 *
 * Three assertions, because each covers what the previous one cannot:
 *
 * 1. **Mutual assignability** — a changed return type. `Promise<void>` flows into
 *    `PromiseLike<void>` but not back, so a drifted return breaks one direction.
 * 2. **Key parity** — an omitted member. An optional property missing from one
 *    side is assignable in BOTH directions, so assignability never sees it; this
 *    is how an absent optional member survives an assignability check.
 * 3. **Per-member identity** — a changed PARAMETER, and a dropped `readonly` or
 *    `?`. Method parameters stay bivariant even under `strictFunctionTypes`, so a
 *    README declaring `write(payload: unknown)` satisfies both assignments and key
 *    parity. `Identical` is the standard conditional-type trick for type
 *    equality — two deferred conditionals are only mutually assignable when their
 *    check types are the same type, which is invariance rather than assignability.
 *
 *    Compared as `Pick<T, K>` rather than `T[K]`, because indexed access DROPS the
 *    property modifiers: `readonly name: string` and `name: string` both reduce to
 *    `string`, so a README that dropped the
 *    `readonly` would pass. `Pick` carries the modifier and the optionality into the
 *    comparison.
 *
 * @param code - The README block, verbatim.
 * @param name - The exported type it re-declares.
 * @param exported - Every name the package exports, so the ones this block
 *   references are imported rather than failing to resolve.
 * @returns The TypeScript source of the probe.
 */
function declarationProbe(code, name, exported) {
  const alias = `Doc_${name}`
  const referenced = [...exported].filter((n) => n !== name && new RegExp(`\\b${n}\\b`).test(code))
  return (
    `import type { ${[name, ...referenced].join(', ')} } from '${PKG.name}'\n` +
    `${code.replace(/^(?:export )?interface \w+\s*\{/m, `interface ${alias} {`)}\n` +
    `declare const shipped: ${name}\n` +
    `declare const documented: ${alias}\n` +
    `export const _readmeAcceptsShipped: ${alias} = shipped\n` +
    `export const _shippedAcceptsReadme: ${name} = documented\n` +
    `type Missing = Exclude<keyof ${name}, keyof ${alias}>\n` +
    `type Extra = Exclude<keyof ${alias}, keyof ${name}>\n` +
    `declare const keys: [Missing, Extra]\n` +
    `export const _keyParity: [never, never] = keys\n` +
    `type Identical<A, B> =\n` +
    `  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false\n` +
    `type Shared = keyof ${name} & keyof ${alias}\n` +
    `declare const members: {\n` +
    `  [K in Shared]: Identical<Pick<${name}, K>, Pick<${alias}, K>>\n` +
    `}\n` +
    `export const _memberParity: { [K in Shared]: true } = members\n`
  )
}

/**
 * A README block that RE-DECLARES an exported interface makes a claim compiling it cannot
 * check: the block declares its own copy, which compiles whether or not it matches the
 * shipped type. This compares the two member by member. The block ships inside the
 * package, so it is the copy consumers actually read.
 */
function checkDeclaredTypes() {
  const exported = exportedNames()
  // A gate that finds nothing to check must say so rather than pass. The export
  // list is read by matching the `export { … };` clause tsup emits; if a future
  // build emits another shape, every subject below is filtered out and the check
  // would report success while verifying nothing.
  if (exported.size === 0) {
    fail(
      'declared types',
      'no exported names parsed from dist/**/index.d.ts — the check is vacuous'
    )
    return
  }
  const subjects = [...README.matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```$/gm)]
    .map((m) => ({ code: m[1], name: /^(?:export )?interface (\w+)\s*\{/m.exec(m[1])?.[1] }))
    .filter((b) => b.name !== undefined && exported.has(b.name))
  if (subjects.length === 0) {
    console.log('  declared types: none re-declared in the README')
    return
  }

  scaffoldConsumer()
  try {
    subjects.forEach(({ code, name }, i) => {
      writeFileSync(
        join(GATE_DIR, `declared-${String(i + 1).padStart(2, '0')}.ts`),
        declarationProbe(code, name, exported)
      )
    })
    const lines = compileGate()
    if (lines.length === 0) {
      console.log(
        `  declared types: ${subjects.map((s) => s.name).join(', ')} match the shipped type`
      )
    } else {
      fail(
        'declared types',
        `a README type declaration disagrees with the shipped one:\n${lines
          .map((l) => `      ${l}`)
          .join('\n')}`
      )
    }
  } finally {
    rmSync(GATE_DIR, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------

console.log(`Published-surface gate — ${PKG.name}@${PKG.version}`)
await checkLinks({ readme: README, root: ROOT, fail })
checkChangelog()
checkSnippets()
checkDeclaredTypes()

if (failures.length > 0) {
  console.error(`\n✖ ${failures.length} problem(s):\n`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('\n✔ The documentation and the exported types match the built package.')
