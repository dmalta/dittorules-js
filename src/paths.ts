import { SchemaError } from './errors.ts'
import { child, hasKey, isContainer, keysOf, type Value } from './values.ts'

/** The keys that lead to a value. `items.0.sku` is `['items', '0', 'sku']`. */
export type Path = string[]
/** A path from the rules, where null stands for `*`. */
export type Pattern = (string | null)[]

export type Match = { path: Path; value: Value | undefined }

/** Joins keys into one text. Input can never contain it, because broken Unicode is refused. */
const SEPARATOR = '\ud800'

/**
 * Reads a dotted name from the rules. `\.` and `\*` stand for the characters themselves.
 * Differs from Laravel: `*` must be a whole part of the name, and empty parts are refused.
 */
export function parsePath(name: string): Pattern {
  if (!name.isWellFormed()) throw new SchemaError('A field name has broken Unicode text')
  const segments = splitName(name)
  return segments.map((segment) => {
    if (segment === '*') return null
    if (segment === '') throw new SchemaError(`"${name}" is not a valid field name: a part of it is empty`)
    if (/(?<!\\)\*/.test(segment)) throw new SchemaError(`"${name}" is not a valid field name: * must stand alone between dots`)
    return segment.replace(/\\([.*])/g, '$1')
  })
}

function splitName(name: string): string[] {
  const segments = ['']
  for (let i = 0; i < name.length; i++) {
    if (name[i] === '.') segments.push('')
    else {
      const escaped = name[i] === '\\' && (name[i + 1] === '.' || name[i + 1] === '*')
      segments[segments.length - 1] += escaped ? name[i]! + name[++i]! : name[i]!
    }
  }
  return segments
}

export function idOf(path: Path): string {
  return path.join(SEPARATOR)
}

/** The name that people see in errors. */
export function nameOf(path: Path): string {
  return path.join('.')
}

export function countStars(pattern: Pattern): number {
  return pattern.filter((segment) => segment === null).length
}

export function tooManyStars(name: string): string {
  return `"${name}" has more * than the field itself, so it is not clear which element it means`
}

/** True when both names can stand for the same field. */
export function canMeet(a: Pattern, b: Pattern): boolean {
  return a.length === b.length && a.every((segment, i) => segment === null || b[i] === null || segment === b[i])
}

/** Fills each `*` with the key that the field has there. */
export function resolve(pattern: Pattern, keys: string[]): Path {
  if (countStars(pattern) > keys.length) throw new SchemaError(tooManyStars(pattern.map((segment) => segment ?? '*').join('.')))
  let next = 0
  return pattern.map((segment) => segment ?? keys[next++]!)
}

/** The keys that `*` stands for in this path. */
export function wildcardKeys(pattern: Pattern, path: Path): string[] {
  return path.filter((_, i) => pattern[i] === null)
}

/** Undefined when there is nothing at this path. */
export function lookup(data: Value, path: Path): Value | undefined {
  let value = data
  for (const key of path) {
    if (!isContainer(value) || !hasKey(value, key)) return undefined
    value = child(value, key)
  }
  return value
}

/**
 * All places that a pattern stands for. Keys after the last `*` may be missing from the data, and then the value is
 * undefined: that is how `items.*.sku` with `required` finds the items without a `sku`.
 */
export function matches(data: Value, pattern: Pattern): Match[] {
  let found: Match[] = [{ path: [], value: data }]
  for (const segment of pattern) {
    const next: Match[] = []
    for (const { path, value } of found) {
      if (segment !== null) {
        const known = value !== undefined && isContainer(value) && hasKey(value, segment)
        next.push({ path: [...path, segment], value: known ? child(value, segment) : undefined })
      } else if (value !== undefined && isContainer(value)) {
        for (const key of keysOf(value)) next.push({ path: [...path, key], value: child(value, key) })
      }
    }
    found = next
  }
  return found
}

/** All values without children of their own, as Laravel's `Arr::dot` gives them. */
export function* leaves(data: Value, path: Path): Generator<{ id: string; value: Value }> {
  const start = lookup(data, path)
  if (start === undefined) return
  const pending: { id: string | undefined; value: Value }[] = [{ id: path.length > 0 ? idOf(path) : undefined, value: start }]
  for (let item = pending.pop(); item; item = pending.pop()) {
    const keys = isContainer(item.value) ? keysOf(item.value) : []
    if (keys.length === 0) yield { id: item.id ?? '', value: item.value }
    for (let i = keys.length - 1; i >= 0; i--) {
      const id = item.id === undefined ? keys[i]! : item.id + SEPARATOR + keys[i]!
      pending.push({ id, value: child(item.value as Value[], keys[i]!) })
    }
  }
}

/** Laravel's `Str::is` on paths: each `*` matches any text, also across dots. */
export class Glob {
  private readonly parts: string[]

  constructor(pattern: Pattern) {
    this.parts = pattern.map((segment) => segment ?? '\0').join(SEPARATOR).split('\0')
  }

  matches(id: string): boolean {
    const { parts } = this
    if (parts.length === 1) return id === parts[0]
    const last = parts.at(-1)!
    if (!id.startsWith(parts[0]!) || !id.endsWith(last)) return false
    let at = parts[0]!.length
    for (const part of parts.slice(1, -1)) {
      const found = id.indexOf(part, at)
      if (found < 0) return false
      at = found + part.length
    }
    return at + last.length <= id.length
  }
}
