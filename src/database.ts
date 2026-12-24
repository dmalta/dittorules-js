import { looseEquals, toText, type Value } from './values.ts'

/** What `unique` and `exists` ask. Adapters must bind the values and quote the names. */
export interface Query {
  /** The part before the dot in `unique:other.users`, or null. */
  connection: string | null
  table: string
  column: string
  /** Texts to look for in the column, or `[null]` to look for null. */
  values: string[] | [null]
  /** True: count the different values that were found. False: count rows. */
  distinct: boolean
  /** Skip the row that has this value in this column. */
  exclude: { column: string; value: string } | null
  conditions: Condition[]
}

export type Condition =
  | { column: string; operator: '=' | '!='; value: string }
  | { column: string; operator: 'null' | 'not_null'; value: null }

/** Connects the rules to a database. Return a promise only when you use `validateAsync`. */
export interface Database {
  count(query: Query): number | Promise<number>
}

/** Answers from lists of rows. For tests and small fixed tables. */
export class MemoryDatabase implements Database {
  private readonly tables: Record<string, Record<string, Value>[]>

  constructor(tables: Record<string, Record<string, Value>[]>) {
    this.tables = tables
  }

  count(query: Query): number {
    const rows = entryOf(this.tables, query, 'table')
    const same = (cell: Value, value: string | null): boolean => (cell === null ? value === null : value !== null && looseEquals(cell, value))
    const found = rows.filter((row) => {
      const cell = (column: string): Value => (Object.hasOwn(row, column) ? row[column] ?? null : null)
      if (query.exclude && same(cell(query.exclude.column), query.exclude.value)) return false
      return query.values.some((value) => same(cell(query.column), value)) &&
        query.conditions.every(({ column, operator, value }) => {
          if (operator === 'null' || operator === 'not_null') return (cell(column) === null) === (operator === 'null')
          return cell(column) !== null && same(cell(column), value) === (operator === '=')
        })
    })
    return query.distinct ? new Set(found.map((row) => toText(row[query.column]!))).size : found.length
  }
}

/**
 * Answers from your own functions, one per table. Each returns how many rows match, or a promise of it. When `distinct` is true,
 * it returns how many different values it found, so that two rows with the same value count once.
 */
export class FunctionDatabase implements Database {
  private readonly functions: Record<string, Database['count']>

  constructor(functions: Record<string, Database['count']>) {
    this.functions = functions
  }

  count(query: Query): number | Promise<number> {
    return entryOf(this.functions, query, 'function for the table')(query)
  }
}

export interface BackendOptions {
  headers?: Record<string, string>
  /** Whether to send cookies, as in `fetch`. */
  credentials?: 'omit' | 'same-origin' | 'include'
}

/** For the browser: sends each question to your backend, which answers with `Validator.answer`. Use it with `validateAsync`. */
export class BackendDatabase implements Database {
  private readonly url: string
  private readonly options: BackendOptions

  constructor(url: string, options: BackendOptions = {}) {
    this.url = url
    this.options = options
  }

  async count(query: Query): Promise<number> {
    const { headers, ...options } = this.options
    const sent = new Headers(headers)
    sent.set('Content-Type', 'application/json')
    const response = await fetch(this.url, {
      ...options,
      method: 'POST',
      headers: sent,
      body: JSON.stringify(query),
    })
    if (!response.ok) throw new Error(`The backend answered with status ${response.status}`)
    return await response.json() as number
  }
}

function entryOf<T>(entries: Record<string, T>, { connection, table }: Query, kind: string): T {
  const name = connection ? `${connection}.${table}` : table
  const entry = Object.hasOwn(entries, name) ? entries[name] : undefined
  if (!entry) throw new Error(`There is no ${kind} "${name}"`)
  return entry
}
