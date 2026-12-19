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

const BUILT_IN: Record<string, Catalog> = { en, 'pt-BR': ptBR }

export type FormatLabel = (field: string) => string

/** `pt_br` and `pt-BR` are the same language. */
export function normalizeTag(tag: string): string {
  return tag.toLowerCase().replaceAll('_', '-')
}

const languageOf = (tag: string): string => tag.split('-')[0]!

/** All texts that a validator knows. */
export class Texts {
  private readonly schema = new Map<string, Catalog>()
  private readonly catalogs = new Map<string, Catalog>()
  private readonly defaultTag: string
  readonly formatLabel: FormatLabel

  constructor(defaultLocale: string, schema: Record<string, Catalog>, catalogs: Record<string, Catalog>, formatLabel: FormatLabel = plainWords) {
    this.defaultTag = normalizeTag(defaultLocale)
    this.formatLabel = formatLabel
    for (const [tag, catalog] of Object.entries(BUILT_IN)) this.catalogs.set(normalizeTag(tag), catalog)
    for (const [tag, catalog] of Object.entries(catalogs)) {
      checkCatalog(catalog, `catalogs.${tag}`, true)
      const added = structuredClone(catalog)
      const known = this.catalogs.get(normalizeTag(tag)) ?? {}
      this.catalogs.set(normalizeTag(tag), {
        messages: { ...known.messages, ...added.messages },
        attributes: { ...known.attributes, ...added.attributes },
        values: { ...known.values, ...added.values },
        words: { ...known.words, ...added.words },
      })
    }
    for (const [tag, catalog] of Object.entries(schema)) this.schema.set(normalizeTag(tag), structuredClone(catalog))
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
    return [...tags].flatMap((tag) =>
      [this.schema.get(tag), this.catalogs.get(tag)].flatMap((catalog) => (catalog ? [{ language: languageOf(tag), catalog }] : [])))
  }
}

type Source = { language: string; catalog: Catalog }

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
    for (const { catalog } of this.sources) {
      const label = findByName(catalog.attributes, name)
      if (label !== undefined) return fill(label, positions(name))
    }
    return this.formatLabel(name)
  }

  value(name: string, value: Value): string {
    const word = isContainer(value) ? 'list' : value === null ? 'empty' : typeof value === 'boolean' ? String(value) : toText(value)
    for (const { catalog } of this.sources) {
      const text = isContainer(value) ? undefined : own(findByName(catalog.values, name), word)
      if (text !== undefined) return text
    }
    if (typeof value === 'string' || typeof value === 'number') return word
    for (const { catalog } of this.sources) {
      const text = own(catalog.words, word)
      if (text !== undefined) return text
    }
    return word
  }

  /** The message for a failed rule. `count` chooses the plural form. */
  message(field: Field, rule: string, variant: string | undefined, words: Words, count: number, fallback: string | undefined): string {
    const { text, language } = this.find(field.name, rule, variant, fallback)
    const form = typeof text === 'string' ? text : text[pluralIndex(language, count)] ?? text[0]!
    const label = this.label(field.name)
    return fill(form, { ...positions(field.name), ...words, attribute: label, input: this.value(field.name, field.value) })
  }

  private find(name: string, rule: string, variant: string | undefined, fallback: string | undefined): { text: MessageText; language: string } {
    for (const { catalog, language } of this.sources) {
      const text = findMessage(catalog.messages, name, rule, variant)
      if (text !== undefined) return { text, language }
    }
    if (fallback !== undefined) return { text: fallback, language: 'en' }
    return this.find(name, 'invalid', undefined, 'The :attribute is not valid.')
  }
}

function own<T>(map: { [key: string]: T } | undefined, key: string): T | undefined {
  return map && Object.hasOwn(map, key) ? map[key] : undefined
}

/** The exact name first, then names with `*`. */
function findByName<T>(map: { [name: string]: T } | undefined, name: string): T | undefined {
  const exact = own(map, name)
  if (exact !== undefined) return exact
  const key = map && Object.keys(map).find((key) => key.includes('*') && matchesName(key, name))
  return key === undefined ? undefined : map![key]
}

/** Laravel's order: `field.rule`, then `rule`, then `field`. For each, the first match in the file wins. */
function findMessage(messages: Catalog['messages'], name: string, rule: string, variant: string | undefined): MessageText | undefined {
  if (!messages) return undefined
  const names = Object.keys(messages)
  for (const wanted of [`${name}.${rule}`, rule, name]) {
    for (const key of names) {
      if (!matchesName(key, wanted)) continue
      let message: Message | undefined = messages[key] as Message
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

/** A `*` stands for one part of a dotted name. */
function matchesName(pattern: string, name: string): boolean {
  if (!pattern.includes('*')) return pattern === name
  const parts = name.split('.')
  const wanted = pattern.split('.')
  return wanted.length === parts.length && wanted.every((part, i) => part === '*' || part === parts[i])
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
 */
function fill(text: string, words: Words): string {
  return text.replace(/:([A-Za-z]+(?:[_-][A-Za-z]+)*)/g, (whole, token: string) => {
    for (let end = token.length; end > 0; end--) {
      const name = token.slice(0, end)
      const word = own(words, name.toLowerCase())
      if (word === undefined) continue
      const { items, separator } = typeof word === 'string' ? { items: [word], separator: '' } : word
      if (name === name.toLowerCase()) return items.join(separator) + token.slice(end)
      if (name === name.toUpperCase()) return upperCase(items.join(separator)) + token.slice(end)
      if (name === upperFirst(name.toLowerCase())) return items.map(upperFirst).join(separator) + token.slice(end)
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
