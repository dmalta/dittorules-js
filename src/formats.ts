import { MAX_DEPTH } from './data.ts'
import timezones from './shared/timezones.json' with { type: 'json' }
import { CharSet, category, foldCase, union } from './unicode.ts'

/** Checks for text formats. Plain scanners, so that their time grows in a straight line with the text. */

const LETTERS = category('L')!
const MARKS = category('M')!
const NUMBERS = category('N')!

const ALPHA = new CharSet(union(LETTERS, MARKS))
const ALPHA_NUM = new CharSet(union(LETTERS, MARKS, NUMBERS))
const ALPHA_DASH = new CharSet(union(LETTERS, MARKS, NUMBERS, [45, 45, 95, 95]))

export function isAlpha(text: string, asciiOnly: boolean): boolean {
  return /^[a-zA-Z]+$/.test(text) || (!asciiOnly && ALPHA.matchesAll(text))
}

export function isAlphaNum(text: string, asciiOnly: boolean): boolean {
  return /^[a-zA-Z0-9]+$/.test(text) || (!asciiOnly && ALPHA_NUM.matchesAll(text))
}

export function isAlphaDash(text: string, asciiOnly: boolean): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(text) || (!asciiOnly && ALPHA_DASH.matchesAll(text))
}

/** The set that Laravel uses. It has the control characters 0x10 and 0x13, which look like a typing error for 10 and 13. */
export function isPrintableAscii(text: string): boolean {
  return /^[\x09\x10\x13\x0a\x0d\x20-\x7e]*$/.test(text)
}

export function isHexColor(text: string): boolean {
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\n?$/i.test(text)
}

/** Strict Base64 that gives the same text when it is encoded again. */
export function isBase64(text: string): boolean {
  if (text === '' || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return false
  if (text.endsWith('==')) return 'AQgw'.includes(text.at(-3)!)
  return !text.endsWith('=') || 'AEIMQUYcgkosw048'.includes(text.at(-2)!)
}

export function isUlid(text: string): boolean {
  return /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(text)
}

export function isMacAddress(text: string): boolean {
  return /^(?:[0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{2}(?:-[0-9a-f]{2}){5}|[0-9a-f]{4}(?:\.[0-9a-f]{4}){2})$/i.test(text)
}

/** Without a version, only the plain form. With a version, also `urn:uuid:`, braces and no hyphens, as in Laravel. */
export function isUuid(text: string, version: string | undefined): boolean {
  if (version === undefined) return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(text)
  const pattern = /^(?:urn:)?(?:uuid:)?(\{?)([0-9a-f]{8})(-?)([0-9a-f]{4})\3([0-9a-f]{4})\3([0-9a-f]{4})\3([0-9a-f]{12})(\}?)$/i
  const match = pattern.exec(text)
  if (!match || (match[1] === '') !== (match[8] === '')) return false
  const digits = (match[2]! + match[4] + match[5] + match[6] + match[7]).toLowerCase()
  if (version === '0' || version === 'nil') return /^0+$/.test(digits)
  if (version === 'max') return /^f+$/.test(digits)
  return digits[12] === version && '89ab'.includes(digits[16]!)
}

export function isIpv4(text: string): boolean {
  return /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(?:\.(?!$)|$)){4}$/.test(text)
}

export function isIpv6(text: string): boolean {
  if (!/^[0-9a-f:.]{2,45}$/i.test(text)) return false
  const sides = text.split('::')
  if (sides.length > 2) return false
  const groups = sides.flatMap((side) => (side === '' ? [] : side.split(':')))
  let size = groups.length
  if (groups.at(-1)?.includes('.')) {
    if (text.endsWith('::') || !isIpv4(groups.pop()!)) return false
    size++
  }
  return groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group)) && (sides.length === 2 ? size <= 7 : size === 8)
}

const ZONES = new Set(timezones.ALL)
const ZONES_WITH_OLD_NAMES = new Set([...timezones.ALL, ...timezones.ALL_WITH_BC])

export const ZONE_GROUPS = [
  'AFRICA', 'AMERICA', 'ANTARCTICA', 'ARCTIC', 'ASIA', 'ATLANTIC', 'AUSTRALIA', 'EUROPE', 'INDIAN', 'PACIFIC', 'UTC', 'ALL', 'ALL_WITH_BC',
]

export function isTimezone(text: string, group: string): boolean {
  if (group === 'ALL_WITH_BC') return ZONES_WITH_OLD_NAMES.has(text)
  return ZONES.has(text) && (group === 'ALL' || text.split('/')[0]!.toUpperCase() === group)
}

/** The same answer as PHP's `json_validate`. */
export function isJson(text: string): boolean {
  const open: string[] = []
  let at = 0
  const skip = (pattern: RegExp): string => {
    pattern.lastIndex = at
    const found = pattern.exec(text)![0]
    at += found.length
    return found
  }
  const string = (): boolean => {
    if (text[at++] !== '"') return false
    for (;;) {
      skip(/[^"\\\x00-\x1f]*/y)
      if (text[at] === '"') return ++at > 0
      if (!skip(/(?:\\(?:["\\/bfnrt]|u(?:(?![dD][89a-fA-F])[0-9a-fA-F]{4}|[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2})))?/y)) return false
    }
  }
  const key = (): boolean => {
    skip(SPACES)
    if (!string()) return false
    skip(SPACES)
    return text[at++] === ':'
  }

  for (;;) {
    skip(SPACES)
    const char = text[at]
    if (char === '[' || char === '{') {
      at++
      skip(SPACES)
      open.push(char === '[' ? ']' : '}')
      if (open.length > MAX_DEPTH) return false
      if (text[at] !== open.at(-1)) {
        if (char === '{' && !key()) return false
        continue
      }
    } else if (char === '"') {
      if (!string()) return false
    } else if (!skip(/(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)?/y)) return false
    // A value has ended, or an empty list is about to close.
    for (;;) {
      skip(SPACES)
      if (open.length === 0) return at === text.length
      if (text[at] !== open.at(-1)) break
      at++
      open.pop()
    }
    if (text[at++] !== ',') return false
    if (open.at(-1) === '}' && !key()) return false
  }
}

const SPACES = /[ \t\n\r]*/y

const PROTOCOLS = new Set(('aaa|aaas|about|acap|acct|acd|acr|adiumxtra|adt|afp|afs|aim|amss|android|appdata|apt|ark|attachment|aw|barion|beshare|bitcoin|bitcoincash|blob|bolo|browserext|calculator|callto|cap|cast|casts|chrome|chrome-extension|cid|coap|coap+tcp|coap+ws|coaps|coaps+tcp|coaps+ws|com-eventbrite-attendee|content|conti|crid|cvs|dab|data|dav|diaspora|dict|did|dis|dlna-playcontainer|dlna-playsingle|dns|dntp|dpp|drm|drop|dtn|dvb|ed2k|elsi|example|facetime|fax|feed|feedready|file|filesystem|finger|first-run-pen-experience|fish|fm|ftp|fuchsia-pkg|geo|gg|git|gizmoproject|go|gopher|graph|gtalk|h323|ham|hcap|hcp|http|https|hxxp|hxxps|hydrazone|iax|icap|icon|im|imap|info|iotdisco|ipn|ipp|ipps|irc|irc6|ircs|iris|iris.beep|iris.lwz|iris.xpc|iris.xpcs|isostore|itms|jabber|jar|jms|keyparc|lastfm|ldap|ldaps|leaptofrogans|lorawan|lvlt|magnet|mailserver|mailto|maps|market|message|mid|mms|modem|mongodb|moz|ms-access|ms-browser-extension|ms-calculator|ms-drive-to|ms-enrollment|ms-excel|ms-eyecontrolspeech|ms-gamebarservices|ms-gamingoverlay|ms-getoffice|ms-help|ms-infopath|ms-inputapp|ms-lockscreencomponent-config|ms-media-stream-id|ms-mixedrealitycapture|ms-mobileplans|ms-officeapp|ms-people|ms-project|ms-powerpoint|ms-publisher|ms-restoretabcompanion|ms-screenclip|ms-screensketch|ms-search|ms-search-repair|ms-secondary-screen-controller|ms-secondary-screen-setup|ms-settings|ms-settings-airplanemode|ms-settings-bluetooth|ms-settings-camera|ms-settings-cellular|ms-settings-cloudstorage|ms-settings-connectabledevices|ms-settings-displays-topology|ms-settings-emailandaccounts|ms-settings-language|ms-settings-location|ms-settings-lock|ms-settings-nfctransactions|ms-settings-notifications|ms-settings-power|ms-settings-privacy|ms-settings-proximity|ms-settings-screenrotation|ms-settings-wifi|ms-settings-workplace|ms-spd|ms-sttoverlay|ms-transit-to|ms-useractivityset|ms-virtualtouchpad|ms-visio|ms-walk-to|ms-whiteboard|ms-whiteboard-cmd|ms-word|msnim|msrp|msrps|mss|mtqp|mumble|mupdate|mvn|news|nfs|ni|nih|nntp|notes|ocf|oid|onenote|onenote-cmd|opaquelocktoken|openpgp4fpr|pack|palm|paparazzi|payto|pkcs11|platform|pop|pres|prospero|proxy|pwid|psyc|pttp|qb|query|redis|rediss|reload|res|resource|rmi|rsync|rtmfp|rtmp|rtsp|rtsps|rtspu|s3|secondlife|service|session|sftp|sgn|shttp|sieve|simpleledger|sip|sips|skype|smb|sms|smtp|snews|snmp|soap.beep|soap.beeps|soldat|spiffe|spotify|ssh|steam|stun|stuns|submit|svn|tag|teamspeak|tel|teliaeid|telnet|tftp|tg|things|thismessage|tip|tn3270|tool|ts3server|turn|turns|tv|udp|unreal|urn|ut2004|v-event|vemmi|ventrilo|videotex|vnc|view-source|wais|webcal|wpid|ws|wss|wtai|wyciwyg|xcon|xcon-userid|xfire|xmlrpc.beep|xmlrpc.beeps|xmpp|xri|ymsgr|z39.50|z39.50r|z39.50s').split('|').map(foldCase))

const codes = (text: string): number[] => [...text].flatMap((char) => [char.codePointAt(0)!, char.codePointAt(0)!])
const URL_USER = new CharSet(union(LETTERS, NUMBERS, codes('_.-')))
const URL_LABEL = new CharSet(union(LETTERS, NUMBERS, MARKS, category('S')!, codes('-_')))
const URL_PATH = new CharSet(union(LETTERS, NUMBERS, codes("-._~!$&'()*+,;=:@/")))
const URL_QUERY = new CharSet(union(LETTERS, NUMBERS, codes("-._~!$&'[]()*+,;=:@/?")))
const URL_FRAGMENT = new CharSet(union(LETTERS, NUMBERS, codes("-._~!$&'()*+,;=:@/?")))

/** Laravel's `Str::isUrl`, whose pattern comes from Symfony. Here a scanner, which reads each character once. */
export function isUrl(text: string, protocols: string[]): boolean {
  const colon = text.indexOf('://')
  const protocol = foldCase(text.slice(0, Math.max(colon, 0)))
  if (!(protocols.length ? protocols.some((name) => foldCase(name) === protocol) : PROTOCOLS.has(protocol))) return false

  const scan = (from: number, set: CharSet, escapes: boolean): number => {
    let at = from
    while (at < text.length) {
      const code = text.codePointAt(at)!
      if (set.has(code)) at += code > 0xffff ? 2 : 1
      else if (escapes && /^%[0-9A-Fa-f]{2}$/.test(text.slice(at, at + 3))) at += 3
      else break
    }
    return at
  }

  let at = colon + 3
  let user = scan(at, URL_USER, true)
  if (user > at && text[user] === ':') {
    const password = scan(user + 1, URL_USER, true)
    if (password > user + 1) user = password
  }
  if (user > at && text[user] === '@') at = user + 1

  if (text[at] === '[') {
    const close = text.indexOf(']', at)
    if (close < 0 || !isIpv6(text.slice(at + 1, close))) return false
    at = close + 1
  } else {
    const start = at
    do at = scan(at, URL_LABEL, false)
    while (text[at] === '.' && ++at)
    if (!isHost(text.slice(start, at).replace(/\.$/, ''))) return false
  }
  if (text[at] === ':') {
    const digits = at + 1
    while (/^[0-9]$/.test(text[++at] ?? '')) continue
    if (at === digits) return false
  }
  if (text[at] === '/') at = scan(at, URL_PATH, true)
  if (text[at] === '?') at = scan(at + 1, URL_QUERY, true)
  if (text[at] === '#') at = scan(at + 1, URL_FRAGMENT, true)
  return at === text.length || (at === text.length - 1 && text[at] === '\n')
}

/** K and ſ equal k and s when case is ignored. */
const SIMPLE_HOST = /^[a-z0-9\-_\u212a\u017f]+$/i

function isHost(host: string): boolean {
  const labels = host.split('.')
  if (labels.includes('')) return false
  const last = labels.at(-1)!
  if (labels.length === 1) return SIMPLE_HOST.test(last)
  return ALPHA_NUM.matchesAll(last) || (/^xn--/i.test(last) && SIMPLE_HOST.test(last) && last.length > 4 && !last.includes('_'))
}
