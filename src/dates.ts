import { SchemaError } from './errors.ts'
import { isAscii } from './unicode.ts'
import { isNumericText, looseEquals, numberToText, type Value } from './values.ts'

/**
 * The supported part of PHP's `strtotime` and `DateTime::createFromFormat`.
 * Differs from PHP: no time zone names or single letters, no bare digits as times, and no years with two digits.
 * Dates use plain day arithmetic, so nothing depends on the date library of the language.
 */

export interface Moment {
  /** Seconds since 1970 in UTC. */
  seconds: number
  microseconds: number
  /** Seconds east of UTC. */
  offset: number
  /** The zone as written: `UTC`, `Z`, or empty for an offset. */
  zone: string
  /** True when the text had a full date that exists in the calendar. This is what the `date` rule asks. */
  isCalendarDate: boolean
}

const DAY = 86400
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const MONTH = `(${MONTHS.join('|')}|sept|${MONTHS.map((name) => name.slice(0, 3)).join('|')})`
const WEEKDAY = `(${WEEKDAYS.join('|')}|${WEEKDAYS.map((name) => name.slice(0, 3)).join('|')})`
const Y = '([0-9]{4})'
const M = '(1[0-2]|0?[0-9])'
const D = '(3[01]|[0-2]?[0-9])'
const UNIT = '(second|sec|minute|min|hour|day|week|fortnight|month|year)s?'

function daysFromCivil(year: number, month: number, day: number): number {
  const y = year + Math.floor((month - 1) / 12) - (mod(month - 1, 12) < 2 ? 1 : 0)
  const m = mod(month - 3, 12)
  const era = Math.floor(y / 400)
  const yearOfEra = y - era * 400
  const dayOfYear = Math.floor((153 * m + 2) / 5)
  return era * 146097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear - 719468 + day - 1
}

function civilFromDays(days: number): [year: number, month: number, day: number] {
  const shifted = days + 719468
  const era = Math.floor(shifted / 146097)
  const dayOfEra = shifted - era * 146097
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365)
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100))
  const m = Math.floor((5 * dayOfYear + 2) / 153)
  const month = m < 10 ? m + 3 : m - 9
  return [yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, dayOfYear - Math.floor((153 * m + 2) / 5) + 1]
}

function mod(a: number, b: number): number {
  return a - Math.floor(a / b) * b
}

function monthNumber(name: string): number {
  return MONTHS.findIndex((month) => month.startsWith(name.slice(0, 3).toLowerCase())) + 1
}

function weekdayNumber(name: string): number {
  return WEEKDAYS.findIndex((day) => day.startsWith(name.slice(0, 3).toLowerCase()))
}

const MAX_DAYS = 100_000_000_000

/** The parts found so far while reading a text. */
class Draft {
  date: [year: number, month: number, day: number] | undefined
  time: [hour: number, minute: number, second: number] | undefined
  microseconds = 0
  zone: { offset: number; name: string } | undefined
  weekday: number | undefined
  months = 0
  days = 0
  seconds = 0

  addRelative(amount: number, unit: string): void {
    if (unit === 'year') this.months += amount * 12
    else if (unit === 'month') this.months += amount
    else if (unit === 'fortnight') this.days += amount * 14
    else if (unit === 'week') this.days += amount * 7
    else if (unit === 'day') this.days += amount
    else if (unit === 'hour') this.seconds += amount * 3600
    else if (unit.startsWith('min')) this.seconds += amount * 60
    else this.seconds += amount
  }

  /** Undefined when the date is so far away that JavaScript cannot count its seconds. */
  finish(now: number): Moment | undefined {
    const offset = this.zone?.offset ?? 0
    const local = now + offset
    const [year, month, day] = this.date ?? civilFromDays(Math.floor(local / DAY))
    const [hour, minute, second] = this.time ?? (this.date ? [0, 0, 0] : [0, 0, mod(local, DAY)])
    let days = daysFromCivil(year, month + this.months, day) + this.days
    if (this.weekday !== undefined) days += mod(this.weekday - mod(days + 4, 7), 7)
    // Differs from PHP: there such dates work.
    if (Math.abs(days) > MAX_DAYS) return undefined
    return {
      seconds: days * DAY + hour * 3600 + minute * 60 + second + this.seconds - offset,
      microseconds: this.microseconds,
      offset,
      zone: this.zone?.name ?? 'UTC',
      isCalendarDate: this.date !== undefined && isCalendarDate(year, month, day),
    }
  }
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysFromCivil(year, month + 1, 1) - daysFromCivil(year, month, 1)
}

/** Reads one part of the text. Returns false when the part may not be used here. */
type Reader = [pattern: RegExp, read: (draft: Draft, match: string[]) => boolean]

const reader = (pattern: string, read: Reader[1]): Reader => [new RegExp(pattern, 'y'), read]

const dateReader = (pattern: string, order: (match: string[]) => [string, string, string]): Reader =>
  reader(pattern, (draft, match) => {
    if (draft.date) return false
    const [year, month, day] = order(match)
    draft.date = [Number(year), /^[0-9]/.test(month) ? Number(month) : monthNumber(month), Number(day)]
    return true
  })

const keyword = (word: string, days: number, hour: number | undefined): Reader =>
  reader(`${word}(?![a-z])`, (draft) => {
    draft.days += days
    if (hour !== undefined) draft.time = [hour, 0, 0]
    return true
  })

const READERS: Reader[] = [
  dateReader(`${Y}-${M}-${D}(?![0-9])`, ([, y, m, d]) => [y!, m!, d!]),
  dateReader(`${Y}/${M}/${D}(?![0-9])`, ([, y, m, d]) => [y!, m!, d!]),
  dateReader(`${M}/${D}/${Y}(?![0-9])`, ([, m, d, y]) => [y!, m!, d!]),
  dateReader(`${D}-${M}-${Y}(?![0-9])`, ([, d, m, y]) => [y!, m!, d!]),
  dateReader(`${D}\\.${M}\\.${Y}(?![0-9])`, ([, d, m, y]) => [y!, m!, d!]),
  dateReader(`${Y}(0[0-9]|1[0-2])([0-2][0-9]|3[01])(?![0-9])`, ([, y, m, d]) => [y!, m!, d!]),
  dateReader(`${Y}-${M}(?![0-9-])`, ([, y, m]) => [y!, m!, '1']),
  dateReader(`${D}(?:st|nd|rd|th)?[ .-]*${MONTH}[ .-]*${Y}(?![0-9])`, ([, d, m, y]) => [y!, m!, d!]),
  dateReader(`${MONTH}[ .-]*${D}(?:st|nd|rd|th)?[, ]+${Y}(?![0-9])`, ([, m, d, y]) => [y!, m!, d!]),
  dateReader(`${MONTH}[ .-]*${Y}(?![0-9])`, ([, m, y]) => [y!, m!, '1']),
  // As in PHP, only a space or the end may follow "am" and "pm".
  reader('t?(2[0-4]|[01]?[0-9]):([0-5]?[0-9])(?::(60|[0-5]?[0-9])(?:\\.([0-9]+))?)?(?![0-9:])(?: *([ap])\\.?m\\.?(?![^ \\t]))?', (draft, match) => {
    return readTime(draft, match[1]!, match[2]!, match[3] ?? '00', match[4] ?? '', match[5])
  }),
  reader('(1[0-2]|0?[1-9]) *([ap])\\.?m\\.?(?![^ \\t])', (draft, match) => readTime(draft, match[1]!, '00', '00', '', match[2])),
  reader(`([+-]?) *([0-9]{1,9}) *${UNIT}(?![a-z])`, (draft, match) => {
    draft.addRelative(Number(match[2]) * (match[1] === '-' ? -1 : 1), match[3]!)
    return true
  }),
  reader(`(next|last|previous|this) +${UNIT}(?![a-z])`, (draft, match) => {
    draft.addRelative(match[1] === 'next' ? 1 : match[1] === 'this' ? 0 : -1, match[2]!)
    return true
  }),
  reader('ago(?![a-z])', (draft) => {
    draft.months *= -1
    draft.days *= -1
    draft.seconds *= -1
    return true
  }),
  reader('(z|utc|gmt)(?![a-z0-9+-])', (draft, match) => {
    if (draft.zone || (!draft.date && !draft.time)) return false
    draft.zone = { offset: 0, name: match[1]!.toUpperCase() }
    return true
  }),
  reader('([+-])([01][0-9]|2[0-3]):?([0-5][0-9])(?![0-9:])|([+-])([01]?[0-9]|2[0-3])(?![0-9:])', (draft, match) => {
    if (draft.zone || (!draft.date && !draft.time)) return false
    const offset = Number(match[2] ?? match[5]) * 3600 + Number(match[3] ?? 0) * 60
    draft.zone = { offset: (match[1] ?? match[4]) === '-' ? -offset : offset, name: '' }
    return true
  }),
  keyword('now', 0, undefined),
  keyword('today', 0, 0),
  keyword('midnight', 0, 0),
  keyword('noon', 0, 12),
  keyword('tomorrow', 1, 0),
  keyword('yesterday', -1, 0),
  reader(`${WEEKDAY}(?![a-z])`, (draft, match) => {
    // Only as the start of a full date, such as "Sunday, 1 March 2026".
    if (draft.date || draft.weekday !== undefined) return false
    draft.weekday = weekdayNumber(match[1]!)
    return true
  }),
]

function readTime(draft: Draft, hour: string, minute: string, second: string, fraction: string, meridian: string | undefined): boolean {
  if (draft.time) return false
  let hours = Number(hour)
  if (meridian) {
    if (hours < 1 || hours > 12 || minute.length < 2 || second.length < 2) return false
    hours = (hours % 12) + (meridian === 'p' ? 12 : 0)
  }
  draft.time = [hours, Number(minute), Number(second)]
  draft.microseconds = Number(fraction.slice(0, 6).padEnd(6, '0'))
  return true
}

/** With a T and a fraction, PHP wants two digits everywhere. */
const SHORT_TIMESTAMP = /^(?![0-9]{4}-[0-9]{2}-[0-9]{2}t[0-9]{2}:[0-9]{2}:[0-9]{2}\.)[0-9]{4}-?[0-9]{1,2}-?[0-9]{1,2}t[0-9:]+\./

/** Reads a date, a time, or a relative expression. `now` is in seconds. Undefined when the text is not supported. */
export function parseDate(text: string, now: number): Moment | undefined {
  const start = text.search(/[^ \t\n]/)
  if (start < 0) return undefined
  let end = text.length
  while (' \t\n'.includes(text[end - 1]!)) end--
  const input = text.slice(start, end).toLowerCase()
  if (input.length > 100 || !isAscii(input) || SHORT_TIMESTAMP.test(input)) return undefined
  const timestamp = /^@(-?[0-9]{1,14})(?:\.([0-9]{1,6}))?$/.exec(input)
  if (timestamp) return fromTimestamp(Number(`${timestamp[1]}.${timestamp[2] ?? 0}`))
  const draft = new Draft()
  let at = 0
  while (at < input.length) {
    const length = readPart(draft, input, at)
    if (!length) return undefined
    at += length
    while (' \t,'.includes(input[at] ?? 'x')) at++
  }
  if (at === 0 || (draft.weekday !== undefined && (!draft.date || draft.months || draft.days || draft.seconds))) return undefined
  return draft.finish(now)
}

function readPart(draft: Draft, input: string, at: number): number {
  for (const [pattern, read] of READERS) {
    pattern.lastIndex = at
    const match = pattern.exec(input)
    if (match && read(draft, match)) return match[0].length
  }
  return 0
}

function fromTimestamp(timestamp: number): Moment {
  const seconds = Math.floor(timestamp)
  const microseconds = Math.round((timestamp - seconds) * 1e6)
  return { seconds, microseconds, offset: 0, zone: 'UTC', isCalendarDate: true }
}

/** Carbon's reading of a value: numbers are timestamps, except text with 1 to 14 digits. */
export function momentOf(value: Value, now: number): Moment | undefined {
  if (typeof value === 'number') return fromTimestamp(value)
  if (typeof value !== 'string') return undefined
  if (isNumericText(value) && !/^[0-9]{1,14}$/.test(value)) {
    const number = Number(value)
    return Number.isFinite(number) ? fromTimestamp(number) : undefined
  }
  return parseDate(value, now)
}

const FORMAT_LETTERS = 'djDlSmnMFyYaAgGhHisuveTPpOU'
const MONTH_NAME = new RegExp(MONTH, 'iy')
const WEEKDAY_NAME = new RegExp(WEEKDAY, 'iy')

/** A `date_format` pattern. Throws when it has a letter that is not supported. */
export class DateFormat {
  readonly format: string
  private readonly tokens: { char: string; literal: boolean }[] = []

  constructor(format: string) {
    this.format = format
    const chars = [...format]
    for (let i = 0; i < chars.length; i++) {
      const char = chars[i]!
      if (char === '\\' && i + 1 < chars.length) this.tokens.push({ char: chars[++i]!, literal: true })
      else if (FORMAT_LETTERS.includes(char)) this.tokens.push({ char, literal: false })
      else if (/[A-Za-z!|?*+#\\]/.test(char)) throw new SchemaError(`"${char}" is not supported, write \\${char} for the character itself`)
      else this.tokens.push({ char, literal: true })
    }
  }

  /** True when the value has this format. As in Laravel, the text must come back the same when printed. */
  accepts(value: string | number): boolean {
    const moment = this.parse(typeof value === 'number' ? numberToText(value) : value)
    return moment !== undefined && looseEquals(this.print(moment), value)
  }

  parse(text: string): Moment | undefined {
    const draft = new Draft()
    let [year, month, day, hour, minute, second] = [1970, 1, 1, 0, 0, 0]
    let meridian = ''
    let timestamp: number | undefined
    let at = 0

    const read = (pattern: RegExp): RegExpExecArray | null => {
      pattern.lastIndex = at
      const match = pattern.exec(text)
      if (match) at += match[0].length
      return match
    }
    const number = (pattern: RegExp): number | undefined => {
      const match = read(pattern)
      return match ? Number(match[0]) : undefined
    }

    for (const { char, literal } of this.tokens) {
      let value: number | undefined = 0
      if (literal) {
        if (char === ' ') value = read(/[ \t]+/y) ? 0 : undefined
        else if (text.startsWith(char, at)) at += char.length
        else value = undefined
      } else {
        switch (char) {
          case 'd': case 'j': value = day = number(/[0-9]{1,2}/y)!; break
          case 'm': case 'n': value = month = number(/[0-9]{1,2}/y)!; break
          case 'Y': value = year = number(/[0-9]{1,4}/y)!; break
          case 'y': {
            value = number(/[0-9]{1,2}/y)
            year = value === undefined ? 0 : value + (value < 70 ? 2000 : 1900)
            break
          }
          case 'D': case 'l': {
            const match = read(WEEKDAY_NAME)
            value = draft.weekday = match ? weekdayNumber(match[0]) : undefined
            break
          }
          case 'M': case 'F': {
            const match = read(MONTH_NAME)
            value = match ? monthNumber(match[0]) : undefined
            month = value ?? 0
            break
          }
          case 'S': value = read(/st|nd|rd|th/iy) ? 0 : undefined; break
          case 'a': case 'A': {
            const match = read(/[ap]m/iy)
            meridian = match?.[0].toLowerCase() ?? ''
            value = match ? 0 : undefined
            break
          }
          case 'g': case 'h': {
            value = number(/[0-9]{1,2}/y)
            if (value !== undefined && value > 12) value = undefined
            hour = value ?? 0
            break
          }
          case 'G': case 'H': value = hour = number(/[0-9]{1,2}/y)!; break
          case 'i': value = minute = number(/[0-5][0-9]|60/y)!; break
          case 's': value = second = number(/[0-9]{2}/y)!; break
          case 'u': case 'v': {
            const match = read(char === 'u' ? /[0-9]{1,6}/y : /[0-9]{1,3}/y)
            value = match ? Number(match[0].padEnd(6, '0')) : undefined
            draft.microseconds = value ?? 0
            break
          }
          // Differs from PHP: there a timestamp can have more than 14 digits.
          case 'U': value = timestamp = number(/[+-]?[0-9]{1,14}/y); break
          default: {
            const match = read(/(z|utc|gmt)(?![a-z0-9+-])|(?:gmt)?([+-])([01][0-9]|2[0-3]):?([0-5][0-9])/iy)
            if (!match) value = undefined
            else if (match[1]) draft.zone = { offset: 0, name: match[1].toUpperCase() }
            else {
              const offset = Number(match[3]) * 3600 + Number(match[4]) * 60
              draft.zone = { offset: match[2] === '-' ? -offset : offset, name: '' }
            }
          }
        }
      }
      if (value === undefined) return undefined
    }
    if (at < text.length) return undefined
    if (timestamp !== undefined) return { ...fromTimestamp(timestamp), microseconds: draft.microseconds }
    if (meridian) hour = (hour === 12 ? 0 : hour) + (meridian === 'pm' ? 12 : 0)
    draft.date = [year, month, day]
    draft.time = [hour, minute, second]
    return draft.finish(0)
  }

  private print(moment: Moment): string {
    const local = moment.seconds + moment.offset
    const days = Math.floor(local / DAY)
    const [year, month, day] = civilFromDays(days)
    const second = mod(local, DAY)
    const hour = Math.floor(second / 3600)
    const pad = (value: number, length = 2) => String(value).padStart(length, '0')
    const capital = (name: string) => name[0]!.toUpperCase() + name.slice(1)
    const monthName = capital(MONTHS[month - 1]!)
    const weekdayName = capital(WEEKDAYS[mod(days + 4, 7)]!)
    const minutes = Math.abs(moment.offset) / 60
    const offset = (colon: string) => `${moment.offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}${colon}${pad(minutes % 60)}`
    const suffix = day % 10 < 4 && Math.floor(day / 10) !== 1 ? ['th', 'st', 'nd', 'rd'][day % 10]! : 'th'

    const printers: Record<string, () => string> = {
      d: () => pad(day), j: () => String(day), S: () => suffix,
      D: () => weekdayName.slice(0, 3), l: () => weekdayName,
      m: () => pad(month), n: () => String(month), M: () => monthName.slice(0, 3), F: () => monthName,
      Y: () => (year < 0 ? '-' : '') + pad(Math.abs(year), 4), y: () => pad(mod(year, 100)),
      a: () => (hour < 12 ? 'am' : 'pm'), A: () => (hour < 12 ? 'AM' : 'PM'),
      g: () => String(hour % 12 || 12), h: () => pad(hour % 12 || 12), G: () => String(hour), H: () => pad(hour),
      i: () => pad(Math.floor(second / 60) % 60), s: () => pad(second % 60),
      u: () => pad(moment.microseconds, 6), v: () => pad(Math.floor(moment.microseconds / 1000), 3),
      e: () => moment.zone || offset(':'), T: () => moment.zone || `GMT${offset('')}`,
      P: () => offset(':'), p: () => (moment.offset === 0 ? 'Z' : offset(':')), O: () => offset(''),
      U: () => String(moment.seconds),
    }
    return this.tokens.map(({ char, literal }) => (literal ? char : printers[char]!())).join('')
  }
}
