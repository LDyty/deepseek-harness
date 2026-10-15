/** Bounded repair of provider tool-call JSON that a strict parse rejects. */
import { describe, expect, it } from 'vitest'
import { parseToolArguments } from '../src/tool-arguments.ts'

describe('tool argument repair', () => {
  it('keeps valid text untouched', () => {
    expect(parseToolArguments('{"a": "中", "b": [1, 2]}')).toEqual({ text: '{"a": "中", "b": [1, 2]}', value: { a: '中', b: [1, 2] } })
    expect(parseToolArguments('{"a": "\\u4e2d"}')).toEqual({ text: '{"a": "\\u4e2d"}', value: { a: '中' } })
  })

  it('keeps parsed non-object text for the caller to judge', () => {
    expect(parseToolArguments('[]')).toEqual({ text: '[]', value: [] })
  })

  it('escapes quotes the model meant literally inside a string', () => {
    expect(parseToolArguments('{"note": "他说"你好"就完了"}')).toEqual({
      text: '{"note": "他说\\"你好\\"就完了"}',
      value: { note: '他说"你好"就完了' },
    })
  })

  it('escapes a backslash the model wrote for regex or path text', () => {
    expect(parseToolArguments('{"re": "\\*", "path": "G:\\develop"}')).toEqual({
      text: '{"re": "\\\\*", "path": "G:\\\\develop"}',
      value: { re: '\\*', path: 'G:\\develop' },
    })
  })

  it('escapes raw control characters inside a string', () => {
    expect(parseToolArguments('{"note": "line1\nline2"}')).toEqual({
      text: '{"note": "line1\\nline2"}',
      value: { note: 'line1\nline2' },
    })
  })

  it('drops a closing bracket that matches nothing', () => {
    expect(parseToolArguments('{"content": {"a": 1}]}')).toEqual({
      text: '{"content": {"a": 1}}',
      value: { content: { a: 1 } },
    })
  })

  it('repairs quotes and a stray bracket in the same payload', () => {
    expect(parseToolArguments('{"content": {"a": "b"c"z"}]}')).toEqual({
      text: '{"content": {"a": "b\\"c\\"z"}}',
      value: { content: { a: 'b"c"z' } },
    })
  })

  it('refuses text that owes structure instead of inventing it', () => {
    expect(parseToolArguments('{')).toBeUndefined()
    expect(parseToolArguments('{"a": "unterminated}')).toBeUndefined()
    expect(parseToolArguments('{"a": 1')).toBeUndefined()
  })
})
