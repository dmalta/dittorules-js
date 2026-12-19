import { CharSet, category, isAscii, lowerCase, union } from './unicode.ts'

/**
 * A port of the parser in egulias/email-validator, which Laravel uses. It keeps the answers and leaves out the reasons.
 * Laravel refuses line breaks before the parser runs, so the parts that handle them are not here.
 */

/** `text`, `ipv6`, `invalid`, `end`, or a special character itself. */
type Type = string

/** Characters that mean something to the parser. Their type is the character. Any other allowed text is `text`. */
const SPECIAL = new Set('{}()<>[]:;@\\/,.\'`" -\t*!&^$%~|_=+¿?#¡')
const INVALID = new CharSet(union(category('S')!, category('C')!))
const NOT_IN_LOCAL_PART = new Set<Type>([',', ']', '[', '>', '<', ':', ';', 'invalid'])
const MAX_LOCAL = 64
const MAX_LABEL = 63
const MAX_DOMAIN = 253

/** With `strict`, also refuses what the RFCs allow but discourage: comments, quotes, and domains without a dot. */
export function isEmail(text: string, strict: boolean): boolean {
  if (/^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9][a-z0-9]{0,30}\.)+[a-z]{2,20}$/i.test(text) && text.length <= MAX_LOCAL && !text.includes('IPv6')) return true
  if (text.length > 254 || utf8Length(text) > 254 || /[\r\n]/.test(text)) return false
  return new EmailParser(text).accepts(strict)
}

class EmailParser {
  private readonly tokens: { type: Type; text: string }[]
  private at = 0
  private warned = false

  constructor(text: string) {
    this.tokens = (text.match(/[a-zA-Z]+[46]?|[0-9]+|::|[^]/gu) ?? []).map((part) => ({ type: typeOf(part), text: part }))
  }

  accepts(strict: boolean): boolean {
    if (this.tokens.some(({ type }) => type === 'invalid')) return false
    return !this.is('@') && !this.is('end') && this.localPart() && this.domain() && !(strict && this.warned)
  }

  private is(type: Type, offset = 0): boolean {
    return (this.tokens[this.at + offset]?.type ?? 'end') === type
  }

  private hasLater(type: Type): boolean {
    for (let i = this.at + 1; i < this.tokens.length; i++) if (this.tokens[i]!.type === type) return true
    return false
  }

  private localPart(): boolean {
    while (!this.is('@') && !this.is('end')) {
      if (this.is('.') && this.at === 0) return false
      if (this.is('"') && !this.quoted()) return false
      if ((this.is('(') || this.is(')')) && !this.comment('@')) return false
      if (this.is('.') && (this.is('.', 1) || this.is('@', 1))) return false
      if (this.is('\\') && this.is('text', 1)) return false
      if (NOT_IN_LOCAL_PART.has(this.tokens[this.at]?.type ?? 'end')) return false
      if (!this.space()) return false
      this.at++
    }
    if (utf8Length(this.tokens.slice(0, this.at).map(({ text }) => text).join('')) > MAX_LOCAL) this.warned = true
    return true
  }

  private quoted(): boolean {
    if (!this.quoteOpens()) return false
    this.at++
    while (!this.is('"') && !this.is('end')) {
      if (this.is('\\') && this.is('"', 1)) this.at++
      this.at++
      const escaped = this.is('\\', -1) && !this.is('text')
      if (!escaped && (this.is('\t') || this.is('\0'))) return false
    }
    if (this.is('\\', -1)) return this.quoteOpens()
    return this.is('@', 1)
  }

  private quoteOpens(): boolean {
    this.warned = true
    return !(this.is('text', 1) && this.is('text', -1)) && this.hasLater('"')
  }

  /** A comment must end right before `before`. */
  private comment(before: '@' | '.'): boolean {
    if (this.is(')') || !this.hasLater(')')) return false
    this.warned = true
    let open = 1
    while (!(this.is(before, 1) && (before === '@' || open === 0))) {
      if (this.is('(', 1)) open++
      if (this.is(')', 1)) open--
      this.at++
      if (this.is('end', 1)) break
    }
    return open === 0 && this.is(before, 1)
  }

  private space(): boolean {
    const escaped = this.is('\\', -1) && !this.is('text')
    if (escaped || !(this.is(' ') || this.is('\t'))) return true
    this.warned = true
    return !this.is('text', 1) || this.is('@', -1)
  }

  private domain(): boolean {
    const start = ++this.at
    if (this.is('.') || this.is('-') || this.is('@') || this.is('end')) return false
    let label = ''
    let hasDot = false
    let hasComment = false
    while (!this.is('end')) {
      if (this.is('\\') || this.is('/')) return false
      if (this.is('(') || this.is(')')) {
        hasComment = true
        if (!this.comment('.')) return false
      }
      if (this.is('.') && this.is('.', 1)) return false
      if (this.is('[')) return this.literal()
      const { type, text } = this.tokens[this.at] ?? { type: 'end', text: '' }
      if (type === '.') {
        if (labelLength(label) > MAX_LABEL) return false
        label = ''
        if (this.is('text', 1)) hasDot = true
      }
      label += text // With its leading dot, which counts as one character of the next label.
      if (type === '-' && this.is('.', 1)) return false
      if (!(type === 'text' || type === '-' || type === '.' || (hasComment && (type === '(' || type === ')')))) return false
      this.at++
    }
    if (!hasDot) this.warned = true
    if (labelLength(label) > MAX_LABEL || this.is('.', -1) || this.is('-', -1)) return false
    return utf8Length(this.tokens.slice(start).map(({ text }) => text).join('')) <= MAX_DOMAIN
  }

  /** An address in brackets, such as `[192.168.0.1]`. The parser only warns about what is inside. */
  private literal(): boolean {
    if (!this.hasLater(']')) return false
    this.warned = true
    do {
      if (this.is('\0') || this.is('[', 1) || this.is('\\')) return false
      if (this.is(']')) break
      this.at++
    } while (!this.is('end', 1))
    this.at++
    return this.is('end')
  }
}

function typeOf(part: string): Type {
  if (SPECIAL.has(part) || part === '::' || part === '\0') return part
  if (part === 'IPv6') return 'ipv6'
  return INVALID.has(part.codePointAt(0)!) ? 'invalid' : 'text'
}

function utf8Length(text: string): number {
  return isAscii(text) ? text.length : new TextEncoder().encode(text).length
}

/**
 * Labels with other letters count in the form that the DNS uses, such as `xn--bcher-kva`.
 * Differs from PHP: `idn_to_ascii` also normalizes and checks the letters (UTS46). Here only the length is checked.
 */
function labelLength(label: string): number {
  if (isAscii(label)) return label.length
  return 4 + punycodeLength(lowerCase(label.replace(/^\./, '')))
}

/** The length of the text that the algorithm in RFC 3492 gives. */
function punycodeLength(text: string): number {
  const input = Array.from(text, (char) => char.codePointAt(0)!)
  let handled = input.filter((code) => code < 128).length
  const basic = handled
  let length = basic > 0 ? basic + 1 : 0
  let next = 128
  let delta = 0
  let bias = 72
  while (handled < input.length) {
    const code = Math.min(...input.filter((other) => other >= next))
    delta += (code - next) * (handled + 1)
    next = code
    for (const other of input) {
      if (other < next) delta++
      if (other !== next) continue
      let rest = delta
      for (let k = 36; ; k += 36) {
        const threshold = Math.min(Math.max(k - bias, 1), 26)
        length++
        if (rest < threshold) break
        rest = Math.floor((rest - threshold) / (36 - threshold))
      }
      delta = handled === basic ? Math.floor(delta / 700) : Math.floor(delta / 2)
      delta += Math.floor(delta / (handled + 1))
      let k = 0
      for (; delta > 455; k += 36) delta = Math.floor(delta / 35)
      bias = k + Math.floor((36 * delta) / (delta + 38))
      delta = 0
      handled++
    }
    delta++
    next++
  }
  return length
}
