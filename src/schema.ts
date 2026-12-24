import { DateFormat } from './dates.ts'
import type { Cleaning } from './data.ts'
import { SchemaError } from './errors.ts'
import { checkCatalog, normalizeTag, type Catalog } from './messages.ts'
import { parseRules, type ParsedRule } from './parser.ts'
import { NameTree, canMeet, countStars, parsePath, tooManyStars, type Pattern } from './paths.ts'
import { RULES, UNSUPPORTED, isLiteral, type Check, type Definition, type FieldRules, type Shape } from './rules.ts'
import { upperFirst } from './unicode.ts'
import { isContainer, type Value } from './values.ts'

/** Turns a schema into checks that can run many times. All mistakes in the rules show here. */

/** Rules with their texts, as a YAML or JSON library gives them, or written as an object. */
export interface SchemaSource {
  rules: { [field: string]: string | (string | (string | number)[])[] }
  /** Language of the texts in this file. Default `en`. */
  locale?: string
  /** Trim text and turn empty text into null. Default true. `except` names fields that must not be trimmed. */
  clean?: boolean | 'true' | 'false' | { except: string[] }
  messages?: Catalog['messages']
  attributes?: Catalog['attributes']
  values?: Catalog['values']
  /** The same three sections in other languages. */
  locales?: { [locale: string]: Omit<Catalog, 'words'> }
}

export interface CustomRuleContext {
  /** The name of the field, such as `items.0.sku`. */
  field: string
  /** The value of another field, or undefined. A `*` means the same element that this field is in. */
  get(field: string): Value | undefined
}

export type CustomCheck = (value: Value, params: string[], context: CustomRuleContext) => boolean

/** A rule of your own. `implicit` rules also run when the field is missing or empty. */
export type CustomRule = CustomCheck | { check: CustomCheck; message?: string; implicit?: boolean }

export interface CompiledRule {
  name: string
  params: string[]
  others: Pattern[]
  definition: Definition
  check: Check
  /** The message of a custom rule. */
  message: string | undefined
}

/** The rules of one field, with answers that the engine needs often. */
export class RuleSet implements FieldRules {
  readonly compiled: CompiledRule[]
  readonly bail: boolean
  readonly nullable: boolean
  readonly sometimes: boolean
  readonly numeric: boolean
  readonly array: boolean
  readonly list: boolean
  readonly boolean: boolean
  readonly dateFormat: DateFormat | undefined
  /** True for `array` without keys and `list`: then `validated` has only the children that have rules. */
  readonly isParent: boolean
  private readonly all: CompiledRule[]
  private readonly merged = new Map<RuleSet, RuleSet>()

  constructor(all: CompiledRule[], dateFormat: DateFormat | undefined) {
    const has = (...names: string[]): boolean => all.some((rule) => names.includes(rule.name))
    this.compiled = all.filter((rule) => !['bail', 'nullable', 'sometimes'].includes(rule.name))
    this.bail = has('bail')
    this.nullable = has('nullable')
    this.sometimes = has('sometimes')
    this.numeric = has('numeric', 'integer', 'decimal')
    this.array = has('array')
    this.list = has('list')
    this.boolean = all.some((rule) => rule.name === 'boolean' && rule.params.length === 0)
    this.dateFormat = dateFormat
    this.isParent = all.some((rule) => (rule.name === 'array' || rule.name === 'list') && rule.params.length === 0)
    this.all = all
  }

  /** A field that matches several names in the file gets the rules of all of them. */
  mergedWith(other: RuleSet): RuleSet {
    let merged = this.merged.get(other)
    if (!merged) this.merged.set(other, (merged = new RuleSet([...this.all, ...other.all], this.dateFormat ?? other.dateFormat)))
    return merged
  }
}

export interface Entry {
  pattern: Pattern
  rules: RuleSet
}

export interface Schema {
  entries: Entry[]
  locale: string
  cleaning: Cleaning
  texts: Record<string, Catalog>
  /** The `unique` and `exists` rules. */
  databaseRules: CompiledRule[]
  names: NameTree
}

const KEYS = ['rules', 'locale', 'clean', 'messages', 'attributes', 'values', 'locales']

export function compileSchema(source: SchemaSource, customRules: Record<string, CustomRule>): Schema {
  if (!isMap(source)) throw new SchemaError('The schema must be a map with the key "rules"')
  const unknown = Object.keys(source).find((key) => !KEYS.includes(key))
  if (unknown !== undefined) throw new SchemaError(`"${unknown}" is not known at the top level, only ${KEYS.join(', ')}`)
  const { rules, locale = 'en', clean = true, locales = {} } = source
  if (!isMap(rules)) throw new SchemaError('"rules" must be a map from field names to rules')
  if (typeof locale !== 'string') throw new SchemaError('"locale" must be text, such as pt-BR')
  if (!isMap(locales)) throw new SchemaError('"locales" must be a map from locales to texts')

  const texts: Record<string, Catalog> = { ...locales }
  const tags = new Set<string>()
  for (const tag of Object.keys(locales)) {
    if (tags.has(normalizeTag(tag))) throw new SchemaError(`"${tag}" is there twice in "locales", with another spelling`)
    tags.add(normalizeTag(tag))
  }
  const own = Object.fromEntries(['messages', 'attributes', 'values'].flatMap((key) => {
    const section = source[key as 'messages']
    return section === undefined ? [] : [[key, section]]
  }))
  if (Object.keys(own).length > 0) {
    if (tags.has(normalizeTag(locale))) throw new SchemaError(`The texts for "${locale}" are at the top level and in "locales". Keep one of them`)
    texts[locale] = own
  }
  for (const [tag, catalog] of Object.entries(texts)) checkCatalog(catalog, tag === locale ? 'the schema' : `locales.${tag}`, false)

  const entries = compileEntries(rules, ruleTable(customRules))
  const databaseRules = entries.flatMap((entry) => entry.rules.compiled.filter(({ definition }) => isDatabaseRule(definition)))
  return { entries, locale, cleaning: cleaningOf(clean), texts, databaseRules, names: new NameTree(entries.map(({ pattern }) => pattern)) }
}

/** False for a rule of your own that replaces `unique` or `exists`. */
export function isDatabaseRule(definition: Definition): boolean {
  return definition === RULES.unique || definition === RULES.exists
}

function isMap(value: unknown): value is Record<string, unknown> {
  return isContainer(value) && !Array.isArray(value)
}

function cleaningOf(clean: unknown): Cleaning {
  if (clean === false || clean === 'false') return false
  if (clean === true || clean === 'true') return { except: [] }
  const { except, ...rest } = isMap(clean) ? clean : {}
  if (!Array.isArray(except) || !except.every((name) => typeof name === 'string') || Object.keys(rest).length > 0) {
    throw new SchemaError('"clean" must be true, false, or a map with a list of field names in "except"')
  }
  return { except: except.map(parsePath) }
}

type RuleTable = Map<string, { name: string; definition: Definition; message?: string | undefined }>

/** Laravel accepts `required_if`, `required-if` and `RequiredIf`. */
function spelling(name: string): string {
  return name.split(/[ _-]+/).map(upperFirst).join('')
}

function ruleTable(customRules: Record<string, CustomRule>): RuleTable {
  const table: RuleTable = new Map()
  for (const [name, definition] of Object.entries(RULES)) table.set(spelling(name), { name, definition })
  table.set('Int', table.get('Integer')!)
  table.set('Bool', table.get('Boolean')!)
  for (const [name, rule] of Object.entries(customRules)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new SchemaError(`"${name}" is not a valid rule name, use letters, numbers and _`)
    const { check, message, implicit = false } = typeof rule === 'function' ? { check: rule } : rule ?? {}
    if (typeof check !== 'function') throw new SchemaError(`The custom rule "${name}" needs a function`)
    if (message !== undefined && typeof message !== 'string') throw new SchemaError(`The message of the custom rule "${name}" must be text`)
    if (typeof implicit !== 'boolean') throw new SchemaError(`"implicit" of the custom rule "${name}" must be true or false`)
    table.set(spelling(name), { name, message, definition: customDefinition(name, check, implicit) })
  }
  return table
}

function customDefinition(name: string, check: CustomCheck, implicit: boolean): Definition {
  return {
    params: [0, Infinity],
    fields: 0,
    implicit,
    excludes: false,
    variants: undefined,
    words: (params) => ({ values: { items: params, separator: ', ' } }),
    make: (params) => (value, field) => {
      const answer = check(value, [...params], { field: field.name, get: (other) => field.get(parsePath(other)) })
      if (typeof answer !== 'boolean') throw new TypeError(`The custom rule "${name}" must return true or false`)
      return answer
    },
  }
}

function compileEntries(rules: Record<string, unknown>, table: RuleTable): Entry[] {
  const patterns = Object.keys(rules).map(parsePath)

  return Object.entries(rules).map(([field, value], i) => {
    const pattern = patterns[i]!
    const explain = <T>(build: () => T, rule?: ParsedRule): T => {
      try {
        return build()
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error
        throw new SchemaError(rule ? `${field}: "${rule.source}": ${error.message}` : `${field}: ${error.message}`)
      }
    }

    const parsed = explain(() => parseRules(value))
    const formatRule = parsed.find((rule) => spelling(rule.name) === 'DateFormat' && rule.params.length > 0)
    const dateFormat = formatRule && explain(() => new DateFormat(formatRule.params[0]!), formatRule)
    const shape: Shape = {
      pattern,
      dateFormat,
      reference(name) {
        const other = parsePath(name)
        // Differs from Laravel: there the extra `*` stays in the name, and no field is found.
        const stars = countStars(other)
        if (stars > countStars(pattern)) throw new SchemaError(tooManyStars(name))
        // Differs from Laravel: there this stops with an internal error, but only when both names find the same field.
        const clash = stars < 2 ? -1 : patterns.findIndex((earlier, at) => at < i && earlier.includes(null) && countStars(earlier) < stars && canMeet(earlier, pattern))
        if (clash >= 0) throw new SchemaError(`"${name}" has more * than "${Object.keys(rules)[clash]}", which can stand for the same field`)
        return other
      },
    }

    const compiled = parsed.map((rule) => explain(() => {
      // Differs from Laravel: unknown rules and wrong parameters are errors when the rules load, not during validation or never.
      const found = table.get(spelling(rule.name))
      if (!found) {
        const reason = Object.hasOwn(UNSUPPORTED, rule.name.toLowerCase()) && UNSUPPORTED[rule.name.toLowerCase()]
        throw new SchemaError(reason ? `this Laravel rule is not supported, because ${reason}` : 'there is no rule with this name')
      }
      const { name, definition, message } = found
      const { params } = rule
      const [least, most] = definition.params
      if (params.length < least) throw new SchemaError(`it needs ${least === 1 ? 'a parameter' : `${least} parameters`}`)
      if (params.length > most) throw new SchemaError(most === 0 ? 'it takes no parameters' : `it takes at most ${most} parameter${most === 1 ? '' : 's'}`)
      const others = params.slice(0, definition.fields).flatMap((param) => {
        if (isLiteral(definition.variants, param, dateFormat)) return []
        const other = shape.reference(param)
        // Differs from Laravel: there an unknown name is read as a date that does not exist.
        if (definition.variants === 'date' && !patterns.some((known) => canMeet(known, other))) throw new SchemaError(`"${param}" is not a supported date or a field with rules`)
        return [other]
      })
      return { name, params, others, definition, message, check: definition.make(params, others, shape) }
    }, rule))
    return { pattern, rules: new RuleSet(compiled, dateFormat) }
  })
}
