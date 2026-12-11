/**
 * @fileoverview The only paths this surface ever requests from the trace store, all read-only.
 * @layer admin
 *
 * The read-only gate checks that every request URL derives from these constants.
 */

/** Trace search by TraceQL. */
export const SEARCH_PATH = '/api/search'

/** Values of the service name, for the service list. */
export const SERVICE_VALUES_PATH = '/api/v2/search/tag/resource.service.name/values'

/** One trace by its 32-character id; the id is appended. */
export const TRACE_PATH = '/api/v2/traces/'

/** Readiness probe. */
export const READY_PATH = '/ready'
