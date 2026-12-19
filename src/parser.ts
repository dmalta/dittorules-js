import { SchemaError } from './errors.ts'
import { toText, trim } from './values.ts'

/** One rule as written: its name and parameters, still as text. */
export type ParsedRule = { name: string; params: string[]; source: string }

/** Reads the rules of one field: `required|max:5`, or a list whose items are `max:5` or `[max, 5]`. */
export function parseRules(rules: unknown): ParsedRule[] {
  if (typeof rules === 'string') return checked(rules).split('|').flatMap(parseText)
  if (!Array.isArray(rules)) throw new SchemaError('rules must be text or a list')
  return rules.flatMap((rule: unknown) => {
    if (typeof rule === 'string') return parseText(checked(rule))
    if (Array.isArray(rule) && typeof rule[0] === 'string') {
      const [name, ...params] = rule.map(parameter) as [string, ...string[]]
      return { name: trim(name), params, source: [name, ...params].join(', ') }
    }
    throw new SchemaError('each rule in a list must be text, or a list with its name and parameters. Put quotes around text with special characters')
  })
}

/**
 * Numbers are accepted because YAML reads `[in, 1, 2]` as numbers. Other types are refused, because their text is not certain.
 * Differs from Laravel: there `in` compares such numbers strictly, so text from a form never matches them.
 */
function parameter(value: unknown): string {
  if (typeof value === 'string') return checked(value)
  if (typeof value === 'number' && Number.isFinite(value)) return toText(value)
  throw new SchemaError('parameters must be text or numbers. Put quotes around values such as true, yes, null and 2026-01-01')
}

function checked(text: string): string {
  if (!text.isWellFormed()) throw new SchemaError('the text has broken Unicode')
  return text
}

function parseText(source: string): ParsedRule[] {
  if (trim(source) === '') return []
  const colon = source.indexOf(':')
  if (colon < 0) return [{ name: trim(source), params: [], source }]
  const name = trim(source.slice(0, colon))
  const text = source.slice(colon + 1)
  // A pattern may contain commas and quotes.
  return [{ name, params: /^not_?regex$|^regex$/i.test(name) ? [text] : parseParams(text), source }]
}

/**
 * PHP's `str_getcsv` with a backslash as the escape character.
 * Differs from PHP: empty text gives no parameters, not one empty parameter.
 */
function parseParams(text: string): string[] {
  if (text === '') return []
  const end = /\r?\n?$/.exec(text)!.index
  const params: string[] = []
  let at = 0
  for (;;) {
    let start = at
    while (' \t\v\f'.includes(text[start] ?? 'x')) start++
    let param = ''
    if (text[start] === '"') {
      at = start + 1
      while (at < text.length) {
        if (text[at] === '"') {
          if (text[at + 1] !== '"') break
          at++
        } else if (text[at] === '\\' && at + 1 < text.length) param += text[at++]!
        param += text[at++]!
      }
      at++
    }
    const comma = text.indexOf(',', at)
    params.push(param + text.slice(at, comma < 0 ? Math.max(end, at) : comma))
    if (comma < 0) return params
    at = comma + 1
  }
}
