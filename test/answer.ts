import { readFileSync } from 'node:fs'
import { DataError, MemoryDatabase, SchemaError, Validator } from '../src/index.ts'

const CATALOG = JSON.parse(readFileSync(new URL('./fixtures/laravel-catalog.json', import.meta.url), 'utf8'))

/** The result for a case from the shared fixtures, as JSON shows it. With `laravel`, messages use Laravel's wording and labels. */
export function answer(test: any, laravel: boolean): any {
  const { id, schema, data, now = 1797681600, tables = {}, locale } = test
  const queries: unknown[] = []
  let result: object
  try {
    const options = laravel ? { catalogs: CATALOG, formatLabel: laravelLabel(schema.rules) } : {}
    const memory = new MemoryDatabase(tables)
    const database = { count: (query: any) => (queries.push(query), tableOf(query) in tables ? memory.count(query) : 0) }
    result = new Validator(schema, options).validate(data, { database, locale, now: new Date(now * 1000) })
  } catch (error) {
    if (!(error instanceof SchemaError || error instanceof DataError)) throw error
    result = { error: `${error.name}: ${error.message}` }
  }
  return JSON.parse(JSON.stringify({ id, ...result, queries }))
}

/** Laravel shows the full name of fields that come from `*`, and plain words for others. */
function laravelLabel(rules: object) {
  const wildcards = Object.keys(rules).filter((name) => name.includes('*')).map((name) => name.split('.'))
  return (field: string) => {
    const parts = field.split('.')
    if (wildcards.some((name) => name.length === parts.length && name.every((part, i) => part === '*' || part === parts[i]))) return field
    if (/^[a-z]+$/.test(field)) return field
    const words = field.replace(/(^|[ \t\r\n\f\v])([a-z])/g, (_, space, letter) => space + letter.toUpperCase()).replace(/\s+/gu, '')
    return words.replace(/(.)(?=[A-Z])/gu, '$1_').toLowerCase().replaceAll('_', ' ')
  }
}

function tableOf({ connection, table }: any): string {
  return connection ? `${connection}.${table}` : table
}
