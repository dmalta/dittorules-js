import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DataError, Validator } from '../src/index.ts'
import { answer } from './answer.ts'

// Compared as text, so that the order of keys counts too.
for (const name of ['laravel', 'messages', 'errors']) {
  test(`shared fixtures: ${name}`, () => {
    const lines = readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8').trimEnd().split('\n')
    assert.ok(lines.length >= 100)
    for (const line of lines) {
      const fixture = JSON.parse(line)
      const { id, ...result } = answer(fixture, name === 'laravel')
      for (const key of ['failures', 'queries', 'validated']) if (result[key]?.length === 0) delete result[key]
      assert.equal(JSON.stringify(result, sortQueries), JSON.stringify(fixture.expected, sortQueries), id)
    }
  })
}

test('a backend answers all questions of the shared fixtures, and only for the same rules', () => {
  let asked = 0
  for (const line of readFileSync(new URL('./fixtures/laravel.jsonl', import.meta.url), 'utf8').trimEnd().split('\n')) {
    const { id, schema, expected } = JSON.parse(line)
    for (const question of expected.queries ?? []) {
      asked++
      const enough = question.values.length
      const asks: unknown[] = []
      assert.equal(new Validator(schema).answer(question, { count: (query) => (asks.push(query), 1000) }), enough, id)
      assert.deepEqual(asks, [question], id)
      assert.throws(() => new Validator(schema).answer({ ...question, table: 'secrets' }, { count: () => 1 }), DataError)
    }
  }
  assert.ok(asked >= 50, String(asked))
})

/** The parts of a query have no order. */
function sortQueries(key: string, value: any): unknown {
  return key === 'queries' ? value.map((query: object) => Object.fromEntries(Object.entries(query).sort())) : value
}
