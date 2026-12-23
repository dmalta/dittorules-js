import type { Query } from './database.ts'
import { DateFormat, momentOf, parseDate, type Moment } from './dates.ts'
import { isEmail } from './email.ts'
import { SchemaError } from './errors.ts'
import * as formats from './formats.ts'
import { EqualityIndex, strictKey, type Comparison } from './indexes.ts'
import { Glob, leaves, matches, parsePath, type Path, type Pattern } from './paths.ts'
import { Pattern as Regex } from './regex.ts'
import { lowerCase, upperCase } from './unicode.ts'
import {
  Decimal, count, fitsInteger, hasKey, isBlank, isContainer, isList, isNumeric, isNumericText, keysOf, looseEquals,
  numericEquals, numericParts, strictEquals, textLength, toText, trim, type Value,
} from './values.ts'

/** All rules, ported from Laravel's `ValidatesAttributes` (what they check) and `ReplacesAttributes` (what messages say). */

/** One field during a run, as the rules see it. */
export interface Field {
  readonly path: Path
  /** The name that people see, such as `items.0.sku`. */
  readonly name: string
  /** The rules' name for the field, with `*`. */
  readonly pattern: Pattern
  readonly rules: FieldRules
  readonly present: boolean
  readonly value: Value
  readonly data: Value
  /** Seconds since 1970. */
  readonly now: number
  /** The value of another field. A `*` means the same element that this field is in. */
  get(field: Pattern): Value | undefined
  rulesOf(field: Pattern): FieldRules | undefined
  /**
   * Works something out from the value of another field. Reads a long text only once in a run, because every element of a
   * list can ask for it. The name says what it works out.
   */
  onceFrom<T>(other: Pattern, value: Value, name: string, build: () => T): T
  /** Builds something once per run. */
  once<T>(key: string, build: () => T): T
}

/** What some rules need to know about the other rules of a field. */
export interface FieldRules {
  readonly numeric: boolean
  readonly array: boolean
  readonly boolean: boolean
  readonly dateFormat: DateFormat | undefined
}

/** A question for the database, and what to make of the answer. */
export interface Question {
  query: Query
  passes(count: number): boolean
}

export type Check = (value: Value, field: Field) => boolean | Question

/**
 * Words for the placeholders of a message. A list is a set of words and the text between them.
 * `copied` marks text that comes from the value of another field, because a run limits how much of it messages repeat.
 */
export type Words = Record<string, string | { items: string[]; separator: string; copied?: true }>

/** Turns names and values into words in the language of the messages. */
export interface Speaker {
  label(name: string): string
  value(name: string, value: Value): string
}

export interface Definition {
  /** The smallest and largest number of parameters. */
  params: readonly [number, number]
  /** How many of the first parameters are names of other fields. */
  fields: number
  /** Implicit rules also run when the field is missing or empty. The next rules are skipped when one fails. */
  implicit: boolean
  /** `exclude` rules remove the field instead of failing. */
  excludes: boolean
  /** Messages that depend on the kind of value, on whether the parameter is a date or a field, or on what is wrong with a list. */
  variants: 'size' | 'date' | 'list' | undefined
  /** Checks the parameters and gives the test. `others` are the parameters that name fields. */
  make(params: string[], others: Pattern[], shape: Shape): Check
  /** Words for the message. Field names in `params` are complete here, without `*`. */
  words(params: string[], say: Speaker, field: Field, others: Pattern[]): Words
}

/** What is known about a field when the rules load. */
export interface Shape {
  pattern: Pattern
  dateFormat: DateFormat | undefined
  /** Reads the name of another field. */
  reference(name: string): Pattern
}

const ANY = Infinity

function rule(make: Definition['make'], options: Partial<Definition> = {}): Definition {
  return { params: [0, 0], fields: 0, implicit: false, excludes: false, variants: undefined, words: () => ({}), ...options, make }
}

/** A rule without parameters. */
const simple = (check: Check): Definition => rule(() => check)

/** A rule with an optional word after it, such as `alpha:ascii`. */
const withMode = (mode: string, make: (on: boolean) => Check): Definition =>
  rule(([param]) => {
    if (param !== undefined && param !== mode) throw new SchemaError(`the only parameter is "${mode}", not "${param}"`)
    return make(param === mode)
  }, { params: [0, 1] })

const isText = (value: Value): value is string => typeof value === 'string'
const isTextOrNumber = (value: Value): value is string | number => typeof value === 'string' || typeof value === 'number'
const format = (test: (text: string) => boolean): Definition => simple((value) => isText(value) && test(value))

// Presence

export function isFilled(value: Value | undefined): boolean {
  if (value === undefined || value === null || isBlank(value)) return false
  return !isContainer(value) || count(value) > 0
}

const ACCEPTED: Value[] = ['yes', 'on', '1', 1, true, 'true']
const DECLINED: Value[] = ['no', 'off', '0', 0, false, 'false']
const isAccepted = (value: Value | undefined): boolean => ACCEPTED.includes(value!)
const isDeclined = (value: Value | undefined): boolean => DECLINED.includes(value!)

const accepted: Check = (value) => isAccepted(value)
const declined: Check = (value) => isDeclined(value)
const required: Check = (value) => isFilled(value)
const prohibited: Check = (value) => !isFilled(value)
const present: Check = (_, field) => field.present
const missing: Check = (_, field) => !field.present

type Condition = (field: Field, others: Pattern[], values: string[]) => boolean

/** True when the other field has one of the values. Texts such as `true` and `null` can stand for the value itself. */
const isOneOf: Condition = (field, [other], values) => {
  const value = field.get(other!) ?? null
  const strict = value === null || typeof value === 'boolean'
  // Differs from Laravel: the short name `bool` counts as `boolean` here too.
  const readsBoolean = typeof value === 'boolean' || field.rulesOf(other!)?.boolean
  return values.some((text) => {
    let expected: Value = text
    if (readsBoolean && (text === 'true' || text === 'false')) expected = text === 'true'
    if (value === null && lowerCase(text) === 'null') expected = null
    if (strict) return value === expected
    if (!isText(value) || !isText(expected)) return looseEquals(value, expected)
    // As `looseEquals`, but reads the number in the other field only once.
    if (value === expected) return true
    const listed = numericParts(expected)
    const own = listed && field.onceFrom(other!, value, 'number', () => numericParts(value))
    return own !== undefined && numericEquals(own, listed!)
  })
}
const not = (condition: Condition): Condition => (...args) => !condition(...args)
const isPresent: Condition = (field, [other]) => field.get(other!) !== undefined
const anyPresent: Condition = (field, others) => others.some((other) => field.get(other) !== undefined)
const allPresent: Condition = (field, others) => others.every((other) => field.get(other) !== undefined)
const anyFilled: Condition = (field, others) => others.some((other) => isFilled(field.get(other)))
const allFilled: Condition = (field, others) => others.every((other) => isFilled(field.get(other)))
const otherAccepted: Condition = (field, [other]) => isAccepted(field.get(other!))
const otherDeclined: Condition = (field, [other]) => isDeclined(field.get(other!))

/** A rule that applies only under a condition on other fields. */
const when = (condition: Condition, check: Check, options: Partial<Definition>): Definition =>
  rule((params, others) => {
    const values = params.slice(1)
    return (value, field) => !condition(field, others, values) || check(value, field)
  }, { implicit: true, ...options })

const commaList = (items: string[]) => ({ items, separator: ', ' })
const copiedText = (text: string) => ({ items: [text], separator: '', copied: true as const })
const fieldList = (names: string[], say: Speaker) => ({ items: names.map((name) => say.label(name)), separator: ' / ' })

const sayOther: Definition['words'] = ([other], say) => ({ other: say.label(other!) })
const sayOtherAndItsValue: Definition['words'] = ([other], say, field, [pattern]) => {
  const value = field.get(pattern!) ?? null
  const text = say.value(other!, value)
  // The rules can have another text for the value. That one is not from the data.
  return { other: say.label(other!), value: isTextOrNumber(value) && text === toText(value) ? copiedText(text) : text }
}
const sayOtherAndFirst: Definition['words'] = ([other, first], say) => ({ other: say.label(other!), value: say.value(other!, first!) })
const sayOtherAndList: Definition['words'] = ([other, ...values], say) => ({
  other: say.label(other!), values: commaList(values.map((value) => say.value(other!, value))),
})
const sayFields: Definition['words'] = (names, say) => ({ values: fieldList(names, say) })
const sayValues: Definition['words'] = (params, say, field) => ({
  values: commaList(params.map((param) => say.value(field.name, param))),
})

const ifOptions: Partial<Definition> = { params: [2, ANY], fields: 1, words: sayOtherAndItsValue }
const unlessOptions: Partial<Definition> = { params: [2, ANY], fields: 1, words: sayOtherAndFirst }
const listedOptions: Partial<Definition> = { params: [2, ANY], fields: 1, words: sayOtherAndList }
const withOptions: Partial<Definition> = { params: [1, ANY], fields: ANY, words: sayFields }
const otherOptions: Partial<Definition> = { params: [1, 1], fields: 1, words: sayOther }

/** Removes the field when the condition holds. */
const excludeWhen = (condition: Condition, options: Partial<Definition>): Definition =>
  when(condition, () => false, { ...options, excludes: true })

// Numbers and sizes

function decimalOf(param: string): Decimal {
  const number = Decimal.parse(trim(param))
  if (!number) throw new SchemaError(`"${param}" is not a number`)
  return number
}

function wholeNumber(param: string): number {
  if (!/^[0-9]{1,15}$/.test(param)) throw new SchemaError(`"${param}" is not a whole number`)
  return Number(param)
}

/** The number itself, the number of characters, or the number of items. Undefined when the number is out of range. */
function sizeOf(value: Value, numeric: boolean): Decimal | undefined {
  if (numeric && isNumeric(value)) return Decimal.parse(trim(toText(value)))
  return Decimal.of(isContainer(value) ? count(value) : textLength(toText(value)))
}

const limits = (names: string[], accepts: (size: Decimal, limits: Decimal[]) => boolean): Definition =>
  rule((params) => {
    const numbers = params.map(decimalOf)
    return (value, field) => {
      const size = sizeOf(value, field.rules.numeric)
      return size !== undefined && accepts(size, numbers)
    }
  }, { params: [names.length, names.length], variants: 'size', words: named(...names) })

/** Words that are the parameters as written. */
function named(...names: string[]): Definition['words'] {
  return (params) => Object.fromEntries(names.map((name, i) => [name, params[i]!]))
}

/** `gt` and similar: compares with a number, or with the number or size of another field. */
const compareSize = (accepts: (order: number) => boolean): Definition =>
  rule(([param], [other]) => {
    const limit = other ? undefined : decimalOf(param!)
    return (value, field) => {
      const numeric = field.rules.numeric || isNumeric(value)
      if (limit) {
        const size = isNumeric(value) ? sizeOf(value, true) : undefined
        return size !== undefined && accepts(size.compare(limit))
      }
      const compared = field.get(other!) ?? null
      const bothNumeric = isNumeric(value) && field.onceFrom(other!, compared, 'is numeric', () => isNumeric(compared))
      if (!bothNumeric && typeOf(value) !== typeOf(compared)) return false
      const size = sizeOf(value, numeric)
      const otherSize = field.onceFrom(other!, compared, numeric ? 'size' : 'length', () => sizeOf(compared, numeric))
      return size !== undefined && otherSize !== undefined && accepts(size.compare(otherSize))
    }
  }, {
    params: [1, 1], fields: 1, variants: 'size',
    words: ([param], say, field, [other]) => {
      const compared = other && field.get(other)
      if (!other || compared === undefined || compared === null) return { value: say.label(param!) }
      const numeric = field.rules.numeric || isNumeric(field.value)
      if (numeric && field.onceFrom(other, compared, 'is numeric', () => isNumeric(compared))) {
        return { value: copiedText(field.onceFrom(other, compared, 'trimmed', () => trim(toText(compared)))) }
      }
      const length = () => String(isContainer(compared) ? count(compared) : textLength(toText(compared)))
      return { value: field.onceFrom(other, compared, 'length as text', length) }
    },
  })

const typeOf = (value: Value): string => (value === null ? 'null' : typeof value)

/** Rules on text or numbers with only digits. */
const digits = (names: string[], accepts: (length: number, limits: number[]) => boolean): Definition =>
  rule((params) => {
    const numbers = params.map(wholeNumber)
    return (value) => isTextOrNumber(value) && /^[0-9]*$/.test(toText(value)) && accepts(toText(value).length, numbers)
  }, { params: [names.length, names.length], words: named(...names) })

/** PHP's `FILTER_VALIDATE_INT`, which allows spaces around the number. */
function isInteger(value: Value): boolean {
  if (value === null || isContainer(value)) return false
  const match = /^[ \n\r\t\v]*([+-]?)(0|[1-9][0-9]*)[ \n\r\t\v]*$/.exec(toText(value))
  return match !== null && fitsInteger(match[2]!, match[1] === '-')
}

const decimal = rule((params) => {
  const [least, most = least] = params.map(wholeNumber) as [number, number?]
  return (value) => {
    const match = isNumeric(value) ? /^[+-]?[0-9]*(?:\.([0-9]*))?\n?$/.exec(toText(value)) : null
    const places = match?.[1]?.length ?? 0
    return match !== null && places >= least && places <= most
  }
}, { params: [1, 2], words: (params) => ({ decimal: params.join('-') }) })

const multipleOf = rule(([param]) => {
  const divisor = decimalOf(param!)
  // Differs from Laravel: 0 and very long numbers are refused when the rules load. Python limits the length of whole numbers.
  if (param!.length > 1000) throw new SchemaError('the number is too long')
  if (divisor.compare(Decimal.of(0)) === 0) throw new SchemaError('nothing is a multiple of 0')
  return (value) => (isNumeric(value) && sizeOf(value, true)?.isMultipleOf(divisor)) || false
}, { params: [1, 1], words: named('value') })

// Text

const affix = (test: (text: string, part: string) => boolean, expected: boolean): Definition =>
  rule((params) => (value) => isTextOrNumber(value) && params.some((part) => part !== '' && test(toText(value), part)) === expected, {
    params: [1, ANY], words: sayValues,
  })
const startsWith = (text: string, part: string): boolean => text.startsWith(part)
const endsWith = (text: string, part: string): boolean => text.endsWith(part)

const regex = (expected: boolean): Definition =>
  rule(([param]) => {
    const pattern = new Regex(param!)
    return (value) => isTextOrNumber(value) && pattern.test(toText(value)) === expected
  }, { params: [1, 1] })

const email = rule((params) => {
  const unknown = params.find((param) => param !== 'rfc' && param !== 'strict')
  if (unknown !== undefined) throw new SchemaError(`"${unknown}" is not supported, only "rfc" and "strict"`)
  const strict = params.includes('strict')
  return (value) => isText(value) && isEmail(value, strict)
}, { params: [0, 2] })

const url = rule((protocols) => {
  const wrong = protocols.find((name) => !/^[a-z][a-z0-9+.-]*$/i.test(name))
  if (wrong !== undefined) throw new SchemaError(`"${wrong}" is not a protocol name, such as https`)
  return (value) => isText(value) && formats.isUrl(value, protocols)
}, {
  params: [0, ANY],
  // Differs from Laravel: `:example` is new. It is an address with a protocol that the rule allows.
  words: (protocols) => ({ example: `${protocols[0] === undefined || protocols.includes('https') ? 'https' : protocols[0]}://example.com` }),
})

const uuid = rule(([version]) => {
  if (version !== undefined && !/^(?:[0-8]|nil|max)$/.test(version)) throw new SchemaError(`"${version}" is not a UUID version from 0 to 8, or max`)
  return (value) => isText(value) && formats.isUuid(value, version)
}, { params: [0, 1] })

const timezone = rule(([name = 'ALL']) => {
  const group = upperCase(name)
  if (!formats.ZONE_GROUPS.includes(group)) throw new SchemaError(`"${name}" is not a group of time zones, such as Europe`)
  return (value) => isText(value) && formats.isTimezone(value, group)
}, { params: [0, 1] })

// Sets

const inRule = rule((params) => {
  const allowed = new Set(params)
  return (value, field) => {
    if (!isContainer(value)) return allowed.has(toText(value))
    return field.rules.array && Object.values(value).every((item) => !isContainer(item) && allowed.has(toText(item)))
  }
}, { params: [1, ANY], words: sayValues })

const notIn = rule((params) => {
  const refused = new Set(params)
  const numbers = params.filter(isNumericText)
  const isRefused = (value: Value): boolean => {
    if (isContainer(value)) return false
    const text = toText(value)
    return refused.has(text) || (isNumericText(text) && numbers.some((number) => looseEquals(text, number)))
  }
  return (value) => !(isContainer(value) ? Object.values(value) : [value]).some(isRefused)
}, { params: [1, ANY], words: sayValues })

/** In Laravel, `*` here matches at any depth. */
const inArray = rule(([name]) => {
  const pattern = parsePath(name!)
  const firstWildcard = pattern.indexOf(null)
  const fixed = (firstWildcard < 0 ? pattern : pattern.slice(0, firstWildcard)) as Path
  return (value, field) => {
    const known = field.once(`in_array:${name}`, () => {
      const glob = new Glob(pattern)
      const keys = new Set<string | undefined>()
      for (const leaf of leaves(field.data, fixed)) if (glob.matches(leaf.id)) keys.add(strictKey(leaf.value))
      return keys
    })
    const key = strictKey(value)
    return key !== undefined && known.has(key)
  }
}, { params: [1, 1], words: sayOther })

const keys = (accepts: (value: Value[] | { [key: string]: Value }, names: string[]) => boolean, options: Partial<Definition> = {}): Definition =>
  rule((names) => (value) => isContainer(value) && accepts(value, names), { params: [1, ANY], words: sayValues, ...options })

const hasOnlyKeys = (value: Value[] | { [key: string]: Value }, names: string[]): boolean => keysOf(value).every((key) => names.includes(key))

// Differs from Laravel: `:values` works for these rules too, and `:unexpected` is new.
const sayUnexpected: Definition['words'] = (params, say, field, others) => ({
  ...sayValues(params, say, field, others),
  unexpected: commaList((isContainer(field.value) ? keysOf(field.value) : []).filter((key) => !params.includes(key)).map((key) => say.value(field.name, key))),
})

const distinct = rule((params) => {
  const unknown = params.find((param) => param !== 'strict' && param !== 'ignore_case')
  if (unknown !== undefined) throw new SchemaError(`"${unknown}" is not supported, only "strict" and "ignore_case"`)
  return (value, field) => {
    let comparison: Comparison = params.includes('strict') ? 'strict' : 'loose'
    // Differs from Laravel: `ignore_case` applies to text only, because lists have no text form.
    if (params.includes('ignore_case') && isText(value)) comparison = 'ignore_case'
    const index = field.once(`distinct:${comparison}:${JSON.stringify(field.pattern)}`, () => {
      const others = matches(field.data, field.pattern).map((match) => match.value)
      return new EqualityIndex(others.filter((other) => other !== undefined && strictKey(other) !== undefined) as Value[], comparison)
    })
    const itself = strictKey(value) === undefined ? 0 : 1
    return index.countEqual(value) <= itself
  }
}, { params: [0, 2] })

// Other fields

const same = rule((_, [other]) => (value, field) => strictEquals(value, field.get(other!) ?? null), otherOptions)

const confirmed = rule((_, [other], { pattern }) => {
  const last = pattern.at(-1)
  // Differs from Laravel: it would look for the field `*_confirmation`, which cannot be right.
  if (!other && last === null) throw new SchemaError('name the other field, such as confirmed:items.*.repeat')
  const confirmation = other ?? [...pattern.slice(0, -1), `${last}_confirmation`]
  return (value, field) => strictEquals(value, field.get(confirmation) ?? null)
}, { params: [0, 1], fields: 1 })

const different = rule((_, others) => (value, field) =>
  others.every((other) => {
    const compared = field.get(other)
    return compared === undefined || !strictEquals(value, compared)
  }), { params: [1, ANY], fields: ANY, words: sayOther })

// Dates

const dateFormat = rule((params) => {
  const known = params.map((param) => new DateFormat(param))
  return (value) => isTextOrNumber(value) && known.some((format) => format.accepts(value))
}, { params: [1, ANY], words: named('format') })

type Missing = (value: Moment | undefined, other: Moment | undefined) => boolean

/** PHP compares null with a number as false with true, where only 0 counts as false. */
const isTrue = (moment: Moment | undefined): boolean => moment !== undefined && moment.seconds !== 0

/** Compares with a date, or with the date in another field. `whenMissing` gives the answer when one of them is no date. */
const compareDate = (accepts: (order: number) => boolean, whenMissing: Missing): Definition =>
  rule(([param], [other]) => (value, field) => {
    if (!isTextOrNumber(value)) return false
    const { dateFormat } = field.rules
    const compared = other ? field.get(other) ?? null : param!
    const read = (name: string, build: () => Moment | undefined) => (other ? field.onceFrom(other, compared, name, build) : build())
    if (dateFormat) {
      if (compared === null) return true
      const otherFormat = (other && field.rulesOf(other)?.dateFormat) ?? dateFormat
      const first = readDate(value, dateFormat, field.now)
      const second = read(`date ${otherFormat.format}`, () => readDate(compared, otherFormat, field.now))
      return first !== undefined && second !== undefined &&
        accepts(first.seconds - second.seconds || first.microseconds - second.microseconds)
    }
    const first = momentOf(value, field.now)
    const second = read('date', () => momentOf(compared, field.now))
    return first && second ? accepts(first.seconds - second.seconds) : whenMissing(first, second)
  }, {
    params: [1, 1], fields: 1, variants: 'date',
    words: ([param], say, field, [other]) => ({ date: other ? say.label(param!) : say.value(field.name, param!) }),
  })

function readDate(value: Value, format: DateFormat, now: number): Moment | undefined {
  return (isTextOrNumber(value) ? format.parse(toText(value)) : undefined) ?? momentOf(value, now)
}

/**
 * True when a parameter that can name a field is a number or a date instead.
 * Differs from Laravel: it is then never a field, even when one has that name.
 */
export function isLiteral(variants: Definition['variants'], param: string, dateFormat: DateFormat | undefined): boolean {
  if (variants === 'size') return Decimal.parse(trim(param)) !== undefined
  return variants === 'date' && (parseDate(param, 0) !== undefined || dateFormat?.parse(param) !== undefined)
}

// Database

function tableOf(param: string): Pick<Query, 'connection' | 'table'> {
  const dot = param.indexOf('.')
  const table = param.slice(dot + 1)
  if (table === '' || dot === 0) throw new SchemaError('the first parameter must be a table name')
  return { connection: dot < 0 ? null : param.slice(0, dot), table }
}

function columnOf(param: string | undefined, { pattern }: Shape): string {
  if (param && param !== 'NULL') return param
  const last = pattern.at(-1)
  // Differs from Laravel: the default column is the last part of the name, and a name that ends in `*` or a number needs a column.
  if (last === null || last === undefined || /^[0-9]+$/.test(last)) throw new SchemaError('name the column, such as exists:users,id')
  return last
}

function conditionsOf(params: string[]): Query['conditions'] {
  // Differs from Laravel: a column without a value is an error when the rules load.
  if (params.length % 2) throw new SchemaError('extra conditions are pairs of a column and a value')
  const conditions: Query['conditions'] = []
  for (let i = 0; i < params.length; i += 2) {
    const column = params[i]!
    const value = params[i + 1]!
    if (value === 'NULL' || value === 'NOT_NULL') conditions.push({ column, operator: value === 'NULL' ? 'null' : 'not_null', value: null })
    else if (value.startsWith('!')) conditions.push({ column, operator: '!=', value: value.slice(1) })
    else conditions.push({ column, operator: '=', value })
  }
  return conditions
}

/** Adapters may change what they get, and the rules must stay as they are. */
const copyOf = (conditions: Query['conditions']): Query['conditions'] => conditions.map((condition) => ({ ...condition }))

const databaseText = (value: Value): string => (value === false ? '0' : toText(value))

const unique = rule((params, _, shape) => {
  const query = { ...tableOf(params[0]!), column: columnOf(params[1], shape), distinct: false, conditions: conditionsOf(params.slice(4)) }
  const ignored = params[2] ?? 'NULL'
  const idColumn = params[3] || 'id'
  const open = ignored.indexOf('[')
  const close = ignored.lastIndexOf(']')
  const source = open >= 0 && close > open ? shape.reference(ignored.slice(open + 1, close)) : undefined
  return (value, field) => {
    // Differs from Laravel: a list fails. There it causes an internal error.
    if (isContainer(value)) return false
    const owner = source ? field.get(source) ?? null : ignored
    const id = source ? field.onceFrom(source, owner, 'ignored ID', () => ignoredId(owner)) : ignoredId(owner)
    return {
      query: { ...query, conditions: copyOf(query.conditions), values: value === null ? [null] : [databaseText(value)], exclude: id === null ? null : { column: idColumn, value: id } },
      passes: (count) => count === 0,
    }
  }
}, { params: [1, ANY] })

function ignoredId(value: Value): string | null {
  if (value === null || isContainer(value)) return null
  const text = toText(value)
  if (lowerCase(text) === 'null') return null
  return isInteger(text) ? trim(text).replace(/^\+|^-(?=0$)/, '') : text.replace(/\\(.?)/gs, '$1')
}

const exists = rule((params, _, shape) => {
  const query = { ...tableOf(params[0]!), column: columnOf(params[1], shape), exclude: null, conditions: conditionsOf(params.slice(2)) }
  return (value) => {
    if (!isContainer(value)) {
      return { query: { ...query, conditions: copyOf(query.conditions), distinct: false, values: value === null ? [null] : [databaseText(value)] }, passes: (count) => count >= 1 }
    }
    const items = Object.values(value)
    // Differs from Laravel: null and lists in a list fail without asking the database. There a list causes an internal error.
    if (items.some((item) => item === null || isContainer(item))) return false
    const values = [...new Set(items.map(databaseText))]
    return values.length === 0 || { query: { ...query, conditions: copyOf(query.conditions), distinct: true, values }, passes: (count) => count >= values.length }
  }
}, { params: [1, ANY] })

export const RULES: Record<string, Definition> = {
  // The engine reads the first three, and `exclude` removes the field.
  bail: simple(() => true),
  nullable: simple(() => true),
  sometimes: simple(() => true),
  exclude: rule(() => () => false, { excludes: true }),

  exclude_if: excludeWhen((...args) => isPresent(...args) && isOneOf(...args), ifOptions),
  exclude_unless: excludeWhen(not(isOneOf), ifOptions),
  exclude_with: excludeWhen(isPresent, otherOptions),
  exclude_without: excludeWhen(not(allFilled), withOptions),

  required: rule(() => required, { implicit: true }),
  required_if: when((...args) => isPresent(...args) && isOneOf(...args), required, ifOptions),
  required_if_accepted: when(otherAccepted, required, otherOptions),
  required_if_declined: when(otherDeclined, required, otherOptions),
  required_unless: when(not(isOneOf), required, listedOptions),
  required_with: when(anyFilled, required, withOptions),
  required_with_all: when(allFilled, required, withOptions),
  required_without: when(not(allFilled), required, withOptions),
  required_without_all: when(not(anyFilled), required, withOptions),
  filled: rule(() => (value, field) => !field.present || isFilled(value), { implicit: true }),

  present: rule(() => present, { implicit: true }),
  present_if: when(isOneOf, present, ifOptions),
  present_unless: when(not(isOneOf), present, unlessOptions),
  present_with: when(anyPresent, present, withOptions),
  present_with_all: when(allPresent, present, withOptions),

  missing: rule(() => missing, { implicit: true }),
  missing_if: when(isOneOf, missing, ifOptions),
  missing_unless: when(not(isOneOf), missing, unlessOptions),
  missing_with: when(anyPresent, missing, withOptions),
  missing_with_all: when(allPresent, missing, withOptions),

  prohibited: simple(prohibited),
  prohibited_if: when(isOneOf, prohibited, { ...ifOptions, implicit: false }),
  prohibited_if_accepted: when(otherAccepted, prohibited, { ...otherOptions, implicit: false }),
  prohibited_if_declined: when(otherDeclined, prohibited, { ...otherOptions, implicit: false }),
  prohibited_unless: when(not(isOneOf), prohibited, { ...listedOptions, implicit: false }),
  prohibits: rule((_, others) => (value, field) => !isFilled(value) || !anyFilled(field, others, []), {
    params: [1, ANY], fields: ANY, words: (names, say) => ({ other: fieldList(names, say) }),
  }),

  accepted: rule(() => accepted, { implicit: true }),
  accepted_if: when(isOneOf, accepted, ifOptions),
  declined: rule(() => declined, { implicit: true }),
  declined_if: when(isOneOf, declined, ifOptions),

  string: simple(isText),
  integer: withMode('strict', (strict) => (value) => (!strict || typeof value === 'number') && isInteger(value)),
  numeric: withMode('strict', (strict) => (value) => (!strict || typeof value === 'number') && isNumeric(value)),
  boolean: withMode('strict', (strict) => (value) =>
    typeof value === 'boolean' || (!strict && (value === 0 || value === 1 || value === '0' || value === '1'))),
  array: keys((value, names) => names.length === 0 || hasOnlyKeys(value, names), {
    params: [0, ANY],
    variants: 'list',
    words: (params, ...rest) => (params.length > 0 ? sayUnexpected(params, ...rest) : {}),
  }),
  list: simple(isList),
  json: simple((value) => value !== null && !isContainer(value) && formats.isJson(toText(value))),
  decimal,

  min: limits(['min'], (size, [min]) => size.compare(min!) >= 0),
  max: limits(['max'], (size, [max]) => size.compare(max!) <= 0),
  between: limits(['min', 'max'], (size, [min, max]) => size.compare(min!) >= 0 && size.compare(max!) <= 0),
  size: limits(['size'], (size, [expected]) => size.compare(expected!) === 0),
  gt: compareSize((order) => order > 0),
  gte: compareSize((order) => order >= 0),
  lt: compareSize((order) => order < 0),
  lte: compareSize((order) => order <= 0),
  digits: digits(['digits'], (length, [expected]) => length === expected),
  digits_between: digits(['min', 'max'], (length, [min, max]) => length >= min! && length <= max!),
  min_digits: digits(['min'], (length, [min]) => length >= min!),
  max_digits: digits(['max'], (length, [max]) => length <= max!),
  multiple_of: multipleOf,

  alpha: withMode('ascii', (ascii) => (value) => isText(value) && formats.isAlpha(value, ascii)),
  alpha_num: withMode('ascii', (ascii) => (value) => isTextOrNumber(value) && formats.isAlphaNum(toText(value), ascii)),
  alpha_dash: withMode('ascii', (ascii) => (value) => isTextOrNumber(value) && formats.isAlphaDash(toText(value), ascii)),
  ascii: format(formats.isPrintableAscii),
  lowercase: format((text) => lowerCase(text) === text),
  uppercase: format((text) => upperCase(text) === text),
  starts_with: affix(startsWith, true),
  doesnt_start_with: affix(startsWith, false),
  ends_with: affix(endsWith, true),
  doesnt_end_with: affix(endsWith, false),
  regex: regex(true),
  not_regex: regex(false),
  base64: format(formats.isBase64),
  hex_color: format(formats.isHexColor),

  email,
  url,
  uuid,
  ulid: format(formats.isUlid),
  ip: format((text) => formats.isIpv4(text) || formats.isIpv6(text)),
  ipv4: format(formats.isIpv4),
  ipv6: format(formats.isIpv6),
  mac_address: format(formats.isMacAddress),
  timezone,

  in: inRule,
  not_in: notIn,
  in_array: inArray,
  in_array_keys: keys((value, names) => names.some((name) => hasKey(value, name))),
  array_keys: keys(hasOnlyKeys, { words: sayUnexpected }),
  required_array_keys: keys((value, names) => names.every((name) => hasKey(value, name))),
  contains: keys((value, params) => params.every((param) => Object.values(value).some((item) => looseEquals(item, param))), { words: sayValues }),
  doesnt_contain: keys((value, params) => !Object.values(value).some((item) => !isContainer(item) && params.includes(toText(item)))),
  distinct,

  same,
  different,
  confirmed,

  date: simple((value) => isTextOrNumber(value) && parseDate(toText(value), 0)?.isCalendarDate === true),
  date_format: dateFormat,
  date_equals: compareDate((order) => order === 0, (a, b) => a === b),
  before: compareDate((order) => order < 0, (a, b) => !isTrue(a) && isTrue(b)),
  before_or_equal: compareDate((order) => order <= 0, (a, b) => !isTrue(a) || isTrue(b)),
  after: compareDate((order) => order > 0, (a, b) => isTrue(a) && !isTrue(b)),
  after_or_equal: compareDate((order) => order >= 0, (a, b) => isTrue(a) || !isTrue(b)),

  unique,
  exists,
}

/** Rules that Laravel has and this package does not, with the reason. */
export const UNSUPPORTED: Record<string, string> = Object.fromEntries([
  ...['file', 'image', 'mimes', 'mimetypes', 'extensions', 'dimensions', 'encoding', 'uploaded'].map((name) => [name, 'it checks uploaded files']),
  ...['current_password', 'can', 'active_url'].map((name) => [name, 'it needs a running application or the network']),
  ...['enum', 'password', 'any_of'].map((name) => [name, 'it has no text form in Laravel']),
])
