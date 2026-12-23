import { SchemaError } from './errors.ts'
import { CharSet, category, ignoreCase, invert, union, type Ranges } from './unicode.ts'

/**
 * PHP patterns, parsed and matched by our own code, so that both packages give the same answer.
 * Differs from PHP: text is always read as characters, as with the flag u. Backreferences, possessive and atomic groups, inline flags,
 * recursion, POSIX classes and lookbehind of variable length are refused.
 * The matcher never tries the same choice at the same position twice, also in lookaround, so time grows with pattern size times text length.
 */

type Node =
  | { type: 'set'; set: CharSet }
  | { type: 'sequence'; nodes: Node[] }
  | { type: 'choice'; nodes: Node[] }
  | { type: 'repeat'; node: Node; min: number; max: number }
  | { type: 'assert'; kind: Assertion }
  | { type: 'look'; node: Node; behind: boolean; negate: boolean }

type Assertion = 'start' | 'end' | 'endOrLastNewline' | 'lineStart' | 'lineEnd' | 'boundary' | 'notBoundary'

type Instruction =
  | { op: 'set'; set: CharSet }
  | { op: 'split'; first: number; second: number; id: number }
  | { op: 'jump'; to: number }
  | { op: 'assert'; kind: Assertion }
  | { op: 'look'; options: LookOption[]; negate: boolean }
  | { op: 'match' }

/** `seconds` has the second place of each split, by its number. `allSplits` also counts the ones in lookaround. */
type Program = { code: Instruction[]; splits: number; allSplits: number; seconds: number[] }
/** Lookbehind starts `width` characters back, once per alternative. Lookahead has one option with width 0. */
type LookOption = { program: Program; width: number }

const MAX_REPEAT = 65535
const MAX_PROGRAM = 10_000
const MAX_NESTING = 100
const MAX_CHOICES = 50_000_000
const MAX_STEPS = 20_000_000
const ALL: Ranges = [0, 0x10ffff]
const NEWLINE = 10
const CLOSING: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' }
const CONTROLS: Record<string, number> = { n: 10, r: 13, t: 9, f: 12 }
const HORIZONTAL_SPACE = union([9, 9, 0x180e, 0x180e], category('Zs')!)

export class Pattern {
  private readonly program: Program
  private readonly word: CharSet
  private readonly anchored: boolean

  constructor(pattern: string) {
    const { body, flags } = splitPattern(pattern)
    const parser = new Parser(body, flags)
    this.program = compile(parser.parse())
    this.word = new CharSet(parser.word)
    const first = this.program.code[0]!
    this.anchored = first.op === 'assert' && first.kind === 'start'
  }

  /** Undefined when the answer needs too much work. As in PHP, both `regex` and `not_regex` fail then. */
  test(text: string): boolean | undefined {
    const codes = Array.from(text, (char) => char.codePointAt(0)!)
    if (this.program.allSplits * (codes.length + 1) > MAX_CHOICES) return undefined
    // Patterns without lookaround need about one step per instruction and character.
    const steps = Math.max(20 * codes.length, Math.min(2 * this.program.code.length * codes.length, MAX_STEPS))
    const run = new Run(codes, this.word, 1_000_000 + steps)
    const visited = new Uint8Array(this.program.splits * (codes.length + 1))
    const lastStart = this.anchored ? 0 : codes.length
    for (let start = 0; start <= lastStart && run.steps > 0; start++) {
      if (run.matches(this.program, start, visited)) return true
    }
    return run.steps > 0 ? false : undefined
  }
}

function splitPattern(pattern: string): { body: string; flags: string } {
  const text = pattern.replace(/^[ \t\n\r]+/, '')
  const open = text[0] ?? ''
  if (!/^[\x21-\x7e]$/.test(open) || /[a-z0-9\\]/i.test(open)) throw new SchemaError('it must start with a delimiter, such as /')
  const close = CLOSING[open] ?? open
  let depth = 1
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === close && --depth === 0) return { body: text.slice(1, i), flags: text.slice(i + 1) }
    else if (text[i] === open && open !== close) depth++
  }
  throw new SchemaError(`it must end with the delimiter ${close}`)
}

class Parser {
  readonly word: Ranges
  private readonly digit: Ranges
  private readonly space: Ranges
  private readonly chars: string[]
  private readonly flags: string
  private readonly unicode: boolean
  private at = 0
  private depth = 0

  constructor(body: string, flags: string) {
    const unknown = /[^imsuD]/.exec(flags)
    if (unknown) throw new SchemaError(`the flag ${unknown[0]} is not supported`)
    this.chars = Array.from(body)
    this.flags = flags
    this.unicode = flags.includes('u')
    this.digit = this.unicode ? category('Nd')! : [48, 57]
    this.word = this.unicode
      ? union(category('L')!, category('N')!, category('Mn')!, category('Pc')!)
      : [48, 57, 65, 90, 95, 95, 97, 122]
    this.space = this.unicode ? union([9, 13, 0x85, 0x85, 0x180e, 0x180e], category('Z')!) : [9, 13, 32, 32]
  }

  parse(): Node {
    const node = this.choice()
    if (this.at < this.chars.length) throw new SchemaError('there is a ) without (')
    return node
  }

  private choice(): Node {
    const nodes = [this.sequence()]
    while (this.take('|')) nodes.push(this.sequence())
    return nodes.length === 1 ? nodes[0]! : { type: 'choice', nodes }
  }

  private sequence(): Node {
    const nodes: Node[] = []
    while (this.at < this.chars.length && this.peek() !== '|' && this.peek() !== ')') nodes.push(this.quantified())
    return nodes.length === 1 ? nodes[0]! : { type: 'sequence', nodes }
  }

  private quantified(): Node {
    const isGroup = this.peek() === '(' && !/^[(][?]<?[=!]/.test(this.chars.slice(this.at, this.at + 4).join(''))
    const node = this.atom()
    const range = this.quantifier()
    if (!range) return node
    if (!isGroup && (node.type === 'assert' || node.type === 'look')) throw new SchemaError('a quantifier must follow something that can repeat')
    if (this.peek() === '+') throw new SchemaError('possessive quantifiers are not supported')
    this.take('?') // Lazy or greedy makes no difference to a yes or no answer.
    if (this.quantifier()) throw new SchemaError('a quantifier must follow something that can repeat')
    return { type: 'repeat', node, ...range }
  }

  private quantifier(): { min: number; max: number } | undefined {
    if (this.take('*')) return { min: 0, max: Infinity }
    if (this.take('+')) return { min: 1, max: Infinity }
    if (this.take('?')) return { min: 0, max: 1 }
    if (this.peek() !== '{') return undefined
    const text = this.chars.slice(this.at, this.at + 20).join('')
    const match = /^\{([0-9]+)(?:(,)([0-9]*))?\}/.exec(text)
    if (!match) {
      if (/^\{[ 0-9]*(?:,[ 0-9]*)?\}/.test(text)) throw new SchemaError('write a repeat count as {2}, {2,} or {2,5}')
      return undefined
    }
    this.at += match[0].length
    const min = Number(match[1])
    const max = match[2] ? (match[3] ? Number(match[3]) : Infinity) : min
    if (min > max || min > MAX_REPEAT || (max > MAX_REPEAT && max !== Infinity)) {
      throw new SchemaError(`the repeat count ${match[0]} is not valid`)
    }
    return { min, max }
  }

  private atom(): Node {
    const char = this.next()
    switch (char) {
      case '(':
        return this.group()
      case '[':
        return this.characterClass()
      case '.':
        return this.set(this.flags.includes('s') ? ALL : invert([NEWLINE, NEWLINE]))
      case '^':
        return { type: 'assert', kind: this.flags.includes('m') ? 'lineStart' : 'start' }
      case '$':
        if (this.flags.includes('m')) return { type: 'assert', kind: 'lineEnd' }
        return { type: 'assert', kind: this.flags.includes('D') ? 'end' : 'endOrLastNewline' }
      case '*':
      case '+':
      case '?':
        throw new SchemaError('a quantifier must follow something that can repeat')
      case '\\':
        return this.escape()
      default:
        if (char === '{') {
          this.at--
          if (this.quantifier()) throw new SchemaError('a quantifier must follow something that can repeat')
          this.at++
        }
        return this.literal(char.codePointAt(0)!)
    }
  }

  private group(): Node {
    let wrap = (node: Node): Node => node
    if (this.peek() === '*') throw new SchemaError('verbs such as (*SKIP) are not supported')
    if (this.take('?')) {
      const rest = this.chars.slice(this.at, this.at + 40).join('')
      const kind = /^(?::|=|!|<=|<!|P?<[A-Za-z_][A-Za-z0-9_]{0,31}>)/.exec(rest)?.[0]
      if (!kind) throw new SchemaError(`the group (?${rest.slice(0, 1)} is not supported`)
      this.at += kind.length
      if (kind.endsWith('=') || kind.endsWith('!')) {
        wrap = (node) => ({ type: 'look', node, behind: kind.startsWith('<'), negate: kind.endsWith('!') })
      }
    }
    if (++this.depth > MAX_NESTING) throw new SchemaError(`groups are nested deeper than ${MAX_NESTING} levels`)
    const node = this.choice()
    this.depth--
    if (!this.take(')')) throw new SchemaError('there is a ( without )')
    return wrap(node)
  }

  private escape(): Node {
    const assertions: Record<string, Assertion> = {
      A: 'start', z: 'end', Z: 'endOrLastNewline', b: 'boundary', B: 'notBoundary',
    }
    const kind = assertions[this.peek()]
    if (kind) {
      this.at++
      return { type: 'assert', kind }
    }
    const escaped = this.escapedCharacter()
    return typeof escaped === 'number' ? this.literal(escaped) : this.set(escaped)
  }

  /** What follows a backslash, in and out of a character class: one character or a set. */
  private escapedCharacter(): number | Ranges {
    if (this.at >= this.chars.length) throw new SchemaError('it ends with a backslash')
    const char = this.next()
    switch (char) {
      case 'd': return this.digit
      case 'D': return invert(this.digit)
      case 'w': return this.word
      case 'W': return invert(this.word)
      case 's': return this.space
      case 'S': return invert(this.space)
      case 'h': return HORIZONTAL_SPACE
      case 'H': return invert(HORIZONTAL_SPACE)
      case 'p':
      case 'P': return this.property(char === 'P')
      case 'x': return this.hexadecimal()
    }
    if (char in CONTROLS) return CONTROLS[char]!
    if (/[A-Za-z0-9]/.test(char)) throw new SchemaError(`\\${char} is not supported`)
    return char.codePointAt(0)!
  }

  private property(negate: boolean): Ranges {
    const rest = this.chars.slice(this.at, this.at + 40).join('')
    const match = /^(?:\{(\^?)([A-Za-z_]+)\}|([A-Z]))/.exec(rest)
    const name = match?.[2] ?? match?.[3] ?? ''
    const ranges = category(name)
    if (!match || !ranges) throw new SchemaError(`\\p{${name}} is not supported, only general categories such as \\p{L}`)
    this.at += match[0].length
    return negate !== (match[1] === '^') ? invert(ranges) : ranges
  }

  private hexadecimal(): number {
    const match = /^(?:\{([0-9A-Fa-f]{1,6})\}|([0-9A-Fa-f]{2}))/.exec(this.chars.slice(this.at, this.at + 8).join(''))
    const code = parseInt(match?.[1] ?? match?.[2] ?? '', 16)
    if (!match || code > 0x10ffff) throw new SchemaError('write a character code as \\x41 or \\x{1F600}')
    this.at += match[0].length
    return code
  }

  private characterClass(): Node {
    const negate = this.take('^')
    const ranges: Ranges[] = []
    let first = true
    while (first || this.peek() !== ']') {
      first = false
      if (this.at >= this.chars.length) throw new SchemaError('there is a [ without ]')
      const from = this.classMember()
      const isRange = this.peek() === '-' && this.chars[this.at + 1] !== ']' && this.at + 1 < this.chars.length
      if (!isRange) {
        ranges.push(typeof from === 'number' ? this.withCase([from, from]) : from)
        continue
      }
      this.at++
      const to = this.classMember()
      if (typeof from !== 'number' || typeof to !== 'number' || from > to) {
        throw new SchemaError('a range in [ ] is not valid, write a plain hyphen as \\-')
      }
      ranges.push(this.withCase([from, to]))
    }
    this.at++
    const all = union(...ranges)
    return this.set(negate ? invert(all) : all)
  }

  private classMember(): number | Ranges {
    const char = this.next()
    if (char === '[' && /^[:.=]/.test(this.peek())) {
      const end = this.peek()
      for (let i = this.at + 1; i < this.chars.length - 1 && this.chars[i] !== ']'; i++) {
        if (this.chars[i] === end && this.chars[i + 1] === ']') throw new SchemaError('classes such as [:alpha:] are not supported')
      }
    }
    if (char !== '\\') return char.codePointAt(0)!
    if (this.take('b')) return 8
    return this.escapedCharacter()
  }

  private withCase(ranges: Ranges): Ranges {
    return this.flags.includes('i') ? ignoreCase(ranges, this.unicode) : ranges
  }

  private literal(code: number): Node {
    return this.set(this.withCase([code, code]))
  }

  private set(ranges: Ranges): Node {
    return { type: 'set', set: new CharSet(ranges) }
  }

  private peek(): string {
    return this.chars[this.at] ?? ''
  }

  private next(): string {
    return this.chars[this.at++] ?? ''
  }

  private take(char: string): boolean {
    if (this.peek() !== char) return false
    this.at++
    return true
  }
}

function compile(node: Node): Program {
  const program: Instruction[] = []
  let splits = 0
  let splitsInLooks = 0

  const add = (instruction: Instruction): number => {
    if (program.length >= MAX_PROGRAM) throw new SchemaError('it is too large')
    return program.push(instruction) - 1
  }
  /** Adds a choice between going on with the next instruction and a place that is known later. */
  const split = (): { op: 'split'; first: number; second: number; id: number } => {
    const instruction = { op: 'split' as const, first: program.length + 1, second: 0, id: splits++ }
    add(instruction)
    return instruction
  }

  const emit = (node: Node): void => {
    switch (node.type) {
      case 'set':
        add({ op: 'set', set: node.set })
        break
      case 'assert':
        add({ op: 'assert', kind: node.kind })
        break
      case 'sequence':
        node.nodes.forEach(emit)
        break
      case 'choice': {
        const jumps = node.nodes.slice(0, -1).map((option) => {
          const choice = split()
          emit(option)
          const jump = { op: 'jump' as const, to: 0 }
          add(jump)
          choice.second = program.length
          return jump
        })
        emit(node.nodes.at(-1)!)
        for (const jump of jumps) jump.to = program.length
        break
      }
      case 'repeat': {
        for (let i = 0; i < node.min; i++) {
          const before = program.length
          emit(node.node)
          if (program.length === before) break // It is empty, and so are all repeats.
        }
        if (node.max === Infinity) {
          const start = program.length
          const choice = split()
          emit(node.node)
          add({ op: 'jump', to: start })
          choice.second = program.length
        } else {
          const choices = []
          for (let i = node.min; i < node.max; i++) {
            choices.push(split())
            emit(node.node)
          }
          for (const choice of choices) choice.second = program.length
        }
        break
      }
      case 'look': {
        const alternatives = node.behind && node.node.type === 'choice' ? node.node.nodes : [node.node]
        const options = alternatives.map((option) => ({ program: compile(option), width: node.behind ? width(option) : 0 }))
        for (const { program } of options) splitsInLooks += program.allSplits
        add({ op: 'look', options, negate: node.negate })
      }
    }
  }

  emit(node)
  program.push({ op: 'match' })
  const seconds = program.flatMap((instruction) => (instruction.op === 'split' ? [instruction.second] : []))
  return { code: program, splits, allSplits: splits + splitsInLooks, seconds }
}

/** Number of characters a lookbehind needs. It must be fixed. */
function width(node: Node): number {
  switch (node.type) {
    case 'set':
      return 1
    case 'assert':
    case 'look':
      return 0
    case 'sequence':
      return node.nodes.reduce((sum, child) => sum + width(child), 0)
    case 'repeat':
      if (node.min === node.max) return node.min * width(node.node)
      break
    case 'choice': {
      const widths = new Set(node.nodes.map(width))
      if (widths.size === 1) return [...widths][0]!
    }
  }
  throw new SchemaError('a lookbehind must have a fixed length')
}

/** What is known about a choice at a position. In the main pattern no choice is ever `FOUND`, because the search is over then. */
const TRIED = 1
const FOUND = 2

class Run {
  steps: number
  private readonly codes: number[]
  private readonly word: CharSet
  private readonly looked = new Map<LookOption[], Map<number, boolean>>()
  /** The choices tried in each lookaround. All positions of the text share them, or each one would read the rest of the text again. */
  private readonly tried = new Map<Program, Uint8Array>()

  constructor(codes: number[], word: CharSet, steps: number) {
    this.codes = codes
    this.word = word
    this.steps = steps
  }

  /** `isLook` is true for lookaround, where the search goes on after a match. */
  matches({ code, splits, seconds }: Program, start: number, visited: Uint8Array, isLook = false): boolean {
    const { codes } = this
    // Each choice on the way here, times two. Plus one when its second place is being tried, which only lookaround needs to know.
    const pending: number[] = []
    let position = start
    let index = 0
    while (true) {
      if (--this.steps <= 0) return false
      const instruction = code[index]!
      let fails = false
      index++
      switch (instruction.op) {
        case 'set':
          if (position >= codes.length || !instruction.set.has(codes[position]!)) fails = true
          else position++
          break
        case 'split': {
          const choice = position * splits + instruction.id
          if (visited[choice] === FOUND) {
            keepFound(pending, visited, splits)
            return true
          }
          if (visited[choice] === TRIED) fails = true
          else {
            visited[choice] = TRIED
            pending.push(choice * 2)
          }
          break
        }
        case 'jump':
          index = instruction.to
          break
        case 'assert':
          fails = !this.holds(instruction.kind, position)
          break
        case 'look':
          fails = this.looks(instruction.options, position) === instruction.negate
          break
        case 'match':
          if (isLook) keepFound(pending, visited, splits)
          return true
      }
      if (!fails) continue
      let last = pending.pop()
      while (last !== undefined && last % 2 === 1) last = pending.pop()
      if (last === undefined) return false
      if (isLook) pending.push(last + 1)
      const choice = last / 2
      position = Math.floor(choice / splits)
      index = seconds[choice % splits]!
    }
  }

  private looks(options: LookOption[], position: number): boolean {
    let known = this.looked.get(options)
    if (!known) this.looked.set(options, (known = new Map()))
    let found = known.get(position)
    if (found === undefined) {
      found = options.some(({ program, width }) => position >= width && this.matches(program, position - width, this.triedIn(program), true))
      known.set(position, found)
    }
    return found
  }

  private triedIn(program: Program): Uint8Array {
    let tried = this.tried.get(program)
    if (!tried) this.tried.set(program, (tried = new Uint8Array(program.splits * (this.codes.length + 1))))
    return tried
  }

  private holds(kind: Assertion, position: number): boolean {
    const { codes } = this
    const atEnd = position === codes.length
    switch (kind) {
      case 'start':
        return position === 0
      case 'end':
        return atEnd
      case 'endOrLastNewline':
        return atEnd || (position === codes.length - 1 && codes[position] === NEWLINE)
      case 'lineStart':
        return position === 0 || (!atEnd && codes[position - 1] === NEWLINE)
      case 'lineEnd':
        return atEnd || codes[position] === NEWLINE
      default: {
        const before = position > 0 && this.word.has(codes[position - 1]!)
        const after = !atEnd && this.word.has(codes[position]!)
        return (before !== after) === (kind === 'boundary')
      }
    }
  }
}

/**
 * After a match: the choices that led to it are found. Others at the same positions may have failed only because one of these was
 * still being tried, so they are open again.
 */
function keepFound(pending: number[], visited: Uint8Array, splits: number): void {
  let done = -1
  for (const entry of pending) {
    const position = Math.floor(entry / 2 / splits)
    if (position === done) continue
    done = position
    for (let choice = position * splits; choice < (position + 1) * splits; choice++) if (visited[choice] === TRIED) visited[choice] = 0
  }
  for (const entry of pending) visited[Math.floor(entry / 2)] = FOUND
}
