import { DatabaseSync } from 'node:sqlite'
import type { Database, Query } from '../src/index.ts'

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
const OPERATORS = { '=': '= ?', '!=': '<> ?', null: 'is null', not_null: 'is not null' }

/** The adapter from the README. */
export class SqliteDatabase implements Database {
  private readonly connection = new DatabaseSync(':memory:')

  count({ table, column, values, distinct, exclude, conditions }: Query): number {
    const binds: string[] = []
    const compare = (name: string, operator: keyof typeof OPERATORS, value: string | null) => {
      if (value !== null) binds.push(value)
      return `${quote(name)} ${OPERATORS[operator]}`
    }
    const where = [
      `(${values.map((value) => compare(column, value === null ? 'null' : '=', value)).join(' or ')})`,
      ...(exclude ? [compare(exclude.column, '!=', exclude.value)] : []),
      ...conditions.map(({ column, operator, value }) => compare(column, operator, value)),
    ]
    const what = distinct ? `distinct ${quote(column)}` : '*'
    const row = this.connection.prepare(`select count(${what}) as n from ${quote(table)} where ${where.join(' and ')}`).get(...binds)
    return row!.n as number
  }

  run(sql: string): void {
    this.connection.exec(sql)
  }
}
