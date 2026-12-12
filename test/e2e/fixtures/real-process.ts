/**
 * @fileoverview E2E fixture that runs code in a real Node process: it bundles the SDK entry from its
 * source with the package's own bundler, so a child process runs the code under test without a `dist/`,
 * and it spawns a script with its own environment, which Jest's sandboxed `process.env` cannot model.
 * @layer e2e
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/** The root of this repository, from which the bundler and the peers resolve. */
const ROOT = join(__dirname, '..', '..', '..')

/** What a child process printed, and how it ended. */
export interface ChildResult {
  /** The lines the child wrote to its standard output. */
  readonly lines: string[]
  /** What the child wrote to its standard error. */
  readonly stderr: string
  /** The exit code, or `null` when the child was stopped. */
  readonly code: number | null
  /** The signal that stopped the child, or `null` when it exited. */
  readonly signal: NodeJS.Signals | null
}

/** A bundle of the SDK entry, built from the source for the child processes of one suite. */
export interface SdkBundle {
  /** The absolute path of the ES module a child can `require`. */
  readonly file: string
  /** Deletes the bundle. */
  remove(): void
}

/**
 * Bundles the SDK entry from its source with the bundler the package is built with, so a child
 * process runs the code under test without a `dist/` that the test job has not built.
 *
 * @param entry - The source file to bundle; the SDK entry by default.
 * @returns The bundle.
 */
export function bundleSdk(entry = 'src/sdk/index.ts'): SdkBundle {
  // Inside `node_modules`, so the native module loader finds the peers by walking up from the bundle,
  // and every tool that ignores `node_modules` ignores it too.
  const cache = join(ROOT, 'node_modules', '.cache')
  mkdirSync(cache, { recursive: true })
  const directory = mkdtempSync(join(cache, 'bymax-sdk-'))
  // A package scope of its own: the lookup stops at `node_modules`, so the root `type` is not seen.
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}')
  execFileSync(
    join(ROOT, 'node_modules', '.bin', 'tsup'),
    [
      entry,
      '--no-config',
      '--format',
      'esm',
      '--out-dir',
      directory,
      '--tsconfig',
      'tsconfig.build.json',
      '--target',
      'node26',
      '--external',
      '@opentelemetry/*'
    ],
    { cwd: ROOT, stdio: 'ignore' }
  )
  return {
    file: join(directory, `${basename(entry, '.ts')}.js`),
    remove: () => rmSync(directory, { recursive: true })
  }
}

/**
 * Runs a script in a real Node process, where the process environment inherits from the one root
 * prototype of the process, as a polluted production process does.
 *
 * @param script - The CommonJS source; it can `require` the bundle through `process.env.BUNDLE`.
 * @param environment - The own variables of the child.
 * @param timeoutMs - How long the child may run.
 * @returns What the child printed, and how it ended. A child that does not exit with 0 also has its
 * exit code, signal and standard error printed, so a failure shows why the child ended.
 */
export function runInRealProcess(
  script: string,
  environment: Record<string, string>,
  timeoutMs: number
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: ROOT,
      env: {
        PATH: process.env['PATH'] ?? '',
        NODE_PATH: join(ROOT, 'node_modules'),
        ...environment
      }
    })
    let text = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code !== 0) {
        process.stderr.write(
          `real process ended with code ${String(code)}, signal ${String(signal)}; stderr:\n${stderr}\n`
        )
      }
      resolve({ lines: text.split('\n').filter((line) => line !== ''), stderr, code, signal })
    })
  })
}
