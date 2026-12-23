/** The rules are wrong. Raised when a `Validator` is built, never because of input. */
export class SchemaError extends Error {
  override name = 'SchemaError'
}

/**
 * The input is not JSON-like: a date, a function, a number that is not finite, broken Unicode, nested too deeply, or above a `Limit`.
 * Also for a question to `answer` that the rules do not ask.
 */
export class DataError extends Error {
  override name = 'DataError'
}

/** Counts what a run makes from the data, and refuses the data when it is too much. Without this, a small request could fill the memory. */
export class Limit {
  private readonly most: number
  private readonly message: string
  private used = 0

  constructor(most: number, message: string) {
    this.most = most
    this.message = message
  }

  add(amount: number): void {
    this.used += amount
    if (this.used > this.most) throw new DataError(this.message)
  }
}
