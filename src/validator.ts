import { prepare, setKey } from './data.ts'
import type { Database, Query } from './database.ts'
import { DataError, Limit } from './errors.ts'
import { Texts, Writer, type Catalog, type FormatLabel } from './messages.ts'
import { idOf, idsAlong, lookup, matches, nameOf, placeLimit, resolve, wildcardKeys, type NameTree, type Path, type Pattern } from './paths.ts'
import type { Field } from './rules.ts'
import { compileSchema, isDatabaseRule, type CompiledRule, type CustomRule, type RuleSet, type Schema, type SchemaSource } from './schema.ts'
import { child, count, hasKey, isBlank, isContainer, isNumeric, numericParts, removeKey, type Container, type NumericParts, type Value } from './values.ts'

export interface ValidatorOptions {
  /** Your own rules, by name. */
  rules?: Record<string, CustomRule>
  /** Your own texts, by locale. They add to the built-in ones. */
  catalogs?: Record<string, Catalog>
  /** Makes a label for fields without one. It gets the full name, such as `items.0.unit_price`. */
  formatLabel?: FormatLabel
  /**
   * How many places in the data the names with `*` may stand for, all together. More give a `DataError`, before any rule runs.
   * Default 100,000. The names of these places may have 100 times as many characters.
   */
  maxFields?: number
}

export interface ValidateOptions {
  /** Language of the messages. Default: the locale of the schema. */
  locale?: string
  /** Needed for `unique` and `exists`. */
  database?: Database
  /** The time for dates such as `today`. Default: the current time. */
  now?: Date
}

export interface Failure {
  field: string
  rule: string
  params: string[]
  message: string
}

export type Result = {
  /** Messages by field, in the order of the rules. */
  errors: Record<string, string[]>
  /** Every rule that failed, in order. */
  failures: Failure[]
} & ({ valid: true; validated: Container } | { valid: false; validated: null })

const MAX_FIELDS = 100_000
const NAME_LENGTH = 100

/** A set of rules, ready to run. Build it once and use it for many inputs. It never changes. */
export class Validator {
  private readonly schema: Schema
  private readonly texts: Texts
  private readonly maxFields: number

  constructor(schema: SchemaSource, options: ValidatorOptions = {}) {
    const { maxFields = MAX_FIELDS } = options
    if (!Number.isSafeInteger(maxFields) || maxFields < 1) throw new TypeError('maxFields must be a whole number from 1')
    this.maxFields = maxFields
    this.schema = compileSchema(schema, options.rules ?? {})
    this.texts = new Texts(this.schema.locale, this.schema.texts, options.catalogs ?? {}, options.formatLabel)
  }

  validate(data: unknown, options: ValidateOptions = {}): Result {
    const { run, database } = this.start(data, options)
    const steps = run.steps()
    let step = steps.next()
    while (!step.done) {
      step = steps.next(checkCount(database!.count(step.value), 'validateAsync'))
    }
    return step.value
  }

  /** The same as `validate`, for database adapters that return a promise. */
  async validateAsync(data: unknown, options: ValidateOptions = {}): Promise<Result> {
    const { run, database } = this.start(data, options)
    const steps = run.steps()
    let step = steps.next()
    while (!step.done) {
      step = steps.next(checkCount(await database!.count(step.value)))
    }
    return step.value
  }

  /**
   * For the backend: answers a question that `BackendDatabase` sent, already parsed from JSON.
   * Anyone can send one, so it must be a question that these rules ask, with at most `maxFields` values. Any other gives a
   * `DataError`. The other rules of the field, such as `integer` or `max:100`, are not checked, so the adapter can get any text.
   * The answer tells only whether the rule passes, not how many rows there are.
   */
  answer(question: unknown, database: Database): number {
    const query = this.known(question)
    const enough = query.values.length
    return checkCount(database.count(query), 'answerAsync') >= enough ? enough : 0
  }

  /** The same as `answer`, for database adapters that return a promise. */
  async answerAsync(question: unknown, database: Database): Promise<number> {
    const query = this.known(question)
    const enough = query.values.length
    return checkCount(await database.count(query)) >= enough ? enough : 0
  }

  /** Asks each rule for its own question about the same values. Only a question that is equal in all parts goes to the database. */
  private known(question: unknown): Query {
    const { values, distinct, exclude } = (question ?? {}) as Partial<Query>
    if (Array.isArray(values) && values.length > this.maxFields) throw new DataError(`The question has more than ${this.maxFields} values`)
    if (Array.isArray(values) && values.every(isDatabaseValue)) {
      const id = exclude?.value ?? null
      if (isDatabaseValue(id)) {
        // The rule removes backslashes from the ID, and that was done before. With one before each character, it stays as it is.
        const field = {
          get: () => id && id.replace(/./gs, '\\$&'),
          onceFrom: (_other: Pattern, _value: Value, _name: string, build: () => unknown) => build(),
        } as unknown as Field
        for (const rule of this.schema.databaseRules) {
          const own = rule.check(distinct ? values : values[0] ?? null, field)
          if (typeof own === 'object' && equal(own.query, question)) return own.query
        }
      }
    }
    throw new DataError('These rules do not ask this question')
  }

  private start(data: unknown, { locale, database, now }: ValidateOptions): { run: Run; database: Database | undefined } {
    if (this.schema.databaseRules.length > 0 && !database) throw new TypeError('These rules use "unique" or "exists", so pass a database')
    const seconds = Math.floor((now?.getTime() ?? Date.now()) / 1000)
    if (Number.isNaN(seconds)) throw new TypeError('now is not a valid date')
    return { run: new Run(this.schema, prepare(data, this.schema.cleaning), new Writer(this.texts, locale), seconds, this.maxFields), database }
  }
}

function checkCount(answer: unknown, asyncMethod?: string): number {
  if (Number.isInteger(answer)) return answer as number
  throw new TypeError(`The database adapter did not return a number${asyncMethod ? `. If it returns a promise, use ${asyncMethod}` : ''}`)
}

function isDatabaseValue(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.isWellFormed())
}

/** Compares JSON values. `own` is ours, so its depth is known. */
function equal(own: unknown, other: unknown): boolean {
  if (typeof own !== 'object' || own === null) return own === other
  if (typeof other !== 'object' || other === null || Array.isArray(own) !== Array.isArray(other)) return false
  const keys = Object.keys(own)
  return keys.length === Object.keys(other).length &&
    keys.every((key) => Object.hasOwn(other, key) && equal((own as Record<string, unknown>)[key], (other as Record<string, unknown>)[key]))
}

/** One field of the input with its rules. */
class RunningField implements Field {
  readonly path: Path
  readonly name: string
  readonly run: Run
  pattern: Pattern
  rules: RuleSet
  present = false
  value: Value = null

  constructor(run: Run, path: Path, pattern: Pattern, rules: RuleSet) {
    this.run = run
    this.path = path
    this.name = nameOf(path)
    this.pattern = pattern
    this.rules = rules
  }

  get data(): Value {
    return this.run.data
  }

  get now(): number {
    return this.run.now
  }

  read(): void {
    const value = lookup(this.run.data, this.path)
    this.present = value !== undefined
    this.value = value ?? null
  }

  get(field: Pattern): Value | undefined {
    return lookup(this.run.data, this.pathOf(field))
  }

  rulesOf(field: Pattern): RuleSet | undefined {
    return this.run.fields.get(idOf(this.pathOf(field)))?.rules
  }

  onceFrom<T>(other: Pattern, value: Value, name: string, build: () => T): T {
    if (typeof value !== 'string' || value.length < LONG_TEXT) return build()
    // The place is in the key, because a lookup by the text itself would read the text again.
    return this.once(JSON.stringify([name, idOf(this.pathOf(other))]), build)
  }

  once<T>(key: string, build: () => T): T {
    const { cache } = this.run
    if (!cache.has(key)) cache.set(key, build())
    return cache.get(key) as T
  }

  pathOf(field: Pattern): Path {
    return resolve(field, wildcardKeys(this.pattern, this.path))
  }
}

/** A list that lost elements, because `exclude` removed them. The others keep their positions, as in PHP. */
class ListWithGaps {
  [key: string]: Value
}

/** Texts from this length on are worth keeping what was worked out from them. */
const LONG_TEXT = 100

/**
 * Many fields can be compared with the same field, and each message can repeat its value, so one long value would fill the memory.
 * This limits the characters that all messages of a run copy from other fields, not counting the first 200 in each message.
 */
const LONG_COPY = 200
const MAX_LONG_COPIES = 10_000_000

class Run {
  data: Container
  readonly now: number
  readonly fields = new Map<string, RunningField>()
  readonly cache = new Map<string, unknown>()
  private readonly writer: Writer
  private readonly failures: Failure[] = []
  private readonly failed = new Set<string>()
  private readonly excluded = new Set<string>()
  private readonly listsWithGaps: Path[] = []
  private readonly names: NameTree
  private readonly longCopies = new Limit(MAX_LONG_COPIES, 'The messages for this data are too long')

  constructor(schema: Schema, data: Container, writer: Writer, now: number, maxFields: number) {
    this.data = data
    this.writer = writer
    this.now = now
    this.names = schema.names
    this.expand(schema, maxFields)
  }

  /**
   * Finds the fields that each name in the rules stands for, in Laravel's order: first names without `*`, then the
   * places found for names with `*`. Rules add up when a field is found twice, but a full name that comes after the `*`
   * replaces what was there.
   */
  private expand({ entries }: Schema, maxFields: number): void {
    const places = placeLimit(maxFields)
    const characters = new Limit(maxFields * NAME_LENGTH, 'The names of the fields in this data are too long')
    const add = (path: Path, pattern: Pattern, rules: RuleSet): RunningField => {
      const field = new RunningField(this, path, pattern, rules)
      this.fields.set(idOf(path), field)
      return field
    }
    for (const { pattern, rules } of entries) if (!pattern.includes(null)) add(pattern as Path, pattern, rules)
    for (const { pattern, rules } of entries) {
      if (!pattern.includes(null)) {
        this.fields.get(idOf(pattern as Path))!.rules = rules
        continue
      }
      let found = matches(this.data, pattern, maxFields)
      if (pattern.at(-1) === null) {
        const isFilled = ({ value }: { value: Value | undefined }): boolean => isContainer(value) && count(value) > 0
        found = [...found.filter((match) => !isFilled(match)), ...found.filter(isFilled)]
      }
      for (const { path } of found) {
        const known = this.fields.get(idOf(path))
        if (!known) {
          places.add(1)
          characters.add(add(path, pattern, rules).name.length)
        } else {
          known.rules = known.rules.mergedWith(rules)
          if (!known.pattern.includes(null)) known.pattern = pattern
        }
      }
    }
  }

  /** Runs all rules. It stops at each question for the database and goes on with the answer. */
  *steps(): Generator<Query, Result, number> {
    const fields = [...this.fields.values()]
    for (const field of fields) {
      if (isInOrBelow(this.excluded, field.path)) {
        this.remove(field)
        continue
      }
      field.read()
      for (const rule of field.rules.compiled) {
        if (!this.applies(rule, field)) continue
        let passes = rule.check(field.value, field)
        if (typeof passes === 'object') passes = passes.passes(yield passes.query)
        if (passes) continue
        if (rule.definition.excludes) {
          this.excluded.add(idOf(field.path))
          break
        }
        this.fail(field, rule)
        if (field.rules.bail || rule.definition.implicit) break
      }
    }
    for (const field of fields) if (isInOrBelow(this.excluded, field.path)) this.remove(field)

    const { failures } = this
    const errors = this.errors()
    if (failures.length > 0) return { valid: false, errors, failures, validated: null }
    return { valid: true, errors, failures, validated: this.validated() }
  }

  private applies({ definition }: CompiledRule, field: RunningField): boolean {
    if (definition.excludes) return true
    const { present, value, rules } = field
    if (!present && rules.sometimes) return false
    if (definition.implicit) return true
    if (!present || (typeof value === 'string' && isBlank(value))) return false
    if (value === null && rules.nullable) return false
    // Differs from Laravel: there a list that failed `max` still causes a question for each of its elements.
    return !(isDatabaseRule(definition) && isInOrBelow(this.failed, field.path))
  }

  private remove(field: RunningField): void {
    this.fields.delete(idOf(field.path))
    const parents = field.path.slice(0, -1)
    const key = field.path.at(-1)!
    let parent = lookup(this.data, parents)
    if (parent === undefined || !isContainer(parent) || !hasKey(parent, key)) return
    if (Array.isArray(parent)) {
      parent = Object.assign(new ListWithGaps(), parent) as Container
      this.replace(parents, parent)
      this.listsWithGaps.push(parents)
    }
    removeKey(parent, key)
  }

  private replace(path: Path, value: Container): void {
    if (path.length === 0) this.data = value
    else setKey(lookup(this.data, path.slice(0, -1)) as Container, path.at(-1)!, value)
  }

  private fail(field: RunningField, rule: CompiledRule): void {
    const { name, definition, others } = rule
    // Differs from Laravel: only names of fields get the position in place of `*`. Other parameters may contain a real `*`.
    const params = rule.params.map((param, i) => (i < definition.fields && /[\\*]/.test(param) ? nameOf(field.pathOf(others[i]!)) : param))
    const words = definition.words(params, this.writer, field, others)
    let variant: string | undefined
    if (definition.variants === 'date') variant = others.length > 0 ? 'field' : 'date'
    else if (definition.variants === 'size') variant = sizeVariant(field, rule)
    else if (definition.variants === 'list') variant = isContainer(field.value) ? 'entries' : 'type'
    const copied = typeof words.value === 'object' && words.value.copied ? words.value.items[0]! : undefined
    const limit = copied ?? words.value ?? params.at(-1)
    let number: NumericParts | undefined
    const other = copied === undefined ? undefined : field.get(others[0]!)
    if (typeof other === 'string') number = field.onceFrom(others[0]!, other, 'number', () => numericParts(other))
    else if (typeof limit === 'string') number = numericParts(limit)
    const { message, used } = this.writer.message(field, name, variant, words, number?.float ?? NaN, rule.message)
    if (copied !== undefined && used.has('value')) {
      this.longCopies.add(Math.max(0, copied.length - LONG_COPY))
    }
    this.failed.add(idOf(field.path))
    this.failures.push({ field: field.name, rule: name, params, message })
  }

  private errors(): Record<string, string[]> {
    const errors = new Map<string, Set<string>>()
    for (const { field, message } of this.failures) {
      if (!errors.has(field)) errors.set(field, new Set())
      errors.get(field)!.add(message)
    }
    const grouped = {}
    for (const [field, messages] of errors) setKey(grouped, field, [...messages])
    return grouped
  }

  /**
   * The values of all fields with rules. A list keeps the positions of its elements.
   * Differs from Laravel: there a list with gaps becomes a map. And an `array` with rules for its children comes back whole when
   * the data has none of them, with keys that no rule has checked. Here it is empty then.
   */
  private validated(): Container {
    for (const path of this.listsWithGaps) {
      const list: Value[] = []
      const gaps = lookup(this.data, path)
      if (gaps === undefined) continue // The list was excluded too.
      for (const [key, item] of Object.entries(gaps as Record<string, Value>)) {
        while (list.length < Number(key)) list.push(null)
        list.push(item)
      }
      this.replace(path, list)
    }

    const parents = new Set<string>()
    for (const { path } of this.fields.values()) for (const id of idsAlong(path.slice(0, -1))) parents.add(id)
    const result = emptyLike(this.data) as Container
    for (const [id, { path, rules }] of this.fields) {
      const value = lookup(this.data, path)
      if (value === undefined || (value !== null && rules.isParent && parents.has(id))) continue
      const own = isContainer(value) && rules.isParent && this.names.hasBelow(path) ? emptyLike(value) : value
      let source: Value = this.data
      let target = result
      path.forEach((key, i) => {
        const original = child(source as Container, key)
        if (i === path.length - 1) put(target, key, own, source)
        else if (!hasKey(target, key)) put(target, key, emptyLike(original), source)
        target = child(target, key) as Container
        source = original
      })
    }
    return result
  }
}

/** True when the place or one above it is in the set. */
function isInOrBelow(ids: Set<string>, path: Path): boolean {
  return ids.size > 0 && idsAlong(path).some((id) => ids.has(id))
}

function put(target: Container, key: string, value: Value, source: Value): void {
  if (Array.isArray(target)) {
    while (target.length < Number(key)) target.push(emptyLike((source as Value[])[target.length]!))
    target[Number(key)] = value
  } else setKey(target, key, value)
}

function emptyLike(value: Value): Value {
  if (Array.isArray(value)) return []
  return isContainer(value) ? {} : null
}

/** Which text a size message needs. A number counts as one when the rules say so, or when `gt` and similar compare it. */
function sizeVariant({ rules, value }: RunningField, { definition }: CompiledRule): string {
  if (rules.numeric || (definition.fields > 0 && isNumeric(value))) return 'numeric'
  // Differs from Laravel: a list without a type rule also gets the text for lists, not the one about characters.
  return rules.array || rules.list || isContainer(value) ? 'array' : 'string'
}
