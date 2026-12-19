import tables from './shared/unicode.json' with { type: 'json' }

/** Sorted, non-overlapping ranges as a flat list: from, to, from, to. */
export type Ranges = number[]

const encoded: Record<string, string> = tables
const decoded = new Map<string, Ranges>()

/** Ranges of a general category (`Lu`) or of a whole group of them (`L`). Undefined when there is no such category. */
export function category(name: string): Ranges | undefined {
  let ranges = decoded.get(name)
  if (ranges) return ranges
  const names = Object.keys(encoded).filter((key) => /^[A-Z]/.test(key) && key.startsWith(name))
  if (names.length === 0 || name === '') return undefined
  ranges = union(...names.map((key) => decode(encoded[key]!)))
  decoded.set(name, ranges)
  return ranges
}

function decode(text: string): Ranges {
  const ranges: Ranges = []
  const numbers = text.split(' ').map((part) => parseInt(part, 36))
  let next = 0
  for (let i = 0; i < numbers.length; i += 2) {
    const from = next + numbers[i]!
    next = from + numbers[i + 1]!
    ranges.push(from, next - 1)
  }
  return ranges
}

export function union(...lists: Ranges[]): Ranges {
  const pairs = lists.flatMap((list) => list.flatMap((from, i) => (i % 2 ? [] : [[from, list[i + 1]!] as const])))
  pairs.sort((a, b) => a[0] - b[0])
  const ranges: Ranges = []
  for (const [from, to] of pairs) {
    if (ranges.length && from <= ranges.at(-1)! + 1) ranges[ranges.length - 1] = Math.max(ranges.at(-1)!, to)
    else ranges.push(from, to)
  }
  return ranges
}

export function invert(ranges: Ranges): Ranges {
  const inverted: Ranges = []
  let next = 0
  for (let i = 0; i < ranges.length; i += 2) {
    if (ranges[i]! > next) inverted.push(next, ranges[i]! - 1)
    next = ranges[i + 1]! + 1
  }
  if (next <= 0x10ffff) inverted.push(next, 0x10ffff)
  return inverted
}

let caseGroups: number[][] | undefined

/** Adds every character that equals a member of `ranges` when case is ignored. */
export function ignoreCase(ranges: Ranges, unicode: boolean): Ranges {
  caseGroups ??= encoded.case!.split(' ').map((group) => Array.from(group, (char) => char.codePointAt(0)!))
  const extra: Ranges = []
  for (const group of caseGroups) {
    const members = unicode ? group : group.filter((code) => code < 128)
    if (members.some((code) => includes(ranges, code))) extra.push(...members.flatMap((code) => [code, code]))
  }
  return union(ranges, extra)
}

let folds: Map<string, string> | undefined

/** Text in a form that is equal for two texts that differ only by case. */
export function foldCase(text: string): string {
  folds ??= new Map(encoded.case!.split(' ').flatMap((group) => {
    const members = [...group]
    return members.map((char) => [char, members[0]!] as const)
  }))
  return mapText(text, folds)
}

let lowers: Map<string, string> | undefined
let uppers: Map<string, string> | undefined

export function lowerCase(text: string): string {
  if (isAscii(text)) return text.toLowerCase()
  lowers ??= mapping(encoded.lower!)
  const chars = [...text]
  return chars.map((char, i) => (char === 'Σ' && isFinalSigma(chars, i) ? 'ς' : lowers!.get(char) ?? char)).join('')
}

export function upperCase(text: string): string {
  if (isAscii(text)) return text.toUpperCase()
  uppers ??= mapping(encoded.upper!)
  return mapText(text, uppers)
}

export function upperFirst(text: string): string {
  const [first = ''] = text
  return upperCase(first) + text.slice(first.length)
}

function mapping(pairs: string): Map<string, string> {
  return new Map(pairs.split(' ').map((pair) => {
    const [char = ''] = pair
    return [char, pair.slice(char.length)]
  }))
}

function mapText(text: string, map: Map<string, string>): string {
  let mapped = ''
  for (const char of text) mapped += map.get(char) ?? char
  return mapped
}

let cased: CharSet | undefined
let ignorable: CharSet | undefined

/** Sigma is written as ς after a letter at the end of a word. */
function isFinalSigma(chars: string[], at: number): boolean {
  cased ??= new CharSet(decode(encoded.cased!))
  ignorable ??= new CharSet(decode(encoded.ignorable!))
  const letterAt = (step: number): boolean => {
    let i = at + step
    while (i >= 0 && i < chars.length && ignorable!.has(chars[i]!.codePointAt(0)!)) i += step
    return i >= 0 && i < chars.length && cased!.has(chars[i]!.codePointAt(0)!)
  }
  return letterAt(-1) && !letterAt(1)
}

const TRIM = new Set(encoded.trim)

/** Laravel's `Str::trim`, which also removes invisible characters. */
export function trimInvisible(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && TRIM.has(charAt(text, start))) start += charAt(text, start).length
  while (end > start && TRIM.has(charBefore(text, end))) end -= charBefore(text, end).length
  return start === 0 && end === text.length ? text : text.slice(start, end)
}

function charAt(text: string, index: number): string {
  return String.fromCodePoint(text.codePointAt(index)!)
}

function charBefore(text: string, index: number): string {
  const pair = index > 1 ? charAt(text, index - 2) : ''
  return pair.length === 2 ? pair : text[index - 1]!
}

export function isAscii(text: string): boolean {
  return /^[\x00-\x7f]*$/.test(text)
}

export function includes(ranges: Ranges, code: number): boolean {
  let low = 0
  let high = ranges.length / 2 - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (code < ranges[middle * 2]!) high = middle - 1
    else if (code > ranges[middle * 2 + 1]!) low = middle + 1
    else return true
  }
  return false
}

/** A set of characters with a fast answer for ASCII. */
export class CharSet {
  private readonly ascii = new Uint8Array(128)
  private readonly ranges: Ranges

  constructor(ranges: Ranges) {
    this.ranges = ranges
    for (let code = 0; code < 128; code++) this.ascii[code] = includes(ranges, code) ? 1 : 0
  }

  has(code: number): boolean {
    return code < 128 ? this.ascii[code] === 1 : includes(this.ranges, code)
  }

  /** True when `text` is not empty and has only members of this set. */
  matchesAll(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
      const code = text.codePointAt(i)!
      if (!this.has(code)) return false
      if (code > 0xffff) i++
    }
    return text !== ''
  }
}
