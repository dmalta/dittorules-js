import en from './shared/locales/en.json' with { type: 'json' }
import ptBR from './shared/locales/pt-BR.json' with { type: 'json' }
import { SchemaError } from './errors.ts'
import type { Field, Speaker, Words } from './rules.ts'
import { lowerCase, upperCase, upperFirst } from './unicode.ts'
import { isContainer, toText, type Value } from './values.ts'

/** One text, or its plural forms, from one to many. */
export type MessageText = string | string[]
/** A message can have a text per kind of value: `string`, `numeric` and `array`, `date` and `field`, or `type` and `entries`. */
export type Message = MessageText | { [variant: string]: MessageText }

/** The texts of one language. Rules files have the first three sections, catalogs have all. */
export interface Catalog {
  /** By `field.rule`, `rule` or `field`. A field may also have a map from rule to message. */
  messages?: { [name: string]: Message | { [rule: string]: Message } }
  /** Labels of fields. */
  attributes?: { [field: string]: string }
  /** Words for values, by field. */
  values?: { [field: string]: { [value: string]: string } }
  /** Words for values without a text of their own: `true`, `false`, `empty` and `list`. */
  words?: { [word: string]: string }
}

export type FormatLabel = (field: string) => string

/** `pt_br` and `pt-BR` are the same language. */
export function normalizeTag(tag: string): string {
  return tag.toLowerCase().replaceAll('_', '-')
}

const languageOf = (tag: string): string => tag.split('-')[0]!

/** Texts by name, with the names that have a `*` split into parts beforehand. */
interface Names<T> {
  texts: { [name: string]: T }
  starred: { parts: string[]; text: T }[]
}

/** A catalog, ready for lookups. */
interface Source {
  language: string
  messages: Names<Message | { [rule: string]: Message }>
  attributes: Names<string>
  values: Names<{ [value: string]: string }>
  words: { [word: string]: string }
}

function prepareNames<T>(texts: { [name: string]: T } = {}): Names<T> {
  const starred = Object.entries(texts).filter(([name]) => name.includes('*'))
  return { texts, starred: starred.map(([name, text]) => ({ parts: name.split('.'), text })) }
}

function prepareCatalog(tag: string, { messages, attributes, values, words = {} }: Catalog): Source {
  return {
    language: languageOf(tag),
    messages: prepareNames(messages),
    attributes: prepareNames(attributes),
    values: prepareNames(values),
    words,
  }
}

const BUILT_IN = new Map([['en', prepareCatalog('en', en)], ['pt-br', prepareCatalog('pt-br', ptBR)]])

/** All texts that a validator knows. */
export class Texts {
  private readonly schema = new Map<string, Source>()
  private readonly catalogs = new Map(BUILT_IN)
  private readonly defaultTag: string
  readonly formatLabel: FormatLabel

  constructor(defaultLocale: string, schema: Record<string, Catalog>, catalogs: Record<string, Catalog>, formatLabel: FormatLabel = plainWords) {
    this.defaultTag = normalizeTag(defaultLocale)
    this.formatLabel = formatLabel
    for (const [name, catalog] of Object.entries(catalogs)) {
      checkCatalog(catalog, `catalogs.${name}`, true)
      const tag = normalizeTag(name)
      const added = structuredClone(catalog)
      const known = this.catalogs.get(tag)
      this.catalogs.set(tag, prepareCatalog(tag, {
        messages: { ...known?.messages.texts, ...added.messages },
        attributes: { ...known?.attributes.texts, ...added.attributes },
        values: { ...known?.values.texts, ...added.values },
        words: { ...known?.words, ...added.words },
      }))
    }
    for (const [name, catalog] of Object.entries(schema)) {
      const tag = normalizeTag(name)
      this.schema.set(tag, prepareCatalog(tag, structuredClone(catalog)))
    }
  }

  /**
   * Languages to try, best first. In each one, the texts of the rules file come before the catalog.
   * Differs from Laravel: it also tries other regions of the same language, and always ends with English.
   */
  for(locale: string | undefined): Source[] {
    const wanted = normalizeTag(locale ?? this.defaultTag)
    const language = languageOf(wanted)
    const related = [...this.schema.keys(), ...this.catalogs.keys()].filter((tag) => languageOf(tag) === language)
    const tags = new Set([wanted, language, ...related, this.defaultTag, 'en'])
    return [...tags].flatMap((tag) => [this.schema.get(tag), this.catalogs.get(tag)]).filter((source) => source !== undefined)
  }
}

/** Checks the shape of texts, so that a mistake does not wait for the first failure to show. */
export function checkCatalog(catalog: unknown, place: string, isCatalog: boolean): asserts catalog is Catalog {
  const sections: Record<string, (value: unknown) => boolean> = {
    messages: isMapOf((message) => isMessage(message) || isMapOf(isMessage)(message)),
    attributes: isMapOf(isString),
    values: isMapOf(isMapOf(isString)),
    ...(isCatalog && { words: isMapOf(isString) }),
  }
  if (!isMapOf(() => true)(catalog)) throw new SchemaError(`"${place}" must be a map`)
  for (const [name, section] of Object.entries(catalog as object)) {
    const check = Object.hasOwn(sections, name) ? sections[name] : undefined
    if (!check) throw new SchemaError(`"${name}" is not known in "${place}", only ${Object.keys(sections).join(', ')}`)
    if (!check(section)) throw new SchemaError(`"${name}" in "${place}" does not have the right shape. Put quotes around texts such as 5, yes or 2026-01-01`)
  }
}

const isString = (value: unknown): boolean => typeof value === 'string' && value.isWellFormed()
const isMessageText = (value: unknown): boolean => isString(value) || (Array.isArray(value) && value.length > 0 && value.every(isString))
const isMessage = (value: unknown): boolean => isMessageText(value) || isMapOf(isMessageText)(value)
const isMapOf = (check: (value: unknown) => boolean) => (value: unknown): boolean =>
  isContainer(value) && !Array.isArray(value) && Object.values(value).every(check)

/**
 * The last part of the name that is not a number, in plain words: `items.0.unit_price` gives `unit price`.
 * Differs from Laravel: there the label is the whole name, such as `items.0.unit_price`.
 */
function plainWords(field: string): string {
  const segments = field.split('.')
  const name = segments.findLast((segment) => !/^(?:[0-9]+|\*)$/.test(segment)) ?? field
  return lowerCase(name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' '))
}

/** Writes messages in one language. Made for one run. */
export class Writer implements Speaker {
  private readonly sources: Source[]
  private readonly formatLabel: FormatLabel

  constructor(texts: Texts, locale: string | undefined) {
    this.sources = texts.for(locale)
    this.formatLabel = texts.formatLabel
  }

  label(name: string): string {
    for (const { attributes } of this.sources) {
      const label = findByName(attributes, name)[0]
      if (label !== undefined) return fill(label, positions(name))
    }
    return this.formatLabel(name)
  }

  value(name: string, value: Value): string {
    const word = isContainer(value) ? 'list' : value === null ? 'empty' : typeof value === 'boolean' ? String(value) : toText(value)
    // PHP reads the keys `true` and `false` as 1 and 0. Differs from Laravel: the words `true` and `false` work too.
    const keys = isContainer(value) ? [] : typeof value === 'boolean' ? [value ? '1' : '0', word] : [word]
    for (const { values } of this.sources) {
      const texts = findByName(values, name)[0]
      for (const key of keys) {
        const text = own(texts, key)
        if (text !== undefined) return text
      }
    }
    if (typeof value === 'string' || typeof value === 'number') return word
    for (const { words } of this.sources) {
      const text = own(words, word)
      if (text !== undefined) return text
    }
    return word
  }

  /** The message for a failed rule, and the names of the words in it. `count` chooses the plural form. */
  message(field: Field, rule: string, variant: string | undefined, words: Words, count: number, fallback: string | undefined): { message: string; used: Set<string> } {
    const { text, language } = this.find(field.name, rule, variant, fallback)
    const form = typeof text === 'string' ? text : text[pluralIndex(language, count)] ?? text[0]!
    const label = this.label(field.name)
    const used = new Set<string>()
    const message = fill(form, { ...positions(field.name), ...words, attribute: label, input: this.value(field.name, field.value) }, used)
    return { message, used }
  }

  private find(name: string, rule: string, variant: string | undefined, fallback: string | undefined): { text: MessageText; language: string } {
    for (const { messages, language } of this.sources) {
      const text = findMessage(messages, name, rule, variant)
      if (text !== undefined) return { text, language }
    }
    if (fallback !== undefined) return { text: fallback, language: 'en' }
    return this.find(name, 'invalid', undefined, 'The :attribute is not valid.')
  }
}

function own<T>(map: { [key: string]: T } | undefined, key: string): T | undefined {
  return map && Object.hasOwn(map, key) ? map[key] : undefined
}

/** The texts for a name, best first: the exact name, then names with `*` in the order of the file. A `*` stands for one part. */
function findByName<T>({ texts, starred }: Names<T>, name: string): T[] {
  const exact = own(texts, name)
  const found: T[] = exact === undefined ? [] : [exact]
  if (starred.length === 0) return found
  const wanted = name.split('.')
  for (const { parts, text } of starred) {
    if (parts.length === wanted.length && parts.every((part, i) => part === '*' || part === wanted[i])) found.push(text)
  }
  return found
}

/**
 * Laravel's order: `field.rule`, then `rule`, then `field`.
 * Differs from Laravel: in each step the exact name wins. There the first match in the file wins, also when it has a `*`.
 */
function findMessage(messages: Source['messages'], name: string, rule: string, variant: string | undefined): MessageText | undefined {
  for (const wanted of [`${name}.${rule}`, rule, name]) {
    for (const found of findByName(messages, wanted)) {
      let message: Message | undefined = found as Message
      if (wanted === name && isVariants(message)) message = own(message, rule)
      if (isVariants(message)) message = own(message, variant ?? '')
      if (message !== undefined) return message as MessageText
    }
  }
  return undefined
}

function isVariants(message: Message | undefined): message is { [variant: string]: MessageText } {
  return typeof message === 'object' && !Array.isArray(message)
}

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth']

/** `:index` and `:position` for places in lists, also as `:second-position` for lists in lists. */
function positions(name: string): Words {
  const words: Words = {}
  const indexes = name.split('.').filter((part) => /^[0-9]+$/.test(part))
  indexes.slice(0, ORDINALS.length).forEach((index, i) => {
    const position = index.length < 16 ? String(Number(index) + 1) : index // Keys of objects can be long numbers too.
    if (i === 0) Object.assign(words, { index, position })
    words[`${ORDINALS[i]}-index`] = index
    words[`${ORDINALS[i]}-position`] = position
  })
  return words
}

/**
 * Replaces all placeholders in one pass, so that words from the input are never read as placeholders.
 * Differs from Laravel: there each placeholder is replaced in turn, so input such as `:max` would change too.
 * Adds the names of the words that it writes to `used`.
 */
function fill(text: string, words: Words, used?: Set<string>): string {
  return text.replace(/:([A-Za-z]+(?:[_-][A-Za-z]+)*)/g, (whole, token: string) => {
    for (let end = token.length; end > 0; end--) {
      const name = token.slice(0, end)
      const word = own(words, name.toLowerCase())
      if (word === undefined) continue
      const { items, separator } = typeof word === 'string' ? { items: [word], separator: '' } : word
      let written: string
      if (name === name.toLowerCase()) written = items.join(separator)
      else if (name === name.toUpperCase()) written = upperCase(items.join(separator))
      else if (name === upperFirst(name.toLowerCase())) written = items.map(upperFirst).join(separator)
      else continue
      used?.add(name.toLowerCase())
      return written + token.slice(end)
    }
    return whole
  })
}

const language = (codes: string, index: (n: number) => number): [string, (n: number) => number][] =>
  codes.split(' ').map((code) => [code, index])

const slavic = (n: number): number => {
  if (n % 10 === 1 && n % 100 !== 11) return 0
  return n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 1 : 2
}

/** The plural rules of Laravel's `MessageSelector`, which come from Zend Framework (BSD 3-Clause, see NOTICE). `n` is a whole number from 0, or -1 for a number with decimals. */
const PLURALS = new Map([
  ...language('az bo dz id ja jv ka km kn ko ms th tr vi zh', () => 0),
  ...language('am bh fil fr gun hi hy ln mg nso ti wa xbr', (n) => (n === 0 || n === 1 ? 0 : 1)),
  ...language('be bs hr ru sr uk', slavic),
  ...language('cs sk', (n) => (n === 1 ? 0 : n >= 2 && n <= 4 ? 1 : 2)),
  ...language('ga', (n) => (n === 1 ? 0 : n === 2 ? 1 : 2)),
  ...language('lt', (n) => (n % 10 === 1 && n % 100 !== 11 ? 0 : n % 10 >= 2 && (n % 100 < 10 || n % 100 >= 20) ? 1 : 2)),
  ...language('sl', (n) => (n % 100 === 1 ? 0 : n % 100 === 2 ? 1 : n % 100 === 3 || n % 100 === 4 ? 2 : 3)),
  ...language('mk', (n) => (n % 10 === 1 ? 0 : 1)),
  ...language('mt', (n) => (n === 1 ? 0 : n === 0 || (n % 100 > 1 && n % 100 < 11) ? 1 : n % 100 > 10 && n % 100 < 20 ? 2 : 3)),
  ...language('lv', (n) => (n === 0 ? 0 : n % 10 === 1 && n % 100 !== 11 ? 1 : 2)),
  ...language('pl', (n) => (n === 1 ? 0 : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 1 : 2)),
  ...language('cy', (n) => (n === 1 ? 0 : n === 2 ? 1 : n === 8 || n === 11 ? 2 : 3)),
  ...language('ro', (n) => (n === 1 ? 0 : n === 0 || (n % 100 > 0 && n % 100 < 20) ? 1 : 2)),
  ...language('ar', (n) => (n < 3 && n >= 0 ? n : n % 100 >= 3 && n % 100 <= 10 ? 3 : n % 100 >= 11 ? 4 : 5)),
])

function pluralIndex(tag: string, count: number): number {
  const n = Number.isInteger(count) ? Math.abs(count) : -1
  return (PLURALS.get(tag) ?? ((n) => (n === 1 ? 0 : 1)))(n)
}
