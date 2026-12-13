/**
 * @fileoverview The rule for a recorded Redis statement, shared by the export side and the read side
 * so the two cannot drift.
 * @layer sdk
 *
 * It imports only the primordials.
 */
import { NativeSet } from './primordials'

/** The attributes that hold a database statement. */
export const STATEMENT_KEYS = new NativeSet(['db.statement', 'db.query.text'])

/** A Redis command name, such as `SET` or `JSON.SET`. */
const COMMAND_NAME = /^[A-Za-z][\w.-]*$/

/**
 * Tells whether a set of attributes declares Redis as its database system.
 *
 * @param all - Attributes by name.
 * @returns True when `db.system` or `db.system.name` is Redis, in any case.
 */
export function declaresRedis(all: Readonly<Record<string, unknown>>): boolean {
  return [all['db.system'], all['db.system.name']].some(
    (system) => typeof system === 'string' && system.toLowerCase() === 'redis'
  )
}

/**
 * Reduces a Redis statement to its command name.
 *
 * @param statement - The recorded statement.
 * @returns The first word, or nothing when that word does not look like a command name.
 */
export function redisCommandName(statement: string): string | undefined {
  const command = statement.trim().replace(/\s[\s\S]*/, '')
  return command === '' || COMMAND_NAME.test(command) ? command : undefined
}
