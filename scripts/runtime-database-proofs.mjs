/**
 * @fileoverview Real-process proofs for the database clients: a child process loads the preload
 * with `node --import`, runs one command through a real client, and a local receiver reads what
 * was exported.
 * @layer scripts
 *
 * Each proof has a negative control that proves its check can fail:
 *
 * - node-redis, under RESP2 and under RESP3: the command name is exported and the planted argument
 *   and key are not. The control starts the SDK with the explicit opt-out, and the planted values
 *   then appear. The fake Redis records the protocol each client asked for, so a run shows it used
 *   the protocol it claims.
 * - mysql2: a value bound to a `?` placeholder must not reach `db.query.text`. The library turns
 *   statement masking on, so the instrumentation never formats bound values into the statement; the
 *   proofs run the query under the preload, through a second installed copy of the driver and under a
 *   host's own masking hook. The control runs a second app through the same preload and exporter with
 *   a value written into the statement text, which must reach the exported spans: it shows the
 *   exporter path carries statement text, so the proofs above can fail.
 *
 * The mysql2 proofs were measured on a known range; outside it they fail and ask for a new
 * measurement instead of passing on a claim nobody checked.
 */
import { createServer } from 'node:net'
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const REDIS_SCOPE = '@opentelemetry/instrumentation-redis'
const MYSQL2_SCOPE = '@opentelemetry/instrumentation-mysql2'
const NODE_REDIS_SECRET = 'NODE-REDIS-ARGV-SECRET-4c7d'
const NODE_REDIS_KEY = 'session:NODE-REDIS-KEY-9a2e'
const MYSQL_SECRET = 'MYSQL-BOUND-SECRET-6f1b'
const MYSQL_EMAIL = 'alice@example.invalid'
const MYSQL_STATEMENT = 'SELECT * FROM users WHERE email = ? AND token = ?'

const SECOND_STATEMENT = 'SELECT * FROM audit WHERE email = ? AND token = ?'
const HOST_MARK = 'host-hook'

/** The versions of `instrumentation-mysql2` and `mysql2` the claim in the README was measured on. */
const MEASURED = { instrumentation: [0, 73], mysql2: { from: [2, 3, 3], to: [3, 27, 0] } }

/** A node-redis application: one EVAL with a planted argument and key, outside any request. */
const NODE_REDIS_APP = `
const { createClient } = require('redis')
;(async () => {
  const client = createClient({ url: 'redis://127.0.0.1:' + process.env.PROBE_REDIS_PORT, RESP: Number(process.env.PROBE_RESP) })
  client.on('error', () => undefined)
  await client.connect()
  await client.eval('return ARGV[1]', { keys: ['${NODE_REDIS_KEY}'], arguments: ['${NODE_REDIS_SECRET}'] })
  await client.disconnect()
  console.log('app done')
})()
`

/** A mysql2 application: one query with bound values, sent to a port nothing listens on. */
const MYSQL2_APP = `
const mysql = require('mysql2')
const connection = mysql.createConnection({ host: '127.0.0.1', port: Number(process.env.PROBE_DEAD_PORT), user: 'probe' })
connection.on('error', () => undefined)
// The span is created when the query is issued, so it carries the statement text although the
// connection is refused.
connection.query('${MYSQL_STATEMENT}', ['${MYSQL_EMAIL}', '${MYSQL_SECRET}'], () => {
  connection.destroy()
  console.log('app done')
})
`

/**
 * The control application: the same driver, but the secret is written into the statement text itself and
 * no value is bound. This is the one way a value still reaches `db.query.text` under this generation.
 */
const MYSQL2_INLINE_APP = `
const mysql = require('mysql2')
const connection = mysql.createConnection({ host: '127.0.0.1', port: Number(process.env.PROBE_DEAD_PORT), user: 'probe' })
connection.on('error', () => undefined)
connection.query("SELECT * FROM users WHERE token = '${MYSQL_SECRET}'", () => {
  connection.destroy()
  console.log('app done')
})
`

/** The same query through the driver and through a second installed copy of it. */
const SECOND_COPY_APP = `
const { createRequire } = require('node:module')
const { join } = require('node:path')
const first = require('mysql2')
const second = createRequire(join(__dirname, 'second-copy', 'noop.cjs'))('mysql2')
if (first === second) throw new Error('the second copy resolved to the first')
for (const [mysql, statement] of [[first, '${MYSQL_STATEMENT}'], [second, '${SECOND_STATEMENT}']]) {
  const connection = mysql.createConnection({ host: '127.0.0.1', port: Number(process.env.PROBE_DEAD_PORT), user: 'probe' })
  connection.on('error', () => undefined)
  connection.query(statement, ['${MYSQL_EMAIL}', '${MYSQL_SECRET}'], () => {
    connection.destroy()
    console.log('app done')
  })
}
`

/**
 * Installs a copy of `mysql2` of its own path under the consumer, with its dependencies linked
 * beside it, as a nested dependency would be.
 */
function installSecondCopy(consumerDir, driverDirectory) {
  const modules = join(consumerDir, 'second-copy', 'node_modules')
  const source = realpathSync(driverDirectory)
  mkdirSync(modules, { recursive: true })
  cpSync(source, join(modules, 'mysql2'), { recursive: true })
  const { dependencies } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  for (const name of Object.keys(dependencies)) {
    mkdirSync(dirname(join(modules, name)), { recursive: true })
    symlinkSync(realpathSync(join(source, '..', name)), join(modules, name), 'dir')
  }
}

/** The `db.query.text` of every exported span, from the OTLP/JSON bodies, one per line. */
function exportedStatements(body) {
  return body
    .split('\n')
    .filter((line) => line !== '')
    .flatMap((line) => JSON.parse(line).resourceSpans ?? [])
    .flatMap((resource) => resource.scopeSpans)
    .flatMap((scope) => scope.spans)
    .flatMap((span) => span.attributes)
    .filter((attribute) => attribute.key === 'db.query.text')
    .map((attribute) => attribute.value.stringValue)
}

/**
 * The driver and a second installed copy of it, under the preload and under a host's own masking
 * hook: every statement is exported with its placeholders.
 */
async function runSecondCopyProof({ consumerDir, packageName, require, run, failures }) {
  installSecondCopy(consumerDir, installed(require, 'mysql2').entryDirectory)
  writeFileSync(join(consumerDir, 'mysql2-copies-app.cjs'), SECOND_COPY_APP)
  writeFileSync(
    join(consumerDir, 'mask-hook-preload.mjs'),
    `const { startTelemetry, shutdownTelemetry } = await import('${packageName}')\n` +
      `const maskStatementHook = (statement) => '${HOST_MARK} ' + statement\n` +
      `await startTelemetry({ env: process.env, instrumentations: { overrides: { '${MYSQL2_SCOPE}': { maskStatementHook } } } })\n` +
      `process.once('beforeExit', () => { void shutdownTelemetry() })\n`
  )
  const scenarios = [
    ['the preload', `${packageName}/register`, ''],
    ['a host maskStatementHook', './mask-hook-preload.mjs', `${HOST_MARK} `]
  ]
  for (const [label, preload, mark] of scenarios) {
    const result = await run(['--import', preload, 'mysql2-copies-app.cjs'], {
      PROBE_DEAD_PORT: String(await closedPort())
    })
    const statements = exportedStatements(result.body)
    const missing = [MYSQL_STATEMENT, SECOND_STATEMENT].filter(
      (statement) => !statements.includes(mark + statement)
    )
    if (result.code !== 0 || missing.length > 0) {
      failures.push(
        `mysql2 second copy, ${label}: exit ${result.code}, not exported as expected: ${missing.join(' | ')} ${result.output.trim().slice(0, 300)}`
      )
    } else if (result.body.includes(MYSQL_SECRET) || result.body.includes(MYSQL_EMAIL)) {
      failures.push(`mysql2 second copy, ${label}: a bound value reached db.query.text`)
    } else {
      console.log(`  ✓ mysql2, second installed copy, ${label}: placeholders only, no bound value`)
    }
  }
}

/** @returns {Promise<number>} A port that was free a moment ago and has nothing listening now. */
async function closedPort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Reads `major.minor.patch` out of a version string. */
function parts(version) {
  return version.split('.').map((part) => Number.parseInt(part, 10))
}

/** Compares two numeric version triples: negative, zero or positive. */
function compare(
  [leftMajor = 0, leftMinor = 0, leftPatch = 0],
  [rightMajor = 0, rightMinor = 0, rightPatch = 0]
) {
  return leftMajor - rightMajor || leftMinor - rightMinor || leftPatch - rightPatch
}

/**
 * Reads the version of an installed package, and the directory its entry point lives in.
 *
 * @param {NodeRequire} require - A require anchored in the consumer.
 * @param {string} name - The package name.
 */
function installed(require, name) {
  const entry = require.resolve(name)
  let directory = dirname(entry)
  while (directory !== dirname(directory)) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      if (manifest.name === name)
        return { version: manifest.version, entryDirectory: dirname(entry) }
    } catch {
      // No manifest in this directory: keep walking up.
    }
    directory = dirname(directory)
  }
  throw new Error(`no package.json named ${name} above ${entry}`)
}

/**
 * Runs the database proofs against the package installed under `consumerDir`.
 *
 * @param {object} options - What the scenarios need.
 * @param {string} options.consumerDir - The consumer the tarball is unpacked in.
 * @param {string} options.packageName - The package under test.
 * @param {(args: string[], env?: Record<string, string>) => Promise<{ code: number, output: string, body: string }>} options.run - Runs one child process against the receiver.
 * @param {string[]} options.failures - Collects the failed assertions.
 * @param {string[]} options.redisHellos - The protocol versions clients asked the fake Redis for, in order.
 * @returns {Promise<void>} Resolves when every proof ran.
 */
export async function runDatabaseProofs({ consumerDir, packageName, run, failures, redisHellos }) {
  const require = createRequire(join(consumerDir, 'noop.cjs'))
  writeFileSync(join(consumerDir, 'node-redis-app.cjs'), NODE_REDIS_APP)
  writeFileSync(join(consumerDir, 'mysql2-app.cjs'), MYSQL2_APP)
  writeFileSync(join(consumerDir, 'mysql2-inline-app.cjs'), MYSQL2_INLINE_APP)
  // The explicit opt-out, through the programmatic API: the preload reads only environment variables.
  // A programmatic start installs no flush of its own, so this one flushes when the process runs out
  // of work, as the preload does.
  writeFileSync(
    join(consumerDir, 'unsafe-redis-preload.mjs'),
    `const { startTelemetry, shutdownTelemetry } = await import('${packageName}')\n` +
      `await startTelemetry({ env: process.env, unsafe: { disableRedisArgumentRedaction: true } })\n` +
      `process.once('beforeExit', () => { void shutdownTelemetry() })\n`
  )
  const register = `${packageName}/register`

  await runNodeRedisProof({ run, failures, register, resp: 2, redisHellos })
  // redis 6 makes RESP3 the default protocol. The instrumentation and the span-end redaction sit above
  // the wire, so the same checks are run again with a client that negotiated RESP3.
  await runNodeRedisProof({ run, failures, register, resp: 3, redisHellos })

  await runMysql2Proof({ require, run, failures, register })
  await runSecondCopyProof({ consumerDir, packageName, require, run, failures })
}

/**
 * The node-redis proof and its negative control, with a client that speaks `resp`. The fake Redis
 * records the protocol a client asked for, so the proof shows the protocol it claims to have run.
 */
async function runNodeRedisProof({ run, failures, register, resp, redisHellos }) {
  const label = `RESP${resp}`
  const env = { PROBE_RESP: String(resp) }
  /** Runs the app and reports whether the fake Redis was asked for RESP3 during it. */
  const runAndCheckProtocol = async (args, what) => {
    const seen = redisHellos.length
    const result = await run(args, env)
    const asked = redisHellos.slice(seen).includes('3')
    if (asked !== (resp === 3)) {
      failures.push(
        `node-redis app ${what} (${label}): the client ${asked ? 'asked' : 'did not ask'} for RESP3, so this run did not use ${label}`
      )
    }
    return result
  }

  const redis = await runAndCheckProtocol(
    ['--import', register, 'node-redis-app.cjs'],
    'with the preload'
  )
  const before = failures.length
  const redisCheck = (ok, message) => {
    if (!ok) failures.push(`node-redis app with the preload (${label}): ${message}`)
  }
  redisCheck(
    redis.code === 0,
    `the application exited ${redis.code}: ${redis.output.trim().slice(0, 300)}`
  )
  redisCheck(
    redis.body.includes(REDIS_SCOPE),
    'no span from the redis instrumentation was exported'
  )
  redisCheck(
    !redis.body.includes(NODE_REDIS_SECRET),
    'the EVAL argument appears in the exported body'
  )
  redisCheck(!redis.body.includes(NODE_REDIS_KEY), 'the key appears in the exported body')
  redisCheck(redis.body.includes('"EVAL"'), 'the command name was not kept')
  if (failures.length === before) {
    console.log(
      `  ✓ node-redis app (${label}): spans exported with no active request, no argument or key, command name kept`
    )
  }

  const open = await runAndCheckProtocol(
    ['--import', './unsafe-redis-preload.mjs', 'node-redis-app.cjs'],
    'with the explicit opt-out'
  )
  const openBefore = failures.length
  if (!open.body.includes(NODE_REDIS_SECRET) || !open.body.includes(NODE_REDIS_KEY)) {
    failures.push(
      `node-redis app with the explicit opt-out (${label}): the planted values are not exported, so the control proves nothing`
    )
  }
  if (failures.length === openBefore) {
    console.log(
      `  ✓ negative control, node-redis (${label}) with disableRedisArgumentRedaction: the planted values are exported`
    )
  }
}

/** The mysql2 canary, its negative control and the range check. */
async function runMysql2Proof({ require, run, failures, register }) {
  // `instrumentation-mysql2` is a dependency of the auto-instrumentation bundle, not of the consumer,
  // so it is resolved from the bundle's own location.
  const bundleRequire = createRequire(require.resolve('@opentelemetry/auto-instrumentations-node'))
  const instrumentation = installed(bundleRequire, MYSQL2_SCOPE)
  const driver = installed(require, 'mysql2')
  const [major, minor] = parts(instrumentation.version)
  const driverVersion = parts(driver.version)
  const inRange =
    major === MEASURED.instrumentation[0] &&
    minor === MEASURED.instrumentation[1] &&
    compare(driverVersion, MEASURED.mysql2.from) >= 0 &&
    compare(driverVersion, MEASURED.mysql2.to) <= 0
  if (!inRange) {
    failures.push(
      `mysql2 proof: instrumentation-mysql2 ${instrumentation.version} with mysql2 ${driver.version} is outside the measured range ` +
        '(instrumentation-mysql2 0.73.x with mysql2 2.3.3 to 3.27.0). Measure again whether a bound value reaches ' +
        'db.query.text, then update MEASURED here and the sentence in the README'
    )
    return
  }

  const result = await run(['--import', register, 'mysql2-app.cjs'], {
    PROBE_DEAD_PORT: String(await closedPort())
  })
  const before = failures.length
  if (result.code !== 0) {
    failures.push(
      `mysql2 app with the preload: exited ${result.code}: ${result.output.trim().slice(0, 300)}`
    )
  }
  if (!result.body.includes(MYSQL2_SCOPE)) {
    failures.push(
      'mysql2 app with the preload: no span from the mysql2 instrumentation was exported'
    )
  }
  if (!result.body.includes(MYSQL_STATEMENT)) {
    failures.push(
      `mysql2 app with the preload: the statement text "${MYSQL_STATEMENT}" was not exported`
    )
  }
  if (result.body.includes(MYSQL_SECRET) || result.body.includes(MYSQL_EMAIL)) {
    failures.push(
      'mysql2 app with the preload: a bound value reached db.query.text although statement masking is on. ' +
        'Check the maskStatement entry in buildInstrumentationConfig against this instrumentation version'
    )
  }
  if (failures.length === before) {
    console.log('  ✓ mysql2 app: the statement is exported with its placeholders, no bound value')
  }

  // The control: the same exporter path with a value written into the statement text. Under this
  // generation a bound value is never formatted into the text, so the only way a value reaches
  // `db.query.text` is an inline literal, which the library records as written. If this stops
  // exporting the literal, the proof above is no longer measuring the path a leak would take.
  const inline = await run(['--import', register, 'mysql2-inline-app.cjs'], {
    PROBE_DEAD_PORT: String(await closedPort())
  })
  if (inline.body.includes(MYSQL_SECRET)) {
    console.log(
      '  ✓ negative control, mysql2 app with a value written into the statement: the value is exported'
    )
  } else {
    failures.push(
      `mysql2 control: an inline value in the statement text did not reach the exported spans (exit ${inline.code}). ` +
        'The proof above can no longer fail. Re-measure the leak shape'
    )
  }
}
