/**
 * @fileoverview The one place that talks to the trace store: a bounded, read-only GET.
 * @layer admin
 *
 * Every store failure — a refused connection, a timeout, any status outside 2xx, a body that is
 * not JSON, a body above the byte cap — becomes `telemetry.store_unavailable`, with the original
 * error on `cause` and no store text in the message. The one exception a caller may ask for is a
 * 404, returned as `undefined`, so a trace read can answer with a typed not-found.
 */
import { apply, isFiniteNumber, toNumber } from '../sdk/primordials'
import type { AdminFetch, ResolvedAdminOptions } from './admin-options'
import {
  NativeTextDecoder,
  NativeURLSearchParams,
  anySignal,
  concatBuffers,
  globalFetch,
  parseJson,
  searchParamsToString,
  timeoutSignal
} from './primordials'
import { TraceQueryException } from './trace-query.exception'

/** What a request may be told beyond its path and query. */
export interface GetJsonOptions {
  /** Treat a 404 as an absent answer instead of a store failure. */
  readonly notFoundIsUndefined?: boolean
  /** The caller's signal; aborting it cancels the request. */
  readonly signal?: AbortSignal | undefined
}

/** Raised inside the client for a refused status or the crossed byte cap; mapped to `store_unavailable`. */
class StoreResponseError extends Error {}

/** Reads a response body, counting bytes as they arrive and cancelling at the cap. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = toNumber(response.headers.get('content-length'))
  if (isFiniteNumber(declared) && declared > maxBytes) {
    await response.body?.cancel()
    throw new StoreResponseError()
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new StoreResponseError()
    }
    chunks.push(value)
  }
  return new NativeTextDecoder().decode(concatBuffers(chunks))
}

/** A bounded, credentialed GET against the configured store. */
export class StoreClient {
  constructor(private readonly options: ResolvedAdminOptions) {}

  /**
   * Requests a constant path and parses the JSON answer.
   *
   * @param path - One of the constants in `store-paths`, with the trace id appended for a trace.
   * @param query - The query parameters.
   * @param extra - A 404 policy and the caller's signal.
   * @returns The parsed body, or `undefined` for an allowed 404.
   * @throws {TraceQueryException} `telemetry.not_configured` without a store address, otherwise
   *   `telemetry.store_unavailable`.
   */
  async getJson(
    path: string,
    query: Readonly<Record<string, string>>,
    extra: GetJsonOptions
  ): Promise<unknown> {
    const text = await this.getText(path, query, extra)
    if (text === undefined) return undefined
    try {
      return parseJson(text) as unknown
    } catch (cause) {
      throw new TraceQueryException('telemetry.store_unavailable', undefined, cause)
    }
  }

  /**
   * Requests a constant path and returns the bounded body text.
   *
   * @param path - One of the constants in `store-paths`, with the trace id appended for a trace.
   * @param query - The query parameters.
   * @param extra - A 404 policy and the caller's signal.
   * @returns The body, or `undefined` for an allowed 404.
   * @throws {TraceQueryException} `telemetry.not_configured` without a store address, otherwise
   *   `telemetry.store_unavailable`.
   */
  async getText(
    path: string,
    query: Readonly<Record<string, string>>,
    extra: GetJsonOptions
  ): Promise<string | undefined> {
    const { storeUrl, authorization, timeoutMs, maxResponseBytes } = this.options
    if (storeUrl === undefined) throw new TraceQueryException('telemetry.not_configured')
    const send: AdminFetch =
      this.options.fetch ?? ((url, init): ReturnType<AdminFetch> => globalFetch(url, init))
    const timeout = timeoutSignal(timeoutMs)
    const signal = extra.signal === undefined ? timeout : anySignal([timeout, extra.signal])
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (authorization !== undefined) headers['Authorization'] = authorization
    const search = apply(searchParamsToString, new NativeURLSearchParams(query), []) as string
    const url = `${storeUrl}${path}${search === '' ? '' : `?${search}`}`
    try {
      const response = await send(url, { headers, signal, redirect: 'error' })
      if (response.status === 404 && extra.notFoundIsUndefined === true) {
        await response.body?.cancel()
        return undefined
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new StoreResponseError()
      }
      return await readCapped(response, maxResponseBytes)
    } catch (cause) {
      throw new TraceQueryException('telemetry.store_unavailable', undefined, cause)
    }
  }
}
