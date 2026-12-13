/**
 * @fileoverview Type guards over the number primordials, so a check reads as one condition.
 * @layer admin
 */
import { isFiniteNumber, isInteger } from '../sdk/primordials'

/**
 * @param value - Any value.
 * @returns True for a finite number; any other kind of value is refused by `Number.isFinite`.
 */
export function isFiniteValue(value: unknown): value is number {
  return isFiniteNumber(value)
}

/**
 * @param value - Any value.
 * @returns True for an integer number; any other kind of value is refused by `Number.isInteger`.
 */
export function isIntegerValue(value: unknown): value is number {
  return isInteger(value)
}
