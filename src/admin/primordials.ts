/**
 * @fileoverview The built-ins the trace query reads, captured when the module loads.
 * @layer admin
 *
 * They live beside the query and not in `sdk/primordials` so that a bundle that never
 * reads a trace does not carry them or read these globals at load. The same rule holds
 * as there: nothing in `src/admin` reads a global binding after this module loaded.
 */

/** `TypeError`, for a configuration the module refuses when it registers. */
export const NativeTypeError = TypeError

/** `URL`, the constructor. */
export const NativeURL = URL

/** `URLSearchParams`, the constructor. */
export const NativeURLSearchParams = URLSearchParams

/** `URLSearchParams.prototype.toString`, called through `apply`: a replaced one could drop the selector. */
export const searchParamsToString = URLSearchParams.prototype.toString

/** `TextDecoder`, the constructor. */
export const NativeTextDecoder = TextDecoder

/** `Map`, the constructor. */
export const NativeMap = Map

/** `Math.floor`. */
export const floor = Math.floor

/** `Math.ceil`. */
export const ceil = Math.ceil

/** `Math.min`. */
export const min = Math.min

/** `Number.isSafeInteger`. */
export const isSafeInteger = Number.isSafeInteger

/** `BigInt`, which turns a decimal text into a big integer. */
export const toBigInt = BigInt

/** `Buffer.concat`. */
export const concatBuffers = Buffer.concat

/** `Buffer.from`. */
export const bufferFrom = Buffer.from

/** `JSON.parse`. */
export const parseJson = JSON.parse

/** `Symbol.for`. */
export const symbolFor = Symbol.for

/** The global `fetch`, as it was when this module loaded: the trace query calls it when no `fetch` was injected. */
export const globalFetch = fetch

/** `AbortSignal.timeout`. */
export const timeoutSignal = AbortSignal.timeout

/** `AbortSignal.any`. */
export const anySignal = AbortSignal.any

/** `Date`, the constructor. */
export const NativeDate = Date

/** `Date.prototype.toISOString`, called through `apply`. */
export const toIsoString = Date.prototype.toISOString

/** The argument list of a call that takes none, typed so that nothing can be put in it. */
export const NO_ARGUMENTS: [] = []
