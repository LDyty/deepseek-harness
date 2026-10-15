/**
 * Bounded repair for tool-call argument text that a strict parse rejects.
 *
 * A model writes tool arguments as raw text, so one slip inside a long string
 * value — an unescaped quote, a backslash escape JSON does not define, a raw
 * control character — or one stray closing bracket otherwise costs the whole
 * turn. Only those mistakes are repaired, and only when nothing has to be
 * invented: text that still ends inside an open string or owes a closing
 * bracket stays unparseable, so truncation keeps reporting as malformed.
 * @module dsh-llm-deepseek/tool-arguments
 */

/** Argument text a strict parse accepts, with the payload it decodes to. */
export interface ToolArguments {
  /** Text to keep on the block: the provider text, or its repaired form. */
  readonly text: string
  /** The decoded payload. */
  readonly value: unknown
}

/** Characters that may follow a string's closing quote in JSON. */
const FOLLOWERS = new Set([',', '}', ']', ':'])

/** Characters JSON defines after a backslash; `u` keeps its four hex digits in the text. */
const ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u'])

/** Control characters with a short escape form. */
const CONTROLS = new Map([['\b', 'b'], ['\f', 'f'], ['\n', 'n'], ['\r', 'r'], ['\t', 't']])

/**
 * Decode one tool call's argument text, repairing the string-content mistakes a
 * strict parse rejects.
 * @param raw - argument text exactly as the provider streamed it.
 * @returns the decoded payload and the text to keep, or `undefined` when the
 *   payload needs structure the provider never sent.
 */
export function parseToolArguments(raw: string): ToolArguments | undefined {
  const strict = parse(raw)
  if (strict !== undefined) return { text: raw, value: strict }
  const repaired = repair(raw)
  if (repaired === undefined) return undefined
  const value = parse(repaired)
  return value === undefined ? undefined : { text: repaired, value }
}

/**
 * Parse JSON text without throwing.
 * @param text - candidate JSON text.
 * @returns the decoded value, or `undefined` when the text is not JSON.
 */
function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (_invalidJsonText) {
    return undefined
  }
}

/**
 * Rewrite a payload whose strings carry unescaped quotes, undefined escapes or
 * raw control characters, dropping closing brackets that match nothing.
 * @param raw - argument text a strict parse rejected.
 * @returns the rewritten text, or `undefined` when a string or bracket is still open.
 */
function repair(raw: string): string | undefined {
  let text = ''
  let inString = false
  let rewritten = false
  const expected: string[] = []
  for (let at = 0; at < raw.length; at += 1) {
    const char = raw.charAt(at)
    if (inString) {
      if (char === '\\') {
        const escaped = raw.charAt(at + 1)
        if (ESCAPES.has(escaped)) {
          text += char + escaped
          at += 1
          continue
        }
        // An escape JSON does not define — a regex `\*`, a Windows path — was a literal backslash.
        text += '\\\\'
        rewritten = true
        continue
      }
      if (char === '"') {
        const follower = followerAt(raw, at + 1)
        if (follower === undefined || FOLLOWERS.has(follower)) {
          inString = false
          text += char
          continue
        }
        // A quote the model meant literally, so the string it ended is still open.
        text += '\\"'
        rewritten = true
        continue
      }
      const code = char.charCodeAt(0)
      if (code < 0x20) {
        text += controlEscape(char, code)
        rewritten = true
        continue
      }
      text += char
      continue
    }
    if (char === '"') {
      inString = true
      text += char
      continue
    }
    if (char === '{') {
      expected.push('}')
      text += char
      continue
    }
    if (char === '[') {
      expected.push(']')
      text += char
      continue
    }
    if (char === '}' || char === ']') {
      if (expected[expected.length - 1] === char) {
        expected.pop()
        text += char
        continue
      }
      // A closer for a structure that never opened.
      rewritten = true
      continue
    }
    text += char
  }
  if (!rewritten || inString || expected.length > 0) return undefined
  return text
}

/**
 * Read the next non-whitespace character.
 * @param raw - the text being repaired.
 * @param from - index to start at.
 * @returns the character, or `undefined` at end of text.
 */
function followerAt(raw: string, from: number): string | undefined {
  for (let at = from; at < raw.length; at += 1) {
    const char = raw.charAt(at)
    if (char !== ' ' && char !== '\n' && char !== '\r' && char !== '\t') return char
  }
  return undefined
}

/**
 * Escape one raw control character for a JSON string.
 * @param char - the control character.
 * @param code - its char code.
 * @returns the escape sequence.
 */
function controlEscape(char: string, code: number): string {
  const short = CONTROLS.get(char)
  return short === undefined ? `\\u${code.toString(16).padStart(4, '0')}` : `\\${short}`
}
