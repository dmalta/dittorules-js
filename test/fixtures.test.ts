import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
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

/** The parts of a query have no order. */
function sortQueries(key: string, value: any): unknown {
  return key === 'queries' ? value.map((query: object) => Object.fromEntries(Object.entries(query).sort())) : value
}
