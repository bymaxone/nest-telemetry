/**
 * @fileoverview The read surface: search, trace by id, service list and config with readiness.
 * @layer admin
 *
 * Every request is validated here first, so an invalid or over-bound query costs the store
 * nothing, and every answer is rebuilt by the normalizer, so nothing the store sends reaches a
 * caller unread.
 */
import { isArray, keys, toText } from '../sdk/primordials'
import { ADMIN_CEILINGS, type ResolvedAdminOptions } from './admin-options'
import { defaultSearchLimit, parseSearchQuery, type SearchTracesQuery } from './search-query'
import { StoreClient } from './store-client'
import { READY_PATH, SEARCH_PATH, SERVICE_VALUES_PATH, TRACE_PATH } from './store-paths'
import { normalizeSearch, normalizeServices, normalizeTrace } from './trace-normalize'
import { TraceQueryException } from './trace-query.exception'
import type { AdminConfigView, TraceSummary, TraceView } from './trace-types'

/** The range of a service list. */
export interface ListServicesQuery {
  readonly from: number
  readonly to: number
}

/** Most service names one list returns. */
export const MAX_SERVICE_NAMES = 200

const TRACE_ID = /^[0-9a-fA-F]{32}$/

/** Read-only queries over the trace store. */
export class TraceQueryService {
  private readonly client: StoreClient

  /** @param options - The resolved module options. */
  constructor(private readonly options: ResolvedAdminOptions) {
    this.client = new StoreClient(options)
  }

  /**
   * Searches traces in a bounded time range.
   *
   * @param query - The filters; unknown keys are refused.
   * @param signal - Aborting it cancels the request.
   * @returns The summaries in store order.
   * @throws {TraceQueryException} For an invalid or over-bound query, or a store failure.
   */
  async searchTraces(query: SearchTracesQuery, signal?: AbortSignal): Promise<TraceSummary[]> {
    const parsed = parseSearchQuery(query, this.options)
    const params: Record<string, string> = {
      q: parsed.filter,
      start: toText(parsed.startSeconds),
      end: toText(parsed.endSeconds),
      limit: toText(parsed.limit),
      spss: '1'
    }
    if (parsed.minDurationMs !== undefined) params['minDuration'] = `${parsed.minDurationMs}ms`
    if (parsed.maxDurationMs !== undefined) params['maxDuration'] = `${parsed.maxDurationMs}ms`
    const body = await this.client.getJson(SEARCH_PATH, params, { signal })
    return normalizeSearch(body, query.status === 'error', keys(this.options.selector).length > 0)
  }

  /**
   * Reads one trace, scoped by the selector.
   *
   * @param traceId - 32 hexadecimal characters.
   * @param signal - Aborting it cancels the request.
   * @returns The spans in scope.
   * @throws {TraceQueryException} `telemetry.trace_not_found` for a missing, still-ingesting or
   *   out-of-scope trace alike; `telemetry.invalid_query` for a malformed id.
   */
  async getTrace(traceId: string, signal?: AbortSignal): Promise<TraceView> {
    if (typeof traceId !== 'string' || !TRACE_ID.test(traceId)) {
      throw new TraceQueryException('telemetry.invalid_query', { parameter: 'traceId' })
    }
    const id = traceId.toLowerCase()
    const body = await this.client.getJson(
      `${TRACE_PATH}${id}`,
      {},
      {
        notFoundIsUndefined: true,
        signal
      }
    )
    const view = normalizeTrace(body, id, this.options)
    if (view === undefined) throw new TraceQueryException('telemetry.trace_not_found')
    return view
  }

  /**
   * Lists the service names seen in a bounded time range.
   *
   * @param query - The range.
   * @param signal - Aborting it cancels the request.
   * @returns Sorted unique names, in the selector's scope.
   * @throws {TraceQueryException} For an invalid or over-bound range, or a store failure.
   */
  async listServices(query: ListServicesQuery, signal?: AbortSignal): Promise<string[]> {
    const isObject = typeof query === 'object' && query !== null && !isArray(query)
    if (isObject && keys(query).some((key) => key !== 'from' && key !== 'to')) {
      throw new TraceQueryException('telemetry.invalid_query', { parameter: 'query' })
    }
    // The store echoes a `service.name` condition back without reading data, so that equality
    // is applied here to the names it lists.
    const { 'service.name': selected, ...selector } = this.options.selector
    const parsed = parseSearchQuery(isObject ? { from: query.from, to: query.to } : query, {
      ...this.options,
      selector
    })
    const params: Record<string, string> = {
      start: toText(parsed.startSeconds),
      end: toText(parsed.endSeconds)
    }
    // A limit would let the store cut the selected name off before it is matched.
    if (selected === undefined) params['limit'] = toText(MAX_SERVICE_NAMES)
    if (parsed.filter !== '{ }') params['q'] = parsed.filter
    const body = await this.client.getJson(SERVICE_VALUES_PATH, params, { signal })
    return normalizeServices(body, MAX_SERVICE_NAMES, selected)
  }

  /**
   * Reports the bounds and probes the store's readiness endpoint.
   *
   * @param signal - Aborting it cancels the probe.
   * @returns The configured bounds in force and whether the store answers; never a throw for the store, and
   *   never the store address, the credential or a selector value.
   */
  async describeConfig(signal?: AbortSignal): Promise<AdminConfigView> {
    const { options } = this
    return {
      isStoreConfigured: options.storeUrl !== undefined,
      isStoreReachable: await this.probe(signal),
      selectorKeys: keys(options.selector),
      retentionHours: options.retentionHours ?? null,
      maxWindowMs: options.maxWindowMs,
      maxLimit: options.maxLimit,
      defaultLimit: defaultSearchLimit(options.maxLimit),
      maxSpans: options.maxSpans,
      maxAttributes: options.maxAttributes,
      maxAttributeValueChars: options.maxAttributeValueChars,
      maxEvents: options.maxEvents,
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      includeExceptionStacks: options.includeExceptionStacks,
      ceilings: ADMIN_CEILINGS
    }
  }

  /**
   * @param signal - Aborting it cancels the request.
   * @returns True when the store answers ready; false for every failure, never a throw.
   */
  private async probe(signal: AbortSignal | undefined): Promise<boolean> {
    try {
      await this.client.getText(READY_PATH, {}, { signal })
      return true
    } catch {
      return false
    }
  }
}
