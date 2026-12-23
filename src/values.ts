/**
 * How PHP reads, compares and prints values. Laravel's rules depend on it.
 * Differs from PHP: there is one kind of number. 5 and 5.0 are equal, and whole numbers beyond 2^53 are rounded.
 */

export type Value = null | boolean | number | string | Value[] | { [key: string]: Value }
export type Container = Value[] | { [key: string]: Value }

const INT_LIMIT = 2 ** 63
const NUMERIC = /^[ \t\n\r\v\f]*([+-]?(?:[0-9]+(\.[0-9]*)?|(\.[0-9]+))([eE][+-]?[0-9]+)?)[ \t\n\r\v\f]*$/

export function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null
}

/** PHP's `(string)`. Containers have no text form, so callers check for them first. */
export function toText(value: Value): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return numberToText(value)
  return value === true ? '1' : ''
}

/** Whole numbers print in full. Others print with 14 significant digits, as PHP does by default. */
export function numberToText(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < INT_LIMIT) return BigInt(value).toString()
  const [mantissa, power] = roundTo14(value)
  const exponent = Number(power)
  const sign = value < 0 ? '-' : ''
  const digits = mantissa.replace(/0+$/, '')
  if (exponent < -4 || exponent >= 14) {
    return `${sign}${digits[0]}.${digits.slice(1) || '0'}E${exponent < 0 ? '-' : '+'}${Math.abs(exponent)}`
  }
  if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0')
  const fraction = digits.slice(exponent + 1)
  return sign + whole + (fraction && `.${fraction}`)
}

/** 14 digits and the exponent. JS rounds an exact half up, while PHP and Python round it to even. */
function roundTo14(value: number): [string, string] {
  const [exact, exponent] = Math.abs(value).toExponential(60).replace('.', '').split('e') as [string, string]
  if (/^[02468]50*$/.test(exact.slice(13))) return [exact.slice(0, 14), exponent]
  const [digits, rounded] = Math.abs(value).toExponential(13).replace('.', '').split('e') as [string, string]
  return [digits, rounded]
}

const SPACE = ' \n\r\t\v\0'

/** PHP's `trim`. Laravel's own, wider trim is in `unicode`. */
export function trim(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && SPACE.includes(text[start]!)) start++
  while (end > start && SPACE.includes(text[end - 1]!)) end--
  return text.slice(start, end)
}

export function isBlank(value: Value): boolean {
  return typeof value === 'string' && /^[ \n\r\t\v\0]*$/.test(value)
}

/** PHP's `is_numeric`. */
export function isNumericText(text: string): boolean {
  return NUMERIC.test(text)
}

/** Laravel's `isNumeric`, which also refuses vertical tabs and form feeds. */
export function isNumeric(value: Value): value is number | string {
  return typeof value === 'number' || (typeof value === 'string' && NUMERIC.test(value) && !/[\v\f]/.test(value))
}

/** Number of characters, counting one emoji code point as one. */
export function textLength(text: string): number {
  let length = text.length
  for (let i = 0; i < text.length - 1; i++) {
    if ((text.charCodeAt(i) & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      length--
      i++
    }
  }
  return length
}

/** Objects do not know their size, and many fields may ask for the size of the same large one. */
const sizes = new WeakMap<object, number>()

/** Number of entries. `{}` and `[]` are both an empty array in PHP. */
export function count(container: Container): number {
  if (Array.isArray(container)) return container.length
  let size = sizes.get(container)
  if (size === undefined) sizes.set(container, (size = Object.keys(container).length))
  return size
}

export function removeKey(container: Container, key: string): void {
  delete (container as Record<string, Value>)[key]
  sizes.delete(container)
}

export function keysOf(container: Container): string[] {
  return Object.keys(container)
}

export function hasKey(container: Container, key: string): boolean {
  if (Array.isArray(container)) return /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) < container.length
  return Object.hasOwn(container, key)
}

export function child(container: Container, key: string): Value {
  return (container as Record<string, Value>)[key]!
}

/** PHP's `array_is_list`. An object with the keys 0, 1, 2 counts as a list, because PHP cannot tell the difference. */
export function isList(value: Value): boolean {
  return isContainer(value) && (Array.isArray(value) || keysOf(value).every((key, index) => key === String(index)))
}

/** PHP's `===`: same types, and for lists and objects the same keys in the same order. */
export function strictEquals(a: Value, b: Value): boolean {
  return pairsEqual(a, b, (left, right) => left === right, (left, right) => {
    const keys = keysOf(right)
    return keysOf(left).every((key, i) => key === keys[i])
  })
}

/** PHP's `==`. */
export function looseEquals(a: Value, b: Value): boolean {
  return pairsEqual(a, b, looseScalars, (left, right) => keysOf(left).every((key) => hasKey(right, key)))
}

/** Walks two values side by side, without recursion because input may be nested deeply. */
function pairsEqual(
  a: Value,
  b: Value,
  scalarsEqual: (a: Value, b: Value) => boolean,
  keysEqual: (a: Container, b: Container) => boolean,
): boolean {
  const pending: [Value, Value][] = [[a, b]]
  for (let pair = pending.pop(); pair; pair = pending.pop()) {
    const [left, right] = pair
    if (isContainer(left) && isContainer(right)) {
      if (count(left) !== count(right) || !keysEqual(left, right)) return false
      for (const key of keysOf(left)) pending.push([child(left, key), child(right, key)])
    } else if (!scalarsEqual(left, right)) return false
  }
  return true
}

/** At most one side is a container here. */
function looseScalars(a: Value, b: Value): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') return toBoolean(a) === toBoolean(b)
  if (a === null || b === null) {
    const other = a === null ? b : a
    return typeof other === 'string' ? other === '' : !toBoolean(other)
  }
  if (isContainer(a) || isContainer(b)) return false
  if (a === b) return true
  const left = numericParts(a)
  const right = numericParts(b)
  return left && right ? numericEquals(left, right) : toText(a) === toText(b)
}

export function toBoolean(value: Value): boolean {
  if (isContainer(value)) return count(value) > 0
  return value !== null && value !== false && value !== 0 && value !== '' && value !== '0'
}

/**
 * PHP compares whole numbers exactly while they fit 64 bits, and everything else as floats.
 * - `int`: a whole number from the data
 * - `intText`: text with a whole number that fits
 * - `bigText`: text with a whole number that does not fit, or with any number too large for a float
 * - `float`: the rest
 */
export interface NumericParts {
  kind: 'int' | 'intText' | 'bigText' | 'float'
  exact: string
  float: number
}

export function numericParts(value: number | string): NumericParts | undefined {
  if (typeof value === 'number') {
    const whole = Number.isInteger(value) && Math.abs(value) < INT_LIMIT
    return { kind: whole ? 'int' : 'float', exact: whole ? numberToText(value) : '', float: value }
  }
  const match = NUMERIC.exec(value)
  if (!match) return undefined
  const number = match[1]!
  const float = Number(number)
  if (!Number.isFinite(float)) return { kind: 'bigText', exact: value, float }
  if (match[2] !== undefined || match[3] !== undefined || match[4] !== undefined) return { kind: 'float', exact: '', float }
  const negative = number.startsWith('-')
  const digits = number.replace(/^[+-]?0*/, '') || '0'
  if (!fitsInteger(digits, negative)) return { kind: 'bigText', exact: value, float }
  return { kind: 'intText', exact: negative && digits !== '0' ? `-${digits}` : digits, float }
}

/** True when digits without leading zeros fit PHP's 64-bit integer. Compares text, because input can be very long. */
export function fitsInteger(digits: string, negative: boolean): boolean {
  const limit = negative ? '9223372036854775808' : '9223372036854775807'
  return digits.length < limit.length || (digits.length === limit.length && digits <= limit)
}

export function numericEquals(a: NumericParts, b: NumericParts): boolean {
  if (a.kind === 'float' || b.kind === 'float') return a.float === b.float
  if (a.kind === 'bigText' || b.kind === 'bigText') {
    // PHP compares two texts that do not fit as text, and a number from the data as a float.
    return a.kind === b.kind ? a.exact === b.exact : (a.kind === 'int' || b.kind === 'int') && a.float === b.float
  }
  return a.exact === b.exact
}

/**
 * An exact decimal number, `0.digits` times 10 to the power of `point`. Digits have no zeros at the ends, and zero has none.
 * Kept as text, so that very long input costs linear time in both languages.
 */
export class Decimal {
  private readonly negative: boolean
  private readonly digits: string
  private readonly point: number

  private constructor(negative: boolean, digits: string, point: number) {
    this.negative = negative
    this.digits = digits
    this.point = point
  }

  /** Undefined when the text is not a number, or when its exponent is outside Laravel's limit of 1000. */
  static parse(text: string): Decimal | undefined {
    const match = /^([+-]?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(text)
    if (!match || (!match[2] && !match[3])) return undefined
    const exponent = Number(match[4] ?? 0)
    if (Math.abs(exponent) > 1000) return undefined
    const all = match[2]! + (match[3] ?? '')
    let start = 0
    let end = all.length
    while (start < end && all[start] === '0') start++
    while (end > start && all[end - 1] === '0') end--
    if (start === end) return new Decimal(false, '', 0)
    return new Decimal(match[1] === '-', all.slice(start, end), match[2]!.length + exponent - start)
  }

  static of(count: number): Decimal {
    return Decimal.parse(String(count))!
  }

  /** Negative, zero or positive, like a sort function. */
  compare(other: Decimal): number {
    if (this.sign() !== other.sign()) return this.sign() - other.sign()
    if (this.point !== other.point) return (this.point - other.point) * this.sign()
    if (this.digits === other.digits) return 0
    return (this.digits < other.digits ? -1 : 1) * this.sign()
  }

  isMultipleOf(other: Decimal): boolean {
    const shift = this.point - this.digits.length - (other.point - other.digits.length)
    if (!this.digits) return true
    if (shift < 0) return false // Our last digit is not zero and lies below the last digit of the divisor.
    const divisor = BigInt(other.digits)
    const digits = this.digits + '0'.repeat(shift)
    let remainder = 0n
    for (let i = 0; i < digits.length; i += 15) {
      const chunk = digits.slice(i, i + 15)
      remainder = (remainder * 10n ** BigInt(chunk.length) + BigInt(chunk)) % divisor
    }
    return remainder === 0n
  }

  private sign(): number {
    return this.digits === '' ? 0 : this.negative ? -1 : 1
  }
}
