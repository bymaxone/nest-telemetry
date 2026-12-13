/**
 * @fileoverview Proves the built `./admin` subpath against a real Tempo: it sends two traces, one with
 * a root from another service, over OTLP/HTTP, waits for the store to index them, then reads them back through the public module and
 * checks the refusals that depend on what the store returns. The jest end-to-end suites stay hermetic;
 * this is the check that a fixture could not make.
 *
 * Usage: `node scripts/admin-tempo-proof.mjs <tempo-http-url> <otlp-http-url>`, for example
 * `node scripts/admin-tempo-proof.mjs http://127.0.0.1:13200 http://127.0.0.1:14318`, after `pnpm build`.
 * @layer scripts
 */
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import 'reflect-metadata'
import { Test } from '@nestjs/testing'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const { BymaxTelemetryAdminModule, TraceQueryService } = await import(
  join(ROOT, 'dist', 'admin', 'index.mjs')
)

const [storeUrl, otlpUrl] = process.argv.slice(2)
if (storeUrl === undefined || otlpUrl === undefined) {
  console.error('usage: node scripts/admin-tempo-proof.mjs <tempo-http-url> <otlp-http-url>')
  process.exit(2)
}

const SERVICE = 'admin-proof-service'
const WAIT_MS = 120_000
const failures = []

/** Records one assertion. */
function check(label, condition) {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}`)
  if (!condition) failures.push(label)
}

/** Builds the service that the public module provides for the given options. */
async function serviceFor(options) {
  const app = await Test.createTestingModule({
    imports: [BymaxTelemetryAdminModule.forRoot(options)]
  }).compile()
  return app.get(TraceQueryService)
}

/** The code of the exception a call rejects with, or `undefined` when it resolves. */
async function codeOf(run) {
  try {
    await run()
  } catch (error) {
    return error.code
  }
  return undefined
}

/** Sends one trace of two spans: a server span with an event and an error child. */
async function ingest() {
  const traceId = randomBytes(16).toString('hex')
  const root = randomBytes(8).toString('hex')
  const child = randomBytes(8).toString('hex')
  const start = BigInt(Date.now() - 2000) * 1_000_000n
  const span = (spanId, parentSpanId, name, offsetMs, durationMs, extra = {}) => ({
    traceId,
    spanId,
    parentSpanId,
    name,
    kind: 2,
    startTimeUnixNano: String(start + BigInt(offsetMs) * 1_000_000n),
    endTimeUnixNano: String(start + BigInt(offsetMs + durationMs) * 1_000_000n),
    attributes: [
      { key: 'url.query', value: { stringValue: 'token=secret-value' } },
      { key: 'http.route', value: { stringValue: '/proof' } }
    ],
    ...extra
  })
  const body = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: SERVICE } }] },
        scopeSpans: [
          {
            scope: { name: 'admin-proof' },
            spans: [
              span(root, '', 'GET /proof', 0, 50),
              span(child, root, 'db query', 5, 20, {
                status: { code: 2, message: 'boom' },
                events: [
                  {
                    name: 'exception',
                    timeUnixNano: String(start + 10n * 1_000_000n),
                    attributes: [
                      { key: 'exception.type', value: { stringValue: 'Error' } },
                      { key: 'exception.stacktrace', value: { stringValue: 'at secret/path.js:1' } }
                    ]
                  }
                ]
              })
            ]
          }
        ]
      }
    ]
  }
  const response = await fetch(`${otlpUrl}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  check('the OTLP receiver accepted the trace', response.ok)
  return traceId
}

const traceId = await ingest()
const service = await serviceFor({ storeUrl })
check('the store answers /ready', (await service.describeConfig()).isStoreReachable === true)

const deadline = Date.now() + WAIT_MS
let hits = []
while (Date.now() < deadline) {
  hits = await service.searchTraces({
    from: Date.now() - 3_600_000,
    to: Date.now() + 60_000,
    service: SERVICE
  })
  if (hits.some((hit) => hit.traceId === traceId)) break
  await new Promise((resolve) => setTimeout(resolve, 5000))
}
check(
  'a search finds the ingested trace',
  hits.some((hit) => hit.traceId === traceId)
)

const named = async (name, extra = {}) => {
  const window = { from: Date.now() - 3_600_000, to: Date.now() + 60_000, service: SERVICE }
  const found = await service.searchTraces({ ...window, name, ...extra })
  return found.some((hit) => hit.traceId === traceId)
}
check('part of the root span name finds the trace', await named('/pro'))
check(
  'part of the root span name finds it beside a failing child span',
  await named('/pro', { status: 'error' })
)
check('a name only a child span has does not find it', !(await named('db query')))

const services = await service.listServices({
  from: Date.now() - 3_600_000,
  to: Date.now() + 60_000
})
check('the service list names the ingested service', services.includes(SERVICE))

const ghost = await serviceFor({ storeUrl, selector: { 'service.name': 'ghost-service' } })
const ghosts = await ghost.listServices({ from: Date.now() - 3_600_000, to: Date.now() + 60_000 })
check('a selected service.name with no data lists nothing', ghosts.length === 0)

const view = await service.getTrace(traceId)
check('the trace has both spans', view.spans.length === 2)
const text = JSON.stringify(view)
check('url.query is redacted', !text.includes('secret-value'))
check('the exception stack is dropped by default', !text.includes('secret/path.js'))

/** Sends a trace whose root belongs to another service and whose child belongs to this one. */
async function ingestForeignRoot() {
  const traceId = randomBytes(16).toString('hex')
  const root = randomBytes(8).toString('hex')
  const start = BigInt(Date.now() - 2000) * 1_000_000n
  const batch = (service, spanId, parentSpanId, name) => ({
    resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
    scopeSpans: [
      {
        spans: [
          {
            traceId,
            spanId,
            parentSpanId,
            name,
            kind: 2,
            startTimeUnixNano: String(start),
            endTimeUnixNano: String(start + 1_000_000n)
          }
        ]
      }
    ]
  })
  const response = await fetch(`${otlpUrl}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceSpans: [
        batch('foreign-root-service', root, '', 'GET /foreign-root'),
        batch(SERVICE, randomBytes(8).toString('hex'), root, 'own child')
      ]
    })
  })
  check('the OTLP receiver accepted the foreign-root trace', response.ok)
  return traceId
}

const foreignId = await ingestForeignRoot()
const own = await serviceFor({ storeUrl, selector: { 'service.name': SERVICE } })
const ownSearch = async (extra = {}) => {
  const window = { from: Date.now() - 3_600_000, to: Date.now() + 60_000 }
  return (await own.searchTraces({ ...window, ...extra })).find((hit) => hit.traceId === foreignId)
}
let foreignHit
const foreignDeadline = Date.now() + WAIT_MS
while (foreignHit === undefined && Date.now() < foreignDeadline) {
  foreignHit = await ownSearch()
  if (foreignHit === undefined) await new Promise((resolve) => setTimeout(resolve, 5000))
}
check(
  'a scoped summary of a trace with a foreign root has no root name or service',
  foreignHit?.rootName === null && foreignHit?.rootService === null
)
check(
  'a scoped name search does not match a foreign root',
  (await ownSearch({ name: 'foreign-root' })) === undefined
)
const ownView = JSON.stringify(await own.getTrace(foreignId))
check(
  'a scoped detail drops the foreign root',
  ownView.includes('own child') &&
    !ownView.includes('GET /foreign-root') &&
    !ownView.includes('foreign-root-service')
)

const scoped = await serviceFor({ storeUrl, selector: { 'service.name': 'some-other-service' } })
check(
  'a selector for another service answers trace_not_found',
  (await codeOf(() => scoped.getTrace(traceId))) === 'telemetry.trace_not_found'
)
check(
  'an unknown trace answers trace_not_found',
  (await codeOf(() => service.getTrace('0'.repeat(32)))) === 'telemetry.trace_not_found'
)
check(
  'a malformed id is refused before any request',
  (await codeOf(() => service.getTrace('not-an-id'))) === 'telemetry.invalid_query'
)
check(
  'a window above the bound is refused, not clamped',
  (await codeOf(() =>
    service.searchTraces({ from: Date.now() - 30 * 86_400_000, to: Date.now() })
  )) === 'telemetry.limit_exceeded'
)

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nadmin proof against a real store passed')
