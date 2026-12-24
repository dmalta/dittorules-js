# Ditto Rules

Data validation for JavaScript and TypeScript, with rules in Laravel's syntax. Use the same rules for input validation in the browser and on the
server. The rules are easy to write in YAML, but the package does not read YAML: it takes a plain object. The [Python
package](https://github.com/dmalta/dittorules-py) with the same name takes the same rules and gives the same answers: same failures, same
messages, same order.

```sh
npm install dittorules
```

Needs Node 22.18 or newer. It has no dependencies.

## Rules in YAML

```yaml
rules:
  email: required|email|max:255|unique:users,email
  type: required|in:person,company
  vat: required_if:type,company|nullable|string|max:20
  code:
    - required
    - regex:/^(A|B)\d{3}$/        # a list, because the pattern contains |
  items: required|array|min:1
  items.*.qty: required|integer|between:1,99
  items.*.city:
    - [in, "São Paulo, SP", Rio]  # the rule name, then one parameter per item

messages:
  email.unique: We already have an account for :input.
  items.*.qty:
    required: How many do you need on line :position?

attributes:
  vat: VAT number

values:
  type:
    company: a company

locales:
  pt-BR:
    attributes: { vat: CNPJ }
```

The names, parameters and meaning are those of [Laravel's validation rules](https://laravel.com/docs/validation#available-validation-rules).
Rules about files, and rules that need a Laravel app or the network, are not included. A mistake in the rules, such as an unknown
name, gives a `SchemaError` when they load.

### Loading the file

The package does not read files. It takes the plain object that a YAML or JSON library gives, so use the library that your app already has:

```ts
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const schema = parse(readFileSync('signup.yaml', 'utf8'), { schema: 'failsafe' })
```

YAML libraries do not agree about values without quotes: `no` can be text or false, `12:30` can be text or 750, and `2026-01-01` can be text
or a date. The option above keeps every value as text, so the same file means the same in both languages. Without it, put quotes around such
values. Numbers in lists, such as `[in, 1, 2]`, work in both ways here. In PHP they match nothing, so write `[in, "1", "2"]` for a file
that Laravel reads too. Other types that should be text give a `SchemaError`.

Also put quotes around text that starts with a special character such as `*` or `[`, or that contains `: ` or ` #`. Without quotes, YAML
drops everything after ` #` as a comment.

## Use

```ts
import { Validator } from 'dittorules'

const signup = new Validator(schema)   // once, when the app starts

const result = signup.validate(data, { locale: 'pt-BR', database })
result.valid       // true or false
result.errors      // { 'items.0.qty': ['...'] }
result.failures    // [{ field, rule, params, message }], in order
result.validated   // only the fields that have rules, or null when not valid
```

A validator never changes, so all requests can share it. `data` is what
`JSON.parse` can return. Anything else, such as a `Date`, gives a `DataError`. `now` sets the time for rules such as `after:today`.
All dates without an offset are in UTC.

### Data that you do not trust

- `array` accepts lists and also maps, as in Laravel, where both are one type. The rules for `roles.*` check the values of a map and not
  its keys. So with `roles: array` and `roles.*: in:user,editor` the data `{"roles": {"admin": "user"}}` is valid, and `Object.keys` gives
  the unchecked key `admin`. Where your app needs a list, also check `Array.isArray(value)`. The rule `list` refuses such keys, but still
  accepts a map with the keys `0`, `1`, `2` and so on. For a map, name the allowed keys, as in `array:name,email`.
- Names with `*` may stand for at most 100,000 places in the data, all together. More give a `DataError` before any rule runs.
  `new Validator(schema, { maxFields: 500_000 })` changes the limit. `max` on a list does not stop the rules of its elements.
- Messages can repeat a long text from another field. When they repeat too much of it, the data gives a `DataError`, so expect that error
  for any input and answer it as you answer data that is not valid.
- Numbers are 64-bit floats, so whole numbers beyond 2^53 are rounded. Send such IDs as text.

### Text is cleaned first

As in a Laravel app, text is trimmed and empty text becomes null before the rules run. So an optional field needs `nullable`.
`validated` has the cleaned values. The fields `password`, `password_confirmation` and `current_password` are not trimmed.

```yaml
clean: { except: [pin, "secrets.*"] }   # do not trim these
# clean: false                          # or change nothing at all
```

## Your own rules

```ts
import type { CustomRule } from 'dittorules'

const rules: Record<string, CustomRule> = {
  even: (value) => Number(value) % 2 === 0,
  after_field: {
    check: (value, params, { get }) => String(value) > String(get(params[0]!) ?? ''),
    message: 'The :attribute must come after :values.',
    implicit: false,   // true: also run when the field is missing or empty
  },
}
new Validator({ rules: { qty: 'even', end: 'after_field:start' } }, { rules })
```

Rules get the value as it is in the data, so check its type first. They must return `true` or `false`, not a promise. To look something up first, do it before and put the answer in the data.

## Databases

`unique` and `exists` ask an adapter. It gets a description of the question and returns a number, or a promise with
`validateAsync`. `MemoryDatabase` answers from lists of rows, for tests.

```ts
import { DatabaseSync } from 'node:sqlite'
import type { Database, Query } from 'dittorules'

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
const OPERATORS = { '=': '= ?', '!=': '<> ?', null: 'is null', not_null: 'is not null' }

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
```

Bind the values and quote the names, as here. Names of tables and columns come only from the rules, never from the data.
In `unique:users,email,[id]` the ID comes from the data, so use it only with an ID that you checked.

Each element of `ids.*` with `exists` is one question. `ids` with `array|exists:users,id` is one question for the whole list.
When a list has failed a rule, such as `max:100`, there are no questions about its elements.

### From the browser

The browser has no database, so `BackendDatabase` sends each question to your backend. Both sides load the same rules:

```ts
import { BackendDatabase, Validator } from 'dittorules'

const database = new BackendDatabase('/checks/signup', { headers: { 'X-CSRF-Token': token } })
const result = await new Validator(schema).validateAsync(data, { database })
```

On the backend, `answer` gets the question as `JSON.parse` returns it. Send the number back as JSON:

```ts
import { DataError } from 'dittorules'

app.post('/checks/signup', async (request, response) => {
  try {
    response.json(await signup.answerAsync(request.body, database))   // `answer` when the adapter returns no promise
  } catch (error) {
    if (!(error instanceof DataError)) throw error
    response.sendStatus(400)
  }
})
```

The backend can also be Python, with the same method.
`answer` compares the question with the rules, because anyone can send one. A question that the rules do not ask gives a `DataError`, and the
database is not asked. The answer tells only whether the rule passes, not how many rows there are. Still, people can use it to find out whether
an e-mail address has an account, as in any sign-up form. So limit how often it can be called, and check who is asking where that matters.
The other rules of the field, such as `integer` or `max:100`, are not checked here, so limit the size of the request too. A question with more
than 100,000 values gives a `DataError`, and `maxFields` changes that limit.
With `unique:users,email,[id]` the caller also chooses the ID.

Each question is one request, one after the other. The check in the browser is for the user. Validate again on the backend when the form
arrives.

### Answers from your own functions

`FunctionDatabase` has one function per table, for a service or an API instead of a database. It works in the browser and on the backend. Each
function returns how many rows match:

```ts
const database = new FunctionDatabase({
  customers: async ({ values }) => (await crm.hasCustomer(values[0]) ? 1 : 0),
  products: ({ values }) => new Set(catalog.map(({ sku }) => sku).filter((sku) => values.includes(sku))).size,
})
```

The function gets the whole question. When `distinct` is true, as for `array|exists:products,sku`, count the different values that you find.
Two rows with the same value must count once, or a value that is not there can pass. If the rule has more conditions or an ID to ignore, they
are in `conditions` and `exclude`.

## Messages and languages

English (`en`) and Brazilian Portuguese (`pt-BR`) are built in. The search goes from the language you ask for, to others of the same
language, to the `locale` of the rules file, to English. In each language, texts in the rules file win over catalogs, and
`field.rule` wins over `rule`, which wins over `field`.

| Placeholder | Meaning |
| --- | --- |
| `:attribute`, `:input` | Label and value of the field. `:Attribute` and `:ATTRIBUTE` change the case |
| `:min`, `:max`, `:size`, `:other`, `:value`, `:values`, `:date`, `:format`, `:digits`, `:decimal` | Parameters of the rule, as in Laravel |
| `:unexpected` | Entries that `array:a,b` and `array_keys` do not allow |
| `:example` | An address that `url` accepts, such as `https://example.com` |
| `:index`, `:position` | Place in a list, from 0 and from 1. `:second-position` is for lists in lists |

A message can be one text, a list of plural forms, or a map with a text per kind of value. The kinds are `string`, `numeric` and `array`
for sizes, `date` and `field` for what a date is compared with, and `type` and `entries` for `array`:

```yaml
messages:
  min:
    string: [":Attribute needs :min character.", ":Attribute needs :min characters."]
    numeric: ":Attribute must be :min or more."
    array: [":Attribute needs :min item.", ":Attribute needs :min items."]
```

```ts
new Validator(schema, {
  catalogs: { fr: { messages: { required: 'Le champ :attribute est obligatoire.' } } },
  formatLabel: (field) => field,   // default: the last part in plain words, so items.0.unit_price gives "unit price"
})
```

## Credits and license

MIT for our own code. This package is a port of Laravel's validation, with parts from other open source projects. [NOTICE](https://github.com/dmalta/dittorules-js/blob/main/NOTICE) lists
them with their licenses (MIT, BSD 3-Clause and Unicode). It is not affiliated with Laravel or endorsed by it.
