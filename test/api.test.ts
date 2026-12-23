import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { BackendDatabase, DataError, FunctionDatabase, MemoryDatabase, SchemaError, Validator, type Query } from '../src/index.ts'
import { SqliteDatabase } from './sqlite.ts'

test('a schema with everything', () => {
  const signup = new Validator({
    locale: 'en',
    rules: { email: 'required|email', items: 'required|array|min:2', 'items.*.qty': 'required|integer|min:1' },
    messages: { 'items.*.qty.required': 'How many of line :position?' },
    attributes: { email: 'e-mail address' },
    locales: { 'pt-BR': { attributes: { email: 'e-mail' } } },
  })
  const data = { email: ' x ', items: [{ qty: 2, extra: true }, {}], other: 1 }
  const result = signup.validate(data)
  assert.equal(result.valid, false)
  assert.equal(result.validated, null)
  assert.deepEqual(result.errors, {
    email: ['Please enter a full e-mail address, such as name@example.com.'],
    'items.1.qty': ['How many of line 2?'],
  })
  assert.deepEqual(result.failures[1], { field: 'items.1.qty', rule: 'required', params: [], message: 'How many of line 2?' })
  assert.deepEqual(signup.validate(data, { locale: 'pt-BR' }).errors.email, ['Informe o endereço completo em e-mail, como nome@exemplo.com.'])
  assert.deepEqual(data, { email: ' x ', items: [{ qty: 2, extra: true }, {}], other: 1 }, 'the input stays as it was')

  const good = signup.validate({ email: ' ana@x.com ', items: [{ qty: 2, extra: true }, { qty: '1' }], other: 1 })
  assert.deepEqual(good, { valid: true, errors: {}, failures: [], validated: { email: 'ana@x.com', items: [{ qty: 2 }, { qty: '1' }] } })
})

test('custom rules', () => {
  const rules = {
    even: (value: unknown) => Number(value) % 2 === 0,
    sum_of: {
      check: (value: unknown, params: string[], { get }: { get(field: string): unknown }) =>
        value === params.reduce((sum, name) => sum + Number(get(name)), 0),
      message: 'The :attribute is not the sum of :values.',
    },
    here: { check: (value: unknown) => value !== null, implicit: true },
  }
  const schema = { rules: { a: 'even', 'r.*.total': 'SumOf:r.*.x,r.*.y', b: 'here' }, messages: { here: 'We need :attribute' } }
  const result = new Validator(schema, { rules }).validate({ a: 3, r: [{ total: 3, x: 1, y: 2 }, { total: 4, x: 1, y: 2 }] })
  assert.deepEqual(result.errors, {
    a: ['The a is not valid. Please check it and try again.'],
    b: ['We need b'],
    'r.1.total': ['The total is not the sum of r.*.x, r.*.y.'],
  })
  const broken = new Validator({ rules: { a: 'late' } }, { rules: { late: (async () => true) as any } })
  assert.throws(() => broken.validate({ a: 1 }), /"late" must return true or false/)
  assert.throws(() => new Validator({ rules: {} }, { rules: { 'not valid': () => true } }), SchemaError)
})

test('own texts and labels', () => {
  const options = { catalogs: { fr: { messages: { required: 'Il manque : :attribute' } } }, formatLabel: (name: string) => name.toUpperCase() }
  const validator = new Validator({ rules: { 'a.b': 'required', c: 'integer' } }, options)
  assert.deepEqual(validator.validate({ c: 'x' }, { locale: 'fr' }).errors, {
    'a.b': ['Il manque : A.B'],
    c: ['The C must be a whole number, such as 12.'],
  })
  assert.throws(() => new Validator({ rules: {} }, { catalogs: { fr: { message: {} } as any } }), SchemaError)
})

test('the time', () => {
  const validator = new Validator({ rules: { day: 'after:today' } })
  assert.equal(validator.validate({ day: '2020-01-02' }, { now: new Date('2020-01-01T23:59:59Z') }).valid, true)
  assert.equal(validator.validate({ day: '2020-01-02' }, { now: new Date('2020-01-02T00:00:00Z') }).valid, false)
  assert.equal(validator.validate({ day: '2020-01-02' }).valid, false)
  assert.throws(() => validator.validate({}, { now: new Date('x') }), TypeError)
})

test('SQLite', async () => {
  const database = new SqliteDatabase()
  database.run('create table users (id integer primary key, email text, active integer, "odd ""name" text)')
  database.run(`insert into users values (1, 'ana@x.com', 1, null), (2, 'bob@x.com', 0, 'x')`)
  const check = (rule: string, value: unknown, more = {}) => new Validator({ rules: { f: rule } }).validate({ f: value, ...more }, { database }).valid
  assert.equal(check('unique:users,email', 'ana@x.com'), false)
  assert.equal(check('unique:users,email', "x' or 1=1 --"), true)
  assert.equal(check('unique:users,email,1', 'ana@x.com'), true)
  assert.equal(check('unique:users,email,[me]', 'ana@x.com', { me: 2 }), false)
  assert.equal(check('unique:users,email,NULL,id,active,1', 'bob@x.com'), true)
  assert.equal(check('exists:users,email,active,!1', 'bob@x.com'), true)
  assert.equal(check('exists:users,email,"odd ""name",NULL', 'bob@x.com'), false)
  assert.equal(check('exists:users,email,"odd ""name",NOT_NULL', 'bob@x.com'), true)
  assert.equal(check('array|exists:users,id', [1, 2, 2]), true)
  assert.equal(check('array|exists:users,id', [1, 3]), false)
  assert.throws(() => check('exists:nothing,id', 1), /no such table/, 'errors of the adapter pass through')
})

test('databases that answer later', async () => {
  const memory = new MemoryDatabase({ users: [{ id: 1 }] })
  const database = { count: async (query: Query) => memory.count(query) }
  const validator = new Validator({ rules: { 'ids.*': 'exists:users,id' } })
  assert.deepEqual((await validator.validateAsync({ ids: [1, 2] }, { database })).errors, {
    'ids.1': ['We could not find that ids. Please check it and try again.'],
  })
  assert.equal((await validator.validateAsync({ ids: [1] }, { database: memory })).valid, true)
  assert.throws(() => validator.validate({ ids: [1] }, { database }), /use validateAsync/)
  assert.throws(() => validator.validate({ ids: [1] }), /pass a database/)
  await assert.rejects(validator.validateAsync({ ids: [1] }, { database: { count: () => Promise.reject(new RangeError('down')) } }), RangeError)
})

const ACCOUNT = { rules: { email: 'unique:users,email,[id],key,tenant,7', id: 'nullable', 'ids.*': 'exists:users,id', list: 'array|exists:users,id' } }
const USERS = { users: [{ id: 1, email: 'ana@x.com', key: 'a\\b', tenant: 7 }, { id: 2, email: 'ana@x.com', key: '5', tenant: 7 }] }

test('a browser that asks a backend', async (t) => {
  const backend = new Validator(ACCOUNT)
  const seen: unknown[] = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    seen.push([request.method, request.headers['content-type'], request.headers['x-token']])
    try {
      response.end(JSON.stringify(backend.answer(JSON.parse(body), new MemoryDatabase(USERS))))
    } catch (error) {
      response.writeHead(error instanceof DataError ? 400 : 500).end()
    }
  }).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise((done) => server.once('listening', done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const database = new BackendDatabase(url, { headers: { 'X-Token': 'x', 'content-type': 'text/plain' } })
  const data = { email: 'ana@x.com', ids: [1, 3], list: [1, 2, 2] }
  assert.deepEqual(await backend.validateAsync(data, { database }), backend.validate(data, { database: new MemoryDatabase(USERS) }))
  assert.equal(seen.length, 4)
  assert.deepEqual([(seen[0] as string[])[0], (seen[0] as string[])[2]], ['POST', 'x'])
  assert.match((seen[0] as string[])[1]!, /application\/json/)
  const other = new Validator({ rules: { a: 'exists:secrets,id' } })
  await assert.rejects(other.validateAsync({ a: 1 }, { database }), /status 400/)
})

test('a backend answers only what its rules ask', async () => {
  const validator = new Validator(ACCOUNT)
  const memory = new MemoryDatabase(USERS)
  const ask = (data: object) => {
    const asked: Query[] = []
    validator.validate(data, { database: { count: (query) => asked.push(query) } })
    return JSON.parse(JSON.stringify(asked[0]))
  }
  const email = ask({ email: 'ana@x.com' })
  assert.equal(memory.count(email), 2)
  assert.equal(validator.answer(email, memory), 1, 'it does not tell how many rows there are')
  for (const id of ['a\\\\b', '5', ' 5 ', '\\ 5', '\\null', 'null', '', '\u{1f600}\n']) {
    const question = ask({ email: 'ana@x.com', id })
    validator.answer(question, { count: (query) => (assert.deepEqual(query, question), 0) })
  }
  const list = ask({ list: [1, 2] })
  assert.equal(validator.answer(list, memory), 2)
  assert.equal(validator.answer({ ...list, values: ['1', '3'] }, memory), 0)

  const never = { count: () => assert.fail('the database was asked') }
  for (const question of [
    undefined, null, 'x', 5, [], {}, [email],
    { ...email, column: 'password' }, { ...email, table: 'secrets' }, { ...email, connection: 'other' },
    { ...email, conditions: [] }, { ...email, conditions: [{ ...email.conditions[0], value: '8' }] }, { ...email, conditions: null },
    { ...email, exclude: { column: 'password', value: 'x' } }, { ...email, exclude: { column: 'key', value: 5 } }, { ...email, exclude: { column: 'key' } },
    { ...email, values: [] }, { ...email, values: ['a', 'b'] }, { ...email, values: [5] }, { ...email, values: [{}] }, { ...email, values: ['\ud800'] },
    { ...email, values: 'x' }, { ...email, distinct: true }, { ...email, distinct: 1 }, { ...email, extra: 1 },
    { ...list, values: [] }, { ...list, values: ['1', '1'] }, { ...list, values: ['1', null] }, { ...list, exclude: { column: 'id', value: '1' } },
  ]) assert.throws(() => validator.answer(question, never), DataError, JSON.stringify(question))

  const later = { count: async (query: Query) => memory.count(query) }
  assert.equal(await validator.answerAsync(email, later), 1)
  assert.throws(() => validator.answer(email, later), /use answerAsync/)
  await assert.rejects(validator.answerAsync({}, later), DataError)
  const own = new Validator({ rules: { a: 'unique:users,id' } }, { rules: { unique: () => true } })
  assert.throws(() => own.answer({ ...list, distinct: false, values: ['1'] }, never), DataError, 'a rule of your own asks nothing')
})

test('answers from functions', async () => {
  const database = new FunctionDatabase({ users: ({ values }) => Number(values[0] === '1'), 'crm.users': async () => 1 })
  const check = (rule: string, value: unknown) => new Validator({ rules: { f: rule } }).validateAsync({ f: value }, { database })
  assert.equal((await check('exists:users,id', 1)).valid, true)
  assert.equal((await check('exists:users,id', 2)).valid, false)
  assert.equal((await check('exists:crm.users,id', 2)).valid, true)
  for (const table of ['nothing', 'constructor', 'other.users']) await assert.rejects(check(`exists:${table},id`, 1), /There is no function for the table/)
})

test('data that is not like JSON', () => {
  const validator = new Validator({ rules: { a: 'required' } })
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  for (const a of [new Date(), new Map(), () => 1, Symbol('x'), 5n, NaN, Infinity, '\ud800', cycle]) {
    assert.throws(() => validator.validate({ a }), DataError)
  }
  for (const data of [null, 'x', 5, undefined]) assert.throws(() => validator.validate(data), DataError)
  assert.deepEqual(validator.validate({ a: undefined }).failures[0]!.rule, 'required')
  assert.equal(validator.validate(Object.assign(Object.create(null), { a: 1 })).valid, true)
  assert.equal(validator.validate(Object.create({ a: 1 })).valid, false, 'only own properties count')
})

test('adapters, custom rules and callers cannot change a validator', () => {
  const schema = { rules: { f: 'exists:users,id,a,1', g: 'own:x,y' }, messages: { required: 'one' } }
  const own = (_: unknown, params: string[]) => params.shift() === 'x'
  const validator = new Validator(schema, { rules: { own } })
  const sizes: number[] = []
  const database = {
    count({ conditions }: Query): number {
      sizes.push(conditions.push({ column: 'tenant', operator: '=', value: '1' }))
      return 1
    },
  }
  for (let i = 0; i < 2; i++) assert.equal(validator.validate({ f: 1, g: 1 }, { database }).valid, true)
  assert.deepEqual(sizes, [2, 2])
  const texts = { required: 'one' }
  const other = new Validator({ rules: { f: 'required' }, messages: texts })
  texts.required = 'two'
  assert.deepEqual(other.validate({}).errors, { f: ['one'] })
})

test('wrong options and answers', () => {
  const build = (rule: any) => () => new Validator({ rules: { f: 'own' } }, { rules: { own: rule } })
  for (const rule of [null, 5, {}, { check: () => true, message: 5 }, { check: () => true, implicit: 'false' }]) assert.throws(build(rule), SchemaError)
  const exists = new Validator({ rules: { f: 'exists:users,id' } })
  for (const answer of [NaN, 1.5, true, '1', null]) assert.throws(() => exists.validate({ f: 1 }, { database: { count: () => answer as any } }), TypeError)
  const far = new Validator({ rules: { f: 'own' } }, { rules: { own: (_, __, { get }) => get('items.*.x') === undefined } })
  assert.throws(() => far.validate({ f: 1 }), /"items\.\*\.x" has more \* than the field itself/)
})

test('numbers and other types in lists of parameters', () => {
  const check = (value: unknown, ...params: unknown[]) => new Validator({ rules: { f: [['in', ...params] as any] } }).validate({ f: value }).valid
  assert.equal(check('5', 1, 5.0), true)
  assert.equal(check('1.5', 1.5), true)
  for (const param of [true, null, undefined, new Date(0), NaN, Infinity, [1], {}, '\ud800']) assert.throws(() => check('x', param), SchemaError)
})

test('a long key above many values', () => {
  const validator = new Validator({ rules: { 'a.*.*': 'integer' } })
  assert.throws(() => validator.validate({ a: { ['k'.repeat(100_000)]: Array(1000).fill(1) } }), /too many values under long keys/)
  assert.equal(validator.validate({ a: { ['k'.repeat(1000)]: Array(1000).fill(1) } }).valid, true)
})
