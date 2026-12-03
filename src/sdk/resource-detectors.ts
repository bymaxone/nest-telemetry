/**
 * @fileoverview Selection of the resource detectors, and removal of the process command line and the
 * host id from what they report.
 * @layer sdk
 *
 * The OTel SDK runs the process detector by default, and that detector reports the whole command
 * line of the process, and the host detector reports the machine identifier. Command-line arguments
 * are a common carrier of secrets and the machine identifier is a stable hardware id, so the library
 * runs its own selection and leaves both out unless the host opts in.
 */
import type { ResourceDetector } from '@opentelemetry/resources'

import { entries, fromEntries, NativeSet } from './primordials'

/** The detectors the OTel SDK knows by name in `OTEL_NODE_RESOURCE_DETECTORS`. */
export interface DetectorMap {
  readonly env: ResourceDetector
  readonly host: ResourceDetector
  readonly os: ResourceDetector
  readonly process: ResourceDetector
  readonly serviceinstance: ResourceDetector
}

/**
 * The attributes that carry the command line of the process. `process.command` is `argv[1]`, which
 * for `node -e code ARG` is the first argument.
 */
export const COMMAND_LINE_ATTRIBUTES = [
  'process.command_args',
  'process.command_line',
  'process.command'
] as const

/** The attribute that carries the machine identifier. */
export const HOST_ID_ATTRIBUTES = ['host.id'] as const

/** What the resource keeps of the two sensitive groups of attributes. */
export interface ResourceKeeps {
  /** Whether the process command line stays in the resource. */
  readonly keepCommandLine: boolean
  /** Whether `host.id`, the machine identifier, stays in the resource. */
  readonly keepHostId: boolean
}

/** The name of one of the detectors. */
type DetectorName = keyof DetectorMap

/**
 * What each name in `OTEL_NODE_RESOURCE_DETECTORS` selects. The OpenTelemetry specification names
 * `process`, `host` (the host and os attributes) and `service` (the instance id and the
 * environment); the SDK's `NodeSDK` class still accepts the older `os`, `serviceinstance` and
 * `env`. Both sets are accepted. A `Map`, so that no name can match a member of `Object.prototype`.
 */
const NAMED = new Map<string, readonly DetectorName[]>([
  ['process', ['process']],
  ['host', ['host', 'os']],
  ['os', ['os']],
  ['service', ['serviceinstance', 'env']],
  ['serviceinstance', ['serviceinstance']],
  ['env', ['env']]
])

/** The detectors the SDK runs when `OTEL_NODE_RESOURCE_DETECTORS` is unset, in its order. */
const DEFAULT_DETECTORS: readonly DetectorName[] = [
  'serviceinstance',
  'process',
  'host',
  'os',
  'env'
]

/** The detectors `all` selects, in the order of the SDK's own table. */
const ALL_DETECTORS: readonly DetectorName[] = ['host', 'os', 'serviceinstance', 'process', 'env']

/**
 * Wraps a detector so the named attributes are left out of what it reports.
 *
 * @param detector - The detector to wrap.
 * @param names - Attribute names to remove.
 * @returns A detector that reports everything the original does except those names.
 */
export function withoutAttributes(
  detector: ResourceDetector,
  names: readonly string[]
): ResourceDetector {
  return {
    detect: (config): ReturnType<ResourceDetector['detect']> => {
      const detected = detector.detect(config)
      return {
        ...detected,
        // Spreading an absent attribute map yields an empty one, so a detector that found nothing
        // needs no case of its own.
        attributes: fromEntries(
          entries({ ...detected.attributes }).filter(([name]) => !names.includes(name))
        )
      }
    }
  }
}

/**
 * Chooses the resource detectors, the way `OTEL_NODE_RESOURCE_DETECTORS` selects them for the SDK,
 * under the specification's names and the SDK's older ones.
 *
 * @param selection - The names in `OTEL_NODE_RESOURCE_DETECTORS`, or `undefined` when it is unset.
 * @param detectors - The detectors by name.
 * @param keeps - Which of the command line and the host id stay in the resource.
 * @returns The detectors to run, in order, each once. Unknown names are skipped, as the SDK skips them.
 */
export function selectResourceDetectors(
  selection: readonly string[] | undefined,
  detectors: DetectorMap,
  keeps: ResourceKeeps
): ResourceDetector[] {
  const available: DetectorMap = {
    ...detectors,
    process: keeps.keepCommandLine
      ? detectors.process
      : withoutAttributes(detectors.process, COMMAND_LINE_ATTRIBUTES),
    host: keeps.keepHostId ? detectors.host : withoutAttributes(detectors.host, HOST_ID_ATTRIBUTES)
  }
  if (selection?.includes('none') === true && !selection.includes('all')) {
    return []
  }
  let chosen: readonly DetectorName[] = DEFAULT_DETECTORS
  if (selection?.includes('all') === true) {
    chosen = ALL_DETECTORS
  } else if (selection !== undefined) {
    chosen = selection.flatMap((name) => NAMED.get(name) ?? [])
  }
  return [...new NativeSet(chosen)].map((name) => available[name])
}
