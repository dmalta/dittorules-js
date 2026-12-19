import { foldCase } from './unicode.ts'
import { count, isContainer, numericParts, toBoolean, toText, type Value } from './values.ts'

/**
 * Lookup tables for `distinct` and `in_array`. They are built once per run, so the cost grows with the number of values,
 * not with its square. Only values without children are added, as in Laravel.
 */

/** A text that is the same for two values only when PHP's `===` says they are equal. Undefined for a filled list. */
export function strictKey(value: Value): string | undefined {
  if (isContainer(value)) return count(value) === 0 ? 'empty' : undefined
  return typeof value === 'string' ? `text:${value}` : `${typeof value}:${value}`
}

class Counter {
  private readonly counts = new Map<string, number>()

  add(key: string): void {
    this.counts.set(key, this.get(key) + 1)
  }

  get(key: string): number {
    return this.counts.get(key) ?? 0
  }
}

export type Comparison = 'loose' | 'strict' | 'ignore_case'

/** Counts how many values are equal to a given one. */
export class EqualityIndex {
  private readonly counter = new Counter()
  private readonly comparison: Comparison

  constructor(values: Iterable<Value>, comparison: Comparison) {
    this.comparison = comparison
    for (const value of values) {
      if (comparison === 'loose') this.addLoose(value)
      else {
        const key = comparison === 'strict' ? strictKey(value) : foldedKey(value)
        if (key !== undefined) this.counter.add(key)
      }
    }
  }

  countEqual(value: Value): number {
    if (this.comparison === 'loose') return this.countLoose(value)
    const key = this.comparison === 'strict' ? strictKey(value) : foldedKey(value)
    if (key === undefined) return 0
    // Laravel's pattern for ignore_case ends with $, which also allows a line break at the end.
    return this.counter.get(key) + (this.comparison === 'ignore_case' ? this.counter.get(`${key}\n`) : 0)
  }

  private addLoose(value: Value): void {
    const { counter } = this
    counter.add(toBoolean(value) ? 'truthy' : 'falsy')
    if (value === null || typeof value === 'boolean' || isContainer(value)) {
      counter.add(isContainer(value) ? 'empty' : String(value))
      return
    }
    const parts = numericParts(value)
    if (!parts) {
      counter.add(`text:${value}`)
      return
    }
    counter.add(`${parts.kind}:${parts.float}`)
    counter.add(`float of any kind:${parts.float}`)
    if (parts.kind === 'bigText') counter.add(`text:${parts.exact}`)
    else if (parts.kind !== 'float') counter.add(`exact:${parts.exact}`)
  }

  /** PHP's `==`, turned around: which groups of values are equal to this one? The groups never overlap. */
  private countLoose(value: Value): number {
    const { counter } = this
    if (value === true) return counter.get('truthy')
    if (value === false) return counter.get('falsy')
    if (value === null) {
      return counter.get('null') + counter.get('false') + counter.get('empty') + counter.get('text:') + counter.get('int:0')
    }
    const booleans = counter.get(String(toBoolean(value)))
    if (isContainer(value)) return count(value) > 0 ? booleans : booleans + counter.get('null') + counter.get('empty')
    const nulls = value === '' || value === 0 ? counter.get('null') : 0
    const parts = numericParts(value)
    if (!parts) return counter.get(`text:${value}`) + booleans + nulls
    const { kind, exact, float } = parts
    let same: number
    if (kind === 'float') same = counter.get(`float of any kind:${float}`)
    else if (kind === 'bigText') same = counter.get(`text:${exact}`) + counter.get(`float:${float}`) + counter.get(`int:${float}`)
    else {
      same = counter.get(`exact:${exact}`) + counter.get(`float:${float}`)
      if (kind === 'int') same += counter.get(`bigText:${float}`)
    }
    return same + booleans + nulls
  }
}

function foldedKey(value: Value): string | undefined {
  return isContainer(value) ? undefined : foldCase(toText(value))
}
