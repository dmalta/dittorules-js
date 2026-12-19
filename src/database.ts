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
    const name = query.connection ? `${query.connection}.${query.table}` : query.table
    const rows = Object.hasOwn(this.tables, name) ? this.tables[name] : undefined
    if (!rows) throw new Error(`There is no table "${query.table}"`)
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
