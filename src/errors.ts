/** The rules are wrong. Raised when a `Validator` is built, never because of input. */
export class SchemaError extends Error {
  override name = 'SchemaError'
}

/** The input is not JSON-like: a date, a function, a number that is not finite, broken Unicode, or nested too deeply. */
export class DataError extends Error {
  override name = 'DataError'
}
