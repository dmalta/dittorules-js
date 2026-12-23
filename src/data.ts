import { DataError, Limit } from './errors.ts'
import { Glob, idBelow, type Pattern } from './paths.ts'
import { trimInvisible } from './unicode.ts'
import { isContainer, type Container, type Value } from './values.ts'

/** Levels of lists and objects. The deepest JSON that PHP reads by default. */
export const MAX_DEPTH = 511

/**
 * Every place in the data gets a name, such as `items.0.sku`, so one long key above many values would fill the memory.
 * This limits the characters of all names together, not counting the first 200 of each.
 */
const LONG_NAME = 200
const MAX_LONG_NAMES = 10_000_000

/** Laravel never trims these fields. */
const NEVER_TRIMMED = new Set(['password', 'password_confirmation', 'current_password'])

/** How text is cleaned before validation, or false to leave it as it is. */
export type Cleaning = false | { except: Pattern[] }

interface Place {
  parent: Place | undefined
  key: string
  source: object
  copy: Container
  depth: number
  /** The path as one text, only for `except`. Built once, because many texts can be in the same place. */
  id: string | undefined
  /** Characters of all keys that lead here. */
  nameLength: number
}

/**
 * Copies the input, so that a run may change its copy. On the way it checks that the input is JSON-like and cleans text:
 * first Laravel's `TrimStrings`, then `ConvertEmptyStringsToNull`.
 * Differs from Laravel: there these two are middleware, outside the validator. A loop, because recursion would fail on deep input.
 */
export function prepare(input: unknown, cleaning: Cleaning): Container {
  const except = cleaning ? cleaning.except.map((pattern) => new Glob(pattern)) : []

  const clean = (text: string, place: Place, key: string): string | null => {
    if (!text.isWellFormed()) throw new DataError(`${describe(place, key)} has broken Unicode text`)
    if (!cleaning) return text
    const id = except.length > 0 ? idBelow(place.id, key) : ''
    const keep = (!place.parent && NEVER_TRIMMED.has(key)) || except.some((glob) => glob.matches(id))
    return (keep ? text : trimInvisible(text)) || null
  }

  if (!isPlain(input)) throw new DataError('The data must be an object or a list')
  const root: Place = { parent: undefined, key: '', source: input, copy: Array.isArray(input) ? [] : {}, depth: 1, id: undefined, nameLength: 0 }
  const pending = [root]
  const longNames = new Limit(MAX_LONG_NAMES, 'The data has too many values under long keys')

  const convert = (value: unknown, place: Place, key: string): Value => {
    if (typeof value === 'string') return clean(value, place, key)
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (!isPlain(value)) throw new DataError(`${describe(place, key)} is not a JSON value`)
    if (place.depth === MAX_DEPTH) throw new DataError(`The data is nested deeper than ${MAX_DEPTH} levels`)
    const copy = Array.isArray(value) ? [] : {}
    pending.push({ parent: place, key, source: value, copy, depth: place.depth + 1, id: undefined, nameLength: place.nameLength + key.length })
    return copy
  }

  for (let place = pending.pop(); place; place = pending.pop()) {
    const { source, copy, parent } = place
    if (except.length > 0 && parent) place.id = idBelow(parent.id, place.key)
    if (place.nameLength > LONG_NAME) longNames.add((place.nameLength - LONG_NAME) * Object.keys(source).length)
    if (Array.isArray(source)) {
      for (let i = 0; i < source.length; i++) (copy as Value[]).push(convert(source[i] ?? null, place, String(i)))
      continue
    }
    for (const key of Object.keys(source)) {
      const value = (source as Record<string, unknown>)[key]
      if (value === undefined) continue
      if (!key.isWellFormed()) throw new DataError('A key in the data has broken Unicode text')
      setKey(copy, key, convert(value, place, key))
    }
  }
  return root.copy
}

/** Adds a key, also one with a special meaning in JS such as `__proto__`. */
export function setKey(container: object, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(container, key, { value, enumerable: true, configurable: true, writable: true })
  else (container as Record<string, unknown>)[key] = value
}

function isPlain(value: unknown): value is object {
  return isContainer(value) && (Array.isArray(value) || Object.prototype.toString.call(value) === '[object Object]')
}

function pathOf(place: Place): string[] {
  const path: string[] = []
  for (let at = place; at.parent; at = at.parent) path.unshift(at.key)
  return path
}

function describe(place: Place, key: string): string {
  return `"${[...pathOf(place), key].join('.')}"`
}
